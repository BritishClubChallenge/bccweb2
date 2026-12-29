// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { app, type InvocationContext } from "@azure/functions";
import { ConfigSchema, IgcValidationJobSchema, RoundSchema } from "@bccweb/schemas";
import type { Flight, FlightValidation, IgcValidationJob, Round } from "@bccweb/types";

import { getPrivateBlobClient } from "../lib/blob.js";
import { readJson } from "../lib/blobJson.js";
import { validateIgcSignature } from "../lib/faiVali.js";
import { findSlot, streamToBuffer } from "../lib/flightHelpers.js";
import { isNotFound } from "../lib/http.js";
import {
  assertFaiValiTimeoutWithinGuard,
  deleteValidationResult,
  enqueueIgcValidation,
  IgcValidationGuardContendedError,
  IGC_VALIDATION_QUEUE_NAME,
  readValidationResult,
  recordFaiCallStart,
  renewIgcValidationGuard,
  waitForPace,
  withIgcValidationGuard,
  writeValidationResult,
} from "../lib/igcValidationJob.js";
import { recomputeSeason, updateRoundsIndex } from "../lib/recompute.js";
import { mutateRoundRenewingRaw, readRound } from "../lib/roundRecord.js";
import { scoreRoundEnforcingValidation } from "../lib/scoreRoundValidated.js";
import { getTelemetryClient } from "../lib/telemetry.js";
import { redactObject } from "../lib/telemetryRedactor.js";

const GUARD_RETRY_SECONDS = 5;

type ApplyResult =
  | { readonly kind: "committed"; readonly round: Round }
  | { readonly kind: "stale" };

type PoisonOutcome =
  | { readonly kind: "stale" }
  | { readonly kind: "unchanged"; readonly failed: boolean; readonly round: Round }
  | { readonly kind: "committed"; readonly failed: true; readonly round: Round };

type ResolveResult =
  | { readonly kind: "result"; readonly validation: FlightValidation }
  | { readonly kind: "stale" }
  | { readonly kind: "retryScheduled" };

/**
 * Replace `target`'s contents with `source` in place. Both record steps below
 * read the round raw and parse it separately, so a legacy top-level key that
 * `RoundSchema.parse` stripped would otherwise survive into the record's write:
 * `writePrivateJson` only strips in `enforce` mode, and observe is the default.
 */
function replaceRoundContents(target: Round, source: Round): void {
  const record = target as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(record, source);
}

function parseJob(message: unknown): IgcValidationJob | null {
  let raw: unknown;
  try {
    raw = typeof message === "string" ? JSON.parse(message) : message;
  } catch {
    return null;
  }
  const parsed = IgcValidationJobSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function matchingFlight(round: Round, job: IgcValidationJob): Flight | null {
  const flight = findSlot(round, job.teamId, job.place)?.flight;
  return flight?.id === job.flightId
    && flight.validation?.validationAttemptId === job.validationAttemptId
    ? flight
    : null;
}

async function loadConfig() {
  try {
    return await readJson(getPrivateBlobClient("config.json"), ConfigSchema, "config.json");
  } catch (error: unknown) {
    if (!isNotFound(error)) throw error;
    return ConfigSchema.parse({});
  }
}

async function readIgc(path: string): Promise<Buffer> {
  const response = await getPrivateBlobClient(path).download();
  const stream = response.readableStreamBody;
  if (stream === undefined) throw new Error(`IGC blob ${path} returned no readable stream`);
  return streamToBuffer(stream);
}

function igcPathFor(flight: Flight): string {
  if (flight.igcPath === undefined) {
    throw new Error(`Flight ${flight.id} has no immutable IGC path`);
  }
  return flight.igcPath;
}

function terminalResult(flight: Flight): FlightValidation | null {
  return flight.validation?.signature !== undefined
    && flight.validation.signature !== "pending"
    ? flight.validation
    : null;
}

async function createValidationResult(
  job: IgcValidationJob,
  flight: Flight,
): Promise<ResolveResult> {
  try {
    return await withIgcValidationGuard(async (leaseId) => {
      const existing = await readValidationResult(job.validationAttemptId);
      if (existing !== null) return { kind: "result", validation: existing };
      const igcPath = igcPathFor(flight);
      const igc = await readIgc(igcPath);
      await waitForPace(leaseId);
      const currentFlight = matchingFlight(
        await readRound(job.roundId),
        job,
      );
      if (currentFlight === null || currentFlight.isManualLog === true) {
        return { kind: "stale" };
      }
      const terminal = terminalResult(currentFlight);
      if (terminal !== null) return { kind: "result", validation: terminal };
      const config = await loadConfig();
      let result: FlightValidation;
      if (config.flightSignatureValidationEnabled) {
        assertFaiValiTimeoutWithinGuard();
        // Refresh immediately before egress. The capped FAI timeout is 10s shorter
        // than this fresh lease, so the request cannot outlive this lease window.
        await renewIgcValidationGuard(leaseId);
        await recordFaiCallStart(leaseId);
        result = await validateIgcSignature(
          igc,
          igcPath.split("/").at(-1) ?? "flight.igc",
        );
      } else {
        result = { signature: "unverified", faiStatus: "DISABLED" };
      }
      await writeValidationResult(job.validationAttemptId, result);
      return { kind: "result", validation: result };
    });
  } catch (error: unknown) {
    if (!(error instanceof IgcValidationGuardContendedError)) throw error;
    await enqueueIgcValidation(job, { visibilityTimeoutSeconds: GUARD_RETRY_SECONDS });
    return { kind: "retryScheduled" };
  }
}

async function resolveValidationResult(
  job: IgcValidationJob,
  flight: Flight,
): Promise<ResolveResult> {
  const terminal = terminalResult(flight);
  if (terminal !== null) return { kind: "result", validation: terminal };
  const durable = await readValidationResult(job.validationAttemptId);
  return durable === null
    ? createValidationResult(job, flight)
    : { kind: "result", validation: durable };
}

async function applyValidationResult(
  job: IgcValidationJob,
  result: FlightValidation,
): Promise<ApplyResult> {
  let committed: Round | null = null;
  try {
    const mutation = await mutateRoundRenewingRaw(
      job.roundId,
      async (raw) => {
        const round = RoundSchema.parse(raw);
        const flight = matchingFlight(round, job);
        if (flight === null || flight.isManualLog === true) return { applied: false };
        if (flight.validation?.faiStatus === "WORKER_FAILED") return { applied: false };
        const leased = flight.validation ?? {};
        const alreadyTerminal = leased.validationAttemptId === job.validationAttemptId
          && leased.signature !== undefined
          && leased.signature !== "pending";
        flight.validation = {
          ...leased,
          signature: result.signature,
          faiStatus: result.faiStatus,
          faiServer: result.faiServer,
          faiMsg: result.faiMsg,
          validationAttemptId: job.validationAttemptId,
          checkedAt: alreadyTerminal ? leased.checkedAt : new Date().toISOString(),
        };
        const config = await loadConfig();
        const { round: scored, derivation } = scoreRoundEnforcingValidation(round, config);
        scored.scoring = { scoredAt: new Date().toISOString(), ...derivation };
        replaceRoundContents(raw, scored);
        return { applied: true };
      },
      { commit: (stepResult) => stepResult.applied },
    );
    if (mutation.result.applied) committed = mutation.round;
  } catch (error: unknown) {
    if (!isNotFound(error)) throw error;
  }
  if (committed === null) return { kind: "stale" };
  await updateRoundsIndex(committed);
  await deleteValidationResult(job.validationAttemptId);
  return { kind: "committed", round: committed };
}

export async function igcValidationWorker(
  message: unknown,
  context: InvocationContext,
): Promise<void> {
  const job = parseJob(message);
  if (job === null) {
    context.warn("[igcValidationWorker] malformed IGC validation message");
    return;
  }
  const flight = matchingFlight(await readRound(job.roundId), job);
  if (flight === null || flight.isManualLog === true) {
    await deleteValidationResult(job.validationAttemptId);
    return;
  }
  const resolved = await resolveValidationResult(job, flight);
  if (resolved.kind === "retryScheduled") return;
  if (resolved.kind === "stale") {
    await deleteValidationResult(job.validationAttemptId);
    return;
  }
  const applied = await applyValidationResult(job, resolved.validation);
  if (applied.kind === "stale") {
    await deleteValidationResult(job.validationAttemptId);
    return;
  }
  if (applied.round.status !== "Complete") return;
  try {
    await recomputeSeason(applied.round.season.year);
  } catch (error: unknown) {
    context.error(
      `[igcValidationWorker] recomputeSeason(${applied.round.season.year}) failed:`,
      error,
    );
  }
}

export async function igcValidationPoison(message: unknown): Promise<void> {
  const job = parseJob(message);
  if (job === null) {
    getTelemetryClient()?.trackEvent({
      name: "igcValidation.poisonUnparseable",
      properties: redactObject({}) as Record<string, unknown>,
    });
    return;
  }
  const durableResult = await readValidationResult(job.validationAttemptId);
  if (durableResult !== null) {
    const applied = await applyValidationResult(job, durableResult);
    if (applied.kind === "stale") {
      await deleteValidationResult(job.validationAttemptId);
    } else if (applied.round.status === "Complete") {
      await recomputeSeason(applied.round.season.year);
    }
    getTelemetryClient()?.trackEvent({
      name: applied.kind === "stale"
        ? "igcValidation.poisonStale"
        : "igcValidation.poisonReconciled",
      properties: redactObject({
        roundId: job.roundId,
        teamId: job.teamId,
        place: job.place,
        flightId: job.flightId,
        validationAttemptId: job.validationAttemptId,
      }) as Record<string, unknown>,
    });
    return;
  }
  let poisonResult: { readonly round: Round; readonly failed: boolean } | null = null;
  try {
    const mutation = await mutateRoundRenewingRaw<PoisonOutcome>(
      job.roundId,
      async (raw) => {
        const round = RoundSchema.parse(raw);
        const flight = matchingFlight(round, job);
        if (flight === null || flight.isManualLog === true) {
          return { kind: "stale" };
        }
        if (flight.validation?.faiStatus === "WORKER_FAILED") {
          return { kind: "unchanged", failed: true, round };
        }
        if (flight.validation?.signature !== "pending") {
          return { kind: "unchanged", failed: false, round };
        }
        flight.validation = {
          ...flight.validation,
          signature: "unverified",
          faiStatus: "WORKER_FAILED",
        };
        const config = await loadConfig();
        const { round: scored, derivation } = scoreRoundEnforcingValidation(round, config);
        scored.scoring = { scoredAt: new Date().toISOString(), ...derivation };
        replaceRoundContents(raw, scored);
        return { kind: "committed", failed: true, round: scored };
      },
      { commit: (outcome) => outcome.kind === "committed" },
    );
    // Publish the parsed round for every non-stale outcome: an unchanged
    // round is never written, so `mutation.round` would still be the raw blob
    // (in observe mode a schema default such as an omitted `date` would be
    // missing from the index summary).
    poisonResult = mutation.result.kind === "stale"
      ? null
      : { round: mutation.result.round, failed: mutation.result.failed };
  } catch (error: unknown) {
    if (!isNotFound(error)) throw error;
    await deleteValidationResult(job.validationAttemptId);
    getTelemetryClient()?.trackEvent({
      name: "igcValidation.poisonStale",
      properties: redactObject({
        roundId: job.roundId,
        teamId: job.teamId,
        place: job.place,
        flightId: job.flightId,
        validationAttemptId: job.validationAttemptId,
      }) as Record<string, unknown>,
    });
    return;
  }
  await deleteValidationResult(job.validationAttemptId);
  if (poisonResult !== null) {
    await updateRoundsIndex(poisonResult.round);
    if (poisonResult.round.status === "Complete") {
      await recomputeSeason(poisonResult.round.season.year);
    }
  }
  getTelemetryClient()?.trackEvent({
    name: poisonResult === null
      ? "igcValidation.poisonStale"
      : poisonResult.failed
        ? "igcValidation.poisonFailed"
        : "igcValidation.poisonReconciled",
    properties: redactObject({
      roundId: job.roundId,
      teamId: job.teamId,
      place: job.place,
      flightId: job.flightId,
      validationAttemptId: job.validationAttemptId,
    }) as Record<string, unknown>,
  });
}

app.storageQueue("igcValidationWorker", {
  queueName: IGC_VALIDATION_QUEUE_NAME,
  connection: "AzureWebJobsStorage",
  handler: igcValidationWorker,
});

app.storageQueue("igcValidationPoison", {
  queueName: "igc-validation-poison",
  connection: "AzureWebJobsStorage",
  handler: igcValidationPoison,
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { QueueClient } from "@azure/storage-queue";
import type { HttpResponseInit } from "@azure/functions";
import type { Config, Flight, RescoreJob, RescoreJobMessage, Round, User } from "@bccweb/types";
import { ConfigSchema } from "@bccweb/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAuthRequest, MockHttpRequest } from "../../__tests__/helpers/api.js";
import { getRegisteredHandler, getRegisteredQueueHandler } from "../../__tests__/helpers/setup.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import * as blobModule from "../../lib/blob.js";
import { getPrivateBlobClient, readBlob, writePrivateBlob } from "../../lib/blob.js";
import * as faiValidationModule from "../../lib/faiVali.js";
import * as igcValidationJobModule from "../../lib/igcValidationJob.js";
import { acquireActiveGuard, activeGuardPath, readJobStatus, RESCORE_QUEUE_NAME, writeJobStatus } from "../../lib/rescoreJob.js";
import { makeClub } from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";

vi.mock("../../lib/igcScoring.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/igcScoring.js")>();
  return { ...actual, scoreIgc: vi.fn(actual.scoreIgc) };
});

vi.mock("../../lib/recompute.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/recompute.js")>();
  return { ...actual, recomputeSeason: vi.fn().mockResolvedValue(undefined) };
});

import { scoreIgc } from "../../lib/igcScoring.js";
import type { SanityFlag } from "../../lib/igcSanity.js";
import * as rescoreRoundModule from "../rescoreRound.js";
import "../igc.js";
import "../manualFlight.js";
import "../rescoreWorker.js";

const D3P = readFileSync(new URL("../../lib/__tests__/fixtures/igc/d3p.igc", import.meta.url));

const VALID_JUSTIFICATION = "GPS failed; distance measured from the task map.";

let seedSequence = 0;

interface MixedRound { roundId: string; teamId: string; admin: User; coord: User; pilot: User }

function scored(distance: number, sanityFlags: SanityFlag[] = []) {
  return {
    distance,
    sanityFlags,
    scoredAt: new Date().toISOString(),
    scoredByVersion: "vitest-scorer",
    parserErrors: [],
  };
}

function queueClient(): QueueClient {
  const connectionString = process.env["AzureWebJobsStorage"];
  if (!connectionString) throw new Error("AzureWebJobsStorage missing in test setup");
  return new QueueClient(connectionString, RESCORE_QUEUE_NAME);
}

async function seedUser(roles: User["roles"], overrides: Partial<User> = {}): Promise<User> {
  const id = overrides.id ?? randomUUID();
  const email = overrides.email ?? `${roles[0]?.toLowerCase() ?? "user"}-${id.slice(0, 8)}@example.com`;
  const user: User = { id, email, roles, pilotId: overrides.pilotId ?? null, clubId: overrides.clubId ?? null, createdAt: new Date().toISOString() };
  await writePrivateBlob(`users/${id}.json`, user);
  return user;
}

function makeIgcRequest(user: User, roundId: string, teamId: string, place: number): MockHttpRequest {
  const req = makeAuthRequest(user.id, user.email, {
    method: "POST",
    params: { id: roundId, teamId, place: String(place) },
  });
  (req as unknown as { formData: () => Promise<FormData> }).formData = async () => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(D3P)], "d3p.igc", { type: "text/plain" }));
    return form;
  };
  return req;
}

async function callHttp(name: string, req: MockHttpRequest): Promise<HttpResponseInit> {
  const entry = getRegisteredHandler(name);
  if (!entry) throw new Error(`HTTP handler ${name} was not registered`);
  return entry.handler(req, invocationContext(name)) as Promise<HttpResponseInit>;
}

function invocationContext(functionName: string) {
  return { log: vi.fn(), warn: vi.fn(), error: vi.fn(), functionName };
}

async function seedMixedRound(): Promise<MixedRound> {
  const clubId = randomUUID();
  const club = await makeClub({ id: clubId, name: "Test Club" });
  const date = new Date(Date.UTC(2019, 0, 5 + seedSequence++ * 3))
    .toISOString()
    .slice(0, 10);
  const built = await buildRound({
    state: "Locked",
    date,
    seasonYear: 2019,
    organisingClub: club,
    siteName: "Milk Hill",
    teams: [{ club, teamName: "A", slots: [{}, {}, {}, {}] }],
  });
  const roundId = built.id;
  const teamId = built.round.teams[0].id;
  const pilotId = built.teams[0].slots[0].pilotId;
  if (!teamId || !pilotId) throw new Error("seedMixedRound: built round is missing team/pilot");
  const [admin, coord, pilot] = await Promise.all([
    seedUser(["Admin"]),
    seedUser(["RoundsCoord"], { clubId }),
    seedUser(["Pilot"], { pilotId }),
  ]);

  expect((await callHttp("uploadIgc", makeIgcRequest(admin, roundId, teamId, 1))).status).toBe(200);
  expect((await callHttp("uploadIgc", makeIgcRequest(admin, roundId, teamId, 2))).status).toBe(200);
  const manual = await callHttp("recordManualFlight", makeAuthRequest(admin.id, admin.email, {
    method: "POST",
    params: { id: roundId, teamId, place: "3" },
    body: { distance: 33, manualLogJustification: VALID_JUSTIFICATION },
  }));
  expect(manual.status).toBe(200);
  return { roundId, teamId, admin, coord, pilot };
}

function rescoreMessage(job: RescoreJob): RescoreJobMessage {
  return {
    jobId: job.jobId, roundId: job.roundId, requestedAt: job.requestedAt,
  };
}

async function seedQueuedJob(roundId: string, admin: User): Promise<RescoreJob> {
  const job: RescoreJob = { jobId: randomUUID(), roundId, status: "queued", requestedByEmail: admin.email, requestedAt: new Date().toISOString() };
  await writeJobStatus(job);
  await acquireActiveGuard(roundId);
  return job;
}

async function receiveQueuedMessage(): Promise<RescoreJobMessage> {
  const received = await queueClient().receiveMessages({ numberOfMessages: 1, visibilityTimeout: 1 });
  const message = received.receivedMessageItems[0];
  if (!message) throw new Error("Expected a message on rescore-jobs");
  return JSON.parse(Buffer.from(message.messageText, "base64").toString("utf8")) as RescoreJobMessage;
}

async function auditBlobCount(roundId: string): Promise<number> {
  let count = 0;
  for await (const blob of getPrivateContainer().listBlobsFlat({ prefix: `audit/rescore/${roundId}-` })) {
    if (blob.name.endsWith(".json")) count += 1;
  }
  return count;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(scoreIgc).mockReset().mockResolvedValue(scored(10));
  const client = queueClient();
  await client.createIfNotExists();
  await client.clearMessages();
});

describe("rescore enqueue/status/worker async chain", () => {
  it("enqueues for Admin on a Locked round, guards duplicates, and rejects non-admin roles", async () => {
    vi.mocked(scoreIgc)
      .mockResolvedValueOnce(scored(11))
      .mockResolvedValueOnce(scored(22));
    const ctx = await seedMixedRound();

    const first = await callHttp("rescoreRound", makeAuthRequest(ctx.admin.id, ctx.admin.email, {
      method: "POST",
      params: { id: ctx.roundId },
      headers: { "x-forwarded-for": "203.0.113.7" },
    }));
    expect(first.status).toBe(202);
    const jobId = (first.jsonBody as { jobId: string }).jobId;
    expect((await readJobStatus(jobId))?.status).toBe("queued");
    expect(await receiveQueuedMessage()).toMatchObject({ jobId, roundId: ctx.roundId });

    const duplicate = await callHttp("rescoreRound", makeAuthRequest(ctx.admin.id, ctx.admin.email, {
      method: "POST",
      params: { id: ctx.roundId },
    }));
    expect(duplicate.status).toBe(409);
    expect((duplicate.jsonBody as { code: string }).code).toBe("RESCORE_IN_PROGRESS");

    expect((await callHttp("rescoreRound", makeAuthRequest(ctx.coord.id, ctx.coord.email, { method: "POST", params: { id: ctx.roundId } }))).status).toBe(403);
    expect((await callHttp("rescoreRound", makeAuthRequest(ctx.pilot.id, ctx.pilot.email, { method: "POST", params: { id: ctx.roundId } }))).status).toBe(403);
  });

  it("rejects rescore with 409 ROUND_NOT_RESCORABLE when the round is neither Locked nor Complete", async () => {
    const admin = await seedUser(["Admin"]);
    const roundId = (await buildRound({
      state: "Proposed",
      date: "2019-06-15",
      seasonYear: 2019,
    })).id;

    const res = await callHttp("rescoreRound", makeAuthRequest(admin.id, admin.email, {
      method: "POST",
      params: { id: roundId },
    }));

    expect(res.status).toBe(409);
    // withErrorHandler blanks `error` to generic status text, keeping only `code`+`detail`.
    const body = res.jsonBody as { code: string; detail?: string };
    expect(body.code).toBe("ROUND_NOT_RESCORABLE");
    expect(body.detail).toContain("Proposed");
  });

  it("completes a mixed queued job, updates flights, writes audit, and releases the guard", async () => {
    vi.mocked(scoreIgc)
      .mockResolvedValueOnce(scored(11))
      .mockResolvedValueOnce(scored(22))
      .mockResolvedValueOnce(scored(101))
      .mockResolvedValueOnce(scored(202));
    const ctx = await seedMixedRound();
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);
    const worker = getRegisteredQueueHandler("rescoreWorker");

    await expect(worker.handler(rescoreMessage(job), invocationContext("rescoreWorker"))).resolves.toBeUndefined();

    const finished = await readJobStatus(job.jobId);
    expect(finished?.status).toBe("completed");
    expect(finished?.counts).toEqual({ rescoredCount: 2, skippedManualCount: 1, skippedNoIgcCount: 1, skippedBudgetCount: 0, errorCount: 0 });
    const round = await readBlob(getPrivateBlobClient(`rounds/${ctx.roundId}.json`)) as Round;
    expect(round?.teams[0]?.pilots[0]?.flight?.distance).toBe(101);
    expect(round?.teams[0]?.pilots[1]?.flight?.distance).toBe(202);
    expect(await auditBlobCount(ctx.roundId)).toBe(1);
    expect(await getPrivateContainer().getBlobClient(activeGuardPath(ctx.roundId)).exists()).toBe(false);
  });

  it("preserves a manual override that lands during the scoring window and reclassifies the skipped count", async () => {
    vi.mocked(scoreIgc)
      .mockResolvedValueOnce(scored(11))
      .mockResolvedValueOnce(scored(22))
      .mockResolvedValueOnce(scored(101))
      .mockResolvedValueOnce(scored(202));
    const ctx = await seedMixedRound();
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    const path = `rounds/${ctx.roundId}.json`;
    const realReadBlob = blobModule.readBlob;
    const manualOverride: Flight = {
      id: randomUUID(),
      distance: 77,
      scoringType: "Manual",
      score: 0,
      wingFactor: 0,
      isManualLog: true,
      manualLogJustification: VALID_JUSTIFICATION,
      sanityFlags: [],
    };
    // Interpose the two-phase read. `readRoundOr404` (via readJson) and the leased
    // read both funnel through readBlob, so we doctor by call order: the FIRST
    // round read is buildRescoreUpdates' pre-lease snapshot — leave it real so the
    // place-1 IGC is actually scored. From the leased read onward, present a manual
    // override that a coord recorded on that slot during the (unlocked) scoring
    // window, so applyUpdates must re-check and refuse to clobber it.
    let roundReads = 0;
    vi.spyOn(blobModule, "readBlob").mockImplementation(async (client) => {
      const value = await realReadBlob(client);
      const round = value as Round;
      if (round?.id === ctx.roundId) {
        roundReads += 1;
        const staleIgcSlot = round.teams[0]?.pilots[0];
        if (roundReads >= 2 && staleIgcSlot) staleIgcSlot.flight = { ...manualOverride };
      }
      return value;
    });

    const worker = getRegisteredQueueHandler("rescoreWorker");
    await worker.handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await realReadBlob(getPrivateBlobClient(path))) as Round;
    const overridden = persisted.teams[0]?.pilots[0]?.flight;
    expect(overridden?.isManualLog).toBe(true);
    expect(overridden?.id).toBe(manualOverride.id);
    expect(overridden?.distance).toBe(77);
    expect(overridden?.scoredByVersion).toBeUndefined();
    // The untouched place-2 IGC slot is still rescored normally (matching id).
    expect(persisted.teams[0]?.pilots[1]?.flight?.distance).toBe(202);

    const finished = await readJobStatus(job.jobId);
    expect(finished?.status).toBe("completed");
    // rescoredCount reclassified 2 → 1; the stale slot joins skippedManualCount (1 → 2).
    expect(finished?.counts).toEqual({ rescoredCount: 1, skippedManualCount: 2, skippedNoIgcCount: 1, skippedBudgetCount: 0, errorCount: 0 });
  });

  it("refreshes date while preserving signature and override state", async () => {
    const ctx = await seedMixedRound();
    const path = `rounds/${ctx.roundId}.json`;
    const current = (await readBlob(getPrivateBlobClient(path))) as Round;
    const flight = current.teams[0]?.pilots[0]?.flight;
    if (!flight) throw new Error("Expected seeded IGC flight");
    flight.validation = { signature: "valid", overridden: true };
    // raw round fixture: IGC flight validation content for the rescore worker
    await writePrivateBlob(path, current);
    vi.mocked(scoreIgc).mockResolvedValueOnce(scored(101, ["IGC_DATE_MISMATCH"])).mockResolvedValueOnce(scored(202));
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await readBlob(getPrivateBlobClient(path))) as Round;
    expect(persisted.teams[0]?.pilots[0]?.flight?.validation).toEqual({ signature: "valid", overridden: true, date: "invalid" });
    expect(persisted.teams[0]?.pilots[0]?.flight?.score).toBeGreaterThan(0);
  });

  it("preserves date validation when the round date changes before the leased apply", async () => {
    const ctx = await seedMixedRound();
    const path = `rounds/${ctx.roundId}.json`;
    const realReadBlob = blobModule.readBlob;
    const current = (await realReadBlob(getPrivateBlobClient(path))) as Round;
    const flight = current.teams[0]?.pilots[0]?.flight;
    if (!flight) throw new Error("Expected seeded IGC flight");
    flight.validation = { signature: "valid", date: "valid" };
    // raw round fixture: IGC flight validation content for the rescore worker
    await writePrivateBlob(path, current);

    let roundReads = 0;
    vi.spyOn(blobModule, "readBlob").mockImplementation(async (client) => {
      const value = await realReadBlob(client);
      const candidate = value as Round;
      if (candidate?.id === ctx.roundId) {
        roundReads += 1;
        if (roundReads >= 2) candidate.date = "2019-06-16";
      }
      return value;
    });
    vi.mocked(scoreIgc).mockResolvedValueOnce(scored(101, ["IGC_DATE_MISMATCH", "GPS_SPIKE"])).mockResolvedValueOnce(scored(202));
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await realReadBlob(getPrivateBlobClient(path))) as Round;
    expect(persisted.date).toBe("2019-06-16");
    expect(persisted.teams[0]?.pilots[0]?.flight?.validation).toEqual({ signature: "valid", date: "valid" });
    expect(persisted.teams[0]?.pilots[0]?.flight?.sanityFlags).toEqual(["GPS_SPIKE"]);
  });

  it("preserves a concurrent Allow recorded on the leased round", async () => {
    const ctx = await seedMixedRound();
    const path = `rounds/${ctx.roundId}.json`;
    const realReadBlob = blobModule.readBlob;
    let roundReads = 0;
    vi.spyOn(blobModule, "readBlob").mockImplementation(async (client) => {
      const value = await realReadBlob(client);
      const candidate = value as Round;
      if (candidate?.id === ctx.roundId) {
        roundReads += 1;
        if (roundReads >= 2) {
          const flight = candidate.teams[0]?.pilots[0]?.flight;
          if (flight) flight.validation = { signature: "valid", overridden: true };
        }
      }
      return value;
    });
    vi.mocked(scoreIgc).mockResolvedValueOnce(scored(101, ["IGC_DATE_MISMATCH"])).mockResolvedValueOnce(scored(202));
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await realReadBlob(getPrivateBlobClient(path))) as Round;
    expect(persisted.teams[0]?.pilots[0]?.flight?.validation).toEqual({ signature: "valid", overridden: true, date: "invalid" });
  });

  it("clears stale date when disabled without touching signature or override", async () => {
    const ctx = await seedMixedRound();
    const path = `rounds/${ctx.roundId}.json`;
    const current = (await readBlob(getPrivateBlobClient(path))) as Round;
    const flight = current.teams[0]?.pilots[0]?.flight;
    if (!flight) throw new Error("Expected seeded IGC flight");
    flight.validation = { signature: "valid", overridden: true, date: "invalid" };
    // raw round fixture: IGC flight validation content for the rescore worker
    await writePrivateBlob(path, current);
    const config: Config = { ...ConfigSchema.parse({}), flightDateValidationEnabled: false };
    await writePrivateBlob("config.json", config);
    vi.mocked(scoreIgc).mockResolvedValueOnce(scored(101, ["IGC_DATE_MISMATCH"])).mockResolvedValueOnce(scored(202));
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await readBlob(getPrivateBlobClient(path))) as Round;
    expect(persisted.teams[0]?.pilots[0]?.flight?.validation).toEqual({ signature: "valid", overridden: true });
  });

  it("uses the under-lease config after a mid-run toggle for both state and enforcement", async () => {
    const ctx = await seedMixedRound();
    const config: Config = { ...ConfigSchema.parse({}), flightDateValidationEnabled: false };
    await writePrivateBlob("config.json", config);
    vi.mocked(scoreIgc).mockImplementationOnce(async () => {
      await writePrivateBlob("config.json", { ...config, flightDateValidationEnabled: true });
      return scored(101, ["IGC_DATE_MISMATCH"]);
    }).mockResolvedValueOnce(scored(202));
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const persisted = (await readBlob(getPrivateBlobClient(`rounds/${ctx.roundId}.json`))) as Round;
    expect(persisted.teams[0]?.pilots[0]?.flight?.validation?.date).toBe("invalid");
    expect(persisted.teams[0]?.pilots[0]?.pilotPoints).toBe(0);
  });

  it("fails without persisting rescore updates when config storage is unavailable", async () => {
    vi.mocked(scoreIgc).mockResolvedValueOnce(scored(101)).mockResolvedValueOnce(scored(202));
    const ctx = await seedMixedRound();
    const path = `rounds/${ctx.roundId}.json`;
    const before = (await readBlob(getPrivateBlobClient(path))) as Round;
    const beforeDistance = before.teams[0]?.pilots[0]?.flight?.distance;
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);
    const realReadBlob = blobModule.readBlob;
    vi.spyOn(blobModule, "readBlob").mockImplementation(async (client) => {
      if (client.name === "config.json") {
        throw Object.assign(new Error("transient config read failure"), { statusCode: 503 });
      }
      return realReadBlob(client);
    });

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const finished = await readJobStatus(job.jobId);
    expect(finished?.status).toBe("failed");
    expect(finished?.errors?.[0]?.error).toContain("transient config read failure");
    const persisted = (await realReadBlob(getPrivateBlobClient(path))) as Round;
    expect(persisted.teams[0]?.pilots[0]?.flight?.distance).toBe(beforeDistance);
    expect(await auditBlobCount(ctx.roundId)).toBe(0);
  });

  it("does not call FAI validation or enqueue an IGC validation job", async () => {
    const ctx = await seedMixedRound();
    const validateSpy = vi.spyOn(faiValidationModule, "validateIgcSignature");
    const enqueueSpy = vi.spyOn(igcValidationJobModule, "enqueueIgcValidation");
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    expect(validateSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("marks failed and releases the guard when runRescoreJob throws without rejecting the queue handler", async () => {
    const ctx = await seedMixedRound();
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);
    vi.spyOn(rescoreRoundModule, "runRescoreJob").mockRejectedValueOnce(new Error("boom"));
    const worker = getRegisteredQueueHandler("rescoreWorker");

    await expect(worker.handler(rescoreMessage(job), invocationContext("rescoreWorker"))).resolves.toBeUndefined();

    expect((await readJobStatus(job.jobId))?.status).toBe("failed");
    expect(await getPrivateContainer().getBlobClient(activeGuardPath(ctx.roundId)).exists()).toBe(false);
  });

  it("keeps a completed job completed when the post-completion season read fails", async () => {
    vi.mocked(scoreIgc)
      .mockResolvedValueOnce(scored(11))
      .mockResolvedValueOnce(scored(22))
      .mockResolvedValueOnce(scored(101))
      .mockResolvedValueOnce(scored(202));
    const ctx = await seedMixedRound();
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);

    // Run runRescoreJob for real so it writes the terminal `completed` status,
    // then delete the round blob so the worker's post-completion
    // readRoundSeasonYear() throws. That transient failure MUST stay isolated in
    // its own try/catch and NOT reach the outer catch that flips jobs to `failed`.
    const realRun = rescoreRoundModule.runRescoreJob;
    vi.spyOn(rescoreRoundModule, "runRescoreJob").mockImplementation(async (roundId, j, c) => {
      const result = await realRun(roundId, j, c);
      await getPrivateContainer().getBlobClient(`rounds/${roundId}.json`).deleteIfExists();
      return result;
    });

    const worker = getRegisteredQueueHandler("rescoreWorker");
    await expect(worker.handler(rescoreMessage(job), invocationContext("rescoreWorker"))).resolves.toBeUndefined();

    expect((await readJobStatus(job.jobId))?.status).toBe("completed");
    expect(await getPrivateContainer().getBlobClient(activeGuardPath(ctx.roundId)).exists()).toBe(false);
  });

  it("marks partial when the rescore loop exhausts its budget", async () => {
    vi.mocked(scoreIgc)
      .mockResolvedValueOnce(scored(11))
      .mockResolvedValueOnce(scored(22))
      .mockResolvedValueOnce(scored(101));
    const ctx = await seedMixedRound();
    const job = await seedQueuedJob(ctx.roundId, ctx.admin);
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_001)
      .mockReturnValue(1_000 + 8 * 60_000 + 1);

    await getRegisteredQueueHandler("rescoreWorker").handler(rescoreMessage(job), invocationContext("rescoreWorker"));

    const finished = await readJobStatus(job.jobId);
    expect(finished?.status).toBe("partial");
    expect(finished?.counts?.skippedBudgetCount).toBeGreaterThan(0);
    // Only the IGC-bearing slot pushed past budget counts as budget-skipped; the
    // manual + no-IGC slots are classified by their own reason, not the budget.
    expect(finished?.counts?.skippedManualCount).toBe(1);
    expect(finished?.counts?.skippedNoIgcCount).toBe(1);
  });

  it("returns status to Admin and hides unknown, mismatched, and non-admin job lookups", async () => {
    const admin = await seedUser(["Admin"]);
    const pilot = await seedUser(["Pilot"], { pilotId: randomUUID() });
    const roundId = randomUUID();
    const otherRoundId = randomUUID();
    const job: RescoreJob = { jobId: randomUUID(), roundId, status: "queued", requestedByEmail: admin.email, requestedAt: new Date().toISOString() };
    await writeJobStatus(job);

    const ok = await callHttp("getRescoreJob", makeAuthRequest(admin.id, admin.email, { method: "GET", params: { id: roundId, jobId: job.jobId } }));
    expect(ok.status).toBe(200);
    expect(ok.jsonBody).toEqual(job);
    expect((await callHttp("getRescoreJob", makeAuthRequest(admin.id, admin.email, { method: "GET", params: { id: roundId, jobId: randomUUID() } }))).status).toBe(404);
    expect((await callHttp("getRescoreJob", makeAuthRequest(admin.id, admin.email, { method: "GET", params: { id: otherRoundId, jobId: job.jobId } }))).status).toBe(404);
    expect((await callHttp("getRescoreJob", makeAuthRequest(pilot.id, pilot.email, { method: "GET", params: { id: roundId, jobId: job.jobId } }))).status).toBe(403);
  });
});

describe("acquireActiveGuard — release-race re-acquire", () => {
  it("returns true when getProperties 404s after the initial create-conflict", async () => {
    const roundId = randomUUID();
    const path = activeGuardPath(roundId);

    // Hold the guard so the next acquire's create-only write conflicts.
    expect(await acquireActiveGuard(roundId)).toBe(true);
    expect(await getPrivateContainer().getBlobClient(path).exists()).toBe(true);

    // Simulate a concurrent release landing between the create-conflict and the
    // getProperties probe: the probe deletes the guard, then 404s.
    const realGetPrivateBlobClient = blobModule.getPrivateBlobClient;
    vi.spyOn(blobModule, "getPrivateBlobClient").mockImplementation((p: string) => {
      if (p !== path) return realGetPrivateBlobClient(p);
      const realClient = realGetPrivateBlobClient(p);
      return {
        getProperties: async () => {
          await realClient.deleteIfExists();
          throw Object.assign(new Error("BlobNotFound"), { statusCode: 404 });
        },
      } as unknown as ReturnType<typeof realGetPrivateBlobClient>;
    });

    expect(await acquireActiveGuard(roundId)).toBe(true);
    expect(await getPrivateContainer().getBlobClient(path).exists()).toBe(true);
  });
});

afterEach(() => vi.restoreAllMocks());

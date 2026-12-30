// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The round record (issue #282, expand step): the single owner of the round
 * and brief blob paths, of which blob lease primitive each operation takes, of
 * the brief rollback and its telemetry, and of per-operation missing-round
 * semantics. #283 migrated the remaining round readers and writers onto it; the
 * paths live in the `roundPaths.ts` leaf so `blob.ts` and `puretrackStatus.ts`
 * can share them without a cycle.
 *
 * Per-operation semantics:
 *
 * | op                              | lease primitive                  | missing round           | non-404 error         |
 * | ---                             | ---                              | ---                     | ---                   |
 * | readRound                       | none                             | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | readRoundOrNull                 | none                             | null                    | propagated unchanged  |
 * | mutateRound                     | plain private lease              | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | mutateRoundRenewing             | renewing private lease           | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | mutateRoundRenewingRaw          | renewing private lease (raw read) | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | mutateRoundRetry                | private lease with retry         | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | mutateRoundWithBrief            | round+brief lease                | 404 NOT_FOUND HttpError | propagated unchanged  |
 * | mutateRoundWithBriefOrRestore   | round+brief lease + brief restore | propagated unchanged (lock maps it) | propagated unchanged |
 * | mutateRoundWithPureTrackEchoes  | via mutatePureTrackEchoes        | propagated unchanged    | propagated unchanged  |
 *
 * The two non-translating operations exist for byte-compatibility with the
 * lock persist-failure answer and unlock's generic-catch answer; #283/#286
 * must preserve that.
 *
 * Step contract: every mutating operation serializes the round instance it
 * read (the same object it hands to `step`), so a step MUST mutate that
 * instance in place — assigning a derived document to a local and returning it
 * persists nothing. The optional `commit(result)` predicate runs after the
 * step: returning `false` skips the write (an early-out that hands the result
 * back without persisting), and omitting it always writes.
 *
 * `mutateRoundRenewingRaw` reads the blob raw (no `readJson`, so no schema
 * healing and no schema mode gate): sites that take the raw blob for the leased
 * transaction use it, and `igcValidationWorker` additionally `RoundSchema.parse`s
 * inside the step.
 */

import type { Round, RoundBrief } from "@bccweb/types";
import { BriefSchema, RoundSchema } from "@bccweb/schemas";
import { getPrivateBlobClient, getPrivateBlockBlobClient, readBlob, withPrivateLease, withPrivateLeaseRenewing, withPrivateLeaseRetry } from "./blob.js";
import { readJson, writePrivateJson } from "./blobJson.js";
import { HttpError, isNotFound } from "./http.js";
import { mutatePureTrackEchoes } from "./puretrackStatus.js";
import { withRoundAndBriefLease } from "./recordTransaction.js";
import { readBriefForLease } from "./roundBrief.js";
import { briefPath, roundPath } from "./roundPaths.js";
import { getTelemetryClient } from "./telemetry.js";

/**
 * A missing round blob — a lease acquisition or read that failed with a
 * storage 404, or a 404-status error thrown from a caller's step — becomes
 * the 404 answer. Duck-typed on the thrown object's own status code, exactly
 * as the executor did before the record existed; nothing else is translated.
 */
function translateMissingRound(err: unknown): never {
  const e = err as { statusCode?: number };
  if (e.statusCode === 404) throw new HttpError(404, "NOT_FOUND", "Round not found");
  throw err;
}

/**
 * A round mutation: `round` is the instance the step received (the same object
 * the operation writes back when it commits) and `result` is the step's return
 * value. When a `commit` predicate returned `false`, `round` still holds the
 * step's in-memory edits but was **not** persisted.
 */
export interface RoundMutation<T> {
  readonly round: Round;
  readonly result: T;
}

/** Per-mutation controls shared by the mutating operations. */
export interface RoundMutationOptions<T> {
  /**
   * Decide whether the step's result is persisted. Defaults to writing; a
   * `false` return skips the write while still resolving with `{ round, result }`.
   */
  readonly commit?: (result: T) => boolean;
}

/** A leased round and its leased brief, handed to a cross-blob step. */
export interface RoundAndBrief {
  readonly round: Round;
  readonly brief: RoundBrief;
}

/**
 * The two-stage step for the cross-blob operations: `beforeBrief` runs on the
 * leased round BEFORE the brief is read (the executor's status re-check), then
 * `mutate` changes both documents in memory.
 */
export interface RoundAndBriefSteps<T> {
  readonly beforeBrief: (round: Round) => void;
  readonly mutate: (docs: RoundAndBrief) => Promise<T>;
}

/** One unleased read of the round; a missing round becomes the 404 answer. */
export async function readRound(id: string): Promise<Round> {
  const path = roundPath(id);
  try {
    return await readJson(getPrivateBlobClient(path), RoundSchema, path);
  } catch (err: unknown) {
    translateMissingRound(err);
  }
}

/**
 * One unleased read of the round that tolerates absence: a missing round is
 * `null`; any other error is rethrown unchanged.
 */
export async function readRoundOrNull(id: string): Promise<Round | null> {
  try {
    return await readRound(id);
  } catch (err: unknown) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * A handler-side read: a missing round is the 404 answer, and any other failure
 * is the `500 INTERNAL` those handlers answer with. Use this instead of
 * repeating `try { readRound } catch { 404 → throw, else 500 }`.
 */
export async function readRoundOrInternalError(id: string): Promise<Round> {
  try {
    return await readRound(id);
  } catch (err: unknown) {
    if (isNotFound(err)) throw err;
    throw new HttpError(500, "INTERNAL");
  }
}

/** A round-blob lease primitive: acquire on `path`, run `fn(leaseId)`, release. */
type RoundLease = <T>(path: string, fn: (leaseId: string) => Promise<T>) => Promise<T>;

/** Schema-validated read of a round blob (the record's default lease read). */
function readSchemaRound(path: string): Promise<Round> {
  return readJson(getPrivateBlobClient(path), RoundSchema, path);
}

/** Raw read of a round blob: no schema parse, healing or mode gate. */
async function readRawRound(path: string): Promise<Round> {
  return (await readBlob(getPrivateBlobClient(path))) as Round;
}

/**
 * The one leased round mutation: acquire through the caller's lease primitive,
 * read (schema or raw), run `step`, write the read instance unless `commit`
 * says otherwise. A missing round becomes the 404 answer.
 */
async function leasedRoundMutation<T>(
  id: string,
  lease: RoundLease,
  read: (path: string) => Promise<Round>,
  step: (round: Round) => Promise<T>,
  opts?: RoundMutationOptions<T>
): Promise<RoundMutation<T>> {
  const path = roundPath(id);
  try {
    return await lease(path, async (leaseId) => {
      const round = await read(path);
      const result = await step(round);
      if (opts?.commit?.(result) !== false) {
        await writePrivateJson(path, RoundSchema, round, leaseId);
      }
      return { round, result };
    });
  } catch (err: unknown) {
    translateMissingRound(err);
  }
}

/** The renewing lease primitive; one literal occurrence keeps the m4/n1 pins. */
const renewingLease: RoundLease = (path, fn) => withPrivateLeaseRenewing(path, fn);

/** Round mutation under a plain lease; a missing round becomes the 404 answer. */
export async function mutateRound<T>(
  id: string,
  step: (round: Round) => Promise<T>,
  opts?: RoundMutationOptions<T>
): Promise<RoundMutation<T>> {
  return leasedRoundMutation(
    id,
    (path, fn) => withPrivateLease(path, fn),
    readSchemaRound,
    step,
    opts
  );
}

/**
 * Round mutation under a renewing lease, for work too long for one 30s
 * acquisition; a missing round becomes the 404 answer.
 */
export async function mutateRoundRenewing<T>(
  id: string,
  step: (round: Round) => Promise<T>,
  opts?: RoundMutationOptions<T>
): Promise<RoundMutation<T>> {
  return leasedRoundMutation(id, renewingLease, readSchemaRound, step, opts);
}

/**
 * Round mutation under a renewing lease with a RAW blob read (no `readJson`, so
 * no schema healing or mode gate); `igcValidationWorker` additionally
 * `RoundSchema.parse`s inside the step. A missing round becomes the 404 answer.
 */
export async function mutateRoundRenewingRaw<T>(
  id: string,
  step: (round: Round) => Promise<T>,
  opts?: RoundMutationOptions<T>
): Promise<RoundMutation<T>> {
  return leasedRoundMutation(id, renewingLease, readRawRound, step, opts);
}

/**
 * Round mutation under a lease that retries 409/412 contention; a missing round
 * becomes the 404 answer.
 */
export async function mutateRoundRetry<T>(
  id: string,
  step: (round: Round) => Promise<T>,
  opts?: RoundMutationOptions<T>
): Promise<RoundMutation<T>> {
  return leasedRoundMutation(
    id,
    (path, fn) => withPrivateLeaseRetry(path, fn),
    readSchemaRound,
    step,
    opts
  );
}

/** Read the leased round, run `beforeBrief`, then read the leased brief. */
async function readRoundAndBrief(
  roundId: string,
  roundBlobPath: string,
  beforeBrief: (round: Round) => void
): Promise<RoundAndBrief> {
  const round = await readJson(getPrivateBlobClient(roundBlobPath), RoundSchema, roundBlobPath);
  beforeBrief(round);
  const brief = await readBriefForLease(roundId);
  return { round, brief };
}

/**
 * Round-and-brief mutation under the joint lease: the round is read,
 * beforeBrief runs, the brief is read, mutate changes both, then the BRIEF is
 * written BEFORE the round so a crash never leaves the round pointing at an
 * unfrozen brief. A missing round becomes the 404 answer.
 */
export async function mutateRoundWithBrief<T>(
  id: string,
  steps: RoundAndBriefSteps<T>
): Promise<RoundMutation<T>> {
  const path = roundPath(id);
  const bPath = briefPath(id);
  try {
    return await withRoundAndBriefLease(id, async (roundLeaseId, briefLeaseId) => {
      const { round, brief } = await readRoundAndBrief(id, path, steps.beforeBrief);
      const result = await steps.mutate({ round, brief });
      await writePrivateJson(bPath, BriefSchema, brief, briefLeaseId);
      await writePrivateJson(path, RoundSchema, round, roundLeaseId);
      return { round, result };
    });
  } catch (err: unknown) {
    translateMissingRound(err);
  }
}

/**
 * Round-and-brief mutation with a byte-exact brief restore: if the round write
 * fails after the brief was written, the brief's captured raw bytes are put
 * back under its lease, and a failed restore emits the reconcile event with
 * `operation`. NO missing-round translation: every error propagates as the
 * identical object (the lock runner maps it to its persist-failure answer).
 */
export function mutateRoundWithBriefOrRestore<T>(
  id: string,
  operation: string,
  steps: RoundAndBriefSteps<T>
): Promise<RoundMutation<T>> {
  const path = roundPath(id);
  const bPath = briefPath(id);
  return withRoundAndBriefLease(id, async (roundLeaseId, briefLeaseId) => {
    const { round, brief } = await readRoundAndBrief(id, path, steps.beforeBrief);
    const briefClient = getPrivateBlockBlobClient(bPath);
    const originalBriefBytes = await briefClient.downloadToBuffer();
    const result = await steps.mutate({ round, brief });
    await writePrivateJson(bPath, BriefSchema, brief, briefLeaseId);
    try {
      await writePrivateJson(path, RoundSchema, round, roundLeaseId);
    } catch (roundWriteError: unknown) {
      await briefClient
        .upload(originalBriefBytes, originalBriefBytes.length, {
          blobHTTPHeaders: { blobContentType: "application/json" },
          conditions: { leaseId: briefLeaseId },
        })
        .catch((rollbackError: unknown) => {
          getTelemetryClient()?.trackEvent({
            name: "puretrack.crossBlobReconcileRequired",
            properties: {
              roundId: id,
              operation,
              roundWriteError: roundWriteError instanceof Error ? roundWriteError.name : "unknown",
              rollbackError: rollbackError instanceof Error ? rollbackError.name : "unknown",
            },
          });
        });
      throw roundWriteError;
    }
    return { round, result };
  });
}

/**
 * Round-and-brief mutation delegating the whole lease/read/clone/write/
 * rollback lifecycle to mutatePureTrackEchoes. NO translation: every error
 * propagates as the identical object.
 */
export async function mutateRoundWithPureTrackEchoes<T>(
  id: string,
  step: (docs: RoundAndBrief) => Promise<T>
): Promise<RoundMutation<T>> {
  let committed: RoundMutation<T> | undefined;
  await mutatePureTrackEchoes(id, async ({ round, brief }) => {
    const result = await step({ round, brief });
    committed = { round, result };
    return true;
  });
  // Defensive guard moved from the executor: every path either throws or
  // commits, but an uncommitted mutation is a 500, never an empty success.
  if (committed === undefined) throw new HttpError(500, "INTERNAL");
  return committed;
}

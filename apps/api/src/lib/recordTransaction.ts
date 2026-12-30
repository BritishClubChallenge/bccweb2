// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Multi-record transaction primitive (issue #288): the single owner of the
 * lock-order, create-before-lease, compensation and lease-conflict translation
 * rules for a set of blob records.
 *
 * Ordering is one total order over the record set, so any mixed set is
 * deadlock-free: the round family ranks before the brief family, every other
 * family ranks last; then the private container before the public one; then the
 * path. The family ranks are matched with anchored regexes so this module never
 * carries a quoted round/brief path-prefix literal.
 *
 * Validation runs before any side effect: duplicate paths, unsafe paths
 * (through the shared blob accessor guard) and a compensable record without
 * reconcile options all fail before an `ensure` callback or a lease is taken.
 * Every declared `ensure` then runs once, in sorted order, before any lease and
 * before the retry loop: create-before-lease lives inside the primitive, while
 * schema-aware seeds stay at the caller.
 *
 * Leases are acquired in sorted order through the existing plain lease
 * primitives and released in reverse order by their own `finally`s. When every
 * record is retry-leased (the default), the WHOLE acquisition+body attempt is
 * wrapped in one `withLeaseConflictRetry` loop, so retries never nest per
 * record; a `lease: "plain"` on any record makes the transaction run a single
 * attempt with no retry wrapper. Callers write through `tx.write(path, fn)`:
 * for a `compensable` record the raw bytes are snapshotted lazily before its
 * first write attempt (using its container's block client), sharing one
 * in-flight snapshot promise per path so concurrent writes never overwrite the
 * original pre-first-write bytes; each path is registered as written at most
 * once and, when the body later fails, every written compensable record is
 * restored in reverse write order under its still-held lease. Every write
 * started in the attempt (including floating, unawaited ones) is tracked and
 * allowed to settle before compensation or a successful return; a rejected
 * floating write becomes the transaction error when the body otherwise
 * succeeded. A failed restore emits the caller-named reconcile event with
 * `roundWriteError` and `rollbackError`, and the original body error always
 * propagates. A throwing first write counts as not written and is not restored.
 *
 * Lease-contention translation exists once (`translateLeaseConflict`) and runs
 * only when the caller opts in with `leaseConflict: "http"`; otherwise 409/412
 * errors propagate unchanged. This module has no schema or round-specific
 * knowledge.
 */

import {
  assertSafeBlobPath,
  getBlockBlobClient,
  getPrivateBlockBlobClient,
  withLease,
  withLeaseConflictRetry,
  withPrivateLease,
} from "./blob.js";
import { HttpError } from "./http.js";
import { briefPath, roundPath } from "./roundPaths.js";
import { getTelemetryClient } from "./telemetry.js";

export type TransactionContainer = "private" | "public";
export type TransactionLease = "retry" | "plain";

export interface TransactionRecord {
  readonly path: string;
  readonly container: TransactionContainer;
  readonly lease?: TransactionLease;
  /**
   * Create-before-lease callback, called once BEFORE any lease is acquired.
   * The callback swallows create-only 409/412 itself (`writePrivateJson(...,
   * { ifNoneMatch: "*" })` or `ensure*JsonIndexBlob`). Omit for must-exist
   * records.
   */
  readonly ensure?: () => Promise<void>;
  /**
   * Snapshot the raw bytes before this record's first write attempt and
   * restore them on a later failure.
   */
  readonly compensable?: boolean;
}

export interface TransactionContext {
  /** Lease id held for `path`; throws for a path not in this transaction. */
  leaseId(path: string): string;
  /**
   * Run `write` under the record's held lease, returning its value. For a
   * compensable record the pre-write bytes are captured before the first
   * successful write; a throwing write marks nothing written.
   */
  write<T>(path: string, write: (leaseId: string) => Promise<T>): Promise<T>;
}

export interface TransactionReconcile {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface TransactionOptions {
  /**
   * Opt-in: translate 409/412 escaping ensure, lease acquisition or the body
   * into the shared 503 HttpErrors. Default: propagate unchanged.
   */
  readonly leaseConflict?: "http";
  readonly reconcile?: TransactionReconcile;
}

export interface RoundAndBriefLeaseOptions {
  readonly ensureBrief?: () => Promise<void>;
  readonly compensableBrief?: boolean;
  readonly reconcile?: TransactionReconcile;
}

const ROUND_FAMILY_RANK = 10;
const BRIEF_FAMILY_RANK = 20;
const DEFAULT_FAMILY_RANK = 100;
const ROUND_FAMILY_PATTERN = /^rounds\//;
const BRIEF_FAMILY_PATTERN = /^round-briefs\//;

type BlockBlobClientForRecord = ReturnType<typeof getBlockBlobClient>;

function familyRank(path: string): number {
  if (ROUND_FAMILY_PATTERN.test(path)) return ROUND_FAMILY_RANK;
  if (BRIEF_FAMILY_PATTERN.test(path)) return BRIEF_FAMILY_RANK;
  return DEFAULT_FAMILY_RANK;
}

function containerRank(container: TransactionContainer): number {
  return container === "private" ? 0 : 1;
}

function compareRecords(a: TransactionRecord, b: TransactionRecord): number {
  const byFamily = familyRank(a.path) - familyRank(b.path);
  if (byFamily !== 0) return byFamily;
  const byContainer = containerRank(a.container) - containerRank(b.container);
  if (byContainer !== 0) return byContainer;
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

function validateTransaction(
  records: readonly TransactionRecord[],
  opts?: TransactionOptions,
): void {
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.path)) {
      throw new Error(`Duplicate transaction record path: ${record.path}`);
    }
    seen.add(record.path);
  }
  for (const record of records) {
    assertSafeBlobPath(record.path);
  }
  if (records.some((record) => record.compensable === true) && opts?.reconcile === undefined) {
    throw new Error("Transaction reconcile options are required for compensable records");
  }
}

function blockBlobClientFor(record: TransactionRecord): BlockBlobClientForRecord {
  return record.container === "private"
    ? getPrivateBlockBlobClient(record.path)
    : getBlockBlobClient(record.path);
}

async function withRecordLease<T>(
  record: TransactionRecord,
  fn: (leaseId: string) => Promise<T>,
): Promise<T> {
  let captured: T | undefined;
  const leaseBody = async (leaseId: string): Promise<void> => {
    captured = await fn(leaseId);
  };
  if (record.container === "private") {
    await withPrivateLease(record.path, leaseBody);
  } else {
    await withLease(record.path, leaseBody);
  }
  // Invariant: the lease primitives only return normally after `leaseBody` has
  // awaited `fn`, so the captured result is always set here.
  return captured as T;
}

async function runWithLeases<T>(
  records: readonly TransactionRecord[],
  index: number,
  heldLeaseIds: Map<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const record = records[index];
  if (record === undefined) return run();
  return withRecordLease(record, async (leaseId) => {
    heldLeaseIds.set(record.path, leaseId);
    try {
      return await runWithLeases(records, index + 1, heldLeaseIds, run);
    } finally {
      heldLeaseIds.delete(record.path);
    }
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export async function runTransaction<T>(
  records: readonly TransactionRecord[],
  body: (tx: TransactionContext) => Promise<T>,
  opts?: TransactionOptions,
): Promise<T> {
  validateTransaction(records, opts);
  const reconcile = opts?.reconcile;
  const ordered = [...records].sort(compareRecords);
  const recordsByPath = new Map(ordered.map((record) => [record.path, record] as const));
  // A plain lease on ANY record means a single acquisition attempt with no
  // retry wrapper; otherwise the whole attempt retries under one budget.
  const retryLeaseConflicts = ordered.every((record) => record.lease !== "plain");

  const attempt = async (): Promise<T> => {
    const heldLeaseIds = new Map<string, string>();
    // Compensation state is scoped to a single attempt: a retry re-runs the
    // whole acquisition+body, so snapshots and written records start clean.
    const snapshots = new Map<string, Promise<Buffer>>();
    const writtenBytes = new Map<string, Buffer>();
    const written: string[] = [];
    const inflightWrites = new Set<Promise<void>>();
    const writeRejections: Array<{ error: unknown; observed: () => boolean }> = [];

    const trackWrite = <W>(writePromise: Promise<W>): Promise<W> => {
      let observed = false;
      const settled = writePromise.then(
        () => undefined,
        (error: unknown) => {
          writeRejections.push({ error, observed: () => observed });
        },
      );
      const tracked = settled.finally(() => {
        inflightWrites.delete(tracked);
      });
      inflightWrites.add(tracked);
      // The handle records whether the body ever attached to this write
      // (`await`, `.then`, `.catch`, `Promise.all`, ...): a rejection nobody
      // observed is a floating failure, while one the body caught and handled
      // is the body's decision.
      const handle = {
        then(
          onFulfilled?: ((value: W) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ): Promise<unknown> {
          observed = true;
          return writePromise.then(onFulfilled, onRejected);
        },
        catch(onRejected?: ((reason: unknown) => unknown) | null): Promise<unknown> {
          observed = true;
          return writePromise.catch(onRejected);
        },
        finally(onFinally?: (() => void) | null): Promise<W> {
          observed = true;
          return writePromise.finally(onFinally);
        },
        [Symbol.toStringTag]: "Promise",
      };
      return handle as unknown as Promise<W>;
    };

    const settleInflightWrites = async (): Promise<void> => {
      while (inflightWrites.size > 0) {
        await Promise.all([...inflightWrites]);
      }
    };

    // One shared in-flight snapshot per compensable path: a concurrent second
    // write awaits the same download instead of taking a fresh (possibly
    // post-write) snapshot. A rejected download is evicted so a later attempt
    // can retry it.
    const snapshotFor = (record: TransactionRecord): Promise<Buffer> => {
      const existing = snapshots.get(record.path);
      if (existing !== undefined) return existing;
      const snapshot = blockBlobClientFor(record).downloadToBuffer();
      snapshots.set(record.path, snapshot);
      void snapshot.catch(() => {
        if (snapshots.get(record.path) === snapshot) snapshots.delete(record.path);
      });
      return snapshot;
    };

    const tx: TransactionContext = {
      leaseId(path: string): string {
        const leaseId = heldLeaseIds.get(path);
        if (leaseId === undefined) {
          throw new Error(`Transaction does not hold a lease for "${path}"`);
        }
        return leaseId;
      },
      write<W>(path: string, write: (leaseId: string) => Promise<W>): Promise<W> {
        const runWrite = async (): Promise<W> => {
          const record = recordsByPath.get(path);
          if (record === undefined) {
            throw new Error(`Transaction does not hold a lease for "${path}"`);
          }
          const leaseId = tx.leaseId(path);
          if (record.compensable !== true) {
            return write(leaseId);
          }
          const originalBytes = await snapshotFor(record);
          const value = await write(leaseId);
          if (!writtenBytes.has(path)) {
            writtenBytes.set(path, originalBytes);
            written.push(path);
          }
          return value;
        };
        return trackWrite(runWrite());
      },
    };

    const restoreWrittenRecords = async (bodyError: unknown): Promise<never> => {
      for (let index = written.length - 1; index >= 0; index -= 1) {
        const path = written[index];
        if (path === undefined) continue;
        const record = recordsByPath.get(path);
        const originalBytes = writtenBytes.get(path);
        const leaseId = heldLeaseIds.get(path);
        if (record === undefined || originalBytes === undefined || leaseId === undefined) continue;
        try {
          await blockBlobClientFor(record).upload(originalBytes, originalBytes.length, {
            blobHTTPHeaders: { blobContentType: "application/json" },
            conditions: { leaseId },
          });
        } catch (rollbackError: unknown) {
          if (reconcile !== undefined) {
            getTelemetryClient()?.trackEvent({
              name: reconcile.event,
              properties: {
                ...reconcile.properties,
                roundWriteError: errorName(bodyError),
                rollbackError: errorName(rollbackError),
              },
            });
          }
        }
      }
      throw bodyError;
    };

    const execute = async (): Promise<T> => {
      let result: T | undefined;
      let bodyError: unknown;
      let bodySucceeded = false;
      try {
        result = await body(tx);
        bodySucceeded = true;
      } catch (error: unknown) {
        bodyError = error;
      }
      // Settle every write started in this attempt while the leases are still
      // held: compensation must run only after no write can still land, and a
      // floating rejected write must fail an otherwise successful body.
      await settleInflightWrites();
      if (!bodySucceeded) {
        return restoreWrittenRecords(bodyError);
      }
      const floatingFailure = writeRejections.find((rejection) => !rejection.observed());
      if (floatingFailure !== undefined) {
        return restoreWrittenRecords(floatingFailure.error);
      }
      return result as T;
    };

    return runWithLeases(ordered, 0, heldLeaseIds, execute);
  };

  try {
    for (const record of ordered) {
      if (record.ensure !== undefined) {
        await record.ensure();
      }
    }
    return retryLeaseConflicts ? await withLeaseConflictRetry(attempt) : await attempt();
  } catch (err: unknown) {
    if (opts?.leaseConflict === "http") {
      translateLeaseConflict(err);
    }
    throw err;
  }
}

/**
 * The round-and-brief joint lease, rebuilt over `runTransaction`: the round
 * lease is acquired BEFORE the brief lease and released in reverse; both are
 * private 30s leases retried together under one conflict budget, so concurrent
 * cross-blob edits serialize. `fn` receives `(roundLeaseId, briefLeaseId, tx)`.
 * The brief blob must exist; pass `ensureBrief` so the primitive creates it
 * BEFORE any lease. No `leaseConflict` option: the round pair's raw error
 * propagation is pinned.
 */
export async function withRoundAndBriefLease<T>(
  roundId: string,
  fn: (roundLeaseId: string, briefLeaseId: string, tx: TransactionContext) => Promise<T>,
  opts: RoundAndBriefLeaseOptions = {},
): Promise<T> {
  const roundBlobPath = roundPath(roundId);
  const briefBlobPath = briefPath(roundId);
  return runTransaction(
    [
      { path: roundBlobPath, container: "private" },
      {
        path: briefBlobPath,
        container: "private",
        ensure: opts.ensureBrief,
        compensable: opts.compensableBrief,
      },
    ],
    (tx) => fn(tx.leaseId(roundBlobPath), tx.leaseId(briefBlobPath), tx),
    { reconcile: opts.reconcile },
  );
}

/** 409 -> HttpError(503,"LEASE_HELD","Resource locked; retry shortly"),
 *  412 -> HttpError(503,"LEASE_LOST","Resource lease lost; retry shortly"),
 *  else rethrow. The only lease-contention translator in the API. */
export function translateLeaseConflict(err: unknown): never {
  const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
  if (statusCode === 409) {
    throw new HttpError(503, "LEASE_HELD", "Resource locked; retry shortly");
  }
  if (statusCode === 412) {
    throw new HttpError(503, "LEASE_LOST", "Resource lease lost; retry shortly");
  }
  throw err;
}

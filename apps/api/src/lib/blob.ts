// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { getTelemetryClient } from "./telemetry.js";
import { assertSafeBlobPath } from "./blobPath.js";
import { resetStorageClientSingletons } from "./storageClients.js";
import {
  resolveBlobAdapterKind,
  type BlobClientHandle,
  type BlobContainerHandle,
  type BlobContainerKind,
  type BlobStoreAdapter,
} from "./blobStore.js";
import { createAzureBlobStoreAdapter } from "./blobStoreAzure.js";
import { createInMemoryBlobStoreAdapter } from "./blobStoreMemory.js";

// ─── Client singletons ────────────────────────────────────────────────────────

let _adapter: BlobStoreAdapter | null = null;
let _container: BlobContainerHandle | null = null;
let _privateContainer: BlobContainerHandle | null = null;

// TEST-ONLY: clears module-level adapter/container caches so the next access re-reads BLOB_CONNECTION_STRING / BLOB_CONTAINER_NAME / BLOB_PRIVATE_CONTAINER_NAME and BLOB_STORAGE_ADAPTER from env (and, in memory mode, yields a fresh empty store). Used by helpers/azurite.ts beforeAll to make per-file test container isolation pool-config-proof.
export function resetBlobSingletons(): void {
  _adapter = null;
  _container = null;
  _privateContainer = null;
  resetStorageClientSingletons();
}

interface LeaseRenewingOptions {
  leaseDurationSec?: number;
  renewIntervalMs?: number;
}

export class LeaseRenewalFailedError extends Error {
  readonly cause: unknown;

  constructor(path: string, cause: unknown) {
    super(`Blob lease renewal failed for ${path}`);
    this.name = "LeaseRenewalFailedError";
    this.cause = cause;
  }
}

function getAdapter(): BlobStoreAdapter {
  if (_adapter) return _adapter;
  _adapter = resolveBlobAdapterKind() === "memory"
    ? createInMemoryBlobStoreAdapter()
    : createAzureBlobStoreAdapter();
  return _adapter;
}

function getContainer(): BlobContainerHandle {
  if (_container) return _container;
  const containerName = process.env["BLOB_CONTAINER_NAME"];
  if (!containerName) {
    throw new Error("BLOB_CONTAINER_NAME environment variable is not set");
  }
  _container = getAdapter().getContainerClient(containerName);
  return _container;
}

function getPrivateContainer(): BlobContainerHandle {
  if (_privateContainer) return _privateContainer;
  const containerName = process.env["BLOB_PRIVATE_CONTAINER_NAME"];
  if (!containerName) {
    throw new Error("BLOB_PRIVATE_CONTAINER_NAME environment variable is not set");
  }
  _privateContainer = getAdapter().getContainerClient(containerName);
  return _privateContainer;
}

/**
 * Raw-container seam: returns the active adapter's container handle for the
 * public or private container. Used only by the documented raw seams (config,
 * clubs, seasonClubs, puretrack, puretrackGroups, signTofly wording/ledger/audit
 * log); every other production path must use the path-guarded accessors below.
 */
export function getContainerClient(
  kind: BlobContainerKind,
): BlobContainerHandle {
  return kind === "private" ? getPrivateContainer() : getContainer();
}

// ─── Path traversal guard ────────────────────────────────────────────────────

// SECURITY: the Azure SDK resolves `..` segments in blob names, so a request-derived
// path segment is a traversal sink (cross-blob read oracle + foreign-blob write), and
// any other character outside the safe set is equally unaccounted-for. Invariant: every
// USER-INPUT-DERIVED path funnels through the four client accessors below, so the shared
// guard (`blobPath.ts`) neutralises traversal and enforces the per-segment charset for
// all such sinks; handlers still validate ids too. The eight documented raw-container
// seams (puretrack, puretrackGroups, clubs, seasonClubs, signTofly/wording,
// signTofly/ledger prefix listing, auditLog, admin config) intentionally bypass these
// accessors because none of them interpolates user input into a path; none of them may
// acquire a round path — the round family is reached only through the `roundPaths.ts`
// leaf, whose builders validate each id at build time. Note: `.` and `..`
// satisfy the charset class (dots are in it), so the explicit dot-segment checks stay
// load-bearing — do not fold them into the regex.
export { assertSafeBlobPath } from "./blobPath.js";

// ─── Public container accessors ──────────────────────────────────────────────

export function getBlobClient(path: string): BlobClientHandle {
  assertSafeBlobPath(path);
  return getContainer().getBlobClient(path);
}

export function getBlockBlobClient(path: string): BlobClientHandle {
  assertSafeBlobPath(path);
  return getContainer().getBlockBlobClient(path);
}

// ─── Private container accessors ─────────────────────────────────────────────

export function getPrivateBlobClient(path: string): BlobClientHandle {
  assertSafeBlobPath(path);
  return getPrivateContainer().getBlobClient(path);
}

export function getPrivateBlockBlobClient(path: string): BlobClientHandle {
  assertSafeBlobPath(path);
  return getPrivateContainer().getBlockBlobClient(path);
}

// ─── Read / Write ─────────────────────────────────────────────────────────────

/**
 * PREFER readJson() — raw read for non-JSON content only.
 *
 * Read a JSON blob. Throws a BlobStorageError with statusCode 404 if the blob
 * does not exist, which callers can use to detect a missing document.
 */
export async function readBlob(blobClient: BlobClientHandle): Promise<unknown> {
  const response = await blobClient.download();
  const body = await streamToString(response.readableStreamBody!);
  return JSON.parse(body);
}

/**
 * PREFER readJson() — raw read for non-JSON content only.
 *
 * Write a JSON blob to the public container, overwriting any existing content.
 * Optionally pass a leaseId to write under an active blob lease.
 *
 * Pass `options.ifNoneMatch = "*"` to perform an atomic create-only write —
 * storage returns HTTP 409 (BlobAlreadyExists) if the blob exists unleased, or
 * HTTP 412 (LeaseIdMissing / precondition failed) if it exists under an active
 * lease, because the lease is validated before If-None-Match. Both mean the blob
 * already exists, so the caller can catch either and treat it as a no-op (don't
 * overwrite).
 */
export async function writeBlob<T>(
  path: string,
  data: T,
  leaseId?: string,
  options?: { ifNoneMatch?: "*" }
): Promise<void> {
  const client = getBlockBlobClient(path);
  const content = JSON.stringify(data, null, 2);
  const conditions: { leaseId?: string; ifNoneMatch?: "*" } = {};
  if (leaseId) conditions.leaseId = leaseId;
  if (options?.ifNoneMatch) conditions.ifNoneMatch = options.ifNoneMatch;
  await client.upload(content, Buffer.byteLength(content), {
    blobHTTPHeaders: { blobContentType: "application/json" },
    conditions: Object.keys(conditions).length > 0 ? conditions : undefined,
  });
}

/**
 * PREFER readJson() — raw read for non-JSON content only.
 *
 * Write a JSON blob to the private container, overwriting any existing content.
 * Optionally pass a leaseId to write under an active blob lease.
 *
 * Pass `options.ifNoneMatch = "*"` to perform an atomic create-only write —
 * storage returns HTTP 409 (BlobAlreadyExists) if the blob exists unleased, or
 * HTTP 412 (LeaseIdMissing / precondition failed) if it exists under an active
 * lease, because the lease is validated before If-None-Match. Both mean the blob
 * already exists, so the caller can catch either and treat it as a no-op (don't
 * overwrite).
 */
export async function writePrivateBlob<T>(
  path: string,
  data: T,
  leaseId?: string,
  options?: { ifNoneMatch?: "*" }
): Promise<void> {
  const client = getPrivateBlockBlobClient(path);
  const content = JSON.stringify(data, null, 2);
  const conditions: { leaseId?: string; ifNoneMatch?: "*" } = {};
  if (leaseId) conditions.leaseId = leaseId;
  if (options?.ifNoneMatch) conditions.ifNoneMatch = options.ifNoneMatch;
  await client.upload(content, Buffer.byteLength(content), {
    blobHTTPHeaders: { blobContentType: "application/json" },
    conditions: Object.keys(conditions).length > 0 ? conditions : undefined,
  });
}

export async function ensureJsonIndexBlob(
  path: string,
  seed: string
): Promise<void> {
  const client = getBlockBlobClient(path);
  try {
    await client.uploadData(Buffer.from(seed), {
      blobHTTPHeaders: { blobContentType: "application/json" },
      conditions: { ifNoneMatch: "*" },
    });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode;
    // 409/412 ⇒ blob already exists (create-only ifNoneMatch:"*" conflict):
    // 409 BlobAlreadyExists when unleased, 412 LeaseIdMissing when leased
    // (lease validation precedes If-None-Match; Azure, and Azurite >= 3.38,
    // azurite#2637). Both are no-ops. Every other error (incl. no statusCode:
    // network/403/500) MUST propagate.
    if (statusCode === 409 || statusCode === 412) return;
    throw err;
  }
}

export async function ensurePrivateJsonIndexBlob(
  path: string,
  seed: string
): Promise<void> {
  const client = getPrivateBlockBlobClient(path);
  try {
    await client.uploadData(Buffer.from(seed), {
      blobHTTPHeaders: { blobContentType: "application/json" },
      conditions: { ifNoneMatch: "*" },
    });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode;
    // 409/412 ⇒ blob already exists (create-only ifNoneMatch:"*" conflict):
    // 409 BlobAlreadyExists when unleased, 412 LeaseIdMissing when leased
    // (lease validation precedes If-None-Match; Azure, and Azurite >= 3.38,
    // azurite#2637). Both are no-ops. Every other error (incl. no statusCode:
    // network/403/500) MUST propagate.
    if (statusCode === 409 || statusCode === 412) return;
    throw err;
  }
}

// ─── withLease ────────────────────────────────────────────────────────────────

/**
 * Acquire a 30-second lease on a public blob, execute `fn` with the leaseId,
 * then release the lease. The lease is always released (best-effort) on error.
 */
export async function withLease<T>(
  path: string,
  fn: (leaseId: string) => Promise<T>
): Promise<T> {
  return withLeaseOnClient(path, getBlockBlobClient(path), fn);
}

/**
 * Acquire a 30-second lease on a private blob, execute `fn` with the leaseId,
 * then release the lease. The lease is always released (best-effort) on error.
 */
export async function withPrivateLease<T>(
  path: string,
  fn: (leaseId: string) => Promise<T>
): Promise<T> {
  return withLeaseOnClient(path, getPrivateBlockBlobClient(path), fn);
}

// Full-jitter capped exponential backoff: synchronized linear retries form a
// thundering herd (only one waiter drains per round), so a burst of concurrent
// RMW jobs on one blob (e.g. the sign-to-fly reflect queue) can exhaust attempts
// before draining. Jitter decorrelates contenders so the lease pipelines; the
// attempt budget must exceed realistic concurrency.
const LEASE_RETRY_MAX_ATTEMPTS = 40;
const LEASE_RETRY_BASE_MS = 25;
const LEASE_RETRY_CAP_MS = 250;

function leaseRetryBackoffMs(attempt: number): number {
  const exp = Math.min(
    LEASE_RETRY_CAP_MS,
    LEASE_RETRY_BASE_MS * 2 ** (attempt - 1)
  );
  return Math.random() * exp;
}

/**
 * Run `fn` and retry it on a 409/412 lease conflict, up to
 * `LEASE_RETRY_MAX_ATTEMPTS` attempts, sleeping a full-jitter capped
 * exponential backoff between attempts. Any other error (or the final
 * conflict once the budget is exhausted) is rethrown with its original
 * identity. This is the single retry rule; the lease helpers and the
 * transaction primitive both run their whole attempt inside it instead of
 * nesting retries per lease.
 */
export async function withLeaseConflictRetry<T>(
  fn: () => Promise<T>
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= LEASE_RETRY_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode !== 409 && statusCode !== 412) throw err;
      lastErr = err;
      if (attempt < LEASE_RETRY_MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, leaseRetryBackoffMs(attempt)));
      }
    }
  }
  throw lastErr;
}

export async function withLeaseRetry(
  path: string,
  fn: (leaseId: string) => Promise<unknown>
): Promise<void> {
  await withLeaseConflictRetry(async () => {
    await withLease(path, fn);
  });
}

export async function withPrivateLeaseRetry<T>(
  path: string,
  fn: (leaseId: string) => Promise<T>
): Promise<T> {
  return withLeaseConflictRetry(() => withPrivateLease(path, fn));
}

async function withLeaseOnClient<T>(
  path: string,
  client: BlobClientHandle,
  fn: (leaseId: string) => Promise<T>
): Promise<T> {
  const leaseClient = client.getBlobLeaseClient();
  const response = await leaseClient.acquireLease(30);
  const leaseId = response.leaseId;
  if (!leaseId)
    throw new Error(
      `Failed to acquire blob lease for "${path}": no leaseId returned`
    );

  try {
    return await fn(leaseId);
  } finally {
    // best-effort release; failures must NOT throw or discard fn's result, but
    // are surfaced via telemetry instead of being swallowed silently.
    await leaseClient.releaseLease().catch((err: unknown) => {
      trackLeaseTrace("Blob lease release failed", {
        path,
        leaseId,
        ...safeErrorProps(err),
      });
    });
  }
}

// ─── withLeaseRenewing ────────────────────────────────────────────────────────

/**
 * Acquire a renewable lease on a public blob. A background interval renews the
 * lease while `fn` runs, then the lease is released best-effort in all cases.
 */
export async function withLeaseRenewing<T>(
  path: string,
  fn: (leaseId: string) => Promise<T>,
  opts: LeaseRenewingOptions = {}
): Promise<T> {
  return withLeaseRenewingOnClient(path, getBlockBlobClient(path), fn, opts);
}

/**
 * Acquire a renewable lease on a private blob. A background interval renews the
 * lease while `fn` runs, then the lease is released best-effort in all cases.
 */
export async function withPrivateLeaseRenewing<T>(
  path: string,
  fn: (leaseId: string) => Promise<T>,
  opts: LeaseRenewingOptions = {}
): Promise<T> {
  return withLeaseRenewingOnClient(path, getPrivateBlockBlobClient(path), fn, opts);
}

async function withLeaseRenewingOnClient<T>(
  path: string,
  client: BlobClientHandle,
  fn: (leaseId: string) => Promise<T>,
  opts: LeaseRenewingOptions
): Promise<T> {
  const leaseDurationSec = opts.leaseDurationSec ?? 30;
  const renewIntervalMs = opts.renewIntervalMs ?? 15_000;

  if (renewIntervalMs > leaseDurationSec * 500) {
    throw new Error("renewal interval too long");
  }

  const leaseClient = client.getBlobLeaseClient();
  const response = await leaseClient.acquireLease(leaseDurationSec);
  const leaseId = response.leaseId;
  if (!leaseId)
    throw new Error(
      `Failed to acquire blob lease for "${path}": no leaseId returned`
    );

  trackLeaseTrace("Blob lease acquired", { path, leaseId });

  let attempt = 0;
  let totalRenewals = 0;
  let renewalError: unknown = null;
  let renewing = false;
  let stopping = false;
  // The renew body catches every error into `renewalError`, so this promise
  // never rejects; `void` marks it deliberately floating (no-misused-promises).
  const handle = setInterval(() => {
    void (async () => {
      if (renewing || stopping) return;
      renewing = true;
      attempt += 1;
      try {
        await leaseClient.renewLease();
        if (stopping) return;
        totalRenewals += 1;
        trackLeaseTrace("Blob lease renewed", {
          path,
          leaseId,
          attempt,
        });
      } catch (err) {
        if (stopping) return;
        renewalError = err;
        clearInterval(handle);
      } finally {
        renewing = false;
      }
    })();
  }, renewIntervalMs);

  let fnError: unknown = null;
  try {
    return await fn(leaseId);
  } catch (err) {
    fnError = err;
    throw err;
  } finally {
    stopping = true;
    clearInterval(handle);
    let released = true;
    await leaseClient.releaseLease().catch((err: unknown) => {
      released = false;
      trackLeaseTrace("Blob lease release failed", {
        path,
        leaseId,
        totalRenewals,
        ...safeErrorProps(err),
      });
    });
    if (released) {
      trackLeaseTrace("Blob lease released", {
        path,
        leaseId,
        totalRenewals,
      });
    }
    if (renewalError && !fnError) {
      throw new LeaseRenewalFailedError(path, renewalError);
    }
  }
}

function trackLeaseTrace(
  message: string,
  properties: Record<string, unknown>
): void {
  const client = getTelemetryClient();
  client?.trackTrace({ message, properties });
}

function safeErrorProps(err: unknown): Record<string, unknown> {
  const props: Record<string, unknown> = {
    errorName: err instanceof Error ? err.name : "unknown",
  };
  const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof statusCode === "number") props.statusCode = statusCode;
  return props;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function streamToString(
  stream: NodeJS.ReadableStream
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

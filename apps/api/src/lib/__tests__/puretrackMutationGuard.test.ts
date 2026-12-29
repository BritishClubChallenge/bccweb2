// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import {
  acquirePureTrackMutationGuard,
  assertPureTrackGuardOwned,
  releasePureTrackGuard,
  renewPureTrackGuard,
} from "../puretrackGuard.js";

/**
 * Deterministic in-process stand-in for the single guard blob.
 *
 * Models exactly the conditional-write semantics the guard relies on:
 * `ifNoneMatch: "*"` fails when the blob exists; `ifMatch` fails when the ETag
 * has moved on. The check-and-write is synchronous, so two contenders that both
 * read the same stale ETag cannot both win.
 */
const blobDouble = vi.hoisted(() => {
  interface Stored {
    body: string;
    etag: string;
    lastModified: Date;
  }

  let stored: Stored | null = null;
  let etagCounter = 0;

  function conflict(): Error {
    return Object.assign(new Error("blob condition failed"), { statusCode: 412 });
  }

  const client = {
    upload(
      body: string,
      _length: number,
      options?: { conditions?: { ifNoneMatch?: string; ifMatch?: string } },
    ) {
      const conditions = options?.conditions;
      if (conditions?.ifNoneMatch === "*" && stored !== null) throw conflict();
      if (
        conditions?.ifMatch !== undefined &&
        (stored === null || stored.etag !== conditions.ifMatch)
      ) {
        throw conflict();
      }
      stored = {
        body: String(body),
        etag: `"etag-${++etagCounter}"`,
        lastModified: new Date(),
      };
      return Promise.resolve({ etag: stored.etag });
    },
    getProperties() {
      if (stored === null) {
        throw Object.assign(new Error("blob not found"), { statusCode: 404 });
      }
      return Promise.resolve({
        etag: stored.etag,
        lastModified: stored.lastModified,
      });
    },
  };

  return {
    enabled: false,
    client,
    reset() {
      stored = null;
      etagCounter = 0;
    },
    /** Seed an existing guard that is already stale, and return its ETag. */
    seedStale(): string {
      stored = {
        body: JSON.stringify({
          ownerToken: "seed-owner",
          attemptId: "seed-attempt",
          acquiredAt: new Date(0).toISOString(),
        }),
        etag: `"etag-${++etagCounter}"`,
        lastModified: new Date(Date.now() - 2 * 12 * 60 * 1000),
      };
      return stored.etag;
    },
    currentEtag(): string | null {
      return stored?.etag ?? null;
    },
  };
});

vi.mock("../blob.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../blob.js")>();
  return {
    ...actual,
    getPrivateBlockBlobClient: (path: string) =>
      blobDouble.enabled
        ? (blobDouble.client as unknown as ReturnType<
            typeof actual.getPrivateBlockBlobClient
          >)
        : actual.getPrivateBlockBlobClient(path),
  };
});

const GUARD_PATH = "puretrack-jobs/active/global.json";
const STALE_MS = 12 * 60 * 1000;

beforeEach(async () => {
  blobDouble.enabled = false;
  blobDouble.reset();
  await getPrivateContainer().getBlobClient(GUARD_PATH).deleteIfExists();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PureTrack global mutation guard", () => {
  test("uses the global private guard blob and treats exactly 12 minutes as stale", async () => {
    const first = await acquirePureTrackMutationGuard("global", "attempt-A");
    expect(first).not.toBeNull();
    const client = getPrivateContainer().getBlobClient(GUARD_PATH);
    const properties = await client.getProperties();
    const modifiedAt = properties.lastModified?.getTime();
    expect(modifiedAt).toBeDefined();
    if (modifiedAt === undefined) throw new Error("Azurite omitted guard lastModified");

    vi.useFakeTimers();
    vi.setSystemTime(modifiedAt + STALE_MS - 1);
    expect(await acquirePureTrackMutationGuard("global", "attempt-B")).toBeNull();

    vi.setSystemTime(modifiedAt + STALE_MS);
    const takeover = await acquirePureTrackMutationGuard("global", "attempt-B");
    expect(takeover).toMatchObject({ scope: "global" });
  });

  test("allows only one ETag-conditioned winner in a stale takeover race", async () => {
    // The race is a property of the guard's CAS orchestration, not of Azurite's
    // request scheduling. The double makes both contenders observe the SAME
    // stale ETag and enforces If-Match synchronously, so exactly one wins
    // regardless of how the emulator interleaves concurrent conditional writes.
    blobDouble.enabled = true;
    const staleEtag = blobDouble.seedStale();

    const contenders = await Promise.all([
      acquirePureTrackMutationGuard("global", "attempt-B"),
      acquirePureTrackMutationGuard("global", "attempt-C"),
    ]);

    const winners = contenders.filter((handle) => handle !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.etag).toBe(blobDouble.currentEtag());
    expect(blobDouble.currentEtag()).not.toBe(staleEtag);
  });

  test("blocks a former owner before its next outbound call", async () => {
    const former = await acquirePureTrackMutationGuard("global", "attempt-A");
    if (former === null) throw new Error("initial guard acquisition unexpectedly contended");
    const properties = await getPrivateContainer().getBlobClient(GUARD_PATH).getProperties();
    const modifiedAt = properties.lastModified?.getTime();
    if (modifiedAt === undefined) throw new Error("Azurite omitted guard lastModified");
    vi.useFakeTimers();
    vi.setSystemTime(modifiedAt + STALE_MS);
    const current = await acquirePureTrackMutationGuard("global", "attempt-B");
    if (current === null) throw new Error("stale guard takeover unexpectedly contended");

    await expect(assertPureTrackGuardOwned(former)).rejects.toThrow(/ownership/i);
    await expect(assertPureTrackGuardOwned(current)).resolves.toBeUndefined();
  });

  test("makes a former owner's late release safe for the replacement owner", async () => {
    const former = await acquirePureTrackMutationGuard("global", "attempt-A");
    if (former === null) throw new Error("initial guard acquisition unexpectedly contended");
    const properties = await getPrivateContainer().getBlobClient(GUARD_PATH).getProperties();
    const modifiedAt = properties.lastModified?.getTime();
    if (modifiedAt === undefined) throw new Error("Azurite omitted guard lastModified");
    vi.useFakeTimers();
    vi.setSystemTime(modifiedAt + STALE_MS);
    const current = await acquirePureTrackMutationGuard("global", "attempt-B");
    if (current === null) throw new Error("stale guard takeover unexpectedly contended");

    await releasePureTrackGuard(former);

    await expect(assertPureTrackGuardOwned(current)).resolves.toBeUndefined();
    await releasePureTrackGuard(current);
    expect(await getPrivateContainer().getBlobClient(GUARD_PATH).exists()).toBe(false);
  });

  test("renews the owned ETag and prevents takeover during the renewed stale interval", async () => {
    // Given
    const acquired = await acquirePureTrackMutationGuard("global", "attempt-A");
    if (acquired === null) throw new Error("initial guard acquisition unexpectedly contended");
    const client = getPrivateContainer().getBlobClient(GUARD_PATH);
    const before = await client.getProperties();

    // When
    const renewed = await renewPureTrackGuard(acquired);
    const after = await client.getProperties();

    // Then
    expect(renewed.etag).not.toBe(acquired.etag);
    expect(after.etag).toBe(renewed.etag);
    expect(after.lastModified?.getTime()).toBeGreaterThanOrEqual(before.lastModified?.getTime() ?? 0);
    const renewedAt = after.lastModified?.getTime();
    if (renewedAt === undefined) throw new Error("Azurite omitted renewed guard lastModified");
    vi.useFakeTimers();
    vi.setSystemTime(renewedAt + STALE_MS - 1);
    expect(await acquirePureTrackMutationGuard("global", "attempt-B")).toBeNull();
    await expect(assertPureTrackGuardOwned(renewed)).resolves.toBeUndefined();
  });
});

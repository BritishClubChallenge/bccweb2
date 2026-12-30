// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Contract test for the multi-record transaction primitive
 * (lib/recordTransaction.ts, issue #288).
 *
 * Runs against Azurite and pins the primitive's contract:
 *   - deterministic total acquisition order (round family before brief family,
 *     private container before public, then path) independent of caller order;
 *   - validation before any ensure/lease (duplicate path, unsafe path,
 *     compensable record without reconcile options);
 *   - every `ensure` runs exactly once, in sorted order, before any lease and
 *     before the single retry loop (plain lease primitives in sorted order,
 *     `withLeaseConflictRetry` once for retry and never for `lease: "plain"`);
 *   - all leases are held for the body and released in reverse order;
 *   - `tx.leaseId`/`tx.write` reject unknown paths; `tx.write` passes the held
 *     lease id and returns the callback's value;
 *   - lease-conflict translation only on opt-in, and never for an HttpError;
 *   - lazy raw-byte snapshots of compensable private/public records shared by
 *     concurrent same-path writes, byte-exact reverse-order restore with the
 *     raw upload options, in-flight write settlement before compensation or a
 *     successful return (a rejected floating write fails a successful body),
 *     a throwing first write left uncompensated, non-compensable records left
 *     untouched, and one reconcile event with the original error always
 *     rethrown.
 *
 * Spy hygiene: every BlobLeaseClient/BlockBlobClient spy is created after the
 * fixtures are seeded, and its call arguments are snapshotted immediately after
 * the operation settles, before any fixture read-back.
 */

import { randomUUID } from "node:crypto";
import { BlobLeaseClient, BlockBlobClient } from "@azure/storage-blob";
import type { BlobLeaseClientHandle } from "../blobStore.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  getPrivateContainer,
  PRIVATE_CONTAINER,
  PUBLIC_CONTAINER,
} from "../../__tests__/helpers/azurite.js";
import * as blob from "../blob.js";
import {
  getBlockBlobClient,
  getPrivateBlockBlobClient,
  writeBlob,
  writePrivateBlob,
} from "../blob.js";
import { HttpError } from "../http.js";
import {
  runTransaction,
  translateLeaseConflict,
  withRoundAndBriefLease,
} from "../recordTransaction.js";

const telemetry = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  trackTrace: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => telemetry,
}));

afterEach(() => {
  vi.restoreAllMocks();
  telemetry.trackEvent.mockClear();
});

const CONTAINER_MARKERS = [
  `/${PRIVATE_CONTAINER}/`,
  `/${PUBLIC_CONTAINER}/`,
] as const;

function blobPathFromUrl(url: string): string {
  const pathname = decodeURIComponent(new URL(url).pathname);
  for (const marker of CONTAINER_MARKERS) {
    const index = pathname.indexOf(marker);
    if (index >= 0) return pathname.slice(index + marker.length);
  }
  throw new Error(`Unexpected blob url: ${url}`);
}

function leasePaths(instances: readonly unknown[]): string[] {
  return instances.map((instance) =>
    blobPathFromUrl((instance as { url: string }).url),
  );
}

async function holdOutOfBandLease(path: string): Promise<BlobLeaseClientHandle> {
  const leaseClient = getPrivateContainer().getBlobClient(path).getBlobLeaseClient();
  await leaseClient.acquireLease(15);
  return leaseClient;
}

describe("runTransaction ordering", () => {
  test("acquires rounds then briefs, private before public, independent of caller order", async () => {
    const id = randomUUID();
    const roundBlob = `rounds/${id}.json`;
    const briefBlob = `round-briefs/${id}.json`;
    const userBlob = `users/${id}.json`;
    const alphaBlob = `alpha-${id}.json`;
    const zetaBlob = `zeta-${id}.json`;
    const pilotsBlob = `pilots-${id}.json`;
    await writePrivateBlob(roundBlob, { kind: "round" });
    await writePrivateBlob(briefBlob, { kind: "brief" });
    await writePrivateBlob(userBlob, { kind: "user" });
    await writePrivateBlob(alphaBlob, { kind: "alpha" });
    await writePrivateBlob(zetaBlob, { kind: "zeta" });
    await writeBlob(pilotsBlob, { kind: "pilots" });

    const records = [
      { path: briefBlob, container: "private" as const },
      { path: pilotsBlob, container: "public" as const },
      { path: zetaBlob, container: "private" as const },
      { path: userBlob, container: "private" as const },
      { path: roundBlob, container: "private" as const },
      { path: alphaBlob, container: "private" as const },
    ];
    const expected = [roundBlob, briefBlob, alphaBlob, userBlob, zetaBlob, pilotsBlob];

    for (const input of [records, [...records].reverse()]) {
      const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");
      const releaseSpy = vi.spyOn(BlobLeaseClient.prototype, "releaseLease");

      await expect(runTransaction(input, async () => "ok")).resolves.toBe("ok");

      expect(leasePaths(acquireSpy.mock.instances)).toEqual(expected);
      expect(leasePaths(releaseSpy.mock.instances)).toEqual([...expected].reverse());
      vi.restoreAllMocks();
    }
  });
});

describe("runTransaction validation", () => {
  test("rejects a duplicate record path before any ensure or lease", async () => {
    const path = `dup-${randomUUID()}.json`;
    const ensure = vi.fn(async () => undefined);
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");

    await expect(
      runTransaction(
        [
          { path, container: "private", ensure },
          { path, container: "public", ensure },
        ],
        async () => "never",
      ),
    ).rejects.toThrow(`Duplicate transaction record path: ${path}`);

    expect(ensure).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  test("rejects an unsafe path with 400 INVALID_BLOB_PATH before any ensure runs", async () => {
    const ensure = vi.fn(async () => undefined);
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");

    const err = await runTransaction(
      [{ path: "users/a@b.json", container: "private", ensure }],
      async () => "never",
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      status: 400,
      code: "INVALID_BLOB_PATH",
      detail: "Invalid blob path",
    });
    expect(ensure).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  test("rejects a compensable record without reconcile options before any ensure or lease", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    const ensure = vi.fn(async () => {
      await writePrivateBlob(path, { kind: "item" }, undefined, { ifNoneMatch: "*" });
    });
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");

    await expect(
      runTransaction([{ path, container: "private", ensure, compensable: true }], async () => "never"),
    ).rejects.toThrow("Transaction reconcile options are required for compensable records");

    expect(ensure).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  test("tx.leaseId and tx.write reject a path outside the transaction", async () => {
    const id = randomUUID();
    const known = `known-${id}.json`;
    const unknown = `unknown-${id}.json`;
    await writePrivateBlob(known, { kind: "known" });
    await writePrivateBlob(unknown, { kind: "unknown" });

    const outcome = await runTransaction([{ path: known, container: "private" }], async (tx) => {
      let leaseIdError: unknown;
      try {
        tx.leaseId(unknown);
      } catch (err: unknown) {
        leaseIdError = err;
      }
      const writeError = await tx
        .write(unknown, async () => "never")
        .catch((err: unknown) => err);
      return { leaseIdError, writeError };
    });

    const expectedMessage = `Transaction does not hold a lease for "${unknown}"`;
    expect(outcome.leaseIdError).toBeInstanceOf(Error);
    expect((outcome.leaseIdError as Error).message).toBe(expectedMessage);
    expect(outcome.writeError).toBeInstanceOf(Error);
    expect((outcome.writeError as Error).message).toBe(expectedMessage);
  });
});

describe("runTransaction ensure and leases", () => {
  test("runs every ensure once before any lease, in sorted path order", async () => {
    const id = randomUUID();
    const alphaBlob = `alpha-${id}.json`;
    const zetaBlob = `zeta-${id}.json`;
    const ensureAlpha = vi.fn(async () => {
      await writePrivateBlob(alphaBlob, { kind: "alpha" }, undefined, { ifNoneMatch: "*" });
    });
    const ensureZeta = vi.fn(async () => {
      await writePrivateBlob(zetaBlob, { kind: "zeta" }, undefined, { ifNoneMatch: "*" });
    });
    const plainLeaseSpy = vi.spyOn(blob, "withPrivateLease");
    const conflictRetrySpy = vi.spyOn(blob, "withLeaseConflictRetry");
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");

    const result = await runTransaction(
      [
        { path: zetaBlob, container: "private", ensure: ensureZeta },
        { path: alphaBlob, container: "private", ensure: ensureAlpha },
      ],
      async (tx) => ({ alpha: tx.leaseId(alphaBlob), zeta: tx.leaseId(zetaBlob) }),
    );

    expect(result.alpha.length).toBeGreaterThan(0);
    expect(result.zeta.length).toBeGreaterThan(0);
    expect(ensureAlpha).toHaveBeenCalledTimes(1);
    expect(ensureZeta).toHaveBeenCalledTimes(1);
    expect(ensureAlpha.mock.invocationCallOrder[0]).toBeLessThan(
      ensureZeta.mock.invocationCallOrder[0],
    );
    expect(ensureZeta.mock.invocationCallOrder[0]).toBeLessThan(
      acquireSpy.mock.invocationCallOrder[0],
    );
    expect(plainLeaseSpy.mock.calls.map(([path]) => path)).toEqual([alphaBlob, zetaBlob]);
    expect(conflictRetrySpy).toHaveBeenCalledTimes(1);
    expect(leasePaths(acquireSpy.mock.instances)).toEqual([alphaBlob, zetaBlob]);
  });

  test("runs ensure once before the single retry loop even when contention retries the attempt", async () => {
    const id = randomUUID();
    const path = `retry-ensure-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const ensure = vi.fn(async () => undefined);
    const leaseClient = await holdOutOfBandLease(path);
    const releaseTimer = setTimeout(() => {
      void leaseClient.releaseLease().catch(() => undefined);
    }, 40);
    const conflictRetrySpy = vi.spyOn(blob, "withLeaseConflictRetry");
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");
    let bodyCalls = 0;

    try {
      await expect(
        runTransaction([{ path, container: "private", ensure }], async () => {
          bodyCalls += 1;
          return "after-retry";
        }),
      ).resolves.toBe("after-retry");
    } finally {
      clearTimeout(releaseTimer);
      await leaseClient.releaseLease().catch(() => undefined);
    }

    expect(ensure).toHaveBeenCalledTimes(1);
    expect(bodyCalls).toBe(1);
    expect(conflictRetrySpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy.mock.calls.length).toBeGreaterThan(1);
  });

  test("holds every lease during the body and releases in reverse order on a throw", async () => {
    const id = randomUUID();
    const first = `first-${id}.json`;
    const second = `second-${id}.json`;
    await writePrivateBlob(first, { kind: "first" });
    await writePrivateBlob(second, { kind: "second" });
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");
    const releaseSpy = vi.spyOn(BlobLeaseClient.prototype, "releaseLease");
    const boom = new Error("body boom");
    let firstState: string | undefined;
    let secondState: string | undefined;

    await expect(
      runTransaction(
        [
          { path: second, container: "private" },
          { path: first, container: "private" },
        ],
        async () => {
          firstState = (await getPrivateContainer().getBlobClient(first).getProperties()).leaseState;
          secondState = (await getPrivateContainer().getBlobClient(second).getProperties())
            .leaseState;
          throw boom;
        },
      ),
    ).rejects.toBe(boom);

    expect(firstState).toBe("leased");
    expect(secondState).toBe("leased");
    expect(leasePaths(acquireSpy.mock.instances)).toEqual([first, second]);
    expect(leasePaths(releaseSpy.mock.instances)).toEqual([second, first]);
    expect(
      (await getPrivateContainer().getBlobClient(first).getProperties()).leaseState,
    ).toBe("available");
    expect(
      (await getPrivateContainer().getBlobClient(second).getProperties()).leaseState,
    ).toBe("available");
  });

  test("tx.write runs under the held lease and returns the callback value", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    await writePrivateBlob(path, { value: "original" });

    let heldLeaseId = "";
    let callbackLeaseId = "";
    const result = await runTransaction([{ path, container: "private" }], async (tx) => {
      heldLeaseId = tx.leaseId(path);
      return tx.write(path, async (leaseId) => {
        callbackLeaseId = leaseId;
        await writePrivateBlob(path, { value: "mutated" }, leaseId);
        return "written";
      });
    });

    expect(result).toBe("written");
    expect(callbackLeaseId).toBe(heldLeaseId);
    expect(heldLeaseId.length).toBeGreaterThan(0);
    const stored = await getPrivateBlockBlobClient(path).downloadToBuffer();
    expect(JSON.parse(stored.toString("utf-8"))).toEqual({ value: "mutated" });
  });

  test("lease plain acquires one non-retrying lease", async () => {
    const id = randomUUID();
    const path = `plain-lease-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const plainSpy = vi.spyOn(blob, "withPrivateLease");
    const retrySpy = vi.spyOn(blob, "withPrivateLeaseRetry");
    const conflictRetrySpy = vi.spyOn(blob, "withLeaseConflictRetry");
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");

    await expect(
      runTransaction([{ path, container: "private", lease: "plain" }], async () => "ok"),
    ).resolves.toBe("ok");

    expect(plainSpy).toHaveBeenCalledTimes(1);
    expect(retrySpy).not.toHaveBeenCalled();
    expect(conflictRetrySpy).not.toHaveBeenCalled();
    expect(acquireSpy).toHaveBeenCalledTimes(1);
  });

  test("releases already-acquired leases when a later lease acquisition fails", async () => {
    const id = randomUUID();
    const first = `first-${id}.json`;
    const second = `second-${id}.json`;
    await writePrivateBlob(first, { kind: "first" });
    await writePrivateBlob(second, { kind: "second" });
    const ensureFirst = vi.fn(async () => undefined);
    const ensureSecond = vi.fn(async () => undefined);
    const held = await holdOutOfBandLease(second);

    try {
      const err = await runTransaction(
        [
          { path: first, container: "private", lease: "plain", ensure: ensureFirst },
          { path: second, container: "private", lease: "plain", ensure: ensureSecond },
        ],
        async () => "never",
      ).catch((e: unknown) => e);

      expect((err as { statusCode?: number }).statusCode).toBe(409);
      expect(ensureFirst).toHaveBeenCalledTimes(1);
      expect(ensureSecond).toHaveBeenCalledTimes(1);
      expect(ensureFirst.mock.invocationCallOrder[0]).toBeLessThan(
        ensureSecond.mock.invocationCallOrder[0],
      );
      expect(
        (await getPrivateContainer().getBlobClient(first).getProperties()).leaseState,
      ).toBe("available");
    } finally {
      await held.releaseLease().catch(() => undefined);
    }
  });

  test("retry leases wait out contention and then run the body", async () => {
    const id = randomUUID();
    const path = `retry-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const leaseClient = await holdOutOfBandLease(path);
    const releaseTimer = setTimeout(() => {
      void leaseClient.releaseLease().catch(() => undefined);
    }, 30);

    try {
      await expect(
        runTransaction([{ path, container: "private" }], async () => "after-contention"),
      ).resolves.toBe("after-contention");
    } finally {
      clearTimeout(releaseTimer);
      await leaseClient.releaseLease().catch(() => undefined);
    }
  });
});

describe("withRoundAndBriefLease over the primitive", () => {
  test("runs ensureBrief before acquiring round then brief leases and passes the tx context", async () => {
    const id = randomUUID();
    const roundBlob = `rounds/${id}.json`;
    const briefBlob = `round-briefs/${id}.json`;
    await writePrivateBlob(roundBlob, { id });
    const acquireSpy = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");
    const events: string[] = [];

    const result = await withRoundAndBriefLease(
      id,
      async (roundLeaseId, briefLeaseId, tx) => {
        events.push("body");
        expect(roundLeaseId).toBe(tx.leaseId(roundBlob));
        expect(briefLeaseId).toBe(tx.leaseId(briefBlob));
        expect(briefLeaseId).not.toBe(roundLeaseId);
        return "ok";
      },
      {
        ensureBrief: async () => {
          events.push("ensure");
          await writePrivateBlob(briefBlob, { id }, undefined, { ifNoneMatch: "*" });
        },
      },
    );

    expect(result).toBe("ok");
    expect(events).toEqual(["ensure", "body"]);
    expect(leasePaths(acquireSpy.mock.instances)).toEqual([roundBlob, briefBlob]);
  });

  test("compensableBrief restores the brief bytes when a later tx.write fails", async () => {
    const id = randomUUID();
    const roundBlob = `rounds/${id}.json`;
    const briefBlob = `round-briefs/${id}.json`;
    await writePrivateBlob(roundBlob, { id });
    await writePrivateBlob(briefBlob, { value: "original" });
    const originalBrief = await getPrivateBlockBlobClient(briefBlob).downloadToBuffer();
    const bodyError = new Error("round write failed");

    await expect(
      withRoundAndBriefLease(
        id,
        async (_roundLeaseId, _briefLeaseId, tx) => {
          await tx.write(briefBlob, async (leaseId) => {
            await writePrivateBlob(briefBlob, { value: "mutated" }, leaseId);
          });
          await tx.write(roundBlob, async () => {
            throw bodyError;
          });
        },
        {
          compensableBrief: true,
          reconcile: {
            event: "test.crossBlobReconcileRequired",
            properties: { roundId: id, operation: "lock" },
          },
        },
      ),
    ).rejects.toBe(bodyError);

    expect(await getPrivateBlockBlobClient(briefBlob).downloadToBuffer()).toEqual(originalBrief);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });
});

describe("runTransaction lease-conflict translation", () => {
  test("plain lease contention with leaseConflict http -> 503 LEASE_HELD", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const held = await holdOutOfBandLease(path);
    try {
      const err = await runTransaction(
        [{ path, container: "private", lease: "plain" }],
        async () => "never",
        { leaseConflict: "http" },
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({
        status: 503,
        code: "LEASE_HELD",
        detail: "Resource locked; retry shortly",
      });
    } finally {
      await held.releaseLease().catch(() => undefined);
    }
  });

  test("plain lease contention without leaseConflict propagates the raw 409", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const held = await holdOutOfBandLease(path);
    try {
      const err = await runTransaction(
        [{ path, container: "private", lease: "plain" }],
        async () => "never",
      ).catch((e: unknown) => e);

      expect(err).not.toBeInstanceOf(HttpError);
      expect((err as { statusCode?: number }).statusCode).toBe(409);
    } finally {
      await held.releaseLease().catch(() => undefined);
    }
  });

  test("a 409 escaping ensure with leaseConflict http -> 503 LEASE_HELD", async () => {
    const id = randomUUID();
    const path = `ensure-${id}.json`;
    const err = await runTransaction(
      [
        {
          path,
          container: "private",
          ensure: () =>
            Promise.reject(Object.assign(new Error("ensure conflict"), { statusCode: 409 })),
        },
      ],
      async () => "never",
      { leaseConflict: "http" },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 503, code: "LEASE_HELD" });
  });

  test("a 412 escaping the body with leaseConflict http -> 503 LEASE_LOST", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });

    const err = await runTransaction(
      [{ path, container: "private", lease: "plain" }],
      async () => {
        throw Object.assign(new Error("lease lost"), { statusCode: 412 });
      },
      { leaseConflict: "http" },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      status: 503,
      code: "LEASE_LOST",
      detail: "Resource lease lost; retry shortly",
    });
  });

  test("an HttpError(409) escaping the body is not translated", async () => {
    const id = randomUUID();
    const path = `item-${id}.json`;
    await writePrivateBlob(path, { kind: "item" });
    const conflict = new HttpError(409, "ALREADY_LINKED", "User is already linked");

    const err = await runTransaction(
      [{ path, container: "private" }],
      async () => {
        throw conflict;
      },
      { leaseConflict: "http" },
    ).catch((e: unknown) => e);

    expect(err).toBe(conflict);
  });
});

describe("translateLeaseConflict", () => {
  test.each([
    [409, "LEASE_HELD", "Resource locked; retry shortly"],
    [412, "LEASE_LOST", "Resource lease lost; retry shortly"],
  ])("translates statusCode %i to 503 %s", (statusCode, code, detail) => {
    const err = Object.assign(new Error("conflict"), { statusCode });
    let thrown: unknown;
    try {
      translateLeaseConflict(err);
    } catch (caught: unknown) {
      thrown = caught;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect(thrown).toMatchObject({ status: 503, code, detail });
  });

  test("rethrows any other error unchanged", () => {
    const other = new Error("other");
    let thrown: unknown;
    try {
      translateLeaseConflict(other);
    } catch (caught: unknown) {
      thrown = caught;
    }
    expect(thrown).toBe(other);
  });
});

describe("runTransaction compensation", () => {
  test("restores written compensable records byte-exact in reverse write order with the raw upload options", async () => {
    const id = randomUUID();
    const privatePath = `comp-private-${id}.json`;
    const publicPath = `comp-public-${id}.json`;
    await writePrivateBlob(privatePath, { value: "private-original" });
    await writeBlob(publicPath, { value: "public-original" });
    const originalPrivate = await getPrivateBlockBlobClient(privatePath).downloadToBuffer();
    const originalPublic = await getBlockBlobClient(publicPath).downloadToBuffer();

    const uploadSpy = vi.spyOn(BlockBlobClient.prototype, "upload");
    const bodyError = new Error("body failed after writes");
    let privateLease = "";
    let publicLease = "";

    await expect(
      runTransaction(
        [
          { path: publicPath, container: "public", compensable: true },
          { path: privatePath, container: "private", compensable: true },
        ],
        async (tx) => {
          privateLease = tx.leaseId(privatePath);
          publicLease = tx.leaseId(publicPath);
          await tx.write(privatePath, async (leaseId) => {
            await writePrivateBlob(privatePath, { value: "private-mutated" }, leaseId);
          });
          await tx.write(publicPath, async (leaseId) => {
            await writeBlob(publicPath, { value: "public-mutated" }, leaseId);
          });
          throw bodyError;
        },
        {
          reconcile: {
            event: "test.crossBlobReconcileRequired",
            properties: { roundId: "round-1", operation: "lock" },
          },
        },
      ),
    ).rejects.toBe(bodyError);

    const uploads = uploadSpy.mock.calls.map((call, index) => {
      const instance = uploadSpy.mock.instances[index] as BlockBlobClient;
      return {
        path: blobPathFromUrl(instance.url),
        data: Buffer.from(call[0]),
        options: call[2],
      };
    });

    expect(uploads.map((upload) => upload.path)).toEqual([
      privatePath,
      publicPath,
      publicPath,
      privatePath,
    ]);
    for (const restore of uploads.slice(2)) {
      expect(restore.options?.blobHTTPHeaders).toEqual({ blobContentType: "application/json" });
      expect(restore.options?.conditions).toEqual({
        leaseId: restore.path === privatePath ? privateLease : publicLease,
      });
    }
    expect(uploads[2].data).toEqual(originalPublic);
    expect(uploads[3].data).toEqual(originalPrivate);
    expect(await getPrivateBlockBlobClient(privatePath).downloadToBuffer()).toEqual(originalPrivate);
    expect(await getBlockBlobClient(publicPath).downloadToBuffer()).toEqual(originalPublic);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("a throwing first write is not marked written and is not restored", async () => {
    const id = randomUUID();
    const path = `comp-throw-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const original = await getPrivateBlockBlobClient(path).downloadToBuffer();
    const uploadSpy = vi.spyOn(BlockBlobClient.prototype, "upload");
    const firstError = new Error("write failed");
    const finalError = new Error("later body failure");

    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          let thrown: unknown;
          try {
            await tx.write(path, async () => {
              throw firstError;
            });
          } catch (err: unknown) {
            thrown = err;
          }
          expect(thrown).toBe(firstError);
          throw finalError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(finalError);

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(await getPrivateBlockBlobClient(path).downloadToBuffer()).toEqual(original);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("a retried attempt starts with clean compensation state", async () => {
    const id = randomUUID();
    const path = `comp-retry-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const originalUpload = BlockBlobClient.prototype.upload;
    let attempt = 0;
    let uploadsDuringAttemptTwo = 0;
    const uploadSpy = vi.spyOn(BlockBlobClient.prototype, "upload").mockImplementation(function (
      this: BlockBlobClient,
      data,
      length,
      options,
    ) {
      if (this.url.includes(path) && attempt === 2) {
        uploadsDuringAttemptTwo += 1;
        return Promise.reject(new Error("attempt two must not restore"));
      }
      return originalUpload.call(this, data, length, options);
    });
    const finalError = new Error("attempt two failed before writing");

    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          attempt += 1;
          if (attempt === 1) {
            await tx.write(path, async (leaseId) => {
              await writePrivateBlob(path, { value: "attempt-one" }, leaseId);
            });
            throw Object.assign(new Error("retryable"), { statusCode: 409 });
          }
          throw finalError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(finalError);

    expect(attempt).toBe(2);
    expect(uploadsDuringAttemptTwo).toBe(0);
    // Upload 1 is attempt one's write; upload 2 is attempt one's own restore.
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("writing the same compensable record twice keeps the pre-first-write snapshot", async () => {
    const id = randomUUID();
    const path = `comp-twice-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const original = await getPrivateBlockBlobClient(path).downloadToBuffer();
    const bodyError = new Error("body boom after two writes");

    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          await tx.write(path, async (leaseId) => {
            await writePrivateBlob(path, { value: "first" }, leaseId);
          });
          await tx.write(path, async (leaseId) => {
            await writePrivateBlob(path, { value: "second" }, leaseId);
          });
          throw bodyError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(bodyError);

    expect(await getPrivateBlockBlobClient(path).downloadToBuffer()).toEqual(original);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("does not restore a written non-compensable record", async () => {
    const id = randomUUID();
    const plainPath = `plain-${id}.json`;
    const compensablePath = `comp-${id}.json`;
    await writePrivateBlob(plainPath, { value: "plain-original" });
    await writePrivateBlob(compensablePath, { value: "comp-original" });
    const compensableOriginal =
      await getPrivateBlockBlobClient(compensablePath).downloadToBuffer();
    const bodyError = new Error("body boom");

    await expect(
      runTransaction(
        [
          { path: plainPath, container: "private" },
          { path: compensablePath, container: "private", compensable: true },
        ],
        async (tx) => {
          await tx.write(plainPath, async (leaseId) => {
            await writePrivateBlob(plainPath, { value: "plain-mutated" }, leaseId);
          });
          await tx.write(compensablePath, async (leaseId) => {
            await writePrivateBlob(compensablePath, { value: "comp-mutated" }, leaseId);
          });
          throw bodyError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(bodyError);

    const plainStored = JSON.parse(
      (await getPrivateBlockBlobClient(plainPath).downloadToBuffer()).toString("utf-8"),
    );
    expect(plainStored).toEqual({ value: "plain-mutated" });
    expect(await getPrivateBlockBlobClient(compensablePath).downloadToBuffer()).toEqual(
      compensableOriginal,
    );
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("emits the reconcile event once when a restore fails and rethrows the original body error", async () => {
    const id = randomUUID();
    const path = `comp-restore-fail-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const bodyError = new TypeError("body boom");
    const restoreError = new RangeError("restore boom");
    const originalUpload = BlockBlobClient.prototype.upload;
    let uploads = 0;
    vi.spyOn(BlockBlobClient.prototype, "upload").mockImplementation(function (
      this: BlockBlobClient,
      data,
      length,
      options,
    ) {
      if (this.url.includes(path)) {
        uploads += 1;
        if (uploads === 2) return Promise.reject(restoreError);
      }
      return originalUpload.call(this, data, length, options);
    });

    const properties = { roundId: "round-1", operation: "lock" };
    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          await tx.write(path, async (leaseId) => {
            await writePrivateBlob(path, { value: "mutated" }, leaseId);
          });
          throw bodyError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties } },
      ),
    ).rejects.toBe(bodyError);

    expect(telemetry.trackEvent).toHaveBeenCalledTimes(1);
    expect(telemetry.trackEvent).toHaveBeenCalledWith({
      name: "test.crossBlobReconcileRequired",
      properties: {
        ...properties,
        roundWriteError: "TypeError",
        rollbackError: "RangeError",
      },
    });
    const stored = JSON.parse(
      (await getPrivateBlockBlobClient(path).downloadToBuffer()).toString("utf-8"),
    );
    expect(stored).toEqual({ value: "mutated" });
  });

  test("concurrent writes to one compensable record share the pre-first-write snapshot", async () => {
    const id = randomUUID();
    const path = `comp-concurrent-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const original = await getPrivateBlockBlobClient(path).downloadToBuffer();
    const actualDownload: (this: BlockBlobClient) => Promise<Buffer> =
      BlockBlobClient.prototype.downloadToBuffer;
    let firstWriteDone: () => void = () => undefined;
    const firstWriteGate = new Promise<void>((resolve) => {
      firstWriteDone = resolve;
    });
    let downloadCalls = 0;
    const downloadSpy = vi
      .spyOn(BlockBlobClient.prototype, "downloadToBuffer")
      .mockImplementation(function (this: BlockBlobClient) {
        downloadCalls += 1;
        if (downloadCalls > 1) {
          return firstWriteGate.then(() => actualDownload.call(this));
        }
        return actualDownload.call(this);
      });
    const bodyError = new Error("body boom after concurrent writes");

    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          await Promise.all([
            tx.write(path, async (leaseId) => {
              await writePrivateBlob(path, { value: "first" }, leaseId);
              firstWriteDone();
            }),
            tx.write(path, async (leaseId) => {
              await writePrivateBlob(path, { value: "second" }, leaseId);
            }),
          ]);
          throw bodyError;
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(bodyError);

    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(await getPrivateBlockBlobClient(path).downloadToBuffer()).toEqual(original);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("waits for a delayed floating write before restoring and releasing leases", async () => {
    const id = randomUUID();
    const path = `comp-inflight-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const original = await getPrivateBlockBlobClient(path).downloadToBuffer();
    const uploadSpy = vi.spyOn(BlockBlobClient.prototype, "upload");
    let releaseLateWrite: () => void = () => undefined;
    const lateWriteGate = new Promise<void>((resolve) => {
      releaseLateWrite = resolve;
    });
    const releaseTimer = setTimeout(() => releaseLateWrite(), 30);
    const bodyError = new Error("body failed while a write was still in flight");

    try {
      await expect(
        runTransaction(
          [{ path, container: "private", compensable: true }],
          async (tx) => {
            void tx.write(path, async (leaseId) => {
              await lateWriteGate;
              await writePrivateBlob(path, { value: "late-write" }, leaseId);
            });
            throw bodyError;
          },
          {
            reconcile: {
              event: "test.crossBlobReconcileRequired",
              properties: { roundId: "round-1" },
            },
          },
        ),
      ).rejects.toBe(bodyError);
    } finally {
      clearTimeout(releaseTimer);
    }

    const uploads = uploadSpy.mock.calls.map((call, index) => ({
      data: Buffer.from(call[0]),
      options: call[2],
      path: blobPathFromUrl((uploadSpy.mock.instances[index] as BlockBlobClient).url),
    }));
    expect(uploads.map((upload) => upload.path)).toEqual([path, path]);
    expect(JSON.parse(uploads[0]?.data.toString("utf-8") ?? "null")).toEqual({
      value: "late-write",
    });
    expect(uploads[1]?.data).toEqual(original);
    expect(uploads[1]?.options?.conditions?.leaseId?.length).toBeGreaterThan(0);
    expect(await getPrivateBlockBlobClient(path).downloadToBuffer()).toEqual(original);
    expect(
      (await getPrivateContainer().getBlobClient(path).getProperties()).leaseState,
    ).toBe("available");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });

  test("a rejected floating write fails an otherwise successful body and restores written records", async () => {
    const id = randomUUID();
    const path = `comp-floating-reject-${id}.json`;
    await writePrivateBlob(path, { value: "original" });
    const original = await getPrivateBlockBlobClient(path).downloadToBuffer();
    const writeError = new Error("floating write failed");

    await expect(
      runTransaction(
        [{ path, container: "private", compensable: true }],
        async (tx) => {
          await tx.write(path, async (leaseId) => {
            await writePrivateBlob(path, { value: "mutated" }, leaseId);
          });
          void tx.write(path, async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw writeError;
          });
          return "body-success";
        },
        { reconcile: { event: "test.crossBlobReconcileRequired", properties: { roundId: "round-1" } } },
      ),
    ).rejects.toBe(writeError);

    expect(await getPrivateBlockBlobClient(path).downloadToBuffer()).toEqual(original);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
  });
});

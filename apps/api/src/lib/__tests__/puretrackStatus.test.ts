// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { BlockBlobClient } from "@azure/storage-blob";
import { BriefSchema } from "@bccweb/schemas";
import { afterEach, describe, expect, test, vi } from "vitest";

import { writePrivateBlob } from "../blob.js";
import * as blobJson from "../blobJson.js";
import {
  claimPureTrackAttempt,
  commitPureTrackReady,
  markPureTrackFailed,
  markPureTrackReady,
  mutatePureTrackEchoes,
  requestPureTrackAttempt,
  requeuePureTrackAttempt,
} from "../puretrackStatus.js";
import { renderBriefPdfHtml } from "../pdf.js";
import {
  briefFixture,
  bytes,
  readBrief,
  readRound,
  RESULT,
  roundFixture,
  seed,
  seedRound,
} from "./puretrackStatus.fixtures.js";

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

describe("PureTrack status and echo commits", () => {
  test("commits matching attempt and preserves scoring, frozen brief, and sign-to-fly slots", async () => {
    const round = roundFixture();
    const brief = briefFixture(round);
    await seed(round, brief);
    const signaturePath = `signatures/${round.id}/team-1-1-v4.json`;
    await writePrivateBlob(signaturePath, { immutable: "signature-ledger-entry" });
    const signatureBefore = await bytes(signaturePath);

    const result = await commitPureTrackReady(round.id, "attempt-A", "owner-A", RESULT);

    const updatedRound = await readRound(round.id);
    const updatedBrief = await readBrief(round.id);
    expect(result).toEqual({ committed: true });
    expect(updatedRound.pureTrack).toMatchObject({ status: "ready", attemptId: "attempt-A" });
    expect(updatedRound.scoring).toEqual(round.scoring);
    expect(updatedRound.teams.map((team) => team.pilots)).toEqual(
      round.teams.map((team) => team.pilots),
    );
    expect(updatedBrief).toMatchObject({
      hash: brief.hash,
      version: brief.version,
      versionHistory: brief.versionHistory,
      briefingTime: brief.briefingTime,
    });
    expect(await bytes(signaturePath)).toEqual(signatureBefore);
  });

  test("commits PureTrack echoes to the round only so the PDF brief has no links", async () => {
    const round = roundFixture();
    await seed(round, briefFixture(round));

    await commitPureTrackReady(round.id, "attempt-A", "owner-A", RESULT);

    const updatedRound = await readRound(round.id);
    const updatedBrief = await readBrief(round.id);
    expect(updatedRound.pureTrackGroupId).toBe(RESULT.roundGroupId);
    expect(updatedRound.teams.map((team) => team.pureTrackGroupId)).toEqual([101, 102]);
    expect(updatedBrief.pureTrackGroupName).toBeUndefined();
    expect(updatedBrief.pureTrackGroupSlug).toBeUndefined();
    expect(updatedBrief.teams.every((team) => team.pureTrackGroupId === undefined)).toBe(true);
    expect(updatedBrief.teams.every((team) => team.pureTrackGroupSlug === undefined)).toBe(true);
    expect(renderBriefPdfHtml(updatedBrief)).not.toContain("puretrack.io/group/");
  });

  test("commits a null result without creating or touching a brief", async () => {
    const round = roundFixture();
    await seedRound(round);

    const result = await commitPureTrackReady(round.id, "attempt-A", "owner-A", null);

    expect(result).toEqual({ committed: true });
    await expect(bytes(`round-briefs/${round.id}.json`)).rejects.toMatchObject({ statusCode: 404 });
    expect(await readRound(round.id)).not.toHaveProperty("pureTrackGroupId");
  });

  test("lets callers clear exact echoes through the compensated mutation primitive", async () => {
    const round = roundFixture();
    const brief = briefFixture(round);
    round.pureTrackGroupId = 200;
    brief.pureTrackGroupName = "stale";
    await seed(round, brief);

    const committed = await mutatePureTrackEchoes(round.id, ({ round: current, brief: frozen }) => {
      delete current.pureTrackGroupId;
      delete frozen.pureTrackGroupName;
      return true;
    });

    expect(committed).toBe(true);
    expect(await readRound(round.id)).not.toHaveProperty("pureTrackGroupId");
    expect(await readBrief(round.id)).not.toHaveProperty("pureTrackGroupName");
  });

  test("creates a schema-valid placeholder brief once through the schema write path", async () => {
    // Given
    const round = roundFixture();
    await seedRound(round);
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");
    const briefPath = `round-briefs/${round.id}.json`;

    // When
    await mutatePureTrackEchoes(round.id, () => false);
    const firstBytes = await bytes(briefPath);
    await mutatePureTrackEchoes(round.id, () => false);

    // Then
    const createCall = writeSpy.mock.calls.find(([path]) => path === briefPath);
    expect(createCall).toEqual([
      briefPath,
      BriefSchema,
      expect.objectContaining({
        roundId: round.id,
        date: "1970-01-01",
        siteName: "Pending",
        teams: [],
      }),
      undefined,
      { ifNoneMatch: "*" },
    ]);
    expect(BriefSchema.safeParse(await readBrief(round.id)).success).toBe(true);
    expect(await bytes(briefPath)).toEqual(firstBytes);
  });

  test("leaves the brief unchanged when the round-only commit fails", async () => {
    const round = roundFixture();
    const brief = briefFixture(round);
    await seed(round, brief);
    const beforeBrief = await bytes(`round-briefs/${round.id}.json`);
    const originalWrite = blobJson.writePrivateJson;
    vi.spyOn(blobJson, "writePrivateJson").mockImplementation(
      async (path, schema, data, leaseId, opts) => {
        if (path === `rounds/${round.id}.json`) throw new Error("injected round write failure");
        return originalWrite(path, schema, data, leaseId, opts);
      },
    );

    await expect(commitPureTrackReady(round.id, "attempt-A", "owner-A", RESULT)).rejects.toThrow(
      "injected round write failure",
    );

    expect(await bytes(`round-briefs/${round.id}.json`)).toEqual(beforeBrief);
    expect((await readRound(round.id)).pureTrack?.status).toBe("processing");
  });

  test("emits reconcile telemetry when a compensated echo mutation cannot restore the brief", async () => {
    const round = roundFixture();
    await seed(round, briefFixture(round));
    const originalWrite = blobJson.writePrivateJson;
    vi.spyOn(blobJson, "writePrivateJson").mockImplementation(
      async (path, schema, data, leaseId, opts) => {
        if (path === `rounds/${round.id}.json`) throw new Error("injected round write failure");
        return originalWrite(path, schema, data, leaseId, opts);
      },
    );
    const originalUpload = BlockBlobClient.prototype.upload;
    let briefUploads = 0;
    vi.spyOn(BlockBlobClient.prototype, "upload").mockImplementation(function (
      this: BlockBlobClient,
      data,
      length,
      options,
    ) {
      if (
        this.url.includes(`round-briefs/${round.id}.json`) &&
        options?.conditions?.leaseId !== undefined
      ) {
        briefUploads += 1;
        if (briefUploads === 2) return Promise.reject(new Error("injected rollback failure"));
      }
      return originalUpload.call(this, data, length, options);
    });

    await expect(mutatePureTrackEchoes(round.id, ({ round: current }) => {
      delete current.pureTrackGroupId;
      return true;
    })).rejects.toThrow(
      "injected round write failure",
    );

    expect((await readRound(round.id)).pureTrack?.status).toBe("processing");
    expect(telemetry.trackEvent).toHaveBeenCalledWith({
      name: "puretrack.crossBlobReconcileRequired",
      properties: expect.objectContaining({ roundId: round.id }),
    });
  });

  test("wrong attempts byte-preserve both blobs", async () => {
    const round = roundFixture();
    await seed(round, briefFixture(round));
    const roundPath = `rounds/${round.id}.json`;
    const briefPath = `round-briefs/${round.id}.json`;
    const beforeRound = await bytes(roundPath);
    const beforeBrief = await bytes(briefPath);

    const result = await commitPureTrackReady(round.id, "attempt-B", "owner-A", RESULT);

    expect(result).toEqual({ committed: false });
    expect(await bytes(roundPath)).toEqual(beforeRound);
    expect(await bytes(briefPath)).toEqual(beforeBrief);
  });

  test.each(["pending", "failed"] as const)(
    "rejects a ready commit when the matching attempt is %s",
    async (status) => {
      // Given
      const round = roundFixture();
      round.pureTrack = { ...round.pureTrack, status };
      await seed(round, briefFixture(round));
      const roundPath = `rounds/${round.id}.json`;
      const briefPath = `round-briefs/${round.id}.json`;
      const beforeRound = await bytes(roundPath);
      const beforeBrief = await bytes(briefPath);

      // When
      const result = await commitPureTrackReady(round.id, "attempt-A", "owner-A", RESULT);

      // Then
      expect(result).toEqual({ committed: false });
      expect(await bytes(roundPath)).toEqual(beforeRound);
      expect(await bytes(briefPath)).toEqual(beforeBrief);
    },
  );

  test("status CAS enforces round, active-status, attempt, and source-status guards", async () => {
    const round = roundFixture();
    await seed(round, briefFixture(round));

    const active = await requestPureTrackAttempt(round.id, {
      attemptId: "attempt-B",
    });
    const stale = await markPureTrackFailed(round.id, {
      attemptId: "attempt-B",
      error: "worker_failed",
    });

    expect(active).toEqual({ updated: false, previousStatus: "processing" });
    expect(stale).toEqual({ updated: false, previousStatus: "processing" });
  });

  test("starts a fresh eligible attempt and redacts unsafe failure details", async () => {
    const round = roundFixture();
    round.pureTrack = { status: "ready", attemptId: "attempt-A", updatedAt: "before" };
    await seed(round, briefFixture(round));

    const started = await requestPureTrackAttempt(round.id, {
      attemptId: "attempt-B",
      requestedBy: "user-B",
    });
    const failed = await markPureTrackFailed(round.id, {
      attemptId: "attempt-B",
      error: "email matt@example.test",
    });

    expect(started).toEqual({ updated: true, previousStatus: "ready" });
    expect(failed).toEqual({ updated: true, previousStatus: "pending" });
    expect((await readRound(round.id)).pureTrack).toMatchObject({
      status: "failed",
      attemptId: "attempt-B",
      requestedBy: "user-B",
      error: "PureTrack group operation failed",
    });
  });
});

describe("PureTrack attempt operations", () => {
  test("requestPureTrackAttempt rejects rounds that are not Locked or Complete", async () => {
    for (const status of ["Proposed", "Confirmed", "BriefComplete", "Cancelled"] as const) {
      const round = roundFixture();
      round.status = status;
      // Terminal previous attempt so only the round-status guard can reject.
      round.pureTrack = { ...round.pureTrack, status: "ready" };
      await seedRound(round);
      const roundPath = `rounds/${round.id}.json`;
      const before = await bytes(roundPath);

      const result = await requestPureTrackAttempt(round.id, { attemptId: "attempt-B" });

      expect(result).toEqual({ updated: false, previousStatus: "ready" });
      expect(await bytes(roundPath)).toEqual(before);
    }
  });

  test.each(["Locked", "Complete"] as const)(
    "requestPureTrackAttempt accepts a %s round with no active attempt",
    async (status) => {
      const round = roundFixture();
      round.status = status;
      round.pureTrack = { attemptId: "attempt-A", status: "ready", ownerToken: "owner-A", error: "old_error" };
      await seedRound(round);

      const result = await requestPureTrackAttempt(round.id, { attemptId: "attempt-B" });

      expect(result).toEqual({ updated: true, previousStatus: "ready" });
      const updated = (await readRound(round.id)).pureTrack;
      expect(updated).toMatchObject({ attemptId: "attempt-B", status: "pending" });
      expect(updated).not.toHaveProperty("requestedBy");
      expect(updated).not.toHaveProperty("ownerToken");
      expect(updated).not.toHaveProperty("error");
      expect(updated?.updatedAt).not.toBe("before");
    },
  );

  test("requestPureTrackAttempt supersedes a stale active attempt and drops old fields", async () => {
    const round = roundFixture();
    round.pureTrack = {
      attemptId: "attempt-A",
      status: "processing",
      ownerToken: "owner-A",
      error: "old_error",
      requestedBy: "user-A",
      updatedAt: new Date(Date.now() - 13 * 60 * 1000).toISOString(),
    };
    await seedRound(round);

    const result = await requestPureTrackAttempt(round.id, {
      attemptId: "attempt-B",
      requestedBy: "user-B",
    });

    expect(result).toEqual({ updated: true, previousStatus: "processing" });
    const updated = (await readRound(round.id)).pureTrack;
    expect(updated).toMatchObject({
      attemptId: "attempt-B",
      status: "pending",
      requestedBy: "user-B",
    });
    expect(updated).not.toHaveProperty("ownerToken");
    expect(updated).not.toHaveProperty("error");
  });

  test("requestPureTrackAttempt rejects a fresh active attempt and an invalid updatedAt", async () => {
    const fresh = roundFixture();
    fresh.pureTrack = {
      ...fresh.pureTrack,
      updatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    };
    await seedRound(fresh);
    const freshPath = `rounds/${fresh.id}.json`;
    const beforeFresh = await bytes(freshPath);
    expect(await requestPureTrackAttempt(fresh.id, { attemptId: "attempt-B" }))
      .toEqual({ updated: false, previousStatus: "processing" });
    expect(await bytes(freshPath)).toEqual(beforeFresh);

    const invalid = roundFixture();
    invalid.pureTrack = { ...invalid.pureTrack, updatedAt: "not-a-timestamp" };
    await seedRound(invalid);
    const invalidPath = `rounds/${invalid.id}.json`;
    const beforeInvalid = await bytes(invalidPath);
    expect(await requestPureTrackAttempt(invalid.id, { attemptId: "attempt-B" }))
      .toEqual({ updated: false, previousStatus: "processing" });
    expect(await bytes(invalidPath)).toEqual(beforeInvalid);
  });

  test("claimPureTrackAttempt rejects a wrong attempt and ready/failed/absent status", async () => {
    for (const status of ["ready", "failed"] as const) {
      const round = roundFixture();
      round.pureTrack = { ...round.pureTrack, status };
      await seedRound(round);
      const roundPath = `rounds/${round.id}.json`;
      const before = await bytes(roundPath);

      const result = await claimPureTrackAttempt(round.id, {
        attemptId: "attempt-A",
        ownerToken: "owner-B",
      });

      expect(result).toEqual({ updated: false, previousStatus: status });
      expect(await bytes(roundPath)).toEqual(before);
    }

    const absent = roundFixture();
    delete absent.pureTrack;
    await seedRound(absent);
    expect(await claimPureTrackAttempt(absent.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-B",
    })).toEqual({ updated: false });

    const wrongAttempt = roundFixture();
    await seedRound(wrongAttempt);
    const wrongPath = `rounds/${wrongAttempt.id}.json`;
    const beforeWrong = await bytes(wrongPath);
    expect(await claimPureTrackAttempt(wrongAttempt.id, {
      attemptId: "attempt-B",
      ownerToken: "owner-B",
    })).toEqual({ updated: false, previousStatus: "processing" });
    expect(await bytes(wrongPath)).toEqual(beforeWrong);
  });

  test.each(["pending", "processing"] as const)(
    "claimPureTrackAttempt accepts a %s attempt, sets the owner and clears the error",
    async (status) => {
      const round = roundFixture();
      round.pureTrack = {
        attemptId: "attempt-A",
        status,
        requestedBy: "user-A",
        error: "old_error",
      };
      await seedRound(round);

      const result = await claimPureTrackAttempt(round.id, {
        attemptId: "attempt-A",
        ownerToken: "owner-B",
      });

      expect(result).toEqual({ updated: true, previousStatus: status });
      const updated = (await readRound(round.id)).pureTrack;
      expect(updated).toMatchObject({
        attemptId: "attempt-A",
        status: "processing",
        ownerToken: "owner-B",
        requestedBy: "user-A",
      });
      expect(updated).not.toHaveProperty("error");
    },
  );

  test("markPureTrackReady rejects pending, wrong attempt, and wrong or missing owner", async () => {
    const pending = roundFixture();
    pending.pureTrack = { ...pending.pureTrack, status: "pending", ownerToken: "owner-A" };
    await seedRound(pending);
    const pendingPath = `rounds/${pending.id}.json`;
    const beforePending = await bytes(pendingPath);
    expect(await markPureTrackReady(pending.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-A",
    })).toEqual({ updated: false, previousStatus: "pending" });
    expect(await bytes(pendingPath)).toEqual(beforePending);

    for (const params of [
      { attemptId: "attempt-B", ownerToken: "owner-A" },
      { attemptId: "attempt-A", ownerToken: "owner-B" },
    ]) {
      const round = roundFixture();
      await seedRound(round);
      const roundPath = `rounds/${round.id}.json`;
      const before = await bytes(roundPath);
      expect(await markPureTrackReady(round.id, params))
        .toEqual({ updated: false, previousStatus: "processing" });
      expect(await bytes(roundPath)).toEqual(before);
    }

    const missingOwner = roundFixture();
    missingOwner.pureTrack = { attemptId: "attempt-A", status: "processing" };
    await seedRound(missingOwner);
    expect(await markPureTrackReady(missingOwner.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-A",
    })).toEqual({ updated: false, previousStatus: "processing" });
  });

  test("markPureTrackReady accepts a matching processing attempt and clears the error", async () => {
    const round = roundFixture();
    round.pureTrack = { ...round.pureTrack, status: "processing", ownerToken: "owner-A", error: "old_error" };
    await seedRound(round);

    const result = await markPureTrackReady(round.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-A",
    });

    expect(result).toEqual({ updated: true, previousStatus: "processing" });
    const updated = (await readRound(round.id)).pureTrack;
    expect(updated).toMatchObject({
      attemptId: "attempt-A",
      status: "ready",
      ownerToken: "owner-A",
    });
    expect(updated).not.toHaveProperty("error");
  });

  test("requeuePureTrackAttempt rejects wrong attempt/owner and non-processing statuses", async () => {
    const round = roundFixture();
    await seedRound(round);
    const roundPath = `rounds/${round.id}.json`;
    const before = await bytes(roundPath);
    expect(await requeuePureTrackAttempt(round.id, {
      attemptId: "attempt-B",
      ownerToken: "owner-A",
    })).toEqual({ updated: false, previousStatus: "processing" });
    expect(await requeuePureTrackAttempt(round.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-B",
    })).toEqual({ updated: false, previousStatus: "processing" });
    expect(await bytes(roundPath)).toEqual(before);

    for (const status of ["pending", "ready", "failed"] as const) {
      const other = roundFixture();
      other.pureTrack = { ...other.pureTrack, status, ownerToken: "owner-A" };
      await seedRound(other);
      expect(await requeuePureTrackAttempt(other.id, {
        attemptId: "attempt-A",
        ownerToken: "owner-A",
      })).toEqual({ updated: false, previousStatus: status });
    }
  });

  test("requeuePureTrackAttempt accepts a matching processing attempt, clears the error and preserves the owner", async () => {
    const round = roundFixture();
    round.pureTrack = { ...round.pureTrack, status: "processing", ownerToken: "owner-A", error: "old_error" };
    await seedRound(round);

    const result = await requeuePureTrackAttempt(round.id, {
      attemptId: "attempt-A",
      ownerToken: "owner-A",
    });

    expect(result).toEqual({ updated: true, previousStatus: "processing" });
    const updated = (await readRound(round.id)).pureTrack;
    expect(updated).toMatchObject({
      attemptId: "attempt-A",
      status: "pending",
      ownerToken: "owner-A",
    });
    expect(updated).not.toHaveProperty("error");
  });

  test("markPureTrackFailed rejects wrong attempt, wrong owner, and non-active statuses", async () => {
    const round = roundFixture();
    await seedRound(round);
    const roundPath = `rounds/${round.id}.json`;
    const before = await bytes(roundPath);
    expect(await markPureTrackFailed(round.id, {
      attemptId: "attempt-B",
      error: "worker_failed",
    })).toEqual({ updated: false, previousStatus: "processing" });
    expect(await markPureTrackFailed(round.id, {
      attemptId: "attempt-A",
      error: "worker_failed",
      ownerToken: "owner-B",
    })).toEqual({ updated: false, previousStatus: "processing" });
    expect(await bytes(roundPath)).toEqual(before);

    for (const status of ["ready", "failed"] as const) {
      const other = roundFixture();
      other.pureTrack = { ...other.pureTrack, status };
      await seedRound(other);
      expect(await markPureTrackFailed(other.id, {
        attemptId: "attempt-A",
        error: "worker_failed",
      })).toEqual({ updated: false, previousStatus: status });
    }
  });

  test.each(["pending", "processing"] as const)(
    "markPureTrackFailed accepts a %s attempt with and without an owner token",
    async (status) => {
      for (const ownerToken of [undefined, "owner-A"] as const) {
        const round = roundFixture();
        round.pureTrack = { attemptId: "attempt-A", status, ownerToken: "owner-A" };
        await seedRound(round);

        const result = await markPureTrackFailed(round.id, {
          attemptId: "attempt-A",
          error: "worker_failed",
          ...(ownerToken === undefined ? {} : { ownerToken }),
        });

        expect(result).toEqual({ updated: true, previousStatus: status });
        expect((await readRound(round.id)).pureTrack).toMatchObject({
          attemptId: "attempt-A",
          status: "failed",
          error: "worker_failed",
        });
      }
    },
  );

  test("markPureTrackFailed sanitises unsafe error text and keeps safe codes", async () => {
    const round = roundFixture();
    round.pureTrack = { ...round.pureTrack, status: "pending" };
    await seedRound(round);

    await markPureTrackFailed(round.id, { attemptId: "attempt-A", error: "email matt@example.test" });
    expect((await readRound(round.id)).pureTrack?.error).toBe("PureTrack group operation failed");

    const safe = roundFixture();
    safe.pureTrack = { ...safe.pureTrack, status: "pending" };
    await seedRound(safe);
    await markPureTrackFailed(safe.id, { attemptId: "attempt-A", error: "enqueue_failed" });
    expect((await readRound(safe.id)).pureTrack?.error).toBe("enqueue_failed");
  });
});

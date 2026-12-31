// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * End-to-end brief lifecycle integration test (Vitest, NOT real HTTP).
 *
 * Exercises the FULL brief journey via registered API handlers: the brief is
 * seeded at round-create, edited through PUT /brief (read-merge of the editable
 * subset), frozen at brief-complete, signed against the frozen hash, then locked
 * with derived teams refreshed.
 *
 * Brief mutations go through `createRound`, `updateRoundBrief`,
 * `briefCompleteRound`, or `lockRound`. The round (to stamp a lock-time snapshot
 * the roster gate needs) plus other entities (users, pilots, clubs, sites,
 * seasons, wording) ARE seeded directly.
 */

import type { Round, RoundBrief } from "@bccweb/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { invoke, invokeQueue, makeAuthRequest } from "../../__tests__/helpers/api.js";
import {
  ensureSignToFlyWording,
  privateBlobExists,
  readPrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import * as pureTrackGroups from "../../lib/puretrackGroups.js";

// ─── External-service mocks (deterministic + no real I/O) ─────────────────────
const pdfMock = vi.hoisted(() => ({
  generateBriefPdf: vi.fn(),
}));
vi.mock("../../lib/pdf.js", () => ({
  generateBriefPdf: pdfMock.generateBriefPdf,
}));

const emailMock = vi.hoisted(() => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
  briefHtmlBody: vi.fn().mockReturnValue("<p>brief</p>"),
  briefPlainText: vi.fn().mockReturnValue("brief"),
}));
vi.mock("../../lib/email.js", () => ({
  sendEmail: emailMock.sendEmail,
  briefHtmlBody: emailMock.briefHtmlBody,
  briefPlainText: emailMock.briefPlainText,
}));

vi.mock("../../lib/queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/queue.js")>()),
  enqueueBriefPdf: vi.fn(),
  enqueuePureTrackGroupJob: vi.fn(),
}));

// CRITICAL: the default 15s renewIntervalMs trips the leaseDurationSec*500
// safety guard in apps/api/src/lib/blob.ts. Forcing 1s keeps lockRound alive
// for the duration of this test. See plan T2 / lockRoundPreservesNarrative.test.ts.
vi.mock("../../lib/blob.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/blob.js")>();
  return {
    ...actual,
    withLeaseRenewing: <T>(
      path: string,
      fn: (leaseId: string) => Promise<T>,
      opts: Parameters<typeof actual.withLeaseRenewing>[2] = {},
    ) => actual.withLeaseRenewing(path, fn, { renewIntervalMs: 1_000, ...opts }),
    withPrivateLeaseRenewing: <T>(
      path: string,
      fn: (leaseId: string) => Promise<T>,
      opts: Parameters<typeof actual.withPrivateLeaseRenewing>[2] = {},
    ) => actual.withPrivateLeaseRenewing(path, fn, { renewIntervalMs: 1_000, ...opts }),
  };
});

// Register handlers (side-effectful imports)
import { enqueueBriefPdf, enqueuePureTrackGroupJob } from "../../lib/queue.js";
import "../roundsMutate.js";
import "../teams.js";
import "../signatures.js";
import "../signaturesReflect.js";
import "../brief.js";

describe("brief lifecycle end-to-end via API handlers (no direct brief blob writes)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pdfMock.generateBriefPdf.mockResolvedValue(Buffer.from("%PDF-1.4 e2e"));
    vi.mocked(enqueueBriefPdf).mockResolvedValue(undefined);
    vi.mocked(enqueuePureTrackGroupJob).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("create seeds brief -> PUT /brief edit -> brief-complete freezes -> sign -> lock refreshes derived", async () => {
    const createPureTrackGroupsSpy = vi.spyOn(pureTrackGroups, "createPureTrackGroups");
    const built = await buildRound({
      state: "Proposed",
      organisingClubName: "E2E Test Club",
      siteName: "Milk Hill",
      briefTimes: { briefingTime: "10:00", landByTime: "18:00", checkInByTime: "19:00" },
      teams: [{ teamName: "Alpha", clubName: "E2E Test Club", slots: [{}] }],
    });
    const roundId = built.id;
    const teamId = built.round.teams[0].id;
    const slotUser = built.teams[0].slots[0].pilotUser;
    if (!slotUser) throw new Error("e2e fixture: missing pilot user");
    const base = {
      adminUserId: built.admin.id,
      adminEmail: built.admin.email,
      pilotUserId: slotUser.id,
      pilotEmail: slotUser.email,
    };
    await ensureSignToFlyWording();
    // Brief is seeded at round-create, not at confirm.
    expect(await privateBlobExists(`round-briefs/${roundId}.json`)).toBe(true);

    const confirmRes = await invoke(
      "confirmRound",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "POST",
        params: { id: roundId },
      }),
    );
    expect(confirmRes.status).toBe(200);
    expect((confirmRes.jsonBody as Round).status).toBe("Confirmed");

    const getRes1 = await invoke(
      "getRoundBrief",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "GET",
        params: { id: roundId },
      }),
    );
    expect(getRes1.status).toBe(200);
    const brief1 = getRes1.jsonBody as RoundBrief;
    expect(brief1.briefingTime).toBe("10:00");
    expect(brief1.hash).toBeUndefined();
    expect(brief1.airspaceAndHazards).toBeUndefined();

    const putRes = await invoke(
      "updateRoundBrief",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "PUT",
        params: { id: roundId },
        body: {
          airspaceAndHazards: "E2E test airspace",
          briefersNotes: "E2E briefer notes",
          briefer: { name: "E2E Briefer" },
        },
      }),
    );
    expect(putRes.status).toBe(200);
    expect((putRes.jsonBody as RoundBrief).airspaceAndHazards).toBe("E2E test airspace");

    const briefCompleteRes = await invoke(
      "briefCompleteRound",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "POST",
        params: { id: roundId },
      }),
    );
    expect(briefCompleteRes.status).toBe(200);
    expect((briefCompleteRes.jsonBody as Round).status).toBe("BriefComplete");
    const frozenBrief = (await readPrivateJson<RoundBrief>(`round-briefs/${roundId}.json`))!;
    expect(frozenBrief.hash).toBeTruthy();
    expect(frozenBrief.teams).toHaveLength(1);

    const signRes = await invoke(
      "signOwnSlot",
      makeAuthRequest(base.pilotUserId, base.pilotEmail, {
        method: "POST",
        params: { roundId, teamId, place: "1" },
        headers: {
          "x-forwarded-for": "203.0.113.42, 10.0.0.1",
          "user-agent": "brief-lifecycle-e2e",
        },
      }),
    );
    expect(signRes.status).toBe(201);
    await invokeQueue("signToFlyReflect", { roundId }, {});
    const roundAfterSign = await readPrivateJson<Round>(`rounds/${roundId}.json`);
    expect(roundAfterSign?.teams[0]?.pilots[0]?.signToFly).toBe(true);

    vi.mocked(enqueuePureTrackGroupJob).mockImplementationOnce(async (job) => {
      const committed = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
      expect(committed?.status).toBe("Locked");
      expect(committed?.pureTrack).toMatchObject({ status: "pending", attemptId: job.attemptId });
    });
    const lockRes = await invoke(
      "lockRound",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "POST",
        params: { id: roundId },
      }),
    );
    expect(lockRes.status).toBe(200);
    const lockedRound = (await readPrivateJson<Round>(`rounds/${roundId}.json`))!;
    expect(lockedRound.status).toBe("Locked");
    expect(lockedRound.brief?.pdfStatus).toBe("pending");
    expect(lockedRound.brief?.pdfAttemptId).toBeTruthy();
    expect(lockedRound.pureTrack?.status).toBe("pending");
    expect(lockedRound.pureTrack?.attemptId).toBeTruthy();
    expect(enqueueBriefPdf).toHaveBeenCalledTimes(1);
    expect(enqueueBriefPdf).toHaveBeenCalledWith({
      roundId,
      briefVersion: lockedRound.brief?.version,
      pdfAttemptId: lockedRound.brief?.pdfAttemptId,
    });
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledTimes(1);
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledWith({
      roundId,
      attemptId: lockedRound.pureTrack?.attemptId,
    });
    expect(createPureTrackGroupsSpy).not.toHaveBeenCalled();
    expect(pdfMock.generateBriefPdf).not.toHaveBeenCalled();
    expect(emailMock.sendEmail).not.toHaveBeenCalled();
    expect(await privateBlobExists(`round-briefs/${roundId}.pdf`)).toBe(false);

    const getRes2 = await invoke(
      "getRoundBrief",
      makeAuthRequest(base.adminUserId, base.adminEmail, {
        method: "GET",
        params: { id: roundId },
      }),
    );
    expect(getRes2.status).toBe(200);
    const brief2 = getRes2.jsonBody as RoundBrief;
    // Edits preserved across brief-complete + lock; derived teams rebuilt.
    expect(brief2.airspaceAndHazards).toBe("E2E test airspace");
    expect(brief2.briefersNotes).toBe("E2E briefer notes");
    expect(brief2.teams).toHaveLength(1);
    expect(brief2.teams[0]?.pilots?.[0]?.snapshot).toBeTruthy();
  });
});

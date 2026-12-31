// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Unit contract for the round brief module (lib/roundBrief.ts, issue #287):
 * the validated path family it delegates to the leaf, its two read primitives,
 * the required/frozen-brief rejections, the freeze/version/hash/material rules,
 * the seed document and the Brief Publication pointer built at lock.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Round, RoundBrief, Signature } from "@bccweb/types";
import { BriefSchema } from "@bccweb/schemas";

import { writePrivateBlob } from "../blob.js";
import * as blobJson from "../blobJson.js";
import { HttpError } from "../http.js";
import {
  BRIEF_HASH_MISMATCH_MESSAGE,
  BRIEF_REQUIRED_MESSAGE,
  assertFrozenBriefIntact,
  buildBriefTeams,
  buildInitialBrief,
  buildPublication,
  computeBriefHash,
  createBriefFromRound,
  ensureBriefPlaceholder,
  freezeBrief,
  isFrozenBriefIntact,
  mergeBriefForLock,
  readBrief,
  readBriefForLease,
  readBriefOrNull,
  requireBriefForFreeze,
  requireFrozenBrief,
  writeBrief,
} from "../roundBrief.js";
import {
  briefImagePath,
  briefImagePrefix,
  briefPath,
  briefPdfPath,
} from "../roundPaths.js";
import { signatureLedgerView } from "../signTofly/resolution.js";

const telemetry = vi.hoisted(() => ({
  trackTrace: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => telemetry,
}));

afterEach(() => {
  vi.restoreAllMocks();
  telemetry.trackTrace.mockClear();
});

const BRIEF_REQUIRED_DETAIL =
  "A round brief is required for this step — create or complete the brief before retrying";
const LOCK_HASH_MISMATCH =
  "Brief material no longer matches its frozen sign-to-fly hash — reopen and re-complete the round before locking";

function roundFixture(overrides: Partial<Round> = {}): Round {
  const id = randomUUID();
  return {
    id,
    date: "2026-07-05",
    status: "Confirmed",
    isLocked: false,
    maxTeams: 2,
    minimumScore: 5,
    site: { id: "site-1", name: "Test Site" },
    organisingClub: { id: "club-1", name: "Test Club" },
    season: { year: 2026 },
    teams: [
      {
        id: "team-1",
        teamName: "Falcons",
        club: { id: "club-1", name: "Test Club" },
        score: 0,
        pilots: [
          {
            placeInTeam: 1,
            isScoring: true,
            status: "Filled",
            accountedFor: false,
            signToFly: true,
            noScore: false,
            pilotPoints: 0,
            pilotId: "pilot-1",
            snapshot: null,
            flight: null,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function briefFixture(overrides: Partial<RoundBrief> = {}): RoundBrief {
  return {
    roundId: randomUUID(),
    generatedAt: "2026-07-05T10:00:00.000Z",
    date: "2026-07-05",
    siteName: "Test Site",
    version: 1,
    teams: [],
    ...overrides,
  };
}

function signatureFixture(roundId: string, briefVersion: number): Signature {
  return {
    id: randomUUID(),
    roundId,
    teamId: "team-1",
    place: 1,
    pilotId: "pilot-1",
    userId: "user-1",
    signedAt: "2026-07-05T11:00:00.000Z",
    briefVersion,
    briefHash: "any",
    wordingVersion: 1,
    wordingHash: "any",
    ip: null,
    userAgent: null,
    source: "pilot-self",
  };
}

async function seedBrief(brief: RoundBrief): Promise<void> {
  await writeBrief(brief.roundId, brief);
}

function expectHttpError(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    return err as HttpError;
  }
  throw new Error("expected an HttpError");
}

describe("round brief paths (delegated to the roundPaths leaf)", () => {
  const id = "round-1";

  test("builds the json, pdf, image and image-prefix paths", () => {
    expect(briefPath(id)).toBe("round-briefs/round-1.json");
    expect(briefPdfPath(id)).toBe("round-briefs/round-1.pdf");
    expect(briefImagePath(id, "abc.png")).toBe("round-briefs/round-1/abc.png");
    expect(briefImagePrefix(id)).toBe("round-briefs/round-1/");
  });

  test.each(["../x", "a/b", "a b", "", "..", "back\\slash"])(
    "rejects an unsafe id %j on every brief builder",
    (badId) => {
      for (const build of [
        () => briefPath(badId),
        () => briefPdfPath(badId),
        () => briefImagePath(badId, "a.png"),
        () => briefImagePrefix(badId),
      ]) {
        const err = expectHttpError(build);
        expect(err.status).toBe(400);
        expect(err.code).toBe("INVALID_BLOB_PATH");
      }
    },
  );

  test("rejects an unsafe image file segment", () => {
    const err = expectHttpError(() => briefImagePath(id, "../x.png"));
    expect(err.status).toBe(400);
    expect(err.code).toBe("INVALID_BLOB_PATH");
  });
});

describe("round brief reads", () => {
  test("readBrief returns the stored brief", async () => {
    const brief = briefFixture();
    await seedBrief(brief);

    await expect(readBrief(brief.roundId)).resolves.toEqual(brief);
    await expect(readBriefForLease(brief.roundId)).resolves.toEqual(brief);
  });

  test("readBrief throws a storage 404 for a missing brief", async () => {
    const missingId = randomUUID();
    await expect(readBrief(missingId)).rejects.toMatchObject({ statusCode: 404 });
  });

  test("readBriefOrNull maps a missing brief to null", async () => {
    await expect(readBriefOrNull(randomUUID())).resolves.toBeNull();
  });

  test("readBriefOrNull returns the brief when present", async () => {
    const brief = briefFixture();
    await seedBrief(brief);

    await expect(readBriefOrNull(brief.roundId)).resolves.toEqual(brief);
  });

  test("readBriefOrNull rethrows a non-404 storage failure unchanged", async () => {
    const boom = Object.assign(new Error("storage unavailable"), { statusCode: 503 });
    vi.spyOn(blobJson, "readJson").mockRejectedValueOnce(boom);

    await expect(readBriefOrNull(randomUUID())).rejects.toBe(boom);
  });

  test("writeBrief persists under the brief's path", async () => {
    const brief = briefFixture();
    await writeBrief(brief.roundId, brief);
    await expect(readBrief(brief.roundId)).resolves.toEqual(brief);
  });
});

describe("required / frozen brief rejections", () => {
  test("requireBriefForFreeze rejects a missing brief with the shared BRIEF_REQUIRED detail", () => {
    expect(BRIEF_REQUIRED_MESSAGE).toBe(BRIEF_REQUIRED_DETAIL);
    const err = expectHttpError(() => requireBriefForFreeze(null));
    expect(err.status).toBe(409);
    expect(err.code).toBe("BRIEF_REQUIRED");
    expect(err.detail).toBe(BRIEF_REQUIRED_DETAIL);
  });

  test("requireBriefForFreeze passes an unfrozen brief through", () => {
    const brief = briefFixture();
    expect(requireBriefForFreeze(brief)).toBe(brief);
  });

  test("requireFrozenBrief rejects a missing or unfrozen brief with BRIEF_REQUIRED", () => {
    for (const brief of [null, briefFixture()]) {
      const err = expectHttpError(() => requireFrozenBrief(brief));
      expect(err.status).toBe(409);
      expect(err.code).toBe("BRIEF_REQUIRED");
      expect(err.detail).toBe(BRIEF_REQUIRED_DETAIL);
    }
  });

  test("requireFrozenBrief keeps signing's own BRIEF_HASH_MISMATCH detail", () => {
    expect(BRIEF_HASH_MISMATCH_MESSAGE).toBe("Round brief changed since it was finalised");
    const brief = briefFixture({ hash: "tampered" });
    const err = expectHttpError(() => requireFrozenBrief(brief));
    expect(err.status).toBe(409);
    expect(err.code).toBe("BRIEF_HASH_MISMATCH");
    expect(err.detail).toBe("Round brief changed since it was finalised");
  });

  test("requireFrozenBrief returns an intact frozen brief", () => {
    const brief = briefFixture();
    brief.hash = computeBriefHash(brief);
    expect(requireFrozenBrief(brief)).toBe(brief);
  });
});

describe("frozen-brief integrity", () => {
  test("isFrozenBriefIntact is true only for a matching frozen hash", () => {
    const intact = briefFixture();
    intact.hash = computeBriefHash(intact);

    expect(isFrozenBriefIntact(intact)).toBe(true);
    expect(isFrozenBriefIntact(briefFixture())).toBe(false);
    expect(isFrozenBriefIntact({ ...intact, hash: "tampered" })).toBe(false);
  });

  test("assertFrozenBriefIntact passes an intact brief silently", () => {
    const brief = briefFixture();
    brief.hash = computeBriefHash(brief);

    expect(() => assertFrozenBriefIntact(brief.roundId, brief)).not.toThrow();
    expect(telemetry.trackTrace).not.toHaveBeenCalled();
  });

  test("assertFrozenBriefIntact rejects a tampered brief with the lock detail and one trace", () => {
    const brief = briefFixture({ hash: "tampered" });
    const err = expectHttpError(() => assertFrozenBriefIntact(brief.roundId, brief));

    expect(err.status).toBe(409);
    expect(err.code).toBe("BRIEF_HASH_MISMATCH");
    expect(err.detail).toBe(LOCK_HASH_MISMATCH);
    expect(telemetry.trackTrace).toHaveBeenCalledTimes(1);
    expect(telemetry.trackTrace).toHaveBeenCalledWith({
      message: "brief.lockHashMismatch",
      properties: { roundId: brief.roundId },
    });
  });

  test("assertFrozenBriefIntact rejects an unfrozen brief", () => {
    const brief = briefFixture();
    const err = expectHttpError(() => assertFrozenBriefIntact(brief.roundId, brief));
    expect(err.code).toBe("BRIEF_HASH_MISMATCH");
  });
});

describe("freezeBrief", () => {
  test("first freeze sets the hash, keeps version 1 and refreshes the derived fields", () => {
    const round = roundFixture();
    const brief = briefFixture({ roundId: round.id, siteName: "Stale", version: 1 });
    const teams = [{ teamName: "Falcons", clubName: "Test Club", pilots: [] }];

    const result = freezeBrief({
      round,
      brief,
      teams,
      ledger: signatureLedgerView([]),
      callerUserId: "coord-1",
      now: "2026-07-05T12:00:00.000Z",
    });

    expect(result).toEqual({ invalidatedSignatureCount: 0 });
    expect(brief.hash).toBe(computeBriefHash(brief));
    expect(brief.version).toBe(1);
    expect(brief.versionHistory ?? []).toHaveLength(0);
    expect(brief.teams).toEqual(teams);
    expect(brief.siteName).toBe(round.site.name);
    expect(brief.date).toBe(round.date);
    expect(brief.organisingClubName).toBe(round.organisingClub?.name);
  });

  test("a material change archives the superseded version with createdBy: callerUserId, bumps and invalidates", () => {
    const round = roundFixture();
    const brief = briefFixture({ roundId: round.id, version: 1, hash: "STALE-HASH-V1" });
    const ledger = signatureLedgerView([signatureFixture(round.id, 1)]);

    const result = freezeBrief({
      round,
      brief,
      teams: [],
      ledger,
      callerUserId: "coord-7",
      now: "2026-07-05T12:00:00.000Z",
    });

    expect(result).toEqual({ invalidatedSignatureCount: 1 });
    expect(brief.version).toBe(2);
    expect(brief.versionHistory).toEqual([
      {
        version: 1,
        hash: "STALE-HASH-V1",
        createdAt: brief.generatedAt,
        createdBy: "coord-7",
        supersededAt: "2026-07-05T12:00:00.000Z",
      },
    ]);
    expect(brief.hash).toBe(computeBriefHash(brief));
    expect(round.teams[0]?.pilots[0]?.signToFly).toBe(false);
  });

  test("a non-material change leaves the version and history untouched", () => {
    const round = roundFixture();
    const brief = briefFixture({
      roundId: round.id,
      version: 3,
      hash: computeBriefHash(briefFixture({ roundId: round.id, version: 3 })),
      briefer: { name: "Alice" },
    });
    const ledger = signatureLedgerView([signatureFixture(round.id, 3)]);

    const result = freezeBrief({
      round,
      brief,
      teams: [],
      ledger,
      callerUserId: "coord-7",
      now: "2026-07-05T12:00:00.000Z",
    });

    expect(result).toEqual({ invalidatedSignatureCount: 0 });
    expect(brief.version).toBe(3);
    expect(brief.versionHistory ?? []).toHaveLength(0);
    expect(round.teams[0]?.pilots[0]?.signToFly).toBe(true);
  });
});

describe("buildBriefTeams / mergeBriefForLock", () => {
  test("buildBriefTeams keeps the team but drops a Filled slot with no snapshot", async () => {
    const round = roundFixture();
    expect(await buildBriefTeams(round)).toEqual([
      { teamName: "Falcons", clubName: "Test Club", pilots: [] },
    ]);
  });

  test("mergeBriefForLock refreshes non-material parts and keeps the frozen identity", async () => {
    const round = roundFixture({
      date: "2026-08-08",
      site: { id: "site-1", name: "Fresh Site" },
      organisingClub: { id: "club-2", name: "Fresh Club" },
      pureTrackGroupName: "Fresh Group",
      pureTrackGroupSlug: "fresh-group",
      teams: [],
    });
    const existing = briefFixture({
      roundId: round.id,
      hash: "frozen-hash",
      version: 4,
      briefingTime: "09:00",
      briefer: { name: "Alice" },
      versionHistory: [
        {
          version: 3,
          hash: "older-hash",
          createdAt: "2026-07-01T10:00:00.000Z",
          createdBy: "coord-1",
        },
      ],
    });

    const merged = await mergeBriefForLock(round, existing);

    expect(merged.teams).toEqual([]);
    expect(merged.date).toBe("2026-08-08");
    expect(merged.siteName).toBe("Fresh Site");
    expect(merged.organisingClubName).toBe("Fresh Club");
    expect(merged.pureTrackGroupName).toBe("Fresh Group");
    expect(merged.pureTrackGroupSlug).toBe("fresh-group");
    expect(merged.briefingTime).toBe("09:00");
    expect(merged.briefer).toEqual({ name: "Alice" });
    expect(merged.version).toBe(4);
    expect(merged.versionHistory).toEqual(existing.versionHistory);
    expect(merged.hash).toBe("frozen-hash");
  });
});

describe("buildPublication", () => {
  test("builds the exact round.brief pointer, bumping the existing version", () => {
    const roundId = randomUUID();
    const round = roundFixture({
      id: roundId,
      brief: { version: 2, pdfStatus: "ready" },
    });

    const publication = buildPublication(round, {
      roundId,
      briefGeneratedAt: "2026-07-05T10:00:00.000Z",
      pdfAttemptId: "attempt-1",
    });

    expect(publication).toEqual({
      version: 3,
      jsonPath: `round-briefs/${roundId}.json`,
      pdfPath: `round-briefs/${roundId}.pdf`,
      generatedAt: "2026-07-05T10:00:00.000Z",
      pdfStatus: "pending",
      pdfError: undefined,
      pdfUpdatedAt: expect.any(String),
      pdfAttemptId: "attempt-1",
    });
  });

  test("starts at version 1 when the round has no publication pointer", () => {
    const round = roundFixture();
    const publication = buildPublication(round, {
      roundId: round.id,
      briefGeneratedAt: "2026-07-05T10:00:00.000Z",
      pdfAttemptId: "attempt-1",
    });

    expect(publication.version).toBe(1);
  });
});

describe("buildInitialBrief / createBriefFromRound / ensureBriefPlaceholder", () => {
  test("buildInitialBrief returns the seed document with the site guide URL", async () => {
    const round = roundFixture({
      site: {
        id: "site-1",
        name: "Milk Hill",
        parkingW3W: "a.b.c",
        briefingW3W: "d.e.f",
        takeOffW3W: "g.h.i",
      },
    });
    await writePrivateBlob("sites/site-1.json", {
      id: "site-1",
      name: "Milk Hill",
      status: "Active",
      clubId: "club-1",
      guideUrl: "https://example.com/guide",
    });

    const brief = await buildInitialBrief(round, {
      briefingTime: "10:00",
      checkInByTime: "19:00",
      landByTime: "18:00",
    });

    expect(brief).toEqual({
      roundId: round.id,
      generatedAt: expect.any(String),
      date: round.date,
      siteName: "Milk Hill",
      guideUrl: "https://example.com/guide",
      parkingW3W: "a.b.c",
      briefingW3W: "d.e.f",
      takeOffW3W: "g.h.i",
      briefingTime: "10:00",
      checkInByTime: "19:00",
      landByTime: "18:00",
      organisingClubName: "Test Club",
      pureTrackGroupName: undefined,
      pureTrackGroupSlug: undefined,
      imagePaths: [],
      version: 1,
      teams: [],
    });
    expect(brief.hash).toBeUndefined();
  });

  test("buildInitialBrief tolerates a missing site blob", async () => {
    const round = roundFixture({ site: { id: randomUUID(), name: "No Site Blob" } });
    const brief = await buildInitialBrief(round);
    expect(brief.guideUrl).toBeUndefined();
  });

  test("createBriefFromRound writes the seed create-only and never overwrites an existing brief", async () => {
    const round = roundFixture({ site: { id: randomUUID(), name: "Milk Hill" } });

    const created = await createBriefFromRound(round);
    await expect(readBrief(round.id)).resolves.toEqual(BriefSchema.parse(created));

    const existing = briefFixture({ roundId: round.id, siteName: "Existing" });
    await writeBrief(round.id, existing);
    await createBriefFromRound(round);
    await expect(readBrief(round.id)).resolves.toEqual(existing);
  });

  test("ensureBriefPlaceholder create-or-skips the PureTrack placeholder", async () => {
    const roundId = randomUUID();
    await ensureBriefPlaceholder(roundId);
    const first = await readBrief(roundId);
    expect(first).toMatchObject({
      roundId,
      date: "1970-01-01",
      siteName: "Pending",
      teams: [],
    });

    await ensureBriefPlaceholder(roundId);
    await expect(readBrief(roundId)).resolves.toEqual(first);
  });
});

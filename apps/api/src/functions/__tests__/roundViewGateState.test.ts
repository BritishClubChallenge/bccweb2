// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * `GET /api/rounds/{id}` gate state (#281, RED-FIRST).
 *
 * For a caller who can manage the round, the round view carries
 * `gateState: { lock, complete }`, each `RoundGateFailure | null`, derived from
 * the SAME predicates the lock/complete handlers enforce:
 *
 *   - `lock`     = `readRoundSignatureLedger(id).resolveAgainst(brief)
 *                    .unsignedSlots(round)` (never `slot.signToFly`, which is
 *                    materialized asynchronously),
 *   - `complete` = `findUnaccountedSlots(round)`.
 *
 * Non-managers must receive the exact round body they get today, with no
 * `gateState` key. A brief/ledger read failure degrades that entry to `null`
 * and logs once; the view still answers 200.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PilotSlot, Round, RoundBrief, Signature } from "@bccweb/types";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import { makeUser, writePrivateJson } from "../../__tests__/helpers/seed.js";
import { computeBriefHash } from "../../lib/signTofly/briefVersion.js";
import { writeSignature } from "../../lib/signTofly/ledger.js";
import "../rounds.js";

interface SeedSlot {
  placeInTeam: number;
  status: PilotSlot["status"];
  pilotId: string | null;
  accountedFor: boolean;
  signToFly?: boolean;
}

interface SeedTeam {
  teamId: string;
  teamName: string;
  pilots: SeedSlot[];
}

async function seedRound(opts: {
  status: Round["status"];
  teams: SeedTeam[];
  clubId?: string;
}): Promise<{ roundId: string; clubId: string }> {
  const roundId = randomUUID();
  const clubId = opts.clubId ?? randomUUID();
  const round: Round = {
    id: roundId,
    date: "2026-06-09",
    status: opts.status,
    isLocked: opts.status === "Locked",
    maxTeams: 8,
    minimumScore: 0,
    site: { id: randomUUID(), name: "Milk Hill" },
    organisingClub: { id: clubId, name: "Test Club" },
    season: { year: 2026 },
    teams: opts.teams.map((t) => ({
      id: t.teamId,
      teamName: t.teamName,
      club: { id: clubId, name: t.teamName },
      score: 0,
      captainPilotId: null,
      pilots: t.pilots.map((p) => ({
        placeInTeam: p.placeInTeam,
        isScoring: true,
        status: p.status,
        accountedFor: p.accountedFor,
        signToFly: p.signToFly ?? false,
        noScore: false,
        pilotPoints: 0,
        pilotId: p.pilotId,
        snapshot: null,
        flight: null,
      })),
    })),
  };
  await writePrivateJson(`rounds/${roundId}.json`, round);
  return { roundId, clubId };
}

function makeBrief(roundId: string, version: number): RoundBrief {
  const brief: RoundBrief = {
    roundId,
    generatedAt: "2026-06-01T08:00:00.000Z",
    date: "2026-06-09",
    siteName: "Milk Hill",
    version,
    teams: [],
  };
  return { ...brief, hash: computeBriefHash(brief) };
}

async function seedBrief(roundId: string, version: number): Promise<RoundBrief> {
  const brief = makeBrief(roundId, version);
  await writePrivateJson(`round-briefs/${roundId}.json`, brief);
  return brief;
}

async function seedSignature(opts: {
  roundId: string;
  teamId: string;
  place: number;
  pilotId: string;
  userId: string;
  briefVersion: number;
  briefHash: string;
}): Promise<void> {
  const signature: Signature = {
    id: randomUUID(),
    roundId: opts.roundId,
    teamId: opts.teamId,
    place: opts.place,
    pilotId: opts.pilotId,
    userId: opts.userId,
    signedAt: new Date().toISOString(),
    briefVersion: opts.briefVersion,
    briefHash: opts.briefHash,
    wordingVersion: 1,
    wordingHash: "wording-hash",
    ip: "203.0.113.1",
    userAgent: "vitest",
    source: "pilot-self",
  };
  await writeSignature(signature);
}

async function getRound(
  roundId: string,
  user: { id: string; email: string },
): Promise<NonNullable<Awaited<ReturnType<typeof invoke>>["jsonBody"]>> {
  const res = await invoke(
    "getRoundById",
    makeAuthRequest(user.id, user.email, {
      method: "GET",
      params: { id: roundId },
    }),
  );
  expect(res.status).toBe(200);
  return res.jsonBody as Record<string, unknown>;
}

describe("getRoundById — gateState (#281)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("A: BriefComplete with an unsigned Filled slot -> gateState.lock lists it, complete is null", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    await seedBrief(roundId, 1);
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect(body.gateState).toEqual({
      lock: { code: "SIGNATURES_INCOMPLETE", slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }] },
      complete: null,
    });
    // No PII / names in the response — only the four RoundGateSlot keys.
    expect(Object.keys((body.gateState as { lock: { slots: object[] } }).lock.slots[0]).sort()).toEqual([
      "pilotId",
      "placeInTeam",
      "teamId",
      "teamName",
    ]);
  });

  it("B: BriefComplete with every Filled slot signed at the brief's version -> lock is null", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    const brief = await seedBrief(roundId, 1);
    const { user } = await makeUser({ roles: ["Admin"], clubId });
    await seedSignature({
      roundId,
      teamId,
      place: 1,
      pilotId,
      userId: user.id,
      briefVersion: 1,
      briefHash: brief.hash!,
    });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });

  it("C: a signature at an older brief version does not count -> the slot is listed", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    // Brief is now version 2; the signature is for version 1.
    const brief = await seedBrief(roundId, 2);
    const { user } = await makeUser({ roles: ["Admin"], clubId });
    await seedSignature({
      roundId,
      teamId,
      place: 1,
      pilotId,
      userId: user.id,
      briefVersion: 1,
      briefHash: brief.hash!,
    });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: { code: string; slots: unknown[] } }).lock).toEqual({
      code: "SIGNATURES_INCOMPLETE",
      slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }],
    });
  });

  it("D: materialized signToFly:true with no ledger signature still blocks (the flag is not the gate)", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        {
          teamId,
          teamName: "Alpha",
          pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false, signToFly: true }],
        },
      ],
    });
    await seedBrief(roundId, 1);
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: { code: string } }).lock.code).toBe("SIGNATURES_INCOMPLETE");
  });

  it("E: no brief blob -> lock is null, still 200", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });

  it("F: Locked with an unaccounted Filled slot -> gateState.complete lists it, lock is null", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "Locked",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect(body.gateState).toEqual({
      lock: null,
      complete: {
        code: "PILOTS_NOT_ACCOUNTED_FOR",
        slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }],
      },
    });
  });

  it("G: Locked with every Filled slot accounted for -> complete is null", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "Locked",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: true }] },
      ],
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { complete: unknown }).complete).toBeNull();
  });

  it("H: an occupied slot with no pilot is listed with pilotId:null", async () => {
    const teamId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "Locked",
      teams: [
        { teamId, teamName: "Bravo", pilots: [{ placeInTeam: 2, status: "Filled", pilotId: null, accountedFor: false }] },
      ],
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { complete: { slots: unknown[] } }).complete.slots).toEqual([
      { teamId, teamName: "Bravo", placeInTeam: 2, pilotId: null },
    ]);
  });

  it("I: Proposed (neither action offered) -> { lock: null, complete: null }", async () => {
    const { roundId, clubId } = await seedRound({
      status: "Proposed",
      teams: [
        {
          teamId: randomUUID(),
          teamName: "Alpha",
          pilots: [{ placeInTeam: 1, status: "Filled", pilotId: randomUUID(), accountedFor: false }],
        },
      ],
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect(body.gateState).toEqual({ lock: null, complete: null });
  });

  it("J: a Pilot-role caller gets no gateState key", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    await seedBrief(roundId, 1);
    const { user } = await makeUser({ roles: ["Pilot"], clubId });

    const body = await getRound(roundId, user);

    expect(body).not.toHaveProperty("gateState");
  });

  it("K: a RoundsCoord of another club gets no gateState key", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    await seedBrief(roundId, 1);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: randomUUID() });

    const body = await getRound(roundId, user);

    expect(body).not.toHaveProperty("gateState");
  });

  it("L: a malformed ledger blob degrades lock to null, still 200, logs once", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    await seedBrief(roundId, 1);
    await writePrivateJson(`signatures/${roundId}/broken.json`, { nope: true });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("M: a tampered brief hash leaves lock null (the handler reports BRIEF_HASH_MISMATCH first)", async () => {
    const teamId = randomUUID();
    const pilotId = randomUUID();
    const { roundId, clubId } = await seedRound({
      status: "BriefComplete",
      teams: [
        { teamId, teamName: "Alpha", pilots: [{ placeInTeam: 1, status: "Filled", pilotId, accountedFor: false }] },
      ],
    });
    const brief = makeBrief(roundId, 1);
    await writePrivateJson(`round-briefs/${roundId}.json`, {
      ...brief,
      hash: "TAMPERED-HASH-DOES-NOT-MATCH-MATERIAL",
    });
    const { user } = await makeUser({ roles: ["Admin"], clubId });

    const body = await getRound(roundId, user);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });
});

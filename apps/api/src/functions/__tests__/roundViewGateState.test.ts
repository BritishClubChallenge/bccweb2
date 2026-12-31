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
import type { Round, RoundBrief } from "@bccweb/types";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import {
  makeUser,
  readPrivateJson,
  writePrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import "../rounds.js";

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

function adminReq(
  user: { id: string; email: string },
  options: Parameters<typeof makeAuthRequest>[2],
) {
  return makeAuthRequest(user.id, user.email, options);
}

describe("getRoundById — gateState (#281)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("A: BriefComplete with an unsigned Filled slot -> gateState.lock lists it, complete is null", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const teamId = built.teams[0].id;
    const pilotId = built.teams[0].slots[0].pilotId!;

    const body = await getRound(built.id, built.admin);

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
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{ signed: true }] }],
    });

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });

  it("C: a signature at an older brief version does not count -> the slot is listed", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{ signed: true }] }],
    });
    const teamId = built.teams[0].id;
    const pilotId = built.teams[0].slots[0].pilotId!;

    // Reopen, make a material brief edit and freeze again: the brief bumps to
    // version 2, leaving the version-1 signature stale.
    const reopen = await invoke(
      "reopenBrief",
      adminReq(built.admin, { method: "POST", params: { id: built.id } }),
    );
    expect(reopen.status).toBe(200);
    const edit = await invoke(
      "updateRoundBrief",
      adminReq(built.admin, {
        method: "PUT",
        params: { id: built.id },
        body: { windSpeedDirection: "W 20kt" },
      }),
    );
    expect(edit.status).toBe(200);
    const freeze = await invoke(
      "briefCompleteRound",
      adminReq(built.admin, { method: "POST", params: { id: built.id } }),
    );
    expect(freeze.status).toBe(200);

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: { code: string; slots: unknown[] } }).lock).toEqual({
      code: "SIGNATURES_INCOMPLETE",
      slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }],
    });
  });

  it("D: materialized signToFly:true with no ledger signature still blocks (the flag is not the gate)", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const path = `rounds/${built.id}.json`;
    const stored = await readPrivateJson<Round>(path);
    if (!stored) throw new Error(`Round ${built.id} missing`);
    stored.teams[0].pilots[0].signToFly = true;
    // raw round fixture: materialized signToFly flag with no ledger signature
    await writePrivateJson(path, stored);

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: { code: string } }).lock.code).toBe("SIGNATURES_INCOMPLETE");
  });

  it("E: no brief blob -> lock is null, still 200", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    await getPrivateContainer()
      .getBlobClient(`round-briefs/${built.id}.json`)
      .deleteIfExists();

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });

  it("F: Locked with an unaccounted Filled slot -> gateState.complete lists it, lock is null", async () => {
    const built = await buildRound({
      state: "Locked",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const teamId = built.teams[0].id;
    const pilotId = built.teams[0].slots[0].pilotId!;

    const body = await getRound(built.id, built.admin);

    expect(body.gateState).toEqual({
      lock: null,
      complete: {
        code: "PILOTS_NOT_ACCOUNTED_FOR",
        slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }],
      },
    });
  });

  it("G: Locked with every Filled slot accounted for -> complete is null", async () => {
    const built = await buildRound({
      state: "Locked",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{ accountedFor: true }] }],
    });

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { complete: unknown }).complete).toBeNull();
  });

  it("H: an occupied slot with no pilot is listed with pilotId:null", async () => {
    const built = await buildRound({
      state: "Locked",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Bravo", slots: [{ accountedFor: true }, {}] }],
    });
    const teamId = built.teams[0].id;
    const path = `rounds/${built.id}.json`;
    const stored = await readPrivateJson<Round>(path);
    if (!stored) throw new Error(`Round ${built.id} missing`);
    stored.teams[0].pilots[1].pilotId = null;
    // raw round fixture: malformed Filled slot with null pilotId for the negative complete gate
    await writePrivateJson(path, stored);

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { complete: { slots: unknown[] } }).complete.slots).toEqual([
      { teamId, teamName: "Bravo", placeInTeam: 2, pilotId: null },
    ]);
  });

  it("I: Proposed (neither action offered) -> { lock: null, complete: null }", async () => {
    const built = await buildRound({
      state: "Proposed",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });

    const body = await getRound(built.id, built.admin);

    expect(body.gateState).toEqual({ lock: null, complete: null });
  });

  it("J: a Pilot-role caller gets no gateState key", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const { user } = await makeUser({ roles: ["Pilot"], clubId: built.club!.id });

    const body = await getRound(built.id, user);

    expect(body).not.toHaveProperty("gateState");
  });

  it("K: a RoundsCoord of another club gets no gateState key", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: randomUUID() });

    const body = await getRound(built.id, user);

    expect(body).not.toHaveProperty("gateState");
  });

  it("L: a malformed ledger blob degrades lock to null, still 200, logs once", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    await writePrivateJson(`signatures/${built.id}/broken.json`, { nope: true });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("M: a tampered brief hash leaves lock null (the handler reports BRIEF_HASH_MISMATCH first)", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      organisingClubName: "Test Club",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const brief = await readPrivateJson<RoundBrief>(`round-briefs/${built.id}.json`);
    if (!brief) throw new Error(`Brief for round ${built.id} missing`);
    await writePrivateJson(`round-briefs/${built.id}.json`, {
      ...brief,
      hash: "TAMPERED-HASH-DOES-NOT-MATCH-MATERIAL",
    });

    const body = await getRound(built.id, built.admin);

    expect((body.gateState as { lock: unknown }).lock).toBeNull();
  });
});

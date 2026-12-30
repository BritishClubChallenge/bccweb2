// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Round } from "@bccweb/types";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";
import { makeUser, readPrivateJson, writePrivateJson } from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";

vi.mock("../../lib/recompute.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/recompute.js")>();
  return { ...actual, recomputeSeason: vi.fn().mockResolvedValue(undefined) };
});

import { recomputeSeason } from "../../lib/recompute.js";
import "../roundsMutate.js";

async function complete(roundId: string, user: { id: string; email: string }) {
  return invoke(
    "completeRound",
    makeAuthRequest(user.id, user.email, {
      method: "POST",
      params: { id: roundId },
    }),
  );
}

describe("completeRound — PILOTS_NOT_ACCOUNTED_FOR gate", () => {
  beforeEach(() => {
    resetAllBuckets();
    vi.mocked(recomputeSeason).mockClear();
  });

  it("A: single unaccounted Filled slot -> 409, round left untouched", async () => {
    const built = await buildRound({
      state: "Locked",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const teamId = built.teams[0].id;
    const pilotId = built.teams[0].slots[0].pilotId!;
    const roundPath = `rounds/${built.id}.json`;
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "PILOTS_NOT_ACCOUNTED_FOR",
      detail: "1 filled slot not accounted for",
      slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId }],
    });

    const stored = await readPrivateJson<Round>(roundPath);
    expect(stored?.status).toBe("Locked");
    expect(stored?.isLocked).toBe(true);
    expect(stored?.scoring).toBeUndefined();
    expect(vi.mocked(recomputeSeason)).not.toHaveBeenCalled();
  });

  it("B: two unaccounted Filled slots across two teams -> 409, slots list both in order", async () => {
    const built = await buildRound({
      state: "Locked",
      teams: [
        { teamName: "Alpha", slots: [{}] },
        { teamName: "Bravo", slots: [{}] },
      ],
    });
    const teamAId = built.teams[0].id;
    const teamBId = built.teams[1].id;
    const pilotAId = built.teams[0].slots[0].pilotId!;
    const pilotBId = built.teams[1].slots[0].pilotId!;
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "PILOTS_NOT_ACCOUNTED_FOR",
      detail: "2 filled slots not accounted for",
      slots: [
        { teamId: teamAId, teamName: "Alpha", placeInTeam: 1, pilotId: pilotAId },
        { teamId: teamBId, teamName: "Bravo", placeInTeam: 1, pilotId: pilotBId },
      ],
    });
  });

  it("C: every Filled slot accountedFor -> 200, Complete, recomputeSeason fired for the round's year", async () => {
    const built = await buildRound({
      state: "Locked",
      seasonYear: 2026,
      teams: [{ teamName: "Alpha", slots: [{ accountedFor: true }] }],
    });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(200);
    expect((res.jsonBody as { status: string }).status).toBe("Complete");
    // AC2: the happy path still fires the best-effort post-response season recompute.
    expect(vi.mocked(recomputeSeason)).toHaveBeenCalledWith(2026);
  });

  it("D: Empty slot alongside accounted-for Filled slot never blocks -> 200", async () => {
    const built = await buildRound({
      state: "Locked",
      teams: [{ teamName: "Alpha", slots: [{ accountedFor: true }, { empty: true }] }],
    });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(200);
  });

  it("E: noScore Filled slot still blocks when unaccounted -> 409", async () => {
    const built = await buildRound({
      state: "Locked",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const path = `rounds/${built.id}.json`;
    const stored = await readPrivateJson<Round>(path);
    if (!stored) throw new Error(`Round ${built.id} missing`);
    stored.teams[0].pilots[0].noScore = true;
    // raw round fixture: noScore content override for the unaccounted-slot gate
    await writePrivateJson(path, stored);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe("PILOTS_NOT_ACCOUNTED_FOR");
  });

  it("F: Filled slot with pilotId null still blocks, reports pilotId null", async () => {
    const built = await buildRound({
      state: "Locked",
      teams: [{ teamName: "Alpha", slots: [{}] }],
    });
    const teamId = built.teams[0].id;
    const path = `rounds/${built.id}.json`;
    const stored = await readPrivateJson<Round>(path);
    if (!stored) throw new Error(`Round ${built.id} missing`);
    stored.teams[0].pilots[0].pilotId = null;
    // raw round fixture: malformed Filled slot with null pilotId for the negative complete gate
    await writePrivateJson(path, stored);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "PILOTS_NOT_ACCOUNTED_FOR",
      detail: "1 filled slot not accounted for",
      slots: [{ teamId, teamName: "Alpha", placeInTeam: 1, pilotId: null }],
    });
  });

  it("G: round with no teams at all -> 200, nothing to gate on", async () => {
    const built = await buildRound({ state: "Locked" });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await complete(built.id, user);

    expect(res.status).toBe(200);
  });
});

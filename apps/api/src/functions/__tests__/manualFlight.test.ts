// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Flight, Round } from "@bccweb/types";
import { invoke, makeAuthRequest, makeRequest } from "../../__tests__/helpers/api.js";
import {
  makeUser,
  privateBlobExists,
  readPrivateJson,
  writePrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";

import "../manualFlight.js";

interface RoundCtx {
  roundId: string;
  teamId: string;
  place: number;
  pilotId: string;
  organisingClubId: string;
}

async function seedRound(
  overrides: {
    status?: Round["status"];
    igcPath?: string;
  } = {},
): Promise<RoundCtx> {
  const built = await buildRound({
    state: overrides.status ?? "Locked",
    organisingClubName: "Test Club",
    siteName: "Milk Hill",
    teams: [{ teamName: "A", clubName: "Test Club", slots: [{}] }],
  });
  const team = built.round.teams[0];
  const pilotId = built.teams[0].slots[0].pilotId;
  if (!team || !pilotId) throw new Error("seedRound: built round is missing team/pilot");

  if (overrides.igcPath) {
    const roundPath = `rounds/${built.id}.json`;
    const stored = await readPrivateJson<Round>(roundPath);
    if (!stored) throw new Error(`seedRound: round ${built.id} missing`);
    stored.teams[0].pilots[0].flight = {
      id: randomUUID(),
      distance: 42,
      scoringType: "XC",
      score: 10,
      wingFactor: 0.9,
      isManualLog: false,
      igcPath: overrides.igcPath,
      sanityFlags: [],
    };
    // raw round fixture: IGC-scored flight content (logFlight has no IGC fields)
    await writePrivateJson(roundPath, stored);
  }

  return {
    roundId: built.id,
    teamId: team.id,
    place: 1,
    pilotId,
    organisingClubId: built.club!.id,
  };
}

function post(ctx: RoundCtx, userId: string, email: string, body: unknown) {
  return invoke(
    "recordManualFlight",
    makeAuthRequest(userId, email, {
      method: "POST",
      params: { id: ctx.roundId, teamId: ctx.teamId, place: String(ctx.place) },
      body,
    }),
  );
}

const VALID_JUSTIFICATION = "GPS track lost; distance measured from the OS map.";

describe("recordManualFlight endpoint", () => {
  it("unauthenticated -> 401", async () => {
    const ctx = await seedRound();
    const res = await invoke(
      "recordManualFlight",
      makeRequest({
        method: "POST",
        params: { id: ctx.roundId, teamId: ctx.teamId, place: "1" },
        body: { distance: 50, manualLogJustification: VALID_JUSTIFICATION },
      }),
    );
    expect(res.status).toBe(401);
  });

  it("pilot role -> 403 (manual entry is operator-only)", async () => {
    const ctx = await seedRound();
    const { user } = await makeUser({ roles: ["Pilot"], pilotId: ctx.pilotId });

    const res = await post(ctx, user.id, user.email, {
      distance: 50,
      manualLogJustification: VALID_JUSTIFICATION,
    });

    expect(res.status).toBe(403);
  });

  it("round not Locked -> 409 ROUND_NOT_LOCKED", async () => {
    const ctx = await seedRound({ status: "BriefComplete" });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 50,
      manualLogJustification: VALID_JUSTIFICATION,
    });

    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe("ROUND_NOT_LOCKED");
  });

  it("empty (pilotless) slot -> 409 SLOT_NOT_FILLED", async () => {
    const ctx = await seedRound();
    const round = await readPrivateJson<Round>(`rounds/${ctx.roundId}.json`);
    if (!round) throw new Error("round fixture missing");
    round.teams[0].pilots[0].pilotId = null;
    // raw round fixture: malformed Filled slot with null pilotId for the negative manual-flight gate
    await writePrivateJson(`rounds/${ctx.roundId}.json`, round);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 50,
      manualLogJustification: VALID_JUSTIFICATION,
    });

    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe("SLOT_NOT_FILLED");
  });

  it("distance <= 0 -> 400 BAD_REQUEST", async () => {
    const ctx = await seedRound();
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 0,
      manualLogJustification: VALID_JUSTIFICATION,
    });

    expect(res.status).toBe(400);
    expect((res.jsonBody as { code: string }).code).toBe("BAD_REQUEST");
  });

  it("distance > 10000 -> 400 BAD_REQUEST", async () => {
    const ctx = await seedRound();
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 10001,
      manualLogJustification: VALID_JUSTIFICATION,
    });

    expect(res.status).toBe(400);
    expect((res.jsonBody as { code: string }).code).toBe("BAD_REQUEST");
  });

  it("empty manualLogJustification -> 422 VALIDATION_ERROR", async () => {
    const ctx = await seedRound();
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 50,
      manualLogJustification: "   ",
    });

    expect(res.status).toBe(422);
    expect((res.jsonBody as { code: string }).code).toBe("VALIDATION_ERROR");
  });

  it("admin records manual flight -> 200 (Manual, isManualLog, justification stored)", async () => {
    const ctx = await seedRound();
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await post(ctx, user.id, user.email, {
      distance: 123.4,
      manualLogJustification: VALID_JUSTIFICATION,
      url: "https://example.com/flight",
      duration: 95,
      dateTime: "2026-06-09T12:00:00.000Z",
    });

    expect(res.status).toBe(200);
    const flight = res.jsonBody as Flight;
    expect(flight.scoringType).toBe("Manual");
    expect(flight.isManualLog).toBe(true);
    expect(flight.distance).toBe(123.4);
    expect(flight.manualLogJustification).toBe(VALID_JUSTIFICATION);
    expect(flight.score).toBe(0);
    expect(flight.wingFactor).toBe(0);
    expect(flight.duration).toBe(95);
    expect(flight.url).toBe("https://example.com/flight");

    const round = await readPrivateJson<Round>(`rounds/${ctx.roundId}.json`);
    const stored = round?.teams[0].pilots[0].flight;
    expect(stored?.scoringType).toBe("Manual");
    expect(stored?.isManualLog).toBe(true);
    expect(stored?.manualLogJustification).toBe(VALID_JUSTIFICATION);
  });

  it("manual entry supersedes IGC: clears igcPath and deletes the .igc blob", async () => {
    const igcPath = `flight-igcs/${randomUUID()}/${randomUUID()}.igc`;
    const ctx = await seedRound({ igcPath });
    await writePrivateJson(igcPath, { note: "pretend-igc" });
    expect(await privateBlobExists(igcPath)).toBe(true);

    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await post(ctx, user.id, user.email, {
      distance: 77,
      manualLogJustification: "Manual override of the previously IGC-scored flight.",
    });

    expect(res.status).toBe(200);
    expect((res.jsonBody as Flight).igcPath).toBeUndefined();

    // The superseded track blob must be gone.
    expect(await privateBlobExists(igcPath)).toBe(false);

    // The stored slot no longer references the IGC path.
    const round = await readPrivateJson<Round>(`rounds/${ctx.roundId}.json`);
    expect(round?.teams[0].pilots[0].flight?.igcPath).toBeUndefined();
    expect(round?.teams[0].pilots[0].flight?.scoringType).toBe("Manual");
  });
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from "vitest";
import type { Round, RoundGateSlot } from "@bccweb/types";
import { ROUND_GATE_CODES } from "@bccweb/types";
import { findUnaccountedSlots, roundGateError } from "../roundGates.js";

interface SlotFixture {
  status: "Empty" | "Filled";
  placeInTeam: number;
  pilotId: string | null;
  accountedFor?: boolean;
}

function roundWith(
  teams: { id: string; teamName: string; pilots: SlotFixture[] }[]
): Round {
  return { teams } as unknown as Round;
}

describe("findUnaccountedSlots", () => {
  it("reports only Filled, not-yet-accounted slots, with teamId, in team-then-slot order", () => {
    const round = roundWith([
      {
        id: "t-a",
        teamName: "Alpha",
        pilots: [
          { status: "Filled", placeInTeam: 1, pilotId: "p1" },
          { status: "Filled", placeInTeam: 2, pilotId: "p2", accountedFor: true },
          { status: "Empty", placeInTeam: 3, pilotId: null },
        ],
      },
      {
        id: "t-b",
        teamName: "Bravo",
        pilots: [{ status: "Filled", placeInTeam: 1, pilotId: null }],
      },
    ]);

    expect(findUnaccountedSlots(round)).toEqual([
      { teamId: "t-a", teamName: "Alpha", placeInTeam: 1, pilotId: "p1" },
      { teamId: "t-b", teamName: "Bravo", placeInTeam: 1, pilotId: null },
    ]);
  });
});

describe("roundGateError", () => {
  const single: RoundGateSlot = {
    teamId: "t-a",
    teamName: "Alpha",
    placeInTeam: 1,
    pilotId: "p1",
  };

  it("builds a 409 with the right code and a count-only, singular detail", () => {
    const err = roundGateError(ROUND_GATE_CODES.signaturesIncomplete, [single]);
    expect(err.status).toBe(409);
    expect(err.code).toBe("SIGNATURES_INCOMPLETE");
    expect(err.detail).toBe("1 filled slot not signed to fly");
    expect(err.extensions?.slots).toEqual([single]);
  });

  it("pluralises the detail for the accounted-for gate", () => {
    const err = roundGateError(ROUND_GATE_CODES.pilotsNotAccountedFor, [
      single,
      { teamId: "t-b", teamName: "Bravo", placeInTeam: 1, pilotId: null },
    ]);
    expect(err.code).toBe("PILOTS_NOT_ACCOUNTED_FOR");
    expect(err.detail).toBe("2 filled slots not accounted for");
  });

  it("copies exactly the four slot keys, dropping extras", () => {
    const extras = { ...single, extra: 1, teamName: "Alpha" } as never;
    const err = roundGateError(ROUND_GATE_CODES.signaturesIncomplete, [extras]);
    expect(err.extensions?.slots).toEqual([
      { teamId: "t-a", teamName: "Alpha", placeInTeam: 1, pilotId: "p1" },
    ]);
  });
});

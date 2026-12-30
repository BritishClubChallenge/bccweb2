// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { Pilot, Round, Team } from "@bccweb/types";
import { expect } from "vitest";
import {
  makeClub,
  makePilot,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import {
  invokeEvidenceHandler,
  makeEvidenceRequest,
  seedEvidenceUser,
} from "./issue8EvidenceHarness.js";

export async function roundForOtherClub(
  status: Round["status"] = "Proposed"
): Promise<Round> {
  const built = await buildRound({ state: status, organisingClubName: "Test Club" });
  return built.round;
}

/**
 * Builds a Locked round whose only Filled slot is signed at the frozen brief
 * version and carries a flight logged through the real logFlight handler.
 */
export async function roundWithFlight(): Promise<{
  round: Round;
  team: Team;
  pilot: Pilot;
  flightId: string;
}> {
  const built = await buildRound({
    state: "Locked",
    organisingClubName: "Flight Club",
    teams: [
      {
        teamName: "Flight Team",
        clubName: "Flight Club",
        slots: [{ flight: { distance: 10, duration: 60 } }],
      },
    ],
  });
  const team = built.round.teams[0];
  const pilot = built.teams[0].slots[0].pilot;
  const flightId = built.teams[0].slots[0].flightId;
  if (!team || !pilot || !flightId) {
    throw new Error("roundWithFlight: built Locked round is missing its team/pilot/flight");
  }
  return { round: built.round, team, pilot, flightId };
}

export async function seedPilotSeasonClubAssignment(
  seasonYear: number,
  clubId: string
): Promise<string> {
  const club = await makeClub({
    id: clubId,
    name: `Season Club ${clubId.slice(0, 6)}`,
  });
  const admin = await seedEvidenceUser({ roles: ["Admin"] });
  const createSeasonClub = await invokeEvidenceHandler(
    "createSeasonClub",
    makeEvidenceRequest(admin, {
      method: "POST",
      params: { year: String(seasonYear) },
      body: { clubId: club.id, numTeams: 1, acceptTsCs: true },
    })
  );
  expect([201, 409]).toContain(createSeasonClub.status);
  const pilot = await makePilot();
  const assign = await invokeEvidenceHandler(
    "assignPilotSeasonClub",
    makeEvidenceRequest(admin, {
      method: "POST",
      body: { pilotId: pilot.id, clubId: club.id, seasonYear },
    })
  );
  expect(assign.status).toBe(201);
  return pilot.id;
}

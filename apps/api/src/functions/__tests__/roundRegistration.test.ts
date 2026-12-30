// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import type { Club, Round } from "@bccweb/types";
import { describe, expect, it } from "vitest";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import {
  makeClub,
  makeConfig,
  makePilot,
  makeUser,
  readPrivateJson,
  writePrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";
import {
  makeTeam,
  register,
  seedRegistrationRound,
} from "./roundRegistration.testHelpers.js";
import "../roundRegistration.js";

describe("round self-registration endpoints", () => {
  it("pilot registers self -> 200; slot filled with pilotSnapshot", async () => {
    const ctx = await seedRegistrationRound();
    const res = await register(ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({
      roundId: ctx.round.id,
      teamId: ctx.team.id,
      place: 1,
    });
    const round = await readPrivateJson<Round>(`rounds/${ctx.round.id}.json`);
    expect(round?.teams[0].pilots[0]).toMatchObject({
      placeInTeam: 1,
      status: "Filled",
      pilotId: ctx.pilot.id,
      snapshot: { wingClass: "EN B", pilotRating: "Pilot" },
    });
  });

  it("pilot already in another round same date -> 409 DOUBLE_BOOKING with conflict detail", async () => {
    const ctx = await seedRegistrationRound();
    const club = await readPrivateJson<Club>(`clubs/${ctx.clubId}.json`);
    if (!club) throw new Error(`Club ${ctx.clubId} missing`);
    const conflict = await buildRound({
      state: "Confirmed",
      date: ctx.round.date,
      seasonYear: ctx.round.season.year,
      organisingClub: club,
      teams: [
        {
          club,
          teamName: "Conflict",
          slots: [{ pilot: ctx.pilot }],
        },
      ],
    });
    const res = await register(ctx);
    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string; detail: string }).code).toBe(
      "DOUBLE_BOOKING"
    );
    expect((res.jsonBody as { detail: string }).detail).toContain(conflict.id);
    expect((res.jsonBody as { detail: string }).detail).toContain(conflict.round.date);
  });

  it("pilot's profile missing required fields -> 422 PROFILE_INCOMPLETE", async () => {
    const ctx = await seedRegistrationRound({
      pilotOverrides: { firstName: "" },
    });
    const res = await register(ctx);
    expect(res.status).toBe(422);
    expect((res.jsonBody as { code: string }).code).toBe("PROFILE_INCOMPLETE");
  });

  it("round in BriefComplete -> 409 REGISTRATION_CLOSED", async () => {
    const ctx = await seedRegistrationRound({ roundStatus: "BriefComplete" });
    const res = await register(ctx);
    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string; detail: string }).code).toBe(
      "REGISTRATION_CLOSED"
    );
    expect((res.jsonBody as { detail: string }).detail).toContain("BriefComplete");
  });

  it("team full -> 409 TEAM_FULL", async () => {
    const ctx = await seedRegistrationRound({
      team: makeTeam(randomUUID(), "Full", [
        { placeInTeam: 1, pilotId: randomUUID() },
        { placeInTeam: 2, pilotId: randomUUID() },
      ]),
      maxPilotsInTeam: 2,
    });
    const res = await register(ctx);
    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe("TEAM_FULL");
  });

  it("auto-fills the next free slot regardless of any requested place -> 200, place 2", async () => {
    const ctx = await seedRegistrationRound({
      teamSlots: [{ placeInTeam: 1, pilotId: randomUUID() }],
    });
    const res = await register(ctx, { preferredPlace: 1 });
    expect(res.status).toBe(200);
    expect((res.jsonBody as { place: number }).place).toBe(2);
  });

  it("non-pilot role -> 403 NOT_A_PILOT", async () => {
    const ctx = await seedRegistrationRound();
    const { user } = await makeUser({
      roles: ["RoundsCoord"],
      clubId: ctx.clubId,
    });
    const res = await invoke(
      "registerSelfForRound",
      makeAuthRequest(user.id, user.email, {
        method: "POST",
        params: { roundId: ctx.round.id },
        body: { teamId: ctx.team.id },
      })
    );
    expect(res.status).toBe(403);
    expect((res.jsonBody as { code: string }).code).toBe("NOT_A_PILOT");
  });

  it("two pilots from same IP can register back-to-back (per-pilot rate-limit bucket)", async () => {
    const ctx = await seedRegistrationRound();
    const secondPilot = await makePilot({
      firstName: "Bob",
      lastName: "Pilot",
      clubId: ctx.clubId,
    });
    secondPilot.seasonClubs = [
      { seasonYear: 2026, clubId: ctx.clubId, clubName: "Test Club" },
    ];
    await writePrivateJson(`pilots/${secondPilot.id}.json`, secondPilot);
    const { user: secondUser } = await makeUser({
      roles: ["Pilot"],
      pilotId: secondPilot.id,
      clubId: ctx.clubId,
    });
    const sharedIp = "203.0.113.42";
    const first = await invoke(
      "registerSelfForRound",
      makeAuthRequest(ctx.userId, ctx.email, {
        method: "POST",
        params: { roundId: ctx.round.id },
        body: { teamId: ctx.team.id, preferredPlace: 1 },
        headers: { "x-forwarded-for": sharedIp },
      })
    );
    const second = await invoke(
      "registerSelfForRound",
      makeAuthRequest(secondUser.id, secondUser.email, {
        method: "POST",
        params: { roundId: ctx.round.id },
        body: { teamId: ctx.team.id, preferredPlace: 2 },
        headers: { "x-forwarded-for": sharedIp },
      })
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((second.jsonBody as { place: number }).place).toBe(2);
  });

  it("pilot whose club is NOT the organiser can register into their own club's team -> 200", async () => {
    resetAllBuckets();
    await makeConfig({ maxPilotsInTeam: 3 });
    const pilotClub = await makeClub({ name: "Visitor Club" });
    const hostClub = await makeClub({ name: "Host Club" });
    const pilot = await makePilot({
      firstName: "Cara",
      lastName: "Pilot",
      clubId: pilotClub.id,
    });
    pilot.seasonClubs = [
      { seasonYear: 2026, clubId: pilotClub.id, clubName: pilotClub.name },
    ];
    await writePrivateJson(`pilots/${pilot.id}.json`, pilot);
    const { user } = await makeUser({
      roles: ["Pilot"],
      pilotId: pilot.id,
      clubId: pilotClub.id,
    });
    const built = await buildRound({
      state: "Confirmed",
      date: "2026-06-10",
      seasonYear: 2026,
      organisingClub: hostClub,
      teams: [{ club: pilotClub, teamName: "Visitor Team", slots: [] }],
    });
    const visitorTeam = built.round.teams[0];
    const res = await invoke(
      "registerSelfForRound",
      makeAuthRequest(user.id, user.email, {
        method: "POST",
        params: { roundId: built.id },
        body: { teamId: visitorTeam.id },
        headers: { "x-forwarded-for": `${randomUUID()}.test` },
      })
    );
    expect(res.status).toBe(200);
    expect((res.jsonBody as { teamId: string; place: number }).teamId).toBe(
      visitorTeam.id
    );
    const saved = await readPrivateJson<Round>(`rounds/${built.id}.json`);
    expect(saved?.teams[0].pilots[0]?.pilotId).toBe(pilot.id);
  });

  it("pilot's club has no team in the round -> 409 NO_TEAM_FOR_CLUB", async () => {
    resetAllBuckets();
    await makeConfig({ maxPilotsInTeam: 3 });
    const pilotClub = await makeClub({ name: "Lonely Club" });
    const hostClub = await makeClub({ name: "Host Club" });
    const pilot = await makePilot({
      firstName: "Dee",
      lastName: "Pilot",
      clubId: pilotClub.id,
    });
    pilot.seasonClubs = [
      { seasonYear: 2026, clubId: pilotClub.id, clubName: pilotClub.name },
    ];
    await writePrivateJson(`pilots/${pilot.id}.json`, pilot);
    const { user } = await makeUser({
      roles: ["Pilot"],
      pilotId: pilot.id,
      clubId: pilotClub.id,
    });
    const built = await buildRound({
      state: "Confirmed",
      date: "2026-06-11",
      seasonYear: 2026,
      organisingClub: hostClub,
      teams: [{ club: hostClub, teamName: "Host Team", slots: [] }],
    });
    const res = await invoke(
      "registerSelfForRound",
      makeAuthRequest(user.id, user.email, {
        method: "POST",
        params: { roundId: built.id },
        body: {},
        headers: { "x-forwarded-for": `${randomUUID()}.test` },
      })
    );
    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe("NO_TEAM_FOR_CLUB");
  });
});

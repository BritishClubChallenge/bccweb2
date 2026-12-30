// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ROUND_STATUSES,
  type Config,
  type Round,
  type RoundBrief,
  type RoundSummary,
} from "@bccweb/types";
import { invoke, makeAuthRequest } from "./helpers/api.js";
import {
  makeClub,
  makePilot,
  privateBlobExists,
  publicBlobExists,
  readPrivateJson,
  readPublicJson,
} from "./helpers/seed.js";
import {
  buildRound,
  RoundSpecUnreachableError,
  validateRoundSpec,
  type BuildRoundSpec,
} from "./helpers/roundStateBuilder.js";
import { computeBriefHash } from "../lib/roundBrief.js";
import { signaturePath } from "../lib/signTofly/ledger.js";
import "../index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function readBrief(roundId: string): Promise<RoundBrief> {
  const brief = await readPrivateJson<RoundBrief>(`round-briefs/${roundId}.json`);
  if (!brief) throw new Error(`brief for ${roundId} missing`);
  return brief;
}

describe("roundStateBuilder — six lifecycle states", () => {
  it.each(ROUND_STATUSES)("builds %s from an empty spec", async (state) => {
    const built = await buildRound({ state });
    const round = built.round;

    expect(round.status).toBe(state);
    expect(built.seasonYear).toBe(round.season.year);
    expect(round.date).toBe(`${built.seasonYear}-06-09`);
    expect(built.admin.email).toContain("@");
    expect(round.site.id).toBe(built.site.id);

    const brief = await readBrief(built.id);
    if (state === "Proposed" || state === "Confirmed") {
      expect(round.isLocked).toBe(false);
      expect(brief.hash).toBeUndefined();
    }
    if (state === "BriefComplete") {
      expect(round.isLocked).toBe(false);
      expect(brief.hash).toBeDefined();
      expect(brief.hash).toBe(computeBriefHash(brief));
    }
    if (state === "Locked") {
      expect(round.isLocked).toBe(true);
      expect(["pending", "failed"]).toContain(round.brief?.pdfStatus);
      expect(round.brief?.pdfAttemptId).toBeDefined();
      expect(["pending", "failed"]).toContain(round.pureTrack?.status);
    }
    if (state === "Complete") {
      expect(round.isLocked).toBe(false);
      expect(round.scoring).toBeDefined();
      expect(await publicBlobExists(`results/${built.seasonYear}.json`)).toBe(true);
    }
    if (state === "Cancelled") {
      expect(round.isLocked).toBe(false);
      const res = await invoke(
        "uncancelRound",
        makeAuthRequest(built.admin.id, built.admin.email, {
          method: "POST",
          params: { id: built.id },
        }),
      );
      expect(res.status).toBe(200);
      expect((res.jsonBody as Round).status).toBe("Proposed");
    }
  });

  it("Locked/Complete derive signatures, signToFly, accounting and snapshots", async () => {
    const locked = await buildRound({
      state: "Locked",
      teams: [{ slots: [{}, { empty: true }] }],
    });
    const lockedSlot = locked.round.teams[0].pilots[0];
    expect(lockedSlot.status).toBe("Filled");
    expect(lockedSlot.snapshot).not.toBeNull();
    expect(lockedSlot.signToFly).toBe(true);
    expect(lockedSlot.accountedFor).toBe(false);
    const brief = await readBrief(locked.id);
    const briefVersion = brief.version ?? 1;
    expect(
      await privateBlobExists(
        signaturePath(
          locked.id,
          locked.teams[0].id,
          lockedSlot.placeInTeam,
          lockedSlot.pilotId!,
          briefVersion,
        ),
      ),
    ).toBe(true);

    const accounted = await buildRound({
      state: "Locked",
      teams: [{ slots: [{ accountedFor: true }] }],
    });
    expect(accounted.round.teams[0].pilots[0].accountedFor).toBe(true);

    const complete = await buildRound({
      state: "Complete",
      teams: [{ slots: [{}, { empty: true }] }],
    });
    const completeSlot = complete.round.teams[0].pilots[0];
    expect(completeSlot.accountedFor).toBe(true);
    expect(complete.round.scoring).toBeDefined();
    expect(complete.round.isLocked).toBe(false);
  });

  it("two-phase empty slot keeps place 3 on the third slot across clubs/teams", async () => {
    const built = await buildRound({
      state: "Confirmed",
      teams: [
        { teamName: "Alpha", slots: [{}, { empty: true }, {}] },
        { teamName: "Bravo", slots: [{}] },
      ],
    });

    expect(built.teams).toHaveLength(2);
    expect(built.teams[0].club.id).not.toBe(built.teams[1].club.id);
    const alpha = built.round.teams.find((team) => team.teamName === "Alpha")!;
    expect(alpha.pilots.map((slot) => slot.placeInTeam)).toEqual([1, 2, 3]);
    expect(alpha.pilots.map((slot) => slot.status)).toEqual(["Filled", "Empty", "Filled"]);
    expect(alpha.pilots[2].pilotId).toBe(built.teams[0].slots[2].pilotId);
    expect(built.teams[0].slots[2].placeInTeam).toBe(3);
  });

  it("seats an unsnapshotted slot at Confirmed", async () => {
    const built = await buildRound({
      state: "Confirmed",
      teams: [{ slots: [{ unsnapshotted: true }] }],
    });
    const slot = built.round.teams[0].pilots[0];
    expect(slot.status).toBe("Filled");
    expect(slot.snapshot).toBeNull();
    expect(slot.pilotId).toBe(built.teams[0].slots[0].pilotId);
  });

  it("signs with and without reflection at BriefComplete", async () => {
    const unreflected = await buildRound({
      state: "BriefComplete",
      teams: [{ slots: [{ signed: true, reflect: false }] }],
    });
    const unreflectedSlot = unreflected.round.teams[0].pilots[0];
    expect(unreflectedSlot.signToFly).toBe(false);
    expect(unreflected.teams[0].slots[0].signed).toBe(true);
    const brief = await readBrief(unreflected.id);
    expect(
      await privateBlobExists(
        signaturePath(
          unreflected.id,
          unreflected.teams[0].id,
          1,
          unreflectedSlot.pilotId!,
          brief.version ?? 1,
        ),
      ),
    ).toBe(true);

    const reflected = await buildRound({
      state: "BriefComplete",
      teams: [{ slots: [{ signed: true }] }],
    });
    expect(reflected.round.teams[0].pilots[0].signToFly).toBe(true);
  });

  it("logs a flight at Locked and includes it in Complete scoring", async () => {
    const locked = await buildRound({
      state: "Locked",
      teams: [{ slots: [{ flight: { distance: 42, duration: 60, scoringType: "XC" } }] }],
    });
    const lockedSlot = locked.round.teams[0].pilots[0];
    expect(lockedSlot.flight?.distance).toBe(42);
    expect(lockedSlot.flight?.duration).toBe(60);
    expect(lockedSlot.flight?.scoringType).toBe("XC");
    expect(locked.teams[0].slots[0].flightId).toBe(lockedSlot.flight?.id);

    const complete = await buildRound({
      state: "Complete",
      teams: [{ slots: [{ flight: { distance: 42, duration: 60 } }] }],
    });
    const completeSlot = complete.round.teams[0].pilots[0];
    expect(completeSlot.accountedFor).toBe(true);
    expect(complete.round.scoring?.maxPilotScoreInRound).toBeGreaterThan(0);
    expect(completeSlot.flight?.id).toBe(complete.teams[0].slots[0].flightId);
    expect(completeSlot.flight?.score).toBeGreaterThan(0);
  });

  it("sets the captain via captainPilot and captainPlace while open", async () => {
    // Pilot must belong to the team's club; create the team with an explicit
    // club matching the pilot's club.
    const club = await makeClub({ name: "Captain Club" });
    const pilot = await makePilot({ clubId: club.id, firstName: "Cap", lastName: "Tain" });
    const viaPilot = await buildRound({
      state: "Proposed",
      teams: [
        {
          club,
          teamName: "Alpha",
          slots: [{ pilot }],
          captainPilot: pilot,
        },
      ],
    });
    expect(viaPilot.teams[0].captainPilotId).toBe(pilot.id);
    expect(viaPilot.round.teams[0].captainPilotId).toBe(pilot.id);

    const viaPlace = await buildRound({
      state: "Cancelled",
      teams: [{ teamName: "Bravo", slots: [{}, { empty: true }], captainPlace: 1 }],
    });
    expect(viaPlace.round.status).toBe("Cancelled");
    expect(viaPlace.teams[0].captainPilotId).toBe(viaPlace.teams[0].slots[0].pilotId);
  });

  it("derives the default date from seasonYear and applies site/brief/config specs", async () => {
    const built = await buildRound({
      state: "Confirmed",
      seasonYear: 2026,
      siteName: "Milk Hill",
      siteParkingW3W: "///parking.park.park",
      siteBriefingW3W: "///briefing.brief.brief",
      siteTakeOffW3W: "///takeoff.take.off",
      briefTimes: { briefingTime: "10:00", checkInByTime: "09:30", landByTime: "18:00" },
      briefEdits: { windSpeedDirection: "W 10kt" },
      config: { maxPilotsInTeam: 4 },
      teams: [{ teamName: "Alpha", slots: [{}, {}] }],
    });

    expect(built.round.date).toBe("2026-06-09");
    expect(built.round.season.year).toBe(2026);
    expect(built.round.site.name).toBe("Milk Hill");
    expect(built.round.site.parkingW3W).toBe("///parking.park.park");
    expect(built.round.site.briefingW3W).toBe("///briefing.brief.brief");
    expect(built.round.site.takeOffW3W).toBe("///takeoff.take.off");

    const brief = await readBrief(built.id);
    expect(brief.briefingTime).toBe("10:00");
    expect(brief.checkInByTime).toBe("09:30");
    expect(brief.landByTime).toBe("18:00");
    expect(brief.windSpeedDirection).toBe("W 10kt");

    const config = await readPrivateJson<Config>("config.json");
    expect(config?.maxPilotsInTeam).toBe(4);
  });

  it("republishes the public rounds index through real handlers", async () => {
    const built = await buildRound({
      state: "Locked",
      siteName: "Index Site",
      teams: [{ slots: [{}] }],
    });
    const index = await readPublicJson<RoundSummary[]>("rounds.json");
    const summary = index?.find((entry) => entry.id === built.id);
    expect(summary).toMatchObject({
      id: built.id,
      status: "Locked",
      siteName: "Index Site",
    });
  });

  it("names the failing step, handler and response body on a forced failure", async () => {
    await expect(
      buildRound({
        state: "Locked",
        teams: [{ slots: [{ flight: { distance: -1 } }] }],
      }),
    ).rejects.toThrow(/log flight: logFlight returned 400 \{.*"code":"INVALID_BODY"/);
  });

  it("never writes a round blob directly", async () => {
    const source = await fs.readFile(
      path.resolve(HERE, "helpers", "roundStateBuilder.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/writePrivateJson|writePrivateBlob|roundPath/);
    expect(source).not.toContain("rounds/");
  });
});

describe("roundStateBuilder — validateRoundSpec reachability", () => {
  const unreachableCases: ReadonlyArray<readonly [string, BuildRoundSpec]> = [
    ["Proposed signed slot", { state: "Proposed", teams: [{ slots: [{ signed: true }] }] }],
    ["Proposed accounted slot", { state: "Proposed", teams: [{ slots: [{ accountedFor: true }] }] }],
    ["Proposed flight", { state: "Proposed", teams: [{ slots: [{ flight: { distance: 10 } }] }] }],
    ["Empty with pilot", { state: "Confirmed", teams: [{ slots: [{ empty: true, pilot: { id: "p" } as never }] }] }],
    ["Empty unsnapshotted", { state: "Confirmed", teams: [{ slots: [{ empty: true, unsnapshotted: true }] }] }],
    ["Empty signed", { state: "Confirmed", teams: [{ slots: [{ empty: true, signed: true }] }] }],
    ["Empty accounted", { state: "Confirmed", teams: [{ slots: [{ empty: true, accountedFor: true }] }] }],
    ["Empty flight", { state: "Confirmed", teams: [{ slots: [{ empty: true, flight: { distance: 10 } }] }] }],
    ["Confirmed signed slot", { state: "Confirmed", teams: [{ slots: [{ signed: true }] }] }],
    ["BriefComplete unsnapshotted", { state: "BriefComplete", teams: [{ slots: [{ unsnapshotted: true }] }] }],
    ["BriefComplete accounted", { state: "BriefComplete", teams: [{ slots: [{ accountedFor: true }] }] }],
    ["BriefComplete flight", { state: "BriefComplete", teams: [{ slots: [{ flight: { distance: 10 } }] }] }],
    ["BriefComplete signed empty", { state: "BriefComplete", teams: [{ slots: [{ empty: true, signed: true }] }] }],
    ["BriefComplete reflect without signature", { state: "BriefComplete", teams: [{ slots: [{ reflect: true }] }] }],
    ["mixed reflect flags", { state: "BriefComplete", teams: [{ slots: [{ signed: true }, { signed: true, reflect: false }] }] }],
    ["Locked unsigned Filled", { state: "Locked", teams: [{ slots: [{ signed: false }] }] }],
    ["Locked unsnapshotted", { state: "Locked", teams: [{ slots: [{ unsnapshotted: true }] }] }],
    ["Complete unaccounted Filled", { state: "Complete", teams: [{ slots: [{ accountedFor: false }] }] }],
    ["Complete unsigned", { state: "Complete", teams: [{ slots: [{ signed: false }] }] }],
    ["Complete unsnapshotted", { state: "Complete", teams: [{ slots: [{ unsnapshotted: true }] }] }],
    ["Cancelled signed", { state: "Cancelled", teams: [{ slots: [{ signed: true }] }] }],
    ["Cancelled accounted", { state: "Cancelled", teams: [{ slots: [{ accountedFor: true }] }] }],
    ["Cancelled flight", { state: "Cancelled", teams: [{ slots: [{ flight: { distance: 10 } }] }] }],
    ["captainPilot not in team", { state: "Proposed", teams: [{ slots: [{}], captainPilot: { id: "missing" } as never }] }],
    ["captain both options", { state: "Proposed", teams: [{ slots: [{}], captainPilot: { id: "missing" } as never, captainPlace: 1 }] }],
    ["captainPlace empty", { state: "Proposed", teams: [{ slots: [{ empty: true }], captainPlace: 1 }] }],
    ["captainPlace out of range", { state: "Proposed", teams: [{ slots: [{}], captainPlace: 2 }] }],
    ["more teams than maxTeams", { state: "Proposed", maxTeams: 1, teams: [{ slots: [] }, { slots: [] }] }],
    [
      "more slots than configured maxPilotsInTeam",
      { state: "Proposed", config: { maxPilotsInTeam: 1 }, teams: [{ slots: [{}, {}] }] },
    ],
    [
      "duplicate explicit pilot",
      {
        state: "Proposed",
        teams: [
          { slots: [{ pilot: { id: "duplicate-pilot" } as never }] },
          { slots: [{ pilot: { id: "duplicate-pilot" } as never }] },
        ],
      },
    ],
  ];

  it.each(unreachableCases)("rejects %s before writing", async (_name, spec) => {
    expect(() => validateRoundSpec(spec)).toThrow(RoundSpecUnreachableError);
  });

  it("rejects an impossible spec before creating its season", async () => {
    const seasonYear = 9999;
    await expect(
      buildRound({
        state: "BriefComplete",
        seasonYear,
        teams: [{ slots: [{ unsnapshotted: true }] }],
      }),
    ).rejects.toThrow(RoundSpecUnreachableError);
    expect(await publicBlobExists(`seasons/${seasonYear}.json`)).toBe(false);
  });
});

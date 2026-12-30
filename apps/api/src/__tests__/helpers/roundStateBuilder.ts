// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Round-state test builder.
 *
 * Builds a round in any of the six lifecycle states by driving the real API
 * handlers (createRound → addTeam → register/addPilot/unregister → confirm /
 * cancel → brief-complete → sign / reflect → lock → flights / accounted →
 * complete). It never writes a round blob directly, and a request no handler
 * sequence can satisfy is rejected by `validateRoundSpec` before any write.
 */
import type {
  Club,
  Config,
  Pilot,
  Round,
  RoundBrief,
  RoundStatus,
  Site,
} from "@bccweb/types";
import { ROUND_STATUSES } from "@bccweb/types";
import { invoke, makeAuthRequest } from "./api.js";
import {
  ensureSignToFlyWording,
  makeClub,
  makeConfig,
  makePilot,
  makeSite,
  makeUser,
} from "./seed.js";
import { reflectRoundSignToFly } from "../../lib/signTofly/reflect.js";
import { recomputeSeason } from "../../lib/recompute.js";
import { setPureTrackStatus } from "../../lib/puretrackStatus.js";

export type BuiltRoundState = RoundStatus;

export interface BuildSlotSpec {
  /** Existing pilot to seat (must be a real pilot blob), or omit to create one in the team's club. */
  readonly pilot?: Pilot;
  /** Empty slot at this place (reachable via register-then-unregister while open). */
  readonly empty?: boolean;
  /** Use coordinator addPilot (Filled, snapshot:null) instead of self-registration.
   *  Reachable only at Proposed/Confirmed/Cancelled; rejected for frozen states. */
  readonly unsnapshotted?: boolean;
  /** Current-version ledger signature while BriefComplete (default false; auto-true for Locked/Complete).
   *  Rejected on Empty slots, unsnapshotted slots, and targets before BriefComplete. */
  readonly signed?: boolean;
  /** Run reflectRoundSignToFly for a signed slot so signToFly is materialised (default true). */
  readonly reflect?: boolean;
  /** Account for this Filled slot while Locked via updateAccounted (default false;
   *  auto-true for Complete). Rejected on Empty slots and targets before Locked. */
  readonly accountedFor?: boolean;
  /** Flight logged while Locked via the real logFlight handler (default none). */
  readonly flight?: { readonly distance: number; readonly duration?: number; readonly scoringType?: "XC" | "Manual" };
}

export interface BuildTeamSpec {
  readonly club?: Club;
  readonly clubName?: string;
  readonly teamName?: string;
  readonly slots?: readonly BuildSlotSpec[];
  readonly captainPilot?: Pilot;
  readonly captainPlace?: number;
}

export interface BuildRoundSpec {
  readonly state?: BuiltRoundState;
  readonly date?: string;
  readonly seasonYear?: number;
  readonly organisingClub?: Club;
  readonly organisingClubName?: string;
  readonly site?: Site;
  readonly siteName?: string;
  readonly siteParkingW3W?: string;
  readonly siteBriefingW3W?: string;
  readonly siteTakeOffW3W?: string;
  readonly maxTeams?: number;
  readonly minimumScore?: number;
  readonly briefTimes?: { briefingTime?: string; checkInByTime?: string; landByTime?: string };
  readonly briefEdits?: Partial<RoundBrief>;
  readonly config?: Partial<Config>;
  readonly teams?: readonly BuildTeamSpec[];
}

export interface BuiltSlot {
  readonly placeInTeam: number;
  readonly status: "Filled" | "Empty";
  readonly pilot: Pilot | null;
  readonly pilotId: string | null;
  readonly pilotUser?: { readonly id: string; readonly email: string };
  readonly signed: boolean;
  readonly accountedFor: boolean;
  readonly flightId?: string;
}

export interface BuiltTeam {
  readonly id: string;
  readonly teamName: string;
  readonly club: Club;
  readonly captainPilotId: string | null;
  readonly slots: readonly BuiltSlot[];
}

export interface BuiltRound {
  readonly id: string;
  readonly round: Round;
  readonly admin: { readonly id: string; readonly email: string };
  readonly club?: Club;
  readonly site: Site;
  readonly seasonYear: number;
  readonly teams: readonly BuiltTeam[];
}

export class RoundSpecUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoundSpecUnreachableError";
  }
}

function reject(message: string): never {
  throw new RoundSpecUnreachableError(message);
}

/**
 * Pure reachability check; throws RoundSpecUnreachableError before any write.
 */
export function validateRoundSpec(spec: BuildRoundSpec): void {
  const state = spec.state ?? "Proposed";
  if (!ROUND_STATUSES.includes(state)) {
    reject(`Unknown target round state: ${String(state)}`);
  }

  const requestedTeams = spec.teams ?? [];
  const maxTeams = spec.maxTeams ?? 8;
  if (requestedTeams.length > maxTeams) {
    reject(`Requested ${requestedTeams.length} teams exceeds maxTeams ${maxTeams}`);
  }

  const signedReflectFlags: boolean[] = [];
  const seenPilotIds = new Set<string>();
  for (const [teamIndex, team] of requestedTeams.entries()) {
    const teamLabel = team.teamName ?? `team ${teamIndex + 1}`;
    if (team.captainPilot !== undefined && team.captainPlace !== undefined) {
      reject(`${teamLabel}: captainPilot and captainPlace are mutually exclusive`);
    }

    const slots = team.slots ?? [];
    const maxPilotsInTeam = spec.config?.maxPilotsInTeam;
    if (maxPilotsInTeam !== undefined && slots.length > maxPilotsInTeam) {
      reject(
        `${teamLabel}: ${slots.length} slots exceed configured maxPilotsInTeam ${maxPilotsInTeam}`,
      );
    }
    for (const [slotIndex, slot] of slots.entries()) {
      const label = `${teamLabel} place ${slotIndex + 1}`;
      if (slot.empty === true) {
        if (slot.pilot !== undefined) reject(`${label}: an Empty slot cannot specify a pilot`);
        if (slot.unsnapshotted === true) reject(`${label}: an Empty slot cannot be unsnapshotted`);
        if (slot.signed === true) reject(`${label}: an Empty slot cannot be signed`);
        if (slot.accountedFor === true) reject(`${label}: an Empty slot cannot be accounted for`);
        if (slot.reflect !== undefined) reject(`${label}: an Empty slot cannot reflect a signature`);
        if (slot.flight !== undefined) reject(`${label}: an Empty slot cannot have a flight`);
        continue;
      }

      if (slot.pilot !== undefined) {
        if (seenPilotIds.has(slot.pilot.id)) {
          reject(`${label}: pilot ${slot.pilot.id} is already seated in another slot`);
        }
        seenPilotIds.add(slot.pilot.id);
      }

      if (slot.unsnapshotted === true && state !== "Proposed" && state !== "Confirmed" && state !== "Cancelled") {
        reject(`${label}: an unsnapshotted Filled slot cannot reach ${state}`);
      }

      const effectiveSigned = state === "Locked" || state === "Complete"
        ? slot.signed !== false
        : slot.signed === true;
      if (slot.signed === true && state !== "BriefComplete" && state !== "Locked" && state !== "Complete") {
        reject(`${label}: a ${state} round cannot have a signed slot`);
      }
      if (slot.signed === false && (state === "Locked" || state === "Complete")) {
        reject(`${label}: a ${state} round requires every Filled slot to be signed`);
      }
      if (slot.reflect !== undefined && !effectiveSigned) {
        reject(`${label}: reflect requires a signed slot`);
      }
      if (effectiveSigned) {
        signedReflectFlags.push(slot.reflect !== false);
      }

      if (slot.accountedFor === true && (state === "Proposed" || state === "Confirmed" || state === "BriefComplete" || state === "Cancelled")) {
        reject(`${label}: a ${state} round cannot have an accounted-for slot`);
      }
      if (slot.accountedFor === false && state === "Complete") {
        reject(`${label}: a Complete round requires every Filled slot to be accounted for`);
      }

      if (slot.flight !== undefined && state !== "Locked" && state !== "Complete") {
        reject(`${label}: a flight can only be logged when the round is Locked (target ${state})`);
      }
    }

    if (team.captainPilot !== undefined) {
      const hasPilot = slots.some(
        (slot) => slot.empty !== true && slot.pilot?.id === team.captainPilot?.id,
      );
      if (!hasPilot) {
        reject(`${teamLabel}: captainPilot must identify a Filled slot's pilot`);
      }
    }
    if (team.captainPlace !== undefined) {
      const place = team.captainPlace;
      if (!Number.isInteger(place) || place < 1 || place > slots.length) {
        reject(`${teamLabel}: captainPlace ${place} does not identify a slot`);
      }
      if (slots[place - 1]?.empty === true) {
        reject(`${teamLabel}: captainPlace ${place} identifies an Empty slot`);
      }
    }
  }

  if (signedReflectFlags.includes(true) && signedReflectFlags.includes(false)) {
    reject("Cannot mix reflect:false and reflected signed slots in one round");
  }
}

interface StepRequestOptions {
  method?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
}

async function step(
  label: string,
  handler: string,
  request: Parameters<typeof invoke>[1],
  expectedStatuses: readonly number[] = [200, 201, 202, 204],
): Promise<Awaited<ReturnType<typeof invoke>>> {
  const res = await invoke(handler, request);
  const status = res.status ?? 200;
  if (!expectedStatuses.includes(status)) {
    throw new Error(
      `${label}: ${handler} returned ${status} ${JSON.stringify(res.jsonBody)}`,
    );
  }
  return res;
}

function randomSeasonYear(): number {
  return 3000 + Math.floor(Math.random() * 6000);
}

interface BuiltSlotInternal {
  readonly placeInTeam: number;
  readonly pilot: Pilot | null;
  readonly pilotUser?: { readonly id: string; readonly email: string };
  readonly signed: boolean;
  readonly flightId?: string;
  readonly throwawayUser?: { readonly id: string; readonly email: string };
}

interface BuiltTeamInternal {
  readonly id: string;
  readonly teamName: string;
  readonly club: Club;
  readonly slots: BuiltSlotInternal[];
}

export async function buildRound(spec: BuildRoundSpec = {}): Promise<BuiltRound> {
  validateRoundSpec(spec);

  const state = spec.state ?? "Proposed";
  const seasonYear = spec.seasonYear ?? randomSeasonYear();
  const date = spec.date ?? `${seasonYear}-06-09`;

  if (spec.config) await makeConfig(spec.config);

  let organisingClub: Club | undefined = spec.organisingClub;
  if (!organisingClub && spec.organisingClubName) {
    organisingClub = await makeClub({ name: spec.organisingClubName });
  }

  const teamSpecs = spec.teams ?? [];
  const teamClubs: Club[] = [];
  for (const teamSpec of teamSpecs) {
    teamClubs.push(
      teamSpec.club ?? await makeClub({ name: teamSpec.clubName ?? "Test Club" }),
    );
  }

  const { user: adminUser } = await makeUser({
    roles: ["Admin"],
    ...(organisingClub ? { clubId: organisingClub.id } : {}),
  });
  const adminReq = (options: StepRequestOptions) =>
    makeAuthRequest(adminUser.id, adminUser.email, options);

  await step(
    "ensure season",
    "createSeason",
    adminReq({ method: "POST", body: { year: seasonYear, active: true } }),
    [201, 409],
  );

  let site: Site;
  if (spec.site) {
    site = spec.site;
  } else {
    site = await makeSite({
      name: spec.siteName ?? "Test Site",
      ...(organisingClub ? { clubId: organisingClub.id } : {}),
      parkingW3W: spec.siteParkingW3W,
      briefingW3W: spec.siteBriefingW3W,
      takeOffW3W: spec.siteTakeOffW3W,
    });
  }

  const createRes = await step(
    "create round",
    "createRound",
    adminReq({
      method: "POST",
      body: {
        date,
        siteId: site.id,
        seasonYear,
        ...(organisingClub ? { organisingClubId: organisingClub.id } : {}),
        maxTeams: spec.maxTeams ?? 8,
        minimumScore: spec.minimumScore ?? 0,
        ...(spec.briefTimes?.briefingTime !== undefined && { briefingTime: spec.briefTimes.briefingTime }),
        ...(spec.briefTimes?.checkInByTime !== undefined && { checkInByTime: spec.briefTimes.checkInByTime }),
        ...(spec.briefTimes?.landByTime !== undefined && { landByTime: spec.briefTimes.landByTime }),
      },
    }),
    [200, 201],
  );
  let round = createRes.jsonBody as Round;
  const roundId = round.id;

  const teamsInternal: BuiltTeamInternal[] = [];

  for (const [teamIndex, teamSpec] of teamSpecs.entries()) {
    const club = teamClubs[teamIndex];
    const teamName = teamSpec.teamName ?? "Alpha";
    const slotsSpec = teamSpec.slots ?? [];

    await step(
      `team ${teamName}: ensure club team`,
      "createClubTeam",
      adminReq({
        method: "POST",
        body: { clubId: club.id, seasonYear, teamName },
      }),
      [201, 409],
    );

    const knownTeamIds = new Set(round.teams.map((team) => team.id));
    const addRes = await step(
      `team ${teamName}: add team`,
      "addTeam",
      adminReq({
        method: "POST",
        params: { id: roundId },
        body: { clubId: club.id, teamName },
      }),
      [200, 201],
    );
    round = addRes.jsonBody as Round;
    const addedTeam = round.teams.find((team) => !knownTeamIds.has(team.id));
    if (!addedTeam) {
      throw new Error(`team ${teamName}: addTeam returned a round without the new team`);
    }
    const teamId = addedTeam.id;
    const slots: BuiltSlotInternal[] = [];

    // Phase A — seat every place 1..N in order while all slots are occupied,
    // so choosePlace assigns contiguous places.
    for (const [slotIndex, slotSpec] of slotsSpec.entries()) {
      const placeIndex = slotIndex + 1;
      if (slotSpec.empty === true) {
        const throwawayPilot = await makePilot({ clubId: club.id });
        const { user: throwawayUser } = await makeUser({
          roles: ["Pilot"],
          pilotId: throwawayPilot.id,
          clubId: club.id,
        });
        const res = await step(
          `team ${teamName} place ${placeIndex}: register throwaway`,
          "registerSelfForRound",
          makeAuthRequest(throwawayUser.id, throwawayUser.email, {
            method: "POST",
            params: { roundId },
            body: { teamId },
          }),
          [200],
        );
        const body = res.jsonBody as { place: number };
        slots.push({
          placeInTeam: body.place,
          pilot: null,
          signed: false,
          throwawayUser: { id: throwawayUser.id, email: throwawayUser.email },
        });
        continue;
      }

      if (slotSpec.unsnapshotted === true) {
        const pilot = slotSpec.pilot ?? await makePilot({ clubId: club.id });
        const res = await step(
          `team ${teamName} place ${placeIndex}: addPilot`,
          "addPilot",
          adminReq({
            method: "POST",
            params: { id: roundId, teamId },
            body: { pilotId: pilot.id },
          }),
          [200],
        );
        round = res.jsonBody as Round;
        const persistedTeam = round.teams.find((team) => team.id === teamId)!;
        const slot = persistedTeam.pilots.find((candidate) => candidate.pilotId === pilot.id);
        if (!slot) {
          throw new Error(`team ${teamName} place ${placeIndex}: addPilot did not add the pilot`);
        }
        slots.push({
          placeInTeam: slot.placeInTeam,
          pilot,
          signed: false,
        });
        continue;
      }

      const pilot = slotSpec.pilot ?? await makePilot({ clubId: club.id });
      const { user: pilotUser } = await makeUser({
        roles: ["Pilot"],
        pilotId: pilot.id,
        clubId: club.id,
      });
      const res = await step(
        `team ${teamName} place ${placeIndex}: register`,
        "registerSelfForRound",
        makeAuthRequest(pilotUser.id, pilotUser.email, {
          method: "POST",
          params: { roundId },
          body: { teamId },
        }),
        [200],
      );
      const body = res.jsonBody as { place: number };
      const signed = state === "Locked" || state === "Complete"
        ? slotSpec.signed !== false
        : slotSpec.signed === true;
      slots.push({
        placeInTeam: body.place,
        pilot,
        pilotUser: { id: pilotUser.id, email: pilotUser.email },
        signed,
      });
    }

    // Phase B — unregister throwaways now every place is occupied, leaving the
    // Empty slot at its original place.
    for (const slot of slots) {
      if (!slot.throwawayUser) continue;
      await step(
        `team ${teamName} place ${slot.placeInTeam}: unregister throwaway`,
        "unregisterSelfFromRound",
        makeAuthRequest(slot.throwawayUser.id, slot.throwawayUser.email, {
          method: "POST",
          params: { roundId },
        }),
        [200],
      );
    }

    if (teamSpec.captainPilot !== undefined || teamSpec.captainPlace !== undefined) {
      const captainPilotId = teamSpec.captainPilot?.id
        ?? slots.find((slot) => slot.placeInTeam === teamSpec.captainPlace)?.pilot?.id;
      if (!captainPilotId) {
        throw new Error(`team ${teamName}: could not resolve captain pilot`);
      }
      await step(
        `team ${teamName}: set captain`,
        "setTeamCaptain",
        adminReq({
          method: "PUT",
          params: { id: roundId, teamId },
          body: { pilotId: captainPilotId },
        }),
        [200],
      );
    }

    teamsInternal.push({
      id: teamId,
      teamName,
      club,
      slots: slots.sort((a, b) => a.placeInTeam - b.placeInTeam),
    });
  }

  const applyBriefEdits = async (label: string) => {
    if (!spec.briefEdits) return;
    await step(
      label,
      "updateRoundBrief",
      adminReq({
        method: "PUT",
        params: { id: roundId },
        body: spec.briefEdits,
      }),
      [200],
    );
  };

  const transition = async (label: string, handler: string) => {
    const res = await step(
      label,
      handler,
      adminReq({ method: "POST", params: { id: roundId } }),
      [200],
    );
    return res.jsonBody as Round;
  };

  if (state === "Cancelled") {
    await applyBriefEdits("brief edits");
    await transition("cancel", "cancelRound");
  } else if (state === "Proposed") {
    await applyBriefEdits("brief edits");
  } else {
    await transition("confirm", "confirmRound");
    await applyBriefEdits("brief edits");
  }

  if (state === "BriefComplete" || state === "Locked" || state === "Complete") {
    await transition("brief complete", "briefCompleteRound");

    const signedSlots = teamsInternal.flatMap((team) =>
      team.slots
        .filter((slot) => slot.signed && slot.pilot && slot.pilotUser)
        .map((slot) => ({ teamId: team.id, slot })),
    );
    if (signedSlots.length > 0) {
      await ensureSignToFlyWording();
      for (const { teamId, slot } of signedSlots) {
        await step(
          `sign team ${teamId} place ${slot.placeInTeam}`,
          "signOwnSlot",
          makeAuthRequest(slot.pilotUser!.id, slot.pilotUser!.email, {
            method: "POST",
            params: {
              roundId,
              teamId,
              place: String(slot.placeInTeam),
            },
            headers: { "x-forwarded-for": "203.0.113.10", "user-agent": "round-state-builder" },
          }),
          [200, 201],
        );
      }

      const slotSpecsByKey = new Map<string, BuildSlotSpec>();
      for (const [teamIndex, teamSpec] of teamSpecs.entries()) {
        const teamId = teamsInternal[teamIndex].id;
        for (const [slotIndex, slotSpec] of (teamSpec.slots ?? []).entries()) {
          slotSpecsByKey.set(`${teamId}:${slotIndex + 1}`, slotSpec);
        }
      }
      const reflectRequested = signedSlots.every(({ teamId, slot }) => {
        const slotSpec = slotSpecsByKey.get(`${teamId}:${slot.placeInTeam}`);
        return slotSpec?.reflect !== false;
      });
      if (reflectRequested) {
        await reflectRoundSignToFly(roundId);
      }
    }
  }

  if (state === "Locked" || state === "Complete") {
    await transition("lock", "lockRound");
    // Stabilize the fixture across storage adapters: the real PureTrack group
    // worker is not running in tests. Azurite baseline left the lock's enqueue
    // failed (queue absent); memory mode's queue sink accepts sends, so drive
    // the same terminal failed state explicitly.
    await setPureTrackStatus(roundId, "failed", { error: "enqueue_failed" });

    for (const team of teamsInternal) {
      const teamSpec = teamSpecs[teamsInternal.indexOf(team)];
      for (const [slotIndex, slotSpec] of (teamSpec.slots ?? []).entries()) {
        if (slotSpec.empty === true) continue;
        const slot = team.slots[slotIndex];
        if (slotSpec.flight) {
          const res = await step(
            `team ${team.teamName} place ${slot.placeInTeam}: log flight`,
            "logFlight",
            adminReq({
              method: "POST",
              params: { id: roundId },
              body: {
                pilotId: slot.pilot!.id,
                distance: slotSpec.flight.distance,
                ...(slotSpec.flight.duration !== undefined && { duration: slotSpec.flight.duration }),
                ...(slotSpec.flight.scoringType !== undefined && { scoringType: slotSpec.flight.scoringType }),
              },
            }),
            [200, 201],
          );
          const updated = res.jsonBody as Round;
          const updatedSlot = updated.teams
            .find((candidate) => candidate.id === team.id)
            ?.pilots.find((candidate) => candidate.placeInTeam === slot.placeInTeam);
          if (!updatedSlot?.flight) {
            throw new Error(`team ${team.teamName} place ${slot.placeInTeam}: logFlight did not attach a flight`);
          }
          (slot as { flightId?: string }).flightId = updatedSlot.flight.id;
        }

        const shouldAccount = state === "Complete"
          ? slotSpec.accountedFor !== false
          : slotSpec.accountedFor === true;
        if (shouldAccount) {
          await step(
            `team ${team.teamName} place ${slot.placeInTeam}: account`,
            "updateAccounted",
            adminReq({
              method: "PUT",
              params: { id: roundId, teamId: team.id, place: String(slot.placeInTeam) },
              body: { accountedFor: true },
            }),
            [200],
          );
        }
      }
    }

    if (state === "Complete") {
      await transition("complete", "completeRound");
      // completeRound's post-response recompute is fire-and-forget; await the
      // in-flight recompute so the fixture is quiescent before it returns.
      await recomputeSeason(seasonYear);
    }
  }

  const freshRes = await step(
    "read round",
    "getRoundById",
    adminReq({ method: "GET", params: { id: roundId } }),
    [200],
  );
  const view = freshRes.jsonBody as Round & { gateState?: unknown };
  const { gateState: _gateState, ...freshRound } = view;

  const builtTeams: BuiltTeam[] = teamsInternal.map((team) => {
    const persistedTeam = freshRound.teams.find((candidate) => candidate.id === team.id);
    if (!persistedTeam) {
      throw new Error(`team ${team.id}: missing from persisted round`);
    }
    const slots: BuiltSlot[] = team.slots.map((slot) => {
      const persisted = persistedTeam.pilots.find(
        (candidate) => candidate.placeInTeam === slot.placeInTeam,
      );
      if (!persisted) {
        throw new Error(
          `team ${team.teamName} place ${slot.placeInTeam}: persisted round is missing the slot`,
        );
      }
      const expectedStatus = slot.pilot ? "Filled" : "Empty";
      const expectedPilotId = slot.pilot?.id ?? null;
      if (
        persisted.placeInTeam !== slot.placeInTeam
        || persisted.status !== expectedStatus
        || persisted.pilotId !== expectedPilotId
      ) {
        throw new Error(
          `team ${team.teamName} place ${slot.placeInTeam}: persisted slot `
          + `(${persisted.status}, pilot ${persisted.pilotId ?? "null"}) does not match `
          + `the requested slot (${expectedStatus}, pilot ${expectedPilotId ?? "null"})`,
        );
      }
      if (slot.flightId !== undefined && persisted.flight?.id !== slot.flightId) {
        throw new Error(
          `team ${team.teamName} place ${slot.placeInTeam}: persisted flight does not match logged flight id`,
        );
      }
      const flightId = slot.flightId ?? persisted.flight?.id;
      return {
        placeInTeam: persisted.placeInTeam,
        status: persisted.status,
        pilot: slot.pilot,
        pilotId: persisted.pilotId,
        ...(slot.pilotUser ? { pilotUser: slot.pilotUser } : {}),
        signed: slot.signed,
        accountedFor: persisted.accountedFor,
        ...(flightId !== undefined ? { flightId } : {}),
      };
    });
    return {
      id: team.id,
      teamName: persistedTeam.teamName,
      club: team.club,
      captainPilotId: persistedTeam.captainPilotId ?? null,
      slots,
    };
  });

  return {
    id: roundId,
    round: freshRound,
    admin: { id: adminUser.id, email: adminUser.email },
    ...(organisingClub ? { club: organisingClub } : {}),
    site,
    seasonYear,
    teams: builtTeams,
  };
}

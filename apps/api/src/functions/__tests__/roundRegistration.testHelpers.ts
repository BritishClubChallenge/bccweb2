// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { BlobLeaseClient } from "@azure/storage-blob";
import type { Pilot, Round, Signature, Team } from "@bccweb/types";
import { vi } from "vitest";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import {
  makeClub,
  makePilot,
  makeUser,
} from "../../__tests__/helpers/seed.js";
import {
  buildRound,
  type BuildSlotSpec,
} from "../../__tests__/helpers/roundStateBuilder.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";

export type SlotSeed = {
  readonly placeInTeam: number;
  readonly pilotId: string | null;
};

export type RegistrationContext = {
  readonly clubId: string;
  readonly pilot: Pilot;
  readonly userId: string;
  readonly email: string;
  readonly round: Round;
  readonly team: Team;
};

type SeedOptions = {
  readonly roundStatus?: Round["status"];
  readonly pilotOverrides?: {
    readonly firstName?: string;
    readonly lastName?: string;
  };
  readonly teamSlots?: readonly SlotSeed[];
  readonly team?: Team;
  readonly maxPilotsInTeam?: number;
};

export async function seedRegistrationRound(
  options: SeedOptions = {}
): Promise<RegistrationContext> {
  resetAllBuckets();
  const clubId = options.team?.club.id ?? randomUUID();
  const club = await makeClub({
    id: clubId,
    name: options.team?.club.name ?? "Test Club",
  });
  const pilot = await makePilot({
    firstName: options.pilotOverrides?.firstName ?? "Ava",
    lastName: options.pilotOverrides?.lastName ?? "Pilot",
    clubId: club.id,
  });
  const { user } = await makeUser({
    roles: ["Pilot"],
    pilotId: pilot.id,
    clubId: club.id,
  });

  const requestedSlots: readonly SlotSeed[] = options.teamSlots
    ?? options.team?.pilots.map((slot) => ({
      placeInTeam: slot.placeInTeam,
      pilotId: slot.status === "Filled" ? slot.pilotId : null,
    }))
    ?? [];
  const maxPlace = requestedSlots.reduce(
    (highest, slot) => Math.max(highest, slot.placeInTeam),
    0,
  );
  const slots: BuildSlotSpec[] = [];
  for (let place = 1; place <= maxPlace; place += 1) {
    const requested = requestedSlots.find((slot) => slot.placeInTeam === place);
    if (!requested || requested.pilotId === null) {
      slots.push({ empty: true });
    } else if (requested.pilotId === "self") {
      slots.push({ pilot, unsnapshotted: true });
    } else {
      slots.push({});
    }
  }

  const built = await buildRound({
    state: options.roundStatus ?? "Confirmed",
    date: "2026-06-09",
    seasonYear: 2026,
    organisingClub: club,
    ...(options.maxPilotsInTeam !== undefined
      ? { config: { maxPilotsInTeam: options.maxPilotsInTeam } }
      : {}),
    teams: [
      {
        club,
        teamName: options.team?.teamName ?? "Test Team",
        slots,
      },
    ],
  });

  const round = built.round;
  const team = round.teams[0];
  if (!team) throw new Error("seedRegistrationRound: built round has no team");

  return {
    clubId: club.id,
    pilot,
    userId: user.id,
    email: user.email,
    round,
    team,
  };
}

export function makeTeam(
  clubId: string,
  name: string,
  slots: readonly SlotSeed[] = []
): Team {
  return {
    id: randomUUID(),
    teamName: name,
    club: { id: clubId, name: "Test Club" },
    score: 0,
    pilots: slots.map((slot) => ({
      placeInTeam: slot.placeInTeam,
      isScoring: true,
      status: slot.pilotId ? "Filled" : "Empty",
      accountedFor: false,
      signToFly: false,
      noScore: false,
      pilotPoints: 0,
      pilotId: slot.pilotId,
      snapshot: null,
      flight: null,
    })),
  };
}

export async function register(
  context: RegistrationContext,
  body: { readonly preferredPlace?: number } = {}
) {
  return invoke(
    "registerSelfForRound",
    makeAuthRequest(context.userId, context.email, {
      method: "POST",
      params: { roundId: context.round.id },
      body: { teamId: context.team.id, ...body },
      headers: { "x-forwarded-for": `${randomUUID()}.test` },
    })
  );
}

export async function unregister(context: RegistrationContext) {
  return invoke(
    "unregisterSelfFromRound",
    makeAuthRequest(context.userId, context.email, {
      method: "POST",
      params: { roundId: context.round.id },
      headers: { "x-forwarded-for": `${randomUUID()}.test` },
    })
  );
}

export function makeSignature(context: RegistrationContext): Signature {
  return {
    id: randomUUID(),
    roundId: context.round.id,
    teamId: context.team.id,
    place: 1,
    pilotId: context.pilot.id,
    userId: context.userId,
    signedAt: new Date().toISOString(),
    briefVersion: 1,
    briefHash: "brief-hash",
    wordingVersion: 1,
    wordingHash: "wording-hash",
    ip: null,
    userAgent: null,
    source: "pilot-self",
  };
}

export function failRoundLeaseOnce(roundPath: string, statusCode: number) {
  const originalAcquireLease = BlobLeaseClient.prototype.acquireLease;
  const acquireLease = vi.spyOn(BlobLeaseClient.prototype, "acquireLease");
  let pendingFailure = true;
  let roundAttempts = 0;
  acquireLease.mockImplementation(function (this: BlobLeaseClient, duration, options) {
    if (pendingFailure && this.url.includes(roundPath)) {
      roundAttempts += 1;
      pendingFailure = false;
      return Promise.reject(leaseError(statusCode));
    }
    if (this.url.includes(roundPath)) roundAttempts += 1;
    return originalAcquireLease.call(this, duration, options);
  });
  return { roundAttempts: () => roundAttempts };
}

export function trackRoundLeaseAttempts(roundPath: string): () => number {
  const originalAcquireLease = BlobLeaseClient.prototype.acquireLease;
  let roundAttempts = 0;
  vi.spyOn(BlobLeaseClient.prototype, "acquireLease").mockImplementation(
    function (this: BlobLeaseClient, duration, options) {
      if (this.url.includes(roundPath)) roundAttempts += 1;
      return originalAcquireLease.call(this, duration, options);
    }
  );
  return () => roundAttempts;
}

function leaseError(
  statusCode: number
): Error & { readonly statusCode: number } {
  return Object.assign(new Error(`lease conflict (${statusCode})`), { statusCode });
}

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { BlobLeaseClient } from "@azure/storage-blob";
import type { Round, RoundStatus, Team } from "@bccweb/types";
import { vi } from "vitest";
import { makeAuthRequest } from "../../__tests__/helpers/api.js";
import { makeClub } from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";

export async function seedRoundWithTeam(
  overrides: {
    readonly clubId?: string;
    readonly captain?: boolean;
    readonly status?: RoundStatus;
  } = {}
) {
  const club = await makeClub({
    id: overrides.clubId ?? randomUUID(),
    name: "Test Club",
  });
  const built = await buildRound({
    state: overrides.status ?? "Proposed",
    organisingClub: club,
    teams: [
      {
        club,
        teamName: "Alpha",
        slots: [{}],
        ...(overrides.captain === true ? { captainPlace: 1 } : {}),
      },
    ],
  });
  const team = built.round.teams[0];
  const pilot = built.teams[0].slots[0].pilot;
  if (!team || !pilot) throw new Error("seedRoundWithTeam: built round is missing team/pilot");
  return { round: built.round, team, pilot, clubId: club.id };
}

export function randomForwardedFor(): string {
  return `10.42.${Math.floor(Math.random() * 250) + 1}.${Math.floor(
    Math.random() * 250
  ) + 1}`;
}

export function makeSetCaptainRequest(
  user: { readonly id: string; readonly email: string },
  round: Round,
  team: Team,
  pilotId: string | null
) {
  return makeAuthRequest(user.id, user.email, {
    method: "PUT",
    params: { id: round.id, teamId: team.id },
    headers: { "x-forwarded-for": randomForwardedFor() },
    body: { pilotId },
  });
}

export function failCaptainRoundLeaseOnce(
  roundPath: string,
  statusCode: number
) {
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

function leaseError(
  statusCode: number
): Error & { readonly statusCode: number } {
  return Object.assign(new Error(`lease conflict (${statusCode})`), { statusCode });
}

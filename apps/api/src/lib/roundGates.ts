// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { Round, RoundGateCode, RoundGateSlot } from "@bccweb/types";
import { ROUND_GATE_CODES } from "@bccweb/types";
import { HttpError } from "./http.js";

/**
 * Filled slots not yet marked accounted-for — the post-flight safety sweep
 * `completeRound` requires before a round may leave `Locked`.
 *
 * Unlike `SignToFlyResolution.unsignedSlots` (which skips slots with no
 * `pilotId`), a Filled slot with a null `pilotId` still counts: being
 * accounted for is a physical-presence check independent of pilot identity.
 * `noScore` is likewise irrelevant — a pilot who scores nothing still has to
 * be present and safe.
 *
 * That rule lives in `signTofly/resolution.ts` because it needs the brief and
 * the signature ledger; this one needs only the round. Slots keep round team
 * order then slot order.
 */
export function findUnaccountedSlots(round: Round): RoundGateSlot[] {
  const unaccounted: RoundGateSlot[] = [];
  for (const team of round.teams) {
    for (const slot of team.pilots) {
      if (slot.status === "Filled" && slot.accountedFor !== true) {
        unaccounted.push({
          teamId: team.id,
          teamName: team.teamName,
          placeInTeam: slot.placeInTeam,
          pilotId: slot.pilotId,
        });
      }
    }
  }
  return unaccounted;
}

/**
 * The 409 for a round gate: `code` is the shared gate code and the body's
 * `slots` carries exactly the four `RoundGateSlot` keys. `detail` is
 * count-only — no team names or pilot ids — because the SPA renders names from
 * the public pilot list.
 */
export function roundGateError(
  code: RoundGateCode,
  slots: readonly RoundGateSlot[]
): HttpError {
  return new HttpError(409, code, gateDetail(code, slots.length), undefined, {
    slots: slots.map(({ teamId, teamName, placeInTeam, pilotId }) => ({
      teamId,
      teamName,
      placeInTeam,
      pilotId,
    })),
  });
}

function gateDetail(code: RoundGateCode, n: number): string {
  const noun = n === 1 ? "slot" : "slots";
  const reason =
    code === ROUND_GATE_CODES.signaturesIncomplete
      ? "not signed to fly"
      : "not accounted for";
  return `${n} filled ${noun} ${reason}`;
}

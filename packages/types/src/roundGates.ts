// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0

/**
 * Round gates that can refuse Lock or Complete. The codes are defined once here
 * so the API can throw them and the SPA can branch on them.
 *
 * - `SIGNATURES_INCOMPLETE` — Lock refuses while any filled slot has not signed
 *   to fly. The 409 body carries `slots: RoundGateSlot[]`.
 * - `PILOTS_NOT_ACCOUNTED_FOR` — Complete refuses while any filled slot is not
 *   accounted for. The 409 body carries `slots: RoundGateSlot[]`.
 */
export const ROUND_GATE_CODES = {
  signaturesIncomplete: "SIGNATURES_INCOMPLETE",
  pilotsNotAccountedFor: "PILOTS_NOT_ACCOUNTED_FOR",
} as const;

export type RoundGateCode =
  (typeof ROUND_GATE_CODES)[keyof typeof ROUND_GATE_CODES];

/** One blocking slot in a gate refusal, in round team order then slot order. */
export interface RoundGateSlot {
  teamId: string;
  teamName: string;
  placeInTeam: number;
  /** The occupant's pilot id, or `null` for an occupied slot with no pilot. */
  pilotId: string | null;
}

/** A structured gate refusal: which rule failed and the slots that block it. */
export interface RoundGateFailure {
  code: RoundGateCode;
  slots: RoundGateSlot[];
}

/**
 * The gate state for a round's offered lifecycle actions, exposed on the
 * manager's round view (`GET /api/rounds/{id}`). Each entry is `null` when that
 * action's gate would pass or the action is not offered in the round's current
 * status, and is computed from the same predicates the lock/complete handlers
 * enforce so the two cannot disagree.
 */
export interface RoundGateState {
  readonly lock: RoundGateFailure | null;
  readonly complete: RoundGateFailure | null;
}

export function isRoundGateCode(value: unknown): value is RoundGateCode {
  return (
    value === ROUND_GATE_CODES.signaturesIncomplete ||
    value === ROUND_GATE_CODES.pilotsNotAccountedFor
  );
}

export function isRoundGateSlot(value: unknown): value is RoundGateSlot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const slot = value as Record<string, unknown>;
  return (
    typeof slot.teamId === "string" &&
    slot.teamId.length > 0 &&
    typeof slot.teamName === "string" &&
    Number.isInteger(slot.placeInTeam) &&
    (typeof slot.pilotId === "string" || slot.pilotId === null)
  );
}

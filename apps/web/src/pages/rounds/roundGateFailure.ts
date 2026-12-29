// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type {
  PilotSummary,
  RoundGateCode,
  RoundGateFailure,
  RoundGateSlot,
} from "@bccweb/types";
import {
  ROUND_GATE_CODES,
  isRoundGateCode,
  isRoundGateSlot,
} from "@bccweb/types";

/**
 * A round action's error state: either a plain message (the Banner fallback)
 * or a structured gate refusal, which renders the rule plus the blocking
 * slots by name.
 */
export type RoundActionError = string | RoundGateFailure;

/**
 * Recognise a structured round-gate 409 without importing the api client module
 * (several page tests replace that module wholesale). Duck-typed: the error must be a
 * 409 whose shared gate code is known and whose body carries a non-empty,
 * well-formed `slots` array. Returns a copy holding exactly the four slot keys,
 * or `null` for anything else.
 */
export function parseRoundGateFailure(err: unknown): RoundGateFailure | null {
  if (err === null || typeof err !== "object") return null;

  const candidate = err as { status?: unknown; code?: unknown; body?: unknown };
  const code = candidate.code;
  if (candidate.status !== 409 || !isRoundGateCode(code)) return null;

  const body = candidate.body;
  if (body === null || typeof body !== "object") return null;

  const slots = (body as { slots?: unknown }).slots;
  if (!Array.isArray(slots) || slots.length === 0) return null;
  if (!slots.every(isRoundGateSlot)) return null;

  return {
    code,
    slots: (slots as RoundGateSlot[]).map(
      ({ teamId, teamName, placeInTeam, pilotId }) => ({
        teamId,
        teamName,
        placeInTeam,
        pilotId,
      })
    ),
  };
}

/**
 * A slot's pilot label: "Empty" for an occupied slot with no pilot, the pilot's
 * name when the public index knows the id, otherwise "Unknown pilot" — never a
 * raw UUID.
 */
export function gatePilotLabel(
  slot: RoundGateSlot,
  pilotsIndex: readonly PilotSummary[] | null
): string {
  if (slot.pilotId === null) return "Empty";
  return pilotsIndex?.find((p) => p.id === slot.pilotId)?.name ?? "Unknown pilot";
}

/** One rendered blocking slot, e.g. `Alpha #1 — Jane Pilot`. */
export function gateSlotLine(
  slot: RoundGateSlot,
  pilotsIndex: readonly PilotSummary[] | null
): string {
  return `${slot.teamName} #${slot.placeInTeam} — ${gatePilotLabel(slot, pilotsIndex)}`;
}

/**
 * The copy for each gate refusal. Computed keys keep the `Record` exhaustive
 * over `RoundGateCode`, so a new code cannot ship without copy.
 */
export const ROUND_GATE_COPY: Record<
  RoundGateCode,
  { summary: string; listLabel: string }
> = {
  [ROUND_GATE_CODES.signaturesIncomplete]: {
    summary: "Cannot lock this round: every pilot must sign to fly first.",
    listLabel: "Not yet signed:",
  },
  [ROUND_GATE_CODES.pilotsNotAccountedFor]: {
    summary: "Cannot complete this round: every pilot must be accounted for first.",
    listLabel: "Not yet accounted for:",
  },
};

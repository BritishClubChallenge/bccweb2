// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type {
  Round,
  RoundBrief,
  RoundGateFailure,
  RoundGateState,
} from "@bccweb/types";
import { availableRoundActions, ROUND_GATE_CODES } from "@bccweb/types";
import { BriefSchema } from "@bccweb/schemas";
import { getPrivateBlobClient } from "./blob.js";
import { readJson } from "./blobJson.js";
import { findUnaccountedSlots } from "./roundGates.js";
import { readRoundSignatureLedger } from "./signTofly/resolution.js";

/**
 * The gate state exposed on a manager's round view (`GET /api/rounds/{id}`).
 *
 * Each entry is computed from the SAME predicate the corresponding handler
 * enforces, so the button and the server can never disagree about *why* an
 * action is blocked:
 *
 *   - `lock`     — `readRoundSignatureLedger(round.id).resolveAgainst(brief)
 *                   .unsignedSlots(round)`, exactly as `lockRound`'s
 *                   `assertEverySlotSigned`. The brief blob's version is
 *                   authoritative; the materialized `slot.signToFly` flag is
 *                   NOT used (it is applied asynchronously off the queue).
 *   - `complete` — `findUnaccountedSlots(round)`, exactly as `completeRound`'s
 *                   `assertEverySlotAccountedFor`.
 *
 * Only the action offered in the round's current status (`availableRoundActions`)
 * is computed, so other statuses cost nothing extra. This is an affordance only:
 * the handlers remain authoritative and a stale view still gets the structured
 * 409 on click.
 */
export async function computeRoundGateState(
  round: Round,
): Promise<RoundGateState> {
  const offered = availableRoundActions(round.status);
  let lock: RoundGateFailure | null = null;
  let complete: RoundGateFailure | null = null;

  if (offered.includes("lock")) {
    try {
      const brief = await readBriefOrNull(round.id);
      if (brief) {
        const unsigned = (await readRoundSignatureLedger(round.id))
          .resolveAgainst(brief)
          .unsignedSlots(round);
        if (unsigned.length > 0) {
          lock = { code: ROUND_GATE_CODES.signaturesIncomplete, slots: unsigned };
        }
      }
    } catch (err) {
      // A brief/ledger read failure must never break the round view; degrade
      // this entry to `null` and let the handler reject on click.
      console.error(
        `[roundGateState] lock gate state unavailable for round ${round.id}:`,
        err,
      );
    }
  }

  if (offered.includes("complete")) {
    const unaccounted = findUnaccountedSlots(round);
    if (unaccounted.length > 0) {
      complete = { code: ROUND_GATE_CODES.pilotsNotAccountedFor, slots: unaccounted };
    }
  }

  return { lock, complete };
}

async function readBriefOrNull(roundId: string): Promise<RoundBrief | null> {
  const path = `round-briefs/${roundId}.json`;
  try {
    return await readJson(getPrivateBlobClient(path), BriefSchema, path);
  } catch (err: unknown) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

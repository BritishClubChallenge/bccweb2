// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { PilotSummary, RoundGateFailure } from "@bccweb/types";
import { ROUND_GATE_COPY, gateSlotLine } from "./roundGateFailure.js";

/**
 * The red notice shown when Lock or Complete is refused by a round gate. Same
 * error colours/padding/radius as `Banner`, but it names the failed rule and
 * lists the blocking slots by team, place and pilot name — never an id.
 */
export function RoundGateFailureNotice({
  failure,
  pilotsIndex,
}: {
  failure: RoundGateFailure;
  pilotsIndex: PilotSummary[] | null;
}) {
  const copy = ROUND_GATE_COPY[failure.code];
  return (
    <div
      role="alert"
      style={{
        padding: "0.5rem 0.75rem",
        borderRadius: "0.35rem",
        marginTop: "0.5rem",
        fontSize: "0.85rem",
        background: "#f8d7da",
        color: "#58151c",
      }}
    >
      <strong>{copy.summary}</strong>
      <div>{copy.listLabel}</div>
      <ul style={{ margin: "0.25rem 0 0", paddingLeft: "1.25rem" }}>
        {failure.slots.map((slot) => (
          <li key={`${slot.teamId}:${slot.placeInTeam}`}>
            {gateSlotLine(slot, pilotsIndex)}
          </li>
        ))}
      </ul>
    </div>
  );
}

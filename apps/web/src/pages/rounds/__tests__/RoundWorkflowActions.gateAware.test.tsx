// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * `RoundWorkflowActions` gate-aware buttons (#281, RED-FIRST).
 *
 * When the round view's `gateState` reports a failure for `lock`/`complete`, the
 * corresponding button is disabled and the rule plus the blocking pilot names
 * are rendered next to it. When the gate would pass (or `gateState` is absent)
 * the buttons behave exactly as before. Only `lock`/`complete` are affected.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { PilotSummary, RoundGateState, RoundStatus } from "@bccweb/types";
import { RoundWorkflowActions } from "../RoundWorkflowActions.js";
import { api } from "../../../lib/api.js";

vi.mock("../../../lib/api.js", () => ({
  api: { post: vi.fn() },
}));

const jane: PilotSummary = { id: "p-jane", legacyId: null, name: "Jane Pilot" };

const lockBlocked: RoundGateState = {
  lock: {
    code: "SIGNATURES_INCOMPLETE",
    slots: [{ teamId: "t1", teamName: "Alpha", placeInTeam: 1, pilotId: "p-jane" }],
  },
  complete: null,
};

const completeBlocked: RoundGateState = {
  lock: null,
  complete: {
    code: "PILOTS_NOT_ACCOUNTED_FOR",
    slots: [{ teamId: "t1", teamName: "Bravo", placeInTeam: 2, pilotId: null }],
  },
};

function renderActions(
  overrides: {
    status?: RoundStatus;
    gateState?: RoundGateState | null;
    pilotsIndex?: PilotSummary[] | null;
  } = {},
) {
  return render(
    <RoundWorkflowActions
      roundId="r-1"
      status={overrides.status ?? "BriefComplete"}
      canManage={true}
      canOverrideSign={false}
      actionBusy={null}
      actionErr={null}
      pilotsIndex={overrides.pilotsIndex ?? null}
      gateState={overrides.gateState}
      confirmModal={null}
      setActionErr={vi.fn()}
      setActionBusy={vi.fn()}
      setConfirmModal={vi.fn()}
      runAction={vi.fn()}
      recreatePureTrack={vi.fn()}
    />,
  );
}

describe("RoundWorkflowActions gate-aware buttons", () => {
  it("A: disables Lock Round and shows the rule with a named blocker", () => {
    renderActions({ status: "BriefComplete", gateState: lockBlocked, pilotsIndex: [jane] });

    expect(screen.getByRole("button", { name: "Lock Round" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reopen Brief" })).not.toBeDisabled();
    expect(
      screen.getByText("Cannot lock this round: every pilot must sign to fly first."),
    ).toBeInTheDocument();
    expect(screen.getByText("Alpha #1 — Jane Pilot")).toBeInTheDocument();
  });

  it("B: keeps Lock Round enabled when the gate would pass", () => {
    renderActions({ status: "BriefComplete", gateState: { lock: null, complete: null } });

    expect(screen.getByRole("button", { name: "Lock Round" })).not.toBeDisabled();
    expect(
      screen.queryByText("Cannot lock this round: every pilot must sign to fly first."),
    ).not.toBeInTheDocument();
  });

  it("C: disables Complete Round and shows the rule with an Empty slot", () => {
    renderActions({ status: "Locked", gateState: completeBlocked });

    expect(screen.getByRole("button", { name: "Complete Round" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Unlock" })).not.toBeDisabled();
    expect(
      screen.getByText("Cannot complete this round: every pilot must be accounted for first."),
    ).toBeInTheDocument();
    expect(screen.getByText("Bravo #2 — Empty")).toBeInTheDocument();
  });

  it("D: keeps Complete Round enabled when the gate would pass", () => {
    renderActions({ status: "Locked", gateState: { lock: null, complete: null } });

    expect(screen.getByRole("button", { name: "Complete Round" })).not.toBeDisabled();
  });

  it("E: without gateState both actions behave exactly as today (regression)", () => {
    const { unmount } = renderActions({ status: "BriefComplete" });
    expect(screen.getByRole("button", { name: "Lock Round" })).not.toBeDisabled();
    unmount();

    renderActions({ status: "Locked" });
    expect(screen.getByRole("button", { name: "Complete Round" })).not.toBeDisabled();
  });

  it("F: clicking the disabled Lock Round button does not call the API", () => {
    vi.mocked(api.post).mockClear();
    renderActions({ status: "BriefComplete", gateState: lockBlocked });

    fireEvent.click(screen.getByRole("button", { name: "Lock Round" }));

    expect(api.post).not.toHaveBeenCalled();
  });

  it("G: the blocked button is described by the notice element", () => {
    renderActions({ status: "BriefComplete", gateState: lockBlocked, pilotsIndex: [jane] });

    const btn = screen.getByRole("button", { name: "Lock Round" });
    const id = btn.getAttribute("aria-describedby");
    expect(id).toBe("round-gate-lock");
    const notice = document.getElementById(id!);
    expect(notice).not.toBeNull();
    expect(notice).toHaveAttribute("role", "region");
    expect(notice).toHaveAttribute("tabindex", "0");
    expect(notice).toHaveTextContent(
      "Cannot lock this round: every pilot must sign to fly first.",
    );
  });
});

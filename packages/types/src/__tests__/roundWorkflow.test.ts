// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from "vitest";
import {
  ROUND_WORKFLOW,
  ROUND_WORKFLOW_ACTIONS,
  availableRoundActions,
  type RoundWorkflowAction,
} from "../roundWorkflow.js";
import { ROUND_STATUSES, type RoundStatus } from "../index.js";

/** Availability compared as a SET — display order belongs to the web layer. */
function sorted(actions: readonly RoundWorkflowAction[]): RoundWorkflowAction[] {
  return [...actions].sort();
}

const EXPECTED_AVAILABILITY: Record<RoundStatus, RoundWorkflowAction[]> = {
  Proposed: ["cancel", "confirm"],
  Confirmed: ["briefComplete", "cancel"],
  BriefComplete: ["lock", "reopen"],
  Locked: ["complete", "unlock"],
  Complete: [],
  Cancelled: ["uncancel"],
};

describe("ROUND_WORKFLOW_ACTIONS", () => {
  it("lists exactly the eight transition actions", () => {
    expect([...ROUND_WORKFLOW_ACTIONS]).toEqual([
      "confirm",
      "cancel",
      "briefComplete",
      "lock",
      "reopen",
      "complete",
      "unlock",
      "uncancel",
    ]);
  });
});

describe("ROUND_WORKFLOW", () => {
  it("has a spec for every action", () => {
    expect(Object.keys(ROUND_WORKFLOW).sort()).toEqual(
      [...ROUND_WORKFLOW_ACTIONS].sort(),
    );
  });

  it("only names valid round statuses in from/to", () => {
    for (const action of ROUND_WORKFLOW_ACTIONS) {
      const spec = ROUND_WORKFLOW[action];
      expect(spec.from.length).toBeGreaterThan(0);
      for (const from of spec.from) {
        expect(ROUND_STATUSES).toContain(from);
      }
      expect(ROUND_STATUSES).toContain(spec.to);
    }
  });

  it("pins the exact from/to for each transition", () => {
    expect(ROUND_WORKFLOW.confirm).toMatchObject({ from: ["Proposed"], to: "Confirmed" });
    expect(ROUND_WORKFLOW.cancel).toMatchObject({
      from: ["Proposed", "Confirmed"],
      to: "Cancelled",
    });
    expect(ROUND_WORKFLOW.briefComplete).toMatchObject({
      from: ["Confirmed"],
      to: "BriefComplete",
    });
    expect(ROUND_WORKFLOW.lock).toMatchObject({ from: ["BriefComplete"], to: "Locked" });
    expect(ROUND_WORKFLOW.reopen).toMatchObject({ from: ["BriefComplete"], to: "Confirmed" });
    expect(ROUND_WORKFLOW.complete).toMatchObject({ from: ["Locked"], to: "Complete" });
    expect(ROUND_WORKFLOW.unlock).toMatchObject({ from: ["Locked"], to: "Confirmed" });
    expect(ROUND_WORKFLOW.uncancel).toMatchObject({ from: ["Cancelled"], to: "Proposed" });
  });

  it("assigns exact, unique URL path segments", () => {
    const expected: Record<RoundWorkflowAction, string> = {
      confirm: "confirm",
      cancel: "cancel",
      briefComplete: "brief-complete",
      lock: "lock",
      reopen: "reopen",
      complete: "complete",
      unlock: "unlock",
      uncancel: "uncancel",
    };
    for (const action of ROUND_WORKFLOW_ACTIONS) {
      expect(ROUND_WORKFLOW[action].segment).toBe(expected[action]);
    }
    const segments = ROUND_WORKFLOW_ACTIONS.map((a) => ROUND_WORKFLOW[a].segment);
    expect(new Set(segments).size).toBe(segments.length);
  });
});

describe("availableRoundActions", () => {
  it.each(ROUND_STATUSES)("returns the available set for %s", (status) => {
    expect(sorted(availableRoundActions(status))).toEqual(
      sorted(EXPECTED_AVAILABILITY[status]),
    );
  });

  it("returns a fresh array on every call", () => {
    const first = availableRoundActions("Proposed");
    const second = availableRoundActions("Proposed");
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
  });

  it("returns an empty array for a status with no transitions", () => {
    expect(availableRoundActions("Complete")).toEqual([]);
  });
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The SPA offers exactly the workflow actions the shared table says are legal
 * for a round's status (issue #278).
 *
 * Availability comes from `@bccweb/types` `availableRoundActions`; labels,
 * colours, display order and confirm-first behaviour come from the web
 * presentation map. This file pins both: the rendered button set/order, and the
 * URL each button posts to (built from `ROUND_WORKFLOW[action].segment`).
 */
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROUND_STATUSES,
  ROUND_WORKFLOW,
  availableRoundActions,
  type RoundStatus,
  type RoundWorkflowAction,
} from "@bccweb/types";
import { RoundWorkflowActions } from "../RoundWorkflowActions.js";
import {
  WORKFLOW_ACTION_PRESENTATION,
  workflowActionsFor,
} from "../roundWorkflowPresentation.js";

const state = vi.hoisted(() => ({ apiPost: vi.fn() }));

vi.mock("../../../lib/api.js", () => ({ api: { post: state.apiPost } }));

/** Stateful wrapper so the confirm dialog rendered by the component is real. */
function Harness({
  status,
  canOverrideSign = false,
  runAction,
}: {
  status: RoundStatus;
  canOverrideSign?: boolean;
  runAction: (label: string, fn: () => Promise<unknown>) => void;
}) {
  const [confirmModal, setConfirmModal] = useState<{
    label: string;
    action: RoundWorkflowAction;
    count: number;
  } | null>(null);
  return (
    <RoundWorkflowActions
      roundId="r-1"
      status={status}
      canManage={true}
      canOverrideSign={canOverrideSign}
      actionBusy={null}
      actionErr={null}
      confirmModal={confirmModal}
      setActionErr={() => {}}
      setActionBusy={() => {}}
      setConfirmModal={setConfirmModal}
      runAction={runAction}
      recreatePureTrack={() => {}}
    />
  );
}

function workflowButtonLabels(): string[] {
  return screen
    .getAllByRole("button")
    .map((button) => button.textContent ?? "")
    .filter(
      (label) =>
        label !== "Recreate PureTrack Groups" && label !== "Re-sync Sign-to-Fly",
    );
}

/**
 * The expected per-status labels AND display order, written out independently of
 * `workflowActionsFor`. Comparing the component to the projection it calls would
 * be vacuous — a wrong projection or a broken sort would still pass.
 */
const EXPECTED_LABELS: Record<RoundStatus, string[]> = {
  Proposed: ["Confirm", "Cancel Round"],
  Confirmed: ["Mark Brief Complete", "Cancel Round"],
  BriefComplete: ["Lock Round", "Reopen Brief"],
  Locked: ["Complete Round", "Unlock"],
  Complete: [],
  Cancelled: ["Uncancel"],
};

const OFFERED = ROUND_STATUSES.flatMap((status) =>
  availableRoundActions(status).map(
    (action) => [`${status} / ${action}`, status, action] as const,
  ),
);

beforeEach(() => {
  state.apiPost.mockReset();
  // MUST resolve: the confirm-first click path chains `.then(...)` on the
  // dry-run result. A bare `vi.fn()` returns `undefined` and throws TypeError.
  state.apiPost.mockResolvedValue({ invalidatedSignatureCount: 0 });
});

afterEach(() => cleanup());

describe("RoundWorkflowActions offered actions", () => {
  it.each(ROUND_STATUSES)(
    "renders the shared availability for %s",
    (status) => {
      render(<Harness status={status} runAction={vi.fn()} />);

      expect(workflowButtonLabels()).toEqual(EXPECTED_LABELS[status]);

      const recreate = screen.queryByRole("button", {
        name: "Recreate PureTrack Groups",
      });
      if (status === "Locked" || status === "Complete") {
        expect(recreate).toBeInTheDocument();
      } else {
        expect(recreate).not.toBeInTheDocument();
      }
    },
  );

  it.each(ROUND_STATUSES)(
    "workflowActionsFor(%s) projects to the expected labels and order",
    (status) => {
      expect(
        workflowActionsFor(status).map(({ presentation }) => presentation.label),
      ).toEqual(EXPECTED_LABELS[status]);
    },
  );

  it("offers Re-sync Sign-to-Fly only when canOverrideSign is true", () => {
    render(<Harness status="Proposed" canOverrideSign={true} runAction={vi.fn()} />);
    expect(
      screen.getByRole("button", { name: "Re-sync Sign-to-Fly" }),
    ).toBeInTheDocument();
  });

  it("does not offer Re-sync Sign-to-Fly when canOverrideSign is false", () => {
    render(<Harness status="Proposed" runAction={vi.fn()} />);
    expect(
      screen.queryByRole("button", { name: "Re-sync Sign-to-Fly" }),
    ).not.toBeInTheDocument();
  });

  it.each(OFFERED)(
    "%s posts to the shared URL path segment",
    async (_title, status, action) => {
      render(
        <Harness
          status={status}
          runAction={(_label, fn) => {
            void fn();
          }}
        />,
      );

      const { label, requiresConfirm } = WORKFLOW_ACTION_PRESENTATION[action];
      const segment = ROUND_WORKFLOW[action].segment;

      fireEvent.click(screen.getByRole("button", { name: label }));

      if (requiresConfirm) {
        expect(state.apiPost).toHaveBeenCalledWith(
          `rounds/r-1/${segment}?dryRun=true`,
        );
        fireEvent.click(
          await screen.findByRole("button", { name: /^Confirm &/ }),
        );
      }

      expect(state.apiPost).toHaveBeenCalledWith(`rounds/r-1/${segment}`);
    },
  );
});

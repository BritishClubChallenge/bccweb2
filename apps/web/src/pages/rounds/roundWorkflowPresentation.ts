// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import {
  ROUND_WORKFLOW,
  availableRoundActions,
  type RoundStatus,
  type RoundWorkflowAction,
} from "@bccweb/types";

/**
 * Web-only presentation for the round workflow actions. Availability and URL
 * segments come from `@bccweb/types` (`availableRoundActions` / `ROUND_WORKFLOW`);
 * what stays here is how an action LOOKS and in which order it is offered.
 * `order` is a presentation concern — the shared action list's order is not
 * load-bearing.
 */
export interface WorkflowActionPresentation {
  readonly label: string;
  readonly bg: string;
  readonly color: string;
  readonly order: number;
  readonly requiresConfirm?: boolean;
}

export const WORKFLOW_ACTION_PRESENTATION: Record<
  RoundWorkflowAction,
  WorkflowActionPresentation
> = {
  confirm: { label: "Confirm", bg: "#cfe2ff", color: "#084298", order: 1 },
  cancel: { label: "Cancel Round", bg: "#f8d7da", color: "#58151c", order: 2 },
  briefComplete: {
    label: "Mark Brief Complete",
    bg: "#d0d0ff",
    color: "#3a00a8",
    order: 1,
    requiresConfirm: true,
  },
  lock: { label: "Lock Round", bg: "#fff3cd", color: "#664d03", order: 1 },
  reopen: {
    label: "Reopen Brief",
    bg: "#e9ecef",
    color: "#495057",
    order: 2,
    requiresConfirm: true,
  },
  complete: { label: "Complete Round", bg: "#d1e7dd", color: "#0a3622", order: 1 },
  unlock: { label: "Unlock", bg: "#e9ecef", color: "#495057", order: 2 },
  uncancel: { label: "Uncancel", bg: "#e9ecef", color: "#495057", order: 1 },
};

/** The POST path for a workflow action, built from the shared route segment. */
export function workflowActionPath(
  roundId: string,
  action: RoundWorkflowAction,
): string {
  return `rounds/${roundId}/${ROUND_WORKFLOW[action].segment}`;
}

/** The actions legal from `status`, projected into presentation and display order. */
export function workflowActionsFor(status: RoundStatus): Array<{
  action: RoundWorkflowAction;
  presentation: WorkflowActionPresentation;
}> {
  return availableRoundActions(status)
    .map((action) => ({
      action,
      presentation: WORKFLOW_ACTION_PRESENTATION[action],
    }))
    .sort((a, b) => a.presentation.order - b.presentation.order);
}

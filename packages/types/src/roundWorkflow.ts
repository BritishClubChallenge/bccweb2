// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { RoundStatus } from "./index.js";

/**
 * The round-workflow transition table — the single source of truth for which
 * status transitions a round has, and the URL path segment under
 * `/api/rounds/{id}/` that performs each one.
 *
 * It lives here because `@bccweb/types` is the only package both the API and
 * the SPA import. The API derives its `ROUND_WRITES` transition rows' `from`/`to`
 * and its registered routes from this table; the SPA derives the workflow
 * buttons it offers for a round's status from `availableRoundActions`. Adding or
 * restricting a transition is therefore a one-place change.
 *
 * API-only machinery stays in `apps/api/src/lib/roundTransitions.ts`: lease
 * strategy, rate-limit bucket (`endpoint`) / tier, and `persistFailure` sit
 * beside the executor. The auxiliary `Re-sync Sign-to-Fly` and
 * `Recreate PureTrack Groups` actions are not status transitions and are
 * deliberately absent here.
 *
 * `segment` is declared explicitly rather than derived from the action key.
 * Only `briefComplete` differs from its key today (`brief-complete`), but a URL
 * rename should show up as a reviewable data diff, and the uniqueness test needs
 * something concrete to pin. A URL fragment in a types package invites this
 * question; the explicit value answers it.
 */
export const ROUND_WORKFLOW_ACTIONS = [
  "confirm",
  "cancel",
  "briefComplete",
  "lock",
  "reopen",
  "complete",
  "unlock",
  "uncancel",
] as const;

export type RoundWorkflowAction = (typeof ROUND_WORKFLOW_ACTIONS)[number];

export interface RoundWorkflowActionSpec {
  /** Statuses the transition accepts; anything else is rejected by the API's status gate. */
  readonly from: readonly RoundStatus[];
  readonly to: RoundStatus;
  /** URL path segment under `/api/rounds/{id}/`. */
  readonly segment: string;
}

export const ROUND_WORKFLOW: Record<RoundWorkflowAction, RoundWorkflowActionSpec> = {
  confirm: { from: ["Proposed"], to: "Confirmed", segment: "confirm" },
  cancel: { from: ["Proposed", "Confirmed"], to: "Cancelled", segment: "cancel" },
  briefComplete: { from: ["Confirmed"], to: "BriefComplete", segment: "brief-complete" },
  lock: { from: ["BriefComplete"], to: "Locked", segment: "lock" },
  reopen: { from: ["BriefComplete"], to: "Confirmed", segment: "reopen" },
  complete: { from: ["Locked"], to: "Complete", segment: "complete" },
  unlock: { from: ["Locked"], to: "Confirmed", segment: "unlock" },
  uncancel: { from: ["Cancelled"], to: "Proposed", segment: "uncancel" },
};

/** The workflow actions legal from `status`, in table order. Returns a fresh array. */
export function availableRoundActions(status: RoundStatus): RoundWorkflowAction[] {
  return ROUND_WORKFLOW_ACTIONS.filter((action) =>
    ROUND_WORKFLOW[action].from.includes(status),
  );
}

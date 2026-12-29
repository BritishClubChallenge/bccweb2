// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { Fragment } from "react";
import type {
  PilotSummary,
  RoundGateFailure,
  RoundGateState,
  RoundStatus,
  RoundWorkflowAction,
} from "@bccweb/types";
import { api } from "../../lib/api.js";
import { btnStyle, sectionStyle } from "./RoundManage.shared.js";
import { Banner } from "../../components/Banner.js";
import { workflowActionPath, workflowActionsFor } from "./roundWorkflowPresentation.js";
import { RoundGateFailureNotice } from "./RoundGateFailureNotice.js";
import type { RoundActionError } from "./roundGateFailure.js";

/**
 * The gate failure that blocks this action, if any. Only `lock` and `complete`
 * are gate-aware; every other action returns `null` and stays enabled.
 */
function gateFailureFor(
  action: RoundWorkflowAction,
  gateState: RoundGateState | null | undefined,
): RoundGateFailure | null {
  if (!gateState) return null;
  if (action === "lock") return gateState.lock;
  if (action === "complete") return gateState.complete;
  return null;
}

export function RoundWorkflowActions({
  roundId,
  status,
  canManage,
  canOverrideSign,
  actionBusy,
  actionErr,
  pilotsIndex = null,
  gateState,
  confirmModal,
  setActionErr,
  setActionBusy,
  setConfirmModal,
  runAction,
  recreatePureTrack,
}: {
  roundId: string;
  status: RoundStatus;
  canManage: boolean;
  canOverrideSign: boolean;
  actionBusy: string | null;
  actionErr: RoundActionError | null;
  pilotsIndex?: PilotSummary[] | null;
  gateState?: RoundGateState | null;
  confirmModal: { label: string; action: RoundWorkflowAction; count: number } | null;
  setActionErr: (err: string | null) => void;
  setActionBusy: (busy: string | null) => void;
  setConfirmModal: (modal: { label: string; action: RoundWorkflowAction; count: number } | null) => void;
  runAction: (label: string, fn: () => Promise<unknown>) => void;
  recreatePureTrack: () => void;
}) {
  const workflowActions = workflowActionsFor(status);
  const canRecreatePt = status === "Locked" || status === "Complete";
  const hasActions = workflowActions.length > 0 || canRecreatePt || canOverrideSign;

  if (!canManage || !hasActions) return null;

  return (
    <div style={{ ...sectionStyle, display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
      <strong style={{ fontSize: "0.85rem", color: "#555" }}>Actions:</strong>
      {workflowActions.map(({ action, presentation }) => {
        const failure = gateFailureFor(action, gateState);
        return (
          <Fragment key={action}>
            <button
              disabled={actionBusy !== null || failure !== null}
              aria-describedby={failure !== null ? `round-gate-${action}` : undefined}
              style={btnStyle(presentation.color, presentation.bg)}
              onClick={() => {
                if (presentation.requiresConfirm) {
                  setActionErr(null);
                  setActionBusy(presentation.label);
                  api.post<{ invalidatedSignatureCount: number }>(`${workflowActionPath(roundId, action)}?dryRun=true`)
                    .then(res => setConfirmModal({ action, label: presentation.label, count: res.invalidatedSignatureCount || 0 }))
                    .catch(ex => setActionErr(ex instanceof Error ? ex.message : "Dry run failed"))
                    .finally(() => setActionBusy(null));
                } else {
                  void runAction(presentation.label, () => api.post(workflowActionPath(roundId, action)));
                }
              }}
            >
              {actionBusy === presentation.label ? "Working…" : presentation.label}
            </button>
            {failure !== null && (
              // Bound the potentially-hundreds-of-slots list so it cannot push
              // the sibling actions and pilot controls off the page; the region
              // is focusable so it stays keyboard-scrollable.
              <div
                id={`round-gate-${action}`}
                role="region"
                aria-label={`Blocking slots for ${presentation.label}`}
                tabIndex={0}
                style={{ flexBasis: "100%", maxHeight: "12rem", overflowY: "auto" }}
              >
                <RoundGateFailureNotice failure={failure} pilotsIndex={pilotsIndex ?? null} />
              </div>
            )}
          </Fragment>
        );
      })}
      {canOverrideSign && (
        <button
          disabled={actionBusy !== null}
          style={btnStyle("#58151c", "#f8d7da")}
          onClick={() => void runAction("Re-sync Sign-to-Fly", () => api.post(`rounds/${roundId}/reflect-sign-to-fly`))}
        >
          {actionBusy === "Re-sync Sign-to-Fly" ? "Working…" : "Re-sync Sign-to-Fly"}
        </button>
      )}
      {canRecreatePt && (
        <button
          disabled={actionBusy !== null}
          style={btnStyle("#0f5132", "#d1e7dd")}
          onClick={() => recreatePureTrack()}
        >
          {actionBusy === "Recreate PureTrack Groups" ? "Working…" : "Recreate PureTrack Groups"}
        </button>
      )}
      {actionErr !== null &&
        (typeof actionErr === "string" ? (
          <Banner msg={actionErr} />
        ) : (
          <RoundGateFailureNotice failure={actionErr} pilotsIndex={pilotsIndex} />
        ))}
      {confirmModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="round-workflow-confirm-title"
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999 }}
        >
          <div style={{ background: "#fff", padding: "1.5rem", borderRadius: "0.5rem", maxWidth: "400px", width: "100%" }}>
            <h3 id="round-workflow-confirm-title" style={{ marginTop: 0 }}>Confirm {confirmModal.label}</h3>
            <p>This will reset <strong>{confirmModal.count}</strong> pilot signature(s) (their 'Sign To Fly' flags will be reset).</p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem", marginTop: "1.5rem" }}>
              <button onClick={() => setConfirmModal(null)} style={btnStyle("#333", "#e9ecef")}>Cancel</button>
              <button
                onClick={() => {
                  const { label, action } = confirmModal;
                  setConfirmModal(null);
                  void runAction(label, () => api.post(workflowActionPath(roundId, action)));
                }}
                style={btnStyle("#fff", "#dc3545")}
              >
                Confirm & {confirmModal.label.includes("Reopen") ? "Reopen" : "Proceed"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

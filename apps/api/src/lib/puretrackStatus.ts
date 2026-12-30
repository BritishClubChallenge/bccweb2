// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type {
  PureTrackStatus,
  Round,
  RoundBrief,
  RoundStatus,
} from "@bccweb/types";
import { RoundSchema } from "@bccweb/schemas";

import { getPrivateBlobClient, withPrivateLease } from "./blob.js";
import { readJson, writePrivateJson } from "./blobJson.js";
import { PURETRACK_STALE_GUARD_MS } from "./puretrackGuard.js";
import type { PureTrackRoundResult } from "./puretrackGroups.js";
import { withRoundAndBriefLease } from "./recordTransaction.js";
import {
  ensureBriefPlaceholder,
  readBriefForLease,
  writeBrief,
} from "./roundBrief.js";
import { briefPath, roundPath } from "./roundPaths.js";

const MAX_PURETRACK_ERROR_LENGTH = 200;
const REDACTED_ERROR_TEXT = "PureTrack group operation failed";
const SAFE_PURETRACK_ERROR_CODE = /^[A-Za-z0-9_-]+$/;
const ATTEMPT_ROUND_STATUSES: readonly RoundStatus[] = ["Locked", "Complete"];
const ACTIVE_ATTEMPT_STATUSES: readonly PureTrackStatus[] = ["pending", "processing"];

type PureTrackAttempt = NonNullable<Round["pureTrack"]>;

export interface PureTrackEchoMutationContext {
  readonly round: Round;
  readonly brief: RoundBrief;
}

export type PureTrackEchoMutation = (
  context: PureTrackEchoMutationContext,
) => boolean | Promise<boolean>;

async function updatePureTrackAttempt(
  roundId: string,
  decide: (round: Round) => PureTrackAttempt | undefined,
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  const path = roundPath(roundId);

  return withPrivateLease(path, async (leaseId) => {
    const round: Round = await readJson(
      getPrivateBlobClient(path),
      RoundSchema,
      path,
    );
    const previousStatus = round.pureTrack?.status;
    const next = decide(round);
    if (next === undefined) return statusResult(false, previousStatus);

    round.pureTrack = { ...next, updatedAt: new Date().toISOString() };
    await writePrivateJson(path, RoundSchema, round, leaseId);
    return statusResult(true, previousStatus);
  });
}

export async function requestPureTrackAttempt(
  roundId: string,
  params: { readonly attemptId: string; readonly requestedBy?: string },
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  return updatePureTrackAttempt(roundId, (round) => {
    if (!ATTEMPT_ROUND_STATUSES.includes(round.status)) return undefined;
    const previous = round.pureTrack;
    if (
      previous !== undefined &&
      previous.status !== undefined &&
      ACTIVE_ATTEMPT_STATUSES.includes(previous.status) &&
      !isStalePureTrackAttempt(previous.updatedAt)
    ) {
      return undefined;
    }
    return {
      attemptId: params.attemptId,
      status: "pending",
      ...(params.requestedBy === undefined ? {} : { requestedBy: params.requestedBy }),
    };
  });
}

export async function claimPureTrackAttempt(
  roundId: string,
  params: { readonly attemptId: string; readonly ownerToken: string },
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  return updatePureTrackAttempt(roundId, (round) => {
    const current = round.pureTrack;
    if (current === undefined || current.attemptId !== params.attemptId) return undefined;
    if (current.status === undefined || !ACTIVE_ATTEMPT_STATUSES.includes(current.status)) {
      return undefined;
    }
    const next: PureTrackAttempt = {
      ...current,
      status: "processing",
      ownerToken: params.ownerToken,
    };
    delete next.error;
    return next;
  });
}

export async function markPureTrackReady(
  roundId: string,
  params: { readonly attemptId: string; readonly ownerToken: string },
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  return updatePureTrackAttempt(roundId, (round) => {
    const current = round.pureTrack;
    if (current === undefined || current.attemptId !== params.attemptId) return undefined;
    if (current.ownerToken !== params.ownerToken) return undefined;
    if (current.status !== "processing") return undefined;
    const next: PureTrackAttempt = { ...current, status: "ready" };
    delete next.error;
    return next;
  });
}

export async function requeuePureTrackAttempt(
  roundId: string,
  params: { readonly attemptId: string; readonly ownerToken: string },
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  return updatePureTrackAttempt(roundId, (round) => {
    const current = round.pureTrack;
    if (current === undefined || current.attemptId !== params.attemptId) return undefined;
    if (current.ownerToken !== params.ownerToken) return undefined;
    if (current.status !== "processing") return undefined;
    const next: PureTrackAttempt = { ...current, status: "pending" };
    delete next.error;
    return next;
  });
}

export async function markPureTrackFailed(
  roundId: string,
  params: { readonly attemptId: string; readonly error: string; readonly ownerToken?: string },
): Promise<{ updated: boolean; previousStatus?: PureTrackStatus }> {
  return updatePureTrackAttempt(roundId, (round) => {
    const current = round.pureTrack;
    if (current === undefined || current.attemptId !== params.attemptId) return undefined;
    if (current.status === undefined || !ACTIVE_ATTEMPT_STATUSES.includes(current.status)) {
      return undefined;
    }
    if (params.ownerToken !== undefined && current.ownerToken !== params.ownerToken) {
      return undefined;
    }
    const next: PureTrackAttempt = { ...current, status: "failed" };
    next.error = sanitizePureTrackError(params.error);
    return next;
  });
}

export async function commitPureTrackReady(
  roundId: string,
  attemptId: string,
  ownerToken: string,
  result: PureTrackRoundResult | null,
): Promise<{ committed: boolean }> {
  const path = roundPath(roundId);
  const committed = await withPrivateLease(path, async (leaseId) => {
    const round: Round = await readJson(
      getPrivateBlobClient(path),
      RoundSchema,
      path,
    );
    if (
      round.pureTrack?.attemptId !== attemptId ||
      round.pureTrack.ownerToken !== ownerToken ||
      round.pureTrack.status !== "processing"
    ) {
      return false;
    }

    clearRoundPureTrackEchoes(round);
    if (result !== null) applyPureTrackResult(round, result);
    round.pureTrack = {
      ...round.pureTrack,
      status: "ready",
      updatedAt: new Date().toISOString(),
    };
    delete round.pureTrack.error;
    await writePrivateJson(path, RoundSchema, round, leaseId);
    return true;
  });
  return { committed };
}

export async function mutatePureTrackEchoes(
  roundId: string,
  mutation: PureTrackEchoMutation,
): Promise<boolean> {
  const path = roundPath(roundId);
  const bPath = briefPath(roundId);

  return withRoundAndBriefLease(
    roundId,
    async (_roundLeaseId, _briefLeaseId, tx) => {
      const originalRound: Round = await readJson(
        getPrivateBlobClient(path),
        RoundSchema,
        path,
      );
      const originalBrief: RoundBrief = await readBriefForLease(roundId);
      const round = structuredClone(originalRound);
      const brief = structuredClone(originalBrief);
      if (!(await mutation({ round, brief }))) return false;

      await tx.write(bPath, (leaseId) => writeBrief(roundId, brief, leaseId));
      await tx.write(path, (leaseId) => writePrivateJson(path, RoundSchema, round, leaseId));
      return true;
    },
    {
      ensureBrief: () => ensureBriefPlaceholder(roundId),
      compensableBrief: true,
      reconcile: {
        event: "puretrack.crossBlobReconcileRequired",
        properties: { roundId },
      },
    },
  );
}

export function clearPureTrackEchoes(round: Round, brief: RoundBrief): void {
  clearRoundPureTrackEchoes(round);
  delete brief.pureTrackGroupName;
  delete brief.pureTrackGroupSlug;
  for (const team of brief.teams) {
    delete team.pureTrackGroupId;
    delete team.pureTrackGroupSlug;
  }
}

function clearRoundPureTrackEchoes(round: Round): void {
  delete round.pureTrackGroupId;
  delete round.pureTrackGroupName;
  delete round.pureTrackGroupSlug;
  for (const team of round.teams) {
    delete team.pureTrackGroupId;
    delete team.pureTrackGroupSlug;
  }
}

function applyPureTrackResult(
  round: Round,
  result: PureTrackRoundResult,
): void {
  round.pureTrackGroupId = result.roundGroupId;
  round.pureTrackGroupName = result.roundGroupName;
  round.pureTrackGroupSlug = result.roundGroupSlug;

  for (const teamResult of result.teams) {
    const roundTeam = round.teams.find((team) => team.id === teamResult.teamId);
    if (roundTeam === undefined) continue;
    roundTeam.pureTrackGroupId = teamResult.groupId;
    roundTeam.pureTrackGroupSlug = teamResult.groupSlug;
  }
}

function statusResult(
  updated: boolean,
  previousStatus: PureTrackStatus | undefined,
): { updated: boolean; previousStatus?: PureTrackStatus } {
  return previousStatus === undefined ? { updated } : { updated, previousStatus };
}

function isStalePureTrackAttempt(updatedAt: string | undefined): boolean {
  if (updatedAt === undefined) return false;
  const updatedAtMs = Date.parse(updatedAt);
  return Number.isFinite(updatedAtMs) && Date.now() - updatedAtMs > PURETRACK_STALE_GUARD_MS;
}

function sanitizePureTrackError(error: string): string {
  if (
    error.length <= MAX_PURETRACK_ERROR_LENGTH &&
    SAFE_PURETRACK_ERROR_CODE.test(error)
  ) {
    return error;
  }
  return REDACTED_ERROR_TEXT;
}

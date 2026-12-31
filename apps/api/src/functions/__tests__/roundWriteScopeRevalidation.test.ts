// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Round scope is re-validated on the LEASED read (issue #300, fix 1).
 *
 * Four of the ten round-write strategies read the round once UNLEASED to
 * resolve early rejections (fine scope, limiter, status gate), then re-read it
 * INSIDE the lease. Re-checking only the status under the lease leaves a
 * check-then-act window: if the round's organising club changed after the
 * pre-read, a coordinator whose club no longer owns the round could still
 * freeze/transition it. Each of the four strategies must re-run
 * `assertCanManageRound` on the leased round before `assertFrom` / `gate` /
 * `mutate`, mirroring the plain `round` strategy, which already re-validates
 * everything under its single lease.
 *
 * The race is simulated on the READ side: the `readJson` wrapper returns the
 * real round on the first read of `rounds/{id}.json` (the unleased pre-read)
 * and a `structuredClone` whose `organisingClub` is club B on every read from
 * the second onward (the leased read). No fixture writes a round blob
 * directly; the round stays in the legal state `buildRound` produced.
 *
 * Two-sided: every strategy has a control (wrapper disarmed → 200, status
 * transitioned, republished) and a race case (wrapper armed → 403
 * SCOPE_FORBIDDEN, round and brief bytes unchanged, no republish). Callers are
 * non-Admin `RoundsCoord`s of club A: `canManageRound` is unconditionally true
 * for an Admin, so an Admin caller could never observe the 403.
 */
import type { HttpResponseInit } from "@azure/functions";
import type { Club, Round, RoundStatus, User } from "@bccweb/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, makeAuthRequest } from "../../__tests__/helpers/api.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import { makeClub, makeUser } from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { markPureTrackFailed } from "../../lib/puretrackStatus.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";

// ─── Read-side race seam ──────────────────────────────────────────────────────

const race = vi.hoisted(() => ({
  /** `rounds/{id}.json` for the round under test, or null when disarmed. */
  roundPath: null as null | string,
  /** Round-path reads counted during the measured request. */
  reads: 0,
  /** When true, reads from the SECOND onward see club B (+ optional status). */
  armed: false,
  clubB: null as null | { id: string; name: string },
  status: null as null | RoundStatus,
}));

// Wraps the REAL readJson — a bare vi.mock here would break every blob read in
// the suite. Only the target round path is touched, and only while the meter
// is armed, so fixture traffic (buildRound/makeClub drive real handlers) is
// never patched or counted.
vi.mock("../../lib/blobJson.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/blobJson.js")>();
  return {
    ...actual,
    readJson: async <T>(
      ...args: Parameters<typeof actual.readJson<T>>
    ): Promise<T> => {
      const result = await actual.readJson(...args);
      if (race.roundPath === null || args[2] !== race.roundPath) {
        return result;
      }
      race.reads += 1;
      if (!race.armed || race.reads < 2) return result;
      // structuredClone + field assignment, deliberately WITHOUT a typed
      // `Round` object literal so roundFixtureGuard needs no allowlist entry.
      const clone: unknown = structuredClone(result);
      const fields = clone as {
        organisingClub?: { id: string; name: string };
        status?: RoundStatus;
      };
      if (race.clubB !== null) fields.organisingClub = { ...race.clubB };
      if (race.status !== null) fields.status = race.status;
      return clone as T;
    },
  };
});

// recomputeSeason is stubbed so complete's fire-and-forget afterResponse never
// writes season/results blobs after the assertions (same precedent as
// completeRoundTransition.test.ts:137-144); updateRoundsIndex stays real so the
// republish assertion is meaningful.
vi.mock("../../lib/recompute.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/recompute.js")>();
  return {
    ...actual,
    updateRoundsIndex: vi.fn(actual.updateRoundsIndex),
    recomputeSeason: vi.fn().mockResolvedValue(undefined),
  };
});

import { recomputeSeason, updateRoundsIndex } from "../../lib/recompute.js";
import "../roundsMutate.js";

const republish = vi.mocked(updateRoundsIndex);
const recompute = vi.mocked(recomputeSeason);

// ─── Exact response bodies (toEqual; requestId is undefined under test ctx) ──

const SCOPE_FORBIDDEN = {
  error: "Forbidden",
  code: "FORBIDDEN",
  detail: "You can only manage rounds organised by your club",
};

// ─── The four pre-read strategies ─────────────────────────────────────────────

interface Strategy {
  readonly name: string;
  /** Registered handler name on the row's `endpoint`. */
  readonly handler: string;
  readonly to: RoundStatus;
  /** Seed a round in the strategy's `from` state, organised by `club`. */
  readonly seed: (club: Club) => Promise<Round>;
}

function requiredAttemptId(round: Round): string {
  const attemptId = round.pureTrack?.attemptId;
  if (attemptId === undefined) {
    throw new Error("round fixture has no PureTrack attemptId");
  }
  return attemptId;
}

const STRATEGIES: readonly Strategy[] = [
  {
    name: "roundAndBrief (briefCompleteRound)",
    handler: "briefCompleteRound",
    to: "BriefComplete",
    seed: async (club) =>
      (await buildRound({ state: "Confirmed", organisingClub: club })).round,
  },
  {
    name: "roundAndBriefRollback (lockRound)",
    handler: "lockRound",
    to: "Locked",
    seed: async (club) =>
      (
        await buildRound({
          state: "BriefComplete",
          organisingClub: club,
          teams: [{ slots: [{ signed: true }] }],
        })
      ).round,
  },
  {
    name: "roundRenewing (completeRound)",
    handler: "completeRound",
    to: "Complete",
    seed: async (club) =>
      (
        await buildRound({
          state: "Locked",
          organisingClub: club,
          teams: [{ slots: [{ accountedFor: true }] }],
        })
      ).round,
  },
  {
    name: "pureTrackEchoes (unlockRound)",
    handler: "unlockRound",
    to: "Confirmed",
    seed: async (club) => {
      const { round } = await buildRound({ state: "Locked", organisingClub: club });
      // The worker does not run in tests, so mark the lock's attempt terminal
      // or unlock's gate answers 409 PURETRACK_IN_PROGRESS (roundWriteContract
      // does the same in seedRoundAt).
      await markPureTrackFailed(round.id, {
        attemptId: requiredAttemptId(round),
        error: "enqueue_failed",
      });
      return round;
    },
  },
];

const CASES = STRATEGIES.map((strategy) => [strategy.name, strategy] as const);

// ─── Local helpers ────────────────────────────────────────────────────────────

function bytes(path: string): Promise<Buffer> {
  return getPrivateContainer().getBlobClient(path).downloadToBuffer();
}

interface Invoked {
  readonly res: HttpResponseInit;
  /** Round-path reads observed during the request (vacuity guard for the seam). */
  readonly reads: number;
}

async function invokeWithRace(
  user: Pick<User, "id" | "email">,
  handler: string,
  roundId: string,
  opts: { readonly arm: boolean; readonly clubB?: Club; readonly status?: RoundStatus },
): Promise<Invoked> {
  race.roundPath = `rounds/${roundId}.json`;
  race.reads = 0;
  race.armed = opts.arm;
  race.clubB = opts.clubB ? { id: opts.clubB.id, name: opts.clubB.name } : null;
  race.status = opts.status ?? null;
  republish.mockClear();
  recompute.mockClear();
  try {
    const res = await invoke(
      handler,
      makeAuthRequest(user.id, user.email, {
        method: "POST",
        params: { id: roundId },
      }),
    );
    return { res, reads: race.reads };
  } finally {
    race.roundPath = null;
    race.armed = false;
    race.clubB = null;
    race.status = null;
  }
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe("round write scope revalidation under the lease (issue #300)", () => {
  beforeEach(() => resetAllBuckets());

  it.each(CASES)(
    "%s: control — pre-read and leased read both see club A → 200, status moves",
    async (_name, strategy) => {
      const clubA = await makeClub({ name: "Club A" });
      const round = await strategy.seed(clubA);
      const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA.id });

      const { res, reads } = await invokeWithRace(user, strategy.handler, round.id, {
        arm: false,
      });

      expect(res.status).toBe(200);
      // Two round reads: the unleased pre-read and the leased re-read.
      expect(reads).toBe(2);
      const after = (res.jsonBody ?? {}) as Round;
      expect(after.status).toBe(strategy.to);
      expect(republish).toHaveBeenCalledTimes(1);
    },
  );

  it.each(CASES)(
    "%s: race — leased read sees club B → 403 SCOPE_FORBIDDEN, bytes unchanged, no republish",
    async (_name, strategy) => {
      const clubA = await makeClub({ name: "Club A" });
      const clubB = await makeClub({ name: "Club B" });
      const round = await strategy.seed(clubA);
      const roundBefore = await bytes(`rounds/${round.id}.json`);
      const briefBefore = await bytes(`round-briefs/${round.id}.json`);
      const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA.id });

      const { res, reads } = await invokeWithRace(user, strategy.handler, round.id, {
        arm: true,
        clubB,
      });

      // Vacuity guard: the armed wrapper must have seen the leased read.
      expect(reads).toBeGreaterThanOrEqual(2);
      // Soft so a pre-fix run reports the whole picture (200 + both byte deltas
      // + the republish) rather than aborting on the status alone.
      expect.soft(res.status).toBe(403);
      expect.soft(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
      expect.soft(await bytes(`rounds/${round.id}.json`)).toEqual(roundBefore);
      expect.soft(await bytes(`round-briefs/${round.id}.json`)).toEqual(briefBefore);
      expect.soft(republish).not.toHaveBeenCalled();
      expect.soft(recompute).not.toHaveBeenCalled();
    },
  );

  it("leased-read scope check precedes the status gate: wrong club AND wrong status → 403, not 409", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const roundBefore = await bytes(`rounds/${round.id}.json`);
    const briefBefore = await bytes(`round-briefs/${round.id}.json`);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA.id });

    // briefComplete's from-status is Confirmed; the armed leased read returns
    // club B AND status Locked. Before the fix only assertFrom runs under the
    // lease, so this is a 409 CONFLICT ("Expected status Confirmed, got
    // Locked"); the in-lease scope check must fire first, matching the
    // 403-before-409 preamble order.
    const { res, reads } = await invokeWithRace(user, "briefCompleteRound", round.id, {
      arm: true,
      clubB,
      status: "Locked",
    });

    expect(reads).toBeGreaterThanOrEqual(2);
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(roundBefore);
    expect(await bytes(`round-briefs/${round.id}.json`)).toEqual(briefBefore);
    expect(republish).not.toHaveBeenCalled();
  });
});

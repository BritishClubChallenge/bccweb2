// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The round write TABLE and its EXECUTOR (issues #274 / #277 / #275 / #276 /
 * #282).
 *
 * `ROUND_WRITES` is the executor's table for every round write: each transition
 * row ADDS the API-only `lease` strategy and rate-limit `endpoint`/`tier` to
 * the shared `from`/`to`/`segment` in `@bccweb/types` `ROUND_WORKFLOW` (the
 * single source of truth for transition legality and route segments — see
 * `sharedTransition`). `create`/`update` are not transitions and stay here.
 * Each handler in `functions/roundsMutate.ts` is a one-liner over
 * `applyRoundWrite`. The shared pieces — id guard, caller preamble, fine scope
 * check, limiter, storage-error translation, post-commit follow-up, the
 * public-index republish and post-response follow-up — each exist exactly once
 * below.
 *
 * Todo 1 of #277 covered the four PURE status transitions (confirm / reopen /
 * cancel / uncancel): the whole mutation is `round.status = to`. All ten
 * writes are now routed, including lock (#275) on the `roundAndBriefRollback`
 * strategy and complete (#276) on the `roundRenewing` strategy.
 *
 * Every storage concern — the round and brief blob paths, which lease
 * primitive each strategy takes, the brief rollback and its telemetry, and
 * the missing-round 404 mapping — lives in the round record,
 * `roundRecord.ts` (#282). Each strategy's leased block is one record
 * operation whose step is the hook chain below; this module never touches a
 * blob path or lease primitive itself.
 *
 * Ordering: the read/limiter pattern is PER-STRATEGY, not executor-wide. Only
 * the plain `round` strategy reads the round once, inside its lease (the
 * record's mutateRound), and runs `mutationRateLimit` there too.
 * `roundAndBrief`, `roundAndBriefRollback`, `roundRenewing` and
 * `pureTrackEchoes` pre-read unleased (charging the limiter in the preamble)
 * and read again under their leases; `create` reads no existing round and
 * takes no lease. See the comment at `chargeLimiter` before moving it.
 */

import type {
  HttpRequest,
  HttpResponseInit,
  InvocationContext,
} from "@azure/functions";
import { ROUND_WORKFLOW } from "@bccweb/types";
import type {
  CallerIdentity,
  Round,
  RoundBrief,
  RoundStatus,
  RoundWorkflowAction,
} from "@bccweb/types";
import { getCallerIdentity } from "./auth.js";
import { HttpError } from "./http.js";
import { mutationRateLimit, type MutationRateLimitTier } from "./rateLimit.js";
import { updateRoundsIndex } from "./recompute.js";
import { assertCanManageRound, isCoord } from "./roundAuth.js";
import { mutateRound, mutateRoundRenewing, mutateRoundWithBrief, mutateRoundWithBriefOrRestore, mutateRoundWithPureTrackEchoes, readRound } from "./roundRecord.js";

/**
 * The four pure status transitions — a subset of the shared action list, derived
 * so it cannot drift from `ROUND_WORKFLOW_ACTIONS`.
 */
export type RoundTransitionName = Extract<
  RoundWorkflowAction,
  "confirm" | "reopen" | "cancel" | "uncancel"
>;

/** Every round write; the executor runs all ten. */
export type RoundWriteName = RoundWorkflowAction | "create" | "update";

interface RoundWriteSpecBase {
  /** Rate-limit bucket key suffix — `mutation:{tier}:{endpoint}`. */
  readonly endpoint: string;
  readonly tier: MutationRateLimitTier;
}

export interface TransitionWriteSpec extends RoundWriteSpecBase {
  readonly kind: "transition";
  /** Statuses the transition accepts; anything else is a 409. */
  readonly from: readonly RoundStatus[];
  readonly to: RoundStatus;
  /** Lease strategy. */
  readonly lease: "round" | "roundAndBrief" | "pureTrackEchoes" | "roundRenewing";
}

/**
 * The create write. No lease and no storage-error translation: there is no
 * pre-existing round to lease or 404 on, and `mutate` persists the new record
 * itself.
 */
export interface CreateWriteSpec extends RoundWriteSpecBase {
  readonly kind: "create";
}

/**
 * The edit write (PUT /api/rounds/{id}): leases and mutates the EXISTING round
 * like a transition, but has no `from`/`to` — its own `gate` hook carries the
 * lifecycle checks (Cancelled / roster-frozen) instead of `assertFrom`.
 */
export interface EditWriteSpec extends RoundWriteSpecBase {
  readonly kind: "edit";
  readonly lease: "round";
}

/**
 * A transition committed under BOTH leases with a compensating brief rollback
 * (lock). `persistFailure` is the row's declared response to ANY non-HttpError
 * raised inside the lease; it replaces translateStorageError for this strategy.
 */
export interface RollbackTransitionWriteSpec extends RoundWriteSpecBase {
  readonly kind: "transition";
  readonly from: readonly RoundStatus[];
  readonly to: RoundStatus;
  readonly lease: "roundAndBriefRollback";
  readonly persistFailure: { readonly code: string; readonly detail: string };
}

/** The full write-spec union. */
export type RoundWriteSpec =
  | TransitionWriteSpec
  | RollbackTransitionWriteSpec
  | CreateWriteSpec
  | EditWriteSpec;

/** Kept exported for the importers that predate ROUND_WRITES. */
export type RoundTransitionSpec = TransitionWriteSpec;

/**
 * The shared `from`/`to` for a transition action. `@bccweb/types`
 * `ROUND_WORKFLOW` owns transition legality AND the URL path segment; this
 * module adds the API-only `kind`/`lease`/`endpoint`/`tier`/`persistFailure`
 * machinery beside the executor, so `from`/`to` can never drift from the SPA's
 * offered actions.
 */
function sharedTransition(name: RoundWorkflowAction): {
  kind: "transition";
  from: readonly RoundStatus[];
  to: RoundStatus;
} {
  return {
    kind: "transition",
    from: ROUND_WORKFLOW[name].from,
    to: ROUND_WORKFLOW[name].to,
  };
}

/**
 * The four pure rows, shared by `ROUND_WRITES` (the executor's table) and
 * `ROUND_TRANSITIONS` (the legacy export). One object per row so the two can
 * never drift.
 */
const PURE_TRANSITIONS: Record<RoundTransitionName, TransitionWriteSpec> = {
  confirm: { ...sharedTransition("confirm"), lease: "round", endpoint: "confirmRound", tier: "standard" },
  reopen: { ...sharedTransition("reopen"), lease: "round", endpoint: "reopenBrief", tier: "standard" },
  cancel: { ...sharedTransition("cancel"), lease: "round", endpoint: "cancelRound", tier: "standard" },
  uncancel: { ...sharedTransition("uncancel"), lease: "round", endpoint: "uncancelRound", tier: "standard" },
};

/**
 * The write table. `apps/api/src/functions/__tests__/issue8EvidenceHarness.ts`
 * derives its rate-limit evidence rows from this table rather than re-listing
 * them, so `endpoint`/`tier` here ARE the audited call sites.
 *
 * Do NOT write `as const satisfies Record<string, RoundWriteSpec>`: `as
 * const` narrows `from` to e.g. `readonly ["Proposed"]`, and
 * `spec.from.includes(round.status)` below then fails to compile (TS2345).
 */
export const ROUND_WRITES: Record<RoundWriteName, RoundWriteSpec> = {
  ...PURE_TRANSITIONS,
  create: { kind: "create", endpoint: "createRound", tier: "standard" },
  update: {
    kind: "edit",
    lease: "round",
    endpoint: "updateRound",
    tier: "standard",
  },
  briefComplete: {
    ...sharedTransition("briefComplete"),
    lease: "roundAndBrief",
    endpoint: "briefCompleteRound",
    tier: "standard",
  },
  unlock: {
    ...sharedTransition("unlock"),
    lease: "pureTrackEchoes",
    endpoint: "unlockRound",
    tier: "standard",
  },
  lock: {
    ...sharedTransition("lock"),
    lease: "roundAndBriefRollback",
    endpoint: "lockRound",
    tier: "heavy",
    persistFailure: {
      code: "BRIEF_PERSIST_FAILED",
      detail:
        "Failed to persist the brief while locking — the round remains BriefComplete; reopen and re-complete before retrying the lock",
    },
  },
  complete: {
    ...sharedTransition("complete"),
    lease: "roundRenewing",
    endpoint: "completeRound",
    tier: "heavy",
  },
};

export const ROUND_TRANSITIONS: Record<RoundTransitionName, RoundTransitionSpec> =
  PURE_TRANSITIONS;

/**
 * The exact 409 detail. Its only call site is `assertFrom`, shared by every
 * transition write's preview and real path, so the two cannot drift. Stays
 * exported because `briefCompleteDryRun.test.ts` imports it directly for test
 * assertions.
 */
export function expectedStatusDetail(
  from: readonly RoundStatus[],
  actual: RoundStatus
): string {
  return `Expected status ${from.join(" or ")}, got ${actual}`;
}

/**
 * Everything a hook needs: the request-scoped values plus the round. Whether
 * `round` is LEASED depends on the hook and strategy:
 * - `scope` sees the UNLEASED pre-read on every strategy except the plain
 *   `round` strategy's real path, where it runs inside the lease;
 * - `gate` sees the unleased pre-read on `roundAndBrief` and
 *   `roundAndBriefRollback`, and the fresh LEASED read on `round` (real path),
 *   `pureTrackEchoes` (the leased clone) and `roundRenewing`;
 * - every preview-path hook sees the unleased read;
 * - `mutate` always sees the fresh leased read;
 * - `afterCommit` and `afterResponse` see the committed round.
 * Hooks must not rely on the lease being held unless they run under one.
 */
export interface RoundWriteContext {
  readonly req: HttpRequest;
  readonly ctx: InvocationContext;
  readonly caller: CallerIdentity;
  readonly id: string;
  readonly round: Round;
  /**
   * The FRESH, leased brief read — populated ONLY by the `roundAndBrief`,
   * `roundAndBriefRollback` and `pureTrackEchoes` lease strategies.
   * `roundAndBrief` and `roundAndBriefRollback` set it solely on the `mutate`
   * context; `pureTrackEchoes` builds one context for its whole in-callback
   * chain, so its `gate` sees the leased brief too. Always `undefined` for
   * `round`-lease writes and on every preview path (the preview works on the
   * handler's own unleased pre-read instead).
   */
  readonly brief?: RoundBrief;
}

/**
 * Per-write behaviour that stays beside the handler. Every hook is optional;
 * the executor supplies the no-ops/defaults. Hooks that never `await` are
 * plain (non-async) functions (`@typescript-eslint/require-await` is on).
 *
 * - `scope`: 403/400-class checks needing the round or the body. Runs after
 *   `assertCanManageRound` and BEFORE the limiter. Inside the lease a
 *   non-`HttpError` throw is wrapped in `UntranslatedHookError` so translation
 *   rethrows it as-is.
 * - `gate`: 409-class checks, run after the limiter and after the transition
 *   from-gate. For `roundAndBrief`/`roundAndBriefRollback` it runs pre-lease on
 *   the unleased pre-read and may stash per-invocation data for later hooks:
 *   brief-complete stashes the pre-read brief, and lock stashes the pilot
 *   Snapshots and the lock candidate. Checks that need the LEASED brief throw
 *   from `mutate` before it changes anything: brief-complete's
 *   `ROSTER_INCOMPLETE`, and lock's `BRIEF_HASH_MISMATCH`,
 *   `SIGNATURE_LEDGER_UNAVAILABLE` and `SIGNATURES_INCOMPLETE`. For
 *   `roundRenewing` it runs ONLY inside the lease, on the leased read and
 *   before `mutate` (complete's accounted-for gate).
 * - `preview`: honoured only when `req.query.get("dryRun") === "true"`. Runs
 *   on an UNLEASED pre-read (readRoundTranslated -> assertCanManageRound ->
 *   scope -> chargeLimiter -> assertFrom -> gate), returns the 200 body
 *   verbatim, and never persists or republishes.
 * - `mutate`: in-memory changes under the lease; returns `Extra`.
 * - `afterCommit`: runs after the lease is released and BEFORE the republish,
 *   on the committed round — the object that is then republished and returned,
 *   so the hook may refresh fields on it. The executor contains any throw via
 *   `ctx.error`, so it can never fail the write or skip the republish. It never
 *   runs for rejections or previews. It differs from create's `after`, which
 *   runs after the republish and is not contained.
 * - `afterResponse`: fire-and-forget follow-up on the committed round, started
 *   after the republish and after the 200 body is built, and NEVER awaited, so
 *   its work runs after the response. The executor contains a synchronous
 *   throw or a rejection (`fireAfterResponse`), so it can never fail the write.
 *   It never runs for rejections or previews. Log from it with `console.*`,
 *   not `ctx`: by the time it settles the invocation has usually completed.
 * - `respond`: shapes the success body; defaults to the round.
 */
export interface RoundWriteHooks<Extra = undefined> {
  readonly scope?: (c: RoundWriteContext) => void | Promise<void>;
  readonly gate?: (c: RoundWriteContext) => void | Promise<void>;
  readonly preview?: (c: RoundWriteContext) => unknown;
  readonly mutate?: (c: RoundWriteContext) => Extra | Promise<Extra>;
  readonly afterCommit?: (c: RoundWriteContext) => void | Promise<void>;
  readonly afterResponse?: (c: RoundWriteContext) => void | Promise<void>;
  readonly respond?: (round: Round, extra: Extra) => unknown;
}

/**
 * The create context: there is no round id or pre-existing round, so it is the
 * request-scoped values only. Parsed body values live in the handler's own
 * closure; the hooks receive just this.
 */
export interface CreateContext {
  readonly req: HttpRequest;
  readonly ctx: InvocationContext;
  readonly caller: CallerIdentity;
}

/**
 * Hooks for the create write. Unlike the transition hooks, `scope` and
 * `mutate` are REQUIRED — every real create needs both body validation and the
 * build-and-persist step. There is no lease, so `mutate` persists the new
 * record itself and returns it; `after` is best-effort follow-up (eager brief)
 * that runs after the republish and must never fail the create.
 */
export interface CreateHooks {
  readonly scope: (c: CreateContext) => void | Promise<void>;
  readonly mutate: (c: CreateContext) => Promise<Round>;
  readonly after?: (round: Round, c: CreateContext) => void | Promise<void>;
}

/**
 * Wraps a non-`HttpError` thrown by a hook inside the lease so the translation
 * layer can unwrap and rethrow the ORIGINAL error — scope failures must not be
 * remapped to `500 INTERNAL` as if they were storage errors.
 */
class UntranslatedHookError extends Error {
  constructor(readonly cause: unknown) {
    super("untranslated hook error");
  }
}

/** The id guard: a missing route param is a 400 before any auth or blob work. */
function requireId(req: HttpRequest): string {
  const id = req.params["id"];
  if (!id) throw new HttpError(400, "MISSING_ROUND_ID", "Missing round id");
  return id;
}

/**
 * The caller preamble: 401, then the coarse role 403. `withErrorHandler`
 * (http.ts:91-101) discards the returned `error` string, so these thrown
 * errors normalise byte-identically to `unauthorizedResponse()` /
 * `forbiddenResponse(msg)`.
 */
async function requireCoordCaller(req: HttpRequest): Promise<CallerIdentity> {
  const caller = await getCallerIdentity(req);
  if (!caller) throw new HttpError(401, "UNAUTHORIZED");
  if (!isCoord(caller.roles)) throw new HttpError(403, "FORBIDDEN");
  return caller;
}

/**
 * Map a failure the record did not answer itself: an HttpError (including
 * the record's own 404) passes through, a wrapped scope-hook error is
 * unwrapped to its original, and anything else is the generic 500.
 */
function translateStorageError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof UntranslatedHookError) throw err.cause;
  throw new HttpError(500, "INTERNAL");
}

/** Unleased read for the pre-reads and previews, translated the same way a leased read is. */
async function readRoundTranslated(id: string): Promise<Round> {
  try {
    return await readRound(id);
  } catch (err: unknown) {
    translateStorageError(err);
  }
}

async function chargeLimiter(
  req: HttpRequest,
  caller: CallerIdentity,
  spec: RoundWriteSpec
): Promise<void> {
  // DELIBERATELY INSIDE THE LEASE in the `round` strategy (its ONLY call
  // site there) — do not hoist this into the handler. The other strategies
  // call it from their UNLEASED preambles instead (see runRoundAndBriefWrite /
  // runRoundAndBriefRollbackWrite / runRoundRenewingWrite / runPureTrackEchoesWrite):
  // they read the
  // round before the lease, so the scope check and the limiter both resolve
  // pre-lease there.
  // rateLimit.ts:138-164 requires the scope check to resolve BEFORE the
  // limiter ("a forbidden caller must get 403, never 429"), and the scope
  // check needs the round. Reading the round once means the scope check
  // happens under the lease, so the limiter must follow it here. This is
  // safe because withLeaseOnClient releases in a `finally` (blob.ts:319-331),
  // so the 429/409 thrown below still frees the lease. The limiter itself is
  // a synchronous in-memory token bucket (rateLimit.ts:166-179) and issues
  // no I/O, so it does not extend the hold in any measurable way.
  await mutationRateLimit(req, caller, spec.endpoint, spec.tier);
}

/** The 409 status gate for transitions. */
function assertFrom(
  spec: TransitionWriteSpec | RollbackTransitionWriteSpec,
  round: Round
): void {
  if (!spec.from.includes(round.status)) {
    throw new HttpError(
      409,
      "CONFLICT",
      expectedStatusDetail(spec.from, round.status)
    );
  }
}

/**
 * Republish. Outside the lease AND outside every try/catch: a failing
 * republish must fall through withErrorHandler's generic catch
 * (http.ts:130-137) exactly as it does today, not be remapped to
 * HttpError(500, "INTERNAL") by the translation — the two produce different
 * response bodies. This is the ONLY `updateRoundsIndex` call site.
 */
async function republish(round: Round): Promise<void> {
  await updateRoundsIndex(round);
}

/**
 * Start the post-response hook: called after the republish and NEVER awaited,
 * so its work runs after the 200 is returned. A synchronous throw or a
 * rejection is contained here, so it can never fail the committed write. It
 * logs through `console.error`, not `ctx`: a rejection usually settles after
 * the invocation has completed, when the Functions host no longer accepts
 * context logging for it.
 */
function fireAfterResponse(
  committed: RoundWriteContext,
  hook: (c: RoundWriteContext) => void | Promise<void>
): void {
  const report = (err: unknown): void => {
    console.error(
      `[round ${committed.id}] post-response work failed after the write committed:`,
      err
    );
  };
  try {
    void Promise.resolve(hook(committed)).catch(report);
  } catch (err: unknown) {
    report(err);
  }
}

/**
 * The shared post-commit tail: afterCommit (awaited, contained) -> republish
 * (outside every try/catch) -> build the 200 body -> afterResponse (started,
 * never awaited, contained by `fireAfterResponse`) -> return. The try/catch
 * wraps ONLY the `afterCommit` call so a post-commit throw can never fail the
 * write or skip the republish; `republish` itself stays outside every
 * try/catch (see `republish` above).
 */
async function republishAndRespond<Extra>(
  committed: RoundWriteContext,
  hooks: RoundWriteHooks<Extra> | undefined,
  extra: Extra
): Promise<HttpResponseInit> {
  if (hooks?.afterCommit) {
    try {
      await hooks.afterCommit(committed);
    } catch (err: unknown) {
      committed.ctx.error(
        `[round ${committed.id}] post-commit work failed after the write committed:`,
        err
      );
    }
  }
  await republish(committed.round);
  const response: HttpResponseInit = {
    status: 200,
    jsonBody: hooks?.respond ? hooks.respond(committed.round, extra) : committed.round,
  };
  if (hooks?.afterResponse) fireAfterResponse(committed, hooks.afterResponse);
  return response;
}

/**
 * The `round` lease strategy: requireId -> requireCoordCaller, then one of two
 * paths:
 *
 * - Preview (only when `?dryRun=true` AND the write supplies a `preview`
 *   hook): readRoundTranslated -> assertCanManageRound -> scope ->
 *   chargeLimiter -> assertFrom (transitions only) -> gate -> preview (200).
 *   Unleased, never persists, never republishes. The scope hook is NOT wrapped
 *   in `UntranslatedHookError` here: this branch never enters the lease's
 *   try/catch, so an `HttpError` already propagates as-is and anything else
 *   falls to withErrorHandler's generic catch-all — wrapping would change
 *   nothing.
 * - Otherwise: mutateRound{ assertCanManageRound -> scope
 *   (untranslated) -> chargeLimiter -> [transition only: assertFrom] -> gate
 *   -> mutate -> [transition only: `round.status = spec.to`] } ->
 *   translateStorageError -> republish -> respond (200). The caller is
 *   resolved and the round read each exactly once: the record's leased read
 *   is the only read of the round in this request, its lease acquisition
 *   already threw for a missing blob, and the catch below maps the record's
 *   answer.
 */
async function runRoundWrite<Extra>(
  req: HttpRequest,
  ctx: InvocationContext,
  spec: TransitionWriteSpec | EditWriteSpec,
  hooks: RoundWriteHooks<Extra> | undefined
): Promise<HttpResponseInit> {
  const id = requireId(req);
  const caller = await requireCoordCaller(req);

  if (req.query.get("dryRun") === "true" && hooks?.preview) {
    const round = await readRoundTranslated(id);
    assertCanManageRound(caller, round);
    const c: RoundWriteContext = { req, ctx, caller, id, round };
    if (hooks.scope) await hooks.scope(c);
    await chargeLimiter(req, caller, spec);
    if (spec.kind === "transition") assertFrom(spec, round);
    if (hooks.gate) await hooks.gate(c);
    return { status: 200, jsonBody: await hooks.preview(c) };
  }

  let extra: Extra;
  let written: Round;

  try {
    const leased = await mutateRound(id, async (round) => {
      // Fine-grained scope, 403 — step 3 of rateLimit.ts:138-164.
      assertCanManageRound(caller, round);

      const c: RoundWriteContext = { req, ctx, caller, id, round };
      if (hooks?.scope) {
        try {
          await hooks.scope(c);
        } catch (err: unknown) {
          throw err instanceof HttpError ? err : new UntranslatedHookError(err);
        }
      }
      await chargeLimiter(req, caller, spec);
      // An edit has no from/to — its gate hook carries the lifecycle checks.
      if (spec.kind === "transition") assertFrom(spec, round);
      if (hooks?.gate) await hooks.gate(c);
      const produced = hooks?.mutate
        ? await hooks.mutate(c)
        : (undefined as Extra);
      if (spec.kind === "transition") round.status = spec.to;
      return produced;
    });
    written = leased.round;
    extra = leased.result;
  } catch (err: unknown) {
    translateStorageError(err);
  }

  return republishAndRespond({ req, ctx, caller, id, round: written }, hooks, extra);
}

/**
 * The `roundAndBrief` lease strategy (brief-complete): requireId ->
 * requireCoordCaller -> readRoundTranslated -> assertCanManageRound -> scope ->
 * chargeLimiter -> assertFrom -> gate -> [preview returns here] ->
 * mutateRoundWithBrief{ beforeBrief: assertCanManageRound again ->
 * assertFrom -> mutate({round, brief}) -> `round.status = spec.to` } (the
 * record reads the round, runs beforeBrief, reads the brief, then writes the
 * brief BEFORE the round) -> translateStorageError -> republish -> respond
 * (200).
 *
 * The unleased pre-read is what the preview and the real path share; the real
 * path then re-reads the round INSIDE the lease and re-runs
 * `assertCanManageRound` and `assertFrom` — check-then-act, since both the
 * status and the organising club (which decides who may manage the round)
 * may have moved between the pre-read and lease acquisition. `scope`, the
 * limiter and `gate` still run ONCE, in the preamble.
 *
 * R8 write order (replaces `completeBriefTransaction`, roundsMutate.ts): the
 * BRIEF is written BEFORE the round so a crashed second write never leaves a
 * BriefComplete round pointing at an unfrozen brief. Setting `round.status =
 * spec.to` AFTER `mutate` is safe because `SignToFlyResolution.demoteSuperseded`
 * (lib/signTofly/resolution.ts) likewise never reads `round.status` — it keys
 * purely on the brief version and slot fields.
 *
 * The `mutate` hook receives a context whose `brief` field is the FRESH leased
 * brief read (a different object from the handler's pre-read — state may have
 * moved under it), so the freeze/invalidation acts on what is actually
 * persisted.
 */
async function runRoundAndBriefWrite<Extra>(
  req: HttpRequest,
  ctx: InvocationContext,
  spec: TransitionWriteSpec,
  hooks: RoundWriteHooks<Extra> | undefined
): Promise<HttpResponseInit> {
  const id = requireId(req);
  const caller = await requireCoordCaller(req);

  // The shared unleased preamble: pre-read, fine scope, limiter, status gate,
  // then the write's own gate (brief-complete: the brief must already exist).
  // No try/catch here — readRoundTranslated self-contains its translation and
  // hook HttpErrors propagate straight to withErrorHandler.
  const preRound = await readRoundTranslated(id);
  assertCanManageRound(caller, preRound);
  const preContext: RoundWriteContext = { req, ctx, caller, id, round: preRound };
  if (hooks?.scope) await hooks.scope(preContext);
  await chargeLimiter(req, caller, spec);
  assertFrom(spec, preRound);
  if (hooks?.gate) await hooks.gate(preContext);

  if (req.query.get("dryRun") === "true" && hooks?.preview) {
    return { status: 200, jsonBody: await hooks.preview(preContext) };
  }

  let extra: Extra;
  let written: Round;

  try {
    const leased = await mutateRoundWithBrief(id, {
      beforeBrief: (round) => {
        assertCanManageRound(caller, round);
        assertFrom(spec, round);
      },
      mutate: async ({ round, brief }) => {
        const c: RoundWriteContext = { req, ctx, caller, id, round, brief };
        const produced = hooks?.mutate
          ? await hooks.mutate(c)
          : (undefined as Extra);
        round.status = spec.to;
        return produced;
      },
    });
    written = leased.round;
    extra = leased.result;
  } catch (err: unknown) {
    translateStorageError(err);
  }

  return republishAndRespond({ req, ctx, caller, id, round: written }, hooks, extra);
}

/**
 * The `roundAndBriefRollback` lease strategy (lock): requireId ->
 * requireCoordCaller -> readRoundTranslated -> assertCanManageRound -> scope ->
 * chargeLimiter -> assertFrom -> gate -> mutateRoundWithBriefOrRestore(
 * id, name, { beforeBrief: assertCanManageRound again -> assertFrom ->
 * mutate({round, brief}) -> `round.status = spec.to` }) — the record captures the brief's raw bytes
 * before the step, writes the BRIEF then the round, and if the round write
 * fails it restores the raw brief bytes under the brief lease (a failed
 * restore emits the cross-blob reconcile event with `operation` = the row
 * key) and rethrows -> non-HttpError -> `persistFailure` -> afterCommit ->
 * republish -> respond (200). No preview path.
 *
 * (a) The record operation deliberately does NOT translate, and this runner
 * does NOT use `translateStorageError` either. Every non-`HttpError` becomes
 * `spec.persistFailure`. That includes:
 *   - lease acquisition failures, such as a 404 for a round or brief that
 *     vanished, or exhausted 409/412 retries;
 *   - read failures, including `BlobShapeError`;
 *   - write failures;
 *   - a failed rollback.
 *
 * `HttpError`s thrown by hooks pass through unchanged.
 *
 * (b) The record's lease primitive may re-run the step when a storage 409/412
 * escapes it. That is why the committed context is built from the step's
 * return value, and why `mutate` must be re-entrant: it only reads what
 * `gate` stashed. In-lease `HttpError`s carry `status`, not the numeric
 * status-code field storage errors carry (http.ts:19-32), so they are never
 * retried.
 *
 * (c) The brief-then-round order, the byte-exact rollback and the reconcile
 * event were moved from `lockRound` (roundsMutate.ts). A failed brief write
 * must leave the round BriefComplete, so the round write never runs unless the
 * brief write succeeded; a failed round write restores the brief's original
 * bytes so the two blobs never diverge. `operation` is the row's key.
 *
 * (d) The pre-read exists so that the `gate` hook's pilot-Snapshot fan-out runs
 * outside the lease.
 */
async function runRoundAndBriefRollbackWrite<Extra>(
  req: HttpRequest,
  ctx: InvocationContext,
  name: RoundWriteName,
  spec: RollbackTransitionWriteSpec,
  hooks: RoundWriteHooks<Extra> | undefined
): Promise<HttpResponseInit> {
  const id = requireId(req);
  const caller = await requireCoordCaller(req);

  const preRound = await readRoundTranslated(id);
  assertCanManageRound(caller, preRound);
  const preContext: RoundWriteContext = { req, ctx, caller, id, round: preRound };
  if (hooks?.scope) await hooks.scope(preContext);
  await chargeLimiter(req, caller, spec);
  assertFrom(spec, preRound);
  if (hooks?.gate) await hooks.gate(preContext);

  let extra: Extra;
  let written: Round;

  try {
    const leased = await mutateRoundWithBriefOrRestore(id, name, {
      beforeBrief: (round) => {
        assertCanManageRound(caller, round);
        assertFrom(spec, round);
      },
      mutate: async ({ round, brief }) => {
        const c: RoundWriteContext = { req, ctx, caller, id, round, brief };
        const produced = hooks?.mutate ? await hooks.mutate(c) : (undefined as Extra);
        round.status = spec.to;
        return produced;
      },
    });
    written = leased.round;
    extra = leased.result;
  } catch (err: unknown) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(500, spec.persistFailure.code, spec.persistFailure.detail);
  }

  return republishAndRespond({ req, ctx, caller, id, round: written }, hooks, extra);
}

/**
 * The `roundRenewing` lease strategy (complete): requireId ->
 * requireCoordCaller -> readRoundTranslated -> assertCanManageRound -> scope ->
 * chargeLimiter -> assertFrom -> mutateRoundRenewing{ assertCanManageRound
 * again -> assertFrom -> gate -> mutate -> `round.status = spec.to` } ->
 * translateStorageError ->
 * afterCommit -> republish -> afterResponse (started, never awaited) ->
 * respond (200). No preview path: `?dryRun=true` is ignored.
 *
 * (a) ONE renewing round lease (the record's renewing operation), because
 * `mutate` reads the config and scores the round while holding it.
 * Acquisition does not retry, exactly as the
 * pre-#276 handler: a lost race is a 500 INTERNAL. Ordinary rejections
 * (403/429 and the 409 status gate) resolve on the unleased pre-read and never
 * take the lease; the race-only scope/status re-checks in (c) run under the
 * lease and can answer 403/409 there.
 * (b) `gate` runs ONLY inside the lease, on the leased read and before
 * `mutate`: complete's accounted-for gate must judge the round it commits and
 * must fire before the config is read.
 * (c) The leased re-read, the repeat `assertCanManageRound` and the second
 * `assertFrom` are check-then-act: the status and the organising club may
 * move between the pre-read and lease acquisition, and `mutate` must score
 * the LEASED read so a racing edit is never stale-overwritten.
 * Storage failures translate exactly as the pre-#276 handler's catch did:
 * HttpError passthrough, a vanished blob is 404, anything else 500 INTERNAL.
 */
async function runRoundRenewingWrite<Extra>(
  req: HttpRequest,
  ctx: InvocationContext,
  spec: TransitionWriteSpec,
  hooks: RoundWriteHooks<Extra> | undefined
): Promise<HttpResponseInit> {
  const id = requireId(req);
  const caller = await requireCoordCaller(req);

  const preRound = await readRoundTranslated(id);
  assertCanManageRound(caller, preRound);
  const preContext: RoundWriteContext = { req, ctx, caller, id, round: preRound };
  if (hooks?.scope) await hooks.scope(preContext);
  await chargeLimiter(req, caller, spec);
  assertFrom(spec, preRound);

  let extra: Extra;
  let written: Round;

  try {
    const leased = await mutateRoundRenewing(id, async (round) => {
      assertCanManageRound(caller, round);
      assertFrom(spec, round);
      const c: RoundWriteContext = { req, ctx, caller, id, round };
      if (hooks?.gate) await hooks.gate(c);
      const produced = hooks?.mutate ? await hooks.mutate(c) : (undefined as Extra);
      round.status = spec.to;
      return produced;
    });
    written = leased.round;
    extra = leased.result;
  } catch (err: unknown) {
    translateStorageError(err);
  }

  return republishAndRespond({ req, ctx, caller, id, round: written }, hooks, extra);
}

/**
 * The `pureTrackEchoes` lease strategy (unlock): requireId ->
 * requireCoordCaller -> readRoundTranslated -> assertCanManageRound -> scope ->
 * chargeLimiter -> mutateRoundWithPureTrackEchoes(id, step{
 * [L] assertCanManageRound again -> assertFrom -> gate ->
 * mutate({round, brief}) -> `round.status = spec.to` }) -> republish ->
 * respond (200).
 *
 * Unlike the other strategies this one's record operation DELEGATES the whole
 * lease/read/clone/write/rollback lifecycle to the PureTrack-echoes primitive
 * (lib/puretrackStatus.ts), which owns its own dual lease, lazy
 * placeholder-brief creation, structuredClone, brief-then-round persist and
 * same-blob rollback. Two deliberate differences from `roundAndBrief`:
 *
 * - The call sits OUTSIDE translateStorageError: a plain (non-HttpError)
 *   failure from the record operation — e.g. an injected write failure — must
 *   reach withErrorHandler's generic catch-all UNCHANGED (the
 *   lowercase "Internal server error" body), exactly as the hand-rolled
 *   handler behaved (roundsMutate.ts, pre-#277).
 * - There is NO pre-lease status check: the ONLY `assertFrom` runs inside the
 *   step, on the leased clone. The unleased pre-read runs
 *   `assertCanManageRound` before the limiter (so a wrong-club caller gets
 *   403 before 429) — it deliberately never gates status, so a status change
 *   between pre-read and lease is caught by the in-lease check, and the
 *   PureTrack-echoes primitive never gets to placeholder-create a brief for
 *   a round that does not exist (the pre-read 404s first). The in-lease step
 *   repeats `assertCanManageRound` first, on the leased clone, before
 *   `assertFrom`/`gate`.
 */
async function runPureTrackEchoesWrite<Extra>(
  req: HttpRequest,
  ctx: InvocationContext,
  spec: TransitionWriteSpec,
  hooks: RoundWriteHooks<Extra> | undefined
): Promise<HttpResponseInit> {
  const id = requireId(req);
  const caller = await requireCoordCaller(req);

  // The shared unleased preamble: pre-read (scope input ONLY — never a status
  // gate), fine scope, limiter. No try/catch — readRoundTranslated
  // self-contains its translation and hook HttpErrors propagate straight to
  // withErrorHandler.
  const preRound = await readRoundTranslated(id);
  assertCanManageRound(caller, preRound);
  const preContext: RoundWriteContext = { req, ctx, caller, id, round: preRound };
  if (hooks?.scope) await hooks.scope(preContext);
  await chargeLimiter(req, caller, spec);

  const committed = await mutateRoundWithPureTrackEchoes(id, async ({ round, brief }) => {
    assertCanManageRound(caller, round);
    assertFrom(spec, round);
    const c: RoundWriteContext = { req, ctx, caller, id, round, brief };
    if (hooks?.gate) await hooks.gate(c);
    const produced = hooks?.mutate
      ? await hooks.mutate(c)
      : (undefined as Extra);
    round.status = spec.to;
    return produced;
  });

  return republishAndRespond({ req, ctx, caller, id, round: committed.round }, hooks, committed.result);
}

/**
 * The `create` write: requireCoordCaller -> scope -> chargeLimiter -> mutate
 * (which builds AND persists the new round, returning it) -> republish ->
 * after -> respond (201). No id guard, no lease and no storage-error
 * translation: there is no pre-existing round to lease or 404 on, and the
 * hook's own throws (HttpError for the expected failures, anything else
 * falling through to the generic 500) are already the correct response.
 */
async function runCreateWrite(
  req: HttpRequest,
  ctx: InvocationContext,
  spec: CreateWriteSpec,
  hooks: CreateHooks
): Promise<HttpResponseInit> {
  const caller = await requireCoordCaller(req);
  const c: CreateContext = { req, ctx, caller };
  await hooks.scope(c);
  await chargeLimiter(req, caller, spec);
  const round = await hooks.mutate(c);
  await republish(round);
  if (hooks.after) await hooks.after(round, c);
  return { status: 201, jsonBody: round };
}

/**
 * Run one table-driven round write end to end: auth, scope, rate limit,
 * status gate, leased write, and the public-index republish. Returns the
 * 200 response; every rejection is a thrown `HttpError`.
 *
 * Response codes, in the order they can fire: 400 (no id) → 401 → 403 (coarse
 * role) → 404 (no such round) → 403 (wrong club) → 429 → 409 (wrong status).
 *
 * The `"create"` overload takes the required `CreateHooks` and returns 201;
 * the general overload covers the rest of `RoundWriteName`. Overload
 * resolution on the `name` literal picks the right hook type at call sites.
 */
export function applyRoundWrite(
  req: HttpRequest,
  ctx: InvocationContext,
  name: "create",
  hooks: CreateHooks
): Promise<HttpResponseInit>;
export function applyRoundWrite<Extra = undefined>(
  req: HttpRequest,
  ctx: InvocationContext,
  name: Exclude<RoundWriteName, "create">,
  hooks?: RoundWriteHooks<Extra>
): Promise<HttpResponseInit>;
export function applyRoundWrite<Extra = undefined>(
  req: HttpRequest,
  ctx: InvocationContext,
  name: RoundWriteName,
  hooks?: RoundWriteHooks<Extra> | CreateHooks
): Promise<HttpResponseInit> {
  const spec = ROUND_WRITES[name];
  if (spec.kind === "create") {
    return runCreateWrite(req, ctx, spec, hooks as CreateHooks);
  }
  if (spec.kind === "transition" && spec.lease === "roundAndBrief") {
    return runRoundAndBriefWrite(
      req,
      ctx,
      spec,
      hooks as RoundWriteHooks<Extra> | undefined
    );
  }
  if (spec.kind === "transition" && spec.lease === "roundAndBriefRollback") {
    return runRoundAndBriefRollbackWrite(req, ctx, name, spec, hooks as RoundWriteHooks<Extra> | undefined);
  }
  if (spec.kind === "transition" && spec.lease === "roundRenewing") {
    return runRoundRenewingWrite(req, ctx, spec, hooks as RoundWriteHooks<Extra> | undefined);
  }
  if (spec.kind === "transition" && spec.lease === "pureTrackEchoes") {
    return runPureTrackEchoesWrite(
      req,
      ctx,
      spec,
      hooks as RoundWriteHooks<Extra> | undefined
    );
  }
  return runRoundWrite(
    req,
    ctx,
    spec,
    hooks as RoundWriteHooks<Extra> | undefined
  );
}

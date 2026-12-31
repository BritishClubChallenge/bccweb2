# apps/api/src/functions — HTTP handler modules

Entry modules self-register `app.http(...)` or `app.storageQueue(...)` handlers at the
**bottom** and are dead until imported in [`../index.ts`](../index.ts). Helper modules
(for example `roundUnregistration.ts`) are imported by an entry module instead.
See [`apps/api/AGENTS.md`](../../AGENTS.md) for the module list, auth, env, and testing
gotchas, and root [AGENTS.md](../../../../AGENTS.md) for the overall architecture.

## Handler shape (copy `teamsCaptain.ts` / `me.ts`)

1. `getCallerIdentity(req)` first → `unauthorizedResponse()` / `forbiddenResponse()` on fail.
2. `mutationRateLimit(...)` before any write.
3. Parse body: typed cast OR zod `safeParse`. Validate route params/required fields early.
4. Read/write blobs via **schema helpers** (`readJson`/`writeJson`/`writePrivateJson`),
   except non-JSON artifacts, documented operational/control JSON, or a justified
   lease/index operation whose call site explains the exception.
5. Return `{ status, jsonBody }`. Wrap the handler in `withErrorHandler(...)`.

- Queue-trigger test handlers are captured via `getRegisteredQueueHandler(name)` in
  [`../__tests__/helpers/setup.ts`](../__tests__/helpers/setup.ts).

## Errors

- Throw `HttpError(status, code, detail?)` for expected failures → normalized to
  `{ error, code, requestId, detail? }` by `withErrorHandler` ([../lib/http.ts](../lib/http.ts)).
- `BlobShapeError` → `500 { error:"DATA_SHAPE_INVALID", path, schema }` (no field values).
- The body may carry typed extension fields (e.g. the lock/complete gate `slots`) passed via
  `HttpError.extensions`; the reserved `error`/`code`/`requestId`/`detail` keys cannot be overridden.
- Local validation may still `return` an explicit `409/400` jsonBody (see `rescoreRound.ts`).
  `withErrorHandler` keeps only its `code` and `detail` and replaces `error` with the status
  text, so put the human-readable message in `detail` (or throw `HttpError`).

## Mutations + leases

- Private read-modify-write → `withPrivateLease(...)`; long work → `withPrivateLeaseRenewing(...)`.
- Public blob RMW → `withLease(...)`. Keep PDF/email/PureTrack work **outside** the lease.
- Round finalize MUST `updateRoundsIndex(...)`. All ten round writes are routed through
  `applyRoundWrite` and get this from the executor, which republishes once for all of them;
  they must NOT call it themselves (a second call site breaks the single-occurrence
  contract test). Complete's best-effort `recomputeSeason(year)` is its `afterResponse`
  hook, started after the republish and never awaited.
- `seasonClubs.ts` uses a `.lock` sentinel + renewing lease for multi-blob mutations.

## File map (non-obvious)

| File | Why it's big / special |
|------|------------------------|
| `roundsMutate.ts` (1011) | 10 endpoints: create/update/confirm/brief-complete/reopen/lock/unlock/cancel/uncancel/complete + PureTrack/PDF/email/scoring helpers; all ten are rows in `ROUND_WRITES` ([`../lib/roundTransitions.ts`](../lib/roundTransitions.ts)) and the handlers here are one-liners over `applyRoundWrite` plus their hooks (lock's snapshot, gate and enqueue helpers and complete's accounted-for gate sit beside them); the brief's freeze/version/hash/publication rules live in [`../lib/roundBrief.ts`](../lib/roundBrief.ts), which this module (and `brief.ts`) calls; the eight transition route registrations derive their path segment from `@bccweb/types` `ROUND_WORKFLOW` |
| `puretrackGroups.ts` | queue-trigger consumer for `round-puretrack-group` (+ `-poison`); replaces-then-creates a round's PureTrack groups under a global mutation guard, commits via `commitPureTrackReady` |
| `igcValidationWorker.ts` | queue-trigger consumer for `igc-validation`; guards/paces FAI calls, durably replays results, and applies validation under the round lease |
| `teams.ts` | team + pilot slot management; `addPilot` hard-blocks wrong/absent season club (`422 TEAM_CLUB_MISMATCH` / `422 NO_CLUB_FOR_SEASON`) — no Admin override; see `docs/runbooks/round-club-pilot-decision.md` |
| `authFunctions.ts` (~629) | register/verify/resend/login/refresh/forgot/reset + "silent OK" anti-enumeration responses |
| `admin.ts` | config/user admin; `getConfig → ensureConfig`, `updateConfig → mutateConfig` (`../lib/configRecord.ts`); `adminCreatePilotForUser` leases its user + two index records through `runTransaction` ([`../lib/recordTransaction.ts`](../lib/recordTransaction.ts)) with `leaseConflict: "http"`; lease conflicts use the shared `translateLeaseConflict` |
| `brief.ts` | brief edits (Proposed/Confirmed only); does NOT touch sign-to-fly (brief-complete invalidates stale signatures); regenerates PDF outside lease |
| `meProfile.ts` | self-service create/link (pilot ↔ user index) |

## New file checklist

- [ ] Entry module: import it in [`../index.ts`](../index.ts) and register at the bottom.
- [ ] Helper module: import it from its owning entry module; do not self-register.
- [ ] Use `withErrorHandler` + shared response shape — do NOT invent a new error format.

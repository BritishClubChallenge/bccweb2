# apps/api/src/lib — API helpers

Usage contracts for the shared helpers. [`apps/api/AGENTS.md`](../../AGENTS.md) lists
these by name and owns the module map/auth/env; this file is the **cheat sheet** so you
don't re-read the source.

## queue.ts — producers + job schemas

- `enqueueBriefPdf`/`enqueueSignToFlyReflect`/`enqueuePureTrackGroupJob` and
  `igcValidationJob.ts`'s `enqueueIgcValidation` obtain named runtime-account clients
  through `storageClients.ts`. Local/Azurite mode uses `AzureWebJobsStorage` (the only
  setting with a `QueueEndpoint` locally); identity mode uses
  `RUNTIME_STORAGE_ACCOUNT_NAME` plus `STORAGE_UMI_CLIENT_ID`. The Functions host's queue
  triggers separately resolve `AzureWebJobsStorage__accountName`, `__credential`, and
  `__clientId`. **Never** switch a producer to `BLOB_CONNECTION_STRING` — that's blob-only
  and would silently break queueing.
- `BriefPdfJobSchema`, `SignToFlyReflectJobSchema`, `PureTrackGroupJobSchema` are
  `z.object({...}).strict()` — any extra key is rejected at serialisation time so PII can
  never enter a queue message. `RescoreJobMessageSchema` (same pattern) lives in
  `rescoreJob.ts`; `IgcValidationJobSchema` lives in
  `packages/schemas/src/igcValidationJob.ts`.
- `igcValidationJob.ts` also owns create-only durable validation-attempt results and the
  global leased guard that serializes and paces FAI calls.
- Full flow-by-flow detail (brief PDF / sign reflect / rescore / PureTrack / IGC
  validation, CAS/attempt semantics, poison behavior) is in
  [docs/architecture/storage-and-queues.md](../../../../docs/architecture/storage-and-queues.md).

## blob.ts — clients + leases

- **Adapter seam**: `blobStore.ts` is the deep storage port (`BlobStoreAdapter` →
  `BlobContainerHandle` → `BlobClientHandle`/`BlobLeaseClientHandle`, plus the
  Azure-compatible `BlobStoreError` shape 404/409/412). `blobStoreAzure.ts` wraps the real
  SDK clients (returned unchanged so existing SDK prototype-spy tests still observe the
  same calls); `blobStoreMemory.ts` implements the same contract in memory (bytes,
  conditions/ETags, leases with lazy expiry, metadata lowercasing, list order, append,
  copy). `blob.ts` selects the active adapter via `BLOB_STORAGE_ADAPTER`
  (`azure` default; `memory` test-only and allowed only when `NODE_ENV=test`), owns all
  container-name resolution/path guarding/lease retry rules, and exposes
  `getContainerClient("public"|"private")` as the only raw-container entry.
  `blobAdapterBoundary.test.ts` pins SDK runtime imports to `blobStoreAzure.ts` +
  `storageClients.ts` and the exact eight raw-container seams.
- `storageClients.ts` is the only application SDK-construction/authentication seam:
  `BLOB_CONNECTION_STRING` preserves local/Azurite behavior; deployed Azure uses the data-account
  pair `BLOB_STORAGE_ACCOUNT_NAME` + `STORAGE_UMI_CLIENT_ID` selects the Function UMI.
  This workload identity is distinct from the staging OIDC operator identity used by
  scripts and deployment automation. In memory mode `getRuntimeQueueClient` returns the
  test-only producer-only sink from `queueStoreMemory.ts` (records base64 sends,
  `createIfNotExists` no-op, throws on consumer operations).
- `getBlobClient/getBlockBlobClient(path)` (public), `getPrivateBlobClient/...` (private).
  All four accessors call `assertSafeBlobPath(path)` first — the single choke point for
  every USER-INPUT-DERIVED path. Rules: non-empty path; every `/`-segment matches
  `^[A-Za-z0-9._-]+$`; rejected outright: backslash, control chars (U+0000–U+001F,
  U+007F), empty/`.`/`..` segments. Throws `HttpError` `400 INVALID_BLOB_PATH`.
  The rule set lives in the leaf `blobPath.ts` (`assertSafeBlobSegment` /
  `assertSafeBlobPath`, importing only `http.ts`), and `blob.ts` re-exports
  `assertSafeBlobPath` so the accessors and existing importers are unchanged.
  `roundPaths.ts`'s builders (`roundPath`, `briefPath`, `briefPdfPath`,
  `briefImagePath` — id and file each validated — and `briefImagePrefix`) validate
  every segment with the same predicate when they build the path, so an unsafe id is
  rejected at build time with the same `400 INVALID_BLOB_PATH`. Every
  `round-briefs/` literal in the API is built in that leaf.
  The eight documented raw-container seams — `functions/puretrack.ts`,
  `functions/puretrackGroups.ts`,
  `clubs.ts`, `seasonClubs.ts`, `signTofly/wording.ts`, `signTofly/ledger.ts` (prefix
  listing), `auditLog.ts`, `admin.ts` (auth token GC) — intentionally bypass it because none
  interpolates user input into a path. None of them may acquire a round path: the round
  family is reached only through the `roundPaths.ts` leaf, which validates each id when
  it builds the path.
- `readBlob(client)` raw JSON parse (missing → Azure 404). `writeBlob(path,data,leaseId?,{ifNoneMatch?})`.
- `writePrivateBlob(path,data,leaseId?,{ifNoneMatch?})` — `ifNoneMatch:"*"` = create-only.
- `ensureJsonIndexBlob` / `ensurePrivateJsonIndexBlob(path,seed)` — create-only seed (409/412 = no-op).
- `withLease` / `withPrivateLease(path, fn)` — 30s lease, passes `leaseId`, best-effort release.
- `withLeaseConflictRetry(fn)` is the one 409/412 retry rule (40 attempts, full-jitter
  capped exponential backoff, original error identity on exhaustion).
  `...LeaseRetry(...)` wraps `withLease`/`withPrivateLease` in it; a multi-record
  transaction wraps its WHOLE attempt in it once instead of nesting per record.
  `...LeaseRenewing(...)` for long work → throws `LeaseRenewalFailedError` if renew fails.
- `resetBlobSingletons()` / `resetQueueSingletons()` — **test-only**; clear their local
  caches (including the adapter singleton, so memory mode yields a fresh empty store)
  and the shared `storageClients.ts` caches/queue sink so environment is re-read.
- Gotcha: release failure is telemetry-only; the fn's result/error wins.
- `withRoundAndBriefLease` moved to `recordTransaction.ts` (#288); `blob.ts` no longer
  imports `roundPaths.js` and owns only the client, read/write, ensure-index and lease
  primitives.

## recordTransaction.ts — the multi-record transaction primitive (issue #288)

- `runTransaction(records, body, opts?)` is the single owner of the cross-record rules
  previously copy-pasted across the round lock/unlock and the admin create-pilot endpoint.
  A record is `{ path, container: "private"|"public", lease?: "retry"|"plain", ensure?,
  compensable? }`. The module imports only `blob.ts`, `http.ts`, `telemetry.ts` and the
  `roundPaths.ts` leaf — no `blobJson`, no schema, no round record or handler knowledge, and
  no module-level mutable state.
- **Order**: a copy of the record set is sorted by `(familyRank, containerRank, path)`: the
  round family (anchored `/^rounds\//`, rank 10) before the brief family
  (`/^round-briefs\//`, rank 20) before everything else (rank 100), then private before
  public, then path. The pinned round→brief order is preserved and any mixed set is
  deadlock-free; the rank regexes carry no quoted path-prefix literal, so
  `roundStoreMigrationGuard` rows (a) and (c) stay `[]`.
- **Validation before side effects**: duplicate paths, unsafe paths (`assertSafeBlobPath`
  from `blob.ts` → `400 INVALID_BLOB_PATH`) and a `compensable` record without
  `opts.reconcile` all throw before any `ensure` or lease.
- **Ensure**: every declared `ensure` runs once, in sorted record order, BEFORE any lease
  and before the retry loop (create-before-lease inside the primitive; schema-aware seeds
  stay at the call site). `withRoundAndBriefLease` takes `ensureBrief` for the brief record,
  `mutatePureTrackEchoes` passes `ensureBriefPlaceholder`, and the admin create-pilot
  endpoint seeds its two index records through it.
- **Leases and retry budget**: leases are acquired in sorted order through the plain
  `withPrivateLease`/`withLease` primitives (full path, no options), held for `body`, and
  released in reverse order by their own `finally`s. When every record is retry-leased (the
  default) the WHOLE acquisition+body attempt runs inside one `withLeaseConflictRetry`
  call, so retries never multiply per record and a retry starts with fresh compensation
  state; a `lease: "plain"` on ANY record means a single acquisition attempt with no retry
  wrapper. `tx.leaseId(path)` and `tx.write(path, fn)` reject a path outside the transaction
  with an `Error`; `tx.write` runs `fn(leaseId)` under the held lease and returns its value.
- **Compensation**: `tx.write` snapshots a `compensable` record's raw bytes lazily before its
  first write attempt (the record's container block client), sharing one in-flight snapshot
  promise per path (a rejected download is evicted so a later attempt can retry) and
  registering each path as written at most once after its first successful write. A
  throwing first write marks nothing written. Every `tx.write` started in the attempt
  (including floating, unawaited ones) is tracked and settled before compensation or a
  successful return; a rejected floating write becomes the transaction error when the body
  otherwise succeeded. On a later failure every written compensable record is restored in
  reverse write order under its still-held lease (`upload(bytes, bytes.length,
  { blobHTTPHeaders: { blobContentType: "application/json" }, conditions: { leaseId } })`).
  A failed restore emits the caller-named event (`reconcile.event`) with
  `{ ...reconcile.properties, roundWriteError, rollbackError }` (error names) and the
  original body error always propagates. This module is the only API site that calls
  `downloadToBuffer` for rollback and the only one that `trackEvent`s
  `puretrack.crossBlobReconcileRequired`.
- **Translation**: `translateLeaseConflict(err)` (409 → `HttpError(503, "LEASE_HELD",
  "Resource locked; retry shortly")`, 412 → `HttpError(503, "LEASE_LOST", "Resource lease
  lost; retry shortly")`, else rethrow; an `HttpError(409)` carries no `statusCode` so it
  passes through) is the only lease-contention translator. `runTransaction` applies it only
  when the caller opts in with `leaseConflict: "http"` (the admin endpoint); the round pair
  does not opt in and keeps raw error propagation.
- **`withRoundAndBriefLease(roundId, fn, opts?)`** moved here from `blob.ts` and is a thin
  wrapper over `runTransaction` for two private retry-leased records built from
  `roundPath`/`briefPath`. Its two-argument contract is unchanged; `fn` also receives `tx`,
  and `opts` accepts `{ ensureBrief?, compensableBrief?, reconcile? }`. Only
  `mutateRoundWithBriefOrRestore` and `mutatePureTrackEchoes` pass
  `compensableBrief`/`reconcile`; `mutateRoundWithBrief` passes neither. Route every brief
  edit / brief-complete / signature cross-blob RMW through it.
- Contract test: `src/lib/__tests__/recordTransaction.test.ts`; the adapter-independent
  parity cases (ensure-before-lease, held/released leases, byte-exact compensable restore,
  HTTP conflict translation) run on both adapters via
  `src/lib/__tests__/blobStore.contract.ts`.
- **#361 item 6 design note**: the adapter seam sits BELOW the record. `TransactionRecord`
  stays `{ path, container, lease?, ensure?, compensable? }` and `TransactionContext`
  stays `leaseId(path)`/`write(path, fn)`; snapshot/restore/lease calls resolve through
  the active adapter with no signature change.

## configRecord.ts — the config record

- The single production reader/writer of `config.json` (#273) and the only module
  whose source names the blob. Exports exactly `readConfig()`, `ensureConfig()`,
  `mutateConfig(update)`; admin keeps `translateLeaseConflict`.
- **One fallback rule**: an absent config blob means `ConfigSchema.parse({})`; every
  non-404 error propagates unchanged. "Malformed" means anything `readJson` rejects
  beyond the 404 absence check — a schema-invalid shape (`BlobShapeError`), invalid
  JSON, or a storage read failure. `ConfigSchema`'s lenient per-field `healed`/defaults
  behaviour for recoverable records is unchanged.

  | op | lease | missing config | non-404 error |
  | --- | --- | --- | --- |
  | `readConfig` | none | `ConfigSchema.parse({})` (no write) | propagated unchanged |
  | `ensureConfig` | none + create-only seed | persist defaults (`ifNoneMatch: "*"`), return defaults | propagated unchanged |
  | `mutateConfig` | `withPrivateLease` (one seed-and-retry) | seed defaults, retry the lease once | propagated unchanged |

- `readConfigOrNull` is the only read-side 404 branch; `mutateConfig`'s 404 catch is
  deliberately broad (any 404 inside the leased mutation seeds and retries once) to
  match the old admin storage-404 catch. Ownership guard rows live in
  `configRecord.test.ts` (`config record ownership guard`: only `lib/configRecord.ts`
  names `config.json`, no other module defines a `loadConfig`/`readConfig`/
  `readRegistrationConfig` loader).

## blobJson.ts — schema-validated JSON (the real read/write helpers live HERE, not blob.ts)

- `readJson(client: BlobClientHandle, schema, path)` — validates vs zod, throws `BlobShapeError`, emits
  `blob.healed` when raw JSON healed on read.
- `writeJson` / `writePrivateJson(path,schema,data,leaseId?,opts?)` — validate-first;
  `observe` logs bad shapes, `enforce` strips/rejects before delegating to `writeBlob`.
- Prefer these helpers for schema-backed domain JSON. Raw operational/control records and
  deliberate lease/index operations must document their exception at the call site.

## http.ts

- `HttpError(status,code,detail?,headers?,extensions?)`, `BlobShapeError(path,schemaName,issues)`.
- `httpStatus(err)` / `isNotFound(err)` — the one seam between `HttpError.status` and a raw
  storage `RestError.statusCode`: `httpStatus` resolves whichever numeric status a thrown
  value carries (or `undefined`). Call sites adopt `isNotFound(err)` rather than duck-typing
  `.statusCode`, because a missing round thrown by the round record is an `HttpError`
  (`.status`); `HttpError` deliberately has no `.statusCode` alias. The record's own
  `translateMissingRound` keeps its raw `.statusCode` duck-type: it translates the ROUND
  blob's storage 404 only, and a 404-status `HttpError` thrown from a step must pass
  through unchanged.
- `withErrorHandler(handler)` — `HttpError`→`{error,code,requestId,detail?,\...extensions}`,
  `BlobShapeError`→`500 DATA_SHAPE_INVALID`, else generic 500. Any returned `status>=400` is normalized too.
- `extensions` keys are spread into the thrown-error body only after the reserved keys
  `error`/`code`/`requestId`/`detail` are dropped (type-level `never` + a runtime filter), so a
  caller can never spoof the standard fields. Carry extensions only on a thrown `HttpError`,
  never on a returned `status>=400` body; type the shape per code in `@bccweb/types` (e.g. the
  round-gate `slots`).

## auth.ts / authHelpers.ts

- `getCallerIdentity(req)` — validates access JWT, resolves/creates user → `CallerIdentity | null`
  (bad/missing token = `null`; caller chooses 401 vs 403).
- `unauthorizedResponse()` (401), `forbiddenResponse()` (403).
- `signAccessToken` (1h), `signRefreshToken` (30d), `verifyRefreshToken`.
- `hashPassword`/`verifyPassword` (bcrypt; `TEST_BCRYPT_COST` honored only in test env).
- `generateShortLivedToken` / `consumeShortLivedToken` — one-shot via ETag CAS →
  `TokenNotFound/Expired/AlreadyConsumed` errors. `lookupUserByEmail`.
- `getAppUrl()` supplies the public origin for verification/reset email links with precedence
  `APP_URL` → `WEBSITE_HOSTNAME` (prefixed with `https://`) →
  `http://localhost:5173`; local development therefore does not require `APP_URL`.

## recompute.ts

- `updateRoundsIndex(round)` — upsert `rounds.json` summary (leased RMW).
- `recomputeSeason(year)` — dedupes concurrent recomputes; rebuilds `seasons/{year}.json`,
  `results/{year}.json`, `rounds.json`. Uses `.lock` + `.recompute.lock`; may leave `.tmp` for forensics.
  Reads config through `readConfig`, so a malformed/unreadable config rejects the pass
  (no default-scored publish) and the existing callers handle it like any other
  recompute failure.

## telemetry.ts / telemetryRedactor.ts

- `setup()`: one-time App Insights init, **call early** (processors attach only here via `setAzureMonitorOptions`), no-op without env. `getTelemetryClient()`, `resetForTests()`.
- `PII_FIELDS` (must match `scripts/lib/pii.mjs`), `redactObject(obj,fields?)`.
- `PiiRedactingSpanProcessor`: drops successful `Functions.health` spans (retains failed ones) and redacts PII from request/dependency span attributes (PII_FIELDS + `OTEL_PII_SPAN_ATTRS`).
- `PiiRedactingLogRecordProcessor`: redacts PII from trackEvent/trackTrace log record attributes.

## roundAuth.ts — who may act on THIS round (BOLA / IDOR)

- `isCoord(roles)` — coarse "is a RoundsCoord or Admin at all" gate; step 2 of the
  `rateLimit.ts:138-164` ordering contract, so it runs BEFORE the round is read and
  therefore CANNOT scope a coord to a club. Always pair it with an assert below.
- `canManageRound(caller, round)` / `assertCanManageRound(...)` — MUTATE the round: an
  Admin, or a RoundsCoord whose `clubId` matches `round.organisingClub.id`. The assert
  throws `403 FORBIDDEN`. The round-write executor (`roundTransitions.ts`) runs it on the
  LEASED read of every strategy: inside `runRoundWrite`'s single lease, and on the leased
  round of the four pre-read strategies (`roundAndBrief`, `roundAndBriefRollback`,
  `roundRenewing`, `pureTrackEchoes`) BEFORE `assertFrom`/`gate`/`mutate`. So an organiser
  change between an unleased pre-read and lease acquisition cannot let a stale-scoped
  coordinator transition the round (#300).
- `canRegisterClubForRound(caller, round, clubId)` / `assertCanRegisterForClub(...)` —
  enter teams/pilots for ONE club: a manager, or any RoundsCoord acting on their OWN club
  (so a visiting club's coord can enter their own teams without controlling the round).
- `canAccountForSlot(caller, round, team, slot)` / `assertCanAccountForSlot(...)` — mark a
  slot accounted-for: a manager (any slot), the team captain (any slot in their team), or
  the pilot themselves (their own slot only).
- `isRoundParticipant(caller, round)` — the caller's `pilotId` occupies a `Filled` slot.
- `canViewRoundDetail(caller, round)` — READ private round detail (incl. brief): manager
  OR participant.
- `redactRoundSnapshots(round)` — copy of the round with every pilot snapshot reduced to
  `wingClass` + `pilotRating`; strips the lock-time medical/emergency/contact PII for
  callers who may read the round but must not see it.

## roundGates.ts — round-lifecycle 409 helpers

- `findUnaccountedSlots(round)` — the `RoundGateSlot[]` of Filled slots with
  `accountedFor !== true` (with `teamId`, in team-then-slot order); backs
  `completeRound`'s `409 PILOTS_NOT_ACCOUNTED_FOR` gate. Counts null-`pilotId` and
  `noScore` slots (a physical-presence check, unlike `SignToFlyResolution.unsignedSlots`).
- `roundGateError(code, slots)` — builds the `409` for a shared gate code: count-only
  `detail` plus `slots: RoundGateSlot[]` in `extensions`. Shared by both gate throws so the
  bodies read identically; `code` (`ROUND_GATE_CODES`) and the slot type come from
  `@bccweb/types`, where the web reads the same values. The round view's `RoundGateState` /
  `RoundView` contract lives in the same package and is produced by `roundGateState.ts`.
  `SignToFlyResolution.unsignedSlots` lives in `signTofly/resolution.ts` (it needs the brief +
  ledger); only the round-only scan and the error builder live here.

## roundGateState.ts — the round view's gate state

- `computeRoundGateState(round)` — the manager-only `gateState` on `GET /api/rounds/{id}`
  (`RoundGateState` from `@bccweb/types`): `{ lock, complete }`, each a
  `RoundGateFailure | null`. Derived from the SAME predicates the handlers enforce — `lock`
  from `readRoundSignatureLedger(round.id).resolveAgainst(brief).unsignedSlots(round)`
  (never `slot.signToFly`, which is materialized asynchronously) and `complete` from
  `findUnaccountedSlots(round)`. Each entry is computed only when
  `availableRoundActions(round.status)` offers that action, and is `null` when the gate would
  pass or the action is not offered. A brief/ledger read failure degrades that entry to
  `null` with one `console.error`; the view still answers 200. `rounds.ts` exposes it to
  `canManageRound` callers only, so the view and the handlers share one predicate; the
  handlers stay authoritative — a stale view still gets the structured 409 on click.
  The brief read + intact check come from `lib/roundBrief.ts` (`readBriefOrNull`,
  `isFrozenBriefIntact`), so the tampered-brief behaviour cannot drift from
  `assertFrozenBriefIntact`.

## roundBrief.ts — the round brief module

- The single owner of the round brief's content rules (#287). The split follows
  `CONTEXT.md`: the **Round Brief** (content pilots sign) lives here; the **Brief
  Publication** (`round.brief` pointer + PDF state) is built here by
  `buildPublication(round, { roundId, briefGeneratedAt, pdfAttemptId })` and managed
  afterwards by `lib/briefPdf.ts` — `briefPdf` may import this module, never the reverse.
- Imports must stay acyclic: no `roundRecord`, no `../functions/*`, no
  `roundTransitions`, and only a TYPE import of `signTofly/resolution.js` (a runtime
  import would close `briefVersion → roundBrief` into a cycle). `roundPaths.ts` owns every
  `round-briefs/` path literal; this module delegates to it.
- Two read primitives. `readBrief(id)` throws (a missing blob stays a storage 404) for the
  in-lease reads that depend on it (`roundRecord`'s `readRoundAndBrief` via
  `readBriefForLease(id)` = `readBrief`, and the PDF worker). `readBriefOrNull(id)` maps a
  storage 404 to `null` and rethrows anything else. `readBriefOrInternalError(id)` is the
  handler-side variant that answers `500 INTERNAL` on any non-404 read fault — the
  mapping preserved from before the split, used by `functions/brief.ts` and the
  brief-complete/lock gates in `functions/roundsMutate.ts`.
- `writeBrief(id, brief, leaseId?)` is the leased write; `buildInitialBrief(round, times?)`
  is the pure seed builder (reads the site for `guideUrl`), `createBriefFromRound(round,
  times?)` adds the create-only CAS write (`ifNoneMatch:"*"`, 409/412 = no-op), and
  `ensureBriefPlaceholder(id)` create-or-skips the minimal PureTrack placeholder
  (`1970-01-01` / `Pending` / `teams: []`). `buildBriefTeams(round)` builds the frozen
  roster (Filled slots that already carry a snapshot).
- `freezeBrief({ round, brief, teams, ledger, callerUserId, now? })` is SYNCHRONOUS and
  returns `{ invalidatedSignatureCount }`: it refreshes the derived roster/echoes, sets
  the hash on first freeze, and on a material change archives the superseded version in
  `versionHistory` (with `createdBy: callerUserId`), bumps the version and demotes
  superseded signatures against the NEW version. It performs NO persistence — the
  brief-complete dryRun passes clones. `mergeBriefForLock(round, existing)` refreshes only
  the non-material parts of the frozen brief (roster + echoes) and re-imposes every
  `MATERIAL_BRIEF_FIELDS` field by name so `computeBriefHash(result) === existing.hash`.
- `BRIEF_REQUIRED_MESSAGE` is the one canonical required-brief detail, used by
  `requireBriefForFreeze` (brief-complete/lock) and `requireFrozenBrief` (signing, which
  also rejects a hash mismatch with `BRIEF_HASH_MISMATCH_MESSAGE` —
  deliberately distinct from the lock's own mismatch detail). `assertFrozenBriefIntact`
  throws the lock's 409 `BRIEF_HASH_MISMATCH` and emits the
  `brief.lockHashMismatch` trace with `{ roundId }`; `isFrozenBriefIntact` is its boolean
  mirror for the round view's gate state.
- `computeBriefHash` / `diffMaterialFields` / `MATERIAL_BRIEF_FIELDS` live here now;
  `signTofly/briefVersion.ts` is a one-way re-export of them for existing importers.

## roundRecord.ts — the round record store

- Purpose: the single owner of round storage access in the API — which blob lease primitive
  each operation takes, the brief-compensation declaration and its reconcile properties (the
  rollback/telemetry itself is executed by `recordTransaction.ts`), and per-operation
  missing-round semantics. #283 migrated every remaining round **path literal** and every
  read/lease **call site outside `lib/puretrackStatus.ts`** onto it (HTTP handlers, queue
  workers, brief endpoints, the reflect helper). #284 routed the last two residuals: the
  round CREATE write in `functions/roundsMutate.ts` now writes `roundPath(id)` (that write
  is still a tracked follow-up for `recordTransaction.ts`), and `functions/puretrack.ts`
  lists with `roundsPrefix()` (its per-round reads and the scan itself still use the raw
  container client — a tracked follow-up). `lib/puretrackStatus.ts` remains the justified
  residual: its five named PureTrack attempt operations and `commitPureTrackReady` still
  lease and read/write the round themselves through the leaf's paths, while
  `mutatePureTrackEchoes` runs through
  `withRoundAndBriefLease` (with `ensureBrief`/`compensableBrief`/`reconcile`) and writes
  via `tx.write`.
- `roundPaths.ts` is the path leaf: `roundPath(id)` → `rounds/{id}.json`, `briefPath(id)`
  → `round-briefs/{id}.json`, `briefPdfPath(id)` → `round-briefs/{id}.pdf`,
  `briefImagePath(id, file)` → `round-briefs/{id}/{file}`, `briefImagePrefix(id)` →
  `round-briefs/{id}/`, and `roundsPrefix()` → `rounds/`. Every builder validates its
  id (and file) as one segment via `assertSafeBlobSegment` from `blobPath.ts` before
  returning the path (an unsafe id throws `HttpError` `400 INVALID_BLOB_PATH` at build
  time). It imports only `blobPath.ts` (which imports only `http.ts`). The record,
  `recordTransaction.ts` (its `withRoundAndBriefLease`), `functions/brief.ts`, `functions/roundsMutate.ts`,
  `functions/puretrack.ts`, `puretrackStatus.ts`, `roundBrief.ts` and `briefPdf.ts` import
  it, so those modules share the builders without a cycle. **Never import
  `roundRecord.js` from `blob.ts` or `puretrackStatus.ts`** — the record imports both.
- The operations:
  - `readRound(id): Promise<Round>` — unleased read; a missing round is the 404 answer.
  - `readRoundOrNull(id): Promise<Round | null>` — the same read for absence-tolerant
    callers: a missing round is `null`, any other error is rethrown unchanged.
  - `readRoundOrInternalError(id): Promise<Round>` — the handler-side read: a missing round
    is the 404 answer, any other failure is the `500 INTERNAL` those handlers answer with.
  - `mutateRound(id, step, opts?): Promise<RoundMutation<T>>`
  - `mutateRoundRenewing(id, step, opts?): Promise<RoundMutation<T>>`
  - `mutateRoundRenewingRaw(id, step, opts?): Promise<RoundMutation<T>>`
  - `mutateRoundRetry(id, step, opts?): Promise<RoundMutation<T>>`
  - `mutateRoundWithBrief(id, steps: RoundAndBriefSteps<T>): Promise<RoundMutation<T>>`
  - `mutateRoundWithBriefOrRestore(id, operation: string, steps: RoundAndBriefSteps<T>): Promise<RoundMutation<T>>`
  - `mutateRoundWithPureTrackEchoes(id, step: ({ round, brief }) => Promise<T>): Promise<RoundMutation<T>>`

  | op | lease primitive | missing round | non-404 error |
  | --- | --- | --- | --- |
  | `readRound` | none | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `readRoundOrNull` | none | `null` | propagated unchanged |
  | `readRoundOrInternalError` | none | 404 `NOT_FOUND` `HttpError` | `500 INTERNAL` `HttpError` |
  | `mutateRound` | plain private lease (`withPrivateLease`) | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `mutateRoundRenewing` | renewing private lease (`withPrivateLeaseRenewing`) | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `mutateRoundRenewingRaw` | renewing private lease, RAW blob read | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `mutateRoundRetry` | retrying private lease (`withPrivateLeaseRetry`) | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `mutateRoundWithBrief` | round+brief lease (`withRoundAndBriefLease`) | 404 `NOT_FOUND` `HttpError` | propagated unchanged |
  | `mutateRoundWithBriefOrRestore` | round+brief lease + brief compensation (`compensableBrief`) | propagated unchanged (lock maps it) | propagated unchanged |
  | `mutateRoundWithPureTrackEchoes` | via `mutatePureTrackEchoes` | propagated unchanged | propagated unchanged |

  The 404 mapping is duck-typed on the thrown object's own `.statusCode` (a storage 404
  from lease acquisition or the read, or a 404-status storage error thrown from the step);
  **not** the shared `isNotFound` predicate — a `HttpError(404)` thrown by a step is a
  different blob's answer and must pass through untouched. Callers that need absence
  without a throw use `readRoundOrNull`; handler reads that answer `500 INTERNAL` on a
  non-404 fault use `readRoundOrInternalError`. `mutateRoundRenewingRaw` reads the blob raw
  (no `readJson`, so no schema healing and no schema mode gate): sites that take the raw
  blob for the leased transaction use it, and `igcValidationWorker` additionally
  `RoundSchema.parse`s inside the step. The two non-translating operations exist for
  byte-compatibility with lock's persist-failure answer and unlock's generic-catch answer;
  #283/#286 preserve that.
- Step contract: every mutating operation serializes the round instance it read — the same
  object it hands to `step` — so **a step MUST mutate that instance in place**. Assigning a
  derived document to a local and returning it persists nothing.
- `opts.commit(result)` is the optional predicate on the four mutating ops (`mutateRound`,
  `mutateRoundRenewing`/`-Raw`, `mutateRoundRetry`): it runs after the step and returning
  `false` skips the write while still resolving `{ round, result }` — the early-out that
  keeps a no-op from writing. Omitting it always writes. The `mutateRoundWithBrief*`
  operations take `RoundAndBriefSteps` instead and always write the brief then the round.
- Every mutation returns `{ round, result }` (`RoundMutation<T>`): `round` is the same object
  instance the step received and the record wrote, `result` is the step's return value.
  The PureTrack-echoes operation answers a defensive `500 INTERNAL` if the delegated
  primitive returns without committing.
- The cross-blob operations take a two-stage `RoundAndBriefSteps<T>`: `beforeBrief(round)`
  runs on the leased round BEFORE the brief is read (the executor's status re-check), then
  `mutate({ round, brief })` changes both documents in memory. The record then writes the
  BRIEF before the round, so a crash never leaves the round pointing at an unfrozen brief.
  The brief read inside `readRoundAndBrief` goes through `roundBrief.ts`'s
  `readBriefForLease(id)` (the throwing read), so a missing brief stays a storage 404 that
  `mutateRoundWithBrief` translates to `404 NOT_FOUND` while `mutateRoundWithBriefOrRestore`
  propagates it to lock's persist-failure answer.
- The cross-blob writes go through `tx.write` (brief then round). `mutateRoundWithBrief`
  passes no compensation options. `mutateRoundWithBriefOrRestore` passes
  `compensableBrief: true` and `reconcile: { event: "puretrack.crossBlobReconcileRequired",
  properties: { roundId: id, operation } }`, so `recordTransaction.ts` snapshots the brief's
  raw bytes before the first write, restores them byte-exact under the brief lease when the
  round write fails, emits the reconcile event with `roundId`, `operation` (the caller's row
  key), `roundWriteError` and `rollbackError` when that restore fails, and rethrows the
  original round-write error. `roundRecord.ts` itself downloads/restores no brief bytes and
  calls no `trackEvent`.
- Each operation reads the round exactly once and never adds an existence pre-check: a
  missing blob surfaces from the lease acquisition or that one read.
- Argument shapes existing spies rely on: `withRoundAndBriefLease` gets the bare round id;
  `withPrivateLease` and `withPrivateLeaseRenewing` get the full `rounds/{id}.json` path, and
  the renewing call never passes options; `readJson` gets the path as its 3rd argument.
- `roundRecord.ts` must not import from `roundTransitions.ts` (or `../functions/`,
  `./roundAuth.js`), including type-only imports; `operation` is typed `string`. The four
  leased mutations share one private `leasedRoundMutation` helper (the lease primitive is
  passed in; the single `withPrivateLeaseRenewing(` call lives in `renewingLease`), which
  keeps the m4/n1 pins green. The two cross-blob mutations share `readRoundAndBrief` for
  the read-round → `beforeBrief` → read-brief front half.
- Pins in `functions/__tests__/roundWriteContract.test.ts`: n1 says `roundRecord.ts`
  contains exactly one each of `"Round not found"`, `"puretrack.crossBlobReconcileRequired"`,
  `withPrivateLeaseRenewing(`, `withPrivateLease(`, `mutatePureTrackEchoes(` and the same
  n1 block says `roundPaths.ts` contains exactly one each of the `rounds/` and
  `round-briefs/` path templates; n2 says the record never contains the substring naming the
  executor module. k4 (one reconcile event) and m4 (one renewing-lease call) were re-homed
  from the executor onto `roundRecord.ts`.
- `src/lib/__tests__/roundStoreMigrationGuard.test.ts` is the structural gate: rows (a)
  and (c) are zero-allowlist, rows (b), (d), (e) and (f) are exact membership sets that
  must never grow. It asserts the non-test modules matching the round-path patterns
  (template, quoted/backticked prefix with or without a static file name, concatenation,
  single/double-quoted or dynamic imports, with a self-test that a `rounds/{id}` route
  template does not match), the private round-loader declarations, the literal
  `prefix: "rounds/"` listing, the `roundPaths.js` importers and the `roundsPrefix()`
  consumers each equal a hard-coded set — round-path literals `[]` (owners excluded),
  loaders `["lib/roundTransitions.ts"]`, literal listings `[]` (`prefix: roundsPrefix()`
  is allowed and row (d) accounts for it), leaf importers
  `["functions/brief.ts", "functions/puretrack.ts", "functions/roundsMutate.ts",
  "lib/briefPdf.ts", "lib/puretrackStatus.ts", "lib/recordTransaction.ts",
  "lib/roundBrief.ts"]`,
  prefix consumers `["functions/puretrack.ts"]`, and row (f) pins the brief-blob read
  construction (`readJson(... BriefSchema ...)`) to `["lib/roundBrief.ts"]`. It must
  never grow. Its stated limit: it cannot catch a fully obfuscated path or a new
  raw-container round access, which is why rows (d) and (e) pin the leaf's importers
  and its prefix consumer.

## puretrackStatus.ts — named PureTrack attempt operations

- Exports five named attempt operations over one private
  `withPrivateLease(roundPath(roundId))` read-modify-write core
  (`getPrivateBlobClient` → `readJson` → `writePrivateJson`):
  `requestPureTrackAttempt` (a `Locked`/`Complete` round; rejects an active
  `pending`/`processing` attempt unless older than `PURETRACK_STALE_GUARD_MS`, writes a
  fresh `pending` attempt dropping old `ownerToken`/`error`), `claimPureTrackAttempt`
  (`pending`/`processing` → `processing`, sets `ownerToken`, clears `error`),
  `markPureTrackReady` (`processing` → `ready` on matching `attemptId` + `ownerToken`,
  clears `error`), `requeuePureTrackAttempt` (`processing` → `pending` on matching
  `attemptId` + `ownerToken`, clears `error`), and `markPureTrackFailed`
  (`pending`/`processing` → `failed` on matching `attemptId` plus matching `ownerToken`
  when supplied; sanitises the error to ≤200 chars matching `^[A-Za-z0-9_-]+$` else
  `PureTrack group operation failed`). Callers pass only the operation's data (attempt
  id, owner token, error) — fixed preconditions live inside each operation; there is no
  options bag, from-status or expect-attempt parameter. Each returns
  `{ updated: boolean; previousStatus?: PureTrackStatus }` and writes nothing on a
  rejected precondition.
- `commitPureTrackReady`, `mutatePureTrackEchoes` and `clearPureTrackEchoes` are
  unchanged: `commitPureTrackReady` commits the result and clears echoes after a
  matching attempt+owner+`processing` CAS; `mutatePureTrackEchoes` runs through
  `withRoundAndBriefLease`.
- The PureTrack re-export barrel and the options-bag types module are deleted: import
  the owning `puretrack*` module directly (`puretrackApi.ts`, `puretrackGroups.ts`,
  `puretrackNames.ts`, `puretrackPilots.ts`, `puretrackStatus.ts`,
  `puretrackGuard.ts`, `puretrackRecord.ts`).

## roundTransitions.ts — the round write table and executor

- `ROUND_WRITES: Record<RoundWriteName, RoundWriteSpec>` is the executor's table for the
  ten round writes. `create`/`update` are not transitions and live only here. Each of the
  eight `transition` rows takes its `from`/`to` from `@bccweb/types` `ROUND_WORKFLOW` —
  the single source of truth for transition legality and the URL path `segment` (via the
  module-private `sharedTransition`) — and adds the API-only `lease`/`persistFailure` and
  the rate-limit `endpoint` + `tier` (`endpoint` is the bucket key + handler name;
  `__tests__/issue8EvidenceHarness.ts` derives its evidence rows from the table, so these
  ARE the audited call sites). `roundsMutate.ts`'s route registrations build their path from
  `ROUND_WORKFLOW.<action>.segment`, so the API URL cannot drift from the SPA's. Every row
  has a `kind`:
  - `transition` (`from[]`, `to`, `lease`): `confirm`/`reopen`/`cancel`/`uncancel` and
    `briefComplete` (`lease:"roundAndBrief"`) and `unlock` (`lease:"pureTrackEchoes"`)
    and `lock` (`lease:"roundAndBriefRollback"`, whose row also declares `persistFailure`)
    and `complete` (`lease:"roundRenewing"`); the four pure rows use `lease:"round"`.
  - `edit` (`lease:"round"`, no `from`/`to`): `update`; its `gate` hook carries the
    lifecycle checks instead of `assertFrom`: `Cancelled` → `409 ROUND_CANCELLED`,
    `isRosterFrozen` → the frozen-fixture `409 CONFLICT`, and an actual
    `organisingClubId` change once the round has left `Proposed` (i.e. at `Confirmed`)
    → `409 CONFLICT` — cancel and recreate instead (#300). A same-id value and every
    non-club edit stay allowed.
  - `create` (no lease): `create`.
  `ROUND_TRANSITIONS` survives as a legacy export of the same four pure row objects (one
  shared `PURE_TRANSITIONS` object, so they can't drift). Don't use `as const satisfies` on the table:
  it narrows `from` and breaks `spec.from.includes(...)` (TS2345).
- `applyRoundWrite(req, ctx, name, hooks?)` dispatches on the row: `kind:"create"` →
  `runCreateWrite`; transition + `roundAndBrief` → `runRoundAndBriefWrite`; transition +
  `roundAndBriefRollback` → `runRoundAndBriefRollbackWrite`; transition + `roundRenewing` →
  `runRoundRenewingWrite`; transition +
  `pureTrackEchoes` → `runPureTrackEchoesWrite`; everything else (plain `round` lease) →
  `runRoundWrite`. The `"create"` overload takes required `CreateHooks` and returns 201;
  the rest return 200. Every rejection is a thrown `HttpError`, so handlers are one-liners.
  Codes fire in the order 400 (no id) → 401 → 403 (coarse role) → 404 → 403 (wrong club)
  → 429 → 409. Lock can also answer `500 BRIEF_PERSIST_FAILED` (its row's
  `persistFailure`) for any non-`HttpError` inside its lease. Complete's in-lease `gate` can answer
  `409 PILOTS_NOT_ACCOUNTED_FOR` after the status gate.
- Hook slots (`RoundWriteHooks<Extra>`, all optional):
  - `scope`: 403/400-class checks needing the round or body. Runs after
    `assertCanManageRound`, BEFORE the limiter. Only inside `runRoundWrite`'s leased path is
    a non-`HttpError` throw wrapped in `UntranslatedHookError`, so `translateStorageError`
    rethrows the original instead of remapping it to `500 INTERNAL`.
  - `gate`: 409-class checks, after the limiter and after `assertFrom`. For `roundAndBrief`
    and `roundAndBriefRollback` it runs pre-lease on the unleased pre-read and may stash
    per-invocation data for later hooks (brief-complete: the pre-read brief; lock: the
    pilot Snapshots and the lock candidate). Checks that need the LEASED brief throw from
    `mutate` before it changes anything (brief-complete's `ROSTER_INCOMPLETE`; lock's
    `BRIEF_HASH_MISMATCH`, `SIGNATURE_LEDGER_UNAVAILABLE`, `SIGNATURES_INCOMPLETE`). For
    `roundRenewing` it runs ONLY inside the lease, on the leased read and before `mutate`
    (complete's accounted-for gate).
  - `preview`: only when `?dryRun=true`; returns the 200 body, never persists or
    republishes.
  - `mutate`: in-memory changes under the lease; returns `Extra`. Its context's `brief`
    field is the fresh LEASED brief, set only for `roundAndBrief`/`roundAndBriefRollback`/`pureTrackEchoes`.
  - `afterCommit`: runs after the lease is released and before the republish, on the
    committed round (the object then republished and returned), which it may refresh. The
    executor contains any throw via `ctx.error`, so it never fails the write or skips the
    republish. It never runs for rejections or previews.
  - `afterResponse`: fire-and-forget follow-up on the committed round, started after the
    republish and after the 200 body is built, and never awaited. The executor
    (`fireAfterResponse`) contains a synchronous throw or a rejection via `console.error`
    (not `ctx`: the invocation has usually completed by then), so it never fails the write.
    It never runs for rejections or previews.
  - `respond`: shapes the success body (default: the round).
  `CreateHooks` differ: `scope` and `mutate` are required, `mutate` builds AND persists the
  new round, and `after` is best-effort follow-up (eager brief) run after the republish.
  There are three post-commit shapes: create's `after` (after the republish, awaited, not
  contained); `afterCommit` (before the republish, awaited, contained via `ctx.error`);
  `afterResponse` (after the republish, never awaited, contained via `console.error`;
  complete's season recompute).
- Per-strategy order:
  - `round`: requireId → requireCoordCaller → either preview (unleased read →
    assertCanManageRound → scope → limiter → assertFrom (transitions) → gate → preview) or
    `mutateRound{ [record reads] → assertCanManageRound → scope → limiter → assertFrom →
    gate → mutate → status = to (transitions) → [record writes] }` → translate →
    afterCommit → republish → afterResponse → respond. The
    round is read and the caller resolved exactly once.
  - `roundAndBrief` (brief-complete): requireId → requireCoordCaller → unleased pre-read →
    assertCanManageRound → scope → limiter → assertFrom → gate → [preview returns here] →
    `mutateRoundWithBrief{ beforeBrief: assertCanManageRound again → assertFrom;
    mutate: mutate → status = to }`
    (the record reads the round, runs `beforeBrief`, reads the brief, runs `mutate`, then
    writes BRIEF then round) → translate → afterCommit → republish →
    afterResponse → respond. Brief first
    so a crash never leaves a BriefComplete round over an unfrozen brief.
  - `pureTrackEchoes` (unlock): requireId → requireCoordCaller → unleased pre-read →
    assertCanManageRound → scope → limiter → `mutateRoundWithPureTrackEchoes(id, step{
    assertCanManageRound again → assertFrom → gate → mutate → status = to })` (the record
    delegates to
    `mutatePureTrackEchoes`) → afterCommit → republish → afterResponse → respond. The call
    sits OUTSIDE `translateStorageError`, so a plain storage failure reaches
    `withErrorHandler`'s generic catch unchanged, as the pre-#277 handler did. An
    uncommitted mutation is a defensive 500 raised by the record.
  - `roundAndBriefRollback` (lock): requireId → requireCoordCaller → unleased pre-read →
    assertCanManageRound → scope → limiter → assertFrom → gate →
    `mutateRoundWithBriefOrRestore(id, name, { beforeBrief: assertCanManageRound again →
    assertFrom; mutate:
    mutate → status = to })` (in `roundRecord.ts`: read round → `beforeBrief` → read brief →
    `mutate` → write BRIEF then round via `tx.write`; the `compensableBrief` + `reconcile`
    options make `recordTransaction.ts` snapshot the brief's raw bytes before the first
    write, restore them under the brief lease if the round write fails, emit the reconcile
    event with `operation` = the row key on a failed restore, and rethrow) → non-`HttpError` →
    `persistFailure` (NOT `translateStorageError`; the record operation does not translate
    a missing round either) → afterCommit → republish → afterResponse → respond. No preview
    path. The record's lease primitive may re-run the step when a storage 409/412 escapes it,
    so `mutate` must be re-entrant.
  - `roundRenewing` (complete): requireId → requireCoordCaller → unleased pre-read →
    assertCanManageRound → scope → limiter → assertFrom → `mutateRoundRenewing{
    [record reads] → assertCanManageRound again → assertFrom again → gate → mutate →
    status = to → [record writes] }` →
    translate →
    afterCommit → republish → afterResponse → respond. No preview path; the gate runs
    only inside the lease; acquisition does not retry (as the pre-#276 handler).
  - `create`: requireCoordCaller → scope → limiter → mutate → republish → after → 201. No
    id guard, lease or translation.
- Why the pre-reads differ. Brief-complete keeps an unleased pre-read so preview and real
  path share one status gate and can fail before entering the lease; the real path then
  re-reads and re-runs `assertCanManageRound` and `assertFrom` inside the lease
  (check-then-act: the status and the organising club may move between pre-read and
  acquisition). Lock's pre-read feeds the scope check, the limiter,
  the from-gate and the gate's pilot-Snapshot fan-out, which must stay outside the lease;
  its leased re-read re-checks the scope and the status, as brief-complete's does.
  Complete's pre-read
  feeds the scope check, the limiter and the from-gate, so its rejections never take the
  renewing lease; its leased re-read re-checks the scope and the status and is the round
  the accounted-for gate and scoring see, so an edit that lands before acquisition is
  never stale-overwritten. Unlock's pre-read resolves the fine scope check before the
  limiter (so a wrong-club caller gets 403, never 429) and 404s a missing round before
  `ensureBriefPlaceholder` (`lib/roundBrief.ts`) could placeholder-create a brief for
  it: `mutatePureTrackEchoes`
  (`lib/puretrackStatus.ts`, reached through the record's `mutateRoundWithPureTrackEchoes`)
  owns the whole read/clone/lease/write cycle through `withRoundAndBriefLease` (with
  `ensureBrief` running `ensureBriefPlaceholder` before any lease, `compensableBrief: true`
  and the reconcile event) and does its own read, so BOTH `assertCanManageRound` and the
  one `assertFrom` run inside its callback. None of these pre-reads skips scope under the
  lease: the club re-check runs first in every leased step (#300). The asymmetry is
  deliberate, not an oversight.
- Previews are unleased. Reopen's and brief-complete's `preview` runs on
  `readRoundTranslated(id)`, which wraps the record's `readRound` (an unleased read whose
  missing round is the record's 404) in `translateStorageError`, never inside
  a lease. There's no lease-scoped try/catch around that branch, so scope errors are not
  wrapped or translated: an `HttpError` propagates as-is and anything else falls to
  `withErrorHandler`'s generic catch-all.
- `mutationRateLimit` runs via `chargeLimiter` INSIDE the lease on the `round` strategy,
  **deliberately**; don't hoist it into the handler. `rateLimit.ts:138-164` requires the
  fine scope check to resolve BEFORE the limiter ("a forbidden caller must get 403, never
  429"), and with one read the round is only in hand under the lease. Safe because
  `withLeaseOnClient` releases in a `finally` (`blob.ts:321-333`) and the limiter is a
  synchronous in-memory token bucket with no I/O. `_evidence.issue8.test.ts`'s
  `coord-scope` cases enforce the 403-before-429 order.
- `translateStorageError(err)` maps a failure the record did not answer itself: an
  `HttpError` (including the record's own 404) passes through, an `UntranslatedHookError`
  is unwrapped to its original cause, and anything else is `500 INTERNAL`. It does no 404
  detection of its own; that lives in `roundRecord.ts`.
- **Single-occurrence invariant**: `roundTransitions.ts` contains exactly one literal each
  of `mutationRateLimit(req, caller, spec.endpoint, spec.tier)`, `getCallerIdentity(`,
  `updateRoundsIndex(` and `"MISSING_ROUND_ID"`, and contains none of the storage needles
  (n3: blob paths, lease primitives, `readJson(`/`writePrivateJson(`, the reconcile event,
  `"Round not found"`, the storage imports) and imports `./roundRecord.js` (n4). The
  reconcile event and the renewing-lease call are pinned single in `roundRecord.ts` (k4,
  m4; see the roundRecord section).
  `roundsMutate.ts` holds none of lock's lease or rollback code (`withRoundAndBriefLease(`,
  `downloadToBuffer` and `crossBlobReconcileRequired` are absent) and no round-write
  preamble token at all.
  `functions/__tests__/roundWriteContract.test.ts` pins all of these. Every strategy
  funnels through `republish` (called by `republishAndRespond`, or directly by create),
  outside the lease and every try/catch, so a failing republish reaches the generic catch.
  A routed handler must NOT call `updateRoundsIndex` itself.
- **Accepted deviations from pre-#277 behaviour (E1-E4)**, written down so they aren't
  "fixed" or rediscovered:
  - E1: `updateRound` with no `id` now 400s `MISSING_ROUND_ID` before auth (the `round`
    strategy runs `requireId` first). Unreachable through the registered `rounds/{id}` route.
  - E2: under concurrent writers a would-be 403/429/409 on `updateRound` can surface as
    `500 INTERNAL` (see #293 below).
  - E3: race-only. Reopen's and brief-complete's previews gate on ONE pre-read instead of
    the old two reads, so they differ only if a write lands between where those reads were.
  - E4: a route id rejected by `assertSafeBlobPath` (e.g. `a@b`) now returns
    `400 INVALID_BLOB_PATH` (was `500 INTERNAL` via the deleted `assertManageableRound`)
    on `update`, `briefComplete` (+preview), `unlock` and reopen's preview, matching the
    pure transitions.
- **Accepted deviations from lock's pre-#275 behaviour (L1-L4)**:
  - L1: the status 409 now carries `detail` (`Expected status BriefComplete, got <status>`,
    via `assertFrom`/`expectedStatusDetail`); the old body's detail was normalised away.
  - L2: race-only. The in-lease status re-check's detail is `expectedStatusDetail(...)`
    instead of `"Round status changed concurrently"`; still `409 CONFLICT`.
  - L3: a route id rejected by `assertSafeBlobPath` now returns `400 INVALID_BLOB_PATH`
    (was `500 INTERNAL` from lockRound's catch-all pre-read), matching E4.
  - L4: a throw from post-commit work now returns 200, still republishes and logs via
    `ctx.error` (was a 500 that skipped the republish). Reachable only by a synchronous
    throw; every real post-commit callee is `async` and already caught.
- **Accepted deviations from complete's pre-#276 behaviour (C1-C4)**:
  - C1: the status 409 now carries `detail` (`Expected status Locked, got <status>`, via
    `assertFrom`/`expectedStatusDetail`); the old returned body's message was normalised away.
  - C2: race-only. The in-lease status re-check's detail is `expectedStatusDetail(...)`
    instead of `"Round must be Locked to complete (currently X)"`; still `409 CONFLICT`.
  - C3: a route id rejected by `assertSafeBlobPath` now returns `400 INVALID_BLOB_PATH`
    (was `500 INTERNAL` from completeRound's catch-all pre-read), matching E4/L3.
  - C4: a synchronous throw from the post-response recompute call is contained: 200,
    still republished, logged via `console.error` (was a 500 after the commit and the
    republish). Unreachable in practice: `recomputeSeason` is `async`, and its rejection
    keeps the `[completeRound] recomputeSeason(<year>) failed:` log line.
- **#293 applies only to the `round` strategy.** There, rejected requests (403/429/409)
  contend for the round lease and the record's `mutateRound` takes `withPrivateLease`, which
  does NOT retry, so a lost race escapes
  as a non-404 non-`HttpError` and `translateStorageError` maps it to `500 INTERNAL`.
  `mutateRoundWithBrief`/`mutateRoundWithBriefOrRestore` take `withRoundAndBriefLease`
  (`lib/recordTransaction.ts`), which wraps the whole acquisition+body attempt in one
  `withLeaseConflictRetry` (the 409/412 retry-with-backoff rule lives in
  `blob.ts:259-314`), so brief-complete and
  lock don't pay this cost; unlock delegates its lease to `mutatePureTrackEchoes` (the
  same primitive). Making `round` acquisition retry without
  re-charging the limiter is [#293](https://github.com/BritishClubChallenge/bccweb2/issues/293).
  Complete's `roundRenewing` lease (`mutateRoundRenewing`) does not retry acquisition either, exactly as the
  pre-#276 handler: a lost race is `500 INTERNAL`, but only real completes contend,
  because its ordinary 403/429/409-status rejections resolve on the unleased pre-read;
  the race-only scope/status re-checks under the lease can still answer 403/409 there.
- Adding a write: for a transition, add the action to `@bccweb/types` `ROUND_WORKFLOW`
  (`from`/`to`/`segment`), then a `RoundWriteName`/`ROUND_WRITES` row via `sharedTransition`
  and the handler's hooks; for `create`/`update`, just add the row and hooks. Reuse the
  shared preamble, translation, limiter and republish. When no existing lease
  strategy fits, add one record operation in `roundRecord.ts` (it owns the paths, the lease
  primitive and any missing-round mapping) plus one runner, with one lease value and one
  dispatch branch, reusing
  `requireId`, `requireCoordCaller`, `readRoundTranslated`, `chargeLimiter`, `assertFrom`
  and `republishAndRespond`, as `roundAndBriefRollback` (#275) and `roundRenewing` (#276)
  did; keep the counted literals single (`roundWriteContract.test.ts`).
- `expectedStatusDetail(from, actual)` — the exact 409 detail string
  (`Expected status X or Y, got Z`). Its only call site is `assertFrom`, which the preview
  and real paths share, so the two can't drift; it stays exported for tests.

## signTofly/ — sign-to-fly workflow

- `ledger.ts` — signature path builders, `read/write/listSignaturesForRound`,
  `listSignaturesForOccupancy` (one `teamId:place:pilotId` prefix), `buildSignaturePayload`
  (brief+wording hash, IP, UA), `extractIp` (`x-forwarded-for` → `x-azure-clientip`). Writes
  are create-only. The signature payload's `briefVersion` is what every rule reads; writers
  derive the path from it. All signature `listBlobsFlat` listing stays in this file.
- `wording.ts` — `getActiveWording`/`getWording(version)`/`addWordingVersion`/`listWordingVersions`;
  missing pointer → `503 WORDING_NOT_SEEDED`.
- `briefVersion.ts` — a one-way re-export of `MATERIAL_BRIEF_FIELDS`, `computeBriefHash`
  and `diffMaterialFields` from `../roundBrief.js` (the implementations and the brief's
  content rules live there); non-material edits don't change the hash.
- `resolution.ts` — single owner of the sign-to-fly rule. `signatureLedgerView(signatures)`
  returns a `SignatureLedgerView` (`hasSignedAnyVersion(occupancy)`,
  `resolveAgainst(brief)`); `resolveAgainst` returns a `SignToFlyResolution` (`briefVersion`,
  `isSigned`, `unsignedSlots`, `applyTo`, `demoteSuperseded`). Legacy signatures
  (`briefVersion === null`) are ignored. The latest signature per occupancy follows one total
  order: higher `briefVersion` wins, then later `signedAt` (null lowest), then higher `id`.
  Five consumers route through it so the flags and gates cannot drift: the lock gate
  (`unsignedSlots` + `applyTo`), brief-complete including `dryRun` (`demoteSuperseded`), the
  reflect job (`applyTo`), self-unregistration (`hasSignedAnyVersion` only) and the round-view
  gate state (`roundGateState.ts`, `unsignedSlots` only). Two
  loaders: `readRoundSignatureLedger(roundId)` (round-wide) and
  `readOccupancySignatureLedger(...)` (occupancy-scoped). Neither lists blobs itself.
- `reflect.ts` — `reflectRoundSignToFly(roundId)` runs through `mutateRoundRetry`, reads the brief through
  `roundBrief.ts`'s `readBriefOrNull`, reads the ledger inside
  the lease and applies `resolveAgainst(brief).applyTo(round)`; it **early-returns unless the
  round is `BriefComplete`** and writes only when a flag actually changed (`commit` on the
  step's result). `lockRound` runs the same resolution itself before the round
  leaves `BriefComplete` and throws `409 SIGNATURES_INCOMPLETE` on any unsigned Filled slot.
- `auditLog.ts` — `appendAuditLine(category,payload)` append-only NDJSON (`audit/<cat>-YYYY-MM-DD.jsonl`).

### Accepted deviations from pre-#279 behaviour (S1-S4)

- **S1** — `invalidatedSignatureCount` is counted per slot. Before, a round with two slots
  sharing `(team.id, placeInTeam)` could over-count through the `slotKey` map. That shape is
  possible: `teams.ts` pushes a new slot when `choosePlace` reuses an Empty place left by
  `clearRegistrationSlot` (`roundRegistrationRoster.ts`). Now each demoted slot counts once.
- **S2** — self-unregistration judges the signature version from the signature payload (the
  same as the lock gate) instead of the blob path. Path and payload agree for every writer.
- **S3** — self-unregistration now reads (and ignores) legacy `-vlegacy.json` blobs under the
  pilot's own occupancy prefix; more broadly, ANY blob under that prefix is now listed and
  schema-validated, including non-canonical names the old path regex never matched and so
  silently skipped. A malformed blob there surfaces as `500 DATA_SHAPE_INVALID`, as it
  already does for lock and reflect.
- **S4** — self-unregistration keys the occupancy ledger from the signature PAYLOAD
  `teamId/place/pilotId`, not the blob path. A blob stored under the occupancy prefix whose
  payload names a different team or place no longer blocks unregistration (the old lookup
  trusted the path for team/place and only required `payload.pilotId` to match). No writer
  produces such a blob: writers derive the path from the payload.

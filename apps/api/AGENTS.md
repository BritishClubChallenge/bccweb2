# apps/api — Azure Functions v4 API

Node 24, ESM, TypeScript. Entry: [`src/index.ts`](src/index.ts) imports every
self-registering function entry module; helper modules are imported by their owner.
**A new entry module is dead unless added to `src/index.ts`.** See root
[AGENTS.md](../../AGENTS.md) for the monorepo build DAG and storage/queue architecture
(also in [docs/architecture/storage-and-queues.md](../../docs/architecture/storage-and-queues.md)).

## TypeScript: NodeNext import rule

`module: NodeNext` → every relative import MUST end in `.js`
(`import x from "./lib/blob.js"`), even though the source file is `.ts`. This is enforced
by the compiler, not a lint rule — a missing extension fails typecheck, not lint.

## Module map

`health`, `me`, `meProfile`, `rounds`, `roundsMutate`, `seasons`, `pilots`, `clubs`,
`sites`, `manufacturers`, `teams`, `flights`, `igc`, `manualFlight`, `rescoreRound`,
`admin`, `adminWording`, `brief`, `puretrack`, `authFunctions`, `signatures`,
`roundRegistration`, `clubTeams`, `seasonClubs`, `pilotSeasonClubs`, `teamsCaptain` are
HTTP handlers. See
[`src/functions/AGENTS.md`](src/functions/AGENTS.md) for handler conventions and the
non-obvious file map.

Five queue-trigger modules (see the architecture doc for the flows they drive):

- `briefPdf` — `round-brief-pdf` + `-poison` (first non-HTTP triggers in the codebase).
- `signaturesReflect` — `signtofly-reflect` + `-poison`.
- `rescoreWorker` — **single** `app.storageQueue(...)` for `rescore-jobs` only; unlike the
  others it does NOT register a poison-queue consumer, because job failures are recorded
  on the job status blob rather than dead-lettered.
- `puretrackGroups` — `round-puretrack-group` + `-poison`, like `briefPdf`/`signaturesReflect`.
- `igcValidationWorker` — `igc-validation` + `-poison`; serializes and paces FAI
  signature checks, then re-scores the matching flight attempt with durable replay
  protection; poison handling marks matching pending attempts as worker-failed.

Lib helpers live in [`src/lib/AGENTS.md`](src/lib/AGENTS.md): `blob` (facade),
`blobStore` + `blobStoreAzure` + `blobStoreMemory` (storage adapter port and its two
implementations), `queueStoreMemory` (test-only queue producer sink), `blobJson`, `blobPath`,
`auth` + `authHelpers`, `roundAuth`, `accountMutation`, `email`, `http`, `clientIp`, `pdf`,
`rateLimit`, `configRecord`, `recompute`, `recordTransaction`, `roundGates`, `roundBrief`, `roundRecord`,
`roundPaths`, `roundTransitions`, `puretrackApi`, `puretrackGroups`, `puretrackNames`,
`puretrackPilots`, `puretrackStatus`, `puretrackGuard`, `puretrackRecord`, `teamCaptain`,
`briefPdf`, `queue`,
`telemetry` + `telemetryRedactor`, `signTofly/*`.

Round blob access is owned by `lib/roundRecord.ts` with its path leaf `lib/roundPaths.ts`:
no other non-test module builds a `rounds/{id}.json` path or a literal `rounds/` prefix.
The round brief's content rules (reads, seed, freeze/version/hash, material invalidation,
the `round.brief` publication pointer) are owned by `lib/roundBrief.ts`; every
`round-briefs/` path is built in the leaf. Both modules' path builders validate the id
(and brief image file) at build time via `lib/blobPath.ts` (`assertSafeBlobSegment`,
importing only `http.ts`), so an unsafe id throws `400 INVALID_BLOB_PATH` where the path
is built. The structural gate `src/lib/__tests__/roundStoreMigrationGuard.test.ts` pins
zero round-path literal owners and zero literal prefix listings, the private round loaders
(`lib/roundTransitions.ts`), the exact `roundPaths.js` importer set (`functions/brief.ts`,
`functions/puretrack.ts`, `functions/roundsMutate.ts`, `lib/briefPdf.ts`,
`lib/puretrackStatus.ts`, `lib/recordTransaction.ts`, `lib/roundBrief.ts`) —
`lib/puretrackStatus.ts` still leases and reads/writes the round itself through the leaf's
paths for its attempt operations — and the single brief-blob reader (`lib/roundBrief.ts`).
Multi-record mutations (the round+brief pair and the admin create-pilot endpoint) lease,
seed, compensate and translate lease conflicts through `lib/recordTransaction.ts`. #283 unified missing-round handling at the migrated
seams to `404 NOT_FOUND` (`"Round not found"`), produced by the record; read sites detect
it with the shared `isNotFound(err)` predicate from `lib/http.ts`.

## Auth

Bespoke HS256 JWT (`JWT_SECRET` env, ≥32 chars). Access token 1h, refresh 30d. Roles
`Admin`, `RoundsCoord`, `Pilot`. `getCallerIdentity(req)` returns
`CallerIdentity | null`; `RoundsCoord` users have a `clubId` scoping their writes.

## Env

Storage has a dual-mode application seam. Local/dev/Azurite uses `AzureWebJobsStorage` and
`BLOB_CONNECTION_STRING` from [local.settings.example.json](local.settings.example.json).
Deployed Azure is secure-by-default and gives the Functions host `AzureWebJobsStorage__accountName`,
`AzureWebJobsStorage__credential=managedidentity`, and `AzureWebJobsStorage__clientId`;
the API SDK seam uses `RUNTIME_STORAGE_ACCOUNT_NAME`, `BLOB_STORAGE_ACCOUNT_NAME`, and
`STORAGE_UMI_CLIENT_ID`. The Function UMI authenticates deployed host, queue, and data
access; it is not the staging GitHub OIDC operator UMI used by workflows/scripts.
`storageClients.ts` owns this mode selection and fails on incomplete identity settings.
Other settings are
`BLOB_CONTAINER_NAME` (`data`), `BLOB_PRIVATE_CONTAINER_NAME` (`data-private`),
`JWT_SECRET`, `APP_URL` (the deployed public SPA origin used for verification/reset email
links), `ACS_CONNECTION_STRING`, `ACS_SENDER_ADDRESS`,
`PURETRACK_*`, `FAI_VALI_ENABLED`, `FAI_VALI_BASE_URL`, `FAI_VALI_TIMEOUT_MS`.
Terraform sets deployed `APP_URL` from the required `app_url` input. Copy the example →
`local.settings.json`; local Azurite remains connection-string based and need not set
`APP_URL` because auth links fall back to `http://localhost:5173`.

## Testing — gotchas

Vitest ([vitest.config.ts](vitest.config.ts)):

- **Per-file storage mode**: [test-storage-selection.json](test-storage-selection.json)
  classifies every API test file via `helpers/storageSelection.ts`. Default is
  **memory** (in-memory blob adapter, no Azurite, no container create/delete, fresh empty
  store per file via `resetBlobSingletons()`); `azureEmulator` is the exact real-storage
  allowlist (storage primitives, lease timing, queue receive, HTTP ACL, SDK-spy
  concurrency suites) which gets per-file `test-data-<rand>` / `test-priv-<rand>`
  containers created in `beforeAll` and deleted in `afterAll`; `azureMocked` mocks the
  SDK and performs no emulator I/O. `make test-memory` runs only the memory-selected
  suites with no emulator. The shared contract suite
  (`src/lib/__tests__/blobStore.contract.ts`, run by `blobStore.azure.test.ts` and
  `blobStore.memory.test.ts`) verifies both adapters against the same cases, and
  `src/lib/__tests__/blobAdapterBoundary.test.ts` pins the SDK-import
  boundary. Isolation must NOT rely on fresh-worker-per-file — `helpers/azurite.ts`
  calls `resetBlobSingletons()` in `beforeAll`. Test entrypoints run emulator-selected
  files against a private in-memory Azurite started by `scripts/with-azurite.mjs` on
  dedicated ports (see root AGENTS.md); a direct `npx vitest` falls back to the dev
  emulator on `:10000` and needs `make azurite` for those files.
- `@azure/functions` is **mocked** — `app.http()` populates a registry; tests invoke via
  `getRegisteredHandler(name)` (queue triggers via `getRegisteredQueueHandler(name)`).
  `email`, `pdf`, `puretrack` are mocked too. `helpers/seed.ts` prefers handlers but uses
  raw fixture access for bootstrap, controlled non-round fixture overrides, deliberately
  corrupt negative fixtures, and assertion reads; its banner is the allowlist. Round
  lifecycle states and rosters come from `helpers/roundStateBuilder.ts` driving the real
  handlers (`buildRound`/`validateRoundSpec`), never a literal `Round` document or direct
  round-blob write. Retained content/negative raw round writes carry a
  `// raw round fixture: <reason>` marker; `__tests__/roundFixtureGuard.test.ts` pins the
  exact literal and raw-write exemption allowlists and the Retained raw fixtures register.
- `fileParallelism: true` (capped at ~50% of CPUs) + `sequence.concurrent: false` —
  test files run in parallel because each provisions its own container namespace; tests
  within a file stay sequential for stable blob state. `sequence.groupOrder: 1` keeps the
  API project's worker count distinct from the other projects in the root workspace.
- Evidence captures (burst logs, request traces) are opt-in via `helpers/evidence.ts`:
  set `BCC_EVIDENCE_DIR=<dir>` to write them. The suite is otherwise hermetic — it
  never writes into the repository, so tests behave the same in the main checkout and
  in a worktree.
- `TEST_BCRYPT_COST` honored only when `NODE_ENV === "test"`; else cost stays 12.
- 3 heavy tests excluded (`blob`, `puretrack`, `telemetry.integration`) — reasons inline;
  run via `make test-heavy`.
- PureTrack live-API tests are opt-in (`make test-integration`, needs `apps/api/.env` +
  network); self-skip without credentials, excluded from CI. See
  [README.md](README.md#puretrack-integration-tests-opt-in-live-api).

## New function module checklist

- [ ] Entry module: import it in `src/index.ts` and self-register.
- [ ] Helper module: import it from its owning entry module; do not self-register.
- [ ] Follow the handler shape / registration style in
      [`src/functions/AGENTS.md`](src/functions/AGENTS.md).
- [ ] If it's Admin-managed data, ship the operator UI in the same PR (root
      AGENTS.md's Feature Completeness Rule).

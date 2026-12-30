// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpResponseInit } from "@azure/functions";
import type { Round, RoundStatus, User } from "@bccweb/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  invoke,
  makeAuthRequest,
  makeRequest,
} from "../../__tests__/helpers/api.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import {
  makeClub,
  makeUser,
  privateBlobExists,
  readPrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { markPureTrackFailed } from "../../lib/puretrackStatus.js";
import { mutationRateLimit, resetAllBuckets } from "../../lib/rateLimit.js";
import type { CallSiteCase } from "./issue8EvidenceHarness.js";
import {
  crossClubCoord,
  invokeEvidenceHandler,
  makeEvidenceRequest,
  retryAfter,
  saturateOwnBucket,
} from "./issue8EvidenceHarness.js";
import { roundForOtherClub } from "./issue8EvidenceFixtures.js";

// ─── Shared scaffolding (todos 1-6 build on this) ─────────────────────────────

// Wraps the REAL mutationRateLimit — a bare vi.mock here would stop the bucket
// from charging and hide a double charge. Fixtures charge the limiter too
// (seed.ts drives the real createRound handler), so `call()` clears the mock
// after fixture setup and before invoke.
vi.mock("../../lib/rateLimit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/rateLimit.js")>();
  return { ...actual, mutationRateLimit: vi.fn(actual.mutationRateLimit) };
});

// While `failRoundWrites` is set, round blob writes fail — used to prove the
// executor maps an arbitrary storage failure to the generic 500 body. Pattern
// copied from roundsMutate.lock.test.ts:20-40.
const roundWriteControl = vi.hoisted(() => ({ failRoundWrites: false }));
vi.mock("../../lib/blobJson.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/blobJson.js")>();
  return {
    ...actual,
    writePrivateJson: vi.fn(
      async (
        path: Parameters<typeof actual.writePrivateJson>[0],
        ...rest: ReadonlyArray<unknown>
      ) => {
        if (path.startsWith("rounds/") && roundWriteControl.failRoundWrites) {
          throw new Error("injected round write failure");
        }
        return (actual.writePrivateJson as (...a: ReadonlyArray<unknown>) => unknown)(
          path,
          ...rest,
        );
      },
    ),
  };
});

// Namespace lookup so this file typechecks before ROUND_WRITES exists.
import * as roundTransitionsModule from "../../lib/roundTransitions.js";
import "../roundsMutate.js";

const writes = (roundTransitionsModule as unknown as Record<string, unknown>)[
  "ROUND_WRITES"
] as Record<string, unknown> | undefined;

// ─── Exact response bodies ────────────────────────────────────────────────────
// `requestId` is undefined under the test ctx, and toEqual ignores undefined.

const UNAUTHORIZED = { error: "Unauthorized", code: "UNAUTHORIZED" };
const FORBIDDEN = { error: "Forbidden", code: "FORBIDDEN" };
const SCOPE_FORBIDDEN = {
  error: "Forbidden",
  code: "FORBIDDEN",
  detail: "You can only manage rounds organised by your club",
};
const NOT_FOUND = {
  error: "Not Found",
  code: "NOT_FOUND",
  detail: "Round not found",
};
const GENERIC_500 = { error: "Internal server error", code: "INTERNAL" };
const INVALID_BLOB_PATH = {
  error: "Bad Request",
  code: "INVALID_BLOB_PATH",
  detail: "Invalid blob path",
};

// ─── Source-reading structural helpers ────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUNDS_MUTATE_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "roundsMutate.ts"),
  "utf8",
);
const ROUND_TRANSITIONS_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "..", "lib", "roundTransitions.ts"),
  "utf8",
);
const ROUND_RECORD_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "..", "lib", "roundRecord.ts"),
  "utf8",
);
const ROUND_PATHS_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "..", "lib", "roundPaths.ts"),
  "utf8",
);

/** The body of one handler function, up to the next top-level construct. */
function handlerSource(src: string, name: string): string {
  const start = src.search(
    new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"),
  );
  if (start < 0) throw new Error(`handler ${name} not found`);
  const rest = src.slice(start);
  const end = rest
    .slice(1)
    .search(/^(export )?(async )?function |^\/\/ ─── |^app\.http\(/m);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

const PREAMBLE_TOKENS = [
  "getCallerIdentity(",
  "unauthorizedResponse(",
  "forbiddenResponse(",
  "isCoord(",
  "assertCanManageRound(",
  "assertManageableRound(",
  "mutationRateLimit(",
  "updateRoundsIndex(",
  "withPrivateLease",
  "withRoundAndBriefLease(",
  "mutatePureTrackEchoes(",
  "req.params",
  '"Round not found"',
  "MISSING_ROUND_ID",
];

// ─── Fixtures and invocation ──────────────────────────────────────────────────

/** Seed a round parked at `status` through the real transition handlers. */
async function seedRoundAt(
  status: RoundStatus,
  clubId = randomUUID(),
): Promise<{ round: Round; clubId: string }> {
  const club = await makeClub({ id: clubId, name: "Test Club" });
  const built = await buildRound({ state: status, organisingClub: club });
  if (status === "Locked") {
    // unlockRound's gate blocks a pending/processing PureTrack attempt; the
    // worker is not running in tests, so mark the attempt terminal.
    const pureTrackAttemptId = built.round.pureTrack?.attemptId;
    if (pureTrackAttemptId === undefined) throw new Error("round fixture has no PureTrack attemptId");
    await markPureTrackFailed(built.round.id, {
      attemptId: pureTrackAttemptId,
      error: "enqueue_failed",
    });
  }
  return { round: built.round, clubId };
}

async function bytes(path: string): Promise<Buffer> {
  return getPrivateContainer().getBlobClient(path).downloadToBuffer();
}

async function etag(path: string): Promise<string | undefined> {
  return (await getPrivateContainer().getBlobClient(path).getProperties())
    .etag;
}

/**
 * Invoke a registered handler, clearing the limiter spy AFTER fixture setup:
 * buildRound/makeUser drive real handlers that charge the limiter, so every
 * limiter-once assertion goes through here.
 * Saturated-bucket cases instead call saturateOwnBucket and then
 * invokeEvidenceHandler directly, with no clear or reset in between.
 */
async function call(
  handler: string,
  user: Pick<User, "id" | "email"> | null,
  init: {
    method?: string;
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<HttpResponseInit> {
  const req = user
    ? makeAuthRequest(user.id, user.email, init)
    : makeRequest(init);
  vi.mocked(mutationRateLimit).mockClear();
  return invoke(handler, req);
}

beforeEach(() => {
  roundWriteControl.failRoundWrites = false;
  resetAllBuckets();
});

// ─── (a) Structural: handlers delegate to applyRoundWrite ─────────────────────

describe("round write handlers delegate to applyRoundWrite (issue 277)", () => {
  it.each(["confirmRound", "cancelRound", "uncancelRound"])(
    "%s contains applyRoundWrite( and none of the preamble tokens",
    (name) => {
      const body = handlerSource(ROUNDS_MUTATE_SOURCE, name);
      expect(body).toContain("applyRoundWrite(");
      for (const token of PREAMBLE_TOKENS) {
        expect(body).not.toContain(token);
      }
    },
  );
});

// ─── (b) The ROUND_WRITES table rows ──────────────────────────────────────────

// `from`/`to` are pinned once against the shared table by
// roundWorkflowContract.test.ts; here we pin the API-only machinery beside them.
describe("ROUND_WRITES table rows carry the API-only fields (issue 277)", () => {
  it.each([
    ["confirm", { kind: "transition", lease: "round", endpoint: "confirmRound", tier: "standard" }],
    ["reopen", { kind: "transition", lease: "round", endpoint: "reopenBrief", tier: "standard" }],
    ["cancel", { kind: "transition", lease: "round", endpoint: "cancelRound", tier: "standard" }],
    ["uncancel", { kind: "transition", lease: "round", endpoint: "uncancelRound", tier: "standard" }],
  ] as const)("%s row", (name, expected) => {
    expect(writes?.[name]).toMatchObject(expected);
  });
});

// ─── (c) Single-occurrence rules in the executor module ───────────────────────

describe("roundTransitions.ts keeps the shared pieces single (issue 277)", () => {
  it.each([
    "mutationRateLimit(req, caller, spec.endpoint, spec.tier)",
    "getCallerIdentity(",
    "updateRoundsIndex(",
    '"MISSING_ROUND_ID"',
  ])("contains exactly one occurrence of %s", (needle) => {
    expect(ROUND_TRANSITIONS_SOURCE.split(needle).length - 1).toBe(1);
  });
});

// ─── (d) Behavioural baseline: admin confirm charges the limiter once ─────────

describe("round write executor behaviour (issue 277)", () => {
  it("admin confirm on a Proposed round returns 200 and charges confirmRound/standard once", async () => {
    const { round } = await seedRoundAt("Proposed");
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await call("confirmRound", user, {
      method: "POST",
      params: { id: round.id },
    });

    expect(res.status).toBe(200);
    const limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("confirmRound");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });
});

// ─── (e) createRound contract (todo 2) ────────────────────────────────────────

describe("createRound responses (issue 277)", () => {
  it("unauthenticated -> 401 UNAUTHORIZED", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const res = await call("createRound", null, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
      },
    });
    expect(res.status).toBe(401);
    expect(res.jsonBody).toEqual(UNAUTHORIZED);
  });

  it("Pilot -> 403 FORBIDDEN", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["Pilot"] });
    const res = await call("createRound", user, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
      },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("RoundsCoord with no club -> 403 FORBIDDEN with no detail", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: null });
    const res = await call("createRound", user, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
      },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("RoundsCoord of club A posting organisingClubId B -> 403 FORBIDDEN with no detail", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const clubA = randomUUID();
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA });
    const res = await call("createRound", user, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
        organisingClubId: randomUUID(),
      },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("malformed JSON -> 500 GENERIC_500", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["Admin"] });
    const req = makeAuthRequest(user.id, user.email, { method: "POST" });
    req.json = () => Promise.reject(new SyntaxError("Unexpected token"));
    vi.mocked(mutationRateLimit).mockClear();
    const res = await invoke("createRound", req);
    expect(res.status).toBe(500);
    expect(res.jsonBody).toEqual(GENERIC_500);
    void seeded;
  });

  it("Admin posting status: \"Locked\" -> 400 INVALID_STATUS", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("createRound", user, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
        status: "Locked",
      },
    });
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({
      error: "Bad Request",
      code: "INVALID_STATUS",
      detail: "Rounds must be created with status Proposed (received Locked)",
    });
  });

  it("Admin valid create -> 201 and charges createRound/standard once", async () => {
    const seeded = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("createRound", user, {
      method: "POST",
      body: {
        date: "2026-06-01",
        siteId: seeded.site.id,
        seasonYear: seeded.seasonYear,
      },
    });
    expect(res.status).toBe(201);
    const limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("createRound");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });

  it("structural: createRound passes the preamble check and contains applyRoundWrite(", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "createRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  it("structural: ROUND_WRITES.create equals its row", () => {
    expect(writes?.["create"]).toEqual({
      kind: "create",
      endpoint: "createRound",
      tier: "standard",
    });
  });
});

// ─── (f) createRound concurrency regression (todo 2 review fix) ───────────────

/**
 * A controllable deferred so the test can hold one invocation's `scope` open
 * while another runs to completion — the exact interleave that exposes shared
 * module-level hook state.
 */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createRound concurrent invocations stay isolated (issue 277)", () => {
  it("two interleaved creates each persist their OWN body, not the other's", async () => {
    // Two fixtures → two distinct existing sites (and the shared season year).
    const fixtureA = await buildRound({ seasonYear: 2026 });
    const fixtureB = await buildRound({ seasonYear: 2026 });
    const { user } = await makeUser({ roles: ["Admin"] });

    const bodyA = {
      date: "2026-06-01",
      siteId: fixtureA.site.id,
      seasonYear: fixtureA.seasonYear,
    };
    const bodyB = {
      date: "2026-07-02",
      siteId: fixtureB.site.id,
      seasonYear: fixtureB.seasonYear,
    };

    // Park A INSIDE the rate limiter — after its scope has assigned body=A but
    // before mutate reads it. The limiter is the one await between scope and
    // mutate that we can intercept (it is the wrapped mock above). We identify
    // A by a unique x-forwarded-for marker; B's limiter call passes straight
    // through. Frozen this way, B's scope overwrites the shared module-level
    // body (the bug) before A's mutate reads it — so A would build round A from
    // B's body. With per-invocation closures, A's own binding is untouched.
    const markerA = `${randomUUID()}.raceA`;
    const aInLimiter = deferred<void>();
    const releaseA = deferred<void>();
    const limiter = vi.mocked(mutationRateLimit);
    const realLimiter = limiter.getMockImplementation()!;
    limiter.mockImplementation(async (req, caller, endpoint, tier) => {
      if (req.headers.get("x-forwarded-for") === markerA) {
        aInLimiter.resolve();
        await releaseA.promise;
      }
      return realLimiter(req, caller, endpoint, tier);
    });

    try {
      const reqA = makeAuthRequest(user.id, user.email, {
        method: "POST",
        body: bodyA,
        headers: { "x-forwarded-for": markerA },
      });
      const reqB = makeAuthRequest(user.id, user.email, {
        method: "POST",
        body: bodyB,
        headers: { "x-forwarded-for": `${randomUUID()}.raceB` },
      });

      // Start A (do not await); wait until it is parked in the limiter — its
      // scope has already assigned body=A.
      const resAPromise = invoke("createRound", reqA);
      await aInLimiter.promise;
      // Run B to FULL completion while A is frozen — under the bug B's scope
      // overwrites the shared body to B.
      const resB = await invoke("createRound", reqB);
      // Release A; its mutate now reads `body`.
      releaseA.resolve();
      const resA = await resAPromise;

      expect(resB.status).toBe(201);
      expect(resA.status).toBe(201);

      const roundA = resA.jsonBody as Round;
      const roundB = resB.jsonBody as Round;
      // Each round must carry ITS OWN request's site/date — never the sibling's.
      expect(roundA.site.id).toBe(bodyA.siteId);
      expect(roundA.date).toBe(bodyA.date);
      expect(roundB.site.id).toBe(bodyB.siteId);
      expect(roundB.date).toBe(bodyB.date);
      // And the persisted blobs agree with what was returned.
      const persistedA = await readPrivateJson<Round>(`rounds/${roundA.id}.json`);
      const persistedB = await readPrivateJson<Round>(`rounds/${roundB.id}.json`);
      expect(persistedA?.site.id).toBe(bodyA.siteId);
      expect(persistedA?.date).toBe(bodyA.date);
      expect(persistedB?.site.id).toBe(bodyB.siteId);
      expect(persistedB?.date).toBe(bodyB.date);
    } finally {
      limiter.mockImplementation(realLimiter);
    }
  });
});

// ─── (g) updateRound contract (todo 3) ────────────────────────────────────────

describe("updateRound responses (issue 277)", () => {
  it("unauthenticated -> 401 UNAUTHORIZED", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const res = await call("updateRound", null, {
      method: "PUT",
      params: { id: round.id },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(401);
    expect(res.jsonBody).toEqual(UNAUTHORIZED);
  });

  it("Pilot -> 403 FORBIDDEN", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const { user } = await makeUser({ roles: ["Pilot"] });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: round.id },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("RoundsCoord of club A changing organisingClubId -> 403 FORBIDDEN with no detail", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: round.id },
      body: { organisingClubId: randomUUID() },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("Admin on a missing round -> 404 NOT_FOUND", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: randomUUID() },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual(NOT_FOUND);
  });

  it("RoundsCoord of club B on a club-A round -> 403 SCOPE_FORBIDDEN, bytes unchanged", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const before = await bytes(`rounds/${round.id}.json`);
    const clubB = randomUUID();
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubB });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: round.id },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
  });

  it("malformed JSON -> 500 GENERIC_500", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const { user } = await makeUser({ roles: ["Admin"] });
    const req = makeAuthRequest(user.id, user.email, {
      method: "PUT",
      params: { id: round.id },
    });
    req.json = () => Promise.reject(new SyntaxError("Unexpected token"));
    vi.mocked(mutationRateLimit).mockClear();
    const res = await invoke("updateRound", req);
    expect(res.status).toBe(500);
    expect(res.jsonBody).toEqual(GENERIC_500);
  });

  it("unsafe id -> 400 INVALID_BLOB_PATH (E4: 500 on unrefactored main)", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: "a@b" },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual(INVALID_BLOB_PATH);
  });

  it("Admin valid update -> 200 and charges updateRound/standard once", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Proposed", clubA);
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("updateRound", user, {
      method: "PUT",
      params: { id: round.id },
      body: { maxTeams: 4 },
    });
    expect(res.status).toBe(200);
    expect((res.jsonBody as Round).maxTeams).toBe(4);
    const limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("updateRound");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });

  it("structural: updateRound passes the preamble check and contains applyRoundWrite(", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "updateRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  it("structural: ROUND_WRITES.update equals its row", () => {
    expect(writes?.["update"]).toEqual({
      kind: "edit",
      lease: "round",
      endpoint: "updateRound",
      tier: "standard",
    });
  });
});

// ─── (h) reopenBrief dryRun preview contract (todo 4) ─────────────────────────

describe("reopenBrief dryRun preview (issue 277)", () => {
  it("unauthenticated -> 401 UNAUTHORIZED", async () => {
    const { round } = await seedRoundAt("BriefComplete");
    const res = await call("reopenBrief", null, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });
    expect(res.status).toBe(401);
    expect(res.jsonBody).toEqual(UNAUTHORIZED);
  });

  it("Pilot -> 403 FORBIDDEN", async () => {
    const { round } = await seedRoundAt("BriefComplete");
    const { user } = await makeUser({ roles: ["Pilot"] });
    const res = await call("reopenBrief", user, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("Admin on a missing round -> 404 NOT_FOUND", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("reopenBrief", user, {
      method: "POST",
      params: { id: randomUUID() },
      query: { dryRun: "true" },
    });
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual(NOT_FOUND);
  });

  it("RoundsCoord of club B on a club-A BriefComplete round -> 403 SCOPE_FORBIDDEN", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("BriefComplete", clubA);
    const clubB = randomUUID();
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubB });
    const res = await call("reopenBrief", user, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
  });

  it("saturated own bucket: cross-club coord still gets 403, never 429", async () => {
    // Reproduces the ordering coverage the deleted issue8EvidenceCoarseCases.ts
    // dryRun row gave, in the coord-SCOPE shape: the preview's scope check must
    // resolve BEFORE the limiter, so a saturated bucket cannot flip a forbidden
    // caller to 429. The row literal is NOT added to any evidence file — the
    // literal call site it used to pin (roundsMutate.ts's own
    // mutationRateLimit("reopenBrief", ...)) is gone, and the real path's
    // ordering stays covered by issue8EvidenceScopedCases.ts's reopenBrief row.
    const context = {
      forbidden: await crossClubCoord(),
      request: {
        method: "POST",
        params: { id: (await roundForOtherClub("BriefComplete")).id },
        query: { dryRun: "true" },
      },
    };
    const row: CallSiteCase = {
      file: "roundTransitions.ts",
      handler: "reopenBrief",
      endpoint: "reopenBrief",
      tier: "standard",
      forbiddenKind: "coord-scope",
      setup: () => Promise.resolve(context),
    };
    resetAllBuckets();
    await saturateOwnBucket(row, context);
    const res = await invokeEvidenceHandler(
      "reopenBrief",
      makeEvidenceRequest(context.forbidden, context.request),
    );
    expect(res.status).toBe(403);
    expect((res.jsonBody as { code?: string } | undefined)?.code).toBe(
      "FORBIDDEN",
    );
    expect(retryAfter(res)).toBeUndefined();
  });

  it("Admin preview -> 200 { invalidatedSignatureCount: 0 }, round and brief ETags unchanged", async () => {
    const { round } = await seedRoundAt("BriefComplete");
    const roundEtagBefore = await etag(`rounds/${round.id}.json`);
    const briefEtagBefore = await etag(`round-briefs/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await call("reopenBrief", user, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ invalidatedSignatureCount: 0 });
    expect(await etag(`rounds/${round.id}.json`)).toBe(roundEtagBefore);
    expect(await etag(`round-briefs/${round.id}.json`)).toBe(briefEtagBefore);
  });

  it("unsafe id -> 400 INVALID_BLOB_PATH (E4: 500 on the pre-executor dryRun branch)", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("reopenBrief", user, {
      method: "POST",
      params: { id: "a@b" },
      query: { dryRun: "true" },
    });
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual(INVALID_BLOB_PATH);
  });

  it("charges reopenBrief/standard once for the preview and once for the real reopen", async () => {
    const { round } = await seedRoundAt("BriefComplete");
    const { user } = await makeUser({ roles: ["Admin"] });

    const preview = await call("reopenBrief", user, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });
    expect(preview.status).toBe(200);
    let limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("reopenBrief");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");

    const real = await call("reopenBrief", user, {
      method: "POST",
      params: { id: round.id },
    });
    expect(real.status).toBe(200);
    limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("reopenBrief");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });

  it("structural: reopenBrief passes the preamble check and contains applyRoundWrite(", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "reopenBrief");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });
});

// ─── (i) briefCompleteRound contract (todo 5) ─────────────────────────────────
// Every case runs for BOTH the real path and the ?dryRun=true preview — the two
// share the unleased preamble (auth, scope, limiter, from-gate, brief-exists
// gate) and must reject identically.

describe("briefCompleteRound responses (issue 277)", () => {
  const QUERY_VARIANTS = [
    ["real", {}],
    ["preview", { dryRun: "true" }],
  ] as const;

  it.each(QUERY_VARIANTS)("unauthenticated -> 401 UNAUTHORIZED (%s)", async (_label, query) => {
    const { round } = await seedRoundAt("Confirmed");
    const res = await call("briefCompleteRound", null, {
      method: "POST",
      params: { id: round.id },
      query,
    });
    expect(res.status).toBe(401);
    expect(res.jsonBody).toEqual(UNAUTHORIZED);
  });

  it.each(QUERY_VARIANTS)("Pilot -> 403 FORBIDDEN (%s)", async (_label, query) => {
    const { round } = await seedRoundAt("Confirmed");
    const { user } = await makeUser({ roles: ["Pilot"] });
    const res = await call("briefCompleteRound", user, {
      method: "POST",
      params: { id: round.id },
      query,
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it.each(QUERY_VARIANTS)("Admin on a missing round -> 404 NOT_FOUND (%s)", async (_label, query) => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("briefCompleteRound", user, {
      method: "POST",
      params: { id: randomUUID() },
      query,
    });
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual(NOT_FOUND);
  });

  it.each(QUERY_VARIANTS)(
    "RoundsCoord of club B on a club-A round -> 403 SCOPE_FORBIDDEN, round and brief bytes unchanged (%s)",
    async (_label, query) => {
      const clubA = randomUUID();
      const { round } = await seedRoundAt("Confirmed", clubA);
      const roundBefore = await bytes(`rounds/${round.id}.json`);
      const briefBefore = await bytes(`round-briefs/${round.id}.json`);
      const clubB = randomUUID();
      const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubB });
      const res = await call("briefCompleteRound", user, {
        method: "POST",
        params: { id: round.id },
        query,
      });
      expect(res.status).toBe(403);
      expect(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
      expect(await bytes(`rounds/${round.id}.json`)).toEqual(roundBefore);
      expect(await bytes(`round-briefs/${round.id}.json`)).toEqual(briefBefore);
    },
  );

  it("saturated own bucket: cross-club coord preview still gets 403, never 429", async () => {
    // Same shape as todo 4's reopen-preview case: the preview's scope check must
    // resolve BEFORE the limiter. Hand-built local CallSiteCase — never added to
    // an evidence file (the scoped issue8EvidenceScopedCases.ts row covers the
    // real path's ordering).
    const context = {
      forbidden: await crossClubCoord(),
      request: {
        method: "POST",
        params: { id: (await roundForOtherClub("Confirmed")).id },
        query: { dryRun: "true" },
      },
    };
    const row: CallSiteCase = {
      file: "roundTransitions.ts",
      handler: "briefCompleteRound",
      endpoint: "briefCompleteRound",
      tier: "standard",
      forbiddenKind: "coord-scope",
      setup: () => Promise.resolve(context),
    };
    resetAllBuckets();
    await saturateOwnBucket(row, context);
    const res = await invokeEvidenceHandler(
      "briefCompleteRound",
      makeEvidenceRequest(context.forbidden, context.request),
    );
    expect(res.status).toBe(403);
    expect((res.jsonBody as { code?: string } | undefined)?.code).toBe(
      "FORBIDDEN",
    );
    expect(retryAfter(res)).toBeUndefined();
  });

  it("Admin preview -> 200 { invalidatedSignatureCount: 0 }, round and brief ETags unchanged", async () => {
    const { round } = await seedRoundAt("Confirmed");
    const roundEtagBefore = await etag(`rounds/${round.id}.json`);
    const briefEtagBefore = await etag(`round-briefs/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await call("briefCompleteRound", user, {
      method: "POST",
      params: { id: round.id },
      query: { dryRun: "true" },
    });

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ invalidatedSignatureCount: 0 });
    expect(await etag(`rounds/${round.id}.json`)).toBe(roundEtagBefore);
    expect(await etag(`round-briefs/${round.id}.json`)).toBe(briefEtagBefore);
  });

  it.each(QUERY_VARIANTS)("unsafe id -> 400 INVALID_BLOB_PATH (E4) (%s)", async (_label, query) => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("briefCompleteRound", user, {
      method: "POST",
      params: { id: "a@b" },
      query,
    });
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual(INVALID_BLOB_PATH);
  });

  it.each(QUERY_VARIANTS)("charges briefCompleteRound/standard once (%s)", async (_label, query) => {
    const { round } = await seedRoundAt("Confirmed");
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("briefCompleteRound", user, {
      method: "POST",
      params: { id: round.id },
      query,
    });
    expect(res.status).toBe(200);
    const limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("briefCompleteRound");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });

  it("structural: briefCompleteRound passes the preamble check and contains applyRoundWrite(", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "briefCompleteRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  it("structural: ROUND_WRITES.briefComplete equals its row", () => {
    expect(writes?.["briefComplete"]).toEqual({
      kind: "transition",
      from: ["Confirmed"],
      to: "BriefComplete",
      lease: "roundAndBrief",
      endpoint: "briefCompleteRound",
      tier: "standard",
    });
  });
});

// ─── (j) unlockRound contract (todo 6) ────────────────────────────────────────
// The `pureTrackEchoes` strategy delegates the lease/read/clone/write/rollback
// lifecycle to `mutatePureTrackEchoes` (lib/puretrackStatus.ts:149-195): the
// ONLY status check is the `assertFrom` INSIDE its callback (no pre-lease
// gate), and the call sits OUTSIDE the executor's translateStorageError so an
// injected round-write failure reaches withErrorHandler's generic catch-all
// with the LOWERCASE "Internal server error" body, never the capital-S
// HttpError shape.

describe("unlockRound responses (issue 277)", () => {
  it("unauthenticated -> 401 UNAUTHORIZED", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Locked", clubA);
    const res = await call("unlockRound", null, {
      method: "POST",
      params: { id: round.id },
    });
    expect(res.status).toBe(401);
    expect(res.jsonBody).toEqual(UNAUTHORIZED);
  });

  it("Pilot -> 403 FORBIDDEN", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Locked", clubA);
    const { user } = await makeUser({ roles: ["Pilot"] });
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id: round.id },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
  });

  it("RoundsCoord of club B on a club-A round -> 403 SCOPE_FORBIDDEN, round and brief bytes unchanged", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Locked", clubA);
    const roundBefore = await bytes(`rounds/${round.id}.json`);
    const briefBefore = await bytes(`round-briefs/${round.id}.json`);
    const clubB = randomUUID();
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubB });
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id: round.id },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(SCOPE_FORBIDDEN);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(roundBefore);
    expect(await bytes(`round-briefs/${round.id}.json`)).toEqual(briefBefore);
  });

  it("Admin on a missing round -> 404 NOT_FOUND and creates no placeholder brief", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const id = randomUUID();
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id },
    });
    expect(res.status).toBe(404);
    expect(res.jsonBody).toEqual(NOT_FOUND);
    // The unleased pre-read 404s BEFORE mutatePureTrackEchoes runs, so its
    // ensureBriefExists never gets the chance to placeholder-create one.
    expect(await privateBlobExists(`round-briefs/${id}.json`)).toBe(false);
  });

  it("injected round write failure -> 500 GENERIC_500 (the lowercase generic catch-all)", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Locked", clubA);
    const { user } = await makeUser({ roles: ["Admin"] });
    roundWriteControl.failRoundWrites = true;
    try {
      const res = await call("unlockRound", user, {
        method: "POST",
        params: { id: round.id },
      });
      expect(res.status).toBe(500);
      // mutatePureTrackEchoes sits OUTSIDE translateStorageError, so its plain
      // (non-HttpError) failure must reach withErrorHandler's generic catch-all
      // unchanged — "Internal server error", NOT the HttpError "Internal Server
      // Error" shape. Wrapping the call would flip this byte (the todo 6
      // falsification probe).
      expect(res.jsonBody).toEqual(GENERIC_500);
    } finally {
      roundWriteControl.failRoundWrites = false;
    }
  });

  it("unsafe id -> 400 INVALID_BLOB_PATH (E4: 500 via assertManageableRound's catch-all on the old handler)", async () => {
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id: "a@b" },
    });
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual(INVALID_BLOB_PATH);
  });

  it("Admin unlock on a Locked round -> 200 Confirmed and charges unlockRound/standard once", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Locked", clubA);
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id: round.id },
    });
    expect(res.status).toBe(200);
    expect((res.jsonBody as Round).status).toBe("Confirmed");
    expect((res.jsonBody as Round).isLocked).toBe(false);
    const limiter = vi.mocked(mutationRateLimit);
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter.mock.calls[0]?.[2]).toBe("unlockRound");
    expect(limiter.mock.calls[0]?.[3]).toBe("standard");
  });

  it("a Confirmed round -> 409 CONFLICT and no republish", async () => {
    const clubA = randomUUID();
    const { round } = await seedRoundAt("Confirmed", clubA);
    const { user } = await makeUser({ roles: ["Admin"] });
    const res = await call("unlockRound", user, {
      method: "POST",
      params: { id: round.id },
    });
    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "CONFLICT",
      detail: "Expected status Locked, got Confirmed",
    });
    expect((await readPrivateJson<Round>(`rounds/${round.id}.json`))?.status).toBe(
      "Confirmed",
    );
  });

  it("structural: unlockRound passes the preamble check and contains applyRoundWrite(", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "unlockRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  it("structural: assertManageableRound is gone from roundsMutate.ts", () => {
    expect(ROUNDS_MUTATE_SOURCE).not.toContain("assertManageableRound");
  });

  it("structural: ROUND_WRITES has exactly the ten keys", () => {
    expect(Object.keys(writes ?? {}).sort()).toEqual([
      "briefComplete",
      "cancel",
      "complete",
      "confirm",
      "create",
      "lock",
      "reopen",
      "uncancel",
      "unlock",
      "update",
    ]);
  });
});

// ─── (k) lockRound on the round write table (issue 275, red-first) ────────────

describe("lockRound on the round write table (issue 275)", () => {
  it("k1 ROUND_WRITES.lock equals its row, persistFailure included", () => {
    expect(writes?.["lock"]).toEqual({
      kind: "transition",
      from: ["BriefComplete"],
      to: "Locked",
      lease: "roundAndBriefRollback",
      endpoint: "lockRound",
      tier: "heavy",
      persistFailure: {
        code: "BRIEF_PERSIST_FAILED",
        detail:
          "Failed to persist the brief while locking — the round remains BriefComplete; reopen and re-complete before retrying the lock",
      },
    });
  });

  it("k2 lockRound delegates to applyRoundWrite and holds no preamble tokens", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "lockRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  it("k3 roundsMutate.ts holds none of lock's lease or rollback code", () => {
    expect(ROUNDS_MUTATE_SOURCE).not.toContain("withRoundAndBriefLease(");
    expect(ROUNDS_MUTATE_SOURCE).not.toContain("downloadToBuffer");
    expect(ROUNDS_MUTATE_SOURCE).not.toContain("crossBlobReconcileRequired");
  });

  it("k4 roundRecord.ts contains exactly one puretrack.crossBlobReconcileRequired (issue 282)", () => {
    expect(
      ROUND_RECORD_SOURCE.split('"puretrack.crossBlobReconcileRequired"')
        .length - 1,
    ).toBe(1);
  });
});

// ─── (m) completeRound on the round write table (issue 276, red-first) ───────

describe("completeRound on the round write table (issue 276)", () => {
  it("m1 ROUND_WRITES.complete equals its row", () => {
    expect(writes?.["complete"]).toEqual({
      kind: "transition",
      from: ["Locked"],
      to: "Complete",
      lease: "roundRenewing",
      endpoint: "completeRound",
      tier: "heavy",
    });
  });

  it("m2 completeRound delegates to applyRoundWrite and holds no preamble tokens", () => {
    const body = handlerSource(ROUNDS_MUTATE_SOURCE, "completeRound");
    expect(body).toContain("applyRoundWrite(");
    for (const token of PREAMBLE_TOKENS) {
      expect(body).not.toContain(token);
    }
  });

  // With all ten writes on the table, roundsMutate.ts holds hooks and helpers
  // only, so no round-write preamble may reappear anywhere in it.
  it("m3 roundsMutate.ts holds no round-write preamble at all", () => {
    for (const token of PREAMBLE_TOKENS) {
      expect(ROUNDS_MUTATE_SOURCE).not.toContain(token);
    }
    expect(ROUNDS_MUTATE_SOURCE).not.toContain(
      "Round must be Locked to complete",
    );
  });

  it("m4 roundRecord.ts contains exactly one withPrivateLeaseRenewing( (issue 282)", () => {
    expect(
      ROUND_RECORD_SOURCE.split("withPrivateLeaseRenewing(").length - 1,
    ).toBe(1);
  });
});

// ─── (n) The round record owns storage (issue 282) ───────────────────────────

describe("roundRecord.ts owns the round's storage (issue 282)", () => {
  it.each([
    '"Round not found"',
    '"puretrack.crossBlobReconcileRequired"',
    "withPrivateLeaseRenewing(",
    "withPrivateLease(",
    "mutatePureTrackEchoes(",
  ])("n1 roundRecord.ts contains exactly one occurrence of %s", (needle) => {
    expect(ROUND_RECORD_SOURCE.split(needle).length - 1).toBe(1);
  });

  it.each(["`rounds/${", "`round-briefs/${"])(
    "n1 roundPaths.ts contains exactly one occurrence of %s",
    (needle) => {
      expect(ROUND_PATHS_SOURCE.split(needle).length - 1).toBe(1);
    },
  );

  it("n2 roundRecord.ts never imports the executor", () => {
    expect(ROUND_RECORD_SOURCE).not.toContain("roundTransitions");
  });

  it.each([
    '"Round not found"',
    '"puretrack.crossBlobReconcileRequired"',
    "withPrivateLease(",
    "withPrivateLeaseRenewing(",
    "withRoundAndBriefLease(",
    "mutatePureTrackEchoes(",
    "readJson(",
    "writePrivateJson(",
    "getPrivateBlobClient(",
    "getPrivateBlockBlobClient(",
    "downloadToBuffer",
    "`rounds/${",
    "`round-briefs/${",
    'from "./blob.js"',
    'from "./blobJson.js"',
    'from "./puretrackStatus.js"',
    'from "./telemetry.js"',
    'from "@bccweb/schemas"',
    "statusCode",
  ])("n3 roundTransitions.ts contains no %s", (needle) => {
    expect(ROUND_TRANSITIONS_SOURCE).not.toContain(needle);
  });

  it("n4 roundTransitions.ts reads and writes rounds only through roundRecord.ts", () => {
    expect(ROUND_TRANSITIONS_SOURCE).toContain('from "./roundRecord.js"');
  });
});

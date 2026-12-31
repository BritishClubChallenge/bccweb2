// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * API ↔ shared-workflow-table contract (issue #278).
 *
 * The shared table `@bccweb/types` `ROUND_WORKFLOW` is the single source of
 * truth for the eight transition actions' `from`/`to` and their URL path
 * segment. This file pins that:
 *
 *  - structurally, `ROUND_WRITES` transition rows carry the shared `from`/`to`
 *    and `roundTransitions.ts`/`roundsMutate.ts` derive rather than re-list
 *    them; and
 *  - behaviourally, every action × status pair gates exactly as the shared row
 *    says — checked by the exact 409 detail, never by `code === "CONFLICT"`
 *    alone (create/update also emit that code).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpResponseInit } from "@azure/functions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ROUND_STATUSES,
  ROUND_WORKFLOW,
  ROUND_WORKFLOW_ACTIONS,
  type Round,
  type RoundSummary,
  type RoundStatus,
  type RoundWorkflowAction,
  type User,
} from "@bccweb/types";
import { invoke, makeAuthRequest } from "../../__tests__/helpers/api.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";
import {
  ROUND_WRITES,
  expectedStatusDetail,
} from "../../lib/roundTransitions.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import {
  makeUser,
  readPrivateJson,
  readPublicJson,
} from "../../__tests__/helpers/seed.js";
import "../roundsMutate.js";

// ─── Source reading ───────────────────────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUNDS_MUTATE_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "roundsMutate.ts"),
  "utf8",
);
const ROUND_TRANSITIONS_SOURCE = await fs.readFile(
  path.resolve(HERE, "..", "..", "lib", "roundTransitions.ts"),
  "utf8",
);

/** Strip comments so a future doc comment cannot trip a source-text pin. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * The `app.http(...)` registration sequence at the foot of roundsMutate.ts. The
 * structural route assertion is scoped HERE, not the whole file: the module
 * header legitimately lists the endpoint paths as human-readable documentation,
 * so a whole-file scan would flag the docblock rather than a drift.
 */
const REGISTRATION_BLOCK = ROUNDS_MUTATE_SOURCE.slice(
  ROUNDS_MUTATE_SOURCE.indexOf("// ─── Registration"),
);

function transitionRow(action: RoundWorkflowAction): {
  from: readonly RoundStatus[];
  to: RoundStatus;
} {
  const spec = ROUND_WRITES[action];
  if (spec.kind !== "transition") {
    throw new Error(`ROUND_WRITES.${action} is not a transition row`);
  }
  return spec;
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

async function readRound(id: string): Promise<Round> {
  const round = await readPrivateJson<Round>(`rounds/${id}.json`);
  if (!round) throw new Error(`Round ${id} missing`);
  return round;
}

/** Seed a round parked at `status` through the real transition handlers. */
async function seedRoundAt(status: RoundStatus): Promise<Round> {
  const built = await buildRound({ state: status });
  return built.round;
}

function post(
  user: Pick<User, "id" | "email">,
  handler: string,
  params: Record<string, string>,
): Promise<HttpResponseInit> {
  return invoke(handler, makeAuthRequest(user.id, user.email, { method: "POST", params }));
}

function body(res: HttpResponseInit): { code?: string; detail?: string } {
  return (res.jsonBody ?? {}) as { code?: string; detail?: string };
}

const MATRIX = ROUND_WORKFLOW_ACTIONS.flatMap((action) =>
  ROUND_STATUSES.map((from) => ({
    action,
    from,
    legal: ROUND_WORKFLOW[action].from.includes(from),
  })),
);

const CELLS = MATRIX.map(
  (cell) => [`${cell.action} from ${cell.from}`, cell.action, cell.from, cell.legal] as const,
);

// ─── Structural: one source of truth ──────────────────────────────────────────

describe("round workflow contract — structural (issue 278)", () => {
  it("ROUND_WRITES transition keys are exactly the shared action list", () => {
    const transitionKeys = Object.entries(ROUND_WRITES)
      .filter(([, spec]) => spec.kind === "transition")
      .map(([key]) => key)
      .sort();
    expect(transitionKeys).toEqual([...ROUND_WORKFLOW_ACTIONS].sort());
  });

  it.each(ROUND_WORKFLOW_ACTIONS)(
    "ROUND_WRITES.%s from/to equal the shared row",
    (action) => {
      const row = transitionRow(action);
      expect(row.from).toEqual(ROUND_WORKFLOW[action].from);
      expect(row.to).toBe(ROUND_WORKFLOW[action].to);
    },
  );

  it("roundTransitions.ts imports ROUND_WORKFLOW and re-lists no transition from array", () => {
    expect(ROUND_TRANSITIONS_SOURCE).toContain("ROUND_WORKFLOW");
    expect(ROUND_TRANSITIONS_SOURCE).toContain("@bccweb/types");
    // No literal `from: ["..."]` for any of the eight transitions. Comments are
    // stripped first so a future doc comment cannot trip this source-text pin.
    expect(stripComments(ROUND_TRANSITIONS_SOURCE)).not.toMatch(/from:\s*\[/);
  });

  it("roundsMutate.ts registration block derives every transition route from ROUND_WORKFLOW", () => {
    expect(REGISTRATION_BLOCK.length).toBeGreaterThan(0);
    for (const action of ROUND_WORKFLOW_ACTIONS) {
      expect(REGISTRATION_BLOCK).toContain(`ROUND_WORKFLOW.${action}.segment`);
      // The old hand-written route literal must not survive.
      expect(REGISTRATION_BLOCK).not.toContain(
        `route: "rounds/{id}/${ROUND_WORKFLOW[action].segment}"`,
      );
    }
  });
});

// ─── Behavioural: the 8 × 6 status-gate matrix ────────────────────────────────

describe("round workflow contract — status gates (issue 278)", () => {
  beforeEach(() => resetAllBuckets());

  it("covers all 8 actions × 6 statuses = 48 cells", () => {
    expect(MATRIX).toHaveLength(48);
    expect(MATRIX.filter((cell) => cell.legal)).toHaveLength(
      ROUND_WORKFLOW_ACTIONS.reduce((n, a) => n + ROUND_WORKFLOW[a].from.length, 0),
    );
    expect(MATRIX.filter((cell) => cell.legal)).toHaveLength(9);
    expect(MATRIX.filter((cell) => !cell.legal)).toHaveLength(39);
  });

  it("covers the #285 illegal pair groups", () => {
    const titles = new Set(CELLS.map(([title]) => title));
    for (const status of ROUND_STATUSES.filter((s) => s !== "Proposed")) {
      expect(titles.has(`confirm from ${status}`)).toBe(true);
    }
    for (const status of ROUND_STATUSES.filter((s) => s !== "Locked")) {
      expect(titles.has(`unlock from ${status}`)).toBe(true);
    }
    for (const status of ROUND_STATUSES.filter((s) => s !== "Confirmed")) {
      expect(titles.has(`briefComplete from ${status}`)).toBe(true);
    }
    for (const status of ROUND_STATUSES.filter((s) => s !== "Cancelled")) {
      expect(titles.has(`uncancel from ${status}`)).toBe(true);
    }
  });

  it.each(CELLS)(
    "%s: gate %s according to the shared row",
    async (_title, action, from, legal) => {
      const round = await seedRoundAt(from);
      const { user } = await makeUser({ roles: ["Admin"] });
      const expectedDetail = expectedStatusDetail(ROUND_WORKFLOW[action].from, from);

      if (legal) {
        const res = await post(user, ROUND_WRITES[action].endpoint, { id: round.id });
        // The status gate must NOT fire. A legal cell may still fail a LATER gate
        // (BRIEF_REQUIRED, PURETRACK_IN_PROGRESS, missing signatures, a 500) —
        // its detail differs from the status gate's, so this is the precise check.
        expect(body(res).detail).not.toBe(expectedDetail);
      } else {
        const roundBefore = await readRound(round.id);
        const briefPath = `round-briefs/${round.id}.json`;
        const briefBefore = await getPrivateContainer()
          .getBlobClient(briefPath)
          .downloadToBuffer();
        const indexBefore = await readPublicJson<RoundSummary[]>("rounds.json");

        const res = await post(user, ROUND_WRITES[action].endpoint, { id: round.id });

        expect(res.status).toBe(409);
        expect(body(res).code).toBe("CONFLICT");
        expect(body(res).detail).toBe(expectedDetail);
        expect(await readRound(round.id)).toEqual(roundBefore);
        expect(
          await getPrivateContainer().getBlobClient(briefPath).downloadToBuffer(),
        ).toEqual(briefBefore);
        expect(await readPublicJson<RoundSummary[]>("rounds.json")).toEqual(indexBefore);
      }
    },
  );
});

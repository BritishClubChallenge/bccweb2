// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Structural gate for the round store: the round record (`lib/roundRecord.ts`)
 * and its path leaf (`lib/roundPaths.ts`) own round storage access, and the
 * round brief module (`lib/roundBrief.ts`) owns the brief blob's reads. Rows
 * (a) and (c) are zero-allowlist properties (the owner pair is excluded): no
 * non-owner module builds a round path or lists with a literal round prefix.
 * Rows (b), (d), (e) and (f) are exact membership sets (one loader, the leaf's
 * importers, the one prefix consumer, the one brief reader) that must never
 * grow, so a non-owner module that reaches round storage directly fails the
 * build. Set equality (not `toContain`) keeps the gate exact and makes any
 * intentional ownership change a deliberate edit here.
 *
 * Known limit: these rows cannot catch a fully obfuscated path
 * (`["rounds", id + ".json"].join("/")`) or a new raw-container round access;
 * that is why row (d) pins the leaf's importers too. Do not chase it with more
 * regexes.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "..");

/** The record and its path leaf are the owners; the gate never counts them. */
const OWNERS = new Set(["lib/roundRecord.ts", "lib/roundPaths.ts"]);

/**
 * Every non-test `.ts` source under `apps/api/src`, keyed by src-relative path.
 * `includeOwners` keeps the round owners in the map for the rows that are not
 * about round-path ownership (e.g. the brief-read row), so they cannot hide a
 * regression behind their exclusion from the round-only rows.
 */
async function nonTestSources(includeOwners = false): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__") continue;
        await walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const rel = path.relative(SRC, full).split(path.sep).join("/");
        if (!includeOwners && OWNERS.has(rel)) continue;
        sources.set(rel, await fs.readFile(full, "utf8"));
      }
    }
  }
  await walk(SRC);
  return sources;
}

const SOURCES = await nonTestSources();
const ALL_SOURCES = await nonTestSources(true);

function filesMatchingIn(sources: Map<string, string>, pattern: RegExp): string[] {
  const matched: string[] = [];
  for (const [rel, source] of sources) {
    if (pattern.test(source)) matched.push(rel);
  }
  return matched.sort();
}

function filesMatching(pattern: RegExp): string[] {
  const matched: string[] = [];
  for (const [rel, source] of SOURCES) {
    if (pattern.test(source)) matched.push(rel);
  }
  return matched.sort();
}

function filesMatchingAny(patterns: RegExp[]): string[] {
  const matched: string[] = [];
  for (const [rel, source] of SOURCES) {
    if (patterns.some((pattern) => pattern.test(source))) matched.push(rel);
  }
  return matched.sort();
}

/**
 * Row (a) patterns: the round path is built by a template literal, a complete
 * quoted prefix (optionally concatenated with the id), or a quoted static
 * segment that starts with `rounds/` and a concrete file name. A route
 * template like `route: "rounds/{id}"` is NOT a path and must not match — the
 * self-test below pins both directions.
 */
const ROUND_PATH_PATTERNS: RegExp[] = [
  /`rounds\/\$\{/,
  /["'`]rounds\/["'`]/,
  /["'`]rounds\/["'`]\s*\+/,
  /["'`]rounds\/[A-Za-z0-9._-]+/,
];

describe("round store migration gate (issue #283, zero-allowlist in #284)", () => {
  it("(a) no non-owner module builds a round-path literal", () => {
    // The round RECORD and its path leaf are excluded above; every round path
    // is obtained from `roundPath(id)` in the leaf.
    expect(filesMatchingAny(ROUND_PATH_PATTERNS)).toEqual([]);
  });

  it("(a) self-test: a route template like round id does not match row (a)", () => {
    const routeSource = 'const route = "rounds/{id}";';
    for (const pattern of ROUND_PATH_PATTERNS) {
      expect(pattern.test(routeSource)).toBe(false);
    }
  });

  it.each([
    'const p = "rounds/round-1.json";',
    'const p = "rounds/round-" + id + ".json";',
    'const p = `rounds/round-${id}.json`;',
    'const p = "rounds/" + id + ".json";',
  ])("(a) self-test: %j does match row (a)", (source) => {
    expect(ROUND_PATH_PATTERNS.some((pattern) => pattern.test(source))).toBe(true);
  });

  it("(b) private round-loader owners match the settled allowlist", () => {
    // The seven non-translator loaders disappeared in batch A; the list ends at
    // `roundTransitions.ts`, the executor's error translator.
    expect(
      filesMatching(
        /(?:export\s+)?(?:async\s+)?function\s+(readRound|loadRound|readRoundOr404|readRoundTranslated|readRegistrationRound|readRoundSeasonYear)\s*\(/,
      ),
    ).toEqual([
      "lib/roundTransitions.ts",
    ]);
  });

  it("(c) no non-owner module lists with a literal round prefix", () => {
    // Only the quoted literal is forbidden; `prefix: roundsPrefix()` in
    // `functions/puretrack.ts` is allowed and is accounted for by row (d).
    expect(filesMatching(/prefix:\s*["'`]rounds\/["'`]/)).toEqual([]);
  });

  it("(d) roundPaths.js importers match the settled allowlist", () => {
    // A literal-only check could be bypassed by importing `roundPath(id)` from
    // the leaf instead of building the template; pin every importer (the record
    // itself is an OWNER and excluded). Set equality: the set must never grow.
    // Single-quoted, backticked and dynamic imports (`./roundPaths.js`) count too.
    expect(filesMatching(/["'`][^"'`]*roundPaths\.js["'`]/)).toEqual([
      "functions/brief.ts",
      "functions/puretrack.ts",
      "functions/roundsMutate.ts",
      "lib/briefPdf.ts",
      "lib/puretrackStatus.ts",
      "lib/recordTransaction.ts",
      "lib/roundBrief.ts",
    ]);
  });

  it("(e) roundsPrefix() consumers match the settled allowlist", () => {
    // Row (d) pins the importers, not the symbols: the existing `puretrack.ts`
    // exception could otherwise concatenate the prefix into an unvalidated
    // round path (e.g. `roundsPrefix() + id + ".json"`) without tripping any
    // row. Only the listing may consume the prefix.
    expect(filesMatching(/roundsPrefix\b/)).toEqual([
      "functions/puretrack.ts",
    ]);
  });

  it("(f) brief-blob reads are owned by lib/roundBrief.ts", () => {
    // Every round-brief read funnels through the brief module's read
    // primitives; a `readJson` of a BriefSchema blob anywhere else is a new
    // brief read that bypassed it. The pattern spans newlines and arbitrary
    // argument nesting (a client argument can itself call a path builder).
    // Scanned over ALL_SOURCES: the round owners are excluded from the
    // round-path rows, and `roundRecord.ts` used to hold one of these reads.
    expect(
      filesMatchingIn(ALL_SOURCES, /readJson\([^;]*?BriefSchema/s),
    ).toEqual(["lib/roundBrief.ts"]);
  });
});

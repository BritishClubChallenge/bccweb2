// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Structural guard for issue #283: the round record (`lib/roundRecord.ts`) and
 * its path leaf (`lib/roundPaths.ts`) own round storage access. Each allowlist
 * below is the exact set of non-test modules that still reach round blobs
 * directly; it shrinks in batches A–E as each owner migrates onto the record
 * and must never grow. Set equality (not `toContain`) keeps the guard green on
 * the base and makes every batch removal a deliberate edit here.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "..");

/** The record and its path leaf are the owners; the guard never counts them. */
const OWNERS = new Set(["lib/roundRecord.ts", "lib/roundPaths.ts"]);

/** Every non-test `.ts` source under `apps/api/src`, keyed by src-relative path. */
async function nonTestSources(): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__") continue;
        await walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const rel = path.relative(SRC, full).split(path.sep).join("/");
        if (OWNERS.has(rel)) continue;
        sources.set(rel, await fs.readFile(full, "utf8"));
      }
    }
  }
  await walk(SRC);
  return sources;
}

const SOURCES = await nonTestSources();

function filesMatching(pattern: RegExp): string[] {
  const matched: string[] = [];
  for (const [rel, source] of SOURCES) {
    if (pattern.test(source)) matched.push(rel);
  }
  return matched.sort();
}

describe("round store migration guard (issue #283)", () => {
  it("(a) round-path literal owners match the shrinking allowlist", () => {
    // Shrinks to the justified entries (`roundsMutate.ts` create-write) by
    // batch E.
    expect(filesMatching(/`rounds\/\$\{/)).toEqual([
      "functions/admin.ts",
      "functions/brief.ts",
      "functions/briefPdf.ts",
      "functions/flights.ts",
      "functions/igc.ts",
      "functions/igcValidationWorker.ts",
      "functions/manualFlight.ts",
      "functions/puretrack.ts",
      "functions/puretrackGroups.ts",
      "functions/rescoreRound.ts",
      "functions/rescoreWorker.ts",
      "functions/roundRegistration.ts",
      "functions/roundRegistrationData.ts",
      "functions/roundUnregistration.ts",
      "functions/rounds.ts",
      "functions/roundsMutate.ts",
      "functions/seasonClubs.ts",
      "functions/signatures.ts",
      "functions/teams.ts",
      "functions/teamsCaptain.ts",
      "lib/blob.ts",
      "lib/briefPdf.ts",
      "lib/puretrackStatus.ts",
      "lib/recompute.ts",
      "lib/signTofly/reflect.ts",
    ]);
  });

  it("(b) private round-loader owners match the shrinking allowlist", () => {
    // The seven non-translator loaders disappear in batch A; the list ends at
    // `roundTransitions.ts`, the executor's error translator.
    expect(
      filesMatching(
        /(?:export\s+)?(?:async\s+)?function\s+(readRound|loadRound|readRoundOr404|readRoundTranslated|readRegistrationRound|readRoundSeasonYear)\s*\(/,
      ),
    ).toEqual([
      "functions/igcValidationWorker.ts",
      "functions/puretrackGroups.ts",
      "functions/rescoreWorker.ts",
      "functions/roundRegistrationData.ts",
      "functions/signatures.ts",
      "functions/teams.ts",
      "lib/flightHelpers.ts",
      "lib/roundTransitions.ts",
    ]);
  });

  it("(c) round-listing owners match the shrinking allowlist", () => {
    // `listBlobsFlat({ prefix: "rounds/" })` is invisible to the round-path
    // regex; `puretrack.ts` is the justified residual entry recorded for #284.
    expect(filesMatching(/prefix:\s*"rounds\/"/)).toEqual([
      "functions/puretrack.ts",
    ]);
  });

  it("(d) roundPaths.js importers match the shrinking allowlist", () => {
    // A literal-only check could be bypassed by importing `roundPath(id)` from
    // the leaf instead of building the template; pin every importer (the record
    // itself is an OWNER and excluded). The leaf-sharing modules (`lib/blob.ts`,
    // `lib/puretrackStatus.ts`) are added as the migration reaches them.
    expect(filesMatching(/from "[^"]*roundPaths\.js"/)).toEqual([]);
  });
});

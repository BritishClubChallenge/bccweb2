// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Structural guard for round fixtures.
 *
 * Round lifecycle states must come from `roundStateBuilder` driving the real
 * handlers — never from a hand-written literal round document or a direct
 * round blob write. Low-level synthetic documents (pure functions / storage
 * primitives) are an exact, named exemption; every remaining raw round write
 * is on the Retained raw fixtures register and carries a
 * `// raw round fixture: <reason>` marker within the preceding three lines.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_SRC = path.resolve(HERE, "..");

const GUARD_REL = "apps/api/src/__tests__/roundFixtureGuard.test.ts";

/** Low-level pure-function / record-contract fixtures allowed to build literal Rounds. */
const LITERAL_ROUND_ALLOWLIST = [
  "apps/api/src/functions/__tests__/roundsCreateBrief.test.ts",
  "apps/api/src/lib/__tests__/briefPdf.test.ts",
  "apps/api/src/lib/__tests__/puretrack.groupBlob.test.ts",
  "apps/api/src/lib/__tests__/puretrack.integration.test.ts",
  "apps/api/src/lib/__tests__/puretrack.test.ts",
  "apps/api/src/lib/__tests__/puretrackGuard.test.ts",
  "apps/api/src/lib/__tests__/puretrackPilots.test.ts",
  "apps/api/src/lib/__tests__/puretrackStatus.fixtures.ts",
  "apps/api/src/lib/__tests__/recompute.test.ts",
  "apps/api/src/lib/__tests__/roundBrief.test.ts",
  "apps/api/src/lib/__tests__/roundGates.test.ts",
  "apps/api/src/lib/__tests__/scoreRoundValidated.test.ts",
  "apps/api/src/lib/signTofly/__tests__/reflect.lease.test.ts",
  "apps/api/src/lib/signTofly/__tests__/reflect.test.ts",
  "apps/api/src/lib/signTofly/__tests__/resolution.test.ts",
] as const;

/** Low-level lib/evidence fixtures allowed to write round blobs without a marker. */
const RAW_WRITE_EXEMPT = [
  "apps/api/src/functions/__tests__/_evidence.task11.test.ts",
  "apps/api/src/lib/__tests__/blob.roundAndBriefLease.test.ts",
  "apps/api/src/lib/__tests__/briefPdf.test.ts",
  "apps/api/src/lib/__tests__/puretrackStatus.fixtures.ts",
  "apps/api/src/lib/__tests__/recordTransaction.test.ts",
  "apps/api/src/lib/__tests__/recompute.test.ts",
  "apps/api/src/lib/signTofly/__tests__/reflect.lease.test.ts",
  "apps/api/src/lib/signTofly/__tests__/reflect.test.ts",
] as const;

/** Exact set of non-exempt test files that still write a round blob directly. */
const RETAINED_RAW_ROUND_FIXTURES = [
  "apps/api/src/functions/__tests__/completeRoundAccountedFor.test.ts",
  "apps/api/src/functions/__tests__/completeRoundTransition.test.ts",
  "apps/api/src/functions/__tests__/igc.test.ts",
  "apps/api/src/functions/__tests__/igcRemediation.test.ts",
  "apps/api/src/functions/__tests__/igcValidationQueue.test.ts",
  "apps/api/src/functions/__tests__/lockRoundTransition.test.ts",
  "apps/api/src/functions/__tests__/manualFlight.test.ts",
  "apps/api/src/functions/__tests__/puretrack.f3.integration.test.ts",
  "apps/api/src/functions/__tests__/puretrack.scoping.test.ts",
  "apps/api/src/functions/__tests__/puretrackGroups.consumer.test.ts",
  "apps/api/src/functions/__tests__/puretrackGroupsAdmin.test.ts",
  "apps/api/src/functions/__tests__/rescoreQueue.test.ts",
  "apps/api/src/functions/__tests__/roundFixtureFrozen.test.ts",
  "apps/api/src/functions/__tests__/roundLifecycle.integration.test.ts",
  "apps/api/src/functions/__tests__/roundViewGateState.test.ts",
  "apps/api/src/functions/__tests__/roundsMutate.lock.test.ts",
  "apps/api/src/functions/__tests__/signatures.test.ts",
  "apps/api/src/functions/__tests__/teamsCaptain.concurrency.test.ts",
] as const;

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

function isTestSource(relPath: string): boolean {
  return relative(relPath).includes("/__tests__/") || relPath.endsWith(".test.ts");
}

function relative(fullPath: string): string {
  return path.relative(path.resolve(HERE, "..", "..", "..", ".."), fullPath).split(path.sep).join("/");
}

function literalRoundMatch(src: string): boolean {
  if (/\b(?:const|let)\s+\w+\s*:\s*Round\s*=\s*\{/.test(src)) return true;
  if (/\)\s*:\s*Round\s*=>\s*\(?\s*\{/.test(src)) return true;
  const fn = /\)\s*:\s*Round\s*\{/g;
  for (const match of src.matchAll(fn)) {
    const open = match.index + match[0].lastIndexOf("{");
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      const char = src[i];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const body = src.slice(open + 1, i);
          if (/\breturn\s*\{/.test(body)) return true;
          break;
        }
      }
    }
  }
  return false;
}

interface RawRoundWrite {
  readonly line: number;
}

function rawRoundWrites(src: string): RawRoundWrite[] {
  const stripped = stripComments(src);
  const lines = stripped.split("\n");
  const hasLocalRoundPath = lines.some((line) =>
    /(?:const|let)\s+path\s*=\s*`rounds\//.test(line) || /path\s*===\s*`rounds\//.test(line),
  );
  const hasBeforeLease = /\bbeforeLease\b/.test(stripped);
  const hits: RawRoundWrite[] = [];
  const callPattern = /(?<!["'`.\w])writePrivate(?:Json|Blob)\s*\(/g;
  for (const match of stripped.matchAll(callPattern)) {
    let index = match.index + match[0].length;
    let depth = 0;
    let quote: string | null = null;
    let arg = "";
    while (index < stripped.length) {
      const char = stripped[index];
      if (quote !== null) {
        arg += char;
        if (char === "\\") {
          arg += stripped[index + 1] ?? "";
          index += 2;
          continue;
        }
        if (char === quote) quote = null;
        index += 1;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        quote = char;
        arg += char;
        index += 1;
        continue;
      }
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") {
        if (depth === 0) break;
        depth -= 1;
      }
      if (char === "," && depth === 0) break;
      arg += char;
      index += 1;
    }
    const firstArg = arg.replace(/\s+/g, " ").trim();
    const isRound =
      firstArg.includes("rounds/")
      || firstArg === "roundPath"
      || firstArg === "roundBlob"
      || firstArg === "seed.path"
      || (firstArg === "path" && hasLocalRoundPath)
      || (firstArg === "p" && hasBeforeLease);
    if (isRound) {
      hits.push({ line: stripped.slice(0, match.index).split("\n").length });
    }
  }
  return hits;
}

function hasRawRoundMarker(src: string, callLine: number): boolean {
  const lines = src.split("\n");
  for (let offset = 1; offset <= 3; offset += 1) {
    const line = lines[callLine - 1 - offset];
    if (line !== undefined && /\/\/\s*raw round fixture:\s*\S/.test(line)) return true;
  }
  return false;
}

describe("round fixture guard", () => {
  it("literal Round fixtures exist only in the exact exemption allowlist", async () => {
    const files = (await listSourceFiles(API_SRC))
      .filter((file) => isTestSource(relative(file)))
      .filter((file) => relative(file) !== GUARD_REL);
    const matched: string[] = [];
    for (const file of files) {
      const src = await fs.readFile(file, "utf8");
      if (literalRoundMatch(stripComments(src))) matched.push(relative(file));
    }
    expect(matched.sort()).toEqual([...LITERAL_ROUND_ALLOWLIST].sort());
  });

  it("seed.ts has no makeRound/transitionRound and neither seed.ts nor roundStateBuilder.ts writes a round blob", async () => {
    const seed = await fs.readFile(path.join(HERE, "helpers", "seed.ts"), "utf8");
    const builder = await fs.readFile(path.join(HERE, "helpers", "roundStateBuilder.ts"), "utf8");
    expect(seed).not.toMatch(/\b(?:makeRound|transitionRound)\b/);
    expect(seed).not.toContain("SeedRoundOptions");
    expect(seed).not.toContain("ensureSeason");
    expect(rawRoundWrites(seed)).toEqual([]);
    expect(rawRoundWrites(builder)).toEqual([]);
    expect(builder).not.toContain("rounds/");
  });

  it("raw round writes in scope equal the Retained raw fixtures register, each with a marker", async () => {
    const files = (await listSourceFiles(API_SRC)).filter((file) => isTestSource(relative(file)));
    const writerFiles: string[] = [];
    const unmarked: string[] = [];
    for (const file of files) {
      const rel = relative(file);
      if (rel === GUARD_REL || (RAW_WRITE_EXEMPT as readonly string[]).includes(rel)) continue;
      const src = await fs.readFile(file, "utf8");
      const writes = rawRoundWrites(src);
      if (writes.length === 0) continue;
      writerFiles.push(rel);
      for (const write of writes) {
        if (!hasRawRoundMarker(src, write.line)) {
          unmarked.push(`${rel}:${write.line}`);
        }
      }
    }
    expect(writerFiles.sort()).toEqual([...RETAINED_RAW_ROUND_FIXTURES].sort());
    expect(unmarked).toEqual([]);
  });
});

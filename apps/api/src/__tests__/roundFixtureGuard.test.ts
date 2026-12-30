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

/**
 * Low-level lib/evidence fixtures allowed to write round blobs without a marker.
 * `recordTransaction.test.ts` is a storage-primitive contract fixture whose round
 * blobs exercise transaction lease ordering/compensation via variable paths.
 */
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
  "apps/api/src/functions/__tests__/signatures.frozenGate.test.ts",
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
  if (/\b(?:const|let|var)\s+\w+\s*:\s*Round\s*=\s*\{/.test(src)) return true;
  if (/\b(?:const|let|var)\s+\w+\s*=\s*\{[\s\S]*?\}\s*(?:satisfies|as)\s+Round\b/.test(src)) return true;
  if (/\breturn\s*\{[\s\S]*?\}\s*(?:satisfies|as)\s+Round\b/.test(src)) return true;
  if (/\)\s*:\s*(?:Promise<)?Round>?\s*=>\s*\(?\s*\{/.test(src)) return true;
  const fn = /\)\s*:\s*(?:Promise<)?Round>?\s*\{/g;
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

function importedWriteAliases(src: string): string[] {
  const aliases = new Set<string>();
  for (const match of src.matchAll(/\b(?:writePrivateJson|writePrivateBlob)\s+as\s+(\w+)/g)) {
    aliases.add(match[1]);
  }
  return [...aliases];
}

function matchingBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return src.length - 1;
}

function callArgs(src: string, openParen: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let index = openParen + 1; index < src.length; index += 1) {
    const char = src[index];
    if (quote !== null) {
      current += char;
      if (char === "\\") {
        current += src[index + 1] ?? "";
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) {
        args.push(current);
        break;
      }
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      args.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  return args.map((arg) => arg.replace(/\s+/g, " ").trim());
}

function rawRoundWrites(src: string): RawRoundWrite[] {
  const stripped = stripComments(src);
  const lines = stripped.split("\n");
  const assignedRound = new Set<string>();
  const assignedBrief = new Set<string>();
  for (const line of lines) {
    const assignment = line.match(/\b(?:const|let)\s+(\w+)\s*=\s*(.+)$/);
    if (assignment) {
      if (assignment[2].includes("rounds/")) assignedRound.add(assignment[1]);
      if (assignment[2].includes("round-briefs/")) assignedBrief.add(assignment[1]);
    }
    for (const cmp of line.matchAll(/(\w+)\s*===?\s*`[^`]*rounds\//g)) {
      assignedRound.add(cmp[1]);
    }
  }
  if (/\bpath\s*:\s*`[^`]*rounds\//.test(stripped)) assignedRound.add("seed.path");
  const roundClients = new Set<string>();
  for (const line of lines) {
    const assignment = line.match(/\b(?:const|let)\s+(\w+)\s*=\s*(.+)$/);
    if (!assignment) continue;
    const rhs = assignment[2];
    if (!/(?:getPrivateBlockBlobClient|getBlockBlobClient|getPrivateBlobClient|getBlobClient)/.test(rhs)) continue;
    const argMatch = rhs.match(/\(([\s\S]*)\)/);
    const arg = argMatch?.[1]?.trim() ?? "";
    if (
      arg.includes("rounds/")
      || assignedRound.has(arg)
      || arg === "roundPath"
      || arg === "roundBlob"
      || arg === "seed.path"
    ) {
      roundClients.add(assignment[1]);
    }
  }
  const hasBeforeLease = /\bbeforeLease\b/.test(stripped);

  // Function parameters that receive a rounds/ path from a call site.
  const roundParamRanges: Array<{ start: number; end: number; names: Set<string> }> = [];
  for (const fn of stripped.matchAll(/\bfunction\s+(\w+)\s*\(([^)]*)\)/g)) {
    const name = fn[1];
    const params = fn[2].split(",").map((part) => part.trim().split(/[:=]/)[0].trim()).filter(Boolean);
    const callPattern = new RegExp(`(?<![\\w.])${name}\\s*\\(`, "g");
    const isRoundParam = new Set<string>();
    for (const call of stripped.matchAll(callPattern)) {
      const before = stripped.slice(Math.max(0, call.index - 12), call.index);
      if (/function\s+$/.test(before)) continue;
      const args = callArgs(stripped, call.index + call[0].length - 1);
      params.forEach((param, index) => {
        const arg = args[index] ?? "";
        if (
          arg.includes("rounds/")
          || assignedRound.has(arg)
          || arg === "roundPath"
          || arg === "roundBlob"
          || arg === "seed.path"
        ) {
          isRoundParam.add(param);
        }
      });
    }
    if (isRoundParam.size === 0) continue;
    const fnOpen = stripped.indexOf("{", fn.index + fn[0].length);
    if (fnOpen < 0) continue;
    roundParamRanges.push({
      start: fnOpen,
      end: matchingBrace(stripped, fnOpen),
      names: isRoundParam,
    });
  }

  const names = ["writePrivateJson", "writePrivateBlob", "blobJson.writePrivateJson", "blobJson.writePrivateBlob", "seed.writePrivateJson", "seed.writePrivateBlob", ...importedWriteAliases(stripped)];
  const namePattern = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const callPattern = new RegExp(`(?<!["'\`.\\w])(?:${namePattern})\\s*\\(`, "g");
  const hits: RawRoundWrite[] = [];
  for (const match of stripped.matchAll(callPattern)) {
    const openParen = match.index + match[0].length - 1;
    const firstArg = callArgs(stripped, openParen)[0] ?? "";
    const isRoundParam = roundParamRanges.some(
      (range) => match.index >= range.start && match.index <= range.end && range.names.has(firstArg),
    );
    const isRound =
      firstArg.includes("rounds/")
      || firstArg === "roundPath"
      || firstArg === "roundBlob"
      || firstArg === "seed.path"
      || assignedRound.has(firstArg)
      || (firstArg === "p" && hasBeforeLease)
      || isRoundParam;
    if (isRound && !assignedBrief.has(firstArg)) {
      hits.push({ line: stripped.slice(0, match.index).split("\n").length });
    }
  }

  // Direct block-blob client uploads to a rounds/ path, either inline or via a
  // client variable assigned from a recognised round path.
  for (const match of stripped.matchAll(/(?:getPrivateBlockBlobClient|getBlockBlobClient|getPrivateContainer\(\)\.getBlockBlobClient|getPrivateBlobClient|getBlobClient)\s*\([^)]*rounds\/[^)]*\)[^;\n]*\.(?:upload|uploadData)\s*\(/g)) {
    hits.push({ line: stripped.slice(0, match.index).split("\n").length });
  }
  for (const client of roundClients) {
    const escaped = client.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const clientPattern = new RegExp(`(?<![\\w.])${escaped}\\s*\\.(?:upload|uploadData)\\s*\\(`, "g");
    for (const match of stripped.matchAll(clientPattern)) {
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
  it("detects alternative literal Round forms and client-variable round writes", () => {
    expect(literalRoundMatch(`const r = { id: "x" } satisfies Round;`)).toBe(true);
    expect(literalRoundMatch(`const r = { id: "x" } as Round;`)).toBe(true);
    expect(literalRoundMatch(`async function make(): Promise<Round> { return { id: "x" }; }`)).toBe(true);
    expect(literalRoundMatch(`const make = (): Promise<Round> => ({ id: "x" });`)).toBe(true);
    expect(literalRoundMatch(`function roundBody(res: HttpResponseInit): Round { return res.jsonBody; }`)).toBe(false);

    const sample = [
      "const roundPath = `rounds/${id}.json`;",
      "async function save(path: string, r: unknown) { await writePrivateJson(path, r); }",
      "save(roundPath, {});",
      "const client = getPrivateBlockBlobClient(roundPath);",
      "await client.uploadData(Buffer.from('x'));",
    ].join("\n");
    expect(rawRoundWrites(sample)).toHaveLength(2);
  });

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

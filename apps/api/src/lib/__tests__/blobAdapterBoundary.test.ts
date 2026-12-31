// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Structural boundary guard for the blob storage adapter seam.
 *
 * Pins:
 * - runtime imports of @azure/storage-blob / @azure/storage-queue exist only in
 *   the Azure adapter and storageClients (type-only import allowed in
 *   lib/queue.ts);
 * - getBlobServiceClient() is called only by those two modules;
 * - getContainerClient("private") raw seams are exactly the eight documented
 *   files.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const SRC_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function collectProductionFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      files.push(...collectProductionFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

const productionFiles = collectProductionFiles(SRC_ROOT);
const rel = (file: string): string =>
  path.relative(SRC_ROOT, file).replaceAll("\\", "/");

const ALLOWED_SDK_RUNTIME_IMPORTS = new Set([
  "lib/blobStoreAzure.ts",
  "lib/storageClients.ts",
]);
const ALLOWED_SERVICE_CLIENT_CALLERS = new Set([
  "lib/blobStoreAzure.ts",
  "lib/storageClients.ts",
]);
const ALLOWED_TYPE_ONLY_IMPORTERS = new Set(["lib/queue.ts"]);
const EXPECTED_RAW_SEAMS = [
  "functions/admin.ts",
  "functions/clubs.ts",
  "functions/puretrack.ts",
  "functions/puretrackGroups.ts",
  "functions/seasonClubs.ts",
  "lib/signTofly/auditLog.ts",
  "lib/signTofly/ledger.ts",
  "lib/signTofly/wording.ts",
];

describe("blob adapter boundary guard", () => {
  test("runtime SDK imports are confined to the Azure adapter seam", () => {
    const offenders: string[] = [];
    for (const file of productionFiles) {
      const relative = rel(file);
      const source = readFileSync(file, "utf8");
      for (const line of source.split("\n")) {
        if (
          !/from\s+"@azure\/storage-(blob|queue)"/.test(line) &&
          !/import\s+"@azure\/storage-(blob|queue)"/.test(line)
        ) {
          continue;
        }
        if (ALLOWED_SDK_RUNTIME_IMPORTS.has(relative)) continue;
        if (
          line.trimStart().startsWith("import type") &&
          ALLOWED_TYPE_ONLY_IMPORTERS.has(relative)
        ) {
          continue;
        }
        offenders.push(`${relative}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("getBlobServiceClient() is called only by the Azure adapter seam", () => {
    const offenders: string[] = [];
    for (const file of productionFiles) {
      const relative = rel(file);
      const source = readFileSync(file, "utf8");
      if (!source.includes("getBlobServiceClient(")) continue;
      if (ALLOWED_SERVICE_CLIENT_CALLERS.has(relative)) continue;
      offenders.push(relative);
    }
    expect(offenders).toEqual([]);
  });

  test("roundPaths.js importers are exactly the documented leaf set", () => {
    const importers: string[] = [];
    for (const file of productionFiles) {
      const relative = rel(file);
      const source = readFileSync(file, "utf8");
      if (/from\s+"[^"]*roundPaths\.js"/.test(source)) importers.push(relative);
    }
    expect(importers.sort()).toEqual(
      [
        "functions/brief.ts",
        "functions/puretrack.ts",
        "functions/roundsMutate.ts",
        "lib/briefPdf.ts",
        "lib/puretrackStatus.ts",
        "lib/recordTransaction.ts",
        "lib/roundBrief.ts",
        "lib/roundRecord.ts",
      ].sort(),
    );
  });

  test("raw private-container seams are exactly the eight documented files", () => {
    const seams: string[] = [];
    for (const file of productionFiles) {
      const relative = rel(file);
      const source = readFileSync(file, "utf8");
      if (source.includes('getContainerClient("private")')) seams.push(relative);
    }
    expect(seams.sort()).toEqual([...EXPECTED_RAW_SEAMS].sort());
  });
});

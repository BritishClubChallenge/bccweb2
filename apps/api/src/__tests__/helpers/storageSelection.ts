// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Per-file API test storage-mode selection (`test-storage-selection.json`).
 *
 * Every API test file runs on the default in-memory blob adapter unless it is
 * listed in one of the two explicit allowlists:
 * - `azureEmulator`: genuinely exercises real storage/queue/HTTP-ACL/lease
 *   timing or SDK-internal spies; needs Azurite.
 * - `azureMocked`: mocks the storage SDK and never touches Azurite; uses the
 *   Azure adapter so the mocks stay in the call path.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type TestStorageMode = "memory" | "azure-emulator" | "azure-mocked";

interface StorageSelection {
  readonly azureEmulator: readonly string[];
  readonly azureMocked: readonly string[];
}

const selectionPath = fileURLToPath(
  new URL("../../../test-storage-selection.json", import.meta.url),
);

function loadSelection(): StorageSelection {
  const raw = JSON.parse(readFileSync(selectionPath, "utf8")) as StorageSelection;
  const emulator = new Set(raw.azureEmulator);
  for (const file of raw.azureMocked) {
    if (emulator.has(file)) {
      throw new Error(
        `test-storage-selection.json: ${file} is listed in both azureEmulator and azureMocked`,
      );
    }
  }
  return raw;
}

const selection = loadSelection();
const emulatorSet = new Set(selection.azureEmulator);
const mockedSet = new Set(selection.azureMocked);

function normalizeTestPath(testPath: string): string {
  const normalized = testPath.replaceAll("\\", "/");
  const marker = "/src/";
  const index = normalized.indexOf(marker);
  if (index >= 0) return normalized.slice(index + 1);
  return normalized;
}

export function resolveTestStorageMode(
  testPath: string | undefined,
): TestStorageMode {
  if (!testPath) return "memory";
  const normalized = normalizeTestPath(testPath);
  if (emulatorSet.has(normalized)) return "azure-emulator";
  if (mockedSet.has(normalized)) return "azure-mocked";
  return "memory";
}

/** Files that must be excluded from the no-emulator `make test-memory` run. */
export function getAzureNonMemoryFiles(): readonly string[] {
  return [...selection.azureEmulator, ...selection.azureMocked];
}

export function getSelectionLists(): StorageSelection {
  return selection;
}

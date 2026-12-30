// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  getAzureNonMemoryFiles,
  getSelectionLists,
  resolveTestStorageMode,
} from "./helpers/storageSelection.js";

describe("test storage selection", () => {
  test("allowlists are disjoint and every listed file exists", () => {
    const { azureEmulator, azureMocked } = getSelectionLists();
    const overlap = azureEmulator.filter((file) => azureMocked.includes(file));
    expect(overlap).toEqual([]);
    expect(new Set(azureEmulator).size).toBe(azureEmulator.length);
    expect(new Set(azureMocked).size).toBe(azureMocked.length);
    for (const file of [...azureEmulator, ...azureMocked]) {
      expect(
        existsSync(fileURLToPath(new URL(`../../${file}`, import.meta.url))),
        file,
      ).toBe(true);
    }
  });

  test("known emulator and mocked files resolve to their modes", () => {
    expect(
      resolveTestStorageMode(
        "/repo/apps/api/src/lib/__tests__/blob.test.ts",
      ),
    ).toBe("azure-emulator");
    expect(
      resolveTestStorageMode(
        "/repo/apps/api/src/lib/__tests__/queue.test.ts",
      ),
    ).toBe("azure-mocked");
  });

  test("unknown and new files default to memory", () => {
    expect(
      resolveTestStorageMode(
        "/repo/apps/api/src/functions/__tests__/brandNew.test.ts",
      ),
    ).toBe("memory");
    expect(resolveTestStorageMode(undefined)).toBe("memory");
  });

  test("non-memory list combines both allowlists", () => {
    const { azureEmulator, azureMocked } = getSelectionLists();
    expect(getAzureNonMemoryFiles()).toEqual([
      ...azureEmulator,
      ...azureMocked,
    ]);
  });
});

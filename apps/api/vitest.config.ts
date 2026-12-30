// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// blob.test.ts: real 60-70s lease-renewal timing tests.
// puretrack.test.ts: stubs global fetch and runs slow.
// telemetry.integration.test.ts: mutates global applicationinsights state.
// Excluded from the default run; promoted to the only includes when
// VITEST_HEAVY=1 so `make test-heavy` can target them in an isolated process.
const HEAVY_TESTS = [
  "src/lib/__tests__/blob.test.ts",
  "src/lib/__tests__/puretrack.test.ts",
  "src/lib/__tests__/telemetry.integration.test.ts",
];

const INTEGRATION_TESTS = ["src/lib/__tests__/puretrack.integration.test.ts"];

const runIntegration = process.env["VITEST_INTEGRATION"] === "1";
const runHeavy = process.env["VITEST_HEAVY"] === "1";
const runMemory = process.env["BCC_TEST_STORAGE"] === "memory";

const storageSelection = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./test-storage-selection.json", import.meta.url)),
    "utf8",
  ),
) as { azureEmulator: string[]; azureMocked: string[] };
const azureOnlyFiles = [
  ...storageSelection.azureEmulator,
  ...storageSelection.azureMocked,
];

export default defineConfig({
  test: {
    include: runIntegration
      ? INTEGRATION_TESTS
      : runHeavy
        ? HEAVY_TESTS
        : [
            "src/__tests__/**/*.test.ts",
            "src/functions/__tests__/**/*.test.ts",
            "src/lib/**/__tests__/**/*.test.ts",
            "src/lib/signTofly/__tests__/**/*.test.ts",
          ],
    exclude: runIntegration
      ? []
      : runHeavy
        ? []
        : runMemory
          ? [...HEAVY_TESTS, ...INTEGRATION_TESTS, ...azureOnlyFiles]
          : [...HEAVY_TESTS, ...INTEGRATION_TESTS],
    setupFiles: [
      "src/__tests__/helpers/setup.ts",
      "src/__tests__/helpers/azurite.ts",
    ],
    testTimeout: runIntegration
      ? 60_000
      : runHeavy
        ? 120_000
        : 15_000,
    // Run tests within a file sequentially for reliable blob state. groupOrder
    // 1 keeps this project's custom maxWorkers distinct from the other projects
    // in the root workspace (Vitest requires unique groupOrder per worker count).
    sequence: {
      concurrent: false,
      groupOrder: 1,
    },
    // Each test file provisions its own random container namespace
    // (helpers/azurite.ts), so files can run in parallel. Cap the pool so the
    // single-threaded Azurite emulator is not thrashed.
    fileParallelism: true,
    maxWorkers: "50%",
  },
});

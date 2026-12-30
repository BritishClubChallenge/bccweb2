// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Storage adapter / Azurite lifecycle for API tests.
 *
 * Three per-file modes selected from `test-storage-selection.json`:
 * - `memory` (default): in-memory blob adapter, no Azurite process, no
 *   container create/delete; `resetBlobSingletons()` yields a fresh empty store.
 * - `azure-emulator`: real Azurite + Azure adapter; beforeAll creates the
 *   per-file random containers and afterAll deletes them.
 * - `azure-mocked`: Azure adapter with mocked SDK; no emulator I/O.
 *
 * `scripts/with-azurite.mjs` starts a private, fresh emulator per run on
 * dedicated ports for the emulator-backed suites.
 *
 * Per-file container isolation: each test file gets its own
 * test-data-<rand>/test-priv-<rand> containers. resetBlobSingletons()
 * ensures the lib/blob.ts module re-reads BLOB_CONTAINER_NAME (and the active
 * adapter) from env so isolation is correct regardless of vitest pool config.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { getContainerClient, resetBlobSingletons } from "../../lib/blob.js";
import type { BlobContainerHandle } from "../../lib/blobStore.js";
import { resolveTestStorageMode } from "./storageSelection.js";

const testPath = expect.getState().testPath;
const mode = resolveTestStorageMode(testPath);

// MODULE SCOPE: must run before any test imports of lib/blob.ts read these envs.
const suffix = randomBytes(6).toString("hex");
export const PUBLIC_CONTAINER = "test-data-" + suffix;
export const PRIVATE_CONTAINER = "test-priv-" + suffix;
process.env.BLOB_CONTAINER_NAME = PUBLIC_CONTAINER;
process.env.BLOB_PRIVATE_CONTAINER_NAME = PRIVATE_CONTAINER;
if (mode === "memory") {
  process.env.BLOB_STORAGE_ADAPTER = "memory";
} else {
  delete process.env.BLOB_STORAGE_ADAPTER;
}

// Azurite well-known development connection string
const AZURITE_CONNECTION_STRING =
  "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;" +
  "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;";

export const CONNECTION_STRING =
  process.env["BLOB_CONNECTION_STRING"] ?? AZURITE_CONNECTION_STRING;

export function getPublicContainer(): BlobContainerHandle {
  return getContainerClient("public");
}

export function getPrivateContainer(): BlobContainerHandle {
  return getContainerClient("private");
}

// ─── Lifecycle hooks ─────────────────────────────────────────────────────────

beforeAll(async () => {
  // Re-initialize lib/blob.ts singletons so they re-read the env vars set
  // at module scope above (fresh empty in-memory store in memory mode).
  resetBlobSingletons();
  if (mode !== "azure-emulator") return;

  // Create per-file containers idempotently in Azurite
  await getPublicContainer().createIfNotExists({ access: "blob" });
  await getPrivateContainer().createIfNotExists();
});

afterAll(async () => {
  if (mode === "memory") {
    resetBlobSingletons();
    return;
  }
  if (mode !== "azure-emulator") return;
  await Promise.all([
    getPublicContainer().deleteIfExists(),
    getPrivateContainer().deleteIfExists(),
  ]);
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * One-time Azurite housekeeping for an API test run (Vitest `globalSetup`).
 *
 * Sweeps leaked `test-*` containers older than an hour exactly once, before any
 * test file starts. This used to run in every file's `beforeAll`, which meant
 * one `listContainers` round-trip per file.
 *
 * SAFETY: only runs against a local Azurite endpoint (127.0.0.1 / localhost),
 * never a real Azure storage account. Best-effort: failures are logged and
 * swallowed so a flaky sweep can never fail the run.
 */
import { BlobServiceClient } from "@azure/storage-blob";

// Azurite well-known development connection string (same as helpers/azurite.ts).
const AZURITE_CONNECTION_STRING =
  "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;" +
  "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;";

export default async function setup(): Promise<void> {
  const connectionString =
    process.env["BLOB_CONNECTION_STRING"] ?? AZURITE_CONNECTION_STRING;

  if (
    !connectionString.includes("127.0.0.1") &&
    !connectionString.includes("localhost")
  ) {
    return;
  }

  const service = BlobServiceClient.fromConnectionString(connectionString);
  const cutoff = Date.now() - 60 * 60 * 1000;

  try {
    for await (const container of service.listContainers()) {
      if (!container.name.startsWith("test-")) continue;
      const lastModified = container.properties?.lastModified;
      const ts = lastModified ? new Date(lastModified).getTime() : NaN;
      if (!Number.isFinite(ts) || ts > cutoff) continue;
      try {
        await service.getContainerClient(container.name).deleteIfExists();
      } catch (err) {
        console.warn(`[azurite-sweep] failed to delete ${container.name}:`, err);
      }
    }
  } catch (err) {
    console.warn("[azurite-sweep] listContainers failed:", err);
  }
}

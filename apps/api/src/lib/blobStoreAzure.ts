// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Azure SDK implementation of the blob storage adapter port.
 *
 * Deliberately a thin boundary: it returns the real SDK `ContainerClient` /
 * `BlobClient` / `BlockBlobClient` / `AppendBlobClient` objects cast once to
 * the port handles, so production behaviour and existing SDK prototype-spy
 * tests observe exactly the calls they always did. All validation, container
 * name resolution, caching and path guarding live in `blob.ts`.
 */
import type { BlobContainerHandle, BlobStoreAdapter } from "./blobStore.js";
import { getBlobServiceClient } from "./storageClients.js";

export function createAzureBlobStoreAdapter(): BlobStoreAdapter {
  return {
    getContainerClient(containerName: string): BlobContainerHandle {
      return getBlobServiceClient().getContainerClient(
        containerName,
      ) as unknown as BlobContainerHandle;
    },
  };
}

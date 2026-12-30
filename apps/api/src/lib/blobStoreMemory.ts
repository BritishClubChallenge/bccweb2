// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/* eslint-disable @typescript-eslint/require-await -- the in-memory adapter mirrors the SDK's async method shapes over synchronous closure state. */
/**
 * In-memory implementation of the blob storage adapter port (test-only).
 *
 * All state lives inside the adapter closure (one store per reset). Semantics
 * mirror the Azure subset production code branches on: bytes, conditions/ETags,
 * leases with lazy wall-clock expiry, 404/409/412 error shape, list order,
 * append blocks, server-side copy, metadata and content type.
 */
import { Readable } from "node:stream";
import type {
  BlobClientHandle,
  BlobConditions,
  BlobContainerHandle,
  BlobCopyPoller,
  BlobDownloadResponse,
  BlobLeaseClientHandle,
  BlobProperties,
  BlobStoreAdapter,
  BlobUploadOptions,
} from "./blobStore.js";
import {
  blobAlreadyExists,
  blobNotFound,
  conditionNotMet,
  leaseAlreadyPresent,
  leaseIdMissing,
  leaseLost,
} from "./blobStore.js";

interface LeaseState {
  id: string;
  durationSec: number;
  expiresAt: number | null;
}

interface Entry {
  bytes: Buffer;
  etag: string;
  lastModified: Date;
  metadata: Record<string, string>;
  contentType?: string;
  lease?: LeaseState;
}

type ContainerStore = Map<string, Entry>;

// Azure returns blob metadata keys lower-cased; mirror that so callers that
// read either casing behave the same on both adapters.
function cloneMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      normalized[key.toLowerCase()] = value;
    }
  }
  return normalized;
}

export function createInMemoryBlobStoreAdapter(): BlobStoreAdapter {
  const containers = new Map<string, ContainerStore>();
  let etagSeq = 0;
  let leaseSeq = 0;

  const nextEtag = (): string => `"mem-${++etagSeq}"`;
  const nextLeaseId = (): string => `lease-${++leaseSeq}`;

  const containerStore = (containerName: string): ContainerStore => {
    let store = containers.get(containerName);
    if (!store) {
      store = new Map<string, Entry>();
      containers.set(containerName, store);
    }
    return store;
  };

  const isLeaseActive = (entry: Entry): boolean => {
    const lease = entry.lease;
    if (!lease) return false;
    if (lease.expiresAt !== null && Date.now() >= lease.expiresAt) {
      entry.lease = undefined;
      return false;
    }
    return true;
  };

  const validateLease = (entry: Entry | undefined, leaseId?: string): void => {
    if (entry && isLeaseActive(entry)) {
      if (!leaseId) throw leaseIdMissing();
      if (entry.lease?.id !== leaseId) throw leaseLost();
      return;
    }
    if (leaseId) throw leaseIdMissing();
  };

  const checkConditions = (
    entry: Entry | undefined,
    conditions: BlobConditions | undefined,
  ): void => {
    if (conditions?.ifNoneMatch === "*" && entry) throw blobAlreadyExists();
    if (conditions?.ifMatch !== undefined) {
      if (!entry || entry.etag !== conditions.ifMatch) throw conditionNotMet();
    }
  };

  const writeEntry = (
    store: ContainerStore,
    path: string,
    bytes: Buffer,
    options: BlobUploadOptions | undefined,
  ): { etag: string } => {
    const existing = store.get(path);
    validateLease(existing, options?.conditions?.leaseId);
    checkConditions(existing, options?.conditions);
    const entry: Entry = {
      bytes,
      etag: nextEtag(),
      lastModified: new Date(),
      metadata: cloneMetadata(options?.metadata),
      contentType: options?.blobHTTPHeaders?.blobContentType,
    };
    if (existing && isLeaseActive(existing) && existing.lease) {
      entry.lease = existing.lease;
    }
    store.set(path, entry);
    return { etag: entry.etag };
  };

  const parseCopySource = (
    copySource: string,
  ): { containerName: string; path: string } | null => {
    const prefix = "memory://";
    if (!copySource.startsWith(prefix)) return null;
    const rest = copySource.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    return {
      containerName: rest.slice(0, slash),
      path: rest.slice(slash + 1),
    };
  };

  const toBuffer = (body: Buffer | string): Buffer =>
    typeof body === "string" ? Buffer.from(body, "utf-8") : Buffer.from(body);

  const createClient = (
    containerName: string,
    path: string,
  ): BlobClientHandle => {
    const getEntry = (): Entry | undefined =>
      containers.get(containerName)?.get(path);

    const getExistingOrThrow = (): Entry => {
      const entry = getEntry();
      if (!entry) throw blobNotFound();
      return entry;
    };

    const uploadWith = async (
      body: Buffer | string,
      options?: BlobUploadOptions,
    ): Promise<{ etag: string }> =>
      writeEntry(containerStore(containerName), path, toBuffer(body), options);

    const leaseClient = (initialLeaseId?: string): BlobLeaseClientHandle => {
      let leaseId: string | undefined = initialLeaseId;
      return {
        async acquireLease(durationSec: number) {
          const entry = getExistingOrThrow();
          if (isLeaseActive(entry)) throw leaseAlreadyPresent();
          const acquired: LeaseState = {
            id: nextLeaseId(),
            durationSec,
            expiresAt: Date.now() + durationSec * 1000,
          };
          entry.lease = acquired;
          leaseId = acquired.id;
          return { leaseId: acquired.id };
        },
        async renewLease() {
          const entry = getExistingOrThrow();
          if (!isLeaseActive(entry)) throw leaseLost();
          if (!leaseId || entry.lease?.id !== leaseId) throw leaseLost();
          const lease = entry.lease;
          lease.expiresAt = Date.now() + lease.durationSec * 1000;
        },
        async releaseLease() {
          const entry = getExistingOrThrow();
          if (!isLeaseActive(entry)) throw leaseLost();
          if (!leaseId || entry.lease?.id !== leaseId) throw leaseLost();
          entry.lease = undefined;
        },
        async breakLease(_periodSec?: number) {
          const entry = getExistingOrThrow();
          entry.lease = undefined;
        },
      };
    };

    return {
      name: path,
      url: `memory://${containerName}/${path}`,
      async download(): Promise<BlobDownloadResponse> {
        const entry = getExistingOrThrow();
        return {
          readableStreamBody: Readable.from([Buffer.from(entry.bytes)]),
          etag: entry.etag,
          lastModified: entry.lastModified,
          metadata: { ...entry.metadata },
          contentType: entry.contentType,
        };
      },
      async downloadToBuffer(offset = 0, count?: number, options?) {
        const entry = getExistingOrThrow();
        const conditions = options?.conditions;
        // Lease validation precedes precondition checks (Azure order).
        if (
          conditions?.leaseId !== undefined &&
          (!isLeaseActive(entry) || entry.lease?.id !== conditions.leaseId)
        ) {
          throw leaseLost();
        }
        if (conditions?.ifMatch !== undefined && entry.etag !== conditions.ifMatch) {
          throw conditionNotMet();
        }
        if (conditions?.ifNoneMatch === "*") throw conditionNotMet();
        const start = offset;
        const end = count === undefined ? undefined : start + count;
        return Buffer.from(entry.bytes.subarray(start, end));
      },
      async upload(body, _length, options) {
        return uploadWith(body, options);
      },
      async uploadData(data, options) {
        return uploadWith(data, options);
      },
      async create(options) {
        return uploadWith(Buffer.alloc(0), options);
      },
      async appendBlock(content, _length) {
        const entry = getExistingOrThrow();
        validateLease(entry);
        entry.bytes = Buffer.concat([entry.bytes, toBuffer(content)]);
        entry.etag = nextEtag();
        entry.lastModified = new Date();
      },
      async delete(options) {
        const store = containerStore(containerName);
        const entry = store.get(path);
        if (!entry) throw blobNotFound();
        validateLease(entry, options?.conditions?.leaseId);
        if (
          options?.conditions?.ifMatch !== undefined &&
          entry.etag !== options.conditions.ifMatch
        ) {
          throw conditionNotMet();
        }
        if (
          options?.conditions?.ifNoneMatch === "*" &&
          entry !== undefined
        ) {
          throw blobAlreadyExists();
        }
        store.delete(path);
      },
      async deleteIfExists(options) {
        const entry = getEntry();
        if (!entry) return false;
        validateLease(entry, options?.conditions?.leaseId);
        if (
          options?.conditions?.ifMatch !== undefined &&
          entry.etag !== options.conditions.ifMatch
        ) {
          throw conditionNotMet();
        }
        containerStore(containerName).delete(path);
        return true;
      },
      async exists() {
        return getEntry() !== undefined;
      },
      async getProperties(options): Promise<BlobProperties> {
        const entry = getExistingOrThrow();
        if (
          options?.conditions?.leaseId !== undefined &&
          (!isLeaseActive(entry) || entry.lease?.id !== options.conditions.leaseId)
        ) {
          throw leaseLost();
        }
        const active = isLeaseActive(entry);
        return {
          etag: entry.etag,
          lastModified: entry.lastModified,
          metadata: { ...entry.metadata },
          leaseState: active ? "leased" : "available",
          contentType: entry.contentType,
          contentLength: entry.bytes.length,
        };
      },
      async setMetadata(metadata, options) {
        const entry = getExistingOrThrow();
        validateLease(entry, options?.conditions?.leaseId);
        entry.metadata = cloneMetadata(metadata);
        entry.etag = nextEtag();
        entry.lastModified = new Date();
      },
      getBlobLeaseClient(leaseId?: string) {
        return leaseClient(leaseId);
      },
      async beginCopyFromURL(copySource, options): Promise<BlobCopyPoller> {
        const parsed = parseCopySource(copySource);
        if (!parsed) throw blobNotFound();
        const source = containers.get(parsed.containerName)?.get(parsed.path);
        if (!source) throw blobNotFound();
        const conditions = options?.conditions;
        // Validate destination before mutating so the copy is atomic.
        const store = containerStore(containerName);
        const destination = store.get(path);
        validateLease(destination, conditions?.leaseId);
        checkConditions(destination, conditions);
        const copied: Entry = {
          bytes: Buffer.from(source.bytes),
          etag: nextEtag(),
          lastModified: new Date(),
          metadata: { ...source.metadata },
          contentType: source.contentType,
        };
        if (destination && isLeaseActive(destination) && destination.lease) {
          copied.lease = destination.lease;
        }
        store.set(path, copied);
        return { pollUntilDone: async () => undefined };
      },
    };
  };

  const createContainer = (containerName: string): BlobContainerHandle => ({
    getBlobClient(path: string): BlobClientHandle {
      return createClient(containerName, path);
    },
    getBlockBlobClient(path: string): BlobClientHandle {
      return createClient(containerName, path);
    },
    getAppendBlobClient(path: string): BlobClientHandle {
      return createClient(containerName, path);
    },
    async *listBlobsFlat(options?: { readonly prefix?: string }) {
      const store = containerStore(containerName);
      const prefix = options?.prefix ?? "";
      const names = [...store.keys()]
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names) {
        const entry = containerStore(containerName).get(name);
        yield {
          name,
          properties: { lastModified: entry?.lastModified },
        };
      }
    },
    async createIfNotExists(_options?: { readonly access?: "blob" }) {
      containerStore(containerName);
    },
    async deleteIfExists() {
      containers.delete(containerName);
    },
  });

  return {
    getContainerClient(containerName: string): BlobContainerHandle {
      return createContainer(containerName);
    },
  };
}


// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Deep storage adapter port for the API blob layer.
 *
 * Two implementations satisfy this contract: the Azure SDK adapter
 * (`blobStoreAzure.ts`, production behaviour byte-for-byte) and the in-memory
 * adapter (`blobStoreMemory.ts`, test-only). `lib/blob.ts` is the public facade
 * that resolves container names, guards paths and owns leasing/retry rules;
 * adapters own bytes, conditions, ETags, leases, listing, copying and the
 * Azure-compatible error shape.
 */

export type BlobContainerKind = "public" | "private";
export type BlobAdapterKind = "azure" | "memory";

/**
 * Reads BLOB_STORAGE_ADAPTER (default "azure"). "memory" is test-only:
 * allowed only when NODE_ENV === "test"; unknown values throw.
 */
export function resolveBlobAdapterKind(): BlobAdapterKind {
  const raw = process.env["BLOB_STORAGE_ADAPTER"];
  if (raw === undefined || raw === "" || raw === "azure") return "azure";
  if (raw === "memory") {
    if (process.env["NODE_ENV"] !== "test") {
      throw new Error(
        'BLOB_STORAGE_ADAPTER="memory" is only allowed when NODE_ENV=test',
      );
    }
    return "memory";
  }
  throw new Error(`Unknown BLOB_STORAGE_ADAPTER value: ${raw}`);
}

export interface BlobConditions {
  readonly leaseId?: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: "*";
}

export interface BlobUploadOptions {
  readonly blobHTTPHeaders?: { readonly blobContentType?: string };
  readonly conditions?: BlobConditions;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface BlobDownloadResponse {
  readonly readableStreamBody?: NodeJS.ReadableStream;
  readonly etag?: string;
  readonly lastModified?: Date;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly contentType?: string;
}

export interface BlobProperties {
  readonly etag?: string;
  readonly lastModified?: Date;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly leaseState?:
    | "available"
    | "leased"
    | "expired"
    | "breaking"
    | "broken";
  readonly contentType?: string;
  readonly contentLength?: number;
}

export interface BlobCopyPoller {
  pollUntilDone(): Promise<void>;
}

export interface BlobLeaseClientHandle {
  acquireLease(durationSec: number): Promise<{ readonly leaseId?: string }>;
  renewLease(): Promise<void>;
  releaseLease(): Promise<void>;
  breakLease(periodSec?: number): Promise<void>;
}

export interface BlobClientHandle {
  readonly name: string;
  readonly url: string;
  download(): Promise<BlobDownloadResponse>;
  downloadToBuffer(
    offset?: number,
    count?: number,
    options?: { readonly conditions?: BlobConditions },
  ): Promise<Buffer>;
  upload(
    body: Buffer | string,
    length: number,
    options?: BlobUploadOptions,
  ): Promise<{ readonly etag?: string }>;
  uploadData(
    data: Buffer,
    options?: BlobUploadOptions,
  ): Promise<{ readonly etag?: string }>;
  create(options?: BlobUploadOptions): Promise<{ readonly etag?: string }>;
  appendBlock(content: Buffer | string, length: number): Promise<void>;
  delete(options?: { readonly conditions?: BlobConditions }): Promise<void>;
  deleteIfExists(options?: {
    readonly conditions?: BlobConditions;
  }): Promise<boolean>;
  exists(): Promise<boolean>;
  getProperties(options?: {
    readonly conditions?: { readonly leaseId?: string };
  }): Promise<BlobProperties>;
  setMetadata(
    metadata: Readonly<Record<string, string>>,
    options?: { readonly conditions?: { readonly leaseId?: string } },
  ): Promise<void>;
  getBlobLeaseClient(leaseId?: string): BlobLeaseClientHandle;
  beginCopyFromURL(
    copySource: string,
    options?: {
      readonly intervalInMs?: number;
      readonly conditions?: BlobConditions;
    },
  ): Promise<BlobCopyPoller>;
}

export interface BlobContainerHandle {
  getBlobClient(path: string): BlobClientHandle;
  getBlockBlobClient(path: string): BlobClientHandle;
  getAppendBlobClient(path: string): BlobClientHandle;
  listBlobsFlat(options?: {
    readonly prefix?: string;
  }): AsyncIterable<{
    readonly name: string;
    readonly properties: { readonly lastModified?: Date };
  }>;
  createIfNotExists(options?: { readonly access?: "blob" }): Promise<void>;
  deleteIfExists(): Promise<void>;
}

export interface BlobStoreAdapter {
  getContainerClient(containerName: string): BlobContainerHandle;
}

/**
 * Storage errors thrown by adapters are `Error` subclasses with
 * `name: "RestError"`, numeric `statusCode` and a storage `code`:
 * - 404 / BlobNotFound
 * - 409 / BlobAlreadyExists (create-only on existing unleased blob)
 * - 409 / LeaseAlreadyPresent (acquire on leased blob)
 * - 412 / LeaseIdMissing | LeaseLost (missing/wrong/expired lease)
 * - 412 / ConditionNotMet (ifMatch/ifNoneMatch mismatch)
 */
export class BlobStoreError extends Error {
  override readonly name = "RestError";
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message?: string) {
    super(message ?? `${statusCode} ${code}`);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function blobNotFound(): BlobStoreError {
  return new BlobStoreError(404, "BlobNotFound", "BlobNotFound");
}

export function blobAlreadyExists(): BlobStoreError {
  return new BlobStoreError(409, "BlobAlreadyExists", "BlobAlreadyExists");
}

export function leaseAlreadyPresent(): BlobStoreError {
  return new BlobStoreError(409, "LeaseAlreadyPresent", "LeaseAlreadyPresent");
}

export function leaseIdMissing(): BlobStoreError {
  return new BlobStoreError(412, "LeaseIdMissing", "LeaseIdMissing");
}

export function leaseLost(): BlobStoreError {
  return new BlobStoreError(412, "LeaseLost", "LeaseLost");
}

export function conditionNotMet(): BlobStoreError {
  return new BlobStoreError(412, "ConditionNotMet", "ConditionNotMet");
}

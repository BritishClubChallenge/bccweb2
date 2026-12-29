// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Connection strings for the Azurite the script test suites run against.
 *
 * `scripts/with-azurite.mjs` starts a fresh emulator on dedicated ports and
 * exports `BLOB_CONNECTION_STRING` / `AzureWebJobsStorage` to the child, so
 * these read the environment first and only fall back to the dev emulator's
 * default `:10000/:10001/:10002` for a direct, unwrapped run.
 */

const ACCOUNT = "devstoreaccount1";
// Azurite's well-known development account key.
const ACCOUNT_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const BLOB_ENDPOINT = "http://127.0.0.1:10000/devstoreaccount1";
const PREFIX = `DefaultEndpointsProtocol=http;AccountName=${ACCOUNT};AccountKey=${ACCOUNT_KEY};`;

export const DEFAULT_BLOB_CONNECTION_STRING = `${PREFIX}BlobEndpoint=${BLOB_ENDPOINT};`;

export const DEFAULT_QUEUE_CONNECTION_STRING =
  DEFAULT_BLOB_CONNECTION_STRING +
  "QueueEndpoint=http://127.0.0.1:10001/devstoreaccount1;" +
  "TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;";

/** Blob-only connection string: the wrapper's env, else the dev default. */
export const localBlobConnectionString =
  process.env.BLOB_CONNECTION_STRING ?? DEFAULT_BLOB_CONNECTION_STRING;

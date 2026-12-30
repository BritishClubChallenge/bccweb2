// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { getContainerClient } from "../blob.js";

export type AuditCategory = "sign-override";

export async function appendAuditLine(
  category: AuditCategory,
  payload: object,
): Promise<void> {
  const path = auditPath(category, new Date());
  const client = getContainerClient("private").getAppendBlobClient(path);
  const line = `${JSON.stringify(payload)}\n`;

  try {
    await client.create({
      blobHTTPHeaders: { blobContentType: "application/x-ndjson" },
      conditions: { ifNoneMatch: "*" },
    });
  } catch (err: unknown) {
    if (!isAlreadyExists(err)) throw err;
  }

  await client.appendBlock(line, Buffer.byteLength(line));
}

function auditPath(category: AuditCategory, date: Date): string {
  return `audit/${category}-${date.toISOString().slice(0, 10)}.jsonl`;
}

function isAlreadyExists(err: unknown): boolean {
  const storageErr = err as { statusCode?: number; code?: string };
  return storageErr.statusCode === 409 ||
    storageErr.code === "BlobAlreadyExists";
}

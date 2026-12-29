// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Round blob path builders: the leaf shared by the round record and the
 * modules that hold a round lease without importing the record (importing the
 * record from them would create a blob ↔ roundRecord cycle). Imports only
 * `blobPath.ts`, which validates each id before it becomes a path segment.
 */
import { assertSafeBlobSegment } from "./blobPath.js";

/** The private blob path of a round document. */
export function roundPath(id: string): string {
  const path = `rounds/${id}.json`;
  assertSafeBlobSegment(id, path);
  return path;
}

/** The private blob path of a round's brief document. */
export function briefPath(id: string): string {
  const path = `round-briefs/${id}.json`;
  assertSafeBlobSegment(id, path);
  return path;
}

/** The private container prefix under which round documents live. */
export function roundsPrefix(): string {
  return "rounds/";
}

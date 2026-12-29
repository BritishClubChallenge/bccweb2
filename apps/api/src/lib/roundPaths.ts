// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Round blob path builders: the leaf shared by the round record and the
 * modules that hold a round lease without importing the record (importing the
 * record from them would create a blob ↔ roundRecord cycle). Imports only
 * `blobPath.ts`, which validates each id before it becomes a path segment.
 * Every `round-briefs/` literal in the API is built here.
 */
import { assertSafeBlobSegment } from "./blobPath.js";

/** `round-briefs/` prefix for the brief family (each id/file is validated per path). */
const BRIEF_PREFIX = "round-briefs/";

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

/** The private blob path of a round's brief PDF. */
export function briefPdfPath(id: string): string {
  return briefScopedPath(id, ".pdf");
}

/** The private blob path of one image belonging to a round's brief. */
export function briefImagePath(id: string, file: string): string {
  const path = `${BRIEF_PREFIX}${id}/${file}`;
  assertSafeBlobSegment(id, path);
  assertSafeBlobSegment(file, path);
  return path;
}

/** The private prefix under which a round's brief images live. */
export function briefImagePrefix(id: string): string {
  return briefScopedPath(id, "/");
}

/** The private container prefix under which round documents live. */
export function roundsPrefix(): string {
  return "rounds/";
}

function briefScopedPath(id: string, suffix: string): string {
  const path = `${BRIEF_PREFIX}${id}${suffix}`;
  assertSafeBlobSegment(id, path);
  return path;
}

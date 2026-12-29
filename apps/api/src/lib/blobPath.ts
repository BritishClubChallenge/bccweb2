// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Blob path safety: the single per-segment charset/traversal rule set, shared
 * by the blob client accessors (`blob.ts`) and the path builders
 * (`roundPaths.ts`). Importing only `http.ts` keeps this a leaf, so a path
 * builder can validate without importing `blob.ts` (which imports it).
 */
import { HttpError } from "./http.js";

/**
 * Reject one path segment with `HttpError(400, "INVALID_BLOB_PATH", "Invalid blob path")`
 * when it is empty, a dot segment, contains a backslash or control char, or holds any
 * character outside the safe set. The full `path` is accepted so a caller can fail on an
 * empty path too. Note: `.` and `..` satisfy the charset class (dots are in it), so the
 * explicit dot-segment checks stay load-bearing — do not fold them into the regex.
 */
export function assertSafeBlobSegment(segment: string, path: string): void {
  const unsafe =
    path.length === 0 ||
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(segment) ||
    !/^[A-Za-z0-9._-]+$/.test(segment);
  if (unsafe) {
    throw new HttpError(400, "INVALID_BLOB_PATH", "Invalid blob path");
  }
}

/**
 * The whole-path rule set applied by the blob client accessors: every `/`-segment must
 * pass `assertSafeBlobSegment`.
 */
export function assertSafeBlobPath(path: string): void {
  for (const segment of path.split("/")) {
    assertSafeBlobSegment(segment, path);
  }
}

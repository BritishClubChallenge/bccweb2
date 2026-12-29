// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Round blob path builders: the leaf shared by the round record and the
 * modules that hold a round lease without importing the record (importing the
 * record from them would create a blob ↔ roundRecord cycle). No imports.
 */

/** The private blob path of a round document. */
export function roundPath(id: string): string {
  return `rounds/${id}.json`;
}

/** The private blob path of a round's brief document. */
export function briefPath(id: string): string {
  return `round-briefs/${id}.json`;
}

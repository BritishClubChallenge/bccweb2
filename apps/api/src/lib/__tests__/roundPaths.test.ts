// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Contract test for the round path leaf (lib/roundPaths.ts): an unsafe id is
 * rejected at the moment its path is built, with the same 400
 * `INVALID_BLOB_PATH` contract the blob accessor applies.
 */
import { describe, expect, it } from "vitest";
import { assertSafeBlobPath } from "../blob.js";
import { HttpError } from "../http.js";
import { briefPath, roundPath, roundsPrefix } from "../roundPaths.js";

const HOSTILE_IDS = [
  "../x",
  "a/b",
  "a b",
  "café",
  "",
  "..",
  ".",
  "null\u0000byte",
  "back\\slash",
];

function expectInvalidPath(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    const httpErr = err as HttpError;
    expect(httpErr.status).toBe(400);
    expect(httpErr.code).toBe("INVALID_BLOB_PATH");
    expect(httpErr.detail).toBe("Invalid blob path");
    return httpErr;
  }
  throw new Error("expected the path builder to throw");
}

describe("roundPaths: validating path builders", () => {
  it.each(HOSTILE_IDS)("roundPath rejects unsafe id %j", (id) => {
    expectInvalidPath(() => roundPath(id));
  });

  it.each(HOSTILE_IDS)("briefPath rejects unsafe id %j", (id) => {
    expectInvalidPath(() => briefPath(id));
  });

  it.each([
    "3f9a-uuid_id",
    "round-1",
  ])("accepts safe id %j", (id) => {
    expect(roundPath(id)).toBe(`rounds/${id}.json`);
    expect(briefPath(id)).toBe(`round-briefs/${id}.json`);
  });

  it("roundsPrefix returns the round listing prefix", () => {
    expect(roundsPrefix()).toBe("rounds/");
  });

  it("shares the rule set with assertSafeBlobPath", () => {
    const fromPath = expectInvalidPath(() => assertSafeBlobPath("pilots/a b.json"));
    const fromRound = expectInvalidPath(() => roundPath("a b"));
    expect(fromRound.code).toBe(fromPath.code);
    expect(fromRound.status).toBe(fromPath.status);
  });
});

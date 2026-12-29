// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Positive contract for #283's unified missing-round rule: at every seam the
 * round record owns, a missing round is `HttpError(404, "NOT_FOUND", "Round
 * not found")` (or `null` through `readRoundOrNull`), and non-404 faults pass
 * through unchanged.
 *
 * Spy hygiene follows roundRecord.test.ts: every readJson/writePrivateJson spy
 * is created AFTER the fixtures are seeded, and its call arguments are
 * snapshotted immediately after the operation resolves.
 */

import { randomUUID } from "node:crypto";
import type { Round } from "@bccweb/types";
import { afterEach, describe, expect, test, vi } from "vitest";

import { invokeQueue } from "../../__tests__/helpers/api.js";
import * as blobJson from "../blobJson.js";
import { HttpError } from "../http.js";
import type { RoundMutation, RoundMutationOptions } from "../roundRecord.js";
import {
  mutateRound,
  mutateRoundRenewing,
  mutateRoundRenewingRaw,
  mutateRoundRetry,
  readRound,
  readRoundOrNull,
} from "../roundRecord.js";
import {
  readRound as readRoundBlob,
  roundFixture,
  seedRound,
} from "./puretrackStatus.fixtures.js";
import "../../functions/briefPdf.js";

const NOT_FOUND = { status: 404, code: "NOT_FOUND", detail: "Round not found" };

type MutatingOp = (
  id: string,
  step: (round: Round) => Promise<string>,
  opts?: RoundMutationOptions<string>,
) => Promise<RoundMutation<string>>;

const MUTATING_OPS: ReadonlyArray<readonly [string, MutatingOp]> = [
  ["mutateRound", mutateRound],
  ["mutateRoundRenewing", mutateRoundRenewing],
  ["mutateRoundRenewingRaw", mutateRoundRenewingRaw],
  ["mutateRoundRetry", mutateRoundRetry],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("round record: unified missing-round handling (issue #283)", () => {
  test("readRound on a missing round rejects with 404 NOT_FOUND", async () => {
    const err = await readRound(randomUUID()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject(NOT_FOUND);
  });

  test("readRoundOrNull returns null for a missing round", async () => {
    await expect(readRoundOrNull(randomUUID())).resolves.toBeNull();
  });

  test("readRoundOrNull returns an existing round", async () => {
    const round = roundFixture();
    await seedRound(round);

    await expect(readRoundOrNull(round.id)).resolves.toEqual(round);
  });

  test("readRoundOrNull rethrows a non-404 storage failure unchanged", async () => {
    const round = roundFixture();
    await seedRound(round);
    const boom = Object.assign(new Error("storage unavailable"), { statusCode: 503 });
    vi.spyOn(blobJson, "readJson").mockRejectedValueOnce(boom);

    await expect(readRoundOrNull(round.id)).rejects.toBe(boom);
  });

  test("mutateRoundRenewingRaw on a missing round rejects with 404 NOT_FOUND", async () => {
    const err = await mutateRoundRenewingRaw(randomUUID(), async () => "never").catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject(NOT_FOUND);
  });

  test("mutateRoundRetry on a missing round rejects with 404 NOT_FOUND", async () => {
    const err = await mutateRoundRetry(randomUUID(), async () => "never").catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject(NOT_FOUND);
  });

  test("handleBriefPdfJob on a missing round rejects with 404 NOT_FOUND", async () => {
    const job = {
      roundId: randomUUID(),
      briefVersion: 1,
      pdfAttemptId: randomUUID(),
    };

    const err = await invokeQueue("briefPdf", job, { dequeueCount: 1 }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject(NOT_FOUND);
  });

  test("mutateRoundRenewingRaw takes the raw read: no readJson, one write of the in-place mutation", async () => {
    const round = roundFixture();
    await seedRound(round);
    const readSpy = vi.spyOn(blobJson, "readJson");
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");
    let seen: unknown;

    const mutation = await mutateRoundRenewingRaw(round.id, async (r) => {
      seen = r;
      r.maxTeams = 7;
      return "ok";
    });
    const readJsonCalls = readSpy.mock.calls.length;
    const writePaths = writeSpy.mock.calls.map((c) => c[0]);

    expect(mutation.result).toBe("ok");
    expect(mutation.round).toBe(seen);
    expect(readJsonCalls).toBe(0);
    expect(writePaths).toEqual([`rounds/${round.id}.json`]);
    const persisted = await readRoundBlob(round.id);
    expect(persisted.maxTeams).toBe(7);
    expect(persisted).toEqual(mutation.round);
  });

  describe("opts.commit predicate", () => {
    test.each(MUTATING_OPS)(
      "%s skips the write when commit returns false",
      async (_name, op) => {
        const round = roundFixture();
        await seedRound(round);
        const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

        const mutation = await op(
          round.id,
          async (r) => {
            r.maxTeams = 3;
            return "skip";
          },
          { commit: () => false },
        );
        const writePaths = writeSpy.mock.calls.map((c) => c[0]);

        expect(mutation.result).toBe("skip");
        expect(writePaths).toEqual([]);
        expect((await readRoundBlob(round.id)).maxTeams).toBe(round.maxTeams);
      },
    );

    test.each(MUTATING_OPS)(
      "%s writes when commit returns true",
      async (_name, op) => {
        const round = roundFixture();
        await seedRound(round);
        const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

        const mutation = await op(
          round.id,
          async (r) => {
            r.maxTeams = 3;
            return "write";
          },
          { commit: () => true },
        );
        const writePaths = writeSpy.mock.calls.map((c) => c[0]);

        expect(mutation.result).toBe("write");
        expect(writePaths).toEqual([`rounds/${round.id}.json`]);
        expect((await readRoundBlob(round.id)).maxTeams).toBe(3);
      },
    );

    test.each(MUTATING_OPS)("%s writes when commit is omitted", async (_name, op) => {
      const round = roundFixture();
      await seedRound(round);
      const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

      const mutation = await op(round.id, async (r) => {
        r.maxTeams = 3;
        return "default";
      });
      const writePaths = writeSpy.mock.calls.map((c) => c[0]);

      expect(mutation.result).toBe("default");
      expect(writePaths).toEqual([`rounds/${round.id}.json`]);
      expect((await readRoundBlob(round.id)).maxTeams).toBe(3);
    });
  });
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Contract test for the config record (lib/configRecord.ts, issue #273).
 *
 * Runs against Azurite and pins the single fallback rule: an absent config
 * blob means schema defaults; every other read/parse/storage error propagates
 * unchanged. Also pins the seed-once behaviour of `ensureConfig` and the leased
 * read-modify-write (with one seed-and-retry on absence) of `mutateConfig`.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigSchema } from "@bccweb/schemas";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getPrivateBlobClient } from "../blob.js";
import * as blobJson from "../blobJson.js";
import { mutateConfig, ensureConfig, readConfig } from "../configRecord.js";
import {
  privateBlobExists,
  readPrivateJson,
  writePrivateJson,
} from "../../__tests__/helpers/seed.js";

beforeEach(async () => {
  await getPrivateBlobClient("config.json").deleteIfExists();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("config record: readConfig", () => {
  test("C1 an absent config returns schema defaults without writing", async () => {
    expect(await privateBlobExists("config.json")).toBe(false);
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

    const result = await readConfig();

    expect(result).toEqual(ConfigSchema.parse({}));
    expect(await privateBlobExists("config.json")).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("C2 a partial stored config is returned healed by the schema", async () => {
    await writePrivateJson("config.json", { leagueRoundScoresCounted: 2 });

    const result = await readConfig();

    expect(result.leagueRoundScoresCounted).toBe(2);
    expect(result.maxTeamsInClub).toBe(2);
    expect(result.wingFactors["EN B"]).toBe(0.9);
    expect(result.pilotFactors).toEqual(ConfigSchema.parse({}).pilotFactors);
  });

  test("C3 a malformed stored config rejects with BlobShapeError", async () => {
    await writePrivateJson("config.json", { wingFactors: [] });

    await expect(readConfig()).rejects.toMatchObject({ name: "BlobShapeError" });
  });

  test("C4 a non-404 read failure propagates as the identical error object", async () => {
    const boom = Object.assign(new Error("x"), { statusCode: 503 });
    vi.spyOn(blobJson, "readJson").mockRejectedValueOnce(boom);

    await expect(readConfig()).rejects.toBe(boom);
  });

  test("C5 a 404-shaped read failure is treated as absence", async () => {
    vi.spyOn(blobJson, "readJson").mockRejectedValueOnce(
      Object.assign(new Error("not found"), { statusCode: 404 }),
    );

    await expect(readConfig()).resolves.toEqual(ConfigSchema.parse({}));
  });
});

describe("config record: ensureConfig", () => {
  test("C6 an absent config persists defaults create-only and returns them", async () => {
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

    const result = await ensureConfig();

    expect(result).toEqual(ConfigSchema.parse({}));
    expect(await privateBlobExists("config.json")).toBe(true);
    expect(await readPrivateJson("config.json")).toEqual(result);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0]?.[3]).toBeUndefined();
    expect(writeSpy.mock.calls[0]?.[4]).toEqual({ ifNoneMatch: "*" });
  });

  test.each([409, 412])(
    "C7 ensureConfig tolerates a concurrent create (%i) without retrying",
    async (statusCode) => {
      const writeSpy = vi
        .spyOn(blobJson, "writePrivateJson")
        .mockRejectedValueOnce(Object.assign(new Error("exists"), { statusCode }));

      await expect(ensureConfig()).resolves.toEqual(ConfigSchema.parse({}));
      expect(writeSpy).toHaveBeenCalledTimes(1);
    },
  );

  test("C8 ensureConfig with a malformed blob rejects BlobShapeError and writes nothing", async () => {
    await writePrivateJson("config.json", { wingFactors: [] });
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

    await expect(ensureConfig()).rejects.toMatchObject({ name: "BlobShapeError" });
    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("C9 ensureConfig with a storage 503 rejects with the identical error and writes nothing", async () => {
    const boom = Object.assign(new Error("x"), { statusCode: 503 });
    vi.spyOn(blobJson, "readJson").mockRejectedValueOnce(boom);
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

    await expect(ensureConfig()).rejects.toBe(boom);
    expect(writeSpy).not.toHaveBeenCalled();
  });
});

describe("config record: mutateConfig", () => {
  test("C10 mutateConfig updates and persists an existing config under a lease", async () => {
    await writePrivateJson("config.json", { leagueRoundScoresCounted: 2 });
    const seen: unknown[] = [];
    const update = vi.fn((existing) => {
      seen.push(existing);
      return { ...existing, leagueRoundScoresCounted: 3 };
    });

    const result = await mutateConfig(update);

    expect(update).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual({ ...ConfigSchema.parse({}), leagueRoundScoresCounted: 2 });
    expect(result.leagueRoundScoresCounted).toBe(3);
    expect(await readPrivateJson("config.json")).toEqual(result);
  });

  test("C11 mutateConfig on an absent config seeds defaults create-only, then mutates under a lease", async () => {
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");
    const update = vi.fn((existing) => ({ ...existing, maxTeamsInClub: 4 }));

    const result = await mutateConfig(update);

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toEqual(ConfigSchema.parse({}));
    expect(result.maxTeamsInClub).toBe(4);
    expect(await privateBlobExists("config.json")).toBe(true);
    expect(await readPrivateJson("config.json")).toEqual(result);
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(writeSpy.mock.calls[0]?.[3]).toBeUndefined();
    expect(writeSpy.mock.calls[0]?.[4]).toEqual({ ifNoneMatch: "*" });
    expect(typeof writeSpy.mock.calls[1]?.[3]).toBe("string");
  });

  test("C12 mutateConfig rejects a malformed existing blob without calling update or writing", async () => {
    await writePrivateJson("config.json", { wingFactors: [] });
    const update = vi.fn((existing) => existing);
    const writeSpy = vi.spyOn(blobJson, "writePrivateJson");

    await expect(mutateConfig(update)).rejects.toMatchObject({ name: "BlobShapeError" });
    expect(update).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await readPrivateJson("config.json")).toEqual({ wingFactors: [] });
  });

  test("C13 mutateConfig propagates a held-lease conflict untranslated", async () => {
    await writePrivateJson("config.json", { leagueRoundScoresCounted: 2 });
    const leaseClient = getPrivateBlobClient("config.json").getBlobLeaseClient();
    await leaseClient.acquireLease(30);
    const update = vi.fn((existing) => existing);
    let caught: unknown;

    try {
      await mutateConfig(update).catch((err: unknown) => {
        caught = err;
        return undefined;
      });
    } finally {
      await leaseClient.releaseLease();
    }

    const statusCode = (caught as { statusCode?: number } | undefined)?.statusCode;
    expect([409, 412]).toContain(statusCode);
    expect(update).not.toHaveBeenCalled();
  });
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "..");
const CONFIG_RECORD = "lib/configRecord.ts";

/** Every non-test `.ts` source under `apps/api/src`, keyed by src-relative path. */
async function nonTestSources(): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__") continue;
        await walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const rel = path.relative(SRC, full).split(path.sep).join("/");
        sources.set(rel, await fs.readFile(full, "utf8"));
      }
    }
  }
  await walk(SRC);
  return sources;
}

const ALL_SOURCES = await nonTestSources();

function filesMatching(sources: Map<string, string>, pattern: RegExp): string[] {
  const matched: string[] = [];
  for (const [rel, source] of sources) {
    if (pattern.test(source)) matched.push(rel);
  }
  return matched.sort();
}

describe("config record ownership guard", () => {
  test("G1 only lib/configRecord.ts names the config blob", () => {
    expect(filesMatching(ALL_SOURCES, /"config\.json"/)).toEqual([CONFIG_RECORD]);
  });

  test("G2 no module outside the record defines a config loader", () => {
    const nonOwners = new Map(ALL_SOURCES);
    nonOwners.delete(CONFIG_RECORD);
    const loaderPattern =
      /(?:export\s+)?(?:async\s+)?function\s+(?:loadConfig|readRegistrationConfig|readConfig)\s*\(/;
    expect(filesMatching(nonOwners, loaderPattern)).toEqual([]);
  });

  test("G3 configRecord.ts is the record's public surface", () => {
    const source = ALL_SOURCES.get(CONFIG_RECORD) ?? "";
    expect(source).toContain("export async function readConfig");
    expect(source).toContain("export async function ensureConfig");
    expect(source).toContain("export async function mutateConfig");
    expect(source).toContain('from "./blobJson.js"');
    expect(source).toContain('from "./blob.js"');
    expect(source).toContain('from "./http.js"');
    expect(source).toContain('from "@bccweb/schemas"');
    expect(source).not.toContain("getContainerClient");
    expect(source).not.toContain("getBlobServiceClient");
    expect(source).not.toContain("respond");
    expect(source).not.toContain("HttpError");
  });
});

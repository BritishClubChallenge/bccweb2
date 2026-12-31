// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The config record (issue #273): the single production reader/writer of the
 * `config.json` blob and the one owner of its missing-vs-error rule.
 *
 * Single fallback rule: an absent config blob means `ConfigSchema.parse({})`
 * (schema defaults); every non-404 error propagates unchanged. "Malformed"
 * here means anything `readJson` rejects beyond the 404 absence check — a
 * schema-invalid shape (`BlobShapeError`), invalid JSON (`SyntaxError`), or a
 * storage read failure. `ConfigSchema`'s lenient per-field `healed`/defaults
 * behaviour for a recoverable record is unchanged; only a shape the schema
 * rejects outright is an error.
 *
 * | op            | lease                   | missing config                             | non-404 error        |
 * | ---           | ---                     | ---                                        | ---                  |
 * | readConfig    | none                    | `ConfigSchema.parse({})` (no write)        | propagated unchanged |
 * | ensureConfig  | none + create-only seed | persist defaults (`ifNoneMatch: "*"`)      | propagated unchanged |
 * | mutateConfig  | `withPrivateLease` (one seed-and-retry) | seed defaults, retry the lease once | propagated unchanged |
 */

import type { Config } from "@bccweb/types";
import { ConfigSchema } from "@bccweb/schemas";
import { getPrivateBlobClient, withPrivateLease } from "./blob.js";
import { readJson, writePrivateJson } from "./blobJson.js";
import { httpStatus, isNotFound } from "./http.js";

const CONFIG_PATH = "config.json";
const SEED_MAX_ATTEMPTS = 10;

/** One read; a 404 is absence (`null`), every other error propagates. */
async function readConfigOrNull(): Promise<Config | null> {
  try {
    return await readJson(
      getPrivateBlobClient(CONFIG_PATH),
      ConfigSchema,
      CONFIG_PATH,
    );
  } catch (err: unknown) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Absent ⇒ schema defaults (single fallback rule). Malformed/storage ⇒ throw. */
export async function readConfig(): Promise<Config> {
  return (await readConfigOrNull()) ?? ConfigSchema.parse({});
}

/**
 * Defaults persisted create-only; 409/412 mean a concurrent caller created it.
 * Mirrors the admin handler's previous retry loop byte-for-byte.
 */
async function seedDefaultConfig(): Promise<Config> {
  const defaults = ConfigSchema.parse({});
  for (let attempt = 1; attempt <= SEED_MAX_ATTEMPTS; attempt += 1) {
    try {
      await writePrivateJson(CONFIG_PATH, ConfigSchema, defaults, undefined, {
        ifNoneMatch: "*",
      });
      return defaults;
    } catch (err: unknown) {
      const status = httpStatus(err);
      if (status === 409 || status === 412) return defaults;
      if (attempt === SEED_MAX_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
  throw new Error("unreachable");
}

/** Admin GET: present config, or persist + return defaults on absence. */
export async function ensureConfig(): Promise<Config> {
  const existing = await readConfigOrNull();
  if (existing !== null) return existing;
  return seedDefaultConfig();
}

async function runConfigMutation(
  update: (existing: Config) => Config,
): Promise<Config> {
  return withPrivateLease(CONFIG_PATH, async (leaseId) => {
    const existing = await readJson(
      getPrivateBlobClient(CONFIG_PATH),
      ConfigSchema,
      CONFIG_PATH,
    );
    const next = update(existing);
    await writePrivateJson(CONFIG_PATH, ConfigSchema, next, leaseId);
    return next;
  });
}

/**
 * Admin PUT: leased read-modify-write. A 404 anywhere inside the leased
 * mutation (lease acquisition, leased read, or the update callback) is treated
 * as a missing blob: seed defaults and retry once (matches the old admin
 * handler's storage-404 catch, using the shared `isNotFound` seam). Every
 * other error propagates unchanged.
 */
export async function mutateConfig(
  update: (existing: Config) => Config,
): Promise<Config> {
  try {
    return await runConfigMutation(update);
  } catch (err: unknown) {
    if (!isNotFound(err)) throw err;
  }
  await seedDefaultConfig();
  return runConfigMutation(update);
}

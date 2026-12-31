// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The round brief module (issue #287): the single owner of the round brief's
 * content rules — its blob reads, its seed/freeze/version/hash rules, the
 * material-change invalidation decision and the Brief Publication pointer
 * (`round.brief`) built at lock.
 *
 * The split follows CONTEXT.md: the **Round Brief** (what pilots sign) lives
 * here; the **Brief Publication** (`round.brief` pointer + PDF state) is built
 * here by `buildPublication` and managed afterwards by `lib/briefPdf.ts`.
 * `round-briefs/` paths all come from the `roundPaths.ts` leaf.
 *
 * Two read primitives: `readBrief` throws (the in-lease reads that depend on
 * that) and `readBriefOrNull` maps a storage 404 to `null` and rethrows
 * anything else. Callers that answer `500 INTERNAL` on a non-404 fault keep
 * that mapping at their own site.
 *
 * Imports must stay acyclic: no `roundRecord`, no `../functions/*`, no
 * `roundTransitions`, and only a TYPE import of `signTofly/resolution.js`
 * (a runtime import would close `briefVersion → roundBrief` into a cycle).
 */
import { createHash } from "node:crypto";
import type {
  BriefTeamEntry,
  BriefVersion,
  PilotSummary,
  Round,
  RoundBrief,
} from "@bccweb/types";
import {
  BriefSchema,
  MATERIAL_BRIEF_FIELDS,
  PilotSchema,
  PilotSummarySchema,
  SiteSchema,
} from "@bccweb/schemas";
import * as z from "zod/v4";
import { getBlobClient, getPrivateBlobClient } from "./blob.js";
import { readJson, writePrivateJson } from "./blobJson.js";
import { HttpError } from "./http.js";
import { briefPath, briefPdfPath } from "./roundPaths.js";
import type { SignatureLedgerView } from "./signTofly/resolution.js";
import { getTelemetryClient } from "./telemetry.js";

// Canonical material-field list lives in @bccweb/schemas (single source, B5);
// re-exported here so `signTofly/briefVersion.ts` keeps its one-way re-export
// chain intact for the modules and tests that import it there.
export { MATERIAL_BRIEF_FIELDS };

/** The canonical detail for every path that requires a brief (B1/B2). */
export const BRIEF_REQUIRED_MESSAGE =
  "A round brief is required for this step — create or complete the brief before retrying";

/** Signing's hash-mismatch detail — deliberately distinct from the lock's (B4). */
export const BRIEF_HASH_MISMATCH_MESSAGE =
  "Round brief changed since it was finalised";

/** The three coordinator-authored times that live on the brief, not the Round. */
export interface BriefTimes {
  briefingTime?: string;
  checkInByTime?: string;
  landByTime?: string;
}

/** Arguments to `freezeBrief`; `now` is an injectable clock for deterministic tests. */
export interface FreezeBriefArgs {
  readonly round: Round;
  readonly brief: RoundBrief;
  readonly teams: BriefTeamEntry[];
  readonly ledger: SignatureLedgerView;
  readonly callerUserId: string;
  readonly now?: string;
}

const PilotSummariesSchema = z.array(PilotSummarySchema);

// ─── Round Brief (content) ────────────────────────────────────────────────

/**
 * Read a round brief. A missing blob stays a storage 404 error, so the
 * in-lease reads (`readRoundAndBrief`, the PDF worker) keep their failure
 * semantics; absence-tolerant callers use `readBriefOrNull`.
 */
export async function readBrief(id: string): Promise<RoundBrief> {
  const path = briefPath(id);
  return readJson(getPrivateBlobClient(path), BriefSchema, path);
}

/** Read a round brief, mapping a missing blob to `null`; any other error rethrows. */
export async function readBriefOrNull(id: string): Promise<RoundBrief | null> {
  try {
    return await readBrief(id);
  } catch (err: unknown) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

/**
 * Handler-side brief read: a missing brief is `null`, and any non-404 storage
 * failure answers `500 INTERNAL` — the mapping the brief endpoints and the
 * brief-complete/lock gates have always used (preserved, see P1/P2).
 */
export async function readBriefOrInternalError(id: string): Promise<RoundBrief | null> {
  try {
    return await readBriefOrNull(id);
  } catch {
    throw new HttpError(500, "INTERNAL");
  }
}

/** The in-lease brief read (roundRecord, puretrackStatus): storage errors propagate. */
export function readBriefForLease(id: string): Promise<RoundBrief> {
  return readBrief(id);
}

/** Write the brief document, optionally under its blob lease. */
export async function writeBrief(
  id: string,
  brief: RoundBrief,
  leaseId?: string,
): Promise<void> {
  await writePrivateJson(briefPath(id), BriefSchema, brief, leaseId);
}

/** A brief is required to freeze/compute the material hash. */
export function requireBriefForFreeze(brief: RoundBrief | null): RoundBrief {
  if (!brief) {
    throw new HttpError(409, "BRIEF_REQUIRED", BRIEF_REQUIRED_MESSAGE);
  }
  return brief;
}

/**
 * G2: a signature may only attach to a FROZEN, untampered brief — a missing or
 * hash-less brief is BRIEF_REQUIRED (no lazy-create on the signing path), and a
 * `hash` that no longer matches the material content is rejected.
 */
export function requireFrozenBrief(brief: RoundBrief | null): RoundBrief {
  if (!brief || !brief.hash) {
    throw new HttpError(409, "BRIEF_REQUIRED", BRIEF_REQUIRED_MESSAGE);
  }
  if (computeBriefHash(brief) !== brief.hash) {
    throw new HttpError(409, "BRIEF_HASH_MISMATCH", BRIEF_HASH_MISMATCH_MESSAGE);
  }
  return brief;
}

/**
 * True when the brief has a frozen hash that still matches its material content.
 * The round view's lock gate uses this to mirror `assertFrozenBriefIntact`: a
 * tampered brief makes the lock handler reject with `BRIEF_HASH_MISMATCH`
 * before it ever checks signatures, and signing/override is rejected too, so a
 * `SIGNATURES_INCOMPLETE` notice would disable the button on a reason the
 * operator cannot clear by signing. Leave the gate null and let the handler
 * answer with the earlier error.
 */
export function isFrozenBriefIntact(brief: RoundBrief): boolean {
  return brief.hash !== undefined && computeBriefHash(brief) === brief.hash;
}

/**
 * The frozen material hash MUST still match — otherwise the persisted brief
 * was mutated out-of-band since brief-complete. Abort the lock (the round
 * write never runs, so it stays BriefComplete) with a diagnostic and an
 * operator-actionable message; never a silent failure.
 */
export function assertFrozenBriefIntact(roundId: string, brief: RoundBrief): void {
  if (brief.hash === undefined || computeBriefHash(brief) !== brief.hash) {
    getTelemetryClient()?.trackTrace({
      message: "brief.lockHashMismatch",
      properties: { roundId },
    });
    throw new HttpError(
      409,
      "BRIEF_HASH_MISMATCH",
      "Brief material no longer matches its frozen sign-to-fly hash — reopen and re-complete the round before locking",
    );
  }
}

/**
 * The single brief "seed" source. Shared by every create path — eager create,
 * lazy-create on first edit (T6) and on first image (T9) — so all three
 * converge on a byte-identical document for the same inputs (bar
 * `generatedAt`). Reads the site INTERNALLY for `guideUrl`; copies
 * siteName/W3W from `round.site` and date/club from the round; leaves
 * safety/narrative blank; sets `imagePaths:[]`, `teams:[]`, `version:1` and NO
 * `hash` (frozen at first brief-complete — T7).
 */
export async function buildInitialBrief(
  round: Round,
  times?: BriefTimes,
): Promise<RoundBrief> {
  let siteGuideUrl: string | undefined;
  try {
    const sitePath = `sites/${round.site.id}.json`;
    const site = await readJson(getPrivateBlobClient(sitePath), SiteSchema, sitePath);
    siteGuideUrl = site.guideUrl;
  } catch {
    siteGuideUrl = undefined;
  }

  return {
    roundId: round.id,
    generatedAt: new Date().toISOString(),
    date: round.date,
    siteName: round.site.name,
    guideUrl: siteGuideUrl,
    parkingW3W: round.site.parkingW3W,
    briefingW3W: round.site.briefingW3W,
    takeOffW3W: round.site.takeOffW3W,
    briefingTime: times?.briefingTime,
    checkInByTime: times?.checkInByTime,
    landByTime: times?.landByTime,
    organisingClubName: round.organisingClub?.name,
    pureTrackGroupName: round.pureTrackGroupName,
    pureTrackGroupSlug: round.pureTrackGroupSlug,
    imagePaths: [],
    version: 1,
    teams: [],
  };
}

/**
 * Seed a round's brief: the pure builder plus the create-only CAS write
 * (`ifNoneMatch:"*"` — a concurrent create wins and is a no-op).
 */
export async function createBriefFromRound(
  round: Round,
  times?: BriefTimes,
): Promise<RoundBrief> {
  const brief = await buildInitialBrief(round, times);
  await writeBriefIfAbsent(round.id, brief);
  return brief;
}

/**
 * Create-or-skip the minimal placeholder brief the PureTrack cross-blob lease
 * needs (CAS `ifNoneMatch:"*"`, 409/412 = no-op).
 */
export async function ensureBriefPlaceholder(id: string): Promise<void> {
  const placeholder: RoundBrief = {
    roundId: id,
    generatedAt: new Date().toISOString(),
    date: "1970-01-01",
    siteName: "Pending",
    teams: [],
  };
  await writeBriefIfAbsent(id, placeholder);
}

async function writeBriefIfAbsent(id: string, brief: RoundBrief): Promise<void> {
  try {
    await writePrivateJson(briefPath(id), BriefSchema, brief, undefined, {
      ifNoneMatch: "*",
    });
  } catch (err: unknown) {
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode !== 409 && statusCode !== 412) throw err;
  }
}

/** The brief's team roster: Filled slots that already carry a pilot snapshot. */
export async function buildBriefTeams(round: Round): Promise<BriefTeamEntry[]> {
  const pilotsIndex = await readJson(
    getBlobClient("pilots.json"),
    PilotSummariesSchema,
    "pilots.json",
  ).catch(() => [] as PilotSummary[]);
  const pilotNameMap = new Map(pilotsIndex.map((p) => [p.id, p]));

  return Promise.all(
    round.teams
      .filter((t) => t.pilots.some((s) => s.status === "Filled"))
      .map(async (t) => ({
        teamName: t.teamName,
        clubName: t.club.name,
        pureTrackGroupId: t.pureTrackGroupId,
        pureTrackGroupSlug: t.pureTrackGroupSlug,
        pilots: await Promise.all(
          t.pilots
            .filter((s) => s.status === "Filled" && s.pilotId && s.snapshot)
            .map(async (s) => {
              const pilotMeta = pilotNameMap.get(s.pilotId!);
              let wingManufacturer;
              let bhpaNumber;
              let pureTrackId;
              try {
                const pilotPath = `pilots/${s.pilotId!}.json`;
                const pilotDoc = await readJson(
                  getPrivateBlobClient(pilotPath),
                  PilotSchema,
                  pilotPath,
                );
                wingManufacturer = pilotDoc.wingManufacturer;
                bhpaNumber = pilotDoc.bhpaNumber;
                pureTrackId = pilotDoc.pureTrackId;
              } catch {
                wingManufacturer = undefined;
              }
              return {
                placeInTeam: s.placeInTeam,
                pilotId: s.pilotId!,
                name: pilotMeta?.name ?? s.pilotId!,
                bhpaNumber,
                pureTrackId,
                ...(wingManufacturer ? { wingManufacturer } : {}),
                isScoring: s.isScoring,
                snapshot: s.snapshot!,
              };
            })
        ),
      }))
  );
}

/**
 * Freeze the brief for brief-complete: refresh its derived roster/echoes,
 * archive the superseded version on a material change (bumping the version),
 * then demote signatures resolved against the superseded version.
 *
 * MUTATES `brief` (freeze/version bump) and `round` (sign-to-fly demotion) but
 * performs NO persistence: the real path persists afterwards; the dryRun path
 * passes CLONES so nothing is written. The ledger is resolved AFTER the version
 * bump, so superseded flags are judged against the NEW brief version.
 */
export function freezeBrief(args: FreezeBriefArgs): { invalidatedSignatureCount: number } {
  const { round, brief, teams, ledger, callerUserId } = args;
  const now = args.now ?? new Date().toISOString();

  brief.teams = teams;
  brief.date = round.date;
  brief.siteName = round.site.name;
  brief.organisingClubName = round.organisingClub?.name;
  brief.pureTrackGroupName = round.pureTrackGroupName;
  brief.pureTrackGroupSlug = round.pureTrackGroupSlug;

  const newHash = computeBriefHash(brief);
  if (brief.hash === undefined) {
    brief.hash = newHash;
  } else if (brief.hash !== newHash) {
    const archived: BriefVersion = {
      version: brief.version ?? 1,
      hash: brief.hash,
      createdAt: brief.generatedAt ?? now,
      createdBy: callerUserId,
      supersededAt: now,
    };
    brief.versionHistory = [...(brief.versionHistory ?? []), archived];
    brief.version = (brief.version ?? 1) + 1;
    brief.hash = newHash;
  }

  const invalidatedSignatureCount = ledger.resolveAgainst(brief).demoteSuperseded(round);
  return { invalidatedSignatureCount };
}

/**
 * The brief a lock persists: the FROZEN brief refreshed only in its
 * non-material parts (team roster plus the PureTrack/site/date/club echoes).
 */
export async function mergeBriefForLock(
  round: Round,
  existing: RoundBrief
): Promise<RoundBrief> {
  // Lock refreshes ONLY non-material parts of the FROZEN brief: the team roster
  // (re-snapshotted pilots) plus the PureTrack/site/date/club echoes. The frozen
  // brief is the base of truth, so every safety-material field, the cosmetic
  // briefer, and the freeze identity (version/versionHistory/hash) carry over
  // byte-identical and computeBriefHash(result) === existing.hash still holds.
  const merged: RoundBrief = {
    ...existing,
    teams: await buildBriefTeams(round),
    siteName: round.site.name,
    date: round.date,
    organisingClubName: round.organisingClub?.name,
    pureTrackGroupName: round.pureTrackGroupName,
    pureTrackGroupSlug: round.pureTrackGroupSlug,
  };
  // B5: re-impose each frozen material field BY NAME from the SINGLE
  // MATERIAL_BRIEF_FIELDS declaration (no hand-kept copy that can drift), so the
  // hash survives even if the spread above is ever changed to re-derive a
  // material field from the Round. `briefer` is the editable-cosmetic extra; the
  // freeze identity is never re-derived at lock.
  for (const field of MATERIAL_BRIEF_FIELDS) {
    Object.assign(merged, { [field]: existing[field] });
  }
  merged.briefer = existing.briefer;
  merged.version = existing.version;
  merged.versionHistory = existing.versionHistory;
  merged.hash = existing.hash;
  return merged;
}

export function computeBriefHash(brief: RoundBrief): string {
  const material = Object.fromEntries(
    MATERIAL_BRIEF_FIELDS.map((path) => [path, getByPath(brief, path) ?? null]),
  );
  return createHash("sha256")
    .update(sortedJSONStringify(material), "utf8")
    .digest("hex");
}

export function diffMaterialFields(prev: RoundBrief, next: RoundBrief): string[] {
  return MATERIAL_BRIEF_FIELDS.filter((path) => {
    const prevValue = getByPath(prev, path) ?? null;
    const nextValue = getByPath(next, path) ?? null;
    return sortedJSONStringify(prevValue) !== sortedJSONStringify(nextValue);
  });
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function getByPath(source: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current === null || typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, source);
}

function sortedJSONStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): JsonValue {
  if (value === undefined) return null;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce<Record<string, JsonValue>>((acc, key) => {
        acc[key] = sortJson((value as Record<string, unknown>)[key]);
        return acc;
      }, {});
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return value.toString();
  }
  return "";
}

// ─── Brief Publication (pointer), kept apart ──────────────────────────────

/**
 * The `round.brief` pointer published at lock: the brief version the PDF job
 * renders, the JSON/PDF paths and a fresh `pending` PDF attempt.
 */
export function buildPublication(
  round: Round,
  lock: { roundId: string; briefGeneratedAt: string; pdfAttemptId: string },
): NonNullable<Round["brief"]> {
  return {
    version: (round.brief?.version ?? 0) + 1,
    jsonPath: briefPath(lock.roundId),
    pdfPath: briefPdfPath(lock.roundId),
    generatedAt: lock.briefGeneratedAt,
    pdfStatus: "pending",
    pdfError: undefined,
    pdfUpdatedAt: new Date().toISOString(),
    pdfAttemptId: lock.pdfAttemptId,
  };
}

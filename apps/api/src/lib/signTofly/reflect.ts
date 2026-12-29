// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { BriefSchema } from "@bccweb/schemas";
import type { RoundBrief } from "@bccweb/types";

import { getPrivateBlobClient } from "../blob.js";
import { readJson } from "../blobJson.js";
import { mutateRoundRetry } from "../roundRecord.js";
import { readRoundSignatureLedger } from "./resolution.js";

type RoundBriefWithVersion = RoundBrief & { version?: number };

export async function reflectRoundSignToFly(roundId: string): Promise<void> {
  await mutateRoundRetry(
    roundId,
    async (round) => {
      if (round.status !== "BriefComplete") return false;

      const brief = await readBriefOrNull(roundId);
      if (!brief) return false;

      // List INSIDE the lease so an older reflect job cannot commit a stale
      // signature snapshot after a newer reflect already materialized the round
      // (cross-instance last-writer-wins would otherwise regress signToFly
      // true -> false). The round lease serialises the snapshot with the write.
      const ledger = await readRoundSignatureLedger(roundId);
      return ledger.resolveAgainst(brief).applyTo(round);
    },
    { commit: (changed) => changed },
  );
}

async function readBriefOrNull(roundId: string): Promise<RoundBriefWithVersion | null> {
  const path = `round-briefs/${roundId}.json`;
  try {
    return await readJson(getPrivateBlobClient(path), BriefSchema, path);
  } catch (err: unknown) {
    if (isMissingBlob(err)) return null;
    throw err;
  }
}

function isMissingBlob(err: unknown): boolean {
  return typeof err === "object" && err !== null && "statusCode" in err && err.statusCode === 404;
}

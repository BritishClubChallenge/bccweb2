// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { readBriefOrNull } from "../roundBrief.js";
import { mutateRoundRetry } from "../roundRecord.js";
import { readRoundSignatureLedger } from "./resolution.js";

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

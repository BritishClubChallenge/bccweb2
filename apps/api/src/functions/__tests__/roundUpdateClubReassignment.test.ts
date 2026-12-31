// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * `updateRound` may reassign the organising club only while the round is
 * `Proposed` (issue #300, fix 2).
 *
 * The organising club decides who may manage the round (`roundAuth.ts`), so
 * letting an Admin re-point a `Confirmed` round at another club is the
 * single-step way a stale-scoped coordinator could end up managing a round
 * their club no longer owns. `updateRound`'s `gate` rejects an ACTUAL truthy
 * `organisingClubId` change once the round has left `Proposed`; the same-id
 * no-op and every non-club edit stay allowed, and `Cancelled` /
 * frozen-status precedence keep their existing shapes.
 *
 * The round fixtures are produced by `buildRound` (no raw round writes); only
 * read-only assertions touch the blobs directly.
 */
import type { HttpResponseInit } from "@azure/functions";
import type { Round, User } from "@bccweb/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, makeAuthRequest } from "../../__tests__/helpers/api.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import {
  makeClub,
  makeSite,
  makeUser,
  readPrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";

// Same precedent as roundTransitionEfficiency.test.ts: mock the module, keep
// the real implementation (so the public rounds.json is genuinely
// republished), assert on the call.
vi.mock("../../lib/recompute.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/recompute.js")>();
  return { ...actual, updateRoundsIndex: vi.fn(actual.updateRoundsIndex) };
});

import { updateRoundsIndex } from "../../lib/recompute.js";
import "../roundsMutate.js";

const republish = vi.mocked(updateRoundsIndex);

// ─── Exact response bodies (toEqual; requestId is undefined under test ctx) ──

const FORBIDDEN = { error: "Forbidden", code: "FORBIDDEN" };
const CLUB_NOT_FOUND = {
  error: "Bad Request",
  code: "CLUB_NOT_FOUND",
  detail: "Organising club not found",
};
const POST_PROPOSED_CLUB_CONFLICT = {
  error: "Conflict",
  code: "CONFLICT",
  detail:
    "Cannot change the organising club once the round is confirmed — cancel and recreate the round",
};
const frozenDetail = (reason: string): string =>
  `Cannot change the round's date, site, organising club or capacity while ${reason}`;

// ─── Local helpers ────────────────────────────────────────────────────────────

function bytes(path: string): Promise<Buffer> {
  return getPrivateContainer().getBlobClient(path).downloadToBuffer();
}

async function readStoredRound(id: string): Promise<Round> {
  const round = await readPrivateJson<Round>(`rounds/${id}.json`);
  if (!round) throw new Error(`Round ${id} missing`);
  return round;
}

function updateRound(
  user: Pick<User, "id" | "email">,
  roundId: string,
  body: Record<string, unknown>,
): Promise<HttpResponseInit> {
  republish.mockClear();
  return invoke(
    "updateRound",
    makeAuthRequest(user.id, user.email, {
      method: "PUT",
      params: { id: roundId },
      body,
    }),
  );
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe("updateRound — organising-club reassignment gate (issue #300)", () => {
  beforeEach(() => resetAllBuckets());

  it("Proposed: Admin reassigns the club → 200 and the persisted organiser changes", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({ state: "Proposed", organisingClub: clubA });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { organisingClubId: clubB.id });

    expect(res.status).toBe(200);
    const after = await readStoredRound(round.id);
    expect(after.organisingClub).toEqual({ id: clubB.id, name: clubB.name });
    expect((res.jsonBody as Round).organisingClub).toEqual({
      id: clubB.id,
      name: clubB.name,
    });
    expect(republish).toHaveBeenCalledTimes(1);
  });

  it("Proposed: Admin reassigns to a missing club → 400 CLUB_NOT_FOUND, bytes unchanged", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Proposed", organisingClub: clubA });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, {
      organisingClubId: "00000000-0000-4000-8000-000000000000",
    });

    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual(CLUB_NOT_FOUND);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
    expect(republish).not.toHaveBeenCalled();
  });

  it("Confirmed: Admin reassigns the club → 409 CONFLICT, exact detail, bytes unchanged, no republish", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { organisingClubId: clubB.id });

    // Soft so a pre-fix run reports the 200 AND the byte delta together.
    expect.soft(res.status).toBe(409);
    expect.soft(res.jsonBody).toEqual(POST_PROPOSED_CLUB_CONFLICT);
    expect.soft(await bytes(`rounds/${round.id}.json`)).toEqual(before);
    expect.soft((await readStoredRound(round.id)).organisingClub).toEqual({
      id: clubA.id,
      name: clubA.name,
    });
    expect.soft(republish).not.toHaveBeenCalled();
  });

  it("Confirmed: Admin reassigns to a missing club → 409 CONFLICT, not 400 CLUB_NOT_FOUND (accepted change)", async () => {
    // The gate runs before the club read, so an unresolvable target is now the
    // post-Proposed CONFLICT rather than CLUB_NOT_FOUND (behaviour B7).
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, {
      organisingClubId: "00000000-0000-4000-8000-000000000000",
    });

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual(POST_PROPOSED_CLUB_CONFLICT);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
  });

  it("Confirmed: Admin sends the SAME organisingClubId → 200 (not an actual change)", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { organisingClubId: clubA.id });

    expect(res.status).toBe(200);
    const after = await readStoredRound(round.id);
    expect(after.organisingClub).toEqual({ id: clubA.id, name: clubA.name });
    expect(republish).toHaveBeenCalledTimes(1);
  });

  it("Confirmed: Admin non-club edits (maxTeams, minimumScore, siteId) → 200", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const site = await makeSite({
      name: "Other Hill",
      clubId: clubA.id,
      parkingW3W: "bravo.alpha.bravo",
      briefingW3W: "bravo.bravo.bravo",
      takeOffW3W: "bravo.charlie.bravo",
    });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, {
      maxTeams: 4,
      minimumScore: 25,
      siteId: site.id,
    });

    expect(res.status).toBe(200);
    const after = await readStoredRound(round.id);
    expect(after.maxTeams).toBe(4);
    expect(after.minimumScore).toBe(25);
    expect(after.site.id).toBe(site.id);
    expect(after.organisingClub).toEqual({ id: clubA.id, name: clubA.name });
  });

  it("Confirmed: Admin date change → 200", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { date: "2025-07-20" });

    expect(res.status).toBe(200);
    expect((await readStoredRound(round.id)).date).toBe("2025-07-20");
  });

  it("Confirmed: Coord of the owning club sending the same id → 200", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA.id });

    const res = await updateRound(user, round.id, { organisingClubId: clubA.id });

    expect(res.status).toBe(200);
    expect((await readStoredRound(round.id)).organisingClub).toEqual({
      id: clubA.id,
      name: clubA.name,
    });
  });

  it("Confirmed: Coord of the owning club naming another club → bare 403 FORBIDDEN from scope", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({ state: "Confirmed", organisingClub: clubA });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA.id });

    const res = await updateRound(user, round.id, { organisingClubId: clubB.id });

    expect(res.status).toBe(403);
    expect(res.jsonBody).toEqual(FORBIDDEN);
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
    expect(republish).not.toHaveBeenCalled();
  });

  it("BriefComplete: club change hits the existing frozen gate, not the new detail", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({
      state: "BriefComplete",
      organisingClub: clubA,
    });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { organisingClubId: clubB.id });

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "CONFLICT",
      detail: frozenDetail("the brief is complete (reopen the brief first)"),
    });
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
  });

  it("Cancelled: club change still hits ROUND_CANCELLED first", async () => {
    const clubA = await makeClub({ name: "Club A" });
    const clubB = await makeClub({ name: "Club B" });
    const { round } = await buildRound({ state: "Cancelled", organisingClub: clubA });
    const before = await bytes(`rounds/${round.id}.json`);
    const { user } = await makeUser({ roles: ["Admin"] });

    const res = await updateRound(user, round.id, { organisingClubId: clubB.id });

    expect(res.status).toBe(409);
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "ROUND_CANCELLED",
      detail: "Round is cancelled — uncancel before editing",
    });
    expect(await bytes(`rounds/${round.id}.json`)).toEqual(before);
  });
});

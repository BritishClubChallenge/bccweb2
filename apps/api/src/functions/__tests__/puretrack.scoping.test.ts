// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseInit } from "@azure/functions";
import type { Round } from "@bccweb/types";
import { makeAuthRequest, invoke } from "../../__tests__/helpers/api.js";
import { writeEvidence } from "../../__tests__/helpers/evidence.js";
import { makeClub, makeUser, readPrivateJson, writePrivateJson } from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { resetAllBuckets } from "../../lib/rateLimit.js";

function randomIp(): string {
  return `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;
}

vi.mock("../../lib/queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/queue.js")>()),
  enqueuePureTrackGroupJob: vi.fn(),
}));

import { enqueuePureTrackGroupJob } from "../../lib/queue.js";
import "../puretrack.js";

async function captureEvidence(name: string, res: HttpResponseInit) {
  await writeEvidence(name, JSON.stringify({ status: res.status, jsonBody: res.jsonBody }, null, 2));
}

async function makeIdleLockedRound(organisingClubId: string): Promise<string> {
  const club = await makeClub({ id: organisingClubId, name: "Test Club" });
  vi.mocked(enqueuePureTrackGroupJob).mockRejectedValueOnce(new Error("idle fixture"));
  const built = await buildRound({ state: "Locked", organisingClub: club });
  vi.mocked(enqueuePureTrackGroupJob).mockClear();
  return built.id;
}

describe("POST /api/rounds/{id}/puretrack/create-groups scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(enqueuePureTrackGroupJob).mockResolvedValue(undefined);
  });

  it("Admin allowed cross-club", async () => {
    const roundId = await makeIdleLockedRound(randomUUID());
    const { user } = await makeUser({ roles: ["Admin"] });
    const req = makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } });

    const res = await invoke("createPureTrackGroups", req);

    expect(res.status).toBe(202);
    expect(res.jsonBody).toEqual({ status: "pending" });
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledWith({
      roundId,
      attemptId: expect.any(String),
    });
    expect((await readPrivateJson<Round>(`rounds/${roundId}.json`))?.pureTrack).toMatchObject({
      status: "pending",
      requestedBy: user.id,
    });
  });

  it("RoundsCoord allowed own club", async () => {
    const clubId = randomUUID();
    const roundId = await makeIdleLockedRound(clubId);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId });
    const req = makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } });

    const res = await invoke("createPureTrackGroups", req);

    expect(res.status).toBe(202);
    expect(res.jsonBody).toEqual({ status: "pending" });
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledWith({
      roundId,
      attemptId: expect.any(String),
    });
    await captureEvidence("task-1-own-club-202.txt", res);
  });

  it("returns CONFLICT for a Proposed round", async () => {
    const clubId = randomUUID();
    const club = await makeClub({ id: clubId, name: "Test Club" });
    const roundId = (await buildRound({ state: "Proposed", organisingClub: club })).id;
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId });
    const req = makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } });

    const res = await invoke("createPureTrackGroups", req);

    expect(res.status).toBe(409);
    expect(res.jsonBody).toMatchObject({ code: "CONFLICT" });
    expect(enqueuePureTrackGroupJob).not.toHaveBeenCalled();
  });

  it("returns PURETRACK_IN_PROGRESS when a job is already pending", async () => {
    const clubId = randomUUID();
    const roundId = await makeIdleLockedRound(clubId);
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId });
    const req = makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } });
    await invoke("createPureTrackGroups", req);

    const res = await invoke("createPureTrackGroups", req);

    expect(res.status).toBe(409);
    expect(res.jsonBody).toMatchObject({ code: "PURETRACK_IN_PROGRESS" });
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledTimes(1);
  });

  it("supersedes and enqueues a stale pending attempt with a fresh attempt id", async () => {
    // Given
    const clubId = randomUUID();
    const staleAttemptId = randomUUID();
    const roundId = await makeIdleLockedRound(clubId);
    const round = await readPrivateJson<Round>(`rounds/${roundId}.json`);
    if (round === null) throw new Error("Seeded round disappeared");
    // raw round fixture: stale pending PureTrack attempt older than the supersede window
    await writePrivateJson(`rounds/${roundId}.json`, {
      ...round,
      pureTrack: {
        status: "pending",
        attemptId: staleAttemptId,
        ownerToken: randomUUID(),
        updatedAt: new Date(Date.now() - 12 * 60 * 1000 - 1).toISOString(),
      },
    });
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId });

    // When
    const res = await invoke(
      "createPureTrackGroups",
      makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } }),
    );

    // Then
    expect(res.status).toBe(202);
    const updated = await readPrivateJson<Round>(`rounds/${roundId}.json`);
    expect(updated?.pureTrack?.attemptId).not.toBe(staleAttemptId);
    expect(updated?.pureTrack).not.toHaveProperty("ownerToken");
    expect(enqueuePureTrackGroupJob).toHaveBeenCalledWith({
      roundId,
      attemptId: updated?.pureTrack?.attemptId,
    });
  });

  it("RoundsCoord blocked cross-club 403", async () => {
    const roundId = await makeIdleLockedRound(randomUUID());
    const { user } = await makeUser({ roles: ["RoundsCoord"], clubId: randomUUID() });
    const req = makeAuthRequest(user.id, user.email, { method: "POST", params: { id: roundId } });

    const res = await invoke("createPureTrackGroups", req);

    expect(res.status).toBe(403);
    await captureEvidence("task-1-cross-club-403.txt", res);
  });

  it("scope (403) beats rate-limit (429): forbidden cross-club coord, drained heavy bucket", async () => {
    resetAllBuckets();

    const clubA = randomUUID();
    const { user: coordA } = await makeUser({ roles: ["RoundsCoord"], clubId: clubA });

    // Drain coordA's heavy bucket (capacity=5) with 5 own-club POSTs that pass
    // the scope check and consume one token each.
    for (let i = 0; i < 5; i += 1) {
      const ownRoundId = await makeIdleLockedRound(clubA);
      const drainReq = makeAuthRequest(coordA.id, coordA.email, {
        method: "POST",
        params: { id: ownRoundId },
        headers: { "x-forwarded-for": randomIp() },
      });
      const drainRes = await invoke("createPureTrackGroups", drainReq);
      expect(drainRes.status).toBe(202);
    }

    // A round organised by a different club — coordA must not touch it.
    const crossRoundId = await makeIdleLockedRound(randomUUID());

    const req = makeAuthRequest(coordA.id, coordA.email, {
      method: "POST",
      params: { id: crossRoundId },
      headers: { "x-forwarded-for": randomIp() },
    });

    const res = await invoke("createPureTrackGroups", req);

    // 403 (forbiddenResponse) MUST beat 429, and a forbidden caller gets no
    // Retry-After header because no bucket capacity was consumed.
    expect(res.status).toBe(403);
    expect(res.jsonBody).toMatchObject({ error: "Forbidden" });
    const headers = (res.headers ?? {}) as Record<string, string>;
    expect(headers["Retry-After"]).toBeUndefined();
    await captureEvidence("task-6-puretrack-403.txt", res);
  });
});

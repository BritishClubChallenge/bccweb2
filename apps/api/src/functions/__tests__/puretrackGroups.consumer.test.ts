// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import type { PureTrackGroup, Round, RoundBrief } from "@bccweb/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queueMock = vi.hoisted(() => ({ enqueue: vi.fn(), reflect: vi.fn() }));
const rescoreMock = vi.hoisted(() => ({ enqueue: vi.fn() }));
const telemetryMock = vi.hoisted(() => {
  const trackEvent = vi.fn();
  return { trackEvent, client: { trackEvent } };
});
vi.mock("../../lib/queue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/queue.js")>();
  return {
    ...actual,
    enqueuePureTrackGroupJob: queueMock.enqueue,
    enqueueSignToFlyReflect: queueMock.reflect,
  };
});
vi.mock("../../lib/rescoreJob.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/rescoreJob.js")>();
  return { ...actual, enqueueRescore: rescoreMock.enqueue };
});
vi.mock("../../lib/telemetry.js", () => ({
  getTelemetryClient: () => telemetryMock.client,
  setup: vi.fn(),
  resetForTests: vi.fn(),
}));

import { invokeQueue } from "../../__tests__/helpers/api.js";
import {
  privateBlobExists,
  makeClub,
  makePilot,
  readPrivateJson,
  writePrivateJson,
} from "../../__tests__/helpers/seed.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { getRegisteredQueueHandler } from "../../__tests__/helpers/setup.js";
import { getPrivateContainer } from "../../__tests__/helpers/azurite.js";
import {
  acquirePureTrackMutationGuard,
  releasePureTrackGuard,
} from "../../lib/puretrackGuard.js";
import * as blob from "../../lib/blob.js";
import * as blobJson from "../../lib/blobJson.js";
import * as puretrackStatus from "../../lib/puretrackStatus.js";
import "../puretrackGroups.js";

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal("fetch", fetchMock);

type SeededJob = { readonly roundId: string; readonly attemptId: string };

async function seedJob(requestedBy?: string): Promise<SeededJob> {
  const club = await makeClub({ name: "North Club" });
  const pilot = await makePilot({ firstName: "Pure", lastName: "Track", clubId: club.id });
  await writePrivateJson(`pilots/${pilot.id}.json`, { ...pilot, pureTrackId: 123 });
  const built = await buildRound({
    state: "Locked",
    date: "2026-06-09",
    seasonYear: 2026,
    organisingClub: club,
    siteName: "Milk Hill",
    teams: [{ club, teamName: "Alpha", slots: [{ pilot }] }],
  });
  const roundId = built.id;
  const team = built.round.teams[0];
  const attemptId = built.round.pureTrack?.attemptId ?? randomUUID();
  if (!team) throw new Error("seedJob: built round has no team");
  const round = await readPrivateJson<Round>(`rounds/${roundId}.json`);
  if (!round) throw new Error(`seedJob: round ${roundId} missing`);
  round.pureTrack = {
    status: "pending",
    attemptId,
    updatedAt: new Date().toISOString(),
    ...(requestedBy === undefined ? {} : { requestedBy }),
  };
  round.pureTrackGroupId = 10;
  round.pureTrackGroupName = "Old round";
  round.pureTrackGroupSlug = "old-round";
  round.teams[0].pureTrackGroupId = 11;
  round.teams[0].pureTrackGroupSlug = "old-team";
  round.scoring = {
    taskMaxPoints: 1000,
    clubsAttendingCount: 1,
    clubsAttendingFactor: 0.5,
    minDistanceFlightCount: 0,
    minDistanceFactor: 0,
    maxPointsForRound: 0,
    maxPilotScoreInRound: 0,
    maxTeamScore: 0,
    maxPilotScoresCountedPerTeam: 4,
    leagueRoundScoresCounted: 6,
    pilotFactors: { "Club Pilot": 1, Pilot: 1, "Advanced Pilot": 1 },
    wingFactors: {
      "EN A": 1,
      "EN B": 1,
      "EN C": 1,
      "EN C 2-liner": 1,
      "EN D": 1,
      "EN D 2-liner": 1,
    },
    teams: [],
    scoredAt: "2026-07-13T00:00:00.000Z",
  };
  // raw round fixture: pending PureTrack attempt, echoes and scoring snapshot
  await writePrivateJson(`rounds/${roundId}.json`, round);
  const brief: RoundBrief = {
    roundId,
    generatedAt: new Date().toISOString(),
    date: round.date,
    siteName: round.site.name,
    teams: [{
      teamName: "Alpha",
      clubName: "North Club",
      pilots: [],
      pureTrackGroupId: 11,
      pureTrackGroupSlug: "old-team",
    }],
    pureTrackGroupName: "Old round",
    pureTrackGroupSlug: "old-round",
  };
  await writePrivateJson(`round-briefs/${roundId}.json`, brief);
  await writePrivateJson("puretrack-groups/old-round.json", {
    id: "old-round",
    name: "Old round",
    slug: "old-round",
    pilotIds: [pilot.id],
    roundId,
    createdAt: new Date().toISOString(),
    externalId: "10",
  });
  await writePrivateJson("puretrack-groups/old-team.json", {
    id: "old-team",
    name: "Old team",
    slug: "old-team",
    pilotIds: [pilot.id],
    roundId,
    teamId: team.id,
    createdAt: new Date().toISOString(),
    externalId: "11",
  });
  await writePrivateJson(`signatures/${roundId}/proof.json`, { signed: true });
  queueMock.enqueue.mockClear();
  queueMock.reflect.mockClear();
  telemetryMock.trackEvent.mockClear();
  return { roundId, attemptId };
}

async function readCreatedGroups(roundId: string): Promise<readonly PureTrackGroup[]> {
  const groups: PureTrackGroup[] = [];
  for await (const item of getPrivateContainer().listBlobsFlat({ prefix: "puretrack-groups/" })) {
    const group = await readPrivateJson<PureTrackGroup>(item.name);
    if (group?.roundId === roundId) groups.push(group);
  }
  return groups;
}

function mockSuccessfulUpstream(onImport?: () => Promise<void>): void {
  fetchMock.mockImplementation(async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    if (url.endsWith("/api/login")) {
      return new Response(JSON.stringify({ access_token: "token" }), { status: 200 });
    }
    if (url.endsWith("/login")) {
      return new Response('<meta name="csrf-token" content="csrf">', { status: 200 });
    }
    if (url.endsWith("/api/groups?mine=1")) {
      return new Response(JSON.stringify({ data: [
        { id: 10, name: "Old round", slug: "old-round" },
        { id: 11, name: "Old team", slug: "old-team" },
      ] }), { status: 200 });
    }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/api/groups")) {
      if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
      const name = JSON.parse(init.body).name as string;
      const id = name.includes("Alpha") ? 21 : 20;
      return new Response(JSON.stringify({ id, name, slug: `group-${id}` }), { status: 200 });
    }
    if (url.endsWith("/import-ids")) {
      await onImport?.();
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected PureTrack request: ${init?.method ?? "GET"} ${url}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env["PURETRACK_ENABLED"] = "true";
  process.env["PURETRACK_API_KEY"] = "key";
  process.env["PURETRACK_EMAIL"] = "test@example.com";
  process.env["PURETRACK_PASSWORD"] = "secret";
});

afterEach(() => {
  delete process.env["PURETRACK_ENABLED"];
  delete process.env["PURETRACK_API_KEY"];
  delete process.env["PURETRACK_EMAIL"];
  delete process.env["PURETRACK_PASSWORD"];
});

describe("pureTrackGroups queue consumer", () => {
  it("deletes recorded groups before replacement and commits the matching attempt ready", async () => {
    const requestedBy = randomUUID();
    const job = await seedJob(requestedBy);
    mockSuccessfulUpstream();

    await invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    const methods = fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET");
    expect(methods.indexOf("DELETE")).toBeLessThan(methods.indexOf("POST", 2));
    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(round?.pureTrack).toMatchObject({ status: "ready", attemptId: job.attemptId });
    expect(round?.pureTrackGroupId).toBe(20);
    expect(round?.teams[0]?.pureTrackGroupId).toBe(21);
    expect(round?.teams[0]?.pilots[0]?.signToFly).toBe(true);
    expect(round?.scoring?.scoredAt).toBe("2026-07-13T00:00:00.000Z");
    expect(await readPrivateJson(`signatures/${job.roundId}/proof.json`)).toEqual({ signed: true });
    expect(queueMock.reflect).not.toHaveBeenCalled();
    expect(rescoreMock.enqueue).not.toHaveBeenCalled();
    expect(await privateBlobExists("puretrack-groups/old-round.json")).toBe(false);
    expect(await privateBlobExists("puretrack-groups/old-team.json")).toBe(false);
    const createdGroups = await readCreatedGroups(job.roundId);
    expect(createdGroups).toHaveLength(2);
    expect(createdGroups.every((group) => group.createdBy === requestedBy)).toBe(true);
    expect(getRegisteredQueueHandler("pureTrackGroups").queueName).toBe("round-puretrack-group");
  });

  it("skips a malformed group record while replacing valid records", async () => {
    // Given
    const job = await seedJob();
    const malformedPath = "puretrack-groups/000-malformed.json";
    await getPrivateContainer().getBlockBlobClient(malformedPath).uploadData(Buffer.from("{bad"));
    mockSuccessfulUpstream();

    // When
    try {
      await invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });
    } finally {
      await getPrivateContainer().getBlobClient(malformedPath).deleteIfExists();
    }

    // Then
    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(round?.pureTrack).toMatchObject({ status: "ready", attemptId: job.attemptId });
    expect(round?.pureTrackGroupId).toBe(20);
    expect(await privateBlobExists("puretrack-groups/old-round.json")).toBe(false);
    expect(await privateBlobExists("puretrack-groups/old-team.json")).toBe(false);
    expect(telemetryMock.trackEvent).toHaveBeenCalledWith({
      name: "puretrack.malformedGroupRecord",
      properties: { path: malformedPath },
    });
  });

  it("propagates a non-404 group-record download error", async () => {
    // Given
    const job = await seedJob();
    const storageError = Object.assign(new Error("injected storage failure"), { statusCode: 500 });
    const originalGetContainerClient = blob.getContainerClient;
    const downloadSpy = vi
      .spyOn(blob, "getContainerClient")
      .mockImplementation((kind) => {
        const container = originalGetContainerClient(kind);
        if (kind !== "private") return container;
        const wrapped = Object.create(container) as typeof container;
        Reflect.set(wrapped, "getBlockBlobClient", (path: string) => {
          const client = container.getBlockBlobClient(path);
          const wrappedClient = Object.create(client) as typeof client;
          Reflect.set(wrappedClient, "downloadToBuffer", () =>
            Promise.reject(storageError),
          );
          return wrappedClient;
        });
        return wrapped;
      });
    mockSuccessfulUpstream();

    // When
    const operation = invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    // Then
    try {
      await expect(operation).rejects.toBe(storageError);
    } finally {
      downloadSpy.mockRestore();
    }
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("pending");
  });

  it("preserves default group attribution for a system-created attempt", async () => {
    // Given
    const job = await seedJob();
    mockSuccessfulUpstream();

    // When
    await invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    // Then
    const createdGroups = await readCreatedGroups(job.roundId);
    expect(createdGroups).toHaveLength(2);
    expect(createdGroups.every((group) => group.createdBy === undefined)).toBe(true);
  });

  it("ignores a stale attempt without outbound work", async () => {
    const job = await seedJob();

    await invokeQueue("pureTrackGroups", { ...job, attemptId: randomUUID() });

    expect(fetchMock).not.toHaveBeenCalled();
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("pending");
  });

  it("marks a disabled matching attempt ready without touching echoes or PureTrack", async () => {
    const job = await seedJob();
    process.env["PURETRACK_ENABLED"] = "false";

    await invokeQueue("pureTrackGroups", job);

    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(round?.pureTrack?.status).toBe("ready");
    expect(round?.pureTrackGroupId).toBe(10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-drives an owned processing attempt after redelivery", async () => {
    // Given
    const job = await seedJob();
    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    if (round === null) throw new Error("Seeded round disappeared");
    // raw round fixture: PureTrack attempt/echo content override
    await writePrivateJson(`rounds/${job.roundId}.json`, {
      ...round,
      pureTrack: { ...round.pureTrack, status: "processing" },
    });
    mockSuccessfulUpstream();

    // When
    await invokeQueue("pureTrackGroups", job, { dequeueCount: 2 });

    // Then
    const updated = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(updated?.pureTrack).toMatchObject({ status: "ready", attemptId: job.attemptId });
    expect(updated?.pureTrackGroupId).toBe(20);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("reclaims an owned processing attempt when PureTrack is disabled", async () => {
    // Given
    const job = await seedJob();
    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    if (round === null) throw new Error("Seeded round disappeared");
    // raw round fixture: PureTrack attempt/echo content override
    await writePrivateJson(`rounds/${job.roundId}.json`, {
      ...round,
      pureTrack: { ...round.pureTrack, status: "processing" },
    });
    process.env["PURETRACK_ENABLED"] = "false";

    // When
    await invokeQueue("pureTrackGroups", job, { dequeueCount: 2 });

    // Then
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("ready");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deletes only invocation-owned groups when the attempt is superseded before commit", async () => {
    const job = await seedJob();
    let importCount = 0;
    mockSuccessfulUpstream(async () => {
      importCount += 1;
      if (importCount !== 2) return;
      const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
      if (round === null) throw new Error("Seeded round disappeared");
      // raw round fixture: PureTrack attempt/echo content override
      await writePrivateJson(`rounds/${job.roundId}.json`, {
        ...round,
        pureTrack: { status: "pending", attemptId: "replacement", updatedAt: new Date().toISOString() },
      });
    });

    await invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    const cleanupUrls = fetchMock.mock.calls
      .filter(([, init]) => init?.method === "DELETE")
      .map(([input]) => input instanceof Request ? input.url : String(input));
    expect(cleanupUrls.slice(-2)).toEqual([
      "https://puretrack.io/api/groups/20",
      "https://puretrack.io/api/groups/21",
    ]);
    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(round?.pureTrack).toMatchObject({ status: "pending", attemptId: "replacement" });
    expect(round?.pureTrackGroupId).not.toBe(20);
  });

  it("deletes invocation-owned groups when the ready commit throws", async () => {
    // Given
    const job = await seedJob();
    mockSuccessfulUpstream();
    vi.spyOn(puretrackStatus, "commitPureTrackReady").mockRejectedValueOnce(
      new Error("injected ready commit failure"),
    );

    // When
    const operation = invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    // Then
    await expect(operation).rejects.toThrow("injected ready commit failure");
    const cleanupUrls = fetchMock.mock.calls
      .filter(([, init]) => init?.method === "DELETE")
      .map(([input]) => input instanceof Request ? input.url : String(input));
    expect(cleanupUrls).toEqual(expect.arrayContaining([
      "https://puretrack.io/api/groups/20",
      "https://puretrack.io/api/groups/21",
    ]));
  });

  it("retries cleanup for a created id after its record write and immediate delete fail", async () => {
    // Given
    const job = await seedJob();
    const originalWrite = blob.writePrivateBlob;
    vi.spyOn(blob, "writePrivateBlob").mockImplementation((path, data, leaseId, options) => (
      path.startsWith("puretrack-groups/")
        ? Promise.reject(new Error("injected record write failure"))
        : originalWrite(path, data, leaseId, options)
    ));
    let newGroupDeleteCount = 0;
    mockSuccessfulUpstream();
    const baseImplementation = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/groups/20") && init?.method === "DELETE") {
        newGroupDeleteCount += 1;
        return newGroupDeleteCount === 1
          ? new Response("delete failed", { status: 500 })
          : new Response(null, { status: 204 });
      }
      if (baseImplementation === undefined) throw new Error("missing PureTrack mock");
      return baseImplementation(input, init);
    });

    // When
    const operation = invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    // Then
    await expect(operation).rejects.toThrow("PureTrack group orchestration failed");
    expect(newGroupDeleteCount).toBe(2);
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("pending");
  });

  it("returns a timed-out outbound request to pending for retry", async () => {
    // Given
    const job = await seedJob();
    fetchMock.mockRejectedValueOnce(
      new DOMException("PureTrack request timed out", "TimeoutError"),
    );

    // When
    const operation = invokeQueue("pureTrackGroups", job, { dequeueCount: 1 });

    // Then
    await expect(operation).rejects.toMatchObject({ name: "TimeoutError" });
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("pending");
  });

  it("fails a matching pending attempt when the final dequeue read fails before claim", async () => {
    // Given
    const job = await seedJob();
    const originalReadJson = blobJson.readJson;
    let roundReadCount = 0;
    const readSpy = vi.spyOn(blobJson, "readJson").mockImplementation((client, schema, path) => {
      if (path === `rounds/${job.roundId}.json` && ++roundReadCount === 2) {
        return Promise.reject(new Error("injected pre-claim round read failure"));
      }
      return originalReadJson(client, schema, path);
    });

    // When
    try {
      await invokeQueue("pureTrackGroups", job, { dequeueCount: 5 });
    } finally {
      readSpy.mockRestore();
    }

    // Then
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack).toMatchObject({
      status: "failed",
      attemptId: job.attemptId,
    });
  });

  it("rethrows a pre-claim read failure before the final dequeue for host retry", async () => {
    // Given
    const job = await seedJob();
    const originalReadJson = blobJson.readJson;
    let roundReadCount = 0;
    const readSpy = vi.spyOn(blobJson, "readJson").mockImplementation((client, schema, path) => {
      if (path === `rounds/${job.roundId}.json` && ++roundReadCount === 2) {
        return Promise.reject(new Error("injected retryable pre-claim round read failure"));
      }
      return originalReadJson(client, schema, path);
    });

    // When
    const operation = invokeQueue("pureTrackGroups", job, { dequeueCount: 4 });

    // Then
    try {
      await expect(operation).rejects.toThrow("injected retryable pre-claim round read failure");
    } finally {
      readSpy.mockRestore();
    }
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack).toMatchObject({
      status: "pending",
      attemptId: job.attemptId,
    });
  });

  it("does not fail a superseded attempt when the final dequeue read fails before claim", async () => {
    // Given
    const job = await seedJob();
    const replacementAttemptId = randomUUID();
    const originalRound = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    if (originalRound === null) throw new Error("Seeded round disappeared");
    const originalReadJson = blobJson.readJson;
    let roundReadCount = 0;
    const readSpy = vi.spyOn(blobJson, "readJson").mockImplementation(async (client, schema, path) => {
      if (path === `rounds/${job.roundId}.json` && ++roundReadCount === 2) {
        // raw round fixture: PureTrack attempt/echo content override
        await writePrivateJson(path, {
          ...originalRound,
          pureTrack: {
            status: "pending",
            attemptId: replacementAttemptId,
            updatedAt: new Date().toISOString(),
          },
        });
        throw new Error("injected superseded pre-claim round read failure");
      }
      return originalReadJson(client, schema, path);
    });

    // When
    try {
      await invokeQueue("pureTrackGroups", job, { dequeueCount: 5 });
    } finally {
      readSpy.mockRestore();
    }

    // Then
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack).toMatchObject({
      status: "pending",
      attemptId: replacementAttemptId,
    });
  });

  it("throws on live guard contention before the final dequeue", async () => {
    const job = await seedJob();
    const owner = await acquirePureTrackMutationGuard("global", "other-attempt");
    if (owner === null) throw new Error("test guard unexpectedly contended");

    await expect(invokeQueue("pureTrackGroups", job, { dequeueCount: 4 })).rejects.toThrow(/guard/i);

    await releasePureTrackGuard(owner);
    expect(queueMock.enqueue).not.toHaveBeenCalled();
  });

  it("delays a fresh copy instead of failing on final-dequeue guard contention", async () => {
    const job = await seedJob();
    const owner = await acquirePureTrackMutationGuard("global", "other-attempt");
    if (owner === null) throw new Error("test guard unexpectedly contended");

    await invokeQueue("pureTrackGroups", job, { dequeueCount: 5 });

    await releasePureTrackGuard(owner);
    expect(queueMock.enqueue).toHaveBeenCalledWith(job, { visibilityTimeoutSeconds: 30 });
    expect((await readPrivateJson<Round>(`rounds/${job.roundId}.json`))?.pureTrack?.status).toBe("pending");
  });

  it("poison fails only the matching pending attempt", async () => {
    const job = await seedJob();

    await invokeQueue("pureTrackGroupsPoison", job);
    await invokeQueue("pureTrackGroupsPoison", { ...job, attemptId: randomUUID() });

    const round = await readPrivateJson<Round>(`rounds/${job.roundId}.json`);
    expect(round?.pureTrack).toMatchObject({ status: "failed", attemptId: job.attemptId, error: "poison" });
    expect(getRegisteredQueueHandler("pureTrackGroupsPoison").queueName).toBe("round-puretrack-group-poison");
  });

  it("rethrows a poison status-write failure for host retry", async () => {
    // Given
    const job = await seedJob();
    vi.spyOn(blobJson, "writePrivateJson").mockRejectedValueOnce(
      new Error("injected poison status write failure"),
    );

    // When / Then
    await expect(invokeQueue("pureTrackGroupsPoison", job)).rejects.toThrow(
      "injected poison status write failure",
    );
    expect(telemetryMock.trackEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "puretrack.poisonUnparseable" }),
    );
  });

  it("acknowledges malformed poison messages and emits unparseable telemetry", async () => {
    // Given / When
    const operation = invokeQueue("pureTrackGroupsPoison", "{bad");

    // Then
    await expect(operation).resolves.toBeUndefined();
    expect(telemetryMock.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "puretrack.poisonUnparseable" }),
    );
  });
});

// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { RoundSchema } from "@bccweb/schemas";
import type { Round } from "@bccweb/types";

const telemetryMock = vi.hoisted(() => {
  const trackEvent = vi.fn();
  return { trackEvent, client: { trackEvent } };
});

vi.mock("../../lib/telemetry.js", () => ({
  getTelemetryClient: () => telemetryMock.client,
  setup: vi.fn(),
  resetForTests: vi.fn(),
}));

import { invokeQueue } from "../../__tests__/helpers/api.js";
import { getPrivateBlobClient } from "../../lib/blob.js";
import { readJson } from "../../lib/blobJson.js";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";

import "../signaturesReflect.js";

async function seedReflectableRound(): Promise<{ readonly roundId: string }> {
  const built = await buildRound({
    state: "BriefComplete",
    teams: [
      {
        teamName: "Alpha",
        clubName: "Test Club",
        slots: [{ signed: true, reflect: false }],
      },
    ],
  });
  return { roundId: built.id };
}

async function readRound(roundId: string): Promise<Round> {
  return readJson(
    getPrivateBlobClient(`rounds/${roundId}.json`),
    RoundSchema,
    `rounds/${roundId}.json`,
  );
}

describe("signaturesReflect queue consumer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("persists sign-to-fly flags when a matching signature exists", async () => {
    // Given
    const { roundId } = await seedReflectableRound();

    // When
    await invokeQueue("signToFlyReflect", { roundId }, {});

    // Then
    const round = await readRound(roundId);
    expect(round.teams[0]?.pilots[0]?.signToFly).toBe(true);
  });

  it("rethrows reflect failures before the poison threshold", async () => {
    // Given
    const roundId = randomUUID();

    // When / Then
    await expect(
      invokeQueue("signToFlyReflect", { roundId }, { dequeueCount: 1 }),
    ).rejects.toBeTruthy();
  });

  it("swallows reflect failures at the poison threshold and emits telemetry", async () => {
    // Given
    const roundId = randomUUID();

    // When
    await invokeQueue("signToFlyReflect", { roundId }, { dequeueCount: 5 });

    // Then
    expect(telemetryMock.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "signToFly.reflectFailed",
        properties: expect.objectContaining({ roundId }),
      }),
    );
  });

  it("telemeters poison messages and never throws for unparseable poison bodies", async () => {
    // Given
    const roundId = randomUUID();

    // When / Then
    await expect(invokeQueue("signToFlyReflectPoison", { roundId })).resolves.toBeUndefined();
    await expect(invokeQueue("signToFlyReflectPoison", "{bad")).resolves.toBeUndefined();
    expect(telemetryMock.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "signToFly.reflectPoison",
        properties: expect.objectContaining({ roundId }),
      }),
    );
    expect(telemetryMock.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "signToFly.reflectPoison" }),
    );
  });
});

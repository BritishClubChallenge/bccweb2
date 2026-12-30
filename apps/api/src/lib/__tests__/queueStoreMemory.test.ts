// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, test } from "vitest";
import {
  getInMemoryQueueMessages,
  resetInMemoryQueueStore,
} from "../queueStoreMemory.js";
import { enqueueBriefPdf } from "../queue.js";
import { getRuntimeQueueClient } from "../storageClients.js";

describe("in-memory queue producer sink", () => {
  afterEach(() => {
    resetInMemoryQueueStore();
  });

  test("records producer sends through the runtime queue client and keeps the wire format", async () => {
    await getRuntimeQueueClient("round-brief-pdf").createIfNotExists();
    await enqueueBriefPdf({
      roundId: "r1",
      briefVersion: 2,
      pdfAttemptId: "a1",
    });

    const recorded = getInMemoryQueueMessages("round-brief-pdf");
    expect(recorded).toHaveLength(1);
    const decoded = JSON.parse(
      Buffer.from(recorded[0] ?? "", "base64").toString("utf8"),
    );
    expect(decoded).toEqual({
      roundId: "r1",
      briefVersion: 2,
      pdfAttemptId: "a1",
    });
  });

  test("sendMessage fails like Azure when the queue was never created", async () => {
    await expect(
      getRuntimeQueueClient("round-brief-pdf").sendMessage("e30="),
    ).rejects.toMatchObject({ statusCode: 404, code: "QueueNotFound" });
  });

  test("throws on consumer operations", async () => {
    const client = getRuntimeQueueClient("rescore-jobs");
    await expect(client.clearMessages()).rejects.toThrow(
      /producer sends only/,
    );
    await expect(client.receiveMessages()).rejects.toThrow(
      /producer sends only/,
    );
    await expect(client.peekMessages()).rejects.toThrow(/producer sends only/);
  });

  test("createIfNotExists succeeds as a no-op", async () => {
    const client = getRuntimeQueueClient("igc-validation");
    await expect(client.createIfNotExists()).resolves.toBeUndefined();
  });
});

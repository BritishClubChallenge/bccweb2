// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/* eslint-disable @typescript-eslint/require-await -- the in-memory queue sink mirrors the SDK's async method shapes over synchronous state. */
/**
 * Test-only in-memory queue producer sink.
 *
 * Selected by `storageClients.getRuntimeQueueClient` when the in-memory blob
 * adapter is active, so lifecycle tests that enqueue (brief PDF, sign-to-fly
 * reflect, PureTrack group, IGC validation) need no emulator. It records the
 * exact base64 message per queue and throws on every consumer operation so no
 * queue integration can silently run in memory mode.
 */

export interface MemoryQueueSendResult {
  readonly messageId: string;
  readonly popReceipt: string;
  readonly insertedOn: Date;
  readonly expiresOn: Date;
  readonly nextVisibleOn: Date;
  readonly requestId: string;
}

export interface MemoryQueueSink {
  readonly queueName: string;
  createIfNotExists(): Promise<void>;
  sendMessage(
    message: string,
    options?: { readonly visibilityTimeout?: number },
  ): Promise<MemoryQueueSendResult>;
  clearMessages(): Promise<never>;
  receiveMessages(): Promise<never>;
  peekMessages(): Promise<never>;
}

const sentMessages = new Map<string, string[]>();
const createdQueues = new Set<string>();
let messageSeq = 0;

export function getInMemoryQueueMessages(
  queueName: string,
): readonly string[] {
  return [...(sentMessages.get(queueName) ?? [])];
}

export function resetInMemoryQueueStore(): void {
  sentMessages.clear();
  createdQueues.clear();
  messageSeq = 0;
}

function consumerUnsupported(): never {
  throw new Error("in-memory queue sink supports producer sends only");
}

function queueNotFound(): Error {
  return Object.assign(new Error("The specified queue does not exist."), {
    name: "RestError",
    statusCode: 404,
    code: "QueueNotFound",
  });
}

export function createInMemoryQueueSink(queueName: string): MemoryQueueSink {
  return {
    queueName,
    async createIfNotExists() {
      createdQueues.add(queueName);
      if (!sentMessages.has(queueName)) sentMessages.set(queueName, []);
    },
    async sendMessage(message: string): Promise<MemoryQueueSendResult> {
      // Match Azure/Azurite: a producer send without an existing queue fails
      // (404 QueueNotFound) unless createIfNotExists ran first.
      if (!createdQueues.has(queueName)) throw queueNotFound();
      const list = sentMessages.get(queueName) ?? [];
      list.push(message);
      sentMessages.set(queueName, list);
      const now = new Date();
      return {
        messageId: `mem-message-${++messageSeq}`,
        popReceipt: "",
        insertedOn: now,
        expiresOn: now,
        nextVisibleOn: now,
        requestId: `mem-request-${messageSeq}`,
      };
    },
    async clearMessages(): Promise<never> {
      return consumerUnsupported();
    },
    async receiveMessages(): Promise<never> {
      return consumerUnsupported();
    },
    async peekMessages(): Promise<never> {
      return consumerUnsupported();
    },
  };
}

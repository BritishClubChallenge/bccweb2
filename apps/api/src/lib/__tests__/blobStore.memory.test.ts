// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { vi } from "vitest";
import {
  runBlobStoreContract,
  type ContractTelemetryEvent,
} from "./blobStore.contract.js";

const telemetry = vi.hoisted(() => {
  const events: ContractTelemetryEvent[] = [];
  const trackEvent = vi.fn((event: ContractTelemetryEvent) => {
    events.push(event);
  });
  return {
    events,
    trackEvent,
    clear: () => {
      events.length = 0;
      trackEvent.mockClear();
    },
  };
});

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => ({ trackEvent: telemetry.trackEvent })),
}));

runBlobStoreContract({ label: "memory", telemetry });

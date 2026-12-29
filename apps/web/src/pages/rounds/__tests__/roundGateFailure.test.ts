// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from "vitest";
import type { PilotSummary, RoundGateFailure } from "@bccweb/types";
import { ApiError } from "../../../lib/api.js";
import {
  ROUND_GATE_COPY,
  gatePilotLabel,
  gateSlotLine,
  parseRoundGateFailure,
} from "../roundGateFailure.js";

const SLOT = {
  teamId: "t1",
  teamName: "Alpha",
  placeInTeam: 1,
  pilotId: "p-jane",
};

const REAL_BODY = {
  error: "Conflict",
  code: "SIGNATURES_INCOMPLETE",
  detail: "1 filled slot not signed to fly",
  slots: [SLOT],
};

describe("parseRoundGateFailure", () => {
  it("accepts a real ApiError carrying a structured body", () => {
    const err = new ApiError(
      409,
      "SIGNATURES_INCOMPLETE",
      "Conflict",
      undefined,
      "1 filled slot not signed to fly",
      REAL_BODY
    );

    expect(parseRoundGateFailure(err)).toEqual({
      code: "SIGNATURES_INCOMPLETE",
      slots: [SLOT],
    });
  });

  it("accepts a plain object of the same shape", () => {
    expect(
      parseRoundGateFailure({
        status: 409,
        code: "PILOTS_NOT_ACCOUNTED_FOR",
        body: { slots: [{ ...SLOT, pilotId: null }] },
      })
    ).toEqual({
      code: "PILOTS_NOT_ACCOUNTED_FOR",
      slots: [{ ...SLOT, pilotId: null }],
    });
  });

  it("rejects anything that is not a structured gate 409", () => {
    const cases: unknown[] = [
      { status: 400, code: "SIGNATURES_INCOMPLETE", body: { slots: [SLOT] } },
      { status: 409, code: "CONFLICT", body: { slots: [SLOT] } },
      { status: 409, code: "SIGNATURES_INCOMPLETE" },
      { status: 409, code: "SIGNATURES_INCOMPLETE", body: { slots: "nope" } },
      { status: 409, code: "SIGNATURES_INCOMPLETE", body: { slots: [] } },
      {
        status: 409,
        code: "SIGNATURES_INCOMPLETE",
        body: { slots: [{ ...SLOT, placeInTeam: "1" }] },
      },
      null,
      "SIGNATURES_INCOMPLETE",
    ];

    for (const input of cases) {
      expect(parseRoundGateFailure(input)).toBeNull();
    }
  });

  it("copies exactly the four slot keys, dropping extras from the body", () => {
    const failure = parseRoundGateFailure({
      status: 409,
      code: "SIGNATURES_INCOMPLETE",
      body: { slots: [{ ...SLOT, extra: 1 }], detail: "x" },
    });
    expect(failure).toEqual({ code: "SIGNATURES_INCOMPLETE", slots: [SLOT] });
    expect(Object.keys(failure!.slots[0])).toEqual([
      "teamId",
      "teamName",
      "placeInTeam",
      "pilotId",
    ]);
  });
});

describe("gatePilotLabel", () => {
  const index: PilotSummary[] = [
    { id: "p-jane", name: "Jane Pilot", legacyId: null },
  ];

  it("renders a null occupant as Empty", () => {
    expect(gatePilotLabel({ ...SLOT, pilotId: null }, index)).toBe("Empty");
  });

  it("renders a known id as the pilot name", () => {
    expect(gatePilotLabel(SLOT, index)).toBe("Jane Pilot");
  });

  it("renders an unknown id as Unknown pilot", () => {
    expect(gatePilotLabel({ ...SLOT, pilotId: "missing" }, index)).toBe(
      "Unknown pilot"
    );
  });

  it("renders Unknown pilot when the index is not loaded", () => {
    expect(gatePilotLabel(SLOT, null)).toBe("Unknown pilot");
  });
});

describe("gateSlotLine", () => {
  it("formats Team #place — label with an em dash", () => {
    expect(
      gateSlotLine(SLOT, [{ id: "p-jane", name: "Jane Pilot", legacyId: null }])
    ).toBe("Alpha #1 — Jane Pilot");
  });
});

describe("ROUND_GATE_COPY", () => {
  it("is exhaustive over the two gate codes", () => {
    expect(Object.keys(ROUND_GATE_COPY).sort()).toEqual([
      "PILOTS_NOT_ACCOUNTED_FOR",
      "SIGNATURES_INCOMPLETE",
    ]);
  });

  it("names the failed rule and the list label", () => {
    const copy: Record<string, { summary: string; listLabel: string }> =
      ROUND_GATE_COPY;
    expect(copy.SIGNATURES_INCOMPLETE.summary).toContain(
      "every pilot must sign to fly"
    );
    expect(copy.SIGNATURES_INCOMPLETE.listLabel).toBe("Not yet signed:");
    expect(copy.PILOTS_NOT_ACCOUNTED_FOR.summary).toContain(
      "every pilot must be accounted for"
    );
    expect(copy.PILOTS_NOT_ACCOUNTED_FOR.listLabel).toBe("Not yet accounted for:");
  });
});

// Compile-time check that the exported union includes the structured failure.
const _typecheck: RoundGateFailure = {
  code: "SIGNATURES_INCOMPLETE",
  slots: [SLOT],
};
void _typecheck;

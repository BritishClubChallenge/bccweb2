// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from "vitest";
import {
  ROUND_GATE_CODES,
  isRoundGateCode,
  isRoundGateSlot,
} from "../roundGates.js";

describe("ROUND_GATE_CODES", () => {
  it("maps names to the on-the-wire code strings", () => {
    expect(ROUND_GATE_CODES).toEqual({
      signaturesIncomplete: "SIGNATURES_INCOMPLETE",
      pilotsNotAccountedFor: "PILOTS_NOT_ACCOUNTED_FOR",
    });
  });
});

describe("isRoundGateCode", () => {
  it("accepts exactly the two gate codes", () => {
    expect(isRoundGateCode("SIGNATURES_INCOMPLETE")).toBe(true);
    expect(isRoundGateCode("PILOTS_NOT_ACCOUNTED_FOR")).toBe(true);
  });

  it("rejects other codes and non-strings", () => {
    expect(isRoundGateCode("CONFLICT")).toBe(false);
    expect(isRoundGateCode("SIGNATURES_INCOMPLETE ")).toBe(false);
    expect(isRoundGateCode(42)).toBe(false);
    expect(isRoundGateCode(null)).toBe(false);
    expect(isRoundGateCode(undefined)).toBe(false);
  });
});

describe("isRoundGateSlot", () => {
  it("accepts a well-formed slot, including a null pilot", () => {
    expect(
      isRoundGateSlot({
        teamId: "t",
        teamName: "Alpha",
        placeInTeam: 1,
        pilotId: null,
      }),
    ).toBe(true);
    expect(
      isRoundGateSlot({
        teamId: "t",
        teamName: "Alpha",
        placeInTeam: 2,
        pilotId: "p1",
      }),
    ).toBe(true);
  });

  it("rejects malformed slots and non-objects", () => {
    // pilotId is required and nullable, never optional
    expect(
      isRoundGateSlot({ teamId: "t", teamName: "Alpha", placeInTeam: 1 }),
    ).toBe(false);
    expect(
      isRoundGateSlot({
        teamId: "t",
        teamName: "Alpha",
        placeInTeam: "1",
        pilotId: null,
      }),
    ).toBe(false);
    expect(
      isRoundGateSlot({
        teamId: "t",
        teamName: "Alpha",
        placeInTeam: 1.5,
        pilotId: null,
      }),
    ).toBe(false);
    expect(
      isRoundGateSlot({
        teamId: "",
        teamName: "Alpha",
        placeInTeam: 1,
        pilotId: null,
      }),
    ).toBe(false);
    expect(
      isRoundGateSlot({
        teamId: "t",
        teamName: 3,
        placeInTeam: 1,
        pilotId: null,
      }),
    ).toBe(false);
    expect(isRoundGateSlot(null)).toBe(false);
    expect(isRoundGateSlot([])).toBe(false);
    expect(isRoundGateSlot("slot")).toBe(false);
  });
});

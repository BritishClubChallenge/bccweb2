// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PilotSummary, RoundGateFailure } from "@bccweb/types";
import { RoundGateFailureNotice } from "../RoundGateFailureNotice.js";

const INDEX: PilotSummary[] = [
  { id: "p-jane", name: "Jane Pilot", legacyId: null },
];

const signatures: RoundGateFailure = {
  code: "SIGNATURES_INCOMPLETE",
  slots: [
    { teamId: "t1", teamName: "Alpha", placeInTeam: 1, pilotId: "p-jane" },
  ],
};

const accountedFor: RoundGateFailure = {
  code: "PILOTS_NOT_ACCOUNTED_FOR",
  slots: [
    { teamId: "t2", teamName: "Bravo", placeInTeam: 2, pilotId: null },
  ],
};

describe("RoundGateFailureNotice", () => {
  afterEach(cleanup);

  it("renders the lock rule and the blocking slots by name", () => {
    render(<RoundGateFailureNotice failure={signatures} pilotsIndex={INDEX} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Cannot lock this round: every pilot must sign to fly first."
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Not yet signed:")).toBeInTheDocument();
    expect(screen.getByText("Alpha #1 — Jane Pilot")).toBeInTheDocument();
  });

  it("renders the accounted-for rule and an empty slot", () => {
    render(
      <RoundGateFailureNotice failure={accountedFor} pilotsIndex={INDEX} />
    );

    expect(
      screen.getByText(
        "Cannot complete this round: every pilot must be accounted for first."
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Not yet accounted for:")).toBeInTheDocument();
    expect(screen.getByText("Bravo #2 — Empty")).toBeInTheDocument();
  });

  it("renders Unknown pilot, never a UUID or null", () => {
    const unknown: RoundGateFailure = {
      code: "SIGNATURES_INCOMPLETE",
      slots: [
        {
          teamId: "t1",
          teamName: "Alpha",
          placeInTeam: 2,
          pilotId: "3f2a91c4-88de-4b71-a0e2-9c1d55ff0a13",
        },
      ],
    };

    render(<RoundGateFailureNotice failure={unknown} pilotsIndex={INDEX} />);

    expect(screen.getByText("Alpha #2 — Unknown pilot")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(document.body.textContent).not.toMatch(/\bnull\b/);
  });
});

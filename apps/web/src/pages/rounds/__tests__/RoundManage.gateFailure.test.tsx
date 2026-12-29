// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import "../../../__tests__/setup.ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallerIdentity, Round } from "@bccweb/types";
import { ApiError } from "../../../lib/api.js";
import RoundManage from "../RoundManage.js";

const state = vi.hoisted(() => ({
  identity: null as CallerIdentity | null,
  round: null as Round | null,
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

vi.mock("../../../hooks/useAuth.js", () => ({
  useAuth: () => ({
    loading: false,
    identity: state.identity,
    isRefreshing: false,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock("../../../hooks/useBlob.js", () => ({
  useBlob: (path: string | null) => {
    if (path === "pilots.json") {
      return {
        data: [{ id: "p-jane", name: "Jane Pilot", legacyId: null }],
        loading: false,
        error: null,
        notFound: false,
      };
    }
    return { data: null, loading: false, error: null, notFound: false };
  },
}));

vi.mock("../../../lib/api.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../../lib/api.js")>(
      "../../../lib/api.js"
    );
  return {
    ...actual,
    api: {
      get: state.apiGet,
      post: state.apiPost,
      put: vi.fn(),
      delete: vi.fn(),
    },
  };
});

describe("RoundManage structured gate failures", () => {
  beforeEach(() => {
    state.identity = makeIdentity();
    state.round = makeRound({ status: "BriefComplete" });
    state.apiGet.mockReset().mockImplementation(async () => state.round);
    state.apiPost.mockReset();
  });

  afterEach(cleanup);

  it("shows the lock rule with pilot names, then clears on a later success", async () => {
    state.apiPost
      .mockRejectedValueOnce(
        new ApiError(
          409,
          "SIGNATURES_INCOMPLETE",
          "Conflict",
          undefined,
          "2 filled slots not signed to fly",
          {
            error: "Conflict",
            code: "SIGNATURES_INCOMPLETE",
            detail: "2 filled slots not signed to fly",
            slots: [
              { teamId: "t1", teamName: "Alpha", placeInTeam: 1, pilotId: "p-jane" },
              {
                teamId: "t1",
                teamName: "Alpha",
                placeInTeam: 2,
                pilotId: "3f2a91c4-88de-4b71-a0e2-9c1d55ff0a13",
              },
            ],
          }
        )
      )
      .mockResolvedValueOnce({});

    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Lock Round" }));

    expect(
      await screen.findByText(
        "Cannot lock this round: every pilot must sign to fly first."
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Alpha #1 — Jane Pilot")).toBeInTheDocument();
    expect(screen.getByText("Alpha #2 — Unknown pilot")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);

    fireEvent.click(screen.getByRole("button", { name: "Lock Round" }));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    );
  });

  it("shows the accounted-for rule with an empty slot on a Locked round", async () => {
    state.round = makeRound({ status: "Locked" });
    state.apiGet.mockImplementation(async () => state.round);
    state.apiPost.mockRejectedValueOnce(
      new ApiError(
        409,
        "PILOTS_NOT_ACCOUNTED_FOR",
        "Conflict",
        undefined,
        "1 filled slot not accounted for",
        {
          error: "Conflict",
          code: "PILOTS_NOT_ACCOUNTED_FOR",
          detail: "1 filled slot not accounted for",
          slots: [
            { teamId: "t1", teamName: "Alpha", placeInTeam: 3, pilotId: null },
          ],
        }
      )
    );

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Complete Round" }));

    expect(await screen.findByText("Not yet accounted for:")).toBeInTheDocument();
    expect(screen.getByText("Alpha #3 — Empty")).toBeInTheDocument();
  });

  it("regression: a CONFLICT detail still renders as a plain Banner", async () => {
    state.apiPost.mockRejectedValueOnce(
      new ApiError(
        409,
        "CONFLICT",
        "Conflict",
        undefined,
        "Expected status BriefComplete, got Locked"
      )
    );

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Lock Round" }));

    expect(
      await screen.findByText("Expected status BriefComplete, got Locked")
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Cannot lock this round: every pilot must sign to fly first."
      )
    ).not.toBeInTheDocument();
  });

  it("falls back to the detail text when a gate code carries no slots", async () => {
    state.apiPost.mockRejectedValueOnce(
      new ApiError(
        409,
        "SIGNATURES_INCOMPLETE",
        "Conflict",
        undefined,
        "gate detail only",
        { code: "SIGNATURES_INCOMPLETE" }
      )
    );

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Lock Round" }));

    expect(await screen.findByText("gate detail only")).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Cannot lock this round: every pilot must sign to fly first."
      )
    ).not.toBeInTheDocument();
  });
});

function renderPage() {
  render(
    <MemoryRouter initialEntries={["/rounds/round-1/manage"]}>
      <Routes>
        <Route path="/rounds/:id/manage" element={<RoundManage />} />
      </Routes>
    </MemoryRouter>
  );
}

function makeIdentity(overrides: Partial<CallerIdentity> = {}): CallerIdentity {
  return {
    userId: "user-1",
    email: "user@example.com",
    roles: ["Admin"],
    pilotId: null,
    clubId: "club-1",
    ...overrides,
  };
}

function makeRound(overrides: Partial<Round> = {}): Round {
  return {
    id: "round-1",
    date: "2026-06-09",
    status: "BriefComplete",
    isLocked: false,
    maxTeams: 8,
    minimumScore: 0,
    site: { id: "site-1", name: "Milk Hill" },
    organisingClub: { id: "club-1", name: "Home Club" },
    season: { year: 2026 },
    teams: [
      {
        id: "team-1",
        teamName: "Home A",
        club: { id: "club-1", name: "Home Club" },
        score: 0,
        pilots: [
          {
            placeInTeam: 1,
            isScoring: true,
            status: "Filled",
            accountedFor: false,
            signToFly: false,
            noScore: false,
            pilotPoints: 0,
            pilotId: "pilot-1",
            snapshot: null,
            flight: null,
          },
        ],
      },
    ],
    ...overrides,
  };
}

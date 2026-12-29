// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * `RoundManage` gate-aware actions (#281, RED-FIRST).
 *
 * The page loads the round view (`RoundView`), whose manager-only `gateState`
 * drives the workflow buttons: a blocked `lock`/`complete` disables the action
 * and renders the rule + blocking pilot names; `null` leaves it enabled.
 */
import "../../../__tests__/setup.ts";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallerIdentity, RoundView } from "@bccweb/types";
import {
  makeIdentity,
  makeRound,
  renderPage,
} from "./RoundManage.captains.helpers.js";

const state = vi.hoisted(() => ({
  identity: null as CallerIdentity | null,
  round: null as RoundView | null,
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
        data: [{ id: "p-jane", legacyId: null, name: "Jane Pilot", clubId: "club-org" }],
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
      "../../../lib/api.js",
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

describe("RoundManage gate-aware actions", () => {
  beforeEach(() => {
    state.identity = makeIdentity({ roles: ["Admin"], clubId: "club-org" });
    state.apiGet.mockReset();
    state.apiPost.mockReset();
  });

  afterEach(cleanup);

  it("A: a blocked lock disables Lock Round with the rule and named blocker", async () => {
    state.round = {
      ...makeRound({ status: "BriefComplete" }),
      gateState: {
        lock: {
          code: "SIGNATURES_INCOMPLETE",
          slots: [{ teamId: "t1", teamName: "Alpha", placeInTeam: 1, pilotId: "p-jane" }],
        },
        complete: null,
      },
    };
    state.apiGet.mockImplementation(async () => state.round);

    renderPage();

    expect(await screen.findByRole("button", { name: "Lock Round" })).toBeDisabled();
    expect(
      screen.getByText("Cannot lock this round: every pilot must sign to fly first."),
    ).toBeInTheDocument();
    expect(screen.getByText("Alpha #1 — Jane Pilot")).toBeInTheDocument();
  });

  it("B: a passing lock leaves Lock Round enabled", async () => {
    state.round = {
      ...makeRound({ status: "BriefComplete" }),
      gateState: { lock: null, complete: null },
    };
    state.apiGet.mockImplementation(async () => state.round);

    renderPage();

    expect(await screen.findByRole("button", { name: "Lock Round" })).not.toBeDisabled();
    expect(
      screen.queryByText("Cannot lock this round: every pilot must sign to fly first."),
    ).not.toBeInTheDocument();
  });

  it("C: a blocked complete disables Complete Round with the rule and named blocker", async () => {
    state.round = {
      ...makeRound({ status: "Locked", isLocked: true }),
      gateState: {
        lock: null,
        complete: {
          code: "PILOTS_NOT_ACCOUNTED_FOR",
          slots: [{ teamId: "t1", teamName: "Alpha", placeInTeam: 1, pilotId: "p-jane" }],
        },
      },
    };
    state.apiGet.mockImplementation(async () => state.round);

    renderPage();

    expect(await screen.findByRole("button", { name: "Complete Round" })).toBeDisabled();
    expect(
      screen.getByText("Cannot complete this round: every pilot must be accounted for first."),
    ).toBeInTheDocument();
    expect(screen.getByText("Alpha #1 — Jane Pilot")).toBeInTheDocument();
  });

  it("D: a passing complete leaves Complete Round enabled", async () => {
    state.round = {
      ...makeRound({ status: "Locked", isLocked: true }),
      gateState: { lock: null, complete: null },
    };
    state.apiGet.mockImplementation(async () => state.round);

    renderPage();

    expect(await screen.findByRole("button", { name: "Complete Round" })).not.toBeDisabled();
  });
});

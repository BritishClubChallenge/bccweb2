// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Listing-count pins for the sign-to-fly resolution (issue #279, todo 6).
 *
 * The ledger module is wrapped in pass-through `vi.fn`s so every case hits the
 * REAL Azurite storage while we count how many listings each flow performs:
 *
 *   - (a) a successful self-unregister lists the pilot's occupancy exactly
 *     twice (pre-lease + in-lease) and never lists the whole round;
 *   - (b) a signed pilot is rejected 409 SIGNED_CONTACT_COORD after exactly
 *     one occupancy listing (the pre-lease check);
 *   - (c) the reflect job lists the round ledger exactly once per invocation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildRound } from "../../__tests__/helpers/roundStateBuilder.js";
import { reflectRoundSignToFly } from "../../lib/signTofly/reflect.js";
import {
  listSignaturesForOccupancy,
  listSignaturesForRound,
  writeSignature,
} from "../../lib/signTofly/ledger.js";
import {
  makeSignature,
  seedRegistrationRound,
  unregister,
} from "./roundRegistration.testHelpers.js";
import "../roundRegistration.js";

vi.mock("../../lib/signTofly/ledger.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../lib/signTofly/ledger.js")
  >();
  return {
    ...actual,
    listSignaturesForRound: vi.fn(actual.listSignaturesForRound),
    listSignaturesForOccupancy: vi.fn(actual.listSignaturesForOccupancy),
  };
});

beforeEach(() => {
  vi.mocked(listSignaturesForRound).mockClear();
  vi.mocked(listSignaturesForOccupancy).mockClear();
});

describe("sign-to-fly listing counts", () => {
  it("successful self-unregister: 2 occupancy listings, 0 round listings", async () => {
    const ctx = await seedRegistrationRound({
      teamSlots: [{ placeInTeam: 1, pilotId: "self" }],
    });

    const res = await unregister(ctx);

    expect(res.status).toBe(200);
    expect(listSignaturesForOccupancy).toHaveBeenCalledTimes(2);
    expect(listSignaturesForRound).not.toHaveBeenCalled();
  });

  it("signed pilot: 409 SIGNED_CONTACT_COORD after exactly 1 occupancy listing", async () => {
    const ctx = await seedRegistrationRound({
      teamSlots: [{ placeInTeam: 1, pilotId: "self" }],
    });
    await writeSignature(makeSignature(ctx));

    const res = await unregister(ctx);

    expect(res.status).toBe(409);
    expect((res.jsonBody as { code: string }).code).toBe(
      "SIGNED_CONTACT_COORD"
    );
    expect(listSignaturesForOccupancy).toHaveBeenCalledTimes(1);
    expect(listSignaturesForRound).not.toHaveBeenCalled();
  });

  it("reflect on a BriefComplete round: exactly 1 round listing", async () => {
    const built = await buildRound({
      state: "BriefComplete",
      teams: [{ teamName: "Team One", clubName: "Club One", slots: [{}] }],
    });
    vi.mocked(listSignaturesForRound).mockClear();
    vi.mocked(listSignaturesForOccupancy).mockClear();

    await reflectRoundSignToFly(built.id);

    expect(listSignaturesForRound).toHaveBeenCalledTimes(1);
    expect(listSignaturesForOccupancy).not.toHaveBeenCalled();
  });
});


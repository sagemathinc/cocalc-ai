/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { summarizeClaimableOffers } from "../site-license-offers";

jest.mock("@cocalc/frontend/purchases/api", () => ({
  getClaimableMembershipPackages: jest.fn(),
}));

describe("summarizeClaimableOffers", () => {
  const row = (overrides: Record<string, unknown>) =>
    ({ kind: "site", package_id: "p", ...overrides }) as any;

  it("counts only memberships that can still be claimed or requested", () => {
    expect(
      summarizeClaimableOffers([
        row({ seat_status: "claimable" }),
        row({ seat_status: "claimed" }),
        row({ seat_status: "pending" }),
        row({ pending_request_id: "request-1" }),
        row({}),
      ]),
    ).toEqual({ count: 2, institution: undefined });
  });

  it("names the institution when every offer comes from one site license", () => {
    expect(
      summarizeClaimableOffers([
        row({ site_license_name: " Example University " }),
        row({ organization_name: "Example University" }),
        row({ seat_status: "claimed", site_license_name: "Other College" }),
      ]),
    ).toEqual({ count: 2, institution: "Example University" });
  });

  it("does not name one institution for mixed or unnamed offers", () => {
    expect(
      summarizeClaimableOffers([
        row({ site_license_name: "Example University" }),
        row({ site_license_name: "Other College" }),
      ]).institution,
    ).toBeUndefined();
    expect(
      summarizeClaimableOffers([
        row({ site_license_name: "Example University" }),
        row({ kind: "team", assignment_id: "a-1" }),
      ]).institution,
    ).toBeUndefined();
  });
});

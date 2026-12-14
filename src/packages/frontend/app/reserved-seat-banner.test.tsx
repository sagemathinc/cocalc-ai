/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const mockAccount: Record<string, unknown> = {
  account_id: "a1",
  is_logged_in: true,
  impersonation: undefined,
};
jest.mock("@cocalc/frontend/app-framework", () => ({
  useTypedRedux: (_store: string, key: string) => mockAccount[key],
}));
jest.mock("@cocalc/frontend/purchases/api", () => ({
  getClaimableMembershipPackages: jest.fn(),
  claimMembershipPackageSeat: jest.fn(),
}));

import {
  claimMembershipPackageSeat,
  getClaimableMembershipPackages,
} from "@cocalc/frontend/purchases/api";
import { isReservedTeamSeat, ReservedSeatBanner } from "./reserved-seat-banner";

const teamSeat: any = {
  package_id: "p-team",
  kind: "team",
  reason: "email-assignment",
  seat_status: "claimable",
  membership_class: "instructor",
  matched_email_address: "ta@example.edu",
};

describe("ReservedSeatBanner", () => {
  beforeEach(() => {
    jest.mocked(getClaimableMembershipPackages).mockReset();
    jest.mocked(claimMembershipPackageSeat).mockReset();
  });

  it("shows only reserved team seats (not site pools or course seats)", () => {
    expect(isReservedTeamSeat(teamSeat)).toBe(true);
    expect(isReservedTeamSeat({ ...teamSeat, kind: "site" })).toBe(false);
    expect(isReservedTeamSeat({ ...teamSeat, kind: "course" })).toBe(false);
    expect(isReservedTeamSeat({ ...teamSeat, reason: "domain-match" })).toBe(
      false,
    );
    expect(isReservedTeamSeat({ ...teamSeat, seat_status: "claimed" })).toBe(
      false,
    );
  });

  it("offers to claim a reserved seat, claims it, and goes away", async () => {
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([teamSeat]);
    jest.mocked(claimMembershipPackageSeat).mockResolvedValue({} as any);
    render(<ReservedSeatBanner />);
    const claim = await screen.findByRole("button", { name: "Claim seat" });
    expect(screen.getByText(/reserved for ta@example\.edu/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(claim);
    });
    expect(claimMembershipPackageSeat).toHaveBeenCalledWith({
      package_id: "p-team",
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Claim seat" })).toBeNull(),
    );
  });

  it("shows nothing without a reserved team seat", async () => {
    jest
      .mocked(getClaimableMembershipPackages)
      .mockResolvedValue([{ ...teamSeat, kind: "site" }]);
    render(<ReservedSeatBanner />);
    await waitFor(() =>
      expect(getClaimableMembershipPackages).toHaveBeenCalled(),
    );
    expect(screen.queryByRole("button", { name: "Claim seat" })).toBeNull();
  });
});

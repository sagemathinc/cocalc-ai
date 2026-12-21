/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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
import {
  isReservedTeamSeat,
  RESERVED_SEAT_REFRESH_MS,
  ReservedSeatBanner,
} from "./reserved-seat-banner";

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
    Object.assign(mockAccount, {
      account_id: "a1",
      is_logged_in: true,
      impersonation: undefined,
    });
  });
  afterEach(() => jest.useRealTimers());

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

  it("shows the same seat while an admin impersonates the user", async () => {
    Object.assign(mockAccount, {
      impersonation: { active: true, subject_account_id: "a1" },
    });
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([teamSeat]);
    render(<ReservedSeatBanner />);
    expect(
      await screen.findByText(/reserved for ta@example\.edu/),
    ).toBeTruthy();
  });

  it("never shows a previous account's seat (switch, logout)", async () => {
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([teamSeat]);
    const { rerender } = render(<ReservedSeatBanner />);
    await screen.findByText(/reserved for ta@example\.edu/);
    // account B's load never resolves during this test
    jest
      .mocked(getClaimableMembershipPackages)
      .mockReturnValue(new Promise(() => {}));
    for (const change of [{ account_id: "b2" }, { is_logged_in: false }]) {
      Object.assign(mockAccount, {
        account_id: "a1",
        is_logged_in: true,
        impersonation: undefined,
        ...change,
      });
      rerender(<ReservedSeatBanner />);
      // gone in the very render after the change, before any load
      expect(screen.queryByText(/ta@example\.edu/)).toBeNull();
    }
  });

  it("reloads on tab return at most every few minutes, and at once on membership change", async () => {
    jest.useFakeTimers();
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([]);
    render(<ReservedSeatBanner />);
    await act(async () => {});
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    });
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(2);
    await act(async () => {
      jest.advanceTimersByTime(RESERVED_SEAT_REFRESH_MS + 1000);
    });
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(3);
  });

  it("does no interval work in a background tab", async () => {
    jest.useFakeTimers();
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([]);
    const hidden = jest.spyOn(document, "hidden", "get").mockReturnValue(true);
    render(<ReservedSeatBanner />);
    await act(async () => {});
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(3 * RESERVED_SEAT_REFRESH_MS);
    });
    expect(getClaimableMembershipPackages).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
  });

  it("Claim seat and Later work from the keyboard", async () => {
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([teamSeat]);
    jest.mocked(claimMembershipPackageSeat).mockResolvedValue({} as any);
    const user = userEvent.setup();
    const { unmount } = render(<ReservedSeatBanner />);
    const claim = await screen.findByRole("button", { name: "Claim seat" });
    claim.focus();
    await user.keyboard("{Enter}");
    expect(claimMembershipPackageSeat).toHaveBeenCalledWith({
      package_id: "p-team",
    });
    unmount();

    render(<ReservedSeatBanner />);
    const later = await screen.findByRole("button", { name: "Later" });
    later.focus();
    await user.keyboard(" ");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Later" })).toBeNull(),
    );
  });

  it("after Claim, focus moves to the next seat's Claim button, then to a status line", async () => {
    const second = { ...teamSeat, package_id: "p-team-2" };
    jest
      .mocked(getClaimableMembershipPackages)
      .mockResolvedValue([teamSeat, second]);
    jest.mocked(claimMembershipPackageSeat).mockResolvedValue({} as any);
    const user = userEvent.setup();
    render(<ReservedSeatBanner />);
    const first = await screen.findByRole("button", { name: "Claim seat" });
    first.focus();
    expect(document.activeElement).toBe(first);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(claimMembershipPackageSeat).toHaveBeenCalledWith({
        package_id: "p-team",
      }),
    );
    // the next seat's Claim button has focus
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Claim seat" }),
      ),
    );
    await user.keyboard("{Enter}");
    // no seat left: focus is on the status line, which says what happened
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("status")),
    );
    expect(screen.getByRole("status").textContent).toContain("claimed");
  });

  it("a Later pressed while a claim is in flight is kept", async () => {
    const seats = ["a", "b", "c"].map((x) => ({
      ...teamSeat,
      package_id: `p-${x}`,
      matched_email_address: `${x}@example.edu`,
    }));
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue(seats);
    let finish!: () => void;
    jest
      .mocked(claimMembershipPackageSeat)
      .mockReturnValue(
        new Promise((resolve) => (finish = () => resolve({} as any))),
      );
    render(<ReservedSeatBanner />);
    await screen.findByText(/a@example\.edu/);
    fireEvent.click(screen.getByRole("button", { name: "Claim seat" }));
    // while seat a's claim runs: Later on a, then Later on b
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await screen.findByText(/b@example\.edu/);
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await screen.findByText(/c@example\.edu/);
    await act(async () => finish());
    // the claim's completion didn't bring b back
    expect(screen.getByText(/c@example\.edu/)).toBeTruthy();
    expect(screen.queryByText(/b@example\.edu/)).toBeNull();
  });

  it("after Claim/Later, later reloads or an account switch never steal focus", async () => {
    const second = {
      ...teamSeat,
      package_id: "p-later",
      matched_email_address: "later@example.edu",
    };
    jest.mocked(getClaimableMembershipPackages).mockResolvedValue([teamSeat]);
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <input aria-label="elsewhere" />
        <ReservedSeatBanner />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("status")),
    );
    // the user moves on and types elsewhere
    const elsewhere = screen.getByLabelText("elsewhere");
    await user.click(elsewhere);
    expect(document.activeElement).toBe(elsewhere);
    // a membership change reloads with a new reserved seat
    jest
      .mocked(getClaimableMembershipPackages)
      .mockResolvedValue([teamSeat, second]);
    await act(async () => {
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    });
    await screen.findByText(/later@example\.edu/);
    expect(document.activeElement).toBe(elsewhere);
    // switching to another account and back doesn't either
    Object.assign(mockAccount, { account_id: "b2" });
    rerender(
      <>
        <input aria-label="elsewhere" />
        <ReservedSeatBanner />
      </>,
    );
    Object.assign(mockAccount, { account_id: "a1" });
    rerender(
      <>
        <input aria-label="elsewhere" />
        <ReservedSeatBanner />
      </>,
    );
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });
});

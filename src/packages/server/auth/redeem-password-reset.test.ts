/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const mockRedeemReset = jest.fn();
const mockSetClusterAccountPasswordFromReset = jest.fn();
const mockGetStrategies = jest.fn();
const mockGetClusterAccountById = jest.fn();

jest.mock("@cocalc/server/auth/password-reset", () => ({
  redeemReset: (...args) => mockRedeemReset(...args),
}));

jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  setClusterAccountPasswordFromReset: (...args) =>
    mockSetClusterAccountPasswordFromReset(...args),
  getClusterAccountById: (...args) => mockGetClusterAccountById(...args),
}));

jest.mock("@cocalc/database/settings/get-sso-strategies", () => ({
  __esModule: true,
  default: (...args) => mockGetStrategies(...args),
}));

describe("redeemPasswordReset", () => {
  beforeEach(() => {
    jest.resetModules();
    mockRedeemReset.mockReset().mockResolvedValue({
      account_id: "00000000-0000-4000-8000-000000000001",
      email_address: "user@example.com",
      home_bay_id: "bay-0",
    });
    mockSetClusterAccountPasswordFromReset
      .mockReset()
      .mockResolvedValue(undefined);
    mockGetStrategies.mockReset().mockResolvedValue([]);
    mockGetClusterAccountById.mockReset().mockResolvedValue({
      account_id: "00000000-0000-4000-8000-000000000001",
      email_address: "user@example.com",
      home_bay_id: "bay-0",
    });
  });

  it("does not set a password for an account banned after the reset was issued", async () => {
    mockGetClusterAccountById.mockResolvedValue({
      account_id: "00000000-0000-4000-8000-000000000001",
      email_address: "user@example.com",
      home_bay_id: "bay-0",
      banned: true,
    });
    const { default: redeemPasswordReset } =
      await import("./redeem-password-reset");

    await expect(
      redeemPasswordReset("correct horse battery staple 12345!", "reset-id"),
    ).rejects.toThrow("banned");
    expect(mockGetClusterAccountById).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(mockSetClusterAccountPasswordFromReset).not.toHaveBeenCalled();
  });

  it("does not set a password when SSO is required for the reset email", async () => {
    mockGetStrategies.mockResolvedValue([
      {
        name: "google",
        display: "Google",
        backgroundColor: "#fff",
        public: true,
        exclusiveDomains: ["example.com"],
        doNotHide: false,
      },
    ]);

    const { default: redeemPasswordReset } =
      await import("./redeem-password-reset");

    await expect(
      redeemPasswordReset("correct horse battery staple 12345!", "reset-id"),
    ).rejects.toThrow("Use Google single sign-on to access this account.");
    expect(mockSetClusterAccountPasswordFromReset).not.toHaveBeenCalled();
  });

  it("binds the password update to the email proven by the reset token", async () => {
    const { default: redeemPasswordReset } =
      await import("./redeem-password-reset");
    const password = "correct horse battery staple 12345!";

    await expect(redeemPasswordReset(password, "reset-id")).resolves.toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(mockSetClusterAccountPasswordFromReset).toHaveBeenCalledWith({
      account_id: "00000000-0000-4000-8000-000000000001",
      email_address: "user@example.com",
      password,
    });
  });
});

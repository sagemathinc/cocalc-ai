/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export {};

let isAdminMock: jest.Mock;
let requireDangerousSessionAuthMock: jest.Mock;
const mintMock = jest.fn();
const revokeMock = jest.fn();

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));
jest.mock("./dangerous-session-auth", () => ({
  __esModule: true,
  requireDangerousSessionAuth: (...args: any[]) =>
    requireDangerousSessionAuthMock(...args),
}));
jest.mock("@cocalc/server/api/host-monitoring-key", () => ({
  mintHostMonitoringApiKey: (...args: any[]) => mintMock(...args),
  revokeHostMonitoringApiKey: (...args: any[]) => revokeMock(...args),
  listHostMonitoringApiKeys: jest.fn(async () => []),
}));

const ADMIN = "11111111-1111-4111-8111-111111111111";
const NAMES = [
  "mintHostMonitoringApiKey",
  "listHostMonitoringApiKeys",
  "revokeHostMonitoringApiKey",
];

describe("host monitoring key RPCs", () => {
  beforeEach(() => {
    isAdminMock = jest.fn(async () => true);
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    mintMock.mockReset().mockResolvedValue({
      id: 7,
      key_id: "key-mon",
      secret: "s",
      expire: new Date("2027-01-01T00:00:00Z"),
    });
    revokeMock.mockReset().mockResolvedValue(undefined);
  });

  it("mint and revoke need fresh auth with a second factor, checked before anything changes", async () => {
    const { mintHostMonitoringApiKey, revokeHostMonitoringApiKey } =
      await import("./system");
    requireDangerousSessionAuthMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });
    await expect(
      mintHostMonitoringApiKey({
        account_id: ADMIN,
        name: "m",
        expire: "2027-01-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ code: "fresh_auth_required" });
    await expect(
      revokeHostMonitoringApiKey({ account_id: ADMIN, key_id: "key-mon" }),
    ).rejects.toMatchObject({ code: "fresh_auth_required" });
    expect(mintMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
    for (const call of requireDangerousSessionAuthMock.mock.calls) {
      expect(call[0]).toMatchObject({
        account_id: ADMIN,
        require_second_factor: true,
        allow_actor_impersonation: false,
      });
    }
    // with the second factor missing: the same
    requireDangerousSessionAuthMock = jest.fn(async () => {
      throw Object.assign(
        new Error("recent two-factor verification is required"),
        {
          code: "two_factor_required",
        },
      );
    });
    await expect(
      mintHostMonitoringApiKey({
        account_id: ADMIN,
        name: "m",
        expire: "2027-01-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({ code: "two_factor_required" });
    expect(mintMock).not.toHaveBeenCalled();
  });

  it("a non-admin is refused before the session check", async () => {
    isAdminMock = jest.fn(async () => false);
    const {
      mintHostMonitoringApiKey,
      revokeHostMonitoringApiKey,
      listHostMonitoringApiKeys,
    } = await import("./system");
    await expect(
      mintHostMonitoringApiKey({
        account_id: ADMIN,
        name: "m",
        expire: "2027-01-01T00:00:00Z",
      }),
    ).rejects.toThrow("must be an admin");
    await expect(
      revokeHostMonitoringApiKey({ account_id: ADMIN, key_id: "k" }),
    ).rejects.toThrow("must be an admin");
    await expect(
      listHostMonitoringApiKeys({ account_id: ADMIN }),
    ).rejects.toThrow("must be an admin");
    expect(requireDangerousSessionAuthMock).not.toHaveBeenCalled();
  });

  it("returns the server's expiry and passes the acting admin", async () => {
    const { mintHostMonitoringApiKey } = await import("./system");
    await expect(
      mintHostMonitoringApiKey({
        account_id: ADMIN,
        name: "m",
        expire: "2027-01-01T00:00:00Z",
      }),
    ).resolves.toEqual({
      id: 7,
      key_id: "key-mon",
      secret: "s",
      expire: "2027-01-01T00:00:00.000Z",
    });
    expect(mintMock).toHaveBeenCalledWith({
      actor_account_id: ADMIN,
      name: "m",
      expire: new Date("2027-01-01T00:00:00Z"),
    });
  });

  it("agents can't call them: not agent methods, and the account policy refuses an agent", async () => {
    const { AGENT_HUB_API_METHODS } = await import("./index");
    const { system } = await import("@cocalc/conat/hub/api/system");
    for (const name of NAMES) {
      expect(AGENT_HUB_API_METHODS.has(`system.${name}`)).toBe(false);
      const policy = (system as any)[name];
      expect(policy.principalPolicy).toBe("account");
      await expect(
        policy({
          args: [{}],
          account_id: ADMIN,
          auth_actor: "agent",
          project_id: "22222222-2222-4222-8222-222222222222",
        }),
      ).rejects.toThrow("user must be signed in");
    }
  });
});

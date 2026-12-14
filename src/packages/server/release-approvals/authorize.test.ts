const authorizeAdmin = jest.fn();
const lookup = jest.fn();
const requireDangerousSessionAuth = jest.fn();
let dns: string | undefined = "Release.Example";

jest.mock("@cocalc/server/accounts/usernames", () => ({
  authorizeAdmin: (...args) => authorizeAdmin(...args),
}));
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountById: (...args) => lookup(...args),
}));
jest.mock("@cocalc/server/conat/api/dangerous-session-auth", () => ({
  requireDangerousSessionAuth: (...args) =>
    requireDangerousSessionAuth(...args),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ dns }),
}));

import {
  assertReleaseSite,
  authorizeFreshAdmin,
  releaseSite,
} from "./authorize";

const ACTOR = "11111111-1111-4111-8111-111111111111";
const SESSION = {
  session_hash: "secret-session-hash",
  account_id: ACTOR,
  authenticated_at: new Date("2026-01-02T03:04:05Z"),
  factor_verified_at: "2026-01-02T03:05:00.000Z",
  fresh_auth_until: new Date("2026-01-02T11:04:05Z"),
  factor_level: "totp",
  primary_auth_method: "password",
  ip_address: "203.0.113.9",
  user_agent: "synthetic-agent",
};

beforeEach(() => {
  jest.clearAllMocks();
  dns = "Release.Example";
  authorizeAdmin.mockResolvedValue(undefined);
  lookup.mockResolvedValue({ account_id: ACTOR, home_bay_id: "home" });
  requireDangerousSessionAuth.mockResolvedValue(SESSION);
});

test("fresh admin: checks admin, then fresh auth with a second factor on the bound session", async () => {
  const evidence = await authorizeFreshAdmin(ACTOR, "bound");
  expect(authorizeAdmin).toHaveBeenCalledWith(ACTOR);
  expect(requireDangerousSessionAuth).toHaveBeenCalledWith({
    account_id: ACTOR,
    session_hash: "bound",
    require_second_factor: true,
    allow_actor_impersonation: false,
  });
  expect(evidence).toEqual({
    authenticated_at: "2026-01-02T03:04:05.000Z",
    factor_verified_at: "2026-01-02T03:05:00.000Z",
    fresh_auth_until: "2026-01-02T11:04:05.000Z",
    factor_level: "totp",
    primary_auth_method: "password",
  });
  // the evidence never carries the session itself or client details
  const text = JSON.stringify(evidence);
  for (const secret of [
    "secret-session-hash",
    "203.0.113.9",
    "synthetic-agent",
  ]) {
    expect(text).not.toContain(secret);
  }
});

test("no bound session (an API key) is refused without checking a session", async () => {
  for (const session of [null, undefined, ""]) {
    await expect(authorizeFreshAdmin(ACTOR, session)).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
  }
  expect(requireDangerousSessionAuth).not.toHaveBeenCalled();
});

test("refuses when not an admin, when fresh auth fails, or on a rehome", async () => {
  authorizeAdmin.mockRejectedValueOnce(Error("Must be an admin"));
  await expect(authorizeFreshAdmin(ACTOR, "bound")).rejects.toThrow(
    "Must be an admin",
  );
  requireDangerousSessionAuth.mockRejectedValueOnce(
    Object.assign(Error("two-factor authentication is required"), {
      code: "two_factor_required",
    }),
  );
  await expect(authorizeFreshAdmin(ACTOR, "bound")).rejects.toMatchObject({
    code: "two_factor_required",
  });
  lookup
    .mockResolvedValueOnce({ account_id: ACTOR, home_bay_id: "home" })
    .mockResolvedValueOnce({ account_id: ACTOR, home_bay_id: "other" });
  await expect(authorizeFreshAdmin(ACTOR, "bound")).rejects.toThrow(
    "Admin authority changed",
  );
});

test("the release site is this site's DNS hostname, and is required", async () => {
  expect(await releaseSite()).toBe("release.example");
  await expect(assertReleaseSite("release.example")).resolves.toBeUndefined();
  await expect(assertReleaseSite("other.example")).rejects.toMatchObject({
    code: "release_site_mismatch",
  });
  dns = "https://release.example:8443/base";
  expect(await releaseSite()).toBe("release.example");
  dns = undefined;
  await expect(assertReleaseSite("release.example")).rejects.toThrow(
    "DNS name is not configured",
  );
});

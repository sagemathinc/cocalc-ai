import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const callHubMock = jest.fn();
const getMasterConatClientMock = jest.fn(() => ({ request: jest.fn() }));
const getLocalHostIdMock = jest.fn<string | undefined, []>(() => "host-1");
const warnMock = jest.fn();

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args) => warnMock(...args),
    error: jest.fn(),
  }),
}));

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: (...args) => callHubMock(...args),
}));

jest.mock("./master-conat-client", () => ({
  getMasterConatClient: () => getMasterConatClientMock(),
}));

jest.mock("./sqlite/hosts", () => ({
  getLocalHostId: () => getLocalHostIdMock(),
}));

describe("syncSubscriptionAuthToRegistryIfChanged", () => {
  let tempDirs: string[] = [];

  function mkTempDir(prefix: string) {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function authPayload(accessToken: string, lastRefresh?: string): string {
    return JSON.stringify({
      tokens: {
        access_token: accessToken,
        account_id: "chatgpt-account",
      },
      ...(lastRefresh ? { last_refresh: lastRefresh } : {}),
    });
  }

  beforeEach(() => {
    tempDirs = [];
    callHubMock.mockReset();
    getMasterConatClientMock.mockClear();
    getLocalHostIdMock.mockReset();
    getLocalHostIdMock.mockImplementation(() => "host-1");
    warnMock.mockReset();
    jest.resetModules();
  });

  afterEach(() => {
    for (const dir of tempDirs.reverse()) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says a sign-in holds the lease when the hub refuses for its limit", async () => {
    callHubMock.mockRejectedValue(
      new Error(
        "at most 1 active credentials are allowed - callHub: subject='hub.host.host-1.api', name='hosts.upsertExternalCredential', code='unknown'",
      ),
    );
    const { acquireCodexDeviceAuthLease } =
      await import("./codex/codex-auth-registry");
    const err = await acquireCodexDeviceAuthLease({
      projectId: "project-1",
      accountId: "account-1",
      sessionId: "session-1",
    }).catch((err) => err);
    expect(err.message).toBe(
      "A ChatGPT sign-in is already in progress for this CoCalc account (maybe in another project). It ends within 25 minutes, or when it is canceled.",
    );
    expect(warnMock).toHaveBeenCalledWith(
      "failed to acquire codex device-auth lease",
      { projectId: "project-1", accountId: "account-1", reason: "held" },
    );
  });

  it("does not claim a sign-in is in progress when the lease can't be checked", async () => {
    callHubMock.mockRejectedValue(new Error("timeout"));
    const { acquireCodexDeviceAuthLease } =
      await import("./codex/codex-auth-registry");
    const err = await acquireCodexDeviceAuthLease({
      projectId: "project-1",
      accountId: "account-1",
      sessionId: "session-1",
    }).catch((err) => err);
    expect(err.message).toBe(
      "CoCalc could not check whether a ChatGPT sign-in is already in progress for this account. Please try again.",
    );
    expect(warnMock.mock.calls[0][1]).toEqual({
      projectId: "project-1",
      accountId: "account-1",
      reason: "unavailable",
    });
  });

  it("asks the hub for a lease that expires after one sign-in's bound", async () => {
    callHubMock.mockResolvedValue({ id: "lease-1", created: true });
    const { acquireCodexDeviceAuthLease } =
      await import("./codex/codex-auth-registry");
    const before = Date.now();
    await acquireCodexDeviceAuthLease({
      projectId: "project-1",
      accountId: "account-1",
      sessionId: "session-1",
    });
    const expires = Date.parse(
      callHubMock.mock.calls[0][0].args[0].metadata.lease_expires_at,
    );
    expect(expires - before).toBeGreaterThanOrEqual(25 * 60_000);
    expect(expires - before).toBeLessThan(26 * 60_000);
  });

  it("refuses to upload an auth placeholder as a credential", async () => {
    const root = mkTempDir("cocalc-auth-placeholder-");
    writeFileSync(path.join(root, "auth.json"), "{}\n");
    const { pushSubscriptionAuthToRegistry } =
      await import("./codex/codex-auth-registry");

    await expect(
      pushSubscriptionAuthToRegistry({
        projectId: "project-placeholder",
        accountId: "account-placeholder",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "unusable_auth",
      error: "Codex did not save a usable ChatGPT sign-in",
    });
    expect(callHubMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      "refusing to sync unusable subscription auth",
      expect.anything(),
    );
  });

  it("reports and logs a missing hub connection", async () => {
    getLocalHostIdMock.mockImplementation(() => undefined);
    const root = mkTempDir("cocalc-auth-no-hub-");
    writeFileSync(path.join(root, "auth.json"), authPayload("token"));
    const { pushSubscriptionAuthToRegistry } =
      await import("./codex/codex-auth-registry");

    await expect(
      pushSubscriptionAuthToRegistry({
        projectId: "project-no-hub",
        accountId: "account-no-hub",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: "not_connected",
      error: "this project host is not connected to CoCalc",
    });
    expect(callHubMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      "unable to sync subscription auth: no hub connection",
      { projectId: "project-no-hub", accountId: "account-no-hub" },
    );
  });

  // Real callHub errors carry its context (subject, name, code), as here.
  function hubError(message: string, code?: string | number): Error {
    const { annotateCallHubError } = jest.requireActual(
      "@cocalc/conat/hub/call-hub",
    );
    const err: any = new Error(message);
    if (code != null) err.code = code;
    return annotateCallHubError({
      err,
      subject: "hub.host.host-1.api",
      name: "hosts.upsertExternalCredential",
    });
  }

  // "Sign in again" targets the credential's id; the hub refuses a different
  // ChatGPT account, and a revoked (or missing) credential is "unavailable".
  it.each([
    [
      "reconnect must use the same ChatGPT account; add a new subscription instead",
      undefined,
      "account_mismatch",
    ],
    ["credential is unavailable", undefined, "credential_unavailable"],
    ["default credential is unavailable", undefined, "credential_unavailable"],
    [
      "host is not authorized for this credential project",
      undefined,
      "access_denied",
    ],
    [
      "at most 10 active credentials are allowed",
      undefined,
      "credential_limit",
    ],
    ["timeout", 408, "timeout"],
  ])(
    "maps the hub's refusal %j to a fixed reason",
    async (message, code, reason) => {
      const root = mkTempDir("cocalc-auth-reconnect-");
      writeFileSync(
        path.join(root, "auth.json"),
        authPayload("secret-access-token"),
      );
      callHubMock.mockRejectedValue(hubError(message, code));
      const {
        pushSubscriptionAuthToRegistry,
        SUBSCRIPTION_AUTH_SYNC_REASON_TEXT,
      } = await import("./codex/codex-auth-registry");

      const result = await pushSubscriptionAuthToRegistry({
        projectId: "project-reconnect",
        accountId: "account-reconnect",
        credentialId: "11111111-1111-4111-8111-111111111111",
        codexHome: root,
      });
      expect(result).toEqual({
        ok: false,
        reason,
        error: SUBSCRIPTION_AUTH_SYNC_REASON_TEXT[reason],
      });
      expect(callHubMock.mock.calls[0][0]).toMatchObject({
        name: "hosts.upsertExternalCredential",
        args: [{ credential_id: "11111111-1111-4111-8111-111111111111" }],
      });
      expect(warnMock).toHaveBeenCalledWith(
        "hub refused to save subscription auth",
        {
          projectId: "project-reconnect",
          accountId: "account-reconnect",
          credentialId: "11111111-1111-4111-8111-111111111111",
          create: undefined,
          reason,
          code: code == null ? undefined : `${code}`,
        },
      );
      // Neither the hub's text nor callHub's context, nor the credential.
      const exposed = JSON.stringify([result, warnMock.mock.calls]);
      expect(exposed).not.toContain("callHub");
      expect(exposed).not.toContain("hub.host.host-1.api");
      expect(exposed).not.toContain("secret-access-token");
    },
  );

  it("shows only the generic reason for an unknown hub error", async () => {
    const root = mkTempDir("cocalc-auth-unknown-error-");
    writeFileSync(path.join(root, "auth.json"), authPayload("token"));
    callHubMock.mockRejectedValue(
      hubError(
        'duplicate key value violates unique constraint "external_credentials_pkey" for account other-account',
        "23505",
      ),
    );
    const {
      pushSubscriptionAuthToRegistry,
      SUBSCRIPTION_AUTH_SYNC_REASON_TEXT,
    } = await import("./codex/codex-auth-registry");

    const result = await pushSubscriptionAuthToRegistry({
      projectId: "project-unknown",
      accountId: "account-unknown",
      create: true,
      codexHome: root,
    });
    expect(result).toEqual({
      ok: false,
      reason: "unknown",
      error: SUBSCRIPTION_AUTH_SYNC_REASON_TEXT.unknown,
    });
    const exposed = JSON.stringify([result, warnMock.mock.calls]);
    expect(exposed).not.toContain("external_credentials_pkey");
    expect(exposed).not.toContain("other-account");
    expect(exposed).not.toContain("callHub");
    expect(warnMock.mock.calls[0][1]).toMatchObject({
      reason: "unknown",
      code: "23505",
    });
  });

  it("does not log an unsafe error code", async () => {
    const { classifyHubSaveError } =
      await import("./codex/codex-auth-registry");
    expect(
      classifyHubSaveError({ message: "x", code: "secret value with spaces" }),
    ).toEqual({ reason: "unknown", code: undefined });
    expect(classifyHubSaveError(undefined)).toEqual({ reason: "unknown" });
  });

  it("pushes local auth once and skips unchanged content", async () => {
    const root = mkTempDir("cocalc-auth-sync-");
    writeFileSync(path.join(root, "auth.json"), authPayload("one"));

    callHubMock.mockImplementation(async ({ name }) =>
      name === "hosts.upsertExternalCredential" ? { id: "cred-1" } : undefined,
    );
    const { syncSubscriptionAuthToRegistryIfChanged } =
      await import("./codex/codex-auth-registry");

    await expect(
      syncSubscriptionAuthToRegistryIfChanged({
        projectId: "project-1",
        accountId: "account-1",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: true,
      id: "cred-1",
      skipped: false,
    });
    await expect(
      syncSubscriptionAuthToRegistryIfChanged({
        projectId: "project-1",
        accountId: "account-1",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: true,
      skipped: true,
    });
    expect(callHubMock).toHaveBeenCalledTimes(2);
  });

  it("pushes again after auth.json changes", async () => {
    const root = mkTempDir("cocalc-auth-sync-");
    const authPath = path.join(root, "auth.json");
    writeFileSync(authPath, authPayload("one"));

    callHubMock.mockImplementation(async ({ name }) =>
      name === "hosts.upsertExternalCredential" ? { id: "cred-1" } : undefined,
    );
    const { syncSubscriptionAuthToRegistryIfChanged } =
      await import("./codex/codex-auth-registry");

    await syncSubscriptionAuthToRegistryIfChanged({
      projectId: "project-2",
      accountId: "account-2",
      codexHome: root,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    writeFileSync(authPath, authPayload("two"));
    await expect(
      syncSubscriptionAuthToRegistryIfChanged({
        projectId: "project-2",
        accountId: "account-2",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: true,
      id: "cred-1",
      skipped: false,
    });
    expect(callHubMock).toHaveBeenCalledTimes(4);
  });

  it("does not rewrite identical registry auth", async () => {
    const root = mkTempDir("cocalc-auth-sync-");
    const payload = authPayload("same", "2026-08-22T00:00:00.000Z");
    writeFileSync(path.join(root, "auth.json"), payload);
    callHubMock.mockResolvedValue({ id: "cred-1", payload });
    const { syncSubscriptionAuthToRegistryIfChanged } =
      await import("./codex/codex-auth-registry");

    await expect(
      syncSubscriptionAuthToRegistryIfChanged({
        projectId: "project-same",
        accountId: "account-same",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: true,
      id: "cred-1",
      skipped: true,
    });
    expect(callHubMock).toHaveBeenCalledTimes(1);
    expect(callHubMock.mock.calls[0][0].name).toBe(
      "hosts.getExternalCredential",
    );
  });

  it("keeps newer registry auth instead of overwriting it", async () => {
    const root = mkTempDir("cocalc-auth-sync-");
    const authPath = path.join(root, "auth.json");
    const localPayload = authPayload("local-old", "2026-08-21T00:00:00.000Z");
    const registryPayload = authPayload(
      "registry-new",
      "2026-08-22T00:00:00.000Z",
    );
    writeFileSync(authPath, localPayload);
    callHubMock.mockResolvedValue({ id: "cred-1", payload: registryPayload });
    const { syncSubscriptionAuthToRegistryIfChanged } =
      await import("./codex/codex-auth-registry");

    await expect(
      syncSubscriptionAuthToRegistryIfChanged({
        projectId: "project-stale",
        accountId: "account-stale",
        codexHome: root,
      }),
    ).resolves.toEqual({
      ok: true,
      id: "cred-1",
      skipped: true,
    });
    expect(readFileSync(authPath, "utf8")).toBe(registryPayload);
    expect(callHubMock).toHaveBeenCalledTimes(1);
  });

  it("pulls registry auth when it is newer than local auth", async () => {
    const root = mkTempDir("cocalc-auth-pull-");
    const authPath = path.join(root, "auth.json");
    writeFileSync(authPath, '{"token":"old"}\n');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(authPath, oldTime, oldTime);

    callHubMock.mockResolvedValue({
      payload: '{"token":"new"}\n',
      updated: new Date().toISOString(),
    });
    const { pullSubscriptionAuthFromRegistry } =
      await import("./codex/codex-auth-registry");

    await expect(
      pullSubscriptionAuthFromRegistry({
        projectId: "project-3",
        accountId: "account-3",
        codexHome: root,
        onlyIfNewer: true,
      }),
    ).resolves.toMatchObject({
      pulled: true,
      source: "registry",
    });
    expect(readFileSync(authPath, "utf8")).toBe('{"token":"new"}\n');
  });

  it("keeps local auth when it is newer than registry auth", async () => {
    const root = mkTempDir("cocalc-auth-pull-");
    const authPath = path.join(root, "auth.json");
    writeFileSync(authPath, '{"token":"local"}\n');
    const newTime = new Date(Date.now() + 60_000);
    utimesSync(authPath, newTime, newTime);

    callHubMock.mockResolvedValue({
      payload: '{"token":"registry"}\n',
      updated: new Date().toISOString(),
    });
    const { pullSubscriptionAuthFromRegistry } =
      await import("./codex/codex-auth-registry");

    await expect(
      pullSubscriptionAuthFromRegistry({
        projectId: "project-4",
        accountId: "account-4",
        codexHome: root,
        onlyIfNewer: true,
      }),
    ).resolves.toMatchObject({
      pulled: false,
      skipped: "local-newer",
    });
    expect(readFileSync(authPath, "utf8")).toBe('{"token":"local"}\n');
  });
});

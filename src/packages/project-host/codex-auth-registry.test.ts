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
      error: "this project host is not connected to CoCalc",
    });
    expect(callHubMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      "unable to sync subscription auth: no hub connection",
      { projectId: "project-no-hub", accountId: "account-no-hub" },
    );
  });

  // "Sign in again" targets the credential's id; the hub refuses a different
  // ChatGPT account, and a revoked (or missing) credential is "unavailable".
  it.each([
    "reconnect must use the same ChatGPT account; add a new subscription instead",
    "credential is unavailable",
  ])(
    "returns and logs the hub's reason when a reconnect is refused: %s",
    async (reason) => {
      const root = mkTempDir("cocalc-auth-reconnect-");
      const payload = authPayload("secret-access-token");
      writeFileSync(path.join(root, "auth.json"), payload);
      callHubMock.mockRejectedValue(new Error(reason));
      const { pushSubscriptionAuthToRegistry } =
        await import("./codex/codex-auth-registry");

      await expect(
        pushSubscriptionAuthToRegistry({
          projectId: "project-reconnect",
          accountId: "account-reconnect",
          credentialId: "11111111-1111-4111-8111-111111111111",
          codexHome: root,
        }),
      ).resolves.toEqual({ ok: false, error: reason });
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
          error: reason,
        },
      );
      // Never the credential itself.
      expect(JSON.stringify(warnMock.mock.calls)).not.toContain(
        "secret-access-token",
      );
    },
  );

  it("keeps only the hub's bounded message", async () => {
    const root = mkTempDir("cocalc-auth-long-error-");
    writeFileSync(path.join(root, "auth.json"), authPayload("token"));
    callHubMock.mockRejectedValue(new Error(`Error: ${"x".repeat(1000)}`));
    const { pushSubscriptionAuthToRegistry } =
      await import("./codex/codex-auth-registry");

    const result = await pushSubscriptionAuthToRegistry({
      projectId: "project-long",
      accountId: "account-long",
      create: true,
      codexHome: root,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("x".repeat(300));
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

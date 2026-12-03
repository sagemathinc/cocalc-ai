import { EventEmitter } from "node:events";

const pushSubscriptionAuthToRegistryMock = jest.fn();
const acquireCodexDeviceAuthLeaseMock = jest.fn();
const releaseCodexDeviceAuthLeaseMock = jest.fn();
const spawnCodexInProjectContainerMock = jest.fn();
const getProjectMock = jest.fn();
const resolveSubscriptionStagingHomeMock = jest.fn(
  (accountId: string, sessionId: string) =>
    `/tmp/codex-${accountId}/.pending/${sessionId}`,
);

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}));

jest.mock("./codex/codex-auth-registry", () => ({
  acquireCodexDeviceAuthLease: (...args) =>
    acquireCodexDeviceAuthLeaseMock(...args),
  pushSubscriptionAuthToRegistry: (...args) =>
    pushSubscriptionAuthToRegistryMock(...args),
  releaseCodexDeviceAuthLease: (...args) =>
    releaseCodexDeviceAuthLeaseMock(...args),
}));

jest.mock("./codex/codex-subscription-cache-gc", () => ({
  touchSubscriptionCacheUsage: jest.fn(async () => undefined),
}));

jest.mock("./codex/codex-auth", () => ({
  ensureCodexAuthFileExists: jest.fn(async () => undefined),
  ensureCodexCredentialsStoreFile: jest.fn(async () => undefined),
  resolveSubscriptionStagingHome: (...args) =>
    resolveSubscriptionStagingHomeMock(...args),
  subscriptionRuntime: ({ projectId, accountId, codexHome }) => ({
    source: "subscription",
    contextId: `${projectId}:${accountId}`,
    codexHome,
    env: {},
  }),
}));

jest.mock("./sqlite/projects", () => ({
  getProject: (...args) => getProjectMock(...args),
}));

jest.mock("./codex/codex-project", () => ({
  spawnCodexInProjectContainer: (...args) =>
    spawnCodexInProjectContainerMock(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = jest.fn();
}

describe("codex device auth", () => {
  beforeEach(() => {
    jest.resetModules();
    pushSubscriptionAuthToRegistryMock.mockReset();
    acquireCodexDeviceAuthLeaseMock.mockReset().mockResolvedValue("lease-1");
    releaseCodexDeviceAuthLeaseMock.mockReset().mockResolvedValue(undefined);
    resolveSubscriptionStagingHomeMock.mockClear();
    spawnCodexInProjectContainerMock.mockReset();
    getProjectMock.mockReset().mockReturnValue(undefined);
  });

  it("refuses device login in a project without internet access", async () => {
    getProjectMock.mockReturnValue({ run_quota: { network: false } });
    const { startCodexDeviceAuth, CODEX_DEVICE_AUTH_NO_INTERNET_ERROR } =
      await import("./codex/codex-device-auth");

    await expect(
      startCodexDeviceAuth("project-1", "account-1"),
    ).rejects.toThrow(CODEX_DEVICE_AUTH_NO_INTERNET_ERROR);
    expect(getProjectMock).toHaveBeenCalledWith("project-1");
    expect(acquireCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
    expect(spawnCodexInProjectContainerMock).not.toHaveBeenCalled();
  });

  it("starts device login in a project with internet access", async () => {
    getProjectMock.mockReturnValue({ run_quota: { network: true } });
    spawnCodexInProjectContainerMock.mockResolvedValue({
      proc: new FakeProc(),
    });
    const { startCodexDeviceAuth } = await import("./codex/codex-device-auth");

    const session = await startCodexDeviceAuth("project-1", "account-1");

    expect(session.state).toBe("pending");
    expect(spawnCodexInProjectContainerMock).toHaveBeenCalledTimes(1);
  });

  it("stages reconnect login outside the permanent credential cache", async () => {
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    const { startCodexDeviceAuth } = await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth(
      "00000000-0000-4000-8000-000000000010",
      "00000000-0000-4000-8000-000000000011",
      undefined,
      { credentialId: "00000000-0000-4000-8000-000000000012" },
    );

    expect(resolveSubscriptionStagingHomeMock).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000011",
      started.id,
    );
    expect(spawnCodexInProjectContainerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authRuntime: expect.objectContaining({
          codexHome: expect.stringContaining(`/.pending/${started.id}`),
        }),
      }),
    );
    proc.emit("exit", 1, null);
  });

  it("does not report completed until subscription auth is synced to registry", async () => {
    const sync = deferred<{ ok: boolean; id?: string; created?: boolean }>();
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    pushSubscriptionAuthToRegistryMock.mockReturnValue(sync.promise);
    const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
      await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth("project-1", "account-1");
    expect(spawnCodexInProjectContainerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        execOnlyEnv: {
          CODEX_HOME: "/run/cocalc/codex-subscription",
        },
        syncSubscriptionAuthOnExit: false,
      }),
    );
    proc.emit("exit", 0, null);

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "syncing",
      syncedToRegistry: undefined,
    });

    sync.resolve({ ok: true, id: "cred-1", created: false });
    await sync.promise;
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "completed",
      syncedToRegistry: true,
      registryCreated: false,
    });
  });

  it("does not publish subscription auth until staged auth is verified", async () => {
    const verification = deferred<void>();
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    pushSubscriptionAuthToRegistryMock.mockResolvedValue({ ok: true });
    const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
      await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth(
      "project-1",
      "account-1",
      () => verification.promise,
    );
    proc.emit("exit", 0, null);
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "syncing",
      syncedToRegistry: undefined,
    });
    expect(pushSubscriptionAuthToRegistryMock).not.toHaveBeenCalled();

    verification.resolve();
    await verification.promise;
    await Promise.resolve();
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "completed",
      syncedToRegistry: true,
    });
  });

  it("does not publish device auth that cannot be verified", async () => {
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    pushSubscriptionAuthToRegistryMock.mockResolvedValue({ ok: true });
    const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
      await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth(
      "project-1",
      "account-1",
      async () => {
        throw Error("account/rateLimits/read: auth required");
      },
    );
    proc.emit("exit", 0, null);
    await Promise.resolve();
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "failed",
      syncedToRegistry: false,
      syncError: "Error: account/rateLimits/read: auth required",
      error:
        "ChatGPT sign-in succeeded, but CoCalc could not verify that Codex can use the saved credential. Please try signing in again.",
    });
    expect(pushSubscriptionAuthToRegistryMock).not.toHaveBeenCalled();
  });

  it("fails device auth when subscription auth cannot be synced to registry", async () => {
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    pushSubscriptionAuthToRegistryMock.mockResolvedValue({ ok: false });
    const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
      await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth("project-2", "account-2");
    proc.emit("exit", 0, null);
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "failed",
      syncedToRegistry: false,
      syncError: "unable to sync credentials to central registry",
      error:
        "ChatGPT sign-in succeeded, but CoCalc could not save the credential. Please try signing in again.",
    });
  });

  it("shows the hub's reason when it refuses to save the credential", async () => {
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    pushSubscriptionAuthToRegistryMock.mockResolvedValue({
      ok: false,
      reason: "account_mismatch",
      error:
        "this sign-in is for a different ChatGPT account or workspace than the subscription being reconnected; sign in to that one, or add a new subscription",
    });
    const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
      await import("./codex/codex-device-auth");

    const started = await startCodexDeviceAuth("project-3", "account-3");
    proc.emit("exit", 0, null);
    await Promise.resolve();

    expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
      state: "failed",
      syncedToRegistry: false,
      error:
        "ChatGPT sign-in succeeded, but CoCalc could not save the credential: this sign-in is for a different ChatGPT account or workspace than the subscription being reconnected; sign in to that one, or add a new subscription",
    });
  });
});

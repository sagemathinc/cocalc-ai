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
    });
  });

  describe("sessions that are not finishing", () => {
    let now = 1_800_000_000_000;
    let nowSpy: jest.SpyInstance;
    let leases = 0;

    beforeEach(() => {
      now = 1_800_000_000_000;
      nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
      leases = 0;
      acquireCodexDeviceAuthLeaseMock.mockImplementation(
        async () => `lease-${++leases}`,
      );
    });

    afterEach(() => {
      nowSpy.mockRestore();
    });

    // Cleanup removes the staging home with real fs calls (I/O turns).
    async function settle() {
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    it("a new sign-in replaces the account's pending one, releasing its lease first", async () => {
      const first = new FakeProc();
      const second = new FakeProc();
      spawnCodexInProjectContainerMock
        .mockResolvedValueOnce({ proc: first })
        .mockResolvedValueOnce({ proc: second });
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");

      const a = await startCodexDeviceAuth("project-1", "account-1");
      const b = await startCodexDeviceAuth("project-1", "account-1");

      expect(first.kill).toHaveBeenCalledWith("SIGTERM");
      expect(getCodexDeviceAuthStatus(a.id)).toMatchObject({
        state: "canceled",
        error: "Replaced by a newer ChatGPT sign-in.",
      });
      expect(getCodexDeviceAuthStatus(b.id)).toMatchObject({
        state: "pending",
      });
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledWith({
        projectId: "project-1",
        accountId: "account-1",
        leaseId: "lease-1",
      });
      // Released before the new sign-in took its lease.
      expect(
        releaseCodexDeviceAuthLeaseMock.mock.invocationCallOrder[0],
      ).toBeLessThan(
        acquireCodexDeviceAuthLeaseMock.mock.invocationCallOrder[1],
      );

      // The replaced process exiting later changes nothing.
      first.emit("exit", null, "SIGTERM");
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("canceled");
      expect(second.kill).not.toHaveBeenCalled();
    });

    it("never touches another account's sign-in", async () => {
      const first = new FakeProc();
      const second = new FakeProc();
      spawnCodexInProjectContainerMock
        .mockResolvedValueOnce({ proc: first })
        .mockResolvedValueOnce({ proc: second });
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");

      const a = await startCodexDeviceAuth("project-1", "account-1");
      const b = await startCodexDeviceAuth("project-1", "account-2");

      expect(first.kill).not.toHaveBeenCalled();
      expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("pending");
      expect(getCodexDeviceAuthStatus(b.id)?.state).toBe("pending");
    });

    it("does not replace a sign-in that is being saved", async () => {
      const proc = new FakeProc();
      spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
      pushSubscriptionAuthToRegistryMock.mockReturnValue(
        deferred<any>().promise,
      );
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");

      const a = await startCodexDeviceAuth("project-1", "account-1");
      proc.emit("exit", 0, null);
      await settle();
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("syncing");

      await expect(
        startCodexDeviceAuth("project-1", "account-1"),
      ).rejects.toThrow("is being saved");
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("syncing");
      expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });

    it("fails a sign-in still pending after 20 minutes and stops its process", async () => {
      const proc = new FakeProc();
      spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");

      const a = await startCodexDeviceAuth("project-1", "account-1");
      now += 19 * 60_000;
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("pending");
      expect(proc.kill).not.toHaveBeenCalled();

      now += 2 * 60_000;
      expect(getCodexDeviceAuthStatus(a.id)).toMatchObject({
        state: "failed",
        error: "The ChatGPT sign-in timed out. Please start it again.",
      });
      expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
      await settle();
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledWith(
        expect.objectContaining({ leaseId: "lease-1" }),
      );

      // Its exit afterwards keeps the timeout as the reason.
      proc.emit("exit", null, "SIGTERM");
      expect(getCodexDeviceAuthStatus(a.id)?.error).toBe(
        "The ChatGPT sign-in timed out. Please start it again.",
      );
      // And the account can sign in again.
      spawnCodexInProjectContainerMock.mockResolvedValue({
        proc: new FakeProc(),
      });
      await expect(
        startCodexDeviceAuth("project-1", "account-1"),
      ).resolves.toMatchObject({ state: "pending" });
    });

    it("fails a sign-in stuck saving and never publishes it afterwards", async () => {
      const proc = new FakeProc();
      spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
      const verify = deferred<{}>();
      pushSubscriptionAuthToRegistryMock.mockResolvedValue({
        ok: true,
        id: "cred-1",
      });
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");

      const a = await startCodexDeviceAuth(
        "project-1",
        "account-1",
        () => verify.promise,
      );
      proc.emit("exit", 0, null);
      await settle();
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("syncing");

      now += 4 * 60_000;
      expect(getCodexDeviceAuthStatus(a.id)).toMatchObject({
        state: "failed",
        error: "Saving the ChatGPT sign-in took too long. Please try again.",
      });

      verify.resolve({});
      await settle();
      expect(pushSubscriptionAuthToRegistryMock).not.toHaveBeenCalled();
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("failed");
    });
  });
});

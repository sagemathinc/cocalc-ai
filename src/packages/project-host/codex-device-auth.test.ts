import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pushSubscriptionAuthToRegistryMock = jest.fn();
const acquireCodexDeviceAuthLeaseMock = jest.fn();
const releaseCodexDeviceAuthLeaseMock = jest.fn();
const spawnCodexInProjectContainerMock = jest.fn();
const spawnCodexDeviceLoginSeparateMock = jest.fn();
let mockRuntimeUidState = "keep-id";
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
  DEVICE_AUTH_LEASE_MS: 25 * 60_000,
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

jest.mock("./codex/codex-device-login-separate", () => ({
  spawnCodexDeviceLoginSeparate: (...args) =>
    spawnCodexDeviceLoginSeparateMock(...args),
}));

jest.mock("@cocalc/project-runner/run/podman-launch", () => ({
  hostRuntimeUidMode: () => ({
    configured: mockRuntimeUidState,
    state: mockRuntimeUidState,
  }),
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
    spawnCodexDeviceLoginSeparateMock.mockReset();
    mockRuntimeUidState = "keep-id";
    getProjectMock.mockReset().mockReturnValue(undefined);
  });

  it("keeps the keep-id login exactly as it was (the side container's exec)", async () => {
    const proc = new FakeProc();
    spawnCodexInProjectContainerMock.mockResolvedValue({ proc });
    const { startCodexDeviceAuth } = await import("./codex/codex-device-auth");
    const started = await startCodexDeviceAuth("project-1", "account-1");
    expect(spawnCodexInProjectContainerMock.mock.calls).toEqual([
      [
        {
          projectId: "project-1",
          accountId: "account-1",
          args: ["login", "--device-auth"],
          execOnlyEnv: { CODEX_HOME: "/run/cocalc/codex-subscription" },
          authRuntime: {
            source: "subscription",
            contextId: "project-1:account-1",
            codexHome: `/tmp/codex-account-1/.pending/${started.id}`,
            env: {},
          },
          touchReason: "codex-device-auth",
          syncSubscriptionAuthOnExit: false,
        },
      ],
    ]);
    expect(spawnCodexDeviceLoginSeparateMock).not.toHaveBeenCalled();
    proc.emit("exit", 1, null);
  });

  describe("on a separate host", () => {
    // the separate login: the outcome counts only once settled
    const separateLogin = () => {
      const settled = deferred<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>();
      const login = {
        proc: new FakeProc(),
        containerName: "sandbox-x-codex-login-1-abcd0123",
        settled: settled.promise,
        cancel: jest.fn(),
      };
      spawnCodexDeviceLoginSeparateMock.mockResolvedValue(login);
      return { login, settled };
    };
    // the cleanup removes the staging home (real fs, a missing path)
    const flush = async () => {
      for (let i = 0; i < 5; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    // That can take longer than any fixed time, so wait for the release itself.
    let leaseReleased: Promise<void>;
    beforeEach(async () => {
      // earlier tests' cleanups (real fs) finish first
      await flush();
      releaseCodexDeviceAuthLeaseMock.mockClear();
      leaseReleased = new Promise((resolve) =>
        releaseCodexDeviceAuthLeaseMock.mockImplementation(async () =>
          resolve(),
        ),
      );
      mockRuntimeUidState = "separate";
      getProjectMock.mockReturnValue({ run_quota: { network: true } });
    });

    it("runs the separate login, never the side container", async () => {
      const { login } = separateLogin();
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");
      const started = await startCodexDeviceAuth("project-1", "account-1");
      expect(spawnCodexDeviceLoginSeparateMock).toHaveBeenCalledWith({
        projectId: "project-1",
        codexHome: `/tmp/codex-account-1/.pending/${started.id}`,
      });
      expect(spawnCodexInProjectContainerMock).not.toHaveBeenCalled();
      // the device code, live from the run's output
      login.proc.stdout.emit(
        "data",
        "Open https://auth.openai.com/codex/device\nEnter this one-time code\n  ABCD-12345\n",
      );
      expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
        state: "pending",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-12345",
      });
    });

    it("verifies and publishes only after the run is settled", async () => {
      const { login, settled } = separateLogin();
      const verify = jest.fn(async () => undefined);
      pushSubscriptionAuthToRegistryMock.mockResolvedValue({
        ok: true,
        id: "cred-1",
        created: true,
      });
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");
      const started = await startCodexDeviceAuth(
        "project-1",
        "account-1",
        verify,
      );
      // the client's exit alone counts for nothing
      login.proc.emit("exit", 0, null);
      login.proc.emit("close", 0, null);
      await flush();
      expect(verify).not.toHaveBeenCalled();
      expect(getCodexDeviceAuthStatus(started.id)?.state).toBe("pending");

      settled.resolve({ code: 0, signal: null });
      await flush();
      expect(verify).toHaveBeenCalledWith(
        expect.objectContaining({
          codexHome: `/tmp/codex-account-1/.pending/${started.id}`,
        }),
      );
      expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
        state: "completed",
        credentialId: "cred-1",
      });
      await leaseReleased;
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });

    it("fails, without verifying or publishing, when the run doesn't settle cleanly", async () => {
      const { settled } = separateLogin();
      const verify = jest.fn(async () => undefined);
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");
      const started = await startCodexDeviceAuth(
        "project-1",
        "account-1",
        verify,
      );
      settled.reject(new Error("the sign-in's container could not be stopped"));
      await flush();
      expect(getCodexDeviceAuthStatus(started.id)).toMatchObject({
        state: "failed",
        error:
          "ChatGPT sign-in could not be completed on this host. Please try again.",
      });
      expect(verify).not.toHaveBeenCalled();
      expect(pushSubscriptionAuthToRegistryMock).not.toHaveBeenCalled();
      await leaseReleased;
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });

    it("cancel stops the run; cleanup waits until it is settled", async () => {
      const { login, settled } = separateLogin();
      const { startCodexDeviceAuth, cancelCodexDeviceAuth } =
        await import("./codex/codex-device-auth");
      const started = await startCodexDeviceAuth("project-1", "account-1");
      expect(cancelCodexDeviceAuth(started.id)).toBe(true);
      expect(login.cancel).toHaveBeenCalledTimes(1);
      expect(login.proc.kill).not.toHaveBeenCalled();
      await flush();
      expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      settled.resolve({ code: null, signal: "SIGTERM" });
      await flush();
      await leaseReleased;
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });

    it("a new sign-in replaces a pending one only once its run is settled", async () => {
      const first = separateLogin();
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");
      acquireCodexDeviceAuthLeaseMock
        .mockReset()
        .mockResolvedValueOnce("lease-1")
        .mockResolvedValueOnce("lease-2");
      const a = await startCodexDeviceAuth("project-1", "account-1");
      const second = separateLogin();
      const pendingB = startCodexDeviceAuth("project-1", "account-1");
      await flush();
      expect(first.login.cancel).toHaveBeenCalledTimes(1);
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("canceled");
      // nothing is removed or released while the old run may be alive
      expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);

      first.settled.resolve({ code: null, signal: "SIGTERM" });
      const b = await pendingB;
      expect(b.state).toBe("pending");
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledWith({
        projectId: "project-1",
        accountId: "account-1",
        leaseId: "lease-1",
      });
      expect(
        releaseCodexDeviceAuthLeaseMock.mock.invocationCallOrder[0],
      ).toBeLessThan(
        acquireCodexDeviceAuthLeaseMock.mock.invocationCallOrder[1],
      );
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("canceled");
      expect(second.login.cancel).not.toHaveBeenCalled();
    });

    it("a new sign-in after a cancel waits until the canceled run is settled", async () => {
      const first = separateLogin();
      const { startCodexDeviceAuth, cancelCodexDeviceAuth } =
        await import("./codex/codex-device-auth");
      const a = await startCodexDeviceAuth("project-1", "account-1");
      expect(cancelCodexDeviceAuth(a.id)).toBe(true);
      separateLogin();
      const pendingB = startCodexDeviceAuth("project-1", "account-1");
      await flush();
      expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);

      first.settled.resolve({ code: null, signal: "SIGTERM" });
      expect((await pendingB).state).toBe("pending");
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
      expect(
        releaseCodexDeviceAuthLeaseMock.mock.invocationCallOrder[0],
      ).toBeLessThan(
        acquireCodexDeviceAuthLeaseMock.mock.invocationCallOrder[1],
      );
    });

    it("refuses a new sign-in while the replaced run is still stopping", async () => {
      const first = separateLogin();
      const { startCodexDeviceAuth, getCodexDeviceAuthStatus } =
        await import("./codex/codex-device-auth");
      const a = await startCodexDeviceAuth("project-1", "account-1");
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
      try {
        const pendingB = startCodexDeviceAuth("project-1", "account-1");
        const outcome = expect(pendingB).rejects.toThrow(
          "The previous ChatGPT sign-in is still stopping",
        );
        await jest.advanceTimersByTimeAsync(30_000);
        await outcome;
      } finally {
        jest.useRealTimers();
      }
      expect(spawnCodexDeviceLoginSeparateMock).toHaveBeenCalledTimes(1);
      expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      expect(getCodexDeviceAuthStatus(a.id)?.state).toBe("canceled");
      // cleaned up once the run is settled
      first.settled.resolve({ code: null, signal: "SIGTERM" });
      await flush();
      await leaseReleased;
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["has expired", 0],
      ["expires in 5 s", 5000],
    ])(
      "waits for a stuck cleanup no longer than its lease, which %s",
      async (_, left) => {
        const home = await mkdtemp(join(tmpdir(), "codex-device-auth-"));
        const stuck = separateLogin();
        const { startCodexDeviceAuth, cancelCodexDeviceAuth } =
          await import("./codex/codex-device-auth");
        acquireCodexDeviceAuthLeaseMock
          .mockReset()
          .mockResolvedValueOnce("lease-1")
          .mockResolvedValueOnce("lease-2");
        jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
        try {
          resolveSubscriptionStagingHomeMock.mockReturnValueOnce(home);
          const a = await startCodexDeviceAuth("project-1", "account-1");
          expect(cancelCodexDeviceAuth(a.id)).toBe(true);
          separateLogin();
          // Also in another project, as long as the lease may be held.
          const refused = expect(
            startCodexDeviceAuth("project-2", "account-1"),
          ).rejects.toThrow("The previous ChatGPT sign-in is still stopping");
          await jest.advanceTimersByTimeAsync(30_000);
          await refused;
          expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);

          // Then the hub decides, though the cleanup is still stuck.
          await jest.advanceTimersByTimeAsync(25 * 60_000 - 30_000 - left);
          const next = startCodexDeviceAuth("project-2", "account-1");
          if (left > 0) {
            await jest.advanceTimersByTimeAsync(left - 1);
            expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(1);
          }
          expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(2);
          await expect(next).resolves.toMatchObject({ state: "pending" });
        } finally {
          jest.useRealTimers();
        }
        // Nothing was removed or released early.
        expect(existsSync(home)).toBe(true);
        expect(releaseCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
        stuck.settled.resolve({ code: null, signal: "SIGTERM" });
        await leaseReleased;
        expect(existsSync(home)).toBe(false);
        expect(releaseCodexDeviceAuthLeaseMock.mock.calls).toEqual([
          [
            {
              projectId: "project-1",
              accountId: "account-1",
              leaseId: "lease-1",
            },
          ],
        ]);
      },
    );

    it("refuses a project whose network access is unknown", async () => {
      getProjectMock.mockReturnValue(undefined);
      const { startCodexDeviceAuth, CODEX_DEVICE_AUTH_NO_INTERNET_ERROR } =
        await import("./codex/codex-device-auth");
      await expect(
        startCodexDeviceAuth("project-1", "account-1"),
      ).rejects.toThrow(CODEX_DEVICE_AUTH_NO_INTERNET_ERROR);
      expect(acquireCodexDeviceAuthLeaseMock).not.toHaveBeenCalled();
      expect(spawnCodexDeviceLoginSeparateMock).not.toHaveBeenCalled();
    });

    it("releases the lease when the separate login can't start", async () => {
      spawnCodexDeviceLoginSeparateMock.mockRejectedValue(
        new Error("runtime-digest"),
      );
      const { startCodexDeviceAuth } =
        await import("./codex/codex-device-auth");
      await expect(
        startCodexDeviceAuth("project-1", "account-1"),
      ).rejects.toThrow("runtime-digest");
      expect(releaseCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);
    });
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

    // Ends the account's sign-in in each way that doesn't wait for its cleanup.
    it.each([
      [
        "timed out",
        async () => {
          now += 21 * 60_000;
        },
      ],
      [
        "was canceled",
        async ({ id, cancel }) => {
          expect(cancel(id)).toBe(true);
        },
      ],
      [
        "failed",
        async ({ proc }) => {
          proc.emit("exit", 1, null);
        },
      ],
    ] as [string, (x: any) => Promise<void>][])(
      "a new sign-in waits for the lease of one that %s",
      async (_, end) => {
        const proc = new FakeProc();
        spawnCodexInProjectContainerMock
          .mockResolvedValueOnce({ proc })
          .mockResolvedValueOnce({ proc: new FakeProc() });
        const releasing = deferred<void>();
        const release = deferred<void>();
        releaseCodexDeviceAuthLeaseMock.mockImplementation(async () => {
          releasing.resolve();
          await release.promise;
        });
        const { startCodexDeviceAuth, cancelCodexDeviceAuth } =
          await import("./codex/codex-device-auth");

        const { id } = await startCodexDeviceAuth("project-1", "account-1");
        await end({ id, proc, cancel: cancelCodexDeviceAuth });
        const next = startCodexDeviceAuth("project-1", "account-1");
        await releasing.promise;
        await settle();
        expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(1);

        // another account doesn't wait
        spawnCodexInProjectContainerMock.mockResolvedValue({
          proc: new FakeProc(),
        });
        await startCodexDeviceAuth("project-1", "account-2");
        expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(2);

        release.resolve();
        await expect(next).resolves.toMatchObject({ state: "pending" });
        expect(acquireCodexDeviceAuthLeaseMock).toHaveBeenCalledTimes(3);
      },
    );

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
      // Released only after the staging home is removed (real fs), which can
      // take any number of event loop turns.
      const released = new Promise((resolve) =>
        releaseCodexDeviceAuthLeaseMock.mockImplementation(async (opts) =>
          resolve(opts),
        ),
      );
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
      expect(await released).toMatchObject({ leaseId: "lease-1" });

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

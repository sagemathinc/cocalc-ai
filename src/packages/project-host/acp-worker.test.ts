import os from "node:os";
import path from "node:path";

const connectMock = jest.fn();
const callHubMock = jest.fn();
const inboxPrefixMock = jest.fn(() => "inbox-prefix");
const setConatPasswordMock = jest.fn();
const setConatClientMock = jest.fn();
const disposeAcpAgentsMock = jest.fn(async () => {});
const runDetachedAcpQueueWorkerMock = jest.fn(async () => {});
const configureAcpDetachedWorkerRunningMock = jest.fn();
const setAcpAdmissionLimitsProviderMock = jest.fn();
const setAgentMemoryContextProviderMock = jest.fn();
const setAcpSessionPublisherOverrideMock = jest.fn();
const publishActiveAcpSessionsMock = jest.fn(() => 0);
const acpAdmissionLimitsFromEffectiveLimitsMock = jest.fn((limits) => ({
  converted: limits,
}));
const setAcpAdmissionDenialRecorderMock = jest.fn();
const setCodexCredentialAdmissionResolverMock = jest.fn();
const setContainerExecMock = jest.fn();
const setPreferContainerExecutorMock = jest.fn();
const loggerDebugMock = jest.fn();
const loggerInfoMock = jest.fn();
const loggerWarnMock = jest.fn();
const projectRunnerClientMock = jest.fn(() => ({ kind: "runner-client" }));
const initProjectRunnerConatClientMock = jest.fn();
const initProjectRunnerFilesystemMock = jest.fn();
const sandboxExecMock = jest.fn();
const initCodexProjectRunnerMock = jest.fn();
jest.mock("./acp/harness-launcher", () => ({
  launchHarnessInProject: jest.fn(),
}));
jest.mock("@cocalc/lite/hub/acp/harness-runtime", () => ({
  setHarnessLauncher: jest.fn(),
  setHarnessAuthorityValidator: jest.fn(),
  setHarnessRateLimitRecorder: jest.fn(),
}));
const initCodexAttachmentBlobReaderMock = jest.fn();
const initCodexGeneratedImageBlobWriterMock = jest.fn();
const initCodexSiteKeyGovernorMock = jest.fn();
const configureProjectHostAcpContainerFileIOMock = jest.fn();
const wireHostsApiMock = jest.fn();
const wireNotificationsApiMock = jest.fn();
const wireSystemApiMock = jest.fn();
const wireProjectsApiMock = jest.fn();
const getProjectOwnerEffectiveLimitsMock = jest.fn(async (project_id) => ({
  project_id,
  acp_max_queued_per_account: 10,
}));
const getAccountEffectiveLimitsMock = jest.fn(async (account_id) => ({
  account_id,
  acp_max_queued_per_account: 4,
}));
const resolveProjectHostPreferredMasterConatServerMock = jest.fn(
  () => "http://master.example",
);
const getProjectHostMasterConatTokenMock = jest.fn(() => "master-token");
const masterConatClient = { kind: "master-client" };
const getMasterConatClientMock = jest.fn(() => masterConatClient);
const setMasterConatClientMock = jest.fn();
const initSqliteMock = jest.fn();
const getLocalHostIdMock = jest.fn(
  () => "00000000-1000-4000-8000-000000000123",
);
const stopEventLoopStallMonitorMock = jest.fn();
const startEventLoopStallMonitorMock = jest.fn(
  () => stopEventLoopStallMonitorMock,
);

jest.mock("@cocalc/conat/core/client", () => ({
  connect: (...args: any[]) => connectMock(...args),
}));

jest.mock("@cocalc/conat/names", () => ({
  inboxPrefix: (...args: any[]) => inboxPrefixMock(...args),
}));

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: (...args: any[]) => callHubMock(...args),
}));

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: loggerDebugMock,
    info: loggerInfoMock,
    warn: loggerWarnMock,
  }),
}));

jest.mock("@cocalc/backend/data", () => ({
  setConatPassword: (...args: any[]) => setConatPasswordMock(...args),
}));

jest.mock("@cocalc/conat/client", () => ({
  setConatClient: (...args: any[]) => setConatClientMock(...args),
}));

jest.mock("@cocalc/lite/hub/acp", () => ({
  configureAcpDetachedWorkerRunning: (...args: any[]) =>
    configureAcpDetachedWorkerRunningMock(...args),
  acpAdmissionLimitsFromEffectiveLimits: (...args: any[]) =>
    acpAdmissionLimitsFromEffectiveLimitsMock(...args),
  disposeAcpAgents: (...args: any[]) => disposeAcpAgentsMock(...args),
  getAcpMemoryCounts: () => ({
    writers: 3,
    finished: 1,
    events: 1200,
    logBytes: 40 * 1024 * 1024,
    largestLogBytes: 30 * 1024 * 1024,
  }),
  runDetachedAcpQueueWorker: (...args: any[]) =>
    runDetachedAcpQueueWorkerMock(...args),
  setAcpAdmissionDenialRecorder: (...args: any[]) =>
    setAcpAdmissionDenialRecorderMock(...args),
  setAcpAdmissionLimitsProvider: (...args: any[]) =>
    setAcpAdmissionLimitsProviderMock(...args),
  setCodexCredentialAdmissionResolver: (...args: any[]) =>
    setCodexCredentialAdmissionResolverMock(...args),
  setAcpSessionPublisherOverride: (...args: any[]) =>
    setAcpSessionPublisherOverrideMock(...args),
  publishActiveAcpSessions: (...args: any[]) =>
    publishActiveAcpSessionsMock(...args),
  setAgentMemoryContextProvider: (...args: any[]) =>
    setAgentMemoryContextProviderMock(...args),
}));

jest.mock("@cocalc/lite/hub/acp/executor/container", () => ({
  setContainerExec: (...args: any[]) => setContainerExecMock(...args),
}));

jest.mock("@cocalc/lite/hub/acp/workspace-root", () => ({
  setPreferContainerExecutor: (...args: any[]) =>
    setPreferContainerExecutorMock(...args),
}));

jest.mock("@cocalc/conat/project/runner/run", () => ({
  client: (...args: any[]) => projectRunnerClientMock(...args),
}));

jest.mock("@cocalc/project-runner/run/filesystem", () => ({
  init: (...args: any[]) => initProjectRunnerFilesystemMock(...args),
}));

jest.mock("@cocalc/project-runner/run/conat-client", () => ({
  initConatClient: (...args: any[]) =>
    initProjectRunnerConatClientMock(...args),
}));

jest.mock("@cocalc/project-runner/run/sandbox-exec", () => ({
  sandboxExec: (...args: any[]) => sandboxExecMock(...args),
}));

jest.mock("./codex/codex-project", () => ({
  initCodexProjectRunner: (...args: any[]) =>
    initCodexProjectRunnerMock(...args),
}));

jest.mock("./codex/generated-image-blobs", () => ({
  initCodexAttachmentBlobReader: (...args: any[]) =>
    initCodexAttachmentBlobReaderMock(...args),
  initCodexGeneratedImageBlobWriter: (...args: any[]) =>
    initCodexGeneratedImageBlobWriterMock(...args),
}));

jest.mock("./codex/codex-site-metering", () => ({
  initCodexSiteKeyGovernor: (...args: any[]) =>
    initCodexSiteKeyGovernorMock(...args),
}));

jest.mock("./file-server", () => ({
  configureProjectHostAcpContainerFileIO: (...args: any[]) =>
    configureProjectHostAcpContainerFileIOMock(...args),
}));

jest.mock("./hub/hosts", () => ({
  wireHostsApi: (...args: any[]) => wireHostsApiMock(...args),
}));

jest.mock("./hub/notifications", () => ({
  wireNotificationsApi: (...args: any[]) => wireNotificationsApiMock(...args),
}));

jest.mock("./hub/system", () => ({
  wireSystemApi: (...args: any[]) => wireSystemApiMock(...args),
}));

jest.mock("./hub/projects", () => ({
  getAccountEffectiveLimits: (...args: any[]) =>
    getAccountEffectiveLimitsMock(...args),
  getProjectOwnerEffectiveLimits: (...args: any[]) =>
    getProjectOwnerEffectiveLimitsMock(...args),
  PROJECT_RUNNER_RPC_TIMEOUT_MS: 1234,
  wireProjectsApi: (...args: any[]) => wireProjectsApiMock(...args),
}));

jest.mock("./master-conat-server", () => ({
  resolveProjectHostPreferredMasterConatServer: (...args: any[]) =>
    resolveProjectHostPreferredMasterConatServerMock(...args),
}));

jest.mock("./master-conat-token", () => ({
  getProjectHostMasterConatToken: (...args: any[]) =>
    getProjectHostMasterConatTokenMock(...args),
}));

jest.mock("./master-status", () => ({
  getMasterConatClient: (...args: any[]) => getMasterConatClientMock(...args),
  setMasterConatClient: (...args: any[]) => setMasterConatClientMock(...args),
}));

jest.mock("./sqlite/init", () => ({
  initSqlite: (...args: any[]) => initSqliteMock(...args),
}));

jest.mock("./sqlite/hosts", () => ({
  getLocalHostId: (...args: any[]) => getLocalHostIdMock(...args),
}));

const stopProcessResourceLoggerMock = jest.fn();
const startProcessResourceLoggerMock = jest.fn(
  (_opts: any) => stopProcessResourceLoggerMock,
);
jest.mock("./process-resources", () => ({
  startProcessResourceLogger: (opts: any) =>
    startProcessResourceLoggerMock(opts),
  toMB: (bytes: number) => bytes / 1024 / 1024,
  unsentFields: () => ({ unsent_packets: 7, unsent_mb: 9 }),
}));
jest.mock("@cocalc/chat/server", () => ({
  getChatSyncDBCounts: () => ({ open: 5, inUse: 2 }),
}));
jest.mock("./event-loop-stalls", () => ({
  startEventLoopStallMonitor: (...args: any[]) =>
    startEventLoopStallMonitorMock(...args),
}));

describe("project-host ACP worker runtime wiring", () => {
  const env = process.env;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...env };
    process.env.COCALC_PROJECT_HOST_ACP_WORKER_CONAT_PASSWORD = "pw";
    process.env.CONAT_SERVER = "http://conat.example";
    process.env.PROJECT_HOST_ID = "00000000-1000-4000-8000-000000000123";
    process.env.PROJECT_RUNNER_NAME = "project-host";
    process.env.COCALC_PROJECT_HOST_ACP_WORKER_PID_FILE = path.join(
      os.tmpdir(),
      `acp-worker-${process.pid}-${Date.now()}.pid`,
    );
    connectMock.mockImplementation(() => ({
      close: jest.fn(),
    }));
  });

  afterEach(() => {
    process.env = env;
  });

  it("installs system wiring before running the detached ACP worker", async () => {
    const { main } = await import("./acp-worker");

    await main();

    expect(wireSystemApiMock).toHaveBeenCalledTimes(1);
    expect(wireHostsApiMock).toHaveBeenCalledTimes(1);
    expect(wireNotificationsApiMock).toHaveBeenCalledTimes(1);
    expect(initCodexAttachmentBlobReaderMock).toHaveBeenCalledTimes(1);
    expect(initCodexGeneratedImageBlobWriterMock).toHaveBeenCalledTimes(1);
    expect(setAgentMemoryContextProviderMock).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(setAcpAdmissionLimitsProviderMock).toHaveBeenCalledTimes(1);
    expect(setCodexCredentialAdmissionResolverMock).toHaveBeenCalledTimes(1);
    expect(setAcpAdmissionDenialRecorderMock).toHaveBeenCalledTimes(1);
    expect(wireProjectsApiMock).toHaveBeenCalledTimes(1);
    expect(initProjectRunnerConatClientMock).toHaveBeenCalledTimes(1);
    expect(initProjectRunnerConatClientMock).toHaveBeenCalledWith(
      connectMock.mock.results[0].value,
    );
    expect(initProjectRunnerFilesystemMock).toHaveBeenCalledWith({
      client: connectMock.mock.results[0].value,
      forceFileServerRpc: true,
    });
    expect(publishActiveAcpSessionsMock).toHaveBeenCalledTimes(1);
    expect(runDetachedAcpQueueWorkerMock).toHaveBeenCalledTimes(1);
  });

  it("never starts another worker when code wakes one for new work", async () => {
    const { main } = await import("./acp-worker");

    await main();

    expect(configureAcpDetachedWorkerRunningMock).toHaveBeenCalledTimes(1);
    const ensureRunning =
      configureAcpDetachedWorkerRunningMock.mock.calls[0][0];
    await expect(ensureRunning({ force: true })).resolves.toBe(true);
    expect(
      configureAcpDetachedWorkerRunningMock.mock.invocationCallOrder[0],
    ).toBeLessThan(runDetachedAcpQueueWorkerMock.mock.invocationCallOrder[0]);
  });

  it("installs ACP admission limit lookup backed by actor-account effective limits", async () => {
    const { main } = await import("./acp-worker");

    await main();

    const provider = setAcpAdmissionLimitsProviderMock.mock.calls[0][0];
    await expect(
      provider({
        account_id: "11111111-1111-4111-8111-111111111111",
        project_id: "00000000-0000-4000-8000-000000000123",
      }),
    ).resolves.toEqual({
      converted: {
        account_id: "11111111-1111-4111-8111-111111111111",
        acp_max_queued_per_account: 4,
      },
    });
    expect(getAccountEffectiveLimitsMock).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(getProjectOwnerEffectiveLimitsMock).not.toHaveBeenCalled();
    expect(acpAdmissionLimitsFromEffectiveLimitsMock).toHaveBeenCalledWith({
      account_id: "11111111-1111-4111-8111-111111111111",
      acp_max_queued_per_account: 4,
    });

    acpAdmissionLimitsFromEffectiveLimitsMock.mockClear();
    await expect(
      provider({ project_id: "00000000-0000-4000-8000-000000000123" }),
    ).resolves.toEqual({
      converted: {
        project_id: "00000000-0000-4000-8000-000000000123",
        acp_max_queued_per_account: 10,
      },
    });
    expect(getProjectOwnerEffectiveLimitsMock).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000123",
    );
    expect(acpAdmissionLimitsFromEffectiveLimitsMock).toHaveBeenCalledWith({
      project_id: "00000000-0000-4000-8000-000000000123",
      acp_max_queued_per_account: 10,
    });
    await expect(provider({ project_id: " " })).resolves.toBeUndefined();
  });

  it("publishes ACP session state to the master hub from project-host workers", async () => {
    const { main } = await import("./acp-worker");

    await main();

    expect(setAcpSessionPublisherOverrideMock).toHaveBeenCalledTimes(2);
    expect(setAcpSessionPublisherOverrideMock).toHaveBeenLastCalledWith(
      undefined,
    );
    const publisher = setAcpSessionPublisherOverrideMock.mock.calls[0][0];
    await publisher({
      account_id: "11111111-1111-4111-8111-111111111111",
      created_at: 1,
      ended_at: null,
      last_heartbeat: 2,
      model: "gpt-test",
      output_tokens: 8,
      payment_source: "user",
      project_id: "00000000-0000-4000-8000-000000000123",
      session_id: "session-1",
      started_at: 1,
      state: "running",
      terminal: 1,
      thread_id: "thread-1",
      title: "Test turn",
      updated_at: 2,
      publication_revision: 7,
    });

    expect(callHubMock).toHaveBeenCalledWith({
      client: masterConatClient,
      host_id: "00000000-1000-4000-8000-000000000123",
      name: "aiSessions.upsertProjectHostSession",
      args: [
        expect.objectContaining({
          project_id: "00000000-0000-4000-8000-000000000123",
          session_id: "session-1",
          state: "running",
          terminal: true,
          source_revision: 7,
        }),
      ],
      timeout: 5_000,
    });
  });

  it("logs failed ACP session state publication to the master hub", async () => {
    callHubMock.mockRejectedValueOnce(new Error("hub unavailable"));
    const { main } = await import("./acp-worker");

    await main();

    const publisher = setAcpSessionPublisherOverrideMock.mock.calls[0][0];
    await expect(
      publisher({
        account_id: "11111111-1111-4111-8111-111111111111",
        project_id: "00000000-0000-4000-8000-000000000123",
        session_key: "session-key",
        session_id: "session-1",
        state: "running",
        terminal: 0,
        updated_at: 2,
      }),
    ).rejects.toThrow("hub unavailable");

    expect(loggerWarnMock).toHaveBeenCalledWith(
      "failed to publish ACP session state to master hub",
      expect.objectContaining({
        err: "Error: hub unavailable",
        host_id: "00000000-1000-4000-8000-000000000123",
        project_id: "00000000-0000-4000-8000-000000000123",
        session_key: "session-key",
        session_id: "session-1",
        state: "running",
        terminal: 0,
      }),
    );
  });

  it("discards session publications rejected after a project moves", async () => {
    callHubMock.mockRejectedValueOnce(
      Object.assign(new Error("host is not authorized"), {
        code: "PROJECT_HOST_SESSION_UNAUTHORIZED",
      }),
    );
    const { main } = await import("./acp-worker");

    await main();

    const publisher = setAcpSessionPublisherOverrideMock.mock.calls[0][0];
    await expect(
      publisher({
        project_id: "00000000-0000-4000-8000-000000000123",
        session_key: "stale-session-key",
        state: "completed",
        terminal: 1,
        updated_at: 2,
      }),
    ).resolves.toBeUndefined();

    expect(loggerDebugMock).toHaveBeenCalledWith(
      "discarding stale ACP session publication",
      expect.objectContaining({ session_key: "stale-session-key" }),
    );
    expect(loggerWarnMock).not.toHaveBeenCalledWith(
      "failed to publish ACP session state to master hub",
      expect.anything(),
    );
  });

  it("logs its memory with the sizes of what it holds, until it ends", async () => {
    const { main } = await import("./acp-worker");
    await main();
    expect(startProcessResourceLoggerMock).toHaveBeenCalledTimes(1);
    const { name, counts } = startProcessResourceLoggerMock.mock.calls[0][0];
    expect(name).toBe("acp-worker");
    expect(counts()).toEqual({
      unsent_packets: 7,
      unsent_mb: 9,
      turns: 3,
      turns_finished: 1,
      log_events: 1200,
      log_mb: 40,
      largest_log_mb: 30,
      chats_open: 5,
      chats_in_use: 2,
    });
    expect(stopProcessResourceLoggerMock).toHaveBeenCalled();
  });
});

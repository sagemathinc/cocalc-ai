import { randomUUID } from "node:crypto";
import type { AcpRequest } from "@cocalc/conat/ai/acp/types";
import {
  queuedAgentSession,
  prepareHarnessRequest,
  setHarnessLauncher,
  harnessRuntimeKey,
  harnessProfileKey,
  assertConfiguredHarnessRuntime,
  harnessForkSource,
  harnessForkPoint,
  forkWithoutPartialTurn,
} from "../harness-runtime";
import {
  pinCodexCredentialAtAdmission,
  setCodexCredentialAdmissionResolver,
  setPaymentSelectionResolver,
} from "../codex-credential-admission";
import { closeAcpDatabase, initAcpDatabase } from "../../sqlite/acp-database";
import {
  cancelQueuedAcpJob,
  decodeAcpJobRequest,
  enqueueAcpJob,
  getAcpJobByOpId,
} from "../../sqlite/acp-jobs";

const project_id = randomUUID();
function request(): AcpRequest {
  return {
    project_id,
    account_id: randomUUID(),
    prompt: "hello",
    runtime: {
      version: 1,
      kind: "acp",
      profile: {
        version: 1,
        kind: "acp",
        id: "pi",
        revision: "1",
        executable: "/home/user/bin/pi-acp",
        args: [],
        cwd: "/home/user",
        executionPolicy: "full-access",
        credentialMode: "project-managed",
      },
    },
    chat: {
      project_id,
      path: "a.chat",
      thread_id: "thread",
      message_id: randomUUID(),
      parent_message_id: randomUUID(),
      message_date: new Date().toISOString(),
      sender_id: "agent",
    },
  };
}
function claudeRequest(): AcpRequest {
  const value = request();
  value.runtime = {
    version: 1,
    kind: "acp",
    profile: {
      version: 2,
      kind: "acp",
      id: "claude-code",
      revision: "0.113.0",
      cwd: "/home/user",
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    },
  };
  return value;
}
const original = process.env.COCALC_ACP_HARNESSES;

test("network Claude admission reuses only this account's private human selection", async () => {
  // Nothing stored for the agent (an answer, not a failed lookup).
  setPaymentSelectionResolver(async () => ({}));
  const source = claudeRequest();
  source.harness_credential = {
    version: 1,
    provider: "anthropic",
    mode: "account-subscription",
    credentialId: randomUUID(),
    claudeAiConnectors: false,
  };
  enqueueAcpJob(await pinCodexCredentialAtAdmission(source));
  const incoming: AcpRequest = {
    ...source,
    harness_credential: undefined,
    chat: {
      ...source.chat!,
      agent_message: true,
      agent_rpc_execution: { guidance: true } as any,
    },
  };
  const admitted = await pinCodexCredentialAtAdmission(incoming);
  expect(admitted.harness_credential).toEqual(source.harness_credential);
  expect(incoming.harness_credential).toBeUndefined();
  await expect(
    pinCodexCredentialAtAdmission({ ...incoming, account_id: randomUUID() }),
  ).rejects.toThrow(/selected payment/);
  await expect(
    pinCodexCredentialAtAdmission({
      ...incoming,
      chat: { ...incoming.chat!, thread_id: "another" },
    }),
  ).rejects.toThrow(/selected payment/);
  // A different revision of the same harness is the same runtime: the host
  // runs its own pin, and clients send an older revision on purpose.
  await expect(
    pinCodexCredentialAtAdmission({
      ...incoming,
      runtime: {
        ...incoming.runtime!,
        profile: { ...incoming.runtime!.profile, revision: "0.93.0" },
      },
    }),
  ).resolves.toBeDefined();
  // A different harness is refused (an unknown id fails closed).
  const changed = {
    ...incoming,
    runtime: {
      ...incoming.runtime!,
      profile: { ...incoming.runtime!.profile, id: "other-harness" },
    },
  };
  await expect(pinCodexCredentialAtAdmission(changed)).rejects.toThrow(
    /runtime changed|Unsupported qualified ACP harness/,
  );
  setPaymentSelectionResolver();
});

test("fork source must match the saved native ID and complete runtime snapshot", () => {
  const runtime = claudeRequest().runtime;
  const source = {
    runtime,
    sessionId: "source",
    expectedRuntime: runtime,
    expectedSessionId: "source",
  };
  expect(harnessForkSource(source)).toEqual({ runtime, sessionId: "source" });
  for (const patch of [
    { runtime: undefined },
    { sessionId: undefined },
    { sessionId: "different" },
    { expectedSessionId: undefined },
    { expectedRuntime: undefined },
    {
      expectedRuntime: {
        ...runtime!,
        settings: { configOptions: [{ id: "effort", value: "high" }] },
      },
    },
  ])
    expect(() => harnessForkSource({ ...source, ...patch })).toThrow();
});
test("a copy ends at the last completed turn of the same session, only for Claude Code", () => {
  const forkPoint = { session_id: "s1", message_id: "msg_01" };
  expect(harnessForkPoint({ claude: true, sessionId: "s1", forkPoint })).toBe(
    "msg_01",
  );
  // No completed turn in this session (none yet, or one of an older session).
  for (const point of [
    undefined,
    { session_id: "s0", message_id: "msg_01" },
    { session_id: "s1", message_id: " " },
  ])
    expect(
      harnessForkPoint({ claude: true, sessionId: "s1", forkPoint: point }),
    ).toBeUndefined();
  // Other harnesses take no fork point.
  expect(
    harnessForkPoint({ claude: false, sessionId: "s1", forkPoint }),
  ).toBeUndefined();
});
describe("forkWithoutPartialTurn", () => {
  const forked = { sessionId: "copy" };
  it("with a point, copies up to it whether or not a turn runs", async () => {
    const fork = jest.fn(async () => forked);
    await expect(
      forkWithoutPartialTurn({
        claude: true,
        upToMessageId: "msg_01",
        running: () => true,
        turnMark: () => {
          throw Error("not needed");
        },
        fork,
      }),
    ).resolves.toBe(forked);
    expect(fork).toHaveBeenCalledWith("msg_01");
  });

  it("without a point, refuses while a turn runs", async () => {
    const fork = jest.fn(async () => forked);
    for (const claude of [true, false])
      await expect(
        forkWithoutPartialTurn({
          claude,
          running: () => true,
          turnMark: () => "1:1",
          fork,
        }),
      ).rejects.toThrow(
        claude ? /no completed turn to copy yet/ : /Wait for this agent/,
      );
    expect(fork).not.toHaveBeenCalled();
  });

  it("without a point, fails if a turn started and ended during the fork", async () => {
    let mark = "1:1";
    await expect(
      forkWithoutPartialTurn({
        claude: true,
        running: () => false,
        turnMark: () => mark,
        fork: async () => {
          // A short turn starts and ends while the transcript is copied.
          mark = "2:1";
          return forked;
        },
      }),
    ).rejects.toThrow(/started a turn while it was being copied/);
  });

  it("without a point, copies an idle agent whole", async () => {
    const fork = jest.fn(async () => forked);
    await expect(
      forkWithoutPartialTurn({
        claude: false,
        running: () => false,
        turnMark: () => "1:1",
        fork,
      }),
    ).resolves.toBe(forked);
    expect(fork).toHaveBeenCalledWith(undefined);
  });
});

// SQLite table modules initialize once per process; share one isolated database.
beforeAll(() => initAcpDatabase({ filename: ":memory:" }));
afterAll(() => closeAcpDatabase());
test("configured harness rejects native/unknown/stale clients, without changing submitted runtime", () => {
  const source = request();
  expect(() =>
    assertConfiguredHarnessRuntime(source, source.runtime),
  ).not.toThrow();
  expect(() => assertConfiguredHarnessRuntime({}, source.runtime)).toThrow(
    /reload/,
  );
  expect(() =>
    assertConfiguredHarnessRuntime(source, { kind: "future" }),
  ).toThrow(/runtime/);
  const newer = {
    ...source.runtime!,
    profile: { ...source.runtime!.profile, revision: "new" },
  };
  expect(() => assertConfiguredHarnessRuntime(source, newer)).toThrow(/reload/);
  expect(source.runtime!.profile.revision).toBe("1");
  expect(() => assertConfiguredHarnessRuntime({}, undefined)).not.toThrow();
});
beforeEach(() => {
  process.env.COCALC_ACP_HARNESSES = "1";
  setHarnessLauncher(async () => {
    throw Error("must not launch during admission");
  });
});
afterEach(() => {
  if (original === undefined) delete process.env.COCALC_ACP_HARNESSES;
  else process.env.COCALC_ACP_HARNESSES = original;
  setHarnessLauncher();
  setCodexCredentialAdmissionResolver();
});

test("generic admission snapshots profile and bypasses Codex credentials through SQLite", async () => {
  const resolver = jest.fn();
  setCodexCredentialAdmissionResolver(resolver);
  const source = request();
  source.runtime!.settings = {
    configOptions: [{ id: "model", value: "fast" }],
  };
  const admitted = await pinCodexCredentialAtAdmission(source);
  const job = enqueueAcpJob(admitted);
  source.runtime!.profile.args.push("changed");
  source.runtime!.profile.revision = "2";
  source.runtime!.settings.configOptions![0].value = "deep";
  expect(decodeAcpJobRequest(job)).toMatchObject({
    runtime: {
      profile: { revision: "1", args: [] },
      settings: { configOptions: [{ id: "model", value: "fast" }] },
    },
  });
  expect(resolver).not.toHaveBeenCalled();
});

test("Claude admission pins the exact private credential choice through SQLite", async () => {
  const projectSecret = prepareHarnessRequest(claudeRequest());
  expect(projectSecret.harness_credential).toEqual({
    version: 1,
    provider: "anthropic",
    mode: "project-secret",
  });
  const source = claudeRequest();
  const credentialId = randomUUID();
  source.harness_credential = {
    version: 1,
    provider: "anthropic",
    mode: "account-api-key",
    credentialId,
  };
  const admitted = await pinCodexCredentialAtAdmission(source);
  const job = enqueueAcpJob(admitted);
  source.harness_credential.credentialId = randomUUID();
  expect(decodeAcpJobRequest(job).harness_credential).toEqual({
    version: 1,
    provider: "anthropic",
    mode: "account-api-key",
    credentialId,
  });
  expect(harnessRuntimeKey(admitted)).not.toBe(
    harnessRuntimeKey(projectSecret),
  );
});

test("account API keys remain unavailable to agent-authored turns", () => {
  const source = claudeRequest();
  source.harness_credential = {
    version: 1,
    provider: "anthropic",
    mode: "account-api-key",
    credentialId: randomUUID(),
  };
  source.chat!.agent_message = true;
  source.chat!.agent_rpc_execution = { guidance: false } as any;
  expect(() => prepareHarnessRequest(source)).toThrow(/Agent-authored/);
  const native = { ...source, runtime: undefined, chat: request().chat };
  expect(() => prepareHarnessRequest(native)).toThrow(
    /requires an ACP harness/,
  );
});

test("admitted Agent Network RPC work preserves the selected subscription", () => {
  const source = claudeRequest();
  source.harness_credential = {
    version: 1,
    provider: "anthropic",
    mode: "account-subscription",
    credentialId: randomUUID(),
  };
  source.chat!.agent_message = true;
  source.chat!.agent_rpc_execution = { guidance: false } as any;
  const admitted = prepareHarnessRequest(source);
  expect(admitted.harness_credential).toEqual(source.harness_credential);
  expect(admitted.account_id).toBe(source.account_id);
  delete source.chat!.agent_rpc_execution;
  expect(() => prepareHarnessRequest(source)).toThrow(
    "Claude turns cannot use agent-authored messages outside agent messaging",
  );
});

test("a recovery continuation of an interrupted turn is accepted", () => {
  const source = claudeRequest();
  const parent = randomUUID();
  Object.assign(source, {
    recovery_parent_op_id: parent,
    recovery_reason: "worker stopped",
    recovery_count: 1,
  });
  Object.assign(source.chat!, {
    recovery_parent_op_id: parent,
    recovery_reason: "worker stopped",
    recovery_count: 1,
  });
  const admitted = prepareHarnessRequest(source);
  expect(admitted.recovery_parent_op_id).toBe(parent);
  expect(admitted.chat!.recovery_count).toBe(1);
});

test("rejections name what the harness turn cannot use", () => {
  const source = claudeRequest();
  source.config = { model: "gpt-5" } as any;
  source.runtime_env = { FOO: "1" };
  expect(() => prepareHarnessRequest(source)).toThrow(
    "Claude turns cannot use Codex settings (config), environment overrides (runtime_env)",
  );
  const other = request();
  other.runtime_env = { FOO: "1" };
  expect(() => prepareHarnessRequest(other)).toThrow(
    "ACP agent turns cannot use environment overrides (runtime_env)",
  );
});

test("connector opt-out is pinned at admission and changes the retained runtime key", () => {
  const source = claudeRequest();
  source.harness_credential = {
    version: 1,
    provider: "anthropic",
    mode: "account-subscription",
    credentialId: randomUUID(),
    claudeAiConnectors: false,
  };
  const admitted = prepareHarnessRequest(source);
  expect(admitted.harness_credential).toEqual(source.harness_credential);
  const previousKey = harnessRuntimeKey(admitted);
  source.harness_credential = {
    ...source.harness_credential,
    claudeAiConnectors: true,
  };
  expect(harnessRuntimeKey(prepareHarnessRequest(source))).not.toBe(
    previousKey,
  );
  expect(admitted.harness_credential).toMatchObject({
    claudeAiConnectors: false,
  });
});

test("unconfigured or disabled hosts reject instead of choosing native Codex", () => {
  // On by default; "0" is the operator kill switch.
  process.env.COCALC_ACP_HARNESSES = "0";
  expect(() => prepareHarnessRequest(request())).toThrow(/not enabled/);
  process.env.COCALC_ACP_HARNESSES = "1";
  setHarnessLauncher();
  expect(() => prepareHarnessRequest(request())).toThrow(/not enabled/);
});

test("disabling ACP leaves native admission and stored queued-job cancellation available", async () => {
  const source = request();
  const job = enqueueAcpJob(await pinCodexCredentialAtAdmission(source));
  const snapshot = job.request_json;
  process.env.COCALC_ACP_HARNESSES = "0";

  const native = { ...source, runtime: undefined };
  expect(prepareHarnessRequest(native)).toBe(native);
  expect(() => prepareHarnessRequest(decodeAcpJobRequest(job))).toThrow(
    "not enabled",
  );
  expect(getAcpJobByOpId(job.op_id)).toMatchObject({
    state: "queued",
    request_json: snapshot,
  });
  expect(
    cancelQueuedAcpJob({
      project_id,
      path: job.path,
      user_message_id: job.user_message_id,
      account_id: job.account_id!,
      thread_id: job.thread_id,
    }),
  ).toMatchObject({ state: "canceled", request_json: snapshot });
  expect(decodeAcpJobRequest(getAcpJobByOpId(job.op_id)!)).toMatchObject({
    runtime: source.runtime,
  });
});

test("queued ACP delivery preserves admitted settings and exact existing session", () => {
  const admitted = request();
  admitted.runtime!.settings = { configOptions: [{ id: "model", value: "a" }] };
  const current = request();
  current.runtime!.settings = { configOptions: [{ id: "model", value: "b" }] };
  current.session_id = "created-by-previous-turn";
  expect(queuedAgentSession(admitted, current)).toEqual({
    config: undefined,
    session_id: "created-by-previous-turn",
  });
  admitted.session_id = current.session_id;
  expect(queuedAgentSession(admitted, current).session_id).toBe(
    "created-by-previous-turn",
  );
  expect(admitted.runtime!.settings.configOptions![0].value).toBe("a");
  current.runtime!.profile.revision = "changed";
  expect(() => queuedAgentSession(admitted, current)).toThrow(
    "runtime changed",
  );
  expect(() =>
    queuedAgentSession({ ...admitted, runtime: undefined }, current),
  ).toThrow();
});

test.each([
  [undefined, "", ""],
  ["", "", ""],
  ["", "new-session", "new-session"],
  [undefined, "new-session", "new-session"],
  ["old-session", undefined, "old-session"],
])(
  "queued ACP context %j -> %j resolves to %j",
  (admitted, current, expected) => {
    expect(
      queuedAgentSession(
        { ...request(), session_id: admitted },
        { ...request(), session_id: current },
      ).session_id,
    ).toBe(expected);
  },
);

test.each(["", "replacement-session"])(
  "queued ACP messages pinned before a reset to %j fail closed",
  (current) => {
    expect(() =>
      queuedAgentSession(
        { ...request(), session_id: "old-session" },
        { ...request(), session_id: current },
      ),
    ).toThrow("context was reset or replaced");
  },
);

test.each([
  undefined,
  { paymentSource: "auto" as const },
  { paymentSource: "site-api-key" as const },
  {
    paymentSource: "subscription-credential" as const,
    credentialId: randomUUID(),
  },
])(
  "queued Codex delivery refreshes settings but retains admitted funding (%j)",
  (funding) => {
    const admitted = { ...request(), runtime: undefined, config: funding };
    const current = {
      ...request(),
      runtime: undefined,
      session_id: "current-session",
      config: {
        model: "current-model",
        paymentSource: "subscription-credential" as const,
        credentialId: randomUUID(),
      },
    };
    expect(queuedAgentSession(admitted, current)).toEqual({
      config: {
        model: "current-model",
        paymentSource: funding?.paymentSource,
        credentialId: funding?.credentialId,
      },
      session_id: "current-session",
    });
    expect(current.config.credentialId).toBeDefined();
  },
);

test("generic RPC delivery permits guidance under the execution principal", () => {
  const value = request();
  value.chat!.agent_message = true;
  expect(() => prepareHarnessRequest(value)).toThrow();
  value.chat!.agent_rpc_execution = { guidance: false } as any;
  expect(prepareHarnessRequest(value).chat!.agent_rpc_execution).toEqual({
    guidance: false,
  });
  value.chat!.agent_rpc_execution!.guidance = true;
  expect(prepareHarnessRequest(value).chat!.agent_rpc_execution?.guidance).toBe(
    true,
  );
  value.chat!.agent_rpc_execution!.guidance = false;
  value.chat!.send_mode = "immediate";
  expect(prepareHarnessRequest(value).chat!.send_mode).toBe("immediate");
});

test("unsupported runtime versions and funding fail closed", () => {
  const source = request();
  for (const changes of [
    { runtime: { ...source.runtime, version: 2 } },
    { runtime: { ...source.runtime, kind: "other" } },
    { runtime: null },
    { config: { paymentSource: "auto" } },
    { runtime_env: { KEY: "secret" } },
    { chat: { ...source.chat, project_id: "other" } },
  ])
    expect(() =>
      prepareHarnessRequest({ ...source, ...changes } as any),
    ).toThrow();
});

test("runtime keys separate principals, conversations and profile revisions", () => {
  const source = request();
  const key = harnessRuntimeKey(source);
  for (const change of [
    { account_id: randomUUID() },
    { project_id: randomUUID() },
    { chat: { ...source.chat!, thread_id: "other" } },
    {
      runtime: {
        ...source.runtime!,
        profile: { ...source.runtime!.profile, revision: "2" },
      },
    },
  ])
    expect(harnessRuntimeKey({ ...source, ...change })).not.toBe(key);
  const native = { ...source, runtime: undefined };
  expect(prepareHarnessRequest(native)).toBe(native);
});

test("credential changes retain the profile but require a distinct runtime", () => {
  const source = request();
  const changed = {
    ...source,
    harness_credential: { kind: "project-secret", name: "OTHER_API_KEY" },
  } as AcpRequest;
  expect(harnessProfileKey(changed)).toBe(harnessProfileKey(source));
  expect(harnessRuntimeKey(changed)).not.toBe(harnessRuntimeKey(source));
});

test.each([request, claudeRequest])(
  "directory changes reopen the runtime without changing adapter identity",
  (makeRequest) => {
    const source = makeRequest();
    const changed = {
      ...source,
      runtime: {
        ...source.runtime!,
        profile: { ...source.runtime!.profile, cwd: "/home/user/work" },
      },
    };
    expect(harnessProfileKey(changed)).toBe(harnessProfileKey(source));
    expect(harnessRuntimeKey(changed)).not.toBe(harnessRuntimeKey(source));
    expect(() =>
      assertConfiguredHarnessRuntime(source, changed.runtime),
    ).toThrow();
  },
);

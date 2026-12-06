import {
  prepareChatSend,
  submitChatSend,
  admitPreparedChatSend,
} from "../send";
import { buildThreadConfigRecord } from "../core";
import type { AcpHarnessRuntime } from "@cocalc/util/ai/runtime";
import { CLAUDE_CODE_QUALIFICATION } from "@cocalc/util/ai/qualified-harnesses";

const runtime: AcpHarnessRuntime = {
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
};

test("generic thread metadata round-trips without inventing Codex funding or a session", () => {
  const thread = buildThreadConfigRecord({
    thread_id: "thread",
    updated_by: "account",
    agent_kind: "acp",
    agent_runtime: runtime,
    acp_config: {
      model: "codex",
      sessionId: "legacy",
      paymentSource: "subscription",
    },
  });
  const prepared = prepareChatSend({
    projectId: "project",
    accountId: "account",
    path: "a.chat",
    thread,
    rows: [],
    prompt: "hello",
  });
  expect(prepared.request.runtime).toEqual(runtime);
  expect(prepared.request.config).toBeUndefined();
  expect(prepared.request.session_id).toBeUndefined();
  runtime.profile.args.push("changed-after-admission");
  expect(prepared.request.runtime!.profile.args).toEqual([]);
  runtime.profile.args.pop();
  thread.agent_session_id = "native-pi-session";
  expect(
    prepareChatSend({
      projectId: "project",
      accountId: "account",
      path: "a.chat",
      thread,
      rows: [],
      prompt: "again",
    }).request.session_id,
  ).toBe("native-pi-session");
});

test("a subscription saved in shared thread config is not used to pay", () => {
  for (const paymentSource of ["subscription", "subscription-credential"]) {
    const prepared = prepareChatSend({
      projectId: "project",
      accountId: "account",
      path: "a.chat",
      thread: buildThreadConfigRecord({
        thread_id: "thread",
        updated_by: "account",
        agent_kind: "acp",
        acp_config: {
          model: "gpt-5.4",
          paymentSource: paymentSource as any,
          credentialId: "removed-subscription",
        },
      }),
      rows: [],
      prompt: "hello",
    });
    // Admission resolves the account's own payment selection instead.
    expect(prepared.request.config?.paymentSource).toBe("subscription");
    expect(prepared.request.config).not.toHaveProperty("credentialId");
  }
});

test("a qualified Claude runtime is sent with the revision older hosts accept", () => {
  const claude = {
    version: 1,
    kind: "acp",
    profile: {
      version: 2,
      kind: "acp",
      id: "claude-code",
      revision: CLAUDE_CODE_QUALIFICATION.package.version,
      cwd: "/home/user",
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    },
  } as AcpHarnessRuntime;
  const { request } = prepareChatSend({
    projectId: "project",
    accountId: "account",
    path: "a.chat",
    rows: [],
    prompt: "hello",
    thread: buildThreadConfigRecord({
      thread_id: "thread",
      updated_by: "account",
      agent_kind: "acp",
      agent_runtime: claude,
    }),
  });
  // Hosts on the previous pin accept only 0.93.0 and its superseded versions.
  expect(request.runtime?.profile.revision).toBe(
    CLAUDE_CODE_QUALIFICATION.package.hostCompatibleRevision,
  );
  expect(["0.81.1", "0.85.1", "0.93.0"]).toContain(
    request.runtime?.profile.revision,
  );
});

test("ACP guidance preserves the runtime; unknown runtimes do not fall back to Codex", () => {
  const options = {
    projectId: "project",
    accountId: "account",
    path: "a.chat",
    rows: [],
    prompt: "hello",
    thread: buildThreadConfigRecord({
      thread_id: "thread",
      updated_by: "account",
      agent_kind: "acp",
      agent_runtime: runtime,
    }),
  };
  const guided = prepareChatSend({ ...options, guidance: true }).request;
  expect(guided.runtime).toEqual(runtime);
  expect(guided.config).toBeUndefined();
  expect(guided.harness_credential).toBeUndefined();
  expect(guided.chat.send_mode).toBe("immediate");
  expect(() =>
    prepareChatSend({
      ...options,
      thread: { ...options.thread, agent_runtime: { kind: "future" } as any },
    }),
  ).toThrow(/runtime/);
});

test.each([
  ["", undefined],
  [undefined, "old-session"],
  ["current-session", "current-session"],
])(
  "harness session selection preserves an explicit reset (%s)",
  (persisted, expected) => {
    const thread = buildThreadConfigRecord({
      thread_id: "thread",
      updated_by: "account",
      agent_kind: "acp",
      agent_runtime: runtime,
      agent_session_id: persisted,
    });
    expect(
      prepareChatSend({
        projectId: "project",
        accountId: "account",
        path: "a.chat",
        thread,
        rows: [
          {
            event: "chat",
            thread_id: "thread",
            date: new Date().toISOString(),
            acp_thread_id: "old-session",
          },
        ],
        prompt: "hello",
      }).request.session_id,
    ).toBe(expected);
  },
);

function fixture(guidance = false) {
  const steps: string[] = [];
  const prepared = prepareChatSend({
    projectId: "project",
    accountId: "account",
    path: "/home/user/test.chat",
    thread: {
      event: "chat-thread-config",
      thread_id: "thread",
      agent_kind: "acp",
    } as any,
    rows: [],
    prompt: "Hello",
    guidance,
  });
  const syncdb = {
    set: jest.fn(() => {
      steps.push("set");
    }),
    commit: jest.fn(() => {
      steps.push("commit");
    }),
    save: jest.fn(async () => {
      steps.push("save");
    }),
    save_to_disk: jest.fn(async () => {
      steps.push("disk");
    }),
  };
  const transport = {
    stream: jest.fn(async function* () {
      steps.push("queue");
      yield { type: "status", state: "queued" };
    }),
    steer: jest.fn(async () => {
      steps.push("steer");
      return { ok: true, state: "queued" };
    }),
  };
  return {
    steps,
    prepared,
    syncdb,
    transport: transport as any,
    client: {} as any,
  };
}

test("direct human sends still save the live chat before queue submission", async () => {
  const f = fixture();
  expect(await submitChatSend(f)).toMatchObject({
    state: "accepted",
    guidance: false,
    message_id: f.prepared.message.message_id,
  });
  expect(f.steps).toEqual(["set", "commit", "save", "disk", "queue"]);
});

test("direct guidance retains the steer path after persistence", async () => {
  const f = fixture(true);
  expect(await submitChatSend(f)).toMatchObject({
    state: "accepted",
    guidance: true,
  });
  expect(f.steps).toEqual(["set", "commit", "save", "disk", "steer"]);
});

test("queue-only admission never saves or rewrites chat", async () => {
  const f = fixture();
  await expect(admitPreparedChatSend(f)).resolves.toEqual({ state: "queued" });
  expect(f.steps).toEqual(["queue"]);
});

test("admission says whether guidance joined the running turn", async () => {
  const f = fixture(true);
  f.transport.steer.mockResolvedValueOnce({ ok: true, state: "steered" });
  await expect(admitPreparedChatSend(f)).resolves.toEqual({ state: "steered" });
  // No running turn to join: a turn of its own.
  await expect(admitPreparedChatSend(f)).resolves.toEqual({ state: "queued" });
});

test("failed chat persistence does not attempt admission", async () => {
  const f = fixture();
  f.syncdb.save.mockRejectedValueOnce(new Error("offline"));
  await expect(submitChatSend(f)).rejects.toThrow("offline");
  expect(f.transport.stream).not.toHaveBeenCalled();
});

test("missing queue acknowledgement is explicit uncertainty", async () => {
  const f = fixture();
  f.transport.stream.mockImplementationOnce(async function* () {});
  await expect(submitChatSend(f)).rejects.toThrow(
    "submission was not confirmed",
  );
});

test("a Context cleared line ends session inference; Codex is keyed by the line", () => {
  const thread = buildThreadConfigRecord({
    thread_id: "thread",
    updated_by: "account",
    agent_kind: "acp",
    acp_config: { model: "gpt-5.5" },
  });
  const row = (date: string, extra: Record<string, unknown>) => ({
    event: "chat",
    thread_id: "thread",
    date,
    ...extra,
  });
  const before = [
    row("2026-10-04T00:00:00.000Z", {
      message_id: "a",
      acp_thread_id: "old-codex-session",
    }),
  ];
  const send = (rows: any[]) =>
    prepareChatSend({
      projectId: "project",
      accountId: "account",
      path: "a.chat",
      thread,
      rows,
      prompt: "hello",
    }).request;
  expect(send(before).session_id).toBe("old-codex-session");
  expect(send(before).chat.context_generation).toBe("");
  const after = send([
    ...before,
    row("2026-10-04T00:01:00.000Z", {
      message_id: "cleared",
      acp_context_cleared: true,
    }),
  ]);
  expect(after.session_id).toBe("cleared");
  // The hub uses this to spot a session chosen before a later clear.
  expect(after.chat.context_generation).toBe("cleared");
});

test("a clear outlives its archived line, and old-context sessions do not count", () => {
  const row = (date: string, extra: Record<string, unknown>) => ({
    event: "chat",
    thread_id: "thread",
    date,
    ...extra,
  });
  // Rotation archived the "Context cleared" line but kept the thread root,
  // which still names the old session.
  const rows = [
    row("2026-10-04T00:00:00.000Z", {
      message_id: "root",
      acp_thread_id: "old-codex-session",
    }),
  ];
  const send = (config: Record<string, unknown>) =>
    prepareChatSend({
      projectId: "project",
      accountId: "account",
      path: "a.chat",
      thread: {
        ...buildThreadConfigRecord({
          thread_id: "thread",
          updated_by: "account",
          agent_kind: "acp",
          acp_config: { model: "gpt-5.5" },
        }),
        ...config,
      },
      rows,
      prompt: "hello",
    }).request;
  const cleared = {
    context_generation: "cleared",
    context_cleared_at: "2026-10-04T00:01:00.000Z",
  };
  expect(send(cleared).session_id).toBe("cleared");
  expect(send(cleared).chat.context_generation).toBe("cleared");
  // A turn from before the clear saved its session, and that change merged.
  const merged = {
    ...cleared,
    acp_config: { model: "gpt-5.5", sessionId: "old-codex-session" },
    agent_session_generation: "",
  };
  expect(send(merged).session_id).toBe("cleared");
  expect(send(merged).config?.sessionId).toBeUndefined();
  // Saved in the current context: resumed.
  expect(
    send({ ...merged, agent_session_generation: "cleared" }).session_id,
  ).toBe("old-codex-session");
});

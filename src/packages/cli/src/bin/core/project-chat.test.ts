import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { Command } from "commander";
import { registerProjectChatCommands } from "../commands/project/chat";
import {
  mergeThreadConfigRecord,
  resolveArtifactMessage,
  createProjectChatOps,
} from "./project-chat";

test("artifact writes require opt-in before opening a live document", async () => {
  let opened = false;
  const ops = createProjectChatOps({
    readAccountSettings: async () => ({}),
    resolveProjectConatClient: async () => {
      opened = true;
      throw Error("unexpected project connection");
    },
  });
  await assert.rejects(
    ops.projectChatArtifactData({
      ctx: {},
      path: "x.chat",
      threadId: "thread",
      action: "create",
    }),
    /experimental opt-in/,
  );
  assert.equal(opened, false);
});

test("artifact context resolves an exact producing row, never the newest row", () => {
  const row = {
    event: "chat",
    thread_id: "t",
    message_id: "m",
    date: "2026-09-09T00:00:00.000Z",
  };
  assert.equal(
    resolveArtifactMessage(
      [row, { ...row, message_id: "new", date: "2026-09-09T01:00:00Z" }],
      "t",
      row.date,
    ),
    "m",
  );
  assert.throws(
    () => resolveArtifactMessage([row], "other", row.date),
    /missing/,
  );
  assert.throws(
    () => resolveArtifactMessage([row, row], "t", row.date),
    /ambiguous/,
  );
  assert.throws(
    () => resolveArtifactMessage([row], "t", "bad"),
    /valid message date/,
  );
});

test("mergeThreadConfigRecord preserves unrelated thread metadata while updating settings", () => {
  const merged = mergeThreadConfigRecord({
    existing: {
      event: "chat-thread-config",
      sender_id: "__thread_config__:thread-1",
      date: "1970-01-01T00:00:00.000Z",
      thread_id: "thread-1",
      name: "Agent thread",
      agent_kind: "acp",
      agent_mode: "interactive",
      acp_config: { model: "gpt-5.4", reasoning: "high" } as any,
      updated_at: "2026-03-16T00:00:00.000Z",
      updated_by: "old-account",
      schema_version: 2,
    },
    threadId: "thread-1",
    accountId: "new-account",
    patch: {
      agent_mode: "single_turn",
    },
  });

  assert.equal(merged.thread_id, "thread-1");
  assert.equal(merged.name, "Agent thread");
  assert.equal(merged.agent_kind, "acp");
  assert.equal(merged.agent_mode, "single_turn");
  assert.deepEqual(merged.acp_config, { model: "gpt-5.4", reasoning: "high" });
  assert.equal(merged.updated_by, "new-account");
});

function fakeChatFile(
  rows: any[],
  opts: { later?: any[]; failSave?: string; failDisk?: string } = {},
) {
  const calls: { op: string; value: any }[] = [];
  let reads = 0;
  const syncdb = {
    get: () => (reads++ === 0 ? rows : (opts.later ?? rows)),
    set: (value: any) => calls.push({ op: "set", value }),
    delete: (value: any) => calls.push({ op: "delete", value }),
    commit: () => calls.push({ op: "commit", value: null }),
    save: async () => {
      calls.push({ op: "save", value: null });
      if (opts.failSave) throw Error(opts.failSave);
    },
    save_to_disk: async () => {
      calls.push({ op: "save_to_disk", value: null });
      if (opts.failDisk) throw Error(opts.failDisk);
    },
  };
  const server = require("@cocalc/chat/server");
  const acquire = mock.method(server, "acquireChatSyncDB", async () => syncdb);
  const release = mock.method(server, "releaseChatSyncDB", async () => {});
  const ops = createProjectChatOps({
    readAccountSettings: async () => ({}),
    resolveProjectConatClient: async () => ({
      project: { project_id: "p1", title: "P", host_id: null },
      client: {},
    }),
  });
  return {
    ops,
    calls,
    restore: () => {
      acquire.mock.restore();
      release.mock.restore();
    },
  };
}

function claudeRow(threadId: string, extra: Record<string, unknown> = {}) {
  return {
    event: "chat-thread-config",
    sender_id: `__thread_config__:${threadId}`,
    date: "1970-01-01T00:00:00.000Z",
    thread_id: threadId,
    name: `Agent ${threadId}`,
    agent_kind: "acp",
    agent_runtime: {
      version: 1,
      kind: "acp",
      profile: {
        version: 2,
        kind: "acp",
        id: "claude-code",
        revision: "0.93.0",
        cwd: "/home/user",
        executionPolicy: "full-access",
        credentialMode: "project-managed",
      },
      settings: { configOptions: [{ id: "model", value: "opus" }] },
    },
    agent_runtime_controls: {
      profile: {
        version: 2,
        kind: "acp",
        id: "claude-code",
        revision: "0.119.0",
        cwd: "/home/user",
        executionPolicy: "full-access",
        credentialMode: "project-managed",
      },
      controls: {
        configOptions: [
          {
            id: "model",
            currentValue: "opus",
            options: [
              { value: "opus", name: "Opus 5.5" },
              { value: "sonnet", name: "Sonnet 5.5" },
            ],
          },
        ],
      },
    },
    thread_color: "blue",
    updated_at: "2026-12-01T00:00:00.000Z",
    updated_by: "someone",
    schema_version: 2,
    ...extra,
  };
}

test("set-model preview writes nothing and reports one line per thread", async () => {
  const rows = [
    claudeRow("a"),
    claudeRow("b"),
    { event: "chat-thread-state", thread_id: "b", state: "running" },
    claudeRow("c", { archived: true }),
  ];
  const f = fakeChatFile(rows);
  try {
    const result: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      from: "Opus 5.5",
      to: "sonnet",
    });
    assert.equal(result.commit, false);
    assert.deepEqual(
      result.threads.map((t: any) => [t.thread_id, t.action]),
      [
        ["a", "would-set"],
        ["b", "skip"],
        ["c", "skip"],
      ],
    );
    assert.match(result.threads[1].reason, /running or queued/);
    assert.equal(result.threads[2].reason, "archived");
    assert.equal(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

test("set-model --commit replaces only the changed thread's config row, keeping its other fields", async () => {
  const rows = [claudeRow("a"), claudeRow("b")];
  const f = fakeChatFile(rows);
  try {
    const result: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      threadIds: ["a", "missing"],
      to: "sonnet",
      commit: true,
    });
    assert.deepEqual(
      result.threads.map((t: any) => [t.thread_id, t.action, t.reason ?? null]),
      [
        ["a", "set", null],
        ["missing", "skip", "thread not found"],
      ],
    );
    assert.deepEqual(
      f.calls.map((c) => c.op),
      ["delete", "set", "commit", "save", "save_to_disk"],
    );
    assert.deepEqual(f.calls[0].value, {
      event: "chat-thread-config",
      thread_id: "a",
    });
    const written = f.calls[1].value;
    assert.equal(written.thread_id, "a");
    assert.equal(written.name, "Agent a");
    assert.equal(written.thread_color, "blue");
    assert.deepEqual(
      written.agent_runtime_controls,
      rows[0].agent_runtime_controls,
    );
    assert.deepEqual(written.agent_runtime.settings.configOptions, [
      { id: "model", value: "sonnet" },
    ]);
    assert.equal(written.updated_by, "actor");
    assert.notEqual(written.updated_at, rows[0].updated_at);
  } finally {
    f.restore();
  }
});

test("set-model --commit with nothing to change writes nothing; host-busy threads are skipped", async () => {
  const f = fakeChatFile([claudeRow("a"), claudeRow("b")]);
  try {
    const result: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      from: "opus",
      to: "opus",
      commit: true,
      busyThreadIds: ["b"],
    });
    assert.deepEqual(
      result.threads.map((t: any) => t.action),
      ["unchanged", "unchanged"],
    );
    const busy: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      from: "opus",
      to: "sonnet",
      busyThreadIds: ["b"],
    });
    assert.deepEqual(
      busy.threads.map((t: any) => [t.thread_id, t.action]),
      [
        ["a", "would-set"],
        ["b", "skip"],
      ],
    );
    assert.match(busy.threads[1].reason, /host reports a running/);
    assert.equal(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

test("set-model: a named archived thread is changed only when named explicitly", async () => {
  const rows = [claudeRow("a", { archived: true })];
  const f = fakeChatFile(rows);
  try {
    const implicit: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      threadIds: ["a"],
      to: "sonnet",
      commit: true,
    });
    assert.deepEqual(
      implicit.threads.map((t: any) => [t.action, t.reason]),
      [["skip", "archived"]],
    );
    assert.equal(f.calls.length, 0);
    const named: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      threadIds: ["a"],
      explicit: true,
      to: "sonnet",
      commit: true,
    });
    assert.equal(named.threads[0].action, "set");
  } finally {
    f.restore();
  }
});

test("set-model: a thread that changed before the write is planned again, not written", async () => {
  const rows = [claudeRow("a")];
  const later = [
    ...rows,
    { event: "chat-thread-state", thread_id: "a", state: "running" },
  ];
  const f = fakeChatFile(rows, { later });
  try {
    const result: any = await f.ops.projectChatThreadSetModelData({
      ctx: { accountId: "actor" },
      path: "agents.chat",
      threadIds: ["a"],
      explicit: true,
      to: "sonnet",
      commit: true,
    });
    assert.equal(result.threads[0].action, "skip");
    assert.match(
      result.threads[0].reason,
      /changed while preparing: a turn is running/,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

test("set-model: save failures are errors, not skips; updated_by falls back", async () => {
  for (const [opts, pattern] of [
    [{ failSave: "offline" }, /^not saved: offline/],
    [
      { failDisk: "disk full" },
      /saved to the live document but not to disk: disk full/,
    ],
  ] as const) {
    const f = fakeChatFile([claudeRow("a")], opts);
    try {
      const result: any = await f.ops.projectChatThreadSetModelData({
        ctx: {},
        path: "agents.chat",
        threadIds: ["a"],
        explicit: true,
        to: "sonnet",
        commit: true,
      });
      assert.match(result.error, pattern);
      assert.equal(result.threads[0].action, "error");
      assert.match(result.threads[0].reason, pattern);
      assert.equal(
        f.calls.find((c) => c.op === "set")!.value.updated_by,
        "someone",
      );
    } finally {
      f.restore();
    }
  }
});

test("set-model --agents --commit through the real writer skips archived and unavailable agents", async () => {
  const rows = [
    claudeRow("live"),
    claudeRow("old", { archived: true }),
    claudeRow("gone"),
  ];
  const f = fakeChatFile(rows);
  let output: any;
  const program = new Command();
  program.exitOverride();
  registerProjectChatCommands(program.command("project"), {
    withContext: async (
      _c: Command,
      _n: string,
      action: (ctx: any) => unknown,
    ) => {
      output = await action({
        accountId: "actor",
        hub: {
          agent: {
            listNamedAgents: async () => ({
              agents: ["live", "old", "gone"].map((thread_id) => ({
                endpoint: { project_id: "p1", agent_id: thread_id },
                path: "agents.chat",
                thread_id,
                available: thread_id !== "gone",
              })),
            }),
          },
        },
      });
    },
    projectChatThreadSetModelData: f.ops.projectChatThreadSetModelData,
  } as any);
  try {
    await program.parseAsync(
      [
        "project",
        "chat",
        "thread",
        "set-model",
        "--agents",
        "--from",
        "opus",
        "--to",
        "sonnet",
        "--commit",
      ],
      { from: "user" },
    );
    assert.deepEqual(
      output.map((t: any) => [t.thread_id, t.action, t.reason ?? null]),
      [
        ["gone", "skip", "the agent is not available"],
        ["live", "set", null],
        ["old", "skip", "archived"],
      ],
    );
    const sets = f.calls.filter((c) => c.op === "set");
    assert.deepEqual(
      sets.map((c) => c.value.thread_id),
      ["live"],
    );
  } finally {
    f.restore();
  }
});

import assert from "node:assert/strict";
import test, { mock } from "node:test";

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

function fakeChatFile(rows: any[]) {
  const calls: { op: string; value: any }[] = [];
  const syncdb = {
    get: () => rows,
    set: (value: any) => calls.push({ op: "set", value }),
    delete: (value: any) => calls.push({ op: "delete", value }),
    commit: () => calls.push({ op: "commit", value: null }),
    save: async () => {
      calls.push({ op: "save", value: null });
    },
    save_to_disk: async () => {
      calls.push({ op: "save_to_disk", value: null });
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

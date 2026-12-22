import assert from "node:assert/strict";
import test from "node:test";

import {
  matchesFrom,
  planThreadModelChange,
  threadHasActiveTurn,
  threadModelInfo,
} from "./thread-model";

const CLAUDE_PROFILE = {
  version: 2,
  kind: "acp",
  id: "claude-code",
  revision: "0.93.0",
  cwd: "/home/user",
  executionPolicy: "full-access",
  credentialMode: "project-managed",
};

function claudeThread(saved = "opus", reported = "opus", name = "Opus 5.5") {
  return {
    event: "chat-thread-config",
    thread_id: "c1",
    name: "Reviewer",
    agent_kind: "acp",
    agent_runtime: {
      version: 1,
      kind: "acp",
      profile: CLAUDE_PROFILE,
      settings: {
        configOptions: [
          { id: "model", value: saved },
          { id: "effort", value: "high" },
        ],
      },
    },
    // The envelope the host stores (harness-agent publishControls ->
    // patchThreadConfig): its own pinned profile plus the reported controls.
    agent_runtime_controls: {
      profile: { ...CLAUDE_PROFILE, revision: "0.119.0" },
      controls: {
        configOptions: [
          {
            id: "model",
            currentValue: reported,
            options: [
              { value: "opus", name },
              { value: "sonnet", name: "Sonnet 5.5" },
              { value: "haiku", name: "Haiku 5.5" },
            ],
          },
        ],
      },
    },
  };
}

function codexThread(model = "gpt-5.5") {
  return {
    event: "chat-thread-config",
    thread_id: "x1",
    name: "Builder",
    agent_kind: "acp",
    agent_model: model,
    acp_config: { model, reasoning: "high", sessionId: "s" },
  };
}

test("Claude Code: saved choice, reported model and its name, offered values", () => {
  assert.deepEqual(threadModelInfo(claudeThread()), {
    kind: "claude-code",
    saved: "opus",
    reported: "opus",
    reported_name: "Opus 5.5",
    offered: ["opus", "sonnet", "haiku"],
  });
  assert.deepEqual(threadModelInfo(codexThread()), {
    kind: "codex",
    saved: "gpt-5.5",
  });
  assert.deepEqual(threadModelInfo({ thread_id: "n" }), { kind: "none" });
});

test("--from matches the saved value, the reported value or its display name", () => {
  const info = threadModelInfo(claudeThread());
  assert.equal(matchesFrom(info, "opus"), true);
  assert.equal(matchesFrom(info, "opus 5.5"), true);
  assert.equal(matchesFrom(info, "sonnet"), false);
});

test("Claude Code: set writes only the model option, keeps the others", () => {
  const row = claudeThread();
  const plan = planThreadModelChange({ row, rows: [row], to: "sonnet" });
  assert.equal(plan.action, "set");
  assert.equal(plan.to, "sonnet");
  const runtime: any = plan.patch!.agent_runtime;
  assert.deepEqual(runtime.settings.configOptions, [
    { id: "effort", value: "high" },
    { id: "model", value: "sonnet" },
  ]);
  assert.equal(runtime.profile.id, "claude-code");
  // Other thread fields are not part of the patch.
  assert.deepEqual(Object.keys(plan.patch!), ["agent_runtime"]);
});

test("Claude Code: an alias already saved is unchanged (it follows the harness)", () => {
  const row = claudeThread();
  const plan = planThreadModelChange({
    row,
    rows: [row],
    from: "Opus 5.5",
    to: "opus",
  });
  assert.equal(plan.action, "unchanged");
  assert.equal(plan.reported_name, "Opus 5.5");
  assert.match(plan.reason!, /reported name is from its last turn/);
  assert.equal(plan.patch, undefined);
});

test("Claude Code: a value the host does not offer is refused", () => {
  const row = claudeThread();
  const plan = planThreadModelChange({
    row,
    rows: [row],
    to: "claude-opus-9",
  });
  assert.equal(plan.action, "skip");
  assert.match(
    plan.reason!,
    /not offered by its host \(offered: opus, sonnet, haiku\)/,
  );
  const unreported = { ...row, agent_runtime_controls: undefined };
  assert.match(
    planThreadModelChange({ row: unreported, rows: [unreported], to: "opus" })
      .reason!,
    /has not reported its model list/,
  );
});

test("Codex: set validates against the current Codex models", () => {
  const row = codexThread();
  const plan = planThreadModelChange({ row, rows: [row], to: "gpt-5.6" });
  assert.equal(plan.action, "set");
  assert.equal(plan.to, "gpt-5.6-sol");
  assert.deepEqual(plan.patch, {
    acp_config: { model: "gpt-5.6-sol", reasoning: "high", sessionId: "s" },
    agent_model: "gpt-5.6-sol",
  });
  const bad = planThreadModelChange({ row, rows: [row], to: "gpt-4" });
  assert.equal(bad.action, "skip");
  assert.match(bad.reason!, /not a current Codex model/);
});

test("a running or queued turn is skipped", () => {
  const row = codexThread();
  for (const busy of [
    { event: "chat", thread_id: "x1", generating: true },
    { event: "chat-thread-state", thread_id: "x1", state: "running" },
    { event: "chat-thread-state", thread_id: "x1", state: "queued" },
  ]) {
    assert.equal(threadHasActiveTurn([row, busy], "x1"), true);
    const plan = planThreadModelChange({
      row,
      rows: [row, busy],
      to: "gpt-5.6-sol",
    });
    assert.equal(plan.action, "skip");
    assert.match(plan.reason!, /running or queued/);
  }
  assert.equal(
    threadHasActiveTurn(
      [row, { event: "chat-thread-state", thread_id: "x1", state: "complete" }],
      "x1",
    ),
    false,
  );
});

test("--from that does not match, other harnesses and non-agents are skipped", () => {
  const row = codexThread();
  assert.match(
    planThreadModelChange({ row, rows: [row], from: "opus", to: "gpt-5.6" })
      .reason!,
    /does not match --from/,
  );
  const other = {
    ...claudeThread(),
    agent_runtime: {
      ...claudeThread().agent_runtime,
      profile: { version: 1, id: "gemini", command: "gemini" },
    },
  };
  assert.match(
    planThreadModelChange({ row: other, rows: [other], to: "opus" }).reason!,
    /only Claude Code and Codex/,
  );
  assert.match(
    planThreadModelChange({ row: { thread_id: "n" }, rows: [], to: "opus" })
      .reason!,
    /not an agent thread/,
  );
});

test("Claude Code: a saved runtime that does not parse is skipped, not fatal", () => {
  const row: any = claudeThread();
  row.agent_runtime = {
    ...row.agent_runtime,
    profile: { ...row.agent_runtime.profile, executionPolicy: "sandboxed" },
  };
  const plan = planThreadModelChange({ row, rows: [row], to: "sonnet" });
  assert.equal(plan.action, "skip");
  assert.match(plan.reason!, /saved runtime is not valid here/);
});

test("Claude Code: controls reported for another harness do not apply", () => {
  const row: any = claudeThread();
  row.agent_runtime_controls = {
    ...row.agent_runtime_controls,
    profile: { ...row.agent_runtime_controls.profile, id: "other-harness" },
  };
  const info = threadModelInfo(row);
  assert.equal(info.offered, undefined);
  assert.equal(info.reported_name, undefined);
  assert.match(
    planThreadModelChange({ row, rows: [row], to: "sonnet" }).reason!,
    /has not reported its model list/,
  );
  // A flat (non-envelope) controls object is not read as the envelope.
  const flat: any = claudeThread();
  flat.agent_runtime_controls = flat.agent_runtime_controls.controls;
  assert.equal(threadModelInfo(flat).offered, undefined);
});

test("an old reported name with a saved alias: found by --from, reported unchanged", () => {
  const row = claudeThread("opus", "opus", "Opus 5.5");
  const plan = planThreadModelChange({
    row,
    rows: [row],
    from: "Opus 5.5",
    to: "opus",
  });
  assert.equal(plan.action, "unchanged");
  assert.equal(plan.saved, "opus");
  assert.equal(plan.reported_name, "Opus 5.5");
});

test("Codex: a saved reasoning level the new model does not offer is refused", () => {
  const row: any = codexThread("gpt-5.6-sol");
  row.acp_config.reasoning = "ultra";
  const plan = planThreadModelChange({ row, rows: [row], to: "gpt-5.6-luna" });
  assert.equal(plan.action, "skip");
  assert.match(
    plan.reason!,
    /reasoning level ultra is not offered by gpt-5.6-luna/,
  );
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import {
  AGENT_SEND_NOT_SUBMITTED,
  agentRpcInspectSummary,
  agentRpcWithdrawSummary,
  agentSendExitCode,
  agentSendSummary,
  sendAgentMessage,
} from "./agent-send";
import { agentRpcErrorCause } from "./agent-rpc-cause";
import { emitError } from "./cli-output";
import {
  agentRecipientSetupError,
  parseAgentRecipientSetup,
} from "@cocalc/conat/agents/rpc";

const target = { project_id: randomUUID(), agent_id: randomUUID() };
const base = {
  version: 3 as const,
  attempt_id: randomUUID(),
  agent_network_id: randomUUID(),
  target,
  observed_at: Date.now(),
};
const sent = (outcome: any) => ({
  outcome: { ...base, ...outcome },
  target_name: "reviewer",
  project_title: "Support",
  agent_network_title: "cocalc",
});

test("the summary says what happened and where a reply arrives", () => {
  const accepted = agentSendSummary(
    sent({ outcome: "accepted", chat_effect: "saved" }),
  );
  assert.match(
    accepted,
    /^Delivered to @reviewer \(Support\) via Agent Network "cocalc"/,
  );
  assert.match(accepted, /not finished/);
  assert.match(accepted, /new message in your thread/);
  assert.match(
    agentSendSummary(
      sent({
        outcome: "accepted",
        operation: { id: "x", disposition: "queued" },
      }),
    ),
    /queued behind their current work/,
  );
  assert.match(
    agentSendSummary(
      sent({
        outcome: "rejected",
        reason: "Project is stopped",
        chat_effect: "none",
      }),
    ),
    /^Not delivered to @reviewer .*: Project is stopped\. Nothing was saved\.$/,
  );
  const unknown = agentSendSummary(
    sent({ outcome: "unknown", reason: "timeout" }),
  );
  // Its first word says it: never mistaken for "Delivered".
  assert.match(unknown, /^UNCONFIRMED: delivery to @reviewer .*\(timeout\)/);
  assert.match(unknown, /do not resend automatically/);
  assert.ok(unknown.includes(`agent rpc inspect ${base.attempt_id}`));
  assert.ok(unknown.includes(`--to-agent ${target.agent_id}`));
});

test("exit codes distinguish accepted, rejected and unknown", () => {
  assert.equal(agentSendExitCode("accepted"), 0);
  assert.equal(agentSendExitCode("rejected"), 2);
  assert.equal(agentSendExitCode("unknown"), 3);
});

test("a busy rejection says it is safe to send again; others do not", () => {
  for (const code of [
    "host_overloaded",
    "project_overloaded",
    "rpc_admission_capacity",
  ])
    assert.match(
      agentSendSummary(
        sent({ outcome: "rejected", code, reason: code, chat_effect: "none" }),
      ),
      /Nothing was saved\. Busy, so it is safe to send again after a few seconds \(retryable\)\.$/,
    );
  assert.doesNotMatch(
    agentSendSummary(
      sent({
        outcome: "rejected",
        code: "autostart_disabled",
        chat_effect: "none",
      }),
    ),
    /retryable/,
  );
  assert.doesNotMatch(
    agentSendSummary(sent({ outcome: "unknown", code: "host_overloaded" })),
    /retryable|safe to send again/,
  );
});

test("external inboxes and external senders get accurate summaries", () => {
  const external = {
    kind: "external" as const,
    account_id: randomUUID(),
    agent_id: randomUUID(),
    installation_id: randomUUID(),
  };
  const inbox = agentSendSummary({
    ...sent({ outcome: "accepted", chat_effect: "saved" }),
    outcome: {
      ...base,
      target: external,
      outcome: "accepted",
      chat_effect: "saved",
    },
  } as any);
  assert.match(inbox, /saved in their external inbox\. No turn starts/);
  assert.doesNotMatch(inbox, /turn was started/);
  const unknown = agentSendSummary({
    ...sent({ outcome: "unknown", reason: "timeout" }),
    external_agent: "laptop",
  });
  assert.ok(unknown.includes('--external-agent "laptop".'));
});

test("a recipient with nothing to pay for turns gives a sentence to relay", () => {
  const setup = parseAgentRecipientSetup(
    agentRecipientSetupError("codex-connection"),
  );
  assert.equal(setup?.need, "codex-connection");
  const summary = agentSendSummary(
    sent({
      outcome: "rejected",
      code: "execution_not_allowed",
      reason: setup!.reason,
      chat_effect: "saved",
    }),
  );
  assert.match(
    summary,
    /^Not delivered to @reviewer \(Support\) via Agent Network "cocalc": the recipient agent has no ChatGPT plan or OpenAI API key connected/,
  );
  assert.match(summary, /choose Connect in its thread/);
  assert.match(summary, /saved in their thread, but no turn started\.$/);
});

test("agent rpc inspect says where the turn is when the recipient knows", () => {
  assert.equal(
    agentRpcInspectSummary({
      ...base,
      outcome: "accepted",
      turn: { state: "queued", queued_at: Date.parse("2026-10-19T05:00:00Z") },
    }),
    "Queued since 2026-10-19T05:00:00.000Z; it has not started.",
  );
  // Otherwise what the receipt says, without inviting a resend.
  assert.match(
    agentRpcInspectSummary({ ...base, outcome: "accepted" }),
    /^Admitted; the recipient's host has no record of its turn/,
  );
  assert.match(
    agentRpcInspectSummary({
      ...base,
      outcome: "unknown",
      reason: "No retained acceptance evidence",
    }),
    /do not resend automatically/,
  );
});

test("a withdrawal says whether an earlier attempt may already have acted", () => {
  const accepted = { ...base, outcome: "accepted" as const };
  assert.match(
    agentRpcWithdrawSummary(accepted),
    /^Withdrawn: the recipient will not run it/,
  );
  // Held after it started (a usage limit): only its continuation stops.
  const held = (tool_ran?: boolean) =>
    agentRpcWithdrawSummary({
      ...accepted,
      turn: {
        state: "ended",
        queued_at: Date.now() - 60_000,
        started_at: Date.now() - 50_000,
        ...(tool_ran !== undefined ? { tool_ran } : {}),
      },
    } as any);
  assert.match(
    held(true),
    /will not resume.*may have run tools: check what it did/,
  );
  assert.match(held(), /may have run tools/);
  assert.match(held(false), /it ran no tools/);
});

test("agent rpc inspect says whether an external member has read it", () => {
  const external = {
    kind: "external" as const,
    account_id: randomUUID(),
    agent_id: randomUUID(),
    installation_id: randomUUID(),
  };
  const inspected = (inbox: any) =>
    agentRpcInspectSummary({
      ...base,
      target: external,
      outcome: "accepted",
      inbox,
    });
  assert.match(
    inspected({
      state: "pending",
      created_at: "2026-10-23T10:00:00.000Z",
      expires_at: "2026-10-30T10:00:00.000Z",
    }),
    /^Not read yet: .* until 2026-10-30T10:00:00.000Z/,
  );
  assert.match(
    inspected({
      state: "acknowledged",
      created_at: "2026-10-23T10:00:00.000Z",
      expires_at: "2026-10-30T10:00:00.000Z",
      acknowledged_at: "2026-10-23T11:00:00.000Z",
    }),
    /^Read: .* at 2026-10-23T11:00:00.000Z/,
  );
});

test("an unknown outcome to an external member also says how to inspect it", () => {
  const external = {
    kind: "external" as const,
    account_id: randomUUID(),
    agent_id: randomUUID(),
    installation_id: randomUUID(),
  };
  const summary = agentSendSummary({
    ...sent({ outcome: "unknown", reason: "deadline" }),
    outcome: { ...base, target: external, outcome: "unknown", reason: "x" },
    external_agent: "ops",
  } as any);
  assert.ok(summary.includes(`cocalc agent rpc inspect ${base.attempt_id}`));
  assert.ok(summary.includes(`--target-account ${external.account_id}`));
  assert.ok(
    summary.includes(`--target-installation ${external.installation_id}`),
  );
  assert.ok(summary.includes(`--external-agent "ops"`));
});

test("the cause of a missing answer is one short line, with its code", () => {
  assert.equal(
    agentRpcErrorCause(Object.assign(new Error("timeout"), { code: 408 })),
    "timeout [408]",
  );
  assert.equal(agentRpcErrorCause(new Error("a\n  b")), "a b");
  assert.equal(agentRpcErrorCause(new Error("")), "no error message");
  // a URL keeps only its origin and path, never its query or userinfo
  const withUrl = agentRpcErrorCause(
    new Error(
      "xhr poll error at wss://u:pw@hub.example/conat/?token=SECRET&x=1 (closed)",
    ),
  );
  assert.equal(withUrl, "xhr poll error at wss://hub.example/conat/ (closed)");
  assert.doesNotMatch(withUrl, /SECRET|pw@/);
  const long = agentRpcErrorCause(new Error("x".repeat(500)));
  assert.equal(long.length, 160);
});

function stubIdentity(handler: (request: any) => Promise<unknown>): () => void {
  const stub = mock.method(
    require("./agent-message"),
    "sendIdentityMessage",
    handler,
  );
  return () => stub.mock.restore();
}

const registered = {
  peers: [
    {
      member: {
        kind: "registered",
        name: "reviewer",
        endpoint: target,
        project_title: "Support",
      },
      networks: [
        {
          agent_network_id: base.agent_network_id,
          title: "cocalc",
          delivery_mode: "live",
        },
      ],
    },
  ],
};

test("a send that fails before submission says nothing was sent", async () => {
  // no recipient at all
  const missing = await sendAgentMessage({ body: "x" }).catch((e) => e);
  assert.equal(missing.code, AGENT_SEND_NOT_SUBMITTED);
  assert.equal(missing.cli_details.submitted, false);
  assert.equal(missing.cli_details.outcome, "rejected");
  assert.equal(missing.cli_details.chat_effect, "none");
  assert.match(missing.message, /exactly one recipient/);
  // the destinations lookup fails: still before submission, its code kept
  const restore = stubIdentity(async () => {
    throw Object.assign(new Error("hub unreachable"), { code: "ECONNREFUSED" });
  });
  try {
    const attempt_id = randomUUID();
    const err = await sendAgentMessage({
      body: "x",
      toAgent: target.agent_id,
      agentNetwork: "cocalc",
      attemptId: attempt_id,
    }).catch((e) => e);
    assert.equal(err.code, AGENT_SEND_NOT_SUBMITTED);
    assert.equal(err.cli_details.attempt_id, attempt_id);
    assert.equal(err.cli_details.cause_code, "ECONNREFUSED");
  } finally {
    restore();
  }
});

test("an error once the message is being submitted is unknown, never not submitted", async () => {
  const stderr = mock.method(process.stderr, "write", () => true);
  const restore = stubIdentity(async (request) => {
    if (request.action === "destinations") return registered;
    throw new Error("transport broke after submission");
  });
  try {
    const sent = await sendAgentMessage({
      body: "x",
      toAgent: target.agent_id,
      agentNetwork: "cocalc",
    });
    // the indeterminate contract: unknown (exit 3), with the cause and how
    // to inspect, never "nothing was sent"
    assert.equal(sent.outcome.outcome, "unknown");
    assert.equal(agentSendExitCode(sent.outcome.outcome), 3);
    assert.match(sent.outcome.reason ?? "", /transport broke after submission/);
    assert.match(agentSendSummary(sent), /^UNCONFIRMED/);
    assert.match(agentSendSummary(sent), /agent rpc inspect/);
  } finally {
    restore();
    stderr.mock.restore();
  }
});

test("a send error in JSON output carries the outcome and that nothing was sent", () => {
  const lines: string[] = [];
  const stub = mock.method(console, "error", (line: string) => {
    lines.push(line);
  });
  try {
    emitError(
      { globals: { output: "json" } },
      "agent send",
      Object.assign(new Error("no such peer"), {
        code: AGENT_SEND_NOT_SUBMITTED,
        cli_details: { outcome: "rejected", submitted: false },
      }),
      (url) => url,
    );
  } finally {
    stub.mock.restore();
  }
  const payload = JSON.parse(lines.join("\n"));
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, AGENT_SEND_NOT_SUBMITTED);
  assert.deepEqual(payload.error.details, {
    outcome: "rejected",
    submitted: false,
  });
});

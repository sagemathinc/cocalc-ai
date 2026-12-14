import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";
import { releasePlanSha256 } from "@cocalc/util/release-plan";
import { registerAdminReleaseCommand } from "./releases";

const RUNNER = "55555555-5555-4555-8555-555555555555";
const PLAN = { hosts: ["synthetic-1", "synthetic-2"] };
const PLAN_SHA = releasePlanSha256(PLAN);
const BINDING = {
  site: "release.example",
  action: "release.run",
  commits: { tooling: "1".repeat(40) },
  digests: { runner: "b".repeat(64) },
};

function harness({
  files = {
    "plan.json": JSON.stringify(PLAN),
    "binding.json": JSON.stringify(BINDING),
  } as Record<string, string>,
  reply = (_method: string, _opts: any): any => ({}),
} = {}) {
  const calls: { method: string; opts: any }[] = [];
  const outputs: unknown[] = [];
  const api = new Proxy(
    {},
    {
      get: (_t, method: string) => async (opts: any) => {
        calls.push({ method, opts });
        return reply(method, opts);
      },
    },
  );
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerAdminReleaseCommand(program.command("admin"), {
    withContext: async (_command, _label, fn) => {
      outputs.push(await fn({ hub: { releases: api as any } }));
    },
    readText: async (path) => {
      if (!(path in files)) throw new Error(`no such file: ${path}`);
      return files[path];
    },
  });
  return {
    calls,
    outputs,
    run: (args: string[]) =>
      program.parseAsync(["admin", "release", ...args], { from: "user" }),
  };
}

test("create sends the plan and binding and checks the stored plan hash", async () => {
  const ok = harness({ reply: () => ({ number: 1, plan_sha256: PLAN_SHA }) });
  await ok.run([
    "create",
    "--title",
    " synthetic ",
    "--plan-file",
    "plan.json",
    "--binding-file",
    "binding.json",
    "--supersedes",
    "3",
  ]);
  assert.deepEqual(ok.calls, [
    {
      method: "create",
      opts: { title: "synthetic", plan: PLAN, ...BINDING, supersedes: 3 },
    },
  ]);
  const wrong = harness({ reply: () => ({ plan_sha256: "c".repeat(64) }) });
  await assert.rejects(
    wrong.run([
      "create",
      "--title",
      "t",
      "--plan-file",
      "plan.json",
      "--binding-file",
      "binding.json",
    ]),
    /stored a plan with hash/,
  );
});

test("approve requires --yes and sends the reviewed plan hash and runner", async () => {
  const h = harness();
  const args = [
    "approve",
    "7",
    "--plan-sha256",
    PLAN_SHA.toUpperCase(),
    "--consumer-account-id",
    RUNNER,
    "--reason",
    "reviewed",
    "--expires",
    "2h",
  ];
  await assert.rejects(h.run(args), /pass --yes to approve release 7/);
  assert.deepEqual(h.calls, []);
  await h.run([...args, "--yes"]);
  assert.deepEqual(h.calls, [
    {
      method: "approve",
      opts: {
        number: 7,
        plan_sha256: PLAN_SHA,
        consumer_account_id: RUNNER,
        reason: "reviewed",
        expires_in_seconds: 7200,
      },
    },
  ]);
});

test("show omits the plan unless asked; list and event call the hub", async () => {
  const h = harness({
    files: { "d.json": JSON.stringify({ step: "host-1" }) },
    reply: (method) =>
      method === "get"
        ? { release: { number: 2 }, plan: PLAN, events: [] }
        : {},
  });
  await h.run(["show", "2"]);
  await h.run(["show", "2", "--plan"]);
  await h.run(["list", "--limit", "5"]);
  await h.run([
    "event",
    "2",
    "--kind",
    "step_started",
    "--detail-file",
    "d.json",
  ]);
  assert.deepEqual(h.outputs.slice(0, 2), [
    { release: { number: 2 }, events: [] },
    { release: { number: 2 }, plan: PLAN, events: [] },
  ]);
  assert.deepEqual(h.calls.slice(2), [
    { method: "list", opts: { limit: 5 } },
    {
      method: "appendEvent",
      opts: { number: 2, kind: "step_started", detail: { step: "host-1" } },
    },
  ]);
});

test("invalid input never reaches the hub", async () => {
  const h = harness({
    files: {
      "plan.json": JSON.stringify(PLAN),
      "array.json": "[]",
      "bad.json": "{",
      "extra.json": JSON.stringify({ ...BINDING, plan_sha256: "x" }),
    },
  });
  for (const args of [
    [
      "create",
      "--title",
      "t",
      "--plan-file",
      "array.json",
      "--binding-file",
      "plan.json",
    ],
    [
      "create",
      "--title",
      "t",
      "--plan-file",
      "bad.json",
      "--binding-file",
      "plan.json",
    ],
    [
      "create",
      "--title",
      "t",
      "--plan-file",
      "plan.json",
      "--binding-file",
      "extra.json",
    ],
    ["show", "0"],
    ["show", "x"],
    [
      "approve",
      "1",
      "--plan-sha256",
      "abc",
      "--consumer-account-id",
      RUNNER,
      "--reason",
      "r",
      "--yes",
    ],
    [
      "approve",
      "1",
      "--plan-sha256",
      PLAN_SHA,
      "--consumer-account-id",
      "nope",
      "--reason",
      "r",
      "--yes",
    ],
    ["approve", "1", "--plan-sha256", PLAN_SHA, "--reason", "r", "--yes"],
    ["event", "1", "--kind", "approved"],
    ["event", "1", "--kind", "note", "--detail-file", "array.json"],
  ]) {
    await assert.rejects(h.run(args));
  }
  assert.deepEqual(h.calls, []);
});

test("verdict records a review_verdict event and validates the verdict", async () => {
  const h = harness();
  await h.run([
    "verdict",
    "3",
    "--verdict",
    "clear",
    "--reviewer",
    "synthetic-reviewer",
    "--ref",
    "plan",
    "--note",
    "read it",
  ]);
  assert.deepEqual(h.calls, [
    {
      method: "appendEvent",
      opts: {
        number: 3,
        kind: "review_verdict",
        detail: {
          verdict: "CLEAR",
          reviewer: "synthetic-reviewer",
          ref: "plan",
          note: "read it",
        },
      },
    },
  ]);
  await assert.rejects(h.run(["verdict", "3", "--verdict", "OK"]));
  assert.equal(h.calls.length, 1);
});

import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";
import { releaseApprovalBindingSha256 } from "@cocalc/util/release-approval-binding";
import {
  parseExpires,
  registerAdminReleaseApprovalCommand,
} from "./release-approvals";

const APPROVAL = "44444444-4444-4444-8444-444444444444";
const CONSUMER = "55555555-5555-4555-8555-555555555555";
const BINDING = {
  site: "staging",
  action: "release.run",
  plan_sha256: "a".repeat(64),
  commits: { tooling: "1".repeat(40) },
  digests: { runner: "b".repeat(64) },
};
const SHA = releaseApprovalBindingSha256(BINDING);

function harness({
  files = { "binding.json": JSON.stringify(BINDING) } as Record<string, string>,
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
  const admin = program.command("admin");
  registerAdminReleaseApprovalCommand(admin, {
    withContext: async (_command, _label, fn) => {
      outputs.push(await fn({ hub: { releaseApprovals: api as any } }));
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
      program.parseAsync(["admin", "release-approval", ...args], {
        from: "user",
      }),
  };
}

test("binding-sha256 is local and canonical", async () => {
  const h = harness({
    files: {
      "b.json": JSON.stringify({
        ...BINDING,
        plan_sha256: BINDING.plan_sha256.toUpperCase(),
      }),
    },
  });
  await h.run(["binding-sha256", "--binding-file", "b.json"]);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.outputs, [{ binding: BINDING, binding_sha256: SHA }]);
});

test("create requires --yes and sends the normalized binding", async () => {
  const h = harness({
    reply: () => ({ approval_id: APPROVAL, binding_sha256: SHA }),
  });
  await assert.rejects(
    h.run([
      "create",
      "--binding-file",
      "binding.json",
      "--reason",
      "go",
      "--consumer-account-id",
      CONSUMER,
    ]),
    /pass --yes to approve binding [0-9a-f]{64}/,
  );
  // the consumer is required: an unnamed one could be used up by anyone
  await assert.rejects(
    h.run([
      "create",
      "--binding-file",
      "binding.json",
      "--reason",
      "go",
      "--yes",
    ]),
  );
  assert.deepEqual(h.calls, []);
  await h.run([
    "create",
    "--binding-file",
    "binding.json",
    "--reason",
    " approve ",
    "--expires",
    "90m",
    "--consumer-account-id",
    CONSUMER,
    "--yes",
  ]);
  assert.deepEqual(h.calls, [
    {
      method: "create",
      opts: {
        binding: BINDING,
        reason: "approve",
        expires_in_seconds: 5400,
        consumer_account_id: CONSUMER,
      },
    },
  ]);
});

test("create and consume refuse a hub reply bound to another binding", async () => {
  const h = harness({
    reply: () => ({ binding_sha256: "c".repeat(64), state: "consumed" }),
  });
  await assert.rejects(
    h.run([
      "create",
      "--binding-file",
      "binding.json",
      "--reason",
      "go",
      "--consumer-account-id",
      CONSUMER,
      "--yes",
    ]),
    /bound a different binding/,
  );
  await assert.rejects(
    h.run(["consume", APPROVAL, "--binding-file", "binding.json"]),
    /bound a different binding/,
  );
});

test("consume passes the approval id and binding and requires a consumed reply", async () => {
  const ok = harness({
    reply: () => ({ binding_sha256: SHA, state: "consumed" }),
  });
  await ok.run([
    "consume",
    APPROVAL.toUpperCase(),
    "--binding-file",
    "binding.json",
  ]);
  assert.deepEqual(ok.calls, [
    { method: "consume", opts: { approval_id: APPROVAL, binding: BINDING } },
  ]);
  const notConsumed = harness({
    reply: () => ({ binding_sha256: SHA, state: "active" }),
  });
  await assert.rejects(
    notConsumed.run(["consume", APPROVAL, "--binding-file", "binding.json"]),
    /did not report the approval consumed/,
  );
});

test("invalid input never reaches the hub", async () => {
  const h = harness({
    files: {
      "bad.json": JSON.stringify({ ...BINDING, token: "x" }),
      "notjson.json": "{",
    },
  });
  for (const args of [
    ["consume", "not-a-uuid", "--binding-file", "bad.json"],
    ["consume", APPROVAL, "--binding-file", "bad.json"],
    ["consume", APPROVAL, "--binding-file", "notjson.json"],
    ["consume", APPROVAL, "--binding-file", "missing.json"],
    ["revoke", APPROVAL, "--reason", "r"],
    ["list", "--state", "bogus"],
  ]) {
    await assert.rejects(h.run(args));
  }
  assert.deepEqual(h.calls, []);
});

test("revoke, show and list call the hub", async () => {
  const h = harness();
  await h.run(["revoke", APPROVAL, "--reason", "stale plan", "--yes"]);
  await h.run(["show", APPROVAL]);
  await h.run(["list", "--state", "active", "--limit", "5"]);
  assert.deepEqual(h.calls, [
    { method: "revoke", opts: { approval_id: APPROVAL, reason: "stale plan" } },
    { method: "get", opts: { approval_id: APPROVAL } },
    { method: "list", opts: { state: "active", limit: 5 } },
  ]);
});

test("parseExpires", () => {
  assert.equal(parseExpires("3600"), 3600);
  assert.equal(parseExpires("90m"), 5400);
  assert.equal(parseExpires("4h"), 14400);
  assert.throws(() => parseExpires("4d"));
  assert.throws(() => parseExpires("-1"));
});

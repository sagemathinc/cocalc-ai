/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Command } from "commander";

import { registerHostBootstrapUpdateCommand } from "./host-bootstrap-update";

const TARGET = "a".repeat(64);

function harness() {
  const hubCalls: string[] = [];
  let output: any;
  const ctx = {
    apiBaseUrl: "https://cocalc.ai",
    timeoutMs: 1000,
    pollMs: 10,
    hub: new Proxy(
      {},
      {
        get: (_t, area: string) =>
          new Proxy(
            {},
            {
              get: (_u, method: string) => async () => {
                hubCalls.push(`${area}.${method}`);
                throw new Error("no hub in this test");
              },
            },
          ),
      },
    ),
  };
  async function run(args: string[]) {
    const program = new Command();
    const hostCommand = program.command("host");
    registerHostBootstrapUpdateCommand({
      hostCommand,
      deps: {
        withContext: async (_command: Command, _label: string, action: any) => {
          output = await action(ctx);
        },
        listHosts: async () => {
          hubCalls.push("listHosts");
          throw new Error("no hub in this test");
        },
        waitForLro: async () => ({ status: "succeeded" }),
      },
    });
    await program.parseAsync([
      "node",
      "test",
      "host",
      "bootstrap-update",
      ...args,
    ]);
    return output;
  }
  return { run, hubCalls };
}

describe("host bootstrap-update command", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  it("refuses --apply without --record-dir before any hub call (exit 2)", async () => {
    const h = harness();
    const out = await h.run([
      "some-host",
      "--desired-version",
      TARGET,
      "--expect-helper-schema",
      "s",
      "--apply",
    ]);
    assert.equal(out.exit_code, 2);
    assert.equal(process.exitCode, 2);
    assert.match(out.stop, /--record-dir/);
    assert.deepEqual(h.hubCalls, []);
  });

  it("refuses forward-mode options in --rollback mode", async () => {
    const h = harness();
    const out = await h.run([
      "--rollback",
      "/nonexistent",
      "--desired-version",
      TARGET,
      "some-host",
    ]);
    assert.equal(out.exit_code, 2);
    assert.match(out.stop, /positional hosts.*--desired-version/);
    const out2 = await h.run([
      "--rollback",
      "/nonexistent",
      "--expect-skip",
      "x=active-op",
    ]);
    assert.match(out2.stop, /--expect-skip/);
    assert.deepEqual(h.hubCalls, []);
  });

  it("refuses --verify-helper-ssh with --batch or several hosts", async () => {
    const h = harness();
    const out = await h.run([
      "h1",
      "h2",
      "--desired-version",
      TARGET,
      "--expect-helper-schema",
      "s",
      "--verify-helper-ssh",
    ]);
    assert.equal(out.exit_code, 2);
    assert.deepEqual(h.hubCalls, []);
  });

  it("treats a malformed --expect-skip and a bad interval as usage refusals", async () => {
    const h = harness();
    assert.equal(
      (await h.run(["h1", "--expect-skip", "no-reason"])).exit_code,
      2,
    );
    assert.equal((await h.run(["h1", "--reread-interval", "0"])).exit_code, 2);
  });

  it("refuses a run whose admin host list cannot be read (never a stub)", async () => {
    const h = harness();
    const out = await h.run([
      "00000000-0000-4000-8000-0000000000a1",
      "--desired-version",
      TARGET,
      "--expect-helper-schema",
      "s",
    ]);
    assert.equal(out.exit_code, 2);
    assert.match(out.stop, /admin host list/);
    assert.deepEqual(h.hubCalls, ["listHosts"]);
  });
});

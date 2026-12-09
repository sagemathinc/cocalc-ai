/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Command } from "commander";

import { registerHostBootstrapUpdateCommand } from "./host-bootstrap-update";

const TARGET = "a".repeat(64);

const HOST = "00000000-0000-4000-8000-0000000000a1";

function harness(hosts?: Array<{ id: string; name: string }>) {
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
          if (hosts) return hosts;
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
    const out3 = await h.run([
      "--rollback",
      "/nonexistent",
      "--ssh-config-sha256",
      "a",
      "--known-hosts-sha256",
      "b",
    ]);
    assert.match(out3.stop, /--ssh-config-sha256.*--known-hosts-sha256/);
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
    assert.equal(
      (await h.run(["h1", "--reread-interval", "0.0004"])).exit_code,
      2,
    );
    assert.equal((await h.run(["h1", "--reread-timeout", "0.5"])).exit_code, 2);
  });

  it("checks every helper-read pin before any write: template, config and known_hosts each refuse with exit 2", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-update-ssh-"));
    const known = path.join(dir, "known_hosts");
    fs.writeFileSync(known, "pinned-alias ssh-ed25519 AAAAexample\n");
    const knownSha = createHash("sha256")
      .update(fs.readFileSync(known))
      .digest("hex");
    const writeConfig = (name: string, text: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      return { file, sha: createHash("sha256").update(text).digest("hex") };
    };
    const good = writeConfig(
      "good",
      `Host alias-${HOST}\n  User ops\n  UserKnownHostsFile ${known}\n`,
    );
    const included = writeConfig(
      "included",
      `Include /etc/ssh/other\nHost alias-${HOST}\n  User ops\n  UserKnownHostsFile ${known}\n`,
    );
    const common = (
      cfg: { file: string; sha: string },
      knownHostsSha: string,
      alias = "alias-{host_id}",
    ) => [
      HOST,
      "--desired-version",
      TARGET,
      "--expect-helper-schema",
      "s",
      "--verify-helper-ssh",
      "--ssh-config",
      cfg.file,
      "--ssh-config-sha256",
      cfg.sha,
      "--known-hosts-sha256",
      knownHostsSha,
      "--ssh-alias",
      alias,
    ];
    const cases: Array<[string, string[], string[]]> = [
      ["bad template", common(good, knownSha, "-oProxyCommand={host_id}"), []],
      ["Include in the config", common(included, knownSha), ["listHosts"]],
      ["known_hosts pin mismatch", common(good, "0".repeat(64)), ["listHosts"]],
    ];
    for (const [label, args, expectedCalls] of cases) {
      const h = harness([{ id: HOST, name: "h" }]);
      const out = await h.run(args);
      assert.equal(out.exit_code, 2, label);
      assert.deepEqual(h.hubCalls, expectedCalls, label);
    }
  });

  it("refuses --apply with a --timeout shorter than a reconcile", async () => {
    const h = harness();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-update-rec-"));
    const out = await h.run([
      HOST,
      "--desired-version",
      TARGET,
      "--expect-helper-schema",
      "s",
      "--apply",
      "--record-dir",
      path.join(dir, "run"),
    ]);
    assert.equal(out.exit_code, 2);
    assert.match(out.stop, /--timeout/);
    assert.deepEqual(h.hubCalls, []);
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

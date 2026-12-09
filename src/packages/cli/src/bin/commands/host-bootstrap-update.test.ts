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

import {
  makeHelperVerifier,
  redactArgv,
  registerHostBootstrapUpdateCommand,
  type SshSpawn,
} from "./host-bootstrap-update";
import { RecordDir } from "./host-bootstrap-update/records";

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

  it("redacts secret option values from the recorded argv", () => {
    const argv = [
      "node",
      "cocalc",
      "--api-key",
      "K-SECRET",
      "--cookie=C-SECRET",
      "--api-key=K2-SECRET",
      "--api-key-file",
      "/path/kept",
      "--bearer-token",
      "T-SECRET",
      "host",
      "bootstrap-update",
      "--record-dir",
      "/records",
    ];
    const out = redactArgv(argv);
    const text = JSON.stringify(out);
    for (const secret of ["K-SECRET", "C-SECRET", "K2-SECRET", "T-SECRET"]) {
      assert.ok(!text.includes(secret), secret);
    }
    assert.ok(out.includes("/path/kept"));
    assert.ok(out.includes("/records"));
    assert.equal(out.length, argv.length);
  });

  it("never writes secret argv values into manifest.json", () => {
    const secrets = ["K1-SECRET", "K2-SECRET", "C1-SECRET", "C2-SECRET"];
    const argv = [
      "node",
      "cocalc",
      "--api-key",
      secrets[0],
      `--api-key=${secrets[1]}`,
      "--cookie",
      secrets[2],
      `--cookie=${secrets[3]}`,
      "host",
      "bootstrap-update",
    ];
    const dir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-update-argv-")),
      "run",
    );
    const rec = RecordDir.create(dir);
    rec.finalize({ argv: redactArgv(argv) });
    const bytes = fs.readFileSync(path.join(dir, "manifest.json"), "utf8");
    for (const secret of secrets) assert.ok(!bytes.includes(secret), secret);
    assert.ok(bytes.includes("<redacted>"));
  });

  it("hands ssh only the bytes that were checked, even if the originals change after preflight", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-update-pin-"));
    const known = path.join(dir, "known_hosts");
    const knownOriginal = "pinned-alias ssh-ed25519 AAAAoriginal\n";
    fs.writeFileSync(known, knownOriginal);
    const configOriginal = `Host alias-${HOST}\n  User ops\n  UserKnownHostsFile ${known}\n`;
    const config = path.join(dir, "config");
    fs.writeFileSync(config, configOriginal);
    const sha = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    let seen:
      | { args: string[]; config: string; known: string; stagedDir: string }
      | undefined;
    const spawn: SshSpawn = (file, args) => {
      assert.equal(file, "/usr/bin/ssh");
      const stagedConfig = args[args.indexOf("-F") + 1];
      const knownArg = args.find((a) => a.startsWith("UserKnownHostsFile="))!;
      const stagedKnown = knownArg.slice("UserKnownHostsFile=".length);
      assert.equal(fs.statSync(stagedConfig).mode & 0o777, 0o400);
      assert.equal(fs.statSync(stagedKnown).mode & 0o777, 0o400);
      assert.equal(fs.statSync(path.dirname(stagedConfig)).mode & 0o777, 0o700);
      seen = {
        args,
        config: fs.readFileSync(stagedConfig, "utf8"),
        known: fs.readFileSync(stagedKnown, "utf8"),
        stagedDir: path.dirname(stagedConfig),
      };
      return { status: 255, stdout: "", stderr: "test" };
    };
    const helper = makeHelperVerifier(
      {
        sshConfig: config,
        sshConfigSha256: sha(configOriginal),
        knownHostsSha256: sha(knownOriginal),
        sshAlias: "alias-{host_id}",
      },
      spawn,
    );
    assert.equal(helper.preflight(HOST), null);
    // the operator's files change after the pins were checked
    fs.writeFileSync(config, `${configOriginal}  ProxyJump evil\n`);
    fs.writeFileSync(known, "pinned-alias ssh-ed25519 AAAAattacker\n");
    const read = await helper.verify(HOST, Buffer.from(""));
    assert.equal(read.verdict.result, "not-observed");
    assert.ok(seen, "ssh was spawned");
    assert.equal(seen!.config, configOriginal);
    assert.equal(seen!.known, knownOriginal);
    assert.ok(!seen!.args.includes(config) && !seen!.args.includes(known));
    assert.ok(seen!.args.includes("GlobalKnownHostsFile=/dev/null"));
    assert.equal(
      fs.existsSync(seen!.stagedDir),
      false,
      "the staging dir is removed",
    );
  });
});

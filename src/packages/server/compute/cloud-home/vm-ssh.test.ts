/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The pinned VM shell against a fake ssh that presents FAKE_HOST_KEY and
// applies UserKnownHostsFile / StrictHostKeyChecking / HostKeyAlias the way
// OpenSSH does.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  knownHostsLinesFor,
  makeVmShell,
  vmHostKeyAlias,
  vmShellSshArgs,
  type HostKeyStore,
} from "./vm-ssh";

const VM = "11111111-2222-4333-8444-555555555555";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyA";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyB";

const FAKE_SSH = `#!/usr/bin/env node
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync(__dirname + "/config.json", "utf8"));
const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-o") { const [k, v] = args[++i].split("="); opt[k] = v; }
  else if (args[i] === "--") { opt.command = args[i + 2]; break; }
}
fs.appendFileSync(cfg.log, JSON.stringify(opt) + "\\n");
const presented = cfg.key;
const file = opt.UserKnownHostsFile;
const lines = fs.readFileSync(file, "utf8").split("\\n").filter(Boolean);
const mine = lines.filter((l) => l.split(" ")[0] === opt.HostKeyAlias).map((l) => l.split(" ").slice(1).join(" "));
if (mine.length && !mine.includes(presented)) {
  process.stderr.write("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\\nHost key verification failed.\\n");
  process.exit(255);
}
if (!mine.length) {
  if (opt.StrictHostKeyChecking === "yes") {
    process.stderr.write("No ED25519 host key is known for " + opt.HostKeyAlias + "\\nHost key verification failed.\\n");
    process.exit(255);
  }
  fs.appendFileSync(file, opt.HostKeyAlias + " " + presented + "\\n");
}
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (opt.command === "true") process.exit(0);
  const long = /^print (\\d+)$/.exec(opt.command);
  if (long) return void process.stdout.write("x".repeat(Number(long[1])));
  process.stdout.write(JSON.stringify({ command: opt.command, stdin: input }));
  process.stderr.write("progress\\n");
  process.exit(0);
});
`;

let dir: string;
let sshBin: string;
let log: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vm-ssh-test-"));
  sshBin = join(dir, "ssh");
  writeFileSync(sshBin, FAKE_SSH);
  chmodSync(sshBin, 0o755);
  log = join(dir, "log");
  writeFileSync(log, "");
  presentKey(KEY_A);
});
function presentKey(key: string) {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ log, key }));
}
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function memoryStore(): HostKeyStore & { keys: Map<string, string> } {
  const keys = new Map<string, string>();
  return {
    keys,
    async get(vm, g) {
      return keys.get(`${vm}:${g}`) ?? null;
    },
    async pin(vm, g, key) {
      if (!keys.has(`${vm}:${g}`)) keys.set(`${vm}:${g}`, key);
      return keys.get(`${vm}:${g}`)!;
    },
  };
}

const target = (generation = 3) => ({
  vm_id: VM,
  generation,
  host: "203.0.113.7",
  port: 40022,
  user: "user",
  privateKeyPath: "/keys/id",
});

const calls = () =>
  require("node:fs")
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l: string) => JSON.parse(l));

test("first use: a command-less connection pins the key, then the command runs strictly", async () => {
  const store = memoryStore();
  const shell = makeVmShell(target(), { store, sshBin });
  const r = await shell.run("cat", { stdin: "SECRET" });
  expect(r.exit_code).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ command: "cat", stdin: "SECRET" });
  const [first, second] = calls();
  // the trusting connection carries no command and no stdin
  expect(first).toMatchObject({
    command: "true",
    StrictHostKeyChecking: "accept-new",
  });
  expect(second).toMatchObject({
    command: "cat",
    StrictHostKeyChecking: "yes",
    HostKeyAlias: vmHostKeyAlias(VM, 3),
    GlobalKnownHostsFile: "/dev/null",
  });
  expect(store.keys.get(`${VM}:3`)).toBe(`${vmHostKeyAlias(VM, 3)} ${KEY_A}`);
});

test("output that was cut says so, though the command succeeded", async () => {
  const shell = makeVmShell(target(), { store: memoryStore(), sshBin });
  const print = async (n: number) => {
    const r = await shell.run(`print ${n}`);
    return [r.exit_code, r.stdout.length, r.stdout_cut];
  };
  expect(await print(1_000_000)).toEqual([0, 1_000_000, false]);
  expect(await print(1_000_001)).toEqual([0, 1_000_000, true]);
  expect(await print(3_000_000)).toEqual([0, 1_000_000, true]);
});

test("a different host key later is refused before anything is sent", async () => {
  const store = memoryStore();
  const shell = makeVmShell(target(), { store, sshBin });
  await shell.run("true");
  presentKey(KEY_B);
  await expect(shell.run("cat", { stdin: "SECRET" })).rejects.toThrow(
    /doesn't match the one recorded/,
  );
  // no new trust-on-first-use attempt: the recorded key stays
  expect(
    calls().filter((c) => c.StrictHostKeyChecking === "accept-new"),
  ).toHaveLength(1);
  expect(store.keys.get(`${VM}:3`)).toContain(KEY_A);
});

test("a key recorded by another worker wins", async () => {
  const store = memoryStore();
  store.keys.set(`${VM}:3`, `${vmHostKeyAlias(VM, 3)} ${KEY_B}`);
  const shell = makeVmShell(target(), { store, sshBin });
  await expect(shell.run("cat", { stdin: "SECRET" })).rejects.toThrow(
    /doesn't match/,
  );
  expect(calls().map((c) => c.command)).toEqual(["cat"]);
});

test("a key the hub pinned before the server was created: the very first connection is strict", async () => {
  const store = memoryStore();
  store.keys.set(`${VM}:3`, `${vmHostKeyAlias(VM, 3)} ${KEY_A}`);
  const shell = makeVmShell(target(), { store, sshBin });
  const r = await shell.run("cat", { stdin: "SECRET" });
  expect(JSON.parse(r.stdout)).toEqual({ command: "cat", stdin: "SECRET" });
  // no trust-on-first-use connection at all
  expect(calls()).toEqual([
    expect.objectContaining({ command: "cat", StrictHostKeyChecking: "yes" }),
  ]);
  // and a server presenting any other key gets nothing
  presentKey(KEY_B);
  await expect(shell.run("cat", { stdin: "SECRET" })).rejects.toThrow(
    /doesn't match/,
  );
  expect(calls().filter((c) => c.StrictHostKeyChecking !== "yes")).toHaveLength(
    0,
  );
});

test("a new instance has its own alias and pins its own key", async () => {
  const store = memoryStore();
  await makeVmShell(target(3), { store, sshBin }).run("true");
  presentKey(KEY_B);
  const r = await makeVmShell(target(4), { store, sshBin }).run("cat");
  expect(r.exit_code).toBe(0);
  expect(store.keys.get(`${VM}:4`)).toBe(`${vmHostKeyAlias(VM, 4)} ${KEY_B}`);
});

test("stderr is streamed and the arguments are safe", () => {
  const args = vmShellSshArgs({
    target: target(),
    knownHostsFile: "/tmp/kh",
    strict: true,
    command: "echo hi",
  });
  expect(args.slice(-3)).toEqual(["--", "user@203.0.113.7", "echo hi"]);
  expect(args).toContain("-p");
  expect(() =>
    vmShellSshArgs({
      target: { ...target(), user: "-oProxyCommand=x" },
      knownHostsFile: "/tmp/kh",
      strict: true,
      command: "true",
    }),
  ).toThrow("invalid VM user");
  expect(() => vmHostKeyAlias("not-a-uuid", 1)).toThrow();
});

test("only plain lines for the alias are kept from known_hosts", () => {
  const alias = vmHostKeyAlias(VM, 3);
  expect(
    knownHostsLinesFor(
      `|1|hashed= ssh-ed25519 AAAA\nother ${KEY_A}\n${alias} ${KEY_A}\n${alias} ${KEY_A}\n${alias} bogus key\n`,
      alias,
    ),
  ).toEqual([`${alias} ${KEY_A}`]);
});

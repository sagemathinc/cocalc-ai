/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Runs the real VM-side secrets writer against this machine's /dev/shm,
// including hostile cases: a pre-created directory owned by
// someone else and a planted symlink.

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySbCloudResult } from "./sb-cloud";
import {
  parseVmSecretsResult,
  removeVmSecretsCommand,
  VM_SECRETS_FAILED_EXIT,
  vmSecretsInput,
  withVmSecretsCommand,
  writeVmSecretsCommand,
} from "./vm-secrets";

function fsType(path: string): string {
  const r = spawnSync("stat", ["-f", "-c", "%T", path], { encoding: "utf8" });
  return r.stdout.trim();
}

const SHM = "/dev/shm";
const canRun =
  existsSync(SHM) &&
  fsType(SHM) === "tmpfs" &&
  spawnSync("python3", ["--version"]).status === 0;
const sudo =
  process.getuid?.() !== 0 && spawnSync("sudo", ["-n", "true"]).status === 0;
const maybe = canRun ? test : test.skip;
const maybeSudo = canRun && sudo ? test : test.skip;

const input = vmSecretsInput({
  account_id: "acct",
  credentials: {
    access_key_id: "AKID",
    secret_access_key: "SECRET-1",
    session_token: "TOKEN-1",
  },
  password: "PW-1",
});

function run(command: string, stdin = "") {
  const r = spawnSync("bash", ["-c", command], {
    input: stdin,
    encoding: "utf8",
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    ...parseVmSecretsResult(r.stdout),
  };
}

let top: string;
beforeEach(() => {
  top = join(SHM, `sbcloud-test-${process.pid}-${Date.now()}`);
});
afterEach(() => {
  if (!top) return;
  if (sudo && existsSync(top)) {
    try {
      execFileSync("sudo", ["-n", "rm", "-rf", "--", top]);
    } catch {}
  }
  rmSync(top, { recursive: true, force: true });
});

maybe(
  "writes 0600 files in 0700 directories, replaces them, removes them",
  () => {
    let r = run(writeVmSecretsCommand("home", top), input);
    expect(r).toMatchObject({ ok: true, status: 0 });
    expect(r.stdout).not.toMatch(/SECRET|TOKEN|PW-/);
    expect(lstatSync(top).mode & 0o7777).toBe(0o700);
    expect(lstatSync(join(top, "home")).mode & 0o7777).toBe(0o700);
    for (const f of ["creds", "password"]) {
      expect(lstatSync(join(top, "home", f)).mode & 0o7777).toBe(0o600);
    }
    expect(readFileSync(join(top, "home", "creds"), "utf8")).toContain(
      "secret_access_key=SECRET-1\n",
    );
    expect(readFileSync(join(top, "home", "password"), "utf8")).toBe("PW-1");

    // a refresh replaces the credentials and keeps the password
    r = run(
      writeVmSecretsCommand("home", top),
      vmSecretsInput({
        account_id: "acct",
        credentials: {
          access_key_id: "AKID2",
          secret_access_key: "SECRET-2",
          session_token: "TOKEN-2",
        },
      }),
    );
    expect(r.ok).toBe(true);
    expect(readFileSync(join(top, "home", "creds"), "utf8")).toContain(
      "SECRET-2",
    );
    expect(readFileSync(join(top, "home", "password"), "utf8")).toBe("PW-1");

    r = run(removeVmSecretsCommand("home", top));
    expect(r.ok).toBe(true);
    expect(existsSync(join(top, "home"))).toBe(false);
    // removing again is not an error
    expect(run(removeVmSecretsCommand("home", top)).ok).toBe(true);
  },
);

maybe("refuses a symlinked top directory", () => {
  const target = mkdtempSync(join(SHM, "sbcloud-target-"));
  try {
    chmodSync(target, 0o700);
    symlinkSync(target, top);
    const r = run(writeVmSecretsCommand("home", top), input);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(1);
    expect(r.error).toMatch(/not a plain directory/);
    expect(existsSync(join(target, "home"))).toBe(false);
  } finally {
    rmSync(top, { force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

maybe("refuses a symlinked role directory", () => {
  const target = mkdtempSync(join(SHM, "sbcloud-target-"));
  try {
    mkdirSync(top, { mode: 0o700 });
    chmodSync(top, 0o700);
    symlinkSync(target, join(top, "home"));
    const r = run(writeVmSecretsCommand("home", top), input);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/home: not a plain directory/);
    expect(existsSync(join(target, "creds"))).toBe(false);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

maybe("refuses a pre-created directory with the wrong mode", () => {
  mkdirSync(top);
  chmodSync(top, 0o755);
  const r = run(writeVmSecretsCommand("home", top), input);
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/mode 755, not 700/);
  expect(existsSync(join(top, "home"))).toBe(false);
});

maybeSudo("refuses a pre-created directory owned by another user", () => {
  // open to everyone, so only the owner check can refuse it
  execFileSync("sudo", ["-n", "mkdir", "-m", "0777", "--", top]);
  execFileSync("sudo", ["-n", "chown", "nobody", "--", top]);
  let r = run(writeVmSecretsCommand("home", top), input);
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/owned by uid \d+, not \d+/);
  expect(existsSync(join(top, "home"))).toBe(false);
  // a private one owned by someone else can't even be opened
  execFileSync("sudo", ["-n", "chmod", "0700", "--", top]);
  r = run(writeVmSecretsCommand("home", top), input);
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/cannot open \(Permission denied\)/);
});

maybe("refuses a parent that is not tmpfs", () => {
  const disk = mkdtempSync(join(tmpdir(), "sbcloud-disk-"));
  try {
    if (fsType(disk) === "tmpfs") return; // nothing to check here
    const r = run(writeVmSecretsCommand("home", join(disk, "sb")), input);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not tmpfs/);
    expect(existsSync(join(disk, "sb"))).toBe(false);
  } finally {
    rmSync(disk, { recursive: true, force: true });
  }
});

maybe("refuses unexpected input keys", () => {
  const r = run(
    writeVmSecretsCommand("home", top),
    JSON.stringify({ "../x": "y" }),
  );
  expect(r.ok).toBe(false);
  expect(r.error).toBe("invalid secrets input");
});

test("commands quote the program and take secrets only on stdin", () => {
  const cmd = writeVmSecretsCommand("home");
  expect(cmd.startsWith("python3 -I -c '")).toBe(true);
  expect(cmd.endsWith(" write '/dev/shm/sb-cloud' home")).toBe(true);
  for (const role of ["ckpt", "base", "x"] as any[]) {
    expect(() => writeVmSecretsCommand(role)).toThrow("unsupported");
    expect(() => removeVmSecretsCommand(role)).toThrow("unsupported");
  }
});

maybe(
  "withVmSecretsCommand rewrites secrets that vanished (logind RemoveIPC) before the command runs",
  () => {
    // what sb-cloud would read, run in the same shell right after the writer
    const reader = `cat ${top}/home/password; printf '|'; grep -c secret_access_key=SECRET-1 ${top}/home/creds`;
    let r = run(withVmSecretsCommand("home", reader, top), input);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n").pop()).toBe("PW-1|1");
    // the files disappear between two runs, as logind's RemoveIPC deletes a
    // user's /dev/shm files once their last session closed
    rmSync(top, { recursive: true, force: true });
    r = run(withVmSecretsCommand("home", reader, top), input);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n").pop()).toBe("PW-1|1");
    // a writer that refuses: the command never runs
    rmSync(top, { recursive: true, force: true });
    mkdirSync(top);
    chmodSync(top, 0o755);
    r = run(withVmSecretsCommand("home", "echo RAN", top), input);
    expect(r.status).toBe(VM_SECRETS_FAILED_EXIT);
    expect(r.stdout).not.toContain("RAN");
    expect(parseVmSecretsResult(r.stdout).error).toMatch(/mode 755/);
    expect(
      classifySbCloudResult({
        exit_code: r.status!,
        stdout: r.stdout,
        stdout_cut: false,
        stderr: r.stderr,
      }),
    ).toMatchObject({
      kind: "secrets-not-written",
      message: expect.stringMatching(/mode 755/),
    });
  },
);

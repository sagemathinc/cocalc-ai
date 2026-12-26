/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The worker's shell on a managed VM for cloud /home, whose connections
// carry R2 credentials and volume passwords. The VM's SSH host key is
// pinned per instance (under a per-instance HostKeyAlias):
// - if the instance's row already has a key (one the hub generated and sent
//   with the provider's create request; no caller does this yet), every
//   connection, the first included, requires exactly that key
//   (StrictHostKeyChecking=yes) and nothing is trusted on first use;
// - otherwise, the first time, a connection that runs only `true` accepts
//   the key the instance presents and records it on the instance row (the
//   first record wins). This fallback is logged;
// - every connection that runs a real command requires exactly the
//   recorded key, so a secret is never sent over a connection whose key was
//   just trusted.
// A new instance (generation) gets a new alias and its own key.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";

const logger = getLogger("server:compute:cloud-home:vm-ssh");

export interface VmShellResult {
  exit_code: number;
  stdout: string;
  /** stdout was longer than is kept (MAX_STDOUT): this is only its start, never
   * a whole result, whatever exit_code says */
  stdout_cut: boolean;
  /** the end of it */
  stderr: string;
}

/** Runs a shell command on the VM as its user. */
export interface VmShell {
  run(
    command: string,
    opts?: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      onStderr?: (chunk: string) => void;
    },
  ): Promise<VmShellResult>;
}

export function vmHostKeyAlias(vm_id: string, generation: number): string {
  if (!/^[0-9a-f-]{36}$/.test(vm_id) || !Number.isInteger(generation)) {
    throw new Error("invalid VM instance");
  }
  return `cocalc-managed-vm-${vm_id}-g${generation}`;
}

const KEY_LINE =
  /^(\S+) (ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/=]+)$/;

/** The known_hosts lines for exactly this alias (ssh may write hashed or
 * other entries; only plain lines for the alias are kept). */
export function knownHostsLinesFor(text: string, alias: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const m = KEY_LINE.exec(raw.trim());
    if (m && m[1] === alias) lines.push(`${alias} ${m[2]} ${m[3]}`);
  }
  return [...new Set(lines)].sort();
}

export interface HostKeyStore {
  get(vm_id: string, generation: number): Promise<string | null>;
  /** Record the key unless one is already recorded; returns the recorded
   * key (which may be another worker's, if it won). */
  pin(vm_id: string, generation: number, key: string): Promise<string>;
}

export const dbHostKeyStore: HostKeyStore = {
  async get(vm_id, generation) {
    const { rows } = await getPool().query(
      `SELECT ssh_host_key FROM compute_vm_instances
        WHERE vm_id=$1 AND generation=$2`,
      [vm_id, generation],
    );
    return rows[0]?.ssh_host_key || null;
  },
  async pin(vm_id, generation, key) {
    await getPool().query(
      `UPDATE compute_vm_instances SET ssh_host_key=$3
        WHERE vm_id=$1 AND generation=$2 AND ssh_host_key IS NULL`,
      [vm_id, generation, key],
    );
    const stored = await this.get(vm_id, generation);
    if (!stored) throw new Error("the VM instance row is missing");
    return stored;
  },
};

export interface VmShellTarget {
  vm_id: string;
  generation: number;
  host: string;
  port?: number;
  user: string;
  privateKeyPath: string;
}

/** in JavaScript characters (UTF-16), not bytes */
const MAX_STDOUT = 1_000_000;
const MAX_STDERR = 64_000;

export function vmShellSshArgs(opts: {
  target: VmShellTarget;
  knownHostsFile: string;
  strict: boolean;
  command: string;
}): string[] {
  const { target } = opts;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(target.user)) {
    throw new Error("invalid VM user");
  }
  return [
    "-i",
    target.privateKeyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `HostKeyAlias=${vmHostKeyAlias(target.vm_id, target.generation)}`,
    "-o",
    `UserKnownHostsFile=${opts.knownHostsFile}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "HashKnownHosts=no",
    "-o",
    `StrictHostKeyChecking=${opts.strict ? "yes" : "accept-new"}`,
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    ...(target.port && target.port !== 22 ? ["-p", `${target.port}`] : []),
    "--",
    `${target.user}@${target.host}`,
    opts.command,
  ];
}

function runSsh(
  sshBin: string,
  args: string[],
  opts: {
    stdin?: string | Buffer;
    timeoutMs?: number;
    onStderr?: (chunk: string) => void;
    signal?: AbortSignal;
  },
): Promise<VmShellResult> {
  const { signal } = opts;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(sshBin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stdout_cut = false;
    let stderr = "";
    const timer = opts.timeoutMs
      ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
      : undefined;
    const kill = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", kill);
    const ended = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_STDOUT) {
        stdout = stdout.slice(0, MAX_STDOUT);
        stdout_cut = true;
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
      opts.onStderr?.(chunk);
    });
    child.on("error", (err) => {
      ended();
      reject(err);
    });
    child.on("close", (code, killed) => {
      ended();
      if (signal?.aborted) return reject(signal.reason);
      resolve({
        exit_code: code ?? (killed ? 128 : 1),
        stdout,
        stdout_cut,
        stderr,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin ?? "");
  });
}

/** A shell on the VM instance whose every command runs over a connection
 * that verifies the instance's pinned host key. Once `signal` is aborted, every
 * command fails, also one that runs. That ends only the connection: what it started
 * on the VM can go on. */
export function makeVmShell(
  target: VmShellTarget,
  {
    store = dbHostKeyStore,
    sshBin = "ssh",
    signal,
  }: { store?: HostKeyStore; sshBin?: string; signal?: AbortSignal } = {},
): VmShell {
  const alias = vmHostKeyAlias(target.vm_id, target.generation);
  async function pinnedKey(dir: string): Promise<string> {
    const known = await store.get(target.vm_id, target.generation);
    if (known) return known;
    // trust on first use, on a connection that carries nothing: only for an
    // instance whose host key the hub didn't generate and pin
    logger.warn(
      "VM instance has no pinned SSH host key; trusting on first use (a connection that carries nothing)",
      { vm_id: target.vm_id, generation: target.generation },
    );
    const file = join(dir, "first");
    await writeFile(file, "", { mode: 0o600 });
    const first = await runSsh(
      sshBin,
      vmShellSshArgs({
        target,
        knownHostsFile: file,
        strict: false,
        command: "true",
      }),
      { timeoutMs: 30_000, signal },
    );
    if (first.exit_code !== 0) {
      throw new Error(
        `could not reach the VM over SSH: ${first.stderr.trim().slice(-300)}`,
      );
    }
    const lines = knownHostsLinesFor(await readFile(file, "utf8"), alias);
    if (!lines.length)
      throw new Error("the VM presented no usable SSH host key");
    return await store.pin(target.vm_id, target.generation, lines.join("\n"));
  }
  return {
    async run(command, opts = {}) {
      const dir = await mkdtemp(join(tmpdir(), "cocalc-vm-ssh-"));
      try {
        const key = await pinnedKey(dir);
        const file = join(dir, "known_hosts");
        await writeFile(file, `${key}\n`, { mode: 0o600 });
        const result = await runSsh(
          sshBin,
          vmShellSshArgs({
            target,
            knownHostsFile: file,
            strict: true,
            command,
          }),
          { ...opts, signal },
        );
        if (
          result.exit_code === 255 &&
          /host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(
            result.stderr,
          )
        ) {
          throw new Error(
            "the VM's SSH host key doesn't match the one recorded for this instance; not sending anything to it",
          );
        }
        return result;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

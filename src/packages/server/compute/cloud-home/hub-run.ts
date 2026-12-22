/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Running sb-cloud ON THE HUB (the HEAD check, hub-head.ts, and retention,
// retention.ts), over repository data that VMs can write:
//
// - Secret files (R2 credential, volume password, the bay's retention key)
//   go to a private directory on tmpfs, never to disk: $XDG_RUNTIME_DIR if it
//   is the hub user's private tmpfs, else /dev/shm/cocalc-sb-cloud-<uid>
//   (created 0700, checked: a plain directory, owned by the hub's user, mode
//   0700). Only if neither exists are they put under os.tmpdir(), logged at
//   error level and shown by the admin health check.
// - Each run's directory is named with the hub's pid; directories left by a
//   hub that is gone (a crash) are removed at the worker's start.
// - The child dies with the hub: PR_SET_PDEATHSIG (via setpriv, when
//   available), and every live child's process group is killed when the
//   hub exits. Only pdeathsig (with no sandbox) or the sandbox's
//   --die-with-parent covers a hub killed outright; retention runs are
//   refused without it (hubSbCloudDiesWithHub).
// - Each run is its own process group: an abort or a timeout SIGKILLs the
//   group, so whatever a wrapper or sandbox forked goes too.
// - Resource limits always apply (prlimit, else the shell's ulimit): CPU
//   time, address space, file size, no core dumps.
// - An optional sandbox: COCALC_SB_CLOUD_SANDBOX, a JSON array of argv put
//   before the binary (e.g. bwrap with --die-with-parent, or a wrapper
//   script). Set by the hub's operator only (an environment variable, never
//   a site setting: it is a command line the hub runs). Production gate:
//   see docs/managed-vm-cloud-home.md, "Before real users".

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  statfs,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";

const logger = getLogger("server:compute:cloud-home:hub-run");

const TMPFS_MAGIC = 0x01021994;

/** Limits of one hub-side sb-cloud run (a retention run may take hours of
 * wall time, but not this much CPU). */
export const HUB_SB_CLOUD_LIMITS = {
  /** CPU seconds */
  cpuSeconds: 4 * 60 * 60,
  /** address space: generous, a Rust binary with threads reserves a lot */
  addressSpaceBytes: 16 * 1024 ** 3,
  /** any single file it writes (its state and cache under HOME) */
  fileSizeBytes: 2 * 1024 ** 3,
};

export type HubSecretsLocation = {
  dir: string;
  /** false: os.tmpdir(), on disk */
  tmpfs: boolean;
};

async function isTmpfs(path: string): Promise<boolean> {
  try {
    return Number((await statfs(path)).type) === TMPFS_MAGIC;
  } catch {
    return false;
  }
}

/** A directory that is ours alone: not a symlink, owned by us, 0700. */
async function privateDir(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    return (
      st.isDirectory() &&
      st.uid === process.getuid?.() &&
      (st.mode & 0o777) === 0o700
    );
  } catch {
    return false;
  }
}

let location: HubSecretsLocation | undefined;
let warnedOnDisk = false;

/** Where the hub puts the secret files of its sb-cloud runs. */
export async function hubSecretsLocation(): Promise<HubSecretsLocation> {
  if (location) return location;
  const runtime = `${process.env.XDG_RUNTIME_DIR ?? ""}`.trim();
  if (runtime && (await privateDir(runtime)) && (await isTmpfs(runtime))) {
    return (location = { dir: runtime, tmpfs: true });
  }
  const uid = process.getuid?.();
  if (uid != null && (await isTmpfs("/dev/shm"))) {
    const dir = `/dev/shm/cocalc-sb-cloud-${uid}`;
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
    if (await privateDir(dir)) return (location = { dir, tmpfs: true });
    // someone else's, or a symlink: never used
    logger.error(
      "cloud /home: /dev/shm/cocalc-sb-cloud-<uid> exists but is not the hub's private directory; not using it",
      { dir },
    );
  }
  if (!warnedOnDisk) {
    warnedOnDisk = true;
    logger.error(
      "cloud /home: no private tmpfs for the hub's sb-cloud secrets (XDG_RUNTIME_DIR or /dev/shm); using the temporary directory on disk",
      { dir: tmpdir() },
    );
  }
  return (location = { dir: tmpdir(), tmpfs: false });
}

/** Tests only. */
export function resetHubSecretsLocationForTests(): void {
  location = undefined;
  warnedOnDisk = false;
}

const RUN_DIR = /^cocalc-sb-cloud-(head|retention)-(?:(\d+)-)?[A-Za-z0-9]{6}$/;

/** A new private directory (0700) for one run's secrets and state. */
export async function makeHubRunDir(
  kind: "head" | "retention",
): Promise<string> {
  const { dir } = await hubSecretsLocation();
  return await mkdtemp(join(dir, `cocalc-sb-cloud-${kind}-${process.pid}-`));
}

function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** A directory without a pid (older hubs) is stale after this. */
const LEGACY_STALE_MS = 3 * 60 * 60_000;

/** Remove run directories left behind by a hub process that is gone (a
 * crash or kill before its cleanup), here and in os.tmpdir() (where older
 * hubs put them). Only the hub user's own directories. Returns how many. */
export async function sweepStaleHubRunDirs(
  dirs?: string[],
  now = Date.now(),
): Promise<number> {
  const roots = dirs ?? [
    ...new Set([(await hubSecretsLocation()).dir, tmpdir()]),
  ];
  let removed = 0;
  for (const root of roots) {
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = RUN_DIR.exec(name);
      if (!m) continue;
      const path = join(root, name);
      try {
        const st = await lstat(path);
        if (!st.isDirectory() || st.uid !== process.getuid?.()) continue;
        const stale = m[2]
          ? !processAlive(Number(m[2]))
          : now - st.mtimeMs > LEGACY_STALE_MS;
        if (!stale) continue;
        await rm(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // gone meanwhile, or not ours
      }
    }
  }
  if (removed) {
    logger.info("cloud /home: removed stale hub sb-cloud run directories", {
      removed,
    });
  }
  return removed;
}

/** The operator's sandbox prefix (COCALC_SB_CLOUD_SANDBOX: a JSON array of
 * strings), or [] when unset. A malformed value is an error. */
export function sbCloudSandboxPrefix(
  value = process.env.COCALC_SB_CLOUD_SANDBOX,
): string[] {
  const text = `${value ?? ""}`.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      "COCALC_SB_CLOUD_SANDBOX must be a JSON array of strings (argv put before sb-cloud)",
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    !parsed.every((a) => typeof a === "string" && a && !a.includes("\0"))
  ) {
    throw new Error(
      "COCALC_SB_CLOUD_SANDBOX must be a non-empty JSON array of strings",
    );
  }
  return parsed as string[];
}

export const ALLOW_UNSANDBOXED_ENV = "COCALC_SB_CLOUD_ALLOW_UNSANDBOXED";

export const UNSANDBOXED_REFUSAL =
  "The hub runs sb-cloud only inside a sandbox, because sb-cloud parses data a VM can write: set COCALC_SB_CLOUD_SANDBOX (docs/managed-vm-cloud-home.md, “Hub-side sb-cloud”). For development only, COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1 runs it without one.";

export interface HubSbCloudSandbox {
  /** argv put before sb-cloud ([] when unsandboxed) */
  prefix: string[];
  mode: "sandboxed" | "unsandboxed-allowed";
}

/** How the hub runs sb-cloud: inside the operator's sandbox, or, only with
 * the explicit development override, without one. Throws
 * (UNSANDBOXED_REFUSAL) otherwise, so neither a run nor the readiness check
 * goes ahead unsandboxed by default. */
export function hubSbCloudSandbox(
  env: NodeJS.ProcessEnv = process.env,
): HubSbCloudSandbox {
  const prefix = sbCloudSandboxPrefix(env.COCALC_SB_CLOUD_SANDBOX);
  if (prefix.length) return { prefix, mode: "sandboxed" };
  if (`${env[ALLOW_UNSANDBOXED_ENV] ?? ""}`.trim() === "1") {
    return { prefix, mode: "unsandboxed-allowed" };
  }
  throw new Error(UNSANDBOXED_REFUSAL);
}

let tools: { setpriv?: string; prlimit?: string } | undefined;

function wrapperTools() {
  if (tools) return tools;
  tools = {};
  for (const dir of ["/usr/bin", "/bin"]) {
    if (!tools.prlimit && existsSync(join(dir, "prlimit"))) {
      tools.prlimit = join(dir, "prlimit");
    }
    if (!tools.setpriv && existsSync(join(dir, "setpriv"))) {
      // (--pdeathsig: util-linux 2.33+)
      const r = spawnSync(
        join(dir, "setpriv"),
        ["--pdeathsig", "KILL", "--", "true"],
        { stdio: "ignore", timeout: 5000, env: { PATH: "/usr/bin:/bin" } },
      );
      if (r.status === 0) tools.setpriv = join(dir, "setpriv");
    }
  }
  return tools;
}

/** Whether a hub-side sb-cloud run dies with the hub even when the hub is
 * killed outright (SIGKILL, OOM): setpriv --pdeathsig is available, or the
 * operator's sandbox has bwrap's --die-with-parent. (The exit hook below
 * only runs on an orderly exit.) */
export function hubSbCloudDiesWithHub(
  env: NodeJS.ProcessEnv = process.env,
  { setpriv }: { setpriv?: string } = wrapperTools(),
): boolean {
  let prefix: string[] = [];
  try {
    prefix = sbCloudSandboxPrefix(env.COCALC_SB_CLOUD_SANDBOX);
  } catch {
    return false;
  }
  // A sandbox may fork sb-cloud (bwrap does): pdeathsig, set on the
  // sandbox's process, isn't inherited across that fork, so any sandbox
  // must itself kill sb-cloud when its parent dies (SA W4 r13 SHOULD-A).
  if (prefix.length) return prefix.includes("--die-with-parent");
  return !!setpriv;
}

/** Tests only. */
export function resetHubRunToolsForTests(): void {
  tools = undefined;
}

/** The argv that runs sb-cloud on the hub: die with the hub (setpriv
 * --pdeathsig), resource limits (prlimit, else ulimit in sh), then the
 * operator's sandbox prefix, then the binary. */
export function hubSbCloudArgv(
  binary: string,
  args: string[],
  opts: {
    sandbox?: string[];
    setpriv?: string;
    prlimit?: string;
  } = {},
): string[] {
  const L = HUB_SB_CLOUD_LIMITS;
  const inner = [...(opts.sandbox ?? []), binary, ...args];
  const limited = opts.prlimit
    ? [
        opts.prlimit,
        `--cpu=${L.cpuSeconds}`,
        `--as=${L.addressSpaceBytes}`,
        `--fsize=${L.fileSizeBytes}`,
        "--core=0",
        "--",
        ...inner,
      ]
    : [
        "/bin/sh",
        "-c",
        // -v in KiB in both dash and bash; file size isn't portable here
        `ulimit -t ${L.cpuSeconds} && ulimit -v ${Math.floor(L.addressSpaceBytes / 1024)} && ulimit -c 0 && exec "$0" "$@"`,
        ...inner,
      ];
  return opts.setpriv
    ? [opts.setpriv, "--pdeathsig", "KILL", "--", ...limited]
    : limited;
}

/** SIGKILL a run's whole process group (it was spawned detached, as the
 * group's leader); its pid alone if that fails. */
function killGroup(child: ChildProcess): void {
  if (child.pid == null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

const children = new Set<ChildProcess>();
let exitHook = false;

function track(child: ChildProcess) {
  children.add(child);
  child.once("close", () => children.delete(child));
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => {
      for (const c of children) killGroup(c);
    });
  }
}

export interface HubSbCloudResult {
  /** -1: killed (timeout, abort, a signal) or couldn't start */
  exit_code: number;
  stdout: string;
  /** the process never started: nothing ran */
  not_started?: true;
  /** stdout went past maxStdoutBytes (and is then "") */
  stdout_overflow?: true;
}

/** Spawn sb-cloud on the hub (wrapped, see above) with exactly `env`.
 * stderr is read and dropped; stdout is kept up to `maxStdoutBytes`
 * (beyond it: empty, as if unreadable, and `stdout_overflow` set). A process
 * that never started is `not_started`; one that started and was killed is
 * exit -1 without it. */
export function spawnHubSbCloud({
  binary,
  args,
  env,
  timeoutMs,
  maxStdoutBytes = 16 * 1024 * 1024,
  signal,
}: {
  binary: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
  maxStdoutBytes?: number;
  /** aborted: the run is killed (SIGKILL), as at its timeout */
  signal?: AbortSignal;
}): Promise<HubSbCloudResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let bytes = 0;
    let overflow = false;
    let started = false;
    let child: ChildProcess;
    try {
      const t = wrapperTools();
      const [file, ...argv] = hubSbCloudArgv(binary, args, {
        sandbox: hubSbCloudSandbox().prefix,
        setpriv: t.setpriv,
        prlimit: t.prlimit,
      });
      child = spawn(file, argv, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // its own process group, so a kill (abort, timeout, the hub's exit)
        // reaches everything a wrapper or sandbox forked, not just the pid
        // spawned (SA W4 r13 SHOULD-A); a hub killed outright is covered
        // by pdeathsig or the sandbox's --die-with-parent
        detached: true,
      });
    } catch (err) {
      logger.warn("cloud /home: could not start sb-cloud on the hub", {
        err: `${(err as Error)?.message ?? err}`.slice(0, 300),
      });
      resolve({ exit_code: -1, stdout: "", not_started: true });
      return;
    }
    child.once("spawn", () => {
      started = true;
    });
    track(child);
    const timer = setTimeout(() => killGroup(child), timeoutMs);
    const abort = () => killGroup(child);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      bytes += chunk.length;
      if (bytes > maxStdoutBytes) {
        overflow = true;
        return;
      }
      stdout += chunk;
    });
    child.stderr!.on("data", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      // (an error after the start, e.g. a failed kill: as if killed)
      resolve(
        started
          ? { exit_code: -1, stdout: "" }
          : { exit_code: -1, stdout: "", not_started: true },
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve({
        exit_code: code ?? -1,
        stdout: overflow ? "" : stdout,
        ...(overflow ? { stdout_overflow: true as const } : {}),
      });
    });
  });
}

export interface HubSbCloudCheck {
  ok: boolean;
  /** (unused: sb-cloud has no version flag; the health check names the
   *  pinned build by its sha256) */
  version?: string;
  error?: string;
  /** how it runs: in the operator's sandbox (its command), or unsandboxed
   * under the development override */
  sandbox?: { mode: HubSbCloudSandbox["mode"]; command?: string };
}

/** Whether the hub can run its sb-cloud at all: `sb-cloud --help` (sb-cloud
 * has no version flag: `--version` is a usage error, exit 2),
 * wrapped like every run. Every save and restore needs it (the hub reads
 * R2's HEAD itself), so the binary must be built for the hub's
 * architecture, not only the VMs'. */
/** Whether `path` is a dynamically linked ELF executable: it has a
 * PT_INTERP program header (the loader it needs). A static or static-pie
 * build has none. Throws if it isn't a readable 64-bit little-endian ELF. */
export async function elfNeedsInterpreter(path: string): Promise<boolean> {
  const fh = await open(path, "r");
  try {
    const head = Buffer.alloc(64);
    const { bytesRead } = await fh.read(head, 0, 64, 0);
    if (bytesRead < 4 || head.readUInt32BE(0) !== 0x7f454c46) {
      throw new Error("not an ELF file");
    }
    if (bytesRead !== 64) throw new Error("truncated ELF header");
    if (head[4] !== 2 || head[5] !== 1) {
      throw new Error("not a 64-bit little-endian ELF file");
    }
    const phoff = Number(head.readBigUInt64LE(32));
    const phentsize = head.readUInt16LE(54);
    const phnum = head.readUInt16LE(56);
    // (an ELF64 program header is exactly 56 bytes: a crafted header can't
    //  force a large allocation)
    if (phentsize !== 56 || phnum > 4096) {
      throw new Error("bad ELF program headers");
    }
    const ph = Buffer.alloc(phentsize * phnum);
    if ((await fh.read(ph, 0, ph.length, phoff)).bytesRead !== ph.length) {
      throw new Error("truncated ELF program headers");
    }
    for (let i = 0; i < phnum; i++) {
      if (ph.readUInt32LE(i * phentsize) === 3 /* PT_INTERP */) return true;
    }
    return false;
  } finally {
    await fh.close();
  }
}

export async function checkHubSbCloud(
  binary: string,
): Promise<HubSbCloudCheck> {
  try {
    await lstat(binary);
  } catch {
    return {
      ok: false,
      error: `the sb-cloud binary is missing on the hub (${binary})`,
    };
  }
  let sandbox: HubSbCloudSandbox;
  try {
    sandbox = hubSbCloudSandbox();
  } catch (err) {
    return { ok: false, error: `${(err as Error).message}` };
  }
  const how: HubSbCloudCheck["sandbox"] = {
    mode: sandbox.mode,
    command: sandbox.prefix[0],
  };
  // The documented sandbox binds only the binary (no loader, no libraries):
  // a dynamically linked sb-cloud can't run in it, and every save's HEAD
  // check and restore decision (hub-head.ts) would fail (SA MISS 1405).
  if (sandbox.mode === "sandboxed") {
    let dynamic: boolean;
    try {
      dynamic = await elfNeedsInterpreter(binary);
    } catch (err) {
      return {
        ok: false,
        error: `the hub's sb-cloud (${binary}) can't be read as an ELF executable: ${(err as Error).message}`,
        sandbox: how,
      };
    }
    if (dynamic) {
      return {
        ok: false,
        error: `the hub's sb-cloud (${binary}) is dynamically linked: the sandbox (COCALC_SB_CLOUD_SANDBOX) binds only the binary, so it can't run there; use the static musl build`,
        sandbox: how,
      };
    }
  }
  const r = await spawnHubSbCloud({
    binary,
    args: ["--help"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    timeoutMs: 20_000,
    maxStdoutBytes: 4096,
  });
  if (r.exit_code !== 0) {
    return {
      ok: false,
      error: `\`sb-cloud --help\` failed on the hub (exit ${r.exit_code}): is the binary built for this hub's architecture (${process.arch}) and executable${sandbox.prefix.length ? ", and does the sandbox (COCALC_SB_CLOUD_SANDBOX) work" : ""}? Every cloud /home save and restore needs it.`,
      sandbox: how,
    };
  }
  return { ok: true, sandbox: how };
}

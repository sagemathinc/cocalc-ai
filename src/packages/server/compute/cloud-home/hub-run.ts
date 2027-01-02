/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Running sb-cloud ON THE HUB, over repository data that VMs can write.
//
// - Secrets (R2 credential, volume password) go only to files in a private
//   directory on tmpfs, never to disk, argv or the environment. Without a
//   private tmpfs nothing runs. The directory is removed after the run; those
//   left by a hub that crashed are swept (sweepStaleHubRunDirs).
// - Only a few runs of a kind at a time (HUB_RUN_KINDS), in this process, and fewer
//   of volumes of the same owner; the others wait, for a limited time.
// - Each run has limits on CPU time, address space and file size.
// - A run that is aborted or takes too long is killed with everything it
//   started, and its place is given to the next run only once all of that is
//   really gone.
// - It dies with the hub: PR_SET_PDEATHSIG (via setpriv), and the hub kills
//   what is left when it exits.
// - It runs in the operator's sandbox, COCALC_SB_CLOUD_SANDBOX: a JSON array
//   of argv put before the binary (e.g. bwrap with --die-with-parent). An
//   environment variable, never a site setting: it is a command line the hub
//   runs. Without one the hub refuses to run sb-cloud, except in development
//   (COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1, refused with NODE_ENV=production).
//   startHubSbCloudRunner checks all this before the first run.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants, existsSync, readdirSync, readFileSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import { sbCloudKeyFileEnv } from "./sb-cloud";
import { sbCloudCredsFile } from "./vm-secrets";
import {
  getCloudVolumePassword,
  learnCloudVolumeKeyFile,
  type CloudVolumeKeys,
} from "./volume-keys";

const logger = getLogger("server:compute:cloud-home:hub-run");

export interface HubRunLimits {
  /** runs at the same time in this process */
  concurrent: number;
  /** of them, for volumes of one owner */
  perOwner: number;
  /** a run waits this long for its turn */
  maxWaitMs: number;
  cpuSeconds: number;
  /** address space, not memory in use: it bounds that from above */
  addressSpaceBytes: number;
  /** any single file it writes (its state under HOME, on tmpfs) */
  fileSizeBytes: number;
}

export const HUB_RUN_KINDS = {
  /** reading a volume's HEAD (hub-head.ts) */
  head: {
    concurrent: 4,
    // one account's volumes, however slow, leave places for the others
    perOwner: 2,
    maxWaitMs: 5 * 60_000,
    // Enough for about a hundred key files, over a second each. A VM's user can
    // add any number, and costly ones, and sb-cloud has no option to try only
    // some. (With the volume's key file known, one.)
    cpuSeconds: 2 * 60,
    addressSpaceBytes: 4 * 1024 ** 3,
    fileSizeBytes: 64 * 1024 ** 2,
  },
  /** removing the replaced versions of a volume (retention.ts) */
  retention: {
    concurrent: 2,
    perOwner: 2,
    maxWaitMs: 5 * 60_000,
    cpuSeconds: 30 * 60,
    // Far more than it uses. It reserves more the more cores there are, and breaks or
    // hangs without that: with 300,000 files 6 GB on 16 cores, of which it used 0.2 GB.
    addressSpaceBytes: 32 * 1024 ** 3,
    fileSizeBytes: 1024 ** 3,
  },
  /** asking sb-cloud itself, without a volume (build-policy.ts): a start waits for it */
  policy: {
    concurrent: 2,
    perOwner: 2,
    maxWaitMs: 20_000,
    cpuSeconds: 20,
    addressSpaceBytes: 4 * 1024 ** 3,
    fileSizeBytes: 1024 ** 2,
  },
} satisfies Record<string, HubRunLimits>;

export type HubRunKind = keyof typeof HUB_RUN_KINDS;

// ---- where secrets go

const TMPFS_MAGIC = 0x01021994;

async function isTmpfs(path: string): Promise<boolean> {
  try {
    return Number((await statfs(path)).type) === TMPFS_MAGIC;
  } catch {
    return false;
  }
}

/** A directory that is ours alone: not a symlink, owned by us, 0700. */
async function isPrivateDir(path: string): Promise<boolean> {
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

/** The hub's private directory on tmpfs: $XDG_RUNTIME_DIR if it is one, else
 * /dev/shm/cocalc-sb-cloud-<uid>. Throws if there is none. */
export async function hubSecretsDir(shm = "/dev/shm"): Promise<string> {
  const runtime = `${process.env.XDG_RUNTIME_DIR ?? ""}`.trim();
  if (runtime && (await isPrivateDir(runtime)) && (await isTmpfs(runtime))) {
    return runtime;
  }
  if (await isTmpfs(shm)) {
    const dir = join(shm, `cocalc-sb-cloud-${process.getuid?.()}`);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
    // /dev/shm is open to everyone: it may be someone else's, or a symlink
    if (await isPrivateDir(dir)) return dir;
  }
  throw new Error(
    "the hub has no private tmpfs (XDG_RUNTIME_DIR or /dev/shm) for sb-cloud's secrets",
  );
}

const RUN_DIR = /^cocalc-sb-cloud-[a-z]+-(\d+)-[A-Za-z0-9]{6}$/;

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Remove the run directories of hubs that are gone (a crash, or killed
 * before the cleanup). Assumes that hubs sharing
 * the directory see each other's pids. Returns how many it removed. */
export async function sweepStaleHubRunDirs(root?: string): Promise<number> {
  const dir = root ?? (await hubSecretsDir());
  let removed = 0;
  for (const name of await readdir(dir)) {
    const m = RUN_DIR.exec(name);
    if (!m || processExists(Number(m[1]))) continue;
    await rm(join(dir, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

// ---- the command line

function sandboxPrefix(value: string | undefined): string[] {
  const text = `${value ?? ""}`.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    !parsed.every((a) => typeof a === "string" && a && !a.includes("\0"))
  ) {
    throw new Error(
      "COCALC_SB_CLOUD_SANDBOX must be a non-empty JSON array of strings (argv put before sb-cloud)",
    );
  }
  return parsed;
}

/** The argv put before sb-cloud. [] only with the development override;
 * throws if there is neither. */
export function hubSbCloudSandbox(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const prefix = sandboxPrefix(env.COCALC_SB_CLOUD_SANDBOX);
  const unsandboxed =
    `${env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED ?? ""}`.trim() === "1";
  if (unsandboxed && env.NODE_ENV === "production") {
    // (also if there is a sandbox: whoever loses that setting later loses it)
    throw new Error(
      "COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1 is for development only: a hub in production doesn't run sb-cloud with it",
    );
  }
  if (!prefix.length && !unsandboxed) {
    throw new Error(
      "The hub runs sb-cloud only inside a sandbox, because sb-cloud parses data a VM can write: set COCALC_SB_CLOUD_SANDBOX. For development only, COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1 runs it without one.",
    );
  }
  return prefix;
}

let tools: { setpriv: string; prlimit: string } | undefined;

/** setpriv and prlimit (util-linux). Required: without them a run would have
 * no limits, or outlive the hub. */
function wrapperTools(): { setpriv: string; prlimit: string } {
  if (tools) return tools;
  const find = (name: string) =>
    ["/usr/bin", "/bin"]
      .map((dir) => join(dir, name))
      .find((path) => existsSync(path));
  const setpriv = find("setpriv");
  const prlimit = find("prlimit");
  const works =
    setpriv &&
    prlimit &&
    // (--pdeathsig needs util-linux 2.33)
    spawnSync(setpriv, ["--pdeathsig", "KILL", "--", "true"], {
      stdio: "ignore",
      timeout: 5000,
      env: { PATH: "/usr/bin:/bin" },
    }).status === 0;
  if (!works) {
    throw new Error(
      "the hub needs setpriv (with --pdeathsig) and prlimit to run sb-cloud",
    );
  }
  return (tools = { setpriv, prlimit });
}

/** Before a hub's first run, when its worker starts: throws unless sb-cloud could
 * run here at all, as configured (a sandbox that exists, the tools, a place for the
 * secrets), and removes what an earlier hub left behind. */
export async function startHubSbCloudRunner(): Promise<void> {
  const [program] = hubSbCloudSandbox();
  if (program != null) {
    try {
      if (!isAbsolute(program)) throw new Error("not an absolute path");
      await access(program, constants.X_OK);
    } catch (err) {
      throw new Error(
        `COCALC_SB_CLOUD_SANDBOX: can't run ${program}: ${(err as Error).message}`,
      );
    }
  }
  wrapperTools();
  await sweepStaleHubRunDirs();
}

/** The argv of one run: dies with the hub, limits, sandbox, binary. */
export function hubSbCloudArgv(
  command: string[],
  opts: {
    limits: HubRunLimits;
    sandbox: string[];
    setpriv: string;
    prlimit: string;
  },
): string[] {
  const { limits } = opts;
  return [
    opts.setpriv,
    "--pdeathsig",
    "KILL",
    "--",
    opts.prlimit,
    `--cpu=${limits.cpuSeconds}`,
    `--as=${limits.addressSpaceBytes}`,
    `--fsize=${limits.fileSizeBytes}`,
    "--core=0",
    "--",
    ...opts.sandbox,
    ...command,
  ];
}

// ---- killing a run with everything it started

interface Process {
  pid: number;
  ppid: number;
  pgrp: number;
  /** tells a process from a later one with the same pid */
  started: string;
}

/** The processes running now, zombies left out. */
function listProcesses(): Process[] {
  const out: Process[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // gone meanwhile
    }
    // the command name, in parentheses, may itself hold spaces and ")"
    const f = text.slice(text.lastIndexOf(")") + 2).split(" ");
    if (f[0] === "Z" || f[0] === "X") continue;
    out.push({
      pid: Number(name),
      ppid: Number(f[1]),
      pgrp: Number(f[2]),
      started: f[19],
    });
  }
  return out;
}

const same = (a: Process) => (b: Process) =>
  a.pid === b.pid && a.started === b.started;

/** What is left of a run: what was `known` of it and is still there, its
 * process group, and every descendant of those. A sandbox may give sb-cloud a
 * session of its own, so the group alone isn't enough; and once its parent is
 * gone it is no descendant any more, so what was found must be remembered. */
function remains(root: Process, known: Process[]): Process[] {
  const all = listProcesses();
  // the group's number is free for others once the group is gone
  const reused = all.some((p) => p.pid === root.pid && !same(p)(root));
  const found = all.filter(
    (p) =>
      same(p)(root) || (!reused && p.pgrp === root.pid) || known.some(same(p)),
  );
  // (grows while it is walked)
  for (const parent of found) {
    for (const p of all) {
      if (p.ppid === parent.pid && !found.some(same(p))) found.push(p);
    }
  }
  return found;
}

function signalAll(processes: Process[], signal: "SIGSTOP" | "SIGKILL") {
  for (const { pid } of processes) {
    try {
      process.kill(pid, signal);
    } catch {
      // gone meanwhile, or not ours: it is listed again if it is still there
    }
  }
}

/** SIGKILL a run until nothing of it is left. False if something still is
 * after `ms` (e.g. stuck in the kernel); `known` then says what. */
async function killRun(
  root: Process,
  known: Process[],
  ms: number,
): Promise<boolean> {
  // stopped first, so that nothing new is started behind the listing
  for (let i = 0; i < 20; i++) {
    const found = remains(root, known);
    const isNew = found.some((p) => !known.some(same(p)));
    known.splice(0, known.length, ...found);
    if (!isNew) break;
    signalAll(found, "SIGSTOP");
  }
  const deadline = Date.now() + ms;
  while (true) {
    known.splice(0, known.length, ...remains(root, known));
    if (!known.length) return true;
    if (Date.now() >= deadline) return false;
    signalAll(known, "SIGKILL");
    await delay(50);
  }
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const running = new Set<Process>();
let exitHook = false;

function track(child: ChildProcess): Process {
  const pid = child.pid!;
  const root = listProcesses().find((p) => p.pid === pid) ?? {
    // (it ended already)
    pid,
    ppid: 0,
    pgrp: pid,
    started: "",
  };
  running.add(root);
  child.once("exit", () => running.delete(root));
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => {
      for (const r of running) signalAll(remains(r, []), "SIGKILL");
    });
  }
  return root;
}

// ---- taking turns

interface Waiting {
  owner: string;
  limits: HubRunLimits;
  start: () => void;
}
interface Turns {
  /** the owner of each run */
  running: string[];
  waiting: Waiting[];
}
const turns = new Map<HubRunKind, Turns>();

/** Waits for a turn. False if there was none in time. */
async function takeTurn(
  kind: HubRunKind,
  owner: string,
  limits: HubRunLimits,
): Promise<boolean> {
  const t = turns.get(kind) ?? { running: [], waiting: [] };
  turns.set(kind, t);
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      t.waiting.splice(t.waiting.indexOf(turn), 1);
      resolve(false);
    }, limits.maxWaitMs);
    const turn: Waiting = {
      owner,
      limits,
      start: () => {
        clearTimeout(timer);
        resolve(true);
      },
    };
    t.waiting.push(turn);
    startWaiting(t);
  });
}

/** The first ones that may, not only the first: an owner that has all of its places
 * holds up nobody else. */
function startWaiting(t: Turns) {
  t.waiting = t.waiting.filter(({ owner, limits, start }) => {
    const own = t.running.filter((other) => other === owner).length;
    if (t.running.length >= limits.concurrent || own >= limits.perOwner) {
      return true;
    }
    t.running.push(owner);
    start();
    return false;
  });
}

function endTurn(kind: HubRunKind, owner: string) {
  const t = turns.get(kind)!;
  t.running.splice(t.running.indexOf(owner), 1);
  startWaiting(t);
}

// ---- running

export type HubSbCloudResult =
  /** it ended by itself (exit_code -1: by a signal, e.g. a limit; a sandbox may
   * say 128 + the signal instead) */
  | {
      kind: "exited";
      exit_code: number;
      stdout: string;
      /** longer than is kept (MAX_STDOUT): never a whole result */
      stdout_cut: boolean;
    }
  /** killed: it took longer than its timeout, or the caller's signal.
   * (stdout_cut: it had printed too much already, and would again) */
  | { kind: "timeout" | "aborted"; stdout_cut: boolean }
  /** never started: no turn in time */
  | { kind: "busy" };

const KILL_WAIT_MS = 10_000;
/** After it exited, its output may be held open by what it left behind. */
const CLOSE_WAIT_MS = 5_000;
/** in JavaScript characters (UTF-16), not bytes */
const MAX_STDOUT = 16 * 1024 * 1024;

/** Runs a command on the hub with exactly `env`, under the kind's limits.
 * stderr is read and dropped. Throws if it can't be started. */
export async function spawnHubSbCloud({
  kind,
  owner,
  command,
  env,
  timeoutMs,
  signal,
  limits = HUB_RUN_KINDS[kind],
}: {
  kind: HubRunKind;
  /** the account whose volume it is */
  owner: string;
  /** the binary and its arguments */
  command: string[];
  env: Record<string, string>;
  /** from when it starts, not counting the wait for its turn */
  timeoutMs: number;
  signal?: AbortSignal;
  limits?: HubRunLimits;
}): Promise<HubSbCloudResult> {
  const [file, ...args] = hubSbCloudArgv(command, {
    limits,
    sandbox: hubSbCloudSandbox(),
    ...wrapperTools(),
  });
  if (!(await takeTurn(kind, owner, limits))) return { kind: "busy" };
  let child: ChildProcess;
  try {
    if (signal?.aborted) {
      endTurn(kind, owner);
      return { kind: "aborted", stdout_cut: false };
    }
    // detached: a process group of its own
    child = spawn(file, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (err) {
    endTurn(kind, owner);
    throw err;
  }
  child.on("error", () => {});
  let stdout = "";
  let stdout_cut = false;
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    stdout += chunk;
    if (stdout.length > MAX_STDOUT) {
      stdout = stdout.slice(0, MAX_STDOUT);
      stdout_cut = true;
    }
  });
  child.stderr!.resume();
  const root = track(child);

  const exited = new Promise<number>((resolve) =>
    child.once("exit", (code) => resolve(code ?? -1)),
  );
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  const ended = await Promise.race([
    exited,
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    }),
    new Promise<"aborted">((resolve) => {
      abort = () => resolve("aborted");
      if (signal?.aborted) abort();
      signal?.addEventListener("abort", abort, { once: true });
    }),
  ]);
  clearTimeout(timer);
  if (abort) signal?.removeEventListener("abort", abort);

  // its last output
  if (typeof ended === "number") {
    await Promise.race([closed, delay(CLOSE_WAIT_MS)]);
  }
  // all of a killed run, or what an ended one left behind
  const known: Process[] = [];
  const gone = await killRun(root, known, KILL_WAIT_MS);
  child.stdout!.destroy();
  child.stderr!.destroy();
  if (gone) {
    endTurn(kind, owner);
  } else {
    logger.error(
      "cloud /home: a killed sb-cloud is still there; keeping its place until it is gone",
      { kind, pids: known.map((p) => p.pid) },
    );
    void (async () => {
      while (!(await killRun(root, known, 60_000)));
      endTurn(kind, owner);
    })();
  }
  if (typeof ended === "string") return { kind: ended, stdout_cut };
  return {
    kind: "exited",
    exit_code: ended,
    stdout,
    stdout_cut,
  };
}

export interface HubSbCloudVolume extends CloudVolumeKeys {
  owner_account_id: string;
  bucket: string;
}

/** One sb-cloud command on a volume, on the hub. Its secrets are only in
 * files (0600) of a directory of its own; its environment is only what it
 * needs, nothing of the hub's. Learns the volume's key file from the
 * output. */
export async function runHubSbCloud({
  kind,
  volume,
  args,
  binary,
  account_id,
  credentials,
  timeoutMs,
  signal,
  spawnRun = spawnHubSbCloud,
}: {
  kind: HubRunKind;
  volume: HubSbCloudVolume;
  args: string[];
  /** the path of the hub's pinned sb-cloud */
  binary: string;
  account_id: string;
  credentials: Parameters<typeof sbCloudCredsFile>[0]["credentials"];
  timeoutMs: number;
  signal?: AbortSignal;
  spawnRun?: typeof spawnHubSbCloud;
}): Promise<HubSbCloudResult> {
  // (before any secret is written)
  hubSbCloudSandbox();
  const dir = await mkdtemp(
    join(await hubSecretsDir(), `cocalc-sb-cloud-${kind}-${process.pid}-`),
  );
  try {
    const home = join(dir, "home");
    const creds = join(dir, "creds");
    const password = join(dir, "password");
    const secret = { mode: 0o600, flag: "wx" };
    await mkdir(home, { mode: 0o700 });
    await writeFile(
      creds,
      sbCloudCredsFile({ account_id, credentials }),
      secret,
    );
    await writeFile(password, await getCloudVolumePassword(volume), secret);
    const result = await spawnRun({
      kind,
      owner: volume.owner_account_id,
      command: [binary, ...args],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        SBCLOUD_HOST: "cocalc-hub",
        SBCLOUD_CREDS: creds,
        SBCLOUD_PASSWORD_FILE: password,
        SBCLOUD_BUCKET: volume.bucket,
        SBCLOUD_NAME: volume.id,
        SBCLOUD_NO_KEY_CACHE: "1",
        ...sbCloudKeyFileEnv(volume.key_file),
      },
      timeoutMs,
      signal,
    });
    if (result.kind === "exited") await learnCloudVolumeKeyFile(volume, result);
    return result;
  } finally {
    // (not an error of the run: what it said counts)
    await rm(dir, { recursive: true, force: true }).catch((err) =>
      logger.error(
        "cloud /home: could not remove the secrets of a run; they stay until another hub starts",
        { dir, err: `${(err as Error)?.message ?? err}` },
      ),
    );
  }
}

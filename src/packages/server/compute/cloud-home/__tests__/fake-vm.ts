/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM's server for tests: the hub's real commands run in a real shell on this
// machine, only with other paths, and with a stand-in for sb-cloud that keeps the
// "volume" in a folder. So the check of the folder, the secrets on tmpfs and the
// order of the commands are the real ones. No SSH, no R2, no provider.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, after, getPool } from "@cocalc/server/test";
import type { mintCloudVolumeCredentials } from "../credentials";
import type { HubHead } from "../hub-head";
import type { CloudHomeServer } from "../run";
import type { VmShellResult } from "../vm-ssh";
import {
  cloudHomeInstance,
  getVmCloudVolume,
  type CloudVolume,
} from "../volumes";

const SB_CLOUD = String.raw`#!/usr/bin/env python3
import hashlib, json, os, shutil, signal, sys, time
r2 = os.path.dirname(os.path.abspath(__file__))
def path(name): return os.path.join(r2, name)
def read(name, default=None):
    try:
        with open(path(name)) as f: return json.load(f)
    except FileNotFoundError: return default
def write(name, value):
    with open(path(name), "w") as f: json.dump(value, f)
def end(code, **result):
    print(json.dumps({"key_file": "c" * 64, **result})); sys.exit(code)
# (whether another run hasn't ended yet)
try:
    os.kill(int(open(path("running")).read()), 0)
    write("overlapped", True)
except (FileNotFoundError, ProcessLookupError, ValueError): pass
open(path("running"), "w").write(str(os.getpid()))
creds = dict(l.strip().split("=", 1) for l in open(os.environ["SBCLOUD_CREDS"]) if "=" in l)
password = open(os.environ["SBCLOUD_PASSWORD_FILE"]).read()
op, args = sys.argv[1], sys.argv[2:]
with open(path("runs"), "a") as f:
    f.write(json.dumps({"op": op, "args": args, "token": creds["session_token"],
                        "password": len(password), "cache": os.environ.get("XDG_CACHE_HOME"),
                        "key_file": os.environ.get("SBCLOUD_KEY_FILE")}) + "\n")
said = read("says", {}).get(op)
if said:
    if said.get("stubborn"): signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if said.get("sleep"): time.sleep(said["sleep"])
    sys.stderr.write(said.get("stderr", ""))
    if said.get("stdout") is not None: print(said["stdout"])
    if "exit" in said: sys.exit(said["exit"])
if op != "pull" and not creds["session_token"].startswith("object-read-write"):
    end(1, error="read-only")
head = read("head")
if op == "init":
    write("repo", True); end(0, head=head)
if not read("repo"): end(1, error="no repository")
named = dict(zip(args, args[1:]))
folder = (named.get("--to") or args[-1]).replace("//", "/")
base = os.path.join(os.environ["HOME"], "base")
def size():
    return sum(os.path.getsize(os.path.join(d, n)) for d, _, names in os.walk(folder) for n in names)
def tree(top):
    found = {}
    for d, dirs, names in os.walk(top):
        for n in dirs + names:
            p = os.path.join(d, n)
            found[os.path.relpath(p, top)] = (
                os.readlink(p) if os.path.islink(p) else None if os.path.isdir(p) else open(p, "rb").read())
    return found
if op == "push":
    if head and (not os.path.exists(base) or open(base).read() != head["snapshot"]):
        end(3, error="stale", head=head)
    # (all this as the real one does it: an empty folder is refused only where it would
    # replace something, and if nothing is new, HEAD stays as it is)
    if head and not os.listdir(folder) and os.listdir(path(head["snapshot"])):
        end(1, refused="empty-folder")
    if head and tree(folder) == tree(path(head["snapshot"])):
        end(0, head=head, unchanged=True, summary={"data_added": 0, "total_bytes_processed": size()})
    generation = (head or {"generation": 0})["generation"] + 1
    snapshot = hashlib.sha256(b"%d %f" % (generation, time.time())).hexdigest()
    shutil.copytree(folder, path(snapshot), symlinks=True)
    head = {"generation": generation, "snapshot": snapshot}
    write("head", head)
    os.makedirs(os.environ["HOME"], exist_ok=True)
    open(base, "w").write(snapshot)
    end(0, head=head, summary={"data_added": 7, "total_bytes_processed": size()})
if op == "pull":
    sys.stderr.write(json.dumps({"phase": "restore", "bytes_done": 5, "bytes_total": 9, "path": "/secret"}) + "\n")
    if os.path.exists(os.path.join(folder, "refuse-me")): end(1, refused="other-version")
    shutil.copytree(path(named["--rev"]), folder, symlinks=True, dirs_exist_ok=True)
    os.makedirs(os.environ["HOME"], exist_ok=True)
    open(base, "w").write(named["--rev"])
    end(0, head=head, restored=named["--rev"])
end(2, error="usage")
`;

const secrets = mkdtempSync(join(tmpdir(), "cloud-home-secrets-"));
const originalKeyPath = process.env.COCALC_SITE_MASTER_KEY_PATH;
const made: string[] = [];

/** A database, and a master key that isn't this machine's. */
export function useCloudHomeDatabase() {
  // (each test starts many real processes, slow on a busy machine)
  jest.setTimeout(60_000);
  beforeAll(async () => {
    process.env.COCALC_SITE_MASTER_KEY_PATH = join(secrets, "site-master-key");
    await before({ noConat: true });
  }, 60_000);
  afterAll(async () => {
    if (originalKeyPath == null) delete process.env.COCALC_SITE_MASTER_KEY_PATH;
    else process.env.COCALC_SITE_MASTER_KEY_PATH = originalKeyPath;
    for (const dir of [secrets, ...made]) {
      rmSync(dir, { recursive: true, force: true });
    }
    await after();
  });
}

function makeDir(root = tmpdir()): string {
  const dir = mkdtempSync(join(root, "cloud-home-vm-"));
  made.push(dir);
  return dir;
}

export interface Run {
  op: string;
  args: string[];
  /** `<permission>:<lifetime in seconds>:<reason>` */
  token: string;
  password: number;
  cache: string;
  /** the hint which of the volume's key files the password opens */
  key_file: string | null;
}

/** What R2 has of one volume, and what the stand-in says next. */
export class FakeR2 {
  readonly dir = makeDir();
  /** instead of what is there */
  hubReads: HubHead | undefined;
  constructor() {
    writeFileSync(join(this.dir, "sb-cloud"), SB_CLOUD);
    chmodSync(join(this.dir, "sb-cloud"), 0o755);
  }
  private json(name: string) {
    const file = join(this.dir, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  }
  get head(): { generation: number; snapshot: string } | null {
    return this.json("head");
  }
  set head(head) {
    writeFileSync(join(this.dir, "head"), JSON.stringify(head));
  }
  /** the files of the last save */
  get files(): string[] {
    return this.head
      ? readdirSync(join(this.dir, this.head.snapshot)).filter(
          (name) => name !== ".ssh",
        )
      : [];
  }
  get runs(): Run[] {
    const file = join(this.dir, "runs");
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").trim().split("\n");
    return lines.map((line) => JSON.parse(line));
  }
  /** Two ran at once, some time. */
  get overlapped(): boolean {
    return !!this.json("overlapped");
  }
  /** From now on `op` prints this and exits so. {} ends it. */
  say(
    says: Record<
      string,
      {
        exit?: number;
        stdout?: string;
        stderr?: string;
        /** seconds, before it does anything */
        sleep?: number;
        /** SIGTERM doesn't end it */
        stubborn?: boolean;
      }
    >,
  ) {
    writeFileSync(join(this.dir, "says"), JSON.stringify(says));
  }
  readHead = async (): Promise<HubHead> =>
    this.hubReads ??
    (this.head ? { kind: "head", ...this.head } : { kind: "none" });
}

const mint = (async ({ permission, ttl_seconds, reason }) => {
  const id = randomUUID();
  return {
    access_key_id: "key",
    secret_access_key: "SECRET",
    session_token: `${permission}:${ttl_seconds}:${reason}`,
    expires_in_seconds: ttl_seconds,
    expires_at: new Date(Date.now() + ttl_seconds! * 1000),
    prefixes: [],
    permission,
    credential_id: id,
  };
}) as typeof mintCloudVolumeCredentials;

/** its sha256 */
export const FAKE_BUILD = "f".repeat(64);

/** A new, empty disk with a shell. */
export class FakeServer implements CloudHomeServer {
  readonly dir = makeDir();
  /** /home */
  readonly homes = join(this.dir, "homes");
  readonly home = join(this.homes, "user");
  /** the secrets' folder, on tmpfs */
  readonly run = join("/dev/shm", `cloud-home-vm-${randomUUID()}`);
  readonly commands: string[] = [];
  readonly progress: object[] = [];
  readonly installs: number[] = [];
  /** how often the user's processes were ended */
  quiesced = 0;
  /** The connection is lost so many ms after a command began. The command goes on, as
   * on a real VM. */
  dropAfterMs?: number;
  /** What runs instead of a command: to break a program off at some line */
  edit: (command: string) => string = (command) => command;
  /** the server's own note that it has /home */
  get mark(): any {
    const file = join(this.dir, "state", "restored-home.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  }
  /** as if something had changed it */
  set mark(value: object) {
    writeFileSync(
      join(this.dir, "state", "restored-home.json"),
      JSON.stringify(value),
    );
  }
  /** Called before each command: may throw, or answer instead. */
  intercept?: (
    command: string,
  ) => Promise<Partial<VmShellResult> | void> | Partial<VmShellResult> | void;
  readonly r2 = {
    account_id: "acct",
    api_token: "API-TOKEN",
    parent_access_key_id: "parent",
  };
  readonly mint = mint;
  limits?: CloudHomeServer["limits"];
  constructor(
    readonly instance: string,
    readonly volume: FakeR2,
  ) {
    made.push(this.run);
    mkdirSync(this.home, { recursive: true });
    mkdirSync(join(this.dir, "state", "home"), { recursive: true });
    mkdirSync(join(this.dir, "bin"));
    // (a container's file system may have no UUID)
    writeFileSync(
      join(this.dir, "bin", "findmnt"),
      "#!/bin/sh\necho uuid-1\n",
      {
        mode: 0o755,
      },
    );
  }
  keys = ["ssh-ed25519 AAAA user", "ssh-ed25519 BBBB hub"];
  sshKeys = async () => this.keys;
  readHead = () => this.volume.readHead();
  install = async () => {
    this.installs.push(Date.now());
    return FAKE_BUILD;
  };
  onProgress = (progress: object) => {
    this.progress.push(progress);
  };
  write(name: string, text = name) {
    writeFileSync(join(this.home, name), text);
  }
  get files(): string[] {
    // (without the VM's SSH keys: they are in every one)
    return readdirSync(this.home)
      .filter((name) => name !== ".ssh")
      .sort();
  }
  /** what /home takes on the disk */
  get homeBytes(): number {
    return parseInt(execFileSync("du", ["-s", "-B1", this.home]).toString());
  }
  shell = {
    run: async (
      command: string,
      opts: {
        stdin?: string | Buffer;
        timeoutMs?: number;
        onStderr?: (chunk: string) => void;
      } = {},
    ): Promise<VmShellResult> => {
      this.commands.push(command);
      let instead = await this.intercept?.(command);
      // Never run here: it would end the processes of whoever runs the tests.
      // (sbCloudRunCommand ends only the process group that it started itself)
      const others = command
        .replaceAll("os.killpg(run.pid, signal.SIGKILL)", "")
        // (vm-restore.ts: as this user, on this server's own folders)
        .replace(/^sudo -n (?=python3 )[^]*\.cocalc-restore[^]*$/, "");
      if (!instead && /sudo|authorized_keys|kill/i.test(others)) {
        if (!command.includes("quiesce:")) throw new Error("not in a test");
        this.quiesced += 1;
        instead = {};
      }
      if (instead) {
        return {
          exit_code: 0,
          stdout: "",
          stdout_cut: false,
          stderr: "",
          ...instead,
        };
      }
      const here = this.edit(command)
        .replaceAll(
          "/usr/local/bin/sb-cloud",
          join(this.volume.dir, "sb-cloud"),
        )
        .replaceAll("/dev/shm/sb-cloud", this.run)
        .replaceAll("/var/lib/sb-cloud", join(this.dir, "state"))
        .replaceAll("/home/user", this.home)
        .replaceAll("/home/.cocalc-", `${this.homes}/.cocalc-`)
        .replace(/^sudo -n (?=python3 )/, "");
      return await new Promise((resolve) => {
        const child = spawn("sh", ["-c", here], {
          // (to end all that it started)
          detached: true,
          env: {
            PATH: `${join(this.dir, "bin")}:${process.env.PATH}`,
            HOME: this.home,
            // (as a user's session may have it)
            XDG_CACHE_HOME: join(this.home, ".cache"),
          },
        });
        let [stdout, stderr] = ["", ""];
        // Only the hub's SSH client ends then, not what runs on the VM.
        const lost = (exit_code: number, stderr: string) => () => {
          for (const io of child.stdio) io?.destroy();
          resolve({ exit_code, stdout, stdout_cut: false, stderr });
        };
        const timer = setTimeout(lost(128, ""), opts.timeoutMs ?? 60_000);
        const drop = this.dropAfterMs
          ? setTimeout(lost(255, "connection lost\n"), this.dropAfterMs)
          : undefined;
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
          opts.onStderr?.(`${chunk}`);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          clearTimeout(drop);
          resolve({
            exit_code: code ?? 128,
            stdout,
            stdout_cut: false,
            stderr,
          });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(opts.stdin ?? "");
      });
    },
  };
}

export async function makeVm(): Promise<{ id: string; owner: string }> {
  const vm = { id: randomUUID(), owner: randomUUID() };
  await getPool().query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'ready', 'running', 1, NOW())`,
    [vm.id, vm.owner],
  );
  await getPool().query(
    "INSERT INTO accounts (account_id, email_address) VALUES ($1, $2)",
    [vm.owner, `${vm.owner}@example.com`],
  );
  return vm;
}

/** The VM's first server, not started from anything yet. */
export async function firstServer(volume = new FakeR2()) {
  const vm = await makeVm();
  const server = new FakeServer(
    cloudHomeInstance({ id: vm.id, instance_generation: 1 }),
    volume,
  );
  return { vm, volume, server };
}

/** The VM is started again: a new server with a new disk. */
export async function nextServer(vm: { id: string }, volume: FakeR2) {
  const { rows } = await getPool().query(
    `UPDATE compute_vms SET instance_generation = instance_generation + 1,
            desired_state='running', state='starting'
      WHERE id=$1 RETURNING instance_generation`,
    [vm.id],
  );
  const { instance_generation } = rows[0];
  return new FakeServer(
    cloudHomeInstance({ id: vm.id, instance_generation }),
    volume,
  );
}

export const placement = async () => ({
  bucket: "test-bucket",
  region: "enam",
});

export async function volumeOf(vm: { id: string }): Promise<CloudVolume> {
  return (await getVmCloudVolume(vm.id))!;
}

export const setVolume = (vm: { id: string }, set: string) =>
  getPool().query(`UPDATE compute_cloud_volumes SET ${set} WHERE vm_id=$1`, [
    vm.id,
  ]);

export async function auditActions(volume_id: string): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT action FROM compute_resource_events
      WHERE resource_id=$1 AND action NOT LIKE '%credential%'
      ORDER BY created_at`,
    [volume_id],
  );
  return rows.map(({ action }) => action);
}

/** Time goes by, for the rows and so for the hub. */
export const elapse = (vm: { id: string }, ms: number) => {
  const columns = [
    "stop_attempt_at",
    "stop_paid_until",
    "push_started_at",
    "last_push_error_at",
    "last_push_at",
    "last_restore_at",
    "unpaid_counted_at",
    "retention_removal_began",
    "retention_removal_ended",
  ];
  const set = columns.map((c) => `${c} = ${c} - interval '${ms} milliseconds'`);
  return setVolume(vm, set.join(", "));
};

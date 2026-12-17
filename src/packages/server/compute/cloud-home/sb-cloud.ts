/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// sb-cloud on a managed VM: the commands the worker runs over SSH, and how
// their results are read. A VM with a cloud /home keeps it in R2 (one
// sb-cloud volume per role) and its own disk is a working copy: restored at
// start, pushed on a timer and before the server is deleted.
//
// Contract: sagemathinc/sagebrush-agent cloud/README.md (@sagebrush-cloud-cli).
// Safety rules (agreed with @sagebrush-gpu3, Dec 15 2026):
// - the worker never passes --force (a push from a folder without a
//   completed pull has no base and exits 3 instead of overwriting HEAD);
// - a volume is never pushed before its own pull exited 0;
// - a commit is confirmed by its HEAD, not only by exit 0.

export type CloudVolumeRole = "home" | "ckpt" | "base";

/** Where each role lives on the VM, relative to the user's home. */
export const CLOUD_VOLUME_MOUNT: Record<CloudVolumeRole, string> = {
  home: "",
  ckpt: "ckpt",
  base: "models/base",
};

/** Secrets on the VM live on tmpfs, never on a disk or in the synced /home.
 * /dev/shm, not /run: on RunPod pods /run is on the container's overlayfs
 * root and an unprivileged pod can't mount a tmpfs (checked Dec 16, 2026).
 * State has a directory of its own (HOME for sb-cloud). */
export const SB_CLOUD_RUN_DIR = "/dev/shm/sb-cloud";
export const SB_CLOUD_STATE_HOME = "/var/lib/sb-cloud";
export const SB_CLOUD_BIN = "/usr/local/bin/sb-cloud";

/** Never to be pushed: caches that are large and rebuilt on demand. sb-cloud
 * (main 8d41f089) has no exclude option yet, so the VM keeps them off /home:
 * the bootstrap points UV_CACHE_DIR, PIP_CACHE_DIR (and HF_HOME) at local
 * disk. Kept here for when sb-cloud gains excludes. */
export const SB_CLOUD_DEFAULT_EXCLUDES = [
  ".cache/pip",
  ".cache/uv",
  ".cache/huggingface",
  ".local/share/uv",
];

export const SB_CLOUD_EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  /** someone else pushed: never overwrite, alert */
  stale: 3,
  /** both changed (sync only) */
  bothChanged: 4,
  /** HEAD problem: repair-head --plan, then repair-head (#1011) */
  headProblem: 5,
} as const;

function safeName(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error("invalid sb-cloud volume name");
  }
  return name;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function roleDir(role: CloudVolumeRole): string {
  return `${SB_CLOUD_RUN_DIR}/${role}`;
}

/** The environment of every sb-cloud run for a volume: credentials and the
 * password only as files (never argv or env values), no cached master key
 * on disk, state outside /home. */
/** sb-cloud records this instead of the machine's hostname (HEAD's host,
 * bases, snapshots, conflict names; sagebrush-agent #1041): the VM's id,
 * stable across instances and providers, and nothing identifying a user. */
export function sbCloudHostId(vmId: string): string {
  const id = `vm-${vmId}`;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new Error("invalid VM id for sb-cloud");
  }
  return id;
}

function envFor(opts: {
  role: CloudVolumeRole;
  bucket: string;
  name: string;
  vmId?: string;
}): string {
  const dir = roleDir(opts.role);
  return [
    ...(opts.vmId ? [`SBCLOUD_HOST=${sbCloudHostId(opts.vmId)}`] : []),
    `HOME=${SB_CLOUD_STATE_HOME}/${opts.role}`,
    `SBCLOUD_CREDS=${dir}/creds`,
    `SBCLOUD_PASSWORD_FILE=${dir}/password`,
    `SBCLOUD_BUCKET=${shellQuote(opts.bucket)}`,
    `SBCLOUD_NAME=${shellQuote(safeName(opts.name))}`,
    "SBCLOUD_NO_KEY_CACHE=1",
  ].join(" ");
}

/** The VM-side directory a role restores into or pushes from. */
export function cloudVolumePath(role: CloudVolumeRole, staging = false) {
  const rel = CLOUD_VOLUME_MOUNT[role];
  if (role === "ckpt" && staging) return "/home/user/.ckpt-restoring";
  return rel ? `/home/user/${rel}` : "/home/user";
}

/** The shell command (run as the VM user) for one sb-cloud operation. */
export function sbCloudCommand(opts: {
  /** head: the volume's HEAD in R2 only (`status --json`, no folder) */
  op: "init" | "pull" | "push" | "status" | "head";
  role: CloudVolumeRole;
  bucket: string;
  name: string;
  /** recorded as the writer instead of the hostname */
  vmId?: string;
}): string {
  if (opts.role === "base" && opts.op === "push") {
    throw new Error("a course base volume is read-only: never pushed");
  }
  const env = envFor(opts);
  const flags = ["--json", "--progress"];
  let args: string[];
  switch (opts.op) {
    case "init":
      args = ["init", "--json"];
      break;
    case "pull":
      // ckpt restores into a staging directory, renamed when complete, so
      // a trainer never writes into (or rotates away) a half-restored tree
      args = [
        "pull",
        ...flags,
        "--to",
        shellQuote(cloudVolumePath(opts.role, opts.role === "ckpt")),
      ];
      break;
    case "push":
      // (sb-cloud has no excludes yet: caches are kept off /home instead,
      // see SB_CLOUD_DEFAULT_EXCLUDES)
      args = ["push", ...flags, shellQuote(cloudVolumePath(opts.role))];
      break;
    case "status":
      args = ["status", "--json", shellQuote(cloudVolumePath(opts.role))];
      break;
    case "head":
      args = ["status", "--json"];
      break;
  }
  return `env ${env} ${SB_CLOUD_BIN} ${args.join(" ")}`;
}

/** After a successful ckpt pull: the staging directory becomes ~/ckpt. */
export function finishCkptRestoreCommand(): string {
  const staging = cloudVolumePath("ckpt", true);
  const live = cloudVolumePath("ckpt");
  return `test ! -e ${live} && mv ${staging} ${live}`;
}

export type SbCloudOutcome =
  | {
      kind: "ok";
      head?: { generation?: number; snapshot?: string };
      /** a push's new data, from its --json summary (data_added) */
      added?: number;
    }
  | { kind: "stale"; found?: { generation?: number; snapshot?: string } }
  | { kind: "head-problem" }
  | { kind: "credentials-expired" }
  | { kind: "error"; message: string };

/** What an sb-cloud run's exit code and --json stdout mean for the worker. */
export function classifySbCloudResult(result: {
  exit_code: number;
  stdout: string;
  stderr: string;
}): SbCloudOutcome {
  let json: any;
  try {
    json = JSON.parse(result.stdout.trim().split("\n").pop() || "{}");
  } catch {
    json = {};
  }
  // only a well-formed HEAD is believed: a 64-hex snapshot id and a
  // non-negative integer generation (anything else is treated as none)
  const head =
    json?.head &&
    typeof json.head.snapshot === "string" &&
    /^[0-9a-f]{64}$/.test(json.head.snapshot) &&
    Number.isSafeInteger(json.head.generation) &&
    json.head.generation >= 0
      ? { generation: json.head.generation, snapshot: json.head.snapshot }
      : undefined;
  // a push's summary: only the one number, and only if well-formed
  const dataAdded = json?.summary?.data_added;
  const added =
    Number.isSafeInteger(dataAdded) && dataAdded >= 0 ? dataAdded : undefined;
  switch (result.exit_code) {
    case SB_CLOUD_EXIT.ok:
      return added == null ? { kind: "ok", head } : { kind: "ok", head, added };
    case SB_CLOUD_EXIT.stale:
      return { kind: "stale", found: head };
    case SB_CLOUD_EXIT.headProblem:
      return { kind: "head-problem" };
  }
  // Only stderr, sanitized as a whole BEFORE anything else looks at it;
  // then only its last few non-JSON lines are kept. stdout (--json) and the
  // --progress JSON lines are never kept. This text is stored and shown.
  const message =
    sanitizeSbCloudText(boundedTail(result.stderr ?? "", 20_000))
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("{"))
      .slice(-5)
      .join("\n")
      .slice(-1000) || `sb-cloud failed (exit ${result.exit_code})`;
  if (/expired/i.test(message) && /credential|token/i.test(message)) {
    return { kind: "credentials-expired" };
  }
  return { kind: "error", message };
}

/** The HEAD in R2 from `sb-cloud status --json` (op "head"): "none" only
 * when it says so explicitly (`"head": null`); anything not well-formed is
 * "unknown", never taken as an empty volume. */
export function parseSbCloudHead(result: {
  exit_code: number;
  stdout: string;
}):
  | { kind: "head"; generation: number; snapshot: string }
  | { kind: "none" }
  | { kind: "unknown" } {
  if (result.exit_code !== SB_CLOUD_EXIT.ok) return { kind: "unknown" };
  let json: any;
  try {
    json = JSON.parse(result.stdout.trim().split("\n").pop() || "");
  } catch {
    return { kind: "unknown" };
  }
  if (json == null || typeof json !== "object" || !("head" in json)) {
    return { kind: "unknown" };
  }
  if (json.head === null) return { kind: "none" };
  const h = json.head;
  if (
    typeof h?.snapshot === "string" &&
    /^[0-9a-f]{64}$/.test(h.snapshot) &&
    Number.isSafeInteger(h.generation) &&
    h.generation >= 0
  ) {
    return { kind: "head", generation: h.generation, snapshot: h.snapshot };
  }
  return { kind: "unknown" };
}

/** A push is confirmed only if it reports a HEAD newer than the one the
 * VM restored from (or pushed last). */
export function pushConfirmed(
  outcome: SbCloudOutcome,
  previousGeneration: number | undefined,
): boolean {
  if (outcome.kind !== "ok" || outcome.head?.generation == null) return false;
  return (
    previousGeneration == null || outcome.head.generation > previousGeneration
  );
}

export type SbCloudProgress = {
  phase: string;
  files_done?: number;
  files_total?: number;
  bytes_done?: number;
  bytes_total?: number;
  bytes_per_second?: number;
  /** this phase ended */
  end?: boolean;
  /** the final line */
  done?: boolean;
  exit_code?: number;
  /** on the final line: bytes the command transferred */
  bytes?: number;
  head?: { generation?: number; snapshot?: string };
};

/** The latest progress from `--progress` JSON lines on stderr
 * (sagebrush-agent #1012). Non-JSON lines (warnings) are ignored; a
 * partial last line is left for the next chunk. Returns the rest to keep. */
export function parseSbCloudProgress(buffer: string): {
  latest?: SbCloudProgress;
  rest: string;
} {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  let latest: SbCloudProgress | undefined;
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j?.phase !== "string") continue;
      latest = {
        ...j,
        done: j.phase === "done",
      };
    } catch {
      // not a progress line
    }
  }
  return { latest, rest };
}

/** "Restoring /home: 3.1 of 30 GB, 170 MB/s" style text for the VM status. */
export function describeSbCloudProgress(
  what: string,
  p: SbCloudProgress,
): string {
  const gb = (n: number) =>
    n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
  const parts = [what];
  if (p.bytes_done != null) {
    parts.push(
      p.bytes_total != null
        ? `${gb(p.bytes_done)} of ${gb(p.bytes_total)}`
        : gb(p.bytes_done),
    );
  }
  if (p.bytes_per_second) parts.push(`${gb(p.bytes_per_second)}/s`);
  return parts.length > 1 ? `${parts[0]}: ${parts.slice(1).join(", ")}` : what;
}

/** Never part of a saved /home: SSH host private keys (an older bootstrap
 * kept a VM's identity in ~/.cocalc-managed-vm/ssh-host-keys, and anyone
 * with the volume could then impersonate the VM). Run after every restore
 * and before every push of the home volume, as a backstop: the bootstrap of
 * a VM without a home volume keeps its host keys in /etc/ssh. */
export const HOME_SCRUB_COMMAND = `rm -rf -- "$HOME/.cocalc-managed-vm/ssh-host-keys" && { test ! -d "$HOME/.ssh" || find "$HOME/.ssh" -maxdepth 1 -type f -name '*_host_*' -delete; }`;

/** A file a training job holds while it writes a checkpoint (e.g. from a
 * TrainerCallback); the periodic save skips while it exists. */
export const CHECKPOINT_LOCK_FILE = ".cocalc-checkpoint-writing";

/** Exits 0 while a checkpoint is being written: the lock file exists, or a
 * file under ~/ckpt changed in the last 60 s. */
export const CHECKPOINT_BEING_WRITTEN_COMMAND = `test -e "$HOME/${CHECKPOINT_LOCK_FILE}" || { test -d "$HOME/ckpt" && test -n "$(find "$HOME/ckpt" -xdev -newermt '-60 seconds' -print -quit 2>/dev/null)"; }`;

/** Before the final save at stop: nothing of the user's may write to /home
 * after it is scanned. Run as the VM user (passwordless sudo), over the
 * hub's own SSH session:
 * - sshd's key file for the user (root-owned, the only one it reads on a
 *   cloud /home VM) is replaced by the hub's controller key alone, so no
 *   user or project can log in again;
 * - then every process of the user outside this SSH session (kernels,
 *   terminals, servers, other SSH sessions) is stopped: TERM, then KILL
 *   after 10 s;
 * - exits 0 only when a final listing of the user's processes succeeded
 *   and found none left (zombies aside). Any listing that fails, or a
 *   process still running after KILL, makes it exit non-zero with a short
 *   message on stderr; if this session's ancestors can't be determined,
 *   nothing is signalled.
 * POSIX sh; signals go through the external kill (via env).
 * Processes the user started as root (sudo) are not covered. */
export function quiesceUserCommand(controllerPublicKey: string): string {
  const key = `${controllerPublicKey ?? ""}`.trim();
  if (
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+( [^\n'\\]*)?$/.test(
      key,
    )
  ) {
    throw new Error("invalid controller SSH public key");
  }
  const encoded = Buffer.from(`${key}\n`).toString("base64");
  return [
    "set -e",
    `t=$(mktemp)`,
    `printf %s ${encoded} | base64 -d > "$t"`,
    `sudo -n install -d -m 0755 -o root -g root /etc/ssh/authorized_keys.d`,
    `sudo -n install -m 0644 -o root -g root "$t" /etc/ssh/authorized_keys.d/user`,
    `rm -f "$t"`,
    "set +e",
    `fail() { echo "quiesce: $1" >&2; exit 1; }`,
    `num() { case "$1" in ''|*[!0-9]*) return 1;; esac; }`,
    `u=$(id -u) && num "$u" || fail "could not determine the user"`,
    // this shell's session and its ancestors are never signalled: the
    // per-connection sshd process runs as the user in another session, and
    // killing it would cut the hub's own connection
    `s=$(ps -o sid= -p $$) || fail "could not determine this session"`,
    `s=$(printf %s "$s" | tr -d ' ') && num "$s" || fail "could not determine this session"`,
    `a=" "; p=$$; n=0`,
    `while [ "$p" -gt 1 ]; do`,
    `  n=$((n + 1)); [ "$n" -le 256 ] || fail "could not determine this session's ancestors"`,
    `  a="$a$p "`,
    `  q=$(ps -o ppid= -p "$p") || fail "could not determine this session's ancestors"`,
    `  p=$(printf %s "$q" | tr -d ' ') && num "$p" || fail "could not determine this session's ancestors"`,
    `done`,
    // sets $others to the eligible pids (one per line); non-zero unless the
    // listing succeeded and parsed. Zombies can't write and are skipped.
    `list() {`,
    `  out=$(ps -o pid=,sid=,stat= -u "$u") || return 1`,
    `  others=$(printf '%s\\n' "$out" | awk -v s="$s" -v a="$a" 'NF == 0 {next} NF != 3 || $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ {bad = 1; next} $2 != s && index(a, " " $1 " ") == 0 && $3 !~ /^Z/ {print $1} END {exit bad ? 2 : 0}') || return 1`,
    `}`,
    `list || fail "could not list the user's processes"`,
    `if [ -n "$others" ]; then env kill -TERM $others 2>/dev/null; fi`,
    `for i in 1 2 3 4 5 6 7 8 9 10; do`,
    `  list || fail "could not list the user's processes"`,
    `  [ -z "$others" ] && break`,
    `  sleep 1`,
    `done`,
    `if [ -n "$others" ]; then env kill -KILL $others 2>/dev/null; fi`,
    `for i in 1 2 3 4 5; do`,
    `  list || fail "could not list the user's processes"`,
    `  [ -z "$others" ] && break`,
    `  sleep 1`,
    `done`,
    `if [ -n "$others" ]; then fail "$(printf '%s\\n' "$others" | wc -l | tr -d ' ') user process(es) still running"; fi`,
    "exit 0",
  ].join("\n");
}

/** The end of a long text, starting at a line boundary (so no line is
 * cut mid-token). */
function boundedTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : "";
}

// name parts capped at 64 characters: linear on any input
const SECRET_KEY_NAMES =
  /\b([A-Za-z0-9_.-]{0,64}(?:token|secret|signature|credential|password|passwd|auth|key)[A-Za-z0-9_.-]{0,64})(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;]+)/gi;

/** Text from sb-cloud that the hub keeps (errors stored on the volume and
 * shown on the VM). Applied to the whole message before it is split,
 * stored or logged:
 * - any whitespace-delimited token holding a percent-encoded URL, '@', '?'
 *   or '&' is masked whole (an encoded copy of a URL or its query);
 * - a URL keeps its scheme, host and path: its entire userinfo and its
 *   entire query and fragment are masked;
 * - userinfo without a scheme (user:secret@host) is masked;
 * - values of secret-looking keys (token=, secret:, X-Amz-Signature=, ...)
 *   are masked;
 * - long credential-like runs (24+ base64/hex characters) are masked;
 * - the result is capped at 2000 characters. */
export function sanitizeSbCloudText(text: string): string {
  // The URL and userinfo rules run on one whitespace-delimited token at a
  // time, anchored, so a huge token can't make them backtrack.
  const tokens = text
    .split(/(\s+)/)
    .map((token) => (/^\s*$/.test(token) ? token : sanitizeToken(token)))
    .join("");
  return tokens
    .replace(SECRET_KEY_NAMES, "$1$2[redacted]")
    .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, "[redacted]")
    .trim()
    .slice(-2000);
}

function sanitizeToken(token: string): string {
  // a percent-encoded URL, '@', '?' or '&' anywhere: the whole token
  if (/%(?:3A%2F%2F|40|3F|26)/i.test(token)) return "[redacted]";
  // keep leading punctuation such as quotes, brackets or "key="
  const lead = /^[^A-Za-z0-9]*(?:[A-Za-z0-9_.-]+=)?/.exec(token)![0];
  let rest = token.slice(lead.length);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest);
  if (scheme) {
    let body = rest.slice(scheme[0].length);
    // userinfo: everything up to the LAST '@' (a password may hold '/' or
    // '@'), when there is one before any query
    const at = body.split(/[?#]/)[0].lastIndexOf("@");
    if (at >= 0) body = `[redacted]@${body.slice(at + 1)}`;
    // the whole query and fragment
    const q = body.search(/[?#]/);
    if (q >= 0) body = `${body.slice(0, q)}?[redacted]`;
    rest = `${scheme[0]}${body}`;
  } else {
    // userinfo without a scheme: user:secret@host
    const at = rest.lastIndexOf("@");
    if (at > 0 && rest.slice(0, at).includes(":")) {
      rest = `[redacted]@${rest.slice(at + 1)}`;
    }
  }
  return `${lead}${rest}`;
}

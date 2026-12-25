/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

/*
Claude Code runs in the project, like Codex, and only there: it is
`podman exec`'d into the project's own container as the project user, so it
and everything it starts are ordinary project processes (visible in ps/top,
using the project's MCP servers, skills and settings in ~/.claude).

How it is paid for (the binding's credential):

- A Claude subscription ("account-subscription"): the token never enters the
  project. Claude Code gets CLAUDE_CODE_OAUTH_TOKEN set to a per-session relay
  token and ANTHROPIC_BASE_URL set to the host's project-reachable provider
  proxy (site-funded-proxy.ts), which swaps in the real token on each model
  request. With non-essential traffic off, model requests are all Claude Code
  sends (design: "Running in the project" in
  src/.agents/claude-subscription-support-plan-2026-09-23.md).
- An account API key ("account-api-key"): the same relay, with the key sent
  as x-api-key on the host side; Claude Code gets ANTHROPIC_AUTH_TOKEN set to
  the relay token. The key never enters the project.
- The project's own key ("project-secret"): the project secret
  ANTHROPIC_API_KEY, which the project can read anyway, given to Claude Code
  as ANTHROPIC_API_KEY.

What project code can do while a relay session is open is use that session;
never obtain the token or key. That includes the project's other
collaborators: the user is to be warned before any turn in a project with
other collaborators.
*/

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessBinding, HarnessProcess } from "@cocalc/ai/acp/harness";
import getLogger from "@cocalc/backend/logger";
import {
  execFilePodman,
  spawnPodmanPiped,
  type PodmanLauncher,
} from "@cocalc/backend/podman";
import { execLaunchPolicy } from "@cocalc/project-runner/run/podman-launch";
import { PROJECT_SECRETS_MOUNT_PATH } from "@cocalc/util/project-secrets-constants";
import { parseAcpHarnessProfile } from "@cocalc/util/ai/runtime";
import {
  CLAUDE_CODE_INSTALL_ROOT,
  getQualifiedHarnessCandidate,
} from "@cocalc/util/ai/qualified-harnesses";
import { isValidUUID } from "@cocalc/util/misc";
import { localPath } from "@cocalc/project-runner/run/filesystem";
import {
  PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS,
  projectPoolPodmanLauncher,
} from "@cocalc/project-runner/run/podman";
import {
  DEFAULT_PROJECT_RUNTIME_GID,
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_UID,
} from "@cocalc/util/project-runtime";
import {
  applyProjectRuntimeCliEnv,
  createProjectCliTokenLease,
  ensureProjectContainerRunning,
  pushPodmanEnv,
  resolveProjectRuntimeApiUrl,
} from "../codex/codex-project";
import { startProviderRelaySession } from "../codex/site-funded-proxy";
import {
  copyBeneath,
  kindBeneath,
  listBeneath,
  mkdirBeneath,
  renameBeneath,
  rmBeneath,
} from "../beneath-copy";
import {
  getSessionInstructionsVersion,
  setSessionInstructionsVersion,
} from "@cocalc/lite/hub/sqlite/acp-session-instructions";
import {
  closeSessionTurn,
  isSessionTurnOpen,
  openSessionTurn,
} from "@cocalc/lite/hub/sqlite/acp-session-open-turns";
import { getClaudeSubscriptionCredential } from "./claude-subscription-registry";
import { CredentialRevokedError } from "./credential-http-relay";
import { claudeSubscriptionToken } from "./claude-subscription-token";
import {
  getAnthropicAccountCredential,
  touchAnthropicAccountCredential,
} from "./anthropic-credential-relay";
import {
  startClaudeRestrictedEgress,
  type ClaudeRestrictedEgress,
} from "./claude-restricted-egress";

const logger = getLogger("project-host:acp:claude-subscription-in-project");

const RELAY_NO_PROXY = "localhost,127.0.0.1,::1,host.containers.internal";

/**
 * Settings env pinned at Claude Code's flag-settings tier for every session
 * (HarnessProcess.pinnedSettingsEnv): settings files the project's users can
 * write (~/.claude, the project's .claude) can neither send model requests
 * anywhere but the relay, directly or through a proxy, nor turn on telemetry
 * or other non-essential traffic. The token itself is not pinned: a settings
 * file that swaps it only reaches the relay, which refuses any other bearer.
 */
export function claudeRelaySettingsEnv(
  baseUrl: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    NO_PROXY: RELAY_NO_PROXY,
    no_proxy: RELAY_NO_PROXY,
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    all_proxy: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ENABLE_TELEMETRY: "0",
  };
}

const ANTHROPIC_API_ORIGIN = "https://api.anthropic.com";
// Looks like a setup token, so Claude Code takes the OAuth path; it is only
// this session's relay token.
const RELAY_TOKEN_PREFIX = "sk-ant-oat01-cocalc-";
// An account API key's relay token (Claude Code sends it as a bearer).
const API_KEY_RELAY_TOKEN_PREFIX = "cocalc-relay-";
// The real token or key is revalidated at most this often (revocation lag).
const CREDENTIAL_RECHECK_MS = 60_000;
/** The project secret a "project-secret" session uses, and its size limit. */
export const PROJECT_SECRET_NAME = "ANTHROPIC_API_KEY";
const PROJECT_SECRET_MAX_BYTES = 16 * 1024;
const ADAPTER_ENTRY = `${CLAUDE_CODE_INSTALL_ROOT}/app/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`;
const PROJECT_SKILL = "/opt/cocalc/project-bundle/skills/cocalc";
const STOP_GRACE_MS = 3_000;
// The start time (field 22) of a process, from one read of /proc/<pid>/stat.
// The comm field may hold spaces and parentheses: count from the last ")".
const START_TIME_FN =
  'st() { s=$(cat /proc/$1/stat 2>/dev/null) || return 1; set -- ${s##*) }; echo "${20}"; }';

/** How a Claude Code session in the project is paid for. */
export type ClaudeInProjectCredential =
  | "account-subscription"
  | "account-api-key"
  | "project-secret";

/** Claude Code's directory name under ~/.claude/projects for a cwd. */
export function claudeProjectsKey(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Before resuming `sessionId` in the project, make sure Claude Code finds it
 * in ~/.claude/projects/<cwd key>/. Sessions started by the former Claude
 * subscription controller (an isolated container, removed) live in
 * .local/share/cocalc/claude-sessions/<account>/<tree>/-workspace/ (its cwd
 * was /workspace): copy that session's transcript and its own directory
 * once. Never follows a symlink.
 */
export async function migrateClaudeSession({
  projectHome,
  accountId,
  sessionId,
  cwd,
}: {
  projectHome: string;
  accountId: string;
  sessionId: string;
  /** The session's cwd in the project container. */
  cwd: string;
}): Promise<"present" | "migrated" | "missing"> {
  if (!isValidUUID(accountId) || !isValidUUID(sessionId))
    throw Error("Invalid Claude session");
  const target = [".claude", "projects", claudeProjectsKey(cwd)].join("/");
  const transcript = `${target}/${sessionId}.jsonl`;
  const present = await kindBeneath(projectHome, transcript);
  if (present === "file") return "present";
  if (present !== "missing") throw Error("Unsafe Claude transcript file");
  const base = [".local", "share", "cocalc", "claude-sessions", accountId].join(
    "/",
  );
  if ((await kindBeneath(projectHome, base)) !== "dir") return "missing";
  const matches: string[] = [];
  for (const name of await listBeneath(projectHome, base)) {
    if (!isValidUUID(name)) continue;
    const old = `${base}/${name}/-workspace/${sessionId}.jsonl`;
    if ((await kindBeneath(projectHome, old)) === "file") matches.push(name);
  }
  if (matches.length === 0) return "missing";
  if (matches.length > 1)
    throw Error(
      `Ambiguous Claude transcript session ${sessionId}: it exists under several subscriptions in ${base}. Keep the intended one and move the others out, then retry.`,
    );
  const from = `${base}/${matches[0]}/-workspace`;
  mkdirBeneath(projectHome, ".claude", 0o700);
  mkdirBeneath(projectHome, ".claude/projects", 0o700);
  mkdirBeneath(projectHome, target, 0o700);
  // The session's own directory (subagents, tool results) first, then the
  // transcript, which is renamed into place last: once it is there, the
  // session counts as moved and is Claude Code's.
  if ((await kindBeneath(projectHome, `${from}/${sessionId}`)) === "dir")
    await copyBeneath({
      src: { root: projectHome, path: `${from}/${sessionId}` },
      dest: { root: projectHome, path: `${target}/${sessionId}` },
      options: { recursive: true, preserveTimestamps: true },
    });
  const partial = `${transcript}.cocalc-partial`;
  await rmBeneath(projectHome, partial);
  await copyBeneath({
    src: { root: projectHome, path: `${from}/${sessionId}.jsonl` },
    dest: { root: projectHome, path: partial },
    options: { preserveTimestamps: true },
  });
  renameBeneath(projectHome, partial, transcript, { noReplace: true });
  return "migrated";
}

/** Where Claude Code reads its local managed (admin) policy on Linux. */
const MANAGED_POLICY_ROOT = "/etc/claude-code";
/** The exit status of the managed-policy check when a policy is present. */
export const MANAGED_POLICY_EXIT = 78;
export const MANAGED_POLICY_MESSAGE =
  "This project's image contains Claude Code managed settings (/etc/claude-code), which take precedence over the settings CoCalc uses to keep the requests of a Claude subscription or account API key on its relay. Remove /etc/claude-code from the project to use them here.";
/** The exit status of the project-secret check when the secret is unusable. */
export const PROJECT_SECRET_EXIT = 79;
export const PROJECT_SECRET_MESSAGE = `Claude Code is set to use this project's ${PROJECT_SECRET_NAME} secret, which is missing, empty or too large. Add it under Secrets in project settings, or choose another way to pay for Claude.`;

/**
 * Exits with MANAGED_POLICY_EXIT when the container has Claude Code's
 * managed policy directory: its managed-settings.json, managed-settings.d
 * and managed-mcp.json outrank the relay route pinned in the session's flag
 * settings. Anything at that path counts (an empty directory, a file, a
 * symlink, broken or not), so no file under it, present or future, is
 * missed; nothing is read or followed.
 */
export function claudeManagedPolicyCheck(
  root: string = MANAGED_POLICY_ROOT,
): string {
  return `if [ -e ${root} ] || [ -L ${root} ]; then exit ${MANAGED_POLICY_EXIT}; fi`;
}

/**
 * Exits with PROJECT_SECRET_EXIT unless the project secret ANTHROPIC_API_KEY
 * is a regular file of at most 16 KiB; else, sets `k` to its content without
 * whitespace and exits with PROJECT_SECRET_EXIT if that is empty. Runs as the
 * project user, who can read the secret anyway.
 */
export function claudeProjectSecretCheck(
  root: string = PROJECT_SECRETS_MOUNT_PATH,
): string {
  const file = `${root}/${PROJECT_SECRET_NAME}`;
  return [
    `[ -f ${file} ] && [ $(wc -c < ${file}) -le ${PROJECT_SECRET_MAX_BYTES} ] || exit ${PROJECT_SECRET_EXIT}`,
    `k=$(tr -d '[:space:]' < ${file}) && [ -n "$k" ] || exit ${PROJECT_SECRET_EXIT}`,
  ].join("\n");
}

/**
 * The command run in the project container: for a relay session, refuse a
 * managed policy and keep any other Anthropic credential away from Claude
 * Code; for the project's own key, export it from the project secret. Then
 * put the CoCalc skill where Claude Code looks (unless the project has its
 * own), record the adapter's pid so stop can end its process tree, and run
 * the ACP adapter.
 */
export function claudeInProjectScript(
  pidFile: string,
  managedPolicyRoot: string = MANAGED_POLICY_ROOT,
  {
    credential = "account-subscription",
    secretsRoot = PROJECT_SECRETS_MOUNT_PATH,
  }: {
    credential?: ClaudeInProjectCredential;
    secretsRoot?: string;
  } = {},
): string {
  const credentialLines =
    credential === "project-secret"
      ? [
          claudeProjectSecretCheck(secretsRoot),
          `export ${PROJECT_SECRET_NAME}="$k"`,
          "unset k",
          // only that key: no token from the project's environment may
          // override it or be sent alongside it
          "unset ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN",
        ]
      : [
          // checked again here, right before the adapter reads managed policy
          claudeManagedPolicyCheck(managedPolicyRoot),
          // only the relay token: never another key or token from the project
          credential === "account-subscription"
            ? "unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN"
            : "unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN",
        ];
  return [
    ...credentialLines,
    'skills="$HOME/.claude/skills"',
    'mkdir -p "$skills" 2>/dev/null',
    // An empty directory is a stale mount point from the old sidecar.
    `if [ ! -e "$skills/cocalc/SKILL.md" ]; then rmdir "$skills/cocalc" 2>/dev/null; [ -e "$skills/cocalc" ] || [ -L "$skills/cocalc" ] || ln -s ${PROJECT_SKILL} "$skills/cocalc" 2>/dev/null; fi`,
    // policy locations and overrides only an administrator may choose
    "unset CLAUDE_CODE_MANAGED_SETTINGS_PATH CLAUDE_CODE_REMOTE_SETTINGS_PATH CLAUDE_CODE_MOCK_REMOTE_SETTINGS CLAUDE_CODE_MANAGED_CONFIG_PREFETCH",
    // The adapter's identity: its pid and start time (exec keeps both).
    START_TIME_FN,
    `echo "$$ $(st $$)" > ${pidFile}`,
    `exec /opt/cocalc/bin/node ${ADAPTER_ENTRY}`,
  ].join("\n");
}

// One read of every process's /proc/<pid>/stat: "pid ppid start comm" per
// line (the parent and start time together, so no other process can be
// mistaken for a child). comm, which may hold spaces, comes last.
const SNAPSHOT =
  'snap=$(for d in /proc/[0-9]*; do s=$(cat "$d/stat" 2>/dev/null) || continue; c=${s#*\\(}; c=${c%\\)*}; set -- ${s##*) }; echo "${d#/proc/} $2 ${20} $c"; done)';
// Every descendant of a process, as pid:start.
const TREE_FN =
  'tree() { echo "$snap" | while read -r a b c n; do [ "$b" = "$1" ] && echo "$a:$c" && tree "$a"; done; }';
// The agent's own descendants: all but the shells it started for commands
// and whatever runs under them (its jobs, in the foreground or background).
const AGENT_FN =
  'agent() { echo "$snap" | while read -r a b c n; do [ "$b" = "$1" ] || continue; case "$n" in sh|bash|dash|zsh|ash|ksh|fish) continue;; esac; echo "$a:$c"; agent "$a"; done; }';
// The recorded adapter, still the same process: else exit.
const ADAPTER_CHECK = (pidFile: string, remove: boolean) => [
  `read -r p t < ${pidFile} 2>/dev/null || exit 0`,
  ...(remove ? [`rm -f ${pidFile}`] : []),
  'case "$p$t" in ""|*[!0-9]*) exit 0;; esac',
  START_TIME_FN,
  '[ "$(st "$p")" = "$t" ] || exit 0',
  `tr '\\000' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q claude-agent-acp || exit 0`,
];

/**
 * Stops the agent: the adapter, Claude Code and what it runs itself (MCP
 * servers), TERM then KILL. With `jobs`, everything it started too: the
 * shells running its commands and their children. Without, those are left
 * running: a job the agent started outlives it, as Codex's do. Every
 * process is known by its pid and start time, never its pid alone, so a pid
 * freed and reused by another process is never signaled:
 * - the adapter by the pid and start time it recorded at launch;
 * - the tree from one read of each /proc/<pid>/stat;
 * - each signal only while that start time still matches.
 * Everything runs as the project user, so the worst a project can do by
 * editing the pid file is stop its own processes.
 */
export function claudeInProjectStopScript(
  pidFile: string,
  { jobs = true }: { jobs?: boolean } = {},
): string {
  return [
    ...ADAPTER_CHECK(pidFile, true),
    SNAPSHOT,
    jobs ? TREE_FN : AGENT_FN,
    `procs="$p:$t $(${jobs ? "tree" : "agent"} "$p")"`,
    // The adapter is still the one recorded: its children are its own.
    '[ "$(st "$p")" = "$t" ] || exit 0',
    'signal() { for e in $procs; do [ "$(st "${e%%:*}")" = "${e#*:}" ] && kill -"$1" "${e%%:*}" 2>/dev/null; done; true; }',
    "signal TERM",
    "sleep 2",
    "signal KILL",
    "exit 0",
  ].join("\n");
}

/** The environment variable marking every process of one agent run. */
export const AGENT_RUN_ENV = "COCALC_AGENT_RUN";

/**
 * Prints "busy" while a process the agent started in a shell is running,
 * else "idle". Such processes carry the run's marker in their environment
 * (inherited from the adapter), so a job is found even after the shell that
 * started it exited and it was reparented; the agent's own processes do not
 * count.
 */
export function claudeInProjectBackgroundWorkScript(
  pidFile: string,
  runId: string,
): string {
  return [
    "idle() { echo idle; exit 0; }",
    ...ADAPTER_CHECK(pidFile, false).map((line) =>
      line.replace(/exit 0$/, "idle"),
    ),
    SNAPSHOT,
    AGENT_FN,
    "own=\" $p $(agent \"$p\" | sed 's/:.*//' | tr '\\n' ' ') \"",
    "for d in /proc/[0-9]*; do",
    "  q=${d#/proc/}",
    '  case "$own" in *" $q "*) continue;; esac',
    `  tr '\\000' '\\n' < "$d/environ" 2>/dev/null | grep -qxF "${AGENT_RUN_ENV}=${runId}" && { echo busy; exit 0; }`,
    "done",
    "idle",
  ].join("\n");
}

// Longer than the project pool launcher takes to report a busy host, so that
// is reported as busy (and tried again) rather than killed as a timeout.
export const CONTAINER_CHECK_TIMEOUT_MS = Math.max(
  15_000,
  PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS + 4_000,
);

// The user Claude runs as in the project container, and the gate's decision
// for each exec: an agent that runs in the project's own container (under
// the project's ids on a separate host); refused on an invalid one.
const CLAUDE_EXEC_USER = `${DEFAULT_PROJECT_RUNTIME_UID}:${DEFAULT_PROJECT_RUNTIME_GID}`;
function claudeExecPolicy(container: string) {
  return execLaunchPolicy(container, {
    userArgs: ["-u", CLAUDE_EXEC_USER],
    feature: "acp-harness",
  });
}

/**
 * One line of text from inside a project container (which the project's user
 * controls) made safe for host logs and a chat-visible error: no terminal
 * escapes, control or bidi characters, and no markdown-active characters.
 */
export function plainTextLine(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g,
      "",
    )
    .replace(/[\\`*_[\]<>|~#]/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

/**
 * Why a podman exec failed, for the log and the user: the exit code or
 * signal and the first line of stderr (made plain text, capped). Never env or
 * stdout content.
 */
export function podmanExecFailureReason(
  error: { code?: unknown; signal?: unknown; message?: unknown },
  stderr: string,
): string {
  const line = `${stderr ?? ""}`
    .split("\n")
    .map((s) => plainTextLine(s))
    .find((s) => s.length > 0);
  const detail = line ? `: ${line.slice(0, 200)}` : "";
  if (typeof error.code === "number")
    return `podman exec exited ${error.code}${detail}`;
  if (typeof error.signal === "string" && error.signal)
    return `podman exec was killed by ${error.signal}${detail}`;
  if (typeof error.code === "string" && error.code)
    return `podman exec failed (${error.code})${detail}`;
  return `podman exec failed${detail}`;
}

/** Tries of a container check that runs out of time, in all. */
const CONTAINER_CHECK_ATTEMPTS = 3;

// The project pool launcher's refusal after its own retries: the host's
// cgroup lock stayed held (a start, a cleanup, an I/O reconcile). Momentary,
// so the check is tried again after a pause, like one that ran out of time.
const HOST_BUSY_REFUSAL = /\bSECURITY_DENY code=project-cgroup-lock-timeout\b/;
const HOST_BUSY_RETRY_DELAY_MS = 2_000;
const HOST_BUSY_MESSAGE =
  "The project's host is busy right now; try again in a moment.";

type ContainerCheck = {
  script: string;
  refusal: number;
  message: string;
  what: string;
};

/**
 * Runs a check script in the project container: its `refusal` exit status
 * means `message`; any other failure says the check could not run. A check
 * that runs out of time (a busy host, a container just started) is tried
 * again, up to CONTAINER_CHECK_ATTEMPTS times in all; any other failure, and
 * a refusal, are final.
 */
async function checkInContainer(
  launcher: PodmanLauncher,
  name: string,
  check: ContainerCheck,
): Promise<void> {
  const timeoutMessage = `Could not check the project for ${check.what} in time; try again.`;
  for (let attempt = 1; ; attempt++) {
    try {
      return await checkInContainerOnce(launcher, name, check, timeoutMessage);
    } catch (err) {
      const message = (err as Error)?.message;
      const busy = message === HOST_BUSY_MESSAGE;
      if (
        (message !== timeoutMessage && !busy) ||
        attempt >= CONTAINER_CHECK_ATTEMPTS
      )
        throw err;
      logger.warn(
        `Claude Code check for ${check.what} ${busy ? "found the host busy" : "timed out"}; trying again`,
        {
          attempt,
        },
      );
      if (busy) await delay(HOST_BUSY_RETRY_DELAY_MS);
    }
  }
}

async function checkInContainerOnce(
  launcher: PodmanLauncher,
  name: string,
  { script, refusal, message, what }: ContainerCheck,
  timeoutMessage: string,
): Promise<void> {
  const failure = await new Promise<
    | undefined
    | { code: unknown; signal: unknown; killed: boolean; stderr: string }
  >((resolve) =>
    execFilePodman(
      ["exec", "-u", CLAUDE_EXEC_USER, name, "/bin/sh", "-c", script],
      {
        launcher,
        policy: claudeExecPolicy(name),
        cwd: "/",
        timeout: CONTAINER_CHECK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
      (error, _stdout, stderr) =>
        resolve(
          error
            ? {
                code: (error as any).code,
                signal: (error as any).signal,
                killed: !!(error as any).killed,
                stderr: `${stderr ?? ""}`,
              }
            : undefined,
        ),
    ),
  );
  if (failure == null) return;
  if (failure.code === refusal) throw Error(message);
  if (HOST_BUSY_REFUSAL.test(failure.stderr)) {
    logger.warn(`Claude Code check for ${what} found the host busy`, {
      code: failure.code,
    });
    throw Error(HOST_BUSY_MESSAGE);
  }
  const reason = podmanExecFailureReason(failure, failure.stderr);
  logger.warn(`Claude Code check for ${what} failed`, {
    reason,
    code: failure.code,
    signal: failure.signal,
    killed: failure.killed,
    stderrBytes: Buffer.byteLength(failure.stderr),
  });
  if (failure.killed && failure.signal === "SIGKILL")
    throw Error(timeoutMessage);
  throw Error(`Could not check the project for ${what} (${reason}).`);
}

/** Runs claudeManagedPolicyCheck in the project container. */
function checkNoManagedPolicy(
  launcher: PodmanLauncher,
  name: string,
): Promise<void> {
  return checkInContainer(launcher, name, {
    script: claudeManagedPolicyCheck(),
    refusal: MANAGED_POLICY_EXIT,
    message: MANAGED_POLICY_MESSAGE,
    what: "Claude Code managed settings",
  });
}

/** Runs claudeProjectSecretCheck in the project container. */
function checkProjectSecret(
  launcher: PodmanLauncher,
  name: string,
): Promise<void> {
  return checkInContainer(launcher, name, {
    script: claudeProjectSecretCheck(),
    refusal: PROJECT_SECRET_EXIT,
    message: PROJECT_SECRET_MESSAGE,
    what: `the ${PROJECT_SECRET_NAME} secret`,
  });
}

/**
 * A credential the relay sends: resolved at most every
 * CREDENTIAL_RECHECK_MS, or now by refresh(). Concurrent callers share one
 * resolution.
 */
function recheckedCredential(resolve: () => Promise<string>) {
  let value: string | undefined;
  let checkedAt = 0;
  let refreshing: Promise<void> | undefined;
  const refresh = (): Promise<void> =>
    (refreshing ??= (async () => {
      try {
        value = await resolve();
        checkedAt = Date.now();
      } finally {
        refreshing = undefined;
      }
    })());
  return {
    refresh,
    current: async (): Promise<string> => {
      if (value == null || Date.now() - checkedAt > CREDENTIAL_RECHECK_MS)
        await refresh();
      return value!;
    },
  };
}

/**
 * The lifecycle of the podman exec client running the adapter. Its
 * credentials (the relay session and the CLI lease) are released once, by
 * whichever comes first: the client's exit, a spawn error, stop(), or (as a
 * fallback) the close of its stdio. Release never waits for stdio to close:
 * a job the agent started can keep the client's stdout and stderr open long
 * after the agent itself is gone, and its credentials must not outlive the
 * agent. `closed` resolves at close or error, or a grace period after exit
 * when the stdio stays open; stop() returns within a bounded time, even if
 * the release's later steps (which wait on the hub) do not.
 */
export function superviseInProjectProcess({
  proc,
  release,
  stopInContainer,
  graceMs = STOP_GRACE_MS,
}: {
  proc: Pick<ChildProcess, "once" | "kill"> & {
    stdin: { end: () => unknown } | null;
  };
  release: () => Promise<void>;
  stopInContainer: () => Promise<void>;
  graceMs?: number;
}): { closed: Promise<void>; stop: () => Promise<void> } {
  let released: Promise<void> | undefined;
  const releaseOnce = () =>
    (released ??= (async () => {
      try {
        await release();
      } catch (err) {
        logger.warn("releasing in-project Claude credentials failed", {
          err: `${err}`,
        });
      }
    })());
  const delay = () =>
    new Promise<void>((resolve) => setTimeout(resolve, graceMs).unref?.());
  const closed = new Promise<void>((resolve) => {
    proc.once("close", () => {
      void releaseOnce();
      resolve();
    });
    proc.once("error", () => {
      void releaseOnce();
      resolve();
    });
    proc.once("exit", () => {
      void releaseOnce();
      void delay().then(resolve);
    });
  });
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      // credentials first: nothing below may keep them live
      const releasing = releaseOnce();
      try {
        // Ending the podman exec client would not end the process in the
        // container: end the adapter's tree there, then the client.
        await stopInContainer();
        proc.stdin?.end();
        await Promise.race([closed, delay()]);
      } catch (err) {
        logger.warn("stopping in-project Claude failed", { err: `${err}` });
      } finally {
        try {
          proc.kill("SIGKILL");
        } catch {}
        // The relay is closed and the bearer file removed before release's
        // first wait; what follows (the hub revoking the CLI session) goes on
        // in the background rather than holding stop beyond its bound.
        await Promise.race([releasing, delay()]);
        await Promise.race([closed, delay()]);
      }
    })());
  return { closed, stop };
}

/**
 * Starts Claude Code (the ACP adapter) in the project's own container. The
 * only way Claude Code runs on a project host.
 */
export async function launchClaudeInProject(
  binding: HarnessBinding,
  conversation: { path: string; threadId: string; sessionId?: string },
): Promise<HarnessProcess> {
  const { projectId, accountId, credential } = binding;
  const profile = parseAcpHarnessProfile(binding.profile);
  const candidate = getQualifiedHarnessCandidate("claude-code");
  const mode = credential.mode;
  if (
    !isValidUUID(projectId) ||
    !isValidUUID(accountId) ||
    (mode !== "account-subscription" &&
      mode !== "account-api-key" &&
      mode !== "project-secret") ||
    credential.provider !== "anthropic" ||
    profile.version !== 2 ||
    profile.id !== "claude-code" ||
    candidate?.package.version !== profile.revision
  )
    throw Error(
      mode === "account-subscription"
        ? "Unsupported Claude subscription profile"
        : "Unsupported Claude Code profile or credential",
    );
  if (
    typeof conversation?.path !== "string" ||
    !conversation.path ||
    typeof conversation.threadId !== "string" ||
    !conversation.threadId
  )
    throw Error("ACP launch requires an admitted conversation");
  const credentialId =
    credential.mode === "account-subscription" ||
    credential.mode === "account-api-key"
      ? credential.credentialId
      : undefined;
  // The credential the relay sends; none for the project's own key.
  let relayCredential: ReturnType<typeof recheckedCredential> | undefined;
  if (mode === "account-subscription") {
    relayCredential = recheckedCredential(async () => {
      const registered = await getClaudeSubscriptionCredential({
        projectId,
        accountId,
        credentialId: credentialId!,
      });
      const token = claudeSubscriptionToken(registered.payload);
      if (!token)
        throw new CredentialRevokedError(
          "This Claude subscription uses an older sign-in that is no longer supported. Reconnect it in Claude settings.",
        );
      return `Bearer ${token}`;
    });
  } else if (mode === "account-api-key") {
    relayCredential = recheckedCredential(
      async () =>
        await getAnthropicAccountCredential({
          projectId,
          accountId,
          credentialId: credentialId!,
        }),
    );
  }
  // Fail now, with a clear message, rather than at the first request. For a
  // subscription, the one way the token is renewed is refresh(): the relay's
  // periodic recheck and each turn's host proof both use it, so the proof
  // attests exactly the token the relay sends next.
  await relayCredential?.refresh();

  const name = `project-${projectId}`;
  // The launch gate: an invalid host refuses it (no podman call at all).
  claudeExecPolicy(name);
  await ensureProjectContainerRunning({ projectId, accountId });
  const launcher = projectPoolPodmanLauncher(projectId);
  if (relayCredential) {
    // A managed policy in the container would outrank the relay route pinned
    // in the session's settings: refuse before any relay session exists. The
    // launch script checks again right before the adapter starts.
    await checkNoManagedPolicy(launcher, name);
  } else {
    // Say plainly when the project has no usable key, before starting.
    await checkProjectSecret(launcher, name);
  }
  const { home, scratch } = await localPath({ project_id: projectId });
  if (conversation.sessionId) {
    const migrated = await migrateClaudeSession({
      projectHome: home,
      accountId,
      sessionId: conversation.sessionId,
      cwd: profile.cwd,
    });
    if (migrated === "migrated")
      logger.info("Claude session moved into ~/.claude", {
        projectId,
        sessionId: conversation.sessionId,
      });
  }

  const relay = relayCredential
    ? await startProviderRelaySession(
        mode === "account-subscription"
          ? {
              upstream: ANTHROPIC_API_ORIGIN,
              allowedPathPrefix: "/v1/",
              // Only the model endpoints Claude Code uses, as sent (S1)
              allowedPaths: ["/v1/messages", "/v1/messages/count_tokens"],
              allowedMethods: ["POST"],
              credentialHeader: "authorization",
              credentialValue: relayCredential.current,
              credentialId,
              tokenPrefix: RELAY_TOKEN_PREFIX,
            }
          : {
              // What the account API-key relay has always allowed.
              upstream: ANTHROPIC_API_ORIGIN,
              allowedPathPrefix: "/v1/",
              allowedMethods: ["GET", "POST"],
              credentialHeader: "x-api-key",
              credentialValue: relayCredential.current,
              credentialId,
              tokenPrefix: API_KEY_RELAY_TOKEN_PREFIX,
            },
      )
    : undefined;
  // Until this launch is released (its relay closed).
  let relayOpen = true;

  let cliLease: Awaited<ReturnType<typeof createProjectCliTokenLease>>;
  let restrictedEgress: ClaudeRestrictedEgress | undefined;
  try {
    if (mode === "account-api-key")
      // Records the key's use; refused if it is no longer this account's.
      await touchAnthropicAccountCredential({
        projectId,
        accountId,
        credentialId: credentialId!,
      });
    const identityContext = {
      COCALC_CODEX_CHAT_PATH: conversation.path,
      COCALC_CODEX_THREAD_ID: conversation.threadId,
    };
    cliLease = await createProjectCliTokenLease({
      projectId,
      accountId,
      home,
      scratch,
      agentSessionKey: JSON.stringify([
        "acp",
        projectId,
        accountId,
        conversation.path,
        conversation.threadId,
      ]),
      currentEnv: identityContext,
    });
    if (!cliLease) throw Error("Scoped ACP CLI credentials unavailable");
    const env: Record<string, string> = {
      ...identityContext,
      HOME: DEFAULT_PROJECT_RUNTIME_HOME,
      USER: "user",
      LOGNAME: "user",
      LANG: "C.UTF-8",
      NO_BROWSER: "1",
      ...(relay
        ? {
            // The relay session: not the subscription token or the key.
            ...(mode === "account-subscription"
              ? { CLAUDE_CODE_OAUTH_TOKEN: relay.token }
              : { ANTHROPIC_AUTH_TOKEN: relay.token }),
            ANTHROPIC_BASE_URL: relay.baseUrl,
            // Only model requests, all through the relay: no telemetry,
            // bootstrap, MCP registry or claude.ai connectors (which an
            // inference-only token cannot use anyway).
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            ENABLE_CLAUDEAI_MCP_SERVERS: "false",
            NO_PROXY: RELAY_NO_PROXY,
            no_proxy: RELAY_NO_PROXY,
          }
        : {}),
      // CoCalc agent memory is these sessions' memory.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      COCALC_BEARER_TOKEN_FILE: cliLease.containerPath,
      COCALC_AGENT_TOKEN_FILE: cliLease.containerPath,
      COCALC_API_URL: resolveProjectRuntimeApiUrl(),
    };
    if (!relay) {
      // The project's own key: a project without internet access reaches
      // Anthropic (only) through the host's allowlisting proxy.
      restrictedEgress = await startClaudeRestrictedEgress({ projectId });
      if (restrictedEgress) Object.assign(env, restrictedEgress.env);
    }
    if (cliLease.identityContainerPath)
      env.COCALC_AGENT_IDENTITY_FILE = cliLease.identityContainerPath;
    if (cliLease.connectorContainerPath)
      env.COCALC_CONNECTOR_API_KEY_FILE = cliLease.connectorContainerPath;
    applyProjectRuntimeCliEnv(env, accountId);
    if (cliLease.connectorContainerPath) cliLease.applyCliConnectorEnv(env);

    // This run: its pid file, and the marker every process it starts inherits
    const runId = randomUUID();
    env[AGENT_RUN_ENV] = runId;
    const pidFile = `/tmp/.cocalc-claude-${runId}.pid`;
    const execArgs = [
      "exec",
      "-i",
      "-u",
      CLAUDE_EXEC_USER,
      "--workdir",
      profile.cwd,
    ];
    // Values of credential-like names go by name only (pushPodmanEnv).
    const spawnEnv = pushPodmanEnv(execArgs, env);
    execArgs.push(
      name,
      "/bin/sh",
      "-c",
      claudeInProjectScript(pidFile, MANAGED_POLICY_ROOT, {
        credential: mode,
      }),
    );
    const proc = spawnPodmanPiped(execArgs, {
      launcher,
      policy: claudeExecPolicy(name),
      cwd: "/",
      env: spawnEnv,
    });
    const lease = cliLease;
    const egress = restrictedEgress;
    const inContainer = (script: string) =>
      new Promise<string>((resolve, reject) => {
        execFilePodman(
          ["exec", "-u", CLAUDE_EXEC_USER, name, "/bin/sh", "-c", script],
          {
            launcher,
            policy: claudeExecPolicy(name),
            cwd: "/",
            timeout: CONTAINER_CHECK_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
          (error, stdout) => (error ? reject(error) : resolve(`${stdout}`)),
        );
      });
    // Between turns the agent's jobs outlive it; during a turn, a command
    // still running is the turn's own, and is stopped with it.
    let inTurn = false;
    const stopInContainer = async () => {
      await inContainer(
        claudeInProjectStopScript(pidFile, { jobs: inTurn }),
      ).catch(() => {});
    };
    const { closed, stop } = superviseInProjectProcess({
      proc,
      release: async () => {
        relayOpen = false;
        relay?.close();
        egress?.close();
        await lease.close().catch(() => {});
      },
      stopInContainer,
    });
    return {
      ...(relay
        ? {
            // The relay route, pinned at the flag-settings tier.
            pinnedSettingsEnv: claudeRelaySettingsEnv(relay.baseUrl),
          }
        : {}),
      ...(relay && mode === "account-subscription"
        ? {
            subscriptionAuth: "oauth-token" as const,
            // Asked before every turn: this account's credential, resolved
            // again now and handed to the relay, since the agent's own
            // identity read goes to Anthropic directly (not through the
            // relay) and can fail.
            hostSubscriptionIdentity: async ({ nonce }: { nonce: string }) => {
              // Only while this launch's relay serves the turn. Revoked:
              // throws. Replaced under the same id: the relay sends the new
              // token next.
              if (!relayOpen) return undefined;
              await relayCredential!.refresh();
              if (!relayOpen) return undefined;
              return {
                kind: "in-project-relay" as const,
                projectId,
                accountId,
                credentialId: credentialId!,
                nonce,
              };
            },
          }
        : {}),
      // By session id, in the host's ACP database: a session moved here from
      // the former controller still holds the controller's instructions, so
      // its next turn gets these once.
      sessionInstructions: {
        get: getSessionInstructionsVersion,
        set: setSessionInstructionsVersion,
      },
      // Also there: the sessions whose process stopped mid-turn (a restart),
      // so their next turn says the cut-off tools were not a person's doing.
      sessionOpenTurns: {
        isOpen: isSessionTurnOpen,
        open: openSessionTurn,
        close: closeSessionTurn,
      },
      // The harness calls these around every turn of the qualified Claude
      // Code harness (endConnectorTurn in its finally): a turn makes the
      // relay session usable, and its end starts the fixed time after which
      // the session is suspended until the next turn (B2).
      beginConnectorTurn: async (chat) => {
        // A managed policy added since the start (an install run with sudo,
        // say) fails the turn before the relay accepts it.
        if (relay) await checkNoManagedPolicy(launcher, name);
        relay?.beginTurn();
        inTurn = true;
        try {
          return await lease.beginConnectorTurn(chat);
        } catch (error) {
          // the harness ends only turns that began
          inTurn = false;
          relay?.endTurn();
          throw error;
        }
      },
      endConnectorTurn: async () => {
        try {
          await lease.endConnectorTurn();
        } finally {
          inTurn = false;
          relay?.endTurn();
        }
      },
      hasBackgroundWork: async () =>
        (
          await inContainer(claudeInProjectBackgroundWorkScript(pidFile, runId))
        ).trim() === "busy",
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      closed,
      stop,
    };
  } catch (error) {
    relay?.close();
    restrictedEgress?.close();
    await cliLease?.close().catch(() => {});
    throw error;
  }
}

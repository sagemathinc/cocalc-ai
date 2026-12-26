import { randomUUID } from "node:crypto";
import { type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import getLogger from "@cocalc/backend/logger";
import {
  ensureCodexAuthFileExists,
  ensureCodexCredentialsStoreFile,
  resolveSubscriptionStagingHome,
  subscriptionRuntime,
} from "./codex-auth";
import {
  acquireCodexDeviceAuthLease,
  DEVICE_AUTH_LEASE_MS,
  pushSubscriptionAuthToRegistry,
  releaseCodexDeviceAuthLease,
} from "./codex-auth-registry";
import { touchSubscriptionCacheUsage } from "./codex-subscription-cache-gc";
import { spawnCodexInProjectContainer } from "./codex-project";
import {
  spawnCodexDeviceLoginSeparate,
  type SeparateCodexDeviceLogin,
} from "./codex-device-login-separate";
import { hostRuntimeUidMode } from "@cocalc/project-runner/run/podman-launch";
import { PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME } from "./codex-runtime-paths";
import { projectNetworkPolicyFromRunQuota } from "../network-policy-quota";
import { getProject } from "../sqlite/projects";

const logger = getLogger("project-host:codex-device-auth");

type DeviceAuthState =
  | "pending"
  | "syncing"
  | "completed"
  | "failed"
  | "canceled";

type DeviceAuthSession = {
  id: string;
  projectId: string;
  accountId: string;
  credentialId?: string;
  create: boolean;
  codexHome: string;
  proc: ChildProcess;
  startedAt: number;
  updatedAt: number;
  state: DeviceAuthState;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  output: string;
  verificationUrl?: string;
  userCode?: string;
  syncedToRegistry?: boolean;
  registryCreated?: boolean;
  syncError?: string;
  leaseId: string;
  // a separate host's login (codex-device-login-separate.ts): its container
  // must be proven gone, and the staging home given back, before anything
  // reads the staging home or it is removed
  separate?: SeparateCodexDeviceLogin;
};

type DeviceAuthVerifier = (opts: {
  projectId: string;
  accountId: string;
  codexHome: string;
  credentialId?: string;
}) => Promise<{ descriptorMetadata?: { email?: string } } | void>;

const MAX_OUTPUT_CHARS = 50_000;
const sessions = new Map<string, DeviceAuthSession>();
const DEVICE_AUTH_MAX_SESSIONS = Math.max(
  10,
  Number(process.env.COCALC_CODEX_DEVICE_AUTH_MAX_SESSIONS ?? 200),
);
const DEVICE_AUTH_TERMINAL_RETENTION_MS = Math.max(
  60_000,
  Number(
    process.env.COCALC_CODEX_DEVICE_AUTH_TERMINAL_RETENTION_MS ??
      6 * 60 * 60 * 1000,
  ),
);
// A device code expires after about 15 minutes, so Codex normally exits by
// then; a session still pending (or saving) past these bounds has lost its
// process or its caller, and would otherwise block the account's next sign-in.
const DEVICE_AUTH_PENDING_MAX_MS = Math.max(
  60_000,
  Number(process.env.COCALC_CODEX_DEVICE_AUTH_PENDING_MAX_MS ?? 20 * 60 * 1000),
);
// Verification (45 s) plus saving (15 s) and the lease release, with margin.
const DEVICE_AUTH_SYNCING_MAX_MS = Math.max(
  60_000,
  Number(process.env.COCALC_CODEX_DEVICE_AUTH_SYNCING_MAX_MS ?? 3 * 60 * 1000),
);
// How long a new sign-in waits for the account's earlier ones to end (a
// separate host's run must be settled before its staging home is removed).
const DEVICE_AUTH_SUPERSEDE_WAIT_MS = 30_000;
const DEVICE_AUTH_PRUNE_INTERVAL_MS = Math.max(
  10_000,
  Number(process.env.COCALC_CODEX_DEVICE_AUTH_PRUNE_INTERVAL_MS ?? 5 * 60_000),
);

function isTerminal(state: DeviceAuthState): boolean {
  return state === "completed" || state === "failed" || state === "canceled";
}

// Session cleanups still running on this host, by account, each with the time
// its lease has expired by. Until its end or that time, each can still hold the
// account's lease, also if its session has ended already. A cleanup can take
// longer (e.g. it waits for the project's lifecycle lock): it goes on, but no
// longer keeps the account from signing in.
const cleanups = new Map<string, Map<Promise<void>, number>>();

function trackCleanup(
  { accountId, startedAt }: DeviceAuthSession,
  cleanup: Promise<void>,
): void {
  const running = cleanups.get(accountId) ?? new Map();
  cleanups.set(accountId, running);
  // (startedAt is after the lease was taken)
  running.set(cleanup, startedAt + DEVICE_AUTH_LEASE_MS);
  const done = () => {
    running.delete(cleanup);
    if (running.size === 0 && cleanups.get(accountId) === running) {
      cleanups.delete(accountId);
    }
  };
  cleanup.then(done, done);
}

// Ends a session that is not finishing by itself (canceled, superseded or
// timed out): stops its login, then removes its staging home and releases its
// lease. A separate host's run must be settled first (container gone, staging
// home the daemon's again); until then nothing removes the staging home.
function abandonSession(
  session: DeviceAuthSession,
  state: "failed" | "canceled",
  error?: string,
): Promise<void> {
  session.state = state;
  if (error) session.error = error;
  session.updatedAt = Date.now();
  const ended = stopSession(session);
  trackCleanup(session, ended);
  return ended;
}

async function stopSession(session: DeviceAuthSession): Promise<void> {
  if (session.separate) {
    session.separate.cancel();
    await session.separate.settled.catch(() => undefined);
  } else if (session.proc.exitCode == null && session.proc.signalCode == null) {
    try {
      session.proc.kill("SIGTERM");
    } catch (err) {
      logger.debug("failed to stop device auth process", {
        id: session.id,
        err: `${err}`,
      });
    }
  }
  await cleanupPendingAuthHome(session);
}

function pruneSessions(now: number = Date.now()): void {
  // First: end sessions stuck in a non-terminal state.
  for (const session of sessions.values()) {
    if (
      session.state === "pending" &&
      now - session.startedAt > DEVICE_AUTH_PENDING_MAX_MS
    ) {
      logger.warn("codex device auth timed out while pending", {
        id: session.id,
        projectId: session.projectId,
        accountId: session.accountId,
      });
      void abandonSession(
        session,
        "failed",
        "The ChatGPT sign-in timed out. Please start it again.",
      );
    } else if (
      session.state === "syncing" &&
      now - session.updatedAt > DEVICE_AUTH_SYNCING_MAX_MS
    ) {
      logger.warn("codex device auth timed out while saving", {
        id: session.id,
        projectId: session.projectId,
        accountId: session.accountId,
      });
      void abandonSession(
        session,
        "failed",
        "Saving the ChatGPT sign-in took too long. Please try again.",
      );
    }
  }

  // Then drop old terminal sessions.
  for (const [id, session] of sessions) {
    if (!isTerminal(session.state)) continue;
    if (now - session.updatedAt > DEVICE_AUTH_TERMINAL_RETENTION_MS) {
      sessions.delete(id);
    }
  }

  if (sessions.size < DEVICE_AUTH_MAX_SESSIONS) return;

  // Second pass: while above cap, evict oldest terminal sessions first.
  const candidates = [...sessions.values()]
    .filter((s) => isTerminal(s.state))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  for (const session of candidates) {
    if (sessions.size < DEVICE_AUTH_MAX_SESSIONS) break;
    sessions.delete(session.id);
  }
}

setInterval(() => {
  try {
    pruneSessions();
  } catch (err) {
    logger.debug("codex device auth prune failed", { err: `${err}` });
  }
}, DEVICE_AUTH_PRUNE_INTERVAL_MS).unref();

function classifyDeviceAuthFailure(
  output: string,
  code: number | null,
): string {
  const text = output ?? "";
  if (
    /status\s*429/i.test(text) ||
    /too many requests/i.test(text) ||
    /rate[-\s]?limit/i.test(text)
  ) {
    return "OpenAI is currently rate-limiting device login requests from this host (HTTP 429). Please wait and try again.";
  }
  if (/workspace admin to enable device code authentication/i.test(text)) {
    return "Device-code login is not enabled for this OpenAI workspace. Use another workspace/account or the auth-file upload fallback.";
  }
  return `codex login exited with code=${code} signal=null`;
}

export const CODEX_DEVICE_AUTH_NO_INTERNET_ERROR =
  "This project has no internet access, which ChatGPT sign-in needs: Codex " +
  "must reach OpenAI from the project. Upgrade your membership to one that " +
  "includes internet access, restart the project, and sign in again.";

// Device login runs inside the project container and must reach OpenAI, so it
// cannot succeed in a project without internet access; it would only time out
// with a bare exit code. Only a known run quota counts: an unknown project is
// left to the normal path (on a keep-id host, Codex's restricted egress proxy).
// A separate host's login has no such proxy: there an unknown run quota counts
// as no internet access.
function projectHasNoInternet(projectId: string, separate: boolean): boolean {
  const runQuota = getProject(projectId)?.run_quota;
  return (
    (runQuota != null || separate) &&
    projectNetworkPolicyFromRunQuota(runQuota) === "disabled"
  );
}

function stripAnsi(text: string): string {
  // Remove ANSI CSI/OSC escapes so parsed URLs/codes are clean for UI display.
  return text
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, "");
}

function trimOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return text.slice(text.length - MAX_OUTPUT_CHARS);
}

function updateParsedHints(session: DeviceAuthSession): void {
  if (!session.verificationUrl) {
    const m = session.output.match(/https?:\/\/[^\s)]+/);
    if (m) {
      session.verificationUrl = m[0];
    }
  }
  if (!session.userCode) {
    // Prefer the code shown immediately after the "one-time code" instruction.
    const explicit = session.output.match(
      /one-time code[^\n]*\n\s*([A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6}){1,2})\b/i,
    );
    if (explicit?.[1]) {
      session.userCode = explicit[1];
      return;
    }

    // Fallback: any code-shaped token (contains at least one hyphen).
    const fallback = session.output.match(
      /\b[A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6}){1,2}\b/g,
    );
    if (fallback?.length) {
      session.userCode = fallback[fallback.length - 1];
    }
  }
}

function appendOutput(session: DeviceAuthSession, chunk: string): void {
  const clean = stripAnsi(chunk);
  session.output = trimOutput(`${session.output}${clean}`);
  session.updatedAt = Date.now();
  updateParsedHints(session);
}

function cleanupPendingAuthHome(session: DeviceAuthSession): Promise<void> {
  const cleanup = removePendingAuthHome(session);
  trackCleanup(session, cleanup);
  return cleanup;
}

async function removePendingAuthHome(
  session: DeviceAuthSession,
): Promise<void> {
  try {
    await rm(session.codexHome, { recursive: true, force: true });
  } catch (err) {
    logger.warn("failed to remove pending codex auth directory", {
      id: session.id,
      projectId: session.projectId,
      accountId: session.accountId,
      err: `${err}`,
    });
  }
  await releaseCodexDeviceAuthLease({
    projectId: session.projectId,
    accountId: session.accountId,
    leaseId: session.leaseId,
  });
}

export async function startCodexDeviceAuth(
  projectId: string,
  accountId: string,
  verifySubscriptionAuth?: DeviceAuthVerifier,
  options: { credentialId?: string; create?: boolean } = {},
): Promise<ReturnType<typeof snapshot>> {
  pruneSessions();
  if (sessions.size >= DEVICE_AUTH_MAX_SESSIONS) {
    throw new Error(
      "Too many codex device-auth sessions are active on this host; please retry shortly.",
    );
  }
  const inProgress = [...sessions.values()].filter(
    (session) => session.accountId === accountId && !isTerminal(session.state),
  );
  if (inProgress.some((session) => session.state === "syncing")) {
    throw new Error(
      "A ChatGPT sign-in for this CoCalc account is being saved. Please try again in a minute.",
    );
  }
  // A newer sign-in replaces one still waiting for its code (e.g. its dialog
  // was closed).
  for (const session of inProgress) {
    logger.info("superseding pending codex device auth", {
      id: session.id,
      projectId: session.projectId,
      accountId,
    });
    void abandonSession(
      session,
      "canceled",
      "Replaced by a newer ChatGPT sign-in.",
    );
  }
  // The cleanups of the replaced ones, and of those that ended just before
  // (e.g. timed out), end before the new lease is asked for. If a release
  // failed, or a cleanup outlasts its lease, the hub decides.
  const now = Date.now();
  const running = [...(cleanups.get(accountId) ?? [])].filter(
    ([, leaseExpires]) => now < leaseExpires,
  );
  if (running.length > 0) {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => timers.push(setTimeout(resolve, ms)));
    const ended = await Promise.race([
      Promise.allSettled(
        running.map(([cleanup, leaseExpires]) =>
          Promise.race([cleanup, sleep(leaseExpires - now)]),
        ),
      ).then(() => true),
      sleep(DEVICE_AUTH_SUPERSEDE_WAIT_MS).then(() => false),
    ]);
    timers.forEach(clearTimeout);
    if (!ended) {
      throw new Error(
        "The previous ChatGPT sign-in is still stopping. Please try again in a moment.",
      );
    }
  }

  const separate = hostRuntimeUidMode().state === "separate";
  if (projectHasNoInternet(projectId, separate)) {
    throw new Error(CODEX_DEVICE_AUTH_NO_INTERNET_ERROR);
  }

  const id = randomUUID();
  const create = options.create === true;
  const credentialId = options.credentialId?.trim() || undefined;
  if (create && credentialId) {
    throw new Error("a new sign-in cannot target an existing credential");
  }
  const leaseId = await acquireCodexDeviceAuthLease({
    projectId,
    accountId,
    sessionId: id,
  });
  // Reconnects must not mutate the live cache until the provider identity has
  // been checked and the central authority accepts the replacement.
  const codexHome = resolveSubscriptionStagingHome(accountId, id);
  try {
    await ensureCodexCredentialsStoreFile(codexHome);
    await ensureCodexAuthFileExists(codexHome);
  } catch (err) {
    await releaseCodexDeviceAuthLease({ projectId, accountId, leaseId });
    throw err;
  }
  // Ensure we run in subscription auth mode (not key/shared-home fallback)
  // while performing device login.
  const authRuntime = subscriptionRuntime({
    projectId,
    accountId,
    codexHome,
    credentialId,
  });

  let spawned: { proc: ChildProcess };
  let separateLogin: SeparateCodexDeviceLogin | undefined;
  try {
    if (separate) {
      // a one-off sandbox run under the project's ids: the side container
      // below is refused on a separate host
      separateLogin = await spawnCodexDeviceLoginSeparate({
        projectId,
        codexHome,
      });
      spawned = separateLogin;
    } else
      spawned = await spawnCodexInProjectContainer({
        projectId,
        accountId,
        args: ["login", "--device-auth"],
        // Keep this process-specific. Normal Codex turns retain project-local
        // sessions, while device login writes only to the protected host cache.
        execOnlyEnv: {
          CODEX_HOME: PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME,
        },
        authRuntime,
        touchReason: "codex-device-auth",
        // This is a staging home. The verified lifecycle operation below is the
        // only path allowed to publish it to the account credential registry.
        syncSubscriptionAuthOnExit: false,
      });
  } catch (err) {
    await rm(codexHome, { recursive: true, force: true }).catch(() => {});
    await releaseCodexDeviceAuthLease({ projectId, accountId, leaseId });
    throw err;
  }
  const proc = spawned.proc;
  const session: DeviceAuthSession = {
    id,
    projectId,
    accountId,
    credentialId,
    create,
    codexHome,
    proc,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    state: "pending",
    output: "",
    leaseId,
    separate: separateLogin,
  };
  sessions.set(id, session);

  proc.stdout?.on("data", (chunk) => appendOutput(session, chunk.toString()));
  proc.stderr?.on("data", (chunk) => appendOutput(session, chunk.toString()));
  if (separateLogin) {
    watchSeparateLogin(session, separateLogin, verifySubscriptionAuth);
    return snapshot(session);
  }
  proc.on("error", (err) => {
    session.state = "failed";
    session.error = `${err}`;
    session.updatedAt = Date.now();
    logger.warn("codex device auth spawn error", {
      id,
      projectId,
      accountId,
      err: `${err}`,
    });
    void cleanupPendingAuthHome(session);
  });
  proc.on("exit", (code, signal) =>
    onLoginExit(session, code, signal, verifySubscriptionAuth),
  );

  return snapshot(session);
}

// A separate host's login: the outcome counts only once the run is settled
// (container gone, staging home the daemon's again and checked); until then
// nothing reads or removes the staging home.
function watchSeparateLogin(
  session: DeviceAuthSession,
  login: SeparateCodexDeviceLogin,
  verifySubscriptionAuth?: DeviceAuthVerifier,
): void {
  let clientError: string | undefined;
  login.proc.on("error", (err) => {
    clientError = `${err}`;
  });
  login.settled.then(
    ({ code, signal }) => {
      if (clientError && code !== 0 && !session.error) {
        session.error = clientError;
      }
      // ended early (canceled, superseded, timed out): abandonSession cleans up
      onLoginExit(session, code, signal, verifySubscriptionAuth);
    },
    (err) => {
      logger.warn("codex device auth: the sign-in's run did not end cleanly", {
        id: session.id,
        projectId: session.projectId,
        accountId: session.accountId,
        err: `${err}`,
      });
      // ended early: abandonSession cleans up
      if (isTerminal(session.state)) return;
      session.state = "failed";
      session.error =
        "ChatGPT sign-in could not be completed on this host. Please try again.";
      session.updatedAt = Date.now();
      void cleanupPendingAuthHome(session);
    },
  );
}

function onLoginExit(
  session: DeviceAuthSession,
  code: number | null,
  signal: NodeJS.Signals | null,
  verifySubscriptionAuth?: DeviceAuthVerifier,
): void {
  const { id, projectId, accountId } = session;
  session.exitCode = code;
  session.signal = signal;
  // Canceled, superseded or timed out: abandonSession cleans up.
  if (isTerminal(session.state)) return;
  session.updatedAt = Date.now();
  if (code === 0) {
    session.state = "syncing";
    void touchSubscriptionCacheUsage(session.codexHome).catch((err) => {
      logger.warn("failed to touch local codex subscription cache marker", {
        id,
        projectId,
        accountId,
        err: `${err}`,
      });
    });
    void (async () => {
      try {
        const verification = verifySubscriptionAuth
          ? await verifySubscriptionAuth({
              projectId: session.projectId,
              accountId: session.accountId,
              codexHome: session.codexHome,
              credentialId: session.credentialId,
            })
          : undefined;
        // Timed out while verifying: don't publish after it was abandoned.
        if (isTerminal(session.state)) return;
        const result = await pushSubscriptionAuthToRegistry({
          projectId: session.projectId,
          accountId: session.accountId,
          credentialId: session.credentialId,
          create: session.create,
          codexHome: session.codexHome,
          descriptorMetadata: verification?.descriptorMetadata,
        });
        if (sessions.get(session.id)?.state === "canceled") return;
        session.syncedToRegistry = result.ok;
        if (!result.ok) {
          session.state = "failed";
          session.syncError = "unable to sync credentials to central registry";
          session.error = result.error
            ? `ChatGPT sign-in succeeded, but CoCalc could not save the credential: ${result.error}`
            : "ChatGPT sign-in succeeded, but CoCalc could not save the credential. Please try signing in again.";
          session.updatedAt = Date.now();
          return;
        }
        session.credentialId = result.id;
        session.registryCreated = result.created;
        session.syncError = undefined;
        session.state = "completed";
        session.updatedAt = Date.now();
      } catch (err) {
        const current = sessions.get(session.id);
        if (!current || current.state === "canceled") return;
        logger.warn("codex device auth verification failed", {
          id,
          projectId,
          accountId,
          syncedToRegistry: session.syncedToRegistry,
          err: `${err}`,
        });
        session.state = "failed";
        session.syncedToRegistry = session.syncedToRegistry === true;
        session.syncError = `${err}`;
        session.error =
          "ChatGPT sign-in succeeded, but CoCalc could not verify that Codex can use the saved credential. Please try signing in again.";
        session.updatedAt = Date.now();
      } finally {
        await cleanupPendingAuthHome(session);
      }
    })();
  } else {
    session.state = "failed";
    if (!session.error) {
      // Promote common known failures to actionable user-facing errors.
      session.error = classifyDeviceAuthFailure(session.output, code ?? null);
      if (session.error.startsWith("codex login exited")) {
        session.error = `codex login exited with code=${code} signal=${signal}`;
      }
    }
    void cleanupPendingAuthHome(session);
  }
  logger.debug("codex device auth exited", {
    id,
    projectId,
    accountId,
    state: session.state,
    code,
    signal,
  });
}

function snapshot(session: DeviceAuthSession) {
  return {
    id: session.id,
    projectId: session.projectId,
    accountId: session.accountId,
    credentialId: session.credentialId,
    create: session.create,
    codexHome: session.codexHome,
    state: session.state,
    verificationUrl: session.verificationUrl,
    userCode: session.userCode,
    output: session.output,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    exitCode: session.exitCode,
    signal: session.signal,
    error: session.error,
    syncedToRegistry: session.syncedToRegistry,
    registryCreated: session.registryCreated,
    syncError: session.syncError,
  };
}

export function getCodexDeviceAuthStatus(
  id: string,
): ReturnType<typeof snapshot> | undefined {
  pruneSessions();
  const session = sessions.get(id);
  if (!session) return undefined;
  return snapshot(session);
}

export function cancelCodexDeviceAuth(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  if (session.state !== "pending") return false;
  void abandonSession(session, "canceled");
  return true;
}

import { promises as fs } from "node:fs";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import callHub from "@cocalc/conat/hub/call-hub";
import { codexAuthJsonToAppServerLogin } from "@cocalc/ai/acp";
import { getMasterConatClient } from "../master-conat-client";
import { getLocalHostId } from "../sqlite/hosts";
import { ensureCodexCredentialsStoreFile } from "./codex-auth";

const logger = getLogger("project-host:codex-auth-registry");
const SUBSCRIPTION_CREDENTIAL_SELECTOR = {
  provider: "openai",
  kind: "codex-subscription-auth-json",
  scope: "account" as const,
};
const OPENAI_API_KEY_KIND = "openai-api-key";
const DEVICE_AUTH_LEASE_KIND = "codex-device-auth-lease";
// Covers one sign-in (pending at most 20 minutes, then saving at most 3; see
// codex-device-auth.ts), so a lease its host never released (e.g. the host
// restarted) blocks the account's next sign-in for at most this long.
export const DEVICE_AUTH_LEASE_MS = 25 * 60 * 1000;

type PullResult = {
  pulled: boolean;
  credentialId?: string;
  source?: "registry";
  missing?: boolean;
  skipped?: "local-newer";
  registryUpdatedAt?: string;
};

const syncedSubscriptionAuthSignatures = new Map<string, string>();
const SITE_OPENAI_KEY_CACHE_TTL_MS = Math.max(
  60_000,
  Number(process.env.COCALC_CODEX_SITE_KEY_CACHE_TTL_MS ?? 60 * 60_000),
);
const SITE_OPENAI_KEY_MISSING_TTL_MS = Math.max(
  30_000,
  Number(process.env.COCALC_CODEX_SITE_KEY_MISSING_TTL_MS ?? 5 * 60_000),
);

let siteOpenAiKeyCache: {
  enabled: boolean;
  has_api_key: boolean;
  api_key?: string;
  expires: number;
  refreshPromise?: Promise<void>;
} = {
  enabled: false,
  has_api_key: false,
  expires: 0,
};

function getHubCaller():
  | {
      client: NonNullable<ReturnType<typeof getMasterConatClient>>;
      host_id: string;
    }
  | undefined {
  const client = getMasterConatClient();
  const host_id = getLocalHostId();
  if (!client || !host_id) {
    return;
  }
  return { client, host_id };
}

export async function acquireCodexDeviceAuthLease({
  projectId,
  accountId,
  sessionId,
}: {
  projectId: string;
  accountId: string;
  sessionId: string;
}): Promise<string> {
  const caller = getHubCaller();
  if (!caller) {
    throw new Error(
      "ChatGPT sign-in cannot start while the project host is disconnected from the hub.",
    );
  }
  try {
    const result = await callHub({
      ...caller,
      name: "hosts.upsertExternalCredential",
      args: [
        {
          project_id: projectId,
          selector: {
            provider: "openai",
            kind: DEVICE_AUTH_LEASE_KIND,
            scope: "account",
            owner_account_id: accountId,
          },
          payload: sessionId,
          metadata: {
            lease_expires_at: new Date(
              Date.now() + DEVICE_AUTH_LEASE_MS,
            ).toISOString(),
          },
          create: true,
          max_active: 1,
        },
      ],
      timeout: 15_000,
    });
    if (!result?.id) throw new Error("device-auth lease was not created");
    return result.id;
  } catch (err) {
    // The hub's limit refusal means another sign-in holds the lease; its text
    // is matched, never shown or logged (the hub logs refusals itself).
    const held =
      /^(Error:\s*)*at most \d+ active credentials are allowed\b/.test(
        `${(err as any)?.message ?? ""}`,
      );
    logger.warn("failed to acquire codex device-auth lease", {
      projectId,
      accountId,
      reason: held ? "held" : "unavailable",
    });
    throw new Error(
      held
        ? `A ChatGPT sign-in is already in progress for this CoCalc account (maybe in another project). It ends within ${DEVICE_AUTH_LEASE_MS / 60_000} minutes, or when it is canceled.`
        : "CoCalc could not check whether a ChatGPT sign-in is already in progress for this account. Please try again.",
    );
  }
}

export async function releaseCodexDeviceAuthLease({
  projectId,
  accountId,
  leaseId,
}: {
  projectId: string;
  accountId: string;
  leaseId: string;
}): Promise<void> {
  const caller = getHubCaller();
  if (!caller) return;
  try {
    await callHub({
      ...caller,
      name: "hosts.releaseCodexDeviceAuthLease",
      args: [
        {
          project_id: projectId,
          owner_account_id: accountId,
          lease_id: leaseId,
        },
      ],
      timeout: 10_000,
    });
  } catch (err) {
    logger.warn("failed to release codex device-auth lease", {
      projectId,
      accountId,
      leaseId,
      err: `${err}`,
    });
  }
}

function siteKeyTtlMs(): number {
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.max(10_000, Math.floor(SITE_OPENAI_KEY_CACHE_TTL_MS * jitter));
}

function siteKeyMissingTtlMs(): number {
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.max(10_000, Math.floor(SITE_OPENAI_KEY_MISSING_TTL_MS * jitter));
}

async function refreshSiteOpenAiApiKeyFromHub({
  force = false,
}: {
  force?: boolean;
} = {}): Promise<void> {
  const now = Date.now();
  if (!force && siteOpenAiKeyCache.expires > now) {
    return;
  }
  if (siteOpenAiKeyCache.refreshPromise) {
    return await siteOpenAiKeyCache.refreshPromise;
  }
  const caller = getHubCaller();
  if (!caller) return;

  const refreshPromise = (async () => {
    try {
      const result = await callHub({
        ...caller,
        name: "hosts.getSiteOpenAiApiKey",
        args: [{}],
        timeout: 10_000,
      });
      const enabled = !!result?.enabled;
      const has_api_key = !!result?.has_api_key;
      const api_key =
        typeof result?.api_key === "string" ? result.api_key.trim() : undefined;
      siteOpenAiKeyCache = {
        enabled,
        has_api_key,
        api_key: api_key || undefined,
        expires:
          Date.now() +
          (enabled && has_api_key ? siteKeyTtlMs() : siteKeyMissingTtlMs()),
      };
    } catch (err) {
      logger.debug("refreshSiteOpenAiApiKeyFromHub failed", {
        err: `${err}`,
      });
      // Keep current value but retry soon.
      siteOpenAiKeyCache = {
        ...siteOpenAiKeyCache,
        expires: Date.now() + 15_000,
      };
    }
  })().finally(() => {
    if (siteOpenAiKeyCache.refreshPromise === refreshPromise) {
      siteOpenAiKeyCache = {
        ...siteOpenAiKeyCache,
        refreshPromise: undefined,
      };
    }
  });
  siteOpenAiKeyCache = {
    ...siteOpenAiKeyCache,
    refreshPromise,
  };
  await refreshPromise;
}

async function readLocalAuth(codexHome: string): Promise<string | undefined> {
  const authPath = join(codexHome, "auth.json");
  try {
    const raw = await fs.readFile(authPath, "utf8");
    return raw?.trim() ? raw : undefined;
  } catch {
    return undefined;
  }
}

function authLastRefreshMs(payload: string): number | undefined {
  try {
    const value = Date.parse(JSON.parse(payload)?.last_refresh);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function localAuthSignature(
  codexHome: string,
): Promise<string | undefined> {
  const authPath = join(codexHome, "auth.json");
  try {
    const stat = await fs.stat(authPath);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

async function localAuthMtimeMs(
  codexHome: string,
): Promise<number | undefined> {
  const authPath = join(codexHome, "auth.json");
  try {
    const stat = await fs.stat(authPath);
    return stat.mtimeMs;
  } catch {
    return undefined;
  }
}

async function writeLocalAuth({
  codexHome,
  payload,
}: {
  codexHome: string;
  payload: string;
}): Promise<void> {
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  const authPath = join(codexHome, "auth.json");
  await fs.writeFile(authPath, payload, { mode: 0o600 });
  await ensureCodexCredentialsStoreFile(codexHome);
  const signature = await localAuthSignature(codexHome);
  if (signature) {
    syncedSubscriptionAuthSignatures.set(codexHome, signature);
  }
}

export type SubscriptionAuthSyncReason =
  | "not_connected"
  | "unusable_auth"
  | "credential_unavailable"
  | "account_mismatch"
  | "access_denied"
  | "credential_limit"
  | "timeout"
  | "unknown";

// What the person signing in is told for each reason. Only these fixed texts
// are shown: a hub error's own text never reaches the person or this log (it
// may carry infrastructure or other data; the hub logs it under its policy).
export const SUBSCRIPTION_AUTH_SYNC_REASON_TEXT: Record<
  SubscriptionAuthSyncReason,
  string
> = {
  not_connected: "this project host is not connected to CoCalc",
  unusable_auth: "Codex did not save a usable ChatGPT sign-in",
  credential_unavailable:
    "the ChatGPT subscription being reconnected is no longer available; add it as a new subscription",
  account_mismatch:
    "this sign-in is for a different ChatGPT account or workspace than the subscription being reconnected; sign in to that one, or add a new subscription",
  access_denied: "this project host may not save credentials for this project",
  credential_limit: "you have the maximum number of ChatGPT subscriptions",
  timeout: "CoCalc did not answer in time",
  unknown: "CoCalc refused to save it",
};

// Known hub refusals of hosts.upsertExternalCredential, by their fixed text
// (callHub appends its own context, which is ignored).
const HUB_REASON_PATTERNS: [RegExp, SubscriptionAuthSyncReason][] = [
  [/^reconnect must use the same ChatGPT account\b/, "account_mismatch"],
  [/^(default )?credential is unavailable\b/, "credential_unavailable"],
  [/^host is not authorized for this credential project\b/, "access_denied"],
  [/^at most \d+ active credentials are allowed\b/, "credential_limit"],
  [/^timeout\b/i, "timeout"],
];

export function classifyHubSaveError(err: unknown): {
  reason: SubscriptionAuthSyncReason;
  code?: string;
} {
  let message = "";
  let rawCode: unknown;
  try {
    message = `${(err as any)?.message ?? ""}`;
    rawCode = (err as any)?.code;
  } catch {}
  message = message.replace(/^(Error:\s*)+/, "").trim();
  const code =
    typeof rawCode === "number" ||
    (typeof rawCode === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(rawCode))
      ? `${rawCode}`
      : undefined;
  if (code === "408") return { reason: "timeout", code };
  for (const [pattern, reason] of HUB_REASON_PATTERNS) {
    if (pattern.test(message)) return { reason, code };
  }
  return { reason: "unknown", code };
}

export async function pushSubscriptionAuthToRegistry({
  projectId,
  accountId,
  credentialId,
  create,
  codexHome,
  content,
  descriptorMetadata,
}: {
  projectId: string;
  accountId: string;
  credentialId?: string;
  create?: boolean;
  codexHome: string;
  content?: string;
  descriptorMetadata?: { email?: string; label?: string };
}): Promise<{
  ok: boolean;
  id?: string;
  created?: boolean;
  // Why it was not saved: a fixed text from SUBSCRIPTION_AUTH_SYNC_REASON_TEXT.
  reason?: SubscriptionAuthSyncReason;
  error?: string;
}> {
  const caller = getHubCaller();
  if (!caller) {
    logger.warn("unable to sync subscription auth: no hub connection", {
      projectId,
      accountId,
    });
    return {
      ok: false,
      reason: "not_connected",
      error: SUBSCRIPTION_AUTH_SYNC_REASON_TEXT.not_connected,
    };
  }
  const payload = content ?? (await readLocalAuth(codexHome));
  const login = payload ? codexAuthJsonToAppServerLogin(payload) : undefined;
  if (
    !payload ||
    login?.type !== "chatgptAuthTokens" ||
    !login.chatgptAccountId
  ) {
    logger.warn("refusing to sync unusable subscription auth", {
      projectId,
      accountId,
    });
    return {
      ok: false,
      reason: "unusable_auth",
      error: SUBSCRIPTION_AUTH_SYNC_REASON_TEXT.unusable_auth,
    };
  }
  try {
    const result = await callHub({
      ...caller,
      name: "hosts.upsertExternalCredential",
      args: [
        {
          project_id: projectId,
          selector: {
            ...SUBSCRIPTION_CREDENTIAL_SELECTOR,
            owner_account_id: accountId,
          },
          payload,
          metadata: {
            format: "auth.json",
            source: "project-host",
            provider_account_id: login.chatgptAccountId,
            plan_type: login.chatgptPlanType,
            ...(descriptorMetadata?.email
              ? { email: descriptorMetadata.email }
              : {}),
            ...(descriptorMetadata?.label
              ? { label: descriptorMetadata.label }
              : {}),
          },
          credential_id: credentialId,
          create,
          max_active: create ? 10 : undefined,
          deduplicate_metadata: create
            ? {
                key: "provider_account_id",
                value: login.chatgptAccountId,
              }
            : undefined,
        },
      ],
      timeout: 15000,
    });
    return { ok: true, id: result?.id, created: result?.created };
  } catch (err) {
    const { reason, code } = classifyHubSaveError(err);
    logger.warn("hub refused to save subscription auth", {
      projectId,
      accountId,
      credentialId,
      create,
      reason,
      code,
    });
    return {
      ok: false,
      reason,
      error: SUBSCRIPTION_AUTH_SYNC_REASON_TEXT[reason],
    };
  }
}

export async function syncSubscriptionAuthToRegistryIfChanged({
  projectId,
  accountId,
  credentialId,
  codexHome,
  force = false,
}: {
  projectId: string;
  accountId: string;
  credentialId?: string;
  codexHome: string;
  force?: boolean;
}): Promise<{ ok: boolean; id?: string; skipped?: boolean }> {
  const signature = await localAuthSignature(codexHome);
  if (!signature) {
    return { ok: false, skipped: true };
  }
  if (!force && syncedSubscriptionAuthSignatures.get(codexHome) === signature) {
    return { ok: true, skipped: true };
  }
  const payload = await readLocalAuth(codexHome);
  if (!payload) {
    return { ok: false, skipped: true };
  }
  if (!force) {
    const caller = getHubCaller();
    if (!caller) return { ok: false, skipped: true };
    try {
      const current = await callHub({
        ...caller,
        name: "hosts.getExternalCredential",
        args: [
          {
            project_id: projectId,
            selector: {
              ...SUBSCRIPTION_CREDENTIAL_SELECTOR,
              owner_account_id: accountId,
            },
            credential_id: credentialId,
          },
        ],
        timeout: 15_000,
      });
      const registryPayload = current?.payload;
      if (typeof registryPayload === "string" && registryPayload.trim()) {
        if (registryPayload === payload) {
          syncedSubscriptionAuthSignatures.set(codexHome, signature);
          return { ok: true, id: current.id, skipped: true };
        }
        const localRefreshMs = authLastRefreshMs(payload);
        const registryRefreshMs = authLastRefreshMs(registryPayload);
        if (
          localRefreshMs == null ||
          (registryRefreshMs != null && registryRefreshMs >= localRefreshMs)
        ) {
          await writeLocalAuth({ codexHome, payload: registryPayload });
          return { ok: true, id: current.id, skipped: true };
        }
      }
    } catch (err) {
      logger.debug("failed comparing subscription auth with registry", {
        projectId,
        accountId,
        err: `${err}`,
      });
      return { ok: false, skipped: true };
    }
  }
  const result = await pushSubscriptionAuthToRegistry({
    projectId,
    accountId,
    credentialId,
    codexHome,
    content: payload,
  });
  if (result.ok) {
    syncedSubscriptionAuthSignatures.set(codexHome, signature);
  }
  return {
    ...result,
    skipped: false,
  };
}

export async function touchSubscriptionAuthInRegistry({
  projectId,
  accountId,
  credentialId,
}: {
  projectId: string;
  accountId: string;
  credentialId?: string;
}): Promise<boolean> {
  const caller = getHubCaller();
  if (!caller) {
    return false;
  }
  try {
    const touched = await callHub({
      ...caller,
      name: "hosts.touchExternalCredential",
      args: [
        {
          project_id: projectId,
          selector: {
            ...SUBSCRIPTION_CREDENTIAL_SELECTOR,
            owner_account_id: accountId,
          },
          credential_id: credentialId,
        },
      ],
      timeout: 10_000,
    });
    return !!touched;
  } catch (err) {
    logger.debug("touchSubscriptionAuthInRegistry failed", {
      projectId,
      accountId,
      err: `${err}`,
    });
    return false;
  }
}

export async function pullSubscriptionAuthFromRegistry({
  projectId,
  accountId,
  credentialId,
  codexHome,
  onlyIfNewer = false,
  requireAuthority = false,
}: {
  projectId: string;
  accountId: string;
  credentialId?: string;
  codexHome: string;
  onlyIfNewer?: boolean;
  requireAuthority?: boolean;
}): Promise<PullResult> {
  const caller = getHubCaller();
  if (!caller) {
    if (requireAuthority) {
      throw new Error(
        "ChatGPT Plan authorization is temporarily unavailable. Please retry when this project host is connected.",
      );
    }
    return { pulled: false };
  }
  try {
    const result = await callHub({
      ...caller,
      name: "hosts.getExternalCredential",
      args: [
        {
          project_id: projectId,
          selector: {
            ...SUBSCRIPTION_CREDENTIAL_SELECTOR,
            owner_account_id: accountId,
          },
          credential_id: credentialId,
        },
      ],
      timeout: 15000,
    });
    const payload = result?.payload;
    const registryUpdatedAt =
      typeof result?.updated === "string" || result?.updated instanceof Date
        ? new Date(result.updated).toISOString()
        : undefined;
    if (typeof payload !== "string" || !payload.trim()) {
      return { pulled: false, missing: true };
    }
    if (onlyIfNewer && registryUpdatedAt) {
      const registryUpdatedMs = new Date(registryUpdatedAt).getTime();
      const localMtimeMs = await localAuthMtimeMs(codexHome);
      if (
        localMtimeMs != null &&
        Number.isFinite(registryUpdatedMs) &&
        registryUpdatedMs <= localMtimeMs
      ) {
        return {
          pulled: false,
          skipped: "local-newer",
          registryUpdatedAt,
          credentialId: result.id,
        };
      }
    }
    await writeLocalAuth({ codexHome, payload });
    return {
      pulled: true,
      source: "registry",
      registryUpdatedAt,
      credentialId: result.id,
    };
  } catch (err) {
    logger.debug("pullSubscriptionAuthFromRegistry failed", {
      projectId,
      accountId,
      err: `${err}`,
    });
    if (requireAuthority) {
      throw new Error(
        "ChatGPT Plan authorization could not be verified. Please retry shortly.",
      );
    }
    return { pulled: false };
  }
}

export async function refreshSubscriptionAuthFromRegistry({
  projectId,
  accountId,
  credentialId,
  codexHome,
  previousAccessTokenHash,
}: {
  projectId: string;
  accountId: string;
  credentialId?: string;
  codexHome: string;
  previousAccessTokenHash: string;
}): Promise<{ refreshed: boolean; updated?: string }> {
  const caller = getHubCaller();
  if (!caller) {
    throw new Error(
      "ChatGPT sign-in cannot be refreshed because the project host is disconnected from the hub.",
    );
  }
  const result = await callHub({
    ...caller,
    name: "hosts.refreshCodexSubscriptionAuth",
    args: [
      {
        project_id: projectId,
        owner_account_id: accountId,
        credential_id: credentialId,
        previous_access_token_hash: previousAccessTokenHash,
      },
    ],
    timeout: 9_000,
  });
  const payload = result?.payload;
  if (typeof payload !== "string" || !payload.trim()) {
    throw new Error(
      "ChatGPT sign-in refresh returned no credential. Sign in again with ChatGPT in CoCalc.",
    );
  }
  await writeLocalAuth({ codexHome, payload });
  return {
    refreshed: !!result?.refreshed,
    updated:
      typeof result?.updated === "string" || result?.updated instanceof Date
        ? new Date(result.updated).toISOString()
        : undefined,
  };
}

async function getCredentialPayloadFromRegistry({
  projectId,
  selector,
}: {
  projectId: string;
  selector: {
    provider: string;
    kind: string;
    scope: "account" | "project";
    owner_account_id?: string;
    project_id?: string;
  };
}): Promise<string | undefined> {
  const caller = getHubCaller();
  if (!caller) return undefined;
  try {
    const result = await callHub({
      ...caller,
      name: "hosts.getExternalCredential",
      args: [{ project_id: projectId, selector }],
      timeout: 10_000,
    });
    const payload = result?.payload;
    if (typeof payload !== "string") return undefined;
    const trimmed = payload.trim();
    return trimmed || undefined;
  } catch (err) {
    logger.debug("getCredentialPayloadFromRegistry failed", {
      projectId,
      selector,
      err: `${err}`,
    });
    return undefined;
  }
}

export async function getProjectOpenAiApiKeyFromRegistry({
  projectId,
}: {
  projectId: string;
}): Promise<string | undefined> {
  return await getCredentialPayloadFromRegistry({
    projectId,
    selector: {
      provider: "openai",
      kind: OPENAI_API_KEY_KIND,
      scope: "project",
      project_id: projectId,
    },
  });
}

export async function getAccountOpenAiApiKeyFromRegistry({
  projectId,
  accountId,
}: {
  projectId: string;
  accountId: string;
}): Promise<string | undefined> {
  return await getCredentialPayloadFromRegistry({
    projectId,
    selector: {
      provider: "openai",
      kind: OPENAI_API_KEY_KIND,
      scope: "account",
      owner_account_id: accountId,
    },
  });
}

export async function getSiteOpenAiApiKeyFromHub({
  forceRefresh = false,
}: {
  forceRefresh?: boolean;
} = {}): Promise<string | undefined> {
  await refreshSiteOpenAiApiKeyFromHub({ force: forceRefresh });
  if (!siteOpenAiKeyCache.enabled || !siteOpenAiKeyCache.has_api_key) {
    return undefined;
  }
  const key = siteOpenAiKeyCache.api_key?.trim();
  return key ? key : undefined;
}

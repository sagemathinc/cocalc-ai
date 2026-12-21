// Central-hub auth adapter. Project-host has a sibling adapter at
// src/packages/project-host/conat-auth.ts.
// Both adapters intentionally share subject-policy logic from
// src/packages/conat/auth/subject-policy.ts.
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  authenticateFederatedBroker,
  isFederatedBrokerAllowed,
  looksLikeGoogleIdToken,
  brokerTransportLostSubject,
  isBayOnlyBrokerSubscription,
  isExactBrokerStamp,
  isExactLossStamp,
  isReservedForFederatedBroker,
  signerRecordFromSetting,
} from "@cocalc/server/federated-connectors/broker-auth";
import { FEDERATED_BROKER_SIGNER_SETTING } from "@cocalc/util/ai/federated-connectors";
import { isFederatedBrokerLossPrincipal } from "@cocalc/conat/core/server";
import { getAccountIdFromRememberMe } from "@cocalc/server/auth/get-account";
import { trackConnectedSession } from "@cocalc/server/auth/session-expiry";
import { parse } from "cookie";
import {
  getRememberMeCookieNamesForRequest,
  getRememberMeCookieValuesFromHeader,
  getRememberMeHashFromCookieValue,
} from "@cocalc/server/auth/remember-me";
import LRU from "lru-cache";
import {
  AGENT_IDENTITY_TOKEN_PREFIX,
  allowsAgentSubject,
} from "@cocalc/conat/agents/protocol";
import { agentStore } from "@cocalc/server/agents/store";
import {
  EXTERNAL_AGENT_TOKEN_PREFIX,
  parseExternalAgentToken,
  allowsExternalAgentSubject,
} from "@cocalc/conat/agents/external";
import {
  assertExternalAgentLoginEnabled,
  externalStore,
} from "@cocalc/server/agents/external";
import { conatPassword } from "@cocalc/backend/data";
import {
  ACCOUNT_ID_COOKIE_NAME,
  API_COOKIE_NAME,
  BAY_CREDENTIAL_COOKIE_NAME,
  HUB_PASSWORD_COOKIE_NAME,
  PROJECT_SECRET_COOKIE_NAME,
  PROJECT_ID_COOKIE_NAME,
  REMEMBER_ME_COOKIE_NAME,
} from "@cocalc/backend/auth/cookie-names";
import {
  authenticateBayCredential,
  isBayCredentialUserActive,
} from "@cocalc/server/inter-bay/bay-credentials";
import { getLogger } from "@cocalc/backend/logger";
import { assertCookieOrigin } from "./browser-origin";
import {
  getConfiguredClusterId,
  getConfiguredClusterRole,
} from "@cocalc/server/cluster-config";
import type { AuthenticatedCaller } from "@cocalc/conat/core/client";
import { getAccountWithApiKey } from "@cocalc/server/api/manage";
import { getProjectSecretToken } from "@cocalc/server/projects/control/secret-token";
import { getAdmins } from "@cocalc/server/accounts/is-admin";
import { verifyProjectHostToken } from "@cocalc/server/project-host/bootstrap-token";
import {
  hasProjectCollaboratorAccessAllowRemote,
  resolveProjectAccessAllowRemote,
} from "@cocalc/server/conat/project-remote-access";
import {
  getHostAccessForAccount,
  hostAccessRoleCan,
} from "@cocalc/server/project-host/access";
import { getProjectHostAuthTokenPublicKey } from "@cocalc/backend/data";
import { createHash, randomUUID } from "node:crypto";
import { agentReplyPrefix } from "@cocalc/conat/auth/agent-reply-prefix";
import { verifyProjectHostAuthToken } from "@cocalc/conat/auth/project-host-token";
import { isAcpSubject, parseAcpSubject } from "@cocalc/conat/ai/acp/subjects";
import { isValidUUID } from "@cocalc/util/misc";
import {
  hasApiKeyProjectCapability,
  isHostMonitoringApiKeyPrincipal,
  type ApiKeyPrincipal,
} from "@cocalc/server/api/api-key-scope";
import type { ApiKeyCapability } from "@cocalc/util/db-schema/api-keys";
import { recordApiKeyAuditEventSoon } from "@cocalc/server/api/api-key-audit";
import { assertApiKeyProjectMembership } from "@cocalc/server/api/project-membership-revocation";
import { getHubManagedEgressBlockedMessage } from "./managed-egress-runtime";
import { recordBrowserAuthSession } from "./browser-auth-sessions";
import {
  ensureAccountSecurityStateReady,
  getAccountRevokedBeforeCached,
  isAccountBannedCached,
  startAccountSecurityStateSyncLoop,
} from "@cocalc/server/accounts/security-state";
import {
  type CoCalcUser,
  type CoCalcUserType,
  getCoCalcUserId,
  getCoCalcUserType,
  checkCommonPermissions,
  extractShareFileSubject,
  extractViewerFileSubject,
  extractHostSubject,
  extractProjectSubject,
  isAccountAllowed as isAccountSubjectAllowed,
  isFileServerManagementSubject,
  isHostAllowed as isHostSubjectAllowed,
  isProjectAllowed as isProjectSubjectAllowed,
} from "@cocalc/conat/auth/subject-policy";

startAccountSecurityStateSyncLoop();

const logger = getLogger("conat-auth");
const COOKIES = `'${BAY_CREDENTIAL_COOKIE_NAME}', '${HUB_PASSWORD_COOKIE_NAME}', '${REMEMBER_ME_COOKIE_NAME}', ${API_COOKIE_NAME}, '${PROJECT_SECRET_COOKIE_NAME}' or '${PROJECT_ID_COOKIE_NAME}'`;
const DEFAULT_AGENT_SCOPES = ["browser_session", "project_session"] as const;

function readCookieValue(
  cookies: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return `${cookies[name] ?? cookies.account_id ?? ""}`
    .trim()
    .replace(/^"|"$/g, "");
}

function hubPasswordAccountImpersonationAllowed(): boolean {
  return process.env.NODE_ENV !== "production";
}

function readBrowserId(socket): string | undefined {
  const value = `${socket?.handshake?.auth?.browser_id ?? ""}`.trim();
  if (!value) return;
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(value)) return;
  return value;
}

function throwManagedEgressBlocked(account_id: string): never {
  const message =
    getHubManagedEgressBlockedMessage(account_id) ??
    "interactive session traffic is temporarily blocked for this account";
  throw Object.assign(new Error(message), {
    code: 429,
    authFailure: false,
  });
}

function assertHubInteractiveEgressAllowed(
  socket: any,
  user: CoCalcUserWithAgent,
): void {
  if (!user.account_id) return;
  if (!readBrowserId(socket)) return;
  if (getHubManagedEgressBlockedMessage(user.account_id)) {
    throwManagedEgressBlocked(user.account_id);
  }
}

// A connected browser is using its session: keep it from going idle while
// connected. The connection itself is never cut by expiry. Called only once
// the socket is admitted, and synchronously with checking that it is still
// connected, so its disconnect always releases the session: a socket that
// closed while it was authenticating is never tracked.
export function trackConnectedBrowserSession({
  socket,
  account_id,
  hash,
}: {
  socket: any;
  account_id: string;
  hash: string;
}): void {
  if (socket?.connected !== true || typeof socket?.once !== "function") return;
  const release = trackConnectedSession({ hash, account_id });
  socket.once("disconnect", release);
}

type CoCalcUserWithAgent = CoCalcUser & {
  auth_agent_id?: string;
  auth_agent_run_id?: string;
  auth_external_installation_id?: string;
  auth_actor?: "account" | "agent";
  auth_scopes?: string[];
  auth_project_id?: string;
  auth_iat_s?: number;
  auth_exp_s?: number;
  auth_token_fingerprint?: string;
};

type CoCalcUserWithApiKey = CoCalcUser & Partial<ApiKeyPrincipal>;

function readAgentProjectId(socket): string | undefined {
  const value = socket?.handshake?.auth?.project_id;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!isValidUUID(trimmed)) {
    throw Error("invalid agent project_id");
  }
  return trimmed;
}

function parseProjectHostAudienceHostId(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return;
  try {
    const payload = JSON.parse(
      Buffer.from(
        parts[1].replace(/-/g, "+").replace(/_/g, "/"),
        "base64",
      ).toString("utf8"),
    ) as { aud?: string };
    const aud = `${payload?.aud ?? ""}`;
    const prefix = "project-host:";
    if (!aud.startsWith(prefix)) return;
    const host_id = aud.slice(prefix.length);
    if (!isValidUUID(host_id)) return;
    return host_id;
  } catch {
    return;
  }
}

function verifyAgentScopedProjectHostBearer(
  bearerToken: string,
  socket?: any,
): CoCalcUserWithAgent | undefined {
  const host_id = parseProjectHostAudienceHostId(bearerToken);
  if (!host_id) return;
  try {
    const claims = verifyProjectHostAuthToken({
      token: bearerToken,
      host_id,
      public_key: getProjectHostAuthTokenPublicKey(),
    });
    if (claims.api_key != null) {
      return;
    }
    if (
      claims.act !== "account" ||
      claims.auth_actor !== "agent" ||
      !isValidUUID(claims.sub)
    ) {
      return;
    }
    const authProjectId = readAgentProjectId(socket);
    if (authProjectId && authProjectId !== claims.project_id) {
      throw new Error("agent token project mismatch");
    }
    if (!claims.project_id) return;
    const credentialIdentity = claims.sid
      ? ["agent-session", claims.sub, claims.project_id, claims.sid].join("\0")
      : bearerToken;
    const auth_token_fingerprint = createHash("sha256")
      .update(credentialIdentity)
      .digest("hex");
    return {
      account_id: claims.sub,
      auth_actor: "agent",
      auth_scopes: [...DEFAULT_AGENT_SCOPES],
      auth_project_id: claims.project_id,
      auth_iat_s: claims.iat,
      auth_exp_s: claims.exp,
      auth_token_fingerprint,
      // replies of its own, not the account's _INBOX.account-<id>
      auth_api_key_reply_prefix: agentReplyPrefix(auth_token_fingerprint),
    };
  } catch (err) {
    if (err instanceof Error && err.message === "token expired") {
      throw Object.assign(
        new Error(
          "project-scoped agent auth token expired; retry after the runtime refreshes its credentials",
        ),
        { code: "agent_auth_expired" },
      );
    }
    return;
  }
}

async function assertAccountSecurityStateAllowsToken({
  account_id,
  issued_at_s,
}: {
  account_id: string;
  issued_at_s?: number;
}): Promise<void> {
  if (
    !(await accountSecurityStateAllowsAccount({
      account_id,
      issued_at_s,
    }))
  ) {
    if (isAccountBannedCached(account_id)) {
      throw Error("account is banned");
    }
    throw Error("session revoked");
  }
}

async function accountSecurityStateAllowsAccount({
  account_id,
  issued_at_s,
}: {
  account_id: string;
  issued_at_s?: number;
}): Promise<boolean> {
  await ensureAccountSecurityStateReady();
  if (isAccountBannedCached(account_id)) {
    return false;
  }
  const revokedBeforeMs = getAccountRevokedBeforeCached(account_id);
  if (
    revokedBeforeMs != null &&
    Number.isFinite(issued_at_s) &&
    Math.floor(issued_at_s as number) * 1000 <= revokedBeforeMs
  ) {
    return false;
  }
  return true;
}

export async function getUser(
  socket,
  systemAccounts?: { [cookieName: string]: { password: string; user: any } },
  options?: { revalidation?: boolean },
): Promise<CoCalcUser> {
  const bearerToken = getBearerToken(socket);
  if (bearerToken) {
    // The federated token broker: a Google ID token for the recorded signer
    // (G3b). Recognized by its issuer; a failure never falls through.
    if (looksLikeGoogleIdToken(bearerToken)) {
      const settings = (await getServerSettings()) as Record<string, unknown>;
      return (await authenticateFederatedBroker({
        token: bearerToken,
        clusterId: getConfiguredClusterId(),
        signerSetting: settings[FEDERATED_BROKER_SIGNER_SETTING],
      })) as CoCalcUser;
    }
    if (bearerToken.startsWith(EXTERNAL_AGENT_TOKEN_PREFIX)) {
      assertExternalAgentLoginEnabled();
      const installation = await externalStore().authenticate(bearerToken);
      return {
        account_id: installation.account_id,
        auth_actor: "agent",
        auth_agent_id: installation.agent_id,
        auth_external_installation_id: installation.installation_id,
        auth_token_fingerprint: createHash("sha256")
          .update(parseExternalAgentToken(bearerToken).secret)
          .digest("hex"),
        auth_iat_s: new Date(installation.created_at).getTime() / 1000,
        auth_exp_s: new Date(installation.expires_at).getTime() / 1000,
        auth_scopes: [],
      };
    }
    if (bearerToken.startsWith(AGENT_IDENTITY_TOKEN_PREFIX)) {
      const run = await agentStore().authenticate(bearerToken);
      await assertAccountSecurityStateAllowsToken({
        account_id: run.account_id,
        issued_at_s: run.issued_at.getTime() / 1000,
      });
      return {
        account_id: run.account_id,
        auth_actor: "agent",
        auth_agent_id: run.agent_id,
        auth_agent_run_id: run.run_id,
        auth_token_fingerprint: run.token_hash,
        auth_iat_s: run.issued_at.getTime() / 1000,
        auth_exp_s: run.expires_at.getTime() / 1000,
        auth_scopes: [],
      };
    }
    const hostToken = await verifyProjectHostToken(bearerToken, {
      purpose: "master-conat",
    });
    if (hostToken) {
      return { host_id: hostToken.host_id };
    }
    const agentUser = verifyAgentScopedProjectHostBearer(bearerToken, socket);
    if (agentUser) {
      await assertAccountSecurityStateAllowsToken({
        account_id: agentUser.account_id!,
        issued_at_s: agentUser.auth_iat_s,
      });
      assertHubInteractiveEgressAllowed(socket, agentUser);
      return agentUser;
    }
    throw Error("invalid master host auth token");
  }

  const projectScopedAuth = getProjectScopedAuthFromHandshake(socket);
  if (projectScopedAuth) {
    if (
      (await getProjectSecretToken(projectScopedAuth.project_id)) ==
      projectScopedAuth.secret
    ) {
      return { project_id: projectScopedAuth.project_id };
    }
    throw Error("invalid secret token for project");
  }

  if (!socket.handshake.headers.cookie) {
    throw Error(`no auth cookie set; set one of ${COOKIES}`);
  }

  const cookies = parse(socket.handshake.headers.cookie);

  const bayCredential = cookies[BAY_CREDENTIAL_COOKIE_NAME];
  if (bayCredential) {
    return await authenticateBayCredential(bayCredential);
  }

  if (systemAccounts != null) {
    for (const cookieName in systemAccounts) {
      if (cookies[cookieName] !== undefined) {
        if (cookies[cookieName] == systemAccounts[cookieName].password) {
          return systemAccounts[cookieName].user;
        } else {
          throw Error("invalid system account password");
        }
      }
    }
  }

  // TODO - SECURITY: we need to have host passwords and {return host_id:"host_id"} and allow hosts to publish to host-{host_id} only.

  if (cookies[HUB_PASSWORD_COOKIE_NAME]) {
    if (cookies[HUB_PASSWORD_COOKIE_NAME] == conatPassword) {
      const account_id = readCookieValue(cookies, ACCOUNT_ID_COOKIE_NAME);
      if (account_id) {
        if (!hubPasswordAccountImpersonationAllowed()) {
          throw Error(
            "hub-password account impersonation is only available in development",
          );
        }
        if (!isValidUUID(account_id)) {
          throw Error("invalid hub-password account impersonation account_id");
        }
        return { account_id };
      }
      return { hub_id: "hub" };
    } else {
      throw Error(`invalid hub password`);
    }
  }

  if (cookies[API_COOKIE_NAME]) {
    // account API key
    await assertCookieOrigin(socket.handshake.headers, "api-key-cookie");
    const user = await getAccountWithApiKey(cookies[API_COOKIE_NAME]!, {
      recordActivity: !options?.revalidation,
    });
    if (!user) {
      throw Error("api key no longer valid");
    }
    assertHubInteractiveEgressAllowed(socket, user);
    return {
      ...user,
      auth_api_key_reply_prefix: `_INBOX.api-key-${randomUUID()}`,
    };
  }
  if (cookies[PROJECT_SECRET_COOKIE_NAME]) {
    await assertCookieOrigin(socket.handshake.headers, "project-secret-cookie");
    const project_id = cookies[PROJECT_ID_COOKIE_NAME];
    if (!project_id) {
      throw Error(
        `must specify project_id in the cookie ${PROJECT_ID_COOKIE_NAME}`,
      );
    }
    const secret = cookies[PROJECT_SECRET_COOKIE_NAME];
    if ((await getProjectSecretToken(project_id)) == secret) {
      return { project_id: project_id! };
    } else {
      throw Error("invalid secret token for project");
      // ONLY ENABLE THIS WHEN DOING DANGEROUS DEBUGGING
      // TODO -- this is NOT secure!
      //       throw Error(
      //         `invalid secret token for project: ${JSON.stringify({ correct: await getProjectSecretToken(project_id), secret })}`,
      //       );
    }
  }

  await assertCookieOrigin(socket.handshake.headers, "remember-me");
  const values = getRememberMeCookieValuesFromHeader(
    socket.handshake.headers.cookie,
    getRememberMeCookieNamesForRequest({
      headers: socket.handshake.headers,
      protocol:
        `${socket.handshake.headers["x-forwarded-proto"] ?? ""}`
          .split(",")[0]
          .trim() || "https",
      secure: true,
    } as any),
  );
  if (values.length === 0) {
    throw Error(`must set one of the following cookies: ${COOKIES}`);
  }
  let sawValidHash = false;
  for (const value of values) {
    let hash: string | undefined;
    try {
      hash = getRememberMeHashFromCookieValue(value);
    } catch {
      continue;
    }
    if (!hash) {
      continue;
    }
    sawValidHash = true;
    const account_id = await getAccountIdFromRememberMe(hash);
    if (!account_id) {
      continue;
    }
    recordBrowserAuthSession({
      account_id,
      browser_id: readBrowserId(socket),
      session_hash: hash,
    });
    const user = { account_id, auth_session_hash: hash };
    assertHubInteractiveEgressAllowed(socket, user);
    if (!options?.revalidation) {
      trackConnectedBrowserSession({ socket, account_id, hash });
    }
    return user;
  }
  if (!sawValidHash) {
    throw Error("invalid remember me cookie");
  }
  throw Error("remember me cookie expired");
}

function getBearerToken(socket): string | undefined {
  const fromAuth = socket?.handshake?.auth?.bearer;
  if (typeof fromAuth === "string" && fromAuth.trim()) {
    return fromAuth.trim();
  }
  const authHeader = socket?.handshake?.headers?.authorization;
  if (typeof authHeader === "string") {
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (m?.[1]) {
      return m[1].trim();
    }
  }
  return undefined;
}

function getProjectScopedAuthFromHandshake(
  socket: any,
): { project_id: string; secret: string } | undefined {
  const auth = socket?.handshake?.auth;
  const secret =
    typeof auth?.project_secret === "string" ? auth.project_secret.trim() : "";
  const project_id =
    typeof auth?.project_id === "string" ? auth.project_id.trim() : "";
  if (!secret && !project_id) {
    return undefined;
  }
  if (!project_id) {
    throw Error("must specify project_id in socket handshake auth");
  }
  if (!isValidUUID(project_id)) {
    throw Error("invalid project_id in socket handshake auth");
  }
  if (!secret) {
    throw Error("must specify project_secret in socket handshake auth");
  }
  return { project_id, secret };
}

const isAllowedCache = new LRU<string, boolean>({
  max: 10000,
  ttl: 1000 * 60, // 1 minute
});

function shouldCacheIsAllowedDecision(subject: string): boolean {
  // Project/host/share authorization is mutable and security-sensitive.
  // A demoted collaborator must not keep unrestricted project access through a
  // stale socket auth cache entry.
  return (
    !extractProjectSubject(subject) &&
    !extractHostSubject(subject) &&
    !extractShareFileSubject(subject) &&
    !extractViewerFileSubject(subject)
  );
}

const INTER_BAY_SERVICE_ROOTS = [
  "bay",
  "global.directory.rpc",
  "global.account-directory.rpc",
  "global.bay-registry.rpc",
  "global.auth-token.rpc",
] as const;

function subjectPatternIntersectsRoot(pattern: string, root: string): boolean {
  const parts = pattern.split(".");
  const rootParts = root.split(".");
  const many = parts.indexOf(">");
  const fixedLength = many === -1 ? parts.length : many;
  for (let i = 0; i < Math.min(fixedLength, rootParts.length); i++) {
    if (parts[i] !== "*" && parts[i] !== rootParts[i]) return false;
  }
  // Protected service subjects always contain at least one segment after the
  // namespace root. A terminal '>' can supply all remaining segments.
  return many !== -1 || parts.length >= rootParts.length + 1;
}

function isInterBayServiceSubject(subject: string): boolean {
  return INTER_BAY_SERVICE_ROOTS.some((root) =>
    subjectPatternIntersectsRoot(subject, root),
  );
}

function isCompleteAuthenticatedCaller(
  caller: AuthenticatedCaller | undefined,
): caller is AuthenticatedCaller {
  return (
    caller != null &&
    typeof caller.cluster_id === "string" &&
    caller.cluster_id.trim().length > 0 &&
    typeof caller.bay_id === "string" &&
    caller.bay_id.trim().length > 0 &&
    typeof caller.bay_credential_id === "string" &&
    caller.bay_credential_id.trim().length > 0
  );
}

export async function isAllowed({
  user,
  subject,
  type,
  forwardedCaller,
}: {
  user?: CoCalcUser | null;
  subject: string;
  type: "sub" | "pub";
  forwardedCaller?: AuthenticatedCaller;
}): Promise<boolean> {
  if (user == null || user?.error) {
    // non-authenticated user -- allow NOTHING
    return false;
  }
  // The server-derived transport-loss event of a broker connection: its one
  // subject, publish only (v3.4.2 §2).
  if (isFederatedBrokerLossPrincipal(user)) {
    return (
      type === "pub" &&
      subject === brokerTransportLostSubject(getConfiguredClusterId())
    );
  }
  // The federated token broker: exactly its own subjects, and only while the
  // signer record still names it (G3b, v3.1).
  if ((user as any).federated_broker_signer_id !== undefined) {
    const settings = (await getServerSettings()) as Record<string, unknown>;
    return isFederatedBrokerAllowed({
      signerId: (user as any).federated_broker_signer_id,
      currentSignerId: signerRecordFromSetting(
        settings[FEDERATED_BROKER_SIGNER_SETTING],
      )?.uniqueId,
      clusterId: getConfiguredClusterId(),
      subject,
      type,
    });
  }
  // A broker publication forwarded by a cluster link: the same exact access,
  // for the stamp the first server set (only the stamp, nothing mixed in).
  if (
    (user as any).hub_id === "cluster-link" &&
    type === "pub" &&
    (forwardedCaller as any)?.federated_broker_transport_lost !== undefined
  ) {
    return (
      isExactLossStamp(forwardedCaller) &&
      subject === brokerTransportLostSubject(getConfiguredClusterId())
    );
  }
  if (
    (user as any).hub_id === "cluster-link" &&
    type === "pub" &&
    (forwardedCaller as any)?.federated_broker_signer_id !== undefined
  ) {
    if (!isExactBrokerStamp(forwardedCaller)) return false;
    const settings = (await getServerSettings()) as Record<string, unknown>;
    return isFederatedBrokerAllowed({
      signerId: (forwardedCaller as any).federated_broker_signer_id,
      currentSignerId: signerRecordFromSetting(
        settings[FEDERATED_BROKER_SIGNER_SETTING],
      )?.uniqueId,
      clusterId: getConfiguredClusterId(),
      subject,
      type,
    });
  }
  if (
    isReservedForFederatedBroker({
      clusterId: getConfiguredClusterId(),
      subject,
      type,
    })
  ) {
    return false;
  }
  // The broker's heartbeats and loss events carry its transport ids: only
  // bay principals may subscribe (v3.4.2 §2a): an active bay credential of
  // this cluster or, in a standalone site, the local hub principal.
  if (
    isBayOnlyBrokerSubscription({
      clusterId: getConfiguredClusterId(),
      subject,
      type,
    })
  ) {
    if (getCoCalcUserType(user) !== "hub" || user.hub_id === "cluster-link") {
      return false;
    }
    const bayCredential =
      "bay_credential_id" in user && !!(user as any).bay_credential_id;
    if (!bayCredential) {
      // Standalone: only the local fabric hub principal (the hub-password
      // user, exactly {hub_id: "hub"}), not any other hub-type user.
      return (
        getConfiguredClusterRole() === "standalone" &&
        Object.keys(user).length === 1 &&
        (user as any).hub_id === "hub"
      );
    }
    try {
      return (
        (user as any).cluster_id === getConfiguredClusterId() &&
        (await isBayCredentialUserActive(user as any))
      );
    } catch (err) {
      logger.error("failed closed while checking bay credential", err);
      return false;
    }
  }
  // Computers connect to their project's host, never to a bay.
  if ((user as any).auth_actor === "computer") return false;
  const userType = getCoCalcUserType(user);
  if (userType === "account") {
    const account_id = getCoCalcUserId(user);
    if (
      !(await accountSecurityStateAllowsAccount({
        account_id,
        issued_at_s: (user as CoCalcUserWithAgent).auth_iat_s,
      }))
    ) {
      return false;
    }
  }
  if (userType == "hub") {
    if (user.hub_id === "cluster-link") {
      if (type === "sub") {
        return subject.startsWith("_INBOX.");
      }
      if (!isInterBayServiceSubject(subject)) {
        return true;
      }
      if (
        !isCompleteAuthenticatedCaller(forwardedCaller) ||
        forwardedCaller.cluster_id !== getConfiguredClusterId()
      ) {
        return false;
      }
      try {
        return await isBayCredentialUserActive({
          hub_id: `bay:${forwardedCaller.bay_id}`,
          cluster_id: forwardedCaller.cluster_id,
          bay_id: forwardedCaller.bay_id,
          bay_credential_id: forwardedCaller.bay_credential_id,
        });
      } catch (err) {
        logger.error(
          "failed closed while checking forwarded bay credential",
          err,
        );
        return false;
      }
    }
    const hasBayCredential =
      "bay_credential_id" in user && !!user.bay_credential_id;
    if (hasBayCredential) {
      try {
        if (!(await isBayCredentialUserActive(user))) return false;
      } catch (err) {
        logger.error("failed closed while checking bay credential", err);
        return false;
      }
    } else if (
      getConfiguredClusterRole() !== "standalone" &&
      isInterBayServiceSubject(subject)
    ) {
      return false;
    }
    // File-server management RPC is intentionally hub-only. Other hub subjects
    // retain the existing full-permission behavior.
    return true;
  }
  const agentUser = user as CoCalcUserWithAgent;
  if (agentUser.auth_external_installation_id) {
    try {
      assertExternalAgentLoginEnabled();
      if (
        !agentUser.account_id ||
        !agentUser.auth_agent_id ||
        !agentUser.auth_token_fingerprint ||
        !allowsExternalAgentSubject(
          agentUser.account_id,
          agentUser.auth_external_installation_id,
          subject,
          type,
        )
      )
        return false;
      const installation = await externalStore().enrollmentStatus(
        agentUser.account_id,
        agentUser.auth_external_installation_id,
        agentUser.auth_token_fingerprint,
      );
      return installation?.agent_id === agentUser.auth_agent_id;
    } catch {
      return false;
    }
  }
  if (agentUser.auth_agent_id) {
    try {
      if (
        !agentUser.auth_agent_run_id ||
        !agentUser.auth_token_fingerprint ||
        !allowsAgentSubject(
          agentUser.auth_agent_id,
          agentUser.auth_agent_run_id,
          subject,
          type,
        )
      )
        return false;
      const run = await agentStore().activeRun(
        agentUser.auth_agent_id,
        agentUser.auth_agent_run_id,
        agentUser.auth_token_fingerprint,
      );
      return await hasProjectCollaboratorAccessAllowRemote({
        account_id: run.account_id,
        project_id: run.project_id,
      });
    } catch {
      return false;
    }
  }
  // Only an identity credential may publish to the identity-sealed service.
  if (
    subject.startsWith("agent-messaging.") ||
    subject.startsWith("agent-external.") ||
    subject.startsWith("_INBOX.agent-external.") ||
    subject.startsWith("_INBOX.agent-identity.")
  )
    return false;
  if (agentUser.auth_actor === "agent") {
    const agentApiSubject = [
      "hub",
      "agent",
      agentUser.account_id,
      agentUser.auth_project_id,
      agentUser.auth_token_fingerprint,
      agentUser.auth_iat_s,
      agentUser.auth_exp_s,
      "api",
    ].join(".");
    if (subject === agentApiSubject) {
      return (
        type === "pub" &&
        !!agentUser.auth_project_id &&
        !!agentUser.auth_token_fingerprint &&
        agentUser.auth_scopes?.includes("project_session") === true &&
        (await hasProjectCollaboratorAccessAllowRemote({
          account_id: getCoCalcUserId(agentUser),
          project_id: agentUser.auth_project_id,
        }))
      );
    }
    if (isAcpSubject(subject)) {
      const parsed = parseAcpSubject(subject);
      const userId = getCoCalcUserId(agentUser);
      if (
        type !== "pub" ||
        parsed == null ||
        (parsed.version === "account-project" &&
          parsed.account_id !== userId) ||
        !agentUser.auth_scopes?.includes("project_session") ||
        agentUser.auth_project_id !== parsed.project_id
      ) {
        return false;
      }
      return await hasProjectCollaboratorAccessAllowRemote({
        account_id: userId,
        project_id: parsed.project_id,
      });
    }
    if (isFileServerManagementSubject(subject)) {
      return false;
    }
    const userId = getCoCalcUserId(agentUser);
    if (type === "pub" && subject.startsWith("_INBOX.")) {
      return true;
    }
    const common = checkCommonPermissions({
      userId,
      userType: "account",
      user: agentUser,
      subject,
      type,
    });
    if (common != null && !subject.startsWith(`hub.account.${userId}.`)) {
      return common;
    }
    if (
      agentUser.auth_scopes?.includes("project_session") &&
      agentUser.auth_project_id
    ) {
      const viewerFileSubject = extractViewerFileSubject(subject);
      if (
        viewerFileSubject &&
        type === "pub" &&
        viewerFileSubject.account_id === userId &&
        viewerFileSubject.project_id === agentUser.auth_project_id
      ) {
        const access = await resolveProjectAccessAllowRemote({
          account_id: userId,
          project_id: viewerFileSubject.project_id,
        });
        return access.role === "viewer" && access.read_policy != null;
      }
      const project_id = extractProjectSubject(subject);
      if (
        project_id &&
        project_id === agentUser.auth_project_id &&
        (await hasProjectCollaboratorAccessAllowRemote({
          account_id: userId,
          project_id,
        }))
      ) {
        return true;
      }
    }
    if (
      agentUser.auth_scopes?.includes("browser_session") &&
      subject.startsWith(`services.account-${userId}.`) &&
      subject.endsWith(".browser-session")
    ) {
      return true;
    }
    return false;
  }
  const apiKeyUser = user as CoCalcUserWithApiKey;
  if (apiKeyUser.auth_method === "api_key") {
    return await isApiKeyAllowed({
      user: apiKeyUser,
      subject,
      type,
    });
  }
  if (isFileServerManagementSubject(subject)) {
    return false;
  }
  const userId = getCoCalcUserId(user);
  const key = `${userType}-${userId}-${subject}-${type}`;
  const cacheable = shouldCacheIsAllowedDecision(subject);
  if (cacheable && isAllowedCache.has(key)) {
    return isAllowedCache.get(key)!;
  }

  const common = checkCommonPermissions({
    userId,
    userType,
    user,
    subject,
    type,
  });
  let allowed;
  if (common != null) {
    allowed = common;
  } else if (type === "sub" && subject.startsWith("_INBOX.")) {
    allowed = false;
  } else if (userType == "project") {
    allowed = isProjectSubjectAllowed({ project_id: userId, subject });
  } else if (userType == "account") {
    allowed = await isAccountAllowed({ account_id: userId, subject, type });
  } else if (userType == "host") {
    allowed = isHostSubjectAllowed({ host_id: userId, subject });
    if (!allowed) {
      allowed = isHostServiceAllowed({ host_id: userId, subject, type });
    }
  } else {
    allowed = false;
  }
  if (cacheable) {
    isAllowedCache.set(key, allowed);
  }
  return allowed;
}

async function isApiKeyAllowed({
  user,
  subject,
  type,
}: {
  user: CoCalcUserWithApiKey;
  subject: string;
  type: "sub" | "pub";
}): Promise<boolean> {
  const account_id = user.account_id;
  if (!account_id || user.auth_method !== "api_key") return false;
  // (the resolver already refuses a host monitoring key on the socket; this
  //  is the second line: it gets no subject at all)
  if (isHostMonitoringApiKeyPrincipal(user)) return false;
  if (type === "pub" && subject.startsWith("_INBOX.")) {
    return true;
  }
  if (isAcpSubject(subject)) {
    const parsed = parseAcpSubject(subject);
    if (
      type !== "pub" ||
      parsed == null ||
      (parsed.version === "account-project" && parsed.account_id !== account_id)
    ) {
      recordConatApiKeyDenial({
        user,
        subject,
        type,
        project_id: parsed?.project_id,
        reason: "ACP subject does not match the authenticated account",
        code: "api_key_acp_identity_denied",
      });
      return false;
    }
  }
  const common = checkCommonPermissions({
    userId: account_id,
    userType: "account",
    user,
    subject,
    type,
  });
  if (common != null && !subject.startsWith(`hub.account.${account_id}.`)) {
    if (!common) {
      recordConatApiKeyDenial({
        user,
        subject,
        type,
        reason: "common subject policy denied API key access",
        code: "api_key_common_subject_denied",
      });
    }
    return common;
  }
  const project_id = extractProjectSubject(subject);
  if (!project_id) {
    recordConatApiKeyDenial({
      user,
      subject,
      type,
      reason: "API key subject is not a project subject",
      code: "api_key_subject_denied",
    });
    return false;
  }
  if (subject.startsWith(`hub.project.${project_id}.`)) {
    recordConatApiKeyDenial({
      user,
      subject,
      type,
      project_id,
      reason: "API keys cannot use hub project RPC subjects",
      code: "api_key_hub_project_subject_denied",
    });
    return false;
  }
  if (isProjectHostFileServerSubject({ subject, project_id })) {
    recordConatApiKeyDenial({
      user,
      subject,
      type,
      project_id,
      reason:
        "API keys cannot use project-host file-server management subjects",
      code: "api_key_file_server_subject_denied",
    });
    return false;
  }
  const requiredCapability = getApiKeyProjectSubjectCapability({
    subject,
    project_id,
  });
  if (
    !hasApiKeyProjectCapability(
      {
        capabilities: user.capabilities ?? [],
        allowed_project_ids: user.allowed_project_ids ?? [],
        scope: user.scope,
      },
      requiredCapability,
      project_id,
    )
  ) {
    recordConatApiKeyDenial({
      user,
      subject,
      type,
      project_id,
      reason: `API key lacks ${requiredCapability} capability for project`,
      code: "api_key_project_capability_denied",
    });
    return false;
  }
  let allowed = await hasProjectCollaboratorAccessAllowRemote({
    account_id,
    project_id,
  });
  if (allowed) {
    try {
      await assertApiKeyProjectMembership(
        {
          account_id,
          key_id: user.key_id,
          scope_revision: user.scope_revision,
        },
        project_id,
      );
    } catch {
      allowed = false;
    }
  }
  if (!allowed) {
    recordConatApiKeyDenial({
      user,
      subject,
      type,
      project_id,
      reason: "account is not a project collaborator",
      code: "api_key_project_collaborator_denied",
    });
  }
  return allowed;
}

function getApiKeyProjectSubjectCapability({
  subject,
  project_id,
}: {
  subject: string;
  project_id: string;
}): ApiKeyCapability {
  return isProjectFsSubject({ subject, project_id })
    ? "file:write"
    : "project:exec";
}

function isProjectHostFileServerSubject({
  subject,
  project_id,
}: {
  subject: string;
  project_id: string;
}): boolean {
  return (
    subject === `file-server.${project_id}` ||
    subject.startsWith(`file-server.${project_id}.`)
  );
}

function isProjectFsSubject({
  subject,
  project_id,
}: {
  subject: string;
  project_id: string;
}): boolean {
  const [service, projectPart] = subject.split(".");
  return (
    (service === "fs" || service === "watch-fs") &&
    projectPart === `project-${project_id}`
  );
}

function recordConatApiKeyDenial({
  user,
  subject,
  type,
  project_id,
  reason,
  code,
}: {
  user: CoCalcUserWithApiKey;
  subject: string;
  type: "sub" | "pub";
  project_id?: string;
  reason: string;
  code: string;
}): void {
  recordApiKeyAuditEventSoon({
    event: "api_key_denied",
    value: {
      account_id: user.account_id,
      api_key_id: user.api_key_id,
      key_id: user.key_id,
      source: "conat-websocket",
      subject,
      conat_operation: type,
      project_id,
      reason,
      code,
    },
  });
}

function isHostServiceAllowed({
  host_id,
  subject,
  type,
}: {
  host_id: string;
  subject: string;
  type: "sub" | "pub";
}): boolean {
  if (subject === "project-hosts.api") {
    return type === "pub";
  }
  if (subject === "project-hosts.status") {
    return type === "pub";
  }
  if (subject === "project-hosts.keys") {
    return type === "sub";
  }
  if (subject === `project-host.${host_id}.api`) {
    return type === "sub";
  }
  if (subject === `project-host.${host_id}.backup.invalidate`) {
    return type === "sub";
  }
  if (subject === `hub.host.${host_id}.api`) {
    return type === "pub";
  }
  return false;
}

async function isAccountAllowed({
  account_id,
  subject,
  type,
}: {
  account_id: string;
  subject: string;
  type: "sub" | "pub";
}): Promise<boolean> {
  if (isAcpSubject(subject)) {
    const parsed = parseAcpSubject(subject);
    if (
      type !== "pub" ||
      parsed == null ||
      (parsed.version === "account-project" && parsed.account_id !== account_id)
    ) {
      return false;
    }
    // Legacy subjects can only reach the non-executing refresh-required
    // listener. New subjects bind the authenticated account explicitly.
    return await hasProjectCollaboratorAccessAllowRemote({
      account_id,
      project_id: parsed.project_id,
    });
  }
  // pub and sub are the same
  if (isAccountSubjectAllowed({ account_id, subject })) {
    return true;
  }

  const v = subject.split(".");
  if (v[0] == "sys") {
    return (await getAdmins()).has(account_id);
  }

  const shareFileSubject = extractShareFileSubject(subject);
  if (shareFileSubject) {
    return type === "pub" && shareFileSubject.account_id === account_id;
  }

  const viewerFileSubject = extractViewerFileSubject(subject);
  if (viewerFileSubject) {
    if (type !== "pub" || viewerFileSubject.account_id !== account_id) {
      return false;
    }
    const access = await resolveProjectAccessAllowRemote({
      account_id,
      project_id: viewerFileSubject.project_id,
    });
    return access.role === "viewer" && access.read_policy != null;
  }

  // account accessing a project
  const project_id = extractProjectSubject(subject);
  if (!project_id) {
    // account accessing a host subject: *.host.{host_id}.>  and also *.host-{host_id}.>
    const host_id = extractHostSubject(subject);
    if (host_id) {
      return await isAccountAllowedForHost({ account_id, host_id });
    }
    return false;
  }
  return await hasProjectCollaboratorAccessAllowRemote({
    account_id,
    project_id,
  });
}

async function isAccountAllowedForHost({
  account_id,
  host_id,
}: {
  account_id: string;
  host_id: string;
}): Promise<boolean> {
  const access = await getHostAccessForAccount({
    host_id,
    account_id,
    admin_view: true,
  });
  return access.exists && hostAccessRoleCan(access.role, "view");
}

export type { CoCalcUser, CoCalcUserType };
export { getCoCalcUserType, getCoCalcUserId, checkCommonPermissions };

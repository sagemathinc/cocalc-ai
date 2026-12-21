/*

pnpm test `pwd`/auth.test.ts

*/

import { getUser, isAllowed } from "./auth";
import { inboxPrefix } from "@cocalc/conat/names";
import { recordApiKeyAuditEventSoon } from "@cocalc/server/api/api-key-audit";
import {
  agentMessagingSubject,
  agentInboxPrefix,
} from "@cocalc/conat/agents/protocol";

const identityAuthenticate = jest.fn();
const identityActiveRun = jest.fn();
const externalAuthenticate = jest.fn();
const externalStatus = jest.fn();
const externalEnabled = jest.fn();
jest.mock("@cocalc/server/agents/external", () => ({
  assertExternalAgentLoginEnabled: () => externalEnabled(),
  externalStore: () => ({
    authenticate: externalAuthenticate,
    enrollmentStatus: externalStatus,
  }),
}));
jest.mock("@cocalc/server/agents/store", () => ({
  agentStore: () => ({
    authenticate: identityAuthenticate,
    activeRun: identityActiveRun,
  }),
}));

// The synthetic loss principal is created only inside conat/core; here a
// test stands in for it.
const lossPrincipals = new WeakSet<object>();
jest.mock("@cocalc/conat/core/server", () => ({
  ...jest.requireActual("@cocalc/conat/core/server"),
  isFederatedBrokerLossPrincipal: (u: unknown) =>
    u != null && typeof u === "object" && lossPrincipals.has(u as object),
}));

const verifyProjectHostTokenMock = jest.fn();
const verifyProjectHostAuthTokenMock = jest.fn();
const ensureAccountSecurityStateReadyMock = jest.fn();
const isAccountBannedCachedMock = jest.fn();
const getAccountRevokedBeforeCachedMock = jest.fn();
const authenticateBayCredentialMock = jest.fn();
const isBayCredentialUserActiveMock = jest.fn();
const getAccountWithApiKeyMock = jest.fn();

jest.mock("@cocalc/server/api/manage", () => ({
  getAccountWithApiKey: (...args: any[]) => getAccountWithApiKeyMock(...args),
}));

jest.mock("@cocalc/backend/data", () => ({
  ...jest.requireActual("@cocalc/backend/data"),
  conatPassword: "hub-secret",
  getProjectHostAuthTokenPublicKey: jest.fn(() => "public-key"),
}));

jest.mock("@cocalc/server/api/api-key-audit", () => ({
  __esModule: true,
  recordApiKeyAuditEventSoon: jest.fn(),
}));

jest.mock("@cocalc/server/project-host/bootstrap-token", () => ({
  __esModule: true,
  verifyProjectHostToken: (...args: any[]) =>
    verifyProjectHostTokenMock(...args),
}));

let serverSettingsMock: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  __esModule: true,
  getServerSettings: async () => serverSettingsMock,
}));

jest.mock("@cocalc/server/inter-bay/bay-credentials", () => ({
  __esModule: true,
  authenticateBayCredential: (...args: any[]) =>
    authenticateBayCredentialMock(...args),
  isBayCredentialUserActive: (...args: any[]) =>
    isBayCredentialUserActiveMock(...args),
}));

jest.mock("@cocalc/conat/auth/project-host-token", () => ({
  __esModule: true,
  verifyProjectHostAuthToken: (...args: any[]) =>
    verifyProjectHostAuthTokenMock(...args),
}));

jest.mock("@cocalc/server/accounts/security-state", () => ({
  __esModule: true,
  ensureAccountSecurityStateReady: (...args: any[]) =>
    ensureAccountSecurityStateReadyMock(...args),
  getAccountRevokedBeforeCached: (...args: any[]) =>
    getAccountRevokedBeforeCachedMock(...args),
  isAccountBannedCached: (...args: any[]) => isAccountBannedCachedMock(...args),
  startAccountSecurityStateSyncLoop: jest.fn(() => () => undefined),
}));

jest.mock("@cocalc/server/conat/project-local-access", () => ({
  __esModule: true,
  hasLocalProjectCollaboratorAccess: jest.fn(),
}));

jest.mock("@cocalc/server/auth/get-account", () => ({
  __esModule: true,
  getAccountIdFromRememberMe: jest.fn(),
}));

jest.mock("@cocalc/server/auth/remember-me", () => ({
  __esModule: true,
  getRememberMeCookieNamesForRequest: jest.fn(() => [
    "remember_me",
    "alpha_cocalc_ai_remember_me",
  ]),
  getRememberMeCookieValuesFromHeader: jest.fn((header?: string) =>
    `${header ?? ""}`
      .split(";")
      .map((part) => part.trim())
      .map((part) => {
        const i = part.indexOf("=");
        return i < 0 ? undefined : [part.slice(0, i), part.slice(i + 1)];
      })
      .filter(
        (part): part is [string, string] =>
          Array.isArray(part) &&
          ["remember_me", "alpha_cocalc_ai_remember_me"].includes(part[0]),
      )
      .map((part) => part[1]),
  ),
  getRememberMeHashFromCookieValue: jest.fn(),
}));

jest.mock("@cocalc/server/api/project-membership-revocation", () => ({
  assertApiKeyProjectMembership: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  __esModule: true,
  hasProjectCollaboratorAccessAllowRemote: jest.fn(),
  resolveProjectAccessAllowRemote: jest.fn(),
}));

jest.mock("@cocalc/server/bay-public-origin", () => ({
  ...jest.requireActual("@cocalc/server/bay-public-origin"),
  getSitePublicOrigin: jest.fn(async () => "https://cocalc.example"),
  getSiteBrowserOrigins: jest.fn(async () => ["https://cocalc.example"]),
  getClusterBayPublicOrigins: jest.fn(async () => ({})),
}));

jest.mock("@cocalc/server/projects/control/secret-token", () => ({
  __esModule: true,
  getProjectSecretToken: jest.fn(),
}));

import {
  hasProjectCollaboratorAccessAllowRemote,
  resolveProjectAccessAllowRemote,
} from "@cocalc/server/conat/project-remote-access";
import { getProjectSecretToken } from "@cocalc/server/projects/control/secret-token";
import {
  API_COOKIE_NAME,
  HUB_PASSWORD_COOKIE_NAME,
  PROJECT_ID_COOKIE_NAME,
  PROJECT_SECRET_COOKIE_NAME,
} from "@cocalc/backend/auth/cookie-names";
import { getAccountIdFromRememberMe } from "@cocalc/server/auth/get-account";
import {
  getRememberMeCookieValuesFromHeader,
  getRememberMeHashFromCookieValue,
} from "@cocalc/server/auth/remember-me";

const mockRecordApiKeyAuditEventSoon = jest.mocked(recordApiKeyAuditEventSoon);

const getHubManagedEgressBlockedMessageMock = jest.fn();

jest.mock("./managed-egress-runtime", () => ({
  getHubManagedEgressBlockedMessage: (...args: any[]) =>
    getHubManagedEgressBlockedMessageMock(...args),
}));

const PUBSUB: ("pub" | "sub")[] = ["pub", "sub"];

const project_id = "00000000-0000-4000-8000-000000000000";
const project_id2 = "00000000-0000-4000-8000-000000000001";
const project_id3 = "00000000-0000-4000-8000-000000000002";
const host_id = "00000000-0000-4000-8000-000000000020";

const account_id = "00000000-0000-4000-8000-000000000010";
const account_id2 = "00000000-0000-4000-8000-000000000011";

test("a host cannot call another host's maintenance Hub API subject", async () => {
  const otherHost = "00000000-0000-4000-8000-000000000021";
  const user = { host_id };
  expect(
    await isAllowed({ user, subject: `hub.host.${host_id}.api`, type: "pub" }),
  ).toBe(true);
  expect(
    await isAllowed({
      user,
      subject: `hub.host.${otherHost}.api`,
      type: "pub",
    }),
  ).toBe(false);
});

beforeEach(() => {
  identityAuthenticate.mockReset();
  identityActiveRun.mockReset();
  verifyProjectHostTokenMock.mockReset().mockResolvedValue(undefined);
  verifyProjectHostAuthTokenMock.mockReset();
  ensureAccountSecurityStateReadyMock.mockReset().mockResolvedValue(undefined);
  isAccountBannedCachedMock.mockReset().mockReturnValue(false);
  getAccountRevokedBeforeCachedMock.mockReset().mockReturnValue(undefined);
  authenticateBayCredentialMock.mockReset();
  isBayCredentialUserActiveMock.mockReset().mockResolvedValue(true);
  getAccountWithApiKeyMock.mockReset();
  (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockReset();
  (resolveProjectAccessAllowRemote as jest.Mock).mockReset();
});

function projectHostBearerToken(nonce?: string) {
  const encode = (value: any) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ typ: "JWT", alg: "EdDSA" })}.${encode({
    aud: `project-host:${host_id}`,
    nonce,
  })}.signature`;
}

it("issues a distinct reply inbox for each API-key socket", async () => {
  getAccountWithApiKeyMock.mockResolvedValue({
    account_id,
    auth_method: "api_key",
    key_id: "key-1",
    scope_revision: 1,
  });
  const socket = {
    handshake: {
      auth: {},
      headers: { cookie: `${API_COOKIE_NAME}=test-key` },
    },
  };
  const first = await getUser(socket);
  const second = await getUser(socket);
  const firstPrefix = (first as { auth_api_key_reply_prefix?: string })
    .auth_api_key_reply_prefix;
  expect(firstPrefix).toMatch(/^_INBOX\.api-key-[0-9a-f-]{36}$/);
  const secondPrefix = (second as { auth_api_key_reply_prefix?: string })
    .auth_api_key_reply_prefix;
  expect(secondPrefix).not.toBe(firstPrefix);
  expect(getAccountWithApiKeyMock).toHaveBeenCalledWith("test-key", {
    recordActivity: true,
  });
  await getUser(socket, undefined, { revalidation: true });
  expect(getAccountWithApiKeyMock).toHaveBeenLastCalledWith("test-key", {
    recordActivity: false,
  });
  expect(
    await isAllowed({
      user: first,
      subject: `${firstPrefix}.reply`,
      type: "sub",
    }),
  ).toBe(true);
  expect(
    await isAllowed({
      user: first,
      subject: `${secondPrefix}.reply`,
      type: "sub",
    }),
  ).toBe(false);
});

describe("external session transport", () => {
  it("authenticates installation without using human or native credentials and rechecks every subject", async () => {
    externalEnabled.mockReset();
    const installation = {
      installation_id: project_id2,
      agent_id: project_id3,
      account_id,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    externalAuthenticate.mockResolvedValue(installation);
    externalStatus.mockResolvedValue(installation);
    const user = await getUser({
      handshake: {
        auth: {
          bearer: `cocalc_external_agent_v1.${account_id}.${project_id2}.${"a".repeat(64)}`,
          agent_id: host_id,
        },
        headers: {},
      },
    });
    expect(user).toMatchObject({
      account_id,
      auth_agent_id: project_id3,
      auth_external_installation_id: project_id2,
      auth_scopes: [],
    });
    expect(user).not.toHaveProperty("auth_agent_run_id");
    expect(user).not.toHaveProperty("auth_session_hash");
    const subject = `agent-external.${account_id}.${project_id2}`;
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(true);
    expect(
      await isAllowed({
        user,
        subject: `_INBOX.${subject}.reply`,
        type: "sub",
      }),
    ).toBe(true);
    for (const denied of [
      `hub.account.${account_id}.api`,
      `agent-messaging.${project_id3}.${project_id2}`,
      `agent-external.${account_id}.${host_id}`,
      "public.test",
      "_INBOX.someone.response",
    ])
      for (const type of ["pub", "sub"] as const)
        expect(await isAllowed({ user, subject: denied, type })).toBe(false);
    externalStatus.mockRejectedValueOnce(new Error("revoked"));
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(false);
    externalEnabled.mockImplementationOnce(() => {
      throw new Error("disabled");
    });
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(false);
    expect(
      await isAllowed({ user: { account_id }, subject, type: "pub" }),
    ).toBe(false);
  });
});

describe("registered agent identity transport", () => {
  const agent_id = project_id2,
    run_id = project_id3;
  const makeRun = () => ({
    agent_id,
    run_id,
    account_id,
    project_id,
    token_hash: "hashed",
    issued_at: new Date(),
    expires_at: new Date(Date.now() + 60000),
  });
  it("derives identity from the verified token, not the handshake claimed id", async () => {
    identityAuthenticate.mockResolvedValue(makeRun());
    const user = await getUser({
      handshake: {
        auth: { bearer: "cocalc_agent_identity_test", agent_id: host_id },
        headers: {},
      },
    });
    expect(user).toMatchObject({
      auth_agent_id: agent_id,
      auth_agent_run_id: run_id,
      auth_scopes: [],
    });
    expect(verifyProjectHostTokenMock).not.toHaveBeenCalled();
  });
  it("checks live credential and membership on every request and never grants project/account APIs", async () => {
    const user = {
      account_id,
      auth_actor: "agent" as const,
      auth_agent_id: agent_id,
      auth_agent_run_id: run_id,
      auth_token_fingerprint: "hashed",
    };
    identityActiveRun.mockResolvedValue(makeRun());
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const subject = agentMessagingSubject(agent_id, run_id);
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(true);
    expect(
      await isAllowed({
        user,
        subject: `${agentInboxPrefix(agent_id, run_id)}.response`,
        type: "sub",
      }),
    ).toBe(true);
    for (const denied of [
      `project.${project_id}.api`,
      `hub.account.${account_id}.api`,
      "public.>",
      `_INBOX.account-${account_id}.>`,
      agentMessagingSubject(agent_id, host_id),
    ]) {
      for (const type of ["pub", "sub"] as const)
        expect(await isAllowed({ user, subject: denied, type })).toBe(false);
    }
    identityActiveRun.mockRejectedValue(new Error("revoked"));
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(false);
    identityActiveRun.mockResolvedValue(makeRun());
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      false,
    );
    expect(await isAllowed({ user, subject, type: "pub" })).toBe(false);
    expect(
      await isAllowed({ user: { account_id }, subject, type: "pub" }),
    ).toBe(false);
  });
});

describe("test isAllowed for non-authenticated", () => {
  it("non-authenticated users can't do anything we try", async () => {
    for (const subject of ["*", "public", "global", ">", "hub", "test"]) {
      for (const type of PUBSUB) {
        expect(await isAllowed({ user: null, type, subject })).toBe(false);
      }
    }
  });
});

describe("test isAllowed for hub", () => {
  it("hub user can do anything we try", async () => {
    for (const subject of ["*", "public", "global", ">", "hub", "test"]) {
      for (const type of PUBSUB) {
        // ">" can match the federated token broker's reserved subjects (G3b).
        expect(
          await isAllowed({ user: { hub_id: "hub" }, type, subject }),
        ).toBe(subject !== ">");
      }
    }
  });

  it("rechecks bay credentials on every authorization decision", async () => {
    const user = {
      hub_id: "bay:bay-1",
      cluster_id: "test-cluster",
      bay_id: "bay-1",
      bay_credential_id: "credential-1",
    };
    expect(await isAllowed({ user, type: "pub", subject: "global.test" })).toBe(
      true,
    );
    isBayCredentialUserActiveMock.mockResolvedValueOnce(false);
    expect(await isAllowed({ user, type: "pub", subject: "global.test" })).toBe(
      false,
    );
    isBayCredentialUserActiveMock.mockRejectedValueOnce(
      new Error("registry unavailable"),
    );
    expect(await isAllowed({ user, type: "sub", subject: "global.test" })).toBe(
      false,
    );
    expect(isBayCredentialUserActiveMock).toHaveBeenCalledTimes(3);
  });

  it("does not accept the generic hub password as multibay fabric identity", async () => {
    const previous = process.env.COCALC_CLUSTER_ROLE;
    process.env.COCALC_CLUSTER_ROLE = "seed";
    try {
      for (const hub_id of ["hub", "system"]) {
        expect(
          await isAllowed({
            user: { hub_id },
            type: "pub",
            subject: "bay.bay-1.rpc.project-control.start",
          }),
        ).toBe(false);
        expect(
          await isAllowed({
            user: { hub_id },
            type: "sub",
            subject: "global.directory.rpc.resolve-project-bay",
          }),
        ).toBe(false);
        for (const subject of [">", "global.>", "*.directory.rpc.>", "bay.>"]) {
          expect(
            await isAllowed({
              user: { hub_id },
              type: "sub",
              subject,
            }),
          ).toBe(false);
        }
      }
      expect(
        await isAllowed({
          user: { hub_id: "hub" },
          type: "sub",
          subject: "global.*",
        }),
      ).toBe(true);
      expect(
        await isAllowed({
          user: { hub_id: "hub" },
          type: "pub",
          subject: "ordinary.hub.subject",
        }),
      ).toBe(true);
    } finally {
      if (previous == null) delete process.env.COCALC_CLUSTER_ROLE;
      else process.env.COCALC_CLUSTER_ROLE = previous;
    }
  });

  it("lets only a bay call the seed's deletion backup configuration", async () => {
    // It returns repository credentials: no account, project, host or plain
    // hub connection may publish to it, only a bay with an active credential.
    const { hostConnectionSubject } =
      await import("@cocalc/conat/inter-bay/api");
    const subject = hostConnectionSubject({
      dest_bay: "bay-0",
      method: "get-seed-backup-config-for-deletion",
    });
    expect(subject).toBe(
      "bay.bay-0.rpc.host-connection.get-seed-backup-config-for-deletion",
    );
    const previous = process.env.COCALC_CLUSTER_ROLE;
    process.env.COCALC_CLUSTER_ROLE = "seed";
    try {
      for (const user of [
        { account_id: "11111111-1111-4111-8111-111111111111" },
        { project_id: "22222222-2222-4222-8222-222222222222" },
        { host_id: "33333333-3333-4333-8333-333333333333" },
        { hub_id: "hub" },
      ]) {
        expect(
          await isAllowed({ user: user as any, type: "pub", subject }),
        ).toBe(false);
      }
      const bay = {
        hub_id: "bay:bay-1",
        cluster_id: "test-cluster",
        bay_id: "bay-1",
        bay_credential_id: "credential-1",
      };
      expect(await isAllowed({ user: bay, type: "pub", subject })).toBe(true);
      isBayCredentialUserActiveMock.mockResolvedValueOnce(false);
      expect(await isAllowed({ user: bay, type: "pub", subject })).toBe(false);
    } finally {
      if (previous == null) delete process.env.COCALC_CLUSTER_ROLE;
      else process.env.COCALC_CLUSTER_ROLE = previous;
    }
  });

  it("only accepts protected cluster forwarding with a live stamped bay", async () => {
    const previousRole = process.env.COCALC_CLUSTER_ROLE;
    const previousCluster = process.env.COCALC_CLUSTER_ID;
    process.env.COCALC_CLUSTER_ROLE = "seed";
    process.env.COCALC_CLUSTER_ID = "test-cluster";
    const user = { hub_id: "cluster-link" };
    const forwardedCaller = {
      cluster_id: "test-cluster",
      bay_id: "bay-1",
      bay_credential_id: "credential-1",
    };
    try {
      expect(
        await isAllowed({
          user,
          type: "pub",
          subject: "global.directory.rpc.resolve-project-bay",
          forwardedCaller,
        }),
      ).toBe(true);
      expect(isBayCredentialUserActiveMock).toHaveBeenLastCalledWith({
        hub_id: "bay:bay-1",
        ...forwardedCaller,
      });
      expect(
        await isAllowed({
          user,
          type: "pub",
          subject: "global.directory.rpc.resolve-project-bay",
        }),
      ).toBe(false);
      expect(
        await isAllowed({
          user,
          type: "pub",
          subject: "global.directory.rpc.resolve-project-bay",
          forwardedCaller: {
            ...forwardedCaller,
            cluster_id: "wrong-cluster",
          },
        }),
      ).toBe(false);
      const incompleteCallers = [
        { cluster_id: "test-cluster" },
        { cluster_id: "test-cluster", bay_id: "bay-1" },
        {
          cluster_id: "test-cluster",
          bay_credential_id: "credential-1",
        },
        { bay_id: "bay-1", bay_credential_id: "credential-1" },
        { ...forwardedCaller, cluster_id: "" },
        { ...forwardedCaller, bay_id: "" },
        { ...forwardedCaller, bay_credential_id: "" },
        { ...forwardedCaller, bay_id: "   " },
      ];
      for (const incomplete of incompleteCallers) {
        expect(
          await isAllowed({
            user,
            type: "pub",
            subject: "global.directory.rpc.resolve-project-bay",
            forwardedCaller: incomplete as any,
          }),
        ).toBe(false);
      }
      expect(isBayCredentialUserActiveMock).toHaveBeenCalledTimes(1);
      expect(await isAllowed({ user, type: "sub", subject: "global.>" })).toBe(
        false,
      );
      expect(
        await isAllowed({ user, type: "sub", subject: "_INBOX.link" }),
      ).toBe(true);
      expect(
        await isAllowed({ user, type: "pub", subject: "ordinary.subject" }),
      ).toBe(true);
    } finally {
      if (previousRole == null) delete process.env.COCALC_CLUSTER_ROLE;
      else process.env.COCALC_CLUSTER_ROLE = previousRole;
      if (previousCluster == null) delete process.env.COCALC_CLUSTER_ID;
      else process.env.COCALC_CLUSTER_ID = previousCluster;
    }
  });
});

describe("hub-password account impersonation", () => {
  it("authenticates as the requested account in development", async () => {
    const socket = {
      handshake: {
        headers: {
          cookie: `hub_password=hub-secret; account_id=${account_id}`,
        },
      },
    };
    expect(await getUser(socket)).toEqual({ account_id });
  });

  it("rejects requested account impersonation in production", async () => {
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const socket = {
        handshake: {
          headers: {
            cookie: `hub_password=hub-secret; account_id=${account_id}`,
          },
        },
      };
      await expect(getUser(socket)).rejects.toThrow(
        "only available in development",
      );
    } finally {
      if (original === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = original;
    }
  });
});

describe("project-host bearer account auth", () => {
  beforeEach(() => {
    verifyProjectHostAuthTokenMock.mockReturnValue({
      act: "account",
      sub: account_id,
      aud: `project-host:${host_id}`,
      iat: 100,
      exp: 1000,
      jti: "00000000-0000-4000-8000-000000000099",
      iss: "cocalc-hub",
      v: "phat-v1",
      auth_actor: "agent",
      project_id,
    });
  });

  it("accepts unrevoked account-scoped project-host bearer tokens", async () => {
    const socket = {
      handshake: {
        auth: {
          bearer: projectHostBearerToken(),
          project_id,
        },
        headers: {},
      },
    };

    await expect(getUser(socket)).resolves.toEqual({
      account_id,
      auth_actor: "agent",
      auth_scopes: ["browser_session", "project_session"],
      auth_project_id: project_id,
      auth_iat_s: 100,
      auth_exp_s: 1000,
      auth_token_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      auth_api_key_reply_prefix: expect.stringMatching(
        /^_INBOX\.api-key-[0-9a-f-]{36}$/,
      ),
    });
    expect(ensureAccountSecurityStateReadyMock).toHaveBeenCalled();
    expect(isAccountBannedCachedMock).toHaveBeenCalledWith(account_id);
    expect(getAccountRevokedBeforeCachedMock).toHaveBeenCalledWith(account_id);
  });

  it("never exchanges a project-host API key child for Hub agent authority", async () => {
    verifyProjectHostAuthTokenMock.mockReturnValue({
      act: "account",
      sub: account_id,
      aud: `project-host:${host_id}`,
      iat: 100,
      exp: 1000,
      api_key: { key_id: "key-id-123" },
    });
    const socket = {
      handshake: {
        auth: { bearer: projectHostBearerToken(), project_id },
        headers: {},
      },
    };
    await expect(getUser(socket)).rejects.toThrow(
      "invalid master host auth token",
    );
  });

  it("does not let a handshake retarget a signed agent token", async () => {
    await expect(
      getUser({
        handshake: {
          auth: {
            bearer: projectHostBearerToken(),
            project_id: project_id2,
          },
          headers: {},
        },
      }),
    ).rejects.toThrow();
    await expect(
      getUser({
        handshake: {
          auth: { bearer: projectHostBearerToken() },
          headers: {},
        },
      }),
    ).resolves.toMatchObject({ auth_project_id: project_id });
  });

  it("keeps one agent identity across signed turn-token refreshes", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000098";
    verifyProjectHostAuthTokenMock
      .mockReturnValueOnce({
        act: "account",
        sub: account_id,
        aud: `project-host:${host_id}`,
        iat: 100,
        exp: 1_000,
        sid: sessionId,
        auth_actor: "agent",
        project_id,
      })
      .mockReturnValueOnce({
        act: "account",
        sub: account_id,
        aud: `project-host:${host_id}`,
        iat: 500,
        exp: 1_400,
        sid: sessionId,
        auth_actor: "agent",
        project_id,
      });
    const makeSocket = (nonce: string) => ({
      handshake: {
        auth: {
          bearer: projectHostBearerToken(nonce),
          project_id,
        },
        headers: {},
      },
    });

    const first = (await getUser(makeSocket("first"))) as any;
    const refreshed = (await getUser(makeSocket("second"))) as any;
    expect(refreshed.auth_token_fingerprint).toBe(first.auth_token_fingerprint);
    // so a refreshed token keeps the same reply inbox
    expect(refreshed.auth_api_key_reply_prefix).toBe(
      first.auth_api_key_reply_prefix,
    );
    expect(refreshed.auth_iat_s).toBe(500);
  });

  it("rejects banned accounts before accepting project-host bearer tokens", async () => {
    isAccountBannedCachedMock.mockReturnValue(true);
    const socket = {
      handshake: {
        auth: {
          bearer: projectHostBearerToken(),
        },
        headers: {},
      },
    };

    await expect(getUser(socket)).rejects.toThrow("account is banned");
  });

  it("rejects revoked account sessions before accepting project-host bearer tokens", async () => {
    getAccountRevokedBeforeCachedMock.mockReturnValue(100_000);
    const socket = {
      handshake: {
        auth: {
          bearer: projectHostBearerToken(),
        },
        headers: {},
      },
    };

    await expect(getUser(socket)).rejects.toThrow("session revoked");
  });

  it("classifies expired project-scoped agent credentials", async () => {
    verifyProjectHostAuthTokenMock.mockImplementation(() => {
      throw new Error("token expired");
    });
    const socket = {
      handshake: {
        auth: {
          bearer: projectHostBearerToken(),
          project_id,
        },
        headers: {},
      },
    };

    await expect(getUser(socket)).rejects.toMatchObject({
      message: expect.stringContaining("agent auth token expired"),
      code: "agent_auth_expired",
    });
  });
});

describe("account security-state websocket authorization", () => {
  it("denies already-connected banned account users", async () => {
    isAccountBannedCachedMock.mockReturnValue(true);

    await expect(
      isAllowed({
        user: { account_id },
        type: "pub",
        subject: `account.${account_id}.status`,
      }),
    ).resolves.toBe(false);
    expect(ensureAccountSecurityStateReadyMock).toHaveBeenCalled();
  });

  it("gives a host monitoring key no subject at all, not even its own inbox or hub API", async () => {
    for (const subject of ["_INBOX.reply", `hub.account.${account_id}.api`]) {
      await expect(
        isAllowed({
          user: {
            account_id,
            auth_method: "api_key" as const,
            api_key_id: 7,
            key_id: "key-mon",
            capabilities: [],
            allowed_project_ids: [],
            scope: {
              version: 1,
              account: ["hosts:read-admin-view"],
              projects: [],
            },
          } as any,
          type: "pub",
          subject,
        }),
      ).resolves.toBe(false);
    }
  });

  it("denies already-connected banned API key users before common subjects", async () => {
    isAccountBannedCachedMock.mockReturnValue(true);

    await expect(
      isAllowed({
        user: {
          account_id,
          auth_method: "api_key" as const,
          api_key_id: 1,
          key_id: "key-1",
        },
        type: "pub",
        subject: "_INBOX.reply",
      }),
    ).resolves.toBe(false);
  });

  it("denies already-connected revoked agent users before common subjects", async () => {
    getAccountRevokedBeforeCachedMock.mockReturnValue(100_000);

    await expect(
      isAllowed({
        user: {
          account_id,
          auth_actor: "agent",
          auth_iat_s: 100,
          auth_scopes: ["browser_session"],
        } as any,
        type: "pub",
        subject: "_INBOX.reply",
      }),
    ).resolves.toBe(false);
  });
});

describe("test isAllowed for common subjects for projects and accounts", () => {
  it("project user can't do random things", async () => {
    for (const subject of ["*", "public", "global", ">", "hub", "test"]) {
      for (const type of PUBSUB) {
        expect(await isAllowed({ user: { project_id }, type, subject })).toBe(
          false,
        );
      }
    }
  });

  it("project can publish to hub.project.project_id. but not subscribe", async () => {
    // `hub.${userType}.${userId}.`
    expect(
      await isAllowed({
        user: { project_id },
        type: "pub",
        subject: `hub.project.${project_id}.x`,
      }),
    ).toBe(true);
    expect(
      await isAllowed({
        user: { project_id },
        type: "sub",
        subject: `hub.project.${project_id}.>`,
      }),
    ).toBe(false);
  });

  it("account can publish to hub.account.account_id. but not subscribe", async () => {
    // `hub.${userType}.${userId}.`
    expect(
      await isAllowed({
        user: { account_id },
        type: "pub",
        subject: `hub.account.${account_id}.x`,
      }),
    ).toBe(true);
    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: `hub.account.${account_id}.>`,
      }),
    ).toBe(false);
  });

  it("account and project can publish to anything starting with _INBOX.", async () => {
    expect(
      await isAllowed({
        user: { account_id },
        type: "pub",
        subject: `_INBOX.x`,
      }),
    ).toBe(true);
    expect(
      await isAllowed({
        user: { project_id },
        type: "pub",
        subject: `_INBOX.x`,
      }),
    ).toBe(true);
  });

  it("account and project are allowed to subscribe to their custom inbox but not other inboxes", async () => {
    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: inboxPrefix({ account_id }),
      }),
    ).toBe(true);

    expect(
      await isAllowed({
        user: { project_id },
        type: "sub",
        subject: inboxPrefix({ project_id }),
      }),
    ).toBe(true);

    expect(
      await isAllowed({
        user: { project_id },
        type: "sub",
        subject: inboxPrefix({ project_id: project_id2 }),
      }),
    ).toBe(false);

    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: inboxPrefix({ account_id: account_id2 }),
      }),
    ).toBe(false);

    // collab or not, account can't listen to inbox for a project:
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      false,
    );
    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: inboxPrefix({ project_id }),
      }),
    ).toBe(false);

    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: inboxPrefix({ project_id }),
      }),
    ).toBe(false);
  });

  it("account and project can also subscribe to public.", async () => {
    expect(
      await isAllowed({
        user: { account_id },
        type: "sub",
        subject: "public.>",
      }),
    ).toBe(true);

    expect(
      await isAllowed({
        user: { project_id },
        type: "sub",
        subject: "public.>",
      }),
    ).toBe(true);
  });

  it("account and project cannot publish to public.", async () => {
    expect(
      await isAllowed({
        user: { account_id },
        type: "pub",
        subject: "public.version",
      }),
    ).toBe(false);

    expect(
      await isAllowed({
        user: { project_id },
        type: "pub",
        subject: "public.version",
      }),
    ).toBe(false);
  });
});

describe("file-server management authorization", () => {
  const subject = `file-server.${project_id}`;

  it("allows hub principals", async () => {
    await expect(
      isAllowed({ user: { hub_id: "hub" }, type: "pub", subject }),
    ).resolves.toBe(true);
  });

  it("denies project and collaborator account principals", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    await expect(
      isAllowed({ user: { project_id }, type: "pub", subject }),
    ).resolves.toBe(false);
    await expect(
      isAllowed({ user: { account_id }, type: "pub", subject }),
    ).resolves.toBe(false);
  });

  it("denies account-agent project sessions without affecting normal fs", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const user = {
      account_id,
      auth_actor: "agent",
      auth_iat_s: 100,
      auth_scopes: ["project_session"],
      auth_project_id: project_id,
    } as any;
    await expect(isAllowed({ user, type: "pub", subject })).resolves.toBe(
      false,
    );
    await expect(
      isAllowed({
        user,
        type: "pub",
        subject: `fs.project-${project_id}`,
      }),
    ).resolves.toBe(true);
  });

  it("allows only the exact fingerprint-bound agent hub API subject", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const fingerprint = "a".repeat(64);
    const user = {
      account_id,
      auth_actor: "agent",
      auth_iat_s: 100,
      auth_exp_s: 1000,
      auth_scopes: ["project_session"],
      auth_project_id: project_id,
      auth_token_fingerprint: fingerprint,
    } as any;
    await expect(
      isAllowed({
        user,
        type: "pub",
        subject: `hub.agent.${account_id}.${project_id}.${fingerprint}.100.1000.api`,
      }),
    ).resolves.toBe(true);
    await expect(
      isAllowed({
        user,
        type: "pub",
        subject: `hub.agent.${account_id}.${project_id}.${"b".repeat(64)}.100.1000.api`,
      }),
    ).resolves.toBe(false);
    await expect(
      isAllowed({
        user,
        type: "sub",
        subject: `hub.agent.${account_id}.${project_id}.${fingerprint}.100.1000.api`,
      }),
    ).resolves.toBe(false);
  });

  it("gives an agent session replies of its own, not its account's", async () => {
    verifyProjectHostAuthTokenMock.mockReturnValue({
      act: "account",
      sub: account_id,
      aud: `project-host:${host_id}`,
      iat: 100,
      exp: 1000,
      jti: "00000000-0000-4000-8000-000000000097",
      auth_actor: "agent",
      project_id,
    });
    const agent = (await getUser({
      handshake: {
        auth: { bearer: projectHostBearerToken("agent-replies") },
        headers: {},
      },
    })) as any;
    const own = agent.auth_api_key_reply_prefix;
    expect(own).toMatch(/^_INBOX\.api-key-[0-9a-f-]{36}$/);
    const accountInbox = `_INBOX.account-${account_id}`;
    for (const subject of [accountInbox, `${accountInbox}.abc.>`, "_INBOX.>"]) {
      await expect(
        isAllowed({ user: agent, type: "sub", subject }),
      ).resolves.toBe(false);
    }
    for (const subject of [own, `${own}.abc.>`]) {
      await expect(
        isAllowed({ user: agent, type: "sub", subject }),
      ).resolves.toBe(true);
    }
    // it can still answer requests, including its account's
    await expect(
      isAllowed({ user: agent, type: "pub", subject: `${accountInbox}.abc.1` }),
    ).resolves.toBe(true);
    // and the account itself still gets its own inbox
    await expect(
      isAllowed({
        user: { account_id },
        type: "sub",
        subject: `${accountInbox}.abc.>`,
      }),
    ).resolves.toBe(true);
  });
});

// `project.${project_id}.` and `*.project-${project_id}.>`
describe("test isAllowed for subjects special to projects", () => {
  it("checks the special project subjects, which allow both pub and sub", async () => {
    for (const type of PUBSUB) {
      expect(
        await isAllowed({
          user: { project_id },
          type,
          subject: `project.${project_id}.`,
        }),
      ).toBe(true);
      expect(
        await isAllowed({
          user: { project_id },
          type,
          subject: `foo.project-${project_id}.bar`,
        }),
      ).toBe(true);
    }
  });
});

describe("test isAllowed for subjects special to accounts (similar to projects)", () => {
  it("checks the special project subjects, which allow both pub and sub", async () => {
    for (const type of PUBSUB) {
      expect(
        await isAllowed({
          user: { account_id },
          type,
          subject: `account.${account_id}.`,
        }),
      ).toBe(true);
      expect(
        await isAllowed({
          user: { account_id },
          type,
          subject: `foo.account-${account_id}.bar`,
        }),
      ).toBe(true);
    }
  });
});

describe("test isAllowed for collaboration -- this is the most nontrivial one", () => {
  it("denies an API key's project subject when delegation was revoked despite current membership", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const { assertApiKeyProjectMembership } = jest.requireMock(
      "@cocalc/server/api/project-membership-revocation",
    );
    assertApiKeyProjectMembership.mockRejectedValueOnce(
      Error("membership loss"),
    );
    const user = {
      account_id,
      auth_method: "api_key",
      key_id: "key-12345",
      scope_revision: 1,
      capabilities: ["project:exec"],
      allowed_project_ids: [project_id],
    };
    expect(
      await isAllowed({
        user,
        subject: `project.${project_id}.foo`,
        type: "pub",
      }),
    ).toBe(false);
    expect(assertApiKeyProjectMembership).toHaveBeenCalledWith(
      { account_id, key_id: "key-12345", scope_revision: 1 },
      project_id,
    );
  });
  it("verifies an account can access a project it collaborates on", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );

    expect(
      await isAllowed({
        user: { account_id },
        subject: `project.${project_id}.foo`,
        type: "pub",
      }),
    ).toBe(true);

    expect(hasProjectCollaboratorAccessAllowRemote).toHaveBeenCalledWith({
      account_id,
      project_id,
    });
  });

  it("does not reuse stale project collaborator authorization decisions", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    expect(
      await isAllowed({
        user: { account_id },
        subject: `project.${project_id}.foo`,
        type: "pub",
      }),
    ).toBe(true);
    expect(
      await isAllowed({
        user: { account_id },
        subject: `project.${project_id}.foo`,
        type: "pub",
      }),
    ).toBe(false);
  });

  it("allows viewer file subjects only for the matching viewer account", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      false,
    );
    (resolveProjectAccessAllowRemote as jest.Mock).mockResolvedValue({
      role: "viewer",
      read_policy: { rules: [{ action: "include", path: "share/**" }] },
    });

    expect(
      await isAllowed({
        user: { account_id },
        subject: `fs-viewer.project-${project_id}.account-${account_id}`,
        type: "pub",
      }),
    ).toBe(true);
    expect(
      await isAllowed({
        user: { account_id },
        subject: `fs-viewer.project-${project_id}.account-${account_id}`,
        type: "sub",
      }),
    ).toBe(false);
    expect(
      await isAllowed({
        user: { account_id },
        subject: `fs-viewer.project-${project_id}.account-${account_id2}`,
        type: "pub",
      }),
    ).toBe(false);
    expect(
      await isAllowed({
        user: { account_id },
        subject: `fs.project-${project_id}`,
        type: "pub",
      }),
    ).toBe(false);
  });

  it("check on another project that not a collab on", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      false,
    );

    expect(
      await isAllowed({
        user: { account_id },
        subject: `project.${project_id2}.foo`,
        type: "pub",
      }),
    ).toBe(false);
  });

  it("verifies an account can access a project hub subject it collaborates on", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );

    expect(
      await isAllowed({
        user: { account_id },
        subject: `hub.project.${project_id3}.foo`,
        type: "pub",
      }),
    ).toBe(true);
  });

  it("authorizes matching account-bound ACP subjects", async () => {
    const acpProjectId = "00000000-0000-4000-8000-000000000003";
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );

    expect(
      await isAllowed({
        user: { account_id },
        subject: `acp.project-${acpProjectId}.account-${account_id}.api`,
        type: "pub",
      }),
    ).toBe(true);
    // The retired automation operation is not an ACP operation any more.
    expect(
      await isAllowed({
        user: { account_id },
        subject: `acp.project-${acpProjectId}.account-${account_id}.automation`,
        type: "pub",
      }),
    ).toBe(false);
  });

  it("refuses the retired automation operation to a project agent while preserving normal ACP", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const user = {
      account_id,
      auth_actor: "agent" as const,
      auth_project_id: project_id,
      auth_scopes: ["project_session"],
    };
    await expect(
      isAllowed({
        user,
        type: "pub",
        subject: `acp.project-${project_id}.account-${account_id}.automation`,
      }),
    ).resolves.toBe(false);
    await expect(
      isAllowed({
        user,
        type: "pub",
        subject: `acp.project-${project_id}.account-${account_id}.api`,
      }),
    ).resolves.toBe(true);
  });

  it("rejects ACP subject account mismatches and subscriptions", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    const subject = `acp.project-${project_id}.account-${account_id2}.api`;

    await expect(
      isAllowed({ user: { account_id }, subject, type: "pub" }),
    ).resolves.toBe(false);
    await expect(
      isAllowed({
        user: { account_id },
        subject: `acp.project-${project_id}.account-${account_id}.api`,
        type: "sub",
      }),
    ).resolves.toBe(false);
  });

  it("allows collaborators to reach the legacy ACP refresh listener", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );

    await expect(
      isAllowed({
        user: { account_id },
        subject: `acp.project-${project_id}.api`,
        type: "pub",
      }),
    ).resolves.toBe(true);
    await expect(
      isAllowed({
        user: { project_id },
        subject: `acp.project-${project_id}.api`,
        type: "pub",
      }),
    ).resolves.toBe(false);
  });

  it("denies ACP to accounts without collaborator access", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      false,
    );

    await expect(
      isAllowed({
        user: { account_id },
        subject: `acp.project-${project_id}.account-${account_id}.api`,
        type: "pub",
      }),
    ).resolves.toBe(false);
  });
});

describe("test isAllowed for account API keys", () => {
  beforeEach(() => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockReset();
    mockRecordApiKeyAuditEventSoon.mockClear();
  });

  const apiKeyUser = {
    account_id,
    auth_method: "api_key" as const,
    api_key_id: 1,
    key_id: "key-1",
    capabilities: ["project:exec" as const],
    allowed_project_ids: [project_id],
  };
  const fileWriteApiKeyUser = {
    ...apiKeyUser,
    capabilities: ["file:write" as const],
  };

  it("denies hub account API subjects because function-level policy is required", async () => {
    expect(
      await isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `hub.account.${account_id}.api`,
      }),
    ).toBe(false);
    expect(mockRecordApiKeyAuditEventSoon).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id,
        api_key_id: 1,
        key_id: "key-1",
        source: "conat-websocket",
        subject: `hub.account.${account_id}.api`,
        conat_operation: "pub",
        project_id: undefined,
        reason: "API key subject is not a project subject",
        code: "api_key_subject_denied",
      },
    });
  });

  it("allows allowed project subjects with project:exec and collaborator access", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `project.${project_id}.api`,
      }),
    ).toBe(true);
  });

  it("binds API-key ACP subjects to the API-key account", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    await expect(
      isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `acp.project-${project_id}.account-${account_id}.api`,
      }),
    ).resolves.toBe(true);
    await expect(
      isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `acp.project-${project_id}.account-${account_id2}.api`,
      }),
    ).resolves.toBe(false);
    expect(mockRecordApiKeyAuditEventSoon).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: expect.objectContaining({
        account_id,
        subject: `acp.project-${project_id}.account-${account_id2}.api`,
        code: "api_key_acp_identity_denied",
      }),
    });
  });

  it("denies hub project API subjects because function-level policy is required", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `hub.project.${project_id}.api`,
      }),
    ).toBe(false);
    expect(mockRecordApiKeyAuditEventSoon).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id,
        api_key_id: 1,
        key_id: "key-1",
        source: "conat-websocket",
        subject: `hub.project.${project_id}.api`,
        conat_operation: "pub",
        project_id,
        reason: "API keys cannot use hub project RPC subjects",
        code: "api_key_hub_project_subject_denied",
      },
    });
  });

  it("denies project fs subjects without file write scope", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `fs.project-${project_id}`,
      }),
    ).toBe(false);
    expect(mockRecordApiKeyAuditEventSoon).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id,
        api_key_id: 1,
        key_id: "key-1",
        source: "conat-websocket",
        subject: `fs.project-${project_id}`,
        conat_operation: "pub",
        project_id,
        reason: "API key lacks file:write capability for project",
        code: "api_key_project_capability_denied",
      },
    });
  });

  it("allows project fs subjects with file write scope and collaborator access", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: fileWriteApiKeyUser,
        type: "pub",
        subject: `fs.project-${project_id}`,
      }),
    ).toBe(true);
  });

  it("denies project-host file-server management subjects for API keys", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: fileWriteApiKeyUser,
        type: "pub",
        subject: `file-server.${project_id}.api`,
      }),
    ).toBe(false);
    expect(mockRecordApiKeyAuditEventSoon).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id,
        api_key_id: 1,
        key_id: "key-1",
        source: "conat-websocket",
        subject: `file-server.${project_id}.api`,
        conat_operation: "pub",
        project_id,
        reason:
          "API keys cannot use project-host file-server management subjects",
        code: "api_key_file_server_subject_denied",
      },
    });
  });

  it("denies project subjects outside the API key project allowlist", async () => {
    (hasProjectCollaboratorAccessAllowRemote as jest.Mock).mockResolvedValue(
      true,
    );
    expect(
      await isAllowed({
        user: apiKeyUser,
        type: "pub",
        subject: `project.${project_id2}.api`,
      }),
    ).toBe(false);
  });
});

describe("tests system accounts", () => {
  it("verifies a system user is not authenticated when there is no system account specified", async () => {
    const socket = { handshake: { headers: { cookie: "Foo=bar;" } } };
    expect(async () => {
      await getUser(socket);
    }).rejects.toThrow("must set one of the following cookies");
  });

  it("verifies system user works", async () => {
    const socket = { handshake: { headers: { cookie: "System=pw;" } } };
    expect(
      await getUser(socket, {
        System: {
          password: "pw",
          user: { hub_id: "system" },
        },
      }),
    ).toEqual({ hub_id: "system" });
  });

  it("verifies system user works only with correct password", async () => {
    const socket = { handshake: { headers: { cookie: "System=bad;" } } };
    expect(async () => {
      await getUser(socket, {
        System: {
          password: "pw",
          user: { hub_id: "system" },
        },
      });
    }).rejects.toThrow("invalid");
  });
});

describe("project-scoped handshake auth", () => {
  beforeEach(() => {
    (getProjectSecretToken as jest.Mock).mockReset();
  });

  it("authenticates using project_secret and project_id from socket auth payload", async () => {
    (getProjectSecretToken as jest.Mock).mockResolvedValue("secret-token");
    const socket = {
      handshake: {
        auth: {
          project_secret: "secret-token",
          project_id,
        },
        headers: {},
      },
    };
    await expect(getUser(socket)).resolves.toEqual({ project_id });
  });

  it("rejects invalid socket auth project_secret", async () => {
    (getProjectSecretToken as jest.Mock).mockResolvedValue("correct-secret");
    const socket = {
      handshake: {
        auth: {
          project_secret: "bad-secret",
          project_id,
        },
        headers: {},
      },
    };
    await expect(getUser(socket)).rejects.toThrow(
      "invalid secret token for project",
    );
  });
});

describe("managed egress blocking for browser-facing hub sockets", () => {
  beforeEach(() => {
    (getAccountIdFromRememberMe as jest.Mock).mockReset();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReset();
    getHubManagedEgressBlockedMessageMock.mockReset();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReturnValue("hash");
    (getAccountIdFromRememberMe as jest.Mock).mockResolvedValue(account_id);
    getHubManagedEgressBlockedMessageMock.mockReturnValue(
      "interactive blocked",
    );
  });

  it("rejects blocked browser-session sockets before they connect", async () => {
    const socket = {
      handshake: {
        auth: {
          browser_id: "browser123",
        },
        headers: {
          cookie: "remember_me=token",
        },
      },
    };

    await expect(getUser(socket)).rejects.toMatchObject({
      message: "interactive blocked",
      code: 429,
      authFailure: false,
    });
  });
});

describe("remember_me socket auth", () => {
  beforeEach(() => {
    (getAccountIdFromRememberMe as jest.Mock).mockReset();
    (getRememberMeCookieValuesFromHeader as jest.Mock).mockClear();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReset();
    getHubManagedEgressBlockedMessageMock.mockReset();
  });

  it("accepts a later duplicate remember_me cookie when an earlier duplicate is stale", async () => {
    (getRememberMeHashFromCookieValue as jest.Mock).mockImplementation(
      (value: string) => `${value}-hash`,
    );
    (getAccountIdFromRememberMe as jest.Mock).mockImplementation(
      async (hash: string) => (hash === "valid-token-hash" ? account_id : null),
    );
    const socket = {
      handshake: {
        auth: {},
        headers: {
          cookie: "remember_me=stale-token; other=x; remember_me=valid-token",
        },
      },
    };

    await expect(getUser(socket)).resolves.toEqual({
      account_id,
      auth_session_hash: "valid-token-hash",
    });
    expect(getAccountIdFromRememberMe).toHaveBeenCalledWith("stale-token-hash");
    expect(getAccountIdFromRememberMe).toHaveBeenCalledWith("valid-token-hash");
  });

  it("ignores malformed duplicate remember_me cookies when another duplicate is valid", async () => {
    (getRememberMeHashFromCookieValue as jest.Mock).mockImplementation(
      (value: string) => {
        if (value === "bad-token") {
          throw new Error("badly formatted remember_me cookie");
        }
        return `${value}-hash`;
      },
    );
    (getAccountIdFromRememberMe as jest.Mock).mockResolvedValue(account_id);
    const socket = {
      handshake: {
        auth: {},
        headers: {
          cookie: "remember_me=bad-token; remember_me=valid-token",
        },
      },
    };

    await expect(getUser(socket)).resolves.toEqual({
      account_id,
      auth_session_hash: "valid-token-hash",
    });
    expect(getAccountIdFromRememberMe).toHaveBeenCalledTimes(1);
  });
});

describe("cookie origin policy on hub sockets", () => {
  const savedMode = process.env.COCALC_CONAT_ORIGIN_POLICY;
  beforeEach(() => {
    process.env.COCALC_CONAT_ORIGIN_POLICY = "enforce";
    (getAccountIdFromRememberMe as jest.Mock).mockReset();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReset();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReturnValue("hash");
    (getAccountIdFromRememberMe as jest.Mock).mockResolvedValue(account_id);
    getHubManagedEgressBlockedMessageMock.mockReset();
    getAccountWithApiKeyMock.mockReset();
  });
  afterAll(() => {
    if (savedMode == null) delete process.env.COCALC_CONAT_ORIGIN_POLICY;
    else process.env.COCALC_CONAT_ORIGIN_POLICY = savedMode;
  });

  const socket = (headers: Record<string, string>) => ({
    handshake: { auth: {}, headers: { host: "cocalc.example", ...headers } },
  });

  it("refuses a remember_me socket opened by another site before any lookup", async () => {
    await expect(
      getUser(
        socket({ cookie: "remember_me=token", origin: "https://evil.example" }),
      ),
    ).rejects.toThrow("cross-site connection refused");
    expect(getAccountIdFromRememberMe).not.toHaveBeenCalled();
  });

  it("accepts a remember_me socket from the site", async () => {
    await expect(
      getUser(
        socket({
          cookie: "remember_me=token",
          origin: "https://cocalc.example",
        }),
      ),
    ).resolves.toMatchObject({ account_id });
  });

  it("keeps remember_me clients without an Origin (CLI, mobile) working", async () => {
    await expect(
      getUser(socket({ cookie: "remember_me=token" })),
    ).resolves.toMatchObject({ account_id });
  });

  it("does not let the request Host approve a foreign origin", async () => {
    await expect(
      getUser({
        handshake: {
          auth: {},
          headers: {
            cookie: "remember_me=token",
            origin: "https://evil.example",
            host: "evil.example",
            "x-forwarded-host": "evil.example",
          },
        },
      }),
    ).rejects.toThrow("cross-site connection refused");
  });

  it("refuses a project-secret cookie from another site before any lookup", async () => {
    (getProjectSecretToken as jest.Mock).mockReset();
    await expect(
      getUser(
        socket({
          cookie: `${PROJECT_ID_COOKIE_NAME}=00000000-0000-4000-8000-000000000099; ${PROJECT_SECRET_COOKIE_NAME}=s`,
          origin: "https://evil.example",
        }),
      ),
    ).rejects.toThrow("cross-site connection refused");
    expect(getProjectSecretToken).not.toHaveBeenCalled();
  });

  it("does not check internal cookies (hub password) or explicit bearer credentials", async () => {
    await expect(
      getUser(
        socket({
          cookie: `${HUB_PASSWORD_COOKIE_NAME}=hub-secret`,
          origin: "https://evil.example",
        }),
      ),
    ).resolves.toMatchObject({ hub_id: "hub" });
  });

  it("refuses an API-key cookie from another site, keeps non-browser clients working", async () => {
    await expect(
      getUser(
        socket({
          cookie: `${API_COOKIE_NAME}=test-key`,
          origin: "https://evil.example",
        }),
      ),
    ).rejects.toThrow("cross-site connection refused");
    expect(getAccountWithApiKeyMock).not.toHaveBeenCalled();
    getAccountWithApiKeyMock.mockResolvedValue({ account_id });
    await expect(
      getUser(socket({ cookie: `${API_COOKIE_NAME}=test-key` })),
    ).resolves.toMatchObject({ account_id });
  });
});

describe("connected browser sessions count as used", () => {
  const { connectedSessionCount } = jest.requireActual(
    "@cocalc/server/auth/session-expiry",
  );
  const { EventEmitter } = jest.requireActual("events");

  function browserSocket() {
    const socket = new EventEmitter() as any;
    socket.connected = true;
    socket.handshake = {
      auth: { browser_id: "browser123" },
      headers: { cookie: "remember_me=token" },
    };
    return socket;
  }

  beforeEach(() => {
    (getAccountIdFromRememberMe as jest.Mock).mockReset();
    (getRememberMeHashFromCookieValue as jest.Mock).mockReset();
    getHubManagedEgressBlockedMessageMock.mockReset();
  });

  it("tracks an admitted socket until it disconnects", async () => {
    (getRememberMeHashFromCookieValue as jest.Mock).mockReturnValue("hash-a");
    (getAccountIdFromRememberMe as jest.Mock).mockResolvedValue(account_id);
    const socket = browserSocket();
    await getUser(socket);
    expect(connectedSessionCount("hash-a")).toBe(1);
    // Revalidating the same socket does not count it twice.
    await getUser(socket, undefined, { revalidation: true });
    expect(connectedSessionCount("hash-a")).toBe(1);
    socket.connected = false;
    socket.emit("disconnect");
    expect(connectedSessionCount("hash-a")).toBe(0);
  });

  it("never tracks a socket that closed while it was authenticating", async () => {
    (getRememberMeHashFromCookieValue as jest.Mock).mockReturnValue("hash-b");
    const socket = browserSocket();
    (getAccountIdFromRememberMe as jest.Mock).mockImplementation(async () => {
      // The transport closes during the check; its disconnect has fired.
      socket.connected = false;
      socket.emit("disconnect");
      return account_id;
    });
    await getUser(socket);
    expect(connectedSessionCount("hash-b")).toBe(0);
  });

  it("never tracks a socket rejected after its cookie is checked", async () => {
    (getRememberMeHashFromCookieValue as jest.Mock).mockReturnValue("hash-c");
    (getAccountIdFromRememberMe as jest.Mock).mockResolvedValue(account_id);
    getHubManagedEgressBlockedMessageMock.mockReturnValue(
      "interactive blocked",
    );
    const socket = browserSocket();
    await expect(getUser(socket)).rejects.toMatchObject({
      message: "interactive blocked",
    });
    expect(connectedSessionCount("hash-c")).toBe(0);
    expect(socket.listenerCount("disconnect")).toBe(0);
  });
});

describe("federated connector inter-bay subjects", () => {
  // The project snapshot, the broker's recheck and gate replication are
  // reachable only by bay principals with an active credential.
  const subjects = [
    "bay.bay-1.rpc.federated-connector.v1",
    "bay.bay-1.rpc.federated-gate-replica.v1",
  ];

  it("allows a bay principal with an active credential (positive control)", async () => {
    const user = {
      hub_id: "bay:bay-1",
      cluster_id: "test-cluster",
      bay_id: "bay-1",
      bay_credential_id: "credential-1",
    };
    for (const subject of subjects) {
      for (const type of PUBSUB) {
        expect(await isAllowed({ user, subject, type })).toBe(true);
      }
    }
  });

  it("refuses accounts, projects, hosts and hubs without a bay credential", async () => {
    const previous = process.env.COCALC_CLUSTER_ROLE;
    process.env.COCALC_CLUSTER_ROLE = "seed";
    try {
      for (const subject of subjects) {
        for (const type of PUBSUB) {
          for (const user of [
            { account_id },
            { project_id },
            { host_id },
            { hub_id: "hub" },
          ]) {
            expect(await isAllowed({ user, subject, type })).toBe(false);
          }
        }
      }
    } finally {
      if (previous == null) delete process.env.COCALC_CLUSTER_ROLE;
      else process.env.COCALC_CLUSTER_ROLE = previous;
    }
  });
});

describe("federated token broker principal", () => {
  const ID = "109876543210987654321";
  const SIGNER = `fake-broker@example-project-1.iam.gserviceaccount.com ${ID}`;
  const broker = { hub_id: "federated-broker", federated_broker_signer_id: ID };

  beforeEach(() => {
    serverSettingsMock = { federated_broker_signer: SIGNER };
    process.env.COCALC_CLUSTER_ID = "cluster-1";
  });

  it("is allowed exactly its subjects", async () => {
    for (const [type, subject] of [
      ["pub", "_INBOX.abc"],
      ["pub", "bay.bay-a.rpc.federated-broker.v1"],
      ["pub", "broker.cluster-1.heartbeat.v1"],
      ["sub", "broker.cluster-1.rpc.mint.v1"],
      ["sub", `_INBOX.broker-${ID}.xyz`],
    ] as const) {
      expect(await isAllowed({ user: broker as any, subject, type })).toBe(
        true,
      );
    }
    for (const [type, subject] of [
      ["pub", "bay.bay-a.rpc.federated-connector.v1"],
      ["pub", "bay.bay-a.rpc.project-control.start"],
      ["pub", "hub.account.x.api"],
      ["pub", "global.directory.rpc.resolve-project-bay"],
      ["sub", "_INBOX.>"],
      ["sub", "_INBOX.someone-else.x"],
      ["sub", "hub.>"],
      ["sub", "bay.>"],
    ] as const) {
      expect(await isAllowed({ user: broker as any, subject, type })).toBe(
        false,
      );
    }
  });

  it("is the only principal on its reserved subjects", async () => {
    const hub = { hub_id: "hub" };
    for (const [type, subject] of [
      ["pub", "bay.bay-a.rpc.federated-broker.v1"],
      ["pub", "bay.*.rpc.federated-broker.v1"],
      ["pub", "broker.cluster-1.heartbeat.v1"],
      ["sub", "broker.cluster-1.rpc.mint.v1"],
      ["sub", "broker.*.rpc.mint.v1"],
      ["sub", "broker.cluster-1.>"],
      ["sub", "broker.>"],
      ["sub", ">"],
    ] as const) {
      expect(await isAllowed({ user: hub as any, subject, type })).toBe(false);
    }
    // Positive controls: bays send mint requests and hear heartbeats.
    for (const [type, subject] of [
      ["pub", "broker.cluster-1.rpc.mint.v1"],
      ["sub", "broker.cluster-1.heartbeat.v1"],
    ] as const) {
      expect(await isAllowed({ user: hub as any, subject, type })).toBe(true);
    }
  });

  it("keeps its exact access through a cluster link, and only for its stamp", async () => {
    const link = { hub_id: "cluster-link" };
    const stamp = {
      federated_broker_signer_id: ID,
      federated_broker_connection_id: "AAAAAAAAAAAAAAAAAAAAAA",
    };
    const ok = (subject: string, forwardedCaller: any) =>
      isAllowed({ user: link as any, subject, type: "pub", forwardedCaller });
    expect(await ok("bay.bay-a.rpc.federated-broker.v1", stamp)).toBe(true);
    expect(await ok("broker.cluster-1.heartbeat.v1", stamp)).toBe(true);
    expect(await ok("bay.bay-a.rpc.federated-connector.v1", stamp)).toBe(false);
    for (const forwarded of [
      { ...stamp, bay_id: "bay-a" },
      { ...stamp, socket_return: "x" },
      { ...stamp, federated_broker_signer_id: "109876543210987654322" },
      { federated_broker_signer_id: ID }, // the old one-key stamp
      { ...stamp, federated_broker_connection_id: "short" },
      { ...stamp, federated_broker_transport_lost: "AAAAAAAAAAAAAAAAAAAAAA" },
      {
        cluster_id: "cluster-1",
        bay_id: "bay-a",
        bay_credential_id: "credential-1",
      },
      undefined,
    ]) {
      expect(await ok("bay.bay-a.rpc.federated-broker.v1", forwarded)).toBe(
        false,
      );
      expect(await ok("broker.cluster-1.heartbeat.v1", forwarded)).toBe(false);
    }
  });

  it("the transport-loss event: only the server's synthetic principal, only its subject, publish only", async () => {
    const LOSS = "broker.cluster-1.transport-lost.v1";
    const principal = {};
    lossPrincipals.add(principal);
    expect(
      await isAllowed({ user: principal as any, subject: LOSS, type: "pub" }),
    ).toBe(true);
    for (const [type, subject] of [
      ["sub", LOSS],
      ["pub", "broker.cluster-1.heartbeat.v1"],
      ["pub", "broker.cluster-2.transport-lost.v1"],
      ["pub", "hub.x"],
    ] as const) {
      expect(await isAllowed({ user: principal as any, subject, type })).toBe(
        false,
      );
    }
    // Everyone else is refused publishing there: hubs, bays, accounts and
    // the broker itself; an empty object isn't the principal.
    for (const user of [
      {},
      { hub_id: "hub" },
      {
        hub_id: "bay:bay-a",
        cluster_id: "cluster-1",
        bay_id: "bay-a",
        bay_credential_id: "credential-1",
      },
      { account_id: "00000000-0000-4000-8000-000000000001" },
      broker,
    ]) {
      expect(
        await isAllowed({ user: user as any, subject: LOSS, type: "pub" }),
      ).toBe(false);
    }
    // Forwarded through a cluster link: only the exact loss stamp.
    const link = { hub_id: "cluster-link" };
    const fwd = (forwardedCaller: any, subject = LOSS) =>
      isAllowed({ user: link as any, subject, type: "pub", forwardedCaller });
    const lost = { federated_broker_transport_lost: "AAAAAAAAAAAAAAAAAAAAAA" };
    expect(await fwd(lost)).toBe(true);
    expect(await fwd(lost, "broker.cluster-1.heartbeat.v1")).toBe(false);
    for (const bad of [
      { ...lost, bay_id: "b" },
      { federated_broker_transport_lost: "x" },
      {
        cluster_id: "cluster-1",
        bay_id: "bay-a",
        bay_credential_id: "credential-1",
      },
      undefined,
    ]) {
      expect(await fwd(bad)).toBe(false);
    }
  });

  it("only bay principals may subscribe to the heartbeats and loss events", async () => {
    const previous = process.env.COCALC_CLUSTER_ROLE;
    const bay = {
      hub_id: "bay:bay-a",
      cluster_id: "cluster-1",
      bay_id: "bay-a",
      bay_credential_id: "credential-1",
    };
    try {
      for (const subject of [
        "broker.cluster-1.heartbeat.v1",
        "broker.cluster-1.transport-lost.v1",
        "broker.*.transport-lost.v1",
      ]) {
        process.env.COCALC_CLUSTER_ROLE = "seed";
        isBayCredentialUserActiveMock.mockResolvedValue(true);
        expect(
          await isAllowed({ user: bay as any, subject, type: "sub" }),
        ).toBe(true);
        isBayCredentialUserActiveMock.mockResolvedValue(false);
        expect(
          await isAllowed({ user: bay as any, subject, type: "sub" }),
        ).toBe(false);
        isBayCredentialUserActiveMock.mockResolvedValue(true);
        expect(
          await isAllowed({
            user: { ...bay, cluster_id: "cluster-2" } as any,
            subject,
            type: "sub",
          }),
        ).toBe(false);
        // An ordinary hub without a bay credential, in a multi-bay cluster.
        expect(
          await isAllowed({
            user: { hub_id: "hub" } as any,
            subject,
            type: "sub",
          }),
        ).toBe(false);
        for (const user of [
          { account_id: "00000000-0000-4000-8000-000000000001" },
          { project_id: "00000000-0000-4000-8000-000000000002" },
          { hub_id: "cluster-link" },
          broker,
        ]) {
          expect(
            await isAllowed({ user: user as any, subject, type: "sub" }),
          ).toBe(false);
        }
        // A standalone site: only its local fabric hub principal, exactly.
        process.env.COCALC_CLUSTER_ROLE = "standalone";
        expect(
          await isAllowed({
            user: { hub_id: "hub" } as any,
            subject,
            type: "sub",
          }),
        ).toBe(true);
        for (const user of [
          { hub_id: "service" },
          { hub_id: "hub", extra: 1 },
          { hub_id: "receiver" },
        ]) {
          expect(
            await isAllowed({ user: user as any, subject, type: "sub" }),
          ).toBe(false);
        }
      }
    } finally {
      if (previous == null) delete process.env.COCALC_CLUSTER_ROLE;
      else process.env.COCALC_CLUSTER_ROLE = previous;
      isBayCredentialUserActiveMock.mockReset();
    }
  });

  it("gets nothing once the signer record names someone else, or no one", async () => {
    serverSettingsMock = {
      federated_broker_signer: SIGNER.replace(ID, "109876543210987654322"),
    };
    expect(
      await isAllowed({
        user: broker as any,
        subject: "_INBOX.abc",
        type: "pub",
      }),
    ).toBe(false);
    serverSettingsMock = {};
    expect(
      await isAllowed({
        user: broker as any,
        subject: "broker.cluster-1.rpc.mint.v1",
        type: "sub",
      }),
    ).toBe(false);
  });
});

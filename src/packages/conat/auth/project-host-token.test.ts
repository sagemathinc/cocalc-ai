/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { generateKeyPairSync, sign } from "node:crypto";
import {
  issueProjectHostPageToken,
  PAGE_TOKEN_TTL_SECONDS,
  COMPUTER_TOKEN_MAX_TTL_SECONDS,
  COMPUTER_TOKEN_TTL_SECONDS,
  issueProjectHostComputerToken,
  issueProjectHostAuthToken,
  issueProjectHostApiKeyAuthToken,
  issueProjectHostApiKeyHttpToken,
  verifyProjectHostApiKeyHttpToken,
  verifyProjectHostAuthToken,
} from "./project-host-token";
import { isProjectHostApiKeySubjectAllowed } from "./project-host-api-key-policy";

const hostId = "00000000-0000-4000-8000-000000000001";
const accountId = "00000000-0000-4000-8000-000000000002";
const sessionId = "00000000-0000-4000-8000-000000000003";
const projectId = "00000000-0000-4000-8000-000000000004";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privateKeyPem = privateKey
  .export({
    type: "pkcs8",
    format: "pem",
  })
  .toString();
const publicKeyPem = publicKey
  .export({
    type: "spki",
    format: "pem",
  })
  .toString();

describe("scoped HTTP token transport boundary", () => {
  const project_id = "00000000-0000-4000-8000-000000000004";
  const options = {
    host_id: hostId,
    account_id: accountId,
    project_id,
    key_id: "key-id-123",
    scope_revision: 2,
    placement_revision: 7,
    capabilities: ["project:exec"] as const,
    private_key: privateKeyPem,
    now_ms: 1_000_000,
  };
  const issue = (extra = {}) =>
    issueProjectHostApiKeyHttpToken({
      ...options,
      capabilities: [...options.capabilities],
      port: 8080,
      ...extra,
    });
  const verify = (token: string, extra = {}) =>
    verifyProjectHostApiKeyHttpToken({
      token,
      host_id: hostId,
      project_id,
      port: 8080,
      public_key: publicKeyPem,
      now_ms: 1_000_000,
      ...extra,
    });
  it("binds an exact HTTP target and cannot authenticate as a Conat token", () => {
    const issued = issue();
    expect(verify(issued.token)).toMatchObject({
      aud: `project-host-http:${hostId}`,
      http_proxy_port: 8080,
      exp: 1025,
      api_key: { project_id, scope_revision: 2, placement_revision: 7 },
    });
    expect(() =>
      verifyProjectHostAuthToken({
        token: issued.token,
        host_id: hostId,
        public_key: publicKeyPem,
        now_ms: 1_000_000,
      }),
    ).toThrow("invalid token version");
    expect(() => verify(issued.token, { port: 8081 })).toThrow(
      "target mismatch",
    );
    expect(() => verify(issued.token, { project_id: accountId })).toThrow(
      "target mismatch",
    );
    expect(() => verify(issued.token, { host_id: accountId })).toThrow(
      "audience",
    );
    expect(() => verify(issued.token, { now_ms: issued.expires_at })).toThrow(
      "expired",
    );
  });
  it("rejects ordinary and scoped Conat credentials at the HTTP verifier", () => {
    const scoped = issueProjectHostApiKeyAuthToken({
      ...options,
      capabilities: [...options.capabilities],
    });
    const ordinary = issueProjectHostAuthToken({ ...options });
    for (const { token } of [scoped, ordinary])
      expect(() => verify(token)).toThrow("invalid token version");
  });
  it.each([0, -1, 65536, 1.5, NaN])(
    "rejects invalid target port %s",
    (port) => {
      expect(() => issue({ port })).toThrow("invalid HTTP proxy port");
    },
  );
  it("requires executable-runtime authority and obeys parent expiration", () => {
    expect(() =>
      issue({
        capabilities: ["file:read"],
        viewer_policy_hash: "a".repeat(64),
      }),
    ).toThrow("requires project:exec");
    const issued = issue({ parent_exp_s: 1003 });
    expect(issued.expires_at).toBe(1003000);
    expect(() => verify(issued.token, { now_ms: 1003000 })).toThrow("expired");
  });
  it("rejects target tampering", () => {
    const parts = issue().token.split(".");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    claims.http_proxy_port = 8081;
    parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    expect(() => verify(parts.join("."), { port: 8081 })).toThrow("signature");
  });
});

describe("project-host agent session tokens", () => {
  it.each(["account", "agent"] as const)(
    "signs credential provenance %s and rejects tampering",
    (auth_actor) => {
      const issued = issueProjectHostAuthToken({
        host_id: hostId,
        account_id: accountId,
        private_key: privateKeyPem,
        auth_actor,
        ...(auth_actor === "agent" ? { project_id: projectId } : {}),
      });
      const verify = (token: string) =>
        verifyProjectHostAuthToken({
          token,
          host_id: hostId,
          public_key: publicKeyPem,
        });
      expect(verify(issued.token).auth_actor).toBe(auth_actor);
      expect(verify(issued.token).project_id).toBe(
        auth_actor === "agent" ? projectId : undefined,
      );
      const parts = issued.token.split(".");
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      claims.auth_actor = auth_actor === "agent" ? "account" : "agent";
      parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
      expect(() => verify(parts.join("."))).toThrow("invalid token signature");
    },
  );
  it("requires a signed project for agent credentials", () => {
    expect(() =>
      issueProjectHostAuthToken({
        host_id: hostId,
        account_id: accountId,
        private_key: privateKeyPem,
        auth_actor: "agent",
      }),
    ).toThrow("agent token requires project_id");
  });
  it("signs and verifies the stable session id", () => {
    const issued = issueProjectHostAuthToken({
      host_id: hostId,
      account_id: accountId,
      private_key: privateKeyPem,
      session_id: sessionId,
      now_ms: 1_000_000,
    });
    const claims = verifyProjectHostAuthToken({
      token: issued.token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms: 1_000_000,
    });
    expect(claims.sid).toBe(sessionId);
  });

  it("rejects malformed session ids before signing", () => {
    expect(() =>
      issueProjectHostAuthToken({
        host_id: hostId,
        account_id: accountId,
        private_key: privateKeyPem,
        session_id: "not-a-session",
      }),
    ).toThrow("invalid session_id");
  });

  it("signs a restricted browser-session expiration with a new token version", () => {
    const nowMs = 1_000_000;
    const browserSessionExp = Math.floor(nowMs / 1000) + 3600;
    const issued = issueProjectHostAuthToken({
      host_id: hostId,
      account_id: accountId,
      private_key: privateKeyPem,
      browser_session_exp_s: browserSessionExp,
      now_ms: nowMs,
    });

    expect(
      verifyProjectHostAuthToken({
        token: issued.token,
        host_id: hostId,
        public_key: publicKeyPem,
        now_ms: nowMs,
      }),
    ).toMatchObject({
      v: "phat-v2",
      browser_session_exp_s: browserSessionExp,
    });
  });

  it("rejects invalid restricted browser-session expirations", () => {
    expect(() =>
      issueProjectHostAuthToken({
        host_id: hostId,
        account_id: accountId,
        private_key: privateKeyPem,
        browser_session_exp_s: 1000,
        now_ms: 1_000_000,
      }),
    ).toThrow("invalid browser session expiration");
  });
});

describe("project-host API key child tokens", () => {
  const projectId = "00000000-0000-4000-8000-000000000004";
  const nowMs = 1_000_000;
  const input = {
    host_id: hostId,
    account_id: accountId,
    project_id: projectId,
    key_id: "key-id-123",
    scope_revision: 3,
    placement_revision: 7,
    capabilities: ["file:read" as const],
    viewer_policy_hash: "a".repeat(64),
    private_key: privateKeyPem,
    now_ms: nowMs,
  };

  it("mints only reviewed runtime service subjects", () => {
    const issued = issueProjectHostApiKeyAuthToken({
      ...input,
      capabilities: ["project:exec"],
      viewer_policy_hash: undefined,
    });
    const binding = verifyProjectHostAuthToken({
      token: issued.token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms: nowMs,
    }).api_key!;
    expect(binding.subjects).not.toContain(`project.${projectId}.`);
    for (const subject of [
      `project.${projectId}.run`,
      `project.${projectId}.api.-`,
      `project.${projectId}.project-info.-`,
      `terminal.project-${projectId}.session`,
      `persist.project-${projectId}.id`,
      `persist.project-${projectId}.server.shard.client`,
      `project.${projectId}.pubsub-cursors.document`,
    ]) {
      expect(
        isProjectHostApiKeySubjectAllowed({ binding, subject, type: "pub" }),
      ).toBe(true);
    }
    for (const subject of [
      `project.${projectId}.future-control.-`,
      `project.${projectId}.api-management.-`,
      `hub.project.${projectId}.api`,
      `persist.project-${projectId}-foreign.id`,
      `persist.account-${accountId}.id`,
    ]) {
      expect(
        isProjectHostApiKeySubjectAllowed({ binding, subject, type: "pub" }),
      ).toBe(false);
    }
  });

  it("binds parent, placement, viewer policy, service audience and reply prefix", () => {
    const issued = issueProjectHostApiKeyAuthToken(input);
    const claims = verifyProjectHostAuthToken({
      token: issued.token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms: nowMs,
    });
    expect(claims).toMatchObject({
      v: "phat-v3",
      sub: accountId,
      exp: 1025,
      api_key: {
        account_id: accountId,
        key_id: "key-id-123",
        scope_revision: 3,
        project_id: projectId,
        placement_revision: 7,
        capabilities: ["file:read"],
        viewer_policy_hash: "a".repeat(64),
        subjects: [
          `fs-api-key.project-${projectId}.account-${accountId}.key-key-id-123.rev-3.hash-${"a".repeat(64)}`,
        ],
        reply_prefix: `_INBOX.api-key-${claims.jti}`,
      },
    });
    expect(() =>
      verifyProjectHostAuthToken({
        token: issued.token,
        host_id: "00000000-0000-4000-8000-000000000005",
        public_key: publicKeyPem,
        now_ms: nowMs,
      }),
    ).toThrow("invalid token audience");
    expect(() =>
      verifyProjectHostAuthToken({
        token: issued.token,
        host_id: hostId,
        public_key: publicKeyPem,
        now_ms: issued.expires_at,
      }),
    ).toThrow("token expired");
  });

  it("never outlives the parent and rejects invalid viewer bindings", () => {
    const issued = issueProjectHostApiKeyAuthToken({
      ...input,
      parent_exp_s: 1004,
    });
    expect(issued.claims.exp).toBe(1004);
    expect(() =>
      issueProjectHostApiKeyAuthToken({
        ...input,
        parent_exp_s: 1000,
      }),
    ).toThrow("parent has expired");
    expect(() =>
      issueProjectHostApiKeyAuthToken({
        ...input,
        viewer_policy_hash: undefined,
      }),
    ).toThrow("viewer policy binding");
    expect(() =>
      issueProjectHostApiKeyAuthToken({
        ...input,
        placement_revision: -1,
      }),
    ).toThrow("project-host binding");
    expect(
      issueProjectHostApiKeyAuthToken({
        ...input,
        placement_revision: 0,
      }).claims.api_key.placement_revision,
    ).toBe(0);
  });

  it("rejects a modified child audience even with a valid parent identity", () => {
    const issued = issueProjectHostApiKeyAuthToken(input);
    const parts = issued.token.split(".");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    claims.api_key.subjects.push(`fs.project-${projectId}`);
    parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    expect(() =>
      verifyProjectHostAuthToken({
        token: parts.join("."),
        host_id: hostId,
        public_key: publicKeyPem,
        now_ms: nowMs,
      }),
    ).toThrow("invalid token signature");
  });
});

describe("project-host computer tokens", () => {
  const computerId = "00000000-0000-4000-8000-000000000005";
  const issue = (extra: object = {}) =>
    issueProjectHostComputerToken({
      host_id: hostId,
      computer_id: computerId,
      account_id: accountId,
      project_id: projectId,
      private_key: privateKeyPem,
      now_ms: 1_000_000,
      ...extra,
    });
  const verify = (token: string, now_ms = 1_000_000) =>
    verifyProjectHostAuthToken({
      token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms,
    });
  /** Re-sign changed claims with the real key: only the checks can refuse. */
  const resign = (token: string, change: (claims: any) => void) => {
    const parts = token.split(".");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    change(claims);
    parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    parts[2] = sign(
      null,
      Buffer.from(`${parts[0]}.${parts[1]}`),
      privateKey,
    ).toString("base64url");
    return parts.join(".");
  };

  it("binds the computer, its account and its one project", () => {
    const { token, expires_at } = issue();
    expect(verify(token)).toMatchObject({
      act: "computer",
      sub: computerId,
      v: "phat-computer-v1",
      computer: { account_id: accountId, project_id: projectId },
    });
    expect(expires_at).toBe((1000 + COMPUTER_TOKEN_TTL_SECONDS) * 1000);
  });

  it("ends exactly at its expiry, with no clock tolerance", () => {
    const { token, expires_at } = issue();
    expect(() => verify(token, expires_at - 1000)).not.toThrow();
    expect(() => verify(token, expires_at)).toThrow("expired");
  });

  it("refuses a lifetime beyond the maximum, or a bad identity", () => {
    expect(() =>
      issue({ ttl_seconds: COMPUTER_TOKEN_MAX_TTL_SECONDS + 1 }),
    ).toThrow();
    expect(() => issue({ project_id: "nope" })).toThrow();
    expect(() =>
      verify(resign(issue().token, (c) => (c.exp = c.iat + 3600))),
    ).toThrow("expired");
  });

  it("is its own kind: no other actor or version carries a computer binding", () => {
    const { token } = issue();
    for (const change of [
      (c) => (c.act = "account"),
      (c) => (c.v = "phat-v1"),
      (c) => (c.auth_actor = "agent"),
      (c) => (c.computer.extra = 1),
      (c) => delete c.computer,
      (c) => (c.computer.project_id = "nope"),
    ]) {
      expect(() => verify(resign(token, change))).toThrow();
    }
    // An account token may not smuggle in a computer binding.
    const account = issueProjectHostAuthToken({
      host_id: hostId,
      account_id: accountId,
      private_key: privateKeyPem,
      now_ms: 1_000_000,
    }).token;
    expect(() =>
      verify(
        resign(account, (c) => {
          c.computer = { account_id: accountId, project_id: projectId };
        }),
      ),
    ).toThrow("computer");
  });

  it("is only for its host", () => {
    expect(() =>
      verifyProjectHostAuthToken({
        token: issue().token,
        host_id: "00000000-0000-4000-8000-000000000009",
        public_key: publicKeyPem,
        now_ms: 1_000_000,
      }),
    ).toThrow("audience");
  });
});

describe("agent (CLI) bearer lifetime", () => {
  // what an in-project agent's CLI bearer is issued with: the hub requests
  // no ttl_seconds for it, so it gets the default
  const issueAgent = (now_ms: number) =>
    issueProjectHostAuthToken({
      host_id: hostId,
      account_id: accountId,
      project_id: projectId,
      session_id: sessionId,
      auth_actor: "agent",
      private_key: privateKeyPem,
      now_ms,
    });
  const verifyAt = (token: string, now_ms: number) =>
    verifyProjectHostAuthToken({
      token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms,
    });

  it("is signed for exactly 10 minutes", () => {
    const issued = issueAgent(1_000_000_000);
    expect(issued.claims.exp - issued.claims.iat).toBe(600);
    expect(issued.expires_at).toBe(issued.claims.exp * 1000);
  });

  it("is accepted for clock skew until just under 31 seconds after exp", () => {
    const issued = issueAgent(1_000_000_000);
    const exp = issued.claims.exp * 1000;
    expect(verifyAt(issued.token, exp + 30_999)).toMatchObject({
      sub: accountId,
    });
    expect(() => verifyAt(issued.token, exp + 31_000)).toThrow("expired");
  });

  it("from a mid-second issue, is refused before 10 minutes 31 seconds pass", () => {
    const issuedAt = 1_000_000_999; // iat floors to 1_000_000 s
    const issued = issueAgent(issuedAt);
    expect(() =>
      verifyAt(issued.token, issuedAt + (10 * 60 + 31) * 1000),
    ).toThrow("expired");
    expect(
      verifyAt(issued.token, issued.claims.exp * 1000 + 30_999),
    ).toBeTruthy();
  });
});

describe("project-host page tokens (Sagebrush)", () => {
  const issue = (extra: object = {}) =>
    issueProjectHostPageToken({
      host_id: hostId,
      account_id: accountId,
      project_id: projectId,
      sid: sessionId,
      placement_revision: 3,
      write: false,
      private_key: privateKeyPem,
      now_ms: 1_000_000,
      ...extra,
    });
  const verify = (token: string, now_ms = 1_000_000) =>
    verifyProjectHostAuthToken({
      token,
      host_id: hostId,
      public_key: publicKeyPem,
      now_ms,
    });
  const resign = (token: string, change: (claims: any) => void) => {
    const parts = token.split(".");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    change(claims);
    parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    parts[2] = sign(
      null,
      Buffer.from(`${parts[0]}.${parts[1]}`),
      privateKey,
    ).toString("base64url");
    return parts.join(".");
  };

  it("binds the account, its session, one project, its placement and caps", () => {
    const { token, expires_at } = issue({ write: true });
    expect(verify(token)).toMatchObject({
      act: "page",
      v: "phat-page-v1",
      sub: accountId,
      sid: sessionId,
      page: {
        project_id: projectId,
        placement_revision: 3,
        caps: { write: true },
      },
    });
    expect(expires_at).toBe((1000 + PAGE_TOKEN_TTL_SECONDS) * 1000);
    expect(PAGE_TOKEN_TTL_SECONDS).toBe(15 * 60);
  });

  it("ends exactly at its expiry, and lives at most 15 minutes", () => {
    const { token, expires_at } = issue();
    expect(() => verify(token, expires_at - 1000)).not.toThrow();
    expect(() => verify(token, expires_at)).toThrow("expired");
    expect(() => issue({ ttl_seconds: PAGE_TOKEN_TTL_SECONDS + 1 })).toThrow();
    expect(() =>
      verify(resign(issue().token, (c) => (c.exp = c.iat + 3600))),
    ).toThrow("expired");
  });

  it("refuses a bad identity, placement or caps at issue", () => {
    for (const extra of [
      { account_id: "nope" },
      { project_id: "nope" },
      { sid: "nope" },
      { placement_revision: -1 },
      { placement_revision: 1.5 },
      { write: "yes" },
    ]) {
      expect(() => issue(extra)).toThrow();
    }
  });

  it("is its own kind: exactly its fields, and no other token carries a page binding", () => {
    const { token } = issue();
    for (const change of [
      (c) => (c.act = "account"),
      (c) => (c.v = "phat-v1"),
      (c) => (c.auth_actor = "agent"),
      (c) => (c.project_id = projectId),
      (c) => delete c.sid,
      (c) => (c.sid = "nope"),
      (c) => (c.page.extra = 1),
      (c) => delete c.page.caps,
      (c) => (c.page.caps.write = "yes"),
      (c) => (c.page.caps.exec = true),
      (c) => (c.page.project_id = "nope"),
      (c) => (c.page.placement_revision = "3"),
      (c) => (c.api_key = {}),
      (c) => delete c.page,
    ]) {
      expect(() => verify(resign(token, change))).toThrow();
    }
    const account = issueProjectHostAuthToken({
      host_id: hostId,
      account_id: accountId,
      private_key: privateKeyPem,
      now_ms: 1_000_000,
    }).token;
    expect(() =>
      verify(
        resign(account, (c) => {
          c.page = {
            project_id: projectId,
            placement_revision: 3,
            caps: { write: true },
          };
        }),
      ),
    ).toThrow("page");
  });

  it("is only for its host", () => {
    expect(() =>
      verifyProjectHostAuthToken({
        token: issue().token,
        host_id: "00000000-0000-4000-8000-000000000009",
        public_key: publicKeyPem,
        now_ms: 1_000_000,
      }),
    ).toThrow("audience");
  });
});

export {};

let queryMock: jest.Mock;
let isValidAccountMock: jest.Mock;
let verifyPasswordMock: jest.Mock;
let ensureAccountSecurityStateReadyMock: jest.Mock;
let isAccountBannedCachedMock: jest.Mock;
let getClusterAccountByIdMock: jest.Mock;
let getClusterAccountApiKeyByKeyIdMock: jest.Mock;
let touchClusterAccountApiKeyDirectoryEntryMock: jest.Mock;
let upsertClusterAccountApiKeyDirectoryEntryMock: jest.Mock;
let deleteClusterAccountApiKeyDirectoryEntryMock: jest.Mock;
let centralLogMock: jest.Mock;
let resolveProjectReferenceMock: jest.Mock;
let getApiKeyAuthorizationStateMock: jest.Mock;

jest.mock("./issuance-sequence", () => ({
  withApiKeyIssuance: async (_pool, _account, mutate) =>
    mutate({ query: (...args) => queryMock(...args) }, "9007199254740993"),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("./key-authorization-state", () => ({
  getApiKeyAuthorizationState: (...args: any[]) =>
    getApiKeyAuthorizationStateMock(...args),
}));

// Schema columns come from the schema synchronization, not request paths;
// the read-only check itself is covered in schema-columns.test.ts.
jest.mock("./schema-columns", () => ({
  assertSchemaColumns: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: (...args: any[]) => queryMock(...args),
    connect: async () => ({
      query: (...args: any[]) => queryMock(...args),
      release: () => {},
    }),
  })),
}));

jest.mock("@cocalc/server/accounts/is-valid-account", () => ({
  __esModule: true,
  default: (...args: any[]) => isValidAccountMock(...args),
}));

jest.mock("@cocalc/backend/auth/password-hash", () => ({
  tokenHash: jest.fn(() => "hash"),
  verifyToken: (...args: any[]) => verifyPasswordMock(...args),
}));

jest.mock("@cocalc/server/accounts/security-state", () => ({
  ensureAccountSecurityStateReady: (...args: any[]) =>
    ensureAccountSecurityStateReadyMock(...args),
  isAccountBannedCached: (...args: any[]) => isAccountBannedCachedMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  __esModule: true,
  getClusterAccountById: (...args: any[]) => getClusterAccountByIdMock(...args),
  getClusterAccountApiKeyByKeyId: (...args: any[]) =>
    getClusterAccountApiKeyByKeyIdMock(...args),
  touchClusterAccountApiKeyDirectoryEntry: (...args: any[]) =>
    touchClusterAccountApiKeyDirectoryEntryMock(...args),
  upsertClusterAccountApiKeyDirectoryEntry: (...args: any[]) =>
    upsertClusterAccountApiKeyDirectoryEntryMock(...args),
  deleteClusterAccountApiKeyDirectoryEntry: (...args: any[]) =>
    deleteClusterAccountApiKeyDirectoryEntryMock(...args),
}));

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
  getLogger: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: (...args: any[]) => centralLogMock(...args),
}));

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  resolveProjectReferenceForMemberAllowRemote: (...args: any[]) =>
    resolveProjectReferenceMock(...args),
}));

describe("manageApiKeys local bay access", () => {
  const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
  const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

  async function flushAuditEvents(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  function nonSchemaQueries() {
    return queryMock.mock.calls.filter(([sql]) => {
      const text = `${sql}`;
      return (
        !text.includes("ALTER TABLE accounts ADD COLUMN") &&
        !text.includes("ALTER TABLE api_keys ADD COLUMN") &&
        !text.includes("ALTER TABLE api_keys ALTER COLUMN") &&
        !text.includes("UPDATE api_keys SET scope_revision=1") &&
        !text.includes(
          "CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_id_unique_idx",
        ) &&
        !text.includes("api_keys_capabilities_gin_idx") &&
        !text.includes("api_keys_allowed_project_ids_gin_idx")
      );
    });
  }

  beforeEach(() => {
    jest.resetModules();
    queryMock = jest.fn(async () => ({ rows: [] }));
    isValidAccountMock = jest.fn(async () => true);
    verifyPasswordMock = jest.fn(() => true);
    ensureAccountSecurityStateReadyMock = jest.fn(async () => undefined);
    isAccountBannedCachedMock = jest.fn(() => false);
    getClusterAccountByIdMock = jest.fn(async () => ({
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-0",
    }));
    getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => null);
    getApiKeyAuthorizationStateMock = jest.fn(async () => null);
    touchClusterAccountApiKeyDirectoryEntryMock = jest.fn(
      async () => undefined,
    );
    upsertClusterAccountApiKeyDirectoryEntryMock = jest.fn(
      async () => undefined,
    );
    deleteClusterAccountApiKeyDirectoryEntryMock = jest.fn(
      async () => undefined,
    );
    centralLogMock = jest.fn(async () => undefined);
    resolveProjectReferenceMock = jest.fn(async () => ({
      users: { [ACCOUNT_ID]: { group: "collaborator" } },
    }));
  });

  it("allows account-wide api key management", async () => {
    const { default: manageApiKeys } = await import("./manage");
    await expect(
      manageApiKeys({
        account_id: ACCOUNT_ID,
        action: "get",
      }),
    ).resolves.toEqual([]);
    expect(nonSchemaQueries()).toHaveLength(1);
  });

  it("creates v2 api keys with random portable key ids", async () => {
    const inserted = {
      id: 17,
      key_id: "random-key-id",
      account_id: ACCOUNT_ID,
      expire: null,
      created: new Date("2026-04-22T00:00:00Z"),
      name: "test key",
      capabilities: ["account:read"],
      allowed_project_ids: [],
      last_active: null,
    };
    queryMock = jest.fn(async (sql) => {
      const text = `${sql}`;
      if (text.includes("SELECT COUNT(*) AS count")) {
        return { rows: [{ count: 0 }] };
      }
      if (text.includes("INSERT INTO api_keys")) {
        return { rows: [inserted] };
      }
      return { rows: [], rowCount: 1 };
    });
    const { default: manageApiKeys } = await import("./manage");
    const result = await manageApiKeys({
      account_id: ACCOUNT_ID,
      action: "create",
      name: "test key",
      capabilities: ["account:read"],
      allowed_project_ids: [],
    });
    const key = result?.[0];
    expect(key?.key_id).toBe("random-key-id");
    expect(key?.secret).toMatch(/^sk-cc-v2\.random-key-id\.[A-Za-z0-9_-]+$/);
    expect(key?.trunc).toMatch(/^sk-cc\.\.\.[A-Za-z0-9_-]{8}$/);
    // Creating a key never runs DDL or a schema backfill on the hot tables.
    expect(
      queryMock.mock.calls.filter(([sql]) =>
        /ALTER TABLE|CREATE (UNIQUE )?INDEX|WHERE scope_revision IS NULL/i.test(
          `${sql}`,
        ),
      ),
    ).toEqual([]);
    expect(
      queryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("scope,scope_revision,issuance_sequence) VALUES"),
      ),
    ).toBe(true);
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_created",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: 17,
        key_id: "random-key-id",
        source: "account-api-key-management",
      },
    });
    const update = nonSchemaQueries().find(([sql]) =>
      `${sql}`.includes("UPDATE api_keys SET trunc=$1,hash=$2"),
    );
    expect(update).toBeTruthy();
    const insert = queryMock.mock.calls.find(([sql]) =>
      `${sql}`.includes("INSERT INTO api_keys"),
    );
    expect(insert?.[1][7]).toBe("9007199254740993");
  });

  it("requires full collaborator membership for a versioned viewer grant", async () => {
    resolveProjectReferenceMock.mockResolvedValueOnce({
      users: { [ACCOUNT_ID]: { group: "viewer" } },
    });
    const { default: manageApiKeys } = await import("./manage");
    await expect(
      manageApiKeys({
        account_id: ACCOUNT_ID,
        action: "create",
        name: "viewer key",
        scope: {
          version: 1,
          account: [],
          projects: [
            {
              project_id: PROJECT_ID,
              capabilities: ["file:read"],
              viewer_read_roots: ["."],
            },
          ],
        },
      }),
    ).rejects.toThrow("full collaborator access required");
    expect(resolveProjectReferenceMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
    });
    expect(
      queryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("INSERT INTO api_keys"),
      ),
    ).toBe(false);
  });

  it("audits deleted api keys without exposing the secret", async () => {
    queryMock = jest.fn(async (sql) => {
      const text = `${sql}`;
      if (text.includes("SELECT id,key_id,account_id")) {
        return {
          rows: [
            {
              id: 17,
              key_id: "random-key-id",
              account_id: ACCOUNT_ID,
              capabilities: ["account:read"],
              allowed_project_ids: [],
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const { default: manageApiKeys } = await import("./manage");
    await manageApiKeys({
      account_id: ACCOUNT_ID,
      action: "delete",
      id: 17,
    });
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_deleted",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: 17,
        key_id: "random-key-id",
        source: "account-api-key-management",
      },
    });
  });

  it.each([
    { expire: new Date("2027-09-25T00:00:00Z") },
    { scope: { version: 1, account: ["account:read"], projects: [] } },
  ])(
    "does not let manual editing renew a managed turn key: %j",
    async (edit) => {
      queryMock = jest.fn(async (sql) => {
        const text = `${sql}`;
        if (text.includes("SELECT id,key_id,account_id")) {
          return {
            rows: [
              {
                id: 17,
                key_id: "managed-key",
                account_id: ACCOUNT_ID,
                name: "CoCalc connector turn",
                expire: new Date("2026-09-25T00:00:00Z"),
                capabilities: [],
                allowed_project_ids: [],
              },
            ],
          };
        }
        return { rows: [] };
      });
      const { default: manageApiKeys } = await import("./manage");
      await expect(
        manageApiKeys({
          account_id: ACCOUNT_ID,
          action: "edit",
          id: 17,
          ...edit,
        }),
      ).rejects.toThrow("managed by a connector");
      expect(
        queryMock.mock.calls.find(([sql]) =>
          `${sql}`.includes("UPDATE api_keys SET expire="),
        )?.[0],
      ).toContain("NOT EXISTS");
      expect(
        upsertClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "scope",
      { scope: { version: 1, account: ["account:read"], projects: [] } },
      true,
    ],
    ["legacy scope", { capabilities: ["account:read"] }, true],
    ["name", { name: "renamed" }, false],
    ["expiry", { expire: new Date("2027-01-01") }, false],
  ])(
    "allocates fresh delegation only for explicit %s edits",
    async (_name, edit, regrant) => {
      queryMock = jest.fn(async (sql) => {
        if (`${sql}`.includes("SELECT id,key_id,account_id")) {
          return {
            rows: [
              {
                id: 17,
                key_id: "manual-key",
                account_id: ACCOUNT_ID,
                name: "old",
                capabilities: ["account:read"],
                allowed_project_ids: [],
              },
            ],
          };
        }
        if (`${sql}`.includes("UPDATE api_keys SET expire=")) {
          return { rows: [{ scope_revision: 2 }] };
        }
        if (`${sql}`.includes("SELECT hash FROM api_keys")) {
          return { rows: [{ hash: "hash" }] };
        }
        return { rows: [] };
      });
      const { default: manageApiKeys } = await import("./manage");
      await manageApiKeys({
        account_id: ACCOUNT_ID,
        action: "edit",
        id: 17,
        ...edit,
      });
      const update = queryMock.mock.calls.find(([sql]) =>
        `${sql}`.includes("UPDATE api_keys SET expire="),
      );
      expect(update?.[0]).toContain(
        "issuance_sequence=COALESCE($9::BIGINT,issuance_sequence)",
      );
      expect(update?.[1][8]).toBe(regrant ? "9007199254740993" : null);
      expect(upsertClusterAccountApiKeyDirectoryEntryMock).toHaveBeenCalledWith(
        expect.objectContaining({ scope_revision: 2 }),
      );
    },
  );

  it("rejects api key creation without explicit capabilities", async () => {
    const { default: manageApiKeys } = await import("./manage");
    await expect(
      manageApiKeys({
        account_id: ACCOUNT_ID,
        action: "create",
        name: "test key",
      }),
    ).rejects.toThrow("API keys must have at least one explicit capability");
  });

  it("looks up v2 api keys by key_id without decoding a local id", async () => {
    const secret = "sk-cocalc-v2.key-id-123.secret-part";
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 9,
              key_id: "key-id-123",
              account_id: ACCOUNT_ID,
              hash: "hash",
              expire: null,
              capabilities: ["account:read"],
              allowed_project_ids: [],
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toEqual({
      account_id: ACCOUNT_ID,
      api_key_id: 9,
      key_id: "key-id-123",
      auth_method: "api_key",
      capabilities: ["account:read"],
      allowed_project_ids: [],
      scope: { version: 1, account: ["account:read"], projects: [] },
      scope_revision: 1,
    });
    expect(touchClusterAccountApiKeyDirectoryEntryMock).toHaveBeenCalledWith({
      key_id: "key-id-123",
    });
    expect(upsertClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_used",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: 9,
        key_id: "key-id-123",
        source: "api-key-auth-local",
      },
    });
    expect(nonSchemaQueries()[0]).toEqual([
      "SELECT id,key_id,account_id,hash,expire,capabilities,allowed_project_ids,scope,scope_revision FROM api_keys WHERE key_id=$1",
      ["key-id-123"],
    ]);
  });

  it("does not cache the authoritative key lookup during revalidation", async () => {
    const { default: getPool } = await import("@cocalc/database/pool");
    const { getAccountWithApiKey } = await import("./manage");
    await getAccountWithApiKey("sk-cc-v2.random-key-id.secret", {
      recordActivity: false,
    });
    expect(getPool).not.toHaveBeenCalledWith("medium");
    expect(
      queryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("FROM api_keys WHERE key_id=$1"),
      ),
    ).toBe(true);
  });

  it("revalidates a local key without updating activity or writing a use audit", async () => {
    queryMock = jest.fn(async (sql) =>
      `${sql}`.includes("WHERE key_id=$1")
        ? {
            rows: [
              {
                id: 9,
                key_id: "key-id-123",
                account_id: ACCOUNT_ID,
                hash: "hash",
                scope_revision: 1,
                capabilities: ["account:read"],
                allowed_project_ids: [],
              },
            ],
          }
        : { rows: [] },
    );
    const { getAccountWithApiKey } = await import("./manage");
    await expect(
      getAccountWithApiKey("sk-cocalc-v2.key-id-123.secret-part", {
        recordActivity: false,
      }),
    ).resolves.toMatchObject({ account_id: ACCOUNT_ID, key_id: "key-id-123" });
    expect(
      queryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("UPDATE api_keys SET last_active="),
      ),
    ).toBe(false);
    expect(touchClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    await flushAuditEvents();
    expect(centralLogMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "api_key_used" }),
    );
  });

  it("keeps mixed per-project grants separate when authenticating a versioned key", async () => {
    const b = "22222222-2222-4222-8222-222222222222";
    const c = "33333333-3333-4333-8333-333333333333";
    const scope = {
      version: 1,
      account: ["project:list"],
      projects: [
        { project_id: b, capabilities: ["project:exec"] },
        {
          project_id: c,
          capabilities: ["file:read"],
          viewer_read_roots: ["docs"],
        },
      ],
    };
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 12,
              key_id: "mixed-key",
              account_id: ACCOUNT_ID,
              hash: "hash",
              expire: null,
              capabilities: [],
              allowed_project_ids: [],
              scope,
              scope_revision: 4,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    const principal = await getAccountWithApiKey(
      "sk-cocalc-v2.mixed-key.secret-part",
    );
    expect(principal?.scope).toEqual(scope);
    expect(principal?.scope_revision).toBe(4);
    expect(principal?.capabilities).toEqual([]);
    expect(principal?.allowed_project_ids).toEqual([]);
    expect(getClusterAccountApiKeyByKeyIdMock).not.toHaveBeenCalled();
  });

  it("denies an invalid local scope revision without directory fallback", async () => {
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 12,
              key_id: "bad-revision",
              account_id: ACCOUNT_ID,
              hash: "hash",
              expire: null,
              capabilities: [],
              allowed_project_ids: [],
              scope: { version: 1, account: ["project:list"], projects: [] },
              scope_revision: 0,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(
      getAccountWithApiKey("sk-cocalc-v2.bad-revision.secret-part"),
    ).resolves.toBeUndefined();
    expect(getClusterAccountApiKeyByKeyIdMock).not.toHaveBeenCalled();
  });

  describe("host monitoring keys", () => {
    const MONITORING_SCOPE = {
      version: 1,
      account: ["hosts:read-admin-view"],
      projects: [],
    };

    function localMonitoringKey() {
      queryMock = jest.fn(async (sql) => {
        if (`${sql}`.includes("WHERE key_id=$1")) {
          return {
            rows: [
              {
                id: 7,
                key_id: "key-mon",
                account_id: ACCOUNT_ID,
                hash: "hash",
                expire: new Date(Date.now() + 86_400_000),
                capabilities: [],
                allowed_project_ids: [],
                scope: MONITORING_SCOPE,
                scope_revision: 1,
              },
            ],
          };
        }
        return { rows: [] };
      });
    }

    function remoteMonitoringKey() {
      getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => ({
        key_id: "key-mon",
        account_id: ACCOUNT_ID,
        home_bay_id: "bay-1",
        hash: "hash",
        capabilities: [],
        allowed_project_ids: [],
        scope: MONITORING_SCOPE,
        scope_revision: 1,
        expire: null,
        last_active: null,
      }));
      getClusterAccountByIdMock = jest.fn(async () => ({
        account_id: ACCOUNT_ID,
        home_bay_id: "bay-1",
      }));
      getApiKeyAuthorizationStateMock = jest.fn(async () => ({
        hash: "hash",
        scope_revision: 1,
        scope: MONITORING_SCOPE,
      }));
    }

    for (const [where, setup] of [
      ["on its home bay", localMonitoringKey],
      [
        "on a bay that is not its home (cluster directory)",
        remoteMonitoringKey,
      ],
    ] as const) {
      it(`is refused by the resolver ${where} unless the caller opts in`, async () => {
        setup();
        const { getAccountWithApiKey } = await import("./manage");
        const secret = "sk-cocalc-v2.key-mon.secret-part";
        await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
        await flushAuditEvents();
        expect(centralLogMock).toHaveBeenCalledWith({
          event: "api_key_denied",
          value: expect.objectContaining({
            key_id: "key-mon",
            code: "api_key_monitoring_only",
          }),
        });
        const principal = await getAccountWithApiKey(secret, {
          allowHostMonitoringKey: true,
        });
        expect(principal?.scope?.account).toEqual(["hosts:read-admin-view"]);
      });
    }

    it("a refused presentation is not a use; an accepted one is", async () => {
      localMonitoringKey();
      const { getAccountWithApiKey } = await import("./manage");
      const secret = "sk-cocalc-v2.key-mon.secret-part";
      const touches = () =>
        queryMock.mock.calls.filter(([sql]) =>
          `${sql}`.includes("SET last_active=NOW()"),
        ).length;
      await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
      expect(touches()).toBe(0);
      expect(
        touchClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
      // (resolving it for its route isn't a use yet: the route records the
      //  use once it accepts the call)
      const principal = await getAccountWithApiKey(secret, {
        allowHostMonitoringKey: true,
      });
      expect(touches()).toBe(0);
      const { recordApiKeyUse } = await import("./manage");
      await recordApiKeyUse(principal!);
      expect(touches()).toBe(1);
      expect(touchClusterAccountApiKeyDirectoryEntryMock).toHaveBeenCalledWith({
        key_id: "key-mon",
      });
    });

    it("a use through another bay is recorded in the cluster directory, and a refused one is not", async () => {
      remoteMonitoringKey();
      const { getAccountWithApiKey } = await import("./manage");
      const secret = "sk-cocalc-v2.key-mon.secret-part";
      await getAccountWithApiKey(secret);
      expect(
        touchClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
      const principal = await getAccountWithApiKey(secret, {
        allowHostMonitoringKey: true,
      });
      expect(
        touchClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
      const { recordApiKeyUse } = await import("./manage");
      await recordApiKeyUse(principal!);
      expect(touchClusterAccountApiKeyDirectoryEntryMock).toHaveBeenCalledWith({
        key_id: "key-mon",
      });
    });

    function deletableKey(scope: any, { failAudit = false } = {}) {
      const statements: string[] = [];
      queryMock = jest.fn(async (sql) => {
        const text = `${sql}`.trim();
        statements.push(text.split(/\s+/).slice(0, 3).join(" "));
        if (text.includes("WHERE id=$1 AND account_id=$2")) {
          return {
            rows: [
              {
                id: 7,
                key_id: "key-mon",
                account_id: ACCOUNT_ID,
                capabilities: [],
                allowed_project_ids: [],
                scope,
              },
            ],
          };
        }
        if (text.includes("RETURNING id, key_id, capabilities, scope")) {
          return {
            rows: [{ id: 7, key_id: "key-mon", capabilities: [], scope }],
          };
        }
        if (failAudit && text.startsWith("INSERT INTO central_log")) {
          throw new Error("central_log unavailable");
        }
        return { rows: [] };
      });
      // (the real writer inserts on the caller's client when given one)
      centralLogMock = jest.fn(async ({ event, value, client }) => {
        if (client) {
          await client.query(
            "INSERT INTO central_log(id,event,value) VALUES($1,$2,$3)",
            ["id", event, value],
          );
        }
      });
      return statements;
    }

    it("its owner's delete commits the key's end with both audit events in one transaction", async () => {
      const statements = deletableKey(MONITORING_SCOPE);
      const { default: manageApiKeys } = await import("./manage");
      await manageApiKeys({ account_id: ACCOUNT_ID, action: "delete", id: 7 });
      const logged = queryMock.mock.calls
        .filter(([sql]) =>
          `${sql}`.trim().startsWith("INSERT INTO central_log"),
        )
        .map(([, params]) => [params[1], params[2]]);
      expect(logged).toEqual([
        [
          "api_key_monitoring_revoked",
          {
            actor_account_id: ACCOUNT_ID,
            owner_account_id: ACCOUNT_ID,
            api_key_id: 7,
            key_id: "key-mon",
            reason: "owner_deleted",
          },
        ],
        [
          "api_key_deleted",
          {
            account_id: ACCOUNT_ID,
            api_key_id: 7,
            key_id: "key-mon",
            source: "account-api-key-management",
          },
        ],
      ]);
      const begin = statements.indexOf("BEGIN");
      const commit = statements.indexOf("COMMIT");
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(commit).toBeGreaterThan(begin);
      // the directory removal is queued in the transaction, run after it
      const queued = statements.findIndex((x) =>
        x.startsWith("INSERT INTO api_key_directory_cleanups"),
      );
      expect(queued).toBeGreaterThan(begin);
      expect(queued).toBeLessThan(commit);
    });

    it("a failed audit write leaves the key in place: rolled back, no event, no directory change", async () => {
      const statements = deletableKey(MONITORING_SCOPE, { failAudit: true });
      const { default: manageApiKeys } = await import("./manage");
      await expect(
        manageApiKeys({ account_id: ACCOUNT_ID, action: "delete", id: 7 }),
      ).rejects.toThrow("central_log unavailable");
      expect(statements).toContain("ROLLBACK");
      expect(statements).not.toContain("COMMIT");
      expect(
        deleteClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
      expect(
        statements.some((x) =>
          x.startsWith("INSERT INTO api_key_directory_cleanups"),
        ),
      ).toBe(false);
    });

    it("a failed directory cleanup after the commit doesn't fail the committed delete", async () => {
      const statements = deletableKey(MONITORING_SCOPE);
      const base = queryMock;
      queryMock = jest.fn(async (sql, params) => {
        if (`${sql}`.includes("FROM api_key_directory_cleanups")) {
          throw new Error("database unavailable");
        }
        return await base(sql, params);
      });
      const { default: manageApiKeys } = await import("./manage");
      await expect(
        manageApiKeys({ account_id: ACCOUNT_ID, action: "delete", id: 7 }),
      ).resolves.toBeUndefined();
      expect(statements).toContain("COMMIT");
    });

    it("an ordinary key's delete is unchanged (no monitoring event)", async () => {
      deletableKey({ version: 1, account: ["account:read"], projects: [] });
      const { default: manageApiKeys } = await import("./manage");
      await manageApiKeys({ account_id: ACCOUNT_ID, action: "delete", id: 7 });
      expect(
        queryMock.mock.calls.some(([sql]) =>
          `${sql}`.trim().startsWith("INSERT INTO central_log"),
        ),
      ).toBe(false);
      expect(centralLogMock).toHaveBeenCalledWith(
        expect.objectContaining({ event: "api_key_deleted" }),
      );
    });

    it("can't be made or given by the general create or edit", async () => {
      const { default: manageApiKeys } = await import("./manage");
      await expect(
        manageApiKeys({
          account_id: ACCOUNT_ID,
          action: "create",
          name: "m",
          scope: MONITORING_SCOPE as any,
        }),
      ).rejects.toThrow(/only by an admin's mint/);
      await expect(
        manageApiKeys({
          account_id: ACCOUNT_ID,
          action: "create",
          name: "m",
          capabilities: ["hosts:read-admin-view"],
          allowed_project_ids: [],
        }),
      ).rejects.toThrow(/only by an admin's mint/);
      // nor combined with anything else
      await expect(
        manageApiKeys({
          account_id: ACCOUNT_ID,
          action: "create",
          name: "m",
          scope: {
            version: 1,
            account: ["hosts:read-admin-view", "account:read"],
            projects: [],
          } as any,
        }),
      ).rejects.toThrow(/can't be combined/);
    });

    it("can't be edited, nor can an edit add the capability", async () => {
      queryMock = jest.fn(async (sql) => {
        if (`${sql}`.includes("WHERE id=$1 AND account_id=$2")) {
          return {
            rows: [
              {
                id: 7,
                key_id: "key-mon",
                account_id: ACCOUNT_ID,
                name: "m",
                expire: new Date(Date.now() + 86_400_000),
                capabilities: [],
                allowed_project_ids: [],
                scope: MONITORING_SCOPE,
                scope_revision: 1,
              },
            ],
          };
        }
        return { rows: [] };
      });
      const { default: manageApiKeys } = await import("./manage");
      await expect(
        manageApiKeys({
          account_id: ACCOUNT_ID,
          action: "edit",
          id: 7,
          expire: new Date(Date.now() + 365 * 86_400_000),
        }),
      ).rejects.toThrow(/can't be edited/);
    });
  });

  it("falls back to the cluster api key directory when the local bay lacks the key row", async () => {
    const secret = "sk-cocalc-v2.key-id-remote.secret-part";
    getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => ({
      key_id: "key-id-remote",
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
      hash: "hash",
      capabilities: ["project:exec"],
      allowed_project_ids: ["22222222-2222-4222-8222-222222222222"],
      expire: null,
      last_active: null,
    }));
    getClusterAccountByIdMock = jest.fn(async () => ({
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
    }));
    getApiKeyAuthorizationStateMock = jest.fn(async () => ({
      hash: "hash",
      scope_revision: 1,
      scope: {
        version: 1,
        account: [],
        projects: [{ project_id: PROJECT_ID, capabilities: ["project:exec"] }],
      },
    }));
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toEqual({
      account_id: ACCOUNT_ID,
      api_key_id: -1,
      key_id: "key-id-remote",
      auth_method: "api_key",
      capabilities: ["project:exec"],
      allowed_project_ids: ["22222222-2222-4222-8222-222222222222"],
      scope: {
        version: 1,
        account: [],
        projects: [
          {
            project_id: "22222222-2222-4222-8222-222222222222",
            capabilities: ["project:exec"],
          },
        ],
      },
      scope_revision: 1,
    });
    expect(getClusterAccountApiKeyByKeyIdMock).toHaveBeenCalledWith(
      "key-id-remote",
    );
    expect(touchClusterAccountApiKeyDirectoryEntryMock).toHaveBeenCalledWith({
      key_id: "key-id-remote",
    });
    expect(getApiKeyAuthorizationStateMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      key_id: "key-id-remote",
    });
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_used",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: -1,
        key_id: "key-id-remote",
        source: "api-key-auth-directory",
      },
    });
  });

  it("does not revoke a renewed key based on an expired directory snapshot", async () => {
    const secret = "sk-cocalc-v2.key-id-remote.secret-part";
    const renewedExpiry = Date.now() + 60_000;
    let directoryExpiry = Date.now() - 1;
    const entry = {
      key_id: "key-id-remote",
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
      hash: "hash",
      capabilities: ["project:exec"],
      allowed_project_ids: [PROJECT_ID],
      scope_revision: 1,
    };
    getClusterAccountApiKeyByKeyIdMock.mockImplementation(async () => ({
      ...entry,
      expire: directoryExpiry,
    }));
    getApiKeyAuthorizationStateMock.mockResolvedValue({
      hash: "hash",
      scope_revision: 1,
      expire_ms: renewedExpiry,
      scope: {
        version: 1,
        account: [],
        projects: [{ project_id: PROJECT_ID, capabilities: ["project:exec"] }],
      },
    });
    // Renewal has already committed at home; replication catches up after the
    // authentication read captured its stale expiry.
    verifyPasswordMock.mockImplementationOnce(() => {
      directoryExpiry = renewedExpiry;
      return true;
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
    expect(deleteClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    expect(touchClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    await expect(getAccountWithApiKey(secret)).resolves.toMatchObject({
      account_id: ACCOUNT_ID,
      key_id: entry.key_id,
      expire_ms: renewedExpiry,
    });
    expect(deleteClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
  });

  it("does not delete a local key renewed after authentication read its expiry", async () => {
    const secret = "sk-cocalc-v2.key-id-local.secret-part";
    const renewedExpiry = new Date(Date.now() + 60_000);
    let expire = new Date(Date.now() - 1);
    const entry = {
      id: 9,
      key_id: "key-id-local",
      account_id: ACCOUNT_ID,
      hash: "hash",
      capabilities: ["project:exec"],
      allowed_project_ids: [PROJECT_ID],
      scope_revision: 1,
    };
    queryMock.mockImplementation(async (sql) => {
      if (`${sql}`.startsWith("SELECT id,key_id,account_id")) {
        return { rows: [{ ...entry, expire }] };
      }
      return { rows: [], rowCount: 1 };
    });
    verifyPasswordMock.mockImplementationOnce(() => {
      expire = renewedExpiry;
      return true;
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
    expect(
      queryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("DELETE FROM api_keys"),
      ),
    ).toBe(false);
    expect(deleteClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    await expect(getAccountWithApiKey(secret)).resolves.toMatchObject({
      account_id: ACCOUNT_ID,
      key_id: entry.key_id,
      expire_ms: renewedExpiry.valueOf(),
    });
    expect(getClusterAccountApiKeyByKeyIdMock).not.toHaveBeenCalled();
  });

  it.each([
    ["deleted", null],
    ["narrowed", { hash: "hash", scope_revision: 2 }],
    ["replaced", { hash: "new-hash", scope_revision: 1 }],
  ])(
    "rejects a stale directory entry after the home key is %s",
    async (_reason, state) => {
      getClusterAccountByIdMock = jest.fn(async () => ({
        account_id: ACCOUNT_ID,
        home_bay_id: "bay-1",
      }));
      getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => ({
        key_id: "key-id-remote",
        account_id: ACCOUNT_ID,
        home_bay_id: "bay-1",
        hash: "hash",
        capabilities: ["project:exec"],
        allowed_project_ids: [PROJECT_ID],
        expire: null,
      }));
      getApiKeyAuthorizationStateMock.mockResolvedValue(state);
      const { getAccountWithApiKey } = await import("./manage");
      await expect(
        getAccountWithApiKey("sk-cocalc-v2.key-id-remote.secret-part"),
      ).resolves.toBeUndefined();
      expect(
        touchClusterAccountApiKeyDirectoryEntryMock,
      ).not.toHaveBeenCalled();
    },
  );

  it("fails closed when the account home is unavailable", async () => {
    getClusterAccountByIdMock = jest.fn(async () => ({
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
    }));
    getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => ({
      key_id: "key-id-remote",
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
      hash: "hash",
      capabilities: ["project:exec"],
      allowed_project_ids: [PROJECT_ID],
      expire: null,
    }));
    getApiKeyAuthorizationStateMock.mockRejectedValue(
      new Error("home unavailable"),
    );
    const { getAccountWithApiKey } = await import("./manage");
    await expect(
      getAccountWithApiKey("sk-cocalc-v2.key-id-remote.secret-part"),
    ).rejects.toThrow("home unavailable");
    expect(touchClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
  });

  it("does not trust a stale local row after account-home migration", async () => {
    getClusterAccountByIdMock = jest.fn(async () => ({
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
    }));
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 9,
              key_id: "key-id-remote",
              account_id: ACCOUNT_ID,
              hash: "old-hash",
              scope_revision: 1,
              capabilities: ["project:exec"],
              allowed_project_ids: [PROJECT_ID],
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(
      getAccountWithApiKey("sk-cocalc-v2.key-id-remote.secret-part"),
    ).resolves.toBeUndefined();
    expect(getClusterAccountApiKeyByKeyIdMock).toHaveBeenCalledWith(
      "key-id-remote",
    );
    expect(touchClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
  });

  it("rejects local api keys for accounts banned in the replicated security cache", async () => {
    isAccountBannedCachedMock = jest.fn(() => true);
    const secret = "sk-cocalc-v2.key-id-123.secret-part";
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 9,
              key_id: "key-id-123",
              account_id: ACCOUNT_ID,
              hash: "hash",
              expire: null,
              capabilities: ["account:read"],
              allowed_project_ids: [],
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
    expect(ensureAccountSecurityStateReadyMock).toHaveBeenCalled();
    expect(isAccountBannedCachedMock).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(getClusterAccountApiKeyByKeyIdMock).not.toHaveBeenCalled();
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: 9,
        key_id: "key-id-123",
        source: "api-key-auth-local",
        reason: "account is banned",
        code: "api_key_account_banned",
      },
    });
  });

  it("rejects directory api keys for accounts banned in the replicated security cache", async () => {
    isAccountBannedCachedMock = jest.fn(() => true);
    const secret = "sk-cocalc-v2.key-id-remote.secret-part";
    getClusterAccountApiKeyByKeyIdMock = jest.fn(async () => ({
      key_id: "key-id-remote",
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
      hash: "hash",
      capabilities: ["project:exec"],
      allowed_project_ids: ["22222222-2222-4222-8222-222222222222"],
      expire: null,
      last_active: null,
    }));
    getClusterAccountByIdMock = jest.fn(async () => ({
      account_id: ACCOUNT_ID,
      home_bay_id: "bay-1",
      banned: false,
    }));
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
    expect(ensureAccountSecurityStateReadyMock).toHaveBeenCalled();
    expect(isAccountBannedCachedMock).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(touchClusterAccountApiKeyDirectoryEntryMock).not.toHaveBeenCalled();
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id: ACCOUNT_ID,
        key_id: "key-id-remote",
        source: "api-key-auth-directory",
        reason: "account is banned",
        code: "api_key_account_banned",
      },
    });
  });

  it("rejects pre-v2 api key formats without lookup", async () => {
    const { getAccountWithApiKey } = await import("./manage");
    await expect(
      getAccountWithApiKey("sk_legacy-account-key"),
    ).resolves.toBeUndefined();
    await expect(
      getAccountWithApiKey("sk-oldintegerid000001"),
    ).resolves.toBeUndefined();
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        source: "api-key-auth",
        reason: "invalid API key format",
        code: "api_key_invalid_format",
      },
    });
    expect(nonSchemaQueries()).toHaveLength(0);
  });

  it("audits api key secret mismatches by key id only", async () => {
    verifyPasswordMock = jest.fn(() => false);
    const secret = "sk-cocalc-v2.key-id-123.secret-part";
    queryMock = jest.fn(async (sql) => {
      if (`${sql}`.includes("WHERE key_id=$1")) {
        return {
          rows: [
            {
              id: 9,
              key_id: "key-id-123",
              account_id: ACCOUNT_ID,
              hash: "hash",
              expire: null,
              capabilities: ["account:read"],
              allowed_project_ids: [],
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getAccountWithApiKey } = await import("./manage");
    await expect(getAccountWithApiKey(secret)).resolves.toBeUndefined();
    expect(getClusterAccountApiKeyByKeyIdMock).not.toHaveBeenCalled();
    await flushAuditEvents();
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_denied",
      value: {
        account_id: ACCOUNT_ID,
        api_key_id: 9,
        key_id: "key-id-123",
        source: "api-key-auth-local",
        reason: "API key secret does not match",
        code: "api_key_secret_mismatch",
      },
    });
  });
});

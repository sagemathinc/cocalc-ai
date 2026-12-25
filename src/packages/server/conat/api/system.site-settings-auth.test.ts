/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { checkCloudflareBlobEnvironment } from "@cocalc/server/cloud/cloudflare-blob-preflight";

let isAdminMock: jest.Mock;
let requireDangerousSessionAuthMock: jest.Mock;
let dbMock: {
  get_server_setting: jest.Mock;
  set_server_setting: jest.Mock;
};
let getPoolQueryMock: jest.Mock;
const resetServerSettingsCacheMock = jest.fn();
let getServerSettingsMock: jest.Mock;
let centralLogMock: jest.Mock;
let listClusterBayRegistryMock: jest.Mock;
let getConfiguredBayIdMock: jest.Mock;
let getConfiguredClusterSeedBayIdMock: jest.Mock;
let bayOpsMock: jest.Mock;
const bootstrapMock = jest.fn();
const reconcileMock = jest.fn();
const blobConfigMock = jest.fn();
const lockQueryMock = jest.fn();
const releaseMock = jest.fn();
const connectMock = jest.fn();

jest.mock("@cocalc/server/cloud/cloudflare-bootstrap", () => ({
  bootstrapCloudflareConfiguration: (...args: any[]) => bootstrapMock(...args),
}));
jest.mock("@cocalc/server/cloud/cloudflare-blob-reconcile", () => ({
  reconcileCloudflareBlobs: (...args: any[]) => reconcileMock(...args),
}));
jest.mock("@cocalc/server/blobs/config", () => ({
  resolveBlobStorageConfig: (...args: any[]) => blobConfigMock(...args),
}));

jest.mock("@cocalc/database", () => ({
  db: () => dbMock,
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: getPoolQueryMock, connect: connectMock }),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: (...args: any[]) => getServerSettingsMock(...args),
  resetServerSettingsCache: () => resetServerSettingsCacheMock(),
}));

jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: (...args: any[]) => centralLogMock(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: (...args: any[]) => getConfiguredBayIdMock(...args),
}));

jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: (...args: any[]) =>
    getConfiguredClusterSeedBayIdMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  getInterBayBridge: () => ({
    bayOps: (...args: any[]) => bayOpsMock(...args),
  }),
}));

const gateApply = jest.fn(async (_opts: any) => undefined);
const gateClientMock = jest.fn((_client: any, _bay: string) => ({
  apply: gateApply,
}));
jest.mock("@cocalc/conat/inter-bay/federated-gate", () => ({
  createInterBayFederatedGateClient: (client: any, bay: string) =>
    gateClientMock(client, bay),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => ({}),
}));

jest.mock("@cocalc/server/bay-registry", () => ({
  listClusterBayRegistry: (...args: any[]) =>
    listClusterBayRegistryMock(...args),
  setBayProjectOwnershipAdmissionLocal: jest.fn(),
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));

jest.mock("./dangerous-session-auth", () => ({
  __esModule: true,
  requireDangerousSessionAuth: (...args: any[]) =>
    requireDangerousSessionAuthMock(...args),
}));

describe("site settings dangerous-session auth", () => {
  const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    bootstrapMock
      .mockReset()
      .mockResolvedValue({ tunnel_token: { ok: true }, notes: [] });
    reconcileMock.mockReset().mockResolvedValue({ ok: true });
    blobConfigMock.mockReset().mockResolvedValue({ activeBackend: "postgres" });
    lockQueryMock.mockReset().mockResolvedValue({ rows: [{ locked: true }] });
    releaseMock.mockReset();
    connectMock
      .mockReset()
      .mockResolvedValue({ query: lockQueryMock, release: releaseMock });
    const settings = new Map<string, string | undefined>([
      ["signup_email_domain_policy_mode", "deny_list"],
      ["signup_email_domain_allow_list", ""],
      ["signup_email_domain_deny_list", "bad.example"],
      ["signup_email_domain_public_message", ""],
      ["signup_email_domain_show_allowed_domains", "no"],
    ]);
    dbMock = {
      get_server_setting: jest.fn(({ name, cb }) => {
        cb(undefined, settings.get(name));
      }),
      set_server_setting: jest.fn(({ name, value, cb }) => {
        settings.set(name, value);
        cb(undefined);
      }),
    };
    let configVersion = 0;
    getPoolQueryMock = jest.fn(async (sql: string) => {
      if (sql.includes("INSERT INTO global_config_versions")) {
        configVersion += 1;
        return { rows: [{ version: configVersion }] };
      }
      if (sql.includes("SELECT version FROM global_config_versions")) {
        return { rows: configVersion ? [{ version: configVersion }] : [] };
      }
      return { rows: [] };
    });
    getServerSettingsMock = jest.fn(async () => ({}));
    centralLogMock = jest.fn(async () => undefined);
    listClusterBayRegistryMock = jest.fn(async () => []);
    getConfiguredBayIdMock = jest.fn(() => "seed");
    getConfiguredClusterSeedBayIdMock = jest.fn(() => "seed");
    bayOpsMock = jest.fn(() => ({
      checkCloudflareBlobEnvironment: jest.fn().mockResolvedValue({ ok: true }),
      setServerSetting: jest.fn(),
      setSiteSettings: jest.fn(),
      getSiteSettings: jest.fn(),
      syncSiteSettings: jest.fn(),
      getGlobalConfigPropagationStatus: jest.fn(),
    }));
    isAdminMock = jest.fn(async () => true);
    requireDangerousSessionAuthMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });
  });

  describe.each([
    "bootstrapCloudflareConfiguration",
    "reconcileCloudflareBlobs",
  ] as const)("%s seed routing", (method) => {
    const opts = {
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      session_hash: "session-1",
      domain: "example.com",
      token: "secret-bootstrap-token",
    };

    it.each(["seed", "attached-a"])(
      "requires fresh auth before any work on %s",
      async (bay) => {
        getConfiguredBayIdMock.mockReturnValue(bay);
        const system = await import("./system");
        await expect(system[method](opts)).rejects.toMatchObject({
          code: "fresh_auth_required",
        });
        expect(requireDangerousSessionAuthMock).toHaveBeenCalledWith({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          session_hash: "session-1",
          require_second_factor: true,
        });
        expect(bayOpsMock).not.toHaveBeenCalled();
        expect(connectMock).not.toHaveBeenCalled();
        expect(bootstrapMock).not.toHaveBeenCalled();
        expect(reconcileMock).not.toHaveBeenCalled();
      },
    );

    it("rejects non-admins before dispatch", async () => {
      isAdminMock.mockResolvedValue(false);
      const system = await import("./system");
      await expect(system[method](opts)).rejects.toThrow();
      expect(requireDangerousSessionAuthMock).not.toHaveBeenCalled();
      expect(bayOpsMock).not.toHaveBeenCalled();
    });

    it("forwards authorized work without entry-bay session credentials", async () => {
      requireDangerousSessionAuthMock.mockResolvedValue(undefined);
      getConfiguredBayIdMock.mockReturnValue("attached-a");
      const remote = jest.fn(async () => ({ ok: true }));
      bayOpsMock.mockReturnValue({ [method]: remote });
      const system = await import("./system");
      await system[method](opts);
      expect(bayOpsMock).toHaveBeenCalledWith("seed", { timeout_ms: 600_000 });
      expect(remote).toHaveBeenCalledWith({
        account_id: ACCOUNT_ID,
        source_bay_id: "attached-a",
        ...(method === "bootstrapCloudflareConfiguration"
          ? {
              domain: opts.domain,
              token: opts.token,
              tunnelPrefix: undefined,
              hostSuffix: undefined,
              r2BucketPrefix: undefined,
            }
          : {}),
      });
      expect(
        requireDangerousSessionAuthMock.mock.invocationCallOrder[0],
      ).toBeLessThan(remote.mock.invocationCallOrder[0]);
      expect(connectMock).not.toHaveBeenCalled();
      expect(getServerSettingsMock).not.toHaveBeenCalled();
    });

    it("rejects private dispatch on a non-seed bay", async () => {
      getConfiguredBayIdMock.mockReturnValue("attached-a");
      const system = await import("./system");
      await expect(system[`${method}OnSeed`](opts)).rejects.toThrow("seed bay");
      expect(connectMock).not.toHaveBeenCalled();
    });

    it("rejects contention on the shared provisioning lock before reading settings", async () => {
      lockQueryMock.mockResolvedValue({ rows: [{ locked: false }] });
      const system = await import("./system");
      await expect(system[`${method}OnSeed`](opts)).rejects.toThrow(
        "already running",
      );
      expect(lockQueryMock).toHaveBeenCalledWith(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        ["cocalc:cloudflare-provisioning"],
      );
      expect(getServerSettingsMock).not.toHaveBeenCalled();
      expect(blobConfigMock).not.toHaveBeenCalled();
      expect(bootstrapMock).not.toHaveBeenCalled();
      expect(reconcileMock).not.toHaveBeenCalled();
      expect(releaseMock).toHaveBeenCalledWith(true);
    });

    it("releases the lock after a provisioning failure", async () => {
      bootstrapMock.mockRejectedValue(Error("provision failed"));
      reconcileMock.mockRejectedValue(Error("provision failed"));
      const system = await import("./system");
      await expect(system[`${method}OnSeed`](opts)).rejects.toThrow(
        "provision failed",
      );
      expect(lockQueryMock).toHaveBeenLastCalledWith(
        "SELECT pg_advisory_unlock(hashtext($1))",
        ["cocalc:cloudflare-provisioning"],
      );
      expect(releaseMock).toHaveBeenCalledWith(true);
      expect(requireDangerousSessionAuthMock).not.toHaveBeenCalled();
    });

    it("saves and propagates on seed without rechecking the entry session", async () => {
      listClusterBayRegistryMock.mockResolvedValue([
        { bay_id: "attached-a", status: "active" },
      ]);
      const remoteSave = jest.fn();
      bayOpsMock.mockReturnValue({
        setServerSetting: remoteSave,
        checkCloudflareBlobEnvironment: jest
          .fn()
          .mockResolvedValue({ ok: true }),
      });
      const values = {
        project_hosts_cloudflare_tunnel_api_token: "scoped-secret",
      };
      bootstrapMock.mockImplementation(async ({ save }) => {
        await save(values);
        return { tunnel_token: { ok: true }, notes: [] };
      });
      reconcileMock.mockImplementation(async (settings, save) => {
        expect(settings).toEqual({ seed: true });
        await save(values);
        return { ok: true };
      });
      getServerSettingsMock.mockResolvedValue({ seed: true });
      const system = await import("./system");
      await system[`${method}OnSeed`]({ ...opts, source_bay_id: "attached-a" });
      expect(dbMock.set_server_setting).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "project_hosts_cloudflare_tunnel_api_token",
          value: "scoped-secret",
        }),
      );
      expect(remoteSave).toHaveBeenCalledWith({
        name: "project_hosts_cloudflare_tunnel_api_token",
        value: "scoped-secret",
      });
      if (method === "bootstrapCloudflareConfiguration") {
        expect(dbMock.set_server_setting).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "blob_storage_backend",
            value: "postgres",
          }),
        );
      }
      expect(requireDangerousSessionAuthMock).not.toHaveBeenCalled();
      expect(JSON.stringify(centralLogMock.mock.calls)).not.toContain(
        "scoped-secret",
      );
      expect(releaseMock).toHaveBeenCalledWith(true);
    });
  });

  it.each([
    ["same target", {}, false],
    ["different account", { r2_account_id: "new-account" }, true],
    ["different domain", { dns: "new.example.com" }, true],
    ["different bucket", { blob_r2_bucket: "new-blobs" }, true],
  ])("handles active R2 bootstrap with %s", async (_label, changes, pin) => {
    getServerSettingsMock.mockResolvedValue({
      r2_account_id: "old-account",
      dns: "example.com",
      blob_r2_bucket: "old-blobs",
      cloudflare_automation_token_id: "old-token-id",
    });
    blobConfigMock.mockResolvedValue({
      activeBackend: "r2",
      r2: {
        auth: {
          endpoint: "https://old-account.r2.cloudflarestorage.com",
          bucket: "old-blobs",
        },
      },
    });
    bootstrapMock.mockImplementation(async ({ save }) => {
      await save({
        ...changes,
        cloudflare_automation_token_id: "new-token-id",
      });
      return {
        tunnel_token: { ok: true },
        durable_token_id: "new-token-id",
        notes: [],
      };
    });
    const { bootstrapCloudflareConfigurationOnSeed } = await import("./system");
    const result = await bootstrapCloudflareConfigurationOnSeed({
      domain: "example.com",
      token: "bootstrap-token",
    });
    const backendWrites = dbMock.set_server_setting.mock.calls.filter(
      ([opts]) => opts.name === "blob_storage_backend",
    );
    expect(backendWrites).toHaveLength(pin ? 1 : 0);
    if (pin) expect(backendWrites[0][0].value).toBe("postgres");
    expect(result.notes).toContainEqual(
      expect.stringContaining(
        "Previous automation token old-token-id remains active",
      ),
    );
    expect(
      result.notes.some((note) => note.includes("pinned to Postgres")),
    ).toBe(pin);
  });

  it("loads S3 preservation state from the seed and saves derived credentials through secret settings", async () => {
    getServerSettingsMock.mockResolvedValue({
      r2_account_id: "seed-account",
      r2_access_key_id: "seed-access",
      r2_secret_access_key: "seed-secret",
      r2_bucket_prefix: "seed-prefix",
      blob_r2_bucket: "seed-images",
    });
    bootstrapMock.mockImplementation(async ({ existingR2, save }) => {
      expect(existingR2).toEqual({
        accountId: "seed-account",
        accessKey: "seed-access",
        secretKey: "seed-secret",
        bucketPrefix: "seed-prefix",
        blobBucket: "seed-images",
        blobPublicUrl: "",
      });
      await save({
        r2_access_key_id: "created-id",
        r2_secret_access_key: "derived-secret",
      });
      return { tunnel_token: { ok: true }, r2: { ok: true }, notes: [] };
    });
    const { bootstrapCloudflareConfigurationOnSeed } = await import("./system");
    const result = await bootstrapCloudflareConfigurationOnSeed({
      domain: "example.com",
      token: "bootstrap-token",
    });
    expect(dbMock.set_server_setting).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "r2_secret_access_key",
        value: "derived-secret",
      }),
    );
    expect(JSON.stringify(centralLogMock.mock.calls)).not.toContain(
      "derived-secret",
    );
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it.each(["bootstrap", "reconcile"])(
    "does not report %s success after remote propagation fails",
    async (operation) => {
      listClusterBayRegistryMock.mockResolvedValue([
        { bay_id: "seed" },
        { bay_id: "remote" },
      ]);
      const remoteSave = jest
        .fn()
        .mockRejectedValue(new Error("private upstream detail"));
      bayOpsMock.mockReturnValue({
        setServerSetting: remoteSave,
        checkCloudflareBlobEnvironment: jest
          .fn()
          .mockResolvedValue({ ok: true }),
      });
      bootstrapMock.mockImplementation(async ({ save }) => {
        try {
          await save({ r2_api_token: "new-secret" });
        } catch {
          return {
            tunnel_token: {
              ok: false,
              message: "Retry with a new bootstrap token.",
            },
            notes: [],
            settings_status: "unknown",
          };
        }
        return { tunnel_token: { ok: true }, notes: [] };
      });
      reconcileMock.mockImplementation(async (_settings, save) => {
        try {
          await save({ blob_storage_backend: "auto" });
        } catch {
          return { ok: false };
        }
        return { ok: true };
      });
      const system = await import("./system");
      const run = () =>
        operation === "bootstrap"
          ? system.bootstrapCloudflareConfigurationOnSeed({
              domain: "example.com",
              token: "bootstrap-token",
            })
          : system.reconcileCloudflareBlobsOnSeed({});
      const result: any = await run();
      expect(
        operation === "bootstrap" ? result.tunnel_token.ok : result.ok,
      ).toBe(false);
      expect(result.failure ?? result.message).toContain(
        "propagation to other bays failed",
      );
      if (operation === "bootstrap")
        expect(result.settings_status).toBe("saved");
      if (operation === "bootstrap") {
        expect(result.tunnel_token.message).toBe(result.failure);
        expect(JSON.stringify(result)).not.toContain(
          "Retry with a new bootstrap token",
        );
      }
      expect(JSON.stringify(result)).not.toMatch(
        /new-secret|private upstream detail/,
      );
      remoteSave.mockResolvedValue(undefined);
      if (operation === "reconcile") expect(await run()).toEqual({ ok: true });
      expect(releaseMock).toHaveBeenCalledWith(true);
    },
  );

  describe.each(["bootstrap", "reconcile"])(
    "%s all-bay preflight",
    (operation) => {
      it.each(["override", "unreachable", "old bay", "clean"])(
        "checks a remote bay with %s before any mutations",
        async (state) => {
          listClusterBayRegistryMock.mockResolvedValue([
            { bay_id: "seed" },
            { bay_id: "remote" },
            { bay_id: "remote" },
          ]);
          const check = jest.fn().mockResolvedValue({ ok: state === "clean" });
          if (state === "override") {
            check.mockImplementation(async () => {
              // Simulate the remote process environment only inside its handler.
              const key = "COCALC_BLOB_R2_BUCKET";
              const previous = process.env[key];
              process.env[key] = "remote-only-private-bucket";
              try {
                return checkCloudflareBlobEnvironment();
              } finally {
                if (previous === undefined) delete process.env[key];
                else process.env[key] = previous;
              }
            });
          }
          if (state === "unreachable")
            check.mockRejectedValue(new Error("private transport detail"));
          bayOpsMock.mockReturnValue(
            state === "old bay"
              ? {}
              : { checkCloudflareBlobEnvironment: check },
          );
          const system = await import("./system");
          const run =
            operation === "bootstrap"
              ? system.bootstrapCloudflareConfigurationOnSeed({
                  domain: "example.com",
                  token: "secret",
                })
              : system.reconcileCloudflareBlobsOnSeed({});
          if (state === "clean") {
            await run;
            expect(
              operation === "bootstrap" ? bootstrapMock : reconcileMock,
            ).toHaveBeenCalledTimes(1);
            expect(check).toHaveBeenCalledTimes(1);
          } else {
            await expect(run).rejects.toThrow(
              "Cloudflare preflight failed for bay 'remote'",
            );
            expect(bootstrapMock).not.toHaveBeenCalled();
            expect(reconcileMock).not.toHaveBeenCalled();
          }
          expect(dbMock.set_server_setting).not.toHaveBeenCalled();
          expect(releaseMock).toHaveBeenCalledWith(true);
        },
      );
    },
  );

  it("does not suggest old-token cleanup when bootstrap fails", async () => {
    getServerSettingsMock.mockResolvedValue({
      cloudflare_automation_token_id: "old-token-id",
    });
    bootstrapMock.mockResolvedValue({
      tunnel_token: { ok: false },
      durable_token_id: "new-token-id",
      notes: [],
    });
    const { bootstrapCloudflareConfigurationOnSeed } = await import("./system");
    const result = await bootstrapCloudflareConfigurationOnSeed({
      domain: "example.com",
      token: "bootstrap-token",
    });
    expect(result.notes).toEqual([]);
  });

  it("keeps reconciliation excluded until bootstrap finishes", async () => {
    let locked = false;
    lockQueryMock.mockImplementation(async (sql) => {
      if (sql.includes("pg_try_advisory_lock")) {
        if (locked) return { rows: [{ locked: false }] };
        locked = true;
      } else {
        locked = false;
      }
      return { rows: [{ locked: true }] };
    });
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    bootstrapMock.mockImplementation(async () => {
      entered();
      await pending;
      return { tunnel_token: { ok: true }, notes: [] };
    });
    const system = await import("./system");
    const running = system.bootstrapCloudflareConfigurationOnSeed({
      domain: "example.com",
      token: "bootstrap-token",
    });
    await started;
    await expect(system.reconcileCloudflareBlobsOnSeed({})).rejects.toThrow(
      "already running",
    );
    expect(reconcileMock).not.toHaveBeenCalled();
    finish();
    await running;
    await expect(system.reconcileCloudflareBlobsOnSeed({})).resolves.toEqual({
      ok: true,
    });
  });

  it("requires recent 2FA fresh auth before global site settings changes", async () => {
    const { setSiteSettings } = await import("./system");

    await expect(
      setSiteSettings({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        settings: [],
      }),
    ).rejects.toThrow("fresh auth is required");

    expect(requireDangerousSessionAuthMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      session_hash: undefined,
      require_second_factor: true,
    });
  });

  it("allows admin site settings reads without fresh auth and redacts passwords", async () => {
    getServerSettingsMock = jest.fn(async () => ({
      cryptomining_abuse_enforcement_enabled: true,
      stripe_secret_key: "sk_live_should_not_print",
    }));
    getPoolQueryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT name, readonly FROM server_settings")) {
        return {
          rows: [
            {
              name: "cryptomining_abuse_enforcement_enabled",
              readonly: false,
            },
            { name: "stripe_secret_key", readonly: true },
          ],
        };
      }
      return { rows: [] };
    });
    const { getSiteSettings } = await import("./system");

    const result = await getSiteSettings({
      account_id: ACCOUNT_ID,
      names: ["cryptomining_abuse_enforcement_enabled", "stripe_secret_key"],
    });

    expect(requireDangerousSessionAuthMock).not.toHaveBeenCalled();
    expect(result.settings).toEqual([
      expect.objectContaining({
        name: "cryptomining_abuse_enforcement_enabled",
        value: true,
        configured: true,
        redacted: false,
      }),
      expect.objectContaining({
        name: "stripe_secret_key",
        value: null,
        configured: true,
        readonly: true,
        password: true,
        redacted: true,
      }),
    ]);
  });

  it("logs signup email domain policy changes after fresh auth", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    const { setSiteSettings } = await import("./system");

    const result = await setSiteSettings({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      settings: [
        { name: "signup_email_domain_policy_mode", value: "allow_only" },
        { name: "signup_email_domain_allow_list", value: "*.school.edu" },
      ],
    });

    expect(result).toMatchObject({
      local_bay_id: "seed",
      count: 2,
      scope: "server_settings",
      version: 1,
      bays: [{ bay_id: "seed", status: "local", count: 2, version: 1 }],
    });
    const poolSqlCalls = getPoolQueryMock.mock.calls.map(([sql]) => `${sql}`);
    expect(
      poolSqlCalls.some((sql) =>
        sql.includes("INSERT INTO global_config_versions"),
      ),
    ).toBe(true);
    expect(
      poolSqlCalls.some((sql) =>
        sql.includes("INSERT INTO global_config_events"),
      ),
    ).toBe(true);
    expect(
      poolSqlCalls.some((sql) =>
        sql.includes("INSERT INTO global_config_bay_state"),
      ),
    ).toBe(true);
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "signup_email_domain_policy_changed",
      value: {
        account_id: ACCOUNT_ID,
        bay_id: "seed",
        source_bay_id: "seed",
        changed_setting_names: [
          "signup_email_domain_allow_list",
          "signup_email_domain_policy_mode",
        ],
        old_policy: {
          mode: "deny_list",
          allow_domains: [],
          deny_domains: ["bad.example"],
          public_message: "",
          show_allowed_domains: false,
        },
        new_policy: {
          mode: "allow_only",
          allow_domains: ["*.school.edu"],
          deny_domains: ["bad.example"],
          public_message: "",
          show_allowed_domains: false,
        },
      },
    });
  });

  it("records seed version and attached-bay mirror state for propagated settings", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    listClusterBayRegistryMock = jest.fn(async () => [
      { bay_id: "seed" },
      { bay_id: "attached-a" },
    ]);
    const setServerSetting = jest.fn(async () => undefined);
    bayOpsMock = jest.fn(() => ({
      setServerSetting,
    }));
    const { setSiteSettings } = await import("./system");

    const result = await setSiteSettings({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      settings: [{ name: "site_name", value: "Seed Name" }],
    });

    expect(result).toMatchObject({
      local_bay_id: "seed",
      count: 1,
      scope: "server_settings",
      version: 1,
      bays: [
        { bay_id: "seed", status: "local", count: 1, version: 1 },
        { bay_id: "attached-a", status: "applied", count: 1, version: 1 },
      ],
    });
    expect(bayOpsMock).toHaveBeenCalledWith("attached-a", {
      timeout_ms: 15_000,
    });
    expect(setServerSetting).toHaveBeenCalledWith({
      name: "site_name",
      value: "Seed Name",
    });
    const bayStateWrites = getPoolQueryMock.mock.calls.filter(([sql]) =>
      `${sql}`.includes("INSERT INTO global_config_bay_state"),
    );
    expect(bayStateWrites).toHaveLength(2);
  });

  it.each([
    "compute_vm_course_retention_enabled",
    "compute_vm_unfunded_deletion",
  ])(
    "gives each turning on of %s its own id, the same on all bays",
    async (name) => {
      listClusterBayRegistryMock.mockResolvedValue([
        { bay_id: "seed" },
        { bay_id: "attached-a" },
      ]);
      const remote = jest.fn(async (_opts) => undefined);
      bayOpsMock.mockReturnValue({ setServerSetting: remote });
      const { setSiteSettingsOnSeed } = await import("./system");
      const save = async (value: string) => {
        await setSiteSettingsOnSeed({ settings: [{ name, value }] });
        const stored = dbMock.set_server_setting.mock.calls.at(-1)[0].value;
        expect(remote.mock.calls.at(-1)![0]).toEqual({ name, value: stored });
        return stored;
      };
      const on = [await save("yes")];
      expect(await save("no")).toBe("no");
      // (also if one is saved again, or copied from another time)
      for (const value of ["yes", "true", on[0]]) on.push(await save(value));
      for (const value of on)
        expect(value).toMatch(
          /^yes [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
        );
      expect(new Set(on).size).toBe(4);
      // (nothing is the default, which is on for only one of them)
      expect(await save("")).toMatch(
        name === "compute_vm_unfunded_deletion" ? /^yes [0-9a-f-]{36}$/ : /^$/,
      );
    },
  );

  it("shows admins only if the course disk limit is on, without its id", async () => {
    const name = "compute_vm_course_retention_enabled";
    const id = "yes 6f1c1b0e-5a0e-4f0e-9d3a-0f6a5a1b2c3d";
    const { getSiteSettings, getSiteSettingsOnSeed } = await import("./system");
    for (const [value, shown] of [
      [id, "yes"],
      ["yes", "no"],
      ["no", "no"],
    ]) {
      getServerSettingsMock = jest.fn(async () => ({ [name]: value }));
      const opts = { account_id: ACCOUNT_ID, names: [name] };
      expect((await getSiteSettings(opts)).settings[0].value).toBe(shown);
      // (what an attached bay compares its own with)
      expect((await getSiteSettingsOnSeed(opts)).settings[0].value).toBe(value);
    }
  });

  it("shows admins only if deleting unfunded disks is on, which is the default", async () => {
    const name = "compute_vm_unfunded_deletion";
    const { getSiteSettings } = await import("./system");
    for (const [value, shown] of [
      ["yes", "yes"],
      ["yes 6f1c1b0e-5a0e-4f0e-9d3a-0f6a5a1b2c3d", "yes"],
      ["no", "no"],
    ]) {
      getServerSettingsMock = jest.fn(async () => ({ [name]: value }));
      const opts = { account_id: ACCOUNT_ID, names: [name] };
      expect((await getSiteSettings(opts)).settings[0].value).toBe(shown);
    }
  });

  it("tells the bays the setting as it is now, not as this process cached it", async () => {
    const name = "compute_vm_course_retention_enabled";
    let cached = "yes 6f1c1b0e-5a0e-4f0e-9d3a-0f6a5a1b2c3d";
    getServerSettingsMock = jest.fn(async () => ({ [name]: cached }));
    resetServerSettingsCacheMock.mockImplementationOnce(() => {
      cached = "no";
    });
    const { getSiteSettingsOnSeed } = await import("./system");
    const { settings } = await getSiteSettingsOnSeed({ names: [name] });
    expect(settings[0].value).toBe("no");
  });

  it("records a full sync that a save overtook as behind it", async () => {
    listClusterBayRegistryMock = jest.fn(async () => [
      { bay_id: "seed" },
      { bay_id: "attached-a" },
    ]);
    const sent: string[] = [];
    bayOpsMock = jest.fn(() => ({
      setServerSetting: async ({ name, value }) => {
        if (name === "site_name") sent.push(value);
      },
    }));
    const { setSiteSettingsOnSeed, syncSiteSettingsToBaysOnSeed } =
      await import("./system");
    const save = async (value: string) =>
      await setSiteSettingsOnSeed({ settings: [{ name: "site_name", value }] });
    await save("old");
    const get = dbMock.get_server_setting.getMockImplementation()!;
    let saved = false;
    dbMock.get_server_setting.mockImplementation(({ name, cb }) =>
      get({
        name,
        cb: async (err, value) => {
          if (name === "site_name" && !saved) {
            saved = true;
            await save("new");
          }
          cb(err, value);
        },
      }),
    );
    const { version } = await syncSiteSettingsToBaysOnSeed();
    expect(sent).toEqual(["old", "new", "old"]);
    // so the next repair sends the new value again
    expect(version).toBe(1);
    const recorded = getPoolQueryMock.mock.calls.filter(
      ([sql, params]) =>
        `${sql}`.includes("INSERT INTO global_config_bay_state") &&
        params[0] === "attached-a",
    );
    expect(recorded.map(([, params]) => params[2])).toEqual([1, 2, 1]);
  });

  it("replicates the gate only through its own service", async () => {
    listClusterBayRegistryMock = jest.fn(async () => [
      { bay_id: "seed" },
      { bay_id: "attached-a" },
    ]);
    const setServerSetting = jest.fn(async () => undefined);
    bayOpsMock = jest.fn(() => ({ setServerSetting }));
    gateApply.mockClear();
    const { propagateSiteSettingsToBays } = await import("./system");

    await propagateSiteSettingsToBays([
      { name: "site_name", value: "Seed Name" },
      { name: "federated_cli_connectors", value: "gcloud" },
    ]);
    expect(setServerSetting).toHaveBeenCalledTimes(1);
    expect(setServerSetting).toHaveBeenCalledWith({
      name: "site_name",
      value: "Seed Name",
    });
    expect(gateClientMock).toHaveBeenCalledWith(
      expect.anything(),
      "attached-a",
    );
    expect(gateApply).toHaveBeenCalledWith({
      name: "federated_cli_connectors",
      value: "gcloud",
    });
  });

  it("refuses the federated connector gate before applying anything", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    const setServerSetting = jest.fn(async () => undefined);
    bayOpsMock = jest.fn(() => ({ setServerSetting }));
    const { setSiteSettings } = await import("./system");

    await expect(
      setSiteSettings({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        settings: [
          { name: "site_name", value: "Seed Name" },
          { name: "federated_cli_connectors", value: "gcloud" },
        ],
      }),
    ).rejects.toThrow(/only through the federated connector gate/);
    expect(dbMock.set_server_setting).not.toHaveBeenCalled();
    expect(setServerSetting).not.toHaveBeenCalled();
  });

  it("keeps Stripe secrets on the seed while mirroring public billing config", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    listClusterBayRegistryMock = jest.fn(async () => [
      { bay_id: "seed" },
      { bay_id: "attached-a" },
    ]);
    const setServerSetting = jest.fn(async () => undefined);
    bayOpsMock = jest.fn(() => ({ setServerSetting }));
    const { setSiteSettings } = await import("./system");

    const result = await setSiteSettings({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      settings: [
        { name: "stripe_publishable_key", value: "pk_test_public" },
        { name: "stripe_secret_key", value: "sk_test_private" },
        { name: "stripe_webhook_secret", value: "whsec_private" },
      ],
    });

    expect(result.bays).toContainEqual(
      expect.objectContaining({
        bay_id: "attached-a",
        status: "applied",
        count: 1,
      }),
    );
    expect(setServerSetting).toHaveBeenCalledTimes(1);
    expect(setServerSetting).toHaveBeenCalledWith({
      name: "stripe_publishable_key",
      value: "pk_test_public",
    });
    expect(dbMock.set_server_setting).toHaveBeenCalledTimes(3);
  });

  it("forwards attached-bay site settings writes to seed after fresh auth", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    getConfiguredBayIdMock = jest.fn(() => "attached-a");
    const setSiteSettingsOnSeed = jest.fn(async () => ({
      local_bay_id: "seed",
      count: 1,
      bays: [{ bay_id: "seed", status: "local", count: 1 }],
    }));
    bayOpsMock = jest.fn(() => ({
      setSiteSettings: setSiteSettingsOnSeed,
    }));
    const { setSiteSettings } = await import("./system");

    const result = await setSiteSettings({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      settings: [{ name: "site_name", value: "Seed Name" }],
    });

    expect(result.local_bay_id).toBe("seed");
    expect(dbMock.set_server_setting).not.toHaveBeenCalled();
    expect(bayOpsMock).toHaveBeenCalledWith("seed", { timeout_ms: 15_000 });
    expect(setSiteSettingsOnSeed).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      settings: [{ name: "site_name", value: "Seed Name" }],
      source_bay_id: "attached-a",
    });
  });

  it("forwards attached-bay site settings reads to seed", async () => {
    getConfiguredBayIdMock = jest.fn(() => "attached-a");
    const getSiteSettingsOnSeed = jest.fn(async () => ({
      local_bay_id: "seed",
      seed_bay_id: "seed",
      settings: [
        {
          name: "cryptomining_abuse_auto_ban_enabled",
          value: true,
          default_value: false,
          configured: true,
          readonly: false,
          password: false,
          redacted: false,
          hidden: false,
          description: "",
        },
      ],
    }));
    bayOpsMock = jest.fn(() => ({
      getSiteSettings: getSiteSettingsOnSeed,
    }));
    const { getSiteSettings } = await import("./system");

    const result = await getSiteSettings({
      account_id: ACCOUNT_ID,
      names: ["cryptomining_abuse_auto_ban_enabled"],
    });

    expect(result.local_bay_id).toBe("seed");
    expect(bayOpsMock).toHaveBeenCalledWith("seed", { timeout_ms: 15_000 });
    expect(getSiteSettingsOnSeed).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      names: ["cryptomining_abuse_auto_ban_enabled"],
      source_bay_id: "attached-a",
    });
  });

  it("forwards attached-bay site settings sync to seed", async () => {
    getConfiguredBayIdMock = jest.fn(() => "attached-a");
    const syncSiteSettingsOnSeed = jest.fn(async () => ({
      local_bay_id: "seed",
      count: 2,
      bays: [{ bay_id: "seed", status: "local", count: 2 }],
    }));
    bayOpsMock = jest.fn(() => ({
      syncSiteSettings: syncSiteSettingsOnSeed,
    }));
    const { syncSiteSettingsToBays } = await import("./system");

    const result = await syncSiteSettingsToBays({ account_id: ACCOUNT_ID });

    expect(result.local_bay_id).toBe("seed");
    expect(bayOpsMock).toHaveBeenCalledWith("seed", { timeout_ms: 15_000 });
    expect(syncSiteSettingsOnSeed).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      source_bay_id: "attached-a",
    });
  });

  it("reports seed global config propagation status", async () => {
    const updatedAt = new Date("2026-06-05T12:00:00.000Z");
    const appliedAt = new Date("2026-06-05T12:01:00.000Z");
    listClusterBayRegistryMock = jest.fn(async () => [
      { bay_id: "seed" },
      { bay_id: "attached-a" },
      { bay_id: "attached-b" },
    ]);
    getPoolQueryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM global_config_versions")) {
        return {
          rows: [
            {
              scope: "server_settings",
              version: "3",
              updated_at: updatedAt,
              updated_by: ACCOUNT_ID,
              metadata: { source_bay_id: "seed" },
            },
          ],
        };
      }
      if (sql.includes("FROM global_config_bay_state")) {
        return {
          rows: [
            {
              bay_id: "seed",
              scope: "server_settings",
              applied_version: "3",
              applied_at: appliedAt,
              last_error: null,
            },
            {
              bay_id: "attached-a",
              scope: "server_settings",
              applied_version: "2",
              applied_at: appliedAt,
              last_error: null,
            },
            {
              bay_id: "attached-b",
              scope: "server_settings",
              applied_version: "2",
              applied_at: appliedAt,
              last_error: "connection failed",
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { getGlobalConfigPropagationStatus } = await import("./system");

    const result = await getGlobalConfigPropagationStatus({
      account_id: ACCOUNT_ID,
      scope: "server_settings",
    });

    expect(result).toMatchObject({
      current_bay_id: "seed",
      seed_bay_id: "seed",
      scopes: [
        {
          scope: "server_settings",
          seed_version: 3,
          updated_at: "2026-06-05T12:00:00.000Z",
          updated_by: ACCOUNT_ID,
          metadata: { source_bay_id: "seed" },
          bays: [
            {
              bay_id: "attached-a",
              status: "stale",
              applied_version: 2,
              applied_at: "2026-06-05T12:01:00.000Z",
              last_error: null,
            },
            {
              bay_id: "attached-b",
              status: "error",
              applied_version: 2,
              applied_at: "2026-06-05T12:01:00.000Z",
              last_error: "connection failed",
            },
            {
              bay_id: "seed",
              status: "current",
              applied_version: 3,
              applied_at: "2026-06-05T12:01:00.000Z",
              last_error: null,
            },
          ],
        },
      ],
    });
  });

  it("forwards attached-bay global config propagation status to seed", async () => {
    getConfiguredBayIdMock = jest.fn(() => "attached-a");
    const getStatusOnSeed = jest.fn(async () => ({
      current_bay_id: "seed",
      seed_bay_id: "seed",
      checked_at: "2026-06-05T12:00:00.000Z",
      scopes: [],
    }));
    bayOpsMock = jest.fn(() => ({
      getGlobalConfigPropagationStatus: getStatusOnSeed,
    }));
    const { getGlobalConfigPropagationStatus } = await import("./system");

    const result = await getGlobalConfigPropagationStatus({
      account_id: ACCOUNT_ID,
      scope: "server_settings",
    });

    expect(result.current_bay_id).toBe("seed");
    expect(bayOpsMock).toHaveBeenCalledWith("seed", { timeout_ms: 30_000 });
    expect(getStatusOnSeed).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      scope: "server_settings",
      source_bay_id: "attached-a",
    });
  });

  it("refuses session limits out of range or with idle above the lifetime", async () => {
    requireDangerousSessionAuthMock = jest.fn(async () => undefined);
    const { setSiteSettings } = await import("./system");
    const save = (settings: { name: string; value: string }[]) =>
      setSiteSettings({ account_id: ACCOUNT_ID, browser_id: "b", settings });

    await save([{ name: "session_max_lifetime_days", value: "30" }]);
    // The saved 30-day lifetime counts: a 45-day idle timeout cannot be saved.
    await expect(
      save([{ name: "session_idle_timeout_days", value: "45" }]),
    ).rejects.toThrow("at most its maximum lifetime");
    await expect(
      save([{ name: "session_max_lifetime_days", value: "400" }]),
    ).rejects.toThrow("from 1 to 365");
    await expect(
      save([{ name: "session_idle_timeout_days", value: "0" }]),
    ).rejects.toThrow("from 1 to 365");
    // Both at once are checked as they will be.
    await expect(
      save([
        { name: "session_idle_timeout_days", value: "90" },
        { name: "session_max_lifetime_days", value: "120" },
      ]),
    ).resolves.toMatchObject({ count: 2 });
    expect(
      dbMock.set_server_setting.mock.calls
        .map(([{ name, value }]) => `${name}=${value}`)
        .filter((x) => x.startsWith("session_")),
    ).toEqual([
      "session_max_lifetime_days=30",
      "session_idle_timeout_days=90",
      "session_max_lifetime_days=120",
    ]);
  });

  it("shows password_kdf to admins while real password settings stay redacted", async () => {
    getConfiguredBayIdMock.mockReturnValue("bay-0");
    getConfiguredClusterSeedBayIdMock.mockReturnValue("bay-0");
    getServerSettingsMock.mockResolvedValue({
      password_kdf: "scrypt",
      email_smtp_password: "hunter2",
    });
    getPoolQueryMock.mockResolvedValue({
      rows: [
        { name: "password_kdf", readonly: false },
        { name: "email_smtp_password", readonly: false },
      ],
    });
    const { getSiteSettingsOnSeed } = await import("./system");
    const { settings } = await getSiteSettingsOnSeed({
      names: ["password_kdf", "email_smtp_password"],
    });
    const byName = Object.fromEntries(settings.map((s) => [s.name, s]));
    expect(byName.password_kdf).toMatchObject({
      value: "scrypt",
      default_value: "legacy",
      redacted: false,
    });
    expect(byName.email_smtp_password).toMatchObject({
      value: null,
      redacted: true,
    });
  });
});

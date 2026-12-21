/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let isAdminMock: jest.Mock;
let listHostsFromAllBaysMock: jest.Mock;
let centralLogMock: jest.Mock;

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));
jest.mock("@cocalc/server/conat/api/hosts", () => ({
  listHostsFromAllBays: (...args: any[]) => listHostsFromAllBaysMock(...args),
}));
jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: (...args: any[]) => centralLogMock(...args),
}));
let poolQueryMock: jest.Mock = jest.fn(async () => ({ rows: [] }));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: (...args: any[]) => poolQueryMock(...args),
  })),
}));
const createApiKeyMock = jest.fn();
const deleteApiKeyMock = jest.fn();
const recordApiKeyUseMock = jest.fn();
jest.mock("./manage", () => ({
  createApiKey: (...args: any[]) => createApiKeyMock(...args),
  deleteApiKey: (...args: any[]) => deleteApiKeyMock(...args),
  recordApiKeyUse: (...args: any[]) => recordApiKeyUseMock(...args),
}));
let directoryEntryMock: jest.Mock = jest.fn(async () => null);
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountApiKeyByKeyId: (...args: any[]) =>
    directoryEntryMock(...args),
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

import {
  API_KEY_REJECTED_CODE,
  API_KEY_REJECTED_TEXT,
  callHubWithHostMonitoringKey,
  isMonitoringListArgs,
  listHostMonitoringApiKeys,
  mintHostMonitoringApiKey,
  MONITORING_HOST_FIELDS,
  revokeHostMonitoringApiKey,
  resetHostMonitoringRateLimitForTests,
  toMonitoringHostRow,
} from "./host-monitoring-key";

const ADMIN = "11111111-1111-4111-8111-111111111111";
const HOST_A = "22222222-2222-4222-8222-222222222222";
const HOST_B = "33333333-3333-4333-8333-333333333333";
const SENTINEL = "SENTINEL-must-not-leave-the-server";

function monitoringPrincipal(key_id = "key-mon") {
  return {
    account_id: ADMIN,
    api_key_id: 7,
    key_id,
    auth_method: "api_key" as const,
    capabilities: [],
    allowed_project_ids: [],
    scope: {
      version: 1 as const,
      account: ["hosts:read-admin-view" as const],
      projects: [],
    },
  };
}

/** A host row with every field a host row can have set, and a sentinel in
 * each one that may hold secrets or personal data. */
function fullHostRow(id: string, bay_id: string) {
  return {
    id,
    name: `host-${bay_id}`,
    owner: SENTINEL,
    bay_id,
    region: SENTINEL,
    size: SENTINEL,
    status: "running",
    machine: {
      cloud: "gcp",
      startup_script: SENTINEL,
      bootstrap_url: SENTINEL,
      metadata: { token: SENTINEL },
    },
    provider_instance_id: SENTINEL,
    public_ip: SENTINEL,
    private_ip: SENTINEL,
    ssh_server: SENTINEL,
    last_error: SENTINEL,
    last_action_error: SENTINEL,
    owner_email_address: SENTINEL,
    owner_display_name: SENTINEL,
    bootstrap: { token: SENTINEL },
    bootstrap_lifecycle: { log: SENTINEL },
    observed_host_agent: { secret: SENTINEL },
    metrics: { note: SENTINEL },
    funding_mode: "admin",
    pricing_model: SENTINEL,
  };
}

/** Every hub method name exported by the server's hub API modules. */
function allHubMethodNames(): string[] {
  const dir = join(__dirname, "../conat/api");
  const groups: Record<string, string> = {
    "hosts.ts": "hosts",
    "system.ts": "system",
    "projects.ts": "projects",
    "compute.ts": "compute",
    "notifications.ts": "notifications",
    "agent.ts": "agent",
    "purchases.ts": "purchases",
    "messages.ts": "messages",
    "db.ts": "db",
    "org.ts": "org",
  };
  const names = new Set<string>(["system.ping"]);
  for (const file of readdirSync(dir)) {
    const group = groups[file];
    if (!group) continue;
    const source = readFileSync(join(dir, file), "utf8");
    for (const m of source.matchAll(
      /^export\s+(?:async\s+)?function\s+(\w+)/gm,
    )) {
      names.add(`${group}.${m[1]}`);
    }
  }
  return [...names].sort();
}

beforeEach(() => {
  resetHostMonitoringRateLimitForTests();
  isAdminMock = jest.fn(async () => true);
  listHostsFromAllBaysMock = jest.fn(async () => [
    fullHostRow(HOST_A, "bay-0"),
    fullHostRow(HOST_B, "bay-1"),
  ]);
  centralLogMock = jest.fn(async () => undefined);
});

describe("the monitoring projection", () => {
  it("builds rows with exactly the five fields, from rows of every bay, and no sentinel", async () => {
    const rows = await callHubWithHostMonitoringKey({
      principal: monitoringPrincipal(),
      name: "hosts.listHosts",
      args: [{ admin_view: true }],
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        [...MONITORING_HOST_FIELDS].sort(),
      );
    }
    expect(rows.map((r) => r.bay_id)).toEqual(["bay-0", "bay-1"]);
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
    expect(listHostsFromAllBaysMock).toHaveBeenCalledWith({
      account_id: ADMIN,
      admin_view: true,
    });
  });

  it("gives the status the CLI shows (an off host with no instance is deprovisioned)", () => {
    const row = toMonitoringHostRow({
      id: HOST_A,
      name: "a",
      status: "off",
      provider_instance_id: "",
      funding_mode: null,
      bay_id: null,
    });
    expect(row).toEqual({
      id: HOST_A,
      name: "a",
      status: "deprovisioned",
      funding_mode: null,
      bay_id: null,
    });
  });

  it("fails on a row of the wrong shape, without echoing it", () => {
    for (const bad of [
      null,
      [],
      { id: "not-a-uuid", name: "a" },
      { id: HOST_A, name: 5 },
      { id: HOST_A, name: "a", bay_id: { x: SENTINEL } },
    ]) {
      let err: any;
      try {
        toMonitoringHostRow(bad);
      } catch (e) {
        err = e;
      }
      expect(err?.message).toBe("malformed host row");
      expect(`${err?.message}`).not.toContain(SENTINEL);
    }
  });
});

describe("the one method a monitoring key may call", () => {
  it("accepts exactly [{admin_view: true}]", () => {
    expect(isMonitoringListArgs([{ admin_view: true }])).toBe(true);
    for (const bad of [
      undefined,
      [],
      [{}],
      [{ admin_view: false }],
      [{ admin_view: "true" }],
      [{ admin_view: true, include_deleted: true }],
      [{ admin_view: true, include_deleted: false }],
      [{ admin_view: true, catalog: true }],
      [{ admin_view: true, route_health: true }],
      [{ admin_view: true, show_all: true }],
      [{ admin_view: true, trusted_admin_view: true }],
      [{ admin_view: true, account_id: ADMIN }],
      [{ admin_view: true }, {}],
    ]) {
      expect(isMonitoringListArgs(bad)).toBe(false);
    }
  });

  it("refuses every other hub method (and listHosts with other arguments)", async () => {
    const names = allHubMethodNames();
    expect(names).toContain("hosts.listHosts");
    expect(names).toContain("system.manageApiKeys");
    expect(names.length).toBeGreaterThan(100);
    for (const name of names) {
      if (name === "hosts.listHosts") continue;
      resetHostMonitoringRateLimitForTests();
      await expect(
        callHubWithHostMonitoringKey({
          principal: monitoringPrincipal(),
          name,
          args: [{ admin_view: true }],
        }),
      ).rejects.toMatchObject({ code: "api_key_rpc_denied" });
    }
    await expect(
      callHubWithHostMonitoringKey({
        principal: monitoringPrincipal(),
        name: "hosts.listHosts",
        args: [{ admin_view: true, include_deleted: true }],
      }),
    ).rejects.toMatchObject({ code: "api_key_rpc_denied" });
    expect(listHostsFromAllBaysMock).not.toHaveBeenCalled();
  });

  it("counts as a use only once the call is accepted (never when refused)", async () => {
    const call = (opts: any = {}) =>
      callHubWithHostMonitoringKey({
        principal: monitoringPrincipal(opts.key_id ?? "key-use"),
        name: opts.name ?? "hosts.listHosts",
        args: [{ admin_view: true }],
      });
    recordApiKeyUseMock.mockClear();
    // another method
    await expect(call({ name: "system.ping" })).rejects.toBeTruthy();
    // a demoted owner
    isAdminMock = jest.fn(async () => false);
    await expect(call({ key_id: "key-demoted" })).rejects.toMatchObject({
      code: "api_key_rejected",
    });
    isAdminMock = jest.fn(async () => true);
    expect(recordApiKeyUseMock).not.toHaveBeenCalled();
    // accepted
    await call();
    expect(recordApiKeyUseMock).toHaveBeenCalledTimes(1);
    // rate limited: not another use
    await expect(call()).rejects.toMatchObject({
      code: "api_key_rate_limited",
    });
    expect(recordApiKeyUseMock).toHaveBeenCalledTimes(1);
  });

  it("is rate limited per key: one call per 30 s", async () => {
    const call = (key_id: string) =>
      callHubWithHostMonitoringKey({
        principal: monitoringPrincipal(key_id),
        name: "hosts.listHosts",
        args: [{ admin_view: true }],
      });
    await call("key-1");
    await expect(call("key-1")).rejects.toMatchObject({
      code: "api_key_rate_limited",
    });
    // (another key isn't affected)
    await expect(call("key-2")).resolves.toHaveLength(2);
    expect(listHostsFromAllBaysMock).toHaveBeenCalledTimes(2);
  });

  it("is rejected like an unknown key once its owner is no longer an admin", async () => {
    isAdminMock = jest.fn(async () => false);
    await expect(
      callHubWithHostMonitoringKey({
        principal: monitoringPrincipal(),
        name: "hosts.listHosts",
        args: [{ admin_view: true }],
      }),
    ).rejects.toMatchObject({
      message: API_KEY_REJECTED_TEXT,
      code: API_KEY_REJECTED_CODE,
    });
    expect(listHostsFromAllBaysMock).not.toHaveBeenCalled();
  });

  it("fails the whole call when a bay doesn't answer (never a partial list)", async () => {
    listHostsFromAllBaysMock = jest.fn(async () => {
      throw Object.assign(
        new Error("the host inventory is incomplete: a bay didn't answer"),
        { code: "host_inventory_incomplete" },
      );
    });
    await expect(
      callHubWithHostMonitoringKey({
        principal: monitoringPrincipal(),
        name: "hosts.listHosts",
        args: [{ admin_view: true }],
      }),
    ).rejects.toMatchObject({ code: "host_inventory_incomplete" });
  });

  it("never lets a listing failure's own text out", async () => {
    for (const [thrown, expected] of [
      [
        Object.assign(new Error(`incomplete ${SENTINEL}`), {
          code: "host_inventory_incomplete",
        }),
        {
          message: "the host inventory is incomplete: a bay didn't answer",
          code: "host_inventory_incomplete",
        },
      ],
      [
        Object.assign(new Error(`local enrichment failed ${SENTINEL}`), {
          code: "XX000",
        }),
        {
          message: "the host inventory couldn't be read",
          code: "host_inventory_failed",
        },
      ],
    ] as const) {
      resetHostMonitoringRateLimitForTests();
      listHostsFromAllBaysMock = jest.fn(async () => {
        throw thrown;
      });
      let err: any;
      try {
        await callHubWithHostMonitoringKey({
          principal: monitoringPrincipal(),
          name: "hosts.listHosts",
          args: [{ admin_view: true }],
        });
      } catch (e) {
        err = e;
      }
      expect({ message: err?.message, code: err?.code }).toEqual(expected);
      expect(JSON.stringify({ m: err?.message })).not.toContain(SENTINEL);
    }
  });

  it("refuses an ordinary key", async () => {
    await expect(
      callHubWithHostMonitoringKey({
        principal: {
          ...monitoringPrincipal(),
          scope: { version: 1, account: ["account:read"], projects: [] },
        } as any,
        name: "hosts.listHosts",
        args: [{ admin_view: true }],
      }),
    ).rejects.toMatchObject({ code: API_KEY_REJECTED_CODE });
  });
});

describe("where a monitoring key is accepted", () => {
  it("only the HTTP hub route opts in to resolving one", () => {
    const root = join(__dirname, "../..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (
          entry.name === "node_modules" ||
          entry.name === "dist" ||
          entry.name.startsWith(".")
        ) {
          continue;
        }
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (
          /\.(ts|tsx|js)$/.test(entry.name) &&
          !/\.test\.(ts|tsx)$/.test(entry.name)
        ) {
          const source = readFileSync(path, "utf8");
          if (/allowHostMonitoringKey:\s*true/.test(source)) {
            hits.push(path.slice(root.length + 1));
          }
        }
      }
    };
    for (const pkg of ["http-api", "server", "hub", "next", "project-host"]) {
      try {
        walk(join(root, pkg));
      } catch {
        // (a package that isn't there)
      }
    }
    expect(hits).toEqual(["http-api/pages/api/conat/hub.ts"]);
  });

  it("every v2 route resolves API keys without opting in", () => {
    const v2 = join(__dirname, "../../http-api/pages/api/v2");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
          files.push(path);
      }
    };
    walk(v2);
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toMatch(/allowHostMonitoringKey/);
    }
  });
});

describe("minting, listing and revoking (admin)", () => {
  const DAY = 24 * 3600 * 1000;
  beforeEach(() => {
    createApiKeyMock.mockReset().mockImplementation(async ({ expire }) => ({
      id: 7,
      key_id: "key-mon",
      secret: "sk-cocalc-v2.key-mon.SECRET",
      expire,
    }));
    deleteApiKeyMock.mockReset().mockResolvedValue(undefined);
    poolQueryMock = jest.fn(async () => ({ rows: [] }));
    directoryEntryMock = jest.fn(async () => null);
  });

  it("a non-admin can't mint, list or revoke", async () => {
    isAdminMock = jest.fn(async () => false);
    await expect(
      mintHostMonitoringApiKey({
        actor_account_id: ADMIN,
        name: "m",
        expire: new Date(Date.now() + DAY),
      }),
    ).rejects.toThrow(/only an admin/);
    await expect(
      listHostMonitoringApiKeys({ actor_account_id: ADMIN }),
    ).rejects.toThrow(/only an admin/);
    await expect(
      revokeHostMonitoringApiKey({ actor_account_id: ADMIN, key_id: "k" }),
    ).rejects.toThrow(/only an admin/);
    expect(createApiKeyMock).not.toHaveBeenCalled();
    expect(deleteApiKeyMock).not.toHaveBeenCalled();
  });

  it("refuses a missing, past or over-90-day expiry", async () => {
    for (const expire of [
      undefined,
      new Date("not a date"),
      new Date(Date.now() - 1000),
      new Date(Date.now() + 91 * DAY),
    ]) {
      await expect(
        mintHostMonitoringApiKey({
          actor_account_id: ADMIN,
          name: "m",
          expire: expire as any,
        }),
      ).rejects.toThrow(/expire within 90 days/);
    }
    expect(createApiKeyMock).not.toHaveBeenCalled();
  });

  it("records the mint (key id, acting admin, expiry; never the secret) and makes only a monitoring key", async () => {
    const expire = new Date(Date.now() + 90 * DAY - 60_000);
    const key = await mintHostMonitoringApiKey({
      actor_account_id: ADMIN,
      name: "m",
      expire,
    });
    expect(key).toMatchObject({ key_id: "key-mon", expire });
    expect(createApiKeyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ADMIN,
        hostMonitoring: true,
        scope: {
          version: 1,
          account: ["hosts:read-admin-view"],
          projects: [],
        },
      }),
    );
    expect(centralLogMock).toHaveBeenCalledWith({
      event: "api_key_monitoring_minted",
      value: {
        actor_account_id: ADMIN,
        api_key_id: 7,
        key_id: "key-mon",
        expire: expire.toISOString(),
      },
    });
    expect(JSON.stringify(centralLogMock.mock.calls)).not.toContain("SECRET");
  });

  it("removes the new key when its mint can't be recorded (no orphan)", async () => {
    centralLogMock = jest.fn(async () => {
      throw new Error("central_log unavailable");
    });
    await expect(
      mintHostMonitoringApiKey({
        actor_account_id: ADMIN,
        name: "m",
        expire: new Date(Date.now() + DAY),
      }),
    ).rejects.toThrow("central_log unavailable");
    expect(deleteApiKeyMock).toHaveBeenCalledWith({
      account_id: ADMIN,
      id: 7,
      actor_account_id: ADMIN,
      reason: "mint_not_recorded",
    });
  });

  it("revokes through the key delete, which records the acting admin", async () => {
    const OWNER = "44444444-4444-4444-8444-444444444444";
    poolQueryMock = jest.fn(async () => ({
      rows: [{ id: 9, account_id: OWNER }],
    }));
    await revokeHostMonitoringApiKey({
      actor_account_id: ADMIN,
      key_id: "key-mon",
    });
    expect(deleteApiKeyMock).toHaveBeenCalledWith({
      account_id: OWNER,
      id: 9,
      actor_account_id: ADMIN,
      reason: "admin_revoked",
    });
    poolQueryMock = jest.fn(async () => ({ rows: [] }));
    await expect(
      revokeHostMonitoringApiKey({ actor_account_id: ADMIN, key_id: "other" }),
    ).rejects.toThrow(/no host monitoring key/);
  });

  it("shows the latest use, on this bay or through another (the cluster directory)", async () => {
    const here = new Date("2026-12-19T01:00:00Z");
    const elsewhere = new Date("2026-12-19T02:00:00Z");
    poolQueryMock = jest.fn(async () => ({
      rows: [
        {
          id: 7,
          key_id: "key-mon",
          account_id: ADMIN,
          name: "m",
          created: here,
          expire: elsewhere,
          last_active: here,
        },
        {
          id: 8,
          key_id: "key-unused",
          account_id: ADMIN,
          name: "n",
          created: here,
          expire: elsewhere,
          last_active: null,
        },
      ],
    }));
    directoryEntryMock = jest.fn(async (key_id) =>
      key_id === "key-mon" ? { last_active: elsewhere.valueOf() } : null,
    );
    const keys = await listHostMonitoringApiKeys({ actor_account_id: ADMIN });
    expect(keys.map((k) => [k.key_id, k.last_used])).toEqual([
      ["key-mon", elsewhere],
      ["key-unused", null],
    ]);
    expect(JSON.stringify(keys)).not.toMatch(/hash|secret/i);
  });
});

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
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: jest.fn(async () => ({ rows: [] })) })),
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
  MONITORING_HOST_FIELDS,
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

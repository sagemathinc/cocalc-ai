/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The settlement's strict read with the REAL site settings loader: when the
// stored Hyperstack API key is a legacy plaintext secret, reading the
// settings re-encrypts it (as every settings read does). That re-encrypt is
// the only write: no provider write, and no namespace, claim or binding
// write, whether the hub is bound or not.

const mockStore: Record<string, any[]> = {
  keypairs: [],
  environments: [],
  instances: [],
  volumes: [],
};
// server_settings rows: name -> value
const mockSettings = new Map<string, string>();
const mockDbWrites: string[] = [];
const mockHttpWrites: string[] = [];
let mockNextId = 1;

const FIELD_OF: Record<string, string> = {
  keypairs: "keypairs",
  environments: "environments",
  "virtual-machines": "instances",
  volumes: "volumes",
};

const mockHttp = {
  get: jest.fn(async (url: string, opts?: any) => {
    const field = FIELD_OF[url.replace(/^\/?core\//, "")];
    if (!field) throw new Error(`unexpected GET ${url}`);
    const { page, pageSize } = opts?.params ?? {};
    const size = pageSize ?? 10;
    const from = ((page ?? 1) - 1) * size;
    const all = mockStore[field];
    return {
      data: {
        status: true,
        [field]: all.slice(from, from + size),
        count: all.length,
      },
    };
  }),
  post: jest.fn(async (url: string, body: any) => {
    mockHttpWrites.push(`POST ${url}`);
    if (/keypairs$/.test(url)) {
      const key = {
        id: mockNextId++,
        name: body.name,
        environment: { name: body.environment_name },
        public_key: body.public_key,
      };
      mockStore.keypairs.push(key);
      return { data: { status: true, keypair: key } };
    }
    if (/environments$/.test(url)) {
      mockStore.environments.push({ id: mockNextId++, name: body.name });
      return { data: { status: true } };
    }
    throw new Error(`unexpected POST ${url}`);
  }),
  put: jest.fn(async (url: string) => {
    mockHttpWrites.push(`PUT ${url}`);
  }),
  delete: jest.fn(async (url: string) => {
    mockHttpWrites.push(`DELETE ${url}`);
  }),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockHttp },
}));
// (a private secrets directory: the site key for encrypting settings is
//  made there)
jest.mock("@cocalc/backend/data", () => {
  const { mkdtempSync } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  return {
    ...jest.requireActual("@cocalc/backend/data"),
    secrets: mkdtempSync(join(tmpdir(), "settle-settings-")),
  };
});
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    query: async (sql: string, params: any[] = []) => {
      const q = sql.replace(/\s+/g, " ").trim();
      if (q === "SELECT name, value FROM server_settings") {
        return {
          rows: [...mockSettings].map(([name, value]) => ({ name, value })),
        };
      }
      if (q.startsWith("SELECT value FROM server_settings WHERE name=$1")) {
        const value = mockSettings.get(params[0]);
        return { rows: value == null ? [] : [{ value }] };
      }
      if (q.startsWith("UPDATE server_settings SET value=$2 WHERE name=$1")) {
        mockDbWrites.push(`UPDATE server_settings ${params[0]}`);
        mockSettings.set(params[0], params[1]);
        return { rowCount: 1 };
      }
      if (q.startsWith("INSERT INTO server_settings")) {
        mockDbWrites.push(`INSERT server_settings ${params[0]}`);
        if (mockSettings.has(params[0])) return { rowCount: 0 };
        mockSettings.set(params[0], params[1]);
        return { rowCount: 1 };
      }
      throw new Error(`unexpected query ${q}`);
    },
  }),
}));

import { providerComputeVolumeSettlementAbsent } from "../provider";
import { requireHyperstackNamespace } from "./hyperstack-namespace";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { resetServerSettingsCache } from "@cocalc/database/settings/server-settings";
import { secrets } from "@cocalc/backend/data";
import { rmSync } from "node:fs";

const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
afterAll(() => {
  // (the private secrets directory made for this test)
  rmSync(secrets, { recursive: true, force: true });
  if (savedIdentity == null) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
  else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = savedIdentity;
});

const row: any = {
  id: "vol-1",
  provider: "hyperstack",
  region: "CANADA-1",
  provider_disk_id: "cocalc-vol-s",
  metadata: {},
};

// (the stored API key as a legacy plaintext value: the next settings read
//  migrates it)
const legacyKey = () => {
  mockSettings.set("hyperstack_api_key", "synthetic-key");
  resetServerSettingsCache();
};

beforeEach(() => {
  for (const field of Object.keys(mockStore)) mockStore[field] = [];
  mockSettings.clear();
  mockSettings.set("compute_vm_hyperstack_namespace", "abcdef");
  mockDbWrites.length = 0;
  mockHttpWrites.length = 0;
  mockNextId = 1;
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-prod";
  legacyKey();
});

it("unbound: refused; the only write is re-encrypting the legacy secret setting", async () => {
  await expect(providerComputeVolumeSettlementAbsent(row)).rejects.toThrow(
    "no Hyperstack namespace binding",
  );
  expect(mockDbWrites).toEqual(["UPDATE server_settings hyperstack_api_key"]);
  expect(mockSettings.get("hyperstack_api_key")).toMatch(/^enc:v1:/);
  expect(mockHttpWrites).toEqual([]);
});

it("(control) bound: the read is made; the only write is re-encrypting the legacy secret setting", async () => {
  setHyperstackConfig({ apiKey: "synthetic-key" });
  await requireHyperstackNamespace();
  legacyKey();
  mockDbWrites.length = 0;
  mockHttpWrites.length = 0;
  await expect(providerComputeVolumeSettlementAbsent(row)).resolves.toBe(true);
  expect(mockDbWrites).toEqual(["UPDATE server_settings hyperstack_api_key"]);
  expect(mockHttpWrites).toEqual([]);
});

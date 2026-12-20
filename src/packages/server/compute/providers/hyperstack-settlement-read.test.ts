/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A settlement's strict read, through the real Hyperstack client, the real
// namespace check and the real adapter, against a fake HTTP API: it makes no
// provider or namespace writes (a hub with no namespace binding yet is
// refused before any: no environment, claim key or binding is made), and a
// malformed but successful reply (a volume without a usable name) is
// refused, never taken as absent. (Reading the site settings may, as on
// every path, migrate a legacy plaintext secret setting; that is the
// settings layer's own write, not this read's: it is mocked here.)

const mockStore: Record<string, any[]> = {
  keypairs: [],
  environments: [],
  instances: [],
  volumes: [],
};
const mockRows = new Map<string, string>();
const mockWrites: string[] = [];
let mockNextId = 1;
// (a reply to return for the volume list instead of the store's)
let mockVolumesReply: any;

const FIELD_OF: Record<string, string> = {
  keypairs: "keypairs",
  environments: "environments",
  "virtual-machines": "instances",
  volumes: "volumes",
};

const mockHttp = {
  get: jest.fn(async (url: string, opts?: any) => {
    const key = url.replace(/^\/?core\//, "");
    const field = FIELD_OF[key];
    if (!field) throw new Error(`unexpected GET ${url}`);
    if (field === "volumes" && mockVolumesReply)
      return { data: mockVolumesReply };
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
    mockWrites.push(`POST ${url}`);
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
    mockWrites.push(`PUT ${url}`);
    throw new Error(`unexpected PUT ${url}`);
  }),
  delete: jest.fn(async (url: string) => {
    mockWrites.push(`DELETE ${url}`);
    throw new Error(`unexpected DELETE ${url}`);
  }),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockHttp },
}));
const mockSettingsReads = jest.fn();
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => {
    mockSettingsReads();
    return { compute_vm_hyperstack_namespace: "abcdef" };
  },
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    query: async (sql: string, params: any[]) => {
      if (sql.startsWith("SELECT")) {
        const value = mockRows.get(params[0]);
        return { rows: value == null ? [] : [{ value }] };
      }
      if (sql.startsWith("INSERT")) {
        mockWrites.push(`INSERT ${params[0]}`);
        if (mockRows.has(params[0])) return { rowCount: 0 };
        mockRows.set(params[0], params[1]);
        return { rowCount: 1 };
      }
      throw new Error(`unexpected query ${sql}`);
    },
  }),
}));
jest.mock("./hyperstack-catalog", () => ({
  ...jest.requireActual("./hyperstack-catalog"),
  getHyperstackComputeSettings: async () => {
    mockSettingsReads();
    return { apiKey: "synthetic-key", enabled: true };
  },
}));

import { hyperstackComputeProviderAdapter as adapter } from "./hyperstack";
import { providerComputeVolumeSettlementAbsent } from "../provider";
import { requireHyperstackNamespace } from "./hyperstack-namespace";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";

const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
afterAll(() => {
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
const absent = () => adapter.volumes!.settlementAbsent!(row);

beforeEach(() => {
  for (const field of Object.keys(mockStore)) mockStore[field] = [];
  mockRows.clear();
  mockWrites.length = 0;
  mockNextId = 1;
  mockVolumesReply = undefined;
  jest.clearAllMocks();
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-prod";
});

describe("no provider or namespace writes: no first-use setup", () => {
  it("a hub with no namespace binding yet: refused, no namespace binding or provider write", async () => {
    await expect(absent()).rejects.toThrow("no Hyperstack namespace binding");
    expect(mockWrites).toEqual([]);
    expect(mockRows.size).toBe(0);
  });

  it("the same through the generic settlement lookup (no shared context, which could set up the namespace)", async () => {
    await expect(providerComputeVolumeSettlementAbsent(row)).rejects.toThrow(
      "no Hyperstack namespace binding",
    );
    expect(mockWrites).toEqual([]);
    expect(mockRows.size).toBe(0);
  });

  it.each([
    ["no name", null],
    ["padded", " cocalc-vol-s"],
    ["upper case", "COCALC-VOL-S"],
  ])(
    "a target name that is %s: refused before reading settings or the provider",
    async (_what, name) => {
      mockSettingsReads.mockClear();
      await expect(
        providerComputeVolumeSettlementAbsent({
          ...row,
          provider_disk_id: name,
        }),
      ).rejects.toThrow("can't be proved absent");
      expect(mockSettingsReads).not.toHaveBeenCalled();
      expect(mockHttp.get).not.toHaveBeenCalled();
    },
  );

  it("(control) a hub already bound, with its claim: the read is made, and writes nothing", async () => {
    // (bound beforehand, as a hub's first ordinary use does)
    setHyperstackConfig({ apiKey: "synthetic-key" });
    await requireHyperstackNamespace();
    mockWrites.length = 0;
    await expect(absent()).resolves.toBe(true);
    mockStore.volumes.push({ id: mockNextId++, name: "cocalc-vol-s" });
    await expect(absent()).resolves.toBe(false);
    expect(mockWrites).toEqual([]);
  });
});

describe("a malformed but successful volume list: refused, never absent", () => {
  beforeEach(async () => {
    setHyperstackConfig({ apiKey: "synthetic-key" });
    await requireHyperstackNamespace();
  });

  it.each([
    ["no name", { id: 1 }],
    ["a null name", { id: 1, name: null }],
    ["a numeric name", { id: 1, name: 7 }],
    ["a whitespace-only name", { id: 1, name: "  " }],
  ])("a row with %s", async (_what, volume) => {
    mockVolumesReply = { status: true, count: 1, volumes: [volume] };
    await expect(absent()).rejects.toThrow("without a name");
  });

  it("(control) the same reply with a different, usable name: absent", async () => {
    mockVolumesReply = {
      status: true,
      count: 1,
      volumes: [{ id: 1, name: "cocalc-vol-other" }],
    };
    await expect(absent()).resolves.toBe(true);
  });
});

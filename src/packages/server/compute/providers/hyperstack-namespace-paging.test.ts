/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The namespace's first use and its claim check read COMPLETE lists: the
// real Hyperstack client against a fake HTTP API that pages as Hyperstack
// does (page, pageSize, count; unpaged, the VM list stops at 10), with the
// conflicting resource only on page 2.

const mockStore: Record<string, any[]> = {
  keypairs: [],
  environments: [],
  instances: [],
  volumes: [],
};
const mockRows = new Map<string, string>();
let mockNextId = 1;

const FIELD_OF: Record<string, string> = {
  keypairs: "keypairs",
  environments: "environments",
  "virtual-machines": "instances",
  volumes: "volumes",
};
function fieldFor(url: string): string {
  const key = url.replace(/^\/?core\//, "");
  const field = FIELD_OF[key];
  if (!field) throw new Error(`unexpected GET ${url}`);
  return field;
}

const mockHttp = {
  get: jest.fn(async (url: string, opts?: any) => {
    const field = fieldFor(url);
    const { page, pageSize, search } = opts?.params ?? {};
    let all = mockStore[field];
    if (search) all = all.filter((x) => `${x.name}`.includes(search));
    const size = pageSize ?? 10;
    const from = ((page ?? 1) - 1) * size;
    return {
      data: {
        status: true,
        [field]: all.slice(from, from + size),
        count: all.length,
        page: page ?? 1,
        page_size: size,
      },
    };
  }),
  post: jest.fn(async (url: string, body: any) => {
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
  put: jest.fn(),
  delete: jest.fn(),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockHttp },
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_hyperstack_namespace: "abcdef",
  }),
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
        if (mockRows.has(params[0])) return { rowCount: 0 };
        mockRows.set(params[0], params[1]);
        return { rowCount: 1 };
      }
      throw new Error(`unexpected query ${sql}`);
    },
  }),
}));

import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { requireHyperstackNamespace } from "./hyperstack-namespace";

const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
afterAll(() => {
  if (savedIdentity == null) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
  else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = savedIdentity;
});

// 100 unrelated resources: page 1 is full of them, so what follows is on
// page 2 (Hyperstack's unpaged VM list would show only 10)
function filler(field: string) {
  for (let i = 0; i < 100; i += 1)
    mockStore[field].push({
      id: mockNextId++,
      name: `unrelated-${field}-${i}`,
      environment: { name: `unrelated-env-${i}` },
    });
}

beforeEach(() => {
  for (const field of Object.keys(mockStore)) mockStore[field] = [];
  mockRows.clear();
  mockNextId = 1;
  mockHttp.get.mockClear();
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-prod";
  setHyperstackConfig({ apiKey: "synthetic-key" });
});

describe("a conflict on page 2", () => {
  it("another site's claim on page 2 of the key pairs: refused, nothing claimed or bound", async () => {
    filler("keypairs");
    mockStore.keypairs.push({
      id: mockNextId++,
      name: "cocalc-hs-abcdef-owner",
      environment: { name: "cocalc-hs-abcdef-claim" },
      public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${"7".repeat(64)}`,
    });
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "another site's claim",
    );
    expect(mockRows.size).toBe(0);
    expect(mockHttp.post).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a VM (beyond the 10 an unpaged read returns)",
      "instances",
      {
        name: "cocalc-vm-x",
        environment: { name: "cocalc-hs-abcdef-canada-1" },
      },
    ],
    ["an environment", "environments", { name: "cocalc-hs-abcdef-norway-1" }],
    [
      "a volume",
      "volumes",
      {
        name: "cocalc-vol-0123",
        environment: { name: "cocalc-hs-abcdef-canada-1" },
      },
    ],
  ])(
    "%s under the prefix on page 2: the namespace can't be claimed",
    async (_what, field, resource) => {
      filler(field);
      mockStore[field].push({ id: mockNextId++, ...resource });
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        "already holds",
      );
      expect(mockRows.size).toBe(0);
    },
  );

  it("(control) the same long lists with no conflict: claimed and bound", async () => {
    for (const field of Object.keys(mockStore)) filler(field);
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
    expect(mockRows.size).toBe(1);
    // (every list was read past its first page)
    const pages = mockHttp.get.mock.calls.map((c) => c[1]?.params?.page);
    expect(pages).toContain(2);
  });

  it("a key pair list that stops early (fewer than its count): refused, never taken as complete", async () => {
    filler("keypairs");
    const realGet = mockHttp.get.getMockImplementation()!;
    mockHttp.get.mockImplementation(async (url: string, opts?: any) => {
      const reply = await realGet(url, opts);
      if (/keypairs/.test(url) && opts?.params?.page === 2)
        reply.data.keypairs = [];
      return reply;
    });
    mockStore.keypairs.push({ id: mockNextId++, name: "x" });
    try {
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        "inconsistent",
      );
    } finally {
      mockHttp.get.mockImplementation(realGet);
    }
    expect(mockRows.size).toBe(0);
  });
});

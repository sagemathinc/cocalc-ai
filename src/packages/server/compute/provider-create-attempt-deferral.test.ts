/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A volume create's attempt is recorded only immediately before the create
// request itself, so an ensure that sends nothing (it defers, adopts, or
// finds the volume still pending) never moves the earlier attempt's window.
// Run through the generic ensure, the real Hyperstack adapter, managed-vm
// class, client and namespace check: only the HTTP API is fake (and the
// database's write of the attempt, which stamps the row with the clock).

const mockStore: Record<string, any[]> = {
  keypairs: [],
  environments: [],
  instances: [],
  volumes: [],
};
// (replies for the next volume list reads, in order, instead of the store)
const mockVolumeLists: any[][] = [];
const mockPosts: string[] = [];
let mockNextId = 1;
const mockRows = new Map<string, string>();
// the volume's row, as the database holds it
let mockRow: any;

const FIELD_OF: Record<string, string> = {
  keypairs: "keypairs",
  environments: "environments",
  "virtual-machines": "instances",
  volumes: "volumes",
};
function mockNotFound() {
  return Object.assign(new Error("not found"), {
    response: { status: 404, data: { status: false, message: "Not Found" } },
  });
}

const mockHttp = {
  get: jest.fn(async (url: string, opts?: any) => {
    const path = url.replace(/^\/?core\//, "");
    const byId = /^volumes\/(\d+)$/.exec(path);
    if (byId) {
      const found = mockStore.volumes.find((v) => v.id === Number(byId[1]));
      if (!found) throw mockNotFound();
      return { data: { status: true, volume: found } };
    }
    const field = FIELD_OF[path];
    if (!field) throw new Error(`unexpected GET ${url}`);
    const { page, pageSize, search } = opts?.params ?? {};
    let all =
      field === "volumes" && mockVolumeLists.length
        ? mockVolumeLists.shift()!
        : mockStore[field];
    if (search)
      all = all.filter((x) =>
        `${x.name}`.toLowerCase().includes(`${search}`.toLowerCase()),
      );
    const size = pageSize ?? 10;
    const from = ((page ?? 1) - 1) * size;
    return {
      data: {
        status: true,
        [field]: all.slice(from, from + size),
        count: all.length,
      },
    };
  }),
  post: jest.fn(async (url: string, body: any) => {
    const path = url.replace(/^\/?core\//, "");
    mockPosts.push(path);
    if (path === "keypairs") {
      const key = {
        id: mockNextId++,
        name: body.name,
        environment: { name: body.environment_name },
        public_key: body.public_key,
      };
      mockStore.keypairs.push(key);
      return { data: { status: true, keypair: key } };
    }
    if (path === "environments") {
      mockStore.environments.push({
        id: mockNextId++,
        name: body.name,
        region: body.region,
      });
      return { data: { status: true } };
    }
    if (path === "volumes") {
      const volume = {
        id: mockNextId++,
        name: body.name,
        size: body.size,
        status: "available",
        environment: { name: body.environment_name },
        attachments: [],
      };
      mockStore.volumes.push(volume);
      return { data: { status: true, volume } };
    }
    throw new Error(`unexpected POST ${url}`);
  }),
  put: jest.fn(async (url: string) => {
    throw new Error(`unexpected PUT ${url}`);
  }),
  delete: jest.fn(async (url: string) => {
    throw new Error(`unexpected DELETE ${url}`);
  }),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockHttp },
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_hyperstack_enabled: true,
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
jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({
    apiKey: "synthetic-key",
    enabled: true,
  }),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: async () => ({ environment: "production" }),
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  // (what the database write does: stamps the attempt with the clock)
  recordComputeVolumeCreateAttempt: async () => {
    mockRow = {
      ...mockRow,
      metadata: {
        ...mockRow.metadata,
        provider_create_attempt: {
          op: "create",
          at: new Date(Date.now()).toISOString(),
        },
      },
    };
    return true;
  },
  // (what the database write does: keeps the sighting on the row)
  recordComputeVolumeProviderSeen: async (_id: string, seen: any) => {
    mockRow = {
      ...mockRow,
      metadata: { ...mockRow.metadata, provider_seen: seen },
    };
    return true;
  },
}));

import { ensureProviderComputeVolume } from "./provider";
import {
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "./retryable-error";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { requireHyperstackNamespace } from "./providers/hyperstack-namespace";

const MINUTE = 60_000;
const start = Date.parse("2026-12-20T00:00:00Z");
let clock = start;
const at = (minutes: number) => {
  clock = start + minutes * MINUTE;
};
const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
afterAll(() => {
  if (savedIdentity == null) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
  else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = savedIdentity;
});

const ENVIRONMENT = "cocalc-hs-abcdef-canada-1";

beforeEach(async () => {
  for (const field of Object.keys(mockStore)) mockStore[field] = [];
  mockVolumeLists.length = 0;
  mockRows.clear();
  mockNextId = 1;
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-prod";
  // (this hub's namespace, bound as its first ordinary use does)
  setHyperstackConfig({ apiKey: "synthetic-key" });
  await requireHyperstackNamespace();
  mockPosts.length = 0;
  clock = start;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
  mockRow = {
    id: "vol-1",
    provider: "hyperstack",
    region: "CANADA-1",
    provider_disk_id: "cocalc-vol-d",
    desired_size_gb: 50,
    disk_type: "ssd",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    metadata: {},
  };
});
afterEach(() => jest.restoreAllMocks());

// (each ensure reads the row as it is now, as the worker does)
const ensure = async () =>
  await ensureProviderComputeVolume({ ...mockRow }).catch((err) => err);
const attemptAt = () => mockRow.metadata.provider_create_attempt?.at;
const creates = () => mockPosts.filter((p) => p === "volumes").length;

it("control: a fresh volume with no earlier attempt creates on its first ensure, the attempt recorded", async () => {
  at(0);
  const result = await ensure();
  expect(result).not.toBeInstanceOf(Error);
  expect(creates()).toBe(1);
  expect(attemptAt()).toBe(new Date(start).toISOString());
  // (the create's response is a sighting too, kept at once)
  expect(mockRow.metadata.provider_seen).toMatchObject({
    state: "available",
    name: "cocalc-vol-d",
  });
});

it("the cloud layer's own lookup finds the volume still creating: nothing sent, no attempt recorded", async () => {
  at(0);
  mockStore.volumes.push({
    id: 500,
    name: "cocalc-vol-d",
    size: 50,
    status: "creating",
    environment: { name: ENVIRONMENT },
    attachments: [],
  });
  // (the adapter's lookup sees nothing yet; the cloud layer's, just after,
  //  sees the volume, and its read by id says creating)
  mockVolumeLists.push([]);
  const err = await ensure();
  expect(err).toBeInstanceOf(RetryableComputeWorkError);
  expect(err.pending).toMatchObject({ state: "creating", op: "create" });
  expect(creates()).toBe(0);
  expect(attemptAt()).toBeUndefined();
  // (the sighting is kept as soon as it is listed)
  expect(mockRow.metadata.provider_seen).toMatchObject({
    state: "creating",
    id: "500",
  });
});

describe("an earlier create at minute 0 with no known outcome, and no volume found", () => {
  beforeEach(() => {
    mockRow.metadata = {
      provider_create_attempt: {
        op: "create",
        at: new Date(start).toISOString(),
      },
    };
  });

  it("a deferral sends nothing and leaves the attempt's time unchanged", async () => {
    for (const minute of [2, 5, 9]) {
      at(minute);
      const err = await ensure();
      expect(err).toBeInstanceOf(RetryableComputeWorkError);
      expect(err.pending).toMatchObject({
        state: UNKNOWN_CREATE_OUTCOME_STATE,
        op: "create",
      });
      expect(err.retryAt.valueOf()).toBe(start + 10 * MINUTE);
      expect(attemptAt()).toBe(new Date(start).toISOString());
    }
    expect(creates()).toBe(0);
  });

  it("deferred at minute 2, then a retry after the window creates exactly once", async () => {
    at(2);
    expect(await ensure()).toBeInstanceOf(RetryableComputeWorkError);
    at(10);
    const result = await ensure();
    expect(result).not.toBeInstanceOf(Error);
    expect(creates()).toBe(1);
    // (the new create's own attempt, recorded as it was sent)
    expect(attemptAt()).toBe(new Date(start + 10 * MINUTE).toISOString());
  });
});

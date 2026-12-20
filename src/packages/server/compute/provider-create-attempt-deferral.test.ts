/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A deferred create must not move its own window: the attempt is recorded
// only immediately before a create is sent. Run through the generic ensure
// and the real Hyperstack adapter (its client mocked), on a simulated clock:
// an earlier create with no known outcome and no volume found defers until
// its window ends, then creates exactly once.

const mockCreates: any[] = [];
let mockVolumes: any[] = [];
// the volume's row, as the database holds it
let mockRow: any;

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ compute_vm_hyperstack_enabled: true }),
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  // (what the database write does: stamps the attempt with the current time)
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
}));
jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  class HyperstackManagedVmCloud {
    async createVolume(opts: any) {
      mockCreates.push(opts);
      return {
        id: 99,
        name: opts.name,
        size: opts.size_gb,
        status: "available",
        environment: { name: "cocalc-hs-abcdef-canada-1" },
        attachments: [],
      };
    }
  }
  return { ...actual, HyperstackManagedVmCloud };
});
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  searchVolumes: async () => mockVolumes,
  getVolume: async () => {
    throw Object.assign(new Error("not found"), { status: 404 });
  },
  getVirtualMachines: async () => [],
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: async () => ({ environment: "production" }),
}));
jest.mock("./providers/hyperstack-namespace", () => ({
  ...jest.requireActual("./providers/hyperstack-namespace"),
  requireHyperstackNamespace: async () => ({
    namespace: "abcdef",
    prefix: "cocalc-hs-abcdef",
  }),
}));
jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({ apiKey: "k", enabled: true }),
}));

import { ensureProviderComputeVolume } from "./provider";
import {
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "./retryable-error";

const MINUTE = 60_000;
const start = Date.parse("2026-12-20T00:00:00Z");
let clock = start;
const at = (minutes: number) => {
  clock = start + minutes * MINUTE;
};

beforeEach(() => {
  jest.spyOn(Date, "now").mockImplementation(() => clock);
  mockCreates.length = 0;
  mockVolumes = [];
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

it("control: a fresh volume with no earlier attempt creates on its first ensure", async () => {
  at(0);
  const result = await ensure();
  expect(result).not.toBeInstanceOf(Error);
  expect(mockCreates).toHaveLength(1);
  expect(attemptAt()).toBe(new Date(start).toISOString());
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
    expect(mockCreates).toEqual([]);
  });

  it("deferred at minute 2, then a retry after the window creates exactly once", async () => {
    at(2);
    expect(await ensure()).toBeInstanceOf(RetryableComputeWorkError);
    at(10);
    const result = await ensure();
    expect(result).not.toBeInstanceOf(Error);
    expect(mockCreates).toHaveLength(1);
    // (the new create's own attempt, recorded as it was sent)
    expect(attemptAt()).toBe(new Date(start + 10 * MINUTE).toISOString());
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A failed Nebius create or start says why: the operation's status code,
// message and details, not "Operation … failed: " (a pilot's L40S start).
// No capacity and quotas stop the VM with that reason instead of retrying,
// and the Capacity Advisor reporting none refuses a start before creating.

let mockCreateError: unknown;
let mockAdvice: any[] = [];
const mockCreates: any[] = [];

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/cloud/nebius-credentials", () => ({
  getNebiusRegionKeys: () => ["eu-north1"],
}));
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: async () => ({ creds: { parentId: "project-1" } }),
}));
jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  class NebiusProvider {
    async createHost(spec: any) {
      mockCreates.push(spec);
      if (mockCreateError) throw mockCreateError;
      return { provider: "nebius", instance_id: "computeinstance-1" };
    }
    async startHost() {
      if (mockCreateError) throw mockCreateError;
    }
    async listCapacityAdvice() {
      return mockAdvice;
    }
  }
  return { ...actual, NebiusProvider };
});

import { isComputeCapacityError, isComputeQuotaError } from "./types";
import {
  describedNebiusError,
  isNebiusNoCapacityError,
  nebiusErrorReason,
} from "./nebius-errors";
import {
  nebiusAdvisedNoCapacity,
  nebiusComputeProviderAdapter as adapter,
  resetNebiusCapacityCacheForTesting,
} from "./nebius";

/** The SDK's OperationError, as it is shaped. */
function operationError(status: {
  code: number;
  message?: string;
  serviceErrors?: any[];
}) {
  const err: any = new Error(
    `Operation computeoperation-e00abc failed: ${status.message ?? ""}`,
  );
  err.name = "OperationError";
  err.operation = { id: () => "computeoperation-e00abc" };
  err.code = status.code;
  err.status = { code: status.code, message: status.message ?? "" };
  err.serviceErrors = status.serviceErrors ?? [];
  return err;
}

const notEnough = {
  service: "compute",
  code: "NotEnoughResources",
  details: {
    $case: "notEnoughResources",
    notEnoughResources: {
      violations: [
        {
          resourceType: "gpu-l40s",
          requested: "1",
          message: "no free hosts in eu-north1",
        },
      ],
    },
  },
};
const quotaFailure = {
  service: "compute",
  code: "QuotaFailure",
  details: {
    $case: "quotaFailure",
    quotaFailure: {
      violations: [
        {
          quota: "compute.instance.gpu.l40s",
          requested: "1",
          limit: "0",
          message: "",
        },
      ],
    },
  },
};

const spec = {
  name: "cocalc-vm-x",
  region: "eu-north1",
  pricing_model: "on_demand",
  metadata: { machine_type: "1gpu-8vcpu-32gb", platform: "gpu-l40s-d" },
} as any;
const creds = { parentId: "project-1" } as any;

beforeEach(() => {
  mockCreateError = undefined;
  mockAdvice = [];
  mockCreates.length = 0;
  resetNebiusCapacityCacheForTesting();
});

describe("the reason of a failed Nebius operation", () => {
  it("an empty status message still says the code", () => {
    const err = operationError({ code: 13 });
    expect(nebiusErrorReason(err)).toBe("INTERNAL");
    expect((describedNebiusError(err) as Error).message).toBe(
      "Nebius operation computeoperation-e00abc failed: INTERNAL",
    );
  });

  it("includes the message and the decoded details", () => {
    const err = operationError({
      code: 8,
      message: "resources exhausted",
      serviceErrors: [notEnough],
    });
    expect((describedNebiusError(err) as Error).message).toBe(
      "Nebius operation computeoperation-e00abc failed: RESOURCE_EXHAUSTED: resources exhausted: compute NotEnoughResources: not enough resources: gpu-l40s requested 1: no free hosts in eu-north1",
    );
    expect((describedNebiusError(err) as any).cause).toBe(err);
  });

  it("(control) anything else is left as it is", () => {
    const plain = new Error("socket hang up");
    expect(describedNebiusError(plain)).toBe(plain);
    expect(nebiusErrorReason(plain)).toBeUndefined();
  });

  it("classifies no capacity, but not a quota of ours", () => {
    expect(isNebiusNoCapacityError(operationError({ code: 8 }))).toBe(true);
    expect(
      isNebiusNoCapacityError(
        operationError({ code: 9, serviceErrors: [notEnough] }),
      ),
    ).toBe(true);
    expect(
      isNebiusNoCapacityError(
        operationError({ code: 8, serviceErrors: [quotaFailure] }),
      ),
    ).toBe(false);
    expect(isNebiusNoCapacityError(operationError({ code: 13 }))).toBe(false);
    expect(isNebiusNoCapacityError(new Error("not enough resources"))).toBe(
      true,
    );
  });
});

describe("a Nebius create or start that fails", () => {
  it("for no capacity is a ComputeCapacityError with the reason", async () => {
    mockCreateError = operationError({ code: 8, serviceErrors: [notEnough] });
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(isComputeQuotaError(err)).toBe(false);
    expect(err.message).toMatch(
      /^no capacity in Nebius eu-north1 for 1gpu-8vcpu-32gb right now \(RESOURCE_EXHAUSTED: .*no free hosts/,
    );
  });

  it("for a quota whose name is only in the details is a quota error", async () => {
    mockCreateError = operationError({
      code: 8,
      serviceErrors: [quotaFailure],
    });
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeQuotaError(err)).toBe(true);
    expect(err.quota).toBe("compute.instance.gpu.l40s");
  });

  it("for anything else says why, instead of an empty message", async () => {
    mockCreateError = operationError({ code: 13 });
    const err = await adapter.cloud
      .startHost(
        {
          instance_id: "computeinstance-1",
          zone: "eu-north1",
          metadata: {},
        } as any,
        creds,
      )
      .catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(false);
    expect(err.message).toBe(
      "Nebius operation computeoperation-e00abc failed: INTERNAL",
    );
  });
});

describe("the Capacity Advisor before a create", () => {
  const advice = (on_demand: any, extra: any = {}) => ({
    region: "eu-north1",
    fabric: "fabric-1",
    platform: "gpu-l40s-d",
    machine_type: "1gpu-8vcpu-32gb",
    on_demand,
    ...extra,
  });
  const none = {
    available: 0,
    limit: 32,
    availability_level: "low",
    data_state: "fresh",
  };

  it("refuses when fresh advice reports none available, creating nothing", async () => {
    mockAdvice = [advice(none)];
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toBe(
      "no capacity in Nebius eu-north1 for 1gpu-8vcpu-32gb right now (Nebius Capacity Advisor reports none available)",
    );
    expect(mockCreates).toHaveLength(0);
  });

  it.each([
    ["some available", [advice({ ...none, available: 2 })]],
    ["stale advice", [advice({ ...none, data_state: "stale" })]],
    [
      "another fabric has some",
      [advice(none), advice({ ...none, available: 1 }, { fabric: "f2" })],
    ],
    ["another platform has none", [advice(none, { platform: "gpu-h100" })]],
    ["no advice", []],
  ])("(control) creates with %s", async (_label, entries) => {
    mockAdvice = entries;
    await adapter.cloud.createHost(spec, creds);
    expect(mockCreates).toHaveLength(1);
  });

  it("reads the advice for the pricing model, and a reached limit", () => {
    const want = {
      region: "eu-north1",
      machine_type: "1gpu-8vcpu-32gb",
      pricing_model: "spot" as const,
    };
    expect(nebiusAdvisedNoCapacity([advice(none)], want)).toBeUndefined();
    expect(
      nebiusAdvisedNoCapacity(
        [
          advice(undefined, {
            spot: {
              ...none,
              available: 3,
              availability_level: "limit_reached",
            },
          }),
        ],
        want,
      ),
    ).toMatch(/none available/);
  });
});

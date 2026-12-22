/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A RunPod pod create that can't have its machine now is no capacity (the
// VM stops with the reason), whether RunPod's stock says so before the
// create or RunPod refuses the create.

let mockCreateError: any;
let mockMachine: any;
const mockFinds: any[] = [];
const mockCreates: any[] = [];

jest.mock("@cocalc/cloud/runpod/managed-vm", () => {
  const actual = jest.requireActual("@cocalc/cloud/runpod/managed-vm");
  class RunpodManagedVmCloud {
    async createHost(spec: any) {
      mockCreates.push(spec);
      if (mockCreateError) throw mockCreateError;
      return { provider: "runpod", instance_id: "pod-1" };
    }
  }
  return { ...actual, RunpodManagedVmCloud };
});
jest.mock("./runpod-catalog", () => ({
  ...jest.requireActual("./runpod-catalog"),
  findRunpodMachine: async (...args: any[]) => {
    mockFinds.push(args);
    return mockMachine;
  },
}));

import {
  isRunpodCapacityRefusal,
  runpodComputeProviderAdapter,
} from "./runpod";
import { isComputeCapacityError } from "./types";

const spec = {
  name: "cocalc-vm-x",
  region: "EUR-IS-1",
  metadata: { machine_type: "rtx-a4000-x1" },
} as any;
const creds = { apiKey: "k" } as any;
const cloud = runpodComputeProviderAdapter.cloud;

beforeEach(() => {
  mockCreateError = undefined;
  mockMachine = undefined;
  mockFinds.length = 0;
  mockCreates.length = 0;
});

describe("RunPod capacity", () => {
  it.each([
    "This machine is not available right now",
    "The requested GPU type is currently unavailable in this data center",
    "There are no longer any instances available with the requested specifications",
  ])("classifies %p as no capacity", (message) => {
    expect(
      isRunpodCapacityRefusal(
        Object.assign(new Error(message), { status: 400 }),
      ),
    ).toBe(true);
  });

  it("(control) other refusals are not capacity", () => {
    expect(
      isRunpodCapacityRefusal(
        Object.assign(new Error("image is not available"), { status: 400 }),
      ),
    ).toBe(false);
    expect(
      isRunpodCapacityRefusal(
        Object.assign(new Error("machine not available"), { status: 401 }),
      ),
    ).toBe(false);
  });

  it("a machine RunPod reports none of now (read live) fails before creating", async () => {
    mockMachine = { name: "rtx-a4000-x1", region: "EUR-IS-1", in_stock: false };
    const err = await cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toBe(
      "no capacity in RunPod EUR-IS-1 for rtx-a4000-x1 right now (RunPod reports none available)",
    );
    expect(mockFinds).toEqual([["rtx-a4000-x1", "EUR-IS-1", { fresh: true }]]);
    expect(mockCreates).toHaveLength(0);
  });

  it("a refused create is no capacity, with what RunPod said", async () => {
    mockMachine = { in_stock: true };
    mockCreateError = Object.assign(
      new Error("This machine is not available"),
      { status: 400 },
    );
    const err = await cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toMatch(/\(This machine is not available\)$/);
  });

  it("(control) creates when in stock, and passes other errors through", async () => {
    mockMachine = { in_stock: true };
    await cloud.createHost(spec, creds);
    expect(mockCreates).toHaveLength(1);
    mockCreateError = Object.assign(new Error("invalid api key"), {
      status: 401,
    });
    await expect(cloud.createHost(spec, creds)).rejects.toThrow(
      "invalid api key",
    );
  });
});

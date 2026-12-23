/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An instance that Nebius itself reports in error, and that can't be stopped, is
// deleted if it is to be deleted anyway: otherwise it would stay, and be charged, for
// good. In every other case the error of the stop is thrown and nothing is deleted.
// (The real adapters; only the providers' API clients are faked.)

const api = { get: jest.fn(), stop: jest.fn(), delete: jest.fn() };
const wait = jest.fn();

jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: class {
    readonly instances = api;
    async [Symbol.asyncDispose]() {}
  },
}));
jest.mock("@google-cloud/compute", () => ({
  InstancesClient: jest.fn(() => api),
}));
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: jest.fn(async () => ({
    creds: { parentId: "project-1" },
  })),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({
    environment: "development",
    gcp_service_account_json: '{"project_id": "project-1"}',
  })),
}));

import {
  stopOrphanProviderComputeInstance,
  stopProviderComputeVm,
} from "./provider";
import { managedComputeVmProviderName } from "./resource-names";
import type { ComputeVmRow } from "./types";

const error = (message: string, fields = {}) =>
  Object.assign(new Error(message), fields);
const refused = error("the instance is in a failed state", { code: 9 });
const gone = error("x", { code: 5 });
const instance = (name: string, reconciling = false) => ({
  status: { state: { name }, reconciling },
});

const place = { provider: "nebius", region: "eu-north1", zone: null };
const vm = {
  ...place,
  provider_instance_id: "id-own",
  metadata: { provider_instance_name: "cocalc-box" },
} as unknown as ComputeVmRow;
const leftover = () =>
  ({
    ...place,
    resource_id: "id-own",
    resource_name: managedComputeVmProviderName("a".repeat(32), "development"),
  }) as any;

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
beforeEach(() => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "test-1";
  for (const mock of [api.get, api.stop, api.delete, wait]) mock.mockReset();
  api.stop.mockRejectedValue(refused);
  api.delete.mockResolvedValue({ wait });
});
afterEach(() => {
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

const deleteInError = { deleteInError: true };

it("is deleted after a stop that failed, and then it must be gone", async () => {
  const steps: string[] = [];
  api.stop.mockImplementation(async () => {
    steps.push("stop");
    throw refused;
  });
  api.get.mockImplementation(async () => {
    steps.push("get");
    if (steps.includes("deleted")) throw gone;
    return instance("ERROR");
  });
  api.delete.mockImplementation(async () => {
    steps.push("delete");
    return { wait: async () => steps.push("deleted") };
  });
  await stopProviderComputeVm(vm, deleteInError);
  expect(steps).toEqual(["stop", "get", "delete", "deleted", "get"]);

  steps.length = 0;
  expect(
    await stopOrphanProviderComputeInstance(leftover(), deleteInError),
  ).toBe(true);
  expect(steps).toEqual(["stop", "get", "delete", "deleted", "get"]);
});

it("isn't deleted by an ordinary stop", async () => {
  api.get.mockResolvedValue(instance("ERROR"));
  await expect(stopProviderComputeVm(vm)).rejects.toBe(refused);
  await expect(stopOrphanProviderComputeInstance(leftover())).rejects.toBe(
    refused,
  );
  await expect(
    stopOrphanProviderComputeInstance(leftover(), { deleteInError: false }),
  ).rejects.toBe(refused);
  expect(api.delete).not.toHaveBeenCalled();
});

it.each<[string, any]>([
  ["runs", instance("RUNNING")],
  ["is stopping", instance("STOPPING")],
  ["is still being worked on", instance("ERROR", true)],
  ["has no state", {}],
  ["has a state that isn't known", instance("SOMETHING_NEW")],
])("isn't deleted if it %s", async (_, answer) => {
  api.get.mockResolvedValue(answer);
  await expect(stopProviderComputeVm(vm, deleteInError)).rejects.toBe(refused);
  expect(api.delete).not.toHaveBeenCalled();
});

it("isn't deleted if it can't be read", async () => {
  api.get.mockRejectedValue(error("not found", { code: 14 }));
  await expect(stopProviderComputeVm(vm, deleteInError)).rejects.toBe(refused);
  expect(api.delete).not.toHaveBeenCalled();
});

it.each(["REPAIRING", "SUSPENDED", "RUNNING"])(
  "isn't deleted at Google, whose %s isn't such an error",
  async (status) => {
    api.get.mockResolvedValue([{ name: "id-own", status }]);
    const gcp = { ...vm, provider: "gcp", zone: "us-west1-a" } as ComputeVmRow;
    await expect(stopProviderComputeVm(gcp, deleteInError)).rejects.toBe(
      refused,
    );
    expect(api.delete).not.toHaveBeenCalled();
  },
);

it("has no need for it if the stop succeeds, or it has stopped or is gone", async () => {
  for (const read of [
    () => api.stop.mockResolvedValueOnce({ wait }),
    () => api.get.mockResolvedValueOnce(instance("STOPPED")),
    () => api.get.mockRejectedValueOnce(gone),
  ]) {
    read();
    expect(
      await stopOrphanProviderComputeInstance(leftover(), deleteInError),
    ).toBe(false);
  }
  expect(api.delete).not.toHaveBeenCalled();
});

describe("a delete that isn't confirmed is an error", () => {
  const unavailable = error("not found upstream", { code: 14 });

  it.each<[string, () => void]>([
    ["refused", () => api.delete.mockRejectedValue(gone)],
    ["accepted", () => {}],
    ["its operation isn't found", () => wait.mockRejectedValue(gone)],
    ["not found by its text", () => wait.mockRejectedValue(unavailable)],
  ])("the instance still exists: %s", async (_, setup) => {
    setup();
    for (const state of ["ERROR", "DELETING", "STOPPED"]) {
      api.get
        .mockResolvedValueOnce(instance("ERROR"))
        .mockResolvedValueOnce(instance(state));
      await expect(stopProviderComputeVm(vm, deleteInError)).rejects.toThrow(
        "still exists",
      );
    }
  });

  it("the instance can't be read", async () => {
    api.get
      .mockResolvedValueOnce(instance("ERROR"))
      .mockRejectedValueOnce(unavailable);
    await expect(stopProviderComputeVm(vm, deleteInError)).rejects.toBe(
      unavailable,
    );
  });

  it("the delete fails", async () => {
    const denied = error("no permission", { code: 7 });
    api.get.mockResolvedValue(instance("ERROR"));
    api.delete.mockRejectedValue(denied);
    await expect(stopProviderComputeVm(vm, deleteInError)).rejects.toBe(denied);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Only the provider's own "it doesn't exist", about the VM itself, means that it is
// gone, and only its own refusal that it was stopped already. Any other error must
// reach the worker, which tries again: a VM that runs would otherwise count as
// stopped or missing.

jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: jest.fn(async () => ({
    creds: { parentId: "project-1" },
  })),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({ environment: "development" })),
}));

import {
  inspectProviderComputeVm,
  isProviderNotFound,
  stopOrphanProviderComputeInstance,
  stopProviderComputeVm,
} from "./provider";
import { getComputeProviderAdapter } from "./providers";
import { managedComputeVmProviderName } from "./resource-names";
import type { ComputeVmRow } from "./types";

const vm = {
  provider: "nebius",
  region: "eu-north1",
  zone: null,
  provider_instance_id: "id-own",
  metadata: { provider_instance_name: "cocalc-box" },
} as unknown as ComputeVmRow;

const error = (message: string, fields = {}) =>
  Object.assign(new Error(message), fields);

// as the clients of the providers make them
const gone: [string, Error][] = [
  ["gRPC", error("the instance is gone", { code: 5 })],
  ["HTTP", error("no such VM", { response: { status: 404 } })],
  ["HTTP, text only", error("Request failed with status code 404")],
  ["Google", error("The resource 'x' was not found", { code: 5 })],
  ["gRPC, text only", error("5 NOT_FOUND: x")],
  ["JSON", error('{"error": {"code": 404, "message": "no such VM"}}')],
];
const passing: [string, Error][] = [
  ...[500, 502, 503, 504].map((status): [string, Error] => [
    `HTTP ${status}`,
    error(`Request failed with status code ${status}`, {
      code: "ERR_BAD_RESPONSE",
      response: { status },
    }),
  ]),
  [
    "login service",
    error("Request failed with status code 503", { status: 503 }),
  ],
  ["503, text only", error("Request failed with status code 503")],
  ["gRPC", error("5 seconds passed without an answer", { code: 14 })],
  ["a name with 404", error("quota exceeded for cocalc-vm-1a404b7c")],
  ["503 of a proxy", error("503: upstream not found", { status: 503 })],
  [
    "a service account that is gone",
    error("invalid_grant: Invalid grant: account not found", {
      code: "400",
      status: 400,
    }),
  ],
  ["no permission", error("not found, or no access", { code: 7 })],
];

afterEach(() => jest.restoreAllMocks());

it.each(gone)("it doesn't exist: %s", (_, err) => {
  expect(isProviderNotFound(err)).toBe(true);
});

it.each(passing)("nothing is known about it: %s", async (_, err) => {
  expect(isProviderNotFound(err)).toBe(false);

  const { cloud } = getComputeProviderAdapter(vm.provider);
  jest.spyOn(cloud, "stopHost").mockRejectedValue(err);
  jest.spyOn(cloud, "getStatus").mockRejectedValue(err);
  jest.spyOn(cloud, "getInstance").mockRejectedValue(err);
  await expect(stopProviderComputeVm(vm)).rejects.toBe(err);
  await expect(inspectProviderComputeVm(vm)).rejects.toBe(err);
});

it("a VM that is gone: missing, and nothing to stop", async () => {
  const { cloud } = getComputeProviderAdapter(vm.provider);
  const err = error("x", { code: 5 });
  jest.spyOn(cloud, "stopHost").mockRejectedValue(err);
  jest.spyOn(cloud, "getStatus").mockRejectedValue(err);
  jest.spyOn(cloud, "getInstance").mockRejectedValue(err);
  await expect(stopProviderComputeVm(vm)).resolves.toBeUndefined();
  await expect(inspectProviderComputeVm(vm)).resolves.toEqual({
    status: "missing",
    instance: undefined,
  });
});

it.each<[string, Error]>([
  ["gRPC", error("subnetwork x", { code: 5 })],
  ["HTTP", error("The resource 'x' was not found", { status: 404 })],
  ["text only", error("security group not found")],
])("a VM that runs isn't missing if its network is: %s", async (_, err) => {
  const adapter = getComputeProviderAdapter(vm.provider);
  const instance = { instance_id: "id-own" };
  jest.spyOn(adapter.cloud, "getStatus").mockResolvedValue("running");
  jest.spyOn(adapter.cloud, "getInstance").mockResolvedValue(instance);
  const subnetwork = jest
    .spyOn(adapter, "resolveSubnetwork")
    .mockResolvedValue(undefined as any);
  const security = jest
    .spyOn(adapter, "assertInstanceSecurity")
    .mockResolvedValue(undefined as any);
  await expect(inspectProviderComputeVm(vm)).resolves.toEqual({
    status: "running",
    instance,
  });
  security.mockRejectedValue(err);
  await expect(inspectProviderComputeVm(vm)).rejects.toBe(err);
  security.mockResolvedValue(undefined as any);
  subnetwork.mockRejectedValue(err);
  await expect(inspectProviderComputeVm(vm)).rejects.toBe(err);
});

describe("a stop that fails", () => {
  const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  beforeEach(() => {
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "test-1";
  });
  afterEach(() => {
    if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
  });

  /** what each of the two throws */
  const stops = async (err: Error) => {
    const { cloud } = getComputeProviderAdapter(vm.provider);
    jest.spyOn(cloud, "stopHost").mockRejectedValue(err);
    const leftover = {
      provider: vm.provider,
      resource_id: "id-left",
      resource_name: managedComputeVmProviderName(
        "a".repeat(32),
        "development",
      ),
      region: "eu-north1",
    } as any;
    return await Promise.all(
      [
        stopProviderComputeVm(vm),
        stopOrphanProviderComputeInstance(leftover),
      ].map((stop) => stop.catch((thrown) => thrown)),
    );
  };

  it.each<[string, Error]>([
    ["HTTP 400", error("VM is already stopped", { status: 400 })],
    ["HTTP 409", error("VM is not running", { response: { status: 409 } })],
    ["HTTP 412", error("VM is not running", { status: 412 })],
    ["gRPC 9", error("instance is TERMINATED", { code: 9 })],
    ["Google's 400", error("instance is not running", { code: 3 })],
    ["Google's 409", error("instance is not running", { code: 10 })],
  ])("it was stopped already: %s", async (_, err) => {
    expect(await stops(err)).toEqual([undefined, undefined]);
  });

  it.each<[string, Error]>([
    ["a connection that broke", error("terminated")],
    ["without a code", error("Connection terminated unexpectedly")],
    ["a server error", error("backend is not running", { status: 503 })],
    ["gRPC 14", error("upstream terminated", { code: 14 })],
    ["another refusal", error("quota exceeded", { status: 409 })],
  ])("it may still run: %s", async (_, err) => {
    const thrown = await stops(err);
    expect(thrown[0]).toBe(err);
    expect(thrown[1]).toBe(err);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Only the provider's own "it doesn't exist" means that a VM is gone. An error that
// passes (500, 503, ...), or one with such a number in a name, must reach the worker,
// which tries again: a VM that runs would otherwise count as stopped or missing.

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
  stopProviderComputeVm,
} from "./provider";
import { getComputeProviderAdapter } from "./providers";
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

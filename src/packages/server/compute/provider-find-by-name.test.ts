/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The lookup that resolves a create whose instance id was never confirmed:
// the id of the one instance with exactly the VM's instance name.

let listed: { instance_id: string; name: string }[] = [];
const listInstances = jest.fn(async () => listed);

jest.mock("./providers", () => ({
  ...jest.requireActual("./providers"),
  getComputeProviderAdapter: () => ({
    getContext: async () => ({ config: {}, creds: { region: "r" } }),
    cloud: { listInstances },
  }),
}));

import { findProviderComputeInstanceIdByName } from "./provider";
import type { ComputeVmRow } from "./types";

const vm = {
  provider: "nebius",
  region: "eu-north1",
  provider_instance_id: "id-of-previous-generation",
  metadata: { provider_instance_name: "cocalc-box" },
} as unknown as ComputeVmRow;

beforeEach(() => {
  listed = [];
  listInstances.mockClear();
});

it("finds the instance by its exact name, not by the previous id", async () => {
  listed = [
    { instance_id: "id-2", name: "cocalc-box-2" },
    { instance_id: "id-new", name: "cocalc-box" },
  ];
  await expect(findProviderComputeInstanceIdByName(vm)).resolves.toBe("id-new");
  expect(listInstances).toHaveBeenCalledWith(
    { region: "r" },
    // (a listing that cannot see its scope fails, never lists nothing)
    { namePrefix: "cocalc-box", strict: true },
  );
});

it("no instance of the name: undefined", async () => {
  listed = [{ instance_id: "id-2", name: "cocalc-box-2" }];
  await expect(
    findProviderComputeInstanceIdByName(vm),
  ).resolves.toBeUndefined();
});

it("two instances of the name: an error, never a guess", async () => {
  listed = [
    { instance_id: "id-a", name: "cocalc-box" },
    { instance_id: "id-b", name: "cocalc-box" },
  ];
  await expect(findProviderComputeInstanceIdByName(vm)).rejects.toThrow(
    "2 provider instances are named 'cocalc-box'",
  );
});

it("a provider that cannot be asked: the error propagates", async () => {
  listInstances.mockRejectedValueOnce(new Error("provider API unavailable"));
  await expect(findProviderComputeInstanceIdByName(vm)).rejects.toThrow(
    "provider API unavailable",
  );
});

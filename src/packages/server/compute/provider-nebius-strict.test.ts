/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The real Nebius adapter and cloud provider (only the Nebius API client is
// faked) give strict evidence for "none" and "gone": a listed instance with
// the VM's name but no id is a failure, never "no instance", and only the
// API's typed NOT_FOUND status makes an instance gone, whatever an error's
// text says.

const list = jest.fn();
const get = jest.fn();

jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: class {
    readonly instances = { list, get };
    constructor(private creds: any) {}
    parentId() {
      return this.creds.parentId;
    }
    async [Symbol.asyncDispose]() {}
  },
}));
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
  findProviderComputeInstanceIdByName,
  providerComputeInstanceExists,
} from "./provider";
import type { ComputeVmRow } from "./types";

const vm = {
  provider: "nebius",
  region: "eu-north1",
  zone: null,
  provider_instance_id: "id-own",
  metadata: { provider_instance_name: "cocalc-box" },
} as unknown as ComputeVmRow;
const scope = { region: "eu-north1", zone: null, account: "project-1" };

beforeEach(() => {
  list.mockReset();
  get.mockReset();
});

it("a listed instance with the VM's name and no id: a failure, not 'none'", async () => {
  list.mockResolvedValue({ items: [{ metadata: { name: "cocalc-box" } }] });
  await expect(findProviderComputeInstanceIdByName(vm, scope)).rejects.toThrow(
    "listed without an id",
  );
});

it("an error that says 'not found' under another status: unknown, never gone", async () => {
  get.mockRejectedValue(
    Object.assign(new Error("route not found upstream"), { code: 14 }),
  );
  await expect(
    providerComputeInstanceExists(vm, { ...scope, instance_id: "id-extra" }),
  ).rejects.toThrow("route not found upstream");
});

it("the typed NOT_FOUND status: gone", async () => {
  get.mockRejectedValue(Object.assign(new Error("x"), { code: 5 }));
  await expect(
    providerComputeInstanceExists(vm, { ...scope, instance_id: "id-extra" }),
  ).resolves.toBe(false);
});

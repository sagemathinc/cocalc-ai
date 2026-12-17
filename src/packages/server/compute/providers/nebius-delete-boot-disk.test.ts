/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a cloud /home VM's boot disk on Nebius (its stop, a given-up
// start, a move's old region): an instance left with the VM's name (a start
// given up before its id was recorded) would hold the disk, so it is deleted
// first; then the disk by id and by name, and none may be left.

const calls: string[] = [];
let instances: any[] = [];
let diskLeft = false;

jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  class NebiusProvider {
    async listInstances(_creds: any, opts: any) {
      calls.push(`list ${opts?.namePrefix}`);
      return instances.filter((i) => i.name.startsWith(opts?.namePrefix));
    }
    async deleteInstanceOnly(runtime: any) {
      calls.push(`delete instance ${runtime.instance_id}`);
    }
    async deleteDiskById(id: string) {
      calls.push(`delete disk id ${id}`);
    }
    async deletePersistentDisk({ name }: any) {
      calls.push(`delete disk name ${name}`);
    }
    async inspectPersistentDisk() {
      return diskLeft ? { name: "x" } : undefined;
    }
  }
  return { ...actual, NebiusProvider };
});

import { nebiusComputeProviderAdapter } from "./nebius";

const vm: any = {
  id: "11111111-1111-4111-8111-111111111111",
  provider: "nebius",
  region: "eu-north1",
  zone: null,
  machine_type: "8vcpu-32gb",
  provider_instance_id: "cocalc-test-vm-1",
  boot_disk_id: "cocalc-test-vm-1-boot",
  ssh_user: "user",
  metadata: {
    cloud_home: true,
    provider_instance_name: "cocalc-test-vm-1",
    runtime: { diskIds: { boot: "computedisk-e00boot" } },
  },
};

beforeEach(() => {
  calls.length = 0;
  instances = [];
  diskLeft = false;
});

describe("the Nebius boot disk delete", () => {
  it("deletes an instance of the VM's exact name first, then the disk", async () => {
    instances = [
      { instance_id: "computeinstance-left", name: "cocalc-test-vm-1" },
      { instance_id: "computeinstance-other", name: "cocalc-test-vm-10" },
    ];
    await nebiusComputeProviderAdapter.deleteBootDisk!(vm, {});
    expect(calls).toEqual([
      "list cocalc-test-vm-1",
      "delete instance computeinstance-left",
      "delete disk id computedisk-e00boot",
      "delete disk name cocalc-test-vm-1-boot",
    ]);
  });

  it("throws while a disk of that name is left", async () => {
    diskLeft = true;
    await expect(
      nebiusComputeProviderAdapter.deleteBootDisk!(vm, {}),
    ).rejects.toThrow("Nebius boot disk 'cocalc-test-vm-1-boot' still exists");
  });
});

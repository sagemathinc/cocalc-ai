/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  managedComputeVmProviderName,
  managedComputeVmProviderPrefix,
  managedComputeVmResourceBelongsToEnvironment,
  managedComputeVolumeProviderName,
  managedComputeVolumeResourceBelongsToEnvironment,
  computeResourceIsOwned,
  computeVmDnsLabelPrefix,
  computeVmDnsLabelIsOwned,
} from "./resource-names";

const ID = "12345678-1234-4abc-9def-123456789abc";
const originalDeployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
const originalBay = process.env.COCALC_BAY_ID;
beforeEach(() => {
  delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
});
afterEach(() => {
  if (originalDeployment == null)
    delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = originalDeployment;
  if (originalBay == null) delete process.env.COCALC_BAY_ID;
  else process.env.COCALC_BAY_ID = originalBay;
});

it("isolates deployments and bays in both directions including legacy sweepers", () => {
  const legacy = managedComputeVmProviderName(ID, "development");
  expect(computeResourceIsOwned(legacy, "development")).toBe(false);
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
  process.env.COCALC_BAY_ID = "bay-0";
  const own = managedComputeVmProviderName(ID, "development");
  const dns = `${computeVmDnsLabelPrefix()}${"a".repeat(32)}`;
  expect(computeResourceIsOwned(own, "development")).toBe(true);
  expect(computeResourceIsOwned(`${own}-boot`, "development")).toBe(true);
  expect(computeResourceIsOwned(legacy, "development")).toBe(false);
  expect(computeResourceIsOwned(own, "staging")).toBe(false);
  expect(computeVmDnsLabelIsOwned(dns)).toBe(true);
  expect(/^vm-[a-f0-9]{32}$/.test(dns)).toBe(false);
  expect(`${own}-boot`.length).toBeLessThanOrEqual(63);
  expect(dns.length).toBeLessThanOrEqual(63);
  process.env.COCALC_BAY_ID = "bay-other";
  expect(computeResourceIsOwned(own, "development")).toBe(false);
  expect(computeVmDnsLabelIsOwned(dns)).toBe(false);
  process.env.COCALC_BAY_ID = "bay-0";
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "original-9100";
  expect(computeResourceIsOwned(own, "development")).toBe(false);
  delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  expect(managedComputeVmResourceBelongsToEnvironment(own, "development")).toBe(
    false,
  );
  expect(managedComputeVmResourceBelongsToEnvironment(own, "production")).toBe(
    false,
  );
});

describe("managed compute provider resource names", () => {
  it("preserves the production namespace", () => {
    expect(managedComputeVmProviderPrefix("production")).toBe("cocalc-vm-");
    expect(managedComputeVmProviderName(ID, "production")).toBe(
      "cocalc-vm-1234567812344abc9def1234",
    );
    expect(managedComputeVolumeProviderName(ID, "production")).toBe(
      "cocalc-vol-1234567812344abc9def1234",
    );
  });

  it("uses disjoint namespaces outside production", () => {
    const stagingVm = managedComputeVmProviderName(ID, "staging");
    const developmentVm = managedComputeVmProviderName(ID, "development");
    const stagingVolume = managedComputeVolumeProviderName(ID, "staging");

    expect(stagingVm).toBe("cocalc-staging-vm-1234567812344abc9def1234");
    expect(developmentVm).toBe(
      "cocalc-development-vm-1234567812344abc9def1234",
    );
    expect(stagingVolume).toBe("cocalc-staging-vol-1234567812344abc9def1234");
    expect(
      stagingVm.startsWith(managedComputeVmProviderPrefix("production")),
    ).toBe(false);
  });

  it("does not let one environment claim another environment's resources", () => {
    const productionVm = managedComputeVmProviderName(ID, "production");
    const stagingVm = managedComputeVmProviderName(ID, "staging");
    const stagingDisk = `${stagingVm}-boot`;
    const stagingVolume = managedComputeVolumeProviderName(ID, "staging");

    expect(
      managedComputeVmResourceBelongsToEnvironment(stagingVm, "production"),
    ).toBe(false);
    expect(
      managedComputeVmResourceBelongsToEnvironment(productionVm, "staging"),
    ).toBe(false);
    expect(
      managedComputeVmResourceBelongsToEnvironment(stagingDisk, "staging"),
    ).toBe(true);
    expect(
      managedComputeVolumeResourceBelongsToEnvironment(
        stagingVolume,
        "production",
      ),
    ).toBe(false);
  });

  it("keeps provider names within common hostname limits", () => {
    for (const environment of [
      "production",
      "staging",
      "development",
    ] as const) {
      expect(
        managedComputeVmProviderName(ID, environment).length,
      ).toBeLessThanOrEqual(63);
      expect(
        managedComputeVolumeProviderName(ID, environment).length,
      ).toBeLessThanOrEqual(63);
    }
  });
});

describe("provider name length limits", () => {
  it("fits a namespaced deployment's names into Hyperstack's 50 characters", () => {
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "lite2b-like";
    process.env.COCALC_BAY_ID = "bay-0";
    for (const environment of [
      "development",
      "staging",
      "production",
    ] as const) {
      const vm = managedComputeVmProviderName(ID, environment, 50);
      const vol = managedComputeVolumeProviderName(ID, environment, 50);
      expect(vm.length).toBeLessThanOrEqual(50);
      expect(vol.length).toBeLessThanOrEqual(50);
      // the deployment prefix is kept, so ownership still holds
      expect(computeResourceIsOwned(vm, environment)).toBe(true);
      expect(computeResourceIsOwned(vol, environment, "vol")).toBe(true);
      expect(
        managedComputeVmResourceBelongsToEnvironment(vm, environment),
      ).toBe(true);
      // and the unlimited name only differs by a shorter random part
      expect(managedComputeVmProviderName(ID, environment)).toContain(vm);
      // a truncated shortened name is still not claimed
      if (vm.length < managedComputeVmProviderName(ID, environment).length) {
        expect(computeResourceIsOwned(vm.slice(0, -1), environment)).toBe(
          false,
        );
      }
    }
  });

  it("(control) leaves names unchanged when they fit or there is no limit", () => {
    expect(managedComputeVmProviderName(ID, "production", 50)).toBe(
      managedComputeVmProviderName(ID, "production"),
    );
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "lite2b-like";
    const unlimited = managedComputeVmProviderName(ID, "development");
    expect(unlimited).toMatch(/[a-f0-9]{24}$/);
    expect(computeResourceIsOwned(unlimited, "development")).toBe(true);
  });

  it("refuses a limit that leaves no room for a unique id", () => {
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "lite2b-like";
    expect(() => managedComputeVmProviderName(ID, "development", 40)).toThrow(
      "leaves no room for a unique id",
    );
  });
});

describe("Hyperstack names don't depend on COCALC_COMPUTE_DEPLOYMENT_ID", () => {
  const names = () =>
    (["production", "staging"] as const).flatMap((environment) => [
      managedComputeVmProviderName(ID, environment, 50, "hyperstack"),
      managedComputeVolumeProviderName(ID, environment, 50, "hyperstack"),
    ]);

  it("the same ids give the same names, set or unset, and they are what the hub made before the variable existed", () => {
    const unset = names();
    expect(unset).toEqual([
      "cocalc-vm-1234567812344abc9def1234",
      "cocalc-vol-1234567812344abc9def1234",
      "cocalc-staging-vm-1234567812344abc9def1234",
      "cocalc-staging-vol-1234567812344abc9def1234",
    ]);
    expect(unset[0]).toBe(managedComputeVmProviderName(ID, "production", 50));
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
    expect(names()).toEqual(unset);
    for (const name of unset) expect(name.length).toBeLessThanOrEqual(50);
  });

  it("(control) GCP and Nebius names still follow the variable", () => {
    const unset = managedComputeVmProviderName(
      ID,
      "production",
      undefined,
      "gcp",
    );
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
    expect(
      managedComputeVmProviderName(ID, "production", undefined, "gcp"),
    ).not.toBe(unset);
    expect(
      managedComputeVmProviderName(ID, "production", undefined, "nebius"),
    ).toBe(managedComputeVmProviderName(ID, "production"));
  });

  it("the generic orphan sweep never takes a Hyperstack name as its own, set or unset (a lost row's /home volume is never deleted as a boot disk)", () => {
    for (const deployment of [undefined, "isolated-19200"]) {
      if (deployment) process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
      else delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
      for (const name of names()) {
        const environment = name.includes("staging") ? "staging" : "production";
        expect(computeResourceIsOwned(name, environment)).toBe(false);
        expect(computeResourceIsOwned(name, environment, "vol")).toBe(false);
        expect(computeResourceIsOwned(`${name}-boot`, environment)).toBe(false);
      }
    }
  });
});

describe("a VM moved to Hyperstack gets the deployment-independent name", () => {
  it("with COCALC_COMPUTE_DEPLOYMENT_ID set, the moved VM's name is the same as without it", () => {
    const { stoppedVmProviderChangeUpdates } =
      require("./cloud-home/vm-move") as typeof import("./cloud-home/vm-move");
    const moved = () =>
      stoppedVmProviderChangeUpdates(
        { id: ID, metadata: {} } as any,
        "hyperstack",
        "production",
      );
    const unset = moved();
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
    const set = moved();
    expect(set.metadata.provider_instance_name).toBe(
      "cocalc-vm-1234567812344abc9def1234",
    );
    expect(set.metadata.provider_instance_name).toBe(
      unset.metadata.provider_instance_name,
    );
    expect(set.provider_instance_id).toBe(unset.provider_instance_id);
  });
});

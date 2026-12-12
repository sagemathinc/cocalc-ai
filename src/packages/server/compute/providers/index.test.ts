/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  MANAGED_COMPUTE_PROVIDER_CAPABILITIES,
  MANAGED_COMPUTE_PROVIDER_IDS,
  getManagedComputeProviderCapabilities,
} from "@cocalc/util/compute-vm-providers";
import { getComputeProviderAdapter, listComputeProviderAdapters } from ".";

describe("managed compute provider registry", () => {
  it("registers exactly one adapter per provider id, in id order", () => {
    expect(listComputeProviderAdapters().map(({ id }) => id)).toEqual([
      ...MANAGED_COMPUTE_PROVIDER_IDS,
    ]);
    for (const id of MANAGED_COMPUTE_PROVIDER_IDS) {
      const adapter = getComputeProviderAdapter(id);
      expect(adapter.id).toBe(id);
      expect(adapter.capabilities).toBe(
        MANAGED_COMPUTE_PROVIDER_CAPABILITIES[id],
      );
    }
  });

  it("refuses an unknown provider instead of picking another one", () => {
    expect(() => getComputeProviderAdapter("hyperstack" as any)).toThrow(
      "unknown managed compute provider 'hyperstack'",
    );
    expect(() => getComputeProviderAdapter("constructor" as any)).toThrow(
      "unknown managed compute provider",
    );
    expect(() =>
      getManagedComputeProviderCapabilities("hyperstack" as any),
    ).toThrow("unknown managed compute provider 'hyperstack'");
  });

  it("gates optional operations by capability", () => {
    for (const adapter of listComputeProviderAdapters()) {
      const { capabilities } = adapter;
      if (capabilities.machineTypeChange === "in-place") {
        expect(adapter.setMachineType).toBeDefined();
      }
      if (capabilities.supportsPersistentVolumes) {
        expect(adapter.volumes).toBeDefined();
      }
      if (capabilities.homeVolumeAttach === "after-create") {
        expect(adapter.volumes?.attachToRunningVm).toBeDefined();
      }
      if (capabilities.spotPricing === "max-price") {
        expect(adapter.spotPriceStopCap).toBeDefined();
      }
      if (!capabilities.stopKeepsInstance) {
        expect(adapter.deleteInstanceOnly).toBeDefined();
      }
      // "replace-instance" relies on a stopped VM having no instance: nothing
      // deletes a kept instance when the change is made, so a start would
      // boot the old machine type or pricing while billing the new one.
      if (
        capabilities.machineTypeChange === "replace-instance" ||
        capabilities.pricingModelChange === "replace-instance"
      ) {
        expect(capabilities.stopKeepsInstance).toBe(false);
      }
    }
  });
});

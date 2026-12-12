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
      if (capabilities.spotPricing === "max-price") {
        expect(adapter.spotPriceStopCap).toBeDefined();
      }
      if (!capabilities.stopKeepsInstance) {
        expect(adapter.deleteInstanceOnly).toBeDefined();
      }
    }
  });
});

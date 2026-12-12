/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { MANAGED_COMPUTE_PROVIDER_IDS } from "@cocalc/util/compute-vm-providers";
import {
  effectiveVolumeSizeGb,
  egressPriceLabel,
  findComputeVmProviderUi,
  getComputeVmProviderUi,
  normalizedVolumeSizeGb,
  volumeIncrementNote,
  volumeSizeInput,
  volumeSizeProblem,
} from ".";
import { egressRateLabel, providerEgressIsFree } from "../compute-vms-egress";
import { vmStartupExpectation } from "../compute-vms-startup";

describe("compute VM provider adapters", () => {
  // Hyperstack's dialog comes in its own PR; until then its VMs show as an
  // unknown provider. Remove it from here when its adapter lands.
  const WITHOUT_UI_YET = new Set<string>(["hyperstack"]);

  it("has an adapter for every managed compute provider, with its capabilities", () => {
    for (const id of MANAGED_COMPUTE_PROVIDER_IDS) {
      if (WITHOUT_UI_YET.has(id)) {
        expect(findComputeVmProviderUi(id)).toBeUndefined();
        continue;
      }
      const ui = getComputeVmProviderUi(id);
      expect(ui.id).toBe(id);
      expect(ui.architectures.length).toBeGreaterThan(0);
      if (ui.placementPicker === "capacity-picker") {
        expect(ui.CapacityPicker).toBeDefined();
      }
    }
  });

  it("throws for an unknown provider, and find returns undefined", () => {
    expect(() => getComputeVmProviderUi("other" as any)).toThrow(
      "unknown managed compute provider",
    );
    expect(findComputeVmProviderUi("other")).toBeUndefined();
    expect(findComputeVmProviderUi(undefined)).toBeUndefined();
    expect(findComputeVmProviderUi("toString")).toBeUndefined();
  });

  it("derives volume sizes from the provider's increment", () => {
    expect(normalizedVolumeSizeGb("gcp", undefined)).toBe(50);
    expect(normalizedVolumeSizeGb("gcp", 37)).toBe(37);
    expect(normalizedVolumeSizeGb("nebius", undefined)).toBe(93);
    expect(normalizedVolumeSizeGb("nebius", 100)).toBe(186);
    expect(effectiveVolumeSizeGb("gcp", 37)).toBe(37);
    expect(effectiveVolumeSizeGb("nebius", 100)).toBeUndefined();
    expect(effectiveVolumeSizeGb("nebius", 186)).toBe(186);
    expect(volumeSizeInput("gcp")).toEqual({ min: 10, step: 1 });
    expect(volumeSizeInput("nebius")).toEqual({ min: 93, step: 93 });
    expect(volumeSizeProblem("gcp", 1.5)).toBe(
      "Size must be a whole number of GB.",
    );
    expect(volumeSizeProblem("nebius", 100)).toBe(
      "Nebius volumes must be a multiple of 93 GB.",
    );
    expect(volumeIncrementNote("gcp")).toBeUndefined();
    expect(volumeIncrementNote("nebius")).toBe(
      "Nebius persistent volumes are available in 93 GB increments.",
    );
  });

  it("states egress prices", () => {
    expect(egressPriceLabel("gcp")).toBe("$0.10/GB on GCP");
    expect(egressPriceLabel("nebius")).toBe("$0/GB on Nebius");
    expect(providerEgressIsFree("nebius")).toBe(true);
    expect(providerEgressIsFree("gcp")).toBe(false);
    expect(
      egressRateLabel({ provider: "gcp", funding_mode: "site-funded" }),
    ).toBe("Egress $0.10/GB · paid by site");
  });

  it("renders rows of a provider this frontend doesn't know", () => {
    const provider = "newcloud" as any;
    expect(providerEgressIsFree(provider)).toBe(false);
    expect(egressRateLabel({ provider, funding_mode: "account-prepaid" })).toBe(
      "Egress rate unavailable",
    );
    expect(
      vmStartupExpectation({
        provider,
        state: "starting",
        desired_state: "running",
      } as any),
    ).toBeUndefined();
  });
});

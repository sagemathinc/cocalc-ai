/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import {
  assertStoppedVmChangeSupported,
  incompleteStopAttempts,
  incompleteStopDecision,
  INCOMPLETE_STOP_RETRY_LIMIT,
  pricingModelChangeSupported,
  providerStopIncomplete,
  resolveNewVmBootDiskGb,
} from "./provider-change-modes";

describe("provider change modes", () => {
  it("(control) GCP and Nebius keep today's behaviour", () => {
    const { gcp, nebius } = MANAGED_COMPUTE_PROVIDER_CAPABILITIES;
    expect(gcp).toMatchObject({
      machineTypeChange: "in-place",
      pricingModelChange: "in-place",
      bootDiskFixedByMachine: false,
      stopBeforeDelete: true,
    });
    expect(nebius).toMatchObject({
      machineTypeChange: "replace-instance",
      pricingModelChange: "replace-instance",
      bootDiskFixedByMachine: false,
      stopBeforeDelete: true,
    });
    for (const provider of ["gcp", "nebius"] as const) {
      expect(() =>
        assertStoppedVmChangeSupported(provider, "machine type"),
      ).not.toThrow();
      expect(() =>
        assertStoppedVmChangeSupported(provider, "pricing model"),
      ).not.toThrow();
      expect(pricingModelChangeSupported(provider)).toBe(true);
    }
  });

  it("rejects only the unsupported change", () => {
    const capabilities = {
      label: "NewCloud",
      machineTypeChange: "unsupported",
      pricingModelChange: "replace-instance",
    } as const;
    expect(() =>
      assertStoppedVmChangeSupported("gcp", "machine type", capabilities),
    ).toThrow("NewCloud VMs cannot change their machine type");
    expect(() =>
      assertStoppedVmChangeSupported("gcp", "pricing model", capabilities),
    ).not.toThrow();
    expect(
      pricingModelChangeSupported("gcp", { pricingModelChange: "unsupported" }),
    ).toBe(false);
  });
});

describe("home volume capabilities", () => {
  it("(control) GCP and Nebius keep today's behaviour", () => {
    for (const provider of ["gcp", "nebius"] as const) {
      expect(MANAGED_COMPUTE_PROVIDER_CAPABILITIES[provider]).toMatchObject({
        homeVolume: "optional",
        homeVolumeAttach: "in-spec",
        volumeResize: "online",
        stoppedMachineChange: "same-gpu",
        stoppedVmKeepsBootDisk: true,
      });
    }
  });
});

describe("resolveNewVmBootDiskGb", () => {
  const base = {
    requested: undefined as unknown,
    operating_system: "linux" as const,
    machine_type: "m",
    minimum_boot_disk_gb: 20,
    max_boot_disk_gb: 100,
    boot_disk_fixed_by_machine: false,
  };

  it("(control) a chosen disk defaults and is bounded as before", () => {
    expect(resolveNewVmBootDiskGb(base)).toBe(20);
    expect(resolveNewVmBootDiskGb({ ...base, requested: 64 })).toBe(64);
    expect(
      resolveNewVmBootDiskGb({ ...base, operating_system: "windows" }),
    ).toBe(80);
    expect(() => resolveNewVmBootDiskGb({ ...base, requested: 101 })).toThrow(
      "boot_disk_gb must be an integer from 20 to 100 for m",
    );
    expect(() => resolveNewVmBootDiskGb({ ...base, requested: 19 })).toThrow();
    expect(() =>
      resolveNewVmBootDiskGb({ ...base, requested: 20.5 }),
    ).toThrow();
  });

  it("a machine-fixed disk is the machine's, whatever the site limit", () => {
    const fixed = {
      ...base,
      minimum_boot_disk_gb: 400,
      boot_disk_fixed_by_machine: true,
    };
    expect(resolveNewVmBootDiskGb(fixed)).toBe(400);
    expect(resolveNewVmBootDiskGb({ ...fixed, requested: 400 })).toBe(400);
    expect(resolveNewVmBootDiskGb({ ...fixed, requested: "400" })).toBe(400);
    expect(() => resolveNewVmBootDiskGb({ ...fixed, requested: 100 })).toThrow(
      "the boot disk of m is fixed at 400 GB",
    );
  });
});

describe("incomplete provider stops", () => {
  it("reads the provider's marker strictly", () => {
    expect(providerStopIncomplete(undefined)).toBe(false);
    expect(providerStopIncomplete({ metadata: {} })).toBe(false);
    expect(
      providerStopIncomplete({ metadata: { provider_stop_incomplete: "yes" } }),
    ).toBe(false);
    expect(
      providerStopIncomplete({ metadata: { provider_stop_incomplete: true } }),
    ).toBe(true);
  });

  it("counts attempts and gives up at the limit", () => {
    expect(incompleteStopAttempts({})).toBe(0);
    expect(
      incompleteStopAttempts({
        metadata: { provider_observation: { incomplete_stop_attempts: "x" } },
      }),
    ).toBe(0);
    expect(incompleteStopDecision(0)).toEqual({ action: "retry", attempt: 1 });
    expect(incompleteStopDecision(INCOMPLETE_STOP_RETRY_LIMIT - 1)).toEqual({
      action: "retry",
      attempt: INCOMPLETE_STOP_RETRY_LIMIT,
    });
    expect(incompleteStopDecision(INCOMPLETE_STOP_RETRY_LIMIT).action).toBe(
      "give-up",
    );
  });
});

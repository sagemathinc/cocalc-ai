/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  COMPUTE_VM_PROVIDER_ENABLED_SETTING,
  isComputeVmProviderEnabled,
  MANAGED_COMPUTE_PROVIDER_IDS,
} from "./compute-vm-providers";
import { EXTRAS } from "./db-schema/site-settings-extras";
import { site_settings_conf } from "./db-schema/site-defaults";

describe("each managed VM provider's on/off switch", () => {
  it("every provider has a switch, and it is a yes/no site setting", () => {
    for (const provider of MANAGED_COMPUTE_PROVIDER_IDS) {
      const name = COMPUTE_VM_PROVIDER_ENABLED_SETTING[provider];
      const conf = (EXTRAS as any)[name] ?? (site_settings_conf as any)[name];
      expect(conf).toBeDefined();
      expect(["yes", "no"]).toContain(conf.default);
    }
  });

  it("Nebius uses the existing Enable Nebius Cloud switch", () => {
    expect(COMPUTE_VM_PROVIDER_ENABLED_SETTING.nebius).toBe(
      "project_hosts_nebius_enabled",
    );
  });

  it("only the switch decides: on is true, anything else (unset, no, a key alone) is off", () => {
    expect(
      isComputeVmProviderEnabled("hyperstack", {
        compute_vm_hyperstack_enabled: true,
      }),
    ).toBe(true);
    expect(
      isComputeVmProviderEnabled("hyperstack", {
        compute_vm_hyperstack_enabled: false,
        hyperstack_api_key: "set",
      }),
    ).toBe(false);
    expect(
      isComputeVmProviderEnabled("runpod", { runpod_api_key: "set" }),
    ).toBe(false);
    expect(isComputeVmProviderEnabled("nebius", undefined)).toBe(false);
    expect(
      isComputeVmProviderEnabled("nebius", {
        project_hosts_nebius_enabled: true,
      }),
    ).toBe(true);
  });

  it("GCP stays on by default (sites that use it keep it), the others are off", () => {
    expect((EXTRAS as any).compute_vm_gcp_enabled.default).toBe("yes");
    expect((EXTRAS as any).compute_vm_hyperstack_enabled.default).toBe("no");
    expect((EXTRAS as any).compute_vm_runpod_enabled.default).toBe("no");
    expect(
      (site_settings_conf as any).project_hosts_nebius_enabled.default,
    ).toBe("no");
  });
});

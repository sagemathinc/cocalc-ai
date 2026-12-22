/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  assertManagedVmHomeKnown,
  managedVmHostIdentityIsEphemeral,
} from "./provider";
import { runpodPodRequestFor } from "./providers/runpod";
import { managedContainerVmBootstrapScript } from "./providers/container-bootstrap";
import {
  runpodCreatePodBody,
  runpodPodRequest,
} from "@cocalc/cloud/runpod/managed-vm";

const vm = (extra: Record<string, any>) =>
  ({
    provider: "runpod",
    operating_system: "linux",
    home_volume_id: null,
    metadata: {},
    ...extra,
  }) as any;

describe("a VM with a temporary /home (no volume, erased at every stop)", () => {
  it("starts only if it was created that way: a lost volume never silently becomes one", () => {
    expect(() => assertManagedVmHomeKnown(vm({}))).toThrow(
      "was not created with a temporary /home",
    );
    expect(() =>
      assertManagedVmHomeKnown(vm({ metadata: { temporary_home: true } })),
    ).not.toThrow();
    // its volume record went missing
    expect(() =>
      assertManagedVmHomeKnown(vm({ home_volume_id: "v1" }), undefined),
    ).toThrow("/home volume is missing");
    expect(() =>
      assertManagedVmHomeKnown(vm({ home_volume_id: "v1" }), { id: "v1" }),
    ).not.toThrow();
    // (control) a provider whose stop keeps the boot disk: /home there is
    // the boot disk, no marker needed
    expect(() =>
      assertManagedVmHomeKnown(vm({ provider: "nebius" })),
    ).not.toThrow();
    expect(() =>
      assertManagedVmHomeKnown(vm({ provider: "hyperstack" })),
    ).toThrow("temporary /home");
  });

  it("gets a new SSH host key at every start only where a stop deletes the boot disk", () => {
    expect(managedVmHostIdentityIsEphemeral(vm({}))).toBe(true);
    expect(
      managedVmHostIdentityIsEphemeral(vm({ provider: "hyperstack" })),
    ).toBe(true);
    // (controls) a /home volume carries the identity; Nebius keeps its disk
    expect(managedVmHostIdentityIsEphemeral(vm({ home_volume_id: "v1" }))).toBe(
      false,
    );
    expect(managedVmHostIdentityIsEphemeral(vm({ provider: "nebius" }))).toBe(
      false,
    );
    // ...except a cloud /home VM's: its stop deletes the boot disk too
    expect(
      managedVmHostIdentityIsEphemeral(
        vm({ provider: "nebius", metadata: { cloud_home: true } }),
      ),
    ).toBe(true);
  });

  it("is a RunPod pod with no network volume, marked explicitly", () => {
    const machine = {
      runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 1 },
    } as any;
    const request = runpodPodRequestFor({ machine, startupScript: "true" });
    expect(request).toMatchObject({ temporary_home: true });
    expect(request).not.toHaveProperty("home_volume_id");
    const spec: any = {
      name: "v",
      region: "EU-RO-1",
      metadata: { runpod: request },
    };
    expect(
      runpodCreatePodBody(spec, runpodPodRequest(spec)),
    ).not.toHaveProperty("mounts");
    // (controls) no volume and no marker is refused; both is refused
    const { temporary_home: _, ...unmarked } = request as any;
    expect(() =>
      runpodPodRequest({ ...spec, metadata: { runpod: unmarked } }),
    ).toThrow("needs its /home network volume");
    expect(() =>
      runpodPodRequest({
        ...spec,
        metadata: { runpod: { ...request, home_volume_id: "vol" } },
      }),
    ).toThrow("either a volume or temporary");
    // with a volume, it is mounted at /home
    const withVolume = runpodPodRequestFor({
      machine,
      homeVolumeId: "vol",
      startupScript: "true",
    });
    expect(
      runpodCreatePodBody(
        { ...spec, metadata: { runpod: withVolume } },
        withVolume,
      ),
    ).toMatchObject({
      mounts: { network: [{ volumeId: "vol", path: "/home" }] },
    });
  });

  it("does not wait for a /home mount in the container bootstrap", () => {
    const opts = { encodedKeys: "", bootstrapRevision: 2 };
    expect(
      managedContainerVmBootstrapScript({ ...opts, homeVolume: false }),
    ).not.toContain("mountpoint -q /home");
    // (control) with a volume it waits for the mount, and fails without it
    expect(managedContainerVmBootstrapScript(opts)).toContain(
      "mountpoint -q /home",
    );
  });
});

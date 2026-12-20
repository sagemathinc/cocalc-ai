/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// (every provider's switch on; a test may turn one off)
const mockSwitches: Record<string, unknown> = {
  compute_vm_gcp_enabled: true,
  project_hosts_nebius_enabled: true,
  compute_vm_hyperstack_enabled: true,
  compute_vm_runpod_enabled: true,
};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSwitches }),
}));

import {
  nebiusSpotSpecMetadata,
  gcpInstanceIdForEgress,
  isProviderNotFound,
  managedVmBootstrapScript,
  managedWindowsSshKeysScript,
  managedWindowsVmBootstrapScript,
  mergeManagedNebiusSpec,
  nebiusManagedSshKeySyncArgs,
  providerComputeStatusWithPresence,
  providerComputeSshHost,
  providerInstanceIdIsProvisional,
  providerInstanceNeverCreated,
  probeProviderComputeSpot,
  inspectProviderComputeVm,
  stopProviderComputeVm,
  deleteProviderComputeVm,
  specFor,
  stopDeletesKeptBootDisk,
} from "./provider";
import * as provider from "./provider";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";

describe("managedVmBootstrapScript", () => {
  const vm = {
    provider: "gcp",
    ssh_public_key: "ssh-ed25519 AAAAOWNER owner",
    bootstrap_revision: 2,
    metadata: {
      ssh_public_keys: ["ssh-ed25519 AAAACONTROLLER controller"],
      project_ssh_public_keys: ["ssh-ed25519 AAAAPROJECT project"],
    },
  } as ComputeVmRow;

  function decodeBootstrapKeys(script: string): string {
    const encoded = script.match(/printf '%s' '([^']+)' \| base64 -d/)?.[1];
    expect(encoded).toBeDefined();
    return Buffer.from(encoded!, "base64").toString("utf8");
  }

  it("makes a cloud /home VM's sshd read keys only from a root-owned file outside /home", () => {
    const cloud = {
      ...vm,
      provider: "hyperstack",
      home_volume_id: null,
      metadata: { ...vm.metadata, temporary_home: true, cloud_home: true },
    } as ComputeVmRow;
    const script = managedVmBootstrapScript(cloud);
    expect(script).toContain(
      "AuthorizedKeysFile /etc/ssh/authorized_keys.d/%%u",
    );
    expect(script).toContain(
      "install -m 0644 -o root -g root /etc/ssh/authorized_keys.d/user.new /etc/ssh/authorized_keys.d/user",
    );
    // the same authoritative list as ~/.ssh gets, from the hub's records
    const lists = [
      ...script.matchAll(/printf '%s' '([^']+)' \| base64 -d/g),
    ].map((m) => m[1]);
    expect(new Set(lists).size).toBe(1);
    // (control) a VM with a /home volume keeps sshd's default key file
    expect(
      managedVmBootstrapScript({
        ...vm,
        provider: "hyperstack",
        home_volume_id: "v1",
        metadata: { ...vm.metadata, cloud_home: true },
      } as ComputeVmRow),
    ).not.toContain("AuthorizedKeysFile");
    expect(managedVmBootstrapScript(vm)).not.toContain("AuthorizedKeysFile");
  });

  it("creates only the v2 user and readiness contract without a volume", () => {
    const script = managedVmBootstrapScript(vm);

    expect(script).toContain("useradd --uid 1001 --gid user --create-home");
    expect(script).toContain('test "$(id -u user)" = 1001');
    expect(script).toContain('test "$(id -gn user)" = user');
    expect(script).toContain("user_gid=$(id -g user)");
    expect(script).toContain("userdel --remove ubuntu");
    expect(script).toContain("user ALL=(ALL) NOPASSWD:ALL");
    expect(script).toContain("/home/user/.ssh/authorized_keys");
    expect(decodeBootstrapKeys(script)).toBe(
      "ssh-ed25519 AAAAOWNER owner\nssh-ed25519 AAAACONTROLLER controller\nssh-ed25519 AAAAPROJECT project\n",
    );
    expect(script).toContain("/var/lib/cocalc-managed-vm/bootstrap-ready");
    expect(script).toContain("/run/cocalc-managed-vm/bootstrap-ready");
    expect(script).toContain("'2'");
    expect(script).not.toContain("/work");
    expect(script).not.toContain("/ssh-host-keys");
  });

  it("mounts persistent home and installs an idempotent ext4 growth timer", () => {
    const script = managedVmBootstrapScript(vm, {
      provider_disk_id: "cocalc-vol-test",
    } as ComputeVolumeRow);

    expect(script).toContain("device=/dev/disk/by-id/google-cocalc-vol-test");
    expect(script).toContain("UUID=$uuid /home/user ext4");
    expect(script).toContain("rmdir /home/user/lost+found 2>/dev/null || true");
    expect(script).toContain(
      'chown -R "$user_uid:$user_gid" /mnt/cocalc-managed-home',
    );
    expect(script).toContain("cocalc-grow-home-filesystem.timer");
    expect(script).toContain("OnUnitActiveSec=30s");
    expect(script).toContain('readlink -f "$mounted_device"');
    expect(script).toContain("filesystem_bytes=$((block_size * block_count))");
    expect(script).toContain('resize2fs "$device"');
    expect(script).toContain(
      "systemctl enable --now cocalc-grow-home-filesystem.timer",
    );
    expect(script).not.toContain("/work");
  });

  it("restores Nebius managed SSH keys on every boot", () => {
    const script = managedVmBootstrapScript({
      ...vm,
      provider: "nebius",
    } as ComputeVmRow);

    expect(script).toContain("cocalc-restore-managed-ssh-keys.service");
    expect(script).toContain("Before=ssh.service sshd.service");
    expect(script).toContain("/var/lib/cocalc-managed-vm/authorized_keys");
    expect(script).toContain("/var/lib/cocalc-managed-vm/ssh-host-keys");
    expect(script).toContain("/etc/ssh/sshd_config.d/00-cocalc-host-keys.conf");
    expect(script).toContain("/usr/sbin/sshd -t");
    expect(script.indexOf("/usr/sbin/sshd -t")).toBeLessThan(
      script.indexOf("systemctl reload ssh.service"),
    );
    expect(decodeBootstrapKeys(script)).toBe(
      "ssh-ed25519 AAAAOWNER owner\nssh-ed25519 AAAACONTROLLER controller\nssh-ed25519 AAAAPROJECT project\n",
    );
  });
});

describe("nebiusManagedSshKeySyncArgs", () => {
  it("passes the entire remote key update as one OpenSSH argument", () => {
    const args = nebiusManagedSshKeySyncArgs({
      privateKeyPath: "/controller/id_ed25519",
      host: "203.0.113.10",
      encoded: "QUJDRAo=",
    });
    const hostIndex = args.indexOf("user@203.0.113.10");

    expect(hostIndex).toBeGreaterThan(0);
    expect(args.slice(hostIndex + 1)).toHaveLength(1);
    expect(args.at(-1)).toContain("tmp=$(mktemp)");
    expect(args.at(-1)).toContain("printf %s QUJDRAo=");
    expect(args.at(-1)).not.toContain("bash -lc");
  });
});

describe("managedWindowsVmBootstrapScript", () => {
  it("encodes approved keys and preserves strict Windows ACL setup", () => {
    const script = managedWindowsSshKeysScript([
      "ssh-ed25519 AAAAOWNER owner",
      "ssh-ed25519 AAAACONTROLLER controller",
      "ssh-ed25519 AAAAOWNER owner",
    ]);

    expect(script).toContain('$userHome = "C:\\Users\\user"');
    expect(script).toContain("authorized_keys");
    expect(script).toContain("icacls.exe");
    expect(script).not.toContain("ssh-ed25519 AAAAOWNER");
    const encoded = script.match(/FromBase64String\("([^"]+)"\)/)?.[1];
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toBe(
      "ssh-ed25519 AAAAOWNER owner\nssh-ed25519 AAAACONTROLLER controller\n",
    );
  });

  it("creates a Windows user, OpenSSH service, private RDP, and readiness marker", () => {
    const script = managedWindowsVmBootstrapScript({
      ssh_public_key: "ssh-ed25519 AAAAOWNER owner",
      bootstrap_revision: 1,
      metadata: {
        ssh_public_keys: ["ssh-ed25519 AAAACONTROLLER controller"],
        project_ssh_public_keys: ["ssh-ed25519 AAAAPROJECT project"],
      },
    } as ComputeVmRow);

    expect(script).toContain('New-LocalUser -Name "user"');
    expect(script).toContain('Get-LocalGroup -SID "S-1-5-32-544"');
    expect(script).toContain("$_.SID.Value -eq $account.SID.Value");
    expect(script).toContain("google-compute-engine-ssh");
    expect(script).toContain("AuthorizedKeysFile .ssh/authorized_keys");
    expect(script).toContain("fDenyTSConnections");
    expect(script).toContain("bootstrap-ready.txt");
    expect(script).toContain('$userHome = "C:\\Users\\user"');
    expect(script).not.toMatch(/\$home\s*=/i);
    expect(script).not.toContain("ssh-ed25519 AAAAOWNER");
    const encoded = script.match(/FromBase64String\("([^"]+)"\)/)?.[1];
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toBe(
      "ssh-ed25519 AAAAOWNER owner\nssh-ed25519 AAAACONTROLLER controller\nssh-ed25519 AAAAPROJECT project\n",
    );
  });
});

describe("mergeManagedNebiusSpec", () => {
  it("preserves the CUDA image selected by shared host provisioning", () => {
    const result = mergeManagedNebiusSpec(
      {
        name: "base",
        region: "us-central1",
        cpu: 16,
        ram_gb: 200,
        disk_gb: 0,
        metadata: {
          source_image_family: "ubuntu24.04-cuda13.0",
          platform: "gpu-h200-sxm",
        },
      },
      {
        name: "managed",
        region: "us-central1",
        cpu: 16,
        ram_gb: 200,
        disk_gb: 0,
        metadata: { public_address_id: "address-1" },
      },
      "security-group-1",
    );

    expect(result.metadata).toEqual(
      expect.objectContaining({
        source_image_family: "ubuntu24.04-cuda13.0",
        platform: "gpu-h200-sxm",
        public_address_id: "address-1",
        security_group_ids: ["security-group-1"],
      }),
    );
  });
});

describe("isProviderNotFound", () => {
  it("recognizes the JSON-shaped Google API error returned for an absent VM", () => {
    expect(
      isProviderNotFound(
        new Error(`{
  "error": {
    "code": 404,
    "message": "The resource 'projects/test/zones/test/instances/missing' was not found"
  }
}`),
      ),
    ).toBe(true);
  });
});

describe("providerComputeStatusWithPresence", () => {
  it("does not confuse a deleted provider instance with a stopped one", () => {
    expect(providerComputeStatusWithPresence("stopped", undefined)).toBe(
      "missing",
    );
    expect(
      providerComputeStatusWithPresence("stopped", {
        instance_id: "instance-1",
      }),
    ).toBe("stopped");
    expect(
      providerComputeStatusWithPresence("starting", {
        instance_id: "instance-1",
        metadata: { provider_state: "STOPPING" },
      }),
    ).toBe("stopping");
  });
});

describe("providerComputeSshHost", () => {
  it("prefers the reserved IP while newly published DNS is propagating", () => {
    expect(
      providerComputeSshHost({
        public_ip: "203.0.113.10",
        public_hostname: "vm.example.test",
      } as any),
    ).toBe("203.0.113.10");
    expect(
      providerComputeSshHost({
        public_ip: null,
        public_hostname: "vm.example.test",
      } as any),
    ).toBe("vm.example.test");
  });
});

describe("providerInstanceIdIsProvisional", () => {
  it("recognizes a Nebius provider name before an instance is created", () => {
    expect(
      providerInstanceIdIsProvisional({
        provider: "nebius",
        provider_instance_id: "cocalc-vm-provisional-name",
        metadata: { provider_instance_name: "cocalc-vm-provisional-name" },
      }),
    ).toBe(true);
  });

  it("rejects actual Nebius IDs and GCP instance names", () => {
    expect(
      providerInstanceIdIsProvisional({
        provider: "nebius",
        provider_instance_id: "computeinstance-e00actual",
        metadata: { provider_instance_name: "cocalc-vm-name" },
      }),
    ).toBe(false);
    expect(
      providerInstanceIdIsProvisional({
        provider: "gcp",
        provider_instance_id: "cocalc-vm-name",
        metadata: { provider_instance_name: "cocalc-vm-name" },
      }),
    ).toBe(false);
    expect(
      providerInstanceIdIsProvisional({
        provider: "nebius",
        provider_instance_id: undefined,
        metadata: {},
      }),
    ).toBe(false);
  });
});

describe("providerInstanceNeverCreated", () => {
  const named = (provider: string, id: string) =>
    ({
      provider,
      provider_instance_id: id,
      metadata: { provider_instance_name: "cocalc-test-vm-abc" },
    }) as any;

  it("is the name still standing in for a provider-assigned id", () => {
    expect(
      providerInstanceNeverCreated(named("hyperstack", "cocalc-test-vm-abc")),
    ).toBe(true);
    expect(
      providerInstanceNeverCreated(named("runpod", "cocalc-test-vm-abc")),
    ).toBe(true);
  });

  it("(control) not for real ids, GCP names, or Nebius (provisional ids)", () => {
    expect(providerInstanceNeverCreated(named("hyperstack", "424242"))).toBe(
      false,
    );
    expect(providerInstanceNeverCreated(named("runpod", "podabc123"))).toBe(
      false,
    );
    expect(
      providerInstanceNeverCreated(named("gcp", "cocalc-test-vm-abc")),
    ).toBe(false);
    expect(
      providerInstanceNeverCreated(named("nebius", "cocalc-test-vm-abc")),
    ).toBe(false);
  });

  it("such a VM is missing, and has nothing to stop or delete, without asking the provider", async () => {
    // (no Hyperstack API key is configured here: any provider call throws)
    const vm = named("hyperstack", "cocalc-test-vm-abc");
    await expect(inspectProviderComputeVm(vm)).resolves.toEqual({
      status: "missing",
      instance: undefined,
    });
    await expect(stopProviderComputeVm(vm)).resolves.toBeUndefined();
    await expect(deleteProviderComputeVm(vm)).resolves.toBeUndefined();
  });
});

describe("gcpInstanceIdForEgress", () => {
  it("returns the observed numeric provider identity", () => {
    expect(
      gcpInstanceIdForEgress({
        id: "vm-1",
        metadata: { runtime: { gcp_instance_id: "1234567890" } },
      } as ComputeVmRow),
    ).toBe("1234567890");
  });

  it("treats a deleted VM that never became ready as zero egress", () => {
    expect(
      gcpInstanceIdForEgress({
        id: "vm-1",
        deleted_at: new Date(),
        ready_at: null,
      } as ComputeVmRow),
    ).toBeUndefined();
  });

  it("rejects a missing identity for active or formerly ready VMs", () => {
    expect(() =>
      gcpInstanceIdForEgress({ id: "vm-active" } as ComputeVmRow),
    ).toThrow("no GCP numeric instance id");
    expect(() =>
      gcpInstanceIdForEgress({
        id: "vm-ready",
        ready_at: new Date(),
        deleted_at: new Date(),
      } as ComputeVmRow),
    ).toThrow("no GCP numeric instance id");
  });
});

describe("probeProviderComputeSpot while Nebius Spot is off (#684)", () => {
  it("reports no Nebius Spot capacity, so a return to Spot keeps the Standard VM", async () => {
    // returns before any provider call: nothing is deleted or replaced
    await expect(
      probeProviderComputeSpot({ provider: "nebius" } as ComputeVmRow),
    ).resolves.toBe(false);
  });
});

describe("nebiusSpotSpecMetadata (#684)", () => {
  const vm = {
    metadata: { billing: { nebius_spot: { max_price_per_gpu_hour: "2.400" } } },
  } as any;
  it("passes the billed cap only for a Spot instance", () => {
    expect(nebiusSpotSpecMetadata(vm, "spot")).toEqual({
      spot_max_price_per_gpu_hour: "2.400",
    });
    expect(nebiusSpotSpecMetadata(vm, "on_demand")).toEqual({});
    // no cap: nothing, so the provider refuses a price-taker instance
    expect(nebiusSpotSpecMetadata({ metadata: {} } as any, "spot")).toEqual({});
  });
});

describe("a cloud /home VM on Nebius", () => {
  const nebiusVm = (metadata: Record<string, any>, extra: any = {}) =>
    ({
      id: "11111111-1111-4111-8111-111111111111",
      name: "box",
      owner_account_id: "22222222-2222-4222-8222-222222222222",
      provider: "nebius",
      region: "eu-north1",
      machine_type: "1gpu-16vcpu-200gb",
      provider_instance_id: "computeinstance-e00abc",
      boot_disk_id: "cocalc-test-vm-1-boot",
      boot_disk_gb: 100,
      cpu: 16,
      ram_gb: 200,
      gpu_type: "H100",
      gpu_count: 1,
      home_volume_id: null,
      ssh_user: "user",
      ssh_public_key: "ssh-ed25519 AAAAOWNER owner",
      bootstrap_revision: 2,
      operating_system: "linux",
      effective_pricing_model: "on_demand",
      provider_spec: { platform: "gpu-h100-sxm" },
      metadata,
      ...extra,
    }) as ComputeVmRow;
  const cloud = { cloud_home: true, temporary_home: true };

  it("deletes the boot disk its provider's other stops keep", () => {
    expect(stopDeletesKeptBootDisk(nebiusVm(cloud))).toBe(true);
    expect(stopDeletesKeptBootDisk(nebiusVm({}))).toBe(false);
    expect(
      stopDeletesKeptBootDisk(nebiusVm(cloud, { home_volume_id: "v1" })),
    ).toBe(false);
    // Hyperstack's stop deletes the disk itself
    expect(
      stopDeletesKeptBootDisk(nebiusVm(cloud, { provider: "hyperstack" })),
    ).toBe(false);
  });

  it("starts on a fresh boot disk, never one reused by name", () => {
    const spec = specFor(nebiusVm(cloud), {} as any, undefined);
    expect(spec.metadata?.fresh_boot_disk).toBe(true);
    expect(spec.metadata?.boot_disk_provider_id).toBeUndefined();
    expect(spec.metadata?.boot_disk_gb).toBe(100);
    // a disk recorded while it runs (an instance replaced in flight) is the
    // one to keep using, by id
    const running = specFor(
      nebiusVm({ ...cloud, runtime: { diskIds: { boot: "computedisk-1" } } }),
      {} as any,
      undefined,
    );
    expect(running.metadata?.fresh_boot_disk).toBeUndefined();
    expect(running.metadata?.boot_disk_provider_id).toBe("computedisk-1");
    // (control) other Nebius VMs reuse their kept disk as before
    expect(
      specFor(nebiusVm({}), {} as any, undefined).metadata?.fresh_boot_disk,
    ).toBeUndefined();
  });

  it("pins group user to gid 1001 before /home is restored, only for cloud /home", () => {
    const script = managedVmBootstrapScript(nebiusVm(cloud));
    expect(script).toContain("groupmod --gid 1001 user");
    expect(script).toContain(
      "AuthorizedKeysFile /etc/ssh/authorized_keys.d/%%u",
    );
    expect(script.indexOf("groupmod --gid 1001 user")).toBeLessThan(
      script.indexOf("user_gid=$(id -g user)"),
    );
    expect(managedVmBootstrapScript(nebiusVm({}))).not.toContain("groupmod");
  });

  it("keeps the user's /dev/shm files (sb-cloud's secrets) on a systemd VM, only for cloud /home", () => {
    const script = managedVmBootstrapScript(nebiusVm(cloud));
    expect(script).toContain("loginctl enable-linger user");
    expect(script).toContain("RemoveIPC=no");
    expect(script).toContain("test -d /run/systemd/system");
    expect(managedVmBootstrapScript(nebiusVm({}))).not.toContain("RemoveIPC");
  });
});

describe("the provider-layer backstop: nothing is created, started or repriced on a provider switched off", () => {
  const vm: any = {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "hyperstack",
    region: "CANADA-1",
    provider_instance_id: "123",
    machine_type: "n3-RTX-A6000x1",
    metadata: {},
  };
  const volume: any = {
    id: "22222222-2222-4222-8222-222222222222",
    provider: "hyperstack",
    region: "CANADA-1",
    provider_disk_id: "cocalc-vol-x",
    desired_size_gb: 50,
    owner_account_id: "33333333-3333-4333-8333-333333333333",
    metadata: {},
  };
  beforeEach(() => (mockSwitches.compute_vm_hyperstack_enabled = false));
  afterEach(() => (mockSwitches.compute_vm_hyperstack_enabled = true));

  it.each([
    ["create", () => provider.createProviderComputeVm(vm)],
    ["start", () => provider.startProviderComputeVm(vm)],
    ["set machine type", () => provider.setProviderComputeMachineType(vm)],
    ["reprice", () => provider.setProviderComputePricing(vm, "on_demand")],
    ["replace", () => provider.replaceProviderComputeInstance(vm)],
    ["probe Spot", () => provider.probeProviderComputeSpot(vm)],
    [
      "reserve an address",
      () => provider.ensureProviderComputePublicAddress(vm),
    ],
    ["create a volume", () => provider.ensureProviderComputeVolume(volume)],
    ["resize a volume", () => provider.resizeProviderComputeVolume(volume)],
  ])("%s refuses before any provider call", async (_what, call) => {
    await expect(call()).rejects.toBeInstanceOf(
      provider.ProviderTurnedOffError,
    );
  });

  it("(control) a stop or delete is not gated (it only reduces what runs)", async () => {
    // (it gets past the switch: whatever it fails on is not the switch)
    const err = await provider.stopProviderComputeVm(vm).catch((e) => e);
    expect(err).not.toBeInstanceOf(provider.ProviderTurnedOffError);
  });
});

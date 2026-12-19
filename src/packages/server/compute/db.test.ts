/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import {
  addComputeVmSshPublicKey,
  allocateComputeVmPublicHostname,
  claimComputeWork,
  enqueueComputeWork,
  enqueueComputeEmergencyStops,
  clearComputeVmSystemEnd,
  enqueueExpiredComputeVms,
  isLegacySystemDeleteKey,
  revertLegacySystemDeletions,
  markComputeVmDeleteRequested,
  revertLegacySystemVolumeDeletions,
  decideVmDeletion,
  decideVolumeDeletion,
  listExpiredStopsGivenUp,
  markExpiredStopGivenUp,
  setComputeVmExpiresAt,
  LEASE_EXPIRED_STOP_RETRY_LIMIT,
  updateComputeVm,
  enqueueComputeReconciliation,
  finishComputeWork,
  heartbeatComputeWork,
  insertComputeInstance,
  insertComputeVm,
  getComputeVmById,
  listComputeVmsForBillingEnforcement,
  listComputeVmsForEgressMetering,
  listComputeVmsForInventory,
  listCurrentComputeInstanceTimings,
  listOwnedComputeVms,
  listProjectComputeVms,
  removeComputeVmSshPublicKey,
  resolveProjectComputeVm,
  updateComputeVmEgressMetadata,
  updateComputeVmProviderObservation,
  updateComputeInstance,
} from "./db";
import type { ComputeVmRow } from "./types";
import type { ComputeVolumeRow } from "./types";
import {
  getComputeVolumeById,
  insertComputeVolume,
  enqueueComputeVolumeReconciliation,
  listComputeVolumesForInventory,
  listOwnedComputeVolumes,
  updateComputeVolume,
  markComputeVolumeDeleteRequested,
} from "./volume-db";
import {
  ComputeWorkLeaseLostError,
  markCurrentComputeWorkLeaseCompleted,
  runWithComputeWorkLease,
} from "./work-lease";
import {
  activeComputeVmProjectKeys,
  grantComputeVmProjectAccess,
  listComputeVmProjectAccess,
  revokeComputeVmProjectAccess,
  updateComputeVmProjectAccessState,
} from "./project-access";
import { backfillComputeVmProjectAccess } from "@cocalc/database/postgres/schema/compute-vm-project-access";

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;

beforeAll(async () => await before({ noConat: true }), 15_000);
afterAll(after);

beforeEach(async () => {
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vm_instances");
  await getPool().query("DELETE FROM compute_vm_project_access");
  await getPool().query("DELETE FROM compute_vms");
  await getPool().query("DELETE FROM compute_volumes");
});

function vmInput(
  overrides: Partial<ComputeVmRow> = {},
): Parameters<typeof insertComputeVm>[0] {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    name: overrides.name ?? "test-vm",
    owner_account_id: overrides.owner_account_id ?? randomUUID(),
    owning_bay_id: "bay-0",
    project_id: Object.prototype.hasOwnProperty.call(overrides, "project_id")
      ? overrides.project_id
      : randomUUID(),
    provider: overrides.provider ?? "gcp",
    operating_system: overrides.operating_system ?? "linux",
    operating_system_version:
      overrides.operating_system_version ?? "ubuntu-24.04",
    os_license_hourly_price: overrides.os_license_hourly_price ?? "0.000000",
    region: overrides.region ?? "us-central1",
    zone: Object.prototype.hasOwnProperty.call(overrides, "zone")
      ? overrides.zone
      : "us-central1-a",
    architecture: "x86_64",
    machine_type: overrides.machine_type ?? "e2-standard-2",
    cpu: 2,
    ram_gb: 8,
    gpu_type: null,
    gpu_count: 0,
    provider_spec: {},
    funding_mode: "account-prepaid",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    boot_disk_gb: 20,
    boot_disk_id: `cocalc-vm-${id.slice(0, 8)}-boot`,
    home_volume_id: overrides.home_volume_id ?? null,
    state: "requested",
    desired_state: "running",
    instance_generation: 1,
    provider_instance_id: `cocalc-vm-${id.slice(0, 8)}`,
    public_address_id: null,
    public_address_state: "released",
    public_ip: null,
    public_hostname:
      overrides.public_hostname ??
      `vm-${id.replaceAll("-", "").slice(0, 32)}.example.test`,
    dns_record_id: null,
    dns_state: "released",
    dns_error: null,
    public_ports: [22, 443],
    ssh_user: "user",
    ssh_public_key: overrides.ssh_public_key ?? "ssh-ed25519 AAAATEST owner",
    expires_at: Object.prototype.hasOwnProperty.call(overrides, "expires_at")
      ? overrides.expires_at
      : new Date(Date.now() + 60_000),
    bootstrap_revision: 1,
    observed_bootstrap_revision: null,
    public_port_policy_revision: 1,
    allow_on_demand_fallback: false,
    authorized_fallback_hours: 0,
    spot_hourly_price: "0.020000",
    on_demand_hourly_price: "0.068000",
    authorized_cost: "1.000000",
    accrued_cost: "0.000000",
    billing_state: "staging_admin_unbilled",
    spot_recovery_policy: {},
    spot_recovery_state: {},
    idempotency_key: overrides.idempotency_key ?? randomUUID(),
    error: null,
    metadata: overrides.metadata ?? {},
  };
}

function volumeInput(
  overrides: Partial<ComputeVolumeRow> = {},
): Parameters<typeof insertComputeVolume>[0] {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    name: overrides.name ?? "test-volume",
    owner_account_id: overrides.owner_account_id ?? randomUUID(),
    owning_bay_id: "bay-0",
    provider: overrides.provider ?? "gcp",
    region: overrides.region ?? "us-central1",
    zone: Object.prototype.hasOwnProperty.call(overrides, "zone")
      ? overrides.zone
      : "us-central1-a",
    role: "home",
    funding_mode: "account-prepaid",
    provider_spec: {},
    disk_type: overrides.disk_type ?? "balanced",
    filesystem: "ext4",
    size_gb: overrides.size_gb ?? 20,
    desired_size_gb: overrides.desired_size_gb ?? 20,
    effective_size_gb: overrides.effective_size_gb ?? 20,
    provider_disk_id: `cocalc-vol-${id.slice(0, 8)}`,
    state: overrides.state ?? "ready",
    desired_state: "ready",
    attached_vm_id: overrides.attached_vm_id ?? null,
    attachment_generation: 0,
    attachment_state: overrides.attachment_state ?? "detached",
    monthly_price_per_gb: "0.100000",
    authorized_monthly_cost: "2.000000",
    billing_state: "staging_admin_unbilled",
    idempotency_key: overrides.idempotency_key ?? randomUUID(),
    error: null,
    metadata: {},
  };
}

describe("compute VM durable state", () => {
  it("persists a scheduled stop separately from deletion and does not refresh it on create retry", async () => {
    const input = {
      ...vmInput(),
      stop_after_minutes: 360,
      stop_at: new Date(Date.now() + 360 * 60000),
      stop_generation: 1,
      expires_at: null,
    };
    const created = await insertComputeVm(input);
    expect(created.stop_after_minutes).toBe(360);
    expect(created.stop_at).toEqual(input.stop_at);
    expect(created.expires_at).toBeNull();
    const retry = await insertComputeVm({
      ...input,
      stop_at: new Date(Date.now() + 720 * 60000),
    });
    expect(retry.stop_at).toEqual(created.stop_at);
    expect(retry.stop_generation).toBe(1);
  });
  it("records provider interruptions on the active instance generation", async () => {
    const vm = await insertComputeVm(vmInput());
    await insertComputeInstance(vm);

    await updateComputeInstance(vm, {
      preempted: true,
      terminal_reason: "provider_spot_interruption",
    });

    const { rows } = await getPool().query(
      `SELECT preempted_at IS NOT NULL AS preempted, terminal_reason
       FROM compute_vm_instances
       WHERE vm_id=$1 AND generation=$2`,
      [vm.id, vm.instance_generation],
    );
    expect(rows).toEqual([
      {
        preempted: true,
        terminal_reason: "provider_spot_interruption",
      },
    ]);
  });

  it("returns lifecycle timing only for the current instance generation", async () => {
    const first = await insertComputeVm(vmInput());
    await insertComputeInstance(first);
    await updateComputeInstance(first, { running: true, ready: true });

    const second = (await updateComputeVm(first.id, {
      instance_generation: first.instance_generation + 1,
      state: "provisioning",
    }))!;
    await insertComputeInstance(second);

    const timings = await listCurrentComputeInstanceTimings([first.id]);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      vm_id: first.id,
      generation: second.instance_generation,
      running_at: null,
      ready_at: null,
    });
    expect(timings[0]?.created_at).toBeInstanceOf(Date);
  });

  it("counts failed project access syncs until one succeeds", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    const vm = await insertComputeVm(
      vmInput({ owner_account_id: owner, project_id: null }),
    );
    await grantComputeVmProjectAccess({
      owner_account_id: owner,
      vm_id: vm.id,
      project_id: project,
      ssh_public_key: "ssh-ed25519 AAAAPROJECT project",
      created_by_account_id: owner,
    });
    const fail = async () =>
      await updateComputeVmProjectAccessState({
        vm_id: vm.id,
        project_id: project,
        state: "degraded",
        error: "host busy",
        sync_failed: true,
      });

    expect((await fail())?.metadata?.sync_failures).toBe(1);
    const second = await fail();
    expect(second).toMatchObject({ state: "degraded", error: "host busy" });
    expect(second?.metadata?.sync_failures).toBe(2);
    const ready = await updateComputeVmProjectAccessState({
      vm_id: vm.id,
      project_id: project,
      state: "ready",
      error: null,
    });
    expect(ready?.state).toBe("ready");
    expect(ready?.metadata?.sync_failures).toBeUndefined();
  });

  it("resolves only active project access grants", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    const vm = await insertComputeVm(
      vmInput({ owner_account_id: owner, project_id: null }),
    );
    const key = "ssh-ed25519 AAAAPROJECT project";

    await grantComputeVmProjectAccess({
      owner_account_id: owner,
      vm_id: vm.id,
      project_id: project,
      ssh_public_key: key,
      created_by_account_id: owner,
    });

    await expect(
      resolveProjectComputeVm({ project_id: project, id_or_name: vm.id }),
    ).resolves.toMatchObject({ id: vm.id });
    await expect(
      listProjectComputeVms({ project_id: project }),
    ).resolves.toEqual([expect.objectContaining({ id: vm.id })]);
    await expect(activeComputeVmProjectKeys(vm.id)).resolves.toEqual([key]);

    const revoked = await revokeComputeVmProjectAccess({
      owner_account_id: owner,
      vm_id: vm.id,
      project_id: project,
    });
    await expect(
      revokeComputeVmProjectAccess({
        owner_account_id: owner,
        vm_id: vm.id,
        project_id: project,
      }),
    ).resolves.toMatchObject({
      revoked_at: revoked.revoked_at,
      state: "revoking",
    });

    await expect(
      resolveProjectComputeVm({ project_id: project, id_or_name: vm.id }),
    ).resolves.toBeUndefined();
    await expect(
      listProjectComputeVms({ project_id: project }),
    ).resolves.toEqual([]);
    await expect(activeComputeVmProjectKeys(vm.id)).resolves.toEqual([]);
    await expect(
      listComputeVmProjectAccess({ owner_account_id: owner }),
    ).resolves.toEqual([
      expect.objectContaining({
        vm_id: vm.id,
        project_id: project,
        state: "revoking",
      }),
    ]);
  });

  it("moves a legacy project deploy key into the revocable grant", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    const key = "ssh-ed25519 AAAALEGACY project";
    const vm = await insertComputeVm(
      vmInput({
        owner_account_id: owner,
        project_id: project,
        ssh_public_key: key,
        metadata: { configure_project_ssh: true },
      }),
    );

    await backfillComputeVmProjectAccess(getPool());

    await expect(getComputeVmById(vm.id)).resolves.toMatchObject({
      ssh_public_key: "",
    });
    await expect(listComputeVmProjectAccess({ vm_id: vm.id })).resolves.toEqual(
      [
        expect.objectContaining({
          project_id: project,
          ssh_public_key: key,
        }),
      ],
    );
  });

  it("quarantines pre-v2 rows while retaining them for provider inventory", async () => {
    const vm = await insertComputeVm(vmInput());
    const volume = await insertComputeVolume(
      volumeInput({
        owner_account_id: vm.owner_account_id,
        project_id: vm.project_id,
        attached_vm_id: vm.id,
      }),
      10,
    );
    await getPool().query(
      `UPDATE compute_vms
       SET public_hostname=NULL, bootstrap_revision=NULL, funding_mode=NULL,
           expires_at=NOW() - interval '1 minute'
       WHERE id=$1`,
      [vm.id],
    );
    await getPool().query(
      `UPDATE compute_volumes SET role=NULL, funding_mode=NULL WHERE id=$1`,
      [volume.id],
    );

    await expect(
      listOwnedComputeVms({ owner_account_id: vm.owner_account_id }),
    ).resolves.toEqual([]);
    await expect(
      listOwnedComputeVolumes({ owner_account_id: vm.owner_account_id }),
    ).resolves.toEqual([]);
    await expect(listComputeVmsForBillingEnforcement()).resolves.toEqual([]);
    await expect(listComputeVmsForEgressMetering()).resolves.toEqual([]);
    await expect(enqueueExpiredComputeVms()).resolves.toBe(0);
    await expect(enqueueComputeEmergencyStops()).resolves.toBe(0);
    await expect(enqueueComputeReconciliation()).resolves.toBe(0);
    await expect(enqueueComputeVolumeReconciliation()).resolves.toBe(0);

    await expect(listComputeVmsForInventory()).resolves.toEqual([
      expect.objectContaining({ id: vm.id }),
    ]);
    await expect(listComputeVolumesForInventory()).resolves.toEqual([
      expect.objectContaining({ id: volume.id }),
    ]);
  });

  it("allocates a random hostname and retries a collision", async () => {
    const labels = [
      "vm-11111111111111111111111111111111",
      "vm-22222222222222222222222222222222",
    ];
    await insertComputeVm(
      vmInput({
        public_hostname: `${labels[0]}.staging.example.com`,
      }),
    );

    await expect(
      allocateComputeVmPublicHostname(
        "https://staging.example.com/",
        () => labels.shift()!,
      ),
    ).resolves.toBe("vm-22222222222222222222222222222222.staging.example.com");
  });

  it("deduplicates owner-scoped create idempotency", async () => {
    const input = vmInput();
    const first = await insertComputeVm(input);
    const second = await insertComputeVm({
      ...input,
      id: randomUUID(),
      provider_instance_id: "must-not-be-inserted",
    });
    expect(second.id).toBe(first.id);
    expect(
      await listOwnedComputeVms({ owner_account_id: input.owner_account_id }),
    ).toHaveLength(1);
  });

  it("attaches a zoneless Nebius volume to a zoneless VM", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    const volume = await insertComputeVolume(
      volumeInput({
        owner_account_id: owner,
        project_id: project,
        provider: "nebius",
        region: "us-central1",
        zone: null,
        disk_type: "ssd",
      }),
    );
    const vm = await insertComputeVm(
      vmInput({
        owner_account_id: owner,
        project_id: project,
        provider: "nebius",
        region: "us-central1",
        zone: undefined,
        machine_type: "1gpu-24vcpu-218gb",
        home_volume_id: volume.id,
      }),
    );
    expect(vm.home_volume_id).toBe(volume.id);
    await expect(getComputeVolumeById(volume.id)).resolves.toMatchObject({
      attached_vm_id: vm.id,
      attachment_state: "reserved",
    });
  });

  it("reserves a newly provisioning volume before it becomes ready", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    const volume = await insertComputeVolume(
      volumeInput({
        owner_account_id: owner,
        project_id: project,
        state: "requested",
      }),
      2,
    );

    const vm = await insertComputeVm(
      vmInput({
        owner_account_id: owner,
        project_id: project,
        home_volume_id: volume.id,
      }),
    );

    expect(vm.home_volume_id).toBe(volume.id);
    await expect(getComputeVolumeById(volume.id)).resolves.toMatchObject({
      state: "requested",
      attached_vm_id: vm.id,
      attachment_state: "reserved",
    });
  });

  it("resolves only an unambiguous VM attached to the project", async () => {
    const project = randomUUID();
    const first = await insertComputeVm(
      vmInput({ project_id: project, name: "shared-name" }),
    );
    expect(
      (
        await resolveProjectComputeVm({
          project_id: project,
          id_or_name: first.id,
        })
      )?.id,
    ).toBe(first.id);
    await insertComputeVm(
      vmInput({ project_id: project, name: "shared-name" }),
    );
    await expect(
      resolveProjectComputeVm({
        project_id: project,
        id_or_name: "shared-name",
      }),
    ).rejects.toThrow("ambiguous");
  });

  it("enforces the account admission limit across project grants", async () => {
    const owner = randomUUID();
    const project = randomUUID();
    await insertComputeVm(
      vmInput({ owner_account_id: owner, project_id: project }),
      {
        max_active_per_account: 1,
        max_active_total: 10,
      },
    );
    await expect(
      insertComputeVm(
        vmInput({
          owner_account_id: owner,
          project_id: project,
          name: "second-vm",
        }),
        {
          max_active_per_account: 1,
          max_active_total: 10,
        },
      ),
    ).rejects.toThrow("account limit reached");
    await expect(
      insertComputeVm(
        vmInput({ owner_account_id: owner, name: "other-project" }),
        {
          max_active_per_account: 1,
          max_active_total: 10,
        },
      ),
    ).rejects.toThrow("account limit reached");
  });

  it("adds SSH public keys idempotently", async () => {
    const input = vmInput();
    const vm = await insertComputeVm(input);
    const first = await addComputeVmSshPublicKey({
      id: vm.id,
      owner_account_id: input.owner_account_id,
      ssh_public_key: "ssh-ed25519 AAAASECOND second",
    });
    const duplicate = await addComputeVmSshPublicKey({
      id: vm.id,
      owner_account_id: input.owner_account_id,
      ssh_public_key: "ssh-ed25519 AAAASECOND second",
    });
    expect(first.added).toBe(true);
    expect(duplicate.added).toBe(false);
    expect(duplicate.vm.metadata.ssh_public_keys).toEqual([
      "ssh-ed25519 AAAATEST owner",
      "ssh-ed25519 AAAASECOND second",
    ]);
  });

  it("removes direct SSH public keys without changing project keys", async () => {
    const input = vmInput({
      metadata: {
        ssh_public_keys: [
          "ssh-ed25519 AAAATEST owner",
          "ssh-ed25519 AAAASECOND second",
        ],
        project_ssh_public_keys: ["ssh-ed25519 AAAAPROJECT project"],
      },
    });
    const vm = await insertComputeVm(input);
    const removed = await removeComputeVmSshPublicKey({
      id: vm.id,
      owner_account_id: input.owner_account_id,
      ssh_public_key: "ssh-ed25519 AAAATEST owner",
    });
    const duplicate = await removeComputeVmSshPublicKey({
      id: vm.id,
      owner_account_id: input.owner_account_id,
      ssh_public_key: "ssh-ed25519 AAAATEST owner",
    });

    expect(removed.removed).toBe(true);
    expect(removed.vm.ssh_public_key).toBe("ssh-ed25519 AAAASECOND second");
    expect(removed.vm.metadata.ssh_public_keys).toEqual([
      "ssh-ed25519 AAAASECOND second",
    ]);
    expect(removed.vm.metadata.project_ssh_public_keys).toEqual([
      "ssh-ed25519 AAAAPROJECT project",
    ]);
    expect(duplicate.removed).toBe(false);
  });

  it("limits SSH public key metadata growth", async () => {
    const input = vmInput({
      metadata: {
        ssh_public_keys: Array.from(
          { length: 32 },
          (_, index) => "ssh-ed25519 AAAA" + index,
        ),
      },
    });
    const vm = await insertComputeVm(input);
    await expect(
      addComputeVmSshPublicKey({
        id: vm.id,
        owner_account_id: input.owner_account_id,
        ssh_public_key: "ssh-ed25519 AAAANEW new",
      }),
    ).rejects.toThrow("SSH key limit reached (32)");
  });

  postgresIt("serializes concurrent SSH public key additions", async () => {
    const input = vmInput();
    const vm = await insertComputeVm(input);
    await Promise.all([
      addComputeVmSshPublicKey({
        id: vm.id,
        owner_account_id: input.owner_account_id,
        ssh_public_key: "ssh-ed25519 AAAAA first",
      }),
      addComputeVmSshPublicKey({
        id: vm.id,
        owner_account_id: input.owner_account_id,
        ssh_public_key: "ssh-ed25519 AAAAB second",
      }),
    ]);
    const updated = await getComputeVmById(vm.id);
    expect(new Set(updated?.metadata.ssh_public_keys)).toEqual(
      new Set([
        "ssh-ed25519 AAAATEST owner",
        "ssh-ed25519 AAAAA first",
        "ssh-ed25519 AAAAB second",
      ]),
    );
  });

  postgresIt("serializes concurrent site-wide admission", async () => {
    const limits = { max_active_per_account: 10, max_active_total: 1 };
    const results = await Promise.allSettled([
      insertComputeVm(vmInput({ name: "first-vm" }), limits),
      insertComputeVm(vmInput({ name: "second-vm" }), limits),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(
      1,
    );
    expect(
      await getPool().query(
        "SELECT id FROM compute_vms WHERE deleted_at IS NULL",
      ),
    ).toHaveProperty("rowCount", 1);
  });

  it("deduplicates active work and claims it with a worker lease", async () => {
    const vm = await insertComputeVm(vmInput());
    const first = await enqueueComputeWork({
      resource_id: vm.id,
      action: "provision",
      idempotency_key: "provision-1",
    });
    const duplicate = await enqueueComputeWork({
      resource_id: vm.id,
      action: "provision",
      idempotency_key: "provision-2",
    });
    expect(first).toBeTruthy();
    expect(duplicate).toBeUndefined();
    const claimed = await claimComputeWork({ worker_id: "worker-a", limit: 2 });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      resource_id: vm.id,
      action: "provision",
      state: "queued",
    });
  });

  it("heartbeats long-running work leases", async () => {
    const vm = await insertComputeVm(vmInput());
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "provision",
      idempotency_key: "provision-heartbeat",
    });
    const [claimed] = await claimComputeWork({
      worker_id: "worker-heartbeat",
      limit: 1,
    });
    await getPool().query(
      "UPDATE compute_resource_work SET locked_at=NOW() - interval '20 minutes' WHERE id=$1",
      [claimed.id],
    );

    await heartbeatComputeWork({
      id: claimed.id,
      worker_id: "worker-heartbeat",
      attempt: claimed.attempt,
    });

    const { rows } = await getPool().query(
      "SELECT locked_at > NOW() - interval '1 minute' AS fresh FROM compute_resource_work WHERE id=$1",
      [claimed.id],
    );
    expect(rows[0]).toEqual({ fresh: true });
  });

  it("serializes different actions for one VM across workers", async () => {
    const firstVm = await insertComputeVm(vmInput({ name: "first-vm" }));
    const secondVm = await insertComputeVm(vmInput({ name: "second-vm" }));
    await enqueueComputeWork({
      resource_id: firstVm.id,
      action: "reconcile",
      idempotency_key: "first-reconcile",
    });
    await enqueueComputeWork({
      resource_id: firstVm.id,
      action: "stop",
      idempotency_key: "first-stop",
    });
    await enqueueComputeWork({
      resource_id: secondVm.id,
      action: "provision",
      idempotency_key: "second-provision",
    });

    const firstClaim = await claimComputeWork({
      worker_id: "worker-a",
      limit: 3,
    });
    expect(firstClaim).toHaveLength(2);
    expect(new Set(firstClaim.map(({ resource_id }) => resource_id))).toEqual(
      new Set([firstVm.id, secondVm.id]),
    );
    expect(await claimComputeWork({ worker_id: "worker-b", limit: 3 })).toEqual(
      [],
    );

    const claimedFirstVm = firstClaim.find(
      ({ resource_id }) => resource_id === firstVm.id,
    )!;
    await finishComputeWork({
      id: claimedFirstVm.id,
      worker_id: "worker-a",
      attempt: claimedFirstVm.attempt,
      state: "done",
    });
    const nextClaim = await claimComputeWork({
      worker_id: "worker-b",
      limit: 3,
    });
    expect(nextClaim).toHaveLength(1);
    expect(nextClaim[0]).toMatchObject({
      resource_id: firstVm.id,
      action: "stop",
    });
  });

  it("rejects completion from a worker whose lease was reclaimed", async () => {
    const vm = await insertComputeVm(vmInput());
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "provision",
      idempotency_key: "provision-reclaimed",
    });
    const [stale] = await claimComputeWork({
      worker_id: "worker-stale",
      limit: 1,
    });
    await getPool().query(
      "UPDATE compute_resource_work SET locked_at=NOW() - interval '20 minutes' WHERE id=$1",
      [stale.id],
    );
    const [current] = await claimComputeWork({
      worker_id: "worker-current",
      limit: 1,
    });

    expect(
      await finishComputeWork({
        id: stale.id,
        worker_id: "worker-stale",
        attempt: stale.attempt,
        state: "done",
      }),
    ).toBe(false);
    const { rows } = await getPool().query(
      "SELECT state,locked_by,attempt FROM compute_resource_work WHERE id=$1",
      [stale.id],
    );
    expect(rows[0]).toEqual({
      state: "in_progress",
      locked_by: "worker-current",
      attempt: current.attempt,
    });
  });

  it.each([
    ["vm", "reconcile"],
    ["volume", "reconcile_volume"],
  ] as const)(
    "fences stale %s resource writes after lease reclamation",
    async (resourceKind, action) => {
      const resource =
        resourceKind === "vm"
          ? await insertComputeVm(vmInput())
          : await insertComputeVolume(volumeInput(), 2);
      await enqueueComputeWork({
        resource_kind: resourceKind,
        resource_id: resource.id,
        action,
        idempotency_key: `fence-${resourceKind}`,
      });
      const [stale] = await claimComputeWork({
        worker_id: "worker-stale",
        limit: 1,
      });
      await runWithComputeWorkLease(
        {
          id: stale.id,
          worker_id: "worker-stale",
          attempt: stale.attempt,
        },
        async () => {
          await getPool().query(
            "UPDATE compute_resource_work SET locked_at=NOW() - interval '20 minutes' WHERE id=$1",
            [stale.id],
          );
          const [current] = await claimComputeWork({
            worker_id: "worker-current",
            limit: 1,
          });
          expect(current.attempt).toBeGreaterThan(stale.attempt);
          const update =
            resourceKind === "vm"
              ? updateComputeVm(resource.id, { state: "failed" })
              : updateComputeVolume(resource.id, { state: "failed" });
          await expect(update).rejects.toBeInstanceOf(
            ComputeWorkLeaseLostError,
          );
        },
      );
      const currentResource =
        resourceKind === "vm"
          ? await getComputeVmById(resource.id)
          : await getComputeVolumeById(resource.id);
      expect(currentResource?.state).toBe(resource.state);
    },
  );

  it("never permits resource writes after a work generation is completed", async () => {
    const vm = await insertComputeVm(vmInput());
    await runWithComputeWorkLease(
      { id: randomUUID(), worker_id: "worker-complete", attempt: 1 },
      async () => {
        markCurrentComputeWorkLeaseCompleted();
        await expect(
          updateComputeVm(vm.id, { state: "failed" }),
        ).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
      },
    );
    expect((await getComputeVmById(vm.id))?.state).toBe(vm.state);
  });

  // Stop first, never delete first (William, Dec 18 2026): a passed
  // deletion deadline stops the VM (with the ordinary stop's final save) and
  // keeps it; nothing is deleted automatically.
  it("turns an expired lease into a durable stop, never a deletion", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    const current = await getPool().query(
      "SELECT state, desired_state, error, deleted_at FROM compute_vms WHERE id=$1",
      [vm.id],
    );
    expect(current.rows[0]).toEqual({
      state: "running",
      desired_state: "stopped",
      error: "lease expired",
      deleted_at: null,
    });
    const work = await getPool().query(
      "SELECT action, state, idempotency_key FROM compute_resource_work WHERE resource_id=$1",
      [vm.id],
    );
    expect(work.rows).toEqual([
      {
        action: "stop",
        state: "queued",
        idempotency_key: expect.stringMatching(/^lease-expired-stop:/),
      },
    ]);
    // its stop work is queued: later sweeps add nothing
    expect(await enqueueExpiredComputeVms()).toBe(0);
    const marked = await getPool().query(
      "SELECT metadata->'system_end'->>'reason' AS reason FROM compute_vms WHERE id=$1",
      [vm.id],
    );
    expect(marked.rows[0].reason).toBe("lease_expired");
  });

  it("an ordinary reconcile already in flight can't swallow the expiry stop", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "reconcile",
      idempotency_key: "ordinary",
    });
    expect(await enqueueExpiredComputeVms()).toBe(1);
    const work = await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1 ORDER BY action",
      [vm.id],
    );
    expect(work.rows.map((r) => r.action)).toEqual(["reconcile", "stop"]);
  });

  /** As if the VM's last expiry stop was queued 16 minutes ago. */
  const ageExpiryStop = async (id: string) => {
    await getPool().query(
      "UPDATE compute_resource_work SET updated_at=NOW() - interval '16 minutes' WHERE resource_id=$1",
      [id],
    );
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_set(metadata, '{system_end,queued_at}',
         to_jsonb(NOW() - interval '16 minutes')) WHERE id=$1`,
      [id],
    );
  };

  it("an expiry stop that didn't finish (its work gone, the VM not stopped) is queued again, without a second notice key", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    // the stop work finished without stopping (e.g. superseded), or was lost
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
      [vm.id],
    );
    // backoff: not again within 15 minutes of the last stop
    expect(await enqueueExpiredComputeVms()).toBe(0);
    await ageExpiryStop(vm.id);
    expect(await enqueueExpiredComputeVms()).toBe(1);
    const work = await getPool().query(
      "SELECT idempotency_key FROM compute_resource_work WHERE resource_id=$1 ORDER BY created_at",
      [vm.id],
    );
    expect(work.rows[1].idempotency_key).toMatch(/^lease-expired-stop-retry:/);
    // stopped: nothing more
    await getPool().query(
      "UPDATE compute_vms SET state='stopped' WHERE id=$1",
      [vm.id],
    );
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(0);
  });

  it("two sweeps can't both queue an expiry stop: the row-level backoff and the unique index", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    // sweep B locks the row after A committed, with a snapshot of the work
    // table from before A: it sees A's row version (queued_at now) but no
    // stop work. Simulated by hiding A's work from the check:
    await getPool().query(
      "UPDATE compute_resource_work SET state='done', updated_at=NOW() - interval '1 hour' WHERE resource_id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(0);
    // and the database refuses a second active expiry stop outright
    await getPool().query(
      "UPDATE compute_resource_work SET state='queued' WHERE resource_id=$1",
      [vm.id],
    );
    await expect(
      getPool().query(
        `INSERT INTO compute_resource_work (id, resource_kind, resource_id,
           action, idempotency_key, payload, state, attempt, created_at, updated_at)
         VALUES (gen_random_uuid(), 'vm', $1, 'stop', 'lease-expired-stop-retry:x', '{}',
                 'queued', 0, NOW(), NOW())`,
        [vm.id],
      ),
    ).rejects.toThrow(/duplicate key|unique/);
  });

  it("fresh expiries go first: blocked retries never hold up a VM still meant to run", async () => {
    const old = new Date(Date.now() - 3_600_000);
    const blocked: string[] = [];
    for (let i = 0; i < 3; i++) {
      const vm = await insertComputeVm(vmInput({ expires_at: old }));
      await getPool().query(
        "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
        [vm.id],
      );
      blocked.push(vm.id);
    }
    expect(await enqueueExpiredComputeVms(3)).toBe(3);
    // their stops finished without stopping them (still ready), long ago
    for (const id of blocked) {
      await getPool().query(
        "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
        [id],
      );
      await ageExpiryStop(id);
    }
    // a fresh expiry (later deadline than all of them)
    const fresh = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [fresh.id],
    );
    expect(await enqueueExpiredComputeVms(1)).toBe(1);
    expect((await getComputeVmById(fresh.id))?.desired_state).toBe("stopped");
    // then the retries, each once per backoff: repeated sweeps add nothing
    expect(await enqueueExpiredComputeVms(100)).toBe(3);
    expect(await enqueueExpiredComputeVms(100)).toBe(0);
    const { rows } = await getPool().query(
      `SELECT resource_id, count(*)::int AS n FROM compute_resource_work
        WHERE resource_id = ANY($1::uuid[]) GROUP BY resource_id`,
      [blocked],
    );
    expect(rows.map((r) => r.n)).toEqual([2, 2, 2]);
  });

  it("server-owned metadata never comes from a snapshot", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    await enqueueExpiredComputeVms();
    const stale = (await getComputeVmById(vm.id))!;
    expect(stale.metadata.system_end).toBeDefined();
    // the owner extends the deadline: cleared; then a stale snapshot is
    // written back: system_end does not come back
    await clearComputeVmSystemEnd(vm.id);
    await updateComputeVm(vm.id, {
      metadata: { ...stale.metadata, other: 2 },
    });
    let row = (await getComputeVmById(vm.id))!;
    expect(row.metadata.system_end).toBeUndefined();
    expect(row.metadata.other).toBe(2);
    // a snapshot can't set a marker either
    await updateComputeVm(vm.id, {
      metadata: { ...row.metadata, delete_requested_by: "forged" },
    });
    expect(
      (await getComputeVmById(vm.id))!.metadata.delete_requested_by,
    ).toBeUndefined();
    // deleteVm's marker is written on the current row: a newer key written
    // meanwhile is kept
    await getPool().query(
      `UPDATE compute_vms SET metadata=metadata || '{"billing":{"v":2},"stop_cleanup_pending":true}' WHERE id=$1`,
      [vm.id],
    );
    row = (await markComputeVmDeleteRequested(vm.id, "account"))!;
    expect(row.desired_state).toBe("deleted");
    expect(row.metadata.delete_requested_by).toBe("account");
    expect(row.metadata.billing).toEqual({ v: 2 });
    expect(row.metadata.stop_cleanup_pending).toBe(true);
  });

  it("a new expiry starts fresh: nothing carried over from a given-up one", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      `UPDATE compute_vms SET state='running', desired_state='running',
         metadata=jsonb_build_object('system_end', jsonb_build_object(
           'reason','lease_expired','retries',${LEASE_EXPIRED_STOP_RETRY_LIMIT},
           'at','2026-01-01T00:00:00Z','gave_up_at','2026-01-01T02:00:00Z'))
        WHERE id=$1`,
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    const end = (await getComputeVmById(vm.id))!.metadata.system_end;
    expect(end.retries).toBe(0);
    expect(end.gave_up_at).toBeUndefined();
    expect(new Date(end.at).valueOf()).toBeGreaterThan(Date.now() - 60_000);
    // and it is retried normally
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
      [vm.id],
    );
    await ageExpiryStop(vm.id);
    expect(await enqueueExpiredComputeVms()).toBe(1);
  });

  it("setting the deadline forgets the expiry in the same statement, only for a deadline not passed", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    await enqueueExpiredComputeVms();
    let row = (await getComputeVmById(vm.id))!;
    expect(row.error).toBe("lease expired");
    expect(row.metadata.system_end).toBeDefined();
    // a deadline still passed: nothing forgotten
    row = (await setComputeVmExpiresAt(vm.id, new Date(Date.now() - 1000)))!;
    expect(row.metadata.system_end).toBeDefined();
    expect(row.error).toBe("lease expired");
    // extended: forgotten with the error
    row = (await setComputeVmExpiresAt(
      vm.id,
      new Date(Date.now() + 3_600_000),
    ))!;
    expect(row.metadata.system_end).toBeUndefined();
    expect(row.error).toBeNull();
    // cleared (no deadline): also
    await getPool().query(
      `UPDATE compute_vms SET metadata=metadata || '{"system_end":{"reason":"lease_expired"}}' WHERE id=$1`,
      [vm.id],
    );
    row = (await setComputeVmExpiresAt(vm.id, null))!;
    expect(row.expires_at).toBeNull();
    expect(row.metadata.system_end).toBeUndefined();
  });

  it("a give-up is listed and acknowledged only for the expiry it is about", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    const at = "2026-12-18T00:00:00.000Z";
    await getPool().query(
      `UPDATE compute_vms SET state='running', desired_state='stopped',
         metadata=jsonb_build_object('system_end', jsonb_build_object(
           'reason','lease_expired','at',$2::text,
           'retries',${LEASE_EXPIRED_STOP_RETRY_LIMIT})) WHERE id=$1`,
      [vm.id, at],
    );
    expect((await listExpiredStopsGivenUp()).map((r) => r.id)).toContain(vm.id);
    // a new expiry meanwhile (fresh retries): a late ack doesn't mark it
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_build_object('system_end', jsonb_build_object(
         'reason','lease_expired','at','2026-12-19T00:00:00.000Z','retries',0)) WHERE id=$1`,
      [vm.id],
    );
    expect(await markExpiredStopGivenUp(vm.id, at)).toBe(false);
    // a deadline no longer passed: not listed
    await getPool().query(
      `UPDATE compute_vms SET expires_at=NOW() + interval '1 hour',
         metadata=jsonb_build_object('system_end', jsonb_build_object(
           'reason','lease_expired','at',$2::text,
           'retries',${LEASE_EXPIRED_STOP_RETRY_LIMIT})) WHERE id=$1`,
      [vm.id, at],
    );
    expect((await listExpiredStopsGivenUp()).map((r) => r.id)).not.toContain(
      vm.id,
    );
    expect(await markExpiredStopGivenUp(vm.id, at)).toBe(false);
  });

  it("an expiry stop is retried at most LEASE_EXPIRED_STOP_RETRY_LIMIT times, then reported once", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    const stopFailed = async () => {
      await getPool().query(
        "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
        [vm.id],
      );
      await ageExpiryStop(vm.id);
    };
    expect(await enqueueExpiredComputeVms()).toBe(1);
    for (let i = 0; i < LEASE_EXPIRED_STOP_RETRY_LIMIT; i++) {
      await stopFailed();
      expect(await listExpiredStopsGivenUp()).toEqual([]);
      expect(await enqueueExpiredComputeVms()).toBe(1);
    }
    await stopFailed();
    expect(await enqueueExpiredComputeVms()).toBe(0);
    // listed until the alert was sent (a failed alert is retried)
    expect((await listExpiredStopsGivenUp()).map((r) => r.id)).toEqual([vm.id]);
    expect((await listExpiredStopsGivenUp()).map((r) => r.id)).toEqual([vm.id]);
    expect(
      await markExpiredStopGivenUp(
        vm.id,
        (await listExpiredStopsGivenUp())[0].expiry_at,
      ),
    ).toBe(true);
    // once
    expect(await listExpiredStopsGivenUp()).toEqual([]);
    expect(
      await markExpiredStopGivenUp(
        vm.id,
        (await getComputeVmById(vm.id))!.metadata.system_end.at,
      ),
    ).toBe(false);
    // the owner extends the deadline: a fresh start (the count is cleared)
    await clearComputeVmSystemEnd(vm.id);
    const { rows } = await getPool().query(
      "SELECT metadata FROM compute_vms WHERE id=$1",
      [vm.id],
    );
    expect(rows[0].metadata.system_end).toBeUndefined();
  });

  it("the reason survives a metadata write, and is cleared only explicitly", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    await enqueueExpiredComputeVms();
    await updateComputeVm(vm.id, { metadata: { other: 1 } });
    const r = async () =>
      (
        await getPool().query("SELECT metadata FROM compute_vms WHERE id=$1", [
          vm.id,
        ])
      ).rows[0].metadata;
    expect((await r()).system_end.reason).toBe("lease_expired");
    expect((await r()).other).toBe(1);
    await clearComputeVmSystemEnd(vm.id);
    expect((await r()).system_end).toBeUndefined();
  });

  describe("deletions the system decided before stop-first", () => {
    const markDeleted = (id: string, extra = "") =>
      getPool().query(
        `UPDATE compute_vms SET state='deleting', desired_state='deleted'${extra} WHERE id=$1`,
        [id],
      );
    const legacyWork = (
      id: string,
      key: string,
      kind = "vm",
      action = "delete",
    ) =>
      getPool().query(
        `INSERT INTO compute_resource_work (id, resource_kind, resource_id,
           action, idempotency_key, payload, state, attempt, created_at, updated_at)
         VALUES (gen_random_uuid(), $3, $1, $4, $2, '{}', 'queued', 0, NOW(), NOW())`,
        [id, key, kind, action],
      );
    const deleteEvent = (id: string, kind = "vm") =>
      getPool().query(
        `INSERT INTO compute_resource_events (id, resource_kind, resource_id,
           owner_account_id, actor_kind, action, idempotency_key, status, details, created_at)
         VALUES (gen_random_uuid(), $2, $1, gen_random_uuid(), 'account', 'delete', 'del-1', 'requested', '{}', NOW())`,
        [id, kind],
      );
    const vmState = async (id: string) =>
      (
        await getPool().query(
          "SELECT state, desired_state, metadata FROM compute_vms WHERE id=$1",
          [id],
        )
      ).rows[0];

    it("a VM the system marked (legacy key, expiry error, unpaid) becomes a stop, with the reason", async () => {
      const byKey = await insertComputeVm(vmInput());
      await markDeleted(byKey.id);
      await legacyWork(byKey.id, `expire:${byKey.id}`);
      const byError = await insertComputeVm(vmInput());
      await markDeleted(byError.id, ", error='lease expired'");
      const unpaid = await insertComputeVm(
        vmInput({
          metadata: {
            billing: { enforcement: { state: "deprovision_pending" } },
          },
        }),
      );
      await markDeleted(unpaid.id);
      expect((await revertLegacySystemDeletions()).sort()).toEqual(
        [byKey.id, byError.id, unpaid.id].sort(),
      );
      for (const id of [byKey.id, byError.id, unpaid.id]) {
        const v = await vmState(id);
        expect(v.desired_state).toBe("stopped");
        expect(v.state).toBe("stopping");
        expect(v.metadata.system_end.legacy).toBe(true);
      }
      expect((await vmState(byError.id)).metadata.system_end.reason).toBe(
        "lease_expired",
      );
      expect((await vmState(unpaid.id)).metadata.system_end.reason).toBe(
        "billing_unpaid",
      );
      // once
      expect(await revertLegacySystemDeletions()).toEqual([]);
    });

    it("an explicit deletion is never undone: marker, cloud drive choice, or a delete event (e.g. the owner's deletion deduped into a legacy item)", async () => {
      const marked = await insertComputeVm(vmInput());
      await markDeleted(marked.id);
      await legacyWork(marked.id, "expire:x");
      // its owner's deleteVm, after the system's legacy job was queued
      await markComputeVmDeleteRequested(marked.id, "account");
      // a later metadata write (a stale snapshot without the key) keeps it
      await updateComputeVm(marked.id, { metadata: { other: 1 } });
      expect((await vmState(marked.id)).metadata.delete_requested_by).toBe(
        "account",
      );
      const chosen = await insertComputeVm(vmInput());
      await markDeleted(
        chosen.id,
        `, metadata=jsonb_build_object('cloud_home_on_delete','delete')`,
      );
      await legacyWork(chosen.id, "expire:y");
      // deleted before stop-first by its owner, after the system's expiry
      // (no marker then: only the event tells)
      const old = await insertComputeVm(vmInput());
      await markDeleted(old.id, ", error='lease expired'");
      await legacyWork(old.id, "expire:z");
      await deleteEvent(old.id);
      expect(await revertLegacySystemDeletions()).toEqual([]);
      for (const id of [marked.id, chosen.id, old.id]) {
        expect((await vmState(id)).desired_state).toBe("deleted");
      }
    });

    it("(control) a deletion with no sign of the system is left alone", async () => {
      const vm = await insertComputeVm(vmInput());
      await markDeleted(vm.id);
      expect(await revertLegacySystemDeletions()).toEqual([]);
      expect((await decideVmDeletion(vm.id)).decision).toBe("delete");
      expect((await vmState(vm.id)).desired_state).toBe("deleted");
    });

    it("volumes: a system deletion is cancelled (kept), an owner's is not", async () => {
      const sys = await insertComputeVolume(volumeInput(), 1);
      const owner = await insertComputeVolume(volumeInput(), 2);
      const unfunded = await insertComputeVolume(volumeInput(), 3);
      for (const v of [sys, owner, unfunded]) {
        await getPool().query(
          "UPDATE compute_volumes SET desired_state='deleted', state='deleting' WHERE id=$1",
          [v.id],
        );
      }
      await legacyWork(
        sys.id,
        `course-volume-delete:${sys.id}:e`,
        "volume",
        "delete_volume",
      );
      await legacyWork(
        owner.id,
        `billing-delete-volume:${owner.id}:t`,
        "volume",
        "delete_volume",
      );
      await deleteEvent(owner.id, "volume");
      await getPool().query(
        `UPDATE compute_volumes SET metadata=jsonb_build_object('billing',
           jsonb_build_object('enforcement', jsonb_build_object('state','unfunded')))
          WHERE id=$1`,
        [unfunded.id],
      );
      expect((await revertLegacySystemVolumeDeletions()).sort()).toEqual(
        [sys.id, unfunded.id].sort(),
      );
      expect((await getComputeVolumeById(sys.id))?.desired_state).toBe("ready");
      expect((await getComputeVolumeById(sys.id))?.state).toBe("ready");
      expect((await getComputeVolumeById(owner.id))?.desired_state).toBe(
        "deleted",
      );
    });

    it("an owner's volume deletion is never reverted, even before its event is written", async () => {
      // unfunded: what the revert looks for
      const vol = await insertComputeVolume(
        volumeInput({
          metadata: { billing: { enforcement: { state: "unfunded" } } },
        } as any),
        4,
      );
      await getPool().query(
        `UPDATE compute_volumes SET metadata=jsonb_build_object('billing',
           jsonb_build_object('enforcement', jsonb_build_object('state','unfunded')))
          WHERE id=$1`,
        [vol.id],
      );
      // deleteVolume's first statement (intent and marker); the worker's
      // revert runs before the event is written (or the hub crashed)
      const marked = await markComputeVolumeDeleteRequested(vol.id, "human");
      expect(marked?.desired_state).toBe("deleted");
      expect(await revertLegacySystemVolumeDeletions()).toEqual([]);
      // a stale snapshot written back keeps the marker, and can't forge one
      await updateComputeVolume(vol.id, { metadata: { other: 1 } as any });
      const row = (await getComputeVolumeById(vol.id))!;
      expect(row.metadata.delete_requested_by).toBe("human");
      expect(row.metadata.other).toBe(1);
      expect(row.desired_state).toBe("deleted");
      expect((await decideVolumeDeletion(vol.id)).decision).toBe("delete");
    });

    // The one place a VM or volume is removed decides under a BLOCKING row
    // lock, never on a row another transaction holds or an older copy.
    it("removal waits for a transaction holding the VM's row, then decides on the row as it is (a revert meanwhile: keep)", async () => {
      const vm = await insertComputeVm(vmInput());
      await markDeleted(vm.id, ", error='lease expired'");
      // another transaction holds the row (e.g. a batch revert in progress)
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT 1 FROM compute_vms WHERE id=$1 FOR UPDATE", [
          vm.id,
        ]);
        // the batch skips it...
        expect(await revertLegacySystemDeletions()).toEqual([]);
        // ...but the removal's decision waits for it
        let settled = false;
        const decision = decideVmDeletion(vm.id).then((d) => {
          settled = true;
          return d;
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toBe(false);
        await other.query("COMMIT");
        expect(await decision).toEqual({ decision: "keep", reverted: true });
      } finally {
        other.release();
      }
      expect((await vmState(vm.id)).desired_state).toBe("stopped");
    });

    it("a batch revert before the removal's decision: keep (never 'nothing to revert, delete')", async () => {
      const vm = await insertComputeVm(vmInput());
      await markDeleted(vm.id, ", error='lease expired'");
      const vol = await insertComputeVolume(volumeInput(), 5);
      await getPool().query(
        `UPDATE compute_volumes SET desired_state='deleted', state='deleting',
           metadata=jsonb_build_object('billing', jsonb_build_object('enforcement',
             jsonb_build_object('state','unfunded'))) WHERE id=$1`,
        [vol.id],
      );
      expect(await revertLegacySystemDeletions()).toContain(vm.id);
      expect(await revertLegacySystemVolumeDeletions()).toContain(vol.id);
      expect(await decideVmDeletion(vm.id)).toEqual({
        decision: "keep",
        reverted: false,
      });
      expect(await decideVolumeDeletion(vol.id)).toEqual({
        decision: "keep",
        reverted: false,
      });
    });

    it("a volume held by another transaction: the removal waits, then keeps a system deletion", async () => {
      const vol = await insertComputeVolume(volumeInput(), 6);
      await getPool().query(
        `UPDATE compute_volumes SET desired_state='deleted', state='deleting',
           metadata=jsonb_build_object('billing', jsonb_build_object('enforcement',
             jsonb_build_object('state','unfunded'))) WHERE id=$1`,
        [vol.id],
      );
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "SELECT 1 FROM compute_volumes WHERE id=$1 FOR UPDATE",
          [vol.id],
        );
        let settled = false;
        const decision = decideVolumeDeletion(vol.id).then((d) => {
          settled = true;
          return d;
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toBe(false);
        await other.query("COMMIT");
        expect(await decision).toEqual({ decision: "keep", reverted: true });
      } finally {
        other.release();
      }
      expect((await getComputeVolumeById(vol.id))?.desired_state).toBe("ready");
    });

    it("legacy keys", () => {
      expect(isLegacySystemDeleteKey("expire:x")).toBe(true);
      expect(isLegacySystemDeleteKey("billing-delete:x:y")).toBe(true);
      expect(isLegacySystemDeleteKey("course-delete:x:e")).toBe(true);
      expect(isLegacySystemDeleteKey("del-1")).toBe(false);
    });
  });

  it("stopped expired VMs never fill a sweep: more than a batch of them, and a running one is still found", async () => {
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 105; i++) {
      const stopped = await insertComputeVm(vmInput({ expires_at: old }));
      await getPool().query(
        "UPDATE compute_vms SET state='stopped', desired_state='stopped' WHERE id=$1",
        [stopped.id],
      );
    }
    const running = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [running.id],
    );
    expect(await enqueueExpiredComputeVms(100)).toBe(1);
    const { rows } = await getPool().query(
      "SELECT desired_state FROM compute_vms WHERE id=$1",
      [running.id],
    );
    expect(rows[0].desired_state).toBe("stopped");
  });

  it("a second expiry after the owner extended and restarted is its own stop", async () => {
    const vm = await insertComputeVm(
      vmInput({ expires_at: new Date(Date.now() - 60_000) }),
    );
    await getPool().query(
      "UPDATE compute_vms SET state='running', desired_state='running' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    // the owner extended the deadline and started it again; it passed again
    await getPool().query(
      `UPDATE compute_vms SET state='running', desired_state='running', error=NULL,
         expires_at=NOW() - interval '1 second' WHERE id=$1`,
      [vm.id],
    );
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
      [vm.id],
    );
    expect(await enqueueExpiredComputeVms()).toBe(1);
    const work = await getPool().query(
      "SELECT idempotency_key FROM compute_resource_work WHERE resource_id=$1 ORDER BY created_at",
      [vm.id],
    );
    expect(work.rows).toHaveLength(2);
    expect(work.rows[0].idempotency_key).not.toBe(work.rows[1].idempotency_key);
  });

  it("updates egress without replacing concurrent billing metadata", async () => {
    const vm = await insertComputeVm(
      vmInput({
        metadata: {
          billing: {
            funding_mode: "site-funded",
            pending_funding_mode: "account-prepaid",
          },
          runtime: { provider_status: "RUNNING" },
        },
      }),
    );

    const updated = await updateComputeVmEgressMetadata(vm.id, {
      metered_through_at: "2026-08-13T02:30:00.000Z",
      total_bytes: 1234,
      total_cost_usd: "0.000000123",
      error: null,
    });

    expect(updated?.metadata).toEqual({
      billing: {
        funding_mode: "site-funded",
        pending_funding_mode: "account-prepaid",
        egress: {
          metered_through_at: "2026-08-13T02:30:00.000Z",
          total_bytes: 1234,
          total_cost_usd: "0.000000123",
          error: null,
        },
      },
      runtime: { provider_status: "RUNNING" },
    });
  });

  it("retains the last cloud state when a later provider check fails", async () => {
    const vm = await insertComputeVm(
      vmInput({
        metadata: {
          runtime: { provider_status: "RUNNING" },
          provider_observation: {
            state: "running",
            observed_at: "2026-08-20T04:00:00.000Z",
            checked_at: "2026-08-20T04:00:00.000Z",
            error: null,
          },
        },
      }),
    );

    const updated = await updateComputeVmProviderObservation(vm.id, {
      checked_at: "2026-08-20T04:01:00.000Z",
      error: "provider API timeout",
    });

    expect(updated?.metadata).toEqual({
      runtime: { provider_status: "RUNNING" },
      provider_observation: {
        state: "running",
        observed_at: "2026-08-20T04:00:00.000Z",
        checked_at: "2026-08-20T04:01:00.000Z",
        error: "provider API timeout",
      },
    });
  });

  it("keeps budget-only VMs out of expiry while reconciling them", async () => {
    const vm = await insertComputeVm(vmInput({ expires_at: null }));
    expect(vm.expires_at).toBeNull();
    expect(await enqueueExpiredComputeVms()).toBe(0);
    expect(await enqueueComputeReconciliation()).toBe(1);
    const work = await getPool().query(
      "SELECT action, state FROM compute_resource_work WHERE resource_id=$1",
      [vm.id],
    );
    expect(work.rows).toEqual([{ action: "reconcile", state: "queued" }]);
  });

  it("does not continuously reconcile intentionally stopped Nebius VMs", async () => {
    const vm = await insertComputeVm(vmInput({ provider: "nebius" }));
    await getPool().query(
      "UPDATE compute_vms SET state='stopped', desired_state='stopped' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueComputeReconciliation()).toBe(0);
    const work = await getPool().query(
      "SELECT action, state FROM compute_resource_work WHERE resource_id=$1",
      [vm.id],
    );
    expect(work.rows).toEqual([]);
  });

  it("turns running leases into durable emergency-stop reconciliation", async () => {
    const vm = await insertComputeVm(vmInput());
    expect(await enqueueComputeEmergencyStops()).toBe(1);
    const current = await getPool().query(
      "SELECT desired_state, error FROM compute_vms WHERE id=$1",
      [vm.id],
    );
    expect(current.rows[0]).toEqual({
      desired_state: "stopped",
      error: "site-wide emergency stop requested",
    });
    const work = await getPool().query(
      "SELECT action, state FROM compute_resource_work WHERE resource_id=$1",
      [vm.id],
    );
    expect(work.rows).toEqual([{ action: "reconcile", state: "queued" }]);
  });
});

describe("compute volume durable state", () => {
  it("deduplicates volume creation and enforces the account limit", async () => {
    const input = volumeInput();
    const first = await insertComputeVolume(input, 1);
    const duplicate = await insertComputeVolume(
      { ...input, id: randomUUID(), provider_disk_id: "must-not-exist" },
      1,
    );
    expect(duplicate.id).toBe(first.id);
    await expect(
      insertComputeVolume(
        volumeInput({
          owner_account_id: input.owner_account_id,
          name: "second-volume",
        }),
        1,
      ),
    ).rejects.toThrow("volume account limit reached");
    expect(
      await listOwnedComputeVolumes({
        owner_account_id: input.owner_account_id,
      }),
    ).toHaveLength(1);
  });

  it("atomically fences a volume to one VM", async () => {
    const owner = randomUUID();
    const volume = await insertComputeVolume(
      volumeInput({ owner_account_id: owner }),
      2,
    );
    const first = await insertComputeVm(
      vmInput({
        owner_account_id: owner,
        name: "first-vm",
        home_volume_id: volume.id,
      }),
    );
    await expect(
      insertComputeVm(
        vmInput({
          owner_account_id: owner,
          name: "second-vm",
          home_volume_id: volume.id,
        }),
      ),
    ).rejects.toThrow("already reserved");
    expect(await getComputeVolumeById(volume.id)).toMatchObject({
      attached_vm_id: first.id,
      attachment_state: "reserved",
      attachment_generation: 1,
    });
    expect(await listOwnedComputeVms({ owner_account_id: owner })).toHaveLength(
      1,
    );
  });

  it("keeps volume work distinct in the durable queue", async () => {
    const volume = await insertComputeVolume(volumeInput(), 2);
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "provision_volume",
      idempotency_key: "provision-volume",
    });
    const [work] = await claimComputeWork({
      worker_id: "volume-worker",
      limit: 1,
    });
    expect(work).toMatchObject({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "provision_volume",
    });
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The temporary Hyperstack code block in the SQL paths that change a VM's or
// volume's state or deletion intent, or queue work for it, outside the
// guarded worker dispatch. Against the database (real PostgreSQL when PGHOST
// is set):
//   - a blocked Hyperstack row stays untouched (state, desired_state, error)
//     and no work is queued for it;
//   - batch paths filter it before their LIMIT: an earlier-due blocked row
//     never starves a later-due Nebius row, which is processed on the first
//     call at LIMIT 1 (expiration, emergency stops, scheduled stops, course
//     deadlines).
// Nebius rows are the controls. Nothing here replaces the block.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { enqueueComputeEmergencyStops, enqueueExpiredComputeVms } from "./db";
import { ensureComputeScheduledStopSchema } from "./schema";
import {
  enqueueScheduledComputeStops,
  requestScheduledVmState,
} from "./scheduled-stop";
import {
  enqueueCourseFundingDeadlines,
  queueCourseVmEnforcement,
  reserveCourseVmLaunch,
} from "./funding/vm-funding";
import { endCourseVolumeService } from "./funding/volume-funding";
import { enqueuePersonalTransition } from "./funding/vm-personal-cutover";
import {
  HYPERSTACK_BLOCKED,
  blockedComputeProviderIds,
  computeProviderBlocked,
  notBlockedProviderSql,
} from "./providers/hyperstack-switch";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const OWNER = "22222222-2222-4222-8222-222222222222";

async function insertVm(overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: randomUUID(),
    owner_account_id: OWNER,
    owning_bay_id: getConfiguredBayId(),
    name: "box",
    provider: "nebius",
    bootstrap_revision: 2,
    funding_mode: "account-prepaid",
    state: "ready",
    desired_state: "running",
    instance_generation: 1,
    boot_disk_id: "disk",
    metadata: {},
    ...overrides,
  };
  row.public_hostname ??= `${row.id}.example`;
  const keys = Object.keys(row);
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (${keys.join(",")})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
    keys.map((k) => row[k]),
  );
  return rows[0];
}

async function insertVolume(overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: randomUUID(),
    owner_account_id: OWNER,
    owning_bay_id: getConfiguredBayId(),
    name: "home",
    provider: "nebius",
    region: "r",
    role: "home",
    funding_mode: "account-prepaid",
    size_gb: 10,
    desired_size_gb: 10,
    state: "ready",
    desired_state: "ready",
    attachment_state: "detached",
    metadata: {},
    ...overrides,
  };
  const keys = Object.keys(row);
  const { rows } = await getPool().query<ComputeVolumeRow>(
    `INSERT INTO compute_volumes (${keys.join(",")})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
    keys.map((k) => row[k]),
  );
  return rows[0];
}

const vmState = async (id: string) =>
  (
    await getPool().query(
      "SELECT state, desired_state, error, updated_at FROM compute_vms WHERE id=$1",
      [id],
    )
  ).rows[0];
const volumeState = async (id: string) =>
  (
    await getPool().query(
      "SELECT state, desired_state, error, updated_at FROM compute_volumes WHERE id=$1",
      [id],
    )
  ).rows[0];
const work = async (id: string) =>
  (
    await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1",
      [id],
    )
  ).rows.map((r) => r.action);

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  for (const table of [
    "compute_resource_work",
    "compute_resource_events",
    "compute_vms",
    "compute_volumes",
  ]) {
    await getPool().query(`DELETE FROM ${table}`);
  }
});

describe("the provider id normalization", () => {
  it("is the same in SQL as in TypeScript", async () => {
    const ids = [
      "hyperstack",
      " HyperStack",
      "\thyperstack\r\n",
      "HYPERSTACK\n\n",
      "\u00a0hyperstack",
      "hyperstack\v",
      "hyper stack",
      "hyperstac\u212a",
      "HYPERSTAC\u212a",
      "nebius",
      "",
    ];
    for (const id of ids) {
      const { rows } = await getPool().query(
        `SELECT ${notBlockedProviderSql("$2", "$1::text")} AS allowed`,
        [id, blockedComputeProviderIds()],
      );
      expect([id, rows[0].allowed]).toEqual([id, !computeProviderBlocked(id)]);
    }
  });
});

describe("expiration", () => {
  it("an earlier-expired blocked VM never starves a later one; it stays untouched", async () => {
    // (the provider id is compared trimmed and lowercased)
    const blocked = await insertVm({
      provider: " HyperStack",
      expires_at: minutesAgo(10),
    });
    const before = await vmState(blocked.id);
    const nebius = await insertVm({ expires_at: minutesAgo(5) });
    expect(await enqueueExpiredComputeVms(1)).toBe(1);
    expect(await vmState(nebius.id)).toMatchObject({
      desired_state: "deleted",
      state: "deleting",
    });
    expect(await work(nebius.id)).toEqual(["delete"]);
    // (repeated: the deleting Nebius VM is selected again until it is
    //  deleted, and the blocked one still never is)
    await enqueueExpiredComputeVms(1);
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
  });
});

describe("emergency stops", () => {
  it("an earlier-updated blocked VM never starves a later one; it stays untouched", async () => {
    const blocked = await insertVm({
      provider: "hyperstack",
      updated_at: minutesAgo(10),
    });
    const before = await vmState(blocked.id);
    const nebius = await insertVm({ updated_at: minutesAgo(5) });
    expect(await enqueueComputeEmergencyStops(1)).toBe(1);
    expect((await vmState(nebius.id)).desired_state).toBe("stopped");
    expect(await work(nebius.id)).toEqual(["reconcile"]);
    expect(await enqueueComputeEmergencyStops(1)).toBe(0);
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
  });
});

describe("scheduled stops", () => {
  it("an earlier-due blocked VM never starves a later one; it stays untouched", async () => {
    const blocked = await insertVm({
      provider: "hyperstack",
      stop_at: minutesAgo(10),
    });
    const before = await vmState(blocked.id);
    const nebius = await insertVm({ stop_at: minutesAgo(5) });
    expect(await enqueueScheduledComputeStops(1)).toBe(1);
    expect(await vmState(nebius.id)).toMatchObject({
      desired_state: "stopped",
      state: "stopping",
    });
    expect(await work(nebius.id)).toEqual(["reconcile"]);
    expect(await enqueueScheduledComputeStops(1)).toBe(0);
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
  });

  it("a requested stop of a blocked VM is refused and writes nothing", async () => {
    const blocked = await insertVm({ provider: "hyperstack" });
    const before = await vmState(blocked.id);
    await expect(
      requestScheduledVmState({
        vm: blocked,
        desired_state: "stopped",
        actor_kind: "human",
        idempotency_key: "stop-1",
      }),
    ).rejects.toThrow(HYPERSTACK_BLOCKED);
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
    const events = await getPool().query(
      "SELECT 1 FROM compute_resource_events WHERE resource_id=$1",
      [blocked.id],
    );
    expect(events.rows).toEqual([]);
  });
});

describe("course funding (VMs)", () => {
  const courseVm = (provider: string, epoch = randomUUID()) => {
    const id = randomUUID();
    return insertVm({
      id,
      provider,
      metadata: {
        billing: {
          course_funding: {
            funding_epoch: epoch,
            binding: {
              resource_id: id,
              owner_account_id: OWNER,
              owning_bay_id: getConfiguredBayId(),
              resource_generation: 1,
              authorized_until: minutesAgo(1).toISOString(),
              stop_at: minutesAgo(1).toISOString(),
              storage_delete_at: new Date(
                Date.now() + 86_400_000,
              ).toISOString(),
            },
          },
        },
      },
    });
  };

  it("enforcement leaves a blocked VM untouched (control: Nebius is stopped)", async () => {
    const blocked = await courseVm("hyperstack");
    const before = await vmState(blocked.id);
    await queueCourseVmEnforcement(blocked, "stop");
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
    const nebius = await courseVm("nebius");
    await queueCourseVmEnforcement(nebius, "stop");
    expect((await vmState(nebius.id)).desired_state).toBe("stopped");
    expect(await work(nebius.id)).toEqual(["stop"]);
  });

  it("deadlines: a blocked VM never starves a Nebius one at LIMIT 1", async () => {
    const blocked = await courseVm("hyperstack");
    const before = await vmState(blocked.id);
    const nebius = await courseVm("nebius");
    await enqueueCourseFundingDeadlines(1);
    expect((await vmState(nebius.id)).desired_state).toBe("stopped");
    expect(await work(nebius.id)).toEqual(["stop"]);
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
  });

  it("a launch reservation for a blocked VM is refused before any write", async () => {
    const blocked = await insertVm({ provider: "hyperstack" });
    const before = await vmState(blocked.id);
    await expect(reserveCourseVmLaunch(blocked)).rejects.toThrow(
      HYPERSTACK_BLOCKED,
    );
    expect(await vmState(blocked.id)).toEqual(before);
  });
});

describe("course funding (volumes)", () => {
  const ended = async (provider: string) => {
    const epoch = randomUUID();
    const id = randomUUID();
    const past = minutesAgo(1).toISOString();
    const volume = await insertVolume({
      id,
      provider,
      metadata: {
        billing: {
          course_funding: {
            funding_epoch: epoch,
            binding: {
              resource_kind: "compute-volume",
              source: { kind: "course", pool_id: "p", grant_id: "g" },
              resource_id: id,
              owner_account_id: OWNER,
              owning_bay_id: getConfiguredBayId(),
              funding_epoch: epoch,
              authorized_until: past,
              stop_at: past,
              storage_delete_at: past,
            },
          },
        },
      },
    });
    const vm = await insertVm({ provider, home_volume_id: id });
    return { volume, vm };
  };

  it("past its deadlines: a blocked VM isn't stopped and a blocked volume isn't deleted", async () => {
    const { volume, vm } = await ended("hyperstack");
    const [vmBefore, volumeBefore] = [
      await vmState(vm.id),
      await volumeState(volume.id),
    ];
    await endCourseVolumeService(volume);
    expect(await vmState(vm.id)).toEqual(vmBefore);
    expect(await work(vm.id)).toEqual([]);
    const after = await volumeState(volume.id);
    expect([after.state, after.desired_state]).toEqual([
      volumeBefore.state,
      volumeBefore.desired_state,
    ]);
    expect(await work(volume.id)).toEqual([]);
  });

  it("(control) the same on Nebius stops the VM and deletes the volume", async () => {
    const { volume, vm } = await ended("nebius");
    await endCourseVolumeService(volume);
    expect((await vmState(vm.id)).desired_state).toBe("stopped");
    expect(await work(vm.id)).toEqual(["stop"]);
    expect((await volumeState(volume.id)).desired_state).toBe("deleted");
    expect(await work(volume.id)).toEqual(["delete_volume"]);
  });
});

describe("personal funding transitions", () => {
  it("a blocked VM is neither started nor given work (control: Nebius)", async () => {
    const blocked = await insertVm({
      provider: "hyperstack",
      state: "stopped",
      desired_state: "stopped",
    });
    const before = await vmState(blocked.id);
    await enqueuePersonalTransition(
      getPool() as any,
      blocked.id,
      "start",
      "epoch",
      "op-1",
    );
    expect(await vmState(blocked.id)).toEqual(before);
    expect(await work(blocked.id)).toEqual([]);
    const nebius = await insertVm({
      state: "stopped",
      desired_state: "stopped",
    });
    await enqueuePersonalTransition(
      getPool() as any,
      nebius.id,
      "start",
      "epoch",
      "op-2",
    );
    expect(await vmState(nebius.id)).toMatchObject({
      desired_state: "running",
      state: "starting",
    });
    expect(await work(nebius.id)).toEqual(["start"]);
  });
});

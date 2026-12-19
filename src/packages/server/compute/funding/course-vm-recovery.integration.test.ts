/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { after, before } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  COURSE_VM_RECOVERY_REFUSAL,
  recoverCourseVmDeadline,
  RECOVER_COURSE_VM_DEADLINE_ACTION,
} from "./course-vm-recovery";

// A course VM CoCalc stopped and kept when its deletion deadline passed:
// its payer (the instructor) or an admin can give it a new deadline within
// the course funding; the student, anyone else and agents cannot.

beforeAll(async () => before({ noConat: true }), 60_000);
afterAll(after);

const hour = 3600_000;

async function account(groups: string[] = []) {
  const id = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id, home_bay_id, groups) VALUES ($1,$2,$3)",
    [id, getConfiguredBayId(), groups],
  );
  return id;
}

async function courseVm(opts: {
  student: string;
  payer: string;
  stop_at?: Date;
  state?: string;
}) {
  const id = randomUUID();
  const metadata = {
    billing: {
      course_funding: {
        binding: {
          payer_account_id: opts.payer,
          stop_at: (
            opts.stop_at ?? new Date(Date.now() + 48 * hour)
          ).toISOString(),
        },
      },
    },
    system_end: { reason: "lease_expired", retries: 2 },
  };
  await getPool().query(
    `INSERT INTO compute_vms (id, owner_account_id, owning_bay_id, name,
       public_hostname, bootstrap_revision, funding_mode, state,
       desired_state, provider, instance_generation, expires_at, error,
       metadata)
     VALUES ($1,$2,$3,'course-gpu',$6,2,'account-prepaid',
       $4,$4,'gcp',1,NOW() - interval '1 hour','lease expired',$5)`,
    [
      id,
      opts.student,
      getConfiguredBayId(),
      opts.state ?? "stopped",
      metadata,
      `${id}.example`,
    ],
  );
  return id;
}

const row = async (id: string) =>
  (await getPool().query("SELECT * FROM compute_vms WHERE id=$1", [id]))
    .rows[0];
const events = async (id: string) =>
  (
    await getPool().query(
      "SELECT actor_account_id, actor_kind FROM compute_resource_events WHERE resource_id=$1 AND action=$2",
      [id, RECOVER_COURSE_VM_DEADLINE_ACTION],
    )
  ).rows;

it("the course's payer gives a stopped course VM a new deadline within the course funding, audited; a replay changes nothing", async () => {
  const student = await account();
  const payer = await account();
  const stopAt = new Date(Date.now() + 48 * hour);
  const vm = await courseVm({ student, payer, stop_at: stopAt });
  const key = randomUUID();
  // asked for longer than the course funding: bounded by its stop_at
  const recovered = await recoverCourseVmDeadline({
    account_id: payer,
    vm_id: vm,
    until: new Date(Date.now() + 1000 * hour),
    idempotency_key: key,
  });
  expect(new Date(recovered.expires_at!).valueOf()).toBe(stopAt.valueOf());
  expect(recovered.error).toBeNull();
  expect(recovered.metadata.system_end).toBeUndefined();
  expect(await events(vm)).toEqual([
    { actor_account_id: payer, actor_kind: "course-payer" },
  ]);
  // a replay: no second change or event
  await getPool().query(
    "UPDATE compute_vms SET expires_at=NOW() + interval '2 hours' WHERE id=$1",
    [vm],
  );
  await recoverCourseVmDeadline({
    account_id: payer,
    vm_id: vm,
    until: null,
    idempotency_key: key,
  });
  expect(new Date((await row(vm)).expires_at).valueOf()).toBeLessThan(
    stopAt.valueOf(),
  );
  expect(await events(vm)).toHaveLength(1);
  // recovery only extends: a deadline below the current one is refused,
  // and nothing changes
  const current = (await row(vm)).expires_at;
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: vm,
      until: new Date(new Date(current).valueOf() - hour),
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/only extends/);
  expect((await row(vm)).expires_at).toEqual(current);
  expect(await events(vm)).toHaveLength(1);
});

it("an admin (support) can do it, audited as the admin", async () => {
  const student = await account();
  const payer = await account();
  const admin = await account(["admin"]);
  const vm = await courseVm({ student, payer });
  await recoverCourseVmDeadline({
    account_id: admin,
    vm_id: vm,
    idempotency_key: randomUUID(),
  });
  expect(await events(vm)).toEqual([
    { actor_account_id: admin, actor_kind: "admin" },
  ]);
});

it("the student owner, another student, a co-instructor who isn't the payer and an agent are refused, with nothing changed", async () => {
  const student = await account();
  const payer = await account();
  const otherStudent = await account();
  const coInstructor = await account();
  const vm = await courseVm({ student, payer });
  const before = await row(vm);
  for (const account_id of [student, otherStudent, coInstructor]) {
    const err = await recoverCourseVmDeadline({
      account_id,
      vm_id: vm,
      idempotency_key: randomUUID(),
    }).catch((e) => e);
    // the one refusal: nothing about the VM, its owner or its bay
    expect(err.message).toBe(COURSE_VM_RECOVERY_REFUSAL);
  }
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      agent: true,
      vm_id: vm,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/agent/);
  const after = await row(vm);
  expect(after.expires_at).toEqual(before.expires_at);
  expect(after.metadata.system_end).toEqual(before.metadata.system_end);
  expect(await events(vm)).toEqual([]);
});

it("a VM on another bay, or none: the same refusal, nothing changed", async () => {
  const student = await account();
  const payer = await account();
  const elsewhere = await courseVm({ student, payer });
  await getPool().query(
    "UPDATE compute_vms SET owning_bay_id='another-bay' WHERE id=$1",
    [elsewhere],
  );
  const before = await row(elsewhere);
  for (const vm_id of [elsewhere, randomUUID()]) {
    const err = await recoverCourseVmDeadline({
      account_id: payer,
      vm_id,
      idempotency_key: randomUUID(),
    }).catch((e) => e);
    expect(err.message).toBe(COURSE_VM_RECOVERY_REFUSAL);
  }
  expect((await row(elsewhere)).expires_at).toEqual(before.expires_at);
  expect(await events(elsewhere)).toEqual([]);
});

it("refused for a VM that isn't stopped, or whose course funding ended", async () => {
  const student = await account();
  const payer = await account();
  const running = await courseVm({ student, payer, state: "running" });
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: running,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/stop the VM first/);
  const ended = await courseVm({
    student,
    payer,
    stop_at: new Date(Date.now() - hour),
  });
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: ended,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/course funding for this VM has ended/);
  expect(await events(running)).toEqual([]);
  expect(await events(ended)).toEqual([]);
});

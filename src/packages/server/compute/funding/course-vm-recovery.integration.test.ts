/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { after, before } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { withFundingAccountTransaction } from "./backing";
import * as vmFunding from "./vm-funding";
import { createCourseFundingPoolInTransaction } from "./pools";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";
import {
  COURSE_VM_RECOVERY_REFUSAL,
  recoverCourseVmDeadline,
  RECOVER_COURSE_VM_DEADLINE_ACTION,
} from "./course-vm-recovery";

// A course VM CoCalc stopped and kept when its deletion deadline passed:
// its payer (the instructor) or an admin can give it a new deadline within
// the course funding; the student, anyone else and agents cannot.

jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_course_funding_enabled: true,
    // (every managed VM provider's switch on, as on a site that uses them)
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));

const fixtures = fundingResourceFixtures();
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterAll(async () => {
  try {
    await fixtures.cleanup();
  } finally {
    stopRollout?.();
    await after();
  }
});

const hour = 3600_000;

async function account(groups: string[] = []) {
  const id = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id, home_bay_id, groups) VALUES ($1,$2,$3)",
    [id, getConfiguredBayId(), groups],
  );
  return id;
}

/** A course funding pool of `payer` with a grant for `student`, ending
 * `ends_in` from now. */
async function courseFunding(
  payer: string,
  student: string,
  ends_in = 48 * hour,
) {
  fixtures.add(payer, student);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  const allocation = await withFundingAccountTransaction(payer, (db) =>
    createCourseFundingPoolInTransaction(db, {
      payer_account_id: payer,
      operation_id: randomUUID(),
      terms: {
        course_project_id: randomUUID(),
        course_instance_id: randomUUID(),
        currency: "USD",
        lane: "prepaid",
        amount_usd: "50",
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + ends_in).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd: "50" }],
      },
    }),
  );
  return {
    kind: "course" as const,
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
}

/** A stopped course VM whose deadline passed; its old run's binding ended
 * with that deadline (stop_at == expires_at, as a real reservation has). */
async function courseVm(opts: {
  student: string;
  payer: string;
  state?: string;
  kind?: "course" | "personal";
  expires_at?: Date | null;
  ends_in?: number;
}) {
  const id = randomUUID();
  const source =
    opts.kind === "personal"
      ? { kind: "personal", payer_account_id: opts.payer }
      : await courseFunding(opts.payer, opts.student, opts.ends_in);
  const expired = new Date(Date.now() - hour);
  const metadata = {
    billing: {
      course_funding: {
        source,
        binding: {
          source,
          payer_account_id: opts.payer,
          stop_at: expired.toISOString(),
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
       $4,$4,'gcp',1,$7,'lease expired',$5)`,
    [
      id,
      opts.student,
      getConfiguredBayId(),
      opts.state ?? "stopped",
      metadata,
      `${id}.example`,
      opts.expires_at === undefined ? expired : opts.expires_at,
    ],
  );
  return id;
}

/** The end of the VM's course funding now: its pool's and grant's. */
async function fundingEnd(vm: string) {
  const source = (await row(vm)).metadata.billing.course_funding.source;
  const { rows } = await getPool().query(
    `SELECT LEAST(p.ends_at, g.ends_at) AS ends_at
       FROM compute_funding_pools p JOIN compute_funding_grants g ON g.pool_id=p.id
      WHERE p.id=$1 AND g.id=$2`,
    [source.pool_id, source.grant_id],
  );
  return new Date(rows[0].ends_at);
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
  const vm = await courseVm({ student, payer });
  const stopAt = await fundingEnd(vm);
  expect(stopAt.valueOf()).toBeGreaterThan(Date.now() + 47 * hour);
  const key = randomUUID();
  // asked for longer than the course funding: bounded by its end now (the
  // pool and the student's grant), not by the old run's stop_at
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
  // the course funding ended (the student's grant expired)
  const ended = await courseVm({ student, payer });
  await getPool().query(
    "UPDATE compute_funding_grants SET state='expired' WHERE id=$1",
    [(await row(ended)).metadata.billing.course_funding.source.grant_id],
  );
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

it("personal funding in the same metadata slot is not a course VM: the same refusal, nothing changed", async () => {
  const student = await account();
  const payer = await account();
  const vm = await courseVm({ student, payer, kind: "personal" });
  const before = await row(vm);
  const err = await recoverCourseVmDeadline({
    account_id: payer,
    vm_id: vm,
    idempotency_key: randomUUID(),
  }).catch((e) => e);
  expect(err.message).toBe(COURSE_VM_RECOVERY_REFUSAL);
  expect((await row(vm)).expires_at).toEqual(before.expires_at);
  expect(await events(vm)).toEqual([]);
});

it("a VM without a deadline is refused: setting one would shorten it", async () => {
  const student = await account();
  const payer = await account();
  const vm = await courseVm({ student, payer, expires_at: null });
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: vm,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/no deletion deadline to extend/);
  const after = await row(vm);
  expect(after.expires_at).toBeNull();
  expect(after.metadata.system_end).toBeDefined();
  expect(await events(vm)).toEqual([]);
});

it("a deadline too close to restart is refused with what to do, also when the course funding's end limits it", async () => {
  const student = await account();
  const payer = await account();
  const vm = await courseVm({ student, payer });
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: vm,
      until: new Date(Date.now() + 10 * 60_000),
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/at least 20 minutes from now/);
  // the course funding ends in 10 minutes
  const soon = await courseVm({ student, payer, ends_in: 10 * 60_000 });
  await expect(
    recoverCourseVmDeadline({
      account_id: payer,
      vm_id: soon,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(
    /course funding ends at .* extend the course funding first/,
  );
  expect(await events(vm)).toEqual([]);
  expect(await events(soon)).toEqual([]);
});

it("course funding held by another bay's authority: refused clearly (after authorization), nothing changed", async () => {
  const student = await account();
  const payer = await account();
  const vm = await courseVm({ student, payer });
  const before = await row(vm);
  const spy = jest
    .spyOn(vmFunding, "payerFundingIsLocal")
    .mockResolvedValue(false);
  try {
    await expect(
      recoverCourseVmDeadline({
        account_id: payer,
        vm_id: vm,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow(/managed on another server of this site/);
    // an unauthorized caller still gets only the common refusal
    const err = await recoverCourseVmDeadline({
      account_id: student,
      vm_id: vm,
      idempotency_key: randomUUID(),
    }).catch((e) => e);
    expect(err.message).toBe(COURSE_VM_RECOVERY_REFUSAL);
  } finally {
    spy.mockRestore();
  }
  expect((await row(vm)).expires_at).toEqual(before.expires_at);
  expect(await events(vm)).toEqual([]);
});

it("a failed funding-authority lookup: an unauthorized caller still gets only the common refusal; the payer is told to retry", async () => {
  const student = await account();
  const payer = await account();
  const vm = await courseVm({ student, payer });
  const spy = jest
    .spyOn(vmFunding, "payerFundingIsLocal")
    .mockRejectedValue(new Error("payer home bay unreachable"));
  try {
    const err = await recoverCourseVmDeadline({
      account_id: student,
      vm_id: vm,
      idempotency_key: randomUUID(),
    }).catch((e) => e);
    expect(err.message).toBe(COURSE_VM_RECOVERY_REFUSAL);
    // (not even asked for a caller who is neither the payer nor an admin)
    expect(spy).not.toHaveBeenCalled();
    await expect(
      recoverCourseVmDeadline({
        account_id: payer,
        vm_id: vm,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow(/can't be checked right now; try again later/);
  } finally {
    spy.mockRestore();
  }
  expect(await events(vm)).toEqual([]);
});

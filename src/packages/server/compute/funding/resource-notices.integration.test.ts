import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { deliverComputeResourceNotices } from "./resource-notices";
import { receiveComputeResourceNotice } from "@cocalc/server/notifications/compute-resource";
import type { ComputeResourceNotice } from "@cocalc/util/compute-notifications";
let mockRemote = false;
const mockDeliver = jest.fn();
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: mockRemote
      ? "remote-account-bay"
      : require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => ({}),
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayAccountLocalClient: () => ({
    computeFundingReceiveResourceNotice: mockDeliver,
  }),
}));
beforeAll(async () => before({ noConat: true }), 60000);
afterAll(after);
beforeEach(() => {
  mockRemote = false;
  mockDeliver.mockReset();
});
async function fixture(
  action = "stop",
  state = "queued",
  keyPrefix = "course-",
) {
  const account = randomUUID(),
    vm = randomUUID(),
    work = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [account, getConfiguredBayId()],
  );
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,state,desired_state,provider,instance_generation,metadata)
    VALUES ($1,$2,$3,'QA compute',$1::uuid::text || '.example',2,'account-prepaid','running','running','gcp',1,'{}')`,
    [vm, account, getConfiguredBayId()],
  );
  await getPool().query(
    `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,created_at,updated_at)
    VALUES ($1,'vm',$2,$3,$4,'{}',$5,now()-interval '1 second',now())`,
    [
      work,
      vm,
      action,
      keyPrefix === "course-"
        ? `course-${action}:${vm}:${randomUUID()}`
        : `${keyPrefix}${vm}:1:${randomUUID()}`,
      state,
    ],
  );
  return { account, vm, work };
}
async function notices(account: string) {
  return (
    await getPool().query(
      "SELECT e.payload_json FROM notification_events e JOIN notification_targets t USING(event_id) WHERE t.target_account_id=$1 ORDER BY e.created_at",
      [account],
    )
  ).rows;
}
it("delivers a durable request then a confirmed stop once each without doing provider work", async () => {
  const f = await fixture();
  await deliverComputeResourceNotices();
  await deliverComputeResourceNotices();
  expect(await notices(f.account)).toHaveLength(1);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=now() WHERE id=$1",
    [f.vm],
  );
  await getPool().query(
    "UPDATE compute_resource_work SET state='done',updated_at=now() WHERE id=$1",
    [f.work],
  );
  await deliverComputeResourceNotices();
  await deliverComputeResourceNotices();
  const rows = await notices(f.account);
  expect(rows.map((r) => r.payload_json.lifecycle_phase)).toEqual([
    "requested",
    "completed",
  ]);
  expect(rows[1].payload_json.body_markdown).toContain("not deleted");
});
it("does not report a superseded no-op work item as a completed stop", async () => {
  const f = await fixture("stop", "done");
  await deliverComputeResourceNotices();
  expect(await notices(f.account)).toHaveLength(0);
});

it("deduplicates multiple intents that converge on the same physical stop", async () => {
  const f = await fixture("stop", "done");
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=now() WHERE id=$1",
    [f.vm],
  );
  await getPool().query(
    `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,created_at,updated_at)
    SELECT $2,resource_kind,resource_id,action,idempotency_key || '-retry',payload,state,created_at,updated_at FROM compute_resource_work WHERE id=$1`,
    [f.work, randomUUID()],
  );
  await deliverComputeResourceNotices();
  expect(await notices(f.account)).toHaveLength(1);
});
it("retries an account-bay outage and a lost acknowledgement with the same identity", async () => {
  const f = await fixture("delete");
  mockRemote = true;
  mockDeliver.mockRejectedValueOnce(Error("account bay unavailable"));
  await deliverComputeResourceNotices();
  expect(await notices(f.account)).toHaveLength(0);
  mockDeliver.mockImplementationOnce(async (notice) => {
    await receiveComputeResourceNotice(notice);
    throw Error("lost acknowledgement");
  });
  await deliverComputeResourceNotices();
  expect(await notices(f.account)).toHaveLength(1);
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const calls = mockDeliver.mock.calls.filter(([n]) => n.resource_id === f.vm);
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map(([n]) => n.id)).size).toBe(1);
  expect(await notices(f.account)).toHaveLength(1);
});
it("rejects delivery at the old account home and invalid lifecycle claims", async () => {
  const f = await fixture();
  const notice: ComputeResourceNotice = {
    id: randomUUID(),
    account_id: f.account,
    resource_id: f.vm,
    resource_kind: "volume",
    resource_name: "Home",
    action: "stop",
    phase: "completed",
    observed_at: new Date().toISOString(),
  };
  await expect(receiveComputeResourceNotice(notice)).rejects.toThrow("Invalid");
  notice.resource_kind = "vm";
  await getPool().query(
    "UPDATE accounts SET home_bay_id='new-home' WHERE account_id=$1",
    [f.account],
  );
  await expect(receiveComputeResourceNotice(notice)).rejects.toThrow(
    /homed on/,
  );
  expect(await notices(f.account)).toHaveLength(0);
});

it("reports confirmed home-volume deletion without implying project notebook deletion", async () => {
  const f = await fixture("delete_volume", "done");
  const disk = randomUUID();
  await getPool().query(
    `INSERT INTO compute_volumes (id,owner_account_id,owning_bay_id,name,provider,state,desired_state,metadata,deleted_at)
    VALUES ($1,$2,$3,'Student home','gcp','deleted','deleted','{}',now())`,
    [disk, f.account, getConfiguredBayId()],
  );
  await getPool().query(
    "UPDATE compute_resource_work SET resource_kind='volume',resource_id=$2 WHERE id=$1",
    [f.work, disk],
  );
  await deliverComputeResourceNotices();
  const rows = await notices(f.account);
  expect(rows).toHaveLength(1);
  expect(rows[0].payload_json).toMatchObject({
    resource_kind: "volume",
    lifecycle_action: "delete",
    lifecycle_phase: "completed",
  });
  expect(rows[0].payload_json.body_markdown).toContain(
    "no automatic VM or volume backup",
  );
  expect(rows[0].payload_json.body_markdown).toContain(
    "notebooks saved in your CoCalc project are not deleted",
  );
});

(process.env.COCALC_TEST_USE_PGLITE ? it.skip : it)(
  "serializes duplicate delivery at account home",
  async () => {
    const f = await fixture();
    const notice: ComputeResourceNotice = {
      id: randomUUID(),
      account_id: f.account,
      resource_id: f.vm,
      resource_kind: "vm",
      resource_name: "VM",
      action: "delete",
      phase: "requested",
      observed_at: new Date().toISOString(),
    };
    await Promise.all([
      receiveComputeResourceNotice(notice),
      receiveComputeResourceNotice(notice),
    ]);
    expect(await notices(f.account)).toHaveLength(1);
  },
);

it("tells the owner when Nebius stopped a Spot VM for price (#684)", async () => {
  const f = await fixture("stop", "queued", "spot-price-stop:");
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const delivered = mockDeliver.mock.calls
    .map(([n]) => n)
    .filter((n) => n.resource_id === f.vm);
  expect(delivered).toHaveLength(1);
  expect(delivered[0].reason).toBe("spot_price_above_max");
  const rows = await notices(f.account);
  expect(rows).toHaveLength(1);
  expect(rows[0].payload_json.body_markdown).toContain(
    "spot price rose above this Spot VM's price cap",
  );
});

it("(control) other stops carry no price reason", async () => {
  const f = await fixture("stop", "queued", "volume-funding-stop:");
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const delivered = mockDeliver.mock.calls
    .map(([n]) => n)
    .filter((n) => n.resource_id === f.vm);
  expect(delivered).toHaveLength(1);
  expect(delivered[0].reason).toBeUndefined();
});

// Stop first, never delete first (William, Dec 18 2026): each way CoCalc ends
// a VM is a stop the owner is told about, with why and how to keep the VM.
it.each([
  ["lease-expired-stop:", "lease_expired", "deletion deadline passed"],
  ["billing-stop:", "billing_unpaid", "Add credit, then start it"],
])(
  "a stop when CoCalc ends a VM (%s) tells the owner why, that it is stopping and kept",
  async (prefix, reason, text) => {
    const f = await fixture("stop", "queued", prefix);
    mockRemote = true;
    mockDeliver.mockImplementation(receiveComputeResourceNotice);
    await deliverComputeResourceNotices();
    const delivered = mockDeliver.mock.calls
      .map(([n]) => n)
      .filter((n) => n.resource_id === f.vm);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      action: "stop",
      phase: "requested",
      reason,
    });
    const body = (await notices(f.account))[0].payload_json.body_markdown;
    expect(body).toContain(text);
    expect(body).toContain("CoCalc is stopping it");
    expect(body).not.toContain("final save");
    expect(body).toContain("It is kept, not deleted");
  },
);

async function makeCourseVm(vm: string, payer: string, ended: boolean) {
  const stopAt = new Date(Date.now() + (ended ? -3_600_000 : 3_600_000));
  await getPool().query(
    `UPDATE compute_vms SET metadata=$2::jsonb WHERE id=$1`,
    [
      vm,
      JSON.stringify({
        billing: {
          course_funding: {
            binding: {
              stop_at: stopAt.toISOString(),
              payer_account_id: payer,
              source: { kind: "course", payer_account_id: payer },
            },
          },
        },
      }),
    ],
  );
}

it("a course stop after its funding window: 'funding ended', to the student AND the instructor (payer)", async () => {
  const payer = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [payer, getConfiguredBayId()],
  );
  const f = await fixture("stop", "queued");
  await makeCourseVm(f.vm, payer, true);
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const student = (await notices(f.account))[0].payload_json.body_markdown;
  expect(student).toContain("ask your instructor to renew the course funding");
  const instructor = await notices(payer);
  expect(instructor).toHaveLength(1);
  // the payer's own text: a student's VM, renew the funding
  const text = instructor[0].payload_json.body_markdown;
  expect(text).toContain("A VM your course pays for (owned by a student)");
  expect(text).toContain("Renew the course funding");
  expect(text).not.toContain("ask your instructor");
  expect(text).not.toBe(student);
});

// One notice per phase per actual stop
it("an expiry stop's retry is never a second 'stopping' notice, also for a course VM", async () => {
  for (const course of [false, true]) {
    const f = await fixture("stop", "queued", "lease-expired-stop-retry:");
    if (course) await makeCourseVm(f.vm, randomUUID(), false);
    mockRemote = true;
    mockDeliver.mockImplementation(receiveComputeResourceNotice);
    await deliverComputeResourceNotices();
    expect(
      mockDeliver.mock.calls
        .map(([n]) => n)
        .filter((n) => n.resource_id === f.vm),
    ).toEqual([]);
    expect(await notices(f.account)).toEqual([]);
    mockDeliver.mockReset();
  }
});

it("the retry that actually stops the VM brings the 'stopped' notice, once", async () => {
  // the first stop finished without stopping the VM: no completion
  const f = await fixture("stop", "done", "lease-expired-stop:");
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  expect(
    mockDeliver.mock.calls
      .map(([n]) => n)
      .filter((n) => n.resource_id === f.vm),
  ).toEqual([]);
  // a retry stops it
  await getPool().query(
    `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,created_at,updated_at)
     VALUES ($1,'vm',$2,'stop',$3,'{}','done',now()-interval '1 second',now())`,
    [randomUUID(), f.vm, `lease-expired-stop-retry:${f.vm}:x:1`],
  );
  await getPool().query(
    "UPDATE compute_vms SET state='stopped', stopped_at=now() WHERE id=$1",
    [f.vm],
  );
  await deliverComputeResourceNotices();
  await deliverComputeResourceNotices();
  const delivered = mockDeliver.mock.calls
    .map(([n]) => n)
    .filter((n) => n.resource_id === f.vm);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    phase: "completed",
    reason: "lease_expired",
  });
  expect((await notices(f.account))[0].payload_json.body_markdown).toContain(
    "CoCalc stopped it",
  );
});

it("personal funding in the same metadata slot is not a course: no payer copy, no course text", async () => {
  const payer = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [payer, getConfiguredBayId()],
  );
  const f = await fixture("stop", "queued", "lease-expired-stop:");
  await getPool().query(
    `UPDATE compute_vms SET metadata=$2::jsonb WHERE id=$1`,
    [
      f.vm,
      JSON.stringify({
        billing: {
          course_funding: {
            binding: {
              stop_at: new Date(Date.now() - 3_600_000).toISOString(),
              payer_account_id: payer,
              source: { kind: "personal", payer_account_id: payer },
            },
          },
        },
      }),
    ],
  );
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const delivered = mockDeliver.mock.calls
    .map(([n]) => n)
    .filter((n) => n.resource_id === f.vm);
  expect(delivered).toHaveLength(1);
  expect(delivered[0].account_id).toBe(f.account);
  expect(delivered[0].course).toBeUndefined();
  expect(await notices(payer)).toEqual([]);
});

it("(control) a course stop inside its funding window (an outage) never says 'funding ended'", async () => {
  const payer = randomUUID();
  const f = await fixture("stop", "queued");
  await makeCourseVm(f.vm, payer, false);
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  const delivered = mockDeliver.mock.calls
    .map(([n]) => n)
    .filter((n) => n.resource_id === f.vm);
  expect(delivered[0].reason).toBeUndefined();
  expect(
    (await notices(f.account))[0].payload_json.body_markdown,
  ).not.toContain("funding ended");
});

it("(control) an ordinary reconcile is not a lifecycle notice", async () => {
  const f = await fixture("reconcile", "queued", "reconcile:");
  mockRemote = true;
  mockDeliver.mockImplementation(receiveComputeResourceNotice);
  await deliverComputeResourceNotices();
  expect(
    mockDeliver.mock.calls.filter(([n]) => n.resource_id === f.vm),
  ).toHaveLength(0);
});

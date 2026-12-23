/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What an owner whose account can't pay is told before CoCalc deletes a stopped VM's
// disk or a home volume. The funding sweeps, the database and the stored
// notifications are real; what the account has, the provider and the date are not.

import { randomUUID } from "node:crypto";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { after, before, getPool } from "@cocalc/server/test";
import { unfundedDeleteAt } from "@cocalc/util/compute-unfunded-deletion";
import { getComputeVmById } from "../db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "../schema";
import { getComputeVolumeById } from "../volume-db";
import {
  enforceComputeVmFunding,
  enforceComputeVolumeFunding,
  handleComputeWork,
} from "../worker";
import { deliverComputeResourceNotices } from "./resource-notices";

let balance: number;
let duringSnapshot: (() => void) | undefined;
// something that happens after this many reads of the account, which still say that
// it can't pay
let afterReads: { reads: number; run: () => Promise<unknown> } | undefined;
let homeBayError: string | undefined;
let sends = 0;

jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  getDedicatedHostPolicySnapshotForAccount: async () => {
    const snapshot = {
      funding_mode: "account-prepaid",
      balance,
      effective_limits: { prepaid_host_usage_limit_7d_usd: 1e6 },
      dedicated_host_window_usage: { prepaid_5h_usd: 0, prepaid_7d_usd: 0 },
    };
    const inject = duringSnapshot;
    duringSnapshot = undefined;
    inject?.();
    if (afterReads && --afterReads.reads === 0) {
      const { run } = afterReads;
      afterReads = undefined;
      await run();
    }
    return snapshot;
  },
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => {
    sends++;
    if (homeBayError) throw new Error(homeBayError);
    return {
      home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
    };
  },
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
  closeDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => true),
}));
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  getComputeVmConfig: async () => ({
    mode: "enabled",
    unfunded_volume_delete_days: 30,
    unfunded_volume_max_exposure_usd: 100,
  }),
}));
jest.mock("../provider", () => ({
  ...jest.requireActual("../provider"),
  stopProviderComputeVm: async () => undefined,
  deleteProviderComputeVm: async () => undefined,
  deleteProviderComputeVolume: async () => undefined,
  inspectProviderComputeVolume: async () => undefined,
  releaseProviderComputePublicAddress: async () => undefined,
}));

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2030-01-01T00:00:00Z");
const setTime = (now: number) =>
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
    now,
  });

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 60_000);
afterAll(async () => {
  jest.useRealTimers();
  await clear();
  await after();
});
const clear = async () => {
  for (const table of [
    "compute_resource_work",
    "compute_vms",
    "compute_volumes",
  ])
    await getPool().query(`DELETE FROM ${table}`);
};
let owner: string;
beforeEach(async () => {
  await clear();
  jest.mocked(adminAlert).mockClear();
  owner = randomUUID();
  balance = 0;
  sends = 0;
  homeBayError = undefined;
  duringSnapshot = undefined;
  afterReads = undefined;
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [owner, getConfiguredBayId()],
  );
  setTime(START);
});

const rate = (hourly_cost_usd: string) => ({
  hourly_cost_usd,
  pricing_snapshot: {},
});
async function makeVm(enforcement?: object, state = "stopped") {
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,ready_at,stopped_at,billing_state,billing_updated_at,metadata,created_at,updated_at)
     VALUES ($1,$2,$3,'box',$4,2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','i-1','on_demand','on_demand',1,$5,$6,NOW(),$7,'stopped',NOW(),$8,NOW(),NOW())`,
    [
      id,
      owner,
      getConfiguredBayId(),
      `${id}.example`,
      state,
      state === "stopped" ? "stopped" : "running",
      state === "stopped" ? new Date() : null,
      {
        billing: {
          stopped_rate: rate("0.01"),
          running_rates: { on_demand: rate("10") },
          ...(enforcement ? { enforcement } : {}),
        },
      },
    ],
  );
  return id;
}
async function makeVolume(enforcement?: object, hourly = "0.01") {
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_volumes (id,owner_account_id,owning_bay_id,name,provider,region,zone,state,desired_state,attachment_state,role,size_gb,desired_size_gb,funding_mode,billing_state,ready_at,billing_updated_at,metadata,created_at,updated_at)
     VALUES ($1,$2,$3,'data','gcp','us-west1','us-west1-a','ready','ready','detached','home',50,50,'account-prepaid','storage',NOW(),NOW(),$4,NOW(),NOW())`,
    [
      id,
      owner,
      getConfiguredBayId(),
      {
        billing: {
          rate: rate(hourly),
          ...(enforcement ? { enforcement } : {}),
        },
      },
    ],
  );
  return id;
}
const vmSweep = async (time?: number) => {
  if (time != null) setTime(START + time);
  await enforceComputeVmFunding();
};
const volumeSweep = async (time?: number) => {
  if (time != null) setTime(START + time);
  await enforceComputeVolumeFunding({ follow_ups: false });
};
const told = async (): Promise<{ title: string; body_markdown: string }[]> =>
  (
    await getPool().query(
      "SELECT e.payload_json FROM notification_events e JOIN notification_targets t USING(event_id) WHERE t.target_account_id=$1 ORDER BY e.created_at",
      [owner],
    )
  ).rows.map(({ payload_json }) => payload_json);
const queued = async (id: string) =>
  (
    await getPool().query(
      "SELECT * FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
      [id],
    )
  ).rows;
const at = (time: number) =>
  `${new Date(START + time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Runs the queued work as the worker does, and what is told then. */
async function runQueued(id: string) {
  // (nothing is told yet)
  await deliverComputeResourceNotices();
  const count = (await told()).length;
  for (const row of await queued(id)) {
    expect(await told()).toHaveLength(count);
    await handleComputeWork(row);
    // (its times are the database's)
    await getPool().query(
      "UPDATE compute_resource_work SET state='done',created_at=$2 WHERE id=$1",
      [row.id, new Date(START)],
    );
  }
  await deliverComputeResourceNotices();
}

describe("a stopped VM", () => {
  it("is deleted 3 days after its owner was told, and told again a day before", async () => {
    const id = await makeVm();
    for (const time of [0, HOUR, 5.9 * HOUR]) await vmSweep(time);
    // (the 5-hour spending window frees up by itself)
    expect(await told()).toEqual([]);
    expect(unfundedDeleteAt(await getComputeVmById(id))).toBeUndefined();

    await vmSweep(6 * HOUR);
    const date = 6 * HOUR + 3 * DAY;
    const notices = await told();
    expect(notices).toMatchObject([
      { title: "VM will be deleted: box", severity: "warning" },
    ]);
    expect(notices[0].body_markdown).toContain(`until ${at(date)} and then`);
    expect(notices[0].body_markdown).toContain("add credit to your account");
    expect(unfundedDeleteAt(await getComputeVmById(id))).toEqual(
      new Date(START + date),
    );
    for (const time of [7 * HOUR, date - DAY - 1]) await vmSweep(time);
    expect(await told()).toHaveLength(1);
    await vmSweep(date - DAY);
    await vmSweep(date - 1);
    expect(await told()).toHaveLength(2);
    expect((await told())[1].body_markdown).toContain(at(date));
    expect(await queued(id)).toEqual([]);

    await vmSweep(date);
    expect(await queued(id)).toMatchObject([{ action: "delete" }]);
    expect(await getComputeVmById(id)).toMatchObject({
      desired_state: "deleted",
    });
    await runQueued(id);
    expect((await getComputeVmById(id))!.state).toBe("deleted");
    const all = await told();
    expect(all).toHaveLength(3);
    expect(all[2]).toMatchObject({
      title: "VM deleted: box",
      body_markdown: expect.stringContaining(
        "Your account couldn't pay for it any more",
      ),
    });
  });

  it("is not deleted while its disk can be paid from what is left", async () => {
    // (not enough for an hour of the running VM, but for 3 weeks of its disk)
    balance = 5;
    const id = await makeVm(undefined, "ready");
    await vmSweep(0);
    expect(await queued(id)).toMatchObject([{ action: "stop" }]);
    await runQueued(id);
    expect(await told()).toMatchObject([
      {
        title: "VM stopped: box",
        body_markdown: expect.stringContaining(
          "Your account couldn't pay for it any more",
        ),
      },
    ]);
    for (const days of [1, 4, 30]) await vmSweep(days * DAY);
    expect(await told()).toHaveLength(1);
    expect(await getComputeVmById(id)).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      metadata: { billing: { enforcement: { state: "ok" } } },
    });
  });

  it("is kept while its owner can't be told, and then for the full time", async () => {
    const id = await makeVm();
    await vmSweep(0);
    homeBayError = "the bay is down";
    await vmSweep(6 * HOUR);
    expect(sends).toBe(1);
    // (tried again once a minute, not at every sweep)
    await vmSweep(6 * HOUR + 2000);
    expect(sends).toBe(1);
    await vmSweep(6 * HOUR + 60_000);
    expect(sends).toBe(2);
    // no date is shown that its owner wasn't told
    expect(unfundedDeleteAt(await getComputeVmById(id))).toBeUndefined();
    await vmSweep(3 * DAY);
    expect(adminAlert).not.toHaveBeenCalled();
    await vmSweep(10 * DAY);
    expect(adminAlert).toHaveBeenCalledTimes(1);
    expect(jest.mocked(adminAlert).mock.calls[0][0].body).toContain(
      "the bay is down",
    );
    expect(await queued(id)).toEqual([]);

    homeBayError = undefined;
    await vmSweep(11 * DAY);
    expect((await told())[0].body_markdown).toContain(at(14 * DAY));
    await vmSweep(13 * DAY);
    await vmSweep(14 * DAY - 1);
    expect(await queued(id)).toEqual([]);
    await vmSweep(14 * DAY);
    expect(await queued(id)).toMatchObject([{ action: "delete" }]);
    expect(await told()).toHaveLength(2);
  });

  it("is kept for a day after a late last notice", async () => {
    const id = await makeVm();
    await vmSweep(0);
    await vmSweep(6 * HOUR);
    homeBayError = "the bay is down";
    for (const days of [3, 4, 5]) await vmSweep(days * DAY);
    homeBayError = undefined;
    await vmSweep(6 * DAY);
    expect((await told())[1].body_markdown).toContain(at(7 * DAY));
    await vmSweep(7 * DAY - 1);
    expect(await queued(id)).toEqual([]);
    await vmSweep(7 * DAY);
    expect(await queued(id)).toMatchObject([{ action: "delete" }]);
  });

  it("whose time began before there were notices gets the full time from the first one", async () => {
    const past = new Date(START - 5 * DAY).toISOString();
    const id = await makeVm({
      state: "stopped_billing_blocked",
      first_detected_at: past,
      stopped_at: past,
      deprovision_after: new Date(START - 2 * DAY).toISOString(),
    });
    await vmSweep(0);
    expect(await queued(id)).toEqual([]);
    await vmSweep(6 * HOUR);
    expect((await told())[0].body_markdown).toContain(at(6 * HOUR + 3 * DAY));
    await vmSweep(3 * DAY);
    expect(await queued(id)).toEqual([]);
  });

  it("is kept if its owner pays, also at the last moment, and a later time begins anew", async () => {
    const id = await makeVm();
    const date = 6 * HOUR + 3 * DAY;
    for (const time of [0, 6 * HOUR, date - DAY]) await vmSweep(time);
    // paid once this sweep has read what the account has
    duringSnapshot = () => {
      balance = 100;
    };
    await vmSweep(date);
    expect(balance).toBe(100);
    expect(await queued(id)).toEqual([]);
    expect((await getComputeVmById(id))!.desired_state).toBe("stopped");
    await vmSweep(date + 1);
    expect(unfundedDeleteAt(await getComputeVmById(id))).toBeUndefined();

    balance = 0;
    await vmSweep(10 * DAY);
    await vmSweep(10 * DAY + 6 * HOUR);
    const notices = await told();
    expect(notices).toHaveLength(3);
    expect(notices[2].body_markdown).toContain(at(13 * DAY + 6 * HOUR));
    await vmSweep(13 * DAY);
    expect(await queued(id)).toEqual([]);
  });

  it.each([
    [
      "another hub saw that its owner paid",
      `metadata=jsonb_set(metadata,'{billing,enforcement}','{"state":"ok"}')`,
    ],
    ["its owner started it", "desired_state='running',state='starting'"],
    ["the site pays for it now", "funding_mode='site-funded'"],
    [
      "a switch of its funding is under way",
      `metadata=jsonb_set(metadata,'{billing,pending_funding_mode}','"account-postpaid"')`,
    ],
  ])(
    "is kept if, after the last look at the account, %s",
    async (_name, change) => {
      const id = await makeVm();
      const date = 6 * HOUR + 3 * DAY;
      for (const time of [0, 6 * HOUR, date - DAY]) await vmSweep(time);
      const write = async () =>
        await getPool().query(`UPDATE compute_vms SET ${change} WHERE id=$1`, [
          id,
        ]);
      // (the first read is that of the sweep, the second one the last look)
      afterReads = { reads: 2, run: write };
      await vmSweep(date);
      expect(afterReads).toBeUndefined();
      expect(await queued(id)).toEqual([]);
      expect((await getComputeVmById(id))!.desired_state).not.toBe("deleted");
    },
  );

  it("two hubs that sweep at the same time tell its owner once", async () => {
    await makeVm();
    await vmSweep(0);
    setTime(START + 6 * HOUR);
    await Promise.all([vmSweep(), vmSweep()]);
    await vmSweep(7 * HOUR);
    expect(await told()).toHaveLength(1);
  });
});

describe("a home volume", () => {
  it("is deleted 30 days after its owner was told, and told again 7 days and 1 day before", async () => {
    const id = await makeVolume();
    await volumeSweep(0);
    expect(await told()).toEqual([]);
    const begin = 6 * HOUR;
    const date = begin + 30 * DAY;
    await volumeSweep(begin);
    const [notice] = await told();
    expect(notice.title).toBe("Home volume will be deleted: data");
    expect(notice.body_markdown).toContain(at(date));
    expect(unfundedDeleteAt(await getComputeVolumeById(id))).toEqual(
      new Date(START + date),
    );
    await volumeSweep(date - 7 * DAY - 1);
    expect(await told()).toHaveLength(1);
    await volumeSweep(date - 7 * DAY);
    expect(await told()).toHaveLength(2);
    await volumeSweep(date - DAY - 1);
    expect(await told()).toHaveLength(2);
    await volumeSweep(date - DAY);
    await volumeSweep(date - 1);
    expect(await told()).toHaveLength(3);
    expect(await queued(id)).toEqual([]);
    await volumeSweep(date);
    expect(await queued(id)).toMatchObject([
      { action: "delete_volume", payload: { no_funding: true } },
    ]);
  });

  it("whose time ran out before there were notices gets the full time from the first one", async () => {
    const id = await makeVolume({
      state: "unfunded",
      first_detected_at: new Date(START - 40 * DAY).toISOString(),
      delete_after: new Date(START - 10 * DAY).toISOString(),
      estimated_exposure_usd: "1000",
    });
    await volumeSweep(0);
    expect((await told())[0].body_markdown).toContain(at(30 * DAY));
    await volumeSweep(29 * DAY);
    expect(await queued(id)).toEqual([]);
  });

  it("is kept for a shorter time if it is expensive, but its owner is always told", async () => {
    // ($100 in 100 hours, or in an hour)
    const id = await makeVolume(undefined, "1");
    const huge = await makeVolume(undefined, "100");
    await volumeSweep(0);
    await volumeSweep(6 * HOUR);
    const bodies = (await told()).map((notice) => notice.body_markdown).join();
    expect(bodies).toContain(at(106 * HOUR));
    expect(bodies).toContain(at(30 * HOUR));
    await volumeSweep(30 * HOUR - 1);
    expect(await queued(huge)).toEqual([]);
    await volumeSweep(30 * HOUR);
    expect(await queued(huge)).toHaveLength(1);
    expect(await queued(id)).toEqual([]);
  });

  it("is kept while it is attached, and if its owner pays at the last moment", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6, 82]) await volumeSweep(hours * HOUR);
    await getPool().query(
      "UPDATE compute_volumes SET attachment_state='attached' WHERE id=$1",
      [id],
    );
    await volumeSweep(107 * HOUR);
    expect(await queued(id)).toEqual([]);
    await getPool().query(
      "UPDATE compute_volumes SET attachment_state='detached' WHERE id=$1",
      [id],
    );
    duringSnapshot = () => {
      balance = 100;
    };
    await volumeSweep(108 * HOUR);
    expect(balance).toBe(100);
    expect(await queued(id)).toEqual([]);
    balance = 0;
    await volumeSweep(109 * HOUR);
    expect(await queued(id)).toHaveLength(1);
  });

  it.each([
    [
      "another hub saw that its owner paid",
      `metadata=jsonb_set(metadata,'{billing,enforcement}','{"state":"ok"}')`,
    ],
    [
      "a new VM reserved it",
      `attached_vm_id='${randomUUID()}',attachment_state='reserved'`,
    ],
    ["the site pays for it now", "funding_mode='site-funded'"],
    [
      "a switch of its funding is under way",
      `metadata=jsonb_set(metadata,'{billing,pending_funding_mode}','"account-postpaid"')`,
    ],
  ])(
    "is kept if, after the last look at the account, %s",
    async (_name, change) => {
      const id = await makeVolume(undefined, "1");
      for (const hours of [0, 6, 82]) await volumeSweep(hours * HOUR);
      const write = async () =>
        await getPool().query(
          `UPDATE compute_volumes SET ${change} WHERE id=$1`,
          [id],
        );
      afterReads = { reads: 2, run: write };
      await volumeSweep(107 * HOUR);
      expect(afterReads).toBeUndefined();
      expect(await queued(id)).toEqual([]);
      expect((await getComputeVolumeById(id))!.desired_state).toBe("ready");
    },
  );

  it("a sweep that read it before its owner paid doesn't bring the old date back", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6]) await volumeSweep(hours * HOUR);
    expect(unfundedDeleteAt(await getComputeVolumeById(id))).toBeDefined();
    const paid = { state: "ok", recovered_at: "x" };
    afterReads = {
      reads: 1,
      run: async () =>
        await getPool().query(
          "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,enforcement}',$2) WHERE id=$1",
          [id, JSON.stringify(paid)],
        ),
    };
    await volumeSweep(7 * HOUR);
    expect(afterReads).toBeUndefined();
    expect(
      (await getComputeVolumeById(id))!.metadata!.billing.enforcement,
    ).toEqual(paid);
  });
});

it("nothing is told about work from before there were these notices", async () => {
  const id = await makeVm();
  await getPool().query(
    `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,created_at,updated_at)
     VALUES ($1,'vm',$2,'stop',$3,'{}','done',$4,NOW())`,
    [randomUUID(), id, `billing-stop:${id}:x`, new Date(START - DAY)],
  );
  await deliverComputeResourceNotices();
  expect(await told()).toEqual([]);
});

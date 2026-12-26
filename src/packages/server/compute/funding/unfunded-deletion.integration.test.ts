/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What an owner whose account can't pay is told before CoCalc deletes a stopped VM's
// disk or a home volume. The funding sweeps, the database and the stored
// notifications are real; what the account has, the provider and the date are not.

import { randomUUID } from "node:crypto";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  getProjectVm,
  getProjectVolume,
  getVm,
  getVolume,
  listProjectVms,
  listProjectVolumes,
  listVms,
  listVolumes,
} from "@cocalc/server/conat/api/compute";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { after, before, getPool } from "@cocalc/server/test";
import { unfundedDeleteAt } from "@cocalc/util/compute-unfunded-deletion";
import {
  claimComputeWork,
  enqueueComputeReconciliation,
  enqueueComputeWork,
  getComputeVmById,
} from "../db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "../schema";
import { requestScheduledVmState } from "../scheduled-stop";
import {
  enqueueComputeVolumeReconciliation,
  getComputeVolumeById,
} from "../volume-db";
import { runWithComputeWorkLease } from "../work-lease";
import {
  enforceComputeVmFunding,
  enforceComputeVolumeFunding,
  handleComputeWork,
  processComputeWorkWithLease,
} from "../worker";
import { deliverComputeResourceNotices } from "./resource-notices";

let balance: number;
/** the setting compute_vm_unfunded_deletion, as this hub has cached it */
let mockSwitch = "yes";
let duringSnapshot: (() => void) | undefined;
// something that happens after this many reads of the account, which still say that
// it can't pay
let afterReads: { reads: number; run: () => Promise<unknown> } | undefined;
let homeBayError: string | undefined;
let sends = 0;
// something that happens while a notice is on its way
let duringSend: (() => unknown) | undefined;
// what becomes of the answer of the owner's home bay, once it has stored the notice
let answer: "lost" | "empty" | undefined;
const unreadable = new Set<string>();
let providerDisk: () => Promise<object | undefined>;
let stopError: string | undefined;
let billingError: string | undefined;
let providerDeletes = 0;
let deleteError: string | undefined;

jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  getDedicatedHostPolicySnapshotForAccount: async ({
    account_id,
  }: {
    account_id: string;
  }) => {
    if (unreadable.has(account_id)) throw new Error("the home bay is down");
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
// the bay where admins save the settings, if it is another one, and its answer
let mockSeed: (() => Promise<string | undefined>) | undefined;
jest.mock("@cocalc/server/cluster-config", () => {
  const actual = jest.requireActual("@cocalc/server/cluster-config");
  return {
    ...actual,
    getConfiguredClusterSeedBayId: () =>
      mockSeed ? "the-seed" : actual.getConfiguredClusterSeedBayId(),
  };
});
jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  ...jest.requireActual("@cocalc/server/inter-bay/bridge"),
  getInterBayBridge: () => ({
    bayOps: () => ({
      getSiteSettings: async () => ({
        settings: [
          { name: "compute_vm_unfunded_deletion", value: await mockSeed!() },
        ],
      }),
    }),
  }),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => {
    sends++;
    if (homeBayError) throw new Error(homeBayError);
    const inject = duringSend;
    duringSend = undefined;
    await inject?.();
    return {
      home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
    };
  },
}));
jest.mock("@cocalc/server/notifications/compute-resource", () => {
  const actual = jest.requireActual(
    "@cocalc/server/notifications/compute-resource",
  );
  return {
    receiveComputeResourceNotice: async (notice: object) => {
      const receipt = await actual.receiveComputeResourceNotice(notice);
      if (answer === "lost") throw new Error("timeout");
      return answer === "empty" ? undefined : receipt;
    },
  };
});
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    if (billingError) throw new Error(billingError);
  },
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => true),
}));
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  getComputeVmConfig: async () => ({
    mode: "enabled",
    unfunded_deletion: jest
      .requireActual("@cocalc/util/db-schema/site-defaults")
      .unfunded_deletion_switch(mockSwitch),
    unfunded_volume_delete_days: 30,
    unfunded_volume_max_exposure_usd: 100,
  }),
}));
jest.mock("../provider", () => ({
  ...jest.requireActual("../provider"),
  stopProviderComputeVm: async () => {
    if (stopError) throw new Error(stopError);
  },
  deleteProviderComputeVm: async () => {
    providerDeletes++;
    if (deleteError) throw new Error(deleteError);
  },
  deleteProviderComputeVolume: async () => {
    providerDeletes++;
    if (deleteError) throw new Error(deleteError);
  },
  inspectProviderComputeVm: async () => ({ status: "running", instance: {} }),
  inspectProviderComputeVolume: async () => await providerDisk(),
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
  await turn(null);
  jest.mocked(adminAlert).mockClear();
  owner = randomUUID();
  balance = 0;
  sends = 0;
  homeBayError = undefined;
  duringSnapshot = undefined;
  afterReads = undefined;
  mockSeed = undefined;
  duringSend = undefined;
  answer = undefined;
  unreadable.clear();
  providerDisk = async () => undefined;
  deleteError = undefined;
  stopError = undefined;
  billingError = undefined;
  providerDeletes = 0;
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [owner, getConfiguredBayId()],
  );
  setTime(START);
});

/** An admin saves the setting (null: nobody has); `seen`: and this hub knows it. */
async function turn(value: string | null, { seen = true } = {}) {
  if (seen) mockSwitch = value ?? "yes";
  await getPool().query(
    "DELETE FROM server_settings WHERE name='compute_vm_unfunded_deletion'",
  );
  if (value != null)
    await getPool().query(
      "INSERT INTO server_settings (name,value) VALUES ('compute_vm_unfunded_deletion',$1)",
      [value],
    );
}
const turnedOn = () => `yes ${randomUUID()}`;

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
    // (its times are the database's, whose clock isn't the one of the test)
    await getPool().query(
      "UPDATE compute_resource_work SET state='done',created_at=$2 WHERE id=$1",
      [row.id, new Date(0)],
    );
  }
  await deliverComputeResourceNotices();
}

/** What the worker does every 15 seconds for all that isn't deleted yet, and then with
 * the work in the queue, whether that succeeds or fails. */
async function workerTick() {
  // (a delete that failed is due: that time is compared with the database's)
  await getPool().query(
    "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{unconfirmed_delete,retry_at}',to_jsonb(NOW())) WHERE metadata ? 'unconfirmed_delete'",
  );
  await enqueueComputeReconciliation();
  await enqueueComputeVolumeReconciliation();
  await work();
}
async function work() {
  const worker_id = "test";
  // (whatever its time: that is the database's)
  await getPool().query(
    "UPDATE compute_resource_work SET not_before=NULL WHERE state='queued'",
  );
  for (;;) {
    const rows = await claimComputeWork({ worker_id, limit: 1 });
    if (!rows.length) break;
    for (const row of rows)
      await runWithComputeWorkLease(
        { id: row.id, worker_id, attempt: row.attempt },
        async () => await processComputeWorkWithLease(row, worker_id),
      );
  }
  await deliverComputeResourceNotices();
}
/** The first query with this text fails while it runs. */
async function failing(text: string, run: () => Promise<void>) {
  const pool = getPool();
  const query = pool.query.bind(pool) as (...args: any[]) => any;
  let failed = false;
  const spy = jest.spyOn(pool, "query").mockImplementation((async (
    sql: unknown,
    args: unknown,
  ) => {
    if (!failed && `${sql}`.includes(text)) {
      failed = true;
      throw new Error("the database is busy");
    }
    return await query(sql, args);
  }) as any);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  expect(failed).toBe(true);
}
const works = async (id: string, action: string) =>
  (
    await getPool().query(
      "SELECT state,payload FROM compute_resource_work WHERE resource_id=$1 AND action=$2",
      [id, action],
    )
  ).rows;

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
      // (nothing was sent to the provider: a refused delete can be undone)
      metadata: { delete_unsent: true },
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
    [
      "another hub moved the date",
      `metadata=jsonb_set(metadata,'{billing,enforcement,deletion,delete_at}','"2031-01-01T00:00:00.000Z"')`,
    ],
    [
      "a notice isn't delivered",
      `metadata=metadata #- '{billing,enforcement,deletion,notices,day,delivered_at}'`,
    ],
    ["it has another owner", `owner_account_id='${randomUUID()}'`],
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
    expect(sends).toBe(1);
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
    expect(await queued(id)).toEqual([]);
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
    [
      "another hub moved the date",
      `metadata=jsonb_set(metadata,'{billing,enforcement,deletion,delete_at}','"2031-01-01T00:00:00.000Z"')`,
    ],
    [
      "a notice isn't delivered",
      `metadata=metadata #- '{billing,enforcement,deletion,notices,day,delivered_at}'`,
    ],
    ["it has another owner", `owner_account_id='${randomUUID()}'`],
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

/** Both kinds, once their owner was told twice, and must be deleted at `date`. */
const KINDS = [
  {
    kind: "a stopped VM",
    make: async () => await makeVm(),
    sweep: vmSweep,
    get: getComputeVmById,
    table: "compute_vms",
    begin: 6 * HOUR,
    date: 6 * HOUR + 3 * DAY,
    lastDay: 6 * HOUR + 2 * DAY,
  },
  {
    // ($100 in 100 hours)
    kind: "a home volume",
    make: async () => await makeVolume(undefined, "1"),
    sweep: volumeSweep,
    get: getComputeVolumeById,
    table: "compute_volumes",
    begin: 6 * HOUR,
    date: 106 * HOUR,
    lastDay: 82 * HOUR,
  },
];
describe.each(KINDS)(
  "$kind, with other hubs and failures",
  ({ kind, make, sweep, get, table, begin, date, lastDay }) => {
    const enforcement = async (id: string) =>
      (await get(id))!.metadata!.billing.enforcement;
    const during = (run: () => Promise<unknown>) => {
      afterReads = { reads: 1, run };
    };
    const until = async (time: number) => {
      const id = await make();
      for (const t of [0, begin, lastDay]) if (t <= time) await sweep(t);
      return id;
    };

    it.each([
      ["enough", 1e4],
      // (for a VM: "at risk")
      ["a little", 1.5],
    ])(
      "gets the full time and new notices if the last look at the account finds %s money",
      async (_name, found) => {
        const id = await until(lastDay);
        const count = (await told()).length;
        // (the sweep's own look doesn't see it, and no other sweep does)
        during(async () => {
          balance = found;
        });
        await sweep(date);
        balance = 0;
        expect(await queued(id)).toEqual([]);
        expect(unfundedDeleteAt((await get(id))!)).toBeUndefined();
        const again = date + HOUR;
        for (const time of [again, again + begin - 1]) {
          await sweep(time);
          expect(await queued(id)).toEqual([]);
          expect(await told()).toHaveLength(count);
        }
        await sweep(again + begin);
        expect(await told()).toHaveLength(count + 1);
        expect(unfundedDeleteAt((await get(id))!)).toEqual(
          new Date(START + again + date),
        );
        await sweep(again + lastDay);
        await sweep(again + date - 1);
        expect(await queued(id)).toEqual([]);
        await sweep(again + date);
        expect(await queued(id)).toHaveLength(1);
      },
    );

    it("is kept if the look at the account is too old once its row can be had", async () => {
      const id = await until(lastDay);
      afterReads = {
        reads: 2,
        run: async () => setTime(START + date + 11_000),
      };
      await sweep(date);
      expect(afterReads).toBeUndefined();
      expect(await queued(id)).toEqual([]);
      expect((await get(id))!.desired_state).not.toBe("deleted");
      await sweep(date + 12_000);
      expect(await queued(id)).toHaveLength(1);
    });

    it.each([
      ["work", "compute_resource_work", "action NOT LIKE 'delete%'"],
      ["state", table, "desired_state <> 'deleted'"],
    ])(
      "is deleted by one commit: nothing is left if its %s can't be written",
      async (_name, broken, check) => {
        const id = await until(lastDay);
        await getPool().query(
          `ALTER TABLE ${broken} ADD CONSTRAINT broken CHECK (${check})`,
        );
        try {
          await sweep(date);
          expect(await queued(id)).toEqual([]);
          expect((await get(id))!.desired_state).not.toBe("deleted");
        } finally {
          await getPool().query(`ALTER TABLE ${broken} DROP CONSTRAINT broken`);
        }
        await sweep(date + 1);
        expect(await queued(id)).toMatchObject([
          { payload: { no_funding: true } },
        ]);
        expect(await get(id)).toMatchObject({ desired_state: "deleted" });
      },
    );

    it.each([
      ["when it is to be deleted", 0, false],
      ["when it is to be deleted, and it can't be paid again", 0, true],
      ["when the last notice is due", 1, false],
      ["when the last notice is due, and it can't be paid again", 1, true],
    ])(
      "a hub that read it before another one saw a payment changes nothing: %s",
      async (_name, notices, again) => {
        const time = notices ? lastDay : date;
        const id = await until(time - 1);
        const count = (await told()).length;
        let left: object | undefined;
        during(async () => {
          balance = 1e4;
          await sweep();
          balance = 0;
          if (again) {
            setTime(START + time + 1000);
            await sweep();
          }
          left = await enforcement(id);
        });
        await sweep(time);
        expect(left).not.toHaveProperty("deletion");
        if (!again) expect(left).toMatchObject({ state: "ok" });
        expect(await enforcement(id)).toEqual(left);
        expect(await told()).toHaveLength(count);
        expect(await queued(id)).toEqual([]);
      },
    );

    it.each([
      ["owner", `owner_account_id='${randomUUID()}'`],
      ["funding", "funding_mode='account-postpaid'"],
    ])(
      "nothing is decided about it if its %s changes during the look at the account",
      async (_name, change) => {
        const id = await make();
        during(
          async () =>
            await getPool().query(`UPDATE ${table} SET ${change} WHERE id=$1`, [
              id,
            ]),
        );
        await sweep(0);
        expect(afterReads).toBeUndefined();
        expect(await enforcement(id)).toBeUndefined();
      },
    );

    it("a hub that saw a payment doesn't end a later time without funding", async () => {
      const id = await until(begin);
      let left: object | undefined;
      balance = 1e4;
      during(async () => {
        await sweep();
        balance = 0;
        setTime(START + begin + 2000);
        await sweep();
        left = await enforcement(id);
      });
      await sweep(begin + 1000);
      expect(left).not.toMatchObject({ state: "ok" });
      expect(await enforcement(id)).toEqual(left);
    });

    it("a payment while a notice is on its way isn't undone by its answer", async () => {
      const id = await until(0);
      duringSend = async () => {
        balance = 1e4;
        await sweep();
      };
      await sweep(begin);
      expect(await enforcement(id)).toMatchObject({ state: "ok" });
      expect(await enforcement(id)).not.toHaveProperty("deletion");
    });

    it("a hub that read it before another one told its owner doesn't undo that", async () => {
      const id = await until(begin);
      let left: any;
      during(async () => {
        await sweep();
        left = (await enforcement(id)).deletion;
      });
      const before = sends;
      await sweep(lastDay);
      expect(left.notices.day.delivered_at).toBeDefined();
      expect(sends).toBe(before + 1);
      expect((await enforcement(id)).deletion).toEqual(left);
    });

    it("a later date is kept, whoever stored it", async () => {
      const id = await until(begin);
      const later = new Date(START + 50 * DAY).toISOString();
      duringSend = async () =>
        await getPool().query(
          `UPDATE ${table} SET metadata=jsonb_set(metadata,'{billing,enforcement,deletion,delete_at}',$2) WHERE id=$1`,
          [id, JSON.stringify(later)],
        );
      await sweep(lastDay);
      expect((await enforcement(id)).deletion).toMatchObject({
        delete_at: later,
        notices: { day: { delivered_at: expect.any(String) } },
      });
    });

    it.each([
      ["first", 0],
      ["last", 1],
    ])(
      "is kept for the full time after the %s notice arrived, however long it took",
      async (_name, last) => {
        const id = await until(last ? begin : 0);
        const sent = last ? lastDay : begin;
        duringSend = () => setTime(START + sent + 20 * HOUR);
        await sweep(sent);
        const arrived = sent + 20 * HOUR + (date - sent);
        expect((await told())[last].body_markdown).toContain(at(arrived));
        expect(unfundedDeleteAt((await get(id))!)).toEqual(
          new Date(START + arrived),
        );
        await sweep(arrived - DAY);
        await sweep(arrived - 1);
        expect(await queued(id)).toEqual([]);
        await sweep(arrived);
        expect(await queued(id)).toHaveLength(1);
      },
    );

    it("has the date that its owner was told before, if their bay's clock is behind", async () => {
      const id = await until(begin);
      duringSend = () => setTime(START + lastDay - HOUR);
      await sweep(lastDay);
      const notices = await told();
      expect(notices).toHaveLength(2);
      for (const { body_markdown } of notices)
        expect(body_markdown).toContain(at(date));
      expect(unfundedDeleteAt((await get(id))!)).toEqual(
        new Date(START + date),
      );
    });

    it.each(["lost", "empty"] as const)(
      "has the date that its owner was told, if the answer to that was %s",
      async (what) => {
        const id = await until(0);
        answer = what;
        await sweep(begin);
        expect(await told()).toHaveLength(1);
        expect(unfundedDeleteAt((await get(id))!)).toBeUndefined();
        answer = undefined;
        await sweep(begin + 5 * HOUR);
        expect(await told()).toHaveLength(1);
        expect((await told())[0].body_markdown).toContain(at(date));
        expect(unfundedDeleteAt((await get(id))!)).toEqual(
          new Date(START + date),
        );
      },
    );

    it("begins anew when its funding is switched", async () => {
      const id = await until(lastDay);
      await getPool().query(
        `UPDATE ${table} SET metadata=jsonb_set(metadata,'{billing,pending_funding_mode}','"site-funded"') WHERE id=$1`,
        [id],
      );
      await handleComputeWork({
        id: randomUUID(),
        resource_kind: kind === "a stopped VM" ? "vm" : "volume",
        resource_id: id,
        action: "funding_transition",
        payload: { funding_mode: "site-funded" },
      } as any);
      expect((await get(id))!.funding_mode).toBe("site-funded");
      expect(await enforcement(id)).toBeUndefined();
    });

    it("whose owner's account can't be read is kept, others are looked at, and an admin is told after 3 days", async () => {
      const id = await until(begin);
      const other = owner;
      owner = randomUUID();
      await getPool().query(
        "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
        [owner, getConfiguredBayId()],
      );
      await sweep(begin);
      const next = await make();
      await sweep(begin);
      unreadable.add(other);
      const alerts = () =>
        jest
          .mocked(adminAlert)
          .mock.calls.filter(([{ subject }]) =>
            subject.includes("can't be checked"),
          );
      await sweep(begin + 6 * HOUR);
      expect(await told()).toHaveLength(1);
      expect(unfundedDeleteAt((await get(next))!)).toBeDefined();
      await sweep(begin + 3 * DAY);
      expect(alerts()).toEqual([]);
      await sweep(begin + 3 * DAY + 6 * HOUR);
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0][0].subject).toContain(id);
      expect(alerts()[0][0].body).toContain("the home bay is down");
      expect(await queued(id)).toEqual([]);
      // (its date hasn't changed, but the last notice comes first)
      unreadable.clear();
      await sweep(begin + 9 * DAY);
      expect(await enforcement(id)).not.toHaveProperty("unknown_since");
      expect(await queued(id)).toEqual([]);
      await sweep(begin + 10 * DAY);
      expect(await queued(id)).toHaveLength(1);
    });
  },
);

describe("a VM that is started", () => {
  const start = async (id: string, state: string) =>
    await getPool().query(
      "UPDATE compute_vms SET desired_state='running',state=$2,instance_generation=2 WHERE id=$1",
      [id, state],
    );
  it("during the first look at the account stays started", async () => {
    const id = await makeVm();
    for (const time of [0, 6 * HOUR]) await vmSweep(time);
    afterReads = { reads: 1, run: async () => await start(id, "starting") };
    await vmSweep(7 * HOUR);
    expect(afterReads).toBeUndefined();
    expect(await getComputeVmById(id)).toMatchObject({
      desired_state: "running",
      state: "starting",
      instance_generation: 2,
    });
    expect(await queued(id)).toEqual([]);
  });

  it("and stopped between two sweeps has no date any more", async () => {
    const id = await makeVm();
    const date = 6 * HOUR + 3 * DAY;
    for (const time of [0, 6 * HOUR, date - DAY]) await vmSweep(time);
    const request = async (
      desired_state: "running" | "stopped",
      idempotency_key: string,
    ) =>
      await requestScheduledVmState({
        vm: (await getComputeVmById(id))!,
        desired_state,
        actor_kind: "human",
        idempotency_key,
      });
    const enforcement = async () =>
      (await getComputeVmById(id))!.metadata!.billing.enforcement;
    expect(await enforcement()).toHaveProperty("deletion");
    await request("running", "start-1");
    expect(await enforcement()).toBeUndefined();
    // the same request, or another one for a VM that is started, changes nothing
    const risk = { state: "at_risk" };
    await getPool().query(
      "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,enforcement}',$2) WHERE id=$1",
      [id, risk],
    );
    for (const key of ["start-1", "start-2"]) {
      await request("running", key);
      expect(await enforcement()).toEqual(risk);
    }
    await request("stopped", "stop-1");
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
      [id],
    );
    await getPool().query("DELETE FROM compute_resource_work");
    for (const time of [date, date + 5 * HOUR]) await vmSweep(time);
    expect(await queued(id)).toEqual([]);
    expect(unfundedDeleteAt((await getComputeVmById(id))!)).toBeUndefined();
    expect(await told()).toHaveLength(2);
  });

  it("and can't be paid again gets the full time and new notices", async () => {
    const id = await makeVm();
    const date = 6 * HOUR + 3 * DAY;
    for (const time of [0, 6 * HOUR, date - DAY]) await vmSweep(time);
    expect(await told()).toHaveLength(2);
    // (no sweep has seen the payment)
    await start(id, "ready");
    await vmSweep(date);
    expect(await queued(id)).toMatchObject([{ action: "stop" }]);
    expect(unfundedDeleteAt((await getComputeVmById(id))!)).toBeUndefined();
    await getPool().query(
      "UPDATE compute_vms SET state='stopped' WHERE id=$1",
      [id],
    );
    await getPool().query("UPDATE compute_resource_work SET state='done'");
    await vmSweep(date + HOUR);
    await vmSweep(date + 6 * HOUR);
    expect(await queued(id)).toEqual([]);
    expect(unfundedDeleteAt((await getComputeVmById(id))!)).toEqual(
      new Date(START + date + 6 * HOUR + 3 * DAY),
    );
  });
});

describe("a home volume", () => {
  it("that is looked at at the provider while its owner pays doesn't get the old date back", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6]) await volumeSweep(hours * HOUR);
    providerDisk = async () => {
      balance = 1e4;
      await volumeSweep();
      return { size_gb: 50, users: [] };
    };
    await handleComputeWork({
      id: randomUUID(),
      resource_kind: "volume",
      resource_id: id,
      action: "reconcile_volume",
    } as any);
    const { metadata } = (await getComputeVolumeById(id))!;
    expect(metadata).toMatchObject({ provider: { size_gb: 50 } });
    expect(metadata!.billing.enforcement).toMatchObject({ state: "ok" });
    expect(metadata!.billing.enforcement).not.toHaveProperty("deletion");
  });

  /** The work for its deletion was done so many minutes ago, by the database's clock. */
  const ago = async (minutes: number) =>
    await getPool().query(
      "UPDATE compute_resource_work SET updated_at=NOW()-$1*INTERVAL '1 minute' WHERE action='delete_volume'",
      [minutes],
    );
  const deletedByOwner = async (id: string) => {
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted',state='deleting' WHERE id=$1",
      [id],
    );
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "delete_volume",
      idempotency_key: `owner:${id}`,
    });
  };

  it("whose deletion fails is tried again 10 minutes later, and its owner told once", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6, 82, 106]) await volumeSweep(hours * HOUR);
    const count = (await told()).length;
    deleteError = "the provider is busy";
    await work();
    expect(providerDeletes).toBe(1);
    expect(await works(id, "delete_volume")).toMatchObject([
      { state: "failed" },
    ]);
    // (neither the sweep nor the worker's reconciliation tries it before)
    for (const minutes of [0, 9]) {
      await ago(minutes);
      await workerTick();
      await volumeSweep();
      await workerTick();
      expect(providerDeletes).toBe(1);
    }
    expect((await getComputeVolumeById(id))!.deleted_at).toBeNull();
    expect(await told()).toHaveLength(count);

    deleteError = undefined;
    await ago(10);
    for (const _ of [1, 2]) await volumeSweep();
    expect(await queued(id)).toMatchObject([
      { action: "delete_volume", payload: { no_funding: true } },
    ]);
    for (const _ of [1, 2, 3]) {
      await workerTick();
      await volumeSweep();
    }
    expect(providerDeletes).toBe(2);
    expect((await getComputeVolumeById(id))!.state).toBe("deleted");
    const all = await told();
    expect(all).toHaveLength(count + 1);
    expect(all.pop()).toMatchObject({
      title: "Home volume deleted: data",
      body_markdown: expect.stringContaining("couldn't pay for it"),
    });
  });

  it.each(["resize_volume", "provision_volume"])(
    "isn't deleted by %s that was queued before, and then again by its own work",
    async (action) => {
      const id = await makeVolume(undefined, "1");
      for (const hours of [0, 6, 82]) await volumeSweep(hours * HOUR);
      const count = (await told()).length;
      setTime(START + 106 * HOUR);
      if (action === "resize_volume")
        // (the sweep queues it, before it decides about the deletion)
        await getPool().query(
          "UPDATE compute_volumes SET desired_size_gb=60 WHERE id=$1",
          [id],
        );
      else
        await enqueueComputeWork({
          resource_kind: "volume",
          resource_id: id,
          action,
          idempotency_key: "before",
        });
      await enforceComputeVolumeFunding({ follow_ups: true });
      expect((await queued(id)).map((row) => row.action).sort()).toEqual([
        "delete_volume",
        action,
      ]);
      deleteError = "the provider is busy";
      await work();
      expect(await works(id, action)).toMatchObject([{ state: "done" }]);
      expect(await works(id, "delete_volume")).toMatchObject([
        { state: "failed" },
      ]);
      expect(providerDeletes).toBe(1);
      const sweepAndWork = async () => {
        await enforceComputeVolumeFunding({ follow_ups: true });
        await workerTick();
      };
      await ago(9);
      await sweepAndWork();
      expect(providerDeletes).toBe(1);
      deleteError = undefined;
      await ago(10);
      for (const _ of [1, 2]) await sweepAndWork();
      expect(providerDeletes).toBe(2);
      expect((await getComputeVolumeById(id))!.state).toBe("deleted");
      expect(await told()).toHaveLength(count + 1);
    },
  );

  it("is reported once if its work fails after the deletion", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6, 82, 106]) await volumeSweep(hours * HOUR);
    const count = (await told()).length;
    await failing("INSERT INTO compute_resource_events", work);
    expect(await works(id, "delete_volume")).toMatchObject([
      { state: "failed" },
    ]);
    expect((await getComputeVolumeById(id))!.deleted_at).not.toBeNull();
    for (const _ of [1, 2]) await workerTick();
    expect(await told()).toHaveLength(count + 1);
    expect((await told()).pop()!.title).toBe("Home volume deleted: data");
  });

  it("whose owner deletes it isn't announced, and is tried again without a wait", async () => {
    const id = await makeVolume(undefined, "1");
    await volumeSweep(0);
    await deletedByOwner(id);
    deleteError = "the provider is busy";
    await work();
    expect(providerDeletes).toBe(1);
    for (const hours of [6, 7, 200]) await volumeSweep(hours * HOUR);
    // (that is left to the reconciliation)
    expect(await queued(id)).toEqual([]);
    deleteError = undefined;
    await workerTick();
    expect(providerDeletes).toBe(2);
    expect((await getComputeVolumeById(id))!.state).toBe("deleted");
    expect(await told()).toEqual([]);
  });

  it("that the site pays for has no usage work while it is deleted, and admins are told after a day", async () => {
    const id = await makeVolume(undefined, "1");
    await getPool().query(
      "UPDATE compute_volumes SET funding_mode='site-funded',billing_updated_at=NOW()-INTERVAL '1 day' WHERE id=$1",
      [id],
    );
    await deletedByOwner(id);
    deleteError = "the provider is busy";
    await work();
    await volumeSweep();
    expect(await queued(id)).toEqual([]);
    const alerts = () =>
      jest
        .mocked(adminAlert)
        .mock.calls.filter(([{ subject }]) =>
          subject.includes("isn't deleted yet"),
        );
    expect(alerts()).toEqual([]);
    await getPool().query(
      "UPDATE compute_resource_work SET created_at=NOW()-INTERVAL '25 hours'",
    );
    // (also if it can't be tried again)
    await getPool().query(
      "UPDATE compute_volumes SET attachment_state='unknown'",
    );
    await volumeSweep();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0][0].subject).toContain(id);
    expect(alerts()[0][0].body).toContain("the provider is busy");
  });

  it("isn't tried again while a VM has it", async () => {
    const id = await makeVolume(undefined, "1");
    for (const hours of [0, 6, 82, 106]) await volumeSweep(hours * HOUR);
    await getPool().query("DELETE FROM compute_resource_work");
    await getPool().query(
      "UPDATE compute_volumes SET attachment_state='attached' WHERE id=$1",
      [id],
    );
    await volumeSweep();
    expect(await queued(id)).toEqual([]);
    await getPool().query(
      "UPDATE compute_volumes SET attachment_state='detached' WHERE id=$1",
      [id],
    );
    await volumeSweep();
    expect(await queued(id)).toHaveLength(1);
  });

  it("that can't be looked after doesn't hold up the others", async () => {
    const ids = [await makeVolume(), await makeVolume()];
    await deletedByOwner(ids[0]);
    await getPool().query(
      "UPDATE compute_volumes SET updated_at=NOW()-INTERVAL '1 hour' WHERE id=$1",
      [ids[0]],
    );
    await failing("AS late", async () => await volumeSweep(0));
    expect(
      (await getComputeVolumeById(ids[1]))!.metadata!.billing.enforcement,
    ).toMatchObject({ state: "unfunded" });
  });
});

describe("a VM whose work fails", () => {
  const date = 6 * HOUR + 3 * DAY;
  const last = async () => (await told()).pop()!.title;

  it("is deleted by the worker's reconciliation, and its owner told once", async () => {
    const id = await makeVm();
    for (const time of [0, 6 * HOUR, date - DAY, date]) await vmSweep(time);
    const count = (await told()).length;
    deleteError = "the provider is busy";
    await work();
    expect(await works(id, "delete")).toMatchObject([{ state: "failed" }]);
    expect(await told()).toHaveLength(count);
    deleteError = undefined;
    for (const _ of [1, 2, 3]) await workerTick();
    expect((await getComputeVmById(id))!.state).toBe("deleted");
    expect(await works(id, "delete")).toMatchObject([{ state: "failed" }]);
    expect(await told()).toHaveLength(count + 1);
    expect(await last()).toBe("VM deleted: box");
  });

  it("is reported once if its work fails after the deletion", async () => {
    const id = await makeVm();
    for (const time of [0, 6 * HOUR, date - DAY, date]) await vmSweep(time);
    const count = (await told()).length;
    billingError = "the ledger is busy";
    await work();
    expect(await works(id, "delete")).toMatchObject([{ state: "failed" }]);
    expect((await getComputeVmById(id))!.deleted_at).not.toBeNull();
    billingError = undefined;
    for (const _ of [1, 2]) await workerTick();
    expect(await told()).toHaveLength(count + 1);
    expect(await last()).toBe("VM deleted: box");
  });

  it("is stopped by the worker's reconciliation, and its owner told once", async () => {
    const id = await makeVm(undefined, "ready");
    stopError = "the provider is busy";
    await vmSweep(0);
    await work();
    expect(await works(id, "stop")).toMatchObject([{ state: "failed" }]);
    expect(await told()).toEqual([]);
    stopError = undefined;
    for (const _ of [1, 2, 3]) await workerTick();
    expect((await getComputeVmById(id))!.state).toBe("stopped");
    expect(await told()).toMatchObject([
      {
        title: "VM stopped: box",
        body_markdown: expect.stringContaining("couldn't pay for it"),
      },
    ]);
  });

  it("and that is started and stopped by its owner later isn't said to be unpaid", async () => {
    const id = await makeVm(undefined, "ready");
    stopError = "the provider is busy";
    await vmSweep(0);
    await work();
    expect(await works(id, "stop")).toMatchObject([{ state: "failed" }]);
    // (nor is an earlier stop this one)
    await getPool().query(
      "UPDATE compute_vms SET stopped_at=NOW()-INTERVAL '1 hour' WHERE id=$1",
      [id],
    );
    await deliverComputeResourceNotices();
    expect(await told()).toEqual([]);
    stopError = undefined;
    balance = 1e4;
    for (const desired_state of ["running", "stopped"] as const)
      await requestScheduledVmState({
        vm: (await getComputeVmById(id))!,
        desired_state,
        actor_kind: "human",
        idempotency_key: `owner-${desired_state}`,
      });
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
      [id],
    );
    await deliverComputeResourceNotices();
    expect(await told()).toEqual([]);
  });
});

it("others than the owner get the date from the API, but not why", async () => {
  const project_id = randomUUID();
  const member = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id,home_bay_id) VALUES ($1,$2)",
    [member, getConfiguredBayId()],
  );
  await getPool().query(
    "INSERT INTO projects (project_id,owning_bay_id,users) VALUES ($1,$2,$3)",
    [
      project_id,
      getConfiguredBayId(),
      { [owner]: { group: "owner" }, [member]: { group: "collaborator" } },
    ],
  );
  const vm = await makeVm();
  const volume = await makeVolume(undefined, "1");
  for (const [table, id] of [
    ["compute_vms", vm],
    ["compute_volumes", volume],
  ])
    await getPool().query(`UPDATE ${table} SET project_id=$2 WHERE id=$1`, [
      id,
      project_id,
    ]);
  const read = async () => ({
    vms: [
      ...(await listVms({ account_id: owner })),
      await getVm({ account_id: owner, id_or_name: vm }),
      ...(await listProjectVms({ account_id: member, project_id })),
      await getProjectVm({ account_id: member, project_id, id_or_name: vm }),
    ],
    volumes: [
      ...(await listVolumes({ account_id: owner })),
      await getVolume({ account_id: owner, id_or_name: volume }),
      ...(await listProjectVolumes({ account_id: member, project_id })),
      await getProjectVolume({
        account_id: member,
        project_id,
        id_or_name: volume,
      }),
    ],
  });
  for (const [time, vmDate, volumeDate] of [
    [0, null, null],
    [6 * HOUR, 6 * HOUR + 3 * DAY, 106 * HOUR],
  ] as const) {
    await vmSweep(time);
    await volumeSweep(time);
    const { vms, volumes } = await read();
    expect(vms).toHaveLength(4);
    expect(volumes).toHaveLength(4);
    for (const [resources, date] of [
      [vms, vmDate],
      [volumes, volumeDate],
    ] as const)
      for (const resource of resources) {
        expect(resource.deletes_at).toBe(
          date && new Date(START + date).toISOString(),
        );
        expect(JSON.stringify(resource)).not.toMatch(
          /enforcement|blocked|unfunded|notices|no_funding|request_drain/,
        );
      }
  }
  // its own deadline is the date if it is before
  const deadline = new Date(START + DAY);
  await getPool().query("UPDATE compute_vms SET expires_at=$1", [deadline]);
  for (const { deletes_at } of (await read()).vms)
    expect(deletes_at).toBe(deadline.toISOString());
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

describe.each([
  ["a stopped VM", 3, makeVm, vmSweep, getComputeVmById],
  ["a home volume", 30, makeVolume, volumeSweep, getComputeVolumeById],
] as [
  string,
  number,
  () => Promise<string>,
  typeof vmSweep,
  typeof getComputeVmById,
][])("%s while deletion is turned off", (_, days, make, sweep, get) => {
  /** from the first look to the last notice, a day before its date */
  const date = days * DAY + 6 * HOUR;
  async function tellAll() {
    await sweep(0);
    for (const before of [days, 7, 1])
      if (before <= days) await sweep(date - before * DAY);
  }

  it("is kept, and its owner told once, without a date", async () => {
    await turn("no");
    const id = await make();
    await sweep(0);
    await sweep(5 * HOUR);
    expect(await told()).toEqual([]);
    for (const time of [6 * HOUR, DAY, days * DAY, 100 * DAY]) {
      await sweep(time);
      expect(unfundedDeleteAt((await get(id)) as any)).toBeUndefined();
    }
    expect(await queued(id)).toEqual([]);
    const notices = await told();
    expect(notices).toHaveLength(1);
    expect(notices[0].title).toContain("isn't paid for");
    expect(notices[0].body_markdown).toContain("still charged");
    expect(notices[0].body_markdown).toContain("add credit to your account");
    expect(JSON.stringify(notices)).not.toMatch(/UTC|2030|deletes it/);
  });

  it("loses its date, and gets the full time once it is turned on again", async () => {
    const id = await make();
    await tellAll();
    expect(unfundedDeleteAt((await get(id)) as any)).toEqual(
      new Date(START + date),
    );
    const before = (await told()).length;
    await turn("no");
    await sweep(date - DAY + HOUR);
    expect(unfundedDeleteAt((await get(id)) as any)).toBeUndefined();
    await sweep(date + DAY);
    expect(await queued(id)).toEqual([]);
    await turn(turnedOn());
    const on = date + 2 * DAY;
    await sweep(on);
    expect(await queued(id)).toEqual([]);
    // (one without a date, and one with the new one)
    expect(await told()).toHaveLength(before + 2);
    expect((await told()).at(-1)!.body_markdown).toContain(at(on + days * DAY));
    for (const before of [7, 1])
      if (before < days) await sweep(on + (days - before) * DAY);
    await sweep(on + days * DAY - 1);
    expect(await queued(id)).toEqual([]);
    await sweep(on + days * DAY);
    expect(await queued(id)).toHaveLength(1);
  });

  it("isn't deleted by a date from before, if no hub saw that it was off", async () => {
    const id = await make();
    await tellAll();
    await turn(turnedOn());
    await sweep(date);
    expect(await queued(id)).toEqual([]);
    expect(unfundedDeleteAt((await get(id)) as any)).toEqual(
      new Date(START + date + days * DAY),
    );
  });

  it("is kept if it is turned off when it is to be deleted, before this hub knows it", async () => {
    const id = await make();
    await tellAll();
    for (const value of ["no", turnedOn()]) {
      await turn(value, { seen: false });
      await sweep(date);
      expect(await queued(id)).toEqual([]);
      expect(await get(id)).toMatchObject({ deleted_at: null });
    }
    await turn("yes", { seen: false });
    await sweep(date);
    expect(await queued(id)).toHaveLength(1);
  });

  const stateOf = async (id: string) => {
    const { state, desired_state, metadata } = (await get(id)) as any;
    return {
      state,
      desired_state,
      enforcement: metadata.billing.enforcement?.state,
    };
  };

  it.each(["off", "off and on again"])(
    "is kept if it is turned %s after it was ordered, before the provider is asked",
    async (to) => {
      const id = await make();
      await tellAll();
      const kept = await stateOf(id);
      await sweep(date);
      expect(await queued(id)).toHaveLength(1);
      expect(await stateOf(id)).not.toEqual(kept);
      const count = (await told()).length;
      await turn(to === "off" ? "no" : turnedOn(), { seen: false });
      await runQueued(id);
      expect(providerDeletes).toBe(0);
      expect(await stateOf(id)).toEqual(kept);
      expect(((await get(id)) as any).metadata).not.toHaveProperty(
        "unpaid_delete",
      );
      expect(((await get(id)) as any).metadata).not.toHaveProperty(
        "delete_unsent",
      );
      expect(await told()).toHaveLength(count);
      // and then it has the full time
      await turn(turnedOn());
      const on = date + DAY;
      await sweep(on);
      expect(unfundedDeleteAt((await get(id)) as any)).toEqual(
        new Date(START + on + days * DAY),
      );
      for (const before of [7, 1])
        if (before < days) await sweep(on + (days - before) * DAY);
      expect(await queued(id)).toEqual([]);
      await sweep(on + days * DAY);
      expect(await queued(id)).toHaveLength(1);
      await runQueued(id);
      expect(providerDeletes).toBe(1);
      expect(await get(id)).toMatchObject({ state: "deleted" });
    },
  );

  it("isn't ordered if the bay with the settings says otherwise, or doesn't answer", async () => {
    const id = await make();
    await tellAll();
    for (const seed of [
      async () => "no",
      async () => turnedOn(),
      async () => {
        throw new Error("the seed is down");
      },
    ]) {
      mockSeed = seed;
      await sweep(date);
      expect(await queued(id)).toEqual([]);
    }
    mockSeed = async () => "yes";
    await sweep(date);
    expect(await queued(id)).toHaveLength(1);
  });

  const table = days === 30 ? "compute_volumes" : "compute_vms";
  /** An order as a hub from before there was a switch leaves it. */
  async function earlierOrder() {
    const id = await make();
    const kept = await stateOf(id);
    await getPool().query(
      `UPDATE ${table} SET state='deleting',desired_state='deleted',
              metadata=jsonb_set(metadata,'{billing,enforcement}','{"state":"unfunded","first_detected_at":"2029-12-01T00:00:00Z"}') WHERE id=$1`,
      [id],
    );
    await enqueueComputeWork(
      days === 30
        ? {
            resource_kind: "volume",
            resource_id: id,
            action: "delete_volume",
            idempotency_key: `billing-delete-volume:${id}:2029-12-31`,
          }
        : {
            resource_id: id,
            action: "delete",
            idempotency_key: `billing-delete:${id}:2029-12-31`,
          },
    );
    return { id, kept };
  }

  it.each([null, "no", turnedOn()])(
    "isn't deleted by an order of an earlier hub, with the setting %s",
    async (value) => {
      const { id, kept } = await earlierOrder();
      await turn(value);
      await runQueued(id);
      expect(providerDeletes).toBe(0);
      expect(await stateOf(id)).toEqual(kept);
      expect(
        jest.mocked(adminAlert).mock.calls.map(([{ subject }]) => subject),
      ).toContainEqual(expect.stringMatching(`is kept: ${id}`));
      // and its owner gets all of the time and notices, if it is on
      await tellAll();
      expect(await queued(id)).toEqual([]);
      expect(await told()).toHaveLength(
        value === "no" ? 1 : days === 30 ? 3 : 2,
      );
      await sweep(date);
      expect(await queued(id)).toHaveLength(value === "no" ? 0 : 1);
    },
  );

  const isVolume = days === 30;
  /** other work of the same resource, which a worker has at the same time or before */
  const otherWork = async (id: string, action: string) => {
    await enqueueComputeWork({
      resource_kind: isVolume ? "volume" : "vm",
      resource_id: id,
      action,
      idempotency_key: randomUUID(),
    });
    const row = (await queued(id)).find((row) => row.action === action)!;
    // (a worker has it)
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE id=$1",
      [row.id],
    );
    return row;
  };
  const isKept = async (id: string, kept: unknown) => {
    expect(providerDeletes).toBe(0);
    expect(await stateOf(id)).toEqual(kept);
  };

  it.each(["the sweep", "earlier work", "nothing"])(
    "is kept if %s sees that it was turned off before its order is carried out",
    async (first) => {
      const id = await make();
      await tellAll();
      const kept = await stateOf(id);
      const earlier =
        first === "earlier work" &&
        (await otherWork(id, isVolume ? "reconcile_volume" : "reconcile"));
      await sweep(date);
      const order = (await queued(id)).find(({ action }) =>
        action.startsWith("delete"),
      )!;
      expect(order).toBeDefined();
      await turn("no");
      if (first === "the sweep") await sweep(date + 1);
      if (earlier) await handleComputeWork(earlier);
      // (a worker may have claimed it already)
      await handleComputeWork(order);
      await isKept(id, kept);
      await runQueued(id);
      await isKept(id, kept);
      // nor later
      await sweep(date + HOUR);
      expect(
        (await queued(id)).filter(({ action }) => action.startsWith("delete")),
      ).toEqual([]);
    },
  );

  it("other work that comes first doesn't count as if the provider was asked", async () => {
    const id = await make();
    await tellAll();
    const kept = await stateOf(id);
    const other = await otherWork(
      id,
      isVolume ? "reconcile_volume" : "reconcile_ssh_access",
    );
    await sweep(date);
    await handleComputeWork(other);
    await turn("no");
    await runQueued(id);
    await isKept(id, kept);
  });

  it("is kept if it is turned off while its work already runs", async () => {
    const id = await make();
    await tellAll();
    const kept = await stateOf(id);
    await sweep(date);
    const [order] = (await queued(id)).filter(({ action }) =>
      action.startsWith("delete"),
    );
    // the worker's first look at the row, before anybody turns it off
    const read = getPool().query;
    let reads = 0;
    const spy = jest
      .spyOn(getPool(), "query")
      .mockImplementation(async function (this: any, ...args: any[]) {
        const answer = await (read as any).apply(this, args);
        if (
          /FROM compute_(vms|volumes) WHERE id=\$1/.test(`${args[0]}`) &&
          !reads++
        ) {
          spy.mockRestore();
          await turn("no");
          if (isVolume) await sweep(date + 1);
        }
        return answer;
      } as any);
    try {
      await handleComputeWork(order);
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBe(1);
    await isKept(id, kept);
  });

  (isVolume ? it : it.skip)(
    "is kept if it is turned off after that, right before the provider is asked",
    async () => {
      const id = await make();
      await tellAll();
      const kept = await stateOf(id);
      await sweep(date);
      const [order] = await queued(id);
      const pool = getPool();
      const connect = pool.connect.bind(pool);
      // (it locks the row twice: when it begins, and then)
      let locks = 0;
      const spy = jest.spyOn(pool, "connect").mockImplementation(((
        // (a single query of the pool has a callback)
        ...callback: []
      ) =>
        callback.length
          ? connect(...callback)
          : (async () => {
              if (++locks === 2) await turn("no");
              return await connect();
            })()) as any);
      try {
        await handleComputeWork(order);
      } finally {
        spy.mockRestore();
      }
      expect(locks).toBe(2);
      await isKept(id, kept);
    },
  );

  (isVolume ? it : it.skip)(
    "work that is left does nothing to a volume that a VM has by now",
    async () => {
      const id = await make();
      await tellAll();
      await sweep(date);
      const [order] = await queued(id);
      await turn("no");
      await sweep(date + 1);
      await getPool().query(
        "UPDATE compute_volumes SET attachment_state='attached',attached_vm_id=$2 WHERE id=$1",
        [id, randomUUID()],
      );
      const before = await get(id);
      await handleComputeWork(order);
      expect(await get(id)).toEqual(before);
    },
  );

  it("an order of an earlier hub is taken back by the first sweep", async () => {
    const { id, kept } = await earlierOrder();
    const [order] = await queued(id);
    await turn("no");
    await sweep(0);
    await handleComputeWork(order);
    await runQueued(id);
    await isKept(id, kept);
  });

  it.each([
    ["was lost with its hub", { attempt: 1, state: "queued" }],
    ["runs", { attempt: 0, state: "in_progress" }],
    ["is tried again", { attempt: 0, state: "failed", retry: true }],
  ])(
    "one whose order of an earlier hub %s may be deleted already",
    async (_, { attempt, state, retry }: any) => {
      const { id } = await earlierOrder();
      await getPool().query(
        "UPDATE compute_resource_work SET attempt=$2,state=$3,created_at=NOW()-INTERVAL '1 hour' WHERE resource_id=$1",
        [id, attempt, state],
      );
      if (retry)
        await enqueueComputeWork({
          resource_kind: isVolume ? "volume" : "vm",
          resource_id: id,
          action: isVolume ? "delete_volume" : "delete",
          idempotency_key: `retry:${id}:${isVolume ? "delete_volume" : "delete"}:2030-01-01T00:00:00.000Z`,
        });
      await turn("no");
      await sweep(0);
      if (isVolume) await runQueued(id);
      // nobody asks the provider again, and nobody says that it is ready
      expect(providerDeletes).toBe(0);
      expect(await get(id)).toMatchObject({ desired_state: "deleted" });
      if (!isVolume) return;
      await sweep(2 * DAY);
      expect(await queued(id)).toEqual(
        state === "in_progress" ? expect.anything() : [],
      );
      expect(providerDeletes).toBe(0);
    },
  );

  it.each(isVolume ? ["failed"] : ["failed", "worked"])(
    "nobody says that it is back, if an earlier hub has tried this one's order meanwhile and that %s",
    async (how) => {
      const id = await make();
      await tellAll();
      await sweep(date);
      // (that hub takes no mark away, and writes no `retry_at`)
      const left = isVolume
        ? {}
        : how === "failed"
          ? { unconfirmed_delete: { at: new Date(), error: "no answer" } }
          : { provider_deleted_at: new Date() };
      await getPool().query(
        `UPDATE ${table} SET error='no answer',metadata=metadata || $2::jsonb WHERE id=$1`,
        [id, JSON.stringify(left)],
      );
      await getPool().query(
        "UPDATE compute_resource_work SET attempt=1 WHERE resource_id=$1",
        [id],
      );
      await turn("no");
      await sweep(date + 1);
      expect(await get(id)).toMatchObject({ desired_state: "deleted" });
      await runQueued(id);
      expect(await get(id)).toMatchObject({
        desired_state: "deleted",
        state: isVolume ? "deleting" : "deleted",
      });
      expect(providerDeletes).toBe(isVolume || how === "worked" ? 0 : 1);
    },
  );

  it("is deleted if a person asked an earlier hub for it after that", async () => {
    const { id } = await earlierOrder();
    await getPool().query(
      "UPDATE compute_resource_work SET state='done',created_at=NOW()-INTERVAL '1 hour' WHERE resource_id=$1",
      [id],
    );
    await enqueueComputeWork({
      ...(days === 30
        ? { resource_kind: "volume", action: "delete_volume" }
        : { action: "delete" }),
      resource_id: id,
      idempotency_key: randomUUID(),
    });
    await turn("no");
    await runQueued(id);
    expect(providerDeletes).toBe(1);
  });

  it("an unpaid one is in the admins' alerts while it is off", async () => {
    await turn("no");
    const id = await make();
    await sweep(0);
    expect(
      jest
        .mocked(adminAlert)
        .mock.calls.map(([{ body }]) => body)
        .join(),
    ).toMatch(new RegExp(`${id}.*Automatic deletion is turned off`));
  });

  it("nothing is told or ordered if it is turned off in the first hour", async () => {
    const id = await make();
    await sweep(0);
    await turn("no");
    await sweep(HOUR);
    expect(await told()).toEqual([]);
    await sweep(100 * DAY);
    expect(await queued(id)).toEqual([]);
    expect(JSON.stringify(await told())).not.toMatch(/UTC|deletes it/);
  });

  it("is deleted if its owner asked for that too", async () => {
    const id = await make();
    await tellAll();
    await sweep(date);
    await turn("no");
    await getPool().query(
      `UPDATE compute_${days === 30 ? "volumes" : "vms"} SET metadata=metadata || '{"delete_requested":true}' WHERE id=$1`,
      [id],
    );
    await runQueued(id);
    expect(providerDeletes).toBe(1);
    expect(await get(id)).toMatchObject({ state: "deleted" });
  });
});

describe("turned off after the provider was asked to delete it", () => {
  const date = (days: number) => days * DAY + 6 * HOUR;
  async function failOnce(id: string) {
    deleteError = "the answer was lost";
    const [row] = await queued(id);
    await expect(handleComputeWork(row)).rejects.toThrow(deleteError);
    await getPool().query(
      "UPDATE compute_resource_work SET state='failed',updated_at=NOW()-INTERVAL '1 hour',created_at=NOW()-INTERVAL '2 days' WHERE id=$1",
      [row.id],
    );
    expect(providerDeletes).toBe(1);
    deleteError = undefined;
    await turn("no");
    return row;
  }

  it("a volume isn't tried again, and an admin is told", async () => {
    const id = await makeVolume();
    await volumeSweep(0);
    for (const day of [0, 23, 29, 30]) await volumeSweep(day * DAY + 6 * HOUR);
    await failOnce(id);
    jest.mocked(adminAlert).mockClear();
    await volumeSweep(date(30) + DAY);
    expect(await queued(id)).toEqual([]);
    expect(await getComputeVolumeById(id)).toMatchObject({
      desired_state: "deleted",
      deleted_at: null,
    });
    expect(
      jest.mocked(adminAlert).mock.calls.map(([{ body }]) => body),
    ).toEqual([
      expect.stringContaining("count any more, so it isn't tried again"),
    ]);
    // (nor by work that was already queued)
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "delete_volume",
      idempotency_key: "again",
    });
    await runQueued(id);
    expect(providerDeletes).toBe(1);
  });

  it("a VM's delete goes on", async () => {
    const id = await makeVm();
    await vmSweep(0);
    for (const day of [0, 2, 3]) await vmSweep(day * DAY + 6 * HOUR);
    await handleComputeWork(await failOnce(id));
    expect(providerDeletes).toBe(2);
    expect(await getComputeVmById(id)).toMatchObject({ state: "deleted" });
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped VM with a cloud /home whose owner's account can't pay: what its owner is told,
// and when the VM is deleted together with its /home. The funding sweeps, the ledger, the
// stored notices and the worker are real; the provider, R2 and the date are not.

import { randomUUID } from "node:crypto";
// first: it replaces the settings for all that is imported after it
import {
  alerts,
  ask,
  cloud,
  mockSettings,
  newCourseVm,
  read,
  running,
  unknownPayers,
  until,
  whenLooked,
  work,
} from "./cloud-home/__tests__/fake-worker";
import { getPool } from "@cocalc/server/test";
import { setVolume, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { deleteCloudHomeOfUnfundedVm } from "./cloud-home/deletion-request";
import { cloudDriveOfDeletedVm, unfundedVmDays } from "./cloud-home/unpaid";
import { deliverComputeResourceNotices } from "./funding/resource-notices";
import { enforceComputeVmFunding } from "./worker";

type Vm = { id: string };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The first notice comes 6 hours after the account couldn't pay. */
const FIRST = 6 * HOUR;
const START = Date.now();

/** It is `time` after the start: for the funding sweeps, not for the database. */
const setTime = (time: number) =>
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
    now: START + time,
  });
afterEach(() => {
  jest.useRealTimers();
});

const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;

/** An admin saves the setting, and this hub knows it. */
async function turn(value: string) {
  mockSettings.compute_vm_unfunded_deletion = value;
  await query(
    `INSERT INTO server_settings (name,value) VALUES ('compute_vm_unfunded_deletion',$1)
     ON CONFLICT (name) DO UPDATE SET value=EXCLUDED.value`,
    [value],
  );
}
const on = () => turn(`yes ${randomUUID()}`);
beforeEach(on);

let owner: string;
const pay = (usd: number) =>
  query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,$2,'credit',NOW())",
    [owner, -usd],
  );

/** Stopped, with "a" saved, 50 GB with all that is kept, and an account that is below
 * zero. */
async function unpaid(): Promise<Vm> {
  mockSettings.managed_vm_home_usd_per_gb_month = "0.05";
  const vm = await running("a");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  await setVolume(vm, "stored_bytes=50e9, stored_bytes_at=NOW()");
  owner = (await read(vm)).owner_account_id;
  await pay(-200);
  return vm;
}

const sweep = async (time: number) => {
  setTime(time);
  await enforceComputeVmFunding();
};
const told = async (): Promise<
  { title: string; body_markdown: string; delete_at?: string }[]
> =>
  (
    await query(
      `SELECT e.payload_json FROM notification_events e JOIN notification_targets t USING(event_id)
        WHERE t.target_account_id=$1 ORDER BY e.created_at`,
      [owner],
    )
  ).map(({ payload_json }) => payload_json);
/** All notices were sent, and the date is there. */
async function due(vm: Vm) {
  await sweep(0);
  await sweep(FIRST);
  await sweep(FIRST + 23 * DAY);
  await sweep(FIRST + 29 * DAY);
  expect(await told()).toHaveLength(3);
  expect((await read(vm)).desired_state).toBe("stopped");
}
const DUE = FIRST + 30 * DAY + 1000;

async function kept(vm: Vm) {
  expect(await read(vm)).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
  });
  expect((await volumeOf(vm)).state).toBe("ready");
}
async function deleted(vm: Vm) {
  expect((await read(vm)).desired_state).toBe("deleted");
  const [volume] = await query(
    "SELECT * FROM compute_cloud_volumes WHERE vm_id=$1",
    [vm.id],
  );
  expect(volume).toMatchObject({
    state: "deleting",
    delete_reason: "no-funding",
    delete_requested_by: null,
    password_encrypted: null,
  });
}

it("its owner is told three times what it costs, and after 30 days both are deleted", async () => {
  const vm = await unpaid();
  await due(vm);
  const notices = await told();
  const date = new Date(START + FIRST + 30 * DAY).toISOString();
  for (const { title, body_markdown, delete_at } of notices) {
    expect(title).toBe(
      "VM and its cloud drive will be deleted: cloud-home-test",
    );
    expect(delete_at).toBe(date);
    for (const part of [
      "all files in `/home/user`",
      "no other copy",
      "add credit to your account",
      "still charged to your account: 50 GB, about $2.50 a month",
      `until ${date.slice(0, 16).replace("T", " ")} UTC`,
    ]) {
      expect(body_markdown).toContain(part);
    }
  }
  await sweep(DUE);
  await deleted(vm);
  // (both or neither: it can't be started any more, nor kept by the setting)
  await expect(ask(vm, "running")).rejects.toThrow("can't be undone");
  await turn("no");
  await until(vm, "deleted", "delete");
  expect((await read(vm)).deleted_at).toBeTruthy();
  expect(cloud.made).toHaveLength(1);
  await deliverComputeResourceNotices();
  const last = (await told()).at(-1)!;
  expect(last.title).toBe("VM deleted: cloud-home-test");
  expect(last.body_markdown).toContain("couldn't pay for it any more");
  expect(last.body_markdown).toContain("cloud drive is deleted with it");
  await deleted(vm);
});

it.each([
  [
    "its row is removed already",
    (vm: Vm) =>
      query("DELETE FROM compute_cloud_volumes WHERE vm_id=$1", [vm.id]),
  ],
  [
    "there is no price any more",
    async () => (mockSettings.managed_vm_home_usd_per_gb_month = ""),
  ],
])(
  "its owner is told that the drive is gone, also if %s",
  async (_, change) => {
    const vm = await unpaid();
    await due(vm);
    await sweep(DUE);
    await until(vm, "deleted", "delete");
    await change(vm);
    await deliverComputeResourceNotices();
    const last = (await told()).at(-1)!;
    expect(last.title).toBe("VM deleted: cloud-home-test");
    expect(last.body_markdown).toContain(
      "cloud drive is deleted with it, with all files",
    );
  },
);

it("nobody is told that files are deleted if the VM of a course is: its drive is kept", async () => {
  mockSettings.managed_vm_home_usd_per_gb_month = "0.05";
  const { vm } = await newCourseVm();
  await until(vm, "ready");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  await setVolume(vm, "stored_bytes=50e9, stored_bytes_at=NOW()");
  owner = (await read(vm)).owner_account_id;
  // (as the course's funding stops it, and course-retention.ts deletes it)
  const order = (action: string, state: string, key: string) =>
    query(
      `INSERT INTO compute_resource_work
         (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       SELECT $1,'vm',id,$3,$4,'{}',$5,0,stopped_at,NOW() FROM compute_vms WHERE id=$2`,
      [randomUUID(), vm.id, action, `${key}:${randomUUID()}`, state],
    );
  await order("stop", "done", "course-funding-stop");
  await query(
    "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
    [vm.id],
  );
  await order("delete", "queued", "retention-expired");
  await deliverComputeResourceNotices();
  await until(vm, "deleted", "delete");
  await deliverComputeResourceNotices();
  const all = await told();
  const stopped = all.find(({ title }) => title.startsWith("VM stopped"))!;
  expect(stopped.body_markdown).toContain("Storage can still incur charges");
  expect(stopped.body_markdown).not.toContain("charged to your account");
  const notices = all.filter(({ title }) => / delet/.test(title));
  expect(notices.map(({ title }) => title)).toEqual([
    "VM deletion requested: cloud-home-test",
    "VM deleted: cloud-home-test",
  ]);
  for (const { body_markdown } of notices) {
    expect(body_markdown).toContain("files in `/home/user` is kept");
    expect(body_markdown).not.toContain("drive is deleted");
  }
  expect((await volumeOf(vm)).state).toBe("ready");
});

it("nothing is deleted once its account can pay again, and a later time begins anew", async () => {
  const vm = await unpaid();
  await due(vm);
  await pay(1000);
  await sweep(DUE);
  await kept(vm);
  expect(
    (await read(vm)).metadata.billing.enforcement.deletion,
  ).toBeUndefined();
  await pay(-1000);
  await sweep(DUE + HOUR);
  await sweep(DUE + 2 * HOUR);
  await kept(vm);
  expect(await told()).toHaveLength(3);
});

describe("nothing is deleted at the date", () => {
  const cases: [
    string,
    (vm: Vm) => Promise<unknown>,
    ((vm: Vm) => Promise<unknown>) | undefined,
  ][] = [
    [
      "if it isn't known what is stored",
      (vm) => setVolume(vm, "stored_bytes=NULL"),
      (vm) => setVolume(vm, "stored_bytes=50e9"),
    ],
    [
      "if there is no price",
      async () => (mockSettings.managed_vm_home_usd_per_gb_month = ""),
      async () => (mockSettings.managed_vm_home_usd_per_gb_month = "0.05"),
    ],
    [
      "if its account can't be read",
      async () => unknownPayers.add(owner),
      async () => unknownPayers.delete(owner),
    ],
    [
      "if a server of it is held, whose files may be the only copy",
      (vm) =>
        setVolume(
          vm,
          `server_hold='{"instance":"${vm.id}:g1","since":"2026-12-25T00:00:00Z","why":"mark"}'`,
        ),
      (vm) => setVolume(vm, "server_hold=NULL"),
    ],
    ["if the setting is off", () => turn("no"), undefined],
    [
      "if the setting was off in between",
      async () => {
        await turn("no");
        await on();
      },
      undefined,
    ],
  ];
  it.each(cases)("%s", async (_, prevent, end) => {
    const vm = await unpaid();
    await due(vm);
    await prevent(vm);
    await sweep(DUE);
    await kept(vm);
    if (!end) return;
    await end(vm);
    await sweep(DUE + HOUR);
    await deleted(vm);
  });

  it.each([
    ["the size isn't known any more", "stored_bytes=NULL"],
    [
      "a server of it is held",
      `server_hold=jsonb_build_object('instance',vm_id||':g1','since','x','why','mark')`,
    ],
  ])("if that changes at the last moment: %s", async (_, change) => {
    const vm = await unpaid();
    await due(vm);
    // (the first look is the sweep's, the second one is only for the deletion)
    let looks = 0;
    whenLooked(async (account_id) => {
      if (account_id === owner && ++looks === 2) await setVolume(vm, change);
    });
    await sweep(DUE);
    expect(looks).toBe(2);
    await kept(vm);
  });

  it("if the last notice couldn't be delivered: that moves the date", async () => {
    const vm = await unpaid();
    for (const time of [0, FIRST, FIRST + 23 * DAY]) await sweep(time);
    await query(
      "ALTER TABLE notification_events ADD CONSTRAINT broken CHECK (false) NOT VALID",
    );
    try {
      await sweep(FIRST + 29 * DAY);
      await sweep(DUE);
    } finally {
      await query("ALTER TABLE notification_events DROP CONSTRAINT broken");
    }
    await kept(vm);
    expect(await told()).toHaveLength(2);
    await sweep(DUE + HOUR);
    await kept(vm);
    expect(await told()).toHaveLength(3);
    await sweep(DUE + 24 * HOUR);
    await kept(vm);
    await sweep(DUE + 25 * HOUR + 1000);
    await deleted(vm);
  });

  it("nor is its owner told anything before what is stored is known", async () => {
    const vm = await unpaid();
    await setVolume(vm, "stored_bytes=NULL");
    for (const time of [0, FIRST, 40 * DAY]) await sweep(time);
    await kept(vm);
    expect(await told()).toEqual([]);
  });
});

it("with the setting off its owner is told once, without a date, and admins every day", async () => {
  await turn("no");
  const vm = await unpaid();
  for (const time of [0, FIRST, FIRST + DAY, FIRST + 60 * DAY])
    await sweep(time);
  await kept(vm);
  const notices = await told();
  expect(notices).toHaveLength(1);
  expect(notices[0].title).toBe(
    "The cloud drive of a VM isn't paid for: cloud-home-test",
  );
  expect(notices[0].body_markdown).toContain("50 GB, about $2.50 a month");
  expect(notices[0].body_markdown).not.toContain("until");
  expect(alerts).toContain(`A VM is unfunded: ${vm.id}`);
});

it("the VM and its /home are ordered to be deleted together, or neither is", async () => {
  const vm = await unpaid();
  await due(vm);
  await query(
    "ALTER TABLE compute_cloud_volumes ADD CONSTRAINT broken CHECK (state <> 'deleting') NOT VALID",
  );
  try {
    await sweep(DUE);
  } finally {
    await query("ALTER TABLE compute_cloud_volumes DROP CONSTRAINT broken");
  }
  await kept(vm);
  expect(
    await query(
      "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND action='delete'",
      [vm.id],
    ),
  ).toEqual([]);
  await sweep(DUE + HOUR);
  await deleted(vm);
});

it("a detached drive that is kept isn't called deleted", async () => {
  const vm = await unpaid();
  await setVolume(vm, "detached_from_vm_id=vm_id, detached_at=NOW()");
  const { id } = await volumeOf(vm);
  await query("UPDATE compute_cloud_volumes SET vm_id=NULL WHERE id=$1", [id]);
  expect(await cloudDriveOfDeletedVm(vm.id)).toBe("kept");
  await query("DELETE FROM compute_cloud_volumes WHERE id=$1", [id]);
  expect(await cloudDriveOfDeletedVm(vm.id)).toBe("deleted");
});

it.each([
  ["a server of it is held", "server_hold"],
  ["it isn't known how a restore ended", "restore_grant"],
])("neither is deleted if %s since the last look", async (_, column) => {
  const vm = await unpaid();
  await due(vm);
  // (while the order is given: the VM's comes first)
  await query(`
    CREATE FUNCTION late() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE compute_cloud_volumes SET ${column}='{"instance":"x"}' WHERE vm_id=NEW.resource_id;
      RETURN NEW; END $$`);
  await query(
    "CREATE TRIGGER late BEFORE INSERT ON compute_resource_work FOR EACH ROW EXECUTE FUNCTION late()",
  );
  try {
    await sweep(DUE);
  } finally {
    await query("DROP TRIGGER late ON compute_resource_work");
    await query("DROP FUNCTION late");
  }
  await kept(vm);
  await sweep(DUE + HOUR);
  await deleted(vm);
});

describe("only what its owner's own account pays for", () => {
  const seed = (vm: Vm, set: string, values: unknown[] = []) =>
    query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [vm.id, ...values]);
  /** as if somebody had let it in, and all its notices were sent */
  const overdue = (vm: Vm) => {
    const at = new Date(START - DAY).toISOString();
    const notice = { sent_at: at, tried_at: at, delivered_at: at };
    return seed(
      vm,
      `metadata=jsonb_set(metadata,'{billing}',
         COALESCE(metadata->'billing','{}') || jsonb_build_object('enforcement',$2::jsonb))`,
      [
        {
          state: "stopped_billing_blocked",
          blocked_at: at,
          first_detected_at: at,
          deletion: {
            switched_on: `${mockSettings.compute_vm_unfunded_deletion}`.slice(
              4,
            ), // "yes <id>"
            days: 30,
            delete_at: at,
            notices: { start: notice, week: notice, day: notice },
          },
        },
      ],
    );
  };
  const refuses = async (vm: Vm) => {
    const db = await getPool().connect();
    try {
      await db.query("BEGIN");
      await db.query(
        `UPDATE compute_vms SET desired_state='deleted',
           metadata=metadata || '{"unpaid_delete":{"payer":"account"}}' WHERE id=$1`,
        [vm.id],
      );
      await expect(
        deleteCloudHomeOfUnfundedVm(db, {
          vm_id: vm.id,
          idempotency_key: randomUUID(),
        }),
      ).rejects.toThrow("isn't being deleted because its owner can't pay");
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  };

  it("is deleted if it is overdue (so the others below test something)", async () => {
    const vm = await unpaid();
    await overdue(vm);
    await sweep(0);
    await deleted(vm);
  });

  it("not one that the site pays for", async () => {
    const vm = await unpaid();
    await overdue(vm);
    await seed(vm, "funding_mode='site-funded'");
    for (const time of [0, 40 * DAY]) await sweep(time);
    await kept(vm);
    expect(await told()).toEqual([]);
    await refuses(vm);
  });

  it("not one that a course or a sponsor pays for, or did", async () => {
    const { vm, payer, student } = await newCourseVm();
    await until(vm, "ready");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await setVolume(vm, "stored_bytes=50e9, stored_bytes_at=NOW()");
    for (owner of [payer, student]) await pay(-1000);
    await overdue(vm);
    for (const time of [0, 40 * DAY]) {
      await sweep(time).catch(() => {});
      jest.useRealTimers();
      expect((await volumeOf(vm)).state).toBe("ready");
    }
    for (owner of [payer, student]) {
      expect((await told()).map(({ title }) => title).join()).not.toContain(
        "cloud drive",
      );
    }
    await refuses(vm);
  });

  it("not one that is deleted for another reason, or not at all", async () => {
    const vm = await unpaid();
    const db = getPool();
    const order = () =>
      deleteCloudHomeOfUnfundedVm(db, {
        vm_id: vm.id,
        idempotency_key: randomUUID(),
      });
    await expect(order()).rejects.toThrow("isn't being deleted");
    await seed(vm, "desired_state='deleted'");
    await expect(order()).rejects.toThrow("isn't being deleted");
    expect((await volumeOf(vm)).state).toBe("ready");
    await work(vm, "delete").catch(() => {});
  });
});

it("a drive that costs much has less time, but at least a day", () => {
  const config = {
    unfunded_volume_delete_days: 30,
    unfunded_volume_max_exposure_usd: 25,
  };
  const days = (usd_per_month: number) =>
    unfundedVmDays(config, { gb: 1, usd_per_month });
  expect(days(0)).toBe(30);
  expect(days(2.5)).toBe(30);
  expect(days(73)).toBeCloseTo(25 / 2.4);
  expect(days(1e5)).toBe(1);
  // (one without a drive has the time of its disk)
  expect(unfundedVmDays(config)).toBe(3);
});

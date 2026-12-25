/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// How long CoCalc keeps a course's disk that the course can't pay for: the
// clock, the three notices, the deletion, and what ends or stops it.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import getPool, { type PoolClient } from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getCourseRetentionSettings } from "../config";
import { effectiveComputeVolumeSizeGb } from "../volume-size";
import { requestScheduledVmState } from "../scheduled-stop";
import { handleComputeWork } from "../worker";
import { requireCourseDiskAdmission } from "./course-disk";
import { addRetentionDates, sweepCourseRetentions } from "./course-retention";
import { alertRetainedCourseStorage } from "./retained-course-storage";
import { publicVmFundingStatus, requireCourseVmService } from "./vm-funding";
import { prepareCourseVmRestart } from "./vm-restart";
import {
  publicVolumeFundingStatus,
  requireCourseVolumeService,
} from "./volume-funding";
import {
  recordCourseVolumeGrowth,
  reserveCourseVolumeGrowth,
} from "./volume-growth";
import {
  cleanupCourseResources,
  course,
  HOUR,
  PROVIDER,
  resourceWork,
  STORAGE,
  vmFixture,
  volumeFixture,
} from "./__tests__/course-resources";
import { elapse } from "./__tests__/elapse";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";

const mockSettings: Record<string, unknown> = {};
// Set to fail a delivery, before or after the home bay stored the notice.
let mockNoticeFails:
  | ((notice: any) => "before" | "after" | undefined | Promise<undefined>)
  | undefined;
// How the payer's bay answers if the course can pay.
let mockPayer: "ok" | "down" | "old" = "ok";
// Runs while it is asked if the course can pay.
let mockMeanwhile: (() => Promise<unknown>) | undefined;
// How it answers if there is a reservation whose reply was lost.
let mockLookup: "ok" | "down" | "none" = "ok";

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  ...jest.requireActual("@cocalc/database/settings/server-settings"),
  getServerSettings: async () => ({
    compute_vm_course_funding_enabled: true,
    ...mockSettings,
  }),
}));
jest.mock("@cocalc/server/accounts/admins", () => ({
  __esModule: true,
  default: async () => ["00000000-0000-4000-8000-000000000001"],
}));
jest.mock("@cocalc/server/notifications/compute-resource", () => ({
  receiveComputeResourceNotice: async (notice) => {
    const fails = await mockNoticeFails?.(notice);
    if (fails === "before") throw new Error("home bay down");
    await jest
      .requireActual("@cocalc/server/notifications/compute-resource")
      .receiveComputeResourceNotice(notice);
    if (fails) throw new Error("reply lost");
  },
}));
jest.mock("./vm-lookup", () => ({
  lookupComputeVmFundingLocal: async (opts) => {
    if (mockLookup === "down") throw new Error("payer bay down");
    return mockLookup === "none"
      ? null
      : await jest
          .requireActual("./vm-lookup")
          .lookupComputeVmFundingLocal(opts);
  },
}));
jest.mock("./vm-fallback-reason", () => ({
  getComputeVmFallbackDecisionLocal: async (opts) => {
    if (mockPayer === "down") throw new Error("payer bay down");
    await mockMeanwhile?.();
    const decision = await jest
      .requireActual("./vm-fallback-reason")
      .getComputeVmFallbackDecisionLocal(opts);
    if (mockPayer === "old") delete decision.storage_covered;
    return decision;
  },
}));
// The bay with the admins' settings, if it is another one, and its answer.
let mockSeed: undefined | (() => Promise<unknown>);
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
    bayOps: (bay: string) => ({
      getSiteSettings: async ({ names }) => ({
        settings: await Promise.all(
          names.map(async (name: string) => ({
            name,
            value:
              name === "compute_vm_course_retention_enabled"
                ? await mockSeed!()
                : undefined,
            bay,
          })),
        ),
      }),
    }),
  }),
}));
const mockDeleted: string[] = [];
jest.mock("../provider", () => ({
  ...jest.requireActual("../provider"),
  deleteProviderComputeVm: async (vm) => void mockDeleted.push(vm.id),
  deleteProviderComputeVolume: async (v) => void mockDeleted.push(v.id),
  detachProviderComputeHomeVolume: async () => {},
  inspectProviderComputeVm: async () => ({ status: "deleted" }),
  inspectProviderComputeVolume: async () => ({ size_gb: 1000, users: [] }),
  detachNebiusComputeVmForIntentionalStop: async () => {},
  releaseProviderComputePublicAddress: async () => {},
  stopProviderComputeVm: async () => {},
}));

jest.setTimeout(60_000);
const DAY = 24 * HOUR;
const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "course-retention-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
  await turn("on");
}, 60_000);
afterEach(async () => {
  jest.clearAllMocks();
  mockNoticeFails = undefined;
  mockPayer = "ok";
  mockLookup = "ok";
  mockMeanwhile = undefined;
  mockSeed = undefined;
  mockDeleted.length = 0;
  for (const key in mockSettings) delete mockSettings[key];
  await turn("on");
  await cleanupCourseResources();
});
afterAll(async () => {
  stopRollout?.();
  await after();
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

const query = async (sql: string, params: any[] = []) =>
  (await getPool().query(sql, params)).rows;

/** What the bay's database says. The cached settings can be behind. */
const store = (value: string) =>
  query(
    `INSERT INTO server_settings (name,value) VALUES ('compute_vm_course_retention_enabled',$1)
     ON CONFLICT (name) DO UPDATE SET value=$1`,
    [value],
  );
/** The admin setting for all of this. Each turning on has its own id. */
const turn = async (to: "on" | "off") => {
  const value = to === "on" ? `yes ${randomUUID()}` : "no";
  mockSettings.compute_vm_course_retention_enabled = value;
  await store(value);
  return value;
};

type Fixture =
  | Awaited<ReturnType<typeof vmFixture>>
  | Awaited<ReturnType<typeof volumeFixture>>;

const pass = async (f: Fixture, minutes: number) =>
  elapse([f.payer, f.student], minutes);

const rows = async (f: { id: string }) =>
  await query(
    "SELECT * FROM compute_course_retentions WHERE resource_id=$1 ORDER BY started_at",
    [f.id],
  );
const last = async (f: { id: string }) => (await rows(f)).at(-1);

/** from now, in days */
const daysLeft = async (f: { id: string }) =>
  ((await last(f)).delete_at.valueOf() - Date.now()) / 86400_000;

const notices = async (account: string, id: string) =>
  (
    await query(
      `SELECT e.payload_json AS n FROM notification_events e JOIN notification_targets t USING (event_id)
       WHERE t.target_account_id=$1 AND e.payload_json->>'resource_id'=$2
         AND e.payload_json->>'lifecycle_phase'='scheduled' ORDER BY e.created_at`,
      [account, id],
    )
  ).map(({ n }) => n);
const told = async (f: Fixture) => [
  (await notices(f.student, f.id)).length,
  (await notices(f.payer, f.id)).length,
];

/** The unspent credit of the course's pool and grant. */
const credit = async (f: Fixture, usd: number) => {
  for (const [table, id] of [
    ["compute_funding_pools", f.source.pool_id],
    ["compute_funding_grants", f.source.grant_id],
  ])
    await query(
      `UPDATE ${table} SET authorized_usd=spent_usd+reserved_usd+released_usd+$2 WHERE id=$1`,
      [id, usd],
    );
};
const PERIOD = 30 * 24 * STORAGE;

async function make(kind: string, c?: Awaited<ReturnType<typeof course>>) {
  const f: Fixture =
    kind === "vm" ? await vmFixture("nebius", c) : await volumeFixture(c);
  return f;
}

/** Its hold has ended and is settled; not seen by the retention sweep yet. */
async function endHold(f: Fixture) {
  await pass(f, 30);
  await f.sweep();
  if ("stopped" in f) {
    await f.stopped();
    await f.sweep();
  }
  await pass(f, 80 * HOUR);
  await f.sweep();
}
async function ended(kind = "vm") {
  const f = await make(kind);
  await endHold(f);
  return f;
}

const sweep = sweepCourseRetentions;
/** Hourly sweeps would do the same; this is one every `step` days. */
async function days(f: Fixture, n: number, step = 1) {
  for (let i = 0; i < n; i += step) {
    await pass(f, step * DAY);
    await sweep();
  }
}

const deletionOf = async (f: Fixture) => ({
  desired_state: (await f.read()).desired_state,
  work: (await resourceWork(f.id)).filter((a) => a.startsWith("delete")),
  events: await query(
    "SELECT actor_kind,actor_account_id,details,status FROM compute_resource_events WHERE resource_id=$1 AND action='delete' AND status='requested'",
    [f.id],
  ),
});
const kept = async (f: Fixture) => {
  const { desired_state, work, events } = await deletionOf(f);
  expect(["stopped", "ready"]).toContain(desired_state);
  expect([work, events]).toEqual([[], []]);
};
const deleted = async (f: Fixture) => {
  const { desired_state, work, events } = await deletionOf(f);
  expect(desired_state).toBe("deleted");
  expect(work).toEqual([f.kind === "vm" ? "delete" : "delete_volume"]);
  expect(events).toHaveLength(1);
  return events[0];
};

const work = async (f: { id: string }) => {
  const [row] = await query(
    "SELECT * FROM compute_resource_work WHERE resource_id=$1 AND action LIKE 'delete%'",
    [f.id],
  );
  await handleComputeWork(row);
};

const status = async (f: Fixture) => {
  const row: any = await f.read();
  const resource = {
    id: f.id,
    funding_status:
      f.kind === "vm"
        ? publicVmFundingStatus(row)
        : publicVolumeFundingStatus(row),
  };
  await addRetentionDates([resource]);
  return resource.funding_status!.retained_until;
};

it("answers without dates until the schema update made the table, for one and for a mixed list", async () => {
  const f = await ended();
  await sweep();
  const list = async () => {
    const of = (id: string, source: object) => ({
      id,
      funding_status: { source } as any,
    });
    const resources: { id: string; funding_status?: any }[] = [
      { id: randomUUID() },
      of(f.id, { kind: "course" }),
      of(randomUUID(), { kind: "personal" }),
      of(randomUUID(), { kind: "course" }),
    ];
    resources[1].funding_status.funding_version = (await last(f)).funding_epoch;
    await addRetentionDates(resources);
    // (what a create, a start or a get answers with)
    await addRetentionDates([resources[1]]);
    return resources.map((r) => r.funding_status?.retained_until);
  };
  const date = (await last(f)).delete_at.toISOString();
  expect(await list()).toEqual([undefined, date, undefined, undefined]);
  const pool = getPool();
  const query = pool.query.bind(pool) as (...args: any[]) => any;
  const spy = jest.spyOn(pool, "query") as jest.SpyInstance;
  try {
    // (the database's own error for a table that isn't there)
    spy.mockImplementation((sql: string, ...args) =>
      query(
        sql.replace(
          /(SELECT (id,)?resource_id,.*)compute_course_retentions/s,
          "$1not_made_yet",
        ),
        ...args,
      ),
    );
    expect(await list()).toEqual([undefined, undefined, undefined, undefined]);
    // the daily alert goes on too, and nothing starts or is deleted
    expect(await alertBody()).toMatch(
      new RegExp(`${f.id}.*so far, no deletion date`),
    );
    await expect(sweep()).rejects.toMatchObject({ code: "42P01" });
    // any other error is one
    spy.mockImplementation((sql: string, ...args) =>
      query(
        sql.replace(
          /SELECT (id,)?resource_id,(funding_epoch|state)/,
          "SELECT resource_id,no_such_column",
        ),
        ...args,
      ),
    );
    await expect(list()).rejects.toMatchObject({ code: "42703" });
    await expect(alertBody()).rejects.toMatchObject({ code: "42703" });
  } finally {
    spy.mockRestore();
  }
});

it.each(["vm", "volume"])(
  "keeps a %s for 30 days after its hold, tells both three times, and deletes it",
  async (kind) => {
    const f = await make(kind);
    // in use, and then paid for by its hold
    await sweep();
    await pass(f, 30);
    await f.sweep();
    if ("stopped" in f) await f.stopped();
    await sweep();
    await pass(f, 70 * HOUR);
    await sweep();
    expect(await rows(f)).toEqual([]);
    expect(await status(f)).toBeUndefined();

    await pass(f, 4 * HOUR);
    await f.sweep();
    await sweep();
    expect(await rows(f)).toMatchObject([
      {
        state: "active",
        resource_kind: kind,
        owner_account_id: f.student,
        payer_account_id: f.payer,
        days: 30,
      },
    ]);
    expect(await daysLeft(f)).toBeCloseTo(30, 2);
    expect(await told(f)).toEqual([1, 1]);
    const { delete_at } = await last(f);
    expect(await status(f)).toBe(delete_at.toISOString());
    const date = delete_at.toISOString().slice(0, 16).replace("T", " ");
    const { name } = await f.read();
    for (const account of [f.student, f.payer]) {
      const [n] = await notices(account, f.id);
      expect(n.body_markdown).toContain(`until ${date} UTC`);
      expect(n.body_markdown).toContain(`"${name}"`);
      expect(n.body_markdown).toContain("add credit");
      expect(n.title).toContain(name);
    }
    expect((await notices(f.payer, f.id))[0]).not.toHaveProperty("action_link");

    await days(f, 22);
    expect(await told(f)).toEqual([1, 1]);
    await days(f, 1.25, 0.25);
    expect(await told(f)).toEqual([2, 2]);
    await days(f, 5, 0.5);
    expect(await told(f)).toEqual([2, 2]);
    await days(f, 1, 0.25);
    expect(await told(f)).toEqual([3, 3]);
    await kept(f);
    expect((await last(f)).state).toBe("active");
    await days(f, 1.25, 0.25);
    const event = await deleted(f);
    expect(event).toMatchObject({
      actor_kind: "system",
      actor_account_id: null,
      status: "requested",
      details: {
        reason: "retention-expired",
        retention_id: (await last(f)).id,
      },
    });
    expect(await last(f)).toMatchObject({
      state: "deleted",
      reason: "retention-expired",
    });
    expect(await told(f)).toEqual([3, 3]);
    expect(await status(f)).toBeUndefined();

    // the worker does the rest, as for an owner's deletion
    await work(f);
    expect(mockDeleted).toEqual([f.id]);
    expect((await f.read()).deleted_at).toBeTruthy();
    await days(f, 2);
    expect(await rows(f)).toHaveLength(1);
    await expect(deleted(f)).resolves.toBeDefined();
  },
);

it("starts no clock while the course still pays for a growth of the volume", async () => {
  const f = await ended("volume");
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const growth = [
    { binding: { storage_delete_at: at(86400_000) }, started_at: at(0) },
  ];
  await query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,growth}',$2) WHERE id=$1",
    [f.id, JSON.stringify(growth)],
  );
  await sweep();
  expect(await rows(f)).toEqual([]);
  await pass(f, 1.1 * DAY);
  await sweep();
  expect(await rows(f)).toHaveLength(1);
});

/** A volume that was to double, and another disk of the same grant: neither has a
 * hold anymore. */
async function grown(confirmed: boolean) {
  const c = await course("60");
  const [f, other] = [await make("volume", c), await make("vm", c)];
  // (whole increments of the provider)
  const size = effectiveComputeVolumeSizeGb("nebius", 1);
  await query(
    "UPDATE compute_volumes SET size_gb=$2,desired_size_gb=$2,effective_size_gb=$2 WHERE id=$1",
    [f.id, size],
  );
  const volume: any = await f.read();
  const wanted = await reserveCourseVolumeGrowth(volume, {
    operation_id: randomUUID(),
    expected_funding_version:
      volume.metadata.billing.course_funding.funding_epoch,
    size_gb: 2 * size,
    rate: { hourly_cost_usd: `${2 * STORAGE}`, pricing_snapshot: {} },
  });
  expect(wanted).toMatchObject({
    desired_size_gb: 2 * size,
    metadata: { billing: { rate: { hourly_cost_usd: `${2 * STORAGE}` } } },
  });
  // The resize is sent to the provider.
  await requireCourseVolumeService(wanted, true);
  if (confirmed) {
    await recordCourseVolumeGrowth(wanted, 2 * size);
    // (as the worker does then)
    await query(
      "UPDATE compute_volumes SET size_gb=$2,effective_size_gb=$2,state='ready' WHERE id=$1",
      [f.id, 2 * size],
    );
  }
  await endHold(other);
  await f.sweep();
  return [f, other];
}

it("asks for credit for the size that a volume has, not for one that it never grew to", async () => {
  const both = await grown(false);
  const [f] = both;
  // enough for the two disks that exist, not for the larger one
  await credit(f, 2.01 * PERIOD);
  await days(f, 40, 10);
  for (const x of both) expect(await rows(x)).toEqual([]);

  // also at the deadline
  await credit(f, 0);
  await sweep();
  await days(f, 29.5, 0.5);
  for (const x of both) expect(await told(x)).toEqual([3, 3]);
  await credit(f, 2.01 * PERIOD);
  await pass(f, 2 * DAY);
  await sweep();
  for (const x of both) {
    await kept(x);
    expect(await rows(x)).toMatchObject([
      { state: "ended", reason: "course-funded" },
    ]);
  }
});

it("asks for credit for a larger volume once the provider confirmed it, and needs to delete only one of two disks", async () => {
  const both = await grown(true);
  const [f] = both;
  await credit(f, 2.01 * PERIOD);
  await sweep();
  for (const x of both)
    expect(await rows(x)).toMatchObject([{ state: "active" }]);
  await days(f, 29.5, 0.5);
  for (const x of both) await kept(x);
  await days(f, 1.5, 0.5);
  // The credit is enough for the one that is left.
  const states = await Promise.all(both.map(async (x) => await last(x)));
  expect(states.map(({ reason }) => reason).sort()).toEqual([
    "course-funded",
    "retention-expired",
  ]);
});

it("starts no clock while the course's credit covers the whole period", async () => {
  const f = await ended();
  await credit(f, PERIOD + 0.01);
  await days(f, 60, 10);
  expect(await rows(f)).toEqual([]);
  await kept(f);
  // a bit less doesn't: not a small grant either
  await credit(f, PERIOD - 0.01);
  await sweep();
  expect(await rows(f)).toMatchObject([{ state: "active" }]);
});

it.each([
  ["the pool ended", "compute_funding_pools", "ends_at=NOW()"],
  ["the grant ended", "compute_funding_grants", "ends_at=NOW()"],
  ["the pool is closing", "compute_funding_pools", "state='closing'"],
  ["the grant is revoked", "compute_funding_grants", "state='revoked'"],
  [
    "only the grant has no credit",
    "compute_funding_grants",
    "authorized_usd=spent_usd+reserved_usd+released_usd",
  ],
  [
    "only the pool has no credit",
    "compute_funding_pools",
    "authorized_usd=spent_usd+reserved_usd+released_usd",
  ],
])("starts the clock if %s", async (_, table, change) => {
  const f = await ended();
  await credit(f, 1000);
  await sweep();
  expect(await rows(f)).toEqual([]);
  await query(`UPDATE ${table} SET ${change} WHERE id=ANY($1::uuid[])`, [
    [f.source.pool_id, f.source.grant_id],
  ]);
  await sweep();
  expect(await rows(f)).toMatchObject([{ state: "active" }]);
});

it.each([
  [0, 1],
  [24, 2],
  [29.5, 3],
])(
  "ends when the course can pay again after %s days and %s notices, and later goes on with the days left",
  async (after_days, count) => {
    const f = await ended("volume");
    await sweep();
    await days(f, after_days, 0.5);
    expect(await told(f)).toEqual([count, count]);
    const left = await daysLeft(f);
    await credit(f, 1000);
    await sweep();
    expect(await last(f)).toMatchObject({
      state: "ended",
      reason: "course-funded",
    });
    expect(await status(f)).toBeUndefined();
    // the date passes; nothing of the ended one happens
    await days(f, 40, 10);
    expect(await told(f)).toEqual([count, count]);
    await kept(f);
    expect(await rows(f)).toHaveLength(1);

    await credit(f, 0);
    await sweep();
    expect(await rows(f)).toHaveLength(2);
    expect(await daysLeft(f)).toBeCloseTo(Math.max(7, left), 1);
    expect(await told(f)).toEqual([count + 1, count + 1]);
    await kept(f);
    // it gets all its own notices
    await days(f, Math.max(7, left) - 0.5, 0.5);
    expect(await told(f)).toEqual([count + 3, count + 3]);
    await kept(f);
    await days(f, 1.5, 0.5);
    await deleted(f);
  },
);

it("doesn't start over again and again with a grant that comes and goes", async () => {
  const f = await ended("volume");
  await sweep();
  for (const [used, left] of [
    [10, 20],
    [10, 10],
    [9, 7],
    [6, 7],
  ]) {
    await days(f, used);
    await credit(f, 1000);
    await sweep();
    await credit(f, 0);
    await sweep();
    expect(await daysLeft(f)).toBeCloseTo(left, 2);
  }
});

it("moves the date if the notice 7 days or 1 day before is late", async () => {
  const f = await ended();
  await sweep();
  await days(f, 22);
  mockNoticeFails = ({ recipient }) =>
    recipient === "instructor" ? "before" : undefined;
  await days(f, 2.5, 0.5);
  // the student was told, the instructor wasn't: it doesn't count
  expect(await told(f)).toEqual([2, 1]);
  mockNoticeFails = undefined;
  await sweep();
  expect(await told(f)).toEqual([2, 2]);
  expect(await daysLeft(f)).toBeCloseTo(7, 2);

  await days(f, 5.75, 0.25);
  mockNoticeFails = () => "before";
  await days(f, 2, 0.25);
  await kept(f);
  mockNoticeFails = undefined;
  await sweep();
  expect(await told(f)).toEqual([3, 3]);
  expect(await daysLeft(f)).toBeCloseTo(1, 2);
  const [, , n] = await notices(f.student, f.id);
  expect(n.body_markdown).toContain(
    (await last(f)).delete_at.toISOString().slice(0, 16).replace("T", " "),
  );
  await pass(f, 23 * HOUR);
  await sweep();
  await kept(f);
  await pass(f, 1.1 * HOUR);
  await sweep();
  await deleted(f);
});

it("needs a full day after the last notice, and the date", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  expect(await told(f)).toEqual([3, 3]);
  await query(
    "UPDATE compute_course_retentions SET delete_at=NOW()-interval '1 hour' WHERE resource_id=$1",
    [f.id],
  );
  await sweep();
  await kept(f);
  await pass(f, 24 * HOUR);
  // and not before the date, if an admin moved it
  const move = (by: string) =>
    query(
      "UPDATE compute_course_retentions SET delete_at=NOW()+$2::interval WHERE resource_id=$1",
      [f.id, by],
    );
  await move("1 hour");
  await sweep();
  await kept(f);
  await move("0");
  // nor while it is held
  await setHeld(f, true);
  await sweep();
  await kept(f);
  await setHeld(f, false);
  await sweep();
  await deleted(f);
});

it("keeps its notices and their intervals after a long outage of the workers", async () => {
  const f = await ended("volume");
  await pass(f, 90 * DAY);
  await sweep();
  // the clock starts when it is noticed
  expect(await daysLeft(f)).toBeCloseTo(30, 2);
  await pass(f, 90 * DAY);
  await sweep();
  expect(await told(f)).toEqual([2, 2]);
  expect(await daysLeft(f)).toBeCloseTo(7, 2);
  await sweep();
  expect(await told(f)).toEqual([2, 2]);
  await pass(f, 90 * DAY);
  await sweep();
  expect(await told(f)).toEqual([3, 3]);
  expect(await daysLeft(f)).toBeCloseTo(1, 2);
  await kept(f);
  await sweep();
  await kept(f);
  await pass(f, 90 * DAY);
  await sweep();
  await deleted(f);
});

const RUNBOOK = readFileSync(
  join(__dirname, "../../../../../docs/course-sponsored-compute-operations.md"),
  "utf8",
);
/** A statement in the runbook, as an admin would fill it in. */
const statement = async (
  title: string,
  values: Record<string, string> = {},
) => {
  let sql = RUNBOOK.match(
    new RegExp("```sql\\n *-- retention: " + title + "\\n([^`]*)```"),
  )![1];
  for (const name in values) sql = sql.replace(name, values[name]);
  return await getPool().query(sql);
};
const ADMIN = randomUUID();
const goOn = async (id: string) =>
  (await statement("go on", { RETENTION_ID: id, YOUR_ACCOUNT_ID: ADMIN }))
    .rowCount;

const alertBody = async () => {
  await alertRetainedCourseStorage();
  return (adminAlert as jest.Mock).mock.calls.at(-1)[0].body as string;
};

async function held(kind = "vm") {
  const f = await ended(kind);
  await sweep();
  await days(f, 28.5, 0.5);
  mockNoticeFails = ({ account_id }) =>
    account_id === f.student ? "before" : undefined;
  await days(f, 3.25, 0.25);
  expect((await last(f)).state).toBe("active");
  await days(f, 0.75, 0.25);
  expect(await last(f)).toMatchObject({
    state: "held",
    reason: expect.stringContaining("home bay down"),
  });
  return f;
}

const setHeld = (f: { id: string }, on: boolean) =>
  query(
    `UPDATE compute_course_retentions SET ${on ? "state='held',hold='undelivered'" : "state='active',hold=NULL"}
     WHERE resource_id=$1`,
    [f.id],
  );

/** 30 days with three notices to each, and then it is deleted. */
async function fullPeriod(f: Fixture, before_: number[], length = 30) {
  const more = (n: number) => before_.map((x) => x + n);
  expect(await last(f)).toMatchObject({ state: "active", hold: null });
  expect(await daysLeft(f)).toBeCloseTo(length, 1);
  expect(await told(f)).toEqual(more(1));
  await days(f, length - 0.5, 0.5);
  expect(await told(f)).toEqual(more(3));
  await kept(f);
  await days(f, 1.5, 0.5);
  expect((await deleted(f)).actor_kind).toBe("system");
  expect(await told(f)).toEqual(more(3));
}

it("holds a disk whose last notice can't be delivered, and goes on with a full period when an admin decides", async () => {
  const other = await ended("volume");
  await sweep();
  // (more expensive, so it would be listed first)
  await query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,rate,provider_hourly_cost_usd}','\"5\"') WHERE id=$1",
    [other.id],
  );
  const f = await held();
  const { id } = await last(f);
  const body = await alertBody();
  expect(body).toContain(
    `HELD, YOU HAVE TO DECIDE (retention ${id}, undelivered)`,
  );
  expect(body.indexOf(f.id)).toBeLessThan(body.indexOf(other.id));
  expect(await status(f)).toBeUndefined();
  mockNoticeFails = undefined;
  await days(f, 60, 10);
  await kept(f);
  expect(await rows(f)).toHaveLength(1);
  expect((await last(f)).state).toBe("held");
  const before_ = await told(f);

  // The statement only records it, and the sweep does the rest once.
  const row = await last(f);
  expect(await goOn(id)).toBe(1);
  expect(await last(f)).toEqual({
    ...row,
    decided_by: ADMIN,
    decided_at: expect.any(Date),
  });
  await sweep();
  expect((await rows(f))[0]).toMatchObject({
    state: "ended",
    reason: "decided",
  });
  expect(await rows(f)).toHaveLength(2);
  await sweep();
  await fullPeriod(f, before_);
  // it was for that period
  expect(await goOn(id)).toBe(0);
  expect(await goOn((await last(f)).id)).toBe(0);
});

it("gives a disk more time while its period runs, if an admin decides so", async () => {
  const f = await ended("volume");
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  const before_ = await told(f);
  // (right before it would be deleted)
  mockMeanwhile = async () => {
    mockMeanwhile = undefined;
    await goOn((await last(f)).id);
  };
  await sweep();
  await kept(f);
  await sweep();
  await fullPeriod(f, before_);
});

it("never counts a decision for a later period", async () => {
  const f = await held("volume");
  mockNoticeFails = undefined;
  const { id } = await last(f);
  await credit(f, 1000);
  expect(await goOn(id)).toBe(1);
  await sweep();
  expect(await rows(f)).toMatchObject([
    { state: "ended", reason: "course-funded", decided_by: ADMIN },
  ]);
  await credit(f, 0);
  await sweep();
  // (it was held, so it gets a full period anyway)
  const next = await last(f);
  expect(next).toMatchObject({ state: "active", decided_at: null });
  await days(f, 20);
  expect(await daysLeft(f)).toBeCloseTo(10, 1);
  expect(await goOn(id)).toBe(0);
  await sweep();
  expect(await last(f)).toMatchObject({
    id: next.id,
    delete_at: expect.any(Date),
  });
  expect(await daysLeft(f)).toBeCloseTo(10, 1);
});

it.each([
  ["vm", undefined],
  ["volume", undefined],
  ["volume", 1],
])(
  "leaves a %s to an admin whose owner accepted version %s of the terms",
  async (kind, version) => {
    const f = await make(kind);
    await query(
      `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"}
       SET metadata=(metadata #- '{billing,course_funding,retention_agreement}')
         || CASE WHEN $2::integer IS NULL THEN '{}' ELSE jsonb_build_object('billing',jsonb_set(metadata->'billing',
           '{course_funding,retention_agreement}',jsonb_build_object('version',$2::integer))) END WHERE id=$1`,
      [f.id, version ?? null],
    );
    // the runbook lists it before the feature is turned on
    expect((await statement("not accepted")).rows).toMatchObject([
      { kind, id: f.id, owner_account_id: f.student },
    ]);
    await endHold(f);
    await sweep();
    const { id, state, hold } = await last(f);
    expect([state, hold]).toEqual(["held", "terms"]);
    expect(await alertBody()).toContain(
      `HELD, YOU HAVE TO DECIDE (retention ${id}, terms): its owner didn't accept`,
    );
    await days(f, 60, 20);
    await kept(f);
    expect(await told(f)).toEqual([0, 0]);
    expect(await rows(f)).toHaveLength(1);

    // a decision decides nothing if its period ends before the sweep sees it
    expect(await goOn(id)).toBe(1);
    await credit(f, 1000);
    await sweep();
    await credit(f, 0);
    await sweep();
    const next = await last(f);
    expect(next).toMatchObject({
      state: "held",
      hold: "terms",
      decided_at: null,
    });
    expect(next.id).not.toBe(id);
    expect(await told(f)).toEqual([0, 0]);

    // from then on it is like any other, with all its notices
    expect(await goOn(next.id)).toBe(1);
    await sweep();
    expect(await told(f)).toEqual([1, 1]);
    // also after it was paid for in between
    await days(f, 10);
    await credit(f, 1000);
    await sweep();
    await credit(f, 0);
    await sweep();
    await fullPeriod(f, [1, 1], 20);
  },
);

it("knows from the list in the runbook that new ones accepted the terms", async () => {
  await make("vm");
  await make("volume");
  expect((await statement("not accepted")).rows).toEqual([]);
});

it("refuses in the table what the rules don't allow", async () => {
  const f = await ended();
  await sweep();
  const set = (change: string) =>
    query(
      `UPDATE compute_course_retentions SET ${change} WHERE resource_id=$1`,
      [f.id],
    );
  for (const bad of [
    "payer_account_id=NULL",
    "hold='undelivered'",
    "state='held'",
    "state='held',hold='other'",
    "decided_at=NOW()",
    "decided_by=gen_random_uuid()",
    "state='held',hold='instructor',payer_account_id=NULL,decided_at=NOW(),decided_by=gen_random_uuid()",
  ])
    await expect(set(bad)).rejects.toMatchObject({ code: "23514" });
  await set("state='held',hold='terms',payer_account_id=NULL");
});

const EPOCH =
  "metadata=jsonb_set(metadata,'{billing,course_funding,funding_epoch}',to_jsonb(gen_random_uuid()::text))";
it.each([
  ["vm", "desired_state='running'"],
  ["vm", "stopped_at=NULL"],
  ["vm", EPOCH],
  [
    "vm",
    "metadata=jsonb_set(metadata,'{billing,course_funding,binding,source}','{\"kind\":\"personal\"}')",
  ],
  ["vm", "desired_state='deleted'"],
  // what the credit was asked for
  [
    "vm",
    "metadata=jsonb_set(metadata,'{billing,stopped_rate,hourly_cost_usd}','\"0.0001\"')",
  ],
  [
    "volume",
    "metadata=jsonb_set(metadata,'{billing,rate,hourly_cost_usd}','\"0.0001\"')",
  ],
  [
    "vm",
    "metadata=jsonb_set(metadata,'{billing,course_funding,binding,reservation_id}',to_jsonb(gen_random_uuid()::text))",
  ],
  [
    "volume",
    "metadata=jsonb_set(metadata,'{billing,course_funding,binding,payer_account_id}',to_jsonb(gen_random_uuid()::text))",
  ],
  // (it grew after all)
  ["volume", "metadata=jsonb_set(metadata,'{provider}','{\"size_gb\":1000}')"],
  // it can be attached to a VM that runs
  ["volume", "attachment_state='unknown'"],
])("deletes no %s if this changes right before: %s", async (kind, change) => {
  const f = await ended(kind);
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  mockMeanwhile = () =>
    query(
      `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"} SET ${change} WHERE id=$1`,
      [f.id],
    );
  await sweep();
  mockMeanwhile = undefined;
  expect((await last(f)).state).toBe("active");
  const { work, events } = await deletionOf(f);
  expect([work, events]).toEqual([[], []]);
});

it("doesn't delete a volume whose VM starts, or to which one is attached, right before", async () => {
  for (const attach of [false, true]) {
    const vm = await ended();
    const volume = await ended("volume");
    // (a VM of the same owner with other funding)
    await query(
      "UPDATE compute_vms SET owner_account_id=$2,metadata=metadata #- '{billing,course_funding}' WHERE id=$1",
      [vm.id, volume.student],
    );
    const reserve = () =>
      query(
        "UPDATE compute_volumes SET attached_vm_id=$2,attachment_state='reserved' WHERE id=$1",
        [volume.id, vm.id],
      );
    const run = () =>
      query("UPDATE compute_vms SET desired_state='running' WHERE id=$1", [
        vm.id,
      ]);
    await (attach ? run() : reserve());
    await sweep();
    await days(volume, 29.5, 0.5);
    await pass(volume, 2 * DAY);
    mockMeanwhile = attach ? reserve : run;
    await sweep();
    mockMeanwhile = undefined;
    await kept(volume);
    await sweep();
    expect(await last(volume)).toMatchObject({
      state: "ended",
      reason: "in-use",
    });
  }
});

// (PGlite has only one connection)
const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
postgresIt("waits for an admin who is deciding", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  const admin = await getPool().connect();
  let swept: Promise<void> | undefined;
  try {
    await admin.query("BEGIN");
    await admin.query(
      "UPDATE compute_course_retentions SET decided_at=NOW(),decided_by=$2 WHERE resource_id=$1",
      [f.id, ADMIN],
    );
    swept = sweep();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await admin.query("COMMIT");
  } finally {
    admin.release();
  }
  await swept;
  await kept(f);
  expect((await last(f)).state).toBe("active");
});

it.each(["vm", "volume"])(
  "deletes only what is due first, here a %s, if the credit is enough for the other one",
  async (kind) => {
    const c = await course();
    const both = [await make("vm", c), await make("volume", c)];
    await endHold(both[0]);
    await both[1].sweep();
    await sweep();
    await days(both[0], 29.5, 0.5);
    await pass(both[0], 2 * DAY);
    await credit(both[0], 1.5 * PERIOD);
    const first = both.find((f) => f.kind === kind)!;
    const other = both.find((f) => f !== first)!;
    await query(
      "UPDATE compute_course_retentions SET delete_at=delete_at-interval '1 minute' WHERE resource_id=$1",
      [first.id],
    );
    // (written again, so that the table has them in the other order)
    await query(
      `WITH both_rows AS (DELETE FROM compute_course_retentions WHERE resource_id=ANY($1::uuid[]) RETURNING *)
       INSERT INTO compute_course_retentions SELECT * FROM both_rows ORDER BY delete_at DESC`,
      [both.map(({ id }) => id)],
    );
    // Another sweep starts after this one added up what both cost.
    if (!process.env.COCALC_TEST_USE_PGLITE)
      mockMeanwhile = async () => {
        mockMeanwhile = undefined;
        await sweep();
      };
    await sweep();
    await deleted(first);
    await kept(other);
    expect(await last(other)).toMatchObject({ reason: "course-funded" });
  },
);

it("deletes nothing on a bay whose setting is old, or if the seed doesn't answer", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, DAY);
  expect(await alertBody()).not.toContain("DELETION OVERDUE");
  await pass(f, DAY);
  const now = mockSettings.compute_vm_course_retention_enabled;
  for (const seed of [
    async () => `yes ${randomUUID()}`,
    async () => "no",
    async () => undefined,
    async () => {
      throw new Error("seed down");
    },
  ]) {
    mockSeed = seed;
    await sweep();
    await kept(f);
    expect((await last(f)).state).toBe("active");
  }
  expect(await alertBody()).toMatch(new RegExp(`${f.id}.*DELETION OVERDUE`));
  mockSeed = async () => now;
  await sweep();
  await deleted(f);
});

describe("the setting for all unpaid disks", () => {
  const ALL = "compute_vm_unfunded_deletion";
  const turnAll = async (value: string) => {
    mockSettings[ALL] = value;
    await query("DELETE FROM server_settings WHERE name=$1", [ALL]);
    await query("INSERT INTO server_settings (name,value) VALUES ($1,$2)", [
      ALL,
      value,
    ]);
  };
  const on = () => `yes ${randomUUID()}`;
  afterEach(async () => {
    await query("DELETE FROM server_settings WHERE name=$1", [ALL]);
  });

  it.each(["vm", "volume"])(
    "keeps a course's %s while it is off, and gives it the full time after that",
    async (kind) => {
      const f = await ended(kind);
      await sweep();
      await days(f, 29.5, 0.5);
      expect(await status(f)).toBeDefined();
      await turnAll("no");
      expect(await status(f)).toBeUndefined();
      await expect(requireCourseDiskAdmission()).rejects.toThrow("turned off");
      await days(f, 3);
      await kept(f);
      await turnAll(on());
      await sweep();
      expect(await daysLeft(f)).toBeGreaterThan(29.9);
      await kept(f);
      // off and on again, and no sweep saw that
      await days(f, 29.5, 0.5);
      await turnAll(on());
      await pass(f, 2 * DAY);
      await sweep();
      await kept(f);
      expect(await daysLeft(f)).toBeGreaterThan(29.9);
    },
  );

  it.each([
    ["vm", "reconcile_ssh_access"],
    ["vm", "reconcile"],
    ["volume", "reconcile_volume"],
  ])(
    "keeps a course's %s also if other work (%s) comes before that of its order",
    async (kind, action) => {
      const f = await ended(kind);
      await sweep();
      await days(f, 29.5, 0.5);
      const { state, desired_state } = (await f.read()) as any;
      await pass(f, 2 * DAY);
      await sweep();
      await deleted(f);
      const [order] = await query(
        "SELECT * FROM compute_resource_work WHERE resource_id=$1 AND state='queued' AND action LIKE 'delete%'",
        [f.id],
      );
      const other = { ...order, id: randomUUID(), action, payload: {} };
      // (while it is still on, that doesn't count as if the provider was asked)
      if (action === "reconcile_ssh_access") await handleComputeWork(other);
      await turnAll("no");
      await handleComputeWork(other);
      await handleComputeWork(order);
      expect(mockDeleted).toEqual([]);
      expect(await f.read()).toMatchObject({ state, desired_state });
      expect(
        await query(
          "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND state='queued' AND action LIKE 'delete%'",
          [f.id],
        ),
      ).toEqual([]);
    },
  );

  it.each([
    ["vm", ALL],
    ["volume", ALL],
    ["vm", "compute_vm_course_retention_enabled"],
    ["volume", "compute_vm_course_retention_enabled"],
  ])(
    "takes back the order for a course's %s if %s is turned off before the provider is asked",
    async (kind, name) => {
      const f = await ended(kind);
      await sweep();
      await days(f, 29.5, 0.5);
      const { state, desired_state } = (await f.read()) as any;
      await pass(f, 2 * DAY);
      await sweep();
      await deleted(f);
      if (name === ALL) await turnAll("no");
      else await turn("off");
      await work(f);
      expect(mockDeleted).toEqual([]);
      expect(await f.read()).toMatchObject({ state, desired_state });
      expect(await last(f)).toMatchObject({
        state: "ended",
        reason: "turned-off",
      });
      if (name === ALL) await turnAll(on());
      else await turn("on");
      await sweep();
      expect(await last(f)).toMatchObject({ state: "active" });
      expect(await daysLeft(f)).toBeGreaterThan(29.9);
    },
  );
});

postgresIt("can't be turned off while it deletes", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  const admin = await getPool().connect();
  let swept: Promise<void> | undefined;
  try {
    // The deletion waits here, after it read the setting.
    await admin.query("BEGIN");
    await admin.query("LOCK TABLE compute_resource_events IN SHARE MODE");
    swept = sweep();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await admin.query("SET LOCAL lock_timeout='500ms'");
    await expect(
      admin.query(
        "UPDATE server_settings SET value='no' WHERE name='compute_vm_course_retention_enabled'",
      ),
    ).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await admin.query("ROLLBACK");
    admin.release();
  }
  await swept;
  await deleted(f);
});

describe("asks for the course's credit again if it waited for a lock since", () => {
  // The course can pay again while the deletion waits.
  async function paidWhileItWaits(
    lock: (client: PoolClient, id: string) => Promise<unknown>,
    waitsFor: string,
  ) {
    const f = await ended();
    await sweep();
    await days(f, 29.5, 0.5);
    await pass(f, 2 * DAY);
    const before_ = await f.read();
    const other = await getPool().connect();
    let swept: Promise<void> | undefined;
    try {
      await other.query("BEGIN");
      await lock(other, f.id);
      swept = sweep();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const { rows } = await other.query(
        "SELECT query FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
      );
      expect(rows).toEqual([{ query: expect.stringContaining(waitsFor) }]);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      // (all in this connection: the tests' pool has no other one)
      for (const table of ["compute_funding_pools", "compute_funding_grants"])
        await other.query(
          `UPDATE ${table} SET authorized_usd=authorized_usd+1000 WHERE id=ANY($1::uuid[])`,
          [[f.source.pool_id, f.source.grant_id]],
        );
      await other.query("COMMIT");
    } finally {
      other.release();
    }
    await swept;
    await kept(f);
    expect(await f.read()).toEqual(before_);
    expect((await last(f)).state).toBe("active");
    await sweep();
    await kept(f);
    expect(await last(f)).toMatchObject({ reason: "course-funded" });
  }

  postgresIt("before it has locked everything", async () => {
    await paidWhileItWaits(
      async (client, id) =>
        await client.query("SELECT 1 FROM compute_vms WHERE id=$1 FOR UPDATE", [
          id,
        ]),
      "FROM compute_vms",
    );
  });

  postgresIt("while it writes", async () => {
    await paidWhileItWaits(
      async (client) =>
        await client.query("LOCK TABLE compute_resource_events IN SHARE MODE"),
      "INSERT INTO compute_resource_events",
    );
  });
});

postgresIt(
  "doesn't let the VM of a volume start while it deletes the volume",
  async () => {
    const vm = await ended();
    const volume = await ended("volume");
    await query(
      "UPDATE compute_vms SET owner_account_id=$2,metadata=metadata #- '{billing,course_funding}' WHERE id=$1",
      [vm.id, volume.student],
    );
    await query(
      "UPDATE compute_volumes SET attached_vm_id=$2,attachment_state='reserved' WHERE id=$1",
      [volume.id, vm.id],
    );
    await sweep();
    await days(volume, 29.5, 0.5);
    await pass(volume, 2 * DAY);
    // The start locked its VM, and commits after the sweep came to the deletion.
    const user = await getPool().connect();
    let swept: Promise<void> | undefined;
    try {
      await user.query("BEGIN");
      await user.query(
        "UPDATE compute_vms SET desired_state='running' WHERE id=$1",
        [vm.id],
      );
      swept = sweep();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await user.query("COMMIT");
    } finally {
      user.release();
    }
    await swept;
    await kept(volume);
  },
);

it("counts a late notice only for the period that it was sent for", async () => {
  const f = await ended("volume");
  await sweep();
  await days(f, 28.5, 0.5);
  const first = await last(f);
  expect(Object.keys(first.notices)).toEqual(["week", "start"]);
  // An admin decides while the notice of the last day is being sent.
  mockNoticeFails = async ({ recipient }) => {
    if (recipient === "student") await goOn(first.id);
    return undefined;
  };
  await days(f, 0.5, 0.5);
  mockNoticeFails = undefined;
  expect((await last(f)).notices.day.delivered_at).toBeTruthy();
  await pass(f, 60 * DAY);
  await sweep();
  await kept(f);
  const next = await last(f);
  expect(next.id).not.toBe(first.id);
  expect(Object.keys(next.notices)).toEqual(["start"]);
  // after an outage too it sends all of its own notices, days apart
  await pass(f, 60 * DAY);
  await sweep();
  await sweep();
  await kept(f);
  expect(await daysLeft(f)).toBeCloseTo(7, 1);

  // An answer that comes back for another notice changes nothing.
  mockNoticeFails = async ({ recipient }) => {
    if (recipient === "student")
      await query(
        "UPDATE compute_course_retentions SET notices=jsonb_set(notices,'{day,id}','\"other\"') WHERE id=$1",
        [next.id],
      );
    return undefined;
  };
  await days(f, 6.25, 0.25);
  const { day } = (await last(f)).notices;
  expect(day).toMatchObject({ id: "other" });
  expect(day.delivered_at).toBeUndefined();
});

it.each([
  ["start", 0],
  ["week", 7],
  ["day", 1],
])(
  "deletes only after the %s notice was delivered and %s days passed, also if the later ones were",
  async (name, left) => {
    const f = await ended("volume");
    await sweep();
    await days(f, 29.5, 0.5);
    await pass(f, 2 * DAY);
    const datePassed = () =>
      query(
        "UPDATE compute_course_retentions SET delete_at=NOW()-interval '1 day' WHERE resource_id=$1",
        [f.id],
      );
    await datePassed();
    await query(
      "UPDATE compute_course_retentions SET notices=notices-$2 WHERE resource_id=$1",
      [f.id, name],
    );
    mockNoticeFails = () => "before";
    await sweep();
    await kept(f);
    // delivered now, so its days start now
    mockNoticeFails = undefined;
    await sweep();
    if (left) {
      expect(await daysLeft(f)).toBeCloseTo(left, 1);
      await datePassed();
      await pass(f, (left - 0.1) * DAY);
      await sweep();
      await kept(f);
      await pass(f, 0.2 * DAY);
      await sweep();
    }
    await deleted(f);
  },
);

it("does everything once with several workers", async () => {
  const f = await ended();
  const g = await ended("volume");
  const all = () => Promise.all([sweep(), sweep(), sweep()]);
  for (let day = 0; day <= 32; day++) {
    await all();
    await elapse([f.payer, f.student, g.payer, g.student], DAY);
  }
  for (const x of [f, g]) {
    expect(await rows(x)).toHaveLength(1);
    expect(await told(x)).toEqual([3, 3]);
    await deleted(x);
  }
});

it("sends nothing twice if it stops between sending and recording it", async () => {
  const f = await ended();
  for (let day = 0; day < 40; day++) {
    // each notice is stored, but its first replies are lost
    const lost = new Set<string>();
    mockNoticeFails = ({ id }) => {
      if (lost.has(id)) return;
      lost.add(id);
      return "after";
    };
    await sweep();
    await sweep();
    await sweep();
    await pass(f, DAY);
    if ((await f.read()).desired_state === "deleted") break;
  }
  expect(await told(f)).toEqual([3, 3]);
  await deleted(f);
});

it.each([
  ["compute_resource_events", "action<>'delete'"],
  ["compute_resource_work", "action<>'delete'"],
  ["compute_course_retentions", "state<>'deleted'"],
])(
  "requests all of the deletion or nothing if %s can't be written",
  async (table, allowed) => {
    const f = await ended();
    await sweep();
    await days(f, 29.5, 0.5);
    await pass(f, DAY);
    await query(
      `ALTER TABLE ${table} ADD CONSTRAINT test_refuse CHECK (${allowed}) NOT VALID`,
    );
    try {
      await sweep();
      await kept(f);
      expect((await last(f)).state).toBe("active");
    } finally {
      await query(`ALTER TABLE ${table} DROP CONSTRAINT test_refuse`);
    }
    await sweep();
    await deleted(f);
  },
);

it.each(["down", "old"] as const)(
  "changes nothing while the payer's bay is %s",
  async (state) => {
    const f = await ended();
    mockPayer = state;
    await sweep();
    expect(await rows(f)).toEqual([]);
    mockPayer = "ok";
    await sweep();
    await days(f, 22);
    mockPayer = state;
    await days(f, 5);
    expect(await told(f)).toEqual([1, 1]);
    mockPayer = "ok";
    await days(f, 7, 0.5);
    expect(await told(f)).toEqual([3, 3]);
    await kept(f);
    mockPayer = state;
    const row = await last(f);
    await days(f, 10, 5);
    await kept(f);
    expect((await last(f)).state).toBe(row.state);
    mockPayer = "ok";
    await sweep();
    await deleted(f);
  },
);

it("doesn't start for what it can't read or isn't sure to exist, or a VM not known to have stopped", async () => {
  const f = await ended("volume");
  const vm = await ended();
  const set = (kind: string, id: string, change: string) =>
    query(`UPDATE compute_${kind}s SET ${change} WHERE id=$1`, [id]);
  await set("volume", f.id, "attachment_state='unknown'");
  await set("vm", vm.id, "stopped_at=NULL");
  await sweep();
  expect([...(await rows(f)), ...(await rows(vm))]).toEqual([]);
  await set("volume", f.id, "attachment_state='detached',ready_at=NULL");
  await set("vm", vm.id, "stopped_at=NOW(),ready_at=NULL");
  // (also if the course can't pay for anything)
  await query("UPDATE compute_funding_grants SET state='revoked'");
  await sweep();
  expect([...(await rows(f)), ...(await rows(vm))]).toEqual([]);
  await set(
    "volume",
    f.id,
    `ready_at=NOW(),metadata=jsonb_set(metadata,'{billing,course_funding,binding,storage_delete_at}','"soon"')`,
  );
  await set("vm", vm.id, "ready_at=NOW()");
  await sweep();
  expect(await rows(f)).toEqual([]);
  expect(await rows(vm)).toHaveLength(1);
});

/** It exists, but the answer to its reservation was lost. A VM is stopped. */
async function unbound(kind: string, change = "") {
  const f = await make(kind);
  await query(
    `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"}
     SET metadata=(metadata #- '{billing,course_funding,binding}')${change}
       ${kind === "vm" ? ",state='stopped',desired_state='stopped',stopped_at=NOW()" : ""}
     WHERE id=$1`,
    [f.id],
  );
  return f;
}
const bound = async (f: Fixture) =>
  (await f.read()).metadata.billing.course_funding.binding != null;

it.each(["vm", "volume"])(
  "gives a %s without a reservation its own time, from when it is first seen",
  async (kind) => {
    mockLookup = "none";
    const f = await unbound(kind);
    // its reservation can still be made
    await pass(f, 50);
    await sweep();
    await alertRetainedCourseStorage();
    expect(await rows(f)).toEqual([]);
    expect(adminAlert).not.toHaveBeenCalled();

    // the payer's bay can't tell if there is one
    await pass(f, 40 * DAY);
    mockLookup = "down";
    await sweep();
    expect(await rows(f)).toEqual([]);
    expect(await alertBody()).toMatch(
      new RegExp(`${f.id}.*NO RESERVATION, nobody was charged for it`),
    );

    mockLookup = "none";
    await sweep();
    expect(await daysLeft(f)).toBeCloseTo(30, 2);
    expect(await last(f)).toMatchObject({
      state: "active",
      payer_account_id: f.payer,
    });
    expect(await status(f)).toBe((await last(f)).delete_at.toISOString());
    for (const account of [f.student, f.payer]) {
      const [{ body_markdown }] = await notices(account, f.id);
      expect(body_markdown).toContain("contact support");
      expect(body_markdown).not.toContain("credit");
    }
    await days(f, 22);
    await days(f, 7.5, 0.5);
    expect(await told(f)).toEqual([3, 3]);
    await kept(f);
    mockLookup = "down";
    await days(f, 3);
    await kept(f);
    mockLookup = "none";
    await sweep();
    await deleted(f);
    expect(await rows(f)).toHaveLength(1);
  },
);

it.each(["vm", "volume"])(
  "starts a full time for a %s whose lost reservation is found long after its end",
  async (kind) => {
    const f = await unbound(kind);
    await pass(f, 40 * DAY);
    await sweep();
    expect(await bound(f)).toBe(true);
    await f.sweep();
    await f.sweep();
    await sweep();
    await kept(f);
    expect(await daysLeft(f)).toBeCloseTo(30, 2);
    expect(await told(f)).toEqual([1, 1]);
    expect((await notices(f.student, f.id))[0].body_markdown).toContain(
      "add credit",
    );
    await days(f, 22);
    await days(f, 7.5, 0.5);
    expect(await told(f)).toEqual([3, 3]);
    await kept(f);
    await days(f, 1.5, 0.5);
    await deleted(f);
  },
);

it.each(["vm", "volume"])(
  "goes on with the time of a %s when its lost reservation is found",
  async (kind) => {
    mockLookup = "none";
    const f = await unbound(kind);
    await pass(f, 40 * DAY);
    await sweep();
    await days(f, 20);
    const before_ = await last(f);
    mockLookup = "ok";
    await sweep();
    expect(await bound(f)).toBe(true);
    await f.sweep();
    await sweep();
    expect(await rows(f)).toEqual([before_]);
    await days(f, 9.5, 0.5);
    expect(await told(f)).toEqual([3, 3]);
    await kept(f);
    await days(f, 1.5, 0.5);
    await deleted(f);
  },
);

it.each(["vm", "volume"])(
  "stops the clock of a %s while the hold of a found reservation pays",
  async (kind) => {
    mockLookup = "none";
    const f = await unbound(kind);
    await pass(f, 2 * HOUR);
    await sweep();
    expect(await daysLeft(f)).toBeCloseTo(30, 2);
    await days(f, 1);
    // (a shorter setting is for disks whose time starts after it)
    mockSettings.compute_vm_course_retention_days = "7";
    mockLookup = "ok";
    await sweep();
    expect(await last(f)).toMatchObject({
      state: "ended",
      reason: "course-funded",
    });
    await days(f, 1);
    expect(await rows(f)).toHaveLength(1);
    await days(f, 2);
    expect(await rows(f)).toHaveLength(2);
    // the 29 days that were left
    expect(await daysLeft(f)).toBeGreaterThan(27.9);
    await kept(f);
  },
);

/** Neither its funding nor this bay says whose course it is. */
async function withoutInstructor(kind: string) {
  // (a source without a payer or an epoch can't have a reservation)
  const f = await unbound(
    kind,
    `#-'{billing,course_funding,source,payer_account_id}' #- '{billing,course_funding,funding_epoch}'`,
  );
  await query(
    `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"}
     SET metadata=jsonb_set(metadata,'{billing,course_funding,source,pool_id}',to_jsonb($2::text)) WHERE id=$1`,
    [f.id, randomUUID()],
  );
  await pass(f, 40 * DAY);
  await sweep();
  expect(await last(f)).toMatchObject({
    state: "held",
    hold: "instructor",
    payer_account_id: null,
    reason: "its instructor isn't known",
  });
  await days(f, 40, 20);
  await kept(f);
  expect(await told(f)).toEqual([0, 0]);
  expect(await rows(f)).toHaveLength(1);
  return f;
}

it.each(["vm", "volume"])(
  "needs an admin to name the instructor of a %s if it isn't known, and tells both",
  async (kind) => {
    const f = await withoutInstructor(kind);
    const { id } = await last(f);
    // to go on without one isn't possible
    await expect(goOn(id)).rejects.toMatchObject({ code: "23514" });
    const { rowCount } = await statement("go on, this is the instructor", {
      RETENTION_ID: id,
      YOUR_ACCOUNT_ID: ADMIN,
      INSTRUCTOR_ACCOUNT_ID: f.payer,
    });
    expect(rowCount).toBe(1);
    await sweep();
    await fullPeriod(f, [0, 0]);
    expect((await last(f)).payer_account_id).toBe(f.payer);
  },
);

it("goes on by itself, and tells both, when the instructor is found", async () => {
  const f = await withoutInstructor("volume");
  await query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,source,pool_id}',to_jsonb($2::text)) WHERE id=$1",
    [f.id, f.source.pool_id],
  );
  await sweep();
  expect((await rows(f))[0]).toMatchObject({
    state: "ended",
    reason: "instructor-found",
  });
  await fullPeriod(f, [0, 0]);
});

it("has no time for a course VM or volume that was never made", async () => {
  mockLookup = "none";
  for (const kind of ["vm", "volume"]) {
    const f = await unbound(kind);
    await query(
      `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"} SET ready_at=NULL WHERE id=$1`,
      [f.id],
    );
    await pass(f, DAY);
    await sweep();
    expect(await rows(f)).toEqual([]);
  }
  await alertRetainedCourseStorage();
  expect(adminAlert).not.toHaveBeenCalled();
});

it.each(["vm", "volume"])(
  "ends when the student pays for the %s, and never deletes it for the course then",
  async (kind) => {
    const f = await ended(kind);
    await sweep();
    await days(f, 29.5, 0.5);
    await pass(f, DAY);
    await query(
      `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"}
       SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,source}','{"kind":"personal"}') WHERE id=$1`,
      [f.id],
    );
    await sweep();
    expect(await last(f)).toMatchObject({
      state: "ended",
      reason: "other-funding",
    });
    await days(f, 5);
    await kept(f);
    expect(await rows(f)).toHaveLength(1);
  },
);

it("doesn't delete a VM that is being switched to personal funding", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, DAY);
  const id = randomUUID();
  await query(
    `INSERT INTO compute_vm_personal_consents (id,payer_account_id,vm_id,operation_id,terms,review,state,approval_url,approval_expires_at)
     VALUES ($1,$2,$3,$1,$4,'{}','preparing','url',NOW())`,
    [id, f.student, f.id, { ends_at: "2100-01-01T00:00:00Z" }],
  );
  await sweep();
  await kept(f);
  await query("DELETE FROM compute_vm_personal_consents WHERE id=$1", [id]);
  // (the student's home bay is another one)
  await query(
    `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state)
     VALUES ($1,'vm',$2,'personal_funding_handoff','k','{}','done')`,
    [id, f.id],
  );
  await sweep();
  await kept(f);
  await query(
    `UPDATE compute_resource_work SET payload='{"result":{"state":"aborted"}}' WHERE id=$1`,
    [id],
  );
  await sweep();
  await deleted(f);
});

it("ends when the VM starts again, and the next time is a full one", async () => {
  const f = (await ended()) as Awaited<ReturnType<typeof vmFixture>>;
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, DAY);
  // it adds no disk, so it doesn't need the limit
  await turn("off");
  const operation = randomUUID();
  const prepared = await prepareCourseVmRestart(
    await f.read(),
    operation,
    null,
  );
  await requestScheduledVmState({
    vm: await f.read(),
    desired_state: "running",
    actor_kind: "owner",
    idempotency_key: operation,
    prepared_funding: prepared,
  });
  await requireCourseVmService(await f.read(), true);
  expect(await status(f)).toBeUndefined();
  await turn("on");
  await sweep();
  expect(await last(f)).toMatchObject({ state: "ended", reason: "restarted" });
  expect((await f.read()).desired_state).toBe("running");

  await query(
    "UPDATE compute_vm_instances SET running_at=clock_timestamp() WHERE vm_id=$1 AND generation=2",
    [f.id],
  );
  await endHold(f);
  await sweep();
  expect(await rows(f)).toHaveLength(2);
  expect(await daysLeft(f)).toBeCloseTo(30, 2);
  // (its owner's agreement went on too)
  expect((await last(f)).state).toBe("active");
});

it("makes no course disk larger while nothing limits how long it is kept", async () => {
  const f = await make("volume");
  const volume: any = await f.read();
  const grow = () =>
    reserveCourseVolumeGrowth(volume, {
      operation_id: randomUUID(),
      expected_funding_version:
        volume.metadata.billing.course_funding.funding_epoch,
      size_gb: 2,
      rate: { hourly_cost_usd: "0.2", pricing_snapshot: {} },
    });
  await turn("off");
  await expect(grow()).rejects.toThrow("larger course volumes, are turned off");
  await turn("on");
  await grow();
});

it("starts a full period with all notices for every disk after it was turned off", async () => {
  const f = await ended();
  const g = await ended("volume");
  await sweep();
  // g has an earlier row with days left too
  await days(g, 20);
  await credit(g, 1000);
  await sweep();
  await credit(g, 0);
  await sweep();
  expect(await daysLeft(g)).toBeCloseTo(10, 1);
  // f: all three notices are sent and its date passes
  await days(f, 29.5, 0.5);
  await turn("off");
  await pass(f, 5 * DAY);
  expect(await status(f)).toBeUndefined();
  await sweep();
  const before_ = [await told(f), await told(g)];
  expect(before_[0]).toEqual([3, 3]);
  for (const x of [f, g]) {
    // much later
    await days(x, 100, 20);
    await kept(x);
  }
  expect([await told(f), await told(g)]).toEqual(before_);
  const body = await alertBody();
  expect(body).toContain("NOTHING LIMITS HOW LONG");
  for (const x of [f, g])
    expect(body).toMatch(new RegExp(`${x.id}.*so far, no deletion date`));
  expect(body).not.toContain("to be deleted 2");

  await turn("on");
  await sweep();
  for (const x of [f, g])
    expect((await rows(x)).at(-2)).toMatchObject({
      state: "ended",
      reason: "turned-off",
    });
  expect(await daysLeft(g)).toBeCloseTo(30, 1);
  await fullPeriod(f, before_[0]);
  // (the same days passed only for f)
  await fullPeriod(g, before_[1]);
});

it("starts a full period also for a disk that the course could pay for when it was turned off", async () => {
  const f = await ended();
  await sweep();
  await days(f, 20);
  await credit(f, 1000);
  await sweep();
  await turn("off");
  await sweep();
  await credit(f, 0);
  await days(f, 5);
  await turn("on");
  await sweep();
  await fullPeriod(f, [1, 1]);
});

it.each([
  ["was off while no worker ran", 100],
  ["was off for less than an hour", 0],
  ["gets another turning on without ever seeing that it was off", undefined],
])(
  "starts a full period, also after all notices, if a bay %s",
  async (_, off) => {
    const f = await ended("volume");
    const paused = await ended();
    await sweep();
    // (one that has days left, but no open period)
    await days(paused, 20);
    await credit(paused, 1000);
    await sweep();
    await days(f, 29.5, 0.5);
    await pass(f, 5 * DAY);
    const before_ = await told(f);
    expect(before_).toEqual([3, 3]);
    if (off != null) {
      await turn("off");
      expect(await status(f)).toBeUndefined();
      expect(await alertBody()).not.toContain("to be deleted 2");
      await pass(f, off * DAY);
    }
    await turn("on");
    // the old date doesn't count anymore
    expect(await status(f)).toBeUndefined();
    expect(await alertBody()).not.toContain("to be deleted 2");
    await credit(paused, 0);
    await sweep();
    await kept(f);
    expect(await rows(f)).toMatchObject([
      { state: "ended", reason: "turned-off" },
      { state: "active" },
    ]);
    expect(await status(f)).toBeTruthy();
    expect(await alertBody()).toContain("to be deleted 2");
    expect(await daysLeft(paused)).toBeCloseTo(30, 1);
    await fullPeriod(f, before_);
  },
);

it("is off if it was turned on without an id, as by hand in the database", async () => {
  const f = await ended("volume");
  const g = await ended();
  await query("UPDATE compute_funding_grants SET state='revoked'");
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 5 * DAY);
  await query("DELETE FROM compute_course_retentions WHERE resource_id=$1", [
    g.id,
  ]);
  for (const value of ["yes", "true", "yes 1", "no"]) {
    mockSettings.compute_vm_course_retention_enabled = value;
    await store(value);
    await sweep();
    await kept(f);
    expect(await rows(g)).toEqual([]);
    expect(await status(f)).toBeUndefined();
    expect(await alertBody()).toContain("NOTHING LIMITS HOW LONG");
    await expect(requireCourseDiskAdmission()).rejects.toThrow("turned off");
  }
});

it("leaves held disks held while it is off, and their decisions waiting", async () => {
  const f = await held("volume");
  mockNoticeFails = undefined;
  const { id } = await last(f);
  const before_ = await told(f);
  // turning it off and on decides nothing
  await turn("off");
  await turn("on");
  await sweep();
  expect(await rows(f)).toMatchObject([{ id, state: "held" }]);
  await turn("off");
  await sweep();
  expect(await goOn(id)).toBe(1);
  await days(f, 10, 5);
  expect(await rows(f)).toMatchObject([{ id, state: "held" }]);
  expect(await alertBody()).toContain(
    `HELD, YOU HAVE TO DECIDE (retention ${id}`,
  );
  await kept(f);
  await turn("on");
  await sweep();
  await fullPeriod(f, before_);
});

it("doesn't delete a disk if it was turned off right before, also if the cached setting is old", async () => {
  const f = await ended("volume");
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  const now = mockSettings.compute_vm_course_retention_enabled as string;
  // (or off and on again)
  for (const value of ["no", `yes ${randomUUID()}`]) {
    mockMeanwhile = () => store(value);
    await sweep();
    mockMeanwhile = undefined;
    await kept(f);
    expect((await last(f)).state).toBe("active");
    await store(now);
  }
  await sweep();
  await deleted(f);
});

it("starts nothing more once it is turned off during a sweep", async () => {
  const both = [await ended(), await ended("volume")];
  mockMeanwhile = async () => {
    mockMeanwhile = undefined;
    await store("no");
  };
  await sweep();
  // (one was already being handled)
  expect((await Promise.all(both.map(rows))).flat()).toHaveLength(1);
});

it("starts nothing by default", async () => {
  delete mockSettings.compute_vm_course_retention_enabled;
  const { EXTRAS } = jest.requireActual(
    "@cocalc/util/db-schema/site-settings-extras",
  );
  const spec = EXTRAS.compute_vm_course_retention_enabled;
  mockSettings.compute_vm_course_retention_enabled = spec.to_val(spec.default);
  await query(
    "DELETE FROM server_settings WHERE name='compute_vm_course_retention_enabled'",
  );
  const f = await ended();
  await sweep();
  expect(await rows(f)).toEqual([]);
});

it("tells admins if a disk without a rate keeps the others of its pool", async () => {
  const c = await course();
  const [f, g] = [await make("volume", c), await make("vm", c)];
  await endHold(g);
  await f.sweep();
  await query(
    "UPDATE compute_vms SET metadata=metadata #- '{billing,stopped_rate,hourly_cost_usd}' WHERE id=$1",
    [g.id],
  );
  await sweep();
  for (const x of [f, g]) expect(await rows(x)).toEqual([]);
  expect(await alertBody()).toMatch(
    new RegExp(
      `${g.id}.*COST UNKNOWN, so all disks of the same course pool may be kept without a limit`,
    ),
  );
});

it("counts the same credit only once for all disks that are kept", async () => {
  const c = await course();
  const [f, g] = [await make("vm", c), await make("volume", c)];
  await endHold(f);
  await g.sweep();
  await credit(f, PERIOD * 1.5);
  await sweep();
  for (const x of [f, g])
    expect(await rows(x)).toMatchObject([{ state: "active" }]);
  await credit(f, PERIOD * 2.01);
  await sweep();
  for (const x of [f, g])
    expect(await rows(x)).toMatchObject([
      { state: "ended", reason: "course-funded" },
    ]);
  await credit(f, PERIOD * 1.5);
  await sweep();
  expect(await last(f)).toMatchObject({ state: "active" });
  // one that its owner deletes, or uses, doesn't count
  await query(
    "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
    [g.id],
  );
  await sweep();
  expect(await last(f)).toMatchObject({ reason: "course-funded" });

  // Another student of the same pool has their own grant.
  await query(
    `UPDATE compute_volumes SET desired_state='ready',metadata=jsonb_set(metadata,
       '{billing,course_funding,binding,source,grant_id}',to_jsonb(gen_random_uuid()::text)) WHERE id=$1`,
    [g.id],
  );
  await sweep();
  expect(await last(f)).toMatchObject({ state: "active" });
  await query(
    "UPDATE compute_funding_pools SET authorized_usd=spent_usd+reserved_usd+released_usd+$2 WHERE id=$1",
    [f.source.pool_id, PERIOD * 2.01],
  );
  await sweep();
  expect(await last(f)).toMatchObject({ reason: "course-funded" });
});

it("ends when the owner deletes it", async () => {
  const f = await ended();
  await sweep();
  await query(
    "UPDATE compute_vms SET desired_state='deleted',state='deleting' WHERE id=$1",
    [f.id],
  );
  await sweep();
  expect(await last(f)).toMatchObject({
    state: "ended",
    reason: "resource-deleted",
  });
  await days(f, 40, 10);
  expect(await rows(f)).toHaveLength(1);
  expect(await resourceWork(f.id)).toEqual(["stop"]);
});

it("deletes a volume of a stopped VM after the VM", async () => {
  const c = await course();
  const vm = await make("vm", c);
  const volume = await make("volume", c);
  await query("UPDATE compute_vms SET home_volume_id=$2 WHERE id=$1", [
    vm.id,
    volume.id,
  ]);
  await query(
    "UPDATE compute_volumes SET attached_vm_id=$2,attachment_state='reserved' WHERE id=$1",
    [volume.id, vm.id],
  );
  await pass(vm, 30);
  await vm.sweep();
  await volume.sweep();
  await pass(vm, 80 * HOUR);
  await vm.sweep();
  await volume.sweep();
  // still in use, as nothing confirms that the VM stopped
  await sweep();
  expect([...(await rows(vm)), ...(await rows(volume))]).toEqual([]);
  await (vm as any).stopped();
  await sweep();
  await days(vm, 29.5, 0.5);
  await setHeld(vm, true);
  await pass(vm, DAY);
  await sweep();
  await kept(volume);
  await setHeld(vm, false);
  await sweep();
  await deleted(vm);
  await sweep();
  await kept(volume);
  await work(vm);
  await sweep();
  await deleted(volume);
  await work(volume);
  expect(mockDeleted).toEqual([vm.id, volume.id]);
});

it("deletes a course's volume that is attached to a stopped VM with other funding", async () => {
  const vm = await ended();
  const volume = await ended("volume");
  await query(
    "UPDATE compute_vms SET owner_account_id=$2,home_volume_id=$3,metadata=metadata #- '{billing,course_funding}' WHERE id=$1",
    [vm.id, volume.student, volume.id],
  );
  await query(
    "UPDATE compute_volumes SET attached_vm_id=$2,attachment_state='reserved' WHERE id=$1",
    [volume.id, vm.id],
  );
  await sweep();
  await days(volume, 31, 0.5);
  await deleted(volume);
  await work(volume);
  expect(mockDeleted).toEqual([volume.id]);
  expect(await vm.read()).toMatchObject({
    desired_state: "stopped",
    home_volume_id: null,
  });
});

it("takes the days and the amount from the settings, and never deletes sooner because of a bad one", async () => {
  for (const bad of [
    "",
    "0",
    0,
    null,
    undefined,
    "x",
    NaN,
    -5,
    6,
    7.5,
    366,
    "0x7",
    [7],
    "7 days",
    "1e1",
    "+7",
    true,
  ]) {
    mockSettings.compute_vm_course_retention_days = bad;
    expect((await getCourseRetentionSettings()).days).toBe(30);
  }
  for (const bad of [
    "",
    "0",
    0,
    null,
    undefined,
    "x",
    NaN,
    -5,
    "0x7",
    [7],
    "7usd",
  ]) {
    mockSettings.compute_vm_course_retention_alert_usd = bad;
    expect((await getCourseRetentionSettings()).alert_usd).toBe(25);
  }
  mockSettings.compute_vm_course_retention_days = "365";
  const f = await ended("volume");
  await sweep();
  expect(await daysLeft(f)).toBeCloseTo(365, 2);
  // a change is for new ones
  mockSettings.compute_vm_course_retention_days = 7;
  await days(f, 10);
  expect(await daysLeft(f)).toBeCloseTo(355, 1);
  const g = await ended("volume");
  await sweep();
  await sweep();
  expect(await daysLeft(g)).toBeCloseTo(7, 2);
  // the notice at the start is also 7 days before
  expect(await told(g)).toEqual([2, 2]);
  await days(g, 6.5, 0.5);
  expect(await told(g)).toEqual([3, 3]);
  await kept(g);
  await days(g, 1, 0.5);
  await deleted(g);
  await kept(f);
});

it("tells admins the date, and which disk has cost too much", async () => {
  const f = await ended();
  await credit(f, 1000);
  await sweep();
  expect(await alertBody()).toContain("no deletion date");
  await credit(f, 0);
  await sweep();
  let body = await alertBody();
  expect(body).toContain(
    `to be deleted ${(await last(f)).delete_at.toISOString()}`,
  );
  expect(body).not.toContain("COST MORE THAN");
  await pass(f, (25 / PROVIDER) * HOUR);
  expect(await alertBody()).toContain("COST MORE THAN $25");
  mockSettings.compute_vm_course_retention_alert_usd = "40";
  body = await alertBody();
  expect(body).not.toContain("COST MORE THAN");
});

/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// How long CoCalc keeps a course's disk that the course can't pay for: the
// clock, the three notices, the deletion, and what ends or stops it.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getCourseRetentionSettings } from "../config";
import { requestScheduledVmState } from "../scheduled-stop";
import { handleComputeWork } from "../worker";
import { addRetentionDates, sweepCourseRetentions } from "./course-retention";
import { alertRetainedCourseStorage } from "./retained-course-storage";
import { publicVmFundingStatus, requireCourseVmService } from "./vm-funding";
import { prepareCourseVmRestart } from "./vm-restart";
import { publicVolumeFundingStatus } from "./volume-funding";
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
  | ((notice: any) => "before" | "after" | undefined)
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
    const fails = mockNoticeFails?.(notice);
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
}, 60_000);
afterEach(async () => {
  jest.clearAllMocks();
  mockNoticeFails = undefined;
  mockPayer = "ok";
  mockLookup = "ok";
  mockMeanwhile = undefined;
  mockDeleted.length = 0;
  for (const key in mockSettings) delete mockSettings[key];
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

it("lists a course's disk without a date until the schema update made the table", async () => {
  const list = async () => {
    const resource = {
      id: randomUUID(),
      funding_status: { source: { kind: "course" } },
    };
    await addRetentionDates([resource]);
    return resource;
  };
  const pool = getPool();
  const query = pool.query.bind(pool) as (...args: any[]) => any;
  const spy = jest.spyOn(pool, "query") as jest.SpyInstance;
  try {
    // (the database's own error for a table that isn't there)
    spy.mockImplementation((sql: string, ...args) =>
      query(sql.replace("compute_course_retentions", "not_made_yet"), ...args),
    );
    expect((await list()).funding_status).toEqual({
      source: { kind: "course" },
    });
    // any other error is one
    spy.mockImplementation((sql: string, ...args) =>
      query(sql.replace("funding_epoch", "no_such_column"), ...args),
    );
    await expect(list()).rejects.toMatchObject({ code: "42703" });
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
  const state = (to: string) =>
    query(
      "UPDATE compute_course_retentions SET state=$2 WHERE resource_id=$1",
      [f.id, to],
    );
  await state("held");
  await sweep();
  await kept(f);
  await state("active");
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

/** The statement in the runbook, as an admin would fill it in. */
const decide = async (what: "keep" | "delete", id: string, admin: string) => {
  const runbook = readFileSync(
    join(
      __dirname,
      "../../../../../docs/course-sponsored-compute-operations.md",
    ),
    "utf8",
  );
  const sql = runbook.match(
    new RegExp("```sql\\n-- retention: " + what + "\\n([^`]*)```"),
  )![1];
  const { rowCount } = await getPool().query(
    sql
      .replace("RETENTION_ID", id)
      .replace("YOUR_ACCOUNT_ID", admin)
      .replace("'30 days'", "'14 days'"),
  );
  return rowCount;
};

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

it("holds a disk whose last notice can't be delivered, and keeps or deletes it as an admin decides", async () => {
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
  expect(body).toContain(`HELD, YOU HAVE TO DECIDE (retention ${id})`);
  expect(body.indexOf(f.id)).toBeLessThan(body.indexOf(other.id));
  expect(await status(f)).toBeUndefined();
  mockNoticeFails = undefined;
  await days(f, 60, 10);
  await kept(f);
  expect((await last(f)).state).toBe("held");
  const before_ = await told(f);

  const admin = randomUUID();
  expect(await decide("keep", id, admin)).toBe(1);
  await sweep();
  expect(await last(f)).toMatchObject({
    id,
    state: "active",
    reason: "admin-keep",
    actor_account_id: admin,
  });
  expect(await daysLeft(f)).toBeCloseTo(14, 2);
  expect((await told(f))[0]).toBe(before_[0] + 1);
  await days(f, 13.5, 0.5);
  expect((await told(f))[0]).toBe(before_[0] + 3);
  await kept(f);
  await days(f, 1.5, 0.5);
  expect((await deleted(f)).actor_kind).toBe("system");
  expect(await decide("keep", id, admin)).toBe(0);
  expect(await decide("delete", id, admin)).toBe(0);
});

it("deletes a held disk at an admin's decision, unless the course can pay", async () => {
  for (const paid of [false, true]) {
    const f = await held("volume");
    const { id } = await last(f);
    const admin = randomUUID();
    if (paid) await credit(f, 1000);
    expect(await decide("delete", id, admin)).toBe(1);
    await sweep();
    if (paid) {
      await kept(f);
      expect((await last(f)).reason).toBe("course-funded");
    } else {
      expect(await deleted(f)).toMatchObject({
        actor_kind: "human",
        actor_account_id: admin,
      });
      expect((await last(f)).state).toBe("deleted");
    }
    mockNoticeFails = undefined;
  }
});

it.each([1, undefined])(
  "leaves a volume to an admin whose owner accepted version %s of the agreement",
  async (version) => {
    const f = await make("volume");
    await query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,retention_agreement}',$2) WHERE id=$1",
      [f.id, JSON.stringify(version ? { version } : null)],
    );
    await endHold(f);
    await sweep();
    const { id, state } = await last(f);
    expect(state).toBe("held");
    expect(await alertBody()).toContain(
      `HELD, YOU HAVE TO DECIDE (retention ${id}): its owner accepted version`,
    );
    await days(f, 60, 20);
    await kept(f);
    expect(await told(f)).toEqual([0, 0]);
    expect(await rows(f)).toHaveLength(1);

    // from then on it is like any other, with all its notices
    expect(await decide("keep", id, randomUUID())).toBe(1);
    await sweep();
    expect(await told(f)).toEqual([1, 1]);
    await days(f, 13.5, 0.5);
    await kept(f);
    await days(f, 1.5, 0.5);
    await deleted(f);
    expect(await told(f)).toEqual([3, 3]);
  },
);

it.each([
  "desired_state='running'",
  "stopped_at=NULL",
  "metadata=jsonb_set(metadata,'{billing,course_funding,funding_epoch}',to_jsonb(gen_random_uuid()::text))",
  "metadata=jsonb_set(metadata,'{billing,course_funding,binding,source}','{\"kind\":\"personal\"}')",
  "desired_state='deleted'",
])("deletes nothing if this changes right before: %s", async (change) => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  mockMeanwhile = () =>
    query(`UPDATE compute_vms SET ${change} WHERE id=$1`, [f.id]);
  await sweep();
  mockMeanwhile = undefined;
  expect((await last(f)).state).toBe("active");
  const { work, events } = await deletionOf(f);
  expect([work, events]).toEqual([[], []]);
});

// (PGlite has only one connection)
const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
postgresIt("waits for an admin who is deciding to keep it", async () => {
  const f = await ended();
  await sweep();
  await days(f, 29.5, 0.5);
  await pass(f, 2 * DAY);
  const admin = await getPool().connect();
  let swept: Promise<void> | undefined;
  try {
    await admin.query("BEGIN");
    await admin.query(
      "UPDATE compute_course_retentions SET delete_at=NOW()+interval '9 days' WHERE resource_id=$1",
      [f.id],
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

it("leaves a disk without a reservation to an admin if its instructor isn't known", async () => {
  for (const kind of ["vm", "volume"]) {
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
    const row = await last(f);
    expect(row).toMatchObject({
      state: "held",
      payer_account_id: null,
      reason: "its instructor isn't known",
    });
    await days(f, 40, 20);
    await kept(f);
    expect(await told(f)).toEqual([0, 0]);
    expect(await decide("keep", row.id, randomUUID())).toBe(1);
    await sweep();
    expect(await told(f)).toEqual([1, 0]);
    expect(await status(f)).toBe((await last(f)).delete_at.toISOString());
  }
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
  await query(
    "UPDATE compute_course_retentions SET state='held' WHERE resource_id=$1",
    [vm.id],
  );
  await pass(vm, DAY);
  await sweep();
  await kept(volume);
  await query(
    "UPDATE compute_course_retentions SET state='active' WHERE resource_id=$1",
    [vm.id],
  );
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
  for (const bad of ["", "0", 0, null, undefined, "x", NaN, -5, 6, 7.5, 366]) {
    mockSettings.compute_vm_course_retention_days = bad;
    expect((await getCourseRetentionSettings()).days).toBe(30);
  }
  for (const bad of ["", "0", 0, null, undefined, "x", NaN, -5]) {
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

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which cloud drives nobody is charged for, and what admins are told, on a real database.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { recordCloudVolumeEvent } from "./audit";
import {
  alertUnchargedCloudDrives,
  driveCharges,
  GROWN_SUBJECT,
  UNCHARGED_SUBJECT,
} from "./uncharged";

const mockAlerts: Record<string, unknown>[] = [];
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async (alert) => void mockAlerts.push(alert),
}));
let mockPrice: string | undefined;
jest.mock("./storage-price", () => ({
  getCloudHomeUsdPerGbMonth: async () => mockPrice,
}));

let mockLimit: number | undefined;
jest.mock("./limits", () => ({ maxAddedGbPerDay: async () => mockLimit }));

const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);
beforeEach(async () => {
  await query("DELETE FROM compute_cloud_volumes");
  await query("DELETE FROM compute_resource_events");
  mockAlerts.length = 0;
  mockPrice = "0.05";
  mockLimit = 1000;
});

interface Drive {
  id: string;
  vm: string;
  owner: string;
}
/** 50 GB, all of it charged today, to an account that can pay */
async function charged(owner = randomUUID(), gb = 50): Promise<Drive> {
  const [id, vm] = [randomUUID(), randomUUID()];
  await query(
    `INSERT INTO accounts (account_id, email_address, created)
     VALUES ($1::uuid, $1::text || '@example.com', NOW()) ON CONFLICT DO NOTHING`,
    [owner],
  );
  await query(
    `INSERT INTO compute_vms
       (id, name, owner_account_id, owning_bay_id, state, desired_state,
        funding_mode, instance_generation, metadata, created_at)
     VALUES ($1, 'box', $2, 'bay-0', 'stopped', 'stopped', 'account-prepaid', 1, '{}', NOW())`,
    [vm, owner],
  );
  await query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region, state,
        head_generation, stored_bytes, stored_bytes_at, billing_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'weur', 'ready', 1, $4, NOW(), 'open', NOW(), NOW())`,
    [id, vm, owner, gb * 1e9],
  );
  await query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, measured_bytes, measured_at, billed_bytes, usd_per_gb_month)
     VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, $2, $3, NOW(), $3, 0.05)`,
    [id, owner, gb * 1e9],
  );
  return { id, vm, owner };
}
const setVolume = ({ id }: Drive, set: string) =>
  query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [id]);
const setVm = ({ vm }: Drive, set: string) =>
  query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [vm]);
const cannotPay = (drive: Drive, deletion?: object) =>
  setVm(
    drive,
    `metadata='${JSON.stringify({ billing: { enforcement: { blocked_at: "2026-12-01T00:00:00.000Z", ...(deletion ? { deletion } : {}) } } })}'`,
  );
const DELETING =
  "state='deleting', delete_requested_at=NOW(), delete_reason='vm-delete', delete_requested_by=owner_account_id, password_encrypted=NULL";
const uncharged = async () => (await driveCharges())[0];

it("a drive that is charged is in no list, and nobody is told", async () => {
  await charged();
  expect(await uncharged()).toMatchObject({
    bytes: 50e9,
    free_bytes: 0,
    reason: null,
    unpaid_since: null,
  });
  expect(await alertUnchargedCloudDrives()).toBe(false);
  expect(mockAlerts).toEqual([]);
});

it.each<[string, (drive: Drive) => Promise<unknown>, number]>([
  ["deleted", (drive) => setVolume(drive, DELETING), 50e9],
  ["no-vm", (drive) => setVm(drive, "deleted_at=NOW()"), 50e9],
  [
    "account-closed",
    ({ owner }) =>
      query("UPDATE accounts SET deleted=TRUE WHERE account_id=$1", [owner]),
    50e9,
  ],
  ["site", (drive) => setVm(drive, "funding_mode='site-funded'"), 50e9],
  ["not-charged", (drive) => setVolume(drive, "billing_state='closed'"), 50e9],
  [
    "not-charged",
    ({ id }) =>
      query(
        "DELETE FROM compute_cloud_volume_storage_days WHERE volume_id=$1",
        [id],
      ),
    50e9,
  ],
  [
    "grown",
    (drive) => setVolume(drive, "pushed_bytes_since_measured=7e9"),
    7e9,
  ],
])("the reason %s", async (reason, change, free_bytes) => {
  const drive = await charged();
  await change(drive);
  expect(await uncharged()).toMatchObject({ reason, free_bytes });
  // (what the site pays for on purpose is only in the totals)
  expect(await alertUnchargedCloudDrives()).toBe(reason !== "site");
});

it("the list has each account once, the largest first, with the price and the total", async () => {
  const owner = randomUUID();
  const small = await charged(owner, 10);
  const large = await charged(owner, 20);
  const other = await charged(undefined, 100);
  const removed = await charged(undefined, 5);
  for (const drive of [small, large, other]) await setVolume(drive, DELETING);
  await recordCloudVolumeEvent({
    volume_id: removed.id,
    action: "cloud_home_volume_purged",
    status: "success",
    details: { stored_bytes: 3e9 },
  });
  await query("DELETE FROM compute_cloud_volumes WHERE id=$1", [removed.id]);
  expect(await alertUnchargedCloudDrives()).toBe(true);
  const [{ subject, body, dedupBySubject, dedupMinutes }] = mockAlerts as any;
  // once a day, though its numbers change
  expect({ subject, dedupBySubject, dedupMinutes }).toEqual({
    subject: UNCHARGED_SUBJECT,
    dedupBySubject: true,
    dedupMinutes: 24 * 60,
  });
  expect(body).toContain("nobody is charged for 130.0 GB ($6.50 a month)");
  const lines = body
    .split("\n")
    .filter((line) => /^ *- (account|drive)/.test(line))
    .map((line) => line.replace(/, deleted.*/, ""));
  expect(lines).toEqual([
    `- account ${other.owner}: 100.0 GB ($5.00 a month)`,
    `  - drive ${other.id}: 100.0 GB ($5.00 a month)`,
    `- account ${owner}: 30.0 GB ($1.50 a month)`,
    `  - drive ${large.id}: 20.0 GB ($1.00 a month)`,
    `  - drive ${small.id}: 10.0 GB ($0.50 a month)`,
  ]);
  expect(body).toContain("was requested: 1, 3.0 GB ($0.15 a month)");
});

it("a drive whose account can't pay is listed with the date, though it is charged", async () => {
  const drive = await charged();
  await cannotPay(drive);
  expect(await alertUnchargedCloudDrives()).toBe(true);
  expect(mockAlerts[0].body).toContain(
    `- drive ${drive.id} (account ${drive.owner}): 50.0 GB ($2.50 a month), since 2026-12-01T00:00:00.000Z; no date for its deletion`,
  );
  await cannotPay(drive, { delete_at: "2026-12-31T06:00:00.000Z" });
  await alertUnchargedCloudDrives();
  expect(mockAlerts[1].body).toContain(
    "will be deleted 2026-12-31T06:00:00.000Z",
  );
  // it is being deleted: then it is in the other list
  await setVolume(drive, DELETING);
  expect(await uncharged()).toMatchObject({
    reason: "deleted",
    unpaid_since: null,
  });
});

it("a drive that was never measured has no size, and one without a price no cost", async () => {
  const drive = await charged();
  await setVolume(drive, "stored_bytes=NULL, billing_state=NULL");
  expect(await uncharged()).toMatchObject({ bytes: null, free_bytes: 0 });
  expect(await alertUnchargedCloudDrives()).toBe(false);
  await cannotPay(drive);
  mockPrice = undefined;
  expect(await alertUnchargedCloudDrives()).toBe(true);
  expect(mockAlerts[0].body).toContain("size unknown, since 2026-12-01");
  await setVolume(drive, "stored_bytes=2e9");
  await alertUnchargedCloudDrives();
  expect(mockAlerts[1].body).toContain(": 2.0 GB, since 2026-12-01");
});

it("little that was added since the last measurement isn't worth a message", async () => {
  await setVolume(await charged(), "pushed_bytes_since_measured=9e8");
  expect(await alertUnchargedCloudDrives()).toBe(false);
});

describe("a drive that grew by more than the limit of a day", () => {
  const grownBy = async (drive: Drive, gb: number) => {
    await setVolume(drive, `stored_bytes=${(50 + gb) * 1e9}`);
    mockAlerts.length = 0;
    await alertUnchargedCloudDrives();
    return mockAlerts.filter(({ subject }) => subject === GROWN_SUBJECT);
  };

  it("is told to admins, once a day", async () => {
    const drive = await charged();
    expect(await grownBy(drive, 1000)).toEqual([]);
    expect(await grownBy(drive, 1001)).toMatchObject([
      { dedupBySubject: true, dedupMinutes: 24 * 60 },
    ]);
    expect(mockAlerts[0].body).toContain(
      `- drive ${drive.id} (account ${drive.owner}): 1001 GB, now 1051 GB`,
    );
    expect(mockAlerts[0].body).toContain(
      "since the size that is charged today",
    );
    mockLimit = 2000;
    expect(await grownBy(drive, 1001)).toEqual([]);
    expect(await grownBy(drive, 2001)).toHaveLength(1);
  });

  it("isn't told without a limit, nor of one that is being deleted", async () => {
    const drive = await charged();
    mockLimit = undefined;
    expect(await grownBy(drive, 5000)).toEqual([]);
    mockLimit = 1000;
    await setVolume(drive, DELETING);
    expect(await grownBy(drive, 5000)).toEqual([]);
  });
});

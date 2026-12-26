/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The query that decides whether a bay can be upgraded, taken from the runbook
// itself: every deletion that an older version queued because a course's funding
// ended must be listed. And the two queries for personal funding below it: which
// earlier approvals exist, and what has to end before going back to an older version.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";

const RUNBOOK = join(
  __dirname,
  "../../../../../docs/course-sponsored-compute-operations.md",
);

/** The first query after this text. */
function queryAfter(start: string): string {
  const [, section, ...more] = readFileSync(RUNBOOK, "utf8").split(start);
  const [, sql] = section?.match(/```sql\n([\s\S]*?)```/) ?? [];
  if (!sql || more.length) throw Error(`the runbook has no query "${start}"`);
  return sql;
}

const upgradeQuery = () => queryAfter("**Upgrading.**");

interface Work {
  key: string | null;
  state?: string | null;
  action?: string;
}
interface Case {
  name: string;
  listed: boolean;
  /** undefined: there is no such resource */
  funding?: object | null | "none";
  desired?: string;
  deleted?: boolean;
  work?: Work;
}

const of = (kind: string, source: string | undefined = kind) => ({
  ...(source ? { source: { kind: source } } : {}),
  binding: { source: { kind } },
});
const course = of("course");
const personal = of("personal");
const deadline = "course-delete:x:1";
const volumeDeadline = "course-volume-delete:x:1";

const cases: Case[] = [
  { name: "a course's, kept", listed: false, funding: course },
  {
    name: "a course's, its deletion work done",
    listed: false,
    funding: course,
    work: { key: deadline, state: "done" },
  },
  {
    name: "a course's, with other work",
    listed: false,
    funding: course,
    work: { key: "k", action: "stop" },
  },
  {
    name: "a course's, already deleted",
    listed: false,
    funding: course,
    deleted: true,
    desired: "deleted",
    work: { key: deadline },
  },
  {
    name: "a course's, to be deleted",
    listed: true,
    funding: course,
    desired: "deleted",
  },
  ...["queued", "in_progress", "failed", null].map((state) => ({
    name: `a course's, deletion work ${state}`,
    listed: true,
    funding: course,
    work: { key: "k", state },
  })),
  {
    name: "a course's, deletion work without a key",
    listed: true,
    funding: course,
    work: { key: null },
  },
  { name: "personal, kept", listed: false, funding: personal },
  {
    name: "personal, deleted by its owner",
    listed: false,
    funding: personal,
    desired: "deleted",
    work: { key: "k" },
  },
  {
    name: "personal, a funding deadline",
    listed: true,
    funding: personal,
    desired: "deleted",
    work: { key: deadline },
  },
  { name: "no funding data", listed: false, funding: "none" },
  { name: "funding data null", listed: false, funding: null },
  {
    name: "no funding data, deleted by its owner",
    listed: false,
    funding: "none",
    desired: "deleted",
    work: { key: "k" },
  },
  {
    name: "no funding data, a funding deadline",
    listed: true,
    funding: "none",
    work: { key: deadline },
  },
  { name: "funding data without a binding", listed: true, funding: {} },
  {
    name: "a course's, its binding lost",
    listed: true,
    funding: { source: { kind: "course" }, funding_epoch: "e" },
  },
  { name: "an unknown kind", listed: true, funding: of("other") },
  {
    name: "personal, but the summary says course",
    listed: true,
    funding: of("personal", "course"),
  },
  {
    name: "a binding without a summary",
    listed: false,
    funding: { binding: { source: { kind: "personal" } } },
  },
  {
    name: "a funding deadline of a resource that isn't there",
    listed: true,
    work: { key: deadline },
  },
];

const ids: string[] = [];
beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterEach(async () => {
  for (const [table, column] of [
    ["compute_vms", "id"],
    ["compute_volumes", "id"],
    ["compute_resource_work", "resource_id"],
    ["compute_vm_personal_consents", "id"],
  ])
    await getPool().query(
      `DELETE FROM ${table} WHERE ${column}=ANY($1::uuid[])`,
      [ids],
    );
});
afterAll(after);

describe.each([
  { kind: "vm", table: "compute_vms", action: "delete" },
  { kind: "volume", table: "compute_volumes", action: "delete_volume" },
])("the upgrade query for a $kind", ({ kind, table, action }) => {
  it.each(cases)("$name: listed=$listed", async (c) => {
    const id = randomUUID();
    const workId = randomUUID();
    ids.push(id);
    if (c.funding !== undefined)
      await getPool().query(
        `INSERT INTO ${table} (id,state,desired_state,deleted_at,metadata)
         VALUES ($1,'stopped',$2,$3,$4)`,
        [
          id,
          c.desired ?? "stopped",
          c.deleted ? new Date() : null,
          c.funding === "none"
            ? {}
            : { billing: { course_funding: c.funding } },
        ],
      );
    const key =
      kind === "volume" && c.work?.key === deadline
        ? volumeDeadline
        : c.work?.key;
    if (c.work)
      await getPool().query(
        `INSERT INTO compute_resource_work
           (id,resource_kind,resource_id,action,idempotency_key,payload,state,
            attempt,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'{}',$6,0,NOW(),NOW())`,
        [
          workId,
          kind,
          id,
          c.work.action ?? action,
          key,
          c.work.state === undefined ? "queued" : c.work.state,
        ],
      );
    const { rows } = await getPool().query(upgradeQuery());
    const found = rows.filter((row) => row.id === id);
    expect(found).toHaveLength(c.listed ? 1 : 0);
    if (c.listed && c.work)
      expect(found[0]).toMatchObject({ work_id: workId, work: key ?? null });
  });
});

const listed = async (start: string, id: string): Promise<boolean> =>
  (await getPool().query(queryAfter(start))).rows.some((row) => row.id === id);

const GOING_BACK = "**Going back from this rule.**";
const EARLIER_APPROVALS = "**An approval from\nbefore that**";

describe.each([
  {
    table: "compute_vms",
    marks: [
      { mark: {}, earlier: true },
      { mark: { stopped_vm: "kept" }, earlier: false },
    ],
  },
  {
    table: "compute_volumes",
    marks: [
      { mark: {}, earlier: true },
      { mark: { alone: true }, earlier: true },
      { mark: { alone: "kept" }, earlier: false },
      { mark: { with_vm: randomUUID() }, earlier: false },
    ],
  },
])("the queries for personal funding in $table", ({ table, marks }) => {
  const add = async (funding: object | undefined, deleted = false) => {
    const id = randomUUID();
    ids.push(id);
    await getPool().query(
      `INSERT INTO ${table} (id,state,desired_state,deleted_at,metadata)
       VALUES ($1,'stopped','stopped',$2,$3)`,
      [
        id,
        deleted ? new Date() : null,
        { billing: funding ? { course_funding: funding } : {} },
      ],
    );
    return id;
  };

  it.each(marks)("$mark: earlier=$earlier", async ({ mark, earlier }) => {
    for (const funding of [
      personal,
      // without a summary
      { binding: { source: { kind: "personal" } } },
    ]) {
      const id = await add({ ...funding, ...mark });
      expect(await listed(EARLIER_APPROVALS, id)).toBe(earlier);
      expect(await listed(GOING_BACK, id)).toBe(true);
    }
  });

  it("leaves out a course's, an ordinary one and a deleted one", async () => {
    for (const id of [
      await add(course),
      await add(undefined),
      await add(personal, true),
    ]) {
      expect(await listed(EARLIER_APPROVALS, id)).toBe(false);
      expect(await listed(GOING_BACK, id)).toBe(false);
    }
  });
});

describe.each([
  { column: "vm_id", term: "stopped_vm", handoff: "remote_vm" },
  { column: "volume_id", term: "after_end", handoff: "remote_volume" },
])("going back, an approval with a $column", ({ column, term, handoff }) => {
  it.each([
    { state: "pending", listed: true },
    { state: "approved", listed: true },
    { state: "preparing", listed: true },
    { state: "active", listed: false },
    { state: "cancelled", listed: false },
    // from an earlier version
    { state: "approved", earlier: true, listed: false },
    // the bay of the VM or volume hasn't confirmed the switch yet, so nothing there
    // shows it
    { state: "active", switched: "pending", listed: true },
    { state: "cancelled", switched: "pending", listed: true },
    { state: "active", switched: "committed", listed: false },
    { state: "rejected", switched: "aborted", listed: false },
  ])(
    "$state, earlier=$earlier, switch $switched: listed=$listed",
    async ({ state, earlier, switched, listed: expected }) => {
      const id = randomUUID();
      ids.push(id);
      await getPool().query(
        `INSERT INTO compute_vm_personal_consents
           (id,payer_account_id,${column},operation_id,terms,review,state,
            spent_usd,committed_usd,approval_url,approval_expires_at,handoff,
            created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'{}',$6,0,0,'',NOW(),$7,NOW(),NOW())`,
        [
          id,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          earlier ? {} : { [term]: "kept" },
          state,
          switched ? { [handoff]: { state: switched } } : null,
        ],
      );
      expect(await listed(GOING_BACK, id)).toBe(expected);
    },
  );
});

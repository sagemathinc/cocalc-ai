/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The query that decides whether a bay can be upgraded, taken from the runbook
// itself: every deletion that an older version queued because a course's funding
// ended must be listed.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";

const RUNBOOK = join(
  __dirname,
  "../../../../../docs/course-sponsored-compute-operations.md",
);

function upgradeQuery(): string {
  const text = readFileSync(RUNBOOK, "utf8");
  const section = text.slice(text.indexOf("**Upgrading.**"));
  const [, sql] = section.match(/```sql\n([\s\S]*?)```/) ?? [];
  if (!sql) throw Error("the runbook has no upgrade query");
  return sql;
}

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

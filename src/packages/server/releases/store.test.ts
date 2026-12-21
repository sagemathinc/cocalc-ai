import { randomUUID } from "node:crypto";
import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { releasePlanSha256 } from "@cocalc/util/release-plan";
import { releaseApprovalBindingSha256 } from "@cocalc/util/release-approval-binding";
import { consumeReleaseApprovalLocal } from "@cocalc/server/release-approvals/store";
import {
  appendReleaseEventLocal,
  approveReleaseLocal,
  createReleaseLocal,
  getReleaseLocal,
  listReleasesLocal,
} from "./store";

let bay = "seed";
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => bay,
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: () => "seed",
}));

const admin = randomUUID();
const runner = randomUUID();
const other = randomUUID();
const EVIDENCE = {
  authenticated_at: "2026-01-01T00:00:00.000Z",
  factor_verified_at: "2026-01-01T00:00:01.000Z",
  fresh_auth_until: "2026-01-01T08:00:00.000Z",
  factor_level: "totp",
  primary_auth_method: "password",
};
const PLAN = {
  hosts: [{ name: "synthetic-host-1" }, { name: "synthetic-host-2" }],
  steps: ["upgrade", "verify"],
};

function input(over: Record<string, unknown> = {}) {
  return {
    account_id: admin,
    title: "synthetic release",
    site: "release.example",
    action: "release.run",
    plan: PLAN,
    commits: { tooling: "1".repeat(40) },
    digests: { runner: "b".repeat(64) },
    ...over,
  };
}

async function approve(number: number, over: Record<string, unknown> = {}) {
  return await approveReleaseLocal({
    account_id: admin,
    number,
    plan_sha256: releasePlanSha256(PLAN),
    consumer_account_id: runner,
    reason: "approve the synthetic plan",
    fresh_auth: EVIDENCE,
    ...over,
  });
}

beforeAll(async () => {
  await initEphemeralDatabase({});
}, 60000);
beforeEach(async () => {
  bay = "seed";
  await getPool().query(
    "TRUNCATE release_records,release_events,release_approvals,release_approval_events",
  );
});
afterAll(async () => {
  await getPool().end();
});

test("create numbers releases, stores the plan and computes its hash and binding", async () => {
  const first = await createReleaseLocal(input());
  const second = await createReleaseLocal(input({ supersedes: 1 }));
  expect([first.number, second.number]).toEqual([1, 2]);
  const plan_sha256 = releasePlanSha256(PLAN);
  expect(first).toMatchObject({
    status: "draft",
    plan_sha256,
    approval_id: null,
    binding_sha256: releaseApprovalBindingSha256({
      site: "release.example",
      action: "release.run",
      plan_sha256,
      commits: { tooling: "1".repeat(40) },
      digests: { runner: "b".repeat(64) },
    }),
  });
  expect(second.supersedes).toBe(1);
  const got = await getReleaseLocal({ number: 1 });
  expect(got.plan).toEqual(PLAN);
  expect(got.events.map((e) => [e.seq, e.kind])).toEqual([[1, "created"]]);
  expect((await listReleasesLocal({})).map((r) => r.number)).toEqual([2, 1]);
});

test("create rejects bad input before writing", async () => {
  for (const over of [
    { title: "" },
    { plan: [] },
    { plan: { a: NaN } },
    { site: "Not A Host" },
    { commits: { tooling: "abc" } },
    { digests: {} },
    { supersedes: 99 },
  ]) {
    await expect(createReleaseLocal(input(over))).rejects.toThrow();
  }
  const { rows } = await getPool().query(
    "SELECT (SELECT count(*) FROM release_records)::int AS r, (SELECT count(*) FROM release_events)::int AS e",
  );
  expect(rows[0]).toEqual({ r: 0, e: 0 });
});

test("approve binds the stored plan, records fresh-auth evidence and is one-time", async () => {
  const { number, binding_sha256 } = await createReleaseLocal(input());
  const { release, approval } = await approve(number);
  expect(release).toMatchObject({
    status: "approved",
    approval_id: approval.approval_id,
  });
  expect(approval).toMatchObject({
    binding_sha256,
    consumer_account_id: runner,
    created_by: admin,
  });
  const { events } = await getReleaseLocal({ number });
  expect(events.map((e) => e.kind)).toEqual(["created", "approved"]);
  expect(events[1].detail).toMatchObject({
    approval_id: approval.approval_id,
    binding_sha256,
    fresh_auth: EVIDENCE,
  });
  const { rows } = await getPool().query(
    "SELECT detail FROM release_approval_events WHERE approval_id=$1 AND event='created'",
    [approval.approval_id],
  );
  expect(rows[0].detail.fresh_auth).toEqual(EVIDENCE);
  // a release is approved once; a changed plan is a new release
  await expect(approve(number)).rejects.toThrow("only a draft can be approved");
});

test("approve refuses a plan hash other than the stored one, writing nothing", async () => {
  const { number } = await createReleaseLocal(input());
  for (const plan_sha256 of [
    releasePlanSha256({ ...PLAN, steps: ["upgrade"] }),
    "",
    undefined,
  ]) {
    await expect(approve(number, { plan_sha256 })).rejects.toMatchObject({
      code: "release_plan_mismatch",
    });
  }
  const { rows } = await getPool().query(
    "SELECT count(*)::int AS n FROM release_approvals",
  );
  expect(rows[0].n).toBe(0);
  expect((await getReleaseLocal({ number })).release.status).toBe("draft");
});

test("approve refuses a stored plan that no longer matches its hash", async () => {
  const { number } = await createReleaseLocal(input());
  // e.g. an out-of-band database write
  await getPool().query("UPDATE release_records SET plan=$2 WHERE number=$1", [
    number,
    { ...PLAN, steps: ["upgrade", "verify", "extra"] },
  ]);
  await expect(approve(number)).rejects.toMatchObject({
    code: "release_plan_integrity",
  });
  const { rows } = await getPool().query(
    "SELECT count(*)::int AS n FROM release_approvals",
  );
  expect(rows[0].n).toBe(0);
});

test("run events: only the consumer, only after consume, in order", async () => {
  const { number } = await createReleaseLocal(input());
  const { approval } = await approve(number);
  // not before the approval is consumed
  await expect(
    appendReleaseEventLocal({
      account_id: runner,
      number,
      kind: "run_started",
    }),
  ).rejects.toThrow("must be consumed");
  const got = await getReleaseLocal({ number });
  await consumeReleaseApprovalLocal({
    account_id: runner,
    approval_id: approval.approval_id,
    binding: {
      site: got.release.site,
      action: got.release.action,
      plan_sha256: got.release.plan_sha256,
      commits: got.release.commits,
      digests: got.release.digests,
    },
  });
  // only the consumer account may record run events; any admin may add notes
  await expect(
    appendReleaseEventLocal({ account_id: other, number, kind: "run_started" }),
  ).rejects.toThrow("consumer account");
  await appendReleaseEventLocal({
    account_id: other,
    number,
    kind: "note",
    detail: { text: "watching" },
  });
  // steps need a running release
  await expect(
    appendReleaseEventLocal({
      account_id: runner,
      number,
      kind: "step_started",
    }),
  ).rejects.toThrow("approved");
  for (const [kind, detail] of [
    ["run_started", null],
    ["step_started", { step: "host-1" }],
    ["step_finished", { step: "host-1", outcome: "ok" }],
    ["run_completed", null],
    ["verified", { result: "trusted" }],
  ] as const) {
    await appendReleaseEventLocal({ account_id: runner, number, kind, detail });
  }
  const done = await getReleaseLocal({ number });
  expect(done.release.status).toBe("completed");
  expect(done.events.map((e) => [e.seq, e.kind])).toEqual([
    [1, "created"],
    [2, "approved"],
    [3, "note"],
    [4, "run_started"],
    [5, "step_started"],
    [6, "step_finished"],
    [7, "run_completed"],
    [8, "verified"],
  ]);
  // nothing runs again after completion
  await expect(
    appendReleaseEventLocal({
      account_id: runner,
      number,
      kind: "run_started",
    }),
  ).rejects.toThrow("completed");
});

test("review verdicts: any admin, any status, never change the status", async () => {
  const { number } = await createReleaseLocal(input());
  for (const [account_id, verdict] of [
    [admin, "HOLD"],
    [other, "CLEAR"],
  ] as const) {
    const event = await appendReleaseEventLocal({
      account_id,
      number,
      kind: "review_verdict",
      detail: {
        verdict,
        reviewer: " synthetic-reviewer ",
        ref: "plan",
        note: "read the plan",
      },
    });
    expect(event).toMatchObject({
      kind: "review_verdict",
      actor_account_id: account_id,
      detail: {
        verdict,
        reviewer: "synthetic-reviewer",
        ref: "plan",
        note: "read the plan",
      },
    });
  }
  expect((await getReleaseLocal({ number })).release.status).toBe("draft");
  await approve(number);
  await appendReleaseEventLocal({
    account_id: other,
    number,
    kind: "review_verdict",
    detail: { verdict: "MUST" },
  });
  expect((await getReleaseLocal({ number })).release.status).toBe("approved");
  for (const detail of [
    undefined,
    {},
    { verdict: "OK" },
    { verdict: "CLEAR", extra: 1 },
    { verdict: "CLEAR", note: 5 },
    { verdict: "CLEAR", reviewer: "x".repeat(101) },
  ]) {
    await expect(
      appendReleaseEventLocal({
        account_id: other,
        number,
        kind: "review_verdict",
        detail,
      }),
    ).rejects.toThrow();
  }
});

test("hub-only and malformed events are refused", async () => {
  const { number } = await createReleaseLocal(input());
  for (const kind of ["created", "approved", "bogus", undefined]) {
    await expect(
      appendReleaseEventLocal({ account_id: admin, number, kind }),
    ).rejects.toThrow("kind must be one of");
  }
  for (const detail of [[1], "x", { big: "x".repeat(17 * 1024) }]) {
    await expect(
      appendReleaseEventLocal({
        account_id: admin,
        number,
        kind: "note",
        detail,
      }),
    ).rejects.toThrow();
  }
  await expect(
    appendReleaseEventLocal({ account_id: admin, number: 99, kind: "note" }),
  ).rejects.toThrow("not found");
});

test("every function refuses to run off the seed", async () => {
  await createReleaseLocal(input());
  bay = "attached";
  await expect(createReleaseLocal(input())).rejects.toThrow(
    "authoritative on the seed",
  );
  await expect(getReleaseLocal({ number: 1 })).rejects.toThrow(
    "authoritative on the seed",
  );
  await expect(listReleasesLocal({})).rejects.toThrow(
    "authoritative on the seed",
  );
  await expect(approve(1)).rejects.toThrow("authoritative on the seed");
  await expect(
    appendReleaseEventLocal({ account_id: admin, number: 1, kind: "note" }),
  ).rejects.toThrow("authoritative on the seed");
});

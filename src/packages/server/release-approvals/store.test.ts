import { randomUUID } from "node:crypto";
import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { releaseApprovalBindingSha256 } from "@cocalc/util/release-approval-binding";
import {
  consumeReleaseApprovalLocal,
  createReleaseApprovalLocal,
  getReleaseApprovalLocal,
  listReleaseApprovalsLocal,
  revokeReleaseApprovalLocal,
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
const A = "a".repeat(64);
const B = "b".repeat(64);
const COMMIT = "1".repeat(40);

function binding(over: Record<string, unknown> = {}) {
  return {
    site: "staging",
    action: "release.run",
    plan_sha256: A,
    commits: { tooling: COMMIT },
    digests: { runner: B },
    ...over,
  };
}

async function create(over: Record<string, unknown> = {}) {
  return await createReleaseApprovalLocal({
    account_id: admin,
    binding: binding(),
    reason: "approve the synthetic plan",
    consumer_account_id: runner,
    ...over,
  });
}

async function events(approval_id: string) {
  return (await getReleaseApprovalLocal({ approval_id })).events.map(
    (e) => [e.event, e.actor_account_id, (e.detail as any)?.rejection] as const,
  );
}

beforeAll(async () => {
  await initEphemeralDatabase({});
}, 60000);
beforeEach(async () => {
  bay = "seed";
  await getPool().query("TRUNCATE release_approvals,release_approval_events");
});
afterAll(async () => {
  await getPool().end();
});

test("create binds the canonical binding and audits the creation", async () => {
  const approval = await create({
    binding: binding({ digests: { runner: B.toUpperCase() } }),
  });
  expect(approval).toMatchObject({
    binding: binding(),
    binding_sha256: releaseApprovalBindingSha256(binding()),
    state: "active",
    created_by: admin,
    consumer_account_id: runner,
    consumed_at: null,
    revoked_at: null,
  });
  const ms = Date.parse(approval.expires) - Date.parse(approval.created);
  expect(Math.abs(ms - 4 * 3600 * 1000)).toBeLessThan(5000);
  expect(await events(approval.approval_id)).toEqual([
    ["created", admin, undefined],
  ]);
});

test("consume succeeds exactly once for the exact binding", async () => {
  const { approval_id } = await create();
  const used = await consumeReleaseApprovalLocal({
    account_id: runner,
    approval_id,
    binding: binding({ commits: { tooling: COMMIT.toUpperCase() } }),
  });
  expect(used).toMatchObject({ state: "consumed", consumed_by: runner });
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id,
      binding: binding(),
    }),
  ).rejects.toMatchObject({ rejection: "consumed" });
  expect(await events(approval_id)).toEqual([
    ["created", admin, undefined],
    ["consumed", runner, undefined],
    ["consume_rejected", runner, "consumed"],
  ]);
});

test("concurrent consumes: exactly one succeeds", async () => {
  const { approval_id } = await create();
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      consumeReleaseApprovalLocal({
        account_id: runner,
        approval_id,
        binding: binding(),
      }),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const { rows } = await getPool().query(
    "SELECT count(*)::int AS n FROM release_approval_events WHERE approval_id=$1 AND event='consumed'",
    [approval_id],
  );
  expect(rows[0].n).toBe(1);
});

test.each([
  ["site", { site: "prod" }],
  ["action", { action: "release.rollback" }],
  ["plan", { plan_sha256: B }],
  ["commit", { commits: { tooling: "2".repeat(40) } }],
  ["extra digest", { digests: { runner: B, cli: A } }],
])(
  "a different %s is refused and the approval stays usable",
  async (_l, over) => {
    const { approval_id } = await create();
    await expect(
      consumeReleaseApprovalLocal({
        account_id: runner,
        approval_id,
        binding: binding(over),
      }),
    ).rejects.toMatchObject({ rejection: "binding_mismatch" });
    expect(
      await consumeReleaseApprovalLocal({
        account_id: runner,
        approval_id,
        binding: binding(),
      }),
    ).toMatchObject({ state: "consumed" });
  },
);

test("only the named consumer may consume", async () => {
  const { approval_id } = await create();
  await expect(
    consumeReleaseApprovalLocal({
      account_id: other,
      approval_id,
      binding: binding(),
    }),
  ).rejects.toMatchObject({ rejection: "consumer_mismatch" });
  expect(
    await consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id,
      binding: binding(),
    }),
  ).toMatchObject({ consumed_by: runner });
});

test("expired and revoked approvals are refused", async () => {
  const expired = await create();
  await getPool().query(
    "UPDATE release_approvals SET expires=NOW() - interval '1 second' WHERE approval_id=$1",
    [expired.approval_id],
  );
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id: expired.approval_id,
      binding: binding(),
    }),
  ).rejects.toMatchObject({ rejection: "expired" });

  const revoked = await create();
  expect(
    await revokeReleaseApprovalLocal({
      account_id: admin,
      approval_id: revoked.approval_id,
      reason: "plan changed",
    }),
  ).toMatchObject({
    state: "revoked",
    revoked_by: admin,
    revoke_reason: "plan changed",
  });
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id: revoked.approval_id,
      binding: binding(),
    }),
  ).rejects.toMatchObject({ rejection: "revoked" });
  // nothing to revoke twice, and a consumed approval cannot be revoked
  await expect(
    revokeReleaseApprovalLocal({
      account_id: admin,
      approval_id: revoked.approval_id,
      reason: "again",
    }),
  ).rejects.toThrow("already revoked");
  const used = await create();
  await consumeReleaseApprovalLocal({
    account_id: runner,
    approval_id: used.approval_id,
    binding: binding(),
  });
  await expect(
    revokeReleaseApprovalLocal({
      account_id: admin,
      approval_id: used.approval_id,
      reason: "late",
    }),
  ).rejects.toThrow("already consumed");
});

test("an unknown approval is refused without an audit row", async () => {
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id: randomUUID(),
      binding: binding(),
    }),
  ).rejects.toMatchObject({ rejection: "not_found" });
  const { rows } = await getPool().query(
    "SELECT count(*)::int AS n FROM release_approval_events",
  );
  expect(rows[0].n).toBe(0);
});

test("invalid input is rejected before anything is written", async () => {
  for (const over of [
    { reason: "" },
    { reason: "x".repeat(2001) },
    { expires_in_seconds: 59 },
    { expires_in_seconds: 24 * 3600 + 1 },
    { expires_in_seconds: 1.5 },
    { consumer_account_id: "not-a-uuid" },
    { consumer_account_id: undefined },
    { consumer_account_id: null },
    { binding: binding({ plan_sha256: "abc" }) },
    { binding: binding({ token: "x" }) },
  ]) {
    await expect(create(over)).rejects.toThrow();
  }
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id: "nope",
      binding: binding(),
    }),
  ).rejects.toThrow("approval_id must be a UUID");
  const { rows } = await getPool().query(
    "SELECT (SELECT count(*) FROM release_approvals)::int AS a, (SELECT count(*) FROM release_approval_events)::int AS e",
  );
  expect(rows[0]).toEqual({ a: 0, e: 0 });
});

test("list filters by state, newest first", async () => {
  const first = await create();
  const second = await create();
  await consumeReleaseApprovalLocal({
    account_id: runner,
    approval_id: first.approval_id,
    binding: binding(),
  });
  expect(
    (await listReleaseApprovalsLocal({ state: "active" })).map(
      (a) => a.approval_id,
    ),
  ).toEqual([second.approval_id]);
  expect(
    (await listReleaseApprovalsLocal({ state: "consumed" })).map(
      (a) => a.approval_id,
    ),
  ).toEqual([first.approval_id]);
  expect(await listReleaseApprovalsLocal({ limit: 1 })).toHaveLength(1);
  await expect(listReleaseApprovalsLocal({ state: "bogus" })).rejects.toThrow();
  await expect(listReleaseApprovalsLocal({ limit: 0 })).rejects.toThrow();
});

test("every function refuses to run off the seed", async () => {
  const { approval_id } = await create();
  bay = "attached";
  await expect(create()).rejects.toThrow("authoritative on the seed");
  await expect(
    consumeReleaseApprovalLocal({
      account_id: runner,
      approval_id,
      binding: binding(),
    }),
  ).rejects.toThrow("authoritative on the seed");
  await expect(
    revokeReleaseApprovalLocal({ account_id: admin, approval_id, reason: "x" }),
  ).rejects.toThrow("authoritative on the seed");
  await expect(getReleaseApprovalLocal({ approval_id })).rejects.toThrow(
    "authoritative on the seed",
  );
  await expect(listReleaseApprovalsLocal({})).rejects.toThrow(
    "authoritative on the seed",
  );
});

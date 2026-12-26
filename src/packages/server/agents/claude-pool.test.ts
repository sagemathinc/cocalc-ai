import { pickClaudePool, setClaudePoolStoreForTests } from "./claude-pool";

const account_id = "11111111-1111-4111-8111-111111111111";
const project_id = "22222222-2222-4222-8222-222222222222";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const now = Date.parse("2026-10-02T12:00:00Z");
const HOUR = 3600_000;
const sec = (ms: number) => Math.round(ms / 1000);

function usage(five: number, week: number, weekResetsIn: number) {
  return {
    observed_at: new Date(now).toISOString(),
    windows: {
      five_hour: { utilization: five, resets_at: sec(now + 2 * HOUR) },
      seven_day: { utilization: week, resets_at: sec(now + weekResetsIn) },
    },
  };
}

function setup(rows: { id: string; metadata: Record<string, any> }[]) {
  const writes: { id: string; key: string; value: any }[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  setClaudePoolStoreForTests({
    locked: (owner, fn) => {
      expect(owner).toBe(account_id);
      const run = chain.then(async () => {
        const { result, updates } = await fn(
          rows.map((row) => ({ ...row, metadata: { ...row.metadata } })),
        );
        for (const { id, key, value } of updates) {
          writes.push({ id, key, value });
          const row = rows.find((r) => r.id === id)!;
          row.metadata = { ...row.metadata, [key]: value };
        }
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  });
  return writes;
}

const without = (writes: { key: string }[], ...keys: string[]) =>
  writes.filter((w) => !keys.includes(w.key));

const target = (thread_id: string) => ({ project_id, thread_id });

afterEach(() => setClaudePoolStoreForTests());

describe("pickClaudePool", () => {
  it("records each member's weekly reading for the forecast, once per report", async () => {
    const writes = setup([
      { id: A, metadata: { claude_usage: usage(0, 0.2, 100 * HOUR) } },
      { id: B, metadata: { claude_pool_excluded: true } },
    ]);
    await pickClaudePool({ account_id, target: target("t1") }, () => now);
    const history = writes.filter((w) => w.key === "claude_usage_history");
    expect(history).toEqual([
      {
        id: A,
        key: "claude_usage_history",
        value: [{ at: now, week: 0.2, resets_at: sec(now + 100 * HOUR) }],
      },
    ]);
    // The same report again: nothing more to record.
    await pickClaudePool({ account_id, target: target("t2") }, () => now);
    expect(writes.filter((w) => w.key === "claude_usage_history")).toHaveLength(
      1,
    );
  });

  it("picks the subscription whose week expires soonest, with labels", async () => {
    setup([
      {
        id: A,
        metadata: { label: "max-a", claude_usage: usage(0, 0.2, 100 * HOUR) },
      },
      {
        id: B,
        metadata: { label: "max-b", claude_usage: usage(0, 0.2, 10 * HOUR) },
      },
    ]);
    expect(
      await pickClaudePool(
        { account_id, target: target("t1"), current_credential_id: A },
        () => now,
      ),
    ).toEqual({ credential_id: B, label: "max-b", current_label: "max-a" });
  });

  it("leaves out excluded subscriptions, and reports an empty pool", async () => {
    setup([
      { id: A, metadata: { claude_pool_excluded: true } },
      { id: B, metadata: { claude_usage: usage(0.5, 0.5, 100 * HOUR) } },
    ]);
    expect(
      await pickClaudePool({ account_id, target: target("t1") }, () => now),
    ).toEqual({ credential_id: B });
    setup([{ id: A, metadata: { claude_pool_excluded: true } }]);
    expect(
      await pickClaudePool({ account_id, target: target("t1") }, () => now),
    ).toEqual({ empty: true });
  });

  it("marks a subscription that hit its limit and moves off it", async () => {
    const writes = setup([
      { id: A, metadata: { claude_usage: usage(0.3, 0.1, 10 * HOUR) } },
      { id: B, metadata: { claude_usage: usage(0.3, 0.1, 100 * HOUR) } },
    ]);
    const result = await pickClaudePool(
      {
        account_id,
        target: target("t1"),
        current_credential_id: A,
        limited: { credential_id: A, resets_at: sec(now + 2 * HOUR) },
      },
      () => now,
    );
    expect(result.credential_id).toBe(B);
    expect(
      without(writes, "claude_pool_reservations", "claude_usage_history"),
    ).toEqual([
      {
        id: A,
        key: "claude_pool_limited",
        value: { until: new Date(now + 2 * HOUR).toISOString() },
      },
    ]);
  });

  it("holds until the earliest reset when nothing can take a turn", async () => {
    setup([
      { id: A, metadata: { claude_usage: usage(1, 0.1, 10 * HOUR) } },
      {
        id: B,
        metadata: {
          claude_pool_limited: {
            until: new Date(now + 3 * HOUR).toISOString(),
          },
        },
      },
    ]);
    expect(
      await pickClaudePool({ account_id, target: target("t1") }, () => now),
    ).toEqual({
      hold_until: new Date(now + 2 * HOUR).toISOString(),
      next_credential_id: A,
    });
  });

  it("spreads simultaneous turns using reservations", async () => {
    setup([
      { id: A, metadata: { claude_usage: usage(0.82, 0.1, 10 * HOUR) } },
      { id: B, metadata: { claude_usage: usage(0.2, 0.1, 100 * HOUR) } },
    ]);
    const picks = await Promise.all(
      ["t1", "t2", "t3", "t4", "t5", "t6", "t7"].map((thread) =>
        pickClaudePool({ account_id, target: target(thread) }, () => now),
      ),
    );
    // A takes turns until a heavy one no longer fits beside the reserved ones.
    const onA = picks.filter((p) => p.credential_id === A).length;
    expect(onA).toBeGreaterThan(0);
    expect(onA).toBeLessThan(picks.length);
    // A later turn of the same conversation replaces its reservation.
    const again = await pickClaudePool(
      {
        account_id,
        target: target("t1"),
        current_credential_id: picks[0].credential_id,
      },
      () => now,
    );
    expect(again.credential_id).toBe(picks[0].credential_id);
  });

  it("stores valid turn costs for the account's own subscriptions only", async () => {
    const writes = setup([{ id: A, metadata: {} }]);
    await pickClaudePool(
      {
        account_id,
        target: target("t1"),
        turn_costs: [
          { credential_id: A, cost: 0.04 },
          { credential_id: A, cost: 7 },
          { credential_id: B, cost: 0.1 },
        ],
      },
      () => now,
    );
    expect(
      without(writes, "claude_pool_reservations", "claude_usage_history"),
    ).toEqual([
      { id: A, key: "claude_turn_costs", value: { samples: [0.04] } },
    ]);
  });

  it("rejects an invalid account or conversation", async () => {
    setup([]);
    await expect(
      pickClaudePool({ account_id: "x", target: target("t1") }, () => now),
    ).rejects.toThrow();
    await expect(
      pickClaudePool(
        { account_id, target: { project_id: "x", thread_id: "t" } },
        () => now,
      ),
    ).rejects.toThrow();
  });
});

describe("reservations on the credentials", () => {
  it("are stored opaquely, replaced by the conversation's next turn, and expire", async () => {
    const rows = [
      { id: A, metadata: { claude_usage: usage(0.1, 0.1, 10 * HOUR) } },
    ];
    setup(rows);
    await pickClaudePool({ account_id, target: target("t1") }, () => now);
    const stored = (rows[0].metadata as any).claude_pool_reservations;
    const keys = Object.keys(stored);
    expect(keys).toHaveLength(1);
    // No project or thread id in the owner's credential metadata.
    expect(keys[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.stringify(stored)).not.toMatch(/t1|2222/);
    await pickClaudePool({ account_id, target: target("t1") }, () => now);
    expect(
      Object.keys((rows[0].metadata as any).claude_pool_reservations),
    ).toEqual(keys);
    await pickClaudePool({ account_id, target: target("t2") }, () => now);
    expect(
      Object.keys((rows[0].metadata as any).claude_pool_reservations),
    ).toHaveLength(2);
    // Later, another account's turn is not needed to drop expired ones:
    // the next pick for this account prunes them.
    await pickClaudePool(
      { account_id, target: target("t3") },
      () => now + 11 * 60_000,
    );
    expect(
      Object.keys((rows[0].metadata as any).claude_pool_reservations),
    ).toHaveLength(1);
  });
});

describe("a refused sign-in", () => {
  const signedIn = new Date(now - 10 * HOUR).toISOString();
  const rows = () => [
    {
      id: A,
      metadata: {
        label: "max-a",
        verified_at: signedIn,
        claude_usage: usage(0, 0.1, 10 * HOUR),
      },
    },
    {
      id: B,
      metadata: {
        label: "max-b",
        verified_at: signedIn,
        claude_usage: usage(0, 0.9, 100 * HOUR),
      },
    },
  ];
  const pick = (extra: object = {}, at = now + 60_000) =>
    pickClaudePool(
      {
        account_id,
        target: target("t1"),
        current_credential_id: A,
        ...extra,
      },
      () => at,
    );
  const refused = (credential_id: string) => ({
    refused: { credential_id, started_ms_ago: 60_000 },
  });

  it("is left out, for every later turn, until it is reconnected", async () => {
    const all = rows();
    const writes = setup(all);
    expect(await pick(refused(A))).toEqual({
      credential_id: B,
      label: "max-b",
      current_label: "max-a",
      reconnect: [A],
    });
    expect(writes.filter((w) => w.key === "claude_pool_refused")).toEqual([
      {
        id: A,
        key: "claude_pool_refused",
        value: {
          at: new Date(now + 60_000).toISOString(),
          since: new Date(now + 60_000).toISOString(),
          sign_in: signedIn,
          tries: 1,
        },
      },
    ]);
    // The conversation's own subscription, and much the better one: still not.
    expect((await pick()).credential_id).toBe(B);
    // Reconnecting merges a new verified_at into its metadata, nothing else.
    (all[0].metadata as any).verified_at = new Date(now + HOUR).toISOString();
    const next = await pick({}, now + 2 * HOUR);
    expect(next.credential_id).toBe(A);
    expect(next.reconnect).toBeUndefined();
  });

  it("does not win every pick because it never uses its room", async () => {
    // Nothing runs on it, so its week stays unused and its score the highest.
    const all = rows();
    setup(all);
    const pickFor = (thread: string, extra: object = {}) =>
      pickClaudePool(
        { account_id, target: target(thread), ...extra },
        () => now + 60_000,
      );
    // Before the refusal: every conversation goes to it, or stays on it.
    expect((await pickFor("new-1")).credential_id).toBe(A);
    expect(
      (await pickFor("sticky", { current_credential_id: A })).credential_id,
    ).toBe(A);
    await pickFor("failed", { current_credential_id: A, ...refused(A) });
    // After it: neither a new conversation nor one that was on it.
    for (let i = 0; i < 3; i++)
      expect((await pickFor(`new-${i + 2}`)).credential_id).toBe(B);
    expect(
      (await pickFor("sticky", { current_credential_id: A })).credential_id,
    ).toBe(B);
  });

  it("names every one to reconnect when none is left", async () => {
    setup(rows());
    await pick(refused(A));
    const result = await pick(refused(B));
    expect(result).toMatchObject({
      empty: true,
      reconnect: [A, B],
      retry_at: new Date(now + 11 * 60_000).toISOString(),
    });
    expect(result.credential_id ?? result.hold_until).toBeUndefined();
  });

  it("is not held against a sign-in made after the turn started", async () => {
    const all = rows();
    all[0].metadata.verified_at = new Date(now + 30_000).toISOString();
    const writes = setup(all);
    expect(await pick(refused(A))).toMatchObject({
      credential_id: A,
      renewed: true,
    });
    expect(writes.some((w) => w.key === "claude_pool_refused")).toBe(false);
  });

  it("comes back without a reconnect after a passing fault", async () => {
    const all = rows();
    setup(all);
    const at = (minutes: number) => now + minutes * 60_000;
    const pickAt = (minutes: number, thread: string, extra: object = {}) =>
      pickClaudePool({ account_id, target: target(thread), ...extra }, () =>
        at(minutes),
      );
    // Everything is refused, in several conversations at once.
    for (const id of [A, B])
      for (const thread of ["t1", "t2", "t3"])
        await pickAt(0, thread, { refused: { credential_id: id } });
    // Together one refusal each: the next try is not put off further.
    expect((all[0].metadata as any).claude_pool_refused.tries).toBe(1);
    expect(await pickAt(9, "t1")).toMatchObject({ empty: true });
    // One conversation tries A, at admission and at dispatch; another one B.
    expect((await pickAt(11, "t1")).credential_id).toBe(A);
    expect((await pickAt(11, "t1")).credential_id).toBe(A);
    expect((await pickAt(11, "t2")).credential_id).toBe(B);
    expect(await pickAt(11, "t3")).toMatchObject({ empty: true });
    // B is still refused: tried later than before. A works, and is back.
    await pickAt(12, "t2", { refused: { credential_id: B } });
    expect((all[1].metadata as any).claude_pool_refused).toEqual({
      at: new Date(at(12)).toISOString(),
      since: new Date(at(0)).toISOString(),
      sign_in: signedIn,
      tries: 2,
    });
    all[0].metadata.claude_usage = {
      ...usage(0, 0.1, 10 * HOUR),
      observed_at: new Date(at(12)).toISOString(),
    };
    const next = await pickAt(13, "t3");
    expect(next).toMatchObject({ credential_id: A, reconnect: [B] });
  });

  it("can be reported without picking another one", async () => {
    const writes = setup(rows());
    expect(await pick({ ...refused(A), report_only: true })).toEqual({});
    // No reservation, no history: only the mark.
    expect(writes.map(({ id, key }) => [id, key])).toEqual([
      [A, "claude_pool_refused"],
    ]);
    expect((await pick()).credential_id).toBe(B);
  });

  it("ignores a credential that is not this account's", async () => {
    const writes = setup(rows());
    await pick(refused("cccccccc-cccc-4ccc-8ccc-cccccccccccc"));
    expect(writes.some((w) => w.key === "claude_pool_refused")).toBe(false);
  });
});

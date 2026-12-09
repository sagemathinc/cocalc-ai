/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import type { FetchLike } from "./artifact";
import { OpFailedError } from "./errors";
import {
  EXIT,
  exitWithRecordProblems,
  manifestFor,
  runForward,
  runRollback,
  type RunApi,
} from "./run";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = {
  target: "target bootstrap",
  old: "old bootstrap",
  other: "other bootstrap",
};
const TARGET = sha(BODY.target);
const OLD = sha(BODY.old);
const OTHER = sha(BODY.other);
const SCHEMA = {
  [TARGET]: "schema-new",
  [OLD]: "schema-old",
  [OTHER]: "schema-other",
} as Record<string, string>;
const PH = "ph-version-1";
const RUN = ["ph-build-1"];
const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";

interface FakeHost {
  id: string;
  name: string;
  selector: string | null;
  installed: string;
  pids: number[];
  ops: Array<{ status: string }>;
  // per-read lifecycle overrides, consumed in order; "real" = derived state
  lifecycleQueue: any[];
  phVersion: string;
}

function realLifecycle(h: FakeHost, summary = "in_sync") {
  return {
    summary_status: summary,
    drift_count: 0,
    items: [
      {
        key: "bootstrap",
        label: "bootstrap",
        installed: h.installed.slice(0, 12),
        status: "match",
      },
      {
        key: "helper_schema",
        label: "helper schema",
        installed: SCHEMA[h.installed],
        status: "match",
      },
    ],
  };
}

type Hooks = {
  set?: (h: FakeHost, sha: string, n: number) => void;
  reconcile?: (
    h: FakeHost,
    n: number,
  ) => { status: string; timedOut?: boolean } | Error | void;
  deployStatus?: (h: FakeHost, n: number) => void;
  listError?: Error;
  missingArtifacts?: string[];
};

function harness(
  hostDefs: Array<Partial<FakeHost> & { id: string }>,
  hooks: Hooks = {},
) {
  const calls: string[] = [];
  let clock = 0;
  const hosts = new Map<string, FakeHost>();
  for (const def of hostDefs) {
    hosts.set(def.id, {
      name: `host-${def.id.slice(-2)}`,
      selector: OLD,
      installed: OLD,
      pids: [100],
      ops: [],
      lifecycleQueue: [],
      phVersion: PH,
      ...def,
    });
  }
  const counts: Record<string, number> = {};
  const count = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
  const bodies = new Map(
    [TARGET, OLD, OTHER].map((s) => [
      s,
      s === TARGET ? BODY.target : s === OLD ? BODY.old : BODY.other,
    ]),
  );
  const fetchArtifact: FetchLike = async (url) => {
    const s = url.split("/").at(-2)!;
    calls.push(`fetch:${s.slice(0, 6)}`);
    const body = hooks.missingArtifacts?.includes(s)
      ? undefined
      : bodies.get(s);
    const data = Buffer.from(body ?? "");
    return {
      status: body === undefined ? 404 : 200,
      headers: { get: () => null },
      arrayBuffer: async () =>
        data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength,
        ) as ArrayBuffer,
    };
  };
  const api: RunApi = {
    listHostsAdmin: async () => {
      calls.push("list");
      if (hooks.listError) throw hooks.listError;
      return [...hosts.values()].map((h) => {
        const row: any = { id: h.id, name: h.name };
        Object.defineProperty(row, "bootstrap_lifecycle", {
          enumerable: true,
          get: () => {
            if (h.lifecycleQueue.length === 0) return realLifecycle(h);
            const next = h.lifecycleQueue.shift();
            return next === "real" ? realLifecycle(h) : next;
          },
        });
        return row;
      });
    },
    deployStatus: async (id) => {
      const h = hosts.get(id)!;
      calls.push(`ds:${id.slice(-2)}`);
      hooks.deployStatus?.(h, count(`ds:${id}`));
      return {
        host_id: id,
        configured: h.selector
          ? [
              {
                scope_type: "host",
                scope_id: id,
                target_type: "artifact",
                target: "bootstrap-environment",
                desired_version: h.selector,
              },
            ]
          : [],
        effective: [
          {
            target_type: "component",
            target: "project-host",
            desired_version: h.phVersion,
          },
          {
            target_type: "artifact",
            target: "project-host",
            desired_version: h.phVersion,
          },
        ],
        observed_artifacts: [
          {
            artifact: "project-host",
            current_version: h.phVersion,
            installed_versions: [],
          },
        ],
        observed_components: [
          {
            component: "project-host",
            running_versions: RUN,
            version_state: "aligned",
            running_pids: [...h.pids],
          },
        ],
      } as any;
    },
    hostOps: async (id) => {
      calls.push(`ops:${id.slice(-2)}`);
      return hosts.get(id)!.ops;
    },
    setBootstrapEnvironment: async (id, value) => {
      const h = hosts.get(id)!;
      calls.push(`SET:${id.slice(-2)}:${value.slice(0, 6)}`);
      hooks.set?.(h, value, count(`set:${id}`));
      h.selector = value;
      return [{ desired_version: value }];
    },
    reconcileHelpers: async (id) => {
      calls.push(`REC:${id.slice(-2)}`);
      return { op_id: `op-${id.slice(-2)}-${count(`rec:${id}`)}` };
    },
    waitOp: async (id) => {
      const h = hosts.get(id)!;
      const result = hooks.reconcile?.(h, counts[`rec:${id}`]);
      if (result instanceof Error) throw result;
      if (result) return { status: result.status, timedOut: !!result.timedOut };
      if (h.selector) h.installed = h.selector;
      return { status: "succeeded", timedOut: false };
    },
    fetchArtifact,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  const writes = () =>
    calls.filter((c) => c.startsWith("SET") || c.startsWith("REC"));
  return { api, calls, hosts, writes };
}

const base = {
  production: true,
  apply: true,
  requireProjectHost: { version: PH, running: RUN },
  rereadIntervalMs: 15_000,
  rereadTimeoutMs: 120_000,
  reason: "test",
  desiredVersion: TARGET,
  expectHelperSchema: "schema-new",
  expectSkips: [] as Array<{ host: string; reason: string }>,
};

describe("forward run: refusals before any write", () => {
  it("refuses an unknown host instead of using a stub", async () => {
    const h = harness([{ id: A }]);
    const out = await runForward(h.api, { ...base, hosts: [B] });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.deepEqual(h.writes(), []);
  });

  it("refuses when the admin host list cannot be read", async () => {
    const h = harness([{ id: A }], { listError: new Error("not authorized") });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.deepEqual(h.writes(), []);
  });

  it("refuses --apply on production without the project-host gate inputs", async () => {
    const h = harness([{ id: A }]);
    const out = await runForward(h.api, {
      ...base,
      hosts: [A],
      requireProjectHost: undefined,
    });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.deepEqual(h.calls, []);
  });

  it("refuses duplicate hosts, a short sha and bad expectations", async () => {
    const h = harness([{ id: A }]);
    assert.equal(
      (await runForward(h.api, { ...base, hosts: [A, "host-a1"] })).exit_code,
      EXIT.REFUSED,
    );
    assert.equal(
      (
        await runForward(h.api, {
          ...base,
          hosts: [A],
          desiredVersion: TARGET.slice(0, 12),
        })
      ).exit_code,
      EXIT.REFUSED,
    );
    assert.equal(
      (
        await runForward(h.api, {
          ...base,
          hosts: [A],
          expectSkips: [{ host: A, reason: "lifecycle-missing" }],
        })
      ).exit_code,
      EXIT.REFUSED,
    );
    assert.equal(
      (
        await runForward(h.api, {
          ...base,
          hosts: [A],
          expectSkips: [
            { host: A, reason: "active-op" },
            { host: A, reason: "active-op" },
          ],
        })
      ).exit_code,
      EXIT.REFUSED,
    );
    assert.deepEqual(h.writes(), []);
  });

  it("G0 refuses the run when the target artifact is missing", async () => {
    const h = harness([{ id: A }], { missingArtifacts: [TARGET] });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.deepEqual(h.writes(), []);
  });

  it("G0 covers every rollback sha: one missing rollback artifact among several hosts writes nothing", async () => {
    const h = harness(
      [{ id: A }, { id: B, selector: OTHER, installed: OTHER }],
      { missingArtifacts: [OTHER] },
    );
    const out = await runForward(h.api, { ...base, hosts: [A, B] });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.match(out.stop ?? "", /G0/);
    assert.deepEqual(h.writes(), []);
  });
});

describe("forward run: gates", () => {
  it("stops with no write on the null-lifecycle shape (G3)", async () => {
    const h = harness([{ id: A, lifecycleQueue: [null] }]);
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].skip_reason, "lifecycle-unobservable");
    assert.deepEqual(h.writes(), []);
  });

  it("continues past a reason-bound expected skip", async () => {
    const h = harness([{ id: A, lifecycleQueue: [null] }, { id: B }]);
    const out = await runForward(h.api, {
      ...base,
      hosts: [A, B],
      expectSkips: [{ host: A, reason: "lifecycle-unobservable" }],
    });
    assert.equal(out.exit_code, EXIT.OK);
    assert.equal(out.hosts[0].outcome, "expected-skip");
    assert.equal(out.hosts[1].outcome, "pass");
    assert.ok(h.writes().every((c) => c.includes(":b2")));
  });

  it("stops when an expected host skips for a different reason", async () => {
    const h = harness([{ id: A, selector: null }, { id: B }]);
    const out = await runForward(h.api, {
      ...base,
      hosts: [A, B],
      expectSkips: [{ host: A, reason: "lifecycle-unobservable" }],
    });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].skip_reason, "no-rollback-row");
    assert.deepEqual(h.writes(), []);
  });

  it("stops before any write when an expectation is not used", async () => {
    const h = harness([{ id: A }]);
    const out = await runForward(h.api, {
      ...base,
      hosts: [A],
      expectSkips: [{ host: A, reason: "active-op" }],
    });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.deepEqual(out.unused_expectations, [A]);
    assert.deepEqual(h.writes(), []);
  });

  it("refuses NONE off production too (no resume-default path)", async () => {
    const h = harness([{ id: A, selector: null }]);
    const out = await runForward(h.api, {
      ...base,
      production: false,
      requireProjectHost: undefined,
      hosts: [A],
    });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].skip_reason, "no-rollback-row");
  });

  it("skips an old project-host (G1) and an active op (G4)", async () => {
    const h1 = harness([{ id: A, phVersion: "older" }]);
    assert.equal(
      (await runForward(h1.api, { ...base, hosts: [A] })).hosts[0].skip_reason,
      "project-host-gate",
    );
    const h2 = harness([{ id: A, ops: [{ status: "running" }] }]);
    assert.equal(
      (await runForward(h2.api, { ...base, hosts: [A] })).hosts[0].skip_reason,
      "active-op",
    );
    assert.deepEqual([...h1.writes(), ...h2.writes()], []);
  });

  it("G3b: a pre-state that stays reconciling, or does not match the rollback sha, is pre-state-unstable", async () => {
    const reconciling = (h: FakeHost) =>
      Array.from({ length: 30 }, () => realLifecycle(h, "reconciling"));
    const h = harness([{ id: A }]);
    h.hosts.get(A)!.lifecycleQueue = ["real", ...reconciling(h.hosts.get(A)!)];
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.hosts[0].skip_reason, "pre-state-unstable");
    const h2 = harness([{ id: A, installed: OTHER }]);
    const out2 = await runForward(h2.api, { ...base, hosts: [A] });
    assert.equal(out2.hosts[0].skip_reason, "pre-state-unstable");
    assert.deepEqual([...h.writes(), ...h2.writes()], []);
  });

  it("a dry run makes zero writes", async () => {
    const h = harness([{ id: A }, { id: B }]);
    const out = await runForward(h.api, {
      ...base,
      apply: false,
      hosts: [A, B],
    });
    assert.equal(out.exit_code, EXIT.OK);
    assert.deepEqual(
      out.hosts.map((x) => x.outcome),
      ["would-pass", "would-pass"],
    );
    assert.deepEqual(h.writes(), []);
  });
});

describe("forward run: writes, checks and rollback", () => {
  it("passes: set, helpers reconcile, in_sync after re-reads, pids unchanged", async () => {
    const h = harness([{ id: A }]);
    // after the change: two reconciling reads, then the real state
    h.hosts.get(A)!.lifecycleQueue = [];
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.OK, out.stop);
    assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`, "REC:a1"]);
    assert.equal(h.hosts.get(A)!.selector, TARGET);
  });

  it("an in_sync read on the OLD values fails and rolls back: exit 4", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 1) return { status: "succeeded" }; // forward reconcile leaves the old install
        host.installed = host.selector!;
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.FAIL_ROLLBACK_OK, out.stop);
    assert.deepEqual(h.writes(), [
      `SET:a1:${TARGET.slice(0, 6)}`,
      "REC:a1",
      `SET:a1:${OLD.slice(0, 6)}`,
      "REC:a1",
    ]);
    assert.equal(h.hosts.get(A)!.selector, OLD);
  });

  it("a W1 failure gets exactly one deploy status read and nothing else: exit 5", async () => {
    const h = harness([{ id: A }], {
      set: () => {
        throw new Error("network");
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    const after = h.calls.slice(
      h.calls.indexOf(`SET:a1:${TARGET.slice(0, 6)}`) + 1,
    );
    assert.deepEqual(after, ["ds:a1"]);
  });

  it("an unclassified or auth W2 failure stops with no rollback", async () => {
    for (const error of [
      new Error("timeout"),
      Object.assign(new Error("x"), { code: "fresh_auth_required" }),
    ]) {
      const h = harness([{ id: A }], { reconcile: () => error });
      const out = await runForward(h.api, { ...base, hosts: [A] });
      assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
      assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`, "REC:a1"]);
    }
  });

  it("a classified op failure (status failed) runs P first, then rolls back", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 1) return new OpFailedError("op-a1-1", "failed");
        host.installed = host.selector!;
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.FAIL_ROLLBACK_OK, out.stop);
    assert.deepEqual(h.writes(), [
      `SET:a1:${TARGET.slice(0, 6)}`,
      "REC:a1",
      `SET:a1:${OLD.slice(0, 6)}`,
      "REC:a1",
    ]);
  });

  it("a C read error stops with no rollback", async () => {
    const h = harness([{ id: A }]);
    let reads = 0;
    const list = h.api.listHostsAdmin;
    h.api.listHostsAdmin = async () => {
      if (h.writes().length === 2 && reads++ === 0)
        throw new Error("hub unavailable");
      return list();
    };
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`, "REC:a1"]);
  });

  it("a pid change after the change preempts the rollback: exit 5, no R1", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host) => {
        host.pids = [200];
        return { status: "succeeded" };
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`, "REC:a1"]);
    assert.match(out.stop ?? "", /pids changed/);
  });

  it("a pid change on an otherwise passing host stops the run", async () => {
    const h = harness([{ id: A }, { id: B }], {
      reconcile: (host) => {
        host.installed = host.selector!;
        host.pids = [300];
        return { status: "succeeded" };
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A, B] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.ok(
      h.writes().every((c) => c.includes(":a1")),
      "the next host was not started",
    );
  });

  it("a failure of the P read itself stops with no rollback", async () => {
    const h = harness([{ id: A }], {
      reconcile: () => ({ status: "succeeded" }),
      deployStatus: (_host, n) => {
        // reads 1 (Phase A) and 2 (Phase B) succeed; P is read 3
        if (n === 3) throw new Error("hub unavailable");
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`, "REC:a1"]);
  });

  it("an R1 failure stops with no R2", async () => {
    const h = harness([{ id: A }], {
      reconcile: () => ({ status: "succeeded" }),
      set: (_h, _sha, n) => {
        if (n === 2) throw new Error("network");
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.deepEqual(h.writes(), [
      `SET:a1:${TARGET.slice(0, 6)}`,
      "REC:a1",
      `SET:a1:${OLD.slice(0, 6)}`,
    ]);
  });

  it("an R2 failure is ROLLBACK FAILED", async () => {
    const h = harness([{ id: A }], {
      reconcile: (_host, n) =>
        n === 1 ? { status: "succeeded" } : new Error("timeout"),
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.equal(out.hosts[0].outcome, "rollback-failed");
  });

  it("an R3 that never returns to the pre-state is ROLLBACK FAILED", async () => {
    // the restore leaves a different bootstrap installed: R3 sees in_sync on
    // values that are not the pre-state
    const h2 = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 2) host.installed = OTHER;
        return { status: "succeeded" };
      },
    });
    const out2 = await runForward(h2.api, { ...base, hosts: [A] });
    assert.equal(out2.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.equal(out2.hosts[0].outcome, "rollback-failed");
  });

  it("an unobservable lifecycle after the restore is ROLLBACK APPLIED, NOT OBSERVABLE: exit 7, never 5", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 2)
          host.lifecycleQueue = Array.from({ length: 30 }, () => null);
        return { status: "succeeded" };
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.ROLLBACK_APPLIED_NOT_OBSERVABLE, out.stop);
    assert.equal(out.hosts[0].outcome, "rollback-applied-not-observable");
    assert.deepEqual(h.writes(), [
      `SET:a1:${TARGET.slice(0, 6)}`,
      "REC:a1",
      `SET:a1:${OLD.slice(0, 6)}`,
      "REC:a1",
    ]);
  });

  it("a lifecycle that was readable during R3 and then vanished is ROLLBACK FAILED, not 7", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 2) {
          host.lifecycleQueue = [
            { ...realLifecycle(host, "reconciling") },
            ...Array.from({ length: 30 }, () => null),
          ];
        }
        return { status: "succeeded" };
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.equal(out.hosts[0].outcome, "rollback-failed");
  });

  it("a pid change at the final P after a restore is exit 5", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 2) {
          host.installed = host.selector!;
          host.pids = [400];
        }
        return { status: "succeeded" };
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
  });

  it("a Phase B rollback sha that differs from Phase A stops with zero writes", async () => {
    const h = harness([{ id: A }], {
      deployStatus: (host, n) => {
        if (n === 2) host.selector = OTHER;
      },
    });
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.deepEqual(h.writes(), []);
  });

  it("calls only the allowed API methods (never deploy rollback, software deploy or resume-default)", async () => {
    const h = harness([{ id: A }], {
      reconcile: (host, n) => {
        if (n === 2) host.installed = host.selector!;
        return { status: "succeeded" };
      },
    });
    await runForward(h.api, { ...base, hosts: [A] });
    const kinds = new Set(h.calls.map((c) => c.split(":")[0]));
    assert.deepEqual([...kinds].sort(), [
      "REC",
      "SET",
      "ds",
      "fetch",
      "list",
      "ops",
    ]);
  });
});

describe("forward run: helper read", () => {
  it("refuses before any write when the helper read's pins fail (or no preflight exists)", async () => {
    const h = harness([{ id: A }]);
    h.api.verifyHelper = async () => ({
      verdict: { result: "verified", expected: "x", rule: "row" },
    });
    h.api.preflightHelper = () =>
      "known_hosts does not match --known-hosts-sha256";
    const out = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.match(out.stop ?? "", /preflight failed/);
    assert.deepEqual(h.writes(), []);
    const h2 = harness([{ id: A }]);
    h2.api.verifyHelper = async () => ({
      verdict: { result: "verified", expected: "x", rule: "row" },
    });
    assert.equal(
      (await runForward(h2.api, { ...base, hosts: [A] })).exit_code,
      EXIT.REFUSED,
    );
    assert.deepEqual(h2.writes(), []);
  });

  it("refuses --verify-helper-ssh with more than one host", async () => {
    const h = harness([{ id: A }, { id: B }]);
    h.api.preflightHelper = () => null;
    h.api.verifyHelper = async () => ({
      verdict: { result: "verified", expected: "x", rule: "row" },
    });
    const out = await runForward(h.api, { ...base, hosts: [A, B] });
    assert.equal(out.exit_code, EXIT.REFUSED);
  });

  it("a NOT OBSERVED helper read passes with exit 8; a mismatch rolls back", async () => {
    const h = harness([{ id: A }]);
    h.api.preflightHelper = () => null;
    h.api.verifyHelper = async () => ({
      verdict: { result: "not-observed", reason: "ssh exited 255" },
    });
    assert.equal(
      (await runForward(h.api, { ...base, hosts: [A] })).exit_code,
      EXIT.HELPER_NOT_OBSERVED,
    );
    const h2 = harness([{ id: A }]);
    h2.api.preflightHelper = () => null;
    h2.api.verifyHelper = async () => ({
      verdict: { result: "mismatch", expected: ["x"], observed: "y" },
    });
    const out2 = await runForward(h2.api, { ...base, hosts: [A] });
    assert.equal(out2.exit_code, EXIT.FAIL_ROLLBACK_OK, out2.stop);
  });
});

describe("rollback mode", () => {
  async function forwardRecord(hostIds: string[]) {
    const h = harness(hostIds.map((id) => ({ id })));
    const out = await runForward(h.api, { ...base, hosts: hostIds });
    assert.equal(out.exit_code, EXIT.OK, out.stop);
    return { h, manifest: manifestFor(out) };
  }
  const rb = { ...base, reason: "rb" };

  it("restores every host from the verified manifest", async () => {
    const { h, manifest } = await forwardRecord([A, B]);
    h.calls.length = 0;
    const out = await runRollback(h.api, { ...rb, manifest });
    assert.equal(out.exit_code, EXIT.OK, out.stop);
    assert.deepEqual(h.writes(), [
      `SET:a1:${OLD.slice(0, 6)}`,
      "REC:a1",
      `SET:b2:${OLD.slice(0, 6)}`,
      "REC:b2",
    ]);
  });

  it("compare-and-set: a host changed since the run stops with zero writes", async () => {
    const { h, manifest } = await forwardRecord([A]);
    h.hosts.get(A)!.selector = OTHER;
    h.calls.length = 0;
    const out = await runRollback(h.api, { ...rb, manifest });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].skip_reason, "changed-since-run");
    assert.deepEqual(h.writes(), []);
  });

  it("a fresh G3: an unobservable lifecycle stops with zero writes", async () => {
    const { h, manifest } = await forwardRecord([A]);
    h.hosts.get(A)!.lifecycleQueue = [null];
    h.calls.length = 0;
    const out = await runRollback(h.api, { ...rb, manifest });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].skip_reason, "lifecycle-unobservable");
    assert.deepEqual(h.writes(), []);
  });

  it("G0 over the rollback shas: one missing artifact among several hosts writes nothing", async () => {
    const { manifest } = await forwardRecord([A, B]);
    const h = harness(
      [
        { id: A, selector: TARGET, installed: TARGET },
        { id: B, selector: TARGET, installed: TARGET },
      ],
      { missingArtifacts: [OLD] },
    );
    const out = await runRollback(h.api, { ...rb, manifest });
    assert.equal(out.exit_code, EXIT.REFUSED);
    assert.deepEqual(h.writes(), []);
  });

  it("refuses production --apply without the PH inputs, a fresh G1 failure, and records without a write", async () => {
    const { h, manifest } = await forwardRecord([A]);
    assert.equal(
      (
        await runRollback(h.api, {
          ...rb,
          requireProjectHost: undefined,
          manifest,
        })
      ).exit_code,
      EXIT.REFUSED,
    );
    h.hosts.get(A)!.phVersion = "older";
    assert.equal(
      (await runRollback(h.api, { ...rb, manifest })).exit_code,
      EXIT.STOPPED_NO_WRITE,
    );
    const noWrite = {
      ...manifest,
      hosts: manifest.hosts.map((x) => ({ ...x, w1_attempted: false })),
    };
    assert.equal(
      (await runRollback(h.api, { ...rb, manifest: noWrite })).exit_code,
      EXIT.REFUSED,
    );
  });
});

describe("records, warnings and report shape", () => {
  function capturing(throwWhen?: (name: string) => boolean) {
    const names: string[] = [];
    const data = new Map<string, any>();
    let throwing = false;
    return {
      names,
      data,
      recorder: {
        write: (name: string, value: unknown) => {
          if (throwing || throwWhen?.(name)) {
            throwing = true;
            throw new Error("disk full");
          }
          if (names.includes(name)) throw new Error(`duplicate record ${name}`);
          names.push(name);
          data.set(name, value);
        },
      },
    };
  }

  it("a record failure right after W1 still runs P, stops before W2 and reports it: exit 5", async () => {
    const h = harness([{ id: A }]);
    const rec = capturing((name) => name.endsWith("-w1-set"));
    const out = await runForward(h.api, {
      ...base,
      hosts: [A],
      recorder: rec.recorder,
    });
    assert.equal(out.exit_code, EXIT.STOP_AFTER_WRITE);
    assert.match(out.record_failure ?? "", /disk full/);
    assert.deepEqual(h.writes(), [`SET:a1:${TARGET.slice(0, 6)}`]);
    const after = h.calls.slice(
      h.calls.indexOf(`SET:a1:${TARGET.slice(0, 6)}`) + 1,
    );
    assert.deepEqual(after, ["ds:a1"]);
    assert.equal(out.hosts[0].pid_checks?.length, 1);
  });

  it("a record failure before any write is exit 6 with zero writes", async () => {
    const h = harness([{ id: A }]);
    const rec = capturing((name) => name.endsWith("-a-ds"));
    const out = await runForward(h.api, {
      ...base,
      hosts: [A],
      recorder: rec.recorder,
    });
    assert.equal(out.exit_code, EXIT.RECORD_INTEGRITY);
    assert.deepEqual(h.writes(), []);
  });

  it("defines exit precedence: after a write 4/5/7 stand, otherwise a record problem is 6", () => {
    for (const exit of [
      EXIT.FAIL_ROLLBACK_OK,
      EXIT.STOP_AFTER_WRITE,
      EXIT.ROLLBACK_APPLIED_NOT_OBSERVABLE,
    ]) {
      assert.equal(exitWithRecordProblems(exit, false), exit);
    }
    for (const exit of [
      EXIT.OK,
      EXIT.HELPER_NOT_OBSERVED,
      EXIT.REFUSED,
      EXIT.STOPPED_NO_WRITE,
    ]) {
      assert.equal(exitWithRecordProblems(exit, false), EXIT.RECORD_INTEGRITY);
      assert.equal(exitWithRecordProblems(exit, true), exit);
    }
  });

  it("records the raw ssh result privately and keeps it out of the report", async () => {
    const h = harness([{ id: A }]);
    h.api.preflightHelper = () => null;
    h.api.verifyHelper = async () => ({
      verdict: { result: "verified", expected: "x", rule: "row" },
      raw: { exit_code: 0, stdout: "out", stderr: "err" },
    });
    const rec = capturing();
    const out = await runForward(h.api, {
      ...base,
      hosts: [A],
      recorder: rec.recorder,
    });
    assert.equal(out.exit_code, EXIT.OK, out.stop);
    const name = rec.names.find((n) => n.endsWith("-ssh-post"))!;
    assert.deepEqual(Object.keys(rec.data.get(name).raw).sort(), [
      "exit_code",
      "stderr",
      "stdout",
    ]);
    assert.equal((out.hosts[0].helper as any).raw, undefined);
  });

  it("uses full host ids in record names, so hosts that share a prefix never collide", async () => {
    const A2 = "00000000-0000-4000-8000-0000000000a2";
    const h = harness([{ id: A }, { id: A2 }]);
    const rec = capturing();
    const out = await runForward(h.api, {
      ...base,
      hosts: [A, A2],
      recorder: rec.recorder,
    });
    assert.equal(out.exit_code, EXIT.OK, out.stop);
    assert.equal(out.record_failure, undefined);
    assert.ok(rec.names.some((n) => n.startsWith(`${A2}-`)));
  });

  it("warns loudly when the project-host gate is not supplied", async () => {
    const h = harness([{ id: A }]);
    const out = await runForward(h.api, {
      ...base,
      production: false,
      requireProjectHost: undefined,
      apply: false,
      hosts: [A],
    });
    assert.match((out.warnings ?? []).join(" "), /NO PH GATE/);
  });

  it("standalone rollback: observable in Phase A, unobservable in the Phase B fresh read, writes nothing (exit 3)", async () => {
    const h = harness([{ id: A }]);
    const forward = await runForward(h.api, { ...base, hosts: [A] });
    assert.equal(forward.exit_code, EXIT.OK, forward.stop);
    // Phase A's lifecycle read is real; Phase B's fresh read is null
    h.hosts.get(A)!.lifecycleQueue = ["real", null];
    h.calls.length = 0;
    const out = await runRollback(h.api, {
      ...base,
      reason: "rb",
      manifest: manifestFor(forward),
    });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[0].outcome, "stop");
    assert.equal(out.hosts[0].skip_reason, "lifecycle-unobservable");
    assert.deepEqual(out.hosts[0].steps, ["A", "B"]);
    assert.deepEqual(h.writes(), []);
  });

  it("standalone rollback: one observable host and one unobservable host write nothing (exit 3)", async () => {
    const B2 = B;
    const h = harness([{ id: A }, { id: B2 }]);
    const forward = await runForward(h.api, { ...base, hosts: [A, B2] });
    assert.equal(forward.exit_code, EXIT.OK, forward.stop);
    h.hosts.get(B2)!.lifecycleQueue = [null];
    h.calls.length = 0;
    const out = await runRollback(h.api, {
      ...base,
      reason: "rb",
      manifest: manifestFor(forward),
    });
    assert.equal(out.exit_code, EXIT.STOPPED_NO_WRITE);
    assert.equal(out.hosts[1].skip_reason, "lifecycle-unobservable");
    assert.deepEqual(h.writes(), []);
  });
});

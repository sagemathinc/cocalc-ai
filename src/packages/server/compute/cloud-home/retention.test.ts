/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  homePolicyMatches,
  classifyRetentionResult,
  sbCloudForgetArgs,
  sbCloudRetentionEnv,
} from "./retention";

const ID = "44444444-4444-4444-8444-444444444444";

test("the command line names the volume and the role's policy, never a secret", () => {
  expect(sbCloudForgetArgs({ id: ID, role: "home" })).toEqual([
    "forget",
    ID,
    "--policy",
    "home",
    "--no-lock-age",
    "--prune",
    "--apply",
    "--json",
  ]);
  expect(sbCloudForgetArgs({ id: ID, role: "ckpt" })[3]).toBe("ckpt");
  // never overridden automatically
  expect(sbCloudForgetArgs({ id: ID, role: "home" })).not.toContain(
    "--allow-orphaned-history",
  );
  expect(() => sbCloudForgetArgs({ id: "../x", role: "home" })).toThrow();
  expect(() => sbCloudForgetArgs({ id: ID, role: "evil" as any })).toThrow();
});

test("the environment holds only paths, the bucket and the name", () => {
  const env = sbCloudRetentionEnv({
    dir: "/tmp/x",
    bucket: "vm-home",
    volume_id: ID,
  });
  expect(env).toEqual({
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/tmp/x/home",
    SBCLOUD_CREDS: "/tmp/x/creds",
    SBCLOUD_PASSWORD_FILE: "/tmp/x/password",
    SBCLOUD_HUB_KEY_FILE: "/tmp/x/hub-key",
    SBCLOUD_BUCKET: "vm-home",
    SBCLOUD_NAME: ID,
    SBCLOUD_NO_KEY_CACHE: "1",
    SBCLOUD_HOST: "cocalc-hub",
  });
  // no SBCLOUD_PASSWORD (a value) and nothing of the hub's environment
  expect(env).not.toHaveProperty("SBCLOUD_PASSWORD");
});

describe("reading a run's result", () => {
  const out = (o: unknown) => JSON.stringify(o);

  test("exit 0: only repository_bytes is read, and only if well-formed", () => {
    expect(
      classifyRetentionResult({
        exit_code: 0,
        stdout: out({ applied: true, repository_bytes: 123, plan: [] }),
      }),
    ).toEqual({ kind: "ok", repository_bytes: 123 });
    for (const bad of [-1, 1.5, "123", null, 2 ** 60]) {
      expect(
        classifyRetentionResult({
          exit_code: 0,
          stdout: out({ repository_bytes: bad }),
        }),
      ).toEqual({ kind: "ok" });
    }
    expect(
      classifyRetentionResult({ exit_code: 0, stdout: "garbage" }),
    ).toEqual({ kind: "ok" });
    // pretty-printed (multi-line) JSON is read too
    expect(
      classifyRetentionResult({
        exit_code: 0,
        stdout: JSON.stringify({ repository_bytes: 7 }, null, 2),
      }),
    ).toEqual({ kind: "ok", repository_bytes: 7 });
  });

  test("exit 3: each retry class of sb-cloud is retried with its own reason", () => {
    for (const reason of [
      "stale",
      "relist-inconclusive",
      "lease-lost",
      "reclaim-inconclusive",
    ]) {
      expect(
        classifyRetentionResult({
          exit_code: 3,
          stdout: out({ error: reason }),
        }),
      ).toEqual({ kind: "retry", reason });
    }
  });

  test("exit 3 with an unknown class or none is retried as unclassified", () => {
    for (const stdout of [
      out({ error: "head-moved" }),
      out({ error: "s3 said: token=SECRET" }),
      out({ applied: false }),
      "",
      "garbage",
    ]) {
      expect(classifyRetentionResult({ exit_code: 3, stdout })).toEqual({
        kind: "retry",
        reason: "unclassified",
      });
    }
  });

  test("exit 3 classes that need a person alert at once", () => {
    for (const error_class of ["snapshots-unreadable", "rescue-unverified"]) {
      expect(
        classifyRetentionResult({
          exit_code: 3,
          stdout: out({ error: error_class }),
        }),
      ).toEqual({ kind: "error", error_class, exit_code: 3, alert: true });
    }
  });

  test("exit 5 (a HEAD problem) alerts at once, whatever its class", () => {
    for (const stdout of [out({ error: "head" }), out({}), ""]) {
      expect(classifyRetentionResult({ exit_code: 5, stdout })).toEqual({
        kind: "error",
        error_class: "head",
        exit_code: 5,
        alert: true,
      });
    }
  });

  test("a held or lost lease (exit 1 or 2) is retried", () => {
    for (const reason of ["lease-held", "lease-lost"]) {
      expect(
        classifyRetentionResult({
          exit_code: 2,
          stdout: out({ error: reason }),
        }),
      ).toEqual({ kind: "retry", reason });
    }
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "lease-held" }),
      }),
    ).toEqual({ kind: "retry", reason: "lease-held" });
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "lease-lost" }),
      }),
    ).toEqual({ kind: "retry", reason: "lease-lost" });
  });

  test("history-orphaned stops retention for the volume", () => {
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "history-orphaned" }),
      }),
    ).toEqual({ kind: "orphaned" });
  });

  test("other failures keep only a fixed class, never text", () => {
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "prune-failed" }),
      }),
    ).toEqual({
      kind: "error",
      error_class: "prune-failed",
      exit_code: 1,
      alert: true,
    });
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "s3://bucket/vols/x token=SECRET" }),
      }),
    ).toEqual({
      kind: "error",
      error_class: "failed",
      exit_code: 1,
      alert: true,
    });
  });

  test("a run that never started alerts only on repeat", () => {
    expect(
      classifyRetentionResult({ exit_code: -1, stdout: "", not_started: true }),
    ).toEqual({ kind: "error", error_class: "failed", exit_code: -1 });
  });

  test("exit 3 with a summary past its bound alerts at once (it may hide a class that needs a person)", () => {
    expect(
      classifyRetentionResult({
        exit_code: 3,
        stdout: "",
        stdout_overflow: true,
      }),
    ).toEqual({
      kind: "error",
      error_class: "output-overflow",
      exit_code: 3,
      alert: true,
    });
    // (exit 0: ok, only without the size)
    expect(
      classifyRetentionResult({
        exit_code: 0,
        stdout: "",
        stdout_overflow: true,
      }),
    ).toEqual({ kind: "ok" });
  });

  test("any other exit (a run killed, a panic, …) alerts at once", () => {
    for (const exit_code of [-1, 101, 4, 137]) {
      expect(classifyRetentionResult({ exit_code, stdout: "" })).toEqual({
        kind: "error",
        error_class: "failed",
        exit_code,
        alert: true,
      });
    }
    // (a class it printed is kept, and alerts at once too)
    expect(
      classifyRetentionResult({
        exit_code: 101,
        stdout: out({ error: "stale" }),
      }),
    ).toEqual({
      kind: "error",
      error_class: "stale",
      exit_code: 101,
      alert: true,
    });
  });

  test("exit 1 or 2 with any class but a lease alerts at once", () => {
    for (const exit_code of [1, 2]) {
      for (const error_class of [
        "failed",
        "prune-failed",
        "delete-failed",
        "forgotten-list",
        "server-clock",
        "usage",
      ]) {
        expect(
          classifyRetentionResult({
            exit_code,
            stdout: out({ error: error_class }),
          }),
        ).toEqual({ kind: "error", error_class, exit_code, alert: true });
      }
      // (no class at all: "failed")
      expect(classifyRetentionResult({ exit_code, stdout: "" })).toEqual({
        kind: "error",
        error_class: "failed",
        exit_code,
        alert: true,
      });
    }
  });
});

test("the readiness check: exactly v2 of the home policy, the grace, and the flags a run passes", () => {
  const ok = {
    v: 2,
    policy: "home",
    last: 3,
    hourly: 0,
    daily: 0,
    weekly: 0,
    monthly: 0,
    grace_hours: 48,
    cli_flags: ["--no-lock-age"],
  };
  const json = (o: any) => JSON.stringify(o);
  expect(homePolicyMatches(json(ok))).toBe(true);
  // (sb-cloud's real output, #1131 0bf0f75, key order as printed)
  expect(
    homePolicyMatches(
      '{"cli_flags":["--no-lock-age"],"daily":0,"grace_hours":48,"hourly":0,"last":3,"monthly":0,"policy":"home","v":2,"weekly":0}',
    ),
  ).toBe(true);
  expect(homePolicyMatches(json({ ...ok, grace_hours: 72 }))).toBe(true);
  const { grace_hours: _g, ...noGrace } = ok;
  const { cli_flags: _f, ...noFlags } = ok;
  for (const bad of [
    noGrace, // missing grace
    { ...ok, grace_hours: 0 }, // zero grace
    { ...ok, grace_hours: 47 },
    { ...ok, grace_hours: "48" },
    { ...ok, yearly: 1 }, // an extra tier: unknown key
    { ...ok, extra: true },
    noFlags,
    { ...ok, cli_flags: [] }, // the run's flag not accepted
    { ...ok, v: 1 },
    { ...ok, v: 3 },
    { ...ok, v: "2" },
    // v1 (#1131 ba7dae8): no_lock_age instead of cli_flags
    { ...noFlags, v: 1, no_lock_age: true },
    { ...ok, policy: "ckpt" },
    { ...ok, last: 8, hourly: 24, daily: 7, weekly: 4 }, // the older tiered policy
    { ...ok, last: 4 },
  ]) {
    expect(homePolicyMatches(json(bad))).toBe(false);
  }
  expect(homePolicyMatches("not json")).toBe(false);
  expect(homePolicyMatches("")).toBe(false);
  expect(homePolicyMatches("[]")).toBe(false);
});

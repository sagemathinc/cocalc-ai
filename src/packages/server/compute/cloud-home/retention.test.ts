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

  test("exit 3 (HEAD moved) and a held or lost lease are retried", () => {
    expect(
      classifyRetentionResult({
        exit_code: 3,
        stdout: out({ error: "stale" }),
      }),
    ).toEqual({ kind: "retry", reason: "head-moved" });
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
    ).toEqual({ kind: "error", error_class: "prune-failed", exit_code: 1 });
    expect(
      classifyRetentionResult({
        exit_code: 1,
        stdout: out({ error: "s3://bucket/vols/x token=SECRET" }),
      }),
    ).toEqual({ kind: "error", error_class: "failed", exit_code: 1 });
    expect(
      classifyRetentionResult({ exit_code: 5, stdout: out({ error: "head" }) }),
    ).toEqual({ kind: "error", error_class: "head", exit_code: 5 });
    expect(classifyRetentionResult({ exit_code: -1, stdout: "" })).toEqual({
      kind: "error",
      error_class: "failed",
      exit_code: -1,
    });
  });
});

test("the home policy must be exactly the last 3 saves, nothing time-based", () => {
  expect(
    homePolicyMatches(
      '{"last": 3, "hourly": 0, "daily": 0, "weekly": 0, "monthly": 0, "grace_hours": 48}',
    ),
  ).toBe(true);
  // the older tiered policy, a missing tier, garbage: refused
  expect(
    homePolicyMatches(
      '{"last": 8, "hourly": 24, "daily": 7, "weekly": 4, "monthly": 0}',
    ),
  ).toBe(false);
  expect(homePolicyMatches('{"last": 3}')).toBe(false);
  expect(homePolicyMatches("not json")).toBe(false);
  expect(homePolicyMatches("")).toBe(false);
});

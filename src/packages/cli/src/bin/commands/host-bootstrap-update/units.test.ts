/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { verifyBootstrapArtifact, type FetchLike } from "./artifact";
import { checkWithRereads } from "./check";
import { classifyError, OpFailedError } from "./errors";
import {
  decideProduction,
  gateActiveOps,
  gateLifecycle,
  gateProjectHost,
  normalizeOrigin,
  rollbackSha,
} from "./gates";
import {
  expectedHelperSha,
  extractHelperTemplate,
  HELPER_SUBSTITUTIONS,
  renderHelper,
} from "./helper-sha";
import { RecordDir, verifyRecordDir } from "./records";
import {
  buildAlias,
  checkSshConfig,
  judgeHelper,
  parseSshOutput,
  REMOTE_READ,
  sshArgv,
} from "./ssh-read";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const HOST = "00000000-0000-4000-8000-0000000000a1";
const PH = "ph-version-1";
const RUN = ["ph-build-1"];

function lifecycle(
  installed: string,
  schema: string,
  summary = "in_sync",
  status = "match",
): any {
  return {
    summary_status: summary,
    drift_count: 0,
    items: [
      { key: "bootstrap", label: "bootstrap", installed, status },
      {
        key: "helper_schema",
        label: "helper schema",
        installed: schema,
        status,
      },
    ],
  };
}

function deployStatus(over: any = {}): any {
  return {
    host_id: HOST,
    configured: [],
    effective: [
      { target_type: "component", target: "project-host", desired_version: PH },
      { target_type: "artifact", target: "project-host", desired_version: PH },
    ],
    observed_artifacts: [
      {
        artifact: "project-host",
        current_version: PH,
        installed_versions: [PH],
      },
    ],
    observed_components: [
      {
        component: "project-host",
        running_versions: RUN,
        version_state: "aligned",
        running_pids: [10],
      },
    ],
    ...over,
  };
}

describe("gates", () => {
  it("G1 requires EVERY effective project-host entry, not just the first", () => {
    assert.equal(
      gateProjectHost(deployStatus(), { version: PH, running: RUN }).ok,
      true,
    );
    const second = deployStatus({
      effective: [
        {
          target_type: "component",
          target: "project-host",
          desired_version: PH,
        },
        {
          target_type: "artifact",
          target: "project-host",
          desired_version: "older",
        },
      ],
    });
    const g = gateProjectHost(second, { version: PH, running: RUN });
    assert.equal(g.ok, false);
    assert.equal(!g.ok && g.reason, "project-host-gate");
  });

  it("G1 refuses a mixed running list, a missing entry and a non-aligned state", () => {
    const mixed = deployStatus({
      observed_components: [
        {
          component: "project-host",
          running_versions: [...RUN, "older"],
          version_state: "mixed",
          running_pids: [1],
        },
      ],
    });
    assert.equal(
      gateProjectHost(mixed, { version: PH, running: RUN }).ok,
      false,
    );
    assert.equal(
      gateProjectHost(deployStatus({ effective: [] }), {
        version: PH,
        running: RUN,
      }).ok,
      false,
    );
    const drifted = deployStatus({
      observed_components: [
        {
          component: "project-host",
          running_versions: RUN,
          version_state: "drifted",
          running_pids: [1],
        },
      ],
    });
    assert.equal(
      gateProjectHost(drifted, { version: PH, running: RUN }).ok,
      false,
    );
  });

  it("G2 needs exactly one host-scope bootstrap-environment row with a full sha", () => {
    const row = (v: string) => ({
      scope_type: "host",
      target_type: "artifact",
      target: "bootstrap-environment",
      desired_version: v,
    });
    const good = sha("old");
    assert.deepEqual(rollbackSha(deployStatus({ configured: [row(good)] })), {
      ok: true,
      sha: good,
    });
    assert.equal(rollbackSha(deployStatus({ configured: [] })).ok, false);
    assert.equal(
      rollbackSha(deployStatus({ configured: [row(good), row(good)] })).ok,
      false,
    );
    assert.equal(
      rollbackSha(deployStatus({ configured: [row(good.slice(0, 12))] })).ok,
      false,
    );
    assert.equal(
      rollbackSha(
        deployStatus({ configured: [{ ...row(good), scope_type: "global" }] }),
      ).ok,
      false,
    );
  });

  it("G3 refuses a null lifecycle, a missing item and an empty helper schema", () => {
    assert.equal(gateLifecycle(null).ok, false);
    assert.equal(
      gateLifecycle({
        ...lifecycle("abc", "r1"),
        items: [lifecycle("abc", "r1").items[0]],
      }).ok,
      false,
    );
    assert.equal(gateLifecycle(lifecycle("abc", "")).ok, false);
    assert.equal(gateLifecycle(lifecycle("abc", "r1")).ok, true);
  });

  it("G4 refuses any non-terminal operation", () => {
    assert.equal(
      gateActiveOps([{ status: "succeeded" }, { status: "failed" }]).ok,
      true,
    );
    assert.equal(gateActiveOps([{ status: "running" }]).ok, false);
    assert.equal(gateActiveOps([{ status: "queued" }]).ok, false);
    assert.equal(gateActiveOps([{ status: "some-new-state" }]).ok, false);
  });
});

describe("production decision", () => {
  it("is production unless --non-production AND an allowlisted origin", () => {
    assert.equal(
      decideProduction({
        apiUrl: "http://localhost:9100",
        nonProductionFlag: false,
      }).production,
      true,
    );
    assert.equal(
      decideProduction({
        apiUrl: "http://localhost:9100",
        nonProductionFlag: true,
      }).production,
      false,
    );
    assert.equal(
      decideProduction({
        apiUrl: "http://127.0.0.1:7001/",
        nonProductionFlag: true,
      }).production,
      false,
    );
    assert.equal(
      decideProduction({
        apiUrl: "https://staging.cocalc.ai",
        nonProductionFlag: true,
      }).production,
      false,
    );
  });

  it("treats unknown, new and unparsable origins as production even with the flag", () => {
    for (const apiUrl of [
      "https://cocalc.ai",
      "https://new-region.example.com",
      "https://staging.cocalc.ai.evil.example",
      "https://staging.cocalc.ai:8443",
      "ftp://localhost",
      "not a url",
    ]) {
      assert.equal(
        decideProduction({ apiUrl, nonProductionFlag: true }).production,
        true,
        apiUrl,
      );
    }
    assert.equal(
      decideProduction({ apiUrl: undefined, nonProductionFlag: true })
        .production,
      true,
    );
  });

  it("normalizes case, trailing dots and default ports", () => {
    assert.equal(
      normalizeOrigin("HTTPS://Staging.CoCalc.ai./x"),
      "https://staging.cocalc.ai",
    );
    assert.equal(
      normalizeOrigin("https://staging.cocalc.ai:443"),
      "https://staging.cocalc.ai",
    );
    assert.equal(
      decideProduction({
        apiUrl: "HTTPS://STAGING.cocalc.ai.",
        nonProductionFlag: true,
      }).production,
      false,
    );
  });
});

describe("error classes", () => {
  it("classifies by code and status, never by hex text that happens to contain 401 or 403", () => {
    assert.equal(
      classifyError(new Error("sha 9a401fbc0403de")),
      "unclassified",
    );
    assert.equal(
      classifyError(new Error("timeout after 4030 ms")),
      "unclassified",
    );
    assert.equal(
      classifyError(
        Object.assign(new Error("x"), { code: "fresh_auth_required" }),
      ),
      "auth",
    );
    assert.equal(
      classifyError(new Error("denied code='agent_grant_required'")),
      "auth",
    );
    assert.equal(
      classifyError(Object.assign(new Error("x"), { status: 403 })),
      "auth",
    );
    assert.equal(
      classifyError(new OpFailedError("op1", "failed")),
      "op-failed",
    );
  });
});

describe("check with re-reads", () => {
  const want = { bootstrap12: "aaaaaaaaaaaa", helperSchema: "r2" };
  function deps(reads: any[]) {
    let clock = 0;
    const recorded: string[] = [];
    return {
      recorded,
      deps: {
        readLifecycle: async () => {
          const next = reads.shift();
          if (next instanceof Error) throw next;
          return next === undefined ? null : next;
        },
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
        record: (name: string) => {
          recorded.push(name);
        },
      },
    };
  }

  it("re-reads reconciling and drifted reads, then judges the first in_sync read", async () => {
    const d = deps([
      lifecycle("old", "r1", "reconciling"),
      lifecycle("old", "r1", "drifted", "drift"),
      lifecycle("aaaaaaaaaaaa", "r2"),
    ]);
    const out = await checkWithRereads({
      deps: d.deps,
      want,
      intervalMs: 15_000,
      timeoutMs: 120_000,
      label: "c",
    });
    assert.equal(out.kind, "pass");
    assert.deepEqual(d.recorded, ["c-r0", "c-r1", "c-r2"]);
  });

  it("fails an in_sync read on the old values without re-reading", async () => {
    const d = deps([
      lifecycle("oldoldoldold", "r1"),
      lifecycle("aaaaaaaaaaaa", "r2"),
    ]);
    const out = await checkWithRereads({
      deps: d.deps,
      want,
      intervalMs: 15_000,
      timeoutMs: 120_000,
      label: "c",
    });
    assert.equal(out.kind, "fail");
    assert.equal(out.kind === "fail" && out.why, "wrong-values");
    assert.equal(d.recorded.length, 1);
  });

  it("fails on timeout, and reports unobservable when the last read had no lifecycle", async () => {
    const many = Array.from({ length: 20 }, () =>
      lifecycle("old", "r1", "reconciling"),
    );
    const out = await checkWithRereads({
      deps: deps(many).deps,
      want,
      intervalMs: 15_000,
      timeoutMs: 120_000,
      label: "c",
    });
    assert.equal(out.kind === "fail" && out.why, "timeout");
    const none = await checkWithRereads({
      deps: deps([]).deps,
      want,
      intervalMs: 15_000,
      timeoutMs: 120_000,
      label: "c",
    });
    assert.equal(none.kind, "unobservable");
  });

  it("is a timeout failure, not unobservable, when the lifecycle was readable and then vanished", async () => {
    const out = await checkWithRereads({
      deps: deps([
        lifecycle("old", "r1", "reconciling"),
        lifecycle("old", "r1", "reconciling"),
      ]).deps,
      want,
      intervalMs: 15_000,
      timeoutMs: 120_000,
      label: "c",
    });
    assert.equal(out.kind === "fail" && out.why, "timeout");
  });

  it("returns a typed read error", async () => {
    const out = await checkWithRereads({
      deps: deps([Object.assign(new Error("x"), { status: 401 })]).deps,
      want,
      intervalMs: 1,
      timeoutMs: 10,
      label: "c",
    });
    assert.equal(out.kind, "read-error");
    assert.equal(out.kind === "read-error" && out.errorClass, "auth");
  });
});

describe("records", () => {
  const tmp = () =>
    fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-update-test-"));

  it("creates a new private directory and refuses existing paths, symlinks and git worktrees", () => {
    const base = tmp();
    const dir = path.join(base, "run");
    const rec = RecordDir.create(dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.throws(() => RecordDir.create(dir), /already exists/);
    fs.symlinkSync(base, path.join(base, "link"));
    assert.throws(
      () => RecordDir.create(path.join(base, "link")),
      /already exists/,
    );
    fs.mkdirSync(path.join(base, "repo", ".git"), { recursive: true });
    assert.throws(
      () => RecordDir.create(path.join(base, "repo", "run")),
      /git worktree/,
    );
    assert.ok(rec);
  });

  it("never overwrites, makes files 0444, and verifies SHA256SUMS", () => {
    const dir = path.join(tmp(), "run");
    const rec = RecordDir.create(dir);
    rec.write("a-ds", { x: 1 });
    assert.throws(() => rec.write("a-ds", { x: 2 }), /already written/);
    assert.throws(() => rec.write("../escape", {}), /invalid record name/);
    assert.equal(fs.statSync(path.join(dir, "a-ds.json")).mode & 0o777, 0o444);
    const verified = rec.finalize({ mode: "forward" });
    assert.equal(verified.ok, true, verified.problems.join("; "));
    const sums = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
    assert.match(sums, /a-ds\.json/);
    assert.match(sums, /manifest\.json/);
    assert.doesNotMatch(sums, /SHA256SUMS/);
  });

  it("detects tampering, mode changes and unlisted files", () => {
    const dir = path.join(tmp(), "run");
    const rec = RecordDir.create(dir);
    rec.write("a", { x: 1 });
    rec.finalize({ mode: "forward" });
    fs.chmodSync(path.join(dir, "a.json"), 0o644);
    fs.writeFileSync(path.join(dir, "a.json"), "{}");
    fs.chmodSync(path.join(dir, "a.json"), 0o444);
    assert.equal(verifyRecordDir(dir).ok, false);
    const dir2 = path.join(tmp(), "run");
    const rec2 = RecordDir.create(dir2);
    rec2.finalize({ mode: "forward" });
    fs.chmodSync(path.join(dir2, "manifest.json"), 0o644);
    assert.equal(verifyRecordDir(dir2).ok, false);
    fs.chmodSync(path.join(dir2, "manifest.json"), 0o444);
    fs.writeFileSync(path.join(dir2, "extra.json"), "{}", { mode: 0o444 });
    assert.equal(verifyRecordDir(dir2).ok, false);
  });
});

describe("artifact gate (G0)", () => {
  const body = Buffer.from("bootstrap body");
  const good = sha("bootstrap body");
  const response = (
    status: number,
    data: Buffer = Buffer.alloc(0),
    location?: string,
  ) => ({
    status,
    headers: {
      get: (name: string) => (name === "location" ? (location ?? null) : null),
    },
    arrayBuffer: async () =>
      data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      ) as ArrayBuffer,
  });

  it("passes HTTP 200 with matching content from the fixed origin", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      urls.push(url);
      return response(200, body);
    };
    const out = await verifyBootstrapArtifact(good, fetchImpl);
    assert.equal(out.ok, true);
    assert.equal(
      urls[0],
      `https://software.cocalc.ai/software/bootstrap/${good}/bootstrap.py`,
    );
  });

  it("fails a 404, a content mismatch, a cross-origin redirect and a short sha", async () => {
    assert.equal(
      (await verifyBootstrapArtifact(good, async () => response(404))).ok,
      false,
    );
    assert.equal(
      (
        await verifyBootstrapArtifact(good, async () =>
          response(200, Buffer.from("other")),
        )
      ).ok,
      false,
    );
    const cross = await verifyBootstrapArtifact(good, async () =>
      response(302, Buffer.alloc(0), "https://elsewhere.example/bootstrap.py"),
    );
    assert.equal(cross.ok, false);
    assert.match(cross.reason ?? "", /another origin/);
    assert.equal(
      (
        await verifyBootstrapArtifact(good.slice(0, 12), async () =>
          response(200, body),
        )
      ).ok,
      false,
    );
  });

  it("follows a same-origin redirect and records it", async () => {
    let n = 0;
    const out = await verifyBootstrapArtifact(good, async () =>
      n++ === 0
        ? response(301, Buffer.alloc(0), "/software/bootstrap/x/bootstrap.py")
        : response(200, body),
    );
    assert.equal(out.ok, true);
    assert.equal(out.redirects.length, 1);
  });
});

describe("helper sha from the repository's bootstrap.py", () => {
  // tests run from packages/cli; the source is packages/server/cloud/bootstrap
  const bootstrapPy = fs.readFileSync(
    path.join(
      process.cwd(),
      "..",
      "server",
      "cloud",
      "bootstrap",
      "bootstrap.py",
    ),
    "utf8",
  );

  it("finds exactly the placeholders that bootstrap.py substitutes", () => {
    const template = extractHelperTemplate(bootstrapPy);
    const placeholders = [
      ...new Set(template.match(/__[A-Z][A-Z0-9_]*__/g) ?? []),
    ].sort();
    assert.deepEqual(placeholders, [...HELPER_SUBSTITUTIONS].sort());
    const statement = bootstrapPy.match(
      /storage_path_helper = RUNTIME_STORAGE_PATH_HELPER((?:\s*\.replace\([^)]*\))+)/,
    );
    assert.ok(
      statement,
      "the storage_path_helper substitution statement was not found",
    );
    const replaced = [
      ...statement![1].matchAll(/\.replace\(\s*"(__[A-Z0-9_]+__)"/g),
    ].map((m) => m[1]);
    assert.deepEqual(replaced, [...HELPER_SUBSTITUTIONS]);
  });

  it("computes the same sha as a direct substitution", () => {
    const template = extractHelperTemplate(bootstrapPy);
    const direct = sha(
      template
        .split("__ALLOW_LOOPBACK_RUSTIC_REST__")
        .join("0")
        .split("__RUNTIME_USER__")
        .join("cocalc-host"),
    );
    assert.equal(
      expectedHelperSha(bootstrapPy, {
        runtimeUser: "cocalc-host",
        allowLoopbackRusticRest: false,
      }),
      direct,
    );
    assert.notEqual(
      expectedHelperSha(bootstrapPy, {
        runtimeUser: "cocalc-host",
        allowLoopbackRusticRest: true,
      }),
      direct,
    );
    assert.throws(() =>
      renderHelper(template, {
        runtimeUser: "x; rm -rf /",
        allowLoopbackRusticRest: false,
      }),
    );
  });
});

describe("ssh read", () => {
  const config = (block: string, extra = "") =>
    `${extra}Host alias-${HOST}\n${block}\n`;
  const good =
    "  HostName 10.0.0.1\n  User ops\n  UserKnownHostsFile /pins/known_hosts\n  StrictHostKeyChecking yes\n";

  it("builds aliases only from a uuid and a safe template", () => {
    assert.equal(buildAlias("alias-{host_id}", HOST), `alias-${HOST}`);
    for (const bad of [
      "-oProxyCommand={host_id}",
      "a {host_id}",
      "a;{host_id}",
      "{host_id}{host_id}",
      "nohostid",
      "$(x){host_id}",
    ]) {
      assert.throws(() => buildAlias(bad, HOST), Error, bad);
    }
    for (const badId of [
      "0000; rm",
      HOST.toUpperCase(),
      `${HOST} x`,
      "../etc",
    ]) {
      assert.throws(() => buildAlias("alias-{host_id}", badId), Error, badId);
    }
  });

  it("accepts only an exact single block with its own pinned known_hosts", () => {
    const alias = `alias-${HOST}`;
    assert.deepEqual(checkSshConfig(config(good), alias), {
      ok: true,
      knownHostsFile: "/pins/known_hosts",
    });
    assert.equal(
      checkSshConfig(config(good, "Include /etc/ssh/more\n"), alias).ok,
      false,
    );
    assert.equal(
      checkSshConfig(`${config(good)}Match host x\n  User y\n`, alias).ok,
      false,
    );
    assert.equal(
      checkSshConfig(config(good, "UserKnownHostsFile /tmp/kh\n"), alias).ok,
      false,
    );
    assert.equal(
      checkSshConfig(`Host alias-*\n  User other\n${config(good)}`, alias).ok,
      false,
    );
    assert.equal(
      checkSshConfig(`Host !x\n  User y\n${config(good)}`, alias).ok,
      false,
    );
    assert.equal(checkSshConfig(config("  User ops\n"), alias).ok, false);
    assert.equal(
      checkSshConfig(
        `${config("  User ops\n")}Host other\n  UserKnownHostsFile /pins/known_hosts\n`,
        alias,
      ).ok,
      false,
    );
    assert.equal(
      checkSshConfig(config(good.replace("yes", "no")), alias).ok,
      false,
    );
    assert.equal(checkSshConfig(config(good), "alias-short").ok, false);
  });

  it("allows only allowlisted keywords in the Host block", () => {
    const alias = `alias-${HOST}`;
    const reviewed =
      "  HostKeyAlias pinned-alias\n  User ops\n  ProxyCommand /usr/bin/true %h %p\n  IdentitiesOnly yes\n  UserKnownHostsFile /pins/known_hosts\n  LogLevel QUIET\n";
    assert.equal(checkSshConfig(config(reviewed), alias).ok, true);
    for (const extra of [
      "  KnownHostsCommand /bin/echo key",
      "  GlobalKnownHostsFile /tmp/kh",
      "  LocalCommand touch /tmp/x\n  PermitLocalCommand yes",
      "  ProxyJump bastion",
      "  ControlMaster auto",
      "  ControlPath /tmp/cm",
      "  UpdateHostKeys yes",
      "  RemoteCommand id",
      "  SendEnv *",
      "  ForwardAgent yes",
      "  BatchMode no",
      "  SomeFutureKeyword value",
    ]) {
      const result = checkSshConfig(config(`${good}${extra}\n`), alias);
      assert.equal(result.ok, false, extra);
      assert.match(!result.ok ? result.reason : "", /allowlist/, extra);
    }
  });

  it("uses a fixed argv with no shell and the constant remote read", () => {
    const argv = sshArgv(
      "/stage/config",
      `alias-${HOST}`,
      "/stage/known_hosts",
    );
    assert.deepEqual(argv.slice(0, 11), [
      "-F",
      "/stage/config",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "UserKnownHostsFile=/stage/known_hosts",
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "--",
    ]);
    assert.equal(argv.at(-1), REMOTE_READ);
    assert.ok(
      !argv.some((a) =>
        /StrictHostKeyChecking=no|install-key|keyscan/i.test(a),
      ),
    );
  });

  it("judges by the live lines: row, either-row, and NOT OBSERVED without RUNTIME_USER", () => {
    const expectedFor = (user: string, allow: boolean) =>
      sha(`${user}:${allow}`);
    const helperSha = expectedFor("cocalc-host", false);
    const full = `${helperSha}  /usr/local/libexec/cocalc-runtime-storage-path-helper\nRUNTIME_USER = "cocalc-host"\nALLOW_LOOPBACK_RUSTIC_REST = "0" == "1"\n`;
    assert.equal(
      judgeHelper(parseSshOutput(full), expectedFor).result,
      "verified",
    );
    const noAllow = full
      .split("\n")
      .filter((l) => !l.startsWith("ALLOW"))
      .join("\n");
    const either = judgeHelper(parseSshOutput(noAllow), expectedFor);
    assert.equal(either.result === "verified" && either.rule, "either-row");
    const noUser = full
      .split("\n")
      .filter((l) => !l.startsWith("RUNTIME_USER"))
      .join("\n");
    assert.equal(
      judgeHelper(parseSshOutput(noUser), expectedFor).result,
      "not-observed",
    );
    const wrong = full.replace(helperSha, sha("other"));
    assert.equal(
      judgeHelper(parseSshOutput(wrong), expectedFor).result,
      "mismatch",
    );
  });
});

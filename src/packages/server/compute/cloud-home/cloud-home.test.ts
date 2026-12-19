/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  classifySbCloudResult,
  finishCkptRestoreCommand,
  parseSbCloudHead,
  pushConfirmed,
  quiesceUserCommand,
  sbCloudCommand,
} from "./sb-cloud";
import { finalSavePlan } from "./lifecycle";
import {
  cloudHomeBlocker,
  cloudHomeReady,
  MAX_PUSH_SKIP_MS,
  nextRestore,
  PUSH_INTERVAL_MS,
  STOP_PUSH_BUDGET_MS,
  stopDecision,
  timerPushDecision,
  type CloudVolumeState,
} from "./policy";

const vol = { bucket: "cocalc-home", name: "vol-1" };

describe("sb-cloud commands on a VM", () => {
  it("pass secrets only as files, keep state off /home, and never use --force", () => {
    for (const op of ["init", "pull", "push", "status"] as const) {
      const cmd = sbCloudCommand({ op, role: "home", ...vol });
      expect(cmd).toContain("SBCLOUD_CREDS=/dev/shm/sb-cloud/home/creds");
      expect(cmd).toContain(
        "SBCLOUD_PASSWORD_FILE=/dev/shm/sb-cloud/home/password",
      );
      expect(cmd).toContain("SBCLOUD_NO_KEY_CACHE=1");
      expect(cmd).toContain("HOME=/var/lib/sb-cloud/home");
      expect(cmd).not.toContain("--force");
    }
  });

  it("records the VM's id as the writer, never the provider hostname", () => {
    const id = "227ea2aa-d229-41cb-8830-8f4f35379c5a";
    expect(
      sbCloudCommand({ op: "push", role: "home", vmId: id, ...vol }),
    ).toContain(`SBCLOUD_HOST=vm-${id}`);
    // (control) without a VM id, sb-cloud keeps its default
    expect(sbCloudCommand({ op: "push", role: "home", ...vol })).not.toContain(
      "SBCLOUD_HOST",
    );
    expect(() =>
      sbCloudCommand({ op: "push", role: "home", vmId: "a/b", ...vol }),
    ).toThrow("invalid VM id");
  });

  it("restores home in place, and checkpoints into a staging directory renamed when complete", () => {
    expect(sbCloudCommand({ op: "pull", role: "home", ...vol })).toMatch(
      /pull --json --progress --to '\/home\/user'$/,
    );
    expect(sbCloudCommand({ op: "pull", role: "ckpt", ...vol })).toMatch(
      /--to '\/home\/user\/.ckpt-restoring'$/,
    );
    expect(finishCkptRestoreCommand()).toBe(
      "test ! -e /home/user/ckpt && mv /home/user/.ckpt-restoring /home/user/ckpt",
    );
    // pushes push the live directory
    expect(sbCloudCommand({ op: "push", role: "ckpt", ...vol })).toMatch(
      /push --json --progress '\/home\/user\/ckpt'$/,
    );
  });

  it("never pushes a course's read-only base volume, and rejects odd names", () => {
    expect(() => sbCloudCommand({ op: "push", role: "base", ...vol })).toThrow(
      "read-only",
    );
    expect(() =>
      sbCloudCommand({
        op: "pull",
        role: "home",
        bucket: "b",
        name: "x; rm -rf /",
      }),
    ).toThrow("invalid sb-cloud volume name");
  });

  it("takes a push's new data from its summary, never the bytes it read", () => {
    const head =
      '"head":{"generation":9,"snapshot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}';
    const added = (summary: string) =>
      (
        classifySbCloudResult({
          exit_code: 0,
          stdout: `{${head},"summary":${summary}}`,
          stderr: "",
        }) as { added?: number }
      ).added;
    expect(added('{"data_added":1234,"total_bytes_processed":50000000}')).toBe(
      1234,
    );
    expect(added('{"data_added":0,"total_bytes_processed":50000000}')).toBe(0);
    for (const bad of [
      '{"data_added":-1}',
      '{"data_added":"7"}',
      '{"data_added":1.5}',
      "{}",
    ]) {
      expect(added(bad)).toBeUndefined();
    }
  });

  it("reads results by exit code and confirms a commit by its HEAD", () => {
    const ok = classifySbCloudResult({
      exit_code: 0,
      stdout:
        '{"head":{"generation":8,"snapshot":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}',
      stderr: "",
    });
    expect(ok).toEqual({
      kind: "ok",
      head: {
        generation: 8,
        snapshot:
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    });
    expect(pushConfirmed(ok, 7)).toBe(true);
    // exit 0 without a newer HEAD is not a confirmed commit
    expect(pushConfirmed(ok, 8)).toBe(false);
    expect(
      pushConfirmed(
        classifySbCloudResult({ exit_code: 0, stdout: "{}", stderr: "" }),
        7,
      ),
    ).toBe(false);
    expect(
      classifySbCloudResult({
        exit_code: 3,
        stdout:
          '{"head":{"generation":9,"snapshot":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}}',
        stderr: "stale",
      }),
    ).toEqual({
      kind: "stale",
      found: {
        generation: 9,
        snapshot:
          "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      },
    });
    expect(
      classifySbCloudResult({ exit_code: 5, stdout: "", stderr: "" }).kind,
    ).toBe("head-problem");
    expect(
      classifySbCloudResult({
        exit_code: 1,
        stdout: "",
        stderr: "error: the R2 credentials expired",
      }).kind,
    ).toBe("credentials-expired");
  });
});

describe("cloud /home rules", () => {
  const now = 10 * 60 * 60_000;
  const home = (extra: Partial<CloudVolumeState> = {}): CloudVolumeState => ({
    role: "home",
    restored: true,
    generation: 3,
    lastPushAt: now - PUSH_INTERVAL_MS,
    ...extra,
  });

  it("restores home first, then checkpoints, and is ready only once home is restored", () => {
    const vols: CloudVolumeState[] = [
      { role: "ckpt", restored: false },
      { role: "home", restored: false },
    ];
    expect(nextRestore(vols)).toBe("home");
    expect(cloudHomeReady(vols)).toBe(false);
    vols[1].restored = true;
    expect(nextRestore(vols)).toBe("ckpt");
    // ready while checkpoints still restore
    expect(cloudHomeReady(vols)).toBe(true);
  });

  it("never becomes ready with an empty /home after a failed restore", () => {
    const vols: CloudVolumeState[] = [
      { role: "home", restored: false, restoreFailed: "network unreachable" },
    ];
    expect(cloudHomeReady(vols)).toBe(false);
    expect(cloudHomeBlocker(vols)).toBe(
      "restoring /home failed: network unreachable",
    );
    expect(nextRestore(vols)).toBeUndefined();
  });

  it("never pushes a volume before its own restore completed", () => {
    expect(
      timerPushDecision(
        { role: "ckpt", restored: false },
        { now, checkpointBeingWritten: false },
      ),
    ).toEqual({ push: false, reason: "not-restored" });
    expect(
      timerPushDecision(home(), { now, checkpointBeingWritten: false }),
    ).toEqual({
      push: true,
    });
    expect(
      timerPushDecision(
        { role: "base", restored: true },
        { now, checkpointBeingWritten: false },
      ),
    ).toEqual({ push: false, reason: "read-only" });
  });

  it("holds timer pushes while the volume's HEAD needs repair", () => {
    expect(
      timerPushDecision(home({ repairRequired: true }), {
        now,
        checkpointBeingWritten: false,
      }),
    ).toEqual({ push: false, reason: "repair" });
  });

  it("skips timer pushes while a checkpoint is written, but at most an hour", () => {
    expect(
      timerPushDecision(home({ skippingSince: now - 10 * 60_000 }), {
        now,
        checkpointBeingWritten: true,
      }),
    ).toEqual({ push: false, reason: "checkpoint" });
    expect(
      timerPushDecision(home({ skippingSince: now - MAX_PUSH_SKIP_MS }), {
        now,
        checkpointBeingWritten: true,
      }),
    ).toEqual({ push: true, forced: true });
    expect(
      timerPushDecision(home({ lastPushAt: now - 60_000 }), {
        now,
        checkpointBeingWritten: false,
      }),
    ).toEqual({ push: false, reason: "not-due" });
  });

  it("deletes the server at stop only after every read-write volume is saved", () => {
    const vols = [
      home(),
      { role: "ckpt" as const, restored: true },
      { role: "base" as const, restored: true },
    ];
    const at = { now, stopRequestedAt: now };
    expect(stopDecision(vols, { ...at, pushedForStop: new Set() })).toEqual({
      action: "push",
      roles: ["home", "ckpt"],
    });
    expect(
      stopDecision(vols, { ...at, pushedForStop: new Set(["home"]) }),
    ).toEqual({ action: "push", roles: ["ckpt"] });
    expect(
      stopDecision(vols, { ...at, pushedForStop: new Set(["home", "ckpt"]) }),
    ).toEqual({ action: "delete" });
  });

  it("never times out into a delete: after 30 minutes it asks the owner", () => {
    const vols = [home()];
    const decision = stopDecision(vols, {
      now,
      stopRequestedAt: now - STOP_PUSH_BUDGET_MS,
      pushedForStop: new Set(),
    });
    expect(decision.action).toBe("wait-owner");
    // only the owner's explicit choice deletes unsaved changes
    expect(
      stopDecision(vols, {
        now,
        stopRequestedAt: now - STOP_PUSH_BUDGET_MS,
        pushedForStop: new Set(),
        ownerAcceptedLoss: true,
      }),
    ).toEqual({ action: "delete" });
  });

  it("stops and asks the owner when someone else saved the volume meanwhile", () => {
    expect(
      stopDecision([home({ stale: true })], {
        now,
        stopRequestedAt: now,
        pushedForStop: new Set(),
      }),
    ).toMatchObject({
      action: "wait-owner",
      reason: expect.stringContaining("home"),
    });
    expect(
      timerPushDecision(home({ stale: true }), {
        now,
        checkpointBeingWritten: false,
      }),
    ).toEqual({ push: false, reason: "stale" });
  });
});

describe("what the final save before stop must do", () => {
  const I = "11111111-1111-4111-8111-111111111111:g3";
  const plan = (home: any, o: any = {}) =>
    finalSavePlan({
      home,
      instance: I,
      instanceReady: true,
      serverGone: false,
      hasAddress: true,
      ...o,
    });
  const held = { restored_instance: I, last_restored_instance: I };

  it("saves what this ready server holds", () => {
    expect(plan(held)).toEqual({ action: "save" });
  });

  it("has nothing to save into a volume the owner deleted", () => {
    expect(plan({ ...held, state: "deleting" })).toEqual({
      action: "nothing",
      reason: "deleted",
    });
  });

  it("refuses (no delete) when a ready server's record or address is missing", () => {
    // the marker cleared before the stop
    expect(
      plan({ restored_instance: null, last_restored_instance: I }),
    ).toMatchObject({
      action: "error",
      message: expect.stringMatching(/missing/),
    });
    expect(plan(undefined)).toMatchObject({ action: "error" });
    expect(plan({ restored_instance: null })).toMatchObject({
      action: "error",
    });
    expect(plan(held, { hasAddress: false })).toMatchObject({
      action: "error",
      message: expect.stringMatching(/no address/),
    });
  });

  it("has nothing to save for a server never ready, or already saved", () => {
    expect(plan(held, { instanceReady: false, hasAddress: false })).toEqual({
      action: "nothing",
      reason: "never-ready",
    });
    expect(plan({ restored_instance: null }, { instanceReady: false })).toEqual(
      {
        action: "nothing",
        reason: "never-ready",
      },
    );
    expect(plan(undefined, { instanceReady: false })).toEqual({
      action: "nothing",
      reason: "no-volume",
    });
    expect(
      plan({
        restored_instance: null,
        last_restored_instance: I,
        released_instance: I,
      }),
    ).toEqual({ action: "nothing", reason: "released" });
  });

  it("a known-gone server's unsaved copy is lost; the owner's discard wins", () => {
    expect(plan(held, { serverGone: true })).toEqual({ action: "lost" });
    expect(
      plan({ ...held, stop_instance: I, discard_requested_at: new Date() }),
    ).toEqual({ action: "discard" });
    // a discard for another instance's stop doesn't apply
    expect(
      plan({
        ...held,
        stop_instance: "11111111-1111-4111-8111-111111111111:g2",
        discard_requested_at: new Date(),
      }),
    ).toEqual({ action: "save" });
  });
});

describe("the final save's policy decisions", () => {
  it("a HEAD needing repair (exit 5) asks the owner at once", () => {
    const now = Date.now();
    expect(
      stopDecision([{ role: "home", restored: true, repairRequired: true }], {
        now,
        stopRequestedAt: now,
        pushedForStop: new Set(),
      }),
    ).toMatchObject({ action: "wait-owner" });
  });
});

describe("the HEAD in R2 (sb-cloud status --json)", () => {
  const snapshot = "ab".repeat(32);
  it("is 'none' only when R2 says so; anything unclear is 'unknown'", () => {
    expect(
      parseSbCloudHead({ exit_code: 0, stdout: '{"head": null}' }),
    ).toEqual({ kind: "none" });
    expect(
      parseSbCloudHead({
        exit_code: 0,
        stdout: JSON.stringify({ head: { generation: 4, snapshot } }),
      }),
    ).toEqual({ kind: "head", generation: 4, snapshot });
    for (const r of [
      { exit_code: 0, stdout: "{}" },
      { exit_code: 0, stdout: "" },
      { exit_code: 0, stdout: '{"head": {"generation": "4"}}' },
      { exit_code: 1, stdout: '{"head": null}' },
      { exit_code: 5, stdout: "" },
    ]) {
      expect(parseSbCloudHead(r)).toEqual({ kind: "unknown" });
    }
    expect(sbCloudCommand({ op: "head", role: "home", ...vol })).toMatch(
      /sb-cloud status --json$/,
    );
  });
});

describe("quiescing the VM's user before the final save", () => {
  it("keeps only the hub's key, then stops every other session's processes", () => {
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHub cocalc";
    const cmd = quiesceUserCommand(key);
    expect(cmd).toContain(Buffer.from(`${key}\n`).toString("base64"));
    expect(cmd).toContain("/etc/ssh/authorized_keys.d/user");
    // the key file is written before anything is killed
    expect(cmd.indexOf("authorized_keys.d/user")).toBeLessThan(
      cmd.indexOf("kill -TERM"),
    );
    expect(cmd).toContain("kill -KILL");
    // this session (the hub's) is spared, and so are this shell's
    // ancestors: the per-connection sshd runs as the user in another session
    expect(cmd).toContain("$2 != s");
    expect(cmd).toContain('index(a, " " $1 " ") == 0');
    expect(cmd.indexOf('a=" "; p=$$')).toBeGreaterThan(-1);
    expect(cmd.indexOf('a=" "; p=$$')).toBeLessThan(cmd.indexOf("kill -TERM"));
    for (const bad of ["", "ssh-ed25519 AAAA'; rm -rf /", "not a key"]) {
      expect(() => quiesceUserCommand(bad)).toThrow(/invalid/);
    }
  });
});

describe("sb-cloud progress (sagebrush-agent #1012)", () => {
  it("keeps the latest progress line, skips other output, and carries a partial line over", () => {
    const { parseSbCloudProgress, describeSbCloudProgress } =
      jest.requireActual("./sb-cloud");
    const chunk =
      '{"phase":"plan"}\nwarning: something\n{"phase":"restore","files_done":10,"bytes_done":3100000000,"bytes_total":30000000000,"bytes_per_second":170000000}\n{"phase":"rest';
    const { latest, rest } = parseSbCloudProgress(chunk);
    expect(latest).toMatchObject({
      phase: "restore",
      bytes_done: 3100000000,
      done: false,
    });
    expect(rest).toBe('{"phase":"rest');
    expect(describeSbCloudProgress("Restoring /home", latest)).toBe(
      "Restoring /home: 3.1 GB of 30.0 GB, 170 MB/s",
    );
    const final = parseSbCloudProgress(
      rest +
        'ore","end":true}\n{"phase":"done","exit_code":0,"head":{"generation":9,"snapshot":"ab"}}\n',
    ).latest;
    expect(final).toMatchObject({
      done: true,
      exit_code: 0,
      head: { generation: 9 },
    });
  });
});

describe("sanitizeSbCloudText", () => {
  const { sanitizeSbCloudText, classifySbCloudResult } = require("./sb-cloud");
  const CANARY = "CANARYc4n4ry";

  test("a canary in URL userinfo is masked, scheme and host kept", () => {
    const out = sanitizeSbCloudText(
      `GET https://AKID:${CANARY}@acct.r2.cloudflarestorage.com/b/k failed`,
    );
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain("AKID");
    expect(out).toContain(
      "https://[redacted]@acct.r2.cloudflarestorage.com/b/k",
    );
  });

  test("the entire query is masked, whatever its keys", () => {
    const out = sanitizeSbCloudText(
      `PUT https://acct.r2.cloudflarestorage.com/b/k?x-id=PutObject&X-Amz-Security-Token=${CANARY}&foo=${CANARY}#frag${CANARY}`,
    );
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain("x-id");
    expect(out).toBe(
      "PUT https://acct.r2.cloudflarestorage.com/b/k?[redacted]",
    );
  });

  test("percent-encoded copies are masked", () => {
    for (const encoded of [
      `https%3A%2F%2FAKID%3A${CANARY}%40acct.example%2Fb`,
      `next=%2Fb%3Fsig%3D${CANARY}`,
      `user%40${CANARY}`,
    ]) {
      const out = sanitizeSbCloudText(`redirect to ${encoded} refused`);
      expect(out).not.toContain(CANARY);
      expect(out).toBe("redirect to [redacted] refused");
    }
  });

  test("a non-URL endpoint with userinfo, and key=value secrets, are masked", () => {
    const out = sanitizeSbCloudText(
      `endpoint AKID:${CANARY}@acct.r2.cloudflarestorage.com:443 refused; session_token=${CANARY} secret: "${CANARY}" X-Amz-Signature=${CANARY}`,
    );
    expect(out).not.toContain(CANARY);
    expect(out).toContain("[redacted]@acct.r2.cloudflarestorage.com:443");
  });

  test("long credential-like runs are masked", () => {
    const out = sanitizeSbCloudText(
      "token FwoGZXIvYXdzEJr//////////wEaDOxyzABCDEFGHIJ rejected",
    );
    expect(out).toBe("token [redacted] rejected");
  });

  test("a failure keeps only stderr's last plain lines; never stdout or progress JSON", () => {
    const r = classifySbCloudResult({
      exit_code: 1,
      stdout: `{"error":"x","endpoint":"https://AKID:${CANARY}@h/"}`,
      stderr:
        `{"phase":"upload","url":"https://h/?t=${CANARY}"}\n` +
        `a\nb\nc\nd\ne\nconnect https://x.example/p?sig=${CANARY} failed\n`,
    });
    expect(r.kind).toBe("error");
    expect(r.message).toBe(
      "b\nc\nd\ne\nconnect https://x.example/p?[redacted] failed",
    );
    const onlyStdout = classifySbCloudResult({
      exit_code: 1,
      stdout: `oops https://AKID:${CANARY}@h/`,
      stderr: "",
    });
    expect(onlyStdout.message).toBe("sb-cloud failed (exit 1)");
  });

  test("a huge stderr is cut at a line boundary before sanitizing", () => {
    const r = classifySbCloudResult({
      exit_code: 1,
      stdout: "",
      stderr: `x https://h/?t=${CANARY}`.repeat(3000) + "\nlast line\n",
    });
    expect(r.message).not.toContain(CANARY);
    expect(r.message.length).toBeLessThanOrEqual(1000);
  });
});

describe("sanitizer backlog (sec2)", () => {
  const { sanitizeSbCloudText, classifySbCloudResult } = require("./sb-cloud");
  const CANARY = "CANARYc4n4ry";

  test("a password with '/' or '@' is masked up to the last '@'", () => {
    const out = sanitizeSbCloudText(
      `GET https://AKID:p/w@{CANARY}@acct.example.com/b?x=1 and "s3://u:a@b/{CANARY}@host/k"`,
    );
    expect(out).not.toContain(CANARY);
    expect(out).toContain("https://[redacted]@acct.example.com/b?[redacted]");
    expect(out).toContain('"s3://[redacted]@host/k"');
  });

  test("a 20 kB token without whitespace is fast", () => {
    for (const token of [
      "a:".repeat(10_000) + "x",
      "%".repeat(20_000),
      "https://" + "a@".repeat(10_000),
      "a.".repeat(10_000),
      "a.".repeat(5_000) + "token=" + "a.".repeat(5_000),
    ]) {
      const t0 = Date.now();
      sanitizeSbCloudText(token);
      expect(Date.now() - t0).toBeLessThan(200);
    }
  });

  test("only a well-formed HEAD is kept", () => {
    const ok =
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    for (const head of [
      { generation: 3, snapshot: "abc" },
      { generation: -1, snapshot: ok },
      { generation: 1.5, snapshot: ok },
      { generation: "3", snapshot: ok },
      { generation: 3, snapshot: ok.toUpperCase() },
    ]) {
      const r = classifySbCloudResult({
        exit_code: 0,
        stdout: JSON.stringify({ head }),
        stderr: "",
      });
      expect(r).toEqual({ kind: "ok", head: undefined });
    }
  });
});

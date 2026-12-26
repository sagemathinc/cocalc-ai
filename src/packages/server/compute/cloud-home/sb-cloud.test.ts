/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  classifySbCloudResult as classify,
  confirmSbCloudRestore,
  describeSbCloudProgress,
  NOT_ALL_TRIED_MAX_ATTEMPTS,
  parseSbCloudHead as parseHead,
  parseSbCloudProgress,
  pushConfirmed,
  quiesceUserCommand,
  RETRY_MAX_ATTEMPTS,
  sanitizeSbCloudText,
  sbCloudKeyFile as keyFileOf,
  sbCloudKeyFileEnv,
  sbCloudRetryMayHelp,
  useSbCloudRestored,
  type SbCloudOutcome,
  sbCloudBytesAdded,
} from "./sb-cloud";
import { FOLDER_REFUSED_EXIT } from "./vm-home-guard";
import { VM_SECRETS_FAILED_EXIT } from "./vm-secrets";
// (nothing was cut, unless a test says so)
type Printed<T> = Omit<T, "stdout_cut"> & { stdout_cut?: boolean };
const classifySbCloudResult = (r: Printed<Parameters<typeof classify>[0]>) =>
  classify({ stdout_cut: false, ...r });
const parseSbCloudHead = (r: Printed<Parameters<typeof parseHead>[0]>) =>
  parseHead({ stdout_cut: false, ...r });
const sbCloudKeyFile = (r: Printed<Parameters<typeof keyFileOf>[0]>) =>
  keyFileOf({ stdout_cut: false, ...r });

const KEY_FILE = "0123456789abcdef".repeat(4);

describe("sb-cloud's results", () => {
  it("takes a push's new data from its summary, never the bytes it read", () => {
    const head =
      '"head":{"generation":9,"snapshot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}';
    const added = (summary: string, more = "") =>
      sbCloudBytesAdded({
        stdout: `{${head}${more},"summary":${summary}}`,
        stdout_cut: false,
      });
    expect(added('{"data_added":1234,"total_bytes_processed":50000000}')).toBe(
      1234,
    );
    // (also if it isn't a save)
    for (const more of [',"skipped_total":3', ',"emptied":true']) {
      expect(added('{"data_added":1234}', more)).toBe(1234);
    }
    for (const none of [
      '{"data_added":0,"total_bytes_processed":50000000}',
      '{"data_added":-1}',
      '{"data_added":"7"}',
      '{"data_added":1.5}',
      "{}",
      "null",
    ]) {
      expect(added(none)).toBe(0);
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
    // only an explicit true says that nothing was new
    for (const unchanged of [true, false, "true", 1, null]) {
      const outcome = classifySbCloudResult({
        exit_code: 0,
        stdout: JSON.stringify({ head: (ok as any).head, unchanged }),
        stderr: "",
      });
      expect(outcome).toEqual(
        unchanged === true ? { ...ok, unchanged: true } : ok,
      );
    }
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

describe("the volume's key file", () => {
  const out = (o: object) => ({ stdout: JSON.stringify(o) });

  it("is passed on only if well-formed: sb-cloud would refuse to run at all", () => {
    expect(sbCloudKeyFileEnv(KEY_FILE)).toEqual({ SBCLOUD_KEY_FILE: KEY_FILE });
    for (const bad of [
      null,
      "",
      "abc",
      KEY_FILE.toUpperCase(),
      `${KEY_FILE};x`,
    ]) {
      expect(sbCloudKeyFileEnv(bad)).toEqual({});
    }
  });

  it("is learned from a command that opened the volume, and only a well-formed one", () => {
    expect(sbCloudKeyFile(out({ key_file: KEY_FILE }))).toBe(KEY_FILE);
    // also when the command then failed: the volume did open
    expect(
      sbCloudKeyFile({
        stdout: `{"ok": true}\n${JSON.stringify({ error: "x", key_file: KEY_FILE })}\n`,
      }),
    ).toBe(KEY_FILE);
    for (const stdout of [
      // an sb-cloud that doesn't report it
      '{"head": null}',
      "",
      "not json",
      "null",
      '{"key_file": null}',
      '{"key_file": 7}',
      `{"key_file": "${KEY_FILE}0"}`,
      `{"key_file": "x; rm -rf /"}`,
    ]) {
      expect(sbCloudKeyFile({ stdout })).toBeUndefined();
    }
    // the volume did not open
    expect(
      sbCloudKeyFile(out({ key_problem: "none-opens", key_file: KEY_FILE })),
    ).toBeUndefined();
    // (a marker counts by being there)
    expect(
      sbCloudKeyFile(out({ key_problem: null, key_file: KEY_FILE })),
    ).toBeUndefined();
  });
});

describe("failures a retry must not hide", () => {
  const run = (exit_code: number, json: object, stderr = "") =>
    classifySbCloudResult({ exit_code, stdout: JSON.stringify(json), stderr });

  it("a volume that doesn't open is a problem of its own, never a new volume", () => {
    for (const problem of ["wrong-password", "none-opens", "not-all-tried"]) {
      const json = { error: "can't open", key_problem: problem, head: null };
      // (stderr that would otherwise read as an expired credential)
      for (const exit_code of [0, 1]) {
        expect(run(exit_code, json, "the token expired")).toEqual({
          kind: "key-problem",
          problem,
        });
      }
      // (these are never tried again, so nothing printed may turn them into that)
      for (const [exit_code, kind] of [
        [2, "bad-arguments"],
        [3, "stale"],
        [5, "head-problem"],
      ] as const) {
        const outcome = run(exit_code, json, "the token expired");
        expect(outcome.kind).toBe(kind);
        expect(sbCloudRetryMayHelp(outcome, 1)).toBe(false);
      }
      expect(run(1, { ...json, head_problem: "x" }).kind).toBe("head-problem");
      for (const exit_code of [0, 1]) {
        expect(
          parseSbCloudHead({ exit_code, stdout: JSON.stringify(json) }),
        ).toEqual({ kind: "unknown" });
      }
    }
    // one this version doesn't know: some failure, and still no new volume
    expect(run(1, { key_problem: "other" }, "no key").kind).toBe("error");
    expect(
      parseSbCloudHead({
        exit_code: 0,
        stdout: '{"head": null, "key_problem": "other"}',
      }),
    ).toEqual({ kind: "unknown" });
  });

  it("a failure without key_problem is just that: not a new volume, not a right password", () => {
    // (an sb-cloud that doesn't report key_problem, with a wrong password)
    const json = { error: "incorrect password", head: null };
    const outcome = run(1, json, "sb-cloud: open: incorrect password");
    expect(outcome).toEqual({
      kind: "error",
      message: "sb-cloud: open: incorrect password",
    });
    expect(pushConfirmed(outcome, undefined)).toBe(false);
    expect(sbCloudRetryMayHelp(outcome, RETRY_MAX_ATTEMPTS)).toBe(false);
    for (const exit_code of [0, 1]) {
      expect(
        parseSbCloudHead({ exit_code, stdout: JSON.stringify(json) }),
      ).toEqual({ kind: "unknown" });
    }
    // it names no key file, so none is learned
    expect(sbCloudKeyFile({ stdout: JSON.stringify(json) })).toBeUndefined();
  });

  it("a refused folder is never a save, whatever the exit code", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    for (const refused of ["empty-folder", "folder-gone"]) {
      for (const exit_code of [0, 1]) {
        const outcome = run(exit_code, { refused, head });
        expect(outcome).toEqual({ kind: refused });
        expect(pushConfirmed(outcome, 8)).toBe(false);
      }
    }
  });

  // everything in a result that speaks against a success, each on its own
  const markers: [object, SbCloudOutcome["kind"]][] = [
    [{ error: "something" }, "error"],
    [{ error: null }, "error"],
    [{ key_problem: "one-we-do-not-know" }, "error"],
    [{ key_problem: "wrong-password" }, "key-problem"],
    [{ refused: "for-a-new-reason" }, "error"],
    [{ refused: "empty-folder" }, "empty-folder"],
    [
      { head_problem: "HEAD names a snapshot that isn't there" },
      "head-problem",
    ],
    [{ credentials_refused: "R2 refused them" }, "error"],
    [{ credentials_refused: null }, "error"],
    [{ incomplete: true }, "error"],
    [{ incomplete: null }, "error"],
    [{ unreadable: [{ path: "a", class: "permission" }] }, "error"],
    [{ unreadable: null }, "error"],
    [{ unreadable: [], unreadable_total: 2 }, "error"],
    [{ unreadable_total: null }, "error"],
    [{ skipped: [{ path: "a", class: "too-large" }] }, "files-skipped"],
    [{ skipped: ["a"], skipped_total: 0 }, "files-skipped"],
    [{ skipped: null }, "files-skipped"],
    [{ skipped_total: 1 }, "files-skipped"],
    [{ skipped_total: null }, "files-skipped"],
    [{ emptied: true }, "emptied"],
    [{ emptied: 1 }, "emptied"],
  ];
  it.each(markers)(
    "%j alone is never a success, with a newer HEAD or none",
    (marker, kind) => {
      for (const head of [{ generation: 9, snapshot: "ab".repeat(32) }, null]) {
        const outcome = run(0, { ...marker, head });
        expect(outcome.kind).toBe(kind);
        expect(pushConfirmed(outcome, 8)).toBe(false);
        expect(pushConfirmed(outcome, undefined)).toBe(false);
        expect(
          parseSbCloudHead({
            exit_code: 0,
            stdout: JSON.stringify({ ...marker, head }),
          }),
        ).toEqual({ kind: "unknown" });
      }
    },
  );

  it("(control) empty lists, zeros and other fields speak against nothing", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    const json = {
      skipped: [],
      skipped_total: 0,
      unreadable: [],
      unreadable_total: 0,
      emptied: false,
      summary: {},
      notes: ["x"],
    };
    expect(pushConfirmed(run(0, { ...json, head }), 8)).toBe(true);
    const parse = (o: object) =>
      parseSbCloudHead({ exit_code: 0, stdout: JSON.stringify(o) });
    expect(parse({ ...json, head })).toEqual({ kind: "head", ...head });
    expect(parse({ ...json, head: null })).toEqual({ kind: "none" });
  });

  it("exit 0 without the whole result is a failure, and isn't tried again", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    const whole = JSON.stringify({ head, indexes: ["cd".repeat(32)] });
    for (const r of [
      { stdout: whole.slice(0, -9), stdout_cut: true },
      { stdout: whole.slice(0, -9) },
      // cut right after a line that is a result by itself
      { stdout: `${whole}\n`, stdout_cut: true },
      { stdout: '{"head": null}\n', stdout_cut: true },
      { stdout: "" },
      { stdout: "[]" },
    ]) {
      const outcome = classifySbCloudResult({ exit_code: 0, stderr: "", ...r });
      expect(outcome).toEqual({ kind: "no-result" });
      expect(pushConfirmed(outcome, undefined)).toBe(false);
      expect(sbCloudRetryMayHelp(outcome, 1)).toBe(false);
      expect(parseSbCloudHead({ exit_code: 0, ...r })).toEqual({
        kind: "unknown",
      });
    }
    expect(
      sbCloudKeyFile({
        stdout: JSON.stringify({ key_file: KEY_FILE }),
        stdout_cut: true,
      }),
    ).toBeUndefined();
    // cut output is never tried again, whatever the exit code; some of those
    // still say more
    for (const [exit_code, kind] of [
      [0, "no-result"],
      [1, "no-result"],
      [-1, "no-result"],
      [128, "no-result"],
      [VM_SECRETS_FAILED_EXIT, "no-result"],
      [2, "bad-arguments"],
      [3, "stale"],
      [5, "head-problem"],
      [FOLDER_REFUSED_EXIT, "folder-refused"],
    ] as const) {
      const outcome = classifySbCloudResult({
        exit_code,
        stdout: whole,
        stdout_cut: true,
        stderr: "sb-cloud: the token expired",
      });
      expect(outcome.kind).toBe(kind);
      expect(sbCloudRetryMayHelp(outcome, 1)).toBe(false);
    }
  });

  it("a failure the result itself reports wins over exit 0", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    for (const failure of [
      { error: "something" },
      { key_problem: "one-we-do-not-know" },
      { refused: "for-a-new-reason" },
      { unreadable: [], unreadable_total: 2 },
    ]) {
      const outcome = run(0, { head, ...failure });
      expect(outcome.kind).toBe("error");
      expect(pushConfirmed(outcome, 8)).toBe(false);
      expect(
        parseSbCloudHead({
          exit_code: 0,
          stdout: JSON.stringify({ ...failure, head: null }),
        }),
      ).toEqual({ kind: "unknown" });
    }
  });

  it("a push that left files out is not a save, though it exits 0 with a newer HEAD", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    const skip = (skipped_total: unknown) => run(0, { head, skipped_total });
    expect(skip(1)).toEqual({ kind: "files-skipped", total: 1, head });
    // a number that makes no sense isn't taken for none, nor is null
    for (const bad of [null, -1, 1.5, "0", "2", true, {}, []]) {
      expect(skip(bad)).toEqual({ kind: "files-skipped", head });
    }
    for (const total of [1, "2"]) {
      expect(pushConfirmed(skip(total), 8)).toBe(false);
    }
    // refused by --fail-on-skip: HEAD is still the earlier one
    expect(run(1, { error: "x", skipped_total: 3, head })).toEqual({
      kind: "files-skipped",
      total: 3,
    });
    // sb-cloud leaves the number out when there are none
    for (const none of [undefined, 0]) {
      expect(pushConfirmed(skip(none), 8)).toBe(true);
    }
  });

  it("an sb-cloud that doesn't know our options has saved nothing, and isn't asked again", () => {
    // what the pinned build (2a7cff2) really prints: no JSON, also with --json
    const outcome = classifySbCloudResult({
      exit_code: 2,
      stdout: "",
      stderr: `error: unexpected argument '--fail-on-skip' found

  tip: to pass '--fail-on-skip' as a value, use '-- --fail-on-skip'

Usage: sb-cloud push --json <DIR>

For more information, try '--help'.
`,
    });
    expect(outcome).toEqual({
      kind: "bad-arguments",
      message: expect.stringContaining("argument '--fail-on-skip' found"),
    });
    expect(pushConfirmed(outcome, 8)).toBe(false);
    expect(sbCloudRetryMayHelp(outcome, 1)).toBe(false);
  });

  it("a problem with HEAD (exit 5) is never a save, an empty volume or a reason to try again", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    const json = { error: "head", head_problem: "HEAD is missing", head };
    const outcome = run(5, json, "sb-cloud: the token expired");
    expect(outcome).toEqual({ kind: "head-problem" });
    expect(pushConfirmed(outcome, 8)).toBe(false);
    expect(sbCloudRetryMayHelp(outcome, 1)).toBe(false);
    expect(
      parseSbCloudHead({
        exit_code: 5,
        stdout: JSON.stringify({ ...json, head: null }),
      }),
    ).toEqual({ kind: "unknown" });
  });

  it("an empty folder saved over a saved one is not a save, though HEAD moved", () => {
    const head = { generation: 9, snapshot: "ab".repeat(32) };
    const outcome = run(0, { emptied: true, head });
    expect(outcome).toEqual({ kind: "emptied", head });
    expect(pushConfirmed(outcome, 8)).toBe(false);
    // (control)
    expect(pushConfirmed(run(0, { emptied: false, head }), 8)).toBe(true);
  });

  it("secrets that couldn't be put on the VM are their own outcome, whatever else was printed", () => {
    const outcome = classifySbCloudResult({
      exit_code: VM_SECRETS_FAILED_EXIT,
      stdout:
        '{"ok": false, "error": "/dev/shm/sb-cloud: mode 755, password=hunter2hunter2"}\n',
      stderr: "sb-cloud: token expired",
    });
    expect(outcome).toEqual({
      kind: "secrets-not-written",
      message: "/dev/shm/sb-cloud: mode 755, password=[redacted]",
    });
    expect(sbCloudRetryMayHelp(outcome, 1)).toBe(true);
    expect(pushConfirmed(outcome, 8)).toBe(false);
    // the writer didn't even start
    expect(
      classifySbCloudResult({
        exit_code: VM_SECRETS_FAILED_EXIT,
        stdout: "",
        stderr: "",
      }),
    ).toEqual({
      kind: "secrets-not-written",
      message: "no result from the secrets writer",
    });
  });

  it("only what may help is tried again, and unfinished key files only a few times", () => {
    const retries = (outcome: SbCloudOutcome) =>
      [1, 2, 3, 4, 100].map((n) => sbCloudRetryMayHelp(outcome, n));
    const never = [false, false, false, false, false];
    for (const outcome of [
      { kind: "key-problem", problem: "wrong-password" },
      { kind: "key-problem", problem: "none-opens" },
      { kind: "empty-folder" },
      { kind: "folder-gone" },
      { kind: "emptied" },
      { kind: "files-skipped", total: 1 },
      { kind: "bad-arguments", message: "x" },
      { kind: "folder-refused", reason: "missing" },
      { kind: "stale" },
      { kind: "head-problem" },
      { kind: "ok" },
    ] as SbCloudOutcome[]) {
      expect(retries(outcome)).toEqual(never);
    }
    expect(NOT_ALL_TRIED_MAX_ATTEMPTS).toBe(3);
    expect(retries({ kind: "key-problem", problem: "not-all-tried" })).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    // others may pass, but nothing is tried forever
    for (const outcome of [
      { kind: "error", message: "x" },
      { kind: "credentials-expired" },
      { kind: "secrets-not-written", message: "x" },
    ] as SbCloudOutcome[]) {
      expect(retries(outcome)).toEqual([true, true, true, true, false]);
    }
    expect(RETRY_MAX_ATTEMPTS).toBe(5);
  });
});

describe("confirming a restore", () => {
  const head = { generation: 9, snapshot: "ab".repeat(32) };
  const other = "cd".repeat(32);
  const confirm = (json: object, r = {}) =>
    confirmSbCloudRestore(
      {
        exit_code: 0,
        stdout: JSON.stringify(json),
        stdout_cut: false,
        stderr: "",
        ...r,
      },
      { volume_id: "vol-1", instance: "vm:g3", head },
    );
  const good = { head, restored: head.snapshot };

  it("needs the expected version, as HEAD and as what was restored", () => {
    const r = confirm({ ...good, head: { ...head, host: "x" } });
    if (r.kind !== "restored") throw new Error(r.kind);
    // what it confirms is kept inside, for this volume and server, and used once
    expect(() => useSbCloudRestored({ ...r.restored })).toThrow(
      "no restore was confirmed",
    );
    expect(useSbCloudRestored(r.restored)).toEqual({
      volume_id: "vol-1",
      instance: "vm:g3",
      ...head,
    });
    expect(() => useSbCloudRestored(r.restored)).toThrow("used already");
    for (const json of [
      { head },
      { restored: head.snapshot },
      { head: null, restored: head.snapshot },
      { head, restored: other },
      { head, restored: head.snapshot.slice(0, 8) },
      { ...good, head: { ...head, generation: 10 } },
      { ...good, head: { ...head, snapshot: other } },
      { ...good, head: { snapshot: head.snapshot } },
    ]) {
      expect(confirm(json)).toEqual({ kind: "other-version" });
    }
  });

  it("is refused if any file is from an older version", () => {
    for (const stale of [
      { stale: [{ path: "a", class: "too-large" }] },
      { stale: null },
      { stale_total: 1 },
      { stale_total: null },
      { stale: [], stale_total: 2 },
      { stale_incomplete: true },
    ]) {
      expect(confirm({ ...good, ...stale })).toEqual({ kind: "stale-files" });
    }
    expect(confirm({ ...good, stale: [], stale_total: 0 }).kind).toBe(
      "restored",
    );
  });

  it("is refused if the pull failed, contradicts itself, or was cut", () => {
    for (const [json, r, kind] of [
      [good, { exit_code: 1 }, "error"],
      [good, { exit_code: 5 }, "head-problem"],
      [good, { stdout_cut: true }, "no-result"],
      [good, { stdout: "" }, "no-result"],
      [{ ...good, error: "x" }, {}, "error"],
      [{ ...good, incomplete: true }, {}, "error"],
    ] as const) {
      expect(confirm(json, r)).toEqual({
        kind: "failed",
        outcome: expect.objectContaining({ kind }),
      });
    }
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

describe("sb-cloud progress", () => {
  it("keeps the latest progress line, skips other output, and carries a partial line over", () => {
    const chunk =
      '{"phase":"plan"}\nwarning: something\n{"phase":"restore","files_done":10,"bytes_done":3100000000,"bytes_total":30000000000,"bytes_per_second":170000000}\n{"phase":"rest';
    const { latest, rest } = parseSbCloudProgress(chunk);
    expect(latest).toMatchObject({
      phase: "restore",
      bytes_done: 3100000000,
      done: false,
    });
    expect(rest).toBe('{"phase":"rest');
    expect(describeSbCloudProgress("Restoring /home", latest!)).toBe(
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
    expect(r).toEqual({
      kind: "error",
      message: "b\nc\nd\ne\nconnect https://x.example/p?[redacted] failed",
    });
    const onlyStdout = classifySbCloudResult({
      exit_code: 1,
      stdout: `oops https://AKID:${CANARY}@h/`,
      stderr: "",
    });
    expect(onlyStdout).toEqual({
      kind: "error",
      message: "sb-cloud failed (exit 1)",
    });
  });

  test("a huge stderr is cut at a line boundary before sanitizing", () => {
    const { message } = classifySbCloudResult({
      exit_code: 1,
      stdout: "",
      stderr: `x https://h/?t=${CANARY}`.repeat(3000) + "\nlast line\n",
    }) as { message: string };
    expect(message).not.toContain(CANARY);
    expect(message.length).toBeLessThanOrEqual(1000);
  });
});

describe("sanitizeSbCloudText on hostile input", () => {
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

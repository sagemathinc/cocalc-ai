import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkProjectExec,
  helperRuntimeUidMode,
  parseProjectExecIdentity,
  PROJECT_EXEC_ENV_FILES,
  PROJECT_EXEC_IDENTITY_PATH,
  PROJECT_EXEC_PATH,
  PROJECT_EXEC_SHA256,
  REAL_PROJECT_EXEC_DEPS,
  type ProjectExecDeps,
} from "./project-exec-gate";
import {
  evaluateOciRuntime,
  ociRuntimeReport,
  resetOciRuntimeScan,
  resetOciRuntimeState,
  setProjectExecChecker,
  type PathFacts,
} from "./oci-runtime";

const SHA = PROJECT_EXEC_SHA256;
const UID = 2000;
const record = (sha = SHA, uid = UID, path = PROJECT_EXEC_PATH) =>
  `v2 cocalc-host ${uid} ${uid} ${path} ${sha}\n`;

describe("the identity record's grammar (shared with bootstrap.py)", () => {
  const cases: { name: string; record: string; valid: boolean }[] = JSON.parse(
    readFileSync(
      join(__dirname, "fixtures", "project-exec-identity-cases.json"),
      "utf8",
    ),
  );

  it("the shared table has valid and invalid cases", () => {
    expect(cases.filter((c) => c.valid).length).toBeGreaterThan(0);
    expect(cases.filter((c) => !c.valid).length).toBeGreaterThan(20);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const parsed = parseProjectExecIdentity(Buffer.from(c.record, "utf8"));
    expect(parsed != null).toBe(c.valid);
  });

  it("returns the fields", () => {
    expect(parseProjectExecIdentity(Buffer.from(record()))).toEqual({
      name: "cocalc-host",
      uid: UID,
      gid: UID,
      path: PROJECT_EXEC_PATH,
      sha256: SHA,
    });
  });
});

// a fake filesystem: path -> facts (and bytes for files)
type Entry = PathFacts & { data?: Buffer; error?: string };
function fs(
  entries: Record<string, Partial<Entry> & { data?: string; error?: string }>,
) {
  const table = new Map<string, Entry>();
  let ino = 1;
  for (const [path, e] of Object.entries(entries)) {
    const data = e.data != null ? Buffer.from(e.data) : undefined;
    table.set(path, {
      type: e.type ?? (data != null ? "file" : "dir"),
      uid: e.uid ?? 0,
      mode: e.mode ?? (data != null ? 0o644 : 0o755),
      identity: {
        dev: "1",
        ino: `${ino++}`,
        size: `${data?.length ?? 0}`,
        mtime: "1",
        ctime: "1",
      },
      data,
      error: e.error,
    });
  }
  const fail = (e?: Entry) => {
    if (e?.error) throw Object.assign(new Error(e.error), { code: e.error });
  };
  const deps: ProjectExecDeps = {
    async lstat(path) {
      const e = table.get(path);
      fail(e);
      return (
        e && { type: e.type, uid: e.uid, mode: e.mode, identity: e.identity }
      );
    },
    async read(path, limit) {
      const e = table.get(path);
      if (e?.data == null || e.type !== "file") throw Error("ENOENT");
      return { data: e.data.subarray(0, limit + 1), identity: e.identity };
    },
    async hash(path) {
      const e = table.get(path);
      if (e?.data == null || e.type !== "file") throw Error("ENOENT");
      const { createHash } = await import("node:crypto");
      return {
        sha256: createHash("sha256").update(e.data).digest("hex"),
        identity: e.identity,
      };
    },
    async envFile(path) {
      const e = table.get(path);
      if (e == null) return null;
      if (e.type !== "file" || e.data == null) return undefined;
      return e.data.toString("utf8");
    },
  };
  return { table, deps };
}

// a helper whose bytes hash to PROJECT_EXEC_SHA256 is the render itself;
// these tests pass the expected digest of whatever bytes they install
import { createHash } from "node:crypto";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const HELPER = "#!/usr/bin/env bash\n# the render\n";
const LIBEXEC = "/usr/local/libexec/cocalc";

function host(over: Record<string, any> = {}, recordText?: string) {
  const expected = sha(HELPER);
  const entries: Record<string, any> = {
    "/": {},
    "/etc": {},
    "/etc/cocalc": {},
    [PROJECT_EXEC_IDENTITY_PATH]: { data: recordText ?? record(expected) },
    "/usr": {},
    "/usr/local": {},
    "/usr/local/libexec": {},
    [LIBEXEC]: {},
    [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o755 },
    // the operator's launcher: never looked at
    "/home": {},
    "/home/ubuntu": { uid: 1000, mode: 0o750 },
    ...over,
  };
  for (const [k, v] of Object.entries(entries))
    if (v == null) delete entries[k];
  return { ...fs(entries), expected };
}

describe("the gate: the record, then the canonical helper", () => {
  const check = (
    h: ReturnType<typeof host>,
    daemonUid = UID,
    daemonGid = UID,
  ) =>
    checkProjectExec({
      deps: h.deps,
      expectedSha256: h.expected,
      daemonUid,
      daemonGid,
    });

  it("ok", async () => {
    expect(await check(host())).toEqual({ ok: true });
  });

  it.each([
    [
      "no /etc/cocalc",
      { "/etc/cocalc": null, [PROJECT_EXEC_IDENTITY_PATH]: null },
      "record-missing",
    ],
    ["no record", { [PROJECT_EXEC_IDENTITY_PATH]: null }, "record-missing"],
    [
      "/etc/cocalc not root's",
      { "/etc/cocalc": { uid: 1000 } },
      "record-unsafe",
    ],
    [
      "/etc/cocalc group-writable",
      { "/etc/cocalc": { mode: 0o775 } },
      "record-unsafe",
    ],
    [
      "/etc/cocalc a symlink",
      { "/etc/cocalc": { type: "symlink" } },
      "record-unsafe",
    ],
    [
      "/etc/cocalc can't be entered",
      { "/etc/cocalc": { error: "EACCES" } },
      "record-unreadable",
    ],
    [
      "the record a symlink",
      { [PROJECT_EXEC_IDENTITY_PATH]: { type: "symlink" } },
      "record-unsafe",
    ],
    [
      "the record not root's",
      { [PROJECT_EXEC_IDENTITY_PATH]: { data: "x", uid: 1000 } },
      "record-unsafe",
    ],
    [
      "the record mode 0600",
      { [PROJECT_EXEC_IDENTITY_PATH]: { data: "x", mode: 0o600 } },
      "record-unsafe",
    ],
    [
      "the record malformed",
      { [PROJECT_EXEC_IDENTITY_PATH]: { data: "v2 cocalc-host\n" } },
      "record-malformed",
    ],
    [
      "/usr/local a symlink",
      { "/usr/local": { type: "symlink" } },
      "path-unsafe",
    ],
    [
      "/usr/local someone else's",
      { "/usr/local": { uid: 1000 } },
      "path-unsafe",
    ],
    [
      "the helper's directory the runtime user's",
      { [LIBEXEC]: { uid: UID } },
      "path-unsafe",
    ],
    [
      "the helper's directory group-writable",
      { [LIBEXEC]: { mode: 0o775 } },
      "path-unsafe",
    ],
    [
      "the helper's directory can't be entered",
      { [LIBEXEC]: { error: "EACCES" } },
      "path-unreadable",
    ],
    [
      "the helper's directory can't be entered (EPERM)",
      { [LIBEXEC]: { error: "EPERM" } },
      "path-unreadable",
    ],
    [
      "another error on a component is unsafe",
      { [LIBEXEC]: { error: "EIO" } },
      "path-unsafe",
    ],
    [
      "no directory",
      { [LIBEXEC]: null, [PROJECT_EXEC_PATH]: null },
      "helper-missing",
    ],
    ["no helper", { [PROJECT_EXEC_PATH]: null }, "helper-missing"],
    [
      "the helper a symlink",
      { [PROJECT_EXEC_PATH]: { type: "symlink" } },
      "helper-unsafe",
    ],
    [
      "the helper the runtime user's",
      { [PROJECT_EXEC_PATH]: { data: HELPER, uid: UID, mode: 0o755 } },
      "helper-unsafe",
    ],
    [
      "the helper the operator's",
      { [PROJECT_EXEC_PATH]: { data: HELPER, uid: 1000, mode: 0o755 } },
      "helper-unsafe",
    ],
    [
      "the helper group-writable",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o775 } },
      "helper-unsafe",
    ],
    [
      "the helper not executable (0644)",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o644 } },
      "helper-unsafe",
    ],
    [
      "the helper 0744",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o744 } },
      "helper-unsafe",
    ],
    [
      "the helper setuid (04755)",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o4755 } },
      "helper-unsafe",
    ],
    [
      "the helper setgid (02755)",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o2755 } },
      "helper-unsafe",
    ],
    [
      "the helper sticky (01755)",
      { [PROJECT_EXEC_PATH]: { data: HELPER, mode: 0o1755 } },
      "helper-unsafe",
    ],
    [
      "the helper an old render",
      { [PROJECT_EXEC_PATH]: { data: "old\n", mode: 0o755 } },
      "sha-mismatch",
    ],
  ])("%s -> %s", async (_name, over, reason) => {
    expect(await check(host(over))).toEqual({ ok: false, reason });
  });

  it("a record from another release (its digest is not this daemon's)", async () => {
    const h = host({}, record("f".repeat(64)));
    expect(await check(h)).toEqual({ ok: false, reason: "record-version" });
  });

  it("a record naming another runtime uid or gid", async () => {
    const h = host();
    for (const [uid, gid] of [
      [UID + 1, UID],
      [UID, UID + 1],
    ])
      expect(await check(h, uid, gid)).toEqual({
        ok: false,
        reason: "record-user",
      });
    for (const ids of [
      { daemonUid: undefined, daemonGid: UID },
      { daemonUid: UID, daemonGid: undefined },
    ])
      expect(
        await checkProjectExec({
          deps: h.deps,
          expectedSha256: h.expected,
          ...ids,
        }),
      ).toEqual({ ok: false, reason: "record-user" });
  });

  it("the operator's home and its launcher are never consulted", async () => {
    // a 0750 home the daemon can't enter, and a stale launcher in it
    const h = host({
      "/home/ubuntu": { uid: 1000, mode: 0o750, error: "EACCES" },
      "/home/ubuntu/cocalc-host/bin/project-exec": { data: "old\n" },
    });
    expect(await check(h)).toEqual({ ok: true });
  });

  it("an unexpected error is unsafe, never ok", async () => {
    const h = host();
    const deps = {
      ...h.deps,
      lstat: async () => {
        throw Error("boom");
      },
    };
    expect(
      await checkProjectExec({
        deps,
        expectedSha256: h.expected,
        daemonUid: UID,
        daemonGid: UID,
      }),
    ).toEqual({
      ok: false,
      reason: "record-unsafe",
    });
  });

  it("the real deps read the real paths (nothing is configurable)", () => {
    expect(PROJECT_EXEC_IDENTITY_PATH).toBe(
      "/etc/cocalc/project-exec-identity",
    );
    expect(PROJECT_EXEC_PATH).toBe("/usr/local/libexec/cocalc/project-exec");
  });
});

// the real filesystem, the real deps: a directory the daemon's uid can't
// enter, as a 0750 home of another user is for it
const asRoot = process.getuid?.() === 0;
(asRoot ? describe.skip : describe)(
  "the gate on a real filesystem (a non-owner, or no search permission)",
  () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "project-exec-gate-"));
    });
    afterEach(() => {
      chmodSync(dir, 0o700);
      for (const sub of ["libexec", "etc"])
        try {
          chmodSync(join(dir, sub), 0o700);
        } catch {}
      rmSync(dir, { recursive: true, force: true });
    });

    // the real deps. Two facts are rewritten so the case can run unprivileged:
    // this test's uid stands in for root (the files can't be root's), and the
    // ancestors of the test directory (/tmp is 1777) are reported safe. Every
    // component under the test directory is the real lstat, open and hash.
    const me = process.getuid!();
    const myGid = process.getgid!();
    const deps = (): ProjectExecDeps => ({
      ...REAL_PROJECT_EXEC_DEPS,
      async lstat(path) {
        if (path !== dir && !path.startsWith(`${dir}/`)) return dirFacts;
        const facts = await REAL_PROJECT_EXEC_DEPS.lstat(path);
        return facts && { ...facts, uid: facts.uid === me ? 0 : facts.uid };
      },
    });

    function install(helperText: string) {
      mkdirSync(join(dir, "etc"), { mode: 0o755 });
      mkdirSync(join(dir, "libexec"), { mode: 0o755 });
      writeFileSync(join(dir, "libexec", "project-exec"), helperText);
      chmodSync(join(dir, "libexec", "project-exec"), 0o755);
      writeFileSync(
        join(dir, "etc", "project-exec-identity"),
        `v2 tester ${me} ${myGid} ${PROJECT_EXEC_PATH} ${sha(HELPER)}\n`,
      );
      chmodSync(join(dir, "etc", "project-exec-identity"), 0o644);
    }
    const check = () =>
      checkProjectExec({
        recordPath: join(dir, "etc", "project-exec-identity"),
        helperPath: join(dir, "libexec", "project-exec"),
        expectedSha256: sha(HELPER),
        daemonUid: me,
        daemonGid: myGid,
        deps: deps(),
      });

    it("ok, then a mutated helper is sha-mismatch", async () => {
      install(HELPER);
      expect(await check()).toEqual({ ok: true });
      writeFileSync(join(dir, "libexec", "project-exec"), "old\n");
      expect(await check()).toEqual({ ok: false, reason: "sha-mismatch" });
    });

    it("a helper directory the daemon can't search is path-unreadable", async () => {
      install(HELPER);
      // 0750 of another owner and 0600 of this one deny the same search
      chmodSync(join(dir, "libexec"), 0o600);
      expect(await check()).toEqual({ ok: false, reason: "path-unreadable" });
    });

    it("a record directory the daemon can't search is record-unreadable", async () => {
      install(HELPER);
      chmodSync(join(dir, "etc"), 0o600);
      expect(await check()).toEqual({ ok: false, reason: "record-unreadable" });
    });
  },
);
const dirFacts: PathFacts = {
  type: "dir",
  uid: 0,
  mode: 0o755,
  identity: { dev: "1", ino: "1", size: "0", mtime: "1", ctime: "1" },
};

describe("the preflight: separate refuses, keep-id reports", () => {
  afterEach(() => {
    resetOciRuntimeState();
    setProjectExecChecker(async () => ({ ok: true }));
  });

  const okFile = {
    async lstat(path: string): Promise<PathFacts> {
      return {
        type: path === "/usr/local/libexec/cocalc/crun" ? "file" : "dir",
        uid: 0,
        mode: 0o755,
        identity: { dev: "1", ino: "1", size: "1", mtime: "1", ctime: "1" },
      };
    },
    async writable() {
      return false as const;
    },
    async hash() {
      const { pinnedCrunSha256 } =
        await import("@cocalc/backend/podman/container-runtime-pins");
      return {
        sha256: pinnedCrunSha256() ?? "",
        identity: { dev: "1", ino: "1", size: "1", mtime: "1", ctime: "1" },
      };
    },
  };

  it("separate: a stale helper refuses with project-exec-stale, and the report names why", async () => {
    resetOciRuntimeScan(true);
    setProjectExecChecker(async () => ({ ok: false, reason: "sha-mismatch" }));
    const reasons = await evaluateOciRuntime({
      mode: "separate",
      deps: okFile,
      env: {},
    });
    expect(reasons).toContain("project-exec-stale");
    expect(ociRuntimeReport()?.project_exec).toEqual({
      status: "stale",
      reason: "sha-mismatch",
    });
  });

  it("separate: an ok helper adds nothing", async () => {
    resetOciRuntimeScan(true);
    setProjectExecChecker(async () => ({ ok: true }));
    const reasons = await evaluateOciRuntime({
      mode: "separate",
      deps: okFile,
      env: {},
    });
    expect(reasons).not.toContain("project-exec-stale");
    expect(ociRuntimeReport()?.project_exec).toEqual({ status: "ok" });
  });

  it("keep-id: reported only, never a reason", async () => {
    setProjectExecChecker(async () => ({
      ok: false,
      reason: "record-missing",
    }));
    expect(await evaluateOciRuntime({ mode: "keep-id" })).toEqual([]);
    expect(ociRuntimeReport()?.project_exec).toEqual({
      status: "stale",
      reason: "record-missing",
    });
  });

  it("a checker that throws is stale (record-unsafe), never ok", async () => {
    resetOciRuntimeScan(true);
    setProjectExecChecker(async () => {
      throw Error("boom");
    });
    const reasons = await evaluateOciRuntime({
      mode: "separate",
      deps: okFile,
      env: {},
    });
    expect(reasons).toContain("project-exec-stale");
    expect(ociRuntimeReport()?.project_exec).toEqual({
      status: "stale",
      reason: "record-unsafe",
    });
  });
});

describe("the mode the helper reads must be the daemon's (mode-source)", () => {
  const [BASE, LOCAL] = PROJECT_EXEC_ENV_FILES;
  const K = "COCALC_PROJECT_RUNTIME_UID_MODE";
  const check = (h: ReturnType<typeof host>, effectiveMode?: any) =>
    checkProjectExec({
      deps: h.deps,
      expectedSha256: h.expected,
      daemonUid: UID,
      daemonGid: UID,
      effectiveMode,
    });

  it("separate, and the files say separate: the rest of the checks decide", async () => {
    expect(
      await check(host({ [LOCAL]: { data: `${K}=separate\n` } }), "separate"),
    ).toEqual({ ok: true });
    expect(
      await check(host({ [BASE]: { data: `${K}=separate\n` } }), "separate"),
    ).toEqual({ ok: true });
  });

  it.each([
    ["no env files (the daemon got separate elsewhere)", {}],
    ["the files say keep-id", { [LOCAL]: { data: `${K}=keep-id\n` } }],
    [
      "local keep-id over base separate",
      {
        [BASE]: { data: `${K}=separate\n` },
        [LOCAL]: { data: `${K}=keep-id\n` },
      },
    ],
    [
      "export prefix (another key for both)",
      { [LOCAL]: { data: `export ${K}=separate\n` } },
    ],
    ["an unreadable env file", { [LOCAL]: { type: "other" } }],
  ])("separate, %s -> mode-source", async (_name, over) => {
    expect(await check(host(over as any), "separate")).toEqual({
      ok: false,
      reason: "mode-source",
    });
  });

  it("keep-id: not checked (nothing to pin)", async () => {
    expect(await check(host(), "keep-id")).toEqual({ ok: true });
  });

  it("the shared env-file table gives the same mode here as for the daemon and the helper", () => {
    const cases: {
      name: string;
      base: string | null;
      local: string | null;
      mode: string;
    }[] = JSON.parse(
      readFileSync(
        join(
          __dirname,
          "../../server/cloud/bootstrap/project-exec-mode-cases.json",
        ),
        "utf8",
      ),
    );
    for (const c of cases)
      expect([c.name, helperRuntimeUidMode([c.base, c.local])]).toEqual([
        c.name,
        c.mode,
      ]);
  });
});

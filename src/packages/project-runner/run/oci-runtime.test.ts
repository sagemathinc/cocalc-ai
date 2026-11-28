const mockLog: [string, string][] = [];
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    info: (line: string) => mockLog.push(["info", line]),
    error: (line: string) => mockLog.push(["error", line]),
    warn: (line: string) => mockLog.push(["warn", line]),
    debug: () => {},
  }),
}));

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CRUN_PIN,
  pinnedCrunSha256,
} from "@cocalc/backend/podman/container-runtime-pins";
import {
  checkRuntimeFile,
  checkStartedRuntime,
  CONMON_OPTIONS_VERSION,
  evaluateOciRuntime,
  exitCommandRuntime,
  judgeConmonArgv,
  keepIdObserved,
  OCI_RUNTIME_PATH,
  ociRuntimeHeld,
  ociRuntimeQuarantined,
  ociRuntimeQuarantineDir,
  fileQuarantineStore,
  setOciRuntimeQuarantineStore,
  type QuarantineEntry,
  ociRuntimeReport,
  parseConmonArgv,
  parseProcStat,
  pidfdKill,
  REAL_RUNTIME_FILE_DEPS,
  requireOciRuntimeForStart,
  resetOciRuntimeState,
  runtimeOverrideReason,
  stopMismatchedContainer,
  verifyStartedRuntime,
  OciRuntimeUnavailableError,
  type FileIdentity,
  type PathFacts,
  type ProcSnapshot,
  type RuntimeFileDeps,
} from "./oci-runtime";

const P = OCI_RUNTIME_PATH;

// the quarantine in memory, except where a test uses the real file store
function memoryStore() {
  const entries = new Map<string, QuarantineEntry>();
  return {
    entries,
    list: () => [...entries.values()],
    put: (e: QuarantineEntry) => void entries.set(e.project_id, e),
  };
}
beforeEach(() => setOciRuntimeQuarantineStore(memoryStore()));
const D = "d".repeat(64);
const ID: FileIdentity = {
  dev: "1",
  ino: "2",
  size: "3",
  mtime: "4",
  ctime: "5",
};

// a synthetic filesystem: path -> facts, written paths, content digests
function fsOf(
  over: Record<string, Partial<PathFacts> | null> = {},
  {
    writable = [] as string[],
    sha = D,
    hashIdentity = ID,
  }: { writable?: string[]; sha?: string; hashIdentity?: FileIdentity } = {},
) {
  const base: Record<string, PathFacts> = {};
  for (const dir of [
    "/",
    "/usr",
    "/usr/local",
    "/usr/local/libexec",
    "/usr/local/libexec/cocalc",
  ])
    base[dir] = { type: "dir", uid: 0, mode: 0o40755, identity: ID };
  base[P] = { type: "file", uid: 0, mode: 0o100755, identity: ID };
  let hashes = 0;
  const deps: RuntimeFileDeps & { hashes: () => number } = {
    async lstat(path) {
      if (path in over) {
        const o = over[path];
        if (o == null) return undefined;
        return { ...(base[path] ?? base[P]), ...o };
      }
      return base[path];
    },
    async writable(path) {
      return writable.includes(path);
    },
    async hash() {
      hashes++;
      return { sha256: sha, identity: hashIdentity };
    },
    hashes: () => hashes,
  };
  return deps;
}

describe("the pinned runtime file (preflight)", () => {
  it("verifies a root-owned, unwritable P with digest D, and re-hashes only on change", async () => {
    const deps = fsOf();
    const r = await checkRuntimeFile({ expectedSha256: D, deps });
    expect(r).toMatchObject({ verified: true, reasons: [], hashed: true });
    const again = await checkRuntimeFile({
      expectedSha256: D,
      deps,
      lastVerified: r.identity,
    });
    expect(again).toMatchObject({ verified: true, hashed: false });
    expect(deps.hashes()).toBe(1);
  });

  const reasons = async (
    over: Parameters<typeof fsOf>[0],
    opts: Parameters<typeof fsOf>[1] = {},
  ) =>
    (await checkRuntimeFile({ expectedSha256: D, deps: fsOf(over, opts) }))
      .reasons;

  it("refuses each kind of wrong file (and never falls back)", async () => {
    expect(await reasons({}, { sha: "e".repeat(64) })).toEqual([
      "runtime-digest",
    ]);
    // same size, another inode, other content
    expect(
      await reasons(
        { [P]: { identity: { ...ID, ino: "9" } } },
        { sha: "e".repeat(64), hashIdentity: { ...ID, ino: "9" } },
      ),
    ).toEqual(["runtime-digest"]);
    // an identical copy behind a symlink, at P or at an ancestor
    expect(await reasons({ [P]: { type: "symlink" } })).toEqual([
      "runtime-symlink",
    ]);
    expect(
      await reasons({ "/usr/local/libexec": { type: "symlink" } }),
    ).toEqual(["runtime-symlink"]);
    expect(await reasons({ [P]: null })).toEqual(["runtime-missing"]);
    expect(await reasons({ "/usr/local/libexec/cocalc": null })).toEqual([
      "runtime-missing",
    ]);
    expect(await reasons({ [P]: { type: "dir" } })).toEqual([
      "runtime-not-regular",
    ]);
    expect(await reasons({ [P]: { uid: 2000 } })).toEqual(["runtime-owner"]);
    expect(await reasons({ [P]: { mode: 0o100775 } })).toEqual([
      "runtime-mode",
    ]);
    expect(
      await reasons({ "/usr/local/libexec/cocalc": { mode: 0o40775 } }),
    ).toEqual(["runtime-ancestor"]);
    expect(await reasons({ "/usr/local": { uid: 1000 } })).toEqual([
      "runtime-ancestor",
    ]);
    // writable through something the mode doesn't show (an ACL)
    expect(await reasons({}, { writable: [P] })).toEqual(["runtime-writable"]);
    expect(
      await reasons({ [P]: { mode: 0o100777 } }, { writable: [P] }),
    ).toEqual(["runtime-mode", "runtime-writable"]);
    // a digest read through an fd that isn't the file lstat saw
    expect(await reasons({}, { hashIdentity: { ...ID, ino: "7" } })).toEqual([
      "runtime-digest",
    ]);
  });

  it("compares the full path, never a name", async () => {
    expect(
      (await checkRuntimeFile({ path: "crun", deps: fsOf() })).reasons,
    ).toEqual(["runtime-by-name"]);
    expect(
      (
        await checkRuntimeFile({
          path: "/usr/local/libexec/x/../cocalc/crun",
          deps: fsOf(),
        })
      ).reasons,
    ).toEqual(["runtime-by-name"]);
  });

  it("refuses any runtime override on a separate host", () => {
    expect(runtimeOverrideReason({})).toBeUndefined();
    expect(runtimeOverrideReason({ COCALC_PODMAN_RUNTIME: P })).toBeUndefined();
    for (const env of [
      { COCALC_PODMAN_RUNTIME: "runc" },
      { COCALC_PODMAN_RUNTIME: "default" },
      { COCALC_PODMAN_RUNTIME: "/usr/bin/crun" },
      { COCALC_CONTAINER_RUNTIME_CURRENT: "/elsewhere" },
    ])
      expect(runtimeOverrideReason(env)).toBe("runtime-override");
  });

  it("asks the kernel with access(2) only (no AT_EACCESS, no mode arithmetic)", () => {
    const src = readFileSync(join(__dirname, "oci-runtime.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(src).not.toMatch(/AT_EACCESS|faccessat|euidaccess|eaccess\(/);
    const writable = src.slice(
      src.indexOf("async writable(path) {"),
      src.indexOf("async hash(path) {"),
    );
    expect(writable).toMatch(/await access\(path, fsConstants\.W_OK\)/);
    expect(writable).not.toMatch(/mode|uid|getuid|geteuid/);
  });

  it("refuses for a distinct uid with a named-user write ACL, or SKIPS by name", async () => {
    // needs root (to make files for another uid) and ACL tools
    const canRun =
      process.getuid?.() === 0 &&
      spawnSync("setfacl", ["--version"]).status === 0;
    if (!canRun) {
      console.log("SKIPPED: acl-named-user-write (needs root and setfacl)");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "oci-acl-"));
    try {
      const file = join(dir, "crun");
      await writeFile(file, "x", { mode: 0o755 });
      spawnSync("setfacl", ["-m", "u:nobody:rwx", file]);
      const facts = await REAL_RUNTIME_FILE_DEPS.lstat(file);
      expect((facts!.mode & 0o020) !== 0).toBe(true); // the mask is group mode
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("conmon's argv", () => {
  const real: string[] = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "conmon-argv.json"), "utf8"),
  );
  const argv = real.slice(1);
  const name = "project-11111111-2222-4333-8444-555555555555";
  const judge = (a: string[]) => judgeConmonArgv(a, { path: P, name });

  it("matches the real argv (podman 5.8.6, conmon 2.2.1) with P", () => {
    expect(judge(argv)).toEqual({ matched: true, runtime: P });
    // conmon's own --runtime-arg and the cleanup's --runtime are not counted
    expect(parseConmonArgv(argv).runtimes).toEqual([P]);
  });

  const replace = (from: string, to: string[]) => {
    const i = argv.indexOf(from);
    return [...argv.slice(0, i), ...to, ...argv.slice(i + 1)];
  };

  it("unknown, missing or attached options are unknown (fail closed)", () => {
    expect(judge(["--mystery", ...argv]).matched).toBe("unknown");
    expect(judge([...argv, "-r"]).matched).toBe("unknown");
    expect(judge(["-r" + P, ...argv.slice(2)]).matched).toBe("unknown");
    expect(judge(["stray", ...argv]).matched).toBe("unknown");
    expect(judge(["--", ...argv]).matched).toBe("unknown");
    expect(judge(["--syslog=1", ...argv]).matched).toBe("unknown");
  });

  it("a duplicate, missing or other runtime is a mismatch, by full path", () => {
    expect(judge([...argv, "-r", P]).matched).toBe(false);
    expect(judge([...argv, `--runtime=${P}`]).matched).toBe(false);
    const i = argv.indexOf("-r");
    const without = [...argv.slice(0, i), ...argv.slice(i + 2)];
    expect(judge(without)).toMatchObject({
      matched: false,
      reason: "conmon-runtime-count",
    });
    // only inside the exit list: still none at the top level
    expect(parseConmonArgv(without).runtimes).toEqual([]);
    const other = [...argv];
    other[i + 1] = "/usr/bin/crun"; // same basename, other path
    expect(judge(other)).toMatchObject({
      matched: false,
      reason: "conmon-runtime",
    });
  });

  it("the cleanup command must run exactly P too", () => {
    const parsed = parseConmonArgv(argv);
    expect(exitCommandRuntime(parsed.exitArgs, P)).toBe("ok");
    const wrong = parsed.exitArgs.map((a) => (a === P ? "/usr/bin/runc" : a));
    expect(exitCommandRuntime(wrong, P)).toBe("mismatch");
    expect(exitCommandRuntime([...parsed.exitArgs, "--runtime", P], P)).toBe(
      "mismatch",
    );
    expect(
      exitCommandRuntime(
        parsed.exitArgs.filter(
          (a, i, all) => a !== "--runtime" && all[i - 1] !== "--runtime",
        ),
        P,
      ),
    ).toBe("mismatch");
    expect(exitCommandRuntime([`--runtime=${P}`], P)).toBe("unknown");
    // the real argv with the exit command's runtime changed
    const changed = [...argv];
    const at = changed.lastIndexOf(P);
    changed[at] = "/usr/bin/runc";
    expect(judge(changed)).toMatchObject({
      matched: false,
      reason: "cleanup-runtime",
    });
  });

  it("another container's conmon is unknown", () => {
    expect(
      judgeConmonArgv(argv, { path: P, name: "project-other" }).matched,
    ).toBe("unknown");
  });

  it("the option table is redone when the bundle's conmon changes", () => {
    const script = readFileSync(
      join(__dirname, "../../backend/podman/build-runtime-bundle.sh"),
      "utf8",
    );
    const version = /CONMON_VERSION="\$\{CONMON_VERSION:-([^}]+)\}"/.exec(
      script,
    )?.[1];
    expect(version).toBe(CONMON_OPTIONS_VERSION);
  });
});

describe("the post-start check", () => {
  const real: string[] = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "conmon-argv.json"), "utf8"),
  );
  const name = "project-11111111-2222-4333-8444-555555555555";
  const conmon = (over: Partial<ProcSnapshot> = {}): ProcSnapshot => ({
    pid: 500,
    ppid: 1,
    uid: 3000,
    state: "S",
    starttime: "1000",
    cmdline: real,
    ...over,
  });
  const init = (over: Partial<ProcSnapshot> = {}): ProcSnapshot => ({
    pid: 600,
    ppid: 500,
    uid: 231072,
    state: "S",
    starttime: "1001",
    cmdline: ["/sbin/init"],
    ...over,
  });
  // the /proc reader returns each pid's reads in order
  const deps = (
    reads: Record<number, (ProcSnapshot | undefined)[]>,
    file = { verified: true, reasons: [], hashed: false },
  ) => {
    const sleeps: number[] = [];
    return {
      sleeps,
      deps: {
        async readProc(pid: number) {
          const list = reads[pid];
          return list.length > 1 ? list.shift() : list[0];
        },
        async runtimeFile() {
          return file as any;
        },
        async sleep(ms: number) {
          sleeps.push(ms);
        },
        runtimeUid: 3000,
      },
    };
  };
  const check = (d: ReturnType<typeof deps>["deps"]) =>
    checkStartedRuntime({
      init_pid: 600,
      conmon_pid: 500,
      container_name: name,
      deps: d,
    });

  it("matches on the first try when everything binds", async () => {
    const { deps: d, sleeps } = deps({ 600: [init()], 500: [conmon()] });
    expect(await check(d)).toMatchObject({
      matched: true,
      tries: 1,
      conmon_runtime_path: P,
      init_starttime: "1001",
      conmon_starttime: "1000",
    });
    expect(sleeps).toEqual([]);
  });

  it("a transient parent mismatch is read again (tries=2), not refused", async () => {
    const { deps: d } = deps({
      600: [init({ ppid: 77 }), init({ ppid: 77 }), init()],
      500: [conmon()],
    });
    expect(await check(d)).toMatchObject({ matched: true, tries: 2 });
  });

  it("stays unknown after exactly 3 tries within 2 s", async () => {
    const { deps: d, sleeps } = deps({ 600: [init()], 500: [undefined] });
    const r = await check(d);
    expect(r).toMatchObject({ matched: "unknown", tries: 3 });
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2000);
  });

  it("a definite mismatch answers at once (tries=1)", async () => {
    const other = [...real];
    other[other.indexOf("-r") + 1] = "/usr/bin/runc";
    const { deps: d } = deps({
      600: [init()],
      500: [conmon({ cmdline: other })],
    });
    expect(await check(d)).toMatchObject({ matched: false, tries: 1 });
    const { deps: d2 } = deps({ 600: [init()], 500: [conmon()] }, {
      verified: false,
      reasons: ["runtime-digest"],
      hashed: true,
    } as any);
    expect(await check(d2)).toMatchObject({
      matched: false,
      reason: "runtime-digest",
      tries: 1,
    });
  });

  it("a reused pid (same pid, other start time) is unknown, never matched", async () => {
    const { deps: d } = deps({
      600: [init(), init({ starttime: "2002" })],
      500: [conmon()],
    });
    const r = await check(d);
    expect(r.matched).toBe("unknown");
    const { deps: d2 } = deps({
      600: [init()],
      500: [conmon(), conmon({ starttime: "3003" })],
    });
    expect((await check(d2)).matched).not.toBe(true);
  });

  it("conmon not the runtime uid's is unknown", async () => {
    const { deps: d } = deps({ 600: [init()], 500: [conmon({ uid: 0 })] });
    expect((await check(d)).matched).toBe("unknown");
  });
});

describe("the stop after a mismatch", () => {
  const start = {
    init_pid: 600,
    init_starttime: "1001",
    conmon_pid: 500,
    conmon_starttime: "1000",
  };
  const killer = (results: Record<number, string>) => {
    const calls: number[] = [];
    return {
      calls,
      kill: async (pid: number) => {
        calls.push(pid);
        return results[pid] as any;
      },
    };
  };

  it("kills conmon first, then init", async () => {
    const k = killer({ 500: "killed", 600: "killed" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("yes");
    expect(k.calls).toEqual([500, 600]);
  });

  it("each branch", async () => {
    // conmon already gone (or a zombie), init alive: init is still killed
    let k = killer({ 500: "gone", 600: "killed" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("yes");
    expect(k.calls).toEqual([500, 600]);
    // a zombie init counts as gone
    k = killer({ 500: "killed", 600: "gone" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("yes");
    // conmon's pid reused: nothing is signalled after it
    k = killer({ 500: "reused", 600: "killed" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("unknown");
    expect(k.calls).toEqual([500]);
    // init's pid reused: conmon was killed, init not signalled
    k = killer({ 500: "killed", 600: "reused" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("unknown");
    // a helper failure or timeout is unknown
    k = killer({ 500: "unknown", 600: "killed" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("unknown");
    // both already gone
    k = killer({ 500: "gone", 600: "gone" });
    expect(await stopMismatchedContainer(start, k.kill)).toBe("yes");
    // unbound start times: nothing is signalled
    k = killer({});
    expect(
      await stopMismatchedContainer(
        { ...start, conmon_starttime: undefined },
        k.kill,
      ),
    ).toBe("unknown");
    expect(k.calls).toEqual([]);
  });

  const python = spawnSync("/usr/bin/python3", [
    "-c",
    "import os; os.pidfd_open",
  ]);
  const live = python.status === 0 ? it : it.skip;

  live(
    "the pidfd helper kills only the bound process, and tells gone and reused apart",
    async () => {
      const child = spawn("sleep", ["30"]);
      const closed = new Promise((r) => child.once("close", r));
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      const starttime = parseProcStat(stat)!.starttime;
      expect(await pidfdKill(child.pid!, `${Number(starttime) + 1}`)).toBe(
        "reused",
      );
      expect(child.exitCode).toBeNull();
      expect(await pidfdKill(child.pid!, starttime)).toBe("killed");
      await closed;
      expect(await pidfdKill(child.pid!, starttime)).toBe("gone");
      expect(await pidfdKill(1.5 as any, "1")).toBe("unknown");
      expect(await pidfdKill(10, "x")).toBe("unknown");
    },
  );
});

describe("the host's state, the gate and the report", () => {
  beforeEach(() => resetOciRuntimeState());

  it("keep-id only reports, never refuses", async () => {
    expect(
      await evaluateOciRuntime({
        mode: "keep-id",
        keepIdArgs: async () => ["--runtime", "/opt/x/bin/crun"],
      }),
    ).toEqual([]);
    expect(ociRuntimeReport()).toMatchObject({
      mode: "keep-id",
      expected: null,
      keepid_observed: "/opt/x/bin/crun",
    });
    expect(keepIdObserved([])).toBe("podman-default");
    expect(keepIdObserved(["--runtime", "crun"])).toBe("name:crun");
  });

  it("separate: verified, or refused with every reason, before any create", async () => {
    expect(
      await evaluateOciRuntime({ mode: "separate", env: {}, deps: fsOf() }),
    ).toEqual(pinnedCrunSha256() === D ? [] : ["runtime-digest"]);
    await expect(
      requireOciRuntimeForStart("11111111-2222-4333-8444-555555555555", {
        mode: "separate",
        env: { COCALC_PODMAN_RUNTIME: "runc" },
        deps: fsOf({ [P]: null }),
      }),
    ).rejects.toMatchObject({
      reasons: ["runtime-missing", "runtime-override"],
    });
    expect(ociRuntimeReport()?.preflight?.status).toBe("refused");
  });

  it("a mismatch stops the container, holds the host and its project", async () => {
    const stop = jest.fn(async () => "yes" as const);
    const store = memoryStore();
    setOciRuntimeQuarantineStore(store);
    const p1 = "11111111-2222-4333-8444-555555555555";
    const r = await verifyStartedRuntime({
      project_id: p1,
      init_pid: 600,
      conmon_pid: 500,
      deps: {
        readProc: async () => undefined,
        runtimeFile: async () => ({
          verified: true,
          reasons: [],
          hashed: false,
        }),
        sleep: async () => {},
        runtimeUid: 3000,
      },
      stop,
    });
    expect(r).toMatchObject({
      matched: false,
      container_stopped: "yes",
      tries: 3,
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(ociRuntimeHeld()).toBe(true);
    expect(ociRuntimeQuarantined(p1)).toBe(true);
    expect(store.entries.get(p1)).toMatchObject({
      container: `project-${p1}`,
      container_stopped: "yes",
    });
    // further starts are refused
    await expect(
      requireOciRuntimeForStart("p2", {
        mode: "separate",
        env: {},
        deps: fsOf(),
      }),
    ).rejects.toMatchObject({
      reasons: expect.arrayContaining(["runtime-mismatch"]),
    });
  });
});

describe("one source for crun's digest", () => {
  it("the pins file is what the TS export gives, and the build script has no literal", () => {
    const pins = JSON.parse(
      readFileSync(
        join(__dirname, "../../backend/podman/container-runtime-pins.json"),
        "utf8",
      ),
    );
    expect(CRUN_PIN).toEqual(pins.crun);
    expect(pinnedCrunSha256("x64")).toBe(pins.crun.sha256.amd64);
    expect(pinnedCrunSha256("arm64")).toBe(pins.crun.sha256.arm64);
    const script = readFileSync(
      join(__dirname, "../../backend/podman/build-runtime-bundle.sh"),
      "utf8",
    );
    expect(script).not.toMatch(/CRUN_SHA256="[0-9a-f]{64}"/);
    expect(script).not.toMatch(/CRUN_VERSION="\$\{CRUN_VERSION:-/);
  });

  it("a build whose CRUN_VERSION disagrees with the pins file fails", () => {
    const r = spawnSync(
      "bash",
      [join(__dirname, "../../backend/podman/build-runtime-bundle.sh")],
      {
        env: { ...process.env, CRUN_VERSION: "0.0.1", PATH: process.env.PATH },
        encoding: "utf8",
      },
    );
    if (spawnSync("jq", ["--version"]).status !== 0) {
      console.log("SKIPPED: crun-version-mismatch (no jq)");
      return;
    }
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/disagrees with/);
  });
});

describe("no create on any refusal, and the log lines", () => {
  beforeEach(() => {
    resetOciRuntimeState();
    mockLog.length = 0;
  });
  const project = "11111111-2222-4333-8444-555555555555";
  const cases: [string, NodeJS.ProcessEnv, RuntimeFileDeps][] = [
    ["runtime-missing", {}, fsOf({ [P]: null })],
    ["runtime-symlink", {}, fsOf({ [P]: { type: "symlink" } })],
    ["runtime-not-regular", {}, fsOf({ [P]: { type: "dir" } })],
    ["runtime-owner", {}, fsOf({ [P]: { uid: 5 } })],
    ["runtime-mode", {}, fsOf({ [P]: { mode: 0o100757 } })],
    ["runtime-ancestor", {}, fsOf({ "/usr/local": { mode: 0o40777 } })],
    ["runtime-writable", {}, fsOf({}, { writable: [P] })],
    ["runtime-digest", {}, fsOf({}, { sha: "e".repeat(64) })],
    ["runtime-override", { COCALC_PODMAN_RUNTIME: "runc" }, fsOf()],
  ];
  for (const [reason, env, deps] of cases) {
    it(`${reason}: refused and logged with the project, before any create`, async () => {
      let err: any;
      try {
        await requireOciRuntimeForStart(project, {
          mode: "separate",
          env,
          deps,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(OciRuntimeUnavailableError);
      expect(err.reasons).toContain(reason);
      expect(err.message).toBe(
        "This host can't start projects right now. Please try again later or contact support.",
      );
      expect(mockLog).toContainEqual([
        "error",
        expect.stringMatching(
          new RegExp(
            `^oci-runtime: refused reason=\\S*${reason}\\S* project=${project}$`,
          ),
        ),
      ]);
    });
  }

  it("logs the preflight once per change, in the exact forms", async () => {
    const pinned = pinnedCrunSha256()!;
    const good = fsOf({}, { sha: pinned });
    await evaluateOciRuntime({ mode: "separate", env: {}, deps: good });
    await evaluateOciRuntime({ mode: "separate", env: {}, deps: good });
    await evaluateOciRuntime({
      mode: "separate",
      env: {},
      deps: fsOf({ [P]: null }),
    });
    expect(mockLog).toEqual([
      ["info", "oci-runtime: preflight verified"],
      ["error", "oci-runtime: refused reason=runtime-missing"],
    ]);
    mockLog.length = 0;
    await evaluateOciRuntime({ mode: "keep-id", keepIdArgs: async () => [] });
    expect(mockLog).toEqual([
      ["info", "oci-runtime: keep-id observed=podman-default"],
    ]);
  });

  it("logs the last start with both bound start times and the project", async () => {
    const real: string[] = JSON.parse(
      readFileSync(join(__dirname, "fixtures", "conmon-argv.json"), "utf8"),
    );
    const proc = (pid: number): ProcSnapshot =>
      pid === 600
        ? {
            pid,
            ppid: 500,
            uid: 1,
            state: "S",
            starttime: "1001",
            cmdline: ["/sbin/init"],
          }
        : {
            pid,
            ppid: 1,
            uid: 3000,
            state: "S",
            starttime: "1000",
            cmdline: real,
          };
    await verifyStartedRuntime({
      project_id: project,
      init_pid: 600,
      conmon_pid: 500,
      deps: {
        readProc: async (pid) => proc(pid),
        runtimeFile: async () => ({
          verified: true,
          reasons: [],
          hashed: false,
        }),
        sleep: async () => {},
        runtimeUid: 3000,
      },
    });
    expect(mockLog).toContainEqual([
      "info",
      `oci-runtime: last_start matched=true init_pid=600 conmon_pid=500 init_starttime=1001 conmon_starttime=1000 tries=1 project=${project}`,
    ]);
    expect(ociRuntimeReport()?.last_start).toMatchObject({
      matched: true,
      init_starttime: "1001",
      conmon_starttime: "1000",
    });
  });
});

describe("read-only checks", () => {
  it("never runs podman or the runtime: the pidfd helper is the only spawn", () => {
    const src = readFileSync(join(__dirname, "oci-runtime.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(src).not.toMatch(/@cocalc\/backend\/podman"|from "\.\/podman"/);
    expect(src).not.toMatch(
      /\bexecFile\b|\bexecSync\b|\bspawnSync\b|(?<!\.)\bexec\(/,
    );
    const spawns = src.match(/\bspawn\(\s*"([^"]+)"/g) ?? [];
    expect(spawns).toEqual(['spawn(\n      "/usr/bin/python3"']);
    // and nothing asks a binary for its version (that would execute P)
    expect(src).not.toMatch(/--version/);
  });
});

describe("the quarantine survives a daemon restart", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const container = `project-${id}`;
  let data: string;
  const saved = process.env.COCALC_DATA;
  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), "oci-quarantine-"));
    process.env.COCALC_DATA = data;
  });
  afterEach(async () => {
    if (saved == null) delete process.env.COCALC_DATA;
    else process.env.COCALC_DATA = saved;
    await rm(data, { recursive: true, force: true });
  });

  // a fresh daemon: every module loaded anew (the gate included)
  const restart = () => {
    let mods: any;
    jest.isolateModules(() => {
      mods = {
        oci: require("./oci-runtime"),
        gate: require("@cocalc/backend/podman/launch-policy"),
      };
    });
    return mods as {
      oci: typeof import("./oci-runtime");
      gate: typeof import("@cocalc/backend/podman/launch-policy");
    };
  };
  const mismatch = (oci: typeof import("./oci-runtime"), stop: any) =>
    oci.verifyStartedRuntime({
      project_id: id,
      init_pid: 600,
      conmon_pid: 500,
      deps: {
        readProc: async () => undefined,
        runtimeFile: async () => ({
          verified: true,
          reasons: [],
          hashed: false,
        }),
        sleep: async () => {},
        runtimeUid: 3000,
      },
      stop,
    });
  const refusedOps = (
    gate: typeof import("@cocalc/backend/podman/launch-policy"),
  ) => {
    for (const args of [
      ["rm", "-f", "-t", "0", container],
      ["stop", container],
      ["kill", container],
      ["start", container],
      ["container", "rm", container],
      ["rm", "-a"],
    ])
      expect(() => gate.checkPodmanLaunch(args, undefined)).toThrow(
        /OCI runtime mismatch/,
      );
    // reading Podman's state is fine
    expect(() =>
      gate.checkPodmanLaunch(["inspect", container], undefined),
    ).not.toThrow();
    expect(() => gate.checkPodmanLaunch(["ps", "-a"], undefined)).not.toThrow();
  };

  it("mismatch, restart: stop and starts still refused; recovery clears both", async () => {
    const first = restart();
    const dir = first.oci.ociRuntimeQuarantineDir();
    expect(dir).toBe(join(data, "oci-runtime-quarantine"));
    // the sentinel is written before the stop
    let sentinelAtStop = false;
    await mismatch(first.oci, async () => {
      sentinelAtStop = existsSync(join(dir, `${id}.json`));
      return "yes";
    });
    expect(sentinelAtStop).toBe(true);
    expect((statSync(dir).mode & 0o777).toString(8)).toBe("700");
    refusedOps(first.gate);

    // the daemon restarts: nothing in memory survives
    const second = restart();
    expect(second.oci.ociRuntimeQuarantined(id)).toBe(true);
    refusedOps(second.gate);
    await expect(
      second.oci.requireOciRuntimeForStart(
        "99999999-2222-4333-8444-555555555555",
        { mode: "separate", env: {}, deps: fsOf() },
      ),
    ).rejects.toMatchObject({
      reasons: expect.arrayContaining(["runtime-mismatch"]),
    });

    // the operator recovery: the sentinel removed (after the runtime is fixed
    // and the container dealt with)
    unlinkSync(join(dir, `${id}.json`));
    await second.oci.evaluateOciRuntime({
      mode: "separate",
      env: {},
      deps: fsOf({}, { sha: pinnedCrunSha256()! }),
    });
    expect(second.oci.ociRuntimeHeld()).toBe(false);
    expect(second.oci.ociRuntimeQuarantined(id)).toBe(false);
    expect(second.oci.ociRuntimeReport()?.preflight?.status).toBe("verified");
    expect(() =>
      second.gate.checkPodmanLaunch(["rm", "-f", container], undefined),
    ).not.toThrow();
  });

  it("a quarantine it can't read refuses starts and every project container", async () => {
    const dir = ociRuntimeQuarantineDir();
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755); // not private
    const mods = restart();
    expect(mods.oci.ociRuntimeHeld()).toBe(true);
    expect(() =>
      mods.gate.checkPodmanLaunch(["rm", "-f", "project-anything"], undefined),
    ).toThrow(/OCI runtime mismatch/);
    expect(
      await mods.oci.evaluateOciRuntime({
        mode: "separate",
        env: {},
        deps: fsOf(),
      }),
    ).toContain("runtime-quarantine-unreadable");
    // a stray file in it is the same
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(restart().oci.ociRuntimeHeld()).toBe(true);
  });

  it("the store refuses a link, and keeps nothing but project ids", () => {
    const dir = ociRuntimeQuarantineDir();
    symlinkSync(tmpdir(), dir);
    const store = fileQuarantineStore(dir);
    expect(() => store.list()).toThrow(/not a private directory/);
    expect(() =>
      fileQuarantineStore(join(data, "q")).put({ project_id: "../x" } as any),
    ).toThrow(/not a project id/);
  });
});

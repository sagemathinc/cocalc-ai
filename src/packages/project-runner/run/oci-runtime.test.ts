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
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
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
  accessErrorWritable,
  checkRuntimeFile,
  checkStartedRuntime,
  CONMON_OPTIONS_VERSION,
  evaluateOciRuntime,
  exitCommandRuntime,
  judgeConmonArgv,
  keepIdObserved,
  OCI_RUNTIME_PATH,
  ociRuntimeHeartbeat,
  ociRuntimeHeld,
  ociRuntimeQuarantined,
  ociRuntimeQuarantineDir,
  fileQuarantineStore,
  setOciRuntimeQuarantineStore,
  setProjectExecChecker,
  validQuarantineEntry,
  SEPARATE_UID_ROOT_MARKER,
  type QuarantineEntry,
  ociRuntimeReport,
  parseConmonArgv,
  parseProcStat,
  pidfdKill,
  REAL_RUNTIME_FILE_DEPS,
  requireOciRuntimeForStart,
  resetOciRuntimeState,
  resetOciRuntimeScan,
  markOciRuntimeScanUnknown,
  scanRunningContainers,
  ociRuntimeContainerReason,
  ociRuntimeContainerState,
  STALE_UNKNOWN_EVALUATIONS,
  runtimeOverrideReason,
  stopMismatchedContainer,
  verifyStartedRuntime,
  OciRuntimeUnavailableError,
  type FileIdentity,
  type PathFacts,
  type ProcSnapshot,
  type PostStartDeps,
  type RunningContainer,
  type RuntimeFileDeps,
} from "./oci-runtime";

// project-exec's gate (project-exec-gate.test.ts) reads the host's /etc: here
// it is a stub that passes, unless a test sets another
beforeEach(() => setProjectExecChecker(async () => ({ ok: true })));

const P = OCI_RUNTIME_PATH;

// conmon's argv as captured on a dev host (podman 5.8.6, conmon 2.2.1),
// scrubbed, one token per line (an empty line is an empty token). Its two
// runtime paths (the top-level -r, line 9, and the exit command's --runtime,
// line 84) are the bundle's crun there; here they become P.
const CAPTURED_ARGV = join(
  __dirname,
  "fixtures",
  "conmon-argv-lite1-podman586-scrubbed.txt",
);
function capturedConmonArgv(): string[] {
  const text = readFileSync(CAPTURED_ARGV, "utf8");
  const tokens = text.endsWith("\n")
    ? text.slice(0, -1).split("\n")
    : text.split("\n");
  for (const line of [9, 84]) {
    expect(tokens[line - 1]).toBe(
      "/opt/cocalc/container-runtime/current/bin/crun",
    );
    tokens[line - 1] = P;
  }
  return tokens;
}

// the quarantine in memory, except where a test uses the real file store
function memoryStore() {
  const entries = new Map<string, QuarantineEntry>();
  return {
    entries,
    list: () => [...entries.values()],
    put: (e: QuarantineEntry) => void entries.set(e.project_id, e),
    probe: () => {},
  };
}
beforeEach(async () => {
  setOciRuntimeQuarantineStore(memoryStore());
  // a host whose running containers were judged (none running), unless a
  // test resets it
  resetOciRuntimeScan(true);
});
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

  it("run as root, the writability check is unknown (it answers for the runtime uid only)", async () => {
    const spy = jest.spyOn(process, "getuid").mockReturnValue(0);
    try {
      expect(await REAL_RUNTIME_FILE_DEPS.writable("/")).toBe("unknown");
    } finally {
      spy.mockRestore();
    }
  });

  it("only EACCES, EPERM and EROFS prove a path unwritable; other errors refuse", async () => {
    const err = (code: string) => Object.assign(new Error(code), { code });
    for (const code of ["EACCES", "EPERM", "EROFS"])
      expect(accessErrorWritable(err(code))).toBe(false);
    for (const code of ["EIO", "ENOENT", "ELOOP", "ENOTDIR", "EINVAL"])
      expect(accessErrorWritable(err(code))).toBe("unknown");
    expect(accessErrorWritable(new Error("no code"))).toBe("unknown");
    // in the check: an unknown answer refuses, for P and for an ancestor
    const unknownAt = (where: string) => {
      const deps = fsOf();
      return {
        ...deps,
        writable: async (path: string) =>
          path === where ? ("unknown" as const) : false,
      };
    };
    for (const where of [P, "/usr/local"])
      expect(
        (await checkRuntimeFile({ expectedSha256: D, deps: unknownAt(where) }))
          .reasons,
      ).toEqual(["runtime-writable-unknown"]);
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
    // the one uid fact it may use: a daemon running as root can't answer for
    // the runtime uid, so it says unknown; no euid or mode arithmetic
    const guard = 'if (process.getuid?.() === 0) return "unknown";';
    expect(writable).toContain(guard);
    expect(writable.replace(guard, "")).not.toMatch(/mode|uid|getuid|geteuid/);
  });

  it("a named-user write ACL (mask rwx) is refused, without root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oci-acl-"));
    try {
      const file = join(dir, "crun");
      await writeFile(file, "x", { mode: 0o755 });
      // an access ACL (user::rwx, user:nobody:rwx, group::r-x, mask, other::r-x)
      // set as the owner (no root needed), through python3's os.setxattr
      const setAcl = (mask: number) =>
        spawnSync(
          "/usr/bin/python3",
          [
            "-I",
            "-c",
            `import os,struct,sys
e=[(1,7,0xffffffff),(2,7,65534),(4,5,0xffffffff),(16,int(sys.argv[2]),0xffffffff),(32,5,0xffffffff)]
os.setxattr(sys.argv[1],"system.posix_acl_access",struct.pack("<I",2)+b"".join(struct.pack("<HHI",*x) for x in e))`,
            file,
            `${mask}`,
          ],
          { env: {}, encoding: "utf8" },
        );
      const first = setAcl(7);
      if (first.status !== 0) {
        console.log("SKIPPED: acl-xattr (this filesystem has no POSIX ACLs)");
        return;
      }
      const facts = (await REAL_RUNTIME_FILE_DEPS.lstat(file))!;
      // the mask shows as the group bits: write for someone other than root
      expect(facts.mode & 0o777).toBe(0o775);
      expect(
        (
          await checkRuntimeFile({
            expectedSha256: D,
            deps: fsOf({ [P]: { mode: facts.mode } }),
          })
        ).reasons,
      ).toEqual(["runtime-mode"]);
      // masked to r-x, the named user's write isn't effective, and the mode is clean
      expect(setAcl(5).status).toBe(0);
      const masked = (await REAL_RUNTIME_FILE_DEPS.lstat(file))!;
      expect(masked.mode & 0o777).toBe(0o755);
      expect(
        (
          await checkRuntimeFile({
            expectedSha256: D,
            deps: fsOf({ [P]: { mode: masked.mode } }),
          })
        ).reasons,
      ).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
  const real = capturedConmonArgv();
  const argv = real.slice(1);
  const name = "project-11111111-2222-4333-8444-555555555555";
  const judge = (a: string[]) => judgeConmonArgv(a, { path: P, name });

  it("the fixture is the scrubbed capture, byte for byte", () => {
    const sha = require("node:crypto")
      .createHash("sha256")
      .update(readFileSync(CAPTURED_ARGV))
      .digest("hex");
    expect(sha).toBe(
      "fc0995f1a8c432b6933d94df62ce9e9e0ca9141c976e2232075564125ff0e808",
    );
    expect(real).toHaveLength(100);
  });

  it("a podman flag at a top-level position is unknown", () => {
    expect(judge(["--root", "/x", ...argv]).matched).toBe("unknown");
    expect(judge([...argv, "--storage-driver", "overlay"]).matched).toBe(
      "unknown",
    );
  });

  // A live capture on a separate host (sep-uid-1, podman 5.8.6) of a project
  // created with "--runtime P" and then started by a bare "podman start": -r is
  // P, but the cleanup command carries the bundle's crun, from the start's own
  // configuration. The negative control for passing P on the start too.
  it("a live bare start: -r is P, the cleanup is the bundle's crun, a mismatch", () => {
    const file = join(
      __dirname,
      "fixtures",
      "conmon-argv-sepuid1-bare-start-podman586-scrubbed.txt",
    );
    const bytes = readFileSync(file);
    expect(
      require("node:crypto").createHash("sha256").update(bytes).digest("hex"),
    ).toBe("091e2f282c4cb2b377157d00b31e3a1afec0a18d29b029729393e83a8ad4799b");
    const tokens = `${bytes}`.slice(0, -1).split("\n");
    expect(tokens[8]).toBe(P);
    expect(tokens[83]).toBe("/opt/cocalc/container-runtime/current/bin/crun");
    expect(judge(tokens.slice(1))).toEqual({
      matched: false,
      reason: "cleanup-runtime",
      runtime: P,
    });
  });

  // The same host after the fix: the daemon starts with "--runtime P", and
  // both runtime paths are P. Exec conmons (captured with a direct podman
  // exec, without and with "--runtime P") show the same rule for an exec's
  // cleanup, which is why the wrappers pin exec too.
  const sepuid1 = (name: string, sha: string) => {
    const bytes = readFileSync(
      join(
        __dirname,
        "fixtures",
        `conmon-argv-sepuid1-${name}-podman586-scrubbed.txt`,
      ),
    );
    expect(
      require("node:crypto").createHash("sha256").update(bytes).digest("hex"),
    ).toBe(sha);
    return `${bytes}`.slice(0, -1).split("\n").slice(1);
  };
  const exitArgsOf = (argv: string[]) =>
    argv.flatMap((a, i) => (a === "--exit-command-arg" ? [argv[i + 1]] : []));

  it("a live pinned start matches: -r and the cleanup are both P", () => {
    const argv = sepuid1(
      "pinned-start",
      "2d81afc4ea5f3ef5af26f4e5a10543487013fc8aa822ab8586feab0f0451983a",
    );
    expect(judge(argv)).toEqual({ matched: true, runtime: P });
  });

  it("an exec's cleanup follows the exec's own --runtime too", () => {
    const bare = sepuid1(
      "exec-bare",
      "a3ab8090ffc562b4c50faba6f073e6492383f8ff946bc08ad7d64c916f7680fb",
    );
    const pinned = sepuid1(
      "exec-pinned",
      "207696fd71026db1500e89586d70ba295226381607e7b99e12f1224b6bd48fa4",
    );
    for (const argv of [bare, pinned])
      expect(argv[argv.indexOf("-r") + 1]).toBe(P);
    expect(exitCommandRuntime(exitArgsOf(bare), P)).toBe("mismatch");
    expect(exitCommandRuntime(exitArgsOf(pinned), P)).toBe("ok");
  });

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

  it("--api-version: exactly Podman's stray 1, right after it", () => {
    const rest = argv.slice(argv.indexOf("-c"));
    expect(argv.slice(0, 2)).toEqual(["--api-version", "1"]);
    // adjacent: accepted (the real argv)
    expect(parseConmonArgv(argv).unknown).toBeUndefined();
    // without the stray word: accepted (conmon's own form)
    expect(parseConmonArgv(["--api-version", ...rest]).unknown).toBeUndefined();
    // another value: a stray positional
    expect(parseConmonArgv(["--api-version", "2", ...rest]).unknown).toBe(
      "positional",
    );
    // an attached value
    expect(parseConmonArgv(["--api-version=1", ...rest]).unknown).toBe(
      "value:api-version",
    );
    // a "1" anywhere else
    expect(parseConmonArgv(["1", "--api-version", ...rest]).unknown).toBe(
      "positional",
    );
    expect(parseConmonArgv([...argv, "1"]).unknown).toBe("positional");
    expect(parseConmonArgv(["--api-version", "1", "1", ...rest]).unknown).toBe(
      "positional",
    );
    // a value that reads "--api-version" is a value, not the option
    expect(parseConmonArgv([...rest, "-n", "--api-version", "1"]).unknown).toBe(
      "positional",
    );
    // twice
    expect(
      parseConmonArgv(["--api-version", "1", "--api-version", "1", ...rest])
        .unknown,
    ).toBe("duplicate:api-version");
    for (const a of [
      ["--api-version", "2", ...rest],
      ["--api-version=1", ...rest],
      ["--api-version", "1", "--api-version", "1", ...rest],
    ])
      expect(
        judgeConmonArgv(a, {
          path: P,
          name: "project-11111111-2222-4333-8444-555555555555",
        }).matched,
      ).toBe("unknown");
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
  const real = capturedConmonArgv();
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

describe("the hold is set before the stop", () => {
  beforeEach(() => resetOciRuntimeState());
  const id = "11111111-2222-4333-8444-555555555555";
  const other = "99999999-2222-4333-8444-555555555555";

  it("a concurrent start during the stop is refused", async () => {
    const store = memoryStore();
    setOciRuntimeQuarantineStore(store);
    let finishStop!: (v: "yes") => void;
    let stopStarted!: () => void;
    const inStop = new Promise<void>((r) => (stopStarted = r));
    const verifying = verifyStartedRuntime({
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
      stop: () =>
        new Promise((resolve) => {
          finishStop = resolve;
          stopStarted();
        }),
    });
    await inStop;
    // the stop hasn't finished: another project's start is already refused
    expect(store.entries.has(id)).toBe(true);
    // and the report already says refused, with its reasons
    expect(ociRuntimeReport()).toMatchObject({
      preflight: { status: "refused", reasons: ["runtime-mismatch"] },
      last_start: { matched: false },
      quarantined: [id],
    });
    expect(ociRuntimeReport()?.last_start?.container_stopped).toBeUndefined();
    await expect(
      requireOciRuntimeForStart(other, {
        mode: "separate",
        env: {},
        deps: fsOf({}, { sha: pinnedCrunSha256()! }),
      }),
    ).rejects.toMatchObject({ reasons: ["runtime-mismatch"] });
    finishStop("yes");
    await verifying;
    expect(store.entries.get(id)?.container_stopped).toBe("yes");
  });

  it("the report is refused at once, as the health condition reads it", async () => {
    setOciRuntimeQuarantineStore(memoryStore());
    await verifyStartedRuntime({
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
      stop: async () => "unknown",
    });
    const report = ociRuntimeReport()!;
    expect(report).toMatchObject({
      mode: "separate",
      preflight: { status: "refused", reasons: ["runtime-mismatch"] },
      last_start: { matched: false, container_stopped: "unknown" },
      quarantined: [id],
    });
    expect(Date.now() - Date.parse(report.preflight!.checked_at)).toBeLessThan(
      60_000,
    );
    // the shape server/hosts/host-integrity-health.test.ts feeds the condition
    expect(Object.keys(report).sort()).toEqual([
      "expected",
      "last_start",
      "mode",
      "preflight",
      "quarantined",
    ]);
  });
});

describe("the heartbeat stamp", () => {
  beforeEach(() => resetOciRuntimeState());
  it("is null before the first evaluation, then carries the heartbeat's own time", async () => {
    expect(ociRuntimeHeartbeat(new Date("2026-11-28T10:00:00Z"))).toBeNull();
    await evaluateOciRuntime({ mode: "keep-id", keepIdArgs: async () => [] });
    const t1 = new Date("2026-11-28T10:00:00Z");
    const t2 = new Date("2026-11-28T10:00:30Z");
    expect(ociRuntimeHeartbeat(t1)?.reported_at).toBe(t1.toISOString());
    // a new heartbeat, a new stamp, though nothing was evaluated again
    expect(ociRuntimeHeartbeat(t2)?.reported_at).toBe(t2.toISOString());
    // the stored report itself has no stamp (only the heartbeat adds it)
    expect(ociRuntimeReport()).not.toHaveProperty("reported_at");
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
    const real = capturedConmonArgv();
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
    // its running containers judged (none running)
    mods.oci.resetOciRuntimeScan(true);
    // and its project-exec gate stubbed, as above
    mods.oci.setProjectExecChecker(async () => ({ ok: true }));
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
    writeFileSync(join(data, ".oci-runtime-quarantine.initialized"), "", {
      mode: 0o600,
    });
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
    ).toThrow(/not a valid quarantine entry/);
  });
});

describe("the quarantine store is exact, and a failed write holds the host", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  let data: string;
  const saved = process.env.COCALC_DATA;
  beforeEach(async () => {
    resetOciRuntimeState();
    data = await mkdtemp(join(tmpdir(), "oci-quarantine-"));
    process.env.COCALC_DATA = data;
  });
  afterEach(async () => {
    if (saved == null) delete process.env.COCALC_DATA;
    else process.env.COCALC_DATA = saved;
    await rm(data, { recursive: true, force: true });
  });
  const restart = () => {
    let mods: any;
    jest.isolateModules(() => {
      mods = {
        oci: require("./oci-runtime"),
        gate: require("@cocalc/backend/podman/launch-policy"),
      };
    });
    // its running containers judged (none running)
    mods.oci.resetOciRuntimeScan(true);
    // and its project-exec gate stubbed, as above
    mods.oci.setProjectExecChecker(async () => ({ ok: true }));
    return mods as {
      oci: typeof import("./oci-runtime");
      gate: typeof import("@cocalc/backend/podman/launch-policy");
    };
  };
  const good: QuarantineEntry = {
    project_id: id,
    container: `project-${id}`,
    quarantined_at: "2026-11-28T16:00:00.000Z",
    reason: "conmon-runtime",
    init_pid: 600,
    init_starttime: "1001",
    conmon_pid: 500,
    conmon_starttime: "1000",
    container_stopped: "yes",
  };
  const dir = () => ociRuntimeQuarantineDir();
  const marker = () => join(data, ".oci-runtime-quarantine.initialized");
  // a store as the daemon creates it: the directory and its marker
  const initStore = () => {
    if (!existsSync(dir())) mkdirSync(dir(), { mode: 0o700 });
    if (!existsSync(marker())) writeFileSync(marker(), "", { mode: 0o600 });
  };
  const writeEntry = (name: string, body: unknown) => {
    initStore();
    writeFileSync(
      join(dir(), name),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  };
  const unknownAfterRestart = () => {
    const { oci, gate } = restart();
    expect(oci.ociRuntimeHeld()).toBe(true);
    expect(() =>
      gate.checkPodmanLaunch(["system", "migrate"], undefined),
    ).toThrow(/OCI runtime mismatch/);
    return oci;
  };

  it("a valid sentinel is a durable hold", () => {
    writeEntry(`${id}.json`, good);
    const { oci } = restart();
    expect(oci.ociRuntimeQuarantine()).toEqual([good]);
  });

  it.each([
    ["no container", { ...good, container: undefined }],
    ["another container", { ...good, container: "project-other" }],
    [
      "another project id",
      { ...good, project_id: "99999999-2222-4333-8444-555555555555" },
    ],
    ["a pid that isn't one", { ...good, init_pid: "600" }],
    ["a negative pid", { ...good, conmon_pid: -1 }],
    ["a start time that isn't decimal", { ...good, init_starttime: "10x" }],
    ["an unbounded reason", { ...good, reason: "x".repeat(500) }],
    ["a reason that isn't a token", { ...good, reason: "two words" }],
    ["a bad time", { ...good, quarantined_at: "yesterday" }],
    ["an unknown field", { ...good, note: "hi" }],
    ["an odd stop result", { ...good, container_stopped: "maybe" }],
    ["an array", [good]],
    ["not JSON", "{"],
  ])("a sentinel with %s makes the store unknown", (_what, body) => {
    writeEntry(`${id}.json`, body);
    const oci = unknownAfterRestart();
    expect(oci.ociRuntimeQuarantine()).toEqual([]);
  });

  it("a leftover temp file (a crash mid-write) makes the store unknown", () => {
    writeEntry(`.${id}.123.456.tmp`, good);
    unknownAfterRestart();
  });

  it("a directory that can't be written makes the store unknown at load", () => {
    initStore();
    chmodSync(dir(), 0o500);
    try {
      if (process.getuid?.() === 0) return; // root writes anyway
      const oci = unknownAfterRestart();
      expect(oci.ociRuntimeHeld()).toBe(true);
    } finally {
      chmodSync(dir(), 0o700);
    }
  });

  it("a failed write: the stop still runs, the host is unknown, sticky, and a retry makes it durable", async () => {
    const { oci, gate } = restart();
    let fail = true;
    const real = oci.fileQuarantineStore();
    const flaky = {
      list: () => real.list(),
      probe: () => real.probe(),
      put: (e: QuarantineEntry) => {
        if (fail) throw new Error("EIO");
        real.put(e);
      },
    };
    oci.setOciRuntimeQuarantineStore(flaky);
    mockLog.length = 0;
    let duringStop: any;
    const stop = jest.fn(async () => {
      duringStop = structuredClone(oci.ociRuntimeReport());
      return "yes" as const;
    });
    await oci.verifyStartedRuntime({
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
    expect(stop).toHaveBeenCalledTimes(1);
    // already refused, with both reasons, while the stop ran
    expect(duringStop).toMatchObject({
      preflight: {
        status: "refused",
        reasons: ["hold-not-persisted", "runtime-mismatch"],
      },
      hold_not_persisted: [id],
    });
    expect(duringStop.quarantined).toBeUndefined();
    const report = oci.ociRuntimeReport()!;
    expect(report.preflight?.reasons).toEqual([
      "hold-not-persisted",
      "runtime-mismatch",
    ]);
    expect(report.hold_not_persisted).toEqual([id]);
    expect(report.quarantined).toBeUndefined();
    expect(
      mockLog.some(([, line]) =>
        /CRITICAL: writing the quarantine sentinel failed/.test(line),
      ),
    ).toBe(true);
    expect(mockLog.some(([, line]) => /now written/.test(line))).toBe(false);
    expect(() =>
      gate.checkPodmanLaunch(["rm", "-f", "project-other"], undefined),
    ).toThrow(/OCI runtime mismatch/);
    // listing (which succeeds) and evaluating again don't clear it
    for (let i = 0; i < 2; i++) {
      oci.loadOciRuntimeQuarantine();
      expect(
        await oci.evaluateOciRuntime({
          mode: "separate",
          env: {},
          deps: fsOf({}, { sha: pinnedCrunSha256()! }),
        }),
      ).toEqual(["hold-not-persisted", "runtime-mismatch"]);
      expect(oci.ociRuntimeHeld()).toBe(true);
    }
    // the filesystem recovers: the retry writes the sentinel
    fail = false;
    oci.retryOciRuntimeQuarantineNow();
    expect(existsSync(join(dir(), `${id}.json`))).toBe(true);
    expect(
      await oci.evaluateOciRuntime({
        mode: "separate",
        env: {},
        deps: fsOf({}, { sha: pinnedCrunSha256()! }),
      }),
    ).toEqual(["runtime-mismatch"]);
    expect(oci.ociRuntimeReport()?.quarantined).toEqual([id]);
    expect(oci.ociRuntimeReport()?.hold_not_persisted).toBeUndefined();
    // and a restart keeps the hold
    const after = restart();
    expect(after.oci.ociRuntimeQuarantined(id)).toBe(true);
    expect(after.oci.ociRuntimeQuarantine()[0]).toMatchObject({
      project_id: id,
      container_stopped: "yes",
    });
  });

  it("a fresh host (no marker, no store) starts empty, and creates both", () => {
    const { oci } = restart();
    expect(oci.ociRuntimeHeld()).toBe(false);
    expect((statSync(dir()).mode & 0o777).toString(8)).toBe("700");
    expect(existsSync(join(data, ".oci-runtime-quarantine.initialized"))).toBe(
      true,
    );
    // and the next start of the daemon is still clear
    expect(restart().oci.ociRuntimeHeld()).toBe(false);
  });

  it("a deleted store (with holds in it) is unknown after a restart, and isn't recreated", async () => {
    const first = restart();
    await first.oci.verifyStartedRuntime({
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
      stop: async () => "yes",
    });
    expect(existsSync(join(dir(), `${id}.json`))).toBe(true);
    await rm(dir(), { recursive: true, force: true });
    const oci = unknownAfterRestart();
    expect(
      await oci.evaluateOciRuntime({
        mode: "separate",
        env: {},
        deps: fsOf({}, { sha: pinnedCrunSha256()! }),
      }),
    ).toContain("runtime-quarantine-unreadable");
    // a new hold can't quietly recreate it (that would look fresh)
    expect(() => oci.fileQuarantineStore().put(good)).toThrow(/is missing/);
    expect(existsSync(dir())).toBe(false);
    expect(restart().oci.ociRuntimeHeld()).toBe(true);
  });

  describe("on a separate-uid host (bootstrap's root marker present)", () => {
    let rootMarker: string;
    beforeEach(() => {
      rootMarker = join(tmpdir(), `sep-marker-${process.pid}-${Date.now()}`);
      writeFileSync(rootMarker, "", { mode: 0o444 });
    });
    afterEach(() => rm(rootMarker, { force: true }));
    // a daemon start with this store
    const start = () => {
      const { oci, gate } = restart();
      oci.setOciRuntimeQuarantineStore(
        oci.fileQuarantineStore(dir(), process.getuid!(), rootMarker),
      );
      return { oci, gate };
    };

    it("a fresh first start (private data dir, no marker, no store) is clear", () => {
      const { oci } = start();
      expect(oci.ociRuntimeHeld()).toBe(false);
      expect(existsSync(dir())).toBe(true);
      expect((statSync(marker()).mode & 0o777).toString(8)).toBe("600");
      expect(start().oci.ociRuntimeHeld()).toBe(false);
    });

    it("the whole data directory deleted: unknown, and never recreated", async () => {
      start();
      await rm(data, { recursive: true, force: true });
      const { oci, gate } = start();
      expect(oci.ociRuntimeHeld()).toBe(true);
      expect(() =>
        gate.checkPodmanLaunch(["system", "migrate"], undefined),
      ).toThrow(/OCI runtime mismatch/);
      expect(existsSync(data)).toBe(false);
    });

    it("the data directory may be 0711 or 0755 (the real shapes), not group/other-writable", () => {
      try {
        for (const mode of [0o711, 0o755, 0o700]) {
          chmodSync(data, mode);
          expect(start().oci.ociRuntimeHeld()).toBe(false);
        }
        for (const mode of [0o770, 0o757, 0o775]) {
          chmodSync(data, mode);
          expect(start().oci.ociRuntimeHeld()).toBe(true);
        }
      } finally {
        chmodSync(data, 0o700);
      }
    });

    it("a data directory owned by another uid is unknown", () => {
      const { oci } = restart();
      // the same tree, seen by a daemon running as another uid
      oci.setOciRuntimeQuarantineStore(
        oci.fileQuarantineStore(dir(), process.getuid!() + 1, rootMarker),
      );
      expect(oci.ociRuntimeHeld()).toBe(true);
    });

    it("a data directory that is a link is unknown", async () => {
      const real = await mkdtemp(join(tmpdir(), "oci-real-"));
      try {
        await rm(data, { recursive: true, force: true });
        symlinkSync(real, data);
        expect(start().oci.ociRuntimeHeld()).toBe(true);
      } finally {
        await rm(data, { force: true });
        mkdirSync(data, { mode: 0o700 });
        await rm(real, { recursive: true, force: true });
      }
    });

    it("the marker without the store, the store without the marker, or a marker not 0600: unknown", () => {
      start();
      chmodSync(marker(), 0o644);
      expect(start().oci.ociRuntimeHeld()).toBe(true);
      chmodSync(marker(), 0o600);
      unlinkSync(marker());
      expect(start().oci.ociRuntimeHeld()).toBe(true);
      writeFileSync(marker(), "", { mode: 0o600 });
      expect(start().oci.ociRuntimeHeld()).toBe(false);
      rmdirSync(dir());
      expect(start().oci.ociRuntimeHeld()).toBe(true);
    });
  });

  it("without the root marker (not a separate-uid host), no data directory means an empty store", async () => {
    await rm(data, { recursive: true, force: true });
    const { oci } = restart();
    oci.setOciRuntimeQuarantineStore(
      oci.fileQuarantineStore(
        dir(),
        process.getuid!(),
        join(data, "no-root-marker"),
      ),
    );
    expect(oci.ociRuntimeHeld()).toBe(false);
    expect(oci.ociRuntimeQuarantine()).toEqual([]);
  });

  it("put writes every byte (a short write is completed, a stuck one fails)", () => {
    const { writeSync } = require("node:fs");
    let calls = 0;
    // at most 7 bytes per write: the sentinel is still whole
    const short = fileQuarantineStore(
      dir(),
      process.getuid!(),
      join(data, "none"),
      (fd, buf, off, len) => {
        calls++;
        return writeSync(fd, buf, off, Math.min(7, len));
      },
    );
    short.put(good);
    expect(calls).toBeGreaterThan(10);
    expect(JSON.parse(readFileSync(join(dir(), `${id}.json`), "utf8"))).toEqual(
      good,
    );
    // a write that makes no progress fails, and nothing is renamed into place
    unlinkSync(join(dir(), `${id}.json`));
    const stuck = fileQuarantineStore(
      dir(),
      process.getuid!(),
      join(data, "none"),
      () => 0,
    );
    expect(() => stuck.put(good)).toThrow(/short write/);
    expect(() => stuck.probe()).toThrow(/short write/);
    expect(existsSync(join(dir(), `${id}.json`))).toBe(false);
  });

  it("a failed probe leaves nothing behind, and the next load is clear", () => {
    const { oci } = restart();
    let fail = true;
    const { writeSync } = require("node:fs");
    const store = fileQuarantineStore(
      dir(),
      process.getuid!(),
      join(data, "none"),
      (fd, buf, off, len) => (fail ? 0 : writeSync(fd, buf, off, len)),
    );
    oci.setOciRuntimeQuarantineStore(store);
    expect(oci.ociRuntimeHeld()).toBe(true); // the probe failed
    expect(readdirSync(dir())).toEqual([]);
    fail = false;
    oci.loadOciRuntimeQuarantine();
    expect(oci.ociRuntimeHeld()).toBe(false);
    expect(readdirSync(dir())).toEqual([]); // a good probe leaves nothing either
  });

  it("an oversize sentinel (more than 4096 bytes) is unknown", () => {
    writeEntry(`${id}.json`, JSON.stringify(good).padEnd(5000, " "));
    unknownAfterRestart();
  });

  it("the root marker path is the one bootstrap writes", () => {
    expect(SEPARATE_UID_ROOT_MARKER).toBe(
      "/usr/local/libexec/cocalc/.separate-uid-installed",
    );
  });

  it("the entry is validated before it is written", () => {
    expect(() =>
      fileQuarantineStore(join(data, "q")).put({
        ...good,
        reason: "two words",
      }),
    ).toThrow(/not a valid quarantine entry/);
    expect(validQuarantineEntry(good, id)).toBe(true);
  });
});

describe("the running containers of a separate host", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const name = `project-${id}`;
  const pinned = capturedConmonArgv();
  const bare = `${readFileSync(
    join(
      __dirname,
      "fixtures",
      "conmon-argv-sepuid1-bare-start-podman586-scrubbed.txt",
    ),
  )}`
    .slice(0, -1)
    .split("\n");
  // conmon 500 with the given argv (undefined: unreadable), init 600 its
  // child; procAbsent as given (default: no evidence)
  const depsWith = (
    conmonArgv: string[] | undefined,
    absent: (pid: number) => boolean = () => false,
  ): PostStartDeps => ({
    readProc: async (pid) =>
      pid === 600
        ? {
            pid,
            ppid: 500,
            uid: 1,
            state: "S",
            starttime: "1001",
            cmdline: ["/sbin/init"],
          }
        : conmonArgv == null
          ? undefined
          : {
              pid,
              ppid: 1,
              uid: 3000,
              state: "S",
              starttime: "1000",
              cmdline: conmonArgv,
            },
    procAbsent: async (pid) => absent(pid),
    runtimeFile: async () =>
      ({ verified: true, reasons: [], hashed: false }) as any,
    sleep: async () => {},
    runtimeUid: 3000,
  });
  // nothing readable, and no evidence that anything is gone
  const unreadable: PostStartDeps = {
    ...depsWith(undefined),
    readProc: async () => undefined,
  };
  const running: RunningContainer[] = [
    { name, init_pid: 600, conmon_pid: 500 },
  ];
  const separate = async () =>
    await evaluateOciRuntime({
      mode: "separate",
      env: {},
      deps: {
        lstat: async () => undefined,
      } as unknown as RuntimeFileDeps,
    });
  const scan = async (
    phase: "startup" | "periodic",
    deps: PostStartDeps,
    stop: any = jest.fn(async () => "yes" as const),
  ) =>
    await scanRunningContainers({
      phase,
      list: async () => running,
      deps,
      stop,
    });

  beforeEach(() => {
    resetOciRuntimeState();
    resetOciRuntimeScan();
  });

  it("before any scan the inventory is unknown: starts refused (unknown-containers)", async () => {
    expect(ociRuntimeContainerState().scanned).toBe(false);
    expect(ociRuntimeContainerReason()).toBe("unknown-containers:unchecked");
    expect(await separate()).toContain("unknown-containers");
  });

  it("a failed listing makes the inventory unknown again", async () => {
    resetOciRuntimeScan(true);
    expect(await separate()).not.toContain("unknown-containers");
    markOciRuntimeScanUnknown();
    expect(await separate()).toContain("unknown-containers");
  });

  it("startup: a container not running P (a keep-id leftover) is stopped, not quarantined, then judged again", async () => {
    let killed = false;
    const d = depsWith(bare, () => killed);
    const stop = jest.fn(async () => {
      killed = true;
      return "yes" as const;
    });
    const state = await scan("startup", d, stop);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(state).toEqual({ scanned: true, unpinned: 0, unknown: 0, stale: 0 });
    const reasons = await separate();
    expect(reasons).not.toContain("unpinned-containers");
    expect(reasons).not.toContain("unknown-containers");
    expect(ociRuntimeReport()?.unpinned_stopped).toEqual([name]);
    expect(ociRuntimeHeld()).toBe(false);
  });

  it("startup: one that can't be stopped keeps the host refusing (unpinned-containers)", async () => {
    const state = await scan("startup", depsWith(bare), async () => "unknown");
    expect(state.unpinned).toBe(1);
    expect(await separate()).toContain("unpinned-containers");
    expect(ociRuntimeReport()?.unpinned_containers).toBe(1);
  });

  it("a container running P is left alone, in either phase", async () => {
    for (const phase of ["startup", "periodic"] as const) {
      const stop = jest.fn(async () => "yes" as const);
      expect(await scan(phase, depsWith(pinned), stop)).toEqual({
        scanned: true,
        unpinned: 0,
        unknown: 0,
        stale: 0,
      });
      expect(stop).not.toHaveBeenCalled();
    }
    expect(ociRuntimeHeld()).toBe(false);
  });

  it("periodic: a definite mismatch is held and stopped, as after a start", async () => {
    const stop = jest.fn(async () => "yes" as const);
    await scan("periodic", depsWith(bare), stop);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(ociRuntimeQuarantined(id)).toBe(true);
    expect(await separate()).toContain("runtime-mismatch");
  });

  it("item 2: unreadable processes are UNKNOWN, never gone and never matched", async () => {
    for (const phase of ["startup", "periodic"] as const) {
      resetOciRuntimeScan();
      const stop = jest.fn(async () => "unknown" as const);
      const state = await scan(phase, unreadable, stop);
      expect(state.unknown).toBe(1);
      expect(state.unpinned).toBe(0);
      expect(await separate()).toContain("unknown-containers");
      // the startup phase tries to stop it; the periodic one never does
      expect(stop).toHaveBeenCalledTimes(phase === "startup" ? 1 : 0);
    }
  });

  it("item 2: only positive evidence (no such process, both pids) sets a container aside as stopped", async () => {
    const stop = jest.fn(async () => "yes" as const);
    // both gone: set aside, not counted, not stopped again
    const gone = { ...unreadable, procAbsent: async () => true };
    expect((await scan("periodic", gone, stop)).unknown).toBe(0);
    expect(stop).not.toHaveBeenCalled();
    await separate();
    expect(ociRuntimeReport()?.unpinned_stopped).toEqual([name]);
    // only one of them gone: judged, so unknown
    resetOciRuntimeScan();
    const half = {
      ...unreadable,
      procAbsent: async (pid: number) => pid === 600,
    };
    expect((await scan("periodic", half, stop)).unknown).toBe(1);
  });

  it("item 3: unpinned and unknown are distinct reasons, and the counts are separate", async () => {
    const twoRunning: RunningContainer[] = [
      { name, init_pid: 600, conmon_pid: 500 },
      { name: "project-other", init_pid: 0, conmon_pid: 0 },
    ];
    await scanRunningContainers({
      phase: "startup",
      list: async () => twoRunning,
      deps: depsWith(bare),
      stop: async () => "unknown",
    });
    expect(ociRuntimeContainerState()).toEqual({
      scanned: true,
      unpinned: 1,
      unknown: 1,
      stale: 0,
    });
    expect(ociRuntimeContainerReason()).toBe(
      "unpinned-containers:1,unknown-containers:1",
    );
    const reasons = await separate();
    expect(reasons).toContain("unpinned-containers");
    expect(reasons).toContain("unknown-containers");
    expect(ociRuntimeReport()).toMatchObject({
      unpinned_containers: 1,
      unknown_containers: 1,
    });
  });

  it("item 3: stale-unknown after 10 consecutive unknown evaluations, still never stopped", async () => {
    const stop = jest.fn(async () => "yes" as const);
    for (let i = 1; i <= STALE_UNKNOWN_EVALUATIONS - 1; i++)
      await scan("periodic", unreadable, stop);
    expect(ociRuntimeContainerState().stale).toBe(0);
    expect(await separate()).not.toContain("stale-unknown");
    await scan("periodic", unreadable, stop);
    expect(ociRuntimeContainerState()).toMatchObject({ unknown: 1, stale: 1 });
    expect(ociRuntimeContainerReason()).toBe(
      "unknown-containers:1,stale-unknown:1",
    );
    await scan("periodic", unreadable, stop);
    expect(ociRuntimeContainerState().stale).toBe(1);
    expect(await separate()).toContain("stale-unknown");
    expect(stop).not.toHaveBeenCalled();
    // a judged result resets the streak
    await scan("periodic", depsWith(pinned), stop);
    expect(ociRuntimeContainerState()).toMatchObject({ unknown: 0, stale: 0 });
  });

  it("item 5: the daemon never removes a container record (no podman here at all)", () => {
    const src = readFileSync(join(__dirname, "oci-runtime.ts"), "utf8");
    expect(src).not.toMatch(/["']rm["']/);
    const monitor = readFileSync(
      join(__dirname, "runtime-uid-monitor.ts"),
      "utf8",
    );
    // the only podman rms in the monitor are for side containers (an earlier
    // mode's), never a project container's record: the startup cleanup
    // (cleanupLeftoverSideContainers) and stopLeftoverSideContainers, each
    // the default remove of a list filtered to side container names
    const rms = monitor.match(/\["rm"/g) ?? [];
    expect(rms).toHaveLength(2);
    const removes =
      monitor.match(
        /remove = async \(name: string\) => \{\n\s+await podman\(\["rm", "-f", "-t", "5", name\]/g,
      ) ?? [];
    expect(removes).toHaveLength(2);
    expect(monitor.match(/isSideContainerName\(x\)/g) ?? []).toHaveLength(2);
    for (const fn of [
      "cleanupLeftoverSideContainers",
      "stopLeftoverSideContainers",
    ]) {
      const start = monitor.indexOf(`export async function ${fn}(`);
      expect(start).toBeGreaterThanOrEqual(0);
      const end = monitor.indexOf("\n}\n", start);
      const body = monitor.slice(start, end);
      expect(body).toMatch(/\["rm", "-f", "-t", "5", name\]/);
      expect(body).toMatch(
        /\.filter\(\(x\) => x && isSideContainerName\(x\)\)/,
      );
    }
  });
});

describe("item 4: the pin is set when the module loads, on separate hosts only", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  afterEach(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
  });
  const load = () => {
    let gate: any;
    jest.isolateModules(() => {
      gate = require("@cocalc/backend/podman/launch-policy");
      require("./oci-runtime");
    });
    return gate;
  };
  it("separate: start gets --runtime P", () => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    expect(load().withPinnedRuntime(["start", "project-x"])).toEqual([
      "--runtime",
      OCI_RUNTIME_PATH,
      "start",
      "project-x",
    ]);
  });
  it("keep-id (or unset): unchanged", () => {
    for (const mode of ["keep-id", undefined]) {
      if (mode == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = mode;
      expect(load().withPinnedRuntime(["start", "project-x"])).toEqual([
        "start",
        "project-x",
      ]);
    }
  });
});

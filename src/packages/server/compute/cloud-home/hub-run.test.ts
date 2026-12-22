/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// sb-cloud on the hub: secrets on a private tmpfs directory, stale run
// directories swept, resource limits and the optional sandbox prefix.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHubSbCloud,
  elfNeedsInterpreter,
  HUB_SB_CLOUD_LIMITS,
  hubSbCloudArgv,
  hubSbCloudSandbox,
  hubSecretsLocation,
  makeHubRunDir,
  resetHubSecretsLocationForTests,
  sbCloudSandboxPrefix,
  hubSbCloudDiesWithHub,
  spawnHubSbCloud,
  sweepStaleHubRunDirs,
} from "./hub-run";

jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({ info() {}, warn() {}, debug() {}, error() {} });
  return { __esModule: true, default: logger, getLogger: logger };
});

jest.setTimeout(30_000);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hub-run-test-"));
  resetHubSecretsLocationForTests();
  delete process.env.COCALC_SB_CLOUD_SANDBOX;
  // (these tests run sb-cloud stand-ins unsandboxed, as development does)
  process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.COCALC_SB_CLOUD_SANDBOX;
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
});

test("run directories are private, on tmpfs where there is one", async () => {
  const loc = await hubSecretsLocation();
  const run = await makeHubRunDir("head");
  try {
    expect(run.startsWith(loc.dir)).toBe(true);
    expect(run).toContain(`cocalc-sb-cloud-head-${process.pid}-`);
    expect(lstatSync(run).mode & 0o777).toBe(0o700);
    if (existsSync("/dev/shm")) expect(loc.tmpfs).toBe(true);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test("stale run directories of a gone hub are swept; live ones and others kept", async () => {
  // a pid that is not running (pid_max is far below this)
  const gone = join(dir, "cocalc-sb-cloud-retention-999999999-abcdef");
  const live = join(dir, `cocalc-sb-cloud-head-${process.pid}-abcdef`);
  const legacyOld = join(dir, "cocalc-sb-cloud-head-Xy12Zq");
  const legacyNew = join(dir, "cocalc-sb-cloud-retention-Ab34Cd");
  const other = join(dir, "something-else");
  for (const d of [gone, live, legacyOld, legacyNew, other]) {
    mkdirSync(d, { mode: 0o700 });
    writeFileSync(join(d, "creds"), "secret");
  }
  const now = Date.now();
  // the legacy one counts as old by the clock passed in
  const removed = await sweepStaleHubRunDirs([dir], now);
  expect(removed).toBe(1);
  expect(existsSync(gone)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(legacyNew)).toBe(true);
  expect(existsSync(other)).toBe(true);
  expect(await sweepStaleHubRunDirs([dir], now + 4 * 60 * 60_000)).toBe(2);
  expect(existsSync(legacyOld)).toBe(false);
  expect(existsSync(legacyNew)).toBe(false);
  expect(existsSync(live)).toBe(true);
});

test("the argv: die with the hub, limits, then the sandbox, then the binary", () => {
  expect(
    hubSbCloudArgv("/opt/sb-cloud", ["status", "--json"], {
      setpriv: "/usr/bin/setpriv",
      prlimit: "/usr/bin/prlimit",
      sandbox: ["bwrap", "--die-with-parent"],
    }),
  ).toEqual([
    "/usr/bin/setpriv",
    "--pdeathsig",
    "KILL",
    "--",
    "/usr/bin/prlimit",
    `--cpu=${HUB_SB_CLOUD_LIMITS.cpuSeconds}`,
    `--as=${HUB_SB_CLOUD_LIMITS.addressSpaceBytes}`,
    `--fsize=${HUB_SB_CLOUD_LIMITS.fileSizeBytes}`,
    "--core=0",
    "--",
    "bwrap",
    "--die-with-parent",
    "/opt/sb-cloud",
    "status",
    "--json",
  ]);
  // without prlimit: the shell's ulimit
  const sh = hubSbCloudArgv("/opt/sb-cloud", ["x"]);
  expect(sh.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
  expect(sh[2]).toContain(`ulimit -t ${HUB_SB_CLOUD_LIMITS.cpuSeconds}`);
  expect(sh.slice(3)).toEqual(["/opt/sb-cloud", "x"]);
});

test("the sandbox prefix is a JSON array of strings or nothing", () => {
  expect(sbCloudSandboxPrefix("")).toEqual([]);
  expect(sbCloudSandboxPrefix(undefined)).toEqual([]);
  expect(sbCloudSandboxPrefix('["/usr/local/bin/sb-sandbox"]')).toEqual([
    "/usr/local/bin/sb-sandbox",
  ]);
  for (const bad of ["bwrap --x", "[]", "[1]", '{"a":1}', '[""]']) {
    expect(() => sbCloudSandboxPrefix(bad)).toThrow(/COCALC_SB_CLOUD_SANDBOX/);
  }
});

test("a run gets the limits and exactly its environment", async () => {
  const r = await spawnHubSbCloud({
    binary: "/bin/sh",
    args: ["-c", 'ulimit -t; ulimit -c; printf "%s\\n" "$X"'],
    env: { PATH: "/usr/bin:/bin", X: "only-this" },
    timeoutMs: 10_000,
  });
  expect(r.exit_code).toBe(0);
  expect(r.stdout.trim().split("\n")).toEqual([
    `${HUB_SB_CLOUD_LIMITS.cpuSeconds}`,
    "0",
    "only-this",
  ]);
});

test("a run that times out is killed", async () => {
  const started = Date.now();
  const r = await spawnHubSbCloud({
    binary: "/bin/sleep",
    args: ["30"],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 300,
  });
  expect(r.exit_code).toBe(-1);
  // (killed after it started: never "not started")
  expect(r.not_started).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("a run that never started says so; one killed by a signal doesn't", async () => {
  // (spawn refuses an argument with a NUL byte before anything runs)
  expect(
    await spawnHubSbCloud({
      binary: "/bin/sh",
      args: ["-c", "true\0"],
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 5_000,
    }),
  ).toEqual({ exit_code: -1, stdout: "", not_started: true });
  expect(
    await spawnHubSbCloud({
      binary: "/bin/sh",
      args: ["-c", "kill -9 $$"],
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 5_000,
    }),
  ).toEqual({ exit_code: -1, stdout: "" });
});

test("stdout past its bound: empty, and flagged, with the real exit code", async () => {
  const r = await spawnHubSbCloud({
    binary: "/bin/sh",
    // (two writes: the first fits, the second goes past the bound; what was
    //  kept before it isn't returned either)
    args: [
      "-c",
      "head -c 800 /dev/zero | tr '\\0' x; sleep 0.3; head -c 800 /dev/zero | tr '\\0' x; exit 3",
    ],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 5_000,
    maxStdoutBytes: 1000,
  });
  expect(r).toEqual({ exit_code: 3, stdout: "", stdout_overflow: true });
  // (within the bound: no flag)
  expect(
    await spawnHubSbCloud({
      binary: "/bin/sh",
      args: ["-c", "printf ok; exit 3"],
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 5_000,
      maxStdoutBytes: 1000,
    }),
  ).toEqual({ exit_code: 3, stdout: "ok" });
});

test("an aborted run is killed", async () => {
  const started = Date.now();
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 200);
  const r = await spawnHubSbCloud({
    binary: "/bin/sleep",
    args: ["30"],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 60_000,
    signal: abort.signal,
  });
  expect(r.exit_code).toBe(-1);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("a run dies with a hub killed outright: setpriv --pdeathsig with no sandbox, or a sandbox with --die-with-parent (SA W4 r13 SHOULD-A)", () => {
  const bwrap = JSON.stringify(["bwrap", "--die-with-parent", "--"]);
  const wrap = JSON.stringify(["/usr/local/bin/wrap"]);
  const setpriv = { setpriv: "/usr/bin/setpriv" };
  // no sandbox: pdeathsig on sb-cloud's own process
  expect(hubSbCloudDiesWithHub({}, setpriv)).toBe(true);
  expect(hubSbCloudDiesWithHub({}, {})).toBe(false);
  // a sandbox may fork sb-cloud, which pdeathsig doesn't follow: it must
  // have --die-with-parent itself, setpriv or not
  expect(hubSbCloudDiesWithHub({ COCALC_SB_CLOUD_SANDBOX: bwrap }, {})).toBe(
    true,
  );
  expect(
    hubSbCloudDiesWithHub({ COCALC_SB_CLOUD_SANDBOX: bwrap }, setpriv),
  ).toBe(true);
  expect(hubSbCloudDiesWithHub({ COCALC_SB_CLOUD_SANDBOX: wrap }, {})).toBe(
    false,
  );
  expect(
    hubSbCloudDiesWithHub({ COCALC_SB_CLOUD_SANDBOX: wrap }, setpriv),
  ).toBe(false);
  // the documented wrapper: the flag as its own argument (review W4)
  expect(
    hubSbCloudDiesWithHub(
      {
        COCALC_SB_CLOUD_SANDBOX: JSON.stringify([
          "/usr/local/bin/sb-cloud-sandbox",
          "--die-with-parent",
        ]),
      },
      setpriv,
    ),
  ).toBe(true);
  expect(
    hubSbCloudDiesWithHub({ COCALC_SB_CLOUD_SANDBOX: "not json" }, setpriv),
  ).toBe(false);
});

test("an abort kills what a forking wrapper started too (the run's process group)", async () => {
  const wrapper = join(dir, "forking-sandbox");
  const pidFile = join(dir, "grandchild.pid");
  // a sandbox that forks the command and stays as its parent (like bwrap)
  writeFileSync(wrapper, `#!/bin/sh\n"$@" &\necho $! > ${pidFile}\nwait\n`);
  chmodSync(wrapper, 0o755);
  process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify([wrapper]);
  try {
    const abort = new AbortController();
    const started = Date.now();
    const run = spawnHubSbCloud({
      binary: "/bin/sleep",
      args: ["60"],
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 120_000,
      signal: abort.signal,
    });
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    abort.abort();
    const r = await run;
    expect(r.exit_code).toBe(-1);
    // the run returned promptly (the grandchild no longer holds its pipes)
    expect(Date.now() - started).toBeLessThan(20_000);
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  } finally {
    delete process.env.COCALC_SB_CLOUD_SANDBOX;
  }
});

test("the operator's sandbox prefix wraps the binary", async () => {
  const wrapper = join(dir, "sandbox");
  writeFileSync(wrapper, '#!/bin/sh\necho SANDBOXED\nexec "$@"\n');
  chmodSync(wrapper, 0o755);
  process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify([wrapper]);
  const r = await spawnHubSbCloud({
    binary: "/bin/echo",
    args: ["ran"],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 10_000,
  });
  expect(r.stdout.trim().split("\n")).toEqual(["SANDBOXED", "ran"]);
});

test("the hub's own check runs sb-cloud --help (it has no version flag), with a clear error", async () => {
  const bin = join(dir, "sb-cloud");
  // (like the real sb-cloud: --help works, --version is a usage error, exit 2)
  writeFileSync(
    bin,
    '#!/bin/sh\ncase "$1" in --help) echo "sb cloud (step 1)"; exit 0;; *) echo "error: unexpected argument" >&2; exit 2;; esac\n',
  );
  chmodSync(bin, 0o755);
  expect(await checkHubSbCloud(bin)).toEqual({
    ok: true,
    sandbox: { mode: "unsandboxed-allowed", command: undefined },
  });
  expect(await checkHubSbCloud(join(dir, "missing"))).toMatchObject({
    ok: false,
    error: expect.stringMatching(/missing on the hub/),
  });
  // e.g. a binary for another architecture: it can't be executed
  const foreign = join(dir, "foreign");
  writeFileSync(foreign, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
  chmodSync(foreign, 0o755);
  expect(await checkHubSbCloud(foreign)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/architecture/),
  });
  process.env.COCALC_SB_CLOUD_SANDBOX = "not json";
  expect(await checkHubSbCloud(bin)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/COCALC_SB_CLOUD_SANDBOX/),
  });
});

/** A minimal 64-bit little-endian ELF with the given program header types. */
function elf(types: number[]): Buffer {
  const phoff = 64;
  const phentsize = 56;
  const b = Buffer.alloc(phoff + phentsize * types.length);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2; // 64-bit
  b[5] = 1; // little-endian
  b[6] = 1;
  b.writeBigUInt64LE(BigInt(phoff), 32);
  b.writeUInt16LE(phentsize, 54);
  b.writeUInt16LE(types.length, 56);
  types.forEach((t, i) => b.writeUInt32LE(t, phoff + i * phentsize));
  return b;
}

test("a dynamically linked binary is told apart from a static one (PT_INTERP)", async () => {
  const dyn = join(dir, "dyn");
  const stat = join(dir, "static");
  // PT_PHDR, PT_INTERP, PT_LOAD, PT_DYNAMIC: a dynamic executable
  writeFileSync(dyn, elf([6, 3, 1, 2]));
  // PT_LOAD, PT_DYNAMIC, PT_TLS: static-pie (a dynamic section, no loader)
  writeFileSync(stat, elf([1, 2, 7]));
  expect(await elfNeedsInterpreter(dyn)).toBe(true);
  expect(await elfNeedsInterpreter(stat)).toBe(false);
  // truncated: never read as zeros ("static")
  writeFileSync(join(dir, "short"), elf([6, 3, 1, 2]).subarray(0, 64 + 56));
  await expect(elfNeedsInterpreter(join(dir, "short"))).rejects.toThrow(
    /truncated/,
  );
  // a crafted program-header size is refused, not allocated
  const crafted = elf([1]);
  crafted.writeUInt16LE(65535, 54);
  writeFileSync(join(dir, "crafted"), crafted);
  await expect(elfNeedsInterpreter(join(dir, "crafted"))).rejects.toThrow(
    /bad ELF program headers/,
  );
  writeFileSync(join(dir, "text"), "#!/bin/sh\n");
  await expect(elfNeedsInterpreter(join(dir, "text"))).rejects.toThrow(
    /not an ELF/,
  );
});

test("with a sandbox, a dynamically linked sb-cloud fails the hub's check with a clear message (SA MISS 1405)", async () => {
  const bin = join(dir, "sb-cloud-dyn");
  writeFileSync(bin, elf([6, 3, 1, 2]));
  chmodSync(bin, 0o755);
  process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify([
    "/usr/local/bin/sb-cloud-sandbox",
    "--die-with-parent",
  ]);
  try {
    expect(await checkHubSbCloud(bin)).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /is dynamically linked: the sandbox .* binds only the binary.*use the static musl build/,
      ),
    });
    // a script isn't an ELF at all: refused too, never run
    const script = join(dir, "sb-cloud-script");
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    chmodSync(script, 0o755);
    expect(await checkHubSbCloud(script)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/can't be read as an ELF executable/),
    });
  } finally {
    delete process.env.COCALC_SB_CLOUD_SANDBOX;
  }
});

test("without a sandbox the hub runs sb-cloud only under the development override", async () => {
  expect(
    hubSbCloudSandbox({
      COCALC_SB_CLOUD_SANDBOX: '["/usr/local/bin/sb-sandbox"]',
    }),
  ).toEqual({
    prefix: ["/usr/local/bin/sb-sandbox"],
    mode: "sandboxed",
  });
  expect(hubSbCloudSandbox({ COCALC_SB_CLOUD_ALLOW_UNSANDBOXED: "1" })).toEqual(
    { prefix: [], mode: "unsandboxed-allowed" },
  );
  for (const env of [
    {},
    { COCALC_SB_CLOUD_ALLOW_UNSANDBOXED: "yes" },
    { COCALC_SB_CLOUD_ALLOW_UNSANDBOXED: "0" },
  ]) {
    expect(() => hubSbCloudSandbox(env)).toThrow(/only inside a sandbox/);
  }
  // (neither the readiness check nor a run goes ahead)
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  const bin = join(dir, "sb-cloud");
  const marker = join(dir, "ran");
  writeFileSync(bin, `#!/bin/sh\ntouch ${marker}\necho "sb cloud (step 1)"\n`);
  chmodSync(bin, 0o755);
  expect(await checkHubSbCloud(bin)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/COCALC_SB_CLOUD_SANDBOX/),
  });
  const r = await spawnHubSbCloud({
    binary: bin,
    args: ["--help"],
    env: {},
    timeoutMs: 5_000,
  });
  expect(r.exit_code).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
  // (with a sandbox, the check says which)
  const wrapper = join(dir, "sandbox");
  writeFileSync(wrapper, '#!/bin/sh\nexec "$@"\n');
  chmodSync(wrapper, 0o755);
  process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify([wrapper]);
  // (with a sandbox, the check says which; this script isn't a static ELF,
  //  so it is refused before it runs: the sandbox binds only the binary)
  expect(await checkHubSbCloud(bin)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/can't be read as an ELF executable/),
    sandbox: { mode: "sandboxed", command: wrapper },
  });
  expect(existsSync(marker)).toBe(false);
});

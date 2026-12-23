/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// sb-cloud on the hub, with real processes: limits, turns, and that a run that
// is killed is gone with everything it started, wherever that went.

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_RUN_KINDS,
  hubSbCloudArgv,
  hubSbCloudSandbox,
  hubSecretsDir,
  spawnHubSbCloud,
  startHubSbCloudRunner,
  sweepStaleHubRunDirs,
} from "./hub-run";

jest.setTimeout(40_000);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hub-run-test-"));
  delete process.env.COCALC_SB_CLOUD_SANDBOX;
  process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.COCALC_SB_CLOUD_SANDBOX;
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
});

const env = { PATH: "/usr/bin:/bin" };
const limits = HUB_RUN_KINDS.head;
const run = (
  script: string,
  opts: Partial<Parameters<typeof spawnHubSbCloud>[0]> = {},
) =>
  spawnHubSbCloud({
    kind: "head",
    owner: "someone",
    command: ["/bin/sh", "-c", script],
    env,
    timeoutMs: 20_000,
    ...opts,
  });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what: () => boolean) {
  for (let i = 0; i < 200 && !what(); i++) await sleep(50);
  expect(what()).toBe(true);
}

/** Really gone: not running, and not a zombie waiting for someone either. */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^Z/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
}

test("a run gets the limits of its kind and exactly its environment", async () => {
  const r = await run(
    'ulimit -t; ulimit -v; ulimit -f; ulimit -c; env | grep -v "^PWD=\\|^_=\\|^SHLVL="',
    { env: { ...env, X: "only-this" } },
  );
  expect(r).toMatchObject({ kind: "exited", exit_code: 0 });
  expect((r as { stdout: string }).stdout.trim().split("\n").sort()).toEqual(
    [
      `${limits.cpuSeconds}`,
      `${limits.addressSpaceBytes / 1024}`,
      `${limits.fileSizeBytes / 512}`,
      "0",
      "PATH=/usr/bin:/bin",
      "X=only-this",
    ].sort(),
  );
});

test("its exit code is told apart from being killed", async () => {
  expect(await run("echo out; exit 5")).toEqual({
    kind: "exited",
    exit_code: 5,
    stdout: "out\n",
    stdout_cut: false,
  });
  expect(await run("kill -9 $$")).toMatchObject({
    kind: "exited",
    exit_code: -1,
  });
});

test("output longer than 16 MB is cut, and says so", async () => {
  const max = 16 * 1024 * 1024;
  for (const [bytes, cut] of [
    [max, false],
    [max + 1, true],
  ] as const) {
    const r = await run(`head -c ${bytes} /dev/zero`);
    if (r.kind !== "exited") throw new Error(r.kind);
    expect([r.exit_code, r.stdout.length, r.stdout_cut]).toEqual([0, max, cut]);
  }
});

test("a run that takes too long is gone when the call returns, with what it started", async () => {
  // a child in the same group, one in a session of its own (as in some
  // sandboxes), and that one's child, which ignores TERM
  const started = Date.now();
  const r = await run(
    `sleep 61 & echo $! > ${dir}/1
     setsid sh -c 'trap "" TERM; echo $$ > ${dir}/2; sleep 62 & echo $! > ${dir}/3; wait' &
     wait`,
    { timeoutMs: 1500 },
  );
  expect(r).toEqual({ kind: "timeout", stdout_cut: false });
  expect(Date.now() - started).toBeLessThan(15_000);
  for (const name of ["1", "2", "3"]) {
    const pid = Number(readFileSync(join(dir, name), "utf8"));
    expect(pid).toBeGreaterThan(1);
    expect([name, running(pid)]).toEqual([name, false]);
  }
});

test("an aborted run is gone too; one aborted before it started never runs", async () => {
  const abort = new AbortController();
  const r = run(`echo $$ > ${dir}/pid; exec sleep 60`, {
    signal: abort.signal,
  });
  await waitFor(() => existsSync(join(dir, "pid")));
  abort.abort();
  expect(await r).toEqual({ kind: "aborted", stdout_cut: false });
  expect(running(Number(readFileSync(join(dir, "pid"), "utf8")))).toBe(false);
  expect(await run(`touch ${dir}/ran`, { signal: abort.signal })).toEqual({
    kind: "aborted",
    stdout_cut: false,
  });
  expect(existsSync(join(dir, "ran"))).toBe(false);
});

test("one that had printed too much before it was killed still says so", async () => {
  const flood = `head -c 17000000 /dev/zero; touch ${dir}/printed; exec sleep 60`;
  expect(await run(flood, { timeoutMs: 3000 })).toEqual({
    kind: "timeout",
    stdout_cut: true,
  });
  rmSync(join(dir, "printed"));
  const abort = new AbortController();
  const r = run(flood, { signal: abort.signal });
  await waitFor(() => existsSync(join(dir, "printed")));
  await sleep(500);
  abort.abort();
  expect(await r).toEqual({ kind: "aborted", stdout_cut: true });
});

test("a run that uses up its CPU time is killed", async () => {
  const r = await run("while :; do :; done", {
    limits: { ...limits, cpuSeconds: 1 },
  });
  expect(r).toMatchObject({ kind: "exited", exit_code: -1 });
  // trying key files is CPU time: a volume can't have an hour of it
  expect(limits.cpuSeconds).toBeLessThanOrEqual(120);
});

test("what a run leaves behind is killed, and doesn't hold up its result", async () => {
  const started = Date.now();
  const r = await run(`sleep 63 & echo $! > ${dir}/pid; echo done`);
  expect(r).toEqual({
    kind: "exited",
    exit_code: 0,
    stdout: "done\n",
    stdout_cut: false,
  });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(running(Number(readFileSync(join(dir, "pid"), "utf8")))).toBe(false);
});

test("a run dies with a hub that is killed and can't clean up", async () => {
  const argv = hubSbCloudArgv(["/bin/sleep", "64"], {
    limits,
    sandbox: [],
    setpriv: "setpriv",
    prlimit: "prlimit",
  });
  // (a shell in the hub's place)
  const hub = spawn(
    "/bin/sh",
    ["-c", `"$@" & echo $! > ${dir}/pid; wait`, "sh", ...argv],
    { env, stdio: "ignore" },
  );
  const pid = () => Number(readFileSync(join(dir, "pid"), "utf8"));
  const isSleep = () =>
    readFileSync(`/proc/${pid()}/cmdline`, "utf8").startsWith("/bin/sleep");
  await waitFor(() => existsSync(join(dir, "pid")) && pid() > 1 && isSleep());
  try {
    hub.kill("SIGKILL");
    await waitFor(() => !running(pid()));
  } finally {
    if (running(pid())) process.kill(pid(), "SIGKILL");
  }
});

test("only so many run at a time; the others wait, for a limited time", async () => {
  // each run counts how many run with it
  const script = `touch ${dir}/run-$$; ls ${dir} | grep -c run-; sleep 0.5; rm ${dir}/run-$$`;
  const two = { ...limits, concurrent: 2, perOwner: 2 };
  const results = await Promise.all(
    [1, 2, 3, 4, 5].map(() => run(script, { limits: two })),
  );
  const counts = results.map((r) => r.kind === "exited" && Number(r.stdout));
  expect(Math.max(...(counts as number[]))).toBe(2);
  expect(results.every((r) => r.kind === "exited")).toBe(true);

  // both places taken by runs that hang
  const abort = new AbortController();
  const hanging = [1, 2].map(() =>
    run("exec sleep 60", { limits: two, signal: abort.signal }),
  );
  await sleep(300);
  expect(await run("true", { limits: { ...two, maxWaitMs: 200 } })).toEqual({
    kind: "busy",
  });
  const waiting = run("echo ran", { limits: two });
  abort.abort();
  await Promise.all(hanging);
  // the one that gave up waiting took no place with it
  expect(await waiting).toMatchObject({ stdout: "ran\n" });
  expect(await run("echo ran", { limits: { ...two, concurrent: 1 } })).toEqual({
    kind: "exited",
    exit_code: 0,
    stdout: "ran\n",
    stdout_cut: false,
  });
});

test("one owner's runs leave places for the others, who don't wait behind them", async () => {
  // as in production: one account can't take all
  expect(limits.perOwner).toBeLessThan(limits.concurrent);
  const three = { ...limits, concurrent: 3, perOwner: 2, maxWaitMs: 1000 };
  const abort = new AbortController();
  const hang = (owner: string) =>
    run("exec sleep 60", { owner, limits: three, signal: abort.signal });
  const hanging = [hang("a"), hang("a")];
  await sleep(300);
  // (its third waits, and then gives up)
  const third = run("echo a", { owner: "a", limits: three });
  for (const owner of ["b", "c"]) {
    expect(await run(`echo ${owner}`, { owner, limits: three })).toMatchObject({
      stdout: `${owner}\n`,
    });
  }
  expect(await third).toEqual({ kind: "busy" });
  // the limit for all still counts
  hanging.push(hang("b"));
  await sleep(300);
  expect(await run("true", { owner: "c", limits: three })).toEqual({
    kind: "busy",
  });
  // and each place is given back to the one who waits for it
  const waiting = ["a", "b", "c"].map((owner) =>
    run(`echo ${owner}`, { owner, limits: { ...three, maxWaitMs: 15_000 } }),
  );
  abort.abort();
  await Promise.all(hanging);
  expect(await Promise.all(waiting)).toMatchObject([
    { stdout: "a\n" },
    { stdout: "b\n" },
    { stdout: "c\n" },
  ]);
});

test("a run that ends gives back its own owner's place", async () => {
  const one = { ...limits, concurrent: 3, perOwner: 1, maxWaitMs: 1000 };
  const aborts = [new AbortController(), new AbortController()];
  const [a, b] = ["a", "b"].map((owner, i) =>
    run("exec sleep 60", { owner, limits: one, signal: aborts[i].signal }),
  );
  await sleep(300);
  aborts[0].abort();
  await a;
  expect(await run("echo a", { owner: "a", limits: one })).toMatchObject({
    stdout: "a\n",
  });
  expect(await run("echo b", { owner: "b", limits: one })).toEqual({
    kind: "busy",
  });
  aborts[1].abort();
  await b;
});

test("a command that can't start gives its place back", async () => {
  const one = { ...limits, concurrent: 1, maxWaitMs: 100 };
  for (let i = 0; i < 2; i++) {
    // (a NUL byte: refused by spawn itself)
    await expect(
      run("", { command: ["/bin/true", "a\0b"], limits: one }),
    ).rejects.toThrow();
  }
  expect((await run("true", { limits: one })).kind).toBe("exited");
});

test("the hub runs sb-cloud only in a sandbox, except in development", async () => {
  const sandbox = (value?: string) =>
    hubSbCloudSandbox({ COCALC_SB_CLOUD_SANDBOX: value });
  expect(sandbox('["/bin/wrap", "--x"]')).toEqual(["/bin/wrap", "--x"]);
  for (const none of [undefined, "", " "]) {
    expect(() => sandbox(none)).toThrow(/only inside a sandbox/);
  }
  for (const bad of ["bwrap --x", "[]", "[1]", '{"a":1}', '[""]']) {
    expect(() => sandbox(bad)).toThrow(/COCALC_SB_CLOUD_SANDBOX/);
  }
  const dev = { COCALC_SB_CLOUD_ALLOW_UNSANDBOXED: "1" };
  expect(hubSbCloudSandbox(dev)).toEqual([]);
  // never in production, not even beside a sandbox
  for (const COCALC_SB_CLOUD_SANDBOX of [undefined, '["/bin/wrap"]']) {
    expect(() =>
      hubSbCloudSandbox({
        ...dev,
        COCALC_SB_CLOUD_SANDBOX,
        NODE_ENV: "production",
      }),
    ).toThrow(/development only/);
  }
  // no run without either, and the sandbox goes before the command
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  await expect(run(`touch ${dir}/ran`)).rejects.toThrow(/sandbox/);
  expect(existsSync(join(dir, "ran"))).toBe(false);
  process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify(["/usr/bin/env", "A=1"]);
  expect(await run("echo $A")).toMatchObject({ stdout: "1\n" });
});

test("a hub that couldn't run it learns that when it starts", async () => {
  const runtime = mkdtempSync(join("/dev/shm", "hub-run-test-"));
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  try {
    const stale = join(runtime, "cocalc-sb-cloud-head-999999999-abcdef");
    mkdirSync(stale);
    const start = async (sandbox?: string) => {
      if (sandbox == null) delete process.env.COCALC_SB_CLOUD_SANDBOX;
      else process.env.COCALC_SB_CLOUD_SANDBOX = JSON.stringify([sandbox]);
      await startHubSbCloudRunner();
    };
    delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
    await expect(start()).rejects.toThrow(/only inside a sandbox/);
    await expect(start(join(dir, "none"))).rejects.toThrow(/can't run/);
    // (found by its path alone, or not executable)
    await expect(start("env")).rejects.toThrow(/not an absolute path/);
    await expect(start("/etc/passwd")).rejects.toThrow(/can't run/);
    expect(existsSync(stale)).toBe(true);
    await start("/usr/bin/env");
    expect(existsSync(stale)).toBe(false);
    process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
    await start();
  } finally {
    rmSync(runtime, { recursive: true, force: true });
    if (before == null) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = before;
  }
});

describe("the hub's directory for secrets", () => {
  // (what /dev/shm is on this machine)
  const shm = "/dev/shm";
  const mine = `cocalc-sb-cloud-${process.getuid!()}`;
  let fake: string;
  beforeEach(() => {
    delete process.env.XDG_RUNTIME_DIR;
    fake = mkdtempSync(join(shm, "hub-run-test-"));
  });
  afterEach(() => rmSync(fake, { recursive: true, force: true }));

  test("is private and on tmpfs", async () => {
    const found = await hubSecretsDir(fake);
    expect(found).toBe(join(fake, mine));
    expect(lstatSync(found).mode & 0o777).toBe(0o700);
    expect(await hubSecretsDir(fake)).toBe(found);
    // the user's own runtime directory, if it is private
    const runtime = join(fake, "runtime");
    mkdirSync(runtime, { mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = runtime;
    expect(await hubSecretsDir(fake)).toBe(runtime);
    chmodSync(runtime, 0o755);
    expect(await hubSecretsDir(fake)).toBe(found);
  });

  test("is refused if someone else could read it, or it is on disk", async () => {
    mkdirSync(join(fake, mine));
    chmodSync(join(fake, mine), 0o755);
    await expect(hubSecretsDir(fake)).rejects.toThrow(/no private tmpfs/);
    rmSync(join(fake, mine), { recursive: true });
    mkdirSync(join(fake, "target"), { mode: 0o700 });
    symlinkSync(join(fake, "target"), join(fake, mine));
    await expect(hubSecretsDir(fake)).rejects.toThrow(/no private tmpfs/);
    // (/proc is not a tmpfs on any machine)
    await expect(hubSecretsDir("/proc")).rejects.toThrow(/no private tmpfs/);
  });

  test("loses what a hub that is gone left there, and nothing else", async () => {
    // (above any pid_max)
    const gone = "cocalc-sb-cloud-head-999999999-abcdef";
    const live = `cocalc-sb-cloud-head-${process.pid}-abcdef`;
    for (const d of [gone, live, "other"]) mkdirSync(join(fake, d));
    expect(await sweepStaleHubRunDirs(fake)).toBe(1);
    expect(readdirSync(fake).sort()).toEqual([live, "other"].sort());
  });
});

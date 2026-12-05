import {
  completeScan,
  isSideContainerName,
  serialRunner,
  pastaBinaries,
  containerExists,
  containerScanner,
  listRunningProjectContainers,
  scanRunningContainersNow,
  stopLeftoverSideContainers,
  cleanupLeftoverSideContainers,
  requireSideCleanupForBrowserStart,
  resetSideCleanupForTests,
  startupSideContainerCleanup,
} from "./runtime-uid-monitor";
import { ociRuntimeContainerState, resetOciRuntimeScan } from "./oci-runtime";

jest.mock("@cocalc/backend/podman", () => ({
  ...jest.requireActual("@cocalc/backend/podman"),
  podman: jest.fn(async () => ({ stdout: "", stderr: "", exit_code: 0 })),
}));

const P = "11111111-2222-4333-8444-555555555555";

describe("side containers left from an earlier mode", () => {
  it("names every side launcher's containers, and never a project's", () => {
    for (const name of [
      `acp-${P}-x`,
      `codex-${P}-abc`,
      `sandbox-${P}-1-ab`,
      "cocalc-rootfs-scan-1",
      `cocalc-browser-${P}`,
    ])
      expect([name, isSideContainerName(name)]).toEqual([name, true]);
    for (const name of [`project-${P}`, "something-else", ""])
      expect([name, isSideContainerName(name)]).toEqual([name, false]);
  });

  it("removes the side containers only, and carries on past a failure", async () => {
    const removed: string[] = [];
    const stopped = await stopLeftoverSideContainers({
      list: async () =>
        [`project-${P}`, `codex-${P}-a`, `acp-${P}-b`, "other"].join("\n"),
      remove: async (name) => {
        if (name.startsWith("codex-")) throw Error("busy");
        removed.push(name);
      },
    });
    expect(removed).toEqual([`acp-${P}-b`]);
    expect(stopped).toEqual([`acp-${P}-b`]);
  });
});

describe("the startup cleanup, before browser starts are served (#1707)", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  beforeEach(() => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    resetSideCleanupForTests();
  });
  afterEach(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    resetSideCleanupForTests();
  });
  // Podman's containers, as a list a removal changes
  const host = (names: string[], failOn = "") => {
    const listed = [...names];
    return {
      listed,
      list: async () => listed.join("\n"),
      remove: async (name: string) => {
        if (name === failOn) throw Error("busy");
        listed.splice(listed.indexOf(name), 1);
      },
    };
  };

  it("ok when every side container is removed and none is listed after (positive control)", async () => {
    const h = host([`project-${P}`, `cocalc-browser-${P}`, `codex-${P}-a`]);
    expect(await cleanupLeftoverSideContainers(h)).toEqual({
      ok: true,
      stopped: [`cocalc-browser-${P}`, `codex-${P}-a`],
    });
    expect(h.listed).toEqual([`project-${P}`]);
  });

  it("a failed removal, a failed listing, or one still listed is not ok", async () => {
    const h = host([`cocalc-browser-${P}`, `acp-${P}-b`], `cocalc-browser-${P}`);
    expect(await cleanupLeftoverSideContainers(h)).toEqual({
      ok: false,
      stopped: [`acp-${P}-b`],
      reason: "remove-failed:1",
    });
    expect(
      await cleanupLeftoverSideContainers({
        list: async () => {
          throw Error("podman ps failed");
        },
      }),
    ).toMatchObject({ ok: false, reason: "list-failed" });
    // removal "succeeds" but Podman still lists it
    expect(
      await cleanupLeftoverSideContainers({
        list: async () => `cocalc-browser-${P}`,
        remove: async () => {},
      }),
    ).toMatchObject({ ok: false, reason: "still-listed:1" });
  });

  it("browser starts: refused before the cleanup has started; a start during it waits; ok lets them through", async () => {
    await expect(requireSideCleanupForBrowserStart()).rejects.toThrow(
      "still starting",
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = host([`cocalc-browser-${P}`]);
    const cleanup = startupSideContainerCleanup({
      list: h.list,
      remove: async (name) => {
        await gate;
        await h.remove(name);
      },
    });
    let passed = false;
    const start = requireSideCleanupForBrowserStart().then(() => {
      passed = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(passed).toBe(false); // held while the cleanup runs
    release();
    expect((await cleanup).ok).toBe(true);
    await start;
    expect(passed).toBe(true);
    // once only: a later call returns the same result, never runs again
    const again = jest.fn(async () => "");
    expect((await startupSideContainerCleanup({ list: again })).ok).toBe(true);
    expect(again).not.toHaveBeenCalled();
  });

  it("browser starts: a failed cleanup refuses them (not only logged)", async () => {
    const h = host([`cocalc-browser-${P}`], `cocalc-browser-${P}`);
    expect((await startupSideContainerCleanup(h)).ok).toBe(false);
    await expect(requireSideCleanupForBrowserStart()).rejects.toThrow(
      "remove-failed:1",
    );
  });

  it("keep-id: nothing to clean up, and podman is never asked", async () => {
    delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    const list = jest.fn(async () => "");
    expect(await startupSideContainerCleanup({ list })).toEqual({
      ok: true,
      stopped: [],
    });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("pasta's binaries", () => {
  it("trusts pasta and passt, each build, in the runtime bundle only", () => {
    expect(pastaBinaries("/r")).toEqual([
      "/r/bin/passt",
      "/r/bin/passt.avx2",
      "/r/bin/passt.avx512",
      "/r/bin/pasta",
      "/r/bin/pasta.avx2",
      "/r/bin/pasta.avx512",
    ]);
    expect(pastaBinaries("")).toEqual([]);
  });
});

describe("serialRunner (the monitor's scans)", () => {
  it("never overlaps runs, and a request during a run gets one run after it", async () => {
    const order: string[] = [];
    let active = 0;
    let n = 0;
    const releases: (() => void)[] = [];
    const run = serialRunner(async () => {
      const id = ++n;
      active++;
      expect(active).toBe(1);
      order.push(`start ${id}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      order.push(`end ${id}`);
      active--;
    });
    const first = run();
    const second = run();
    const third = run(); // coalesced with the second
    expect(second).toBe(third);
    await Promise.resolve();
    releases.shift()!();
    await first;
    await new Promise((r) => setImmediate(r));
    releases.shift()!();
    await second;
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(n).toBe(2);
  });

  it("an older scan can't finish after a newer one", async () => {
    // results land in the order the runs started, one at a time
    const results: number[] = [];
    let n = 0;
    const delays = [30, 1];
    const run = serialRunner(async () => {
      const id = n++;
      await new Promise((r) => setTimeout(r, delays[id] ?? 0));
      results.push(id);
    });
    await Promise.all([run(), run()]);
    expect(results).toEqual([0, 1]);
  });
});

describe("completeScan", () => {
  const scanOf = (
    results: { violations: number | null; unknown: number }[],
  ) => {
    let i = 0;
    return jest.fn(async () => ({
      invariant: "x",
      partial: 0,
      old_mode_containers: 0,
      checked_at: `t${i}`,
      ...results[Math.min(i++, results.length - 1)],
    }));
  };
  it("rescans while processes vanished mid-scan, up to a limit", async () => {
    const scan = scanOf([
      { violations: 0, unknown: 2 },
      { violations: 0, unknown: 0 },
    ]);
    expect(await completeScan(scan, { pauseMs: 0 })).toMatchObject({
      unknown: 0,
      scans: 2,
      unknown_before: [2],
    });
    expect(scan).toHaveBeenCalledTimes(2);
    const stuck = scanOf([{ violations: 0, unknown: 1 }]);
    expect(await completeScan(stuck, { pauseMs: 0 })).toMatchObject({
      unknown: 1,
    });
    expect(stuck).toHaveBeenCalledTimes(3);
  });
  it("reports violations at once, never retrying them away", async () => {
    const scan = scanOf([
      { violations: 1, unknown: 1 },
      { violations: 0, unknown: 0 },
    ]);
    expect(await completeScan(scan, { pauseMs: 0 })).toMatchObject({
      violations: 1,
      scans: 1,
    });
    expect(scan).toHaveBeenCalledTimes(1);
  });
});

describe("the running project containers' scan", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  afterEach(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
  });

  it("separate: a failed first listing leaves the inventory unknown and does not use up the startup phase", async () => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    resetOciRuntimeScan();
    const ok = await scanRunningContainersNow("startup", {
      list: async () => {
        throw Error("podman ps failed");
      },
    });
    expect(ok).toBe(false);
    expect(ociRuntimeContainerState().scanned).toBe(false);
    const phases: string[] = [];
    const results = [false, true, true];
    const scan = containerScanner(async (phase) => {
      phases.push(phase);
      return results.shift()!;
    });
    await scan();
    await scan();
    await scan();
    expect(phases).toEqual(["startup", "startup", "periodic"]);
  });

  it("separate: a failed listing after a good scan makes the inventory unknown again (refused)", async () => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    resetOciRuntimeScan();
    expect(
      await scanRunningContainersNow("startup", { list: async () => [] }),
    ).toBe(true);
    expect(ociRuntimeContainerState()).toMatchObject({
      scanned: true,
      unknown: 0,
    });
    expect(
      await scanRunningContainersNow("periodic", {
        list: async () => {
          throw Error("podman inspect failed");
        },
      }),
    ).toBe(false);
    expect(ociRuntimeContainerState().scanned).toBe(false);
  });

  it("keep-id: no scan at all (podman is never asked)", async () => {
    delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    const podman = jest.requireMock("@cocalc/backend/podman").podman;
    podman.mockClear();
    await scanRunningContainersNow("startup");
    await scanRunningContainersNow("periodic");
    expect(podman).not.toHaveBeenCalled();
  });
});

describe("item 2: listing running project containers fails closed", () => {
  const ps = { stdout: "project-a\nproject-b\nproject-c\nproject-d\n" };
  it("only podman's own answers (not running; exists = 1) drop a container; errors keep it with unknown pids", async () => {
    const run = jest.fn(async (args: string[]) => {
      if (args[0] === "ps") return ps;
      const name = args[args.length - 1];
      if (name === "project-a") return { stdout: "true|600|500\n" };
      if (name === "project-b") return { stdout: "false|0|0\n" };
      if (name === "project-c") throw Error("inspect failed");
      if (name === "project-d") throw Error("inspect timed out");
      return { stdout: "" };
    });
    const exists = jest.fn(async (name: string) =>
      name === "project-c" ? false : undefined,
    );
    expect(await listRunningProjectContainers({ run, exists })).toEqual([
      { name: "project-a", init_pid: 600, conmon_pid: 500 },
      { name: "project-d", init_pid: 0, conmon_pid: 0 },
    ]);
  });

  it("a separate host's sandbox runs are not judged as project containers (no false hold)", async () => {
    // they run the project's map and the pinned runtime (sandbox-exec.ts);
    // the OCI runtime scan judges project-* containers only
    const run = jest.fn(async (args: string[]) =>
      args[0] === "ps"
        ? { stdout: `project-a\nsandbox-${P}-1-ab\n` }
        : { stdout: "true|600|500\n" },
    );
    expect(
      await listRunningProjectContainers({ run, exists: async () => true }),
    ).toEqual([{ name: "project-a", init_pid: 600, conmon_pid: 500 }]);
    expect(run.mock.calls[0][0]).toEqual([
      "ps",
      "--filter",
      "name=^project-",
      "--format",
      "{{.Names}}",
    ]);
    expect(
      run.mock.calls.some(([args]) => args.includes(`sandbox-${P}-1-ab`)),
    ).toBe(false);
  });

  it("unparseable pids are kept as 0 (unknown to the judge)", async () => {
    const run = async (args: string[]) =>
      args[0] === "ps" ? { stdout: "project-a\n" } : { stdout: "true|x|\n" };
    expect(
      await listRunningProjectContainers({ run, exists: async () => false }),
    ).toEqual([{ name: "project-a", init_pid: 0, conmon_pid: 0 }]);
  });

  it("container exists: 0 is true, 1 is false, anything else (or a throw) is no evidence", async () => {
    expect(await containerExists("x", async () => ({ exit_code: 0 }))).toBe(
      true,
    );
    expect(await containerExists("x", async () => ({ exit_code: 1 }))).toBe(
      false,
    );
    expect(
      await containerExists("x", async () => ({ exit_code: 125 })),
    ).toBeUndefined();
    expect(
      await containerExists("x", async () => {
        throw Error("boom");
      }),
    ).toBeUndefined();
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkProjectExec,
  parseProjectExecIdentity,
  PROJECT_EXEC_IDENTITY_PATH,
  PROJECT_EXEC_SHA256,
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
const record = (home = "/home/ubuntu", sha = SHA, uid = 1000) =>
  `v1 ubuntu ${uid} ${uid} ${home} ${sha}\n`;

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
      name: "ubuntu",
      uid: 1000,
      gid: 1000,
      home: "/home/ubuntu",
      sha256: SHA,
    });
  });
});

// a fake filesystem: path -> facts (and bytes for files)
type Entry = PathFacts & { data?: Buffer };
function fs(entries: Record<string, Partial<Entry> & { data?: string }>) {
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
    });
  }
  const deps: ProjectExecDeps = {
    async lstat(path) {
      const e = table.get(path);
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
  };
  return { table, deps };
}

// a helper whose bytes hash to PROJECT_EXEC_SHA256 is the render itself;
// these tests pass the expected digest of whatever bytes they install
import { createHash } from "node:crypto";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const HELPER = "#!/usr/bin/env bash\n# the render\n";

function host(over: Record<string, any> = {}, recordText?: string) {
  const expected = sha(HELPER);
  const entries: Record<string, any> = {
    "/": {},
    "/etc": {},
    "/etc/cocalc": {},
    [PROJECT_EXEC_IDENTITY_PATH]: {
      data: recordText ?? record("/home/ubuntu", expected),
    },
    "/home": {},
    "/home/ubuntu": { uid: 1000 },
    "/home/ubuntu/cocalc-host": { uid: 1000 },
    "/home/ubuntu/cocalc-host/bin": { uid: 1000 },
    "/home/ubuntu/cocalc-host/bin/project-exec": {
      data: HELPER,
      uid: 1000,
      mode: 0o755,
    },
    ...over,
  };
  for (const [k, v] of Object.entries(entries))
    if (v == null) delete entries[k];
  return { ...fs(entries), expected };
}

describe("the gate: the record, then the helper it names", () => {
  const check = (h: ReturnType<typeof host>) =>
    checkProjectExec({ deps: h.deps, expectedSha256: h.expected });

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
      { [PROJECT_EXEC_IDENTITY_PATH]: { data: "v1 ubuntu\n" } },
      "record-malformed",
    ],
    ["/home a symlink", { "/home": { type: "symlink" } }, "path-unsafe"],
    ["/home the user's", { "/home": { uid: 1000 } }, "path-unsafe"],
    [
      "the home group-writable",
      { "/home/ubuntu": { uid: 1000, mode: 0o775 } },
      "path-unsafe",
    ],
    [
      "cocalc-host a symlink",
      { "/home/ubuntu/cocalc-host": { type: "symlink", uid: 1000 } },
      "path-unsafe",
    ],
    [
      "bin another user's",
      { "/home/ubuntu/cocalc-host/bin": { uid: 1001 } },
      "path-unsafe",
    ],
    [
      "no bin",
      {
        "/home/ubuntu/cocalc-host/bin": null,
        "/home/ubuntu/cocalc-host/bin/project-exec": null,
      },
      "helper-missing",
    ],
    [
      "no helper",
      { "/home/ubuntu/cocalc-host/bin/project-exec": null },
      "helper-missing",
    ],
    [
      "the helper a symlink",
      {
        "/home/ubuntu/cocalc-host/bin/project-exec": {
          type: "symlink",
          uid: 1000,
        },
      },
      "helper-unsafe",
    ],
    [
      "the helper root's",
      {
        "/home/ubuntu/cocalc-host/bin/project-exec": {
          data: HELPER,
          uid: 0,
          mode: 0o755,
        },
      },
      "helper-unsafe",
    ],
    [
      "the helper group-writable",
      {
        "/home/ubuntu/cocalc-host/bin/project-exec": {
          data: HELPER,
          uid: 1000,
          mode: 0o775,
        },
      },
      "helper-unsafe",
    ],
    [
      "the helper an old render",
      {
        "/home/ubuntu/cocalc-host/bin/project-exec": {
          data: "old\n",
          uid: 1000,
          mode: 0o755,
        },
      },
      "sha-mismatch",
    ],
  ])("%s -> %s", async (_name, over, reason) => {
    expect(await check(host(over))).toEqual({ ok: false, reason });
  });

  it("a record from another release (its digest is not this daemon's)", async () => {
    const h = host({}, record("/home/ubuntu", "f".repeat(64)));
    expect(await check(h)).toEqual({ ok: false, reason: "record-version" });
  });

  it("an exact copy elsewhere is never consulted: the record names the stale one", async () => {
    // the record says ubuntu; a correct copy sits under another user's home
    const h = host({
      "/home/ubuntu/cocalc-host/bin/project-exec": {
        data: "old\n",
        uid: 1000,
        mode: 0o755,
      },
      "/home/other": { uid: 1001 },
      "/home/other/cocalc-host": { uid: 1001 },
      "/home/other/cocalc-host/bin": { uid: 1001 },
      "/home/other/cocalc-host/bin/project-exec": {
        data: HELPER,
        uid: 1001,
        mode: 0o755,
      },
    });
    expect(await check(h)).toEqual({ ok: false, reason: "sha-mismatch" });
  });

  it("an unexpected error is unsafe, never ok", async () => {
    const h = host();
    const deps = {
      ...h.deps,
      lstat: async () => {
        throw Error("EACCES");
      },
    };
    expect(
      await checkProjectExec({ deps, expectedSha256: h.expected }),
    ).toEqual({
      ok: false,
      reason: "record-unsafe",
    });
  });

  it("the real deps read the real paths (nothing is configurable)", () => {
    expect(PROJECT_EXEC_IDENTITY_PATH).toBe(
      "/etc/cocalc/project-exec-identity",
    );
  });
});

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

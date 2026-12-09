export {};

let queryMock: jest.Mock;
let cpMock: jest.Mock;
let getBackupFilesMock: jest.Mock;
let deleteBackupMock: jest.Mock;
let upsertMock: jest.Mock;
let insertMock: jest.Mock;
let releaseMock: jest.Mock;
let createBackupMock: jest.Mock;
let waitLroMock: jest.Mock;
let getLroMock: jest.Mock;
let getProjectFileServerClientMock: jest.Mock;
let applyPendingCopiesMock: jest.Mock;
let flushJupyterNotebooksToDiskMock: jest.Mock;
let getRoutedHostControlClientMock: jest.Mock;
let getExplicitProjectRoutedClientMock: jest.Mock;
let statMock: jest.Mock;

type ProjectMeta = {
  host_id?: string | null;
  state?: string;
  last_edited?: Date | null;
  last_backup?: Date | null;
};

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: queryMock })),
}));

jest.mock("@cocalc/backend/conat", () => ({
  __esModule: true,
  conat: jest.fn(() => ({})),
}));

jest.mock("@cocalc/server/conat/file-server-client", () => ({
  __esModule: true,
  getProjectFileServerClient: (...args: any[]) =>
    getProjectFileServerClientMock(...args),
}));

const assertOversizedFilesAllowedMock = jest.fn(async (_opts: any) => {});
jest.mock("@cocalc/server/projects/oversized-files", () => ({
  ...jest.requireActual("@cocalc/server/projects/oversized-files"),
  assertOversizedFilesAllowed: (opts: any) =>
    assertOversizedFilesAllowedMock(opts),
}));

jest.mock("@cocalc/server/conat/route-client", () => ({
  __esModule: true,
  getExplicitProjectRoutedClient: (...args: any[]) =>
    getExplicitProjectRoutedClientMock(...args),
}));

jest.mock("@cocalc/server/project-host/client", () => ({
  __esModule: true,
  getRoutedHostControlClient: (...args: any[]) =>
    getRoutedHostControlClientMock(...args),
}));

jest.mock("@cocalc/server/conat/api/project-backups", () => ({
  __esModule: true,
  createBackup: (...args: any[]) => createBackupMock(...args),
}));

jest.mock("@cocalc/conat/lro/client", () => ({
  __esModule: true,
  waitForCompletion: (...args: any[]) => waitLroMock(...args),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  getLro: (...args: any[]) => getLroMock(...args),
}));

let startMock: jest.Mock;
jest.mock("@cocalc/server/conat/api/projects", () => ({
  start: (...args: any[]) => startMock(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  ...jest.requireActual("@cocalc/server/bay-config"),
  getConfiguredBayId: () => "bay-0",
}));

jest.mock("./copy-db", () => ({
  __esModule: true,
  CopySnapshotUnavailableError: class CopySnapshotUnavailableError extends Error {},
  upsertCopyRow: (...args: any[]) => upsertMock(...args),
  insertCopyRowIfMissing: (...args: any[]) => insertMock(...args),
  releaseCreatedCopySnapshot: (...args: any[]) => releaseMock(...args),
}));

function makeProjectQuery(projects: Record<string, ProjectMeta | string>) {
  return jest.fn(async (sql: string, params: any[]) => {
    if (!sql.includes("FROM projects")) {
      throw new Error(`unexpected query: ${sql}`);
    }
    if (sql.includes("WHERE project_id = ANY($1)")) {
      const projectIds: string[] = params[0];
      return {
        rows: projectIds.map((project_id) => {
          const meta = projects[project_id];
          const host_id =
            typeof meta === "string" ? meta : (meta?.host_id ?? null);
          return {
            project_id,
            host_id,
            state: typeof meta === "string" ? undefined : meta?.state,
          };
        }),
      };
    }
    if (sql.includes("WHERE project_id = $1")) {
      const project_id: string = params[0];
      const meta = projects[project_id];
      if (!meta || typeof meta === "string") {
        return { rows: [] };
      }
      return {
        rows: [
          {
            last_edited: meta.last_edited ?? null,
            last_backup: meta.last_backup ?? null,
          },
        ],
      };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
}

describe("projects.copyProjectFiles", () => {
  beforeEach(() => {
    jest.resetModules();
    cpMock = jest.fn(async () => undefined);
    statMock = jest.fn(async () => ({
      size: 12,
      mtimeMs: Date.parse("2026-03-31T19:59:56.000Z"),
      isFile: () => true,
    }));
    getBackupFilesMock = jest.fn(async () => []);
    deleteBackupMock = jest.fn(async () => undefined);
    flushJupyterNotebooksToDiskMock = jest.fn(async () => ({ notebooks: [] }));
    const getBackupsMock = jest.fn(async () => []);
    getProjectFileServerClientMock = jest.fn(async () => ({
      cp: (...args: any[]) => cpMock(...args),
      flushJupyterNotebooksToDisk: (...args: any[]) =>
        flushJupyterNotebooksToDiskMock(...args),
      getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
      deleteBackup: (...args: any[]) => deleteBackupMock(...args),
      getBackups: getBackupsMock,
    }));
    upsertMock = jest.fn(async () => true);
    insertMock = jest.fn(async () => true);
    releaseMock = jest.fn(async () => undefined);
    createBackupMock = jest.fn(async () => ({
      op_id: "op",
      scope_type: "project",
      scope_id: "p1",
    }));
    applyPendingCopiesMock = jest.fn(async () => ({ claimed: 1 }));
    getRoutedHostControlClientMock = jest.fn(async () => ({
      applyPendingCopies: (...args: any[]) => applyPendingCopiesMock(...args),
    }));
    getExplicitProjectRoutedClientMock = jest.fn(async () => ({
      fs: jest.fn(() => ({
        stat: (...args: any[]) => statMock(...args),
      })),
    }));
    waitLroMock = jest.fn(async () => ({
      status: "succeeded",
      result: { id: "snap-1" },
    }));
    getLroMock = jest.fn(async () => undefined);
    queryMock = makeProjectQuery({});
    startMock = jest.fn(async () => ({}));
  });

  describe("into or out of an archived project", () => {
    let now: number;
    let starts: string[];
    beforeEach(() => {
      now = 1_000_000;
      jest.spyOn(Date, "now").mockImplementation(() => now);
      starts = [];
    });
    afterEach(() => jest.restoreAllMocks());

    // Archived until the start op says so (onStart may change that).
    function archived(
      projects: Record<string, ProjectMeta>,
      onStart?: (project_id: string) => void,
    ) {
      queryMock = makeProjectQuery(projects);
      startMock = jest.fn(async ({ project_id }) => {
        starts.push(project_id);
        if (onStart) onStart(project_id);
        else projects[project_id].state = "running";
        return {
          op_id: `start-${project_id}`,
          scope_type: "project",
          scope_id: project_id,
        };
      });
    }

    const copy = async (opts: any = {}) => {
      const { copyProjectFiles } = await import("./copy");
      return await copyProjectFiles({
        src: { project_id: "src", path: "/root/a.txt" },
        dests: [{ project_id: "dest", path: "/root/b.txt" }],
        account_id: "acct",
        ...opts,
      });
    };

    it("restores an archived destination before copying into it", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      });
      cpMock = jest.fn(async () => {
        expect(starts).toEqual(["dest"]); // the restore came first
      });
      const steps: string[] = [];
      await copy({ progress: ({ step }) => steps.push(step) });
      expect(startMock).toHaveBeenCalledWith({
        account_id: "acct",
        project_id: "dest",
        wait: false,
      });
      // waited on its start operation, within the copy's time
      expect(waitLroMock).toHaveBeenCalledWith(
        expect.objectContaining({
          op_id: "start-dest",
          timeout_ms: 30 * 60 * 1000,
        }),
      );
      expect(cpMock).toHaveBeenCalledTimes(1);
      expect(steps).toContain("restore-archived");
    });

    it("restores an archived source before collecting from it", async () => {
      archived({
        src: { host_id: "h1", state: "archived" },
        dest: { host_id: "h1" },
      });
      await copy();
      expect(starts).toEqual(["src"]);
      expect(cpMock).toHaveBeenCalledTimes(1);
    });

    it("leaves other projects alone", async () => {
      queryMock = makeProjectQuery({ src: "h1", dest: "h1" });
      await copy();
      expect(startMock).not.toHaveBeenCalled();
    });

    it("waits for a joined start to finish restoring", async () => {
      // a start already in progress: the project stays archived a little
      const projects: Record<string, ProjectMeta> = {
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      };
      archived(projects, () => {
        setTimeout(() => (projects.dest.state = "running"), 300);
      });
      jest.restoreAllMocks(); // real time for the poll
      await copy();
      expect(cpMock).toHaveBeenCalledTimes(1);
    });

    it("copies nothing when the start is refused or fails", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      });
      startMock.mockImplementationOnce(async () => {
        throw new Error("no runtime sponsor");
      });
      await expect(copy()).rejects.toThrow(
        "could not restore archived project dest before copying: Error: no runtime sponsor",
      );
      waitLroMock = jest.fn(async () => ({ status: "failed", error: "boom" }));
      await expect(copy()).rejects.toThrow(
        "could not restore archived project dest before copying: boom",
      );
      expect(cpMock).not.toHaveBeenCalled();
    });

    it("never goes on past the copy's deadline, even if the restore then succeeds", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      });
      waitLroMock = jest.fn(async () => {
        now += 200; // the start took longer than the copy may
        return { status: "succeeded" };
      });
      await expect(copy({ timeout_ms: 100 })).rejects.toThrow(
        "timed out restoring archived project dest before copying",
      );
      expect(cpMock).not.toHaveBeenCalled();
    });

    it("reports a timeout waiting for the start as such, without retrying", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      });
      waitLroMock = jest.fn(async () => {
        now += 200;
        throw new Error("timeout waiting for lro completion");
      });
      await expect(copy({ timeout_ms: 100 })).rejects.toThrow(
        "its restore goes on; copy again once it is done",
      );
      expect(startMock).toHaveBeenCalledTimes(1);
      expect(cpMock).not.toHaveBeenCalled();
    });

    it("starts no more restores after the deadline or a cancel", async () => {
      const dests = [
        { project_id: "d1", path: "/root/b.txt" },
        { project_id: "d2", path: "/root/b.txt" },
      ];
      archived({
        src: { host_id: "h1" },
        d1: { host_id: "h1", state: "archived" },
        d2: { host_id: "h1", state: "archived" },
      });
      waitLroMock = jest.fn(async () => {
        now += 200;
        return { status: "succeeded" };
      });
      await expect(copy({ dests, timeout_ms: 100 })).rejects.toThrow(
        "timed out restoring archived project d1",
      );
      expect(starts).toEqual(["d1"]);

      starts = [];
      archived({
        src: { host_id: "h1" },
        d1: { host_id: "h1", state: "archived" },
        d2: { host_id: "h1", state: "archived" },
      });
      waitLroMock = jest.fn(async () => ({ status: "succeeded" }));
      let canceled = false;
      waitLroMock.mockImplementationOnce(async () => {
        canceled = true;
        return { status: "succeeded" };
      });
      await expect(
        copy({ dests, shouldAbort: async () => canceled }),
      ).rejects.toThrow("copy canceled");
      expect(starts).toEqual(["d1"]);
      expect(cpMock).not.toHaveBeenCalled();
    });

    it("waits for an archive under way, then restores the archived project", async () => {
      const projects: Record<string, ProjectMeta> = {
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archiving" },
      };
      archived(projects);
      jest.restoreAllMocks(); // real time for the poll
      setTimeout(() => (projects.dest.state = "archived"), 300);
      await copy();
      expect(starts).toEqual(["dest"]);
      expect(cpMock).toHaveBeenCalledTimes(1);
    });

    it("waits for an archive under way that is undone, then copies", async () => {
      const projects: Record<string, ProjectMeta> = {
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archiving" },
      };
      archived(projects);
      jest.restoreAllMocks();
      setTimeout(() => (projects.dest.state = "opened"), 300);
      await copy();
      expect(startMock).not.toHaveBeenCalled();
      expect(cpMock).toHaveBeenCalledTimes(1);
    });

    it("never waits on an archive past the copy's deadline", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archiving" },
      });
      const base = queryMock;
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes("state->>'state'")) now += 60; // time passes
        return await base(sql, params);
      });
      await expect(copy({ timeout_ms: 100 })).rejects.toThrow(
        "timed out restoring archived project dest",
      );
      expect(startMock).not.toHaveBeenCalled();
      expect(cpMock).not.toHaveBeenCalled();
    });

    it("writes nothing into a project that began being archived during the copy", async () => {
      // the same-host copy's re-check, right before writing: an archive
      // began after the project was found not archived
      const projects: Record<string, ProjectMeta> = {
        src: { host_id: "h1" },
        dest: { host_id: "h1" },
      };
      queryMock = makeProjectQuery(projects);
      const base = queryMock;
      let reads = 0;
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes("state->>'state'") && ++reads == 2) {
          projects.dest.state = "archiving";
        }
        return await base(sql, params);
      });
      await expect(copy()).rejects.toThrow(
        "project dest began being archived during the copy: copy again once it is restored",
      );
      expect(cpMock).not.toHaveBeenCalled();
      expect(startMock).not.toHaveBeenCalled();
    });

    it("checks again before each of several same-host copies", async () => {
      // an archive begins during the first cp: the second must not run
      const projects: Record<string, ProjectMeta> = {
        src: { host_id: "h1" },
        dest: { host_id: "h1" },
      };
      queryMock = makeProjectQuery(projects);
      cpMock = jest.fn(async () => {
        projects.dest.state = "archiving";
      });
      await expect(
        copy({
          src: {
            project_id: "src",
            base_path: "/root/hw1",
            path: ["/root/hw1/a.txt", "/root/hw1/nested/b.txt"],
          },
          dests: [{ project_id: "dest", path: "/root/submitted" }],
        }),
      ).rejects.toThrow("project dest began being archived during the copy");
      expect(cpMock).toHaveBeenCalledTimes(1);
    });

    it("has no deadline of its own when the copy has none", async () => {
      archived({
        src: { host_id: "h1" },
        dest: { host_id: "h1", state: "archived" },
      });
      await copy({ timeout_ms: 0 });
      expect(waitLroMock).toHaveBeenCalledWith(
        expect.objectContaining({ op_id: "start-dest", timeout_ms: undefined }),
      );
    });
  });

  it("copies same-host absolute path via local cp", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h1" });
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({ queued: 0, local: 1, snapshot_id: undefined });
    expect(cpMock).toHaveBeenCalledTimes(1);
    expect(cpMock).toHaveBeenCalledWith({
      src: { project_id: "src", path: "/root/a.txt" },
      dest: { project_id: "dest", path: "b.txt" },
      options: undefined,
    });
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("stops a same-host cp when the copy call times out", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h1" });
    const { copyProjectFiles } = await import("./copy");
    await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 60_000,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
      options: { recursive: true },
    });

    expect(cpMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { recursive: true, timeout: 60_000 },
      }),
    );
  });

  it("uses exact replacement for same-host course collection copies", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h1" });
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      flush_collaborative: true,
      src: { project_id: "src", path: "assignment" },
      dests: [{ project_id: "dest", path: "collected/student" }],
      options: { recursive: true },
    });

    expect(result).toEqual({
      queued: 0,
      local: 1,
      snapshot_id: undefined,
      source_versions: [],
    });
    expect(cpMock).toHaveBeenCalledWith({
      src: { project_id: "src", path: "assignment" },
      dest: { project_id: "dest", path: "collected/student" },
      options: { recursive: true },
      exact: true,
    });
  });

  it("rejects cross-host copies from /tmp with clear error", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const { copyProjectFiles } = await import("./copy");
    await expect(
      copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        src: { project_id: "src", path: "/tmp/data.bin" },
        dests: [{ project_id: "dest", path: "/root/data.bin" }],
      }),
    ).rejects.toThrow(
      "copying from /tmp across hosts is not supported because /tmp is not backed up",
    );

    expect(cpMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("fails closed when a destination host lacks exact collection support", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const { copyProjectFiles } = await import("./copy");

    await expect(
      copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        flush_collaborative: true,
        src: { project_id: "src", path: "assignment" },
        dests: [{ project_id: "dest", path: "collected/student" }],
      }),
    ).rejects.toThrow("does not support exact collection");
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("queues cross-host absolute copy rows with backup-relative source paths", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "a.txt" }]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_project_id: "src",
        src_path: "a.txt",
        dest_project_id: "dest",
        dest_path: "b.txt",
        snapshot_id: "snap-existing",
        exact: false,
      }),
    );
    expect(getRoutedHostControlClientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host_id: "h2",
        timeout: 5000,
      }),
    );
    expect(applyPendingCopiesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 10,
      }),
    );
    expect(cpMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("treats destination project root as a directory target for remote single-file copies", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "a.txt" }]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_path: "a.txt",
        dest_path: "a.txt",
      }),
    );
    expect(applyPendingCopiesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 10,
      }),
    );
  });

  it("treats /home/user as the project root for remote single-file copies", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "bar.txt" }]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/home/user/bar.txt" },
      dests: [{ project_id: "dest", path: "/home/user" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_path: "bar.txt",
        dest_path: "bar.txt",
      }),
    );
  });

  it("uses a bounded archive fast path for small cross-host copies", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const archive = {
      format: "cocalc-path-copy-tar-gzip-v1",
      archive: Buffer.from("tar"),
      sha256: "sha",
      bytes: 3,
      uncompressed_bytes: 12,
      file_count: 1,
      roots: [{ archive_path: "a.txt", source_path: "a.txt" }],
    };
    const createPathCopyArchiveMock = jest.fn(async () => archive);
    const applyPathCopyArchiveMock = jest.fn(async () => ({ applied: 1 }));
    const sourceVersions = [
      {
        path: "a.ipynb",
        sync_path: ".a.ipynb.sage-jupyter2",
        version: "version-1",
        sha256: "notebook-sha",
        bytes: 123,
        saved_at: "2026-08-21T00:00:00.000Z",
      },
    ];
    flushJupyterNotebooksToDiskMock.mockResolvedValue({
      notebooks: sourceVersions,
    });
    getProjectFileServerClientMock = jest.fn(async ({ project_id }) => {
      if (project_id === "src") {
        return {
          cp: (...args: any[]) => cpMock(...args),
          flushJupyterNotebooksToDisk: (...args: any[]) =>
            flushJupyterNotebooksToDiskMock(...args),
          createPathCopyArchive: (...args: any[]) =>
            createPathCopyArchiveMock(...args),
          getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
          deleteBackup: (...args: any[]) => deleteBackupMock(...args),
          getBackups: jest.fn(async () => []),
        };
      }
      return {
        getCopyCapabilities: jest.fn(async () => ({ exact_replace: true })),
        applyPathCopyArchive: (...args: any[]) =>
          applyPathCopyArchiveMock(...args),
      };
    });

    const progress = jest.fn();
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      progress,
      flush_collaborative: true,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 0,
      local: 0,
      fast_remote: 1,
      snapshot_id: undefined,
      source_versions: sourceVersions,
      archive_sha256: "sha",
      archive_bytes: 3,
    });
    expect(flushJupyterNotebooksToDiskMock).toHaveBeenCalledWith({
      project_id: "src",
      paths: ["a.txt"],
      actor_account_id: "acct",
    });
    expect(createPathCopyArchiveMock).toHaveBeenCalledWith({
      project_id: "src",
      roots: [{ archive_path: "a.txt", source_path: "a.txt" }],
      options: undefined,
      max_archive_bytes: 64 * 1024 * 1024,
      max_uncompressed_bytes: 256 * 1024 * 1024,
      max_files: 20_000,
    });
    expect(applyPathCopyArchiveMock).toHaveBeenCalledWith({
      archive,
      dests: [
        {
          project_id: "dest",
          roots: [{ archive_path: "a.txt", dest_path: "b.txt", exact: true }],
        },
      ],
      options: undefined,
    });
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ step: "save-source" }),
    );
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ step: "archive" }),
    );
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ step: "copy-remote" }),
    );
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();

    applyPathCopyArchiveMock.mockClear();
    const ordinaryResult = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });
    expect(ordinaryResult).toEqual({
      queued: 0,
      local: 0,
      fast_remote: 1,
      snapshot_id: undefined,
      archive_sha256: "sha",
      archive_bytes: 3,
    });
    expect(applyPathCopyArchiveMock).toHaveBeenLastCalledWith({
      archive,
      dests: [
        {
          project_id: "dest",
          roots: [{ archive_path: "a.txt", dest_path: "b.txt" }],
        },
      ],
      options: undefined,
    });
    expect(flushJupyterNotebooksToDiskMock).toHaveBeenCalledTimes(1);
  });

  it("bounds each remote step and names the failing step and host", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const archive = {
      format: "cocalc-path-copy-tar-gzip-v1",
      archive: Buffer.from("tar"),
      sha256: "sha",
      bytes: 3,
      uncompressed_bytes: 12,
      file_count: 1,
      roots: [{ archive_path: "a.txt", source_path: "a.txt" }],
    };
    getProjectFileServerClientMock = jest.fn(async ({ project_id }) => {
      if (project_id === "src") {
        return {
          cp: (...args: any[]) => cpMock(...args),
          createPathCopyArchive: jest.fn(async () => archive),
          getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
          deleteBackup: (...args: any[]) => deleteBackupMock(...args),
          getBackups: jest.fn(async () => []),
        };
      }
      return {
        applyPathCopyArchive: jest.fn(async ({ dests }) => {
          if (dests.length === 0) {
            throw new Error("unsupported path copy archive format");
          }
          throw Object.assign(new Error("timeout"), { code: 408 });
        }),
      };
    });

    const { copyProjectFiles } = await import("./copy");
    const err = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 30 * 60 * 1000,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    }).catch((err) => err);

    expect(`${err?.message}`).toMatch(
      /^copy apply on host h2 for project dest failed after \d+s: timeout$/,
    );
    expect(err.code).toBe(408);
    const timeouts = getProjectFileServerClientMock.mock.calls.map(([opts]) => [
      opts.project_id,
      opts.timeout,
    ]);
    expect(timeouts).toEqual(
      expect.arrayContaining([
        ["dest", 30_000],
        ["dest", 11 * 60_000],
        ["src", 10 * 60_000],
      ]),
    );
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("scales the apply deadline with the destinations on a host", async () => {
    const { copyApplyTimeout } = await import("./copy");
    // The base covers the host's validation and extraction (5 min each).
    expect(copyApplyTimeout(1, 30 * 60_000)).toBe(11 * 60_000);
    expect(copyApplyTimeout(10, 30 * 60_000)).toBe(20 * 60_000);
    // never longer than the operation's own deadline
    expect(copyApplyTimeout(50, 30 * 60_000)).toBe(30 * 60_000);
    expect(copyApplyTimeout(50, 0)).toBe(60 * 60_000);
  });

  it("falls back to the queued backup path when the bounded archive is too large", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "a.txt" }]);
    const createPathCopyArchiveMock = jest.fn(async () => {
      throw new Error("PATH_COPY_ARCHIVE_LIMIT: compressed archive too large");
    });
    getProjectFileServerClientMock = jest.fn(async ({ project_id }) => {
      if (project_id === "src") {
        return {
          cp: (...args: any[]) => cpMock(...args),
          flushJupyterNotebooksToDisk: (...args: any[]) =>
            flushJupyterNotebooksToDiskMock(...args),
          createPathCopyArchive: (...args: any[]) =>
            createPathCopyArchiveMock(...args),
          getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
          deleteBackup: (...args: any[]) => deleteBackupMock(...args),
          getBackups: jest.fn(async () => []),
        };
      }
      return {
        getCopyCapabilities: jest.fn(async () => ({ exact_replace: true })),
        applyPathCopyArchive: jest.fn(async () => ({ applied: 1 })),
      };
    });

    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      flush_collaborative: true,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-1",
      source_versions: [],
    });
    expect(createPathCopyArchiveMock).toHaveBeenCalledTimes(1);
    expect(createBackupMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_path: "a.txt",
        dest_path: "b.txt",
        snapshot_id: "snap-1",
        exact: true,
      }),
    );
    expect(createBackupMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        skip_collab_check: true,
      }),
    );
  });

  it("refuses a backup-based copy that would skip oversized files", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const createPathCopyArchiveMock = jest.fn(async () => {
      throw new Error("PATH_COPY_ARCHIVE_LIMIT: compressed archive too large");
    });
    getProjectFileServerClientMock = jest.fn(async ({ project_id }) => {
      if (project_id === "src") {
        return {
          flushJupyterNotebooksToDisk: (...args: any[]) =>
            flushJupyterNotebooksToDiskMock(...args),
          createPathCopyArchive: (...args: any[]) =>
            createPathCopyArchiveMock(...args),
          getBackups: jest.fn(async () => []),
        };
      }
      return {
        getCopyCapabilities: jest.fn(async () => ({ exact_replace: true })),
      };
    });
    const { OversizedFilesError } = jest.requireActual(
      "@cocalc/server/projects/oversized-files",
    );
    assertOversizedFilesAllowedMock.mockImplementationOnce(async (opts) => {
      throw new OversizedFilesError(opts.action, {
        max_file_bytes: 10_000_000_000,
        count: 1,
        files: [{ path: "data/huge.img", size: 1_000_000_000_000 }],
      });
    });

    const { copyProjectFiles } = await import("./copy");
    await expect(
      copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        flush_collaborative: true,
        src: { project_id: "src", path: "/root/data" },
        dests: [{ project_id: "dest", path: "/root/data" }],
      }),
    ).rejects.toThrow("data/huge.img");
    expect(assertOversizedFilesAllowedMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        project_id: "src",
        paths: ["data"],
        allow_oversized_skip: undefined,
      }),
    );
    expect(createBackupMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("falls back before archiving when the destination host lacks the archive RPC", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "a.txt" }]);
    const createPathCopyArchiveMock = jest.fn(async () => ({
      format: "cocalc-path-copy-tar-gzip-v1",
      archive: Buffer.from("tar"),
      sha256: "sha",
      bytes: 3,
      uncompressed_bytes: 12,
      file_count: 1,
      roots: [{ archive_path: "a.txt", source_path: "a.txt" }],
    }));
    const applyPathCopyArchiveMock = jest.fn(async () => {
      throw new Error(
        "calling remote function 'applyPathCopyArchive': unknown service method 'applyPathCopyArchive'",
      );
    });
    getProjectFileServerClientMock = jest.fn(async ({ project_id }) => {
      if (project_id === "src") {
        return {
          cp: (...args: any[]) => cpMock(...args),
          createPathCopyArchive: (...args: any[]) =>
            createPathCopyArchiveMock(...args),
          getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
          deleteBackup: (...args: any[]) => deleteBackupMock(...args),
          getBackups: jest.fn(async () => []),
        };
      }
      return {
        applyPathCopyArchive: (...args: any[]) =>
          applyPathCopyArchiveMock(...args),
      };
    });

    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-1",
    });
    expect(applyPathCopyArchiveMock).toHaveBeenCalledTimes(1);
    expect(createPathCopyArchiveMock).not.toHaveBeenCalled();
    expect(createBackupMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_path: "a.txt",
        dest_path: "b.txt",
        snapshot_id: "snap-1",
      }),
    );
  });

  it("expands multi-source queue destinations using source basenames", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([
      { name: "a.txt" },
      { name: "b.txt" },
    ]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: ["/root/a.txt", "/root/b.txt"] },
      dests: [{ project_id: "dest", path: "/root/target" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 2,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledTimes(2);
    expect(upsertMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        src_path: "a.txt",
        dest_path: "target/a.txt",
      }),
    );
    expect(upsertMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        src_path: "b.txt",
        dest_path: "target/b.txt",
      }),
    );
  });

  it("queues base-relative cross-host destinations without flattening nested paths", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([
      { name: "lesson.ipynb" },
      { name: "data.csv" },
    ]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: {
        project_id: "src",
        base_path: "/root/assignments/hw1/student",
        path: [
          "/root/assignments/hw1/student/lesson.ipynb",
          "/root/assignments/hw1/student/data/data.csv",
        ],
      },
      dests: [{ project_id: "dest", path: "/root/hw1" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 2,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledTimes(2);
    expect(upsertMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        src_path: "assignments/hw1/student/lesson.ipynb",
        dest_path: "hw1/lesson.ipynb",
      }),
    );
    expect(upsertMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        src_path: "assignments/hw1/student/data/data.csv",
        dest_path: "hw1/data/data.csv",
      }),
    );
  });

  it("copies base-relative same-host destinations without flattening nested paths", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h1" });
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: {
        project_id: "src",
        base_path: "/root/hw1",
        path: ["/root/hw1/a.txt", "/root/hw1/nested/b.txt"],
      },
      dests: [{ project_id: "dest", path: "/root/submitted" }],
      options: { recursive: true, force: false },
    });

    expect(result).toEqual({ queued: 0, local: 2, snapshot_id: undefined });
    expect(cpMock).toHaveBeenCalledTimes(2);
    expect(cpMock).toHaveBeenNthCalledWith(1, {
      src: { project_id: "src", path: "/root/hw1/a.txt" },
      dest: { project_id: "dest", path: "submitted/a.txt" },
      options: { recursive: true, force: false },
    });
    expect(cpMock).toHaveBeenNthCalledWith(2, {
      src: { project_id: "src", path: "/root/hw1/nested/b.txt" },
      dest: { project_id: "dest", path: "submitted/nested/b.txt" },
      options: { recursive: true, force: false },
    });
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("rejects base-relative copies outside the declared base path", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    const { copyProjectFiles } = await import("./copy");
    await expect(
      copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        src: {
          project_id: "src",
          base_path: "/root/hw1",
          path: ["/root/hw2/a.txt"],
        },
        dests: [{ project_id: "dest", path: "/root/out" }],
      }),
    ).rejects.toThrow("src.path must be inside src.base_path");

    expect(cpMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
    expect(createBackupMock).not.toHaveBeenCalled();
  });

  it("uses src_home to normalize absolute source paths instead of hardcoding /root", async () => {
    queryMock = makeProjectQuery({ src: "h1", dest: "h2" });
    getBackupFilesMock.mockResolvedValue([{ name: "x.py" }]);
    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/home/wstein/work/x.py" },
      src_home: "/home/wstein/work",
      dests: [{ project_id: "dest", path: "/root/out" }],
      snapshot_id: "snap-existing",
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-existing",
    });
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        src_path: "x.py",
        dest_path: "out",
      }),
    );
  });

  it("reuses the latest indexed backup when the source file matches the indexed backup", async () => {
    const lastBackup = new Date("2026-03-31T19:59:55.000Z");
    queryMock = makeProjectQuery({
      src: {
        host_id: "h1",
        last_backup: lastBackup,
        last_edited: new Date("2026-03-31T20:01:53.000Z"),
      },
      dest: "h2",
    });
    getProjectFileServerClientMock = jest.fn(async () => ({
      cp: (...args: any[]) => cpMock(...args),
      getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
      deleteBackup: (...args: any[]) => deleteBackupMock(...args),
      getBackups: jest.fn(async () => [
        {
          id: "snap-reuse",
          time: new Date("2026-03-31T19:59:56.000Z"),
          summary: {},
        },
      ]),
    }));
    getBackupFilesMock.mockResolvedValue([
      {
        name: "a.txt",
        isDir: false,
        size: 12,
        mtime: Date.parse("2026-03-31T19:59:56.000Z"),
      },
    ]);

    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-reuse",
    });
    expect(createBackupMock).not.toHaveBeenCalled();
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshot_id: "snap-reuse",
      }),
    );
  });

  it("creates a fresh backup when the source file changed since the indexed backup", async () => {
    queryMock = makeProjectQuery({
      src: {
        host_id: "h1",
        last_backup: new Date("2026-03-31T19:59:55.000Z"),
        last_edited: new Date("2026-03-31T20:01:53.000Z"),
      },
      dest: "h2",
    });
    getProjectFileServerClientMock = jest.fn(async () => ({
      cp: (...args: any[]) => cpMock(...args),
      getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
      deleteBackup: (...args: any[]) => deleteBackupMock(...args),
      getBackups: jest.fn(async () => [
        {
          id: "snap-reuse",
          time: new Date("2026-03-31T19:59:56.000Z"),
          summary: {},
        },
      ]),
    }));
    statMock = jest.fn(async () => ({
      size: 99,
      mtimeMs: Date.parse("2026-03-31T20:01:56.000Z"),
      isFile: () => true,
    }));
    getBackupFilesMock.mockResolvedValue([
      {
        name: "a.txt",
        isDir: false,
        size: 12,
        mtime: Date.parse("2026-03-31T19:59:56.000Z"),
      },
    ]);
    getLroMock = jest.fn(async () => ({
      op_id: "op",
      scope_type: "project",
      scope_id: "p1",
      status: "succeeded",
      result: { id: "snap-new" },
    }));
    waitLroMock = jest.fn(async ({ getSummary }) => {
      expect(typeof getSummary).toBe("function");
      return await getSummary();
    });

    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-new",
    });
    expect(createBackupMock).toHaveBeenCalledTimes(1);
    expect(waitLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        op_id: "op",
        scope_type: "project",
        scope_id: "p1",
        timeout_ms: 30 * 60 * 1000,
        getSummary: expect.any(Function),
      }),
    );
    expect(getLroMock).toHaveBeenCalledWith("op");
  });

  it("falls back to creating a new backup when the reused snapshot lacks the requested path", async () => {
    const lastBackup = new Date("2026-03-31T19:59:55.000Z");
    queryMock = makeProjectQuery({
      src: {
        host_id: "h1",
        last_backup: lastBackup,
        last_edited: new Date("2026-03-31T19:59:53.000Z"),
      },
      dest: "h2",
    });
    const getBackupsMock = jest.fn(async () => [
      {
        id: "snap-reuse",
        time: new Date("2026-03-31T19:59:56.000Z"),
        summary: {},
      },
    ]);
    getProjectFileServerClientMock = jest.fn(async () => ({
      cp: (...args: any[]) => cpMock(...args),
      getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
      deleteBackup: (...args: any[]) => deleteBackupMock(...args),
      getBackups: getBackupsMock,
    }));
    getBackupFilesMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: "a.txt" }]);
    waitLroMock = jest.fn(async () => ({
      status: "succeeded",
      result: { id: "snap-new" },
    }));

    const { copyProjectFiles } = await import("./copy");
    const result = await copyProjectFiles({
      account_id: "acct",
      timeout_ms: 0,
      src: { project_id: "src", path: "/root/a.txt" },
      dests: [{ project_id: "dest", path: "/root/b.txt" }],
    });

    expect(result).toEqual({
      queued: 1,
      local: 0,
      snapshot_id: "snap-new",
    });
    expect(createBackupMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshot_id: "snap-new",
      }),
    );
  });

  describe("ownership of the copy's backup", () => {
    // A cross-host copy whose source changed since its latest backup, so the
    // copy asks for a new backup.
    async function copyWithNewBackup(lro: any) {
      queryMock = makeProjectQuery({
        src: { host_id: "h1", last_backup: null, last_edited: null },
        dest: "h2",
      });
      getProjectFileServerClientMock = jest.fn(async () => ({
        cp: (...args: any[]) => cpMock(...args),
        getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
        deleteBackup: (...args: any[]) => deleteBackupMock(...args),
        getBackups: jest.fn(async () => []),
      }));
      getBackupFilesMock.mockResolvedValue([{ name: "a.txt" }]);
      waitLroMock = jest.fn(async () => ({
        status: "succeeded",
        result: { id: "snap-new" },
      }));
      getLroMock = jest.fn(async () => lro);
      const { copyProjectFiles } = await import("./copy");
      await copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        op_id: "copy-op-1",
        src: { project_id: "src", path: "/root/a.txt" },
        dests: [{ project_id: "dest", path: "/root/b.txt" }],
      });
      return upsertMock.mock.calls[0][0];
    }
    const OWN_KEY = "project-backup:copy:src:copy-op-1";

    it("asks for the backup under its own key, not the project's shared one", async () => {
      const { backupLroDedupeKey } = await import("./backup-lro");
      await copyWithNewBackup(undefined);
      const opts = createBackupMock.mock.calls[0][1];
      expect(opts.dedupe_key).toBe(OWN_KEY);
      expect(opts.dedupe_key).not.toBe(backupLroDedupeKey("src"));
    });

    it("owns a backup that ran as its own operation on this bay", async () => {
      const row = await copyWithNewBackup({
        dedupe_key: OWN_KEY,
        input: { owning_bay_id: "bay-0" },
      });
      expect(row.snapshot_id).toBe("snap-new");
      expect(row.snapshot_created).toBe(true);
    });

    it("does not own a backup it joined (another operation's key)", async () => {
      const row = await copyWithNewBackup({
        dedupe_key: "project-backup:src",
        input: { owning_bay_id: "bay-0" },
      });
      expect(row.snapshot_created).toBe(false);
    });

    it("does not own a backup another bay ran, even under its own key", async () => {
      const row = await copyWithNewBackup({
        dedupe_key: OWN_KEY,
        input: { owning_bay_id: "bay-1" },
      });
      expect(row.snapshot_created).toBe(false);
    });

    it("does not own a backup whose operation it cannot read or place", async () => {
      expect((await copyWithNewBackup(undefined)).snapshot_created).toBe(false);
      jest.resetModules();
      upsertMock = jest.fn(async () => true);
      const row = await copyWithNewBackup({ dedupe_key: OWN_KEY, input: {} });
      expect(row.snapshot_created).toBe(false);
    });

    it("keeps one key per copy operation, so a retry joins its own backup", async () => {
      const { copyBackupDedupeKey } = await import("./copy");
      const key = copyBackupDedupeKey({
        project_id: "src",
        op_id: "copy-op-1",
      });
      expect(
        copyBackupDedupeKey({ project_id: "src", op_id: "copy-op-1" }),
      ).toBe(key);
      // Without an operation every call gets a key of its own.
      expect(copyBackupDedupeKey({ project_id: "src" })).not.toBe(
        copyBackupDedupeKey({ project_id: "src" }),
      );
    });

    it("never owns a reused backup", async () => {
      queryMock = makeProjectQuery({
        src: {
          host_id: "h1",
          last_backup: new Date("2026-03-31T19:59:55.000Z"),
          last_edited: new Date("2026-03-31T20:01:53.000Z"),
        },
        dest: "h2",
      });
      getProjectFileServerClientMock = jest.fn(async () => ({
        cp: (...args: any[]) => cpMock(...args),
        getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
        deleteBackup: (...args: any[]) => deleteBackupMock(...args),
        getBackups: jest.fn(async () => [
          {
            id: "snap-reuse",
            time: new Date("2026-03-31T19:59:56.000Z"),
            summary: {},
          },
        ]),
      }));
      getBackupFilesMock.mockResolvedValue([
        {
          name: "a.txt",
          isDir: false,
          size: 12,
          mtime: Date.parse("2026-03-31T19:59:56.000Z"),
        },
      ]);
      const { copyProjectFiles } = await import("./copy");
      await copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        op_id: "copy-op-1",
        src: { project_id: "src", path: "/root/a.txt" },
        dests: [{ project_id: "dest", path: "/root/b.txt" }],
      });
      expect(createBackupMock).not.toHaveBeenCalled();
      expect(upsertMock.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          snapshot_id: "snap-reuse",
          snapshot_created: false,
        }),
      );
    });

    it("owns the new backup it makes when a reused one lacks the path", async () => {
      queryMock = makeProjectQuery({
        src: {
          host_id: "h1",
          last_backup: new Date("2026-03-31T19:59:55.000Z"),
          last_edited: new Date("2026-03-31T19:59:53.000Z"),
        },
        dest: "h2",
      });
      getProjectFileServerClientMock = jest.fn(async () => ({
        cp: (...args: any[]) => cpMock(...args),
        getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
        deleteBackup: (...args: any[]) => deleteBackupMock(...args),
        getBackups: jest.fn(async () => [
          {
            id: "snap-reuse",
            time: new Date("2026-03-31T19:59:56.000Z"),
            summary: {},
          },
        ]),
      }));
      getBackupFilesMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ name: "a.txt" }]);
      waitLroMock = jest.fn(async () => ({
        status: "succeeded",
        result: { id: "snap-new" },
      }));
      getLroMock = jest.fn(async () => ({
        dedupe_key: OWN_KEY,
        input: { owning_bay_id: "bay-0" },
      }));
      const { copyProjectFiles } = await import("./copy");
      await copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        op_id: "copy-op-1",
        src: { project_id: "src", path: "/root/a.txt" },
        dests: [{ project_id: "dest", path: "/root/b.txt" }],
      });
      expect(upsertMock.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          snapshot_id: "snap-new",
          snapshot_created: true,
        }),
      );
    });
  });

  describe("a backup that cleanup claimed or a copy that fails", () => {
    const OWN_KEY = "project-backup:copy:src:copy-op-1";
    function setup({ reusable }: { reusable: boolean }) {
      queryMock = makeProjectQuery({
        src: reusable
          ? {
              host_id: "h1",
              last_backup: new Date("2026-03-31T19:59:55.000Z"),
              last_edited: new Date("2026-03-31T19:59:53.000Z"),
            }
          : { host_id: "h1", last_backup: null, last_edited: null },
        dest: "h2",
      });
      getProjectFileServerClientMock = jest.fn(async () => ({
        cp: (...args: any[]) => cpMock(...args),
        getBackupFiles: (...args: any[]) => getBackupFilesMock(...args),
        deleteBackup: (...args: any[]) => deleteBackupMock(...args),
        getBackups: jest.fn(async () =>
          reusable
            ? [
                {
                  id: "snap-reuse",
                  time: new Date("2026-03-31T19:59:56.000Z"),
                  summary: {},
                },
              ]
            : [],
        ),
      }));
      getBackupFilesMock.mockResolvedValue([
        {
          name: "a.txt",
          isDir: false,
          size: 12,
          mtime: Date.parse("2026-03-31T19:59:56.000Z"),
        },
      ]);
      waitLroMock = jest.fn(async () => ({
        status: "succeeded",
        result: { id: "snap-new" },
      }));
      getLroMock = jest.fn(async () => ({
        dedupe_key: OWN_KEY,
        input: { owning_bay_id: "bay-0" },
      }));
    }
    async function copy() {
      const { copyProjectFiles } = await import("./copy");
      return await copyProjectFiles({
        account_id: "acct",
        timeout_ms: 0,
        op_id: "copy-op-1",
        src: { project_id: "src", path: "/root/a.txt" },
        dests: [{ project_id: "dest", path: "/root/b.txt" }],
      });
    }

    it("makes its own backup when the reused one was claimed for deletion", async () => {
      setup({ reusable: true });
      const { CopySnapshotUnavailableError } = await import("./copy-db");
      upsertMock.mockRejectedValueOnce(
        new (CopySnapshotUnavailableError as any)("snap-reuse"),
      );
      await copy();
      expect(createBackupMock).toHaveBeenCalledTimes(1);
      expect(upsertMock.mock.calls.map(([row]) => row.snapshot_id)).toEqual([
        "snap-reuse",
        "snap-new",
      ]);
      expect(upsertMock.mock.calls[1][0].snapshot_created).toBe(true);
    });

    it("(control) other queueing errors are not retried with a new backup", async () => {
      setup({ reusable: true });
      upsertMock.mockRejectedValueOnce(new Error("database down"));
      await expect(copy()).rejects.toThrow("database down");
      expect(createBackupMock).not.toHaveBeenCalled();
      expect(releaseMock).not.toHaveBeenCalled();
    });

    it("hands a failed copy's own backup to the checked cleanup, never deleting it directly", async () => {
      setup({ reusable: false });
      upsertMock.mockRejectedValueOnce(new Error("database down"));
      await expect(copy()).rejects.toThrow("database down");
      expect(deleteBackupMock).not.toHaveBeenCalled();
      expect(releaseMock).toHaveBeenCalledWith({
        src_project_id: "src",
        snapshot_id: "snap-new",
      });
    });

    it("leaves a reused backup alone when the copy fails", async () => {
      setup({ reusable: true });
      upsertMock.mockRejectedValueOnce(new Error("database down"));
      await expect(copy()).rejects.toThrow("database down");
      expect(deleteBackupMock).not.toHaveBeenCalled();
      expect(releaseMock).not.toHaveBeenCalled();
    });
  });
});

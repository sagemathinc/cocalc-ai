/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  copyPaths,
  deleteFiles,
  deleteMatchingFiles,
  moveFiles,
  renameFile,
} from "./file-operations";

const mockDeleteSnapshot = jest.fn();
const mockPruneSnapshotPath = jest.fn();

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    browser_id: "browser-1",
    conat_client: {
      hub: {
        projects: {
          deleteSnapshot: (...args: any[]) => mockDeleteSnapshot(...args),
          pruneSnapshotPath: (...args: any[]) => mockPruneSnapshotPath(...args),
        },
      },
    },
  },
}));

const mockConfirmReplaceFiles = jest.fn();
jest.mock("@cocalc/frontend/project/confirm-replace-files", () => ({
  confirmReplaceFiles: (...args: any[]) => mockConfirmReplaceFiles(...args),
}));

const mockMigrateStarsOnMove = jest.fn();
jest.mock("@cocalc/frontend/project/page/flyouts/store", () => ({
  migrateStarsOnMove: (...args: any[]) => mockMigrateStarsOnMove(...args),
}));

// Paths that exist, true for a folder; move behaves like the sandbox's.
function fakeFilesystem(existing: Record<string, boolean>) {
  const move = jest.fn(
    async (_src: string, dest: string, options?: { overwrite?: boolean }) => {
      if (existing[dest] != null && !options?.overwrite) {
        throw Object.assign(new Error(`EEXIST: file already exists, ${dest}`), {
          code: "EEXIST",
        });
      }
    },
  );
  const stat = jest.fn(async (path: string) => ({
    isDirectory: () => existing[path],
  }));
  return { move, stat };
}

describe("move and rename never replace a file without asking", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function runMove(filesystem, src = ["/home/user/a", "/home/user/b"]) {
    const setActivity = jest.fn();
    const log = jest.fn();
    await moveFiles({
      src,
      dest: "/home/user/old",
      projectId: "project-1",
      fs: () => filesystem as any,
      setActivity,
      log,
    });
    return { log, final: setActivity.mock.calls.at(-1)[0] };
  }

  it("moves without a question when nothing is in the way", async () => {
    const filesystem = fakeFilesystem({});
    const { log, final } = await runMove(filesystem);
    expect(mockConfirmReplaceFiles).not.toHaveBeenCalled();
    expect(filesystem.move).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0].files).toEqual([
      "/home/user/a",
      "/home/user/b",
    ]);
    expect(final.error).toBeUndefined();
  });

  it("keeps the existing file when the person says no", async () => {
    const filesystem = fakeFilesystem({ "/home/user/old/a": false });
    mockConfirmReplaceFiles.mockResolvedValue(false);
    const { log, final } = await runMove(filesystem);
    expect(mockConfirmReplaceFiles).toHaveBeenCalledWith(["/home/user/old/a"]);
    expect(
      filesystem.move.mock.calls.some(([, , options]) => options?.overwrite),
    ).toBe(false);
    // the other file is moved, and only that one is logged and starred
    expect(log.mock.calls[0][0].files).toEqual(["/home/user/b"]);
    expect(mockMigrateStarsOnMove).toHaveBeenCalledWith(
      "project-1",
      ["/home/user/b"],
      "/home/user/old",
    );
    expect(final.error).toBeUndefined();
  });

  it("replaces only the confirmed file when the person says yes", async () => {
    const filesystem = fakeFilesystem({ "/home/user/old/a": false });
    mockConfirmReplaceFiles.mockResolvedValue(true);
    await runMove(filesystem);
    expect(
      filesystem.move.mock.calls.filter(([, , options]) => options?.overwrite),
    ).toEqual([["/home/user/a", "/home/user/old/a", { overwrite: true }]]);
  });

  it("never replaces a folder", async () => {
    const filesystem = fakeFilesystem({ "/home/user/old/a": true });
    const { final } = await runMove(filesystem);
    expect(mockConfirmReplaceFiles).not.toHaveBeenCalled();
    expect(`${final.error}`).toContain("a folder already exists");
    expect(filesystem.move).toHaveBeenCalledTimes(2);
  });

  it("asks when Lite reports the file that is in the way", async () => {
    const filesystem = fakeFilesystem({});
    filesystem.stat.mockResolvedValue({ isDirectory: () => false });
    filesystem.move.mockRejectedValueOnce(new Error("dest already exists."));
    mockConfirmReplaceFiles.mockResolvedValue(false);
    await runMove(filesystem, ["/home/user/a"]);
    expect(mockConfirmReplaceFiles).toHaveBeenCalledTimes(1);
  });

  it("asks before a rename replaces a file", async () => {
    const filesystem = fakeFilesystem({ "/home/user/b": false });
    mockConfirmReplaceFiles.mockResolvedValue(false);
    const log = jest.fn();
    await renameFile({
      src: "/home/user/a",
      dest: "/home/user/b",
      fs: () => filesystem as any,
      isDir: async () => false,
      setActivity: jest.fn(),
      log,
    });
    expect(mockConfirmReplaceFiles).toHaveBeenCalledWith(["/home/user/b"]);
    expect(filesystem.move).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("project redux file operations", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("copies normalized paths and logs directory destinations", async () => {
    const cp = jest.fn().mockResolvedValue(undefined);
    const setActivity = jest.fn();
    const log = jest.fn();

    await copyPaths({
      src: ["/src/dir", "/src/file.txt"],
      dest: "/dest",
      fs: () => ({ cp }) as any,
      setActivity,
      log,
      appendSlashToDirectoryPaths: jest
        .fn()
        .mockResolvedValue(["/src/dir/", "/src/file.txt"]),
    });

    expect(log).toHaveBeenCalledWith({
      event: "file_action",
      action: "copied",
      files: ["/src/dir/", "/src/file.txt"],
      count: 2,
      dest: "/dest/",
    });
    expect(cp).toHaveBeenCalledWith(["/src/dir", "/src/file.txt"], "/dest", {
      recursive: true,
      reflink: true,
    });
    expect(setActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({ stop: "" }),
    );
  });

  it("uses slash-normalized source paths when copying only directory contents", async () => {
    const cp = jest.fn().mockResolvedValue(undefined);

    await copyPaths({
      src: ["/src/dir"],
      dest: "/dest",
      only_contents: true,
      fs: () => ({ cp }) as any,
      setActivity: jest.fn(),
      log: jest.fn(),
      appendSlashToDirectoryPaths: jest.fn().mockResolvedValue(["/src/dir/"]),
    });

    expect(cp).toHaveBeenCalledWith(["/src/dir/"], "/dest", {
      recursive: true,
      reflink: true,
    });
  });

  it("copies a single source to an exact destination path", async () => {
    const cp = jest.fn().mockResolvedValue(undefined);
    const log = jest.fn();

    await copyPaths({
      src: "/src/file.txt",
      dest: "/src/file-1.txt",
      fs: () => ({ cp }) as any,
      setActivity: jest.fn(),
      log,
      appendSlashToDirectoryPaths: jest
        .fn()
        .mockResolvedValue(["/src/file.txt"]),
    });

    expect(log).toHaveBeenCalledWith({
      event: "file_action",
      action: "copied",
      files: ["/src/file.txt"],
      count: 1,
      dest: "/src/file-1.txt",
    });
    expect(cp).toHaveBeenCalledWith("/src/file.txt", "/src/file-1.txt", {
      recursive: true,
      reflink: true,
    });
  });

  it("passes no-overwrite copy options through to the filesystem client", async () => {
    const cp = jest.fn().mockResolvedValue(undefined);

    await copyPaths({
      src: "/opt/examples",
      dest: "/home/user/examples",
      options: { force: false, errorOnExist: true },
      fs: () => ({ cp }) as any,
      setActivity: jest.fn(),
      log: jest.fn(),
      appendSlashToDirectoryPaths: jest
        .fn()
        .mockResolvedValue(["/opt/examples"]),
    });

    expect(cp).toHaveBeenCalledWith("/opt/examples", "/home/user/examples", {
      recursive: true,
      reflink: true,
      force: false,
      errorOnExist: true,
    });
  });

  it("deletes matching fd results and returns the selected paths", async () => {
    const fd = jest.fn().mockResolvedValue({
      stdout: Buffer.from("keep.txt\nskip.log\n"),
    });
    const deleteFiles = jest.fn().mockResolvedValue(undefined);

    const deleted = await deleteMatchingFiles({
      path: "/tmp",
      filter: (path) => path.endsWith(".txt"),
      fs: () => ({ fd }) as any,
      deleteFiles,
    });

    expect(fd).toHaveBeenCalledWith("/tmp", {
      options: ["-H", "-I", "-d", "1"],
    });
    expect(deleteFiles).toHaveBeenCalledWith({ paths: ["/tmp/keep.txt"] });
    expect(deleted).toEqual(["/tmp/keep.txt"]);
  });

  it("deletes what a cut-off listing shows, then fails", async () => {
    const fd = jest.fn().mockResolvedValue({
      // The last line is only part of a path.
      stdout: Buffer.from("a.txt\nb.log\nc.txt"),
      truncated: true,
    });
    const deleteFiles = jest.fn().mockResolvedValue(undefined);

    await expect(
      deleteMatchingFiles({
        path: "/tmp",
        filter: (path) => path.endsWith(".txt"),
        fs: () => ({ fd }) as any,
        deleteFiles,
      }),
    ).rejects.toThrow("stopped early");
    expect(deleteFiles.mock.calls).toEqual([[{ paths: ["/tmp/a.txt"] }]]);
  });

  it("fails on a cut-off listing without any match", async () => {
    const deleteFiles = jest.fn();
    await expect(
      deleteMatchingFiles({
        path: "/tmp",
        filter: () => true,
        fs: () =>
          ({
            fd: async () => ({ stdout: Buffer.from(""), truncated: true }),
          }) as any,
        deleteFiles,
      }),
    ).rejects.toThrow("stopped early");
    expect(deleteFiles).not.toHaveBeenCalled();
  });

  it("allows a snapshot deletion up to 60 seconds", async () => {
    await deleteFiles({
      paths: [".snapshots/manual-1"],
      projectId: "project-1",
      fs: () => ({ rm: jest.fn() }) as any,
      setActivity: jest.fn(),
      log: jest.fn(),
    });

    expect(mockDeleteSnapshot).toHaveBeenCalledWith({
      browser_id: "browser-1",
      project_id: "project-1",
      name: "manual-1",
      timeout: 60 * 1000,
    });
  });

  it("prunes ordinary paths from snapshots before deleting live files", async () => {
    const rm = jest.fn().mockResolvedValue(undefined);
    const setActivity = jest.fn();
    const log = jest.fn();

    await deleteFiles({
      paths: ["/home/user/large"],
      deleteFromSnapshots: true,
      projectId: "project-1",
      fs: () => ({ rm }) as any,
      setActivity,
      log,
    });

    expect(mockPruneSnapshotPath).toHaveBeenCalledWith({
      browser_id: "browser-1",
      project_id: "project-1",
      path: "/home/user/large",
      timeout: 10 * 60 * 1000,
    });
    expect(rm).toHaveBeenCalledWith(["/home/user/large"], {
      force: true,
      recursive: true,
      sudo: false,
    });
    expect(mockPruneSnapshotPath.mock.invocationCallOrder[0]).toBeLessThan(
      rm.mock.invocationCallOrder[0],
    );
  });

  it("prunes snapshot-entry relative paths without deleting read-only snapshot files", async () => {
    const rm = jest.fn().mockResolvedValue(undefined);

    await deleteFiles({
      paths: [".snapshots/manual-1/large/data"],
      deleteFromSnapshots: true,
      projectId: "project-1",
      fs: () => ({ rm }) as any,
      setActivity: jest.fn(),
      log: jest.fn(),
    });

    expect(mockPruneSnapshotPath).toHaveBeenCalledWith({
      browser_id: "browser-1",
      project_id: "project-1",
      path: "large/data",
      timeout: 10 * 60 * 1000,
    });
    expect(rm).not.toHaveBeenCalled();
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { copyPaths, deleteFiles, deleteMatchingFiles } from "./file-operations";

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
      timeout: 5_000,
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

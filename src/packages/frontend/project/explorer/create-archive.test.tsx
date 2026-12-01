/** @jest-environment jsdom */

import {
  ARCHIVE_TIMEOUT_MS,
  STALE_DOWNLOAD_ARCHIVE_MS,
  createArchive,
  createDownloadArchive,
  removeStaleDownloadArchives,
} from "./create-archive";

const ensureProjectScratchVolume = jest.fn();
const exec = jest.fn();

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    exec: (...args: any[]) => exec(...args),
    conat_client: {
      hub: {
        projects: {
          ensureProjectScratchVolume: (...args: any[]) =>
            ensureProjectScratchVolume(...args),
        },
      },
    },
  },
}));

describe("createArchive", () => {
  beforeEach(() => {
    ensureProjectScratchVolume.mockReset();
    ensureProjectScratchVolume.mockResolvedValue(undefined);
    exec.mockReset();
    exec.mockResolvedValue({ stdout: "", stderr: "", exit_code: 0 });
  });

  function expectCompressInProject(files: string[], out: RegExp) {
    expect(
      exec.mock.calls.filter(([opts]) => opts.command === "ouch"),
    ).toHaveLength(1);
    expect(exec).toHaveBeenCalledWith({
      project_id: "project-1",
      path: "",
      command: "ouch",
      args: [
        "compress",
        "--yes",
        "--quiet",
        "--",
        ...files,
        expect.stringMatching(out),
      ],
      err_on_exit: false,
      timeout: ARCHIVE_TIMEOUT_MS / 1000,
    });
  }

  it("normalizes zip archive targets so existing archive suffixes do not produce invalid paths", async () => {
    const ouch = jest.fn();
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ ouch, rename, rm }),
    };

    const finalPath = await createArchive({
      path: "/btrfs/project-1",
      files: ["cowasm.tar"],
      target: "cowasm.tar",
      format: "zip",
      actions,
    });

    expectCompressInProject(
      ["cowasm.tar"],
      /^\/btrfs\/project-1\/\.cocalc-archive-.*-cowasm\.zip$/,
    );
    expect(ouch).not.toHaveBeenCalled();
    expect(rename).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\/btrfs\/project-1\/\.cocalc-archive-.*-cowasm\.zip$/,
      ),
      "/btrfs/project-1/cowasm.zip",
    );
    expect(finalPath).toBe("/btrfs/project-1/cowasm.zip");
  });

  it("preserves ordinary dotted target names when adding an archive suffix", async () => {
    const ouch = jest.fn();
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ ouch, rename, rm }),
    };

    await createArchive({
      path: "/btrfs/project-1",
      files: ["report.md"],
      target: "release.v1",
      format: "zip",
      actions,
    });

    expectCompressInProject(
      ["report.md"],
      /^\/btrfs\/project-1\/\.cocalc-archive-.*-release\.v1\.zip$/,
    );
    expect(ouch).not.toHaveBeenCalled();
    expect(rename).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\/btrfs\/project-1\/\.cocalc-archive-.*-release\.v1\.zip$/,
      ),
      "/btrfs/project-1/release.v1.zip",
    );
  });

  it("passes file names that look like options after --", async () => {
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ rename, rm }),
    };

    await createArchive({
      path: "/btrfs/project-1",
      files: ["-x", "--help"],
      target: "dashes",
      format: "zip",
      actions,
    });

    expectCompressInProject(
      ["-x", "--help"],
      /^\/btrfs\/project-1\/\.cocalc-archive-.*-dashes\.zip$/,
    );
    const args = exec.mock.calls[0][0].args;
    expect(args.indexOf("--")).toBeLessThan(args.indexOf("-x"));
  });

  it("cleans up the temporary archive and reports a failed compress", async () => {
    exec.mockResolvedValue({ stdout: "", stderr: "disk full", exit_code: 1 });
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ rename, rm }),
    };

    await expect(
      createArchive({
        path: "/btrfs/project-1",
        files: ["big"],
        target: "backup",
        format: "tar.gz",
        actions,
      }),
    ).rejects.toThrow("disk full");

    expect(rename).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledTimes(2);
    expect(rm).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^\/btrfs\/project-1\/\.cocalc-archive-.*-backup\.tar\.gz$/,
      ),
      { force: true },
    );
  });

  it("cleans up the temporary archive when the project exec itself fails", async () => {
    exec.mockRejectedValue(new Error("timeout"));
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ rename, rm }),
    };

    await expect(
      createArchive({
        path: "/btrfs/project-1",
        files: ["big"],
        target: "backup",
        format: "tar.gz",
        actions,
      }),
    ).rejects.toThrow("timeout");

    expect(rename).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledTimes(2);
    expect(rm).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^\/btrfs\/project-1\/\.cocalc-archive-.*-backup\.tar\.gz$/,
      ),
      { force: true },
    );
  });

  it("creates download archives in project scratch storage", async () => {
    const ouch = jest.fn();
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const writeFile = jest.fn(async () => undefined);
    const onProgress = jest.fn();
    const actions = {
      project_id: "project-1",
      fs: () => ({ ouch, rename, rm, writeFile }),
    };

    const archive = await createDownloadArchive({
      files: ["a", "b"],
      target: "selection",
      format: "zip",
      actions,
      onProgress,
    });

    expect(onProgress.mock.calls.map(([stage]) => stage)).toEqual([
      "scratch",
      "cleanup",
      "compress",
    ]);
    expect(ensureProjectScratchVolume).toHaveBeenCalledWith({
      project_id: "project-1",
    });
    expect(writeFile).toHaveBeenCalledWith(
      expect.stringMatching(/^\/tmp\/\.cocalc-download-archive-check-/),
      "",
    );
    const marker = writeFile.mock.calls[0][0];
    expect(exec).toHaveBeenCalledWith({
      project_id: "project-1",
      path: "",
      command: "/usr/bin/test",
      args: ["-e", marker],
      err_on_exit: false,
    });
    expect(rm).toHaveBeenCalledWith(marker, { force: true });
    expectCompressInProject(
      ["a", "b"],
      /^\/tmp\/\.cocalc-archive-.*-\.cocalc-download-archive-.*-selection\.zip$/,
    );
    expect(ouch).not.toHaveBeenCalled();
    expect(rename).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\/tmp\/\.cocalc-archive-.*-\.cocalc-download-archive-.*-selection\.zip$/,
      ),
      expect.stringMatching(
        /^\/tmp\/\.cocalc-download-archive-.*-selection\.zip$/,
      ),
    );
    expect(archive).toEqual({
      path: expect.stringMatching(
        /^\/tmp\/\.cocalc-download-archive-.*-selection\.zip$/,
      ),
      filename: "selection.zip",
    });
    expect(archive.path).toContain(".cocalc-download-archive-");
  });

  it("refuses a download archive when the project does not see the scratch /tmp", async () => {
    exec.mockImplementation(async (opts) => ({
      stdout: "",
      stderr: "",
      exit_code: opts.command === "/usr/bin/test" ? 1 : 0,
    }));
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const writeFile = jest.fn(async () => undefined);
    const readdir = jest.fn(async () => []);
    const actions = {
      project_id: "project-1",
      fs: () => ({ rename, rm, writeFile, readdir }),
    };

    await expect(
      createDownloadArchive({
        files: ["a"],
        target: "selection",
        format: "zip",
        actions,
      }),
    ).rejects.toThrow("Restart the project");

    const marker = writeFile.mock.calls[0][0];
    expect(rm).toHaveBeenCalledWith(marker, { force: true });
    expect(
      exec.mock.calls.filter(([opts]) => opts.command === "ouch"),
    ).toHaveLength(0);
    expect(readdir).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });

  it("sanitizes download archive filenames but preserves the requested suffix", async () => {
    const ouch = jest.fn();
    const rename = jest.fn(async () => undefined);
    const rm = jest.fn(async () => undefined);
    const writeFile = jest.fn(async () => undefined);
    const actions = {
      project_id: "project-1",
      fs: () => ({ ouch, rename, rm, writeFile }),
    };

    const archive = await createDownloadArchive({
      files: ["a", "b"],
      target: "../selection.tar.gz",
      format: "zip",
      actions,
    });

    expect(archive.filename).toBe("selection.zip");
    expect(archive.path).toMatch(
      /^\/tmp\/\.cocalc-download-archive-.*-selection\.zip$/,
    );
  });

  it("garbage-collects stale hidden download archives only", async () => {
    const now = new Date("2026-06-12T18:00:00.000Z").valueOf();
    const stale = ".cocalc-download-archive-stale.zip";
    const fresh = ".cocalc-download-archive-fresh.zip";
    const unrelated = "user-file.zip";
    const readdir = jest.fn(async () => [stale, fresh, unrelated]);
    const stat = jest.fn(async (path: string) => {
      if (path.endsWith(stale)) {
        return {
          mtimeMs: now - STALE_DOWNLOAD_ARCHIVE_MS - 1,
          atimeMs: now - STALE_DOWNLOAD_ARCHIVE_MS - 1,
        };
      }
      if (path.endsWith(fresh)) {
        return {
          mtimeMs: now - STALE_DOWNLOAD_ARCHIVE_MS - 1,
          atimeMs: now,
        };
      }
      throw Error(`unexpected stat for ${path}`);
    });
    const rm = jest.fn(async () => undefined);
    const actions = {
      fs: () => ({ readdir, stat, rm }),
    };

    await removeStaleDownloadArchives({ actions, now });

    expect(readdir).toHaveBeenCalledWith("/tmp");
    expect(stat).toHaveBeenCalledWith(`/tmp/${stale}`);
    expect(stat).toHaveBeenCalledWith(`/tmp/${fresh}`);
    expect(stat).not.toHaveBeenCalledWith(`/tmp/${unrelated}`);
    expect(rm).toHaveBeenCalledTimes(1);
    expect(rm).toHaveBeenCalledWith(`/tmp/${stale}`, { force: true });
  });
});

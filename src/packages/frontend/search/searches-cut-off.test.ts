/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the file service answers when it ends a search at its time limit: the
// code of a signal, the mark, and the output so far, which may be nothing.

import { searchProjectFiles } from "@cocalc/frontend/projects/file-search-runner";
import {
  searchProjectContents,
  searchProjectSnapshots,
} from "./content-search";

const mockFs = {
  fd: jest.fn(),
  ripgrep: jest.fn(),
  readdir: async () => ["2026-09-01T00:00:00Z"],
};

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: { getProjectActions: () => ({ fs: () => mockFs }) },
}));
jest.mock("@cocalc/frontend/app-framework/project-runtime", () => ({
  ensureProjectReduxRuntime: async () => {},
}));
jest.mock("@cocalc/frontend/project/home-directory", () => ({
  resolveProjectHomeDirectory: async () => "/home/user",
}));

const options = { hidden: false, caseSensitive: false, ignore: true };

function answer(stdout: string, code: number, truncated = false) {
  return {
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(code === 2 ? "bad pattern" : ""),
    code,
    truncated,
  };
}

describe("a search that was cut off before it found anything", () => {
  it("file names", async () => {
    mockFs.fd.mockResolvedValue(answer("", 143, true));
    expect(await searchProjectFiles("p", "x", options, 1000)).toEqual({
      paths: [],
      truncated: true,
    });
  });

  it("file contents", async () => {
    mockFs.ripgrep.mockResolvedValue(answer("", 143, true));
    expect(await searchProjectContents("p", "x", 1000)).toEqual({
      items: [],
      truncated: true,
    });
  });
});

describe("a search that failed is still an error", () => {
  it("file names", async () => {
    mockFs.fd.mockResolvedValue(answer("", 2));
    await expect(searchProjectFiles("p", "x", options, 1000)).rejects.toThrow(
      "bad pattern",
    );
  });

  it("file contents", async () => {
    mockFs.ripgrep.mockResolvedValue(answer("", 2));
    await expect(searchProjectContents("p", "x", 1000)).rejects.toThrow(
      "bad pattern",
    );
  });
});

describe("a listing cut off in the middle of a path", () => {
  it("file names", async () => {
    mockFs.fd.mockResolvedValue(answer("/home/user/a1\n/home/us", 143, true));
    expect(await searchProjectFiles("p", "a", options, 1000)).toEqual({
      paths: ["a1"],
      truncated: true,
    });
  });

  it("file names in snapshots", async () => {
    mockFs.fd.mockResolvedValue(answer("a1\na", 143, true));
    mockFs.ripgrep.mockResolvedValue(answer("", 1));
    const { items, truncated } = await searchProjectSnapshots("p", "a", 1000);
    expect(items.map(({ path }) => path)).toEqual(["a1"]);
    expect(truncated).toBe(true);
  });
});

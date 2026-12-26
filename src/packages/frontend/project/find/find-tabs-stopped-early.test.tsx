/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FilesTab } from "./find-tab-files";
import { SnapshotsTab } from "./find-tab-snapshots";
import type { FindPrefill } from "./types";
import { listingLines } from "./utils";

const STOPPED = "The search was stopped early, so there may be more results.";

const mockFd = jest.fn();
const mockRipgrep = jest.fn();
const mockFs = {
  fd: (...args) => mockFd(...args),
  ripgrep: (...args) => mockRipgrep(...args),
  stat: async () => {
    throw Error("no stat in this test");
  },
};

jest.mock("@cocalc/frontend/app-framework", () => ({
  useActions: () => undefined,
  useTypedRedux: () => undefined,
}));
jest.mock("@cocalc/frontend/components", () => ({
  Loading: () => <div>Loading</div>,
  SearchInput: ({ buttonAfter }) => <div>{buttonAfter}</div>,
}));
jest.mock("@cocalc/frontend/project/context", () => ({
  useProjectContext: () => ({ project_id: "project-1" }),
}));
jest.mock("@cocalc/frontend/project/recovery-status", () => ({
  ProjectRecoveryStatus: () => null,
}));
jest.mock("@cocalc/frontend/project/home-directory", () => ({
  getProjectHomeDirectory: () => "/home/user",
}));
jest.mock("@cocalc/frontend/project/archive-info", () => ({
  getSnapshotFileText: jest.fn(),
}));
jest.mock("@cocalc/frontend/project/listing/use-fs", () => ({
  __esModule: true,
  default: () => mockFs,
}));
jest.mock("./state", () => {
  const { useCallback, useState } = require("react");
  return {
    useFindTabState: (_project_id, _key, defaults) => {
      const [state, setState] = useState(defaults);
      const update = useCallback(
        // As in the store: setting equal values changes nothing.
        (patch) =>
          setState((prev) =>
            Object.keys(patch).every((key) => prev[key] === patch[key])
              ? prev
              : { ...prev, ...patch },
          ),
        [],
      );
      return [state, update];
    },
  };
});
jest.mock("./result-grid", () => ({
  FindResultsGrid: ({ totalCount, itemContent }) => (
    <div>
      {Array.from({ length: totalCount }, (_, i) => (
        <div key={i}>{itemContent(i)}</div>
      ))}
    </div>
  ),
}));
jest.mock("./rows", () => ({
  FindPathRow: ({ path }) => <span>{path}</span>,
  FindSnapshotRow: ({ result }) => <span>{result.path}</span>,
}));
jest.mock("./restore-modal", () => ({ __esModule: true, default: () => null }));

function output(stdout: string, truncated?: boolean) {
  return { stdout: Buffer.from(stdout), stderr: Buffer.from(""), truncated };
}

const files: FindPrefill = { tab: "files", query: "x" } as FindPrefill;
const snapshotFiles = {
  tab: "snapshots",
  submode: "files",
  query: "x",
} as FindPrefill;
const snapshotContents = {
  tab: "snapshots",
  submode: "contents",
  query: "x",
} as FindPrefill;

function renderTab(prefill: FindPrefill) {
  const Tab = prefill.tab === "files" ? FilesTab : SnapshotsTab;
  return render(
    <Tab mode="project" scopePath="/home/user" prefill={prefill} />,
  );
}

beforeEach(() => {
  mockFd.mockReset();
  mockRipgrep.mockReset();
});

describe.each([
  ["files by name", files, mockFd],
  ["snapshots by file name", snapshotFiles, mockFd],
  ["snapshots by content", snapshotContents, mockRipgrep],
])("%s", (_name, prefill, mockSearch) => {
  it("does not report a search that was cut off as no results", async () => {
    mockSearch.mockResolvedValue(output("", true));
    renderTab(prefill);
    expect(await screen.findByRole("status")).toHaveTextContent(STOPPED);
    expect(screen.queryByText("No results.")).toBeNull();
  });

  it("reports no results when the search ran to its end", async () => {
    mockSearch.mockResolvedValue(output("", false));
    renderTab(prefill);
    expect(await screen.findByText("No results.")).toBeInTheDocument();
    expect(screen.queryByText(STOPPED)).toBeNull();
  });

  it("drops the notice when the next search runs to its end", async () => {
    mockSearch.mockResolvedValue(output("", true));
    renderTab(prefill);
    await screen.findByText(STOPPED);
    mockSearch.mockResolvedValue(output("", false));
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.queryByText(STOPPED)).toBeNull());
  });
});

it("keeps the results that were found and says there may be more", async () => {
  mockFd.mockResolvedValue(output("a/x1\na/x2\na/x", true));
  renderTab(files);
  expect(await screen.findByText("a/x1")).toBeInTheDocument();
  expect(screen.getByText("a/x2")).toBeInTheDocument();
  expect(screen.getByText(STOPPED)).toBeInTheDocument();
  // The last line has no newline, so it may be only part of a path.
  expect(screen.queryByText("a/x")).toBeNull();
});

it("keeps an unterminated last line only of a complete listing", () => {
  const stdout = Buffer.from("a\nb");
  expect(listingLines({ stdout })).toEqual(["a", "b"]);
  expect(listingLines({ stdout, truncated: true })).toEqual(["a"]);
  expect(
    listingLines({ stdout: Buffer.from("a\nb\n"), truncated: true }),
  ).toEqual(["a", "b"]);
});

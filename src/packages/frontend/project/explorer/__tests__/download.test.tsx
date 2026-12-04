/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import immutable from "immutable";
import Download from "../download";

const mockUseRedux = jest.fn();
const mockUseProjectContext = jest.fn();
const mockCreateDownloadArchive = jest.fn();

jest.mock("react-intl", () => ({
  defineMessage: (msg: any) => msg,
  defineMessages: (msgs: any) => msgs,
  useIntl: () => ({ formatMessage: (_msg: any) => "Cancel" }),
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  useRedux: (...args: any[]) => mockUseRedux(...args),
}));
jest.mock("@cocalc/frontend/project/context", () => ({
  useProjectContext: () => mockUseProjectContext(),
}));
jest.mock("@cocalc/frontend/account", () => ({
  default_filename: () => "archive",
}));
jest.mock("../checked-files", () => () => null);
jest.mock("../action-box", () => ({ PRE_STYLE: {} }));
jest.mock("@cocalc/frontend/components/error", () => () => null);
jest.mock("@cocalc/frontend/components/icon", () => ({ Icon: () => null }));
jest.mock("../create-archive", () => ({
  SelectFormat: () => null,
  createDownloadArchive: (...args: any[]) => mockCreateDownloadArchive(...args),
  removeDownloadArchive: jest.fn(),
}));

function setup({
  cached,
  isDir,
}: {
  cached: boolean | undefined;
  isDir: () => Promise<boolean>;
}) {
  const actions = {
    project_id: "project-1",
    isDirViaCache: jest.fn(() => cached),
    isDir: jest.fn(isDir),
    get_store: jest.fn(() => ({ fileURL: () => "https://host/file" })),
    get_filenames_in_current_dir: jest.fn(() => ({})),
    download_file: jest.fn().mockResolvedValue(undefined),
  };
  mockUseProjectContext.mockReturnValue({ actions });
  mockUseRedux.mockImplementation((path: string[]) =>
    path[0] === "checked_files"
      ? immutable.Set(["/home/user/relay-test"])
      : "/home/user",
  );
  return actions;
}

describe("Download of a single folder", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateDownloadArchive.mockResolvedValue({
      path: "/home/user/.cocalc-download-archive-1.zip",
      filename: "relay-test.zip",
    });
  });

  it("archives a folder the listing cache doesn't know, instead of downloading it as a file", async () => {
    const actions = setup({ cached: undefined, isDir: async () => true });
    render(<Download clear={jest.fn()} />);
    // asked the project, and offers the archive
    await screen.findByRole("button", { name: /Compress 1 item/ });
    fireEvent.click(screen.getByRole("button", { name: /Compress 1 item/ }));
    await waitFor(() => expect(actions.download_file).toHaveBeenCalled());
    expect(mockCreateDownloadArchive).toHaveBeenCalledWith(
      expect.objectContaining({ files: ["/home/user/relay-test"] }),
    );
    expect(actions.download_file).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/home/user/.cocalc-download-archive-1.zip",
        downloadFilename: "relay-test.zip",
        deleteAfterDownload: true,
      }),
    );
  });

  it("checks again at the click when the dialog didn't know yet", async () => {
    // the first check fails (unknown); the click's check finds a folder
    let calls = 0;
    const actions = setup({
      cached: undefined,
      isDir: async () => {
        calls += 1;
        if (calls === 1) throw Error("not yet");
        return true;
      },
    });
    render(<Download clear={jest.fn()} />);
    const button = await screen.findByRole("button", { name: /Download/ });
    fireEvent.click(button);
    await waitFor(() => expect(actions.download_file).toHaveBeenCalled());
    expect(mockCreateDownloadArchive).toHaveBeenCalled();
    expect(actions.download_file.mock.calls[0][0].path).toBe(
      "/home/user/.cocalc-download-archive-1.zip",
    );
  });

  it("downloads a file directly", async () => {
    const actions = setup({ cached: false, isDir: async () => false });
    render(<Download clear={jest.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Download/ }));
    await waitFor(() => expect(actions.download_file).toHaveBeenCalled());
    expect(mockCreateDownloadArchive).not.toHaveBeenCalled();
    expect(actions.download_file.mock.calls[0][0].path).toBe(
      "/home/user/relay-test",
    );
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockFs = {
  exists: jest.fn(),
  cp: jest.fn(),
  rm: jest.fn(),
  lstat: jest.fn(),
};
let mockEditorActions: any = undefined;
const mockOpenFile = jest.fn();
const mockWriteTextFile = jest.fn();

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: {
    getProjectActions: () => ({ fs: () => mockFs, open_file: mockOpenFile }),
    getEditorActions: (_project_id, path) =>
      mockEditorActions?.path === path ? mockEditorActions : undefined,
    getActions: () => undefined,
  },
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    project_client: {
      write_text_file: (opts) => mockWriteTextFile(opts),
    },
  },
}));

jest.mock("@cocalc/frontend/project/home-directory", () => ({
  getProjectHomeDirectory: () => "/home/user",
}));

jest.mock("@cocalc/frontend/components", () => ({
  Icon: () => null,
  Tooltip: ({ children }) => children,
}));

// If this is an array, the end of the dialog's opening is held back in it.
let mockHeld: (() => void)[] | undefined = undefined;

jest.mock("antd", () => {
  const antd = jest.requireActual("antd");
  return {
    ...antd,
    Modal: (props) => (
      <antd.Modal
        {...props}
        afterOpenChange={(visible) => {
          const run = () => props.afterOpenChange?.(visible);
          if (visible && mockHeld != null) {
            mockHeld.push(run);
          } else {
            run();
          }
        }}
      />
    ),
  };
});

import { SaveVersionAs } from "./save-version-as-button";

const TIME = new Date(2026, 11, 18, 13, 42).valueOf();
const doc = { to_str: () => "print('old')\n" } as any;

function renderButton(version: string | undefined) {
  return render(
    <SaveVersionAs
      project_id="p"
      docpath="/home/user/hw1.py"
      version={version}
      versionTime={TIME}
      doc={() => doc}
    />,
  );
}

beforeAll(() => {
  // jsdom doesn't implement the pseudo-element argument antd's Modal uses
  const getComputedStyle = window.getComputedStyle;
  jest
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => getComputedStyle(element));
});

afterAll(() => {
  jest.restoreAllMocks();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHeld = undefined;
  mockFs.exists.mockResolvedValue(false);
  mockWriteTextFile.mockResolvedValue(undefined);
  mockOpenFile.mockResolvedValue(undefined);
});

test("is disabled when no version is displayed", () => {
  renderButton(undefined);
  expect(
    screen.getByRole("button", { name: /Save This Version As/ }),
  ).toBeDisabled();
});

test("opens a dialog with the default name; Escape returns focus to the button", async () => {
  const user = userEvent.setup();
  renderButton("v1");
  const button = screen.getByRole("button", { name: /Save This Version As/ });
  await user.click(button);
  const dialog = await screen.findByRole("dialog", {
    name: "Save this version as a new file",
  });
  expect(dialog).toBeInTheDocument();
  const input = screen.getByRole("textbox", { name: "New file path" });
  expect(input).toHaveValue("~/hw1-2026-12-18-1342.py");
  await waitFor(() => expect(input).toHaveFocus());
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(button).toHaveFocus();
});

test("closing with the Cancel button also returns focus", async () => {
  const user = userEvent.setup();
  renderButton("v1");
  const button = screen.getByRole("button", { name: /Save This Version As/ });
  await user.click(button);
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(button).toHaveFocus();
});

test("saves a text version to the chosen path and opens it", async () => {
  const user = userEvent.setup();
  renderButton("v1");
  await user.click(
    screen.getByRole("button", { name: /Save This Version As/ }),
  );
  const input = await screen.findByRole("textbox", { name: "New file path" });
  await user.clear(input);
  await user.type(input, "printable.py");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(mockOpenFile).toHaveBeenCalledWith({
      path: "/home/user/printable.py",
      foreground: true,
    }),
  );
  // written to a temporary file, then created exclusively at the target
  const temp = mockWriteTextFile.mock.calls[0][0];
  expect(temp).toMatchObject({ project_id: "p", content: "print('old')\n" });
  expect(mockFs.cp).toHaveBeenCalledWith(temp.path, "/home/user/printable.py", {
    errorOnExist: true,
    force: false,
  });
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

describe("when the opening of the dialog ends late", () => {
  const NAME = "~/hw1-2026-12-18-1342.py";

  async function openHeld(user) {
    mockHeld = [];
    await user.click(
      screen.getByRole("button", { name: /Save This Version As/ }),
    );
    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "New file path",
    });
    await waitFor(() => expect(mockHeld).toHaveLength(1));
    return input;
  }

  function endOpening() {
    act(() => mockHeld?.forEach((run) => run()));
  }

  test("a name that is being typed is kept", async () => {
    const user = userEvent.setup();
    renderButton("v1");
    const input = await openHeld(user);
    await user.clear(input);
    await user.keyboard("pr");
    endOpening();
    await user.keyboard("intable.py");
    expect(input).toHaveValue("printable.py");
  });

  test("a cursor put into the name stays where it is", async () => {
    const user = userEvent.setup();
    renderButton("v1");
    const input = await openHeld(user);
    await user.click(input);
    endOpening();
    await user.keyboard("x");
    expect(input).toHaveValue(`${NAME}x`);
  });

  test("an untouched name is selected, also when opened again", async () => {
    const user = userEvent.setup();
    renderButton("v1");
    await user.type(await openHeld(user), "x{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    const input = await openHeld(user);
    expect(input).toHaveValue(NAME);
    endOpening();
    expect(input).toHaveFocus();
    await user.keyboard("new.py");
    expect(input).toHaveValue("new.py");
  });
});

test("an existing target shows an inline error and writes nothing", async () => {
  const user = userEvent.setup();
  mockFs.exists.mockResolvedValue(true);
  renderButton("v1");
  await user.click(
    screen.getByRole("button", { name: /Save This Version As/ }),
  );
  const input = await screen.findByRole("textbox", { name: "New file path" });
  await user.click(screen.getByRole("button", { name: "Save" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(
    "A file named /home/user/hw1-2026-12-18-1342.py already exists.",
  );
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(input.getAttribute("aria-describedby")).toContain(alert.id);
  expect(input).toHaveFocus();
  expect(mockWriteTextFile).not.toHaveBeenCalled();
  expect(mockOpenFile).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

test("an invalid path is rejected before touching the project", async () => {
  const user = userEvent.setup();
  renderButton("v1");
  await user.click(
    screen.getByRole("button", { name: /Save This Version As/ }),
  );
  const input = await screen.findByRole("textbox", { name: "New file path" });
  await user.clear(input);
  await user.type(input, "/etc/x.py{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("home directory");
  expect(mockFs.exists).not.toHaveBeenCalled();
  expect(mockWriteTextFile).not.toHaveBeenCalled();
});

test("a notebook that isn't saved to disk keeps the dialog open with an alert", async () => {
  const user = userEvent.setup();
  mockFs.exists.mockImplementation(
    async (path) => path === "/home/user/hw1.ipynb",
  );
  mockFs.cp.mockResolvedValue(undefined);
  mockFs.lstat.mockResolvedValue({ isFile: () => true });
  const syncdb = {
    get_state: () => "ready",
    from_str: jest.fn(),
    commit: jest.fn(async () => {}),
  };
  mockEditorActions = {
    path: "/home/user/hw1-old.ipynb",
    _syncstring: syncdb,
    jupyter_actions: {
      wait_until_ready: async () => {},
      save: async () => {},
      hasPendingIpynbChanges: () => true,
      store: {
        get: (key) =>
          key === "ipynb_save_conflict" ? { disk_sha256: "x" } : undefined,
      },
    },
  };
  render(
    <SaveVersionAs
      project_id="p"
      docpath="/home/user/hw1.ipynb"
      version="v1"
      versionTime={TIME}
      doc={() => ({ to_str: () => "{}" }) as any}
    />,
  );
  await user.click(
    screen.getByRole("button", { name: /Save This Version As/ }),
  );
  const input = await screen.findByRole("textbox", { name: "New file path" });
  await user.clear(input);
  await user.type(input, "hw1-old.ipynb");
  await user.click(screen.getByRole("button", { name: "Save" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/not saved to disk yet/);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  mockEditorActions = undefined;
});

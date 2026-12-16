/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import VmCopy from "./vm-copy";
import { listKernelVms } from "@cocalc/frontend/jupyter/remote-kernel-service";
import { freeBytes, projectPathsBytes, startVmCopy } from "./vm-copy-service";

let checked: string[] = [];
jest.mock("@cocalc/frontend/project/context", () => ({
  useProjectContext: () => ({ actions: { project_id: "p" } }),
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  useRedux: (path: string[]) =>
    path[0] === "checked_files"
      ? { toArray: () => [...checked] }
      : "/home/user/work",
}));
jest.mock("./checked-files", () => () => null);
jest.mock("@cocalc/frontend/jupyter/remote-kernel-service", () => ({
  listKernelVms: jest.fn(),
  kernelVmAlias: (vm) => vm.ssh_alias || vm.name,
}));
jest.mock("./vm-copy-service", () => ({
  ...jest.requireActual("./vm-copy-service"),
  projectPathsBytes: jest.fn(),
  vmPathsBytes: jest.fn(),
  freeBytes: jest.fn(),
  startVmCopy: jest.fn(),
}));

const GB = 1e9;
const vm = (state = "ready") => ({
  id: "vm1",
  name: "gpu-vm",
  ssh_alias: "gpu-vm",
  state,
});

beforeEach(() => {
  jest.clearAllMocks();
  checked = ["/home/user/work/data"];
  (listKernelVms as jest.Mock).mockResolvedValue([vm()]);
  (projectPathsBytes as jest.Mock).mockResolvedValue(2 * GB);
  (freeBytes as jest.Mock).mockResolvedValue(40 * GB);
});

it("shows the size and free space first, and copies only when asked", async () => {
  const user = userEvent.setup();
  let callbacks: any;
  (startVmCopy as jest.Mock).mockImplementation((opts) => {
    callbacks = opts;
    return () => undefined;
  });
  render(<VmCopy clear={jest.fn()} />);
  const copy = await screen.findByRole("button", { name: "Copy" });
  // nothing is copied, or even offered, before the sizes are known
  expect(copy).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Check sizes" }));
  expect(
    await screen.findByText("2 GB to copy; 40 GB free at the destination."),
  ).toBeInTheDocument();
  expect(projectPathsBytes).toHaveBeenCalledWith("p", ["/home/user/work/data"]);
  expect(startVmCopy).not.toHaveBeenCalled();
  await user.click(copy);
  expect(startVmCopy).toHaveBeenCalledTimes(1);
  const args = (startVmCopy as jest.Mock).mock.calls[0][0].args;
  expect(args.slice(args.indexOf("--") + 1)).toEqual([
    "/home/user/work/data",
    "gpu-vm:",
  ]);
  act(() =>
    callbacks.onProgress({
      bytes: GB,
      percent: 50,
      rate: "100MB/s",
      eta: "0:00:10",
    }),
  );
  expect(screen.getByText(/100MB\/s · about 0:00:10 left/)).toBeInTheDocument();
  act(() => callbacks.onDone({ ok: true }));
  expect(screen.getByText("Copied")).toBeInTheDocument();
});

it("refuses a copy that doesn't fit, and warns about a large one", async () => {
  const user = userEvent.setup();
  (projectPathsBytes as jest.Mock).mockResolvedValue(50 * GB);
  (freeBytes as jest.Mock).mockResolvedValueOnce(10 * GB);
  render(<VmCopy clear={jest.fn()} />);
  await user.click(await screen.findByRole("button", { name: "Check sizes" }));
  expect(
    await screen.findByText("Not enough free space at the destination"),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
  // (control) enough space: a large copy is allowed, with a warning
  (freeBytes as jest.Mock).mockResolvedValueOnce(100 * GB);
  await user.click(screen.getByRole("button", { name: "Check sizes" }));
  expect(await screen.findByText("This is a large copy")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
});

it("asks to start a stopped VM first", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  render(<VmCopy clear={jest.fn()} />);
  expect(
    await screen.findByText(/gpu-vm is not running: start it first/),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Check sizes" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
});

it("copies paths from the VM into the current folder", async () => {
  const user = userEvent.setup();
  checked = [];
  const { vmPathsBytes } = jest.requireMock("./vm-copy-service");
  vmPathsBytes.mockResolvedValue(GB);
  render(<VmCopy clear={jest.fn()} />);
  // with nothing selected, only "from a VM" applies
  await waitFor(() =>
    expect(
      screen.getByRole("radio", { name: "From a VM into this folder" }),
    ).toBeChecked(),
  );
  await user.type(
    screen.getByLabelText(
      "Paths on the VM, one per line (relative to its home)",
    ),
    "checkpoints/final",
  );
  await user.click(screen.getByRole("button", { name: "Check sizes" }));
  await screen.findByText(/1 GB to copy/);
  expect(vmPathsBytes).toHaveBeenCalledWith("p", "gpu-vm", [
    "checkpoints/final",
  ]);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  const args = (startVmCopy as jest.Mock).mock.calls[0][0].args;
  expect(args.slice(args.indexOf("--") + 1)).toEqual([
    "gpu-vm:checkpoints/final",
    "/home/user/work/",
  ]);
});

it("(control) says so when the project has no VMs", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([]);
  render(<VmCopy clear={jest.fn()} />);
  expect(
    await screen.findByText("This project has no VMs"),
  ).toBeInTheDocument();
});

it("works from the keyboard: check sizes, then copy", async () => {
  const user = userEvent.setup();
  (startVmCopy as jest.Mock).mockReturnValue(() => undefined);
  render(<VmCopy clear={jest.fn()} />);
  const check = await screen.findByRole("button", { name: "Check sizes" });
  check.focus();
  await user.keyboard("{Enter}");
  await screen.findByText(/2 GB to copy/);
  const copy = screen.getByRole("button", { name: "Copy" });
  await waitFor(() => expect(copy).toBeEnabled());
  // Tab moves from Check sizes to Copy
  check.focus();
  await user.tab();
  expect(copy).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(startVmCopy).toHaveBeenCalledTimes(1);
});

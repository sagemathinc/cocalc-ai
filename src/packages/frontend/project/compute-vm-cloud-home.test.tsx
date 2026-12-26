/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  ComputeVm,
  ComputeVmCloudHome,
} from "@cocalc/conat/hub/api/compute";
import openSupportTab from "@cocalc/frontend/support/open";
import { VmCloudHomeProblems, VmCloudHomeSaves } from "./compute-vm-cloud-home";

jest.mock("@cocalc/frontend/support/open", () => ({
  __esModule: true,
  default: jest.fn(),
}));

const HOUR = 3600_000;
const SAVED = new Date(Date.now() - 3 * HOUR);
const WELL: ComputeVmCloudHome = {
  last_good_save_at: SAVED,
  on_server: true,
  failing_since: null,
  why: null,
  waits_for: null,
  lasting: false,
  save_requested: false,
  next_save_at: null,
  stop: null,
  changes_lost: false,
  needs_larger_disk: null,
};
const FAILS = {
  failing_since: new Date(Date.now() - 2 * HOUR),
  why: "no route to host",
  lasting: true,
};
const STOP = {
  id: "stop-1",
  fails: true,
  agreed: false,
  saved: false,
  unpaid: false,
};

const vm = (patch: Partial<ComputeVmCloudHome> = {}, name = "gpu") =>
  ({
    id: `id-of-${name}`,
    name,
    owner_account_id: "owner",
    desired_state: "running",
    cloud_home: { ...WELL, ...patch },
  }) as ComputeVm;

const onSave = jest.fn();
const onStopWithoutSaving = jest.fn();
beforeEach(() => jest.clearAllMocks());

const problems = (
  vms: ComputeVm[],
  who: { accountId?: string; accountMode?: boolean } = { accountId: "owner" },
) =>
  render(
    <VmCloudHomeProblems
      vms={vms}
      accountMode={false}
      {...who}
      onSave={onSave}
      onStopWithoutSaving={onStopWithoutSaving}
    />,
  );

const saves = (v: ComputeVm, mine = true) =>
  render(<VmCloudHomeSaves vm={v} mine={mine} onSave={onSave} />);

const buttons = () =>
  screen.queryAllByRole("button").map((b) => b.getAttribute("aria-label"));

test("nothing for a VM without a cloud /home, and no alert while all is well", () => {
  const without = { ...vm(), cloud_home: undefined } as ComputeVm;
  const { container } = saves(without);
  expect(container).toBeEmptyDOMElement();
  // (one failure can pass by itself, and the save before a stop can still be under way)
  problems([
    without,
    vm({}, "one"),
    vm({ ...FAILS, lasting: false }, "two"),
    vm({ stop: { ...STOP, fails: false } }, "three"),
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("while the files are copied to a new server, it says when SSH works", () => {
  saves(vm({ on_server: false, restore: "running" }));
  expect(screen.getByText(/SSH works once that is done/)).toBeVisible();
  expect(buttons()).toEqual([]);
});

test("the last save, and Save now by keyboard, for the owner only", async () => {
  const user = userEvent.setup();
  const v = vm();
  const { unmount } = saves(v);
  expect(screen.getByText(/Files saved/)).toHaveTextContent("3 hours ago");
  await user.tab();
  expect(
    screen.getByRole("button", { name: "Save now the files of gpu" }),
  ).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onSave).toHaveBeenCalledWith(v);
  unmount();
  saves(v, false);
  expect(screen.getByText(/Files saved/)).toBeVisible();
  expect(buttons()).toEqual([]);
});

test("one click is one request, until the VM's new state is there", async () => {
  const user = userEvent.setup();
  let done = () => {};
  onSave.mockReturnValueOnce(new Promise<void>((resolve) => (done = resolve)));
  saves(vm());
  const button = screen.getByRole("button");
  await user.dblClick(button);
  expect(button).toBeDisabled();
  expect(onSave).toHaveBeenCalledTimes(1);
  await act(async () => done());
  // (it was refused, or has been tried by now)
  expect(button).toBeEnabled();
});

test.each([
  [{ last_good_save_at: null }, "Files not saved yet", true],
  [{ ...FAILS, lasting: false }, "The last save failed", true],
  [{ save_requested: true }, "Save requested", true],
  [
    { stop: { ...STOP, fails: false } },
    "Saving the files before it stops",
    false,
  ],
  [
    { on_server: false, changes_lost: true },
    "What changed after that is lost",
    false,
  ],
  [{ ...FAILS, waits_for: "operator" as const }, "The last save failed", false],
])("in the list: %j", (patch, text, button) => {
  saves(vm(patch));
  expect(screen.getByText(text)).toBeVisible();
  expect(buttons()).toHaveLength(button ? 1 : 0);
  if ("save_requested" in patch) {
    expect(screen.getByRole("button")).toBeDisabled();
  }
});

test("saves that fail: since when, why, and what to do", async () => {
  const user = userEvent.setup();
  problems([
    vm(FAILS, "one"),
    vm({ ...FAILS, waits_for: "owner" }, "two"),
    vm({ ...FAILS, waits_for: "operator" }, "three"),
  ]);
  const [one, two, three] = screen.getAllByRole("alert");
  expect(one).toHaveTextContent("The files of one aren't being saved");
  expect(one).toHaveTextContent(SAVED.toLocaleString());
  expect(one).toHaveTextContent(
    `Saves have failed since ${FAILS.failing_since.toLocaleString()}`,
  );
  expect(one).toHaveTextContent("The reason: no route to host.");
  expect(one).toHaveTextContent("CoCalc goes on trying");
  expect(two).toHaveTextContent("fixed on the VM");
  expect(three).toHaveTextContent("Only CoCalc can repair this");
  expect(buttons()).toEqual([
    "Save now the files of one",
    "Save now the files of two",
    "Make a support request about the files of three",
  ]);
  await user.click(within(three).getByRole("button"));
  expect(openSupportTab).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.stringContaining("no route to host"),
    }),
  );
});

test("a stop goes on without a save only after the owner saw what is lost", async () => {
  const user = userEvent.setup();
  const v = vm({ ...FAILS, stop: STOP });
  problems([v]);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("gpu is not stopped yet");
  expect(alert).toHaveTextContent("it runs on, and is charged");
  await user.tab();
  await user.tab();
  const button = screen.getByRole("button", {
    name: "Stop without saving: gpu",
  });
  expect(button).toHaveFocus();
  await user.keyboard("{Enter}");
  const asked = await screen.findByRole("tooltip");
  expect(asked).toHaveTextContent(SAVED.toLocaleString());
  expect(asked).toHaveTextContent("since then is lost for good");
  expect(onStopWithoutSaving).not.toHaveBeenCalled();
  await user.click(within(asked).getByRole("button", { name: "Keep running" }));
  expect(onStopWithoutSaving).not.toHaveBeenCalled();
  await user.click(button);
  await user.click(
    within(await screen.findByRole("tooltip")).getByRole("button", {
      name: "Stop and lose the changes",
    }),
  );
  expect(onStopWithoutSaving).toHaveBeenCalledWith(v);
});

test("saved while a stop waits: said so, and not that it can't be saved", () => {
  const stop = { ...STOP, saved: true };
  problems([
    vm({ stop }, "one"),
    { ...vm({ stop }, "two"), desired_state: "deleted" },
  ]);
  const [one, two] = screen.getAllByRole("alert");
  expect(one).toHaveTextContent(/^Saved. one is being stopped now.$/);
  expect(two).toHaveTextContent(/^Saved. two is being deleted now.$/);
  expect(buttons()).toEqual([]);
  saves(vm({ stop }));
  expect(screen.getByText("Saving the files before it stops")).toBeVisible();
});

test.each([false, true])(
  "the timer has saved, but the stop's own save isn't done (unpaid: %s)",
  (unpaid) => {
    problems([vm({ stop: { ...STOP, unpaid } })]);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("gpu is not stopped yet");
    expect(alert).toHaveTextContent("saved once more before that");
    expect(alert).toHaveTextContent(unpaid ? "within an hour" : "it runs on");
    expect(alert).not.toHaveTextContent("can't be saved");
    expect(alert).not.toHaveTextContent("have failed since");
    // (to try at once)
    expect(buttons()[0]).toBe("Save now the files of gpu");
  },
);

test("nothing was ever saved, or the VM is to be deleted: said so", async () => {
  const user = userEvent.setup();
  const v = vm({ ...FAILS, stop: STOP, last_good_save_at: null });
  problems([{ ...v, desired_state: "deleted" }]);
  expect(screen.getByRole("alert")).toHaveTextContent("is not deleted yet");
  await user.click(
    screen.getByRole("button", { name: "Delete without saving: gpu" }),
  );
  const asked = await screen.findByRole("tooltip");
  expect(asked).toHaveTextContent("Nothing has been saved yet.");
  expect(asked).toHaveTextContent("All files on the VM are lost for good.");
});

test("nobody pays: it stops anyway. Agreed: nothing more to do", () => {
  problems([
    vm({ ...FAILS, stop: { ...STOP, unpaid: true } }, "one"),
    vm({ ...FAILS, stop: { ...STOP, agreed: true } }, "two"),
  ]);
  const [one, two] = screen.getAllByRole("alert");
  expect(one).toHaveTextContent("one will be stopped without saving its files");
  expect(one).toHaveTextContent("within an hour");
  expect(two).toHaveTextContent("two is being stopped without another save");
  expect(buttons()).toEqual(["Save now the files of one"]);
});

test("who isn't the owner sees the problem, and has no button", () => {
  const v = vm({ ...FAILS, stop: STOP });
  const { unmount } = problems([v], { accountId: "other" });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(buttons()).toEqual([]);
  unmount();
  problems([v], {});
  expect(buttons()).toEqual([]);
});

test("the next start needs a larger disk, also if all saves work", () => {
  const needs_larger_disk = {
    home_bytes: 40e9,
    needed_bytes: 44e9,
    room_bytes: 30e9,
  };
  problems([vm({ needs_larger_disk })]);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("The next start of gpu needs a larger disk");
  expect(alert).toHaveTextContent(/40.0 GB.*44.0 GB.*30.0 GB/);
});

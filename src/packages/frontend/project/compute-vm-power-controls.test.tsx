import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import VmPowerControls from "./compute-vm-power-controls";

const vm = {
  name: "Student VM",
  owner_account_id: "student",
  state: "stopped",
  desired_state: "stopped",
} as ComputeVm;

test.each([false, true])(
  "owner can start by keyboard in accountMode=%s",
  async (accountMode) => {
    const user = userEvent.setup();
    const onStart = jest.fn();
    render(
      <VmPowerControls
        vm={vm}
        accountId="student"
        accountMode={accountMode}
        onStart={onStart}
        onStop={jest.fn()}
      />,
    );
    await user.tab();
    expect(screen.getByRole("button", { name: "Start" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onStart).toHaveBeenCalledTimes(1);
  },
);

test("project owner control requires confirmation to stop", async () => {
  const user = userEvent.setup();
  const onStop = jest.fn();
  render(
    <VmPowerControls
      vm={{ ...vm, state: "ready", desired_state: "running" }}
      accountId="student"
      accountMode={false}
      onStart={jest.fn()}
      onStop={onStop}
    />,
  );
  await user.tab();
  await user.keyboard("{Enter}");
  expect(onStop).not.toHaveBeenCalled();
  const confirm = await screen.findByRole("button", { name: "Stop VM" });
  expect(
    screen.getByText(/Compute and Windows license charges stop/),
  ).toBeInTheDocument();
  confirm.focus();
  await user.keyboard("{Enter}");
  expect(onStop).toHaveBeenCalledTimes(1);
});

test("project SSH access alone does not show owner controls", () => {
  render(
    <VmPowerControls
      vm={vm}
      accountId="collaborator"
      accountMode={false}
      onStart={jest.fn()}
      onStop={jest.fn()}
    />,
  );
  expect(screen.queryByRole("button")).toBeNull();
});

test("a VM whose stop is not confirmed can be stopped again by keyboard, also while stopping", async () => {
  const user = userEvent.setup();
  const onStop = jest.fn();
  render(
    <VmPowerControls
      vm={{ ...vm, state: "stopping", stop_unconfirmed: true }}
      accountId="student"
      accountMode={false}
      onStart={jest.fn()}
      onStop={onStop}
    />,
  );
  expect(screen.getByRole("button", { name: "Start" })).toBeDisabled();
  await user.tab();
  expect(screen.getByRole("button", { name: /Stop again/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  const confirm = await screen.findByRole("button", { name: "Stop VM" });
  // (it isn't sure that the charges stop)
  expect(
    screen.getByText(/may still be charged as running/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/charges stop/)).toBeNull();
  confirm.focus();
  await user.keyboard("{Enter}");
  expect(onStop).toHaveBeenCalledTimes(1);
});

test.each([
  ["deleting", undefined, false],
  ["failed", undefined, false],
  ["deleting", true, true],
  ["failed", true, true],
])(
  "a VM that is being deleted (%s) can be started only if its delete can be undone (%s)",
  async (state, delete_cancelable, enabled) => {
    const user = userEvent.setup();
    const onStart = jest.fn();
    render(
      <VmPowerControls
        vm={{ ...vm, state, desired_state: "deleted", delete_cancelable }}
        accountId="student"
        accountMode={false}
        onStart={onStart}
        onStop={jest.fn()}
      />,
    );
    const start = screen.getByRole("button", { name: "Start" });
    expect(start.hasAttribute("disabled")).toBe(!enabled);
    await user.click(start);
    expect(onStart).toHaveBeenCalledTimes(enabled ? 1 : 0);
  },
);

test("a VM that is stopping as usual can't be stopped again", () => {
  render(
    <VmPowerControls
      vm={{ ...vm, state: "stopping" }}
      accountId="student"
      accountMode={false}
      onStart={jest.fn()}
      onStop={jest.fn()}
    />,
  );
  expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
});

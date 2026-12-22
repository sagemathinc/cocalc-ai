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

test("the stop confirmation of a VM with a temporary /home says that /home is erased", async () => {
  const user = userEvent.setup();
  const running = { ...vm, state: "ready", desired_state: "running" } as any;
  const { unmount } = render(
    <VmPowerControls
      vm={{
        ...running,
        provider: "runpod",
        metadata: { temporary_home: true },
      }}
      accountId="student"
      accountMode
      onStart={jest.fn()}
      onStop={jest.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Stop" }));
  expect(
    await screen.findByText(
      "This VM has a temporary /home: stopping it erases everything in /home.",
    ),
  ).toBeInTheDocument();
  unmount();
  // (control) a VM with a /home volume
  render(
    <VmPowerControls
      vm={{
        ...running,
        provider: "runpod",
        home_volume_id: "v1",
        metadata: {},
      }}
      accountId="student"
      accountMode
      onStart={jest.fn()}
      onStop={jest.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Stop" }));
  await screen.findByRole("button", { name: "Stop VM" });
  expect(screen.queryByText(/temporary \/home/)).not.toBeInTheDocument();
});

test("the stop confirmation of a VM with cloud /home says /home is saved, never erased", async () => {
  const user = userEvent.setup();
  render(
    <VmPowerControls
      vm={
        {
          ...vm,
          state: "ready",
          desired_state: "running",
          provider: "runpod",
          metadata: { temporary_home: true, cloud_home: true },
        } as any
      }
      accountId="student"
      accountMode
      onStart={jest.fn()}
      onStop={jest.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Stop" }));
  expect(
    await screen.findByText(
      "Stopping saves /home to cloud storage first, then deletes the server. The next start restores /home.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/erases everything in \/home/)).toBeNull();
});

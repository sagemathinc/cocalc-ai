import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import openSupportTab from "@cocalc/frontend/support/open";
import VmDeleteFailed from "./compute-vm-delete-failed";

jest.mock("@cocalc/frontend/support/open", () => ({
  __esModule: true,
  default: jest.fn(),
}));

const vm = (name: string, patch: Partial<ComputeVm> = {}) =>
  ({
    id: `id-of-${name}`,
    name,
    owner_account_id: "owner",
    desired_state: "deleted",
    state: "failed",
    error: `The provider did not delete this VM. The provider's error: ${name} is locked`,
    delete_failed: true,
    delete_needs_support: true,
    ...patch,
  }) as ComputeVm;

test("each VM that was not deleted has an alert with its error, and a button to support", async () => {
  const user = userEvent.setup();
  render(
    <VmDeleteFailed
      accountMode
      vms={[
        vm("one"),
        vm("two"),
        vm("other", { delete_failed: undefined, error: "another error" }),
        vm("three", { delete_failed: undefined, delete_waits_for_stop: true }),
      ]}
    />,
  );
  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(3);
  expect(within(alerts[0]).getByText("one is not deleted yet")).toBeVisible();
  expect(within(alerts[0]).getByText(/one is locked/)).toBeVisible();
  // (told apart by name; reached and used by keyboard)
  await user.tab();
  await user.tab();
  expect(
    screen.getByRole("button", { name: "Make a support request about two" }),
  ).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(openSupportTab).toHaveBeenCalledTimes(1);
  expect(openSupportTab).toHaveBeenCalledWith({
    type: "problem",
    subject: "VM two is not deleted yet",
    body: expect.stringMatching(/id-of-two.*two is locked/),
  });
});

test("no request to support yet: only what is so", () => {
  render(
    <VmDeleteFailed
      accountMode
      vms={[vm("one", { delete_needs_support: undefined })]}
    />,
  );
  expect(
    within(screen.getByRole("alert")).getByText(/one is locked/),
  ).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

test("in a project, only the VM's owner is told", () => {
  const props = { accountMode: false, vms: [vm("one")] };
  const { rerender } = render(<VmDeleteFailed {...props} accountId="other" />);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<VmDeleteFailed {...props} />);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<VmDeleteFailed {...props} accountId="owner" />);
  expect(screen.getByRole("alert")).toBeVisible();
});

import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { RunningGpuIndicator, runningVmSummary } from "./running-gpu-indicator";

let mockAccountId = "account-one";
const mockListVms = jest.fn();
const mockOpenHostsPage = jest.fn();
const mockStopVm = jest.fn(async () => undefined);
const mockStartVm = jest.fn(async () => undefined);
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  useFreshAuthAction: () => ({
    runFreshAuthAction: async (fn) => {
      await fn();
      return true;
    },
    freshAuthModalProps: {},
  }),
  FreshAuthModal: () => null,
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  useTypedRedux: () => mockAccountId,
  redux: { getActions: () => ({ erase_active_key_handler: jest.fn() }) },
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        compute: {
          listVms: (...args) => mockListVms(...args),
          stopVm: (...args) => mockStopVm(...args),
          startVm: (...args) => mockStartVm(...args),
        },
      },
    },
  },
}));
jest.mock("@cocalc/frontend/hosts/navigation", () => ({
  getHostsPageHref: () => "/hosts?tab=vms",
  openHostsPage: (...args) => mockOpenHostsPage(...args),
}));
function vm(overrides: Partial<ComputeVm> = {}): ComputeVm {
  return {
    id: "vm-one",
    name: "Student VM",
    gpu_count: 1,
    funding_mode: "account-prepaid",
    provider_state: "running",
    provider_observed_at: new Date().toISOString(),
    ...overrides,
  } as ComputeVm;
}
beforeEach(() => {
  const getComputedStyle = window.getComputedStyle;
  jest
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => getComputedStyle(element));
  mockAccountId = "account-one";
  mockListVms.mockReset().mockResolvedValue([vm()]);
  mockOpenHostsPage.mockReset();
});

it("shows course funding remaining in the account VM dialog", async () => {
  const user = userEvent.setup();
  mockListVms.mockResolvedValue([
    vm({
      funding_status: {
        source: { kind: "course", pool_id: "pool", grant_id: "grant" },
        label: "Course funding",
        state: "running",
        spent_usd: "2",
        committed_usd: "8",
        remaining_usd: "8",
        stop_at: new Date(Date.now() + 3_600_000).toISOString(),
        as_of: new Date().toISOString(),
      },
    }),
  ]);
  render(<RunningGpuIndicator />);
  await user.click(await screen.findByRole("button", { name: "1 VM running" }));

  expect(
    screen.getByRole("region", { name: "Course funding summary" }),
  ).toBeInTheDocument();
  expect(screen.getByText("$8.00 reserved")).toBeInTheDocument();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("distinguishes unknown observations from confirmed zero and counts observed rather than desired state", () => {
  expect(runningVmSummary(undefined)).toEqual({ running: 0, unknown: true });
  expect(runningVmSummary([])).toEqual({ running: 0, unknown: false });
  expect(runningVmSummary([vm({ desired_state: "stopped" })])).toEqual({
    running: 1,
    unknown: false,
  });
  expect(runningVmSummary([vm({ provider_state: "stopped" })])).toEqual({
    running: 0,
    unknown: false,
  });
  expect(
    runningVmSummary([vm({ provider_observed_at: new Date(0).toISOString() })])
      .unknown,
  ).toBe(true);
  // seen on lite2b: a stopped Hyperstack VM is no longer observed, and
  // its old observation made the indicator say "VM ?"
  expect(
    runningVmSummary([
      vm({
        state: "stopped",
        desired_state: "stopped",
        provider_state: "stopped",
        provider_observed_at: new Date(0).toISOString(),
      }),
    ]),
  ).toEqual({ running: 0, unknown: false });
  expect(runningVmSummary([vm({ gpu_count: 0 })])).toEqual({
    running: 1,
    unknown: false,
  });
});

it("keeps a keyboard-discoverable indicator after dismissing, restores focus, and links the account VM page", async () => {
  const user = userEvent.setup();
  render(<RunningGpuIndicator />);
  const trigger = await screen.findByRole("button", {
    name: "1 VM running",
  });
  expect(mockListVms).toHaveBeenCalledWith({});
  await user.tab();
  expect(trigger).toHaveFocus();
  await user.tab();
  expect(
    screen.getByRole("button", { name: "Collapse VM status" }),
  ).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveTextContent("VM 1");
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(
      screen.getByRole("dialog", { name: "Account virtual machines" }),
    ).toBeVisible(),
  );
  const link = screen.getByRole("link", { name: "View VMs" });
  expect(link).toHaveAttribute("href", "/hosts?tab=vms");
  act(() => link.focus());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  await user.keyboard("{Enter}");
  await user.click(screen.getByRole("link", { name: "View VMs" }));
  expect(mockOpenHostsPage).toHaveBeenCalledWith("vms");
});

it("does not leak another account's count or render failed loads as zero", async () => {
  const view = render(<RunningGpuIndicator narrow />);
  await screen.findByRole("button", { name: "1 VM running" });
  mockListVms.mockRejectedValue(new Error("offline"));
  mockAccountId = "account-two";
  view.rerender(<RunningGpuIndicator narrow />);
  expect(
    screen.getByRole("button", { name: "VM status unknown" }),
  ).toHaveTextContent("VM ?");
  await waitFor(() => expect(mockListVms).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button", { name: "0 VMs running" })).toBeNull();
});

it("ages a successful snapshot to unknown even if the next request hangs", async () => {
  jest.useFakeTimers();
  render(<RunningGpuIndicator />);
  await act(async () => {});
  expect(screen.getByRole("button", { name: "1 VM running" })).toBeVisible();
  mockListVms.mockImplementation(() => new Promise(() => {}));
  await act(async () => {
    jest.advanceTimersByTime(150000);
  });
  expect(
    screen.getByRole("button", { name: "VM status unknown" }),
  ).toBeVisible();
  expect(mockListVms).toHaveBeenCalledTimes(2);
});

it("keeps the compact VM entry and expands again when another VM starts", async () => {
  jest.useFakeTimers();
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  mockListVms.mockResolvedValue([vm({ id: "first" })]);
  render(<RunningGpuIndicator />);
  await act(async () => {});
  await user.click(screen.getByRole("button", { name: "Collapse VM status" }));
  expect(
    screen.queryByRole("button", { name: "Collapse VM status" }),
  ).toBeNull();
  mockListVms.mockResolvedValue([vm({ id: "first" }), vm({ id: "second" })]);
  await act(async () => {
    jest.advanceTimersByTime(15000);
  });
  expect(
    screen.getByRole("button", { name: "2 VMs running" }),
  ).toHaveTextContent("2 VMs running");
  expect(
    screen.getByRole("button", { name: "Collapse VM status" }),
  ).toBeVisible();
});

it("says just VM when none is running", async () => {
  mockListVms.mockResolvedValue([
    vm({
      state: "stopped",
      desired_state: "stopped",
      provider_state: "stopped",
      provider_observed_at: new Date(0).toISOString(),
    }),
  ]);
  render(<RunningGpuIndicator narrow />);
  const trigger = await screen.findByRole("button", { name: "0 VMs running" });
  expect(trigger).toHaveTextContent(/^VM$/);
});

it("stops, starts and extends VMs from the account VM dialog", async () => {
  const user = userEvent.setup();
  mockStopVm.mockClear();
  mockStartVm.mockClear();
  mockListVms.mockResolvedValue([
    vm({
      id: "running",
      name: "hs2",
      state: "ready",
      desired_state: "running",
      stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    }),
    vm({
      id: "stopped",
      name: "cpu-box",
      state: "stopped",
      desired_state: "stopped",
      provider_state: "stopped",
      gpu_count: 0,
    }),
  ]);
  render(<RunningGpuIndicator narrow />);
  await user.click(await screen.findByRole("button", { name: "1 VM running" }));
  const running = await screen.findByRole("region", {
    name: "hs2 quick controls",
  });
  await user.click(within(running).getByRole("button", { name: /Stop/ }));
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  await waitFor(() =>
    expect(mockStopVm).toHaveBeenCalledWith(
      expect.objectContaining({ id_or_name: "running" }),
    ),
  );
  await user.click(
    within(running).getByRole("button", {
      name: "Keep hs2 running 1 hour longer",
    }),
  );
  await waitFor(() =>
    expect(mockStartVm).toHaveBeenCalledWith(
      expect.objectContaining({
        id_or_name: "running",
        stop_after_minutes: 90,
      }),
    ),
  );
  const stopped = screen.getByRole("region", {
    name: "cpu-box quick controls",
  });
  await user.click(within(stopped).getByRole("button", { name: /Start/ }));
  await waitFor(() =>
    expect(mockStartVm).toHaveBeenCalledWith(
      expect.not.objectContaining({ stop_after_minutes: expect.anything() }),
    ),
  );
});

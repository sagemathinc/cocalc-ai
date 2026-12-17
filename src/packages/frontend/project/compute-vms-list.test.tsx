/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectComputeVms, volumeAttachmentLabel } from "./compute-vms";
import { VM_PREVIEW_CATALOG } from "./compute-vms-preview";

const rate = (usd: string) => ({
  hourly_cost_usd: usd,
  pricing_snapshot: { version: 1, components: [], hourly_cost_usd: usd },
});
function vm(provider: string, name: string) {
  return {
    id: `${name}-id`,
    name,
    provider,
    region: "CANADA-1",
    machine_type: "n1-cpu-medium",
    state: "running",
    desired_state: "running",
    effective_pricing_model: "on_demand",
    desired_pricing_model: "on_demand",
    operating_system: "linux",
    egress_summary: {},
    public_ports: [22, 443],
    metadata: {
      billing: {
        running_rates: { on_demand: rate("0.66"), spot: rate("0.66") },
        stopped_rate: rate("0"),
      },
    },
  };
}
let mockVms: any[] = [];
const mockSaveCloudHome = jest.fn(async (..._a: any[]) => mockVms[0]);
const mockStopVmDiscardUnsaved = jest.fn(async (..._a: any[]) => mockVms[0]);
const mockDeleteVm = jest.fn(async (..._a: any[]) => mockVms[0]);
// fresh auth: the action runs (as after a fresh sign-in)
const mockRunFreshAuthAction = jest.fn(async (action: () => Promise<void>) => {
  await action();
  return true;
});
beforeEach(() => {
  mockSaveCloudHome.mockClear();
  mockStopVmDiscardUnsaved.mockClear();
  mockDeleteVm.mockClear();
  mockRunFreshAuthAction.mockClear();
  mockVms = [vm("hyperstack", "hs-vm"), vm("gcp", "gcp-vm")];
});
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    browser_id: "browser-1",
    conat_client: {
      hub: {
        compute: {
          getCatalog: async () => VM_PREVIEW_CATALOG,
          listVms: async () => mockVms,
          listProjectVms: async () => mockVms,
          listVolumes: async () => [],
          listVmProjectAccess: async () => [],
          saveCloudHome: (...a: any[]) => mockSaveCloudHome(...a),
          stopVmDiscardUnsaved: (...a: any[]) => mockStopVmDiscardUnsaved(...a),
          deleteVm: (...a: any[]) => mockDeleteVm(...a),
          listCloudVolumes: async () => [],
        },
      },
    },
  },
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  ...jest.requireActual("@cocalc/frontend/app-framework"),
  useRedux: () => undefined,
  useTypedRedux: () => undefined,
}));
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  useFreshAuthAction: () => ({
    freshAuthModalProps: {},
    runFreshAuthAction: (action: () => Promise<void>) =>
      mockRunFreshAuthAction(action),
  }),
  FreshAuthModal: () => null,
}));
jest.mock("../hosts/hooks/use-host-pricing-settings", () => ({
  useHostPricingSettings: () => ({}),
}));

it("shows a Spot price only for providers that offer Spot", async () => {
  render(<ProjectComputeVms />);
  const row = async (name: string) =>
    (await screen.findByText(name)).closest("tr") as HTMLElement;
  const costDetails = async (name: string) => {
    fireEvent.click(
      within(await row(name)).getByRole("button", { name: /while running/ }),
    );
    return (await screen.findByText(`Cost and usage for ${name}`)).closest(
      ".ant-popover",
    ) as HTMLElement;
  };
  // the row shows the current rate only
  expect(within(await row("gcp-vm")).queryByText(/Spot/)).toBeNull();
  expect(
    within(await costDetails("gcp-vm")).getByText(/Spot running cost/),
  ).toBeInTheDocument();
  expect(
    within(await costDetails("hs-vm")).queryByText(/Spot/),
  ).not.toBeInTheDocument();
});

const row = async (name: string) =>
  (await screen.findByText(name)).closest("tr") as HTMLElement;

it("shows a Course funding column only when some VM has course funding", async () => {
  const { unmount } = render(<ProjectComputeVms />);
  await row("hs-vm");
  expect(
    screen.queryByRole("columnheader", { name: "Course funding" }),
  ).toBeNull();
  unmount();
  mockVms[1] = {
    ...mockVms[1],
    funding_status: {
      state: "running",
      source: { kind: "personal" },
      as_of: new Date().toISOString(),
    },
  };
  render(<ProjectComputeVms />);
  await row("hs-vm");
  expect(
    screen.getByRole("columnheader", { name: "Course funding" }),
  ).toBeInTheDocument();
});

it("says what a stop kept, without a stale-status warning, for a stopped VM", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "stopped",
    desired_state: "stopped",
    provider_state: "missing",
    provider_observed_at: new Date(Date.now() - 3600_000).toISOString(),
  };
  render(<ProjectComputeVms />);
  const stopped = await row("hs-vm");
  expect(within(stopped).getByText("Stopped")).toBeInTheDocument();
  expect(
    within(stopped).getByText("Server deleted; /home kept"),
  ).toBeInTheDocument();
  expect(within(stopped).queryByText(/Last checked/)).toBeNull();
  // (control) GCP keeps its server when stopped
  expect(
    within(await row("gcp-vm")).queryByText("Server deleted; /home kept"),
  ).toBeNull();
});

it("shows why a VM is not running, also when the start left it stopped", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "failed",
    error: "Error: SSH readiness timed out: Error: Command failed: ssh ...",
  };
  mockVms[1] = {
    ...mockVms[1],
    state: "stopped",
    desired_state: "stopped",
    error: "No capacity for n2-standard-4 in us-west1. Start it again later.",
  };
  render(<ProjectComputeVms />);
  expect(
    within(await row("hs-vm")).getByText("Did not finish starting"),
  ).toBeInTheDocument();
  expect(within(await row("hs-vm")).getByText("Failed")).toBeInTheDocument();
  expect(
    within(await row("gcp-vm")).getByText("No capacity for this machine"),
  ).toBeInTheDocument();
});

it("opens a VM's actions from the keyboard", async () => {
  const user = userEvent.setup();
  render(<ProjectComputeVms />);
  const more = within(await row("hs-vm")).getByRole("button", {
    name: "Manage hs-vm",
  });
  more.focus();
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("menuitem", { name: /Project access \(0\)/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("menuitem", { name: /Delete VM/ }),
  ).toBeInTheDocument();
  // the server cell names the project access and opens it too
  expect(
    within(await row("hs-vm")).getByRole("button", {
      name: "No project SSH access",
    }),
  ).toBeInTheDocument();
});

it("names a volume's attachment in words", () => {
  expect(volumeAttachmentLabel("attached", "hs2")).toBe("Attached to hs2");
  expect(volumeAttachmentLabel("reserved", "hs2")).toBe(
    "Kept for hs2 (stopped)",
  );
  expect(volumeAttachmentLabel("detached")).toBe("Not attached");
  expect(volumeAttachmentLabel("attaching", "hs2")).toBe("attaching · hs2");
});

it("shows a VM being started as Starting, without a stale-status warning", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "starting",
    desired_state: "running",
    provider_state: "stopped",
    provider_observed_at: new Date(Date.now() - 13 * 3600_000).toISOString(),
  };
  render(<ProjectComputeVms />);
  const starting = await row("hs-vm");
  expect(within(starting).getByText("Starting")).toBeInTheDocument();
  expect(within(starting).queryByText("Stopped")).toBeNull();
  expect(within(starting).queryByText(/Last checked/)).toBeNull();
});

it("offers a way out when a start found no capacity", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "stopped",
    desired_state: "stopped",
    error:
      "no capacity for n3-RTX-A6000x1 in CANADA-1 right now. Start it again later, or choose another machine type in CANADA-1.",
  };
  render(<ProjectComputeVms />);
  fireEvent.click(
    within(await row("hs-vm")).getByText("No capacity for this machine"),
  );
  // this test's catalog has no machines, so nothing else is in stock
  expect(
    await screen.findByText(
      "No other machine in CANADA-1 is in stock right now. Try again later.",
    ),
  ).toBeInTheDocument();
});

describe("Save /home now", () => {
  const cloudHome = (overrides: any = {}) => ({
    ...mockVms[0],
    state: "ready",
    desired_state: "running",
    metadata: {
      ...mockVms[0].metadata,
      temporary_home: true,
      cloud_home: true,
    },
    cloud_home_status: {
      last_save_at: new Date(Date.now() - 6 * 60_000).toISOString(),
      last_save_ms: 14_000,
      last_save_bytes: 120_000_000,
      last_restore_at: new Date(Date.now() - 3600_000).toISOString(),
      saving: false,
      error: null,
    },
    ...overrides,
  });
  const openManage = async (name: string) => {
    const user = userEvent.setup();
    const manage = within(await row(name)).getByRole("button", {
      name: `Manage ${name}`,
    });
    manage.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menuitem", { name: /Delete VM/ });
    return user;
  };

  it("is in a running cloud /home VM's menu, and saves it", async () => {
    mockVms[0] = cloudHome();
    render(<ProjectComputeVms />);
    expect(
      within(await row("hs-vm")).getByRole("group", {
        name: "Cloud /home save status",
      }),
    ).toHaveTextContent(/Saved .+ ago \(14 s, 120 MB new\)/);
    const user = await openManage("hs-vm");
    await user.click(screen.getByRole("menuitem", { name: "Save /home now" }));
    expect(mockSaveCloudHome).toHaveBeenCalledTimes(1);
    expect(mockSaveCloudHome.mock.calls[0][0]).toEqual({
      id_or_name: "hs-vm-id",
      idempotency_key: expect.any(String),
    });
    expect(
      await screen.findByText("Saving /home of 'hs-vm' to cloud storage."),
    ).toBeInTheDocument();
  });

  it("a second click while the request is in flight sends nothing", async () => {
    mockVms[0] = cloudHome();
    let resolve: () => void = () => {};
    mockSaveCloudHome.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = () => r(mockVms[0]);
        }),
    );
    render(<ProjectComputeVms />);
    let user = await openManage("hs-vm");
    await user.click(screen.getByRole("menuitem", { name: "Save /home now" }));
    expect(mockSaveCloudHome).toHaveBeenCalledTimes(1);
    user = await openManage("hs-vm");
    const item = screen.getByRole("menuitem", { name: "Saving /home…" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    await user.click(item);
    expect(mockSaveCloudHome).toHaveBeenCalledTimes(1);
    resolve();
    expect(
      await screen.findByText("Saving /home of 'hs-vm' to cloud storage."),
    ).toBeInTheDocument();
  });

  it("the Cloud /home tag explains itself in a tooltip, and to assistive tech", async () => {
    mockVms[0] = cloudHome();
    render(<ProjectComputeVms />);
    const user = userEvent.setup();
    const tip =
      "/home is in cloud storage: restored at every start, saved every 15 minutes and before every stop.";
    const tag = within(await row("hs-vm")).getByRole("note", {
      name: "Cloud /home",
    });
    expect(tag).toHaveTextContent("Cloud /home");
    expect(tag).not.toHaveAttribute("title");
    expect(tag).toHaveAccessibleDescription(tip);
    await user.hover(tag);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(tip);
    // the tooltip's own aria-describedby doesn't replace the tag's
    expect(tag).toHaveAccessibleDescription(tip);
  });

  it("the Cloud /home tag's tooltip opens from the keyboard", async () => {
    mockVms[0] = cloudHome();
    render(<ProjectComputeVms />);
    const tag = within(await row("hs-vm")).getByRole("note", {
      name: "Cloud /home",
    });
    tag.focus();
    expect(tag).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      /^\/home is in cloud storage/,
    );
  });

  it("shows the Save-now cooldown error as returned", async () => {
    mockVms[0] = cloudHome();
    mockSaveCloudHome.mockImplementationOnce(async () => {
      throw new Error(
        "/home of compute VM 'hs-vm' was saved less than a minute ago; try again in 42 s",
      );
    });
    render(<ProjectComputeVms />);
    const user = await openManage("hs-vm");
    await user.click(screen.getByRole("menuitem", { name: "Save /home now" }));
    expect(
      await screen.findByText(
        "/home of compute VM 'hs-vm' was saved less than a minute ago; try again in 42 s",
      ),
    ).toBeInTheDocument();
  });

  it("a stop waiting for the owner offers to discard, behind fresh auth", async () => {
    mockVms[0] = cloudHome({
      desired_state: "stopped",
      cloud_home_status: {
        ...cloudHome().cloud_home_status,
        stop_waiting_for_owner: "budget",
      },
    });
    render(<ProjectComputeVms />);
    const user = userEvent.setup();
    const r = await row("hs-vm");
    expect(
      within(r).getByRole("group", { name: "Cloud /home save status" }),
    ).toHaveTextContent(/failed for 30 minutes/);
    await user.click(
      within(r).getByRole("button", {
        name: "Stop and discard unsaved changes",
      }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Stop and discard unsaved changes?",
    });
    expect(confirm).toHaveTextContent(
      /Changes to \/home since .+ will be lost, including those of everyone else using this VM \(other project or group members with access\)\. This can't be undone\./,
    );
    expect(mockStopVmDiscardUnsaved).not.toHaveBeenCalled();
    await user.click(
      within(confirm).getByRole("button", { name: "Discard and stop" }),
    );
    expect(mockRunFreshAuthAction).toHaveBeenCalledTimes(1);
    expect(mockStopVmDiscardUnsaved).toHaveBeenCalledTimes(1);
    expect(mockStopVmDiscardUnsaved.mock.calls[0][0]).toEqual({
      id_or_name: "hs-vm-id",
      idempotency_key: expect.any(String),
      browser_id: "browser-1",
    });
    expect(
      await screen.findByText(/VM 'hs-vm' is stopping without saving \/home/),
    ).toBeInTheDocument();
  });

  it("says Saving while a save is in progress", async () => {
    mockVms[0] = cloudHome({
      cloud_home_status: { ...cloudHome().cloud_home_status, saving: true },
    });
    render(<ProjectComputeVms />);
    expect(
      within(await row("hs-vm")).getByText("Saving /home…"),
    ).toBeInTheDocument();
    await openManage("hs-vm");
    const item = screen.getByRole("menuitem", { name: "Saving /home…" });
    expect(item).toHaveAttribute("aria-disabled", "true");
  });

  it("is not offered for a stopped cloud /home VM", async () => {
    mockVms[0] = cloudHome({ state: "stopped", desired_state: "stopped" });
    render(<ProjectComputeVms />);
    expect(
      within(await row("hs-vm")).getByRole("group", {
        name: "Cloud /home save status",
      }),
    ).toHaveTextContent(/^\/home saved .+ ago$/);
    await openManage("hs-vm");
    expect(screen.queryByRole("menuitem", { name: /Save \/home/ })).toBeNull();
  });

  it("(control) is not offered for a running VM without cloud /home", async () => {
    mockVms[1] = { ...mockVms[1], state: "ready" };
    render(<ProjectComputeVms />);
    await openManage("gcp-vm");
    expect(screen.queryByRole("menuitem", { name: /Save \/home/ })).toBeNull();
  });

  it("deleting a cloud /home VM asks about /home; keeping it is sent", async () => {
    mockVms[0] = cloudHome({ state: "stopped", desired_state: "stopped" });
    render(<ProjectComputeVms />);
    const user = await openManage("hs-vm");
    await user.click(screen.getByRole("menuitem", { name: /Delete VM/ }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete hs-vm?",
    });
    expect(
      within(dialog).getByRole("radio", { name: /Delete \/home/ }),
    ).toBeChecked();
    await user.click(
      within(dialog).getByRole("radio", { name: /Keep \/home/ }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Delete VM" }));
    expect(mockDeleteVm).toHaveBeenCalledTimes(1);
    expect(mockDeleteVm.mock.calls[0][0]).toEqual({
      id_or_name: "hs-vm-id",
      idempotency_key: expect.any(String),
      browser_id: "browser-1",
      cloud_home: "keep",
    });
    expect(
      await screen.findByText(
        "VM 'hs-vm' is being deleted; its /home is kept under Kept /home data.",
      ),
    ).toBeInTheDocument();
  });

  it("deleting a cloud /home VM with the default sends cloud_home: delete explicitly", async () => {
    mockVms[0] = cloudHome({ state: "stopped", desired_state: "stopped" });
    render(<ProjectComputeVms />);
    const user = await openManage("hs-vm");
    await user.click(screen.getByRole("menuitem", { name: /Delete VM/ }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete hs-vm?",
    });
    expect(dialog).not.toHaveTextContent(/recommended/i);
    await user.click(within(dialog).getByRole("button", { name: "Delete VM" }));
    expect(mockDeleteVm).toHaveBeenCalledTimes(1);
    expect(mockDeleteVm.mock.calls[0][0]).toEqual({
      id_or_name: "hs-vm-id",
      idempotency_key: expect.any(String),
      browser_id: "browser-1",
      cloud_home: "delete",
    });
    expect(
      await screen.findByText("VM 'hs-vm' is being deleted, with its /home."),
    ).toBeInTheDocument();
  });
});

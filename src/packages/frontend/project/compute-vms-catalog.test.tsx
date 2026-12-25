import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectComputeVms } from "./compute-vms";
import { VM_PREVIEW_CATALOG } from "./compute-vms-preview";

const mockGetCatalog = jest.fn();
const mockListVms = jest.fn(async (): Promise<unknown[]> => []);
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        compute: {
          getCatalog: () => mockGetCatalog(),
          listVms: () => mockListVms(),
          listVolumes: async () => [],
          listVmProjectAccess: async () => [],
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
  useFreshAuthAction: () => ({ freshAuthModalProps: {} }),
  FreshAuthModal: () => null,
}));
jest.mock("../hosts/hooks/use-host-pricing-settings", () => ({
  useHostPricingSettings: () => ({}),
}));

it("explains catalog failures and recovers dependent controls outside the create modal", async () => {
  const user = userEvent.setup();
  let finish!: (value: unknown) => void;
  mockGetCatalog
    .mockRejectedValueOnce(Error("offline"))
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    .mockRejectedValueOnce(Error("refresh failed"));
  render(<ProjectComputeVms />);

  expect(await screen.findByText("Unable to load VM catalog")).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create volume" })).toBeDisabled();
  expect(
    screen.getByText("You do not own any virtual machines."),
  ).toBeVisible();

  screen.getByRole("button", { name: "Retry catalog" }).focus();
  await user.keyboard("{Enter}");
  expect(mockGetCatalog).toHaveBeenCalledTimes(2);
  await act(async () => finish(VM_PREVIEW_CATALOG));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Create volume" })).toBeEnabled(),
  );
  expect(
    screen.queryByText("Unable to load VM catalog"),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  await user.click(
    screen.getByRole("button", { name: "Refresh", exact: true }),
  );
  expect(await screen.findByText("Unable to refresh VM catalog")).toBeVisible();
  expect(screen.getByRole("button", { name: "Create volume" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Retry catalog" })).toBeEnabled();
  expect(
    screen.queryByText("Managed compute action failed"),
  ).not.toBeInTheDocument();
});

it("says in the list why a VM failed or was left stopped, and nothing for one that was just stopped", async () => {
  const user = userEvent.setup();
  mockGetCatalog.mockResolvedValue(VM_PREVIEW_CATALOG);
  const now = new Date().toISOString();
  const vm = (name: string, state: string, error: string | null) => ({
    id: `id-of-${name}`,
    name,
    state,
    desired_state: state === "failed" ? "running" : "stopped",
    error,
    provider: "nebius",
    region: "eu-north1",
    machine_type: "m",
    cpu: 4,
    ram_gb: 16,
    boot_disk_gb: 30,
    created_at: now,
    updated_at: now,
    metadata: {},
    egress_summary: {},
    public_ports: [22, 443],
  });
  const error = "could not start after 3 attempts: Error: TCP 22 timeout";
  mockListVms.mockResolvedValue([
    vm("one", "failed", "Error: Quota 'GPUS' exceeded."),
    vm("two", "stopped", error),
    vm("three", "stopped", null),
  ]);
  render(<ProjectComputeVms />);
  const row = async (name: string) =>
    within((await screen.findByText(name)).closest("tr")!);
  expect(
    (await row("one")).getByRole("button", {
      name: "Provider quota exhausted",
    }),
  ).toBeVisible();
  expect(
    (await row("three")).queryByRole("button", { name: /reach|failed|quota/i }),
  ).toBeNull();
  await user.click(
    (await row("two")).getByRole("button", {
      name: "CoCalc can't reach this VM",
    }),
  );
  const why = within(await screen.findByRole("tooltip"));
  expect(why.getByText(/Start this VM again/)).toBeInTheDocument();
  expect(why.getByText(error)).toBeInTheDocument();
});

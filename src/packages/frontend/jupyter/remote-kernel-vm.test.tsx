/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RemoteKernelVm, { vmForRemoteKernel } from "./remote-kernel-vm";
import {
  listKernelVms,
  listRemoteKernelTargets,
  startKernelVm,
} from "./remote-kernel-service";

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  listKernelVms: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  startKernelVm: jest.fn(),
}));
const mockOpenHostsPage = jest.fn();
jest.mock("@cocalc/frontend/hosts/navigation", () => ({
  openHostsPage: (...args) => mockOpenHostsPage(...args),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: { conat_client: { hub: { compute: { stopVm: jest.fn() } } } },
}));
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

const vm = (state: string) =>
  ({
    id: "vm-1",
    name: "hs2",
    ssh_alias: "hs2",
    state,
    desired_state: state === "ready" ? "running" : "stopped",
  }) as any;
const targets = [{ name: "hs2", host: "hs2" }];

beforeAll(() => {
  const getComputedStyle = window.getComputedStyle;
  window.getComputedStyle = (element) => getComputedStyle(element);
});
beforeEach(() => {
  jest.clearAllMocks();
  (listRemoteKernelTargets as jest.Mock).mockResolvedValue(targets);
});

it("finds the VM behind a remote kernel by its managed SSH alias", () => {
  expect(vmForRemoteKernel("reflect-hs2", targets, [vm("ready")])?.id).toBe(
    "vm-1",
  );
  // (controls) a local kernel, an unknown target, a non-VM host
  expect(vmForRemoteKernel("python3", targets, [vm("ready")])).toBeUndefined();
  expect(
    vmForRemoteKernel("reflect-other", targets, [vm("ready")]),
  ).toBeUndefined();
  expect(
    vmForRemoteKernel(
      "reflect-hs2",
      [{ name: "hs2", host: "user@example.com" }],
      [vm("ready")],
    ),
  ).toBeUndefined();
});

it("shows a stopped VM and starts it from the notebook", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  expect(await screen.findByText("VM hs2: stopped")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Start VM" }));
  await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: "VM details" }));
  expect(mockOpenHostsPage).toHaveBeenCalledWith("vms");
});

it("offers Stop for a running VM and nothing for a local kernel", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const { unmount } = render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" />,
  );
  expect(await screen.findByText("VM hs2: running")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop VM" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start VM" })).toBeNull();
  unmount();
  const { container } = render(
    <RemoteKernelVm project_id="p" kernel="python3" />,
  );
  expect(container).toBeEmptyDOMElement();
  expect(listKernelVms).toHaveBeenCalledTimes(1);
});

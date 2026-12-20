/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const listMock = jest.fn();
const revokeMock = jest.fn();

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    browser_id: "browser-1",
    conat_client: {
      hub: {
        system: {
          listHostMonitoringApiKeys: (...args: any[]) => listMock(...args),
          revokeHostMonitoringApiKey: (...args: any[]) => revokeMock(...args),
        },
      },
    },
  },
}));
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  FreshAuthModal: () => null,
  useFreshAuthAction: () => ({
    runFreshAuthAction: async (action: () => Promise<void>) => {
      await action();
      return true;
    },
    freshAuthModalProps: {},
  }),
}));
jest.mock("@cocalc/frontend/components", () => ({
  ErrorDisplay: ({ error }: { error: string }) => (
    <div role="alert">{error}</div>
  ),
  TimeAgo: ({ date }: { date: string }) => <span>{date}</span>,
}));

import { HostMonitoringKeys } from "./host-monitoring-keys";

const KEY = {
  id: 7,
  key_id: "key-mon",
  owner_account_id: "11111111-1111-4111-8111-111111111111",
  name: "uptime monitor",
  created: "2026-12-19T00:00:00.000Z",
  expire: "2027-03-19T00:00:00.000Z",
  last_used: null,
};

describe("host monitoring keys (admin)", () => {
  beforeEach(() => {
    listMock.mockReset();
    revokeMock.mockReset();
  });

  it("lists each key with its expiry and last use, and revokes one with the keyboard", async () => {
    listMock.mockResolvedValueOnce([KEY]).mockResolvedValueOnce([]);
    revokeMock.mockResolvedValue(undefined);
    render(<HostMonitoringKeys />);
    expect(await screen.findByText("key-mon")).toBeInTheDocument();
    expect(screen.getByText("uptime monitor")).toBeInTheDocument();
    expect(screen.getByText("2027-03-19T00:00:00.000Z")).toBeInTheDocument();
    expect(screen.getByText("not yet")).toBeInTheDocument();

    const user = userEvent.setup();
    const revoke = screen.getByRole("button", { name: "Revoke key key-mon" });
    revoke.focus();
    await user.keyboard("{Enter}");
    const confirm = await screen.findByRole("button", { name: "Revoke" });
    await user.click(confirm);
    await waitFor(() =>
      expect(revokeMock).toHaveBeenCalledWith({
        key_id: "key-mon",
        browser_id: "browser-1",
      }),
    );
    expect(
      await screen.findByText("Revoked host monitoring key key-mon."),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("No host monitoring keys."),
    ).toBeInTheDocument();
  });

  it("shows a failed load as an alert", async () => {
    listMock.mockRejectedValue(new Error("must be an admin"));
    render(<HostMonitoringKeys />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "must be an admin",
    );
  });
});

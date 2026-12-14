/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ debug: jest.fn(), warn: jest.fn() }),
}));
jest.mock("@cocalc/database/postgres/notifications-core", () => ({
  createNotificationEventGraph: jest.fn(),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountByEmail: jest.fn(),
}));
jest.mock("@cocalc/server/accounts/verified-email-address", () => ({
  getVerifiedEmailAddressForAccount: jest.fn(),
}));

import { createNotificationEventGraph } from "@cocalc/database/postgres/notifications-core";
import { getVerifiedEmailAddressForAccount } from "@cocalc/server/accounts/verified-email-address";
import { getClusterAccountByEmail } from "@cocalc/server/inter-bay/accounts";
import { notifyReservedSeatBestEffort } from "./reserved-seat-notice";

const seat = {
  package_id: "pkg",
  assignment_id: "asg",
  email_address: "TA@Example.edu",
  membership_class: "instructor",
  assigned_by_account_id: "owner",
};

describe("notifyReservedSeatBestEffort", () => {
  beforeEach(() => {
    jest.mocked(createNotificationEventGraph).mockReset();
    jest.mocked(getClusterAccountByEmail).mockReset();
    jest.mocked(getVerifiedEmailAddressForAccount).mockReset();
  });

  it("notifies the local account whose verified email is the address", async () => {
    jest
      .mocked(getClusterAccountByEmail)
      .mockResolvedValue({ account_id: "ta", home_bay_id: "bay-0" } as any);
    jest
      .mocked(getVerifiedEmailAddressForAccount)
      .mockResolvedValue("ta@example.edu");
    expect(await notifyReservedSeatBestEffort(seat)).toBe(true);
    const graph = jest.mocked(createNotificationEventGraph).mock.calls[0][0];
    expect(graph.kind).toBe("account_notice");
    expect(graph.targets).toEqual([
      expect.objectContaining({
        target_account_id: "ta",
        target_home_bay_id: "bay-0",
        dedupe_key: "reserved-seat:asg:ta",
      }),
    ]);
    expect(graph.payload_json.title).toContain("instructor");
  });

  it("tells nobody when the address isn't the account's verified email", async () => {
    jest
      .mocked(getClusterAccountByEmail)
      .mockResolvedValue({ account_id: "ta", home_bay_id: "bay-0" } as any);
    jest.mocked(getVerifiedEmailAddressForAccount).mockResolvedValue(undefined);
    expect(await notifyReservedSeatBestEffort(seat)).toBe(false);
    expect(createNotificationEventGraph).not.toHaveBeenCalled();
  });

  it("tells nobody without an account, or for an account on another bay", async () => {
    jest.mocked(getClusterAccountByEmail).mockResolvedValue(null);
    expect(await notifyReservedSeatBestEffort(seat)).toBe(false);
    jest
      .mocked(getClusterAccountByEmail)
      .mockResolvedValue({ account_id: "ta", home_bay_id: "bay-1" } as any);
    expect(await notifyReservedSeatBestEffort(seat)).toBe(false);
    expect(createNotificationEventGraph).not.toHaveBeenCalled();
  });

  it("never throws: the seat is reserved either way", async () => {
    jest
      .mocked(getClusterAccountByEmail)
      .mockRejectedValue(new Error("directory down"));
    expect(await notifyReservedSeatBestEffort(seat)).toBe(false);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A project runs on one bay, and the account that pays for it is at home on
another one. This bay knows nothing about that account's membership, so a
lookup in its own database says "free".
*/

const mockGetMembership = jest.fn();
const mockSettings = jest.fn();

jest.mock("./resolve", () => ({
  resolveMembershipForAccount: async () => ({
    class: "free",
    source: "free",
    entitlements: {
      usage_limits: { cpu_5h_seconds: 10, egress_5h_bytes: 10 },
    },
  }),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "project-bay",
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({ home_bay_id: "account-bay" }),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => "fabric",
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayAccountLocalClient: ({ dest_bay }) => ({
    getMembership: async (opts) => await mockGetMembership(dest_bay, opts),
  }),
}));
jest.mock("./managed-cpu", () => ({
  getManagedCpuUsageForAccount: async ({ limit5h }) => ({
    managed_cpu_5h_seconds: 100,
    managed_cpu_7d_seconds: 100,
    over_managed_cpu_5h: 100 > limit5h,
    over_managed_cpu_7d: false,
  }),
}));
jest.mock("./managed-egress", () => ({
  getProjectUsageAccountId: async () => ACCOUNT_ID,
  getManagedEgressUsageForAccount: async ({ limit5h }) => ({
    managed_egress_5h_bytes: 100,
    managed_egress_7d_bytes: 100,
    over_managed_egress_5h: 100 > limit5h,
    over_managed_egress_7d: false,
  }),
}));
jest.mock("./project-usage", () => ({
  getProjectUsageAccountId: async () => ACCOUNT_ID,
}));
jest.mock("@cocalc/server/notifications/managed-egress", () => ({
  maybeNotifyManagedEgressLimit: () => undefined,
}));
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async () => false,
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings(),
}));

import { assertFreeProjectStartAllowed } from "@cocalc/server/launch/kill-switches";
import {
  getManagedProjectCpuPolicy,
  shouldStopRunningProjectForManagedCpuPolicy,
} from "./managed-cpu-policy";
import { getManagedProjectEgressPolicy } from "./managed-egress-policy";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

describe("a paying member whose project is on another bay", () => {
  beforeEach(() => {
    mockSettings.mockReset().mockReturnValue({});
    mockGetMembership.mockReset().mockResolvedValue({
      class: "pro",
      source: "subscription",
      entitlements: {
        usage_limits: { cpu_5h_seconds: 1000, egress_5h_bytes: 1000 },
      },
    });
  });

  afterEach(() => {
    expect(mockGetMembership).toHaveBeenCalledWith("account-bay", {
      account_id: ACCOUNT_ID,
    });
  });

  it("has the CPU limits of the membership", async () => {
    const policy = await getManagedProjectCpuPolicy({ project_id: PROJECT_ID });
    expect(policy).toMatchObject({
      membership_class: "pro",
      cpu_5h_seconds: 1000,
      allowed: true,
    });
    expect(shouldStopRunningProjectForManagedCpuPolicy(policy)).toBe(false);
  });

  it("has the traffic limits of the membership", async () => {
    expect(
      await getManagedProjectEgressPolicy({
        project_id: PROJECT_ID,
        category: "file-download",
      }),
    ).toMatchObject({ egress_5h_bytes: 1000, allowed: true });
  });

  it("can start projects while free ones can't be started", async () => {
    mockSettings.mockReturnValue({ launch_disable_free_project_starts: true });
    await assertFreeProjectStartAllowed({ sponsor_account_id: ACCOUNT_ID });
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const resolveRuntimeMembershipMock = jest.fn();

jest.mock("./runtime-resolution", () => ({
  resolveRuntimeMembership: (...args: any[]) =>
    resolveRuntimeMembershipMock(...args),
}));

import { STAR_FREE_TIER_TEMPLATE } from "@cocalc/util/membership-tier-templates";
import { getMembershipRuntimeSchedulingForAccount } from "./project-defaults";
import { membershipAllowsProjectNetwork } from "./project-network";

describe("project internet access from the membership tier", () => {
  it("passes on an explicit tier setting", async () => {
    resolveRuntimeMembershipMock.mockResolvedValue({
      class: "free",
      entitlements: {
        features: STAR_FREE_TIER_TEMPLATE.features,
        usage_limits: STAR_FREE_TIER_TEMPLATE.usage_limits,
      },
    });
    await expect(
      getMembershipRuntimeSchedulingForAccount("account"),
    ).resolves.toEqual({
      io_class: "standard",
      shared_compute_priority: 0,
      project_network: true,
    });
  });

  it("leaves it unset when the tier does not choose", async () => {
    resolveRuntimeMembershipMock.mockResolvedValue({
      class: "free",
      entitlements: { features: {}, usage_limits: {} },
    });
    const scheduling =
      await getMembershipRuntimeSchedulingForAccount("account");
    expect(scheduling).not.toHaveProperty("project_network");
  });
});

describe("the rule for project internet access", () => {
  it.each([
    [{}, false],
    [{ shared_compute_priority: 0 }, false],
    [{ shared_compute_priority: "x" }, false],
    [{ shared_compute_priority: 1 }, true],
    [{ shared_compute_priority: 0, project_network: true }, true],
    [{ shared_compute_priority: 4, project_network: false }, false],
  ])("%j: %s", (membership, allowed) => {
    expect(membershipAllowsProjectNetwork(membership)).toBe(allowed);
  });
});

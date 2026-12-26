/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What an admin's rule for one account makes of the limits of its tier. The last limits
// are the ones that an account's cloud /homes get, so also a default that is only put in
// at the end is seen here.

import {
  applyAccountEntitlementOverride,
  normalizeAccountEntitlementOverride,
} from "@cocalc/server/membership/entitlement-overrides";
import { getEffectiveMembershipUsageLimits } from "@cocalc/server/membership/effective-limits";
import { CLOUD_HOME_DEFAULT_LIMITS } from "@cocalc/util/cloud-home-limits";
import { cloudHomeLimits } from "./limits";

const mockSnapshot = jest.fn();
jest.mock("@cocalc/server/project-host/admission", () => ({
  getDedicatedHostAdmissionSnapshotForAccount: () => mockSnapshot(),
}));

type Limits = Record<string, number>;
type Rules = Record<string, { mode: string; value: number }>;

/** as the account's membership is resolved */
function effective(tier: Limits, rules: Rules) {
  return getEffectiveMembershipUsageLimits(
    applyAccountEntitlementOverride({
      membership: {
        class: "standard",
        entitlements: { usage_limits: tier },
      } as any,
      override: normalizeAccountEntitlementOverride({
        account_id: "account-1",
        enabled: true,
        updated_by: "admin-1",
        updated_at: new Date("2026-05-09T00:00:00Z"),
        usage_limits: rules,
      } as any)!,
    }),
  );
}

async function limits(tier: Limits, rules: Rules) {
  mockSnapshot.mockResolvedValue({ effective_limits: effective(tier, rules) });
  const { max_volumes, max_bytes } = await cloudHomeLimits("account-1");
  return { volumes: max_volumes, gb: max_bytes / 1e9 };
}

it("has the defaults for a tier without a limit", async () => {
  expect(CLOUD_HOME_DEFAULT_LIMITS).toEqual({
    cloud_home_max_volumes: 10,
    cloud_home_max_gb: 200,
  });
  expect(await limits({}, {})).toEqual({ volumes: 10, gb: 200 });
});

describe.each([
  // [rule, its value, with an unset tier (200 GB), with a tier of 300 GB]
  ["minimum", 100, 200, 300],
  ["minimum", 500, 500, 500],
  ["maximum", 100, 100, 100],
  ["maximum", 500, 200, 300],
  ["set", 100, 100, 100],
  ["set", 500, 500, 500],
  ["set", 0, 0, 0],
])("a rule for an account: %s %d GB", (mode, value, unset, tier) => {
  const rules = { cloud_home_max_gb: { mode, value } };
  it(`is ${unset} GB if its tier has no number`, async () => {
    expect(await limits({}, rules)).toEqual({ volumes: 10, gb: unset });
  });
  it(`is ${tier} GB if its tier has 300 GB`, async () => {
    expect(await limits({ cloud_home_max_gb: 300 }, rules)).toEqual({
      volumes: 10,
      gb: tier,
    });
  });
});

describe.each([
  // [rule, its value, with an unset tier (10 drives), with a tier of 3 drives]
  ["maximum", 20, 10, 3],
  ["maximum", 5, 5, 3],
  ["minimum", 5, 10, 5],
  ["minimum", 20, 20, 20],
  ["set", 20, 20, 20],
  ["set", 0, 0, 0],
])("a rule for an account: %s %d drives", (mode, value, unset, tier) => {
  const rules = { cloud_home_max_volumes: { mode, value } };
  it(`is ${unset} if its tier has no number`, async () => {
    expect(await limits({}, rules)).toEqual({ volumes: unset, gb: 200 });
  });
  it(`is ${tier} if its tier has 3`, async () => {
    expect(await limits({ cloud_home_max_volumes: 3 }, rules)).toEqual({
      volumes: tier,
      gb: 200,
    });
  });
});

it("leaves the rules for all other limits as they were: without a number of the tier, the rule's is taken", () => {
  for (const mode of ["minimum", "maximum", "set"])
    expect(
      effective({}, { agent_memory_max_notes: { mode, value: 7 } })
        .agent_memory_max_notes,
    ).toBe(7);
  // (and one rule doesn't put in a number for a limit without a rule)
  const { cloud_home_max_gb, cloud_home_max_volumes } = effective(
    {},
    { cloud_home_max_gb: { mode: "maximum", value: 5 } },
  );
  expect(cloud_home_max_gb).toBe(5);
  expect(cloud_home_max_volumes).toBeUndefined();
});

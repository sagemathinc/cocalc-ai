/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** @jest-environment node */

// The tier API presents a tier's AI units as included only while the site
// funds AI (site-funded Codex on).

import { createMocks } from "@cocalc/http-api/lib/api/test-framework";
import { AI_BRING_YOUR_OWN_TIER_VALUE } from "@cocalc/util/ai/included-ai";

let mockSiteFundedCodex: unknown = false;

jest.mock("@cocalc/http-api/lib/account/get-account", () => ({
  __esModule: true,
  default: async () => undefined,
}));

jest.mock("@cocalc/server/accounts/is-in-group", () => ({
  __esModule: true,
  default: async () => false,
}));

jest.mock("@cocalc/server/membership/tiers", () => ({
  getSeedMembershipTiers: async () => [
    {
      id: "member",
      label: "Member",
      store_visible: true,
      ai_limits: { units_5h: 100, units_7d: 400 },
    },
  ],
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    site_funded_codex_enabled: mockSiteFundedCodex,
  }),
}));

async function aiValues(): Promise<unknown[]> {
  const { default: handler } = await import("./purchases/get-membership-tiers");
  const { req, res } = createMocks({ method: "GET" });
  await handler(req, res);
  const [tier] = res._getJSONData().tiers;
  return tier.presentation.detailGroups
    .flatMap((group) => group.details)
    .filter((detail) => detail.key.startsWith("ai_units_"))
    .map((detail) => detail.value);
}

describe("get-membership-tiers included AI", () => {
  it("OFF: no tier is presented as including AI", async () => {
    mockSiteFundedCodex = false;
    expect(await aiValues()).toEqual([
      AI_BRING_YOUR_OWN_TIER_VALUE,
      AI_BRING_YOUR_OWN_TIER_VALUE,
    ]);
  });

  it("ON: the tier's AI units are presented as included", async () => {
    mockSiteFundedCodex = true;
    expect(await aiValues()).toEqual(["100 units", "400 units"]);
  });
});

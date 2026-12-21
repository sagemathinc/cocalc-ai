/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM draft's price: an existing /home volume at its stored rate (what it
// is billed at), and no total for a VM that requires /home until that
// volume's price is known.

import { vmDraftPrices } from "./compute-vms";

const estimate = (usd: number) => ({
  usd_per_hour: usd,
  usd_per_month: usd * 730,
  hourly_label: `$${usd}/hr`,
  monthly_label: `$${usd * 730}/mo`,
  line_items: [],
  notes: [],
});
const storedVolume = (usd: number) => ({
  metadata: {
    billing: {
      rate: {
        hourly_cost_usd: `${usd}`,
        pricing_snapshot: {
          hourly_cost_usd: `${usd}`,
          components: [
            {
              key: "disk",
              label: "Network volume",
              hourly_cost_usd: `${usd}`,
              billing_states: ["running", "stopped"],
            },
          ],
        },
      },
    },
  },
});

it("an existing volume is priced at its stored rate, even after the catalog changed", () => {
  const { price, homeVolumeEstimate } = vmDraftPrices({
    machinePrice: estimate(2.1105),
    homeVolumeRequired: true,
    // (today's catalog would say 0.0021: not used for an existing volume)
    existingVolume: storedVolume(0.0042) as any,
  });
  expect(homeVolumeEstimate!.usd_per_hour).toBeCloseTo(0.0042, 10);
  expect(price!.usd_per_hour).toBeCloseTo(2.1147, 10);
});

it("a new volume uses its estimate", () => {
  const { price } = vmDraftPrices({
    machinePrice: estimate(2),
    homeVolumeRequired: true,
    newVolumeEstimate: estimate(0.01),
  });
  expect(price!.usd_per_hour).toBeCloseTo(2.01, 10);
});

it("no partial total when the required volume's price is unknown", () => {
  for (const existingVolume of [{ metadata: {} }, undefined]) {
    expect(
      vmDraftPrices({
        machinePrice: estimate(2),
        homeVolumeRequired: true,
        existingVolume: existingVolume as any,
      }).price,
    ).toBeUndefined();
  }
});

it("a VM that doesn't require /home is its machine price", () => {
  expect(
    vmDraftPrices({ machinePrice: estimate(2), homeVolumeRequired: false })
      .price!.usd_per_hour,
  ).toBe(2);
});

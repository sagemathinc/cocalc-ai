/**
 * @jest-environment ./test/los-angeles-environment.js
 */

// (run in America/Los_Angeles: in a UTC process, reading the pricebook's
//  zone-less times as UTC can't be told apart from reading them as local)

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  parsePricebookTime,
  hyperstackFlavorPrice,
  hyperstackPriceIndex,
  hyperstackVolumeUsdPerHour,
} from "./hyperstack-pricing";

// Pricebook entries (a subset). `original_value` is the list price as
// Hyperstack publishes it; every `value` here is made up (and differs from
// the list price), to test that the list price is used unless `value` is
// asked for.
const PRICEBOOK = [
  { name: "vCPU", value: "0E-9", original_value: "0E-9" },
  { name: "RAM", value: "0E-9", original_value: "0E-9" },
  { name: "RTX-A6000", value: "0.400000000", original_value: "0.500000000" },
  {
    name: "A100-80G-PCIe",
    value: "1.100000000",
    original_value: "1.400000000",
  },
  { name: "L40", value: "0.800000000", original_value: "1.000000000" },
  { name: "Cloud-SSD", value: "0.000050000", original_value: "0.000096774" },
  { name: "PublicIP", value: "0.004000000", original_value: "0.006720430" },
  {
    name: "vCPU (cpu-only-flavors)",
    value: "0.030000000",
    original_value: "0.050000000",
  },
  {
    name: "RAM (cpu-only-flavors)",
    value: "0.020000000",
    original_value: "0.025000000",
  },
  {
    name: "hypervisor-local-storage (cpu-only-flavors)",
    value: "0.000400000",
    original_value: "0.000483871",
  },
].map((entry) => ({
  ...entry,
  start_time: "2024-07-08T11:09:00",
  end_time: "2028-07-08T23:59:59",
}));
const NOW = Date.parse("2026-12-12T00:00:00Z");
const n1CpuSmall = { name: "n1-cpu-small", cpu: 4, ram: 4, disk: 100 };

describe("hyperstackFlavorPrice", () => {
  it("prices a CPU flavor from `value` when asked", () => {
    // 4 x 0.03 + 4 x 0.02 + 100 x 0.0004 (the IP separately)
    const price = hyperstackFlavorPrice(
      n1CpuSmall,
      hyperstackPriceIndex(PRICEBOOK, "value", NOW),
    )!;
    expect(price.instance_usd_per_hour).toBeCloseTo(0.12 + 0.08 + 0.04, 7);
    expect(price.public_ip_usd_per_hour).toBeCloseTo(0.004, 8);
  });

  it("quotes the list price (original_value) by default", () => {
    const price = hyperstackFlavorPrice(
      n1CpuSmall,
      hyperstackPriceIndex(PRICEBOOK, undefined, NOW),
    )!;
    expect(price.instance_usd_per_hour).toBeCloseTo(0.2 + 0.1 + 0.0483871, 7);
    expect(price.total_usd_per_hour).toBeCloseTo(
      0.2 + 0.1 + 0.0483871 + 0.00672043,
      7,
    );
  });

  it("prices a GPU flavor by its GPU model and count", () => {
    const prices = hyperstackPriceIndex(PRICEBOOK, undefined, NOW);
    const a100x2 = {
      name: "n3-A100x2",
      cpu: 60,
      ram: 240,
      disk: 100,
      gpu: "A100-80G-PCIe",
      gpu_count: 2,
    };
    expect(hyperstackFlavorPrice(a100x2, prices)?.instance_usd_per_hour).toBe(
      2.8,
    );
    // the list price, not `value`
    expect(
      hyperstackFlavorPrice({ ...a100x2, gpu: "L40", gpu_count: 1 }, prices)
        ?.instance_usd_per_hour,
    ).toBe(1);
  });

  it("leaves a flavor unpriced when its GPU or the IP has no price", () => {
    const prices = hyperstackPriceIndex(PRICEBOOK, undefined, NOW);
    expect(
      hyperstackFlavorPrice(
        {
          name: "n3-H100x1",
          cpu: 28,
          ram: 180,
          disk: 100,
          gpu: "H100-80G-PCIe",
          gpu_count: 1,
        },
        prices,
      ),
    ).toBeUndefined();
    const noIp = hyperstackPriceIndex(
      PRICEBOOK.filter((p) => p.name !== "PublicIP"),
      undefined,
      NOW,
    );
    expect(hyperstackFlavorPrice(n1CpuSmall, noIp)).toBeUndefined();
  });
});

describe("hyperstackFlavorPrice: the public IP", () => {
  it("is required and must cost something; the total must be finite", () => {
    const flavorPrices = (ip: number, gpu = 1.4) =>
      new Map([
        ["A100-80G-PCIe", gpu],
        ["PublicIP", ip],
      ]);
    const a100 = {
      name: "n3-A100x1",
      cpu: 28,
      ram: 120,
      disk: 100,
      gpu: "A100-80G-PCIe",
      gpu_count: 1,
    };
    expect(hyperstackFlavorPrice(a100, flavorPrices(0.0067))).toBeDefined();
    expect(hyperstackFlavorPrice(a100, flavorPrices(0))).toBeUndefined();
    expect(
      hyperstackFlavorPrice(a100, flavorPrices(1e308, 1e308)),
    ).toBeUndefined();
  });
});

describe("hyperstackPriceIndex", () => {
  it("uses only entries active now", () => {
    const prices = hyperstackPriceIndex(
      [
        {
          name: "X",
          original_value: "1",
          start_time: "2030-01-01T00:00:00",
          end_time: null,
        },
        {
          name: "Y",
          original_value: "2",
          start_time: "2020-01-01T00:00:00",
          end_time: "2021-01-01T00:00:00",
        },
        {
          name: "Z",
          original_value: "3",
          start_time: "2020-01-01T00:00:00",
          end_time: null,
        },
      ],
      undefined,
      NOW,
    );
    expect([...prices.keys()]).toEqual(["Z"]);
  });

  const at = (over: object) => ({
    name: "L40",
    original_value: "1.0",
    start_time: null,
    end_time: null,
    ...over,
  });

  it("refuses a name whose active entries disagree, in either order; identical ones are fine", () => {
    const a = at({ original_value: "1.2" });
    const b = at({ original_value: "1.0" });
    expect(hyperstackPriceIndex([a, b], undefined, NOW).has("L40")).toBe(false);
    expect(hyperstackPriceIndex([b, a], undefined, NOW).has("L40")).toBe(false);
    expect(hyperstackPriceIndex([b, at({})], undefined, NOW).get("L40")).toBe(
      1,
    );
    // (a third row that agrees with the first doesn't revive the name)
    expect(hyperstackPriceIndex([a, b, a], undefined, NOW).has("L40")).toBe(
      false,
    );
  });

  it("refuses rates too large to represent, and nonzero rates that underflow to 0", () => {
    for (const original_value of ["1e309", "1e-400", "0.5e-330"]) {
      expect(
        hyperstackPriceIndex([at({ original_value })], undefined, NOW).has(
          "L40",
        ),
      ).toBe(false);
    }
    for (const zero of ["0E-9", "0.000", "0"]) {
      expect(
        hyperstackPriceIndex(
          [at({ original_value: zero })],
          undefined,
          NOW,
        ).get("L40"),
      ).toBe(0);
    }
  });

  it("never reads a missing, empty or blank rate as 0", () => {
    for (const original_value of [null, undefined, "", "   ", "abc", "-1"]) {
      expect(
        hyperstackPriceIndex([at({ original_value })], undefined, NOW).has(
          "L40",
        ),
      ).toBe(false);
    }
    expect(
      hyperstackPriceIndex(
        [at({ original_value: "0E-9" })],
        undefined,
        NOW,
      ).get("L40"),
    ).toBe(0);
  });

  it("refuses malformed or reversed bounds, even beside a valid entry", () => {
    for (const over of [
      { end_time: "soon" },
      { end_time: "Dec 1 2026" },
      { start_time: "2026-13-45T99:00:00" },
      { start_time: "2026-12-10T00:00:00", end_time: "2026-12-01T00:00:00" },
    ]) {
      // (the valid entry alone would price L40)
      expect(
        hyperstackPriceIndex([at({}), at(over)], undefined, NOW).has("L40"),
      ).toBe(false);
    }
    expect(hyperstackPriceIndex([at({})], undefined, NOW).get("L40")).toBe(1);
  });

  it("runs in a time zone other than UTC", () => {
    expect(new Date(Date.UTC(2026, 11, 12)).getTimezoneOffset()).not.toBe(0);
  });

  it("reads only valid calendar times; absent bounds are open, blank ones invalid", () => {
    expect(parsePricebookTime("2026-02-30T00:00:00")).toBe("invalid");
    expect(parsePricebookTime("2026-02-29T00:00:00")).toBe("invalid");
    expect(parsePricebookTime("2028-02-29T00:00:00")).toBe(
      Date.UTC(2028, 1, 29),
    );
    expect(parsePricebookTime("2026-12-12T24:00:00")).toBe("invalid");
    expect(parsePricebookTime("2026-12-12T00:00:00+15:00")).toBe("invalid");
    // (offsets run from -14:00 to +14:00)
    expect(parsePricebookTime("2026-12-12T00:00:00+14:59")).toBe("invalid");
    expect(parsePricebookTime("2026-12-12T00:00:00-14:01")).toBe("invalid");
    expect(parsePricebookTime("2026-12-12T00:00:00+14:00")).toBe(
      Date.UTC(2026, 11, 11, 10),
    );
    expect(parsePricebookTime("2026-12-12T00:00:00.5")).toBe(
      Date.UTC(2026, 11, 12, 0, 0, 0, 500),
    );
    expect(parsePricebookTime(null)).toBeNull();
    expect(parsePricebookTime(undefined)).toBeNull();
    expect(parsePricebookTime("")).toBe("invalid");
    expect(parsePricebookTime("   ")).toBe("invalid");
    // (a Feb 30 end doesn't keep a price active on March 1)
    expect(
      hyperstackPriceIndex(
        [at({ end_time: "2026-02-30T00:00:00" })],
        undefined,
        Date.parse("2026-03-01T00:00:00Z"),
      ).has("L40"),
    ).toBe(false);
  });

  it("reads zone-less pricebook times as UTC, whatever the hub's time zone", () => {
    expect(parsePricebookTime("2026-12-12T00:00:00")).toBe(
      Date.UTC(2026, 11, 12),
    );
    expect(parsePricebookTime("2026-12-12T00:00:00-08:00")).toBe(
      Date.UTC(2026, 11, 12, 8),
    );
    expect(parsePricebookTime(null)).toBeNull();
    expect(parsePricebookTime("Dec 1 2026")).toBe("invalid");
  });
});

describe("hyperstackVolumeUsdPerHour", () => {
  it("is Cloud-SSD per GB", () => {
    const prices = hyperstackPriceIndex(PRICEBOOK, undefined, NOW);
    expect(hyperstackVolumeUsdPerHour(50, prices)).toBeCloseTo(
      50 * 0.000096774,
      9,
    );
    // from `value` when asked
    expect(
      hyperstackVolumeUsdPerHour(
        10,
        hyperstackPriceIndex(PRICEBOOK, "value", NOW),
      ),
    ).toBeCloseTo(0.0005, 8);
    expect(hyperstackVolumeUsdPerHour(0, prices)).toBeUndefined();
    // a price too large to represent is no price
    expect(
      hyperstackVolumeUsdPerHour(10, new Map([["Cloud-SSD", 1e308]])),
    ).toBeUndefined();
    // a zero rate is no price, never a free volume
    expect(
      hyperstackVolumeUsdPerHour(10, new Map([["Cloud-SSD", 0]])),
    ).toBeUndefined();
  });
});

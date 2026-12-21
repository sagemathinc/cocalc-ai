/** @jest-environment jsdom */

import {
  formatIncludedAiLimit,
  getProjectDefaultsItems,
} from "../membership-status";

describe("membership status project defaults", () => {
  it("shows only cocalc-ai project runtime defaults", () => {
    expect(
      getProjectDefaultsItems({
        memory: 8000,
        memory_request: 4000,
        disk_quota: 10000,
        cores: 2,
        cpu_shares: 0,
        network: 1,
        member_host: 1,
      }),
    ).toEqual([
      {
        key: "memory",
        label: "Project RAM",
        value: "8 GB",
      },
      {
        key: "memory_request",
        label: "Project requested RAM",
        value: "4 GB",
      },
      {
        key: "disk_quota",
        label: "Per-project disk quota",
        value: "10 GB",
      },
    ]);
  });
});

describe("membership AI limits follow the site-funded Codex setting", () => {
  it("ON: shows the tier's included AI units", () => {
    expect(formatIncludedAiLimit(50, true)).toBe("50 units");
    expect(formatIncludedAiLimit(0, true)).toBe(
      "None: bring your own subscription",
    );
  });

  it("OFF: never shows AI as included, whatever the tier", () => {
    for (const limit of [50, 0, undefined]) {
      expect(formatIncludedAiLimit(limit, false)).toBe(
        "None: bring your own subscription",
      );
    }
  });
});

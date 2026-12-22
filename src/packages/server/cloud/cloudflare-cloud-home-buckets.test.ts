/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home's per-region buckets (`${r2_bucket_prefix}-vmhome-${region}`)
// in the site's Cloudflare teardown and R2 usage.

const mockQuery = jest.fn(async (_sql: string, _params?: unknown[]) => ({
  rows: [] as any[],
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: mockQuery }),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ r2_bucket_prefix: "site" }),
}));
jest.mock("@cocalc/server/cloud/cloudflare-r2-usage", () => ({
  ...jest.requireActual("@cocalc/server/cloud/cloudflare-r2-usage"),
  getCachedCloudflareR2Audit: async () => undefined,
}));

import { categoryForKey } from "./cloudflare-r2-usage";
import { classifyR2Buckets } from "./cloudflare-teardown";
import { vmHomeBucketRegion } from "@cocalc/server/compute/cloud-home/buckets";

describe("cloud /home buckets", () => {
  it("are recognised by name, for the site's prefix only", () => {
    expect(vmHomeBucketRegion("site", "site-vmhome-weur")).toBe("weur");
    expect(vmHomeBucketRegion("site", "site-vmhome-mars")).toBeUndefined();
    expect(vmHomeBucketRegion("site", "other-vmhome-weur")).toBeUndefined();
    expect(vmHomeBucketRegion(undefined, "site-vmhome-weur")).toBeUndefined();
  });

  it("their objects are their own usage categories", () => {
    expect(categoryForKey("vols/0b2c/snapshots/x")).toBe("cloud_home_volumes");
    expect(categoryForKey("lock/vols/0b2c/l1")).toBe("cloud_home_locks");
    expect(categoryForKey("rustic/shared-1/x")).toBe(
      "project_backup_rustic_repo",
    );
  });

  it("are included in a teardown as owned, with their lock rule noted", async () => {
    const warnings: string[] = [];
    const resources = await classifyR2Buckets({
      names: ["site-vmhome-enam", "site-vmhome-oc", "unrelated"],
      includeR2: true,
      bucketPrefix: "site",
      warnings,
    });
    expect(
      resources.map((r) => [r.name, r.classification, r.details?.cloud_home]),
    ).toEqual([
      ["site-vmhome-enam", "safe_owned", true],
      ["site-vmhome-oc", "safe_owned", true],
      ["unrelated", "unknown", undefined],
    ]);
    expect(resources[0].reason).toMatch(
      /cloud \/home bucket.*lock\/ rule is removed/,
    );
  });
});

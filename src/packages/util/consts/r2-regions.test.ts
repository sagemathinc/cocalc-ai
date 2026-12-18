/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { mapCloudRegionToR2Region } from "./r2-regions";

describe("mapCloudRegionToR2Region", () => {
  it.each([
    // Google Cloud and Nebius names
    ["us-central1", "enam"],
    ["us-west1", "wnam"],
    ["northamerica-northeast1", "enam"],
    ["europe-west4", "weur"],
    ["europe-central2", "eeur"],
    ["eu-north1", "weur"],
    ["uk-south1", "weur"],
    ["me-west1", "eeur"],
    ["asia-east1", "apac"],
    ["australia-southeast1", "oc"],
    ["southamerica-east1", "enam"],
    // Hyperstack names
    ["US-1", "enam"],
    ["CANADA-1", "enam"],
    ["NORWAY-1", "weur"],
    // RunPod names
    ["US-KS-2", "enam"],
    ["US-CA-2", "wnam"],
    ["US-OR-1", "wnam"],
    ["US-TX-3", "enam"],
    ["CA-MTL-1", "enam"],
    ["EUR-IS-1", "weur"],
    ["EUR-NO-1", "weur"],
    ["EU-RO-1", "eeur"],
    ["EU-CZ-1", "eeur"],
    ["AP-JP-1", "apac"],
    ["OC-AU-1", "oc"],
    // already an R2 region, and unknown
    ["ENAM", "enam"],
    ["", "wnam"],
  ])("%s is in %s", (region, r2) => {
    expect(mapCloudRegionToR2Region(region)).toBe(r2);
  });
});

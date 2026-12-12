/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { isManagedComputeVmName } from "./compute-vm-names";

const HEX24 = "0123456789abcdef01234567";

describe("isManagedComputeVmName", () => {
  it.each([
    `cocalc-vm-${HEX24}`,
    `cocalc-development-vm-${HEX24}`,
    `cocalc-staging-vm-${HEX24}`,
    `cocalc-d0123456789abcdef-p-vm-${HEX24}`,
  ])("recognizes %s", (name) => {
    expect(isManagedComputeVmName(name)).toBe(true);
  });

  it.each([
    undefined,
    null,
    "",
    `cocalc-vm-${HEX24}-boot`,
    `cocalc-vm-${HEX24.slice(1)}`,
    `cocalc-vm-${HEX24}0`,
    `cocalc-vol-${HEX24}`,
    `cocalc-host-${HEX24}`,
    `cocalc-vm-01234567-89ab-4cde-8f01-23456789abcd`,
    `cocalc-vm-${HEX24.toUpperCase()}`,
    `xcocalc-vm-${HEX24}`,
  ])("rejects %p", (name) => {
    expect(isManagedComputeVmName(name)).toBe(false);
  });
});

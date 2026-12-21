/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A volume is "not found" only when two complete reads in a row agree.

jest.mock("./client", () => ({
  getVolumes: jest.fn(),
  getVirtualMachines: jest.fn(),
}));

import {
  findVolumeConfirmed,
  listVirtualMachinesConfirmed,
} from "./volume-lookup";

const vol = (id: number) => ({ id, name: `v${id}` }) as any;

it("found on the first read: one read", async () => {
  const read = jest.fn(async () => [vol(1), vol(2)]);
  expect(await findVolumeConfirmed((v) => v.id === 2, read)).toEqual(vol(2));
  expect(read).toHaveBeenCalledTimes(1);
});

it("missed by one read (the list shifted between pages): found by the second", async () => {
  const reads = [[vol(1)], [vol(1), vol(2)]];
  const read = jest.fn(async () => reads.shift()!);
  expect(await findVolumeConfirmed((v) => v.id === 2, read)).toEqual(vol(2));
  expect(read).toHaveBeenCalledTimes(2);
});

it("absent from two reads in a row: not found", async () => {
  const read = jest.fn(async () => [vol(1)]);
  expect(await findVolumeConfirmed((v) => v.id === 2, read)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});

it("a failed read throws (never 'not found')", async () => {
  const read = jest
    .fn()
    .mockResolvedValueOnce([vol(1)])
    .mockRejectedValueOnce(new Error("page 2 failed"));
  await expect(findVolumeConfirmed((v) => v.id === 2, read)).rejects.toThrow(
    "page 2 failed",
  );
});

describe("VMs", () => {
  const vm = (id: number) => ({ id, name: `vm${id}` }) as any;

  it("the instance list is the union of two complete reads", async () => {
    const reads = [
      [vm(1), vm(2)],
      [vm(2), vm(3)],
    ];
    const read = jest.fn(async () => reads.shift()!);
    expect(
      (await listVirtualMachinesConfirmed(read)).map((v) => v.id).sort(),
    ).toEqual([1, 2, 3]);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The VM list is read page by page and is complete, or it throws: a VM
// missing from a partial list must never be taken as gone (or as not yet
// created, which would create a second one).

let mockPages: Array<() => any> = [];
const mockGet = jest.fn(async (_url: string, config: any) => {
  const page = config?.params?.page;
  const answer = mockPages[page - 1];
  if (!answer) throw new Error(`no page ${page}`);
  return { data: answer() };
});
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => ({ get: mockGet }) },
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));
jest.mock("./config", () => ({
  getHyperstackConfig: () => ({ apiKey: "synthetic" }),
}));

import { getVirtualMachines } from "./client";

const vmPage = (ids: number[], count?: number) => () => ({
  instances: ids.map((id) => ({ id, name: `vm${id}` })),
  ...(count != null ? { count } : {}),
});

beforeEach(() => {
  mockGet.mockClear();
  mockPages = [];
});

it("reads every page, numbered from 1, past the default page size", async () => {
  mockPages = [vmPage([1, 2], 3), vmPage([3], 3)];
  expect((await getVirtualMachines()).map((v) => v.id)).toEqual([1, 2, 3]);
  expect(mockGet.mock.calls.map((c) => c[1].params.page)).toEqual([1, 2]);
});

it("a VM on page two is found", async () => {
  mockPages = [vmPage([1], 2), vmPage([2], 2)];
  expect((await getVirtualMachines()).some((v) => v.id === 2)).toBe(true);
});

it("a failed later page throws", async () => {
  mockPages = [vmPage([1], 2)];
  await expect(getVirtualMachines()).rejects.toThrow("no page 2");
});

it("pages that end before the count throw", async () => {
  mockPages = [vmPage([1], 3), vmPage([], 3)];
  await expect(getVirtualMachines()).rejects.toThrow("incomplete");
});

it("a count that changes while reading throws", async () => {
  mockPages = [vmPage([1], 2), vmPage([2], 3)];
  await expect(getVirtualMachines()).rejects.toThrow("changed");
});

it("an unreadable page throws", async () => {
  mockPages = [() => ({ count: 1 })];
  await expect(getVirtualMachines()).rejects.toThrow("unreadable");
});

it("without a count, reads until an empty page", async () => {
  mockPages = [vmPage([1, 2]), vmPage([3]), vmPage([])];
  expect((await getVirtualMachines()).map((v) => v.id)).toEqual([1, 2, 3]);
});

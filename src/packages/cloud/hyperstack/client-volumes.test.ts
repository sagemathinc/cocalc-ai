/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The volume list is read page by page and is complete, or it throws: a
// volume missing from a partial list must never be taken as deleted.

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

import { getVolumes } from "./client";

const vol = (id: number) => ({ id, name: `v${id}` });
const page = (ids: number[], count?: number) => () => ({
  volumes: ids.map(vol),
  ...(count != null ? { count } : {}),
});

beforeEach(() => {
  mockGet.mockClear();
  mockPages = [];
});

it("reads every page, numbered from 1, until the count is reached", async () => {
  mockPages = [page([1, 2], 3), page([3], 3)];
  expect((await getVolumes(false)).map((v) => v.id)).toEqual([1, 2, 3]);
  expect(mockGet.mock.calls.map((c) => c[1].params.page)).toEqual([1, 2]);
  expect(mockGet.mock.calls[0][1].params.pageSize).toBeGreaterThan(0);
});

it("an empty account is one page", async () => {
  mockPages = [page([], 0)];
  expect(await getVolumes(false)).toEqual([]);
  expect(mockGet).toHaveBeenCalledTimes(1);
});

it("a volume on page two is found (a one-page read would miss it)", async () => {
  mockPages = [page([1], 2), page([2], 2)];
  expect((await getVolumes(false)).some((v) => v.id === 2)).toBe(true);
});

it("a failed later page throws: never a shorter list", async () => {
  mockPages = [page([1], 2)];
  await expect(getVolumes(false)).rejects.toThrow("no page 2");
});

it("pages that end before the count throw", async () => {
  mockPages = [page([1], 3), page([], 3)];
  await expect(getVolumes(false)).rejects.toThrow("incomplete");
});

it("a count that changes while reading throws", async () => {
  mockPages = [page([1], 2), page([2], 3)];
  await expect(getVolumes(false)).rejects.toThrow("changed");
});

it("an unreadable page throws", async () => {
  mockPages = [() => ({ count: 1 })];
  await expect(getVolumes(false)).rejects.toThrow("unreadable");
});

it("without a count, reads until an empty page", async () => {
  mockPages = [page([1, 2]), page([3]), page([])];
  expect((await getVolumes(false)).map((v) => v.id)).toEqual([1, 2, 3]);
});

it("a row without a usable id or name is unreadable, never counted", async () => {
  for (const [rows, why] of [
    [[{}], "no id"],
    [[{ name: "v" }], "no id"],
    [[{ id: "x1", name: "v" }], "no id"],
    [[{ id: 1 }], "no name"],
    [[{ id: 1, name: "  " }], "no name"],
  ] as const) {
    mockPages = [() => ({ volumes: rows, count: 1 })];
    await expect(getVolumes(false)).rejects.toThrow(why);
  }
});

it('1 and "1" are the same volume', async () => {
  mockPages = [() => ({ volumes: [{ id: 1, name: "a" }], count: 1 })];
  expect(await getVolumes(false)).toEqual([{ id: 1, name: "a" }]);
  mockPages = [
    () => ({
      volumes: [
        { id: 1, name: "a" },
        { id: "1", name: "a" },
      ],
      count: 2,
    }),
    () => ({ volumes: [], count: 2 }),
  ];
  await expect(getVolumes(false)).rejects.toThrow("incomplete");
});

it("without a count, a page that repeats earlier entries throws", async () => {
  mockPages = [page([1, 2]), page([1, 2]), page([])];
  await expect(getVolumes(false)).rejects.toThrow("repeats");
});

it("with a count, a page that repeats earlier entries throws too (no endless reads)", async () => {
  mockPages = [page([1], 2), page([1], 2), page([1], 2)];
  await expect(getVolumes(false)).rejects.toThrow("repeats");
});

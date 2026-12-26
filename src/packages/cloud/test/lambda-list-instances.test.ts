/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const listInstances = jest.fn();

jest.mock("../lambda/client", () => ({
  LambdaClient: jest.fn(() => ({ listInstances })),
}));

import { LambdaProvider } from "../lambda/provider";

const list = async () =>
  await new LambdaProvider().listInstances({ apiKey: "made-up" });

it("lists the instances, and an empty list is an answer", async () => {
  listInstances.mockResolvedValue([{ id: "vm-1", name: "one" }]);
  expect(await list()).toEqual([
    expect.objectContaining({ instance_id: "vm-1", name: "one" }),
  ]);
  listInstances.mockResolvedValue([]);
  expect(await list()).toEqual([]);
});

it("doesn't take an answer that isn't a list for an empty one", async () => {
  for (const answer of [undefined, null, {}]) {
    listInstances.mockResolvedValue(answer);
    await expect(list()).rejects.toThrow("did not answer with a list");
  }
});

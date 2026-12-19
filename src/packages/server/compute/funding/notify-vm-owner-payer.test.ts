/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When CoCalc gives up stopping an expired course VM, its payer (the
// instructor) is told too, with the payer's own text: each notice once.

const received: any[] = [];
jest.mock("@cocalc/server/notifications/compute-resource", () => ({
  receiveComputeResourceNotice: async (n: any) => {
    received.push(n);
  },
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));

import { notifyComputeVmOwner } from "./resource-notices";

const vm = {
  id: "11111111-1111-4111-8111-111111111111",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  name: "gpu",
  instance_generation: 3,
};
const payer = "33333333-3333-4333-8333-333333333333";

beforeEach(() => {
  received.length = 0;
});

it("tells the owner and a distinct payer, the payer with its own text", async () => {
  await notifyComputeVmOwner(vm, "lease_expired_stop_failed", {
    edge: "2026-12-18T00:00:00.000Z",
    throwOnFail: true,
    payer,
  });
  expect(received).toHaveLength(2);
  const [owner, copy] = received;
  expect(owner.account_id).toBe(vm.owner_account_id);
  expect(owner.audience).toBeUndefined();
  expect(copy).toMatchObject({
    account_id: payer,
    audience: "payer",
    reason: "lease_expired_stop_failed",
  });
  expect(copy.id).not.toBe(owner.id);
  // the same expiry again: the same ids (delivered once)
  await notifyComputeVmOwner(vm, "lease_expired_stop_failed", {
    edge: "2026-12-18T00:00:00.000Z",
    payer,
  });
  expect(received.slice(2).map((n) => n.id)).toEqual([owner.id, copy.id]);
});

it("(control) no payer copy when the payer is the owner, or there is none", async () => {
  await notifyComputeVmOwner(vm, "lease_expired_stop_failed", {
    payer: vm.owner_account_id,
  });
  await notifyComputeVmOwner(vm, "lease_expired_stop_failed", {});
  expect(received.map((n) => n.account_id)).toEqual([
    vm.owner_account_id,
    vm.owner_account_id,
  ]);
});

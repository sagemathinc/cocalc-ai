/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// compute.recoverCourseVmDeadline's entry point: an agent is refused before
// anything else, the caller is the session's account, and fresh
// authentication comes before the change. The change itself (payer or
// admin, bounds, audit, replay) is covered by
// compute/funding/course-vm-recovery.integration.test.ts.

const order: string[] = [];
const mockFreshAuth = jest.fn(async (..._a: any[]) => {
  order.push("fresh-auth");
});
const mockRecover = jest.fn(async (opts: any) => {
  order.push("recover");
  return { id: opts.vm_id, expires_at: new Date("2027-01-20T00:00:00Z") };
});

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async () => ({ rows: [] }) }),
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  requireComputeOwnerFreshAuth: (...a: any[]) => mockFreshAuth(...a),
}));
jest.mock("@cocalc/server/compute/funding/course-vm-recovery", () => ({
  recoverCourseVmDeadline: (opts: any) => mockRecover(opts),
}));

import { recoverCourseVmDeadline } from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const VM_ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  order.length = 0;
  mockFreshAuth.mockClear();
  mockRecover.mockClear();
});

it("refuses an agent before anything else", async () => {
  await expect(
    recoverCourseVmDeadline({
      account_id: ACCOUNT,
      agent_auth: { account_id: ACCOUNT } as any,
      id: VM_ID,
      idempotency_key: "k-1",
    }),
  ).rejects.toThrow(/agent/);
  expect(order).toEqual([]);
});

it("refuses a key reserved for the system before anything else", async () => {
  await expect(
    recoverCourseVmDeadline({
      account_id: ACCOUNT,
      id: VM_ID,
      idempotency_key: "course-x",
    }),
  ).rejects.toThrow(/reserved/);
  expect(order).toEqual([]);
});

it("checks fresh authentication, then recovers as the session's account; returns only the id and the deadline", async () => {
  const result = await recoverCourseVmDeadline({
    account_id: ACCOUNT,
    id: VM_ID,
    until: "2027-01-20T00:00:00Z",
    idempotency_key: "k-2",
  });
  expect(order).toEqual(["fresh-auth", "recover"]);
  expect(mockRecover).toHaveBeenCalledWith(
    expect.objectContaining({ account_id: ACCOUNT, vm_id: VM_ID }),
  );
  expect(result).toEqual({
    id: VM_ID,
    expires_at: "2027-01-20T00:00:00.000Z",
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A busy session lock is never taken for success: the scheduled stop and
// the per-VM billing lock retry instead. Real PostgreSQL advisory locks.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { ensureComputeScheduledStopSchema } from "./schema";
import { scheduledStopLockKey } from "./scheduled-stop";
import { withVmBillingLock } from "./session-lock";
import { RetryableComputeWorkError } from "./work-errors";
import type { ComputeVmRow, ComputeWorkRow } from "./types";
import { handleComputeWork } from "./worker";
import { stopProviderComputeVm } from "./provider";

jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: "running",
    instance: { public_ip: "192.0.2.1" },
  })),
  stopProviderComputeVm: jest.fn(async () => {}),
}));

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);

// holds a session advisory lock on another connection while fn runs
async function whileHeld<T>(key: string, fn: () => Promise<T>) {
  const client = await getPool().connect();
  await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
  try {
    return await fn();
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    client.release();
  }
}

postgresIt(
  "a scheduled stop whose lock is busy is retried, not taken as done",
  async () => {
    const { rows } = await getPool().query<ComputeVmRow>(
      `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,state,desired_state,stop_at,stop_after_minutes,stop_generation)
       VALUES ($1::uuid,$2,$3,'lock-test',$1::uuid::text || '.example',2,'account-prepaid','stopping','stopped',NOW() - interval '1 minute',60,1) RETURNING *`,
      [randomUUID(), randomUUID(), getConfiguredBayId()],
    );
    const vm = rows[0];
    await whileHeld(scheduledStopLockKey(vm.id), async () => {
      await expect(
        handleComputeWork({
          resource_kind: "vm",
          resource_id: vm.id,
          action: "stop",
          idempotency_key: "scheduled-stop-1",
        } as ComputeWorkRow),
      ).rejects.toBeInstanceOf(RetryableComputeWorkError);
    });
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
  },
);

describe("the per-VM billing lock", () => {
  postgresIt("a holder's nested call for the same VM runs", async () => {
    const id = randomUUID();
    const order: string[] = [];
    await withVmBillingLock(id, async () => {
      order.push("outer");
      await withVmBillingLock(id, async () => {
        order.push("nested");
      });
    });
    expect(order).toEqual(["outer", "nested"]);
  });

  postgresIt("busy in another session is a retryable error", async () => {
    const id = randomUUID();
    let ran = false;
    await whileHeld(`compute-vm-billing:${id}`, async () => {
      await expect(
        withVmBillingLock(id, async () => {
          ran = true;
        }),
      ).rejects.toBeInstanceOf(RetryableComputeWorkError);
    });
    expect(ran).toBe(false);
    // and free again afterwards
    await withVmBillingLock(id, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The maintenance pass's delivery of queued VM alerts, against the real
// database: a send that hangs does not hold up the other VMs' alerts (and is
// not sent again while it may still be running), and alerts that keep
// failing back off, so they cannot fill every batch.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "./db";
import { ensureComputeWorkQueueSchema } from "./schema";

const sends: string[] = [];
let hung: Promise<void> | undefined;
let releaseHung: (() => void) | undefined;
const failing = new Set<string>();

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (alert: any) => {
    sends.push(alert.subject);
    if (alert.subject === "hangs") return await hung;
    if (failing.has(alert.subject)) throw new Error("messages unavailable");
  }),
}));

import { deliverQueuedComputeAlerts } from "./worker";

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  sends.length = 0;
  failing.clear();
  hung = new Promise((resolve) => {
    releaseHung = resolve;
  });
  await getPool().query("DELETE FROM compute_vms");
});
afterEach(() => releaseHung?.());

// A VM with one queued alert (ids order the batch when all are due).
async function queued(subject: string, id = randomUUID()) {
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,metadata)
     VALUES ($1::uuid,$2,$3,'alerts',$1::uuid::text || '.example',2,'account-prepaid','nebius','eu-north1','cpu-d3','box','on_demand','on_demand',1,'stopped','stopped',$4)`,
    [
      id,
      randomUUID(),
      getConfiguredBayId(),
      {
        pending_alerts: [
          {
            key: `k-${subject}`,
            subject,
            body: "b",
            queued_at: new Date().toISOString(),
          },
        ],
      },
    ],
  );
  return id;
}
const queue = async (id: string) =>
  (await getComputeVmById(id))!.metadata.pending_alerts;

it("a hung send does not hold up another VM's alert, and is not sent again while it runs", async () => {
  const a = await queued("hangs", "00000000-0000-4000-8000-000000000001");
  const b = await queued("healthy", "00000000-0000-4000-8000-000000000002");
  expect(await deliverQueuedComputeAlerts(100, 200)).toBe(1);
  expect(sends).toEqual(["hangs", "healthy"]);
  expect(await queue(b)).toBeUndefined();
  expect(await queue(a)).toHaveLength(1);
  // the next pass: A's send may still be running, so it is not sent again
  expect(await deliverQueuedComputeAlerts(100, 200)).toBe(0);
  expect(sends).toEqual(["hangs", "healthy"]);
  // A's send completes: it records its own delivery
  releaseHung!();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await queue(a)).toBeUndefined();
  expect((await getComputeVmById(a))!.metadata.delivered_alerts).toEqual([
    "k-hangs",
  ]);
});

it("alerts that keep failing back off, so more of them than a batch cannot keep a healthy one waiting", async () => {
  for (let i = 1; i <= 3; i += 1) {
    failing.add(`fails-${i}`);
    await queued(`fails-${i}`, `00000000-0000-4000-8000-00000000000${i}`);
  }
  const healthy = await queued(
    "healthy",
    "ffffffff-ffff-4fff-8fff-ffffffffffff",
  );
  // batches of two: the failing ones come first, then back off
  await deliverQueuedComputeAlerts(2, 200);
  expect(sends).toEqual(["fails-1", "fails-2"]);
  await deliverQueuedComputeAlerts(2, 200);
  expect(sends).toEqual(["fails-1", "fails-2", "fails-3", "healthy"]);
  expect(await queue(healthy)).toBeUndefined();
  const failed = (await queue("00000000-0000-4000-8000-000000000001"))[0];
  expect(failed.attempts).toBe(1);
  expect(Date.parse(failed.next_attempt_at)).toBeGreaterThan(Date.now());
});

it("the queue scan has its partial index", async () => {
  const { rows } = await getPool().query(
    "SELECT indexdef FROM pg_indexes WHERE tablename='compute_vms' AND indexname='compute_vms_queued_alerts'",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].indexdef).toContain("pending_alerts");
});

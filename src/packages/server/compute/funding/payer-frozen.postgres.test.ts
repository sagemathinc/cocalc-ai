/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The checks of a course VM and volume on an attached bay, when billing is
// frozen for their payer. The client, the queue and its refusals are real; only
// the way to the other bay is replaced, and nothing runs the queue.

import { randomUUID } from "node:crypto";
import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { handleBillingAuthorityTransportRequest } from "@cocalc/server/purchases/billing-authority/service";
import {
  acquireBillingAuthorityLease,
  claimNextBillingAuthorityCommand,
  markBillingAuthorityLeaseServing,
  setBillingAuthorityAccountFrozen,
} from "@cocalc/server/purchases/billing-authority/store";
import { isComputeFundingRefusal } from "@cocalc/util/compute-funding";
import { enforceCourseVmFunding } from "./vm-funding";
import { requireCourseVolumeService } from "./volume-funding";

let role = "attached";
jest.mock("@cocalc/server/cluster-config", () => ({
  ...jest.requireActual("@cocalc/server/cluster-config"),
  getConfiguredClusterRole: () => role,
}));
let afterSubmit: (() => Promise<unknown>) | undefined;
jest.mock("@cocalc/server/purchases/billing-authority/inter-bay", () => ({
  callSeedBillingAuthority: async (request: any) => {
    role = "standalone";
    try {
      const answer = await handleBillingAuthorityTransportRequest(request);
      if (request.action === "submit") await afterSubmit?.();
      return JSON.parse(JSON.stringify(answer));
    } finally {
      role = "attached";
    }
  },
}));

const describePostgres =
  process.env.COCALC_TEST_USE_PGLITE === "1" ? describe.skip : describe;

describePostgres("a payer whose billing is frozen", () => {
  const enabled = process.env.COCALC_BILLING_AUTHORITY_ENABLED;
  const identity = { instance_id: randomUUID(), generation: 0 };
  beforeAll(async () => {
    await initEphemeralDatabase({});
    process.env.COCALC_BILLING_AUTHORITY_ENABLED = "1";
    await getPool().query(
      `INSERT INTO billing_authority_migrations
         (name, phase, processed_count, complete, started_at, updated_at, completed_at)
       VALUES ('account-security-fences-v1','complete',0,TRUE,NOW(),NOW(),NOW())
       ON CONFLICT DO NOTHING`,
    );
    const lease = await acquireBillingAuthorityLease({
      instance_id: identity.instance_id,
      lease_ms: 600_000,
      supervised_singleton: true,
    });
    identity.generation = lease!.generation;
    await markBillingAuthorityLeaseServing(identity);
  }, 60_000);
  afterEach(() => {
    afterSubmit = undefined;
  });
  afterAll(async () => {
    if (enabled == null) delete process.env.COCALC_BILLING_AUTHORITY_ENABLED;
    else process.env.COCALC_BILLING_AUTHORITY_ENABLED = enabled;
    await getPool().query("DELETE FROM billing_authority_commands");
    await getPool().query("DELETE FROM billing_authority_account_fences");
    await getPool().query("DELETE FROM billing_authority_lease");
    await getPool().query("DELETE FROM billing_authority_migrations");
    await getPool().end();
  });

  async function fixture() {
    const payer = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      payer,
    ]);
    const id = randomUUID();
    const later = new Date(Date.now() + 15 * 60_000).toISOString();
    const row = {
      id,
      owner_account_id: randomUUID(),
      owning_bay_id: getConfiguredBayId(),
      created_at: new Date(),
      desired_state: "running",
      instance_generation: 1,
      effective_pricing_model: "on_demand",
    };
    const funding_epoch = randomUUID();
    const course_funding = {
      source: { kind: "course", payer_account_id: payer },
      funding_epoch,
      binding: {
        funding_epoch,
        source: { kind: "course" },
        payer_account_id: payer,
        reservation_id: randomUUID(),
        resource_id: id,
        resource_generation: 1,
        owner_account_id: row.owner_account_id,
        owning_bay_id: row.owning_bay_id,
        stop_at: later,
        authorized_until: later,
        storage_delete_at: later,
      },
    };
    const running_rates = { on_demand: { hourly_cost_usd: "1" } };
    const resource = {
      ...row,
      metadata: { billing: { course_funding, running_rates } },
    } as any;
    const volume = structuredClone(resource);
    volume.desired_state = "ready";
    volume.metadata.billing.course_funding.binding.resource_kind =
      "compute-volume";
    return {
      payer,
      vm: async () => await enforceCourseVmFunding(resource),
      volume: async () =>
        await requireCourseVolumeService(volume).then(
          () => undefined,
          (err) => err,
        ),
    };
  }
  const freeze = async (account_id: string) =>
    await setBillingAuthorityAccountFrozen({
      account_id,
      frozen: true,
      cause: "operator",
      reason: "test",
    });

  // (by the queue, not for another reason)
  const expectRestricted = (err: any) => {
    expect(isComputeFundingRefusal(err)).toBe(true);
    expect(err.message).toMatch(/Billing is restricted/);
  };
  async function expectRefused(f: Awaited<ReturnType<typeof fixture>>) {
    expect(await f.vm()).toBe("stop");
    expectRestricted(await f.volume());
  }

  it("before the check is sent: refused", async () => {
    const f = await fixture();
    await freeze(f.payer);
    await expectRefused(f);
  });

  it("while the check waits in the queue: refused", async () => {
    const f = await fixture();
    afterSubmit = async () => await freeze(f.payer);
    expect(await f.vm()).toBe("stop");
    const g = await fixture();
    afterSubmit = async () => await freeze(g.payer);
    expectRestricted(await g.volume());
  });

  it("found when the check is taken from the queue (the account was banned): refused", async () => {
    const f = await fixture();
    afterSubmit = async () => {
      await getPool().query(
        "UPDATE accounts SET banned=true WHERE account_id=$1",
        [f.payer],
      );
      expect(await claimNextBillingAuthorityCommand(identity)).toBeUndefined();
    };
    expect(await f.vm()).toBe("stop");
  });

  it("an authority that isn't there is no refusal", async () => {
    const f = await fixture();
    await getPool().query("UPDATE billing_authority_lease SET draining=TRUE");
    try {
      expect(await f.vm()).toBeUndefined();
      const err = await f.volume();
      expect(err).toMatchObject({ status: 503 });
      expect(isComputeFundingRefusal(err)).toBe(false);
    } finally {
      await getPool().query(
        "UPDATE billing_authority_lease SET draining=FALSE",
      );
    }
  });
});

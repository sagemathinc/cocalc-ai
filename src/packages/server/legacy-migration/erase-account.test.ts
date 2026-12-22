/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";
import { after, before } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import {
  adminEraseLegacyAccount,
  isErasedLegacyAccountSql,
  notErasedRawRecordSql,
} from "./erase-account";

const ADMIN = uuid();

beforeAll(async () => {
  await before({ noConat: true });
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS legacy_migration_raw_records (
      source VARCHAR(64) NOT NULL,
      legacy_id TEXT NOT NULL,
      payload JSONB NOT NULL,
      created TIMESTAMP NOT NULL DEFAULT NOW(),
      updated TIMESTAMP NOT NULL DEFAULT NOW(),
      PRIMARY KEY (source, legacy_id)
    )`);
}, 60_000);
afterAll(after);

beforeEach(async () => {
  for (const table of [
    "legacy_migration_raw_records",
    "legacy_migration_account_links",
    "legacy_migration_projects",
    "legacy_migration_accounts",
  ]) {
    await getPool().query(`DELETE FROM ${table}`);
  }
});

async function legacyAccount(
  legacy_account_id: string,
  stripe_customer_id: string | null = `cus_${legacy_account_id}`,
) {
  await getPool().query(
    `INSERT INTO legacy_migration_accounts
       (legacy_account_id, email_address, email_address_verified, first_name,
        last_name, display_name, stripe_customer_id, last_active, metadata,
        created, updated)
     VALUES ($1, $2, true, 'Ada', 'Lovelace', 'Ada L', $3, NOW(),
             '{"source":"dump","signup":"x"}'::jsonb, NOW(), NOW())`,
    [legacy_account_id, `${legacy_account_id}@example.com`, stripe_customer_id],
  );
}

async function raw(source: string, legacy_id: string, payload: object) {
  await getPool().query(
    `INSERT INTO legacy_migration_raw_records (source, legacy_id, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [source, legacy_id, JSON.stringify(payload)],
  );
}

async function rawIds(): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT source || ':' || legacy_id AS id FROM legacy_migration_raw_records
      ORDER BY 1`,
  );
  return rows.map(({ id }) => id);
}

async function accountRow(legacy_account_id: string) {
  const { rows } = await getPool().query(
    `SELECT * FROM legacy_migration_accounts WHERE legacy_account_id=$1`,
    [legacy_account_id],
  );
  return rows[0];
}

const erase = (legacy_account_id: string, extra: object = {}) =>
  adminEraseLegacyAccount({
    account_id: ADMIN,
    legacy_account_id,
    reason: "erasure request",
    support_reference: "ref-1",
    ...extra,
  });

async function accountWithRecords(id: string) {
  await legacyAccount(id);
  await raw("purchases", `p-${id}`, {
    id: `p-${id}`,
    legacy_account_id: id,
    cost: 12.5,
    time: "2019-01-01T00:00:00Z",
    invoice_id: "in_1",
    description: `paid by ${id}@example.com`,
  });
  await raw("subscriptions", `s-${id}`, {
    id: `s-${id}`,
    legacy_account_id: id,
    cost: 7,
    status: "canceled",
  });
  await raw("stripe_subscriptions", `ss-${id}`, {
    id: `ss-${id}`,
    stripe_customer_id: `cus_${id}`,
    customer_email: `${id}@example.com`,
  });
  await raw("site_licenses", `l-${id}`, {
    id: `l-${id}`,
    info: { purchased: { account_id: id } },
    managers: [id],
  });
}

describe("adminEraseLegacyAccount", () => {
  it("previews without changing anything", async () => {
    await accountWithRecords("a1");
    const preview = await erase("a1");
    expect(preview).toMatchObject({
      status: "erasable",
      committed: false,
      refusals: [],
      raw_records: {
        purchases: 1,
        subscriptions: 1,
        stripe_subscriptions: 1,
        site_licenses: 1,
      },
    });
    expect((await accountRow("a1")).email_address).toBe("a1@example.com");
    expect(await rawIds()).toHaveLength(4);
  });

  it("erases personal data and records, keeping a payment record", async () => {
    await accountWithRecords("a1");
    await accountWithRecords("other");
    const result = await erase("a1", { commit: true });
    expect(result).toMatchObject({ status: "erased", committed: true });

    const row = await accountRow("a1");
    for (const field of [
      "email_address",
      "email_address_verified",
      "first_name",
      "last_name",
      "display_name",
      "last_active",
    ]) {
      expect(row[field]).toBeNull();
    }
    expect(row.stripe_customer_id).toBe("cus_a1");
    expect(Object.keys(row.metadata)).toEqual(["erased"]);
    expect(row.metadata.erased).toMatchObject({
      actor_account_id: ADMIN,
      reason: "erasure request",
      support_reference: "ref-1",
      payment_record: { stripe_customer_id: "cus_a1" },
    });
    const kept = JSON.stringify(row.metadata);
    expect(kept).not.toMatch(/example\.com|Ada|Lovelace/);
    expect(row.metadata.erased.payment_record.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "purchases",
          id: "p-a1",
          cost: 12.5,
          invoice_id: "in_1",
        }),
      ]),
    );

    // only the other account's records remain
    expect(await rawIds()).toEqual([
      "purchases:p-other",
      "site_licenses:l-other",
      "stripe_subscriptions:ss-other",
      "subscriptions:s-other",
    ]);
    expect((await accountRow("other")).email_address).toBe("other@example.com");
    expect(await erase("a1", { commit: true })).toMatchObject({
      status: "already-erased",
    });
  });

  it("refuses an account linked to a cocalc.ai account unless forced", async () => {
    await legacyAccount("a1");
    await getPool().query(
      `INSERT INTO legacy_migration_account_links
         (legacy_account_id, account_id, claim_method, metadata, created, updated)
       VALUES ('a1', $1, 'verified-email',
               '{"match_method":"email","gmail_canonical_email":"a1@example.com"}'::jsonb,
               NOW(), NOW())`,
      [uuid()],
    );
    const refused = await erase("a1", { commit: true });
    expect(refused).toMatchObject({ status: "refused", committed: false });
    expect(refused.refusals.join(" ")).toMatch(/linked to 1 cocalc\.ai/);
    expect((await accountRow("a1")).email_address).toBe("a1@example.com");

    expect(
      await erase("a1", { commit: true, force_linked: true }),
    ).toMatchObject({ status: "erased" });
    const { rows } = await getPool().query(
      `SELECT metadata FROM legacy_migration_account_links
        WHERE legacy_account_id='a1'`,
    );
    expect(rows[0].metadata).toEqual({ match_method: "email" });
  });

  it("refuses an account with legacy projects or shared site licenses", async () => {
    await legacyAccount("a1");
    await getPool().query(
      `INSERT INTO legacy_migration_projects
         (legacy_project_id, owner_legacy_account_id, legacy_users)
       VALUES ($1, 'someone-else', '{"a1": {"group": "collaborator"}}'::jsonb)`,
      [uuid()],
    );
    await raw("site_licenses", "l-shared", {
      id: "l-shared",
      managers: ["a1", "someone-else"],
    });
    const result = await erase("a1", { commit: true });
    expect(result.status).toBe("refused");
    expect(result.refusals).toHaveLength(2);
    expect(result.refusals.join(" ")).toMatch(/shares 1 legacy projects/);
    expect(result.refusals.join(" ")).toMatch(/other managers/);
    expect((await accountRow("a1")).first_name).toBe("Ada");
  });

  it("gives the importer what it needs to skip an erased account", async () => {
    await accountWithRecords("a1");
    await erase("a1", { commit: true });
    const { rows } = await getPool().query(
      `SELECT
         ${isErasedLegacyAccountSql("a")} AS erased,
         (SELECT ${notErasedRawRecordSql("p.payload")}
            FROM (VALUES ('{"legacy_account_id":"a1"}'::jsonb)) AS p(payload))
           AS by_account,
         (SELECT ${notErasedRawRecordSql("p.payload")}
            FROM (VALUES ('{"stripe_customer_id":"cus_a1"}'::jsonb)) AS p(payload))
           AS by_customer,
         (SELECT ${notErasedRawRecordSql("p.payload")}
            FROM (VALUES ('{"managers":["a1"]}'::jsonb)) AS p(payload))
           AS by_manager,
         (SELECT ${notErasedRawRecordSql("p.payload")}
            FROM (VALUES ('{"legacy_account_id":"b2"}'::jsonb)) AS p(payload))
           AS unrelated
         FROM legacy_migration_accounts a WHERE a.legacy_account_id='a1'`,
    );
    expect(rows[0]).toEqual({
      erased: true,
      by_account: false,
      by_customer: false,
      by_manager: false,
      unrelated: true,
    });
  });
});

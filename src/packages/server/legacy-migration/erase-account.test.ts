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
  withLegacyMigrationWriterLock,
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
    "legacy_migration_account_link_events",
    "legacy_migration_account_links",
    "legacy_migration_financial_claims",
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
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (source, legacy_id) DO UPDATE SET payload=EXCLUDED.payload`,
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
    subscription_id: `ss-${id}`,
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
    expect(row.metadata.erased.deleted_raw_records).toEqual(
      expect.arrayContaining([
        { source: "purchases", legacy_id: "p-a1" },
        { source: "stripe_subscriptions", legacy_id: "ss-a1" },
      ]),
    );
    expect(JSON.stringify(row.metadata)).not.toMatch(
      /example\.com|@|Ada|Lovelace/,
    );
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
  });

  it("refuses, deleting nothing, when a site license is another account's", async () => {
    // purchased by C; the account to erase is its only manager
    await legacyAccount("a1");
    await raw("site_licenses", "l-c", {
      id: "l-c",
      info: { purchased: { account_id: "c" } },
      managers: ["a1"],
    });
    const result = await erase("a1", { commit: true });
    expect(result.status).toBe("refused");
    expect(result.refusals.join(" ")).toMatch(/site_licenses:l-c/);
    expect(await rawIds()).toEqual(["site_licenses:l-c"]);
    expect((await accountRow("a1")).first_name).toBe("Ada");
  });

  it("refuses, deleting nothing, on a Stripe match by email only", async () => {
    await legacyAccount("a1");
    await raw("stripe_subscriptions", "ss-x", {
      subscription_id: "ss-x",
      stripe_customer_id: "cus_someone_else",
      customer_email: "A1@example.com",
    });
    await raw("stripe_subscriptions", "ss-meta", {
      subscription_id: "ss-meta",
      stripe_customer_id: "cus_a1",
      account_id_metadata: "another-account",
    });
    const result = await erase("a1", { commit: true });
    expect(result.status).toBe("refused");
    expect(result.refusals.join(" ")).toMatch(/stripe_subscriptions:ss-meta/);
    expect(result.refusals.join(" ")).toMatch(/stripe_subscriptions:ss-x/);
    expect(await rawIds()).toHaveLength(2);
  });

  it("keeps only non-personal fields in links, link events and claims", async () => {
    await legacyAccount("a1");
    const linked = uuid();
    await getPool().query(
      `INSERT INTO legacy_migration_account_links
         (legacy_account_id, account_id, claim_method, metadata, created, updated)
       VALUES ('a1', $1, 'support-admin', $2::jsonb, NOW(), NOW())`,
      [
        linked,
        JSON.stringify({
          match_method: "email",
          email_address: "a1@example.com",
          gmail_canonical_email: "a1@example.com",
          reason: "asked by Ada Lovelace",
          created_by: ADMIN,
          evidence: { ip: "192.0.2.1", user_agent: "x", name: "Ada" },
        }),
      ],
    );
    for (const [action, metadata] of [
      ["link", { reason: "Ada asked", evidence: { name: "Ada" } }],
      [
        "unlink",
        {
          previous_metadata: {
            match_method: "email",
            email_address: "a1@example.com",
            evidence: { name: "Ada" },
          },
        },
      ],
    ] as const) {
      await getPool().query(
        `INSERT INTO legacy_migration_account_link_events
           (id, legacy_account_id, account_id, actor_account_id, action, reason,
            support_reference, claim_method, metadata, created)
         VALUES ($1, 'a1', $2, $3, $4, 'per Ada Lovelace', 'ada@example.com',
                 'support-admin', $5::jsonb, NOW())`,
        [uuid(), linked, ADMIN, action, JSON.stringify(metadata)],
      );
    }
    await getPool().query(
      `INSERT INTO legacy_migration_financial_claims
         (legacy_account_id, account_id, status, metadata, created, updated)
       VALUES ('a1', $1, 'applied', $2::jsonb, NOW(), NOW())`,
      [
        linked,
        JSON.stringify({
          email_address: "a1@example.com",
          display_name: "Ada L",
          balance: 12.5,
          active_subscription_count: 1,
          entitlement_credits: [{ title: "Ada's license" }],
        }),
      ],
    );

    expect((await erase("a1", { commit: true })).status).toBe("refused");
    expect(
      await erase("a1", { commit: true, force_linked: true }),
    ).toMatchObject({ status: "erased" });

    const link = await getPool().query(
      "SELECT metadata FROM legacy_migration_account_links WHERE legacy_account_id='a1'",
    );
    expect(link.rows[0].metadata).toEqual({
      match_method: "email",
      created_by: ADMIN,
    });
    const events = await getPool().query(
      `SELECT action, reason, support_reference, metadata
         FROM legacy_migration_account_link_events
        WHERE legacy_account_id='a1' ORDER BY action`,
    );
    expect(events.rows).toEqual([
      {
        action: "link",
        reason: "[redacted at legacy account erasure]",
        support_reference: null,
        metadata: {},
      },
      {
        action: "unlink",
        reason: "[redacted at legacy account erasure]",
        support_reference: null,
        metadata: { previous_metadata: { match_method: "email" } },
      },
    ]);
    const claim = await getPool().query(
      "SELECT metadata FROM legacy_migration_financial_claims WHERE legacy_account_id='a1'",
    );
    expect(claim.rows[0].metadata).toEqual({
      balance: 12.5,
      active_subscription_count: 1,
    });
  });

  it("refuses an account with legacy projects", async () => {
    await legacyAccount("a1");
    await getPool().query(
      `INSERT INTO legacy_migration_projects
         (legacy_project_id, owner_legacy_account_id, legacy_users)
       VALUES ($1, 'someone-else', '{"a1": {"group": "collaborator"}}'::jsonb)`,
      [uuid()],
    );
    const result = await erase("a1", { commit: true });
    expect(result.status).toBe("refused");
    expect(result.refusals.join(" ")).toMatch(/shares 1 legacy projects/);
    expect((await accountRow("a1")).first_name).toBe("Ada");
  });

  it("sweeps again: records that reappear after an erasure are deleted", async () => {
    await accountWithRecords("a1");
    await erase("a1", { commit: true });
    // an importer that ignored the tombstone put a deleted record back
    await raw("stripe_subscriptions", "ss-a1", {
      subscription_id: "ss-a1",
      customer_email: "a1@example.com",
    });
    expect((await erase("a1")).raw_records).toEqual({
      stripe_subscriptions: 1,
    });
    expect(await erase("a1", { commit: true })).toMatchObject({
      status: "already-erased",
      committed: true,
    });
    expect(await rawIds()).toEqual([]);
  });

  it("requires literal booleans and no email address in the audit text", async () => {
    await legacyAccount("a1");
    await expect(erase("a1", { commit: "false" })).rejects.toThrow(
      /commit must be a boolean/,
    );
    await expect(erase("a1", { force_linked: "true" })).rejects.toThrow(
      /force_linked must be a boolean/,
    );
    await expect(
      erase("a1", { reason: "asked by a1@example.com" }),
    ).rejects.toThrow(/must not contain an email address/);
    await expect(
      erase("a1", { support_reference: "x@example.com" }),
    ).rejects.toThrow(/must not contain an email address/);
    expect((await accountRow("a1")).email_address).toBe("a1@example.com");
  });

  it("waits for a writer already running, then erases what it wrote", async () => {
    await legacyAccount("a1");
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let written!: () => void;
    const wrote = new Promise<void>((resolve) => (written = resolve));
    const writer = withLegacyMigrationWriterLock(async (client) => {
      await client.query(
        `INSERT INTO legacy_migration_raw_records (source, legacy_id, payload)
         VALUES ('purchases', 'late', '{"legacy_account_id":"a1"}'::jsonb)`,
      );
      written();
      await released;
    });
    await wrote;
    let erased = false;
    const erasure = erase("a1", { commit: true }).then((result) => {
      erased = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(erased).toBe(false); // waiting for the writer
    release();
    await writer;
    expect((await erasure).status).toBe("erased");
    expect(await rawIds()).toEqual([]);
  });

  it("gives every importer what it needs to skip an erased account", async () => {
    await accountWithRecords("a1");
    await erase("a1", { commit: true });
    const guard = (source: string, legacyId: string, payload: object) =>
      getPool()
        .query(
          `SELECT ${notErasedRawRecordSql({
            source: "$1::text",
            legacyId: "$2::text",
            payload: "$3::jsonb",
          })} AS ok`,
          [source, legacyId, JSON.stringify(payload)],
        )
        .then(({ rows }) => rows[0].ok);
    const { rows } = await getPool().query(
      `SELECT ${isErasedLegacyAccountSql("a")} AS erased
         FROM legacy_migration_accounts a WHERE a.legacy_account_id='a1'`,
    );
    expect(rows[0].erased).toBe(true);
    // a deleted record, even with nothing identifying the account
    expect(
      await guard("stripe_subscriptions", "ss-a1", {
        customer_email: "a1@example.com",
      }),
    ).toBe(false);
    expect(await guard("purchases", "new", { legacy_account_id: "a1" })).toBe(
      false,
    );
    expect(
      await guard("stripe_subscriptions", "new", {
        stripe_customer_id: "cus_a1",
      }),
    ).toBe(false);
    expect(
      await guard("stripe_subscriptions", "new2", {
        account_id_metadata: "a1",
      }),
    ).toBe(false);
    expect(await guard("site_licenses", "new", { managers: ["a1"] })).toBe(
      false,
    );
    expect(await guard("purchases", "p-b2", { legacy_account_id: "b2" })).toBe(
      true,
    );
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool, { getTransactionClient } from "@cocalc/database/pool";
import { after, before } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { Client as PgClient } from "pg";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adminEraseLegacyAccount,
  classifyEmail,
  canonicalEmail,
  canonicalEmailSql,
  legacyErasureImportConflicts,
  isErasedLegacyAccountIdSql,
  isErasedLegacyAccountSql,
  LEGACY_MIGRATION_WRITER_LOCK,
  lockLegacyMigrationWriter,
  notErasedRawRecordSql,
  withLegacyMigrationWriterLock,
  withoutErasedLegacyUsersSql,
} from "./erase-account";
import { runLegacyDumpImport } from "./import-dump";
import { runStripeSubscriptionsCsvImport } from "./import-stripe-subscriptions-csv";
import {
  adminUnlinkLegacyAccount,
  ensureVerifiedEmailLinks,
  financialRowsForAccount,
  ensureVerifiedEmailLinksForAllAccounts,
} from ".";
import { resetServerSettingsCache } from "@cocalc/database/settings/server-settings";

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
    // an importer that ignored the tombstone put a deleted record back; it
    // is still the account's by its own customer id
    await raw("stripe_subscriptions", "ss-a1", {
      subscription_id: "ss-a1",
      stripe_customer_id: "cus_a1",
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

  it("never re-links an erased account, even when linking started first", async () => {
    await legacyAccount("a1");
    const current = uuid();
    await getPool().query(
      `INSERT INTO accounts (account_id, email_address, email_address_verified, created)
       VALUES ($1, 'a1@example.com', '{"a1@example.com": true}'::jsonb, NOW())`,
      [current],
    );
    // link nothing yet, but run the linker's one-time schema setup now (its
    // DDL would otherwise wait for the erasure below by itself)
    await getPool().query(
      "UPDATE accounts SET deleted=true WHERE account_id=$1",
      [current],
    );
    await ensureVerifiedEmailLinksForAllAccounts();
    await getPool().query(
      "UPDATE accounts SET deleted=false WHERE account_id=$1",
      [current],
    );
    // an erasure is under way: it holds the lock and has erased the row
    const erasure = await getTransactionClient();
    await erasure.query("SELECT pg_advisory_xact_lock($1)", [
      LEGACY_MIGRATION_WRITER_LOCK,
    ]);
    await erasure.query(
      `UPDATE legacy_migration_accounts
          SET email_address=NULL, metadata='{"erased":{}}'::jsonb
        WHERE legacy_account_id='a1'`,
    );
    let linked = false;
    const linking = ensureVerifiedEmailLinksForAllAccounts().then((n) => {
      linked = true;
      return n;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(linked).toBe(false); // waiting for the erasure
    await erasure.query("COMMIT");
    erasure.release();
    await linking;
    const { rows } = await getPool().query(
      "SELECT 1 FROM legacy_migration_account_links WHERE legacy_account_id='a1'",
    );
    expect(rows).toEqual([]);
    await getPool().query("DELETE FROM accounts WHERE account_id=$1", [
      current,
    ]);
  });

  it("gives the project importer what it needs to leave erased accounts out", async () => {
    await legacyAccount("a1");
    await legacyAccount("b2");
    await erase("a1", { commit: true });
    const { rows } = await getPool().query(
      `SELECT ${withoutErasedLegacyUsersSql("$1::jsonb")} AS users,
              ${isErasedLegacyAccountIdSql("'a1'")} AS a1_erased,
              ${isErasedLegacyAccountIdSql("'b2'")} AS b2_erased,
              ${isErasedLegacyAccountIdSql("NULL::text")} AS none_erased`,
      [
        JSON.stringify({
          a1: { group: "owner" },
          b2: { group: "collaborator" },
        }),
      ],
    );
    expect(rows[0]).toEqual({
      users: { b2: { group: "collaborator" } },
      a1_erased: true,
      b2_erased: false,
      none_erased: false,
    });
  });

  describe("contradictory evidence is a conflict", () => {
    it("refuses a Stripe record naming the account but carrying another's customer id and email", async () => {
      await legacyAccount("a1", null);
      await legacyAccount("b2");
      await raw("stripe_subscriptions", "ss-mixed", {
        subscription_id: "ss-mixed",
        account_id_metadata: "a1",
        stripe_customer_id: "cus_b2",
        customer_email: "b2@example.com",
      });
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(
        /stripe_subscriptions:ss-mixed/,
      );
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-mixed"]);
    });

    it("refuses a record matched by a customer id another account shares", async () => {
      await legacyAccount("a1", "cus_shared");
      await legacyAccount("b2", "cus_shared");
      await raw("stripe_subscriptions", "ss-shared", {
        subscription_id: "ss-shared",
        stripe_customer_id: "cus_shared",
      });
      expect((await erase("a1", { commit: true })).status).toBe("refused");
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-shared"]);
    });

    it("refuses a site license with no purchaser, or malformed managers", async () => {
      await legacyAccount("a1");
      await raw("site_licenses", "l-nopurchaser", { managers: ["a1"] });
      await raw("site_licenses", "l-malformed", {
        info: { purchased: { account_id: "a1" } },
        managers: "a1",
      });
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(/site_licenses:l-nopurchaser/);
      expect(result.refusals.join(" ")).toMatch(/site_licenses:l-malformed/);
      expect(await rawIds()).toHaveLength(2);
    });

    it("refuses a Gmail-canonical email-only match", async () => {
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, email_address, stripe_customer_id, metadata, created, updated)
         VALUES ('g1', 'legacy.erase.fixture.g1@gmail.com', 'cus_g1', '{}'::jsonb, NOW(), NOW())`,
      );
      await raw("stripe_subscriptions", "ss-gmail", {
        subscription_id: "ss-gmail",
        stripe_customer_id: "cus_unknown",
        customer_email: "legacyerasefixtureg1+tag@googlemail.com",
      });
      const result = await erase("g1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(
        /stripe_subscriptions:ss-gmail/,
      );
    });

    it("re-sweeping does not delete a record that came back naming another account", async () => {
      await accountWithRecords("a1");
      await legacyAccount("b2");
      await erase("a1", { commit: true });
      // the same id comes back, now B's purchase
      await raw("purchases", "p-a1", { id: "p-a1", legacy_account_id: "b2" });
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(/purchases:p-a1/);
      expect(await rawIds()).toEqual(["purchases:p-a1"]);
    });
  });

  it("keeps no form of the address: a later email-only record is imported (known gap)", async () => {
    await getPool().query(
      `INSERT INTO legacy_migration_accounts
         (legacy_account_id, email_address, stripe_customer_id, metadata, created, updated)
       VALUES ('g1', 'legacy.erase.fixture.g1@gmail.com', NULL, '{}'::jsonb, NOW(), NOW())`,
    );
    await erase("g1", { commit: true });
    const row = await accountRow("g1");
    expect(row.metadata.erased.email_key).toBeUndefined();
    expect(row.metadata.erased.email_key_id).toBeUndefined();
    expect(JSON.stringify(row.metadata)).not.toMatch(/@|fixture|g1/i);
    const guard = async (payload: Record<string, unknown>) =>
      (
        await getPool().query(
          `SELECT ${notErasedRawRecordSql({
            source: "'stripe_subscriptions'",
            legacyId: "'brand-new'",
            payload: "$1::jsonb",
          })} AS ok`,
          [JSON.stringify(payload)],
        )
      ).rows[0].ok;
    // naming only the old address under a new id: imported
    expect(
      await guard({ customer_email: "Legacy.Erase.Fixture.G1@gmail.com" }),
    ).toBe(true);
    // naming the erased account: skipped
    expect(await guard({ account_id_metadata: "g1" })).toBe(false);
  });

  it("canonicalizes an address with exactly one @, in JavaScript and SQL alike", async () => {
    for (const email of [
      "Legacy.Erase.Fixture.G1+x@GoogleMail.com",
      "someone@Example.com",
      "a@b@gmail.com",
      "no-at-sign",
    ]) {
      const { rows } = await getPool().query(
        `SELECT ${canonicalEmailSql("$1::text")} AS c`,
        [email],
      );
      expect(rows[0].c).toBe(canonicalEmail(email));
    }
    expect(canonicalEmail("a@b@gmail.com")).toBeNull();
  });

  it("an unlink's audit text on an erased account may not contain an email address", async () => {
    await getPool().query(
      `INSERT INTO server_settings (name, value) VALUES ('legacy_migration_enabled', 'yes')
       ON CONFLICT (name) DO UPDATE SET value='yes'`,
    );
    resetServerSettingsCache();
    await legacyAccount("a1");
    const target = uuid();
    await getPool().query(
      `INSERT INTO legacy_migration_account_links
         (legacy_account_id, account_id, claim_method, metadata, created, updated)
       VALUES ('a1', $1, 'support-admin', '{}'::jsonb, NOW(), NOW())`,
      [target],
    );
    await erase("a1", { commit: true, force_linked: true });
    await expect(
      adminUnlinkLegacyAccount({
        account_id: ADMIN,
        target_account_id: target,
        legacy_account_id: "a1",
        reason: "asked by a1@example.com",
      }),
    ).rejects.toThrow(/must not contain an email address/);
    expect(
      await adminUnlinkLegacyAccount({
        account_id: ADMIN,
        target_account_id: target,
        legacy_account_id: "a1",
        reason: "erasure follow-up",
      }),
    ).toEqual({ removed: true });
  });

  describe("review regressions", () => {
    for (const force_linked of [false, true]) {
      it(`refuses a record that comes back with another account's email (force_linked=${force_linked})`, async () => {
        await legacyAccount("a1");
        await legacyAccount("b2");
        await raw("stripe_subscriptions", "ss-r", {
          subscription_id: "ss-r",
          account_id_metadata: "a1",
          stripe_customer_id: "cus_a1",
          customer_email: "b2@example.com",
        });
        expect((await erase("a1", { commit: true, force_linked })).status).toBe(
          "refused",
        );
        // fix the row, erase, then the conflicting row comes back
        await raw("stripe_subscriptions", "ss-r", {
          subscription_id: "ss-r",
          account_id_metadata: "a1",
          stripe_customer_id: "cus_a1",
          customer_email: "a1@example.com",
        });
        expect((await erase("a1", { commit: true, force_linked })).status).toBe(
          "erased",
        );
        await raw("stripe_subscriptions", "ss-r", {
          subscription_id: "ss-r",
          account_id_metadata: "a1",
          stripe_customer_id: "cus_a1",
          customer_email: "b2@example.com",
        });
        const retry = await erase("a1", { commit: true, force_linked });
        expect(retry.status).toBe("refused");
        expect(retry.committed).toBe(false);
        expect(await rawIds()).toEqual(["stripe_subscriptions:ss-r"]);
      });
    }

    it("refuses a returning record with an email, which it can no longer compare", async () => {
      await legacyAccount("a1");
      await erase("a1", { commit: true });
      await raw("stripe_subscriptions", "ss-same", {
        subscription_id: "ss-same",
        stripe_customer_id: "cus_a1",
        customer_email: "A1@Example.com",
      });
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(/stripe_subscriptions:ss-same/);
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-same"]);
      // without an email it is the account's, and deleted
      await raw("stripe_subscriptions", "ss-same", {
        subscription_id: "ss-same",
        stripe_customer_id: "cus_a1",
      });
      expect(await erase("a1", { commit: true })).toMatchObject({
        status: "already-erased",
        committed: true,
      });
      expect(await rawIds()).toEqual([]);
    });

    it("refuses malformed ownership fields instead of coercing them", async () => {
      await legacyAccount("a1");
      await raw("site_licenses", "l-nested", {
        info: { purchased: { account_id: "a1" } },
        managers: [["a1"]],
      });
      await raw("site_licenses", "l-obj-purchaser", {
        info: { purchased: { account_id: ["a1"] } },
        managers: ["a1"],
      });
      await raw("stripe_subscriptions", "ss-obj", {
        subscription_id: "ss-obj",
        account_id_metadata: ["a1"],
        stripe_customer_id: "cus_a1",
      });
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(/site_licenses:l-nested/);
      expect(await rawIds()).toHaveLength(3);
    });

    it("reports, for review, an import record of an erased account that names a live one", async () => {
      await legacyAccount("a1");
      await legacyAccount("b2");
      await erase("a1", { commit: true });
      const client = await getTransactionClient();
      try {
        const conflicts = await legacyErasureImportConflicts(client, [
          {
            source: "stripe_subscriptions",
            legacy_id: "ss-b2",
            payload: {
              account_id_metadata: "b2",
              stripe_customer_id: "cus_a1",
            },
          },
          {
            source: "purchases",
            legacy_id: "p-a1-only",
            payload: { legacy_account_id: "a1" },
          },
        ]);
        expect(conflicts).toEqual(["stripe_subscriptions:ss-b2"]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });

  it("trims and restricts addresses alike in JavaScript and SQL", async () => {
    for (const email of [
      "  A1@Example.com ",
      " Legacy.Erase.Fixture.G1+x@GoogleMail.com\t",
      "\u00fc@example.com",
      "a b@example.com",
      "\u212a@example.com",
      "\u00a0a1@example.com\u00a0",
      "\ufeffa1@example.com",
      "\u2028a1@example.com",
    ]) {
      const { rows } = await getPool().query(
        `SELECT ${canonicalEmailSql("$1::text")} AS c`,
        [email],
      );
      expect(rows[0].c).toBe(canonicalEmail(email));
    }
    expect(canonicalEmail("\u00fc@example.com")).toBeNull();
  });

  it("finds an email-only record despite surrounding whitespace, and refuses", async () => {
    await legacyAccount("a1");
    await raw("stripe_subscriptions", "ss-ws", {
      subscription_id: "ss-ws",
      customer_email: "  A1@example.com ",
    });
    const result = await erase("a1", { commit: true });
    expect(result.status).toBe("refused");
    expect(result.refusals.join(" ")).toMatch(/stripe_subscriptions:ss-ws/);
  });

  describe("unsupported addresses", () => {
    it("refuses an account whose own address can't be compared, keeping its records", async () => {
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, email_address, stripe_customer_id, metadata, created, updated)
         VALUES ('u1', 'fixture\u00fc@example.com', NULL, '{}'::jsonb, NOW(), NOW())`,
      );
      await raw("stripe_subscriptions", "ss-u", {
        subscription_id: "ss-u",
        stripe_customer_id: "cus_unknown",
        customer_email: "fixture\u00fc@example.com",
      });
      for (const commit of [false, true]) {
        const result = await erase("u1", { commit });
        expect(result.status).toBe("refused");
        expect(result.refusals.join(" ")).toMatch(/can compare/);
      }
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-u"]);
      expect((await accountRow("u1")).email_address).toBe(
        "fixture\u00fc@example.com",
      );
    });

    it("never treats a Kelvin-sign address as its ASCII look-alike", async () => {
      expect(classifyEmail("\u212a@example.com")).toEqual({
        kind: "unsupported",
      });
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, email_address, stripe_customer_id, metadata, created, updated)
         VALUES ('k1', 'k@example.com', 'cus_k1', '{}'::jsonb, NOW(), NOW())`,
      );
      expect((await erase("k1", { commit: true })).status).toBe("erased");
      await raw("stripe_subscriptions", "ss-kelvin", {
        subscription_id: "ss-kelvin",
        account_id_metadata: "k1",
        stripe_customer_id: "cus_k1",
        customer_email: "\u212a@example.com",
      });
      const result = await erase("k1", { commit: true });
      expect(result.status).toBe("refused");
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-kelvin"]);
    });
  });

  describe("ids the erasure record keeps", () => {
    it("refuses when an owned record's id or the account id carries an address", async () => {
      await legacyAccount("a1");
      await raw("subscriptions", "s-x@example.com", {
        id: "s-x@example.com",
        legacy_account_id: "a1",
      });
      for (const commit of [false, true]) {
        const result = await erase("a1", { commit });
        expect(result.status).toBe("refused");
        expect(result.refusals.join(" ")).toMatch(
          /1 ids the erasure record would keep look like an email address/,
        );
        // the refusal itself names no address
        expect(result.refusals.join(" ")).not.toMatch(/x@example/);
      }
      expect(await rawIds()).toEqual(["subscriptions:s-x@example.com"]);
      expect((await accountRow("a1")).email_address).toBe("a1@example.com");
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, metadata, created, updated)
         VALUES ('b2@example.com', '{}'::jsonb, NOW(), NOW())`,
      );
      expect((await erase("b2@example.com", { commit: true })).status).toBe(
        "refused",
      );
    });

    it("refuses a re-sweep when an earlier erasure kept such an id", async () => {
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, metadata, created, updated)
         VALUES ('a1', $1::jsonb, NOW(), NOW())`,
        [
          JSON.stringify({
            erased: {
              erased_at: "2026-01-01T00:00:00Z",
              deleted_raw_records: [
                { source: "purchases", legacy_id: "p-y@example.com" },
              ],
            },
          }),
        ],
      );
      const result = await erase("a1", { commit: true });
      expect(result.status).toBe("refused");
      expect(result.refusals.join(" ")).toMatch(/look like an email address/);
    });

    it("refuses when a financial claim keeps a customer id that looks like an address", async () => {
      for (const [id, customer] of [
        ["a1", "x@example.com"],
        ["c9", "cus_c9"],
      ]) {
        await legacyAccount(id);
        const linked = uuid();
        await getPool().query(
          `INSERT INTO legacy_migration_account_links
             (legacy_account_id, account_id, claim_method, metadata, created, updated)
           VALUES ($1, $2, 'admin', '{}'::jsonb, NOW(), NOW())`,
          [id, linked],
        );
        await getPool().query(
          `INSERT INTO legacy_migration_financial_claims
             (legacy_account_id, account_id, status, stripe_customer_id, metadata, created, updated)
           VALUES ($1, $2, 'applied', $3, '{}'::jsonb, NOW(), NOW())`,
          [id, linked, customer],
        );
      }
      for (const commit of [false, true]) {
        const result = await erase("a1", { commit, force_linked: true });
        expect(result.status).toBe("refused");
        expect(result.refusals.join(" ")).toMatch(
          /1 financial claims of the account keep a customer id that looks like an email address/,
        );
        expect(result.refusals.join(" ")).not.toMatch(/x@example/);
      }
      expect((await accountRow("a1")).email_address).toBe("a1@example.com");
      const { rows } = await getPool().query(
        `SELECT stripe_customer_id FROM legacy_migration_financial_claims
          WHERE legacy_account_id='a1'`,
      );
      expect(rows[0].stripe_customer_id).toBe("x@example.com");
      // a well-formed claim id is no obstacle
      expect(
        (await erase("c9", { commit: true, force_linked: true })).status,
      ).toBe("erased");
    });

    it("drops allowlisted text values that carry an address", async () => {
      await legacyAccount("a1");
      const current = uuid();
      await getPool().query(
        `INSERT INTO legacy_migration_account_links
           (legacy_account_id, account_id, claim_method, metadata, created, updated)
         VALUES ('a1', $1, 'admin', $2::jsonb, NOW(), NOW())`,
        [
          current,
          JSON.stringify({
            match_method: "z@example.com",
            created_by: "admin",
            email_address: "a1@example.com",
          }),
        ],
      );
      expect(
        (await erase("a1", { commit: true, force_linked: true })).status,
      ).toBe("erased");
      const { rows } = await getPool().query(
        `SELECT metadata FROM legacy_migration_account_links
          WHERE legacy_account_id='a1'`,
      );
      expect(rows[0].metadata).toEqual({ created_by: "admin" });
    });
  });

  it("links on the caller's locked transaction, so a queued erasure can't hang it", async () => {
    await legacyAccount("a1");
    const current = uuid();
    await getPool().query(
      `INSERT INTO accounts (account_id, email_address, email_address_verified, created)
       VALUES ($1, 'a1@example.com', '{"a1@example.com": true}'::jsonb, NOW())`,
      [current],
    );
    // the erasure on its own connection: the test pool has only two, and
    // the linker also reads through the pool
    const {
      rows: [{ db }],
    } = await getPool().query("SELECT current_database() AS db");
    const erasure = new PgClient({ database: db });
    await erasure.connect();
    await erasure.query("BEGIN");
    const holder = await getTransactionClient();
    try {
      await lockLegacyMigrationWriter(holder);
      // an erasure queues behind the holder's shared lock
      const queued = erasure.query("SELECT pg_advisory_xact_lock($1)", [
        LEGACY_MIGRATION_WRITER_LOCK,
      ]);
      for (let i = 0; ; i++) {
        const { rows } = await holder.query(
          `SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND mode = 'ExclusiveLock'
              AND NOT granted
              AND pg_blocking_pids(pid) @> ARRAY[pg_backend_pid()]`,
        );
        if (rows.length > 0) break;
        if (i > 400) throw new Error("the erasure never queued");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // a second shared lock would now wait behind the erasure
      const linked = await Promise.race([
        ensureVerifiedEmailLinks(current, holder).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      expect(linked).toBe(true);
      const { rows } = await holder.query(
        `SELECT 1 FROM legacy_migration_account_links
          WHERE legacy_account_id='a1' AND account_id=$1`,
        [current],
      );
      expect(rows).toHaveLength(1);
      await holder.query("COMMIT");
      await queued;
      await erasure.query("COMMIT");
    } finally {
      holder.release();
      await erasure.end();
      await getPool().query("DELETE FROM accounts WHERE account_id=$1", [
        current,
      ]);
    }
  });

  describe("the real importers", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "legacy-erasure-import-"));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    async function writeAccounts(rows: object[]) {
      await writeFile(
        join(dir, "accounts.ndjson.gz"),
        gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"),
      );
    }

    async function writeStripeCsv(rows: [string, string, string][]) {
      const file = join(dir, "stripe_subscriptions.csv");
      await writeFile(
        file,
        ["id,Customer ID,Customer Email,Plan,Status"]
          .concat(
            rows.map(([id, cus, email]) => `${id},${cus},${email},p,active`),
          )
          .join("\n") + "\n",
      );
      return file;
    }

    it("stores an unsupported account address as given, so erasure refuses it", async () => {
      await writeAccounts([
        {
          legacy_account_id: "kv",
          email_address: "\u212a@example.com",
          stripe_customer_id: "cus_kv",
        },
        {
          legacy_account_id: "pad",
          email_address: "\u00a0pad@example.com",
        },
        {
          legacy_account_id: "ascii",
          email_address: "  Ascii@Example.COM \t",
        },
      ]);
      await runLegacyDumpImport(["--dir", dir, "--only", "accounts"]);
      expect((await accountRow("kv")).email_address).toBe("\u212a@example.com");
      expect((await accountRow("pad")).email_address).toBe(
        "\u00a0pad@example.com",
      );
      expect((await accountRow("ascii")).email_address).toBe(
        "ascii@example.com",
      );
      // an ASCII "k" record of the same customer is not the Kelvin account's
      await raw("stripe_subscriptions", "ss-k", {
        subscription_id: "ss-k",
        stripe_customer_id: "cus_kv",
        customer_email: "k@example.com",
      });
      for (const commit of [false, true]) {
        const result = await erase("kv", { commit });
        expect(result.status).toBe("refused");
        expect(result.refusals.join(" ")).toMatch(/can compare/);
      }
      expect(await rawIds()).toEqual(["stripe_subscriptions:ss-k"]);
    });

    it("stores unsupported CSV addresses exactly as given, in both importers", async () => {
      await legacyAccount("a1");
      expect((await erase("a1", { commit: true })).status).toBe("erased");
      const rows: [string, string, string][] = [
        ["c-nbsp", "cus_unknown_1", "\u00a0someone@example.com"],
        ["c-bom", "cus_unknown_2", "\ufeffsomeone@example.com"],
        ["c-ls", "cus_unknown_3", "\u2028someone@example.com"],
        ["c-nbsp-only", "cus_unknown_4", "\u00a0"],
        ["c-kelvin", "cus_unknown_5", "\u212a@example.com"],
        ["c-ascii", "cus_unknown_6", " Someone@Example.com "],
      ];
      const file = await writeStripeCsv(rows);
      const expected = Object.fromEntries(
        rows.map(([id, , email]) => [
          id,
          id === "c-ascii" ? "Someone@Example.com" : email,
        ]),
      );
      for (const run of [
        () => runStripeSubscriptionsCsvImport(["--file", file, "--apply"]),
        () =>
          runLegacyDumpImport(["--dir", dir, "--only", "stripe_subscriptions"]),
      ]) {
        await getPool().query(`DELETE FROM legacy_migration_raw_records`);
        await quietly(run);
        const { rows: stored } = await getPool().query(
          `SELECT legacy_id, payload->>'customer_email' AS email
             FROM legacy_migration_raw_records`,
        );
        expect(
          Object.fromEntries(stored.map((r) => [r.legacy_id, r.email])),
        ).toEqual(expected);
      }
    });

    it("an import waiting on an erasure's lock then skips the erased account's records", async () => {
      const file = await writeStripeCsv([
        ["c-1", "cus_gone", "someone@example.com"],
        ["c-2", "cus_other", "other@example.com"],
      ]);
      const blocker = await getTransactionClient();
      let settled = false;
      let importing: Promise<string> | undefined;
      try {
        await blocker.query("SELECT pg_advisory_xact_lock($1)", [
          LEGACY_MIGRATION_WRITER_LOCK,
        ]);
        importing = quietlyLogged(() =>
          runStripeSubscriptionsCsvImport(["--file", file, "--apply"]),
        ).finally(() => {
          settled = true;
        });
        importing.catch(() => {});
        // wait until the import is queued on the advisory lock (asked on
        // the blocker's own connection: the pool may have none to spare)
        for (let i = 0; ; i++) {
          const { rows } = await blocker.query(
            `SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND mode = 'ShareLock'
                AND NOT granted
                AND pg_blocking_pids(pid) @> ARRAY[pg_backend_pid()]`,
          );
          if (rows.length > 0) break;
          if (i > 400 || settled) {
            throw new Error("the import never waited on the lock");
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(settled).toBe(false);
        // an erasure of the account with customer cus_gone commits meanwhile
        await blocker.query(
          `INSERT INTO legacy_migration_accounts
             (legacy_account_id, stripe_customer_id, metadata, created, updated)
           VALUES ('gone', 'cus_gone', '{"erased":{}}'::jsonb, NOW(), NOW())`,
        );
        await blocker.query("COMMIT");
      } catch (err) {
        await blocker.query("ROLLBACK");
        throw err;
      } finally {
        blocker.release();
      }
      expect(await importing).toMatch(
        /processed 2 raw record\(s\): wrote 1, held back 1/,
      );
      expect(await rawIds()).toEqual(["stripe_subscriptions:c-2"]);
    });

    it("rejects malformed identity fields in a dump before they become ownership evidence", async () => {
      await writeAccounts([
        { legacy_account_id: "a", email_address: ["A@example.com"] },
        { legacy_account_id: ["arr"], email_address: "arr@example.com" },
        { legacy_account_id: "ok", email_address: "ok@example.com" },
      ]);
      const purchases = [
        { id: "p-array", legacy_account_id: ["ok"], cost: 1 },
        { id: "p-object", legacy_account_id: { id: "ok" }, cost: 1 },
        { id: "p-number", legacy_account_id: 7, cost: 1 },
        { id: 17, legacy_account_id: "ok", cost: 1 },
        { id: "p-missing", cost: 1 },
      ];
      await writeFile(
        join(dir, "purchases.ndjson.gz"),
        gzipSync(purchases.map((row) => JSON.stringify(row)).join("\n") + "\n"),
      );
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await runLegacyDumpImport([
          "--dir",
          dir,
          "--only",
          "accounts,purchases",
        ]);
        const warned = warn.mock.calls.map((c) => `${c[0]}`).join("\n");
        expect(warned).toMatch(/accounts row 1 .*malformed email_address/);
        expect(warned).toMatch(/accounts row 2 .*malformed legacy_account_id/);
        expect(warned).toMatch(/purchases row 1 .*malformed legacy_account_id/);
        expect(warned).toMatch(/purchases row 2 .*malformed legacy_account_id/);
        expect(warned).toMatch(/purchases row 3 .*malformed legacy_account_id/);
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
      expect(await accountRow("a")).toBeUndefined();
      expect(await accountRow("arr")).toBeUndefined();
      expect((await accountRow("ok")).email_address).toBe("ok@example.com");
      expect(await rawIds()).toEqual(["purchases:17", "purchases:p-missing"]);
      const preview = await erase("ok");
      expect(preview.status).toBe("erasable");
      const result = await erase("ok", { commit: true });
      expect(result.status).toBe("erased");
      // only the well-formed record of the account was deleted
      expect(await rawIds()).toEqual(["purchases:p-missing"]);
    });

    async function writeNdjson(name: string, rows: object[]) {
      await writeFile(
        join(dir, `${name}.ndjson.gz`),
        gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"),
      );
    }

    // the run's console.log lines
    async function quietlyLogged(f: () => Promise<unknown>): Promise<string> {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await f();
        return log.mock.calls.map((c) => `${c[0]}`).join("\n");
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
    }

    async function quietly<T>(f: () => Promise<T>): Promise<string> {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await f();
        return warn.mock.calls.map((c) => `${c[0]}`).join("\n");
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
    }

    it("rejects a non-string Stripe customer id, and refuses erasing a malformed stored one", async () => {
      await writeAccounts([
        { legacy_account_id: "n1", stripe_customer_id: 123 },
        {
          legacy_account_id: "o1",
          stripe_customer_id: { email: "o1@example.com" },
        },
      ]);
      const warned = await quietly(() =>
        runLegacyDumpImport(["--dir", dir, "--only", "accounts"]),
      );
      expect(warned).toMatch(/accounts row 1 .*malformed stripe_customer_id/);
      expect(warned).toMatch(/accounts row 2 .*malformed stripe_customer_id/);
      expect(await accountRow("n1")).toBeUndefined();
      expect(await accountRow("o1")).toBeUndefined();
      // rows an older import coerced
      for (const [id, customer] of [
        ["n2", "123"],
        ["o2", '{"email": "o2@example.com"}'],
      ]) {
        await getPool().query(
          `INSERT INTO legacy_migration_accounts
             (legacy_account_id, stripe_customer_id, metadata, created, updated)
           VALUES ($1, $2, '{}'::jsonb, NOW(), NOW())`,
          [id, customer],
        );
        await raw("stripe_subscriptions", `ss-${id}`, {
          subscription_id: `ss-${id}`,
          stripe_customer_id: customer,
        });
        for (const commit of [false, true]) {
          const result = await erase(id, { commit });
          expect(result.status).toBe("refused");
          expect(result.refusals.join(" ")).toMatch(
            /customer id has an unrecognized format/,
          );
        }
        expect((await accountRow(id)).stripe_customer_id).toBe(customer);
      }
      expect(await rawIds()).toEqual([
        "stripe_subscriptions:ss-n2",
        "stripe_subscriptions:ss-o2",
      ]);
    });

    it("keeps the first of rows sharing an id, and rejects malformed fallback ids", async () => {
      await legacyAccount("ok");
      await legacyAccount("other");
      await writeNdjson("purchases", [
        { id: 17, legacy_account_id: "ok", cost: 1 },
        { id: "17", legacy_account_id: "other", cost: 1 },
        // the same content, keys in another order
        { cost: 1, legacy_account_id: "ok", id: 17 },
        { subscription_id: ["17"], legacy_account_id: "other" },
        { invoice_id: { id: "in_1" }, legacy_account_id: "other" },
        { id: 1.5, legacy_account_id: "ok" },
      ]);
      const warned = await quietly(() =>
        runLegacyDumpImport(["--dir", dir, "--only", "purchases"]),
      );
      expect(warned).toMatch(
        /purchases row 2 .*id 17 is also an earlier row's/,
      );
      expect(warned).not.toMatch(/purchases row 3 /);
      expect(warned).toMatch(/purchases row 4 .*malformed subscription_id/);
      expect(warned).toMatch(/purchases row 5 .*malformed invoice_id/);
      expect(warned).toMatch(/purchases row 6 .*malformed id/);
      expect(warned).toMatch(
        /2 row\(s\) repeating an earlier id .*\(1 with different content\)/,
      );
      const { rows } = await getPool().query(
        `SELECT legacy_id, payload->>'legacy_account_id' AS owner
           FROM legacy_migration_raw_records ORDER BY 1`,
      );
      expect(rows).toEqual([{ legacy_id: "17", owner: "ok" }]);
    });

    it("reports what was written, holding back records naming an erased and a live account", async () => {
      await legacyAccount("a1");
      await legacyAccount("b2");
      expect((await erase("a1", { commit: true })).status).toBe("erased");
      await writeNdjson("purchases", [
        { id: "q-erased", legacy_account_id: "a1" },
        { id: "q-both", legacy_account_id: "b2", stripe_customer_id: "cus_a1" },
        { id: "q-live", legacy_account_id: "b2" },
        // the erased address alone is not recognized (no form of it is kept)
        { id: "q-address", customer_email: "a1@example.com" },
      ]);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await runLegacyDumpImport(["--dir", dir, "--only", "purchases"]);
        const logged = log.mock.calls.map((c) => `${c[0]}`).join("\n");
        const warned = warn.mock.calls.map((c) => `${c[0]}`).join("\n");
        expect(logged).toMatch(
          /purchases: processed 4 raw record\(s\): wrote 2, held back 2/,
        );
        expect(warned).toMatch(
          /held back 1 records that need review .*: purchases:q-both$/m,
        );
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
      expect(await rawIds()).toEqual([
        "purchases:q-address",
        "purchases:q-live",
      ]);
    });

    it("refuses erasing a dump-imported record whose id carries an address", async () => {
      await legacyAccount("a1");
      await writeNdjson("purchases", [
        { id: "x@example.com", legacy_account_id: "a1", cost: 1 },
      ]);
      await quietly(() =>
        runLegacyDumpImport(["--dir", dir, "--only", "purchases"]),
      );
      expect(await rawIds()).toEqual(["purchases:x@example.com"]);
      for (const commit of [false, true]) {
        const result = await erase("a1", { commit });
        expect(result.status).toBe("refused");
        expect(result.refusals.join(" ")).toMatch(/look like an email address/);
      }
      expect(await rawIds()).toEqual(["purchases:x@example.com"]);
    });

    it("imports a later record with an erased address and an unknown customer id, in both CSV paths (known gap)", async () => {
      await legacyAccount("a1");
      expect((await erase("a1", { commit: true })).status).toBe("erased");
      const file = await writeStripeCsv([
        ["c-late", "cus_unknownlate", "a1@example.com"],
      ]);
      for (const run of [
        () => runStripeSubscriptionsCsvImport(["--file", file, "--apply"]),
        () =>
          runLegacyDumpImport(["--dir", dir, "--only", "stripe_subscriptions"]),
      ]) {
        await getPool().query(`DELETE FROM legacy_migration_raw_records`);
        const warned = await quietly(run);
        // imported, and nothing reports it (no form of the address is kept)
        expect(await rawIds()).toEqual(["stripe_subscriptions:c-late"]);
        expect(warned).not.toMatch(/c-late/);
      }
    });

    it("attribution refuses conflicting customer ids and unsupported addresses, through both CSV paths", async () => {
      const x = uuid();
      await getPool().query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, email_address, stripe_customer_id, metadata, created, updated)
         VALUES ('b2', 'b2@gmail.com', 'cus_b2', '{}'::jsonb, NOW(), NOW()),
                ('c3', 'c3@example.com', 'cus_c3', '{}'::jsonb, NOW(), NOW()),
                ('d4', 'd4@gmail.com', NULL, '{}'::jsonb, NOW(), NOW())`,
      );
      await getPool().query(
        `INSERT INTO legacy_migration_account_links
           (legacy_account_id, account_id, claim_method, metadata, created, updated)
         VALUES ('b2', $1, 'admin', '{}'::jsonb, NOW(), NOW()),
                ('d4', $1, 'admin', '{}'::jsonb, NOW(), NOW())`,
        [x],
      );
      const rows: [string, string, string, string][] = [
        // attributed
        ["s-own", "cus_b2", "b2@gmail.com", ""],
        // a Gmail-canonical match (dots, +tag, googlemail.com) still counts
        ["s-d4-gmail-canonical", "cus_unknown5", "D.4+tag@googlemail.com", ""],
        ["s-d4-meta", "cus_d4meta", "d4@gmail.com", "d4"],
        // refused
        ["s-unknown", "cus_unknownlate", "b.2@gmail.com", ""],
        ["s-other", "cus_c3", "b2@gmail.com", ""],
        ["s-metadata", "cus_b2", "b2@gmail.com", "c3"],
        ["s-unsupported", "cus_unknown4", "d4@gmail.com@example.com", ""],
        ["s-d4-other", "cus_c3", "d4@gmail.com", ""],
      ];
      const file = join(dir, "stripe_subscriptions.csv");
      await writeFile(
        file,
        [
          "id,Customer ID,Customer Email,Plan,Status,Interval,Amount,account_id (metadata)",
          ...rows.map(
            ([id, cus, email, metadata]) =>
              `${id},${cus},${email},standard-monthly,active,month,7,${metadata}`,
          ),
        ].join("\n") + "\n",
      );
      for (const run of [
        () => runStripeSubscriptionsCsvImport(["--file", file, "--apply"]),
        () =>
          runLegacyDumpImport(["--dir", dir, "--only", "stripe_subscriptions"]),
      ]) {
        await getPool().query(`DELETE FROM legacy_migration_raw_records`);
        await quietly(run);
        expect(await rawIds()).toHaveLength(rows.length);
        const financial = await financialRowsForAccount(x);
        const counts = Object.fromEntries(
          financial.map((row) => [
            row.legacy_account_id,
            row.active_subscription_count,
          ]),
        );
        // d4: the Gmail-canonical match and the metadata-named record
        expect(counts).toEqual({ b2: 1, d4: 2 });
        // customer-id adoption requires account metadata
        const customers = Object.fromEntries(
          financial.map((row) => [
            row.legacy_account_id,
            row.stripe_customer_id,
          ]),
        );
        expect(customers).toEqual({ b2: "cus_b2", d4: "cus_d4meta" });
      }
    });
  });
});

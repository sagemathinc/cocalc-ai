/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { syncSchema } from "@cocalc/database/postgres/schema/sync";
import { SCHEMA } from "@cocalc/util/db-schema";
import {
  CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
  CODEX_SUBSCRIPTION_KIND,
  createExternalCredential,
  ensureDefaultExternalCredential,
  eraseRevokedExternalCredentialPayloads,
  getExternalCredential,
  getExternalCredentialById,
  hasExternalCredential,
  listExternalCredentials,
  parseStrictIsoUtc,
  revokeExternalCredential,
  touchExternalCredential,
  updateExternalCredentialById,
  updateExternalCredentialPayloadLocked,
  upsertExternalCredential,
} from "./store";
import { createHash } from "node:crypto";
import { EXTERNAL_CREDENTIAL_CONFLICT } from "@cocalc/util/external-credential-conflict";

jest.mock("@cocalc/database/settings/secret-settings", () => ({
  encryptSecretStorageValue: async (_name: string, value: string) => value,
  decryptSecretStorageValue: async (_name: string, value: string) => ({
    value,
  }),
}));

const describeDb =
  process.env.COCALC_TEST_USE_PGLITE === "1" ? describe : describe.skip;

describeDb("account Codex subscription default identity", () => {
  const accountId = randomUUID();
  const selector = {
    provider: "openai",
    kind: CODEX_SUBSCRIPTION_KIND,
    scope: "account" as const,
    owner_account_id: accountId,
  };
  const create = (
    payload: string,
    establishDefault = false,
    opts: Partial<Parameters<typeof createExternalCredential>[0]> = {},
  ) =>
    createExternalCredential({
      ...opts,
      selector,
      payload,
      defaultMetadataKey: establishDefault
        ? CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY
        : undefined,
    });

  beforeAll(async () => {
    await syncSchema({ external_credentials: SCHEMA.external_credentials });
  });

  beforeEach(async () => {
    await getPool().query("DELETE FROM external_credentials");
  });

  test("adding B migrates legacy A and keeps A as the designated default", async () => {
    const a = await create("A");
    const b = await create("B", true);
    expect(
      (
        await ensureDefaultExternalCredential({
          selector,
          metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
        })
      )?.id,
    ).toBe(a.id);
    expect((await getExternalCredential({ selector }))?.payload).toBe("A");
    expect(b.id).not.toBe(a.id);
  });

  test("legacy migration preserves the newest active effective credential", async () => {
    const a = await create("A");
    const b = await create("B");
    await getPool().query(
      `UPDATE external_credentials
       SET updated = CASE WHEN id=$1 THEN NOW() - INTERVAL '1 hour' ELSE NOW() END
       WHERE id IN ($1, $2)`,
      [a.id, b.id],
    );

    const designated = await ensureDefaultExternalCredential({
      selector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    expect(designated?.id).toBe(b.id);
  });

  const remove = (id: string) =>
    revokeExternalCredential({ id, owner_account_id: accountId });
  const designations = async () =>
    (
      await getPool().query(
        `SELECT id FROM external_credentials
         WHERE owner_account_id=$1 AND metadata->>$2 = 'true'`,
        [accountId, CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY],
      )
    ).rows.map(({ id }) => id);

  test("a new sign-in becomes the default if the default was removed", async () => {
    const a = await create("A", true);
    await create("B", true);
    await remove(a.id);
    const c = await create("C", true);
    expect(await designations()).toEqual([c.id]);
    expect((await getExternalCredential({ selector }))?.payload).toBe("C");
    // And from then on it is a default like any other.
    await create("D", true);
    expect(await designations()).toEqual([c.id]);
  });

  test("signing in again to a connected account makes that the default if the default was removed", async () => {
    const again = {
      metadata: { provider_account_id: "b" },
      deduplicateMetadata: { key: "provider_account_id", value: "b" },
    };
    const a = await create("A", true);
    const b = await create("B", true, again);
    expect(await create("B2", true, again)).toEqual({
      id: b.id,
      created: false,
    });
    expect(await designations()).toEqual([a.id]);
    await remove(a.id);
    expect(await create("B3", true, again)).toEqual({
      id: b.id,
      created: false,
    });
    expect(await designations()).toEqual([b.id]);
    expect((await getExternalCredential({ selector }))?.payload).toBe("B3");
  });

  test("a sign-in that is refused leaves the designation as it was", async () => {
    const a = await create("A", true);
    await create("B", true);
    await remove(a.id);
    await expect(create("C", true, { maxActive: 1 })).rejects.toThrow(
      "at most 1 active",
    );
    expect(await designations()).toEqual([a.id]);
  });

  test("a removed default is not replaced by one that was connected before", async () => {
    const a = await create("A", true);
    const b = await create("B", true);
    await remove(a.id);
    const update = jest.fn(async () => ({ payload: "changed" }));

    const designated = await ensureDefaultExternalCredential({
      selector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    expect(designated).toMatchObject({ id: a.id });
    expect(designated?.revoked).not.toBeNull();
    expect(await getExternalCredential({ selector })).toBeUndefined();
    expect(await hasExternalCredential({ selector })).toBe(false);
    expect(await touchExternalCredential({ selector })).toBe(false);
    expect(
      await updateExternalCredentialPayloadLocked({ selector, update }),
    ).toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    expect(
      (
        await listExternalCredentials({
          owner_account_id: accountId,
          provider: "openai",
          kind: CODEX_SUBSCRIPTION_KIND,
        })
      ).find(({ id }) => id === b.id)?.revoked,
    ).toBeNull();
  });

  test("adding and removing at the same time leave one designation", async () => {
    const a = await create("A");
    const [b] = await Promise.all([create("B", true), remove(a.id)]);
    // B only if A was removed first.
    const designated = await designations();
    expect(designated).toHaveLength(1);
    expect([a.id, b.id]).toContain(designated[0]);
    expect(
      (
        await ensureDefaultExternalCredential({
          selector,
          metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
        })
      )?.id,
    ).toBe(designated[0]);
  });
});

describeDb("conditional external credential update", () => {
  const selector = {
    provider: "anthropic",
    kind: "claude-subscription",
    scope: "account" as const,
    owner_account_id: randomUUID(),
  };
  const sha256 = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  beforeAll(async () => {
    await syncSchema({ external_credentials: SCHEMA.external_credentials });
  });

  test("updates only while the stored payload is the expected one", async () => {
    const { id } = await createExternalCredential({
      selector,
      payload: "bundle-1",
    });
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "bundle-2",
        metadata: {},
        expectedPayloadSha256: sha256("bundle-1"),
      }),
    ).resolves.toBe(true);
    // A writer that read bundle-1 must not overwrite bundle-2.
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "stale",
        metadata: {},
        expectedPayloadSha256: sha256("bundle-1"),
      }),
    ).rejects.toThrow(EXTERNAL_CREDENTIAL_CONFLICT);
    expect((await getExternalCredential({ selector }))?.payload).toBe(
      "bundle-2",
    );
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "x",
        metadata: {},
        expectedPayloadSha256: "not-a-hash",
      }),
    ).rejects.toThrow("invalid expected payload hash");
    // Without an expectation the update is unconditional, as before.
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "bundle-3",
        metadata: {},
      }),
    ).resolves.toBe(true);
  });
});

describeDb("revoking deletes CoCalc's copy of the credential", () => {
  const accountId = randomUUID();
  const selector = {
    provider: "anthropic",
    kind: "api-key",
    scope: "account" as const,
    owner_account_id: accountId,
  };
  const stored = async (id: string) =>
    (
      await getPool().query(
        "SELECT encrypted_payload, revoked FROM external_credentials WHERE id=$1",
        [id],
      )
    ).rows[0];

  beforeAll(async () => {
    await syncSchema({ external_credentials: SCHEMA.external_credentials });
  });

  test("revoke nulls the encrypted payload in the same update", async () => {
    const { id } = await createExternalCredential({
      selector,
      payload: "sk-ant-REMOVE-ME",
    });
    expect((await stored(id)).encrypted_payload).toBe("sk-ant-REMOVE-ME");
    expect(
      await revokeExternalCredential({ id, owner_account_id: accountId }),
    ).toBe(true);
    const row = await stored(id);
    expect(row.revoked).not.toBeNull();
    expect(row.encrypted_payload).toBeNull();
    expect(await getExternalCredential({ selector })).toBeUndefined();
  });

  // A reconnect ("Sign in again") targets a credential id; the hub looks it up
  // with getExternalCredentialById, so a revoked one is "credential is
  // unavailable", and an update without revive leaves it revoked.
  test("a revoked credential is not found by id and is not updated without revive", async () => {
    const { id } = await createExternalCredential({ selector, payload: "old" });
    await revokeExternalCredential({ id, owner_account_id: accountId });
    expect(
      await getExternalCredentialById({ id, selector, touchLastUsed: false }),
    ).toBeUndefined();
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "new",
        metadata: {},
      }),
    ).resolves.toBe(false);
    const row = await stored(id);
    expect(row.revoked).not.toBeNull();
    expect(row.encrypted_payload).toBeNull();
  });

  test("a revoked row can still be revived with a new payload", async () => {
    const { id } = await createExternalCredential({ selector, payload: "old" });
    await revokeExternalCredential({ id, owner_account_id: accountId });
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "new",
        metadata: {},
        revive: true,
      }),
    ).resolves.toBe(true);
    expect((await stored(id)).encrypted_payload).toBe("new");
  });

  test("a conditional revive can't match the erased payload", async () => {
    const { id } = await createExternalCredential({ selector, payload: "old" });
    await revokeExternalCredential({ id, owner_account_id: accountId });
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "new",
        metadata: {},
        revive: true,
        expectedPayloadSha256: createHash("sha256")
          .update("old", "utf8")
          .digest("hex"),
      }),
    ).rejects.toThrow(EXTERNAL_CREDENTIAL_CONFLICT);
  });

  test("an erased payload doesn't match the hash of an empty string", async () => {
    const { id } = await createExternalCredential({ selector, payload: "old" });
    await revokeExternalCredential({ id, owner_account_id: accountId });
    await expect(
      updateExternalCredentialById({
        id,
        selector,
        payload: "new",
        metadata: {},
        revive: true,
        expectedPayloadSha256: createHash("sha256")
          .update("", "utf8")
          .digest("hex"),
      }),
    ).rejects.toThrow(EXTERNAL_CREDENTIAL_CONFLICT);
    expect((await stored(id)).encrypted_payload).toBeNull();
  });

  test("the migration erases payloads of rows revoked before this rule", async () => {
    const legacy = randomUUID();
    const legacy2 = randomUUID();
    const active = randomUUID();
    for (const [id, revoked] of [
      [legacy, true],
      [legacy2, true],
      [active, false],
    ] as const) {
      await getPool().query(
        `INSERT INTO external_credentials
           (id, provider, kind, scope, owner_account_id, encrypted_payload,
            metadata, created, updated, revoked)
         VALUES ($1, 'openai', 'api-key', 'account', $2, $3, '{}'::jsonb,
                 NOW(), NOW(), CASE WHEN $4 THEN NOW() ELSE NULL END)`,
        [id, randomUUID(), `payload-${id}`, revoked],
      );
    }
    expect(await eraseRevokedExternalCredentialPayloads({ batchSize: 1 })).toBe(
      2,
    );
    expect((await stored(legacy)).encrypted_payload).toBeNull();
    expect((await stored(legacy2)).encrypted_payload).toBeNull();
    expect((await stored(active)).encrypted_payload).toBe(`payload-${active}`);
    // idempotent
    expect(await eraseRevokedExternalCredentialPayloads()).toBe(0);
  });

  test("the cleanup waits for a row another transaction holds instead of skipping it", async () => {
    const id = randomUUID();
    await getPool().query(
      `INSERT INTO external_credentials
         (id, provider, kind, scope, owner_account_id, encrypted_payload,
          metadata, created, updated, revoked)
       VALUES ($1, 'openai', 'api-key', 'account', $2, 'legacy', '{}'::jsonb,
               NOW(), NOW(), NOW())`,
      [id, randomUUID()],
    );
    const holder = await getPool().connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM external_credentials WHERE id=$1 FOR UPDATE",
        [id],
      );
      const run = eraseRevokedExternalCredentialPayloads();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await holder.query("COMMIT");
      expect(await run).toBeGreaterThanOrEqual(1);
    } finally {
      holder.release();
    }
    expect((await stored(id)).encrypted_payload).toBeNull();
  });
});

describeDb("create limit", () => {
  const accountId = randomUUID();
  const selector = {
    provider: "anthropic",
    kind: "claude-subscription-home-v1",
    scope: "account" as const,
    owner_account_id: accountId,
  };
  const create = (metadata: Record<string, any> = {}) =>
    createExternalCredential({
      selector,
      payload: randomUUID(),
      metadata,
      maxActive: 2,
    });

  beforeAll(async () => {
    await syncSchema({ external_credentials: SCHEMA.external_credentials });
  });

  beforeEach(async () => {
    await getPool().query("DELETE FROM external_credentials");
  });

  test("refuses past the limit", async () => {
    await create();
    await create({
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await expect(create()).rejects.toThrow(
      "at most 2 active credentials are allowed",
    );
  });

  test("an expired Claude token stays listed but frees its slot", async () => {
    const expired = await create({
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    await create();
    await expect(create()).resolves.toMatchObject({ created: true });
    expect(
      (
        await listExternalCredentials({
          owner_account_id: accountId,
          provider: selector.provider,
          kind: selector.kind,
          scope: selector.scope,
        })
      ).map(({ id }) => id),
    ).toContain(expired.id);
  });

  test("an unparseable expiry still counts", async () => {
    // Shaped like a timestamp but impossible: must not abort the transaction.
    await create({ expires_at: "2026-99-99T00:00:00Z" });
    await expect(create({ expires_at: "soon" })).resolves.toMatchObject({
      created: true,
    });
    await expect(create()).rejects.toThrow("at most 2");
  });

  test("an impossible past date still counts (no calendar normalization)", async () => {
    // Review on #1113: Date.parse turns 2020-02-31 into 2020-03-02, a past
    // instant, which would have freed the slot.
    await create({ expires_at: "2020-02-31T00:00:00Z" });
    await create({ expires_at: "2021-02-29T00:00:00Z" });
    await expect(create()).rejects.toThrow("at most 2");
  });

  test("a non-string expiry still counts", async () => {
    await create({ expires_at: 12345 });
    await create();
    await expect(create()).rejects.toThrow("at most 2");
  });
});

test("strict ISO UTC parsing rejects calendar-normalized values", () => {
  expect(parseStrictIsoUtc("2026-10-16T17:30:00.000Z")).toBe(
    Date.UTC(2026, 9, 16, 17, 30),
  );
  expect(parseStrictIsoUtc("2024-02-29T00:00:00Z")).toBe(Date.UTC(2024, 1, 29));
  for (const value of [
    "2026-02-31T00:00:00Z",
    "2025-02-29T00:00:00Z",
    "2026-10-16T24:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-99-99T00:00:00Z",
    "2026-10-16T17:30:00+02:00",
    "soon",
    12345,
    undefined,
  ])
    expect(parseStrictIsoUtc(value)).toBeUndefined();
});

describeDb("upsert keeps one active credential per selector", () => {
  const selectorFor = (accountId: string) => ({
    provider: "openai",
    kind: "api-key",
    scope: "account" as const,
    owner_account_id: accountId,
  });
  const rows = async (accountId: string) =>
    (
      await getPool().query(
        `SELECT id, encrypted_payload, revoked FROM external_credentials
         WHERE owner_account_id=$1 AND provider='openai' AND kind='api-key'
         ORDER BY created`,
        [accountId],
      )
    ).rows;

  beforeAll(async () => {
    await syncSchema({ external_credentials: SCHEMA.external_credentials });
  });

  test("saves at the same time leave exactly one active credential", async () => {
    const accountId = randomUUID();
    const selector = selectorFor(accountId);
    await Promise.all(
      ["a", "b", "c", "d"].map((payload) =>
        upsertExternalCredential({ selector, payload }),
      ),
    );
    const active = (await rows(accountId)).filter((row) => !row.revoked);
    expect(active).toHaveLength(1);
    expect(["a", "b", "c", "d"]).toContain(active[0].encrypted_payload);
  });

  test("a later save updates the active credential in place", async () => {
    const accountId = randomUUID();
    const selector = selectorFor(accountId);
    const first = await upsertExternalCredential({ selector, payload: "one" });
    const second = await upsertExternalCredential({ selector, payload: "two" });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    expect((await getExternalCredential({ selector }))?.payload).toBe("two");
  });

  test("a save retires extra active rows and deletes their payloads", async () => {
    const accountId = randomUUID();
    const selector = selectorFor(accountId);
    // Two active rows, as an earlier race could have left them.
    for (const payload of ["old-1", "old-2"]) {
      await getPool().query(
        `INSERT INTO external_credentials
           (id, provider, kind, scope, owner_account_id, encrypted_payload,
            metadata, created, updated)
         VALUES ($1, 'openai', 'api-key', 'account', $2, $3, '{}', NOW(), NOW())`,
        [randomUUID(), accountId, payload],
      );
    }
    await upsertExternalCredential({ selector, payload: "new" });
    const all = await rows(accountId);
    const active = all.filter((row) => !row.revoked);
    expect(active).toHaveLength(1);
    expect(active[0].encrypted_payload).toBe("new");
    for (const row of all.filter((row) => row.revoked)) {
      expect(row.encrypted_payload).toBeNull();
    }
  });

  test("a removal after a racing save leaves no stored copy", async () => {
    const accountId = randomUUID();
    const selector = selectorFor(accountId);
    const { id } = await upsertExternalCredential({ selector, payload: "one" });
    await Promise.all([
      upsertExternalCredential({ selector, payload: "two" }),
      revokeExternalCredential({ id, owner_account_id: accountId }),
    ]);
    // Whichever ran first, the save updated the one row in place, so the
    // removal reached it: nothing active, and no payload left.
    for (const row of await rows(accountId)) {
      if (row.id === id) {
        expect(row.revoked).not.toBeNull();
        expect(row.encrypted_payload).toBeNull();
      }
    }
    const active = (await rows(accountId)).filter((row) => !row.revoked);
    expect(active.length).toBeLessThanOrEqual(1);
    if (active.length === 1) {
      // The save ran after the removal: that is a new, deliberate save.
      expect(active[0].id).not.toBe(id);
      expect(active[0].encrypted_payload).toBe("two");
    }
  });
});

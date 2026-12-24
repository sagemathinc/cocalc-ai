/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** @jest-environment node */

import getPool from "@cocalc/database/pool";
import unlinkStrategy from "@cocalc/server/auth/sso/unlink-strategy";
import { after, before } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);

const google = { "google-1": { id: "1" } };
const github = { "github-2": { id: "2" } };

async function createAccount(
  passports: object | null,
  password_hash: string | null = null,
): Promise<string> {
  const account_id = uuid();
  await getPool().query(
    `INSERT INTO accounts (account_id, email_address, passports, password_hash, created)
     VALUES ($1, $2, $3, $4, NOW())`,
    [account_id, `${account_id}@example.com`, passports, password_hash],
  );
  return account_id;
}

async function getPassports(account_id: string) {
  const { rows } = await getPool().query(
    "SELECT passports FROM accounts WHERE account_id=$1",
    [account_id],
  );
  return rows[0].passports;
}

describe("unlinkStrategy", () => {
  it("keeps the only sign-in method of an account without a password", async () => {
    const account_id = await createAccount(google);
    await expect(
      unlinkStrategy({ account_id, name: "google-1" }),
    ).rejects.toThrow("Set a password before unlinking");
    expect(await getPassports(account_id)).toEqual(google);
  });

  it("unlinks one of two providers, but not the last one", async () => {
    const account_id = await createAccount({ ...google, ...github });
    await unlinkStrategy({ account_id, name: "google-1" });
    expect(await getPassports(account_id)).toEqual(github);
    await expect(
      unlinkStrategy({ account_id, name: "github-2" }),
    ).rejects.toThrow("Set a password before unlinking");
    expect(await getPassports(account_id)).toEqual(github);
  });

  it("unlinks the only provider of an account with a password", async () => {
    const account_id = await createAccount(google, "a-password-hash");
    await unlinkStrategy({ account_id, name: "google-1" });
    expect(await getPassports(account_id)).toEqual({});
  });
});

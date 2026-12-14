/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const mockWarn = jest.fn();
jest.mock("@cocalc/backend/logger", () => {
  const actual = jest.requireActual("@cocalc/backend/logger");
  return {
    ...actual,
    __esModule: true,
    default: (name: string) =>
      name === "server:membership:reserved-seat-notice"
        ? { debug: jest.fn(), warn: mockWarn, info: jest.fn() }
        : actual.default(name),
  };
});
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountByEmail: jest.fn(),
}));
jest.mock("@cocalc/server/accounts/verified-email-address", () => ({
  getVerifiedEmailAddressForAccount: jest.fn(),
}));

import { getVerifiedEmailAddressForAccount } from "@cocalc/server/accounts/verified-email-address";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getClusterAccountByEmail } from "@cocalc/server/inter-bay/accounts";
import { after, before, getPool } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import { notifyReservedSeatBestEffort } from "./reserved-seat-notice";

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);
afterAll(after);

async function noticesFor(account_id: string): Promise<number> {
  const { rows } = await getPool().query(
    "SELECT count(*)::INT AS n FROM notification_targets WHERE target_account_id=$1 AND dedupe_key LIKE 'reserved-seat:%'",
    [account_id],
  );
  return rows[0].n;
}

// an email-only assignment row, as assignMembershipPackageSeat writes it
async function reservation(package_id: string): Promise<string> {
  const id = uuid();
  await getPool().query(
    `INSERT INTO membership_package_assignments
       (id, package_id, email_address, assigned_at, metadata, created, updated)
     VALUES ($1, $2, 'ta@example.edu', NOW(), '{}'::jsonb, NOW(), NOW())`,
    [id, package_id],
  );
  return id;
}

describe("notifyReservedSeatBestEffort", () => {
  const seat = (package_id: string, assignment_id: string) => ({
    package_id,
    assignment_id,
    email_address: "TA@Example.edu",
    membership_class: "instructor",
    assigned_by_account_id: null,
  });

  function localAccount(account_id: string, verified?: string) {
    jest.mocked(getClusterAccountByEmail).mockResolvedValue({
      account_id,
      home_bay_id: getConfiguredBayId(),
    } as any);
    jest.mocked(getVerifiedEmailAddressForAccount).mockResolvedValue(verified);
  }

  beforeEach(() => {
    jest.mocked(getClusterAccountByEmail).mockReset();
    jest.mocked(getVerifiedEmailAddressForAccount).mockReset();
    mockWarn.mockReset();
  });

  it("tells the local account whose verified email is exactly the address, once per package and address", async () => {
    const account_id = uuid();
    const package_id = uuid();
    localAccount(account_id, "ta@example.edu");
    const first = await reservation(package_id);
    expect(await notifyReservedSeatBestEffort(seat(package_id, first))).toBe(
      true,
    );
    // revoked and reassigned (a new assignment row), or repeated and
    // concurrent calls: still one notice
    await getPool().query(
      "UPDATE membership_package_assignments SET revoked_at=NOW() WHERE id=$1",
      [first],
    );
    const second = await reservation(package_id);
    const again = await Promise.all([
      notifyReservedSeatBestEffort(seat(package_id, second)),
      notifyReservedSeatBestEffort(seat(package_id, second)),
      notifyReservedSeatBestEffort(seat(package_id, second)),
    ]);
    expect(again).toEqual([false, false, false]);
    expect(await noticesFor(account_id)).toBe(1);
    // another package for the same address is its own notice
    const other = uuid();
    expect(
      await notifyReservedSeatBestEffort(seat(other, await reservation(other))),
    ).toBe(true);
    expect(await noticesFor(account_id)).toBe(2);
  });

  it("runs many notices for a pasted list, a few at a time", async () => {
    const account_id = uuid();
    localAccount(account_id, "ta@example.edu");
    const packages = Array.from({ length: 12 }, () => uuid());
    const results = await Promise.all(
      packages.map(async (package_id) =>
        notifyReservedSeatBestEffort(
          seat(package_id, await reservation(package_id)),
        ),
      ),
    );
    expect(results.every(Boolean)).toBe(true);
    expect(await noticesFor(account_id)).toBe(12);
  });

  it("tells nobody when the account's verified email is a different address", async () => {
    const account_id = uuid();
    localAccount(account_id, "someone-else@example.edu");
    expect(await notifyReservedSeatBestEffort(seat(uuid(), uuid()))).toBe(
      false,
    );
    localAccount(account_id, undefined);
    expect(await notifyReservedSeatBestEffort(seat(uuid(), uuid()))).toBe(
      false,
    );
    expect(await noticesFor(account_id)).toBe(0);
  });

  it("tells nobody without an account, or for an account on another bay", async () => {
    jest.mocked(getClusterAccountByEmail).mockResolvedValue(null);
    expect(await notifyReservedSeatBestEffort(seat(uuid(), uuid()))).toBe(
      false,
    );
    const account_id = uuid();
    jest.mocked(getClusterAccountByEmail).mockResolvedValue({
      account_id,
      home_bay_id: "some-other-bay",
    } as any);
    expect(await notifyReservedSeatBestEffort(seat(uuid(), uuid()))).toBe(
      false,
    );
    expect(getVerifiedEmailAddressForAccount).not.toHaveBeenCalled();
    expect(await noticesFor(account_id)).toBe(0);
  });

  it("never throws, and logs no upstream error text", async () => {
    jest.mocked(getClusterAccountByEmail).mockRejectedValue(
      Object.assign(new Error("lookup of ta@example.edu failed"), {
        code: "ECONNRESET",
      }),
    );
    expect(await notifyReservedSeatBestEffort(seat(uuid(), uuid()))).toBe(
      false,
    );
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain("ta@example.edu");
    expect(mockWarn.mock.calls[0][1]).toMatchObject({ error: "ECONNRESET" });
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The directory-cleanup queue against the real schema (CI: PGlite).
import { randomUUID } from "node:crypto";
import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { flushApiKeyDirectoryCleanups } from "./monitoring-key-end";

const deleteDirectoryMock = jest.fn();
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  deleteClusterAccountApiKeyDirectoryEntry: (...args: any[]) =>
    deleteDirectoryMock(...args),
}));

beforeAll(async () => {
  await initEphemeralDatabase({});
}, 60000);

it("a queued removal starts with created set and 0 attempts, and a failed attempt counts", async () => {
  const key_id = `key-${randomUUID()}`;
  const account_id = randomUUID();
  // (as recordHostMonitoringKeyEnds inserts it)
  await getPool().query(
    `INSERT INTO api_key_directory_cleanups
       (key_id, account_id, home_bay_id, created, attempts)
     VALUES ($1, $2, $3, NOW(), 0) ON CONFLICT (key_id) DO NOTHING`,
    [key_id, account_id, "bay-0"],
  );
  // (and the table's own defaults, for any other writer)
  const other = `key-${randomUUID()}`;
  await getPool().query(
    "INSERT INTO api_key_directory_cleanups (key_id, account_id, home_bay_id) VALUES ($1, $2, $3)",
    [other, account_id, "bay-0"],
  );
  const read = async (id: string) =>
    (
      await getPool().query(
        "SELECT created, attempts, last_error FROM api_key_directory_cleanups WHERE key_id=$1",
        [id],
      )
    ).rows[0];
  for (const id of [key_id, other]) {
    const row = await read(id);
    expect(row.created).toBeInstanceOf(Date);
    expect(row.attempts).toBe(0);
  }
  deleteDirectoryMock.mockRejectedValueOnce(new Error("seed unreachable"));
  expect(await flushApiKeyDirectoryCleanups([key_id])).toEqual({
    done: 0,
    failed: 1,
  });
  expect(await read(key_id)).toMatchObject({
    attempts: 1,
    last_error: expect.stringContaining("seed unreachable"),
  });
  deleteDirectoryMock.mockResolvedValueOnce(undefined);
  expect(await flushApiKeyDirectoryCleanups([key_id])).toEqual({
    done: 1,
    failed: 0,
  });
  expect(await read(key_id)).toBeUndefined();
});

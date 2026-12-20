/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

let poolQueryMock: jest.Mock;
let deleteDirectoryMock: jest.Mock;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: (...args: any[]) => poolQueryMock(...args),
  })),
}));
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  deleteClusterAccountApiKeyDirectoryEntry: (...args: any[]) =>
    deleteDirectoryMock(...args),
}));
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  return {
    __esModule: true,
    default: jest.fn(logger),
    getLogger: jest.fn(logger),
  };
});
jest.mock("@cocalc/database/postgres/account/pii", () => ({
  pii_expire: async () => null,
}));

import {
  flushApiKeyDirectoryCleanups,
  recordHostMonitoringKeyEnds,
} from "./monitoring-key-end";

const OWNER = "11111111-1111-4111-8111-111111111111";
const MONITORING = {
  id: 7,
  key_id: "key-mon",
  capabilities: [],
  scope: { version: 1, account: ["hosts:read-admin-view"], projects: [] },
};
const ORDINARY = {
  id: 8,
  key_id: "key-ord",
  capabilities: [],
  scope: { version: 1, account: ["account:read"], projects: [] },
};

function txClient(failOn?: RegExp) {
  const calls: Array<[string, any[]]> = [];
  return {
    calls,
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push([sql.trim(), params]);
      if (failOn?.test(sql)) throw new Error("write failed");
      return { rows: [] };
    }),
  };
}

beforeEach(() => {
  poolQueryMock = jest.fn(async () => ({ rows: [] }));
  deleteDirectoryMock = jest.fn(async () => undefined);
});

describe("the end of a host monitoring key", () => {
  it("writes both audit events and queues the directory removal, on the caller's client, for monitoring keys only", async () => {
    const db = txClient();
    const queued = await recordHostMonitoringKeyEnds(
      db,
      [MONITORING, ORDINARY],
      {
        account_id: OWNER,
        home_bay_id: "bay-0",
        actor_account_id: null,
        reason: "account_deleted",
      },
    );
    expect(queued).toEqual(["key-mon"]);
    const logged = db.calls
      .filter(([sql]) => sql.startsWith("INSERT INTO central_log"))
      .map(([, params]) => [params[1], params[2]]);
    expect(logged).toEqual([
      [
        "api_key_monitoring_revoked",
        {
          // (a system deletion is not attributed to the owner)
          actor_account_id: null,
          owner_account_id: OWNER,
          api_key_id: 7,
          key_id: "key-mon",
          reason: "account_deleted",
        },
      ],
      [
        "api_key_deleted",
        {
          source: "account-api-key-management",
          account_id: OWNER,
          api_key_id: 7,
          key_id: "key-mon",
        },
      ],
    ]);
    expect(
      db.calls.filter(([sql]) =>
        sql.startsWith("INSERT INTO api_key_directory_cleanups"),
      ),
    ).toEqual([
      [
        expect.stringContaining("api_key_directory_cleanups"),
        ["key-mon", OWNER, "bay-0"],
      ],
    ]);
  });

  it("fails (so the caller rolls back) when any write fails", async () => {
    for (const failOn of [
      /INSERT INTO central_log/,
      /INSERT INTO api_key_directory_cleanups/,
    ]) {
      await expect(
        recordHostMonitoringKeyEnds(txClient(failOn), [MONITORING], {
          account_id: OWNER,
          home_bay_id: "bay-0",
          actor_account_id: OWNER,
          reason: "owner_deleted",
        }),
      ).rejects.toThrow("write failed");
    }
  });

  it("does nothing for ordinary keys", async () => {
    const db = txClient();
    expect(
      await recordHostMonitoringKeyEnds(db, [ORDINARY], {
        account_id: OWNER,
        home_bay_id: "bay-0",
        actor_account_id: OWNER,
        reason: "owner_deleted",
      }),
    ).toEqual([]);
    expect(db.calls).toEqual([]);
  });

  it("removes a queued directory entry after commit, and keeps it queued (by key id) when that fails", async () => {
    const queue = [
      { key_id: "key-mon", account_id: OWNER, home_bay_id: "bay-0" },
    ];
    poolQueryMock = jest.fn(async (sql: string) => ({
      rows: sql.includes("SELECT key_id") ? queue : [],
    }));
    deleteDirectoryMock = jest.fn(async () => {
      throw new Error("seed unreachable");
    });
    expect(await flushApiKeyDirectoryCleanups()).toEqual({
      done: 0,
      failed: 1,
    });
    expect(
      poolQueryMock.mock.calls.some(([sql]) =>
        `${sql}`.includes("attempts = COALESCE(attempts, 0) + 1"),
      ),
    ).toBe(true);
    expect(
      poolQueryMock.mock.calls.some(([sql]) =>
        `${sql}`.startsWith("DELETE FROM api_key_directory_cleanups"),
      ),
    ).toBe(false);
    // the retry succeeds: the entry goes, then the queue row
    deleteDirectoryMock = jest.fn(async () => undefined);
    expect(await flushApiKeyDirectoryCleanups(["key-mon"])).toEqual({
      done: 1,
      failed: 0,
    });
    expect(deleteDirectoryMock).toHaveBeenCalledWith({
      key_id: "key-mon",
      account_id: OWNER,
      home_bay_id: "bay-0",
    });
    expect(
      poolQueryMock.mock.calls.some(([sql]) =>
        `${sql}`.startsWith("DELETE FROM api_key_directory_cleanups"),
      ),
    ).toBe(true);
  });

  it("never throws after a commit, even when the queue can't be read", async () => {
    poolQueryMock = jest.fn(async () => {
      throw new Error("database unavailable");
    });
    await expect(flushApiKeyDirectoryCleanups(["key-mon"])).resolves.toEqual({
      done: 0,
      failed: 1,
    });
    await expect(flushApiKeyDirectoryCleanups()).resolves.toEqual({
      done: 0,
      failed: 0,
    });
  });
});

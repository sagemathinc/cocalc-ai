/*
 *  This file is part of CoCalc: Copyright © 2025 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { EventEmitter } from "node:events";
import type { Pool } from "pg";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

const defer = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

type PgMock = typeof import("pg") & {
  __reset: () => void;
  __getPoolQueryMock: () => jest.Mock;
  __getPoolConnectMock: () => jest.Mock;
  __getClientQueryMock: () => jest.Mock;
  __getClientInstances: () => Array<
    EventEmitter & { options: Record<string, unknown> }
  >;
  __setPoolImpls: (impls: {
    connect?: jest.Mock;
    query?: jest.Mock;
    end?: jest.Mock;
  }) => void;
  __setClientImpls: (impls: {
    connect?: jest.Mock;
    query?: jest.Mock;
    end?: jest.Mock;
  }) => void;
};

const originalEnv = {
  COCALC_DB: process.env.COCALC_DB,
  COCALC_TEST_USE_PGLITE: process.env.COCALC_TEST_USE_PGLITE,
  COCALC_PGLITE_DATA_DIR: process.env.COCALC_PGLITE_DATA_DIR,
};

beforeAll(() => {
  delete process.env.COCALC_DB;
  delete process.env.COCALC_TEST_USE_PGLITE;
  delete process.env.COCALC_PGLITE_DATA_DIR;
});

afterAll(() => {
  if (originalEnv.COCALC_DB == null) {
    delete process.env.COCALC_DB;
  } else {
    process.env.COCALC_DB = originalEnv.COCALC_DB;
  }
  if (originalEnv.COCALC_TEST_USE_PGLITE == null) {
    delete process.env.COCALC_TEST_USE_PGLITE;
  } else {
    process.env.COCALC_TEST_USE_PGLITE = originalEnv.COCALC_TEST_USE_PGLITE;
  }
  if (originalEnv.COCALC_PGLITE_DATA_DIR == null) {
    delete process.env.COCALC_PGLITE_DATA_DIR;
  } else {
    process.env.COCALC_PGLITE_DATA_DIR = originalEnv.COCALC_PGLITE_DATA_DIR;
  }
});

jest.mock("@cocalc/backend/data", () => ({
  pgdatabase: "cocalc",
  pghost: "db-host:1234",
  pguser: "smc",
  pgssl: false,
}));

const mockLogged: unknown[][] = [];

jest.mock("@cocalc/backend/logger", () => {
  const log = (...args: unknown[]) => {
    mockLogged.push(args);
  };
  const makeLogger = () => ({
    debug: jest.fn(),
    error: log,
    info: jest.fn(),
    warn: log,
  });
  const getLogger = () => makeLogger();
  return {
    __esModule: true,
    default: getLogger,
    getLogger,
  };
});

jest.mock("./password", () => ({
  __esModule: true,
  default: jest.fn(() => "pw"),
}));

jest.mock("@cocalc/database/postgres/schema", () => ({
  __esModule: true,
  schemaNeedsSync: jest.fn().mockResolvedValue(false),
  syncSchema: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("pg", () => {
  const poolInstances: any[] = [];
  const clientInstances: any[] = [];

  let poolQueryImpl = jest.fn().mockResolvedValue({ rows: [] });
  let poolConnectImpl = jest.fn().mockResolvedValue({
    release: jest.fn(),
    query: jest.fn(),
  });
  let poolEndImpl = jest.fn().mockResolvedValue(undefined);

  let clientConnectImpl = jest.fn().mockResolvedValue(undefined);
  let clientQueryImpl = jest.fn().mockResolvedValue({ rows: [] });
  let clientEndImpl = jest.fn().mockResolvedValue(undefined);

  class Pool {
    options: any;
    on = jest.fn();
    query = (...args: any[]) => poolQueryImpl(...args);
    connect = (...args: any[]) => poolConnectImpl(...args);
    end = (...args: any[]) => poolEndImpl(...args);

    constructor(options: any) {
      this.options = options;
      poolInstances.push(this);
    }
  }

  // An "error" event without a listener throws, as with the real client.
  class Client extends jest.requireActual("node:events") {
    options: any;
    connect = (...args: any[]) => clientConnectImpl(...args);
    query = (...args: any[]) => clientQueryImpl(...args);
    end = (...args: any[]) => clientEndImpl(...args);

    constructor(options: any) {
      super();
      this.options = options;
      clientInstances.push(this);
    }
  }

  return {
    Pool,
    Client,
    types: {
      setTypeParser: jest.fn(),
    },
    __reset: () => {
      poolInstances.length = 0;
      clientInstances.length = 0;
      poolQueryImpl = jest.fn().mockResolvedValue({ rows: [] });
      poolConnectImpl = jest.fn().mockResolvedValue({
        release: jest.fn(),
        query: jest.fn(),
      });
      poolEndImpl = jest.fn().mockResolvedValue(undefined);
      clientConnectImpl = jest.fn().mockResolvedValue(undefined);
      clientQueryImpl = jest.fn().mockResolvedValue({ rows: [] });
      clientEndImpl = jest.fn().mockResolvedValue(undefined);
    },
    __getPoolQueryMock: () => poolQueryImpl,
    __getPoolConnectMock: () => poolConnectImpl,
    __getClientQueryMock: () => clientQueryImpl,
    __getClientInstances: () => clientInstances,
    __setPoolImpls: ({
      connect,
      query,
      end,
    }: {
      connect?: jest.Mock;
      query?: jest.Mock;
      end?: jest.Mock;
    }) => {
      if (connect) poolConnectImpl = connect;
      if (query) poolQueryImpl = query;
      if (end) poolEndImpl = end;
    },
    __setClientImpls: ({
      connect,
      query,
      end,
    }: {
      connect?: jest.Mock;
      query?: jest.Mock;
      end?: jest.Mock;
    }) => {
      if (connect) clientConnectImpl = connect;
      if (query) clientQueryImpl = query;
      if (end) clientEndImpl = end;
    },
  };
});

const loadPool = async () => {
  jest.resetModules();
  const pgMock = jest.requireMock("pg") as PgMock;
  pgMock.__reset();
  mockLogged.length = 0;
  const schemaMock = jest.requireMock("@cocalc/database/postgres/schema") as {
    schemaNeedsSync: jest.Mock;
    syncSchema: jest.Mock;
  };
  schemaMock.schemaNeedsSync.mockReset();
  schemaMock.syncSchema.mockReset();
  schemaMock.schemaNeedsSync.mockResolvedValue(false);
  schemaMock.syncSchema.mockResolvedValue(undefined);
  const poolModule = await import("./pool");
  return { pgMock, poolModule, schemaMock };
};

describe("pool getPool ensureExists", () => {
  it("waits for ensureDatabaseExists before running queries", async () => {
    const { pgMock, poolModule } = await loadPool();
    const connectDeferred = defer<void>();
    const clientQuery = jest
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({});
    pgMock.__setClientImpls({
      connect: jest.fn(() => connectDeferred.promise),
      query: clientQuery,
      end: jest.fn().mockResolvedValue(undefined),
    });

    const getPool = poolModule.default as (options?: unknown) => Pool;
    const pool = getPool();
    const poolQueryMock = pgMock.__getPoolQueryMock();

    const queryPromise = pool.query("SELECT 1");
    expect(poolQueryMock).not.toHaveBeenCalled();

    const clientInstances = pgMock.__getClientInstances();
    expect(clientInstances).toHaveLength(1);
    expect(clientInstances[0].options).toMatchObject({
      database: "postgres",
      host: "db-host",
      port: 1234,
      user: "smc",
      ssl: false,
    });

    connectDeferred.resolve();
    await queryPromise;

    expect(clientQuery).toHaveBeenCalledWith(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      ["cocalc"],
    );
    expect(clientQuery).toHaveBeenCalledWith('CREATE DATABASE "cocalc"');
    expect(poolQueryMock).toHaveBeenCalledWith("SELECT 1");
  });

  it("skips ensureDatabaseExists when disabled", async () => {
    const { pgMock, poolModule } = await loadPool();
    const getPool = poolModule.default as (options?: unknown) => Pool;
    const pool = getPool({ ensureExists: false });
    const poolQueryMock = pgMock.__getPoolQueryMock();

    await pool.query("SELECT 1");

    expect(pgMock.__getClientInstances()).toHaveLength(0);
    expect(poolQueryMock).toHaveBeenCalledWith("SELECT 1");
  });

  it("surfaces ensureDatabaseExists failures to callbacks", async () => {
    const { pgMock, poolModule } = await loadPool();
    const failure = new Error("no db");
    pgMock.__setClientImpls({
      connect: jest.fn().mockRejectedValue(failure),
    });

    const getPool = poolModule.default as (options?: unknown) => Pool;
    const pool = getPool();
    const poolQueryMock = pgMock.__getPoolQueryMock();

    await new Promise<void>((resolve) => {
      pool.query("SELECT 1", (err: unknown) => {
        expect(err).toBe(failure);
        resolve();
      });
    });

    expect(poolQueryMock).not.toHaveBeenCalled();
  });

  it("runs schema sync under advisory lock when needed", async () => {
    const { pgMock, poolModule, schemaMock } = await loadPool();
    schemaMock.schemaNeedsSync.mockResolvedValue(true);

    const clientQuery = jest.fn(async (query: string) => {
      if (query.startsWith("SELECT pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      if (query.startsWith("SELECT pg_advisory_unlock")) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (query.includes("FROM pg_database")) {
        return { rows: [] };
      }
      if (query.startsWith("CREATE DATABASE")) {
        return {};
      }
      return { rows: [] };
    });
    pgMock.__setClientImpls({
      query: clientQuery,
    });

    const getPool = poolModule.default as (options?: unknown) => Pool;
    const pool = getPool();

    await pool.query("SELECT 1");

    expect(schemaMock.syncSchema).toHaveBeenCalledTimes(1);
    expect(clientQuery).toHaveBeenCalledWith(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [expect.any(Number)],
    );
    expect(clientQuery).toHaveBeenCalledWith("SELECT pg_advisory_unlock($1)", [
      expect.any(Number),
    ]);
  });
});

describe("getTransactionClient", () => {
  it("ignores cache-time options because cached pools cannot provide transactional clients", async () => {
    const { pgMock, poolModule } = await loadPool();
    const transactionClient = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(transactionClient);
    pgMock.__setPoolImpls({ connect });

    const client = await poolModule.getTransactionClient("long");

    expect(client).toBe(transactionClient);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(transactionClient.query).toHaveBeenCalledWith("BEGIN");
    client.release();
    expect(transactionClient.release).toHaveBeenCalledTimes(1);
  });
});

describe("session-bound clients", () => {
  it("ignores cache options when checking out a client", async () => {
    const { pgMock, poolModule } = await loadPool();
    const sessionClient = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(sessionClient);
    pgMock.__setPoolImpls({ connect });
    poolModule.default({ ensureExists: false });

    const fromString = await poolModule.getPoolClient("medium");
    const fromObject = await poolModule.getPoolClient({
      cacheTime: "long",
      ensureExists: false,
    });

    expect(fromString).toBe(sessionClient);
    expect(fromObject).toBe(sessionClient);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("acquires and releases a session advisory lock on one client", async () => {
    const { pgMock, poolModule } = await loadPool();
    const fn = jest.fn().mockResolvedValue("result");
    const connect = jest.fn().mockResolvedValue(undefined);
    const end = jest.fn().mockResolvedValue(undefined);
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    pgMock.__setClientImpls({ connect, query, end });

    const result = await poolModule.withSessionAdvisoryLock({
      lockKey: "test-lock",
      fn,
    });

    expect(result).toBe("result");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenNthCalledWith(
      1,
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      ["test-lock"],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      "SELECT pg_advisory_unlock(hashtext($1))",
      ["test-lock"],
    );
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("closes the client without running work when the lock is unavailable", async () => {
    const { pgMock, poolModule } = await loadPool();
    const fn = jest.fn();
    const query = jest.fn().mockResolvedValue({ rows: [{ locked: false }] });
    const end = jest.fn().mockResolvedValue(undefined);
    pgMock.__setClientImpls({
      connect: jest.fn().mockResolvedValue(undefined),
      query,
      end,
    });

    const result = await poolModule.withSessionAdvisoryLock({
      lockKey: "busy-lock",
      fn,
    });

    expect(result).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("returns the finished work's result when only unlocking fails", async () => {
    const { pgMock, poolModule } = await loadPool();
    const unlockError = new Error("connection lost while unlocking");
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      throw unlockError;
    });
    const end = jest.fn().mockResolvedValue(undefined);
    pgMock.__setClientImpls({
      connect: jest.fn().mockResolvedValue(undefined),
      query,
      end,
    });

    await expect(
      poolModule.withSessionAdvisoryLock({
        lockKey: "unlock-failure",
        fn: async () => "result",
      }),
    ).resolves.toBe("result");

    expect(end).toHaveBeenCalledTimes(1);
    expect(mockLogged).toEqual([
      [
        "failed to release a PostgreSQL session lock after the work; the lock may have been lost earlier",
        {
          lockKey: "unlock-failure",
          code: undefined,
          err: unlockError.message,
        },
      ],
    ]);
  });

  it("closes the client and preserves a protected-work failure", async () => {
    const { pgMock, poolModule } = await loadPool();
    const workError = new Error("protected work failed");
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const end = jest.fn().mockResolvedValue(undefined);
    pgMock.__setClientImpls({
      connect: jest.fn().mockResolvedValue(undefined),
      query,
      end,
    });

    await expect(
      poolModule.withSessionAdvisoryLock({
        lockKey: "work-failure",
        fn: async () => {
          throw workError;
        },
      }),
    ).rejects.toBe(workError);

    expect(end).toHaveBeenCalledTimes(1);
  });

  it("closes the client without masking a protected-work failure", async () => {
    const { pgMock, poolModule } = await loadPool();
    const workError = new Error("protected work failed");
    const unlockError = new Error("connection lost while unlocking");
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      throw unlockError;
    });
    const end = jest.fn().mockResolvedValue(undefined);
    pgMock.__setClientImpls({
      connect: jest.fn().mockResolvedValue(undefined),
      query,
      end,
    });

    await expect(
      poolModule.withSessionAdvisoryLock({
        lockKey: "work-and-unlock-failure",
        fn: async () => {
          throw workError;
        },
      }),
    ).rejects.toBe(workError);

    expect(end).toHaveBeenCalledTimes(1);
  });

  it("returns the finished work's result when only closing fails", async () => {
    const { pgMock, poolModule } = await loadPool();
    const closeError = new Error("connection close failed");
    pgMock.__setClientImpls({
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) {
          return { rows: [{ locked: true }] };
        }
        if (sql.includes("pg_advisory_unlock")) {
          return { rows: [{ pg_advisory_unlock: true }] };
        }
        throw new Error(`unexpected query: ${sql}`);
      }),
      end: jest.fn().mockRejectedValue(closeError),
    });

    await expect(
      poolModule.withSessionAdvisoryLock({
        lockKey: "close-failure",
        fn: async () => "result",
      }),
    ).resolves.toBe("result");
    expect(mockLogged).toEqual([
      [
        "failed to close the connection of a PostgreSQL session lock",
        { lockKey: "close-failure", code: undefined, err: closeError.message },
      ],
    ]);
  });

  describe("when the connection breaks", () => {
    const connectionError = Object.assign(
      new Error("terminating connection due to administrator command"),
      { code: "57P01" },
    );

    async function loadLocked() {
      const { pgMock, poolModule } = await loadPool();
      const query = jest.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) {
          return { rows: [{ locked: true }] };
        }
        throw new Error("the connection is not usable");
      });
      const end = jest.fn().mockResolvedValue(undefined);
      pgMock.__setClientImpls({
        connect: jest.fn().mockResolvedValue(undefined),
        query,
        end,
      });
      const breakConnection = () => {
        const [client] = pgMock.__getClientInstances();
        // pg can report one broken connection twice
        client.emit("error", connectionError);
        client.emit("error", new Error("Connection terminated unexpectedly"));
      };
      return { pgMock, poolModule, query, end, breakConnection };
    }

    it("logs it for a dedicated client, without the connection's settings", async () => {
      const { poolModule, breakConnection } = await loadLocked();
      poolModule.getClient();

      expect(breakConnection).not.toThrow();

      expect(mockLogged[0]).toEqual([
        "a dedicated PostgreSQL connection failed",
        { code: "57P01", err: connectionError.message },
      ]);
      const text = JSON.stringify(mockLogged);
      expect(text).not.toContain("db-host");
      expect(text).not.toContain('"pw"');
    });

    it("waits for the work, then says that the lock was lost", async () => {
      const { poolModule, query, end, breakConnection } = await loadLocked();
      const work = defer<string>();
      const started = defer<void>();
      let settled = false;
      const running = poolModule
        .withSessionAdvisoryLock({
          lockKey: "lost-lock",
          fn: async () => {
            started.resolve();
            return await work.promise;
          },
        })
        .finally(() => {
          settled = true;
        });
      const outcome = running.catch((err) => err);
      await started.promise;

      breakConnection();
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);

      work.resolve("result");
      const err = await outcome;
      expect(err).toMatchObject({
        code: poolModule.SESSION_LOCK_LOST,
        cause: connectionError,
      });
      // no attempt to unlock on the broken connection
      expect(query).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
    });

    it("only logs it when the work was already finished", async () => {
      const { pgMock, poolModule, breakConnection } = await loadLocked();
      const end = jest.fn().mockResolvedValue(undefined);
      pgMock.__setClientImpls({
        query: jest.fn(async (sql: string) => {
          if (sql.includes("pg_try_advisory_lock")) {
            return { rows: [{ locked: true }] };
          }
          breakConnection();
          throw connectionError;
        }),
        end,
      });

      await expect(
        poolModule.withSessionAdvisoryLock({
          lockKey: "lost-during-unlock",
          fn: async () => "result",
        }),
      ).resolves.toBe("result");

      expect(end).toHaveBeenCalledTimes(1);
      expect(mockLogged).toContainEqual([
        "failed to release a PostgreSQL session lock after the work; the lock may have been lost earlier",
        {
          lockKey: "lost-during-unlock",
          code: "57P01",
          err: connectionError.message,
        },
      ]);
    });

    it("keeps the error of work that failed", async () => {
      const { poolModule, end, breakConnection } = await loadLocked();
      const workError = new Error("protected work failed");

      await expect(
        poolModule.withSessionAdvisoryLock({
          lockKey: "lost-lock-and-work-failure",
          fn: async () => {
            breakConnection();
            throw workError;
          },
        }),
      ).rejects.toBe(workError);

      expect(end).toHaveBeenCalledTimes(1);
      expect(mockLogged).toContainEqual([
        "lost a PostgreSQL session lock while the protected work ran",
        {
          lockKey: "lost-lock-and-work-failure",
          workFailed: true,
          code: "57P01",
          err: connectionError.message,
        },
      ]);
    });
  });
});

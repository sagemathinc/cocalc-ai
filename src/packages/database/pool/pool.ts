/*
 *  This file is part of CoCalc: Copyright © 2025-2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Client, Pool, PoolClient } from "pg";
import { schemaNeedsSync, syncSchema } from "@cocalc/database/postgres/schema";
import {
  pgdatabase as database,
  pghost as host,
  pguser as user,
  pgssl as ssl,
} from "@cocalc/backend/data";
import { getLogger } from "@cocalc/backend/logger";
import { STATEMENT_TIMEOUT_MS } from "../consts";
import dbPassword from "./password";
import { types } from "pg";
export * from "./util";
import { patchPoolForUtc } from "./pg-utc-normalize";
import {
  getPgliteClient,
  getPglitePool,
  isPgliteEnabled,
  PglitePool,
} from "./pglite";
import { getPglite, getPgliteDataDir } from "../pglite";
import {
  assertDisposablePglite,
  assertDisposablePostgres,
  assertMaintenanceSession,
  MAINTENANCE_DATABASE,
  readTestMarkers,
  TEST_DATABASE,
  writeTestMarker,
} from "./disposable-test-db";

const L = getLogger("db:pool");

let pool: Pool | undefined = undefined;
let pglitePool: PglitePool | undefined = undefined;
let ensureExistsPromise: Promise<void> | undefined = undefined;
let ensureSchemaPromise: Promise<void> | undefined = undefined;

// This makes it so when we read dates out, if they are in a "timestamp with no timezone" field in the
// database, then they are interpreted as having been UTC, which is always what we do.
types.setTypeParser(1114, (str: string) => new Date(str + " UTC"));

export type PoolOptions = {
  ensureExists?: boolean;
};

// Query-result caching is opt-in through getCachedReadPool (see cached.ts),
// never an option of the pool itself.
export type PoolOptionInput = PoolOptions | undefined;

export function shouldSkipEnsureExists(): boolean {
  const value = process.env.COCALC_DB_SKIP_ENSURE_EXISTS;
  if (!value) {
    return false;
  }
  const normalized = value.toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function normalizePoolOptions(opts?: PoolOptionInput): PoolOptions {
  return opts ?? {};
}

function getPrimaryHost(): { host?: string; port: number } {
  const hostEntry = host ?? "";
  if (!hostEntry) {
    return { host: undefined, port: 5432 };
  }
  if (hostEntry.includes("/")) {
    return { host: hostEntry, port: 5432 };
  }
  if (hostEntry.includes(":")) {
    const [hostname, portStr] = hostEntry.split(":");
    const parsedPort = Number.parseInt(portStr ?? "", 10);
    return {
      host: hostname,
      port: Number.isFinite(parsedPort) ? parsedPort : 5432,
    };
  }
  return { host: hostEntry, port: 5432 };
}

// Advisory lock key: ASCII "COCA" (0x43 0x4f 0x43 0x41), standing for COCALC.
// Keep this stable across deployments so all nodes coordinate schema sync.
const SCHEMA_LOCK_KEY = 0x434f4341;
const SCHEMA_LOCK_WAIT_MS = 1000;

// Advisory locks are session-scoped; if this client dies, Postgres releases them.
// This assumes direct Postgres connections (pgBouncer transaction pooling breaks
// session-level advisory locks).
async function ensureSchemaReady(): Promise<void> {
  if (!(await schemaNeedsSync())) {
    return;
  }

  const lockClient = getClient();
  await lockClient.connect();
  try {
    while (true) {
      const { rows } = await lockClient.query(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [SCHEMA_LOCK_KEY],
      );
      if (rows[0]?.locked) {
        try {
          if (await schemaNeedsSync()) {
            await syncSchema();
          }
        } finally {
          await lockClient.query("SELECT pg_advisory_unlock($1)", [
            SCHEMA_LOCK_KEY,
          ]);
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, SCHEMA_LOCK_WAIT_MS));
      if (!(await schemaNeedsSync())) {
        return;
      }
    }
  } finally {
    await lockClient.end().catch(() => undefined);
  }
}

async function ensureDatabaseExists(): Promise<void> {
  const { host: primaryHost, port } = getPrimaryHost();
  const password = dbPassword();
  const maintenanceDb = "postgres";
  const escapedDatabase = database.replace(/"/g, '""');
  const client = new Client({
    user,
    host: primaryHost,
    port,
    password,
    database: maintenanceDb,
    ssl,
  });
  try {
    await client.connect();
    const { rows } = await client.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [database],
    );
    if (rows.length === 0) {
      try {
        await client.query(`CREATE DATABASE "${escapedDatabase}"`);
      } catch (err) {
        if ((err as { code?: string })?.code !== "42P04") {
          throw err;
        }
      }
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

export default function getPool(options?: PoolOptionInput): Pool {
  const { ensureExists = !shouldSkipEnsureExists() } =
    normalizePoolOptions(options);
  if (isPgliteEnabled()) {
    if (pglitePool == null) {
      //console.log("creating pglite pool");
      pglitePool = getPglitePool();
      pglitePool.query = pglitePool.query.bind(pglitePool);
      pglitePool.connect = pglitePool.connect.bind(pglitePool);
      pglitePool.end = pglitePool.end.bind(pglitePool);
    }
    return pglitePool as unknown as Pool;
  }
  if (pool == null) {
    const { host: primaryHost, port } = getPrimaryHost();
    if (ensureExists && ensureExistsPromise == null) {
      ensureExistsPromise = ensureDatabaseExists().catch((err) => {
        ensureExistsPromise = undefined;
        throw err;
      });
    }
    if (ensureExists && ensureSchemaPromise == null) {
      const base = ensureExistsPromise ?? Promise.resolve();
      ensureSchemaPromise = base.then(ensureSchemaReady).catch((err) => {
        ensureSchemaPromise = undefined;
        throw err;
      });
    }
    L.debug(
      `creating a new Pool(host:${primaryHost}, port:${port}, database:${database}, user:${user}, ssl:${JSON.stringify(ssl)} statement_timeout:${STATEMENT_TIMEOUT_MS}ms)`,
    );
    pool = new Pool({
      password: dbPassword(),
      user,
      host: primaryHost,
      port,
      database,
      statement_timeout: STATEMENT_TIMEOUT_MS, // fixes https://github.com/sagemathinc/cocalc/issues/6014
      // the test suite assumes small pool, or there will be random failures sometimes (?)
      max: process.env.PGDATABASE == TEST ? 2 : undefined,
      ssl,
      options: "-c timezone=UTC", // ← make the session time zone UTC
    });

    // make Dates always UTC ISO going in
    patchPoolForUtc(pool);

    pool.on("error", (err: Error) => {
      L.debug("WARNING: Unexpected error on idle client in PG pool", {
        err: err.message,
        stack: err.stack,
      });
    });
    const end = pool.end.bind(pool);
    const connect = pool.connect.bind(pool);
    const query = pool.query.bind(pool);
    const ensureReady = async (): Promise<void> => {
      const readyPromises: Array<Promise<void>> = [];
      if (ensureExistsPromise != null) {
        readyPromises.push(ensureExistsPromise);
      }
      if (ensureSchemaPromise != null) {
        readyPromises.push(ensureSchemaPromise);
      }
      if (readyPromises.length > 0) {
        await Promise.all(readyPromises);
      }
    };

    pool.end = async () => {
      pool = undefined;
      ensureExistsPromise = undefined;
      ensureSchemaPromise = undefined;
      return await end();
    };

    if (ensureExistsPromise != null || ensureSchemaPromise != null) {
      pool.connect = ((...args: any[]) => {
        const lastArg = args[args.length - 1];
        if (typeof lastArg === "function") {
          void ensureReady()
            .then(() => connect(...args))
            .catch((err) => lastArg(err));
          return undefined as any;
        }
        return ensureReady().then(() => connect(...args));
      }) as Pool["connect"];
      pool.query = ((...args: any[]) => {
        const lastArg = args[args.length - 1];
        if (typeof lastArg === "function") {
          void ensureReady()
            .then(() => query(...args))
            .catch((err) => lastArg(err));
          return undefined as any;
        }
        return ensureReady().then(() => query(...args));
      }) as Pool["query"];
    }
  }
  return pool;
}

// CRITICAL -- the caller *must* call client.release on the client
// that is returned from getTransactionClient()!  E.g., for unit testing
// if you don't do this  you exhaust the limit of 2 on the pool size,
// (see above) and everything hangs!
export type IsolationLevel =
  | "READ COMMITTED"
  | "REPEATABLE READ"
  | "SERIALIZABLE";

export type TransactionOptions =
  | (PoolOptions & { isolationLevel?: IsolationLevel })
  | undefined;

export async function getTransactionClient(
  options: TransactionOptions = {},
): Promise<PoolClient> {
  let isolationLevel: IsolationLevel | undefined = undefined;
  isolationLevel = options?.isolationLevel;
  const { isolationLevel: _unusedIsolationLevel, ...poolOptions } =
    options ?? {};
  const client = await getPoolClient(poolOptions);
  const beginSql = isolationLevel
    ? `BEGIN ISOLATION LEVEL ${isolationLevel}`
    : "BEGIN";
  try {
    await client.query(beginSql);
  } catch (err) {
    await client.query("ROLLBACK");
    client.release();
    throw err;
  }
  return client;
}

export async function getPoolClient(
  options?: PoolOptionInput,
): Promise<PoolClient> {
  const pool = getPool(options);
  return await pool.connect();
}

export const SESSION_LOCK_LOST = "session_lock_lost";

// Session advisory locks can be held for the entire duration of a maintenance
// pass. Use a dedicated connection so concurrent leaders cannot exhaust the
// bounded application pool and deadlock unrelated startup/request queries.
//
// PostgreSQL releases the lock when this connection ends. If that happens while
// fn runs, fn can't be stopped: this waits for it and then throws an error with
// code SESSION_LOCK_LOST, since fn may have overlapped with another holder.
// A failure to unlock or close after fn finished is only logged: the server
// releases the lock with the connection, and the work was done.
export async function withSessionAdvisoryLock<T>({
  lockKey,
  fn,
}: {
  lockKey: string;
  fn: () => Promise<T>;
}): Promise<T | undefined> {
  const client = getClient();
  const connection: { error?: Error } = {};
  client.on("error", (err: Error) => {
    connection.error ??= err;
  });
  await client.connect();
  let locked = false;
  let result: T | undefined;
  let workFailed = false;
  let workError: unknown;
  let lockLostError: Error | undefined;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [lockKey],
    );
    locked = rows[0]?.locked === true;
    if (locked) {
      try {
        result = await fn();
      } catch (err) {
        workFailed = true;
        workError = err;
      }

      lockLostError = connection.error;
      if (lockLostError == null) {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [
            lockKey,
          ]);
        } catch (err) {
          L.warn(
            "failed to release a PostgreSQL session lock after the work; the lock may have been lost earlier",
            {
              lockKey,
              ...errorSummary(err),
            },
          );
        }
      }
    }
  } finally {
    try {
      await client.end();
    } catch (err) {
      L.warn("failed to close the connection of a PostgreSQL session lock", {
        lockKey,
        ...errorSummary(err),
      });
    }
  }

  if (lockLostError != null) {
    L.error("lost a PostgreSQL session lock while the protected work ran", {
      lockKey,
      workFailed,
      ...errorSummary(lockLostError),
    });
  }
  if (workFailed) {
    throw workError;
  }
  if (lockLostError != null) {
    throw Object.assign(
      new Error(
        "the database connection holding a lock was lost while the protected work ran",
        { cause: lockLostError },
      ),
      { code: SESSION_LOCK_LOST },
    );
  }
  return result;
}

// Only the code and message: never the client, which has the connection's
// settings.
function errorSummary(err: unknown): { code?: string; err: string } {
  const { code, message } = (err ?? {}) as { code?: string; message?: string };
  return { code, err: message ?? `${err}` };
}

export function getClient(): Client {
  if (isPgliteEnabled()) {
    return getPgliteClient() as unknown as Client;
  }
  const { host: primaryHost, port } = getPrimaryHost();
  const client = new Client({
    password: dbPassword(),
    user,
    host: primaryHost,
    port,
    database,
    ssl,
    // Keep dedicated sessions consistent with getPool(). Timestamp columns
    // are stored without a timezone and rely on every database session using
    // UTC for comparisons and serialization.
    options: "-c timezone=UTC",
  });
  // A client that loses its connection emits "error", also while it is idle.
  // Without a listener that is an uncaught exception, which can end the process.
  // Pending and later queries of this client still reject.
  client.on("error", (err: Error) => {
    L.warn("a dedicated PostgreSQL connection failed", errorSummary(err));
  });
  return client;
}

export { isPgliteEnabled };
const TEST = TEST_DATABASE;

/**
 * Initialize the ephemeral test database and ensure the schema is loaded.
 *
 * Call with `{ reset: true }` to replace it with a new, empty database
 * (see ./disposable-test-db.ts): a fresh in-memory PGlite instance, or
 * DROP/CREATE DATABASE on PostgreSQL. No rows are deleted through the
 * application's SQL path, so append-only guards are never bypassed.
 * Do not run `initEphemeralDatabase({ reset: true })` in test preambles,
 * since parallel tests can interfere with each other's state.
 *
 * @param options
 * @param options.reset When true, replaces the database with an empty one.
 */
export async function initEphemeralDatabase({
  reset,
}: { reset?: boolean } = {}) {
  if (isPgliteEnabled()) {
    await syncSchema();
    await markNewPgliteInstance();
    if (reset) {
      await recreatePglite();
    }
    return;
  }
  if (database != TEST) {
    throw Error(
      `You can't use initEphemeralDatabase() and test using the database if the env variabe PGDATABASE is not set to ${TEST}!`,
    );
  }
  const { host: primaryHost, port } = getPrimaryHost();
  const db = new Pool({
    password: dbPassword(),
    user,
    host: primaryHost,
    port,
    database: MAINTENANCE_DATABASE,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    ssl,
    options: "-c timezone=UTC", // ← make the session time zone UTC
  });
  patchPoolForUtc(db);

  db.on("error", (err: Error) => {
    L.debug("WARNING: Unexpected error on idle client in PG pool", {
      err: err.message,
      stack: err.stack,
    });
  });
  const escapedTestDb = TEST.replace(/"/g, '""');
  let created = false;
  try {
    try {
      await db.query(`CREATE DATABASE "${escapedTestDb}"`);
      created = true;
    } catch (err) {
      if ((err as { code?: string })?.code !== "42P04") {
        throw err;
      }
    }
    if (!created && reset) {
      await assertDisposableTestPostgres();
      if (pool != null) {
        await pool.end();
      }
      // DROP and CREATE on one maintenance session the server confirms is
      // in the maintenance database.
      const admin = await db.connect();
      try {
        await assertMaintenanceSession(admin);
        await admin.query(`DROP DATABASE "${escapedTestDb}" WITH (FORCE)`);
        await admin.query(`CREATE DATABASE "${escapedTestDb}"`);
      } finally {
        admin.release();
      }
      created = true;
    }
  } finally {
    await db.end();
  }
  // sync the schema
  await syncSchema();
  if (created) {
    await writeTestMarker(getPool());
  }
}

// PGlite instances the harness has marked. The marker is written once, when
// the harness first sees a new in-memory instance (which this process just
// created), and never rewritten, so deleting or forging it blocks resets.
const markedPgliteInstances = new WeakSet<object>();

async function markNewPgliteInstance() {
  if (database != TEST || !getPgliteDataDir().startsWith("memory://")) {
    return;
  }
  const instance = await getPglite();
  if (markedPgliteInstances.has(instance)) {
    return;
  }
  markedPgliteInstances.add(instance);
  if ((await readTestMarkers(getPool())).length == 0) {
    await writeTestMarker(getPool());
  }
}

// Replaces this process's in-memory PGlite instance with a new, empty one.
async function recreatePglite() {
  const pglite = getPool();
  await assertDisposablePglite({
    db: pglite,
    pgdatabase: database,
    dataDir: getPgliteDataDir(),
  });
  // Closes the instance; the pool opens a new one on its next query.
  await pglite.end();
  await syncSchema();
  await markNewPgliteInstance();
}

async function assertDisposableTestPostgres() {
  const { host: primaryHost, port } = getPrimaryHost();
  const client = new Client({
    password: dbPassword(),
    user,
    host: primaryHost,
    port,
    database: TEST,
    ssl,
  });
  await client.connect();
  try {
    await assertDisposablePostgres({
      db: client,
      pgdatabase: database,
    });
  } finally {
    await client.end();
  }
}

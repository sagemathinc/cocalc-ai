/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// For a suite that mocks its database module: any query that reaches the
// real pool (a function the suite forgot to mock) fails loudly, whether or
// not a database is configured, instead of running real SQL. Use as
//
//   jest.mock("@cocalc/database/pool", () =>
//     require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
//   );

export const UNMOCKED_SQL = "unmocked SQL in a DB-mocked suite";

function refuse(): never {
  throw new Error(UNMOCKED_SQL);
}

export function unmockedSqlPoolModule() {
  const pool = {
    query: async () => refuse(),
    connect: async () => refuse(),
    end: async () => undefined,
    on: () => pool,
  };
  return {
    ...jest.requireActual("@cocalc/database/pool"),
    __esModule: true,
    default: () => pool,
    getCachedReadPool: () => pool,
    getTransactionClient: async () => refuse(),
    getPoolClient: async () => refuse(),
    getClient: () => refuse(),
    withSessionAdvisoryLock: async () => refuse(),
  };
}

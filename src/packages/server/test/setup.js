// test/setup.js

const usePglite = process.env.COCALC_TEST_USE_PGLITE === "1";
if (usePglite && !process.env.COCALC_DB) {
  process.env.COCALC_DB = "pglite";
}
// Always in memory, whatever the shell says: a development shell can point this
// at a real local database, and some tests empty or drop tables. Not only when
// usePglite, since COCALC_DB=pglite can also come from the shell or be set by a
// test. A test that needs a folder on disk must set its own temporary one.
process.env.COCALC_PGLITE_DATA_DIR = "memory://";

// see packages/database/pool/pool.ts for where this name is also hard coded:
process.env.PGDATABASE = "smc_ephemeral_testing_database";

// checked for in some code to behave differently while running unit tests.
process.env.COCALC_TEST_MODE = true;

// Server tests should run as if the service is mounted at URL root.
// This avoids inheriting project-shell BASE_PATH inference, which otherwise
// prefixes cookie names and redirect targets when tests are launched from
// inside a CoCalc project terminal.
process.env.BASE_PATH = "/";

delete process.env.CONAT_SERVER;

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HostAdminViewRequiredError,
  HostNotFoundError,
  isAdminViewNotAuthorizedError,
  NOT_VISIBLE_HOST_LABEL,
  queryProjects,
  requireListedHostTarget,
  resolveHost,
  resolveHostForDisplay,
  resolveHostTarget,
  resolveHostWithVisibility,
  resolveProject,
  resolveProjectFromArgOrContext,
  resolveProjectHostConnection,
  resolveProjectHostProxyBase,
  type HostLike,
  type ResolvedHostTarget,
} from "./project-resolve";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const HOST_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_PROJECT_ID = "44444444-4444-4444-8444-444444444444";

function createContext(
  handler: (table: string, row?: Record<string, unknown>) => any[],
) {
  return {
    accountId: ACCOUNT_ID,
    projectCache: new Map(),
    hub: {
      db: {
        userQuery: async ({
          query,
        }: {
          query: Record<string, Array<Record<string, unknown>>>;
        }) => {
          const table = Object.keys(query)[0];
          return {
            [table]: handler(table, query[table]?.[0]),
          };
        },
      },
      system: {},
      hosts: {},
    },
  } as any;
}

test("resolveProject uses the sealed project id for an agent session", async () => {
  const previousProjectId = process.env.COCALC_PROJECT_ID;
  const previousTokenFile = process.env.COCALC_AGENT_TOKEN_FILE;
  process.env.COCALC_PROJECT_ID = AGENT_PROJECT_ID;
  process.env.COCALC_AGENT_TOKEN_FILE = "/tmp/test-agent-token";
  try {
    const ctx = createContext(() => {
      throw Error("account-wide discovery must not run");
    });
    const project = await resolveProject(ctx, AGENT_PROJECT_ID, 1000);
    assert.equal(project.project_id, AGENT_PROJECT_ID);
    assert.equal(project.title, AGENT_PROJECT_ID);
    const fromContext = await resolveProjectFromArgOrContext({
      ctx,
      projectCacheTtlMs: 1000,
      readProjectContext: () => undefined,
      projectContextPath: () => "/tmp/unused",
    });
    assert.equal(fromContext.project_id, AGENT_PROJECT_ID);
  } finally {
    if (previousProjectId == null) delete process.env.COCALC_PROJECT_ID;
    else process.env.COCALC_PROJECT_ID = previousProjectId;
    if (previousTokenFile == null) delete process.env.COCALC_AGENT_TOKEN_FILE;
    else process.env.COCALC_AGENT_TOKEN_FILE = previousTokenFile;
  }
});

test("API key project lookup never falls back to account userQuery", async () => {
  const originalFetch = global.fetch;
  const paths: string[] = [];
  let listArgs: Record<string, unknown> | undefined;
  global.fetch = (async (url: URL, options: RequestInit) => {
    paths.push(url.pathname);
    assert.equal(options.headers?.["Authorization"], "Bearer scoped-key");
    if (url.pathname === "/api/conat/project-host-api-key") {
      return { ok: true, json: async () => ({ error: "list-only key" }) };
    }
    listArgs = JSON.parse(String(options.body)).args[0];
    return {
      ok: true,
      json: async () => ({
        projects: [
          {
            project_id: PROJECT_ID,
            title: "SageMath",
            host_id: HOST_ID,
            state: "running",
            last_edited: null,
          },
        ],
        next_offset: null,
      }),
    };
  }) as typeof fetch;
  try {
    const ctx = createContext(() => {
      throw Error("account userQuery must not be called");
    });
    ctx.apiBaseUrl = "https://example.com";
    ctx.apiKey = "scoped-key";
    const project = await resolveProject(ctx, PROJECT_ID, 1000);
    assert.equal(project.title, "SageMath");
    assert.deepEqual(paths, [
      "/api/conat/project-host-api-key",
      "/api/conat/hub",
    ]);
    assert.equal(listArgs?.project_id, PROJECT_ID);
  } finally {
    global.fetch = originalFetch;
  }
});

test("API key title lookup applies exact matching to scoped search results", async () => {
  const originalFetch = global.fetch;
  global.fetch = (async () => ({
    ok: true,
    json: async () => ({
      projects: [
        { project_id: PROJECT_ID, title: "SageMath archive", host_id: HOST_ID },
        { project_id: HOST_ID, title: "SageMath", host_id: HOST_ID },
      ],
      next_offset: null,
    }),
  })) as unknown as typeof fetch;
  try {
    const ctx = createContext(() => {
      throw Error("account userQuery must not be called");
    });
    ctx.apiBaseUrl = "https://example.com";
    ctx.apiKey = "scoped-key";
    const project = await resolveProject(ctx, "SageMath", 1000);
    assert.equal(project.project_id, HOST_ID);
  } finally {
    global.fetch = originalFetch;
  }
});

test("managed connector uses its key for account and target lookups, not its source project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cocalc-project-auth-"));
  const originalFetch = global.fetch;
  const fetched: string[] = [];
  try {
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, "scoped-key\n", { mode: 0o600 });
    global.fetch = (async (url: URL, options: RequestInit) => {
      fetched.push(url.pathname);
      assert.equal(options.headers?.["Authorization"], "Bearer scoped-key");
      if (url.pathname === "/api/conat/project-host-api-key") {
        return { ok: true, json: async () => ({ error: "list-only key" }) };
      }
      return {
        ok: true,
        json: async () => ({
          projects: [
            {
              project_id: PROJECT_ID,
              title: "SageMath",
              host_id: HOST_ID,
            },
          ],
          next_offset: null,
        }),
      };
    }) as typeof fetch;
    const ctx = createContext((table) =>
      table === "projects"
        ? [{ project_id: SOURCE_PROJECT_ID, title: "Source", host_id: HOST_ID }]
        : [],
    );
    ctx.apiBaseUrl = "https://example.com";
    ctx.managedConnector = { keyFile, sourceProjectId: SOURCE_PROJECT_ID };
    const own = await queryProjects({
      ctx,
      project_id: SOURCE_PROJECT_ID,
      limit: 5,
    });
    assert.equal(own[0].project_id, SOURCE_PROJECT_ID);
    assert.deepEqual(fetched, []);
    const listed = await queryProjects({ ctx, limit: 5 });
    assert.equal(listed[0].project_id, PROJECT_ID);
    assert.deepEqual(fetched, ["/api/conat/hub"]);
    const target = await queryProjects({
      ctx,
      project_id: PROJECT_ID,
      limit: 5,
    });
    assert.equal(target[0].project_id, PROJECT_ID);
    assert.deepEqual(fetched.slice(1), [
      "/api/conat/project-host-api-key",
      "/api/conat/hub",
    ]);
  } finally {
    global.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queryProjects uses legacy projects reads by default", async () => {
  delete process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS;
  delete process.env.COCALC_CLUSTER_ROLE;
  const seen: string[] = [];
  const rows = await queryProjects({
    ctx: createContext((table) => {
      seen.push(table);
      if (table === "projects") {
        return [
          {
            project_id: "22222222-2222-4222-8222-222222222222",
            title: "Legacy Project",
            host_id: null,
            state: { state: "running" },
            last_edited: "2026-04-03T00:00:00.000Z",
            deleted: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["projects"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Legacy Project");
});

test("queryProjects prefers account_project_index rows automatically in multi-bay mode", async () => {
  delete process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS;
  process.env.COCALC_CLUSTER_ROLE = "attached";
  const seen: string[] = [];
  let projectedRow: Record<string, unknown> | undefined;
  const rows = await queryProjects({
    ctx: createContext((table, row) => {
      seen.push(table);
      if (table === "account_project_index") {
        projectedRow = row;
      }
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "99999999-9999-4999-8999-999999999999",
            title: "Auto Projected Project",
            host_id: "77777777-7777-4777-8777-777777777777",
            state_summary: { state: "running" },
            last_edited: "2026-04-02T00:00:00.000Z",
            sort_key: "2026-04-03T00:00:00.000Z",
            updated_at: "2026-04-03T00:00:01.000Z",
            is_hidden: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["account_project_index"]);
  assert.equal(projectedRow?.account_id, ACCOUNT_ID);
  assert.deepEqual(rows, [
    {
      project_id: "99999999-9999-4999-8999-999999999999",
      title: "Auto Projected Project",
      host_id: "77777777-7777-4777-8777-777777777777",
      state: { state: "running" },
      last_edited: "2026-04-02T00:00:00.000Z",
      deleted: false,
    },
  ]);
  delete process.env.COCALC_CLUSTER_ROLE;
});

test("queryProjects prefers account_project_index rows when enabled", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const seen: string[] = [];
  const rows = await queryProjects({
    ctx: createContext((table) => {
      seen.push(table);
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "33333333-3333-4333-8333-333333333333",
            title: "Projected Project",
            host_id: "44444444-4444-4444-8444-444444444444",
            state_summary: { state: "stopped" },
            last_edited: "2026-04-02T00:00:00.000Z",
            sort_key: "2026-04-03T00:00:00.000Z",
            updated_at: "2026-04-03T00:00:01.000Z",
            is_hidden: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["account_project_index"]);
  assert.deepEqual(rows, [
    {
      project_id: "33333333-3333-4333-8333-333333333333",
      title: "Projected Project",
      host_id: "44444444-4444-4444-8444-444444444444",
      state: { state: "stopped" },
      last_edited: "2026-04-02T00:00:00.000Z",
      deleted: false,
    },
  ]);
});

test("queryProjects preserves projected user summaries for viewer role detection", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const rows = await queryProjects({
    ctx: createContext((table) => {
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "12121212-1212-4212-8212-121212121212",
            title: "Viewer Project",
            host_id: "34343434-3434-4434-8434-343434343434",
            users_summary: {
              [ACCOUNT_ID]: { group: "viewer" },
            },
            is_hidden: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });

  assert.deepEqual(rows, [
    {
      project_id: "12121212-1212-4212-8212-121212121212",
      title: "Viewer Project",
      host_id: "34343434-3434-4434-8434-343434343434",
      state: null,
      last_edited: null,
      deleted: false,
      users_summary: {
        [ACCOUNT_ID]: { group: "viewer" },
      },
    },
  ]);
});

test("queryProjects filters hidden account_project_index rows", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const rows = await queryProjects({
    ctx: createContext((table) => {
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "55555555-5555-4555-8555-555555555555",
            title: "Hidden Project",
            host_id: null,
            state_summary: { state: "running" },
            last_edited: "2026-04-01T00:00:01.000Z",
            sort_key: "2026-04-03T00:00:01.000Z",
            updated_at: "2026-04-03T00:00:01.000Z",
            is_hidden: true,
          },
          {
            account_id: ACCOUNT_ID,
            project_id: "66666666-6666-4666-8666-666666666666",
            title: "Visible Project",
            host_id: null,
            state_summary: { state: "running" },
            last_edited: "2026-04-02T00:00:00.000Z",
            sort_key: "2026-04-03T00:00:00.000Z",
            updated_at: "2026-04-03T00:00:00.000Z",
            is_hidden: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(rows, [
    {
      project_id: "66666666-6666-4666-8666-666666666666",
      title: "Visible Project",
      host_id: null,
      state: { state: "running" },
      last_edited: "2026-04-02T00:00:00.000Z",
      deleted: false,
    },
  ]);
});

test("queryProjects does not fall back and reveal hidden projected rows", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const seen: string[] = [];
  const rows = await queryProjects({
    ctx: createContext((table) => {
      seen.push(table);
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            title: "Hidden Project",
            host_id: null,
            state_summary: { state: "running" },
            last_edited: "2026-04-02T00:00:00.000Z",
            sort_key: "2026-04-03T00:00:00.000Z",
            updated_at: "2026-04-03T00:00:00.000Z",
            is_hidden: true,
          },
        ];
      }
      if (table === "projects") {
        return [
          {
            project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            title: "Hidden Project",
            host_id: null,
            state: { state: "running" },
            last_edited: "2026-04-02T00:00:00.000Z",
            deleted: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["account_project_index"]);
  assert.deepEqual(rows, []);
});

test("queryProjects does not treat projected sort_key as last_edited", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const rows = await queryProjects({
    ctx: createContext((table) => {
      if (table === "account_project_index") {
        return [
          {
            account_id: ACCOUNT_ID,
            project_id: "77777777-7777-4777-8777-777777777777",
            title: "Projected Active Project",
            host_id: null,
            state_summary: { state: "running" },
            last_edited: "2026-04-01T00:00:00.000Z",
            last_activity_at: "2026-04-03T00:00:00.000Z",
            sort_key: "2026-04-04T00:00:00.000Z",
            updated_at: "2026-04-05T00:00:00.000Z",
            is_hidden: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(rows, [
    {
      project_id: "77777777-7777-4777-8777-777777777777",
      title: "Projected Active Project",
      host_id: null,
      state: { state: "running" },
      last_edited: "2026-04-01T00:00:00.000Z",
      deleted: false,
    },
  ]);
});

test("queryProjects falls back from projection in prefer mode", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "prefer";
  const seen: string[] = [];
  const rows = await queryProjects({
    ctx: createContext((table) => {
      seen.push(table);
      if (table === "projects") {
        return [
          {
            project_id: "22222222-2222-4222-8222-222222222222",
            title: "Legacy Project",
            host_id: null,
            state: { state: "running" },
            last_edited: "2026-04-03T00:00:00.000Z",
            deleted: false,
          },
        ];
      }
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["account_project_index", "projects"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Legacy Project");
});

test("queryProjects does not fall back in only mode", async () => {
  process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS = "only";
  const seen: string[] = [];
  const rows = await queryProjects({
    ctx: createContext((table) => {
      seen.push(table);
      return [];
    }),
    limit: 10,
  });
  assert.deepEqual(seen, ["account_project_index"]);
  assert.deepEqual(rows, []);
});

test("resolveProject falls back to getProjectBay for remote UUID projects", async () => {
  const ctx = {
    projectCache: new Map(),
    hub: {
      db: {
        userQuery: async () => {
          throw new Error("FATAL: you do not have read access to this project");
        },
      },
      system: {
        getProjectBay: async ({ project_id }) => ({
          project_id,
          owning_bay_id: "bay-0",
          host_id: "host-1",
          title: "Remote Project",
          source: "project-row",
        }),
      },
      hosts: {},
    },
  } as any;

  const project = await resolveProject(
    ctx,
    "77777777-7777-4777-8777-777777777777",
    60_000,
  );

  assert.deepEqual(project, {
    project_id: "77777777-7777-4777-8777-777777777777",
    title: "Remote Project",
    host_id: "host-1",
    state: null,
    last_edited: null,
    deleted: false,
  });
});

test("queryProjects falls back to getProjectBay for exact remote UUID reads", async () => {
  delete process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS;
  const ctx = {
    projectCache: new Map(),
    hub: {
      db: {
        userQuery: async () => {
          throw new Error("FATAL: you do not have read access to this project");
        },
      },
      system: {
        getProjectBay: async ({ project_id }) => ({
          project_id,
          owning_bay_id: "bay-0",
          host_id: "host-2",
          title: "Remote Query Project",
          source: "project-row",
        }),
      },
      hosts: {},
    },
  } as any;

  const rows = await queryProjects({
    ctx,
    project_id: "88888888-8888-4888-8888-888888888888",
    limit: 1,
  });

  assert.deepEqual(rows, [
    {
      project_id: "88888888-8888-4888-8888-888888888888",
      title: "Remote Query Project",
      host_id: "host-2",
      state: null,
      last_edited: null,
      deleted: false,
    },
  ]);
});

test("queryProjects explains project-scoped API key routing failures", async () => {
  delete process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS;
  const ctx = {
    apiBaseUrl: "https://cocalc.ai",
    projectCache: new Map(),
    hub: {
      db: {
        userQuery: async () => ({}),
      },
      system: {
        getProjectBay: async () => {
          throw Object.assign(
            new Error(
              "permission denied publishing to 'hub.account.a3e24fbf-c4b9-429e-8cab-5558052195bb.api' - callHub: subject='hub.account.a3e24fbf-c4b9-429e-8cab-5558052195bb.api', name='system.getProjectBay', code='403'",
            ),
            { code: 403 },
          );
        },
      },
      hosts: {},
    },
  } as any;

  await assert.rejects(
    () =>
      queryProjects({
        ctx,
        project_id: "88888888-8888-4888-8888-888888888888",
        limit: 1,
      }),
    (err: any) => {
      assert.equal(err.code, 403);
      assert.match(err.message, /Cannot resolve project/);
      assert.match(err.message, /project-scoped/);
      assert.match(err.message, /account-level project routing lookup/);
      assert.match(err.message, /cocalc --api https:\/\/cocalc\.ai auth login/);
      assert.match(err.message, /without COCALC_API_KEY/);
      return true;
    },
  );
});

test("resolveProject explains project-scoped API key routing failures", async () => {
  delete process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS;
  const ctx = {
    projectCache: new Map(),
    hub: {
      db: {
        userQuery: async () => ({}),
      },
      system: {
        getProjectBay: async () => {
          throw Object.assign(
            new Error(
              "permission denied publishing to 'hub.account.a3e24fbf-c4b9-429e-8cab-5558052195bb.api' - callHub: subject='hub.account.a3e24fbf-c4b9-429e-8cab-5558052195bb.api', name='system.getProjectBay', code='403'",
            ),
            { code: 403 },
          );
        },
      },
      hosts: {},
    },
  } as any;

  await assert.rejects(
    () => resolveProject(ctx, "88888888-8888-4888-8888-888888888888", 60_000),
    /project-scoped/,
  );
});

// --- host resolution ---------------------------------------------------------

const LISTED_HOST_ID = "99999999-9999-4999-8999-999999999999";
const OTHER_HOST_ID = "88888888-8888-4888-8888-888888888888";
const UNLISTED_HOST_ID = "77777777-7777-4777-8777-777777777777";
const HOST_PROJECT_ID = "66666666-6666-4666-8666-666666666666";

// The hub's answer to admin_view by a non-admin, as call-hub annotates it.
const ADMIN_VIEW_REFUSED =
  "not authorized - callHub: subject='hub.account.11111111-1111-4111-8111-111111111111.api', name='hosts.listHosts', code='unknown'";

type HostsHubOptions = {
  admin?: boolean;
  adminError?: Error;
  ownerError?: Error;
  adminRows?: any[];
  ownerRows?: any[];
  getHostBay?: (opts: { host_id: string }) => Promise<any>;
  resolveHostConnection?: (opts: any) => Promise<any>;
};

function hostsHub(opts: HostsHubOptions = {}) {
  const calls = {
    adminList: [] as any[],
    ownerList: [] as any[],
    getHostBay: [] as any[],
    resolveHostConnection: [] as any[],
  };
  const ctx = {
    projectCache: new Map(),
    hub: {
      db: {},
      system: {
        getHostBay: async (args: { host_id: string }) => {
          calls.getHostBay.push(args);
          if (!opts.getHostBay) {
            throw new Error("getHostBay was not expected");
          }
          return await opts.getHostBay(args);
        },
      },
      hosts: {
        listHosts: async (args: any) => {
          if (args?.admin_view) {
            calls.adminList.push(args);
            if (opts.adminError) throw opts.adminError;
            if (opts.admin === false) throw new Error(ADMIN_VIEW_REFUSED);
            return opts.adminRows ?? [];
          }
          calls.ownerList.push(args);
          if (opts.ownerError) throw opts.ownerError;
          return opts.ownerRows ?? [];
        },
        resolveHostConnection: async (args: any) => {
          calls.resolveHostConnection.push(args);
          if (!opts.resolveHostConnection) {
            return { connect_url: "https://host.example" };
          }
          return await opts.resolveHostConnection(args);
        },
      },
    },
  } as any;
  return { ctx, calls };
}

const listedRow = {
  id: LISTED_HOST_ID,
  name: "listed-host",
  status: "running",
  public_ip: "203.0.113.7",
};

test("resolveHost returns the real listed row", async () => {
  const { ctx } = hostsHub({ adminRows: [listedRow] });
  assert.equal(await resolveHost(ctx, LISTED_HOST_ID), listedRow);
  assert.equal(await resolveHost(ctx, "listed-host"), listedRow);
});

test("resolveHost rejects an unlisted UUID instead of fabricating a row", async () => {
  // Was: "accepts an explicit host UUID even when no hosts are visible".
  for (const adminRows of [[], [listedRow]]) {
    const { ctx } = hostsHub({ adminRows });
    await assert.rejects(
      () => resolveHost(ctx, UNLISTED_HOST_ID),
      (err: any) =>
        err instanceof HostNotFoundError &&
        err.message ===
          `host ${UNLISTED_HOST_ID} not found (or not visible to this account)`,
    );
  }
});

test("resolveHost rejects an unlisted name and an ambiguous name", async () => {
  const { ctx } = hostsHub({
    adminRows: [
      { id: LISTED_HOST_ID, name: "twin" },
      { id: OTHER_HOST_ID, name: "twin" },
    ],
  });
  await assert.rejects(() => resolveHost(ctx, "nope"), HostNotFoundError);
  await assert.rejects(() => resolveHost(ctx, "twin"), /is ambiguous/);
});

test("resolveHost propagates a failing host list", async () => {
  // Was: "accepts an explicit host UUID when host listing fails" (D2 dropped).
  const timeout = new Error(
    "timeout waiting for hub response: hosts.listHosts",
  );
  const admin = hostsHub({ adminError: timeout });
  await assert.rejects(() => resolveHost(admin.ctx, LISTED_HOST_ID), timeout);
  assert.equal(admin.calls.ownerList.length, 0);

  const owner = hostsHub({ admin: false, ownerError: timeout });
  await assert.rejects(() => resolveHost(owner.ctx, LISTED_HOST_ID), timeout);
});

test("resolveHost falls back to the account's hosts only on the exact admin_view refusal, once per command", async () => {
  const { ctx, calls } = hostsHub({ admin: false, ownerRows: [listedRow] });
  const first = await resolveHostWithVisibility(ctx, LISTED_HOST_ID);
  assert.equal(first.host, listedRow);
  assert.equal(first.visibility, "owner");
  assert.equal(await resolveHost(ctx, "listed-host"), listedRow);
  assert.equal(calls.adminList.length, 1);
  assert.equal(calls.ownerList.length, 2);
  assert.equal(calls.ownerList[0].admin_view, undefined);

  // A new command context asks again.
  const next = hostsHub({ admin: false, ownerRows: [listedRow] });
  await resolveHost(next.ctx, LISTED_HOST_ID);
  assert.equal(next.calls.adminList.length, 1);
});

test("an admin resolves a host it neither owns nor was granted from the admin list", async () => {
  // Shaped like the case that hid the stub: absent from the default list,
  // present in the admin list. Synthetic ids.
  const admin = hostsHub({ adminRows: [listedRow], ownerRows: [] });
  const row = await resolveHostWithVisibility(admin.ctx, LISTED_HOST_ID);
  assert.equal(row.host, listedRow);
  assert.equal(row.visibility, "admin");
  const target = await resolveHostTarget(admin.ctx, LISTED_HOST_ID);
  assert.equal(target.visible, true);
  assert.equal(target.visibility, "admin");
  assert.equal(admin.calls.getHostBay.length, 0);
  assert.equal(admin.calls.ownerList.length, 0);

  const nonAdmin = hostsHub({
    admin: false,
    ownerRows: [],
    getHostBay: async () => {
      throw new Error("host not found");
    },
  });
  await assert.rejects(
    () => resolveHost(nonAdmin.ctx, LISTED_HOST_ID),
    HostNotFoundError,
  );
  await assert.rejects(
    () => resolveHostTarget(nonAdmin.ctx, LISTED_HOST_ID),
    (err: any) =>
      err instanceof HostNotFoundError &&
      err.message ===
        `host ${LISTED_HOST_ID} not found (or not visible to this account)`,
  );
});

test("admin-required lookups refuse a non-admin before reading any list", async () => {
  const { ctx, calls } = hostsHub({ admin: false, ownerRows: [listedRow] });
  await assert.rejects(
    () => resolveHost(ctx, LISTED_HOST_ID, { lookup: "admin-required" }),
    HostAdminViewRequiredError,
  );
  // Still refused once the refusal is cached for this command.
  await assert.rejects(
    () => resolveHost(ctx, LISTED_HOST_ID, { lookup: "admin-required" }),
    HostAdminViewRequiredError,
  );
  assert.equal(calls.ownerList.length, 0);

  const admin = hostsHub({ adminRows: [listedRow] });
  assert.equal(
    await resolveHost(admin.ctx, LISTED_HOST_ID, { lookup: "admin-required" }),
    listedRow,
  );
});

test("auth and session errors from the admin list propagate and never degrade to the owner list", async () => {
  const errors = [
    new Error("not authorized: session expired"),
    new Error("auth session revoked - not authorized"),
    new Error(
      "not authorized - callHub: subject='hub.account.x.api', name='hosts.getHost', code='403'",
    ),
    new Error("Not Authorized"),
    new Error("fresh authentication required"),
  ];
  for (const err of errors) {
    const row = hostsHub({ adminError: err, ownerRows: [listedRow] });
    await assert.rejects(() => resolveHost(row.ctx, LISTED_HOST_ID), err);
    assert.equal(row.calls.ownerList.length, 0);
    const target = hostsHub({ adminError: err, ownerRows: [listedRow] });
    await assert.rejects(
      () => resolveHostTarget(target.ctx, LISTED_HOST_ID),
      err,
    );
    assert.equal(target.calls.ownerList.length, 0);
    assert.equal(target.calls.getHostBay.length, 0);
  }
});

test("isAdminViewNotAuthorizedError matches only the exact refusal", () => {
  assert.equal(
    isAdminViewNotAuthorizedError(new Error("not authorized")),
    true,
  );
  assert.equal(
    isAdminViewNotAuthorizedError(new Error("Error: not authorized")),
    true,
  );
  assert.equal(
    isAdminViewNotAuthorizedError(new Error(ADMIN_VIEW_REFUSED)),
    true,
  );
  for (const value of [
    new Error("not authorized: session expired"),
    new Error("not authorized "),
    new Error(
      "not authorized - callHub: subject='s', name='hosts.listHostsX', code='1'",
    ),
    "not authorized",
    { message: "not authorized" },
    null,
  ]) {
    assert.equal(isAdminViewNotAuthorizedError(value), false, `${value}`);
  }
});

test("resolveHost rejects the removed admin_view option", async () => {
  const { ctx } = hostsHub({ adminRows: [listedRow] });
  await assert.rejects(
    () => resolveHost(ctx, LISTED_HOST_ID, { admin_view: true } as any),
    /admin_view option was replaced/,
  );
});

test("resolveHost can include deleted hosts when requested", async () => {
  const listHosts = async (opts?: { include_deleted?: boolean }) => {
    if (opts?.include_deleted) {
      return [
        {
          id: LISTED_HOST_ID,
          name: "deleted-host",
          status: "deprovisioned",
        },
      ];
    }
    return [];
  };
  const host = await resolveHost(
    {
      projectCache: new Map(),
      hub: { db: {}, system: {}, hosts: { listHosts } },
    } as any,
    "deleted-host",
    { include_deleted: true },
  );
  assert.deepEqual(host, {
    id: LISTED_HOST_ID,
    name: "deleted-host",
    status: "deprovisioned",
  });
});

test("resolveHostTarget accepts an unlisted UUID only when the directory confirms it", async () => {
  const { ctx, calls } = hostsHub({
    adminRows: [],
    getHostBay: async ({ host_id }) => ({
      host_id,
      bay_id: "bay-2",
      name: "directory-name",
      source: "host-row",
    }),
  });
  const target = await resolveHostTarget(ctx, UNLISTED_HOST_ID);
  assert.deepEqual(target, {
    kind: "host-target",
    id: UNLISTED_HOST_ID,
    name: `${UNLISTED_HOST_ID} ${NOT_VISIBLE_HOST_LABEL}`,
    bay_id: "bay-2",
    visible: false,
    visibility: "directory",
  });
  assert.deepEqual(calls.getHostBay, [{ host_id: UNLISTED_HOST_ID }]);
  assert.notEqual(target.name, target.id);
});

test("resolveHostTarget reports every directory failure as one not-found error", async () => {
  for (const failure of [
    new Error("host not found"),
    new Error("not authorized"),
    new Error("timeout waiting for hub response: system.getHostBay"),
  ]) {
    const { ctx } = hostsHub({
      adminRows: [],
      getHostBay: async () => {
        throw failure;
      },
    });
    await assert.rejects(
      () => resolveHostTarget(ctx, UNLISTED_HOST_ID),
      (err: any) =>
        err instanceof HostNotFoundError &&
        err.message ===
          `host ${UNLISTED_HOST_ID} not found (or not visible to this account)`,
    );
  }
  for (const location of [null, {}, { host_id: OTHER_HOST_ID, bay_id: "b" }]) {
    const { ctx } = hostsHub({
      adminRows: [],
      getHostBay: async () => location,
    });
    await assert.rejects(
      () => resolveHostTarget(ctx, UNLISTED_HOST_ID),
      HostNotFoundError,
    );
  }
});

test("resolveHostTarget never asks the directory after a list error or for a name", async () => {
  const listError = new Error("hub unavailable");
  const failing = hostsHub({
    adminError: listError,
    getHostBay: async () => ({ bay_id: "bay-2" }),
  });
  await assert.rejects(
    () => resolveHostTarget(failing.ctx, UNLISTED_HOST_ID),
    listError,
  );
  assert.equal(failing.calls.getHostBay.length, 0);

  const named = hostsHub({
    adminRows: [listedRow],
    getHostBay: async () => ({ bay_id: "bay-2" }),
  });
  await assert.rejects(
    () => resolveHostTarget(named.ctx, "unlisted-name"),
    HostNotFoundError,
  );
  assert.equal(named.calls.getHostBay.length, 0);

  const target = await resolveHostTarget(named.ctx, "listed-host");
  assert.equal(target.id, LISTED_HOST_ID);
  assert.equal(target.name, "listed-host");
  assert.equal(target.visible, true);
});

test("resolveHostTarget marks a non-admin's listed host as owner-visible", async () => {
  const { ctx } = hostsHub({ admin: false, ownerRows: [listedRow] });
  const target = await resolveHostTarget(ctx, LISTED_HOST_ID);
  assert.equal(target.visible, true);
  assert.equal(target.visibility, "owner");
});

test("a host target cannot be used as a host row", async () => {
  const { ctx } = hostsHub({ adminRows: [listedRow] });
  const target: ResolvedHostTarget = await resolveHostTarget(
    ctx,
    LISTED_HOST_ID,
  );
  // @ts-expect-error a ResolvedHostTarget is not a host row
  const row: HostLike = target;
  assert.equal(row.id, LISTED_HOST_ID);
  assert.equal(requireListedHostTarget(target), target);
  assert.throws(
    () => requireListedHostTarget({ ...target, visible: false }),
    HostNotFoundError,
  );
});

test("resolveHostForDisplay returns null only for a host the account cannot list", async () => {
  const listed = hostsHub({ adminRows: [listedRow] });
  assert.equal(
    await resolveHostForDisplay(listed.ctx, LISTED_HOST_ID),
    listedRow,
  );
  const collaborator = hostsHub({ admin: false, ownerRows: [] });
  assert.equal(
    await resolveHostForDisplay(collaborator.ctx, LISTED_HOST_ID),
    null,
  );
  const session = new Error("not authorized: session expired");
  const failing = hostsHub({ adminError: session });
  await assert.rejects(
    () => resolveHostForDisplay(failing.ctx, LISTED_HOST_ID),
    session,
  );
});

test("resolveProjectHostConnection asks the hub through the project and lists nothing", async () => {
  const { ctx, calls } = hostsHub({ admin: false, ownerRows: [] });
  const result = await resolveProjectHostConnection(ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
  });
  assert.equal(result.host_id, LISTED_HOST_ID);
  assert.deepEqual(calls.resolveHostConnection, [
    { host_id: LISTED_HOST_ID, project_id: HOST_PROJECT_ID },
  ]);
  assert.equal(calls.adminList.length + calls.ownerList.length, 0);
  assert.equal(calls.getHostBay.length, 0);
});

test("resolveProjectHostConnection checks an explicit host before the scoped call", async () => {
  // A matching UUID: still passes project_id.
  const same = hostsHub();
  await resolveProjectHostConnection(same.ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
    explicitHost: LISTED_HOST_ID,
  });
  assert.deepEqual(same.calls.resolveHostConnection, [
    { host_id: LISTED_HOST_ID, project_id: HOST_PROJECT_ID },
  ]);

  // Another UUID: refused before any hub call.
  const other = hostsHub();
  await assert.rejects(
    () =>
      resolveProjectHostConnection(other.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
        explicitHost: OTHER_HOST_ID,
      }),
    /is not this project's host/,
  );
  assert.equal(other.calls.resolveHostConnection.length, 0);

  // A name resolves to a real row whose id must match.
  const named = hostsHub({
    adminRows: [listedRow, { id: OTHER_HOST_ID, name: "other-host" }],
  });
  await resolveProjectHostConnection(named.ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
    explicitHost: "listed-host",
  });
  assert.deepEqual(named.calls.resolveHostConnection, [
    { host_id: LISTED_HOST_ID, project_id: HOST_PROJECT_ID },
  ]);
  await assert.rejects(
    () =>
      resolveProjectHostConnection(named.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
        explicitHost: "other-host",
      }),
    /is not this project's host/,
  );
  await assert.rejects(
    () =>
      resolveProjectHostConnection(named.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
        explicitHost: "unknown-name",
      }),
    HostNotFoundError,
  );
  assert.equal(named.calls.resolveHostConnection.length, 1);

  // A name lookup's list error propagates.
  const session = new Error("not authorized: session expired");
  const failing = hostsHub({ adminError: session });
  await assert.rejects(
    () =>
      resolveProjectHostConnection(failing.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
        explicitHost: "listed-host",
      }),
    session,
  );
  assert.equal(failing.calls.resolveHostConnection.length, 0);
});

test("resolveProjectHostConnection refuses a project without a host and propagates hub errors", async () => {
  const none = hostsHub();
  await assert.rejects(
    () =>
      resolveProjectHostConnection(none.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: null,
        explicitHost: LISTED_HOST_ID,
      }),
    /project has no assigned host/,
  );
  assert.equal(none.calls.resolveHostConnection.length, 0);

  for (const message of ["not authorized", "host not found"]) {
    const denied = hostsHub({
      resolveHostConnection: async () => {
        throw new Error(message);
      },
    });
    await assert.rejects(
      () =>
        resolveProjectHostConnection(denied.ctx, {
          project_id: HOST_PROJECT_ID,
          host_id: LISTED_HOST_ID,
        }),
      new RegExp(message),
    );
  }
});

test("resolveProjectHostProxyBase lists no hosts when the connection gives a base", async () => {
  const direct = hostsHub({
    resolveHostConnection: async () => ({ connect_url: "https://h.example/" }),
  });
  const result = await resolveProjectHostProxyBase(direct.ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
  });
  assert.equal(result.base, "https://h.example");
  assert.equal(
    direct.calls.adminList.length + direct.calls.ownerList.length,
    0,
  );

  const local = hostsHub({
    resolveHostConnection: async () => ({ local_proxy: true }),
  });
  const viaHub = await resolveProjectHostProxyBase(local.ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
    apiBaseUrl: "https://hub.example",
  });
  assert.equal(viaHub.base, "https://hub.example");
  assert.equal(viaHub.local_proxy, true);
  assert.equal(local.calls.adminList.length + local.calls.ownerList.length, 0);
});

test("resolveProjectHostProxyBase uses the public IP only from a real row", async () => {
  const empty = async () => ({ connect_url: "" });
  const owner = hostsHub({
    adminRows: [listedRow],
    resolveHostConnection: empty,
  });
  const result = await resolveProjectHostProxyBase(owner.ctx, {
    project_id: HOST_PROJECT_ID,
    host_id: LISTED_HOST_ID,
  });
  assert.match(result.base, /203\.0\.113\.7/);

  // A collaborator cannot list the host: no fallback, nothing fabricated.
  const collaborator = hostsHub({
    admin: false,
    ownerRows: [],
    resolveHostConnection: empty,
  });
  await assert.rejects(
    () =>
      resolveProjectHostProxyBase(collaborator.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
      }),
    /unable to determine host base url/,
  );
  assert.deepEqual(collaborator.calls.resolveHostConnection, [
    { host_id: LISTED_HOST_ID, project_id: HOST_PROJECT_ID },
  ]);

  // An auth/session failure of the fallback's list propagates.
  const session = new Error("not authorized: session expired");
  const failing = hostsHub({
    adminError: session,
    resolveHostConnection: empty,
  });
  await assert.rejects(
    () =>
      resolveProjectHostProxyBase(failing.ctx, {
        project_id: HOST_PROJECT_ID,
        host_id: LISTED_HOST_ID,
      }),
    session,
  );
});

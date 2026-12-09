import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";

import { resolveHostForDisplay as resolveHostForDisplayCore } from "../core/project-resolve";
import { registerDevCommand } from "./dev";

const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
const HOST_ID = "99999999-9999-4999-8999-999999999999";
const URL = `https://site.example/${PROJECT_ID}/proxy/8000/`;

function harness(fixture: {
  admin?: boolean;
  adminError?: Error;
  rows?: any[];
}) {
  const calls: string[] = [];
  let output: any;
  const hub = {
    system: {
      getPublicSiteUrl: async () => {
        calls.push("system.getPublicSiteUrl");
        return { url: "https://site.example" };
      },
    },
    hosts: {
      listHosts: async (opts: any) => {
        calls.push("hosts.listHosts");
        if (opts?.admin_view) {
          if (fixture.adminError) throw fixture.adminError;
          if (fixture.admin === false) throw new Error("not authorized");
        }
        return fixture.rows ?? [];
      },
    },
  };
  const deps = {
    runLocalCommand: async () => {
      throw new Error("not used");
    },
    withContext: async (_command: Command, _label: string, fn: any) => {
      output = await fn({ hub, projectCache: new Map() });
    },
    resolveHost: async () => {
      throw new Error("dev trace-url must not use the strict lookup");
    },
    resolveHostTarget: async () => {
      throw new Error("not used");
    },
    resolveHostForDisplay: (ctx: any, host_id: string) =>
      resolveHostForDisplayCore(ctx, host_id),
    resolveProjectFromArgOrContext: async () => ({
      project_id: PROJECT_ID,
      title: "p",
      host_id: HOST_ID,
    }),
    resolveProjectProjectApi: async () => ({
      api: { apps: { listAppStatuses: async () => [] } },
    }),
    waitForLro: async () => {
      throw new Error("not used");
    },
  };
  async function run() {
    const program = new Command();
    registerDevCommand(program, deps);
    await program.parseAsync(["node", "test", "dev", "trace-url", URL]);
    return output;
  }
  return { calls, run };
}

test("dev trace-url shows a host the account cannot list as not observed", async () => {
  const { calls, run } = harness({ admin: false, rows: [] });
  const result = await run();
  assert.deepEqual(result.host, {
    host_id: HOST_ID,
    name: null,
    status: null,
    observed: false,
  });
  // Reads only: the public site URL and the host lists.
  assert.deepEqual(
    calls.filter(
      (name) =>
        name !== "hosts.listHosts" && name !== "system.getPublicSiteUrl",
    ),
    [],
  );
});

test("dev trace-url shows a real host row's name and status", async () => {
  const { run } = harness({
    rows: [{ id: HOST_ID, name: "host-a", status: "running" }],
  });
  const result = await run();
  assert.deepEqual(result.host, {
    host_id: HOST_ID,
    name: "host-a",
    status: "running",
    observed: true,
  });
});

test("dev trace-url propagates an auth/session error from the host list", async () => {
  const session = new Error("not authorized: session expired");
  const { run } = harness({ adminError: session });
  await assert.rejects(run, session);
});

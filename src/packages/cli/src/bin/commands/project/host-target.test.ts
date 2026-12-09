import assert from "node:assert/strict";
import test from "node:test";

import { Command } from "commander";

import {
  HostNotFoundError,
  resolveHostTarget as resolveHostTargetCore,
} from "../../core/project-resolve";
import { registerProjectBasicCommands } from "./basic";
import { registerProjectOpsCommands } from "./ops";

// project create and project move take a host that may live on another bay:
// the hub resolves it and checks can_place itself. The CLI accepts a host
// UUID this account cannot list only when the cross-bay directory confirms it.

const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
const REMOTE_HOST_ID = "77777777-7777-4777-8777-777777777777";

function hub(directoryConfirms: boolean) {
  const writes: Array<[string, any]> = [];
  return {
    writes,
    hub: {
      hosts: {
        // The host is on another bay: no list this account sees has it.
        listHosts: async () => [],
      },
      system: {
        getHostBay: async ({ host_id }: { host_id: string }) => {
          if (!directoryConfirms) throw new Error("host not found");
          return {
            host_id,
            bay_id: "bay-2",
            name: "remote",
            source: "host-row",
          };
        },
      },
      projects: {
        createProject: async (opts: any) => {
          writes.push(["createProject", opts]);
          return PROJECT_ID;
        },
        moveProject: async (opts: any) => {
          writes.push(["moveProject", opts]);
          return { op_id: "op-1" };
        },
      },
    },
  };
}

function deps(h: ReturnType<typeof hub>) {
  return {
    withContext: async (_command: Command, _label: string, fn: any) =>
      fn({ hub: h.hub, projectCache: new Map() }),
    isValidUUID: () => true,
    resolveHost: async () => {
      throw new Error("project create/move must not use the strict lookup");
    },
    resolveHostTarget: (ctx: any, id: string) => resolveHostTargetCore(ctx, id),
    resolveProjectFromArgOrContext: async () => ({
      project_id: PROJECT_ID,
      title: "p",
      host_id: null,
    }),
  } as any;
}

async function create(h: ReturnType<typeof hub>) {
  const program = new Command();
  registerProjectBasicCommands(program.command("project"), deps(h));
  await program.parseAsync([
    "node",
    "test",
    "project",
    "create",
    "Remote",
    "--host",
    REMOTE_HOST_ID,
  ]);
}

async function move(h: ReturnType<typeof hub>) {
  const program = new Command();
  registerProjectOpsCommands(program.command("project"), deps(h));
  await program.parseAsync([
    "node",
    "test",
    "project",
    "move",
    "--project",
    PROJECT_ID,
    "--host",
    REMOTE_HOST_ID,
  ]);
}

test("project create places a project on a directory-confirmed host on another bay", async () => {
  const h = hub(true);
  await create(h);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0][0], "createProject");
  assert.equal(h.writes[0][1].host_id, REMOTE_HOST_ID);
});

test("project create refuses an unconfirmed host UUID with zero writes", async () => {
  const h = hub(false);
  await assert.rejects(() => create(h), HostNotFoundError);
  assert.deepEqual(h.writes, []);
});

test("project move sends a directory-confirmed host on another bay as the destination", async () => {
  const h = hub(true);
  await move(h);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0][0], "moveProject");
  assert.equal(h.writes[0][1].project_id, PROJECT_ID);
  assert.equal(h.writes[0][1].dest_host_id, REMOTE_HOST_ID);
});

test("project move refuses an unconfirmed host UUID with zero writes", async () => {
  const h = hub(false);
  await assert.rejects(() => move(h), HostNotFoundError);
  assert.deepEqual(h.writes, []);
});

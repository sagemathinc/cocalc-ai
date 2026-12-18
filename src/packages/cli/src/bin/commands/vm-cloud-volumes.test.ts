/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { it } from "node:test";
import { Command } from "commander";
import {
  cloudVolumeOutcome,
  findCloudVolume,
  listAllCloudVolumes,
  registerVmCommand,
} from "./vm";

const ID = "44444444-4444-4444-8444-444444444444";
const kept = {
  id: ID,
  role: "home",
  state: "kept",
  owning_bay_id: "bay-0",
  vm_id: "11111111-1111-4111-8111-111111111111",
  vm_name: "gpu-box",
  detached_at: "2026-12-17T10:00:00Z",
  last_save_at: "2026-12-17T09:45:00Z",
  created_at: "2026-12-01T00:00:00Z",
  delete_requested_at: null,
  cleanup_waiting: false,
  expires_at: "2027-06-15T10:00:00.000Z",
  renew_days: 180,
};

const VM_ID = "11111111-1111-4111-8111-111111111111";

function harness({ attempts = 1, auth = {}, cloudHome = true } = {}) {
  const calls: Array<{ method: string; args: any }> = [];
  const results: any[] = [];
  let volumes: any[] = [kept];
  const api: any = {
    getVm: async (args: any) => {
      calls.push({ method: "getVm", args });
      return {
        id: VM_ID,
        name: "gpu-box",
        state: "running",
        metadata: cloudHome ? { cloud_home: true } : {},
      };
    },
    listCloudVolumes: async (args: any) => {
      calls.push({ method: "listCloudVolumes", args });
      return volumes;
    },
    deleteCloudVolume: async (args: any) => {
      calls.push({ method: "deleteCloudVolume", args });
      volumes = volumes.map((v) =>
        v.id === args.id
          ? { ...v, state: "deleting", cleanup_waiting: true }
          : v,
      );
      return volumes;
    },
    renewCloudVolume: async (args: any) => {
      calls.push({ method: "renewCloudVolume", args });
      volumes = volumes.map((v) =>
        v.id === args.id ? { ...v, expires_at: "2027-07-01T00:00:00.000Z" } : v,
      );
      return volumes;
    },
    deleteVm: async (args: any) => {
      calls.push({ method: "deleteVm", args });
      return { id: "vm", state: "deleting" };
    },
  };
  const program = new Command().exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerVmCommand(program, {
    progress: () => {},
    withContext: async (_command, _name, fn) => {
      for (let i = 0; i < attempts; i++)
        results.push(
          await fn({
            globals: {},
            remote: { user: auth },
            hub: { compute: api },
          } as any),
        );
    },
  });
  return {
    calls,
    results,
    run: (...args: string[]) =>
      program.parseAsync(["node", "cocalc", "vm", ...args]),
  };
}

function deletes(h: ReturnType<typeof harness>) {
  return h.calls.filter((c) => c.method === "deleteVm");
}

it("vm delete of a cloud-drive VM needs --delete-home: deleting the drive is never assumed", async () => {
  const h = harness();
  await assert.rejects(
    h.run("delete", "gpu-box", "--confirm", "gpu-box"),
    /deleting the VM deletes the drive, permanently.*--delete-home --confirm/,
  );
  assert.equal(deletes(h).length, 0);
});

it("vm delete --delete-home needs --confirm repeating the VM's name or id", async () => {
  for (const confirm of [[], ["--confirm", "nope"], ["--confirm", ""]]) {
    const h = harness();
    await assert.rejects(
      h.run("delete", "gpu-box", "--delete-home", ...confirm),
      /--confirm/,
    );
    assert.equal(deletes(h).length, 0);
  }
  for (const confirm of ["gpu-box", VM_ID]) {
    const h = harness();
    await h.run("delete", "gpu-box", "--delete-home", "--confirm", confirm);
    assert.equal(deletes(h).length, 1);
    assert.equal(deletes(h)[0].args.cloud_home, "delete");
    assert.equal(deletes(h)[0].args.id_or_name, "gpu-box");
  }
});

it("vm delete --keep-home was removed: refused with an explanation, never sent, never turned into a delete", async () => {
  for (const flags of [
    ["--keep-home"],
    ["--keep-home", "--delete-home", "--confirm", "gpu-box"],
  ]) {
    const h = harness();
    await assert.rejects(
      h.run("delete", "gpu-box", ...flags),
      /--keep-home was removed: .*stop the VM instead/,
    );
    assert.equal(deletes(h).length, 0);
  }
});

it("vm delete --delete-home: a retry keeps its idempotency key", async () => {
  const h = harness({ attempts: 2 });
  await h.run("delete", "gpu-box", "--delete-home", "--confirm", "gpu-box");
  assert.equal(deletes(h).length, 2);
  assert.equal(deletes(h)[0].args.cloud_home, "delete");
  assert.equal(
    deletes(h)[0].args.idempotency_key,
    deletes(h)[1].args.idempotency_key,
  );
});

it("vm delete of a VM without cloud /home refuses the home flags", async () => {
  const h = harness({ cloudHome: false });
  await assert.rejects(
    h.run("delete", "gpu-box", "--keep-home"),
    /no cloud \/home/,
  );
  await assert.rejects(
    h.run("delete", "gpu-box", "--delete-home", "--confirm", "gpu-box"),
    /no cloud \/home/,
  );
  assert.equal(deletes(h).length, 0);
  await h.run("delete", "gpu-box");
  assert.equal(deletes(h).length, 1);
  assert.equal("cloud_home" in deletes(h)[0].args, false);
});

it("vm volume cloud list shows kept volumes without storage details", async () => {
  const h = harness();
  await h.run("volume", "cloud", "list");
  assert.deepEqual(h.results[0], [
    {
      id: ID,
      role: "home",
      state: "kept",
      vm: "gpu-box",
      last_saved: kept.last_save_at,
      detached: kept.detached_at,
      expires: kept.expires_at,
      renew_days: 180,
      bay: "bay-0",
    },
  ]);
});

it("vm volume cloud renew resolves a prefix, keeps its retry key, and shows the new expiry", async () => {
  const h = harness({ attempts: 2 });
  await h.run("volume", "cloud", "renew", ID.slice(0, 8));
  const renews = h.calls.filter((c) => c.method === "renewCloudVolume");
  assert.equal(renews.length, 2);
  assert.equal(renews[0].args.id, ID);
  assert.equal(renews[0].args.idempotency_key, renews[1].args.idempotency_key);
  assert.equal(h.results[0].length, 1);
  assert.equal(h.results[0][0].expires, "2027-07-01T00:00:00.000Z");
});

it("vm volume cloud renew refuses a volume being deleted", async () => {
  const h = harness();
  await h.run("volume", "cloud", "delete", ID, "--confirm", ID);
  await assert.rejects(h.run("volume", "cloud", "renew", ID), /being deleted/);
  assert.equal(
    h.calls.filter((c) => c.method === "renewCloudVolume").length,
    0,
  );
});

it("vm volume cloud delete needs the id repeated, resolves a prefix, and keeps its retry key", async () => {
  const wrong = harness();
  await assert.rejects(
    wrong.run("volume", "cloud", "delete", ID, "--confirm", "nope"),
    /repeat the volume id/,
  );
  assert.equal(wrong.calls.length, 0);

  const h = harness({ attempts: 2 });
  const prefix = ID.slice(0, 8);
  await h.run("volume", "cloud", "delete", prefix, "--confirm", prefix);
  const deletes = h.calls.filter((c) => c.method === "deleteCloudVolume");
  assert.equal(deletes.length, 2);
  assert.equal(deletes[0].args.id, ID);
  assert.equal(
    deletes[0].args.idempotency_key,
    deletes[1].args.idempotency_key,
  );
  assert.match(h.results[0][0].state, /deleting.*cleanup will retry/);

  const short = harness();
  await assert.rejects(
    short.run("volume", "cloud", "delete", "4444", "--confirm", "4444"),
    /not found/,
  );
});

it("project credentials can't list or delete account volumes", async () => {
  const h = harness({ auth: { project_id: "project" } });
  await assert.rejects(h.run("volume", "cloud", "list"), /account/i);
  await assert.rejects(
    h.run("volume", "cloud", "delete", ID, "--confirm", ID),
    /account/i,
  );
  await assert.rejects(h.run("volume", "cloud", "renew", ID), /account/i);
  assert.equal(h.calls.length, 0);
});

it("reads every page of kept volumes, and looks a full id up directly", async () => {
  const many = Array.from({ length: 501 }, (_, i) => ({
    ...kept,
    id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
    cursor: `2026-12-17T10:00:00.000000|${i}`,
  }));
  const asked: any[] = [];
  const compute = {
    listCloudVolumes: async (opts: any) => {
      asked.push(opts);
      if (opts.id) return many.filter((v) => v.id === opts.id);
      if (!opts.after) return many.slice(0, 500);
      return many.slice(500);
    },
  };
  const all = await listAllCloudVolumes(compute as any);
  assert.equal(all.length, 501);
  assert.deepEqual(asked, [{}, { after: many[499].cursor }]);
  asked.length = 0;
  // the last one, not in the first page, by its full id: one direct lookup
  const last = await findCloudVolume(compute as any, many[500].id);
  assert.equal(last.id, many[500].id);
  assert.deepEqual(asked, [{ id: many[500].id }]);
  await assert.rejects(
    findCloudVolume(compute as any, "99999999-9999-4999-8999-999999999999"),
    /not found/,
  );
  // a prefix: searched in every page
  asked.length = 0;
  const byPrefix = await findCloudVolume(
    compute as any,
    "00000000-0000-4000-8000-000000000500",
  );
  assert.equal(byPrefix.id, many[500].id);
});

it("stops a list whose pages don't advance", async () => {
  const page = Array.from({ length: 500 }, (_, i) => ({
    ...kept,
    id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
    cursor: `2026-12-17T10:00:00.000000|${i}`,
  }));
  // the same full page again
  await assert.rejects(
    listAllCloudVolumes({ listCloudVolumes: async () => page } as any),
    /didn't advance/,
  );
});

it("a delete or renew reports the target, also beyond the first page or purged", async () => {
  const target = { ...kept, id: "55555555-5555-4555-8555-555555555555" };
  const other = { ...kept, id: "66666666-6666-4666-8666-666666666666" };
  const asked: any[] = [];
  const compute = (rows: any[]) => ({
    listCloudVolumes: async (opts: any) => {
      asked.push(opts);
      return rows;
    },
  });
  // in the returned first page
  assert.equal(
    (
      await cloudVolumeOutcome(compute([]) as any, target.id, [target as any])
    )[0].id,
    target.id,
  );
  assert.deepEqual(asked, []);
  // not in it: looked up by id
  const deleting = { ...target, state: "deleting" };
  const found = await cloudVolumeOutcome(
    compute([deleting]) as any,
    target.id,
    [other as any],
  );
  assert.equal(found[0].id, target.id);
  assert.match(String(found[0].state), /deleting/);
  assert.deepEqual(asked, [{ id: target.id }]);
  // gone: deleted
  assert.deepEqual(
    await cloudVolumeOutcome(compute([]) as any, target.id, [other as any]),
    [{ id: target.id, state: "deleted" }],
  );
});

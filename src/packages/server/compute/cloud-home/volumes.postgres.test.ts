/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The rules that protect a saved /home, on a real database with the real
// schema. Only the hub's reading of R2 is a double.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, getPool } from "@cocalc/server/test";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "../work-lease";
import type { HubHead } from "./hub-head";
import { sbCloudPushCommand } from "./sb-cloud";
import { getCloudVolumePassword } from "./volume-keys";
import {
  cloudHomeInstance,
  confirmCloudVolumeSave,
  ensureCloudVolume,
  getVmCloudVolume,
  parseCloudHomeInstance,
  recordCloudVolumeEmptied,
  recordCloudVolumeInitialized,
  recordCloudVolumeRestore,
  recordCloudVolumeRestoreFailure,
  recordCloudVolumeSaveFailure,
  releaseCloudVolumeInstance,
  serverMaySaveCloudVolume,
  startCloudVolumeSave,
  type CloudVolume,
} from "./volumes";
import {
  decideCloudVolumeStart,
  type CloudVolumePushStart,
} from "./volume-start";

// a master key of its own, never this machine's
const secrets = mkdtempSync(join(tmpdir(), "cloud-home-secrets-"));
const originalKeyPath = process.env.COCALC_SITE_MASTER_KEY_PATH;

beforeAll(async () => {
  process.env.COCALC_SITE_MASTER_KEY_PATH = join(secrets, "site-master-key");
  await before({ noConat: true });
}, 60_000);
afterAll(async () => {
  if (originalKeyPath == null) delete process.env.COCALC_SITE_MASTER_KEY_PATH;
  else process.env.COCALC_SITE_MASTER_KEY_PATH = originalKeyPath;
  rmSync(secrets, { recursive: true, force: true });
  await after();
});

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const C = "cc".repeat(32);
const NONE: HubHead = { kind: "none" };
const OPENING: HubHead = { kind: "unknown", reason: "opening" };
const at = (generation: number, snapshot: string) => ({ generation, snapshot });
const r2At = (generation: number, snapshot: string): HubHead => ({
  kind: "head",
  generation,
  snapshot,
});

async function makeVm(): Promise<{ id: string; owner: string }> {
  const vm = { id: randomUUID(), owner: randomUUID() };
  await getPool().query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'ready', 'running', 1, NOW())`,
    [vm.id, vm.owner],
  );
  return vm;
}
const setVm = (id: string, set: string) =>
  getPool().query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [id]);
const instance = (vm_id: string, instance_generation = 1) =>
  cloudHomeInstance({ id: vm_id, instance_generation });
const ensure = (vm_id: string, opts = {}) =>
  ensureCloudVolume({
    instance: instance(vm_id),
    placement: async () => ({ bucket: "test-bucket", region: "enam" }),
    ...opts,
  });

/** The volume of a VM whose first server has created and restored it. */
async function restored(): Promise<{ v: CloudVolume; vm: string; i1: string }> {
  const { id: vm } = await makeVm();
  const { id } = await ensure(vm);
  const i1 = instance(vm);
  expect(await recordCloudVolumeInitialized(id, i1, NONE)).toBe(true);
  expect(
    await recordCloudVolumeRestore({
      id,
      instance: i1,
      r2: NONE,
      restored: null,
    }),
  ).toBe("recorded");
  return { v: await now(vm), vm, i1 };
}
async function now(vm_id: string): Promise<CloudVolume> {
  return (await getVmCloudVolume(vm_id))!;
}
/** a push the VM reports, with what the hub reads in R2 */
const save = (
  v: CloudVolume,
  i: string,
  reported: { generation?: number; snapshot?: string } | undefined,
  r2: HubHead | (() => Promise<HubHead>),
  bytes_added = 10,
) =>
  confirmCloudVolumeSave(
    v,
    { instance: i, reported, bytes_added, duration_ms: 1000.4 },
    typeof r2 === "function" ? r2 : async () => r2,
  );
/** the same, for a volume with one confirmed save (generation 5, A) */
async function saved() {
  const s = await restored();
  const { volume: v } = (await startCloudVolumeSave(s.v.id, s.i1))!;
  expect(await save(v, s.i1, at(5, A), r2At(5, A))).toEqual({
    kind: "saved",
    unchanged: false,
  });
  return { ...s, v: await now(s.vm) };
}
/** every column, to see that nothing was written */
async function raw(id: string) {
  const { rows } = await getPool().query(
    "SELECT * FROM compute_cloud_volumes WHERE id=$1",
    [id],
  );
  return rows[0];
}

describe("creating a VM's volume", () => {
  test("only one, even when created by several at once", async () => {
    const { id: vm, owner } = await makeVm();
    const made = await Promise.all([1, 2, 3].map(() => ensure(vm)));
    expect(new Set(made.map((v) => v.id)).size).toBe(1);
    expect(made[0]).toMatchObject({
      vm_id: vm,
      owner_account_id: owner,
      owning_bay_id: "bay-0",
      role: "home",
      state: "new",
      bucket: "test-bucket",
      region: "enam",
      key_file: null,
      head_generation: null,
      restore_failures: 0,
    });
    expect(made[0]).not.toHaveProperty("password_encrypted");
    const { rows } = await getPool().query(
      "SELECT id FROM compute_cloud_volumes WHERE vm_id=$1",
      [vm],
    );
    expect(rows).toEqual([{ id: made[0].id }]);
    // it has a password of its own, which opens from its row
    const password = await getCloudVolumePassword(made[0]);
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const other = await ensure((await makeVm()).id);
    expect(await getCloudVolumePassword(other)).not.toBe(password);
  });

  test("a row that isn't of a whole /home is refused, not used", async () => {
    const { id: vm } = await makeVm();
    await ensure(vm);
    await getPool().query(
      "UPDATE compute_cloud_volumes SET role='ckpt' WHERE vm_id=$1",
      [vm],
    );
    await expect(getVmCloudVolume(vm)).rejects.toThrow("unsupported");
    await expect(ensure(vm)).rejects.toThrow("unsupported");
  });

  test("an existing one keeps its bucket, whatever is configured now", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const placement = jest.fn(async () => ({
      bucket: "other",
      region: "weur",
    }));
    expect(await ensure(vm, { placement })).toMatchObject({
      id,
      bucket: "test-bucket",
      region: "enam",
    });
    expect(placement).not.toHaveBeenCalled();
  });

  test("refused for a VM that is gone, stopping, replaced, or of a deleted account", async () => {
    const cases: [string, RegExp][] = [
      ["deleted_at=NOW()", /VM is deleted/],
      ["desired_state='deleted'", /VM is deleted/],
      ["desired_state='stopped'", /no longer meant to run/],
      ["instance_generation=2", /no longer meant to run/],
    ];
    for (const [set, reason] of cases) {
      const { id: vm } = await makeVm();
      await setVm(vm, set);
      await expect(ensure(vm)).rejects.toThrow(reason);
      expect(await getVmCloudVolume(vm)).toBeUndefined();
    }
    const { id: vm, owner } = await makeVm();
    await getPool().query(
      `INSERT INTO accounts (account_id, email_address, deleted)
       VALUES ($1, $2, TRUE)`,
      [owner, `${owner}@example.com`],
    );
    await expect(ensure(vm)).rejects.toThrow(/account is deleted/);
    await expect(ensure(randomUUID())).rejects.toThrow(/VM is deleted/);
    // also while it asked where to put it
    const other = await makeVm();
    await expect(
      ensure(other.id, {
        placement: async () => {
          await setVm(other.id, "desired_state='deleted'");
          return { bucket: "b", region: "enam" };
        },
      }),
    ).rejects.toThrow(/VM is deleted/);
    expect(await getVmCloudVolume(other.id)).toBeUndefined();
  });

  test("one that is being deleted is neither used nor replaced", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    await getPool().query(
      `UPDATE compute_cloud_volumes
          SET state='deleting', password_encrypted=NULL,
              delete_requested_at=NOW(), delete_reason='account-delete'
        WHERE id=$1`,
      [id],
    );
    await expect(ensure(vm)).rejects.toThrow(/being deleted/);
    expect((await now(vm)).id).toBe(id);
  });

  test("without a place for it, none is created", async () => {
    const { id: vm } = await makeVm();
    const placement = async () => ({ bucket: "", region: "enam" });
    await expect(ensure(vm, { placement })).rejects.toThrow(/needs a bucket/);
    expect(await getVmCloudVolume(vm)).toBeUndefined();
  });
});

test("a server's name is parsed exactly", () => {
  const id = randomUUID();
  expect(parseCloudHomeInstance(instance(id, 12))).toEqual({
    vm_id: id,
    generation: 12,
  });
  for (const bad of ["", id, `${id}:g`, `${id}:g1x`, `x${id}:g1`, `${id}:1`]) {
    expect(() => parseCloudHomeInstance(bad)).toThrow("invalid");
  }
});

describe("recording a new repository", () => {
  test("only for a volume that was never saved, on the VM's current server", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const init = (r2: HubHead, generation = 1) =>
      recordCloudVolumeInitialized(id, instance(vm, generation), r2);
    expect(await init(r2At(1, A))).toBe(false);
    expect(await init(OPENING)).toBe(false);
    expect(await init(NONE, 2)).toBe(false);
    // any trace of an earlier save
    await getPool().query(
      "UPDATE compute_cloud_volumes SET key_file=$2 WHERE id=$1",
      [id, C],
    );
    expect(await init(NONE)).toBe(false);
    await getPool().query(
      "UPDATE compute_cloud_volumes SET key_file=NULL WHERE id=$1",
      [id],
    );
    expect((await now(vm)).state).toBe("new");
    expect(await init(NONE)).toBe(true);
    expect((await now(vm)).state).toBe("ready");
    expect(await init(NONE)).toBe(false);
  });
});

describe("the first save, when the hub dies on the way", () => {
  const decide = async (vm: string, r2: HubHead) => {
    const start = decideCloudVolumeStart(await now(vm), r2);
    return start.kind === "problem" ? start.problem : start.kind;
  };

  test("before init is recorded: init again. After it: an empty folder", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    // (R2 looks the same whether init ran or not)
    expect(await decide(vm, NONE)).toBe("init");
    expect(await recordCloudVolumeInitialized(id, instance(vm), NONE)).toBe(
      true,
    );
    expect(await decide(vm, NONE)).toBe("empty");
    // no push without the server's start having been recorded
    expect(await startCloudVolumeSave(id, instance(vm))).toBeUndefined();
    expect((await now(vm)).push_started_at).toBeNull();
    await recordCloudVolumeRestore({
      id,
      instance: instance(vm),
      r2: NONE,
      restored: null,
    });
    // the server is lost before any push: the next one also starts empty
    await setVm(vm, "instance_generation=2");
    expect(await decide(vm, NONE)).toBe("empty");
  });

  test("no push command exists before 'push started' is committed, for the first save too", async () => {
    const { v, vm, i1 } = await restored();
    const push = (start: CloudVolumePushStart) =>
      sbCloudPushCommand({
        role: "home",
        bucket: v.bucket,
        name: v.id,
        vmId: vm,
        keyFile: v.key_file,
        instance: i1,
        start,
      });
    // without the record: nothing the caller can make up is accepted
    expect(v.push_started_at).toBeNull();
    for (const start of [undefined as any, { volume_id: v.id, instance: i1 }]) {
      expect(() => push(start)).toThrow("no push was recorded as started");
    }
    // nor from a server that may not save: nothing written, no command
    expect(await startCloudVolumeSave(v.id, instance(vm, 2))).toBeUndefined();
    expect((await now(vm)).push_started_at).toBeNull();
    // another connection, open since before: it sees only what is committed
    const other = await getPool().connect();
    try {
      const { start } = (await startCloudVolumeSave(v.id, i1))!;
      const { rows } = await other.query(
        `SELECT push_started_at, last_push_at, head_generation
           FROM compute_cloud_volumes WHERE id=$1`,
        [v.id],
      );
      expect(rows).toEqual([
        {
          push_started_at: expect.any(Date),
          last_push_at: null,
          head_generation: null,
        },
      ]);
      expect(push(start)).toContain(" push --json ");
    } finally {
      other.release();
    }
  });

  test("a server that was replaced, or whose VM is gone, can't start a push", async () => {
    const { v, vm, i1 } = await restored();
    // (it still holds the volume: only the VM's row says otherwise)
    for (const [change, back] of [
      ["instance_generation=2", "instance_generation=1"],
      ["deleted_at=NOW()", "deleted_at=NULL"],
    ]) {
      await setVm(vm, change);
      expect(await startCloudVolumeSave(v.id, i1)).toBeUndefined();
      expect(await now(vm)).toMatchObject({
        restored_instance: i1,
        push_started_at: null,
      });
      await setVm(vm, back);
    }
    expect(await startCloudVolumeSave(v.id, i1)).toBeDefined();
  });

  // (PGlite has only one session)
  (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test)(
    "nor one that is being replaced at that moment",
    async () => {
      const { v, vm, i1 } = await restored();
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
          [vm],
        );
        const starting = startCloudVolumeSave(v.id, i1);
        // it waits for the replacement, instead of deciding on the old row
        // (asked on this connection: the test pool has only two)
        const waits = async () =>
          (
            await other.query(
              `SELECT 1 FROM pg_locks WHERE NOT granted
                  AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
            )
          ).rows.length > 0;
        for (let i = 0; i < 100 && !(await waits()); i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await waits()).toBe(true);
        await other.query("COMMIT");
        expect(await starting).toBeUndefined();
        expect((await now(vm)).push_started_at).toBeNull();
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    },
  );

  test("after the push started: whatever R2 has decides, but never an empty folder", async () => {
    const { v, vm, i1 } = await restored();
    expect((await startCloudVolumeSave(v.id, i1))!.volume).toMatchObject({
      id: v.id,
      push_started_at: expect.any(Date),
      head_generation: null,
      last_push_at: null,
    });
    await setVm(vm, "instance_generation=2");
    const restore = (r2: HubHead, restored: any) =>
      recordCloudVolumeRestore({
        id: v.id,
        instance: instance(vm, 2),
        r2,
        restored,
      });
    // R2 has none: it may have been there, so a person must look
    expect(await decide(vm, NONE)).toBe("no-head");
    expect(await restore(NONE, null)).toBe("no-head");
    expect(
      await recordCloudVolumeInitialized(v.id, instance(vm, 2), NONE),
    ).toBe(false);
    expect(await restore(OPENING, null)).toBe("unconfirmed");
    // R2 has it: restored like any save, and only then may it be pushed
    expect(await decide(vm, r2At(1, A))).toBe("restore");
    expect(await restore(r2At(1, A), null)).toBe("head-mismatch");
    expect(await startCloudVolumeSave(v.id, instance(vm, 2))).toBeUndefined();
    expect(await restore(r2At(1, A), at(1, A))).toBe("recorded");
    expect(await now(vm)).toMatchObject({
      head_generation: 1,
      head_snapshot: A,
      restored_instance: instance(vm, 2),
    });
    // from now on that HEAD is required
    expect(await decide(vm, NONE)).toBe("no-head");
  });

  test("on the same server the next push goes on, and records the first one's HEAD", async () => {
    const { v, vm, i1 } = await restored();
    await startCloudVolumeSave(v.id, i1);
    // nothing changed since: sb-cloud reports the HEAD of the push before
    const { volume: again } = (await startCloudVolumeSave(v.id, i1))!;
    expect((await save(again, i1, at(1, A), r2At(1, A))).kind).toBe("saved");
    expect(await now(vm)).toMatchObject({
      head_generation: 1,
      head_snapshot: A,
    });
  });
});

describe("recording a restore", () => {
  const restore = (
    vm: string,
    id: string,
    r2: HubHead,
    restored: { generation: number; snapshot: string } | null,
    generation = 1,
  ) =>
    recordCloudVolumeRestore({
      id,
      instance: instance(vm, generation),
      r2,
      restored,
    });

  test("needs a repository, and of a VM's own volume", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    expect(await restore(vm, id, NONE, null)).toBe("not-ready");
    const other = await restored();
    expect(await restore(vm, other.v.id, NONE, null)).toBe("not-ready");
  });

  test("the next server may save only after restoring what R2 has", async () => {
    const { v, vm, i1 } = await saved();
    await setVm(vm, "instance_generation=2");
    const before = await raw(v.id);
    const wrong: [HubHead, any, string][] = [
      // R2 lost the save, or has less than it
      [NONE, null, "no-head"],
      [r2At(4, B), at(4, B), "head-behind"],
      [r2At(5, B), at(5, B), "head-behind"],
      // the VM restored something else than R2 has, or nothing
      [r2At(5, A), at(4, B), "head-mismatch"],
      [r2At(5, A), at(5, B), "head-mismatch"],
      [r2At(5, A), null, "head-mismatch"],
      // nothing known yet
      [OPENING, at(5, A), "unconfirmed"],
    ];
    for (const [r2, restored, expected] of wrong) {
      expect(await restore(vm, v.id, r2, restored, 2)).toBe(expected);
    }
    // the server it had before
    expect(await restore(vm, v.id, r2At(5, A), at(5, A), 1)).toBe("superseded");
    // (also when what it read is old by now: no reason for an alert)
    expect(await restore(vm, v.id, r2At(4, B), at(4, B), 1)).toBe("superseded");
    expect(await raw(v.id)).toEqual(before);
    expect(serverMaySaveCloudVolume(v, i1)).toBe(true);

    expect(await restore(vm, v.id, r2At(5, A), at(5, A), 2)).toBe("recorded");
    const i2 = instance(vm, 2);
    const after = await now(vm);
    expect(after).toMatchObject({
      restored_instance: i2,
      last_restored_instance: i2,
      head_generation: 5,
      head_snapshot: A,
    });
    expect(serverMaySaveCloudVolume(after, i2)).toBe(true);
    expect(serverMaySaveCloudVolume(after, i1)).toBe(false);
  });

  test("a save that was pushed but never confirmed is restored, and counts then", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    expect(await restore(vm, v.id, r2At(6, B), at(6, B), 2)).toBe("recorded");
    expect(await now(vm)).toMatchObject({
      head_generation: 6,
      head_snapshot: B,
    });
  });

  test("an empty folder pushed over the last save is not restored as if it were the newer one", async () => {
    const { v, vm, i1 } = await saved();
    expect(await recordCloudVolumeEmptied(v.id, i1)).toBe(true);
    expect(await now(vm)).toMatchObject({
      head_generation: 5,
      head_snapshot: A,
      emptied_at: expect.any(Date),
      error: expect.stringContaining("empty"),
    });
    await setVm(vm, "instance_generation=2");
    expect(await restore(vm, v.id, r2At(6, B), at(6, B), 2)).toBe("emptied");
    expect((await now(vm)).restored_instance).toBe(i1);
    // R2 put back to the last good save
    expect(await restore(vm, v.id, r2At(5, A), at(5, A), 2)).toBe("recorded");
  });

  test("failures are counted until a restore works, and their text has no secrets", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    const fail = (i: string, text: string) =>
      recordCloudVolumeRestoreFailure(v.id, i, text);
    expect(await fail(i2, "session_token=abcd1234 refused")).toBe(1);
    expect(await fail(i2, "")).toBe(2);
    expect(await fail(instance(vm, 1), "old server")).toBeUndefined();
    expect(await now(vm)).toMatchObject({
      restore_failures: 2,
      restore_failed_instance: i2,
      error: "restoring /home failed",
    });
    await fail(i2, "session_token=abcd1234 refused");
    expect((await now(vm)).error).toBe("session_token=[redacted] refused");
    await restore(vm, v.id, r2At(5, A), at(5, A), 2);
    expect(await now(vm)).toMatchObject({
      restore_failures: 0,
      restore_failed_instance: null,
      restore_failed_at: null,
      error: null,
    });
  });
});

describe("confirming a save", () => {
  test("only what the hub itself reads in R2 counts", async () => {
    const { v, vm, i1 } = await saved();
    const before = await raw(v.id);
    for (const [reported, r2, reason] of [
      [at(6, B), NONE, "head-mismatch"],
      [at(6, B), r2At(5, A), "head-mismatch"],
      [at(6, B), r2At(6, C), "head-mismatch"],
      [at(6, B), r2At(7, B), "head-mismatch"],
      [undefined, r2At(6, B), "no-head"],
      [{ generation: 6 }, r2At(6, B), "no-head"],
    ] as const) {
      expect(await save(v, i1, reported, r2)).toEqual({
        kind: "not-saved",
        reason,
      });
    }
    expect(await raw(v.id)).toEqual(before);
    expect(await save(v, i1, at(6, B), r2At(6, B))).toEqual({
      kind: "saved",
      unchanged: false,
    });
    expect(await now(vm)).toMatchObject({
      head_generation: 6,
      head_snapshot: B,
      last_push_at: expect.any(Date),
      last_push_bytes: 10,
      last_push_ms: 1000,
      pushed_bytes_since_measured: 20,
    });
  });

  test("only of a push that was recorded before it started", async () => {
    const { v, i1 } = await restored();
    const readHead = jest.fn(async () => r2At(1, A));
    expect(
      await confirmCloudVolumeSave(
        v,
        { instance: i1, reported: at(1, A), bytes_added: 1, duration_ms: 1 },
        readHead,
      ),
    ).toEqual({ kind: "not-saved", reason: "not-started" });
    expect(readHead).not.toHaveBeenCalled();
  });

  test("a HEAD that can't be read yet is neither a save nor a failed one", async () => {
    const { v, vm, i1 } = await saved();
    const before = await raw(v.id);
    for (const reason of [
      "opening",
      "busy",
      "key-problem",
      "head-problem",
      "no-result",
      "failed",
    ] as const) {
      expect(await save(v, i1, at(6, B), { kind: "unknown", reason })).toEqual({
        kind: "unconfirmed",
        reason,
      });
    }
    // no error, no failure time, no new save time: nothing at all
    expect(await raw(v.id)).toEqual(before);
    // confirmed later
    expect((await save(v, i1, at(6, B), r2At(6, B))).kind).toBe("saved");
    expect((await now(vm)).head_generation).toBe(6);
  });

  test("a push must be on top of the save the hub confirmed last", async () => {
    const { v, vm, i1 } = await saved();
    expect((await save(v, i1, at(7, B), r2At(7, B))).kind).toBe("saved");
    const moved = { kind: "not-saved", reason: "head-moved" };
    // started from the save before that one
    expect(await save(v, i1, at(8, C), r2At(8, C))).toEqual(moved);
    // backwards, or another one in its place
    const v7 = await now(vm);
    expect(await save(v7, i1, at(6, C), r2At(6, C))).toEqual(moved);
    expect(await save(v7, i1, at(7, C), r2At(7, C))).toEqual(moved);
    expect(await now(vm)).toMatchObject({
      head_generation: 7,
      head_snapshot: B,
    });
  });

  test("nothing changed: still a save, of no bytes; it clears the last error", async () => {
    const { v, vm, i1 } = await saved();
    expect(await recordCloudVolumeSaveFailure(v.id, i1, "no space")).toBe(true);
    expect(await now(vm)).toMatchObject({
      error: "no space",
      last_push_error_at: expect.any(Date),
      head_generation: 5,
    });
    await getPool().query(
      "UPDATE compute_cloud_volumes SET last_push_at='2020-01-01' WHERE id=$1",
      [v.id],
    );
    expect(await save(v, i1, at(5, A), r2At(5, A))).toEqual({
      kind: "saved",
      unchanged: true,
    });
    const after = await now(vm);
    expect(after).toMatchObject({
      error: null,
      last_push_bytes: 0,
      pushed_bytes_since_measured: 10,
    });
    expect(after.last_push_at!.getFullYear()).toBeGreaterThan(2020);
  });

  test("a real save ends 'emptied'", async () => {
    const { v, vm, i1 } = await saved();
    await recordCloudVolumeEmptied(v.id, i1);
    expect((await save(v, i1, at(7, B), r2At(7, B))).kind).toBe("saved");
    expect((await now(vm)).emptied_at).toBeNull();
  });

  test("only for the server that restored it, still at the moment of the write", async () => {
    const { v, vm, i1 } = await saved();
    const refused = { kind: "not-saved", reason: "not-restored" };
    const readHead = jest.fn(async () => r2At(6, B));
    expect(await save(v, instance(vm, 2), at(6, B), readHead)).toEqual(refused);
    expect(readHead).not.toHaveBeenCalled();
    // while the hub reads HEAD, the server is replaced, or lets go
    for (const change of [
      () => setVm(vm, "instance_generation=2"),
      () => releaseCloudVolumeInstance(i1),
    ]) {
      const before = await now(vm);
      expect(
        await save(v, i1, at(6, B), async () => {
          await change();
          return r2At(6, B);
        }),
      ).toEqual(refused);
      expect(await now(vm)).toMatchObject({
        head_generation: 5,
        last_push_at: before.last_push_at,
      });
      expect(await recordCloudVolumeSaveFailure(v.id, i1, "x")).toBe(false);
      expect(await recordCloudVolumeEmptied(v.id, i1)).toBe(false);
      await setVm(vm, "instance_generation=1");
    }
    expect((await now(vm)).error).toBeNull();
  });
});

test("a server lets go only of its own hold, also once it was replaced", async () => {
  const { vm, i1 } = await saved();
  await setVm(vm, "instance_generation=2");
  expect(await releaseCloudVolumeInstance(instance(vm, 2))).toBe(false);
  expect((await now(vm)).restored_instance).toBe(i1);
  expect(await releaseCloudVolumeInstance(i1)).toBe(true);
  const after = await now(vm);
  expect(after).toMatchObject({
    restored_instance: null,
    released_instance: i1,
    last_restored_instance: i1,
  });
  expect(serverMaySaveCloudVolume(after, i1)).toBe(false);
  expect(serverMaySaveCloudVolume(after, "")).toBe(false);
  expect(await releaseCloudVolumeInstance(i1)).toBe(false);
  expect((await now(vm)).head_generation).toBe(5);
});

test("a worker that lost its lease writes nothing, whatever it records", async () => {
  const { v, vm, i1 } = await saved();
  const fresh = await makeVm();
  const created = await ensure(fresh.id);
  const none = await makeVm();
  const lease = async (locked_by: string) => {
    const id = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
         (id, resource_kind, resource_id, action, state, locked_by, locked_at,
          attempt, idempotency_key, created_at)
       VALUES ($1, 'vm', $2, 'save', 'in_progress', $3, NOW(), 1, $4,
               NOW())`,
      [id, vm, locked_by, id],
    );
    return { id, worker_id: "me", attempt: 1 };
  };
  const writes: [string, () => Promise<unknown>][] = [
    ["ensure", () => ensure(none.id)],
    [
      "initialized",
      () => recordCloudVolumeInitialized(created.id, instance(fresh.id), NONE),
    ],
    [
      "restore",
      () =>
        recordCloudVolumeRestore({
          id: v.id,
          instance: i1,
          r2: r2At(5, A),
          restored: at(5, A),
        }),
    ],
    ["restore failed", () => recordCloudVolumeRestoreFailure(v.id, i1, "x")],
    ["save starts", () => startCloudVolumeSave(v.id, i1)],
    ["save", () => save(v, i1, at(6, B), r2At(6, B))],
    ["save failed", () => recordCloudVolumeSaveFailure(v.id, i1, "x")],
    ["emptied", () => recordCloudVolumeEmptied(v.id, i1)],
    ["release", () => releaseCloudVolumeInstance(i1)],
  ];
  const before = [await raw(v.id), await raw(created.id)];
  for (const [name, write] of writes) {
    const lost = runWithComputeWorkLease(await lease("another"), write);
    await expect(lost.then(() => name)).rejects.toThrow(
      ComputeWorkLeaseLostError,
    );
  }
  expect([await raw(v.id), await raw(created.id)]).toEqual(before);
  expect(await getVmCloudVolume(none.id)).toBeUndefined();
  // (control) with the lease, each of them writes
  for (const [, write] of writes) {
    await runWithComputeWorkLease(await lease("me"), write);
  }
  expect(await getVmCloudVolume(none.id)).toBeDefined();
  expect((await now(fresh.id)).state).toBe("ready");
  expect(await now(vm)).toMatchObject({
    head_generation: 6,
    restored_instance: null,
  });
});

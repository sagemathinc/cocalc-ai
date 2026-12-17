/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restore and push against real PostgreSQL (the volume rules are SQL), a
// fake VM shell that plays sb-cloud and the secrets writer, and a stub R2
// mint. Opt-in like the other real-Postgres tests.

import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const database = process.env.COCALC_TEST_MANAGED_POSTGRES_DB;
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_run_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;
const mockMints: { volume_id: string; reason: string }[] = [];

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 5),
  ),
);
jest.mock("./credentials", () => {
  const actual = jest.requireActual("./credentials");
  return {
    ...actual,
    mintCloudVolumeCredentials: async (opts: any) => {
      mockMints.push({ volume_id: opts.volume_id, reason: opts.reason });
      return {
        access_key_id: `ak-${mockMints.length}`,
        secret_access_key: "SECRET",
        session_token: "TOKEN",
        expires_in_seconds: 10800,
        prefixes: actual.cloudVolumePrefixes(opts.volume_id),
        expires_at: new Date(Date.now() + 10800_000),
        credential_id: `cred-${mockMints.length}`,
      };
    },
    retireCloudVolumeCredentials: () => undefined,
  };
});

import {
  pushCloudVolume,
  removeCloudVolumeSecrets,
  restoreCloudVolume,
  type CloudHomeContext,
  type VmShell,
} from "./run";
import { clearCloudVolumeInstances, getVmCloudVolume } from "./volumes";

/** a well-formed (64 hex) snapshot id for generation n */
const snap = (n: number) => n.toString(16).padStart(64, "0");

/** A VM with sb-cloud, talking to a fake R2: HEAD per volume name. */
class FakeVm implements VmShell {
  commands: string[] = [];
  remote: Map<string, { generation: number; snapshot: string }>;
  pushResult: "ok" | "stale" | "error" | "unchanged" = "ok";
  secretsRefused = false;
  scrubs = 0;
  secrets = new Map<string, any>();
  constructor(
    remote = new Map<string, { generation: number; snapshot: string }>(),
  ) {
    this.remote = remote;
  }
  async run(command: string, opts: { stdin?: string } = {}) {
    this.commands.push(command);
    const done = (code: number, head?: any, bytes = 0) => ({
      exit_code: code,
      stdout: JSON.stringify({ head }),
      stderr: `${JSON.stringify({ phase: "done", exit_code: code, bytes, head })}\n`,
    });
    if (command.startsWith("python3 -I -c")) {
      const [action, , role] = command.split(" ").slice(-3);
      if (action === "write") {
        if (this.secretsRefused) {
          return {
            exit_code: 1,
            stdout: '{"ok": false, "error": "sb-cloud: mode 755, not 700"}',
            stderr: "",
          };
        }
        this.secrets.set(role, JSON.parse(opts.stdin ?? "{}"));
      } else {
        this.secrets.delete(role);
      }
      return { exit_code: 0, stdout: '{"ok": true}', stderr: "" };
    }
    if (command.includes("mv "))
      return { exit_code: 0, stdout: "", stderr: "" };
    if (command.includes("ssh-host-keys")) {
      this.scrubs++;
      return { exit_code: 0, stdout: "", stderr: "" };
    }
    const name = /SBCLOUD_NAME='([^']+)'/.exec(command)![1];
    const op = / \/usr\/local\/bin\/sb-cloud (\w+)/.exec(command)![1];
    expect(command).not.toContain("--force");
    const head = this.remote.get(name);
    switch (op) {
      case "init":
        return done(0);
      case "pull":
        return head ? done(0, head) : done(5);
      case "push": {
        if (this.pushResult === "stale") return done(3, head);
        if (this.pushResult === "unchanged") return done(0, head);
        if (this.pushResult === "error") {
          return { exit_code: 1, stdout: "{}", stderr: "network unreachable" };
        }
        const next = {
          generation: (head?.generation ?? 0) + 1,
          snapshot: snap((head?.generation ?? 0) + 1),
        };
        this.remote.set(name, next);
        return done(0, next, 12345);
      }
    }
    throw new Error(`unexpected command ${op}`);
  }
}

describePostgres("cloud /home restore and push (real PostgreSQL)", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({
      database,
      max: 4,
      options: `-c search_path=${schema} -c statement_timeout=15000`,
    });
    await pool.query(`
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, owner_account_id uuid,
        owning_bay_id varchar(64), role varchar(16), bucket text,
        password_encrypted text, state varchar(16), head_snapshot text,
        head_generation bigint, restored_instance text,
        last_restore_at timestamp, last_push_at timestamp,
        last_push_bytes bigint, last_push_ms bigint,
        last_push_error_at timestamp, error text, created_at timestamp,
        updated_at timestamp);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
    `);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  function context(shell: VmShell, instance: string, vm_id: string) {
    const ctx: CloudHomeContext = {
      vm: {
        id: vm_id,
        owner_account_id: randomUUID(),
        owning_bay_id: "bay-0",
        instance,
      },
      r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
      bucket: "vm-home",
      shell,
    };
    return ctx;
  }

  const sbOps = (vm: FakeVm) =>
    vm.commands
      .map((c) => / \/usr\/local\/bin\/sb-cloud (\w+)/.exec(c)?.[1])
      .filter(Boolean);

  test("first start, saves, restart on a new instance, saves again", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, "i1", vm_id);

    expect(await restoreCloudVolume(ctx1, "home")).toEqual({ ok: true });
    // a new volume: created, nothing to pull
    expect(sbOps(vm1)).toEqual(["init"]);
    const secrets = vm1.secrets.get("home");
    expect(secrets.creds).toContain("secret_access_key=SECRET");
    expect(secrets.password).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(await pushCloudVolume(ctx1, "home", "refresh")).toMatchObject({
      ok: true,
    });
    expect(await pushCloudVolume(ctx1, "home", "stop")).toMatchObject({
      ok: true,
    });
    // host keys are scrubbed after the restore and before each push
    expect(vm1.scrubs).toBe(3);
    let row = (await getVmCloudVolume(vm_id, "home"))!;
    expect(row).toMatchObject({
      head_generation: 2,
      head_snapshot: snap(2),
      last_push_bytes: 12345,
      last_push_error_at: null,
      error: null,
    });
    // how long the save took is recorded with it
    expect(row.last_push_ms).toEqual(expect.any(Number));
    expect(row.last_push_ms).toBeGreaterThanOrEqual(0);
    expect(await removeCloudVolumeSecrets(ctx1, row)).toBe(true);
    expect(vm1.secrets.has("home")).toBe(false);

    // stop: the server is deleted; a new instance starts
    await clearCloudVolumeInstances(vm_id);
    const vm2 = new FakeVm(remote);
    const ctx2 = context(vm2, "i2", vm_id);
    ctx2.vm.owner_account_id = ctx1.vm.owner_account_id;
    // it may not save before its own restore: not even a command runs
    expect(await pushCloudVolume(ctx2, "home", "refresh")).toMatchObject({
      ok: false,
      reason: "not-restored",
    });
    expect(vm2.commands).toEqual([]);
    expect(await restoreCloudVolume(ctx2, "home")).toEqual({ ok: true });
    expect(sbOps(vm2)).toEqual(["pull"]);
    expect(await pushCloudVolume(ctx2, "home", "refresh")).toMatchObject({
      ok: true,
    });
    row = (await getVmCloudVolume(vm_id, "home"))!;
    expect(row.head_generation).toBe(3);
    // the old instance can't save any more
    expect(await pushCloudVolume(ctx1, "home", "refresh")).toMatchObject({
      ok: false,
      reason: "not-restored",
    });
  });

  test("a rolled-back HEAD in R2 is not used, and nothing is saved over it", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, "i1", vm_id);
    await restoreCloudVolume(ctx1, "home");
    await pushCloudVolume(ctx1, "home", "refresh");
    await pushCloudVolume(ctx1, "home", "refresh");
    await clearCloudVolumeInstances(vm_id);
    const row = (await getVmCloudVolume(vm_id, "home"))!;
    remote.set(row.id, { generation: 1, snapshot: snap(1) });

    const vm2 = new FakeVm(remote);
    const ctx2 = context(vm2, "i2", vm_id);
    expect(await restoreCloudVolume(ctx2, "home")).toMatchObject({
      ok: false,
      reason: "head-behind",
    });
    expect(await pushCloudVolume(ctx2, "home", "refresh")).toMatchObject({
      ok: false,
      reason: "not-restored",
    });
    expect(sbOps(vm2)).toEqual(["pull"]);
    expect((await getVmCloudVolume(vm_id, "home"))!.error).toMatch(
      /older than the last confirmed save/,
    );
  });

  test("a stale push (someone else saved) is reported, never retried over", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    const ctx = context(vm, "i1", vm_id);
    await restoreCloudVolume(ctx, "home");
    await pushCloudVolume(ctx, "home", "refresh");
    vm.pushResult = "stale";
    expect(await pushCloudVolume(ctx, "home", "stop")).toMatchObject({
      ok: false,
      reason: "stale",
    });
    const row = (await getVmCloudVolume(vm_id, "home"))!;
    expect(row.head_generation).toBe(1);
    expect(row.error).toMatch(/someone else saved/);
    // a failed save is timed, and the last successful one is kept
    expect(row.last_push_error_at).toBeInstanceOf(Date);
    expect(row.last_push_at).toBeInstanceOf(Date);
    vm.pushResult = "error";
    expect(await pushCloudVolume(ctx, "home", "stop")).toMatchObject({
      ok: false,
      reason: "error",
      message: "network unreachable",
    });
    // a save with nothing new is a successful save that added nothing
    vm.pushResult = "unchanged";
    expect(await pushCloudVolume(ctx, "home", "refresh")).toMatchObject({
      ok: true,
      unchanged: true,
    });
    const after = (await getVmCloudVolume(vm_id, "home"))!;
    expect(after).toMatchObject({
      head_generation: 1,
      last_push_bytes: 0,
      error: null,
    });
    expect(after.last_push_at!.valueOf()).toBeGreaterThanOrEqual(
      row.last_push_at!.valueOf(),
    );
  });

  test("if the VM refuses the secrets directory, sb-cloud never runs", async () => {
    const vm = new FakeVm();
    vm.secretsRefused = true;
    const ctx = context(vm, "i1", randomUUID());
    const result = await restoreCloudVolume(ctx, "home");
    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect((result as any).message).toMatch(/mode 755, not 700/);
    expect(sbOps(vm)).toEqual([]);
  });

  test("checkpoints are moved into place only after a complete pull", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, "i1", vm_id);
    await restoreCloudVolume(ctx1, "ckpt");
    await pushCloudVolume(ctx1, "ckpt", "refresh");
    await clearCloudVolumeInstances(vm_id);
    const vm2 = new FakeVm(remote);
    expect(await restoreCloudVolume(context(vm2, "i2", vm_id), "ckpt")).toEqual(
      { ok: true },
    );
    const pull = vm2.commands.findIndex((c) => c.includes("sb-cloud pull"));
    const move = vm2.commands.findIndex((c) => c.includes("mv "));
    expect(pull).toBeGreaterThan(-1);
    expect(move).toBeGreaterThan(pull);
    expect(vm2.commands[pull]).toContain(".ckpt-restoring");
  });
});

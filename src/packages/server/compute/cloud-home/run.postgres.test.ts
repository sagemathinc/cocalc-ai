/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restore and push against real PostgreSQL (the volume rules are SQL), a
// fake VM shell that plays sb-cloud and the secrets writer, and a stub R2
// mint. Opt-in like the other real-Postgres tests.

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// (CI: a throwaway server where the image has PostgreSQL)
const database = managedPostgresTestDatabase("cloud_home_run_test");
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
// R2's HEAD as the hub reads it: the fake R2 of the test's latest VM
let mockR2: Map<string, { generation: number; snapshot: string }> | undefined;
let mockHubHeadUnknown = false;
jest.mock("./hub-head", () => ({
  readCloudVolumeHeadOnHub: async (volume: { id: string }) => {
    if (mockHubHeadUnknown) return { kind: "unknown" };
    const head = mockR2?.get(volume.id);
    return head ? { kind: "head", ...head } : { kind: "none" };
  },
}));

jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
    bucketPrefix: "site",
  }),
}));
// the test's stand-in sb-cloud binary ("#!/bin/sh\n", below) is the pinned one
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    managed_vm_home_sb_cloud_sha256: require("node:crypto")
      .createHash("sha256")
      .update("#!/bin/sh\n")
      .digest("hex"),
  }),
}));

// no network in tests: the parent key's scope reads as unreadable (no
// known missing grant)
global.fetch = (async () => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bucketEvents,
  bucketResourceId,
  loadBucketStatuses,
  recordBucketEvents,
  saveBucketStatuses,
  usableVmHomeRegions,
  vmHomePlacement,
  type VmHomeBucketStatus,
} from "./buckets";
import {
  CloudHomeRestoreError,
  CloudHomeStopError,
  saveCloudHomeBeforeStop,
  saveCloudHomeNow,
  startCloudHome,
} from "./lifecycle";
import {
  pushCloudVolume,
  removeCloudVolumeSecrets,
  restoreCloudVolume,
  type CloudHomeContext,
  type VmShell,
} from "./run";
import {
  blockCloudHomeFinalSave,
  getVmCloudVolume,
  releaseCloudVolumeInstance,
  requestCloudHomeDiscard,
  requestCloudHomeSave,
} from "./volumes";

/** a well-formed (64 hex) snapshot id for generation n */
const snap = (n: number) => n.toString(16).padStart(64, "0");

/** A VM with sb-cloud, talking to a fake R2: HEAD per volume name. */
class FakeVm implements VmShell {
  commands: string[] = [];
  /** the sb-cloud operations that ran */
  ops: string[] = [];
  remote: Map<string, { generation: number; snapshot: string }>;
  pushResult:
    | "ok"
    | "stale"
    | "error"
    | "unchanged"
    | "other-snapshot"
    | "head-problem"
    | "denied" = "ok";
  /** `status --json` (the HEAD in R2): ok, failing, or not parseable */
  headStatus: "ok" | "error" | "garbled" = "ok";
  /** pulls that fail (interrupted) before one succeeds */
  pullFailures = 0;
  secretsRefused = false;
  /** a checkpoint is being written (the periodic save's check) */
  checkpointWriting = false;
  /** when the user's keys were revoked and processes stopped */
  quiescedAt?: number;
  scrubs = 0;
  secrets = new Map<string, any>();
  /** a systemd VM whose logind (RemoveIPC=yes) deletes the user's /dev/shm
   * files after each SSH session (every command is one) */
  removeIpcAfterSession = false;
  constructor(
    remote = new Map<string, { generation: number; snapshot: string }>(),
  ) {
    this.remote = remote;
    mockR2 = remote;
  }
  async run(command: string, opts: { stdin?: string } = {}) {
    this.commands.push(command);
    try {
      return await this.session(command, opts);
    } finally {
      if (this.removeIpcAfterSession) this.secrets.clear();
    }
  }

  private async session(command: string, opts: { stdin?: string } = {}) {
    // the secrets writer, then (in the same shell) the command it guards
    const guarded = / \|\| exit 97; (.*)$/s.exec(command);
    if (guarded && command.startsWith("python3 -I -c")) {
      const writer = command.slice(0, guarded.index);
      const written = await this.session(writer, opts);
      if (written.exit_code !== 0) return { ...written, exit_code: 97 };
      return await this.session(guarded[1], {});
    }
    // as sb-cloud: the --json object on stdout (a push's new data in
    // summary.data_added), progress lines on stderr (the final one carries
    // the bytes transferred, which is not what the push added)
    const done = (code: number, head?: any, bytes = 0, added?: number) => ({
      exit_code: code,
      stdout: JSON.stringify(
        added == null ? { head } : { head, summary: { data_added: added } },
      ),
      stderr: `${JSON.stringify({ phase: "done", exit_code: code, bytes, head })}\n`,
    });
    if (command.includes("/etc/ssh/authorized_keys.d/user")) {
      this.quiescedAt = this.commands.length;
      return { exit_code: 0, stdout: "", stderr: "" };
    }
    if (command.includes(".cocalc-checkpoint-writing")) {
      return {
        exit_code: this.checkpointWriting ? 0 : 1,
        stdout: "",
        stderr: "",
      };
    }
    if (
      command.includes("sha256sum") ||
      command.includes("install -d -m 0700")
    ) {
      return { exit_code: 0, stdout: "", stderr: "" };
    }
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
    const role = /SBCLOUD_CREDS=\/dev\/shm\/sb-cloud\/(\w+)\/creds/.exec(
      command,
    )![1];
    this.ops.push(op);
    if (!this.secrets.get(role)?.creds || !this.secrets.get(role)?.password) {
      return {
        exit_code: 1,
        stdout: "",
        stderr: `sb-cloud: can't read the credential file /dev/shm/sb-cloud/${role}/creds: No such file or directory (os error 2)`,
      };
    }
    const head = this.remote.get(name);
    switch (op) {
      case "init":
        return done(0);
      case "status":
        if (this.headStatus === "error") {
          return { exit_code: 1, stdout: "", stderr: "R2 unreachable" };
        }
        if (this.headStatus === "garbled") {
          return { exit_code: 0, stdout: '{"head": {"x": 1}}', stderr: "" };
        }
        return {
          exit_code: 0,
          stdout: JSON.stringify({ head: head ?? null }),
          stderr: "",
        };
      case "pull":
        if (this.pullFailures > 0) {
          this.pullFailures--;
          return { exit_code: 1, stdout: "{}", stderr: "connection reset" };
        }
        // (sb-cloud: "nothing pushed yet" for a volume without HEAD)
        return head
          ? done(0, head)
          : { exit_code: 1, stdout: "{}", stderr: "nothing pushed yet" };
      case "push": {
        if (this.pushResult === "stale") return done(3, head);
        if (this.pushResult === "unchanged") return done(0, head, 0, 0);
        if (this.pushResult === "head-problem") return done(5);
        if (this.pushResult === "other-snapshot") {
          return done(0, { ...head, snapshot: snap(999) }, 0, 0);
        }
        if (this.pushResult === "error") {
          return { exit_code: 1, stdout: "{}", stderr: "network unreachable" };
        }
        if (this.pushResult === "denied") {
          return {
            exit_code: 1,
            stdout: "{}",
            stderr: "PUT HEAD: 403 AccessDenied",
          };
        }
        const next = {
          generation: (head?.generation ?? 0) + 1,
          snapshot: snap((head?.generation ?? 0) + 1),
        };
        this.remote.set(name, next);
        // 12345 bytes sent, of which 6789 were new data
        return done(0, next, 12345, 6789);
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
        owning_bay_id varchar(64), role varchar(16), bucket text, region varchar(16),
        password_encrypted text, state varchar(16), head_snapshot text,
        head_generation bigint, restored_instance text,
        last_restore_at timestamp, last_push_at timestamp,
        last_push_bytes bigint, last_push_ms bigint,
        last_push_error_at timestamp, error text, created_at timestamp,
        updated_at timestamp, last_restored_instance text,
        released_instance text, restore_failed_instance text,
        restore_failed_at timestamp, restore_failures integer,
        stop_instance text, stop_requested_at timestamp,
        stop_attempt_at timestamp, stop_blocked varchar(16),
        discard_requested_at timestamp, discard_requested_by uuid,
        push_skipped_since timestamp, repair_required_at timestamp, repair_revision bigint NOT NULL DEFAULT 0, repair_episode_id uuid, stop_blocked_episode_id uuid, restore_failed_episode_id uuid, save_outcomes jsonb, stored_bytes bigint,
        pushed_bytes_since_measured bigint, save_request_seq bigint,
        save_done_seq bigint, save_done_ok boolean,
        retention_running_until timestamp);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_cloud_home_buckets(region varchar(16) PRIMARY KEY,
        bucket text, location text, location_verified boolean,
        config_ok boolean, problems jsonb, checked_at timestamp,
        verified_at timestamp, account_id text);
      -- enam and weur verified; wnam's location isn't the one requested
      INSERT INTO compute_cloud_home_buckets VALUES
        ('enam', 'site-vmhome-enam', 'enam', true, true, '[]', NOW(), NOW(), 'acct'),
        ('weur', 'site-vmhome-weur', 'weur', true, true, '[]', NOW(), NOW(), 'acct'),
        ('wnam', 'site-vmhome-wnam', 'enam', false, true,
         '["R2 reports location enam"]', NOW(), NULL, 'acct');
      CREATE TABLE compute_vms(id uuid PRIMARY KEY,
        instance_generation bigint, deleted_at timestamp,
        desired_state text DEFAULT 'running', metadata jsonb DEFAULT '{}',
        owner_account_id uuid);
      CREATE TABLE accounts(account_id uuid PRIMARY KEY, deleted boolean);
      CREATE TABLE compute_vm_instances(vm_id uuid, generation bigint,
        created_at timestamp, ready_at timestamp, stopped_at timestamp,
        deleted_at timestamp, PRIMARY KEY (vm_id, generation));
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
    `);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  /** the VM's instance `g` (made its current one) */
  async function instance(vm_id: string, g: number) {
    await pool.query(
      `INSERT INTO compute_vms(id, instance_generation) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET instance_generation = $2`,
      [vm_id, g],
    );
    return `${vm_id}:g${g}`;
  }

  function context(shell: VmShell, instance: string, vm_id: string) {
    const ctx: CloudHomeContext = {
      vm: {
        id: vm_id,
        owner_account_id: randomUUID(),
        owning_bay_id: "bay-0",
        instance,
      },
      r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
      placement: async () => ({ bucket: "vm-home", region: "enam" }),
      shell,
    };
    return ctx;
  }

  const sbOps = (vm: FakeVm) => vm.ops;

  test("first start, saves, restart on a new instance, saves again", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);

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
      // what the push added (its summary), not the bytes it sent
      last_push_bytes: 6789,
      last_push_error_at: null,
      error: null,
    });
    // how long the save took is recorded with it
    expect(row.last_push_ms).toEqual(expect.any(Number));
    expect(row.last_push_ms).toBeGreaterThanOrEqual(0);
    expect(await removeCloudVolumeSecrets(ctx1, row)).toBe(true);
    expect(vm1.secrets.has("home")).toBe(false);

    // stop: the server is deleted; a new instance starts
    await releaseCloudVolumeInstance(vm_id, ctx1.vm.instance);
    const vm2 = new FakeVm(remote);
    const ctx2 = context(vm2, await instance(vm_id, 2), vm_id);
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

  test("a save waits while a hub retention run holds the volume (#1183 interim): no command runs, nothing recorded", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    expect(await restoreCloudVolume(ctx, "home")).toEqual({ ok: true });
    const volume = (await getVmCloudVolume(vm_id, "home"))!;
    await pool.query(
      "UPDATE compute_cloud_volumes SET retention_running_until=NOW() + interval '1 hour' WHERE id=$1",
      [volume.id],
    );
    const before = vm.commands.length;
    for (const reason of ["refresh", "stop"] as const) {
      expect(await pushCloudVolume(ctx, "home", reason)).toMatchObject({
        ok: false,
        reason: "error",
        message: expect.stringContaining("retried after it"),
      });
    }
    expect(vm.commands.length).toBe(before);
    expect((await getVmCloudVolume(vm_id, "home"))!).toMatchObject({
      head_generation: volume.head_generation,
      last_push_error_at: null,
    });
    // an expired hold (a hub that died mid-run) doesn't block saves
    await pool.query(
      "UPDATE compute_cloud_volumes SET retention_running_until=NOW() - interval '1 second' WHERE id=$1",
      [volume.id],
    );
    expect(await pushCloudVolume(ctx, "home", "refresh")).toMatchObject({
      ok: true,
    });
  });

  test("secrets deleted between sessions (logind RemoveIPC) don't break periodic saves", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    vm.removeIpcAfterSession = true;
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    expect(await restoreCloudVolume(ctx, "home")).toEqual({ ok: true });
    // the restore's session ended: /dev/shm is empty again
    expect(vm.secrets.size).toBe(0);
    const volume = (await getVmCloudVolume(vm_id, "home"))!;
    const mintsBefore = mockMints.filter((m) => m.volume_id === volume.id);
    // periodic saves (reusing the credential) and a save at stop all work:
    // every sb-cloud run writes the secrets first, in its own session
    for (let i = 0; i < 3; i++) {
      expect(await pushCloudVolume(ctx, "home", "refresh")).toMatchObject({
        ok: true,
      });
      expect(vm.secrets.size).toBe(0);
    }
    expect(mockMints.filter((m) => m.volume_id === volume.id).length).toBe(
      mintsBefore.length,
    );
    expect(await pushCloudVolume(ctx, "home", "stop")).toMatchObject({
      ok: true,
    });
    expect((await getVmCloudVolume(vm_id, "home"))!.head_generation).toBe(4);
    // every sb-cloud command is guarded by the writer
    for (const c of vm.commands.filter((c) => c.includes("bin/sb-cloud"))) {
      expect(c.startsWith("python3 -I -c")).toBe(true);
    }
  });

  test("restore and save outcomes are durable audit rows (ids only; periodic saves sampled)", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx, "home");
    const volume = (await getVmCloudVolume(vm_id, "home"))!;
    const events = async () =>
      (
        await pool.query(
          `SELECT resource_kind, owner_account_id, action, status, details
             FROM compute_resource_events WHERE resource_id=$1
            ORDER BY created_at, action`,
          [volume.id],
        )
      ).rows;
    // two periodic saves in a row: one event (sampled per 15 minutes)
    await pushCloudVolume(ctx, "home", "refresh");
    await pushCloudVolume(ctx, "home", "refresh");
    // a final save always counts, and so does a failed one
    await pushCloudVolume(ctx, "home", "stop");
    vm.pushResult = "error";
    await pushCloudVolume(ctx, "home", "stop");
    const rows = await events();
    expect(rows.map((r) => [r.action, r.status])).toEqual([
      ["cloud_home_restored", "success"],
      ["cloud_home_saved", "success"],
      ["cloud_home_saved", "success"],
      ["cloud_home_save_failed", "failure"],
    ]);
    for (const r of rows) {
      expect(r.resource_kind).toBe("cloud_volume");
      expect(r.owner_account_id).toBe(ctx.vm.owner_account_id);
      expect(r.details).toMatchObject({ vm_id, role: "home" });
    }
    expect(rows[0].details.trigger).toBe("restore");
    expect(rows[1].details).toMatchObject({
      trigger: "refresh",
      bytes_added: 6789,
      head_generation: 1,
    });
    expect(rows[3].details).toMatchObject({ trigger: "stop", reason: "error" });
    // never sb-cloud's text
    expect(JSON.stringify(rows)).not.toContain("network unreachable");
    expect(JSON.stringify(rows)).not.toContain("SECRET");
  });

  test("a rolled-back HEAD in R2 is not used, and nothing is saved over it", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx1, "home");
    await pushCloudVolume(ctx1, "home", "refresh");
    await pushCloudVolume(ctx1, "home", "refresh");
    await releaseCloudVolumeInstance(vm_id, ctx1.vm.instance);
    const row = (await getVmCloudVolume(vm_id, "home"))!;
    remote.set(row.id, { generation: 1, snapshot: snap(1) });

    const vm2 = new FakeVm(remote);
    const ctx2 = context(vm2, await instance(vm_id, 2), vm_id);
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
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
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
    const vm_id = randomUUID();
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    const result = await restoreCloudVolume(ctx, "home");
    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect((result as any).message).toMatch(/mode 755, not 700/);
    expect(sbOps(vm)).toEqual([]);
  });

  test("checkpoints are moved into place only after a complete pull", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx1, "ckpt");
    await pushCloudVolume(ctx1, "ckpt", "refresh");
    await releaseCloudVolumeInstance(vm_id, ctx1.vm.instance);
    const vm2 = new FakeVm(remote);
    expect(
      await restoreCloudVolume(
        context(vm2, await instance(vm_id, 2), vm_id),
        "ckpt",
      ),
    ).toEqual({ ok: true });
    const pull = vm2.commands.findIndex((c) => c.includes("sb-cloud pull"));
    const move = vm2.commands.findIndex((c) => c.includes("mv "));
    expect(pull).toBeGreaterThan(-1);
    expect(move).toBeGreaterThan(pull);
    expect(vm2.commands[pull]).toContain(".ckpt-restoring");
  });

  test("a lost record of the first save: the HEAD in R2 is pulled, not an empty /home", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);
    expect(await restoreCloudVolume(ctx1, "home")).toEqual({ ok: true });
    const row = (await getVmCloudVolume(vm_id, "home"))!;
    // the first push committed in R2, then the VM was preempted before the
    // hub recorded it: the hub still has no generation
    remote.set(row.id, { generation: 1, snapshot: snap(1) });
    expect((await getVmCloudVolume(vm_id, "home"))!.head_generation).toBeNull();

    const vm2 = new FakeVm(remote);
    const ctx2 = context(vm2, await instance(vm_id, 2), vm_id);
    expect(await restoreCloudVolume(ctx2, "home")).toEqual({ ok: true });
    expect(sbOps(vm2)).toEqual(["status", "pull"]);
    expect((await getVmCloudVolume(vm_id, "home"))!).toMatchObject({
      head_generation: 1,
      head_snapshot: snap(1),
      restored_instance: ctx2.vm.instance,
    });
  });

  test("an initialized volume whose R2 HEAD can't be read is not restored as empty", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx1, "home");
    await releaseCloudVolumeInstance(vm_id, ctx1.vm.instance);
    for (const headStatus of ["error", "garbled"] as const) {
      const vm2 = new FakeVm(remote);
      vm2.headStatus = headStatus;
      const ctx2 = context(vm2, await instance(vm_id, 2), vm_id);
      expect(await restoreCloudVolume(ctx2, "home")).toMatchObject({
        ok: false,
      });
      expect(sbOps(vm2)).toEqual(["status"]);
      const row = (await getVmCloudVolume(vm_id, "home"))!;
      expect(row.restored_instance).toBeNull();
      expect(row.error).toBeTruthy();
    }
    // R2 says explicitly there is no HEAD: an empty /home is right
    const vm3 = new FakeVm(remote);
    const ctx3 = context(vm3, await instance(vm_id, 3), vm_id);
    expect(await restoreCloudVolume(ctx3, "home")).toEqual({ ok: true });
    expect(sbOps(vm3)).toEqual(["status"]);
  });

  test("an interrupted pull is retried on the same disk, and only then may it push", async () => {
    const vm_id = randomUUID();
    const remote = new Map();
    const vm1 = new FakeVm(remote);
    const ctx1 = context(vm1, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx1, "home");
    await pushCloudVolume(ctx1, "home", "stop");
    await releaseCloudVolumeInstance(vm_id, ctx1.vm.instance);

    const vm2 = new FakeVm(remote);
    vm2.pullFailures = 1;
    const ctx2 = context(vm2, await instance(vm_id, 2), vm_id);
    expect(await restoreCloudVolume(ctx2, "home")).toMatchObject({
      ok: false,
      reason: "error",
    });
    expect(await pushCloudVolume(ctx2, "home", "refresh")).toMatchObject({
      ok: false,
      reason: "not-restored",
    });
    // the same server (same disk) tries again
    expect(await restoreCloudVolume(ctx2, "home")).toEqual({ ok: true });
    expect(sbOps(vm2)).toEqual(["pull", "pull"]);
    expect(await pushCloudVolume(ctx2, "home", "refresh")).toMatchObject({
      ok: true,
    });
    expect((await getVmCloudVolume(vm_id, "home"))!.head_generation).toBe(2);
  });

  test("'nothing new' is a save only at exactly the confirmed HEAD", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    await restoreCloudVolume(ctx, "home");
    await pushCloudVolume(ctx, "home", "refresh");
    const before = (await getVmCloudVolume(vm_id, "home"))!;
    // same generation, another snapshot
    vm.pushResult = "other-snapshot";
    expect(await pushCloudVolume(ctx, "home", "refresh")).toMatchObject({
      ok: false,
      reason: "error",
    });
    let row = (await getVmCloudVolume(vm_id, "home"))!;
    expect(row.last_push_at).toEqual(before.last_push_at);
    expect(row.last_push_error_at).toBeInstanceOf(Date);
    // the instance's hold is released during the push: its guarded record
    // changes nothing, and the push is not a save
    vm.pushResult = "unchanged";
    const run = vm.run.bind(vm);
    vm.run = async (command: string, opts?: any) => {
      const result = await run(command, opts);
      if (command.includes("sb-cloud push")) {
        await releaseCloudVolumeInstance(vm_id, ctx.vm.instance);
      }
      return result;
    };
    expect(await pushCloudVolume(ctx, "home", "stop")).toMatchObject({
      ok: false,
      reason: "not-restored",
    });
    row = (await getVmCloudVolume(vm_id, "home"))!;
    expect(row.last_push_at).toEqual(before.last_push_at);
  });

  test("periodic saves reuse a fresh credential; a start and a stop always mint", async () => {
    const vm_id = randomUUID();
    const vm = new FakeVm();
    const ctx = context(vm, await instance(vm_id, 1), vm_id);
    const minted = async () => {
      const { id } = (await getVmCloudVolume(vm_id, "home"))!;
      return mockMints.filter((m) => m.volume_id === id).map((m) => m.reason);
    };
    await restoreCloudVolume(ctx, "home");
    await pushCloudVolume(ctx, "home", "refresh");
    await pushCloudVolume(ctx, "home", "refresh");
    expect(await minted()).toEqual(["start"]);
    // a save that failed for another reason (network) keeps the credential:
    // a VM whose saves keep failing doesn't get one minted for each
    vm.pushResult = "error";
    await pushCloudVolume(ctx, "home", "refresh");
    await pushCloudVolume(ctx, "home", "refresh");
    vm.pushResult = "ok";
    await pushCloudVolume(ctx, "home", "refresh");
    expect(await minted()).toEqual(["start"]);
    // one refused by R2 (the credential may be what failed): the next mints
    vm.pushResult = "denied";
    await pushCloudVolume(ctx, "home", "refresh");
    vm.pushResult = "ok";
    await pushCloudVolume(ctx, "home", "refresh");
    expect(await minted()).toEqual(["start", "refresh"]);
    await pushCloudVolume(ctx, "home", "stop");
    expect(await minted()).toEqual(["start", "refresh", "stop"]);
  });

  describe("the VM lifecycle (start, final save before stop, periodic save)", () => {
    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "sb-cloud-bin-"));
      process.env.COCALC_SB_CLOUD_BINARY = join(dir, "sb-cloud");
      writeFileSync(process.env.COCALC_SB_CLOUD_BINARY, "#!/bin/sh\n");
    });

    const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHub cocalc-controller";
    const target = { host: "203.0.113.9", user: "user", privateKeyPath: "/k" };

    /** a VM at instance generation g, its instance ready (or not) */
    async function lifecycleVm(
      opts: {
        g?: number;
        ready?: boolean;
        vm_id?: string;
        region?: string;
        metadata?: Record<string, unknown>;
      } = {},
    ) {
      const vm_id = opts.vm_id ?? randomUUID();
      const g = opts.g ?? 1;
      await instance(vm_id, g);
      await pool.query(
        `INSERT INTO compute_vm_instances(vm_id, generation, created_at, ready_at)
         VALUES ($1, $2, NOW() - interval '1 hour',
                 CASE WHEN $3 THEN NOW() ELSE NULL END)
         ON CONFLICT DO NOTHING`,
        [vm_id, g, opts.ready ?? true],
      );
      return {
        id: vm_id,
        owner_account_id: randomUUID(),
        owning_bay_id: "bay-0",
        instance_generation: g,
        region: opts.region ?? "us-east1",
        metadata: { cloud_home: true, ...opts.metadata },
        ready_at: null,
      };
    }

    describe("the bucket cache and events, through their real writers", () => {
      // (regions eeur and apac: the other tests' seed rows stay as they are)
      const st = (
        over: Partial<VmHomeBucketStatus> = {},
      ): VmHomeBucketStatus => ({
        region: "eeur",
        bucket: "site-vmhome-eeur",
        location: "eeur",
        location_verified: true,
        config_ok: true,
        problems: [],
        checked_at: new Date("2026-12-18T05:00:00Z"),
        account_id: "acct",
        ...over,
      });
      const TARGET = { prefix: "site", accountId: "acct" };
      // (a fixed clock, and the parent key reaching every bucket)
      const DEPS = {
        now: () => new Date("2026-12-18T07:00:00Z"),
        missingGrants: async () => new Set<string>(),
      };
      const row = async (region: string) =>
        (
          await pool.query(
            "SELECT bucket, verified_at FROM compute_cloud_home_buckets WHERE region=$1",
            [region],
          )
        ).rows[0];
      afterEach(async () => {
        await pool.query(
          "DELETE FROM compute_cloud_home_buckets WHERE region IN ('eeur','apac')",
        );
      });

      test("save, load and place: a verified bucket takes new volumes", async () => {
        await saveBucketStatuses([st()]);
        const loaded = (await loadBucketStatuses()).find(
          (s) => s.region === "eeur",
        );
        expect(loaded).toMatchObject({
          bucket: "site-vmhome-eeur",
          location: "eeur",
          location_verified: true,
          config_ok: true,
          problems: [],
        });
        expect(loaded!.checked_at.toISOString()).toBe(
          "2026-12-18T05:00:00.000Z",
        );
        expect(await usableVmHomeRegions(TARGET, DEPS)).toContain("eeur");
        expect(await vmHomePlacement(TARGET, "eeur", DEPS)).toEqual({
          bucket: "site-vmhome-eeur",
          region: "eeur",
        });
        expect((await row("eeur")).verified_at.toISOString()).toBe(
          "2026-12-18T05:00:00.000Z",
        );
      });

      test("usable, then not: no new volumes there; when last verified is kept", async () => {
        await saveBucketStatuses([st()]);
        await saveBucketStatuses([
          st({
            location: "weur",
            location_verified: false,
            problems: ["R2 reports location weur"],
            checked_at: new Date("2026-12-18T06:00:00Z"),
          }),
        ]);
        expect(await usableVmHomeRegions(TARGET, DEPS)).not.toContain("eeur");
        await expect(vmHomePlacement(TARGET, "eeur", DEPS)).rejects.toThrow(
          /Eastern Europe \(site-vmhome-eeur\) isn't ready: R2 reports location weur/,
        );
        expect((await row("eeur")).verified_at.toISOString()).toBe(
          "2026-12-18T05:00:00.000Z",
        );
      });

      test("a bucket of another name that fails gets no earlier verification", async () => {
        await saveBucketStatuses([st()]);
        await saveBucketStatuses([
          st({
            bucket: "other-vmhome-eeur",
            config_ok: false,
            problems: ["no lifecycle rule aborts incomplete multipart uploads"],
            checked_at: new Date("2026-12-18T06:00:00Z"),
          }),
        ]);
        expect(await row("eeur")).toEqual({
          bucket: "other-vmhome-eeur",
          verified_at: null,
        });
      });

      test("a bucket recreated under the same name that fails gets no earlier verification", async () => {
        await saveBucketStatuses([st()]);
        await saveBucketStatuses([
          st({
            created: true,
            config_ok: false,
            problems: ["R2 didn't say whether Sippy is off"],
            checked_at: new Date("2026-12-18T06:00:00Z"),
          }),
        ]);
        expect(await row("eeur")).toEqual({
          bucket: "site-vmhome-eeur",
          verified_at: null,
        });
        // (and one that passes is verified at its own check)
        await saveBucketStatuses([
          st({ created: true, checked_at: new Date("2026-12-18T06:30:00Z") }),
        ]);
        expect((await row("eeur")).verified_at.toISOString()).toBe(
          "2026-12-18T06:30:00.000Z",
        );
      });

      test("a result from another Cloudflare account doesn't count here", async () => {
        await saveBucketStatuses([st({ account_id: "other-account" })]);
        expect(await usableVmHomeRegions(TARGET, DEPS)).not.toContain("eeur");
        await expect(vmHomePlacement(TARGET, "eeur", DEPS)).rejects.toThrow(
          /another Cloudflare account/,
        );
        // checked again in this account, but failing: no earlier verification
        await saveBucketStatuses([
          st({
            config_ok: false,
            problems: ["R2 didn't say whether Sippy is off"],
            checked_at: new Date("2026-12-18T06:00:00Z"),
          }),
        ]);
        expect((await row("eeur")).verified_at).toBeNull();
      });

      test("events are appended as rows", async () => {
        const before = await saveAndCount();
        await recordBucketEvents(
          bucketEvents(
            [],
            [
              st({ created: true, jurisdiction: "default" }),
              st({
                region: "apac",
                bucket: "site-vmhome-apac",
                location: "enam",
                location_verified: false,
                problems: ["R2 reports location enam"],
              }),
            ],
          ),
        );
        const { rows } = await pool.query(
          `SELECT resource_kind, resource_id, action, old_state, new_state,
                  status, actor_kind, details
             FROM compute_resource_events
            WHERE resource_kind='cloud_home_bucket'
            ORDER BY action`,
        );
        expect(rows.length - before).toBe(3);
        const created = rows.find(
          (r) => r.action === "cloud_home_bucket_created",
        );
        expect(created).toMatchObject({
          resource_id: bucketResourceId("site-vmhome-eeur"),
          old_state: "unchecked",
          new_state: "created",
          status: "success",
          actor_kind: "system",
        });
        expect(created.details).toMatchObject({
          bucket: "site-vmhome-eeur",
          region_requested: "eeur",
          location_reported: "eeur",
          jurisdiction_reported: "default",
        });
        expect(
          rows.find((r) => r.action === "cloud_home_bucket_unusable"),
        ).toMatchObject({
          resource_id: bucketResourceId("site-vmhome-apac"),
          status: "failure",
          new_state: "unusable",
        });
      });

      async function saveAndCount() {
        const { rows } = await pool.query(
          "SELECT COUNT(*)::int AS n FROM compute_resource_events WHERE resource_kind='cloud_home_bucket'",
        );
        return rows[0].n;
      }
    });

    describe("where a new volume goes", () => {
      const homeRow = async (vm_id: string) =>
        (
          await pool.query(
            "SELECT bucket, region FROM compute_cloud_volumes WHERE vm_id=$1 AND role='home'",
            [vm_id],
          )
        ).rows[0];

      test("by default, the verified bucket of the region nearest the VM", async () => {
        const vm = await lifecycleVm({ region: "US-KS-2" });
        await startCloudHome(vm, target, new FakeVm());
        expect(await homeRow(vm.id)).toEqual({
          bucket: "site-vmhome-enam",
          region: "enam",
        });
      });

      test("the region chosen at creation overrides the default", async () => {
        const vm = await lifecycleVm({
          region: "us-central1",
          metadata: { cloud_home_region: "weur" },
        });
        await startCloudHome(vm, target, new FakeVm());
        expect(await homeRow(vm.id)).toEqual({
          bucket: "site-vmhome-weur",
          region: "weur",
        });
      });

      test("a region whose bucket isn't verified gets no volume", async () => {
        const vm = await lifecycleVm({ region: "us-west1" }); // wnam
        await expect(startCloudHome(vm, target, new FakeVm())).rejects.toThrow(
          /Western North America.*isn't ready/,
        );
        expect(await homeRow(vm.id)).toBeUndefined();
      });

      test("an existing volume keeps its recorded bucket, whatever changes later", async () => {
        const vm_id = randomUUID();
        const first = await lifecycleVm({ vm_id, region: "us-east1" });
        await startCloudHome(first, target, new FakeVm());
        expect(await homeRow(vm_id)).toEqual({
          bucket: "site-vmhome-enam",
          region: "enam",
        });
        // the VM moves, its chosen region changes, and enam's bucket stops
        // being usable: the next start still uses the recorded bucket
        await pool.query(
          "UPDATE compute_cloud_home_buckets SET config_ok=false WHERE region='enam'",
        );
        try {
          const second = await lifecycleVm({
            vm_id,
            g: 2,
            region: "europe-west4",
            metadata: { cloud_home_region: "weur" },
          });
          const shell = new FakeVm();
          await startCloudHome(second, target, shell);
          expect(await homeRow(vm_id)).toEqual({
            bucket: "site-vmhome-enam",
            region: "enam",
          });
        } finally {
          await pool.query(
            "UPDATE compute_cloud_home_buckets SET config_ok=true WHERE region='enam'",
          );
        }
      });
    });

    /** a ready VM whose /home was restored (and saved once) by its server */
    async function restoredVm() {
      const vm = await lifecycleVm();
      const shell = new FakeVm();
      await startCloudHome(vm, target, shell);
      await pushCloudVolume(
        context(shell, `${vm.id}:g1`, vm.id),
        "home",
        "refresh",
      );
      return { vm, shell };
    }

    async function stopError(p: Promise<unknown>) {
      try {
        await p;
      } catch (err) {
        expect(err).toBeInstanceOf(CloudHomeStopError);
        return err as CloudHomeStopError;
      }
      throw new Error("the final save resolved: the server would be deleted");
    }

    test("a confirmed save: users quiesced first, then pushed, then released", async () => {
      const { vm, shell } = await restoredVm();
      shell.commands = [];
      shell.ops = [];
      const result = await saveCloudHomeBeforeStop(vm, target, {
        controllerPublicKey: KEY,
        shell,
      });
      expect(result).toEqual({ outcome: "saved", roles: ["home"] });
      const push = shell.commands.findIndex((c) => c.includes("sb-cloud push"));
      expect(shell.quiescedAt).toBeDefined();
      expect(shell.quiescedAt!).toBeLessThan(push + 1);
      expect(shell.secrets.has("home")).toBe(false);
      const row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row).toMatchObject({
        restored_instance: null,
        released_instance: `${vm.id}:g1`,
      });
      // a retry after the server's deletion (released) has nothing to save
      expect(await saveCloudHomeBeforeStop(vm, undefined, { shell })).toEqual({
        outcome: "nothing",
        reason: "released",
      });
    });

    test("only home is saved at stop: another role's volume, even held for a repair, can't block or tag home", async () => {
      const { vm, shell } = await restoredVm();
      // (as if a ckpt volume were restored on this server and held)
      await pool.query(
        `INSERT INTO compute_cloud_volumes(id, vm_id, owner_account_id, owning_bay_id,
           role, bucket, state, restored_instance, repair_required_at,
           repair_episode_id, repair_revision)
         VALUES (gen_random_uuid(), $1, $2, 'bay-0', 'ckpt', 'test-bucket', 'ready',
           $3, NOW(), gen_random_uuid(), 1)`,
        [vm.id, randomUUID(), `${vm.id}:g1`],
      );
      shell.commands = [];
      shell.ops = [];
      const result = await saveCloudHomeBeforeStop(vm, target, {
        controllerPublicKey: KEY,
        shell,
      });
      expect(result).toEqual({ outcome: "saved", roles: ["home"] });
      expect(
        sbOps(shell).filter((op: any) => `${op}`.includes("ckpt")),
      ).toEqual([]);
      expect(await getVmCloudVolume(vm.id, "home")).toMatchObject({
        stop_blocked: null,
        stop_blocked_episode_id: null,
        repair_required_at: null,
      });
    });

    test("a start that commits after the early check but before the quiesce cancels the stop: nothing done to the server", async () => {
      const { vm, shell } = await restoredVm();
      shell.commands = [];
      shell.ops = [];
      let wanted = true;
      const order: string[] = [];
      const result = await saveCloudHomeBeforeStop(vm, target, {
        controllerPublicKey: KEY,
        shell,
        stillWanted: async () => {
          order.push(`stillWanted ${wanted}`);
          return wanted;
        },
        // the start commits while the save is prepared; the handoff
        // re-checks under the lock and finds it
        onSaving: async () => {
          wanted = false;
          order.push("handoff");
          return wanted;
        },
      });
      expect(result).toEqual({ outcome: "cancelled" });
      expect(order).toEqual(["stillWanted true", "handoff"]);
      expect(shell.quiescedAt).toBeUndefined();
      expect(sbOps(shell)).toEqual([]);
      // the server still holds /home: it may save it later
      expect((await getVmCloudVolume(vm.id, "home"))!.restored_instance).toBe(
        `${vm.id}:g1`,
      );
    });

    test("the restore marker cleared before stop: the stop fails, nothing is deleted", async () => {
      const { vm, shell } = await restoredVm();
      await pool.query(
        "UPDATE compute_cloud_volumes SET restored_instance=NULL WHERE vm_id=$1",
        [vm.id],
      );
      shell.commands = [];
      shell.ops = [];
      const err = await stopError(
        saveCloudHomeBeforeStop(vm, target, {
          controllerPublicKey: KEY,
          shell,
        }),
      );
      expect(err.kind).toBe("unsaved");
      expect(err.message).toMatch(
        /record that this server restored \/home is missing/,
      );
      expect(sbOps(shell)).toEqual([]);
    });

    test("a ready server without an address is an error, not a skip", async () => {
      const { vm, shell } = await restoredVm();
      const err = await stopError(
        saveCloudHomeBeforeStop(vm, undefined, { shell }),
      );
      expect(err.kind).toBe("unsaved");
      expect(err.message).toMatch(/no address/);
      expect((await getVmCloudVolume(vm.id, "home"))!.restored_instance).toBe(
        `${vm.id}:g1`,
      );
    });

    test("released during the unchanged push: the guarded write fails, so does the stop", async () => {
      const { vm, shell } = await restoredVm();
      shell.pushResult = "unchanged";
      const run = shell.run.bind(shell);
      shell.run = async (command: string, opts?: any) => {
        const result = await run(command, opts);
        if (command.includes("sb-cloud push")) {
          await pool.query(
            "UPDATE compute_cloud_volumes SET restored_instance=NULL WHERE vm_id=$1",
            [vm.id],
          );
        }
        return result;
      };
      const err = await stopError(
        saveCloudHomeBeforeStop(vm, target, {
          controllerPublicKey: KEY,
          shell,
        }),
      );
      expect(err.kind).toBe("unsaved");
    });

    test("a server that never became ready has nothing to save", async () => {
      const vm = await lifecycleVm({ ready: false });
      const shell = new FakeVm();
      expect(await saveCloudHomeBeforeStop(vm, undefined, { shell })).toEqual({
        outcome: "nothing",
        reason: "no-volume",
      });
      // ... also after a failed restore
      shell.headStatus = "error";
      await pool.query(
        "INSERT INTO compute_cloud_volumes(id, vm_id, role, state, owning_bay_id, bucket, password_encrypted) SELECT gen_random_uuid(), $1, 'home', 'ready', 'bay-0', 'vm-home', 'x'",
        [vm.id],
      );
      expect(await saveCloudHomeBeforeStop(vm, target, { shell })).toEqual({
        outcome: "nothing",
        reason: "never-ready",
      });
      expect(sbOps(shell)).toEqual([]);
    });

    test("a server known to be gone: unsaved changes are lost, and said so", async () => {
      const { vm, shell } = await restoredVm();
      expect(
        await saveCloudHomeBeforeStop(vm, target, { serverGone: true, shell }),
      ).toMatchObject({ outcome: "lost" });
      const row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row.error).toMatch(/changes since .* are lost/);
      expect(row.restored_instance).toBeNull();
    });

    test("stale and repair-required saves need the owner; then nothing is retried until they decide", async () => {
      for (const [pushResult, kind] of [
        ["stale", "stale"],
        ["head-problem", "repair"],
      ] as const) {
        const { vm, shell } = await restoredVm();
        shell.pushResult = pushResult;
        const err = await stopError(
          saveCloudHomeBeforeStop(vm, target, {
            controllerPublicKey: KEY,
            shell,
          }),
        );
        expect(err.kind).toBe(kind);
        expect(err.waiting).toBe(false);
        await blockCloudHomeFinalSave(vm.id, `${vm.id}:g1`, kind, err.message);
        shell.commands = [];
        shell.ops = [];
        const again = await stopError(
          saveCloudHomeBeforeStop(vm, target, {
            controllerPublicKey: KEY,
            shell,
          }),
        );
        expect(again).toMatchObject({ kind, waiting: true });
        expect(shell.commands).toEqual([]);
        // the owner discards: the server may go, and nothing is pushed
        await requestCloudHomeDiscard({
          vm_id: vm.id,
          instance: `${vm.id}:g1`,
          account_id: vm.owner_account_id,
        });
        expect(
          await saveCloudHomeBeforeStop(vm, target, { shell }),
        ).toMatchObject({ outcome: "discarded", by: vm.owner_account_id });
        expect(shell.commands).toEqual([]);
        expect((await getVmCloudVolume(vm.id, "home"))!.error).toMatch(
          /discarded at the owner's request/,
        );
      }
    });

    test("a transient failure keeps the first attempt's time (the budget)", async () => {
      const { vm, shell } = await restoredVm();
      shell.pushResult = "error";
      const first = await stopError(
        saveCloudHomeBeforeStop(vm, target, {
          controllerPublicKey: KEY,
          shell,
        }),
      );
      expect(first.kind).toBe("transient");
      const second = await stopError(
        saveCloudHomeBeforeStop(vm, target, {
          controllerPublicKey: KEY,
          shell,
        }),
      );
      expect(second.stopRequestedAt).toEqual(first.stopRequestedAt);
    });

    test("a failed restore is counted, and not retried on the same server", async () => {
      const vm = await lifecycleVm({ ready: false });
      const shell = new FakeVm();
      await startCloudHome(vm, target, shell); // a new volume, initialized
      await releaseCloudVolumeInstance(vm.id, `${vm.id}:g1`);
      const vm2 = { ...vm, instance_generation: 2 };
      await instance(vm.id, 2);
      const shell2 = new FakeVm();
      // the hub can't read the volume's HEAD in R2
      mockHubHeadUnknown = true;
      await expect(startCloudHome(vm2, target, shell2)).rejects.toThrow(
        CloudHomeRestoreError,
      );
      let row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row).toMatchObject({
        restore_failed_instance: `${vm.id}:g2`,
        restore_failures: 1,
        restored_instance: null,
      });
      // a reconcile pass calls it again: refused without touching the VM
      shell2.commands = [];
      shell2.ops = [];
      const again = await startCloudHome(vm2, target, shell2).catch((e) => e);
      expect(again).toBeInstanceOf(CloudHomeRestoreError);
      expect(again.failures).toBe(1);
      expect(shell2.commands).toEqual([]);
      mockHubHeadUnknown = false;
      // the next server (after the owner's Start) succeeds; the count resets
      const vm3 = { ...vm, instance_generation: 3 };
      await instance(vm.id, 3);
      await startCloudHome(vm3, target, new FakeVm());
      row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row).toMatchObject({
        restored_instance: `${vm.id}:g3`,
        restore_failed_instance: null,
        restore_failures: 0,
      });
    });

    test("periodic saves wait while a checkpoint is written; the owner's don't", async () => {
      const { vm, shell } = await restoredVm();
      await pool.query(
        "UPDATE compute_cloud_volumes SET last_push_at = NOW() - interval '20 minutes' WHERE vm_id=$1",
        [vm.id],
      );
      shell.checkpointWriting = true;
      shell.commands = [];
      shell.ops = [];
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "skipped: checkpoint" });
      expect(sbOps(shell)).toEqual([]);
      expect(
        (await getVmCloudVolume(vm.id, "home"))!.push_skipped_since,
      ).toBeInstanceOf(Date);
      // skipped for over an hour: saved anyway
      await pool.query(
        "UPDATE compute_cloud_volumes SET push_skipped_since = NOW() - interval '61 minutes' WHERE vm_id=$1",
        [vm.id],
      );
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "saved" });
      expect(
        (await getVmCloudVolume(vm.id, "home"))!.push_skipped_since,
      ).toBeNull();
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "user" }),
      ).toEqual({ home: "saved" });
    });

    test("a HEAD that needs repair (exit 5) holds every save until the hub's confirmed repair clears it; then saves resume, and a stale first push doesn't set it again", async () => {
      const { vm, shell } = await restoredVm();
      const due = () =>
        pool.query(
          "UPDATE compute_cloud_volumes SET last_push_at = NOW() - interval '20 minutes' WHERE vm_id=$1",
          [vm.id],
        );
      await due();
      shell.pushResult = "head-problem";
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "head-problem" });
      let row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row.repair_required_at).toBeInstanceOf(Date);
      expect(row.error).toMatch(/HEAD needs repair/);
      // held: neither a periodic nor the owner's save runs sb-cloud
      shell.pushResult = "ok";
      for (const trigger of ["timer", "user"] as const) {
        await due();
        shell.commands = [];
        shell.ops = [];
        expect(await saveCloudHomeNow(vm, target, shell, { trigger })).toEqual({
          home: "skipped: repair",
        });
        expect(sbOps(shell)).toEqual([]);
      }
      // the final save at stop still holds, as before: it needs the owner
      shell.pushResult = "head-problem";
      const err = await stopError(
        saveCloudHomeBeforeStop(vm, target, {
          controllerPublicKey: KEY,
          shell,
        }),
      );
      expect(err.kind).toBe("repair");
      // the server is kept: its copy isn't released or discarded, and the
      // stop isn't blocked until the worker handles the error ...
      let held = (await getVmCloudVolume(vm.id, "home"))!;
      expect(held).toMatchObject({
        restored_instance: `${vm.id}:g1`,
        released_instance: null,
        discard_requested_at: null,
        stop_blocked: null,
      });
      // ... which then blocks it for the owner
      await blockCloudHomeFinalSave(
        vm.id,
        `${vm.id}:g1`,
        err.kind,
        err.message,
      );
      held = (await getVmCloudVolume(vm.id, "home"))!;
      expect(held).toMatchObject({
        restored_instance: `${vm.id}:g1`,
        released_instance: null,
        discard_requested_at: null,
        stop_blocked: "repair",
      });
      // only the hub's reviewed repair ends it (never a save that happens
      // to succeed; written directly here); then periodic saves resume
      await pool.query(
        "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL WHERE id=$1",
        [row.id],
      );
      row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row.repair_required_at).toBeNull();
      await due();
      // the repair may have moved HEAD to an older snapshot: the first push
      // is stale, handled as stale (never forced), and not a repair again
      shell.pushResult = "stale";
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "stale" });
      row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row.repair_required_at).toBeNull();
      expect(row.error).toMatch(/someone else saved/);
      expect(shell.commands.join("\n")).not.toMatch(/--force/);
    });

    test("a queued periodic save that took the owner's request is the owner's: not deferred, and its outcome is the request's", async () => {
      const { vm, shell } = await restoredVm();
      const seq = (await requestCloudHomeSave(vm.id, `${vm.id}:g1`))!;
      expect(seq).toBe(1);
      shell.checkpointWriting = true;
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "saved" });
      let row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row).toMatchObject({ save_request_seq: 1, save_done_seq: 1 });
      // a failed save answers the requests it covered: failed
      const next = (await requestCloudHomeSave(vm.id, `${vm.id}:g1`))!;
      shell.pushResult = "error";
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "user" }),
      ).toEqual({ home: "error" });
      const { rows } = await pool.query(
        "SELECT save_done_seq, save_done_ok FROM compute_cloud_volumes WHERE vm_id=$1",
        [vm.id],
      );
      expect(rows[0]).toEqual({
        save_done_seq: `${next}`,
        save_done_ok: false,
      });
      // a periodic save with no request waiting changes nothing of that
      shell.pushResult = "ok";
      shell.checkpointWriting = false;
      await pool.query(
        "UPDATE compute_cloud_volumes SET last_push_at = NOW() - interval '20 minutes' WHERE vm_id=$1",
        [vm.id],
      );
      await saveCloudHomeNow(vm, target, shell, { trigger: "timer" });
      row = (await getVmCloudVolume(vm.id, "home"))!;
      expect(row.save_done_seq).toBe(next);
    });

    test("the final save before stop answers the owner's waiting requests", async () => {
      const { vm, shell } = await restoredVm();
      const seq = (await requestCloudHomeSave(vm.id, `${vm.id}:g1`))!;
      await saveCloudHomeBeforeStop(vm, target, {
        controllerPublicKey: KEY,
        shell,
      });
      const { rows } = await pool.query(
        "SELECT save_done_seq, save_done_ok FROM compute_cloud_volumes WHERE vm_id=$1",
        [vm.id],
      );
      expect(rows[0]).toEqual({ save_done_seq: `${seq}`, save_done_ok: true });
    });

    test("a save is accepted only if R2's HEAD, as the hub reads it, is what the VM reported", async () => {
      const { vm, shell } = await restoredVm();
      const before = (await getVmCloudVolume(vm.id, "home"))!;
      // the VM reports a commit that R2 doesn't have
      const run = shell.run.bind(shell);
      shell.run = async (command: string, opts?: any) => {
        const result = await run(command, opts);
        if (command.includes("sb-cloud push")) shell.remote.delete(before.id);
        return result;
      };
      await pool.query(
        "UPDATE compute_cloud_volumes SET last_push_at = NOW() - interval '20 minutes' WHERE vm_id=$1",
        [vm.id],
      );
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "timer" }),
      ).toEqual({ home: "error" });
      const after = (await getVmCloudVolume(vm.id, "home"))!;
      expect(after.head_generation).toBe(before.head_generation);
      expect(after.error).toMatch(/HEAD in R2 .* is not what the VM reported/);
    });

    test("a start pulls what R2 has as the hub reads it, not what the VM's own status says", async () => {
      const vm = await lifecycleVm({ ready: false });
      const shell = new FakeVm();
      await startCloudHome(vm, target, shell);
      const v = (await getVmCloudVolume(vm.id, "home"))!;
      // a save committed in R2, its record lost; the VM's status lies
      shell.remote.set(v.id, { generation: 1, snapshot: snap(1) });
      await releaseCloudVolumeInstance(vm.id, `${vm.id}:g1`);
      const vm2 = { ...vm, instance_generation: 2 };
      await instance(vm.id, 2);
      const shell2 = new FakeVm(shell.remote);
      shell2.headStatus = "garbled";
      await startCloudHome(vm2, target, shell2);
      expect(sbOps(shell2)).toContain("pull");
      expect((await getVmCloudVolume(vm.id, "home"))!.head_generation).toBe(1);
    });

    test("over the storage cap: periodic and owner-requested saves are refused; the final save still runs", async () => {
      const { vm, shell } = await restoredVm();
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET stored_bytes=150e9, pushed_bytes_since_measured=60e9,
                last_push_at = NOW() - interval '20 minutes'
          WHERE vm_id=$1`,
        [vm.id],
      );
      shell.commands = [];
      shell.ops = [];
      expect(
        await saveCloudHomeNow(vm, target, shell, { trigger: "user" }),
      ).toEqual({ home: "over-cap" });
      expect(sbOps(shell)).not.toContain("push");
      expect((await getVmCloudVolume(vm.id, "home"))!.error).toMatch(
        /over this site's 200 GB cap/,
      );
      await saveCloudHomeBeforeStop(vm, target, {
        controllerPublicKey: KEY,
        shell,
      });
      expect(sbOps(shell)).toContain("push");
    });
  });
});

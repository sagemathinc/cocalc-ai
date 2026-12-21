/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): the hub's
// scheduled retention run, with a fake sb-cloud (a shell script that
// records what it was given and answers as told) spawned for real.
// (CI: a throwaway server where the image has PostgreSQL)
const database = managedPostgresTestDatabase("cloud_home_retention_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_ret_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;
const mockSettings: Record<string, unknown> = {};
const mockErrors: string[] = [];

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 9),
  ),
);
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings,
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (message: string) => mockErrors.push(message),
  }),
}));
jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
    bucketPrefix: "site",
  }),
}));

import {
  resetRetentionSupportCache,
  RETENTION_SUPPORT_RECHECK_MS,
  sbCloudSupportsRetention,
  releaseRetentionHold,
  renewRetentionHold,
  runCloudVolumeRetention,
  type RetentionDeps,
} from "./retention";
import { ensureCloudVolume, getCloudVolumePassword } from "./volumes";
import { METER_TEST_DDL } from "./test/meter-schema";
import {
  endMeterWriter,
  inTransaction,
  recordMeterEvent,
  startMeterWriter,
} from "./meter";
import { measureCloudVolumeStorage } from "./storage";

const FAKE_SB_CLOUD = `#!/bin/sh
d=$(dirname "$0")
if [ "$1" = forget ] && [ "$2" = --help ]; then
  echo help >> "$d/help.log"
  test -e "$d/unsupported" && exit 2
  exit 0
fi
if [ "$1" = forget ] && [ "$2" = --show-policy ] && [ "$3" = home ]; then
  if test -e "$d/old-policy"; then
    printf '{"v": 2, "policy": "home", "last": 8, "hourly": 24, "daily": 7, "weekly": 4, "monthly": 0, "grace_hours": 48, "cli_flags": ["--no-lock-age"]}\n'
  else
    printf '{"v": 2, "policy": "home", "last": 3, "hourly": 0, "daily": 0, "weekly": 0, "monthly": 0, "grace_hours": 48, "cli_flags": ["--no-lock-age"]}\n'
  fi
  exit 0
fi
{
  echo "ARGS $*"
  env | sort | sed 's/^/ENV /'
  echo "CREDS_MODE $(stat -c %a "$SBCLOUD_CREDS")"
  echo "DIR_MODE $(stat -c %a "$(dirname "$SBCLOUD_CREDS")")"
  echo "CREDS $(tr '\\n' ' ' < "$SBCLOUD_CREDS")"
  echo "PASSWORD $(cat "$SBCLOUD_PASSWORD_FILE")"
  echo "HUBKEY $(cat "$SBCLOUD_HUB_KEY_FILE")"
} > "$d/run.log"
echo "sb-cloud: a message with a path vols/x and token=SECRET-ON-STDERR" >&2
case "$(cat "$d/mode")" in
  ok) printf '{"applied": true, "plan": [], "repository_bytes": 123456789}\\n'; exit 0 ;;
  stale) printf '{"error": "stale"}\\n'; exit 3 ;;
  lease) printf '{"error": "lease-held"}\\n'; exit 1 ;;
  orphaned) printf '{"error": "history-orphaned"}\\n'; exit 1 ;;
  raw) printf '{"error": "s3 said: token=SECRET-IN-ERROR"}\\n'; exit 1 ;;
esac
exit 1
`;

describePostgres(
  "cloud /home retention runs (real PostgreSQL, fake sb-cloud)",
  () => {
    let dir: string;
    let mints: any[];
    const deps = (): Partial<RetentionDeps> => ({
      binary: async () => ({ path: join(dir, "sb-cloud"), sha256: dir }),
      mint: (async (opts: any) => {
        mints.push(opts);
        return {
          access_key_id: "AKID-FAKE",
          secret_access_key: "R2-SECRET-VALUE",
          session_token: "R2-SESSION-TOKEN",
          expires_in_seconds: 10800,
          prefixes: [],
          expires_at: new Date(Date.now() + 10800_000),
          credential_id: `cred-${mints.length}`,
        };
      }) as any,
    });
    const mode = (m: string) => writeFileSync(join(dir, "mode"), m);
    /** a test runner that also answers the readiness checks (forget --help
     * and the required home policy) */
    const withPolicy =
      (run: (opts: any) => Promise<any>) => async (opts: any) =>
        opts.args?.[1] === "--help"
          ? { exit_code: 0, stdout: "" }
          : opts.args?.[1] === "--show-policy"
            ? {
                exit_code: 0,
                stdout:
                  '{"v": 2, "policy": "home", "last": 3, "hourly": 0, "daily": 0, "weekly": 0, "monthly": 0, "grace_hours": 48, "cli_flags": ["--no-lock-age"]}',
              }
            : await run(opts);
    const runLog = () => readFileSync(join(dir, "run.log"), "utf8");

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
      // as created from util/db-schema (the columns these queries use)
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
        push_skipped_since timestamp,
        pushed_bytes_since_measured bigint, save_request_seq bigint,
        save_done_seq bigint, save_done_ok boolean, detached_from_vm_id uuid,
        detached_at timestamp, stored_bytes bigint,
        stored_bytes_at timestamp, retention_next_at timestamp,
        retention_running_until timestamp, retention_run_id uuid,
        retention_last_at timestamp, retention_error text,
        retention_blocked varchar(32));
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
      CREATE TABLE compute_cloud_home_keys(name varchar(64) PRIMARY KEY,
        key_encrypted text, created_at timestamp);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY,
        state text DEFAULT 'ready', desired_state text DEFAULT 'running', metadata jsonb DEFAULT '{}',
        instance_generation bigint DEFAULT 1, deleted_at timestamp,
        owner_account_id uuid);
      CREATE TABLE accounts(account_id uuid PRIMARY KEY, deleted boolean);
    `);
      await pool.query(METER_TEST_DDL);
    });

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "fake-sb-cloud-"));
      writeFileSync(join(dir, "sb-cloud"), FAKE_SB_CLOUD);
      chmodSync(join(dir, "sb-cloud"), 0o755);
      mode("ok");
      mints = [];
      mockErrors.length = 0;
      mockSettings.managed_vm_home_retention_enabled = true;
      resetRetentionSupportCache();
      // (the fake sb-cloud runs unsandboxed, as in development)
      process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
    });
    afterEach(() => {
      delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
    });

    afterEach(async () => {
      rmSync(dir, { recursive: true, force: true });
      await pool.query("DELETE FROM compute_cloud_volumes");
    });

    afterAll(async () => {
      await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool?.end();
    });

    /** a running VM's first volume */
    async function newVolume(role: "home" | "ckpt" = "home") {
      const vm_id = randomUUID();
      await pool.query("INSERT INTO compute_vms(id) VALUES ($1)", [vm_id]);
      return await ensureCloudVolume({
        vm_id,
        owner_account_id: randomUUID(),
        owning_bay_id: "bay-0",
        role,
        placement: async () => ({ bucket: "vm-home", region: "enam" }),
        instance: `${vm_id}:g1`,
      });
    }

    /** a ready volume of a stopped VM (no push can be in flight) */
    async function readyVolume(role: "home" | "ckpt" = "home") {
      const v = await newVolume(role);
      await pool.query(
        "UPDATE compute_cloud_volumes SET state='ready', head_generation=3 WHERE id=$1",
        [v.id],
      );
      await setVm(v.vm_id!, "stopped", "stopped");
      return v;
    }
    const setVm = async (id: string, state: string, desired: string) =>
      await pool.query(
        "UPDATE compute_vms SET state=$2, desired_state=$3 WHERE id=$1",
        [id, state, desired],
      );
    const row = async (id: string) =>
      (
        await pool.query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [
          id,
        ])
      ).rows[0];
    /** milliseconds from the database's NOW() to a timestamp column of the
     * volume: computed in the database, so the test doesn't depend on the
     * time zones of Node and the server */
    const msFromNow = async (id: string, column: string) =>
      Number(
        (
          await pool.query(
            `SELECT EXTRACT(EPOCH FROM ${column} - NOW()) * 1000 AS ms
               FROM compute_cloud_volumes WHERE id=$1`,
            [id],
          )
        ).rows[0].ms,
      );
    const events = async (id: string) =>
      (
        await pool.query(
          `SELECT action, status, details FROM compute_resource_events
          WHERE resource_id=$1 ORDER BY created_at, action`,
          [id],
        )
      ).rows;

    test("no prune while a push may be in flight (#1183 interim): a running, starting or stopping VM's volume is skipped; a stopped, deleted or detached one runs", async () => {
      const v = await readyVolume();
      for (const [state, desired] of [
        ["ready", "running"], // running
        ["starting", "running"],
        ["stopped", "running"], // a start requested
        ["ready", "stopped"], // stopping: the final save may run
      ]) {
        await setVm(v.vm_id!, state, desired);
        expect(await runCloudVolumeRetention(deps())).toEqual({
          outcomes: [],
        });
        expect(mints).toEqual([]);
        expect(existsSync(join(dir, "run.log"))).toBe(false);
      }
      await setVm(v.vm_id!, "stopped", "stopped");
      expect((await runCloudVolumeRetention(deps())).outcomes).toEqual([
        { id: v.id, kind: "ok", repository_bytes: 123456789 },
      ]);
      // detached (kept): runs
      const k = await readyVolume();
      await pool.query(
        "UPDATE compute_cloud_volumes SET vm_id=NULL, detached_from_vm_id=$2 WHERE id=$1",
        [k.id, k.vm_id],
      );
      await setVm(k.vm_id!, "ready", "running");
      expect((await runCloudVolumeRetention(deps())).outcomes).toEqual([
        { id: k.id, kind: "ok", repository_bytes: 123456789 },
      ]);
    });

    test("no run when a run could outlive a hub killed outright", async () => {
      await readyVolume();
      const result = await runCloudVolumeRetention({
        ...deps(),
        diesWithHub: () => false,
      });
      expect(result).toEqual({ skipped: "no-die-with-hub" });
      expect(mints).toEqual([]);
    });

    test("the hold: renewed only by its own claim and only while live; released only by its own claim", async () => {
      const v = await readyVolume();
      const mine = randomUUID();
      const set = (until: string, run: string | null) =>
        pool.query(
          `UPDATE compute_cloud_volumes SET retention_running_until=${until}, retention_run_id=$2 WHERE id=$1`,
          [v.id, run],
        );
      // live and ours: extended
      await set("NOW() + interval '1 minute'", mine);
      expect(await renewRetentionHold(v.id, mine)).toBe(true);
      expect(await msFromNow(v.id, "retention_running_until")).toBeGreaterThan(
        5 * 60_000,
      );
      // expired: never extended (a save may have been admitted meanwhile)
      await set("NOW() - interval '1 second'", mine);
      expect(await renewRetentionHold(v.id, mine)).toBe(false);
      // another run's: neither extended nor released by us
      const theirs = randomUUID();
      await set("NOW() + interval '5 minutes'", theirs);
      expect(await renewRetentionHold(v.id, mine)).toBe(false);
      await releaseRetentionHold(v.id, mine);
      expect((await row(v.id)).retention_run_id).toBe(theirs);
      expect((await row(v.id)).retention_running_until).not.toBeNull();
      await releaseRetentionHold(v.id, theirs);
      expect((await row(v.id)).retention_running_until).toBeNull();
    });

    test("a hold that lapses while the run is active kills the run before it returns (review W4)", async () => {
      const v = await readyVolume();
      let killed = false;
      const result = await runCloudVolumeRetention({
        ...deps(),
        holdRenewMs: 50,
        runner: withPolicy(async (opts: any) => {
          // (the hold lapses, e.g. renewals failed for a while)
          await pool.query(
            "UPDATE compute_cloud_volumes SET retention_running_until=NOW() - interval '1 second' WHERE id=$1",
            [v.id],
          );
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 10_000);
            opts.signal.addEventListener("abort", () => {
              killed = true;
              clearTimeout(t);
              resolve();
            });
          });
          return { exit_code: -1, stdout: "" };
        }),
      });
      expect(killed).toBe(true);
      expect(result).toMatchObject({
        outcomes: [{ id: v.id, kind: "error" }],
      });
      expect((await row(v.id)).retention_running_until).toBeNull();
    });

    test("the run's meter writer lasts as long as the hold: renewed with it, past its first length", async () => {
      const v = await readyVolume();
      const live = async () =>
        (
          await pool.query(
            `SELECT 1 FROM compute_cloud_volume_meter_writers
              WHERE volume_id=$1 AND kind='retention'
                AND until > clock_timestamp()`,
            [v.id],
          )
        ).rowCount;
      let seen: number | null = null;
      const result = await runCloudVolumeRetention({
        ...deps(),
        holdMs: 1_500,
        holdRenewMs: 200,
        runner: withPolicy(async () => {
          // (well past the writer's first 1.5 s: still holds measurements off)
          await new Promise((r) => setTimeout(r, 2_500));
          seen = await live();
          return { exit_code: 0, stdout: "{}" };
        }),
      });
      expect(result).toEqual({ outcomes: [{ id: v.id, kind: "ok" }] });
      expect(seen).toBe(1);
      // (ended with the run)
      expect(await live()).toBe(0);
    });

    test("a renewal that never settles: a local deadline kills the run anyway (SA W4 r13 SHOULD-B)", async () => {
      const v = await readyVolume();
      let killedAfter = -1;
      const started = Date.now();
      const result = await runCloudVolumeRetention({
        ...deps(),
        // (deadline: 1000 - 2 * 100 = 800 ms without a successful renewal)
        holdMs: 1000,
        holdRenewMs: 100,
        renewHold: () => new Promise<boolean>(() => {}),
        runner: withPolicy(async (opts: any) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 20_000);
            opts.signal.addEventListener("abort", () => {
              killedAfter = Date.now() - started;
              clearTimeout(t);
              resolve();
            });
          });
          return { exit_code: -1, stdout: "" };
        }),
      });
      expect(killedAfter).toBeGreaterThanOrEqual(800);
      expect(killedAfter).toBeLessThan(5000);
      expect(result).toMatchObject({
        outcomes: [{ id: v.id, kind: "error" }],
      });
      // released even though the renewal never settled
      expect((await row(v.id)).retention_running_until).toBeNull();
    });

    test("the run gets the abort signal its renewals control", async () => {
      const v = await readyVolume();
      let signal: AbortSignal | undefined;
      const result = await runCloudVolumeRetention({
        ...deps(),
        runner: withPolicy(async (opts: any) => {
          signal = opts.signal;
          return {
            exit_code: 0,
            stdout: '{"applied": true, "plan": [], "repository_bytes": 1}',
          };
        }),
      });
      expect(result).toMatchObject({ outcomes: [{ id: v.id, kind: "ok" }] });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
    });

    test("a VM that starts after the claim: no run (checked again right before it)", async () => {
      const v = await readyVolume();
      const d = deps();
      const mint = d.mint!;
      // (the VM starts while the run's credential is minted; meanwhile the
      //  run holds the volume, so the VM's saves wait)
      let held: any;
      d.mint = (async (opts: any) => {
        await setVm(v.vm_id!, "stopped", "running");
        held = await msFromNow(v.id, "retention_running_until");
        return await (mint as any)(opts);
      }) as any;
      expect(await runCloudVolumeRetention(d)).toEqual({ outcomes: [] });
      expect(held).toBeGreaterThan(0);
      // (a short hold, renewed while the run lasts: not the claim's hours)
      expect(held).toBeLessThanOrEqual(10 * 60_000);
      // released after the run
      expect((await row(v.id)).retention_running_until).toBeNull();
      expect(mints.length).toBe(1);
      expect(existsSync(join(dir, "run.log"))).toBe(false);
      // (after it stops again, and once the claim has expired, it runs)
      await setVm(v.vm_id!, "stopped", "stopped");
      await pool.query(
        "UPDATE compute_cloud_volumes SET retention_next_at=NULL WHERE id=$1",
        [v.id],
      );
      expect((await runCloudVolumeRetention(deps())).outcomes).toEqual([
        { id: v.id, kind: "ok", repository_bytes: 123456789 },
      ]);
    });

    test("a run: argv, environment and secret files, then stored_bytes", async () => {
      const v = await readyVolume("ckpt");
      const result = await runCloudVolumeRetention(deps());
      expect(result).toEqual({
        outcomes: [{ id: v.id, kind: "ok", repository_bytes: 123456789 }],
      });
      const log = runLog();
      // the command line: no secret on it
      expect(log).toContain(
        `ARGS forget ${v.id} --policy ckpt --no-lock-age --prune --apply --json`,
      );
      const args = log.split("\n").find((l) => l.startsWith("ARGS"))!;
      const password = await getCloudVolumePassword(v);
      const hubKey = /HUBKEY (\S+)/.exec(log)![1];
      for (const secret of [
        "R2-SECRET-VALUE",
        "R2-SESSION-TOKEN",
        password,
        hubKey,
      ]) {
        expect(args).not.toContain(secret);
        // nor in the environment: only paths
        for (const line of log
          .split("\n")
          .filter((l) => l.startsWith("ENV "))) {
          expect(line).not.toContain(secret);
        }
      }
      // exactly the environment it was given: nothing of the hub's own
      const envNames = log
        .split("\n")
        .filter((l) => l.startsWith("ENV "))
        .map((l) => l.slice(4).split("=")[0])
        .filter((n) => n !== "PWD" && n !== "SHLVL" && n !== "_");
      expect(envNames.sort()).toEqual(
        [
          "HOME",
          "PATH",
          "SBCLOUD_BUCKET",
          "SBCLOUD_CREDS",
          "SBCLOUD_HOST",
          "SBCLOUD_HUB_KEY_FILE",
          "SBCLOUD_NAME",
          "SBCLOUD_NO_KEY_CACHE",
          "SBCLOUD_PASSWORD_FILE",
        ].sort(),
      );
      expect(log).toContain(`ENV SBCLOUD_NAME=${v.id}`);
      expect(log).toContain("ENV SBCLOUD_BUCKET=vm-home");
      // the secrets, in private files
      expect(log).toContain("CREDS_MODE 600");
      expect(log).toContain("DIR_MODE 700");
      expect(log).toContain("secret_access_key=R2-SECRET-VALUE");
      expect(log).toContain("session_token=R2-SESSION-TOKEN");
      expect(log).toContain(
        "s3_endpoint=https://acct.r2.cloudflarestorage.com",
      );
      expect(log).toContain(`PASSWORD ${password}`);
      // the hub key: generated once, 32 random bytes, stored encrypted
      expect(hubKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const stored = (
        await pool.query("SELECT key_encrypted FROM compute_cloud_home_keys")
      ).rows;
      expect(stored).toHaveLength(1);
      expect(stored[0].key_encrypted).not.toContain(hubKey);
      // ... and removed after the run
      const credsPath = /ENV SBCLOUD_CREDS=(\S+)/.exec(log)![1];
      expect(existsSync(credsPath)).toBe(false);
      // a hub-side mint for exactly this volume
      expect(mints).toEqual([
        expect.objectContaining({
          volume_id: v.id,
          role: "ckpt",
          reason: "retention",
          permission: "object-read-write",
        }),
      ]);
      const r = await row(v.id);
      expect(Number(r.stored_bytes)).toBe(123456789);
      expect(r.stored_bytes_at).toBeInstanceOf(Date);
      expect(r.retention_last_at).toBeInstanceOf(Date);
      expect(r.retention_error).toBeNull();
      // the storage meter: the reported size is today's event (the size
      // before it, 0 here, counts too), and the run is no longer a writer
      // (its start and its size each moved the generation)
      expect(Number(r.meter_generation)).toBe(2);
      const day = await pool.query(
        `SELECT max_bytes::text AS max, closing_bytes::text AS closing
           FROM compute_cloud_volume_storage_days WHERE volume_id=$1`,
        [v.id],
      );
      expect(day.rows).toEqual([{ max: "123456789", closing: "123456789" }]);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM compute_cloud_volume_meter_writers WHERE volume_id=$1",
            [v.id],
          )
        ).rowCount,
      ).toBe(0);
      // next run: a day later, so nothing is due now
      expect(await msFromNow(v.id, "retention_next_at")).toBeGreaterThan(
        23 * 3600_000,
      );
      expect(await runCloudVolumeRetention(deps())).toEqual({ outcomes: [] });
      const ev = await events(v.id);
      expect(ev.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          "cloud_home_retention_run",
          "cloud_home_credential_retired",
        ]),
      );
      expect(
        ev.find((e) => e.action === "cloud_home_retention_run").details,
      ).toMatchObject({
        role: "ckpt",
        repository_bytes: 123456789,
      });
      // sb-cloud's output is never stored
      const everything = JSON.stringify([r, ev]);
      expect(everything).not.toContain("SECRET-ON-STDERR");
      expect(everything).not.toContain("vols/x");
      // the hub key is reused by the next run
      await pool.query(
        "UPDATE compute_cloud_volumes SET retention_next_at=NULL WHERE id=$1",
        [v.id],
      );
      await runCloudVolumeRetention(deps());
      expect(/HUBKEY (\S+)/.exec(runLog())![1]).toBe(hubKey);
    });

    test("off unless the site setting is on", async () => {
      const v = await readyVolume();
      mockSettings.managed_vm_home_retention_enabled = false;
      expect(await runCloudVolumeRetention(deps())).toEqual({
        skipped: "disabled",
      });
      expect(existsSync(join(dir, "help.log"))).toBe(false);
      expect(mints).toEqual([]);
      expect((await row(v.id)).retention_next_at).toBeNull();
    });

    test("skipped while the binary has no forget (#1131 not in it)", async () => {
      const v = await readyVolume();
      writeFileSync(join(dir, "unsupported"), "");
      expect(await runCloudVolumeRetention(deps())).toEqual({
        skipped: "unsupported",
      });
      expect(await runCloudVolumeRetention(deps())).toEqual({
        skipped: "unsupported",
      });
      // checked once per binary, for a while
      expect(readFileSync(join(dir, "help.log"), "utf8")).toBe("help\n");
      expect(existsSync(join(dir, "run.log"))).toBe(false);
      expect(mints).toEqual([]);
      expect((await row(v.id)).retention_next_at).toBeNull();
      // a "no" isn't cached forever (it may have been a failure to run it)
      const binary = { path: join(dir, "sb-cloud"), sha256: dir };
      unlinkSync(join(dir, "unsupported"));
      expect(await sbCloudSupportsRetention(binary)).toBe(false);
      expect(
        await sbCloudSupportsRetention(
          binary,
          undefined,
          Date.now() + RETENTION_SUPPORT_RECHECK_MS + 1,
        ),
      ).toBe(true);
      expect(readFileSync(join(dir, "help.log"), "utf8")).toBe("help\nhelp\n");
      // and a "yes" is kept
      expect(await sbCloudSupportsRetention(binary)).toBe(true);
      expect(readFileSync(join(dir, "help.log"), "utf8")).toBe("help\nhelp\n");
    });

    test("an sb-cloud with any other home policy (e.g. the older tiered one) is refused, never run", async () => {
      resetRetentionSupportCache();
      writeFileSync(join(dir, "old-policy"), "");
      try {
        const v = await readyVolume();
        expect(await runCloudVolumeRetention(deps())).toEqual({
          skipped: "unsupported",
        });
        expect(existsSync(join(dir, "run.log"))).toBe(false);
        expect((await row(v.id)).retention_next_at).toBeNull();
      } finally {
        unlinkSync(join(dir, "old-policy"));
        // the fake with the required policy is supported again (cached, as
        // the later tests expect)
        resetRetentionSupportCache();
        expect(
          await sbCloudSupportsRetention(await (deps().binary as any)()),
        ).toBe(true);
      }
    });

    test("each volume is claimed just before its own run; a shred meanwhile stops it", async () => {
      const a = await readyVolume();
      const b = await readyVolume();
      const claimedAt: Record<string, string | null> = {};
      const result = await runCloudVolumeRetention({
        ...deps(),
        runner: withPolicy(async (opts) => {
          // when a runs, b is not claimed yet (and vice versa)
          for (const v of [a, b]) {
            claimedAt[`${opts.env.SBCLOUD_NAME}:${v.id}`] = (
              await row(v.id)
            ).retention_next_at;
          }
          return { exit_code: 0, stdout: '{"repository_bytes": 1}' };
        }),
      });
      expect((result as any).outcomes).toHaveLength(2);
      const first = (result as any).outcomes[0].id;
      const second = first === a.id ? b.id : a.id;
      expect(claimedAt[`${first}:${second}`]).toBeNull();
      // a volume shredded after its claim, before its run: nothing runs
      const c = await readyVolume();
      let ran = 0;
      const shredOnMint = {
        ...deps(),
        mint: (async (opts: any) => {
          await pool.query(
            "UPDATE compute_cloud_volumes SET state='deleting', password_encrypted=NULL WHERE id=$1",
            [c.id],
          );
          return await (deps().mint as any)(opts);
        }) as any,
        runner: withPolicy(async () => {
          ran += 1;
          return { exit_code: 0, stdout: "{}" };
        }),
      };
      expect(await runCloudVolumeRetention(shredOnMint)).toEqual({
        outcomes: [],
      });
      expect(ran).toBe(0);
      expect((await row(c.id)).retention_error).toBeNull();
    });

    test("the storage meter: a size reported after a save landed, or for a volume being deleted, is not used", async () => {
      const days = async (id: string) =>
        (
          await pool.query(
            "SELECT 1 FROM compute_cloud_volume_storage_days WHERE volume_id=$1",
            [id],
          )
        ).rowCount;
      // a save is recorded while the run prunes (as recordCloudVolumePush
      // does: the size it added and a new generation)
      const v = await readyVolume();
      await pool.query(
        "UPDATE compute_cloud_volumes SET stored_bytes=500 WHERE id=$1",
        [v.id],
      );
      expect(
        await runCloudVolumeRetention({
          ...deps(),
          runner: withPolicy(async (opts) => {
            if (opts.env.SBCLOUD_NAME !== v.id) {
              return { exit_code: 0, stdout: '{"repository_bytes": 1}' };
            }
            await pool.query(
              `UPDATE compute_cloud_volumes
                  SET pushed_bytes_since_measured=
                        COALESCE(pushed_bytes_since_measured, 0) + 60,
                      meter_generation=meter_generation + 1
                WHERE id=$1`,
              [v.id],
            );
            return { exit_code: 0, stdout: '{"repository_bytes": 400}' };
          }),
        }),
      ).toMatchObject({
        outcomes: expect.arrayContaining([
          { id: v.id, kind: "ok", repository_bytes: 400 },
        ]),
      });
      let r = await row(v.id);
      // the save is kept; the stale size isn't used
      expect(Number(r.stored_bytes)).toBe(500);
      expect(Number(r.pushed_bytes_since_measured)).toBe(60);
      expect(r.retention_last_at).toBeInstanceOf(Date);
      expect(await days(v.id)).toBe(0);

      // deleted (requested yesterday) while the run prunes: nothing metered
      const w = await readyVolume();
      expect(
        await runCloudVolumeRetention({
          ...deps(),
          runner: withPolicy(async (opts) => {
            if (opts.env.SBCLOUD_NAME !== w.id) {
              return { exit_code: 0, stdout: '{"repository_bytes": 1}' };
            }
            await pool.query(
              `UPDATE compute_cloud_volumes
                  SET state='deleting',
                      delete_requested_at=NOW() - interval '1 day'
                WHERE id=$1`,
              [w.id],
            );
            return { exit_code: 0, stdout: '{"repository_bytes": 400}' };
          }),
        }),
      ).toMatchObject({
        outcomes: expect.arrayContaining([
          { id: w.id, kind: "ok", repository_bytes: 400 },
        ]),
      });
      r = await row(w.id);
      expect(r.stored_bytes).toBeNull();
      expect(await days(w.id)).toBe(0);
    });

    test("the storage meter: a save in flight when the run starts (its upload already in R2) isn't counted twice, also after a measurement", async () => {
      const day = async (id: string) =>
        (
          await pool.query(
            `SELECT max_bytes::int AS max, closing_bytes::int AS closing
               FROM compute_cloud_volume_storage_days
              WHERE volume_id=$1 AND day=(NOW() AT TIME ZONE 'UTC')::date`,
            [id],
          )
        ).rows[0];
      // the first save is recorded: 6789
      const v = await readyVolume();
      await pool.query(
        "UPDATE compute_cloud_volumes SET pushed_bytes_since_measured=6789 WHERE id=$1",
        [v.id],
      );
      // the second save has uploaded its 6789 and waits for the hub's HEAD
      // check: registered, not recorded
      const push = await startMeterWriter(v.id, "push", 60_000);
      await runCloudVolumeRetention({
        ...deps(),
        runner: withPolicy(async (opts) => ({
          exit_code: 0,
          // R2 already holds both saves
          stdout:
            opts.env.SBCLOUD_NAME === v.id
              ? '{"repository_bytes": 13578}'
              : '{"repository_bytes": 1}',
        })),
      });
      // the size isn't used: the in-flight save's bytes are in it
      let r = await row(v.id);
      expect(r.stored_bytes).toBeNull();
      expect(Number(r.pushed_bytes_since_measured)).toBe(6789);
      // now the second save is recorded (as recordCloudVolumePush does)
      await inTransaction(async (client) => {
        await client.query(
          `UPDATE compute_cloud_volumes
              SET pushed_bytes_since_measured=pushed_bytes_since_measured + 6789,
                  meter_generation=meter_generation + 1
            WHERE id=$1`,
          [v.id],
        );
        await recordMeterEvent(client, v.id, { before: 6789, after: 13578 });
      });
      await endMeterWriter(v.id, push);
      // and the next measurement finds the same 13578: no inflated peak
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET measure_next_at=CASE WHEN id=$1 THEN NULL
                                     ELSE NOW() + interval '1 day' END`,
        [v.id],
      );
      expect(
        await measureCloudVolumeStorage({ sizer: async () => 13578 }),
      ).toEqual([{ id: v.id, outcome: "measured", bytes: 13578 }]);
      r = await row(v.id);
      expect(Number(r.stored_bytes)).toBe(13578);
      expect(await day(v.id)).toEqual({ max: 13578, closing: 13578 });
    });

    test("exit 3 (HEAD moved) and lease-held are retried within the hour", async () => {
      for (const m of ["stale", "lease"]) {
        const v = await readyVolume();
        mode(m);
        const result = await runCloudVolumeRetention(deps());
        expect(result).toEqual({
          outcomes: [
            {
              id: v.id,
              kind: "retry",
              reason: m === "stale" ? "head-moved" : "lease-held",
            },
          ],
        });
        const r = await row(v.id);
        const wait = await msFromNow(v.id, "retention_next_at");
        expect(wait).toBeGreaterThan(50 * 60_000);
        expect(wait).toBeLessThanOrEqual(60 * 60_000 + 5_000);
        expect(r.retention_blocked).toBeNull();
        expect(r.stored_bytes).toBeNull();
        expect(r.retention_error).toMatch(/retried within the hour/);
        await pool.query("DELETE FROM compute_cloud_volumes");
      }
    });

    test("history-orphaned stops retrying the volume and alerts", async () => {
      const v = await readyVolume();
      mode("orphaned");
      expect(await runCloudVolumeRetention(deps())).toEqual({
        outcomes: [{ id: v.id, kind: "orphaned" }],
      });
      const r = await row(v.id);
      expect(r.retention_blocked).toBe("history-orphaned");
      expect(r.retention_error).toMatch(/history-orphaned/);
      expect(r.retention_next_at).toBeNull();
      expect(mockErrors.some((m) => /history-orphaned/.test(m))).toBe(true);
      // never --allow-orphaned-history
      expect(runLog()).not.toContain("allow-orphaned");
      // not retried, even when due
      await pool.query(
        "UPDATE compute_cloud_volumes SET retention_next_at=NULL WHERE id=$1",
        [v.id],
      );
      mode("ok");
      expect(await runCloudVolumeRetention(deps())).toEqual({ outcomes: [] });
      const ev = await events(v.id);
      expect(
        ev.find((e) => e.action === "cloud_home_retention_failed"),
      ).toMatchObject({
        status: "failure",
        details: { reason: "history-orphaned", blocked: true },
      });
    });

    test("any other failure keeps only a fixed class, retried later", async () => {
      const v = await readyVolume();
      mode("raw");
      expect(await runCloudVolumeRetention(deps())).toEqual({
        outcomes: [
          { id: v.id, kind: "error", error_class: "failed", exit_code: 1 },
        ],
      });
      const r = await row(v.id);
      expect(r.retention_error).toBe("sb-cloud forget failed (exit 1, failed)");
      expect(await msFromNow(v.id, "retention_next_at")).toBeGreaterThan(
        5 * 3600_000,
      );
      expect(JSON.stringify([r, await events(v.id)])).not.toContain("SECRET");
    });

    test("only ready volumes with a confirmed save, never shredded ones", async () => {
      const fresh = await newVolume();
      const shredded = await readyVolume();
      await pool.query(
        "UPDATE compute_cloud_volumes SET state='deleting', password_encrypted=NULL WHERE id=$1",
        [shredded.id],
      );
      expect(await runCloudVolumeRetention(deps())).toEqual({ outcomes: [] });
      expect((await row(fresh.id)).retention_next_at).toBeNull();
    });
  },
);

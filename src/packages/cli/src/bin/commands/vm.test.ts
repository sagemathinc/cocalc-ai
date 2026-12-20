/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Command } from "commander";
import {
  buildVmSshConfigBlock,
  vmSshPort,
  resolveCliMachine,
  resolveCliProvider,
  resolveCliRegion,
  isTransientVmPollError,
  parseTtlMinutes,
  scheduledStopOptions,
  courseFundingSource,
  homeVolumeNameFor,
  registerVmCommand,
  removeVmSshConfigBlock,
  resolveVmRsyncEndpoint,
  vmListSummary,
  vmLifecycleSummary,
  vmRsyncArgs,
  vmWaitProgress,
  volumeListSummary,
  waitForCloudHomeSave,
  parseBootDiskGb,
  saveCloudHomeAndWait,
  waitForCloudHomeSaveSeq,
  cloudHomeSaveError,
} from "./vm";

describe("scheduled stop options", () => {
  it("distinguishes omitted, explicit disabled, and a duration", () => {
    assert.deepEqual(scheduledStopOptions({}), {});
    assert.deepEqual(scheduledStopOptions({ scheduledStop: false }), {
      stop_after_minutes: null,
    });
    assert.deepEqual(scheduledStopOptions({ stopAfter: "6h" }), {
      stop_after_minutes: 360,
    });
    assert.throws(
      () => scheduledStopOptions({ stopAfter: "6h", scheduledStop: false }),
      /cannot be combined/,
    );
    for (const stopAfter of ["0m", "-1h", "366d", "never"])
      assert.throws(() => scheduledStopOptions({ stopAfter }));
  });
  it("passes the stop choice through the existing start command", async () => {
    const { program, stateCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "start",
      "timer",
      "--stop-after",
      "2h",
    ]);
    assert.equal(stateCalls[0].opts.stop_after_minutes, 120);
  });
});

describe("course VM funding flags", () => {
  const payer = "10000000-0000-4000-8000-000000000001";
  const pool = "10000000-0000-4000-8000-000000000002";
  const grant = "10000000-0000-4000-8000-000000000003";
  it("requires all three UUIDs and leaves omitted personal funding unchanged", () => {
    assert.equal(courseFundingSource({}), undefined);
    for (let mask = 1; mask < 7; mask++) {
      assert.throws(
        () =>
          courseFundingSource({
            fundingPayer: mask & 1 ? payer : undefined,
            fundingPool: mask & 2 ? pool : undefined,
            fundingGrant: mask & 4 ? grant : undefined,
          }),
        /required together/,
      );
    }
    assert.throws(
      () =>
        courseFundingSource({
          fundingPayer: "bad",
          fundingPool: pool,
          fundingGrant: grant,
        }),
      /UUID/,
    );
  });
  it("passes the full source to the existing create API", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "funded-vm",
      "--funding-payer",
      payer,
      "--funding-pool",
      pool,
      "--funding-grant",
      grant,
    ]);
    assert.deepEqual(createCalls[0].funding_source, {
      kind: "course",
      payer_account_id: payer,
      pool_id: pool,
      grant_id: grant,
    });
  });
  it("rejects incomplete funding before any create request", async () => {
    const { program, createCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "funded-vm",
        "--funding-pool",
        pool,
      ]),
      /required together/,
    );
    assert.equal(createCalls.length, 0);
  });
});

function harness(
  opts: {
    projectId?: string;
    projectAuth?: boolean;
    agentAuth?: boolean;
    callbackAttempts?: number;
    createVmError?: Error;
    quotaError?: Error;
    saveError?: Error;
    apiKey?: boolean;
  } = {},
) {
  const discardCalls: any[] = [];
  const quotaCalls: any[] = [];
  const deleteVolumeCalls: any[] = [];
  const sshCalls: string[][] = [];
  const rsyncCalls: string[][] = [];
  const callbackResults: unknown[] = [];
  const ttlCalls: any[] = [];
  const createCalls: any[] = [];
  const createVolumeCalls: any[] = [];
  const machineCalls: any[] = [];
  const progressMessages: string[] = [];
  const sshAuthorizationCalls: any[] = [];
  const projectSshAuthorizationCalls: any[] = [];
  const listCalls: any[] = [];
  const projectListCalls: any[] = [];
  const catalogCalls: any[] = [];
  const accessListCalls: any[] = [];
  const accessGrantCalls: any[] = [];
  const accessRevokeCalls: any[] = [];
  const rdpCalls: any[] = [];
  const stateCalls: Array<{ action: "start" | "stop"; opts: any }> = [];
  const saveCalls: any[] = [];
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerVmCommand(program, {
    withContext: async (_command, _name, callback) => {
      let result: unknown;
      for (let attempt = 0; attempt < (opts.callbackAttempts ?? 1); attempt++) {
        result = await callback({
          globals: {},
          ...(opts.apiKey ? { apiKey: "sk-test" } : {}),
          remote: {
            user: opts.agentAuth
              ? { auth_actor: "agent", auth_project_id: opts.projectId }
              : opts.projectAuth
                ? { project_id: opts.projectId }
                : {},
          },
          hub: {
            compute: {
              getCatalog: async (callOpts: any) => {
                catalogCalls.push(callOpts);
                return {
                  provider_catalogs: {
                    gcp: { entries: [] },
                    hyperstack: {
                      entries: [
                        {
                          kind: "regions",
                          scope: "global",
                          payload: [{ name: "CANADA-1" }, { name: "NORWAY-1" }],
                        },
                      ],
                    },
                  },
                  defaults: { provider: "gcp" },
                  limits: { max_active_per_account: 3 },
                  funding_modes: [],
                };
              },
              listProviderQuotas: async (callOpts: any) => {
                quotaCalls.push(callOpts);
                if (opts.quotaError) throw opts.quotaError;
                return [
                  {
                    provider: "nebius",
                    region: "eu-north1",
                    name: "compute.instance.gpu.h100",
                    limit: 8,
                    usage: 8,
                    available: 0,
                  },
                  {
                    provider: "nebius",
                    region: "eu-north1",
                    name: "compute.instance.non-gpu.vcpu",
                    limit: 0,
                    usage: 0,
                    available: 0,
                  },
                  {
                    provider: "nebius",
                    region: "us-central1",
                    name: "compute.instance.non-gpu.vcpu",
                    limit: 0,
                    usage: 0,
                    available: 0,
                  },
                ];
              },
              listVms: async (callOpts: any) => {
                listCalls.push(callOpts);
                return [];
              },
              listProjectVms: async (callOpts: any) => {
                projectListCalls.push(callOpts);
                return [];
              },
              listVmProjectAccess: async (callOpts: any) => {
                accessListCalls.push(callOpts);
                return [];
              },
              grantVmProjectAccess: async (callOpts: any) => {
                accessGrantCalls.push(callOpts);
                return { ...callOpts, state: "pending" };
              },
              revokeVmProjectAccess: async (callOpts: any) => {
                accessRevokeCalls.push(callOpts);
                return { ...callOpts, state: "revoking" };
              },
              getVm: async () => ({
                id: "vm-id",
                name: "build-vm",
                state: "ready",
                public_ip: "203.0.113.10",
                ssh_user: "user",
                operating_system: "windows",
              }),
              authorizeSshKey: async (opts: any) => {
                sshAuthorizationCalls.push(opts);
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "ready",
                  public_ip: "203.0.113.10",
                  ssh_user: "user",
                  operating_system: "windows",
                };
              },
              authorizeProjectSshKey: async (callOpts: any) => {
                projectSshAuthorizationCalls.push(callOpts);
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "ready",
                  public_ip: "203.0.113.10",
                  ssh_user: "user",
                  operating_system: "windows",
                };
              },
              createVm: async (callOpts: any) => {
                createCalls.push(callOpts);
                if (opts.createVmError) throw opts.createVmError;
                return { id: "vm-id", name: callOpts.name, state: "requested" };
              },
              deleteVolume: async (callOpts: any) => {
                deleteVolumeCalls.push(callOpts);
                return { id: "vol-id", name: callOpts.id_or_name };
              },
              createVolume: async (opts: any) => {
                createVolumeCalls.push(opts);
                return { id: "vol-id", name: opts.name, state: "requested" };
              },
              startVm: async (opts: any) => {
                stateCalls.push({ action: "start", opts });
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "starting",
                  desired_state: "running",
                  metadata: { provider_internal: true },
                };
              },
              stopVmDiscardUnsaved: async (callOpts: any) => {
                discardCalls.push(callOpts);
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "ready",
                  desired_state: "stopped",
                  metadata: { provider_internal: true },
                };
              },
              saveCloudHome: async (callOpts: any) => {
                saveCalls.push(callOpts);
                if (opts.saveError) throw opts.saveError;
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "ready",
                  cloud_home_status: {
                    last_save_at: "2026-12-17T10:00:00.000Z",
                    last_save_ms: 14000,
                    last_save_bytes: 120,
                    last_restore_at: null,
                    saving: true,
                    error: null,
                  },
                  metadata: { provider_internal: true },
                };
              },
              stopVm: async (opts: any) => {
                stateCalls.push({ action: "stop", opts });
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "stopping",
                  desired_state: "stopped",
                  metadata: { provider_internal: true },
                };
              },
              setVmTtl: async (opts: any) => {
                ttlCalls.push(opts);
                return { id: "vm-id", name: "build-vm", ...opts };
              },
              setVmMachineType: async (opts: any) => {
                machineCalls.push(opts);
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "stopped",
                  machine_type: opts.machine_type,
                };
              },
              prepareWindowsRdp: async (callOpts: any) => {
                rdpCalls.push(callOpts);
                return {
                  id: "vm-id",
                  name: "build-vm",
                  hostname: "vm.example.test",
                  ssh_user: "user",
                  windows_user: "user",
                  windows_password: "temporary-password",
                  remote_port: 3389,
                };
              },
            },
          },
        });
      }
      callbackResults.push(result);
      return result;
    },
    progress: (message) => progressMessages.push(message),
    runSsh: (args) => sshCalls.push(args),
    runRsync: (args) => rsyncCalls.push(args),
    resolvePublicKey: (path) => ({
      path: path ?? "/home/test/.ssh/id_ed25519.pub",
      key: "ssh-ed25519 AAAATEST test@example.com",
    }),
    resolveProjectId: () => opts.projectId,
  });
  return {
    program,
    quotaCalls,
    createVolumeCalls,
    deleteVolumeCalls,
    sshCalls,
    rsyncCalls,
    callbackResults,
    ttlCalls,
    createCalls,
    machineCalls,
    progressMessages,
    sshAuthorizationCalls,
    projectSshAuthorizationCalls,
    listCalls,
    projectListCalls,
    catalogCalls,
    accessListCalls,
    accessGrantCalls,
    accessRevokeCalls,
    rdpCalls,
    stateCalls,
    saveCalls,
    discardCalls,
  };
}

describe("vm save", () => {
  it("passes the VM and a fresh idempotency key through", async () => {
    const { program, saveCalls, callbackResults } = harness();
    await program.parseAsync(["node", "cocalc", "vm", "save", "build-vm"]);
    await program.parseAsync(["node", "cocalc", "vm", "save", "build-vm"]);
    assert.equal(saveCalls.length, 2);
    assert.equal(saveCalls[0].id_or_name, "build-vm");
    assert.match(saveCalls[0].idempotency_key, /^[0-9a-f-]{36}$/);
    assert.notEqual(saveCalls[0].idempotency_key, saveCalls[1].idempotency_key);
    assert.deepEqual(Object.keys(saveCalls[0]).sort(), [
      "id_or_name",
      "idempotency_key",
    ]);
    assert.deepEqual(callbackResults[0], {
      id: "vm-id",
      name: "build-vm",
      saving: true,
      last_save_at: "2026-12-17T10:00:00.000Z",
      last_save_ms: 14000,
      last_save_bytes: 120,
    });
  });

  it("rejects a bad --timeout before saving", async () => {
    const { program, saveCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "save",
        "build-vm",
        "--wait",
        "--timeout",
        "soon",
      ]),
      /--timeout/,
    );
    assert.equal(saveCalls.length, 0);
  });

  it("--wait polls until the last save changes", async () => {
    const before = "2026-12-17T10:00:00.000Z";
    const rows = [
      { cloud_home_status: { last_save_at: before, saving: true } },
      { cloud_home_status: { last_save_at: before, saving: true } },
      {
        name: "build-vm",
        cloud_home_status: {
          last_save_at: "2026-12-17T10:20:00.000Z",
          saving: false,
        },
      },
    ];
    const polled: string[] = [];
    const final = await waitForCloudHomeSave(
      async (id) => {
        polled.push(id);
        return rows.shift();
      },
      "vm-id",
      before,
      60_000,
      0,
    );
    assert.equal(final.name, "build-vm");
    assert.deepEqual(polled, ["vm-id", "vm-id", "vm-id"]);
  });

  it("--wait fails with the save's error, or at the timeout", async () => {
    await assert.rejects(
      waitForCloudHomeSave(
        async () => ({
          cloud_home_status: {
            last_save_at: null,
            saving: false,
            error: "R2 credentials expired",
          },
        }),
        "vm-id",
        null,
        60_000,
        0,
      ),
      /saving \/home failed: R2 credentials expired/,
    );
    await assert.rejects(
      waitForCloudHomeSave(
        async () => ({
          cloud_home_status: { last_save_at: null, saving: true },
        }),
        "vm-id",
        null,
        20,
        5,
      ),
      /timed out/,
    );
  });
});

describe("vm save --wait's baseline", () => {
  const before = "2026-12-17T10:00:00.000Z";
  const after = "2026-12-17T10:01:00.000Z";

  it("is read before the save: a save done before the request returns counts", async () => {
    // the save finishes before saveCloudHome returns: the row it returns
    // already has the new save, and is idle
    let saved = false;
    const calls: string[] = [];
    const row = () => ({
      id: "vm-id",
      name: "build-vm",
      cloud_home_status: {
        last_save_at: saved ? after : before,
        saving: false,
      },
    });
    const final = await saveCloudHomeAndWait({
      getVm: async (id) => {
        calls.push(`get ${id}`);
        return row();
      },
      save: async () => {
        calls.push("save");
        saved = true;
        return row();
      },
      idOrName: "build-vm",
      timeoutMs: 60_000,
      pollMs: 0,
    });
    assert.equal(final.cloud_home_status.last_save_at, after);
    // the baseline read comes first, then the save, then polls by id
    assert.deepEqual(calls, ["get build-vm", "save", "get vm-id"]);
  });

  it("(control) a save that ends with no new save still fails", async () => {
    await assert.rejects(
      saveCloudHomeAndWait({
        getVm: async () => ({
          id: "vm-id",
          cloud_home_status: {
            last_save_at: before,
            saving: false,
            error: "exit 3",
          },
        }),
        save: async () => ({ id: "vm-id" }),
        idOrName: "build-vm",
        timeoutMs: 60_000,
        pollMs: 0,
      }),
      /saving \/home failed: exit 3/,
    );
  });
});

describe("vm save --wait's request sequence number", () => {
  const before = "2026-12-17T10:00:00.000Z";
  const after = "2026-12-17T10:01:00.000Z";
  const status = (extra: any) => ({
    id: "vm-id",
    name: "build-vm",
    cloud_home_status: { last_save_at: before, saving: true, ...extra },
  });

  it("waits for save_done_seq to reach the request, even if last_save_at changes first", async () => {
    const rows = [
      // a timer save that was already running finishes: new last_save_at,
      // but it doesn't cover request 7
      status({ last_save_at: after, save_done_seq: 6, save_done_ok: true }),
      status({ last_save_at: after, saving: false, save_done_seq: 6 }),
      status({
        last_save_at: "2026-12-17T10:02:00.000Z",
        saving: false,
        save_done_seq: 7,
        save_done_ok: true,
      }),
    ];
    const polled: string[] = [];
    const final = await saveCloudHomeAndWait({
      getVm: async (id) => {
        polled.push(id);
        return polled.length === 1
          ? status({ save_done_seq: 6 })
          : rows.shift();
      },
      save: async () => ({
        ...status({ save_request_seq: 7, save_done_seq: 6 }),
        cloud_home_save_seq: 7,
      }),
      idOrName: "build-vm",
      timeoutMs: 60_000,
      pollMs: 0,
    });
    assert.equal(final.cloud_home_status.save_done_seq, 7);
    assert.deepEqual(polled, ["build-vm", "vm-id", "vm-id", "vm-id"]);
    assert.equal(rows.length, 0);
  });

  it("a later save covering the request counts, by its recorded range", async () => {
    const final = await waitForCloudHomeSaveSeq(
      async () =>
        status({
          save_done_seq: 9,
          save_done_ok: true,
          save_outcomes: [{ from: 7, to: 9, ok: true }],
        }),
      "vm-id",
      7,
      60_000,
      0,
    );
    assert.equal(final.cloud_home_status.save_done_seq, 9);
  });

  it("without a range covering the request, its outcome is unknown (a hub without per-request outcomes)", async () => {
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () => status({ save_done_seq: 9, save_done_ok: true }),
        "vm-id",
        7,
        60_000,
        0,
      ),
      /the outcome of this save request is no longer recorded/,
    );
    // (the latest one is known)
    const final = await waitForCloudHomeSaveSeq(
      async () => status({ save_done_seq: 9, save_done_ok: true }),
      "vm-id",
      9,
      60_000,
      0,
    );
    assert.equal(final.cloud_home_status.save_done_seq, 9);
  });

  it("a request keeps the outcome of the save that first covered it", async () => {
    // request 7's save failed while saving was held; request 8's succeeded
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () =>
          status({
            saving: false,
            save_done_seq: 8,
            save_done_ok: true,
            save_outcomes: [
              { from: 1, to: 7, ok: false },
              { from: 8, to: 8, ok: true },
            ],
          }),
        "vm-id",
        7,
        60_000,
        0,
      ),
      /saving \/home failed/,
    );
    const final = await waitForCloudHomeSaveSeq(
      async () =>
        status({
          save_done_seq: 8,
          save_done_ok: true,
          save_outcomes: [
            { from: 1, to: 7, ok: false },
            { from: 8, to: 8, ok: true },
          ],
        }),
      "vm-id",
      8,
      60_000,
      0,
    );
    assert.equal(final.cloud_home_status.save_done_seq, 8);
  });

  it("while saving is held for a repair, a failed request says so", async () => {
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () =>
          status({
            saving: false,
            save_done_seq: 7,
            save_done_ok: false,
            save_outcomes: [{ from: 7, to: 7, ok: false }],
            error: "the volume's HEAD needs repair",
            save_held: {
              case: "running",
              last_save_at: before,
              alerted: false,
              volume_id: "vol-1",
            },
          }),
        "vm-id",
        7,
        60_000,
        0,
      ),
      /Saving is paused because the saved copy of \/home needs a repair\. Last confirmed save: 2026-12-17T10:00:00\.000Z\..*Please contact support and mention the reference below\. Reference: volume vol-1\./,
    );
  });

  it("an older request whose outcome isn't recorded is unknown, not failed, even while saving is held now", async () => {
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () =>
          status({
            saving: false,
            save_done_seq: 30,
            save_done_ok: false,
            save_outcomes: [{ from: 11, to: 30, ok: false }],
            save_held: {
              case: "running",
              last_save_at: before,
              alerted: true,
              volume_id: "vol-1",
            },
          }),
        "vm-id",
        3,
        60_000,
        0,
      ),
      (err: any) => {
        assert.match(
          err.message,
          /^the outcome of this save request is no longer recorded/,
        );
        assert.match(err.message, /Currently: Saving is paused/);
        assert.doesNotMatch(err.message, /^saving \/home failed/);
        return true;
      },
    );
  });

  it("fails when the save covering the request failed", async () => {
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () =>
          status({
            saving: false,
            save_done_seq: 7,
            save_done_ok: false,
            error: "exit 3",
          }),
        "vm-id",
        7,
        60_000,
        0,
      ),
      /saving \/home failed: exit 3/,
    );
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () =>
          status({ saving: false, save_done_seq: 7, save_done_ok: false }),
        "vm-id",
        7,
        60_000,
        0,
      ),
      /the save failed/,
    );
  });

  it("times out while the request isn't covered", async () => {
    await assert.rejects(
      waitForCloudHomeSaveSeq(
        async () => status({ save_done_seq: 6, save_done_ok: true }),
        "vm-id",
        7,
        20,
        5,
      ),
      /timed out/,
    );
  });
});

describe("vm save's cooldown", () => {
  it("is shown as the hub's plain message", async () => {
    const { program } = harness({
      saveError: new Error(
        "Error: /home of compute VM 'build-vm' was saved less than a minute ago; try again in 42 s",
      ),
    });
    await assert.rejects(
      program.parseAsync(["node", "cocalc", "vm", "save", "build-vm"]),
      (err: any) => {
        assert.equal(
          err.message,
          "/home of compute VM 'build-vm' was saved less than a minute ago; try again in 42 s",
        );
        assert.equal(err.code, "cloud_home_save_cooldown");
        return true;
      },
    );
  });

  it("(control) other refusals keep their message and code", () => {
    const err = cloudHomeSaveError(
      Object.assign(new Error("not running"), { code: 409 }),
    );
    assert.equal(err.message, "not running");
    assert.equal((err as any).code, 409);
  });
});

describe("vm stop --discard-unsaved", () => {
  it("calls stopVmDiscardUnsaved, not stopVm", async () => {
    const { program, discardCalls, stateCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "stop",
      "build-vm",
      "--discard-unsaved",
    ]);
    assert.equal(stateCalls.length, 0);
    assert.equal(discardCalls.length, 1);
    assert.equal(discardCalls[0].id_or_name, "build-vm");
    assert.match(discardCalls[0].idempotency_key, /^[0-9a-f-]{36}$/);
  });

  it("(control) a plain stop saves first, as before", async () => {
    const { program, discardCalls, stateCalls } = harness();
    await program.parseAsync(["node", "cocalc", "vm", "stop", "build-vm"]);
    assert.equal(discardCalls.length, 0);
    assert.equal(stateCalls[0].action, "stop");
  });

  it("needs a cookie-backed session: refuses an API key or an agent", async () => {
    for (const opts of [{ apiKey: true }, { agentAuth: true }]) {
      const { program, discardCalls, stateCalls } = harness(opts);
      await assert.rejects(
        program.parseAsync([
          "node",
          "cocalc",
          "vm",
          "stop",
          "build-vm",
          "--discard-unsaved",
        ]),
        (err: any) => {
          assert.match(err.message, /cookie-backed session with fresh auth/);
          assert.equal(err.code, "fresh_auth_required");
          return true;
        },
      );
      assert.equal(discardCalls.length, 0);
      assert.equal(stateCalls.length, 0);
    }
  });

  it("applies only to vm stop", async () => {
    const { program, discardCalls, stateCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "start",
        "build-vm",
        "--discard-unsaved",
      ]),
      /--discard-unsaved applies only to vm stop/,
    );
    assert.equal(discardCalls.length + stateCalls.length, 0);
  });
});

describe("--boot-disk-gb", () => {
  it("is a positive whole number of GB", () => {
    assert.equal(parseBootDiskGb(undefined), undefined);
    assert.equal(parseBootDiskGb("250"), 250);
    assert.equal(parseBootDiskGb(" 40 "), 40);
    for (const bad of ["abc", "", "0", "-5", "12.5", "1e3", "0x10", "40GB"]) {
      assert.throws(
        () => parseBootDiskGb(bad),
        /--boot-disk-gb must be a positive whole number of GB/,
        bad,
      );
    }
  });

  it("vm start refuses a bad size before any request", async () => {
    const { program, stateCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "start",
        "build-vm",
        "--boot-disk-gb",
        "abc",
      ]),
      /--boot-disk-gb must be a positive whole number of GB, not 'abc'/,
    );
    assert.equal(stateCalls.length, 0);
  });

  it("vm start passes a good size", async () => {
    const { program, stateCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "start",
      "build-vm",
      "--boot-disk-gb",
      "250",
    ]);
    assert.equal(stateCalls[0].opts.boot_disk_gb, 250);
  });

  it("vm create refuses a bad size before creating anything", async () => {
    const { program, createCalls, createVolumeCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "plain",
        "--no-ssh-key",
        "--home-size-gb",
        "50",
        "--boot-disk-gb",
        "0",
      ]),
      /--boot-disk-gb must be a positive whole number of GB/,
    );
    assert.equal(createVolumeCalls.length, 0);
    assert.equal(createCalls.length, 0);
  });
});

describe("vm project access", () => {
  it("lists access grants for one account-owned VM", async () => {
    const { program, accessListCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "access",
      "list",
      "build-vm",
      "--include-revoked",
    ]);
    assert.deepEqual(accessListCalls, [
      { id_or_name: "build-vm", include_revoked: true },
    ]);
  });

  it("grants and revokes project access with idempotency keys", async () => {
    const { program, accessGrantCalls, accessRevokeCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "access",
      "grant",
      "build-vm",
      "--project",
      "project-id",
    ]);
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "access",
      "revoke",
      "build-vm",
      "--project",
      "project-id",
    ]);
    assert.equal(accessGrantCalls[0]?.id_or_name, "build-vm");
    assert.equal(accessGrantCalls[0]?.project_id, "project-id");
    assert.match(accessGrantCalls[0]?.idempotency_key, /^[0-9a-f-]{36}$/);
    assert.equal(accessRevokeCalls[0]?.id_or_name, "build-vm");
    assert.equal(accessRevokeCalls[0]?.project_id, "project-id");
    assert.match(accessRevokeCalls[0]?.idempotency_key, /^[0-9a-f-]{36}$/);
  });

  it("rejects project-scoped authentication", async () => {
    const { program } = harness({
      projectId: "project-id",
      projectAuth: true,
    });
    await assert.rejects(
      program.parseAsync(["node", "cocalc", "vm", "access", "list"]),
      /account authentication/,
    );
  });
});

describe("vm catalog", () => {
  it("queries and selects the live provider catalog", async () => {
    const { program, catalogCalls, callbackResults } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "catalog",
      "--provider",
      "gcp",
    ]);
    assert.deepEqual(catalogCalls, [{}]);
    assert.deepEqual(callbackResults[0], {
      provider: "gcp",
      catalog: { entries: [] },
      defaults: { provider: "gcp" },
      limits: { max_active_per_account: 3 },
      funding_modes: [],
    });
  });
});

describe("vm quotas", () => {
  it("lists the Nebius quotas, filtered by region and name", async () => {
    const { program, quotaCalls, callbackResults } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "quotas",
      "--region",
      "eu-north1",
      "--name",
      "compute.instance.non-gpu",
    ]);
    assert.deepEqual(quotaCalls, [{ provider: "nebius" }]);
    assert.deepEqual(callbackResults[0], [
      {
        provider: "nebius",
        region: "eu-north1",
        name: "compute.instance.non-gpu.vcpu",
        limit: 0,
        usage: 0,
        available: 0,
      },
    ]);
  });

  it("refuses other providers before any request", async () => {
    const { program, quotaCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "quotas",
        "--provider",
        "gcp",
      ]),
      /nebius only/,
    );
    assert.deepEqual(quotaCalls, []);
  });

  it("passes the hub's admin refusal through", async () => {
    const { program } = harness({ quotaError: new Error("not authorized") });
    await assert.rejects(
      program.parseAsync(["node", "cocalc", "vm", "quotas"]),
      /not authorized/,
    );
  });

  it("rejects project-scoped authentication", async () => {
    const { program, quotaCalls } = harness({
      projectId: "project-id",
      projectAuth: true,
    });
    await assert.rejects(
      program.parseAsync(["node", "cocalc", "vm", "quotas"]),
      /account authentication/,
    );
    assert.deepEqual(quotaCalls, []);
  });
});

describe("vm list scope", () => {
  it("defaults project authentication to the current project", async () => {
    const { program, listCalls, projectListCalls } = harness({
      projectId: "project-id",
      projectAuth: true,
    });
    await program.parseAsync(["node", "cocalc", "vm", "list"]);
    assert.equal(projectListCalls.length, 1);
    assert.equal(listCalls.length, 0);
  });

  it("uses the project-scoped listing for agent authentication", async () => {
    const { program, listCalls, projectListCalls } = harness({
      projectId: "project-id",
      agentAuth: true,
    });
    await program.parseAsync(["node", "cocalc", "vm", "list"]);
    assert.equal(projectListCalls.length, 1);
    assert.equal(listCalls.length, 0);
  });

  it("uses COCALC_PROJECT_ID as the account-authenticated default filter", async () => {
    const { program, listCalls, projectListCalls } = harness({
      projectId: "project-id",
    });
    await program.parseAsync(["node", "cocalc", "vm", "list"]);
    assert.deepEqual(projectListCalls, [
      { project_id: "project-id", include_deleted: false },
    ]);
    assert.equal(listCalls.length, 0);
  });

  it("uses the collaborator-aware listing for an explicit project", async () => {
    const { program, listCalls, projectListCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "list",
      "--project",
      "project-id",
    ]);
    assert.deepEqual(projectListCalls, [
      { project_id: "project-id", include_deleted: false },
    ]);
    assert.equal(listCalls.length, 0);
  });

  it("lists the whole account only when account authentication is available", async () => {
    const { program, listCalls } = harness({ projectId: "project-id" });
    await program.parseAsync(["node", "cocalc", "vm", "list", "--all"]);
    assert.equal(listCalls[0]?.project_id, undefined);
  });
});

describe("vm availability", () => {
  it("allows a project agent to start and stop existing VMs", async () => {
    const { program, stateCalls } = harness({
      projectId: "project-id",
      agentAuth: true,
    });
    await program.parseAsync(["node", "cocalc", "vm", "start", "build-vm"]);
    await program.parseAsync(["node", "cocalc", "vm", "stop", "build-vm"]);
    assert.deepEqual(
      stateCalls.map(({ action, opts }) => ({
        action,
        id_or_name: opts.id_or_name,
      })),
      [
        { action: "start", id_or_name: "build-vm" },
        { action: "stop", id_or_name: "build-vm" },
      ],
    );
  });

  it("keeps one mutation identity while waiting for agent approval", async () => {
    const { program, stateCalls } = harness({
      projectId: "project-id",
      agentAuth: true,
      callbackAttempts: 2,
    });
    await program.parseAsync(["node", "cocalc", "vm", "stop", "build-vm"]);
    assert.equal(stateCalls.length, 2);
    assert.equal(
      stateCalls[0].opts.idempotency_key,
      stateCalls[1].opts.idempotency_key,
    );
  });

  it("summarizes lifecycle results without internal provider metadata", () => {
    assert.deepEqual(
      vmLifecycleSummary({
        id: "vm-id",
        name: "build-vm",
        state: "ready",
        desired_state: "running",
        provider: "gcp",
        machine_type: "e2-standard-2",
        operating_system: "linux",
        effective_pricing_model: "spot",
        zone: "us-west1-a",
        public_hostname: "vm.example.test",
        public_ip: "203.0.113.10",
        ssh_alias: "build-vm",
        expires_at: null,
        metadata: { large: "internal record" },
      }),
      {
        id: "vm-id",
        name: "build-vm",
        state: "ready",
        desired_state: "running",
        provider: "gcp",
        machine: "e2-standard-2",
        os: "Linux",
        pricing: "Spot",
        zone: "us-west1-a",
        hostname: "vm.example.test",
        ip: "203.0.113.10",
        ssh_alias: "build-vm",
        expires: "never",
        stops: "never",
        stop_after_minutes: null,
      },
    );
  });

  it("uses compact lifecycle output unless --long is requested", async () => {
    const compact = harness();
    await compact.program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "start",
      "build-vm",
    ]);
    assert.equal("metadata" in (compact.callbackResults[0] as object), false);
    assert.match(compact.progressMessages[0], /Requesting start/);

    const full = harness();
    await full.program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "start",
      "build-vm",
      "--long",
    ]);
    assert.deepEqual((full.callbackResults[0] as any).metadata, {
      provider_internal: true,
    });
  });
});

describe("vm create with a new /home volume", () => {
  it("creates the volume, then the VM with it, and leaves a fixed boot disk to the server", async () => {
    const { program, createCalls, createVolumeCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "GPU Box",
      "--provider",
      "hyperstack",
      "--region",
      "CANADA-1",
      "--machine",
      "n3-A100x1",
      "--home-size-gb",
      "100",
      "--no-ssh-key",
    ]);
    assert.equal(createVolumeCalls.length, 1);
    assert.deepEqual(
      {
        name: createVolumeCalls[0].name,
        provider: createVolumeCalls[0].provider,
        region: createVolumeCalls[0].region,
        size_gb: createVolumeCalls[0].size_gb,
      },
      {
        name: "gpu-box-home",
        provider: "hyperstack",
        region: "CANADA-1",
        size_gb: 100,
      },
    );
    assert.equal(createCalls[0].home_volume, "gpu-box-home");
    assert.equal(createCalls[0].boot_disk_gb, undefined);
  });

  it("(control) a GCP VM still gets the default boot disk", async () => {
    const { program, createCalls, createVolumeCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "plain",
      "--no-ssh-key",
    ]);
    assert.equal(createVolumeCalls.length, 0);
    assert.equal(createCalls[0].boot_disk_gb, 20);
  });

  it("refuses both an existing and a new /home volume", async () => {
    const { program } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "both",
        "--home-volume",
        "old",
        "--home-size-gb",
        "50",
      ]),
      /only one of --home-volume and --home-size-gb/,
    );
  });

  it("deletes the new /home volume when the VM is rejected", async () => {
    const { program, createVolumeCalls, deleteVolumeCalls } = harness({
      createVmError: new Error(
        "compute volume is in a different provider location",
      ),
    });
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "GPU Box",
        "--provider",
        "hyperstack",
        "--region",
        "CANADA-1",
        "--machine",
        "n3-A100x1",
        "--home-size-gb",
        "100",
        "--no-ssh-key",
      ]),
      /different provider location/,
    );
    assert.equal(createVolumeCalls.length, 1);
    assert.deepEqual(
      deleteVolumeCalls.map((c) => c.id_or_name),
      ["gpu-box-home"],
    );
  });

  it("(control) a rejected VM with an existing volume deletes nothing", async () => {
    const { program, deleteVolumeCalls } = harness({
      createVmError: new Error("nope"),
    });
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "box",
        "--no-ssh-key",
      ]),
      /nope/,
    );
    assert.equal(deleteVolumeCalls.length, 0);
  });

  it("requires --region where the provider has no default, listing regions", async () => {
    const { program, createCalls } = harness();
    await assert.rejects(
      program.parseAsync([
        "node",
        "cocalc",
        "vm",
        "create",
        "box",
        "--provider",
        "hyperstack",
        "--machine",
        "n1-cpu-medium",
        "--home-size-gb",
        "50",
        "--no-ssh-key",
      ]),
      /--region is required for Hyperstack; available: CANADA-1, NORWAY-1/,
    );
    assert.equal(createCalls.length, 0);
  });

  it("(control) GCP keeps its default region", async () => {
    const ctx = { hub: { compute: { getCatalog: async () => ({}) } } };
    assert.equal(await resolveCliRegion(ctx, "gcp", undefined), "us-central1");
    assert.equal(
      await resolveCliRegion(ctx, "hyperstack", "NORWAY-1"),
      "NORWAY-1",
    );
  });

  it("names the volume after the VM, within the volume name rules", () => {
    assert.equal(homeVolumeNameFor("My GPU Box!"), "my-gpu-box-home");
    assert.equal(homeVolumeNameFor("123"), "vm-home");
    assert.match(homeVolumeNameFor("a".repeat(60)), /^[a-z][a-z0-9-]{0,31}$/);
  });
});

describe("vm create", () => {
  it("creates an account-owned VM without a project grant", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "account-vm",
      "--no-ssh-key",
    ]);
    assert.equal(createCalls[0]?.project_id, undefined);
    assert.equal(createCalls[0]?.configure_project_ssh, false);
  });

  it("defaults to the attached project's deploy key", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "project-key",
      "--project",
      "project-id",
    ]);
    assert.equal(createCalls[0]?.ssh_public_key, undefined);
    assert.equal(createCalls[0]?.configure_project_ssh, true);
    assert.equal(createCalls[0]?.gpu_count, undefined);
    assert.equal(createCalls[0]?.operating_system, "linux");
  });

  it("passes an explicit fixed GPU count", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "l4-vm",
      "--project",
      "project-id",
      "--machine",
      "g2-standard-4",
      "--gpu-type",
      "nvidia-l4",
      "--gpu-count",
      "1",
    ]);
    assert.equal(createCalls[0]?.gpu_count, 1);
  });

  it("passes an explicit Nebius provider platform", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "h200-vm",
      "--provider",
      "nebius",
      "--region",
      "eu-north1",
      "--machine",
      "1gpu-16vcpu-200gb",
      "--provider-platform",
      "gpu-h200-sxm",
    ]);
    assert.deepEqual(createCalls[0]?.provider_spec, {
      platform: "gpu-h200-sxm",
    });
  });

  it("creates Windows with its safer boot-disk default", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "windows-vm",
      "--project",
      "project-id",
      "--os",
      "windows",
    ]);
    assert.equal(createCalls[0]?.operating_system, "windows");
    assert.equal(createCalls[0]?.boot_disk_gb, 80);
  });

  it("can deliberately create without an initial SSH key", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "keyless",
      "--project",
      "project-id",
      "--no-ssh-key",
    ]);
    assert.equal(createCalls[0]?.ssh_public_key, "");
    assert.equal(createCalls[0]?.configure_project_ssh, false);
  });

  it("accepts the literal public key shown by the web UI", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "inline-key",
      "--project",
      "project-id",
      "--ssh-public-key-value",
      "ssh-ed25519 AAAAUSER user@example.com",
    ]);
    assert.equal(
      createCalls[0]?.ssh_public_key,
      "ssh-ed25519 AAAAUSER user@example.com",
    );
    assert.equal(createCalls[0]?.configure_project_ssh, true);
  });

  it("can use a custom key without maintaining the project SSH alias", async () => {
    const { program, createCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "custom-key",
      "--project",
      "project-id",
      "--ssh-public-key-value",
      "ssh-ed25519 AAAAUSER user@example.com",
      "--no-configure-project-ssh",
    ]);
    assert.equal(createCalls[0]?.configure_project_ssh, false);
  });

  it("reports when provider provisioning is queued", async () => {
    const { program, progressMessages } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "create",
      "status-vm",
      "--project",
      "project-id",
      "--zone",
      "us-west1-a",
      "--machine",
      "e2-standard-2",
      "--no-ssh-key",
    ]);
    assert.deepEqual(progressMessages, [
      "[vm create] Submitting 'status-vm' (gcp, linux, e2-standard-2, us-west1-a)...",
      "[vm create] Provider provisioning queued for 'status-vm' (id vm-id).",
    ]);
  });
});

describe("vm ttl", () => {
  it("parses human durations and extends an existing deadline", async () => {
    assert.equal(parseTtlMinutes("2h"), 120);
    const { program, ttlCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "ttl",
      "build-vm",
      "--extend",
      "2h",
    ]);
    assert.equal(ttlCalls[0]?.id_or_name, "build-vm");
    assert.equal(ttlCalls[0]?.extend_minutes, 120);
    assert.equal(typeof ttlCalls[0]?.idempotency_key, "string");
  });

  it("clears the deadline explicitly", async () => {
    const { program, ttlCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "ttl",
      "build-vm",
      "--clear",
    ]);
    assert.equal(ttlCalls[0]?.ttl_minutes, null);
  });
});

describe("vm machine", () => {
  it("changes the machine type through the account control plane", async () => {
    const { program, machineCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "machine",
      "build-vm",
      "n2d-standard-8",
    ]);
    assert.equal(machineCalls[0]?.id_or_name, "build-vm");
    assert.equal(machineCalls[0]?.machine_type, "n2d-standard-8");
    assert.equal(typeof machineCalls[0]?.idempotency_key, "string");
    // nothing else unless asked
    assert.equal("region" in machineCalls[0], false);
    assert.equal("provider" in machineCalls[0], false);
  });

  it("passes another provider and region through", async () => {
    const { program, machineCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "machine",
      "build-vm",
      "n3-A100x1",
      "--provider",
      "hyperstack",
      "--region",
      "CANADA-1",
    ]);
    assert.equal(machineCalls[0]?.machine_type, "n3-A100x1");
    assert.equal(machineCalls[0]?.provider, "hyperstack");
    assert.equal(machineCalls[0]?.region, "CANADA-1");
  });
});

describe("vm ssh", () => {
  it("opens an interactive SSH session when no command is supplied", async () => {
    const { program, sshCalls, callbackResults, sshAuthorizationCalls } =
      harness();
    await program.parseAsync(["node", "cocalc", "vm", "ssh", "build-vm"]);
    assert.deepEqual(sshCalls[0]?.slice(-1), ["user@203.0.113.10"]);
    assert.equal(
      sshAuthorizationCalls[0]?.ssh_public_key,
      "ssh-ed25519 AAAATEST test@example.com",
    );
    assert.deepEqual(callbackResults, [undefined]);
  });

  it("authorizes SSH through the current project identity", async () => {
    const projectId = "af027aca-e308-41c2-b528-a3e73de50996";
    const { program, projectSshAuthorizationCalls, sshAuthorizationCalls } =
      harness({ projectId, projectAuth: true });
    await program.parseAsync(["node", "cocalc", "vm", "ssh", "build-vm"]);
    assert.equal(projectSshAuthorizationCalls[0]?.project_id, projectId);
    assert.equal(
      projectSshAuthorizationCalls[0]?.ssh_public_key,
      "ssh-ed25519 AAAATEST test@example.com",
    );
    assert.equal(sshAuthorizationCalls.length, 0);
  });

  it("passes a remote command and option-like arguments through to SSH", async () => {
    const { program, sshCalls, callbackResults } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "ssh",
      "build-vm",
      "ls",
      "-la",
    ]);
    assert.deepEqual(sshCalls[0]?.slice(-3), [
      "user@203.0.113.10",
      "ls",
      "-la",
    ]);
    assert.deepEqual(callbackResults, [undefined]);
  });
});

describe("vm rdp", () => {
  it("returns a private tunnel and freshly rotated credentials", async () => {
    const { program, callbackResults, rdpCalls } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "rdp",
      "build-vm",
      "--local-port",
      "14489",
    ]);

    assert.equal(rdpCalls[0]?.id_or_name, "vm-id");
    assert.deepEqual(callbackResults[0], {
      id: "vm-id",
      name: "build-vm",
      rdp_address: "127.0.0.1:14489",
      username: "user",
      password: "temporary-password",
      tunnel_command:
        'ssh "-N" "-o" "ExitOnForwardFailure=yes" "-L" "14489:127.0.0.1:3389" "-o" "ForwardAgent=no" "-o" "StrictHostKeyChecking=accept-new" "user@203.0.113.10"',
      note: "TCP 3389 is not public. Keep the SSH tunnel open while using RDP.",
    });
  });
});

describe("vm rsync", () => {
  it("passes ordinary rsync options and resolves a destination VM", async () => {
    const { program, rsyncCalls, callbackResults } = harness();
    await program.parseAsync([
      "node",
      "cocalc",
      "vm",
      "rsync",
      "-az",
      "./src/",
      "build-vm:/home/user/src/",
    ]);
    assert.deepEqual(rsyncCalls[0]?.slice(-3), [
      "-az",
      "./src/",
      "user@203.0.113.10:/home/user/src/",
    ]);
    assert.deepEqual(callbackResults, [undefined]);
  });

  it("resolves a source VM endpoint", () => {
    const args = vmRsyncArgs(
      {
        id: "vm-id",
        name: "build-vm",
        state: "ready",
        public_ip: "203.0.113.10",
        ssh_user: "user",
      },
      ["-a", "build-vm:/home/user/dist/", "./dist/"],
      {},
    );
    assert.equal(args.at(-2), "user@203.0.113.10:/home/user/dist/");
    assert.equal(
      resolveVmRsyncEndpoint(["build-vm:/home/user", "."]).vm,
      "build-vm",
    );
  });

  it("rejects remote-to-remote and transport overrides", () => {
    assert.throws(
      () => resolveVmRsyncEndpoint(["one:/home/user", "two:/home/user"]),
      /exactly one VM endpoint/,
    );
    assert.throws(
      () =>
        vmRsyncArgs(
          {
            id: "vm-id",
            name: "build-vm",
            state: "ready",
            public_ip: "203.0.113.10",
          },
          ["-e", "ssh -A", ".", "build-vm:/home/user"],
          {},
        ),
      /use --identity/,
    );
  });
});

describe("vm list", () => {
  it("uses a compact operational summary by default", () => {
    assert.deepEqual(
      vmListSummary([
        {
          id: "vm-id",
          name: "build-vm",
          state: "ready",
          machine_type: "e2-standard-2",
          effective_pricing_model: "spot",
          zone: "us-central1-a",
          public_ip: "203.0.113.10",
          expires_at: "2026-08-04T00:00:00.000Z",
          project_id: "project-id",
          metadata: { deliberately: "omitted" },
        },
      ]),
      [
        {
          name: "build-vm",
          state: "ready",
          machine: "e2-standard-2",
          os: "Linux",
          pricing: "Spot",
          zone: "us-central1-a",
          ip: "203.0.113.10",
          expires: "2026-08-04T00:00:00.000Z",
          stops: "never",
          project: "project-id",
        },
      ],
    );
  });
});

describe("vm wait", () => {
  it("retries transient hub socket failures but not provider failures", () => {
    assert.equal(
      isTransientVmPollError(new Error("socket has been disconnected")),
      true,
    );
    assert.equal(
      isTransientVmPollError(new Error("connection closed before reply")),
      true,
    );
    assert.equal(
      isTransientVmPollError(new Error("provider provisioning failed")),
      false,
    );
  });

  it("explains retryable Spot capacity recovery", () => {
    assert.match(
      vmWaitProgress({
        state: "recovering",
        zone: "us-central1-a",
        error: "ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS",
        spot_recovery_state: {},
      }) ?? "",
      /Spot capacity is unavailable in us-central1-a; retrying automatically/,
    );
    assert.equal(vmWaitProgress({ state: "ready" }), undefined);
  });
});

describe("vm volume list", () => {
  it("uses a compact storage summary by default", () => {
    assert.deepEqual(
      volumeListSummary([
        {
          name: "build-cache",
          state: "ready",
          size_gb: 50,
          zone: "us-central1-a",
          attachment_state: "detached",
          attached_vm_id: null,
          monthly_price_per_gb: "0.100000",
        },
      ]),
      [
        {
          name: "build-cache",
          state: "ready",
          size_gb: 50,
          zone: "us-central1-a",
          attachment: "detached",
          vm: "",
          monthly_usd: 5,
        },
      ],
    );
  });
});

describe("vm ssh-config", () => {
  it("replaces only the matching managed block", () => {
    const oldBlock = buildVmSshConfigBlock({
      alias: "build-vm",
      hostname: "203.0.113.1",
      username: "user",
      identity: "/home/user/.ssh/id_ed25519",
    });
    const content = `Host personal\n  HostName example.com\n\n${oldBlock}`;
    const removed = removeVmSshConfigBlock(content, "build-vm");
    assert.equal(removed.removed, true);
    assert.match(removed.content, /Host personal/);
    assert.doesNotMatch(removed.content, /203\.0\.113\.1/);
  });

  it("writes a locked-down direct SSH entry", () => {
    const block = buildVmSshConfigBlock({
      alias: "build-vm",
      hostname: "203.0.113.10",
      username: "user",
      identity: "/home/user/.ssh/id_ed25519",
    });
    assert.match(block, /Host build-vm/);
    assert.match(block, /HostName 203\.0\.113\.10/);
    assert.match(block, /ForwardAgent no/);
    assert.match(block, /IdentitiesOnly yes/);
    assert.match(block, /StrictHostKeyChecking accept-new/);
    // no Port line for 22
    assert.doesNotMatch(block, /Port /);
  });

  it("adds the VM's SSH port when its provider maps port 22 elsewhere", () => {
    const block = buildVmSshConfigBlock({
      alias: "gpu-pod",
      hostname: "203.0.113.7",
      username: "user",
      port: vmSshPort({ public_ssh_port: 31022 }),
    });
    assert.match(block, /HostName 203\.0\.113\.7\n {2}Port 31022\n/);
    assert.equal(vmSshPort({ public_ssh_port: null }), 22);
    assert.equal(vmSshPort({}), 22);
  });
});

describe("vm create --provider default", () => {
  const ctx = (catalog: any) => ({
    hub: { compute: { getCatalog: async () => catalog } },
  });
  it("an explicit --provider is used as given", async () => {
    assert.equal(
      await resolveCliProvider(ctx({ providers: ["nebius"] }), "hyperstack"),
      "hyperstack",
    );
  });
  it("without one: the site's default provider (the first turned on), never GCP by itself", async () => {
    assert.equal(
      await resolveCliProvider(
        ctx({ defaults: { provider: "nebius" }, providers: ["nebius"] }),
        undefined,
      ),
      "nebius",
    );
  });
  it("refuses when the site has no provider turned on", async () => {
    await assert.rejects(
      resolveCliProvider(ctx({ providers: [] }), undefined),
      /no VM provider is turned on/,
    );
  });
});

describe("vm create --machine default", () => {
  const ctx = (catalog: any) => ({
    hub: { compute: { getCatalog: async () => catalog } },
  });
  it("an explicit --machine is used as given", async () => {
    assert.equal(await resolveCliMachine(ctx({}), "nebius", "x"), "x");
  });
  it("GCP keeps e2-standard-2", async () => {
    assert.equal(
      await resolveCliMachine(ctx({}), "gcp", undefined),
      "e2-standard-2",
    );
  });
  it("the site's default machine, only for the site's default provider", async () => {
    const catalog = {
      defaults: { provider: "nebius", machine_type: "cpu-d3-4vcpu-16gb" },
    };
    assert.equal(
      await resolveCliMachine(ctx(catalog), "nebius", undefined),
      "cpu-d3-4vcpu-16gb",
    );
    await assert.rejects(
      resolveCliMachine(ctx(catalog), "hyperstack", undefined),
      /--machine is required for hyperstack/,
    );
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Command } from "commander";
import {
  buildVmSshConfigBlock,
  isTransientVmPollError,
  parseTtlMinutes,
  scheduledStopOptions,
  courseFundingSource,
  registerVmCommand,
  removeVmSshConfigBlock,
  resolveVmRsyncEndpoint,
  vmListSummary,
  vmLifecycleSummary,
  vmRsyncArgs,
  vmWaitProgress,
  volumeListSummary,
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
      "--accept-course-retention",
    ]);
    assert.deepEqual(createCalls[0].funding_source, {
      kind: "course",
      payer_account_id: payer,
      pool_id: pool,
      grant_id: grant,
    });
    // the version of the terms that this CLI shows
    assert.equal(createCalls[0].accept_course_retention, 2);
  });
  it("creates no course VM without accepting how long its disk is kept", async () => {
    const funding = ["--funding-payer", payer, "--funding-pool", pool];
    for (const [args, error] of [
      [[...funding, "--funding-grant", grant], /30 days.*then deletes it/],
      [["--accept-course-retention"], /requires the course funding payer/],
    ] as const) {
      const { program, createCalls } = harness();
      await assert.rejects(
        program.parseAsync(["node", "cocalc", "vm", "create", "x", ...args]),
        error,
      );
      assert.equal(createCalls.length, 0);
    }
    const { program, createCalls } = harness();
    await program.parseAsync(["node", "cocalc", "vm", "create", "mine"]);
    assert.equal(createCalls[0].accept_course_retention, undefined);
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
    /** what getVm answers, one after the other: the last one again and again */
    vms?: any[];
  } = {},
) {
  const sshCalls: string[][] = [];
  const rsyncCalls: string[][] = [];
  const callbackResults: unknown[] = [];
  const ttlCalls: any[] = [];
  const createCalls: any[] = [];
  const deleteCalls: any[] = [];
  const saveCalls: any[] = [];
  const decideCalls: any[] = [];
  const jsonLines: any[] = [];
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
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerVmCommand(program, {
    withContext: async (_command, _name, callback) => {
      let result: unknown;
      for (let attempt = 0; attempt < (opts.callbackAttempts ?? 1); attempt++) {
        result = await callback({
          globals: {},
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
                  provider_catalogs: { gcp: { entries: [] } },
                  defaults: { provider: "gcp" },
                  limits: { max_active_per_account: 3 },
                  funding_modes: [],
                };
              },
              listVms: async (callOpts: any) => {
                listCalls.push(callOpts);
                return opts.vms ?? [];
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
              getVm: async () => {
                if (opts.vms) {
                  const next =
                    opts.vms.length > 1 ? opts.vms.shift() : opts.vms[0];
                  if (next instanceof Error) throw next;
                  return next;
                }
                return {
                  id: "vm-id",
                  name: "build-vm",
                  state: "ready",
                  public_ip: "203.0.113.10",
                  ssh_user: "user",
                  operating_system: "windows",
                };
              },
              listHeldServers: async () => [{ vm_id: "held-1" }],
              decideHeldServer: async (callOpts: any) => {
                decideCalls.push(callOpts);
              },
              saveVmHome: async (callOpts: any) => {
                saveCalls.push(callOpts);
                return opts.vms![0];
              },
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
              createVm: async (opts: any) => {
                createCalls.push(opts);
                return { id: "vm-id", name: opts.name, state: "requested" };
              },
              deleteVm: async (opts: any) => {
                deleteCalls.push(opts);
                return { id: "vm-id", state: "deleting" };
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
    writeJsonLine: (line) => jsonLines.push(JSON.parse(JSON.stringify(line))),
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
    sshCalls,
    rsyncCalls,
    callbackResults,
    ttlCalls,
    createCalls,
    deleteCalls,
    saveCalls,
    decideCalls,
    jsonLines,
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
  };
}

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

describe("a cloud drive", () => {
  const run = async (...args: string[]) => {
    const calls = harness();
    await calls.program.parseAsync(["node", "cocalc", "vm", ...args]);
    return calls;
  };
  const create = ["create", "box", "--region", "r", "--machine", "m"];
  it("is asked for, and deleted, only if the command says so", async () => {
    const [plain, cloud] = [
      await run(...create, "--no-ssh-key"),
      await run(...create, "--no-ssh-key", "--cloud-home"),
    ].map(({ createCalls }) => createCalls[0]);
    assert.equal("cloud_home" in plain, false);
    assert.equal(cloud.cloud_home, true);
    const [kept, deleted] = [
      await run("delete", "box"),
      await run("delete", "box", "--delete-home"),
    ].map(({ deleteCalls }) => deleteCalls[0]);
    assert.equal("delete_home" in kept, false);
    assert.equal(deleted.delete_home, true);
  });

  const box = (state: string, cloud_home?: object) => ({
    id: "box-id",
    name: "box",
    state,
    desired_state: "running",
    metadata: { cloud_home: true },
    ...(cloud_home ? { cloud_home } : {}),
  });
  const plain = { ...box("ready"), metadata: {} };
  const home = {
    last_good_save_at: "2026-12-25T10:00:00.000Z",
    failing_since: null,
    restore: null,
    stored_bytes: 5e9,
    usd_per_month: "0.25",
  };
  const drive = async (vms: any[], ...args: string[]) => {
    const calls = harness({ vms });
    await calls.program.parseAsync(["node", "cocalc", "vm", "drive", ...args]);
    return calls;
  };

  it("has a status with all that the site says about it, of one or of all", async () => {
    const deletes_at = "2027-01-24T10:00:00.000Z";
    const vm = { ...box("ready", home), deletes_at };
    const status = {
      vm_id: "box-id",
      name: "box",
      vm_state: "ready",
      desired_state: "running",
      vm_error: null,
      deletes_at,
      cloud_drive: true,
      status_available: true,
      ...home,
    };
    const one = await drive([vm], "status", "box");
    assert.deepEqual(one.callbackResults, [status]);
    const all = await drive([plain, vm], "status");
    assert.deepEqual(all.callbackResults, [[status]]);
    await assert.rejects(
      drive([plain], "status", "box"),
      /'box' has no cloud drive/,
    );
    await assert.rejects(
      drive([plain], "watch", "box"),
      /'box' has no cloud drive/,
    );
  });

  it("has no status before its first start, and is watched all the same", async () => {
    const code = process.exitCode;
    const made = box("starting");
    const one = await drive([made], "status", "box");
    assert.deepEqual(one.callbackResults, [
      {
        vm_id: "box-id",
        name: "box",
        vm_state: "starting",
        desired_state: "running",
        vm_error: null,
        deletes_at: null,
        cloud_drive: true,
        status_available: false,
      },
    ]);
    const all = await drive([made, plain], "status");
    assert.equal((all.callbackResults[0] as any).length, 1);
    const { jsonLines } = await drive(
      [made, made, box("ready", home)],
      "watch",
      "box",
      "--until",
      "ready",
      "--poll",
      "1",
    );
    assert.deepEqual(
      jsonLines.map((line) => [line.event, line.status_available]),
      [
        ["status", false],
        ["status", true],
        ["done", undefined],
      ],
    );
    assert.equal(process.exitCode, code);
  });

  it("whose server is held: an admin lists it and decides", async () => {
    const list = await run("held-servers");
    assert.deepEqual(list.callbackResults, [[{ vm_id: "held-1" }]]);
    // (it names what the list said, so a decision that comes late meets nothing else)
    const instance = "held-1:g2";
    const since = "2026-12-26T01:02:03.456Z";
    const seen = ["--instance", instance, "--since", since];
    for (const [args, decided, decision] of [
      [[], null, "keep"],
      [["--decided-keep"], "keep", "give-up"],
    ] as const) {
      const { decideCalls } = await run(
        "held-server-decide",
        "held-1",
        "--decision",
        decision,
        ...seen,
        ...args,
      );
      assert.deepEqual(decideCalls, [
        { vm_id: "held-1", instance, since, decided, decision },
      ]);
    }
  });

  it("is saved when asked", async () => {
    const { saveCalls, callbackResults } = await drive(
      [box("ready", { ...home, save_requested: true })],
      "save",
      "box",
    );
    assert.deepEqual(saveCalls, [{ id_or_name: "box" }]);
    assert.equal((callbackResults[0] as any).save_requested, true);
  });

  it("is watched as JSON lines: one now, one for each change, and why it ended", async () => {
    const code = process.exitCode;
    const later = { ...home, last_good_save_at: "2026-12-25T10:15:00.000Z" };
    const { jsonLines, callbackResults } = await drive(
      [
        box("ready", home),
        box("ready", home),
        new Error("timeout"),
        box("ready", home),
        box("ready", { ...home, failing_since: "2026-12-25T10:10:00.000Z" }),
        box("ready", later),
      ],
      "watch",
      "box",
      "--until",
      "saved",
      "--poll",
      "1",
    );
    assert.deepEqual(
      jsonLines.map((line) => [
        line.event,
        line.failing_since ?? line.reason ?? line.last_good_save_at,
      ]),
      [
        ["status", home.last_good_save_at],
        ["status", "2026-12-25T10:10:00.000Z"],
        ["status", later.last_good_save_at],
        ["done", "saved"],
      ],
    );
    assert.ok(jsonLines.every(({ at }) => Date.parse(at)));
    assert.deepEqual(callbackResults, [null]);
    assert.equal(process.exitCode, code);
  });

  it("is saved only if there is a later save than when the watch began", async () => {
    const code = process.exitCode;
    const at = (last_good_save_at: string | null) => ({
      ...home,
      last_good_save_at,
    });
    const [earlier, later] = [
      "2026-12-25T09:45:00.000Z",
      "2026-12-25T10:15:00.000Z",
    ];
    const deleted = { ...box("deleted"), desired_state: "deleted" };
    const deleting = { ...box("deleting"), desired_state: "deleted" };
    try {
      for (const [name, vms, reason] of [
        // (a VM comes without its drive while that is deleted, or can't be read)
        ["deleted", [box("ready", home), deleting, deleted], "deleted"],
        ["not read", [box("ready", home), box("ready")], "timeout"],
        [
          "not read once",
          [box("ready", home), box("ready"), box("ready", home)],
          "timeout",
        ],
        [
          "an older save",
          [box("ready", home), box("ready", at(earlier))],
          "timeout",
        ],
        ["never saved", [box("ready", at(null))], "timeout"],
        [
          "the first save",
          [box("ready", at(null)), box("ready", home)],
          "saved",
        ],
        // (before the watch looked for the first time)
        [
          "a save at once",
          [box("ready", home), box("ready", at(later))],
          "saved",
        ],
        // (an earlier save isn't a new one because it wasn't known at first)
        [
          "not read at first, then the same save",
          [box("ready"), box("ready"), box("ready", home)],
          "timeout",
        ],
        [
          "not read at first, then a later save",
          [
            box("ready"),
            box("ready"),
            box("ready", home),
            box("ready", home),
            box("ready", at(later)),
          ],
          "saved",
        ],
        [
          "not read at first, then the first save",
          [box("ready"), box("ready", at(null)), box("ready", home)],
          "saved",
        ],
        [
          "not read, then saved",
          [box("ready", home), box("ready"), box("ready", at(later))],
          "saved",
        ],
      ] as [string, any[], string][]) {
        process.exitCode = undefined;
        const { jsonLines } = await drive(
          vms,
          "watch",
          "box",
          "--until",
          "saved",
          "--poll",
          "1",
          "--timeout",
          reason === "timeout" ? "3" : "60",
        );
        assert.equal(jsonLines.at(-1).reason, reason, name);
        assert.equal(
          process.exitCode,
          reason === "saved" ? undefined : 1,
          name,
        );
      }
    } finally {
      process.exitCode = code;
    }
  });

  it("ends the watch with exit code 1 if it doesn't happen", async () => {
    const code = process.exitCode;
    try {
      for (const [state, timeout, reason] of [
        ["ready", "1", "timeout"],
        ["failed", "60", "failed"],
      ]) {
        process.exitCode = undefined;
        const { jsonLines } = await drive(
          [box(state, home)],
          "watch",
          "box",
          "--until",
          "stopped",
          "--poll",
          "1",
          "--timeout",
          timeout,
        );
        assert.equal(jsonLines.at(-1).reason, reason);
        assert.equal(process.exitCode, 1);
      }
    } finally {
      process.exitCode = code;
    }
  });
});

describe("when a VM or volume is deleted", () => {
  const deadline = "2026-08-12T00:00:00.000Z";
  const deletes_at = "2026-08-10T00:00:00.000Z";
  for (const [name, expires] of [
    ["vm list", (row: any) => vmListSummary([row])[0].expires],
    ["vm start", (row: any) => vmLifecycleSummary(row).expires],
    ["vm volume list", (row: any) => volumeListSummary([row])[0].expires],
  ] as const)
    it(`${name}: the date from the site, also if it is before the deadline`, () => {
      assert.equal(expires({ deletes_at: null }), "never");
      assert.equal(expires({ deletes_at }), deletes_at);
      assert.equal(expires({ deletes_at, expires_at: deadline }), deletes_at);
      assert.equal(expires({ expires_at: deadline }), deadline);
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
          expires: "never",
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
  });
});

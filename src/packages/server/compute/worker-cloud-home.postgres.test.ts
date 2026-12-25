/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The life of a VM with a cloud /home: every stop deletes its server and boot disk, so
// what the last save has must be all there is. The real work handler, database, steps on
// the server and purchases; only the provider, SSH, R2 and sb-cloud are stand-ins
// (cloud-home/__tests__/fake-vm.ts). After each test: no server was deleted with files
// that weren't saved unless the test says so, and none was made beside another one, or
// beside a disk that was left.

import { randomUUID } from "node:crypto";
import { getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  elapse,
  FakeR2,
  FakeServer,
  useCloudHomeDatabase,
  volumeOf,
} from "./cloud-home/__tests__/fake-vm";
import { CloudVolumePlacementError } from "./cloud-home/buckets";
import { runCloudHomeSaves } from "./cloud-home/lifecycle";
import {
  cloudHomeStatuses,
  requestCloudHomeSave,
  stopCloudHomeWithoutSave,
} from "./cloud-home/status";
import {
  enqueueExpiredComputeVms,
  getComputeVmById,
  updateComputeVm,
} from "./db";
import { withFundingAccountTransaction } from "./funding/backing";
import { createCourseFundingPoolInTransaction } from "./funding/pools";
import { prepareCourseVmRestart } from "./funding/vm-restart";
import { reserveComputeVmFundingLocal } from "./funding/vm-reservations";
import { fundingResourceFixtures } from "./funding/__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./funding/__tests__/rollout-fixture";
import { ComputeCapacityError } from "./providers/types";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import { handleComputeWork, RetryableComputeWorkError } from "./worker";

interface Machine {
  id: string;
  vm_id: string;
  status: "running" | "stopped";
  on: FakeServer;
}

/** What the provider has, and what it is asked for. */
class FakeProvider {
  readonly machines = new Map<string, Machine>();
  /** boot disks, by the VM whose name they have */
  readonly disks = new Set<string>();
  /** every server there ever was, the oldest first */
  readonly made: Machine[] = [];
  readonly calls: string[] = [];
  /** what must not happen */
  readonly wrong: string[] = [];
  /** the names of files that were deleted unsaved */
  readonly lost: string[][] = [];
  createFails?: { error: Error; when: "before" | "disk" | "sent" };
  diskStays = false;
  /** runs once the next server was made, before the hub knows it */
  onCreate?: (machine: Machine) => unknown;

  of(vm: { id: string }): Machine | undefined {
    return [...this.machines.values()].find(({ vm_id }) => vm_id === vm.id);
  }
  /** (each server has an address of its own) */
  answer({ id, status }: Machine) {
    const public_ip = `192.0.2.${id.split("-")[1]}`;
    return { instance_id: id, status, public_ip, metadata: {} };
  }
  async create(vm: ComputeVmRow, opts: any) {
    this.calls.push("create");
    if (this.of(vm)) this.wrong.push("a second server");
    if (this.disks.has(vm.id)) this.wrong.push("a server with an old disk");
    const { createFails } = this;
    this.createFails = undefined;
    if (createFails?.when === "before") throw createFails.error;
    await opts.beforeAll?.({ account: "acct" });
    this.disks.add(vm.id);
    if (createFails?.when === "disk") throw createFails.error;
    await opts.beforeSend?.({ account: "acct" });
    if (createFails?.when === "sent") throw createFails.error;
    const machine: Machine = {
      id: `machine-${this.made.length + 1}`,
      vm_id: vm.id,
      status: "running",
      on: new FakeServer(`${vm.id}:g${vm.instance_generation}`, r2),
    };
    this.machines.set(machine.id, machine);
    this.made.push(machine);
    const { onCreate } = this;
    this.onCreate = undefined;
    await onCreate?.(machine);
    return { ...this.answer(machine), metadata: { diskIds: { boot: "disk" } } };
  }
  /** It is gone, whoever deleted it. */
  drop({ id, on }: Machine) {
    this.machines.delete(id);
    const unsaved = on.files.filter((name) => !r2.files.includes(name));
    if (unsaved.length) this.lost.push(unsaved);
  }
  deleteForGood(vm: ComputeVmRow, scope: any) {
    this.calls.push("delete");
    if (scope.account !== "acct") throw new Error("another account");
    const machine = this.of(vm);
    if (machine) this.drop(machine);
    if (this.diskStays && this.disks.has(vm.id)) {
      return { boot_disk: "left", error: "in use" };
    }
    this.disks.delete(vm.id);
    return { boot_disk: "gone" };
  }
}

let r2: FakeR2;
let cloud: FakeProvider;
/** what the hub does to let users in, by generation */
let letIn: number[] = [];
let configured = true;
const alerts: string[] = [];
let lostSsh = false;
/** once, while a start prepares /home */
let duringPlacement: (() => Promise<unknown>) | undefined;

/** the steps of the work so far, and the one before which its worker is lost */
const steps: string[] = [];
let lostBefore = Infinity;
let onLost: (() => void) | undefined;
async function mockStep(name: string) {
  steps.push(name);
  if (steps.length < lostBefore) return;
  // (as if its process was killed: it does nothing more at all)
  onLost?.();
  await new Promise(() => {});
}

function mockNever(name: string) {
  return async () => {
    cloud.wrong.push(name);
    throw new Error(`${name} must not be called`);
  };
}

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  const wrapped = [
    "updateComputeVm",
    "updateComputeVmIf",
    "updateComputeVmProviderObservation",
    "insertComputeInstance",
    "updateComputeInstance",
    "appendComputeEvent",
    "enqueueComputeWork",
  ].map((name) => [
    name,
    async (...args: any[]) => {
      await mockStep(name);
      return await actual[name](...args);
    },
  ]);
  return { ...actual, ...Object.fromEntries(wrapped) };
});
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async (vm: any) => {
    const machine = cloud.machines.get(vm.provider_instance_id);
    return machine
      ? { status: machine.status, instance: cloud.answer(machine) }
      : { status: "missing" };
  },
  providerComputeInstanceExists: async (_vm: any, { instance_id }: any) =>
    cloud.machines.has(instance_id),
  findProviderComputeInstanceIdByName: async (vm: any) => cloud.of(vm)?.id,
  createProviderComputeVm: async (vm: any, _volume: any, opts: any) => {
    await mockStep("create");
    const made = await cloud.create(vm, opts);
    await mockStep("(created)");
    return made;
  },
  startProviderComputeVm: async (vm: any) => {
    await mockStep("start");
    cloud.calls.push("start");
    cloud.machines.get(vm.provider_instance_id)!.status = "running";
  },
  deleteProviderComputeServerForGood: async (vm: any, scope: any) => {
    await mockStep("delete");
    const result = cloud.deleteForGood(vm, scope);
    await mockStep("(deleted)");
    return result;
  },
  // (only before its delete, which then needs no answer about the end of the run)
  stopProviderComputeVm: async (vm: any) => {
    if (vm.desired_state !== "deleted") {
      await mockNever("a stop that keeps the disk")();
    }
    const machine = cloud.of(vm);
    if (machine) machine.status = "stopped";
    return true;
  },
  deleteProviderComputeVm: mockNever("a delete that knows only recorded disks"),
  replaceProviderComputeInstance: mockNever("a replacement"),
  setProviderComputePricing: mockNever("a change of the price model"),
  detachNebiusComputeVmForIntentionalStop: mockNever("a detach"),
  nebiusComputeInstanceReplacementReason: async () => "another machine",
  nebiusComputeSpotPriceStopCap: async () => undefined,
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  }),
  ensureProviderComputePublicAddressAttached: async () => {},
  releaseProviderComputePublicAddress: async () => {},
  getProviderComputePublicEgressBytes: async () => 0,
  setProviderComputeMachineType: async () => {},
  ensureProviderComputeSshAccess: async (vm: any) => {
    await mockStep("let users in");
    letIn.push(vm.instance_generation);
  },
}));
jest.mock("./cloud-home/vm-ssh", () => ({
  ...jest.requireActual("./cloud-home/vm-ssh"),
  makeVmShell: (target: any, { signal }: any = {}) => ({
    run: async (command: string, opts: any) => {
      await mockStep("a command on the server");
      const machine = cloud.of({ id: target.vm_id });
      if (
        machine?.status !== "running" ||
        machine.on.instance !== `${target.vm_id}:g${target.generation}`
      ) {
        throw new Error("no route to host");
      }
      signal?.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal?.addEventListener("abort", abort);
        machine.on.shell
          .run(command, opts)
          .then(resolve, reject)
          .finally(() => signal?.removeEventListener("abort", abort));
      });
    },
  }),
}));
jest.mock("./cloud-home/config", () => ({
  ...jest.requireActual("./cloud-home/config"),
  getCloudHomeConfig: async () =>
    configured
      ? {
          r2: {
            account_id: "acct",
            api_token: "API-TOKEN",
            parent_access_key_id: "parent",
          },
        }
      : undefined,
}));
jest.mock("./cloud-home/buckets", () => ({
  ...jest.requireActual("./cloud-home/buckets"),
  placeCloudVolume: async () => {
    const act = duringPlacement;
    duringPlacement = undefined;
    await act?.();
    return { bucket: "test-bucket", region: "enam" };
  },
}));
jest.mock("./cloud-home/hub-head", () => ({
  ...jest.requireActual("./cloud-home/hub-head"),
  readCloudVolumeHeadOnHub: async () => await r2.readHead(),
}));
jest.mock("./cloud-home/credentials", () => ({
  ...jest.requireActual("./cloud-home/credentials"),
  mintCloudVolumeCredentials: async (opts: any) =>
    await new (jest.requireActual("./cloud-home/__tests__/fake-vm").FakeServer)(
      "mint",
      r2,
    ).mint(opts),
}));
jest.mock("./cloud-home/sb-cloud-binary", () => ({
  ...jest.requireActual("./cloud-home/sb-cloud-binary"),
  pinnedSbCloudBinary: async () => ({}),
  ensureSbCloudInstalled: async () => {},
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  ensureComputeVmControllerPublicKey: async () => "ssh-ed25519 AAAA hub",
  withComputeVmControllerIdentity: async (_vm: any, fn: any) =>
    await fn({
      publicKey: "ssh-ed25519 AAAA hub",
      privateKeyPath: "/dev/null",
    }),
  deleteComputeVmSshIdentity: async () => {},
}));
// (the check that a VM that has just been made can be reached)
jest.mock("node:net", () => {
  const actual = jest.requireActual("node:net");
  const createConnection = (opts: any, ...more: any[]) => {
    if (opts?.port !== 22) return actual.createConnection(opts, ...more);
    const socket = new (jest.requireActual("node:events").EventEmitter)();
    socket.destroy = () => {};
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
  return {
    ...actual,
    createConnection,
    default: { ...actual, createConnection },
  };
});
jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process");
  const { promisify } = jest.requireActual("node:util");
  const execFile = (...args: any[]) => (actual.execFile as any)(...args);
  (execFile as any)[promisify.custom] = async (
    file: string,
    ...args: any[]
  ) => {
    if (file !== "ssh") return await promisify(actual.execFile)(file, ...args);
    if (lostSsh) throw new Error("Permission denied (publickey)");
    return { stdout: "", stderr: "" };
  };
  return { ...actual, execFile };
});
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: async () => {},
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async ({ subject }: any) => {
    alerts.push(subject);
  },
}));
jest.mock("@cocalc/database/settings/server-settings", () => {
  const actual = jest.requireActual(
    "@cocalc/database/settings/server-settings",
  );
  return {
    ...actual,
    getServerSettings: async () => ({
      ...(await actual.getServerSettings()),
      compute_vm_course_funding_enabled: true,
    }),
  };
});
jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  ...require("./funding/__tests__/policy-source").mockPolicySource(),
  getDedicatedHostPolicySnapshotForAccount: async ({
    account_id,
    funding_mode_override,
  }: any) => {
    const client = await getPool().connect();
    try {
      return await require("./funding/__tests__/policy-source")
        .mockPolicySource()
        .getDedicatedHostPolicySnapshotLocal(account_id, {
          client,
          funding_mode_override,
        });
    } finally {
      client.release();
    }
  },
  assertDedicatedHostAdmissionForAccount: async () => {},
}));

const resources = fundingResourceFixtures();
const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
let stopRollout: (() => void) | undefined;
useCloudHomeDatabase();
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "cloud-home-test";
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterAll(() => {
  stopRollout?.();
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});
beforeEach(() => {
  r2 = new FakeR2();
  cloud = new FakeProvider();
  letIn = [];
  configured = true;
  lostSsh = false;
  duringPlacement = undefined;
  lostBefore = Infinity;
  steps.length = 0;
  alerts.length = 0;
});
/** What a test expects to be lost; else nothing may be. */
let expectedLoss: string[][] = [];
afterEach(async () => {
  await resources.cleanup();
  const [wrong, lost, expected] = [cloud.wrong, cloud.lost, expectedLoss];
  expectedLoss = [];
  expect(wrong).toEqual([]);
  expect(lost).toEqual(expected);
  expect(r2.overlapped).toBe(false);
});

const rate = (hourly: string) => ({
  hourly_cost_usd: hourly,
  provider_hourly_cost_usd: hourly,
  pricing_snapshot: { version: 1, components: [], hourly },
});

/** Just made by its owner, and not started yet. */
async function newVm(
  fields: Partial<ComputeVmRow> = {},
): Promise<{ id: string }> {
  const id = fields.id ?? randomUUID();
  const owner = fields.owner_account_id ?? randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id, email_address) VALUES ($1, $2)",
    [owner, `${owner}@example.com`],
  );
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [owner],
  );
  const columns: Record<string, any> = {
    id,
    owner_account_id: owner,
    owning_bay_id: getConfiguredBayId(),
    name: "cloud-home-test",
    public_hostname: `${id}.example`,
    bootstrap_revision: 2,
    funding_mode: "account-prepaid",
    provider: "nebius",
    region: "eu-north1",
    machine_type: "m",
    boot_disk_id: `boot-${id}`,
    provider_instance_id: `cocalc-vm-${id}`,
    ssh_user: "user",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    state: "requested",
    desired_state: "running",
    stop_generation: 0,
    created_at: new Date(),
    ...fields,
    metadata: {
      cloud_home: true,
      billing: {
        stopped_rate: rate("0.01"),
        running_rates: { on_demand: rate("2") },
      },
      ...fields.metadata,
    },
  };
  const names = Object.keys(columns);
  await getPool().query(
    `INSERT INTO compute_vms (${names.join(",")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(",")})`,
    Object.values(columns),
  );
  return { id };
}

/** The same, paid by a course. */
async function newCourseVm() {
  const [payer, id, student] = [randomUUID(), randomUUID(), randomUUID()];
  resources.add(payer, student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    payer,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  const allocation = await withFundingAccountTransaction(payer, (client) =>
    createCourseFundingPoolInTransaction(client, {
      payer_account_id: payer,
      operation_id: randomUUID(),
      terms: {
        course_project_id: randomUUID(),
        course_instance_id: randomUUID(),
        currency: "USD",
        lane: "prepaid",
        amount_usd: "50",
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd: "50" }],
      },
    }),
  );
  const source = {
    kind: "course" as const,
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
  const binding = await reserveComputeVmFundingLocal({
    account_id: payer,
    source,
    resource_id: id,
    resource_generation: 1,
    funding_epoch: randomUUID(),
    owner_account_id: student,
    owning_bay_id: getConfiguredBayId(),
    provider: "nebius",
    hourly_cost_usd: "2",
    storage_hourly_cost_usd: "0.01",
    pricing_snapshot: { provider: "nebius" },
    requested_until: new Date(Date.now() + 25 * 60_000).toISOString(),
  });
  const vm = await newVm({ id, owner_account_id: student });
  await getPool().query(
    "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding}',$2) WHERE id=$1",
    [id, { source, funding_epoch: binding.funding_epoch, binding }],
  );
  return { vm, payer, student };
}

const read = async (vm: { id: string }) => (await getComputeVmById(vm.id))!;

/** One work of the worker. Returns how it ended. */
async function work(vm: { id: string }, action = "reconcile"): Promise<string> {
  try {
    await handleComputeWork({
      id: randomUUID(),
      resource_kind: "vm",
      resource_id: vm.id,
      action,
      idempotency_key: randomUUID(),
      payload: {},
    } as any);
    return "done";
  } catch (err) {
    if (err instanceof RetryableComputeWorkError) return err.message;
    throw err;
  }
}

/** Its work is repeated, as the worker does it, until the VM is in this state. */
async function until(vm: { id: string }, state: string, action?: string) {
  const said: string[] = [];
  for (let n = 0; n < 8; n += 1) {
    // (or what was queued for it meanwhile)
    const { rows } = await getPool().query(
      `UPDATE compute_resource_work SET state='done' WHERE id=(
         SELECT id FROM compute_resource_work WHERE resource_id=$1 AND state='queued'
          ORDER BY created_at LIMIT 1) RETURNING action`,
      [vm.id],
    );
    const next = action ?? rows[0]?.action;
    action = undefined;
    said.push(`${next}: ${await work(vm, next)}`);
    if ((await read(vm)).state === state) return said;
  }
  const { state: now, desired_state, error } = await read(vm);
  throw new Error(
    `not ${state}: ${JSON.stringify({ now, desired_state, error, said })}`,
  );
}

async function ask(vm: { id: string }, desired_state: "running" | "stopped") {
  await requestScheduledVmState({
    vm: await read(vm),
    desired_state,
    actor_kind: "owner",
    idempotency_key: randomUUID(),
  });
}

/** Made, started, and with these files in /home. */
async function running(...files: string[]) {
  const vm = await newVm();
  await until(vm, "ready", "provision");
  for (const name of files) server(vm).write(name);
  return vm;
}
const server = (vm: { id: string }) => cloud.of(vm)!.on;

const charges = async (vm: { id: string }) =>
  (
    await getPool().query(
      `SELECT description->>'billing_state' AS state, period_end IS NULL AS open
         FROM purchases WHERE tag=$1 ORDER BY id`,
      [`dedicated-host:${vm.id}`],
    )
  ).rows.map(({ state, open }) => (open ? `${state}...` : state));

const failing = { push: { exit: 1, stdout: '{"error":"no space"}' } };

describe("start and stop", () => {
  it("a stop saves /home and deletes the server with its disk, and the next start has all files on a new one", async () => {
    const vm = await running("a", "b");
    expect(await read(vm)).toMatchObject({
      state: "ready",
      instance_generation: 1,
    });
    expect(await charges(vm)).toEqual(["running..."]);

    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
    expect(cloud.machines.size).toBe(0);
    expect(cloud.disks.size).toBe(0);
    expect(await charges(vm)).toEqual(["running", "stopped..."]);
    expect((await volumeOf(vm)).restored_instance).toBeNull();

    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a", "b"]);
    expect(await read(vm)).toMatchObject({
      state: "ready",
      instance_generation: 2,
      error: null,
    });
    expect(cloud.made).toHaveLength(2);
    expect([...new Set(letIn)]).toEqual([1, 2]);
    expect(await charges(vm)).toEqual(["running", "stopped", "running..."]);

    server(vm).write("c");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b", "c"]);
  });

  it("nothing happens to a running or a stopped VM at the next looks", async () => {
    const vm = await running("a");
    await work(vm);
    await work(vm, "provision");
    expect(cloud.calls).toEqual(["create"]);
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const { length } = r2.runs;
    await work(vm);
    await work(vm);
    expect(r2.runs).toHaveLength(length);
    expect(cloud.calls).toEqual(
      ["create", "delete", "delete"].slice(0, cloud.calls.length),
    );
    expect((await read(vm)).state).toBe("stopped");
  });

  it("a delete saves /home, and keeps the volume", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    expect(r2.files).toEqual(["a"]);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expect((await volumeOf(vm)).state).not.toBe("deleting");
    expect(await charges(vm)).toEqual(["running", "stopped"]);
  });

  it("the same for a VM whose time is over", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, { expires_at: new Date(Date.now() - 1000) });
    await enqueueExpiredComputeVms();
    await until(vm, "deleted", "delete");
    expect(r2.files).toEqual(["a"]);
  });
});

describe("a stop whose save fails", () => {
  let before = 0;
  /** "a" is saved, and "b" isn't */
  const waiting = async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("b");
    before = letIn.length;
    r2.say(failing);
    await ask(vm, "stopped");
    await work(vm);
    return vm;
  };

  /** The owner saw when the last good save was, and gives up what came after it. */
  const agree = async (vm: { id: string }) => {
    const row = await read(vm);
    const status = (await cloudHomeStatuses([row])).get(vm.id)!;
    await stopCloudHomeWithoutSave(row, {
      account_id: row.owner_account_id,
      stop_id: status.stop!.id,
      last_good_save_at: new Date(status.last_good_save_at!),
    });
  };

  it("leaves the VM running, with its users let in, until a save succeeds", async () => {
    const vm = await waiting();
    expect(cloud.of(vm)?.status).toBe("running");
    expect(server(vm).quiesced).toBeGreaterThan(0);
    expect(letIn.length).toBeGreaterThan(before);
    expect(await read(vm)).toMatchObject({
      state: "stopping",
      desired_state: "stopped",
    });
    expect((await charges(vm)).slice(2)).toEqual(["running..."]);
    // (no try before its time)
    const { length } = r2.runs;
    await work(vm);
    expect(r2.runs).toHaveLength(length);
    r2.say({});
    await elapse(vm, 60 * 60_000);
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
    expect((await charges(vm)).slice(2)).toEqual(["running", "stopped..."]);
  });

  it("ends if its owner starts the VM: the same server goes on", async () => {
    const vm = await waiting();
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(2);
    expect(server(vm).files).toEqual(["a", "b"]);
    const { stop_instance, restored_instance } = await volumeOf(vm);
    expect(stop_instance).toBeNull();
    expect(restored_instance).toBe(`${vm.id}:g2`);
    expect((await charges(vm)).slice(2)).toEqual(["running..."]);
  });

  it("a start during the last save, once the users are out: gets a new server, with an address of its own", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    server(vm).write("b");
    const { deleteForGood } = cloud;
    cloud.deleteForGood = async (...args) => {
      cloud.deleteForGood = deleteForGood;
      await ask(vm, "running");
      return deleteForGood.apply(cloud, args);
    };
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(2);
    expect(server(vm).files).toEqual(["a", "b"]);
    expect(await read(vm)).toMatchObject({
      public_ip: "192.0.2.2",
      instance_generation: 2,
      error: null,
    });
  });

  it("goes on without a save if its owner agrees to that", async () => {
    const vm = await waiting();
    await agree(vm);
    await until(vm, "stopped");
    expectedLoss = [["b"]];
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("a start that comes too late, once that was agreed: gets a new server", async () => {
    const vm = await waiting();
    await agree(vm);
    r2.say({});
    // the stop let go of the server, and its worker was lost before it was deleted
    const { deleteForGood } = cloud;
    cloud.deleteForGood = () => {
      throw new Error("the worker is lost");
    };
    await expect(work(vm)).rejects.toThrow("the worker is lost");
    cloud.deleteForGood = deleteForGood;
    expect(cloud.of(vm)).toBeDefined();
    await ask(vm, "running");
    await until(vm, "ready");
    expectedLoss = [["b"]];
    expect(cloud.made).toHaveLength(3);
    expect(server(vm).files).toEqual(["a"]);
  });
});

describe("a server that isn't there any more", () => {
  it("is replaced, with the last save; and its owner is told what is lost", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("unsaved");
    cloud.drop(cloud.of(vm)!);
    expectedLoss = [["unsaved"]];
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(3);
    expect(server(vm).files).toEqual(["a"]);
    const { rows } = await getPool().query(
      "SELECT details->>'because' AS because FROM compute_resource_events WHERE resource_id=$1 AND details ? 'because'",
      [(await volumeOf(vm)).id],
    );
    expect(rows.map((r) => r.because)).toContain("server-lost");
  });

  it("while it is to be stopped: it is stopped, and what is left of it deleted", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    cloud.drop(cloud.of(vm)!);
    expectedLoss = [["a"]];
    await until(vm, "stopped");
    expect(cloud.disks.size).toBe(0);
    expect((await volumeOf(vm)).restored_instance).toBeNull();
  });

  it("one that its user shut down runs again to be saved", async () => {
    const vm = await running("a");
    cloud.of(vm)!.status = "stopped";
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(cloud.calls).toContain("start");
    expect(r2.files).toEqual(["a"]);
    expect(cloud.made).toHaveLength(1);
  });

  it("one that was shut down, and is meant to run, is started and not replaced", async () => {
    const vm = await running("a");
    cloud.of(vm)!.status = "stopped";
    await until(vm, "ready");
    await work(vm);
    expect(cloud.of(vm)?.status).toBe("running");
    expect(cloud.made).toHaveLength(1);
    expect(server(vm).files).toEqual(["a"]);
  });
});

describe("nobody pays", () => {
  const spend = async (vm: { id: string }) =>
    await getPool().query(
      "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,1000,'other',NOW())",
      [(await read(vm)).owner_account_id],
    );

  it("a stop saves all the same", async () => {
    const vm = await running("a");
    await spend(vm);
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files).toEqual(["a"]);
  });

  it("a stop whose save fails ends after an hour, without what isn't saved", async () => {
    const vm = await running("a");
    await spend(vm);
    r2.say(failing);
    await ask(vm, "stopped");
    let minutes = 0;
    while ((await read(vm)).state !== "stopped" && minutes < 180) {
      await work(vm);
      await elapse(vm, 5 * 60_000);
      minutes += 5;
    }
    expect(minutes).toBeGreaterThanOrEqual(60);
    expect(minutes).toBeLessThanOrEqual(75);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expectedLoss = [["a"]];
  });

  it("a server that its user shut down isn't started for a save", async () => {
    const vm = await running("a");
    await spend(vm);
    cloud.of(vm)!.status = "stopped";
    await ask(vm, "stopped");
    for (let n = 0; n < 30 && (await read(vm)).state !== "stopped"; n += 1) {
      await work(vm);
      await elapse(vm, 5 * 60_000);
    }
    expect((await read(vm)).state).toBe("stopped");
    expect(cloud.calls).not.toContain("start");
    expectedLoss = [["a"]];
  });
});

describe("the worker is lost before any step", () => {
  /** Does this once for every step that its first work has: that work ends there, and
   * others go on. */
  async function atEveryStep(
    prepare: () => Promise<{ id: string }>,
    begin: (vm: { id: string }) => Promise<void>,
    finish: (vm: { id: string }) => Promise<void>,
  ) {
    for (let n = 1; ; n += 1) {
      r2 = new FakeR2();
      const { wrong, lost } = cloud;
      cloud = new FakeProvider();
      cloud.wrong.push(...wrong);
      cloud.lost.push(...lost);
      const vm = await prepare();
      await begin(vm);
      steps.length = 0;
      lostBefore = n;
      const lostAt = new Promise<string>((done) => {
        onLost = () => done(steps[n - 1]);
      });
      const at = await Promise.race([lostAt, work(vm).then(() => undefined)]);
      lostBefore = Infinity;
      try {
        await finish(vm);
      } catch (err) {
        throw new Error(`lost before step ${n} (${at}): ${err}`);
      }
      if (!at) return n;
    }
  }

  it("of a stop", async () => {
    const steps = await atEveryStep(
      async () => await running("a"),
      async (vm) => await ask(vm, "stopped"),
      async (vm) => {
        // (a try that was begun is repeated later)
        for (let n = 0; n < 5 && (await read(vm)).state !== "stopped"; n += 1) {
          await work(vm);
          await elapse(vm, 10 * 60_000);
        }
        // (what is still owed then is settled by the next look)
        await work(vm);
        expect((await read(vm)).state).toBe("stopped");
        expect(r2.files).toEqual(["a"]);
        expect(cloud.machines.size + cloud.disks.size).toBe(0);
        expect(cloud.made).toHaveLength(1);
        expect(await charges(vm)).toEqual(["running", "stopped..."]);
      },
    );
    expect(steps).toBeGreaterThan(10);
  }, 300_000);

  it("of a start", async () => {
    const steps = await atEveryStep(
      async () => {
        const vm = await running("a");
        await ask(vm, "stopped");
        await until(vm, "stopped");
        return vm;
      },
      async (vm) => await ask(vm, "running"),
      async (vm) => {
        await until(vm, "ready");
        expect(server(vm).files).toEqual(["a"]);
        expect(cloud.machines.size).toBe(1);
        expect(await charges(vm)).toEqual(["running", "stopped", "running..."]);
      },
    );
    expect(steps).toBeGreaterThan(10);
  }, 300_000);
});

describe("a start that fails", () => {
  it("in the restore: the VM is stopped with the reason, and its files are safe", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    r2.say({ pull: { exit: 1, stdout: '{"error":"broken"}' } });
    await ask(vm, "running");
    await until(vm, "stopped");
    const stopped = await read(vm);
    expect(stopped.desired_state).toBe("stopped");
    expect(stopped.error).toBeTruthy();
    expect(stopped.metadata.provision_failures).toBeUndefined();
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expect(r2.files).toEqual(["a"]);
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
    expect((await read(vm)).error).toBeNull();
  });

  it("is stopped during the restore: that ends soon, and nothing is saved from it", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const saved = r2.head;
    r2.say({ pull: { sleep: 20 } });
    await ask(vm, "running");
    const starting = until(vm, "ready").catch(() => {});
    while (!r2.runs.some(({ op }) => op === "pull")) {
      await new Promise((done) => setTimeout(done, 50));
    }
    const asked = Date.now();
    await ask(vm, "stopped");
    await starting;
    r2.say({});
    await until(vm, "stopped");
    expect(Date.now() - asked).toBeLessThan(15_000);
    expect(r2.head).toEqual(saved);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
  });

  it("the site isn't set up: nothing is made, and admins are told", async () => {
    const vm = await newVm();
    configured = false;
    await until(vm, "stopped", "provision");
    expect(cloud.calls).toEqual([]);
    expect((await read(vm)).error).toMatch(/Its files are safe/);
    expect(alerts).toEqual(["VMs with a cloud /home can't be started"]);
    configured = true;
    await ask(vm, "running");
    await until(vm, "ready");
  });

  it("is deleted while its /home is prepared: it stays deleted", async () => {
    const vm = await newVm();
    duringPlacement = async () => {
      await updateComputeVm(vm.id, {
        desired_state: "deleted",
        state: "deleting",
      });
    };
    expect(await work(vm, "provision")).toMatch(/no longer wants this start/);
    expect(await read(vm)).toMatchObject({
      desired_state: "deleted",
      state: "deleting",
      error: null,
    });
    await until(vm, "deleted", "delete");
    expect(cloud.calls).toEqual([]);
  });

  it("is stopped and started again before the site's error comes: that start goes on", async () => {
    const vm = await newVm();
    duringPlacement = async () => {
      await ask(vm, "stopped");
      await ask(vm, "running");
      throw new CloudVolumePlacementError("no bucket");
    };
    expect(await work(vm, "provision")).toMatch(/no longer wants this start/);
    expect(await read(vm)).toMatchObject({
      desired_state: "running",
      error: null,
    });
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(1);
  });

  it("no capacity: the disk that was made for it is deleted, too", async () => {
    const vm = await newVm();
    cloud.createFails = {
      error: new ComputeCapacityError("no capacity"),
      when: "disk",
    };
    await until(vm, "stopped", "provision");
    expect(cloud.disks.size).toBe(0);
    await ask(vm, "running");
    await until(vm, "ready");
  });

  it("is deleted after it left a disk without a server", async () => {
    const vm = await newVm();
    cloud.createFails = { error: new Error("lost"), when: "disk" };
    await expect(work(vm, "provision")).rejects.toThrow("lost");
    expect(cloud.disks.size).toBe(1);
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    expect(cloud.disks.size).toBe(0);
  });
});

it("a disk that can't be deleted yet: the run has ended, and nothing starts beside it", async () => {
  const vm = await running("a");
  cloud.diskStays = true;
  await ask(vm, "stopped");
  expect(await work(vm)).toMatch(/isn't deleted yet/);
  expect(cloud.machines.size).toBe(0);
  expect((await read(vm)).state).not.toBe("stopped");
  expect(await charges(vm)).toEqual(["running", "stopped..."]);
  await ask(vm, "running");
  expect(await work(vm)).toMatch(/isn't deleted yet/);
  expect(cloud.made).toHaveLength(1);
  cloud.diskStays = false;
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a"]);
});

it("a VM that can't be reached after a restart isn't replaced", async () => {
  const vm = await running("a");
  cloud.of(vm)!.status = "stopped";
  lostSsh = true;
  jest.useFakeTimers({ advanceTimers: 200 });
  try {
    await work(vm).catch(() => {});
  } finally {
    jest.useRealTimers();
  }
  expect(cloud.made).toHaveLength(1);
  expect(server(vm).files).toEqual(["a"]);
}, 60_000);

describe("paid by a course", () => {
  const stopped = async () => {
    const f = await newCourseVm();
    await until(f.vm, "ready", "provision");
    server(f.vm).write("a");
    await ask(f.vm, "stopped");
    await until(f.vm, "stopped");
    return f;
  };
  const restart = async (vm: { id: string }) => {
    const row = await read(vm);
    const operation = randomUUID();
    await requestScheduledVmState({
      vm: row,
      desired_state: "running",
      actor_kind: "owner",
      idempotency_key: operation,
      prepared_funding: await prepareCourseVmRestart(row, operation, null),
    });
  };

  it("a restart that the course approved gets its files on a new server, once", async () => {
    const { vm, student } = await stopped();
    expect(r2.files).toEqual(["a"]);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    await restart(vm);
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
    // (the generation that it was approved for)
    expect(await read(vm)).toMatchObject({ instance_generation: 2 });
    expect(cloud.made).toHaveLength(2);
    expect(await charges(vm)).toEqual([]);
    const { rows } = await getPool().query(
      "SELECT 1 FROM purchases WHERE account_id=$1 AND service<>'credit'",
      [student],
    );
    expect(rows).toEqual([]);
  });

  it("one whose restore failed can be started again", async () => {
    const { vm } = await stopped();
    r2.say({ pull: { exit: 1, stdout: '{"error":"broken"}' } });
    await restart(vm);
    await until(vm, "stopped");
    r2.say({});
    await restart(vm);
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("a stop whose save fails ends an hour after what the course has authorized", async () => {
    const { vm } = await newCourseVm();
    await until(vm, "ready", "provision");
    server(vm).write("a");
    r2.say(failing);
    await ask(vm, "stopped");
    const setPaidFor = (minutes: number) =>
      getPool().query(
        "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,authorized_until}',to_jsonb($2::text)) WHERE id=$1",
        [vm.id, new Date(Date.now() + minutes * 60_000).toISOString()],
      );
    let minutes = 0;
    for (; minutes < 180; minutes += 5) {
      await setPaidFor(20 - minutes);
      await work(vm);
      if ((await read(vm)).state === "stopped") break;
      await elapse(vm, 5 * 60_000);
    }
    expect(minutes).toBeGreaterThanOrEqual(75);
    expect(minutes).toBeLessThanOrEqual(95);
    expectedLoss = [["a"]];
  });
});

describe("the saves while it runs", () => {
  it("saves what is due, and what its owner asks for", async () => {
    const vm = await running("a");
    await elapse(vm, 24 * 60 * 60_000);
    await runCloudHomeSaves({ look_ms: 50 });
    expect(r2.files).toEqual(["a"]);
    server(vm).write("b");
    const { length } = r2.runs;
    await runCloudHomeSaves({ look_ms: 50 });
    expect(r2.runs).toHaveLength(length);
    await requestCloudHomeSave(await read(vm));
    // (not twice within half a minute)
    const now = Date.now() + 31_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await runCloudHomeSaves({ look_ms: 50 });
    } finally {
      jest.restoreAllMocks();
    }
    expect(r2.files.sort()).toEqual(["a", "b"]);
  });

  it("a stopped VM isn't saved", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await elapse(vm, 24 * 60 * 60_000);
    const save = jest.fn(async () => {});
    await runCloudHomeSaves({ look_ms: 50, save });
    expect(save).not.toHaveBeenCalled();
  });
});

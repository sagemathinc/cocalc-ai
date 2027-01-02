/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// For tests of the life of a VM with a cloud /home (../../worker-cloud-home*.test.ts): the
// real work handler, database, steps on the server and purchases; only the provider, SSH,
// R2 and sb-cloud are stand-ins (fake-vm.ts). Import it before anything of the worker.
// After each test: no server was deleted with files that weren't saved unless the test
// says so, and none was made beside another one, or beside a disk that was left.

import { randomUUID } from "node:crypto";
import { getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { FakeR2, FakeServer, useCloudHomeDatabase } from "./fake-vm";
import { getComputeVmById, updateComputeVm } from "../../db";
import { withFundingAccountTransaction } from "../../funding/backing";
import { createCourseFundingPoolInTransaction } from "../../funding/pools";
import { reserveComputeVmFundingLocal } from "../../funding/vm-reservations";
import { fundingResourceFixtures } from "../../funding/__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "../../funding/__tests__/rollout-fixture";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "../../schema";
import { requestScheduledVmState } from "../../scheduled-stop";
import type { ComputeVmRow } from "../../types";
import { handleComputeWork, RetryableComputeWorkError } from "../../worker";

export interface Machine {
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
  /** the stop before a delete */
  stopFails = false;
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

export let r2: FakeR2;
export let cloud: FakeProvider;
/** what the hub does to let users in, by generation */
export let letIn: number[] = [];
let configured = true;
/** false: the site setting that names the allowed build of sb-cloud is empty */
let buildAllowed = true;
export const allowBuild = (value: boolean) => (buildAllowed = value);
export const setConfigured = (value: boolean) => (configured = value);
export const alerts: string[] = [];
/** site settings, as the hubs have read them */
export const mockSettings: Record<string, unknown> = {};
export const alertTexts: string[] = [];
let lostSsh = false;
export const loseSsh = () => (lostSsh = true);
/** once, while a start prepares /home */
let duringPlacement: (() => Promise<unknown>) | undefined;
export const whilePlacing = (act: () => Promise<unknown>) =>
  (duringPlacement = act);
/** by VM: the provider doesn't answer */
export const unanswered = new Set<string>();
/** by account: it can't be found out what it can pay */
export const unknownPayers = new Set<string>();
/** what happens after each look at what an account can pay */
let afterLook: ((account_id: string) => Promise<unknown>) | undefined;
export const whenLooked = (act: typeof afterLook) => (afterLook = act);
/** a server is started, but the provider's answer is lost */
let startAnswerLost = false;
export const loseStartAnswer = () => (startAnswerLost = true);

/** the steps of the work so far, and the one before which its worker is lost */
export const steps: string[] = [];
let lostBefore = Infinity;
let onLost: (() => void) | undefined;
/** those that the work began which will be lost */
const timers = new Set<NodeJS.Timeout>();
const { setInterval: begin } = globalThis;
globalThis.setInterval = ((...args: Parameters<typeof begin>) => {
  const timer = begin(...args);
  if (lostBefore < Infinity) timers.add(timer);
  return timer;
}) as typeof begin;
async function mockStep(name: string) {
  steps.push(name);
  if (steps.length < lostBefore) return;
  // (as if its process was killed: it does nothing more at all, also not by a timer)
  timers.forEach(clearInterval);
  onLost?.();
  await new Promise(() => {});
}

function mockNever(name: string) {
  return async () => {
    cloud.wrong.push(name);
    throw new Error(`${name} must not be called`);
  };
}

jest.mock("../../db", () => {
  const actual = jest.requireActual("../../db");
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
jest.mock("../../provider", () => ({
  ...jest.requireActual("../../provider"),
  inspectProviderComputeVm: async (vm: any) => {
    if (unanswered.has(vm.id)) throw new Error("the provider doesn't answer");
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
    if (startAnswerLost) throw new Error("the connection was lost");
  },
  deleteProviderComputeServerForGood: async (vm: any, scope: any) => {
    await mockStep("delete");
    const result = cloud.deleteForGood(vm, scope);
    await mockStep("(deleted)");
    return result;
  },
  // (only of a held server, or before its delete, which then needs no answer about the end
  //  of the run)
  stopProviderComputeVm: async (vm: any) => {
    const held =
      (await jest.requireActual("../lifecycle").holdOfServer(vm)) === "held";
    if (vm.desired_state !== "deleted" && !held) {
      await mockNever("a stop that keeps the disk")();
    }
    const machine = cloud.of(vm);
    if (machine) cloud.calls.push("stop");
    if (cloud.stopFails) throw new Error("the stop is refused");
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
  setProviderComputeMachineType: async () => {
    cloud.calls.push("machine type");
  },
  ensureProviderComputeSshAccess: async (vm: any) => {
    await mockStep("let users in");
    letIn.push(vm.instance_generation);
  },
}));
jest.mock("../vm-ssh", () => ({
  ...jest.requireActual("../vm-ssh"),
  makeVmShell: (target: any, { signal }: any = {}) => ({
    run: async (command: string, opts: any) => {
      await mockStep("a command on the server");
      const machine = cloud.of({ id: target.vm_id });
      if (
        machine?.status !== "running" ||
        target.host !== cloud.answer(machine).public_ip ||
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
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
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
jest.mock("../buckets", () => ({
  ...jest.requireActual("../buckets"),
  placeCloudVolume: async () => {
    const act = duringPlacement;
    duringPlacement = undefined;
    await act?.();
    return { bucket: "test-bucket", region: "enam" };
  },
}));
jest.mock("../hub-head", () => ({
  ...jest.requireActual("../hub-head"),
  readCloudVolumeHeadOnHub: async (volume: any) =>
    buildAllowed
      ? await r2.readHead()
      : await jest
          .requireActual("../hub-head")
          .readCloudVolumeHeadOnHub(volume),
}));
jest.mock("../credentials", () => ({
  ...jest.requireActual("../credentials"),
  mintCloudVolumeCredentials: async (opts: any) =>
    await new (jest.requireActual("./fake-vm").FakeServer)("mint", r2).mint(
      opts,
    ),
}));
jest.mock("../sb-cloud-binary", () => ({
  ...jest.requireActual("../sb-cloud-binary"),
  pinnedSbCloudBinary: async () =>
    buildAllowed
      ? {}
      : await jest.requireActual("../sb-cloud-binary").pinnedSbCloudBinary(),
  ensureSbCloudInstalled: async () => {},
}));
jest.mock("../../vm-ssh-identity", () => ({
  ...jest.requireActual("../../vm-ssh-identity"),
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
jest.mock("../../project-access", () => ({
  ...jest.requireActual("../../project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: async () => {},
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async ({ subject, body }: any) => {
    alerts.push(subject);
    alertTexts.push(body);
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
      ...mockSettings,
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
  ...require("../../funding/__tests__/policy-source").mockPolicySource(),
  getDedicatedHostPolicySnapshotForAccount: async ({
    account_id,
    funding_mode_override,
  }: any) => {
    if (unknownPayers.has(account_id)) throw new Error("no answer");
    const client = await getPool().connect();
    try {
      return await require("../../funding/__tests__/policy-source")
        .mockPolicySource()
        .getDedicatedHostPolicySnapshotLocal(account_id, {
          client,
          funding_mode_override,
        });
    } finally {
      client.release();
      await afterLook?.(account_id);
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
  buildAllowed = true;
  lostSsh = false;
  duringPlacement = undefined;
  unanswered.clear();
  unknownPayers.clear();
  afterLook = undefined;
  startAnswerLost = false;
  lostBefore = Infinity;
  steps.length = 0;
  alerts.length = alertTexts.length = 0;
  for (const name in mockSettings) delete mockSettings[name];
});
/** What a test expects to be lost; else nothing may be. */
let expectedLoss: string[][] = [];
export const expectLoss = (...files: string[]) => (expectedLoss = [files]);
afterEach(async () => {
  await resources.cleanup();
  const [wrong, lost, expected] = [cloud.wrong, cloud.lost, expectedLoss];
  expectedLoss = [];
  expect(wrong).toEqual([]);
  expect(lost).toEqual(expected);
  expect(r2.overlapped).toBe(false);
});

export const rate = (hourly: string) => ({
  hourly_cost_usd: hourly,
  provider_hourly_cost_usd: hourly,
  pricing_snapshot: { version: 1, components: [], hourly },
});

/** Just made by its owner, and not started yet. */
export async function newVm(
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
export async function newCourseVm() {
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

export const read = async (vm: { id: string }) =>
  (await getComputeVmById(vm.id))!;

/** One work of the worker. Returns how it ended. */
export async function work(
  vm: { id: string },
  action = "reconcile",
): Promise<string> {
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
export async function until(
  vm: { id: string },
  state: string,
  action?: string,
) {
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

export async function ask(
  vm: { id: string },
  desired_state: "running" | "stopped",
) {
  await requestScheduledVmState({
    vm: await read(vm),
    desired_state,
    actor_kind: "owner",
    idempotency_key: randomUUID(),
  });
}

/** Made, started, and with these files in /home. */
export async function running(...files: string[]) {
  const vm = await newVm();
  await until(vm, "ready", "provision");
  for (const name of files) server(vm).write(name);
  return vm;
}
export const server = (vm: { id: string }) => cloud.of(vm)!.on;

/** Its user shut it down a while after its start, and one look, before anybody asked for
 * a stop, has seen it. */
export const shutDown = async () => {
  const vm = await running("a");
  await getPool().query(
    "UPDATE compute_vms SET ready_at=ready_at - interval '1 minute' WHERE id=$1",
    [vm.id],
  );
  cloud.of(vm)!.status = "stopped";
  await work(vm);
  const { public_ip, metadata } = await read(vm);
  expect(public_ip).toBeNull();
  expect(metadata.provider_observation.stopped_at).toBeTruthy();
  return vm;
};
/** By its owner, who keeps /home. */
export const askToDelete = async (vm: { id: string }) =>
  await updateComputeVm(vm.id, { desired_state: "deleted", state: "deleting" });

export const charges = async (vm: { id: string }) =>
  (
    await getPool().query(
      `SELECT description->>'billing_state' AS state, period_end IS NULL AS open
         FROM purchases WHERE tag=$1 ORDER BY id`,
      [`dedicated-host:${vm.id}`],
    )
  ).rows.map(({ state, open }) => (open ? `${state}...` : state));

export const failing = { push: { exit: 1, stdout: '{"error":"no space"}' } };

/** Does this once for every step that its first work has: that work ends there, and
 * others go on. */
export async function atEveryStep(
  prepare: () => Promise<{ id: string }>,
  begin: (vm: { id: string }) => Promise<void>,
  finish: (vm: { id: string }) => Promise<void>,
  action?: string,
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
    timers.clear();
    lostBefore = n;
    const lostAt = new Promise<string>((done) => {
      onLost = () => done(steps[n - 1]);
    });
    const at = await Promise.race([
      lostAt,
      work(vm, action).then(() => undefined),
    ]);
    lostBefore = Infinity;
    try {
      await finish(vm);
    } catch (err) {
      throw new Error(`lost before step ${n} (${at}): ${err}`);
    }
    if (!at) return n;
  }
}

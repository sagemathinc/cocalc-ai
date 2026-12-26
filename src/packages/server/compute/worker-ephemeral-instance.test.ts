/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Providers whose stop deletes the instance ("after-create" /home volumes):
// a running instance gets its volume attached and /home mounted over SSH
// with the exact device the provider reported, before readiness; and a start
// without capacity leaves the VM stopped with a clear error, not a loop.

const MOUNT_REACHED = "mount reached";
let mockCapabilities: Record<string, unknown> = {};
let vmRow: any;
const volumeRow: any = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "home",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "gcp",
  region: "us-west1",
  state: "ready",
  desired_state: "ready",
  ready_at: new Date(),
  metadata: {},
};
const calls: string[] = [];
const volumeUpdates: any[] = [];
const instanceUpdates: any[] = [];
let createError: Error | undefined;
let observed: any;

jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...mockCapabilities,
    }),
  };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
// any query a mock below misses fails, instead of reaching real SQL
jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => {
    advance(leaseRenewalMs);
    return vmRow;
  },
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    // (the conditional update, on the in-memory row)
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    vmRow = { ...vmRow, ...updates(vmRow) };
    return { vm: vmRow, applied: true };
  },
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async (_vm: any, patch: any) => {
    instanceUpdates.push(patch);
  },
  listDeletedVmsWithProjectSshConfig: async () => [vmRow],
  renewCurrentComputeWorkLease: async () => advance(leaseRenewalMs),
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));
let volumeLookups = 0;
let stopOnSecondVolumeLookup = false;
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => {
    volumeLookups += 1;
    // the readiness wait looks the volume up, then gives up at once when
    // the VM is no longer wanted running: no real SSH in this test
    if (stopOnSecondVolumeLookup && volumeLookups >= 2) {
      vmRow = { ...vmRow, desired_state: "stopped" };
    }
    return volumeRow;
  },
  detachComputeVolumeFromVm: async () => undefined,
  updateComputeVolume: async (_id: string, patch: any) => {
    volumeUpdates.push(patch);
    return { ...volumeRow, ...patch };
  },
  confirmComputeVolumeSize: async (_id: string, observed: any, patch: any) => {
    volumeUpdates.push({ ...patch, effective_size_gb: observed });
    return { volume: { ...volumeRow, ...patch }, grown: false };
  },
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
  deleteHostDns: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async () => observed,
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    address: "1.2.3.4",
  }),
  createProviderComputeVm: async () => {
    calls.push("create");
    if (createError) throw createError;
    return { instance_id: "i-1", public_ip: "1.2.3.4" };
  },
  inspectProviderComputeVolume: async () => ({ users: [], size_gb: 50 }),
  ensureProviderComputeSshAccess: async () => undefined,
  stopProviderComputeVm: async () => {
    calls.push("provider stop");
    advance(PROVIDER_STOP_MS);
  },
  deleteProviderComputeVm: async () => {
    calls.push("provider delete");
    providerDeletedAt = new Date();
  },
  releaseProviderComputePublicAddress: async () => {
    calls.push("release address");
  },
  attachProviderComputeHomeVolume: async () => {
    calls.push("attach");
    return "/dev/disk/by-id/virtio-abc";
  },
  mountProviderComputeHomeVolume: async (
    _vm: any,
    host: string,
    device: string,
  ) => {
    calls.push(`mount ${host} ${device}`);
    throw new Error(MOUNT_REACHED);
  },
}));
const PROVIDER_STOP_MS = 20_000;
/** time passes, in the tests with a fake clock */
function advance(ms: number) {
  if (fakeClock) jest.setSystemTime(Date.now() + ms);
}
let fakeClock = false;
// how long each project takes to answer, and whether it is an old one
let projectDelayMs = 0;
// how long the database takes to renew the work's lease, after each phase, and
// to record what the provider said
let leaseRenewalMs = 0;
let providerDeletedAt: Date | undefined;
let oldProjects = false;
const charges: any[] = [];
let mockGrants: any[] = [];
const sshConfigSyncs: any[] = [];
const failingProjects = new Set<string>();
let loseWorkerAfterConfigWrite = false;
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => mockGrants,
  // (as in SQL)
  updateComputeVmProjectAccessState: async (opts: any) => {
    if (loseWorkerAfterConfigWrite) throw Error("worker lost");
    mockGrants = mockGrants.map((grant) => {
      if (grant.project_id !== opts.project_id) return grant;
      const { sync_failures = 0, ...metadata } = grant.metadata;
      return {
        ...grant,
        state: opts.state,
        error: opts.error,
        updated_at: new Date(),
        metadata: {
          ...metadata,
          ...(opts.sync_failed ? { sync_failures: sync_failures + 1 } : {}),
          ...(opts.ssh_config ? { ssh_config: opts.ssh_config } : {}),
        },
      };
    });
  },
}));
jest.mock("@cocalc/server/projects/managed-vm-ssh-config", () => ({
  syncManagedVmProjectSshConfig: async (opts: any) => {
    sshConfigSyncs.push(opts);
    calls.push(`config ${opts.stopped ? "stopped" : "running"}`);
    advance(projectDelayMs);
    if (failingProjects.has(opts.project_id)) throw Error("no such service");
    return {
      alias: opts.vm_name,
      changed: true,
      ...(oldProjects ? {} : { stopped: opts.enabled && opts.stopped }),
    };
  },
}));
// billing is covered elsewhere
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    calls.push("billing stopped");
    charges.push(opts);
  },
  closeDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    calls.push("billing stopped");
    charges.push(opts);
  },
}));

import {
  handleComputeWork,
  managedVmProjectAccessKeyFingerprint,
  noCapacityMessage,
  removeSshConfigOfDeletedVms,
} from "./worker";
import { ComputeCapacityError } from "./providers/types";

function vm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "n2-standard-4",
    provider_instance_id: "i-1",
    state: "starting",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: volumeRow.id,
    funding_mode: "account-prepaid",
    metadata: {},
    ...overrides,
  };
}

const REAL_TIMERS = [
  "nextTick",
  "setImmediate",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
] as const;

const startWork = () =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "start",
    idempotency_key: "start-1",
  } as any);

beforeEach(() => {
  volumeLookups = 0;
  stopOnSecondVolumeLookup = false;
  mockCapabilities = {};
  calls.length = 0;
  volumeUpdates.length = 0;
  instanceUpdates.length = 0;
  sshConfigSyncs.length = 0;
  failingProjects.clear();
  loseWorkerAfterConfigWrite = false;
  projectDelayMs = 0;
  leaseRenewalMs = 0;
  oldProjects = false;
  charges.length = 0;
  mockGrants = [];
  createError = undefined;
  observed = {
    status: "running",
    instance: { instance_id: "i-1", public_ip: "1.2.3.4", metadata: {} },
  };
});

describe("the projects' SSH config of a VM that stops and starts", () => {
  const PROJECT = "44444444-4444-4444-8444-444444444444";
  const OTHER = "55555555-5555-4555-8555-555555555555";
  const grant = (project_id = PROJECT, metadata: any = {}) => ({
    vm_id: "11111111-1111-4111-8111-111111111111",
    project_id,
    ssh_public_key: "ssh-ed25519 AAAAproject",
    state: "ready",
    revoked_at: null,
    updated_at: new Date(),
    metadata,
  });
  const stoppable = (overrides: any = {}) =>
    vm({
      state: "stopping",
      desired_state: "stopped",
      public_ip: "1.2.3.4",
      public_address_id: "addr-1",
      public_hostname: "vmd-x.example.test",
      home_volume_id: null,
      ...overrides,
      metadata: {
        billing: {
          stopped_rate: {
            hourly_cost_usd: "0.000000",
            pricing_snapshot: { version: 1, components: [] },
          },
        },
        project_ssh_public_keys: ["ssh-ed25519 AAAAproject"],
        ...overrides.metadata,
      },
    });
  const work = (action: "stop" | "reconcile" | "delete") => {
    // (written before a delete is queued)
    if (action === "delete") vmRow = { ...vmRow, desired_state: "deleted" };
    return handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action,
      idempotency_key: `${action}-1`,
    } as any);
  };

  // the reconcile path: the server is already gone
  for (const action of ["stop", "reconcile"] as const) {
    it(`says the VM is stopped before its address is released (${action})`, async () => {
      mockGrants = [grant()];
      vmRow = stoppable();
      observed = { status: "missing" };
      await work(action);
      expect(calls.filter((c) => /config|release/.test(c))).toEqual([
        "config stopped",
        "release address",
      ]);
      expect(sshConfigSyncs).toEqual([
        expect.objectContaining({
          hostname: "vmd-x.example.test",
          stopped: true,
          enabled: true,
        }),
      ]);
      expect(mockGrants[0].metadata.ssh_config).toBe("stopped");
      expect(vmRow).toMatchObject({ state: "stopped", public_ip: null });
      // confirmed: the next pass has nothing to do
      await work("reconcile");
      expect(sshConfigSyncs).toHaveLength(1);
    });

    it(`releases the address although a project can't be told, and retries that project (${action})`, async () => {
      failingProjects.add(PROJECT);
      mockGrants = [grant(), grant(OTHER)];
      vmRow = stoppable();
      observed = { status: "missing" };
      await work(action);
      expect(calls.filter((c) => /config|release/.test(c))).toEqual([
        "config stopped",
        "config stopped",
        "release address",
      ]);
      expect(vmRow).toMatchObject({ state: "stopped", public_ip: null });
      // its access is not broken: only the note is missing
      expect(mockGrants).toMatchObject([
        {
          state: "ready",
          metadata: { ssh_config: "unknown", sync_failures: 1 },
        },
        { state: "ready", metadata: { ssh_config: "stopped" } },
      ]);
      // not before its backoff has passed
      await work("reconcile");
      expect(sshConfigSyncs).toHaveLength(2);
      failingProjects.clear();
      mockGrants[0].updated_at = new Date(Date.now() - 61_000);
      await work("reconcile");
      expect(sshConfigSyncs.slice(2)).toContainEqual(
        expect.objectContaining({ project_id: PROJECT, stopped: true }),
      );
      expect(mockGrants[0].metadata).toEqual({ ssh_config: "stopped" });
    });
  }

  it("an older project's answer is not taken for a confirmation", async () => {
    oldProjects = true;
    mockGrants = [grant()];
    vmRow = stoppable();
    observed = { status: "missing" };
    await work("stop");
    expect(vmRow).toMatchObject({ state: "stopped", public_ip: null });
    expect(mockGrants[0]).toMatchObject({
      state: "ready",
      metadata: { ssh_config: "unknown", sync_failures: 1 },
    });
    // it says what is missing, not that a restart would bring it
    expect(mockGrants[0].error).toBe(
      "the project didn't confirm that it noted the VM as stopped",
    );
    // retried, until the project confirms it
    mockGrants[0].updated_at = new Date(Date.now() - 61_000);
    await work("reconcile");
    expect(mockGrants[0].metadata.sync_failures).toBe(2);
    oldProjects = false;
    mockGrants[0].updated_at = new Date(Date.now() - 121_000);
    await work("reconcile");
    expect(mockGrants[0].metadata).toEqual({ ssh_config: "stopped" });
  });

  it("is no longer retried when the VM has been stopped for a day", async () => {
    mockGrants = [grant()];
    vmRow = stoppable({
      state: "stopped",
      public_ip: null,
      public_address_id: null,
      stopped_at: new Date(Date.now() - 23 * 3600_000),
    });
    observed = { status: "missing" };
    failingProjects.add(PROJECT);
    await work("reconcile");
    expect(sshConfigSyncs).toHaveLength(1);
    mockGrants[0].updated_at = new Date(Date.now() - 3600_000);
    vmRow.stopped_at = new Date(Date.now() - 25 * 3600_000);
    await work("reconcile");
    expect(sshConfigSyncs).toHaveLength(1);
  });

  describe("and slow projects", () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: Date.now(), doNotFake: [...REAL_TIMERS] });
      fakeClock = true;
      projectDelayMs = 30_000;
      leaseRenewalMs = 7_000;
      failingProjects.add(OTHER);
    });
    afterEach(() => {
      fakeClock = false;
      jest.useRealTimers();
    });

    it("a stop ends the run and its charge when the provider stopped, and asks a project that is backing off only after recording it", async () => {
      mockGrants = [
        grant(),
        {
          ...grant(OTHER, { sync_failures: 5, ssh_config: "unknown" }),
        },
      ];
      vmRow = stoppable({ ready_at: new Date(Date.now() - 3600_000) });
      observed = { status: "missing" };
      const end = new Date(Date.now() + PROVIDER_STOP_MS);
      await work("stop");
      expect(calls).toEqual([
        "provider stop",
        "config stopped",
        "release address",
        "billing stopped",
        "config stopped",
      ]);
      expect(sshConfigSyncs.map(({ project_id }) => project_id)).toEqual([
        PROJECT,
        OTHER,
      ]);
      expect(Date.now()).toBeGreaterThan(end.valueOf() + 60_000);
      expect(vmRow.stopped_at).toEqual(end);
      expect(instanceUpdates).toContainEqual({ stopped: end });
      // the stopped charge starts, and so the running one ends, here
      expect(charges).toEqual([
        expect.objectContaining({ billing_state: "stopped", started_at: end }),
      ]);
    });

    it("a server found gone has stopped by when the provider was asked, not when that was recorded", async () => {
      mockGrants = [grant()];
      vmRow = stoppable();
      observed = { status: "missing" };
      const asked = new Date();
      await work("reconcile");
      expect(calls).toEqual([
        "config stopped",
        "release address",
        "billing stopped",
      ]);
      expect(Date.now()).toBeGreaterThan(asked.valueOf() + 30_000);
      expect(vmRow).toMatchObject({ state: "stopped", stopped_at: asked });
      // (it has no boot storage: nothing is charged from then on)
      expect(charges).toEqual([expect.objectContaining({ ended_at: asked })]);
    });

    it("a VM marked stopped whose running charge was left open: it ends when that was found, not after the projects were told", async () => {
      mockGrants = [grant()];
      vmRow = stoppable({ state: "stopped", billing_state: "running" });
      observed = { status: "stopped" };
      const asked = new Date();
      await work("reconcile");
      expect(calls).toContain("config stopped");
      expect(Date.now()).toBeGreaterThan(asked.valueOf() + 30_000);
      expect(charges).toEqual([
        expect.objectContaining({
          billing_state: "stopped",
          started_at: asked,
        }),
      ]);
    });

    it("a delete ends the running charge when the provider stopped, and removes the projects' entries", async () => {
      projectDelayMs = 10_000;
      mockGrants = [grant(), grant(OTHER)];
      vmRow = stoppable({ state: "ready", billing_state: "running" });
      const end = new Date(Date.now() + PROVIDER_STOP_MS);
      await work("delete");
      expect(calls).toEqual([
        "provider stop",
        "billing stopped",
        "config stopped",
        "config stopped",
        "provider delete",
        "billing stopped",
        "release address",
        "billing stopped",
      ]);
      expect(sshConfigSyncs.map(({ enabled }) => enabled)).toEqual([
        false,
        false,
      ]);
      expect(vmRow).toMatchObject({ state: "deleted", stopped_at: end });
      expect(instanceUpdates).toContainEqual({ deleted: true, stopped: end });
      // (the run until the stop; it has no disk that costs anything after it)
      expect(charges).toEqual([
        expect.objectContaining({ ended_at: end }),
        expect.objectContaining({ ended_at: providerDeletedAt }),
        expect.objectContaining({ ended_at: providerDeletedAt }),
      ]);
      // the entry that could not be removed is remembered
      expect(mockGrants.map(({ metadata }) => metadata)).toEqual([
        { ssh_config: "none" },
        { ssh_config: "unknown", sync_failures: 1 },
      ]);
      // and removed later, once its backoff has passed
      failingProjects.clear();
      await removeSshConfigOfDeletedVms();
      expect(mockGrants[1].metadata.ssh_config).toBe("unknown");
      advance(61_000);
      await removeSshConfigOfDeletedVms();
      expect(sshConfigSyncs.at(-1)).toMatchObject({
        project_id: OTHER,
        enabled: false,
      });
      expect(mockGrants[1].metadata).toEqual({ ssh_config: "none" });
    });

    it("a delete without a stop ends the running charge when the provider deleted", async () => {
      mockCapabilities = { stopBeforeDelete: false };
      vmRow = stoppable({ state: "ready", billing_state: "running" });
      await work("delete");
      expect(calls).not.toContain("provider stop");
      expect(vmRow.stopped_at).toEqual(providerDeletedAt);
      expect(charges[0].ended_at).toEqual(providerDeletedAt);
    });

    it("projects that can't be reached don't hold up a delete; the rest is asked later", async () => {
      const projects = [1, 2, 3, 4, 5].map((n) => `${n}${PROJECT.slice(1)}`);
      for (const project of projects) failingProjects.add(project);
      mockGrants = projects.map((project) => grant(project));
      vmRow = stoppable({ state: "ready", billing_state: "running" });
      await work("delete");
      expect(vmRow.state).toBe("deleted");
      expect(sshConfigSyncs.map(({ project_id }) => project_id)).toEqual([
        projects[0],
      ]);
      failingProjects.clear();
      await removeSshConfigOfDeletedVms();
      expect(sshConfigSyncs.map(({ project_id }) => project_id)).toEqual(
        projects,
      );
    });

    it("(control) deleting a VM that was stopped before charges for its disk until it is deleted", async () => {
      mockGrants = [grant()];
      const stopped_at = new Date(Date.now() - 3600_000);
      vmRow = stoppable({
        state: "stopped",
        public_ip: null,
        billing_state: "stopped",
        stopped_at,
      });
      await work("delete");
      expect(vmRow.stopped_at).toEqual(stopped_at);
      expect(charges[0].ended_at).toEqual(providerDeletedAt);
      expect(charges[0].ended_at).toEqual(vmRow.deleted_at);
    });
  });

  it("is repaired by the next pass if the worker is lost before the release", async () => {
    mockGrants = [grant()];
    vmRow = stoppable();
    observed = { status: "missing" };
    loseWorkerAfterConfigWrite = true;
    await expect(work("reconcile")).rejects.toThrow("worker lost");
    expect(calls).not.toContain("release address");
    loseWorkerAfterConfigWrite = false;
    calls.length = 0;
    await work("reconcile");
    expect(calls).toEqual([
      "config stopped",
      "release address",
      "billing stopped",
    ]);
    expect(mockGrants[0].metadata.ssh_config).toBe("stopped");
  });

  it("is written for a stopped VM whose address is gone but whose project was never told", async () => {
    mockGrants = [grant()];
    vmRow = stoppable({
      state: "stopped",
      public_ip: null,
      public_address_id: null,
      billing_state: "stopped",
    });
    observed = { status: "missing" };
    await work("reconcile");
    expect(calls).toEqual(["config stopped"]);
    await work("reconcile");
    expect(calls).toEqual(["config stopped"]);
  });

  it("is not written again in a project that confirmed it, while another one doesn't", async () => {
    mockGrants = [grant(), grant(OTHER)];
    vmRow = stoppable();
    observed = { status: "missing" };
    failingProjects.add(OTHER);
    await work("stop");
    const both = [PROJECT, OTHER];
    expect(sshConfigSyncs.map(({ project_id }) => project_id)).toEqual(both);
    failingProjects.add(PROJECT); // (it would lose its confirmation)
    for (let pass = 1; pass <= 2; pass++) {
      mockGrants[1].updated_at = new Date(Date.now() - 3600_000);
      await work("reconcile");
      expect(sshConfigSyncs.map(({ project_id }) => project_id)).toEqual([
        ...both,
        ...Array(pass).fill(OTHER),
      ]);
    }
    expect(mockGrants[0].metadata.ssh_config).toBe("stopped");
  });

  it("is written before the address is released even if it is recorded as written", async () => {
    // (as after a worker was lost while the VM came up)
    mockGrants = [grant(PROJECT, { ssh_config: "stopped" })];
    vmRow = stoppable();
    observed = { status: "missing" };
    await work("reconcile");
    expect(calls).toEqual([
      "config stopped",
      "release address",
      "billing stopped",
    ]);
  });

  it("is repaired if the worker was lost after the VM became ready", async () => {
    mockGrants = [grant(PROJECT, { ssh_config: "stopped" })];
    vmRow = stoppable({
      state: "ready",
      desired_state: "running",
      billing_state: "running",
      dns_state: "ready",
      metadata: {
        project_ssh_provider_key_fingerprint:
          managedVmProjectAccessKeyFingerprint(mockGrants),
      },
    });
    await work("reconcile");
    expect(calls).toEqual(["config running"]);
    expect(mockGrants[0].metadata.ssh_config).toBe("running");
    // (control) once: the next pass has nothing to do
    await work("reconcile");
    expect(sshConfigSyncs).toHaveLength(1);
  });
});

describe("an after-create /home volume", () => {
  it("is attached and mounted with the reported device before readiness", async () => {
    mockCapabilities = { homeVolumeAttach: "after-create" };
    vmRow = vm();
    await expect(startWork()).rejects.toThrow(MOUNT_REACHED);
    expect(calls).toEqual([
      "attach",
      "mount 1.2.3.4 /dev/disk/by-id/virtio-abc",
    ]);
    expect(volumeUpdates).toContainEqual(
      expect.objectContaining({
        attachment_state: "attached",
        metadata: expect.objectContaining({
          attached_device: "/dev/disk/by-id/virtio-abc",
        }),
      }),
    );
  });

  it("(control) an in-spec volume is not attached or mounted over SSH", async () => {
    vmRow = vm();
    stopOnSecondVolumeLookup = true;
    await startWork().catch(() => undefined);
    expect(volumeLookups).toBeGreaterThanOrEqual(2);
    expect(calls).not.toContain("attach");
    expect(calls.some((c) => c.startsWith("mount"))).toBe(false);
  });
});

describe("no capacity at start", () => {
  it("leaves the VM stopped with a clear error, suggesting another machine", async () => {
    mockCapabilities = { stoppedMachineChange: "any-machine-in-region" };
    vmRow = vm({
      home_volume_id: null,
      state: "stopped",
      metadata: {
        billing: {
          stopped_rate: {
            hourly_cost_usd: "0.000000",
            pricing_snapshot: { version: 1, components: [] },
          },
        },
      },
    });
    observed = { status: "missing", instance: undefined };
    createError = new ComputeCapacityError("n3-A100x1", "CANADA-1");
    await startWork();
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error:
        "no capacity for n3-A100x1 in CANADA-1 right now. Start it again later, or choose another machine type in us-west1.",
    });
    expect(instanceUpdates).toContainEqual(
      expect.objectContaining({
        deleted: true,
        terminal_reason: "no_capacity",
      }),
    );
  });

  it("(control) other errors still fail the work", async () => {
    // a fake clock, so the second attempt is a second later
    jest.useFakeTimers({
      doNotFake: [
        "nextTick",
        "setImmediate",
        "setTimeout",
        "setInterval",
        "clearTimeout",
        "clearInterval",
        "queueMicrotask",
      ],
    });
    const t0 = Date.parse("2026-12-12T00:00:00Z");
    jest.setSystemTime(t0);
    vmRow = vm({ home_volume_id: null, state: "stopped" });
    observed = { status: "missing", instance: undefined };
    createError = new Error("provider exploded");
    await expect(startWork()).rejects.toThrow("provider exploded");
    expect(vmRow.desired_state).toBe("running");
    // the failure is counted, once
    const counted = vmRow.metadata.provision_failures;
    expect(counted).toMatchObject({
      count: 1,
      last_error: "Error: provider exploded",
    });
    expect(counted.stop_requested).toBeUndefined();
    // a failure right after it (closer than a reconcile pass) is not counted
    jest.setSystemTime(t0 + 1000);
    try {
      await expect(startWork()).rejects.toThrow("provider exploded");
      expect(vmRow.metadata.provision_failures).toEqual(counted);
    } finally {
      jest.useRealTimers();
    }
  });

  it("suggests another machine only where a stopped VM can change to one", () => {
    const err = new ComputeCapacityError("m", "R");
    expect(
      noCapacityMessage({ provider: "gcp", region: "R" } as any, err),
    ).toBe("no capacity for m in R right now. Start it again later.");
  });
});

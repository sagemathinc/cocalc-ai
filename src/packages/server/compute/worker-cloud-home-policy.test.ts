/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The worker's side of a cloud /home VM's final save before stop
// (policy.ts stopDecision), its periodic saves, and a failed restore:
// - a transient failure is retried within the time budget; after it, the
//   VM keeps running (billed), the owner is told once, and the save is
//   still retried slowly;
// - stale (exit 3) and repair-required (exit 5) saves are not retried:
//   the owner is told, the VM keeps running;
// - a server the provider confirms gone is not waited for: the loss is
//   recorded as an audit event; so is the owner's discard;
// - a periodic save's failure never marks the VM failed;
// - a failed restore stops the VM (its server deleted), isn't retried by
//   reconcile, and tells the owner.

import { EventEmitter } from "node:events";

let vmRow: any;
const calls: string[] = [];
const events: any[] = [];
const enqueued: any[] = [];
const notices: string[] = [];
const vmUpdates: any[] = [];
const lockedChecks: any[] = [];
const waitingFor = new Set<string>();
let providerStatus = "running";
let finalSaveStartedAt = new Date();
const mockSave = jest.fn();
const mockStartCloudHome = jest.fn();
const mockSaveNow = jest.fn();
const mockRecordSaveError = jest.fn();

jest.mock("node:net", () => {
  const actual = jest.requireActual("node:net");
  const createConnection = () => {
    const socket: any = new EventEmitter();
    socket.destroy = () => undefined;
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
  return {
    ...actual,
    __esModule: true,
    default: { ...actual, createConnection },
    createConnection,
  };
});
jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process");
  return {
    ...actual,
    // the readiness check over SSH
    execFile: (_cmd: string, _args: string[], _opts: any, cb: any) =>
      cb(null, "", ""),
  };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    // (every managed VM provider's switch on, as on a site that uses them)
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  // (updateComputeVmIf: the check and the write, against this mock)
  updateComputeVmIf: async (id: string, patch: any, holds: any) => {
    const m = jest.requireMock("./db") as any;
    const current = await m.getComputeVmById(id);
    return current && holds(current)
      ? { vm: await m.updateComputeVm(id, patch) }
      : { vm: current, skipped: true };
  },
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmUpdates.push(patch);
    if (patch.state) calls.push(`state ${patch.state}`);
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  setComputeVmProvisionFailures: async () => vmRow,
  updateComputeVmProviderObservation: async () => vmRow,
  updateComputeInstance: async () => undefined,
  computeInstanceGenerationEnded: async () => false,
  appendComputeEvent: async (event: any) => {
    events.push(event);
  },
  enqueueComputeWork: async (work: any) => {
    enqueued.push(work);
    return "w2";
  },
}));
jest.mock("./scheduled-stop", () => {
  const actual = jest.requireActual("./scheduled-stop");
  return {
    ...actual,
    // the row as the lock would read it
    lockedStopIntent: async (_id: string, expected: any, opts: any) => {
      lockedChecks.push(expected);
      return actual.stopIntentHolds(vmRow, expected, opts) ? vmRow : undefined;
    },
  };
});
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  // (the provider has no server of the VM left: the stop completes)
  providerComputeInstancesLeft: async () => [],
  inspectProviderComputeVm: async (vm: any) => ({
    status: providerStatus,
    instance:
      providerStatus === "running"
        ? { public_ip: vm.public_ip ?? "203.0.113.7" }
        : undefined,
  }),
  stopProviderComputeVm: async () => {
    calls.push("provider stop");
  },
  detachNebiusComputeVmForIntentionalStop: async () => undefined,
  releaseProviderComputePublicAddress: async () => undefined,
  ensureProviderComputeSshAccess: async () => {
    calls.push("ssh keys");
  },
}));
jest.mock("./cloud-home/lifecycle", () => ({
  ...jest.requireActual("./cloud-home/lifecycle"),
  saveCloudHomeBeforeStop: (...a: any[]) => mockSave(...a),
  startCloudHome: (...a: any[]) => mockStartCloudHome(...a),
  saveCloudHomeNow: (...a: any[]) => mockSaveNow(...a),
  recordCloudHomeSaveError: (...a: any[]) => mockRecordSaveError(...a),
  cloudHomeInstanceGone: async () => {
    calls.push("instance gone");
  },
  cloudHomeStopWaitsForOwner: async (_vm: any, block: string) => {
    const newly = !waitingFor.has(block);
    waitingFor.add(block);
    return newly;
  },
  cloudHomeStopCancelled: async () => false,
  cloudHomeFinalSaveStartedAt: async () => finalSaveStartedAt,
}));
jest.mock("./funding/resource-notices", () => ({
  deliverComputeResourceNotices: async () => undefined,
  notifyComputeVmOwner: async (_vm: any, reason: string) => {
    notices.push(reason);
  },
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async (_vm: any, fn: any) =>
    await fn({ privateKeyPath: "/tmp/key", publicKey: "ssh-ed25519 AAAA hub" }),
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
  updateComputeVmProjectAccessState: async () => undefined,
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
  closeDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));

import { handleComputeWork, RetryableComputeWorkError } from "./worker";
import {
  CloudHomeRestoreError,
  CloudHomeStopError,
} from "./cloud-home/lifecycle";
import { STOP_PUSH_BUDGET_MS } from "./cloud-home/policy";

const VM_ID = "11111111-1111-4111-8111-111111111111";

function hyperstackVm(overrides: any = {}) {
  return {
    id: VM_ID,
    name: "gpu-box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "hyperstack",
    region: "CANADA-1",
    zone: null,
    machine_type: "n3-RTX-A6000x1",
    provider_instance_id: "42",
    state: "ready",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 3,
    ssh_user: "user",
    public_ip: "203.0.113.7",
    home_volume_id: null,
    funding_mode: "account-prepaid",
    metadata: { cloud_home: true, temporary_home: true },
    ...overrides,
  };
}

const work = (action: string, payload?: any) =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: VM_ID,
    action,
    idempotency_key: `${action}-1`,
    payload,
  } as any);

const ago = (ms: number) => new Date(Date.now() - ms);

beforeEach(() => {
  calls.length = 0;
  events.length = 0;
  enqueued.length = 0;
  notices.length = 0;
  vmUpdates.length = 0;
  lockedChecks.length = 0;
  finalSaveStartedAt = new Date();
  waitingFor.clear();
  providerStatus = "running";
  mockSave.mockReset();
  mockStartCloudHome.mockReset();
  mockSaveNow.mockReset();
  mockRecordSaveError.mockReset();
});

describe("the final save before stop", () => {
  it("passes the controller key (to quiesce the user) and deletes only after a confirmed save", async () => {
    vmRow = hyperstackVm();
    mockSave.mockResolvedValue({ outcome: "saved", roles: ["home"] });
    await work("stop").catch(() => undefined); // billing isn't set up here
    const [, target, opts] = mockSave.mock.calls[0];
    expect(target).toMatchObject({ host: "203.0.113.7", user: "user" });
    expect(opts.controllerPublicKey).toBe("ssh-ed25519 AAAA hub");
    expect(calls).toContain("provider stop");
  });

  it("a transient failure within the budget is retried soon; nothing is deleted", async () => {
    vmRow = hyperstackVm();
    mockSave.mockRejectedValue(
      new CloudHomeStopError("network unreachable", "transient", ago(60_000)),
    );
    const err = await work("stop").catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(err.failureState).toBe("ready");
    expect(err.retryAt.valueOf() - Date.now()).toBeLessThanOrEqual(2 * 60_000);
    expect(calls).not.toContain("provider stop");
    expect(notices).toEqual([]);
  });

  it("after the budget: the VM keeps running, the owner is told once, the save still retried slowly", async () => {
    vmRow = hyperstackVm();
    mockSave.mockRejectedValue(
      new CloudHomeStopError(
        "network unreachable",
        "transient",
        ago(STOP_PUSH_BUDGET_MS + 60_000),
      ),
    );
    await work("stop");
    expect(calls).not.toContain("provider stop");
    expect(vmRow.state).toBe("ready");
    expect(vmRow.error).toMatch(/keeps failing.*discard the changes/);
    expect(notices).toEqual(["cloud_home_save_failing"]);
    expect(events.map((e) => e.action)).toEqual([
      "cloud_home_save_waits_for_owner",
    ]);
    const retry = enqueued.find((w) => w.action === "stop");
    expect(retry.not_before.valueOf() - Date.now()).toBeGreaterThan(9 * 60_000);
    // a later pass: still not deleted, not told again
    await work("stop");
    expect(notices).toEqual(["cloud_home_save_failing"]);
    expect(calls).not.toContain("provider stop");
  });

  it.each([
    ["stale", "cloud_home_save_stale"],
    ["repair", "cloud_home_save_blocked"],
    ["unsaved", "cloud_home_save_blocked"],
  ] as const)(
    "%s: not retried blindly; the owner decides while the VM runs",
    async (kind, notice) => {
      vmRow = hyperstackVm();
      mockSave.mockRejectedValueOnce(
        new CloudHomeStopError(`save failed (${kind})`, kind, ago(60_000)),
      );
      await work("stop"); // resolves: no retry error
      expect(calls).not.toContain("provider stop");
      expect(vmRow.state).toBe("ready");
      expect(notices).toEqual([notice]);
      expect(enqueued.filter((w) => w.action === "stop")).toEqual([]);
      // each reconcile pass of the waiting stop: nothing attempted,
      // nothing changed, nobody told again
      vmUpdates.length = 0;
      mockSave.mockRejectedValueOnce(
        new CloudHomeStopError(vmRow.error, kind, ago(60_000), true),
      );
      await work("reconcile");
      expect(vmUpdates).toEqual([]);
      expect(notices).toEqual([notice]);
      expect(calls).not.toContain("provider stop");
    },
  );

  it("a server the provider says is gone: the loss is audited and the stop finishes", async () => {
    vmRow = hyperstackVm();
    mockSave
      .mockRejectedValueOnce(
        new CloudHomeStopError("ssh: no route to host", "transient", ago(1000)),
      )
      .mockResolvedValueOnce({
        outcome: "lost",
        last_saved_at: new Date("2026-12-17T10:00:00Z"),
      });
    providerStatus = "missing";
    await work("stop").catch(() => undefined);
    expect(mockSave.mock.calls[1][2].serverGone).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        action: "cloud_home_unsaved_lost",
        actor_kind: "worker",
        details: { last_saved_at: "2026-12-17T10:00:00.000Z" },
      }),
    );
    expect(calls).toContain("provider stop");
  });

  it("the owner's discard is audited, then the server is deleted", async () => {
    vmRow = hyperstackVm();
    mockSave.mockResolvedValue({
      outcome: "discarded",
      by: "22222222-2222-4222-8222-222222222222",
      last_saved_at: null,
    });
    await work("stop").catch(() => undefined);
    expect(events).toContainEqual(
      expect.objectContaining({
        action: "cloud_home_unsaved_discarded",
        actor_kind: "account",
        actor_account_id: "22222222-2222-4222-8222-222222222222",
      }),
    );
    expect(calls).toContain("provider stop");
  });
});

describe("a stop that no longer holds does nothing", () => {
  it("a slow retry queued after the budget, then the owner starts the VM again: the captured stop work changes nothing", async () => {
    vmRow = hyperstackVm({ stop_generation: 4 });
    mockSave.mockRejectedValue(
      new CloudHomeStopError(
        "network unreachable",
        "transient",
        ago(STOP_PUSH_BUDGET_MS + 60_000),
      ),
    );
    await work("stop");
    const retry = enqueued.find((w) => w.action === "stop");
    expect(retry.payload).toEqual({
      stop_generation: 4,
      instance_generation: 3,
    });
    // the owner starts it: running again, a new stop generation, no deadline
    vmRow = {
      ...vmRow,
      state: "ready",
      desired_state: "running",
      stop_generation: 5,
      stop_at: null,
      error: null,
    };
    calls.length = 0;
    vmUpdates.length = 0;
    mockSave.mockReset();
    mockSave.mockResolvedValue({ outcome: "saved", roles: ["home"] });
    await handleComputeWork({
      id: "w-retry",
      resource_kind: "vm",
      resource_id: VM_ID,
      action: "stop",
      idempotency_key: retry.idempotency_key,
      payload: retry.payload,
    } as any);
    expect(mockSave).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(vmUpdates).toEqual([]);
    expect(vmRow).toMatchObject({ state: "ready", desired_state: "running" });
  });

  it("even if the VM is meant to be stopped again later: stop work for an earlier stop generation does nothing", async () => {
    vmRow = hyperstackVm({ stop_generation: 6 });
    mockSave.mockResolvedValue({ outcome: "saved", roles: ["home"] });
    await work("stop", { stop_generation: 4, instance_generation: 3 });
    expect(mockSave).not.toHaveBeenCalled();
    expect(calls).not.toContain("provider stop");
  });

  it("stop work for a server since replaced (another instance generation) does nothing", async () => {
    vmRow = hyperstackVm({ stop_generation: 4, instance_generation: 7 });
    mockSave.mockResolvedValue({ outcome: "saved", roles: ["home"] });
    await work("stop", { stop_generation: 4, instance_generation: 3 });
    expect(mockSave).not.toHaveBeenCalled();
    expect(calls).not.toContain("provider stop");
  });

  it("the start is accepted while the final save is being prepared: the user is not quiesced", async () => {
    vmRow = hyperstackVm({ stop_generation: 4 });
    mockSave.mockImplementation(async (_vm: any, _target: any, opts: any) => {
      // a start commits before the save quiesces the user
      vmRow = { ...vmRow, desired_state: "running", stop_generation: 5 };
      return (await opts.stillWanted())
        ? { outcome: "saved", roles: ["home"] }
        : { outcome: "cancelled" };
    });
    await work("stop", { stop_generation: 4, instance_generation: 3 });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(calls).not.toContain("provider stop");
    expect(calls).not.toContain("state stopping");
  });

  it("a start that commits after the early check, while the save is prepared, cancels the stop before the quiesce", async () => {
    vmRow = hyperstackVm({ stop_generation: 4 });
    mockSave.mockImplementation(async (_vm: any, _target: any, opts: any) => {
      // as saveCloudHomeBeforeStop: the early check, then preparations,
      // then the locked handoff right before the user is quiesced
      if (!(await opts.stillWanted())) return { outcome: "cancelled" };
      vmRow = { ...vmRow, desired_state: "running", stop_generation: 5 };
      if ((await opts.onSaving()) === false) return { outcome: "cancelled" };
      calls.push("quiesce");
      return { outcome: "saved", roles: ["home"] };
    });
    await work("stop", { stop_generation: 4, instance_generation: 3 });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(calls).not.toContain("quiesce");
    expect(calls).not.toContain("state stopping");
    expect(calls).not.toContain("provider stop");
    expect(vmRow).toMatchObject({ desired_state: "running" });
  });

  it("past the handoff the stop goes through (recorded as stopping first)", async () => {
    vmRow = hyperstackVm({ stop_generation: 4 });
    mockSave.mockImplementation(async (_vm: any, _target: any, opts: any) => {
      if (!(await opts.stillWanted())) return { outcome: "cancelled" };
      if ((await opts.onSaving()) === false) return { outcome: "cancelled" };
      calls.push("quiesce");
      return { outcome: "saved", roles: ["home"] };
    });
    // (billing isn't set up here)
    await work("stop", { stop_generation: 4, instance_generation: 3 }).catch(
      () => undefined,
    );
    expect(calls.indexOf("state stopping")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("state stopping")).toBeLessThan(
      calls.indexOf("quiesce"),
    );
    expect(calls).toContain("provider stop");
  });

  it("the stop of a start given up on, superseded by a new start, does nothing", async () => {
    vmRow = hyperstackVm({
      state: "starting",
      desired_state: "running",
      stop_generation: 2,
    });
    await work("stop", { stop_generation: 1, instance_generation: 3 });
    expect(calls).toEqual([]);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("a failure before the save itself (e.g. the controller identity) uses the same time budget", async () => {
    vmRow = hyperstackVm();
    mockSave.mockRejectedValue(new Error("could not load the controller key"));
    finalSaveStartedAt = ago(STOP_PUSH_BUDGET_MS + 60_000);
    await work("stop");
    expect(calls).not.toContain("provider stop");
    expect(vmRow.state).toBe("ready");
    expect(vmRow.error).toMatch(/controller key/);
    expect(notices).toEqual(["cloud_home_save_failing"]);
    // and within the budget it is retried soon, like any transient failure
    finalSaveStartedAt = ago(60_000);
    const err = await work("stop").catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
  });
});

describe("periodic and owner-requested saves", () => {
  it("a failure anywhere is recorded on the volume, never on the VM", async () => {
    vmRow = hyperstackVm({ desired_state: "running" });
    mockSaveNow.mockRejectedValue(
      new Error("cloud /home isn't configured on this site"),
    );
    await work("cloud_home_save", { trigger: "timer" });
    expect(mockRecordSaveError).toHaveBeenCalledWith(
      VM_ID,
      expect.stringMatching(/isn't configured/),
    );
    expect(vmUpdates).toEqual([]);
    expect(vmRow.state).toBe("ready");
  });

  it("the owner's save is not deferred for a checkpoint", async () => {
    vmRow = hyperstackVm({ desired_state: "running" });
    mockSaveNow.mockResolvedValue({ home: "saved" });
    await work("cloud_home_save", { trigger: "user" });
    expect(mockSaveNow.mock.calls[0][3]).toEqual({ trigger: "user" });
    await work("cloud_home_save");
    expect(mockSaveNow.mock.calls[1][3]).toEqual({ trigger: "timer" });
  });
});

describe("a failed restore", () => {
  it("stops the VM (deleting its server), tells the owner, and reconcile doesn't retry it", async () => {
    vmRow = hyperstackVm({
      state: "provisioning",
      desired_state: "running",
      ready_at: null,
    });
    mockStartCloudHome.mockRejectedValue(
      new CloudHomeRestoreError("Restoring /home failed: sb-cloud exit 5", 1),
    );
    mockSave.mockResolvedValue({ outcome: "nothing", reason: "never-ready" });
    await work("reconcile").catch(() => undefined);
    expect(mockStartCloudHome).toHaveBeenCalledTimes(1);
    // the keys sshd accepts are rewritten before /home is restored
    expect(calls.indexOf("ssh keys")).toBeGreaterThan(-1);
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      state: "stopped",
      public_ip: null,
    });
    expect(vmRow.error).toMatch(/Restoring \/home failed.*start the VM again/i);
    expect(calls).toContain("provider stop");
    expect(notices).toEqual(["cloud_home_restore_failed"]);
    expect(events.map((e) => e.action)).toContain("cloud_home_restore_failed");
    // the next reconcile pass: the provider no longer has it; no restore
    providerStatus = "missing";
    await work("reconcile").catch(() => undefined);
    expect(mockStartCloudHome).toHaveBeenCalledTimes(1);
    expect(vmRow.state).toBe("stopped");
  });
});

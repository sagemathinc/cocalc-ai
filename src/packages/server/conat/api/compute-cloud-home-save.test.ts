/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Save /home now" (compute.saveCloudHome) and "Stop and discard unsaved
// changes" (compute.stopVmDiscardUnsaved) through the real entry points, and
// the cloud /home summary every public VM object carries. The database is a
// small fake that answers the queries these paths make.

let ownedVm: any;
let homeRow: any;
// compute_resource_work rows: the enqueue's NOT EXISTS rule is played here
let work: { resource_id: string; action: string; state: string }[] = [];
const inserts: any[][] = [];
const events: any[][] = [];
const discards: any[][] = [];
const stopWork: any[] = [];
const movedUp: string[] = [];
const mockRoute = jest.fn(async (..._a: any[]) => undefined);
const mockFreshAuth = jest.fn(async (..._a: any[]) => undefined);

function query(sql: string, params: any[] = []) {
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
  if (/INSERT INTO compute_resource_work[\s\S]*'stop'/.test(sql)) {
    // the discard's stop, in its transaction: unless one is queued
    const [, resource_id, idempotency_key, payload] = params;
    inserts.push(params);
    if (
      !work.some(
        (w) =>
          w.resource_id === resource_id &&
          w.action === "stop" &&
          w.state === "queued",
      )
    ) {
      work.push({ resource_id, action: "stop", state: "queued" });
      stopWork.push({ idempotency_key, payload });
    }
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE compute_resource_work SET not_before=NOW\(\)/.test(sql)) {
    movedUp.push(params[0]);
    return { rows: [], rowCount: 0 };
  }
  if (/SET save_request_seq=/.test(sql)) {
    if (homeRow?.state === "ready" && homeRow.restored_instance === params[1]) {
      homeRow.save_request_seq = Number(homeRow.save_request_seq ?? 0) + 1;
      return { rows: [{ save_request_seq: homeRow.save_request_seq }] };
    }
    return { rows: [] };
  }
  if (/INSERT INTO compute_resource_work/.test(sql)) {
    inserts.push(params);
    expect(sql).toMatch(/NOT EXISTS/);
    const [, resource_id, action] = params;
    const dedupeStates: string[] = params[7];
    if (
      work.some(
        (w) =>
          w.resource_id === resource_id &&
          w.action === action &&
          dedupeStates.includes(w.state),
      )
    ) {
      return { rows: [], rowCount: 0 };
    }
    work.push({ resource_id, action, state: "queued" });
    return { rows: [], rowCount: 1 };
  }
  if (/FROM compute_resource_work/.test(sql)) {
    const ids: string[] = params[0];
    return {
      rows: work
        .filter(
          (w) =>
            ids.includes(w.resource_id) &&
            w.action === "cloud_home_save" &&
            (w.state === "queued" || w.state === "in_progress"),
        )
        .map(({ resource_id }) => ({ resource_id })),
    };
  }
  if (/INSERT INTO compute_resource_events/.test(sql)) {
    events.push(params);
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE compute_cloud_volumes\s+SET discard_requested_at/.test(sql)) {
    discards.push(params);
    const ok = !!homeRow?.stop_blocked && homeRow.stop_instance === params[1];
    return { rows: [], rowCount: ok ? 1 : 0 };
  }
  if (/FROM compute_cloud_volumes/.test(sql)) {
    // the whole row, secrets included: only the summary's fields may leave
    return { rows: homeRow ? [homeRow] : [] };
  }
  return { rows: [] };
}

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    query: async (sql: string, p?: any[]) => query(sql, p),
    connect: async () => ({
      query: async (sql: string, p?: any[]) => query(sql, p),
      release: () => undefined,
    }),
  }),
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: (...a: any[]) => mockRoute(...a),
  requireComputeOwnerFreshAuth: (...a: any[]) => mockFreshAuth(...a),
}));
jest.mock("@cocalc/server/compute/db", () => ({
  ...jest.requireActual("@cocalc/server/compute/db"),
  resolveOwnedComputeVm: async ({ owner_account_id }: any) =>
    ownedVm && ownedVm.owner_account_id === owner_account_id
      ? ownedVm
      : undefined,
}));

import { saveCloudHome, stopVmDiscardUnsaved } from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const VM_ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "password-ciphertext-v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SNAPSHOT = "ab".repeat(32);

function runningVm(overrides: any = {}) {
  return {
    id: VM_ID,
    name: "gpu-box",
    owner_account_id: ACCOUNT,
    project_id: null,
    provider: "hyperstack",
    region: "CANADA-1",
    machine_type: "n3-RTX-A6000x1",
    operating_system: "linux",
    funding_mode: "account-prepaid",
    state: "ready",
    desired_state: "running",
    instance_generation: 3,
    public_ip: "203.0.113.5",
    metadata: { temporary_home: true, cloud_home: true },
    ...overrides,
  };
}

function home(overrides: any = {}) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    vm_id: VM_ID,
    owner_account_id: ACCOUNT,
    owning_bay_id: "bay-0",
    role: "home",
    bucket: "secret-bucket-name",
    password_encrypted: SECRET,
    state: "ready",
    head_snapshot: SNAPSHOT,
    head_generation: 7,
    restored_instance: `${VM_ID}:g3`,
    last_restore_at: new Date("2026-12-17T10:00:00Z"),
    last_push_at: new Date("2026-12-16T10:15:00Z"),
    last_push_bytes: "120000000",
    last_push_ms: "14000",
    last_push_error_at: null,
    error: null,
    ...overrides,
  };
}

const request = (overrides: any = {}) => ({
  account_id: ACCOUNT,
  id_or_name: VM_ID,
  idempotency_key: "save-1",
  ...overrides,
});

beforeEach(() => {
  ownedVm = runningVm();
  homeRow = home();
  work = [];
  inserts.length = 0;
  events.length = 0;
  discards.length = 0;
  stopWork.length = 0;
  movedUp.length = 0;
  mockFreshAuth.mockReset();
});

describe("compute.saveCloudHome", () => {
  it("queues the cloud /home save once, even when asked twice", async () => {
    const first = await saveCloudHome(request());
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toEqual(
      expect.arrayContaining([VM_ID, "cloud_home_save"]),
    );
    expect(work).toEqual([
      { resource_id: VM_ID, action: "cloud_home_save", state: "queued" },
    ]);
    expect(first.cloud_home_status?.saving).toBe(true);
    // a second click (another key) while the first is queued adds nothing
    const second = await saveCloudHome(request({ idempotency_key: "save-2" }));
    expect(work).toHaveLength(1);
    expect(second.cloud_home_status?.saving).toBe(true);
    // a save asked for while one runs is queued to run after it (the
    // running one may have read /home before the request) ...
    work[0].state = "in_progress";
    await saveCloudHome(request({ idempotency_key: "save-3" }));
    expect(work).toHaveLength(2);
    expect(work[1].state).toBe("queued");
    // ... once
    await saveCloudHome(request({ idempotency_key: "save-4" }));
    expect(work).toHaveLength(2);
    // the owner's save is never deferred for a checkpoint
    expect(inserts[0][4]).toEqual({ trigger: "user" });
  });

  it("is refused within a minute of the last save attempt, successful or not", async () => {
    homeRow = home({ last_push_at: new Date(Date.now() - 20_000) });
    await expect(saveCloudHome(request())).rejects.toThrow(
      /less than a minute ago; try again in \d+ s/,
    );
    // a failed save counts too: a VM whose saves keep failing isn't saved
    // (and a credential minted) on every click
    homeRow = home({
      last_push_at: new Date(Date.now() - 3600_000),
      last_push_error_at: new Date(Date.now() - 10_000),
    });
    await expect(saveCloudHome(request())).rejects.toThrow(
      /less than a minute ago; try again in \d+ s/,
    );
    expect(inserts).toHaveLength(0);
    homeRow = home({ last_push_at: new Date(Date.now() - 61_000) });
    await saveCloudHome(request());
    expect(inserts).toHaveLength(1);
  });

  it("returns the request's number, to wait for its own save's outcome", async () => {
    homeRow = home({ save_request_seq: 4, save_done_seq: 4 });
    const first = await saveCloudHome(request());
    expect(first.cloud_home_save_seq).toBe(5);
    expect(first.cloud_home_status).toMatchObject({
      save_request_seq: 5,
      save_done_seq: 4,
    });
    // a second request while the first is queued: its own (higher) number,
    // the same queued save
    const second = await saveCloudHome(request({ idempotency_key: "save-2" }));
    expect(second.cloud_home_save_seq).toBe(6);
    expect(work).toHaveLength(1);
  });

  it("is routed to the VM's owning bay like stop and start", async () => {
    mockRoute.mockClear();
    await saveCloudHome(request());
    expect(mockRoute).toHaveBeenCalledWith("saveCloudHome", request());
  });

  it("returns the safe cloud /home summary and nothing secret", async () => {
    homeRow = home({ error: null });
    const vm = await saveCloudHome(request());
    expect(vm.cloud_home_status).toEqual({
      last_save_at: new Date("2026-12-16T10:15:00Z"),
      last_save_ms: 14000,
      last_save_bytes: 120000000,
      last_restore_at: new Date("2026-12-17T10:00:00Z"),
      saving: true,
      error: null,
      stop_waiting_for_owner: null,
      restore_failed: false,
      restore_failures: 0,
      save_request_seq: 1,
      save_done_seq: 0,
      save_done_ok: null,
      save_overdue: false,
      save_outcomes: [],
      save_held: null,
    });
    const text = JSON.stringify(vm);
    for (const secret of [
      SECRET,
      "secret-bucket-name",
      SNAPSHOT,
      "password",
      "head_generation",
      "restored_instance",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("while saving is held: only the hold's case, last save, alerted and the volume id leave; never episode or revision internals", async () => {
    const EPISODE = "55555555-5555-4555-8555-555555555555";
    homeRow = home({
      error: "the volume's HEAD needs repair",
      repair_required_at: new Date("2026-12-18T09:00:00Z"),
      repair_revision: "3",
      repair_episode_id: EPISODE,
      stop_blocked_episode_id: EPISODE,
      restore_failed_episode_id: EPISODE,
      // (the status query's own columns)
      repair_restored: true,
      repair_start_failed: false,
      repair_alerted: false,
      save_outcomes: [
        { from: 1, to: 1, ok: true },
        { from: 2, to: 2, ok: false, extra: "x" },
        { from: "bad" },
      ],
    });
    const vm = await saveCloudHome(request());
    expect(vm.cloud_home_status).toMatchObject({
      save_held: {
        case: "running",
        last_save_at: new Date("2026-12-16T10:15:00Z"),
        alerted: false,
        volume_id: "44444444-4444-4444-8444-444444444444",
      },
      save_outcomes: [
        { from: 1, to: 1, ok: true },
        { from: 2, to: 2, ok: false },
      ],
    });
    expect(Object.keys(vm.cloud_home_status!.save_held!).sort()).toEqual([
      "alerted",
      "case",
      "last_save_at",
      "volume_id",
    ]);
    const text = JSON.stringify(vm);
    for (const internal of [EPISODE, "repair_revision", "episode", "extra"]) {
      expect(text).not.toContain(internal);
    }
  });

  it("refuses a stopped VM", async () => {
    ownedVm = runningVm({ state: "stopped", desired_state: "stopped" });
    await expect(saveCloudHome(request())).rejects.toThrow(/is not running/);
    ownedVm = runningVm({ desired_state: "stopped" });
    await expect(saveCloudHome(request())).rejects.toThrow(/is not running/);
    expect(inserts).toHaveLength(0);
  });

  it("refuses a VM without cloud /home", async () => {
    ownedVm = runningVm({ metadata: {} });
    await expect(saveCloudHome(request())).rejects.toThrow(
      /does not keep \/home in cloud storage/,
    );
    expect(inserts).toHaveLength(0);
  });

  it("refuses until the current server restored /home", async () => {
    for (const row of [
      undefined,
      home({ restored_instance: null }),
      // restored by the previous server
      home({ restored_instance: `${VM_ID}:g2` }),
      home({ state: "new" }),
    ]) {
      homeRow = row;
      await expect(saveCloudHome(request())).rejects.toThrow(
        /hasn't been restored/,
      );
    }
    expect(inserts).toHaveLength(0);
  });

  it("refuses someone else's VM", async () => {
    await expect(saveCloudHome(request({ account_id: OTHER }))).rejects.toThrow(
      /not found/,
    );
    await expect(
      saveCloudHome(request({ account_id: undefined })),
    ).rejects.toThrow(/signed in/);
    expect(inserts).toHaveLength(0);
  });

  it("requires an idempotency key", async () => {
    await expect(
      saveCloudHome(request({ idempotency_key: "" })),
    ).rejects.toThrow(/idempotency_key/);
  });
});

describe("compute.stopVmDiscardUnsaved", () => {
  const waiting = () =>
    home({ stop_blocked: "budget", stop_instance: `${VM_ID}:g3` });

  it("records the owner's choice, audits it and queues the stop", async () => {
    ownedVm = runningVm({ desired_state: "stopped", error: "saving failed" });
    homeRow = waiting();
    await stopVmDiscardUnsaved(request({ idempotency_key: "discard-1" }));
    expect(mockFreshAuth).toHaveBeenCalledWith(
      expect.objectContaining({ account_id: ACCOUNT }),
    );
    expect(discards).toEqual([[VM_ID, `${VM_ID}:g3`, ACCOUNT]]);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.arrayContaining([ACCOUNT, "cloud_home_discard_requested"]),
    );
    expect(work).toEqual([
      { resource_id: VM_ID, action: "stop", state: "queued" },
    ]);
    // bound to this stop of this server; a queued slow retry runs now
    expect(stopWork).toEqual([
      {
        idempotency_key: `cloud-home-discard:${VM_ID}:discard-1`,
        payload: { stop_generation: 0, instance_generation: 3 },
      },
    ]);
    expect(movedUp).toEqual([VM_ID]);
  });

  it("a slow retry already queued is moved up, not duplicated", async () => {
    ownedVm = runningVm({ desired_state: "stopped" });
    homeRow = waiting();
    work = [{ resource_id: VM_ID, action: "stop", state: "queued" }];
    await stopVmDiscardUnsaved(request({ idempotency_key: "discard-2" }));
    expect(movedUp).toEqual([VM_ID]);
    expect(work).toHaveLength(1);
    expect(stopWork).toEqual([]);
  });

  it("a VM being deleted with its /home kept can have its unsaved changes discarded too", async () => {
    ownedVm = runningVm({
      desired_state: "deleted",
      state: "ready",
      metadata: {
        temporary_home: true,
        cloud_home: true,
        cloud_home_on_delete: "keep",
      },
    });
    homeRow = waiting();
    await stopVmDiscardUnsaved(request({ idempotency_key: "discard-3" }));
    expect(discards).toHaveLength(1);
    expect(work).toEqual([
      { resource_id: VM_ID, action: "stop", state: "queued" },
    ]);
  });

  it("is routed to the VM's owning bay", async () => {
    mockRoute.mockClear();
    ownedVm = runningVm({ desired_state: "stopped" });
    homeRow = waiting();
    await stopVmDiscardUnsaved(request());
    expect(mockRoute).toHaveBeenCalledWith("stopVmDiscardUnsaved", request());
  });

  it("is refused without fresh auth, for agents, and with no stop waiting", async () => {
    ownedVm = runningVm({ desired_state: "stopped" });
    homeRow = waiting();
    mockFreshAuth.mockRejectedValueOnce(new Error("fresh auth required"));
    await expect(stopVmDiscardUnsaved(request())).rejects.toThrow(
      /fresh auth required/,
    );
    await expect(
      stopVmDiscardUnsaved(request({ agent_auth: { token_fingerprint: "x" } })),
    ).rejects.toThrow(/only the VM's owner/);
    // the save succeeded meanwhile (or another server runs now)
    homeRow = home();
    await expect(stopVmDiscardUnsaved(request())).rejects.toThrow(
      /no stop waiting/,
    );
    homeRow = home({ stop_blocked: "stale", stop_instance: `${VM_ID}:g2` });
    await expect(stopVmDiscardUnsaved(request())).rejects.toThrow(
      /no stop waiting/,
    );
    expect(events).toHaveLength(0);
    expect(work).toHaveLength(0);
  });

  it("refuses someone else's VM", async () => {
    homeRow = waiting();
    await expect(
      stopVmDiscardUnsaved(request({ account_id: OTHER })),
    ).rejects.toThrow(/not found/);
    expect(discards).toHaveLength(0);
  });
});

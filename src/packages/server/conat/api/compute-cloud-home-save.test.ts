/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Save /home now" (compute.saveCloudHome) through the real entry point, and
// the cloud /home summary every public VM object carries. The database is a
// small fake that answers the queries these paths make.

let ownedVm: any;
let homeRow: any;
// compute_resource_work rows: the enqueue's NOT EXISTS rule is played here
let work: { resource_id: string; action: string; state: string }[] = [];
const inserts: any[][] = [];
const mockRoute = jest.fn(async (..._a: any[]) => undefined);

function query(sql: string, params: any[] = []) {
  if (/INSERT INTO compute_resource_work/.test(sql)) {
    inserts.push(params);
    expect(sql).toMatch(/NOT EXISTS/);
    const [, resource_id, action] = params;
    if (
      work.some(
        (w) =>
          w.resource_id === resource_id &&
          w.action === action &&
          (w.state === "queued" || w.state === "in_progress"),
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
  if (/FROM compute_cloud_volumes/.test(sql)) {
    // the whole row, secrets included: only the summary's fields may leave
    return { rows: homeRow ? [homeRow] : [] };
  }
  return { rows: [] };
}

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async (sql: string, p?: any[]) => query(sql, p) }),
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: (...a: any[]) => mockRoute(...a),
}));
jest.mock("@cocalc/server/compute/db", () => ({
  ...jest.requireActual("@cocalc/server/compute/db"),
  resolveOwnedComputeVm: async ({ owner_account_id }: any) =>
    ownedVm && ownedVm.owner_account_id === owner_account_id
      ? ownedVm
      : undefined,
}));

import { saveCloudHome } from "./compute";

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
    last_push_at: new Date("2026-12-17T10:15:00Z"),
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
    // ... nor while it runs
    work[0].state = "in_progress";
    await saveCloudHome(request({ idempotency_key: "save-3" }));
    expect(work).toHaveLength(1);
    // once done, a new save may be queued
    work[0].state = "done";
    await saveCloudHome(request({ idempotency_key: "save-4" }));
    expect(work).toHaveLength(2);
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
      last_save_at: new Date("2026-12-17T10:15:00Z"),
      last_save_ms: 14000,
      last_save_bytes: 120000000,
      last_restore_at: new Date("2026-12-17T10:00:00Z"),
      saving: true,
      error: null,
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

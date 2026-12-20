/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Once the provider has positively reported a volume, the report is kept on
// its row (provider_seen) before any further step that could fail, so the
// volume is never settled as never created, whatever happens next (a read
// that times out, a failed delete, a failed ready write) and even after the
// disk is renamed outside the name rules or gone from the listing. If the
// report itself can't be kept, the work is retried, never failed.
//
// PGlite, the real lease wrapper and worker, the real generic provider
// layer, Hyperstack adapter, cloud class and client; only the HTTP API is
// fake.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";

const mockStore: Record<string, any[]> = {
  keypairs: [],
  environments: [],
  instances: [],
  volumes: [],
};
// (per request kind: throw this instead of answering)
const mockFail: {
  getVolume?: Error;
  deleteVolume?: Error;
  // (the volume list's page 2 fails)
  volumesPage2?: Error;
  // (a create's response is lost)
  createVolume?: Error;
} = {};
// (a create's response in place of the normal one)
let mockCreateResponse: ((volume: any) => any) | undefined;
// (a volume-list reply changed before it is returned)
let mockVolumeListReply: ((page: number, data: any) => any) | undefined;
let mockNextId = 1000;

const FIELD_OF: Record<string, string> = {
  keypairs: "keypairs",
  environments: "environments",
  "virtual-machines": "instances",
  volumes: "volumes",
};
const notFound = () =>
  Object.assign(new Error("not found"), {
    response: { status: 404, data: { status: false, message: "Not Found" } },
  });

const mockHttp = {
  get: jest.fn(async (url: string, opts?: any) => {
    const path = url.replace(/^\/?core\//, "");
    const byId = /^volumes\/(\d+)$/.exec(path);
    if (byId) {
      if (mockFail.getVolume) throw mockFail.getVolume;
      const found = mockStore.volumes.find((v) => v.id === Number(byId[1]));
      if (!found) throw notFound();
      return { data: { status: true, volume: found } };
    }
    const field = FIELD_OF[path];
    if (!field) throw new Error(`unexpected GET ${url}`);
    const { page, pageSize, search } = opts?.params ?? {};
    if (field === "volumes" && page === 2 && mockFail.volumesPage2)
      throw mockFail.volumesPage2;
    let all = mockStore[field];
    if (search)
      all = all.filter((x) =>
        `${x.name}`.toLowerCase().includes(`${search}`.toLowerCase()),
      );
    const size = pageSize ?? 10;
    const from = ((page ?? 1) - 1) * size;
    const data = {
      status: true,
      [field]: all.slice(from, from + size),
      count: all.length,
    };
    return {
      data:
        field === "volumes" && mockVolumeListReply
          ? mockVolumeListReply(page ?? 1, data)
          : data,
    };
  }),
  post: jest.fn(async (url: string, body: any) => {
    const path = url.replace(/^\/?core\//, "");
    if (path === "keypairs") {
      const key = {
        id: mockNextId++,
        name: body.name,
        environment: { name: body.environment_name },
        public_key: body.public_key,
      };
      mockStore.keypairs.push(key);
      return { data: { status: true, keypair: key } };
    }
    if (path === "environments") {
      mockStore.environments.push({ id: mockNextId++, name: body.name });
      return { data: { status: true } };
    }
    if (path === "volumes") {
      if (mockFail.createVolume) throw mockFail.createVolume;
      const volume = {
        id: mockNextId++,
        name: body.name,
        size: body.size,
        status: "available",
        environment: { name: body.environment_name },
        attachments: [],
      };
      mockStore.volumes.push(volume);
      return {
        data: {
          status: true,
          volume: mockCreateResponse ? mockCreateResponse(volume) : volume,
        },
      };
    }
    throw new Error(`unexpected POST ${url}`);
  }),
  put: jest.fn(async (url: string) => {
    throw new Error(`unexpected PUT ${url}`);
  }),
  delete: jest.fn(async (url: string) => {
    if (mockFail.deleteVolume) throw mockFail.deleteVolume;
    throw new Error(`unexpected DELETE ${url}`);
  }),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockHttp },
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  ...jest.requireActual("@cocalc/database/settings/server-settings"),
  getServerSettings: async () => ({
    compute_vm_hyperstack_enabled: true,
    compute_vm_hyperstack_namespace: "abcdef",
  }),
}));
jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({
    apiKey: "synthetic-key",
    enabled: true,
  }),
}));

import * as volumeDb from "./volume-db";
import * as providerModule from "./provider";
import * as computeDb from "./db";
import {
  processComputeWorkWithLease,
  reconcileComputeProviderInventory,
  settleNeverCreatedComputeVolume,
  SettleNeverCreatedRefused,
} from "./worker";
import { runWithComputeWorkLease } from "./work-lease";
import { ProviderSightingUnrecordedError } from "./retryable-error";
import { requireHyperstackNamespace } from "./providers/hyperstack-namespace";

const ENV = "cocalc-hs-abcdef-canada-1";
const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;

beforeAll(async () => {
  await before({ noConat: true });
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-prod";
  setHyperstackConfig({ apiKey: "synthetic-key" });
  // (this hub's namespace, bound as its first ordinary use does)
  await requireHyperstackNamespace();
}, 60_000);
afterAll(async () => {
  await after();
  if (savedIdentity == null) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
  else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = savedIdentity;
});
beforeEach(() => {
  mockStore.volumes = [];
  delete mockFail.getVolume;
  delete mockFail.deleteVolume;
  delete mockFail.volumesPage2;
  delete mockFail.createVolume;
  mockCreateResponse = undefined;
  mockVolumeListReply = undefined;
  jest.restoreAllMocks();
});

/** A Hyperstack volume row that never became ready. */
async function row(patch: { state?: string; desired_state?: string } = {}) {
  const owner = randomUUID();
  const id = randomUUID();
  const name = `cocalc-vol-${id.slice(0, 8)}`;
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    owner,
  ]);
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
     VALUES ($1,'home',$2,$3,'hyperstack','CANADA-1','home','site-funded',$4,10,10,10,$5,$6,'detached',0,NOW(),$7)`,
    [
      id,
      owner,
      getConfiguredBayId(),
      name,
      patch.state ?? "provisioning",
      patch.desired_state ?? "ready",
      JSON.stringify({
        billing: {
          funding_mode: "site-funded",
          rate: {
            hourly_cost_usd: "0.01",
            pricing_snapshot: { version: 1, components: [] },
          },
        },
      }),
    ],
  );
  return { id, name };
}

/** Our disk at the provider. */
function disk(name: string, extra: Record<string, any> = {}) {
  const volume = {
    id: mockNextId++,
    name,
    size: 10,
    status: "available",
    environment: { name: ENV },
    attachments: [],
    ...extra,
  };
  mockStore.volumes.push(volume);
  return volume;
}

/** One work item, as the worker runs it: claimed, under its lease. */
async function work(id: string, action: string) {
  const workId = randomUUID();
  await getPool().query(
    `INSERT INTO compute_resource_work
      (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
     VALUES ($1,'volume',$2,$3,$4,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
    [workId, id, action, `${action}:${id}:${workId}`],
  );
  const lease = { id: workId, worker_id: "worker-1", attempt: 1 };
  await runWithComputeWorkLease(lease, () =>
    processComputeWorkWithLease(
      {
        ...lease,
        resource_kind: "volume",
        resource_id: id,
        action,
        idempotency_key: `${action}:${id}:${workId}`,
        payload: {},
      } as any,
      "worker-1",
    ),
  );
}

/** Runs the volume's queued work as the worker would: claimed, with its own
 * payload, under its lease. Returns the payloads it ran. */
async function runQueued(id: string) {
  const { rows } = await getPool().query(
    `UPDATE compute_resource_work
        SET state='in_progress', attempt=1, locked_by='worker-1', locked_at=NOW()
      WHERE resource_id=$1 AND state='queued'
      RETURNING id, action, idempotency_key, payload`,
    [id],
  );
  for (const w of rows) {
    const lease = { id: w.id, worker_id: "worker-1", attempt: 1 };
    await runWithComputeWorkLease(lease, () =>
      processComputeWorkWithLease(
        {
          ...lease,
          resource_kind: "volume",
          resource_id: id,
          action: w.action,
          idempotency_key: w.idempotency_key,
          payload: w.payload ?? {},
        } as any,
        "worker-1",
      ),
    ).catch(() => {});
  }
  return rows.map((w) => w.payload);
}

const queuedPayloads = async (id: string) =>
  (
    await getPool().query(
      "SELECT payload FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
      [id],
    )
  ).rows.map((r) => r.payload);

/** The disk renamed outside the name rules: no later read can find it. */
const renameAway = () => {
  mockStore.volumes = mockStore.volumes.map((v) => ({
    ...v,
    name: `zz-${v.id}`,
  }));
};

const seen = async (id: string) =>
  ((await volumeDb.getComputeVolumeById(id))!.metadata as any).provider_seen;

/** The disk renamed outside the name rules (or gone): the strict read finds
 * nothing. Then a settlement must be refused by the kept report alone:
 * refused, and settled once that record is removed. */
async function expectSettlementBlockedByTheReport(id: string) {
  renameAway();
  await getPool().query(
    `UPDATE compute_volumes SET state='failed', desired_state='ready', error='failed',
       metadata=metadata - 'provider_create_attempt' - 'provider_pending' WHERE id=$1`,
    [id],
  );
  await getPool().query(
    "DELETE FROM compute_resource_work WHERE resource_id=$1 AND state IN ('queued','in_progress')",
    [id],
  );
  const name = (await volumeDb.getComputeVolumeById(id))!.provider_disk_id;
  const settle = async () =>
    await settleNeverCreatedComputeVolume({
      volume_id: id,
      actor_account_id: randomUUID(),
      evidence: {
        provider: "hyperstack",
        region: "CANADA-1",
        searched: `${name}`,
        checked_at: new Date().toISOString(),
      },
    });
  const refused = await settle().catch((err) => err);
  expect(refused).toBeInstanceOf(SettleNeverCreatedRefused);
  // (refused by the conditional write, for the recorded report)
  expect(`${refused.message}`).toMatch("no recorded report of it");
  expect((await volumeDb.getComputeVolumeById(id))!.deleted_at).toBeFalsy();
  // (control: without any evidence of it, recorded or carried by work, the
  //  same row settles)
  await getPool().query(
    "UPDATE compute_volumes SET metadata=metadata - 'provider_seen' WHERE id=$1",
    [id],
  );
  await getPool().query(
    "UPDATE compute_resource_work SET payload=payload - 'provider_seen_unrecorded' WHERE resource_id=$1",
    [id],
  );
  await expect(settle()).resolves.toMatchObject({
    volume: { deleted_at: expect.anything() },
  });
}

/** The ready write (state 'ready') rejected once, as a database fault. */
function rejectReadyWriteOnce() {
  const real = volumeDb.updateComputeVolume;
  let rejected = false;
  jest
    .spyOn(volumeDb, "updateComputeVolume")
    .mockImplementation(async (...args: any[]) => {
      if (!rejected && args[1]?.state === "ready") {
        rejected = true;
        throw new Error("the ready write was rejected");
      }
      return await (real as any)(...args);
    });
}

describe("every positive sighting is kept before any further step", () => {
  it("our disk listed, then its read by id times out", async () => {
    const { id, name } = await row();
    const listed = disk(name);
    mockFail.getVolume = Object.assign(
      new Error("timeout of 30000ms exceeded"),
      { code: "ECONNABORTED" },
    );
    await work(id, "provision_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({
      state: "available",
      id: `${listed.id}`,
    });
    await expectSettlementBlockedByTheReport(id);
  });

  it("our free disk found, then its delete fails", async () => {
    const { id, name } = await row({
      state: "failed",
      desired_state: "deleted",
    });
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{delete_requested_by}','\"human\"') WHERE id=$1",
      [id],
    );
    const listed = disk(name);
    mockFail.deleteVolume = new Error("the delete request failed");
    await work(id, "delete_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({ id: `${listed.id}` });
    await expectSettlementBlockedByTheReport(id);
  });

  it("our free disk adopted, then the ready write is rejected", async () => {
    const { id, name } = await row();
    disk(name);
    rejectReadyWriteOnce();
    await work(id, "provision_volume").catch(() => {});
    expect((await volumeDb.getComputeVolumeById(id))!.ready_at).toBeFalsy();
    expect(await seen(id)).toMatchObject({ state: "available" });
    jest.restoreAllMocks();
    await expectSettlementBlockedByTheReport(id);
  });

  it("a successful create (its response), then the ready write is rejected", async () => {
    const { id } = await row();
    rejectReadyWriteOnce();
    await work(id, "provision_volume").catch(() => {});
    expect(mockStore.volumes).toHaveLength(1);
    expect(await seen(id)).toMatchObject({
      id: `${mockStore.volumes[0].id}`,
    });
    jest.restoreAllMocks();
    await expectSettlementBlockedByTheReport(id);
  });

  it("a reconcile's inspection finds the disk, then the ready write is rejected", async () => {
    const { id, name } = await row({ state: "failed" });
    disk(name);
    rejectReadyWriteOnce();
    await work(id, "reconcile_volume").catch(() => {});
    expect(await seen(id)).toBeTruthy();
    jest.restoreAllMocks();
    await expectSettlementBlockedByTheReport(id);
  });

  it("our disk in state error, and the report can't be kept: retried with the sighting carried, recorded first even after the disk is renamed away", async () => {
    const { id, name } = await row();
    disk(name, { status: "error" });
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockRejectedValue(new Error("the report write was rejected"));
    await work(id, "provision_volume").catch(() => {});
    expect((await volumeDb.getComputeVolumeById(id))!.state).not.toBe("failed");
    const [payload] = await queuedPayloads(id);
    expect(payload.provider_seen_unrecorded).toMatchObject({ state: "error" });
    jest.restoreAllMocks();
    // (the disk can't be found again: only the carried sighting remains)
    renameAway();
    // (and the retry's own create response is lost)
    mockFail.createVolume = new Error("socket hang up");
    await runQueued(id);
    expect(await seen(id)).toMatchObject({ state: "error" });
    await expectSettlementBlockedByTheReport(id);
  });

  it("a report that the worker's error path can't keep: retried with it carried, never failed", async () => {
    const { id, name } = await row();
    disk(name, { status: "error" });
    // (the sighting at the list hit is kept; the error path's write fails)
    const real = volumeDb.recordComputeVolumeProviderSeen;
    let calls = 0;
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockImplementation(async (...args: any[]) => {
        calls += 1;
        if (calls > 1) throw new Error("the report write was rejected");
        return await (real as any)(...args);
      });
    await work(id, "provision_volume").catch(() => {});
    expect((await volumeDb.getComputeVolumeById(id))!.state).not.toBe("failed");
    const [payload] = await queuedPayloads(id);
    expect(payload.provider_seen_unrecorded).toMatchObject({ state: "error" });
  });

  it("the inventory's sighting can't be kept: carried by queued work, recorded first even after the disk is renamed away", async () => {
    const { id, name } = await row({ state: "failed" });
    jest
      .spyOn(providerModule, "listProviderComputeInventory")
      .mockResolvedValue({
        instances: [],
        disks: [{ provider: "hyperstack", name, region: "CANADA-1" }],
        addresses: [],
        disks_observed: true,
      } as any);
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockRejectedValueOnce(new Error("the report write was rejected"));
    await reconcileComputeProviderInventory();
    expect(await seen(id)).toBeUndefined();
    const [payload] = await queuedPayloads(id);
    expect(payload.provider_seen_unrecorded).toMatchObject({ name });
    jest.restoreAllMocks();
    renameAway();
    // (and the retry's own create response is lost)
    mockFail.createVolume = new Error("socket hang up");
    await runQueued(id);
    expect(await seen(id)).toMatchObject({ name });
    await expectSettlementBlockedByTheReport(id);
  });

  it("our disk on page 1 of the list, then page 2 times out", async () => {
    const { id, name } = await row();
    const ours = disk(name);
    // (100 more of names containing ours: the list runs to a second page)
    for (let i = 0; i < 100; i++) disk(`${name}-other-${i}`);
    mockFail.volumesPage2 = Object.assign(
      new Error("timeout of 30000ms exceeded"),
      { code: "ECONNABORTED" },
    );
    await work(id, "provision_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({ id: `${ours.id}` });
    delete mockFail.volumesPage2;
    await expectSettlementBlockedByTheReport(id);
  });

  it("a create's response whose further reading throws: its raw id and name were already kept", async () => {
    const { id } = await row();
    // (a size that can't be read as a number: the conversion throws)
    mockCreateResponse = (volume) => ({
      ...volume,
      size: { toString: null, valueOf: null },
    });
    await work(id, "provision_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({
      id: `${mockStore.volumes[0].id}`,
      name: mockStore.volumes[0].name,
    });
    await expectSettlementBlockedByTheReport(id);
  });

  it("a create's response with malformed attachments ({}): read as having none, and the volume is ready", async () => {
    const { id } = await row();
    mockCreateResponse = (volume) => ({ ...volume, attachments: {} });
    await work(id, "provision_volume");
    expect((await volumeDb.getComputeVolumeById(id))!.ready_at).toBeTruthy();
  });

  const carriers = async (id: string) =>
    (
      await getPool().query(
        "SELECT state, payload FROM compute_resource_work WHERE resource_id=$1 AND action='record_provider_sighting'",
        [id],
      )
    ).rows;

  it.each([
    ["misses (the lease was lost)", () => Promise.resolve(false)],
    ["throws", () => Promise.reject(new Error("the requeue was rejected"))],
  ])(
    "the record fails and the requeue %s: the volume's own carrier keeps the sighting",
    async (_what, requeue) => {
      const { id, name } = await row();
      disk(name, { status: "error" });
      jest
        .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
        .mockRejectedValue(new Error("the report write was rejected"));
      jest
        .spyOn(computeDb, "requeueComputeWorkWithPayload")
        .mockImplementation(requeue as any);
      await work(id, "provision_volume").catch(() => {});
      jest.restoreAllMocks();
      expect(await carriers(id)).toHaveLength(1);
      expect(
        (await carriers(id))[0].payload.provider_seen_unrecorded,
      ).toMatchObject({ state: "error" });
      // (the claimed row taken over with its old, empty payload, the disk
      //  renamed away, a new create lost: still refused)
      renameAway();
      mockFail.createVolume = new Error("socket hang up");
      await runQueued(id);
      expect(await seen(id)).toMatchObject({ state: "error" });
      await expectSettlementBlockedByTheReport(id);
    },
  );

  it("the record doesn't apply (the lease changed before it): handed to the volume's own carrier", async () => {
    const { id, name } = await row();
    disk(name, { status: "available" });
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockResolvedValueOnce(false);
    await work(id, "provision_volume").catch(() => {});
    jest.restoreAllMocks();
    expect(await carriers(id)).toHaveLength(1);
  });

  it("repeated inventory passes whose record keeps failing: one carrier per volume", async () => {
    const { id, name } = await row({ state: "failed" });
    disk(name);
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockRejectedValue(new Error("the report write was rejected"));
    for (let pass = 0; pass < 3; pass++)
      await reconcileComputeProviderInventory().catch(() => {});
    jest.restoreAllMocks();
    expect(await carriers(id)).toHaveLength(1);
  });

  it("a carrier replayed for a course volume being deleted: recorded, and nothing else is done", async () => {
    const { id, name } = await row({
      state: "failed",
      desired_state: "deleted",
    });
    // (course funding: its work would otherwise start with the deletion)
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(jsonb_set(metadata,'{billing,course_funding}','{"funding_epoch":"e1"}'::jsonb),'{delete_requested_by}','"human"') WHERE id=$1`,
      [id],
    );
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       VALUES ($1,'volume',$2,'record_provider_sighting',$3,$4,'queued',0,NOW(),NOW())`,
      [
        randomUUID(),
        id,
        `sighting:${id}`,
        JSON.stringify({
          provider_seen_unrecorded: {
            state: "error",
            name,
            at: new Date().toISOString(),
          },
        }),
      ],
    );
    mockHttp.get.mockClear();
    await runQueued(id);
    expect(await seen(id)).toMatchObject({ state: "error" });
    expect(mockHttp.get).not.toHaveBeenCalled();
    // (the carrier is done; the volume's lifecycle wasn't touched)
    expect(await carriers(id)).toMatchObject([{ state: "done" }]);
    const after = (await volumeDb.getComputeVolumeById(id))!;
    expect(after.deleted_at).toBeFalsy();
    expect(after.error).toBeNull();
  });

  it("the record fails while the same action is already queued: the work requeues itself carrying the sighting", async () => {
    const { id, name } = await row();
    disk(name, { status: "error" });
    await computeDb.enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "provision_volume",
      idempotency_key: `competitor:${id}`,
    });
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockRejectedValue(new Error("the report write was rejected"));
    await work(id, "provision_volume").catch(() => {});
    jest.restoreAllMocks();
    const payloads = await queuedPayloads(id);
    expect(
      payloads.filter((p) => p.provider_seen_unrecorded?.state === "error"),
    ).toHaveLength(1);
    renameAway();
    mockFail.createVolume = new Error("socket hang up");
    await runQueued(id);
    expect(await seen(id)).toMatchObject({ state: "error" });
    await expectSettlementBlockedByTheReport(id);
  });

  it("the inventory's record fails while a reconcile is already queued: its own carrier is still written", async () => {
    const { id, name } = await row({ state: "failed" });
    await computeDb.enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "reconcile_volume",
      idempotency_key: `competitor:${id}`,
    });
    jest
      .spyOn(providerModule, "listProviderComputeInventory")
      .mockResolvedValue({
        instances: [],
        disks: [{ provider: "hyperstack", name, region: "CANADA-1" }],
        addresses: [],
        disks_observed: true,
      } as any);
    jest
      .spyOn(volumeDb, "recordComputeVolumeProviderSeen")
      .mockRejectedValueOnce(new Error("the report write was rejected"));
    await reconcileComputeProviderInventory();
    jest.restoreAllMocks();
    const payloads = await queuedPayloads(id);
    expect(
      payloads.filter((p) => p.provider_seen_unrecorded?.name === name),
    ).toHaveLength(1);
  });

  it("a finished or failed work row still carrying an unrecorded sighting keeps settlement refused", async () => {
    const { id, name } = await row({ state: "failed" });
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       VALUES ($1,'volume',$2,'reconcile_volume',$3,$4,'failed',1,NOW(),NOW())`,
      [
        randomUUID(),
        id,
        `old:${id}`,
        JSON.stringify({
          provider_seen_unrecorded: {
            state: "error",
            name,
            at: new Date().toISOString(),
          },
        }),
      ],
    );
    const refused = await settleNeverCreatedComputeVolume({
      volume_id: id,
      actor_account_id: randomUUID(),
      evidence: {
        provider: "hyperstack",
        region: "CANADA-1",
        searched: name,
        checked_at: new Date().toISOString(),
      },
    }).catch((err) => err);
    expect(refused).toBeInstanceOf(SettleNeverCreatedRefused);
    expect((await volumeDb.getComputeVolumeById(id))!.deleted_at).toBeFalsy();
  });

  it("our disk on page 1 of a list reply without its count", async () => {
    const { id, name } = await row();
    const ours = disk(name);
    mockVolumeListReply = (page, data) =>
      page === 1 ? { ...data, count: undefined } : data;
    await work(id, "provision_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({ id: `${ours.id}` });
    mockVolumeListReply = undefined;
    await expectSettlementBlockedByTheReport(id);
  });

  it("our disk first on page 2, where the list's count changes (101, then 102)", async () => {
    const { id, name } = await row();
    for (let i = 0; i < 100; i++) disk(`${name}-other-${i}`);
    const ours = disk(name);
    mockVolumeListReply = (page, data) =>
      page === 2 ? { ...data, count: 102 } : data;
    await work(id, "provision_volume").catch(() => {});
    expect(await seen(id)).toMatchObject({ id: `${ours.id}` });
    mockVolumeListReply = undefined;
    await expectSettlementBlockedByTheReport(id);
  });

  it("a sighting other work (a VM's) couldn't record: carried by work of the volume's own", async () => {
    const { id, name } = await row({ state: "failed" });
    const vmId = randomUUID();
    // (the VM's work fails with an unrecorded sighting of this volume)
    jest
      .spyOn(computeDb, "getComputeVmById")
      .mockRejectedValueOnce(
        new ProviderSightingUnrecordedError(
          "the provider reported the volume, but that couldn't be recorded yet",
          { state: "available", name, at: new Date().toISOString() },
          id,
        ),
      );
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'vm',$2,'delete',$3,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, vmId, `delete:${vmId}`],
    );
    const lease = { id: workId, worker_id: "worker-1", attempt: 1 };
    await runWithComputeWorkLease(lease, () =>
      processComputeWorkWithLease(
        {
          ...lease,
          resource_kind: "vm",
          resource_id: vmId,
          action: "delete",
          idempotency_key: `delete:${vmId}`,
          payload: {},
        } as any,
        "worker-1",
      ),
    ).catch(() => {});
    jest.restoreAllMocks();
    const payloads = await queuedPayloads(id);
    expect(
      payloads.filter((p) => p.provider_seen_unrecorded?.name === name),
    ).toHaveLength(1);
    renameAway();
    await runQueued(id);
    expect(await seen(id)).toMatchObject({ name });
    await expectSettlementBlockedByTheReport(id);
  });

  it("the inventory listing has our disk on page 1, then page 2 times out", async () => {
    const { id, name } = await row({ state: "failed" });
    const ours = disk(name);
    for (let i = 0; i < 100; i++) disk(`cocalc-vol-unrelated-${i}`);
    mockFail.volumesPage2 = Object.assign(
      new Error("timeout of 30000ms exceeded"),
      { code: "ECONNABORTED" },
    );
    await reconcileComputeProviderInventory().catch(() => {});
    expect(await seen(id)).toMatchObject({ id: `${ours.id}`, name });
    delete mockFail.volumesPage2;
    await expectSettlementBlockedByTheReport(id);
  });

  it("the provider's inventory lists the disk of a volume never ready", async () => {
    const { id, name } = await row({ state: "failed" });
    jest
      .spyOn(providerModule, "listProviderComputeInventory")
      .mockResolvedValue({
        instances: [],
        disks: [{ provider: "hyperstack", name, region: "CANADA-1" }],
        addresses: [],
        disks_observed: true,
      } as any);
    await reconcileComputeProviderInventory();
    expect(await seen(id)).toMatchObject({ name });
    jest.restoreAllMocks();
    await expectSettlementBlockedByTheReport(id);
  });

  it("(control) nothing of the name at the provider: no report, and it settles", async () => {
    const { id, name } = await row({ state: "failed" });
    expect(await seen(id)).toBeUndefined();
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: id,
        actor_account_id: randomUUID(),
        evidence: {
          provider: "hyperstack",
          region: "CANADA-1",
          searched: name,
          checked_at: new Date().toISOString(),
        },
      }),
    ).resolves.toMatchObject({ volume: { deleted_at: expect.anything() } });
  });
});

describe("the volume's one sighting carrier", () => {
  it("upserts: one row, the latest sighting kept, queued again once it has run", async () => {
    const { id } = await row({ state: "failed" });
    const carry = (state: string) =>
      computeDb.upsertProviderSightingWork(id, {
        provider_seen_unrecorded: {
          state,
          name: "x",
          at: new Date().toISOString(),
        },
      });
    expect(await carry("first")).toBe(true);
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1 AND action='record_provider_sighting'",
      [id],
    );
    expect(await carry("second")).toBe(true);
    const { rows } = await getPool().query(
      "SELECT state, payload FROM compute_resource_work WHERE resource_id=$1 AND action='record_provider_sighting'",
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("queued");
    expect(rows[0].payload.provider_seen_unrecorded.state).toBe("second");
  });
});

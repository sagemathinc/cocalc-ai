/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The background growth of host disks against real PostgreSQL: what it writes
// for hosts that can and can't grow. Only the cloud and the host are doubles.

import { randomUUID } from "node:crypto";
import { upsertProjectHost } from "@cocalc/database/postgres/project-hosts";
import { ensureLroSchema } from "@cocalc/server/lro/lro-db";
import { after, before, getPool } from "@cocalc/server/test";
import { maybeAutoGrowHostDiskForReservationFailure } from "./auto-grow";
import { runBackgroundAutoGrowPass } from "./auto-grow-maintenance";

const mockResizeDisk = jest.fn(async (_runtime, _size: number) => undefined);
const mockResizeScratch = jest.fn(async (_runtime, _size: number) => undefined);
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  ...jest.requireActual("@cocalc/server/cloud/provider-context"),
  getProviderContext: async () => ({
    entry: {
      provider: {
        resizeDisk: mockResizeDisk,
        resizeSharedScratchDisk: mockResizeScratch,
      },
    },
    creds: {},
  }),
}));

jest.mock("./client", () => ({
  getRoutedHostControlClient: async () => ({
    growBtrfs: async () => ({ ok: true }),
    growSharedScratch: async () => ({ ok: true }),
  }),
}));

// What happens between the first question and the registration of the work.
let mockBeforeRegistration: (() => Promise<void>) | undefined;
jest.mock("@cocalc/server/lro/lro-db", () => {
  const actual = jest.requireActual("@cocalc/server/lro/lro-db");
  return {
    ...actual,
    createLro: async (opts) => {
      await mockBeforeRegistration?.();
      return await actual.createLro(opts);
    },
  };
});

const GIB = 1024 ** 3;

beforeAll(async () => {
  await before({ noConat: true });
  await ensureLroSchema();
}, 60_000);

afterAll(after);

beforeEach(async () => {
  mockBeforeRegistration = undefined;
  mockResizeDisk.mockClear();
  mockResizeScratch.mockClear();
  await getPool().query("DELETE FROM project_hosts");
  await getPool().query("DELETE FROM long_running_operations");
  await getPool().query("DELETE FROM messages");
});

async function newHost({
  disk_gb,
  used = 0.97,
  auto_grow = {},
  machine = {},
  metrics = {},
}: {
  disk_gb: number;
  /** part of the disk that is in use */
  used?: number;
  auto_grow?: Record<string, any>;
  machine?: Record<string, any>;
  metrics?: Record<string, any>;
}): Promise<string> {
  const id = randomUUID();
  const used_gb = Math.round(disk_gb * used);
  await upsertProjectHost({
    id,
    name: "test host",
    region: "us-west1",
    status: "running",
    metadata: {
      runtime: { instance_id: "test-instance", zone: "us-west1-a" },
      machine: {
        cloud: "gcp",
        zone: "us-west1-a",
        disk_gb,
        storage_mode: "persistent",
        ...machine,
        metadata: {
          auto_grow: {
            enabled: true,
            max_disk_gb: 500,
            growth_step_gb: 50,
            min_grow_interval_minutes: 60,
            ...auto_grow,
          },
          ...machine.metadata,
        },
      },
      metrics: {
        current: {
          collected_at: new Date().toISOString(),
          disk_device_total_bytes: disk_gb * GIB,
          disk_device_used_bytes: used_gb * GIB,
          disk_available_conservative_bytes: (disk_gb - used_gb) * GIB,
          disk_available_for_admission_bytes: (disk_gb - used_gb) * GIB,
          ...metrics,
        },
      },
    },
  });
  return id;
}

async function operations(host_id: string) {
  const { rows } = await getPool().query(
    `SELECT kind, status FROM long_running_operations
      WHERE scope_type='host' AND scope_id=$1 ORDER BY created_at`,
    [host_id],
  );
  return rows;
}

async function machineOf(host_id: string) {
  const { rows } = await getPool().query(
    "SELECT metadata->'machine' AS machine FROM project_hosts WHERE id=$1",
    [host_id],
  );
  return rows[0].machine;
}

async function setAutoGrow(host_id: string, change: Record<string, any>) {
  await getPool().query(
    `UPDATE project_hosts
        SET metadata=jsonb_set(metadata, '{machine,metadata,auto_grow}',
              metadata#>'{machine,metadata,auto_grow}' || $2::jsonb)
      WHERE id=$1`,
    [host_id, JSON.stringify(change)],
  );
}

describe("the operation of a growth", () => {
  it("is written once for a host that grows", async () => {
    const host_id = await newHost({ disk_gb: 200 });
    await runBackgroundAutoGrowPass();
    // (the next pass is within the minimum interval)
    await runBackgroundAutoGrowPass();
    expect(mockResizeDisk).toHaveBeenCalledTimes(1);
    expect(mockResizeDisk.mock.calls[0][1]).toBe(250);
    expect((await machineOf(host_id)).disk_gb).toBe(250);
    expect(await operations(host_id)).toEqual([
      { kind: "host-auto-grow-disk", status: "succeeded" },
    ]);
  });

  it.each<[string, Parameters<typeof newHost>[0]]>([
    ["is at its largest size", { disk_gb: 500 }],
    [
      "has grown a moment ago",
      { disk_gb: 200, auto_grow: { last_grow_at: new Date().toISOString() } },
    ],
    [
      "has a disk that can't be resized",
      { disk_gb: 200, machine: { storage_mode: "ephemeral" } },
    ],
  ])("isn't written for a host that %s", async (_which, opts) => {
    const host_id = await newHost(opts);
    await runBackgroundAutoGrowPass();
    await runBackgroundAutoGrowPass();
    await expect(
      maybeAutoGrowHostDiskForReservationFailure({
        host_id,
        err: new Error("host storage reservation denied"),
      }),
    ).resolves.toMatchObject({ grown: false });
    expect(await operations(host_id)).toEqual([]);
    expect(mockResizeDisk).not.toHaveBeenCalled();
    expect((await machineOf(host_id)).disk_gb).toBe(opts.disk_gb);
  });

  it("isn't written for a scratch disk at its largest size", async () => {
    const host_id = await newHost({
      disk_gb: 200,
      used: 0.1,
      machine: {
        shared_disk_gb: 100,
        metadata: {
          shared_scratch_auto_grow: { enabled: true, max_disk_gb: 100 },
        },
      },
      metrics: {
        shared_scratch_total_bytes: 100 * GIB,
        shared_scratch_used_bytes: 98 * GIB,
        shared_scratch_available_bytes: 2 * GIB,
        shared_scratch_used_percent: 98,
      },
    });
    await runBackgroundAutoGrowPass();
    expect(await operations(host_id)).toEqual([]);
    expect(mockResizeScratch).not.toHaveBeenCalled();
  });
});

describe("a host that changes before the work is registered", () => {
  it("isn't grown if it has just been grown elsewhere", async () => {
    const host_id = await newHost({ disk_gb: 200 });
    mockBeforeRegistration = async () =>
      await setAutoGrow(host_id, { last_grow_at: new Date().toISOString() });
    await runBackgroundAutoGrowPass();
    expect(mockResizeDisk).not.toHaveBeenCalled();
    expect((await machineOf(host_id)).disk_gb).toBe(200);
  });

  it("isn't grown if that has been turned off", async () => {
    const host_id = await newHost({ disk_gb: 200 });
    mockBeforeRegistration = async () =>
      await setAutoGrow(host_id, { enabled: false });
    await runBackgroundAutoGrowPass();
    expect(mockResizeDisk).not.toHaveBeenCalled();
  });

  it("is grown only up to its new largest size", async () => {
    const host_id = await newHost({ disk_gb: 200 });
    mockBeforeRegistration = async () =>
      await setAutoGrow(host_id, { max_disk_gb: 220 });
    await runBackgroundAutoGrowPass();
    expect(mockResizeDisk.mock.calls.map(([, size]) => size)).toEqual([220]);
    expect((await machineOf(host_id)).disk_gb).toBe(220);
  });
});

describe("the notice to the admins", () => {
  const admin = randomUUID();
  const customer = randomUUID();

  beforeAll(async () => {
    await getPool().query(
      `INSERT INTO accounts (account_id, groups)
       VALUES ($1, ARRAY['admin']), ($2, NULL)`,
      [admin, customer],
    );
  });

  afterAll(async () => {
    await getPool().query("DELETE FROM accounts WHERE account_id=ANY($1)", [
      [admin, customer],
    ]);
  });

  async function notices(): Promise<
    { to_ids: string[]; subject: string; body: string }[]
  > {
    const { rows } = await getPool().query(
      "SELECT to_ids, subject, body FROM messages ORDER BY id",
    );
    return rows;
  }

  it("is sent once a day for a host at its largest size", async () => {
    const host_id = await newHost({ disk_gb: 500 });
    await runBackgroundAutoGrowPass();
    await runBackgroundAutoGrowPass();
    const [notice, ...more] = await notices();
    expect(more).toEqual([]);
    expect(notice.to_ids).toEqual([admin]);
    expect(notice.subject).toContain(host_id);
    expect(notice.body).toContain(host_id);
    // (the owner chooses the name, so it isn't put into the notice)
    expect(notice.subject + notice.body).not.toContain("test host");
    expect(notice.body).toMatch(/shortage: Disk (headroom|usage) is/);
    expect(notice.body).toContain("in use: 97%");
    expect(notice.body).toContain("already at the configured auto-grow max");
    expect(notice.body).toContain("500 GB");

    // another text on the same day isn't another notice
    await setAutoGrow(host_id, { max_disk_gb: 400 });
    await runBackgroundAutoGrowPass();
    expect(await notices()).toHaveLength(1);

    const later = async (hours: number) =>
      await getPool().query(
        "UPDATE messages SET sent = sent - $1::int * interval '1 hour'",
        [hours],
      );
    await later(23);
    await runBackgroundAutoGrowPass();
    expect(await notices()).toHaveLength(1);

    await later(2);
    await runBackgroundAutoGrowPass();
    await runBackgroundAutoGrowPass();
    expect(await notices()).toHaveLength(2);
  });

  it.each([
    ["isn't sent on a measurement from before the last growth", 2, 0],
    ["is sent on a measurement from after the last growth", 0, 1],
  ])("%s", async (_which, measuredMinutesAgo, expected) => {
    const minutesAgo = (n: number) =>
      new Date(Date.now() - n * 60_000).toISOString();
    await newHost({
      disk_gb: 500,
      auto_grow: { last_grow_at: minutesAgo(1) },
      metrics: { collected_at: minutesAgo(measuredMinutesAgo) },
    });
    await runBackgroundAutoGrowPass();
    expect(await notices()).toHaveLength(expected);
  });

  it("is one for each host", async () => {
    const hosts = [
      await newHost({ disk_gb: 500 }),
      await newHost({ disk_gb: 500 }),
    ];
    await runBackgroundAutoGrowPass();
    const subjects = (await notices()).map(({ subject }) => subject);
    expect(subjects).toHaveLength(2);
    for (const host_id of hosts) {
      expect(subjects.filter((s) => s.includes(host_id))).toHaveLength(1);
    }
  });

  it.each<[string, Parameters<typeof newHost>[0]]>([
    ["has room", { disk_gb: 500, used: 0.1 }],
    ["grows", { disk_gb: 200 }],
    [
      "has grown a moment ago",
      { disk_gb: 200, auto_grow: { last_grow_at: new Date().toISOString() } },
    ],
    ["doesn't grow by itself", { disk_gb: 500, auto_grow: { enabled: false } }],
  ])("isn't sent for a host that %s", async (_which, opts) => {
    await newHost(opts);
    await runBackgroundAutoGrowPass();
    expect(await notices()).toEqual([]);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius is asked region by region, and the VMs of a region that gives no answer
// aren't "missing".  Real passes of the regular check, each reading the rows again.

const NORTH = "eu-north1";
const WEST = "eu-west1";
const NORTH_HOST = "0b6c2a0e-7a57-4d0b-9a55-3a3f5e0c1a01";
const WEST_HOST = "0b6c2a0e-7a57-4d0b-9a55-3a3f5e0c1a02";

// what each region answers
let listed: Record<string, any[] | Error> = {};
let regions: string[] = [];
const NO_SCOPE = new Error("no project to list");
let credsFail: (region?: string) => boolean = () => false;
const adminAlertMock = jest.fn(async (_opts: any) => undefined);

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: (opts: any) => adminAlertMock(opts),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  __esModule: true,
  getServerSettings: jest.fn(async () => ({
    nebius_region_config_json: JSON.stringify(
      Object.fromEntries(
        regions.map((region) => [
          region,
          { credentials: "made up", project: "project", subnet: "subnet" },
        ]),
      ),
    ),
  })),
}));
jest.mock("./provider-context", () => ({
  __esModule: true,
  getProviderPrefix: jest.fn(async () => undefined),
  getProviderContext: jest.fn(async (_provider, { region }: any = {}) => {
    const answer = listed[region ?? "everywhere"];
    if (credsFail(region)) throw new Error(`no credentials for ${region}`);
    return {
      creds: { parentId: "project" },
      entry: {
        provider: {
          // (as the real ones: only "strict" says that it can't list)
          listInstances: async (_creds, opts) => {
            if (answer instanceof Error) {
              if (opts?.strict || answer !== NO_SCOPE) throw answer;
              return [];
            }
            return answer ?? [];
          },
        },
      },
    };
  }),
}));
// every data disk is still there
jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: jest.fn().mockImplementation(() => ({
    disks: { list: async () => ({ items: [{ metadata: { id: "disk" } }] }) },
    [Symbol.asyncDispose]: async () => {},
  })),
}));

import { after, before, getPool } from "@cocalc/server/test";
import { listCloudOrphanInstances, runReconcileOnce } from "./reconcile";

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);

afterAll(after);

beforeEach(async () => {
  listed = {};
  regions = [NORTH, WEST];
  credsFail = () => false;
  adminAlertMock.mockClear();
  await getPool().query("DELETE FROM project_hosts");
  await getPool().query("DELETE FROM cloud_vm_work");
});

const vm = (host_id: string, status = "RUNNING") => ({
  instance_id: `vm-${host_id}`,
  name: `cocalc-host-${host_id}`,
  status,
});

async function addHost(
  id: string,
  region: string | null,
  cloud = "nebius",
): Promise<void> {
  await getPool().query(
    `INSERT INTO project_hosts (id, name, status, region, metadata, created, updated)
     VALUES ($1, 'Host', 'running', $2, $3, NOW(), NOW())`,
    [
      id,
      region,
      {
        machine: { cloud },
        runtime: {
          instance_id: `vm-${id}`,
          provider_status: "RUNNING",
          metadata: { diskIds: { data: "disk" } },
        },
      },
    ],
  );
}

async function hostRow(id: string) {
  const { rows } = await getPool().query(
    "SELECT * FROM project_hosts WHERE id=$1",
    [id],
  );
  return rows[0];
}

async function look(provider: "nebius" | "gcp" = "nebius"): Promise<void> {
  await getPool().query("DELETE FROM cloud_reconcile_state");
  expect(await runReconcileOnce(provider)).toMatchObject({ ran: true });
}

const timesMissing = (row) =>
  row.metadata.runtime.metadata.reconcile?.missing_count ?? 0;

it("leaves the hosts of a region without an answer as they are, and looks at the others", async () => {
  await addHost(NORTH_HOST, NORTH);
  await addHost(WEST_HOST, WEST);
  const before = await hostRow(NORTH_HOST);
  listed = { [NORTH]: new Error("unavailable"), [WEST]: [] };
  await look();
  expect(timesMissing(await hostRow(WEST_HOST))).toBe(1);
  await look();
  expect((await hostRow(WEST_HOST)).status).toBe("off");
  expect(await hostRow(NORTH_HOST)).toEqual(before);
  // it passes by itself
  expect(adminAlertMock).not.toHaveBeenCalled();
});

it("doesn't take a silent look for the second time that a VM is missing", async () => {
  await addHost(NORTH_HOST, NORTH);
  await look();
  const missingOnce = await hostRow(NORTH_HOST);
  expect(timesMissing(missingOnce)).toBe(1);
  listed = { [NORTH]: new Error("unavailable") };
  await look();
  await look();
  expect(await hostRow(NORTH_HOST)).toEqual(missingOnce);
  listed = {};
  await look();
  expect((await hostRow(NORTH_HOST)).status).toBe("off");
});

it("writes nothing if no region answers", async () => {
  await addHost(NORTH_HOST, NORTH);
  await addHost(WEST_HOST, WEST);
  const before = [await hostRow(NORTH_HOST), await hostRow(WEST_HOST)];
  const unavailable = new Error("unavailable");
  listed = { [NORTH]: unavailable, [WEST]: unavailable };
  await look();
  await look();
  expect([await hostRow(NORTH_HOST), await hostRow(WEST_HOST)]).toEqual(before);
});

it("doesn't take an empty list for an answer if the provider can't list at all", async () => {
  await addHost(NORTH_HOST, NORTH);
  await addHost(WEST_HOST, WEST);
  const before = await hostRow(NORTH_HOST);
  listed = { [NORTH]: NO_SCOPE };
  await look();
  expect(await hostRow(NORTH_HOST)).toEqual(before);
  expect(timesMissing(await hostRow(WEST_HOST))).toBe(1);
});

it("doesn't match or report a listed row without an id", async () => {
  listed = { [WEST]: [{ name: `cocalc-host-${WEST_HOST}`, instance_id: "" }] };
  expect(await listCloudOrphanInstances("nebius")).toEqual({
    orphans: [],
    regions_without_answer: [],
  });
});

it("leaves a host as it is if its region isn't in the settings, and tells the admins", async () => {
  regions = [WEST];
  await addHost(NORTH_HOST, NORTH);
  await addHost(WEST_HOST, WEST);
  const before = await hostRow(NORTH_HOST);
  await look();
  expect(adminAlertMock).toHaveBeenCalledTimes(1);
  expect(adminAlertMock).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.stringContaining(`${NORTH_HOST}: region ${NORTH}`),
      dedupBySubject: true,
    }),
  );
  expect(adminAlertMock.mock.calls[0][0].body).not.toContain(WEST_HOST);
  await look();
  expect(await hostRow(NORTH_HOST)).toEqual(before);
  expect((await hostRow(WEST_HOST)).status).toBe("off");
});

it("knows a host without a region only if there is just one, or if its VM is listed", async () => {
  await addHost(NORTH_HOST, null);
  const before = await hostRow(NORTH_HOST);
  await look();
  expect(await hostRow(NORTH_HOST)).toEqual(before);
  listed = { [WEST]: [vm(NORTH_HOST, "STOPPED")] };
  await look();
  expect((await hostRow(NORTH_HOST)).status).toBe("off");
  regions = [NORTH];
  listed = {};
  await look();
  expect(timesMissing(await hostRow(NORTH_HOST))).toBe(1);
});

it.each([
  [NORTH_HOST, NORTH, WEST_HOST],
  [WEST_HOST, WEST, NORTH_HOST],
])(
  "goes on with the other hosts if one fails (%s)",
  async (failing, region, other) => {
    await addHost(NORTH_HOST, NORTH);
    await addHost(WEST_HOST, WEST);
    await look();
    const before = await hostRow(failing);
    // asked for once to list the region, and then for this host
    let asked = 0;
    credsFail = (r) => r === region && ++asked > 1;
    await look();
    expect(asked).toBe(2);
    expect(await hostRow(failing)).toEqual(before);
    expect((await hostRow(other)).status).toBe("off");
  },
);

it("doesn't ask for a region at a provider that lists everything at once", async () => {
  await addHost(NORTH_HOST, "somewhere", "gcp");
  await look("gcp");
  expect(timesMissing(await hostRow(NORTH_HOST))).toBe(1);
  expect(adminAlertMock).not.toHaveBeenCalled();
});

it("names the regions without an answer with the VMs that have no host", async () => {
  listed = { [NORTH]: new Error("unavailable"), [WEST]: [vm(WEST_HOST)] };
  expect(await listCloudOrphanInstances("nebius")).toEqual({
    orphans: [
      expect.objectContaining({
        category: "untracked",
        instance_id: `vm-${WEST_HOST}`,
      }),
    ],
    regions_without_answer: [NORTH],
  });
  listed = {};
  expect(await listCloudOrphanInstances("nebius")).toEqual({
    orphans: [],
    regions_without_answer: [],
  });
});

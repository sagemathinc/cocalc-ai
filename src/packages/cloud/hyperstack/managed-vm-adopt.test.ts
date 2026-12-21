/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A create adopts the VM it already made (by name). That VM hidden from one
// read by a page shift must still be adopted: never a second, paid VM.

const mockCreate = jest.fn(async () => [{ id: 99, name: "new" }]);
let mockReads: Array<any[] | Error> = [];
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  getVirtualMachines: async () => {
    const next = mockReads.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  },
  createVirtualMachines: (...a: any[]) => (mockCreate as any)(...a),
  getImages: async () => [],
}));
jest.mock("./config", () => ({
  setHyperstackConfig: () => {},
  getHyperstackConfig: () => ({ apiKey: "synthetic" }),
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import { HyperstackManagedVmCloud } from "./managed-vm";

const creds = { apiKey: "synthetic", prefix: "cocalc-vm" } as any;
const spec = {
  name: "cocalc-vm-abc",
  region: "CANADA-1",
  metadata: { machine_type: "n3-A100x1" },
} as any;

it("a VM hidden from the first read is adopted from the second: no create", async () => {
  const { hyperstackManagedEnvironmentName } =
    jest.requireActual("./managed-vm");
  const env = hyperstackManagedEnvironmentName(creds.prefix, spec.region);
  const ours = {
    id: 7,
    name: "cocalc-vm-abc",
    environment: { name: env },
    status: "ACTIVE",
  };
  mockReads = [[], [ours]];
  const runtime = await new HyperstackManagedVmCloud().createHost(spec, creds);
  expect(runtime.instance_id).toBe("7");
  expect(mockCreate).not.toHaveBeenCalled();
});

describe("the cases that must never create", () => {
  const env = () =>
    jest
      .requireActual("./managed-vm")
      .hyperstackManagedEnvironmentName(creds.prefix, spec.region);
  beforeEach(() => mockCreate.mockClear());

  it("a page shift (ids 1-100 of 101, then 1 deleted and 102 added): adopted from the second read", async () => {
    const page = (ids: number[]) =>
      ids.map((id) => ({
        id,
        name: `other-${id}`,
        environment: { name: env() },
      }));
    const target = { id: 101, name: spec.name, environment: { name: env() } };
    const first = page(Array.from({ length: 100 }, (_, i) => i + 1)); // 101 not seen
    const second = [
      ...page(Array.from({ length: 99 }, (_, i) => i + 2)),
      target,
    ];
    mockReads = [first, second];
    const runtime = await new HyperstackManagedVmCloud().createHost(
      spec,
      creds,
    );
    expect(runtime.instance_id).toBe("101");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("a same-name VM with no readable environment: throws, nothing created", async () => {
    mockReads = [[{ id: 5, name: spec.name, environment: {} }]];
    await expect(
      new HyperstackManagedVmCloud().createHost(spec, creds),
    ).rejects.toThrow("no readable environment");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("two same-name VMs in this environment: throws, nothing created", async () => {
    const vm = (id: number) => ({
      id,
      name: spec.name,
      environment: { name: env() },
    });
    mockReads = [[vm(5), vm(6)]];
    await expect(
      new HyperstackManagedVmCloud().createHost(spec, creds),
    ).rejects.toThrow("are named");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("a failed second read: throws, nothing created", async () => {
    mockReads = [[], new Error("page 2 failed")];
    await expect(
      new HyperstackManagedVmCloud().createHost(spec, creds),
    ).rejects.toThrow("page 2 failed");
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

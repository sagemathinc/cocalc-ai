/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The lookup that resolves a create whose instance id was never confirmed:
// the id of the one instance with exactly the VM's instance name, looked up
// where the create was sent. A lookup that cannot tell (an error, a scope it
// cannot see, two instances of the name) fails; only the provider's own
// "not found" is "none".

const gcpGetInstance = jest.fn();
const nebiusListInstances = jest.fn();
const nebiusGetInstance = jest.fn();

jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  return {
    ...actual,
    GcpProvider: class {
      getInstance = gcpGetInstance;
    },
    NebiusProvider: class {
      listInstances = nebiusListInstances;
      getInstance = nebiusGetInstance;
    },
  };
});
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: jest.fn(async (_provider: string, opts: any) => ({
    creds: { region: opts?.region, parentId: "project-1" },
  })),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({ environment: "test" })),
}));

import {
  findProviderComputeInstanceIdByName,
  pickProviderInstanceIdByName,
  providerComputeInstanceExists,
} from "./provider";
import { findGcpInstanceIdByName, gcpCredsProject } from "./providers/gcp";
import type { ComputeVmRow } from "./types";

beforeEach(() => {
  gcpGetInstance.mockReset();
  nebiusListInstances.mockReset();
  nebiusGetInstance.mockReset();
});

describe("pickProviderInstanceIdByName", () => {
  it("the one instance of the exact name", () => {
    expect(
      pickProviderInstanceIdByName(
        [
          { instance_id: "id-2", name: "cocalc-box-2" },
          { instance_id: "id-new", name: "cocalc-box" },
        ],
        "cocalc-box",
      ),
    ).toBe("id-new");
  });

  it("none of the name: undefined", () => {
    expect(
      pickProviderInstanceIdByName(
        [{ instance_id: "id-2", name: "cocalc-box-2" }],
        "cocalc-box",
      ),
    ).toBeUndefined();
  });

  it("two of the name, or one without an id: an error, never a guess", () => {
    expect(() =>
      pickProviderInstanceIdByName(
        [
          { instance_id: "id-a", name: "cocalc-box" },
          { instance_id: "id-b", name: "cocalc-box" },
        ],
        "cocalc-box",
      ),
    ).toThrow("2 provider instances are named 'cocalc-box'");
    expect(() =>
      pickProviderInstanceIdByName([{ name: "cocalc-box" }], "cocalc-box"),
    ).toThrow("listed without an id");
  });
});

describe("Nebius", () => {
  const vm = {
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    provider_instance_id: "id-of-previous-generation",
    metadata: { provider_instance_name: "cocalc-box" },
  } as unknown as ComputeVmRow;

  it("lists strictly (no project is a failure, not 'none'), in the create's region", async () => {
    nebiusListInstances.mockResolvedValue([
      { instance_id: "id-new", name: "cocalc-box" },
    ]);
    await expect(
      findProviderComputeInstanceIdByName(vm, {
        region: "us-central1",
        account: "project-1",
      }),
    ).resolves.toBe("id-new");
    expect(nebiusListInstances).toHaveBeenCalledWith(
      { region: "us-central1", parentId: "project-1" },
      { namePrefix: "cocalc-box", strict: true },
    );
  });

  it("a create whose account was not recorded: a failure (alert and retry), never looked up", async () => {
    await expect(
      findProviderComputeInstanceIdByName(vm, { region: "eu-north1" }),
    ).rejects.toThrow("sent in provider account 'unknown'");
    expect(nebiusListInstances).not.toHaveBeenCalled();
  });

  it("a listing that fails: the error propagates", async () => {
    nebiusListInstances.mockRejectedValue(
      new Error("nebius parentId is required to list instances"),
    );
    await expect(
      findProviderComputeInstanceIdByName(vm, {
        region: "eu-north1",
        account: "project-1",
      }),
    ).rejects.toThrow("parentId is required");
  });
});

describe("GCP: read by name in the create's zone", () => {
  const scope = (zone: string | null) => ({ region: "us-west1", zone });

  it("found: its id is its name", async () => {
    gcpGetInstance.mockResolvedValue({ name: "cocalc-box" });
    await expect(
      findGcpInstanceIdByName("cocalc-box", scope("us-west1-b"), {}),
    ).resolves.toBe("cocalc-box");
    expect(gcpGetInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        instance_id: "cocalc-box",
        zone: "us-west1-b",
      }),
      {},
    );
  });

  it("the API's not-found (404): none", async () => {
    gcpGetInstance.mockRejectedValue(
      Object.assign(new Error("The resource was not found"), { code: 404 }),
    );
    await expect(
      findGcpInstanceIdByName("cocalc-box", scope("us-west1-b"), {}),
    ).resolves.toBeUndefined();
  });

  it("any other error, even one that mentions 'not found', fails", async () => {
    gcpGetInstance.mockRejectedValue(
      Object.assign(new Error("zone us-west1-b was not found reachable"), {
        code: 503,
      }),
    );
    await expect(
      findGcpInstanceIdByName("cocalc-box", scope("us-west1-b"), {}),
    ).rejects.toThrow("not found reachable");
  });

  it("no zone: a failure, never 'none'", async () => {
    await expect(
      findGcpInstanceIdByName("cocalc-box", scope(null), {}),
    ).rejects.toThrow("needs its zone");
    expect(gcpGetInstance).not.toHaveBeenCalled();
  });
});

describe("the account the create was sent in", () => {
  const vm = {
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    provider_instance_id: "id-old",
    metadata: { provider_instance_name: "cocalc-box" },
  } as unknown as ComputeVmRow;

  it("the same account: looked up", async () => {
    nebiusListInstances.mockResolvedValue([]);
    await expect(
      findProviderComputeInstanceIdByName(vm, {
        region: "eu-north1",
        account: "project-1",
      }),
    ).resolves.toBeUndefined();
  });

  it("another account (the configured one changed): a failure, never 'none'", async () => {
    nebiusListInstances.mockResolvedValue([]);
    await expect(
      findProviderComputeInstanceIdByName(vm, {
        region: "eu-north1",
        account: "project-0",
      }),
    ).rejects.toThrow("sent in provider account 'project-0'");
    expect(nebiusListInstances).not.toHaveBeenCalled();
  });

  it("GCP: the project of the service account", () => {
    expect(
      gcpCredsProject({
        service_account_json: JSON.stringify({ project_id: "proj-a" }),
      }),
    ).toBe("proj-a");
    expect(gcpCredsProject({ project_id: "proj-b" })).toBe("proj-b");
  });
});

describe("whether a conflicting instance still exists", () => {
  const vm = {
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    provider_instance_id: "id-own",
    metadata: { provider_instance_name: "cocalc-box" },
  } as unknown as ComputeVmRow;
  const at = (account: string | null) => ({
    instance_id: "id-extra",
    region: "eu-north1",
    zone: null,
    account,
  });

  it("asked in the account it was made in: present, or gone", async () => {
    nebiusGetInstance.mockResolvedValueOnce({ instance_id: "id-extra" });
    await expect(
      providerComputeInstanceExists(vm, at("project-1")),
    ).resolves.toBe(true);
    nebiusGetInstance.mockResolvedValueOnce(undefined);
    await expect(
      providerComputeInstanceExists(vm, at("project-1")),
    ).resolves.toBe(false);
  });

  it("another account, or one not recorded: unknown (a failure), never gone", async () => {
    await expect(
      providerComputeInstanceExists(vm, at("project-0")),
    ).rejects.toThrow("provider account 'project-0'");
    await expect(providerComputeInstanceExists(vm, at(null))).rejects.toThrow(
      "provider account 'unknown'",
    );
    expect(nebiusGetInstance).not.toHaveBeenCalled();
  });
});

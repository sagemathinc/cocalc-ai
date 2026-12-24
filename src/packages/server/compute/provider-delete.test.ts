/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An instance that Nebius itself reports in error, and that can't be stopped, may be
// deleted if that is asked for: otherwise it would stay, and be charged, for good. In
// every other case the error of the stop is thrown. And whatever a delete answers, the
// instance must be gone before its boot disk is deleted and before anything else that
// relies on it. (The real adapters; only the providers' API clients are faked.)

const api = { get: jest.fn(), stop: jest.fn(), delete: jest.fn() };
const disks = { get: jest.fn(), delete: jest.fn() };
const wait = jest.fn();
const done = jest.fn();

jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: class {
    readonly instances = api;
    readonly disks = disks;
    async [Symbol.asyncDispose]() {}
  },
}));
jest.mock("@google-cloud/compute", () => ({
  InstancesClient: jest.fn(() => api),
  DisksClient: jest.fn(() => disks),
  ZoneOperationsClient: jest.fn(() => ({ wait })),
}));
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: jest.fn(async () => ({
    creds: { parentId: "project-1" },
  })),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({
    environment: "development",
    gcp_service_account_json: '{"project_id": "project-1"}',
  })),
}));

import {
  deleteOrphanProviderComputeInstance,
  deleteProviderComputeVm,
  providerRefusedDelete,
  stopOrphanProviderComputeInstance,
  stopProviderComputeVm,
} from "./provider";
import { managedComputeVmProviderName } from "./resource-names";
import type { ComputeVmRow } from "./types";

const error = (message: string, fields = {}) =>
  Object.assign(new Error(message), fields);
const refused = error("the instance is in a failed state", { code: 9 });
const gone = error("x", { code: 5 });

const PROVIDERS = {
  gcp: {
    place: { provider: "gcp", region: "us-west1", zone: "us-west1-a" },
    instance: (status: string) => [{ name: "id-own", status }] as any,
    accepted: [{ name: "op", status: "RUNNING" }] as any,
  },
  nebius: {
    place: { provider: "nebius", region: "eu-north1", zone: null },
    instance: (name: string, reconciling = false) =>
      ({ status: { state: { name }, reconciling } }) as any,
    accepted: { wait, done } as any,
  },
};
type Provider = keyof typeof PROVIDERS;
const both = Object.keys(PROVIDERS) as Provider[];
const { instance } = PROVIDERS.nebius;

const vmAt = (provider: Provider) =>
  ({
    ...PROVIDERS[provider].place,
    provider_instance_id: "id-own",
    boot_disk_id: "boot-1",
    metadata: {
      provider_instance_name: "cocalc-box",
      runtime: { diskIds: { boot: "boot-1" } },
    },
  }) as unknown as ComputeVmRow;
const leftoverAt = (provider: Provider) =>
  ({
    ...PROVIDERS[provider].place,
    resource_id: "id-own",
    resource_name: managedComputeVmProviderName("a".repeat(32), "development"),
  }) as any;
const vm = vmAt("nebius");

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
beforeEach(() => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "test-1";
  for (const fake of [
    ...Object.values(api),
    ...Object.values(disks),
    wait,
    done,
  ]) {
    fake.mockReset();
  }
  api.stop.mockRejectedValue(refused);
  wait.mockResolvedValue([{ name: "op", status: "DONE" }]);
});
afterEach(() => {
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

const beforeDelete = { beforeDelete: true };

describe("a stop that is refused, before a delete", () => {
  // (a leftover is recorded as stopped only for "true")
  it("doesn't hold it up for an instance in error, which hasn't stopped", async () => {
    api.get.mockResolvedValue(instance("ERROR"));
    expect(await stopProviderComputeVm(vm, beforeDelete)).toBe(false);
    expect(
      await stopOrphanProviderComputeInstance(
        leftoverAt("nebius"),
        beforeDelete,
      ),
    ).toBe(false);
    expect(api.stop).toHaveBeenCalledTimes(2);
  });

  it("an ordinary stop fails", async () => {
    api.get.mockResolvedValue(instance("ERROR"));
    for (const stop of [
      stopProviderComputeVm(vm),
      stopOrphanProviderComputeInstance(leftoverAt("nebius")),
      stopOrphanProviderComputeInstance(leftoverAt("nebius"), {
        beforeDelete: false,
      }),
    ]) {
      await expect(stop).rejects.toBe(refused);
    }
  });

  it.each<[string, any]>([
    ["runs", instance("RUNNING")],
    ["is stopping", instance("STOPPING")],
    ["is still being worked on", instance("ERROR", true)],
    ["has no state", {}],
    ["has a state that isn't known", instance("SOMETHING_NEW")],
  ])("fails if the instance %s", async (_, answer) => {
    api.get.mockResolvedValue(answer);
    await expect(stopProviderComputeVm(vm, beforeDelete)).rejects.toBe(refused);
  });

  it("fails if the instance can't be read", async () => {
    api.get.mockRejectedValue(error("not found", { code: 14 }));
    await expect(stopProviderComputeVm(vm, beforeDelete)).rejects.toBe(refused);
  });

  it.each(["REPAIRING", "SUSPENDED", "RUNNING"])(
    "fails at Google, whose %s isn't such an error",
    async (status) => {
      api.get.mockResolvedValue(PROVIDERS.gcp.instance(status));
      await expect(
        stopProviderComputeVm(vmAt("gcp"), beforeDelete),
      ).rejects.toBe(refused);
    },
  );

  it("is done if it succeeds, or the instance has stopped or is gone", async () => {
    for (const read of [
      () => api.stop.mockResolvedValueOnce({ wait }),
      () => api.get.mockResolvedValueOnce(instance("STOPPED")),
      () => api.get.mockRejectedValueOnce(gone),
    ]) {
      read();
      expect(
        await stopOrphanProviderComputeInstance(
          leftoverAt("nebius"),
          beforeDelete,
        ),
      ).toBe(true);
    }
  });
});

describe.each(both)("a failed delete at %s", (provider) => {
  const { instance, accepted } = PROVIDERS[provider];
  const refusedDelete = async (err: unknown) => {
    api.delete.mockRejectedValue(err);
    const failed = await deleteProviderComputeVm(vmAt(provider)).then(
      () => undefined,
      (err) => err,
    );
    expect(failed).toBeDefined();
    return await providerRefusedDelete(vmAt(provider), failed);
  };

  it.each<[string, unknown, boolean]>([
    ["that it can't be done now", refused, true],
    ["that it isn't permitted", error("x", { code: 7 }), true],
    ["an HTTP refusal", error("x", { code: 412 }), true],
    ["too many requests", error("x", { status: 429 }), true],
    ["that it wasn't reached", error("x", { code: 14 }), false],
    ["a timeout", error("x", { code: 4 }), false],
    ["an HTTP timeout", error("x", { code: 408 }), false],
    ["an internal error", error("x", { code: 13 }), false],
    ["an HTTP server error", error("x", { code: 503 }), false],
    ["two codes, one of them no refusal", { code: 9, status: 503 }, false],
    ["no answer at all", error("socket hang up"), false],
  ])("answered with %s", async (_, err, expected) => {
    api.get.mockResolvedValue(instance("RUNNING"));
    expect(await refusedDelete(err)).toBe(expected);
  });

  it("is a refusal only if the instance is there, and not on its way to stop or be deleted", async () => {
    for (const [status, expected] of [
      ["RUNNING", true],
      [provider === "gcp" ? "TERMINATED" : "STOPPED", true],
      ["STOPPING", false],
      ["STARTING", false],
      ...(provider === "nebius" ? [["DELETING", false] as const] : []),
    ] as const) {
      const starting = provider === "gcp" ? "STAGING" : "STARTING";
      api.get.mockResolvedValue(
        instance(status === "STARTING" ? starting : status),
      );
      expect([status, await refusedDelete(refused)]).toEqual([
        status,
        expected,
      ]);
    }
    api.get.mockRejectedValue(gone);
    expect(await refusedDelete(refused)).toBe(false);
  });

  // (what was refused then is only to look at its operation)
  it("isn't a refusal once it was accepted, whatever the wait for it is answered, unless it has ended", async () => {
    api.get.mockResolvedValue(instance("RUNNING"));
    api.delete.mockResolvedValue(accepted);
    const failed = async () =>
      await deleteProviderComputeVm(vmAt(provider)).then(
        () => undefined,
        async (err) => await providerRefusedDelete(vmAt(provider), err),
      );
    for (const code of [7, 8, 9, 16, 401, 403, 429]) {
      done.mockReturnValue(false);
      wait.mockRejectedValue(error("x", { code }));
      expect([code, await failed()]).toEqual([code, false]);
    }
    // it ended without success
    if (provider === "nebius") {
      done.mockReturnValue(true);
      wait.mockRejectedValue(error("Operation failed", { code: 13 }));
    } else {
      wait.mockResolvedValue([
        { name: "op", status: "DONE", error: { errors: [{ code: "IN_USE" }] } },
      ]);
    }
    expect(await failed()).toBe(true);
  });
});

it("Nebius is asked once by its client, which would hide an earlier request without an answer", async () => {
  api.get.mockResolvedValue(instance("RUNNING"));
  api.delete.mockRejectedValue(refused);
  await expect(deleteProviderComputeVm(vm)).rejects.toBe(refused);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete.mock.calls[0][2]).toEqual({ RetryCount: 0 });
});

describe.each(both)("a delete at %s", (provider) => {
  const { instance, accepted } = PROVIDERS[provider];
  const instanceGone = jest.fn();
  const deletes = [
    () => deleteProviderComputeVm(vmAt(provider), instanceGone),
    () => deleteOrphanProviderComputeInstance(leftoverAt(provider)),
  ];

  it("deletes the instance, sees that it is gone, and then deletes the boot disk", async () => {
    const steps: string[] = [];
    api.delete.mockImplementation(async () => {
      if (steps.includes("instance")) throw gone;
      steps.push("instance");
      return accepted;
    });
    api.get.mockImplementation(async () => {
      if (!steps.includes("instance")) return instance("RUNNING");
      steps.push("read");
      throw gone;
    });
    disks.get.mockResolvedValue({ status: {} }); // (not attached)
    disks.delete.mockImplementation(async () => {
      steps.push("disk");
      return accepted;
    });
    const instanceGone = async () => {
      steps.push("gone");
    };
    await deleteProviderComputeVm(vmAt(provider), instanceGone);
    expect(steps).toEqual(["instance", "read", "gone", "disk"]);

    steps.length = 0;
    await deleteOrphanProviderComputeInstance(leftoverAt(provider));
    expect(steps).toEqual(["instance", "read"]);
  });

  const unavailable = error("not found upstream", { code: 14 });
  it.each<[string, () => void]>([
    ["is refused as not found", () => api.delete.mockRejectedValue(gone)],
    ["is accepted", () => {}],
    ["has an operation that isn't found", () => wait.mockRejectedValue(gone)],
    [
      "fails with a text about something not found",
      () => api.delete.mockRejectedValue(unavailable),
    ],
  ])("that %s: an error while the instance exists", async (_, setup) => {
    api.delete.mockResolvedValue(accepted);
    setup();
    for (const answer of [
      () => api.get.mockResolvedValue(instance("RUNNING")),
      () => api.get.mockResolvedValue(instance("STOPPING")),
      () => api.get.mockResolvedValue(instance("STOPPED")),
      () => api.get.mockResolvedValue(instance("SOMETHING_NEW")),
      () => api.get.mockRejectedValue(unavailable),
    ]) {
      answer();
      for (const run of deletes) await expect(run()).rejects.toThrow();
    }
    expect(disks.delete).not.toHaveBeenCalled();
    expect(instanceGone).not.toHaveBeenCalled();
  });
});

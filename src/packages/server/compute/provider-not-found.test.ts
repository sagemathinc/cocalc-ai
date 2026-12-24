/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM is gone only if the provider answers so, by its code, when asked for the
// instance, and it has stopped only if its instance says so. Nothing else that a
// failed stop or status says ends anything: the error reaches the worker, which
// tries again. Otherwise a VM that runs would count as stopped or missing.
// (The real adapters of both providers; only their API clients are faked.)

const nebius = { get: jest.fn(), stop: jest.fn() };
const gcp = { get: jest.fn(), stop: jest.fn() };
const wait = jest.fn();

jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: class {
    readonly instances = nebius;
    async [Symbol.asyncDispose]() {}
  },
}));
jest.mock("@google-cloud/compute", () => ({
  InstancesClient: jest.fn(() => gcp),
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
  inspectProviderComputeVm,
  isProviderNotFound,
  stopOrphanProviderComputeInstance,
  stopProviderComputeVm,
} from "./provider";
import { getComputeProviderAdapter } from "./providers";
import { managedComputeVmProviderName } from "./resource-names";
import type { ComputeVmRow } from "./types";

const error = (message: string, fields = {}) =>
  Object.assign(new Error(message), fields);

const PROVIDERS = {
  gcp: {
    api: gcp,
    region: "us-west1",
    zone: "us-west1-a",
    /** as the API answers a get */
    instance: (status: string) => [{ name: "id-own", status }],
    stopped: "TERMINATED",
  },
  nebius: {
    api: nebius,
    region: "eu-north1",
    zone: null,
    instance: (name: string) => ({ status: { state: { name } } }),
    stopped: "STOPPED",
  },
};
type Provider = keyof typeof PROVIDERS;
const both = Object.keys(PROVIDERS) as Provider[];

const vmAt = (provider: Provider) =>
  ({
    provider,
    region: PROVIDERS[provider].region,
    zone: PROVIDERS[provider].zone,
    provider_instance_id: "id-own",
    metadata: { provider_instance_name: "cocalc-box" },
  }) as unknown as ComputeVmRow;

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
beforeEach(() => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "test-1";
  for (const mock of [nebius.get, nebius.stop, gcp.get, gcp.stop, wait]) {
    mock.mockReset();
  }
  for (const provider of both) {
    const adapter = getComputeProviderAdapter(provider);
    jest
      .spyOn(adapter, "resolveSubnetwork")
      .mockResolvedValue(undefined as any);
    jest
      .spyOn(adapter, "assertInstanceSecurity")
      .mockResolvedValue(undefined as any);
  }
});
afterEach(() => {
  jest.restoreAllMocks();
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

const stopLeftover = async (provider: Provider, zone: string | null) =>
  await stopOrphanProviderComputeInstance({
    provider,
    resource_id: "id-own",
    resource_name: managedComputeVmProviderName("a".repeat(32), "development"),
    region: PROVIDERS[provider].region,
    zone,
  } as any);

/** what stopping the VM, and a leftover instance, throws */
const stops = async (provider: Provider) => {
  const thrown: unknown[] = [];
  for (const stop of [
    () => stopProviderComputeVm(vmAt(provider)),
    () => stopLeftover(provider, PROVIDERS[provider].zone),
  ]) {
    thrown.push(
      await stop().then(
        () => "stopped",
        (err) => err,
      ),
    );
  }
  expect(thrown[1]).toEqual(thrown[0]);
  return thrown[0];
};

describe("isProviderNotFound", () => {
  it.each<[string, Error]>([
    ["gRPC", error("the instance is gone", { code: 5 })],
    ["gRPC, by its name", error("x", { code: "NOT_FOUND" })],
    ["HTTP", error("no such VM", { response: { status: 404 } })],
    ["HTTP, statusCode", error("no such VM", { statusCode: 404 })],
    ["both", error("no such VM", { code: 5, response: { status: 404 } })],
    ["HTTP, text only", error("Request failed with status code 404")],
    ["gRPC, text only", error("5 NOT_FOUND: x")],
    ["JSON", error('{"error": {"code": 404, "message": "no such VM"}}')],
    ["a Google operation", error("RESOURCE_NOT_FOUND: The address 'x'")],
  ])("it doesn't exist: %s", (_, err) => {
    expect(isProviderNotFound(err)).toBe(true);
  });

  it.each<[string, Error]>([
    ["503, text only", error("Request failed with status code 503")],
    ["a name with 404", error("quota exceeded for cocalc-vm-1a404b7c")],
    ["503 of a proxy", error("503: upstream not found", { status: 503 })],
    ["statusCode", error("upstream not found", { statusCode: 503 })],
    ["JSON", error('{"error": {"code": 503, "message": "not found"}}')],
    [
      "JSON inside a text",
      error('proxy failed {"detail": {"code": 5}, "error": {"code": 503}}'),
    ],
    ["JSON of something else", error('{"detail": {"code": 5}}')],
    ["5 and 503", error("not found", { code: 5, response: { status: 503 } })],
    ["503 and 5", error("not found", { code: 503, status: 5 })],
    ["no permission", error("not found, or no access", { code: 7 })],
  ])("nothing is known about it: %s", (_, err) => {
    expect(isProviderNotFound(err)).toBe(false);
  });
});

// answers to a request for the instance that don't say that it is gone
const unknown: [string, Error][] = [
  ...[500, 502, 503, 504].map((status): [string, Error] => [
    `HTTP ${status}`,
    error(`Request failed with status code ${status}`, {
      code: "ERR_BAD_RESPONSE",
      response: { status },
    }),
  ]),
  ["gRPC 14", error("5 seconds passed: route not found", { code: 14 })],
  [
    "a service account that is gone",
    error("invalid_grant: account not found", { code: "400", status: 400 }),
  ],
  ["without a code", error("getaddrinfo: host not found")],
  ["5 and 503", error("x", { code: 5, response: { status: 503 } })],
  ["404 and 503", error("x", { code: 404, statusCode: 503 })],
  [
    "a code inside a text",
    error('proxy failed {"detail": {"code": 5}, "error": {"code": 503}}'),
  ],
];

// answers that aren't an instance in a state that is known
const UNCLEAR = {
  gcp: [
    [undefined],
    [],
    ...["", "UNKNOWN", "UNDEFINED_STATUS", "REPAIRING", "SUSPENDED"].map(
      (status) => [{ name: "id-own", status }],
    ),
    [{ name: "id-own" }],
  ],
  nebius: [
    undefined,
    {},
    { status: {} },
    { status: { state: { name: "UNSPECIFIED" } } },
    { status: { state: { name: "SOMETHING_NEW" } } },
  ],
};

describe.each(both)("%s", (provider) => {
  const { api, instance, stopped } = PROVIDERS[provider];
  const vm = vmAt(provider);

  describe("a refused stop", () => {
    // Texts that say it has stopped, that say the opposite, and that say it is gone
    it.each<[string, Error]>([
      ["already stopped", error("VM is already stopped", { status: 400 })],
      ["not running", error("instance is not running", { code: 9 })],
      [
        "while a backup runs",
        error("cannot stop while backup is running", { code: 9 }),
      ],
      [
        "while the VM runs",
        error("operation not allowed while VM is running", { code: 409 }),
      ],
      ["not terminated", error("instance is not TERMINATED", { code: 9 })],
      ["a connection that broke", error("terminated")],
      ["a server error", error("not running", { response: { status: 503 } })],
      ["not found, another code", error("route not found", { code: 14 })],
      ["5 and 503", error("x", { code: 5, response: { status: 503 } })],
    ])("only the instance counts: %s", async (_, err) => {
      api.stop.mockRejectedValue(err);
      for (const answer of [
        instance("RUNNING"),
        instance("STOPPING"),
        ...UNCLEAR[provider],
      ]) {
        api.get.mockResolvedValue(answer);
        expect(await stops(provider)).toBe(err);
      }
      for (const [, failed] of unknown) {
        api.get.mockRejectedValue(failed);
        expect(await stops(provider)).toBe(err);
      }
      api.get.mockResolvedValue(instance(stopped));
      expect(await stops(provider)).toBe("stopped");
      api.get.mockRejectedValue(error("x", { code: 5 }));
      expect(await stops(provider)).toBe("stopped");
    });

    it("isn't asked about if the stop succeeds", async () => {
      api.stop.mockResolvedValue(
        provider === "gcp" ? [{ name: "op", status: "DONE" }] : { wait },
      );
      expect(await stops(provider)).toBe("stopped");
      expect(api.get).not.toHaveBeenCalled();
    });
  });

  describe("a stop that was accepted and then fails", () => {
    it.each<[string, any]>([
      ["the operation isn't found", error("operation x", { code: 5 })],
      ["not found, another code", error("route not found", { code: 14 })],
    ])("only the instance counts: %s", async (_, err) => {
      api.stop.mockResolvedValue(
        provider === "gcp" ? [{ name: "op", status: "RUNNING" }] : { wait },
      );
      wait.mockRejectedValue(err);
      api.get.mockResolvedValue(instance("RUNNING"));
      expect(await stops(provider)).toBe(err);
      api.get.mockResolvedValue(instance(stopped));
      expect(await stops(provider)).toBe("stopped");
    });
  });

  describe("looking at a VM", () => {
    const missing = { status: "missing", instance: undefined };

    it("is missing if the provider says so", async () => {
      api.get.mockRejectedValue(error("x", { code: 5 }));
      expect(await inspectProviderComputeVm(vm)).toEqual(missing);
      expect(api.get).toHaveBeenCalledTimes(1);
    });

    it.each(unknown)("isn't known: %s", async (_, err) => {
      api.get.mockRejectedValue(err);
      await expect(inspectProviderComputeVm(vm)).rejects.toBe(err);
    });

    it.each([
      ["running", "RUNNING"],
      ["stopped", stopped],
      ["stopping", "STOPPING"],
    ])("is %s", async (status, state) => {
      api.get.mockResolvedValue(instance(state));
      expect(await inspectProviderComputeVm(vm)).toMatchObject({
        status,
        instance: { instance_id: "id-own", status: state },
      });
    });

    it("isn't known if the state isn't clear", async () => {
      for (const answer of UNCLEAR[provider]) {
        api.get.mockResolvedValue(answer);
        await expect(inspectProviderComputeVm(vm)).rejects.toThrow();
      }
    });

    // Two answers can contradict each other: the VM and its state come from one.
    it("is judged by one answer", async () => {
      for (const next of [
        () => api.get.mockRejectedValueOnce(error("x", { code: 5 })),
        () => api.get.mockRejectedValueOnce(error("x", { code: 14 })),
        () => api.get.mockResolvedValueOnce(instance("STOPPING")),
        () => api.get.mockResolvedValueOnce(UNCLEAR[provider][0]),
      ]) {
        api.get.mockReset().mockResolvedValueOnce(instance("RUNNING"));
        next();
        expect((await inspectProviderComputeVm(vm)).status).toBe("running");
        expect(api.get).toHaveBeenCalledTimes(1);
      }
    });

    it("isn't missing if its network is", async () => {
      const adapter = getComputeProviderAdapter(provider);
      api.get.mockResolvedValue(instance("RUNNING"));
      for (const err of [
        error("subnetwork x", { code: 5 }),
        error("The resource 'x' was not found", { status: 404 }),
        error("security group not found"),
      ]) {
        for (const part of [
          jest.mocked(adapter.assertInstanceSecurity),
          jest.mocked(adapter.resolveSubnetwork),
        ]) {
          part.mockRejectedValueOnce(err);
          await expect(inspectProviderComputeVm(vm)).rejects.toBe(err);
        }
      }
    });
  });
});

it("a Google operation that fails without a code: the VM may run", async () => {
  gcp.stop.mockResolvedValue([
    {
      name: "op",
      status: "DONE",
      error: { errors: [{ code: "RESOURCE_NOT_FOUND", message: "disk x" }] },
    },
  ]);
  gcp.get.mockResolvedValue(PROVIDERS.gcp.instance("RUNNING"));
  expect(await stops("gcp")).toEqual(error("RESOURCE_NOT_FOUND: disk x"));
  gcp.get.mockRejectedValue(error("x", { code: 5 }));
  expect(await stops("gcp")).toBe("stopped");
});

it("a VM at Google whose zone isn't known isn't gone", async () => {
  gcp.get.mockRejectedValue(error("x", { code: 5 }));
  const vm = { ...vmAt("gcp"), zone: null };
  const refused = "gcp.stopHost requires zone";
  await expect(stopLeftover("gcp", null)).rejects.toThrow(refused);
  await expect(stopProviderComputeVm(vm)).rejects.toThrow(refused);
  await expect(inspectProviderComputeVm(vm)).rejects.toThrow("requires zone");
  expect(gcp.get).not.toHaveBeenCalled();
});

it("a VM at Nebius that is in an error state hasn't stopped", async () => {
  const refused = error("not running", { code: 9 });
  nebius.stop.mockRejectedValue(refused);
  nebius.get.mockResolvedValue(PROVIDERS.nebius.instance("ERROR"));
  expect(await stops("nebius")).toBe(refused);
  expect((await inspectProviderComputeVm(vmAt("nebius"))).status).toBe("error");
});

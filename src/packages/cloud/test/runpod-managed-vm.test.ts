/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  getPod,
  isRunpodNoCapacityError,
  listPods,
  RunpodApiError,
  runpodRequest,
  setRunpodFetchForTests,
  setRunpodSleepForTests,
} from "../runpod/client";
import {
  RunpodManagedVmCloud,
  runpodCreatePodBody,
  runpodManagedRemoteInstance,
  runpodManagedStatus,
} from "../runpod/managed-vm";

const KEY = "test-key-not-a-secret";

type Call = { url: string; method: string; body?: any; auth?: string };

function fakeFetch(
  handler: (call: Call) => { status: number; body?: any; headers?: any },
) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: any) => {
    const call: Call = {
      url: `${url}`,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(init.body) : undefined,
      auth: init?.headers?.Authorization,
    };
    calls.push(call);
    const { status, body, headers } = handler(call);
    return new Response(
      body === undefined
        ? null
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
      { status, headers: headers ?? {} },
    );
  }) as any;
  setRunpodFetchForTests(impl);
  return calls;
}

const sleeps: number[] = [];
beforeEach(() => {
  sleeps.length = 0;
  setRunpodSleepForTests(async (ms) => {
    sleeps.push(ms);
  });
});
afterEach(() => {
  setRunpodFetchForTests();
  setRunpodSleepForTests();
});

const spec: any = {
  name: "cocalc-vm-abc",
  region: "EU-RO-1",
  cpu: 8,
  ram_gb: 32,
  disk_gb: 40,
  disk_type: "ssd",
  metadata: {
    runpod: {
      gpu: { id: "NVIDIA RTX A4000", count: 1 },
      image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
      container_disk_gb: 40,
      home_volume_id: "vol123",
      startup_script: "#!/bin/bash\necho hi",
    },
  },
};

describe("the pod a managed VM is", () => {
  it("is a Secure Cloud pod in the VM's data center, with only SSH published, our entrypoint, and /home on its network volume", () => {
    const body = runpodCreatePodBody(spec, spec.metadata.runpod);
    expect(body).toEqual({
      name: "cocalc-vm-abc",
      cloud: "SECURE",
      gpu: { id: "NVIDIA RTX A4000", count: 1 },
      dataCenterIds: ["EU-RO-1"],
      image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
      disk: 40,
      ports: ["22/tcp"],
      startSsh: false,
      startJupyter: false,
      entrypoint: ["bash", "-c", "#!/bin/bash\necho hi"],
      cmd: [],
      mounts: { network: [{ volumeId: "vol123", path: "/home" }] },
    });
    // nothing in env: RunPod returns a pod's env to anyone with account read
    expect(body).not.toHaveProperty("env");
  });

  it("is a CPU pod for a CPU machine", () => {
    const body = runpodCreatePodBody(spec, {
      ...spec.metadata.runpod,
      gpu: undefined,
      cpu: { id: "cpu3c", vcpuCount: 4 },
    });
    expect(body.cpu).toEqual({ id: "cpu3c", vcpuCount: 4 });
    expect(body).not.toHaveProperty("gpu");
  });

  it("maps RunPod status to the generic lifecycle", () => {
    const direct = { direct: { host: "203.0.113.7", port: 40022 } };
    expect(runpodManagedStatus({ status: "RUNNING", ssh: direct }).status).toBe(
      "running",
    );
    // running, but no published SSH endpoint yet
    expect(runpodManagedStatus({ status: "RUNNING", ssh: null }).status).toBe(
      "starting",
    );
    expect(runpodManagedStatus({ status: "PROVISIONING" }).status).toBe(
      "starting",
    );
    expect(runpodManagedStatus({ status: "EXITED" })).toEqual({
      status: "stopped",
      provider_state: "EXITED",
      stop_incomplete: true,
    });
    expect(runpodManagedStatus({ status: "TERMINATED" }).provider_state).toBe(
      "DELETING",
    );
    expect(runpodManagedStatus({ status: "ERROR" }).status).toBe("error");
  });

  it("reports the direct SSH endpoint as the public address and port, never the proxy", () => {
    const instance = runpodManagedRemoteInstance({
      id: "pod1",
      name: "cocalc-vm-abc",
      status: "RUNNING",
      dataCenterId: "EU-RO-1",
      ports: ["22/tcp"],
      gpu: { id: "NVIDIA RTX A4000", count: 1 },
      ssh: {
        direct: { host: "203.0.113.7", port: 40022 },
        proxy: { host: "ssh.runpod.io", port: 22 },
      },
      mounts: { network: [{ volumeId: "vol123", path: "/home" }] },
      cost: 0.25,
    });
    expect(instance.public_ip).toBe("203.0.113.7");
    expect(instance.public_ssh_port).toBe(40022);
    expect(instance.metadata).toMatchObject({
      ports: ["22/tcp"],
      network_volume_ids: ["vol123"],
      runpod_machine: { gpu_id: "NVIDIA RTX A4000", gpu_count: 1 },
    });
    // (control) only the proxy: no address
    expect(
      runpodManagedRemoteInstance({
        id: "pod1",
        name: "x",
        status: "RUNNING",
        ssh: { direct: null, proxy: { host: "ssh.runpod.io", port: 22 } },
      }).public_ip,
    ).toBeUndefined();
  });
});

describe("the RunPod REST client", () => {
  it("sends the key only as a Bearer header", async () => {
    const calls = fakeFetch(() => ({ status: 200, body: { id: "pod1" } }));
    await getPod(KEY, "pod1");
    expect(calls[0].url).toBe("https://api.runpod.io/v2/pods/pod1");
    expect(calls[0].auth).toBe(`Bearer ${KEY}`);
    expect(calls[0].url).not.toContain(KEY);
  });

  it("says plainly that a rejected API key needs replacing", async () => {
    fakeFetch(() => ({ status: 401, body: { detail: "invalid api key" } }));
    const err = await getPod(KEY, "pod1").catch((e) => e);
    expect(err).toBeInstanceOf(RunpodApiError);
    expect(err.message).toMatch(
      /^the API key was rejected \(401: .*invalid api key.*\): it may have been revoked or lack a permission CoCalc needs, so an admin needs to enter a valid RunPod API key in the site settings$/,
    );
    expect(err.message).not.toContain(KEY);
    // (control) other failures keep the request in the message
    fakeFetch(() => ({ status: 400, body: { detail: "bad disk size" } }));
    expect((await getPod(KEY, "pod1").catch((e) => e)).message).toMatch(
      /^RunPod API GET \/pods\/pod1 failed \(400\)/,
    );
  });

  it("treats 404 as gone", async () => {
    fakeFetch(() => ({ status: 404, body: { detail: "not found" } }));
    await expect(getPod(KEY, "gone")).resolves.toBeUndefined();
  });

  it("waits out 429 with Retry-After, and retries 5xx reads but not creates", async () => {
    let n = 0;
    fakeFetch(() =>
      ++n === 1
        ? { status: 429, headers: { "retry-after": "2" } }
        : { status: 200, body: { pods: [] } },
    );
    await expect(listPods(KEY)).resolves.toEqual([]);
    expect(sleeps).toEqual([2000]);

    n = 0;
    fakeFetch(() =>
      ++n === 1 ? { status: 503 } : { status: 200, body: { id: "p" } },
    );
    await expect(getPod(KEY, "p")).resolves.toEqual({ id: "p" });

    // a create that failed with 5xx may or may not have happened: the caller
    // (which adopts a pod by name) decides, not the client
    const calls = fakeFetch(() => ({ status: 502, body: "bad gateway" }));
    await expect(runpodRequest(KEY, "POST", "/pods", {})).rejects.toThrow(
      RunpodApiError,
    );
    expect(calls).toHaveLength(1);
  });

  it("follows the pod list's cursor", async () => {
    const calls = fakeFetch((call) =>
      call.url.includes("cursor=c2")
        ? {
            status: 200,
            body: { pods: [{ id: "b" }], pagination: { hasNextPage: false } },
          }
        : {
            status: 200,
            body: {
              pods: [{ id: "a" }],
              pagination: { hasNextPage: true, nextCursor: "c2" },
            },
          },
    );
    expect((await listPods(KEY)).map((p) => p.id)).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
  });

  it("recognizes RunPod's no-capacity answer (a 400 with only detail text)", async () => {
    fakeFetch(() => ({
      status: 400,
      body: {
        detail:
          "There are no longer any instances available with the requested specifications. Please refresh and try again.",
        status: 400,
        title: "Bad Request",
      },
    }));
    const err = await runpodRequest(KEY, "POST", "/pods", {}).catch((e) => e);
    expect(isRunpodNoCapacityError(err)).toBe(true);
    // (controls) a rule violation, and an unrelated status
    expect(
      isRunpodNoCapacityError(
        new RunpodApiError(400, "disk must be at most 20 GB", "POST", "/pods"),
      ),
    ).toBe(false);
    expect(
      isRunpodNoCapacityError(
        new RunpodApiError(
          402,
          "no longer any instances available",
          "POST",
          "",
        ),
      ),
    ).toBe(false);
  });
});

describe("RunpodManagedVmCloud", () => {
  const cloud = new RunpodManagedVmCloud();

  it("adopts the pod a retried create already made", async () => {
    const calls = fakeFetch((call) =>
      call.method === "GET"
        ? {
            status: 200,
            body: {
              pods: [
                { id: "old", name: "cocalc-vm-abc", status: "TERMINATED" },
                { id: "p1", name: "cocalc-vm-abc", status: "RUNNING" },
              ],
            },
          }
        : { status: 500 },
    );
    const runtime = await cloud.createHost(spec, { apiKey: KEY });
    expect(runtime.instance_id).toBe("p1");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("creates the pod otherwise, and reports its address and port", async () => {
    fakeFetch((call) =>
      call.method === "GET"
        ? { status: 200, body: { pods: [] } }
        : {
            status: 201,
            body: {
              id: "p2",
              name: "cocalc-vm-abc",
              status: "RUNNING",
              dataCenterId: "EU-RO-1",
              ssh: { direct: { host: "198.51.100.4", port: 31022 } },
            },
          },
    );
    const runtime = await cloud.createHost(spec, { apiKey: KEY });
    expect(runtime).toMatchObject({
      provider: "runpod",
      instance_id: "p2",
      public_ip: "198.51.100.4",
      public_ssh_port: 31022,
      ssh_user: "user",
    });
  });

  it("stops a VM by terminating its pod and waiting until it is gone", async () => {
    let deleted = false;
    const calls = fakeFetch((call) => {
      if (call.method === "DELETE") {
        deleted = true;
        return { status: 204 };
      }
      return deleted
        ? { status: 404, body: { detail: "pod not found" } }
        : { status: 200, body: { id: "p1", status: "RUNNING" } };
    });
    await cloud.stopHost({ instance_id: "p1" } as any, { apiKey: KEY });
    expect(calls.map((c) => c.method)).toEqual(["DELETE", "GET"]);
    // (control) a pod already gone is fine
    fakeFetch(() => ({ status: 404 }));
    await expect(
      cloud.stopHost({ instance_id: "p1" } as any, { apiKey: KEY }),
    ).resolves.toBeUndefined();
  });

  it("refuses to adopt a same-named volume in another data center", async () => {
    fakeFetch(() => ({
      status: 200,
      body: {
        networkVolumes: [
          { id: "v1", name: "cocalc-vol-x", size: 10, dataCenter: "US-WA-1" },
        ],
      },
    }));
    await expect(
      cloud.createVolume(
        { name: "cocalc-vol-x", size_gb: 10, region: "EU-RO-1" },
        { apiKey: KEY },
      ),
    ).rejects.toThrow("exists in US-WA-1");
  });
});

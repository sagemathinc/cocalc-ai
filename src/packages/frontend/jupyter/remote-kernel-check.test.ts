/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  listKernelVms: jest.fn(),
  listKernelVmAliases: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  checkVmSsh: jest.fn(),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({ webapp_client: {} }));
const mockRunNotebook = jest.fn(async (_opts: any) => "ran");
jest.mock("../frame-editors/generic/client", () => ({
  project_api: async () => ({ jupyter_run_notebook: mockRunNotebook }),
}));
jest.mock("../app-framework", () => ({
  redux: { getActions: () => ({ start_project: async () => {} }) },
}));

import { jupyter_run_notebook } from "./nbgrader/api";
import {
  kernelRegistration,
  LOOKUP_VALID_MS,
  whyNotRunOnKernel,
} from "./remote-kernel-check";
import {
  checkVmSsh,
  listKernelVmAliases,
  listKernelVms,
  listRemoteKernelTargets,
} from "./remote-kernel-service";

const vms = jest.mocked(listKernelVms);
const aliases = jest.mocked(listKernelVmAliases);
const targets = jest.mocked(listRemoteKernelTargets);
const ssh = jest.mocked(checkVmSsh);

const vm = (changes: object = {}): any => ({
  id: "vm-1",
  name: "hs2",
  ssh_alias: "hs2",
  public_hostname: "vm-1.example.com",
  state: "ready",
  desired_state: "running",
  instance_generation: 1,
  ready_at: "2026-01-01T00:00:00Z",
  ...changes,
});
const never = () => new Promise<any>(() => {});
const why = async (kernel: string | undefined = "reflect-hs2") =>
  await whyNotRunOnKernel("project-1", kernel);
const asked = () =>
  [vms, aliases, targets, ssh].map((f) => f.mock.calls.length);

beforeEach(() => {
  jest.resetAllMocks();
  mockRunNotebook.mockResolvedValue("ran");
  vms.mockResolvedValue([vm()]);
  aliases.mockResolvedValue(new Map([["hs2", "vm1"]]));
  targets.mockResolvedValue([
    { name: "hs2", host: "hs2" },
    { name: "lab", host: "lab" },
  ] as any);
  ssh.mockResolvedValue("ok");
});

describe("code that is run without a notebook", () => {
  it("may go to a VM that is up and answers", async () => {
    expect(await why()).toBeUndefined();
    expect(ssh).toHaveBeenCalledWith("project-1", "hs2");
  });

  it("asks nothing for a kernel that isn't remote", async () => {
    for (const kernel of ["python3", "ir", "", undefined]) {
      expect(await whyNotRunOnKernel("project-1", kernel)).toBeUndefined();
    }
    expect(asked()).toEqual([0, 0, 0, 0]);
  });

  it("does not go to a VM that is not up, usable and reachable", async () => {
    const stopped = { state: "stopped", desired_state: "stopped" };
    for (const [change, message] of [
      [() => vms.mockResolvedValue([vm(stopped)]), "not running (stopped)"],
      [
        () => vms.mockResolvedValue([vm({ state: "starting" })]),
        "not running (starting)",
      ],
      [
        () => vms.mockResolvedValue([vm({ desired_state: "stopped" })]),
        "not running (stopping)",
      ],
      [() => vms.mockResolvedValue([]), "no longer available"],
      [
        () => aliases.mockResolvedValue(new Map([["hs2", "other"]])),
        "another VM of the same name",
      ],
      [
        () => vms.mockResolvedValue([vm({ project_access_state: "degraded" })]),
        "isn't working",
      ],
      [() => ssh.mockResolvedValue("unreachable"), "did not answer SSH"],
      [() => ssh.mockResolvedValue("host-key-changed"), "host key of hs2"],
    ] as const) {
      change();
      const said = await why();
      expect(said).toContain(message);
      expect(said).toContain("code did not run");
      vms.mockResolvedValue([vm()]);
      aliases.mockResolvedValue(new Map([["hs2", "vm1"]]));
      ssh.mockResolvedValue("ok");
    }
  });

  it("does not go to a VM that changed while it was asked over SSH", async () => {
    for (const change of [
      { id: "vm-2" },
      { state: "stopped", desired_state: "stopped" },
      { ready_at: "2026-01-02T00:00:00Z" },
      { instance_generation: 2 },
      { project_access_state: "degraded" },
    ]) {
      vms.mockResolvedValueOnce([vm()]).mockResolvedValueOnce([vm(change)]);
      if (change.id) {
        aliases
          .mockResolvedValueOnce(new Map([["hs2", "vm1"]]))
          .mockResolvedValueOnce(new Map([["hs2", "vm2"]]));
      }
      expect(await why()).toContain("could not be confirmed");
    }
    // nor if it can't be told whether it was started again
    for (const ready_at of [undefined, null, "?"]) {
      vms.mockResolvedValue([vm({ ready_at })]);
      expect(await why()).toContain("could not be confirmed");
    }
  });

  it("does not run if the VM can't be looked up, before or after", async () => {
    for (const f of [vms, aliases, targets]) {
      f.mockRejectedValueOnce(Error("offline"));
      expect(await why()).toContain("could not be looked up");
    }
    const known = await listKernelVms("project-1");
    vms.mockResolvedValueOnce(known).mockRejectedValueOnce(Error("offline"));
    const said = await why();
    expect(said).toContain("could not be looked up");
    expect(said).toContain("offline");
  });

  it("goes only by a lookup that is recent enough", async () => {
    jest.useFakeTimers();
    try {
      for (const [ms, may] of [
        [LOOKUP_VALID_MS - 1_000, true],
        [LOOKUP_VALID_MS + 1_000, false],
      ] as const) {
        const known = new Map([["hs2", "vm1"]]);
        aliases
          .mockResolvedValueOnce(known)
          .mockImplementationOnce(
            async () =>
              await new Promise((resolve) =>
                setTimeout(() => resolve(known), ms),
              ),
          );
        const said = why();
        await jest.advanceTimersByTimeAsync(30_000);
        if (may) expect(await said).toBeUndefined();
        else expect(await said).toContain("could not be looked up");
      }
      // an answer over SSH that takes long is no reason not to run
      ssh.mockImplementationOnce(
        async () =>
          await new Promise((resolve) =>
            setTimeout(() => resolve("ok"), LOOKUP_VALID_MS + 5_000),
          ),
      );
      const said = why();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await said).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it("may go to a host that isn't a managed VM, also if VMs can't be listed", async () => {
    expect(await why("reflect-lab")).toBeUndefined();
    expect(ssh).not.toHaveBeenCalled();
    vms.mockRejectedValue(Error("offline"));
    expect(await why("reflect-lab")).toBeUndefined();
    expect(await why("reflect-unknown")).toContain("could not be looked up");
    jest.useFakeTimers();
    try {
      vms.mockImplementation(never);
      const said = why("reflect-lab");
      await jest.advanceTimersByTimeAsync(LOOKUP_VALID_MS - 1_000);
      expect(await said).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
    // a project without managed VMs, whatever its reflect says
    aliases.mockResolvedValue(new Map());
    targets.mockRejectedValue(Error("too old"));
    expect(await why("reflect-lab")).toBeUndefined();
    // it isn't known which host it is
    aliases.mockResolvedValue(new Map([["hs2", "vm1"]]));
    expect(await why("reflect-lab")).toContain("too old");
    expect(ssh).not.toHaveBeenCalled();
  });

  it("does not run a kernel that the project doesn't list, if it has managed VMs", async () => {
    const said = await why("reflect-unknown");
    expect(said).toContain("doesn't know the host");
    expect(said).toContain("code did not run");
    expect(ssh).not.toHaveBeenCalled();
    // (controls)
    expect(await why("reflect-lab")).toBeUndefined();
    aliases.mockResolvedValue(new Map());
    expect(await why("reflect-unknown")).toBeUndefined();
  });

  it("gets an answer also if lookups hang", async () => {
    jest.useFakeTimers();
    try {
      aliases.mockImplementation(never);
      const said = why();
      await jest.advanceTimersByTimeAsync(LOOKUP_VALID_MS + 2_000);
      expect(await said).toContain("could not be looked up");
    } finally {
      jest.useRealTimers();
    }
  });
});

it("reads the kernels' registration again only if asked to, or if it failed", async () => {
  const read = async (again?: boolean) =>
    await kernelRegistration("project-2", { again }).targets.catch(() => "no");
  targets.mockRejectedValueOnce(Error("offline"));
  expect(await read()).toBe("no");
  expect(await read()).not.toBe("no");
  await read();
  expect(targets).toHaveBeenCalledTimes(2);
  await read(true);
  await read();
  expect(targets).toHaveBeenCalledTimes(3);
});

describe("running a whole notebook to grade it", () => {
  const opts = (kernel?: string) => ({
    path: "",
    ipynb: JSON.stringify({
      cells: [],
      metadata: kernel ? { kernelspec: { name: kernel } } : {},
    }),
    nbgrader: true,
  });

  it("is not sent to a VM that isn't up, and says why", async () => {
    vms.mockResolvedValue([vm({ state: "stopped", desired_state: "stopped" })]);
    await expect(
      jupyter_run_notebook("project-1", opts("reflect-hs2")),
    ).rejects.toThrow("not running (stopped)");
    expect(mockRunNotebook).not.toHaveBeenCalled();
    vms.mockResolvedValue([vm()]);
    expect(await jupyter_run_notebook("project-1", opts("reflect-hs2"))).toBe(
      "ran",
    );
  });

  it("asks nothing for other kernels, or a notebook that can't be read", async () => {
    const all = [opts("python3"), opts(), { ...opts(), ipynb: "{" }];
    for (const o of all) await jupyter_run_notebook("project-1", o);
    expect(mockRunNotebook.mock.calls.map(([o]) => o)).toEqual(all);
    expect(asked()).toEqual([0, 0, 0, 0]);
  });
});

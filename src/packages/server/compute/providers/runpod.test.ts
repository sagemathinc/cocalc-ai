/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedContainerVmBootstrapScript } from "./container-bootstrap";
import {
  runpodGpuMachineType,
  runpodHostCatalog,
  runpodMachines,
  runpodVolumeUsdPerGbHour,
  type RunpodCatalogData,
} from "./runpod-catalog";
import {
  RUNPOD_MANAGED_VM_IMAGE,
  runpodInstanceReplacementReason,
  runpodPodRequestFor,
  runpodPortsProblem,
  runpodVolumeObservation,
} from "./runpod";
import { managedVmReadinessCommand } from "../worker";
import { sshPortArgs, providerComputeSshPort } from "../provider";

const dc = (id: string, volumes = true) => ({
  id,
  networkVolumeTypes: volumes ? ["STANDARD"] : [],
  networkVolumePrice: volumes ? { standardPerGbMonth: 0.07 } : {},
  podDiskPrice: { containerDiskPerGbMonth: 0.1 },
});

const a4000 = (dataCenters: { id: string; availability: string }[]) => ({
  id: "NVIDIA RTX A4000",
  name: "RTX A4000",
  memory: 16,
  secure: true,
  price: { secure: 0.25 },
  maxCount: { secure: 2 },
  minVcpuCount: 8,
  minRam: 31,
  dataCenters: dataCenters as any,
});

const data: RunpodCatalogData = {
  gpus: {
    1: [
      a4000([
        { id: "EU-RO-1", availability: "LOW" },
        { id: "US-WA-1", availability: "NONE" },
        // no network volumes there: a VM's /home could not live there
        { id: "EU-SE-1", availability: "HIGH" },
      ]),
    ],
    2: [a4000([{ id: "EU-RO-1", availability: "LOW" }])],
    // RunPod's maximum for this GPU is 2
    4: [a4000([{ id: "EU-RO-1", availability: "LOW" }])],
    8: [],
  },
  cpus: [
    {
      id: "cpu3c",
      name: "Compute-Optimized",
      vcpu: { min: 2, max: 8 },
      ramGbPerVcpu: 2,
      maxContainerDiskGbPerVcpu: 10,
      price: { securePerVcpu: 0.04 } as any,
      dataCenters: [{ id: "US-WA-1", availability: "MEDIUM" }] as any,
    },
  ],
  dataCenters: [dc("EU-RO-1"), dc("US-WA-1"), dc("EU-SE-1", false)],
};

describe("the RunPod machines CoCalc offers", () => {
  const machines = runpodMachines(data);
  const named = (name: string, region: string) =>
    machines.find((m) => m.name === name && m.region === region);

  it("offers GPU pods only where network volumes exist, up to RunPod's maximum count", () => {
    expect(named("rtx-a4000-x1", "EU-RO-1")).toBeDefined();
    expect(named("rtx-a4000-x2", "EU-RO-1")).toBeDefined();
    expect(named("rtx-a4000-x1", "EU-SE-1")).toBeUndefined();
    expect(named("rtx-a4000-x4", "EU-RO-1")).toBeUndefined();
  });

  it("prices a GPU pod per GPU plus its container disk, and records what a create needs", () => {
    const m = named("rtx-a4000-x2", "EU-RO-1")!;
    const disk = (0.1 * 40) / 730;
    expect(m.instance_usd_per_hour).toBeCloseTo(0.5);
    expect(m.disk_usd_per_hour).toBeCloseTo(disk);
    expect(m.usd_per_hour).toBeCloseTo(0.5 + disk);
    expect(m).toMatchObject({
      gpu_type: "RTX A4000",
      gpu_count: 2,
      gpu_memory_gb: 16,
      disk_gb: 40,
      stock: "LOW",
      in_stock: true,
      runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 2 },
    });
    expect(named("rtx-a4000-x1", "US-WA-1")).toMatchObject({
      stock: "NONE",
      in_stock: false,
    });
  });

  it("offers CPU pods with enough memory and room for the container disk", () => {
    // 2 vCPU: 4 GB RAM and a 20 GB disk cap: not offered; 4 vCPU: 8 GB but
    // a 40 GB disk only from 4 vCPU at 10 GB each
    expect(named("cpu3c-2vcpu", "US-WA-1")).toBeUndefined();
    const m = named("cpu3c-4vcpu", "US-WA-1")!;
    expect(m).toMatchObject({
      cpu: 4,
      ram_gb: 8,
      gpu_count: 0,
      gpu_type: null,
      runpod: { cpu_id: "cpu3c", vcpu: 4 },
    });
    expect(m.instance_usd_per_hour).toBeCloseTo(0.16);
    expect(named("cpu3c-8vcpu", "US-WA-1")).toBeDefined();
  });

  it("prices network volumes per GB-hour, and the client catalog with the surcharge", () => {
    expect(runpodVolumeUsdPerGbHour(data, "EU-RO-1")).toBeCloseTo(0.07 / 730);
    expect(runpodVolumeUsdPerGbHour(data, "EU-SE-1")).toBeUndefined();
    const catalog = runpodHostCatalog(machines, 0.1, 0.07 / 730);
    const payload = catalog.entries.find((e) => e.kind === "machines")!.payload;
    const m = payload.find(
      (x: any) => x.name === "rtx-a4000-x1" && x.region === "EU-RO-1",
    );
    expect(m.customer_usd_per_hour).toBeCloseTo(m.usd_per_hour * 1.1);
    expect(
      catalog.entries.find((e) => e.kind === "volume_price")!.payload
        .customer_usd_per_gb_hour,
    ).toBeCloseTo((0.07 / 730) * 1.1);
  });

  it("names machines by GPU and count", () => {
    expect(runpodGpuMachineType("NVIDIA RTX 2000 Ada Generation", 1)).toBe(
      "rtx-2000-ada-generation-x1",
    );
    expect(runpodGpuMachineType("NVIDIA H100 80GB HBM3", 8)).toBe(
      "h100-80gb-hbm3-x8",
    );
  });
});

describe("the RunPod adapter", () => {
  it("allows a pod to publish only SSH", () => {
    expect(runpodPortsProblem(["22/tcp"])).toBeUndefined();
    expect(runpodPortsProblem([])).toBeUndefined();
    expect(runpodPortsProblem(["22/tcp", "8888/http"])).toBe(
      "unexpected published port 8888/http",
    );
  });

  it("asks for the machine's GPUs (or vCPUs), the managed image and the /home volume", () => {
    expect(
      runpodPodRequestFor({
        machine: { runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 2 } },
        homeVolumeId: "vol1",
        startupScript: "echo",
      }),
    ).toEqual({
      gpu: { id: "NVIDIA RTX A4000", count: 2 },
      image: RUNPOD_MANAGED_VM_IMAGE,
      container_disk_gb: 40,
      home_volume_id: "vol1",
      startup_script: "echo",
    });
    expect(
      runpodPodRequestFor({
        machine: { runpod: { cpu_id: "cpu3c", vcpu: 4 } },
        homeVolumeId: "vol1",
        startupScript: "echo",
      }).cpu,
    ).toEqual({ id: "cpu3c", vcpuCount: 4 });
  });

  it("replaces a pod whose machine changed while stopped, or that exited", () => {
    const machine = { runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 1 } };
    const running = {
      metadata: {
        runpod_status: "RUNNING",
        runpod_machine: { gpu_id: "NVIDIA RTX A4000", gpu_count: 1 },
      },
    };
    expect(runpodInstanceReplacementReason(machine, running)).toBeUndefined();
    expect(
      runpodInstanceReplacementReason(
        { runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 2 } },
        running,
      ),
    ).toBe("machine_type");
    expect(
      runpodInstanceReplacementReason(machine, {
        metadata: { ...running.metadata, runpod_status: "EXITED" },
      }),
    ).toBe("stopped_instance");
  });

  it("reports a volume as in use by the pods that mount it", () => {
    const volume = { id: "v1", name: "n", size: 10, dataCenter: "EU-RO-1" };
    expect(runpodVolumeObservation(volume)).toEqual({
      id: "v1",
      name: "n",
      size_gb: 10,
      status: "available",
      users: [],
    });
    expect(runpodVolumeObservation(volume, ["pod1"]).status).toBe("in-use");
  });
});

describe("the container bootstrap (a pod's entrypoint)", () => {
  const keys = Buffer.from(
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC0 controller\n",
  ).toString("base64");
  const script = managedContainerVmBootstrapScript({
    encodedKeys: keys,
    bootstrapRevision: 7,
  });

  it("is valid bash that ends by running sshd in the foreground", () => {
    const dir = mkdtempSync(join(tmpdir(), "cocalc-container-bootstrap-"));
    const path = join(dir, "bootstrap.sh");
    writeFileSync(path, script);
    execFileSync("bash", ["-n", path]);
    expect(script.trimEnd().split("\n").pop()).toBe(
      "exec /usr/sbin/sshd -D -e",
    );
  });

  it("carries only public keys, and replaces (never merges) the user's authorized_keys", () => {
    expect(script).toContain(keys);
    expect(script).not.toMatch(/PRIVATE KEY|api[_-]?key|token|password=/i);
    expect(script).toContain(
      "runuser -u user -- tee /home/user/.ssh/authorized_keys",
    );
    expect(script).not.toContain(">> /home/user/.ssh/authorized_keys");
  });

  it("locks sshd down to the user's keys, without modes the volume can't enforce", () => {
    for (const line of [
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitRootLogin no",
      "AllowUsers user",
      "StrictModes no",
    ]) {
      expect(script).toContain(line);
    }
    expect(script).toContain("/usr/sbin/sshd -t");
  });

  it("restores the saved SSH host key even though the volume reports it as world-readable", () => {
    // the host-key block of the script, run against temporary directories
    const start = script.indexOf(
      "saved=/home/user/.cocalc-managed-vm/ssh-host-keys",
    );
    const end = script.indexOf("# sshd:");
    expect(start).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "cocalc-host-keys-"));
    const saved = join(dir, "saved");
    const etc = join(dir, "etc-ssh");
    execFileSync("mkdir", ["-p", saved, etc]);
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(saved, "ssh_host_ed25519_key"),
    ]);
    // as on RunPod's volume
    execFileSync("chmod", ["0666", join(saved, "ssh_host_ed25519_key")]);
    const block = script
      .slice(start, end)
      .replace(
        "saved=/home/user/.cocalc-managed-vm/ssh-host-keys",
        `saved=${saved}`,
      )
      .replaceAll("/etc/ssh/", `${etc}/`)
      .replace("ssh-keygen -A", "false")
      .replaceAll("runuser -u user -- ", "");
    const out = execFileSync("bash", [
      "-c",
      `set -euo pipefail\n${block}\necho restored=$restored`,
    ]).toString();
    expect(out).toContain("restored=yes");
    // the very same key, not a new one
    execFileSync("chmod", ["0600", join(saved, "ssh_host_ed25519_key")]);
    const savedPub = execFileSync("ssh-keygen", [
      "-y",
      "-f",
      join(saved, "ssh_host_ed25519_key"),
    ])
      .toString()
      .trim();
    const installedPub = readFileSync(
      join(etc, "ssh_host_ed25519_key.pub"),
      "utf8",
    ).trim();
    expect(installedPub).toBe(savedPub);
  });

  it("(control) ssh-keygen does refuse a world-readable private key", () => {
    const dir = mkdtempSync(join(tmpdir(), "cocalc-host-keys-"));
    const key = join(dir, "k");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    execFileSync("chmod", ["0666", key]);
    expect(() =>
      execFileSync("ssh-keygen", ["-y", "-f", key], { stdio: "ignore" }),
    ).toThrow();
  });

  it("keeps package caches off the network volume and lets Jupyter write there", () => {
    // live on RunPod: uv's cache filled a 10 GB /home, and Jupyter refused
    // to start a kernel because the volume can't make files 0600
    expect(script).toContain(
      "SetEnv UV_CACHE_DIR=/var/cache/cocalc-user/uv PIP_CACHE_DIR=/var/cache/cocalc-user/pip JUPYTER_ALLOW_INSECURE_WRITES=1",
    );
    expect(script).toContain(
      "install -d -m 0755 -o user -g user /var/cache/cocalc-user",
    );
  });

  it("creates /home/user as the user (root may not chown on the volume) and keeps the host keys there", () => {
    expect(script).toContain("runuser -u user -- mkdir /home/user");
    expect(script).toContain("mountpoint -q /home");
    expect(script).toContain(
      "saved=/home/user/.cocalc-managed-vm/ssh-host-keys",
    );
    expect(script).toContain(
      "printf '%s\\n' '7' >/var/lib/cocalc-managed-vm/bootstrap-ready",
    );
  });

  it("refuses anything but base64 keys and a plain revision", () => {
    expect(() =>
      managedContainerVmBootstrapScript({
        encodedKeys: "a'; rm -rf /",
        bootstrapRevision: 1,
      }),
    ).toThrow("base64");
    expect(() =>
      managedContainerVmBootstrapScript({
        encodedKeys: keys,
        bootstrapRevision: "1'; reboot",
      }),
    ).toThrow("revision");
  });
});

describe("SSH to a VM whose provider maps port 22 elsewhere", () => {
  it("passes -p only for a port other than 22", () => {
    expect(sshPortArgs(31022)).toEqual(["-p", "31022"]);
    expect(sshPortArgs(22)).toEqual([]);
    expect(sshPortArgs(undefined)).toEqual([]);
    expect(sshPortArgs(0)).toEqual([]);
    expect(providerComputeSshPort({ public_ssh_port: 31022 })).toBe(31022);
    expect(providerComputeSshPort({ public_ssh_port: null })).toBe(22);
    expect(providerComputeSshPort({ public_ssh_port: 70000 })).toBe(22);
  });

  it("checks a provider-mounted /home is mounted, and not a device", () => {
    const vm: any = {
      operating_system: "linux",
      bootstrap_revision: 3,
      observed_bootstrap_revision: 2,
    };
    expect(managedVmReadinessCommand(vm, undefined, true)).toContain(
      "mountpoint -q /home",
    );
    expect(managedVmReadinessCommand(vm)).not.toContain("mountpoint");
  });
});

describe("the RunPod image", () => {
  it("is pinned by digest, and is the image runpod-image.json records", () => {
    // a tag can be re-pushed with other packages; a digest can't
    expect(RUNPOD_MANAGED_VM_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
    const record = JSON.parse(
      readFileSync(join(__dirname, "runpod-image.json"), "utf8"),
    );
    expect(record.image).toBe(RUNPOD_MANAGED_VM_IMAGE);
    expect(record.python.path).toBe("/usr/bin/python3");
  });
});

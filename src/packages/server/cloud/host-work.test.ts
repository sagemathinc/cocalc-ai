import { setHostDesiredState } from "@cocalc/server/hosts/desired-state";
import { randomUUID } from "node:crypto";
import { upsertProjectHost } from "@cocalc/database/postgres/project-hosts";
import {
  ensureProjectHostRuntimeDeploymentsSchema,
  listProjectHostRuntimeDeployments,
  setProjectHostRuntimeDeployments,
} from "@cocalc/database/postgres/project-host-runtime-deployments";
import { after, before, getPool } from "@cocalc/server/test";

const provisionIfNeededMock = jest.fn();
const buildHostSpecMock = jest.fn();
const getProviderContextMock = jest.fn();
const buildCloudInitStartupScriptMock = jest.fn();
const resolveLaunchpadBootstrapUrlMock = jest.fn();
const createProjectHostBootstrapTokenMock = jest.fn();
const restoreProjectHostTokensForRestartMock = jest.fn();
const getServerSettingsMock = jest.fn();
const getRoutedHostControlClientMock = jest.fn();
const maybeAutoGrowHostDiskForReservationFailureMock = jest.fn();
const removeHostSshKnownHostAliasMock = jest.fn();
const migrateHostPublicRouteInternalMock = jest.fn();

jest.mock("./host-util", () => ({
  buildHostSpec: (...args: any[]) => buildHostSpecMock(...args),
  provisionIfNeeded: (...args: any[]) => provisionIfNeededMock(...args),
}));

jest.mock("./provider-context", () => ({
  getProviderContext: (...args: any[]) => getProviderContextMock(...args),
}));

jest.mock("./bootstrap-host", () => ({
  buildCloudInitStartupScript: (...args: any[]) =>
    buildCloudInitStartupScriptMock(...args),
  handleBootstrap: jest.fn(),
}));

jest.mock("@cocalc/server/launchpad/bootstrap-url", () => ({
  resolveLaunchpadBootstrapUrl: (...args: any[]) =>
    resolveLaunchpadBootstrapUrlMock(...args),
}));

jest.mock("@cocalc/server/project-host/bootstrap-token", () => ({
  createProjectHostBootstrapToken: (...args: any[]) =>
    createProjectHostBootstrapTokenMock(...args),
  revokeProjectHostTokensForHost: jest.fn(),
  restoreProjectHostTokensForRestart: (...args: any[]) =>
    restoreProjectHostTokensForRestartMock(...args),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: (...args: any[]) => getServerSettingsMock(...args),
}));

jest.mock("@cocalc/server/project-host/client", () => ({
  getRoutedHostControlClient: (...args: any[]) =>
    getRoutedHostControlClientMock(...args),
}));

jest.mock("@cocalc/server/project-host/auto-grow", () => ({
  maybeAutoGrowHostDiskForReservationFailure: (...args: any[]) =>
    maybeAutoGrowHostDiskForReservationFailureMock(...args),
}));

jest.mock("./host-ssh-known-hosts", () => ({
  removeHostSshKnownHostAlias: (...args: any[]) =>
    removeHostSshKnownHostAliasMock(...args),
}));

jest.mock("./public-route", () => {
  const actual = jest.requireActual("./public-route");
  return {
    ...actual,
    migrateHostPublicRouteInternal: (...args: any[]) =>
      migrateHostPublicRouteInternalMock(...args),
  };
});

const loadGcpZoneMachineTypesMock = jest.fn(async (): Promise<any[]> => []);
const loadGcpCatalogPricesMock = jest.fn(async (): Promise<any> => undefined);
const adminAlertMock = jest.fn(async () => undefined);

jest.mock("./fallback-ladder-runtime", () => ({
  loadGcpZoneMachineTypes: (...args: any[]) =>
    (loadGcpZoneMachineTypesMock as any)(...args),
  loadGcpCatalogPrices: (...args: any[]) =>
    (loadGcpCatalogPricesMock as any)(...args),
  injectedStartFault: () => undefined,
}));

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: (...args: any[]) => (adminAlertMock as any)(...args),
}));

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);

afterAll(after);

beforeEach(async () => {
  jest.clearAllMocks();
  await getPool().query("DELETE FROM cloud_vm_log");
  await getPool().query("DELETE FROM cloud_vm_work");
  await getPool().query(
    "DELETE FROM rootfs_images WHERE image_id LIKE 'test-prepull-%'",
  );
  await ensureProjectHostRuntimeDeploymentsSchema();
  await getPool().query("DELETE FROM project_host_runtime_deployments");
  await getPool().query("DELETE FROM project_hosts");
  buildCloudInitStartupScriptMock.mockResolvedValue("#!/bin/bash\necho ok\n");
  resolveLaunchpadBootstrapUrlMock.mockResolvedValue({
    baseUrl: "https://dev.example.test",
  });
  createProjectHostBootstrapTokenMock.mockResolvedValue({
    token: "bootstrap-token",
  });
  restoreProjectHostTokensForRestartMock.mockResolvedValue({
    restored: [],
  });
  getServerSettingsMock.mockResolvedValue({
    dns: "launchpad.example.test",
  });
  getRoutedHostControlClientMock.mockResolvedValue({
    pullRootfsImage: jest.fn(async () => ({})),
  });
  maybeAutoGrowHostDiskForReservationFailureMock.mockResolvedValue({
    grown: false,
    reason: "not a reservation failure",
  });
  removeHostSshKnownHostAliasMock.mockResolvedValue(undefined);
  migrateHostPublicRouteInternalMock.mockResolvedValue({
    mode: "cloudflare-proxy",
  });
  buildHostSpecMock.mockImplementation(async (row) => ({
    name: row.id,
    region: row.region,
    pricing_model: row.metadata?.effective_pricing_model,
    metadata: {
      machine_type: row.metadata?.machine?.machine_type,
    },
  }));
  getProviderContextMock.mockResolvedValue({
    entry: {
      provider: {
        deleteHost: jest.fn(async () => undefined),
      },
    },
    creds: {},
  });
});

describe("cloud host start failures", () => {
  it("detaches a stopped persistent Nebius host while preserving data disks", async () => {
    const hostId = "4fe12fef-b8ad-4c17-a989-ed24f8f9da19";
    const deleteHost = jest.fn(async () => undefined);
    const stopHost = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        capabilities: { supportsStop: true },
        provider: { deleteHost, stopHost },
      },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Stopped Nebius host",
      region: "eu-north1",
      status: "stopping",
      public_url: "https://host.example.test",
      internal_url: "https://host.example.test",
      ssh_server: "192.0.2.10:2222",
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "nebius",
          machine_type: "1gpu-8vcpu-32gb",
          disk_gb: 186,
          disk_type: "ssd_io_m3",
          shared_disk_gb: 372,
          shared_disk_type: "ssd_io_m3",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "nebius",
          instance_id: "computeinstance-host",
          public_ip: "192.0.2.10",
          metadata: {
            diskIds: {
              boot: "computedisk-boot",
              data: "computedisk-data",
              scratch: "computedisk-scratch",
            },
            shared_disk_name: "host-scratch",
          },
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.stop({
      id: "stop-nebius-detach-1",
      vm_id: hostId,
      action: "stop",
      payload: { provider: "nebius" },
    } as any);

    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "computeinstance-host" }),
      {},
      { preserveDataDisk: true },
    );
    expect(stopHost).not.toHaveBeenCalled();
    expect(removeHostSshKnownHostAliasMock).toHaveBeenCalledWith({
      host_id: hostId,
      reason: "stop",
    });
    const { rows } = await getPool().query(
      `SELECT status, public_url, internal_url, ssh_server, metadata
         FROM project_hosts WHERE id=$1`,
      [hostId],
    );
    expect(rows[0]).toMatchObject({
      status: "off",
      public_url: null,
      internal_url: null,
      ssh_server: null,
    });
    expect(rows[0].metadata.runtime).toBeUndefined();
    expect(rows[0].metadata.machine.metadata).toMatchObject({
      data_disk_id: "computedisk-data",
      shared_disk_id: "computedisk-scratch",
      shared_disk_name: "host-scratch",
    });
  });

  it("uses provider stop when a Nebius data disk cannot be proven", async () => {
    const hostId = "b37b81d9-b411-4134-8576-3feb5a440289";
    const deleteHost = jest.fn(async () => undefined);
    const stopHost = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        capabilities: { supportsStop: true },
        provider: {
          deleteHost,
          stopHost,
          getStatus: jest.fn(async () => "off"),
        },
      },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Legacy Nebius host",
      region: "eu-north1",
      status: "stopping",
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "nebius",
          machine_type: "1gpu-8vcpu-32gb",
          disk_gb: 186,
          disk_type: "ssd_io_m3",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "nebius",
          instance_id: "computeinstance-legacy",
          metadata: { diskIds: { boot: "computedisk-boot" } },
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.stop({
      id: "stop-nebius-safe-fallback-1",
      vm_id: hostId,
      action: "stop",
      payload: { provider: "nebius" },
    } as any);

    expect(stopHost).toHaveBeenCalled();
    expect(deleteHost).not.toHaveBeenCalled();
    const { rows } = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows[0].status).toBe("off");
    expect(rows[0].metadata.runtime.instance_id).toBe("computeinstance-legacy");
  });

  it("does not resurrect stale runtime metadata after reprovision start fails", async () => {
    const hostId = "2058bae4-d049-40b9-88ba-187a7091da55";
    const quotaError = new Error(
      "QUOTA_EXCEEDED: Quota 'CPUS_PER_VM_FAMILY' exceeded.",
    );
    provisionIfNeededMock.mockRejectedValue(quotaError);

    await upsertProjectHost({
      id: hostId,
      name: "Quota host",
      region: "us-west1",
      status: "starting",
      public_url: "http://136.109.220.184",
      internal_url: "http://136.109.220.184",
      metadata: {
        owner: "acct-owner",
        size: "c3d-highcpu-8",
        machine: {
          cloud: "gcp",
          zone: "us-west1-a",
          machine_type: "c3d-highcpu-8",
          disk_gb: 100,
          disk_type: "ssd",
          storage_mode: "persistent",
          metadata: {
            data_disk_name: `cocalc-host-${hostId}-data`,
          },
        },
        runtime: {
          provider: "gcp",
          zone: "us-west1-a",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "136.109.220.184",
        },
        metrics: {
          current: {
            cpu_percent: 13.4,
            collected_at: "2026-04-06T17:44:33.270Z",
          },
        },
        bootstrap: {
          status: "queued",
          message: "Waiting for cloud host bootstrap",
          updated_at: "2026-04-06T17:48:30.904Z",
        },
        reprovision_required: true,
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await expect(
      cloudHostHandlers.start({
        id: "work-1",
        vm_id: hostId,
        action: "start",
        payload: { provider: "gcp" },
      } as any),
    ).rejects.toThrow(/QUOTA_EXCEEDED/);

    const { rows } = await getPool().query(
      "SELECT status, public_url, internal_url, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("off");
    expect(rows[0].public_url).toBeNull();
    expect(rows[0].internal_url).toBeNull();
    expect(rows[0].metadata.runtime).toBeUndefined();
    expect(rows[0].metadata.dns).toBeUndefined();
    expect(rows[0].metadata.cloudflare_tunnel).toBeUndefined();
    expect(rows[0].metadata.reprovision_required).toBe(true);
    expect(rows[0].metadata.bootstrap).toMatchObject({
      status: "error",
      message: expect.stringContaining("QUOTA_EXCEEDED"),
    });
    expect(rows[0].metadata.metrics?.current).toBeUndefined();
    expect(rows[0].metadata.last_error).toContain("QUOTA_EXCEEDED");
    expect(removeHostSshKnownHostAliasMock).toHaveBeenCalledWith({
      host_id: hostId,
      reason: "reprovision",
    });
    expect(removeHostSshKnownHostAliasMock).toHaveBeenCalledWith({
      host_id: hostId,
      reason: "provision",
    });
  });

  it("clears host-scoped runtime deployment overrides when a host is deprovisioned", async () => {
    const hostId = "8fca1cf0-a399-4d31-9231-6c681cc202d1";
    await upsertProjectHost({
      id: hostId,
      name: "Delete host",
      region: "us-west1",
      status: "deprovisioning",
      public_url: "https://host.example.test",
      internal_url: "http://10.0.0.2:9002",
      ssh_server: "136.109.220.184:2222",
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "gcp",
          zone: "us-west1-a",
          machine_type: "n2-standard-4",
          disk_gb: 100,
          disk_type: "ssd",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west1-a",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "136.109.220.184",
        },
        runtime_deployments: {
          last_known_good_versions: { "project-host": "bundle-v1" },
        },
      },
    });
    await setProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id: hostId,
      requested_by: "test",
      deployments: [
        {
          target_type: "artifact",
          target: "project-bundle",
          desired_version: "bundle-v1",
        },
      ],
      replace: true,
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.delete({
      id: "work-delete-1",
      vm_id: hostId,
      action: "delete",
      payload: { provider: "gcp" },
    } as any);

    const deployments = await listProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id: hostId,
    });
    expect(deployments).toEqual([]);

    const { rows } = await getPool().query(
      "SELECT status, ssh_server, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows[0].status).toBe("deprovisioned");
    expect(rows[0].ssh_server).toBeNull();
    expect(rows[0].metadata.runtime_deployments).toBeUndefined();
    expect(removeHostSshKnownHostAliasMock).toHaveBeenCalledWith({
      host_id: hostId,
      reason: "delete",
    });
  });

  it("clears Nebius preserved disk ids when a host is fully deprovisioned", async () => {
    const hostId = "bc4e18d4-b12c-4034-a3ee-e1256a2b1875";
    const deleteHost = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
        },
      },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Nebius delete host",
      region: "us-central1",
      status: "deprovisioning",
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "nebius",
          machine_type: "1gpu-24vcpu-218gb",
          disk_gb: 186,
          disk_type: "ssd_io_m3",
          storage_mode: "persistent",
          metadata: {
            cpu: 24,
            ram_gb: 218,
            data_disk_id: "computedisk-data",
            shared_disk_id: "computedisk-scratch",
            shared_disk_name: "scratch-name",
          },
        },
        runtime: {
          provider: "nebius",
          instance_id: "computeinstance-host",
          metadata: {
            diskIds: {
              boot: "computedisk-boot",
              data: "computedisk-data",
              scratch: "computedisk-scratch",
            },
          },
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.delete({
      id: "work-delete-nebius-1",
      vm_id: hostId,
      action: "delete",
      payload: { provider: "nebius" },
    } as any);

    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "computeinstance-host" }),
      {},
    );
    const { rows } = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows[0].status).toBe("deprovisioned");
    expect(rows[0].metadata.machine.metadata.data_disk_id).toBeUndefined();
    expect(rows[0].metadata.machine.metadata.shared_disk_id).toBeUndefined();
    expect(rows[0].metadata.machine.metadata.shared_disk_name).toBeUndefined();
  });

  it("does not mark a spot host running when refresh_runtime sees TERMINATED with stale IP metadata", async () => {
    const hostId = "0ca1f2bc-43e4-48d1-82e8-2f96a76f8f94";
    const getInstance = jest.fn(async () => ({
      instance_id: `cocalc-host-${hostId}`,
      name: `cocalc-host-${hostId}`,
      status: "TERMINATED",
      public_ip: "34.106.236.179",
      private_ip: "10.180.0.16",
      internal_hostname: `cocalc-host-${hostId}.internal`,
    }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
          mapStatus: (status?: string) =>
            status === "TERMINATED" ? "off" : undefined,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Spot host",
      region: "us-west3",
      status: "starting",
      public_url: "https://host.example.test",
      internal_url: "http://10.180.0.16:9002",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_state: "running",
        interruption_restore_policy: "immediate",
        last_action: "start",
        last_action_status: "success",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west3-b",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "34.106.236.179",
          private_ip: "10.180.0.16",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.refresh_runtime({
      id: "work-refresh-1",
      vm_id: hostId,
      action: "refresh_runtime",
      payload: { provider: "gcp", force: true, attempt: 0 },
    } as any);

    const hostRows = await getPool().query(
      "SELECT status, last_seen, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("off");
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].metadata.runtime.provider_status).toBe(
      "TERMINATED",
    );

    const workRows = await getPool().query(
      "SELECT action, state, payload FROM cloud_vm_work WHERE vm_id=$1 ORDER BY created_at",
      [hostId],
    );
    expect(workRows.rows.map((row) => row.action)).toContain("start");
    expect(
      workRows.rows.find((row) => row.action === "start")?.payload,
    ).toMatchObject({
      source: "refresh_runtime",
      reason: "provider-status:TERMINATED",
    });
  });

  it("stops refresh_runtime retries when the provider instance is missing", async () => {
    const hostId = "8f4b30a3-5387-4e04-8932-5980c648ef71";
    const getInstance = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Missing Nebius host",
      region: "eu-north1",
      status: "starting",
      last_seen: new Date(),
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "nebius",
          machine_type: "1gpu-8vcpu-32gb",
        },
        runtime: {
          provider: "nebius",
          instance_id: "computeinstance-missing",
          public_ip: "192.0.2.20",
          private_ip: "10.0.0.20",
          internal_hostname: "missing.internal",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.refresh_runtime({
      id: "work-refresh-missing",
      vm_id: hostId,
      action: "refresh_runtime",
      payload: { provider: "nebius", force: true, attempt: 0 },
    } as any);

    expect(getInstance).toHaveBeenCalledTimes(1);
    const hostRows = await getPool().query(
      "SELECT last_seen, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].metadata.runtime).toMatchObject({
      instance_id: "computeinstance-missing",
      provider_status: "missing",
    });
    expect(hostRows.rows[0].metadata.runtime.public_ip).toBeUndefined();
    expect(hostRows.rows[0].metadata.runtime.private_ip).toBeUndefined();
    expect(hostRows.rows[0].metadata.runtime.internal_hostname).toBeUndefined();

    const workRows = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(workRows.rows).toEqual([]);
  });

  it("passes queued refresh_runtime payload through to force observation", async () => {
    const hostId = "d8d2ca6f-563d-473d-a01d-2b4a7e8bdd89";
    const getInstance = jest.fn(async () => ({
      instance_id: `cocalc-host-${hostId}`,
      name: `cocalc-host-${hostId}`,
      status: "TERMINATED",
      public_ip: null,
      private_ip: "10.180.0.23",
      internal_hostname: `cocalc-host-${hostId}.internal`,
    }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
          mapStatus: (status?: string) =>
            status === "TERMINATED" ? "off" : undefined,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Forced refresh host",
      region: "us-west3",
      status: "running",
      public_url: "https://host.example.test",
      internal_url: "http://cocalc-host.internal:9002",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_state: "running",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west3-b",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "34.106.236.179",
          private_ip: "10.180.0.23",
          internal_hostname: `cocalc-host-${hostId}.internal`,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.refresh_runtime({
      id: "work-refresh-2",
      vm_id: hostId,
      action: "refresh_runtime",
      payload: { provider: "gcp", force: true, attempt: 7 },
    } as any);

    expect(getInstance).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT status, last_seen, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("off");
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].metadata.runtime.provider_status).toBe(
      "TERMINATED",
    );
  });

  it("refreshes the GCP ssh endpoint when the public address changes", async () => {
    const hostId = "e8d2ca6f-563d-473d-a01d-2b4a7e8bdd90";
    const getInstance = jest.fn(async () => ({
      instance_id: `cocalc-host-${hostId}`,
      name: `cocalc-host-${hostId}`,
      status: "RUNNING",
      public_ip: "34.106.236.180",
      private_ip: "10.180.0.24",
      internal_hostname: `cocalc-host-${hostId}.internal`,
    }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
          mapStatus: () => "running",
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Rotated address host",
      region: "us-west3",
      status: "running",
      public_url: "https://host.example.test",
      internal_url: "http://cocalc-host.internal:9002",
      ssh_server: "34.106.236.179:2222",
      metadata: {
        owner: "acct-owner",
        public_route: {
          desired_mode: "cloudflare-proxy",
          active_mode: "cloudflare-proxy",
          status: "active",
        },
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west3-b",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "34.106.236.179",
          private_ip: "10.180.0.23",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.refresh_runtime({
      id: "work-refresh-ip-rotation",
      vm_id: hostId,
      action: "refresh_runtime",
      payload: { provider: "gcp", force: true, attempt: 0 },
    } as any);

    const { rows } = await getPool().query(
      "SELECT ssh_server, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows[0].metadata.runtime.public_ip).toBe("34.106.236.180");
    expect(rows[0].ssh_server).toBe("34.106.236.180:2222");
  });

  it("refreshes a restarted GCP host address before readiness verification", async () => {
    const hostId = "f8d2ca6f-563d-473d-a01d-2b4a7e8bdd91";
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    const getInstance = jest.fn(async () => ({
      instance_id: `cocalc-host-${hostId}`,
      name: `cocalc-host-${hostId}`,
      status: "RUNNING",
      public_ip: "34.106.236.181",
      private_ip: "10.180.0.25",
      internal_hostname: `cocalc-host-${hostId}.internal`,
    }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          getStatus,
          getInstance,
          mapStatus: () => "running",
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Restarted address host",
      region: "us-west3",
      status: "off",
      public_url: "https://host.example.test",
      internal_url: "http://cocalc-host.internal:9002",
      ssh_server: "34.106.236.180:2222",
      metadata: {
        owner: "acct-owner",
        desired_state: "running",
        interruption_restore_policy: "none",
        public_route: {
          desired_mode: "cloudflare-proxy",
          active_mode: "cloudflare-proxy",
          status: "active",
        },
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west3-b",
          instance_id: `cocalc-host-${hostId}`,
          public_ip: "34.106.236.180",
          private_ip: "10.180.0.24",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "work-start-ip-rotation",
      vm_id: hostId,
      action: "start",
      payload: { provider: "gcp" },
    } as any);

    expect(startHost).toHaveBeenCalled();
    expect(getInstance).toHaveBeenCalled();
    const { rows } = await getPool().query(
      "SELECT ssh_server, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(rows[0].metadata.runtime.public_ip).toBe("34.106.236.181");
    expect(rows[0].ssh_server).toBe("34.106.236.181:2222");
    const workRows = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1 ORDER BY action",
      [hostId],
    );
    expect(workRows.rows).toEqual([{ action: "verify_host_ready" }]);
  });

  it("reschedules verify_host_ready while the current check is in progress", async () => {
    const hostId = "d848a2ca-5f63-4473-b01d-2b4a7e8bdd90";
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const deadlineAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await upsertProjectHost({
      id: hostId,
      name: "Verify retry host",
      region: "us-west3",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        spot_recovery_state: {
          phase: "returning_to_spot",
          outage_started_at: "2026-05-04T03:00:00.000Z",
          verification_started_at: startedAt,
          verification_deadline_at: deadlineAt,
        },
      },
    });
    await getPool().query(
      `
        INSERT INTO cloud_vm_work (id, vm_id, action, payload, state)
        VALUES ($1, $2, 'verify_host_ready', $3, 'in_progress')
      `,
      [
        "1f96f8b2-1a69-4e88-95a8-69c1d8f5e3b7",
        hostId,
        {
          provider: "gcp",
          started_at: startedAt,
          deadline_at: deadlineAt,
        },
      ],
    );

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "1f96f8b2-1a69-4e88-95a8-69c1d8f5e3b7",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: startedAt,
        deadline_at: deadlineAt,
      },
    } as any);

    const workRows = await getPool().query(
      `
        SELECT state, action
        FROM cloud_vm_work
        WHERE vm_id=$1
        ORDER BY created_at, id
      `,
      [hostId],
    );
    expect(workRows.rows.map((row) => row.state).sort()).toEqual([
      "in_progress",
      "queued",
    ]);
    expect(workRows.rows.map((row) => row.action)).toEqual([
      "verify_host_ready",
      "verify_host_ready",
    ]);
  });

  it("does not restart a Spot host that was stopped on purpose during verification", async () => {
    // Staging: an admin stop right after a start was read as a Spot
    // interruption, and recovery started the host again.
    const hostId = "5c0d6a1e-7a2b-4c3d-8e9f-0a1b2c3d4e5f";
    await upsertProjectHost({
      id: hostId,
      name: "Stopped during verification",
      region: "us-west4",
      status: "stopping",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        desired_state: "stopped",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-west4-c",
          machine_type: "t2d-standard-2",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west4-c",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
        },
      },
    });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getStatus: jest.fn(async () => "stopped"),
          startHost: jest.fn(async () => undefined),
        },
      },
      creds: {},
    });
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-stopped-on-purpose",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: new Date(Date.now() - 60_000).toISOString(),
      },
    } as any);

    const { rows } = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(rows).toEqual([]);
    const host = await getPool().query(
      "SELECT metadata->>'desired_state' AS desired FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].desired).toBe("stopped");
    // The stop ended that recovery: the next start begins from scratch.
    const recovery = await getPool().query(
      "SELECT metadata->'spot_recovery_state' AS state FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(recovery.rows[0].state).toEqual({ phase: "idle" });
  });

  it("does not restart a Spot host stopped while the provider status was being read", async () => {
    // The handler read the row (wanted running), then the stop landed while
    // the provider call was in flight: the decision must use the stop.
    const hostId = "6d1e7b2f-8b3c-4d4e-9f0a-1b2c3d4e5f60";
    await upsertProjectHost({
      id: hostId,
      name: "Stopped during verification",
      region: "us-west4",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        desired_state: "running",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-west4-c",
          machine_type: "t2d-standard-2",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west4-c",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
        },
      },
    });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getStatus: jest.fn(async () => {
            // The admin stop commits while the provider is being asked.
            await setHostDesiredState({ host_id: hostId, state: "stopped" });
            return "stopped";
          }),
          startHost: jest.fn(async () => undefined),
        },
      },
      creds: {},
    });
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-stopped-in-flight",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: new Date(Date.now() - 60_000).toISOString(),
      },
    } as any);

    const { rows } = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(rows).toEqual([]);
    const host = await getPool().query(
      "SELECT metadata->>'desired_state' AS desired FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].desired).toBe("stopped");
    // The stop ended that recovery: the next start begins from scratch.
    const recovery = await getPool().query(
      "SELECT metadata->'spot_recovery_state' AS state FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(recovery.rows[0].state).toEqual({ phase: "idle" });
  });
  it("skips a queued recovery start when the stop is recorded before it runs", async () => {
    // Immediate (verify's standard fallback) and delayed (a Spot retry
    // queued minutes earlier) recovery starts: the stop commits after they
    // are queued but before the start handler runs; the provider must not be
    // asked to start. (A stop landing while the handler already runs is the
    // separate per-host serialization follow-up.)
    for (const source of ["verify_host_ready", "spot_recovery_retry"]) {
      const hostId = randomUUID();
      await upsertProjectHost({
        id: hostId,
        name: `Stopped after recovery queued (${source})`,
        region: "us-west4",
        status: "starting",
        metadata: {
          owner: "acct-owner",
          billing: { funding_mode: "site-funded" },
          desired_state: "running",
          pricing_model: "spot",
          machine: {
            cloud: "gcp",
            zone: "us-west4-c",
            machine_type: "t2d-standard-2",
            disk_gb: 50,
            storage_mode: "persistent",
          },
          runtime: {
            provider: "gcp",
            zone: "us-west4-c",
            instance_id: `cocalc-host-${hostId}`,
          },
        },
      });
      const startHost = jest.fn(async () => undefined);
      getProviderContextMock.mockResolvedValue({
        entry: {
          provider: {
            getStatus: jest.fn(async () => "stopped"),
            startHost,
            createHost: jest.fn(async () => undefined),
          },
        },
        creds: {},
      });
      // The admin stop commits after the start was queued.
      await setHostDesiredState({ host_id: hostId, state: "stopped" });
      const { cloudHostHandlers } = await import("./host-work");
      await cloudHostHandlers.start({
        id: randomUUID(),
        vm_id: hostId,
        action: "start",
        payload: { provider: "gcp", source },
      } as any);
      expect(startHost).not.toHaveBeenCalled();
      const host = await getPool().query(
        "SELECT metadata->>'desired_state' AS desired FROM project_hosts WHERE id=$1",
        [hostId],
      );
      expect(host.rows[0].desired).toBe("stopped");
    }
  });

  it("keeps a billing stop that lands while a start is running, and runs it after the start", async () => {
    const hostId = randomUUID();
    await upsertProjectHost({
      id: hostId,
      name: "Stopped while starting",
      region: "us-west4",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        desired_state: "running",
        machine: {
          cloud: "gcp",
          zone: "us-west4-c",
          machine_type: "t2d-standard-2",
          disk_gb: 50,
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west4-c",
          instance_id: `cocalc-host-${hostId}`,
        },
      },
    });
    // The start is claimed and running.
    const startWork = randomUUID();
    await getPool().query(
      `INSERT INTO cloud_vm_work (id, vm_id, action, payload, state, created_at, updated_at)
       VALUES ($1, $2, 'start', '{}'::jsonb, 'in_progress', NOW(), NOW())`,
      [startWork, hostId],
    );
    let stopped = false;
    const { enqueueCloudVmWork, claimCloudVmWork, markCloudVmWorkDone } =
      await import("./db");
    // The admin stop commits after the handler loaded the row, during its
    // first provider call.
    const stopOnce = async () => {
      if (stopped) return;
      stopped = true;
      // Billing enforcement: its block, then the stop intent and work.
      await getPool().query(
        `UPDATE project_hosts
            SET metadata = jsonb_set(metadata, '{billing}', $2::jsonb)
          WHERE id=$1`,
        [
          hostId,
          JSON.stringify({
            enforcement: { state: "stopped_billing_blocked" },
            stop_reason: "prepaid lane exhausted",
          }),
        ],
      );
      const generation = await setHostDesiredState({
        host_id: hostId,
        state: "stopped",
      });
      await enqueueCloudVmWork({
        vm_id: hostId,
        action: "stop",
        payload: { provider: "gcp", intent_generation: generation },
      });
    };
    const stopHost = jest.fn(async () => undefined);
    const provider = new Proxy(
      { stopHost },
      {
        get: (target: any, name: string) =>
          name in target
            ? target[name]
            : async () => {
                await stopOnce();
                return name === "getStatus" ? "running" : undefined;
              },
      },
    );
    getProviderContextMock.mockResolvedValue({
      entry: { provider, capabilities: { supportsStop: true } },
      creds: {},
    });
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers
      .start({
        id: startWork,
        vm_id: hostId,
        action: "start",
        payload: { provider: "gcp" },
      } as any)
      .catch(() => undefined);
    expect(stopped).toBe(true);

    // The start's own writes undid neither the stop nor the billing block.
    const host = await getPool().query(
      "SELECT metadata->>'desired_state' AS desired, metadata->'billing' AS billing FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].desired).toBe("stopped");
    expect(host.rows[0].billing).toMatchObject({
      enforcement: { state: "stopped_billing_blocked" },
      stop_reason: "prepaid lane exhausted",
    });

    // The stop waits for the start, then runs.
    const claimable = async () =>
      (await claimCloudVmWork({ worker_id: "w", limit: 10 })).filter(
        (row) => row.vm_id === hostId,
      );
    expect(await claimable()).toEqual([]);
    await markCloudVmWorkDone(startWork);
    const [stopWork] = await claimable();
    expect(stopWork?.action).toBe("stop");
    await cloudHostHandlers.stop(stopWork as any);
    expect(stopHost).toHaveBeenCalled();
  });

  it("lets a start requested after a stop's intent win over that older stop", async () => {
    const hostId = randomUUID();
    await upsertProjectHost({
      id: hostId,
      name: "Newer start wins",
      region: "us-west4",
      status: "off",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        machine: {
          cloud: "gcp",
          zone: "us-west4-c",
          machine_type: "t2d-standard-2",
          disk_gb: 50,
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west4-c",
          instance_id: `cocalc-host-${hostId}`,
        },
      },
    });
    const { enqueueCloudVmWork, claimCloudVmWork, markCloudVmWorkDone } =
      await import("./db");
    // The stop records its intent and drops older starts ...
    const stopGeneration = await setHostDesiredState({
      host_id: hostId,
      state: "stopped",
    });
    // ... a start request completes in between ...
    const startGeneration = await setHostDesiredState({
      host_id: hostId,
      state: "running",
    });
    await enqueueCloudVmWork({
      vm_id: hostId,
      action: "start",
      payload: { provider: "gcp", intent_generation: startGeneration },
    });
    // ... and only then is the stop queued, behind it.
    await enqueueCloudVmWork({
      vm_id: hostId,
      action: "stop",
      payload: { provider: "gcp", intent_generation: stopGeneration },
    });
    const stopHost = jest.fn(async () => undefined);
    const startCalls: string[] = [];
    const provider = new Proxy(
      { stopHost },
      {
        get: (target: any, name: string) =>
          name in target
            ? target[name]
            : async () => {
                startCalls.push(name);
                return name === "getStatus" ? "running" : undefined;
              },
      },
    );
    getProviderContextMock.mockResolvedValue({
      entry: { provider, capabilities: { supportsStop: true } },
      creds: {},
    });
    const { cloudHostHandlers } = await import("./host-work");
    const run = async () => {
      const [work] = (
        await claimCloudVmWork({ worker_id: "w", limit: 10 })
      ).filter((row) => row.vm_id === hostId);
      if (!work) return undefined;
      await cloudHostHandlers[work.action](work as any).catch(() => undefined);
      await markCloudVmWorkDone(work.id);
      return work.action;
    };
    // The start was not dropped by the older stop, and runs first.
    expect(await run()).toBe("start");
    expect(startCalls.length).toBeGreaterThan(0);
    // The older stop is superseded and does nothing.
    expect(await run()).toBe("stop");
    expect(stopHost).not.toHaveBeenCalled();
    const host = await getPool().query(
      "SELECT metadata->>'desired_state' AS desired FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].desired).toBe("running");
  });

  it("queues RootFS pre-pull and reclaims a stale route migration", async () => {
    const hostId = "a81b9181-39af-4a75-8c43-33f7f481a059";
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const staleRouteStartedAt = new Date(
      Date.now() - 2 * 60 * 60_000,
    ).toISOString();
    await upsertProjectHost({
      id: hostId,
      name: "Prepull ready host",
      region: "us-west3",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
      },
    });
    // Route state is control-plane owned; host heartbeat upserts discard it.
    await getPool().query(
      `UPDATE project_hosts SET metadata=jsonb_set(metadata, '{public_route}', $2::jsonb)
       WHERE id=$1`,
      [
        hostId,
        JSON.stringify({
          status: "preparing",
          started_at: staleRouteStartedAt,
          active_mode: "cloudflare-tunnel",
          desired_mode: "cloudflare-proxy",
        }),
      ],
    );

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-prepull-1",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: startedAt,
      },
    } as any);

    expect(migrateHostPublicRouteInternalMock).toHaveBeenCalledWith({
      id: hostId,
      mode: "cloudflare-proxy",
    });

    const workRows = await getPool().query(
      `
        SELECT action, state, payload
        FROM cloud_vm_work
        WHERE vm_id=$1
      `,
      [hostId],
    );
    expect(workRows.rows).toHaveLength(1);
    expect(workRows.rows[0]).toMatchObject({
      action: "prepull_rootfs",
      state: "queued",
    });
    expect(workRows.rows[0].payload).toMatchObject({
      source: "verify_host_ready",
      provider: "gcp",
    });
  });

  it("retains a route retry when reclaimed readiness work precedes migration expiry", async () => {
    const hostId = "47a18b25-b832-45f3-8eef-c1b9abf656e4";
    const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const payload = { provider: "gcp", started_at: startedAt };
    await upsertProjectHost({
      id: hostId,
      name: "Interrupted route migration",
      region: "us-west3",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        machine: { cloud: "gcp" },
      },
    });
    await getPool().query(
      `UPDATE project_hosts SET metadata=jsonb_set(metadata, '{public_route}', $2::jsonb)
       WHERE id=$1`,
      [
        hostId,
        JSON.stringify({
          status: "preparing",
          started_at: startedAt,
          active_mode: "cloudflare-tunnel",
          desired_mode: "cloudflare-proxy",
        }),
      ],
    );
    const { enqueueCloudVmWork, claimCloudVmWork, markCloudVmWorkDone } =
      await import("./db");
    await enqueueCloudVmWork({
      vm_id: hostId,
      action: "verify_host_ready",
      payload,
    });
    const [work] = await claimCloudVmWork({ worker_id: "route-recovery" });
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready(work);
    await markCloudVmWorkDone(work.id);

    expect(migrateHostPublicRouteInternalMock).not.toHaveBeenCalled();
    const { rows } = await getPool().query(
      `SELECT * FROM cloud_vm_work
       WHERE vm_id=$1 AND action='verify_host_ready' AND state='queued'`,
      [hostId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual(payload);
    expect(new Date(rows[0].not_before).getTime()).toBeGreaterThan(Date.now());

    // Simulate the later retry after the abandoned marker becomes stale.
    await getPool().query(
      `UPDATE project_hosts
       SET metadata=jsonb_set(metadata, '{public_route,started_at}', $2::jsonb)
       WHERE id=$1`,
      [
        hostId,
        JSON.stringify(new Date(Date.now() - 2 * 60 * 60_000).toISOString()),
      ],
    );
    await cloudHostHandlers.verify_host_ready(rows[0]);
    expect(migrateHostPublicRouteInternalMock).toHaveBeenCalledWith({
      id: hostId,
      mode: "cloudflare-proxy",
    });
  });

  it("pre-pulls configured and catalog RootFS images for the host architecture", async () => {
    const hostId = "9c7f0920-7f87-446a-a6d7-e1ab8a79116d";
    const pullRootfsImage = jest.fn(async () => ({}));
    getRoutedHostControlClientMock.mockResolvedValue({ pullRootfsImage });
    getServerSettingsMock.mockResolvedValue({
      dns: "launchpad.example.test",
      project_rootfs_default_image: "default/rootfs:latest",
      project_rootfs_default_image_gpu: "",
      project_rootfs_prepull_images: "extra/rootfs:one",
    });
    await upsertProjectHost({
      id: hostId,
      name: "Prepull worker host",
      region: "us-west3",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        runtime_health: { status: "ready", ready: true },
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
          metadata: {
            arch: "amd64",
          },
        },
      },
    });
    await getPool().query(
      `
        INSERT INTO rootfs_images
          (image_id, runtime_image, label, family, version, visibility, official,
           prepull, tags, arch, deleted, hidden, blocked, created, updated)
        VALUES
          ('test-prepull-amd64-v1', 'cocalc.local/rootfs/catalog-amd64-v1', 'amd64 image v1',
           'test-family', '1.0', 'public', false, true, ARRAY[]::TEXT[], 'amd64', false, false, false, NOW() - interval '1 day', NOW() - interval '1 day'),
          ('test-prepull-amd64-v2', 'cocalc.local/rootfs/catalog-amd64-v2', 'amd64 image v2',
           'test-family', '1.1', 'public', false, true, ARRAY[]::TEXT[], 'amd64', false, false, false, NOW(), NOW()),
          ('test-prepull-arm64', 'cocalc.local/rootfs/catalog-arm64', 'arm64 image',
           'test-family', '1.1', 'public', false, true, ARRAY[]::TEXT[], 'arm64', false, false, false, NOW(), NOW()),
          ('test-prepull-hidden', 'cocalc.local/rootfs/hidden', 'hidden image',
           'hidden-family', '1.0', 'public', false, true, ARRAY[]::TEXT[], 'amd64', false, true, false, NOW(), NOW()),
          ('test-onboarding', 'cocalc.local/rootfs/onboarding', 'onboarding image',
           'onboarding-family', '1.0', 'public', true, false, ARRAY['Onboarding:Jupyter-Python'], 'amd64', false, false, false, NOW(), NOW())
        ON CONFLICT (image_id) DO UPDATE SET
          runtime_image = EXCLUDED.runtime_image,
          family = EXCLUDED.family,
          version = EXCLUDED.version,
          official = EXCLUDED.official,
          prepull = EXCLUDED.prepull,
          tags = EXCLUDED.tags,
          arch = EXCLUDED.arch,
          deleted = EXCLUDED.deleted,
          hidden = EXCLUDED.hidden,
          blocked = EXCLUDED.blocked,
          updated = NOW()
      `,
    );

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.prepull_rootfs({
      id: "prepull-rootfs-1",
      vm_id: hostId,
      action: "prepull_rootfs",
      payload: {},
    } as any);

    const pulled = pullRootfsImage.mock.calls.map(([arg]) => arg.image);
    expect(pulled).toEqual(
      expect.arrayContaining([
        "default/rootfs:latest",
        "extra/rootfs:one",
        "cocalc.local/rootfs/catalog-amd64-v2",
        "cocalc.local/rootfs/onboarding",
      ]),
    );
    expect(pulled).not.toContain("cocalc.local/rootfs/catalog-amd64-v1");
    expect(pulled).not.toContain("cocalc.local/rootfs/catalog-arm64");
    expect(pulled).not.toContain("cocalc.local/rootfs/hidden");
    expect(getRoutedHostControlClientMock).toHaveBeenCalledWith({
      host_id: hostId,
      timeout: 30 * 60 * 1000,
    });
    expect(
      maybeAutoGrowHostDiskForReservationFailureMock,
    ).not.toHaveBeenCalled();
  });

  it("schedules spot recovery when the cloud VM disappears during readiness verification", async () => {
    const hostId = "40f6e06d-75ec-4030-8709-7af14fe72127";
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const deadlineAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const getInstance = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
          mapStatus: (status?: string) =>
            status === "STOPPED" ? "off" : undefined,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Preempted verify host",
      region: "us-central1",
      status: "starting",
      public_url: "https://host.example.test",
      internal_url: "https://host.example.test",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "nebius",
          machine_type: "1gpu-16vcpu-200gb",
          disk_gb: 93,
          disk_type: "ssd",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "nebius",
          instance_id: "computeinstance-preempted",
          public_ip: "204.12.170.177",
        },
        bootstrap: {
          status: "queued",
          message: "Waiting for cloud host bootstrap",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-preempted-1",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "nebius",
        started_at: startedAt,
        deadline_at: deadlineAt,
      },
    } as any);

    expect(getInstance).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT status, last_seen, public_url, internal_url, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].public_url).toBeNull();
    expect(hostRows.rows[0].internal_url).toBeNull();
    expect(hostRows.rows[0].metadata.last_error).toContain(
      "Cloud VM disappeared before the host became ready",
    );
    expect(hostRows.rows[0].metadata.bootstrap).toMatchObject({
      status: "error",
      message: expect.stringContaining(
        "Cloud VM disappeared before the host became ready",
      ),
    });
    expect(hostRows.rows[0].metadata.runtime.provider_status).toBe("missing");
    expect(hostRows.rows[0].metadata.runtime.public_ip).toBeNull();
    expect(hostRows.rows[0].metadata.desired_state).toBe("running");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "retrying_spot",
      attempt: 1,
    });

    const workRows = await getPool().query(
      `
        SELECT action, state
        FROM cloud_vm_work
        WHERE vm_id=$1
      `,
      [hostId],
    );
    expect(workRows.rows).toEqual([
      {
        action: "start",
        state: "queued",
      },
    ]);
  });

  it("recreates Nebius spot hosts as standard fallback while preserving data disk", async () => {
    const hostId = "31ce875c-b30d-4863-950d-6a9b85a58b8a";
    const deleteHost = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
          startHost,
          getStatus,
          setPricingModel: jest.fn(async () => {
            throw new Error("Nebius should recreate instead");
          }),
        },
      },
      creds: {},
    });
    provisionIfNeededMock.mockImplementation(async (row) => ({
      ...row,
      status: "running",
      metadata: {
        ...row.metadata,
        runtime: {
          provider: "nebius",
          instance_id: "standard-instance",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "new-boot-disk",
            },
          },
        },
      },
    }));

    await upsertProjectHost({
      id: hostId,
      name: "Nebius fallback host",
      region: "eu-north1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
          metadata: {
            source_image: "image-1",
          },
        },
        runtime: {
          provider: "nebius",
          instance_id: "spot-instance",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "old-boot-disk",
            },
          },
        },
        spot_recovery_policy: {
          max_restore_attempts_before_fallback: 1,
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: "2026-05-04T03:00:00.000Z",
          attempt: 1,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-nebius-fallback-1",
      vm_id: hostId,
      action: "start",
      payload: { provider: "nebius" },
    } as any);

    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "spot-instance" }),
      {},
      { preserveDataDisk: true },
    );
    expect(startHost).not.toHaveBeenCalled();
    const provisionRow = provisionIfNeededMock.mock.calls[0][0];
    expect(provisionRow.metadata).toMatchObject({
      desired_pricing_model: "spot",
      effective_pricing_model: "on_demand",
      machine: {
        metadata: {
          data_disk_id: "data-disk",
        },
      },
    });
    expect(provisionRow.metadata.runtime).toBeUndefined();

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("on_demand");
    expect(hostRows.rows[0].metadata.runtime.instance_id).toBe(
      "standard-instance",
    );
    expect(hostRows.rows[0].metadata.spot_recovery_state.phase).toBe(
      "running_standard_fallback",
    );
  });

  it("returns stopped Nebius standard fallback hosts to spot on manual start", async () => {
    const hostId = "6be1c093-31f0-4d1a-8b27-8333cbe0ed68";
    const deleteHost = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
          startHost,
          getStatus,
          setPricingModel: jest.fn(async () => {
            throw new Error("Nebius should recreate instead");
          }),
        },
      },
      creds: {},
    });
    provisionIfNeededMock.mockImplementation(async (row) => ({
      ...row,
      status: "running",
      metadata: {
        ...row.metadata,
        runtime: {
          provider: "nebius",
          instance_id: "spot-instance-new",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "new-boot-disk",
            },
          },
        },
      },
    }));

    await upsertProjectHost({
      id: hostId,
      name: "Stopped Nebius fallback host",
      region: "eu-north1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
          metadata: {
            source_image: "image-1",
          },
        },
        runtime: {
          provider: "nebius",
          instance_id: "standard-instance",
          ssh_user: "ubuntu",
          provider_status: "STOPPED",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "standard-boot-disk",
            },
          },
        },
        spot_recovery_policy: {
          max_restore_attempts_before_fallback: 1,
        },
        spot_recovery_state: {
          phase: "running_standard_fallback",
          outage_started_at: "2026-05-04T03:00:00.000Z",
          fallback_started_at: "2026-05-04T03:05:00.000Z",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-nebius-return-to-spot-1",
      vm_id: hostId,
      action: "start",
      payload: { provider: "nebius" },
    } as any);

    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "standard-instance" }),
      {},
      { preserveDataDisk: true },
    );
    expect(startHost).not.toHaveBeenCalled();
    const provisionRow = provisionIfNeededMock.mock.calls[0][0];
    expect(provisionRow.metadata).toMatchObject({
      desired_pricing_model: "spot",
      effective_pricing_model: "spot",
      machine: {
        metadata: {
          data_disk_id: "data-disk",
        },
      },
      spot_recovery_state: {
        phase: "returning_to_spot",
      },
    });

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("spot");
    expect(hostRows.rows[0].metadata.runtime.instance_id).toBe(
      "spot-instance-new",
    );
    expect(hostRows.rows[0].metadata.spot_recovery_state.phase).toBe(
      "returning_to_spot",
    );
  }, 10000);

  it("recreates a stopped Nebius runtime when it does not match spot configuration", async () => {
    const hostId = "14a424e6-3dd6-4979-ac40-d5fdf1935238";
    const deleteHost = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    const getInstance = jest
      .fn()
      .mockResolvedValueOnce({
        instance_id: "standard-instance",
        status: "STOPPED",
        metadata: {
          machine_type: "gpu-h100-standard",
          platform: "gpu-h100",
          pricing_model: "on_demand",
          preemptible: false,
        },
      })
      .mockResolvedValueOnce({
        instance_id: "spot-instance-new",
        status: "RUNNING",
        metadata: {
          machine_type: "gpu-h100-spot",
          platform: "gpu-h100",
          pricing_model: "spot",
          preemptible: true,
        },
      });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
          startHost,
          getStatus,
          getInstance,
        },
      },
      creds: {},
    });
    provisionIfNeededMock.mockImplementation(async (row) => ({
      ...row,
      status: "running",
      metadata: {
        ...row.metadata,
        runtime: {
          provider: "nebius",
          instance_id: "spot-instance-new",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "new-boot-disk",
            },
          },
        },
      },
    }));

    await upsertProjectHost({
      id: hostId,
      name: "Stale Nebius runtime host",
      region: "eu-north1",
      status: "off",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "none",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h100-spot",
          platform: "gpu-h100",
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
          metadata: {
            platform: "gpu-h100",
            source_image: "image-1",
          },
        },
        runtime: {
          provider: "nebius",
          instance_id: "standard-instance",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "standard-boot-disk",
            },
          },
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-nebius-stale-runtime-1",
      vm_id: hostId,
      action: "start",
      payload: { provider: "nebius" },
    } as any);

    expect(getInstance).toHaveBeenCalled();
    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "standard-instance" }),
      {},
      { preserveDataDisk: true },
    );
    expect(startHost).not.toHaveBeenCalled();
    const provisionRow = provisionIfNeededMock.mock.calls[0][0];
    expect(provisionRow.metadata).toMatchObject({
      desired_pricing_model: "spot",
      effective_pricing_model: "spot",
      machine: {
        machine_type: "gpu-h100-spot",
        metadata: {
          data_disk_id: "data-disk",
        },
      },
    });

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.runtime.instance_id).toBe(
      "spot-instance-new",
    );
  });

  it("starts spot-only Nebius hosts as spot even if stale effective pricing is standard", async () => {
    const hostId = "ab8e71c9-ef9c-4c9a-97d9-e62ecf1c72b4";
    const deleteHost = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    const getInstance = jest
      .fn()
      .mockResolvedValueOnce({
        instance_id: "standard-instance",
        status: "STOPPED",
        metadata: {
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          pricing_model: "on_demand",
          preemptible: false,
        },
      })
      .mockResolvedValueOnce({
        instance_id: "spot-instance-new",
        status: "RUNNING",
        metadata: {
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          pricing_model: "spot",
          preemptible: true,
        },
      });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
          startHost,
          getStatus,
          getInstance,
        },
      },
      creds: {},
    });
    provisionIfNeededMock.mockImplementation(async (row) => ({
      ...row,
      status: "running",
      metadata: {
        ...row.metadata,
        runtime: {
          provider: "nebius",
          instance_id: "spot-instance-new",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "new-boot-disk",
            },
          },
        },
      },
    }));

    await upsertProjectHost({
      id: hostId,
      name: "Spot-only Nebius host",
      region: "eu-north1",
      status: "off",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "none",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
          metadata: {
            platform: "gpu-h100",
            source_image: "image-1",
          },
        },
        runtime: {
          provider: "nebius",
          instance_id: "standard-instance",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "standard-boot-disk",
            },
          },
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-nebius-spot-only-stale-effective-1",
      vm_id: hostId,
      action: "start",
      payload: { provider: "nebius" },
    } as any);

    expect(getInstance).toHaveBeenCalled();
    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "standard-instance" }),
      {},
      { preserveDataDisk: true },
    );
    expect(startHost).not.toHaveBeenCalled();
    const provisionRow = provisionIfNeededMock.mock.calls[0][0];
    expect(provisionRow.metadata).toMatchObject({
      desired_pricing_model: "spot",
      effective_pricing_model: "spot",
      machine: {
        metadata: {
          data_disk_id: "data-disk",
        },
      },
    });

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("spot");
    expect(hostRows.rows[0].metadata.runtime.instance_id).toBe(
      "spot-instance-new",
    );
  });

  it("rejects Nebius provision results that are not actually spot", async () => {
    const hostId = "1a922e22-0272-4639-ac9a-d7bf5de4a59a";
    const deleteHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    const getInstance = jest
      .fn()
      .mockResolvedValueOnce({
        metadata: {
          machine_type: "gpu-h200",
          platform: "gpu-h200-sxm",
          pricing_model: "on_demand",
          preemptible: false,
        },
      })
      .mockResolvedValueOnce(undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          deleteHost,
          getStatus,
          getInstance,
        },
      },
      creds: {},
    });
    provisionIfNeededMock.mockImplementation(async (row) => ({
      ...row,
      status: "running",
      metadata: {
        ...row.metadata,
        runtime: {
          provider: "nebius",
          instance_id: "created-standard-instance",
          ssh_user: "ubuntu",
          metadata: {
            diskIds: {
              data: "data-disk",
              boot: "boot-disk",
            },
          },
        },
      },
    }));

    await upsertProjectHost({
      id: hostId,
      name: "Nebius bad spot create",
      region: "eu-north1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h200",
          metadata: {
            platform: "gpu-h200-sxm",
            data_disk_id: "data-disk",
          },
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await expect(
      cloudHostHandlers.start({
        id: "nebius-bad-spot-create",
        vm_id: hostId,
        action: "start",
        payload: { provider: "nebius" },
      } as any),
    ).rejects.toThrow("does not match the requested host configuration");

    expect(deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "created-standard-instance" }),
      {},
      { preserveDataDisk: true },
    );

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("off");
    expect(hostRows.rows[0].metadata.last_error).toContain(
      "does not match the requested host configuration",
    );
  });

  it("marks failed starts off when the provider reports the VM stopped", async () => {
    const hostId = "2a4389a8-8134-44f2-b8d6-4cddc4efab11";
    const startHost = jest.fn(async () => {
      throw new Error("provider start failed");
    });
    const getInstance = jest.fn(async () => ({
      instance_id: "stopped-instance",
      status: "STOPPED",
    }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          getInstance,
          mapStatus: (status?: string) =>
            status === "STOPPED" ? "off" : undefined,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Stopped failed start host",
      region: "eu-north1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        pricing_model: "on_demand",
        desired_pricing_model: "on_demand",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "none",
        machine: {
          cloud: "nebius",
          machine_type: "gpu-h100",
          platform: "gpu-h100",
          disk_gb: 200,
          disk_type: "ssd",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "nebius",
          instance_id: "stopped-instance",
          ssh_user: "ubuntu",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await expect(
      cloudHostHandlers.start({
        id: "start-stopped-failure-1",
        vm_id: hostId,
        action: "start",
        payload: { provider: "nebius" },
      } as any),
    ).rejects.toThrow("provider start failed");

    expect(getInstance).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT status, last_seen, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("off");
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].metadata.last_error).toContain(
      "provider start failed",
    );
    expect(hostRows.rows[0].metadata.runtime.provider_status).toBe("STOPPED");
  });

  it("marks the host error and stops rescheduling when verify_host_ready times out", async () => {
    const hostId = "7cc7a0cb-a4ad-4629-bb9d-cafc6ddb9874";
    await upsertProjectHost({
      id: hostId,
      name: "Verify timeout host",
      region: "us-west3",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await expect(
      cloudHostHandlers.verify_host_ready({
        id: "verify-timeout-1",
        vm_id: hostId,
        action: "verify_host_ready",
        payload: {
          provider: "gcp",
          started_at: "2026-05-04T03:20:00.000Z",
          deadline_at: "2026-05-04T03:30:00.000Z",
        },
      } as any),
    ).rejects.toThrow("host did not become ready before the startup deadline");

    const hostRows = await getPool().query(
      "SELECT status, last_seen, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("error");
    expect(hostRows.rows[0].last_seen).toBeNull();
    expect(hostRows.rows[0].metadata.last_error).toContain(
      "host did not become ready before the startup deadline",
    );

    const workRows = await getPool().query(
      `
        SELECT action, state
        FROM cloud_vm_work
        WHERE vm_id=$1
      `,
      [hostId],
    );
    expect(workRows.rows).toEqual([]);
  });

  it("clears stale last_error when spot recovery completes", async () => {
    const hostId = "c7ddc9e3-65bb-4ab2-89f6-70625cdd3819";
    const now = Date.now();
    const startedAt = new Date(now - 3 * 60_000).toISOString();
    const deadlineAt = new Date(now + 7 * 60_000).toISOString();
    const lastSeen = new Date(now).toISOString();
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance: jest.fn(async () => ({ status: "RUNNING" })),
          mapStatus: () => "running",
        },
      },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Spot recovery success host",
      region: "us-west3",
      status: "running",
      last_seen: lastSeen as any,
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        last_error: "old failure",
        last_error_at: "2026-05-04T03:13:00.000Z",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-4",
          disk_gb: 50,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_state: {
          phase: "returning_to_spot",
          outage_started_at: "2026-05-04T03:02:20.004Z",
          last_probe_at: "2026-05-04T03:19:02.285Z",
          last_probe_result: "success",
          verification_started_at: startedAt,
          verification_deadline_at: deadlineAt,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-success-1",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: startedAt,
        deadline_at: deadlineAt,
      },
    } as any);

    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.last_error).toBeUndefined();
    expect(hostRows.rows[0].metadata.last_error_at).toBeUndefined();
    expect(hostRows.rows[0].metadata.spot_recovery_state).toEqual({
      phase: "idle",
      outage_started_at: "2026-05-04T03:02:20.004Z",
      last_recovered_at: expect.any(String),
      last_probe_at: "2026-05-04T03:19:02.285Z",
      last_probe_result: "success",
    });

    const logRows = await getPool().query(
      `
        SELECT action, status
        FROM cloud_vm_log
        WHERE vm_id=$1
        ORDER BY ts DESC
      `,
      [hostId],
    );
    expect(logRows.rows[0]).toMatchObject({
      action: "spot_return_succeeded",
      status: "success",
    });
  });

  it("schedules a return probe after 24 hours on alternate Spot capacity", async () => {
    const hostId = "27a79a8e-38c7-4d8d-98d9-29894774500f";
    const now = Date.now();
    const startedAt = new Date(now - 3 * 60_000).toISOString();
    const alternateStartedAt = new Date(now - 10 * 60_000);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance: jest.fn(async () => ({ status: "RUNNING" })),
          mapStatus: () => "running",
        },
      },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Alternate Spot return host",
      region: "us-south1",
      status: "running",
      last_seen: new Date(now) as any,
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "n2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date(now - 15 * 60_000).toISOString(),
          attempt: 1,
          active_machine_type: "n2d-standard-16",
          machine_type_attempt_started_at: alternateStartedAt.toISOString(),
          spot_machine_types_tried: ["t2d-standard-16", "n2d-standard-16"],
          verification_started_at: startedAt,
          verification_deadline_at: new Date(now + 7 * 60_000).toISOString(),
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-alternate-spot-1",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: startedAt,
        deadline_at: new Date(now + 7 * 60_000).toISOString(),
      },
    } as any);

    const workRows = await getPool().query(
      "SELECT action, not_before FROM cloud_vm_work WHERE vm_id=$1 AND action='probe_spot'",
      [hostId],
    );
    expect(workRows.rows).toHaveLength(1);
    expect(workRows.rows[0].action).toBe("probe_spot");
    expect(new Date(workRows.rows[0].not_before).getTime()).toBe(
      alternateStartedAt.getTime() + 24 * 60 * 60_000,
    );
  });

  it("does not probe or return a host while a relocation owns it", async () => {
    const hostId = "6f1e2d3c-4b5a-4968-8776-655443322110";
    const probeSpotAvailability = jest.fn(async () => true);
    getProviderContextMock.mockResolvedValue({
      entry: { provider: { probeSpotAvailability } },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Relocating host",
      region: "us-south1",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: { provider: "gcp", instance_id: `cocalc-host-${hostId}` },
        spot_recovery_state: { phase: "running_standard_fallback" },
      },
    });
    await getPool().query(
      `UPDATE project_hosts SET maintenance = '{"kind":"relocation","state":"in_progress"}' WHERE id=$1`,
      [hostId],
    );
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.probe_spot({
      id: "probe-during-relocation",
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp" },
    } as any);
    expect(probeSpotAvailability).not.toHaveBeenCalled();
    const { rows } = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(rows).toEqual([]);
  });

  it("returns an alternate Spot host only after its desired type probes successfully", async () => {
    const hostId = "63e292e8-26e6-418e-bc2d-a691643f52dd";
    const probeSpotAvailability = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    getProviderContextMock.mockResolvedValue({
      entry: { provider: { probeSpotAvailability } },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Alternate Spot probe host",
      region: "us-south1",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "n2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "idle",
          active_machine_type: "n2d-standard-16",
          last_recovered_at: new Date().toISOString(),
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.probe_spot({
      id: "probe-alternate-spot-1",
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp" },
    } as any);

    let hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("running");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("spot");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "idle",
      active_machine_type: "n2d-standard-16",
      last_probe_result: "failure",
    });
    await getPool().query("DELETE FROM cloud_vm_work WHERE vm_id=$1", [hostId]);

    await cloudHostHandlers.probe_spot({
      id: "probe-alternate-spot-2",
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp" },
    } as any);

    expect(probeSpotAvailability).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          machine_type: "t2d-standard-16",
        }),
      }),
      {},
      { stableForMs: 5 * 60_000 },
    );
    hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("spot");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "returning_to_spot",
      active_machine_type: "n2d-standard-16",
      last_probe_result: "success",
    });
    const workRows = await getPool().query(
      "SELECT action, state FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(workRows.rows).toEqual([{ action: "start", state: "queued" }]);
  });

  it("defers a return to Spot while the host is busy, then returns without re-probing", async () => {
    const hostId = "5f0a1c2e-7d3b-4e8a-9c1f-2b6d8e4a7c10";
    const projectId = "5f0a1c2e-7d3b-4e8a-9c1f-000000000001";
    const probeSpotAvailability = jest.fn().mockResolvedValue(true);
    getProviderContextMock.mockResolvedValue({
      entry: { provider: { probeSpotAvailability } },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Busy standard fallback host",
      // No known UTC offset: no overnight window, so only quiet or the cap.
      region: "test-region1",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "test-region1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "t2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "running_standard_fallback",
          fallback_started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
        },
      },
    });
    await getPool().query(
      "INSERT INTO projects (project_id, host_id, last_edited) VALUES ($1, $2, NOW())",
      [projectId, hostId],
    );

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.probe_spot({
      id: "probe-busy-1",
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp" },
    } as any);

    let host = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].status).toBe("running");
    expect(host.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      last_probe_result: "success",
    });
    let work = await getPool().query(
      "SELECT action, payload FROM cloud_vm_work WHERE vm_id=$1 AND state='queued'",
      [hostId],
    );
    expect(work.rows).toEqual([
      {
        action: "probe_spot",
        payload: { provider: "gcp", recheck_after_success: true },
      },
    ]);
    const deferred = await getPool().query(
      "SELECT action FROM cloud_vm_log WHERE vm_id=$1 AND action='spot_return_deferred'",
      [hostId],
    );
    expect(deferred.rows).toHaveLength(1);

    // Activity stops; the re-check reuses the recent successful probe.
    await getPool().query(
      "UPDATE projects SET last_edited = NOW() - interval '2 hours' WHERE project_id=$1",
      [projectId],
    );
    await getPool().query("DELETE FROM cloud_vm_work WHERE vm_id=$1", [hostId]);
    await cloudHostHandlers.probe_spot({
      id: "probe-busy-2",
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp", recheck_after_success: true },
    } as any);

    expect(probeSpotAvailability).toHaveBeenCalledTimes(1);
    host = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(host.rows[0].status).toBe("starting");
    expect(host.rows[0].metadata.spot_recovery_state.phase).toBe(
      "returning_to_spot",
    );
    work = await getPool().query(
      "SELECT action FROM cloud_vm_work WHERE vm_id=$1 AND state='queued'",
      [hostId],
    );
    expect(work.rows).toEqual([{ action: "start" }]);
    await getPool().query("DELETE FROM projects WHERE project_id=$1", [
      projectId,
    ]);
  });

  it("does not probe Spot before a rapid-preemption standard hold expires", async () => {
    const hostId = "788826be-0c90-497d-b92a-3be610f6374c";
    const currentWorkId = "b274393f-aa99-4f73-919e-b863cc3066eb";
    const now = Date.now();
    const holdUntil = new Date(now + 23 * 60 * 60_000);
    const probeSpotAvailability = jest.fn(async () => true);
    getProviderContextMock.mockResolvedValue({
      entry: { provider: { probeSpotAvailability } },
      creds: {},
    });
    await upsertProjectHost({
      id: hostId,
      name: "Rapid preemption hold host",
      region: "us-south1",
      status: "running",
      last_seen: new Date(now) as any,
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_state: {
          phase: "running_standard_fallback",
          fallback_started_at: new Date(now - 60 * 60_000).toISOString(),
          last_preempted_at: new Date(now - 60 * 60_000).toISOString(),
          standard_hold_until: holdUntil.toISOString(),
        },
      },
    });
    await getPool().query(
      `
        INSERT INTO cloud_vm_work
          (id, vm_id, action, payload, state, locked_by, locked_at)
        VALUES ($1, $2, 'probe_spot', '{}', 'in_progress', 'test-worker', NOW())
      `,
      [currentWorkId, hostId],
    );

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.probe_spot({
      id: currentWorkId,
      vm_id: hostId,
      action: "probe_spot",
      payload: { provider: "gcp" },
    } as any);

    expect(probeSpotAvailability).not.toHaveBeenCalled();
    const workRows = await getPool().query(
      `
        SELECT id, state, not_before
        FROM cloud_vm_work
        WHERE vm_id=$1 AND action='probe_spot'
        ORDER BY created_at
      `,
      [hostId],
    );
    expect(workRows.rows).toHaveLength(2);
    expect(
      workRows.rows.find(({ state }) => state === "in_progress"),
    ).toMatchObject({
      id: currentWorkId,
      state: "in_progress",
    });
    const queued = workRows.rows.find(({ state }) => state === "queued");
    expect(queued).toBeDefined();
    expect(new Date(queued.not_before).getTime()).toBe(holdUntil.getTime());
  });

  it("keeps Spot recovery pending until provider and heartbeats are stable", async () => {
    const hostId = "8e66cb07-9557-4f4a-9775-49dd40af5c42";
    const startedAt = new Date();
    const getInstance = jest.fn(async () => ({ status: "RUNNING" }));
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          getInstance,
          mapStatus: () => "running",
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Spot stabilization host",
      region: "us-south1",
      status: "running",
      last_seen: new Date() as any,
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: startedAt.toISOString(),
          attempt: 1,
          verification_started_at: startedAt.toISOString(),
          verification_deadline_at: new Date(
            startedAt.getTime() + 10 * 60_000,
          ).toISOString(),
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.verify_host_ready({
      id: "verify-stabilizing-1",
      vm_id: hostId,
      action: "verify_host_ready",
      payload: {
        provider: "gcp",
        started_at: startedAt.toISOString(),
        deadline_at: new Date(startedAt.getTime() + 10 * 60_000).toISOString(),
      },
    } as any);

    expect(getInstance).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "retrying_spot",
      attempt: 1,
    });
    expect(
      hostRows.rows[0].metadata.spot_recovery_state.last_recovered_at,
    ).toBeUndefined();

    const workRows = await getPool().query(
      "SELECT action, state FROM cloud_vm_work WHERE vm_id=$1",
      [hostId],
    );
    expect(workRows.rows).toEqual([
      { action: "verify_host_ready", state: "queued" },
    ]);
  });

  it("uses an explicitly configured GCP Spot alternate after the second failed attempt", async () => {
    const hostId = "a4bdb95a-e3b1-4682-b83e-e0c73bf22ca7";
    const setMachineType = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setMachineType,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Repeated GCP Spot interruption host",
      region: "us-south1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        spot_recovery_policy: {
          alternate_spot_machine_types: ["n2d-standard-16"],
        },
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "t2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
          attempt: 1,
          active_machine_type: "t2d-standard-16",
          spot_machine_types_tried: ["t2d-standard-16"],
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-alternate-spot-1",
      vm_id: hostId,
      action: "start",
      payload: {
        provider: "gcp",
        source: "verify_host_ready",
        reason: "provider-status:TERMINATED",
      },
    } as any);

    expect(setMachineType).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      "n2d-standard-16",
      {},
    );
    expect(startHost).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "retrying_spot",
      active_machine_type: "n2d-standard-16",
      spot_machine_types_tried: ["t2d-standard-16", "n2d-standard-16"],
    });
  });

  it("falls back to on-demand without deriving a GCP Spot alternate", async () => {
    const hostId = "c9fbf158-b78d-4497-b171-2b14ed2cb759";
    const setMachineType = jest.fn(async () => undefined);
    const setPricingModel = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setMachineType,
          setPricingModel,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "GCP Spot host without alternates",
      region: "us-south1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "t2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
          attempt: 1,
          active_machine_type: "t2d-standard-16",
          spot_machine_types_tried: ["t2d-standard-16"],
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-no-alternate-spot-1",
      vm_id: hostId,
      action: "start",
      payload: {
        provider: "gcp",
        source: "verify_host_ready",
        reason: "provider-status:TERMINATED",
      },
    } as any);

    expect(setMachineType).not.toHaveBeenCalled();
    expect(setPricingModel).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      "on_demand",
      {},
    );
    expect(startHost).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      active_machine_type: "t2d-standard-16",
      spot_machine_types_tried: ["t2d-standard-16"],
    });
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("on_demand");
  });

  it("keeps the configured machine type for account-funded Spot hosts", async () => {
    const hostId = "5bb65808-78a8-4ac2-bf43-99a37a504a8a";
    const setMachineType = jest.fn(async () => undefined);
    const setPricingModel = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setMachineType,
          setPricingModel,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Account-funded GCP Spot interruption host",
      region: "us-south1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "account-prepaid" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "t2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
          attempt: 1,
          active_machine_type: "t2d-standard-16",
          spot_machine_types_tried: ["t2d-standard-16"],
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-account-funded-spot-1",
      vm_id: hostId,
      action: "start",
      payload: {
        provider: "gcp",
        source: "verify_host_ready",
        reason: "provider-status:TERMINATED",
      },
    } as any);

    expect(setMachineType).not.toHaveBeenCalled();
    expect(setPricingModel).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      "on_demand",
      {},
    );
    expect(startHost).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("on_demand");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      active_machine_type: "t2d-standard-16",
      spot_machine_types_tried: ["t2d-standard-16"],
    });
  });

  it("falls back to standard when a recently recovered spot host dies again", async () => {
    const hostId = "c8227e7d-a34a-4e29-9d5e-d246fd31584a";
    const setPricingModel = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setPricingModel,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Repeated spot interruption host",
      region: "us-west2",
      status: "running",
      last_seen: new Date(Date.now() - 8 * 60_000) as any,
      metadata: {
        owner: "acct-owner",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-west2-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-west2-c",
          instance_id: `cocalc-host-${hostId}`,
          provider_status: "TERMINATED",
        },
        spot_recovery_policy: {
          spot_restore_retry_window_minutes: 10,
        },
        spot_recovery_state: {
          phase: "idle",
          outage_started_at: "2026-05-04T03:02:20.004Z",
          last_recovered_at: new Date(Date.now() - 5 * 60_000).toISOString(),
          attempt: 1,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-repeated-spot-interruption-1",
      vm_id: hostId,
      action: "start",
      payload: {
        provider: "gcp",
        source: "cloud_reconcile",
        reason: "provider-status:TERMINATED",
      },
    } as any);

    expect(setPricingModel).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      "on_demand",
      {},
    );
    expect(startHost).toHaveBeenCalled();

    const hostRows = await getPool().query(
      "SELECT status, metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].status).toBe("starting");
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("on_demand");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      outage_started_at: "2026-05-04T03:02:20.004Z",
      attempt: 2,
    });
  });

  it("starts on standard while the rapid-preemption circuit breaker is open", async () => {
    const hostId = "5f1dc74f-df6c-46e4-b329-aa2ade2b8eaf";
    const holdUntil = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const setPricingModel = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setPricingModel,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Open rapid-preemption circuit host",
      region: "us-south1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
        },
        spot_recovery_policy: {
          spot_restore_retry_window_minutes: 60,
          max_restore_attempts_before_fallback: 99,
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date(Date.now() - 60_000).toISOString(),
          attempt: 0,
          last_preempted_at: new Date().toISOString(),
          standard_hold_until: holdUntil,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-open-circuit-1",
      vm_id: hostId,
      action: "start",
      payload: {
        provider: "gcp",
        source: "shutdown_notice",
        reason: "host-shutdown",
      },
    } as any);

    expect(setPricingModel).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      "on_demand",
      {},
    );
    expect(startHost).toHaveBeenCalled();
    const hostRows = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    expect(hostRows.rows[0].metadata.effective_pricing_model).toBe("on_demand");
    expect(hostRows.rows[0].metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      standard_hold_until: holdUntil,
    });
  });

  it("starts a host switched to standard while stopped with standard pricing", async () => {
    // The owner stopped a Spot host, changed it to standard (which only
    // updates the host record) and started it: the provider must get the
    // standard pricing, or the instance boots as Spot while billed standard.
    const hostId = "0b7c3a52-5d1e-4c8e-9a0f-6c2f4d9e1a27";
    const setPricingModel = jest.fn(async () => undefined);
    const startHost = jest.fn(async () => undefined);
    const getStatus = jest.fn(async () => "running");
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          setPricingModel,
          startHost,
          getStatus,
        },
      },
      creds: {},
    });

    await upsertProjectHost({
      id: hostId,
      name: "Switched to standard while stopped",
      region: "us-south1",
      status: "off",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "on_demand",
        desired_pricing_model: "on_demand",
        effective_pricing_model: "on_demand",
        interruption_restore_policy: "none",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-8",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          instance_id: `cocalc-host-${hostId}`,
        },
      },
    });

    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: "start-switched-to-standard-1",
      vm_id: hostId,
      action: "start",
      payload: { provider: "gcp" },
    } as any);

    expect(startHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: `cocalc-host-${hostId}` }),
      {},
      expect.objectContaining({ pricing_model: "on_demand" }),
    );
  });
});

describe("spot recovery fallback ladder", () => {
  // N2D and N2 have no predefined 16-core 64 GB type: their 128 GB types are
  // listed but never chosen, recovery uses n2d/n2-custom-32-65536 instead.
  const zoneTypes = [
    { name: "t2d-standard-16", guestCpus: 16, memoryMb: 65536 },
    { name: "n2d-standard-32", guestCpus: 32, memoryMb: 131072 },
    { name: "n2-standard-32", guestCpus: 32, memoryMb: 131072 },
    { name: "c2d-highcpu-32", guestCpus: 32, memoryMb: 65536 },
    {
      name: "e2-standard-16",
      guestCpus: 16,
      memoryMb: 65536,
      isSharedCpu: false,
    },
  ];
  const rate = (value: number) => ({ "us-south1": value });
  const prices = {
    families: {
      t2d: {
        cpu: rate(0.03),
        ram: rate(0.004),
        spot_cpu: rate(0.011),
        spot_ram: rate(0.0015),
      },
      n2d: {
        cpu: rate(0.03),
        ram: rate(0.004),
        spot_cpu: rate(0.012),
        spot_ram: rate(0.0016),
      },
      n2: {
        cpu: rate(0.035),
        ram: rate(0.005),
        spot_cpu: rate(0.02),
        spot_ram: rate(0.003),
      },
    },
  };

  async function spotHost(hostId: string, state: Record<string, any> = {}) {
    await upsertProjectHost({
      id: hostId,
      name: `ladder ${hostId.slice(0, 8)}`,
      region: "us-south1",
      status: "starting",
      metadata: {
        owner: "acct-owner",
        billing: { funding_mode: "site-funded" },
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        interruption_restore_policy: "immediate",
        machine: {
          cloud: "gcp",
          zone: "us-south1-c",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        runtime: {
          provider: "gcp",
          zone: "us-south1-c",
          instance_id: `cocalc-host-${hostId}`,
          metadata: { machine_type: "t2d-standard-16" },
        },
        spot_recovery_state: {
          phase: "retrying_spot",
          outage_started_at: new Date().toISOString(),
          ...state,
        },
      },
    });
  }

  async function start(hostId: string) {
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers.start({
      id: `start-${hostId}`,
      vm_id: hostId,
      action: "start",
      payload: { provider: "gcp", source: "shutdown_notice" },
    } as any);
  }

  async function hostMetadata(hostId: string) {
    const { rows } = await getPool().query(
      "SELECT metadata FROM project_hosts WHERE id=$1",
      [hostId],
    );
    return rows[0].metadata;
  }

  async function events(hostId: string) {
    const { rows } = await getPool().query(
      "SELECT action, status, runtime FROM cloud_vm_log WHERE vm_id=$1 ORDER BY ts, id",
      [hostId],
    );
    return rows;
  }

  beforeEach(() => {
    loadGcpZoneMachineTypesMock.mockResolvedValue(zoneTypes);
    loadGcpCatalogPricesMock.mockResolvedValue(prices);
  });

  it("tries Spot on a cheaper core-equivalent family before standard", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000001";
    const startHost = jest
      .fn<Promise<void>, any[]>()
      .mockRejectedValueOnce(
        new Error("ZONE_RESOURCE_POOL_EXHAUSTED: no t2d spot"),
      )
      .mockResolvedValue(undefined);
    const setMachineType = jest.fn(async () => undefined);
    const setPricingModel = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel,
          getStatus: jest.fn(async () => "running"),
        },
      },
      creds: {},
    });
    await spotHost(hostId);

    await start(hostId);

    expect(startHost).toHaveBeenCalledTimes(2);
    // n2d is cheaper on Spot than n2 here, and c2d has no price: n2d first.
    expect(setMachineType).toHaveBeenLastCalledWith(
      expect.anything(),
      "n2d-custom-32-65536",
      {},
    );
    expect(setPricingModel.mock.calls.map((call) => call[1])).toEqual(["spot"]);
    const metadata = await hostMetadata(hostId);
    expect(metadata.effective_pricing_model).toBe("spot");
    expect(metadata.spot_recovery_state).toMatchObject({
      active_machine_type: "n2d-custom-32-65536",
      fallback_rungs_tried: expect.arrayContaining(["spot:t2d-standard-16"]),
    });
    const actions = (await events(hostId)).map((e) => e.action);
    expect(actions).toContain("spot_restore_alternate_machine_type");
    expect(actions).not.toContain("spot_restore_fallback_standard");
  });

  it("uses standard only when no Spot option can start", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-00000000000a";
    let pricing = "spot";
    const startHost = jest.fn(async () => {
      if (pricing === "spot") throw new Error("ZONE_RESOURCE_POOL_EXHAUSTED");
    });
    const setMachineType = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel: jest.fn(async (_runtime: any, next: string) => {
            pricing = next;
          }),
          getStatus: jest.fn(async () => "running"),
        },
      },
      creds: {},
    });
    await spotHost(hostId);

    await start(hostId);

    // Spot on t2d, n2d, n2 and c2d, then standard on the desired type.
    expect(startHost).toHaveBeenCalledTimes(5);
    expect(setMachineType).toHaveBeenLastCalledWith(
      expect.anything(),
      "t2d-standard-16",
      {},
    );
    const metadata = await hostMetadata(hostId);
    expect(metadata.effective_pricing_model).toBe("on_demand");
    expect(metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      active_machine_type: "t2d-standard-16",
    });
  });

  it("skips options without regional quota instead of failing on them", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000002";
    const startHost = jest
      .fn<Promise<void>, any[]>()
      .mockRejectedValueOnce(new Error("ZONE_RESOURCE_POOL_EXHAUSTED"))
      .mockResolvedValue(undefined);
    const setMachineType = jest.fn(async () => undefined);
    const setPricingModel = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel,
          getStatus: jest.fn(async () => "running"),
          // No Spot quota left and no standard T2D quota: only standard N2D.
          regionalQuotaHeadroom: jest.fn(async () => ({
            PREEMPTIBLE_CPUS: 0,
            T2D_CPUS: 8,
            N2D_CPUS: 3000,
            N2_CPUS: 0,
            C2D_CPUS: 0,
          })),
        },
      },
      creds: {},
    });
    await spotHost(hostId);

    await start(hostId);

    expect(startHost).toHaveBeenCalledTimes(2);
    expect(setMachineType).toHaveBeenCalledWith(
      expect.anything(),
      "n2d-custom-32-65536",
      {},
    );
    expect(setPricingModel).toHaveBeenLastCalledWith(
      expect.anything(),
      "on_demand",
      {},
    );
    const metadata = await hostMetadata(hostId);
    expect(metadata.effective_pricing_model).toBe("on_demand");
    expect(metadata.spot_recovery_state).toMatchObject({
      phase: "running_standard_fallback",
      active_machine_type: "n2d-custom-32-65536",
    });
    const skipped = (await events(hostId)).filter(
      (e) => e.action === "fallback_rung_skipped",
    );
    expect(
      skipped.map((e) => `${e.runtime.pricing}:${e.runtime.machine_type}`),
    ).toEqual(
      expect.arrayContaining([
        "on_demand:t2d-standard-16",
        "spot:n2d-custom-32-65536",
      ]),
    );
    // A custom type is not in the zone's list: its vCPUs come from its name.
    expect(
      skipped.find((e) => e.runtime.machine_type === "n2d-custom-32-65536")
        ?.runtime.vcpus,
    ).toBe(32);
  });

  it("never throws: schedules a full retry and alerts when every option fails", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000003";
    const startHost = jest.fn(async () => {
      throw new Error("ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS");
    });
    const setMachineType = jest.fn(async () => undefined);
    const setPricingModel = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel,
          getStatus: jest.fn(async () => "running"),
        },
      },
      creds: {},
    });
    await spotHost(hostId);

    await expect(start(hostId)).resolves.toBeUndefined();

    // The next pass starts from the top: desired type, on Spot.
    expect(setMachineType).toHaveBeenLastCalledWith(
      expect.anything(),
      "t2d-standard-16",
      {},
    );
    expect(setPricingModel).toHaveBeenLastCalledWith(
      expect.anything(),
      "spot",
      {},
    );
    expect((await hostMetadata(hostId)).effective_pricing_model).toBe("spot");

    // Spot + standard on t2d, then Spot and standard on n2d, n2 and c2d.
    expect(startHost).toHaveBeenCalledTimes(8);
    const { rows } = await getPool().query(
      "SELECT payload, not_before FROM cloud_vm_work WHERE vm_id=$1 AND action='start' AND state='queued'",
      [hostId],
    );
    expect(rows.map((row) => row.payload.source)).toContain(
      "fallback_ladder_retry",
    );
    const metadata = await hostMetadata(hostId);
    expect(metadata.spot_recovery_state).toMatchObject({
      fallback_ladder_cycle: 1,
      fallback_rungs_tried: [],
    });
    expect(adminAlertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: expect.stringContaining("every recovery option failed"),
      }),
    );
  });

  it("plans from the zone's live machine types, not only the user catalog", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000005";
    // The cached catalog only lists user-selectable types: no c2d at all.
    loadGcpZoneMachineTypesMock.mockResolvedValue([
      { name: "t2d-standard-16", guestCpus: 16, memoryMb: 65536 },
    ]);
    const startHost = jest
      .fn<Promise<void>, any[]>()
      .mockRejectedValueOnce(new Error("ZONE_RESOURCE_POOL_EXHAUSTED"))
      .mockResolvedValue(undefined);
    const setMachineType = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel: jest.fn(async () => undefined),
          getStatus: jest.fn(async () => "running"),
          listZoneMachineTypes: jest.fn(async () => [
            { name: "t2d-standard-16", guestCpus: 16, memoryMb: 65536 },
            { name: "c2d-highcpu-32", guestCpus: 32, memoryMb: 65536 },
          ]),
        },
      },
      creds: {},
    });
    await spotHost(hostId);

    await start(hostId);

    expect(setMachineType).toHaveBeenLastCalledWith(
      expect.anything(),
      "c2d-highcpu-32",
      {},
    );
  });

  it("backs off transient fallback failures without treating them as a return to Spot", async () => {
    // Staging T5: a transient error on the standard rung retried every ~20s
    // as a "return to Spot" with a fixed 15s backoff.
    const hostId = "1a7b2c3d-0000-4000-8000-000000000006";
    // As injected on staging: Spot has no capacity, standard is flaky.
    let pricing = "spot";
    const startHost = jest.fn(async () => {
      throw new Error(
        pricing === "spot" ? "ZONE_RESOURCE_POOL_EXHAUSTED" : "socket hang up",
      );
    });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType: jest.fn(async () => undefined),
          setPricingModel: jest.fn(async (_runtime: any, next: string) => {
            pricing = next;
          }),
          getStatus: jest.fn(async () => "off"),
        },
      },
      creds: {},
    });
    loadGcpZoneMachineTypesMock.mockResolvedValue([]);
    await spotHost(hostId);
    const delays: number[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const before = Date.now();
      await getPool().query(
        "UPDATE project_hosts SET status='off' WHERE id=$1",
        [hostId],
      );
      await start(hostId);
      const { rows } = await getPool().query(
        "SELECT not_before FROM cloud_vm_work WHERE vm_id=$1 AND action='start' AND state='queued'",
        [hostId],
      );
      expect(rows).toHaveLength(1);
      delays.push(new Date(rows[0].not_before).getTime() - before);
      await getPool().query("DELETE FROM cloud_vm_work WHERE vm_id=$1", [
        hostId,
      ]);
    }
    expect(delays[0]).toBeGreaterThanOrEqual(14_000);
    expect(delays[1]).toBeGreaterThanOrEqual(29_000);
    const actions = (await events(hostId)).map((e) => e.action);
    expect(actions).not.toContain("spot_return_started");
    expect((await hostMetadata(hostId)).spot_recovery_state).toMatchObject({
      phase: "retrying_spot",
      transient_retries: 2,
    });
  });

  it("does not offer other families to account-funded hosts", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000004";
    const startHost = jest.fn(async () => {
      throw new Error("ZONE_RESOURCE_POOL_EXHAUSTED");
    });
    const setMachineType = jest.fn(async () => undefined);
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel: jest.fn(async () => undefined),
          getStatus: jest.fn(async () => "running"),
        },
      },
      creds: {},
    });
    await spotHost(hostId);
    await getPool().query(
      `UPDATE project_hosts SET metadata = jsonb_set(metadata, '{billing,funding_mode}', '"account-prepaid"') WHERE id=$1`,
      [hostId],
    );

    await start(hostId);

    expect(setMachineType).not.toHaveBeenCalled();
    expect(startHost).toHaveBeenCalledTimes(2);
  });

  // A provider whose start outcome depends on the instance's current
  // configuration: no T2D Spot capacity, no standard T2D quota.
  function configuredProvider(
    opts: {
      setMachineTypeError?: (type: string) => string | undefined;
    } = {},
  ) {
    const current = { type: "t2d-standard-16", pricing: "spot" };
    const startHost = jest.fn(async () => {
      if (current.type === "t2d-standard-16") {
        throw new Error(
          current.pricing === "spot"
            ? "ZONE_RESOURCE_POOL_EXHAUSTED"
            : "QUOTA_EXCEEDED: Quota 'T2D_CPUS' exceeded.",
        );
      }
    });
    const setMachineType = jest.fn(async (_runtime: any, type: string) => {
      const error = opts.setMachineTypeError?.(type);
      if (error) throw new Error(error);
      current.type = type;
    });
    const setPricingModel = jest.fn(async (_runtime: any, pricing: string) => {
      current.pricing = pricing;
    });
    getProviderContextMock.mockResolvedValue({
      entry: {
        provider: {
          startHost,
          setMachineType,
          setPricingModel,
          getStatus: jest.fn(async () => "running"),
        },
      },
      creds: {},
    });
    return { current, startHost, setMachineType };
  }

  async function startAgain(hostId: string) {
    await getPool().query("UPDATE project_hosts SET status='off' WHERE id=$1", [
      hostId,
    ]);
    await start(hostId);
  }

  it("keeps configured Spot alternates when machine-type discovery fails", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000007";
    loadGcpZoneMachineTypesMock.mockResolvedValue([]);
    loadGcpCatalogPricesMock.mockRejectedValue(
      new Error("catalog unavailable"),
    );
    const { current } = configuredProvider();
    await spotHost(hostId);
    await getPool().query(
      `UPDATE project_hosts SET metadata = jsonb_set(metadata, '{spot_recovery_policy}', '{"alternate_spot_machine_types":["n2d-standard-32"]}') WHERE id=$1`,
      [hostId],
    );

    await start(hostId);

    expect(current).toEqual({ type: "n2d-standard-32", pricing: "spot" });
    expect((await hostMetadata(hostId)).spot_recovery_state).toMatchObject({
      active_machine_type: "n2d-standard-32",
    });
  });

  it("retries an option whose machine-type switch failed transiently", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000008";
    let flaky = 1;
    const { current } = configuredProvider({
      setMachineTypeError: (type) =>
        type === "n2d-custom-32-65536" && flaky-- > 0
          ? "socket hang up"
          : undefined,
    });
    await spotHost(hostId);

    await start(hostId);

    let state = (await hostMetadata(hostId)).spot_recovery_state;
    expect(state.fallback_rungs_tried).not.toContain(
      "spot:n2d-custom-32-65536",
    );
    expect(state).toMatchObject({
      transient_rung: "spot:n2d-custom-32-65536",
      transient_retries: 1,
    });
    const { rows } = await getPool().query(
      "SELECT 1 FROM cloud_vm_work WHERE vm_id=$1 AND action='start' AND state='queued'",
      [hostId],
    );
    expect(rows).toHaveLength(1);

    // The follow-up gets back to the same option instead of skipping it.
    await startAgain(hostId);

    expect(current).toEqual({ type: "n2d-custom-32-65536", pricing: "spot" });
    state = (await hostMetadata(hostId)).spot_recovery_state;
    expect(state.active_machine_type).toBe("n2d-custom-32-65536");
  });

  it("moves on from an option that keeps failing transiently", async () => {
    const hostId = "1a7b2c3d-0000-4000-8000-000000000009";
    const { current } = configuredProvider({
      setMachineTypeError: (type) =>
        type === "n2d-custom-32-65536" ? "socket hang up" : undefined,
    });
    await spotHost(hostId);

    await start(hostId);
    for (let pass = 1; pass < 5 && current.type === "t2d-standard-16"; pass++) {
      await startAgain(hostId);
    }

    // Four retries of n2d, then the next option (n2) on Spot.
    expect(current).toEqual({ type: "n2-custom-32-65536", pricing: "spot" });
    const state = (await hostMetadata(hostId)).spot_recovery_state;
    expect(state.fallback_rungs_tried).toContain("spot:n2d-custom-32-65536");
  });
});

describe("a restart the provider refuses (Nebius Spot while it is off)", () => {
  const hostId = "5a1f0c2e-9b7d-4e61-8f3a-2c4d6e8f0a1b";
  const REFUSAL =
    "Nebius Spot is unavailable until spot pricing support lands; use Standard pricing";
  const provider = () => ({
    restartHost: jest.fn(async () => undefined),
    stopHost: jest.fn(async () => undefined),
    startHost: jest.fn(async () => undefined),
    startRefusal: jest.fn(async () => REFUSAL),
  });
  const seed = async (status: string, last_seen: Date | undefined) =>
    await upsertProjectHost({
      id: hostId,
      name: "Nebius spot host",
      region: "eu-north1",
      status,
      last_seen,
      metadata: {
        owner: "acct-owner",
        desired_state: "running",
        last_action: "restart",
        last_action_status: "pending",
        machine: { cloud: "nebius", machine_type: "1gpu-16vcpu-200gb" },
        effective_pricing_model: "spot",
        runtime: { provider: "nebius", instance_id: "instance-1" },
      },
    } as any);
  const run = async (
    action: "restart" | "hard_restart",
    payload: Record<string, any> = {},
  ) => {
    const { cloudHostHandlers } = await import("./host-work");
    await cloudHostHandlers[action]({
      id: `work-${action}`,
      vm_id: hostId,
      action,
      payload: { provider: "nebius", ...payload },
    } as any);
  };
  const read = async () =>
    (
      await getPool().query(
        "SELECT status, last_seen, metadata FROM project_hosts WHERE id=$1",
        [hostId],
      )
    ).rows[0];

  it("settles a queued restart (status restarting, no last_seen) to running without inventing a heartbeat, and records why", async () => {
    const p = provider();
    getProviderContextMock.mockResolvedValue({
      entry: { provider: p, capabilities: { supportsStop: true } },
      creds: {},
    });
    const contentDns = await import("./host-content-dns");
    const releaseDns = jest
      .spyOn(contentDns, "releaseHostContentDns")
      .mockResolvedValue(undefined as any);
    // as the restart API leaves it before queueing
    await seed("restarting", undefined);
    await getPool().query(
      "UPDATE project_hosts SET last_seen=NULL WHERE id=$1",
      [hostId],
    );

    await run("restart", { prior_status: "running" });

    expect(p.restartHost).not.toHaveBeenCalled();
    expect(p.stopHost).not.toHaveBeenCalled();
    expect(p.startHost).not.toHaveBeenCalled();
    expect(releaseDns).not.toHaveBeenCalled();
    const row = await read();
    expect(row.status).toBe("running");
    // no heartbeat happened, so the host must not look healthy for placement
    expect(row.last_seen).toBeNull();
    expect(row.metadata.last_action_status).toBe("failure");
    expect(row.metadata.last_action_error).toBe(REFUSAL);
    releaseDns.mockRestore();
  });

  it("an errored, disconnected host goes back to error without a heartbeat after the refusal", async () => {
    const p = provider();
    getProviderContextMock.mockResolvedValue({
      entry: { provider: p, capabilities: { supportsStop: true } },
      creds: {},
    });
    // restart is allowed from error; the API then stores restarting and
    // clears last_seen before queueing
    await seed("error", new Date("2026-10-27T01:00:00.000Z"));
    await getPool().query(
      "UPDATE project_hosts SET status='restarting', last_seen=NULL WHERE id=$1",
      [hostId],
    );

    await run("restart", { prior_status: "error" });

    expect(p.restartHost).not.toHaveBeenCalled();
    const row = await read();
    expect(row.status).toBe("error");
    expect(row.last_seen).toBeNull();
    const fresh = await getPool().query(
      "SELECT 1 FROM project_hosts WHERE id=$1 AND status='running' AND last_seen > NOW() - interval '2 minutes'",
      [hostId],
    );
    expect(fresh.rowCount).toBe(0);
    expect(row.metadata.last_action_status).toBe("failure");
  });

  it("leaves an already-running host's status and last_seen untouched", async () => {
    const p = provider();
    getProviderContextMock.mockResolvedValue({
      entry: { provider: p, capabilities: { supportsStop: true } },
      creds: {},
    });
    const lastSeen = new Date("2026-10-27T03:00:00.000Z");
    await seed("running", lastSeen);

    await run("hard_restart");

    expect(p.restartHost).not.toHaveBeenCalled();
    const row = await read();
    expect(row.status).toBe("running");
    expect(new Date(row.last_seen).toISOString()).toBe(lastSeen.toISOString());
  });

  it("(control) a failed instance lookup is not a refusal: the restart fails and can retry", async () => {
    const p = provider();
    p.startRefusal.mockRejectedValue(new Error("provider unavailable"));
    getProviderContextMock.mockResolvedValue({
      entry: { provider: p, capabilities: { supportsStop: true } },
      creds: {},
    });
    await seed("restarting", undefined);
    await expect(run("restart")).rejects.toThrow(/provider unavailable/);
    expect(p.restartHost).not.toHaveBeenCalled();
  });
});

describe("work queued for a Hyperstack project host (turned off in this version)", () => {
  const hostId = "7d3c1f0e-5a6b-4c2d-9e8f-0a1b2c3d4e5f";
  const seed = async (runtime: boolean) =>
    await upsertProjectHost({
      id: hostId,
      name: "Hyperstack host",
      region: "CANADA-1",
      status: "running",
      public_url: "https://hs.example.test",
      internal_url: "https://hs.example.test",
      ssh_server: "192.0.2.20:2222",
      metadata: {
        owner: "acct-owner",
        machine: { cloud: "hyperstack", machine_type: "n1-cpu-small" },
        ...(runtime
          ? {
              runtime: {
                provider: "hyperstack",
                instance_id: "1234",
                public_ip: "192.0.2.20",
                metadata: { data_volume_id: 42 },
              },
            }
          : {}),
      },
    });
  const snapshot = async () =>
    (
      await getPool().query(
        `SELECT status, public_url, internal_url, ssh_server, last_seen, metadata
           FROM project_hosts WHERE id=$1`,
        [hostId],
      )
    ).rows[0];

  it.each([
    ["stop", true],
    ["stop", false],
    ["start", true],
    ["delete", true],
    ["delete", false],
    ["provision", false],
  ] as const)(
    "%s (runtime id: %s): refused before anything is changed; no provider call, no cleanup, no state or error write",
    async (action, runtime) => {
      await seed(runtime);
      const before = await snapshot();
      getProviderContextMock.mockClear();
      removeHostSshKnownHostAliasMock.mockClear();
      const { cloudHostHandlers } = await import("./host-work");
      const handler = (cloudHostHandlers as any)[action];
      await expect(
        handler({
          id: `hs-${action}`,
          vm_id: hostId,
          action,
          payload: { provider: "hyperstack" },
        }),
      ).rejects.toThrow(/Hyperstack project hosts are turned off/);
      expect(getProviderContextMock).not.toHaveBeenCalled();
      expect(removeHostSshKnownHostAliasMock).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    },
  );
});

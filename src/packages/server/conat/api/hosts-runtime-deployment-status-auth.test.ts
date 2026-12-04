/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub entry point for host deployment status: sizes stay off unless an
// admin asks for them, and a refused request never reaches the host.

import getPool from "@cocalc/database/pool";
import { listProjectHostRuntimeDeployments } from "@cocalc/database/postgres/project-host-runtime-deployments";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { getRoutedHostControlClient } from "@cocalc/server/project-host/client";

import { loadTrustedEffectiveRuntimeDeployments } from "./host-software-admin";
import { getHostRuntimeDeploymentStatus } from "./hosts";
import { resetSizedInventoryStateForTests } from "./hosts-runtime-deployment-status";

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("@cocalc/server/inter-bay/host-owned-here", () => ({
  ...jest.requireActual("@cocalc/server/inter-bay/host-owned-here"),
  assertHostOwnedHere: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/project-host/client", () => ({
  ...jest.requireActual("@cocalc/server/project-host/client"),
  getRoutedHostControlClient: jest.fn(),
}));

jest.mock("@cocalc/database/postgres/project-host-runtime-deployments", () => ({
  ...jest.requireActual(
    "@cocalc/database/postgres/project-host-runtime-deployments",
  ),
  listProjectHostRuntimeDeployments: jest.fn(),
}));

jest.mock("./host-software-admin", () => ({
  ...jest.requireActual("./host-software-admin"),
  loadTrustedEffectiveRuntimeDeployments: jest.fn(),
}));

const HOST_ID = "00000000-0000-4000-8000-0000000000aa";
const OWNER = "00000000-0000-4000-8000-0000000000bb";
const ADMIN = "00000000-0000-4000-8000-0000000000cc";

const mockIsAdmin = jest.mocked(isAdmin);
const mockGetRoutedHostControlClient = jest.mocked(getRoutedHostControlClient);

let client: {
  getManagedComponentStatus: jest.Mock;
  getInstalledRuntimeArtifacts: jest.Mock;
  getHostAgentStatus: jest.Mock;
};

beforeEach(() => {
  resetSizedInventoryStateForTests();
  jest.mocked(getPool).mockReturnValue({
    query: jest.fn(async () => ({
      rows: [
        {
          id: HOST_ID,
          status: "running",
          metadata: { owner: OWNER },
        },
      ],
    })),
  } as any);
  jest.mocked(listProjectHostRuntimeDeployments).mockResolvedValue([]);
  jest.mocked(loadTrustedEffectiveRuntimeDeployments).mockResolvedValue([]);
  mockIsAdmin.mockReset();
  mockIsAdmin.mockImplementation(
    async (account_id: string) => account_id === ADMIN,
  );
  client = {
    getManagedComponentStatus: jest.fn(async () => []),
    getInstalledRuntimeArtifacts: jest.fn(async () => []),
    getHostAgentStatus: jest.fn(async () => undefined),
  };
  mockGetRoutedHostControlClient.mockReset();
  mockGetRoutedHostControlClient.mockResolvedValue(client as any);
});

function sizedCalls(): number {
  return client.getInstalledRuntimeArtifacts.mock.calls.filter(
    ([opts]) => opts?.include_sizes === true,
  ).length;
}

describe("include_sizes callers", () => {
  const { readFileSync } = jest.requireActual("fs");
  const { join } = jest.requireActual("path");
  const src = (rel: string) => readFileSync(join(__dirname, rel), "utf8");

  it("internal status readers never pass include_sizes", () => {
    for (const rel of [
      "./hosts-runtime-deployment-execution.ts",
      "./hosts-runtime-deployment-queue.ts",
      "../../hosts/runtime-fleet-rollout-worker.ts",
    ]) {
      expect(src(rel)).not.toContain("include_sizes");
    }
  });

  it("the hub only forwards a resolved (admin-checked) include_sizes", () => {
    const hosts = src("./hosts.ts");
    const forwarded = hosts.match(/include_sizes:[^,\n]*/g) ?? [];
    expect(forwarded).toEqual([
      "include_sizes: await resolveRuntimeStatusIncludeSizes({",
    ]);
  });
});

describe("getHostRuntimeDeploymentStatus include_sizes", () => {
  it("omits sizes by default (host get, rollout worker, deployment execution)", async () => {
    await getHostRuntimeDeploymentStatus({ account_id: OWNER, id: HOST_ID });
    await getHostRuntimeDeploymentStatus({ account_id: ADMIN, id: HOST_ID });
    expect(client.getInstalledRuntimeArtifacts).toHaveBeenCalledTimes(2);
    for (const [opts] of client.getInstalledRuntimeArtifacts.mock.calls) {
      expect(opts).toEqual({ include_sizes: false });
    }
  });

  it("refuses sizes for a non-admin host owner before contacting the host", async () => {
    await expect(
      getHostRuntimeDeploymentStatus({
        account_id: OWNER,
        id: HOST_ID,
        include_sizes: true,
      }),
    ).rejects.toThrow("only available to admins");
    expect(mockIsAdmin).toHaveBeenCalledWith(OWNER);
    expect(mockGetRoutedHostControlClient).not.toHaveBeenCalled();
    expect(client.getInstalledRuntimeArtifacts).not.toHaveBeenCalled();
  });

  it("walks sizes for an admin who opts in", async () => {
    await getHostRuntimeDeploymentStatus({
      account_id: ADMIN,
      id: HOST_ID,
      include_sizes: true,
    });
    expect(sizedCalls()).toBe(1);
  });

  it("shares one walk between concurrent admin requests", async () => {
    let release: (value: any[]) => void = () => {};
    client.getInstalledRuntimeArtifacts.mockImplementation(
      (opts?: { include_sizes?: boolean }) =>
        opts?.include_sizes
          ? new Promise<any[]>((resolve) => {
              release = resolve;
            })
          : Promise.resolve([]),
    );
    const calls = [1, 2, 3].map(() =>
      getHostRuntimeDeploymentStatus({
        account_id: ADMIN,
        id: HOST_ID,
        include_sizes: true,
      }),
    );
    for (let i = 0; i < 100 && sizedCalls() === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    release([]);
    await Promise.all(calls);
    expect(sizedCalls()).toBe(1);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack is no longer a project-host provider (only a managed VM
// provider): the provider context refuses it, whatever the settings say, and
// the reconcile never decides a host's data volume is missing from a list
// read. (Actions on a leftover Hyperstack host row are refused before
// anything changes: project-host-provider-offered.ts.)

const mockSettings: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSettings }),
}));
jest.mock("./ssh-key", () => ({
  getHostSshPublicKeys: async () => ["ssh-ed25519 AAAA test"],
}));
const mockGetVolumes = jest.fn(async () => []);
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  ...jest.requireActual("@cocalc/cloud/hyperstack/client"),
  getVolumes: () => mockGetVolumes(),
}));

import { getProviderContext } from "./provider-context";
import { getServerProvider } from "./providers";
import { dataDiskStatus } from "./reconcile";

describe("Hyperstack project hosts are turned off", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockSettings)) delete mockSettings[k];
    Object.assign(mockSettings, {
      project_hosts_hyperstack_enabled: true,
      hyperstack_api_key: "synthetic-key",
    });
  });

  it("the provider context refuses, even with the setting on and a key set", async () => {
    await expect(getProviderContext("hyperstack")).rejects.toThrow(
      "unsupported cloud provider hyperstack",
    );
  });

  it("no project-host provider entry, so no catalog is fetched", () => {
    expect(getServerProvider("hyperstack")).toBeUndefined();
  });

  it("the reconcile never reports a host's data volume missing from a list read", async () => {
    mockGetVolumes.mockClear();
    await expect(
      dataDiskStatus(
        "hyperstack" as any,
        {
          id: "host-1",
          metadata: { runtime: { metadata: { data_volume_id: 42 } } },
        } as any,
        {},
      ),
    ).resolves.toBe("unknown");
    // (a guard: the reconcile must never go back to deciding from a
    //  Hyperstack list read)
    expect(mockGetVolumes).not.toHaveBeenCalled();
  });
});

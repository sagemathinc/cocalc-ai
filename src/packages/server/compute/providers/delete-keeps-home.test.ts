/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a managed VM keeps its home volume at the provider too: each
// adapter deletes the instance with preserveDataDisk. (The GCP cloud keeps a
// preserved shared/home disk with autoDelete: false, which
// packages/cloud/test/gcp.test.ts checks; worker-home-volume-retained.test.ts
// checks that the worker only detaches the volume row.)

jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  return {
    ...actual,
    GcpProvider: jest.fn(() => ({
      deleteHost: jest.fn(async () => undefined),
      deletePersistentBootDisk: jest.fn(async () => undefined),
    })),
    NebiusProvider: jest.fn(() => ({
      deleteInstanceOnly: jest.fn(async () => undefined),
      deleteHost: jest.fn(async () => undefined),
    })),
  };
});

import { getComputeProviderAdapter } from ".";

const runtime = { provider: "gcp", instance_id: "i-1", ssh_user: "user" };
const creds = { fake: true };

it.each(["gcp", "nebius"] as const)(
  "%s deletes the instance with preserveDataDisk, and its boot disk only once it is gone",
  async (provider) => {
    const cloud =
      jest.requireMock("@cocalc/cloud")[
        provider === "gcp" ? "GcpProvider" : "NebiusProvider"
      ].mock.results[0].value;
    const { deleteVm } = getComputeProviderAdapter(provider);
    const bootDisk =
      provider === "gcp" ? cloud.deletePersistentBootDisk : cloud.deleteHost;
    const exists = new Error("still exists");
    await expect(
      deleteVm({ ...runtime, provider } as any, creds, async () => {
        throw exists;
      }),
    ).rejects.toBe(exists);
    expect(bootDisk).not.toHaveBeenCalled();
    await deleteVm({ ...runtime, provider } as any, creds, async () => {});
    expect(bootDisk).toHaveBeenCalledTimes(1);
    expect(cloud.deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "i-1" }),
      creds,
      { preserveDataDisk: true },
    );
  },
);

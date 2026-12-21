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
      deleteHost: jest.fn(async () => undefined),
    })),
  };
});

import { getComputeProviderAdapter } from ".";

const runtime = { provider: "gcp", instance_id: "i-1", ssh_user: "user" };
const creds = { fake: true };

it.each(["gcp", "nebius"] as const)(
  "%s deletes the instance with preserveDataDisk",
  async (provider) => {
    const cloud =
      jest.requireMock("@cocalc/cloud")[
        provider === "gcp" ? "GcpProvider" : "NebiusProvider"
      ].mock.results[0].value;
    await getComputeProviderAdapter(provider).deleteVm(
      { ...runtime, provider } as any,
      creds,
    );
    expect(cloud.deleteHost).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: "i-1" }),
      creds,
      { preserveDataDisk: true },
    );
  },
);

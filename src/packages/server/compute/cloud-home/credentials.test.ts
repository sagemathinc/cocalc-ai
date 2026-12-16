/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";

const r2 = {
  account_id: "acct",
  api_token: "api-token-SECRET",
  parent_access_key_id: "parent-vm-home",
};

function okFetch() {
  return jest.fn(
    async (_url: any, _init?: any) =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            accessKeyId: "tmp-access-id",
            secretAccessKey: "tmp-secret-SECRET",
            sessionToken: "tmp-session-SECRET",
          },
        }),
        { status: 200 },
      ),
  );
}

const base = {
  r2,
  bucket: "lite-vm-home",
  volume_id: "v1a2b3",
  vm_id: "vm-42",
  now: () => new Date("2026-12-16T12:00:00Z"),
};

test("a volume's credential covers exactly its two prefixes", () => {
  expect(cloudVolumePrefixes("v1a2b3")).toEqual([
    "vols/v1a2b3/",
    "lock/vols/v1a2b3/",
  ]);
  for (const bad of ["", "../x", "a/b", "A", "-x", "x y"]) {
    expect(() => cloudVolumePrefixes(bad)).toThrow("invalid cloud volume id");
  }
});

test("mint asks for read-write on both prefixes and logs without secrets", async () => {
  const fetch_impl = okFetch();
  const log = jest.fn();
  const creds = await mintCloudVolumeCredentials({
    ...base,
    role: "home",
    reason: "start",
    fetch_impl: fetch_impl as any,
    log,
  });
  expect(creds.expires_at.toISOString()).toBe("2026-12-16T15:00:00.000Z");
  const body = JSON.parse(fetch_impl.mock.calls[0][1].body);
  expect(body).toEqual({
    bucket: "lite-vm-home",
    parentAccessKeyId: "parent-vm-home",
    permission: "object-read-write",
    ttlSeconds: 10800,
    prefixes: ["vols/v1a2b3/", "lock/vols/v1a2b3/"],
  });
  expect(log).toHaveBeenCalledTimes(1);
  const [message, record] = log.mock.calls[0];
  expect(message).toBe("cloud-home: R2 credential minted");
  expect(record).toEqual({
    event: "mint",
    access_key_id: "tmp-access-id",
    parent_access_key_id: "parent-vm-home",
    bucket: "lite-vm-home",
    volume_id: "v1a2b3",
    role: "home",
    vm_id: "vm-42",
    permission: "object-read-write",
    prefixes: ["vols/v1a2b3/", "lock/vols/v1a2b3/"],
    reason: "start",
    expires_at: "2026-12-16T15:00:00.000Z",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
});

test("base volumes are read-only", async () => {
  const fetch_impl = okFetch();
  await mintCloudVolumeCredentials({
    ...base,
    role: "base",
    reason: "start",
    fetch_impl: fetch_impl as any,
    log: jest.fn(),
  });
  expect(JSON.parse(fetch_impl.mock.calls[0][1].body).permission).toBe(
    "object-read-only",
  );
  await expect(
    mintCloudVolumeCredentials({
      ...base,
      role: "base",
      reason: "start",
      permission: "object-read-write",
      fetch_impl: fetch_impl as any,
      log: jest.fn(),
    }),
  ).rejects.toThrow("a base volume is read-only");
});

test("a failed mint is logged as a warning and rethrown", async () => {
  const fetch_impl = jest.fn(
    async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        }),
        { status: 403 },
      ),
  );
  const log = jest.fn();
  await expect(
    mintCloudVolumeCredentials({
      ...base,
      role: "home",
      reason: "refresh",
      fetch_impl: fetch_impl as any,
      log,
    }),
  ).rejects.toThrow("(403)");
  expect(log.mock.calls[0][1]).toMatchObject({
    event: "mint-failed",
    volume_id: "v1a2b3",
    reason: "refresh",
  });
  expect(log.mock.calls[0][1].access_key_id).toBeUndefined();
  expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
});

test("retire logs the key id and until when it stays valid", () => {
  const log = jest.fn();
  retireCloudVolumeCredentials({
    credentials: {
      access_key_id: "tmp-access-id",
      expires_at: new Date("2026-12-16T15:00:00Z"),
    },
    parent_access_key_id: "parent-vm-home",
    bucket: "lite-vm-home",
    volume_id: "v1a2b3",
    role: "ckpt",
    vm_id: "vm-42",
    reason: "stop",
    log,
  });
  expect(log.mock.calls[0][1]).toMatchObject({
    event: "retire",
    access_key_id: "tmp-access-id",
    role: "ckpt",
    reason: "stop",
    expires_at: "2026-12-16T15:00:00.000Z",
  });
});

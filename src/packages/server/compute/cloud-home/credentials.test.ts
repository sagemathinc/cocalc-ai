/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const mockAuditEvents: any[] = [];
let mockAuditFails = false;
jest.mock("./audit", () => ({
  recordCloudVolumeEvent: async (event: any) => {
    if (mockAuditFails) throw new Error("database down");
    mockAuditEvents.push(event);
    return true;
  },
}));

beforeEach(() => {
  mockAuditEvents.length = 0;
  mockAuditFails = false;
});

import {
  cloudCredentialId,
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import { cloudHomeConfigFromSettings } from "./config";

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
    credential_id: cloudCredentialId("tmp-session-SECRET"),
    parent_access_key_id: "parent-vm-home",
    bucket: "lite-vm-home",
    volume_id: "v1a2b3",
    role: "home",
    vm_id: "vm-42",
    permission: "object-read-write",
    prefixes: ["vols/v1a2b3/", "lock/vols/v1a2b3/"],
    reason: "start",
    expires_at: "2026-12-16T15:00:00.000Z",
    ended_by: "2026-12-16T15:05:00.000Z",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
});

test("a slow answer: replaced early, but not taken for expired early", async () => {
  // Its lifetime may have begun as late as the answer came.
  let time = new Date("2026-12-16T12:00:00Z");
  const fetch_impl = jest.fn(async () => {
    time = new Date("2026-12-16T12:50:00Z");
    return await okFetch()("");
  });
  const { expires_at } = await mintCloudVolumeCredentials({
    ...base,
    now: () => time,
    role: "home",
    reason: "start",
    fetch_impl: fetch_impl as any,
    log: jest.fn(),
  });
  expect(expires_at.toISOString()).toBe("2026-12-16T15:00:00.000Z");
  expect(mockAuditEvents[0].details).toMatchObject({
    expires_at: "2026-12-16T15:00:00.000Z",
    ended_by: "2026-12-16T15:55:00.000Z",
  });
});

test("a credential that only reads HEAD is read-only, and its retirement says so", async () => {
  const fetch_impl = okFetch();
  const log = jest.fn();
  const verify = {
    ...base,
    role: "home" as const,
    reason: "verify" as const,
    fetch_impl: fetch_impl as any,
    log,
  };
  const creds = await mintCloudVolumeCredentials(verify);
  expect(creds.permission).toBe("object-read-only");
  expect(JSON.parse(fetch_impl.mock.calls[0][1].body).permission).toBe(
    "object-read-only",
  );
  // no caller can ask for more
  await expect(
    mintCloudVolumeCredentials({ ...verify, permission: "object-read-write" }),
  ).rejects.toThrow("must be read-only");
  expect(fetch_impl).toHaveBeenCalledTimes(1);
  // the audit of its end names what was minted, whatever ends it
  for (const reason of ["verify", "volume-deleted"] as const) {
    await retireCloudVolumeCredentials({
      credentials: creds,
      parent_access_key_id: r2.parent_access_key_id,
      bucket: base.bucket,
      volume_id: base.volume_id,
      role: "home",
      vm_id: base.vm_id,
      reason,
      log,
    });
  }
  expect(log.mock.calls.map(([, r]) => [r.event, r.permission])).toEqual([
    ["mint", "object-read-only"],
    ["retire", "object-read-only"],
    ["retire", "object-read-only"],
  ]);
  expect(mockAuditEvents.map((e) => e.details.permission)).toEqual([
    "object-read-only",
    "object-read-only",
    "object-read-only",
  ]);
});

test("no credential is minted for a role other than home", async () => {
  const fetch_impl = okFetch();
  await expect(
    mintCloudVolumeCredentials({
      ...base,
      role: "ckpt" as any,
      reason: "start",
      fetch_impl: fetch_impl as any,
      log: jest.fn(),
    }),
  ).rejects.toThrow("unsupported cloud volume role");
  expect(fetch_impl).not.toHaveBeenCalled();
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

test("retire logs the key id and until when it stays valid", async () => {
  const log = jest.fn();
  await retireCloudVolumeCredentials({
    credentials: {
      access_key_id: "tmp-access-id",
      credential_id: "c0ffee0123456789",
      expires_at: new Date("2026-12-16T15:00:00Z"),
      permission: "object-read-write",
    },
    parent_access_key_id: "parent-vm-home",
    bucket: "lite-vm-home",
    volume_id: "v1a2b3",
    role: "home",
    vm_id: "vm-42",
    reason: "stop",
    log,
  });
  expect(log.mock.calls[0][1]).toMatchObject({
    event: "retire",
    access_key_id: "tmp-access-id",
    credential_id: "c0ffee0123456789",
    role: "home",
    reason: "stop",
    permission: "object-read-write",
    expires_at: "2026-12-16T15:00:00.000Z",
  });
});

describe("durable audit of credentials (compute_resource_events)", () => {
  const VOLUME = "44444444-4444-4444-8444-444444444444";

  test("a mint, a failed mint and a retirement each write an ids-only row", async () => {
    const creds = await mintCloudVolumeCredentials({
      ...base,
      volume_id: VOLUME,
      role: "home",
      reason: "start",
      fetch_impl: okFetch() as any,
      log: jest.fn(),
    });
    await expect(
      mintCloudVolumeCredentials({
        ...base,
        volume_id: VOLUME,
        role: "home",
        reason: "refresh",
        fetch_impl: jest.fn(
          async () =>
            new Response(JSON.stringify({ success: false }), { status: 403 }),
        ) as any,
        log: jest.fn(),
      }),
    ).rejects.toThrow();
    await retireCloudVolumeCredentials({
      credentials: creds,
      parent_access_key_id: r2.parent_access_key_id,
      bucket: "lite-vm-home",
      volume_id: VOLUME,
      role: "home",
      vm_id: "vm-42",
      reason: "stop",
      log: jest.fn(),
    });
    expect(mockAuditEvents.map((e) => [e.action, e.status])).toEqual([
      ["cloud_home_credential_minted", "success"],
      ["cloud_home_credential_mint_failed", "failure"],
      ["cloud_home_credential_retired", "success"],
    ]);
    expect(mockAuditEvents[0]).toMatchObject({
      volume_id: VOLUME,
      actor_kind: "system",
      idempotency_key: `cloud-home-credential:mint:${creds.credential_id}`,
      details: {
        vm_id: "vm-42",
        role: "home",
        reason: "start",
        permission: "object-read-write",
        credential_id: creds.credential_id,
        expires_at: "2026-12-16T15:00:00.000Z",
        ended_by: "2026-12-16T15:05:00.000Z",
      },
    });
    expect(mockAuditEvents[1].details.credential_id).toBeNull();
    expect(mockAuditEvents[2].details).toMatchObject({
      reason: "stop",
      credential_id: creds.credential_id,
    });
    // ids only: no secret, token, key id or error text
    const text = JSON.stringify(mockAuditEvents);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("tmp-access-id");
    expect(text).not.toContain("403");
  });

  test("a mint the audit can't record is not used", async () => {
    mockAuditFails = true;
    await expect(
      mintCloudVolumeCredentials({
        ...base,
        volume_id: VOLUME,
        role: "home",
        reason: "start",
        fetch_impl: okFetch() as any,
        log: jest.fn(),
      }),
    ).rejects.toThrow("not using it");
  });

  test("a retirement the audit can't record still completes (logged)", async () => {
    mockAuditFails = true;
    const log = jest.fn();
    await expect(
      retireCloudVolumeCredentials({
        credentials: {
          access_key_id: "a",
          credential_id: "c0ffee0123456789",
          expires_at: new Date("2026-12-16T15:00:00Z"),
          permission: "object-read-write",
        },
        parent_access_key_id: "p",
        bucket: "b",
        volume_id: VOLUME,
        role: "home",
        vm_id: "vm-42",
        reason: "stop",
        log,
      }),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("cloud /home configuration", () => {
  const settings = {
    r2_account_id: "acct",
    r2_api_token: "admin-token",
    r2_access_key_id: "backup-key",
    managed_vm_home_r2_access_key_id: "vm-home-key",
    r2_bucket_prefix: "site",
  };

  test("uses the dedicated key id and the site's bucket prefix", () => {
    expect(cloudHomeConfigFromSettings(settings)).toEqual({
      r2: {
        account_id: "acct",
        api_token: "admin-token",
        parent_access_key_id: "vm-home-key",
      },
    });
  });

  test("is off until everything is set", () => {
    for (const name of [
      "r2_account_id",
      "r2_api_token",
      "managed_vm_home_r2_access_key_id",
    ]) {
      expect(
        cloudHomeConfigFromSettings({ ...settings, [name]: " " }),
      ).toBeUndefined();
    }
  });

  test("refuses the project-backup key as the parent", () => {
    expect(() =>
      cloudHomeConfigFromSettings({
        ...settings,
        managed_vm_home_r2_access_key_id: "backup-key",
      }),
    ).toThrow("its own R2 access key");
  });
});

test("a credential to measure a volume can't be one that writes", async () => {
  const fetch_impl = okFetch();
  const opts = {
    ...base,
    role: "home" as const,
    reason: "measure" as const,
    fetch_impl: fetch_impl as any,
  };
  await expect(
    mintCloudVolumeCredentials({ ...opts, permission: "object-read-write" }),
  ).rejects.toThrow("must be read-only");
  expect(fetch_impl).not.toHaveBeenCalled();
  expect((await mintCloudVolumeCredentials(opts)).permission).toBe(
    "object-read-only",
  );
  expect(JSON.parse(fetch_impl.mock.calls[0][1].body).permission).toBe(
    "object-read-only",
  );
});

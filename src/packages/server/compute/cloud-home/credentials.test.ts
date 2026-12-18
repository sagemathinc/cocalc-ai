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
  freshCredentialRetryDelay,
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
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
});

test("the mint's signal reaches its request (a measurement's deadline cancels it)", async () => {
  const fetch_impl = okFetch();
  const controller = new AbortController();
  await mintCloudVolumeCredentials({
    ...base,
    role: "home",
    reason: "measure",
    permission: "object-read-only",
    fetch_impl: fetch_impl as any,
    signal: controller.signal,
    log: () => {},
  });
  expect(fetch_impl.mock.calls[0][1].signal).toBe(controller.signal);
  // aborted: the mint fails, even if the response arrived
  controller.abort(new Error("deadline"));
  await expect(
    mintCloudVolumeCredentials({
      ...base,
      role: "home",
      reason: "measure",
      permission: "object-read-only",
      fetch_impl: okFetch() as any,
      signal: controller.signal,
      log: () => {},
    }),
  ).rejects.toThrow("deadline");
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

test("retire logs the key id and until when it stays valid", async () => {
  const log = jest.fn();
  await retireCloudVolumeCredentials({
    credentials: {
      access_key_id: "tmp-access-id",
      credential_id: "c0ffee0123456789",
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
    credential_id: "c0ffee0123456789",
    role: "ckpt",
    reason: "stop",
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

describe("retrying a just-minted credential", () => {
  const minted_at = new Date("2026-12-16T12:00:00Z");
  const at = (ms: number) => new Date(minted_at.getTime() + ms);

  test("AccessDenied right after minting is retried a bounded number of times", () => {
    const delays: number[] = [];
    let elapsed = 1000;
    for (let attempt = 1; ; attempt++) {
      const d = freshCredentialRetryDelay({
        minted_at,
        now: at(elapsed),
        attempt,
        status: 403,
        error_code: "AccessDenied",
      });
      if (d == null) break;
      delays.push(d);
      elapsed += d;
    }
    expect(delays).toEqual([2000, 3000, 5000]);
    expect(delays.reduce((a, b) => a + b, 0)).toBe(10_000);
  });

  test("never retried once the credential is older than 30 s", () => {
    expect(
      freshCredentialRetryDelay({
        minted_at,
        now: at(31_000),
        attempt: 1,
        status: 403,
        error_code: "AccessDenied",
      }),
    ).toBeUndefined();
  });

  test("rotation and revocation errors are final at once", () => {
    for (const error_code of ["SignatureDoesNotMatch", "InvalidAccessKeyId"]) {
      expect(
        freshCredentialRetryDelay({
          minted_at,
          now: at(1000),
          attempt: 1,
          status: 403,
          error_code,
        }),
      ).toBeUndefined();
    }
    expect(
      freshCredentialRetryDelay({
        minted_at,
        now: at(1000),
        attempt: 1,
        status: 500,
        error_code: "InternalError",
      }),
    ).toBeUndefined();
  });
});

describe("cloud /home configuration", () => {
  const { cloudHomeConfigFromSettings } = require("./config");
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
      bucketPrefix: "site",
    });
  });

  test("is off until everything is set", () => {
    for (const name of [
      "r2_account_id",
      "r2_api_token",
      "managed_vm_home_r2_access_key_id",
      "r2_bucket_prefix",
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

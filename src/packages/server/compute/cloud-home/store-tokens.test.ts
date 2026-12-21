/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const mockAuditEvents: any[] = [];
jest.mock("./audit", () => ({
  recordCloudVolumeEvent: async (event: any) => {
    mockAuditEvents.push(event);
    return true;
  },
}));

import { createHash, createHmac } from "node:crypto";
import { cloudHomeConfigFromSettings } from "./config";
import { mintCloudVolumeCredentials, storeModeFor } from "./credentials";
import {
  bumpStoreEpoch,
  inventoryStoreVolume,
  mintStoreToken,
  parseStoreConfig,
  STORE_PRUNE_TTL_SECONDS,
} from "./store-tokens";
import { sbCloudCredsFile } from "./vm-secrets";

const KEY = Buffer.alloc(32, 7);
const KEY_B64U = KEY.toString("base64url");
const VOL = "11111111-2222-4333-8444-555555555555";
const store = { url: "https://store.test", adminKey: KEY };
const NOW = new Date("2026-12-21T08:00:00Z");
const now = () => NOW;
const T = `${Math.floor(NOW.getTime() / 1000)}`;

// (the gateway's own check, written out independently: HMAC-SHA256 of
//  "<what>\n<time>\n<body or its hex SHA-256>", base64url, after "SBAdmin [id:]")
function expectSigned(
  init: any,
  what: string,
  signed: "exact" | "sha256",
  id?: string,
) {
  const body = `${init.body}`;
  const part =
    signed === "exact" ? body : createHash("sha256").update(body).digest("hex");
  const want = createHmac("sha256", KEY)
    .update(`${what}\n${T}\n${part}`)
    .digest("base64url");
  expect(init.headers["x-sb-time"]).toBe(T);
  expect(init.headers.authorization).toBe(
    `SBAdmin ${id ? `${id}:` : ""}${want}`,
  );
}

function answer(status: number, json: unknown) {
  return jest.fn(
    async (_url: any, _init?: any) =>
      new Response(JSON.stringify(json), { status }),
  );
}

const tokenAnswer = (o: Record<string, unknown> = {}) => ({
  accessKeyId: "SBT1claims.mac",
  secretAccessKey: "secret-SECRET",
  endpoint: "https://store.test/s3",
  bucket: "pfx-vmhome-weur",
  expires: Math.floor(NOW.getTime() / 1000) + 3600,
  ...o,
});

describe("the storage gateway's settings", () => {
  it("is off with nothing set, and checks the URL, the key and the key id when set", () => {
    expect(parseStoreConfig({ url: "", adminKey: "" })).toBeUndefined();
    expect(() =>
      parseStoreConfig({ url: "http://s", adminKey: KEY_B64U }),
    ).toThrow(/https/);
    expect(() =>
      parseStoreConfig({ url: "https://s", adminKey: "c2hvcnQ" }),
    ).toThrow(/32 bytes/);
    expect(() =>
      parseStoreConfig({
        url: "https://s",
        adminKey: KEY_B64U,
        adminKeyId: "bad id",
      }),
    ).toThrow(/key id/);
    expect(
      parseStoreConfig({
        url: "https://s/ ",
        adminKey: KEY_B64U,
        adminKeyId: "hub1",
      }),
    ).toEqual({ url: "https://s", adminKey: KEY, adminKeyId: "hub1" });
  });

  it("half set up is an error, never a quiet fall back to R2: a URL, a key or a key id alone", () => {
    for (const half of [
      { url: "https://store.test", adminKey: "" },
      { url: "", adminKey: KEY_B64U },
      { url: "", adminKey: "", adminKeyId: "hub1" },
      { url: "https://store.test", adminKey: "", adminKeyId: "hub1" },
    ]) {
      expect(() => parseStoreConfig(half)).toThrow(/half-configured/);
    }
    expect(
      parseStoreConfig({ url: " ", adminKey: "", adminKeyId: "" }),
    ).toBeUndefined();
    const base = {
      r2_account_id: "acct",
      r2_api_token: "tok",
      managed_vm_home_r2_access_key_id: "vm-home-key",
      r2_bucket_prefix: "pfx",
    };
    expect(() =>
      cloudHomeConfigFromSettings({
        ...base,
        managed_vm_home_store_url: "https://store.test",
      }),
    ).toThrow(/half-configured/);
  });

  it("is part of the cloud /home configuration when set", () => {
    const base = {
      r2_account_id: "acct",
      r2_api_token: "tok",
      managed_vm_home_r2_access_key_id: "vm-home-key",
      r2_bucket_prefix: "pfx",
    };
    expect(cloudHomeConfigFromSettings(base)?.r2.store).toBeUndefined();
    const c = cloudHomeConfigFromSettings({
      ...base,
      managed_vm_home_store_url: "https://store.test",
      managed_vm_home_store_admin_key: KEY_B64U,
    });
    expect(c?.r2.store).toEqual({ url: "https://store.test", adminKey: KEY });
  });
});

describe("minting at the gateway", () => {
  it("signs the exact body, names the volume as the host and both prefixes, and maps the answer", async () => {
    const f = answer(200, tokenAnswer({ sessionToken: "claims-b64" }));
    const t = await mintStoreToken({
      store: { ...store, adminKeyId: "hub1" },
      volume_id: VOL,
      bucket: "pfx-vmhome-weur",
      mode: "rw",
      ttl_seconds: 3 * 3600,
      now,
      fetch_impl: f as any,
    });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://store.test/v1/tokens");
    expectSigned(init, "sb-admin", "exact", "hub1");
    expect(JSON.parse(init.body)).toEqual({
      volume: VOL,
      mode: "rw",
      host: VOL,
      ttlSec: 3 * 3600,
      bucket: "pfx-vmhome-weur",
      prefixes: [`vols/${VOL}/`, `lock/vols/${VOL}/`],
    });
    expect(t).toEqual({
      access_key_id: "SBT1claims.mac",
      secret_access_key: "secret-SECRET",
      session_token: "claims-b64",
      endpoint: "https://store.test/s3",
      bucket: "pfx-vmhome-weur",
      expires: Math.floor(NOW.getTime() / 1000) + 3600,
    });
  });

  it("asks for a prune credential of at most an hour", async () => {
    const f = answer(200, tokenAnswer());
    await mintStoreToken({
      store,
      volume_id: VOL,
      bucket: "pfx-vmhome-weur",
      mode: "prune",
      ttl_seconds: 3 * 3600,
      now,
      fetch_impl: f as any,
    });
    expect(JSON.parse(f.mock.calls[0][1].body).ttlSec).toBe(
      STORE_PRUNE_TTL_SECONDS,
    );
  });

  it("refuses an answer for another bucket, or an incomplete one, and reports a refusal without secrets", async () => {
    await expect(
      mintStoreToken({
        store,
        volume_id: VOL,
        bucket: "pfx-vmhome-weur",
        mode: "rw",
        ttl_seconds: 60,
        now,
        fetch_impl: answer(200, tokenAnswer({ bucket: "sb" })) as any,
      }),
    ).rejects.toThrow(/another bucket/);
    await expect(
      mintStoreToken({
        store,
        volume_id: VOL,
        bucket: "pfx-vmhome-weur",
        mode: "rw",
        ttl_seconds: 60,
        now,
        fetch_impl: answer(200, { accessKeyId: "x" }) as any,
      }),
    ).rejects.toThrow(/incomplete/);
    // (a malformed success: empty keys, a missing endpoint, an expiry that is
    //  past or not a whole number of seconds)
    for (const bad of [
      { accessKeyId: "" },
      { secretAccessKey: "" },
      { endpoint: "" },
      { endpoint: undefined },
      { expires: Math.floor(NOW.getTime() / 1000) },
      { expires: 1.5 },
      { sessionToken: 7 },
    ]) {
      await expect(
        mintStoreToken({
          store,
          volume_id: VOL,
          bucket: "pfx-vmhome-weur",
          mode: "rw",
          ttl_seconds: 60,
          now,
          fetch_impl: answer(200, tokenAnswer(bad)) as any,
        }),
      ).rejects.toThrow(/incomplete/);
    }
    // (the endpoint goes into the VM's credentials file: https only)
    for (const endpoint of [
      "http://store.test/s3",
      "file:///etc",
      "https://",
    ]) {
      await expect(
        mintStoreToken({
          store,
          volume_id: VOL,
          bucket: "pfx-vmhome-weur",
          mode: "rw",
          ttl_seconds: 60,
          now,
          fetch_impl: answer(200, tokenAnswer({ endpoint })) as any,
        }),
      ).rejects.toThrow(/isn't https/);
    }
    const err = await mintStoreToken({
      store,
      volume_id: VOL,
      bucket: "b",
      mode: "rw",
      ttl_seconds: 60,
      now,
      fetch_impl: answer(403, {
        error: "AccessDenied",
        message: "bad admin signature",
      }) as any,
    }).catch((e) => e);
    expect(`${err}`).toMatch(/AccessDenied: bad admin signature/);
    expect(`${err}`).not.toContain(KEY_B64U);
  });
});

describe("the gateway's admin actions", () => {
  it("a new epoch: signs the body's hash", async () => {
    const f = answer(200, { volume: VOL, bucket: "b", epoch: 3 });
    expect(
      await bumpStoreEpoch({
        store,
        volume_id: VOL,
        bucket: "b",
        now,
        fetch_impl: f as any,
      }),
    ).toBe(3);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://store.test/v1/epoch");
    expectSigned(init, "sb-admin-epoch", "sha256");
    expect(JSON.parse(init.body)).toEqual({ volume: VOL, bucket: "b" });
  });

  it("the inventory: every page of both prefixes, summed; a cursor that doesn't move stops it", async () => {
    const pages: any[] = [
      { seen: 1000, adopted: 990, cursor: "c1" },
      { seen: 5, adopted: 5 },
      { seen: 2, adopted: 0 },
    ];
    const f = jest.fn(
      async (_u: any, _i?: any) => new Response(JSON.stringify(pages.shift())),
    );
    expect(
      await inventoryStoreVolume({
        store,
        volume_id: VOL,
        bucket: "b",
        now,
        fetch_impl: f as any,
      }),
    ).toEqual({ seen: 1007, adopted: 995 });
    const bodies = f.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(bodies).toEqual([
      { volume: VOL, bucket: "b" },
      { volume: VOL, bucket: "b", cursor: "c1" },
      { volume: VOL, bucket: "b", legacy: true },
    ]);
    for (const c of f.mock.calls)
      expectSigned(c[1], "sb-admin-inventory", "sha256");
    const stuck = jest.fn(
      async () =>
        new Response(JSON.stringify({ seen: 1, adopted: 0, cursor: "same" })),
    );
    await expect(
      inventoryStoreVolume({
        store,
        volume_id: VOL,
        bucket: "b",
        now,
        fetch_impl: stuck as any,
      }),
    ).rejects.toThrow(/didn't move/);
  });
});

describe("cloud /home credentials through the gateway", () => {
  it("each reason gets the least the gateway grants for it", () => {
    const m = (
      reason: any,
      role: any = "home",
      permission: any = "object-read-write",
    ) => storeModeFor({ reason, role, permission });
    expect(m("start")).toBe("rw");
    expect(m("refresh")).toBe("rw");
    expect(m("stop")).toBe("rw");
    expect(m("delete")).toBe("cleanup");
    expect(m("retention")).toBe("prune");
    expect(m("verify")).toBe("ro");
    expect(m("start", "base", "object-read-only")).toBe("ro");
    expect(m("start", "home", "object-read-only")).toBe("ro");
  });

  it("a credential minted by the gateway: its endpoint, its expiry, an id from its access key, and the audit row", async () => {
    mockAuditEvents.length = 0;
    const f = answer(
      200,
      tokenAnswer({ expires: Math.floor(NOW.getTime() / 1000) + 1800 }),
    );
    const r2 = {
      account_id: "acct",
      api_token: "api-token",
      parent_access_key_id: "parent",
      store,
    };
    const c = await mintCloudVolumeCredentials({
      r2,
      bucket: "pfx-vmhome-weur",
      volume_id: VOL,
      role: "home",
      vm_id: "vm-1",
      reason: "start",
      now,
      fetch_impl: f as any,
      log: () => {},
    });
    expect(f.mock.calls[0][0]).toBe("https://store.test/v1/tokens");
    expect(c.endpoint).toBe("https://store.test/s3");
    expect(c.session_token).toBe("");
    expect(c.expires_at.toISOString()).toBe("2026-12-21T08:30:00.000Z");
    expect(c.credential_id).toMatch(/^[0-9a-f]{16}$/);
    expect(mockAuditEvents.length).toBe(1);
    expect(JSON.stringify(mockAuditEvents)).not.toContain("secret-SECRET");
  });

  it("a malformed success from the gateway is never audited or used, and the file never falls back to R2's endpoint", async () => {
    mockAuditEvents.length = 0;
    const r2 = {
      account_id: "acct",
      api_token: "api-token",
      parent_access_key_id: "parent",
      store,
    };
    await expect(
      mintCloudVolumeCredentials({
        r2,
        bucket: "pfx-vmhome-weur",
        volume_id: VOL,
        role: "home",
        vm_id: "vm-1",
        reason: "start",
        now,
        fetch_impl: answer(200, tokenAnswer({ endpoint: "" })) as any,
        log: () => {},
      }),
    ).rejects.toThrow(/incomplete/);
    // (only the failure is audited: no credential was recorded as minted)
    expect(mockAuditEvents.map((e) => e.status)).toEqual(["failure"]);
    for (const endpoint of ["", "http://store.test/s3"]) {
      expect(() =>
        sbCloudCredsFile({
          account_id: "acct",
          credentials: {
            access_key_id: "A",
            secret_access_key: "S",
            session_token: "",
            endpoint,
          },
        }),
      ).toThrow(/isn't https/);
    }
  });

  it("sb-cloud's credentials file: the gateway's endpoint, and no session token line when there is none", () => {
    const file = sbCloudCredsFile({
      account_id: "acct",
      credentials: {
        access_key_id: "A",
        secret_access_key: "S",
        session_token: "",
        endpoint: "https://store.test/s3",
      },
    });
    expect(file).toBe(
      "access_key_id=A\nsecret_access_key=S\ns3_endpoint=https://store.test/s3\n",
    );
    expect(
      sbCloudCredsFile({
        account_id: "acct",
        credentials: {
          access_key_id: "A",
          secret_access_key: "S",
          session_token: "T",
        },
      }),
    ).toBe(
      "access_key_id=A\nsecret_access_key=S\nsession_token=T\ns3_endpoint=https://acct.r2.cloudflarestorage.com\n",
    );
  });
});

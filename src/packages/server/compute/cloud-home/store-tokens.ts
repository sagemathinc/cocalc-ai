/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home through the storage gateway (sb-store), when the site has one:
// the hub asks the gateway for a volume's S3 credentials, signed with the
// hub's admin key, instead of minting R2 credentials itself. The gateway
// checks every write against the volume's rules and budget.
//
// - The hub's admin key never leaves the hub; a VM only ever gets the
//   short-lived credential for its own volume.
// - The host the gateway records is the VOLUME, not the VM: a VM is
//   replaced at every start, and the folder it restores must keep writing
//   its own records.
// - A volume's epoch ends every credential minted before it (bumpStoreEpoch).
// - An inventory counts a volume's objects written before the gateway
//   (inventoryStoreVolume), once per volume, before writes go through it.

import { createHash, createHmac } from "node:crypto";

export interface CloudHomeStoreConfig {
  /** the gateway's base URL, e.g. https://store.example.com (no trailing /) */
  url: string;
  /** the hub's admin key (base64url, 32 bytes or more) */
  adminKey: Buffer;
  /** the key's id when the gateway knows several hubs' keys */
  adminKeyId?: string;
}

export type StoreMode = "ro" | "rw" | "prune" | "cleanup";

export interface StoreToken {
  access_key_id: string;
  secret_access_key: string;
  /** empty when the credential needs none */
  session_token: string;
  /** the S3 endpoint to use with it */
  endpoint: string;
  bucket: string;
  /** unix seconds */
  expires: number;
}

/** The longest a prune credential lives at the gateway (it cuts longer). */
export const STORE_PRUNE_TTL_SECONDS = 60 * 60;

const ADMIN_KEY_ID = /^[A-Za-z0-9]{1,8}$/;

export function parseStoreConfig({
  url,
  adminKey,
  adminKeyId,
}: {
  url: string;
  adminKey: string;
  adminKeyId?: string;
}): CloudHomeStoreConfig | undefined {
  url = url.trim().replace(/\/+$/, "");
  adminKey = adminKey.trim();
  adminKeyId = adminKeyId?.trim() || undefined;
  if (!url && !adminKey && !adminKeyId) return undefined;
  // (half set up is an error, never a quiet fall back to minting from R2)
  if (!url || !adminKey) {
    throw new Error(
      "the storage gateway is half-configured: set both its URL and the hub's admin key, or neither",
    );
  }
  if (!/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(url)) {
    throw new Error("the storage gateway's URL must be https://…");
  }
  const key = Buffer.from(adminKey, "base64url");
  if (key.length < 32) {
    throw new Error("the storage gateway's admin key must be 32 bytes or more");
  }
  if (adminKeyId !== undefined && !ADMIN_KEY_ID.test(adminKeyId)) {
    throw new Error("the admin key id: 1-8 letters or digits");
  }
  return { url, adminKey: key, ...(adminKeyId ? { adminKeyId } : {}) };
}

function authorization(store: CloudHomeStoreConfig, message: string): string {
  const sig = createHmac("sha256", store.adminKey)
    .update(message)
    .digest("base64url");
  return `SBAdmin ${store.adminKeyId ? `${store.adminKeyId}:` : ""}${sig}`;
}

const sha256hex = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");

/** A signed admin request. `what` is the action's signing domain; the mint
 * signs the exact body, every other action the body's SHA-256. */
async function adminPost<T>({
  store,
  path,
  what,
  body,
  signBody,
  now,
  fetch_impl,
}: {
  store: CloudHomeStoreConfig;
  path: string;
  what: string;
  body: object;
  signBody: "exact" | "sha256";
  now: () => Date;
  fetch_impl: typeof fetch;
}): Promise<T> {
  const text = JSON.stringify(body);
  const t = `${Math.floor(now().getTime() / 1000)}`;
  const message = `${what}\n${t}\n${signBody === "exact" ? text : sha256hex(text)}`;
  const res = await fetch_impl(`${store.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-sb-time": t,
      authorization: authorization(store, message),
    },
    body: text,
  });
  const raw = await res.text();
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    // the gateway's error code and message: no secrets in them
    const why = `${json?.error ?? res.status}: ${json?.message ?? ""}`.trim();
    throw new Error(`storage gateway ${path}: ${why}`.slice(0, 500));
  }
  if (json == null || typeof json !== "object") {
    throw new Error(`storage gateway ${path}: not a JSON answer`);
  }
  return json as T;
}

/** The two prefixes of a volume, as the gateway names them. */
export function storeVolumePrefixes(volume_id: string): string[] {
  return [`vols/${volume_id}/`, `lock/vols/${volume_id}/`];
}

/** A credential for one volume, from the gateway. */
export async function mintStoreToken({
  store,
  volume_id,
  bucket,
  mode,
  ttl_seconds,
  now = () => new Date(),
  fetch_impl = fetch,
}: {
  store: CloudHomeStoreConfig;
  volume_id: string;
  bucket: string;
  mode: StoreMode;
  ttl_seconds: number;
  now?: () => Date;
  fetch_impl?: typeof fetch;
}): Promise<StoreToken> {
  const ttl =
    mode === "prune"
      ? Math.min(ttl_seconds, STORE_PRUNE_TTL_SECONDS)
      : ttl_seconds;
  const r = await adminPost<any>({
    store,
    path: "/v1/tokens",
    what: "sb-admin",
    // (the host is the volume: stable across the VMs that use it)
    body: {
      volume: volume_id,
      mode,
      host: volume_id,
      ttlSec: ttl,
      bucket,
      prefixes: storeVolumePrefixes(volume_id),
    },
    signBody: "exact",
    now,
    fetch_impl,
  });
  // (a malformed success is refused before it is audited or used: empty keys,
  //  a missing or non-https endpoint, or an expiry that isn't in the future)
  const nowS = Math.floor(now().getTime() / 1000);
  if (
    typeof r.accessKeyId !== "string" ||
    !r.accessKeyId ||
    typeof r.secretAccessKey !== "string" ||
    !r.secretAccessKey ||
    typeof r.endpoint !== "string" ||
    !r.endpoint ||
    !Number.isSafeInteger(r.expires) ||
    r.expires <= nowS ||
    (r.sessionToken !== undefined && typeof r.sessionToken !== "string")
  ) {
    throw new Error("storage gateway /v1/tokens: an incomplete credential");
  }
  // (the endpoint goes into the VM's credentials file: https only)
  if (!/^https:\/\/[^/\s]+(\/\S*)?$/.test(r.endpoint)) {
    throw new Error("storage gateway /v1/tokens: the endpoint isn't https");
  }
  if (r.bucket !== bucket) {
    throw new Error(
      "storage gateway /v1/tokens: a credential for another bucket",
    );
  }
  return {
    access_key_id: r.accessKeyId,
    secret_access_key: r.secretAccessKey,
    session_token: typeof r.sessionToken === "string" ? r.sessionToken : "",
    endpoint: r.endpoint,
    bucket: r.bucket,
    expires: r.expires,
  };
}

/** A new epoch for the volume: every credential minted before it can no
 * longer read, write or delete. Returns the new epoch. */
export async function bumpStoreEpoch({
  store,
  volume_id,
  bucket,
  now = () => new Date(),
  fetch_impl = fetch,
}: {
  store: CloudHomeStoreConfig;
  volume_id: string;
  bucket: string;
  now?: () => Date;
  fetch_impl?: typeof fetch;
}): Promise<number> {
  const r = await adminPost<any>({
    store,
    path: "/v1/epoch",
    what: "sb-admin-epoch",
    body: { volume: volume_id, bucket },
    signBody: "sha256",
    now,
    fetch_impl,
  });
  if (!Number.isSafeInteger(r.epoch) || r.epoch < 1) {
    throw new Error("storage gateway /v1/epoch: no epoch in the answer");
  }
  return r.epoch;
}

/** Count the volume's objects written before the gateway, both prefixes, page
 * by page. Safe to run again: nothing is counted twice. */
export async function inventoryStoreVolume({
  store,
  volume_id,
  bucket,
  now = () => new Date(),
  fetch_impl = fetch,
  maxPages = 100_000,
}: {
  store: CloudHomeStoreConfig;
  volume_id: string;
  bucket: string;
  now?: () => Date;
  fetch_impl?: typeof fetch;
  maxPages?: number;
}): Promise<{ seen: number; adopted: number }> {
  let seen = 0;
  let adopted = 0;
  for (const legacy of [false, true]) {
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= maxPages) {
        throw new Error("storage gateway inventory: too many pages");
      }
      const r = await adminPost<any>({
        store,
        path: "/v1/inventory",
        what: "sb-admin-inventory",
        body: {
          volume: volume_id,
          bucket,
          ...(legacy ? { legacy: true } : {}),
          ...(cursor ? { cursor } : {}),
        },
        signBody: "sha256",
        now,
        fetch_impl,
      });
      if (!Number.isSafeInteger(r.seen) || !Number.isSafeInteger(r.adopted)) {
        throw new Error(
          "storage gateway /v1/inventory: no counts in the answer",
        );
      }
      seen += r.seen;
      adopted += r.adopted;
      if (typeof r.cursor !== "string" || !r.cursor) break;
      if (r.cursor === cursor) {
        throw new Error("storage gateway inventory: the cursor didn't move");
      }
      cursor = r.cursor;
    }
  }
  return { seen, adopted };
}

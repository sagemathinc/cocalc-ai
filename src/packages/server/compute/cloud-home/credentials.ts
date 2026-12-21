/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// R2 credentials for a managed VM's cloud /home volumes, and the audit log
// of every mint and retirement.
//
// - One temporary credential per volume, limited to that volume's two
//   prefixes: vols/<vol>/ (HEAD, TRASH, bases, manifest) and lock/vols/<vol>/
//   (the create-only repository under the bucket's Object Lock rule).
// - They come from a parent access key used only for VM /home (sec2), so
//   rotating that key revokes every minted credential at once.
// - A temporary credential can't be revoked by itself: it is valid until its
//   expiry. "Retired" means the hub stopped using it and removed it from the
//   VM; the log says until when it stays valid.
// - Logs carry the access key id, never the secret or the session token.
// - Every mint, failed mint and retirement is also a durable audit row
//   (compute_resource_events, resource_kind 'cloud_volume', ids only; see
//   audit.ts). A mint whose audit row can't be written is not used.

import { createHash } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import {
  createTemporaryR2Credentials,
  type TemporaryR2Credentials,
  type TemporaryR2Permission,
} from "@cocalc/server/bay-backup/disposable-gcp";
import { recordCloudVolumeEvent } from "./audit";
import {
  mintStoreToken,
  type CloudHomeStoreConfig,
  type StoreMode,
} from "./store-tokens";
import type { CloudVolumeRole } from "./sb-cloud";

const logger = getLogger("server:compute:cloud-home:credentials");

/** 3 hours: a start's credential is used for a restore of up to 2 h, and
 * a stop's for a final save of up to 1 h. */
export const CLOUD_HOME_CREDENTIAL_TTL_SECONDS = 3 * 60 * 60;

/** A periodic save's credential: 1 hour (reused by the saves after it
 * while 30+ minutes are left, see run.ts), so one left behind on a VM, or
 * on a volume deleted meanwhile, stays valid for less long. */
export const CLOUD_HOME_REFRESH_CREDENTIAL_TTL_SECONDS = 60 * 60;

export type CloudHomeCredentialReason =
  | "start"
  | "refresh"
  | "stop"
  | "retry"
  | "revoke-and-restart"
  /** the hub removes a deleted volume's objects */
  | "delete"
  /** the hub's scheduled retention run (sb-cloud forget --prune) */
  | "retention"
  /** the hub reads the volume's HEAD in R2 itself (hub-head.ts) */
  | "verify"
  /** the volume was deleted: its live credentials are retired */
  | "shred";

export interface CloudHomeR2Parent {
  account_id: string;
  api_token: string;
  /** the dedicated parent key for VM /home, never the project-backup key */
  parent_access_key_id: string;
  /** the storage gateway, when the site has one: every credential is minted
   * by it (store-tokens.ts) instead of from the parent key */
  store?: CloudHomeStoreConfig;
}

export interface CloudHomeCredentialAudit {
  event: "mint" | "mint-failed" | "retire";
  /** R2 reuses the parent's access key id for temporary credentials, so
   * this alone doesn't identify one: see credential_id */
  access_key_id?: string;
  /** sha256(session token), first 16 hex: identifies one credential
   * without revealing it */
  credential_id?: string;
  parent_access_key_id: string;
  bucket: string;
  volume_id: string;
  role: CloudVolumeRole;
  vm_id: string;
  permission: TemporaryR2Permission;
  prefixes: string[];
  reason: CloudHomeCredentialReason;
  expires_at?: string;
  error?: string;
}

type AuditLog = (message: string, record: CloudHomeCredentialAudit) => void;

const defaultLog: AuditLog = (message, record) =>
  record.event === "mint-failed"
    ? logger.warn(message, record)
    : logger.info(message, record);

/** The durable side of the audit: one row per mint, failed mint and
 * retirement. */
export type DurableAudit = (record: CloudHomeCredentialAudit) => Promise<void>;

const AUDIT_ACTION = {
  mint: "cloud_home_credential_minted",
  "mint-failed": "cloud_home_credential_mint_failed",
  retire: "cloud_home_credential_retired",
} as const;

/** ids only: the volume, VM, role, reason, permission, credential id and
 * expiry (never the secret, the session token or an error text). */
export const defaultDurableAudit: DurableAudit = async (record) => {
  await recordCloudVolumeEvent({
    volume_id: record.volume_id,
    action: AUDIT_ACTION[record.event],
    status: record.event === "mint-failed" ? "failure" : "success",
    actor_kind: "system",
    idempotency_key: record.credential_id
      ? `cloud-home-credential:${record.event}:${record.credential_id}`
      : undefined,
    details: {
      vm_id: record.vm_id || null,
      role: record.role,
      reason: record.reason,
      permission: record.permission,
      credential_id: record.credential_id ?? null,
      expires_at: record.expires_at ?? null,
    },
  });
};

/** A volume id: also its name in R2 (one path segment, no tricks). */
export function assertCloudVolumeId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) {
    throw new Error("invalid cloud volume id");
  }
  return id;
}

/** The two prefixes a volume's credential may touch. */
export function cloudVolumePrefixes(volume_id: string): string[] {
  const id = assertCloudVolumeId(volume_id);
  return [`vols/${id}/`, `lock/vols/${id}/`];
}

export interface MintedCloudHomeCredentials extends TemporaryR2Credentials {
  expires_at: Date;
  credential_id: string;
  /** the S3 endpoint the credential is for (the gateway's, or R2's) */
  endpoint: string;
}

export function cloudCredentialId(session_token: string): string {
  return createHash("sha256").update(session_token).digest("hex").slice(0, 16);
}

/** Who issues the volume's credentials under this configuration: R2 with a
 * given parent key, or a given storage gateway and admin key. A credential
 * cached under one issuer is never reused under another (a gateway turned on,
 * off or changed): the next use mints from the current one. */
export function credentialIssuer(r2: CloudHomeR2Parent): string {
  if (r2.store) {
    const key = createHash("sha256").update(r2.store.adminKey).digest("hex");
    return `store:${r2.store.url}|${r2.store.adminKeyId ?? ""}|${key.slice(0, 16)}`;
  }
  return `r2:${r2.account_id}|${r2.parent_access_key_id}`;
}

/** R2's S3 endpoint for the account. */
export function r2Endpoint(account_id: string): string {
  return `https://${account_id}.r2.cloudflarestorage.com`;
}

/** What a credential may do at the storage gateway, from why it is minted:
 * the hub's removal of a deleted volume only deletes, its retention run
 * prunes, its own check of HEAD and a base volume only read; the rest write. */
export function storeModeFor({
  reason,
  role,
  permission,
}: {
  reason: CloudHomeCredentialReason;
  role: CloudVolumeRole;
  permission: TemporaryR2Permission;
}): StoreMode {
  if (reason === "delete") return "cleanup";
  if (reason === "retention") return "prune";
  if (
    role === "base" ||
    permission === "object-read-only" ||
    reason === "verify"
  ) {
    return "ro";
  }
  return "rw";
}

export async function mintCloudVolumeCredentials({
  r2,
  bucket,
  volume_id,
  role,
  vm_id,
  reason,
  permission = role === "base" ? "object-read-only" : "object-read-write",
  ttl_seconds = CLOUD_HOME_CREDENTIAL_TTL_SECONDS,
  now = () => new Date(),
  fetch_impl,
  log = defaultLog,
  audit = defaultDurableAudit,
}: {
  r2: CloudHomeR2Parent;
  bucket: string;
  volume_id: string;
  role: CloudVolumeRole;
  vm_id: string;
  reason: CloudHomeCredentialReason;
  permission?: TemporaryR2Permission;
  ttl_seconds?: number;
  now?: () => Date;
  fetch_impl?: typeof fetch;
  log?: AuditLog;
  audit?: DurableAudit;
}): Promise<MintedCloudHomeCredentials> {
  if (role === "base" && permission !== "object-read-only") {
    throw new Error("a base volume is read-only");
  }
  const prefixes = cloudVolumePrefixes(volume_id);
  const fields = {
    parent_access_key_id: r2.parent_access_key_id,
    bucket,
    volume_id,
    role,
    vm_id,
    permission,
    prefixes,
    reason,
  };
  const issued = now();
  let creds: TemporaryR2Credentials;
  let endpoint = r2Endpoint(r2.account_id);
  let expires_at = new Date(issued.getTime() + ttl_seconds * 1000);
  try {
    if (r2.store) {
      const t = await mintStoreToken({
        store: r2.store,
        volume_id,
        bucket,
        mode: storeModeFor({ reason, role, permission }),
        ttl_seconds,
        now,
        ...(fetch_impl ? { fetch_impl } : {}),
      });
      creds = {
        access_key_id: t.access_key_id,
        secret_access_key: t.secret_access_key,
        session_token: t.session_token,
        expires_in_seconds: Math.max(
          0,
          t.expires - Math.floor(issued.getTime() / 1000),
        ),
        prefixes,
      };
      endpoint = t.endpoint;
      // (the gateway may cut the life short: its answer is what holds)
      expires_at = new Date(t.expires * 1000);
    } else {
      creds = await createTemporaryR2Credentials({
        ...r2,
        bucket,
        prefixes,
        ttl_seconds,
        permission,
        fetch_impl,
      });
    }
  } catch (err) {
    // Cloudflare's error codes and messages: no secrets in them
    const record: CloudHomeCredentialAudit = {
      event: "mint-failed",
      ...fields,
      error: `${(err as Error)?.message ?? err}`.slice(0, 500),
    };
    log("cloud-home: R2 credential mint failed", record);
    await audit(record).catch((auditErr) =>
      logger.error("cloud-home: failed mint not recorded in the audit", {
        volume_id,
        err: `${auditErr}`.slice(0, 300),
      }),
    );
    throw err;
  }
  // (a gateway credential has no session token: its access key id is unique)
  const credential_id = cloudCredentialId(
    creds.session_token || creds.access_key_id,
  );
  const record: CloudHomeCredentialAudit = {
    event: "mint",
    access_key_id: creds.access_key_id,
    credential_id,
    ...fields,
    expires_at: expires_at.toISOString(),
  };
  log("cloud-home: R2 credential minted", record);
  try {
    await audit(record);
  } catch (err) {
    // a credential the audit doesn't record is never used (it expires)
    logger.error("cloud-home: R2 credential mint not recorded in the audit", {
      volume_id,
      credential_id,
      err: `${err}`.slice(0, 300),
    });
    throw new Error(
      "could not record the R2 credential in the audit log; not using it",
    );
  }
  return { ...creds, expires_at, credential_id, endpoint };
}

/** Record that the hub stopped using a credential (replaced, VM stopped,
 * access revoked). It stays valid until expires_at unless the parent key
 * is rotated. Never rejects: a failed audit write is logged as an error. */
export async function retireCloudVolumeCredentials({
  credentials,
  parent_access_key_id,
  bucket,
  volume_id,
  role,
  vm_id,
  reason,
  permission = role === "base" ? "object-read-only" : "object-read-write",
  log = defaultLog,
  audit = defaultDurableAudit,
}: {
  credentials: Pick<
    MintedCloudHomeCredentials,
    "access_key_id" | "expires_at" | "credential_id"
  >;
  parent_access_key_id: string;
  bucket: string;
  volume_id: string;
  role: CloudVolumeRole;
  vm_id: string;
  reason: CloudHomeCredentialReason;
  permission?: TemporaryR2Permission;
  log?: AuditLog;
  audit?: DurableAudit;
}): Promise<void> {
  const record: CloudHomeCredentialAudit = {
    event: "retire",
    access_key_id: credentials.access_key_id,
    credential_id: credentials.credential_id,
    parent_access_key_id,
    bucket,
    volume_id,
    role,
    vm_id,
    permission,
    prefixes: cloudVolumePrefixes(volume_id),
    reason,
    expires_at: credentials.expires_at.toISOString(),
  };
  log("cloud-home: R2 credential retired (valid until expiry)", record);
  try {
    await audit(record);
  } catch (err) {
    logger.error(
      "cloud-home: credential retirement not recorded in the audit",
      {
        volume_id,
        credential_id: credentials.credential_id,
        err: `${err}`.slice(0, 300),
      },
    );
  }
}

/** R2 sometimes refuses a just-minted credential for a few seconds (seen
 * once: 403 AccessDenied, then fine 6 s later). A retry must never hide a
 * revocation (sec2, Dec 16 2026), so it is bounded:
 * - only a credential minted within the last 30 s;
 * - at most 4 attempts in all (about 10 s with the returned delays);
 * - never for SignatureDoesNotMatch or InvalidAccessKeyId: those mean the
 *   parent key was rotated or the credential revoked;
 * - every other refusal is final at once. */
export const FRESH_CREDENTIAL_WINDOW_MS = 30_000;
export const FRESH_CREDENTIAL_MAX_ATTEMPTS = 4;
const FRESH_CREDENTIAL_DELAYS_MS = [2_000, 3_000, 5_000];

export function freshCredentialRetryDelay({
  minted_at,
  now,
  attempt,
  status,
  error_code,
}: {
  minted_at: Date;
  now: Date;
  /** attempts made so far, the failed one included (1 = first try) */
  attempt: number;
  status?: number;
  /** the S3 error code, e.g. AccessDenied */
  error_code?: string;
}): number | undefined {
  if (status !== 403 || error_code !== "AccessDenied") return undefined;
  const age = now.getTime() - minted_at.getTime();
  if (age < 0 || age > FRESH_CREDENTIAL_WINDOW_MS) return undefined;
  if (attempt >= FRESH_CREDENTIAL_MAX_ATTEMPTS) return undefined;
  return FRESH_CREDENTIAL_DELAYS_MS[attempt - 1];
}

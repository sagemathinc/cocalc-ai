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
// - They come from a parent access key used only for VM /home, so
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
import { requireCloudVolumeRole, type CloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:credentials");

/** 3 hours: a start's credential is used for a restore of up to 2 h, and
 * a stop's for a final save of up to 1 h. */
export const CLOUD_HOME_CREDENTIAL_TTL_SECONDS = 3 * 60 * 60;

/** A periodic save's credential: 1 hour (the saves after it may reuse it
 * while enough of that is left), so one left behind on a VM, or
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
  /** the hub reads the volume's HEAD in R2 itself: always read-only */
  | "verify"
  /** the storage meter lists the volume's objects: always read-only */
  | "measure"
  /** the volume was deleted: its live credentials are retired */
  | "volume-deleted";

export interface CloudHomeR2Parent {
  account_id: string;
  api_token: string;
  /** the dedicated parent key for VM /home, never the project-backup key */
  parent_access_key_id: string;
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
  /** when to have replaced it: it may be valid for a bit longer, see ended_by */
  expires_at?: string;
  /** it has expired by then for certain */
  ended_by?: string;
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
      ended_by: record.ended_by ?? null,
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
  /** what it may do, as minted */
  permission: TemporaryR2Permission;
  expires_at: Date;
  credential_id: string;
}

export function cloudCredentialId(session_token: string): string {
  return createHash("sha256").update(session_token).digest("hex").slice(0, 16);
}

const readsOnly = (reason: CloudHomeCredentialReason) =>
  reason === "verify" || reason === "measure";

/** The hub's, the database's and Cloudflare's clocks differ by less. */
const CLOCK_MARGIN_MS = 5 * 60_000;

/** Nobody gets a credential before its row is written. So one without a row, because
 * its request failed, was never answered or its hub died, may exist at Cloudflare, but
 * nobody has it: it was only ever in that answer, or in that hub's memory. */
export async function mintCloudVolumeCredentials({
  r2,
  bucket,
  volume_id,
  role,
  vm_id,
  reason,
  permission = readsOnly(reason) ? "object-read-only" : "object-read-write",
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
  requireCloudVolumeRole(role);
  if (readsOnly(reason) && permission !== "object-read-only") {
    throw new Error(`a credential to ${reason} must be read-only`);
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
  try {
    creds = await createTemporaryR2Credentials({
      ...r2,
      bucket,
      prefixes,
      ttl_seconds,
      permission,
      fetch_impl,
    });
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
  // Its lifetime began somewhere between the request and the answer, and nothing
  // limits the time between them.
  const expires_at = new Date(issued.getTime() + ttl_seconds * 1000);
  const ended_by = new Date(
    now().getTime() + ttl_seconds * 1000 + CLOCK_MARGIN_MS,
  );
  const credential_id = cloudCredentialId(creds.session_token);
  const record: CloudHomeCredentialAudit = {
    event: "mint",
    access_key_id: creds.access_key_id,
    credential_id,
    ...fields,
    expires_at: expires_at.toISOString(),
    ended_by: ended_by.toISOString(),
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
  return { ...creds, permission, expires_at, credential_id };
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
  log = defaultLog,
  audit = defaultDurableAudit,
}: {
  credentials: Pick<
    MintedCloudHomeCredentials,
    "access_key_id" | "expires_at" | "credential_id" | "permission"
  >;
  parent_access_key_id: string;
  bucket: string;
  volume_id: string;
  role: CloudVolumeRole;
  vm_id: string;
  reason: CloudHomeCredentialReason;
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
    permission: credentials.permission,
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

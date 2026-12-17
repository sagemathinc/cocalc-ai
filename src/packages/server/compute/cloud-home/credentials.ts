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

import { createHash } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import {
  createTemporaryR2Credentials,
  type TemporaryR2Credentials,
  type TemporaryR2Permission,
} from "@cocalc/server/bay-backup/disposable-gcp";
import type { CloudVolumeRole } from "./sb-cloud";

const logger = getLogger("server:compute:cloud-home:credentials");

/** 3 hours: the re-mint is hourly, so two misses still leave a margin. */
export const CLOUD_HOME_CREDENTIAL_TTL_SECONDS = 3 * 60 * 60;

export type CloudHomeCredentialReason =
  | "start"
  | "refresh"
  | "stop"
  | "retry"
  | "revoke-and-restart"
  /** the hub removes a deleted volume's objects */
  | "delete";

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
  expires_at?: string;
  error?: string;
}

type AuditLog = (message: string, record: CloudHomeCredentialAudit) => void;

const defaultLog: AuditLog = (message, record) =>
  record.event === "mint-failed"
    ? logger.warn(message, record)
    : logger.info(message, record);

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
}

export function cloudCredentialId(session_token: string): string {
  return createHash("sha256").update(session_token).digest("hex").slice(0, 16);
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
}): Promise<MintedCloudHomeCredentials> {
  if (role === "base" && permission !== "object-read-only") {
    throw new Error("a base volume is read-only");
  }
  const prefixes = cloudVolumePrefixes(volume_id);
  const audit = {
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
    log("cloud-home: R2 credential mint failed", {
      event: "mint-failed",
      ...audit,
      error: `${(err as Error)?.message ?? err}`.slice(0, 500),
    });
    throw err;
  }
  const expires_at = new Date(issued.getTime() + ttl_seconds * 1000);
  const credential_id = cloudCredentialId(creds.session_token);
  log("cloud-home: R2 credential minted", {
    event: "mint",
    access_key_id: creds.access_key_id,
    credential_id,
    ...audit,
    expires_at: expires_at.toISOString(),
  });
  return { ...creds, expires_at, credential_id };
}

/** Record that the hub stopped using a credential (replaced, VM stopped,
 * access revoked). It stays valid until expires_at unless the parent key
 * is rotated. */
export function retireCloudVolumeCredentials({
  credentials,
  parent_access_key_id,
  bucket,
  volume_id,
  role,
  vm_id,
  reason,
  permission = role === "base" ? "object-read-only" : "object-read-write",
  log = defaultLog,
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
}): void {
  log("cloud-home: R2 credential retired (valid until expiry)", {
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
  });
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

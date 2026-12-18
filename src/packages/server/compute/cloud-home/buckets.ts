/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home's R2 buckets: one per R2 region, `${r2_bucket_prefix}-vmhome-
// ${region}` (William, Dec 17 2026), so a volume's data can be kept in the
// part of the world its owner chose. The hub creates and configures them,
// like the project-backup buckets, and verifies each before any volume may
// be placed in it:
// - the location R2 reports is the one requested (else: not usable);
// - exactly one Object Lock rule, on lock/, 7 days (sb-cloud's lock layout);
// - one lifecycle rule, aborting incomplete multipart uploads; NO expiry or
//   transition rule anywhere: saved versions are pruned by sb-cloud's
//   retention, and a bucket rule would delete the live data of a /home that
//   hasn't changed;
// - no public access (r2.dev URL off, no custom domain) and no Sippy
//   (R2's incremental migration from another store). R2 has no object
//   versioning and no replication to turn off.
// Each bay checks the buckets itself (they are site-wide: one Cloudflare
// account) and keeps the result in compute_cloud_home_buckets, a cache.

import { createHash, randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  R2_REGIONS,
  R2_REGION_LABELS,
  type R2Region,
} from "@cocalc/util/consts/r2-regions";

const logger = getLogger("server:compute:cloud-home:buckets");

export const VMHOME_LOCK_PREFIX = "lock/";
export const VMHOME_LOCK_AGE_SECONDS = 7 * 24 * 60 * 60;
export const VMHOME_ABORT_MULTIPART_AGE_SECONDS = 3 * 24 * 60 * 60;
const LOCK_RULE_ID = "cocalc-vmhome-lock";
const ABORT_RULE_ID = "cocalc-vmhome-abort-multipart";

/** The same rule Cloudflare bootstrap applies to every bucket name. */
export const R2_BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/** `${prefix}-vmhome-${region}`; throws on a name R2 would refuse. */
export function vmHomeBucketName(prefix: string, region: R2Region): string {
  const name = `${prefix.trim()}-vmhome-${region}`;
  if (!R2_BUCKET_NAME.test(name)) {
    throw new Error(`invalid cloud /home bucket name: ${name}`);
  }
  return name;
}

export interface R2LockRule {
  id: string;
  enabled: boolean;
  prefix?: string;
  condition:
    | { type: "Age"; maxAgeSeconds: number }
    | { type: "Date"; date: string }
    | { type: "Indefinite" };
}

export interface R2LifecycleRule {
  id: string;
  enabled: boolean;
  conditions?: { prefix?: string };
  deleteObjectsTransition?: unknown;
  storageClassTransitions?: unknown[];
  abortMultipartUploadsTransition?: {
    condition: { type: "Age"; maxAge: number };
  };
}

export function desiredLockRules(): R2LockRule[] {
  return [
    {
      id: LOCK_RULE_ID,
      enabled: true,
      prefix: VMHOME_LOCK_PREFIX,
      condition: { type: "Age", maxAgeSeconds: VMHOME_LOCK_AGE_SECONDS },
    },
  ];
}

export function desiredLifecycleRules(): R2LifecycleRule[] {
  return [
    {
      id: ABORT_RULE_ID,
      enabled: true,
      conditions: { prefix: "" },
      abortMultipartUploadsTransition: {
        condition: { type: "Age", maxAge: VMHOME_ABORT_MULTIPART_AGE_SECONDS },
      },
    },
  ];
}

/** What is wrong with a bucket's lock rules (none: they are exactly the
 * lock/ rule). */
export function lockRuleProblems(
  rules: readonly R2LockRule[] | undefined,
): string[] {
  const all = rules ?? [];
  // (anything not explicitly disabled may be in force: counted; and the one
  //  rule must say it is enabled, exactly true)
  const enabled = all.filter((r) => r.enabled !== false);
  const ok =
    enabled.length === 1 &&
    enabled[0].enabled === true &&
    enabled[0].prefix === VMHOME_LOCK_PREFIX &&
    enabled[0].condition?.type === "Age" &&
    (enabled[0].condition as { maxAgeSeconds?: number }).maxAgeSeconds ===
      VMHOME_LOCK_AGE_SECONDS;
  if (ok) return [];
  return [
    `lock rules are not exactly one ${VMHOME_LOCK_AGE_SECONDS / 86400}-day rule on ${VMHOME_LOCK_PREFIX} (found ${JSON.stringify(enabled)})`,
  ];
}

/** What is wrong with a bucket's lifecycle rules: an enabled rule that
 * deletes or moves objects (never allowed: retention is sb-cloud's), or no
 * rule aborting incomplete multipart uploads. */
export function lifecycleRuleProblems(
  rules: readonly R2LifecycleRule[] | undefined,
): string[] {
  const enabled = (rules ?? []).filter((r) => r.enabled !== false);
  const problems: string[] = [];
  for (const r of enabled) {
    if (r.deleteObjectsTransition != null) {
      problems.push(`lifecycle rule ${r.id} deletes objects`);
    }
    if ((r.storageClassTransitions ?? []).length > 0) {
      problems.push(`lifecycle rule ${r.id} changes storage class`);
    }
  }
  // the abort rule must cover the whole bucket (no prefix), by age
  const wholeBucketAbort = enabled.some((r) => {
    const condition = r.abortMultipartUploadsTransition?.condition;
    const prefix = r.conditions?.prefix;
    return (
      r.enabled === true &&
      (prefix == null || prefix === "") &&
      condition?.type === "Age" &&
      Number.isFinite(condition.maxAge) &&
      condition.maxAge > 0
    );
  });
  if (!wholeBucketAbort) {
    problems.push(
      "no enabled lifecycle rule aborts incomplete multipart uploads in the whole bucket",
    );
  }
  return problems;
}

/** R2 reports a location hint in either case ("WNAM", "wnam"). */
export function locationMatches(
  requested: R2Region,
  reported: string | null | undefined,
): boolean {
  return `${reported ?? ""}`.trim().toLowerCase() === requested;
}

export interface VmHomeBucketStatus {
  region: R2Region;
  bucket: string;
  /** the Cloudflare account the bucket was checked in (a result is only
   * good for that account) */
  account_id?: string;
  /** the location R2 reports for the bucket (lower case), if read */
  location?: string;
  /** reported location equals the region requested */
  location_verified: boolean;
  /** lock, lifecycle and access are exactly as required */
  config_ok: boolean;
  problems: string[];
  checked_at: Date;
  /** when this bay last verified this bucket (from the cache) */
  verified_at?: Date;
  /** this check created the bucket (not stored) */
  created?: boolean;
  /** the jurisdiction R2 reports for the bucket ("default" for these), if
   * it reports one (in the audit events, not stored) */
  jurisdiction?: string;
}

/** A bucket new volumes may be placed in. */
export function bucketUsable(status: VmHomeBucketStatus | undefined): boolean {
  return !!status && status.location_verified && status.config_ok;
}

// --- the Cloudflare API ----------------------------------------------------

export interface CloudflareR2Api {
  /** null when the bucket doesn't exist */
  getBucket(
    name: string,
  ): Promise<{ name: string; location?: string; jurisdiction?: string } | null>;
  createBucket(name: string, locationHint: R2Region): Promise<void>;
  getLockRules(name: string): Promise<R2LockRule[]>;
  putLockRules(name: string, rules: R2LockRule[]): Promise<void>;
  getLifecycleRules(name: string): Promise<R2LifecycleRule[]>;
  putLifecycleRules(name: string, rules: R2LifecycleRule[]): Promise<void>;
  // (the reads below return undefined when R2's answer doesn't say: a
  //  missing field is not "off")
  /** the r2.dev public URL */
  getManagedDomainEnabled(name: string): Promise<boolean | undefined>;
  setManagedDomainEnabled(name: string, enabled: boolean): Promise<void>;
  /** custom domains attached to the bucket (enabled ones are public) */
  getCustomDomainsEnabled(name: string): Promise<boolean | undefined>;
  /** Sippy (incremental migration from another store) */
  getSippyEnabled(name: string): Promise<boolean | undefined>;
}

const TIMEOUT_MS = 20_000;

export function cloudflareR2Api(opts: {
  accountId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): CloudflareR2Api {
  const f = opts.fetchImpl ?? fetch;
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(opts.accountId)}/r2/buckets`;
  async function call<T>(
    path: string,
    method: "GET" | "PUT" | "POST" = "GET",
    body?: unknown,
    allow404 = false,
  ): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await f(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.apiToken}`,
          "Content-Type": "application/json",
        },
        body: body == null ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
      });
      if (allow404 && response.status === 404) return null;
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        errors?: { message?: string }[];
        result?: T;
      } | null;
      if (!response.ok || !payload?.success) {
        const msg = payload?.errors?.[0]?.message ?? response.statusText;
        throw new Error(
          `cloudflare r2 ${method} ${path || "/"}: ${response.status} ${msg}`,
        );
      }
      return (payload.result ?? null) as T | null;
    } finally {
      clearTimeout(timer);
    }
  }
  const b = (name: string) => `/${encodeURIComponent(name)}`;
  return {
    getBucket: async (name) =>
      await call<{ name: string; location?: string; jurisdiction?: string }>(
        b(name),
        "GET",
        undefined,
        true,
      ),
    createBucket: async (name, locationHint) => {
      await call("", "POST", { name, locationHint });
    },
    getLockRules: async (name) =>
      (await call<{ rules?: R2LockRule[] }>(`${b(name)}/lock`))?.rules ?? [],
    putLockRules: async (name, rules) => {
      await call(`${b(name)}/lock`, "PUT", { rules });
    },
    getLifecycleRules: async (name) =>
      (await call<{ rules?: R2LifecycleRule[] }>(`${b(name)}/lifecycle`))
        ?.rules ?? [],
    putLifecycleRules: async (name, rules) => {
      await call(`${b(name)}/lifecycle`, "PUT", { rules });
    },
    getManagedDomainEnabled: async (name) => {
      const r = await call<{ enabled?: unknown }>(`${b(name)}/domains/managed`);
      return typeof r?.enabled === "boolean" ? r.enabled : undefined;
    },
    setManagedDomainEnabled: async (name, enabled) => {
      await call(`${b(name)}/domains/managed`, "PUT", { enabled });
    },
    getCustomDomainsEnabled: async (name) => {
      const r = await call<{ domains?: unknown }>(`${b(name)}/domains/custom`);
      if (!Array.isArray(r?.domains)) return undefined;
      return (r.domains as { enabled?: boolean }[]).some(
        (d) => d?.enabled !== false,
      );
    },
    getSippyEnabled: async (name) => {
      const r = await call<{ enabled?: unknown }>(`${b(name)}/sippy`);
      return typeof r?.enabled === "boolean" ? r.enabled : undefined;
    },
  };
}

// --- ensure and verify -------------------------------------------------------

/** Create (if missing), configure and verify one region's bucket. Never
 * throws: a failure is the status's problems, and the bucket isn't usable. */
export async function ensureVmHomeBucket(
  api: CloudflareR2Api,
  prefix: string,
  region: R2Region,
  now: () => Date = () => new Date(),
): Promise<VmHomeBucketStatus> {
  let bucket = "";
  // (the location apart: a wrong location doesn't make the configuration
  //  wrong, but either makes the bucket unusable)
  let locationProblem: string | undefined;
  const problems: string[] = [];
  let location: string | undefined;
  let jurisdiction: string | undefined;
  let created = false;
  try {
    bucket = vmHomeBucketName(prefix, region);
    let info = await api.getBucket(bucket);
    if (!info) {
      try {
        await api.createBucket(bucket, region);
        created = true;
        logger.info("cloud /home bucket created", { bucket, region });
      } catch (err) {
        // (another bay may have created it meanwhile)
        if (!(await api.getBucket(bucket))) throw err;
      }
      info = await api.getBucket(bucket);
    }
    // only R2's answer about exactly this bucket counts
    if (!info || info.name !== bucket) {
      throw new Error(
        `R2 did not return bucket ${bucket}${info ? ` (it returned ${info.name})` : ""}`,
      );
    }
    location = info.location ? `${info.location}`.toLowerCase() : undefined;
    jurisdiction = info.jurisdiction
      ? `${info.jurisdiction}`.toLowerCase()
      : undefined;
    if (jurisdiction !== "default") {
      // (another jurisdiction is another bucket: not the one asked for)
      problems.push(
        jurisdiction
          ? `R2 reports jurisdiction ${jurisdiction} for ${bucket}, not default`
          : `R2 reports no jurisdiction for ${bucket}`,
      );
    }
    if (!locationMatches(region, location)) {
      locationProblem = `R2 reports location ${location ?? "(none)"} for ${bucket}, not ${region} (${R2_REGION_LABELS[region]})`;
    }
    // configure, then read back: only what R2 says counts
    if (lockRuleProblems(await api.getLockRules(bucket)).length) {
      await api.putLockRules(bucket, desiredLockRules());
    }
    problems.push(...lockRuleProblems(await api.getLockRules(bucket)));
    if (lifecycleRuleProblems(await api.getLifecycleRules(bucket)).length) {
      await api.putLifecycleRules(bucket, desiredLifecycleRules());
    }
    problems.push(
      ...lifecycleRuleProblems(await api.getLifecycleRules(bucket)),
    );
    // public access: each must be explicitly off (an answer that doesn't
    // say is not "off")
    if ((await api.getManagedDomainEnabled(bucket)) !== false) {
      await api.setManagedDomainEnabled(bucket, false);
    }
    const managed = await api.getManagedDomainEnabled(bucket);
    if (managed !== false) {
      problems.push(
        managed
          ? "the public r2.dev URL is still enabled"
          : "R2 didn't say whether the public r2.dev URL is off",
      );
    }
    const custom = await api.getCustomDomainsEnabled(bucket);
    if (custom !== false) {
      problems.push(
        custom
          ? "a public custom domain is attached; remove it in Cloudflare"
          : "R2 didn't list the bucket's custom domains",
      );
    }
    const sippy = await api.getSippyEnabled(bucket);
    if (sippy !== false) {
      problems.push(
        sippy
          ? "Sippy (migration from another store) is enabled; disable it in Cloudflare"
          : "R2 didn't say whether Sippy is off",
      );
    }
  } catch (err) {
    problems.push(`${(err as Error)?.message ?? err}`.slice(0, 500));
  }
  const location_verified = !!bucket && locationMatches(region, location);
  return {
    region,
    bucket,
    location,
    location_verified,
    config_ok: !!bucket && problems.length === 0,
    problems: locationProblem ? [locationProblem, ...problems] : problems,
    checked_at: now(),
    ...(created ? { created } : {}),
    ...(jurisdiction ? { jurisdiction } : {}),
  };
}

/** Every region's bucket. */
export async function ensureVmHomeBuckets(
  api: CloudflareR2Api,
  prefix: string,
): Promise<VmHomeBucketStatus[]> {
  const out: VmHomeBucketStatus[] = [];
  for (const region of R2_REGIONS) {
    out.push(await ensureVmHomeBucket(api, prefix, region));
  }
  return out;
}

// --- the cache of results (this bay) ----------------------------------------

export async function saveBucketStatuses(
  statuses: readonly VmHomeBucketStatus[],
): Promise<void> {
  const pool = getPool();
  for (const s of statuses) {
    await pool.query(
      `INSERT INTO compute_cloud_home_buckets
         (region, bucket, location, location_verified, config_ok, problems, checked_at,
          verified_at, account_id)
       VALUES ($1::varchar, $2::text, $3::varchar, $4::boolean, $5::boolean,
               $6::jsonb, $7::timestamp,
               CASE WHEN $4::boolean AND $5::boolean THEN $7::timestamp
                    ELSE NULL END,
               $8::text)
       ON CONFLICT (region) DO UPDATE SET
         bucket=EXCLUDED.bucket, location=EXCLUDED.location,
         account_id=EXCLUDED.account_id,
         location_verified=EXCLUDED.location_verified, config_ok=EXCLUDED.config_ok,
         problems=EXCLUDED.problems, checked_at=EXCLUDED.checked_at,
         -- when last verified: kept while the bucket is the same one, never
         -- carried over to a bucket of another name
         verified_at=CASE
           WHEN EXCLUDED.location_verified AND EXCLUDED.config_ok
             THEN EXCLUDED.checked_at
           WHEN compute_cloud_home_buckets.bucket IS DISTINCT FROM EXCLUDED.bucket
             OR compute_cloud_home_buckets.account_id IS DISTINCT FROM EXCLUDED.account_id
             -- (a bucket this check created is a new bucket: an earlier
             --  verification under its name was of another one)
             OR $9::boolean
             THEN NULL
           ELSE compute_cloud_home_buckets.verified_at END`,
      [
        s.region,
        s.bucket,
        s.location ?? null,
        s.location_verified,
        s.config_ok,
        JSON.stringify(s.problems),
        s.checked_at,
        s.account_id ?? null,
        !!s.created,
      ],
    );
  }
}

export async function loadBucketStatuses(): Promise<VmHomeBucketStatus[]> {
  const { rows } = await getPool().query(
    `SELECT region, bucket, location, location_verified, config_ok, problems,
            checked_at, verified_at, account_id
       FROM compute_cloud_home_buckets ORDER BY region`,
  );
  return rows
    .filter((r) => (R2_REGIONS as readonly string[]).includes(r.region))
    .map((r) => ({
      region: r.region,
      bucket: r.bucket,
      location: r.location ?? undefined,
      location_verified: !!r.location_verified,
      config_ok: !!r.config_ok,
      problems: Array.isArray(r.problems) ? r.problems : [],
      checked_at: new Date(r.checked_at),
      ...(r.verified_at ? { verified_at: new Date(r.verified_at) } : {}),
      ...(r.account_id ? { account_id: r.account_id } : {}),
    }));
}

// --- placing new volumes -----------------------------------------------------

/** The site's buckets: their prefix and Cloudflare account. */
export interface VmHomeTarget {
  prefix: string;
  accountId: string;
}

/** A check older than this (missed hourly refreshes) no longer counts. */
export const VMHOME_BUCKET_MAX_AGE_MS = 26 * 60 * 60_000;
/** Older than this, health says refreshes are being missed. */
export const VMHOME_BUCKET_STALE_MS = 3 * 60 * 60_000;

/** Whether a region's bucket takes new volumes, and why not: verified, for
 * this prefix and account, recently, and reachable by the parent key (a
 * known missing grant excludes it: temporary credentials can't exceed the
 * parent's permissions). */
export function regionUsable(
  region: R2Region,
  statuses: readonly VmHomeBucketStatus[],
  target: VmHomeTarget,
  opts: { now?: Date; missingGrants?: ReadonlySet<string> } = {},
): { usable: true; bucket: string } | { usable: false; reason: string } {
  const bucket = safeBucketName(target.prefix, region);
  if (!bucket) return { usable: false, reason: "invalid bucket name" };
  const status = statuses.find((s) => s.region === region);
  if (!status || status.bucket !== bucket) {
    return { usable: false, reason: "not checked yet" };
  }
  if (status.account_id !== target.accountId) {
    return {
      usable: false,
      reason:
        "last checked in another Cloudflare account; not checked yet in this one",
    };
  }
  if (!bucketUsable(status)) {
    return {
      usable: false,
      reason: status.problems.join("; ") || "not verified",
    };
  }
  const age = (opts.now ?? new Date()).getTime() - status.checked_at.getTime();
  if (!(age <= VMHOME_BUCKET_MAX_AGE_MS)) {
    return {
      usable: false,
      reason: `not checked since ${status.checked_at.toISOString()} (the hourly check isn't running)`,
    };
  }
  if (opts.missingGrants?.has(bucket)) {
    return {
      usable: false,
      reason: "the VM /home parent key isn't allowed this bucket",
    };
  }
  return { usable: true, bucket };
}

/** The buckets the parent key is known not to reach (from its scope; empty
 * when the scope can't be read, which health reports apart). */
export async function knownMissingGrants(): Promise<Set<string>> {
  const scope = await checkParentKeyScope();
  return new Set(scope && "missing" in scope ? scope.missing : []);
}

export interface PlacementDeps {
  load?: () => Promise<VmHomeBucketStatus[]>;
  missingGrants?: () => Promise<ReadonlySet<string>>;
  now?: () => Date;
}

/** The regions where a new volume may go now. */
export async function usableVmHomeRegions(
  target: VmHomeTarget,
  deps: PlacementDeps = {},
): Promise<R2Region[]> {
  const statuses = await (deps.load ?? loadBucketStatuses)();
  const missingGrants = await (deps.missingGrants ?? knownMissingGrants)();
  const now = deps.now?.() ?? new Date();
  return R2_REGIONS.filter(
    (region) =>
      regionUsable(region, statuses, target, { now, missingGrants }).usable,
  );
}

function safeBucketName(prefix: string, region: R2Region): string | undefined {
  try {
    return vmHomeBucketName(prefix, region);
  } catch {
    return undefined;
  }
}

/** Where a new volume in this region goes: the region's bucket, only when
 * usable (regionUsable). Throws otherwise. Called once, when the volume is
 * created: the volume row keeps the bucket and region for good. */
export async function vmHomePlacement(
  target: VmHomeTarget,
  region: R2Region,
  deps: PlacementDeps = {},
): Promise<{ bucket: string; region: R2Region }> {
  const bucket = vmHomeBucketName(target.prefix, region);
  const result = regionUsable(
    region,
    await (deps.load ?? loadBucketStatuses)(),
    target,
    {
      now: deps.now?.() ?? new Date(),
      missingGrants: await (deps.missingGrants ?? knownMissingGrants)(),
    },
  );
  if (!result.usable) {
    throw new Error(
      `cloud /home storage in ${R2_REGION_LABELS[region]} (${bucket}) isn't ready: ${result.reason}`.slice(
        0,
        600,
      ),
    );
  }
  return { bucket, region };
}

/** How often each bay re-checks the buckets (and fixes what drifted). */
export const VMHOME_BUCKET_CHECK_INTERVAL_MS = 60 * 60_000;

/** Ensure and verify every region's bucket with the site's R2 admin token,
 * and record the results for this bay. Only where an admin turned on
 * provisioning (managed_vm_home_provision_buckets): it needs the admin
 * token, account and prefix, not the VM /home parent key, which is created
 * after the buckets (scoped to them) and is needed only to use them. */
export async function refreshVmHomeBuckets(
  opts: { api?: CloudflareR2Api } = {},
): Promise<VmHomeBucketStatus[]> {
  const { getCloudHomeProvisioning } = await import("./config");
  const config = await getCloudHomeProvisioning();
  if (!config) return [];
  const api =
    opts.api ??
    cloudflareR2Api({
      accountId: config.accountId,
      apiToken: config.apiToken,
    });
  const previous = await loadBucketStatuses();
  const statuses = (await ensureVmHomeBuckets(api, config.bucketPrefix)).map(
    (s) => ({ ...s, account_id: config.accountId }),
  );
  // the durable record first: an event that can't be written leaves the
  // cache as it was, so the next check records a verification change again.
  // Not a creation: the next check finds the bucket existing, so a created
  // event that failed to write is lost (that bucket's evidence is then class
  // (b) in the pilot checklist: the manual confirmation).
  await recordBucketEvents(bucketEvents(previous, statuses));
  await saveBucketStatuses(statuses);
  for (const s of statuses) {
    if (!bucketUsable(s)) {
      logger.warn("cloud /home bucket not usable: no new volumes there", {
        region: s.region,
        bucket: s.bucket,
        problems: s.problems,
      });
    }
  }
  return statuses;
}

// --- the parent key's scope --------------------------------------------------

/** A Cloudflare API token policy (an R2 access key id is its token id). */
export interface CloudflareTokenPolicy {
  effect: "allow" | "deny" | string;
  resources: Record<string, unknown>;
  permission_groups?: { id?: string; name?: string }[];
}

const R2_BUCKET_RESOURCE = "com.cloudflare.edge.r2.bucket.";

/** What is wrong with the parent key's scope: it must allow exactly the
 * cloud /home buckets (each region's) and nothing else: no account-wide
 * grant, no other bucket, no wildcard. Temporary credentials are minted from
 * it per volume, so a wider parent key is wider exposure if it leaks. */
export function parentKeyScopeProblems(
  policies: readonly CloudflareTokenPolicy[],
  accountId: string,
  buckets: readonly string[],
): string[] {
  return parentKeyScope(policies, accountId, buckets).problems;
}

/** The scope's problems, and the cloud /home buckets it doesn't reach. */
export function parentKeyScope(
  policies: readonly CloudflareTokenPolicy[],
  accountId: string,
  buckets: readonly string[],
): { problems: string[]; missing: string[] } {
  const problems: string[] = [];
  const granted = new Set<string>();
  const denied = new Set<string>();
  const prefix = `${R2_BUCKET_RESOURCE}${accountId}_`;
  // A deny (or any policy that isn't a plain allow) makes the effective
  // scope something other than "exactly the buckets": never verified. The
  // vmhome buckets it may cover (named, a wildcard or the account) count as
  // not reached.
  for (const policy of policies) {
    if (policy.effect === "allow") continue;
    const resources = Object.keys(policy.resources ?? {});
    problems.push(
      `the parent key has a ${policy.effect || "non-allow"} policy (${resources.join(", ") || "no resources"}): its scope isn't exactly the cloud /home buckets`,
    );
    for (const resource of resources) {
      for (const bucket of buckets) {
        if (
          resource === `${prefix}default_${bucket}` ||
          resource.includes("*") ||
          !resource.startsWith(R2_BUCKET_RESOURCE)
        ) {
          denied.add(bucket);
        }
      }
    }
  }
  for (const policy of policies) {
    if (policy.effect !== "allow") continue;
    for (const resource of Object.keys(policy.resources ?? {})) {
      if (!resource.startsWith(prefix) || resource.includes("*")) {
        problems.push(`the parent key is also allowed ${resource}`);
        continue;
      }
      // <account>_<jurisdiction>_<bucket>: the vmhome buckets are created
      // without a jurisdiction ("default"); eu_<name> or fedramp_<name> is
      // another bucket of the same name
      const rest = resource.slice(prefix.length);
      const sep = rest.indexOf("_");
      const jurisdiction = sep < 0 ? "" : rest.slice(0, sep);
      const bucket = sep < 0 ? rest : rest.slice(sep + 1);
      if (jurisdiction !== "default" || !buckets.includes(bucket)) {
        problems.push(
          jurisdiction && jurisdiction !== "default"
            ? `the parent key is also allowed bucket ${bucket} in jurisdiction ${jurisdiction}, not a cloud /home bucket`
            : `the parent key is also allowed bucket ${bucket || rest}, not a cloud /home bucket`,
        );
        continue;
      }
      granted.add(bucket);
    }
  }
  const missing = buckets.filter((b) => !granted.has(b) || denied.has(b));
  if (missing.length) {
    problems.push(
      `the parent key isn't allowed ${missing.join(", ")}: volumes there can't be saved`,
    );
  }
  return { problems, missing };
}

/** The parent key's policies, read with the site's R2 admin token: an
 * account-owned token first, else a user token. Throws if neither can be
 * read (e.g. the admin token may not read tokens). */
export async function readParentKeyPolicies(opts: {
  accountId: string;
  apiToken: string;
  keyId: string;
  fetchImpl?: typeof fetch;
}): Promise<CloudflareTokenPolicy[]> {
  const f = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  for (const path of [
    `accounts/${encodeURIComponent(opts.accountId)}/tokens/${encodeURIComponent(opts.keyId)}`,
    `user/tokens/${encodeURIComponent(opts.keyId)}`,
  ]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await f(`https://api.cloudflare.com/client/v4/${path}`, {
        headers: { Authorization: `Bearer ${opts.apiToken}` },
        signal: controller.signal,
        redirect: "error",
      });
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        errors?: { message?: string }[];
        result?: { policies?: CloudflareTokenPolicy[] };
      } | null;
      if (response.ok && payload?.success && payload.result) {
        return payload.result.policies ?? [];
      }
      errors.push(
        `${path.split("/")[0]}: ${payload?.errors?.[0]?.message ?? response.status}`,
      );
    } catch (err) {
      errors.push(`${path.split("/")[0]}: ${(err as Error)?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`can't read the parent key's scope (${errors.join("; ")})`);
}

let scopeCache:
  | {
      at: number;
      key: string;
      result: ParentKeyScopeResult;
    }
  | undefined;
const SCOPE_CACHE_MS = 10 * 60_000;

export type ParentKeyScopeResult =
  | { problems: string[]; missing: string[] }
  | { error: string };

/** The parent key's scope problems and the buckets it doesn't reach (cached
 * 10 minutes), or why it couldn't be read. Never throws. */
export async function checkParentKeyScope(
  opts: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<ParentKeyScopeResult | undefined> {
  const now = opts.now ?? Date.now;
  try {
    const { getCloudHomeConfig } = await import("./config");
    const config = await getCloudHomeConfig();
    if (!config) return undefined;
    const buckets = R2_REGIONS.map((r) =>
      vmHomeBucketName(config.bucketPrefix, r),
    );
    const key = `${config.r2.account_id}:${config.r2.parent_access_key_id}:${buckets.join(",")}`;
    if (
      scopeCache &&
      scopeCache.key === key &&
      now() - scopeCache.at < SCOPE_CACHE_MS
    ) {
      return scopeCache.result;
    }
    let result: ParentKeyScopeResult;
    try {
      const policies = await readParentKeyPolicies({
        accountId: config.r2.account_id,
        apiToken: config.r2.api_token,
        keyId: config.r2.parent_access_key_id,
        fetchImpl: opts.fetchImpl,
      });
      result = parentKeyScope(policies, config.r2.account_id, buckets);
    } catch (err) {
      result = { error: `${(err as Error)?.message ?? err}`.slice(0, 400) };
    }
    scopeCache = { at: now(), key, result };
    return result;
  } catch (err) {
    return { error: `${(err as Error)?.message ?? err}`.slice(0, 400) };
  }
}

/** The region of a cloud /home bucket of this prefix, if `name` is one. */
export function vmHomeBucketRegion(
  prefix: string | undefined,
  name: string,
): R2Region | undefined {
  const p = `${prefix ?? ""}`.trim();
  if (!p) return undefined;
  return R2_REGIONS.find((r) => name === `${p}-vmhome-${r}`);
}

// --- the durable record ------------------------------------------------------
//
// The cache above is overwritten by every check. What establishes the location
// promise is kept as append-only rows in compute_resource_events
// (resource_kind 'cloud_home_bucket', kept >= 1 year like the volume events):
// a bucket created by this bay, its first verification, and every change
// between verified and not usable, with the region requested and the
// location R2 reported. Names and fixed facts only.

export type VmHomeBucketAuditAction =
  | "cloud_home_bucket_created"
  | "cloud_home_bucket_verified"
  | "cloud_home_bucket_unusable";

export interface VmHomeBucketEvent {
  action: VmHomeBucketAuditAction;
  status: VmHomeBucketStatus;
  old_state: "verified" | "unusable" | "unchecked";
  new_state: "verified" | "unusable" | "created";
}

/** The stable id of a bucket's audit rows (a UUID from its name). */
export function bucketResourceId(bucket: string): string {
  const h = createHash("sha256")
    .update(`cloud_home_bucket:${bucket}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The events between two checks of the buckets: created; verified when
 * not verified before (or before under another name); unusable when it was
 * verified, or on its first check. */
export function bucketEvents(
  previous: readonly VmHomeBucketStatus[],
  next: readonly VmHomeBucketStatus[],
): VmHomeBucketEvent[] {
  const events: VmHomeBucketEvent[] = [];
  for (const status of next) {
    if (!status.bucket) continue;
    // (the same bucket checked in the same Cloudflare account: a result
    //  from another account, or from a cache that recorded none, is not a
    //  prior verification of this one)
    const before = previous.find(
      (p) =>
        p.region === status.region &&
        p.bucket === status.bucket &&
        p.account_id === status.account_id,
    );
    // (a bucket this check created is a new bucket, even under an old name:
    //  nothing earlier verified it)
    const was =
      before && !status.created
        ? bucketUsable(before)
          ? "verified"
          : "unusable"
        : "unchecked";
    const now = bucketUsable(status) ? "verified" : "unusable";
    if (status.created) {
      events.push({
        action: "cloud_home_bucket_created",
        status,
        old_state: "unchecked",
        new_state: "created",
      });
    }
    if (now !== was) {
      events.push({
        action:
          now === "verified"
            ? "cloud_home_bucket_verified"
            : "cloud_home_bucket_unusable",
        status,
        old_state: was,
        new_state: now,
      });
    }
  }
  return events;
}

/** Append the events (throws if one can't be written). */
export async function recordBucketEvents(
  events: readonly VmHomeBucketEvent[],
): Promise<void> {
  if (events.length === 0) return;
  const { getConfiguredBayId } = await import("@cocalc/server/bay-config");
  const bay_id = getConfiguredBayId();
  const pool = getPool();
  for (const e of events) {
    const s = e.status;
    await pool.query(
      `INSERT INTO compute_resource_events (
         id, resource_kind, resource_id, owner_account_id, project_id,
         actor_account_id, actor_kind, action, idempotency_key, old_state,
         new_state, status, details, created_at)
       VALUES ($1, 'cloud_home_bucket', $2::uuid, NULL, NULL, NULL, 'system',
               $3, $4, $5, $6, $7, $8::jsonb, NOW())`,
      [
        randomUUID(),
        bucketResourceId(s.bucket),
        e.action,
        `${e.action}:${bay_id}:${s.bucket}:${s.checked_at.toISOString()}`,
        e.old_state,
        e.new_state,
        e.action === "cloud_home_bucket_unusable" ? "failure" : "success",
        JSON.stringify({
          bucket: s.bucket,
          account_id: s.account_id ?? null,
          region_requested: s.region,
          location_reported: s.location ?? null,
          // what R2 reports, not assumed (null: R2 reported none)
          jurisdiction_reported: s.jurisdiction ?? null,
          location_verified: s.location_verified,
          config_ok: s.config_ok,
          problems: s.problems.join("; ").slice(0, 500) || null,
          checked_at: s.checked_at.toISOString(),
          bay_id,
        }),
      ],
    );
    logger.info("cloud /home bucket event", {
      action: e.action,
      bucket: s.bucket,
      region: s.region,
    });
  }
}

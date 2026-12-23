/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The R2 buckets for cloud /home. An operator creates them, one per location,
// and lists them in the site setting managed_vm_home_buckets. The hub only reads
// them: it never creates, configures or deletes a bucket, and never moves a
// volume to another one.
//
// - checkCloudHomeBuckets reads each listed bucket from Cloudflare and records
//   what is wrong with it. Only an explicit answer counts: where R2 doesn't say
//   that something is off, it isn't taken to be off.
// - placeCloudVolume says where a NEW volume goes: the listed bucket nearest to
//   the VM, only if its last check found nothing wrong and isn't too old. The
//   volume's row keeps that bucket for good (ensureCloudVolume), so this is never
//   asked again for it, and neither the list nor a failed check affects it.
//
// Several bays: the seed bay owns the list, like every site setting, and the
// others have a copy. Each bay checks the buckets itself and uses only its own
// results; the bay that owns a VM places its volume.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  parseCloudHomeBuckets,
  type CloudHomeBucket,
} from "@cocalc/util/consts/cloud-home-buckets";
import {
  DEFAULT_R2_REGION,
  mapCloudRegionToR2Region,
  rankR2RegionDistance,
  type R2Region,
} from "@cocalc/util/consts/r2-regions";

const logger = getLogger("server:compute:cloud-home:buckets");

/** A check older than this no longer counts. The check is meant to run every
 * hour, so this outlasts a day of failed ones. */
export const BUCKET_CHECK_MAX_AGE_MS = 26 * 60 * 60_000;

const TIMEOUT_MS = 20_000;

interface BucketSettings {
  account_id: string;
  api_token: string;
  buckets: CloudHomeBucket[];
}

/** Throws if the list is malformed. */
async function bucketSettings(): Promise<BucketSettings> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const value = (name: string) => `${settings[name] ?? ""}`.trim();
  return {
    account_id: value("r2_account_id"),
    api_token: value("r2_api_token"),
    buckets: parseCloudHomeBuckets(value("managed_vm_home_buckets")),
  };
}

// ---- reading a bucket

/** GET from the bucket's API. Undefined if it doesn't exist. Throws if there is
 * no usable answer. */
type ReadBucket = (path: string) => Promise<Record<string, any> | undefined>;

function bucketReader(
  { account_id, api_token }: BucketSettings,
  bucket: string,
  fetch_impl: typeof fetch,
): ReadBucket {
  return async (path) => {
    const response = await fetch_impl(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account_id)}/r2/buckets/${bucket}${path}`,
      {
        headers: {
          authorization: `Bearer ${api_token}`,
          // (a bucket of the same name may exist in another jurisdiction)
          "cf-r2-jurisdiction": "default",
        },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    const body = (await response.json().catch(() => undefined)) as any;
    if (response.status === 404 && body?.success === false) return undefined;
    if (
      !response.ok ||
      body?.success !== true ||
      body.result == null ||
      typeof body.result !== "object"
    ) {
      const error = body?.errors?.[0];
      throw new Error(
        `reading ${bucket}${path}: ${response.status} ${error?.code ?? ""} ${error?.message ?? "invalid response"}`.slice(
          0,
          300,
        ),
      );
    }
    return body.result;
  };
}

/** The rules in force: every one that isn't explicitly disabled. R2 may leave
 * out `rules` when there are none. */
function activeRules(result: Record<string, any> | undefined): any[] {
  const rules = result?.rules ?? [];
  if (!result || !Array.isArray(rules)) throw new Error("no list of rules");
  return rules.filter((rule) => rule?.enabled !== false);
}

/** All that a lifecycle rule may have: it may only abort unfinished uploads. */
const HARMLESS_LIFECYCLE = new Set([
  "id",
  "enabled",
  "conditions",
  "abortMultipartUploadsTransition",
]);

/** What is wrong with a bucket. Throws if it couldn't be read. */
async function bucketProblems(
  read: ReadBucket,
  { bucket, region }: CloudHomeBucket,
): Promise<string[]> {
  const info = await read("");
  if (!info) return ["it doesn't exist"];
  const problems: string[] = [];
  if (info.name !== bucket) problems.push("R2 answered for another bucket");
  if (`${info.location ?? ""}`.toLowerCase() !== region) {
    problems.push(`its location is ${info.location ?? "unknown"}`);
  }
  if ((info.jurisdiction ?? "default") !== "default") {
    problems.push(`its jurisdiction is ${info.jurisdiction}`);
  }
  // Nothing but the hub may delete a save: a /home that hasn't changed for long
  // is live data all the same.
  for (const rule of activeRules(await read("/lifecycle"))) {
    if (
      rule == null ||
      Object.entries(rule).some(
        ([key, value]) =>
          !HARMLESS_LIFECYCLE.has(key) &&
          value != null &&
          !(Array.isArray(value) && !value.length),
      )
    ) {
      problems.push(`lifecycle rule ${rule?.id} deletes or moves objects`);
    }
  }
  // A lock would refuse the overwriting of HEAD, or the deletion of a /home.
  if (activeRules(await read("/lock")).length) {
    problems.push("it has a lock rule");
  }
  if ((await read("/domains/managed"))?.enabled !== false) {
    problems.push("its public r2.dev address isn't off");
  }
  const domains = (await read("/domains/custom"))?.domains;
  if (
    !Array.isArray(domains) ||
    domains.some((domain) => domain?.enabled !== false)
  ) {
    problems.push("it may be public on a domain of its own");
  }
  return problems;
}

export interface CheckedBucket extends CloudHomeBucket {
  /** what is wrong; undefined if it couldn't be read this time */
  problems?: string[];
}

/** Reads every listed bucket and records the results for this bay. One that
 * can't be read keeps its last result, until that expires. Throws if the list is
 * malformed. */
export async function checkCloudHomeBuckets({
  fetch_impl = fetch,
}: { fetch_impl?: typeof fetch } = {}): Promise<CheckedBucket[]> {
  const settings = await bucketSettings();
  if (!settings.buckets.length) return [];
  if (!settings.account_id || !settings.api_token) {
    throw new Error("cloud /home buckets need the R2 account and API token");
  }
  const checked: CheckedBucket[] = [];
  for (const entry of settings.buckets) {
    const { bucket, region } = entry;
    // The result is as old as the start of the reading. (As text: a Date would
    // lose the microseconds, and with them which of two checks was first.)
    const { rows } = await getPool().query(
      "SELECT NOW()::timestamp::text AS started",
    );
    let problems: string[];
    try {
      problems = await bucketProblems(
        bucketReader(settings, bucket, fetch_impl),
        entry,
      );
    } catch (err) {
      logger.warn("cloud /home: could not check a bucket", {
        bucket,
        err: `${(err as Error)?.message ?? err}`.slice(0, 300),
      });
      checked.push(entry);
      continue;
    }
    if (problems.length) {
      logger.error("cloud /home: a bucket isn't as required", {
        bucket,
        region,
        problems,
      });
    }
    await getPool().query(
      `INSERT INTO compute_cloud_volume_buckets AS b
         (bucket, account_id, region, problems, checked_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::timestamp)
       ON CONFLICT (bucket) DO UPDATE SET
         account_id=EXCLUDED.account_id, region=EXCLUDED.region,
         problems=EXCLUDED.problems, checked_at=EXCLUDED.checked_at
       WHERE b.checked_at < EXCLUDED.checked_at`,
      [
        bucket,
        settings.account_id,
        region,
        JSON.stringify(problems),
        rows[0].started,
      ],
    );
    checked.push({ ...entry, problems });
  }
  return checked;
}

// ---- placing a new volume

/** The R2 location nearest to a provider's region; undefined for a region that
 * isn't known. (mapCloudRegionToR2Region answers with its default then: a
 * volume's place is for good, so it is never guessed.) */
function nearestLocation(vm_region: string): R2Region | undefined {
  const region = vm_region.trim().toLowerCase();
  // (the mapping doesn't know it)
  if (/^uk-/.test(region)) return "weur";
  const location = mapCloudRegionToR2Region(region);
  return location === DEFAULT_R2_REGION && !/^us-(west|south)/.test(region)
    ? undefined
    : location;
}

/** A new volume can't be placed now. */
export class CloudVolumePlacementError extends Error {
  constructor(reason: string) {
    super(`no storage for a new cloud /home: ${reason}`);
    this.name = "CloudVolumePlacementError";
  }
}

/** Where a new volume of a VM in this provider region goes. Refused if the
 * nearest listed bucket isn't verified: another one, farther away, would be the
 * volume's place for good because of a problem that may pass. */
export async function placeCloudVolume(
  vm_region: string | null | undefined,
): Promise<{ bucket: string; region: R2Region }> {
  const { account_id, buckets } = await bucketSettings();
  const near = nearestLocation(vm_region ?? "");
  if (!near) {
    throw new CloudVolumePlacementError(
      `unknown VM region ${vm_region || "(none)"}`,
    );
  }
  const [nearest] = buckets.sort(
    (a, b) =>
      rankR2RegionDistance(near, a.region) -
      rankR2RegionDistance(near, b.region),
  );
  if (!nearest) throw new CloudVolumePlacementError("no bucket is configured");
  const { bucket, region } = nearest;
  const { rows } = await getPool().query(
    `SELECT problems,
            checked_at > NOW() - $4 * interval '1 millisecond' AS fresh
       FROM compute_cloud_volume_buckets
      WHERE bucket=$1 AND account_id=$2 AND region=$3`,
    [bucket, account_id, region, BUCKET_CHECK_MAX_AGE_MS],
  );
  const problems = rows[0]?.problems;
  if (!rows[0]?.fresh || !Array.isArray(problems)) {
    throw new CloudVolumePlacementError(`${bucket} wasn't checked recently`);
  }
  if (problems.length) {
    throw new CloudVolumePlacementError(`${bucket}: ${problems.join("; ")}`);
  }
  return { bucket, region };
}

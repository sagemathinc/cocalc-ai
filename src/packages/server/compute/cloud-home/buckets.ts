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
//   that something is off, it isn't taken to be off. It takes several requests: a
//   problem that one of them shows counts at once, even if the others fail, but
//   "nothing wrong" needs a usable answer to every one. Only one check runs at a
//   time on a bay, so what it saw last is also what it writes last.
// - placeCloudVolume says where a NEW volume goes: the listed bucket nearest to
//   the VM, only if its last check found nothing wrong and isn't too old. The
//   volume's row keeps that bucket for good (ensureCloudVolume), so this is never
//   asked again for it, and neither the list nor a failed check affects it.
//
// Several bays: the seed bay owns the list, like every site setting, and the
// others have a copy. Each bay checks the buckets itself and uses only its own
// results; the bay that owns a VM places its volume.

import getLogger from "@cocalc/backend/logger";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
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

/** Each listed bucket is checked again once its last result is this old. */
const CHECK_EVERY_MS = 60 * 60_000;
/** Admins are told once a bucket has had no complete check for this long, */
const UNCHECKED_ALERT_MS = 3 * 60 * 60_000;
/** but only after this process has seen it so for a while: a bucket that was just
 * listed, or a site that was down, gets its check first. */
const UNCHECKED_GRACE_MS = 15 * 60_000;
export const BUCKET_ALERT_SUBJECT = "Cloud /home buckets need attention";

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

const isObject = (value: unknown): value is Record<string, any> =>
  value != null && typeof value === "object" && !Array.isArray(value);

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
    if (!response.ok || body?.success !== true || !isObject(body.result)) {
      const error = body?.errors?.[0];
      throw new Error(
        `${response.status} ${error?.code ?? ""} ${error?.message ?? "invalid response"}`,
      );
    }
    return body.result;
  };
}

/** The rules in an answer, and whether it is as documented: an object with a list
 * of rules, each an object. No `rules` at all is taken for none, but only in an
 * answer that has nothing else either. */
function rulesOf(result: Record<string, any> | undefined): {
  rules: Record<string, any>[];
  valid: boolean;
} {
  if (result && !Object.keys(result).length) return { rules: [], valid: true };
  const all: unknown = result?.rules;
  if (!Array.isArray(all)) return { rules: [], valid: false };
  const rules = all.filter(isObject);
  return { rules, valid: rules.length === all.length };
}

/** (one that doesn't say whether it is on counts as on) */
const isActive = (rule: Record<string, any>) => rule.enabled !== false;

// What Cloudflare documents of these rules, down to the last part. One that is
// disabled must have this form too: else we don't know what we read.

type Form = (value: unknown) => boolean;

/** An object with these parts; the `optional` ones may be left out. */
const object =
  (parts: Record<string, Form>, optional: Record<string, Form> = {}): Form =>
  (value) =>
    isObject(value) &&
    Object.entries(parts).every(([key, form]) => form(value[key])) &&
    Object.entries(optional).every(
      ([key, form]) => value[key] === undefined || form(value[key]),
    );
const listOf =
  (form: Form): Form =>
  (value) =>
    Array.isArray(value) && value.every(form);
const oneOf =
  (...forms: Form[]): Form =>
  (value) =>
    forms.some((form) => form(value));
const exactly =
  (text: string): Form =>
  (value) =>
    value === text;
const isString: Form = (value) => typeof value === "string";
const isBoolean: Form = (value) => typeof value === "boolean";
const isSeconds: Form = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 0;
/** One that exists: Date.parse takes February 30 for March 2, and 24:00 for the
 * next day. */
const isDateTime: Form = (value) => {
  const m =
    typeof value === "string" &&
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!m) return false;
  const time = Date.parse(`${m[1]}Z`);
  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === m[1]
  );
};

const AGE = object({ type: exactly("Age"), maxAge: isSeconds });
const DATE = object({ type: exactly("Date"), date: isDateTime });

/** the parts of a lifecycle rule that do something */
const TRANSITIONS: Record<string, Form> = {
  abortMultipartUploadsTransition: object({}, { condition: AGE }),
  deleteObjectsTransition: object({}, { condition: oneOf(AGE, DATE) }),
  storageClassTransitions: listOf(
    object({
      condition: oneOf(AGE, DATE),
      storageClass: exactly("InfrequentAccess"),
    }),
  ),
};
const LIFECYCLE_PARTS: Record<string, Form> = {
  id: isString,
  enabled: isBoolean,
  // (documented as required, but a rule for the whole bucket has none)
  conditions: object({}, { prefix: isString }),
};
const isLifecycleRule = object(LIFECYCLE_PARTS, TRANSITIONS);

const isLockRule = object(
  {
    id: isString,
    enabled: isBoolean,
    condition: oneOf(
      object({ type: exactly("Age"), maxAgeSeconds: isSeconds }),
      DATE,
      object({ type: exactly("Indefinite") }),
    ),
  },
  { prefix: isString },
);

/** A rule may only abort unfinished uploads. One with a part that we don't know may
 * do anything. (A known part in another form than documented says nothing.) */
const deletesOrMoves = (rule: Record<string, any>) =>
  isObject(rule.deleteObjectsTransition) ||
  (Array.isArray(rule.storageClassTransitions) &&
    rule.storageClassTransitions.some(isObject)) ||
  Object.entries(rule).some(
    ([key, value]) =>
      value != null &&
      !Object.hasOwn(LIFECYCLE_PARTS, key) &&
      !Object.hasOwn(TRANSITIONS, key),
  );

/** What is wrong with a bucket, and what couldn't be read of it. Never throws. */
async function inspectBucket(
  read: ReadBucket,
  { bucket, region }: CloudHomeBucket,
): Promise<{ problems: string[]; unread: string[] }> {
  const problems: string[] = [];
  const unread: string[] = [];
  /** Each by itself: one that fails hides nothing that another one finds.
   * `check` returns false if the answer isn't as documented. */
  const look = async (
    path: string,
    check: (result: Record<string, any> | undefined) => boolean | void,
  ) => {
    try {
      if (check(await read(path)) === false) {
        throw new Error("not an answer as documented");
      }
    } catch (err) {
      unread.push(
        `${path || "/"}: ${(err as Error)?.message ?? err}`.slice(0, 300),
      );
    }
  };
  let exists = true;
  await look("", (info) => {
    if (!info) {
      exists = false;
      problems.push("it doesn't exist");
      return;
    }
    const { name, location, jurisdiction = "default" } = info;
    if (isString(name) && name !== bucket) {
      problems.push("R2 answered for another bucket");
    }
    if (isString(location) && location.toLowerCase() !== region) {
      problems.push(`its location is ${location || "unknown"}`);
    }
    if (isString(jurisdiction) && jurisdiction !== "default") {
      problems.push(`its jurisdiction is ${jurisdiction}`);
    }
    return [name, location, jurisdiction].every(isString);
  });
  if (!exists) return { problems, unread };
  // Nothing but the hub may delete a save: a /home that hasn't changed for long
  // is live data all the same.
  await look("/lifecycle", (result) => {
    const { rules, valid } = rulesOf(result);
    for (const rule of rules.filter(isActive).filter(deletesOrMoves)) {
      problems.push(`lifecycle rule ${rule.id} deletes or moves objects`);
    }
    return valid && rules.every(isLifecycleRule);
  });
  // A lock would refuse the overwriting of HEAD, or the deletion of a /home.
  await look("/lock", (result) => {
    const { rules, valid } = rulesOf(result);
    if (rules.some(isActive)) problems.push("it has a lock rule");
    return valid && rules.every(isLockRule);
  });
  await look("/domains/managed", (result) => {
    if (result?.enabled !== false) {
      problems.push("its public r2.dev address isn't off");
    }
  });
  await look("/domains/custom", (result) => {
    const domains = result?.domains;
    if (
      !Array.isArray(domains) ||
      domains.some((domain) => domain?.enabled !== false)
    ) {
      problems.push("it may be public on a domain of its own");
    }
  });
  return { problems, unread };
}

export interface CheckedBucket extends CloudHomeBucket {
  /** what is wrong. Undefined if nothing was found, but not all could be read */
  problems?: string[];
  /** what couldn't be read this time, and why: alert */
  unread?: string[];
}

/** Reads every listed bucket and records the results for this bay. One that can't
 * be read whole, with nothing wrong in the rest, keeps its last result, good or
 * bad, until that expires. Undefined, and nothing is read, while another check runs
 * on this bay. Throws if the list is malformed.
 * So it can end without a result, or hang, and a result that came too late to be
 * stored is still returned: alertCloudHomeBuckets looks at what is stored. */
export async function checkCloudHomeBuckets({
  fetch_impl = fetch,
}: { fetch_impl?: typeof fetch } = {}): Promise<CheckedBucket[] | undefined> {
  const settings = await bucketSettings();
  if (!settings.buckets.length) return [];
  if (!settings.account_id || !settings.api_token) {
    throw new Error("cloud /home buckets need the R2 account and API token");
  }
  return await withSessionAdvisoryLock({
    lockKey: "cloud-home-bucket-check",
    fn: async () => {
      const checked: CheckedBucket[] = [];
      for (const entry of settings.buckets) {
        checked.push(await checkBucket(settings, entry, fetch_impl));
      }
      return checked;
    },
  });
}

/** (Only by the one check that runs. Should its lock be lost, because the connection
 * broke, it still doesn't replace a newer result.) */
async function checkBucket(
  settings: BucketSettings,
  entry: CloudHomeBucket,
  fetch_impl: typeof fetch,
): Promise<CheckedBucket> {
  const { bucket, region } = entry;
  // the result is as old as the start of the reading
  const { rows } = await getPool().query(
    "SELECT NOW()::timestamp::text AS started",
  );
  const { problems, unread } = await inspectBucket(
    bucketReader(settings, bucket, fetch_impl),
    entry,
  );
  if (unread.length) {
    logger.warn("cloud /home: could not check all of a bucket", {
      bucket,
      unread,
    });
    if (!problems.length) return { ...entry, unread };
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
     WHERE b.checked_at <= EXCLUDED.checked_at`,
    [
      bucket,
      settings.account_id,
      region,
      JSON.stringify(problems),
      rows[0].started,
    ],
  );
  return { ...entry, problems, ...(unread.length && { unread }) };
}

/** The last stored result of a listed bucket, if it is for the same account and
 * location, and its age. */
async function lastResults({
  account_id,
  buckets,
}: BucketSettings): Promise<
  { bucket: string; problems?: string[]; age_ms: number }[]
> {
  const { rows } = await getPool().query<{
    bucket: string;
    region: string;
    problems: string[];
    age_ms: number;
  }>(
    `SELECT bucket, region, problems,
            (EXTRACT(EPOCH FROM NOW() - checked_at) * 1000)::float8 AS age_ms
       FROM compute_cloud_volume_buckets
      WHERE account_id=$1 AND bucket=ANY($2)`,
    [account_id, buckets.map(({ bucket }) => bucket)],
  );
  return buckets.map(({ bucket, region }) => {
    const row = rows.find((r) => r.bucket === bucket && r.region === region);
    return {
      bucket,
      problems: row?.problems,
      age_ms: row?.age_ms ?? Infinity,
    };
  });
}

/** For a maintenance task of every hub, every few minutes: checks the buckets once
 * an hour, and one that was just listed at the next pass. */
export async function checkCloudHomeBucketsWhenDue(
  opts: { fetch_impl?: typeof fetch } = {},
): Promise<CheckedBucket[] | undefined> {
  const last = await lastResults(await bucketSettings());
  if (!last.some(({ age_ms }) => age_ms >= CHECK_EVERY_MS)) return;
  return await checkCloudHomeBuckets(opts);
}

/** since when this process has seen a bucket without a recent result */
const uncheckedSince = new Map<string, number>();

/** Alerts while a listed bucket isn't as required or has no recent complete check,
 * or the list can't be read. From the stored results alone, so also if the check
 * hangs or always fails: a maintenance task of its own. Returns what is wrong.
 * Throws if no admin can be told. */
export async function alertCloudHomeBuckets(): Promise<string[]> {
  const wrong: string[] = [];
  let settings: BucketSettings | undefined;
  try {
    settings = await bucketSettings();
  } catch (err) {
    wrong.push(`managed_vm_home_buckets: ${(err as Error).message}`);
  }
  for (const last of settings ? await lastResults(settings) : []) {
    const { bucket, problems, age_ms } = last;
    if (problems?.length) wrong.push(`${bucket}: ${problems.join("; ")}`);
    if (age_ms < UNCHECKED_ALERT_MS) {
      uncheckedSince.delete(bucket);
      continue;
    }
    const since = uncheckedSince.get(bucket) ?? Date.now();
    uncheckedSince.set(bucket, since);
    if (Date.now() - since >= UNCHECKED_GRACE_MS) {
      wrong.push(`${bucket}: not checked completely for more than 3 hours`);
    }
  }
  if (!wrong.length) {
    await conditionCleared(BUCKET_ALERT_SUBJECT);
    return wrong;
  }
  await conditionAlert({
    subject: BUCKET_ALERT_SUBJECT,
    body: [
      ...wrong.map((line) => `- ${line}`),
      "",
      "No new cloud /home is placed in a bucket that isn't as required, or that wasn't checked for 26 hours. The hub's log says why a check failed. See docs/managed-vm-cloud-home.md, Buckets.",
    ].join("\n"),
    reminderMinutes: 24 * 60,
    required: true,
  });
  return wrong;
}

// ---- placing a new volume

/** The R2 location nearest to a provider's region, by the start of its name: names
 * aren't checked against the providers' lists, so any "us-..." is in North America.
 * Undefined if that says nothing. (mapCloudRegionToR2Region answers with its
 * default then: a volume's place is for good, so it is never guessed.) */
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
      `can't tell where the VM region ${vm_region || "(none)"} is`,
    );
  }
  // (No two are equally near: the distance is the place in an order of all
  // locations, and each location is listed at most once.)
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

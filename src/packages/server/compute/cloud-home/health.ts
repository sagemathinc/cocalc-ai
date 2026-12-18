/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Is this hub ready for cloud /home (docs/managed-vm-cloud-home.md,
// "Before real users")?
// - the hub can run its pinned sb-cloud (`sb-cloud --help`): every save
//   and restore needs it, since the hub reads R2's HEAD itself;
// - scheduled retention is on and the pinned binary has forget/prune;
//   otherwise every snapshot is kept forever, including deleted files'
//   data, so new cloud /home VMs are refused unless an admin overrides it
//   (managed_vm_home_allow_without_retention);
// - the hub runs sb-cloud inside the operator's sandbox
//   (COCALC_SB_CLOUD_SANDBOX), or under the explicit development override
//   (COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1, shown as a warning); otherwise it
//   can't run it at all, and new cloud /home VMs are refused;
// - the hub's secrets for its own runs are on tmpfs.
// Shown to admins as a launch health check, logged at the worker's start.

import {
  storageMeterHealth,
  storageMeterStatus,
  type StorageMeterStatus,
} from "./meter";
import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getCloudHomeConfig, getCloudHomeProvisioning } from "./config";
import {
  checkParentKeyScope,
  loadBucketStatuses,
  regionUsable,
  vmHomeBucketName,
  VMHOME_BUCKET_MAX_AGE_MS,
  VMHOME_BUCKET_STALE_MS,
  type ParentKeyScopeResult,
  type VmHomeBucketStatus,
  type VmHomeTarget,
} from "./buckets";
import { R2_REGIONS, R2_REGION_LABELS } from "@cocalc/util/consts/r2-regions";
import {
  checkHubSbCloud,
  hubSbCloudDiesWithHub,
  hubSecretsLocation,
  sweepStaleHubRunDirs,
  type HubSbCloudCheck,
} from "./hub-run";

const logger = getLogger("server:compute:cloud-home:health");

const yes = (value: unknown) =>
  value === true || value === "yes" || value === "true";

export interface CloudHomeHealth {
  level: "healthy" | "warning" | "critical";
  summary: string;
  details: string[];
  /** cloud /home is set up on this site */
  configured: boolean;
  /** new cloud /home VMs may be created (retention ready, or overridden) */
  newVmsAllowed: boolean;
  /** why not, for the owner */
  refusal?: string;
}

export interface CloudHomeHealthDeps {
  settings: () => Promise<Record<string, unknown>>;
  configured: () => Promise<boolean>;
  /** the hub's binary, only if pinned (throws otherwise) */
  binary: () => Promise<{ path: string; sha256: string }>;
  binaryPath: () => Promise<string>;
  check: (path: string) => Promise<HubSbCloudCheck>;
  supportsRetention: (binary: {
    path: string;
    sha256: string;
  }) => Promise<boolean>;
  secretsOnTmpfs: () => Promise<boolean>;
  /** a hub-side sb-cloud run dies with the hub even when it is killed
   * outright (setpriv --pdeathsig, or the sandbox's --die-with-parent):
   * retention runs are refused without it */
  diesWithHub: () => boolean;
  /** the buckets' prefix (r2_bucket_prefix) and Cloudflare account */
  target: () => Promise<VmHomeTarget | undefined>;
  /** the buckets are being provisioned (managed_vm_home_provision_buckets
   * with the admin token, account and prefix set) */
  provisioning: () => Promise<boolean>;
  /** this bay's last check of the per-region buckets */
  buckets: () => Promise<VmHomeBucketStatus[]>;
  /** the parent key's scope problems and missing buckets, or why they
   * couldn't be read */
  parentKeyScope: () => Promise<ParentKeyScopeResult | undefined>;
  /** the storage meter's coverage (storage.ts) */
  meter: () => Promise<StorageMeterStatus>;
  now: () => Date;
}

const defaultDeps: CloudHomeHealthDeps = {
  settings: async () => (await getServerSettings()) as Record<string, unknown>,
  configured: async () => {
    try {
      return !!(await getCloudHomeConfig());
    } catch {
      return true; // misconfigured: reported as an error below
    }
  },
  binary: async () => {
    const { pinnedSbCloudBinary, sbCloudBinaryPath } =
      await import("./lifecycle");
    const { sha256 } = await pinnedSbCloudBinary();
    return { path: sbCloudBinaryPath(), sha256 };
  },
  binaryPath: async () => (await import("./lifecycle")).sbCloudBinaryPath(),
  check: checkHubSbCloud,
  supportsRetention: async (binary) => {
    const { sbCloudSupportsRetention } = await import("./retention");
    return await sbCloudSupportsRetention(binary);
  },
  secretsOnTmpfs: async () => (await hubSecretsLocation()).tmpfs,
  diesWithHub: () => hubSbCloudDiesWithHub(),
  target: async () => {
    const config = await getCloudHomeConfig().catch(() => undefined);
    if (config) {
      return { prefix: config.bucketPrefix, accountId: config.r2.account_id };
    }
    const provisioning = await getCloudHomeProvisioning();
    return provisioning
      ? { prefix: provisioning.bucketPrefix, accountId: provisioning.accountId }
      : undefined;
  },
  buckets: loadBucketStatuses,
  provisioning: async () => !!(await getCloudHomeProvisioning()),
  parentKeyScope: () => checkParentKeyScope(),
  meter: () => storageMeterStatus(),
  now: () => new Date(),
};

/** Each region's bucket as health lines, by the same rule that admits new
 * volumes (regionUsable): critical when a bucket of this site isn't usable
 * (its last check found a problem, its checks stopped, or the parent key
 * doesn't reach it); a warning when it isn't checked yet in this account,
 * or its last check is hours old. */
export function bucketHealth(
  target: VmHomeTarget | undefined,
  statuses: readonly VmHomeBucketStatus[],
  opts: { now?: Date; missingGrants?: ReadonlySet<string> } = {},
): { level: CloudHomeHealth["level"]; details: string[]; usable: number } {
  let level: CloudHomeHealth["level"] = "healthy";
  const warn = () => {
    if (level === "healthy") level = "warning";
  };
  const details: string[] = [];
  let usable = 0;
  if (!target) {
    return {
      level: "critical",
      details: ["Storage: no R2 account and bucket prefix configured."],
      usable,
    };
  }
  const now = opts.now ?? new Date();
  for (const region of R2_REGIONS) {
    const label = `${R2_REGION_LABELS[region]} (${region})`;
    let expected: string;
    try {
      expected = vmHomeBucketName(target.prefix, region);
    } catch (err) {
      level = "critical";
      details.push(`Storage ${label}: ${(err as Error).message}`);
      continue;
    }
    const status = statuses.find((s) => s.region === region);
    const result = regionUsable(region, statuses, target, {
      now,
      missingGrants: opts.missingGrants,
    });
    if (result.usable) {
      usable += 1;
      const age = now.getTime() - status!.checked_at.getTime();
      details.push(
        `Storage ${label}: ${expected}, location ${status!.location} verified ${status!.checked_at.toISOString()}.`,
      );
      if (age > VMHOME_BUCKET_STALE_MS) {
        warn();
        details.push(
          `Storage ${label}: last checked ${Math.round(age / 3_600_000)} h ago; hourly checks are being missed (no new volumes there after ${VMHOME_BUCKET_MAX_AGE_MS / 3_600_000} h).`,
        );
      }
    } else if (
      !status ||
      status.bucket !== expected ||
      status.account_id !== target.accountId
    ) {
      warn();
      details.push(
        `Storage ${label}: ${expected} ${result.reason}; no new volumes there until it is verified.`,
      );
    } else {
      level = "critical";
      details.push(
        `Storage ${label}: ${expected} NOT USABLE (no new volumes there): ${result.reason}.`,
      );
    }
  }
  return { level, details, usable };
}

/** What a user sees when new cloud drives are refused for an operational
 * reason of the hub's (the admin detail is in the health check). */
export const CLOUD_DRIVE_UNAVAILABLE_MESSAGE =
  "The cloud drive isn't available right now. Try again later, or create the VM without a cloud drive.";

/** Admin text (health details), never shown to a user. */
export const RETENTION_GATE_MESSAGE =
  "New cloud /home VMs are disabled on this site until an admin turns on scheduled retention for cloud /home (and installs an sb-cloud that supports forget and prune): without it every saved version of /home, including deleted files, is kept forever. An admin may override this with the site setting “Managed VM /home: allow without retention”.";

/** Admin text (health details), never shown to a user. */
export const NO_STORAGE_MESSAGE =
  "New cloud /home VMs are disabled on this site: no region's cloud /home storage has been verified yet (an admin can see why in the cloud /home health).";

/** The admin-facing state of cloud /home on this hub. Never throws. */
export async function cloudHomeHealth(
  overrides: Partial<CloudHomeHealthDeps> = {},
): Promise<CloudHomeHealth> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    if (!(await deps.configured())) {
      // (bootstrapping: the buckets come first, then the parent key scoped
      //  to them; until it is set, cloud /home isn't offered)
      if (await deps.provisioning()) {
        const buckets = bucketHealth(
          await deps.target(),
          await deps.buckets(),
          {
            now: deps.now(),
          },
        );
        return {
          level: buckets.level === "critical" ? "critical" : "warning",
          summary:
            "Cloud /home storage is being provisioned; it isn't offered until the VM /home parent key is set.",
          details: [
            ...buckets.details,
            "No VM /home parent key yet (Managed VM /home: R2 access key id): create it scoped to exactly the six buckets above.",
          ],
          configured: false,
          newVmsAllowed: true,
        };
      }
      return {
        level: "healthy",
        summary: "Cloud /home for managed VMs is not configured.",
        details: [],
        configured: false,
        newVmsAllowed: true,
      };
    }
    const settings = await deps.settings();
    const details: string[] = [];
    let level: CloudHomeHealth["level"] = "healthy";
    // (the pin first: a binary that isn't the pinned build is never run,
    //  not even for the readiness probe)
    let binary: { path: string; sha256: string } | undefined;
    let pinError: string | undefined;
    try {
      binary = await deps.binary();
    } catch (err) {
      pinError = `${(err as Error)?.message ?? err}`;
    }
    const check: HubSbCloudCheck = binary
      ? await deps.check(await deps.binaryPath())
      : {
          ok: false,
          error: pinError ?? "the pinned sb-cloud isn't installed on the hub",
        };
    if (!check.ok) {
      level = "critical";
      details.push(check.error ?? "sb-cloud doesn't run on the hub");
    } else if (check.version) {
      details.push(`Hub sb-cloud: ${check.version}`);
    }
    if (check.ok && check.sandbox?.mode === "sandboxed") {
      details.push(
        `Hub sb-cloud sandbox (COCALC_SB_CLOUD_SANDBOX): ${check.sandbox.command ?? "set"}`,
      );
    } else if (check.ok && check.sandbox?.mode === "unsandboxed-allowed") {
      if (level === "healthy") level = "warning";
      details.push(
        "Hub sb-cloud runs WITHOUT a sandbox (COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1): for development only, not for real users.",
      );
    }
    if (binary && check.ok) {
      details.push(`Hub sb-cloud: pinned build ${binary.sha256.slice(0, 12)}`);
    }
    const retentionOn = yes(settings.managed_vm_home_retention_enabled);
    const supports =
      binary && check.ok ? await deps.supportsRetention(binary) : false;
    const diesWithHub = deps.diesWithHub();
    const retentionReady = retentionOn && supports && diesWithHub;
    const override = yes(settings.managed_vm_home_allow_without_retention);
    if (!retentionOn) {
      details.push(
        "Scheduled retention (Managed VM /home: scheduled retention) is off: every snapshot is kept.",
      );
    }
    if (retentionOn && !diesWithHub) {
      if (level === "healthy") level = "warning";
      details.push(
        "Retention runs are refused: a run could outlive a hub killed outright (without a sandbox: install util-linux setpriv with --pdeathsig; with a sandbox, setpriv isn't enough: put --die-with-parent in COCALC_SB_CLOUD_SANDBOX as its own argument and have the sandbox apply it).",
      );
    }
    if (binary && check.ok && !supports) {
      details.push(
        "The pinned sb-cloud has no forget/prune (sagebrush-agent #1131).",
      );
    }
    // the parent key first: a bucket it is known not to reach takes no new
    // volumes. Its scope must be exactly the cloud /home buckets (a wider
    // one is wider exposure if it leaks).
    const scope = await deps.parentKeyScope();
    const missingGrants = new Set(
      scope && "missing" in scope ? scope.missing : [],
    );
    const buckets = bucketHealth(await deps.target(), await deps.buckets(), {
      now: deps.now(),
      missingGrants,
    });
    if (buckets.level === "critical") level = "critical";
    else if (buckets.level === "warning" && level === "healthy") {
      level = "warning";
    }
    details.push(...buckets.details);
    if (!(await deps.provisioning())) {
      if (level === "healthy") level = "warning";
      details.push(
        "Bucket provisioning is off (Managed VM /home: provision storage buckets): the buckets aren't re-checked. A region's last result counts until it is 26 hours old; after that no new volume goes there.",
      );
    }
    if (scope && "error" in scope) {
      if (level === "healthy") level = "warning";
      details.push(`Parent key scope not verified: ${scope.error}`);
    } else if (scope && scope.problems.length) {
      level = "critical";
      details.push(
        `Parent key scope is wrong (Managed VM /home R2 access key): ${scope.problems.join("; ")}.`,
      );
    } else if (scope) {
      details.push(
        "Parent key scope: exactly the cloud /home buckets, verified.",
      );
    }
    try {
      const meter = storageMeterHealth(await deps.meter());
      if (meter.warning && level === "healthy") level = "warning";
      details.push(meter.detail);
    } catch (err) {
      if (level === "healthy") level = "warning";
      details.push(
        `Storage meter status not read: ${`${(err as Error)?.message ?? err}`.slice(0, 200)}`,
      );
    }
    if (!(await deps.secretsOnTmpfs())) {
      if (level === "healthy") level = "warning";
      details.push(
        "No private tmpfs for the hub's sb-cloud secrets (XDG_RUNTIME_DIR or /dev/shm): they are written to the temporary directory on disk.",
      );
    }
    // (a new cloud /home VM needs the pinned build installed and running on
    //  the hub, sandboxed or under the development override, whatever the
    //  retention override says: every save and restore needs it. check.ok
    //  implies the pin was verified: the probe runs only then. It also needs
    //  a usable bucket in some region; which region is checked when the VM
    //  is created and again when its volume is placed.)
    const newVmsAllowed =
      !!binary &&
      check.ok &&
      (retentionReady || override) &&
      buckets.usable > 0;
    // (the reason, for admins only: a user sees CLOUD_DRIVE_UNAVAILABLE_MESSAGE)
    const reason =
      !binary || !check.ok
        ? `New cloud /home VMs are disabled on this site: ${check.error ?? "the hub can't run its sb-cloud"}`
        : !(retentionReady || override)
          ? retentionOn && supports && !diesWithHub
            ? CLOUD_DRIVE_UNAVAILABLE_MESSAGE
            : RETENTION_GATE_MESSAGE
          : buckets.usable === 0
            ? NO_STORAGE_MESSAGE
            : undefined;
    const refusal = newVmsAllowed ? undefined : CLOUD_DRIVE_UNAVAILABLE_MESSAGE;
    if (!newVmsAllowed && reason)
      details.push(`Why users are refused: ${reason}`);
    // the retention sentence from the final admission (only when the hub can
    // run its pinned sb-cloud: otherwise that is the reason)
    if (!retentionReady && binary && check.ok) {
      if (level === "healthy") level = "warning";
      details.push(
        !override
          ? "New cloud /home VMs are refused until retention is ready, or an admin sets Managed VM /home: allow without retention."
          : newVmsAllowed
            ? "New cloud /home VMs are allowed anyway (Managed VM /home: allow without retention)."
            : "Managed VM /home: allow without retention is on, but new cloud /home VMs are still refused: no region's storage is usable.",
      );
    }
    const summary =
      level === "critical"
        ? check.ok
          ? "Cloud /home storage needs attention: a bucket or the parent key isn't as required."
          : "Cloud /home saves and restores will fail: the hub can't run its sb-cloud."
        : !newVmsAllowed
          ? buckets.usable === 0
            ? "New cloud /home VMs are refused: no region's storage is usable right now."
            : "New cloud /home VMs are refused (see below)."
          : level === "warning"
            ? "Cloud /home works, but is not ready for real users."
            : "Cloud /home: the hub runs its sb-cloud and retention is on.";
    return {
      level,
      summary,
      details,
      configured: true,
      newVmsAllowed,
      refusal,
    };
  } catch (err) {
    return {
      level: "critical",
      summary: "Unable to check cloud /home on this hub.",
      details: [`${(err as Error)?.message ?? err}`],
      configured: true,
      newVmsAllowed: false,
      refusal: CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
    };
  }
}

/** Throws (a message for the owner) when new cloud /home VMs are refused. */
export async function assertNewCloudHomeVmAllowed(
  overrides: Partial<CloudHomeHealthDeps> = {},
): Promise<void> {
  const health = await cloudHomeHealth(overrides);
  if (!health.newVmsAllowed) {
    throw new Error(health.refusal ?? CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
  }
}

/** At the worker's start: remove run directories a crashed hub left, and
 * log loudly if this hub can't run its sb-cloud. Never throws. */
export async function cloudHomeHubStartup(): Promise<void> {
  try {
    await sweepStaleHubRunDirs();
  } catch (err) {
    logger.warn("cloud /home: could not sweep stale run directories", {
      err: `${err}`,
    });
  }
  const health = await cloudHomeHealth();
  if (!health.configured) return;
  const log = health.level === "healthy" ? logger.info : logger.error;
  log.call(logger, `cloud /home on this hub: ${health.summary}`, {
    details: health.details,
  });
}

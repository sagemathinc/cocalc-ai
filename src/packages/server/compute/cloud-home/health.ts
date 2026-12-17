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

import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getCloudHomeConfig } from "./config";
import {
  checkHubSbCloud,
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
};

export const RETENTION_GATE_MESSAGE =
  "New cloud /home VMs are disabled on this site until an admin turns on scheduled retention for cloud /home (and installs an sb-cloud that supports forget and prune): without it every saved version of /home, including deleted files, is kept forever. An admin may override this with the site setting “Managed VM /home: allow without retention”.";

/** The admin-facing state of cloud /home on this hub. Never throws. */
export async function cloudHomeHealth(
  overrides: Partial<CloudHomeHealthDeps> = {},
): Promise<CloudHomeHealth> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    if (!(await deps.configured())) {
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
    const retentionReady = retentionOn && supports;
    const override = yes(settings.managed_vm_home_allow_without_retention);
    if (!retentionOn) {
      details.push(
        "Scheduled retention (Managed VM /home: scheduled retention) is off: every snapshot is kept.",
      );
    }
    if (binary && check.ok && !supports) {
      details.push(
        "The pinned sb-cloud has no forget/prune (sagebrush-agent #1131).",
      );
    }
    // (the retention sentence only when the hub can run its pinned sb-cloud:
    //  otherwise new VMs are refused for that reason, override or not)
    if (!retentionReady && binary && check.ok) {
      if (level === "healthy") level = "warning";
      details.push(
        override
          ? "New cloud /home VMs are allowed anyway (Managed VM /home: allow without retention)."
          : "New cloud /home VMs are refused until retention is ready, or an admin sets Managed VM /home: allow without retention.",
      );
    }
    if (!(await deps.secretsOnTmpfs())) {
      if (level === "healthy") level = "warning";
      details.push(
        "No private tmpfs for the hub's sb-cloud secrets (XDG_RUNTIME_DIR or /dev/shm): they are written to the temporary directory on disk.",
      );
    }
    const summary =
      level === "critical"
        ? "Cloud /home saves and restores will fail: the hub can't run its sb-cloud."
        : level === "warning"
          ? "Cloud /home works, but is not ready for real users."
          : "Cloud /home: the hub runs its sb-cloud and retention is on.";
    return {
      level,
      summary,
      details,
      configured: true,
      // (a new cloud /home VM needs the pinned build installed and running
      //  on the hub, sandboxed or under the development override, whatever
      //  the retention override says: every save and restore needs it.
      //  check.ok implies the pin was verified: the probe runs only then)
      newVmsAllowed: !!binary && check.ok && (retentionReady || override),
      refusal:
        !binary || !check.ok
          ? `New cloud /home VMs are disabled on this site: ${check.error ?? "the hub can't run its sb-cloud"}`
          : retentionReady || override
            ? undefined
            : RETENTION_GATE_MESSAGE,
    };
  } catch (err) {
    return {
      level: "critical",
      summary: "Unable to check cloud /home on this hub.",
      details: [`${(err as Error)?.message ?? err}`],
      configured: true,
      newVmsAllowed: false,
      refusal: "Cloud /home can't be checked on this site right now.",
    };
  }
}

/** Throws (a message for the owner) when new cloud /home VMs are refused. */
export async function assertNewCloudHomeVmAllowed(
  overrides: Partial<CloudHomeHealthDeps> = {},
): Promise<void> {
  const health = await cloudHomeHealth(overrides);
  if (!health.newVmsAllowed) {
    throw new Error(health.refusal ?? RETENTION_GATE_MESSAGE);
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

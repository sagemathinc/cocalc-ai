/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's own reading of a cloud /home volume's HEAD in R2, independent
// of what a VM reports: `sb-cloud status --json` run ON THE HUB with the
// hub's pinned sb-cloud, a read-only credential the hub mints for exactly
// the volume's two prefixes (reason "verify"), and the volume password.
// Used for the restore decision (is there a save to pull?) and to confirm
// every push: a VM's report of the HEAD it committed is accepted only if R2
// says the same.
//
// Like the retention run (retention.ts): secrets only in files (0600) in a
// private temporary directory (0700), removed after the run; never on the
// command line; the process gets only the environment it needs; stderr is
// dropped and stdout is read for the HEAD only, never stored or logged.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type MintedCloudHomeCredentials,
} from "./credentials";
import {
  sbCloudRetentionEnv,
  spawnRetentionRunner,
  type RetentionRunner,
} from "./retention";
import {
  parseSbCloudHead,
  sanitizeSbCloudText,
  type CloudVolumeRole,
} from "./sb-cloud";
import { sbCloudCredsFile } from "./vm-secrets";
import { getCloudVolumePassword } from "./volumes";

const logger = getLogger("server:compute:cloud-home:hub-head");

/** A verify credential is needed for one `status` run. */
const VERIFY_CREDENTIAL_TTL_SECONDS = 15 * 60;
const STATUS_TIMEOUT_MS = 2 * 60_000;

export type HubHead =
  | { kind: "head"; generation: number; snapshot: string }
  /** R2 says explicitly: no HEAD */
  | { kind: "none" }
  /** couldn't tell (the run failed, or its answer wasn't well-formed) */
  | { kind: "unknown" };

export interface HubHeadVolume {
  id: string;
  role: CloudVolumeRole;
  bucket: string;
  owning_bay_id: string;
}

export interface HubHeadDeps {
  config: () => Promise<CloudHomeConfig | undefined>;
  /** the hub's sb-cloud, only if it is the pinned one */
  binary: () => Promise<{ path: string }>;
  runner: RetentionRunner;
  mint: typeof mintCloudVolumeCredentials;
  retire: typeof retireCloudVolumeCredentials;
  password: typeof getCloudVolumePassword;
}

const defaultDeps: HubHeadDeps = {
  config: getCloudHomeConfig,
  binary: async () => {
    // (lazily: lifecycle imports this module's callers)
    const { pinnedSbCloudBinary, sbCloudBinaryPath } =
      await import("./lifecycle");
    await pinnedSbCloudBinary();
    return { path: sbCloudBinaryPath() };
  },
  runner: spawnRetentionRunner,
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
  password: getCloudVolumePassword,
};

/** The volume's HEAD in R2, as the hub reads it. Never throws: anything
 * that fails is "unknown" (the caller then doesn't confirm a save, and
 * doesn't start with an empty /home). */
export async function readCloudVolumeHeadOnHub(
  volume: HubHeadVolume,
  vm_id: string,
  overrides: Partial<HubHeadDeps> = {},
): Promise<HubHead> {
  const deps = { ...defaultDeps, ...overrides };
  let dir: string | undefined;
  let creds: MintedCloudHomeCredentials | undefined;
  let config: CloudHomeConfig | undefined;
  try {
    config = await deps.config();
    if (!config) return { kind: "unknown" };
    const binary = await deps.binary();
    dir = await mkdtemp(join(tmpdir(), "cocalc-sb-cloud-head-"));
    const { SBCLOUD_HUB_KEY_FILE: _none, ...env } = sbCloudRetentionEnv({
      dir,
      bucket: volume.bucket,
      volume_id: volume.id,
    });
    await mkdir(env.HOME, { mode: 0o700 });
    creds = await deps.mint({
      r2: config.r2,
      bucket: volume.bucket,
      volume_id: volume.id,
      role: volume.role,
      vm_id,
      reason: "verify",
      permission: "object-read-only",
      ttl_seconds: VERIFY_CREDENTIAL_TTL_SECONDS,
    });
    await writeFile(
      env.SBCLOUD_CREDS,
      sbCloudCredsFile({
        account_id: config.r2.account_id,
        credentials: creds,
      }),
      { mode: 0o600, flag: "wx" },
    );
    await writeFile(env.SBCLOUD_PASSWORD_FILE, await deps.password(volume), {
      mode: 0o600,
      flag: "wx",
    });
    const result = await deps.runner({
      binary: binary.path,
      args: ["status", "--json"],
      env,
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    return parseSbCloudHead(result);
  } catch (err) {
    logger.warn("cloud /home: the hub could not read a volume's HEAD", {
      volume_id: volume.id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        300,
      ),
    });
    return { kind: "unknown" };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (creds && config) {
      try {
        await deps.retire({
          credentials: creds,
          parent_access_key_id: config.r2.parent_access_key_id,
          bucket: volume.bucket,
          volume_id: volume.id,
          role: volume.role,
          vm_id,
          reason: "verify",
          permission: "object-read-only",
        });
      } catch {
        // (logged by the retirement itself)
      }
    }
  }
}

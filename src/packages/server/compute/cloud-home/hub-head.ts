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
// private directory (0700) on tmpfs (hub-run.ts), removed after the run;
// never on the command line; the process gets only the environment it
// needs; stderr is dropped and stdout is read for the HEAD only, never
// stored or logged.
//
// The read-only verify credential is minted once per volume and reused
// (in memory) while it has more than a run's time left, instead of one per
// save; it is retired (logged) when replaced.

import { mkdir, rm, writeFile } from "node:fs/promises";
import getLogger from "@cocalc/backend/logger";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  credentialIssuer,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type MintedCloudHomeCredentials,
} from "./credentials";
import { makeHubRunDir } from "./hub-run";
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

/** A verify credential: reused for the volume's `status` runs while it has
 * more than STATUS_TIMEOUT_MS + a margin left. */
const VERIFY_CREDENTIAL_TTL_SECONDS = 15 * 60;
const STATUS_TIMEOUT_MS = 2 * 60_000;
const VERIFY_REUSE_MARGIN_MS = STATUS_TIMEOUT_MS + 60_000;

// volume id -> its current verify credential (and what to log at retiring)
const verifyCredentials = new Map<
  string,
  {
    creds: MintedCloudHomeCredentials;
    vm_id: string;
    parent: string;
    /** who minted it, and for which bucket (see credentialIssuer) */
    issuer: string;
    bucket: string;
  }
>();

/** Tests only. */
export function resetHubHeadCredentialCache(): void {
  verifyCredentials.clear();
}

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
  try {
    const config = await deps.config();
    if (!config) return { kind: "unknown" };
    const binary = await deps.binary();
    dir = await makeHubRunDir("head");
    const { SBCLOUD_HUB_KEY_FILE: _none, ...env } = sbCloudRetentionEnv({
      dir,
      bucket: volume.bucket,
      volume_id: volume.id,
    });
    await mkdir(env.HOME, { mode: 0o700 });
    const creds = await verifyCredential(volume, vm_id, config, deps);
    await writeFile(
      env.SBCLOUD_CREDS,
      sbCloudCredsFile({ credentials: creds }),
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
    if (result.exit_code !== 0) {
      // it may be the credential's fault: the next read mints a new one
      await retireVerifyCredential(volume, deps);
    }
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
  }
}

/** The volume's verify credential: the cached one while it has time left,
 * else a new one (the old one retired). */
async function verifyCredential(
  volume: HubHeadVolume,
  vm_id: string,
  config: CloudHomeConfig,
  deps: HubHeadDeps,
): Promise<MintedCloudHomeCredentials> {
  for (const [id, c] of verifyCredentials) {
    if (new Date(c.creds.expires_at).valueOf() <= Date.now()) {
      verifyCredentials.delete(id); // expired: nothing to retire
    }
  }
  const cached = verifyCredentials.get(volume.id);
  if (
    cached &&
    // (minted by the issuer the site uses now, for this bucket: otherwise it is
    //  retired below and a new one minted, whose failure is the read's)
    cached.issuer === credentialIssuer(config.r2) &&
    cached.bucket === volume.bucket &&
    new Date(cached.creds.expires_at).valueOf() - Date.now() >
      VERIFY_REUSE_MARGIN_MS
  ) {
    return cached.creds;
  }
  await retireVerifyCredential(volume, deps);
  const creds = await deps.mint({
    r2: config.r2,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id,
    reason: "verify",
    permission: "object-read-only",
    ttl_seconds: VERIFY_CREDENTIAL_TTL_SECONDS,
  });
  verifyCredentials.set(volume.id, {
    creds,
    vm_id,
    parent: config.r2.parent_access_key_id,
    issuer: credentialIssuer(config.r2),
    bucket: volume.bucket,
  });
  return creds;
}

async function retireVerifyCredential(
  volume: HubHeadVolume,
  deps: HubHeadDeps,
): Promise<void> {
  const cached = verifyCredentials.get(volume.id);
  if (!cached) return;
  verifyCredentials.delete(volume.id);
  try {
    await deps.retire({
      credentials: cached.creds,
      parent_access_key_id: cached.parent,
      // (the bucket it was minted for, which may not be the volume's now)
      bucket: cached.bucket,
      volume_id: volume.id,
      role: volume.role,
      vm_id: cached.vm_id,
      reason: "verify",
      permission: "object-read-only",
    });
  } catch {
    // (logged by the retirement itself)
  }
}

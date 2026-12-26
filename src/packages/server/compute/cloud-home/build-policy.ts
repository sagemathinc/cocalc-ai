/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which saves a build of sb-cloud keeps when it cleans up a volume (retention.ts), and
// which build a server has. Only a build that says itself that it keeps the last 3 saves,
// and nothing older, is used for that. A server's saves can go on during a clean-up only if
// it has such a build too, so the build is recorded when it is installed.

import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  cloudHomeCleanup,
  type CloudHomeCleanup,
} from "@cocalc/util/consts/cloud-home-cleanup";
import { hubSbCloudSandbox, spawnHubSbCloud } from "./hub-run";
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./sb-cloud-binary";
import { updateCloudVolumeIf, type ServerBuild } from "./volumes";

const logger = getLogger("server:compute:cloud-home:build-policy");

/** What `sb-cloud forget --show-policy home --json` has to say: exactly these, and a
 * grace of at least MIN_GRACE_HOURS. */
const POLICY = {
  v: 2,
  policy: "home",
  last: 3,
  hourly: 0,
  daily: 0,
  weekly: 0,
  monthly: 0,
} as const;
/** Data that no version needs stays for so long: a save that goes on may use it. */
const MIN_GRACE_HOURS = 48;
const FLAG = "--no-lock-age";
/** A "no" may be a run that failed: it is asked again after this. */
const ASK_AGAIN_MS = 10 * 60_000;

/** A key that isn't known here may be one more rule, so it isn't accepted. */
export function keepsLastSaves(stdout: string): boolean {
  let said: Record<string, unknown>;
  try {
    said = JSON.parse(stdout.trim());
  } catch {
    return false;
  }
  if (said == null || typeof said !== "object") return false;
  const { grace_hours, cli_flags, ...rules } = said;
  return (
    Object.keys(rules).length === Object.keys(POLICY).length &&
    Object.entries(POLICY).every(([key, value]) => rules[key] === value) &&
    typeof grace_hours === "number" &&
    grace_hours >= MIN_GRACE_HOURS &&
    Array.isArray(cli_flags) &&
    cli_flags.includes(FLAG)
  );
}

/** The site setting managed_vm_home_cleanup. */
export async function cleanupSetting(): Promise<CloudHomeCleanup> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  return cloudHomeCleanup(settings.managed_vm_home_cleanup);
}

// by sha256
const answers = new Map<string, true | number>();

/** Tests only. */
export const forgetBuildAnswers = () => answers.clear();

/** Whether the build with this sha256, which is the hub's own, may clean up. Never throws. */
export async function buildCanCleanUp(
  sha256: string,
  spawnRun = spawnHubSbCloud,
): Promise<boolean> {
  const known = answers.get(sha256);
  if (known === true) return true;
  if (known != null && Date.now() - known < ASK_AGAIN_MS) return false;
  let can = false;
  try {
    hubSbCloudSandbox();
    if ((await pinnedSbCloudBinary()).sha256 !== sha256) return false;
    // (it opens no volume)
    const result = await spawnRun({
      kind: "policy",
      owner: "",
      command: [
        sbCloudBinaryPath(),
        "forget",
        "--show-policy",
        "home",
        "--json",
      ],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      timeoutMs: 20_000,
    });
    can =
      result.kind === "exited" &&
      result.exit_code === 0 &&
      !result.stdout_cut &&
      keepsLastSaves(result.stdout);
  } catch (err) {
    logger.warn("cloud /home: can't ask sb-cloud what it keeps", {
      err: `${err}`.slice(0, 300),
    });
  }
  answers.set(sha256, can || Date.now());
  return can;
}

/** After this build was installed on the server. A failure isn't one of the start: without
 * the record nothing is cleaned up while this server runs. */
export async function recordServerBuild(
  id: string,
  instance: string,
  sha256: string,
): Promise<void> {
  try {
    const build: ServerBuild = {
      instance,
      sha256,
      // (Not asked for while nothing is cleaned up: a start would have to wait for it.
      //  Once that is turned on, this server is left alone if the hub has another build.)
      cleans_up:
        (await cleanupSetting()) !== "no" && (await buildCanCleanUp(sha256)),
    };
    await updateCloudVolumeIf(
      { id, instance },
      (_, vm) => vm.current,
      () => ({ sb_cloud_build: build }),
    );
  } catch (err) {
    logger.warn("cloud /home: could not record a server's sb-cloud", {
      volume_id: id,
      instance,
      err: `${err}`.slice(0, 300),
    });
  }
}

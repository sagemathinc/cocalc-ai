/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Installing sb-cloud on a managed VM. It is a self-contained binary the hub
// has on disk (COCALC_SB_CLOUD_BINARY, or <data>/sb-cloud/sb-cloud), sent to
// the VM over the pinned SSH connection: no download from the VM, no release
// coupling. The hub sends it only if its sha256 is the pinned one
// (SB_CLOUD_SHA256, or the site setting managed_vm_home_sb_cloud_sha256): a
// binary replaced on the hub's disk is never sent to VMs, which hold R2
// credentials and volume passwords, without an admin's explicit pin.

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { data } from "@cocalc/backend/data";
import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { SB_CLOUD_BIN, SB_CLOUD_STATE_HOME } from "./sb-cloud";
import type { VmShell } from "./vm-ssh";

const logger = getLogger("server:compute:cloud-home:sb-cloud-binary");

export function sbCloudBinaryPath(): string {
  return (
    `${process.env.COCALC_SB_CLOUD_BINARY ?? ""}`.trim() ||
    join(data, "sb-cloud", "sb-cloud")
  );
}

/** The sha256 of the sb-cloud binary the hub may install on VMs (the static
 * build of 2026-12-16). The site setting managed_vm_home_sb_cloud_sha256
 * overrides it. */
export const SB_CLOUD_SHA256 =
  "5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c";

/** The one build that may be pinned though it doesn't know the option
 * `push --fail-on-empty` (it refuses to run with it). */
const WITHOUT_FAIL_ON_EMPTY =
  "5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c";

/** Whether pushes with this binary pass --fail-on-empty. True for every other
 * build, so a newly pinned one must know the option: with one that doesn't,
 * pushes fail instead of running without this protection. */
export function sbCloudFailsOnEmpty(sha256: string): boolean {
  return sha256 !== WITHOUT_FAIL_ON_EMPTY;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** The pinned sha256: the site setting if set, else SB_CLOUD_SHA256. A
 * setting that isn't a sha256 is an error, never ignored. */
export async function expectedSbCloudSha256(): Promise<string> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const value = `${settings.managed_vm_home_sb_cloud_sha256 ?? ""}`
    .trim()
    .toLowerCase();
  if (!value) return SB_CLOUD_SHA256;
  if (!SHA256_RE.test(value)) {
    throw new SbCloudBinaryPinError(
      "the site setting managed_vm_home_sb_cloud_sha256 is not a sha256 (64 hex digits); an admin must fix it",
    );
  }
  return value;
}

/** The hub's sb-cloud binary isn't the pinned one: nothing is installed. */
export class SbCloudBinaryPinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SbCloudBinaryPinError";
  }
}

// keyed by path, size and mtime: a binary replaced on disk is picked up
// without restarting the hub
let binaryCache: { key: string; bytes: Buffer; sha256: string } | undefined;

async function sbCloudBinary() {
  const path = sbCloudBinaryPath();
  let info: { size: number; mtimeMs: number };
  try {
    info = await stat(path);
  } catch {
    throw new Error(`the sb-cloud binary is missing on the hub (${path})`);
  }
  const key = `${path}:${info.size}:${info.mtimeMs}`;
  if (binaryCache?.key === key) return binaryCache;
  const bytes = await readFile(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  binaryCache = { key, bytes, sha256 };
  return binaryCache;
}

/** The hub's sb-cloud binary, only if its sha256 is the pinned one. */
export async function pinnedSbCloudBinary(): Promise<{
  bytes: Buffer;
  sha256: string;
}> {
  const expected = await expectedSbCloudSha256();
  const binary = await sbCloudBinary();
  if (binary.sha256 !== expected) {
    logger.error(
      "cloud /home: the hub's sb-cloud binary is not the pinned one",
      {
        path: sbCloudBinaryPath(),
        sha256: binary.sha256,
        expected,
      },
    );
    throw new SbCloudBinaryPinError(
      `the sb-cloud binary on the hub (${sbCloudBinaryPath()}, sha256 ${binary.sha256.slice(0, 12)}…) is not the pinned one (${expected.slice(0, 12)}…), so it was not installed. An admin must install the pinned binary, or pin this one in the site setting managed_vm_home_sb_cloud_sha256.`,
    );
  }
  return binary;
}

/** Commands (as the VM user, with passwordless sudo) to install sb-cloud
 * from stdin, accepted only if its sha256 matches. */
export function installSbCloudCommands(sha256: string): {
  check: string;
  install: string;
  stateDirs: string;
} {
  if (!SHA256_RE.test(sha256)) throw new Error("invalid sha256");
  return {
    check: `test "$(sha256sum ${SB_CLOUD_BIN} 2>/dev/null | cut -d' ' -f1)" = ${sha256}`,
    install: `sudo -n sh -c 'set -e; t=$(mktemp /usr/local/bin/.sb-cloud.XXXXXX); cat > "$t"; echo "${sha256}  $t" | sha256sum -c --quiet - || { rm -f "$t"; exit 1; }; chmod 0755 "$t"; mv -f "$t" ${SB_CLOUD_BIN}'`,
    stateDirs: `sudo -n install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" ${SB_CLOUD_STATE_HOME} ${SB_CLOUD_STATE_HOME}/home ${SB_CLOUD_STATE_HOME}/ckpt ${SB_CLOUD_STATE_HOME}/base`,
  };
}

/** Install the pinned sb-cloud on the VM (if it isn't there already).
 * Refuses, before touching the VM, when the hub's binary isn't pinned. Run
 * before every push too: the pin may have changed since the last one, and
 * what this returns is true only of the binary it left on the VM. */
export async function ensureSbCloudInstalled(
  shell: VmShell,
): Promise<{ failOnEmpty: boolean }> {
  const binary = await pinnedSbCloudBinary();
  const cmds = installSbCloudCommands(binary.sha256);
  if ((await shell.run(cmds.check, { timeoutMs: 30_000 })).exit_code !== 0) {
    const r = await shell.run(cmds.install, {
      stdin: binary.bytes,
      timeoutMs: 5 * 60_000,
    });
    if (r.exit_code !== 0) {
      throw new Error(
        `could not install sb-cloud on the VM: ${r.stderr.trim().slice(-300)}`,
      );
    }
  }
  const dirs = await shell.run(cmds.stateDirs, { timeoutMs: 30_000 });
  if (dirs.exit_code !== 0) {
    throw new Error(
      `could not prepare sb-cloud's state on the VM: ${dirs.stderr.trim().slice(-300)}`,
    );
  }
  return { failOnEmpty: sbCloudFailsOnEmpty(binary.sha256) };
}

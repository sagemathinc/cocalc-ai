/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The pinned crun: one file (container-runtime-pins.json) is the authority
// for its version and per-arch digest. The runtime bundle's build script,
// bootstrap's root-owned copy and the project-host's runtime check all read
// it; a test checks they agree.

import pins from "./container-runtime-pins.json";

export type RuntimeArch = "amd64" | "arm64";

export const CRUN_PIN: {
  version: string;
  sha256: Record<RuntimeArch, string>;
} = pins.crun;

/** The node arch as the bundle names it, if it is one we pin. */
export function runtimeArch(
  arch: string = process.arch,
): RuntimeArch | undefined {
  if (arch === "x64" || arch === "amd64") return "amd64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return undefined;
}

/** crun's pinned digest for this arch, if pinned. */
export function pinnedCrunSha256(
  arch: string = process.arch,
): string | undefined {
  const a = runtimeArch(arch);
  return a ? CRUN_PIN.sha256[a] : undefined;
}

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a person choosing a GPU VM cares about that the provider catalogs
// don't say directly: the memory of each GPU (most catalogs name only the
// model). Where a region is: mapCloudRegionToR2Region in @cocalc/util/consts.

// Memory per GPU in GB, by model. Checked in order: a more specific name
// (e.g. "L40S", "A100 40") comes before one it contains ("L40", "A100").
const GPU_MEMORY_GB: readonly [RegExp, number][] = [
  [/\bGB300\b/, 288],
  [/\bB300\b/, 288],
  [/\bB200\b/, 180],
  [/\bH200\b/, 141],
  [/\bH100\b/, 80],
  [/\bA100\b.*\b40\s*G/, 40],
  [/\bA100\b/, 80],
  [/\bRTX[\s-]*PRO[\s-]*6000\b/, 96],
  [/\bRTX[\s-]*6000[\s-]*ADA\b/, 48],
  [/\bRTX[\s-]*5000[\s-]*ADA\b/, 32],
  [/\bRTX[\s-]*4000[\s-]*ADA\b/, 20],
  [/\bRTX[\s-]*2000[\s-]*ADA\b/, 16],
  [/\bA6000\b/, 48],
  [/\bA5000\b/, 24],
  [/\bA4500\b/, 20],
  [/\bA4000\b/, 16],
  [/\bL40S\b/, 48],
  [/\bL40\b/, 48],
  [/\bA40\b/, 48],
  [/\bL4\b/, 24],
  [/\bA10G?\b/, 24],
  [/\bRTX[\s-]*5090\b/, 32],
  [/\bRTX[\s-]*4090\b/, 24],
  [/\bRTX[\s-]*3090\b/, 24],
  [/\bT4\b/, 16],
  [/\bV100\b/, 16],
];

/** Memory of one GPU of this model in GB, when the model is known; a memory
 * size in the name itself ("H100-80G", "A100 40GB") wins. */
export function gpuMemoryGb(
  gpu: string | null | undefined,
): number | undefined {
  const name = `${gpu ?? ""}`.toUpperCase().replace(/[®™]/g, "");
  if (!name.trim()) return undefined;
  const explicit = /\b(\d{2,3})\s*G(?:B)?\b/.exec(name);
  if (explicit) {
    const gb = Number(explicit[1]);
    if (gb >= 8 && gb <= 400) return gb;
  }
  for (const [pattern, gb] of GPU_MEMORY_GB) {
    if (pattern.test(name)) return gb;
  }
  return undefined;
}

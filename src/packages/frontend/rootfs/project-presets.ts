/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { ROOTFS_STANDARD_PROJECT_TAGS } from "@cocalc/util/rootfs-project-default";

export type RootfsProjectPreset = "standard" | "gpu" | "teaching";

export const ROOTFS_PROJECT_PRESET_LABELS: Record<RootfsProjectPreset, string> =
  {
    standard: "Standard",
    gpu: "GPU",
    teaching: "Teaching",
  };

export const ROOTFS_PROJECT_PRESET_TAGS: Record<RootfsProjectPreset, string[]> =
  {
    standard: ROOTFS_STANDARD_PROJECT_TAGS,
    gpu: ["preset:gpu", "gpu", "cuda", "pytorch", "tensorflow"],
    teaching: [
      "preset:teaching",
      "teaching",
      "education",
      "class",
      "course",
      "workshop",
    ],
  };

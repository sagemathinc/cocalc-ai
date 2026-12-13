/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack helpers for managed compute VMs (./managed-vm.ts), kept apart
// from the VM lifecycle so they can be tested and reused on their own.

import getLogger from "@cocalc/backend/logger";
import { delay } from "awaiting";
import type {
  Image,
  Region,
} from "@cocalc/util/compute/cloud/hyperstack/api-types";
import { createEnvironment, getEnvironments } from "./client";

const logger = getLogger("cloud:hyperstack:shared");

export const MIN_UBUNTU_VERSION = 2404;
type HyperstackImageEntry = Image["images"][number];

export function isAlreadyExists(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err);
  return (
    msg.toLowerCase().includes("already exists") ||
    (err as any)?.error_reason === "already_exist"
  );
}

export function isHyperstackNotFound(err: unknown): boolean {
  const message = String((err as any)?.message ?? err).toLowerCase();
  return (
    message.includes("not found") ||
    message.includes("does not exist") ||
    message.includes("no such") ||
    message.includes("not_found") ||
    message.includes("status code 404")
  );
}

/** A Hyperstack resource name: lowercase letters, digits and dashes. */
export function hyperstackSafeName(...parts: string[]): string {
  return parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Ensure an environment with this name exists in the region; returns once
 * the API lists it (at most two minutes, only on first use). */
export async function ensureEnvironmentNamed(
  name: string,
  region: string,
): Promise<string> {
  logger.debug("ensureEnvironment", { region, name });
  const listed = (envs: { name?: string }[]) =>
    envs.some((e) => (e.name ?? "").toLowerCase() === name.toLowerCase());
  if (listed(await getEnvironments())) return name;
  try {
    logger.info("ensureEnvironment: creating", { name, region });
    await createEnvironment({ name, region: region as Region });
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
    logger.info("ensureEnvironment: already exists", { name });
  }
  const deadline = Date.now() + 2 * 60 * 1000;
  let wait = 500;
  while (Date.now() < deadline) {
    if (listed(await getEnvironments(false))) return name;
    await delay(wait);
    wait = Math.min(wait * 1.5, 5000);
  }
  throw new Error(`Hyperstack environment "${name}" not ready in time`);
}

function parseUbuntuVersion(value?: string | null): number | undefined {
  if (!value) return undefined;
  const match = value.match(/([0-9]{2})[._-]?([0-9]{2})/);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return undefined;
  return major * 100 + minor;
}

function imageUbuntuVersion(img: HyperstackImageEntry): number {
  return parseUbuntuVersion(img.version) ?? 0;
}

/** An image some flavors are hard-restricted to (e.g. one that runs only on
 * B300 machines) is usable only with one of those flavors. */
export function imageAllowsFlavor(
  img: HyperstackImageEntry,
  flavorName?: string,
): boolean {
  const restrictions = (img as any).flavor_restrictions;
  if (!restrictions?.has_flavor_restrictions) return true;
  const allowed: { flavor_name?: string }[] =
    restrictions.compatible_flavors ?? [];
  return (
    flavorName != null && allowed.some((f) => f.flavor_name === flavorName)
  );
}

function isCudaImage(img: HyperstackImageEntry): boolean {
  return /cuda/i.test(img.version ?? "");
}

/** The newest Ubuntu image of at least MIN_UBUNTU_VERSION in the region
 * that the flavor may use, preferring a CUDA image when the machine has GPUs
 * and a plain one when it does not. */
export function selectUbuntuImage(
  images: Image[],
  region: string,
  wantsGpu: boolean,
  flavorName?: string,
): string {
  const ubuntu = images.find(
    (i) => i.type === "Ubuntu" && i.region_name === region,
  );
  const versioned = (ubuntu?.images ?? []).filter(
    (img) =>
      imageUbuntuVersion(img) >= MIN_UBUNTU_VERSION &&
      imageAllowsFlavor(img, flavorName),
  );
  if (!versioned.length) {
    throw new Error(
      `no Hyperstack Ubuntu ${MIN_UBUNTU_VERSION / 100}+ images for ${region}`,
    );
  }
  const cpuPreferred = versioned.filter((img) => !isCudaImage(img));
  const gpuPreferred = versioned.filter(isCudaImage);
  const pool = wantsGpu
    ? gpuPreferred.length
      ? gpuPreferred
      : versioned
    : cpuPreferred.length
      ? cpuPreferred
      : versioned;
  const sorted = [...pool].sort((a, b) => {
    const versionDelta = imageUbuntuVersion(b) - imageUbuntuVersion(a);
    if (versionDelta !== 0) return versionDelta;
    return (b.version ?? "").localeCompare(a.version ?? "");
  });
  return sorted[0].name;
}

export function parseInstanceId(value: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`invalid Hyperstack instance id ${value}`);
  }
  return num;
}

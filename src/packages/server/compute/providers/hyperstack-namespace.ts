/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// This site's own namespace on Hyperstack. One Hyperstack account serves
// several sites (with different API keys, which don't isolate anything), and
// every Hyperstack name (environments, VMs, volumes, key pairs) is matched by
// prefix. So each site uses its own prefix, cocalc-hs-<namespace>, from the
// site setting compute_vm_hyperstack_namespace, and guards it two ways:
// - on the hub: the first use binds (namespace, bay id, site name) in
//   server_settings; every later operation refuses if any of the three
//   differs (e.g. a staging site restored from a production database);
// - on the account: a claim, the key pair <prefix>-owner, whose public key
//   carries sha256(site name, bay id). It is written on first use (refused if
//   the account already holds anything under the prefix, or another site's
//   claim) and checked on every operation.
// There is no automatic reset: changing a used namespace means editing the
// binding by hand, which the docs forbid while the account or CoCalc still
// holds anything under the old prefix.
// GCP and Nebius names don't depend on any of this.

import { createHash } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  getEnvironments,
  getKeyPairs,
  getVirtualMachines,
  importKeyPair,
  searchVolumes,
} from "@cocalc/cloud/hyperstack/client";
import { inertSshPublicKey } from "@cocalc/cloud/hyperstack/managed-vm";
import { ensureEnvironmentNamed } from "@cocalc/cloud/hyperstack/shared";
import getLogger from "@cocalc/backend/logger";

const logger = getLogger("server:compute:providers:hyperstack-namespace");

export const HYPERSTACK_NAMESPACE_SETTING = "compute_vm_hyperstack_namespace";
export const HYPERSTACK_NAMESPACE_BINDING = "compute_vm_hyperstack_binding";
export const HYPERSTACK_NAMESPACE_PATTERN = /^[a-z0-9]{6,12}$/;
// where the claim's key pair lives (key pairs belong to an environment)
const CLAIM_REGION = "CANADA-1";

export interface HyperstackNamespace {
  namespace: string;
  /** cocalc-hs-<namespace>; names under it start with `${prefix}-` */
  prefix: string;
}

export function hyperstackPrefix(namespace: string): string {
  return `cocalc-hs-${namespace}`;
}

/** Whether a Hyperstack name is under this prefix, delimiter-exact
 * ("cocalc-hs-abcdef-..." is not under "cocalc-hs-abcdefg"). */
export function isUnderHyperstackPrefix(
  name: string | null | undefined,
  prefix: string,
): boolean {
  return `${name ?? ""}`.toLowerCase().startsWith(`${prefix}-`);
}

function claimHash(site: string, bay: string): string {
  return createHash("sha256")
    .update(JSON.stringify([site, bay]))
    .digest("hex");
}

function claimName(prefix: string): string {
  return `${prefix}-owner`;
}

function claimEnvironment(prefix: string): string {
  return `${prefix}-claim`;
}

function siteName(settings: Record<string, any>): string {
  return `${settings.dns ?? ""}`
    .trim()
    .replace(/^https?:\/\//, "")
    .toLowerCase();
}

interface Binding {
  namespace: string;
  bay_id: string;
  site: string;
}

async function readBinding(): Promise<Binding | undefined> {
  const { rows } = await getPool().query(
    "SELECT value FROM server_settings WHERE name=$1",
    [HYPERSTACK_NAMESPACE_BINDING],
  );
  if (!rows[0]?.value) return undefined;
  const parsed = JSON.parse(rows[0].value);
  if (!parsed?.namespace || !parsed?.bay_id || !parsed?.site) {
    throw new Error(
      "the recorded Hyperstack namespace binding is malformed; nothing was done",
    );
  }
  return parsed;
}

async function writeBinding(binding: Binding): Promise<boolean> {
  const { rowCount } = await getPool().query(
    "INSERT INTO server_settings (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
    [HYPERSTACK_NAMESPACE_BINDING, JSON.stringify(binding)],
  );
  return (rowCount ?? 0) > 0;
}

/** The claim key pair's hash, if the account has one for this prefix. */
async function readClaim(prefix: string): Promise<string | null | undefined> {
  const name = claimName(prefix);
  const keys = (await getKeyPairs(false)) ?? [];
  const claims = keys.filter((k) => `${k.name ?? ""}`.toLowerCase() === name);
  if (claims.length === 0) return undefined;
  if (claims.length > 1) return null; // ambiguous: never ours
  const comment = `${claims[0].public_key ?? ""}`.trim().split(/\s+/)[2] ?? "";
  const match = /^cocalc-hs-claim:([0-9a-f]{64})$/.exec(comment);
  return match ? match[1] : null;
}

/** Whether the account already holds anything under the prefix (other than
 * this site's own claim). */
async function accountHoldsPrefix(prefix: string): Promise<string[]> {
  const claimEnv = claimEnvironment(prefix);
  const [envs, vms, volumes] = await Promise.all([
    getEnvironments(false),
    getVirtualMachines(),
    searchVolumes(`${prefix}-`),
  ]);
  return [
    ...(envs ?? [])
      .map((e) => `${e.name ?? ""}`)
      .filter((n) => isUnderHyperstackPrefix(n, prefix))
      .filter((n) => n.toLowerCase() !== claimEnv),
    ...(vms ?? [])
      .filter(
        (vm) =>
          isUnderHyperstackPrefix(vm.name, prefix) ||
          isUnderHyperstackPrefix(vm.environment?.name, prefix),
      )
      .map((vm) => `${vm.name}`),
    ...(volumes ?? [])
      .filter(
        (v) =>
          isUnderHyperstackPrefix(v.name, prefix) ||
          isUnderHyperstackPrefix(v.environment?.name, prefix),
      )
      .map((v) => `${v.name}`),
  ];
}

/** This site's Hyperstack namespace, checked: the setting is valid, the hub
 * binding matches it, the bay and the site name, and the account's claim is
 * this site's. The first use writes the claim and the binding (refused if the
 * account already holds anything under the prefix, or another's claim).
 * Throws, so nothing is done on Hyperstack, otherwise. The caller has set
 * the API key. */
export async function requireHyperstackNamespace(): Promise<HyperstackNamespace> {
  const settings: Record<string, any> = await getServerSettings();
  const namespace = `${settings[HYPERSTACK_NAMESPACE_SETTING] ?? ""}`.trim();
  if (!HYPERSTACK_NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(
      "Hyperstack needs this site's own namespace: set the site setting 'Managed VMs: Hyperstack namespace' (6-12 lowercase letters or digits, unique per site); nothing was done",
    );
  }
  const site = siteName(settings);
  if (!site) {
    throw new Error(
      "Hyperstack needs the site's External Domain Name (dns) to be set; nothing was done",
    );
  }
  const bay = getConfiguredBayId();
  const prefix = hyperstackPrefix(namespace);
  const hash = claimHash(site, bay);
  const binding = await readBinding();
  if (binding) {
    if (
      binding.namespace !== namespace ||
      binding.bay_id !== bay ||
      binding.site !== site
    ) {
      throw new Error(
        `this hub's Hyperstack namespace is bound to (${binding.namespace}, ${binding.bay_id}, ${binding.site}), not (${namespace}, ${bay}, ${site}); nothing was done`,
      );
    }
    const claim = await readClaim(prefix);
    if (claim !== hash) {
      throw new Error(
        `the Hyperstack account's claim on ${prefix} is ${claim === undefined ? "missing" : "not this site's"}; nothing was done`,
      );
    }
    return { namespace, prefix };
  }
  // first use
  const claim = await readClaim(prefix);
  if (claim !== undefined && claim !== hash) {
    throw new Error(
      `the Hyperstack account already has another site's claim on ${prefix}; nothing was done`,
    );
  }
  const held = await accountHoldsPrefix(prefix);
  if (held.length) {
    throw new Error(
      `the Hyperstack account already holds ${held.length} resource(s) under ${prefix}- (e.g. ${held[0]}); this namespace can't be claimed; nothing was done`,
    );
  }
  if (claim === undefined) {
    const environment_name = claimEnvironment(prefix);
    await ensureEnvironmentNamed(environment_name, CLAIM_REGION);
    await importKeyPair({
      name: claimName(prefix),
      environment_name,
      // (the inert key's own comment replaced by the claim)
      public_key: `${inertSshPublicKey().split(" ").slice(0, 2).join(" ")} cocalc-hs-claim:${hash}`,
    });
    if ((await readClaim(prefix)) !== hash) {
      throw new Error(
        `the Hyperstack claim on ${prefix} couldn't be confirmed; nothing was done`,
      );
    }
  }
  if (!(await writeBinding({ namespace, bay_id: bay, site }))) {
    // (another hub process bound first: check against what it wrote)
    return await requireHyperstackNamespace();
  }
  logger.info("Hyperstack namespace claimed and bound", {
    namespace,
    prefix,
    bay,
    site,
  });
  return { namespace, prefix };
}

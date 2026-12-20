/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// This site's own namespace on Hyperstack. One Hyperstack account serves
// several sites (with different API keys, which don't isolate anything), and
// every Hyperstack name (environments, VMs, volumes, key pairs) is matched by
// prefix. So each site uses its own prefix, cocalc-hs-<namespace>, from the
// site setting compute_vm_hyperstack_namespace, and guards it:
// - this site's identity, COCALC_HYPERSTACK_SITE_IDENTITY, from the hub's
//   process environment (set per deployment, never in the database): a
//   staging hub restored from a production database copies every setting,
//   the binding below and the API key, but not this;
// - on the hub: the first use binds (namespace, bay id, identity) in
//   server_settings; every later operation refuses if any of the three
//   differs;
// - on the account: a claim, the key pair <prefix>-owner, whose public key
//   carries sha256(identity, bay id). It is written on first use (refused if
//   the account already holds anything under the prefix, or another site's
//   claim) and checked on every operation.
// Nothing is done on Hyperstack while the identity is unset.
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
export const HYPERSTACK_SITE_IDENTITY_ENV = "COCALC_HYPERSTACK_SITE_IDENTITY";
// e.g. "cocalc-ai-prod", "cocalc-ai-staging": lowercase, unique per site
export const HYPERSTACK_SITE_IDENTITY_PATTERN = /^[a-z0-9][a-z0-9.-]{2,62}$/;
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

function claimHash(identity: string, bay: string): string {
  return createHash("sha256")
    .update(JSON.stringify([identity, bay]))
    .digest("hex");
}

function claimName(prefix: string): string {
  return `${prefix}-owner`;
}

function claimEnvironment(prefix: string): string {
  return `${prefix}-claim`;
}

/** This site's identity from the hub's process environment (never from
 * the database); throws, so nothing is done, while unset or malformed. */
export function hyperstackSiteIdentity(): string {
  const identity = `${process.env[HYPERSTACK_SITE_IDENTITY_ENV] ?? ""}`.trim();
  if (!HYPERSTACK_SITE_IDENTITY_PATTERN.test(identity)) {
    throw new Error(
      `Hyperstack needs this site's identity in the hub's environment: set ${HYPERSTACK_SITE_IDENTITY_ENV} (3-63 lowercase letters, digits, '.' or '-', unique per site, set per deployment, never copied from another site); nothing was done`,
    );
  }
  return identity;
}

interface Binding {
  namespace: string;
  bay_id: string;
  identity: string;
}

async function readBinding(): Promise<Binding | undefined> {
  const { rows } = await getPool().query(
    "SELECT value FROM server_settings WHERE name=$1",
    [HYPERSTACK_NAMESPACE_BINDING],
  );
  if (!rows[0]?.value) return undefined;
  const parsed = JSON.parse(rows[0].value);
  if (!parsed?.namespace || !parsed?.bay_id || !parsed?.identity) {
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

function claimHashOf(key: { public_key?: string }): string | null {
  const comment = `${key.public_key ?? ""}`.trim().split(/\s+/)[2] ?? "";
  const match = /^cocalc-hs-claim:([0-9a-f]{64})$/.exec(comment);
  return match ? match[1] : null;
}

function keyEnvironmentName(key: { environment?: unknown }): string {
  const environment = key.environment as any;
  return `${
    typeof environment === "string" ? environment : (environment?.name ?? "")
  }`.toLowerCase();
}

/** The claim key pair's hash, if the account has one for this prefix. Only
 * the key in the claim's own environment, <prefix>-claim, counts: Hyperstack
 * refuses a second key pair of the same name in one environment (HTTP 409,
 * case-insensitive; verified on the API, Dec 2026), which makes that claim
 * exclusive. A key of the same name in any other environment is accepted by
 * Hyperstack but is not a claim: it is ignored, and logged loudly with its
 * environment so an operator can remove it. Null if the claim is
 * unreadable, or (should Hyperstack ever accept duplicates there) there are
 * several that don't all carry the same hash. Several with one hash are one
 * site's. */
async function readClaim(prefix: string): Promise<string | null | undefined> {
  const name = claimName(prefix);
  const environment = claimEnvironment(prefix);
  // (complete: every page, or it throws; see listAllPages)
  const named = (await getKeyPairs(false)).filter(
    (k) => `${k.name ?? ""}`.toLowerCase() === name,
  );
  const claims = named.filter((k) => keyEnvironmentName(k) === environment);
  for (const stray of named.filter((k) => !claims.includes(k))) {
    logger.error(
      "a Hyperstack key pair named like this site's claim is in another environment: it is not a claim and is ignored; remove it",
      {
        key_pair_id: stray.id,
        name: stray.name,
        environment: keyEnvironmentName(stray) || "(none)",
        claim_environment: environment,
      },
    );
  }
  if (claims.length === 0) return undefined;
  const hashes = new Set(claims.map(claimHashOf));
  if (hashes.size > 1) return null;
  return [...hashes][0];
}

/** Whether the account already holds anything under the prefix (other than
 * this site's own claim). */
async function accountHoldsPrefix(prefix: string): Promise<string[]> {
  const claimEnv = claimEnvironment(prefix);
  // (complete lists, every page, or it throws; every volume, matched by
  //  name OR environment: a volume named cocalc-vol-... in an environment
  //  under the prefix counts too)
  const [envs, vms, volumes] = await Promise.all([
    getEnvironments(false),
    getVirtualMachines(),
    searchVolumes(),
  ]);
  return [
    ...envs
      .map((e) => `${e.name ?? ""}`)
      .filter((n) => isUnderHyperstackPrefix(n, prefix))
      .filter((n) => n.toLowerCase() !== claimEnv),
    ...vms
      .filter(
        (vm) =>
          isUnderHyperstackPrefix(vm.name, prefix) ||
          isUnderHyperstackPrefix(vm.environment?.name, prefix),
      )
      .map((vm) => `${vm.name}`),
    ...volumes
      .filter(
        (v) =>
          isUnderHyperstackPrefix(v.name, prefix) ||
          isUnderHyperstackPrefix(v.environment?.name, prefix),
      )
      .map((v) => `${v.name}`),
  ];
}

/** This site's Hyperstack namespace, checked: the setting is valid, the
 * site identity is set in the environment, the hub binding matches the
 * namespace, the bay and the identity, and the account's claim is
 * this site's. The first use writes the claim and the binding (refused if the
 * account already holds anything under the prefix, or another's claim).
 * Throws, so nothing is done on Hyperstack, otherwise. The caller has set
 * the API key. */
export async function requireHyperstackNamespace(
  opts: {
    /** only an existing, verified binding and claim: refused, before any
     * change on Hyperstack or here, when this hub hasn't bound one yet (for
     * read-only checks, e.g. a settlement's strict read) */
    existingOnly?: boolean;
  } = {},
): Promise<HyperstackNamespace> {
  const settings: Record<string, any> = await getServerSettings();
  const namespace = `${settings[HYPERSTACK_NAMESPACE_SETTING] ?? ""}`.trim();
  if (!HYPERSTACK_NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(
      "Hyperstack needs this site's own namespace: set the site setting 'Managed VMs: Hyperstack namespace' (6-12 lowercase letters or digits, unique per site); nothing was done",
    );
  }
  const identity = hyperstackSiteIdentity();
  const bay = getConfiguredBayId();
  const prefix = hyperstackPrefix(namespace);
  const hash = claimHash(identity, bay);
  const binding = await readBinding();
  if (binding) {
    if (
      binding.namespace !== namespace ||
      binding.bay_id !== bay ||
      binding.identity !== identity
    ) {
      throw new Error(
        `this hub's Hyperstack namespace is bound to (${binding.namespace}, ${binding.bay_id}, ${binding.identity}), not (${namespace}, ${bay}, ${identity}); nothing was done`,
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
  if (opts.existingOnly) {
    throw new Error(
      `this hub has no Hyperstack namespace binding yet, and this read-only check doesn't make one; nothing was done`,
    );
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
    let importError: unknown;
    try {
      await importKeyPair({
        name: claimName(prefix),
        environment_name,
        // (the inert key's own comment replaced by the claim)
        public_key: `${inertSshPublicKey().split(" ").slice(0, 2).join(" ")} cocalc-hs-claim:${hash}`,
      });
    } catch (err) {
      importError = err;
      // (a racing claim, on an account that refuses a duplicate name: fine
      //  only if it is this site's own, checked just below)
      logger.warn("Hyperstack claim import failed; re-reading the claim", {
        prefix,
        err: `${err}`,
      });
    }
    const confirmed = await readClaim(prefix);
    if (confirmed !== hash) {
      throw new Error(
        `the Hyperstack claim on ${prefix} couldn't be confirmed (${
          confirmed === undefined
            ? "none found"
            : confirmed === null
              ? "several claims, not all this site's"
              : "another site's claim"
        }${importError ? `; the claim's import failed: ${importError}` : ""}); nothing was done`,
      );
    }
  }
  if (!(await writeBinding({ namespace, bay_id: bay, identity }))) {
    // (another hub process bound first: check against what it wrote)
    return await requireHyperstackNamespace();
  }
  logger.info("Hyperstack namespace claimed and bound", {
    namespace,
    prefix,
    bay,
    identity,
  });
  return { namespace, prefix };
}

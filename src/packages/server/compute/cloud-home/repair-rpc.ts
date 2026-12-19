/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The admin RPCs of a cloud /home volume's HEAD repair (hub API
// compute.planCloudVolumeRepair, compute.getCloudVolumeRepairPlan,
// compute.applyCloudVolumeRepairPlan), addressed explicitly by
// {bay_id, volume_id} (route owner "cloud-volume"; there is no directory of
// volumes, and a volume's owning bay is stable).
//
// - Where the call arrives (assertCloudVolumeRepairBeforeRouting): a
//   well-formed address whose bay is one of this cluster's configured bays,
//   and the caller is a site admin (account-home authority); else refused
//   there, never forwarded and never run locally. Then the call runs on
//   that bay, forwarded once if it is another (edge-routing.ts); the owning
//   bay never forwards it onward.
// - On the owning bay, before any database lock: admin again (with the
//   forwarded principal), fresh auth with a second factor, and the address
//   is this bay. Then, under the volume's row lock, its owner and its VM's
//   owner must be this bay (repair-plan.ts). A volume that doesn't exist
//   and one another bay owns get the same fixed refusal.
// - Every refusal is one audit row (central_log cloud_home_repair_refused:
//   actor, requested bay and volume ids, a fixed code, the bay where the
//   call arrived; nothing else). A request is audited on the owning bay
//   (compute_resource_events), with the bay where it arrived.
// - These calls never look volumes up across bays (no owner-resource
//   routing): the address is the only way to a volume.
// - Applying a plan is refused ("apply-unavailable").

import getLogger from "@cocalc/backend/logger";
import centralLog from "@cocalc/database/postgres/central-log";
import isAdmin from "@cocalc/server/accounts/is-admin";
import {
  getConfiguredBayId,
  getConfiguredClusterBayCatalog,
} from "@cocalc/server/bay-config";
import { requireDangerousSessionAuth } from "@cocalc/server/conat/api/dangerous-session-auth";
import { currentHubCallOrigin } from "@cocalc/server/conat/api/edge-routing";
import { cloudVolumeRouteAddress } from "@cocalc/conat/hub/api/routes";
import { isValidUUID } from "@cocalc/util/misc";
import {
  APPLY_UNAVAILABLE,
  getCloudVolumeRepairPlan,
  NOT_OWNED_HERE,
  RepairRefused,
  requestCloudVolumeRepairPlan,
  type RepairRefusalCode,
} from "./repair-plan";

const logger = getLogger("server:compute:cloud-home:repair-rpc");

export const CLOUD_VOLUME_REPAIR_METHODS: ReadonlySet<string> = new Set([
  "compute.planCloudVolumeRepair",
  "compute.getCloudVolumeRepairPlan",
  "compute.applyCloudVolumeRepairPlan",
]);

export const REPAIR_ADMIN_ONLY =
  "refused: repairing a cloud volume is limited to site admins";
export const REPAIR_BAD_ADDRESS =
  "refused: a cloud volume is addressed by its owning bay (one of this cluster's bays) and its id";

type RefusalCode =
  | RepairRefusalCode
  | "bad-address"
  | "not-admin"
  | "no-fresh-auth"
  | "apply-unavailable"
  | "no-such-plan";

function refused(message: string, code: RefusalCode): Error {
  return Object.assign(new Error(message), { code: "refused", refusal: code });
}

/** One audit row per refused attempt: ids and a fixed code only. */
export async function auditRepairRefusal(opts: {
  method: string;
  account_id?: string;
  args?: any[];
  code: RefusalCode;
}): Promise<void> {
  const requested = opts.args?.[0] ?? {};
  const bay_id =
    typeof requested.bay_id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(requested.bay_id)
      ? requested.bay_id
      : "invalid";
  const volume_id =
    typeof requested.volume_id === "string" && isValidUUID(requested.volume_id)
      ? requested.volume_id
      : "invalid";
  try {
    await centralLog({
      event: "cloud_home_repair_refused",
      value: {
        method: opts.method,
        actor_account_id:
          opts.account_id && isValidUUID(opts.account_id)
            ? opts.account_id
            : null,
        requested_bay_id: bay_id,
        volume_id,
        code: opts.code,
        bay_id: getConfiguredBayId(),
        edge_bay_id:
          currentHubCallOrigin()?.edge_bay_id ?? getConfiguredBayId(),
      },
    });
  } catch (err) {
    logger.error("cloud /home repair refusal not audited", {
      code: opts.code,
      err: `${err}`.slice(0, 200),
    });
  }
}

/** Where a call arrives, before it is routed: a well-formed address of a
 * bay of this cluster, and a site admin. Refused (and audited) here
 * otherwise. */
export async function assertCloudVolumeRepairBeforeRouting({
  name,
  args,
  account_id,
}: {
  name: string;
  args?: any[];
  account_id?: string;
}): Promise<void> {
  if (!CLOUD_VOLUME_REPAIR_METHODS.has(name)) return;
  const address = cloudVolumeRouteAddress(args ?? []);
  if (
    address == null ||
    !getConfiguredClusterBayCatalog().some(
      ({ bay_id }) => bay_id === address.bay_id,
    )
  ) {
    await auditRepairRefusal({
      method: name,
      account_id,
      args,
      code: "bad-address",
    });
    throw refused(REPAIR_BAD_ADDRESS, "bad-address");
  }
  if (!account_id || !(await isAdmin(account_id))) {
    await auditRepairRefusal({
      method: name,
      account_id,
      args,
      code: "not-admin",
    });
    throw refused(REPAIR_ADMIN_ONLY, "not-admin");
  }
}

interface RepairCallOpts {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  bay_id: string;
  volume_id: string;
}

/** On the owning bay, before any database lock: an admin (asked of the
 * account's home), fresh auth with a second factor when `fresh`, and the
 * address is this bay. */
async function authorizeHere(
  method: string,
  opts: RepairCallOpts,
  { fresh }: { fresh: boolean },
): Promise<string> {
  const args = [opts];
  const account_id = opts.account_id;
  if (!account_id || !isValidUUID(account_id) || !(await isAdmin(account_id))) {
    await auditRepairRefusal({ method, account_id, args, code: "not-admin" });
    throw refused(REPAIR_ADMIN_ONLY, "not-admin");
  }
  const address = cloudVolumeRouteAddress(args);
  if (address == null) {
    await auditRepairRefusal({ method, account_id, args, code: "bad-address" });
    throw refused(REPAIR_BAD_ADDRESS, "bad-address");
  }
  if (address.bay_id !== getConfiguredBayId()) {
    // (one hop only: never forwarded onward from here)
    await auditRepairRefusal({
      method,
      account_id,
      args,
      code: "not-owned-here",
    });
    throw refused(NOT_OWNED_HERE, "not-owned-here");
  }
  if (fresh) {
    try {
      await requireDangerousSessionAuth({
        account_id,
        browser_id: opts.browser_id,
        session_hash: opts.session_hash,
        require_second_factor: true,
        allow_actor_impersonation: false,
      });
    } catch (err) {
      await auditRepairRefusal({
        method,
        account_id,
        args,
        code: "no-fresh-auth",
      });
      throw err;
    }
  }
  return account_id;
}

/** compute.planCloudVolumeRepair: queue an admin's dry run on the volume's
 * VM. Returns the plan as it stands (queued). */
export async function planCloudVolumeRepair(opts: RepairCallOpts) {
  const method = "compute.planCloudVolumeRepair";
  const account_id = await authorizeHere(method, opts, { fresh: true });
  let plan_id: string;
  try {
    plan_id = await requestCloudVolumeRepairPlan({
      actor_account_id: account_id,
      volume_id: opts.volume_id,
      edge_bay_id: currentHubCallOrigin()?.edge_bay_id,
    });
  } catch (err) {
    if (err instanceof RepairRefused) {
      await auditRepairRefusal({
        method,
        account_id,
        args: [opts],
        code: err.refusal,
      });
      throw refused(err.message, err.refusal);
    }
    throw err;
  }
  return (await getCloudVolumeRepairPlan(plan_id, {
    volume_id: opts.volume_id,
    actor_account_id: account_id,
  }))!;
}

/** compute.getCloudVolumeRepairPlan: the plan's state and result, only on
 * its bay, for its volume and the admin who asked for it. */
export async function getCloudVolumeRepairPlanRpc(
  opts: RepairCallOpts & { plan_id: string },
) {
  const method = "compute.getCloudVolumeRepairPlan";
  // (fresh auth here too: a plan names snapshots of a user's volume)
  const account_id = await authorizeHere(method, opts, { fresh: true });
  const plan =
    typeof opts.plan_id === "string"
      ? await getCloudVolumeRepairPlan(opts.plan_id, {
          volume_id: opts.volume_id,
          actor_account_id: account_id,
        })
      : undefined;
  if (!plan) {
    await auditRepairRefusal({
      method,
      account_id,
      args: [opts],
      code: "no-such-plan",
    });
    throw refused("refused: no such repair plan", "no-such-plan");
  }
  return plan;
}

/** compute.applyCloudVolumeRepairPlan: refused ("apply-unavailable"). */
export async function applyCloudVolumeRepairPlan(
  opts: RepairCallOpts & { plan_id: string },
): Promise<never> {
  const method = "compute.applyCloudVolumeRepairPlan";
  const account_id = await authorizeHere(method, opts, { fresh: true });
  await auditRepairRefusal({
    method,
    account_id,
    args: [opts],
    code: "apply-unavailable",
  });
  throw Object.assign(new Error(APPLY_UNAVAILABLE), {
    code: "apply-unavailable",
  });
}

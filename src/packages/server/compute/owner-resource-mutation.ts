/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import getPool from "@cocalc/database/pool";
import { computeCallerAccountId } from "@cocalc/util/compute-agent-auth";
import type {
  ComputeApi,
  ComputeVm,
  ComputeVolume,
} from "@cocalc/conat/hub/api/compute";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import type {
  ComputeOwnerMutationMethod,
  ComputeOwnerMutationRequest,
  ComputeOwnerMutationResult,
} from "@cocalc/conat/inter-bay/api";
import type { ComputeAgentAuth } from "@cocalc/util/compute-agent-auth";
import { fundingId } from "@cocalc/util/compute-funding";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { isMultiBayCluster } from "@cocalc/server/cluster-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { resolveFreshAuthSessionHash } from "@cocalc/server/conat/socketio/fresh-auth-session";
import { requireDangerousSessionAuth } from "@cocalc/server/conat/api/dangerous-session-auth";
import {
  routeComputeOwnerRead,
  listComputeOwnerCloudVolumesByBay,
  listComputeOwnerResources,
  selectOwnedComputeResource,
  withLocalComputeResource,
} from "./owner-resource-routing";

const kinds = {
  startVm: "vm",
  stopVm: "vm",
  saveCloudHome: "vm",
  stopVmDiscardUnsaved: "vm",
  deleteVm: "vm",
  setVmTtl: "vm",
  setVmFundingMode: "vm",
  setVmMachineType: "vm",
  setVmPricingModel: "vm",
  authorizeSshKey: "vm",
  listVmSshKeys: "vm",
  revokeSshKey: "vm",
  listVmProjectAccess: "vm",
  grantVmProjectAccess: "vm",
  revokeVmProjectAccess: "vm",
  prepareWindowsRdp: "vm",
  resizeVolume: "volume",
  setVolumeFundingMode: "volume",
  deleteVolume: "volume",
  deleteCloudVolume: "cloud_volume",
  renewCloudVolume: "cloud_volume",
} as const;
type CloudVolumeMutationMethod = "deleteCloudVolume" | "renewCloudVolume";

async function home(account_id: string): Promise<string> {
  fundingId(account_id, "Account");
  const result = await resolveAccountHomeBay({
    account_id,
    user_account_id: account_id,
  });
  if (!result.home_bay_id)
    throw Error("The compute owner's account home is unavailable.");
  return result.home_bay_id;
}
function client(bay: string) {
  return createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay: bay,
    timeout: 15_000,
  });
}

/** This validates fresh auth at its authority; it never accepts a forwarded
 * boolean assertion that a different hub authenticated the user earlier. */
export async function checkComputeOwnerFreshAuthOnHome(opts: {
  account_id: string;
  session_hash: string;
}): Promise<void> {
  if ((await home(opts.account_id)) !== getConfiguredBayId())
    throw Error("Compute account home changed; refresh and retry.");
  await requireDangerousSessionAuth({
    ...opts,
    require_second_factor: "if_enabled",
  });
}
export async function requireComputeOwnerFreshAuth(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
}): Promise<void> {
  if (!isMultiBayCluster()) {
    await requireDangerousSessionAuth({
      ...opts,
      require_second_factor: "if_enabled",
    });
    return;
  }
  const account_id = fundingId(opts.account_id, "Account");
  const bay = await home(account_id);
  if (bay === getConfiguredBayId()) {
    await requireDangerousSessionAuth({
      ...opts,
      account_id,
      require_second_factor: "if_enabled",
    });
    return;
  }
  const session_hash =
    resolveFreshAuthSessionHash({
      account_id,
      browser_id: opts.browser_id,
      session_hash: opts.session_hash,
    }) ?? "";
  await client(bay).computeOwnerCheckFreshAuth({ account_id, session_hash });
}

/** Owner commands execute through the same public implementation on the owning
 * bay. Only routing is suppressed; funding, agent and fresh-auth checks remain. */
export async function computeOwnerMutationOnBay(
  request: ComputeOwnerMutationRequest,
): Promise<ComputeOwnerMutationResult> {
  if (!Object.hasOwn(kinds, request.method))
    throw Error("Unsupported compute resource operation.");
  const account_id = fundingId(computeCallerAccountId(request.opts), "Account");
  if ((await home(account_id)) !== request.account_home_bay)
    throw Error("Compute account home changed; refresh and retry.");
  const kind = kinds[request.method];
  // cloud /home volumes: owner only, never an agent
  if (kind === "cloud_volume" && request.opts.agent_auth)
    throw Error("Compute resource not found or access denied.");
  const id = fundingId(
    kind === "cloud_volume"
      ? (request.opts as { id?: string }).id
      : (request.opts as { id_or_name?: string }).id_or_name,
    "Resource",
  );
  const table =
    kind === "vm"
      ? "compute_vms"
      : kind === "volume"
        ? "compute_volumes"
        : "compute_cloud_volumes";
  const { rows } = await getPool().query(
    `SELECT id FROM ${table} WHERE id=$1 AND owner_account_id=$2 AND owning_bay_id=$3`,
    [id, account_id, getConfiguredBayId()],
  );
  if (rows.length !== 1)
    throw Error("Compute resource not found or access denied.");
  const result = await withLocalComputeResource(async () => {
    const api = await import("@cocalc/server/conat/api/compute");
    switch (request.method) {
      case "startVm":
        return api.startVm(request.opts);
      case "stopVm":
        return api.stopVm(request.opts);
      case "saveCloudHome":
        return api.saveCloudHome(request.opts);
      case "stopVmDiscardUnsaved":
        return api.stopVmDiscardUnsaved(request.opts);
      case "deleteVm":
        return api.deleteVm(request.opts);
      case "setVmTtl":
        return api.setVmTtl(request.opts);
      case "setVmFundingMode":
        return api.setVmFundingMode(request.opts);
      case "setVmMachineType":
        return api.setVmMachineType(request.opts);
      case "setVmPricingModel":
        return api.setVmPricingModel(request.opts);
      case "authorizeSshKey":
        return api.authorizeSshKey(request.opts);
      case "listVmSshKeys":
        return api.listVmSshKeys(request.opts);
      case "revokeSshKey":
        return api.revokeSshKey(request.opts);
      case "listVmProjectAccess":
        return api.listVmProjectAccess(request.opts);
      case "grantVmProjectAccess":
        return api.grantVmProjectAccess(request.opts);
      case "revokeVmProjectAccess":
        return api.revokeVmProjectAccess(request.opts);
      case "prepareWindowsRdp":
        return api.prepareWindowsRdp(request.opts);
      case "resizeVolume":
        return api.resizeVolume(request.opts);
      case "setVolumeFundingMode":
        return api.setVolumeFundingMode(request.opts);
      case "deleteVolume":
        return api.deleteVolume(request.opts);
      case "deleteCloudVolume":
        return api.deleteCloudVolume(request.opts);
      case "renewCloudVolume":
        return api.renewCloudVolume(request.opts);
    }
  })
    .then((value) => ({ value }))
    .catch(async (err) =>
      (await import("./turn-grants")).agentComputeApprovalRequired(err),
    );
  return {
    id,
    owner_account_id: account_id,
    owning_bay_id: getConfiguredBayId(),
    ...result,
  };
}

export async function routeComputeOwnerMutation<
  M extends Exclude<ComputeOwnerMutationMethod, CloudVolumeMutationMethod>,
>(
  method: M,
  opts: Parameters<ComputeApi[M]>[0] & {
    agent_auth?: ComputeAgentAuth;
    id_or_name: string;
  },
  knownResource?: ComputeVm | ComputeVolume,
): Promise<Awaited<ReturnType<ComputeApi[M]>> | undefined> {
  if (!routeComputeOwnerRead()) return;
  const account_id = fundingId(computeCallerAccountId(opts), "Account");
  const account_home_bay = await home(account_id);
  if (account_home_bay !== getConfiguredBayId())
    throw Error("Compute account home changed; refresh and retry.");
  const resources = knownResource
    ? [knownResource]
    : kinds[method] === "vm"
      ? await listComputeOwnerResources({
          account_id,
          kind: "vm",
          include_deleted:
            method === "listVmProjectAccess" ||
            method === "revokeVmProjectAccess",
        })
      : await listComputeOwnerResources({ account_id, kind: "volume" });
  const resource = selectOwnedComputeResource<ComputeVm | ComputeVolume>(
    resources,
    opts.id_or_name,
  );
  if (resource.owner_account_id !== account_id)
    throw Error("Compute resource not found or access denied.");
  if (resource.owning_bay_id === getConfiguredBayId()) return;
  const actor = opts as { browser_id?: string; session_hash?: string };
  const request = {
    method,
    account_home_bay,
    opts: {
      ...opts,
      // an agent call carries its account in agent_auth, never also here
      ...(opts.agent_auth ? {} : { account_id }),
      id_or_name: resource.id,
      session_hash: resolveFreshAuthSessionHash({
        account_id,
        browser_id: actor.browser_id,
        session_hash: actor.session_hash,
      }),
    },
  } as ComputeOwnerMutationRequest;
  const result = await client(resource.owning_bay_id).computeOwnerMutate(
    request,
  );
  if (
    result.id !== resource.id ||
    result.owner_account_id !== account_id ||
    result.owning_bay_id !== resource.owning_bay_id
  )
    throw Error("Compute resource authority changed; refresh and retry.");
  if ("approval_required" in result)
    throw Object.assign(
      new Error(result.approval_required.message),
      result.approval_required,
    );
  return result.value as Awaited<ReturnType<ComputeApi[M]>>;
}

/** Delete or renew a cloud /home volume at the bay that owns it. Returns
 * false when this bay should run it (single bay, a call already routed
 * here, a volume this bay owns, or one not found anywhere: the local path
 * then reports it missing). Owner only: an agent is never forwarded. Fresh
 * auth is checked by the owning bay, at the account's home bay. */
export async function routeCloudVolumeMutation(
  method: CloudVolumeMutationMethod,
  opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    idempotency_key: string;
  },
): Promise<boolean> {
  if (!routeComputeOwnerRead()) return false;
  const account_id = fundingId(opts.account_id, "Account");
  const id = fundingId(opts.id, "Resource");
  const account_home_bay = await home(account_id);
  if (account_home_bay !== getConfiguredBayId())
    throw Error("Compute account home changed; refresh and retry.");
  // (a bay that can't be reached matters only if the volume isn't found;
  //  looked up by id, so a long list never hides it)
  const listed = await listComputeOwnerCloudVolumesByBay(account_id, { id });
  const volume = listed.volumes.find((v) => v.id === id);
  if (!volume && listed.unavailable.length) {
    throw Error(
      `Bay ${listed.unavailable[0].bay_id} can't be reached to find this volume; retry later.`,
    );
  }
  if (!volume || volume.owning_bay_id === getConfiguredBayId()) return false;
  const result = await client(volume.owning_bay_id).computeOwnerMutate({
    method,
    account_home_bay,
    opts: {
      account_id,
      id,
      idempotency_key: opts.idempotency_key,
      session_hash: resolveFreshAuthSessionHash({
        account_id,
        browser_id: opts.browser_id,
        session_hash: opts.session_hash,
      }),
    },
  });
  if (
    result.id !== id ||
    result.owner_account_id !== account_id ||
    result.owning_bay_id !== volume.owning_bay_id ||
    !("value" in result)
  )
    throw Error("Compute resource authority changed; refresh and retry.");
  return true;
}

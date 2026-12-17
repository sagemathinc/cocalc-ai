/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import type { ComputeVolume, ComputeVm } from "@cocalc/conat/hub/api/compute";
import type {
  ComputeOwnerCloudVolume,
  ComputeOwnerResourcesRequest,
  ComputeOwnerResourcesResult,
  ComputeProjectResourcesRequest,
} from "@cocalc/conat/inter-bay/api";
import {
  getConfiguredBayId,
  getConfiguredClusterBayCatalog,
} from "@cocalc/server/bay-config";
import { listClusterBayRegistry } from "@cocalc/server/bay-registry";
import { isMultiBayCluster } from "@cocalc/server/cluster-config";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { mapParallelLimit } from "@cocalc/util/async-utils";
import { fundingId } from "@cocalc/util/compute-funding";

// Only the private owning-bay handler can select local-only reads. A public
// caller cannot disable routing with an option in its request.
const localRead = new AsyncLocalStorage<boolean>();
export function withLocalComputeResource<T>(fn: () => Promise<T>): Promise<T> {
  return localRead.run(true, fn);
}
export function routeComputeOwnerRead(): boolean {
  return isMultiBayCluster() && localRead.getStore() !== true;
}

export async function computeOwnerResourcesOnBay(
  request: ComputeOwnerResourcesRequest,
): Promise<ComputeOwnerResourcesResult> {
  fundingId(request.account_id, "Account");
  if (request.project_id) fundingId(request.project_id, "Project");
  if (
    request.kind !== "vm" &&
    request.kind !== "volume" &&
    request.kind !== "cloud_volume"
  )
    throw Error("Unknown compute resource kind.");
  const bay = getConfiguredBayId();
  if (request.kind === "cloud_volume") {
    const account_id = request.account_id;
    return localRead.run(true, async () => {
      const api = await import("@cocalc/server/conat/api/compute");
      return {
        kind: "cloud_volume",
        resources: (await api.listCloudVolumes({ account_id }))
          .filter((v) => v.owning_bay_id === bay)
          .map((v) => ({ ...v, owner_account_id: account_id })),
      };
    });
  }
  const opts = {
    account_id: request.account_id,
    project_id: request.project_id,
    include_deleted: request.include_deleted === true,
  };
  return localRead.run(true, async () => {
    const api = await import("@cocalc/server/conat/api/compute");
    if (request.kind === "vm")
      return {
        kind: "vm",
        resources: (await api.listVms(opts)).filter(
          (v) => v.owning_bay_id === bay,
        ),
      };
    return {
      kind: "volume",
      resources: (await api.listVolumes(opts)).filter(
        (v) => v.owning_bay_id === bay,
      ),
    };
  });
}

export async function listComputeOwnerResources(
  request: ComputeOwnerResourcesRequest & { kind: "vm" },
): Promise<ComputeVm[]>;
export async function listComputeOwnerResources(
  request: ComputeOwnerResourcesRequest & { kind: "volume" },
): Promise<ComputeVolume[]>;
export async function listComputeOwnerResources(
  request: ComputeOwnerResourcesRequest,
): Promise<(ComputeVm | ComputeVolume)[]> {
  fundingId(request.account_id, "Account");
  return collectComputeResources(request);
}

/** Private delegated project read. The calling hub has checked project/host
 * identity and agent scope; this bay filters by live VM project-access grants. */
export async function computeProjectResourcesOnBay(
  request: ComputeProjectResourcesRequest,
): Promise<ComputeOwnerResourcesResult> {
  fundingId(request.project_id, "Project");
  if (request.kind !== "vm" && request.kind !== "volume")
    throw Error("Unknown compute resource kind.");
  return withLocalComputeResource(async () => {
    const api = await import("@cocalc/server/conat/api/compute");
    const opts = {
      project_id: request.project_id,
      include_deleted: request.include_deleted === true,
    };
    if (request.kind === "vm")
      return {
        kind: "vm",
        resources: (await api.listProjectVms(opts)).filter(
          (v) => v.owning_bay_id === getConfiguredBayId(),
        ),
      };
    return {
      kind: "volume",
      resources: (await api.listProjectVolumes(opts)).filter(
        (v) => v.owning_bay_id === getConfiguredBayId(),
      ),
    };
  });
}
export async function listComputeProjectResources(
  request: ComputeProjectResourcesRequest & { kind: "vm" },
): Promise<ComputeVm[]>;
export async function listComputeProjectResources(
  request: ComputeProjectResourcesRequest & { kind: "volume" },
): Promise<ComputeVolume[]>;
export async function listComputeProjectResources(
  request: ComputeProjectResourcesRequest,
): Promise<(ComputeVm | ComputeVolume)[]> {
  fundingId(request.project_id, "Project");
  return collectComputeResources(request);
}

/** Every bay that may own compute resources: this one, the configured
 * catalog and the authoritative registry (bounded). */
async function computeResourceBays(): Promise<string[]> {
  const local = getConfiguredBayId();
  const registered = isMultiBayCluster() ? await listClusterBayRegistry() : [];
  if (isMultiBayCluster() && !registered.some((b) => b.bay_id === local))
    throw Error("The authoritative compute bay registry is incomplete.");
  const bays = [
    ...new Set([
      local,
      ...getConfiguredClusterBayCatalog().map((b) => b.bay_id),
      ...registered.map((b) => b.bay_id),
    ]),
  ];
  if (bays.length > 32)
    throw Error("Compute resource discovery exceeds the bounded bay limit.");
  return bays;
}

/** The owner's cloud /home volumes without a live VM, from every bay that
 * answered: each bay reports only the volumes it owns, and is the
 * authority for them. A bay that can't be reached is listed in
 * `unavailable` (its volumes are missing from `volumes`, never taken as
 * none); a contradictory answer, or this bay's own failure, throws. */
export async function listComputeOwnerCloudVolumesByBay(
  account_id: string,
): Promise<{
  volumes: ComputeOwnerCloudVolume[];
  unavailable: { bay_id: string; error: string }[];
}> {
  fundingId(account_id, "Account");
  const local = getConfiguredBayId();
  const request = { account_id, kind: "cloud_volume" as const };
  const seen = new Set<string>();
  const unavailable: { bay_id: string; error: string }[] = [];
  const responses = await mapParallelLimit(
    await computeResourceBays(),
    async (bay) => {
      let response;
      if (bay === local) {
        response = await computeOwnerResourcesOnBay(request);
      } else {
        try {
          response = await createInterBayAccountLocalClient({
            client: getInterBayFabricClient(),
            dest_bay: bay,
            timeout: 5_000,
          }).computeOwnerResources(request);
        } catch (err) {
          unavailable.push({
            bay_id: bay,
            error: `${(err as Error)?.message ?? err}`.slice(0, 300),
          });
          return [];
        }
      }
      if (
        response.kind !== "cloud_volume" ||
        !Array.isArray(response.resources) ||
        response.resources.length > 2000
      )
        throw Error(
          "Invalid or oversized compute resource response; refresh and retry.",
        );
      for (const volume of response.resources) {
        fundingId(volume.id, "Resource");
        if (
          volume.owner_account_id !== account_id ||
          volume.owning_bay_id !== bay ||
          seen.has(volume.id)
        )
          throw Error(
            "Conflicting compute resource ownership; refresh and retry.",
          );
        seen.add(volume.id);
      }
      return response.resources;
    },
    4,
  );
  // newest first, as one bay lists them
  const time = (v: ComputeOwnerCloudVolume) => {
    const t = v.detached_at ?? v.delete_requested_at ?? v.created_at;
    return t ? new Date(t).valueOf() || 0 : 0;
  };
  return {
    volumes: responses
      .flat()
      .sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id)),
    unavailable: unavailable.sort((a, b) => a.bay_id.localeCompare(b.bay_id)),
  };
}

/** Like listComputeOwnerCloudVolumesByBay, but all or nothing: a bay that
 * can't be reached throws (never turned into an empty list). */
export async function listComputeOwnerCloudVolumes(
  account_id: string,
): Promise<ComputeOwnerCloudVolume[]> {
  const { volumes, unavailable } =
    await listComputeOwnerCloudVolumesByBay(account_id);
  if (unavailable.length) throw Error(unavailable[0].error);
  return volumes;
}

async function collectComputeResources(
  request: ComputeOwnerResourcesRequest | ComputeProjectResourcesRequest,
): Promise<(ComputeVm | ComputeVolume)[]> {
  if (request.kind === "cloud_volume")
    throw Error("Unknown compute resource kind.");
  const local = getConfiguredBayId();
  const bays = await computeResourceBays();
  const seen = new Set<string>();
  const responses = await mapParallelLimit(
    bays,
    async (bay) => {
      const response =
        bay === local
          ? await ("account_id" in request
              ? computeOwnerResourcesOnBay(request)
              : computeProjectResourcesOnBay(request))
          : await (async () => {
              const api = createInterBayAccountLocalClient({
                client: getInterBayFabricClient(),
                dest_bay: bay,
                timeout: 5_000,
              });
              return "account_id" in request
                ? api.computeOwnerResources(request)
                : api.computeProjectResources(request);
            })();
      if (
        response.kind === "cloud_volume" ||
        response.kind !== request.kind ||
        !Array.isArray(response.resources) ||
        response.resources.length > 2000
      )
        throw Error(
          "Invalid or oversized compute resource response; refresh and retry.",
        );
      for (const resource of response.resources) {
        fundingId(resource.id, "Resource");
        if (
          ("account_id" in request &&
            resource.owner_account_id !== request.account_id) ||
          resource.owning_bay_id !== bay ||
          (request.kind === "volume" &&
            request.project_id &&
            resource.project_id !== request.project_id) ||
          (!request.include_deleted && resource.deleted_at) ||
          seen.has(resource.id)
        )
          throw Error(
            "Conflicting compute resource ownership; refresh and retry.",
          );
        seen.add(resource.id);
      }
      return response.resources;
    },
    4,
  );
  return responses
    .flat()
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function selectOwnedComputeResource<
  T extends { id: string; name: string },
>(resources: T[], reference: string): T {
  const name = `${reference ?? ""}`.trim();
  const byId = resources.find((v) => v.id === name);
  if (byId) return byId;
  const matches = resources.filter((v) => v.name === name);
  if (matches.length !== 1)
    throw Error(
      matches.length
        ? "More than one compute resource has that name; use its ID."
        : "Compute resource not found or access denied.",
    );
  return matches[0];
}

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Route hub API calls to the bay that owns their data, at the edge: the hub
// that receives a routed call (see @cocalc/conat/hub/api/routes) resolves the
// owning bay and, if it is another bay, forwards the whole authenticated call
// there exactly once. The owning bay runs it through its normal hub API
// pipeline, so the method itself is single-bay code with no local/remote
// branches.

import getLogger from "@cocalc/backend/logger";
import { hubApiErrorAttrs } from "@cocalc/conat/hub/api/error-attrs";
import {
  getHubApiPrincipalPolicy,
  isHubApiPrincipalAllowed,
} from "@cocalc/conat/hub/api";
import {
  cloudVolumeRouteAddress,
  getHubApiRoute,
  hubApiRouteKey,
  splitProjectIds,
  type CollabInviteRouteKey,
  type HubApiRoute,
} from "@cocalc/conat/hub/api/routes";
import {
  createInterBayHubApiClient,
  type ForwardedHubApiCall,
} from "@cocalc/conat/inter-bay/hub-api";
import { isAccountBannedCached } from "@cocalc/server/accounts/security-state";
import {
  getConfiguredBayId,
  getConfiguredClusterBayCatalog,
} from "@cocalc/server/bay-config";
import {
  resolveHostBay,
  resolveProjectBay,
  resolveProjectBays,
} from "@cocalc/server/inter-bay/directory";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import {
  forwardedCallHash,
  OUTCOME_UNKNOWN,
  runForwardedCallOnce,
} from "@cocalc/server/inter-bay/forwarded-calls";
import { mapParallelLimit } from "@cocalc/util/async-utils";
import { isValidUUID } from "@cocalc/util/misc";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const logger = getLogger("server:conat:api:edge-routing");

export type HubApiCall = Omit<ForwardedHubApiCall, "source_bay_id" | "call_id">;

// A forwarded call gets two attempts with the same call id, so a lost reply
// is recovered without running the call twice. Their budget is the caller's
// own timeout when it asks for longer than 30 s (args[0].timeout, as hub API
// clients send it), up to 30 min: a slow host read, say. Otherwise it is
// 30 s, the forwarding window from before budgets followed the caller. That
// floor can outlast a caller with a shorter timeout (ordinary hub calls
// default to 15 s), which then times out itself while the owning bay may
// still finish the call.
const FORWARD_ATTEMPTS = 2;
const DEFAULT_FORWARD_BUDGET_MS = 30_000;
const MAX_FORWARD_BUDGET_MS = 30 * 60_000;
// Each attempt gets 40% of the budget. The owning bay lets a repeat wait up
// to 30% for the first attempt to finish: shorter than an attempt, so the
// answer arrives before the attempt times out.
const attemptTimeoutMs = (budget_ms: number) => Math.round(budget_ms * 0.4);
const repeatWaitMs = (budget_ms: number) => Math.round(budget_ms * 0.3);
const FORWARD_ATTEMPT_TIMEOUT_MS = attemptTimeoutMs(DEFAULT_FORWARD_BUDGET_MS);

function clampBudgetMs(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return DEFAULT_FORWARD_BUDGET_MS;
  }
  return Math.min(
    MAX_FORWARD_BUDGET_MS,
    Math.max(DEFAULT_FORWARD_BUDGET_MS, ms),
  );
}

/** How long a forwarded call may take in all (see above). */
export function forwardBudgetMs(args: any[]): number {
  return clampBudgetMs(args?.[0]?.timeout);
}

type Executor = (call: HubApiCall) => Promise<any>;

let executeLocal: Executor | undefined;

/** The hub API's own local executor; registered when the API starts. */
export function registerHubApiLocalExecutor(executor: Executor): void {
  executeLocal = executor;
}

function requireExecutor(): Executor {
  if (executeLocal == null) {
    throw new Error("hub API local executor is not registered");
  }
  return executeLocal;
}

/** The bay owning a routed call's data, or undefined to run it here. */
async function ownerBay(
  route: HubApiRoute,
  args: any[],
): Promise<string | undefined> {
  if (route.owner === "cloud-volume") {
    // (never run locally for lack of an address: refused)
    return cloudVolumeOwnerBay(args);
  }
  // Malformed keys run locally, where the method rejects them as usual.
  const key = hubApiRouteKey(route, args);
  if (key == null) return;
  switch (route.owner) {
    case "projects":
      // Split by bay before this (executeSplitByProject); on the owning bay
      // the method itself refuses projects it does not own.
      return;
    case "project":
      return typeof key === "string"
        ? (await resolveProjectBay(key))?.bay_id
        : undefined;
    case "host":
      return typeof key === "string"
        ? (await resolveHostBay(key))?.bay_id
        : undefined;
    case "collab-invite":
      return typeof key === "object"
        ? await collabInviteOwnerBay(key as CollabInviteRouteKey)
        : undefined;
  }
}

export const CLOUD_VOLUME_ROUTE_REFUSED =
  "refused: a cloud volume is addressed by its owning bay (one of this cluster's bays) and its id";

/** A cloud-volume call's bay: its explicit address, checked strictly (a
 * well-formed address whose bay is in this cluster's configured catalog,
 * exactly). Anything else is refused, never run here. */
function cloudVolumeOwnerBay(args: any[]): string {
  const address = cloudVolumeRouteAddress(args);
  if (
    address == null ||
    !getConfiguredClusterBayCatalog().some(
      ({ bay_id }) => bay_id === address.bay_id,
    )
  ) {
    throw Object.assign(new Error(CLOUD_VOLUME_ROUTE_REFUSED), {
      code: "refused",
    });
  }
  return address.bay_id;
}

/** Who a hub API call came from, as this bay knows it (never from the
 * call's arguments): the bay where it arrived, and the call's id. */
export interface HubCallOrigin {
  edge_bay_id: string;
  call_id: string;
}

const hubCallOrigin = new AsyncLocalStorage<HubCallOrigin>();

/** The origin of the hub API call being run, if any. */
export function currentHubCallOrigin(): HubCallOrigin | undefined {
  return hubCallOrigin.getStore();
}

async function collabInviteOwnerBay({
  invite_id,
  token,
}: {
  invite_id?: string;
  token?: string;
}): Promise<string | undefined> {
  // Loaded on use: these modules are large and import much of the server.
  const { hashProjectCollabInviteToken } =
    await import("@cocalc/server/projects/collaborators");
  const { resolveProjectCollabInviteDirectory } =
    await import("@cocalc/server/projects/collab-invite-directory");
  const token_hash = token
    ? await hashProjectCollabInviteToken(token)
    : undefined;
  const entry = await resolveProjectCollabInviteDirectory({
    ...(invite_id ? { invite_id } : {}),
    ...(token_hash ? { token_hash } : {}),
  });
  // An unknown invite runs where it was received, which reports it as missing.
  return entry?.owning_bay_id ?? undefined;
}

type ForwardedResult =
  | { ok: true; result: any }
  | { ok: false; error: string; attrs: Record<string, unknown> };

/**
 * Run a hub API call where its data lives: here, or forwarded once to the
 * owning bay. The caller has already authenticated and authorized it.
 */
export async function executeHubApiCall(call: HubApiCall): Promise<any> {
  const route = getHubApiRoute(call.name);
  if (route == null) return await requireExecutor()(call);
  if (route.owner === "projects") {
    return await executeSplitByProject(route, call);
  }
  const owner = await ownerBay(route, call.args);
  const here = getConfiguredBayId();
  if (owner == null || owner === here) {
    return await hubCallOrigin.run(
      { edge_bay_id: here, call_id: randomUUID() },
      async () => await requireExecutor()(call),
    );
  }
  return await forwardHubApiCall(owner, call, forwardBudgetMs(call.args));
}

// How many bays a call on several projects runs on at once.
const SPLIT_BAYS_AT_ONCE = 3;
// A call on several projects answers within the caller's 30 s: a bay's part
// starts only if its forwarded call can finish (or be reported as of unknown
// outcome) by then. Later parts never start, and say so.
const SPLIT_CALL_BUDGET_MS = 28_000;
const PART_WORST_CASE_MS = FORWARD_ATTEMPTS * FORWARD_ATTEMPT_TIMEOUT_MS;

/**
 * A call on several projects: run it once per owning bay with that bay's
 * projects (here, or forwarded exactly once), a few bays at a time, and
 * return exactly one result per project, in input order. A bay that fails
 * or does not answer gives each of its projects the method's error result.
 * Projects with no known bay, and malformed ids, run here, where the method
 * reports them. When every project is here the call runs as it is, and an
 * error it raises is raised as before. One budget covers the whole call:
 * owning bays are looked up within it, and a project whose bay is not found
 * in time, or whose bay's part could not finish in it, is not run; its
 * result says so.
 */
async function executeSplitByProject(
  route: Extract<HubApiRoute, { owner: "projects" }>,
  call: HubApiCall,
): Promise<any> {
  const ids = splitProjectIds(route, call.args);
  const here = getConfiguredBayId();
  if (ids == null || ids.length === 0) return await requireExecutor()(call);
  // One budget for the whole call, lookups included. Finding owning bays
  // gets only the time that leaves room for a full forwarded part after it.
  const deadline = Date.now() + SPLIT_CALL_BUDGET_MS;
  const valid = ids.filter((id) => isValidUUID(id));
  const owners = await resolveProjectBays(valid, {
    deadline: deadline - PART_WORST_CASE_MS,
  });
  const merged = new Map<string, any>();
  const byBay = new Map<string, string[]>();
  for (const id of ids) {
    if (isValidUUID(id) && !owners.has(id)) {
      // Its bay could not be found in time: it is not run anywhere.
      merged.set(
        id,
        route.errorResult(
          id,
          "not attempted: its bay could not be found in time; nothing was changed for this project, so it is safe to retry",
        ),
      );
      continue;
    }
    const bay_id = owners.get(id)?.bay_id ?? here;
    let bucket = byBay.get(bay_id);
    if (bucket == null) {
      bucket = [];
      byBay.set(bay_id, bucket);
    }
    bucket.push(id);
  }
  // All here: run the call as it is. Otherwise one part per bay.
  if (route.maxPerBay != null) {
    for (const [bay_id, project_ids] of byBay) {
      if (project_ids.length > route.maxPerBay) {
        throw Object.assign(
          new Error(
            `at most ${route.maxPerBay} project(s) on one bay may be given in one call to '${call.name}' (${bay_id} has ${project_ids.length})`,
          ),
          { code: 400 },
        );
      }
    }
  }
  const allHere = merged.size === 0 && byBay.size === 1 && byBay.has(here);
  const [opts, ...rest] = call.args;
  const parts: [string, string[], HubApiCall][] = allHere
    ? [[here, ids, call]]
    : [...byBay]
        // This bay's own part first, so it always runs.
        .sort(([a], [b]) => Number(b === here) - Number(a === here))
        .map(([bay_id, project_ids]) => [
          bay_id,
          project_ids,
          { ...call, args: [{ ...opts, project_ids }, ...rest] },
        ]);
  await mapParallelLimit(
    parts,
    async ([bay_id, project_ids, part]) => {
      if (!allHere && Date.now() + PART_WORST_CASE_MS > deadline) {
        for (const project_id of project_ids) {
          merged.set(
            project_id,
            route.errorResult(
              project_id,
              `not attempted: no time left in this call for ${bay_id}; nothing was changed for this project, so it is safe to retry`,
            ),
          );
        }
        return;
      }
      let results: unknown;
      try {
        results =
          bay_id === here
            ? await requireExecutor()(part)
            : await forwardHubApiCall(bay_id, part);
      } catch (err) {
        if (allHere) throw err;
        const code = (err as { code?: unknown })?.code;
        for (const project_id of project_ids) {
          merged.set(
            project_id,
            route.errorResult(
              project_id,
              err instanceof Error ? err.message : `${err}`,
              typeof code === "string" || typeof code === "number"
                ? code
                : undefined,
            ),
          );
        }
        return;
      }
      // Exactly one result per project this bay was given; anything else
      // (missing, duplicate, or for another project) is not trusted.
      const asked = new Set(project_ids);
      const found = new Map<string, unknown[]>();
      for (const result of Array.isArray(results) ? results : []) {
        const id = `${(result as any)?.project_id ?? ""}`;
        if (!asked.has(id)) continue;
        const list = found.get(id);
        if (list == null) found.set(id, [result]);
        else list.push(result);
      }
      for (const project_id of project_ids) {
        const matches = found.get(project_id) ?? [];
        merged.set(
          project_id,
          matches.length === 1
            ? matches[0]
            : route.errorResult(
                project_id,
                `${bay_id} returned ${matches.length} results for this project`,
              ),
        );
      }
    },
    SPLIT_BAYS_AT_ONCE,
  );
  return ids.map((id) => merged.get(id));
}

/**
 * Forward an authenticated, authorized hub API call to the bay that owns its
 * data, which re-checks the route and runs it there exactly once. If that bay
 * does not answer, send the call again with the same call id: it returns the
 * first attempt's outcome rather than running it twice. If there is still no
 * answer, the call may or may not have run: say so (code OUTCOME_UNKNOWN)
 * rather than report a failure.
 */
export async function forwardHubApiCall(
  bay_id: string,
  call: HubApiCall,
  budget_ms: number = DEFAULT_FORWARD_BUDGET_MS,
): Promise<any> {
  budget_ms = clampBudgetMs(budget_ms);
  const forwarded: ForwardedHubApiCall = {
    ...call,
    source_bay_id: getConfiguredBayId(),
    call_id: randomUUID(),
    // Only a longer budget is sent; the owning bay assumes the default.
    ...(budget_ms > DEFAULT_FORWARD_BUDGET_MS ? { budget_ms } : {}),
  };
  let lastError: unknown;
  for (let attempt = 1; attempt <= FORWARD_ATTEMPTS; attempt++) {
    let response: ForwardedResult;
    try {
      response = await createInterBayHubApiClient({
        client: getInterBayFabricClient(),
        bay_id,
        timeout: attemptTimeoutMs(budget_ms),
      }).call(forwarded);
    } catch (err) {
      // No answer. Even "no responders" (503) does not prove the call was not
      // delivered: the transport retries an unacknowledged fast request over
      // its fallback path, which then reports 503. The call id makes the next
      // attempt safe either way.
      lastError = err;
      logger.debug("forwarded hub API call got no answer", {
        name: call.name,
        bay_id,
        attempt,
        err: `${err}`,
      });
      continue;
    }
    if (response.ok) return response.result;
    // The same error the owning bay raised, as if the call had run here.
    throw Object.assign(new Error(response.error), response.attrs);
  }
  throw Object.assign(
    new Error(
      `outcome unknown: ${bay_id} did not answer '${call.name}' (${lastError}); it may or may not have been applied`,
    ),
    { code: OUTCOME_UNKNOWN },
  );
}

/** The owning bay's side of a forwarded call. */
export async function handleForwardedHubApiCall(
  call: ForwardedHubApiCall,
): Promise<ForwardedResult> {
  const { call_id } = call;
  if (call_id == null) return await runForwardedHubApiCall(call);
  try {
    return await runForwardedCallOnce({
      call_id,
      name: call.name,
      account_id: call.account_id,
      source_bay_id: call.source_bay_id,
      call_hash: forwardedCallHash(call),
      wait_ms: repeatWaitMs(clampBudgetMs(call.budget_ms)),
      run: async () => await runForwardedHubApiCall(call),
    });
  } catch (err) {
    // The call id could not be recorded, so the call did not run.
    return {
      ok: false,
      error: err instanceof Error ? err.message : `${err}`,
      attrs: hubApiErrorAttrs(err),
    };
  }
}

async function runForwardedHubApiCall(
  call: ForwardedHubApiCall,
): Promise<ForwardedResult> {
  try {
    const {
      source_bay_id,
      call_id: _call_id,
      budget_ms: _budget_ms,
      system,
      ...rest
    } = call;
    if (system) {
      // Allow-listed internal actions only; the action checks that this bay
      // owns the host.
      const { runSystemHostActionHere } = await import("./system-host-actions");
      return {
        ok: true,
        result:
          (await runSystemHostActionHere(rest.name, rest.args?.[0] ?? {})) ??
          null,
      };
    }
    const route = getHubApiRoute(rest.name);
    // Only routed methods cross bays this way.
    if (route == null) {
      throw Object.assign(
        new Error(`hub API method '${rest.name}' is not routable`),
        { code: 403 },
      );
    }
    const policy = getHubApiPrincipalPolicy(rest.name);
    if (
      policy == null ||
      !isHubApiPrincipalAllowed({
        policy,
        account_id: rest.account_id,
        project_id: rest.project_id,
        host_id: rest.host_id,
        auth_actor: rest.auth_actor,
      })
    ) {
      throw Object.assign(
        new Error(`principal is not permitted for '${rest.name}'`),
        { code: 403 },
      );
    }
    // Agent-scoped calls carry per-method limits checked at the edge; none
    // of the routed methods accept agents, so refuse rather than re-derive.
    if (rest.auth_actor === "agent") {
      throw Object.assign(
        new Error(`agent principals are not routed for '${rest.name}'`),
        { code: 403 },
      );
    }
    if (rest.account_id && isAccountBannedCached(rest.account_id)) {
      throw Object.assign(new Error("account is banned"), { code: 403 });
    }
    // Never forward twice: if ownership moved since the edge resolved it,
    // fail and let the caller retry through a fresh route.
    const owner = await ownerBay(route, rest.args);
    if (owner != null && owner !== getConfiguredBayId()) {
      logger.debug("stale hub API route", {
        name: rest.name,
        source_bay_id,
        owner,
      });
      throw Object.assign(
        new Error(
          `stale route for '${rest.name}': owned by ${owner}, not ${getConfiguredBayId()}`,
        ),
        { code: 409 },
      );
    }
    // (the origin the methods see: this call's, from the fabric, never from
    //  its arguments)
    const result = await hubCallOrigin.run(
      { edge_bay_id: source_bay_id, call_id: call.call_id ?? randomUUID() },
      async () => await requireExecutor()(rest),
    );
    return { ok: true, result: result ?? null };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `${err}`,
      attrs: hubApiErrorAttrs(err),
    };
  }
}

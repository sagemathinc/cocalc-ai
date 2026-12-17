/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { MANAGED_COMPUTE_PROVIDER_IDS } from "@cocalc/util/compute-vm-providers";
import centralLog from "@cocalc/database/postgres/central-log";
import { COMPUTE_AGENT_GRANTS_PROJECT_DETAIL_FIELD } from "@cocalc/conat/hub/api/compute";
import { publishProjectDetailInvalidationBestEffort } from "@cocalc/server/account/project-detail-feed";
import siteUrl from "../hub/site-url";

import type {
  ComputeAgentAuth,
  ComputeAgentGrantRequest,
  ComputeAgentGrantAuthorization,
  ComputeAgentGrantCheck,
  ComputeAgentGrantCheckResult,
} from "@cocalc/util/compute-agent-auth";
export type {
  ComputeAgentAuth,
  ComputeAgentAction,
  ComputeAgentGrantRequest,
  ComputeAgentGrantAuthorization,
} from "@cocalc/util/compute-agent-auth";
import { isMultiBayCluster } from "@cocalc/server/cluster-config";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";

async function grantHome(account_id: string): Promise<string> {
  const result = await resolveAccountHomeBay({
    account_id,
    user_account_id: account_id,
  });
  if (!result.home_bay_id)
    throw Error("The compute account home is unavailable.");
  return result.home_bay_id;
}

export async function checkAgentComputeGrantOnHome(
  opts: ComputeAgentGrantCheck,
): Promise<ComputeAgentGrantCheckResult> {
  if (
    !opts.auth ||
    (await grantHome(opts.auth.account_id)) !== getConfiguredBayId()
  )
    throw Error("Compute account home changed; refresh and retry.");
  try {
    return { authorization: (await requireAgentComputeGrant(opts))! };
  } catch (err) {
    return agentComputeApprovalRequired(err);
  }
}

export function agentComputeApprovalRequired(
  err: any,
): Extract<ComputeAgentGrantCheckResult, { approval_required: unknown }> {
  if (err?.code !== "agent_grant_required") throw err;
  return {
    approval_required: {
      message: err.message,
      code: "agent_grant_required",
      grant_id: err.grant_id,
      request_id: err.request_id,
      approval_url: err.approval_url,
      expires_at: err.expires_at,
      project_id: err.project_id,
    },
  };
}

// (a pending request written before revisions existed is rewritten, so the
// owner can approve it by its revision)
function isSamePendingRequest(
  current: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): boolean {
  return Boolean(
    current &&
    typeof current.request_revision === "string" &&
    current.action === next.action &&
    current.operation === next.operation &&
    current.operation_id === next.operation_id &&
    (current.vm_id ?? null) === (next.vm_id ?? null) &&
    (current.cloud_home ?? null) === (next.cloud_home ?? null),
  );
}

function hasProjectVmAvailabilityScope(
  grant: Record<string, any> | undefined,
  request: ComputeAgentGrantRequest | undefined,
): boolean {
  const scope = grant?.metadata?.approved_scope;
  return Boolean(
    scope?.kind === "project-vm-availability" &&
    scope?.existing_resources_only === true &&
    Array.isArray(scope.operations) &&
    scope.operations.includes(request?.operation) &&
    ["start-vm", "stop-vm"].includes(`${request?.operation ?? ""}`),
  );
}

// The longest a project-host token (and so an agent credential) can live
// (conat/auth/project-host-token.ts MAX_TTL_SECONDS). A credential's refresh
// therefore never moves a turn grant's expiry more than this (plus the 60 s
// issue-time tolerance) past now; a live session keeps extending its grant
// only by presenting fresh credentials.
const MAX_AGENT_CREDENTIAL_LIFETIME_S = 30 * 60;

// Extends a turn grant to a presented credential's expiry ($2), never past
// NOW() + 31 minutes, and returns it while it is live. $1 is the credential's
// fingerprint.
export const REFRESH_TURN_GRANT_SQL = `WITH refreshed AS (
       UPDATE compute_vm_turn_grants
          SET expires_at=LEAST(
                GREATEST(expires_at, $2::timestamptz),
                NOW() + interval '31 minutes'
              )
        WHERE secret_hash=$1 AND revoked_at IS NULL
     )
     SELECT * FROM compute_vm_turn_grants
      WHERE secret_hash=$1 AND revoked_at IS NULL AND expires_at > NOW()
      LIMIT 1`;

function validateAgentAuth(auth: ComputeAgentAuth): void {
  const now = Date.now() / 1000;
  if (!/^[a-f0-9]{64}$/.test(auth.token_fingerprint)) {
    throw Object.assign(new Error("invalid managed-compute capability"), {
      code: 403,
    });
  }
  if (
    !Number.isFinite(auth.issued_at_s) ||
    !Number.isFinite(auth.expires_at_s) ||
    auth.issued_at_s > now + 60 ||
    auth.expires_at_s <= now ||
    // no agent credential lives longer than the project-host token maximum
    auth.expires_at_s - auth.issued_at_s > MAX_AGENT_CREDENTIAL_LIFETIME_S
  ) {
    throw Object.assign(new Error("managed-compute capability has expired"), {
      code: 403,
    });
  }
}

export async function requireAgentComputeGrant(
  opts: ComputeAgentGrantCheck,
): Promise<ComputeAgentGrantAuthorization | undefined> {
  if (!opts.auth) return;
  validateAgentAuth(opts.auth);
  if (opts.auth.project_id !== opts.project_id) {
    throw Object.assign(
      new Error("managed-compute capability cannot cross projects"),
      { code: 403 },
    );
  }
  if (
    opts.action !== "read" &&
    opts.action !== "data-plane" &&
    (!opts.request?.operation || !opts.request.operation_id)
  ) {
    throw Object.assign(
      new Error("managed-compute mutation is missing an operation identity"),
      { code: 403 },
    );
  }
  if (isMultiBayCluster()) {
    const bay = await grantHome(opts.auth.account_id);
    if (bay !== getConfiguredBayId()) {
      const result = await createInterBayAccountLocalClient({
        client: getInterBayFabricClient(),
        dest_bay: bay,
        timeout: 5000,
      }).computeOwnerCheckAgentGrant(opts);
      if ("approval_required" in result)
        throw Object.assign(
          new Error(result.approval_required.message),
          result.approval_required,
        );
      return result.authorization;
    }
  }
  const pool = getPool();
  let { rows } = await pool.query(REFRESH_TURN_GRANT_SQL, [
    opts.auth.token_fingerprint,
    new Date(opts.auth.expires_at_s * 1000),
  ]);
  if (!rows[0]) {
    const expiresAt = new Date(
      Math.min(opts.auth.expires_at_s * 1000, Date.now() + 30 * 60_000),
    );
    const grantId = randomUUID();
    await pool.query(
      `INSERT INTO compute_vm_turn_grants (
         grant_id, secret_hash, owner_account_id, project_id, turn_id,
         session_id, issued_by_account_id, allowed_actions, allowed_vm_ids,
         allow_create, allowed_providers, allowed_machine_classes,
         funding_mode, max_active_vms, max_hourly_usd,
         max_total_authorized_usd, max_ttl_minutes, expires_at,
         created_at, metadata
       ) VALUES (
         $1,$2,$3,$4,$5,$5,$3,$6,'{}'::uuid[],false,
         $9::text[],ARRAY[]::text[],NULL,0,0,0,0,$7,NOW(),$8
       ) ON CONFLICT (secret_hash) DO NOTHING`,
      [
        grantId,
        opts.auth.token_fingerprint,
        opts.auth.account_id,
        opts.auth.project_id,
        `agent-token-${opts.auth.issued_at_s}`,
        opts.action === "read" || opts.action === "data-plane"
          ? ["read", "data-plane"]
          : [],
        expiresAt,
        {
          source: "project-host-acp-token",
          issued_at_s: opts.auth.issued_at_s,
          token_expires_at_s: opts.auth.expires_at_s,
        },
        [...MANAGED_COMPUTE_PROVIDER_IDS],
      ],
    );
    ({ rows } = await pool.query(
      `SELECT * FROM compute_vm_turn_grants
        WHERE secret_hash=$1 AND revoked_at IS NULL AND expires_at > NOW()
        LIMIT 1`,
      [opts.auth.token_fingerprint],
    ));
  }
  const grant = rows[0];
  const allowedActions: string[] = grant?.allowed_actions ?? [];
  const approvedRequest = grant?.metadata?.approved_request;
  const projectVmAvailabilityScope = hasProjectVmAvailabilityScope(
    grant,
    opts.request,
  );
  const exactMutation =
    opts.action === "read" ||
    opts.action === "data-plane" ||
    (opts.action === "availability" && projectVmAvailabilityScope) ||
    (approvedRequest?.action === opts.action &&
      approvedRequest?.operation === opts.request?.operation &&
      approvedRequest?.operation_id === opts.request?.operation_id &&
      (approvedRequest?.vm_id ?? null) ===
        (opts.vm_id ?? opts.request?.vm_id ?? null) &&
      // the owner approved this disposition of the VM's /home
      (approvedRequest?.cloud_home ?? null) ===
        (opts.request?.cloud_home ?? null));
  if (grant && (!allowedActions.includes(opts.action) || !exactMutation)) {
    const request: Record<string, unknown> = {
      action: opts.action,
      operation: opts.request?.operation ?? null,
      operation_id: opts.request?.operation_id ?? null,
      vm_id: opts.vm_id ?? opts.request?.vm_id ?? null,
      allow_create: opts.request?.allow_create === true,
      provider: opts.request?.provider ?? null,
      machine_class: opts.request?.machine_class ?? null,
      funding_mode: opts.request?.funding_mode ?? null,
      active_vms: Number(opts.request?.active_vms ?? 0),
      hourly_usd: Number(opts.request?.hourly_usd ?? 0),
      total_authorized_usd: Number(opts.request?.total_authorized_usd ?? 0),
      ttl_minutes: Number(opts.request?.ttl_minutes ?? 0),
      ...(opts.request?.cloud_home === "delete" ||
      opts.request?.cloud_home === "keep"
        ? { cloud_home: opts.request.cloud_home }
        : {}),
      requested_at: new Date().toISOString(),
      // new for every request written: an approval names the revision the
      // owner reviewed (approveAgentComputeGrant)
      request_revision: randomUUID(),
    };
    if (!isSamePendingRequest(grant.metadata?.pending_request, request)) {
      await pool.query(
        `UPDATE compute_vm_turn_grants
            SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb
          WHERE grant_id=$1`,
        [grant.grant_id, { pending_request: request }],
      );
      await centralLog({
        event: "managed_compute_agent_grant_requested",
        value: {
          account_id: opts.auth.account_id,
          project_id: opts.project_id,
          grant_id: grant.grant_id,
          turn_id: grant.turn_id,
          session_id: grant.session_id,
          request,
        },
      });
      await publishProjectDetailInvalidationBestEffort({
        project_id: opts.project_id,
        fields: [COMPUTE_AGENT_GRANTS_PROJECT_DETAIL_FIELD],
      });
    }
    const approvalUrl = await siteUrl(
      `projects/${opts.project_id}/vms?agent_grant=${encodeURIComponent(grant.grant_id)}`,
    );
    const expiresAt = new Date(grant.expires_at).toISOString();
    throw Object.assign(
      new Error(
        `this VM action needs temporary account approval; approve request ${grant.grant_id} at ${approvalUrl}`,
      ),
      {
        code: "agent_grant_required",
        request_id: grant.grant_id,
        grant_id: grant.grant_id,
        approval_url: approvalUrl,
        expires_at: expiresAt,
        project_id: opts.project_id,
      },
    );
  }
  if (
    !grant ||
    grant.owner_account_id !== opts.auth.account_id ||
    grant.project_id !== opts.project_id ||
    !allowedActions.includes(opts.action) ||
    ((grant.allowed_vm_ids ?? []).length > 0 &&
      opts.vm_id &&
      !(grant.allowed_vm_ids ?? []).includes(opts.vm_id))
  ) {
    throw Object.assign(
      new Error("managed-compute capability does not permit this action"),
      { code: 403 },
    );
  }
  const request = opts.request ?? {};
  if (request.allow_create && grant.allow_create !== true) {
    throw Object.assign(
      new Error("managed-compute grant does not allow create"),
      {
        code: 403,
      },
    );
  }
  if (
    !projectVmAvailabilityScope &&
    request.provider &&
    !(grant.allowed_providers ?? []).includes(request.provider)
  ) {
    throw Object.assign(
      new Error("managed-compute grant does not allow this provider"),
      { code: 403 },
    );
  }
  if (
    !projectVmAvailabilityScope &&
    request.machine_class &&
    (grant.allowed_machine_classes ?? []).length > 0 &&
    !(grant.allowed_machine_classes ?? []).includes(request.machine_class)
  ) {
    throw Object.assign(
      new Error("managed-compute grant does not allow this machine class"),
      { code: 403 },
    );
  }
  if (
    !projectVmAvailabilityScope &&
    request.funding_mode &&
    grant.funding_mode !== request.funding_mode
  ) {
    throw Object.assign(
      new Error("managed-compute grant does not allow this funding lane"),
      { code: 403 },
    );
  }
  const numericBounds: Array<[number | undefined, unknown, string]> = [
    [request.active_vms, grant.max_active_vms, "active VM count"],
    [request.hourly_usd, grant.max_hourly_usd, "hourly cost"],
    [
      request.total_authorized_usd,
      grant.max_total_authorized_usd,
      "total authorized cost",
    ],
    [request.ttl_minutes, grant.max_ttl_minutes, "TTL"],
  ];
  for (const [actual, rawMaximum, label] of numericBounds) {
    if (projectVmAvailabilityScope) break;
    if (actual == null) continue;
    const maximum = Number(rawMaximum ?? 0);
    if (!Number.isFinite(maximum) || actual > maximum) {
      throw Object.assign(
        new Error(`managed-compute grant ${label} envelope exceeded`),
        { code: 403 },
      );
    }
  }
  await pool.query(
    `UPDATE compute_vm_turn_grants SET last_used_at=NOW() WHERE grant_id=$1`,
    [grant.grant_id],
  );
  await centralLog({
    event: "managed_compute_agent_grant_used",
    value: {
      account_id: opts.auth.account_id,
      project_id: opts.project_id,
      grant_id: grant.grant_id,
      turn_id: grant.turn_id,
      session_id: grant.session_id,
      vm_id: opts.vm_id ?? null,
      action: opts.action,
      request: opts.request ?? null,
      source_worker:
        process.env.PROJECT_RUNNER_NAME ?? process.env.PROJECT_HOST_ID ?? null,
      result: "authorized",
    },
  });
  return {
    grant_id: grant.grant_id,
    project_vm_availability_scope: projectVmAvailabilityScope,
  };
}

export async function listAgentComputeGrants(opts: {
  account_id: string;
  project_id: string;
  include_expired?: boolean;
}): Promise<any[]> {
  const { rows } = await getPool().query(
    `SELECT grant_id, owner_account_id, project_id, turn_id, session_id,
            issued_by_account_id, allowed_actions, allowed_vm_ids,
            allow_create, allowed_providers, allowed_machine_classes,
            funding_mode, max_active_vms, max_hourly_usd,
            max_total_authorized_usd, max_ttl_minutes, expires_at,
            revoked_at, created_at, last_used_at, metadata
       FROM compute_vm_turn_grants
      WHERE owner_account_id=$1 AND project_id=$2
        ${opts.include_expired ? "" : "AND revoked_at IS NULL AND expires_at > NOW()"}
      ORDER BY created_at DESC LIMIT 100`,
    [opts.account_id, opts.project_id],
  );
  return rows;
}

// Approves the pending request the owner reviewed, named by its operation_id
// and request_revision. If the agent replaced the request since, nothing is
// approved: the owner reviews the new one.
export async function approveAgentComputeGrant(opts: {
  account_id: string;
  grant_id: string;
  operation_id: string;
  request_revision: string;
}): Promise<any> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT * FROM compute_vm_turn_grants
        WHERE grant_id=$1 AND owner_account_id=$2 AND revoked_at IS NULL
          AND expires_at > NOW()
        FOR UPDATE`,
      [opts.grant_id, opts.account_id],
    );
    const grant = rows[0];
    const request = grant?.metadata?.pending_request;
    if (!grant || !request?.action) {
      throw new Error("managed-compute grant request is missing or expired");
    }
    if (
      !opts.operation_id ||
      !opts.request_revision ||
      request.operation_id !== opts.operation_id ||
      request.request_revision !== opts.request_revision
    ) {
      throw Object.assign(
        new Error(
          "This VM request changed after it was shown to you; review the current request and approve it again.",
        ),
        { code: "agent_grant_request_changed" },
      );
    }
    if (
      !["availability", "billable", "destructive"].includes(request.action) ||
      typeof request.operation !== "string" ||
      request.operation.length === 0 ||
      !/^[a-f0-9]{64}$/.test(request.operation_id ?? "")
    ) {
      throw new Error("managed-compute grant request is invalid");
    }
    for (const value of [
      request.active_vms,
      request.hourly_usd,
      request.total_authorized_usd,
      request.ttl_minutes,
    ]) {
      if (!Number.isFinite(Number(value ?? 0)) || Number(value ?? 0) < 0) {
        throw new Error(
          "managed-compute grant request has an invalid envelope",
        );
      }
    }
    const expiresAt = new Date(
      Math.min(new Date(grant.expires_at).valueOf(), Date.now() + 30 * 60_000),
    );
    const projectVmAvailabilityScope =
      request.action === "availability" &&
      ["start-vm", "stop-vm"].includes(request.operation);
    const allowedVmIds =
      projectVmAvailabilityScope || !request.vm_id ? [] : [request.vm_id];
    const approvedScope = projectVmAvailabilityScope
      ? {
          kind: "project-vm-availability",
          operations: ["start-vm", "stop-vm"],
          existing_resources_only: true,
        }
      : undefined;
    const updated = await client.query(
      `UPDATE compute_vm_turn_grants SET
       issued_by_account_id=$2,
       allowed_actions=ARRAY['read','data-plane',$3]::text[],
       allowed_vm_ids=$4::uuid[],
       allow_create=$5,
       allowed_providers=CASE WHEN $6::text IS NULL THEN '{}'::text[] ELSE ARRAY[$6]::text[] END,
       allowed_machine_classes=CASE WHEN $7::text IS NULL THEN '{}'::text[] ELSE ARRAY[$7]::text[] END,
       funding_mode=$8,
       max_active_vms=$9,
       max_hourly_usd=$10,
       max_total_authorized_usd=$11,
       max_ttl_minutes=$12,
       expires_at=$13,
       metadata=(COALESCE(metadata,'{}'::jsonb) - 'pending_request') || $14::jsonb
     WHERE grant_id=$1 RETURNING grant_id, owner_account_id, project_id,
       turn_id, session_id, issued_by_account_id, allowed_actions,
       allowed_vm_ids, allow_create, allowed_providers,
       allowed_machine_classes, funding_mode, max_active_vms,
       max_hourly_usd, max_total_authorized_usd, max_ttl_minutes,
       expires_at, revoked_at, created_at, last_used_at, metadata`,
      [
        grant.grant_id,
        opts.account_id,
        request.action,
        allowedVmIds,
        request.allow_create === true,
        projectVmAvailabilityScope ? null : request.provider,
        projectVmAvailabilityScope ? null : request.machine_class,
        projectVmAvailabilityScope ? null : request.funding_mode,
        projectVmAvailabilityScope
          ? 0
          : Math.max(0, Number(request.active_vms ?? 0)),
        projectVmAvailabilityScope
          ? 0
          : Math.max(0, Number(request.hourly_usd ?? 0)),
        projectVmAvailabilityScope
          ? 0
          : Math.max(0, Number(request.total_authorized_usd ?? 0)),
        projectVmAvailabilityScope
          ? 0
          : Math.max(0, Number(request.ttl_minutes ?? 0)),
        expiresAt,
        {
          approved_request: request,
          ...(approvedScope ? { approved_scope: approvedScope } : {}),
          approved_at: new Date().toISOString(),
        },
      ],
    );
    await client.query("COMMIT");
    await publishProjectDetailInvalidationBestEffort({
      project_id: grant.project_id,
      fields: [COMPUTE_AGENT_GRANTS_PROJECT_DETAIL_FIELD],
    });
    return updated.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function revokeAgentComputeGrant(opts: {
  account_id: string;
  grant_id: string;
}): Promise<void> {
  const { rows } = await getPool().query<{ project_id: string }>(
    `UPDATE compute_vm_turn_grants SET revoked_at=NOW()
      WHERE grant_id=$1 AND owner_account_id=$2 AND revoked_at IS NULL
      RETURNING project_id`,
    [opts.grant_id, opts.account_id],
  );
  if (rows[0]?.project_id) {
    await publishProjectDetailInvalidationBestEffort({
      project_id: rows[0].project_id,
      fields: [COMPUTE_AGENT_GRANTS_PROJECT_DETAIL_FIELD],
    });
  }
}

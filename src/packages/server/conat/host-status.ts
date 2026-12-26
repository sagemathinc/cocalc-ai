import { safeTunnelPort } from "@cocalc/backend/project-host-target";
import getLogger from "@cocalc/backend/logger";
import { computerAccessForHost } from "@cocalc/server/computers/computers";
import { conat } from "@cocalc/backend/conat";
import {
  createHostStatusService,
  type HostProjectMaintenanceSchedule,
} from "@cocalc/conat/project-host/api";
import getPool from "@cocalc/database/pool";
import {
  getLaunchpadLocalConfig,
  isLaunchpadProduct,
} from "@cocalc/server/launchpad/mode";
import { resolveOnPremHost } from "@cocalc/server/onprem";
import {
  maybeStartLaunchpadOnPremServices,
  getLaunchpadRestPort,
  registerSelfHostTunnelKey,
} from "@cocalc/server/launchpad/onprem-sshd";
import { isDevGcpReverseTunnelEnabled } from "@cocalc/server/cloud/internal-network";
import { listAccountRevocationsSince } from "@cocalc/server/accounts/revocation";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { publishProjectAccountFeedEventsBestEffort } from "@cocalc/server/account/project-feed";
import {
  DEFAULT_MAX_BACKUPS_PER_PROJECT,
  DEFAULT_MAX_SNAPSHOTS_PER_PROJECT,
} from "@cocalc/server/membership/project-limits";
import { getEffectiveMembershipUsageLimits } from "@cocalc/server/membership/effective-limits";
import { resolveRuntimeMembership } from "@cocalc/server/membership/runtime-resolution";
import {
  DEFAULT_SNAPSHOT_COUNTS,
  DEFAULT_BACKUP_COUNTS,
} from "@cocalc/util/consts/snapshots";
import {
  storageFundingAccountId,
  storageServiceClassFromMembership,
} from "@cocalc/server/membership/storage-service-class";
import {
  classifyHostProvisionedInventory,
  shouldDeleteHostProjectUpdate,
} from "./host-project-ownership";
import {
  isRunEndedByItself,
  parseRuntimeGeneration,
  releaseRuntimeSlotOfEndedRun,
} from "@cocalc/server/projects/runtime-slot-run";
import { appendProjectOutboxEventForProject } from "@cocalc/database/postgres/project-events-outbox";
import {
  ensureProjectMaintenanceStatusTable,
  snapshotScheduleRevision,
} from "@cocalc/server/projects/maintenance-status";

const logger = getLogger("server:conat:host-status");

// Storage payers that do not exist, such as the account id recorded for a
// student who never signed up. Every inventory pass of every host would look
// them up again and log the same failure, so they are remembered for a while.
// Owners are never cached: their entitlements decide retention.
const MISSING_PAYER_TTL_MS = 60 * 60 * 1000;
const MAX_MISSING_PAYERS = 10_000;
const missingPayers = new Map<string, number>();

function isKnownMissingPayer(account_id: string): boolean {
  const expires = missingPayers.get(account_id);
  if (expires == null) return false;
  if (expires > Date.now()) return true;
  missingPayers.delete(account_id);
  return false;
}

// Only the account directory's own answer for this exact account (see
// getAccountRow in server/bay-directory.ts), not any error that mentions it.
function isAccountNotFoundError(err: unknown, account_id: string): boolean {
  const message = `${(err as { message?: unknown })?.message ?? err}`;
  return message === `account '${account_id}' not found`;
}

export async function listHostProjectMaintenanceSchedules({
  host_id,
  limit,
  cursor_project_id,
  project_ids,
}: {
  host_id: string;
  active_days?: number;
  limit?: number;
  cursor_project_id?: string;
  project_ids?: string[];
}): Promise<HostProjectMaintenanceSchedule[]> {
  if (!host_id) {
    throw Error("host_id is required");
  }
  const bayId = getConfiguredBayId();
  const { rows: hostRows } = await getPool().query<{ id: string }>(
    `SELECT id FROM project_hosts
      WHERE id=$1 AND deleted IS NULL
        AND COALESCE(NULLIF(BTRIM(bay_id), ''), $2)=$2
      LIMIT 1`,
    [host_id, bayId],
  );
  if (!hostRows.length) {
    throw Error("host not found");
  }
  await ensureProjectMaintenanceStatusTable();

  // Walk a stable project-id cursor. An activity cutoff or debt-ordered LIMIT
  // can hide projects behind the first page forever.
  const params: any[] = [host_id, cursor_project_id ?? null];
  const normalizedLimit = Math.max(
    1,
    Math.min(500, Math.floor(Number(limit ?? 100) || 100)),
  );
  params.push(normalizedLimit);
  const limitParam = `$${params.length}`;
  params.push(bayId);
  const bayParam = `$${params.length}`;
  if (project_ids && project_ids.length > 100) {
    throw Error("too many maintenance project ids");
  }
  let projectFilter = "";
  if (project_ids) {
    params.push(project_ids);
    projectFilter = `AND project_id = ANY($${params.length}::uuid[])`;
  }
  const { rows } = await getPool().query<{
    project_id: string;
    last_edited: Date | string | null;
    last_changed: Date | string | null;
    last_backup: Date | string | null;
    last_snapshot: Date | string | null;
    last_snapshot_observed_at: Date | string | null;
    snapshot_status_outcome: HostProjectMaintenanceSchedule["snapshot_status_outcome"];
    snapshot_status_due_at: Date | string | null;
    snapshot_reconciled_change_at: Date | string | null;
    snapshot_reconciled_schedule_revision: string | null;
    last_backup_observed_at: Date | string | null;
    backup_status_outcome: HostProjectMaintenanceSchedule["backup_status_outcome"];
    backup_status_reason: string | null;
    backup_status_due_at: Date | string | null;
    snapshot_retry_at: Date | string | null;
    backup_retry_at: Date | string | null;
    snapshot_failures: number | null;
    backup_failures: number | null;
    backup_due_since: Date | string | null;
    snapshots: HostProjectMaintenanceSchedule["snapshots"];
    backups: HostProjectMaintenanceSchedule["backups"];
    owner_account_id: string | null;
    usage_account_id: string | null;
    course: { type?: string; account_id?: string } | null;
    users: Record<string, { group?: string }> | null;
  }>(
    `SELECT
       project_id,
       last_edited,
       (to_jsonb(projects)->>'last_changed')::TIMESTAMP AS last_changed,
       last_backup,
       (SELECT latest_snapshot_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS last_snapshot,
       (SELECT observed_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS last_snapshot_observed_at,
       (SELECT outcome FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_status_outcome,
       (SELECT due_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_status_due_at,
       (SELECT reconciled_change_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_reconciled_change_at,
       (SELECT reconciled_schedule_revision FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_reconciled_schedule_revision,
       (SELECT observed_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS last_backup_observed_at,
       (SELECT outcome FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS backup_status_outcome,
       (SELECT reason FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS backup_status_reason,
       (SELECT due_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS backup_status_due_at,
       (SELECT retry_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_retry_at,
       (SELECT retry_at FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS backup_retry_at,
       (SELECT consecutive_failures FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='snapshot'
           AND host_id=projects.host_id) AS snapshot_failures,
       (SELECT consecutive_failures FROM project_maintenance_status
         WHERE project_id=projects.project_id AND kind='backup'
           AND host_id=projects.host_id) AS backup_failures,
       CASE
         WHEN COALESCE(backups->>'disabled', 'false') <> 'true'
           AND (
             last_backup IS NULL
             OR COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) > last_backup
           )
         THEN COALESCE(
           (to_jsonb(projects)->>'last_changed')::TIMESTAMP,
           last_edited,
           created
         )
         ELSE NULL
       END AS backup_due_since,
       snapshots,
       backups,
       usage_account_id::text AS usage_account_id,
       course,
       users,
       (
         SELECT account_id_text::text
         FROM jsonb_each(COALESCE(users, '{}'::jsonb)) AS u(account_id_text, user_data)
         WHERE COALESCE(u.user_data ->> 'group', '') = 'owner'
         LIMIT 1
       ) AS owner_account_id
     FROM projects
     WHERE host_id=$1
       AND provisioned IS TRUE
       AND deleted IS NOT TRUE
       AND COALESCE(NULLIF(BTRIM(owning_bay_id), ''), ${bayParam})=${bayParam}
       AND ($2::uuid IS NULL OR project_id > $2::uuid)
       ${projectFilter}
     ORDER BY project_id ASC
     LIMIT ${limitParam}`,
    params,
  );
  const limitsByOwner = new Map<
    string,
    {
      max_snapshots_per_project: number;
      max_backups_per_project: number;
    }
  >();
  const accountIds = Array.from(
    new Set(
      rows
        .flatMap((row) => {
          const ownerId = `${row.owner_account_id ?? ""}`.trim();
          return [ownerId, storageFundingAccountId(row)];
        })
        .filter((account_id): account_id is string => Boolean(account_id)),
    ),
  );
  const serviceByAccount = new Map<
    string,
    { service_class: "paying" | "free"; priority: number }
  >();
  const ownerIds = new Set(
    rows.map((row) => `${row.owner_account_id ?? ""}`.trim()).filter(Boolean),
  );
  // Resolve independently: a stale course payer must not poison the inventory
  // for every project on this host. Keep account-home routing authoritative.
  for (let offset = 0; offset < accountIds.length; offset += 16) {
    await Promise.all(
      accountIds.slice(offset, offset + 16).map(async (account_id) => {
        const payerOnly = !ownerIds.has(account_id);
        if (payerOnly && isKnownMissingPayer(account_id)) return;
        try {
          const resolution = await resolveRuntimeMembership(account_id);
          // It exists now (e.g. created or rehomed since), whatever an earlier
          // pass found.
          missingPayers.delete(account_id);
          const limits = getEffectiveMembershipUsageLimits(resolution);
          limitsByOwner.set(account_id, {
            max_snapshots_per_project:
              limits.max_snapshots_per_project ??
              DEFAULT_MAX_SNAPSHOTS_PER_PROJECT,
            max_backups_per_project:
              limits.max_backups_per_project ?? DEFAULT_MAX_BACKUPS_PER_PROJECT,
          });
          serviceByAccount.set(account_id, {
            service_class: storageServiceClassFromMembership(resolution),
            priority: limits.shared_compute_priority ?? 0,
          });
        } catch (err) {
          if (payerOnly && isAccountNotFoundError(err, account_id)) {
            if (missingPayers.size >= MAX_MISSING_PAYERS) missingPayers.clear();
            missingPayers.set(account_id, Date.now() + MISSING_PAYER_TTL_MS);
            logger.debug(
              "maintenance inventory storage payer does not exist; storage priority is unclassified",
              { host_id, account_id },
            );
            return;
          }
          logger.warn("maintenance inventory account resolution failed", {
            host_id,
            account_id,
            err: `${err}`,
          });
        }
      }),
    );
  }
  return rows.map((row) => {
    const storage_account_id = storageFundingAccountId(row);
    // Existing snapshot and backup entitlements belong to the project owner.
    // Funding priority may follow a different usage account; changing limits
    // here would silently alter the product's storage entitlement policy.
    const ownerId = `${row.owner_account_id ?? ""}`.trim();
    const limits = ownerId ? limitsByOwner.get(ownerId) : undefined;
    const unresolvedOwner = Boolean(ownerId && !limits);
    // Preserve the row/cursor, but fail closed for this pass when retention
    // entitlements are unknown. Existing hosts honor disabled schedules. These
    // are response-only overrides: no stored setting or success status changes,
    // and the next inventory request resolves the owner again.
    const snapshots = unresolvedOwner
      ? { ...DEFAULT_SNAPSHOT_COUNTS, ...row.snapshots, disabled: true }
      : (row.snapshots ?? null);
    const backups = unresolvedOwner
      ? { ...DEFAULT_BACKUP_COUNTS, ...row.backups, disabled: true }
      : (row.backups ?? null);
    const service = storage_account_id
      ? serviceByAccount.get(storage_account_id)
      : undefined;
    const schedule: HostProjectMaintenanceSchedule = {
      project_id: row.project_id,
      ...(unresolvedOwner ? { owner_entitlements_unresolved: true } : {}),
      storage_account_id: storage_account_id || null,
      storage_service_class: service?.service_class ?? "unclassified",
      storage_priority: service?.priority ?? 0,
      last_edited:
        row.last_edited == null
          ? null
          : row.last_edited instanceof Date
            ? row.last_edited.toISOString()
            : `${row.last_edited}`,
      snapshots,
      snapshot_schedule_revision: snapshotScheduleRevision(snapshots),
      backups,
      max_snapshots_per_project: unresolvedOwner
        ? null
        : (limits?.max_snapshots_per_project ??
          DEFAULT_MAX_SNAPSHOTS_PER_PROJECT),
      max_backups_per_project: unresolvedOwner
        ? null
        : (limits?.max_backups_per_project ?? DEFAULT_MAX_BACKUPS_PER_PROJECT),
    };
    if (row.last_changed != null) {
      schedule.last_changed =
        row.last_changed instanceof Date
          ? row.last_changed.toISOString()
          : `${row.last_changed}`;
    }
    schedule.last_backup =
      row.last_backup == null
        ? null
        : row.last_backup instanceof Date
          ? row.last_backup.toISOString()
          : `${row.last_backup}`;
    schedule.last_snapshot =
      row.last_snapshot == null
        ? null
        : row.last_snapshot instanceof Date
          ? row.last_snapshot.toISOString()
          : `${row.last_snapshot}`;
    schedule.last_snapshot_observed_at =
      row.last_snapshot_observed_at == null
        ? null
        : row.last_snapshot_observed_at instanceof Date
          ? row.last_snapshot_observed_at.toISOString()
          : `${row.last_snapshot_observed_at}`;
    schedule.snapshot_status_outcome = row.snapshot_status_outcome ?? null;
    schedule.snapshot_status_due_at =
      row.snapshot_status_due_at == null
        ? null
        : row.snapshot_status_due_at instanceof Date
          ? row.snapshot_status_due_at.toISOString()
          : `${row.snapshot_status_due_at}`;
    schedule.snapshot_reconciled_change_at =
      row.snapshot_reconciled_change_at == null
        ? null
        : row.snapshot_reconciled_change_at instanceof Date
          ? row.snapshot_reconciled_change_at.toISOString()
          : `${row.snapshot_reconciled_change_at}`;
    schedule.snapshot_reconciled_schedule_revision =
      row.snapshot_reconciled_schedule_revision ?? null;
    schedule.last_backup_observed_at =
      row.last_backup_observed_at == null
        ? null
        : row.last_backup_observed_at instanceof Date
          ? row.last_backup_observed_at.toISOString()
          : `${row.last_backup_observed_at}`;
    schedule.backup_status_outcome = row.backup_status_outcome ?? null;
    schedule.backup_status_reason = row.backup_status_reason ?? null;
    schedule.backup_status_due_at =
      row.backup_status_due_at == null
        ? null
        : row.backup_status_due_at instanceof Date
          ? row.backup_status_due_at.toISOString()
          : `${row.backup_status_due_at}`;
    schedule.snapshot_retry_at =
      row.snapshot_retry_at == null
        ? null
        : row.snapshot_retry_at instanceof Date
          ? row.snapshot_retry_at.toISOString()
          : `${row.snapshot_retry_at}`;
    schedule.backup_retry_at =
      row.backup_retry_at == null
        ? null
        : row.backup_retry_at instanceof Date
          ? row.backup_retry_at.toISOString()
          : `${row.backup_retry_at}`;
    schedule.snapshot_failures = row.snapshot_failures ?? 0;
    schedule.backup_failures = row.backup_failures ?? 0;
    schedule.backup_due_since =
      row.backup_due_since == null
        ? null
        : row.backup_due_since instanceof Date
          ? row.backup_due_since.toISOString()
          : `${row.backup_due_since}`;
    return schedule;
  });
}

export async function confirmHostProjectMaintenanceAssignment({
  host_id,
  project_id,
  kind,
  schedule_revision,
  observed_change_at,
}: {
  host_id: string;
  project_id: string;
  kind: "snapshot" | "backup";
  schedule_revision: string;
  observed_change_at: string | null;
}): Promise<{
  valid: boolean;
  reason?:
    | "assignment_changed"
    | "schedule_changed"
    | "change_generation_changed";
}> {
  const { rows } = await getPool().query<{
    snapshots: HostProjectMaintenanceSchedule["snapshots"];
    backups: HostProjectMaintenanceSchedule["backups"];
    observed_change_at: Date | string | null;
  }>(
    `SELECT snapshots, backups,
            COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP,
                     last_edited) AS observed_change_at
       FROM projects
      WHERE project_id=$1 AND host_id=$2
        AND provisioned IS TRUE AND deleted IS NOT TRUE
        AND COALESCE(NULLIF(BTRIM(owning_bay_id), ''), $3)=$3
      LIMIT 1`,
    [project_id, host_id, getConfiguredBayId()],
  );
  const row = rows[0];
  if (!row) return { valid: false, reason: "assignment_changed" };
  if (
    snapshotScheduleRevision(
      kind === "snapshot" ? row.snapshots : row.backups,
    ) !== schedule_revision
  ) {
    return { valid: false, reason: "schedule_changed" };
  }
  const currentChange =
    row.observed_change_at == null
      ? null
      : new Date(row.observed_change_at).toISOString();
  if (currentChange !== observed_change_at) {
    return { valid: false, reason: "change_generation_changed" };
  }
  return { valid: true };
}

export async function initHostStatusService() {
  logger.info("starting host status service");
  return await createHostStatusService({
    client: await conat(),
    impl: {
      async registerOnPremTunnel({ host_id, public_key }) {
        // Only a launchpad site has on-prem tunnels: refused before any
        // database access or service start (finding 068).  host_id is the
        // calling host's own (bindHostStatusArgs).
        if (!isLaunchpadProduct()) {
          throw Error("on-prem tunnels are only available on a launchpad site");
        }
        if (!host_id || !public_key) {
          throw Error("host_id and public_key are required");
        }
        await maybeStartLaunchpadOnPremServices();
        const config = getLaunchpadLocalConfig("local");
        if (!config.sshd_port) {
          throw Error("local network sshd is not configured");
        }
        const { rows } = await getPool().query<{ id: string; metadata: any }>(
          `SELECT id, metadata
           FROM project_hosts
           WHERE id=$1 AND deleted IS NULL`,
          [host_id],
        );
        if (!rows.length) {
          throw Error("host not found");
        }
        const machine = rows[0]?.metadata?.machine ?? {};
        const selfHostMode = machine?.metadata?.self_host_mode;
        const sshTarget = String(
          machine?.metadata?.self_host_ssh_target ?? "",
        ).trim();
        const { rows: connectorRows } = await getPool().query<{
          connector_id: string;
        }>(
          `SELECT connector_id
           FROM self_host_connectors
           WHERE host_id=$1 AND revoked IS NOT TRUE
           LIMIT 1`,
          [host_id],
        );
        const hasConnector = connectorRows.length > 0;
        const allowDevGcpTunnel = isDevGcpReverseTunnelEnabled();
        const isDevGcpHost = allowDevGcpTunnel && machine?.cloud === "gcp";
        const isSelfHost =
          machine?.cloud === "self-host" ||
          selfHostMode === "local" ||
          selfHostMode === "cloudflare" ||
          hasConnector;
        const effectiveSelfHostMode =
          machine?.cloud === "self-host" && !selfHostMode
            ? "local"
            : (selfHostMode ?? (hasConnector ? "local" : undefined));
        if (!isSelfHost && !isDevGcpHost) {
          logger.warn(
            "local tunnel registration rejected (host not tunnel-eligible)",
            {
              host_id,
              machine_cloud: machine?.cloud,
              self_host_mode: selfHostMode,
              has_connector: hasConnector,
              dev_gcp_tunnel_enabled: allowDevGcpTunnel,
            },
          );
          throw Error("host is not tunnel-eligible");
        }
        if (!isDevGcpHost && effectiveSelfHostMode !== "local") {
          throw Error("self-host mode is not local");
        }
        const info = await registerSelfHostTunnelKey({
          host_id,
          public_key,
        });
        // the record of who registered a tunnel key (068): the host itself,
        // by the binding; never the key.  warn: info is not kept on a bay.
        logger.warn("on-prem tunnel key registered", { host_id });
        const reversePort =
          sshTarget &&
          (safeTunnelPort(rows[0]?.metadata?.self_host?.ssh_reverse_port) ?? 0);
        const sshdHost =
          process.env.COCALC_SSHD_HOST ??
          process.env.COCALC_LAUNCHPAD_SSHD_HOST ??
          resolveOnPremHost();
        const resolvedSshdHost = reversePort ? "localhost" : sshdHost;
        const resolvedSshdPort = reversePort || config.sshd_port;
        const restPort = getLaunchpadRestPort() ?? config.rest_port;
        if (!restPort) {
          throw Error("rest-server is not running");
        }
        logger.info("local tunnel registered", {
          host_id,
          sshd_host: resolvedSshdHost,
          sshd_port: resolvedSshdPort,
          http_tunnel_port: info.http_tunnel_port,
          ssh_tunnel_port: info.ssh_tunnel_port,
          rest_port: restPort,
          conat_router_port: info.conat_router_port,
        });
        return {
          sshd_host: resolvedSshdHost,
          sshd_port: resolvedSshdPort,
          ssh_user: config.ssh_user ?? "user",
          http_tunnel_port: info.http_tunnel_port,
          ssh_tunnel_port: info.ssh_tunnel_port,
          rest_port: restPort,
          conat_router_port: info.conat_router_port,
        };
      },
      async reportProjectState({ project_id, state, host_id }) {
        // host_id is the calling host's own (bindHostStatusArgs), and is
        // required: the owner check below can never be skipped (068)
        if (!project_id || !state || !host_id) {
          throw Error("project_id, state and host_id are required");
        }
        const pool = getPool();
        // If the reporting host does not own this project, ignore the update
        // and tell the host to clean up its local copy. This prevents stale
        // hosts from flipping placement.
        if (
          await shouldDeleteHostProjectUpdate({
            host_id,
            project_id,
          })
        ) {
          logger.debug("ignoring state from non-owner host", {
            project_id,
            host_id,
          });
          return { action: "delete" as const };
        }
        const stateTime = (() => {
          const value = typeof state === "string" ? undefined : state.time;
          if (value == null) return new Date().toISOString();
          const time = new Date(value);
          return Number.isFinite(time.getTime())
            ? time.toISOString()
            : new Date().toISOString();
        })();
        const stateObj = {
          ...(typeof state === "string" ? { state } : state),
          time: stateTime,
          // who reported it (068): the owning host, by the binding
          reporter_host_id: host_id,
        };
        // NOTE: Do not mutate host/placement here; host assignment is explicit
        // via move/start flows. Updating host_id/host from heartbeat reports
        // can cause split-brain if multiple hosts still have a local row.
        const client = await pool.connect();
        let changed = false;
        let endedGeneration: number | undefined;
        try {
          await client.query("BEGIN");
          const result = await client.query(
            `UPDATE projects
                SET state=$2::jsonb || jsonb_strip_nulls(jsonb_build_object(
                  'runtime_generation',
                  CASE
                    WHEN state->>'runtime_generation' ~ '^[0-9]+$'
                      THEN (state->>'runtime_generation')::bigint
                    ELSE NULL
                  END,
                  'started_at', state->>'started_at', 'project_bundle_version',
              CASE WHEN $2::jsonb->>'state' = 'running'
                THEN COALESCE($2::jsonb->>'project_bundle_version', state->>'project_bundle_version')
              END,
              'tools_version',
              CASE WHEN $2::jsonb->>'state' = 'running'
                THEN COALESCE($2::jsonb->>'tools_version', state->>'tools_version')
              END
                ))
              WHERE project_id=$1
                AND (
                  state->>'time' IS NULL
                  OR state->>'time' <= $3::text
                )
                AND state IS DISTINCT FROM (
                  $2::jsonb || jsonb_strip_nulls(jsonb_build_object(
                    'runtime_generation',
                    CASE
                      WHEN state->>'runtime_generation' ~ '^[0-9]+$'
                        THEN (state->>'runtime_generation')::bigint
                      ELSE NULL
                    END,
                    'started_at', state->>'started_at', 'project_bundle_version',
              CASE WHEN $2::jsonb->>'state' = 'running'
                THEN COALESCE($2::jsonb->>'project_bundle_version', state->>'project_bundle_version')
              END,
              'tools_version',
              CASE WHEN $2::jsonb->>'state' = 'running'
                THEN COALESCE($2::jsonb->>'tools_version', state->>'tools_version')
              END
                  ))
                )
              RETURNING state->>'runtime_generation' AS runtime_generation`,
            [project_id, stateObj, stateTime],
          );
          if ((result.rowCount ?? 0) > 0) {
            changed = true;
            if (isRunEndedByItself(stateObj)) {
              // the run this report ended, from the update that ended it
              endedGeneration = parseRuntimeGeneration(
                result.rows?.[0]?.runtime_generation,
              );
            }
            await appendProjectOutboxEventForProject({
              db: client,
              event_type: "project.state_changed",
              project_id,
              default_bay_id: getConfiguredBayId(),
            });
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
        if (endedGeneration != null) {
          // Not awaited: the sponsor's bay can be slow, and the host is waiting.
          void releaseRuntimeSlotOfEndedRun({
            project_id,
            runtime_generation: endedGeneration,
          });
        }
        if (changed) {
          await publishProjectAccountFeedEventsBestEffort({
            project_id,
            default_bay_id: getConfiguredBayId(),
          });
        }
      },
      async reportProjectProvisioned({
        project_id,
        provisioned,
        host_id,
        checked_at,
      }) {
        // host_id is the calling host's own (bindHostStatusArgs), and is
        // required: the owner check below can never be skipped (068)
        if (!project_id || typeof provisioned !== "boolean" || !host_id) {
          throw Error("project_id, provisioned and host_id are required");
        }
        const pool = getPool();
        if (
          await shouldDeleteHostProjectUpdate({
            host_id,
            project_id,
          })
        ) {
          logger.debug("ignoring provisioned from non-owner host", {
            project_id,
            host_id,
            provisioned,
          });
          // Only data the host has is worth deleting.  A host reporting
          // that it has none is often the destination of a move whose
          // placement hasn't switched yet (its pre-restore cleanup), and a
          // delete then may run after the restore (a customer report, 2026-10-23).
          return provisioned ? { action: "delete" as const } : undefined;
        }
        const checkedAt = checked_at ? new Date(checked_at) : new Date();
        // An archived project's files are only in its backup: a host that
        // says it has them holds a volume made without them (e.g., by a copy
        // into it), and recording that would make its next start skip the
        // restore.  (A start that restores it records it provisioned itself:
        // startProjectOnHost.)
        const { rowCount } = await pool.query(
          `UPDATE projects SET provisioned=$2, provisioned_checked_at=$3
            WHERE project_id=$1
              AND NOT ($2 AND COALESCE(state->>'state', '') = 'archived')`,
          [project_id, provisioned, checkedAt],
        );
        if (provisioned && rowCount === 0) {
          logger.info("ignoring provisioned for an archived project", {
            project_id,
            host_id,
          });
          return;
        }
        // the record of who reported it (068): the owning host
        logger.info("project provisioned reported", {
          project_id,
          host_id,
          provisioned,
        });
      },
      async reportHostProvisionedInventory({
        host_id,
        project_ids,
        checked_at,
      }) {
        if (!host_id || !Array.isArray(project_ids)) {
          throw Error("host_id and project_ids are required");
        }
        const pool = getPool();
        const checkedAt = checked_at ? new Date(checked_at) : new Date();
        const seen = new Set<string>();
        const normalizedProjectIds: string[] = [];
        for (const project_id of project_ids) {
          const value = `${project_id ?? ""}`.trim();
          if (!value || seen.has(value)) continue;
          seen.add(value);
          normalizedProjectIds.push(value);
        }
        const { accepted_project_ids, delete_project_ids } =
          await classifyHostProvisionedInventory({
            host_id,
            project_ids: normalizedProjectIds,
          });
        await pool.query(
          `
            UPDATE projects
            -- (never for an archived project: see reportProjectProvisioned)
            SET provisioned = (projects.project_id::text = ANY($2::text[]))
                  AND COALESCE(projects.state->>'state', '') <> 'archived',
                provisioned_checked_at = $3
            FROM project_hosts
            WHERE projects.host_id = $1
              AND projects.deleted IS NOT TRUE
              AND project_hosts.id = projects.host_id
              AND project_hosts.deleted IS NULL
              AND COALESCE(projects.owning_bay_id, $4) = COALESCE(project_hosts.bay_id, $4)
          `,
          [host_id, accepted_project_ids, checkedAt, getConfiguredBayId()],
        );
        return { delete_project_ids };
      },
      async syncComputerAccess({ host_id }) {
        if (!host_id) {
          throw Error("host_id is required");
        }
        return await computerAccessForHost(host_id);
      },
      async syncAccountRevocations({
        host_id,
        cursor_updated_ms,
        cursor_account_id,
        limit,
      }) {
        if (!host_id) {
          throw Error("host_id is required");
        }
        const hostRows = (
          await getPool().query<{ id: string }>(
            `SELECT id FROM project_hosts WHERE id=$1 AND deleted IS NULL LIMIT 1`,
            [host_id],
          )
        ).rows;
        if (!hostRows.length) {
          throw Error("host not found");
        }
        const rows = await listAccountRevocationsSince({
          cursor_updated_ms,
          cursor_account_id,
          limit,
        });
        const last = rows[rows.length - 1];
        return {
          rows,
          next_cursor_updated_ms: last?.updated_ms,
          next_cursor_account_id: last?.account_id,
        };
      },
    },
  });
}

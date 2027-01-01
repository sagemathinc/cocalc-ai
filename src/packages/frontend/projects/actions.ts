/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Map, Set, fromJS } from "immutable";
import { isEqual } from "lodash";
import { delay } from "awaiting";
import { alert_message } from "@cocalc/frontend/alerts";
import { Actions, redux } from "@cocalc/frontend/app-framework";
import { set_window_title } from "@cocalc/frontend/browser";
import api from "@cocalc/frontend/client/api";
import type { ProjectInviteDeliveryResult } from "@cocalc/frontend/client/project-collaborators";
import { getSharedAccountDStream } from "@cocalc/frontend/conat/account-dstream";
import { COCALC_MINIMAL } from "@cocalc/frontend/fullscreen";
import { notifyCollabInvitesChanged } from "@cocalc/frontend/collaborators/invite-events";
import type { FragmentId } from "@cocalc/frontend/misc/fragment-id";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { once, withTimeout } from "@cocalc/util/async-utils";
import { DEFAULT_BAY_ID } from "@cocalc/util/bay";
import type { LroSummary } from "@cocalc/conat/hub/api/lro";
import type { HostConnectionInfo } from "@cocalc/conat/hub/api/hosts";
import {
  accountFeedStreamName,
  type AccountFeedEvent,
  type AccountFeedProjectRow,
} from "@cocalc/conat/hub/api/account-feed";
import type {
  ProjectTheme,
  ProjectState,
  StudentProjectFunctionality,
} from "@cocalc/util/db-schema/projects";
import type {
  AccountProjectListWindowRow,
  AccountProjectListWindowSort,
  ProjectMetadataPatch,
} from "@cocalc/conat/hub/api/projects";
import {
  bulkProjectControlTimeout,
  MAX_BULK_PROJECT_CONTROL,
  type BulkProjectControlResult,
} from "@cocalc/conat/hub/api/projects";
import { defaults, is_valid_uuid_string, uuid } from "@cocalc/util/misc";
import { project_redux_name } from "@cocalc/util/redux/name";
import { ProjectsState, store } from "./store";
import { switch_to_project } from "./table";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { defaultOpenProjectTarget } from "./open-project-default";
import {
  evaluateHostOperational,
  hostLabel,
  isHostRecoveryTransient,
} from "./host-operational";
import { getProjectUrlPath } from "@cocalc/frontend/project-routing";
import { markProjectRecentlyCreated } from "@cocalc/frontend/project/recently-created-project";
import {
  invalidateProjectFields,
  publishProjectDetailInvalidation,
} from "@cocalc/frontend/project/use-project-field";
import { getProjectRuntimeCapabilities } from "@cocalc/frontend/project/runtime-capabilities";
import { loadWithRetry } from "@cocalc/frontend/app/lazy-with-retry";
import type { DStream } from "@cocalc/conat/sync/dstream";
import { isTerminal } from "@cocalc/frontend/lro/utils";
import { extractRuntimeSponsorDenial } from "@cocalc/util/runtime-sponsor-denial";
import {
  DEFAULT_R2_REGION,
  mapCountryRegionToR2Region,
  type R2Region,
} from "@cocalc/util/consts";
import {
  DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
  type ProjectViewerReadPolicy,
} from "@cocalc/util/project-access";
import {
  attachProjectionFeedDiagnostics,
  recordProjectionFeedEvent,
  recordProjectionHistoryGap,
  recordProjectionRepair,
  recordProjectionRepairFailure,
} from "@cocalc/frontend/projection-diagnostics";
import { writeAndWaitForProjection } from "@cocalc/frontend/projection-ack";
import {
  elapsedUxMs,
  recordUxLatencyEvent,
  startUxTimer,
} from "@cocalc/frontend/monitoring/ux-latency";
import { getLogger } from "@cocalc/frontend/logger";
import { ensureProjectReduxRuntime } from "@cocalc/frontend/app-framework/project-runtime";
import {
  cancelProjectDirectoryOpenTrace,
  markProjectDirectoryOpenPhase,
  recordProjectDirectoryOpenIncomplete,
  startProjectDirectoryOpenTrace,
} from "@cocalc/frontend/project/listing/ux-latency";
import { captureUxTraceStart } from "@cocalc/frontend/monitoring/ux-latency-trace";
import { getStartupPerformancePolicy } from "@cocalc/frontend/app/startup-performance-policy";
import { getProjectHomeDirectory } from "@cocalc/frontend/project/home-directory";
import {
  clearReducedProjectState,
  getReducedProjectDirectoryPath,
  setReducedProjectState,
} from "@cocalc/frontend/project/reduced-runtime";
import { lite } from "@cocalc/frontend/lite";

import type {
  CourseInfo,
  Datastore,
  EnvVars,
  EnvVarsRecord,
} from "@cocalc/util/db-schema/projects";
export type { Datastore, EnvVars, EnvVarsRecord };

const PROJECTION_ONLY_FIELD = "__projection_only";
const logger = getLogger("frontend:projects:actions");
const PROJECTED_PROJECT_BOOTSTRAP_LIMIT = 2000;
const PROJECT_RESTART_REQUEST_VISIBLE_MS = 8_000;
type ProjectListWindowDirtyReason =
  | "feed-upsert"
  | "feed-remove"
  | "history-gap";

function preferredProjectRegionFromCustomize(): R2Region {
  const customize = redux.getStore("customize");
  return (
    mapCountryRegionToR2Region(
      customize?.get?.("country"),
      customize?.get?.("cloudflare_region_code"),
    ) ?? DEFAULT_R2_REGION
  );
}

function isProjectionConvergenceError(err: unknown, name: string): boolean {
  const message = err instanceof Error ? err.message : `${err}`;
  return message === `${name} projection did not converge`;
}

function isProjectAlreadyAssignedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : `${err}`;
  return message.includes(
    "project is already assigned to a host; use move instead",
  );
}

function dateOrNull(value: unknown): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(`${value}`);
  return Number.isFinite(date.getTime()) ? date : null;
}

function lastActiveMap(last_active?: Record<string, any>): Map<string, Date> {
  let next = Map<string, Date>().asMutable();
  for (const [account_id, value] of Object.entries(last_active ?? {})) {
    const date = dateOrNull(value);
    if (date != null) {
      next = next.set(account_id, date);
    }
  }
  return next.asImmutable();
}

function preserveNewerLastActive(
  currentLastActive: Map<string, Date> | undefined,
  nextLastActive: Map<string, Date> | undefined,
): Map<string, Date> | undefined {
  if (currentLastActive == null || nextLastActive == null) {
    return nextLastActive;
  }
  let merged = nextLastActive;
  for (const [account_id, currentValue] of currentLastActive) {
    const currentMs = dateValueMs(currentValue);
    if (currentMs == null) {
      continue;
    }
    const nextMs = dateValueMs(nextLastActive.get(account_id));
    if (nextMs == null || nextMs < currentMs) {
      merged = merged.set(account_id, currentValue);
    }
  }
  return merged;
}

export function buildProjectRecordFromFeedRow(
  row: AccountFeedProjectRow,
): Map<string, any> {
  let record = fromJS({
    project_id: row.project_id,
    title: row.title,
    description: row.description,
    theme: row.theme ?? null,
    labels: row.labels ?? {},
    host_id: row.host_id,
    rootfs_image_id: row.rootfs_image_id ?? null,
    owning_bay_id: row.owning_bay_id,
    manage_users_owner_only: row.manage_users_owner_only ?? null,
    users: row.users ?? {},
    state: row.state ?? {},
    deletion_protection: row.deletion_protection === true,
  }) as Map<string, any>;
  record = record
    .set("last_edited", dateOrNull(row.last_edited))
    .set("last_active", lastActiveMap(row.last_active));
  if ("last_backup" in row) {
    record = record.set("last_backup", dateOrNull(row.last_backup));
  }
  return record;
}

type ProjectIndexBootstrapRow = AccountProjectListWindowRow & {
  account_id?: string | null;
};

type ProjectStartUxSegment =
  | "warm_provisioned"
  | "rootfs_prepare"
  | "project_restore"
  | "host_start_or_unknown"
  | "unknown";

type ProjectStartCompletion = {
  status: LroSummary["status"];
  error?: LroSummary["error"];
  started_at?: LroSummary["started_at"];
  finished_at?: LroSummary["finished_at"];
  updated_at?: LroSummary["updated_at"];
  created_at?: LroSummary["created_at"];
  result?: LroSummary["result"];
  progress_summary?: LroSummary["progress_summary"];
};

type ProjectStartUxMilestones = {
  browser_started_at: string;
  browser_started_at_ms: number;
  start_rpc_returned_at?: string;
  start_rpc_returned_after_ms?: number;
  lro_completed_at?: string;
  lro_completed_at_ms?: number;
  lro_completed_after_ms?: number;
};

const ROOTFS_PREPARE_SEGMENT_MIN_MS = 1_000;

function classifyCompletedProjectStartUxSegment({
  initialSegment,
  completion,
}: {
  initialSegment: ProjectStartUxSegment;
  completion?: ProjectStartCompletion;
}): {
  segment: ProjectStartUxSegment;
  lro_status?: LroSummary["status"];
  rootfs_cache_ms?: number;
} {
  if (initialSegment !== "warm_provisioned") {
    return { segment: initialSegment, lro_status: completion?.status };
  }
  if (completion?.status !== "succeeded") {
    return {
      segment: "host_start_or_unknown",
      lro_status: completion?.status,
    };
  }
  const phaseTimings =
    completion.result?.phase_timings_ms ??
    completion.progress_summary?.phase_timings_ms;
  const rootfsCacheMs = Number(phaseTimings?.cache_rootfs);
  if (Number.isFinite(rootfsCacheMs)) {
    if (rootfsCacheMs >= ROOTFS_PREPARE_SEGMENT_MIN_MS) {
      return {
        segment: "rootfs_prepare",
        lro_status: completion.status,
        rootfs_cache_ms: rootfsCacheMs,
      };
    }
    return {
      segment: initialSegment,
      lro_status: completion.status,
      rootfs_cache_ms: rootfsCacheMs,
    };
  }
  return {
    segment: "host_start_or_unknown",
    lro_status: completion.status,
  };
}

function buildProjectRecordFromProjectIndexRow({
  row,
  account_id,
}: {
  row: ProjectIndexBootstrapRow;
  account_id: string;
}): Map<string, any> {
  return buildProjectRecordFromFeedRow({
    project_id: row.project_id,
    title: row.title ?? "",
    description: row.description ?? "",
    theme: row.theme ?? null,
    labels: row.labels ?? {},
    host_id: row.host_id ?? null,
    rootfs_image_id: row.rootfs_image_id ?? null,
    owning_bay_id: `${row.owning_bay_id ?? ""}`.trim() || DEFAULT_BAY_ID,
    users: row.users_summary ?? {},
    state: row.state_summary ?? {},
    last_edited: dateOrNull(row.last_edited)?.toISOString() ?? null,
    last_backup: dateOrNull(row.last_backup)?.toISOString() ?? null,
    deletion_protection: row.deletion_protection === true,
    last_active:
      row.last_activity_at == null
        ? {}
        : { [account_id]: row.last_activity_at },
  });
}

export type ProjectProjectionRepairReason =
  | "write-ack"
  | "project-start"
  | "project-stop"
  | "project-archive"
  | "project-move"
  | "history-gap"
  | "foreground-wake"
  | "visible-window"
  | "manual-refresh"
  | "diagnostic"
  | "row-reconcile";

export type ProjectProjectionRepairRequest =
  | {
      kind: "project-ids";
      project_ids: string[];
      reason: ProjectProjectionRepairReason;
      force?: boolean;
    }
  | {
      kind: "visible-window";
      project_ids?: string[];
      reason: ProjectProjectionRepairReason;
      force?: boolean;
    };

function readMaybeImmutable(value: any, key: string): any {
  return value?.get?.(key) ?? value?.[key];
}

function readMaybeImmutableIn(value: any, path: string[]): any {
  if (value?.getIn) {
    return value.getIn(path);
  }
  let current = value;
  for (const key of path) {
    current = readMaybeImmutable(current, key);
    if (current == null) return current;
  }
  return current;
}

function arrayFromMaybeImmutable(value: any): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value?.toArray === "function") return value.toArray();
  return [];
}

function stateTimeMs(state: any): number | undefined {
  const time = readMaybeImmutable(state, "time");
  const ms =
    typeof time === "number" ? time : new Date(`${time ?? ""}`).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function eventTimeMs(
  value: number | string | Date | null | undefined,
): number | undefined {
  const ms =
    typeof value === "number" ? value : new Date(`${value ?? ""}`).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function dateValueMs(value: unknown): number | undefined {
  const date = dateOrNull(value);
  return date != null ? date.getTime() : undefined;
}

function normalizeProjectThemeForWrite(
  theme: ProjectTheme | null | undefined,
): ProjectTheme | null {
  const normalizedTheme: ProjectTheme = {
    color: theme?.color ?? null,
    accent_color: theme?.accent_color ?? null,
    icon: theme?.icon?.trim() || null,
    image_blob: theme?.image_blob?.trim() || null,
  };
  return Object.values(normalizedTheme).some((value) => value != null)
    ? normalizedTheme
    : null;
}

function isFreshAuthRequiredError(err: unknown): boolean {
  const code = `${(err as any)?.code ?? ""}`.trim().toLowerCase();
  const message = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return code === "fresh_auth_required" || message.includes("fresh auth");
}

function isProjectHardDeleting(project: any): boolean {
  return project?.getIn?.(["state", "state"]) === "deleting";
}

function isProjectHardDeleteBlocked(project: any): boolean {
  const state = project?.getIn?.(["state", "state"]);
  return state === "deleting" || state === "delete_failed";
}

function projectHardDeletingMessage(): string {
  return "This project is being permanently deleted. It cannot be opened or started.";
}

// Define projects actions
export class ProjectsActions extends Actions<ProjectsState> {
  private static HOST_INFO_TTL_MS = 60_000;
  private static HOST_INFO_RPC_TIMEOUT_MS = 5_000;
  private static HOST_INFO_FAILURE_RETRY_MS = 10_000;
  private static HOST_RECOVERY_POLL_MS = 10_000;
  private static HOST_RECOVERY_WAIT_MS = 10 * 60_000;
  // an archive may delete the project's data on its host before it returns,
  // and a routed call to the owning bay waits only as long as this
  private static ARCHIVE_RPC_TIMEOUT_MS = 10 * 60_000;
  private static REALTIME_FEED_BATCH_MS = 50;
  private static PROJECT_ROW_RECONCILE_DELAYS_MS = [1_000, 5_000] as const;
  private static PROJECT_LIFECYCLE_RECONCILE_DELAYS_MS = [
    1_000, 5_000, 15_000, 30_000, 60_000, 120_000,
  ] as const;
  private static PROJECT_START_USER_OBSERVED_STUCK_MS = 60_000;
  private static OPTIMISTIC_PROJECT_STATE_MAX_PRESERVE_MS = 90_000;
  private static MOVE_TRANSITION_GRACE_MS = 5 * 60_000;
  private static ACTIVE_MOVE_RETENTION_MS = 8 * 60 * 60_000;
  private signedInListener?: () => void;
  private signedOutListener?: () => void;
  private conatConnectedListener?: () => void;
  private accountStoreReadyListener?: () => void;
  private accountStoreSubscription?: () => void;
  private observedAccountStore?: {
    get?: (key: string) => unknown;
    on?: (event: string, cb: () => void) => void;
    removeListener?: (event: string, cb: () => void) => void;
  };
  private realtimeFeed?: DStream<AccountFeedEvent>;
  private realtimeFeedAccountId?: string;
  private realtimeFeedDiagnosticsCleanup?: () => void;
  private realtimeFeedFlushTimer?: ReturnType<typeof setTimeout>;
  private pendingProjectFeedUpserts: Record<
    string,
    {
      row: AccountFeedProjectRow;
      source_host_id?: string;
      updated_at?: number;
    }
  > = Object.create(null);
  private pendingProjectFeedRemovals: Record<string, number | undefined> =
    Object.create(null);
  private recentProjectHostTransitionUntil: Record<string, number> =
    Object.create(null);
  private recentProjectMoveTransitionUntil: Record<string, number> =
    Object.create(null);
  private latestRestartRequestId = new globalThis.Map<string, string>();
  private restartLifecycleBaseline = new globalThis.Map<
    string,
    string | undefined
  >();
  private recentProjectMoveSummaries: Record<string, LroSummary> =
    Object.create(null);
  private recentHostInfoLookupFailureAt: Record<string, number> =
    Object.create(null);
  private projectLifecycleReconcileTokens: Record<string, number> =
    Object.create(null);
  private projectMetadataReconcileTokens: Record<string, number> =
    Object.create(null);
  private visibleProjectWindowIds: string[] = [];

  _init() {
    this.signedInListener = () => {
      void this.ensureRealtimeFeedForCurrentAccount();
    };
    this.signedOutListener = () => {
      this.closeRealtimeFeed();
      this.recentProjectMoveSummaries = Object.create(null);
      this.recentProjectMoveTransitionUntil = Object.create(null);
    };
    this.conatConnectedListener = () => {
      void this.ensureRealtimeFeedForCurrentAccount();
    };
    this.accountStoreReadyListener = () => {
      void this.ensureRealtimeFeedForCurrentAccount();
    };
    webapp_client.on("signed_in", this.signedInListener);
    webapp_client.on("signed_out", this.signedOutListener);
    webapp_client.conat_client.on("connected", this.conatConnectedListener);
    this.observeAccountStoreReady();
    void this.ensureRealtimeFeedForCurrentAccount();
  }

  public override destroy = (): void => {
    if (this.signedInListener != null) {
      webapp_client.removeListener?.("signed_in", this.signedInListener);
      this.signedInListener = undefined;
    }
    if (this.signedOutListener != null) {
      webapp_client.removeListener?.("signed_out", this.signedOutListener);
      this.signedOutListener = undefined;
    }
    if (this.conatConnectedListener != null) {
      webapp_client.conat_client.removeListener?.(
        "connected",
        this.conatConnectedListener,
      );
      this.conatConnectedListener = undefined;
    }
    if (this.accountStoreSubscription != null) {
      this.accountStoreSubscription();
      this.accountStoreSubscription = undefined;
    }
    if (
      this.accountStoreReadyListener != null &&
      this.observedAccountStore != null
    ) {
      this.observedAccountStore.removeListener?.(
        "is_ready",
        this.accountStoreReadyListener,
      );
      this.observedAccountStore = undefined;
      this.accountStoreReadyListener = undefined;
    }
    this.closeRealtimeFeed();
    Actions.prototype.destroy.call(this);
  };

  private hostInfoRequestScope = (): string => {
    const cn = webapp_client.conat_client.conat?.();
    return JSON.stringify([webapp_client.account_id, cn?.id, cn?.info?.user]);
  };

  private resolve_host_info = reuseInFlight(
    async (host_id: string, scope: string) => {
      const startedAt = Date.now();
      try {
        const info: HostConnectionInfo = await withTimeout(
          webapp_client.conat_client.hub.hosts.resolveHostConnection({
            host_id,
          }),
          ProjectsActions.HOST_INFO_RPC_TIMEOUT_MS,
        );
        if (this.hostInfoRequestScope() !== scope) {
          return;
        }
        // Other host lookups may have completed while this RPC was in flight.
        // Merge into the current map rather than replacing their results with
        // the snapshot from before this request started.
        const current = store.get("host_info") ?? Map<string, any>();
        const next = current.set(
          host_id,
          fromJS({ ...info, updated_at: Date.now() }),
        );
        this.setState({ host_info: next } as ProjectsState);
        delete this.recentHostInfoLookupFailureAt[host_id];
        return next.get(host_id);
      } catch (err) {
        if (this.hostInfoRequestScope() !== scope) return;
        const errString = `${err}`;
        const previousFailureAt = this.recentHostInfoLookupFailureAt[host_id];
        if (
          previousFailureAt == null ||
          startedAt - previousFailureAt >= ProjectsActions.HOST_INFO_TTL_MS
        ) {
          console.warn("ensure_host_info failed", {
            host_id,
            err: errString,
          });
        }
        this.recentHostInfoLookupFailureAt[host_id] = startedAt;
        return;
      }
    },
  );

  ensure_host_info = async (host_id?: string, force = false) => {
    if (!host_id) return;
    const hostInfo = store.get("host_info");
    const existing = hostInfo?.get(host_id);
    const now = Date.now();
    if (existing && !force) {
      const updatedAt = existing.get("updated_at");
      if (typeof updatedAt === "number") {
        if (now - updatedAt < ProjectsActions.HOST_INFO_TTL_MS) {
          return existing;
        }
      }
    }
    const previousFailureAt = this.recentHostInfoLookupFailureAt[host_id];
    if (
      !force &&
      previousFailureAt != null &&
      now - previousFailureAt < ProjectsActions.HOST_INFO_FAILURE_RETRY_MS
    ) {
      return;
    }
    // Force controls cache freshness, not in-flight identity. Once a lookup is
    // required, forced and ordinary callers for the same host share one RPC.
    return await this.resolve_host_info(host_id, this.hostInfoRequestScope());
  };

  private waitForAssignedHostRecovery = async ({
    host_id,
    hostInfo,
    project_id,
  }: {
    host_id: string;
    hostInfo: any;
    project_id: string;
  }): Promise<any> => {
    if (!isHostRecoveryTransient(hostInfo)) return hostInfo;
    const projectActions = redux.getProjectActions(project_id);
    projectActions?.setState({
      control_error: "",
      control_status: "Waiting for the project host to reconnect...",
    });
    const deadline = Date.now() + ProjectsActions.HOST_RECOVERY_WAIT_MS;
    let current = hostInfo;
    while (Date.now() < deadline) {
      await delay(ProjectsActions.HOST_RECOVERY_POLL_MS);
      current =
        (await this.ensure_host_info(host_id, true)) ??
        store.get("host_info")?.get(host_id) ??
        current;
      const state = evaluateHostOperational(current);
      if (state.state === "operational") {
        projectActions?.setState({ control_status: "" });
        return current;
      }
      if (!isHostRecoveryTransient(current)) {
        projectActions?.setState({ control_status: "" });
        return current;
      }
    }
    projectActions?.setState({ control_status: "" });
    return current;
  };
  private getProjectTable = async () => {
    const the_table = this.redux.getTable("projects");
    if (the_table == null) {
      return null;
    }
    const state = the_table._table.get_state();
    if (state == "closed") {
      return null;
    }
    if (state == "disconnected") {
      await once(the_table._table, "connected");
    }
    return the_table;
  };

  private getAccountId(): string | undefined {
    return this.redux.getStore("account")?.get("account_id");
  }

  private closeRealtimeFeed(): void {
    this.flushPendingProjectFeedChanges();
    this.realtimeFeedDiagnosticsCleanup?.();
    this.realtimeFeedDiagnosticsCleanup = undefined;
    if (this.realtimeFeed != null) {
      this.realtimeFeed.removeListener("change", this.handleRealtimeFeedChange);
      this.realtimeFeed.removeListener(
        "history-gap",
        this.handleRealtimeFeedHistoryGap,
      );
      this.realtimeFeed = undefined;
    }
    this.realtimeFeedAccountId = undefined;
  }

  private getProjectListWindowState(): any {
    return store.get("project_list_window");
  }

  private markProjectListWindowDirty(
    reason: ProjectListWindowDirtyReason,
  ): void {
    const current = this.getProjectListWindowState();
    const key = readMaybeImmutable(current, "key");
    if (typeof key !== "string" || !key) {
      return;
    }
    const project_ids = arrayFromMaybeImmutable(
      readMaybeImmutable(current, "project_ids"),
    );
    if (reason === "feed-upsert" && project_ids.length === 0) {
      try {
        void this.loadProjectListWindowForCurrentAccount({
          ...JSON.parse(key),
          force: true,
        });
        return;
      } catch {
        // Fall through to the normal dirty state if an old/corrupt key cannot
        // be parsed. The user still gets an explicit refresh affordance.
      }
    }
    const dirty_count = Number(readMaybeImmutable(current, "dirty_count") ?? 0);
    this.setState({
      project_list_window: {
        key,
        project_ids,
        loading: !!readMaybeImmutable(current, "loading"),
        ...(readMaybeImmutable(current, "loaded_at")
          ? { loaded_at: readMaybeImmutable(current, "loaded_at") }
          : {}),
        ...(readMaybeImmutable(current, "error")
          ? { error: readMaybeImmutable(current, "error") }
          : {}),
        dirty: true,
        dirty_reason: reason,
        dirty_count: Number.isFinite(dirty_count) ? dirty_count + 1 : 1,
        dirty_at: new Date(),
      },
    } as ProjectsState);
  }

  private shouldDirtyProjectListWindowForUpsert({
    row,
    currentProject,
  }: {
    row: AccountFeedProjectRow;
    currentProject: Map<string, any>;
  }): boolean {
    const current = this.getProjectListWindowState();
    const key = readMaybeImmutable(current, "key");
    if (typeof key !== "string" || !key) {
      return false;
    }
    const project_ids = arrayFromMaybeImmutable(
      readMaybeImmutable(current, "project_ids"),
    );
    if (!project_ids.includes(row.project_id) || currentProject.size === 0) {
      return true;
    }
    try {
      const parsed = JSON.parse(key);
      if (`${parsed?.search ?? ""}`.trim()) {
        return true;
      }
    } catch {
      return true;
    }
    const currentLastEdited = dateValueMs(currentProject.get("last_edited"));
    const incomingLastEdited = dateValueMs(row.last_edited);
    return (
      currentLastEdited != null &&
      incomingLastEdited != null &&
      currentLastEdited !== incomingLastEdited
    );
  }

  private handleRealtimeFeedChange = (
    event?: AccountFeedEvent,
    seq?: number,
  ): void => {
    recordProjectionFeedEvent({
      consumer: "projects",
      event,
      seq,
    });
    if (event == null) {
      return;
    }
    switch (event.type) {
      case "project.upsert":
        this.queueProjectFeedUpsert(event.project, event.ts);
        break;
      case "project.remove":
        this.queueProjectFeedRemove(event.project_id, event.ts);
        break;
      case "project.detail.invalidate":
        if (event.fields.includes("course")) {
          store.clearOpenAICache();
        }
        invalidateProjectFields({
          project_id: event.project_id,
          fields: event.fields,
        });
        break;
      case "lro.summary":
        this.noteProjectMoveSummary(event.summary, event.ts);
        break;
      default:
        break;
    }
  };

  private handleRealtimeFeedHistoryGap = (info?: any): void => {
    recordProjectionHistoryGap({
      consumer: "projects",
      info,
    });
    this.flushPendingProjectFeedChanges();
    this.markProjectListWindowDirty("history-gap");
    void this.refreshProjectsProjectionAfterHistoryGap();
  };

  private async refreshProjectsProjectionAfterHistoryGap(): Promise<void> {
    try {
      await this.repairProjectProjection({
        kind: "project-ids",
        project_ids: this.getOpenProjectIds(),
        reason: "history-gap",
      });
    } catch (err) {
      recordProjectionRepairFailure({
        consumer: "projects",
        reason: "history-gap",
        scope: "open-project-ids",
        error: err,
      });
      throw err;
    }
  }

  private scheduleProjectedProjectReconcile(
    project_id: string,
    reason: ProjectProjectionRepairReason = "write-ack",
  ): void {
    for (const delay of ProjectsActions.PROJECT_ROW_RECONCILE_DELAYS_MS) {
      const timer = setTimeout(() => {
        void this.repairProjectProjection({
          kind: "project-ids",
          project_ids: [project_id],
          reason,
        });
      }, delay);
      (timer as any).unref?.();
    }
  }

  private projectMetadataReconcileKey(
    project_id: string,
    field: "title" | "description",
  ): string {
    return `${project_id}:${field}`;
  }

  private nextProjectMetadataReconcileToken(
    project_id: string,
    field: "title" | "description",
  ): number {
    const key = this.projectMetadataReconcileKey(project_id, field);
    const token = (this.projectMetadataReconcileTokens[key] ?? 0) + 1;
    this.projectMetadataReconcileTokens[key] = token;
    return token;
  }

  private projectMetadataReconcileTokenIsCurrent({
    project_id,
    field,
    token,
  }: {
    project_id: string;
    field: "title" | "description";
    token: number;
  }): boolean {
    return (
      this.projectMetadataReconcileTokens[
        this.projectMetadataReconcileKey(project_id, field)
      ] === token
    );
  }

  private scheduleProjectedProjectMetadataReconcile({
    project_id,
    field,
    value,
    reason,
    token,
  }: {
    project_id: string;
    field: "title" | "description";
    value: string;
    reason: ProjectProjectionRepairReason;
    token: number;
  }): void {
    for (const delay of ProjectsActions.PROJECT_ROW_RECONCILE_DELAYS_MS) {
      const timer = setTimeout(() => {
        void (async () => {
          if (
            !this.projectMetadataReconcileTokenIsCurrent({
              project_id,
              field,
              token,
            })
          ) {
            return;
          }
          try {
            await this.repairProjectProjection({
              kind: "project-ids",
              project_ids: [project_id],
              reason,
            });
          } catch (err) {
            console.warn("project metadata projection repair failed", {
              project_id,
              field,
              err,
            });
            return;
          }
          if (
            !this.projectMetadataReconcileTokenIsCurrent({
              project_id,
              field,
              token,
            })
          ) {
            return;
          }
          if (store.getIn(["project_map", project_id, field]) !== value) {
            this.setProjectLocalScalarField(project_id, field, value);
          }
        })();
      }, delay);
      (timer as any).unref?.();
    }
  }

  private scheduleProjectLifecycleReconcile({
    project_id,
    optimisticState,
    reason,
  }: {
    project_id: string;
    optimisticState: string;
    reason: string;
  }): void {
    const token = (this.projectLifecycleReconcileTokens[project_id] ?? 0) + 1;
    this.projectLifecycleReconcileTokens[project_id] = token;
    const run = async (index: number): Promise<void> => {
      if (this.projectLifecycleReconcileTokens[project_id] !== token) {
        return;
      }
      const currentState = store.getIn([
        "project_map",
        project_id,
        "state",
        "state",
      ]);
      if (currentState !== optimisticState) {
        delete this.projectLifecycleReconcileTokens[project_id];
        return;
      }
      await this.repairProjectProjection({
        kind: "project-ids",
        project_ids: [project_id],
        reason: "project-start",
      });
      if (this.projectLifecycleReconcileTokens[project_id] !== token) {
        return;
      }
      const nextState = store.getIn([
        "project_map",
        project_id,
        "state",
        "state",
      ]);
      if (nextState !== optimisticState) {
        delete this.projectLifecycleReconcileTokens[project_id];
        return;
      }
      const delay =
        ProjectsActions.PROJECT_LIFECYCLE_RECONCILE_DELAYS_MS[index];
      if (delay == null) {
        delete this.projectLifecycleReconcileTokens[project_id];
        console.warn("project lifecycle projection did not converge", {
          project_id,
          optimisticState,
          reason,
        });
        return;
      }
      const timer = setTimeout(() => {
        void run(index + 1);
      }, delay);
      (timer as any).unref?.();
    };
    const initialDelay =
      ProjectsActions.PROJECT_LIFECYCLE_RECONCILE_DELAYS_MS[0];
    const timer = setTimeout(() => {
      void run(1);
    }, initialDelay);
    (timer as any).unref?.();
  }

  private observeAccountStoreReady(): void {
    const onReady = this.accountStoreReadyListener;
    if (onReady == null) {
      return;
    }

    const attachStore = (
      store = this.redux.getStore(
        "account",
      ) as typeof this.observedAccountStore,
    ): void => {
      if (store === this.observedAccountStore) {
        return;
      }
      this.observedAccountStore?.removeListener?.("is_ready", onReady);
      this.observedAccountStore = store;
      store?.on?.("is_ready", onReady);
      if (store?.get?.("is_ready")) {
        onReady();
      }
    };

    attachStore();
    const subscribe = this.redux.reduxStore?.subscribe?.bind(
      this.redux.reduxStore,
    );
    this.accountStoreSubscription = subscribe?.(() => {
      attachStore();
    });
  }

  public async ensureRealtimeFeedForCurrentAccount(): Promise<void> {
    if (!webapp_client.is_signed_in()) {
      this.closeRealtimeFeed();
      return;
    }
    const account_id = this.getAccountId();
    if (account_id == null) {
      return;
    }
    if (
      this.realtimeFeed != null &&
      this.realtimeFeedAccountId === account_id &&
      !this.realtimeFeed.isClosed()
    ) {
      return;
    }
    this.closeRealtimeFeed();
    try {
      const feed = await getSharedAccountDStream<AccountFeedEvent>({
        account_id,
        name: accountFeedStreamName(),
        ephemeral: true,
        maxListeners: 100,
      });
      feed.on("change", this.handleRealtimeFeedChange);
      feed.on("history-gap", this.handleRealtimeFeedHistoryGap);
      this.realtimeFeedDiagnosticsCleanup = attachProjectionFeedDiagnostics({
        consumer: "projects",
        account_id,
        stream_name: accountFeedStreamName(),
        stream: feed,
      });
      this.realtimeFeed = feed;
      this.realtimeFeedAccountId = account_id;
    } catch (err) {
      console.warn("project realtime feed error", err);
    }
    await this.loadProjectedProjectsForCurrentAccount(account_id);
  }

  private getOpenProjectIds(): string[] {
    const openProjects = store.get("open_projects");
    if (openProjects == null) return [];
    const values =
      typeof openProjects.toArray === "function"
        ? openProjects.toArray()
        : Array.isArray(openProjects)
          ? openProjects
          : [];
    return values.filter(
      (project_id): project_id is string =>
        typeof project_id === "string" && project_id.length > 0,
    );
  }

  public setVisibleProjectWindowForRepair(project_ids: string[]): void {
    this.visibleProjectWindowIds = Array.from(
      new globalThis.Set(
        project_ids.filter(
          (project_id): project_id is string =>
            typeof project_id === "string" && project_id.length > 0,
        ),
      ),
    );
  }

  private mergeProjectedProjectIndexRow({
    project_map,
    row,
    account_id,
    markProjectionOnlyForNewRows,
  }: {
    project_map: Map<string, any>;
    row: ProjectIndexBootstrapRow;
    account_id: string;
    markProjectionOnlyForNewRows: boolean;
  }): Map<string, any> {
    const hadProject = project_map.has(row.project_id);
    const currentProject =
      project_map.get(row.project_id) ?? Map<string, any>();
    const currentHostId = currentProject.get("host_id");
    const projectedRecord = buildProjectRecordFromProjectIndexRow({
      row,
      account_id,
    });
    let nextProject = currentProject
      .mergeDeep(projectedRecord)
      .set("labels", projectedRecord.get("labels"));
    if (
      typeof currentHostId === "string" &&
      currentHostId &&
      this.shouldPreserveLocalHostIdAfterMove({
        project_id: row.project_id,
        current_host_id: currentHostId,
        incoming_host_id:
          typeof row.host_id === "string" && row.host_id
            ? row.host_id
            : undefined,
        incoming_updated_at: row.updated_at ?? row.sort_key,
      })
    ) {
      nextProject = nextProject.set("host_id", currentHostId);
    }
    if (
      this.shouldPreserveNewerLocalState({
        project_id: row.project_id,
        currentProject,
        incomingState: row.state_summary ?? undefined,
      })
    ) {
      nextProject = nextProject.set("state", currentProject.get("state"));
    }
    if (
      this.shouldPreserveNewerLocalLastEdited({
        currentProject,
        incomingLastEdited: row.last_edited ?? undefined,
      })
    ) {
      nextProject = nextProject.set(
        "last_edited",
        currentProject.get("last_edited"),
      );
    }
    if (
      this.shouldPreserveNewerLocalLastBackup({
        currentProject,
        incomingLastBackup: row.last_backup ?? undefined,
      })
    ) {
      nextProject = nextProject.set(
        "last_backup",
        currentProject.get("last_backup"),
      );
    }
    nextProject = this.mergeNewerLocalLastActive(currentProject, nextProject);
    if (
      currentProject.get(PROJECTION_ONLY_FIELD) === true ||
      (markProjectionOnlyForNewRows && !hadProject)
    ) {
      nextProject = nextProject.set(PROJECTION_ONLY_FIELD, true);
    } else {
      nextProject = nextProject.delete(PROJECTION_ONLY_FIELD);
    }
    this.releaseRoutingIfCurrentAccountRegainedMembership({
      project_id: row.project_id,
      currentProject,
      nextProject,
    });
    return project_map.set(row.project_id, nextProject);
  }

  public async repairProjectProjection(
    request: ProjectProjectionRepairRequest,
  ): Promise<void> {
    switch (request.kind) {
      case "project-ids": {
        const project_ids = Array.from(new globalThis.Set(request.project_ids));
        recordProjectionRepair({
          consumer: "projects",
          reason: request.reason,
          scope: {
            kind: "project-ids",
            project_ids,
          },
        });
        await Promise.all(
          project_ids.map((project_id) =>
            this.loadProjectedProjectForCurrentAccount(
              project_id,
              request.reason,
            ),
          ),
        );
        return;
      }
      case "visible-window": {
        const project_ids = Array.from(
          new globalThis.Set(
            request.project_ids ?? this.visibleProjectWindowIds,
          ),
        );
        recordProjectionRepair({
          consumer: "projects",
          reason: request.reason,
          scope: {
            kind: "visible-window",
            project_ids,
          },
        });
        await Promise.all(
          project_ids.map((project_id) =>
            this.loadProjectedProjectForCurrentAccount(
              project_id,
              request.reason,
            ),
          ),
        );
        return;
      }
    }
  }

  private loadProjectedProjectsForCurrentAccount = reuseInFlight(
    async (account_id?: string): Promise<void> => {
      if (!account_id || !webapp_client.is_signed_in()) {
        return;
      }
      recordProjectionRepair({
        consumer: "projects",
        reason: "bootstrap",
        scope: {
          table: "account_project_index",
          limit: PROJECTED_PROJECT_BOOTSTRAP_LIMIT,
        },
      });
      let resp: any;
      try {
        resp = await webapp_client.async_query({
          query: {
            account_project_index: [
              {
                account_id,
                project_id: null,
                owning_bay_id: null,
                host_id: null,
                rootfs_image_id: null,
                title: null,
                description: null,
                theme: null,
                labels: null,
                users_summary: null,
                state_summary: null,
                last_edited: null,
                last_backup: null,
                last_activity_at: null,
                sort_key: null,
                updated_at: null,
                is_hidden: null,
                deletion_protection: null,
              },
            ],
          },
          options: [{ limit: PROJECTED_PROJECT_BOOTSTRAP_LIMIT }],
        });
      } catch (err) {
        recordProjectionRepairFailure({
          consumer: "projects",
          reason: "bootstrap",
          scope: {
            table: "account_project_index",
            limit: PROJECTED_PROJECT_BOOTSTRAP_LIMIT,
          },
          error: err,
        });
        console.warn("project projected bootstrap failed", err);
        return;
      }
      const rows = resp?.query?.account_project_index;
      if (!Array.isArray(rows)) {
        return;
      }
      let project_map = store.get("project_map") ?? Map<string, any>();
      let changed = false;
      const seenProjectedIds = new globalThis.Set<string>();
      const hiddenProjectedIds = new globalThis.Set<string>();
      const projectsToClose: string[] = [];
      for (const row of rows as ProjectIndexBootstrapRow[]) {
        if (!row?.project_id) {
          continue;
        }
        if (row.is_hidden === true) {
          hiddenProjectedIds.add(row.project_id);
          continue;
        }
        seenProjectedIds.add(row.project_id);
        project_map = this.mergeProjectedProjectIndexRow({
          project_map,
          row,
          account_id,
          markProjectionOnlyForNewRows: true,
        });
        changed = true;
      }
      for (const project_id of hiddenProjectedIds) {
        const project = project_map.get(project_id);
        if (project?.get(PROJECTION_ONLY_FIELD) !== true) {
          continue;
        }
        if (this.shouldRetainOpenProjectDuringMoveTransition(project_id)) {
          continue;
        }
        project_map = project_map.delete(project_id);
        changed = true;
        if (this.isProjectOpen(project_id)) {
          projectsToClose.push(project_id);
        }
      }
      if (rows.length < PROJECTED_PROJECT_BOOTSTRAP_LIMIT) {
        for (const [project_id, project] of project_map) {
          if (
            project.get(PROJECTION_ONLY_FIELD) === true &&
            !seenProjectedIds.has(project_id)
          ) {
            if (this.shouldRetainOpenProjectDuringMoveTransition(project_id)) {
              continue;
            }
            project_map = project_map.delete(project_id);
            changed = true;
            if (this.isProjectOpen(project_id)) {
              projectsToClose.push(project_id);
            }
          }
        }
      }
      if (rows.length === 0) {
        if (changed) {
          this.setState({ project_map } as ProjectsState);
        }
        for (const project_id of projectsToClose) {
          this.set_project_closed(project_id);
        }
        return;
      }
      if (changed) {
        this.setState({ project_map } as ProjectsState);
      }
      for (const project_id of projectsToClose) {
        this.set_project_closed(project_id);
      }
    },
  );

  private loadProjectedProjectForCurrentAccount = reuseInFlight(
    async (
      project_id: string,
      reason: ProjectProjectionRepairReason = "row-reconcile",
    ): Promise<void> => {
      const account_id = this.getAccountId();
      if (!account_id || !project_id || !webapp_client.is_signed_in()) {
        return;
      }
      recordProjectionRepair({
        consumer: "projects",
        reason,
        scope: { table: "account_project_index", project_id },
      });
      let resp: any;
      try {
        resp = await webapp_client.async_query({
          query: {
            account_project_index: [
              {
                account_id,
                project_id,
                owning_bay_id: null,
                host_id: null,
                rootfs_image_id: null,
                title: null,
                description: null,
                theme: null,
                labels: null,
                users_summary: null,
                state_summary: null,
                last_edited: null,
                last_backup: null,
                last_activity_at: null,
                sort_key: null,
                updated_at: null,
                is_hidden: null,
                deletion_protection: null,
              },
            ],
          },
          options: [{ limit: 1 }],
        });
      } catch (err) {
        recordProjectionRepairFailure({
          consumer: "projects",
          reason,
          scope: { table: "account_project_index", project_id },
          error: err,
        });
        console.warn("project projected row reconcile failed", {
          project_id,
          err,
        });
        return;
      }
      const row = resp?.query?.account_project_index?.[0] as
        | ProjectIndexBootstrapRow
        | undefined;
      if (row?.project_id !== project_id) {
        return;
      }

      let project_map = store.get("project_map") ?? Map<string, any>();
      if (row.is_hidden === true && !project_map.has(project_id)) {
        return;
      }
      project_map = this.mergeProjectedProjectIndexRow({
        project_map,
        row,
        account_id,
        markProjectionOnlyForNewRows: false,
      });
      this.setState({ project_map } as ProjectsState);
    },
  );

  public async loadProjectListWindowForCurrentAccount({
    limit = 200,
    offset = 0,
    hidden = false,
    search,
    sort = "last_edited",
    force = false,
  }: {
    limit?: number;
    offset?: number;
    hidden?: boolean;
    search?: string;
    sort?: AccountProjectListWindowSort;
    force?: boolean;
  } = {}): Promise<void> {
    const account_id = this.getAccountId();
    if (!account_id || !webapp_client.is_signed_in()) {
      return;
    }
    const normalizedSearch = `${search ?? ""}`.trim();
    const key = JSON.stringify({
      limit,
      offset,
      hidden,
      search: normalizedSearch,
      sort,
    });
    const previousWindow = store.get("project_list_window");
    if (
      !force &&
      readMaybeImmutable(previousWindow, "key") === key &&
      readMaybeImmutable(previousWindow, "dirty")
    ) {
      return;
    }
    const previousProjectIds =
      readMaybeImmutable(previousWindow, "project_ids") ?? [];
    this.setState({
      project_list_window: {
        key,
        project_ids: previousProjectIds,
        loading: true,
        dirty: !!readMaybeImmutable(previousWindow, "dirty"),
        ...(readMaybeImmutable(previousWindow, "dirty_reason")
          ? { dirty_reason: readMaybeImmutable(previousWindow, "dirty_reason") }
          : {}),
        ...(readMaybeImmutable(previousWindow, "dirty_count") != null
          ? { dirty_count: readMaybeImmutable(previousWindow, "dirty_count") }
          : {}),
        ...(readMaybeImmutable(previousWindow, "dirty_at")
          ? { dirty_at: readMaybeImmutable(previousWindow, "dirty_at") }
          : {}),
      },
    } as ProjectsState);

    let rows: AccountProjectListWindowRow[];
    try {
      rows =
        await webapp_client.conat_client.hub.projects.listAccountProjectWindow({
          limit,
          offset,
          hidden,
          search: normalizedSearch || undefined,
          sort,
        });
    } catch (err) {
      this.setState({
        project_list_window: {
          key,
          project_ids: previousProjectIds,
          loading: false,
          error: `${err}`,
          dirty: !!readMaybeImmutable(previousWindow, "dirty"),
          ...(readMaybeImmutable(previousWindow, "dirty_reason")
            ? {
                dirty_reason: readMaybeImmutable(
                  previousWindow,
                  "dirty_reason",
                ),
              }
            : {}),
          ...(readMaybeImmutable(previousWindow, "dirty_count") != null
            ? { dirty_count: readMaybeImmutable(previousWindow, "dirty_count") }
            : {}),
          ...(readMaybeImmutable(previousWindow, "dirty_at")
            ? { dirty_at: readMaybeImmutable(previousWindow, "dirty_at") }
            : {}),
        },
      } as ProjectsState);
      recordProjectionRepairFailure({
        consumer: "projects",
        reason: "visible-window",
        scope: {
          table: "account_project_index",
          window: { limit, offset, hidden, search: normalizedSearch, sort },
        },
        error: err,
      });
      return;
    }

    let project_map = store.get("project_map") ?? Map<string, any>();
    const project_ids: string[] = [];
    for (const row of rows as ProjectIndexBootstrapRow[]) {
      if (
        !row?.project_id ||
        (hidden ? row.is_hidden !== true : row.is_hidden === true)
      ) {
        continue;
      }
      project_ids.push(row.project_id);
      project_map = this.mergeProjectedProjectIndexRow({
        project_map,
        row,
        account_id,
        markProjectionOnlyForNewRows: true,
      });
    }
    this.setState({
      project_map,
      project_list_window: {
        key,
        project_ids,
        loading: false,
        dirty: false,
        dirty_count: 0,
        loaded_at: new Date(),
      },
    } as ProjectsState);
  }

  private async projectedProjectMetadataMatches({
    project_id,
    field,
    value,
  }: {
    project_id: string;
    field: "title" | "description" | "theme";
    value: string | ProjectTheme | null;
  }): Promise<boolean> {
    const account_id = this.getAccountId();
    if (!account_id || !project_id || !webapp_client.is_signed_in()) {
      return false;
    }
    let resp: any;
    try {
      resp = await webapp_client.async_query({
        query: {
          account_project_index: [
            {
              account_id,
              project_id,
              title: null,
              description: null,
              theme: null,
            },
          ],
        },
        options: [{ limit: 1 }],
      });
    } catch (err) {
      console.warn("project metadata projection check failed", {
        project_id,
        field,
        err,
      });
      return false;
    }
    const row = resp?.query?.account_project_index?.[0];
    if (field === "theme") {
      return isEqual(
        normalizeProjectThemeForWrite(row?.theme),
        normalizeProjectThemeForWrite(value as ProjectTheme | null),
      );
    }
    return row?.[field] === value;
  }

  private async projectedProjectUserMatches({
    project_id,
    target_account_id,
    expected,
  }: {
    project_id: string;
    target_account_id: string;
    expected: {
      group: "collaborator" | "viewer";
      read_policy?: ProjectViewerReadPolicy | null;
    } | null;
  }): Promise<boolean> {
    const account_id = this.getAccountId();
    if (!account_id || !project_id || !webapp_client.is_signed_in()) {
      return false;
    }
    let resp: any;
    try {
      resp = await webapp_client.async_query({
        query: {
          account_project_index: [
            {
              account_id,
              project_id,
              users_summary: null,
            },
          ],
        },
        options: [{ limit: 1 }],
      });
    } catch (err) {
      console.warn("project user projection check failed", {
        project_id,
        target_account_id,
        err,
      });
      return false;
    }
    const projectedUser =
      resp?.query?.account_project_index?.[0]?.users_summary?.[
        target_account_id.toLowerCase() // as in the database
      ];
    if (expected == null) {
      return projectedUser == null;
    }
    if (projectedUser?.group !== expected.group) {
      return false;
    }
    if (expected.group !== "viewer") {
      return true;
    }
    return isEqual(
      projectedUser?.read_policy ?? DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
      expected.read_policy ?? DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    );
  }

  private async projectedProjectStateMatches({
    project_id,
    states,
  }: {
    project_id: string;
    states: string[];
  }): Promise<boolean> {
    const account_id = this.getAccountId();
    if (!account_id || !project_id || !webapp_client.is_signed_in()) {
      return false;
    }
    let resp: any;
    try {
      resp = await webapp_client.async_query({
        query: {
          account_project_index: [
            {
              account_id,
              project_id,
              state_summary: null,
            },
          ],
        },
        options: [{ limit: 1 }],
      });
    } catch (err) {
      console.warn("project state projection check failed", {
        project_id,
        states,
        err,
      });
      return false;
    }
    const projectedState =
      resp?.query?.account_project_index?.[0]?.state_summary?.state;
    return states.includes(projectedState);
  }

  private async projectedProjectStopMatches({
    project_id,
    requestedAtMs,
  }: {
    project_id: string;
    requestedAtMs: number;
  }): Promise<boolean> {
    const account_id = this.getAccountId();
    if (!account_id || !project_id || !webapp_client.is_signed_in()) {
      return false;
    }
    let resp: any;
    try {
      resp = await webapp_client.async_query({
        query: {
          account_project_index: [
            {
              account_id,
              project_id,
              state_summary: null,
              updated_at: null,
            },
          ],
        },
        options: [{ limit: 1 }],
      });
    } catch (err) {
      console.warn("project stop projection check failed", {
        project_id,
        err,
      });
      return false;
    }
    const row = resp?.query?.account_project_index?.[0];
    const stateSummary = row?.state_summary;
    const projectedState = stateSummary?.state;
    if (projectedState === "opened" || projectedState === "stopped") {
      return true;
    }
    const projectedMs =
      stateTimeMs(stateSummary) ?? dateValueMs(row?.updated_at);
    const isFreshTransition =
      projectedMs != null && projectedMs >= requestedAtMs - 1000;
    return (
      isFreshTransition &&
      (projectedState === "starting" || projectedState === "running")
    );
  }

  private async projectedProjectHostMatches({
    project_id,
    host_id,
  }: {
    project_id: string;
    host_id: string;
  }): Promise<boolean> {
    const account_id = this.getAccountId();
    if (!account_id || !project_id || !webapp_client.is_signed_in()) {
      return false;
    }
    let resp: any;
    try {
      resp = await webapp_client.async_query({
        query: {
          account_project_index: [
            {
              account_id,
              project_id,
              host_id: null,
            },
          ],
        },
        options: [{ limit: 1 }],
      });
    } catch (err) {
      console.warn("project host projection check failed", {
        project_id,
        host_id,
        err,
      });
      return false;
    }
    return resp?.query?.account_project_index?.[0]?.host_id === host_id;
  }

  private async ackProjectedProjectHostAfterMove({
    project_id,
    host_id,
  }: {
    project_id: string;
    host_id: string;
  }): Promise<void> {
    await writeAndWaitForProjection({
      consumer: "projects",
      id: `project:${project_id}:move:${host_id}`,
      name: "project.move",
      write: async () => undefined,
      matchesProjection: () =>
        this.projectedProjectHostMatches({
          project_id,
          host_id,
        }),
      repair: () =>
        this.repairProjectProjection({
          kind: "project-ids",
          project_ids: [project_id],
          reason: "project-move",
        }),
    });
  }

  private shouldPreserveLocalHostIdAfterMove({
    project_id,
    current_host_id,
    incoming_host_id,
    incoming_updated_at,
  }: {
    project_id: string;
    current_host_id?: string;
    incoming_host_id?: string;
    incoming_updated_at?: number | string | Date | null;
  }): boolean {
    if (
      !current_host_id ||
      !incoming_host_id ||
      current_host_id === incoming_host_id
    ) {
      return false;
    }
    const projectStore = this.getExistingProjectStore(project_id);
    const moveLro = projectStore?.get?.("move_lro");
    if (!moveLro) {
      return false;
    }
    const moveTimestamp =
      readMaybeImmutableIn(moveLro, ["summary", "updated_at"]) ??
      readMaybeImmutableIn(moveLro, ["summary", "started_at"]) ??
      readMaybeImmutableIn(moveLro, ["summary", "created_at"]) ??
      readMaybeImmutable(moveLro, "updated_at") ??
      readMaybeImmutableIn(moveLro, ["last_event", "ts"]);
    const moveMs =
      typeof moveTimestamp === "number"
        ? moveTimestamp
        : new Date(`${moveTimestamp ?? ""}`).getTime();
    if (!Number.isFinite(moveMs)) {
      return false;
    }
    const incomingMs =
      typeof incoming_updated_at === "number"
        ? incoming_updated_at
        : new Date(`${incoming_updated_at ?? ""}`).getTime();
    if (!Number.isFinite(incomingMs)) {
      return true;
    }
    return incomingMs < moveMs;
  }

  private shouldPreserveNewerLocalState({
    project_id,
    currentProject,
    incomingState,
  }: {
    project_id: string;
    currentProject: Map<string, any>;
    incomingState?: Record<string, any> | null;
  }): boolean {
    if (incomingState == null) {
      return false;
    }
    const currentState = currentProject.get("state");
    if (currentState == null) {
      return false;
    }
    const currentStateName = readMaybeImmutable(currentState, "state");
    const incomingStateName = readMaybeImmutable(incomingState, "state");
    if (currentStateName === "starting" && incomingStateName === "running") {
      return false;
    }
    if (
      currentStateName === "starting" &&
      readMaybeImmutable(currentState, "source") === "optimistic"
    ) {
      const startStatus = this.getProjectStartLroStatus(project_id);
      if (startStatus != null) {
        if (startStatus === "queued" || startStatus === "running") {
          return true;
        }
        if (startStatus !== "succeeded") {
          return false;
        }
      }
      const currentMs = stateTimeMs(currentState);
      if (
        currentMs != null &&
        Date.now() - currentMs >
          ProjectsActions.OPTIMISTIC_PROJECT_STATE_MAX_PRESERVE_MS
      ) {
        return false;
      }
    }
    if (currentStateName === "stopping" && incomingStateName === "opened") {
      return false;
    }
    const currentMs = stateTimeMs(currentState);
    if (currentMs == null) {
      return false;
    }
    const incomingMs = stateTimeMs(incomingState);
    return incomingMs == null || incomingMs < currentMs;
  }

  private getProjectStartLroStatus(project_id: string): string | undefined {
    const startLro =
      this.getExistingProjectStore(project_id)?.get?.("start_lro");
    const status =
      readMaybeImmutableIn(startLro, ["summary", "status"]) ??
      readMaybeImmutable(startLro, "status");
    return typeof status === "string" ? status : undefined;
  }

  private shouldPreserveNewerLocalLastEdited({
    currentProject,
    incomingLastEdited,
  }: {
    currentProject: Map<string, any>;
    incomingLastEdited?: string | Date | null;
  }): boolean {
    const currentMs = dateValueMs(currentProject.get("last_edited"));
    if (currentMs == null) {
      return false;
    }
    const incomingMs = dateValueMs(incomingLastEdited);
    return incomingMs == null || incomingMs < currentMs;
  }

  private shouldPreserveNewerLocalLastBackup({
    currentProject,
    incomingLastBackup,
  }: {
    currentProject: Map<string, any>;
    incomingLastBackup?: string | Date | null;
  }): boolean {
    const currentMs = dateValueMs(currentProject.get("last_backup"));
    if (currentMs == null) {
      return false;
    }
    const incomingMs = dateValueMs(incomingLastBackup);
    return incomingMs == null || incomingMs < currentMs;
  }

  private mergeNewerLocalLastActive(
    currentProject: Map<string, any>,
    nextProject: Map<string, any>,
  ): Map<string, any> {
    const merged = preserveNewerLastActive(
      currentProject.get("last_active"),
      nextProject.get("last_active"),
    );
    return merged != null
      ? nextProject.set("last_active", merged)
      : nextProject;
  }

  private mergeLocalProjectUsers(
    currentProject: Map<string, any>,
    nextProject: Map<string, any>,
  ): Map<string, any> {
    const currentUsers = currentProject.get("users");
    const nextUsers = nextProject.get("users");
    if (currentUsers == null || nextUsers == null) {
      return nextProject;
    }
    let mergedUsers = nextUsers;
    for (const [account_id, nextUser] of nextUsers) {
      const currentUser = currentUsers.get(account_id);
      if (currentUser == null) {
        continue;
      }
      mergedUsers = mergedUsers.set(
        account_id,
        currentUser.mergeDeep(nextUser),
      );
    }
    return nextProject.set("users", mergedUsers);
  }

  private mergeProjectFeedRow(
    currentProject: Map<string, any>,
    row: AccountFeedProjectRow,
  ): Map<string, any> {
    const incomingProject = buildProjectRecordFromFeedRow(row);
    // Realtime feed rows contain authoritative maps for users and labels.  Do
    // not deep-merge them, since removed collaborators/previous owners or
    // unset labels must disappear immediately without requiring a browser
    // refresh.
    return currentProject
      .mergeDeep(incomingProject)
      .set("users", incomingProject.get("users"))
      .set("labels", incomingProject.get("labels"));
  }

  private releaseRoutingIfCurrentAccountRegainedMembership({
    project_id,
    currentProject,
    nextProject,
  }: {
    project_id: string;
    currentProject: Map<string, any>;
    nextProject: Map<string, any>;
  }): void {
    const account_id = this.getAccountId();
    if (!account_id) {
      return;
    }
    const currentUsers = currentProject.get("users");
    if (
      currentUsers != null &&
      currentProject.getIn(["users", account_id]) == null &&
      nextProject.getIn(["users", account_id]) != null
    ) {
      webapp_client.conat_client.releaseProjectHostRouting({ project_id });
    }
  }

  private queueProjectFeedUpsert(
    row: AccountFeedProjectRow,
    updated_at?: number,
  ): void {
    const existing = this.pendingProjectFeedUpserts[row.project_id];
    const existingMs = eventTimeMs(existing?.updated_at);
    const incomingMs = eventTimeMs(updated_at);
    const pendingRemovalMs = eventTimeMs(
      this.pendingProjectFeedRemovals[row.project_id],
    );
    if (
      existing != null &&
      existingMs != null &&
      incomingMs != null &&
      existingMs > incomingMs
    ) {
      return;
    }
    if (
      pendingRemovalMs != null &&
      incomingMs != null &&
      pendingRemovalMs > incomingMs
    ) {
      return;
    }
    this.pendingProjectFeedUpserts[row.project_id] = {
      row,
      source_host_id:
        existing?.source_host_id ??
        (store.get("project_map")?.get(row.project_id)?.get("host_id") as
          | string
          | undefined) ??
        undefined,
      updated_at,
    };
    delete this.pendingProjectFeedRemovals[row.project_id];
    this.scheduleProjectFeedFlush();
  }

  private queueProjectFeedRemove(
    project_id: string,
    updated_at?: number,
  ): void {
    const pendingUpsert = this.pendingProjectFeedUpserts[project_id];
    const pendingUpsertMs = eventTimeMs(pendingUpsert?.updated_at);
    const incomingMs = eventTimeMs(updated_at);
    if (
      pendingUpsert != null &&
      pendingUpsertMs != null &&
      incomingMs != null &&
      pendingUpsertMs > incomingMs
    ) {
      return;
    }
    const existingRemovalMs = eventTimeMs(
      this.pendingProjectFeedRemovals[project_id],
    );
    if (
      existingRemovalMs != null &&
      incomingMs != null &&
      existingRemovalMs > incomingMs
    ) {
      return;
    }
    delete this.pendingProjectFeedUpserts[project_id];
    this.pendingProjectFeedRemovals[project_id] = updated_at;
    this.scheduleProjectFeedFlush();
  }

  private scheduleProjectFeedFlush(): void {
    if (this.realtimeFeedFlushTimer != null) {
      return;
    }
    this.realtimeFeedFlushTimer = setTimeout(() => {
      this.realtimeFeedFlushTimer = undefined;
      this.flushPendingProjectFeedChanges();
    }, ProjectsActions.REALTIME_FEED_BATCH_MS);
  }

  private flushPendingProjectFeedChanges(): void {
    if (this.realtimeFeedFlushTimer != null) {
      clearTimeout(this.realtimeFeedFlushTimer);
      this.realtimeFeedFlushTimer = undefined;
    }
    const pendingUpserts = Object.values(this.pendingProjectFeedUpserts);
    const pendingRemovals = Object.keys(this.pendingProjectFeedRemovals);
    this.pendingProjectFeedUpserts = Object.create(null);
    this.pendingProjectFeedRemovals = Object.create(null);
    if (pendingUpserts.length === 0 && pendingRemovals.length === 0) {
      return;
    }

    let project_map = store.get("project_map") ?? Map<string, any>();
    let changed = false;
    const hostChanges: Array<{
      project_id: string;
      source_host_id?: string;
      dest_host_id?: string;
    }> = [];
    const projectsToClose: string[] = [];

    for (const { row, source_host_id, updated_at } of pendingUpserts) {
      const incoming_host_id =
        typeof row.host_id === "string" && row.host_id
          ? row.host_id
          : undefined;
      const currentProject =
        project_map.get(row.project_id) ?? Map<string, any>();
      if (
        this.shouldDirtyProjectListWindowForUpsert({
          row,
          currentProject,
        })
      ) {
        this.markProjectListWindowDirty("feed-upsert");
      }
      let nextProject = this.mergeProjectFeedRow(currentProject, row);
      if (
        typeof source_host_id === "string" &&
        source_host_id &&
        this.shouldPreserveLocalHostIdAfterMove({
          project_id: row.project_id,
          current_host_id: source_host_id,
          incoming_host_id,
          incoming_updated_at: updated_at,
        })
      ) {
        nextProject = nextProject.set("host_id", source_host_id);
      }
      const preserveNewerLocalState = this.shouldPreserveNewerLocalState({
        project_id: row.project_id,
        currentProject,
        incomingState: row.state ?? undefined,
      });
      if (preserveNewerLocalState) {
        nextProject = nextProject.set("state", currentProject.get("state"));
      }
      if (
        this.shouldPreserveNewerLocalLastEdited({
          currentProject,
          incomingLastEdited: row.last_edited ?? undefined,
        })
      ) {
        nextProject = nextProject.set(
          "last_edited",
          currentProject.get("last_edited"),
        );
      }
      if (
        this.shouldPreserveNewerLocalLastBackup({
          currentProject,
          incomingLastBackup: row.last_backup ?? undefined,
        })
      ) {
        nextProject = nextProject.set(
          "last_backup",
          currentProject.get("last_backup"),
        );
      }
      nextProject = this.mergeNewerLocalLastActive(currentProject, nextProject);
      this.releaseRoutingIfCurrentAccountRegainedMembership({
        project_id: row.project_id,
        currentProject,
        nextProject,
      });
      project_map = project_map.set(row.project_id, nextProject);
      changed = true;
      hostChanges.push({
        project_id: row.project_id,
        source_host_id,
        dest_host_id:
          (nextProject.get("host_id") as string | undefined) ?? undefined,
      });
    }

    for (const project_id of pendingRemovals) {
      this.markProjectListWindowDirty("feed-remove");
      if (!project_map.has(project_id)) {
        continue;
      }
      if (this.shouldRetainOpenProjectDuringMoveTransition(project_id)) {
        continue;
      }
      project_map = project_map.delete(project_id);
      changed = true;
      if (this.isProjectOpen(project_id)) {
        projectsToClose.push(project_id);
      }
    }

    if (changed) {
      this.setState({ project_map } as ProjectsState);
    }
    for (const change of hostChanges) {
      this.handleOpenProjectHostChange(change);
    }
    for (const project_id of projectsToClose) {
      this.set_project_closed(project_id);
    }
  }

  private upsertProjectMapFromRow(row: AccountFeedProjectRow): void {
    const currentProject =
      store.get("project_map")?.get(row.project_id) ?? Map<string, any>();
    let nextProject = this.mergeProjectFeedRow(currentProject, row);
    if (
      this.shouldPreserveNewerLocalState({
        project_id: row.project_id,
        currentProject,
        incomingState: row.state ?? undefined,
      })
    ) {
      nextProject = nextProject.set("state", currentProject.get("state"));
    }
    if (
      this.shouldPreserveNewerLocalLastEdited({
        currentProject,
        incomingLastEdited: row.last_edited ?? undefined,
      })
    ) {
      nextProject = nextProject.set(
        "last_edited",
        currentProject.get("last_edited"),
      );
    }
    if (
      this.shouldPreserveNewerLocalLastBackup({
        currentProject,
        incomingLastBackup: row.last_backup ?? undefined,
      })
    ) {
      nextProject = nextProject.set(
        "last_backup",
        currentProject.get("last_backup"),
      );
    }
    nextProject = this.mergeNewerLocalLastActive(currentProject, nextProject);
    this.releaseRoutingIfCurrentAccountRegainedMembership({
      project_id: row.project_id,
      currentProject,
      nextProject,
    });
    const project_map = (store.get("project_map") ?? Map<string, any>()).set(
      row.project_id,
      nextProject,
    );
    this.setState({ project_map } as ProjectsState);
  }

  public applyProjectsTableSnapshot(
    snapshot: Map<string, any> | undefined,
    opts?: {
      mergeIntoExisting?: boolean;
      removeMissingProjectIds?: string[];
    },
  ): void {
    const incomingProjectMap = snapshot ?? Map<string, any>();
    const currentProjectMap = store.get("project_map") ?? Map<string, any>();
    const projectsToClose = new globalThis.Set<string>();
    let project_map = opts?.mergeIntoExisting
      ? currentProjectMap
      : incomingProjectMap.map((project) =>
          (project as Map<string, any>).delete(PROJECTION_ONLY_FIELD),
        );
    if (!opts?.mergeIntoExisting) {
      for (const [project_id, currentProject] of currentProjectMap) {
        if (
          currentProject.get(PROJECTION_ONLY_FIELD) === true &&
          !incomingProjectMap.has(project_id)
        ) {
          project_map = project_map.set(project_id, currentProject);
        } else if (
          !incomingProjectMap.has(project_id) &&
          this.shouldRetainOpenProjectDuringMoveTransition(project_id)
        ) {
          project_map = project_map.set(project_id, currentProject);
        } else if (
          !incomingProjectMap.has(project_id) &&
          this.isProjectOpen(project_id)
        ) {
          projectsToClose.add(project_id);
        }
      }
    }
    if (opts?.mergeIntoExisting && opts.removeMissingProjectIds != null) {
      for (const project_id of opts.removeMissingProjectIds) {
        if (
          !incomingProjectMap.has(project_id) &&
          currentProjectMap.get(project_id)?.get(PROJECTION_ONLY_FIELD) !== true
        ) {
          if (this.shouldRetainOpenProjectDuringMoveTransition(project_id)) {
            continue;
          }
          project_map = project_map.remove(project_id);
          if (this.isProjectOpen(project_id)) {
            projectsToClose.add(project_id);
          }
        }
      }
    }
    for (const [project_id, incomingProject] of incomingProjectMap) {
      const currentProject =
        currentProjectMap.get(project_id) ?? Map<string, any>();
      let nextProject = incomingProject as Map<string, any>;
      if (
        this.shouldPreserveNewerLocalState({
          project_id,
          currentProject,
          incomingState: nextProject.get("state"),
        })
      ) {
        nextProject = nextProject.set("state", currentProject.get("state"));
      }
      if (
        this.shouldPreserveNewerLocalLastEdited({
          currentProject,
          incomingLastEdited: nextProject.get("last_edited"),
        })
      ) {
        nextProject = nextProject.set(
          "last_edited",
          currentProject.get("last_edited"),
        );
      }
      if (
        this.shouldPreserveNewerLocalLastBackup({
          currentProject,
          incomingLastBackup: nextProject.get("last_backup"),
        })
      ) {
        nextProject = nextProject.set(
          "last_backup",
          currentProject.get("last_backup"),
        );
      }
      nextProject = this.mergeLocalProjectUsers(currentProject, nextProject);
      nextProject = this.mergeNewerLocalLastActive(currentProject, nextProject);
      nextProject = nextProject.delete(PROJECTION_ONLY_FIELD);
      this.releaseRoutingIfCurrentAccountRegainedMembership({
        project_id,
        currentProject,
        nextProject,
      });
      project_map = project_map.set(project_id, nextProject);
    }
    this.setState({ project_map } as ProjectsState);
    for (const project_id of projectsToClose) {
      this.set_project_closed(project_id);
    }
  }

  private handleOpenProjectHostChange({
    project_id,
    source_host_id,
    dest_host_id,
  }: {
    project_id: string;
    source_host_id?: string;
    dest_host_id?: string;
  }): void {
    if (
      !this.isProjectOpen(project_id) ||
      !source_host_id ||
      !dest_host_id ||
      source_host_id === dest_host_id ||
      (!source_host_id && !dest_host_id)
    ) {
      return;
    }
    this.noteProjectHostTransition(project_id);
    const projectActions = this.getExistingProjectActions(project_id);
    projectActions?.setState?.({ move_reopen_required: true });
    webapp_client.conat_client.releaseProjectHostRouting({ project_id });
    webapp_client.conat_client.refreshProjectHostRouting({
      source_host_id,
      dest_host_id,
    });
    projectActions?.resetProjectHostRuntime?.();
    // Do not force a global reconnect here. A move can succeed before the
    // projected account feed catches up, and reconnecting eagerly risks
    // rehydrating stale host placement into project_map.
  }

  private projects_table_set = async (
    obj: object,
    merge: "deep" | "shallow" | "none" | undefined = "deep",
  ): Promise<void> => {
    const table = await this.getProjectTable();
    await table?.set(obj, merge);
  };

  // Set project metadata through the owning-bay project API instead of the
  // synced table or account-local user query paths.
  private async projects_query_set(
    obj: ProjectMetadataPatch & { project_id: string },
  ): Promise<void> {
    const { project_id, ...patch } = obj;
    await webapp_client.conat_client.hub.projects.setProjectMetadata({
      project_id,
      patch,
    });
  }

  private isProjectOpen = (project_id: string): boolean => {
    return (store.get("open_projects")?.indexOf?.(project_id) ?? -1) != -1;
  };

  private noteProjectHostTransition(project_id: string): void {
    const nextDeadline = Date.now() + ProjectsActions.MOVE_TRANSITION_GRACE_MS;
    const previousDeadline = this.recentProjectHostTransitionUntil[project_id];
    if (previousDeadline == null || previousDeadline < nextDeadline) {
      this.recentProjectHostTransitionUntil[project_id] = nextDeadline;
    }
  }

  private noteProjectMoveSummary(
    summary: LroSummary | undefined,
    eventTs?: number,
  ): void {
    if (
      summary?.kind !== "project-move" ||
      summary.scope_type !== "project" ||
      !summary.scope_id
    ) {
      return;
    }
    const project_id = summary.scope_id;
    if (summary.dismissed_at != null) {
      delete this.recentProjectMoveSummaries[project_id];
      delete this.recentProjectMoveTransitionUntil[project_id];
      return;
    }
    this.recentProjectMoveSummaries[project_id] = summary;
    const baseMs =
      eventTimeMs(summary.updated_at) ??
      eventTimeMs(summary.finished_at) ??
      eventTimeMs(eventTs) ??
      Date.now();
    const duration = isTerminal(summary.status)
      ? ProjectsActions.MOVE_TRANSITION_GRACE_MS
      : ProjectsActions.ACTIVE_MOVE_RETENTION_MS;
    const nextDeadline = baseMs + duration;
    const previousDeadline = this.recentProjectMoveTransitionUntil[project_id];
    if (previousDeadline == null || previousDeadline < nextDeadline) {
      this.recentProjectMoveTransitionUntil[project_id] = nextDeadline;
    }
  }

  private isProjectInRecentHostTransition(project_id: string): boolean {
    const deadline = this.recentProjectHostTransitionUntil[project_id];
    if (deadline == null) {
      return false;
    }
    if (deadline <= Date.now()) {
      delete this.recentProjectHostTransitionUntil[project_id];
      return false;
    }
    return true;
  }

  private isProjectInRecentMoveTransition(project_id: string): boolean {
    const deadline = this.recentProjectMoveTransitionUntil[project_id];
    if (deadline == null) {
      return false;
    }
    if (deadline <= Date.now()) {
      delete this.recentProjectMoveTransitionUntil[project_id];
      delete this.recentProjectMoveSummaries[project_id];
      return false;
    }
    return true;
  }

  private shouldRetainOpenProjectDuringMoveTransition(
    project_id: string,
  ): boolean {
    if (!this.isProjectOpen(project_id)) {
      return false;
    }
    return (
      this.isProjectMoveInProgress(project_id) ||
      this.isProjectInRecentHostTransition(project_id) ||
      this.isProjectInRecentMoveTransition(project_id)
    );
  }

  private hydrateProjectMoveState(project_actions: any, project_id: string) {
    const summary = this.recentProjectMoveSummaries[project_id];
    if (summary == null || !this.isProjectInRecentMoveTransition(project_id)) {
      return;
    }
    project_actions?.setState?.({
      move_lro: fromJS({
        op_id: summary.op_id,
        summary,
      }),
    });
    if (!isTerminal(summary.status)) {
      project_actions?.trackMoveOp?.({
        op_id: summary.op_id,
        scope_type: summary.scope_type,
        scope_id: summary.scope_id,
      });
    }
  }

  private isProjectMoveInProgress(project_id: string): boolean {
    const projectStore = this.getExistingProjectStore(project_id);
    const moveLro = projectStore?.get?.("move_lro");
    if (!moveLro) {
      return false;
    }
    const summary = moveLro.get?.("summary");
    const status =
      moveLro.getIn?.(["summary", "status"]) ??
      summary?.status ??
      summary?.get?.("status");
    if (status == null) {
      return true;
    }
    if (!isTerminal(status)) {
      return true;
    }
    const updatedAt =
      moveLro.getIn?.(["summary", "updated_at"]) ??
      summary?.updated_at ??
      summary?.get?.("updated_at") ??
      moveLro.getIn?.(["summary", "finished_at"]) ??
      summary?.finished_at ??
      summary?.get?.("finished_at") ??
      moveLro.get("updated_at");
    const updatedMs = eventTimeMs(updatedAt);
    return (
      updatedMs != null &&
      updatedMs + ProjectsActions.MOVE_TRANSITION_GRACE_MS > Date.now()
    );
  }

  private getExistingProjectStore(project_id: string) {
    const storeName = project_redux_name(project_id);
    if (!this.redux.hasStore(storeName)) {
      return;
    }
    return this.redux.getStore(storeName);
  }

  private getExistingProjectActions(project_id: string) {
    const storeName = project_redux_name(project_id);
    if (!this.redux.hasStore(storeName)) {
      return;
    }
    return this.redux.getActions(storeName);
  }

  private setProjectOpen = (project_id: string): void => {
    const x = store.get("open_projects");
    const index = x.indexOf(project_id);
    if (index === -1) {
      this.setState({ open_projects: x.push(project_id) });
    }
  };

  // Do not call this directly to close a project.  Instead call
  //   redux.getActions('page').close_project_tab(project_id),
  // which calls this.
  public set_project_closed(project_id: string): void {
    // Reconciliation also closes projects directly while a global page is active.
    redux.getActions("page")?.forget_project_context(project_id);
    const x = store.get("open_projects");
    const index = x.indexOf(project_id);
    if (index !== -1) {
      webapp_client.conat_client.releaseProjectHostRouting({ project_id });
      clearReducedProjectState(project_id);
      redux.removeProjectReferences(project_id);
      this.setState({ open_projects: x.delete(index) });
    }
  }

  // Save all open files in all projects to disk. This is the autosave, so files
  // of documents with nothing new are left alone.
  public save_all_files(): void {
    store.get("open_projects").forEach((project_id) => {
      // ? is fine here since if project just got closed or collaborator
      // removed from it, etc., that would be fine.  Save all is
      // just a convenience for autosave. See
      // https://github.com/sagemathinc/cocalc/issues/4789
      //
      // In particular, do not initialize the lazy project runtime for a
      // persisted project tab that has not been opened in this page.
      if (!this.redux.hasStore(project_redux_name(project_id))) return;
      this.redux
        .getProjectActions(project_id)
        ?.save_all_files({ autosave: true });
    });
  }

  /*
  Returns true only if we are a collaborator/user of this project
  and have loaded it.  Should check this before changing anything
  in the projects table!  Otherwise, bad things will happen.
  */
  private async have_project(project_id: string): Promise<boolean> {
    return !!store.get("project_map")?.has(project_id);
  }

  private setProjectLocalScalarField = (
    project_id: string,
    field: "title" | "description",
    value: string | undefined,
  ): void => {
    const project_map = store.get("project_map");
    if (project_map == null || !project_map.has(project_id)) {
      return;
    }
    this.setState({
      project_map: project_map.setIn([project_id, field], value),
    } as ProjectsState);
  };

  private setProjectLocalBooleanField = (
    project_id: string,
    field:
      | "allow_collaborator_starts_using_sponsor"
      | "allow_collaborator_destructive_storage_actions"
      | "autostart_enabled"
      | "manage_users_owner_only"
      | "deletion_protection",
    value: boolean | undefined,
  ): void => {
    const project_map = store.get("project_map");
    if (project_map == null || !project_map.has(project_id)) {
      return;
    }
    this.setState({
      project_map: project_map.setIn([project_id, field], value),
    } as ProjectsState);
  };

  private setProjectLocalTheme = (
    project_id: string,
    theme: ProjectTheme | null | undefined,
  ): void => {
    const project_map = store.get("project_map");
    if (project_map == null || !project_map.has(project_id)) {
      return;
    }
    this.setState({
      project_map: project_map.setIn(
        [project_id, "theme"],
        theme == null ? theme : fromJS(theme),
      ),
    } as ProjectsState);
  };

  private setProjectLocalSshKey = (
    project_id: string,
    account_id: string | undefined,
    fingerprint: string,
    value: {
      title: string;
      value: string;
      creation_date: number;
    } | null,
  ): void => {
    if (!account_id) return;
    const project_map = store.get("project_map");
    if (project_map == null || !project_map.has(project_id)) {
      return;
    }
    const keyPath = [project_id, "users", account_id, "ssh_keys", fingerprint];
    const nextProjectMap =
      value == null
        ? project_map.deleteIn(keyPath)
        : project_map.setIn(keyPath, fromJS(value));
    this.setState({
      project_map: nextProjectMap,
    } as ProjectsState);
  };

  private setProjectLocalUserHide = (
    project_id: string,
    account_id: string | undefined,
    hide: boolean | undefined,
  ): void => {
    if (!account_id) return;
    const project_map = store.get("project_map");
    if (project_map == null || !project_map.has(project_id)) {
      return;
    }
    const keyPath = [project_id, "users", account_id, "hide"];
    const nextProjectMap =
      hide == null
        ? project_map.deleteIn(keyPath)
        : project_map.setIn(keyPath, hide);
    this.setState({
      project_map: nextProjectMap,
    } as ProjectsState);
  };

  private updateProjectScalarField = async (
    project_id: string,
    field: "title" | "description",
    value: string,
    before: string | undefined,
  ): Promise<void> => {
    const projectionName = `project.${field}`;
    const reconcileToken = this.nextProjectMetadataReconcileToken(
      project_id,
      field,
    );
    this.setProjectLocalScalarField(project_id, field, value);
    try {
      await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:${field}`,
        name: projectionName,
        write: () => this.projects_query_set({ project_id, [field]: value }),
        matchesProjection: () =>
          this.projectedProjectMetadataMatches({
            project_id,
            field,
            value,
          }),
        repair: () =>
          this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "write-ack",
          }),
      });
    } catch (err) {
      if (isProjectionConvergenceError(err, projectionName)) {
        const current = store.getIn(["project_map", project_id, field]);
        if (current === before) {
          this.setProjectLocalScalarField(project_id, field, value);
        }
        this.scheduleProjectedProjectMetadataReconcile({
          project_id,
          field,
          value,
          reason: "write-ack",
          token: reconcileToken,
        });
        console.warn("project metadata projection did not converge", {
          project_id,
          field,
          value,
          err,
        });
      } else {
        this.setProjectLocalScalarField(project_id, field, before);
        throw err;
      }
    }
    this.logProjectMetadataUpdate(project_id, {
      event: "set",
      [field]: value,
    });
  };

  private logProjectMetadataUpdate(project_id: string, event: any): void {
    void ensureProjectReduxRuntime()
      .then(() => this.redux.getProjectActions(project_id)?.async_log(event))
      .catch((err) => {
        console.warn("error recording project metadata log entry", {
          project_id,
          err,
          event,
        });
      });
  }

  set_project_title = async (
    project_id: string,
    title: string,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set title -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const before = store.getIn(["project_map", project_id, "title"]);
    if (before === title) {
      // title is already set as requested; nothing to do
      return;
    }
    await this.updateProjectScalarField(project_id, "title", title, before);
  };

  set_project_description = async (
    project_id: string,
    description: string,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set description -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const before = store.getIn(["project_map", project_id, "description"]);
    if (before === description) {
      // description is already set as requested; nothing to do
      return;
    }
    await this.updateProjectScalarField(
      project_id,
      "description",
      description,
      before,
    );
  };

  set_project_allow_collaborator_starts_using_sponsor = async (
    project_id: string,
    allow_collaborator_starts_using_sponsor: boolean,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set collaborator start policy -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    await this.projects_table_set({
      project_id,
      allow_collaborator_starts_using_sponsor,
    });
  };

  set_project_manage_users_owner_only = async (
    project_id: string,
    manage_users_owner_only: boolean,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set collaborator management policy -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const before = store.getIn([
      "project_map",
      project_id,
      "manage_users_owner_only",
    ]) as boolean | undefined;
    this.setProjectLocalBooleanField(
      project_id,
      "manage_users_owner_only",
      manage_users_owner_only,
    );
    try {
      await webapp_client.conat_client.hub.projects.setProjectManageUsersOwnerOnly(
        {
          project_id,
          manage_users_owner_only,
        },
      );
    } catch (err) {
      this.setProjectLocalBooleanField(
        project_id,
        "manage_users_owner_only",
        before,
      );
      throw err;
    }
  };

  set_project_allow_collaborator_destructive_storage_actions = async (
    project_id: string,
    allow_collaborator_destructive_storage_actions: boolean,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set destructive storage-history policy -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    await this.projects_table_set({
      project_id,
      allow_collaborator_destructive_storage_actions,
    });
  };

  set_project_runtime_sponsor_to_me = async (
    project_id: string,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set runtime sponsor -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const account_id = redux.getStore("account").get("account_id");
    if (!is_valid_uuid_string(account_id)) {
      throw Error("You must be signed in to sponsor project runtime.");
    }
    await this.projects_table_set({
      project_id,
      runtime_sponsor_account_id: account_id,
    });
    publishProjectDetailInvalidation({
      project_id,
      fields: ["runtime_sponsor_account_id"],
    });
  };

  set_project_runtime_sponsor_to_owner = async (
    project_id: string,
    owner_account_id: string,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set runtime sponsor -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    if (!is_valid_uuid_string(owner_account_id)) {
      throw Error("Project owner account id is not available.");
    }
    await this.projects_table_set({
      project_id,
      runtime_sponsor_account_id: owner_account_id,
    });
    publishProjectDetailInvalidation({
      project_id,
      fields: ["runtime_sponsor_account_id"],
    });
  };

  set_project_autostart_enabled = async (
    project_id: string,
    autostart_enabled: boolean,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set autostart policy -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    await this.projects_table_set({
      project_id,
      autostart_enabled,
    });
  };

  set_project_deletion_protection = async (
    project_id: string,
    deletion_protection: boolean,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set deletion protection -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const before = store.getIn([
      "project_map",
      project_id,
      "deletion_protection",
    ]) as boolean | undefined;
    this.setProjectLocalBooleanField(
      project_id,
      "deletion_protection",
      deletion_protection,
    );
    try {
      await webapp_client.conat_client.hub.projects.setProjectDeletionProtection(
        {
          project_id,
          enabled: deletion_protection,
          browser_id: webapp_client.browser_id,
        },
      );
    } catch (err) {
      this.setProjectLocalBooleanField(
        project_id,
        "deletion_protection",
        before,
      );
      throw err;
    }
  };

  setProjectTheme = async (
    project_id: string,
    theme: ProjectTheme | null,
  ): Promise<void> => {
    if (!(await this.have_project(project_id))) {
      console.warn(
        `Can't set project theme -- you are not a collaborator on project '${project_id}'.`,
      );
      return;
    }
    const normalizedTheme = normalizeProjectThemeForWrite(theme);
    const before = store.getIn(["project_map", project_id, "theme"]);
    const beforeJS = normalizeProjectThemeForWrite(
      before?.toJS?.() ?? before ?? null,
    );
    const localThemeChanged = !isEqual(beforeJS, normalizedTheme);
    if (!localThemeChanged && normalizedTheme == null) return;
    if (localThemeChanged) {
      this.setProjectLocalTheme(project_id, normalizedTheme);
    }
    try {
      await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:theme`,
        name: "project.theme",
        write: () =>
          this.projects_query_set({
            project_id,
            theme: normalizedTheme,
          }),
        matchesProjection: () =>
          this.projectedProjectMetadataMatches({
            project_id,
            field: "theme",
            value: normalizedTheme,
          }),
        repair: () =>
          this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "write-ack",
          }),
      });
    } catch (err) {
      if (localThemeChanged) {
        this.setProjectLocalTheme(project_id, beforeJS);
      }
      throw err;
    }
    this.logProjectMetadataUpdate(project_id, {
      event: "set",
      theme: normalizedTheme,
    });
  };

  add_ssh_key_to_project = async (opts: {
    project_id: string;
    fingerprint: string;
    title: string;
    value: string;
  }): Promise<void> => {
    const { project_id } = opts;
    const creation_date = Date.now();
    await webapp_client.conat_client.hub.projects.setProjectSshKey({
      browser_id: webapp_client.browser_id,
      project_id,
      fingerprint: opts.fingerprint,
      title: opts.title,
      value: opts.value,
      creation_date,
    });
    this.setProjectLocalSshKey(
      project_id,
      webapp_client.account_id,
      opts.fingerprint,
      {
        title: opts.title,
        value: opts.value,
        creation_date,
      },
    );
    await this.updateAuthorizedKeys(project_id);
  };

  delete_ssh_key_from_project = async (opts: {
    project_id: string;
    fingerprint: string;
  }): Promise<void> => {
    const { project_id } = opts;
    await webapp_client.conat_client.hub.projects.deleteProjectSshKey({
      browser_id: webapp_client.browser_id,
      project_id,
      fingerprint: opts.fingerprint,
    });
    this.setProjectLocalSshKey(
      project_id,
      webapp_client.account_id,
      opts.fingerprint,
      null,
    );
    await this.updateAuthorizedKeys(project_id);
  };

  updateAuthorizedKeys = async (project_id: string) => {
    // Project-host projects report "opened" while their runtime is active.
    // Stopped projects receive current keys on their next startup.
    const state = store.get_state(project_id);
    if (state === "running" || state === "opened") {
      try {
        await webapp_client.conat_client.hub.projects.updateAuthorizedKeysOnHost(
          { project_id },
        );
        const api = webapp_client.conat_client.projectApi({ project_id });
        await api.system.updateSshKeys();
      } catch (err) {
        // ignore; host will catch up on next start.
        console.warn("failed to push ssh keys to project-host", err);
      }
    }
  };

  public async set_project_course_info({
    project_id,
    course_project_id,
    path,
    student_pay,
    institute_pay,
    site_license_pay,
    required_membership_class,
    student_membership_required_at,
    student_membership_grace_days,
    course_ends_at,
    account_id,
    email_address,
    datastore,
    type,
    student_project_functionality,
    envvars,
    host_id,
    rootfs_image,
    rootfs_image_id,
  }: {
    project_id: string;
    course_project_id: string;
    path: string;
    student_pay?: boolean;
    institute_pay?: boolean;
    site_license_pay?: boolean;
    required_membership_class?: string;
    student_membership_required_at?: string;
    student_membership_grace_days?: number;
    course_ends_at?: string;
    account_id?: string | null;
    email_address?: string | null;
    datastore: Datastore;
    type: "student" | "shared" | "nbgrader";
    student_project_functionality?: StudentProjectFunctionality | null;
    envvars?: EnvVars;
    host_id?: string;
    rootfs_image?: string;
    rootfs_image_id?: string;
  }): Promise<void | { course: null | CourseInfo }> {
    if (!(await this.have_project(project_id))) {
      const msg = `Can't set course info -- you are not a collaborator on project '${project_id}'.`;
      console.warn(msg);
      throw new Error(msg);
    }
    const { ensureProjectCourseInfo } = await loadWithRetry(
      async () => await import("@cocalc/frontend/project/use-project-course"),
      { name: "project course metadata" },
    );
    const course_info = (await ensureProjectCourseInfo(project_id))?.toJS();
    const course: CourseInfo = {
      project_id: course_project_id,
      path,
      datastore,
      type,
    };
    if (student_pay != null) course.student_pay = student_pay;
    if (institute_pay != null) course.institute_pay = institute_pay;
    if (site_license_pay != null) course.site_license_pay = site_license_pay;
    if (required_membership_class?.trim()) {
      course.required_membership_class = required_membership_class.trim();
    }
    if (student_membership_required_at?.trim()) {
      course.student_membership_required_at =
        student_membership_required_at.trim();
    }
    if (
      typeof student_membership_grace_days === "number" &&
      Number.isFinite(student_membership_grace_days)
    ) {
      course.student_membership_grace_days = student_membership_grace_days;
    }
    if (course_ends_at?.trim()) {
      course.course_ends_at = course_ends_at.trim();
    }
    if (type == "student" && student_project_functionality != null) {
      course.student_project_functionality = student_project_functionality;
    }
    if (typeof envvars?.inherit === "boolean") {
      course.envvars = envvars;
    }
    if (host_id?.trim()) {
      course.host_id = host_id.trim();
    }
    if (rootfs_image?.trim()) {
      course.rootfs_image = rootfs_image.trim();
    }
    if (rootfs_image_id?.trim()) {
      course.rootfs_image_id = rootfs_image_id.trim();
    }
    // account_id and email are null for shared/nbgrader projects; student
    // projects use them to connect course membership requirements to a user.
    if (account_id != null) {
      course.account_id = account_id;
    }
    if (email_address != null) {
      course.email_address = email_address;
    }
    // lodash.isEqual: deep comparison of two objects
    if (isEqual(course_info, course)) {
      // already set as required; do nothing
      return;
    }
    const result = await api("projects/course/set-course-info", {
      project_id,
      course,
    });
    store.clearOpenAICache();
    publishProjectDetailInvalidation({
      project_id,
      fields: ["course"],
    });
    return result;
  }

  // Create a new project; returns the project_id of the new project.
  public async create_project(opts: {
    title?: string;
    description?: string;
    course?: CourseInfo;
    rootfs_image?: string; // if given, sets the rootfs image
    rootfs_image_id?: string;
    start?: boolean; // immediately start on create
    license?: string;
    host_id?: string;
    region?: string;
  }): Promise<string> {
    const opts2: {
      title: string;
      description: string;
      course?: CourseInfo;
      rootfs_image?: string;
      rootfs_image_id?: string;
      host_id?: string;
      region?: string;
      start: boolean;
      license?: string;
    } = defaults(opts, {
      title: "No Title",
      description: "No Description",
      course: opts.course,
      rootfs_image: opts.rootfs_image,
      rootfs_image_id: opts.rootfs_image_id,
      host_id: undefined,
      region: undefined,
      start: false,
      license: undefined,
    });
    if (!opts2.rootfs_image) {
      delete opts2.rootfs_image;
    }
    if (!opts2.rootfs_image_id) {
      delete opts2.rootfs_image_id;
    }
    if (!opts2.course) {
      delete opts2.course;
    }

    const createStart = startUxTimer();
    const { project_id, project } =
      await webapp_client.project_client.createWithBootstrap(opts2);
    markProjectRecentlyCreated(project_id);
    this.upsertProjectMapFromRow(project);
    recordUxLatencyEvent({
      event_type: "project_create",
      metric: "create_with_bootstrap_ms",
      duration_ms: elapsedUxMs(createStart),
      project_id,
      host_id: project.host_id ?? undefined,
      segment: opts2.start ? "start_requested" : "created_stopped",
    });
    return project_id;
  }

  // Open the given project
  open_project = async (opts: {
    project_id: string; //  id of the project to open
    target?: string; // The file path to open
    fragmentId?: FragmentId; //  if given, an uri fragment in the editor that is opened.
    switch_to?: boolean; // (default: true) Whether or not to foreground it
    ignore_kiosk?: boolean; // Ignore ?fullscreen=kiosk
    change_history?: boolean; // (default: true) Whether or not to alter browser history
    restore_session?: boolean; // (default: true)  Opens up previously closed editor tabs
    force_full_workspace?: boolean; // Internal: bypass slow-network directory-only startup.
  }) => {
    opts = defaults(opts, {
      project_id: undefined,
      target: undefined,
      fragmentId: undefined,
      switch_to: true,
      ignore_kiosk: false,
      change_history: true,
      restore_session: true,
      force_full_workspace: false,
    });
    if (!is_valid_uuid_string(opts.project_id)) {
      throw Error(`invalid project_id - ${opts.project_id}`);
    }
    const projectRecord = store.getIn(["project_map", opts.project_id]);
    const reducedRelation = store.get_my_group(opts.project_id);
    const homeDirectory = getProjectHomeDirectory(opts.project_id);
    const reducedDirectoryPath = getReducedProjectDirectoryPath({
      homeDirectory,
      target: opts.target,
    });
    const canUseReducedDirectory =
      !lite &&
      !opts.force_full_workspace &&
      opts.switch_to !== false &&
      redux.getStore("page")?.get("fullscreen") !== "kiosk" &&
      !redux.getStore("customize")?.get("exam_mode") &&
      !redux.hasProjectStore(opts.project_id) &&
      getStartupPerformancePolicy().mode === "reduced" &&
      reducedDirectoryPath != null &&
      projectRecord != null &&
      typeof projectRecord.get("host_id") === "string" &&
      projectRecord.getIn(["state", "state"]) !== "archived" &&
      !isProjectHardDeleteBlocked(projectRecord) &&
      reducedRelation != null &&
      ["owner", "collaborator", "viewer", "admin"].includes(reducedRelation);
    if (canUseReducedDirectory) {
      const directoryOpenIntent = captureUxTraceStart();
      const host_id = projectRecord.get("host_id");
      startProjectDirectoryOpenTrace({
        project_id: opts.project_id,
        host_id: typeof host_id === "string" ? host_id : undefined,
        surface_visible: true,
        start: directoryOpenIntent,
      });
      if (typeof host_id === "string") {
        markProjectDirectoryOpenPhase({
          project_id: opts.project_id,
          phase: "host_routing_start",
          details: { host_info_required: true, reduced_runtime: true },
        });
        try {
          await this.ensure_host_info(host_id);
        } catch (err) {
          recordProjectDirectoryOpenIncomplete({
            project_id: opts.project_id,
            reason: "host_routing_failed",
          });
          throw err;
        }
      }
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "host_routing_ready",
        details: {
          host_info_required: typeof host_id === "string",
          reduced_runtime: true,
        },
      });
      setReducedProjectState({
        homeDirectory,
        hostId: typeof host_id === "string" ? host_id : undefined,
        path: reducedDirectoryPath,
        projectId: opts.project_id,
        title: projectRecord.get("title") || "Untitled Project",
        viewer: reducedRelation === "viewer",
      });
      if (!this.isProjectOpen(opts.project_id)) {
        this.setProjectOpen(opts.project_id);
      }
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "reduced_project_state_ready",
      });
      await redux
        .getActions("page")
        .set_active_tab(opts.project_id, opts.change_history);
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "project_foregrounded",
        details: { reduced_runtime: true },
      });
      return;
    }
    await ensureProjectReduxRuntime();
    clearReducedProjectState(opts.project_id);
    if (!store.getIn(["project_map", opts.project_id])) {
      if (COCALC_MINIMAL) {
        await switch_to_project(opts.project_id);
      }
    }
    if (
      isProjectHardDeleteBlocked(store.getIn(["project_map", opts.project_id]))
    ) {
      const project_actions = redux.getProjectActions(opts.project_id);
      if (!this.isProjectOpen(opts.project_id)) {
        this.setProjectOpen(opts.project_id);
      }
      project_actions?.set_active_tab?.("home", {
        change_history: false,
      });
      if (opts.switch_to) {
        redux
          .getActions("page")
          .set_active_tab(opts.project_id, opts.change_history);
      }
      if (
        isProjectHardDeleting(store.getIn(["project_map", opts.project_id]))
      ) {
        alert_message({
          type: "warning",
          message: projectHardDeletingMessage(),
          timeout: 12,
        });
      }
      return;
    }
    const mayOpenDirectory =
      opts.switch_to !== false &&
      (opts.target == null ||
        opts.target === "files" ||
        opts.target.startsWith("files/"));
    const directoryOpenIntent = mayOpenDirectory
      ? captureUxTraceStart()
      : undefined;
    const host_id = store.getIn(["project_map", opts.project_id, "host_id"]);
    if (directoryOpenIntent != null) {
      startProjectDirectoryOpenTrace({
        project_id: opts.project_id,
        host_id: typeof host_id === "string" ? host_id : undefined,
        surface_visible: true,
        start: directoryOpenIntent,
      });
    }
    if (typeof host_id === "string") {
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "host_routing_start",
        details: { host_info_required: true },
      });
      // Ensure host routing info is ready before any conat project API calls.
      try {
        await this.ensure_host_info(host_id);
      } catch (err) {
        recordProjectDirectoryOpenIncomplete({
          project_id: opts.project_id,
          reason: "host_routing_failed",
        });
        throw err;
      }
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "host_routing_ready",
        details: { host_info_required: true },
      });
    } else {
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "host_routing_ready",
        details: { host_info_required: false },
      });
    }
    const project_actions = redux.getProjectActions(opts.project_id);
    markProjectDirectoryOpenPhase({
      project_id: opts.project_id,
      phase: "project_actions_ready",
    });
    let relation = store.get_my_group(opts.project_id);
    if (relation == null || ["public", "admin"].includes(relation)) {
      this.fetch_public_project_title(opts.project_id);
    }
    this.hydrateProjectMoveState(project_actions, opts.project_id);
    if (!this.isProjectOpen(opts.project_id)) {
      this.setProjectOpen(opts.project_id);
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "project_open_state_set",
        details: { restored_session: opts.restore_session === true },
      });
      if (opts.restore_session) {
        redux.getActions("page").restore_session(opts.project_id);
      }
    } else {
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "project_already_open",
      });
    }
    const pstore = project_actions.get_store();
    const activeProjectTab = pstore?.get("active_project_tab");
    opts.target = defaultOpenProjectTarget({
      target: opts.target,
      activeProjectTab,
      switchTo: opts.switch_to,
    });
    if (
      directoryOpenIntent != null &&
      (opts.target === "files" ||
        (typeof opts.target === "string" && opts.target.startsWith("files/")))
    ) {
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "directory_target_resolved",
      });
    } else if (directoryOpenIntent != null) {
      cancelProjectDirectoryOpenTrace(opts.project_id);
    }
    if (opts.target != null) {
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "target_load_start",
      });
      try {
        await project_actions.load_target(
          opts.target,
          opts.switch_to,
          opts.ignore_kiosk,
          opts.change_history,
          opts.fragmentId,
        );
      } catch (err) {
        recordProjectDirectoryOpenIncomplete({
          project_id: opts.project_id,
          reason: "target_load_failed",
        });
        throw err;
      }
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "target_loaded",
      });
    }
    if (opts.switch_to) {
      redux
        .getActions("page")
        .set_active_tab(opts.project_id, opts.change_history);
      markProjectDirectoryOpenPhase({
        project_id: opts.project_id,
        phase: "project_foregrounded",
      });
    }
    // initialize project
    project_actions.init();
    markProjectDirectoryOpenPhase({
      project_id: opts.project_id,
      phase: "project_init_called",
    });
  };

  // tab at old_index taken out and then inserted into the resulting array's new index
  public move_project_tab({
    old_index,
    new_index,
  }: {
    old_index: number;
    new_index: number;
  }) {
    const x = store.get("open_projects");
    const item = x.get(old_index);
    if (item == null) return;
    const temp_list = x.delete(old_index);
    const open_projects = temp_list.splice(new_index, 0, item);
    this.setState({ open_projects });
    redux.getActions("page").save_session();
  }

  public async load_target(
    target?: string,
    switch_to?: boolean,
    ignore_kiosk?: boolean,
    change_history?: boolean,
    fragmentId?: FragmentId,
  ): Promise<void> {
    if (!target || target.length === 0) {
      redux.getActions("page").set_active_tab("projects");
      return;
    }
    const segments = target.split("/");
    if (is_valid_uuid_string(segments[0])) {
      const t = segments.slice(1).join("/");
      const project_id = segments[0];
      await this.open_project({
        project_id,
        target: t,
        fragmentId,
        switch_to,
        ignore_kiosk,
        change_history,
        restore_session: false,
      });
    }
  }

  // Put the given project in the foreground
  public async foreground_project(
    project_id: string,
    change_history: boolean = true,
  ): Promise<void> {
    redux.getActions("page").set_active_tab(project_id, change_history);

    // the database often isn't loaded at this moment (right when user refreshes)
    await store.async_wait({
      until: (s) => s.get_title(project_id) != null,
    });
    set_window_title(store.get_title(project_id)); // change title bar
  }

  // Given the id of a public project, make it so that sometime
  // in the future the projects store knows the corresponding title,
  // (at least what it is right now).  For convenience this works
  // even if the project isn't public if the user is an admin, and also
  // works on projects the user owns or collaborates on.
  // NOTE: this could mistitle the project "No Title" in case of a network
  // or database fail at the wrong moment; but this is really only used by
  // admins (who should usually be impersonating users instead!),
  // so not a serious concern.
  public async fetch_public_project_title(project_id: string): Promise<string> {
    const projectedProject = store.getIn(["project_map", project_id]);
    const projectedTitle = projectedProject?.get?.("title");
    if (
      projectedProject?.get?.("public_directory_share_projection") === true &&
      typeof projectedTitle === "string" &&
      projectedTitle.trim()
    ) {
      this.setState({
        public_project_titles: store
          .get("public_project_titles")
          .set(project_id, projectedTitle),
      });
      return projectedTitle;
    }
    let group;
    try {
      await store.async_wait({
        until: () => store.get_my_group(project_id) != null,
        timeout: 60,
      });
      group = store.get_my_group(project_id);
    } catch (err) {
      group = "public";
    }
    let table: "projects_admin" | "projects" | undefined;
    switch (group) {
      case "admin":
        table = "projects_admin";
        break;
      case "owner":
      case "collaborator":
        table = "projects";
        break;
    }
    let resp: any = undefined;
    if (table != null) {
      try {
        resp = await webapp_client.async_query({
          query: {
            [table]: { project_id, title: null },
          },
        });
      } catch (_) {
        // ignore err, since we just fall back to "No Title" below.
      }
    }
    const title = table
      ? (resp?.query?.[table]?.title ?? "No Title")
      : "No Title";
    this.setState({
      public_project_titles: store
        .get("public_project_titles")
        .set(project_id, title),
    });
    return title;
  }

  // The next few actions below involve changing the users field
  // of a project.   See the users field of
  //      @cocalc/util/db-schema/project.ts
  // for documentation of the structure of this.

  /*
   * Collaborators
   */
  // An error is shown in a popup, unless throw_error is set: then it is thrown
  // instead, for callers that must not go on as if the user were removed.  Once
  // the hub has removed the user, nothing is thrown, even if our list of
  // projects doesn't catch up in time.
  public async remove_collaborator(
    project_id: string,
    account_id: string,
    { throw_error = false }: { throw_error?: boolean } = {},
  ): Promise<"owner" | undefined> {
    // Returns "owner" if they own the project, since the hub never removes an
    // owner.
    await ensureProjectReduxRuntime();
    const removed_name = redux.getStore("users").get_name(account_id);
    let removed = false;
    let isOwner = false;
    try {
      try {
        await this.redux
          .getProjectActions(project_id)
          .async_log({ event: "remove_collaborator", removed_name });
      } catch {
        // Self-removal can close the project while the local project log stream
        // is still being acquired. Logging should not block the actual removal.
      }
      await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:user:${account_id}:remove`,
        name: "project.users.remove",
        write: async () => {
          const result = await webapp_client.project_collaborators.remove({
            project_id,
            account_id,
          });
          if (result?.not_removed === "owner") {
            isOwner = true;
            // don't wait for them to disappear from the list
            throw Error("the owner of a project can't be removed from it");
          }
          removed = true;
        },
        matchesProjection: () =>
          this.projectedProjectUserMatches({
            project_id,
            target_account_id: account_id,
            expected: null,
          }),
        repair: () =>
          this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "write-ack",
          }),
      });
    } catch (err) {
      if (throw_error) {
        if (isOwner) return "owner";
        if (!removed) throw err;
        logger.warn("removed a collaborator, but the list is behind", {
          project_id,
          err: `${err}`,
        });
        return;
      }
      const message = `Error removing ${removed_name} from project ${project_id} -- ${err}`;
      alert_message({ type: "error", message });
    }
  }

  public async set_project_user_role(
    project_id: string,
    target_account_id: string,
    role: "collaborator" | "viewer",
    read_policy?: ProjectViewerReadPolicy | null,
  ): Promise<void> {
    try {
      await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:user:${target_account_id}:role`,
        name: "project.users.role",
        write: () =>
          webapp_client.project_collaborators.set_role({
            project_id,
            target_account_id,
            role,
            read_policy,
          }),
        matchesProjection: () =>
          this.projectedProjectUserMatches({
            project_id,
            target_account_id,
            expected: { group: role, read_policy },
          }),
        repair: () =>
          this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "write-ack",
          }),
      });
      const project_map = store.get("project_map");
      if (project_map?.has(project_id)) {
        const userPath = [project_id, "users", target_account_id];
        const currentUser =
          (project_map.getIn(userPath) as Map<string, any> | undefined) ??
          Map<string, any>();
        const nextUser =
          role === "viewer"
            ? currentUser
                .set("group", role)
                .set(
                  "read_policy",
                  fromJS(
                    read_policy ?? DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
                  ),
                )
            : currentUser.set("group", role).delete("read_policy");
        this.setState({
          project_map: project_map.setIn(userPath, nextUser),
        } as ProjectsState);
      }
    } catch (err) {
      alert_message({
        type: "error",
        message: `Error changing project user role -- ${err}`,
      });
      throw err;
    }
  }

  // this is for inviting existing users, the email is only known by the back-end
  public async invite_collaborator(
    project_id: string,
    account_id: string,
    body?: string, // if not set and nonempty, no email will be sent
    subject?: string,
    silent?: boolean, // if true, don't show error message on fail
    replyto?: string,
    replyto_name?: string,
    invite_role: "collaborator" | "viewer" = "collaborator",
    read_policy?: ProjectViewerReadPolicy | null,
  ): Promise<ProjectInviteDeliveryResult | void> {
    await ensureProjectReduxRuntime();
    await this.redux.getProjectActions(project_id).async_log({
      event: "invite_user",
      invitee_account_id: account_id,
    });

    const title = store.get_title(project_id);
    const link2proj = `${window.location.origin}${getProjectUrlPath(project_id, undefined)}/`;
    // convert body from markdown to html, which is what the backend expects
    const email =
      body != null
        ? (
            await loadWithRetry(
              async () => await import("@cocalc/frontend/markdown"),
              { name: "invitation Markdown renderer" },
            )
          ).markdown_to_html(body)
        : undefined;

    try {
      const result = await webapp_client.project_collaborators.invite({
        project_id,
        account_id,
        title,
        link2proj,
        replyto,
        replyto_name,
        email,
        subject,
        message: body,
        invite_role,
        read_policy,
      });
      notifyCollabInvitesChanged(project_id);
      return result;
    } catch (err) {
      if (!silent) {
        const message = `Error inviting collaborator ${account_id} from ${project_id} -- ${err}`;
        alert_message({ type: "error", message });
      }
    }
  }

  // this is for inviting non-existing users, email is set via the UI
  public async invite_collaborators_by_email(
    project_id: string,
    to: string,
    body: string,
    subject: string,
    silent: boolean,
    replyto: string | undefined,
    replyto_name: string | undefined,
    invite_context?: Record<string, unknown>,
    invite_scope?: string,
    invite_role: "collaborator" | "viewer" = "collaborator",
    read_policy?: ProjectViewerReadPolicy | null,
    require_email_match: boolean = false,
  ): Promise<any> {
    await ensureProjectReduxRuntime();
    await this.redux.getProjectActions(project_id).async_log({
      event: "invite_nonuser",
      invitee_email: to,
    });

    const title = store.get_title(project_id);
    if (body == null) {
      const name = this.redux.getStore("account").get_fullname();
      body = `Please collaborate with me using CoCalc on '${title}'.\n\n\n--\n${name}`;
    }
    const link2proj = `${window.location.origin}${getProjectUrlPath(project_id, undefined)}/`;
    const { markdown_to_html } = await loadWithRetry(
      async () => await import("@cocalc/frontend/markdown"),
      { name: "invitation Markdown renderer" },
    );
    const email = markdown_to_html(body);

    try {
      const result = await webapp_client.project_collaborators.invite_noncloud({
        project_id,
        title,
        link2proj,
        replyto,
        replyto_name,
        to,
        email,
        subject,
        message: body,
        invite_context,
        invite_scope,
        require_email_match,
        invite_role,
        read_policy,
      });
      notifyCollabInvitesChanged(project_id);
      if (!silent) {
        const firstLink = result?.invites?.find(
          (invite) => invite.invite_url,
        )?.invite_url;
        let message: string;
        if (firstLink && result?.manual_delivery_required) {
          if (result.email_blocked_reason === "email_not_configured") {
            message = `Created invite for ${to}. Email is not configured for this site. To add this person, send them this invite link: ${firstLink}`;
          } else if (result.email_blocked_reason === "cooldown") {
            message = `Created invite for ${to}. A recent email invite was already sent; copy this link if you need to send it another way: ${firstLink}`;
          } else {
            message = `Created invite for ${to}. Send this invite link to the person you want to add: ${firstLink}`;
          }
        } else if (firstLink) {
          message = result?.email_sent
            ? `Created invite for ${to}. Email sent; if delivery is unreliable, copy the invite link from Pending invitations.`
            : `Created invite for ${to}. If email delivery is unreliable, copy the invite link from Pending invitations.`;
        } else {
          message = `Invited ${to} to collaborate on project.`;
        }
        alert_message({
          message,
        });
      }
      return result;
    } catch (err) {
      if (!silent) {
        const message = `Error inviting collaborator ${to} from ${project_id} -- ${err}`;
        alert_message({ type: "error", message, timeout: 60 });
      }
      throw err;
    }
  }

  public async project_log(project_id: string, entry): Promise<void> {
    try {
      await ensureProjectReduxRuntime();
      await this.redux.getProjectActions(project_id)?.log?.(entry);
    } catch (err) {
      // Project logs are audit/UX telemetry. A project may disappear while a
      // foreground lifecycle action is completing, which must not fail the
      // user action or escape from a fire-and-forget call.
      logger.debug("unable to record best-effort project log", {
        project_id,
        event: entry?.event,
        error: `${err}`,
      });
    }
  }

  private classifyProjectStartUxSegment({
    project_id,
    initialState,
  }: {
    project_id: string;
    initialState?: string;
  }): ProjectStartUxSegment {
    if (initialState === "archived") {
      return "project_restore";
    }
    const provisioned = store.getIn(["project_map", project_id, "provisioned"]);
    if (provisioned === false) {
      return "project_restore";
    }
    const host_id = store.getIn(["project_map", project_id, "host_id"]);
    if (host_id && provisioned !== false) {
      return "warm_provisioned";
    }
    return "host_start_or_unknown";
  }

  private recordProjectStartUxLatencyWhenRunning({
    project_id,
    timer,
    client_event_id,
    segment,
    op_id,
    completion,
    milestones,
    details,
    deadline_ms = 20 * 60 * 1000,
    stuck_after_ms = ProjectsActions.PROJECT_START_USER_OBSERVED_STUCK_MS,
  }: {
    project_id: string;
    timer: number;
    client_event_id: string;
    segment: ProjectStartUxSegment;
    op_id?: string;
    completion?: Promise<ProjectStartCompletion | undefined>;
    milestones: ProjectStartUxMilestones;
    details?: Record<string, unknown>;
    deadline_ms?: number;
    stuck_after_ms?: number;
  }): void {
    const started = Date.now();
    let stuckReported = false;
    const localProjectState = (): string | undefined =>
      store.getIn(["project_map", project_id, "state", "state"]) as
        | string
        | undefined;
    const projectHostId = (): string | undefined =>
      store.getIn(["project_map", project_id, "host_id"]) as string | undefined;
    const recordRunning = ({ observed_state }: { observed_state?: string }) => {
      const runningObservedAtMs = Date.now();
      const runningObservedAt = new Date(runningObservedAtMs).toISOString();
      const duration_ms = elapsedUxMs(timer);
      void (async () => {
        let terminal: ProjectStartCompletion | undefined;
        try {
          terminal = completion
            ? await withTimeout(completion, 5_000)
            : undefined;
        } catch {
          // Missing LRO telemetry must not manufacture a warm-start sample.
        }
        const classification = classifyCompletedProjectStartUxSegment({
          initialSegment: segment,
          completion: terminal,
        });
        const backendStartedAtMs = dateValueMs(
          terminal?.started_at ?? terminal?.created_at,
        );
        const backendFinishedAtMs = dateValueMs(
          terminal?.finished_at ?? terminal?.updated_at,
        );
        const backendLifecycleMs =
          backendStartedAtMs != null &&
          backendFinishedAtMs != null &&
          backendFinishedAtMs >= backendStartedAtMs
            ? backendFinishedAtMs - backendStartedAtMs
            : undefined;
        const frontendConvergenceMs =
          milestones.lro_completed_at_ms == null
            ? undefined
            : Math.max(0, runningObservedAtMs - milestones.lro_completed_at_ms);
        const milestoneDetails = {
          browser_started_at: milestones.browser_started_at,
          start_rpc_returned_at: milestones.start_rpc_returned_at,
          start_rpc_returned_after_ms: milestones.start_rpc_returned_after_ms,
          lro_completed_at: milestones.lro_completed_at,
          lro_completed_after_ms: milestones.lro_completed_after_ms,
          running_observed_at: runningObservedAt,
          backend_started_at:
            backendStartedAtMs == null
              ? undefined
              : new Date(backendStartedAtMs).toISOString(),
          backend_finished_at:
            backendFinishedAtMs == null
              ? undefined
              : new Date(backendFinishedAtMs).toISOString(),
          backend_lifecycle_ms: backendLifecycleMs,
          frontend_convergence_ms: frontendConvergenceMs,
        };
        recordUxLatencyEvent({
          event_type: "project_start",
          metric: "project_start_running",
          duration_ms,
          project_id,
          host_id: projectHostId(),
          client_event_id,
          started_at: milestones.browser_started_at,
          segment: classification.segment,
          details: {
            ...details,
            ...milestoneDetails,
            observed_state,
            state_source: "project_stream",
            lro_status: classification.lro_status,
            rootfs_cache_ms: classification.rootfs_cache_ms,
          },
        });
        if (milestones.start_rpc_returned_after_ms != null) {
          recordUxLatencyEvent({
            event_type: "project_start",
            metric: "project_start_admission",
            duration_ms: milestones.start_rpc_returned_after_ms,
            project_id,
            host_id: projectHostId(),
            client_event_id,
            started_at: milestones.browser_started_at,
            segment: classification.segment,
            details: { ...details, ...milestoneDetails },
          });
        }
        if (backendLifecycleMs != null && backendStartedAtMs != null) {
          recordUxLatencyEvent({
            event_type: "project_start",
            metric: "project_start_backend_lifecycle",
            duration_ms: backendLifecycleMs,
            project_id,
            host_id: projectHostId(),
            client_event_id,
            started_at: new Date(backendStartedAtMs).toISOString(),
            segment: classification.segment,
            details: { ...details, ...milestoneDetails },
          });
        }
        if (frontendConvergenceMs != null) {
          recordUxLatencyEvent({
            event_type: "project_start",
            metric: "project_start_frontend_convergence",
            duration_ms: frontendConvergenceMs,
            project_id,
            host_id: projectHostId(),
            client_event_id,
            started_at: milestones.lro_completed_at,
            segment: classification.segment,
            details: { ...details, ...milestoneDetails },
          });
        }
        void this.project_log(project_id, {
          event: "project_started",
          duration_ms,
          op_id,
          stage: classification.segment,
          ...store.classify_project(project_id),
        });
      })();
    };
    const recordProjectStreamStale = ({
      observed_state,
    }: {
      observed_state?: string;
    }) => {
      recordUxLatencyEvent({
        event_type: "project_start",
        metric: "project_start_running_stream_stale",
        duration_ms: elapsedUxMs(timer),
        project_id,
        host_id: projectHostId(),
        client_event_id,
        started_at: milestones.browser_started_at,
        segment,
        details: {
          ...details,
          browser_started_at: milestones.browser_started_at,
          start_rpc_returned_at: milestones.start_rpc_returned_at,
          lro_completed_at: milestones.lro_completed_at,
          observed_state,
          authoritative_state: "running",
          state_source: "authoritative_probe",
        },
      });
    };
    const suppressFalseStuckIfRunning = async (
      observed_state?: string,
    ): Promise<boolean> => {
      const authoritative =
        await this.reconcile_project_start_state(project_id);
      if (authoritative?.state !== "running") {
        return false;
      }
      recordProjectStreamStale({ observed_state });
      return true;
    };
    const terminalBlockedStart = async (): Promise<LroSummary | undefined> => {
      if (!op_id) {
        return undefined;
      }
      try {
        const summary = await webapp_client.conat_client.hub.lro.get({
          op_id,
        });
        if (
          summary &&
          isTerminal(summary.status) &&
          summary.status !== "succeeded"
        ) {
          return summary;
        }
      } catch {
        // If we cannot read the LRO summary, keep treating this as an
        // observed stuck start. Missing telemetry should not hide real stalls.
      }
      return undefined;
    };
    const recordBlockedStart = ({
      blocked,
      state,
      extraDetails,
    }: {
      blocked: LroSummary;
      state?: string;
      extraDetails?: Record<string, unknown>;
    }) => {
      recordUxLatencyEvent({
        event_type: "project_start",
        metric: "project_start_running_blocked",
        duration_ms: elapsedUxMs(timer),
        project_id,
        host_id: projectHostId(),
        client_event_id,
        started_at: milestones.browser_started_at,
        segment,
        details: {
          ...details,
          browser_started_at: milestones.browser_started_at,
          start_rpc_returned_at: milestones.start_rpc_returned_at,
          lro_completed_at: milestones.lro_completed_at,
          observed_state: state,
          ...extraDetails,
          op_status: blocked.status,
          op_error: blocked.error,
        },
      });
    };
    const poll = async () => {
      const state = localProjectState();
      if (state === "running") {
        recordRunning({
          observed_state: state,
        });
        return;
      }
      const elapsedMs = Date.now() - started;
      if (!stuckReported && elapsedMs >= stuck_after_ms) {
        if (await suppressFalseStuckIfRunning(state)) {
          return;
        }
        const blocked = await terminalBlockedStart();
        if (blocked) {
          recordBlockedStart({
            blocked,
            state,
            extraDetails: {
              stuck_after_ms,
              deadline_ms,
            },
          });
          return;
        }
        stuckReported = true;
        recordUxLatencyEvent({
          event_type: "project_start",
          metric: "project_start_running_stuck",
          duration_ms: elapsedUxMs(timer),
          project_id,
          host_id: projectHostId(),
          client_event_id,
          started_at: milestones.browser_started_at,
          segment,
          details: {
            ...details,
            browser_started_at: milestones.browser_started_at,
            start_rpc_returned_at: milestones.start_rpc_returned_at,
            lro_completed_at: milestones.lro_completed_at,
            observed_state: state,
            stuck_after_ms,
            deadline_ms,
          },
        });
      }
      if (elapsedMs >= deadline_ms) {
        if (await suppressFalseStuckIfRunning(state)) {
          return;
        }
        const blocked = await terminalBlockedStart();
        if (blocked) {
          recordBlockedStart({
            blocked,
            state,
            extraDetails: {
              stuck_after_ms,
              deadline_ms,
              timed_out_after_ms: deadline_ms,
            },
          });
          return;
        }
        recordUxLatencyEvent({
          event_type: "project_start",
          metric: "project_start_running_timeout",
          duration_ms: elapsedUxMs(timer),
          project_id,
          host_id: projectHostId(),
          client_event_id,
          started_at: milestones.browser_started_at,
          segment,
          details: {
            ...details,
            browser_started_at: milestones.browser_started_at,
            start_rpc_returned_at: milestones.start_rpc_returned_at,
            lro_completed_at: milestones.lro_completed_at,
            observed_state: state,
          },
        });
        return;
      }
      const timerId = setTimeout(
        () => void poll(),
        state === "starting" ? 250 : 1000,
      );
      (timerId as any).unref?.();
    };
    void poll();
  }

  // return true, if it actually started the project
  start_project = reuseInFlight(
    async (
      project_id: string,
      opts: {
        autostart?: boolean;
        onStartOp?: (op: { op_id?: string }) => void;
        waitForStart?: boolean;
        waitTimeoutMs?: number;
      } = {},
    ): Promise<boolean> => {
      if (!store.getIn(["project_map", project_id])) {
        return false;
      }
      await ensureProjectReduxRuntime();
      if (isProjectHardDeleting(store.getIn(["project_map", project_id]))) {
        const message = projectHardDeletingMessage();
        redux.getProjectActions(project_id)?.setState({
          control_error: message,
        });
        alert_message({ type: "warning", message, timeout: 12 });
        return false;
      }
      const lifecycleState = store.getIn([
        "project_map",
        project_id,
        "state",
        "state",
      ]) as string | undefined;
      if (lifecycleState === "starting" || lifecycleState === "running") {
        return false;
      }
      const assignedHostId = store.getIn([
        "project_map",
        project_id,
        "host_id",
      ]) as string | undefined;
      if (assignedHostId) {
        const cachedHostInfo = store.get("host_info")?.get(assignedHostId);
        let hostInfo = cachedHostInfo;
        let hostState = evaluateHostOperational(hostInfo as any);
        if (hostState.state === "unavailable") {
          const updatedAt = cachedHostInfo?.get?.("updated_at");
          const fresh =
            typeof updatedAt === "number" &&
            Date.now() - updatedAt < ProjectsActions.HOST_INFO_TTL_MS;
          if (!fresh) {
            hostInfo = await this.ensure_host_info(assignedHostId, true);
            hostState = evaluateHostOperational(hostInfo as any);
          }
        } else {
          // Host availability is also enforced by the start RPC. Refresh an
          // operational or missing cache in parallel instead of adding a
          // control-plane round trip to every normal start.
          void this.ensure_host_info(assignedHostId);
        }
        if (
          hostState.state === "unavailable" &&
          isHostRecoveryTransient(hostInfo as any)
        ) {
          hostInfo = await this.waitForAssignedHostRecovery({
            host_id: assignedHostId,
            hostInfo,
            project_id,
          });
          hostState = evaluateHostOperational(hostInfo as any);
          const currentLifecycleState = store.getIn([
            "project_map",
            project_id,
            "state",
            "state",
          ]) as string | undefined;
          if (
            currentLifecycleState === "starting" ||
            currentLifecycleState === "running"
          ) {
            return false;
          }
        }
        if (hostState.state === "unavailable") {
          const hostName = hostLabel(hostInfo as any, assignedHostId);
          const reason = hostState.reason ?? "Assigned host is unavailable.";
          const recovering = isHostRecoveryTransient(hostInfo as any);
          const message = recovering
            ? `${hostName} is still reconnecting (${reason}). CoCalc will keep monitoring it; try starting the project again shortly.`
            : `Cannot start project because ${hostName} is unavailable (${reason}). Open Settings and move this project to an available host, or start the assigned host.`;
          redux
            .getProjectActions(project_id)
            ?.setState({ control_error: message });
          alert_message({
            type: recovering ? "warning" : "error",
            message,
            timeout: 20,
          });
          return false;
        }
      } else {
        const hostAssigned = await this.assignStartHostIfNeeded({
          project_id,
          autostart: opts.autostart === true,
        });
        if (!hostAssigned) {
          return false;
        }
      }

      if (lifecycleState === "archived") {
        await this.resetProjectRuntimeAfterArchiveCycle(project_id, {
          closeOpenFiles: false,
        });
      }

      const uxTimer = startUxTimer();
      const uxStartedAtMs = Date.now();
      const uxStartedAt = new Date(uxStartedAtMs).toISOString();
      const uxMilestones: ProjectStartUxMilestones = {
        browser_started_at: uxStartedAt,
        browser_started_at_ms: uxStartedAtMs,
      };
      const uxClientEventId = uuid();
      const uxSegment = this.classifyProjectStartUxSegment({
        project_id,
        initialState: lifecycleState,
      });
      const uxDetails = {
        autostart: opts.autostart === true,
        initial_state: lifecycleState,
        host_id:
          (store.getIn(["project_map", project_id, "host_id"]) as
            | string
            | undefined) ?? undefined,
        provisioned: store.getIn(["project_map", project_id, "provisioned"]),
      };
      // make an action request:
      this.project_log(project_id, {
        event: "project_start_requested",
      });
      const actions = redux.getProjectActions(project_id);
      try {
        this.optimisticProjectStateUpdate(project_id, "starting");
        const resp = await webapp_client.conat_client.hub.projects.start({
          project_id,
          ...(opts.autostart ? { autostart: true } : {}),
          wait: false,
        });
        const rpcReturnedAtMs = Date.now();
        uxMilestones.start_rpc_returned_at = new Date(
          rpcReturnedAtMs,
        ).toISOString();
        uxMilestones.start_rpc_returned_after_ms =
          rpcReturnedAtMs - uxStartedAtMs;
        actions.trackStartOp(resp);
        opts.onStartOp?.(resp);
        const applySucceededStart = (summary: ProjectStartCompletion) => {
          if (summary.status === "succeeded") {
            // The bay saves authoritative running state before publishing the
            // terminal LRO summary. Use that causal acknowledgement directly
            // for lifecycle convergence; the projection read repairs the rest
            // of the row in the background.
            this.projectStartSucceededStateUpdate(project_id, summary);
            void this.repairProjectProjection({
              kind: "project-ids",
              project_ids: [project_id],
              reason: "project-start",
            }).catch((err) => {
              logger.debug("project start projection repair failed", {
                project_id,
                op_id: resp?.op_id,
                error: `${err}`,
              });
            });
          }
          return summary;
        };
        const startConvergence =
          resp.terminal_status === "succeeded"
            ? Promise.resolve(
                applySucceededStart({
                  status: "succeeded",
                }),
              )
            : this.waitForProjectStartOp({
                op: resp,
                timeout_ms: opts.waitTimeoutMs,
              }).then(applySucceededStart);
        const rawTelemetryCompletion =
          resp.terminal_status === "succeeded" && resp.op_id
            ? webapp_client.conat_client.hub.lro
                .get({ op_id: resp.op_id })
                .catch(() => undefined)
            : startConvergence;
        const telemetryCompletion = rawTelemetryCompletion.then((summary) => {
          if (summary && isTerminal(summary.status)) {
            const completedAtMs = Date.now();
            uxMilestones.lro_completed_at = new Date(
              completedAtMs,
            ).toISOString();
            uxMilestones.lro_completed_at_ms = completedAtMs;
            uxMilestones.lro_completed_after_ms = completedAtMs - uxStartedAtMs;
          }
          return summary;
        });
        this.recordProjectStartUxLatencyWhenRunning({
          project_id,
          timer: uxTimer,
          client_event_id: uxClientEventId,
          segment: uxSegment,
          op_id: resp?.op_id,
          completion: telemetryCompletion,
          milestones: uxMilestones,
          details: {
            ...uxDetails,
            op_id: resp?.op_id,
          },
          deadline_ms: opts.waitTimeoutMs,
        });
        const host_id = store.getIn(["project_map", project_id, "host_id"]) as
          | string
          | undefined;
        if (host_id) {
          void this.ensure_host_info(host_id, true);
        }
        if (opts.waitForStart) {
          const summary = await startConvergence;
          if (summary.status !== "succeeded") {
            throw Error(summary.error ?? `project start ${summary.status}`);
          }
        } else {
          void startConvergence.catch((err) => {
            // Scheduled lifecycle reconciliation remains the fallback when a
            // browser misses or loses the terminal LRO stream.
            console.warn("project start LRO convergence failed", {
              project_id,
              op_id: resp?.op_id,
              err: `${err}`,
            });
          });
        }
      } catch (err) {
        recordUxLatencyEvent({
          event_type: "project_start",
          metric: "project_start_request_failed",
          duration_ms: elapsedUxMs(uxTimer),
          project_id,
          host_id:
            (store.getIn(["project_map", project_id, "host_id"]) as
              | string
              | undefined) ?? undefined,
          client_event_id: uxClientEventId,
          started_at: uxStartedAt,
          segment: uxSegment,
          details: {
            ...uxDetails,
            error: `${err}`,
          },
        });
        if (extractRuntimeSponsorDenial(err)) {
          actions.setState({ control_error: "" });
        } else {
          actions.setState({
            control_error: `Error starting project -- ${err}`,
          });
        }
        this.optimisticProjectStateUpdate(
          project_id,
          lifecycleState ?? "opened",
        );
        throw err;
      }
      actions.setState({ control_error: "" });
      this.scheduleProjectLifecycleReconcile({
        project_id,
        optimisticState: "starting",
        reason: "start_project",
      });

      return true;
    },
  );

  private async assignStartHostIfNeeded({
    project_id,
    autostart,
  }: {
    project_id: string;
    autostart: boolean;
  }): Promise<boolean> {
    if (!getProjectRuntimeCapabilities().host_placement) {
      return true;
    }
    if (store.getIn(["project_map", project_id, "host_id"])) {
      return true;
    }
    const projectRegion = preferredProjectRegionFromCustomize();
    let hosts;
    try {
      hosts = await webapp_client.conat_client.hub.hosts.listHosts({
        catalog: true,
      });
    } catch (err) {
      const message = `Unable to load project hosts -- ${err}`;
      redux.getProjectActions(project_id)?.setState({ control_error: message });
      alert_message({ type: "error", message, timeout: 20 });
      return false;
    }
    const { recommendProjectHosts } = await loadWithRetry(
      async () =>
        await import("@cocalc/frontend/hosts/project-host-recommendations"),
      { name: "project host recommendations" },
    );
    const recommendations = recommendProjectHosts({
      hosts,
      projectRegion,
    });
    const sameRegion = recommendations.projectRegionCandidates[0];
    if (sameRegion) {
      await this.assign_project_to_host(project_id, sameRegion.host.id);
      return true;
    }
    if (recommendations.remoteCandidates.length === 0) {
      const message =
        "No available project hosts can run this project. Start or provision a project host, then try again.";
      redux.getProjectActions(project_id)?.setState({ control_error: message });
      alert_message({ type: "warning", message, timeout: 20 });
      return false;
    }
    if (autostart) {
      const message =
        "This project is not assigned to a host, and no available host exists in your nearest region. Click Start to choose a host in another region.";
      redux.getProjectActions(project_id)?.setState({ control_error: message });
      return false;
    }
    const { selectHostForProjectStart } = await loadWithRetry(
      async () =>
        await import("@cocalc/frontend/hosts/select-host-for-project-start"),
      { name: "project host selection" },
    );
    const selected = await selectHostForProjectStart({ projectRegion });
    if (!selected?.host_id) {
      return false;
    }
    await this.assign_project_to_host(project_id, selected.host_id);
    return true;
  }

  private waitForProjectStartOp = async ({
    op,
    timeout_ms = 20 * 60 * 1000,
  }: {
    op: {
      op_id?: string;
      scope_type?: LroSummary["scope_type"];
      scope_id?: string;
      stream_name?: string;
    };
    timeout_ms?: number;
  }): Promise<LroSummary> => {
    if (!op.op_id || !op.scope_type) {
      throw Error("project start operation did not return an LRO reference");
    }
    try {
      return await webapp_client.conat_client.lroWait({
        op_id: op.op_id,
        stream_name: op.stream_name,
        scope_type: op.scope_type,
        scope_id: op.scope_id,
        timeout_ms,
      });
    } catch (err) {
      const summary = await webapp_client.conat_client.hub.lro.get({
        op_id: op.op_id,
      });
      if (summary && isTerminal(summary.status)) {
        return summary;
      }
      throw err;
    }
  };

  private resetProjectRuntimeAfterArchiveCycle = async (
    project_id: string,
    opts: {
      closeOpenFiles?: boolean;
    } = {},
  ) => {
    const host_id = store.getIn(["project_map", project_id, "host_id"]) as
      | string
      | undefined;
    webapp_client.conat_client.releaseProjectHostRouting({ project_id });
    if (host_id) {
      webapp_client.conat_client.refreshProjectHostRouting({
        source_host_id: host_id,
        dest_host_id: host_id,
      });
      await this.ensure_host_info(host_id, true);
    }
    const projectActions = redux.getProjectActions(project_id) as
      | {
          clearFilesystemClient?: () => void;
          close_all_files?: () => void;
          set_active_tab?: (
            tab: string,
            opts?: { change_history?: boolean },
          ) => void;
        }
      | undefined;
    projectActions?.clearFilesystemClient?.();
    if (opts.closeOpenFiles !== false) {
      projectActions?.close_all_files?.();
      projectActions?.set_active_tab?.("settings", {
        change_history: false,
      });
    }
  };

  // allow UI elements to open the move modal via project actions
  open_move_modal?: (project_id: string) => void;

  cloneProject = async ({
    project_id,
    title,
    grant_compute_vm_access = false,
  }: {
    project_id: string;
    title?: string;
    grant_compute_vm_access?: boolean;
  }) => {
    const project = redux
      .getStore("projects")
      .getIn(["project_map", project_id])
      ?.toJS();
    if (project == null) {
      throw Error("unknown project");
    }
    const inheritedVms = grant_compute_vm_access
      ? (
          await webapp_client.conat_client.hub.compute.listProjectVms({
            project_id,
          })
        ).filter(
          ({ owner_account_id }) =>
            owner_account_id === webapp_client.account_id,
        )
      : [];
    // this clones due to src_project_id
    const new_project_id = await webapp_client.project_client.create({
      title: title ?? `Clone of ${project.title}`,
      description: project?.description ?? "",
      src_project_id: project_id,
      rootfs_image: project.rootfs_image,
      rootfs_image_id: project.rootfs_image_id,
    });
    if (inheritedVms.length) {
      const { public_key } =
        await webapp_client.conat_client.hub.projects.generateProjectSshKeySecret(
          {
            browser_id: webapp_client.browser_id,
            project_id: new_project_id,
          },
        );
      for (const vm of inheritedVms) {
        await webapp_client.conat_client.hub.compute.grantVmProjectAccess({
          browser_id: webapp_client.browser_id,
          id_or_name: vm.id,
          project_id: new_project_id,
          ssh_public_key: public_key,
          idempotency_key: uuid(),
        });
      }
    }
    this.open_project({ project_id: new_project_id });
    return new_project_id;
  };

  private optimisticProjectStateUpdate = (
    project_id: string,
    state: string,
  ) => {
    // do optimistic update of local state, since several things like project
    // restart are so fas we won't see anything otherwise, which is very disturbing.
    const project_map = store.get("project_map");
    if (project_map != null) {
      const project = project_map.get(project_id)?.set(
        "state",
        fromJS({
          state,
          time: new Date(),
          source: "optimistic",
        }),
      );
      if (project != null) {
        this.setState({
          project_map: project_map.set(project_id, project),
        });
      }
    }
  };

  // The account project projection normally converges through its stream and
  // scheduled repairs. This direct routed read is a narrow fallback for a
  // browser that missed both while displaying startup progress.
  public reconcile_project_start_state = reuseInFlight(
    async (project_id: string): Promise<ProjectState | undefined> => {
      let authoritative: ProjectState | undefined;
      try {
        authoritative = (await withTimeout(
          webapp_client.conat_client.hub.projects.getProjectState({
            project_id,
          }),
          3_000,
        )) as ProjectState | undefined;
      } catch {
        return undefined;
      }
      if (authoritative?.state !== "running") {
        return authoritative;
      }
      const project_map = store.get("project_map");
      const project = project_map?.get(project_id);
      if (
        project_map == null ||
        project == null ||
        project.getIn(["state", "state"]) === "running"
      ) {
        return authoritative;
      }
      delete this.projectLifecycleReconcileTokens[project_id];
      this.setState({
        project_map: project_map.set(
          project_id,
          project.set(
            "state",
            fromJS({
              ...authoritative,
              state: "running",
              time:
                authoritative.time ?? authoritative.started_at ?? new Date(),
              source: "authoritative-project-state",
            }),
          ),
        ),
      } as ProjectsState);
      return authoritative;
    },
  );

  private projectStartSucceededStateUpdate = (
    project_id: string,
    summary: {
      finished_at?: LroSummary["finished_at"];
      updated_at?: LroSummary["updated_at"];
      created_at?: LroSummary["created_at"];
    },
  ) => {
    const project_map = store.get("project_map");
    const project = project_map?.get(project_id);
    if (project_map == null || project == null) {
      return;
    }
    const time =
      summary.finished_at ??
      summary.updated_at ??
      summary.created_at ??
      new Date();
    this.setState({
      project_map: project_map.set(
        project_id,
        project.set(
          "state",
          fromJS({
            state: "running",
            time,
            source: "project-start-lro",
          }),
        ),
      ),
    });
  };

  public mark_project_hard_delete_accepted = (
    project_id: string,
    op_id?: string,
  ) => {
    const project_map = store.get("project_map");
    if (project_map == null) return;
    const project = project_map.get(project_id);
    if (project == null) return;
    const nextState = (project.get("state") ?? Map<string, any>())
      .set("state", "deleting")
      .set("time", new Date())
      .set("hard_delete_op_id", op_id);
    this.setState({
      project_map: project_map.set(project_id, project.set("state", nextState)),
    } as ProjectsState);
  };

  private watchMoveLro = (
    actions: ReturnType<typeof redux.getProjectActions> | undefined,
    op: {
      op_id?: string;
      scope_type?: LroSummary["scope_type"];
      scope_id?: string;
    },
    logInfo: {
      project_id: string;
      source_host_id?: string;
      dest_host_id?: string;
      dest_project_region?: string;
    },
  ) => {
    if (!actions || !op?.op_id || !op.scope_type) {
      return;
    }
    const scope_id =
      op.scope_id ??
      (op.scope_type === "project" ? actions.project_id : undefined);
    if (!scope_id && op.scope_type !== "hub") {
      return;
    }
    const applySuccessfulMove = () => {
      actions.setState({ control_error: "" });
      this.noteProjectHostTransition(logInfo.project_id);
      const previous_host_id =
        logInfo.source_host_id ||
        (store.getIn(["project_map", logInfo.project_id, "host_id"]) as
          | string
          | undefined);
      if (logInfo.dest_host_id) {
        const project_map = store.get("project_map");
        const project = project_map?.get(logInfo.project_id);
        if (project_map && project) {
          let nextProject = project;
          if (project.get("host_id") !== logInfo.dest_host_id) {
            nextProject = nextProject.set("host_id", logInfo.dest_host_id);
          }
          if (
            logInfo.dest_project_region &&
            nextProject.get("region") !== logInfo.dest_project_region
          ) {
            nextProject = nextProject.set(
              "region",
              logInfo.dest_project_region,
            );
          }
          if (nextProject !== project) {
            this.setState({
              project_map: project_map.set(logInfo.project_id, nextProject),
            } as ProjectsState);
          }
        }
        if (logInfo.dest_project_region) {
          publishProjectDetailInvalidation({
            project_id: logInfo.project_id,
            fields: ["region"],
          });
        }
        void this.ensure_host_info(logInfo.dest_host_id, true);
      }
      // Do not eagerly recreate the synced projects table after a move
      // succeeds. The move path already patches the destination host and region
      // locally, and a lagging table refresh can rehydrate stale placement back
      // into project_map before the projection catches up.
      this.handleOpenProjectHostChange({
        project_id: logInfo.project_id,
        source_host_id: previous_host_id,
        dest_host_id: logInfo.dest_host_id,
      });
      this.scheduleProjectedProjectReconcile(
        logInfo.project_id,
        "project-move",
      );
      if (logInfo.dest_host_id) {
        void this.ackProjectedProjectHostAfterMove({
          project_id: logInfo.project_id,
          host_id: logInfo.dest_host_id,
        }).catch((err) => {
          console.warn("project move projection did not converge", {
            project_id: logInfo.project_id,
            host_id: logInfo.dest_host_id,
            err,
          });
        });
      }
    };
    void webapp_client.conat_client
      .lroWait({
        op_id: op.op_id,
        scope_type: op.scope_type,
        scope_id,
      })
      .then((summary) => {
        if (summary.status !== "succeeded") {
          const reason = summary.error ?? summary.status;
          const error = `Error move project -- ${reason}`;
          actions.setState({ control_error: error });
          return;
        }
        applySuccessfulMove();
      })
      .catch(async (err) => {
        try {
          const summary = await webapp_client.conat_client.hub.lro.get({
            op_id: op.op_id!,
          });
          if (summary?.status === "succeeded") {
            applySuccessfulMove();
            return;
          }
          if (
            summary &&
            summary.status !== "queued" &&
            summary.status !== "running"
          ) {
            const reason = summary.error ?? summary.status;
            actions.setState({
              control_error: `Error move project -- ${reason}`,
            });
            return;
          }
        } catch (recoverErr) {
          console.warn("watchMoveLro summary recovery failed", {
            op_id: op.op_id,
            err: `${recoverErr}`,
          });
        }
        const error = `Error move project -- ${err}`;
        actions.setState({ control_error: error });
      });
  };

  private checkOversizedFiles = async (
    opts: Parameters<
      typeof import("@cocalc/frontend/project/backups/oversized-files").checkOversizedFiles
    >[0],
  ) => {
    const { checkOversizedFiles } = await loadWithRetry(
      async () =>
        await import("@cocalc/frontend/project/backups/oversized-files"),
      { name: "backup file size check" },
    );
    return await checkOversizedFiles(opts);
  };

  private requestMoveProject = async ({
    project_id,
    dest_host_id,
    allow_offline,
    backup_region_cutover,
    allow_oversized_skip,
  }: {
    project_id: string;
    dest_host_id?: string;
    allow_offline?: boolean;
    backup_region_cutover?: boolean;
    allow_oversized_skip?: boolean;
  }): Promise<{
    op_id?: string;
    scope_type?: LroSummary["scope_type"];
    scope_id?: string;
  } | null> => {
    if (allow_oversized_skip == null) {
      const oversized = await this.checkOversizedFiles({
        project_id,
        title: "Move without these files?",
        okText: "Move and lose these files",
        consequence:
          "The moved project is restored from a backup, which cannot include these files. They will be permanently deleted along with the old copy of the project.",
      });
      if (!oversized.proceed) {
        return null;
      }
      allow_oversized_skip = oversized.allow_oversized_skip;
    }
    try {
      return await webapp_client.conat_client.hub.projects.moveProject({
        project_id,
        browser_id: webapp_client.browser_id,
        dest_host_id,
        allow_offline,
        backup_region_cutover,
        ...(allow_oversized_skip ? { allow_oversized_skip: true } : {}),
      });
    } catch (err) {
      if (!allow_offline) {
        const { confirmOfflineMove, parseOfflineMoveConfirmationError } =
          await loadWithRetry(
            async () => await import("./offline-move-confirmation"),
            { name: "offline project move confirmation" },
          );
        const payload = parseOfflineMoveConfirmationError(err);
        if (payload != null) {
          const proceed = await confirmOfflineMove(payload);
          if (!proceed) {
            return null;
          }
          return await this.requestMoveProject({
            project_id,
            dest_host_id,
            allow_offline: true,
            backup_region_cutover,
            allow_oversized_skip,
          });
        }
      }
      if (this.isTimeoutError(err)) {
        const op = await this.findRecentMoveOp({
          project_id,
          dest_host_id,
        });
        if (op) {
          console.warn(
            "requestMoveProject timed out but recovered recent move operation",
            { project_id, dest_host_id, op_id: op.op_id },
          );
          return op;
        }
      }
      throw err;
    }
  };

  private isTimeoutError(err: unknown): boolean {
    const text = `${err}`.toLowerCase();
    return (
      text.includes("timeout") ||
      text.includes("timed out") ||
      text.includes("code='408'") ||
      text.includes("code=408")
    );
  }

  private lroTime(summary: LroSummary): number {
    const candidate =
      summary.updated_at ?? summary.started_at ?? summary.created_at;
    const ts = new Date(candidate as any).getTime();
    return Number.isFinite(ts) ? ts : 0;
  }

  private findRecentMoveOp = async ({
    project_id,
    dest_host_id,
  }: {
    project_id: string;
    dest_host_id?: string;
  }): Promise<
    | {
        op_id: string;
        scope_type: LroSummary["scope_type"];
        scope_id: string;
      }
    | undefined
  > => {
    try {
      const ops = await webapp_client.conat_client.hub.lro.list({
        scope_type: "project",
        scope_id: project_id,
        include_completed: true,
      });
      const now = Date.now();
      const candidates = ops
        .filter((op) => op.kind === "project-move")
        .filter((op) => !op.dismissed_at)
        .filter((op) =>
          dest_host_id
            ? op.input?.dest_host_id == null ||
              op.input?.dest_host_id === dest_host_id
            : true,
        )
        .sort((a, b) => this.lroTime(b) - this.lroTime(a));
      const latest = candidates[0];
      if (!latest) return;
      if (now - this.lroTime(latest) > 3 * 60 * 1000) {
        return;
      }
      return {
        op_id: latest.op_id,
        scope_type: latest.scope_type,
        scope_id: latest.scope_id,
      };
    } catch (lookupErr) {
      console.warn("findRecentMoveOp failed", {
        project_id,
        dest_host_id,
        err: `${lookupErr}`,
      });
      return;
    }
  };

  // returns true, if it actually stopped the project
  stop_project = reuseInFlight(
    async (project_id: string, _force?: boolean): Promise<boolean> => {
      await ensureProjectReduxRuntime();
      const t0 = webapp_client.server_time().getTime();
      this.project_log(project_id, {
        event: "project_stop_requested",
      });
      const actions = redux.getProjectActions(project_id);
      try {
        await writeAndWaitForProjection({
          consumer: "projects",
          id: `project:${project_id}:stop`,
          name: "project.stop",
          write: () =>
            webapp_client.conat_client.hub.projects.stop({ project_id }),
          matchesProjection: () =>
            this.projectedProjectStopMatches({
              project_id,
              requestedAtMs: t0,
            }),
          repair: () =>
            this.repairProjectProjection({
              kind: "project-ids",
              project_ids: [project_id],
              reason: "project-stop",
            }),
        });
      } catch (err) {
        if (isProjectionConvergenceError(err, "project.stop")) {
          // The routed stop RPC completed; only this account's projection is late.
          logger.warn("project stop projection did not converge", {
            project_id,
            err,
          });
        } else {
          actions.setState({
            control_error: `Error stopping project -- ${err}`,
          });
          throw err;
        }
      }
      actions.setState({ control_error: "" });
      this.optimisticProjectStateUpdate(project_id, "opened");
      this.scheduleProjectedProjectReconcile(project_id, "project-stop");
      this.project_log(project_id, {
        event: "project_stopped",
        duration_ms: webapp_client.server_time().getTime() - t0,
        ...store.classify_project(project_id),
      });
      return true;
    },
  );

  // Stop several projects with one stopProjects call per
  // MAX_BULK_PROJECT_CONTROL projects. Each result is shown on its project as
  // a single stop_project would; per-project failures are returned, not
  // thrown.
  stop_projects = async (
    project_ids: string[],
  ): Promise<BulkProjectControlResult[]> => {
    await ensureProjectReduxRuntime();
    const t0 = webapp_client.server_time().getTime();
    for (const project_id of project_ids) {
      void this.project_log(project_id, { event: "project_stop_requested" });
    }
    const results = await this.bulkProjectControl(
      project_ids,
      async (chunk) =>
        await webapp_client.conat_client.hub.projects.stopProjects({
          project_ids: chunk,
          timeout: bulkProjectControlTimeout(chunk.length),
        }),
    );
    for (const result of results) {
      const { project_id } = result;
      const actions = redux.getProjectActions(project_id);
      if (!result.ok) {
        actions?.setState({
          control_error: `Error stopping project -- ${result.error}`,
        });
        continue;
      }
      actions?.setState({ control_error: "" });
      this.optimisticProjectStateUpdate(project_id, "opened");
      this.scheduleProjectedProjectReconcile(project_id, "project-stop");
      void this.project_log(project_id, {
        event: "project_stopped",
        duration_ms: webapp_client.server_time().getTime() - t0,
        ...store.classify_project(project_id),
      });
    }
    return results;
  };

  // Restart several projects with one restartProjects call per
  // MAX_BULK_PROJECT_CONTROL projects; it returns once each restart is
  // queued. Each project's restart is its own intent, as in restart_project,
  // so overlapping restarts of a project show only the latest outcome.
  // Per-project failures are returned, not thrown.
  restart_projects = async (
    project_ids: string[],
  ): Promise<BulkProjectControlResult[]> => {
    const intents = new globalThis.Map(
      project_ids.map((project_id) => [
        project_id,
        this.beginProjectRestart(project_id, uuid()),
      ]),
    );
    try {
      await ensureProjectReduxRuntime();
    } catch (err) {
      for (const intent of intents.values()) intent.abandon();
      throw err;
    }
    const refused: BulkProjectControlResult[] = [];
    const toRestart: string[] = [];
    for (const [project_id, intent] of intents) {
      if (intent.start()) {
        toRestart.push(project_id);
      } else {
        refused.push({
          project_id,
          ok: false,
          error: projectHardDeletingMessage(),
        });
      }
    }
    // Server-side idempotency for a retry of this bulk call.
    const request_id = uuid();
    const results = await this.bulkProjectControl(
      toRestart,
      async (chunk) =>
        await webapp_client.conat_client.hub.projects.restartProjects({
          project_ids: chunk,
          request_id,
          timeout: bulkProjectControlTimeout(chunk.length),
        }),
    );
    for (const result of results) {
      const intent = intents.get(result.project_id);
      if (result.ok) {
        intent?.succeeded(
          {
            op_id: result.op_id,
            scope_type: "project",
            scope_id: result.project_id,
          },
          "restart_projects",
        );
      } else {
        intent?.failed(result.error);
      }
    }
    return [...refused, ...results];
  };

  // Run a bulk project control call per chunk of at most
  // MAX_BULK_PROJECT_CONTROL projects. A chunk whose call fails as a whole
  // reports that error for each of its projects.
  private bulkProjectControl = async (
    project_ids: string[],
    call: (chunk: string[]) => Promise<BulkProjectControlResult[]>,
  ): Promise<BulkProjectControlResult[]> => {
    const results: BulkProjectControlResult[] = [];
    for (let i = 0; i < project_ids.length; i += MAX_BULK_PROJECT_CONTROL) {
      const chunk = project_ids.slice(i, i + MAX_BULK_PROJECT_CONTROL);
      try {
        results.push(...(await call(chunk)));
      } catch (err) {
        for (const project_id of chunk) {
          results.push({ project_id, ok: false, error: `${err}` });
        }
      }
    }
    return results;
  };

  private createBackupAndWaitForArchive = async (
    project_id: string,
  ): Promise<void> => {
    const projectActions = redux.getProjectActions(project_id) as
      | {
          trackBackupOp?: (op: {
            op_id?: string;
            scope_type?: LroSummary["scope_type"];
            scope_id?: string;
          }) => void;
        }
      | undefined;
    const op = await webapp_client.conat_client.hub.projects.createBackup({
      project_id,
    });
    projectActions?.trackBackupOp?.(op);
    const summary = await webapp_client.conat_client.lroWait({
      op_id: op.op_id,
      scope_type: op.scope_type,
      scope_id: op.scope_id,
    });
    if (summary.status !== "succeeded") {
      throw Error(summary.error ?? `backup ${summary.status}`);
    }
  };

  // Advisory only: the server always makes its own frozen final backup before
  // it deletes anything from a live host. A backup here just keeps that final
  // backup small enough to finish within the archive call.
  //
  // Returns the precondition the owning bay must confirm when the final
  // backup was skipped because this client saw the host deprovisioned: its
  // view may be stale, and archiving a project that moved to a live host
  // without its normal checks could lose newer changes.
  private ensureArchiveBackupFresh = async (
    project_id: string,
    actions?: { setState?: (next: any) => void },
  ): Promise<{ require_deprovisioned_host_id?: string } | undefined> => {
    const lifecycleState = store.getIn([
      "project_map",
      project_id,
      "state",
      "state",
    ]) as string | undefined;
    const lastEdited = store.getIn([
      "project_map",
      project_id,
      "last_edited",
    ]) as Date | undefined;
    const lastBackup = store.getIn([
      "project_map",
      project_id,
      "last_backup",
    ]) as Date | undefined;
    const host_id = store.getIn(["project_map", project_id, "host_id"]) as
      | string
      | undefined;

    if (host_id) {
      await this.ensure_host_info(host_id, true);
      const hostInfo = store.get("host_info")?.get(host_id);
      const hostStatus = `${hostInfo?.get?.("status") ?? ""}`
        .trim()
        .toLowerCase();
      const hostOperational = evaluateHostOperational(hostInfo);
      if (hostStatus === "deprovisioned") {
        actions?.setState?.({
          control_status: "Archiving project from deprovisioned host...",
        });
        await this.project_log(project_id, {
          event: "project_archive_backup_skipped",
          reason: "host_deprovisioned",
          host_id,
          backup_time:
            lastBackup instanceof Date ? lastBackup.toISOString() : undefined,
        });
        return { require_deprovisioned_host_id: host_id };
      }
      if (hostOperational.state === "unavailable") {
        actions?.setState?.({
          control_status:
            "Archiving project using the latest available backup...",
        });
        const backupDescription =
          lastBackup instanceof Date
            ? `the latest available backup from ${lastBackup.toLocaleString()}`
            : "the latest available backup";
        alert_message({
          type: "warning",
          message: `The assigned host ${hostLabel(
            hostInfo,
            host_id,
          )} is unavailable, so CoCalc cannot create a final backup. Archiving will use ${backupDescription}; newer edits may be lost.`,
          timeout: 20,
        });
        await this.project_log(project_id, {
          event: "project_archive_backup_skipped",
          reason: "host_unavailable",
          host_id,
          host_status: hostStatus || hostOperational.status,
          last_edited:
            lastEdited instanceof Date ? lastEdited.toISOString() : undefined,
          backup_time:
            lastBackup instanceof Date ? lastBackup.toISOString() : undefined,
        });
        return;
      }
    }

    let latestBackupTime = lastBackup instanceof Date ? lastBackup : undefined;
    try {
      const { getBackups } = await loadWithRetry(
        async () => await import("@cocalc/frontend/project/archive-info"),
        { name: "project archive information" },
      );
      const backups = await getBackups({
        project_id,
        indexed_only: true,
      });
      for (const backup of backups) {
        const time =
          backup.time instanceof Date
            ? backup.time
            : new Date(`${backup.time}`);
        if (
          Number.isFinite(time.getTime()) &&
          (latestBackupTime == null || time > latestBackupTime)
        ) {
          latestBackupTime = time;
        }
      }
    } catch {
      // The project row is authoritative enough for archive freshness. Backup
      // browsing may be temporarily unavailable during host maintenance.
    }

    const backupCoversLatestEdits =
      latestBackupTime != null &&
      (!(lastEdited instanceof Date) || latestBackupTime >= lastEdited);
    if (backupCoversLatestEdits) {
      // Skips only the extra backup; the server still makes the final one.
      const backupTime = latestBackupTime;
      actions?.setState?.({ control_status: "Archiving project..." });
      await this.project_log(project_id, {
        event: "project_archive_backup_reused",
        backup_time: backupTime?.toISOString(),
      });
      return;
    }

    if (lifecycleState === "running" || lifecycleState === "starting") {
      actions?.setState?.({
        control_status: "Stopping project before final backup...",
      });
      await this.stop_project(project_id);
    }

    actions?.setState?.({
      control_status: "Creating final backup before archive...",
    });
    await this.project_log(project_id, {
      event: "project_archive_backup_requested",
      last_edited:
        lastEdited instanceof Date ? lastEdited.toISOString() : undefined,
      backup_time: latestBackupTime?.toISOString(),
    });
    await this.createBackupAndWaitForArchive(project_id);
  };

  private async getLatestIndexedBackupTime(
    project_id: string,
  ): Promise<Date | undefined> {
    try {
      const { getBackups } = await loadWithRetry(
        async () => await import("@cocalc/frontend/project/archive-info"),
        { name: "project archive information" },
      );
      const backups = await getBackups({ project_id });
      let latestBackupTime: Date | undefined;
      for (const backup of backups) {
        const time =
          backup.time instanceof Date
            ? backup.time
            : new Date(`${backup.time}`);
        if (
          Number.isFinite(time.getTime()) &&
          (latestBackupTime == null || time > latestBackupTime)
        ) {
          latestBackupTime = time;
        }
      }
      return latestBackupTime;
    } catch {
      return undefined;
    }
  }

  archive_project = reuseInFlight(async (project_id: string): Promise<void> => {
    await ensureProjectReduxRuntime();
    this.project_log(project_id, {
      event: "project_archive_requested",
    });
    const actions = redux.getProjectActions(project_id);
    try {
      actions?.setState?.({
        control_error: "",
        control_status: "Checking backups before archive...",
      });
      const { allow_oversized_skip, proceed } = await this.checkOversizedFiles({
        project_id,
        title: "Archive without these files?",
        okText: "Archive and lose these files",
        consequence:
          "Archiving removes the project's files from its host and keeps only its backup, so these files will be permanently deleted.",
      });
      if (!proceed) {
        actions?.setState?.({ control_status: "" });
        return;
      }
      const precondition = await this.ensureArchiveBackupFresh(
        project_id,
        actions,
      );
      actions?.setState?.({ control_status: "Archiving project..." });
      await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:archive`,
        name: "project.archive",
        write: () =>
          webapp_client.conat_client.hub.projects.archiveProject({
            project_id,
            timeout: ProjectsActions.ARCHIVE_RPC_TIMEOUT_MS,
            ...(precondition ?? {}),
            ...(allow_oversized_skip ? { allow_oversized_skip: true } : {}),
          }),
        matchesProjection: () =>
          this.projectedProjectStateMatches({
            project_id,
            states: ["archived"],
          }),
        repair: () =>
          this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "project-archive",
          }),
      });
    } catch (err) {
      actions?.setState({
        control_status: "",
        control_error: `Error archiving project -- ${err}`,
      });
      throw err;
    }
    actions?.setState({ control_error: "", control_status: "" });
    const latestBackupTime = await this.getLatestIndexedBackupTime(project_id);
    this.optimisticProjectStateUpdate(project_id, "archived");
    if (latestBackupTime != null) {
      const project_map = store.get("project_map");
      if (project_map?.has(project_id)) {
        this.setState({
          project_map: project_map.setIn(
            [project_id, "last_backup"],
            latestBackupTime,
          ),
        } as ProjectsState);
      }
    }
    await this.resetProjectRuntimeAfterArchiveCycle(project_id, {
      closeOpenFiles: true,
    });
    this.scheduleProjectedProjectReconcile(project_id, "project-archive");
    this.project_log(project_id, {
      event: "project_archived",
      ...store.classify_project(project_id),
    });
  });

  move_project = reuseInFlight(async (project_id: string): Promise<boolean> => {
    await ensureProjectReduxRuntime();
    const actions = redux.getProjectActions(project_id);
    try {
      const resp = await this.requestMoveProject({ project_id });
      if (!resp) {
        return false;
      }
      actions.trackMoveOp(resp);
      this.watchMoveLro(actions, resp, {
        project_id,
        source_host_id: store.getIn(["project_map", project_id, "host_id"]) as
          | string
          | undefined,
      });
    } catch (err) {
      const error = `Error move project -- ${err}`;
      if (!isFreshAuthRequiredError(err)) {
        actions.setState({ control_error: error });
      }
      throw err;
    }
    return true;
  });

  move_project_to_host = reuseInFlight(
    async (
      project_id: string,
      dest_host_id: string,
      opts?: {
        backup_region_cutover?: boolean;
        dest_project_region?: string;
      },
    ): Promise<boolean> => {
      const current_host = store.getIn(["project_map", project_id, "host_id"]);
      if (dest_host_id === current_host) return true;
      await ensureProjectReduxRuntime();
      const actions = redux.getProjectActions(project_id);
      try {
        const resp = await this.requestMoveProject({
          project_id,
          dest_host_id,
          backup_region_cutover: opts?.backup_region_cutover,
        });
        if (!resp) {
          return false;
        }
        actions?.trackMoveOp(resp);
        this.watchMoveLro(actions, resp, {
          project_id,
          source_host_id:
            typeof current_host === "string" ? current_host : undefined,
          dest_host_id,
          dest_project_region: opts?.dest_project_region,
        });
      } catch (err) {
        const error = `Error move project -- ${err}`;
        console.log(error);
        if (!isFreshAuthRequiredError(err)) {
          actions?.setState({ control_error: error });
        }
        throw err;
      }
      return true;
    },
  );

  assign_project_to_host = reuseInFlight(
    async (project_id: string, dest_host_id: string): Promise<boolean> => {
      const current_host = store.getIn(["project_map", project_id, "host_id"]);
      if (dest_host_id === current_host) return true;
      await ensureProjectReduxRuntime();
      if (current_host) {
        return await this.move_project_to_host(project_id, dest_host_id);
      }
      const actions = redux.getProjectActions(project_id);
      try {
        await writeAndWaitForProjection({
          consumer: "projects",
          id: `project:${project_id}:assign-host:${dest_host_id}`,
          name: "project.assign_host",
          write: () =>
            webapp_client.conat_client.hub.projects.assignProjectHost({
              project_id,
              dest_host_id,
            }),
          matchesProjection: () =>
            this.projectedProjectHostMatches({
              project_id,
              host_id: dest_host_id,
            }),
          repair: () =>
            this.repairProjectProjection({
              kind: "project-ids",
              project_ids: [project_id],
              reason: "project-move",
            }),
        });
        actions?.setState({ control_error: "" });
        const project_map = store.get("project_map");
        if (project_map?.has(project_id)) {
          this.setState({
            project_map: project_map.setIn(
              [project_id, "host_id"],
              dest_host_id,
            ),
          } as ProjectsState);
        }
        await this.ensure_host_info(dest_host_id, true);
      } catch (err) {
        if (isProjectAlreadyAssignedError(err)) {
          await this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "project-move",
          });
          const authoritative_host_id = store.getIn([
            "project_map",
            project_id,
            "host_id",
          ]);
          if (typeof authoritative_host_id === "string") {
            actions?.setState({ control_error: "" });
            if (authoritative_host_id === dest_host_id) {
              await this.ensure_host_info(dest_host_id, true);
              return true;
            }
            return await this.move_project_to_host(project_id, dest_host_id);
          }
        }
        const error = `Error assign project host -- ${err}`;
        actions?.setState({ control_error: error });
        throw err;
      }
      return true;
    },
  );

  restart_project = async (project_id: string, _options?): Promise<void> => {
    // Each invocation is a distinct user intent; the server deduplicates retries
    // of this invocation using the UUID captured below.
    const restartRequestId = uuid();
    const intent = this.beginProjectRestart(project_id, restartRequestId);
    try {
      await ensureProjectReduxRuntime();
    } catch (err) {
      intent.abandon();
      throw err;
    }
    if (!intent.start()) {
      return;
    }
    let resp;
    try {
      resp = await writeAndWaitForProjection({
        consumer: "projects",
        id: `project:${project_id}:restart:${restartRequestId}`,
        name: "project.restart",
        write: () =>
          webapp_client.conat_client.hub.projects.restart({
            project_id,
            restart_request_id: restartRequestId,
            wait: false,
          }),
        matchesProjection: () =>
          this.projectedProjectStateMatches({
            project_id,
            states: ["starting", "running"],
          }),
        repair: async () => {
          if (!intent.isLatest()) {
            return;
          }
          await this.repairProjectProjection({
            kind: "project-ids",
            project_ids: [project_id],
            reason: "project-start",
          });
        },
      });
    } catch (err) {
      intent.failed(err);
      throw err;
    }
    intent.succeeded(resp, "restart_project");
  };

  // One user intent to restart a project, from restart_project or
  // restart_projects. Intents can overlap (a second click, a bulk restart
  // finishing after a single one): only the latest may show its outcome, and
  // a failure restores the state from before the first of them.
  private beginProjectRestart(project_id: string, token: string) {
    this.latestRestartRequestId.set(project_id, token);
    const isLatest = () =>
      this.latestRestartRequestId.get(project_id) === token;
    const forget = () => {
      this.latestRestartRequestId.delete(project_id);
      this.restartLifecycleBaseline.delete(project_id);
    };
    const projectActions = () => redux.getProjectActions(project_id);
    const clearRestartRequest = () => {
      if (!isLatest()) {
        return;
      }
      projectActions()?.setState({ restart_request: undefined });
      forget();
    };
    return {
      isLatest,
      // Before an early failure, e.g. loading the project runtime.
      abandon: () => {
        if (isLatest()) {
          forget();
        }
      },
      // Show the restart as requested. False if the project is being hard
      // deleted, which is reported here; nothing should be sent then.
      start: (): boolean => {
        this.projectLifecycleReconcileTokens[project_id] =
          (this.projectLifecycleReconcileTokens[project_id] ?? 0) + 1;
        if (isProjectHardDeleting(store.getIn(["project_map", project_id]))) {
          if (!isLatest()) {
            return false;
          }
          forget();
          const message = projectHardDeletingMessage();
          projectActions()?.setState({ control_error: message });
          alert_message({ type: "warning", message, timeout: 12 });
          return false;
        }
        if (!this.restartLifecycleBaseline.has(project_id)) {
          this.restartLifecycleBaseline.set(
            project_id,
            store.getIn(["project_map", project_id, "state", "state"]) as
              | string
              | undefined,
          );
        }
        this.project_log(project_id, {
          event: "project_restart_requested",
        });
        if (isLatest()) {
          projectActions()?.setState({
            restart_request: Map({
              token,
              requested_at: new Date().toISOString(),
            }),
          });
          this.optimisticProjectStateUpdate(project_id, "starting");
        }
        return true;
      },
      succeeded: (
        op: {
          op_id?: string;
          scope_type?: "project" | "account" | "host" | "hub";
          scope_id?: string;
        },
        reason: string,
      ) => {
        if (!isLatest()) {
          return;
        }
        const actions = projectActions();
        actions?.trackStartOp(op);
        setTimeout(clearRestartRequest, PROJECT_RESTART_REQUEST_VISIBLE_MS);
        this.scheduleProjectLifecycleReconcile({
          project_id,
          optimisticState: "starting",
          reason,
        });
        actions?.setState({ control_error: "" });
      },
      failed: (err: unknown) => {
        if (!isLatest()) {
          return;
        }
        const actions = projectActions();
        actions?.setState({ restart_request: undefined });
        this.optimisticProjectStateUpdate(
          project_id,
          this.restartLifecycleBaseline.get(project_id) ?? "running",
        );
        actions?.setState({
          control_error: `Error restarting project -- ${err}`,
        });
        forget();
      },
    };
  }

  // Explicitly set whether or not project is hidden for the given account
  // (hide=true means hidden)
  public async set_projects_hide(
    account_id: string,
    project_ids: string[],
    hide: boolean,
  ): Promise<void> {
    const projectIds = Array.from(
      new globalThis.Set(project_ids.map((id) => `${id ?? ""}`.trim())),
    ).filter(Boolean);
    const before = new globalThis.Map<string, boolean | undefined>();
    for (const project_id of projectIds) {
      before.set(
        project_id,
        store.getIn(["project_map", project_id, "users", account_id, "hide"]),
      );
      this.setProjectLocalUserHide(project_id, account_id, hide);
    }

    let results: Awaited<
      ReturnType<
        typeof webapp_client.conat_client.hub.projects.setProjectsHidden
      >
    >;
    try {
      results = await webapp_client.conat_client.hub.projects.setProjectsHidden(
        {
          project_ids: projectIds,
          hide,
        },
      );
    } catch (err) {
      for (const project_id of projectIds) {
        this.setProjectLocalUserHide(
          project_id,
          account_id,
          before.get(project_id),
        );
      }
      const message = `Error ${hide ? "hiding" : "unhiding"} projects -- ${err}`;
      alert_message({ type: "error", message });
      throw err;
    }

    const failures = results.filter((result) => !result.success);
    for (const result of failures) {
      this.setProjectLocalUserHide(
        result.project_id,
        account_id,
        before.get(result.project_id),
      );
    }
    for (const result of results) {
      if (result.success) {
        void this.project_log(result.project_id, {
          event: hide ? "hide_project" : "unhide_project",
        });
      }
    }
    if (failures.length > 0) {
      const details = failures
        .map(
          (result) =>
            `${result.project_id}: ${result.error ?? "unknown error"}`,
        )
        .join("\n");
      const message = `Some projects could not be ${hide ? "hidden" : "unhidden"}:\n${details}`;
      alert_message({ type: "error", message });
      throw new Error(message);
    }
  }

  public async set_project_hide(
    account_id: string,
    project_id: string,
    hide: boolean,
  ): Promise<void> {
    await this.set_projects_hide(account_id, [project_id], hide);
  }

  // Toggle whether or not project is hidden project
  public async toggle_hide_project(project_id: string): Promise<void> {
    const account_id = this.redux.getStore("account").get_account_id();
    const hide = store.is_hidden_from(project_id, account_id);
    await this.set_project_hide(account_id, project_id, !hide);
  }

  public async hard_delete_project(project_id: string): Promise<{
    op_id: string;
  }> {
    const op = await webapp_client.conat_client.hub.projects.hardDeleteProject({
      project_id,
      browser_id: webapp_client.browser_id,
    });
    this.mark_project_hard_delete_accepted(project_id, op.op_id);
    await this.project_log(project_id, { event: "delete_project" });
    return op;
  }

  public display_hidden_projects(hidden: boolean): void {
    this.setState({ hidden });
  }

  public toggle_hashtag(filter: string, tag: string): void {
    let selected_hashtags = store.get("selected_hashtags");
    let hashtags = selected_hashtags.get(filter, Set<string>());
    if (hashtags.has(tag)) {
      hashtags = hashtags.delete(tag);
    } else {
      hashtags = hashtags.add(tag);
    }
    selected_hashtags = selected_hashtags.set(filter, hashtags);
    this.setState({ selected_hashtags });
  }

  // Set which project row is expanded in the projects table
  public set_expanded_project(project_id?: string): void {
    this.setState({ expanded_project_id: project_id });
  }

  // Toggle expanded state for a project row in the projects table
  public toggle_expanded_project(project_id: string): void {
    const current = store.get("expanded_project_id");
    if (current === project_id) {
      this.setState({ expanded_project_id: undefined });
    } else {
      this.setState({ expanded_project_id: project_id });
    }
  }
}

// Register projects actions
export function init() {
  redux.createActions("projects", ProjectsActions);
}

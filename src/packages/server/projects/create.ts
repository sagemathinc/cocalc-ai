/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";
import { billingEnforcementBlocksPlacement } from "@cocalc/server/project-host/spend-enforcement";
import { setProjectMembershipAuditContext } from "@cocalc/database/postgres/schema/project-membership-audit";
import { isValidUUID } from "@cocalc/util/misc";
import { v4 } from "uuid";
import getLogger from "@cocalc/backend/logger";
import { getProject } from "@cocalc/server/projects/control";
import {
  type CourseInfo,
  type CreateProjectOptions,
} from "@cocalc/util/db-schema/projects";
import { delay } from "awaiting";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { getProjectFileServerClient } from "@cocalc/server/conat/file-server-client";
import {
  computePlacementPermission,
  getUserHostTier,
} from "@cocalc/server/project-host/placement";
import { getHostAccessForAccount } from "@cocalc/server/project-host/access";
import { resolveMembershipForAccount } from "@cocalc/server/membership/resolve";
import {
  assertCanIncreaseAccountStorage,
  assertCanOwnAdditionalProject,
} from "@cocalc/server/membership/project-limits";
import { assertClusterAccountTrustedForProductAccess } from "@cocalc/server/inter-bay/accounts";
import { assertCanSelectProjectRootfsImage } from "@cocalc/server/membership/rootfs-limits";
import {
  cloneProjectRootfsStates,
  initializeProjectRootfsStates,
} from "@cocalc/server/projects/rootfs-state";
import { assertValidRootfsImageName } from "@cocalc/util/rootfs-images";
import { copyProjectSecrets } from "@cocalc/server/projects/project-secrets";
import {
  DEFAULT_R2_REGION,
  mapCloudRegionToR2Region,
  parseR2Region,
} from "@cocalc/util/consts";
import { createLro, updateLro } from "@cocalc/server/lro/lro-db";
import { publishLroEvent, publishLroSummary } from "@cocalc/server/lro/stream";
import type { LroSummary } from "@cocalc/conat/hub/api/lro";
import type { CreatedProjectBootstrap } from "@cocalc/conat/hub/api/projects";
import {
  ensurePlacement,
  selectActiveHost,
  takeStartProjectPhaseTimings,
} from "@cocalc/server/project-host/control";
import { supersedeOlderProjectStartLros } from "@cocalc/server/projects/start-lro-cleanup";
import { mirrorStartLroProgress } from "@cocalc/server/projects/start-lro-progress";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { assertBayAcceptsProjectOwnership } from "@cocalc/server/bay-registry";
import { assertLocalProjectCollaborator } from "@cocalc/server/conat/project-local-access";
import { assertProjectCollaboratorAccessAllowRemote } from "@cocalc/server/conat/project-remote-access";
import {
  appendProjectOutboxEventForProject,
  loadProjectOutboxPayload,
} from "@cocalc/database/postgres/project-events-outbox";
import { publishProjectAccountFeedEventsBestEffort } from "@cocalc/server/account/project-feed";
import { getRoutedHostControlClient } from "@cocalc/server/project-host/client";
import { resolveProjectBackupRepoAssignment } from "@cocalc/server/project-backup";
import { resolveHostBay } from "@cocalc/server/inter-bay/directory";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import {
  assertCanStartUsingRuntimeSponsor,
  loadProjectRuntimeSponsor,
} from "@cocalc/server/projects/runtime-sponsor-db";
import { markProjectRuntimeSlotRunning } from "@cocalc/server/projects/runtime-slot-run";
import {
  releaseProjectRuntimeSlot,
  reserveProjectRuntimeSlot,
} from "@cocalc/server/projects/runtime-slots";
import { assertProjectCreationAllowed } from "@cocalc/server/launch/kill-switches";
import {
  assertProjectRuntimeCapability,
  isWorkspaceProjectRuntime,
} from "@cocalc/server/launchpad/project-runtime";
import { normalizeCoursePath } from "@cocalc/util/course-path";
import {
  DEFAULT_BACKUP_COUNTS,
  DEFAULT_SNAPSHOT_COUNTS,
} from "@cocalc/util/consts/snapshots";
import { PROJECT_SECRETS_SSH_PRIVATE_KEY_NAME } from "@cocalc/util/project-secrets";
import { recordServerGrowthEvent } from "@cocalc/server/growth-analytics/server-events";
import type { ProjectControlCreateRequest } from "@cocalc/conat/inter-bay/api";
import {
  createWithReconciliation,
  ensureProjectCreationReceiptSchema,
  hasProjectCreationReceipt,
  lockProjectCreation,
  projectCreationRequestHash,
} from "./create-request";
import { getDefaultRootfsWithoutNetwork } from "./default-rootfs";

const log = getLogger("server:projects:create");

// The initial projects.snapshots / projects.backups value: NULL (the
// defaults, enabled) unless the creator asked for the schedule to start
// disabled. Stored in the creating INSERT, so no scheduler sees it enabled.
export function initialScheduleJson(
  kind: "snapshots" | "backups",
  disabled: boolean | undefined,
): string | null {
  if (disabled == null || disabled === false) return null;
  if (disabled !== true) {
    throw Error(`disable_auto_${kind} must be a boolean`);
  }
  const defaults =
    kind === "snapshots" ? DEFAULT_SNAPSHOT_COUNTS : DEFAULT_BACKUP_COUNTS;
  return JSON.stringify({ ...defaults, disabled: true });
}

// Project placement must react quickly to dead hosts; do not use UI heartbeat
// grace windows here.
const HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS = 2 * 60 * 1000;
const PROJECT_RUNTIME_SLOT_TTL_MS = 30 * 60 * 1000;
const STAR_DEFAULT_ROOTFS_IMAGE_ID = "official-cocalc-star-rootfs";
// Explicit host placement provisions the workspace on the target host during
// createProject. Under filesystem pressure that can take much longer than the
// default RPC timeout, and timing out too early causes the hub to retry the
// same project_id while the first create is still running.
const PROJECT_CREATE_HOST_CONTROL_TIMEOUT_MS = 5 * 60 * 1000;
const COURSE_PROJECT_TYPES = new Set(["student", "shared", "nbgrader"]);

type ProjectUsers = Record<string, { group: "owner" | "collaborator" }>;

async function resolveInitialCourseConfiguration({
  account_id,
  course,
}: {
  account_id?: string;
  course?: CourseInfo;
}): Promise<{ course: CourseInfo | null; users: ProjectUsers | null }> {
  if (course == null) {
    return {
      course: null,
      users: account_id == null ? null : { [account_id]: { group: "owner" } },
    };
  }
  if (!account_id) {
    throw new Error("course project creation requires a signed-in account");
  }
  if (
    typeof course !== "object" ||
    !COURSE_PROJECT_TYPES.has(`${course.type}`) ||
    !isValidUUID(course.project_id)
  ) {
    throw new Error("invalid course association");
  }
  const normalizedCourse: CourseInfo = {
    ...course,
    path: normalizeCoursePath(course.path),
  };
  const courseProject = await assertProjectCollaboratorAccessAllowRemote({
    account_id,
    project_id: normalizedCourse.project_id,
  });
  const users: ProjectUsers = {};
  for (const [managerAccountId, info] of Object.entries(
    courseProject.users ?? {},
  )) {
    if (
      isValidUUID(managerAccountId) &&
      (info?.group === "owner" || info?.group === "collaborator")
    ) {
      users[managerAccountId] = { group: "collaborator" };
    }
  }
  users[account_id] = { group: "owner" };
  return { course: normalizedCourse, users };
}

function isStarSetupProfile(): boolean {
  return `${process.env.COCALC_SETUP_PROFILE ?? ""}`.trim() === "star";
}

async function getStarDefaultRootfsImage(): Promise<{
  image: string;
  image_id: string;
} | null> {
  if (!isStarSetupProfile()) {
    return null;
  }
  const { rows } = await getPool().query<{
    runtime_image: string | null;
  }>(
    `SELECT runtime_image
       FROM rootfs_images
      WHERE image_id=$1
        AND COALESCE(deleted, false)=false
        AND COALESCE(hidden, false)=false
        AND COALESCE(blocked, false)=false
      LIMIT 1`,
    [STAR_DEFAULT_ROOTFS_IMAGE_ID],
  );
  const image = `${rows[0]?.runtime_image ?? ""}`.trim();
  if (!image) {
    log.warn("Star default RootFS image is not available", {
      image_id: STAR_DEFAULT_ROOTFS_IMAGE_ID,
    });
    return null;
  }
  return { image, image_id: STAR_DEFAULT_ROOTFS_IMAGE_ID };
}

function publishStartLroSummaryBestEffort({
  scope_type,
  scope_id,
  summary,
  context,
}: {
  scope_type: LroSummary["scope_type"];
  scope_id: string;
  summary: LroSummary;
  context: string;
}): void {
  void publishLroSummary({
    scope_type,
    scope_id,
    summary,
  }).catch((err) => {
    log.warn(`${context}: unable to publish LRO summary`, {
      op_id: summary.op_id,
      scope_id,
      err: `${err}`,
    });
  });
}

function isHostRunningAndOnline(row: any): {
  ok: boolean;
  reason?: string;
} {
  if (!row || row.deleted) {
    return { ok: false, reason: "host is deleted" };
  }
  const status = `${row.status ?? ""}`.trim().toLowerCase();
  if (!["running", "active"].includes(status)) {
    return { ok: false, reason: `status is ${status || "unknown"}` };
  }
  if (!row.last_seen) {
    return { ok: false, reason: "no recent heartbeat" };
  }
  const lastSeenMs = new Date(row.last_seen as any).getTime();
  if (!Number.isFinite(lastSeenMs)) {
    return { ok: false, reason: "invalid heartbeat timestamp" };
  }
  if (Date.now() - lastSeenMs > HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS) {
    return { ok: false, reason: "heartbeat is stale" };
  }
  // Like automatic placement (selectActiveHost): a host being drained,
  // stopped or deprovisioned for billing takes no new projects. Its drain
  // moves only the projects it found when it started.
  const billingState = billingEnforcementBlocksPlacement(row.metadata);
  if (billingState) {
    return { ok: false, reason: `billing enforcement is ${billingState}` };
  }
  return { ok: true };
}

// A billing drain writes its enforcement state to the host row, then lists
// the host's projects. Holding a share lock on that row while inserting the
// project orders the two: either this check sees the drain's state, or the
// drain's write waits for this insert to commit and its listing includes it.
async function assertHostAcceptsProjectInTransaction(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  host_id: string,
): Promise<void> {
  const { rows } = await client.query(
    "SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL FOR SHARE",
    [host_id],
  );
  if (!rows[0]) throw Error(`host ${host_id} not found`);
  const billingState = billingEnforcementBlocksPlacement(rows[0].metadata);
  if (billingState) {
    throw Error(
      `host ${host_id} is unavailable for new projects (billing enforcement is ${billingState})`,
    );
  }
}

function isRemoteHostRunningAndOnline(row: {
  status?: string | null;
  online?: boolean;
  reason_unavailable?: string;
}): {
  ok: boolean;
  reason?: string;
} {
  const status = `${row.status ?? ""}`.trim().toLowerCase();
  if (!["running", "active"].includes(status)) {
    return { ok: false, reason: `status is ${status || "unknown"}` };
  }
  if (row.online === false) {
    return {
      ok: false,
      reason: `${row.reason_unavailable ?? "host is offline"}`,
    };
  }
  if (`${row.reason_unavailable ?? ""}`.trim()) {
    return {
      ok: false,
      reason: `${row.reason_unavailable}`,
    };
  }
  return { ok: true };
}

export async function createProjectWithInternalProjectId(
  opts: CreateProjectOptions & { project_id: string },
) {
  return (await createProjectImpl(opts, { allowExplicitProjectId: true }))
    .project_id;
}

export default async function createProject(opts: CreateProjectOptions) {
  return (await createProjectImpl(opts, { allowExplicitProjectId: false }))
    .project_id;
}

export async function createProjectWithBootstrap(
  opts: CreateProjectOptions,
): Promise<CreatedProjectBootstrap> {
  const result = await createProjectImpl(opts, {
    allowExplicitProjectId: false,
  });
  return await createdProjectBootstrap(opts, result);
}

// Only the authenticated inter-bay service calls this entrypoint. The origin
// allocates the ID once; the destination must still authorize creation and
// verify that it owns the selected host, without forwarding again.
export async function createProjectOnOwningBay(
  request: ProjectControlCreateRequest,
): Promise<CreatedProjectBootstrap> {
  const hash = projectCreationRequestHash(request);
  await ensureProjectCreationReceiptSchema();
  if (await hasProjectCreationReceipt(request, hash)) {
    return await createdProjectBootstrap(request.options, {
      project_id: request.options.project_id,
    });
  }
  // Validation may fill in defaults; do not mutate the exact retry envelope.
  const opts = { ...request.options };
  const result = await createProjectImpl(opts, {
    allowExplicitProjectId: true,
    requireLocalHost: true,
    creationRequest: { request, hash },
  });
  return await createdProjectBootstrap(opts, result);
}

export async function getProjectCreationStatus(
  request: ProjectControlCreateRequest,
): Promise<CreatedProjectBootstrap | null> {
  const hash = projectCreationRequestHash(request);
  await ensureProjectCreationReceiptSchema();
  if (!(await hasProjectCreationReceipt(request, hash))) return null;
  return await createdProjectBootstrap(request.options, {
    project_id: request.options.project_id,
  });
}

async function createdProjectBootstrap(
  opts: CreateProjectOptions,
  {
    project_id,
    remote,
  }: { project_id: string; remote?: CreatedProjectBootstrap },
): Promise<CreatedProjectBootstrap> {
  if (remote) return remote;
  try {
    const payload = await loadProjectOutboxPayload({
      project_id,
      default_bay_id: getConfiguredBayId(),
    });
    return {
      project_id,
      project: {
        project_id,
        title: payload.title ?? "",
        description: payload.description ?? "",
        theme: payload.theme ?? null,
        labels: payload.labels ?? {},
        host_id: payload.host_id ?? null,
        rootfs_image_id: payload.rootfs_image_id ?? null,
        owning_bay_id: payload.owning_bay_id,
        manage_users_owner_only: payload.manage_users_owner_only ?? null,
        deletion_protection: payload.deletion_protection ?? null,
        users: payload.users_summary ?? {},
        state: payload.state_summary ?? {},
        last_active: payload.last_activity_by_account ?? {},
        last_edited: payload.last_edited_at ?? null,
        last_backup: payload.last_backup_at ?? null,
      },
    };
  } catch (err) {
    // Creation is irreversible from the caller's perspective. Never report a
    // failed create merely because this optimization could not load details,
    // since a retry could create a duplicate project.
    log.warn("createProjectWithBootstrap: unable to load created project row", {
      project_id,
      err: `${err}`,
    });
    const account_id = `${opts.account_id ?? ""}`.trim();
    return {
      project_id,
      project: {
        project_id,
        title: opts.title ?? "No Title",
        description: opts.description ?? "",
        theme: null,
        labels: {},
        host_id: opts.host_id ?? null,
        rootfs_image_id: opts.rootfs_image_id ?? null,
        owning_bay_id: getConfiguredBayId(),
        users: account_id ? { [account_id]: { group: "owner" } } : {},
        state: { state: opts.start ? "starting" : "opened" },
        last_active: {},
        last_edited: new Date().toISOString(),
        last_backup: null,
      },
    };
  }
}

async function createProjectImpl(
  opts: CreateProjectOptions,
  {
    allowExplicitProjectId,
    requireLocalHost = false,
    creationRequest,
  }: {
    allowExplicitProjectId: boolean;
    requireLocalHost?: boolean;
    creationRequest?: { request: ProjectControlCreateRequest; hash: string };
  },
): Promise<{ project_id: string; remote?: CreatedProjectBootstrap }> {
  if (opts.account_id != null) {
    if (!isValidUUID(opts.account_id)) {
      throw Error("if account_id given, it must be a valid uuid v4");
    }
  }
  log.debug("createProject ", opts);

  const {
    account_id,
    title,
    description,
    rootfs_image,
    rootfs_image_id,
    start,
    src_project_id,
    ephemeral,
    host_id: requested_host_id,
    region: requested_region_raw_input,
  } = opts;
  // Refuse a malformed schedule option before anything is placed or stored.
  initialScheduleJson("snapshots", opts.disable_auto_snapshots);
  initialScheduleJson("backups", opts.disable_auto_backups);
  if (requested_host_id) {
    assertProjectRuntimeCapability("host_placement");
  }
  if (rootfs_image || rootfs_image_id) {
    assertProjectRuntimeCapability("rootfs");
  }
  if (account_id) {
    await assertProjectCreationAllowed({ account_id });
    await assertClusterAccountTrustedForProductAccess({
      account_id,
      action: "create projects",
    });
    if (opts.skip_project_count_limit !== true) {
      await assertCanOwnAdditionalProject({ account_id });
    }
    // Creating an empty project should not block on a fresh full-account
    // storage sweep across every provisioned project. If we already have a
    // recent cached over-cap measurement, still honor it here.
    await assertCanIncreaseAccountStorage({ account_id, cache_only: true });
  }
  const initialCourseConfiguration = await resolveInitialCourseConfiguration({
    account_id,
    course: opts.course,
  });
  let project_id;
  if (opts.project_id) {
    if (
      !allowExplicitProjectId &&
      (!account_id || !(await isAdmin(account_id)))
    ) {
      throw Error("only admins can specify the project_id");
    }
    if (!isValidUUID(opts.project_id)) {
      throw Error("if project_id is given, it must be a valid uuid v4");
    }
    project_id = opts.project_id;
  } else {
    project_id = v4();
  }

  const pool = getPool();

  async function projectIdConflictsDeleted(
    project_id: string,
  ): Promise<boolean> {
    try {
      const { rows } = await pool.query<{ project_id: string }>(
        "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        [project_id],
      );
      return !!rows[0];
    } catch (err: any) {
      // Table may not exist until first hard-delete run.
      if (err?.code === "42P01") {
        return false;
      }
      throw err;
    }
  }

  async function projectIdExists(project_id: string): Promise<boolean> {
    const { rows } = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
      [project_id],
    );
    return !!rows[0];
  }

  async function resolveRootfsImageFromCatalogId(
    image_id: string,
  ): Promise<string> {
    const { rows } = await pool.query<{ runtime_image: string | null }>(
      `SELECT runtime_image
       FROM rootfs_images
       WHERE image_id=$1 AND COALESCE(deleted, false)=false
       LIMIT 1`,
      [image_id],
    );
    const runtimeImage = `${rows[0]?.runtime_image ?? ""}`.trim();
    if (!runtimeImage) {
      throw Error(`RootFS image id '${image_id}' not found`);
    }
    return runtimeImage;
  }

  if (opts.project_id) {
    if (await projectIdConflictsDeleted(project_id)) {
      throw Error(
        "project_id belongs to a permanently deleted project and cannot be reused",
      );
    }
    if (await projectIdExists(project_id)) {
      if (
        creationRequest &&
        (await hasProjectCreationReceipt(
          creationRequest.request,
          creationRequest.hash,
        ))
      ) {
        return { project_id };
      }
      throw Error("project_id already exists");
    }
  } else {
    // Ensure generated id never collides with active or hard-deleted projects.
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (
        !(await projectIdExists(project_id)) &&
        !(await projectIdConflictsDeleted(project_id))
      ) {
        break;
      }
      project_id = v4();
      if (attempt === 15) {
        throw Error(
          "failed to allocate a fresh project_id; please retry project creation",
        );
      }
    }
  }
  let host_id: string | undefined = requested_host_id;
  let requested_region_raw: string | undefined = requested_region_raw_input;
  let hostStatus: string | null | undefined;
  let projectOwningBayId = getConfiguredBayId();
  let assignedHostBayId = getConfiguredBayId();

  async function resolveHostPlacement(host_id: string) {
    if (!account_id) {
      throw Error("must be signed in to place a project on a host");
    }
    const { rows } = await pool.query(
      "SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL",
      [host_id],
    );
    const row = rows[0];
    // Rehomed hosts retain a local tombstone. Its heartbeat and placement
    // permissions are not authoritative; route even when that row exists.
    const hostBay = await resolveHostBay(host_id);
    const hostBayId = hostBay?.bay_id ?? row?.bay_id ?? getConfiguredBayId();
    if (hostBayId !== getConfiguredBayId()) {
      const remote = await getInterBayBridge()
        .hostConnection(hostBayId, {
          timeout_ms: 15_000,
        })
        .get({ account_id, host_id });
      const availability = isRemoteHostRunningAndOnline(remote);
      if (!availability.ok) {
        throw Error(
          `host ${host_id} is unavailable for new projects (${availability.reason})`,
        );
      }
      if (!remote.can_place) {
        throw Error("not allowed to place a project on that host");
      }
      const hostRegion = mapCloudRegionToR2Region(remote.region ?? "");
      return {
        host_id,
        hostRegion,
        hostBayId: `${remote.bay_id ?? ""}`.trim() || hostBayId,
        hostStatus: remote.status as string | null | undefined,
      };
    }
    if (!row) throw Error(`host ${host_id} not found`);
    const availability = isHostRunningAndOnline(row);
    if (!availability.ok) {
      throw Error(
        `host ${host_id} is unavailable for new projects (${availability.reason})`,
      );
    }
    const metadata = row.metadata ?? {};
    const owner = metadata.owner;
    const tier = row.tier as number | undefined;
    const membership = await resolveMembershipForAccount(account_id);
    const userTier = getUserHostTier(membership.entitlements);
    const access = await getHostAccessForAccount({
      host_id,
      account_id,
      admin_view: true,
    });
    const { can_place } = computePlacementPermission({
      tier,
      userTier,
      isOwner: owner === account_id,
      accessRole: access.role,
      hasDedicatedAccess: access.delegated_role != null,
    });
    if (!can_place) {
      throw Error("not allowed to place a project on that host");
    }
    const hostRegion = mapCloudRegionToR2Region(row.region ?? "");
    const machine = metadata?.machine ?? {};
    const selfHostMode = machine?.metadata?.self_host_mode;
    const effectiveSelfHostMode =
      machine?.cloud === "self-host" && !selfHostMode ? "local" : selfHostMode;
    const isLocalSelfHost =
      machine?.cloud === "self-host" && effectiveSelfHostMode === "local";
    log.debug("resolveHostPlacement", {
      host_id,
      isLocalSelfHost,
    });
    return {
      host_id,
      hostRegion,
      hostBayId: `${row.bay_id ?? ""}`.trim() || getConfiguredBayId(),
      hostStatus: row.status as string | null | undefined,
    };
  }

  let preferredBackupRepoId: string | null = null;
  if (src_project_id) {
    if (!account_id) {
      throw Error("user must be a collaborator on src_project_id");
    }
    await assertLocalProjectCollaborator({
      account_id,
      project_id: src_project_id,
    });
    // keep the clone on the same project-host as the source unless explicitly overridden
    const { rows } = await pool.query(
      "SELECT host_id, region, rootfs_image, rootfs_image_id, owning_bay_id, backup_repo_id FROM projects WHERE project_id=$1",
      [src_project_id],
    );
    if (!host_id && rows[0]?.host_id) {
      host_id = rows[0].host_id;
    }
    if (!opts.region && rows[0]?.region) {
      opts.region = rows[0].region;
    }
    if (!requested_region_raw && rows[0]?.region) {
      requested_region_raw = rows[0].region;
    }
    const currentRootfsRows = await pool.query<{
      image: string | null;
      image_id: string | null;
    }>(
      `SELECT runtime_image AS image, image_id
       FROM project_rootfs_states
       WHERE project_id=$1 AND state_role='current'
       LIMIT 1`,
      [src_project_id],
    );
    const sourceRootfs = currentRootfsRows.rows[0];
    if (sourceRootfs?.image) {
      opts.rootfs_image = sourceRootfs.image;
      opts.rootfs_image_id = sourceRootfs.image_id ?? undefined;
    } else if (!opts.rootfs_image && rows[0]?.rootfs_image) {
      opts.rootfs_image = rows[0].rootfs_image;
      if (!opts.rootfs_image_id && rows[0]?.rootfs_image_id) {
        opts.rootfs_image_id = rows[0].rootfs_image_id;
      }
    }
    if (!host_id && rows[0]?.owning_bay_id) {
      projectOwningBayId =
        `${rows[0].owning_bay_id}`.trim() || projectOwningBayId;
    }
    preferredBackupRepoId = rows[0]?.backup_repo_id ?? null;
  }

  // Nobody asked for this image, so it must never be a reason to refuse the
  // project.
  let rootfsFilledIn = false;
  if (
    !opts.rootfs_image &&
    !rootfs_image &&
    !opts.rootfs_image_id &&
    !rootfs_image_id &&
    !src_project_id
  ) {
    let defaultRootfs = await getStarDefaultRootfsImage();
    if (defaultRootfs == null && account_id && !isWorkspaceProjectRuntime()) {
      defaultRootfs = await getDefaultRootfsWithoutNetwork(
        initialCourseConfiguration,
      );
      rootfsFilledIn = defaultRootfs != null;
    }
    if (defaultRootfs != null) {
      opts.rootfs_image = defaultRootfs.image;
      opts.rootfs_image_id = defaultRootfs.image_id;
    }
  }

  const requestedRootfsImageId = opts.rootfs_image_id ?? rootfs_image_id;
  if (!opts.rootfs_image && !rootfs_image && requestedRootfsImageId) {
    opts.rootfs_image = await resolveRootfsImageFromCatalogId(
      requestedRootfsImageId,
    );
  }

  let projectRootfsImage = assertValidRootfsImageName(
    opts.rootfs_image ?? rootfs_image,
  );
  let projectRootfsImageId = requestedRootfsImageId ?? null;
  if (account_id && projectRootfsImage) {
    try {
      await assertCanSelectProjectRootfsImage({
        account_id,
        image: projectRootfsImage,
        image_id: projectRootfsImageId ?? undefined,
      });
    } catch (err) {
      if (!rootfsFilledIn) throw err;
      log.warn("creating a project without the default image", {
        project_id,
        image: projectRootfsImage,
        err: `${err}`,
      });
      delete opts.rootfs_image;
      delete opts.rootfs_image_id;
      projectRootfsImage = "";
      projectRootfsImageId = null;
    }
  }

  const requestedRegion = parseR2Region(requested_region_raw);
  if (requested_region_raw && !requestedRegion) {
    throw Error("invalid region");
  }

  let hostRegion: string | undefined;
  // Select compute before inserting metadata: a new project's owning bay is
  // the host's bay, which need not be the caller's account home bay.
  if (!host_id && account_id && !isWorkspaceProjectRuntime()) {
    const selected = await selectActiveHost({
      bay_id: projectOwningBayId,
      account_id,
      project_region: requestedRegion ?? undefined,
      rootfs_image: projectRootfsImage,
      allow_region_fallback: !requestedRegion,
    });
    if (!selected) throw Error("no running project-host available");
    host_id = selected.id;
  }
  if (host_id) {
    ({
      host_id,
      hostRegion,
      hostStatus,
      hostBayId: assignedHostBayId,
    } = await resolveHostPlacement(host_id));
  }

  const projectRegion = requestedRegion ?? hostRegion ?? DEFAULT_R2_REGION;
  if (requestedRegion && hostRegion && requestedRegion !== hostRegion) {
    throw Error("project region must match host region");
  }
  if (host_id && assignedHostBayId !== getConfiguredBayId()) {
    if (requireLocalHost || src_project_id) {
      throw Error(
        "selected host is not in the project's owning bay; rehome the project first",
      );
    }
    if (rootfsFilledIn) {
      // The other bay checks an image against its own catalog, which can lack
      // this one, so it chooses for itself.
      delete opts.rootfs_image;
      delete opts.rootfs_image_id;
    }
    const destination = getInterBayBridge().projectControl(assignedHostBayId, {
      timeout_ms: PROJECT_CREATE_HOST_CONTROL_TIMEOUT_MS,
    });
    const remote = await createWithReconciliation(
      {
        source_bay_id: getConfiguredBayId(),
        operation_id: project_id,
        options: { ...opts, project_id, host_id, account_id: account_id! },
      },
      destination,
    );
    return { project_id: remote.project_id, remote };
  }
  if (src_project_id) {
    const client = await getProjectFileServerClient({
      project_id: src_project_id,
    });
    await client.clone({ project_id, src_project_id });
  }
  await assertBayAcceptsProjectOwnership(projectOwningBayId, {
    allowStale: true,
  });
  const { course, users } = initialCourseConfiguration;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The membership audit records the new project's members (the owner,
    // and course managers of a student project) as added by the creator.
    await setProjectMembershipAuditContext(client, {
      actor_account_id: account_id ?? null,
      via: "project-create",
    });
    if (creationRequest) {
      await lockProjectCreation(client, project_id);
      if (
        await hasProjectCreationReceipt(
          creationRequest.request,
          creationRequest.hash,
          client,
        )
      ) {
        await client.query("COMMIT");
        return { project_id };
      }
    }
    if (host_id) {
      await assertHostAcceptsProjectInTransaction(client, host_id);
    }
    await client.query(
      "INSERT INTO projects (project_id, title, description, users, created, last_edited, rootfs_image, rootfs_image_id, ephemeral, host_id, region, owning_bay_id, course, snapshots, backups) VALUES($1, $2, $3, $4, NOW(), NOW(), $5, $6, $7::BIGINT, $8, $9, $10, $11, $12::JSONB, $13::JSONB)",
      [
        project_id,
        title ?? "No Title",
        description ?? "",
        users != null ? JSON.stringify(users) : users,
        projectRootfsImage,
        projectRootfsImageId,
        ephemeral ?? null,
        host_id ?? null,
        projectRegion,
        projectOwningBayId,
        course,
        initialScheduleJson("snapshots", opts.disable_auto_snapshots),
        initialScheduleJson("backups", opts.disable_auto_backups),
      ],
    );
    if (creationRequest) {
      await client.query(
        "UPDATE projects SET creation_request_hash=$2 WHERE project_id=$1",
        [project_id, creationRequest.hash],
      );
    }
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.created",
      project_id,
      default_bay_id: projectOwningBayId,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  // A committed inter-bay receipt is irreversible. Initialization failures
  // must not delete it or turn successful creation into a duplicate on retry.
  try {
    await finishCreation();
  } catch (err) {
    if (!creationRequest) throw err;
    log.warn("created project needs initialization recovery", {
      project_id,
      err: `${err}`,
    });
  }
  return { project_id };

  async function finishCreation() {
    if (account_id) {
      recordServerGrowthEvent({
        account_id,
        event_name: "project_created",
        project_id,
      });
    }
    await publishProjectAccountFeedEventsBestEffort({
      project_id,
      default_bay_id: projectOwningBayId,
    });

    if (src_project_id) {
      await cloneProjectRootfsStates({
        project_id,
        src_project_id,
      });
      try {
        const result = await copyProjectSecrets({
          source_project_id: src_project_id,
          target_project_id: project_id,
          account_id: account_id!,
          exclude_names: [PROJECT_SECRETS_SSH_PRIVATE_KEY_NAME],
        });
        if (result.copied.length > 0) {
          log.info("createProject: cloned project secrets", {
            src_project_id,
            project_id,
            account_id,
            count: result.copied.length,
          });
        }
      } catch (err) {
        log.warn("createProject: failed to copy project secrets for clone", {
          project_id,
          src_project_id,
          account_id,
          err: `${err}`,
        });
        try {
          await pool.query("DELETE FROM projects WHERE project_id=$1", [
            project_id,
          ]);
        } catch (cleanupErr) {
          log.warn(
            "createProject: failed to cleanup project row after clone secret copy error",
            {
              project_id,
              src_project_id,
              err: `${cleanupErr}`,
            },
          );
        }
        throw Error(`failed to copy project secrets for clone: ${err}`);
      }
    } else {
      await initializeProjectRootfsStates({
        project_id,
        image: projectRootfsImage,
        image_id: projectRootfsImageId,
        set_by_account_id: account_id,
      });
    }

    if (!host_id && account_id && !isWorkspaceProjectRuntime()) {
      try {
        await ensurePlacement(project_id, account_id);
      } catch (err) {
        log.warn("createProject: failed to assign project to a host", {
          project_id,
          account_id,
          err: `${err}`,
        });
        try {
          await pool.query("DELETE FROM projects WHERE project_id=$1", [
            project_id,
          ]);
        } catch (cleanupErr) {
          log.warn(
            "createProject: failed to cleanup project row after placement error",
            {
              project_id,
              err: `${cleanupErr}`,
            },
          );
        }
        throw Error(`failed to assign workspace to a host: ${err}`);
      }
    }

    // Register on the owning bay's host before starting the project.
    if (host_id) {
      let lastErr: unknown;
      try {
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          try {
            const createOpts = {
              project_id,
              title,
              users,
              image: projectRootfsImage,
              start: false,
              // This row was just created at generation zero. A concurrent
              // restart advances the durable fence and rejects this registration.
              runtime_lifecycle_revision: 0,
            };
            const client = await getRoutedHostControlClient({
              host_id,
              timeout: PROJECT_CREATE_HOST_CONTROL_TIMEOUT_MS,
            });
            await client.createProject(createOpts);
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < 4) {
              await delay(Math.min(8000, attempt * 2000));
            }
          }
        }
        if (lastErr) {
          throw lastErr;
        }
      } catch (err) {
        log.warn("createProject: failed to register project on host", {
          project_id,
          host_id,
          host_status: hostStatus ?? null,
          err: `${err}`,
        });
        const mustFail =
          hostStatus === "running" ||
          hostStatus === "active" ||
          hostStatus === "starting";
        if (mustFail) {
          if (creationRequest) {
            // The normal start path also upserts host metadata and is recoverable
            // through its LRO. Never roll back an already acknowledged receipt.
            if (start)
              startNewProject(getProject(project_id), project_id, account_id);
            throw err;
          }
          try {
            await pool.query("DELETE FROM projects WHERE project_id=$1", [
              project_id,
            ]);
          } catch (cleanupErr) {
            log.warn(
              "createProject: failed to cleanup project row after host register error",
              {
                project_id,
                host_id,
                err: `${cleanupErr}`,
              },
            );
          }
          throw Error(
            `failed to initialize workspace on host ${host_id} (status=${hostStatus ?? "unknown"}): ${err}`,
          );
        }
      }
    }

    if (src_project_id && preferredBackupRepoId) {
      try {
        await resolveProjectBackupRepoAssignment({
          project_id,
          project_region: projectRegion,
          preferred_backup_repo_id: preferredBackupRepoId,
        });
      } catch (err) {
        log.warn("createProject: clone backup shard preassignment failed", {
          project_id,
          src_project_id,
          preferred_backup_repo_id: preferredBackupRepoId,
          err: `${err}`,
        });
      }
    }

    if (start) {
      const project = getProject(project_id);
      // intentionally not blocking
      startNewProject(project, project_id, account_id);
    }
  }
}

async function startNewProject(
  project,
  project_id: string,
  account_id?: string,
) {
  log.debug("startNewProject", { project_id });
  let op: LroSummary | undefined;
  try {
    const createdOp = await createLro({
      kind: "project-start",
      scope_type: "project",
      scope_id: project_id,
      created_by: account_id,
      routing: "hub",
      input: { project_id },
      status: "queued",
    });
    op = createdOp;
    publishStartLroSummaryBestEffort({
      scope_type: createdOp.scope_type,
      scope_id: createdOp.scope_id,
      summary: createdOp,
      context: "createProject: start initial",
    });
    void publishLroEvent({
      scope_type: createdOp.scope_type,
      scope_id: createdOp.scope_id,
      op_id: createdOp.op_id,
      event: {
        type: "progress",
        ts: Date.now(),
        phase: "queued",
        message: "queued",
        progress: 0,
      },
    }).catch((err) => {
      log.warn("createProject: unable to publish queued start event", {
        project_id,
        op_id: op?.op_id,
        err: `${err}`,
      });
    });
  } catch (err) {
    log.warn("createProject: unable to initialize start LRO", {
      project_id,
      err: `${err}`,
    });
  }

  async function setLroStatus(
    status: "running" | "succeeded" | "failed",
    opts?: {
      progress_summary?: any;
      result?: any;
      error?: string | null;
      context?: string;
    },
  ): Promise<void> {
    const currentOp = op;
    if (!currentOp?.op_id) {
      return;
    }
    try {
      const updated = await updateLro({
        op_id: currentOp.op_id,
        status,
        progress_summary: opts?.progress_summary,
        result: opts?.result,
        error: opts?.error,
      });
      if (updated) {
        publishStartLroSummaryBestEffort({
          scope_type: updated.scope_type,
          scope_id: updated.scope_id,
          summary: updated,
          context: opts?.context ?? `createProject: start ${status}`,
        });
      }
    } catch (err) {
      log.warn("createProject: unable to update start LRO", {
        project_id,
        op_id: currentOp.op_id,
        status,
        err: `${err}`,
      });
    }
  }

  await setLroStatus("running", {
    progress_summary: {
      phase: "queued",
      message: "queued",
      progress: 0,
    },
    error: null,
    context: "createProject: start running",
  });
  const stopProgressMirror = await mirrorStartLroProgress({
    project_id,
    op_id: op?.op_id,
  });
  let sponsor:
    | Awaited<ReturnType<typeof loadProjectRuntimeSponsor>>
    | undefined;
  let reservedSlot = false;
  try {
    if (!account_id) {
      throw Error("account_id is required to start a newly created project");
    }
    sponsor = await loadProjectRuntimeSponsor(project_id);
    await assertCanStartUsingRuntimeSponsor({
      sponsor,
      account_id,
    });
    await reserveProjectRuntimeSlot({
      ...sponsor,
      project_id,
      actor_account_id: account_id,
      reason: "project-create-start",
      op_id: op?.op_id,
      state: "starting",
      ttl_ms: PROJECT_RUNTIME_SLOT_TTL_MS,
    });
    reservedSlot = true;
    await project.start({ account_id, lro_op_id: op?.op_id });
    await markProjectRuntimeSlotRunning({
      sponsor_account_id: sponsor.sponsor_account_id,
      project_id,
      host_id: sponsor.host_id,
      ttl_ms: PROJECT_RUNTIME_SLOT_TTL_MS,
    });
    // Keep a conservative retry for slow host bring-up, but do not add a fixed
    // settle delay after the normal synchronous project-host start succeeds.
    // Do not verify via project.state() here: in project-host deployments that
    // goes through the runner control subject (`project.<id>.run`), which can
    // lag or time out even after the project row has already been updated to
    // running and the project is usable.
    const loadPersistedState = async (): Promise<string | undefined> => {
      try {
        const { rows } = await getPool().query<{ state: any }>(
          "SELECT state FROM projects WHERE project_id=$1",
          [project_id],
        );
        const rawState = rows[0]?.state;
        const parsedState =
          typeof rawState === "string" ? JSON.parse(rawState) : rawState;
        const nextState = parsedState?.state;
        return typeof nextState === "string" ? nextState : undefined;
      } catch (err) {
        log.debug(
          "startNewProject: unable to verify persisted post-start state",
          {
            project_id,
            err: `${err}`,
          },
        );
        return undefined;
      }
    };
    let state = await loadPersistedState();
    if (state != null && state !== "running" && state !== "starting") {
      await delay(5000);
      state = await loadPersistedState();
    }
    if (state != null && state !== "running" && state !== "starting") {
      log.debug("startNewProject: retrying start after non-active state", {
        project_id,
        state,
      });
      await project.start({ account_id, lro_op_id: op?.op_id });
      await markProjectRuntimeSlotRunning({
        sponsor_account_id: sponsor.sponsor_account_id,
        project_id,
        host_id: sponsor.host_id,
        ttl_ms: PROJECT_RUNTIME_SLOT_TTL_MS,
      });
    }
    const phase_timings_ms = takeStartProjectPhaseTimings(op?.op_id);
    const progress_summary = {
      done: 1,
      total: 1,
      failed: 0,
      queued: 0,
      expired: 0,
      applying: 0,
      canceled: 0,
      phase_timings_ms,
    };
    await setLroStatus("succeeded", {
      progress_summary,
      result: progress_summary,
      error: null,
      context: "createProject: start succeeded",
    });
    await supersedeOlderProjectStartLros({
      project_id,
      keep_op_id: op?.op_id,
    });
  } catch (err) {
    if (reservedSlot && sponsor) {
      await releaseProjectRuntimeSlot({
        sponsor_account_id: sponsor.sponsor_account_id,
        project_id,
        state: "failed",
      }).catch((releaseErr) => {
        log.warn(
          "failed to release runtime slot after create-project start error",
          {
            project_id,
            sponsor_account_id: sponsor?.sponsor_account_id,
            err: `${releaseErr}`,
          },
        );
      });
    }
    log.warn(`problem starting new project -- ${err}`, {
      project_id,
    });
    await setLroStatus("failed", {
      error: `${err}`,
      context: "createProject: start failed",
    });
    try {
      await project.saveStateToDatabase({
        state: "opened",
        error: `${err}`,
        time: new Date(),
      });
    } catch (stateErr) {
      log.warn("failed to reset project state after startNewProject error", {
        project_id,
        err: `${stateErr}`,
      });
    }
  } finally {
    await stopProgressMirror();
  }
}

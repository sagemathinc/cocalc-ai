// Minimal file-server for project-host.
// This allows users to browse and generally use the filesystem of any project,
// without having to run that project.

import {
  assertProjectResident,
  getResidentHomeOrCreate,
  removingHome,
  whileProjectStorageDeleting,
} from "./project-residency";
import { createContentPathChecker } from "./content-origin";
import { createHash, randomUUID } from "node:crypto";
import { withArtifactCatalog } from "./artifact-catalog";
import {
  deleteRedundantSnapshotHome,
  preserveSnapshotHistory,
} from "./snapshot-restore-history";
import { dirname, join } from "node:path";
import { writeManagedAuthorizedKeysFile } from "./managed-authorized-keys";
import { tmpdir } from "node:os";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { executeCode } from "@cocalc/backend/execute-code";
import {
  ARCHIVE_BACKUP_SOURCE_RELEASED_ERROR_CODE,
  server as createFileServer,
  client as createFileClient,
  type Fileserver,
  type CopyOptions,
  type DirectorySummary,
  type DirectorySummaryEntry,
  type ExternalProjectBackupResult,
  type LroRef,
  type ManagedBackupEgressOverride,
  type PathCopyArchive,
  type PathCopyArchiveDestination,
  type PathCopyArchiveRoot,
  type RestoreMode,
  type RestoreStagingHandle,
  type SnapshotRestoreMode,
  type SnapshotUsage,
} from "@cocalc/conat/files/file-server";
import { createServer as createReadServer } from "@cocalc/conat/files/read";
import { PROJECT_HOST_FILE_DOWNLOAD_READ_SERVICE } from "@cocalc/conat/files/file-download";
import { createServer as createWriteServer } from "@cocalc/conat/files/write";
import {
  ConatError,
  type Client as ConatClient,
} from "@cocalc/conat/core/client";
import type {
  ProjectBackupConfig,
  ProjectBackupIndexStoreConfig,
} from "@cocalc/conat/hub/api/hosts";
import { hubApi } from "@cocalc/lite/hub/api";
import { formatManagedEgressBlockedMessage } from "@cocalc/util/managed-egress-message";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { assertValidSnapshotName } from "@cocalc/util/snapshot-name";
import getLogger from "@cocalc/backend/logger";
import {
  data,
  fileServerMountpoint,
  secrets,
  rusticRepo,
} from "@cocalc/backend/data";
import { filesystem, type Filesystem } from "@cocalc/file-server/btrfs";
import type { SubvolumeQuotaInfo } from "@cocalc/file-server/btrfs/subvolume-quota";
import {
  BACKUP_INDEX_LABEL_PREFIX,
  backupIndexDir,
  backupIndexFileName,
  backupIndexHost,
} from "@cocalc/file-server/btrfs/backup-index";
import {
  beginRestoreStaging as beginRestoreStagingBtrfs,
  ensureRestoreStaging as ensureRestoreStagingBtrfs,
  finalizeRestoreStaging as finalizeRestoreStagingBtrfs,
  releaseRestoreStaging as releaseRestoreStagingBtrfs,
  cleanupRestoreStaging as cleanupRestoreStagingBtrfs,
} from "@cocalc/file-server/btrfs/restore-staging";
import {
  getSubvolumeIdentity,
  isBtrfsSubvolume,
} from "@cocalc/file-server/btrfs/subvolume";
import { getGeneration } from "@cocalc/file-server/btrfs/subvolume-snapshots";
import {
  inspectRollingSnapshots,
  pruneRollingSnapshots,
  RollingSnapshotRetentionSkipped,
} from "@cocalc/file-server/btrfs/snapshots";
import { exists } from "@cocalc/backend/misc/async-utils-node";
import { type SnapshotCounts } from "@cocalc/util/db-schema/projects";
import { PROJECT_IMAGE_PATH } from "@cocalc/util/db-schema/defaults";
import {
  managedRootfsImageName,
  isManagedRootfsImageName,
  ROOTFS_CONTENT_MAX_JSON_BYTES,
  type RootfsImageArch,
  type RootfsContentValidationWarning,
  type RootfsPhaseTimings,
  type PublishProjectRootfsArtifact,
  type RootfsArtifactTransferTarget,
  type RootfsUploadedArtifactResult,
} from "@cocalc/util/rootfs-images";
import { init as initSshServer } from "@cocalc/project-proxy/ssh-server";
import { BackupConfigs } from "./backup-profile";
import {
  authorizedKeysContainAnyFingerprint,
  matchingAuthorizedKeyFingerprint,
  sshPublicKeyCandidateFingerprints,
} from "@cocalc/project-proxy/ssh-keys";
import {
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_USER,
  projectRuntimeHomeRelativePath,
} from "@cocalc/util/project-runtime";
import {
  fsServer,
  fsReadOnlyServer,
  DEFAULT_FILE_SERVICE,
  SHARE_FILE_SERVICE,
  VIEWER_FILE_SERVICE,
  fsSubject,
  shareFsSubject,
  viewerFsSubject,
  parseShareFsSubject,
  parseViewerFsSubject,
} from "@cocalc/conat/files/fs";
import {
  API_KEY_VIEWER_FILE_SERVICE,
  parseApiKeyViewerFsSubject,
} from "@cocalc/conat/auth/project-host-api-key-subject";
import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import execSandbox from "@cocalc/backend/sandbox/exec";
import rustic, {
  getHost as getRusticSnapshotHost,
} from "@cocalc/backend/sandbox/rustic";
import { envToInt } from "@cocalc/backend/misc/env-to-number";
import { isISODate, isValidUUID } from "@cocalc/util/misc";
import {
  backupMaxFileBytes,
  oversizedFilesMessage,
  type OversizedFilesReport,
} from "@cocalc/util/consts/backups";
import { getProject } from "./sqlite/projects";
import {
  acceptProjectVolumeQuotaDesired,
  bootstrapProjectVolumeQuotaLedger,
  deleteProjectVolumeQuotas,
  invalidateProjectVolumeQuota,
  countProjectVolumeQuotaEpochBacklog,
  listProjectVolumeQuotaAuditBatch,
  markProjectVolumeQuotaApplied,
  markProjectVolumeQuotaFailed,
  type ProjectVolumeQuotaRow,
} from "./sqlite/volume-quotas";
import {
  deleteProjectVolumeQuotaOverrides,
  effectiveProjectVolumeQuotaBytes,
  pruneReleasedProjectVolumeQuotaOverrides,
} from "./sqlite/volume-quota-overrides";
import {
  currentProjectFilesystemQuotaState,
  reconcileProjectFilesystemQuotaState,
} from "./sqlite/filesystem-quota-state";
import {
  bootstrapProjectVolumeInventory,
  getProjectVolume,
  getRecordedProjectVolumeIdentity,
  listProvisionedProjectIds as listProvisionedProjectIdsFromInventory,
  markProjectVolumeAbsent,
  nextProjectVolumeVerificationBatch,
  projectVolumeInventoryBootstrapped,
  projectVolumeIdentityKey,
  recordProjectVolume,
} from "./sqlite/project-volumes";
import {
  assertProjectVolumeLifecycleGeneration,
  currentProjectVolumeLifecycleGeneration,
  invalidateProjectVolumeLifecycle,
  projectVolumeLifecycleBusy,
  withCurrentProjectVolumeLifecycleLock,
  withProjectVolumeLifecycleLock,
  type ProjectVolumeLifecycleLock,
} from "./project-volume-lifecycle";
import { ensureSshpiperdKey } from "./ssh/sshpiperd-key";
import { requireManagedSshKeyAccount } from "./ssh/managed-key-account";
import { managedProjectEgressResidualTracker } from "./managed-egress-residual";
import { planBackupRetention } from "./backup-retention";
import { prepareHomeSnapshotRootfs } from "./snapshot-home-rootfs";
import { swapSnapshotHome } from "./snapshot-home-swap";
import { restoreSnapshotRootfs } from "./snapshot-rootfs-restore";
import {
  assertFrozenVolumeMatchesBackup,
  deleteOrphanedStagedArchiveSnapshots,
  deleteStagedArchiveSnapshots,
  freezeVolumeForArchiveBackup,
  getFrozenVolumeGeneration,
  isSubvolumeReadonly,
  listStagedArchiveVolumeNames,
  releaseArchiveVolumeFreeze,
  releaseArchiveVolumeFreezeIfGenerationMatches,
} from "./archive-volume-barrier";
import { getLocalHostId } from "./sqlite/hosts";
import { setContainerFileIO } from "@cocalc/lite/hub/acp/executor/container";
import { open as nodeOpen } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { getMasterConatClient, queueProjectProvisioned } from "./master-status";
import {
  restoreTouchesPersistFiles,
  setPersistFenceClient,
  withProjectPersistFenced,
} from "./persist-fence";
import callHub from "@cocalc/conat/hub/call-hub";
import type {
  AuthorizePublicDirectoryShareReadResponse,
  GetTemporaryViewerReadPolicyResponse,
} from "@cocalc/conat/hub/api/public-directory-shares";
import { startProjectWithAdmission } from "./project-start-admission";
import {
  createRusticProgressHandler,
  type RusticProgressUpdate,
} from "@cocalc/file-server/btrfs/rustic-progress";
import { publishLroEvent } from "./lro/stream";
import { touchProjectLastEdited } from "./last-edited";
import { normalizeArchivePath } from "./archive-path";
import { getRootfsMountpoint } from "@cocalc/project-runner/run/rootfs";
import {
  extractBaseImage,
  imageCachePath,
  imagePathComponent,
  inspect,
  inspectFilePath,
  IMAGE_CACHE,
} from "@cocalc/project-runner/run/rootfs-base";
import { createProjectSandboxFilesystem } from "./file-server-sandbox-policy";
import { importJupyterIpynb, saveJupyterIpynb } from "./jupyter-ipynb";
import { boardHandlers } from "./board/service";
import { resetClonedProjectState } from "./clone-state";
import {
  capturePersistVolume,
  cloneProjectWithPersistVolume,
  deleteOrphanedPersistVolumes,
  deletePersistVolume,
  replaceProjectHome,
  withProjectStorageFenced,
  restoreBackupWithHistory,
  restoredHistoryCandidates,
  assertHomeSnapshotRestoreAllowed,
  snapshotNeedsPersistVolume,
  syncPersistVolumeQuota,
  persistVolumePath,
} from "./persist-volume";
import { applyPersistStorage, listPersistStorage } from "./persist-storage";
import {
  deleteEmptyQuotaGroups,
  joinProjectQuotaGroup,
  limitNewProjectQuotaGroup,
  projectQuotaGroupInSync,
  projectQuotaGroupsPermitted,
  projectQuotaWithHistory,
  syncProjectQuotaGroup,
  type ProjectQuotaBreakdown,
} from "./project-quota-group";
import { setSnapshotPreparer } from "@cocalc/file-server/btrfs/snapshot-preparer";
import { backupsInFlight, withBackupParallelLimit } from "./backup-queue";
import { decideSnapshotPrune } from "./snapshot-prune-gate";
import {
  getStorageAdmissionStatus,
  lifecycleActiveNow,
} from "./storage-admission";
import { createSharedWorkLimit } from "./shared-work-limit";
export { getBackupExecutionStatus } from "./backup-queue";
import {
  isProjectViewerRole,
  type ProjectViewerReadPolicy,
} from "@cocalc/util/project-access";
import {
  assertViewerCanonicalPathAllowed,
  createViewerReadOnlyFilesystem,
} from "./viewer-read-only-filesystem";
import {
  projectRuntimeRootfsContractLabelsForCurrentHost,
  readCurrentProjectRuntimeUsernsMapFingerprint,
} from "./rootfs-runtime-contract";
import {
  ProjectRusticUnsupportedError,
  projectChangedSince,
  projectOversizedFiles,
  projectRusticBackup,
  projectRusticRestore,
} from "./project-rustic";
import { changedBeyondRuntimeFiles } from "./project-runtime-changes";
import {
  isMissingRusticRepositoryError,
  looksLikeMissingBackupBucketError,
} from "./backup-index-errors";
import { listBackupIds, listRestoreBackups } from "./restore-backup-inventory";
import {
  checkManagedBackupAllowedBestEffort,
  recordManagedBackupEgressBestEffort,
} from "./backup-egress";
import {
  confirmedBackupForIds,
  parseCreatedBackupSnapshot,
  trackUploadedBackups,
} from "./backup-created";
import { btrfs, sudo } from "@cocalc/file-server/btrfs/util";
import {
  BtrfsMutationDeferredError,
  withBtrfsMutationContext,
  withBtrfsMutationLock,
} from "@cocalc/file-server/btrfs/operation-cache";
import { subvolume } from "@cocalc/file-server/btrfs/subvolume";
import { ensureRootfsRusticRepoProfile } from "./rootfs-rustic";
import { createLegacyProjectArchiveHandlers } from "./legacy-migration/project-archive";
import { ProjectVolumeQuotaManager } from "./project-volume-quota-manager";
import {
  rusticBackupBrowser,
  type BackupBrowserSearchResponse,
  type BackupBrowserSearchResult,
} from "./rustic-backup-browser";
import {
  archivePathIsAllowed,
  decodePathCopyArchiveListing,
  installPathFromStaging,
} from "./path-copy-archive";
import {
  type BeneathCopyOptions,
  copyBeneath,
  kindBeneath,
} from "./beneath-copy";
import { flushJupyterNotebooksToDisk } from "./jupyter-collaborative-flush";
import { trimTrailingSlashes } from "@cocalc/util/linear-text";

type SshTarget = { type: "project"; project_id: string };

const logger = getLogger("project-host:file-server");
const RESTORE_STAGING_ROOT = ".restore-staging";
const SNAPSHOT_RESTORE_STAGING_ROOT = ".snapshot-restore-staging";
const MAX_TEXT_PREVIEW_BYTES = 10 * 1024 * 1024;
const DEFAULT_ADMIN_DIRECTORY_SUMMARY_ROOT = DEFAULT_PROJECT_RUNTIME_HOME;
const DEFAULT_ADMIN_DIRECTORY_SUMMARY_DEPTH = 2;
const DEFAULT_ADMIN_DIRECTORY_SUMMARY_LIMIT = 80;
const ROOTFS_PUBLISH_TIMEOUT_S = 60 * 60;
const PATH_COPY_ARCHIVE_FORMAT = "cocalc-path-copy-tar-gzip-v1";
const PATH_COPY_ARCHIVE_LIMIT_PREFIX = "PATH_COPY_ARCHIVE_LIMIT:";
const PATH_COPY_ARCHIVE_TIMEOUT_MS = 5 * 60 * 1000;
const STORAGE_WRAPPER = "/usr/local/sbin/cocalc-runtime-storage";
const PROJECT_RUSTIC_TIMEOUT_MS = 30 * 60 * 1000;
const BACKUP_SNAPSHOT_LOOKUP_TIMEOUT_MS = 5 * 60 * 1000;
const PROJECT_ROOTS_CACHE = join(data, "cache", "project-roots");
const PROJECT_SITE_MIGRATION_STAGING_DIR = ".project-site-migration-staging";
const PROJECT_SITE_MIGRATION_ROOTFS_STATE_PATH = ".local/share/cocalc/rootfs";
const SSH_WAKE_TIMEOUT_MS = Math.max(
  5_000,
  envToInt("COCALC_PROJECT_HOST_SSH_WAKE_TIMEOUT_MS", 120_000),
);
const SSH_WAKE_POLL_MS = Math.max(
  100,
  envToInt("COCALC_PROJECT_HOST_SSH_WAKE_POLL_MS", 500),
);
const QUOTA_CACHE_TTL_MS = Math.max(
  0,
  envToInt("COCALC_PROJECT_HOST_QUOTA_CACHE_TTL_MS", 60_000),
);
const PROJECT_QUOTA_REPAIR_SWEEP_MS = Math.max(
  60_000,
  envToInt("COCALC_PROJECT_QUOTA_REPAIR_SWEEP_MS", 60_000),
);
const PROJECT_QUOTA_REPAIR_BATCH_SIZE = Math.max(
  1,
  Math.min(256, envToInt("COCALC_PROJECT_QUOTA_REPAIR_BATCH_SIZE", 32)),
);
// While quotas applied in an earlier quota epoch remain (e.g., every project
// after the layout changed, when each joins its quota group), the audit takes
// more at a time: each needs only a few small btrfs commands, since what's
// read of the filesystem's quotas is shared (qgroup-scan.ts).  E.g., 10k
// quotas on a big host take about 40 minutes instead of 5 hours.
const PROJECT_QUOTA_MIGRATION_BATCH_SIZE = Math.max(
  1,
  Math.min(256, envToInt("COCALC_PROJECT_QUOTA_MIGRATION_BATCH_SIZE", 256)),
);
const PROJECT_QUOTA_OVERRIDE_SCAVENGE_MS = Math.max(
  60_000,
  envToInt("COCALC_PROJECT_QUOTA_OVERRIDE_SCAVENGE_MS", 5 * 60_000),
);
const PROJECT_QUOTA_OVERRIDE_DEFAULT_TTL_MS = Math.max(
  60 * 60_000,
  envToInt("COCALC_PROJECT_QUOTA_OVERRIDE_DEFAULT_TTL_MS", 12 * 60 * 60_000),
);
const PROJECT_QUOTA_OVERRIDE_HISTORY_RETENTION_MS = Math.max(
  24 * 60 * 60_000,
  envToInt(
    "COCALC_PROJECT_QUOTA_OVERRIDE_HISTORY_RETENTION_MS",
    7 * 24 * 60 * 60_000,
  ),
);
const sshWakeInFlight = new Map<string, Promise<number | null>>();
const quotaCache = new Map<
  string,
  {
    expires: number;
    value: {
      size: number;
      used: number;
      qgroupid?: string;
      scope?: "subvolume";
      warning?: string;
    };
  }
>();
const quotaInFlight = new Map<
  string,
  Promise<{
    size: number;
    used: number;
    qgroupid?: string;
    scope?: "subvolume";
    warning?: string;
  }>
>();
const projectQuotaGraceActive = new Set<string>();
const legacyProjectArchiveRestoreActive = new Set<string>();
const legacyProjectInitialBackupEgressExempt = new Set<string>();
const LEGACY_MIGRATION_INITIAL_BACKUP_OVERRIDE: ManagedBackupEgressOverride =
  "legacy-migration-initial-backup";
const LEGACY_MIGRATION_INITIAL_BACKUP_TAGS = [
  "legacy-migration",
  "legacy-migration-initial",
  "scheduled",
];
const projectVolumeQuotaManager = new ProjectVolumeQuotaManager(
  {
    observe: async (project_id, volume_kind) => {
      const vol = await getVolume(project_id, volume_kind === "scratch");
      return await vol.quota.get();
    },
    applyRaw: async (opts) => await applyManagedProjectVolumeQuotaRaw(opts),
  },
  logger,
);
const legacyProjectArchiveHandlers = createLegacyProjectArchiveHandlers({
  getOrEnsureVolume,
  getProjectQuota: async (project_id) => await getQuota({ project_id }),
  beginProjectQuotaOverride: async ({
    project_id,
    operation_id,
    minimum_bytes,
  }) =>
    await projectVolumeQuotaManager.beginTemporaryOverride({
      project_id,
      operation_id,
      kind: "legacy_project_archive_restore",
      minimum_bytes,
      expires_at: Date.now() + PROJECT_QUOTA_OVERRIDE_DEFAULT_TTL_MS,
      operation_class: "legacy_project_archive_restore",
      priority: "lifecycle",
    }),
  setProjectQuotaGraceActive: (project_id, active) => {
    if (active) {
      projectQuotaGraceActive.add(project_id);
    } else {
      projectQuotaGraceActive.delete(project_id);
    }
  },
  setProjectArchiveRestoreActive: (project_id, active) => {
    if (active) {
      legacyProjectArchiveRestoreActive.add(project_id);
    } else {
      legacyProjectArchiveRestoreActive.delete(project_id);
    }
  },
  markProjectArchiveInitialBackupExempt: (project_id) => {
    legacyProjectInitialBackupEgressExempt.add(project_id);
  },
  projectMountpoint,
  createWritableSnapshot: async (source, dest) =>
    await btrfsSnapshotWritable({ source, dest }),
  // the files only, as every snapshot in ~/.snapshots (subvolume-snapshots.ts)
  createProjectSnapshot: async ({ source, dest }) => {
    await btrfs({ args: ["subvolume", "snapshot", "-r", source, dest] });
  },
  deleteSubvolumeTree,
  invalidateProjectFsServer,
  touchProjectLastEdited,
  logger,
});

function volName(project_id: string) {
  return `project-${project_id}`;
}

function normalizePositivePort(value: unknown): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function quotaCacheKey(project_id: string, scratch?: boolean): string {
  return `${project_id}:${scratch ? "scratch" : "project"}`;
}

function invalidateQuotaCache(project_id: string, scratch?: boolean): void {
  quotaCache.delete(quotaCacheKey(project_id, scratch));
}

async function waitForProjectSshPort(
  project_id: string,
  timeoutMs = SSH_WAKE_TIMEOUT_MS,
  pollMs = SSH_WAKE_POLL_MS,
): Promise<number | null> {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    const port = normalizePositivePort(getProject(project_id)?.ssh_port);
    if (port != null) {
      return port;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

async function ensureProjectSshWake({
  account_id,
  project_id,
}: {
  account_id: string;
  project_id: string;
}): Promise<number | null> {
  const existingPort = normalizePositivePort(getProject(project_id)?.ssh_port);
  if (existingPort != null) {
    return existingPort;
  }
  const wakeKey = `${project_id}:${account_id}`;
  const existing = sshWakeInFlight.get(wakeKey);
  if (existing) {
    return await existing;
  }
  const task = (async () => {
    const row = getProject(project_id);
    if (!row) {
      return null;
    }
    const currentPort = normalizePositivePort(row.ssh_port);
    if (currentPort != null) {
      return currentPort;
    }

    const hostId = getLocalHostId();
    if (row.state !== "starting") {
      try {
        logger.debug("ssh wake start requested", {
          project_id,
          account_id,
          host_id: hostId,
          state: row.state,
        });
        await startProjectWithAdmission({
          account_id,
          project_id,
          autostart: true,
          timeout: SSH_WAKE_TIMEOUT_MS,
        });
      } catch (err) {
        logger.warn("ssh wake start project failed", {
          project_id,
          account_id,
          host_id: hostId,
          err: `${err}`,
        });
      }
    }

    const port = await waitForProjectSshPort(project_id);
    if (port == null) {
      logger.warn("ssh wake timed out waiting for ssh port", { project_id });
    } else {
      logger.debug("ssh wake project ready", { project_id, ssh_port: port });
    }
    return port;
  })().finally(() => {
    if (sshWakeInFlight.get(wakeKey) === task) {
      sshWakeInFlight.delete(wakeKey);
    }
  });
  sshWakeInFlight.set(wakeKey, task);
  return await task;
}

function scratchVolName(project_id: string) {
  return `${volName(project_id)}-scratch`;
}

function volumeName(project_id: string, scratch?: boolean) {
  return scratch ? scratchVolName(project_id) : volName(project_id);
}

function managedVolumeKind(scratch?: boolean): "home" | "scratch" {
  return scratch ? "scratch" : "home";
}

function managedProjectVolumeName(
  name: string,
): { project_id: string; volume_kind: "home" | "scratch" } | undefined {
  if (!name.startsWith("project-")) return;
  const raw = name.slice("project-".length);
  const scratch = raw.endsWith("-scratch");
  const project_id = scratch ? raw.slice(0, -"-scratch".length) : raw;
  if (!isValidUUID(project_id)) return;
  return {
    project_id,
    volume_kind: scratch ? "scratch" : "home",
  };
}

function withManagedTemporaryQuotaOverride<T>({
  subvolume_name,
  operation,
  minimum_bytes,
  run,
}: {
  subvolume_name: string;
  operation: string;
  minimum_bytes: number;
  run: () => Promise<T>;
}): Promise<T> | undefined {
  const managed = managedProjectVolumeName(subvolume_name);
  if (!managed) return;
  return projectVolumeQuotaManager.withTemporaryOverride(
    {
      ...managed,
      kind: "snapshot_cleanup",
      minimum_bytes,
      expires_at: Date.now() + PROJECT_QUOTA_OVERRIDE_DEFAULT_TTL_MS,
      operation_class: operation,
      priority: "interactive",
    },
    run,
  );
}

function currentFilesystemState() {
  const state = currentProjectFilesystemQuotaState();
  if (!state || fs == null || state.mountpoint !== fs.opts.mount) {
    throw new Error("project filesystem quota state is not initialized");
  }
  return state;
}

async function recordManagedProjectVolume({
  project_id,
  scratch,
  path,
  force = false,
}: {
  project_id: string;
  scratch?: boolean;
  path: string;
  force?: boolean;
}): Promise<string> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const volume_kind = managedVolumeKind(scratch);
  const existing = getProjectVolume(project_id, volume_kind);
  const filesystem = currentFilesystemState();
  if (
    !force &&
    existing?.present &&
    existing.mountpoint === fs.opts.mount &&
    existing.relative_path === volumeName(project_id, scratch) &&
    existing.filesystem_uuid === filesystem.filesystem_uuid
  ) {
    return projectVolumeIdentityKey(existing);
  }
  const identity = await getSubvolumeIdentity(path, { cache: !force });
  const recorded = recordProjectVolume({
    project_id,
    volume_kind,
    mountpoint: fs.opts.mount,
    relative_path: volumeName(project_id, scratch),
    identity: {
      ...identity,
      filesystem_uuid: filesystem.filesystem_uuid,
    },
  });
  if (recorded.changed) {
    invalidateProjectVolumeQuota({
      project_id,
      volume_kind,
      reason: "managed volume identity changed",
    });
  }
  return projectVolumeIdentityKey(recorded.row);
}

export async function ensureProjectVolumeIdentity(
  project_id: string,
  scratch?: boolean,
): Promise<string> {
  const recorded = getRecordedProjectVolumeIdentity(
    project_id,
    managedVolumeKind(scratch),
  );
  if (recorded) return recorded;
  const vol = await getVolume(project_id, scratch);
  return await recordManagedProjectVolume({
    project_id,
    scratch,
    path: vol.path,
    force: true,
  });
}

function requireHostId(): string {
  const id = getLocalHostId();
  if (!id) {
    throw Error("project-host id not set");
  }
  return id;
}

let fs: Filesystem | null = null;

function projectIdFromSubject(subject: string): string {
  const parts = subject.split(".");
  if (parts.length !== 2) {
    throw Error("subject must have 2 segments");
  }
  const raw = parts[1];
  if (!raw.startsWith("project-")) {
    throw Error("second segment must start with 'project-'");
  }
  const project_id = raw.slice("project-".length);
  if (!isValidUUID(project_id)) {
    throw Error("not a valid project id");
  }
  return project_id;
}

function viewerSubjectFromSubject(subject: string): {
  project_id: string;
  account_id: string;
} {
  const parsed = parseViewerFsSubject(subject);
  if (!parsed) {
    throw Error("invalid viewer fs subject");
  }
  return parsed;
}

function shareSubjectFromSubject(subject: string): {
  project_id: string;
  share_id: string;
  account_id: string;
} {
  const parsed = parseShareFsSubject(subject);
  if (!parsed) {
    throw Error("invalid share fs subject");
  }
  return parsed;
}

async function getTemporaryViewerReadPolicy({
  project_id,
  account_id,
}: {
  project_id: string;
  account_id: string;
}): Promise<ProjectViewerReadPolicy | undefined> {
  const client = getMasterConatClient();
  if (!client) {
    return undefined;
  }
  let response: GetTemporaryViewerReadPolicyResponse;
  try {
    response = (await callHub({
      client,
      host_id: requireHostId(),
      name: "publicDirectoryShares.getTemporaryViewerReadPolicy",
      args: [{ account_id, project_id }],
      timeout: 15_000,
    })) as GetTemporaryViewerReadPolicyResponse;
  } catch {
    return undefined;
  }
  if (
    response.project_id !== project_id ||
    response.account_id !== account_id
  ) {
    throw Error("temporary viewer grant authorization mismatch");
  }
  return response.read_policy;
}

async function getViewerReadPolicy({
  project_id,
  account_id,
}: {
  project_id: string;
  account_id: string;
}): Promise<ProjectViewerReadPolicy> {
  const row = getProject(project_id);
  const userEntry = row?.users?.[account_id];
  const group = typeof userEntry === "string" ? userEntry : userEntry?.group;
  const readPolicy =
    typeof userEntry === "string" ? undefined : userEntry?.read_policy;
  const temporaryPolicy = await getTemporaryViewerReadPolicy({
    project_id,
    account_id,
  });
  if (
    isProjectViewerRole(group) &&
    readPolicy &&
    Array.isArray(readPolicy.rules)
  ) {
    return temporaryPolicy
      ? { rules: [...readPolicy.rules, ...temporaryPolicy.rules] }
      : readPolicy;
  }
  if (temporaryPolicy && Array.isArray(temporaryPolicy.rules)) {
    return temporaryPolicy;
  }
  if (!isProjectViewerRole(group)) {
    throw new Error("account is not a viewer on this project");
  }
  if (!readPolicy || !Array.isArray(readPolicy.rules)) {
    throw new Error("viewer read policy is not configured");
  }
  return readPolicy;
}

async function getShareReadPolicy({
  project_id,
  share_id,
  account_id,
}: {
  project_id: string;
  share_id: string;
  account_id: string;
}): Promise<ProjectViewerReadPolicy> {
  const client = getMasterConatClient();
  if (!client) {
    throw Error("master Conat client is not initialized");
  }
  const response = (await callHub({
    client,
    host_id: requireHostId(),
    name: "publicDirectoryShares.authorizeRead",
    args: [{ account_id, project_id, share_id }],
    timeout: 15_000,
  })) as AuthorizePublicDirectoryShareReadResponse;
  if (response.project_id !== project_id || response.share_id !== share_id) {
    throw Error("public directory share authorization mismatch");
  }
  if (!response.read_policy || !Array.isArray(response.read_policy.rules)) {
    throw Error("public directory share read policy is not configured");
  }
  return response.read_policy;
}

function snapshotRestoreRoot(): string {
  return join(resolveProjectMountRoot(), SNAPSHOT_RESTORE_STAGING_ROOT);
}

async function ensureSnapshotRestoreRoot(): Promise<string> {
  const root = snapshotRestoreRoot();
  await sudo({ command: "mkdir", args: ["-p", root] });
  return root;
}

async function createImageCacheTempSubvolume(prefix: string): Promise<string> {
  await mkdir(IMAGE_CACHE, { recursive: true });
  const path = join(IMAGE_CACHE, `${prefix}${randomUUID()}`);
  await btrfs({
    args: ["subvolume", "create", path],
    err_on_exit: true,
    verbose: false,
  });
  return path;
}

async function createOverlayMountTempPath(): Promise<string> {
  await mkdir(PROJECT_ROOTS_CACHE, { recursive: true });
  const path = join(PROJECT_ROOTS_CACHE, randomUUID());
  await mkdir(path, { recursive: true });
  return path;
}

async function removeDirectoryTree(pathToRemove?: string): Promise<void> {
  if (!pathToRemove || !(await exists(pathToRemove))) return;
  await sudo({ command: "rm", args: ["-rf", pathToRemove] });
}

async function mountOverlayForPublish({
  lowerdir,
  upperdir,
  workdir,
  merged,
}: {
  lowerdir: string;
  upperdir: string;
  workdir: string;
  merged: string;
}): Promise<void> {
  await executeCode({
    verbose: false,
    err_on_exit: true,
    timeout: ROOTFS_PUBLISH_TIMEOUT_S,
    command: "sudo",
    args: [
      "-n",
      STORAGE_WRAPPER,
      "mount-overlay-project",
      lowerdir,
      upperdir,
      workdir,
      merged,
    ],
  });
}

async function unmountOverlayForPublish(merged: string): Promise<void> {
  await executeCode({
    verbose: false,
    timeout: ROOTFS_PUBLISH_TIMEOUT_S,
    command: "sudo",
    args: ["-n", STORAGE_WRAPPER, "umount-overlay-project", merged],
  }).catch(() => {});
}

async function rsyncTree({
  src,
  dest,
}: {
  src: string;
  dest: string;
}): Promise<void> {
  // This is used to materialize a merged overlayfs view into a publishable
  // tree. We intentionally do not preserve hardlinks from the merged view,
  // because overlayfs inode identity is not reliable enough for rsync -H and
  // can create bogus hardlinks between unrelated files in child images.
  await sudo({
    verbose: false,
    timeout: ROOTFS_PUBLISH_TIMEOUT_S,
    command: "copy-tree-preserve",
    args: [src, dest],
  });
}

async function tarSha256(pathToHash: string): Promise<string> {
  const { stdout } = await sudo({
    verbose: false,
    timeout: ROOTFS_PUBLISH_TIMEOUT_S,
    command: "tar-sha256-tree",
    args: [pathToHash],
  });
  const digest = `${stdout ?? ""}`.trim();
  if (!digest) {
    throw new Error("failed to compute published rootfs digest");
  }
  return digest;
}

async function directorySizeBytes(pathToMeasure: string): Promise<number> {
  const result = await sudo({
    verbose: false,
    err_on_exit: false,
    timeout: ROOTFS_PUBLISH_TIMEOUT_S,
    command: "du-bytes",
    args: [pathToMeasure],
  });
  const value = Number.parseInt(`${result.stdout}`.trim().split(/\s+/)[0], 10);
  if (!Number.isFinite(value)) {
    throw new Error(
      `failed to measure published rootfs size for ${pathToMeasure}`,
    );
  }
  if (result.exit_code !== 0) {
    logger.debug("du-bytes exited nonzero but returned a usable size", {
      path: pathToMeasure,
      exit_code: result.exit_code,
      stderr: result.stderr,
    });
  }
  return value;
}

async function backupRootfsTreeToRustic({
  sourcePath,
  backupHost,
  upload,
  lro,
  timings,
  timingPhase = "rustic_backup",
}: {
  sourcePath: string;
  backupHost: string;
  upload: Extract<RootfsArtifactTransferTarget, { backend: "rustic" }>;
  lro?: LroRef;
  timings?: ReturnType<typeof createPhaseTimingRecorder>;
  timingPhase?: string;
}): Promise<Extract<RootfsUploadedArtifactResult, { backend: "rustic" }>> {
  logger.info("rootfs rustic backup start", {
    backupHost,
    sourcePath,
    repo_selector: upload.repo_selector,
    artifact_backend: upload.artifact_backend,
  });
  const repoProfile = await ensureRootfsRusticRepoProfile({
    repo_selector: upload.repo_selector,
    repo_toml: upload.repo_toml,
  });
  const progress = createLroRusticReporter(lro, "upload");
  const progressHandler = progress
    ? createRusticProgressHandler({ onProgress: progress })
    : undefined;
  let stderrBuffer = "";
  const pushProgressChunk = (chunk?: string) => {
    if (!progressHandler || !chunk) return;
    stderrBuffer += chunk.replace(/\r/g, "\n");
    const parts = stderrBuffer.split("\n");
    stderrBuffer = parts.pop() ?? "";
    for (const part of parts) {
      const line = part.trim();
      if (line) {
        progressHandler(line);
      }
    }
  };
  const flushProgressChunk = () => {
    if (!progressHandler) return;
    const line = stderrBuffer.trim();
    stderrBuffer = "";
    if (line) {
      progressHandler(line);
    }
  };
  const tagArgs = ["--tag", "rootfs-release"];
  const profileArg = repoProfile.endsWith(".toml")
    ? repoProfile.slice(0, -5)
    : repoProfile;
  const runBackup = async () =>
    (await executeCode({
      verbose: false,
      err_on_exit: true,
      timeout: 6 * 60 * 60,
      command: "sudo",
      args: [
        "-n",
        STORAGE_WRAPPER,
        "rootfs-rustic-backup",
        sourcePath,
        profileArg,
        backupHost,
        ...tagArgs,
      ],
      env: progress ? { RUSTIC_PROGRESS_INTERVAL: "1s" } : undefined,
      streamCB: (event) => {
        if (event.type === "stderr" && typeof event.data === "string") {
          pushProgressChunk(event.data);
        } else if (event.type === "done") {
          flushProgressChunk();
        }
      },
    })) as { stdout: string };
  const { stdout } = timings
    ? await timings.measure(timingPhase, runBackup)
    : await runBackup();
  logger.info("rootfs rustic backup finished", {
    backupHost,
    sourcePath,
  });
  const parsed = JSON.parse(stdout);
  const snapshot_id = `${parsed?.id ?? ""}`.trim();
  if (!snapshot_id) {
    throw new Error("rustic backup did not return a snapshot id");
  }
  const summary = parsed?.summary ?? {};
  const packedBytes =
    Number(summary?.data_added_packed) ||
    Number(summary?.data_added) ||
    Number(summary?.total_bytes_processed) ||
    0;
  return {
    ok: true,
    backend: "rustic",
    artifact_kind: "full",
    artifact_format: "rustic",
    artifact_backend: upload.artifact_backend,
    artifact_sha256: snapshot_id,
    artifact_bytes: packedBytes,
    artifact_path: snapshot_id,
    snapshot_id,
    repo_selector: upload.repo_selector,
    repo_id: upload.repo_id,
    repo_root: upload.repo_root,
    region: upload.region,
    bucket_id: upload.bucket_id,
    bucket_name: upload.bucket_name,
    bucket_purpose: upload.bucket_purpose,
    phase_timings_ms: timings?.phase_timings_ms,
  };
}

async function btrfsSnapshotReadonly({
  source,
  dest,
}: {
  source: string;
  dest: string;
}): Promise<void> {
  await btrfs({
    args: ["subvolume", "snapshot", "-r", source, dest],
    err_on_exit: true,
    verbose: false,
  });
}

async function btrfsSnapshotWritable({
  source,
  dest,
}: {
  source: string;
  dest: string;
}): Promise<void> {
  await btrfs({
    args: ["subvolume", "snapshot", source, dest],
    err_on_exit: true,
    verbose: false,
  });
}

async function deleteSubvolumeTree(pathToDelete?: string): Promise<void> {
  if (!pathToDelete || !(await exists(pathToDelete))) return;
  const root = resolveProjectMountRoot();
  if (!isSubPath(root, pathToDelete)) {
    throw new Error(
      `refusing to delete subvolume outside mount root: ${pathToDelete}`,
    );
  }
  const rel = path.relative(root, pathToDelete);
  const tmp = await subvolume({ filesystem: fs!, name: rel, noCache: true });
  const snapshots = await tmp.snapshots.readdir().catch(() => []);
  for (const snapshot of snapshots) {
    await tmp.snapshots.delete(snapshot);
  }
  await btrfs({
    args: ["subvolume", "delete", pathToDelete],
    err_on_exit: true,
    verbose: false,
  });
}

async function createSnapshotRestoreClone({
  project_id,
  snapshot,
  applyQuota = true,
}: {
  project_id: string;
  snapshot: string;
  applyQuota?: boolean;
}): Promise<{ path: string }> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const vol = await getVolume(project_id);
  if (!(await vol.snapshots.exists(snapshot))) {
    throw new Error(`snapshot does not exist: ${snapshot}`);
  }
  const stagingRoot = await ensureSnapshotRestoreRoot();
  const stagedPath = join(
    stagingRoot,
    `${volName(project_id)}.snapshot-restore.${randomUUID()}`,
  );
  const snapshotPath = join(vol.path, vol.snapshots.path(snapshot));
  await btrfs({
    args: ["subvolume", "snapshot", snapshotPath, stagedPath],
    err_on_exit: true,
    verbose: false,
  });
  const { size } = await vol.quota.get();
  if (applyQuota && size) {
    const rel = path.relative(resolveProjectMountRoot(), stagedPath);
    const stagedSubvolume = await subvolume({
      filesystem: fs,
      name: rel,
      noCache: true,
    });
    await stagedSubvolume.quota.set(size);
  }
  return { path: stagedPath };
}

async function swapProjectHome({
  project_id,
  replacementPath,
}: {
  project_id: string;
  replacementPath: string;
}): Promise<{ oldHomePath: string }> {
  const home = projectMountpoint(project_id);
  if (!(await exists(home))) {
    throw new Error(`project home does not exist: ${home}`);
  }
  const stagingRoot = await ensureSnapshotRestoreRoot();
  const oldHomePath = join(
    stagingRoot,
    `${volName(project_id)}.restore-old.${randomUUID()}`,
  );
  invalidateProjectVolumeQuota({
    project_id,
    volume_kind: "home",
    reason: "project home replacement started",
  });
  markProjectVolumeAbsent(project_id, "home");
  await swapSnapshotHome({
    home,
    replacement: replacementPath,
    previous: oldHomePath,
    record: async () => {
      await recordManagedProjectVolume({
        project_id,
        path: home,
        force: true,
      });
    },
  });
  await joinHomeToQuotaGroup(project_id);
  return { oldHomePath };
}

// A home put in place (by a restore or a copy) counts against the project's
// quota with its history (project-quota-group.ts); if this fails, the
// project's next quota apply or audit adds it.
async function joinHomeToQuotaGroup(project_id: string): Promise<void> {
  try {
    await joinProjectQuotaGroup({
      project_id,
      mount: getMountPoint(),
      path: projectMountpoint(project_id),
    });
  } catch (err) {
    logger.warn("unable to add a home to its project's quota", {
      project_id,
      err: `${err}`,
    });
  }
  invalidateQuotaCache(project_id, false);
}

export async function getVolume(project_id: string, scratch?: boolean) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const vol = await fs.subvolumes.get(volumeName(project_id, scratch));
  if (!(await exists(vol.path))) {
    throw new Error(`project volume does not exist: ${vol.path}`);
  }
  const isSubvolume = await isBtrfsSubvolume(vol.path);
  if (!isSubvolume) {
    throw new Error(`project volume is not a btrfs subvolume: ${vol.path}`);
  }
  return vol;
}

// G1 (project-residency.ts): client file access never materializes a project
// that isn't placed here.
async function getResidentOrEnsureVolume(project_id: string) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const files = fs;
  return await getResidentHomeOrCreate({
    project_id,
    existing: async () => {
      const vol = await files.subvolumes.get(volName(project_id));
      if (!(await exists(vol.path))) return undefined;
      if (!(await isBtrfsSubvolume(vol.path))) {
        throw new Error(`project volume is not a btrfs subvolume: ${vol.path}`);
      }
      return vol;
    },
    create: async () =>
      await ensureVolume(project_id, undefined, { reportProvisioned: false }),
  });
}

async function getOrEnsureVolume(project_id: string) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const vol = await fs.subvolumes.get(volName(project_id));
  if (!(await exists(vol.path))) {
    return await ensureVolume(project_id, undefined, {
      reportProvisioned: false,
    });
  }
  const isSubvolume = await isBtrfsSubvolume(vol.path);
  if (!isSubvolume) {
    throw new Error(`project volume is not a btrfs subvolume: ${vol.path}`);
  }
  return vol;
}

export async function ensureVolume(
  project_id: string,
  scratch?: boolean,
  opts: { reportProvisioned?: boolean } = {},
) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const existing = getProjectVolume(project_id, managedVolumeKind(scratch));
  const filesystem = currentFilesystemState();
  const existed = await exists(
    join(fs.opts.mount, volumeName(project_id, scratch)),
  );
  const vol = await fs.subvolumes.ensure(volumeName(project_id, scratch));
  if (
    !existing?.present ||
    !existed ||
    existing.filesystem_uuid !== filesystem.filesystem_uuid ||
    existing.mountpoint !== fs.opts.mount
  ) {
    await recordManagedProjectVolume({
      project_id,
      scratch,
      path: vol.path,
      force: true,
    });
  }
  invalidateProjectFsServer(project_id);
  if (!scratch && opts.reportProvisioned !== false) {
    queueProjectProvisioned(project_id, true);
  }
  return vol;
}

export async function resetScratchVolume(
  project_id: string,
  opts: {
    expected_lifecycle_generation?: number;
    onTiming?: (phase: string, duration_ms: number) => void;
  } = {},
) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const measure = async <T>(phase: string, fn: () => Promise<T>) => {
    const started = Date.now();
    try {
      return await fn();
    } finally {
      try {
        opts.onTiming?.(phase, Date.now() - started);
      } catch (err) {
        logger.warn("scratch reset timing callback failed", {
          project_id,
          phase,
          err: `${err}`,
        });
      }
    }
  };
  return await withProjectVolumeLifecycleLock(project_id, async () => {
    if (opts.expected_lifecycle_generation != null) {
      assertProjectVolumeLifecycleGeneration(
        project_id,
        opts.expected_lifecycle_generation,
      );
    }
    const name = scratchVolName(project_id);
    const vol = await measure(
      "get",
      async () => await fs!.subvolumes.get(name),
    );
    invalidateProjectVolumeQuota({
      project_id,
      volume_kind: "scratch",
      reason: "scratch volume reset started",
    });
    markProjectVolumeAbsent(project_id, "scratch");
    if (await measure("exists", async () => await exists(vol.path))) {
      await measure("delete", async () => await fs!.subvolumes.delete(name));
    }
    const next = await measure(
      "create",
      async () => await fs!.subvolumes.ensure(name),
    );
    await measure("record", async () => {
      await recordManagedProjectVolume({
        project_id,
        scratch: true,
        path: next.path,
        force: true,
      });
    });
    invalidateProjectFsServer(project_id);
    invalidateQuotaCache(project_id, true);
    return next;
  });
}

export async function deleteVolume(
  project_id: string,
  opts: {
    reportProvisioned?: boolean;
    expected_archive_backup_id?: string;
    expected_archive_generation?: number;
    // Asked once every lock the deletion takes is held (the lifecycle lock,
    // then the persist lock a restore installs a home under), so no restore
    // can come between: why the deletion no longer applies, if it doesn't
    // (then nothing is deleted, and that reason is returned).
    superseded?: () => string | undefined;
  } = {},
): Promise<{ superseded?: string }> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  // Nothing may have the project's history open while its storage goes
  // (persist-volume.ts): streams of it close, and clients start over if
  // it comes back (e.g., restored from an archive).
  let superseded: string | undefined;
  const deleteFenced = () =>
    withProjectStorageFenced({ project_id, reason: "delete" }, async () => {
      if (opts.superseded != null) {
        superseded = opts.superseded();
        if (superseded != null) return;
        invalidateProjectVolumeLifecycle(project_id);
      }
      const deleteIfExists = async ({
        name,
        volume_kind,
        clearSnapshots = false,
      }: {
        name: string;
        volume_kind: "home" | "scratch";
        clearSnapshots?: boolean;
      }) => {
        const vol = await fs!.subvolumes.get(name);
        if (!(await exists(vol.path))) {
          if (volume_kind === "home") {
            // marked absent before any cleanup that could fail (G1)
            await removingHome(project_id, async () => {
              await deleteStagedArchiveSnapshots(vol);
            });
          } else {
            markProjectVolumeAbsent(project_id, volume_kind);
          }
          return;
        }
        if (clearSnapshots) {
          try {
            const snapshots = await vol.snapshots.readdir();
            if (snapshots.length > 0) {
              await vol.snapshots.batchDeletes(async () => {
                for (const snapshot of snapshots) {
                  await vol.snapshots.delete(snapshot);
                }
              });
            }
          } catch (err) {
            logger.warn("deleteVolume: snapshot cleanup failed", {
              project_id,
              name,
              err: `${err}`,
            });
          }
        }
        if (volume_kind === "home") {
          // G1: recorded absent before the subvolume goes, so a failure in the
          // delete or in the cleanup after it never leaves a home-less project
          // counted as resident.
          await removingHome(project_id, async () => {
            await fs!.subvolumes.delete(name);
            // Automatic archive staging lives outside the project subvolume.
            // This also covers deferred inventory cleanup after an unavailable
            // host returns, including the parent-already-absent case above.
            await deleteStagedArchiveSnapshots(vol);
          });
          return;
        }
        await fs!.subvolumes.delete(name);
        markProjectVolumeAbsent(project_id, volume_kind);
      };

      if (opts.expected_archive_generation == null) {
        await deleteIfExists({
          name: volName(project_id),
          volume_kind: "home",
          clearSnapshots: true,
        });
        await deleteIfExists({
          name: scratchVolName(project_id),
          volume_kind: "scratch",
        });
      } else {
        const expectedBackupId =
          `${opts.expected_archive_backup_id ?? ""}`.trim();
        if (!expectedBackupId) {
          throw new Error("an archive backup snapshot id is required");
        }
        const expectedGeneration = Number(opts.expected_archive_generation);
        if (
          !Number.isSafeInteger(expectedGeneration) ||
          expectedGeneration <= 0
        ) {
          throw new Error("a valid archive backup generation is required");
        }
        const volume = await getVolumeForBackup(project_id);
        try {
          if (!(await volume.rustic.snapshotExists({ id: expectedBackupId }))) {
            throw new Error(
              `refusing to archive project because final backup ${expectedBackupId} no longer exists`,
            );
          }
          const status = await assertFrozenVolumeMatchesBackup({
            volume,
            expectedGeneration,
          });
          // Scratch is ephemeral. Delete it before the durable home volume so a
          // scratch cleanup failure can never reopen a project after home data
          // was already removed. The durable backup was verified first.
          await deleteIfExists({
            name: scratchVolName(project_id),
            volume_kind: "scratch",
          });
          // G1: recorded absent before the home goes (see removingHome)
          await removingHome(project_id, async () => {
            if (status === "present") {
              await fs!.subvolumes.delete(volName(project_id));
            }
            await deleteStagedArchiveSnapshots(volume);
          });
        } catch (err) {
          // If cleanup did not complete, return the retained volume to a writable
          // state before a retry. A missing volume is the idempotent-success case
          // and releaseArchiveVolumeFreeze is a no-op.
          await releaseArchiveVolumeFreeze(volume).catch((releaseErr) => {
            logger.error("unable to release failed archive deletion freeze", {
              project_id,
              err: `${releaseErr}`,
            });
          });
          throw err;
        }
      }
      // the project's edit history goes with its home
      await deletePersistVolume(project_id);
      deleteProjectVolumeQuotas(project_id);
      deleteProjectVolumeQuotaOverrides(project_id);
      invalidateProjectFsServer(project_id);
    });
  if (opts.superseded == null) {
    invalidateProjectVolumeLifecycle(project_id);
  }
  await withProjectVolumeLifecycleLock(project_id, async () => {
    // (first without the fence, which would disturb a project running here)
    superseded = opts.superseded?.();
    if (superseded != null) return;
    // G1: from before the caches are invalidated until the ledger says so,
    // client file access treats the project as not resident here, and a
    // client's volume creation (getResidentOrEnsureVolume) waits for this
    // lock, then checks again.
    await whileProjectStorageDeleting(project_id, async () => {
      await deleteFenced();
      if (superseded == null && opts.reportProvisioned !== false) {
        queueProjectProvisioned(project_id, false);
      }
    });
  });
  if (superseded != null) {
    return { superseded };
  }
  await deleteBackupIndexCache(project_id);
  return {};
}

export async function releaseProjectArchiveFreeze(
  project_id: string,
  expected_generation: number,
): Promise<{ status: "absent" | "already-writable" | "released" }> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  return await withProjectVolumeLifecycleLock(project_id, async () => {
    const volume = await fs!.subvolumes.get(volName(project_id));
    const status = await releaseArchiveVolumeFreezeIfGenerationMatches({
      volume,
      expectedGeneration: expected_generation,
    });
    return { status };
  });
}

async function getVolumeUnchecked(project_id: string) {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  return await fs.subvolumes.get(volName(project_id));
}

async function getVolumeForBackup(project_id: string) {
  const vol = await getVolumeUnchecked(project_id);
  // Safe to override: each Subvolume owns its SandboxedFilesystem instance.
  vol.fs.rusticRepo = await resolveRusticRepo(project_id);
  return vol;
}

export function getMountPoint(): string {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  return fs.opts.mount;
}

function resolveProjectMountRoot(): string {
  if (fs != null) {
    return fs.opts.mount;
  }
  if (fileServerMountpoint) {
    return fileServerMountpoint;
  }
  return join(data, "btrfs", "mnt");
}

export function getFileServerRuntimeStatus():
  | {
      mount: string;
      bees: ReturnType<Filesystem["getBeesStatus"]>;
      quota_queue: ReturnType<Filesystem["getQuotaQueueStatus"]>;
    }
  | undefined {
  if (fs == null) return undefined;
  return {
    mount: fs.opts.mount,
    bees: fs.getBeesStatus(),
    quota_queue: fs.getQuotaQueueStatus(),
  };
}

export async function listProvisionedProjects(): Promise<string[]> {
  return listProvisionedProjectIdsFromInventory();
}

async function cleanupOrphanedArchiveSnapshotStaging(): Promise<void> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  let cleaned = 0;
  let errors = 0;
  for (const name of await listStagedArchiveVolumeNames(fs.opts.mount)) {
    const match = name.match(/^project-([0-9a-f-]{36})$/i);
    if (!match || !isValidUUID(match[1])) continue;
    try {
      const volume = await fs.subvolumes.get(name);
      const status = await deleteOrphanedStagedArchiveSnapshots(volume);
      if (status === "deleted") cleaned += 1;
    } catch (err) {
      errors += 1;
      logger.warn("orphaned archive snapshot staging cleanup failed", {
        project_id: match[1].toLowerCase(),
        err: `${err}`,
      });
    }
  }
  if (cleaned || errors) {
    logger.info("orphaned archive snapshot staging cleanup complete", {
      cleaned,
      errors,
    });
  }
}

export async function bootstrapProvisionedProjectInventory(): Promise<
  string[] | undefined
> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  await cleanupOrphanedArchiveSnapshotStaging();
  const filesystem = currentFilesystemState();
  if (projectVolumeInventoryBootstrapped(filesystem.filesystem_uuid)) {
    return;
  }
  const listed = await fs.subvolumes.listWithIdentity();
  const volumes: Parameters<
    typeof bootstrapProjectVolumeInventory
  >[0]["volumes"] = [];
  for (const entry of listed) {
    const match = entry.path.match(/^project-([0-9a-f-]{36})(-scratch)?$/i);
    if (!match || !isValidUUID(match[1])) continue;
    volumes.push({
      project_id: match[1].toLowerCase(),
      volume_kind: match[2] ? "scratch" : "home",
      mountpoint: fs.opts.mount,
      relative_path: entry.path,
      identity: {
        filesystem_uuid: filesystem.filesystem_uuid,
        subvolume_id: entry.subvolume_id,
        volume_uuid: entry.volume_uuid,
        generation: entry.generation,
      },
    });
  }
  bootstrapProjectVolumeInventory({
    filesystem_uuid: filesystem.filesystem_uuid,
    mountpoint: fs.opts.mount,
    volumes,
  });
  logger.info("bootstrapped managed project volume inventory", {
    filesystem_uuid: filesystem.filesystem_uuid,
    volumes: volumes.length,
  });
  return listProvisionedProjectIdsFromInventory();
}

export async function verifyProvisionedProjectInventoryBatch(
  limit = 32,
): Promise<{
  checked: number;
  missing: number;
  identity_changed: number;
  errors: number;
}> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  await cleanupOrphanedArchiveSnapshotStaging();
  const filesystem = currentFilesystemState();
  const counts = {
    checked: 0,
    missing: 0,
    identity_changed: 0,
    errors: 0,
  };
  for (const row of nextProjectVolumeVerificationBatch(limit)) {
    counts.checked += 1;
    const path = join(row.mountpoint, row.relative_path);
    try {
      if (
        row.mountpoint !== fs.opts.mount ||
        row.filesystem_uuid !== filesystem.filesystem_uuid ||
        !(await exists(path))
      ) {
        if (markProjectVolumeAbsent(row.project_id, row.volume_kind)) {
          invalidateProjectVolumeQuota({
            project_id: row.project_id,
            volume_kind: row.volume_kind,
            reason: "managed volume missing during bounded inventory audit",
          });
          if (row.volume_kind === "home") {
            queueProjectProvisioned(row.project_id, false);
          }
        }
        counts.missing += 1;
        continue;
      }
      const identity = await getSubvolumeIdentity(path, { cache: false });
      const recorded = recordProjectVolume({
        project_id: row.project_id,
        volume_kind: row.volume_kind,
        mountpoint: fs.opts.mount,
        relative_path: row.relative_path,
        identity: {
          ...identity,
          filesystem_uuid: filesystem.filesystem_uuid,
        },
      });
      if (recorded.changed) {
        counts.identity_changed += 1;
        invalidateProjectVolumeQuota({
          project_id: row.project_id,
          volume_kind: row.volume_kind,
          reason: "managed volume identity changed during bounded audit",
        });
      }
    } catch (err) {
      counts.errors += 1;
      logger.warn("managed project volume inventory verification failed", {
        project_id: row.project_id,
        volume_kind: row.volume_kind,
        path,
        err: `${err}`,
      });
    }
  }
  return counts;
}

function projectMountpoint(project_id: string): string {
  return join(resolveProjectMountRoot(), volName(project_id));
}

export function getScratchMountpoint(project_id: string): string {
  return join(getMountPoint(), scratchVolName(project_id));
}

function truthyEnv(value: string | undefined): boolean {
  const normalized = `${value ?? ""}`.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

export function getSharedScratchMountpoint(): string | undefined {
  if (!truthyEnv(process.env.COCALC_SHARED_SCRATCH_ENABLED)) {
    return undefined;
  }
  const mount =
    `${process.env.COCALC_SHARED_SCRATCH_HOST_MOUNT ?? "/mnt/cocalc-scratch"}`.trim();
  return mount.startsWith("/") ? mount : undefined;
}

export function getProjectSandboxFilesystem(
  project_id: string,
): SandboxedFilesystem {
  return createProjectSandboxFilesystem({
    project_id,
    home: projectMountpoint(project_id),
    rootfs: getRootfsMountpoint(project_id),
    scratch: getScratchMountpoint(project_id),
    sharedScratch: getSharedScratchMountpoint(),
  });
}

function isSubPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeProjectRelativePath(rawPath: string): string {
  const normalized = path.posix.normalize(rawPath.replace(/\\/g, "/"));
  if (normalized === "." || normalized === "/") {
    return "";
  }
  const runtimeRelative = projectRuntimeHomeRelativePath(normalized);
  if (runtimeRelative != null) {
    return runtimeRelative;
  }
  return normalized.replace(/^\/+/, "");
}

function isProjectRootfsRelativePath(rawPath: string): boolean {
  const relativePath = normalizeProjectRelativePath(rawPath);
  return (
    relativePath === PROJECT_IMAGE_PATH ||
    relativePath.startsWith(`${PROJECT_IMAGE_PATH}/`)
  );
}

function needsPrivilegedProjectRestore({
  root,
  scratch,
  restorePath,
  relDest,
}: {
  root: string;
  scratch: string;
  restorePath: string;
  relDest: string;
}): boolean {
  if (!restorePath) {
    return root !== scratch;
  }
  if (isProjectRootfsRelativePath(restorePath)) {
    return true;
  }
  if (root === scratch) {
    return false;
  }
  return relDest.length > 0 && isProjectRootfsRelativePath(relDest);
}

async function assertBackupSnapshotExists({
  project_id,
  id,
}: {
  project_id: string;
  id: string;
}): Promise<void> {
  const profilePath = await resolveRusticRepo(project_id);
  const snapshotHost = await getRusticSnapshotHost({
    id,
    repo: profilePath,
    timeout: BACKUP_SNAPSHOT_LOOKUP_TIMEOUT_MS,
  });
  if (snapshotHost !== `project-${project_id}` && snapshotHost !== project_id) {
    throw new Error(`backup ${id} not found for project ${project_id}`);
  }
}

// Fetched, published and cached backup configurations; an invalidation also
// stops a fetch already in flight (see BackupConfigs and BackupProfiles).
const backupConfigs = new BackupConfigs({
  fetch: (project_id) => fetchBackupConfig(project_id),
  profilePath: (project_id) =>
    join(secrets, "rustic", `project-${project_id}.toml`),
  onRetry: (info) => logger.warn("backup config fetch failed; retrying", info),
  onRemovalFailed: (info) => logger.warn("backup profile removal failed", info),
});

let backupConfigInvalidationSub: any = null;

// For one project, also reports its cached backup profile: removed, absent
// (none existed) or failed (see BackupConfigs.invalidate). Passed through as
// is: what the hub is told is decided by invalidateBackupConfigReply.
export async function invalidateBackupConfig(
  project_id?: string,
): Promise<{ profile?: "removed" | "absent" | "failed"; error?: unknown }> {
  return await backupConfigs.invalidate(project_id);
}

async function withBackupConfigRefreshOnMissingBucket<T>({
  project_id,
  op,
  run,
}: {
  project_id: string;
  op: string;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!looksLikeMissingBackupBucketError(err)) {
      throw err;
    }
    logger.warn("backup op detected missing bucket; refreshing config", {
      project_id,
      op,
      err: `${err}`,
    });
    await invalidateBackupConfig(project_id);
    await ensureBackupConfig(project_id);
    return await run();
  }
}

async function startBackupConfigInvalidation(client: ConatClient) {
  if (backupConfigInvalidationSub) return;
  const hostId = getLocalHostId();
  if (!hostId) return;
  const subject = `project-host.${hostId}.backup.invalidate`;
  try {
    backupConfigInvalidationSub = await client.subscribe(subject);
  } catch (err) {
    logger.warn("backup config invalidation subscribe failed", {
      subject,
      err: String(err),
    });
    return;
  }
  (async () => {
    for await (const _msg of backupConfigInvalidationSub) {
      try {
        await invalidateBackupConfig();
      } catch (err) {
        logger.warn("backup config refresh failed", err);
      }
    }
  })().catch((err) =>
    logger.error("backup config invalidation loop failed", err),
  );
}

async function fetchBackupConfig(
  project_id: string,
): Promise<ProjectBackupConfig | null> {
  logger.debug("fetchBackupConfig", { project_id });
  const client = getMasterConatClient();
  if (!client) {
    logger.debug("ERROR: master");
    throw Error(
      "master conat client must be configured before calling fetchBackupConfig",
    );
  }
  void startBackupConfigInvalidation(client);
  if (!client) return null;
  const hostId = getLocalHostId();
  if (!hostId) return null;
  return await callHub({
    client,
    host_id: hostId,
    name: "hosts.getBackupConfig",
    args: [{ project_id }],
    timeout: 30000,
  });
}

async function reportBackupSuccess(
  project_id: string,
  time: Date,
  generation?: number | null,
): Promise<void> {
  const client = getMasterConatClient();
  if (!client) {
    throw new Error("backup success not reported: master conat client missing");
  }
  const hostId = getLocalHostId();
  if (!hostId) throw new Error("backup success not reported: host id missing");
  await callHub({
    client,
    host_id: hostId,
    name: "hosts.recordProjectBackup",
    args: [{ project_id, time, generation }],
    timeout: 30000,
  });
}

async function getLatestKnownBackupId(
  project_id: string,
): Promise<string | undefined> {
  const backups = await listProjectBackupIds(project_id);
  return backups.at(-1)?.id;
}

async function deleteRemoteProjectBackupIndex({
  project_id,
  backup_id,
}: {
  project_id: string;
  backup_id: string;
}): Promise<void> {
  const client = getMasterConatClient();
  if (!client) {
    throw new Error("master conat client missing");
  }
  const hostId = getLocalHostId();
  if (!hostId) {
    throw new Error("local host_id missing");
  }
  await callHub({
    client,
    host_id: hostId,
    name: "hosts.deleteProjectBackupIndex",
    args: [{ project_id, backup_id }],
    timeout: 30000,
  });
}

async function ensureBackupConfig(project_id: string): Promise<string | null> {
  logger.debug("ensureBackupConfig", { project_id });
  return await backupConfigs.ensure(project_id);
}

async function getBackupIndexStoreConfig(
  project_id: string,
): Promise<ProjectBackupIndexStoreConfig | null> {
  const cached = backupConfigs.cached(project_id);
  if (cached) {
    return cached.index_store ?? null;
  }
  await ensureBackupConfig(project_id);
  return backupConfigs.cached(project_id)?.index_store ?? null;
}

export async function resolveRusticRepo(project_id?: string): Promise<string> {
  if (!project_id) return rusticRepo;
  const profilePath = await ensureBackupConfig(project_id);
  if (!profilePath) {
    throw new Error(`missing backup config for project ${project_id}`);
  }
  return profilePath;
}

// Map a container path (relative to the runtime home) to an absolute host path
// inside the project's btrfs subvolume. Throws if the path escapes the project
// root or if an absolute path is outside the runtime home.
// Returns both the resolved path and the project base for additional checks.
function projectHostPath(
  project_id: string,
  containerPath: string,
): { hostPath: string; base: string } {
  // absolute host path to project root
  const base = projectMountpoint(project_id);
  const runtimeRelative = path.posix.isAbsolute(containerPath)
    ? projectRuntimeHomeRelativePath(containerPath)
    : undefined;
  if (path.posix.isAbsolute(containerPath) && runtimeRelative == null) {
    throw Error(
      `container path must be within project runtime home (${DEFAULT_PROJECT_RUNTIME_HOME}): ${containerPath}`,
    );
  }
  const rel = runtimeRelative ?? containerPath;
  const joined = path.normalize(path.join(base, rel));
  if (!joined.startsWith(base)) {
    throw Error(`path escapes project root: ${containerPath}`);
  }
  return { hostPath: joined, base };
}

function normalizeAdminDirectorySummaryRoot(rawPath?: string): string {
  const raw = `${rawPath ?? DEFAULT_ADMIN_DIRECTORY_SUMMARY_ROOT}`.trim();
  const absolute = raw.startsWith("/")
    ? path.posix.normalize(raw)
    : path.posix.normalize(
        path.posix.join(DEFAULT_ADMIN_DIRECTORY_SUMMARY_ROOT, raw),
      );
  if (
    absolute !== DEFAULT_ADMIN_DIRECTORY_SUMMARY_ROOT &&
    !absolute.startsWith(`${DEFAULT_ADMIN_DIRECTORY_SUMMARY_ROOT}/`)
  ) {
    throw new Error("directory summary path must be under /home/user");
  }
  return absolute;
}

function normalizeAdminDirectorySummaryLimit(limit?: number): number {
  const n = Number(limit ?? DEFAULT_ADMIN_DIRECTORY_SUMMARY_LIMIT);
  if (!Number.isFinite(n)) return DEFAULT_ADMIN_DIRECTORY_SUMMARY_LIMIT;
  return Math.max(1, Math.min(200, Math.floor(n)));
}

function normalizeAdminDirectorySummaryDepth(max_depth?: number): number {
  const n = Number(max_depth ?? DEFAULT_ADMIN_DIRECTORY_SUMMARY_DEPTH);
  if (!Number.isFinite(n)) return DEFAULT_ADMIN_DIRECTORY_SUMMARY_DEPTH;
  return Math.max(0, Math.min(3, Math.floor(n)));
}

function directorySummaryEntryType(entry: any): DirectorySummaryEntry["type"] {
  if (entry?.isDirectory?.()) return "directory";
  if (entry?.isFile?.()) return "file";
  if (entry?.isSymbolicLink?.()) return "symlink";
  return "other";
}

function shouldDescendAdminDirectory(containerPath: string): boolean {
  const name = path.posix.basename(containerPath);
  if (!name.startsWith(".")) return true;
  return name === ".ssh";
}

async function getDirectorySummary({
  project_id,
  path: rawPath,
  max_depth,
  limit,
}: {
  project_id: string;
  path?: string;
  max_depth?: number;
  limit?: number;
}): Promise<DirectorySummary> {
  const root = normalizeAdminDirectorySummaryRoot(rawPath);
  const normalizedDepth = normalizeAdminDirectorySummaryDepth(max_depth);
  const normalizedLimit = normalizeAdminDirectorySummaryLimit(limit);
  const rootHostPath = projectHostPath(project_id, root).hostPath;
  const entries: DirectorySummaryEntry[] = [];
  let truncated = false;

  const visit = async (
    containerDir: string,
    hostDir: string,
    depth: number,
  ): Promise<void> => {
    if (entries.length >= normalizedLimit) {
      truncated = true;
      return;
    }
    let dirents: any[];
    try {
      dirents = await readdir(hostDir, { withFileTypes: true });
    } catch (err) {
      entries.push({
        path: containerDir,
        type: "other",
        size: null,
        mtime: `unreadable: ${err}`,
      });
      return;
    }
    dirents.sort((a, b) => `${a.name}`.localeCompare(`${b.name}`));
    for (const entry of dirents) {
      if (entries.length >= normalizedLimit) {
        truncated = true;
        return;
      }
      const entryContainerPath = path.posix.join(containerDir, `${entry.name}`);
      const entryHostPath = path.join(hostDir, `${entry.name}`);
      const type = directorySummaryEntryType(entry);
      let size: number | null = null;
      let mtime: string | null = null;
      try {
        const st = await lstat(entryHostPath);
        size = Number.isFinite(st.size) ? st.size : null;
        mtime = st.mtime instanceof Date ? st.mtime.toISOString() : null;
      } catch {
        // Keep the summary useful if one entry disappears mid-scan.
      }
      entries.push({
        path: entryContainerPath,
        type,
        size,
        mtime,
      });
      if (
        type === "directory" &&
        depth < normalizedDepth &&
        shouldDescendAdminDirectory(entryContainerPath)
      ) {
        await visit(entryContainerPath, entryHostPath, depth + 1);
      }
    }
  };

  await visit(root, rootHostPath, 0);
  return {
    project_id,
    root,
    max_depth: normalizedDepth,
    limit: normalizedLimit,
    truncated,
    entries,
  };
}

export function configureProjectHostAcpContainerFileIO(): void {
  setContainerFileIO({
    mountPoint: projectMountpoint,
    readFile: async (project_id: string, p: string) => {
      return (await getProjectSandboxFilesystem(project_id).readFile(
        p,
        "utf8",
      )) as string;
    },
    writeFile: async (project_id: string, p: string, content: string) => {
      await getProjectSandboxFilesystem(project_id).writeFile(p, content);
    },
  });
}

export async function resolveProjectContainerPath(
  project_id: string,
  containerPath: string,
): Promise<string> {
  const fs = getProjectSandboxFilesystem(project_id);
  return await fs.safeAbsPath(containerPath);
}

async function mount({
  project_id,
  scratch,
}: {
  project_id: string;
  scratch?: boolean;
}): Promise<{ path: string }> {
  logger.debug("mount", { project_id, scratch });
  const path = scratch
    ? getScratchMountpoint(project_id)
    : projectMountpoint(project_id);
  if (await exists(path)) {
    return { path };
  }
  const vol = await ensureVolume(project_id, scratch, {
    // Resolving a data-plane path only proves that a local cache volume exists.
    // It does not prove that an unprovisioned project's backup was recovered.
    reportProvisioned: false,
  });
  return { path: vol.path };
}

async function clone({
  project_id,
  src_project_id,
}: {
  project_id: string;
  src_project_id: string;
}): Promise<void> {
  logger.debug("clone", { project_id });

  if (fs == null) {
    throw Error("file server not initialized");
  }
  // with its edit history (persist-volume.ts)
  await cloneProjectWithPersistVolume({
    src_project_id,
    project_id,
    cloneHome: async () => {
      await fs!.subvolumes.clone(volName(src_project_id), volName(project_id));
      // made outside any group, like its history (which joins by itself)
      await joinHomeToQuotaGroup(project_id);
    },
  });
  // the group's limit now, not at the copy's first quota check
  await limitNewProjectQuotaGroup({
    project_id,
    mount: getMountPoint(),
    home: projectMountpoint(project_id),
    history: persistVolumePath(project_id),
  }).catch((err) => {
    // (its next quota check sets it)
    logger.warn("unable to limit a copied project's quota group", {
      project_id,
      err: `${err}`,
    });
  });
  await recordManagedProjectVolume({
    project_id,
    path: projectMountpoint(project_id),
    force: true,
  });
  await resetClonedProjectState(projectMountpoint(project_id));
  queueProjectProvisioned(project_id, true);
}

async function getUsage({ project_id }: { project_id: string }): Promise<{
  size: number;
  used: number;
  free: number;
}> {
  logger.debug("getUsage", { project_id });
  const vol = await getVolume(project_id);
  return await vol.quota.usage();
}

async function getQuota({
  project_id,
  scratch,
}: {
  project_id: string;
  scratch?: boolean;
}): Promise<{
  size: number;
  used: number;
  qgroupid?: string;
  scope?: "subvolume";
  warning?: string;
}> {
  logger.debug("getQuota", { project_id, scratch });
  const cacheKey = quotaCacheKey(project_id, scratch);
  if (QUOTA_CACHE_TTL_MS > 0) {
    const cached = quotaCache.get(cacheKey);
    if (cached != null && cached.expires > Date.now()) {
      return cached.value;
    }
    const inflight = quotaInFlight.get(cacheKey);
    if (inflight != null) {
      return await inflight;
    }
  }
  const volName = volumeName(project_id, scratch);
  const load = (async () => {
    if (fs == null) {
      throw Error("file server not initialized");
    }
    const vol = await fs.subvolumes.get(volName);
    const value = scratch
      ? await vol.quota.get()
      : await projectHomeQuota(project_id, vol);
    if (QUOTA_CACHE_TTL_MS > 0) {
      quotaCache.set(cacheKey, {
        expires: Date.now() + QUOTA_CACHE_TTL_MS,
        value,
      });
    }
    return value;
  })();
  if (QUOTA_CACHE_TTL_MS <= 0) {
    return await load;
  }
  quotaInFlight.set(cacheKey, load);
  try {
    return await load;
  } finally {
    if (quotaInFlight.get(cacheKey) === load) {
      quotaInFlight.delete(cacheKey);
    }
  }
}

// The project's disk quota and usage: its files and edit history together
// (project-quota-group.ts).
// `forQuota`: count usage against that quota, not the home's limit as it is
// (a start with a new quota, checked before it is applied).
export async function projectHomeQuota(
  project_id: string,
  vol: { path: string; quota: { get: () => Promise<SubvolumeQuotaInfo> } },
  { forQuota }: { forQuota?: number } = {},
): Promise<SubvolumeQuotaInfo & ProjectQuotaBreakdown> {
  const quota = await vol.quota.get();
  try {
    return await projectQuotaWithHistory({
      project_id,
      home: vol.path,
      history: persistVolumePath(project_id),
      quota,
      forQuota,
    });
  } catch (err) {
    logger.warn("unable to read a project's quota group", {
      project_id,
      err: `${err}`,
    });
    return quota;
  }
}

// Runs fn with room for `bytes` more in the project's disk quota: a temporary
// override, released afterwards (e.g., while a restore holds an extra copy of
// the history, persist-volume.ts restoreBackupWithHistory).
async function withProjectQuotaRoom<T>(
  project_id: string,
  bytes: number,
  fn: () => Promise<T>,
): Promise<T> {
  const { size } = await getQuota({ project_id });
  if (!(size > 0) || !(bytes > 0)) return await fn();
  const handle = await projectVolumeQuotaManager.beginTemporaryOverride({
    project_id,
    kind: "restore_history",
    minimum_bytes: size + bytes,
    expires_at: Date.now() + PROJECT_QUOTA_OVERRIDE_DEFAULT_TTL_MS,
    operation_class: "restore_backup",
    priority: "lifecycle",
  });
  try {
    return await fn();
  } finally {
    // (if this fails, the override scavenger releases it when it expires)
    await handle.release().catch((err) =>
      logger.warn("unable to release a restore's quota room", {
        project_id,
        err: `${err}`,
      }),
    );
  }
}

async function applyManagedProjectVolumeQuotaRaw({
  project_id,
  volume_kind,
  size,
  force_write = false,
  operation_id,
  operation_class,
  priority = "interactive",
}: {
  project_id: string;
  volume_kind: "home" | "scratch";
  size: number;
  force_write?: boolean;
  operation_id?: string;
  operation_class: string;
  priority?: "lifecycle" | "interactive" | "scheduled" | "scavenger";
}): Promise<{ volume_identity: string; incomplete?: string }> {
  const target = Math.floor(size);
  if (!Number.isFinite(target) || target <= 0) {
    throw new Error("raw managed project quota must be finite and positive");
  }
  const scratch = volume_kind === "scratch";
  const vol = await getVolume(project_id, scratch);
  const volume_identity = await recordManagedProjectVolume({
    project_id,
    scratch,
    path: vol.path,
  });
  if (force_write || (await vol.quota.get()).size !== target) {
    await vol.quota.set(target, {
      project_id,
      volume_kind,
      operation_id,
      operation_class,
      priority,
    });
  }
  let incomplete: string | undefined;
  if (!scratch) {
    // The project's files and edit history together (project-quota-group.ts).
    // If this fails (e.g., deferred under I/O pressure), each has a limit of
    // its own meanwhile, and the quota is checked again soon (incomplete).
    await syncProjectQuotaGroup({
      project_id,
      mount: vol.filesystem.opts.mount,
      home: vol.path,
      history: persistVolumePath(project_id),
      quota: target,
      force: force_write,
      operation_id,
      operation_class,
      priority,
    }).catch((err) => {
      // background work held off: the audit tries again soon, as for the
      // limit (repairProjectQuotaLimits)
      if (err instanceof BtrfsMutationDeferredError) throw err;
      logger.warn("unable to update project quota group", {
        project_id,
        err: `${err}`,
      });
      incomplete = `project quota group not updated: ${err}`;
    });
    // its own limit, a safety net
    await syncPersistVolumeQuota(project_id, target).catch((err) => {
      logger.warn("unable to update persist volume quota", {
        project_id,
        err: `${err}`,
      });
    });
  }
  invalidateQuotaCache(project_id, scratch);
  return { volume_identity, ...(incomplete ? { incomplete } : {}) };
}

export async function reconcileManagedProjectVolumeQuota({
  project_id,
  volume_kind,
  operation_id,
  operation_class,
  priority,
  force_write,
}: {
  project_id: string;
  volume_kind: "home" | "scratch";
  operation_id?: string;
  operation_class: string;
  priority?: "lifecycle" | "interactive" | "scheduled" | "scavenger";
  force_write?: boolean;
}): Promise<number> {
  return await projectVolumeQuotaManager.applyEffectiveQuota({
    project_id,
    volume_kind,
    operation_id,
    operation_class,
    priority,
    force_write,
  });
}

async function setQuota({
  project_id,
  size,
  scratch,
}: {
  project_id: string;
  size: number | string;
  scratch?: boolean;
}): Promise<void> {
  logger.debug("setQuota", { project_id, scratch });
  const bytes = Number(size);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error("managed project quotas must be finite and positive");
  }
  const volume_kind = managedVolumeKind(scratch);
  acceptProjectVolumeQuotaDesired({
    project_id,
    volume_kind,
    desired_bytes: Math.floor(bytes),
  });
  await reconcileManagedProjectVolumeQuota({
    project_id,
    volume_kind,
    operation_class: "interactive_quota_update",
  });
}

// How project quotas are laid out on the filesystem: since "project-groups",
// a project's files and edit history count against one quota
// (project-quota-group.ts).
const PROJECT_QUOTA_LAYOUT = "project-groups";

function projectQuotaRepairEnabled(): boolean {
  const raw = `${process.env.COCALC_PROJECT_QUOTA_REPAIR ?? "yes"}`
    .trim()
    .toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

async function repairProjectVolumeQuota({
  row,
}: {
  row: ProjectVolumeQuotaRow;
}): Promise<"repaired" | "ok" | "missing"> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  const effective = effectiveProjectVolumeQuotaBytes({
    project_id: row.project_id,
    volume_kind: row.volume_kind,
    persistent_bytes: row.desired_bytes,
  });
  const target = effective.effective_bytes;
  const scratch = row.volume_kind === "scratch";
  const vol = await fs.subvolumes.get(volumeName(row.project_id, scratch));
  if (!(await exists(vol.path))) {
    markProjectVolumeQuotaFailed({
      project_id: row.project_id,
      volume_kind: row.volume_kind,
      state: "missing",
      error: "volume missing during bounded quota audit",
    });
    return "missing";
  }
  const current = await vol.quota.get();
  // the project's files and edit history together (project-quota-group.ts)
  const groupInSync =
    scratch ||
    (await projectQuotaGroupInSync({
      project_id: row.project_id,
      home: vol.path,
      history: persistVolumePath(row.project_id),
      quota: target,
    }).catch((err) => {
      logger.warn("unable to read a project's quota group", {
        project_id: row.project_id,
        err: `${err}`,
      });
      return false;
    }));
  const repaired = current.size !== target || !groupInSync;
  if (repaired) {
    logger.warn("repairing project btrfs quota limit", {
      project_id: row.project_id,
      volume_kind: row.volume_kind,
      current_size: current.size,
      desired_size: target,
      quota_group_in_sync: groupInSync,
      warning: current.warning,
    });
  }
  if (!repaired && effective.overrides.length === 0) {
    const volume_identity = await recordManagedProjectVolume({
      project_id: row.project_id,
      scratch,
      path: vol.path,
    });
    markProjectVolumeQuotaApplied({
      project_id: row.project_id,
      volume_kind: row.volume_kind,
      desired_bytes: row.desired_bytes,
      desired_revision: row.desired_revision,
      volume_identity,
    });
  } else {
    await reconcileManagedProjectVolumeQuota({
      project_id: row.project_id,
      volume_kind: row.volume_kind,
      operation_class: "scheduled_quota_audit",
      priority: "scheduled",
    });
  }
  return repaired ? "repaired" : "ok";
}

let quotaRepairRunning = false;
let quotaRepairTimer: ReturnType<typeof setInterval> | undefined;
let quotaOverrideScavengerRunning = false;
let quotaOverrideScavengerTimer: ReturnType<typeof setInterval> | undefined;

async function scavengeExpiredProjectQuotaOverrides(): Promise<void> {
  if (quotaOverrideScavengerRunning) return;
  quotaOverrideScavengerRunning = true;
  try {
    const result = await projectVolumeQuotaManager.recoverUnreleasedOverrides({
      reason: "expired",
      expired_before: Date.now(),
      limit: 256,
    });
    if (result.released > 0 || result.errors > 0 || result.remaining > 0) {
      logger.warn("scavenged expired project quota overrides", result);
    }
    const pruned = pruneReleasedProjectVolumeQuotaOverrides({
      released_before: Date.now() - PROJECT_QUOTA_OVERRIDE_HISTORY_RETENTION_MS,
      limit: 512,
    });
    if (pruned > 0) {
      logger.info("pruned released project quota override history", {
        pruned,
        retention_ms: PROJECT_QUOTA_OVERRIDE_HISTORY_RETENTION_MS,
      });
    }
  } finally {
    quotaOverrideScavengerRunning = false;
  }
}

function startProjectQuotaOverrideScavenger(): void {
  if (quotaOverrideScavengerTimer != null) return;
  quotaOverrideScavengerTimer = setInterval(() => {
    void scavengeExpiredProjectQuotaOverrides();
  }, PROJECT_QUOTA_OVERRIDE_SCAVENGE_MS);
  quotaOverrideScavengerTimer.unref?.();
  logger.info("started project quota override scavenger", {
    sweepMs: PROJECT_QUOTA_OVERRIDE_SCAVENGE_MS,
  });
}

async function repairProjectQuotaLimits(
  context: "periodic" | "manual",
): Promise<void> {
  if (!projectQuotaRepairEnabled() || fs == null) return;
  if (quotaRepairRunning) return;
  quotaRepairRunning = true;
  const counts = {
    checked: 0,
    repaired: 0,
    missing: 0,
    skipped: 0,
    errors: 0,
  };
  try {
    const projects = listProjectVolumeQuotaAuditBatch({
      limit:
        countProjectVolumeQuotaEpochBacklog() > 0
          ? Math.max(
              PROJECT_QUOTA_REPAIR_BATCH_SIZE,
              PROJECT_QUOTA_MIGRATION_BATCH_SIZE,
            )
          : PROJECT_QUOTA_REPAIR_BATCH_SIZE,
    });
    for (const project of projects) {
      if (projectQuotaGraceActive.has(project.project_id)) {
        counts.skipped += 1;
        continue;
      }
      counts.checked += 1;
      try {
        const result = await withBtrfsMutationContext(
          {
            project_id: project.project_id,
            priority: "scheduled",
            operation_class: "scheduled_quota_audit",
          },
          async () => await repairProjectVolumeQuota({ row: project }),
        );
        if (result === "repaired") {
          counts.repaired += 1;
        } else if (result === "missing") {
          counts.missing += 1;
        }
      } catch (err) {
        if (err instanceof BtrfsMutationDeferredError) {
          counts.skipped += 1;
          invalidateProjectVolumeQuota({
            project_id: project.project_id,
            volume_kind: project.volume_kind,
            reason: err.message,
            retry_at: Date.now() + 60_000,
          });
          logger.info("deferred project quota audit at mutation boundary", {
            context,
            project_id: project.project_id,
            volume_kind: project.volume_kind,
            reason: err.reason,
          });
          continue;
        }
        counts.errors += 1;
        markProjectVolumeQuotaFailed({
          project_id: project.project_id,
          volume_kind: project.volume_kind,
          error: err,
        });
        logger.warn("project quota repair failed", {
          context,
          project_id: project.project_id,
          volume_kind: project.volume_kind,
          desired: project.desired_bytes,
          err: `${err}`,
        });
      }
    }
    if (counts.repaired > 0 || counts.errors > 0) {
      logger.warn("project quota repair sweep finished", {
        context,
        ...counts,
      });
    } else {
      logger.debug("project quota repair sweep finished", {
        context,
        ...counts,
      });
    }
  } finally {
    quotaRepairRunning = false;
  }
}

function startProjectQuotaRepairMonitor(): void {
  if (!projectQuotaRepairEnabled() || quotaRepairTimer != null) return;
  const bootstrapped = bootstrapProjectVolumeQuotaLedger();
  quotaRepairTimer = setInterval(() => {
    void repairProjectQuotaLimits("periodic");
  }, PROJECT_QUOTA_REPAIR_SWEEP_MS);
  quotaRepairTimer.unref?.();
  logger.info("started project quota repair monitor", {
    sweepMs: PROJECT_QUOTA_REPAIR_SWEEP_MS,
    batchSize: PROJECT_QUOTA_REPAIR_BATCH_SIZE,
    bootstrapped,
  });
}

async function cp({
  src,
  dest,
  options,
  exact,
}: {
  // src paths are relative to the src volume
  src: { project_id: string; path: string | string[] };
  // dest path is relative to the dest volume
  dest: { project_id: string; path: string };
  options?: CopyOptions;
  exact?: boolean;
}): Promise<void> {
  if (fs == null) {
    throw Error("file server not initialized");
  }
  // never into a project whose files are only in its backup (archived or
  // moved away): restore it first
  const srcVolume = await getVolume(src.project_id);
  const destVolume = await getResidentOrEnsureVolume(dest.project_id);
  // Paths may be project-relative or absolute (/..., /root/..., /tmp/...).
  // Resolve using the same home/rootfs/temp-volume policy as the fs server API.
  const srcFs = createProjectSandboxFilesystem({
    project_id: src.project_id,
    home: srcVolume.path,
    rootfs: getRootfsMountpoint(src.project_id),
    scratch: getScratchMountpoint(src.project_id),
  });
  const destFs = createProjectSandboxFilesystem({
    project_id: dest.project_id,
    home: destVolume.path,
    rootfs: getRootfsMountpoint(dest.project_id),
    scratch: getScratchMountpoint(dest.project_id),
  });
  // Up-front errors for paths that resolve outside the sandboxes as they are
  // now. They are no protection by themselves: both projects' users can plant
  // symlinks in these trees at any time.
  await srcFs.safeAbsPaths(src.path);
  await destFs.safeAbsPath(dest.path);

  // So every copy goes through descriptor-anchored operations that refuse
  // symlinks (beneath-copy.ts), never cp, mkdir or rename by path.
  if (exact) {
    if (typeof src.path !== "string") {
      throw new Error("exact copy requires one source path");
    }
    const destination = await destFs.resolveAnchoredPath(dest.path);
    if (!destination.path) {
      throw new Error("exact copy destination cannot be project root");
    }
    const installed = await installPathFromStaging({
      source: await srcFs.resolveAnchoredPath(src.path),
      destination,
      exact: true,
      options: beneathCopyOptions(options),
    });
    if (installed) {
      void touchProjectLastEdited(dest.project_id, "cp-exact");
    }
    return;
  }

  const destination = await destFs.resolveAnchoredPath(dest.path);
  for (const source of typeof src.path == "string" ? [src.path] : src.path) {
    const anchored = await srcFs.resolveAnchoredPath(source);
    await copyBeneath({
      src: anchored,
      // An array of sources goes into dest, like cp a b dir/.
      dest:
        typeof src.path == "string"
          ? destination
          : {
              root: destination.root,
              path: path.posix.join(
                destination.path,
                path.posix.basename(anchored.path),
              ),
            },
      options: beneathCopyOptions(options),
    });
  }
  void touchProjectLastEdited(dest.project_id, "cp");
}

// The cp options that a host-side anchored copy honors.
function beneathCopyOptions(options?: CopyOptions): BeneathCopyOptions {
  return {
    force: options?.force,
    errorOnExist: options?.errorOnExist,
    preserveTimestamps: options?.preserveTimestamps,
    recursive: options?.recursive ?? true,
    dereference: options?.dereference,
    // The caller reports failure once this passes: stop writing by then.
    timeout: options?.timeout,
  };
}

function pathCopyArchiveLimitError(message: string): Error {
  return new Error(`${PATH_COPY_ARCHIVE_LIMIT_PREFIX} ${message}`);
}

function normalizePathCopyArchivePath(raw: string, label: string): string {
  const normalized = normalizeArchivePath(raw);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(`${label} must be a non-empty project-relative path`);
  }
  if (normalized === ".snapshots" || normalized.startsWith(".snapshots/")) {
    throw new Error(`${label} must not include .snapshots`);
  }
  return normalized;
}

function assertPathCopyArchiveRoots(roots: PathCopyArchiveRoot[]): void {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new Error("at least one archive root is required");
  }
  const seen = new Set<string>();
  for (const root of roots) {
    root.archive_path = normalizePathCopyArchivePath(
      root.archive_path,
      "archive root",
    );
    root.source_path = normalizePathCopyArchivePath(
      root.source_path,
      "source path",
    );
    if (root.archive_path.startsWith("-")) {
      throw new Error("archive root must not start with '-'");
    }
    if (seen.has(root.archive_path)) {
      throw new Error(`duplicate archive root: ${root.archive_path}`);
    }
    seen.add(root.archive_path);
  }
}

async function collectPathCopyArchiveStats({
  rootPath,
  maxFiles,
  maxUncompressedBytes,
}: {
  rootPath: string;
  maxFiles: number;
  maxUncompressedBytes: number;
}): Promise<{ file_count: number; uncompressed_bytes: number }> {
  let file_count = 0;
  let uncompressed_bytes = 0;
  const visit = async (pathToVisit: string): Promise<void> => {
    const info = await lstat(pathToVisit);
    file_count += 1;
    if (file_count > maxFiles) {
      throw pathCopyArchiveLimitError(
        `copy contains more than ${maxFiles} filesystem entries`,
      );
    }
    if (info.isFile() || info.isSymbolicLink()) {
      uncompressed_bytes += info.size;
      if (uncompressed_bytes > maxUncompressedBytes) {
        throw pathCopyArchiveLimitError(
          `copy is larger than ${maxUncompressedBytes} uncompressed bytes`,
        );
      }
    }
    if (!info.isDirectory()) {
      return;
    }
    const entries = await readdir(pathToVisit, { withFileTypes: true });
    for (const entry of entries) {
      await visit(path.join(pathToVisit, entry.name));
    }
  };
  await visit(rootPath);
  return { file_count, uncompressed_bytes };
}

async function createPathCopyArchive({
  project_id,
  roots,
  options,
  max_archive_bytes,
  max_uncompressed_bytes,
  max_files,
}: {
  project_id: string;
  roots: PathCopyArchiveRoot[];
  options?: Pick<CopyOptions, "dereference">;
  max_archive_bytes: number;
  max_uncompressed_bytes: number;
  max_files: number;
}): Promise<PathCopyArchive> {
  if (options?.dereference) {
    throw pathCopyArchiveLimitError(
      "dereference copies use the backup path instead",
    );
  }
  assertPathCopyArchiveRoots(roots);
  const maxArchiveBytes = Math.max(1, Math.floor(max_archive_bytes));
  const maxUncompressedBytes = Math.max(1, Math.floor(max_uncompressed_bytes));
  const maxFiles = Math.max(1, Math.floor(max_files));
  const volume = await getVolume(project_id);
  const snapshot = `path-copy-${randomUUID()}`;
  const tmpRoot = await mkdtemp(join(tmpdir(), "cocalc-path-copy-"));
  const stagingRoot = join(tmpRoot, "archive-root");
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });

  let file_count = 0;
  let uncompressed_bytes = 0;
  let snapshotCreated = false;
  try {
    // only read from, then deleted
    await volume.snapshots.create(snapshot, { quotaMode: "skip" });
    snapshotCreated = true;
    for (const root of roots) {
      // The source path is the project user's, and so is the .snapshots
      // directory in their home: resolve both beneath the volume, refusing
      // any symlink (ELOOP) that would read host files into the archive.
      const source = path.posix.join(
        volume.snapshots.path(snapshot),
        root.source_path,
      );
      if ((await kindBeneath(volume.path, source)) === "missing") {
        throw new Error(`copy source path does not exist: ${root.source_path}`);
      }
      const stats = await collectPathCopyArchiveStats({
        rootPath: join(volume.path, source),
        maxFiles: maxFiles - file_count,
        maxUncompressedBytes: maxUncompressedBytes - uncompressed_bytes,
      });
      file_count += stats.file_count;
      uncompressed_bytes += stats.uncompressed_bytes;
      await copyBeneath({
        src: { root: volume.path, path: source },
        dest: { root: stagingRoot, path: root.archive_path },
        options: { recursive: true, preserveTimestamps: true },
      });
    }

    const result = await execSandbox({
      cmd: "/usr/bin/tar",
      safety: [
        "-czf",
        "-",
        "-C",
        stagingRoot,
        "--",
        ...roots.map((root) => root.archive_path),
      ],
      maxSize: maxArchiveBytes + 1,
      timeout: PATH_COPY_ARCHIVE_TIMEOUT_MS,
    });
    if (result.truncated) {
      throw pathCopyArchiveLimitError(
        `compressed archive exceeded ${maxArchiveBytes} bytes`,
      );
    }
    if (result.code) {
      throw new Error(result.stderr.toString() || "tar archive failed");
    }
    const archive = Buffer.from(result.stdout);
    if (archive.length > maxArchiveBytes) {
      throw pathCopyArchiveLimitError(
        `compressed archive exceeded ${maxArchiveBytes} bytes`,
      );
    }
    return {
      format: PATH_COPY_ARCHIVE_FORMAT,
      archive,
      sha256: createHash("sha256").update(archive).digest("hex"),
      bytes: archive.length,
      uncompressed_bytes,
      file_count,
      roots: roots.map((root) => ({ ...root })),
    };
  } finally {
    if (snapshotCreated) {
      await volume.snapshots.delete(snapshot).catch((err) =>
        logger.warn("path copy snapshot cleanup failed", {
          project_id,
          snapshot,
          err: `${err}`,
        }),
      );
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function validatePathCopyArchiveListing({
  archivePath,
  roots,
}: {
  archivePath: string;
  roots: PathCopyArchiveRoot[];
}): Promise<void> {
  const allowedRoots = new Set(roots.map((root) => root.archive_path));
  const result = await execSandbox({
    cmd: "/usr/bin/tar",
    safety: ["--quoting-style=c", "-tzf", archivePath],
    maxSize: Math.max(1_000_000, allowedRoots.size * 1000),
    timeout: PATH_COPY_ARCHIVE_TIMEOUT_MS,
  });
  if (result.code || result.truncated) {
    throw new Error(result.stderr.toString() || "unable to list archive");
  }
  const entries = decodePathCopyArchiveListing(result.stdout);
  for (const entry of entries) {
    if (!archivePathIsAllowed({ entry, allowedRoots })) {
      throw new Error(`archive contains unsafe path: ${entry}`);
    }
  }
}

async function applyPathCopyArchive({
  archive,
  dests,
  options,
}: {
  archive: PathCopyArchive;
  dests: PathCopyArchiveDestination[];
  options?: CopyOptions;
}): Promise<{ applied: number }> {
  if (archive?.format !== PATH_COPY_ARCHIVE_FORMAT) {
    throw new Error("unsupported path copy archive format");
  }
  assertPathCopyArchiveRoots(archive.roots);
  if (!Array.isArray(dests) || !dests.length) {
    throw new Error("at least one archive destination is required");
  }
  const archiveBuffer = Buffer.from(archive.archive);
  const actualSha256 = createHash("sha256").update(archiveBuffer).digest("hex");
  if (actualSha256 !== archive.sha256) {
    throw new Error("path copy archive sha256 mismatch");
  }
  if (archive.bytes !== archiveBuffer.length) {
    throw new Error("path copy archive byte count mismatch");
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), "cocalc-path-copy-apply-"));
  const archivePath = join(tmpRoot, "copy.tar.gz");
  const stagingRoot = join(tmpRoot, "staging");
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  try {
    // never into a project whose files are only in its backup (archived or
    // moved away): restore it first
    for (const dest of dests) assertProjectResident(dest.project_id);
    await writeFile(archivePath, archiveBuffer);
    await validatePathCopyArchiveListing({ archivePath, roots: archive.roots });
    const extract = await execSandbox({
      cmd: "/usr/bin/tar",
      safety: ["--no-same-owner", "-xzf", archivePath, "-C", stagingRoot],
      timeout: PATH_COPY_ARCHIVE_TIMEOUT_MS,
    });
    if (extract.code) {
      throw new Error(extract.stderr.toString() || "archive extract failed");
    }

    let applied = 0;
    const rootsByPath = new Map(
      archive.roots.map((root) => [root.archive_path, root]),
    );
    for (const dest of dests) {
      // not reported provisioned: see applyCopyRow (pending-copies.ts); and
      // never recreated by a deletion racing this copy (G1)
      await getResidentOrEnsureVolume(dest.project_id);
      const volume = await getVolume(dest.project_id);
      const projectRoot = volume.path;
      const destFs = createProjectSandboxFilesystem({
        project_id: dest.project_id,
        home: projectRoot,
        rootfs: getRootfsMountpoint(dest.project_id),
        scratch: getScratchMountpoint(dest.project_id),
      });
      for (const rootDest of dest.roots) {
        const archiveRootPath = normalizePathCopyArchivePath(
          rootDest.archive_path,
          "archive destination root",
        );
        const root = rootsByPath.get(archiveRootPath);
        if (!root) {
          throw new Error(`archive root not found: ${archiveRootPath}`);
        }
        if ((await kindBeneath(stagingRoot, archiveRootPath)) === "missing") {
          throw new Error(`archive did not extract ${archiveRootPath}`);
        }
        const destPath = normalizePathCopyArchivePath(
          rootDest.dest_path,
          "destination path",
        );
        const destination = await destFs.resolveAnchoredPath(destPath);
        if (!destination.path) {
          throw new Error("dest_path cannot be project root");
        }

        const installed = await installPathFromStaging({
          source: { root: stagingRoot, path: archiveRootPath },
          destination,
          exact: rootDest.exact,
          options: beneathCopyOptions(options),
        });
        applied += 1;
        if (installed) {
          void touchProjectLastEdited(dest.project_id, "path-copy-archive");
        }
      }
    }
    return { applied };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// Snapshots
async function createSnapshot({
  project_id,
  name,
  limit,
  quotaMode = "async",
}: {
  project_id: string;
  name?: string;
  limit?: number;
  quotaMode?: "sync" | "async" | "skip";
}) {
  const vol = await getVolume(project_id);
  await vol.snapshots.create(name, { limit, quotaMode });
}

async function deleteSnapshot({
  project_id,
  name,
}: {
  project_id: string;
  name: string;
}) {
  const vol = await getVolume(project_id);
  await vol.snapshots.delete(name);
}

function normalizeSnapshotPrunePath(input: string): string {
  const normalized = normalizeArchivePath(input);
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("..") ||
    normalized.includes("/..")
  ) {
    throw new Error("invalid snapshot prune path");
  }
  if (normalized === ".snapshots" || normalized.startsWith(".snapshots/")) {
    throw new Error("cannot prune snapshots from snapshots");
  }
  return normalized;
}

async function pruneSnapshotPath({
  project_id,
  path,
  snapshots,
}: {
  project_id: string;
  path: string;
  snapshots?: string[];
}): Promise<{ path: string; snapshots: string[] }> {
  const vol = await getVolume(project_id);
  return await vol.snapshots.prunePath({
    path: normalizeSnapshotPrunePath(path),
    snapshots,
  });
}

async function updateSnapshots({
  project_id,
  counts,
  limit,
  quotaMode = "async",
}: {
  project_id: string;
  counts?: Partial<SnapshotCounts>;
  limit?: number;
  quotaMode?: "sync" | "async" | "skip";
}): Promise<void> {
  const vol = await getVolume(project_id);
  await vol.snapshots.update(counts, { limit, quotaMode });
}

export async function runScheduledSnapshotMaintenance({
  project_id,
  counts,
  limit = 250,
  stage_durations_ms,
}: {
  project_id: string;
  counts: Partial<SnapshotCounts>;
  limit?: number;
  stage_durations_ms?: Record<string, number>;
}): Promise<{
  latest_snapshot_at: string | null;
  created_snapshot_at: string | null;
  changed: boolean | null;
  disabled: boolean;
  skipped_reason?: string;
  prune_deferred?: boolean;
  limit_prune_deferred?: boolean;
  stage_durations_ms?: Record<string, number>;
}> {
  const generation = currentProjectVolumeLifecycleGeneration(project_id);
  const result = await withCurrentProjectVolumeLifecycleLock(
    project_id,
    generation,
    async () => {
      const vol = await getVolumeUnchecked(project_id);
      if (!(await exists(vol.path))) {
        return { skipped_reason: "project_volume_unavailable" };
      }
      if (!(await isBtrfsSubvolume(vol.path))) {
        return { skipped_reason: "project_volume_invalid" };
      }
      if (await isSubvolumeReadonly(vol.path)) {
        return { skipped_reason: "project_volume_archiving" };
      }
      const stageDurations = stage_durations_ms ?? {};
      let pruneDecision: ReturnType<typeof decideSnapshotPrune> | undefined;
      const update = await vol.snapshots.update(counts, {
        limit,
        quotaMode: "async",
        onStage: (stage: string, durationMs: number) => {
          stageDurations[stage] = (stageDurations[stage] ?? 0) + durationMs;
        },
        // Expired snapshots wait while a backup or a project start/stop runs
        // on this host (bounded; see snapshot-prune-gate.ts).
        beforePrune: () => {
          pruneDecision = decideSnapshotPrune({
            projectId: project_id,
            ...snapshotPruneBusy(),
          });
          return pruneDecision.allow;
        },
      });
      if (update.pruneDeferred || update.limitPruneDeferred) {
        // Reported with the attempt, so deferrals show in
        // project_maintenance_attempts.stage_durations_ms.
        stageDurations.prune_deferred_ms = pruneDecision?.deferredForMs ?? 0;
      }
      if (update.createDeferred) {
        // Making room under the limit had to wait for the gate, so no
        // snapshot was attempted; the scheduler retries the update.
        return {
          skipped_reason: "snapshot_prune_deferred",
          limit_prune_deferred: true,
          stage_durations_ms: stageDurations,
        };
      }
      const confirmationStarted = Date.now();
      const snapshots = (await vol.snapshots.readdir())
        .filter(isISODate)
        .sort();
      stageDurations.confirmation = Date.now() - confirmationStarted;
      if (update.createdName && !snapshots.includes(update.createdName)) {
        throw new Error("new snapshot is not present after creation");
      }
      return {
        latest_snapshot_at: snapshots.at(-1) ?? null,
        created_snapshot_at: update.createdName,
        changed: update.changed,
        disabled: update.disabled,
        // The caller retries (snapshot-backup-maintenance.ts): a rolling
        // prune in the background, a limit prune as a full update.
        prune_deferred: (update.pruneDeferred ?? 0) > 0,
        limit_prune_deferred: (update.limitPruneDeferred ?? 0) > 0,
        stage_durations_ms: stageDurations,
      };
    },
  );
  if (!result || "skipped_reason" in result) {
    return {
      latest_snapshot_at: null,
      created_snapshot_at: null,
      changed: null,
      disabled: false,
      skipped_reason:
        result?.skipped_reason ?? "project_volume_lifecycle_changed",
      ...(result && "limit_prune_deferred" in result
        ? {
            limit_prune_deferred: result.limit_prune_deferred,
            stage_durations_ms: result.stage_durations_ms,
          }
        : {}),
    };
  }
  return result;
}

/** What the snapshot prune gate waits for on this host. */
export function snapshotPruneBusy(): {
  backupsInFlight: number;
  lifecycleActive: number;
} {
  return {
    backupsInFlight: backupsInFlight(),
    lifecycleActive: getStorageAdmissionStatus()?.lifecycle_active ?? 0,
  };
}

// Deletes the expired snapshots of a project whose prune was deferred, under
// the same lifecycle lock and volume checks as the scheduled snapshot. The
// caller runs it as scheduled storage work (snapshot-backup-maintenance.ts).
export async function pruneDeferredSnapshots(
  project_id: string,
  { counts }: { counts: Partial<SnapshotCounts> },
): Promise<void> {
  // Returns only when retention was applied; throws when it couldn't run now
  // (the retry stays pending). Only the bay's assignment check, not a missing
  // volume here, decides that a project is gone.
  const generation = currentProjectVolumeLifecycleGeneration(project_id);
  const outcome = await withCurrentProjectVolumeLifecycleLock(
    project_id,
    generation,
    async (): Promise<string> => {
      const vol = await getVolumeUnchecked(project_id);
      if (!(await exists(vol.path))) return "project_volume_unavailable";
      if (!(await isBtrfsSubvolume(vol.path))) return "project_volume_invalid";
      // read-only while archiving (or restoring): try again later
      if (await isSubvolumeReadonly(vol.path)) {
        return "project_volume_archiving";
      }
      const deleted = await pruneRollingSnapshots({
        snapshots: vol.snapshots,
        counts,
      });
      logger.info("pruned deferred snapshots", { project_id, deleted });
      return "pruned";
    },
  );
  if (outcome !== "pruned") {
    // undefined when a lifecycle operation took the volume first
    throw new Error(
      `deferred snapshot prune not applied: ${outcome ?? "project_volume_lifecycle_changed"}`,
    );
  }
}

/** A read-only look at a project's rolling snapshots, to re-observe an idle
 * project without the full scheduled update (and its storage admission).
 * Undefined when the full update is needed instead: the volume is missing,
 * invalid or archiving, rolling snapshots are disabled, or a lifecycle
 * operation holds or took the volume. */
export async function inspectScheduledSnapshots({
  project_id,
  counts,
}: {
  project_id: string;
  counts: Partial<SnapshotCounts>;
}): Promise<
  | {
      latest_snapshot_at: string | null;
      changed: boolean;
      snapshot_count: number;
      expired: number;
    }
  | undefined
> {
  // Don't wait behind a lifecycle operation (a move can take a while): the
  // full update, queued in the snapshot lane, waits instead.
  if (projectVolumeLifecycleBusy(project_id)) return undefined;
  const generation = currentProjectVolumeLifecycleGeneration(project_id);
  return await withCurrentProjectVolumeLifecycleLock(
    project_id,
    generation,
    async () => {
      const vol = await getVolumeUnchecked(project_id);
      if (!(await exists(vol.path))) return undefined;
      if (!(await isBtrfsSubvolume(vol.path))) return undefined;
      if (await isSubvolumeReadonly(vol.path)) return undefined;
      const inventory = await inspectRollingSnapshots({
        snapshots: vol.snapshots,
        counts,
      });
      if (inventory == null) return undefined;
      return {
        latest_snapshot_at: inventory.latest,
        changed: inventory.changed,
        snapshot_count: inventory.names.length,
        expired: inventory.expired,
      };
    },
  );
}

/** Whether anything in a project's files changed at or after `since` (ms),
 * by ctime, which only root can set back: "none", "changed", or "unknown" when
 * that can't be told (no privileged helper, a lifecycle operation holds the
 * volume, a nested subvolume or mount, or the volume's btrfs generation moved
 * during the scan). The runtime's own
 * log and pid file don't count (project-runtime-changes.ts). */
export async function projectFilesChangedSince({
  project_id,
  since,
}: {
  project_id: string;
  since: number;
}): Promise<"none" | "changed" | "unknown"> {
  if (projectVolumeLifecycleBusy(project_id)) return "unknown";
  const generation = currentProjectVolumeLifecycleGeneration(project_id);
  const result = await withCurrentProjectVolumeLifecycleLock(
    project_id,
    generation,
    async () => {
      const vol = await getVolumeUnchecked(project_id);
      if (!(await exists(vol.path))) return "unknown" as const;
      const before = await getGeneration(vol.path, { cache: false });
      const scan = await projectChangedSince({
        src: vol.path,
        sinceMs: since,
      });
      if (scan == null || scan.foreign_filesystem) return "unknown" as const;
      // Written while the scan ran: a directory it already passed may have
      // changed after it was looked at.
      if ((await getGeneration(vol.path, { cache: false })) !== before) {
        return "unknown" as const;
      }
      return changedBeyondRuntimeFiles(scan)
        ? ("changed" as const)
        : ("none" as const);
    },
  );
  return result ?? "unknown";
}

async function allSnapshotUsage({
  project_id,
}: {
  project_id: string;
}): Promise<SnapshotUsage[]> {
  const vol = await getVolume(project_id);
  return await vol.snapshots.allUsage();
}

async function restoreSnapshot({
  project_id,
  snapshot,
  mode = "both",
  safety_snapshot_name,
  lro: _lro,
}: {
  project_id: string;
  snapshot: string;
  mode?: SnapshotRestoreMode;
  safety_snapshot_name?: string;
  lro?: LroRef;
}): Promise<void> {
  snapshot = assertValidSnapshotName(snapshot);
  if (safety_snapshot_name != null) {
    safety_snapshot_name = assertValidSnapshotName(safety_snapshot_name);
  }
  if (!["both", "home", "rootfs"].includes(mode)) {
    throw new Error(`invalid snapshot restore mode: ${mode}`);
  }
  assertHomeSnapshotRestoreAllowed({ project_id, mode });
  const home = projectMountpoint(project_id);
  const rootfsPath = join(home, PROJECT_IMAGE_PATH);
  const staged = await createSnapshotRestoreClone({ project_id, snapshot });
  const stagedRootfsPath = join(staged.path, PROJECT_IMAGE_PATH);
  let cleanupStagedClone = true;
  let oldHomePath: string | undefined;
  const copiedSnapshots: string[] = [];
  try {
    if (mode === "rootfs") {
      await restoreSnapshotRootfs({
        current: rootfsPath,
        snapshot: stagedRootfsPath,
      });
      invalidateProjectFsServer(project_id);
      void touchProjectLastEdited(project_id, "restore-snapshot");
      return;
    }

    if (mode === "home") {
      await prepareHomeSnapshotRootfs({
        current: rootfsPath,
        staged: stagedRootfsPath,
      });
    }

    await preserveSnapshotHistory({
      home,
      replacement: staged.path,
      copied: copiedSnapshots,
    });
    if (
      safety_snapshot_name &&
      !copiedSnapshots.includes(safety_snapshot_name)
    ) {
      throw new Error(`safety snapshot is missing: ${safety_snapshot_name}`);
    }
    // The snapshot's edit history replaces the project's together with its
    // home, while nothing has either open (persist-volume.ts).
    ({ oldHomePath } = await replaceProjectHome({
      project_id,
      replacement: staged.path,
      reason: "restore-snapshot",
      historyInHome: homeHoldsPersistFiles(project_id),
      swap: async () =>
        await swapProjectHome({
          project_id,
          replacementPath: staged.path,
        }),
    }));
    cleanupStagedClone = false;
  } finally {
    if (cleanupStagedClone) {
      await deleteRedundantSnapshotHome({
        home: staged.path,
        copied: copiedSnapshots,
      }).catch((err) => {
        logger.warn("snapshot restore staging cleanup failed", {
          path: staged.path,
          err: `${err}`,
        });
      });
    }
  }

  if (oldHomePath) {
    await deleteRedundantSnapshotHome({
      home: oldHomePath,
      copied: copiedSnapshots,
    }).catch((err) => {
      // Restore committed successfully; leave redundant history for cleanup
      // rather than reporting the completed restore as failed.
      logger.warn("snapshot restore retired HOME cleanup failed", {
        path: oldHomePath,
        err: `${err}`,
      });
    });
  }
  invalidateProjectFsServer(project_id);
  void touchProjectLastEdited(project_id, "restore-snapshot");
}

function defaultPublishSnapshotName(): string {
  return `rootfs-publish-${new Date().toISOString()}-${randomUUID()}`;
}

function normalizePublishedArch(value: unknown): RootfsImageArch {
  const arch = `${value ?? ""}`.trim().toLowerCase();
  if (arch === "amd64" || arch === "arm64") {
    return arch;
  }
  return "any";
}

function publishRootfsProgress({
  lro,
  phase,
  progress,
  message,
  detail,
}: {
  lro?: LroRef;
  phase: string;
  progress: number;
  message: string;
  detail?: any;
}) {
  if (!lro) return;
  void publishLroEvent({
    scope_type: lro.scope_type,
    scope_id: lro.scope_id,
    op_id: lro.op_id,
    event: {
      type: "progress",
      ts: Date.now(),
      phase,
      message,
      progress,
      detail,
    },
  }).catch(() => {});
}

function createPhaseTimingRecorder() {
  const phase_timings_ms: RootfsPhaseTimings = {};
  return {
    phase_timings_ms,
    async measure<T>(phase: string, fn: () => Promise<T>): Promise<T> {
      const started = Date.now();
      try {
        return await fn();
      } finally {
        phase_timings_ms[phase] = Date.now() - started;
      }
    },
  };
}

async function readRootfsContentManifestFromMergedRootfs(
  root: string,
): Promise<{
  content?: unknown;
  warnings?: RootfsContentValidationWarning[];
}> {
  const manifestPath = join(root, ".cocalc", "rootfs-content.json");
  let manifestStat;
  try {
    manifestStat = await stat(manifestPath);
  } catch (err) {
    const code = (err as any)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {};
    }
    return {
      warnings: [
        {
          code: "manifest-read-failed",
          message: `Unable to inspect RootFS content manifest: ${err}`,
          path: "/.cocalc/rootfs-content.json",
        },
      ],
    };
  }
  if (!manifestStat.isFile()) {
    return {
      warnings: [
        {
          code: "manifest-not-file",
          message: "RootFS content manifest path is not a regular file",
          path: "/.cocalc/rootfs-content.json",
        },
      ],
    };
  }
  if (manifestStat.size > ROOTFS_CONTENT_MAX_JSON_BYTES) {
    return {
      warnings: [
        {
          code: "content-too-large",
          message: `Content manifest must be at most ${ROOTFS_CONTENT_MAX_JSON_BYTES} bytes`,
          path: "/.cocalc/rootfs-content.json",
        },
      ],
    };
  }
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (err) {
    return {
      warnings: [
        {
          code: "manifest-read-failed",
          message: `Unable to read RootFS content manifest: ${err}`,
          path: "/.cocalc/rootfs-content.json",
        },
      ],
    };
  }
  try {
    return { content: JSON.parse(raw) };
  } catch (err) {
    return {
      warnings: [
        {
          code: "invalid-json",
          message: `RootFS content manifest is invalid JSON: ${err}`,
          path: "/.cocalc/rootfs-content.json",
        },
      ],
    };
  }
}

async function publishRootfsImage({
  project_id,
  snapshot,
  upload,
  lro,
}: {
  project_id: string;
  snapshot?: string;
  upload?: RootfsArtifactTransferTarget;
  lro?: LroRef;
}): Promise<PublishProjectRootfsArtifact> {
  const timings = createPhaseTimingRecorder();
  const snapshotName = snapshot?.trim() || defaultPublishSnapshotName();
  const createdSnapshot = !snapshot?.trim();
  if (createdSnapshot) {
    publishRootfsProgress({
      lro,
      phase: "snapshot",
      progress: 15,
      message: "creating publish snapshot",
      detail: { snapshot: snapshotName },
    });
    await timings.measure("create_snapshot", async () => {
      await createSnapshot({
        project_id,
        name: snapshotName,
        quotaMode: "skip",
      });
    });
  }

  publishRootfsProgress({
    lro,
    phase: "snapshot",
    progress: 25,
    message: createdSnapshot ? "snapshot ready" : "using existing snapshot",
    detail: { snapshot: snapshotName, created_snapshot: createdSnapshot },
  });

  const staged = await timings.measure("clone_snapshot", async () => {
    return await createSnapshotRestoreClone({
      project_id,
      snapshot: snapshotName,
      applyQuota: false,
    });
  });
  const rootfsPath = join(staged.path, PROJECT_IMAGE_PATH);
  let mergedPath: string | undefined;
  let workdirPath: string | undefined;
  let stagedRootfsPath: string | undefined;
  let publishSucceeded = false;
  try {
    const currentImagePath = join(rootfsPath, "current-image.txt");
    const sourceImage = `${await readFile(currentImagePath, "utf8")}`.trim();
    if (!sourceImage) {
      throw new Error(
        "project has no current RootFS image recorded; start the project at least once before publishing",
      );
    }

    const lowerdir = await timings.measure("extract_base_image", async () => {
      return await extractBaseImage(sourceImage);
    });
    const overlayRoot = join(rootfsPath, imagePathComponent(sourceImage));
    const upperdir = join(overlayRoot, "upperdir");
    await mkdir(upperdir, { recursive: true });

    workdirPath = join(overlayRoot, `publish-workdir-${randomUUID()}`);
    await mkdir(workdirPath, { recursive: true });
    mergedPath = await createOverlayMountTempPath();
    const inspectData = await inspect(sourceImage);
    const merged = mergedPath!;
    await mountOverlayForPublish({
      lowerdir,
      upperdir,
      workdir: workdirPath!,
      merged,
    });
    const rootfsContent = await timings.measure(
      "read_rootfs_content_manifest",
      async () => await readRootfsContentManifestFromMergedRootfs(merged),
    );

    publishRootfsProgress({
      lro,
      phase: "publish",
      progress: upload?.backend === "rustic" ? 45 : 40,
      message:
        upload?.backend === "rustic"
          ? "preparing merged RootFS release"
          : "materializing merged RootFS",
      detail: { source_image: sourceImage },
    });

    let uploadResult:
      | Extract<RootfsUploadedArtifactResult, { backend: "rustic" }>
      | undefined;
    let image: string;
    let digest: string | undefined;
    let contentKey: string;
    let sizeBytes: number | undefined;
    let finalInspectPath: string;

    if (upload?.backend === "rustic") {
      logger.info("rootfs publish direct rustic begin", {
        project_id,
        snapshot: snapshotName,
        source_image: sourceImage,
        merged,
      });
      sizeBytes = await directorySizeBytes(merged);
      logger.info("rootfs publish direct rustic sized", {
        project_id,
        source_image: sourceImage,
        merged,
        sizeBytes,
      });

      publishRootfsProgress({
        lro,
        phase: "upload",
        progress: 70,
        message: "saving RootFS release to rustic storage",
        detail: { source_image: sourceImage },
      });
      const uploadTimings = createPhaseTimingRecorder();
      logger.info("rootfs publish direct rustic backup starting", {
        project_id,
        source_image: sourceImage,
        merged,
        backup_host: snapshotName,
      });
      uploadResult = await timings.measure("upload_rustic", async () => {
        return await backupRootfsTreeToRustic({
          sourcePath: merged,
          backupHost: snapshotName,
          upload,
          lro,
          timings: uploadTimings,
        });
      });
      contentKey = uploadResult.snapshot_id;
      image = managedRootfsImageName(contentKey);
      finalInspectPath = inspectFilePath(image);
      logger.info("rootfs publish direct rustic backup finished", {
        project_id,
        source_image: sourceImage,
        merged,
        image,
        content_key: contentKey,
        snapshot_id: uploadResult.snapshot_id,
      });
      publishRootfsProgress({
        lro,
        phase: "publish",
        progress: 92,
        message: "finalizing published RootFS metadata",
        detail: { image, content_key: contentKey, source_image: sourceImage },
      });
    } else {
      if (isManagedRootfsImageName(sourceImage)) {
        const managedParentPath = imageCachePath(sourceImage);
        if (
          (await exists(managedParentPath)) &&
          (await isBtrfsSubvolume(managedParentPath))
        ) {
          await mkdir(IMAGE_CACHE, { recursive: true });
          stagedRootfsPath = join(
            IMAGE_CACHE,
            `.rootfs-publish-tree-${randomUUID()}`,
          );
          await btrfsSnapshotWritable({
            source: managedParentPath,
            dest: stagedRootfsPath,
          });
        }
      }
      stagedRootfsPath =
        stagedRootfsPath ??
        (await createImageCacheTempSubvolume(".rootfs-publish-tree-"));

      await timings.measure("materialize_tree", async () => {
        await rsyncTree({
          src: merged,
          dest: stagedRootfsPath!,
        });
      });

      publishRootfsProgress({
        lro,
        phase: "publish",
        progress: 75,
        message: "hashing published RootFS",
      });
      digest = await timings.measure("hash_tree", async () => {
        return await tarSha256(stagedRootfsPath!);
      });
      contentKey = digest;
      image = managedRootfsImageName(digest);
      const finalPath = imageCachePath(image);
      finalInspectPath = inspectFilePath(image);

      publishRootfsProgress({
        lro,
        phase: "publish",
        progress: 90,
        message: "registering host cache entry",
        detail: { image, content_key: digest },
      });
      if (!(await exists(finalPath))) {
        await timings.measure("register_cache_entry", async () => {
          const stagedRootfs = stagedRootfsPath!;
          await mkdir(dirname(finalPath), { recursive: true });
          await btrfsSnapshotReadonly({
            source: stagedRootfs,
            dest: finalPath,
          });
          await deleteSubvolumeTree(stagedRootfs);
          stagedRootfsPath = undefined;
        });
      }
      sizeBytes = await directorySizeBytes(finalPath);
    }

    let runtimeContractLabels: Record<string, string> | undefined;
    try {
      runtimeContractLabels = projectRuntimeRootfsContractLabelsForCurrentHost({
        usernsMapFingerprint:
          await readCurrentProjectRuntimeUsernsMapFingerprint(),
      });
    } catch (err) {
      logger.warn("unable to stamp RootFS runtime contract labels", {
        project_id,
        source_image: sourceImage,
        err: `${err}`,
      });
    }

    const publishedInspectData = {
      ...inspectData,
      RepoTags: [image],
      Config: {
        ...(inspectData?.Config ?? {}),
        Labels: {
          ...(inspectData?.Config?.Labels ?? {}),
          "com.cocalc.rootfs.managed": "true",
          "com.cocalc.rootfs.content_key": contentKey,
          "com.cocalc.rootfs.source_image": sourceImage,
          ...(runtimeContractLabels ?? {}),
        },
      },
    };
    if (digest) {
      publishedInspectData.Digest = digest;
      publishedInspectData.RepoDigests = [digest];
    }

    if (!(await exists(finalInspectPath))) {
      await mkdir(dirname(finalInspectPath), { recursive: true });
      await writeFile(finalInspectPath, JSON.stringify(publishedInspectData));
    }

    publishSucceeded = true;
    return {
      image,
      content_key: contentKey,
      digest,
      arch: normalizePublishedArch(publishedInspectData?.Architecture),
      size_bytes: sizeBytes,
      snapshot: snapshotName,
      created_snapshot: createdSnapshot,
      source_image: sourceImage,
      artifact_kind: "full",
      inspect_data: publishedInspectData,
      rootfs_content: rootfsContent.content,
      rootfs_content_warnings: rootfsContent.warnings,
      upload_result: uploadResult,
      phase_timings_ms: timings.phase_timings_ms,
    };
  } finally {
    if (mergedPath) {
      await unmountOverlayForPublish(mergedPath);
    }
    await removeDirectoryTree(workdirPath).catch(() => {});
    await removeDirectoryTree(mergedPath).catch(() => {});
    await deleteSubvolumeTree(stagedRootfsPath).catch(() => {});
    await deleteSubvolumeTree(staged.path).catch(() => {});
    if (createdSnapshot && publishSucceeded) {
      await deleteSnapshot({
        project_id,
        name: snapshotName,
      }).catch((err) => {
        logger.warn("unable to delete temporary rootfs publish snapshot", {
          project_id,
          snapshot: snapshotName,
          err: `${err}`,
        });
      });
    }
  }
}

async function uploadRootfsReleaseArtifact({
  image,
  upload,
  lro,
}: {
  project_id: string;
  image: string;
  upload: RootfsArtifactTransferTarget;
  lro?: LroRef;
}): Promise<RootfsUploadedArtifactResult> {
  const timings = createPhaseTimingRecorder();
  const finalPath = imageCachePath(image);
  if (!(await exists(finalPath))) {
    throw new Error(
      `cached RootFS image '${image}' does not exist on this host`,
    );
  }

  return await backupRootfsTreeToRustic({
    sourcePath: finalPath,
    backupHost: image,
    upload,
    lro,
    timings,
  });
}

function createLroRusticReporter(
  lro: LroRef | undefined,
  phase: string,
): ((update: RusticProgressUpdate) => void) | undefined {
  if (!lro) return undefined;
  const start = Date.now();
  return (update: RusticProgressUpdate) => {
    const ts = Date.now();
    const detail = { ...(update.detail ?? {}) };
    if (detail.elapsed == null) {
      detail.elapsed = ts - start;
    }
    void publishLroEvent({
      scope_type: lro.scope_type,
      scope_id: lro.scope_id,
      op_id: lro.op_id,
      event: {
        type: "progress",
        ts,
        phase,
        message: update.message,
        progress: update.progress,
        detail: Object.keys(detail).length ? detail : undefined,
      },
    }).catch(() => {});
  };
}

async function removeBackupIndexLocal(
  project_id: string,
  backup_id: string,
): Promise<void> {
  await rm(join(backupIndexDir(project_id), backupIndexFileName(backup_id)), {
    force: true,
  });
}

export async function deleteBackupIndexCache(project_id: string) {
  await rm(backupIndexDir(project_id), { recursive: true, force: true });
}

function normalizePreviewPath(input: string): string {
  const normalized = normalizeArchivePath(input);
  if (!normalized || normalized === "." || normalized.startsWith("..")) {
    throw new Error("invalid path");
  }
  return normalized;
}

function isLikelyBinary(data: Buffer): boolean {
  if (!data.length) return false;
  let suspicious = 0;
  for (const byte of data) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 14 && byte < 32) || byte === 127) {
      suspicious += 1;
    }
  }
  return suspicious / data.length > 0.3;
}

async function readTextPreview({
  filePath,
  size,
  mtime,
  maxBytes,
}: {
  filePath: string;
  size?: number;
  mtime?: number;
  maxBytes: number;
}): Promise<{
  content: string;
  truncated: boolean;
  size: number;
  mtime: number;
}> {
  const stats = size == null || mtime == null ? await stat(filePath) : null;
  if (stats && !stats.isFile()) {
    throw new Error("path is not a file");
  }
  const totalSize = size ?? stats?.size ?? 0;
  const mtimeMs = Math.floor(mtime ?? stats?.mtimeMs ?? 0);
  const readSize = Math.min(totalSize, maxBytes);
  const fd = await nodeOpen(
    filePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  try {
    const buffer = Buffer.alloc(readSize);
    const { bytesRead } = await fd.read(buffer, 0, readSize, 0);
    const data = buffer.subarray(0, bytesRead);
    if (isLikelyBinary(data)) {
      throw new Error("binary file preview not supported");
    }
    return {
      content: data.toString("utf8"),
      truncated: totalSize > maxBytes,
      size: totalSize,
      mtime: mtimeMs,
    };
  } finally {
    await fd.close();
  }
}

// Rustic backups
function requireProjectSiteMigrationUuid(value: string, name: string): string {
  const normalized = `${value ?? ""}`.trim();
  if (!isValidUUID(normalized)) {
    throw new Error(`${name} must be a valid uuid`);
  }
  return normalized;
}

function projectSiteMigrationRepoProfileDir(migration_id: string): string {
  if (!secrets) {
    throw new Error("SECRETS path is not configured");
  }
  return join(secrets, "rustic", "project-site-migrations", migration_id);
}

async function writeProjectSiteMigrationRepoProfile({
  migration_id,
  rustic_repo_toml,
}: {
  migration_id: string;
  rustic_repo_toml: string;
}): Promise<{ profilePath: string; profileDir: string }> {
  const profileDir = projectSiteMigrationRepoProfileDir(migration_id);
  const profilePath = join(profileDir, "repo.toml");
  const toml = `${rustic_repo_toml ?? ""}`;
  if (!toml.trim()) {
    throw new Error("rustic_repo_toml is required");
  }
  await mkdir(profileDir, { recursive: true });
  await writeFile(profilePath, toml, "utf8");
  await chmod(profilePath, 0o600);
  return { profilePath, profileDir };
}

function projectSiteMigrationStagingRoot({
  mount,
  project_id,
  migration_id,
}: {
  mount: string;
  project_id: string;
  migration_id: string;
}): string {
  return join(
    mount,
    PROJECT_SITE_MIGRATION_STAGING_DIR,
    project_id,
    migration_id,
  );
}

function projectRusticSnapshotHost(project_id: string): string {
  return `project-${project_id}`;
}

async function deleteProjectSiteMigrationSnapshot(path: string): Promise<void> {
  await btrfs({
    args: ["subvolume", "delete", path],
    err_on_exit: false,
    verbose: false,
  });
}

async function backupProjectToExternalRepository({
  project_id,
  destination_project_id,
  migration_id,
  rustic_repo_toml,
  tags,
  lro,
  managed_egress_override,
}: {
  project_id: string;
  destination_project_id: string;
  migration_id: string;
  rustic_repo_toml: string;
  backup_index_store?: ProjectBackupIndexStoreConfig | null;
  tags?: string[];
  lro?: LroRef;
  managed_egress_override?: ManagedBackupEgressOverride;
}): Promise<ExternalProjectBackupResult> {
  project_id = requireProjectSiteMigrationUuid(project_id, "project_id");
  destination_project_id = requireProjectSiteMigrationUuid(
    destination_project_id,
    "destination_project_id",
  );
  migration_id = requireProjectSiteMigrationUuid(migration_id, "migration_id");

  const progress = createLroRusticReporter(lro, "backup-to-destination-repo");
  const managedBackupPolicy = await checkManagedBackupAllowedBestEffort({
    project_id,
    managed_egress_override,
  });
  if (!managedBackupPolicy.allowed) {
    throw new Error(managedBackupPolicy.message);
  }

  const { profilePath, profileDir } =
    await writeProjectSiteMigrationRepoProfile({
      migration_id,
      rustic_repo_toml,
    });
  let backupResult: ExternalProjectBackupResult | undefined;
  try {
    const vol = await getVolume(project_id);
    backupResult = await withBackupParallelLimit({
      project_id,
      op: "backupProjectToExternalRepository",
      run: async () => {
        const stagingRoot = projectSiteMigrationStagingRoot({
          mount: vol.filesystem.opts.mount,
          project_id,
          migration_id,
        });
        const snapshotPath = join(stagingRoot, "home");
        // the project's edit history, captured before its home, as in every
        // backup (persist-volume.ts)
        let captured = await capturePersistVolume({ subvolume: vol.name });
        try {
          const takeSnapshot = async () =>
            await withBtrfsMutationLock({
              mount: vol.filesystem.opts.mount,
              operation: "project-site-migration-snapshot-create",
              run: async () => {
                await deleteProjectSiteMigrationSnapshot(snapshotPath).catch(
                  () => {},
                );
                await rm(stagingRoot, { recursive: true, force: true }).catch(
                  () => {},
                );
                await sudo({ command: "mkdir", args: ["-p", stagingRoot] });
                await btrfs({
                  args: ["subvolume", "snapshot", vol.path, snapshotPath],
                });
              },
            });
          await takeSnapshot();
          if (captured == null) {
            // the history may have just moved out of the home: then take the
            // snapshot again with it
            captured = await capturePersistVolume({ subvolume: vol.name });
            if (captured != null) await takeSnapshot();
          }
          try {
            await sudo({
              command: "rm",
              args: [
                "-rf",
                join(snapshotPath, PROJECT_SITE_MIGRATION_ROOTFS_STATE_PATH),
              ],
            });
            await captured?.addTo(snapshotPath);
            // The snapshot holds the history now, so the upload (up to
            // PROJECT_RUSTIC_TIMEOUT_MS) doesn't need the persist lock, which
            // holds off snapshots, restores and copies of the project.
            await captured?.release();
            captured = undefined;
            const backup = await projectRusticBackup({
              src: snapshotPath,
              repoProfile: profilePath,
              host: projectRusticSnapshotHost(destination_project_id),
              timeoutMs: PROJECT_RUSTIC_TIMEOUT_MS,
              tags,
              maxFileBytes: await projectBackupMaxFileBytes(vol),
              progress,
            });
            if (backup.oversized_files) {
              // The migration restores from this backup alone.
              throw oversizedFilesError(
                "migrate this project",
                backup.oversized_files,
              );
            }
            return {
              time: backup.time,
              id: backup.id,
              summary: backup.summary,
            };
          } finally {
            try {
              await withBtrfsMutationLock({
                mount: vol.filesystem.opts.mount,
                operation: "project-site-migration-snapshot-delete",
                run: async () => {
                  await deleteProjectSiteMigrationSnapshot(snapshotPath);
                },
              });
            } finally {
              await rm(stagingRoot, { recursive: true, force: true }).catch(
                () => {},
              );
            }
          }
        } finally {
          await captured?.release();
        }
      },
    });
    await recordManagedBackupEgressBestEffort({
      project_id,
      backup_id: backupResult.id,
      tags,
      summary: backupResult.summary,
      managed_egress_override,
    });
    return backupResult;
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch((err) => {
      logger.debug("project site migration repo profile cleanup failed", {
        project_id,
        migration_id,
        err: `${err}`,
      });
    });
  }
}

function archiveBackupSourceReleasedError(err: unknown): ConatError {
  return new ConatError(err instanceof Error ? err.message : `${err}`, {
    code: ARCHIVE_BACKUP_SOURCE_RELEASED_ERROR_CODE,
  });
}

async function projectBackupMaxFileBytes(vol: {
  quota: { get: () => Promise<{ size: number }> };
}): Promise<number> {
  try {
    return backupMaxFileBytes((await vol.quota.get()).size);
  } catch (err) {
    logger.warn("unable to read disk quota for backup file size limit", {
      err: `${err}`,
    });
    return backupMaxFileBytes(null);
  }
}

function oversizedFilesError(
  action: string,
  report: OversizedFilesReport,
): Error {
  return new Error(oversizedFilesMessage(action, report));
}

// The oversized-file scan walks project metadata as root, outside the
// project's own resource limits, and any collaborator can request it. Share
// identical scans, briefly reuse their results, and run few at once.
const limitOversizedScan = createSharedWorkLimit<OversizedFilesReport | null>({
  maxConcurrent: 2,
  maxWaiting: 50,
  reuseMs: 30_000,
  maxEntries: 200,
  busyMessage:
    "too many backup file size checks are in progress on this host; try again shortly",
});

// Files a backup of the project would skip, optionally only beneath the given
// home-relative paths. null means this host's backups skip nothing.
async function getOversizedFiles({
  project_id,
  paths,
}: {
  project_id: string;
  paths?: string[];
}): Promise<OversizedFilesReport | null> {
  let subpaths = (paths ?? []).map((path) =>
    trimTrailingSlashes(path.replace(/^(\.\/)+/, "")),
  );
  // Scanning the home directory itself means scanning everything.
  if (subpaths.some((path) => path === "" || path === ".")) {
    subpaths = [];
  }
  subpaths = [...new Set(subpaths)].sort();
  return await limitOversizedScan(
    JSON.stringify([project_id, subpaths]),
    async () => {
      const vol = await getVolume(project_id);
      return await projectOversizedFiles({
        src: vol.path,
        maxFileBytes: await projectBackupMaxFileBytes(vol),
        subpaths,
      });
    },
  );
}

async function createBackup({
  project_id,
  limit,
  tags,
  lro,
  managed_egress_override,
  replace_oldest_at_limit,
  freeze_source,
  skip_oversized_files,
}: {
  project_id: string;
  limit?: number;
  tags?: string[];
  lro?: LroRef;
  managed_egress_override?: ManagedBackupEgressOverride;
  replace_oldest_at_limit?: boolean;
  freeze_source?: boolean;
  skip_oversized_files?: boolean;
}): Promise<{
  time: Date;
  id: string;
  generation: number | null;
  oversized_files?: OversizedFilesReport;
}> {
  const progress = createLroRusticReporter(lro, "backup");
  // The hub may reopen only when the host explicitly proves this stayed false
  // or returned to false after restoring the source and staged snapshots.
  let archiveFreezeMayExist = false;
  const managedBackupPolicy = await checkManagedBackupAllowedBestEffort({
    project_id,
    managed_egress_override,
  }).catch((err) => {
    if (freeze_source) throw archiveBackupSourceReleasedError(err);
    throw err;
  });
  if (!managedBackupPolicy.allowed) {
    const err = new Error(managedBackupPolicy.message);
    if (freeze_source) throw archiveBackupSourceReleasedError(err);
    throw err;
  }
  const result = await withBackupParallelLimit({
    project_id,
    op: "createBackup",
    run: async () =>
      await withBackupConfigRefreshOnMissingBucket({
        project_id,
        op: "createBackup",
        run: async () => {
          const existingBackups =
            limit == null ? [] : await listProjectBackupIds(project_id);
          const retention = planBackupRetention({
            backups: existingBackups,
            limit,
            replaceOldestAtLimit: replace_oldest_at_limit,
          });
          if (!retention.allowed) {
            throw new ConatError(`there is a limit of ${limit} backups`, {
              code: 507,
            });
          }
          const vol = await getVolume(project_id);
          vol.fs.rusticRepo = await resolveRusticRepo(project_id);
          const parent = await getLatestKnownBackupId(project_id);
          let archiveFreeze:
            | Awaited<ReturnType<typeof freezeVolumeForArchiveBackup>>
            | undefined;
          let backupResult: Awaited<ReturnType<(typeof vol.rustic)["backup"]>>;
          try {
            archiveFreezeMayExist = freeze_source === true;
            archiveFreeze = !freeze_source
              ? undefined
              : snapshotNeedsPersistVolume(vol.name)
                ? // the home and its persist volume are frozen one after
                  // the other: no write to the history between them
                  await withProjectPersistFenced(
                    { project_id, reason: "archive-freeze", replaces: false },
                    async () => await freezeVolumeForArchiveBackup(vol),
                  )
                : await freezeVolumeForArchiveBackup(vol);
            try {
              const maxFileBytes = skip_oversized_files
                ? await projectBackupMaxFileBytes(vol)
                : undefined;
              backupResult = await vol.rustic.backup({
                tags: tags ?? ["cocalc-manual"],
                parent,
                progress,
                runner: async ({ src, host, timeout, tags, progress }) =>
                  await projectRusticBackup({
                    src,
                    repoProfile: vol.fs.rusticRepo,
                    host,
                    timeoutMs: timeout,
                    tags,
                    parent,
                    maxFileBytes,
                    progress,
                  }),
              });
            } catch (err) {
              if (!(err instanceof ProjectRusticUnsupportedError)) {
                throw err;
              }
              logger.warn(
                "project rustic wrapper unavailable; falling back to unprivileged backup path",
                {
                  project_id,
                  err: `${err}`,
                },
              );
              backupResult = await vol.rustic.backup({
                tags,
                parent,
                progress,
              });
            }
            const generation = archiveFreeze
              ? await getFrozenVolumeGeneration(vol)
              : await getGeneration(projectMountpoint(project_id)).catch(
                  () => null,
                );
            if (backupResult.oversized_files) {
              logger.warn("backup skipped files larger than the limit", {
                project_id,
                backup_id: backupResult.id,
                max_file_bytes: backupResult.oversized_files.max_file_bytes,
                count: backupResult.oversized_files.count,
              });
              if (freeze_source) {
                // The archive would delete the only copy of these files.
                throw oversizedFilesError(
                  "archive this project",
                  backupResult.oversized_files,
                );
              }
            }
            if (archiveFreeze) {
              logger.debug("archive backup source generation established", {
                project_id,
                backup_id: backupResult.id,
                source_generation: generation,
                snapshot_generation: backupResult.snapshotGeneration,
              });
            }
            // The replacement is intentionally pruned only after the new
            // snapshot exists. A pruning failure may temporarily exceed the
            // entitlement, but must never invalidate the recovery barrier.
            for (const backup of retention.replace) {
              try {
                await deleteBackupForRetention({
                  project_id,
                  id: backup.id,
                  archiveFreezeOwned: freeze_source === true,
                });
              } catch (err) {
                logger.warn("unable to prune replaced backup", {
                  project_id,
                  backup_id: backup.id,
                  replacement_backup_id: backupResult.id,
                  err: `${err}`,
                });
              }
            }
            return {
              time: backupResult.time,
              id: backupResult.id,
              summary: backupResult.summary,
              generation,
              ...(backupResult.oversized_files
                ? { oversized_files: backupResult.oversized_files }
                : {}),
            };
          } catch (err) {
            if (freeze_source) {
              try {
                const releaseStatus = await releaseArchiveVolumeFreeze(vol);
                archiveFreezeMayExist = releaseStatus === "absent";
              } catch (releaseErr) {
                logger.error("unable to release failed archive backup freeze", {
                  project_id,
                  err: `${releaseErr}`,
                });
              }
            }
            throw err;
          }
        },
      }),
  }).catch((err) => {
    if (freeze_source && !archiveFreezeMayExist) {
      throw archiveBackupSourceReleasedError(err);
    }
    throw err;
  });
  try {
    await rusticBackupBrowser.markStale(await resolveRusticRepo(project_id));
  } catch (err) {
    // Cache invalidation is not part of backup durability. In particular, an
    // archive backup may intentionally leave the source read-only while the
    // caller persists its generation and performs checked deletion.
    logger.warn("unable to mark backup browser cache stale", {
      project_id,
      backup_id: result.id,
      err: `${err}`,
    });
  }
  await recordManagedBackupEgressBestEffort({
    project_id,
    backup_id: result.id,
    tags,
    summary: result.summary,
    managed_egress_override,
  });
  if (managed_egress_override === LEGACY_MIGRATION_INITIAL_BACKUP_OVERRIDE) {
    legacyProjectInitialBackupEgressExempt.delete(project_id);
  }
  const generation = result.generation;
  try {
    await reportBackupSuccess(project_id, result.time, generation);
  } catch (err) {
    logger.warn("backup success report failed", { project_id, err });
  }
  return { ...result, generation };
}

async function restoreBackup({
  project_id,
  id,
  path: backupPath,
  dest,
  remote_only = false,
  lro,
}: {
  project_id: string;
  id: string;
  path?: string;
  dest?: string;
  remote_only?: boolean;
  lro?: LroRef;
}): Promise<void> {
  const vol = await getVolumeForBackup(project_id);
  const home = projectMountpoint(project_id);
  const scratch = getScratchMountpoint(project_id);
  const stagingRoot = join(dirname(home), RESTORE_STAGING_ROOT);
  const stagingHome = join(stagingRoot, volName(project_id));
  const restorePath = backupPath ?? "";
  const destPath = dest ?? restorePath;

  const assertSubvolumeRoot = async (root: string, label: string) => {
    if (!(await exists(root))) {
      throw new Error(`${label} does not exist: ${root}`);
    }
    const isSubvolume = await isBtrfsSubvolume(root);
    if (!isSubvolume) {
      throw new Error(`${label} is not a btrfs subvolume: ${root}`);
    }
  };

  let root = home;
  let relDest = destPath ?? "";

  if (destPath && path.isAbsolute(destPath)) {
    const containerDest = path.posix.normalize(destPath);
    const runtimeRelative = projectRuntimeHomeRelativePath(containerDest);
    if (runtimeRelative != null) {
      root = home;
      relDest = runtimeRelative;
    } else if (containerDest === "/tmp" || containerDest.startsWith("/tmp/")) {
      root = scratch;
      relDest = path.posix.relative("/tmp", containerDest);
    } else if (
      containerDest === "/scratch" ||
      containerDest.startsWith("/scratch/")
    ) {
      throw new Error(
        "restore destination '/scratch' is no longer supported; use '/tmp' instead",
      );
    } else if (isSubPath(home, destPath)) {
      root = home;
      relDest = path.relative(home, destPath);
    } else if (isSubPath(scratch, destPath)) {
      root = scratch;
      relDest = path.relative(scratch, destPath);
    } else if (isSubPath(stagingHome, destPath)) {
      root = stagingHome;
      relDest = path.relative(stagingHome, destPath);
    } else {
      throw new Error(
        `restore destination must be within project home, /tmp, or restore staging: ${destPath}`,
      );
    }
  } else {
    const resolved = path.resolve(home, destPath || "");
    if (!isSubPath(home, resolved)) {
      throw new Error(`restore destination escapes project home: ${destPath}`);
    }
    root = home;
    relDest = path.relative(home, resolved);
  }

  await assertSubvolumeRoot(
    root,
    root === home
      ? "project home"
      : root === scratch
        ? "project temporary storage"
        : "restore staging",
  );

  const restoreFs =
    root === home
      ? vol.fs
      : new SandboxedFilesystem(root, {
          rusticRepo: vol.fs.rusticRepo,
          host: vol.name,
        });

  const progress = createLroRusticReporter(lro, "restore");
  const absoluteDest = relDest ? path.join(root, relDest) : root;
  const historyCandidates =
    root === home
      ? restoredHistoryCandidates({ path: restorePath, dest: relDest })
      : [];
  if (historyCandidates.length > 0) {
    // The backup's edit history goes with its files: restored first where
    // only the host can write, then the files restored and the history
    // merged into the project's as one step, while nothing has it open
    // (persist-volume.ts).
    await restoreBackupWithHistory({
      project_id,
      candidates: historyCandidates,
      listDirectory: async (path) =>
        await getBackupFiles({ project_id, id, path: path || undefined }),
      restoreInto: async (path, dest) => {
        await new SandboxedFilesystem(dest, {
          rusticRepo: vol.fs.rusticRepo,
          host: vol.name,
        }).rustic(["restore", `${id}:${path}`, "."], {
          timeout: PROJECT_RUSTIC_TIMEOUT_MS,
        });
      },
      restoreFiles: runRestore,
      withRoom: async (bytes, fn) =>
        await withProjectQuotaRoom(project_id, bytes, fn),
    });
  } else {
    // In the old layout (history in the home), a restore that can write the
    // project's persist files runs while nothing has them open
    // (persist-fence.ts).
    const fenced =
      root === home &&
      restoreTouchesPersistFiles({ project_id, home, dest: relDest });
    await (fenced
      ? withProjectPersistFenced(
          { project_id, reason: "restore-backup" },
          async () => await runRestore(),
        )
      : runRestore());
  }
  invalidateProjectFsServer(project_id);
  void touchProjectLastEdited(project_id, "restore-backup");

  async function runRestore(): Promise<void> {
    const requiresPrivilegedRestore = needsPrivilegedProjectRestore({
      root,
      scratch,
      restorePath,
      relDest,
    });
    if (requiresPrivilegedRestore) {
      await assertBackupSnapshotExists({ project_id, id });
      try {
        await vol.rustic.restore({
          id,
          path: restorePath,
          dest: absoluteDest,
          timeout: PROJECT_RUSTIC_TIMEOUT_MS,
          progress,
          runner: async ({ snapshot, dest, timeout, progress }) =>
            await projectRusticRestore({
              repoProfile: vol.fs.rusticRepo,
              snapshot,
              dest,
              timeoutMs: timeout,
              progress,
              remote_only,
            }),
        });
      } catch (err) {
        if (err instanceof ProjectRusticUnsupportedError) {
          throw new Error(
            "host runtime storage wrapper is too old for xattr-preserving restore; reconcile or upgrade the host first",
          );
        }
        throw err;
      }
    } else {
      await restoreFs.rustic(
        [
          "restore",
          ...(remote_only ? ["--no-cache"] : []),
          `${id}${restorePath ? ":" + restorePath : ""}`,
          relDest,
        ],
        {
          timeout: PROJECT_RUSTIC_TIMEOUT_MS,
          env: lro ? { RUSTIC_PROGRESS_INTERVAL: "1s" } : undefined,
          onStderrLine: progress
            ? createRusticProgressHandler({ onProgress: progress })
            : undefined,
        },
      );
    }
  }
}

async function beginRestoreStaging({
  project_id,
  home,
  restore,
}: {
  project_id: string;
  home?: string;
  restore?: RestoreMode;
}): Promise<RestoreStagingHandle | null> {
  const resolvedHome = home ?? projectMountpoint(project_id);
  return await beginRestoreStagingBtrfs({
    project_id,
    home: resolvedHome,
    restore,
  });
}

// Whether replacing the project's whole home replaces its persist files
// (COCALC_SYNC_PROJECTS is in the home).
function homeHoldsPersistFiles(project_id: string): boolean {
  return restoreTouchesPersistFiles({
    project_id,
    home: projectMountpoint(project_id),
    dest: "",
  });
}

async function ensureRestoreStaging({
  handle,
}: {
  handle: RestoreStagingHandle;
}): Promise<void> {
  await ensureRestoreStagingBtrfs(handle);
}

async function finalizeRestoreStaging({
  handle,
}: {
  handle: RestoreStagingHandle;
}): Promise<void> {
  // The restored home and its edit history replace the project's together,
  // while nothing has either open (persist-volume.ts).
  let keptOldHome: string | undefined;
  await replaceProjectHome({
    project_id: handle.project_id,
    replacement: handle.stagingPath,
    reason: "restore-staging",
    historyInHome: homeHoldsPersistFiles(handle.project_id),
    swap: async () => {
      ({ keptOldHome } = await finalizeRestoreStagingBtrfs(handle));
      await joinHomeToQuotaGroup(handle.project_id);
    },
    // a recover that kept the old home keeps its edit history too (068-DS)
    keepPrevious: () => keptOldHome != null,
  });
  invalidateProjectFsServer(handle.project_id);
  void touchProjectLastEdited(handle.project_id, "restore-staging");
}

async function releaseRestoreStaging({
  handle,
  cleanupStaging,
}: {
  handle: RestoreStagingHandle;
  cleanupStaging?: boolean;
}): Promise<void> {
  await releaseRestoreStagingBtrfs(handle, { cleanupStaging });
}

async function cleanupRestoreStaging(opts?: { root?: string }): Promise<void> {
  const root = opts?.root ?? getMountPoint();
  await cleanupRestoreStagingBtrfs({ root });
}

async function forgetBackup({
  project_id,
  id,
}: {
  project_id: string;
  id: string;
}): Promise<void> {
  const vol = await getVolumeForBackup(project_id);
  await vol.rustic.forget({ id });
  await rusticBackupBrowser.markStale(vol.fs.rusticRepo);
  const directIndexStore = await getBackupIndexStoreConfig(project_id).catch(
    () => null,
  );
  if (directIndexStore) {
    try {
      await deleteRemoteProjectBackupIndex({
        project_id,
        backup_id: id,
      });
    } catch (err) {
      logger.warn("backup index delete failed", { project_id, id, err });
    }
  } else {
    try {
      await rustic(
        ["forget", "--filter-label", `${BACKUP_INDEX_LABEL_PREFIX}${id}`],
        {
          repo: vol.fs.rusticRepo,
          host: backupIndexHost(project_id),
          timeout: 30 * 60 * 1000,
        },
      );
    } catch (err) {
      logger.warn("backup index delete failed", { project_id, id, err });
    }
  }
  await removeBackupIndexLocal(project_id, id).catch((err) => {
    logger.warn("backup index cache cleanup failed", { project_id, id, err });
  });
}

async function deleteBackup({
  project_id,
  id,
}: {
  project_id: string;
  id: string;
}): Promise<void> {
  await withProjectVolumeLifecycleLock(project_id, async () => {
    const vol = await getVolumeForBackup(project_id);
    if (!(await exists(vol.path))) {
      throw new Error(
        "cannot delete backups while project data is archived or unavailable",
      );
    }
    if (await isSubvolumeReadonly(vol.path)) {
      throw new Error(
        "cannot delete backups while project archival is in progress",
      );
    }
    await forgetBackup({ project_id, id });
  });
}

async function deleteBackupForRetention({
  project_id,
  id,
  archiveFreezeOwned,
}: {
  project_id: string;
  id: string;
  archiveFreezeOwned: boolean;
}): Promise<void> {
  await withProjectVolumeLifecycleLock(project_id, async () => {
    const vol = await getVolumeForBackup(project_id);
    if (!archiveFreezeOwned && (await isSubvolumeReadonly(vol.path))) {
      throw new Error(
        "cannot apply backup retention while project archival is in progress",
      );
    }
    await forgetBackup({ project_id, id });
  });
}

async function updateBackupsUnlocked({
  project_id,
  counts,
  limit,
  knownLastBackupAt,
  stage_durations_ms,
  timeout_ms,
  wrapUpload,
}: {
  project_id: string;
  counts?: Partial<SnapshotCounts>;
  limit?: number;
  knownLastBackupAt?: string | null;
  stage_durations_ms?: Record<string, number>;
  timeout_ms?: number;
  wrapUpload?: <T>(upload: () => Promise<T>) => Promise<T>;
}): Promise<{
  created: boolean;
  deferred_reason?: string;
  latest_backup_id?: string;
  stage_durations_ms: Record<string, number>;
  bytes_scanned?: number;
  bytes_uploaded?: number;
}> {
  if (legacyProjectArchiveRestoreActive.has(project_id)) {
    logger.info("skipping scheduled backup during legacy project restore", {
      project_id,
    });
    return {
      created: false,
      deferred_reason: "legacy_restore_active",
      stage_durations_ms: {},
    };
  }
  const legacyInitialBackupOverride =
    legacyProjectInitialBackupEgressExempt.has(project_id)
      ? LEGACY_MIGRATION_INITIAL_BACKUP_OVERRIDE
      : undefined;
  const createdBackupIds = new Set<string>();
  const uploads = trackUploadedBackups(wrapUpload);
  const recordBackupEgress = async (
    backup: ReturnType<typeof parseCreatedBackupSnapshot>,
  ) => {
    if (!backup?.summary) return;
    await recordManagedBackupEgressBestEffort({
      project_id,
      backup_id: backup.id,
      tags:
        legacyInitialBackupOverride == null
          ? undefined
          : LEGACY_MIGRATION_INITIAL_BACKUP_TAGS,
      summary: backup.summary,
      managed_egress_override: legacyInitialBackupOverride,
    });
  };
  const stageDurations = stage_durations_ms ?? {};
  let bytesScanned: number | undefined;
  let bytesUploaded: number | undefined;
  let newestCreatedBackupTime: Date | undefined;
  let newestCreatedBackupGeneration: number | undefined;
  let retentionError: unknown;
  const vol = await withBackupConfigRefreshOnMissingBucket({
    project_id,
    op: "updateBackups",
    run: async () => {
      const refreshed = await getVolumeForBackup(project_id);
      try {
        await refreshed.rustic.update(counts, {
          limit,
          timeout: timeout_ms,
          wrapUpload: uploads.wrapUpload,
          // Same privileged, size-limited backup as manual backups, so a huge
          // sparse file cannot occupy every scheduled backup of this host.
          runner: async ({ src, host, timeout, tags, parent, progress }) => {
            try {
              const backup = await projectRusticBackup({
                src,
                repoProfile: refreshed.fs.rusticRepo,
                host,
                timeoutMs: timeout,
                tags,
                parent,
                maxFileBytes: await projectBackupMaxFileBytes(refreshed),
                progress,
              });
              if (backup.oversized_files) {
                logger.warn(
                  "scheduled backup skipped files larger than the limit",
                  {
                    project_id,
                    backup_id: backup.id,
                    max_file_bytes: backup.oversized_files.max_file_bytes,
                    count: backup.oversized_files.count,
                  },
                );
              }
              return backup;
            } catch (err) {
              if (!(err instanceof ProjectRusticUnsupportedError)) {
                throw err;
              }
              logger.warn(
                "project rustic wrapper unavailable; falling back to unprivileged scheduled backup",
                { project_id, err: `${err}` },
              );
              return null;
            }
          },
          onStage: (stage: string, durationMs: number) => {
            stageDurations[stage] = (stageDurations[stage] ?? 0) + durationMs;
          },
          tags:
            legacyInitialBackupOverride == null
              ? undefined
              : LEGACY_MIGRATION_INITIAL_BACKUP_TAGS,
          beforeCreate: async () => {
            const managedBackupPolicy =
              await checkManagedBackupAllowedBestEffort({
                project_id,
                managed_egress_override: legacyInitialBackupOverride,
              });
            if (!managedBackupPolicy.allowed) {
              throw new Error(managedBackupPolicy.message);
            }
          },
          afterCreate: async (created) => {
            const backup = parseCreatedBackupSnapshot(created);
            if (!backup?.id) return;
            createdBackupIds.add(backup.id);
            if (
              backup.time &&
              (!newestCreatedBackupTime ||
                backup.time > newestCreatedBackupTime)
            ) {
              newestCreatedBackupTime = backup.time;
              newestCreatedBackupGeneration = backup.snapshotGeneration;
            }
            if (backup.summary) {
              const scanned = Number(backup.summary.total_bytes_processed);
              const uploaded = Number(
                backup.summary.data_added_packed ?? backup.summary.data_added,
              );
              if (Number.isFinite(scanned) && scanned >= 0) {
                bytesScanned = (bytesScanned ?? 0) + scanned;
              }
              if (Number.isFinite(uploaded) && uploaded >= 0) {
                bytesUploaded = (bytesUploaded ?? 0) + uploaded;
              }
              await recordBackupEgress(backup);
            }
          },
        });
      } catch (err) {
        // An upload that committed before the failure (the volume changed,
        // confirmation failed, ...) is in the repository and spent managed
        // egress even though afterCreate never recorded it.
        for (const backup of uploads.unaccounted(createdBackupIds)) {
          await recordBackupEgress(backup);
        }
        if (createdBackupIds.size === 0) throw err;
        retentionError = err;
      }
      await rusticBackupBrowser.markStale(refreshed.fs.rusticRepo);
      return refreshed;
    },
  });
  let reportTime: Date | undefined;
  let latestBackupId: string | undefined;
  let repositoryBackups: Awaited<ReturnType<typeof vol.rustic.snapshots>> = [];
  const confirmationStarted = Date.now();
  try {
    repositoryBackups = await vol.rustic.snapshots();
    const confirmed = confirmedBackupForIds({
      backups: repositoryBackups,
      backupIds: createdBackupIds,
    });
    reportTime = confirmed?.time;
    latestBackupId = confirmed?.id;
  } catch (err) {
    logger.warn("backup snapshot refresh failed", { project_id, err });
  } finally {
    stageDurations.confirmation = Date.now() - confirmationStarted;
  }
  if (createdBackupIds.size > 0 && !reportTime) {
    throw new Error("created backup was not confirmed in the repository");
  }
  if (createdBackupIds.size > 0 && legacyInitialBackupOverride != null) {
    legacyProjectInitialBackupEgressExempt.delete(project_id);
  }
  if (createdBackupIds.size === 0 && knownLastBackupAt !== undefined) {
    const knownTime =
      knownLastBackupAt == null
        ? Number.NEGATIVE_INFINITY
        : Date.parse(knownLastBackupAt);
    const latest = repositoryBackups.at(-1);
    if (
      latest?.time &&
      (knownLastBackupAt == null || Number.isFinite(knownTime)) &&
      latest.time.getTime() > knownTime
    ) {
      // The previous upload committed but its bay report may have been lost.
      // Do not claim the current volume generation for that older copy.
      reportTime = latest.time;
      latestBackupId = latest.id;
    }
  }
  if (reportTime) {
    const reportingStarted = Date.now();
    try {
      await reportBackupSuccess(
        project_id,
        reportTime,
        createdBackupIds.size > 0 ? newestCreatedBackupGeneration : null,
      );
    } finally {
      stageDurations.reporting = Date.now() - reportingStarted;
    }
  }
  if (retentionError) throw retentionError;
  return {
    created: createdBackupIds.size > 0,
    latest_backup_id: latestBackupId,
    stage_durations_ms: stageDurations,
    bytes_scanned: bytesScanned,
    bytes_uploaded: bytesUploaded,
  };
}

// Why scheduled backup work must not touch this volume now, if anything.
async function backupVolumeUnavailableReason(
  project_id: string,
  expectedLifecycleGeneration: number,
): Promise<string | undefined> {
  if (
    currentProjectVolumeLifecycleGeneration(project_id) !==
    expectedLifecycleGeneration
  ) {
    return "project_volume_lifecycle_changed";
  }
  const volume = await getVolumeUnchecked(project_id);
  if (!(await exists(volume.path))) {
    return "project_volume_unavailable";
  }
  if (await isSubvolumeReadonly(volume.path)) {
    return "project_volume_archiving";
  }
}

async function updateBackupsIfVolumeCurrent({
  project_id,
  counts,
  limit,
  knownLastBackupAt,
  expectedLifecycleGeneration,
  stage_durations_ms,
  timeout_ms,
}: {
  project_id: string;
  counts?: Partial<SnapshotCounts>;
  limit?: number;
  knownLastBackupAt?: string | null;
  expectedLifecycleGeneration: number;
  stage_durations_ms?: Record<string, number>;
  timeout_ms?: number;
}): Promise<{
  created: boolean;
  deferred_reason?: string;
  latest_backup_id?: string;
  stage_durations_ms?: Record<string, number>;
  bytes_scanned?: number;
  bytes_uploaded?: number;
}> {
  // The lifecycle lock fences retention against archival and deletion
  // (d5b107cc0d) and keeps creation of the temporary snapshot consistent. The
  // upload only reads that separate read-only snapshot, so it runs without the
  // lock: otherwise a scratch reset, and with it a start of this project,
  // waits for the whole upload. Retention after the upload runs under the lock
  // again, only if the volume is still the one this backup started from.
  const wrapUpload =
    (lock: ProjectVolumeLifecycleLock) =>
    async <T>(upload: () => Promise<T>): Promise<T> => {
      let uploaded: T | undefined;
      let uploadFailed = false;
      let uploadError: unknown;
      try {
        uploaded = await lock.unlocked(upload);
      } catch (err) {
        uploadFailed = true;
        uploadError = err;
      }
      const reason = await backupVolumeUnavailableReason(
        project_id,
        expectedLifecycleGeneration,
      );
      if (reason) throw new RollingSnapshotRetentionSkipped(reason);
      if (uploadFailed) throw uploadError;
      return uploaded as T;
    };
  let result: Awaited<ReturnType<typeof updateBackupsUnlocked>> | undefined;
  try {
    result = await withCurrentProjectVolumeLifecycleLock(
      project_id,
      expectedLifecycleGeneration,
      async (lock) => {
        const reason = await backupVolumeUnavailableReason(
          project_id,
          expectedLifecycleGeneration,
        );
        if (reason) {
          logger.info("skipping backup maintenance for unavailable volume", {
            project_id,
            reason,
          });
          return {
            created: false,
            deferred_reason: reason,
            stage_durations_ms: stage_durations_ms ?? {},
          };
        }
        return await updateBackupsUnlocked({
          project_id,
          counts,
          limit,
          knownLastBackupAt,
          stage_durations_ms,
          timeout_ms,
          wrapUpload: wrapUpload(lock),
        });
      },
    );
  } catch (err) {
    if (!(err instanceof RollingSnapshotRetentionSkipped)) throw err;
    logger.info("project volume changed during scheduled backup upload", {
      project_id,
      reason: err.reason,
    });
    return {
      created: false,
      deferred_reason: err.reason,
      stage_durations_ms,
    };
  }
  if (result === undefined) {
    logger.info(
      "skipping stale backup maintenance after project volume lifecycle changed",
      {
        project_id,
        expected_lifecycle_generation: expectedLifecycleGeneration,
        current_lifecycle_generation:
          currentProjectVolumeLifecycleGeneration(project_id),
      },
    );
  }
  return (
    result ?? {
      created: false,
      deferred_reason: "project_volume_lifecycle_changed",
    }
  );
}

async function updateBackups({
  project_id,
  counts,
  limit,
}: {
  project_id: string;
  counts?: Partial<SnapshotCounts>;
  limit?: number;
}): Promise<void> {
  const expectedLifecycleGeneration =
    currentProjectVolumeLifecycleGeneration(project_id);
  await withBackupParallelLimit({
    project_id,
    op: "updateBackups",
    run: async () =>
      await updateBackupsIfVolumeCurrent({
        project_id,
        counts,
        limit,
        expectedLifecycleGeneration,
      }),
  });
}

export async function runScheduledBackupMaintenance({
  project_id,
  counts,
  limit = 30,
  knownLastBackupAt,
  stage_durations_ms,
  timeout_ms,
}: {
  project_id: string;
  counts: Partial<SnapshotCounts>;
  limit?: number;
  knownLastBackupAt?: string | null;
  stage_durations_ms?: Record<string, number>;
  // Defaults to the 30 minute rustic backup limit.
  timeout_ms?: number;
}): Promise<{
  created: boolean;
  deferred_reason?: string;
  latest_backup_id?: string;
  stage_durations_ms?: Record<string, number>;
  bytes_scanned?: number;
  bytes_uploaded?: number;
}> {
  const expectedLifecycleGeneration =
    currentProjectVolumeLifecycleGeneration(project_id);
  return (
    (await withBackupParallelLimit({
      project_id,
      op: "runScheduledBackupMaintenance",
      queue_if_busy: false,
      run: async () =>
        await updateBackupsIfVolumeCurrent({
          project_id,
          counts,
          limit,
          knownLastBackupAt,
          stage_durations_ms,
          expectedLifecycleGeneration,
          timeout_ms,
        }),
    })) ?? { created: false, deferred_reason: "backup_capacity_busy" }
  );
}

export async function getBackups({
  project_id,
  indexed_only,
  for_restore,
}: {
  project_id: string;
  indexed_only?: boolean;
  for_restore?: boolean;
}): Promise<
  {
    id: string;
    time: Date;
    summary: { [key: string]: string | number };
  }[]
> {
  void indexed_only;
  const profilePath = await resolveRusticRepo(project_id);
  if (for_restore) {
    return await listRestoreBackups({ profilePath, projectId: project_id });
  }
  try {
    return await rusticBackupBrowser.listBackups({
      profilePath,
      projectId: project_id,
    });
  } catch (err) {
    if (isMissingRusticRepositoryError(err)) {
      return [];
    }
    throw err;
  }
}

export async function listProjectBackupIds(
  project_id: string,
): Promise<{ id: string; time: Date }[]> {
  return await listBackupIds({
    profilePath: await resolveRusticRepo(project_id),
    projectId: project_id,
    browse: async () => await getBackups({ project_id }),
  });
}

async function getBackupFiles({
  project_id,
  id,
  path,
}: {
  project_id: string;
  id: string;
  path?: string;
}): Promise<{ name: string; isDir: boolean; mtime: number; size: number }[]> {
  return await rusticBackupBrowser.listDirectory({
    profilePath: await resolveRusticRepo(project_id),
    projectId: project_id,
    id,
    path,
  });
}

async function findBackupFiles({
  project_id,
  glob,
  iglob,
  path,
  ids,
  preview,
  recursive,
}: {
  project_id: string;
  glob?: string[];
  iglob?: string[];
  path?: string;
  ids?: string[];
  preview?: boolean;
  recursive?: boolean;
}): Promise<BackupBrowserSearchResult[] | BackupBrowserSearchResponse> {
  const response = await rusticBackupBrowser.find({
    profilePath: await resolveRusticRepo(project_id),
    projectId: project_id,
    glob,
    iglob,
    path,
    ids,
    preview,
    recursive,
  });
  return preview ? response : response.results;
}

async function getBackupFileText({
  project_id,
  id,
  path: previewPath,
  max_bytes,
}: {
  project_id: string;
  id: string;
  path: string;
  max_bytes?: number;
}): Promise<{
  content: string;
  truncated: boolean;
  size: number;
  mtime: number;
}> {
  const cleanedPath = normalizePreviewPath(previewPath);
  const entry = await rusticBackupBrowser.getEntry({
    profilePath: await resolveRusticRepo(project_id),
    projectId: project_id,
    id,
    path: cleanedPath,
  });
  if (!entry) {
    throw new Error("backup file does not exist");
  }
  if (entry.isDir) {
    throw new Error("path is a directory");
  }
  const maxBytes = max_bytes ?? MAX_TEXT_PREVIEW_BYTES;
  await mkdir(backupIndexDir(project_id), { recursive: true });
  const tmpDir = await mkdtemp(join(backupIndexDir(project_id), "preview-"));
  try {
    const vol = await getVolumeForBackup(project_id);
    const previewFs = new SandboxedFilesystem(backupIndexDir(project_id), {
      host: vol.name,
      rusticRepo: vol.fs.rusticRepo,
    });
    const dest = path.relative(backupIndexDir(project_id), tmpDir);
    await previewFs.rustic(["restore", `${id}:${cleanedPath}`, dest], {
      timeout: 5 * 60 * 1000,
    });
    const restoredPath = join(tmpDir, cleanedPath);
    if (!isSubPath(tmpDir, restoredPath)) {
      throw new Error("invalid restore path");
    }
    // Rustic restore of a single file writes it directly into the destination
    // directory (basename only), not the original path hierarchy.
    const previewPath = join(tmpDir, path.posix.basename(cleanedPath));
    if (!(await exists(previewPath))) {
      throw new Error("restored file not found");
    }
    return await readTextPreview({
      filePath: previewPath,
      size: entry.size,
      mtime: entry.mtime,
      maxBytes,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function getSnapshotFileText({
  project_id,
  snapshot,
  path: previewPath,
  max_bytes,
}: {
  project_id: string;
  snapshot: string;
  path: string;
  max_bytes?: number;
}): Promise<{
  content: string;
  truncated: boolean;
  size: number;
  mtime: number;
}> {
  // Snapshot previews are read directly from the filesystem path; keeping this
  // API ensures consistent size limits and binary detection.
  const cleanedPath = normalizePreviewPath(previewPath);
  const vol = await getVolume(project_id);
  const snapshotPath = vol.snapshots.path(snapshot, cleanedPath);
  const absPath = await vol.fs.safeAbsPath(snapshotPath);
  const maxBytes = max_bytes ?? MAX_TEXT_PREVIEW_BYTES;
  return await readTextPreview({ filePath: absPath, maxBytes });
}

export async function artifactCatalogFilesystem(project_id: string) {
  // Catalog reconciliation must not provision storage or turn an unavailable
  // project volume into an empty source snapshot.
  await getVolume(project_id);
  return getProjectSandboxFilesystem(project_id);
}

export async function initFsServer({
  client,
  service = DEFAULT_FILE_SERVICE,
}: {
  client: ConatClient;
  service?: string;
}) {
  logger.debug("initFsServer");
  return await fsServer({
    service,
    client,
    fs: async (subject?: string) => {
      if (!subject) {
        throw Error("fsServer requires subject");
      }
      const project_id = projectIdFromSubject(subject);
      const { path } = await getResidentOrEnsureVolume(project_id);
      return withArtifactCatalog(
        createProjectSandboxFilesystem({
          project_id,
          home: path,
          rootfs: getRootfsMountpoint(project_id),
          scratch: getScratchMountpoint(project_id),
          sharedScratch: getSharedScratchMountpoint(),
          deleteSnapshot: async (name: string) =>
            await deleteSnapshot({ project_id, name }),
        }),
        project_id,
      );
    },
    onMutation: ({ subject, op }) => {
      const project_id = projectIdFromSubject(subject);
      void touchProjectLastEdited(project_id, `fs:${op}`);
    },
    jupyter: {
      importIpynb: async ({ subject, ipynb }) =>
        await importJupyterIpynb({
          project_id: projectIdFromSubject(subject),
          ipynb,
        }),
      saveIpynb: async ({ subject, path, ipynb, fs, condition }) =>
        await saveJupyterIpynb({
          project_id: projectIdFromSubject(subject),
          path,
          ipynb,
          fs,
          condition,
        }),
    },
    board: boardHandlers({
      client,
      projectIdOf: projectIdFromSubject,
    }),
  });
}

const fileDownloadReadServers = new Map<string, Promise<void>>();

function viewerFileDownloadReadServiceName({
  account_id,
}: {
  account_id: string;
}) {
  return `${PROJECT_HOST_FILE_DOWNLOAD_READ_SERVICE}-viewer-account-${account_id}`;
}

function shareFileDownloadReadServiceName({
  share_id,
  account_id,
}: {
  share_id: string;
  account_id: string;
}) {
  return `${PROJECT_HOST_FILE_DOWNLOAD_READ_SERVICE}-share-${share_id}-account-${account_id}`;
}

async function createProjectFilesystem(project_id: string) {
  const { path: home } = await getResidentOrEnsureVolume(project_id);
  return createProjectSandboxFilesystem({
    project_id,
    home,
    rootfs: getRootfsMountpoint(project_id),
    scratch: getScratchMountpoint(project_id),
    sharedScratch: getSharedScratchMountpoint(),
    deleteSnapshot: async (name: string) =>
      await deleteSnapshot({ project_id, name }),
  });
}

// For content links (content-origin.ts): whether path, with symlinks
// resolved, is dir or inside it (dir resolved the same way).
export const projectRealPathWithinDir = createContentPathChecker({
  createFs: createProjectFilesystem,
});

export async function ensureFileDownloadReadServer({
  client,
  project_id,
}: {
  client: ConatClient;
  project_id: string;
}) {
  let server = fileDownloadReadServers.get(project_id);
  if (server == null) {
    server = createReadServer({
      client,
      project_id,
      name: PROJECT_HOST_FILE_DOWNLOAD_READ_SERVICE,
      createReadStream: async (containerPath: string, opts?: any) => {
        const fs = await createProjectFilesystem(project_id);
        return await fs.createReadStream(containerPath, opts);
      },
    })
      .then(() => undefined)
      .catch((err) => {
        fileDownloadReadServers.delete(project_id);
        throw err;
      });
    fileDownloadReadServers.set(project_id, server);
  }
  await server;
}

export async function ensureViewerFileDownloadReadServer({
  client,
  project_id,
  account_id,
}: {
  client: ConatClient;
  project_id: string;
  account_id: string;
}): Promise<{ readServiceName: string; statSubject: string }> {
  const readServiceName = viewerFileDownloadReadServiceName({ account_id });
  const statSubject = viewerFsSubject({ project_id, account_id });
  const key = `${project_id}:viewer:${account_id}`;
  let server = fileDownloadReadServers.get(key);
  if (server == null) {
    server = createReadServer({
      client,
      project_id,
      name: readServiceName,
      createReadStream: async (containerPath: string, opts?: any) => {
        const projectFs = await createProjectFilesystem(project_id);
        const readPolicy = await getViewerReadPolicy({
          project_id,
          account_id,
        });
        return await projectFs.createAuthorizedReadStream(
          containerPath,
          opts,
          async (canonicalIdentity) => {
            assertViewerCanonicalPathAllowed({
              canonicalIdentity,
              readPolicy,
              path: containerPath,
            });
          },
        );
      },
    })
      .then(() => undefined)
      .catch((err) => {
        fileDownloadReadServers.delete(key);
        throw err;
      });
    fileDownloadReadServers.set(key, server);
  }
  await server;
  return { readServiceName, statSubject };
}

export async function ensureShareFileDownloadReadServer({
  client,
  project_id,
  share_id,
  account_id,
}: {
  client: ConatClient;
  project_id: string;
  share_id: string;
  account_id: string;
}): Promise<{ readServiceName: string; statSubject: string }> {
  const readServiceName = shareFileDownloadReadServiceName({
    share_id,
    account_id,
  });
  const statSubject = shareFsSubject({ project_id, share_id, account_id });
  const key = `${project_id}:share:${share_id}:${account_id}`;
  let server = fileDownloadReadServers.get(key);
  if (server == null) {
    server = createReadServer({
      client,
      project_id,
      name: readServiceName,
      createReadStream: async (containerPath: string, opts?: any) => {
        const projectFs = await createProjectFilesystem(project_id);
        const readPolicy = await getShareReadPolicy({
          project_id,
          share_id,
          account_id,
        });
        return await projectFs.createAuthorizedReadStream(
          containerPath,
          opts,
          async (canonicalIdentity) => {
            assertViewerCanonicalPathAllowed({
              canonicalIdentity,
              readPolicy,
              path: containerPath,
            });
          },
        );
      },
    })
      .then(() => undefined)
      .catch((err) => {
        fileDownloadReadServers.delete(key);
        throw err;
      });
    fileDownloadReadServers.set(key, server);
  }
  await server;
  return { readServiceName, statSubject };
}

export const PROJECT_HOST_FILE_UPLOAD_WRITE_SERVICE = ":project-host";

const fileUploadWriteServers = new Map<string, Promise<void> | undefined>();

export async function ensureFileUploadWriteServer({
  client,
  project_id,
}: {
  client: ConatClient;
  project_id: string;
}) {
  let server = fileUploadWriteServers.get(project_id);
  if (server == null) {
    server = createWriteServer({
      client,
      project_id,
      name: PROJECT_HOST_FILE_UPLOAD_WRITE_SERVICE,
      createWriteStream: async (containerPath: string) => {
        const { path: home } = await getResidentOrEnsureVolume(project_id);
        const fs = createProjectSandboxFilesystem({
          project_id,
          home,
          rootfs: getRootfsMountpoint(project_id),
          scratch: getScratchMountpoint(project_id),
          sharedScratch: getSharedScratchMountpoint(),
          deleteSnapshot: async (name: string) =>
            await deleteSnapshot({ project_id, name }),
        });
        await fs.mkdir(dirname(containerPath), { recursive: true });
        return await fs.createWriteStream(containerPath);
      },
    })
      .then(() => undefined)
      .catch((err) => {
        fileUploadWriteServers.delete(project_id);
        throw err;
      });
    fileUploadWriteServers.set(project_id, server);
  }
  await server;
}

export async function initViewerFsServer({
  client,
  service = VIEWER_FILE_SERVICE,
}: {
  client: ConatClient;
  service?: string;
}) {
  logger.debug("initViewerFsServer");
  return await fsReadOnlyServer({
    service,
    client,
    fs: async (subject?: string) => {
      if (!subject) {
        throw Error("fsReadOnlyServer requires subject");
      }
      const { project_id, account_id } = viewerSubjectFromSubject(subject);
      const { path } = await getResidentOrEnsureVolume(project_id);
      const projectFs = createProjectSandboxFilesystem({
        project_id,
        home: path,
        rootfs: getRootfsMountpoint(project_id),
        scratch: getScratchMountpoint(project_id),
        sharedScratch: getSharedScratchMountpoint(),
        deleteSnapshot: async (name: string) =>
          await deleteSnapshot({ project_id, name }),
      });
      return createViewerReadOnlyFilesystem({
        fs: projectFs,
        readPolicy: await getViewerReadPolicy({ project_id, account_id }),
      });
    },
  });
}

export async function initApiKeyViewerFsServer({
  client,
}: {
  client: ConatClient;
}) {
  return await fsReadOnlyServer({
    service: API_KEY_VIEWER_FILE_SERVICE,
    client,
    cacheTtlMs: 25_000,
    fs: async (subject?: string) => {
      const binding = subject ? parseApiKeyViewerFsSubject(subject) : undefined;
      if (!binding)
        throw new Error("invalid API key viewer filesystem subject");
      const master = getMasterConatClient();
      if (!master) throw new Error("project-host authority is unavailable");
      const readPolicy = await callHub({
        client: master,
        host_id: requireHostId(),
        name: "apiKeys.getViewerReadPolicy",
        args: [binding],
        timeout: 5_000,
      });
      const { path } = await getResidentOrEnsureVolume(binding.project_id);
      const projectFs = createProjectSandboxFilesystem({
        project_id: binding.project_id,
        home: path,
        rootfs: getRootfsMountpoint(binding.project_id),
        scratch: getScratchMountpoint(binding.project_id),
        sharedScratch: getSharedScratchMountpoint(),
        deleteSnapshot: async (name: string) =>
          await deleteSnapshot({ project_id: binding.project_id, name }),
      });
      return createViewerReadOnlyFilesystem({
        fs: projectFs,
        readPolicy,
      });
    },
  });
}

export async function initShareFsServer({
  client,
  service = SHARE_FILE_SERVICE,
}: {
  client: ConatClient;
  service?: string;
}) {
  logger.debug("initShareFsServer");
  return await fsReadOnlyServer({
    service,
    client,
    fs: async (subject?: string) => {
      if (!subject) {
        throw Error("fsReadOnlyServer requires subject");
      }
      const { project_id, share_id, account_id } =
        shareSubjectFromSubject(subject);
      const { path } = await getResidentOrEnsureVolume(project_id);
      const projectFs = createProjectSandboxFilesystem({
        project_id,
        home: path,
        rootfs: getRootfsMountpoint(project_id),
        scratch: getScratchMountpoint(project_id),
        sharedScratch: getSharedScratchMountpoint(),
        deleteSnapshot: async (name: string) =>
          await deleteSnapshot({ project_id, name }),
      });
      return createViewerReadOnlyFilesystem({
        fs: projectFs,
        readPolicy: await getShareReadPolicy({
          project_id,
          share_id,
          account_id,
        }),
      });
    },
  });
}

function invalidateProjectFsServer(project_id: string): void {
  servers?.file?.invalidateSubject?.(fsSubject({ project_id }));
  servers?.viewerFile?.invalidateAll?.();
  servers?.apiKeyViewerFile?.invalidateAll?.();
  servers?.shareFile?.invalidateAll?.();
}

let servers: null | {
  ssh: any;
  file: any;
  viewerFile: any;
  apiKeyViewerFile: any;
  shareFile: any;
} = null;

export async function initFileServer({
  client,
  enableSsh = process.env.COCALC_SSH_SERVER_COUNT !== "0",
}: {
  client: ConatClient;
  enableSsh?: boolean;
}) {
  logger.debug("initFileServer", { enableSsh });
  setPersistFenceClient(client);
  if (servers != null) {
    logger.debug("initFileServer: already initialized");

    return servers;
  }

  // The BEES gate keeps BEES frozen while projects start or stop; it checks
  // every second, so it reads the live count, not the 5 s admission sample.
  const beesLifecycleActive = () => lifecycleActiveNow() > 0;
  if (fs == null) {
    if (fileServerMountpoint) {
      const resolvedRusticRepo = await resolveRusticRepo();
      logger.debug("initFileServer: initializing fs mountpoint", {
        fileServerMountpoint,
        resolvedRusticRepo,
      });
      fs = await filesystem({
        mount: fileServerMountpoint,
        rustic: resolvedRusticRepo,
        withTemporaryQuotaOverride: withManagedTemporaryQuotaOverride,
        beesLifecycleActive,
      });
    } else {
      const imageDir = join(data, "btrfs", "image");
      const mountPoint = join(data, "btrfs", "mnt");
      const resolvedRusticRepo = await resolveRusticRepo();
      logger.debug("initFileServer: initializing fs mountpoint", {
        mountPoint,
        resolvedRusticRepo,
      });
      if (!(await exists(imageDir))) {
        await mkdir(imageDir, { recursive: true });
      }
      if (!(await exists(mountPoint))) {
        await mkdir(mountPoint, { recursive: true });
      }
      fs = await filesystem({
        image: join(imageDir, "btrfs.img"),
        size: "25G",
        mount: mountPoint,
        rustic: resolvedRusticRepo,
        withTemporaryQuotaOverride: withManagedTemporaryQuotaOverride,
        beesLifecycleActive,
      });
    }
  }

  // Before serving, so no restore or copy runs (persist-volume.ts).
  await deleteOrphanedPersistVolumes().catch((err) => {
    logger.warn("unable to look for orphaned persist volumes", {
      err: `${err}`,
    });
  });
  // what deleted projects left (project-quota-group.ts)
  await deleteEmptyQuotaGroups({ mount: fs.opts.mount }).catch((err) => {
    logger.warn("unable to look for empty project quota groups", {
      err: `${err}`,
    });
  });
  // Snapshots and backups of a project's home carry its edit history
  // (persist-volume.ts).
  setSnapshotPreparer({
    appliesTo: snapshotNeedsPersistVolume,
    capture: capturePersistVolume,
  });

  const quotaRuntime = fs.getQuotaRuntime();
  const filesystemQuotaState = reconcileProjectFilesystemQuotaState({
    mountpoint: fs.opts.mount,
    filesystem_uuid: quotaRuntime.filesystem_uuid,
    // with how quotas are laid out: a new layout starts a new quota epoch, so
    // every project's quota is applied again (once), e.g., to put existing
    // projects in their quota groups once the host's root helper allows them
    quota_mode:
      quotaRuntime.status.enabled &&
      (await projectQuotaGroupsPermitted(fs.opts.mount))
        ? `${quotaRuntime.status.mode}/${PROJECT_QUOTA_LAYOUT}`
        : quotaRuntime.status.mode,
    quota_mode_reconciled: quotaRuntime.reconciled,
  });
  logger.info("initialized durable project filesystem quota state", {
    mountpoint: filesystemQuotaState.mountpoint,
    filesystem_uuid: filesystemQuotaState.filesystem_uuid,
    quota_mode: filesystemQuotaState.quota_mode,
    quota_epoch: filesystemQuotaState.quota_epoch,
    quota_mode_reconciled: quotaRuntime.reconciled,
  });
  const overrideRecovery =
    await projectVolumeQuotaManager.recoverUnreleasedOverrides({
      reason: "restart",
      limit: 4096,
    });
  if (
    overrideRecovery.released > 0 ||
    overrideRecovery.errors > 0 ||
    overrideRecovery.remaining > 0
  ) {
    logger.warn("recovered temporary project volume quota overrides", {
      ...overrideRecovery,
    });
  }
  startProjectQuotaOverrideScavenger();

  logger.debug("initFileServer: create conat server");

  try {
    await cleanupRestoreStaging();
  } catch (err) {
    logger.warn("restore staging cleanup failed", { err: `${err}` });
  }

  const file = await createFileServer({
    client,
    mount: reuseInFlight(mount),
    ensureVolume: reuseInFlight(async ({ project_id, scratch }) => {
      await ensureVolume(project_id, scratch);
    }),
    resetScratchVolume: reuseInFlight(async ({ project_id }) => {
      await resetScratchVolume(project_id);
    }),
    clone,
    getUsage: reuseInFlight(getUsage),
    getQuota: reuseInFlight(getQuota),
    setQuota,
    persistStorageList: async ({ project_id, limit }) =>
      await listPersistStorage({ project_id, limit }),
    persistStorageApply: async ({ project_id, actions }) =>
      await applyPersistStorage({ project_id, actions }),
    cp,
    getCopyCapabilities: async () => ({ exact_replace: true }),
    flushJupyterNotebooksToDisk: reuseInFlight((opts) =>
      flushJupyterNotebooksToDisk({ client, ...opts }),
    ),
    createPathCopyArchive: reuseInFlight(createPathCopyArchive),
    applyPathCopyArchive: reuseInFlight(applyPathCopyArchive),
    // backups
    createBackup: reuseInFlight(createBackup),
    getOversizedFiles,
    backupProjectToExternalRepository: reuseInFlight(
      backupProjectToExternalRepository,
    ),
    restoreBackup: reuseInFlight(restoreBackup),
    restoreProjectArchive: reuseInFlight(
      legacyProjectArchiveHandlers.restoreProjectArchive,
    ),
    prepareLegacyProjectArchiveRemediation: reuseInFlight(
      legacyProjectArchiveHandlers.prepareLegacyProjectArchiveRemediation,
    ),
    applyLegacyProjectArchiveRemediation: reuseInFlight(
      legacyProjectArchiveHandlers.applyLegacyProjectArchiveRemediation,
    ),
    beginRestoreStaging,
    ensureRestoreStaging,
    finalizeRestoreStaging,
    releaseRestoreStaging,
    cleanupRestoreStaging,
    deleteBackup: reuseInFlight(deleteBackup),
    updateBackups: reuseInFlight(updateBackups),
    getBackups: reuseInFlight(getBackups),
    getBackupFiles: reuseInFlight(getBackupFiles),
    findBackupFiles: reuseInFlight(findBackupFiles),
    getBackupFileText: reuseInFlight(getBackupFileText),
    getDirectorySummary: reuseInFlight(getDirectorySummary),
    // snapshots
    createSnapshot,
    deleteSnapshot,
    pruneSnapshotPath,
    updateSnapshots,
    allSnapshotUsage,
    getSnapshotFileText: reuseInFlight(getSnapshotFileText),
    restoreSnapshot: reuseInFlight(restoreSnapshot),
    checkSnapshotRestore: async ({ project_id, mode = "both" }) =>
      assertHomeSnapshotRestoreAllowed({ project_id, mode }),
    publishRootfsImage: reuseInFlight(publishRootfsImage),
    uploadRootfsReleaseArtifact: reuseInFlight(uploadRootfsReleaseArtifact),
  });
  const viewerFile = await initViewerFsServer({ client });
  const apiKeyViewerFile = await initApiKeyViewerFsServer({ client });
  const shareFile = await initShareFsServer({ client });
  logger.debug("initFileServer: fs successfully initialized");
  startProjectQuotaRepairMonitor();

  // Expose fast in-host file I/O for ACP/container executor when running
  // inside project-host. The detached ACP worker also calls this directly so
  // file reads/writes keep working while the main project-host process is
  // restarting.
  configureProjectHostAcpContainerFileIO();

  let ssh: any = { close: () => {}, projectProxyHandlers: [] };
  if (enableSsh) {
    logger.debug("initFileServer: configure ssh proxy");

    logger.debug("initFileServer: get host id...");
    const hostId = requireHostId();
    logger.debug("initFileServer: hostId", hostId);
    // sshpiperd must use the stable per-host keypair persisted in sqlite.
    const sshpiperdKey = ensureSshpiperdKey(hostId);
    logger.debug("initFileServer: got key");
    const hostKeyPath = join(secrets, "sshpiperd", "host_key");
    logger.debug("initFileServer: create", dirname(hostKeyPath));
    await mkdir(dirname(hostKeyPath), { recursive: true });
    logger.debug("initFileServer: create", hostKeyPath);
    await writeFile(hostKeyPath, sshpiperdKey.privateKey, { mode: 0o600 });
    await chmod(hostKeyPath, 0o600);
    logger.debug("initFileServer: ssh configured");
    const getSshdPort = async (
      target: SshTarget,
      { account_id, allowWake }: { account_id?: string; allowWake: boolean },
    ): Promise<number | null> => {
      const existingPort = normalizePositivePort(
        getProject(target.project_id)?.ssh_port,
      );
      if (existingPort != null) {
        return existingPort;
      }
      // Project-local authorized_keys have no account identity, so they must
      // not wake stopped projects and bypass ban/runtime-slot admission.
      if (!allowWake || !account_id) {
        return null;
      }
      return await ensureProjectSshWake({
        account_id,
        project_id: target.project_id,
      });
    };

    const getSshUser = async (): Promise<string> =>
      `${process.env.COCALC_LAUNCHPAD_SSHD_USER ?? process.env.COCALC_RUNTIME_USER ?? DEFAULT_PROJECT_RUNTIME_USER}`.trim() ||
      DEFAULT_PROJECT_RUNTIME_USER;
    const checkManagedSshAllowed = async ({
      project_id,
      account_id,
    }: {
      project_id: string;
      account_id?: string;
    }) => {
      const policy = await hubApi.system.getManagedProjectEgressPolicy({
        account_id,
        project_id,
        category: "ssh",
      });
      if (policy.allowed) {
        return { allowed: true as const };
      }
      return {
        allowed: false as const,
        message: formatManagedEgressBlockedMessage({
          category: policy.category ?? "",
          policy,
          blocked: "New SSH traffic is blocked.",
        }),
      };
    };
    const recordManagedSshEgress = async ({
      project_id,
      account_id,
      remote_addr,
      bytes,
      partial,
    }: {
      project_id: string;
      account_id?: string;
      remote_addr: string;
      bytes: number;
      partial: boolean;
    }) => {
      if (!(bytes > 0)) return;
      await hubApi.system.recordManagedProjectEgress({
        account_id,
        project_id,
        category: "ssh",
        bytes,
        metadata: {
          remote_addr,
          partial,
        },
      });
    };
    const authorizePublicKey = async ({
      target,
      public_key,
      remote_addr,
    }: {
      target: SshTarget;
      public_key: Uint8Array;
      remote_addr: string;
    }) => {
      const project_id = target.project_id;
      const row = getProject(project_id);
      if (!row) {
        throw new Error(`project ${project_id} is not available`);
      }
      const ssh_user = await getSshUser();
      const fingerprints = sshPublicKeyCandidateFingerprints(public_key);
      const managedKeys = `${row.authorized_keys ?? ""}`.trim();
      const managedFingerprint = managedKeys
        ? matchingAuthorizedKeyFingerprint(managedKeys, fingerprints)
        : undefined;
      if (managedFingerprint) {
        let account_id: string;
        try {
          account_id = await requireManagedSshKeyAccount({
            project_id,
            fingerprint: managedFingerprint,
            resolveAccount: hubApi.system.resolveManagedProjectSshKeyAccount,
          });
        } catch (err) {
          logger.warn("failed to resolve managed ssh key account", {
            project_id,
            remote_addr,
            fingerprints,
            err: `${err}`,
          });
          throw err;
        }
        const allowed = await checkManagedSshAllowed({
          project_id,
          account_id,
        });
        if (!allowed.allowed) {
          throw new Error(allowed.message);
        }
        const port = await getSshdPort(target, {
          account_id,
          allowWake: true,
        });
        if (!port) {
          throw new Error(
            `project ${project_id} is not accepting ssh connections`,
          );
        }
        return {
          project_id,
          account_id,
          ssh_user,
          port,
        };
      }

      let userAuthorizedKeys = "";
      try {
        const { path } = await mount({ project_id });
        userAuthorizedKeys = await readFile(
          join(path, ".ssh", "authorized_keys"),
          "utf8",
        );
      } catch (err) {
        logger.debug("failed to read user ssh authorized_keys", {
          project_id,
          remote_addr,
          err: `${err}`,
        });
      }
      if (
        userAuthorizedKeys &&
        authorizedKeysContainAnyFingerprint(userAuthorizedKeys, fingerprints)
      ) {
        const allowed = await checkManagedSshAllowed({ project_id });
        if (!allowed.allowed) {
          throw new Error(allowed.message);
        }
        const port = await getSshdPort(target, { allowWake: false });
        if (!port) {
          throw new Error(
            "project-local ssh keys are authorized only after the project is already running",
          );
        }
        return {
          project_id,
          ssh_user,
          port,
        };
      }

      logger.warn("ssh public key is not authorized for project", {
        project_id,
        remote_addr,
        fingerprints,
        public_key_bytes: public_key.length,
        managed_keys_bytes: managedKeys.length,
        user_authorized_keys_bytes: userAuthorizedKeys.length,
      });
      throw new Error("ssh public key is not authorized for this project");
    };

    logger.debug("initFileServer: start ssh server");

    ssh = await initSshServer({
      proxyHandlers: true,
      authorizePublicKey,
      checkManagedSshAllowed,
      recordManagedSshEgress,
      noteManagedSshBoundaryBytes: ({ project_id, bytes }) => {
        if (!(bytes > 0)) return;
        managedProjectEgressResidualTracker.noteBoundaryClassifiedBytes({
          project_id,
          category: "ssh",
          bytes,
        });
      },
      hostKeyPath,
    });
  }

  logger.debug("initFileServer: success");

  servers = { file, ssh, viewerFile, apiKeyViewerFile, shareFile };
  return servers;
}

// Update the managed authorized_keys file for a project. This is used when the
// master pushes refreshed SSH keys; it does not touch the user's ~/.ssh/authorized_keys.
export async function writeManagedAuthorizedKeys(
  project_id: string,
  keys?: string,
): Promise<void> {
  let vol;
  try {
    vol = await getVolume(project_id);
  } catch (err) {
    logger.debug("writeManagedAuthorizedKeys: missing volume", {
      project_id,
      err: `${err}`,
    });
    return;
  }
  await writeManagedAuthorizedKeysFile(vol.path, keys);
}

export function closeFileServer() {
  if (servers == null) {
    return;
  }
  const { file, ssh, viewerFile, apiKeyViewerFile, shareFile } = servers;
  servers = null;
  file.close();
  viewerFile.close();
  apiKeyViewerFile.close();
  shareFile.close();
  void ssh.close?.();
}

let cachedClient: null | Fileserver = null;
export function fileServerClient(
  client: ConatClient,
  timeout?: number,
): Fileserver {
  if (timeout != null) {
    return createFileClient({ client, timeout });
  }
  cachedClient ??= createFileClient({ client });
  return cachedClient!;
}

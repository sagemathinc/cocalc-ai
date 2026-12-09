import { randomUUID } from "node:crypto";
import path from "node:path";
import { conat } from "@cocalc/backend/conat";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  type CollaborativeNotebookSourceVersion,
  type Fileserver,
  type PathCopyArchiveDestination,
  type PathCopyArchiveRoot,
} from "@cocalc/conat/files/file-server";
import { type CopyOptions } from "@cocalc/conat/files/fs";
import type { FilesystemClient } from "@cocalc/conat/files/fs";
import { getExplicitProjectRoutedClient } from "@cocalc/server/conat/route-client";
import { createBackup as createBackupLro } from "@cocalc/server/conat/api/project-backups";
import { assertOversizedFilesAllowed } from "@cocalc/server/projects/oversized-files";
import { getProjectFileServerClient } from "@cocalc/server/conat/file-server-client";
import { waitForDurableLroCompletion } from "@cocalc/server/lro/wait";
import { getLro } from "@cocalc/server/lro/lro-db";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { BACKUP_LRO_KIND } from "./backup-lro";
import { getRoutedHostControlClient } from "@cocalc/server/project-host/client";
import {
  CopySnapshotUnavailableError,
  insertCopyRowIfMissing,
  releaseCreatedCopySnapshot,
  upsertCopyRow,
} from "./copy-db";
import { projectRuntimeHomeRelativePath } from "@cocalc/util/project-runtime";
import {
  normalizeProjectViewerPolicyPath,
  viewerReadPolicyAllowsPath,
  type ProjectViewerReadPolicy,
} from "@cocalc/util/project-access";

const logger = getLogger("server:projects:copy");

const COPY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COPY_FILES_TIMEOUT_MS = 30 * 60 * 1000;
const FAST_PATH_LIMIT_PREFIX = "PATH_COPY_ARCHIVE_LIMIT:";
const FAST_PATH_DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const FAST_PATH_DEFAULT_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const FAST_PATH_DEFAULT_MAX_FILES = 20_000;

type CopyStep = {
  step: string;
  message?: string;
  detail?: any;
};

type CopyProgress = (update: CopyStep) => void;

type CopySource = {
  project_id: string;
  path: string | string[];
  base_path?: string;
};
type CopyDest = { project_id: string; path: string };
type CopyDestWithHost = CopyDest & { host_id: string };
type QueueMode = "upsert" | "insert";
type SourcePlan = {
  srcPath: string;
  backupSrcPath: string;
  relativePath?: string;
};
type ArchiveRootPlan = SourcePlan & {
  archivePath: string;
};

export const COPY_CANCELED_CODE = "copy-canceled";

function copyCanceledError(): Error {
  const err = new Error("copy canceled");
  // @ts-ignore
  err.code = COPY_CANCELED_CODE;
  return err;
}

function report(progress: CopyProgress | undefined, update: CopyStep) {
  progress?.(update);
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = Number.parseInt(`${process.env[name] ?? ""}`, 10);
  if (Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

// Each remote step has its own deadline, so one RPC that never answers (e.g. a
// host this hub cannot currently reach) fails that step quickly instead of
// holding the whole operation for COPY_FILES_TIMEOUT_MS.
const COPY_STEP_DEFAULT_TIMEOUT_MS = {
  probe: 30_000,
  flush: 10 * 60_000,
  archive: 10 * 60_000,
  // Base for one host's apply call; see copyApplyTimeout. It covers the
  // host's two one-time phases before any destination (archive listing
  // validation, then extraction), each bounded by the project-host's
  // PATH_COPY_ARCHIVE_TIMEOUT_MS (5 minutes).
  apply: 10 * 60_000,
} as const;
const COPY_APPLY_PER_DEST_DEFAULT_TIMEOUT_MS = 60_000;

type CopyRemoteStep = keyof typeof COPY_STEP_DEFAULT_TIMEOUT_MS;

export function copyStepTimeout(
  step: CopyRemoteStep,
  timeout_ms: number,
): number {
  const stepTimeout = positiveIntegerEnv(
    `COCALC_COPY_${step.toUpperCase()}_TIMEOUT_MS`,
    COPY_STEP_DEFAULT_TIMEOUT_MS[step],
  );
  return timeout_ms > 0 ? Math.min(stepTimeout, timeout_ms) : stepTimeout;
}

// A host applies the archive to all of its destinations sequentially in one
// call, so a class with many students on one host needs proportionally more
// time. Timing out early would report failure while the host keeps writing.
export function copyApplyTimeout(destinations: number, timeout_ms: number) {
  const perDest = positiveIntegerEnv(
    "COCALC_COPY_APPLY_PER_DEST_TIMEOUT_MS",
    COPY_APPLY_PER_DEST_DEFAULT_TIMEOUT_MS,
  );
  return Math.min(
    copyStepTimeout("apply", 0) + perDest * Math.max(1, destinations),
    timeout_ms > 0 ? timeout_ms : Infinity,
  );
}

// Name the step and host in the error: it is what ends up in the operation's
// error column, which is often the only record of why a copy failed.
async function runCopyStep<T>(
  {
    step,
    host_id,
    project_id,
  }: { step: CopyRemoteStep; host_id?: string; project_id: string },
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await fn();
  } catch (err) {
    const elapsed_s = Math.round((Date.now() - start) / 1000);
    logger.warn("copy step failed", {
      step,
      host_id,
      project_id,
      elapsed_s,
      err: `${err}`,
    });
    const where = host_id ? ` on host ${host_id}` : "";
    const wrapped = new Error(
      `copy ${step}${where} for project ${project_id} failed after ${elapsed_s}s: ${
        (err as any)?.message ?? err
      }`,
    );
    if ((err as any)?.code != null) {
      (wrapped as any).code = (err as any).code;
    }
    throw wrapped;
  }
}

// A copy's backups never share an operation with another backup of the
// project (a user's, a move's, ...): such a backup is not the copy's to
// delete.  A retry of the same copy may join its own backup.
export function copyBackupDedupeKey({
  project_id,
  op_id,
}: {
  project_id: string;
  op_id?: string;
}): string {
  return `${BACKUP_LRO_KIND}:copy:${project_id}:${op_id ?? randomUUID()}`;
}

async function createBackupAndWait({
  account_id,
  project_id,
  tags,
  skip_collab_check,
  op_id,
}: {
  account_id: string;
  project_id: string;
  tags?: string[];
  skip_collab_check?: boolean;
  op_id?: string;
}): Promise<{ id: string; time?: string; created: boolean }> {
  const dedupe_key = copyBackupDedupeKey({ project_id, op_id });
  const op = await createBackupLro(
    { account_id, project_id, tags },
    { skip_collab_check, skip_rootfs_portability_check: true, dedupe_key },
  );
  const summary = await waitForDurableLroCompletion({
    op_id: op.op_id,
    scope_type: op.scope_type,
    scope_id: op.scope_id,
    client: conat(),
    timeout_ms: COPY_FILES_TIMEOUT_MS,
  });
  if (summary.status !== "succeeded") {
    const reason = summary.error ?? summary.status;
    throw new Error(`backup failed: ${reason}`);
  }
  const result = summary.result ?? {};
  const id = result.id ?? result.backup_id;
  if (!id) {
    throw new Error("backup completed without snapshot id");
  }
  // The copy owns the backup only if it ran as this copy's own operation, on
  // this bay: another bay runs the backup itself and may share it.  The bay
  // is the one createBackup routed this backup to, as recorded in its op.
  const lro = await getLro(op.op_id).catch(() => undefined);
  const created =
    lro?.dedupe_key === dedupe_key &&
    lro?.input?.owning_bay_id === getConfiguredBayId();
  return { id, time: result.time ?? result.backup_time, created };
}

function normalizeCopyPath(raw: string, label: string): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (path.posix.isAbsolute(trimmed)) {
    return path.posix.normalize(trimmed);
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === "." || normalized === "") return "";
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`${label} must not escape project root`);
  }
  return normalized;
}

function normalizeDestPath(raw: string, label: string): string {
  const normalized = normalizeCopyPath(raw, label);
  const homeRelative = projectRuntimeHomeRelativePath(normalized);
  if (homeRelative != null) {
    return homeRelative;
  }
  return normalized;
}

function normalizeSrcPaths(src: CopySource): string[] {
  const raw = Array.isArray(src.path) ? src.path : [src.path];
  if (!raw.length) {
    throw new Error("src.path must not be empty");
  }
  const normalized = raw.map((p, idx) =>
    normalizeCopyPath(p, `src.path[${idx}]`),
  );
  return normalized;
}

function canonicalRelativeAnchor(raw: string): string {
  if (raw === "/") return "/";
  return raw.replace(/\/+$/, "");
}

function relativePathUnderBase({
  basePath,
  srcPath,
}: {
  basePath: string;
  srcPath: string;
}): string {
  const base = canonicalRelativeAnchor(basePath);
  const source = canonicalRelativeAnchor(srcPath);
  const relative = base
    ? path.posix.relative(base, source)
    : source.replace(/^\/+/, "");
  if (!relative || relative === ".") {
    throw new Error("src.path must be inside src.base_path, not equal to it");
  }
  if (relative === ".." || relative.startsWith("../")) {
    throw new Error("src.path must be inside src.base_path");
  }
  if (path.posix.isAbsolute(relative)) {
    throw new Error("src.path must use the same path form as src.base_path");
  }
  return normalizeCopyPath(relative, "src.path relative to src.base_path");
}

function buildSourcePlans({
  srcPaths,
  backupSrcPaths,
  basePath,
}: {
  srcPaths: string[];
  backupSrcPaths: string[];
  basePath?: string;
}): SourcePlan[] {
  return srcPaths.map((srcPath, idx) => ({
    srcPath,
    backupSrcPath: backupSrcPaths[idx],
    ...(basePath != null
      ? { relativePath: relativePathUnderBase({ basePath, srcPath }) }
      : {}),
  }));
}

function viewerCopyDenied(path: string): NodeJS.ErrnoException {
  const err = new Error(
    `EACCES: permission denied by viewer read policy, copy '${path}'`,
  ) as NodeJS.ErrnoException;
  err.code = "EACCES";
  err.errno = -13;
  err.path = path;
  err.syscall = "copy";
  return err;
}

function ruleMayExcludeDescendant({
  rulePath,
  path: srcPath,
}: {
  rulePath: string;
  path: string;
}): boolean {
  const normalizedRulePath = normalizeProjectViewerPolicyPath(rulePath);
  if (normalizedRulePath == null) {
    return false;
  }
  if (normalizedRulePath === "" || srcPath === "") {
    return true;
  }
  const globIndexes = ["*", "?", "["]
    .map((char) => normalizedRulePath.indexOf(char))
    .filter((idx) => idx >= 0);
  if (globIndexes.length > 0) {
    const firstGlobIndex = Math.min(...globIndexes);
    const literalPrefix = normalizedRulePath
      .slice(0, firstGlobIndex)
      .replace(/\/+$/, "");
    return (
      literalPrefix === "" ||
      literalPrefix === srcPath ||
      literalPrefix.startsWith(`${srcPath}/`) ||
      srcPath.startsWith(`${literalPrefix}/`)
    );
  }
  return (
    normalizedRulePath === srcPath ||
    normalizedRulePath.startsWith(`${srcPath}/`)
  );
}

function hasNestedViewerPolicyExclusion({
  read_policy,
  path: srcPath,
}: {
  read_policy: ProjectViewerReadPolicy;
  path: string;
}): boolean {
  return read_policy.rules.some(
    (rule) =>
      rule?.action === "exclude" &&
      ruleMayExcludeDescendant({ rulePath: rule.path, path: srcPath }),
  );
}

function canTrustViewerPolicySubtree({
  read_policy,
  path: srcPath,
  options,
}: {
  read_policy: ProjectViewerReadPolicy;
  path: string;
  options?: CopyOptions;
}): boolean {
  if (options?.dereference) {
    return false;
  }
  if (hasNestedViewerPolicyExclusion({ read_policy, path: srcPath })) {
    return false;
  }
  const probe = srcPath ? `${srcPath}/.cocalc-copy-policy-probe` : ".";
  return viewerReadPolicyAllowsPath({ policy: read_policy, path: probe });
}

async function canonicalViewerCopyPath({
  fs,
  path: srcPath,
}: {
  fs: FilesystemClient;
  path: string;
}): Promise<string | undefined> {
  if (typeof fs.canonicalSyncIdentityPath !== "function") {
    throw new Error("project filesystem does not support canonical paths");
  }
  const canonicalIdentity = await fs.canonicalSyncIdentityPath(srcPath);
  const relativeHomePath = projectRuntimeHomeRelativePath(canonicalIdentity);
  if (canonicalIdentity.startsWith("/") && relativeHomePath == null) {
    return undefined;
  }
  return normalizeProjectViewerPolicyPath(
    relativeHomePath ?? canonicalIdentity,
  );
}

async function assertViewerCopyPathAllowed({
  fs,
  read_policy,
  path: srcPath,
}: {
  fs: FilesystemClient;
  read_policy: ProjectViewerReadPolicy;
  path: string;
}): Promise<void> {
  const canonical = await canonicalViewerCopyPath({ fs, path: srcPath });
  if (
    canonical == null ||
    !viewerReadPolicyAllowsPath({ policy: read_policy, path: canonical })
  ) {
    throw viewerCopyDenied(srcPath);
  }
}

export async function assertCopySourceAllowedByReadPolicy({
  fs,
  read_policy,
  src_paths,
  options,
}: {
  fs: FilesystemClient;
  read_policy: ProjectViewerReadPolicy;
  src_paths: string[];
  options?: CopyOptions;
}): Promise<void> {
  const seen = new Set<string>();
  const visit = async (srcPath: string) => {
    const canonical = await canonicalViewerCopyPath({ fs, path: srcPath });
    if (canonical == null) {
      await assertViewerCopyPathAllowed({ fs, read_policy, path: srcPath });
      return;
    }
    const key = `/${canonical}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    await assertViewerCopyPathAllowed({ fs, read_policy, path: srcPath });
    if (!options?.recursive) {
      return;
    }
    // A normal copy preserves symlinks, so policy validation must not follow
    // dangling links. Dereferencing copies do traverse the target and must
    // validate its descendants.
    const stat = options?.dereference
      ? await fs.stat(srcPath)
      : await fs.lstat(srcPath);
    if (!stat.isDirectory()) {
      return;
    }
    if (
      canTrustViewerPolicySubtree({
        read_policy,
        path: canonical,
        options,
      })
    ) {
      return;
    }
    const entries = (await fs.readdir(srcPath, {
      withFileTypes: true,
    })) as any[];
    for (const entry of entries) {
      await visit(path.posix.join(srcPath, entry.name));
    }
  };
  for (const srcPath of src_paths) {
    await visit(srcPath);
  }
}

function normalizeHomePath(raw?: string): string | undefined {
  if (!raw) return;
  const normalized = normalizeCopyPath(raw, "src_home");
  if (!path.posix.isAbsolute(normalized)) {
    throw new Error("src_home must be an absolute path");
  }
  if (normalized === "/") return normalized;
  return normalized.replace(/\/+$/, "");
}

function normalizeBackupPath({
  raw,
  label,
  src_home,
}: {
  raw: string;
  label: string;
  src_home?: string;
}): string {
  const normalized = normalizeCopyPath(raw, label);
  if (!normalized) return "";
  if (src_home) {
    if (src_home === "/") {
      return normalized.replace(/^\/+/, "");
    }
    if (normalized === src_home) return "";
    if (normalized.startsWith(`${src_home}/`)) {
      return normalized.slice(src_home.length + 1);
    }
  }
  const homeRelative = projectRuntimeHomeRelativePath(normalized);
  if (homeRelative != null) {
    return homeRelative;
  }
  if (normalized === "/root") return "";
  if (normalized.startsWith("/root/")) {
    return normalized.slice("/root/".length);
  }
  if (path.posix.isAbsolute(normalized)) {
    return normalized.replace(/^\/+/, "");
  }
  return normalized;
}

function isProjectRootCopyDest(destPath: string): boolean {
  const canonical =
    destPath === "/"
      ? "/"
      : destPath.replace(/\/+$/, "") || (destPath.startsWith("/") ? "/" : "");
  return canonical === "" || canonical === "/" || canonical === "/root";
}

function resolveRemoteSingleDestPath({
  srcPath,
  destPath,
}: {
  srcPath: string;
  destPath: string;
}): string {
  if (!srcPath || !isProjectRootCopyDest(destPath)) {
    return destPath;
  }
  return normalizeCopyPath(path.posix.basename(srcPath), "dest.path");
}

function normalizeArchivePathForFastCopy(raw: string): string | undefined {
  const normalized = normalizeCopyPath(raw, "archive path");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    path.posix.isAbsolute(normalized) ||
    normalized === ".snapshots" ||
    normalized.startsWith(".snapshots/")
  ) {
    return;
  }
  return normalized;
}

function buildArchiveRootPlans(
  sourcePlans: SourcePlan[],
): ArchiveRootPlan[] | undefined {
  const seen = new Set<string>();
  const plans: ArchiveRootPlan[] = [];
  for (const sourcePlan of sourcePlans) {
    const archivePath = normalizeArchivePathForFastCopy(
      sourcePlan.relativePath ?? path.posix.basename(sourcePlan.backupSrcPath),
    );
    const sourcePath = normalizeArchivePathForFastCopy(
      sourcePlan.backupSrcPath,
    );
    if (!archivePath || !sourcePath || seen.has(archivePath)) {
      return;
    }
    seen.add(archivePath);
    plans.push({ ...sourcePlan, archivePath });
  }
  return plans;
}

function fastCopyLimits() {
  return {
    max_archive_bytes: positiveIntegerEnv(
      "COCALC_COPY_FAST_PATH_MAX_ARCHIVE_BYTES",
      FAST_PATH_DEFAULT_MAX_ARCHIVE_BYTES,
    ),
    max_uncompressed_bytes: positiveIntegerEnv(
      "COCALC_COPY_FAST_PATH_MAX_UNCOMPRESSED_BYTES",
      FAST_PATH_DEFAULT_MAX_UNCOMPRESSED_BYTES,
    ),
    max_files: positiveIntegerEnv(
      "COCALC_COPY_FAST_PATH_MAX_FILES",
      FAST_PATH_DEFAULT_MAX_FILES,
    ),
  };
}

function isFastPathLimitError(err: unknown): boolean {
  return `${(err as any)?.message ?? err}`.includes(FAST_PATH_LIMIT_PREFIX);
}

function isUnknownServiceMethodError(err: unknown, method: string): boolean {
  return `${(err as any)?.message ?? err}`.includes(
    `unknown service method '${method}'`,
  );
}

function isExpectedApplyProbeError(err: unknown): boolean {
  return `${(err as any)?.message ?? err}`.includes(
    "unsupported path copy archive format",
  );
}

async function probeApplyPathCopyArchive({
  client,
  host_id,
}: {
  client: Fileserver;
  host_id: string;
}): Promise<boolean> {
  if (typeof client.applyPathCopyArchive !== "function") {
    return false;
  }
  try {
    await client.applyPathCopyArchive({
      archive: {
        format: "cocalc-path-copy-probe" as any,
        archive: Buffer.alloc(0),
        sha256: "",
        bytes: 0,
        uncompressed_bytes: 0,
        file_count: 0,
        roots: [],
      },
      dests: [],
    });
    return true;
  } catch (err) {
    if (isExpectedApplyProbeError(err)) {
      return true;
    }
    if (isUnknownServiceMethodError(err, "applyPathCopyArchive")) {
      logger.info("copyProjectFiles: fast archive path unavailable on host", {
        host_id,
      });
      return false;
    }
    logger.warn("copyProjectFiles: fast archive probe failed on host", {
      host_id,
      err: `${err}`,
    });
    return false;
  }
}

function buildFastArchiveDestinations({
  dests,
  rootPlans,
  singleExactDest,
  exactDest,
}: {
  dests: CopyDestWithHost[];
  rootPlans: ArchiveRootPlan[];
  singleExactDest: boolean;
  exactDest: boolean;
}): PathCopyArchiveDestination[] {
  return dests.map((dest) => ({
    project_id: dest.project_id,
    roots: rootPlans.map((root) => ({
      archive_path: root.archivePath,
      dest_path: singleExactDest
        ? resolveRemoteSingleDestPath({
            srcPath: root.backupSrcPath,
            destPath: dest.path,
          })
        : normalizeCopyPath(
            path.posix.join(dest.path, root.archivePath),
            "dest.path",
          ),
      ...(exactDest ? { exact: true } : {}),
    })),
  }));
}

async function tryFastRemoteCopyArchive({
  srcProjectClient,
  src_project_id,
  src_host_id,
  rootPlans,
  remoteDests,
  options,
  timeout_ms,
  progress,
  shouldAbort,
  exact_dest,
}: {
  srcProjectClient: Fileserver;
  src_project_id: string;
  src_host_id: string;
  rootPlans: ArchiveRootPlan[] | undefined;
  remoteDests: CopyDestWithHost[];
  options?: CopyOptions;
  timeout_ms: number;
  progress?: CopyProgress;
  shouldAbort?: () => Promise<boolean>;
  exact_dest: boolean;
}): Promise<
  | { used: false }
  | {
      used: true;
      applied: number;
      archive_sha256: string;
      archive_bytes: number;
    }
> {
  if (
    !rootPlans?.length ||
    options?.dereference ||
    typeof srcProjectClient.createPathCopyArchive !== "function"
  ) {
    return { used: false };
  }
  const destsByHost = new Map<string, CopyDestWithHost[]>();
  for (const dest of remoteDests) {
    const group = destsByHost.get(dest.host_id) ?? [];
    group.push(dest);
    destsByHost.set(dest.host_id, group);
  }
  const destClients = new Map<string, Fileserver>();
  for (const [host_id, group] of destsByHost.entries()) {
    const probeClient = await getProjectFileServerClient({
      project_id: group[0].project_id,
      timeout: copyStepTimeout("probe", timeout_ms),
    });
    if (!(await probeApplyPathCopyArchive({ client: probeClient, host_id }))) {
      return { used: false };
    }
    destClients.set(
      host_id,
      await getProjectFileServerClient({
        project_id: group[0].project_id,
        timeout: copyApplyTimeout(group.length, timeout_ms),
      }),
    );
  }
  if (shouldAbort && (await shouldAbort())) {
    throw copyCanceledError();
  }
  const limits = fastCopyLimits();
  report(progress, {
    step: "archive",
    message: "creating bounded copy archive",
    detail: {
      paths: rootPlans.length,
      destinations: remoteDests.length,
      ...limits,
    },
  });
  const archiveClient = await getProjectFileServerClient({
    project_id: src_project_id,
    timeout: copyStepTimeout("archive", timeout_ms),
  });
  let archive;
  try {
    archive = await runCopyStep(
      { step: "archive", host_id: src_host_id, project_id: src_project_id },
      async () =>
        await archiveClient.createPathCopyArchive({
          project_id: src_project_id,
          roots: rootPlans.map(
            (root): PathCopyArchiveRoot => ({
              archive_path: root.archivePath,
              source_path: root.backupSrcPath,
            }),
          ),
          options: options?.dereference
            ? { dereference: options.dereference }
            : undefined,
          ...limits,
        }),
    );
  } catch (err) {
    if (
      isFastPathLimitError(err) ||
      isUnknownServiceMethodError(err, "createPathCopyArchive")
    ) {
      report(progress, {
        step: "archive",
        message: isFastPathLimitError(err)
          ? "bounded archive too large; falling back to backup"
          : "bounded archive unavailable; falling back to backup",
        detail: { error: `${err}` },
      });
      return { used: false };
    }
    throw err;
  }

  report(progress, {
    step: "copy-remote",
    message: "applying bounded copy archive",
    detail: {
      archive_bytes: archive.bytes,
      uncompressed_bytes: archive.uncompressed_bytes,
      file_count: archive.file_count,
      destinations: remoteDests.length,
    },
  });
  const singleExactDest = rootPlans.length === 1 && !rootPlans[0].relativePath;
  let applied = 0;
  for (const [host_id, group] of destsByHost.entries()) {
    if (shouldAbort && (await shouldAbort())) {
      throw copyCanceledError();
    }
    const client = destClients.get(host_id)!;
    await assertNotBeingArchived([
      src_project_id,
      ...group.map(({ project_id }) => project_id),
    ]);
    const result = await runCopyStep(
      { step: "apply", host_id, project_id: group[0].project_id },
      async () =>
        await client.applyPathCopyArchive({
          archive,
          dests: buildFastArchiveDestinations({
            dests: group,
            rootPlans,
            singleExactDest,
            exactDest: exact_dest,
          }),
          options,
        }),
    );
    applied += result.applied;
  }
  return {
    used: true,
    applied,
    archive_sha256: archive.sha256,
    archive_bytes: archive.bytes,
  };
}

// An archived project's files are only in its backup: its host no longer has
// its volume.  A copy into one wrote to an empty home instead.  On the same
// host, its next start restored the backup over that home, and the copied
// files (e.g., a handout) were moved aside, lost to the student.  On another
// host, the copy reported the new, empty volume as provisioned, so the next
// start skipped the restore and the student saw only the copied files, their
// work only in the backup.  Copying out of one (collecting) read an empty
// home.  So archived projects are restored first, as starting them does
// (routed to their owning bay), and only then copied into or out of.
export async function restoreArchivedProjects({
  account_id,
  project_ids,
  progress,
  timeout_ms = COPY_FILES_TIMEOUT_MS,
  shouldAbort,
}: {
  account_id: string;
  project_ids: string[];
  progress?: CopyProgress;
  // the copy's deadline (from now); 0 or less: none, as for the copy
  timeout_ms?: number;
  shouldAbort?: () => Promise<boolean>;
}): Promise<string[]> {
  const unsafe = await projectsAtArchive(project_ids);
  if (unsafe.size == 0) return [];
  // only now: the projects API is large, and rarely needed here
  const { start } = await import("@cocalc/server/conat/api/projects");
  const deadline = timeout_ms > 0 ? Date.now() + timeout_ms : Infinity;
  // Neither a cancel nor the deadline stops a restore already started (it
  // runs on, as any start does): they only stop this copy from waiting on it
  // and from going on.
  const assertMayGoOn = async (project_id: string) => {
    if (shouldAbort && (await shouldAbort())) {
      throw copyCanceledError();
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out restoring archived project ${project_id} before copying (its restore goes on; copy again once it is done)`,
      );
    }
  };
  const archived: string[] = [];
  for (const [project_id, state0] of unsafe) {
    let state: string | undefined = state0;
    // Being archived: its final backup may not hold what is copied now, and
    // its volume is about to be deleted.  Wait for the archive to finish (or
    // be undone), then restore it if it was archived.
    while (state === "archiving") {
      await assertMayGoOn(project_id);
      await new Promise((resolve) =>
        setTimeout(resolve, RESTORE_ARCHIVED_POLL_MS),
      );
      state = (await projectsAtArchive([project_id])).get(project_id);
    }
    if (state !== "archived") continue;
    archived.push(project_id);
    await assertMayGoOn(project_id);
    report(progress, {
      step: "restore-archived",
      message: "restoring an archived project from its backup before copying",
      detail: { project_id },
    });
    let summary;
    try {
      // the start is created (or a start in progress joined), then waited on
      // for at most what is left of the copy's time
      const op = await start({ account_id, project_id, wait: false });
      summary = await waitForDurableLroCompletion({
        op_id: op.op_id,
        scope_type: op.scope_type,
        scope_id: op.scope_id,
        client: conat(),
        timeout_ms: Number.isFinite(deadline)
          ? Math.max(1, deadline - Date.now())
          : undefined,
      });
    } catch (err) {
      await assertMayGoOn(project_id);
      throw new Error(
        `could not restore archived project ${project_id} before copying: ${err}`,
      );
    }
    if (summary.status !== "succeeded") {
      throw new Error(
        `could not restore archived project ${project_id} before copying: ${summary.error ?? summary.status}`,
      );
    }
    // its state is written as the start finishes; wait until it is
    while (
      (await projectsAtArchive([project_id])).get(project_id) === "archived"
    ) {
      await assertMayGoOn(project_id);
      await new Promise((resolve) =>
        setTimeout(resolve, RESTORE_ARCHIVED_POLL_MS),
      );
    }
    await assertMayGoOn(project_id);
    logger.info("copy: restored an archived project before copying", {
      project_id,
    });
  }
  return archived;
}

const RESTORE_ARCHIVED_POLL_MS = 250;

// The projects that are archived or being archived, with which.
async function projectsAtArchive(
  project_ids: string[],
): Promise<Map<string, string>> {
  const { rows } = await getPool().query<{
    project_id: string;
    state: string | null;
  }>(
    `
      SELECT project_id, state->>'state' AS state
      FROM projects
      WHERE project_id = ANY($1)
    `,
    [project_ids],
  );
  return new Map(
    rows
      .filter(({ state }) => state === "archived" || state === "archiving")
      .map(({ project_id, state }) => [project_id, state!]),
  );
}

// Right before writing to (or reading from) projects: none may have begun
// being archived since they were restored (an archive's final backup would
// miss what is written, and its volume is then deleted).  Fails, rather
// than waiting, so that nothing is written once an archive has begun.  (A
// write that lands after this check, as an archive begins, is not fenced.)
async function assertNotBeingArchived(project_ids: string[]): Promise<void> {
  for (const [project_id] of await projectsAtArchive(project_ids)) {
    throw new Error(
      `project ${project_id} began being archived during the copy: copy again once it is restored`,
    );
  }
}

async function getHostIds(project_ids: string[]): Promise<Map<string, string>> {
  const { rows } = await getPool().query<{
    project_id: string;
    host_id: string | null;
  }>(
    `
      SELECT project_id, host_id
      FROM projects
      WHERE project_id = ANY($1)
    `,
    [project_ids],
  );
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.host_id) {
      map.set(row.project_id, row.host_id);
    }
  }
  for (const project_id of project_ids) {
    if (!map.has(project_id)) {
      throw new Error(`project ${project_id} has no host assigned`);
    }
  }
  return map;
}

async function assertExactCopyDestinationsSupported({
  remoteDests,
  timeout_ms,
}: {
  remoteDests: CopyDestWithHost[];
  timeout_ms: number;
}): Promise<void> {
  const projectByHost = new Map<string, string>();
  for (const dest of remoteDests) {
    if (!projectByHost.has(dest.host_id)) {
      projectByHost.set(dest.host_id, dest.project_id);
    }
  }
  await Promise.all(
    Array.from(projectByHost.entries()).map(async ([host_id, project_id]) => {
      const client = await getProjectFileServerClient({
        project_id,
        timeout: copyStepTimeout("probe", timeout_ms),
      });
      if (typeof client.getCopyCapabilities !== "function") {
        throw new Error(
          `destination project host ${host_id} does not support exact collection; please upgrade the host`,
        );
      }
      try {
        const capabilities = await runCopyStep(
          { step: "probe", host_id, project_id },
          async () => await client.getCopyCapabilities({ project_id }),
        );
        if (capabilities.exact_replace !== true) {
          throw new Error("exact replacement is unavailable");
        }
      } catch (err) {
        if (isUnknownServiceMethodError(err, "getCopyCapabilities")) {
          throw new Error(
            `destination project host ${host_id} does not support exact collection; please upgrade the host`,
          );
        }
        throw err;
      }
    }),
  );
}

async function getProjectBackupFreshness({
  project_id,
}: {
  project_id: string;
}): Promise<{
  last_edited: Date | null;
  last_changed: Date | null;
  last_backup: Date | null;
}> {
  const { rows } = await getPool().query<{
    last_edited: Date | null;
    last_changed: Date | null;
    last_backup: Date | null;
  }>(
    `
      SELECT
        last_edited,
        (to_jsonb(projects)->>'last_changed')::TIMESTAMP AS last_changed,
        last_backup
      FROM projects
      WHERE project_id = $1
    `,
    [project_id],
  );
  return {
    last_edited: rows[0]?.last_edited ?? null,
    last_changed: rows[0]?.last_changed ?? null,
    last_backup: rows[0]?.last_backup ?? null,
  };
}

const BACKUP_REUSE_SKEW_MS = 5_000;
const BACKUP_FILE_MTIME_SKEW_MS = 2_000;

async function latestIndexedBackup({
  client,
  project_id,
}: {
  client: Fileserver;
  project_id: string;
}): Promise<{ id: string; time?: string } | undefined> {
  const backups = await client.getBackups({
    project_id,
    indexed_only: true,
  });
  if (!backups.length) {
    return;
  }
  const latest = backups[backups.length - 1];
  return {
    id: latest.id,
    time:
      latest.time instanceof Date
        ? latest.time.toISOString()
        : `${latest.time}`,
  };
}

async function snapshotMatchesCurrentSourceFiles({
  client,
  project_id,
  src_paths,
  backup_src_paths,
  snapshot_id,
}: {
  client: Fileserver;
  project_id: string;
  src_paths: string[];
  backup_src_paths: string[];
  snapshot_id: string;
}): Promise<boolean> {
  if (
    src_paths.length === 0 ||
    src_paths.length !== backup_src_paths.length ||
    backup_src_paths.some((p) => !p)
  ) {
    return false;
  }
  const fs = (await getExplicitProjectRoutedClient({ project_id })).fs({
    project_id,
  });
  for (let i = 0; i < src_paths.length; i += 1) {
    const srcPath = src_paths[i];
    const backupPath = backup_src_paths[i];
    const stat = await fs.stat(srcPath).catch(() => undefined);
    if (!stat?.isFile()) {
      return false;
    }
    const parent = path.posix.dirname(backupPath);
    const base = path.posix.basename(backupPath);
    const listing = await client.getBackupFiles({
      project_id,
      id: snapshot_id,
      path: parent === "." ? "" : parent,
    });
    const entry = listing.find((item) => item.name === base);
    if (!entry || entry.isDir) {
      return false;
    }
    if (entry.size !== stat.size) {
      return false;
    }
    if (
      Math.abs(Number(entry.mtime ?? 0) - Math.floor(stat.mtimeMs)) >
      BACKUP_FILE_MTIME_SKEW_MS
    ) {
      return false;
    }
  }
  return true;
}

async function findReusableBackupSnapshot({
  client,
  project_id,
  src_paths,
  backup_src_paths,
}: {
  client: Fileserver;
  project_id: string;
  src_paths?: string[];
  backup_src_paths?: string[];
}): Promise<{ id: string; time?: string } | undefined> {
  const latest = await latestIndexedBackup({ client, project_id });
  if (!latest?.id) {
    return;
  }
  if (
    src_paths?.length &&
    backup_src_paths?.length &&
    (await snapshotMatchesCurrentSourceFiles({
      client,
      project_id,
      src_paths,
      backup_src_paths,
      snapshot_id: latest.id,
    }))
  ) {
    return latest;
  }

  const { last_edited, last_changed, last_backup } =
    await getProjectBackupFreshness({
      project_id,
    });
  if (!last_backup) {
    return;
  }
  const lastChangedMs = last_changed
    ? new Date(last_changed).getTime()
    : last_edited
      ? new Date(last_edited).getTime()
      : 0;
  const lastBackupMs = new Date(last_backup).getTime();
  if (
    Number.isFinite(lastChangedMs) &&
    Number.isFinite(lastBackupMs) &&
    lastChangedMs > lastBackupMs + BACKUP_REUSE_SKEW_MS
  ) {
    return;
  }
  const latestMs = latest?.time ? new Date(latest.time).getTime() : NaN;
  if (!Number.isFinite(latestMs)) {
    return;
  }
  if (latestMs + BACKUP_REUSE_SKEW_MS < lastBackupMs) {
    return;
  }
  return latest;
}

async function triggerRemoteCopyApply({
  queuedByHost,
  timeout_ms,
}: {
  queuedByHost: Map<string, number>;
  timeout_ms: number;
}): Promise<void> {
  if (!queuedByHost.size) return;
  await Promise.all(
    Array.from(queuedByHost.entries()).map(async ([host_id, queued]) => {
      try {
        const client = await getRoutedHostControlClient({
          host_id,
          timeout: Math.max(5_000, Math.min(timeout_ms, 30_000)),
        });
        await client.applyPendingCopies({
          limit: Math.max(queued, 10),
        });
      } catch (err) {
        logger.warn("copyProjectFiles: immediate remote copy trigger failed", {
          host_id,
          queued,
          err: `${err}`,
        });
      }
    }),
  );
}

async function assertBackupContainsPath({
  project_id,
  snapshot_id,
  path: srcPath,
  client,
}: {
  project_id: string;
  snapshot_id: string;
  path: string;
  client: Fileserver;
}): Promise<void> {
  if (!srcPath) return;
  const parent = path.posix.dirname(srcPath);
  const base = path.posix.basename(srcPath);
  const listing = await client.getBackupFiles({
    project_id,
    id: snapshot_id,
    path: parent === "." ? "" : parent,
  });
  if (!listing.some((entry) => entry.name === base)) {
    throw new Error(`path not found in backup: ${srcPath}`);
  }
}

export async function copyProjectFiles({
  src,
  src_home,
  dests,
  options,
  src_read_policy,
  account_id,
  op_id,
  progress,
  snapshot_id,
  flush_collaborative = false,
  skip_queue = false,
  queue_mode = "upsert",
  timeout_ms = COPY_FILES_TIMEOUT_MS,
  shouldAbort,
  allow_oversized_skip,
}: {
  src: CopySource;
  src_home?: string;
  dests: CopyDest[];
  options?: CopyOptions;
  src_read_policy?: ProjectViewerReadPolicy;
  account_id: string;
  op_id?: string;
  progress?: CopyProgress;
  snapshot_id?: string;
  flush_collaborative?: boolean;
  skip_queue?: boolean;
  queue_mode?: QueueMode;
  timeout_ms?: number;
  shouldAbort?: () => Promise<boolean>;
  // The user confirmed that files over the source project's backup file
  // size limit may be left out of copies to other hosts.
  allow_oversized_skip?: boolean;
}): Promise<{
  queued: number;
  local: number;
  fast_remote?: number;
  snapshot_id?: string;
  source_versions?: CollaborativeNotebookSourceVersion[];
  archive_sha256?: string;
  archive_bytes?: number;
}> {
  if (!account_id) {
    throw new Error("account_id is required");
  }
  if (!dests.length) {
    throw new Error("at least one destination is required");
  }

  report(progress, { step: "validate" });
  if (shouldAbort && (await shouldAbort())) {
    throw copyCanceledError();
  }

  const srcPaths = normalizeSrcPaths(src);
  const normalizedSrcHome = normalizeHomePath(src_home);
  const normalizedBasePath =
    src.base_path != null
      ? normalizeCopyPath(src.base_path, "src.base_path")
      : undefined;
  if (srcPaths.length > 1 && srcPaths.some((p) => !p)) {
    throw new Error("empty src path not allowed when copying multiple paths");
  }
  const backupSrcPaths = srcPaths.map((srcPath, idx) =>
    normalizeBackupPath({
      raw: srcPath,
      label: `src.path[${idx}]`,
      src_home: normalizedSrcHome,
    }),
  );
  if (backupSrcPaths.length > 1 && backupSrcPaths.some((p) => !p)) {
    throw new Error(
      "empty backup source path not allowed when copying multiple paths",
    );
  }
  const sourcePlans = buildSourcePlans({
    srcPaths,
    backupSrcPaths,
    basePath: normalizedBasePath,
  });
  const normalizedSrc: CopySource = {
    project_id: src.project_id,
    path: Array.isArray(src.path) ? srcPaths : srcPaths[0],
    ...(normalizedBasePath != null ? { base_path: normalizedBasePath } : {}),
  };
  if (shouldAbort && (await shouldAbort())) {
    throw copyCanceledError();
  }

  const normalizedDests = dests.map((dest, idx) => ({
    project_id: dest.project_id,
    path: normalizeDestPath(dest.path, `dests[${idx}].path`),
  }));

  const projectIds = new Set<string>([src.project_id]);
  for (const dest of normalizedDests) {
    projectIds.add(dest.project_id);
  }
  // Before their hosts are looked up: a restore may place a project anew.
  // (A copy from a snapshot reads the source from its backup.)
  await restoreArchivedProjects({
    account_id,
    project_ids: snapshot_id
      ? normalizedDests.map(({ project_id }) => project_id)
      : Array.from(projectIds),
    progress,
    timeout_ms,
    shouldAbort,
  });
  const hostIds = await getHostIds(Array.from(projectIds));
  const srcHostId = hostIds.get(src.project_id)!;
  const srcProjectClient = await getProjectFileServerClient({
    project_id: src.project_id,
    timeout: timeout_ms,
  });
  if (src_read_policy) {
    const srcFs = (
      await getExplicitProjectRoutedClient({
        project_id: src.project_id,
      })
    ).fs({ project_id: src.project_id });
    await assertCopySourceAllowedByReadPolicy({
      fs: srcFs,
      read_policy: src_read_policy,
      src_paths: srcPaths,
      options,
    });
  }

  let sourceVersions: CollaborativeNotebookSourceVersion[] | undefined;
  if (flush_collaborative && !snapshot_id) {
    report(progress, {
      step: "save-source",
      message: "saving collaborative notebooks before collection",
      detail: { paths: backupSrcPaths.length },
    });
    if (typeof srcProjectClient.flushJupyterNotebooksToDisk !== "function") {
      throw new Error(
        "source project host does not support consistent notebook collection; please upgrade the host",
      );
    }
    try {
      const flushClient = await getProjectFileServerClient({
        project_id: src.project_id,
        timeout: copyStepTimeout("flush", timeout_ms),
      });
      const flushed = await runCopyStep(
        { step: "flush", host_id: srcHostId, project_id: src.project_id },
        async () =>
          await flushClient.flushJupyterNotebooksToDisk({
            project_id: src.project_id,
            paths: backupSrcPaths,
            actor_account_id: account_id,
          }),
      );
      sourceVersions = flushed.notebooks;
    } catch (err) {
      if (isUnknownServiceMethodError(err, "flushJupyterNotebooksToDisk")) {
        throw new Error(
          "source project host does not support consistent notebook collection; please upgrade the host",
        );
      }
      throw err;
    }
  }

  const localDests: CopyDest[] = [];
  const remoteDests: CopyDestWithHost[] = [];
  for (const dest of normalizedDests) {
    const destHostId = hostIds.get(dest.project_id)!;
    if (destHostId === srcHostId) {
      localDests.push(dest);
    } else {
      remoteDests.push({ ...dest, host_id: destHostId });
    }
  }
  if (flush_collaborative && remoteDests.length) {
    await assertExactCopyDestinationsSupported({ remoteDests, timeout_ms });
  }

  let queuedCount = 0;
  let localCount = 0;
  let fastRemoteCount = 0;
  let archiveSha256: string | undefined;
  let archiveBytes: number | undefined;

  if (remoteDests.length && !skip_queue) {
    if (srcPaths.some((p) => p === "/scratch" || p.startsWith("/scratch/"))) {
      throw new Error("copying from /scratch is no longer supported; use /tmp");
    }
    if (srcPaths.some((p) => p === "/tmp" || p.startsWith("/tmp/"))) {
      throw new Error(
        "copying from /tmp across hosts is not supported because /tmp is not backed up",
      );
    }
    if (shouldAbort && (await shouldAbort())) {
      throw copyCanceledError();
    }
    if (!snapshot_id && queue_mode === "upsert") {
      const fastCopy = await tryFastRemoteCopyArchive({
        srcProjectClient,
        src_project_id: src.project_id,
        src_host_id: srcHostId,
        rootPlans: buildArchiveRootPlans(sourcePlans),
        remoteDests,
        options,
        timeout_ms,
        progress,
        shouldAbort,
        exact_dest: flush_collaborative,
      });
      if (fastCopy.used) {
        fastRemoteCount += fastCopy.applied;
        archiveSha256 = fastCopy.archive_sha256;
        archiveBytes = fastCopy.archive_bytes;
        report(progress, {
          step: "copy-remote",
          message: `copied ${fastCopy.applied} remote path(s) with bounded archive`,
          detail: {
            copied: fastCopy.applied,
            local: localCount,
            total: fastCopy.applied + localCount,
          },
        });
      }
    }
  }

  if (remoteDests.length && !skip_queue && fastRemoteCount === 0) {
    if (!snapshot_id) {
      // Copies to other hosts restore from a backup, which leaves out files
      // over the backup file size limit.
      await assertOversizedFilesAllowed({
        project_id: src.project_id,
        account_id,
        paths: backupSrcPaths,
        action: "copy these files to a project on another host",
        allow_oversized_skip,
      });
    }
    report(progress, {
      step: "backup",
      detail: { paths: srcPaths.length, destinations: remoteDests.length },
    });
    // TODO: once last_edited is reliable, allow reusing a recent backup.
    const tags = [
      "purpose=copy",
      `src_project_id=${src.project_id}`,
      ...(op_id ? [`op_id=${op_id}`] : []),
      ...backupSrcPaths
        .filter((p) => p)
        .map((p) => `src_path=${encodeURIComponent(p)}`),
    ];
    const backupClient = srcProjectClient;
    let createdBackup = false;
    let reusedBackup = false;
    if (!snapshot_id) {
      const reusableBackup = sourceVersions?.length
        ? undefined
        : await findReusableBackupSnapshot({
            client: backupClient,
            project_id: src.project_id,
            src_paths: srcPaths,
            backup_src_paths: backupSrcPaths,
          }).catch((err) => {
            logger.warn("copyProjectFiles: reusable backup lookup failed", {
              project_id: src.project_id,
              err: `${err}`,
            });
            return undefined;
          });
      if (reusableBackup?.id) {
        snapshot_id = reusableBackup.id;
        reusedBackup = true;
        report(progress, {
          step: "backup",
          message: "reusing recent backup",
          detail: { snapshot_id, time: reusableBackup.time },
        });
      } else {
        const backup = await createBackupAndWait({
          account_id,
          project_id: src.project_id,
          tags,
          skip_collab_check: flush_collaborative || src_read_policy != null,
          op_id,
        });
        snapshot_id = backup.id;
        createdBackup = backup.created;
      }
    }
    if (!snapshot_id) {
      throw new Error("backup creation failed (missing snapshot id)");
    }
    if (shouldAbort && (await shouldAbort())) {
      throw copyCanceledError();
    }
    try {
      const assertSnapshotContainsSources = async () => {
        for (const srcPath of backupSrcPaths) {
          if (shouldAbort && (await shouldAbort())) {
            throw copyCanceledError();
          }
          await assertBackupContainsPath({
            project_id: src.project_id,
            snapshot_id: snapshot_id!,
            path: srcPath,
            client: backupClient,
          });
        }
      };
      try {
        await assertSnapshotContainsSources();
      } catch (err) {
        if (!reusedBackup) {
          throw err;
        }
        report(progress, {
          step: "backup",
          message: "recent backup missing requested path; creating new backup",
          detail: { snapshot_id },
        });
        const backup = await createBackupAndWait({
          account_id,
          project_id: src.project_id,
          tags,
          skip_collab_check: flush_collaborative || src_read_policy != null,
          op_id,
        });
        snapshot_id = backup.id;
        reusedBackup = false;
        createdBackup = backup.created;
        await assertSnapshotContainsSources();
      }

      report(progress, {
        step: "queue",
        message: "queueing remote copies",
        detail: { snapshot_id, destinations: remoteDests.length },
      });
      const expiresAt = new Date(Date.now() + COPY_TTL_MS);
      const queuedBefore = queuedCount;
      let queuedByHost = new Map<string, number>();
      const queueRemoteCopies = async () => {
        const queued_snapshot_id = snapshot_id;
        if (!queued_snapshot_id) {
          throw new Error("backup creation failed (missing snapshot id)");
        }
        queuedCount = queuedBefore;
        queuedByHost = new Map<string, number>();
        for (const dest of remoteDests) {
          if (shouldAbort && (await shouldAbort())) {
            throw copyCanceledError();
          }
          if (normalizedBasePath != null || srcPaths.length > 1) {
            for (const sourcePlan of sourcePlans) {
              const destLeaf =
                sourcePlan.relativePath ??
                path.posix.basename(sourcePlan.backupSrcPath);
              const destPath = normalizeCopyPath(
                path.posix.join(dest.path, destLeaf),
                "dest.path",
              );
              const inserted =
                queue_mode === "insert"
                  ? await insertCopyRowIfMissing({
                      src_project_id: src.project_id,
                      src_path: sourcePlan.backupSrcPath,
                      dest_project_id: dest.project_id,
                      dest_path: destPath,
                      op_id,
                      snapshot_id: queued_snapshot_id,
                      snapshot_created: createdBackup,
                      options,
                      exact: flush_collaborative,
                      expires_at: expiresAt,
                    })
                  : await upsertCopyRow({
                      src_project_id: src.project_id,
                      src_path: sourcePlan.backupSrcPath,
                      dest_project_id: dest.project_id,
                      dest_path: destPath,
                      op_id,
                      snapshot_id: queued_snapshot_id,
                      snapshot_created: createdBackup,
                      options,
                      exact: flush_collaborative,
                      expires_at: expiresAt,
                    });
              if (queue_mode === "upsert" || inserted) {
                queuedCount += 1;
                queuedByHost.set(
                  dest.host_id,
                  (queuedByHost.get(dest.host_id) ?? 0) + 1,
                );
              }
            }
          } else {
            const destPath = resolveRemoteSingleDestPath({
              srcPath: backupSrcPaths[0],
              destPath: dest.path,
            });
            const inserted =
              queue_mode === "insert"
                ? await insertCopyRowIfMissing({
                    src_project_id: src.project_id,
                    src_path: backupSrcPaths[0],
                    dest_project_id: dest.project_id,
                    dest_path: destPath,
                    op_id,
                    snapshot_id: queued_snapshot_id,
                    snapshot_created: createdBackup,
                    options,
                    exact: flush_collaborative,
                    expires_at: expiresAt,
                  })
                : await upsertCopyRow({
                    src_project_id: src.project_id,
                    src_path: backupSrcPaths[0],
                    dest_project_id: dest.project_id,
                    dest_path: destPath,
                    op_id,
                    snapshot_id: queued_snapshot_id,
                    snapshot_created: createdBackup,
                    options,
                    exact: flush_collaborative,
                    expires_at: expiresAt,
                  });
            if (queue_mode === "upsert" || inserted) {
              queuedCount += 1;
              queuedByHost.set(
                dest.host_id,
                (queuedByHost.get(dest.host_id) ?? 0) + 1,
              );
            }
          }
        }
      };
      try {
        await queueRemoteCopies();
      } catch (err) {
        // Cleanup claimed the reused backup before any row of this copy
        // referenced it: make this copy's own backup instead.
        if (!(err instanceof CopySnapshotUnavailableError) || createdBackup) {
          throw err;
        }
        report(progress, {
          step: "backup",
          message: "recent backup is being removed; creating new backup",
          detail: { snapshot_id },
        });
        const backup = await createBackupAndWait({
          account_id,
          project_id: src.project_id,
          tags,
          skip_collab_check: flush_collaborative || src_read_policy != null,
          op_id,
        });
        snapshot_id = backup.id;
        reusedBackup = false;
        createdBackup = backup.created;
        await assertSnapshotContainsSources();
        await queueRemoteCopies();
      }
      report(progress, {
        step: "queue",
        message: `queued ${queuedCount} remote copies`,
        detail: {
          snapshot_id,
          queued: queuedCount,
          local: localCount,
          total: queuedCount + localCount,
        },
      });
      await triggerRemoteCopyApply({ queuedByHost, timeout_ms });
    } catch (err) {
      if (createdBackup && snapshot_id) {
        // Rows this copy already queued, or another copy reusing the backup,
        // keep it; those rows clean it up when they finish or expire.
        try {
          await releaseCreatedCopySnapshot({
            src_project_id: src.project_id,
            snapshot_id,
          });
        } catch (cleanupErr) {
          logger.warn("copyProjectFiles: backup cleanup failed", {
            project_id: src.project_id,
            snapshot_id,
            err: `${cleanupErr}`,
          });
        }
      }
      throw err;
    }
  }

  if (localDests.length) {
    if (shouldAbort && (await shouldAbort())) {
      throw copyCanceledError();
    }
    report(progress, {
      step: "copy-local",
      detail: { count: localDests.length, paths: srcPaths.length },
    });
    const client = srcProjectClient;
    // Stop a /usr/bin/cp on the host when this call gives up, instead of
    // reporting a failure while it keeps writing.
    const localOptions =
      timeout_ms > 0
        ? {
            ...options,
            timeout: Math.min(options?.timeout ?? Infinity, timeout_ms),
          }
        : options;
    // Right before every cp: an archive may begin during an earlier one.
    // (A copy from a snapshot reads its source from the backup.)
    const assertDestNotBeingArchived = async (dest: CopyDest) =>
      await assertNotBeingArchived(
        snapshot_id ? [dest.project_id] : [src.project_id, dest.project_id],
      );
    for (const dest of localDests) {
      if (normalizedBasePath == null) {
        await assertDestNotBeingArchived(dest);
        await client.cp({
          src: normalizedSrc,
          dest,
          options: localOptions,
          ...(flush_collaborative ? { exact: true } : {}),
        });
        localCount += srcPaths.length;
        continue;
      }
      for (const sourcePlan of sourcePlans) {
        await assertDestNotBeingArchived(dest);
        await client.cp({
          src: { project_id: src.project_id, path: sourcePlan.srcPath },
          dest: {
            project_id: dest.project_id,
            path: normalizeDestPath(
              path.posix.join(dest.path, sourcePlan.relativePath!),
              "dest.path",
            ),
          },
          options: localOptions,
          ...(flush_collaborative ? { exact: true } : {}),
        });
        localCount += 1;
      }
    }
  }

  report(progress, { step: "done" });
  return {
    queued: queuedCount,
    local: localCount,
    ...(fastRemoteCount ? { fast_remote: fastRemoteCount } : {}),
    snapshot_id,
    ...(sourceVersions ? { source_versions: sourceVersions } : {}),
    ...(archiveSha256 ? { archive_sha256: archiveSha256 } : {}),
    ...(archiveBytes != null ? { archive_bytes: archiveBytes } : {}),
  };
}

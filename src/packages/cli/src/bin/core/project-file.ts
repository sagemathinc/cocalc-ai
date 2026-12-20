/**
 * Project file operation backend primitives for the CLI.
 *
 * This module centralizes file list/cat/put/get/rm/mkdir/rg/fd operations and
 * the end-to-end project file health checks used by both direct CLI commands
 * and daemon-backed file command handlers.
 */
import { dirname, posix } from "node:path";

import {
  createFileTransfer,
  type FileTransferOptions,
  type TransferFilesystem,
} from "./project-file-transfer";

/** The project root as a copy destination: "", ".", "/", "/root" or "~". */
export function isProjectRootPath(path: string): boolean {
  const p = `${path ?? ""}`.trim().replace(/\/+$/, "");
  return p === "" || p === "." || p === "/root" || p === "~";
}

export type ProjectFileCheckResult = {
  step: string;
  status: "ok" | "fail" | "skip";
  duration_ms: number;
  detail: string;
};

export type ProjectFileCheckReport = {
  ok: boolean;
  project_id: string;
  project_title: string;
  temp_path: string;
  kept: boolean;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  results: ProjectFileCheckResult[];
};

export type ProjectFileCheckBenchRun = {
  run: number;
  ok: boolean;
  duration_ms: number;
  passed: number;
  failed: number;
  skipped: number;
  temp_path: string;
  first_failure: string | null;
};

export type ProjectFileCheckBenchStepStat = {
  step: string;
  runs: number;
  ok: number;
  fail: number;
  skip: number;
  avg_ms: number;
  min_ms: number;
  max_ms: number;
};

export type ProjectFileCheckBenchReport = {
  ok: boolean;
  project_id: string;
  project_title: string;
  runs: number;
  ok_runs: number;
  failed_runs: number;
  total_duration_ms: number;
  avg_duration_ms: number;
  min_duration_ms: number;
  max_duration_ms: number;
  run_results: ProjectFileCheckBenchRun[];
  step_stats: ProjectFileCheckBenchStepStat[];
};

type ProjectIdentity = {
  project_id: string;
  title: string;
};

type ProjectFilesystem = Omit<TransferFilesystem, "rm"> & {
  getListing: (path: string) => Promise<any>;
  readFile: (path: string, encoding?: string) => Promise<any>;
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  rm?: (
    path: string,
    options: { recursive?: boolean; force?: boolean; sudo?: boolean },
  ) => Promise<void>;
  mkdir?: (path: string, options?: { recursive?: boolean }) => Promise<void>;
  ripgrep?: (
    path: string,
    pattern: string,
    options: { options?: string[]; timeout: number; maxSize: number },
  ) => Promise<any>;
  fd?: (
    path: string,
    options: {
      pattern?: string;
      options?: string[];
      timeout: number;
      maxSize: number;
    },
  ) => Promise<any>;
};

export type ProjectFileOpsDeps<Ctx> = {
  resolveProjectFilesystem: (
    ctx: Ctx,
    projectIdentifier?: string,
    cwd?: string,
  ) => Promise<{
    project: ProjectIdentity;
    fs: ProjectFilesystem;
    readOnly?: boolean;
  }>;
  resolveProjectFromArgOrContext: (
    ctx: Ctx,
    projectIdentifier?: string,
    cwd?: string,
  ) => Promise<ProjectIdentity>;
  asUtf8: (value: unknown) => string;
  normalizeProcessExitCode: (
    raw: unknown,
    stdout: string,
    stderr: string,
  ) => number;
  normalizeBoolean: (value: unknown) => boolean;
  // chunked put/get tuning (tests use small chunks)
  transfer?: FileTransferOptions;
};

function normalizeProjectPathPrefix(value: string | undefined): string {
  const raw = `${value ?? ""}`.trim();
  if (!raw) return ".cocalc-cli-check";
  const trimmed = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed || ".cocalc-cli-check";
}

function joinProjectPath(...parts: string[]): string {
  const normalized = parts
    .map((x) => `${x}`.trim())
    .filter(Boolean)
    .map((x) => x.replace(/^\/+/, "").replace(/\/+$/, ""))
    .filter(Boolean);
  return normalized.join("/");
}

function assertProjectCheck(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

function assertWritableProjectFilesystem(readOnly: boolean | undefined): void {
  if (readOnly) {
    throw new Error(
      "viewer project access is read-only; this command requires collaborator access",
    );
  }
}

function assertSearchableProjectFilesystem(
  readOnly: boolean | undefined,
): void {
  if (readOnly) {
    throw new Error(
      "viewer project access is read-only; search commands are not available for viewers yet",
    );
  }
}

function requireProjectFilesystemMethod<K extends keyof ProjectFilesystem>(
  fs: ProjectFilesystem,
  method: K,
): NonNullable<ProjectFilesystem[K]> {
  const fn = fs[method];
  if (typeof fn !== "function") {
    throw new Error(`project filesystem does not support ${String(method)}`);
  }
  return fn as NonNullable<ProjectFilesystem[K]>;
}

export function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  label: string,
): number {
  if (value == null || `${value}`.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

export function createProjectFileOps<Ctx>(deps: ProjectFileOpsDeps<Ctx>) {
  const {
    resolveProjectFilesystem,
    resolveProjectFromArgOrContext,
    asUtf8,
    normalizeProcessExitCode,
    normalizeBoolean,
  } = deps;
  const { putFile, getFile } = createFileTransfer<Ctx>({
    resolveProjectFilesystem,
    options: deps.transfer,
  });

  // `project file put`: stream a local file to the project in bounded
  // chunks, verified by size and sha256 before it replaces dest.
  async function projectFilePutFileData(opts: {
    ctx: Ctx;
    projectIdentifier?: string;
    src: string;
    dest: string;
    parents: boolean;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    return await putFile(opts);
  }

  // `project file get`: stream a project file to a local path in bounded
  // ranged reads (read-only grants included, within their limits).
  async function projectFileGetFileData(opts: {
    ctx: Ctx;
    projectIdentifier?: string;
    src: string;
    dest: string;
    parents: boolean;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    return await getFile(opts);
  }

  async function projectFileListData({
    ctx,
    projectIdentifier,
    path,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path?: string;
    cwd?: string;
  }): Promise<Array<Record<string, unknown>>> {
    const { project, fs } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    const targetPath = path?.trim() || ".";
    const listing = await fs.getListing(targetPath);
    const files = listing?.files ?? {};
    const names = Object.keys(files).sort((a, b) => a.localeCompare(b));
    return names.map((name) => {
      const info: any = files[name] ?? {};
      return {
        project_id: project.project_id,
        path: targetPath,
        name,
        is_dir: !!info.isDir,
        size: info.size ?? null,
        mtime: info.mtime ?? null,
      };
    });
  }

  async function projectFileCatData({
    ctx,
    projectIdentifier,
    path,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    const content = String(await fs.readFile(path, "utf8"));
    return {
      project_id: project.project_id,
      path,
      content,
      bytes: Buffer.byteLength(content),
    };
  }

  async function projectFilePutData({
    ctx,
    projectIdentifier,
    dest,
    data,
    parents,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    dest: string;
    data: Buffer;
    parents: boolean;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs, readOnly } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    assertWritableProjectFilesystem(readOnly);
    if (parents) {
      await requireProjectFilesystemMethod(fs, "mkdir")(dirname(dest), {
        recursive: true,
      });
    }
    await requireProjectFilesystemMethod(fs, "writeFile")(dest, data);
    return {
      project_id: project.project_id,
      dest,
      bytes: data.length,
      status: "uploaded",
    };
  }

  async function projectFileGetData({
    ctx,
    projectIdentifier,
    src,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    src: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    const data = await fs.readFile(src);
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    return {
      project_id: project.project_id,
      src,
      bytes: buffer.length,
      content_base64: buffer.toString("base64"),
      status: "downloaded",
    };
  }

  // Copy a file or directory tree between projects through each project's own
  // filesystem connection, so every side is authorized by the project host for
  // the credential in use: reads by the source grant (read-only grants keep
  // their directory limits), writes only with write access to the destination.
  // Used when the credential cannot start the hub's account-level copy.
  async function projectCopyPathData({
    ctx,
    srcProject,
    src,
    destProject,
    dest,
    cwd,
  }: {
    ctx: Ctx;
    srcProject: string;
    src: string;
    destProject: string;
    dest: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const source = await resolveProjectFilesystem(ctx, srcProject, cwd);
    const target = await resolveProjectFilesystem(ctx, destProject, cwd);
    assertWritableProjectFilesystem(target.readOnly);
    const writeFile = requireProjectFilesystemMethod(target.fs, "writeFile");
    const mkdir = requireProjectFilesystemMethod(target.fs, "mkdir");
    const srcPath = posix.normalize(src.trim() || ".");
    // as the hub's copy: --dest is the exact target, except the project root,
    // which receives the source under its own name
    const destRoot = isProjectRootPath(dest);
    const destPath =
      destRoot && srcPath !== "." && srcPath !== "/"
        ? posix.basename(srcPath)
        : posix.normalize(dest.trim() || ".");
    if (
      `${source.project.project_id}`.toLowerCase() ===
      `${target.project.project_id}`.toLowerCase()
    ) {
      // (Ids compare case-insensitively: an id typed in upper case may come
      // back as typed.) A path seen through the host's aliases (home, ~, /home/user, ..,
      // symlinks) can't be reliably compared here, and a copy into its own
      // source would overwrite files before reading them. In-project copies
      // are left to `project exec -- cp`.
      throw new Error(
        "scoped copy-path copies between two different projects; to copy within one project use `cocalc project exec -- cp -a <src> <dest>`",
      );
    }
    let files = 0;
    let bytes = 0;
    const skipped: string[] = [];

    const copyFile = async (from: string, to: string) => {
      const data = await source.fs.readFile(from);
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      await writeFile(to, buffer);
      files += 1;
      bytes += buffer.length;
    };

    // The whole source tree is listed before anything is written, so the copy
    // is bounded by the source as it was, even if the destination aliases it.
    const listTree = async (
      from: string,
      to: string,
      out: { dir: boolean; from: string; to: string }[],
    ) => {
      out.push({ dir: true, from, to });
      const listing = await source.fs.getListing(from);
      const entries = listing?.files ?? {};
      for (const name of Object.keys(entries).sort()) {
        if (name === "." || name === "..") continue;
        const info: any = entries[name] ?? {};
        const child = posix.join(from, name);
        if (info.isSymLink) {
          skipped.push(child);
        } else if (info.isDir) {
          await listTree(child, posix.join(to, name), out);
        } else {
          out.push({ dir: false, from: child, to: posix.join(to, name) });
        }
      }
      return out;
    };

    const copyDirectory = async (from: string, to: string) => {
      for (const entry of await listTree(from, to, [])) {
        if (entry.dir) {
          await mkdir(entry.to, { recursive: true });
        } else {
          await copyFile(entry.from, entry.to);
        }
      }
    };

    let isDir = srcPath === "." || srcPath === "/";
    if (!isDir) {
      const parent = await source.fs.getListing(posix.dirname(srcPath));
      const info: any = parent?.files?.[posix.basename(srcPath)];
      if (info == null) {
        throw new Error(`source path '${src}' not found`);
      }
      if (info.isSymLink) {
        throw new Error(`source path '${src}' is a symbolic link`);
      }
      isDir = !!info.isDir;
    }
    if (isDir) {
      await copyDirectory(srcPath, destPath);
    } else {
      await mkdir(posix.dirname(destPath), { recursive: true });
      await copyFile(srcPath, destPath);
    }
    return {
      src_project_id: source.project.project_id,
      src_path: src,
      dest_project_id: target.project.project_id,
      dest_path: dest,
      files,
      bytes,
      ...(skipped.length ? { skipped_symlinks: skipped } : {}),
      status: "succeeded",
    };
  }

  async function projectFileRmData({
    ctx,
    projectIdentifier,
    path,
    recursive,
    force,
    sudo,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    recursive: boolean;
    force: boolean;
    sudo?: boolean;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs, readOnly } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    assertWritableProjectFilesystem(readOnly);
    await requireProjectFilesystemMethod(fs, "rm")(path, {
      recursive,
      force,
      sudo,
    });
    return {
      project_id: project.project_id,
      path,
      recursive,
      force,
      sudo: !!sudo,
      status: "removed",
    };
  }

  async function projectFileMkdirData({
    ctx,
    projectIdentifier,
    path,
    parents,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    parents: boolean;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs, readOnly } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    assertWritableProjectFilesystem(readOnly);
    await requireProjectFilesystemMethod(fs, "mkdir")(path, {
      recursive: parents,
    });
    return {
      project_id: project.project_id,
      path,
      parents,
      status: "created",
    };
  }

  async function projectFileRgData({
    ctx,
    projectIdentifier,
    pattern,
    path,
    timeoutMs,
    maxBytes,
    options,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    pattern: string;
    path?: string;
    timeoutMs: number;
    maxBytes: number;
    options?: string[];
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs, readOnly } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    assertSearchableProjectFilesystem(readOnly);
    const result = await requireProjectFilesystemMethod(fs, "ripgrep")(
      path?.trim() || ".",
      pattern,
      {
        options,
        timeout: timeoutMs,
        maxSize: maxBytes,
      },
    );
    const stdout = asUtf8((result as any)?.stdout);
    const stderr = asUtf8((result as any)?.stderr);
    const exit_code = normalizeProcessExitCode(
      (result as any)?.code,
      stdout,
      stderr,
    );
    return {
      project_id: project.project_id,
      path: path?.trim() || ".",
      pattern,
      stdout,
      stderr,
      exit_code,
      truncated: normalizeBoolean((result as any)?.truncated),
    };
  }

  async function projectFileFdData({
    ctx,
    projectIdentifier,
    pattern,
    path,
    timeoutMs,
    maxBytes,
    options,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    pattern?: string;
    path?: string;
    timeoutMs: number;
    maxBytes: number;
    options?: string[];
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const { project, fs, readOnly } = await resolveProjectFilesystem(
      ctx,
      projectIdentifier,
      cwd,
    );
    assertSearchableProjectFilesystem(readOnly);
    const result = await requireProjectFilesystemMethod(fs, "fd")(
      path?.trim() || ".",
      {
        pattern: pattern?.trim() || undefined,
        options,
        timeout: timeoutMs,
        maxSize: maxBytes,
      },
    );
    const stdout = asUtf8((result as any)?.stdout);
    const stderr = asUtf8((result as any)?.stderr);
    const exit_code = normalizeProcessExitCode(
      (result as any)?.code,
      stdout,
      stderr,
    );
    return {
      project_id: project.project_id,
      path: path?.trim() || ".",
      pattern: pattern?.trim() || null,
      stdout,
      stderr,
      exit_code,
      truncated: normalizeBoolean((result as any)?.truncated),
    };
  }

  async function runProjectFileCheck({
    ctx,
    projectIdentifier,
    pathPrefix,
    timeoutMs,
    maxBytes,
    keep,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    pathPrefix?: string;
    timeoutMs: number;
    maxBytes: number;
    keep: boolean;
  }): Promise<ProjectFileCheckReport> {
    const project = await resolveProjectFromArgOrContext(
      ctx,
      projectIdentifier,
    );
    const prefix = normalizeProjectPathPrefix(pathPrefix);
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempPath = joinProjectPath(prefix, runId);
    const fileName = "probe.txt";
    const filePath = joinProjectPath(tempPath, fileName);
    const marker = `cocalc-cli-check-${runId}`;
    const content = `${marker}\n`;
    const results: ProjectFileCheckResult[] = [];

    const record = async <T>(
      step: string,
      fn: () => Promise<T>,
      onSuccess?: (value: T) => string,
    ): Promise<T | undefined> => {
      const started = Date.now();
      try {
        const value = await fn();
        results.push({
          step,
          status: "ok",
          duration_ms: Date.now() - started,
          detail: onSuccess ? onSuccess(value) : "ok",
        });
        return value;
      } catch (err) {
        results.push({
          step,
          status: "fail",
          duration_ms: Date.now() - started,
          detail: err instanceof Error ? err.message : `${err}`,
        });
        return undefined;
      }
    };

    await record(
      "mkdir",
      async () =>
        await projectFileMkdirData({
          ctx,
          projectIdentifier: project.project_id,
          path: tempPath,
          parents: true,
        }),
      () => `created ${tempPath}`,
    );

    await record(
      "put",
      async () =>
        await projectFilePutData({
          ctx,
          projectIdentifier: project.project_id,
          dest: filePath,
          data: Buffer.from(content),
          parents: true,
        }),
      (value: any) =>
        `uploaded ${value?.bytes ?? Buffer.byteLength(content)} bytes`,
    );

    await record(
      "list",
      async () => {
        const rows = await projectFileListData({
          ctx,
          projectIdentifier: project.project_id,
          path: tempPath,
        });
        assertProjectCheck(
          rows.some((row) => `${row.name ?? ""}` === fileName),
          `expected '${fileName}' in directory listing`,
        );
        return rows;
      },
      () => `found ${fileName}`,
    );

    await record(
      "cat",
      async () => {
        const data = await projectFileCatData({
          ctx,
          projectIdentifier: project.project_id,
          path: filePath,
        });
        assertProjectCheck(
          `${data.content ?? ""}` === content,
          "cat content mismatch",
        );
        return data;
      },
      () => `read ${filePath}`,
    );

    await record(
      "get",
      async () => {
        const data = await projectFileGetData({
          ctx,
          projectIdentifier: project.project_id,
          src: filePath,
        });
        const decoded = Buffer.from(
          `${data.content_base64 ?? ""}`,
          "base64",
        ).toString("utf8");
        assertProjectCheck(decoded === content, "get content mismatch");
        return data;
      },
      () => `downloaded ${filePath}`,
    );

    await record(
      "rg",
      async () => {
        const data = await projectFileRgData({
          ctx,
          projectIdentifier: project.project_id,
          pattern: marker,
          path: tempPath,
          timeoutMs,
          maxBytes,
          options: ["-F"],
        });
        assertProjectCheck(
          Number(data.exit_code ?? 1) === 0,
          `rg exit_code=${data.exit_code ?? "unknown"}`,
        );
        assertProjectCheck(
          `${data.stdout ?? ""}`.includes(fileName),
          `rg output missing '${fileName}'`,
        );
        return data;
      },
      () => `matched ${fileName}`,
    );

    await record(
      "fd",
      async () => {
        const data = await projectFileFdData({
          ctx,
          projectIdentifier: project.project_id,
          pattern: fileName,
          path: tempPath,
          timeoutMs,
          maxBytes,
        });
        assertProjectCheck(
          Number(data.exit_code ?? 1) === 0,
          `fd exit_code=${data.exit_code ?? "unknown"}`,
        );
        assertProjectCheck(
          `${data.stdout ?? ""}`.includes(fileName),
          `fd output missing '${fileName}'`,
        );
        return data;
      },
      () => `matched ${fileName}`,
    );

    if (keep) {
      results.push({
        step: "rm",
        status: "skip",
        duration_ms: 0,
        detail: "skipped (--keep)",
      });
    } else {
      await record(
        "rm",
        async () =>
          await projectFileRmData({
            ctx,
            projectIdentifier: project.project_id,
            path: tempPath,
            recursive: true,
            force: true,
          }),
        () => `removed ${tempPath}`,
      );
    }

    if (!keep) {
      // Best-effort cleanup if rm check failed earlier.
      try {
        await projectFileRmData({
          ctx,
          projectIdentifier: project.project_id,
          path: tempPath,
          recursive: true,
          force: true,
        });
      } catch {
        // ignore cleanup errors
      }
    }

    const passed = results.filter((x) => x.status === "ok").length;
    const failed = results.filter((x) => x.status === "fail").length;
    const skipped = results.filter((x) => x.status === "skip").length;
    return {
      ok: failed === 0,
      project_id: project.project_id,
      project_title: project.title,
      temp_path: tempPath,
      kept: keep,
      total: results.length,
      passed,
      failed,
      skipped,
      results,
    };
  }

  async function runProjectFileCheckBench({
    ctx,
    projectIdentifier,
    pathPrefix,
    timeoutMs,
    maxBytes,
    keep,
    runs,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    pathPrefix?: string;
    timeoutMs: number;
    maxBytes: number;
    keep: boolean;
    runs: number;
  }): Promise<ProjectFileCheckBenchReport> {
    const runResults: ProjectFileCheckBenchRun[] = [];
    const stepStats = new Map<
      string,
      {
        runs: number;
        ok: number;
        fail: number;
        skip: number;
        totalMs: number;
        minMs: number;
        maxMs: number;
      }
    >();

    let workspaceId = "";
    let workspaceTitle = "";

    for (let run = 1; run <= runs; run++) {
      const started = Date.now();
      const report = await runProjectFileCheck({
        ctx,
        projectIdentifier,
        pathPrefix,
        timeoutMs,
        maxBytes,
        keep,
      });
      const durationMs = Date.now() - started;
      workspaceId = report.project_id;
      workspaceTitle = report.project_title;

      const firstFailure = report.results.find((x) => x.status === "fail");
      runResults.push({
        run,
        ok: report.ok,
        duration_ms: durationMs,
        passed: report.passed,
        failed: report.failed,
        skipped: report.skipped,
        temp_path: report.temp_path,
        first_failure: firstFailure
          ? `${firstFailure.step}: ${firstFailure.detail}`
          : null,
      });

      for (const row of report.results) {
        if (!stepStats.has(row.step)) {
          stepStats.set(row.step, {
            runs: 0,
            ok: 0,
            fail: 0,
            skip: 0,
            totalMs: 0,
            minMs: Number.POSITIVE_INFINITY,
            maxMs: 0,
          });
        }
        const stats = stepStats.get(row.step)!;
        stats.runs += 1;
        if (row.status === "ok") stats.ok += 1;
        if (row.status === "fail") stats.fail += 1;
        if (row.status === "skip") stats.skip += 1;
        stats.totalMs += row.duration_ms;
        stats.minMs = Math.min(stats.minMs, row.duration_ms);
        stats.maxMs = Math.max(stats.maxMs, row.duration_ms);
      }
    }

    const totalDurationMs = runResults.reduce(
      (sum, row) => sum + row.duration_ms,
      0,
    );
    const okRuns = runResults.filter((x) => x.ok).length;
    const failedRuns = runResults.length - okRuns;
    const minDurationMs =
      runResults.length > 0
        ? Math.min(...runResults.map((x) => x.duration_ms))
        : 0;
    const maxDurationMs =
      runResults.length > 0
        ? Math.max(...runResults.map((x) => x.duration_ms))
        : 0;

    const aggregatedSteps: ProjectFileCheckBenchStepStat[] = Array.from(
      stepStats.entries(),
    )
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([step, stats]) => ({
        step,
        runs: stats.runs,
        ok: stats.ok,
        fail: stats.fail,
        skip: stats.skip,
        avg_ms: stats.runs ? Math.round(stats.totalMs / stats.runs) : 0,
        min_ms: Number.isFinite(stats.minMs) ? stats.minMs : 0,
        max_ms: stats.maxMs,
      }));

    return {
      ok: failedRuns === 0,
      project_id: workspaceId,
      project_title: workspaceTitle,
      runs: runResults.length,
      ok_runs: okRuns,
      failed_runs: failedRuns,
      total_duration_ms: totalDurationMs,
      avg_duration_ms: runResults.length
        ? Math.round(totalDurationMs / runResults.length)
        : 0,
      min_duration_ms: minDurationMs,
      max_duration_ms: maxDurationMs,
      run_results: runResults,
      step_stats: aggregatedSteps,
    };
  }

  return {
    projectFileListData,
    projectFileCatData,
    projectFilePutData,
    projectFileGetData,
    projectFilePutFileData,
    projectFileGetFileData,
    projectCopyPathData,
    projectFileRmData,
    projectFileMkdirData,
    projectFileRgData,
    projectFileFdData,
    runProjectFileCheck,
    runProjectFileCheckBench,
    parsePositiveInteger,
  };
}

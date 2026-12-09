/**
 * Basic project lifecycle and metadata commands.
 *
 * Includes list/get/context management plus create/start/stop/restart/delete.
 * This is the "core admin surface" for direct project operations.
 */
import { Command } from "commander";
import type {
  ExecuteCodeOutput,
  ExecuteCodeOutputAsync,
} from "@cocalc/util/types/execute-code";
import { uuid } from "@cocalc/util/misc";

import type { ProjectCommandDeps } from "../project";
import { durationToMs } from "../../../core/utils";
import { listProjectsWithApiKey } from "../../core/api-key-hub";
import { apiKeyForProject } from "../../core/managed-connector-auth";
import {
  extractRuntimeSponsorDenial,
  formatRuntimeSponsorDenial,
  type RuntimeSponsorDenial,
} from "@cocalc/util/runtime-sponsor-denial";

export function getProjectExecTimeoutSeconds(argv = process.argv): number {
  const timeout = extractProjectExecTimeout(argv);
  if (timeout != null && Number.isFinite(timeout) && timeout > 0) {
    return timeout;
  }
  return 60;
}

function getProjectExecArgv(command?: Command): string[] {
  return (
    ((command as any)?.parent?.parent?.rawArgs as string[] | undefined) ??
    process.argv
  );
}

function extractProjectExecTimeout(argv: string[]): number | null {
  const start = findProjectExecArgs(argv);
  if (start === -1) {
    return null;
  }
  for (let i = start; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      break;
    }
    if (!token.startsWith("-")) {
      break;
    }
    if (token === "--timeout") {
      const value = Number(argv[i + 1] ?? "");
      return Number.isFinite(value) ? value : null;
    }
    if (token.startsWith("--timeout=")) {
      const value = Number(token.slice("--timeout=".length));
      return Number.isFinite(value) ? value : null;
    }
    if (
      token === "--project" ||
      token === "-w" ||
      token === "--path" ||
      token === "--job-id" ||
      token === "--poll-ms"
    ) {
      i += 1;
    }
  }
  return null;
}

function findProjectExecArgs(argv: string[]): number {
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === "project" && argv[i + 1] === "exec") {
      return i + 2;
    }
  }
  return -1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRuntimeSponsorDenialForCli(
  denial: RuntimeSponsorDenial,
): string {
  const lines = [formatRuntimeSponsorDenial(denial)];
  const visibleProjects = denial.active_projects.filter(
    (project) => project.visible !== false,
  );
  if (visibleProjects.length > 0) {
    lines.push("Visible sponsored projects:");
    for (const project of visibleProjects) {
      const title = `${project.title ?? ""}`.trim() || project.project_id;
      const state = project.state ? ` (${project.state})` : "";
      const action =
        project.can_stop === false ? "" : " -- stop it to free a slot";
      lines.push(`- ${title}${state}: ${project.project_id}${action}`);
    }
  }
  const hiddenCount = denial.active_projects.length - visibleProjects.length;
  if (hiddenCount > 0) {
    lines.push(
      `${hiddenCount} sponsored running ${
        hiddenCount === 1 ? "project is" : "projects are"
      } not listed because this account is not a collaborator.`,
    );
  }
  if (denial.can_upgrade) {
    lines.push("Open account membership details to increase the limit.");
  }
  return lines.join("\n");
}

function projectStartFailureMessage({
  action,
  summary,
}: {
  action: "start" | "restart";
  summary: { status: string; error?: string | null; result?: any };
}): string {
  const denial =
    (summary.result?.runtime_sponsor_denial as
      | RuntimeSponsorDenial
      | undefined) ?? extractRuntimeSponsorDenial(summary.error);
  if (denial != null) {
    return `${action} failed: ${formatRuntimeSponsorDenialForCli(denial)}`;
  }
  return `${action} failed: status=${summary.status} error=${summary.error ?? "unknown"}`;
}

function projectStartSucceeded(summary: {
  status: string;
  error?: string | null;
}): boolean {
  // Project-start LRO progress can report the project lifecycle state as the
  // summary status. At scale we have observed "running" without the LRO being
  // finalized to "succeeded" before the CLI wait timeout.
  return (
    summary.status === "succeeded" ||
    (summary.status === "running" && summary.error == null)
  );
}

function isAsyncExecOutput(
  result: ExecuteCodeOutput,
): result is ExecuteCodeOutputAsync {
  return result.type === "async";
}

function isTerminalAsyncStatus(status: string | undefined): boolean {
  return status === "completed" || status === "error" || status === "killed";
}

function parseProjectLabelAssignments(
  assignments: string[],
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const assignment of assignments) {
    const index = assignment.indexOf("=");
    if (index <= 0) {
      throw new Error(
        `invalid label assignment '${assignment}'; expected key=value`,
      );
    }
    const key = assignment.slice(0, index).trim();
    if (!key) {
      throw new Error("project label key must not be empty");
    }
    labels[key] = assignment.slice(index + 1).trim();
  }
  return labels;
}

export function registerProjectBasicCommands(
  project: Command,
  deps: ProjectCommandDeps,
): void {
  const {
    withContext,
    resolveHost,
    resolveHostTarget,
    queryProjects,
    projectState,
    toIso,
    resolveProjectFromArgOrContext,
    resolveProject,
    saveProjectContext,
    projectContextPath,
    clearProjectContext,
    isValidUUID,
    confirmHardProjectDelete,
    waitForLro,
    waitForProjectNotRunning,
    resolveProjectProjectApi,
    runLocalCommand,
    resolveAccountByIdentifier,
  } = deps;

  project
    .command("list")
    .description("list projects")
    .option("--host <host>", "filter by host id or name")
    .option("--prefix <prefix>", "filter title by prefix")
    .option("--limit <n>", "max rows", "100")
    .action(
      async (
        opts: { host?: string; prefix?: string; limit?: string },
        command: Command,
      ) => {
        await withContext(command, "project list", async (ctx) => {
          const apiKey = apiKeyForProject(ctx);
          if (apiKey) {
            const limitNum = Math.max(
              1,
              Math.min(10000, Number(opts.limit ?? "100") || 100),
            );
            const hostId = opts.host ? opts.host.trim() : undefined;
            if (hostId && !isValidUUID(hostId)) {
              throw Error("API key project listing requires a host ID");
            }
            const prefix = opts.prefix?.trim().toLowerCase() ?? "";
            const rows: Array<{
              project_id: string;
              title: string;
              host_id: string | null;
              state: string | null;
              last_edited: string | null;
            }> = [];
            let offset = 0;
            while (rows.length < limitNum) {
              const page = await listProjectsWithApiKey({
                apiBaseUrl: ctx.apiBaseUrl,
                apiKey,
                limit: Math.min(500, limitNum - rows.length),
                offset,
                search: prefix || undefined,
              });
              rows.push(
                ...page.projects.filter(
                  (row) =>
                    (!hostId || row.host_id === hostId) &&
                    (!prefix || row.title.toLowerCase().startsWith(prefix)),
                ),
              );
              if (page.next_offset == null || page.next_offset <= offset) break;
              offset = page.next_offset;
            }
            return rows.slice(0, limitNum);
          }
          const hostId = opts.host
            ? (await resolveHost(ctx, opts.host)).id
            : null;
          const limitNum = Math.max(
            1,
            Math.min(10000, Number(opts.limit ?? "100") || 100),
          );
          const prefix = opts.prefix?.trim() || "";
          // Permanently-deleting projects may briefly remain in projections;
          // overfetch so local filtering still satisfies requested limits.
          const fetchLimit = Math.min(10000, Math.max(limitNum * 10, 200));
          const rows = await queryProjects({
            ctx,
            host_id: hostId,
            limit: fetchLimit,
          });
          const normalizedPrefix = prefix.toLowerCase();
          const filtered = normalizedPrefix
            ? rows.filter((row) =>
                row.title.toLowerCase().startsWith(normalizedPrefix),
              )
            : rows;
          return filtered.slice(0, limitNum).map((row) => ({
            project_id: row.project_id,
            title: row.title,
            host_id: row.host_id,
            state: projectState(row.state),
            last_edited: toIso(row.last_edited),
          }));
        });
      },
    );

  project
    .command("get")
    .description("get one project by id or name (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .action(async (opts: { project?: string }, command: Command) => {
      await withContext(command, "project get", async (ctx) => {
        const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
        return {
          project_id: ws.project_id,
          title: ws.title,
          host_id: ws.host_id,
          state: projectState(ws.state),
          last_edited: toIso(ws.last_edited),
        };
      });
    });

  project
    .command("status")
    .description("show project lifecycle and runtime capabilities")
    .option("-w, --project <project>", "project id or name")
    .action(async (opts: { project?: string }, command: Command) => {
      await withContext(command, "project status", async (ctx) => {
        const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
        const getStatus = ctx.hub.projects.status;
        if (getStatus == null) {
          throw new Error("project status is unavailable on this server");
        }
        const status = await getStatus({ project_id: ws.project_id });
        return {
          project_id: ws.project_id,
          title: ws.title,
          host_id: ws.host_id,
          ...status,
        };
      });
    });

  const label = project.command("label").description("manage project labels");

  label
    .command("list")
    .description("list project labels")
    .option("-w, --project <project>", "project id or name")
    .action(async (opts: { project?: string }, command: Command) => {
      await withContext(command, "project label list", async (ctx) => {
        const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
        const labels = await ctx.hub.projects.getProjectLabels({
          project_id: ws.project_id,
        });
        return {
          project_id: ws.project_id,
          labels,
        };
      });
    });

  label
    .command("set")
    .description("set project labels from key=value assignments")
    .argument("<labels...>", "label assignments")
    .option("-w, --project <project>", "project id or name")
    .action(
      async (
        assignments: string[],
        opts: { project?: string },
        command: Command,
      ) => {
        await withContext(command, "project label set", async (ctx) => {
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const labels = parseProjectLabelAssignments(assignments);
          const updated = await ctx.hub.projects.setProjectLabels({
            project_id: ws.project_id,
            labels,
          });
          return {
            project_id: ws.project_id,
            labels: updated,
          };
        });
      },
    );

  label
    .command("unset")
    .description("remove project labels by key")
    .argument("<keys...>", "label keys")
    .option("-w, --project <project>", "project id or name")
    .action(
      async (keys: string[], opts: { project?: string }, command: Command) => {
        await withContext(command, "project label unset", async (ctx) => {
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const labels = Object.fromEntries(
            keys.map((key) => [key, null] as const),
          );
          const updated = await ctx.hub.projects.setProjectLabels({
            project_id: ws.project_id,
            labels,
          });
          return {
            project_id: ws.project_id,
            labels: updated,
          };
        });
      },
    );

  project
    .command("runtime-slots")
    .description("admin report for sponsored project runtime slots")
    .option("--sponsor <account>", "filter by sponsor account id or email")
    .option("--all", "include released, failed, and expired slot rows")
    .option("--window-minutes <n>", "central-log event window", "1440")
    .option("--limit <n>", "maximum slot rows", "100")
    .action(
      async (
        opts: {
          sponsor?: string;
          all?: boolean;
          windowMinutes?: string;
          limit?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "project runtime-slots", async (ctx) => {
          const sponsor = `${opts.sponsor ?? ""}`.trim()
            ? await resolveAccountByIdentifier(ctx, opts.sponsor!.trim())
            : undefined;
          return await ctx.hub.system.getProjectRuntimeSlotReport({
            sponsor_account_id: sponsor?.account_id,
            active_only: !opts.all,
            window_minutes: Number(opts.windowMinutes ?? "1440") || 1440,
            limit: Number(opts.limit ?? "100") || 100,
          });
        });
      },
    );

  project
    .command("where")
    .description("show the owning bay for a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .action(async (opts: { project?: string }, command: Command) => {
      await withContext(command, "project where", async (ctx) => {
        const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
        return await ctx.hub.system.getProjectBay({
          project_id: ws.project_id,
        });
      });
    });

  project
    .command("create [name]")
    .description("create a project")
    .option("--project-id <uuid>", "explicit project UUID (admin only)")
    .option("--host <host>", "host id or name")
    .option("--rootfs-image <image>", "runtime RootFS image to assign")
    .option(
      "--rootfs-image-id <id>",
      "managed RootFS catalog entry id to record on the project",
    )
    .option("--start", "start the project after creating it")
    .option(
      "--no-auto-snapshots",
      "create the project with automatic snapshots disabled (set at creation, before the first scheduled snapshot)",
    )
    .option(
      "--no-auto-backups",
      "create the project with automatic backups disabled (set at creation, before the first scheduled backup)",
    )
    .action(
      async (
        name: string | undefined,
        opts: {
          projectId?: string;
          host?: string;
          rootfsImage?: string;
          rootfsImageId?: string;
          start?: boolean;
          autoSnapshots?: boolean;
          autoBackups?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "project create", async (ctx) => {
          if (opts.projectId != null && !isValidUUID(opts.projectId)) {
            throw new Error("--project-id must be a project UUID");
          }
          // The hub places the project on a directory-confirmed host on any
          // bay and checks can_place itself.
          const host = opts.host
            ? await resolveHostTarget(ctx, opts.host)
            : null;
          const rootfs_image = `${opts.rootfsImage ?? ""}`.trim() || undefined;
          const rootfs_image_id =
            `${opts.rootfsImageId ?? ""}`.trim() || undefined;
          const projectId = await ctx.hub.projects.createProject({
            ...(opts.projectId != null ? { project_id: opts.projectId } : {}),
            title: name ?? "New Project",
            host_id: host?.id,
            rootfs_image,
            rootfs_image_id,
            start: !!opts.start,
            ...(opts.autoSnapshots === false
              ? { disable_auto_snapshots: true }
              : {}),
            ...(opts.autoBackups === false
              ? { disable_auto_backups: true }
              : {}),
          });
          // Read back what was stored for any schedule the caller turned off.
          const schedules: Record<string, boolean> = {};
          if (opts.autoSnapshots === false) {
            const stored = await ctx.hub.projects.getProjectSnapshotSchedule({
              project_id: projectId,
            });
            schedules.auto_snapshots = stored?.disabled !== true;
          }
          if (opts.autoBackups === false) {
            const stored = await ctx.hub.projects.getProjectBackupSchedule({
              project_id: projectId,
            });
            schedules.auto_backups = stored?.disabled !== true;
          }
          const enabled = Object.keys(schedules).filter((k) => schedules[k]);
          if (enabled.length > 0) {
            throw new Error(
              `project ${projectId} was created, but ${enabled.join(" and ")} did not read back as disabled`,
            );
          }
          return {
            project_id: projectId,
            title: name ?? "New Project",
            host_id: host?.id ?? null,
            rootfs_image: rootfs_image ?? null,
            rootfs_image_id: rootfs_image_id ?? null,
            started: !!opts.start,
            ...schedules,
          };
        });
      },
    );

  project
    .command("rename <title>")
    .description("rename a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .action(
      async (title: string, opts: { project?: string }, command: Command) => {
        await withContext(command, "project rename", async (ctx) => {
          const nextTitle = title.trim();
          if (!nextTitle) {
            throw new Error("title must be non-empty");
          }
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          await ctx.hub.db.userQuery({
            query: {
              projects: [{ project_id: ws.project_id, title: nextTitle }],
            },
            options: [],
          });
          return {
            project_id: ws.project_id,
            title: nextTitle,
          };
        });
      },
    );

  project
    .command("use")
    .description("set default project for this directory")
    .requiredOption("-w, --project <project>", "project id or name")
    .action(async (opts: { project: string }, command: Command) => {
      await withContext(command, "project use", async (ctx) => {
        const ws = await resolveProject(ctx, opts.project);
        saveProjectContext({
          project_id: ws.project_id,
          title: ws.title,
        });
        return {
          context_path: projectContextPath(),
          project_id: ws.project_id,
          title: ws.title,
        };
      });
    });

  project
    .command("unuse")
    .description("clear default project for this directory")
    .action(async (command: Command) => {
      await runLocalCommand(command, "project unuse", async () => {
        const removed = clearProjectContext();
        return {
          context_path: projectContextPath(),
          removed,
        };
      });
    });

  project
    .command("delete")
    .description("permanently delete a project")
    .requiredOption("-w, --project <project_id>", "project project_id (UUID)")
    .option(
      "--backup-retention-days <days>",
      "keep backups this many days before purge (default: 7)",
      "7",
    )
    .option("--purge-backups-now", "purge backups immediately")
    .option("--wait", "wait for delete completion")
    .option("-y, --yes", "skip interactive confirmation")
    .action(
      async (
        opts: {
          project: string;
          backupRetentionDays?: string;
          purgeBackupsNow?: boolean;
          wait?: boolean;
          yes?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "project delete", async (ctx) => {
          const projectId = `${opts.project ?? ""}`.trim();
          if (!isValidUUID(projectId)) {
            throw new Error("--project must be a project project_id UUID");
          }
          const ws = await resolveProject(ctx, projectId);

          const retentionRaw = Number(opts.backupRetentionDays ?? "7");
          if (!Number.isFinite(retentionRaw) || retentionRaw < 0) {
            throw new Error(
              "--backup-retention-days must be a non-negative number",
            );
          }
          const backupRetentionDays = Math.floor(retentionRaw);
          const purgeBackupsNow =
            !!opts.purgeBackupsNow || backupRetentionDays === 0;

          if (!opts.yes) {
            await confirmHardProjectDelete({
              project_id: ws.project_id,
              title: ws.title,
              backupRetentionDays,
              purgeBackupsNow,
            });
          }

          const op = await ctx.hub.projects.hardDeleteProject({
            project_id: ws.project_id,
            backup_retention_days: backupRetentionDays,
            purge_backups_now: purgeBackupsNow,
          });
          if (!opts.wait) {
            return {
              project_id: ws.project_id,
              op_id: op.op_id,
              status: "queued",
              mode: "hard",
              backup_retention_days: backupRetentionDays,
              purge_backups_now: purgeBackupsNow,
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
          });
          if (summary.timedOut) {
            throw new Error(
              `hard delete timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `hard delete failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          return {
            project_id: ws.project_id,
            op_id: op.op_id,
            status: summary.status,
            mode: "hard",
            backup_retention_days: backupRetentionDays,
            purge_backups_now: purgeBackupsNow,
          };
        });
      },
    );

  project
    .command("deletion-protection <state>")
    .description("enable or disable project deletion protection")
    .requiredOption("-w, --project <project_id>", "project project_id (UUID)")
    .option(
      "--browser-id <id>",
      "browser session id for fresh-auth checks; defaults to COCALC_BROWSER_ID",
    )
    .action(
      async (
        state: string,
        opts: { project: string; browserId?: string },
        command: Command,
      ) => {
        await withContext(
          command,
          "project deletion-protection",
          async (ctx) => {
            const projectId = `${opts.project ?? ""}`.trim();
            if (!isValidUUID(projectId)) {
              throw new Error("--project must be a project project_id UUID");
            }
            const normalized = state.trim().toLowerCase();
            const enabled =
              normalized === "on" ||
              normalized === "true" ||
              normalized === "enable" ||
              normalized === "enabled";
            const disabled =
              normalized === "off" ||
              normalized === "false" ||
              normalized === "disable" ||
              normalized === "disabled";
            if (!enabled && !disabled) {
              throw new Error("state must be one of: on, off");
            }
            const ws = await resolveProject(ctx, projectId);
            const browserId =
              `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
            return await ctx.hub.projects.setProjectDeletionProtection({
              project_id: ws.project_id,
              enabled,
              ...(browserId ? { browser_id: browserId } : undefined),
            });
          },
        );
      },
    );

  project
    .command("start")
    .description("start a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .option(
      "--restore-backup-id <id>",
      "atomically restore this backup before starting",
    )
    .option("--wait", "wait for completion")
    .action(
      async (
        opts: {
          project?: string;
          restoreBackupId?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "project start", async (ctx) => {
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const op = await ctx.hub.projects.start({
            project_id: ws.project_id,
            ...(opts.restoreBackupId
              ? { restore_backup_id: opts.restoreBackupId }
              : {}),
            wait: false,
          });

          if (opts.wait) {
            const summary = await waitForLro(ctx, op.op_id, {
              timeoutMs: ctx.timeoutMs,
              pollMs: ctx.pollMs,
            });
            if (summary.timedOut && !projectStartSucceeded(summary)) {
              throw new Error(
                `timeout waiting for start op ${op.op_id}; last status=${summary.status}`,
              );
            }
            if (!projectStartSucceeded(summary)) {
              throw new Error(
                projectStartFailureMessage({ action: "start", summary }),
              );
            }
            return {
              project_id: ws.project_id,
              op_id: op.op_id,
              status: summary.status,
            };
          }

          return {
            project_id: ws.project_id,
            op_id: op.op_id,
            status: "queued",
          };
        });
      },
    );

  project
    .command("stop")
    .description("stop a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .option("--wait", "wait until the project is not running")
    .action(
      async (opts: { project?: string; wait?: boolean }, command: Command) => {
        await withContext(command, "project stop", async (ctx) => {
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          await ctx.hub.projects.stop({
            project_id: ws.project_id,
          });

          if (opts.wait) {
            const wait = await waitForProjectNotRunning(ctx, ws.project_id, {
              timeoutMs: ctx.timeoutMs,
              pollMs: ctx.pollMs,
            });
            if (!wait.ok) {
              throw new Error(
                `timeout waiting for project to stop (project=${ws.project_id}, last_state=${wait.state || "running"})`,
              );
            }
            return {
              project_id: ws.project_id,
              status: wait.state || "stopped",
            };
          }

          return {
            project_id: ws.project_id,
            status: "stop_requested",
          };
        });
      },
    );

  project
    .command("restart")
    .description("restart a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .option("--wait", "wait for restart completion")
    .action(
      async (opts: { project?: string; wait?: boolean }, command: Command) => {
        await withContext(command, "project restart", async (ctx) => {
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const op = await ctx.hub.projects.restart({
            project_id: ws.project_id,
            restart_request_id: uuid(),
            wait: false,
          });

          if (opts.wait) {
            const summary = await waitForLro(ctx, op.op_id, {
              timeoutMs: ctx.timeoutMs,
              pollMs: ctx.pollMs,
            });
            if (summary.timedOut && !projectStartSucceeded(summary)) {
              throw new Error(
                `timeout waiting for restart op ${op.op_id}; last status=${summary.status}`,
              );
            }
            if (!projectStartSucceeded(summary)) {
              throw new Error(
                projectStartFailureMessage({ action: "restart", summary }),
              );
            }
            return {
              project_id: ws.project_id,
              op_id: op.op_id,
              status: summary.status,
            };
          }

          return {
            project_id: ws.project_id,
            op_id: op.op_id,
            status: "queued",
          };
        });
      },
    );

  project
    .command("exec [command...]")
    .description("execute a command in a project (defaults to context)")
    .option("-w, --project <project>", "project id or name")
    .option("--timeout <seconds>", "command timeout seconds", "60")
    .option("--path <path>", "working path inside project")
    .option("--bash", "treat command as a bash command string")
    .option("--async", "start execution asynchronously and return a job id")
    .option(
      "--wait",
      "when used with --async or --job-id, wait for completion and return final status/output",
    )
    .option("--job-id <id>", "fetch or wait on an existing async execution job")
    .option(
      "--poll-ms <duration>",
      "poll interval for async wait mode (e.g. 250ms, 2s)",
      "1s",
    )
    .action(
      async (
        commandArgs: string[],
        opts: {
          project?: string;
          timeout?: string;
          path?: string;
          bash?: boolean;
          async?: boolean;
          wait?: boolean;
          jobId?: string;
          pollMs?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "project exec", async (ctx) => {
          const execArgs = Array.isArray(commandArgs)
            ? commandArgs
            : commandArgs
              ? [commandArgs]
              : [];
          const jobId = `${opts.jobId ?? ""}`.trim();
          const wantsAsync = !!opts.async;
          const wantsWait = !!opts.wait;
          if (jobId && execArgs.length) {
            throw new Error("do not pass a command when using --job-id");
          }
          if (jobId && wantsAsync) {
            throw new Error("do not combine --job-id with --async");
          }
          if (!jobId && !execArgs.length) {
            throw new Error("command is required unless --job-id is provided");
          }
          if (wantsWait && !jobId && !wantsAsync) {
            throw new Error("--wait requires --async or --job-id");
          }
          const pollMs = Math.max(100, durationToMs(opts.pollMs, ctx.pollMs));

          const fetchAsyncExecResult = async (
            existingJobId: string,
            api: {
              system: {
                exec: (opts: {
                  async_get: string;
                }) => Promise<ExecuteCodeOutput>;
              };
            },
          ): Promise<ExecuteCodeOutput> =>
            await api.system.exec({ async_get: existingJobId });

          const waitForAsyncExecResult = async (
            existingJobId: string,
            projectId: string,
          ): Promise<ExecuteCodeOutput> => {
            const started = Date.now();
            let last: ExecuteCodeOutput | undefined;
            while (Date.now() - started <= ctx.timeoutMs) {
              try {
                // Re-resolve the scoped connection as its authorization lease expires.
                // Only status reads may be retried; never resubmit the command.
                const { api } = await resolveProjectProjectApi(ctx, projectId);
                last = await fetchAsyncExecResult(existingJobId, api);
              } catch (error) {
                if ((error as { code?: string })?.code !== "CONNECTION_LOST") {
                  throw Object.assign(
                    new Error(
                      `Unable to read exec job ${existingJobId}. Resume with project exec --project ${projectId} --job-id ${existingJobId} --wait. The command was not resubmitted.`,
                    ),
                    { cause: error, code: (error as { code?: unknown })?.code },
                  );
                }
                await sleep(Math.max(100, pollMs));
                continue;
              }
              if (
                !isAsyncExecOutput(last) ||
                isTerminalAsyncStatus(last.status)
              ) {
                return last;
              }
              await sleep(pollMs);
            }
            const lastStatus =
              last && isAsyncExecOutput(last) ? last.status : "unknown";
            throw new Error(
              `timeout waiting for exec job ${existingJobId}; last status=${lastStatus}. Resume with project exec --project ${projectId} --job-id ${existingJobId} --wait. The command was not resubmitted.`,
            );
          };

          let result: ExecuteCodeOutput;
          let ws:
            | {
                project_id: string;
                title: string;
                host_id: string | null;
              }
            | undefined;
          if (jobId) {
            const resolved = await resolveProjectProjectApi(ctx, opts.project);
            ws = resolved.project;
            result = wantsWait
              ? await waitForAsyncExecResult(jobId, resolved.project.project_id)
              : await fetchAsyncExecResult(jobId, resolved.api);
          } else {
            const timeout = getProjectExecTimeoutSeconds(
              getProjectExecArgv(command),
            );
            const [first, ...rest] = execArgs;
            if (wantsAsync) {
              const resolved = await resolveProjectProjectApi(
                ctx,
                opts.project,
              );
              ws = resolved.project;
              result = await resolved.api.system.exec(
                opts.bash
                  ? {
                      command: execArgs.join(" "),
                      bash: true,
                      timeout,
                      err_on_exit: false,
                      path: opts.path,
                      async_call: true,
                    }
                  : {
                      command: first,
                      args: rest,
                      bash: false,
                      timeout,
                      err_on_exit: false,
                      path: opts.path,
                      async_call: true,
                    },
              );
              if (wantsWait && isAsyncExecOutput(result)) {
                result = await waitForAsyncExecResult(
                  result.job_id,
                  resolved.project.project_id,
                );
              }
            } else {
              const commandTimeoutMs = Math.max(
                30_000,
                Math.ceil(timeout * 1000) + 5_000,
              );
              const prevTimeoutMs = ctx.timeoutMs;
              const prevRpcTimeoutMs = ctx.rpcTimeoutMs;
              ctx.timeoutMs = Math.max(prevTimeoutMs, commandTimeoutMs);
              ctx.rpcTimeoutMs = Math.max(prevRpcTimeoutMs, commandTimeoutMs);
              try {
                const resolved = await resolveProjectProjectApi(
                  ctx,
                  opts.project,
                );
                ws = resolved.project;
                const scoped = !!apiKeyForProject(
                  ctx,
                  resolved.project.project_id,
                );
                result = await resolved.api.system.exec(
                  opts.bash
                    ? {
                        command: execArgs.join(" "),
                        bash: true,
                        timeout,
                        err_on_exit: false,
                        path: opts.path,
                        ...(scoped ? { async_call: true } : {}),
                      }
                    : {
                        command: first,
                        args: rest,
                        bash: false,
                        timeout,
                        err_on_exit: false,
                        path: opts.path,
                        ...(scoped ? { async_call: true } : {}),
                      },
                );
                if (scoped && isAsyncExecOutput(result)) {
                  ctx.rpcTimeoutMs = prevRpcTimeoutMs;
                  const completed = await waitForAsyncExecResult(
                    result.job_id,
                    resolved.project.project_id,
                  );
                  result = {
                    type: "blocking",
                    stdout: completed.stdout,
                    stderr: completed.stderr,
                    exit_code: completed.exit_code,
                  };
                }
              } finally {
                ctx.timeoutMs = prevTimeoutMs;
                ctx.rpcTimeoutMs = prevRpcTimeoutMs;
              }
            }
          }

          const shouldWriteOutput =
            !ctx.globals.json &&
            ctx.globals.output !== "json" &&
            (!isAsyncExecOutput(result) ||
              isTerminalAsyncStatus(result.status));
          if (shouldWriteOutput) {
            if (result.stdout) process.stdout.write(result.stdout);
            if (result.stderr) process.stderr.write(result.stderr);
            if (result.exit_code !== 0) {
              process.exitCode = result.exit_code;
            }
          }

          return {
            project_id: ws!.project_id,
            ...result,
          };
        });
      },
    );
}

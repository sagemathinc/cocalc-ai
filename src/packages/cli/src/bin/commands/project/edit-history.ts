/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
cocalc project edit-history: a project's edit history and logs (its persist
streams, conat/project/persist-storage.ts), which its users can't reach as
files: what they take, and deleting or trimming them to free space.
*/

import { Command } from "commander";
import {
  applyPersistStorageInChunks,
  PERSIST_STORAGE_APPLY_TIMEOUT_MS,
  retentionPolicyApplies,
  type PersistRetentionPolicy,
  type PersistStorageAction,
  type PersistStorageList,
  type PersistStreamInfo,
  type PersistStreamKind,
} from "@cocalc/conat/project/persist-storage";
import { writeFile } from "node:fs/promises";
import {
  EDIT_HISTORY_FORMAT,
  EDIT_HISTORY_FORMAT_VERSION,
  fileEditHistory,
  HISTORY_FORMAT_DESCRIPTION,
  homeNotReportedWarning,
  INCOMPLETE_WARNING,
  openHistoryDoc,
  projectHomeDirectory,
} from "@cocalc/conat/sync-doc/history-export";
import { humanSize } from "@cocalc/util/misc";
import type { ProjectCommandDeps } from "../project";

const KINDS: PersistStreamKind[] = [
  "edit-history",
  "agent-log",
  "notebook",
  "project",
  "other",
];

// enough to see every stream of a project when choosing what to clean up
const ALL = 10_000;

function wantsJson(ctx: any): boolean {
  return !!ctx?.globals?.json || ctx?.globals?.output === "json";
}

function parseKind(kind?: string): PersistStreamKind | undefined {
  if (kind == null) return;
  if (!KINDS.includes(kind as PersistStreamKind)) {
    throw new Error(`--kind must be one of ${KINDS.join(", ")}`);
  }
  return kind as PersistStreamKind;
}

function row(stream: PersistStreamInfo) {
  return {
    name: stream.name,
    kind: stream.kind,
    size: humanSize(stream.bytes),
    reclaimable: stream.reclaimable ? humanSize(stream.reclaimable) : "",
    modified: new Date(stream.modified).toISOString(),
    document: stream.document ?? "",
    document_exists:
      stream.document_exists == null
        ? ""
        : stream.document_exists
          ? "yes"
          : "no",
  };
}

// The streams `targets` mean: stream names as `list` shows them, or the
// paths of documents (all of their streams, or those of `kind`).
export function selectStreams({
  streams,
  targets,
  kind,
}: {
  streams: PersistStreamInfo[];
  targets: string[];
  kind?: PersistStreamKind;
}): PersistStreamInfo[] {
  const selected: PersistStreamInfo[] = [];
  for (const target of targets) {
    const matches = streams.filter(
      (s) =>
        (s.name === target || s.document === target) &&
        (kind == null || s.kind === kind),
    );
    if (matches.length === 0) {
      throw new Error(`no stream or document ${target} in this project`);
    }
    for (const s of matches) {
      if (!selected.includes(s)) selected.push(s);
    }
  }
  return selected;
}

// What `trim` does to `selected`: drops entries before `before` from logs
// (never from an edit history), and the archived history of edit histories;
// a stream the request doesn't apply to is left out.
export function trimActions({
  selected,
  before,
  archived,
}: {
  selected: PersistStreamInfo[];
  before?: number;
  archived?: boolean;
}): PersistStorageAction[] {
  const actions: PersistStorageAction[] = [];
  for (const s of selected) {
    for (const policy of policiesFor({ before, archived })) {
      if (retentionPolicyApplies(policy, s.kind)) {
        actions.push({ op: "trim", name: s.name, policy });
      }
    }
  }
  if (actions.length === 0) {
    throw new Error(
      before != null
        ? "nothing to trim: --older-than applies to agent and project logs (use --archived for edit histories)"
        : "nothing to trim: --archived applies to edit histories",
    );
  }
  return actions;
}

// The retention policies the CLI's flags ask for.
function policiesFor({
  before,
  archived,
}: {
  before?: number;
  archived?: boolean;
}): PersistRetentionPolicy[] {
  const policies: PersistRetentionPolicy[] = [];
  if (before != null) policies.push({ kind: "since", since: before });
  if (archived) policies.push({ kind: "without-archived" });
  return policies;
}

// What `cleanup` does: deletes the streams of documents that no longer exist
// (if they still don't when it runs), and trims those the policies apply to.
export function cleanupActions({
  streams,
  deletedDocuments,
  before,
  archived,
}: {
  streams: PersistStreamInfo[];
  deletedDocuments?: boolean;
  before?: number;
  archived?: boolean;
}): PersistStorageAction[] {
  const actions: PersistStorageAction[] = [];
  for (const s of streams) {
    if (deletedDocuments && s.document_exists === false) {
      actions.push({ op: "delete", name: s.name, ifDocumentMissing: true });
      continue;
    }
    for (const policy of policiesFor({ before, archived })) {
      if (retentionPolicyApplies(policy, s.kind)) {
        actions.push({ op: "trim", name: s.name, policy });
      }
    }
  }
  return actions;
}

export function registerProjectEditHistoryCommands(
  project: Command,
  deps: ProjectCommandDeps,
): void {
  const {
    withContext,
    resolveProjectFromArgOrContext,
    resolveProjectConatClient,
    durationToMs,
    parsePositiveInteger,
  } = deps;

  // the time (ms) `duration` (e.g., "30d") ago
  const olderThan = (duration?: string): number | undefined => {
    if (duration == null) return;
    const ms = Number(durationToMs(duration));
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error(`invalid --older-than: ${duration}`);
    }
    return Date.now() - ms;
  };

  const list = async (
    ctx: any,
    project_id: string,
    limit = ALL,
  ): Promise<PersistStorageList> => {
    const result = (await ctx.hub.projects.listProjectPersistStorage({
      project_id,
      limit,
    })) as PersistStorageList;
    if (!result.supported) {
      throw new Error(
        "this project's edit history is in its home, with its other files",
      );
    }
    return result;
  };

  const apply = async (
    ctx: any,
    project_id: string,
    actions: PersistStorageAction[],
    dryRun?: boolean,
  ) => {
    if (dryRun || actions.length === 0) {
      return { project_id, dry_run: !!dryRun, would_apply: actions };
    }
    const result = await applyPersistStorageInChunks(
      actions,
      async (chunk) =>
        await ctx.hub.projects.applyProjectPersistStorage({
          project_id,
          actions: chunk,
          timeout: PERSIST_STORAGE_APPLY_TIMEOUT_MS,
        }),
    );
    return {
      project_id,
      freed: humanSize(result.freed),
      freed_bytes: result.freed,
      failed: result.results.filter((r) => !r.ok).length,
      skipped: result.results.filter((r) => r.skipped).length,
      results: result.results,
    };
  };

  const history = project
    .command("edit-history")
    .description(
      "a project's edit history and logs (TimeTravel, agent logs, notebook state): list, export, delete, trim",
    );

  history
    .command("export <path>")
    .description(
      "export a file's edit history (TimeTravel) as JSON: every change (when, by whom, the patch) and the whole document every 100 versions; path is absolute or relative to the project's home",
    )
    .option("-w, --project <project>", "project id or name")
    .option(
      "-o, --output <file>",
      "write the history to this local file (and print a summary)",
    )
    .action(
      async (
        path: string,
        opts: { project?: string; output?: string },
        command: Command,
      ) => {
        await withContext(
          command,
          "project edit-history export",
          async (ctx) => {
            const { project, client } = await resolveProjectConatClient(
              ctx,
              opts.project,
            );
            const project_id = project.project_id;
            const warnings: string[] = [];
            let home = "/";
            if (!path.startsWith("/")) {
              const resolved = await projectHomeDirectory({
                client,
                project_id,
              });
              home = resolved.home;
              if (!resolved.reported) {
                warnings.push(homeNotReportedWarning(home));
              }
            }
            const file = await fileEditHistory({
              project_id,
              path,
              home,
              open: async ({ doc }) =>
                await openHistoryDoc({ client, project_id, doc }),
            });
            if (file.error != null) {
              throw new Error(`${path}: ${file.error}`);
            }
            if (file.complete === false) warnings.push(INCOMPLETE_WARNING);
            for (const warning of warnings) {
              process.stderr.write(`warning: ${warning}\n`);
            }
            const result = {
              format: EDIT_HISTORY_FORMAT,
              format_version: EDIT_HISTORY_FORMAT_VERSION,
              exported: new Date().toISOString(),
              project_id,
              description: HISTORY_FORMAT_DESCRIPTION,
              ...file,
              ...(warnings.length > 0 ? { warnings } : {}),
            };
            if (opts.output == null) {
              return result;
            }
            await writeFile(opts.output, JSON.stringify(result));
            return {
              project_id,
              path,
              output: opts.output,
              versions: file.versions?.length ?? 0,
              complete: file.complete,
              ...(warnings.length > 0 ? { warnings } : {}),
            };
          },
        );
      },
    );

  history
    .command("list")
    .description("list the project's edit history and logs, largest first")
    .option("-w, --project <project>", "project id or name")
    .option("--kind <kind>", `only one kind: ${KINDS.join(", ")}`)
    .option("--limit <n>", "at most this many", "50")
    .option(
      "--deleted-documents",
      "only the history of documents that no longer exist",
    )
    .action(
      async (
        opts: {
          project?: string;
          kind?: string;
          limit?: string;
          deletedDocuments?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "project edit-history list", async (ctx) => {
          const kind = parseKind(opts.kind);
          const limit = parsePositiveInteger(opts.limit, 50, "--limit");
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const result = await list(ctx, ws.project_id);
          const streams = result.streams
            .filter((s) => kind == null || s.kind === kind)
            .filter(
              (s) => !opts.deletedDocuments || s.document_exists === false,
            )
            .slice(0, limit);
          if (wantsJson(ctx)) {
            return { project_id: ws.project_id, ...result, streams };
          }
          return [
            {
              name: "(total)",
              kind: "",
              size: humanSize(result.total.bytes),
              reclaimable: "",
              modified: "",
              document: `${result.total.count} streams`,
              document_exists: "",
            },
            ...streams.map(row),
          ];
        });
      },
    );

  history
    .command("delete <targets...>")
    .description(
      "delete streams entirely (names from `list`, or document paths); open documents reload",
    )
    .option("-w, --project <project>", "project id or name")
    .option("--kind <kind>", "with document paths: only this kind")
    .option("--dry-run", "only show what would be deleted")
    .action(
      async (
        targets: string[],
        opts: { project?: string; kind?: string; dryRun?: boolean },
        command: Command,
      ) => {
        await withContext(
          command,
          "project edit-history delete",
          async (ctx) => {
            const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
            const { streams } = await list(ctx, ws.project_id);
            const selected = selectStreams({
              streams,
              targets,
              kind: parseKind(opts.kind),
            });
            return await apply(
              ctx,
              ws.project_id,
              selected.map((s) => ({ op: "delete" as const, name: s.name })),
              opts.dryRun,
            );
          },
        );
      },
    );

  history
    .command("trim <targets...>")
    .description(
      "keep what's recent: drop log entries older than a time, or a document's archived history",
    )
    .option("-w, --project <project>", "project id or name")
    .option("--kind <kind>", "with document paths: only this kind")
    .option(
      "--older-than <duration>",
      "drop agent and project log entries older than this, e.g. 30d",
    )
    .option("--archived", "drop the archived history of edit histories")
    .option("--dry-run", "only show what would be trimmed")
    .action(
      async (
        targets: string[],
        opts: {
          project?: string;
          kind?: string;
          olderThan?: string;
          archived?: boolean;
          dryRun?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "project edit-history trim", async (ctx) => {
          if (!opts.olderThan && !opts.archived) {
            throw new Error("say what to drop: --older-than and/or --archived");
          }
          const before = olderThan(opts.olderThan);
          const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
          const { streams } = await list(ctx, ws.project_id);
          const selected = selectStreams({
            streams,
            targets,
            kind: parseKind(opts.kind),
          });
          return await apply(
            ctx,
            ws.project_id,
            trimActions({ selected, before, archived: opts.archived }),
            opts.dryRun,
          );
        });
      },
    );

  history
    .command("cleanup")
    .description(
      "free space: delete the history of deleted documents, and/or trim old log entries and archived history",
    )
    .option("-w, --project <project>", "project id or name")
    .option(
      "--deleted-documents",
      "delete the history of documents that no longer exist (if they still don't when it runs)",
    )
    .option(
      "--older-than <duration>",
      "trim agent and project log entries older than this, e.g. 30d",
    )
    .option("--archived", "drop the archived history of every document")
    .option("--dry-run", "only show what would be done")
    .action(
      async (
        opts: {
          project?: string;
          deletedDocuments?: boolean;
          olderThan?: string;
          archived?: boolean;
          dryRun?: boolean;
        },
        command: Command,
      ) => {
        await withContext(
          command,
          "project edit-history cleanup",
          async (ctx) => {
            if (!opts.deletedDocuments && !opts.olderThan && !opts.archived) {
              throw new Error(
                "say what to clean up: --deleted-documents, --older-than and/or --archived",
              );
            }
            const before = olderThan(opts.olderThan);
            const ws = await resolveProjectFromArgOrContext(ctx, opts.project);
            const { streams, truncated } = await list(ctx, ws.project_id);
            if (truncated) {
              process.stderr.write(
                `this project has more than ${streams.length} streams: this only cleans up the largest ${streams.length}\n`,
              );
            }
            return await apply(
              ctx,
              ws.project_id,
              cleanupActions({
                streams,
                deletedDocuments: opts.deletedDocuments,
                before,
                archived: opts.archived,
              }),
              opts.dryRun,
            );
          },
        );
      },
    );
}

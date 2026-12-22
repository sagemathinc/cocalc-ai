import { Command } from "commander";
import {
  agentSendExitCode,
  agentSendSummary,
  sendAgentMessage,
} from "../../core/agent-send";
import { registerChatAgentCommands } from "./chat-agents";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubPrArtifactPayload } from "../../core/github-pr-artifact";
import { checkTodo, isTodoPath, todoFileWarnings } from "../../core/todo-check";

import type { ProjectCommandDeps } from "../project";

function normalizePath(value?: string): string {
  const path = `${value ?? ""}`.trim();
  if (!path) throw new Error("--path is required");
  return path;
}

function normalizeThreadId(value?: string): string {
  const threadId = `${value ?? ""}`.trim();
  if (!threadId) throw new Error("--thread-id is required");
  return threadId;
}

// A card for an app that does not exist only ever shows an error; agents
// asked for "a browser artifact" must start the real thing.
async function assertArtifactAppExists(
  deps: ProjectCommandDeps,
  ctx: any,
  project: string | undefined,
  id: string,
): Promise<void> {
  const { api } = await deps.resolveProjectProjectApi(ctx, project);
  try {
    await api.apps.getAppSpec(id);
  } catch {
    throw Error(
      `There is no app "${id}" in this project, so its card could not show anything. For a live browser card run \`cocalc project browser start\` (then \`browser goto <url>\`); for a live terminal card run \`cocalc project terminal start\`. Both publish their card.`,
    );
  }
}

export function registerProjectChatCommands(
  project: Command,
  deps: ProjectCommandDeps,
): void {
  const {
    withContext,
    buildCodexSessionConfig,
    projectChatThreadCreateData,
    projectChatThreadStatusData,
    projectChatThreadSetModelData,
    projectChatActivityData,
    projectChatSendData,
    readAllStdin,
  } = deps;

  const chat = project.command("chat").description("project chat operations");
  registerChatAgentCommands(chat, deps);

  const artifact = chat
    .command("artifact")
    .description(
      "experimental Markdown, file-reference, proposed-action, GitHub PR, and commit artifacts with shared appearance",
    );
  artifact
    .command("validate")
    .description(
      "check a .todo.json todo list the way its card reads it; prints every warning, exits 1 if the card cannot show it",
    )
    .argument("<file>", "local path of the .todo.json file")
    .action(async (file: string, _opts, command: Command) => {
      const check = checkTodo(await readFile(file, "utf8"));
      deps.emitSuccess(
        { globals: deps.globalsFrom(command) },
        "project chat artifact validate",
        { path: file, ...check },
      );
      if (!check.readable) process.exitCode = 1;
    });
  artifact
    .command("publish")
    .description(
      "publish a reviewable result using current turn context; returns verified card and retry identity",
    )
    .option("-w, --project <project>", "target project")
    .option("--path <path>", "chat path (defaults to COCALC_CODEX_CHAT_PATH)")
    .option(
      "--thread-id <id>",
      "originating thread (defaults to COCALC_CODEX_THREAD_ID)",
    )
    .option(
      "--message-date <date>",
      "exact producing timestamp (defaults to COCALC_CODEX_MESSAGE_DATE)",
    )
    .option(
      "--source <path>",
      "absolute project file path to preview, including plans and images",
    )
    .option(
      "--commit <revision>",
      "pin a commit resolved from the local repository",
    )
    .option(
      "--github-pr <pr>",
      "publish a GitHub PR card from GitHub via gh: 123, owner/name#123 or a PR URL",
    )
    .option(
      "--repo <path>",
      "local repository/worktree for --commit and --github-pr",
      process.cwd(),
    )
    .option(
      "--file <path>",
      "publication JSON: title, markdown, optional file/actions/github_pr/commit/app/theme; - for stdin",
    )
    .option(
      "--title <title>",
      "card title (defaults to filename or commit subject for shortcuts)",
    )
    .option(
      "--update <id>",
      "update this artifact; requires --base from a prior read",
    )
    .option(
      "--base <base>",
      "reviewed update base; never automatically rebased",
    )
    .option(
      "--experimental",
      "explicitly enable publication outside a workbench-enabled turn",
    )
    .action(async (opts, command: Command) => {
      await withContext(
        command,
        "project chat artifact publish",
        async (ctx) => {
          if (!opts.experimental && process.env.COCALC_WORKBENCH !== "1")
            throw Error(
              "Publication requires a workbench-enabled turn or --experimental",
            );
          if (
            [opts.source, opts.commit, opts.githubPr, opts.file].filter(Boolean)
              .length !== 1
          )
            throw Error(
              "Choose exactly one of --source, --commit, --github-pr, --file",
            );
          let payload: any;
          if (opts.source) {
            if (!opts.source.startsWith("/"))
              throw Error("--source must be an absolute project file path");
            payload = {
              title: basename(opts.source),
              file: { path: opts.source },
            };
          } else if (opts.githubPr) {
            payload = await githubPrArtifactPayload({
              ref: opts.githubPr,
              repoDir: resolve(opts.repo),
              run: async (command, args, cwd) =>
                (
                  await promisify(execFile)(command, args, {
                    cwd,
                    maxBuffer: 4 * 1024 * 1024,
                  })
                ).stdout.trim(),
            });
          } else if (opts.commit) {
            const git = async (...args: string[]) =>
              (
                await promisify(execFile)("git", args, {
                  cwd: resolve(opts.repo),
                  maxBuffer: 1024 * 1024,
                })
              ).stdout.trim();
            const sha = await git(
              "rev-parse",
              "--verify",
              "--end-of-options",
              `${opts.commit}^{commit}`,
            );
            payload = {
              title: await git("show", "-s", "--format=%s", sha),
              commit: {
                sha,
                path: await git("rev-parse", "--show-toplevel"),
                common_directory: await git(
                  "rev-parse",
                  "--path-format=absolute",
                  "--git-common-dir",
                ),
              },
            };
          } else {
            let source = "";
            if (opts.file === "-") {
              const chunks: Buffer[] = [];
              let size = 0;
              for await (const chunk of process.stdin) {
                const b = Buffer.from(chunk);
                size += b.length;
                if (size > 128 * 1024)
                  throw Error("artifact payload exceeds 128 KiB");
                chunks.push(b);
              }
              source = Buffer.concat(chunks).toString("utf8");
            } else source = await readFile(opts.file, "utf8");
            if (Buffer.byteLength(source) > 128 * 1024)
              throw Error("artifact payload exceeds 128 KiB");
            payload = JSON.parse(source);
          }
          if (opts.title) payload.title = opts.title;
          if (opts.base !== undefined) payload.base = opts.base;
          if (payload.app?.id)
            await assertArtifactAppExists(
              deps,
              ctx,
              opts.project,
              `${payload.app.id}`,
            );
          // A todo list still publishes with slips in it; the writer hears
          // about them here rather than the person on the card.
          const todoWarnings =
            opts.source && isTodoPath(opts.source)
              ? await todoFileWarnings(opts.source)
              : [];
          const result = await deps.projectChatArtifactData({
            ctx,
            action: "publish",
            experimental: true,
            projectIdentifier: opts.project,
            path: normalizePath(
              opts.path ?? process.env.COCALC_CODEX_CHAT_PATH,
            ),
            threadId: normalizeThreadId(
              opts.threadId ?? process.env.COCALC_CODEX_THREAD_ID,
            ),
            messageDate:
              opts.messageDate ?? process.env.COCALC_CODEX_MESSAGE_DATE,
            artifactId: opts.update,
            payload,
          });
          return todoWarnings.length
            ? { ...result, todo_warnings: todoWarnings }
            : result;
        },
        { projectOnly: { projectIdentifier: opts.project } },
      );
    });
  for (const action of [
    "create",
    "update",
    "read",
    "list",
    "context",
  ] as const) {
    artifact
      .command(action)
      .requiredOption("--path <path>", "chat document path")
      .requiredOption("--thread-id <id>", "originating thread")
      .option("-w, --project <project>", "project id or name")
      .option("--artifact-id <id>", "stable artifact id (required except list)")
      .option("--operation-id <id>", "read an exact published snapshot")
      .option(
        "--message-date <date>",
        "exact producing message timestamp for context",
      )
      .option(
        "--file <path>",
        "JSON publication payload (Markdown, or one of file, actions, github_pr, commit, app, terminal; optional theme); - for stdin. See exec-api for payload types",
      )
      .option("--experimental", "opt into prototype artifact writes")
      .action(async (opts, command: Command) => {
        await withContext(
          command,
          `project chat artifact ${action}`,
          async (ctx) => {
            if (action !== "list" && action !== "context" && !opts.artifactId)
              throw Error("--artifact-id is required");
            let payload;
            if (action === "create" || action === "update") {
              if (!opts.file)
                throw Error(
                  "--file <path> (or --file - for stdin) is required",
                );
              let source: string;
              if (opts.file === "-") {
                const chunks: Buffer[] = [];
                let size = 0;
                for await (const chunk of process.stdin) {
                  const buffer = Buffer.from(chunk);
                  size += buffer.length;
                  if (size > 128 * 1024)
                    throw Error("artifact payload exceeds 128 KiB");
                  chunks.push(buffer);
                }
                source = Buffer.concat(chunks).toString("utf8");
              } else {
                source = await readFile(opts.file, "utf8");
              }
              if (Buffer.byteLength(source) > 128 * 1024)
                throw Error("artifact payload exceeds 128 KiB");
              payload = JSON.parse(source);
            }
            return deps.projectChatArtifactData({
              ctx,
              action,
              projectIdentifier: opts.project,
              path: normalizePath(opts.path),
              threadId: normalizeThreadId(opts.threadId),
              artifactId: opts.artifactId,
              operationId: opts.operationId,
              messageDate: opts.messageDate,
              experimental: opts.experimental,
              payload,
            });
          },
          { projectOnly: { projectIdentifier: opts.project } },
        );
      });
  }

  const thread = chat.command("thread").description("project chat threads");

  chat
    .command("send")
    .description(
      "send to an existing Codex thread, or (with --to) to another agent; for agents prefer `cocalc agent send`",
    )
    .addHelpText(
      "after",
      `
Two kinds of send share this command:
  To another agent in your Agent Networks (uses this runtime's agent identity):
    --to NAME, or --rpc --to-agent ID --agent-network TITLE;
    also --attach, --attempt-id, --agent-network, --external-agent.
    The same as: cocalc agent send NAME [message] (see cocalc agent --help).
  To a Codex thread as a human user (not available inside an agent runtime):
    --path and --thread-id (with -w/--project), plus --guidance.
--stdin and the message arguments work for both.`,
    )
    .argument(
      "[message...]",
      "message text (use --stdin for multiline text or JSON)",
    )
    .option("--path <path>", "chat document path inside the project")
    .option(
      "--thread-id <id>",
      "thread id from 'project chat thread list' or Codex settings",
    )
    .option("-w, --project <project>", "project id or name")
    .option(
      "--to <name>",
      "exact personal agent name or selected @mention; uses scoped RPC",
    )
    .option(
      "--to-agent <id>",
      "registered target agent; requires a runtime identity credential",
    )
    .option(
      "--request-id <uuid>",
      "stable idempotency key for identity sends and receipt lookup",
    )
    .option("--stdin", "read the message from standard input")
    .option(
      "--attach <path>",
      "attach a file (repeatable; same-project live references, cross-project snapshots up to 32 MiB total)",
      (value: string, paths: string[]) => [...paths, value],
      [],
    )
    .option("--rpc", "send one network-authorized attempt (no retries)")
    .option(
      "--external-agent <profile>",
      "use only this network-enrolled external agent profile",
    )
    .option(
      "--attempt-id <uuid>",
      "attempt identifier; deliberate retries require a NEW identifier",
    )
    .option(
      "--agent-network <title-or-uuid>",
      "exact Agent Network title (or internal id) when disambiguation is needed",
    )
    .option(
      "--guidance",
      "guide the running turn if possible; otherwise start a normal turn",
    )
    .action(
      async (
        message: string[],
        opts: {
          path: string;
          threadId: string;
          project?: string;
          stdin?: boolean;
          guidance?: boolean;
          toAgent?: string;
          to?: string;
          requestId?: string;
          rpc?: boolean;
          externalAgent?: string;
          attemptId?: string;
          agentNetwork?: string;
          attach?: string[];
        },
        command: Command,
      ) => {
        if (opts.stdin && message.length)
          throw new Error("use either message arguments or --stdin, not both");
        const prompt = opts.stdin ? await readAllStdin() : message.join(" ");
        if (!prompt.trim()) throw new Error("message must not be empty");
        if (opts.rpc || opts.to || opts.externalAgent) {
          if (opts.guidance)
            throw new Error(
              "Agent delivery is determined by --agent-network; --guidance is not accepted",
            );
          if (
            (!opts.toAgent && !opts.to) ||
            (opts.toAgent && opts.to) ||
            opts.requestId ||
            opts.project ||
            opts.path ||
            opts.threadId
          )
            throw new Error(
              "Use --to name or --rpc --to-agent ID, not both; cannot use legacy --request-id or project/path/thread options",
            );
          const globals = deps.globalsFrom(command);
          const sent = await sendAgentMessage({
            body: prompt,
            to: opts.to,
            toAgent: opts.toAgent,
            agentNetwork: opts.agentNetwork,
            attach: opts.attach,
            attemptId: opts.attemptId,
            externalAgent: opts.externalAgent,
            api: globals.api,
          });
          deps.emitSuccess({ globals }, "project chat send", {
            summary: agentSendSummary(sent),
            ...sent.outcome,
          });
          process.exitCode = agentSendExitCode(sent.outcome.outcome);
          return;
        }
        if (opts.attemptId) throw new Error("--attempt-id requires --rpc");
        if (opts.attach?.length)
          throw new Error(
            "--attach requires a scoped agent send with --to or --rpc",
          );
        if (
          opts.toAgent ||
          opts.requestId ||
          process.env.COCALC_AGENT_IDENTITY_FILE
        )
          throw new Error(
            "Scoped agent sends require --rpc and --to-agent; legacy delivery is retired",
          );
        await withContext(command, "project chat send", async (ctx) => {
          return await projectChatSendData({
            ctx,
            projectIdentifier: opts.project,
            path: normalizePath(opts.path),
            threadId: normalizeThreadId(opts.threadId),
            prompt,
            guidance: opts.guidance,
          });
        });
      },
    );

  thread
    .command("list")
    .description("list thread IDs, names, and agent kinds in a .chat document")
    .requiredOption("--path <path>", "chat document path inside the project")
    .option("-w, --project <project>", "project id or name")
    .action(
      async (opts: { path: string; project?: string }, command: Command) => {
        await withContext(command, "project chat thread list", async (ctx) => {
          const result = await projectChatThreadStatusData({
            ctx,
            projectIdentifier: opts.project,
            path: normalizePath(opts.path),
          });
          return result.threads.map(
            ({
              thread_id,
              name,
              agent_kind,
              archived,
            }: {
              thread_id: string;
              name: string | null;
              agent_kind: string | null;
              archived: boolean;
            }) => ({ thread_id, name, agent_kind, archived }),
          );
        });
      },
    );

  thread
    .command("create")
    .description("create a thread in a .chat document")
    .requiredOption("--path <path>", "chat document path inside the project")
    .option("-w, --project <project>", "project id or name")
    .option("--thread-id <id>", "explicit thread id (defaults to random uuid)")
    .option("--name <name>", "thread display name")
    .option("--agent-kind <kind>", "agent kind (acp|llm|none)", "acp")
    .option(
      "--agent-mode <mode>",
      "agent mode (interactive|single_turn)",
      "interactive",
    )
    .option("--agent-model <model>", "agent model label shown in the UI")
    .option("--model <model>", "Codex model name for ACP threads")
    .option(
      "--reasoning <level>",
      "reasoning level (low|medium|high|extra_high|max|ultra)",
    )
    .option(
      "--service-tier <tier>",
      "codex service tier (standard|fast); standard is the default",
    )
    .option("--fast", "use Codex Fast mode with higher credit usage")
    .option(
      "--session-mode <mode>",
      "session mode (auto|read-only|workspace-write|full-access)",
    )
    .option("--workdir <path>", "working directory inside project")
    .action(
      async (
        opts: {
          path: string;
          project?: string;
          threadId?: string;
          name?: string;
          agentKind?: "acp" | "llm" | "none";
          agentMode?: "interactive" | "single_turn";
          agentModel?: string;
          model?: string;
          reasoning?: string;
          serviceTier?: string;
          fast?: boolean;
          sessionMode?: string;
          workdir?: string;
        },
        command: Command,
      ) => {
        await withContext(
          command,
          "project chat thread create",
          async (ctx) => {
            const acpConfig =
              opts.agentKind === "acp"
                ? buildCodexSessionConfig({
                    model: opts.model,
                    reasoning: opts.reasoning,
                    serviceTier: opts.serviceTier,
                    fast: opts.fast,
                    sessionMode: opts.sessionMode,
                    workdir: opts.workdir,
                  })
                : undefined;
            return await projectChatThreadCreateData({
              ctx,
              projectIdentifier: opts.project,
              path: normalizePath(opts.path),
              threadId: opts.threadId,
              name: opts.name,
              agentKind: opts.agentKind,
              agentModel:
                opts.agentModel ??
                (opts.agentKind === "acp" ? opts.model : undefined),
              agentMode: opts.agentMode,
              acpConfig,
            });
          },
        );
      },
    );

  thread
    .command("status")
    .description("show thread config/state for a .chat document")
    .requiredOption("--path <path>", "chat document path inside the project")
    .option("-w, --project <project>", "project id or name")
    .option("--thread-id <id>", "specific thread id (omit to list all threads)")
    .action(
      async (
        opts: { path: string; project?: string; threadId?: string },
        command: Command,
      ) => {
        await withContext(
          command,
          "project chat thread status",
          async (ctx) => {
            return await projectChatThreadStatusData({
              ctx,
              projectIdentifier: opts.project,
              path: normalizePath(opts.path),
              threadId: opts.threadId,
            });
          },
        );
      },
    );

  thread
    .command("set-model")
    .description(
      "change the model of existing agent threads without opening them (a preview unless --commit)",
    )
    .addHelpText(
      "after",
      `
One thread:   --path P --thread-id T --to MODEL
In bulk:      --path P [--path P2 ...] --from MODEL --to MODEL
Your agents:  --agents --from MODEL --to MODEL   (every named agent, in any project)

--from matches a thread's saved model, or the model (or its display name,
e.g. "Opus 5.5") its runtime reported on its last turn. --to must be a model
the thread's host offers (Claude Code: the values its harness reported, e.g.
opus, sonnet, haiku; Codex: a current Codex model).

Claude Code saves aliases such as "opus": an alias follows the harness, so a
thread saved as "opus" runs the newest Opus its host has on its next turn,
and the name it shows ("Opus 5.5") is from its last turn until then. Those
threads are reported as "unchanged".

Threads with a running or queued turn are skipped and listed; run the
command again later. In bulk and with --agents, archived threads are
skipped; a thread you name with --thread-id is changed even if archived.
Nothing is written without --commit.`,
    )
    .option(
      "--path <path>",
      "chat document path inside the project (repeatable)",
      (value: string, paths: string[]) => [...paths, value],
      [],
    )
    .option("-w, --project <project>", "project id or name")
    .option(
      "--thread-id <id>",
      "only this thread (repeatable; needs exactly one --path)",
      (value: string, ids: string[]) => [...ids, value],
      [],
    )
    .option("--agents", "every agent you have named, in any project")
    .option("--from <model>", "only threads on this model (required in bulk)")
    .requiredOption("--to <model>", "the new model")
    .option("--commit", "write the change (default: preview only)")
    .action(
      async (
        opts: {
          path: string[];
          project?: string;
          threadId: string[];
          agents?: boolean;
          from?: string;
          to: string;
          commit?: boolean;
        },
        command: Command,
      ) => {
        if (!!opts.agents === !!opts.path.length)
          throw new Error("use either --path (one or more) or --agents");
        if (opts.threadId.length && opts.path.length !== 1)
          throw new Error("--thread-id needs exactly one --path");
        if (opts.agents && opts.project)
          throw new Error("--agents covers every project; drop -w/--project");
        if (!opts.threadId.length && !opts.from?.trim())
          throw new Error(
            "--from is required unless you name threads with --thread-id",
          );
        await withContext(
          command,
          "project chat thread set-model",
          async (ctx) => {
            const targets: {
              projectIdentifier?: string;
              path: string;
              threadIds?: string[];
              explicit?: boolean;
              busyThreadIds?: string[];
            }[] = [];
            const rows: Record<string, unknown>[] = [];
            if (opts.agents) {
              const directory = await ctx.hub.agent.listNamedAgents({});
              const byFile = new Map<string, (typeof targets)[number]>();
              for (const agent of directory?.agents ?? []) {
                const project_id = agent?.endpoint?.project_id;
                if (!project_id || !agent.path || !agent.thread_id) continue;
                if (agent.available === false) {
                  rows.push({
                    project_id,
                    path: agent.path,
                    thread_id: agent.thread_id,
                    action: "skip",
                    reason: "the agent is not available",
                  });
                  continue;
                }
                const key = `${project_id}\u0000${agent.path}`;
                const entry = byFile.get(key) ?? {
                  projectIdentifier: project_id,
                  path: agent.path,
                  threadIds: [] as string[],
                  busyThreadIds: [] as string[],
                };
                entry.threadIds!.push(agent.thread_id);
                if (
                  (agent.status?.running ?? 0) > 0 ||
                  (agent.status?.queued ?? 0) > 0
                )
                  entry.busyThreadIds!.push(agent.thread_id);
                byFile.set(key, entry);
              }
              targets.push(...byFile.values());
            } else {
              for (const path of opts.path)
                targets.push({
                  projectIdentifier: opts.project,
                  path: normalizePath(path),
                  ...(opts.threadId.length
                    ? {
                        threadIds: opts.threadId.map(normalizeThreadId),
                        explicit: true,
                      }
                    : {}),
                });
            }
            for (const target of targets) {
              let result: Record<string, unknown>;
              try {
                result = await projectChatThreadSetModelData({
                  ctx,
                  ...target,
                  from: opts.from,
                  to: opts.to,
                  commit: !!opts.commit,
                });
              } catch (err) {
                // One unreachable document does not stop the others.
                rows.push({
                  project_id: target.projectIdentifier ?? null,
                  path: target.path,
                  thread_id: target.threadIds?.join(",") ?? null,
                  action: "skip",
                  reason: `${(err as Error)?.message ?? err}`,
                });
                continue;
              }
              if (result.error) process.exitCode = 1;
              for (const thread of result.threads as Record<string, unknown>[])
                rows.push({
                  project_id: result.project_id,
                  path: result.path,
                  ...thread,
                });
            }
            return rows;
          },
        );
      },
    );

  chat
    .command("activity")
    .description("fetch persisted Codex activity log for a chat thread")
    .requiredOption("--path <path>", "chat document path inside the project")
    .requiredOption("--thread-id <id>", "thread id")
    .option(
      "--message-id <id>",
      "specific assistant message id (defaults to the latest persisted activity in the thread)",
    )
    .option("-w, --project <project>", "project id or name")
    .action(
      async (
        opts: {
          path: string;
          threadId: string;
          messageId?: string;
          project?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "project chat activity", async (ctx) => {
          return await projectChatActivityData({
            ctx,
            projectIdentifier: opts.project,
            path: normalizePath(opts.path),
            threadId: normalizeThreadId(opts.threadId),
            messageId: opts.messageId,
          });
        });
      },
    );
}

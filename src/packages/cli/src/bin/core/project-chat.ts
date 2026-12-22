import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { prepareArtifactPublication } from "./artifact-publication";

import {
  buildForkedThread,
  buildThreadConfigRecord,
  CHAT_SCHEMA_V2,
  deriveAcpLogRefs,
  planThreadFork,
  preferredThreadConfigRecord,
  threadConfigRecordKey,
  publishArtifact,
  readArtifact,
  validateArtifact,
  validateArtifactPublication,
  artifactPublicationKey,
  withoutArtifactStorageDate,
  setTurnMeta,
  type TurnPriority,
  type PublishArtifactInput,
  type ChatThreadConfigRecord,
} from "@cocalc/chat";
import {
  acquireChatSyncDB,
  releaseChatSyncDB,
  type ImmerDB,
} from "@cocalc/chat/server";
import { akv } from "@cocalc/conat/sync/akv";
import { controlAcp, forkAcpSession } from "@cocalc/conat/ai/acp/client";
import { agentRuntimeFromThread } from "@cocalc/util/ai/agent-runtime-kind";
import type {
  AcpHarnessCredential,
  AcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import type { AcpStreamMessage } from "@cocalc/conat/ai/acp/types";
import type { CodexSessionConfig } from "@cocalc/util/ai/codex";
import { prepareChatSend, submitChatSend } from "./project-chat-send";
import { planThreadModelChange, type ThreadModelPlan } from "./thread-model";

type ProjectIdentity = {
  project_id: string;
  title: string;
  host_id: string | null;
};

type ThreadConfigPatch = Partial<
  Pick<
    ChatThreadConfigRecord,
    | "name"
    | "agent_kind"
    | "agent_model"
    | "agent_mode"
    | "acp_config"
    | "archived"
  >
>;

type ProjectChatOpsDeps<Ctx, Project extends ProjectIdentity> = {
  readAccountSettings: (ctx: Ctx) => Promise<Record<string, unknown>>;
  resolveProjectConatClient: (
    ctx: Ctx,
    projectIdentifier?: string,
    cwd?: string,
  ) => Promise<{
    project: Project;
    client: any;
  }>;
};

function normalizeThreadConfigRecord(
  value: unknown,
): Partial<ChatThreadConfigRecord> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Partial<ChatThreadConfigRecord>;
}

function getThreadConfigRecord(
  rows: any[],
  threadId: string,
): ChatThreadConfigRecord | undefined {
  const cleanThreadId = `${threadId ?? ""}`.trim();
  if (!cleanThreadId) return undefined;
  return preferredThreadConfigRecord(rows, cleanThreadId) as
    | ChatThreadConfigRecord
    | undefined;
}

function listThreadConfigRecords(rows: any[]): ChatThreadConfigRecord[] {
  return rows.filter((row) => row?.event === "chat-thread-config");
}

function listChatRowsForThread(rows: any[], threadId: string): any[] {
  const cleanThreadId = `${threadId ?? ""}`.trim();
  if (!cleanThreadId) return [];
  return rows.filter(
    (row) =>
      row?.event === "chat" &&
      `${row?.thread_id ?? ""}`.trim() === cleanThreadId,
  );
}

function getChatRowForThreadMessage(
  rows: any[],
  threadId: string,
  messageId?: string,
): any | undefined {
  const cleanMessageId = `${messageId ?? ""}`.trim();
  const chatRows = listChatRowsForThread(rows, threadId);
  if (cleanMessageId) {
    return chatRows.find(
      (row) => `${row?.message_id ?? ""}`.trim() === cleanMessageId,
    );
  }
  for (let i = chatRows.length - 1; i >= 0; i -= 1) {
    const row = chatRows[i];
    const logStore = `${row?.acp_log_store ?? ""}`.trim();
    const logKey = `${row?.acp_log_key ?? ""}`.trim();
    if (logStore && logKey) {
      return row;
    }
  }
  return undefined;
}

function summarizeThread(
  row: ChatThreadConfigRecord,
  rows: any[],
): Record<string, unknown> {
  const thread_id = `${row.thread_id ?? ""}`.trim();
  const messages = rows.filter(
    (value) =>
      value?.event === "chat" &&
      `${value?.thread_id ?? ""}`.trim() === thread_id,
  );
  // A thread that runs an ACP harness (Claude Code) may keep Codex model
  // fields from before it switched; they never describe it, so they are
  // left out and `runtime` says which model it uses.
  const harness = row.agent_runtime?.profile != null;
  let acp_config: Record<string, unknown> | null =
    (row.acp_config as Record<string, unknown> | undefined) ?? null;
  if (harness && acp_config) {
    const { model: _model, reasoning: _reasoning, ...rest } = acp_config;
    acp_config = rest;
  }
  return {
    thread_id,
    name: row.name ?? null,
    runtime: agentRuntimeFromThread(row) ?? null,
    agent_kind: row.agent_kind ?? null,
    agent_model: harness ? null : (row.agent_model ?? null),
    agent_mode: row.agent_mode ?? null,
    acp_config,
    archived: !!row.archived,
    updated_at: row.updated_at ?? null,
    updated_by: row.updated_by ?? null,
    chat_rows: messages.length,
  };
}

function chatRows(syncdb: ImmerDB): any[] {
  const rows = syncdb.get();
  if (Array.isArray(rows)) return rows;
  if (typeof rows?.toJS === "function") return rows.toJS();
  return [];
}

export function mergeThreadConfigRecord(opts: {
  existing?: ChatThreadConfigRecord;
  threadId: string;
  accountId: string;
  patch: ThreadConfigPatch;
}): ChatThreadConfigRecord {
  const { existing, threadId, accountId, patch } = opts;
  const base = normalizeThreadConfigRecord(existing);
  return buildThreadConfigRecord({
    ...(base as any),
    thread_id: threadId,
    updated_by: accountId,
    updated_at: new Date().toISOString(),
    ...patch,
  });
}

export function resolveArtifactMessage(
  rows: any[],
  threadId: string,
  messageDate: string,
): string {
  const timestamp = new Date(messageDate).valueOf();
  if (!threadId.trim() || !Number.isFinite(timestamp))
    throw Error("explicit thread and valid message date are required");
  const matches = rows.filter(
    (row) =>
      row.event === "chat" &&
      row.thread_id === threadId &&
      new Date(row.date).valueOf() === timestamp &&
      typeof row.message_id === "string",
  );
  if (matches.length !== 1)
    throw Error(
      "producing message is missing or ambiguous; do not substitute the latest message",
    );
  return matches[0].message_id;
}

async function withProjectChatFile<Ctx, Project extends ProjectIdentity, T>({
  deps,
  ctx,
  projectIdentifier,
  chatPath,
  ensureParentDir,
  cwd,
  fn,
}: {
  deps: ProjectChatOpsDeps<Ctx, Project>;
  ctx: Ctx;
  projectIdentifier?: string;
  chatPath: string;
  ensureParentDir?: boolean;
  cwd?: string;
  fn: (args: {
    project: Project;
    client: any;
    rows: any[];
    syncdb: ImmerDB;
  }) => Promise<T>;
}): Promise<T> {
  const path = `${chatPath ?? ""}`.trim();
  if (!path) {
    throw new Error("--path is required");
  }
  const { project, client } = await deps.resolveProjectConatClient(
    ctx,
    projectIdentifier,
    cwd,
  );
  if (ensureParentDir) {
    await client.fs({ project_id: project.project_id }).mkdir(dirname(path), {
      recursive: true,
    });
  }
  const syncdb = await acquireChatSyncDB({
    client,
    project_id: project.project_id,
    path,
  });
  try {
    return await fn({ project, client, rows: chatRows(syncdb), syncdb });
  } finally {
    await releaseChatSyncDB(project.project_id, path);
  }
}

export function createProjectChatOps<Ctx, Project extends ProjectIdentity>(
  deps: ProjectChatOpsDeps<Ctx, Project>,
) {
  async function projectChatSendData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    prompt,
    guidance,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId: string;
    prompt: string;
    guidance?: boolean;
    cwd?: string;
  }) {
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      cwd,
      fn: async ({ project, client, rows, syncdb }) => {
        const thread = getThreadConfigRecord(rows, threadId);
        if (!thread) throw new Error(`thread '${threadId}' not found`);
        const context = ctx as {
          accountId: string;
          apiBaseUrl?: string;
          timeoutMs?: number;
        };
        const prepared = prepareChatSend({
          projectId: project.project_id,
          accountId: context.accountId,
          apiUrl: context.apiBaseUrl,
          path,
          thread,
          rows,
          prompt,
          guidance,
          otherSettings: await deps.readAccountSettings(ctx),
        });
        return await submitChatSend({
          prepared,
          syncdb,
          client,
          timeoutMs: context.timeoutMs,
        });
      },
    });
  }

  async function projectChatArtifactData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    action,
    artifactId,
    operationId,
    messageDate,
    experimental,
    payload,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId: string;
    action: "create" | "update" | "read" | "list" | "context" | "publish";
    artifactId?: string;
    operationId?: string;
    messageDate?: string;
    experimental?: boolean;
    payload?: PublishArtifactInput;
  }) {
    if (
      (action === "create" || action === "update" || action === "publish") &&
      experimental !== true
    ) {
      throw Error("artifact writes require explicit experimental opt-in");
    }
    // Records keep their storage-key date internally; callers see real times.
    return withoutArtifactStorageDate(
      await withProjectChatFile({
        deps,
        ctx,
        projectIdentifier,
        chatPath: path,
        fn: async ({ syncdb, rows, project }) => {
          if (action === "publish") {
            const input = prepareArtifactPublication({
              payload: payload ?? {},
              threadId,
              artifactId,
              messageId: resolveArtifactMessage(
                rows,
                threadId,
                messageDate ?? "",
              ),
            });
            const result = publishArtifact(syncdb, input);
            syncdb.commit();
            await syncdb.save();
            await syncdb.save_to_disk();
            return {
              ...result,
              artifact_id: input.artifact_id,
              message_id: input.message_id,
              operation_id: input.operation_id,
              current: readArtifact(syncdb, input),
            };
          }
          if (action === "context") {
            return {
              project_id: project.project_id,
              path,
              thread_id: threadId,
              message_id: resolveArtifactMessage(
                rows,
                threadId,
                messageDate ?? "",
              ),
            };
          }
          if (action === "list") {
            return rows
              .filter(
                (row) =>
                  row.event === "chat-artifact" && row.thread_id === threadId,
              )
              .slice(0, 100)
              .map(validateArtifact);
          }
          const target = { thread_id: threadId, artifact_id: artifactId ?? "" };
          if (action === "read") {
            return operationId
              ? validateArtifactPublication(
                  syncdb.get_one(artifactPublicationKey(target, operationId)),
                )
              : readArtifact(syncdb, target);
          }
          if (
            !payload ||
            (action === "update"
              ? typeof payload.base !== "string"
              : payload.base !== undefined)
          ) {
            throw Error(
              "create requires a payload without base; update requires the base returned by read",
            );
          }
          // An artifact belongs to an actual producing message, never browser selection.
          if (
            !rows.some(
              (row) =>
                row.event === "chat" &&
                row.thread_id === threadId &&
                row.message_id === payload.message_id,
            )
          ) {
            throw Error(
              "artifact producing message does not exist in the specified thread",
            );
          }
          const result = publishArtifact(syncdb, { ...payload, ...target });
          syncdb.commit();
          await syncdb.save();
          await syncdb.save_to_disk();
          return { ...result, current: readArtifact(syncdb, target) };
        },
      }),
    );
  }

  async function projectChatThreadCreateData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    name,
    agentKind,
    agentModel,
    agentMode,
    acpConfig,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId?: string;
    name?: string;
    agentKind?: "acp" | "llm" | "none";
    agentModel?: string;
    agentMode?: "interactive" | "single_turn";
    acpConfig?: CodexSessionConfig;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      ensureParentDir: true,
      cwd,
      fn: async ({ project, rows, syncdb }) => {
        const nextThreadId = `${threadId ?? ""}`.trim() || randomUUID();
        if (getThreadConfigRecord(rows, nextThreadId)) {
          throw new Error(`thread '${nextThreadId}' already exists`);
        }
        const record = buildThreadConfigRecord({
          thread_id: nextThreadId,
          updated_by: (ctx as any).accountId,
          updated_at: new Date().toISOString(),
          ...(name?.trim() ? { name: name.trim() } : undefined),
          ...(agentKind ? { agent_kind: agentKind } : undefined),
          ...(agentMode ? { agent_mode: agentMode } : undefined),
          ...(agentModel?.trim()
            ? { agent_model: agentModel.trim() }
            : undefined),
          ...(acpConfig ? { acp_config: acpConfig } : undefined),
        });
        syncdb.set(record);
        syncdb.commit();
        await syncdb.save();
        await syncdb.save_to_disk();
        return {
          project_id: project.project_id,
          path,
          created: true,
          thread: summarizeThread(record, [...rows, record]),
        };
      },
    });
  }

  /**
   * Fork an agent thread in the same .chat document, like "Copy agent" in
   * the browser: the agent session is forked so the new thread keeps the
   * conversation context but continues independently.
   */
  async function projectChatThreadForkData({
    ctx,
    projectIdentifier,
    path,
    sourceThreadId,
    title,
    sourceTitle,
    resolveHarnessCredential,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    sourceThreadId: string;
    title: string;
    sourceTitle?: string;
    /** This account's Claude credential choice for the source thread. */
    resolveHarnessCredential?: (
      runtime: AcpHarnessRuntime,
    ) => Promise<AcpHarnessCredential | undefined>;
    cwd?: string;
  }): Promise<{
    project_id: string;
    path: string;
    thread_id: string;
    forked_from_thread_id: string;
    session: "harness" | "codex" | "none";
    copy_payment_selection: boolean;
    harness_credential?: AcpHarnessCredential;
  }> {
    const accountId = `${(ctx as any).accountId ?? ""}`.trim();
    if (!accountId) throw new Error("forking a thread requires an account");
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      cwd,
      fn: async ({ project, client, rows, syncdb }) => {
        const threadId = `${sourceThreadId ?? ""}`.trim();
        const config = getThreadConfigRecord(rows, threadId);
        const messages = listChatRowsForThread(rows, threadId).sort(
          (a, b) => new Date(a.date).valueOf() - new Date(b.date).valueOf(),
        );
        if (!config && messages.length === 0) {
          throw new Error(`thread '${threadId}' not found in ${path}`);
        }
        const source = { threadId, config, messages };
        const plan = planThreadFork({ source, isAI: true });
        let forkedSessionId: string | undefined;
        let harnessCredential: AcpHarnessCredential | undefined;
        if (plan.kind === "harness") {
          harnessCredential = await resolveHarnessCredential?.(plan.runtime);
          const result = await controlAcp(
            {
              project_id: project.project_id,
              account_id: accountId,
              path,
              thread_id: threadId,
              user_message_id: threadId,
              action: "fork_harness_v1",
              expected_session_id: plan.sessionId,
              expected_runtime: plan.runtime,
              harness_credential: harnessCredential,
            },
            client,
          );
          if (!result.ok) {
            throw new Error(
              "The harness did not return an independent copied session",
            );
          }
          forkedSessionId = result.forked_session_id;
        } else if (plan.kind === "codex") {
          forkedSessionId = (
            await forkAcpSession(
              {
                project_id: project.project_id,
                account_id: accountId,
                sessionId: plan.sessionId,
              },
              client,
            )
          ).sessionId;
        }
        const forked = buildForkedThread({
          source,
          plan,
          forkedSessionId,
          title,
          sourceTitle,
          isAI: true,
          senderId: accountId,
          now: new Date(),
          messageId: randomUUID(),
          threadId: randomUUID(),
        });
        syncdb.set(forked.rootMessage);
        syncdb.set({
          ...threadConfigRecordKey(forked.threadId),
          updated_at: new Date().toISOString(),
          updated_by: accountId,
          schema_version: CHAT_SCHEMA_V2,
          ...forked.configPatch,
        });
        syncdb.commit();
        await syncdb.save();
        await syncdb.save_to_disk();
        return {
          project_id: project.project_id,
          path,
          thread_id: forked.threadId,
          forked_from_thread_id: threadId,
          session: plan.kind === "copy" ? "none" : plan.kind,
          copy_payment_selection: forked.copyPaymentSelection,
          ...(harnessCredential
            ? { harness_credential: harnessCredential }
            : {}),
        };
      },
    });
  }

  async function projectChatThreadStatusData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId?: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      cwd,
      fn: async ({ project, rows }) => {
        const cleanThreadId = `${threadId ?? ""}`.trim();
        if (cleanThreadId) {
          const row = getThreadConfigRecord(rows, cleanThreadId);
          if (!row) {
            throw new Error(`thread '${cleanThreadId}' not found`);
          }
          return {
            project_id: project.project_id,
            path,
            thread: summarizeThread(row, rows),
          };
        }
        return {
          project_id: project.project_id,
          path,
          threads: listThreadConfigRecords(rows).map((row) =>
            summarizeThread(row, rows),
          ),
        };
      },
    });
  }

  /**
   * Change the model of existing agent threads in one .chat document, without
   * opening them (`project chat thread set-model`). A preview unless commit is
   * true. Writes go through the document's live sync session, like the
   * browser: the thread's config row is replaced with the same row plus the
   * new model fields.
   */
  async function projectChatThreadSetModelData({
    ctx,
    projectIdentifier,
    path,
    threadIds,
    explicit,
    from,
    to,
    commit,
    busyThreadIds,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    /** Only these threads (all agent threads when omitted). */
    threadIds?: string[];
    /** threadIds were named by the user (--thread-id): archived ones are
     * changed too. Otherwise (bulk, --agents) archived threads are skipped. */
    explicit?: boolean;
    from?: string;
    to: string;
    commit?: boolean;
    /** Threads their host reports busy (skipped like a running turn). */
    busyThreadIds?: string[];
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    const target = `${to ?? ""}`.trim();
    if (!target) throw new Error("--to is required");
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      cwd,
      fn: async ({ project, rows, syncdb }) => {
        const wanted = threadIds
          ?.map((id) => `${id ?? ""}`.trim())
          .filter(Boolean);
        const busy = new Set(busyThreadIds ?? []);
        const ids = wanted?.length
          ? [...new Set(wanted)]
          : [
              ...new Set(
                listThreadConfigRecords(rows).map((row) =>
                  `${row.thread_id ?? ""}`.trim(),
                ),
              ),
            ].filter(Boolean);
        const plan = (rows: any[], thread_id: string): ThreadModelPlan => {
          const row = getThreadConfigRecord(rows, thread_id);
          if (!row)
            return {
              thread_id,
              name: null,
              kind: "none",
              saved: null,
              reported_name: null,
              to: null,
              action: "skip",
              reason: "thread not found",
            };
          const result = planThreadModelChange({ row, rows, to: target, from });
          if (result.action !== "set") return result;
          const skip = (reason: string): ThreadModelPlan => ({
            ...result,
            to: null,
            action: "skip",
            reason,
            patch: undefined,
          });
          if (row.archived && !explicit) return skip("archived");
          if (busy.has(thread_id))
            return skip("its host reports a running or queued turn");
          return result;
        };
        const plans = ids.map((thread_id) => plan(rows, thread_id));
        let failure: string | undefined;
        if (commit && plans.some((p) => p.action === "set")) {
          const updated_at = new Date().toISOString();
          // Re-read the document right before writing: a thread that changed
          // since the preview rows were read is planned again.
          const current = chatRows(syncdb);
          for (let k = 0; k < plans.length; k += 1) {
            if (plans[k].action !== "set") continue;
            const fresh = plan(current, plans[k].thread_id);
            if (fresh.action !== "set" || fresh.to !== plans[k].to) {
              plans[k] = {
                ...fresh,
                ...(fresh.action === "set"
                  ? { action: "skip", to: null, patch: undefined }
                  : {}),
                reason: `changed while preparing: ${fresh.reason ?? "plan differs"}`,
              };
              continue;
            }
            const row = getThreadConfigRecord(current, fresh.thread_id)!;
            (syncdb as any).delete({
              event: "chat-thread-config",
              thread_id: fresh.thread_id,
            });
            syncdb.set({
              ...(row as unknown as Record<string, unknown>),
              ...threadConfigRecordKey(fresh.thread_id),
              updated_at,
              updated_by: (ctx as any).accountId ?? row.updated_by,
              schema_version: CHAT_SCHEMA_V2,
              ...fresh.patch,
            });
            plans[k] = fresh;
          }
          const written = plans.filter((p) => p.action === "set");
          if (written.length) {
            try {
              syncdb.commit();
              await syncdb.save();
            } catch (err) {
              failure = `not saved: ${(err as Error)?.message ?? err}`;
            }
            if (!failure) {
              try {
                await syncdb.save_to_disk();
              } catch (err) {
                failure = `saved to the live document but not to disk: ${(err as Error)?.message ?? err}`;
              }
            }
          }
        }
        return {
          project_id: project.project_id,
          path,
          commit: !!commit,
          ...(failure ? { error: failure } : {}),
          threads: plans.map(({ patch: _patch, ...p }) => ({
            ...p,
            ...(p.action === "set" && !commit ? { action: "would-set" } : {}),
            ...(p.action === "set" && failure
              ? { action: "error", reason: failure }
              : {}),
          })),
        };
      },
    });
  }

  async function projectChatActivityData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    messageId,
    cwd,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId: string;
    messageId?: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      cwd,
      fn: async ({ project, client, rows }) => {
        const row = getChatRowForThreadMessage(rows, threadId, messageId);
        const cleanMessageId = `${messageId ?? ""}`.trim();
        if (!row) {
          if (cleanMessageId) {
            throw new Error(
              `message '${cleanMessageId}' not found in thread '${threadId}'`,
            );
          }
          throw new Error(
            `thread '${threadId}' has no persisted Codex activity log`,
          );
        }
        const resolvedMessageId = `${row?.message_id ?? ""}`.trim();
        if (!resolvedMessageId) {
          throw new Error(`selected chat row does not have a message id`);
        }
        const explicitStore = `${row?.acp_log_store ?? ""}`.trim();
        const explicitKey = `${row?.acp_log_key ?? ""}`.trim();
        const refs =
          explicitStore && explicitKey
            ? {
                store: explicitStore,
                key: explicitKey,
              }
            : deriveAcpLogRefs({
                project_id: project.project_id,
                path,
                thread_id: threadId,
                message_id: resolvedMessageId,
              });
        const store = akv<AcpStreamMessage[]>({
          project_id: project.project_id,
          name: refs.store,
          client,
        });
        const events = await store.get(refs.key);
        const persistedAt = await store.time(refs.key);
        return {
          project_id: project.project_id,
          path,
          thread_id: threadId,
          message_id: resolvedMessageId,
          log_store: refs.store,
          log_key: refs.key,
          persisted: events != null,
          persisted_at: persistedAt?.toISOString() ?? null,
          event_count: Array.isArray(events) ? events.length : 0,
          events: events ?? [],
        };
      },
    });
  }

  // The current turn's subject and priority, for the people reading it.
  async function projectChatTurnMetaData({
    ctx,
    projectIdentifier,
    path,
    threadId,
    messageDate,
    subject,
    priority,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    path: string;
    threadId: string;
    messageDate: string;
    subject?: string;
    priority?: TurnPriority;
  }) {
    return await withProjectChatFile({
      deps,
      ctx,
      projectIdentifier,
      chatPath: path,
      fn: async ({ syncdb, rows }) => {
        // The turn's own message, never the latest one.
        const message_id = resolveArtifactMessage(rows, threadId, messageDate);
        const row = rows.find(
          (row) =>
            row.event === "chat" &&
            row.thread_id === threadId &&
            row.message_id === message_id,
        );
        const meta = setTurnMeta(syncdb as any, row, { subject, priority });
        syncdb.commit();
        await syncdb.save();
        await syncdb.save_to_disk();
        return {
          thread_id: threadId,
          message_id,
          subject: meta.subject ?? null,
          priority: meta.priority ?? null,
        };
      },
    });
  }

  return {
    projectChatSendData,
    projectChatArtifactData,
    projectChatTurnMetaData,
    projectChatThreadCreateData,
    projectChatThreadForkData,
    projectChatThreadStatusData,
    projectChatThreadSetModelData,
    projectChatActivityData,
  };
}

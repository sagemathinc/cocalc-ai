/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// `cocalc project chat thread set-model`: change the model of existing agent
// threads without opening them. These are the pure parts: what a thread uses
// now, whether it may be changed, and the new thread-config fields.
//
// Where the model lives:
// - Claude Code (an ACP harness thread): the saved choice is
//   agent_runtime.settings.configOptions[id=model]; its value is what the
//   picker offers (the harness's own values, e.g. the aliases `opus`,
//   `sonnet`). agent_runtime_controls is the envelope the host stores when the
//   harness reports its controls on a turn: { profile, controls }, where
//   controls.configOptions holds the current value, the display name (e.g.
//   "Opus 5.5") and the values it offered. Controls reported for another
//   harness (before a switch) do not apply, as in agentRuntimeFromThread. An alias keeps its value when the harness version
//   changes, so a thread saved as `opus` runs the newest Opus on its next
//   turn; only its reported name is stale until then.
// - Codex: acp_config.model (and the agent_model label).

import {
  DEFAULT_CODEX_MODELS,
  resolveCurrentCodexModel,
} from "@cocalc/util/ai/codex";
import { parseHarnessSessionSettings } from "@cocalc/util/ai/harness-controls";
import {
  hostCompatibleHarnessRuntime,
  parseAcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";

export type ThreadModelKind = "claude-code" | "codex" | "acp" | "none";

export interface ThreadModelInfo {
  kind: ThreadModelKind;
  /** The saved choice. */
  saved?: string;
  /** What the harness reported on the last turn (Claude Code only). */
  reported?: string;
  reported_name?: string;
  /** The model values the harness reported it offers (Claude Code only). */
  offered?: string[];
}

export type ThreadModelAction = "set" | "unchanged" | "skip";

export interface ThreadModelPlan {
  thread_id: string;
  name: string | null;
  kind: ThreadModelKind;
  saved: string | null;
  reported_name: string | null;
  to: string | null;
  action: ThreadModelAction;
  reason?: string;
  /** Thread-config fields to write when action is "set". */
  patch?: Record<string, unknown>;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function options(value: unknown): any[] {
  const list = (value as any)?.configOptions;
  return Array.isArray(list) ? list : [];
}

export function threadModelInfo(row: any): ThreadModelInfo {
  const runtime = row?.agent_runtime;
  if (runtime?.profile != null) {
    const claude =
      runtime.profile?.version === 2 && runtime.profile?.id === "claude-code";
    const saved = text(
      options(runtime.settings).find((o) => o?.id === "model")?.value,
    );
    // The host stores { profile, controls }; the profile is the host's own
    // pin, so only the harness identity (id, version) must match.
    const envelope = row?.agent_runtime_controls;
    const sameHarness =
      envelope?.profile?.id === runtime.profile?.id &&
      envelope?.profile?.version === runtime.profile?.version;
    const control = sameHarness
      ? options(envelope?.controls).find((o) => o?.id === "model")
      : undefined;
    const reported = text(control?.currentValue);
    const offered = Array.isArray(control?.options)
      ? control.options
          .map((o: any) => text(o?.value))
          .filter((v: string | undefined): v is string => v != null)
      : undefined;
    const reported_name = reported
      ? text(control.options?.find((o: any) => o?.value === reported)?.name)
      : undefined;
    return {
      kind: claude ? "claude-code" : "acp",
      ...(saved ? { saved } : {}),
      ...(reported ? { reported } : {}),
      ...(reported_name ? { reported_name } : {}),
      ...(offered?.length ? { offered } : {}),
    };
  }
  if (row?.agent_kind === "acp" || row?.acp_config != null) {
    const saved = text(row?.acp_config?.model) ?? text(row?.agent_model);
    return { kind: "codex", ...(saved ? { saved } : {}) };
  }
  return { kind: "none" };
}

/** A turn is running or queued in this thread. */
export function threadHasActiveTurn(rows: any[], threadId: string): boolean {
  return rows.some(
    (row) =>
      row?.thread_id === threadId &&
      ((row?.event === "chat" && row?.generating === true) ||
        (row?.event === "chat-thread-state" &&
          (row?.state === "running" || row?.state === "queued"))),
  );
}

/** `--from` matches the saved value, the reported value or its display name. */
export function matchesFrom(info: ThreadModelInfo, from: string): boolean {
  const wanted = from.trim().toLowerCase();
  return [info.saved, info.reported, info.reported_name].some(
    (value) => value != null && value.toLowerCase() === wanted,
  );
}

function claudePatch(row: any, to: string): Record<string, unknown> {
  const runtime = parseAcpHarnessRuntime(row.agent_runtime);
  const others = options(runtime.settings).filter((o) => o?.id !== "model");
  const settings = parseHarnessSessionSettings({
    ...(runtime.settings ?? {}),
    configOptions: [...others, { id: "model", value: to }],
  });
  return {
    agent_runtime: hostCompatibleHarnessRuntime({ ...runtime, settings }),
  };
}

export function planThreadModelChange(opts: {
  row: any;
  rows: any[];
  to: string;
  from?: string;
}): ThreadModelPlan {
  const { row, rows } = opts;
  const thread_id = `${row?.thread_id ?? ""}`.trim();
  const info = threadModelInfo(row);
  const base = {
    thread_id,
    name: text(row?.name) ?? null,
    kind: info.kind,
    saved: info.saved ?? null,
    reported_name: info.reported_name ?? info.reported ?? null,
  };
  const skip = (reason: string): ThreadModelPlan => ({
    ...base,
    to: null,
    action: "skip",
    reason,
  });
  if (info.kind === "none") return skip("not an agent thread");
  if (opts.from != null && !matchesFrom(info, opts.from))
    return skip(`model does not match --from ${opts.from}`);
  if (info.kind === "acp")
    return skip("only Claude Code and Codex threads are supported");
  if (threadHasActiveTurn(rows, thread_id))
    return skip("a turn is running or queued; try again when it is idle");
  let to = opts.to.trim();
  if (info.kind === "claude-code") {
    if (!info.offered?.length)
      return skip(
        "its host has not reported its model list yet (run one turn first)",
      );
    if (!info.offered.includes(to))
      return skip(
        `--to ${to} is not offered by its host (offered: ${info.offered.join(", ")})`,
      );
  } else {
    const canonical = resolveCurrentCodexModel(to);
    if (!canonical) return skip(`--to ${to} is not a current Codex model`);
    to = canonical;
    // The saved reasoning level must exist for the new model.
    const reasoning = text(row?.acp_config?.reasoning);
    const levels = DEFAULT_CODEX_MODELS.find(
      (model) => model.name === canonical,
    )?.reasoning;
    if (reasoning && levels && !levels.some((level) => level.id === reasoning))
      return skip(
        `its reasoning level ${reasoning} is not offered by ${canonical}; change it first`,
      );
  }
  if (info.saved === to)
    return {
      ...base,
      to,
      action: "unchanged",
      reason: info.reported_name
        ? "already saved; the reported name is from its last turn"
        : "already saved",
    };
  let patch: Record<string, unknown>;
  if (info.kind === "claude-code") {
    try {
      patch = claudePatch(row, to);
    } catch (err) {
      return skip(
        `its saved runtime is not valid here: ${(err as Error)?.message ?? err}`,
      );
    }
  } else {
    patch = {
      acp_config: { ...(row.acp_config ?? {}), model: to },
      agent_model: to,
    };
  }
  return { ...base, to, action: "set", patch };
}

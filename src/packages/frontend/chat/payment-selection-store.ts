/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Browser cache of the signed-in account's agent payment selections. The
// server (account home bay) is the only source of truth, so a choice made on
// one device is what every other device shows and what every turn uses.
// Nothing about how a turn is paid is persisted in this browser.
//
// Reads are synchronous against the cache and schedule a load on a miss; a
// change event fires when data arrives, so existing listeners re-render.
// The cache is refreshed when the window regains focus.

import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  type AgentPaymentDefaults,
  type AgentPaymentProvider,
  type AgentPaymentSelection,
  type AgentPaymentTarget,
  type ClaudePaymentSelection,
  type CodexPaymentSelection,
} from "@cocalc/util/ai/agent-payment-selection";

export const PAYMENT_SELECTION_EVENT = "cocalc:agent-payment-selection";

type Entry = {
  codex?: CodexPaymentSelection;
  "claude-code"?: ClaudePaymentSelection;
};

type Api = {
  getPaymentSelections(opts: {
    targets: AgentPaymentTarget[];
    touch?: boolean;
  }): Promise<{
    selections: Array<{
      project_id: string;
      thread_id: string;
      selection: AgentPaymentSelection;
    }>;
    defaults: AgentPaymentDefaults;
  }>;
  setPaymentSelections(opts: {
    targets?: Array<AgentPaymentTarget & { title?: string }>;
    defaults?: AgentPaymentProvider[];
    selection: AgentPaymentSelection | null;
    provider?: AgentPaymentProvider;
    only_if_absent?: boolean;
  }): Promise<{ updated: number }>;
  copyPaymentSelection(opts: {
    from: AgentPaymentTarget;
    to: AgentPaymentTarget;
  }): Promise<{ copied: boolean }>;
};

let apiOverride: Api | undefined;
function api(): Api | undefined {
  const client = apiOverride ?? (webapp_client.conat_client?.hub?.agent as any);
  return typeof client?.getPaymentSelections === "function"
    ? client
    : undefined;
}

/** Tests only. */
export function resetPaymentSelectionStoreForTests(next?: Api) {
  apiOverride = next;
  entries.clear();
  loaded.clear();
  drafts.clear();
  defaults = {};
  defaultsLoaded = false;
  queue.clear();
  writes.clear();
  saving.clear();
  forgetAnswers();
  account = undefined;
}

/** Tests only: an in-memory stand-in for the account's server records. */
export function createMemoryPaymentApiForTests(): Api & {
  rows: Map<string, AgentPaymentSelection>;
} {
  const rows = new Map<string, AgentPaymentSelection>();
  const thread = (t: AgentPaymentTarget) =>
    `thread:${t.project_id}:${t.thread_id}`;
  const result = (targets: AgentPaymentTarget[]) => {
    const defaults: AgentPaymentDefaults = {};
    for (const [k, v] of rows)
      if (k.startsWith("default:")) (defaults as any)[v.provider] = v;
    return {
      selections: targets.flatMap((t) => {
        const prefix = thread(t);
        return [...rows]
          .filter(([k]) => k.startsWith(`${prefix}:`))
          .map(([, selection]) => ({ ...t, selection }));
      }),
      defaults,
    };
  };
  return {
    rows,
    async getPaymentSelections({ targets }) {
      return result(targets);
    },
    async setPaymentSelections({
      targets = [],
      defaults = [],
      selection,
      provider,
      only_if_absent,
    }) {
      let updated = 0;
      const keys = [
        ...targets.map((t) => (p: string) => `${thread(t)}:${p}`),
        ...defaults.map((d) => (p: string) => (p === d ? `default:${d}` : "")),
      ];
      for (const make of keys) {
        for (const p of ["codex", "claude-code"]) {
          const k = make(p);
          if (!k) continue;
          if (selection === null) {
            if (provider && provider !== p) continue;
            if (rows.delete(k)) updated++;
          } else if (selection.provider === p) {
            if (only_if_absent && rows.has(k)) continue;
            rows.set(k, selection);
            updated++;
          }
        }
      }
      return { updated };
    },
    async copyPaymentSelection({ from, to }) {
      let copied = false;
      for (const p of ["codex", "claude-code"]) {
        const v = rows.get(`${thread(from)}:${p}`);
        if (v && !rows.has(`${thread(to)}:${p}`)) {
          rows.set(`${thread(to)}:${p}`, v);
          copied = true;
        }
      }
      return { copied };
    },
  };
}

/**
 * Tests only: saves wait, with nothing changed on the server, until each is let
 * through or refused.
 */
export function holdSavesForTests(server: Api) {
  const real = server.setPaymentSelections;
  const held: Array<{ save: () => void; refuse: () => void }> = [];
  server.setPaymentSelections = (opts) =>
    new Promise((resolve, reject) =>
      held.push({
        save: () => resolve(real(opts)),
        refuse: () => reject(Error("refused")),
      }),
    );
  return held;
}

/** Tests only: put a selection in the cache as if loaded from the server. */
export function seedPaymentSelectionForTests(opts: {
  accountId: string;
  projectId: string;
  threadKey: string;
  selection?: AgentPaymentSelection;
  defaults?: AgentPaymentDefaults;
}) {
  forAccount(opts.accountId);
  const k = key(opts.projectId, opts.threadKey);
  const entry = { ...(entries.get(k) ?? {}) };
  if (opts.selection) (entry as any)[opts.selection.provider] = opts.selection;
  entries.set(k, entry);
  loaded.add(k);
  if (opts.defaults) {
    defaults = { ...defaults, ...opts.defaults };
  }
  defaultsLoaded = true;
}

let account: string | undefined;
const entries = new Map<string, Entry>();
const loaded = new Set<string>();
// Conversations not created yet ("new" thread) live only in memory until the
// thread exists and the choice is saved under its id.
const drafts = new Map<string, Entry>();
let defaults: AgentPaymentDefaults = {};
let defaultsLoaded = false;
const queue = new Map<string, AgentPaymentTarget>();
// Local changes since a load started win over that load's (older) result.
const writes = new Map<string, number>();
let writeSeq = 0;
// Saves the server has not answered yet, the latest for each conversation (or
// "defaults"). A load answered meanwhile may still have the old value.
const saving = new Map<string, Promise<void>>();
// The last choice the server refused in each conversation. Turns there are not
// sent until the person is told, since they may still believe in that choice.
// All numbers are from writeSeq: when it was chosen, and when a turn was
// stopped for it.
const refused = new Map<string, { chosen: number; told?: number }>();
// The last choice the server saved in each conversation.
const accepted = new Map<string, number>();
// When the server last refused an account default.
const defaultRefused = new Map<AgentPaymentProvider, number>();
let flushing: Promise<void> | undefined;

const key = (project_id: string, thread_id: string) =>
  `${project_id}:${thread_id}`;

function forgetAnswers() {
  refused.clear();
  accepted.clear();
  defaultRefused.clear();
}

function noteRefused(k: string, chosen: number) {
  if ((accepted.get(k) ?? 0) > chosen) return;
  refused.set(k, { chosen: Math.max(chosen, refused.get(k)?.chosen ?? 0) });
}

function noteAccepted(k: string, chosen: number) {
  accepted.set(k, Math.max(chosen, accepted.get(k) ?? 0));
  if ((refused.get(k)?.chosen ?? chosen) < chosen) refused.delete(k);
}

// Whether something that began then would be paid by another choice than the
// person believes: the server refused the conversation's own choice and nobody
// was told, or a default it waited for while it has no choice of its own.
function isLost(k: string, began: number, providers: AgentPaymentProvider[]) {
  const own = refused.get(k);
  return (
    (own != null && began < (own.told ?? Infinity)) ||
    providers.some(
      (provider) =>
        !entries.get(k)?.[provider] &&
        began < (defaultRefused.get(provider) ?? 0),
    )
  );
}

const lostError = (what = "Not sent", then = "send again") =>
  Error(
    `${what}: your choice of how this chat is paid could not be saved. Check it, then ${then}.`,
  );

function isDraft(threadKey?: string) {
  return !threadKey || threadKey === "new";
}

function emit() {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(PAYMENT_SELECTION_EVENT));
}

// Selections belong to one account; a different signed-in account starts empty.
function forAccount(accountId?: string): boolean {
  if (!accountId) return false;
  if (account !== accountId) {
    account = accountId;
    entries.clear();
    loaded.clear();
    drafts.clear();
    forgetAnswers();
    defaults = {};
    defaultsLoaded = false;
    void migrateLocalStorage(accountId);
  }
  return true;
}

// Save after any earlier save for the same key, so the last choice made is also
// the last one saved. Never rejects.
function save(
  k: string,
  run: () => Promise<unknown>,
  done: (err: unknown, latest: boolean) => void,
): Promise<void> {
  const forAccountId = account;
  const finish = (err?: unknown) => {
    const latest = saving.get(k) === promise;
    if (latest) saving.delete(k);
    // A load that started before now may have read the old value.
    writes.set(k, ++writeSeq);
    if (account === forAccountId) done(err, latest);
  };
  const previous = saving.get(k);
  const promise: Promise<void> = (previous ? previous.then(run) : run()).then(
    () => finish(),
    (err) => finish(err ?? Error("not saved")),
  );
  saving.set(k, promise);
  return promise;
}

const CODEX_PREFIX = "cocalc:codex-subscription:v1";
const CLAUDE_PREFIX = "cocalc:acp-harness-credential:v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function claudeFromStored(
  value: string,
  connectorsOff: boolean,
): ClaudePaymentSelection | undefined {
  if (value === "project-secret")
    return { version: 1, provider: "claude-code", mode: "project-secret" };
  for (const mode of ["account-api-key", "account-subscription"] as const) {
    const id = value.startsWith(`${mode}:`) ? value.slice(mode.length + 1) : "";
    if (!UUID.test(id)) continue;
    return mode === "account-subscription"
      ? {
          version: 1,
          provider: "claude-code",
          mode,
          credential_id: id,
          ...(connectorsOff ? { claude_ai_connectors: false as const } : {}),
        }
      : { version: 1, provider: "claude-code", mode, credential_id: id };
  }
}

// Earlier versions kept these choices in each browser. Upload this browser's
// choices once, never overwriting what the server already has (another
// device's later choice wins), then forget them locally.
export async function migrateLocalStorage(accountId: string): Promise<void> {
  if (typeof localStorage === "undefined") return;
  const client = api();
  if (!client) return;
  const groups = new Map<
    string,
    {
      selection: AgentPaymentSelection;
      targets: AgentPaymentTarget[];
      defaults: AgentPaymentProvider[];
      keys: string[];
    }
  >();
  const add = (
    selection: AgentPaymentSelection,
    storageKeys: string[],
    target?: AgentPaymentTarget,
  ) => {
    const id = JSON.stringify(selection);
    const group = groups.get(id) ?? {
      selection,
      targets: [],
      defaults: [],
      keys: [],
    };
    if (target) group.targets.push(target);
    else group.defaults.push(selection.provider);
    group.keys.push(...storageKeys);
    groups.set(id, group);
  };
  const stale: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey) continue;
    for (const prefix of [CODEX_PREFIX, CLAUDE_PREFIX]) {
      const head = `${prefix}:${accountId}:`;
      if (!storageKey.startsWith(head)) continue;
      const rest = storageKey.slice(head.length);
      if (rest.endsWith(":claude-ai-connectors")) continue;
      const value = localStorage.getItem(storageKey) ?? "";
      if (prefix === CLAUDE_PREFIX && rest === "default") {
        const selection = claudeFromStored(
          value,
          localStorage.getItem(`${storageKey}:claude-ai-connectors`) === "off",
        );
        if (selection && selection.mode !== "project-secret")
          add(selection, [storageKey, `${storageKey}:claude-ai-connectors`]);
        else stale.push(storageKey);
        continue;
      }
      const colon = rest.indexOf(":");
      const project_id = rest.slice(0, colon);
      const thread_id = rest.slice(colon + 1);
      if (colon < 0 || !UUID.test(project_id) || isDraft(thread_id)) {
        stale.push(storageKey);
        continue;
      }
      const selection: AgentPaymentSelection | undefined =
        prefix === CODEX_PREFIX
          ? UUID.test(value)
            ? {
                version: 1,
                provider: "codex",
                mode: "credential",
                credential_id: value,
              }
            : undefined
          : claudeFromStored(
              value,
              localStorage.getItem(`${storageKey}:claude-ai-connectors`) ===
                "off",
            );
      if (!selection) stale.push(storageKey);
      else
        add(selection, [storageKey, `${storageKey}:claude-ai-connectors`], {
          project_id,
          thread_id,
        });
    }
  }
  for (const group of groups.values()) {
    try {
      for (let i = 0; i < group.targets.length || i === 0; i += 500) {
        const targets = group.targets.slice(i, i + 500);
        const defaultsNow = i === 0 ? group.defaults : [];
        if (targets.length === 0 && defaultsNow.length === 0) break;
        await client.setPaymentSelections({
          targets,
          defaults: defaultsNow,
          selection: group.selection,
          only_if_absent: true,
        });
      }
      stale.push(...group.keys);
    } catch (err) {
      // Keep the local copy; the next load retries.
      console.warn("could not migrate agent payment selections", err);
    }
  }
  for (const storageKey of stale) localStorage.removeItem(storageKey);
  if (groups.size > 0) refreshPaymentSelections();
}

function apply(
  result: Awaited<ReturnType<Api["getPaymentSelections"]>>,
  targets: AgentPaymentTarget[],
  startedAt: number,
) {
  const fresh = (k: string) =>
    (writes.get(k) ?? 0) <= startedAt &&
    !(saving.has(k) && (k === "defaults" || loaded.has(k)));
  const next = new Map<string, Entry>();
  for (const target of targets)
    next.set(key(target.project_id, target.thread_id), {});
  for (const record of result.selections) {
    const k = key(record.project_id, record.thread_id);
    const entry = next.get(k) ?? {};
    (entry as any)[record.selection.provider] = record.selection;
    next.set(k, entry);
  }
  for (const [k, entry] of next) {
    if (!fresh(k)) continue;
    entries.set(k, entry);
    loaded.add(k);
  }
  if (fresh("defaults")) defaults = result.defaults ?? {};
  defaultsLoaded = true;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  const targets = [...queue.values()];
  queue.clear();
  const client = api();
  if (!client || targets.length === 0) return;
  const startedAt = writeSeq;
  try {
    apply(await client.getPaymentSelections({ targets }), targets, startedAt);
    emit();
  } catch (err) {
    console.warn("could not load agent payment selections", err);
  }
}

function schedule(target?: AgentPaymentTarget) {
  if (target) queue.set(key(target.project_id, target.thread_id), target);
  flushing ??= flush().finally(() => {
    flushing = undefined;
    if (queue.size > 0) schedule();
  });
}

function entryFor(
  accountId: string | undefined,
  projectId: string | undefined,
  threadKey: string | undefined,
): Entry | undefined {
  if (!forAccount(accountId) || !projectId) return;
  if (isDraft(threadKey)) return drafts.get(projectId);
  const k = key(projectId, threadKey!);
  if (!loaded.has(k))
    schedule({ project_id: projectId, thread_id: threadKey! });
  return entries.get(k);
}

export function readPaymentSelection(opts: {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
  provider: AgentPaymentProvider;
}): AgentPaymentSelection | undefined {
  return entryFor(opts.accountId, opts.projectId, opts.threadKey)?.[
    opts.provider
  ];
}

export function readPaymentDefault(opts: {
  accountId?: string;
  provider: AgentPaymentProvider;
}): AgentPaymentSelection | undefined {
  if (!forAccount(opts.accountId)) return;
  if (!defaultsLoaded && queue.size === 0) {
    // Any lookup returns the defaults; ask with no targets via an empty batch.
    void (async () => {
      const client = api();
      if (!client || defaultsLoaded) return;
      const startedAt = writeSeq;
      try {
        apply(
          await client.getPaymentSelections({ targets: [] }),
          [],
          startedAt,
        );
        emit();
      } catch {}
    })();
  }
  return defaults[opts.provider];
}

export function isPaymentSelectionLoaded(opts: {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
}): boolean {
  if (!forAccount(opts.accountId) || !opts.projectId) return false;
  return (
    isDraft(opts.threadKey) || loaded.has(key(opts.projectId, opts.threadKey!))
  );
}

/** True while an account default chosen here isn't saved yet. */
export function isPaymentDefaultPending(): boolean {
  return saving.has("defaults");
}

/** Set (or clear with null) the choice for one conversation. */
export async function writePaymentSelection(opts: {
  accountId?: string;
  projectId: string;
  threadKey?: string;
  provider: AgentPaymentProvider;
  selection: AgentPaymentSelection | null;
  path?: string;
  title?: string;
  /** Not chosen by the person: if it is refused, the next turn may be sent. */
  automatic?: boolean;
}): Promise<void> {
  if (!forAccount(opts.accountId)) return;
  const draft = isDraft(opts.threadKey);
  const map = draft ? drafts : entries;
  const k = draft ? opts.projectId : key(opts.projectId, opts.threadKey!);
  const entry = { ...(map.get(k) ?? {}) };
  if (opts.selection) (entry as any)[opts.provider] = opts.selection;
  else delete entry[opts.provider];
  map.set(k, entry);
  const chosen = ++writeSeq;
  if (!draft) {
    loaded.add(k);
    writes.set(k, chosen);
  }
  emit();
  if (draft) return;
  const client = api();
  if (!client) return;
  await save(
    k,
    () =>
      client.setPaymentSelections({
        targets: [
          {
            project_id: opts.projectId,
            thread_id: opts.threadKey!,
            ...(opts.path ? { path: opts.path } : {}),
            ...(opts.title ? { title: opts.title } : {}),
          },
        ],
        selection: opts.selection,
        provider: opts.provider,
      }),
    (err, latest) => {
      if (err == null) {
        if (!opts.automatic) noteAccepted(k, chosen);
        return;
      }
      console.warn("could not save agent payment selection", err);
      if (!opts.automatic) noteRefused(k, chosen);
      if (!latest) return;
      // Show the server's state again rather than a choice it never saved.
      loaded.delete(k);
      emit();
    },
  );
}

export async function setPaymentDefault(opts: {
  accountId?: string;
  provider: AgentPaymentProvider;
  selection: AgentPaymentSelection | null;
  /** Only set it if the account has no default yet. */
  onlyIfAbsent?: boolean;
  /** The conversation the person chose it in, which follows the default. */
  chosenIn?: { projectId: string; threadKey: string };
}): Promise<void> {
  if (!forAccount(opts.accountId)) return;
  if (opts.onlyIfAbsent && defaults[opts.provider]) return;
  const chosen = ++writeSeq;
  writes.set("defaults", chosen);
  const before = defaults[opts.provider];
  if (opts.selection) (defaults as any)[opts.provider] = opts.selection;
  else delete defaults[opts.provider];
  emit();
  const client = api();
  if (!client) return;
  await save(
    "defaults",
    () =>
      client.setPaymentSelections({
        defaults: [opts.provider],
        selection: opts.selection,
        provider: opts.provider,
        only_if_absent: opts.onlyIfAbsent,
      }),
    (err) => {
      // Another device may already have set it; show the server's value.
      if (err != null || opts.onlyIfAbsent) defaultsLoaded = false;
      if (err == null) return;
      console.warn("could not save agent payment default", err);
      // Choosing it again must save it again, not just follow it.
      if ((defaults[opts.provider] ?? null) === opts.selection) {
        if (before) (defaults as any)[opts.provider] = before;
        else delete defaults[opts.provider];
      }
      defaultRefused.set(opts.provider, ++writeSeq);
      if (opts.chosenIn && !isDraft(opts.chosenIn.threadKey))
        noteRefused(
          key(opts.chosenIn.projectId, opts.chosenIn.threadKey),
          chosen,
        );
      emit();
    },
  );
}

/** Keep the choice when a conversation is forked, copied or started fresh. */
export async function copyPaymentSelection(opts: {
  accountId?: string;
  from: AgentPaymentTarget;
  to: AgentPaymentTarget;
  /** Throw unless the server copied it (for a turn that must pay the same). */
  strict?: boolean;
}): Promise<void> {
  if (!forAccount(opts.accountId)) {
    if (opts.strict) throw Error("Not signed in as this account");
    return;
  }
  const fromKey = key(opts.from.project_id, opts.from.thread_id);
  // Not the entry of a choice that was refused, which is no longer loaded.
  const source = loaded.has(fromKey) ? entries.get(fromKey) : undefined;
  const chosen = ++writeSeq;
  const k = key(opts.to.project_id, opts.to.thread_id);
  if (source) {
    entries.set(k, { ...source });
    loaded.add(k);
    writes.set(k, chosen);
    emit();
  } else loaded.delete(k);
  const client = api();
  let error: unknown;
  if (!client) error = Error("The payment service is unavailable");
  else {
    // Copy what was chosen last, also if that is still being saved. Only the
    // saves there are now: a later one may itself wait for this copy.
    const from = Promise.all([saving.get(fromKey), saving.get("defaults")]);
    await save(
      k,
      async () => {
        await from;
        await client.copyPaymentSelection({ from: opts.from, to: opts.to });
        // The server has what the original had before a choice it refused.
        if (isLost(fromKey, chosen, ["claude-code", "codex"]))
          throw lostError();
      },
      (err) => {
        error = err;
        if (err == null) noteAccepted(k, chosen);
        else noteRefused(k, chosen);
        if (source && err == null) return;
        // Not known here what was copied, so ask.
        loaded.delete(k);
        emit();
      },
    );
  }
  if (error == null) return;
  if (opts.strict) throw error;
  console.warn("could not copy agent payment selection", error);
}

type Conversation = {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
  /** Who bills the turn, if that may follow the account's default. */
  provider?: AgentPaymentProvider;
};

// What was chosen here is on the server, or was refused by it.
async function whenSaved(k: string): Promise<void> {
  while (saving.has(k) || saving.has("defaults"))
    await Promise.all([saving.get(k), saving.get("defaults")]);
}

/**
 * Wait until the choice made here is saved, before a turn is sent. Throws if
 * the server refused it: the turn would be paid by an earlier choice. All turns
 * that began before the person was told are stopped, later ones are not.
 */
export async function requireSavedPaymentSelection(
  opts: Conversation,
): Promise<void> {
  if (!forAccount(opts.accountId) || !opts.projectId || isDraft(opts.threadKey))
    return;
  await requireSaved(
    key(opts.projectId, opts.threadKey!),
    opts.provider ? [opts.provider] : [],
    lostError,
  );
}

/**
 * The same before a conversation is forked, copied or started fresh, so the
 * new one is paid as this one is shown to be.
 */
export async function requireSavedPaymentSelectionToCopy(
  opts: Conversation,
): Promise<void> {
  if (!forAccount(opts.accountId) || !opts.projectId || isDraft(opts.threadKey))
    return;
  await requireSaved(
    key(opts.projectId, opts.threadKey!),
    ["claude-code", "codex"],
    () => lostError("Nothing was copied", "try again"),
  );
  // Until it is loaded again, a refused choice is still in the cache.
  await reloadPaymentSelection(opts);
}

async function requireSaved(
  k: string,
  providers: AgentPaymentProvider[],
  error: () => Error,
): Promise<void> {
  const began = ++writeSeq;
  await whenSaved(k);
  if (!isLost(k, began, providers)) return;
  const own = refused.get(k);
  if (own) own.told ??= ++writeSeq;
  throw error();
}

/** Fresh server read for one conversation, used right before a send. */
export async function fetchPaymentSelectionForSend(
  opts: Conversation,
): Promise<void> {
  await requireSavedPaymentSelection(opts);
  await reloadPaymentSelection(opts);
}

/**
 * Fresh server read for one conversation. Never throws; false when the server
 * did not answer, so the cached choice may be old.
 */
export async function reloadPaymentSelection(
  opts: Conversation,
): Promise<boolean> {
  if (!forAccount(opts.accountId) || !opts.projectId || isDraft(opts.threadKey))
    return false;
  await whenSaved(key(opts.projectId, opts.threadKey!));
  const client = api();
  if (!client) return false;
  const target = { project_id: opts.projectId, thread_id: opts.threadKey! };
  const startedAt = writeSeq;
  try {
    apply(
      await client.getPaymentSelections({ targets: [target], touch: true }),
      [target],
      startedAt,
    );
    emit();
    return true;
  } catch (err) {
    // Fall back to the cached choice; the host revalidates at admission.
    console.warn("could not refresh agent payment selection", err);
    return false;
  }
}

/** Re-read everything cached, e.g. after another device changed it. */
export function refreshPaymentSelections(): void {
  for (const k of [...loaded]) {
    // The choice being saved is newer than anything the server has.
    if (saving.has(k)) continue;
    const [project_id, ...rest] = k.split(":");
    schedule({ project_id, thread_id: rest.join(":") });
    loaded.delete(k);
  }
  defaultsLoaded = false;
}

if (typeof window !== "undefined") {
  const refresh = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    )
      return;
    refreshPaymentSelections();
  };
  window.addEventListener("focus", refresh);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", refresh);
}

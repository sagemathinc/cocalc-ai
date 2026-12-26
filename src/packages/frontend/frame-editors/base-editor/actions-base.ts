/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// cSpell:ignore multifile errorstyle subframe rtex popout codegen autobuild titlebar

/*
Base Editor Actions -- common functionality shared by many frame editor actions.

It defines saving files, managing cursor positions, managing gutter markers, and
managing terminals. It also contains functions for handling formatting and
spell checking, as well as utility functions for working with the editor state.

WARNING: Some editors (e.g., for X11 and Jupyter) derive from this even though
they aren't used for code editing. This file intentionally avoids assumptions
about string-only docs (e.g., SyncString.to_str) in subclasses.
*/

const WIKI_HELP_URL = "https://github.com/sagemathinc/cocalc/wiki/";
const SAVE_ERROR = "Error saving file to disk";
const FILE_SERVER_NOT_INITIALIZED = "file server not initialized";
const SAVE_TO_DISK_FILE_SERVER_RETRY_DELAYS_MS = [
  500, 1000, 2000, 4000, 8000,
] as const;
const FAST_OPEN_SYNCSTRING_DISABLE_QUERY_PARAM =
  "cocalc_disable_fast_open_syncstring";
const FAST_OPEN_SYNCSTRING_DISABLE_LOCAL_STORAGE_KEY =
  "cocalc.disable_fast_open.syncstring";
const FAST_OPEN_SYNCSTRING_STATUS = "Loading live collaboration...";
const FAST_OPEN_HANDOFF_DIFF_STATUS =
  "Updated to the latest live collaboration state.";
const ANCHOR_CHAT_READY_TIMEOUT_MS = 8000;
const RUN_CODE_TERMINAL = "run_code_terminal";

type ProgrammaticLineNavigation = {
  line: number;
  cursor?: boolean;
  focus?: boolean;
  frameId?: string;
  ch?: number;
};

type ProgrammaticLineNavigationOptions = {
  shouldContinue?: () => boolean;
  onApplied?: () => void;
};

function parseBooleanFlag(value?: string | null): boolean | undefined {
  if (value == null) return;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return;
}

function isFastOpenSyncstringEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const queryDisable = parseBooleanFlag(
      new URLSearchParams(window.location.search).get(
        FAST_OPEN_SYNCSTRING_DISABLE_QUERY_PARAM,
      ),
    );
    if (queryDisable === true) {
      return false;
    }
  } catch {
    // no-op
  }
  try {
    const localDisable = parseBooleanFlag(
      window.localStorage.getItem(
        FAST_OPEN_SYNCSTRING_DISABLE_LOCAL_STORAGE_KEY,
      ),
    );
    if (localDisable === true) {
      return false;
    }
  } catch {
    // no-op
  }
  return true;
}

// Saves text through the browser's download, without the server.
function downloadText(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function isFileServerNotInitializedError(err: unknown): boolean {
  const message =
    typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
        ? (err as { message: string }).message
        : `${err}`;
  return message.toLowerCase().includes(FILE_SERVER_NOT_INITIALIZED);
}

// A save that failed only because the connection to the project dropped (a
// project-host restart, a brief network or tunnel blip) is retried like an
// uninitialized file server: the connection is usually back within seconds,
// and showing "Error saving file to disk" for that is alarming and wrong.
export function isTransientDisconnectSaveError(err: unknown): boolean {
  // conat's structured code when a request's reply inbox was lost with the
  // connection (the message is "request reply inbox was replaced or closed")
  if ((err as { code?: unknown })?.code === "CONNECTION_LOST") {
    return true;
  }
  const message = (
    typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
        ? (err as { message: string }).message
        : `${err}`
  )
    .toLowerCase()
    .trim();
  return (
    message.includes("socket has been disconnected") ||
    message.includes("socket is disconnected") ||
    message === "disconnected" ||
    message === "error: disconnected"
  );
}

function isRetryableSaveError(err: unknown): boolean {
  return (
    isFileServerNotInitializedError(err) || isTransientDisconnectSaveError(err)
  );
}

export async function saveToDiskWithFileServerRetry({
  retryDelaysMs = SAVE_TO_DISK_FILE_SERVER_RETRY_DELAYS_MS,
  save,
  shouldRetry = () => true,
  wait = delay,
}: {
  retryDelaysMs?: readonly number[];
  save: () => Promise<void>;
  shouldRetry?: () => boolean;
  wait?: (ms: number) => Promise<unknown>;
}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await save();
      return;
    } catch (err) {
      if (
        !isRetryableSaveError(err) ||
        attempt >= retryDelaysMs.length ||
        !shouldRetry()
      ) {
        throw err;
      }
      await wait(retryDelaysMs[attempt]);
      if (!shouldRetry()) {
        throw err;
      }
    }
  }
}

import type { ReactNode } from "react";
import $ from "jquery";
import { alert_message } from "@cocalc/frontend/alerts";
import {
  Actions as BaseActions,
  Rendered,
  Store,
  TypedMap,
  createTypedMap,
  redux,
} from "@cocalc/frontend/app-framework";
import type { PageActions } from "@cocalc/frontend/app/actions";
import { normalizeUserFacingError } from "@cocalc/frontend/components/user-facing-error";
import { get_buffer, set_buffer } from "@cocalc/frontend/copy-paste-buffer";
import { getStudentProjectFunctionality } from "@cocalc/frontend/course/configuration/customize-student-project-functionality";
import { openProjectDocs } from "@cocalc/frontend/docs/navigation";
import { filenameMode } from "@cocalc/frontend/file-associations";
import { canUseSyncDocHistory } from "@cocalc/frontend/lib/syncdoc-history";
import { ensureSideChatActions } from "@cocalc/frontend/chat/unread";
import { chat } from "@cocalc/frontend/frame-editors/generic/chat";
import { syncdocDiagnosticLog } from "@cocalc/frontend/syncdoc-diagnostics";
import { open_new_tab } from "@cocalc/frontend/misc";
import type { FragmentId } from "@cocalc/frontend/misc/fragment-id";
import Fragment from "@cocalc/frontend/misc/fragment-id";
import { recordProductActivity } from "@cocalc/frontend/monitoring/product-activity";
import {
  delete_local_storage,
  get_local_storage,
  set_local_storage,
} from "@cocalc/frontend/misc/local-storage";
import {
  log_opened_time,
  mark_file_open_v2_phase,
  mark_open_phase,
  restart_open_timer,
} from "@cocalc/frontend/project/open-file";
import { ensure_project_running } from "@cocalc/frontend/project/project-start-warning";
import { AvailableFeatures } from "@cocalc/frontend/project_configuration";
import { type SyncOpts, type PatchId } from "@cocalc/sync";
import { SyncDB } from "@cocalc/sync/editor/db";
import { from_str as syncdbFromString } from "@cocalc/sync/editor/db/doc";
import { getSyncDocDescriptor } from "@cocalc/sync/editor/doctypes";
import { from_str as immerdbFromString } from "@cocalc/sync/editor/immer-db/doc";
import { apply_patch, make_patch } from "@cocalc/util/patch";
import type { SyncString } from "@cocalc/sync/editor/string/sync";
import { once, until } from "@cocalc/util/async-utils";
import {
  Options as FormatterOptions,
  Exts as FormatterExts,
  Syntax as FormatterSyntax,
  Tool as FormatterTool,
  ext2syntax,
  syntax2tool,
} from "@cocalc/util/code-formatter";
import {
  TIMEOUT_CALLING_PROJECT_MSG,
  isTimeoutCallingProject,
} from "@cocalc/util/consts/project";
import {
  aux_file,
  filename_extension,
  history_path,
  len,
  path_to_tab,
  tab_to_path,
  path_split,
  uuid,
} from "@cocalc/util/misc";
import { isChatPath } from "@cocalc/frontend/chat/paths";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import type { TourProps } from "antd";
import { delay } from "awaiting";
import * as CodeMirror from "codemirror";
import { List, Map, fromJS, Set as iSet } from "immutable";
import { debounce } from "lodash";
import { set_account_table } from "../../account/util";
import { default_opts } from "../codemirror/cm-options";
import {
  hasCustomLayout,
  loadCustomLayout,
  saveCustomLayout,
} from "../frame-tree/frame-editor-settings";
import * as tree_ops from "../frame-tree/tree-ops";
import {
  ConnectionStatus,
  ErrorStyles,
  FrameDirection,
  FrameTree,
  ImmutableFrameTree,
  SetMap,
} from "../frame-tree/types";
import {
  get_default_font_size,
  log_error,
  syncdb2,
  immerdb2,
  syncstring,
  syncstring2,
} from "../generic/client";
import { FakeSyncdb, FakeSyncstring } from "../generic/syncstring-fake";
import { MergeCoordinator } from "../code-editor/sync";
import { SyncAdapter } from "../code-editor/sync-adapter";
import "../generic/codemirror-plugins";
import languageModelCreateChat, { Options } from "../ai/create-chat";
import type {
  ContextInfo as LanguageModelContextInfo,
  Scope as LanguageModelScope,
} from "../ai/types";
import { SettingsObject } from "../settings/types";
import type { Terminal } from "../terminal-editor/connected-terminal";
import { TerminalManager } from "../terminal-editor/terminal-manager";
import type { TimeTravelActions } from "../time-travel-editor/actions";
import {
  CodeEditor,
  CodeEditorManager,
} from "../code-editor/code-editor-manager";
import { DEFAULT_TERM_ENV } from "../code-editor/const";
import * as cm_doc_cache from "../code-editor/doc";
import { SHELLS } from "../code-editor/editor";
import { buildRunCommand } from "../code-editor/run-commands";
import { test_line } from "../code-editor/simulate_typing";
import { misspelled_words } from "../code-editor/spell-check";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { lite } from "@cocalc/frontend/lite";
import { isEqual } from "lodash";
import type {
  ReconnectPriority,
  RegisteredReconnectResource,
} from "@cocalc/frontend/conat/reconnect-coordinator";

interface gutterMarkerParams {
  line: number;
  gutter_id: string;
  component?: Rendered;
  handle?: string;
}

const GutterMarker = createTypedMap<gutterMarkerParams>();
type GutterMarkers = Map<string, TypedMap<gutterMarkerParams>>;

interface LocalViewParams {
  frame_tree?: Map<string, any>; // ImmutableFrameTree;
  active_id: string;
  full_id: string;
  editor_state?: unknown;
  version?: number;
  font_size?: number;
}

type LocalViewState = TypedMap<LocalViewParams>;

export interface CodeEditorState {
  project_id: string;
  path: string;
  local_view_state: any; // Generic use of Actions below makes this entirely befuddling...
  reload: Map<string, any>;
  resize: number;
  misspelled_words: iSet<string> | string;
  has_unsaved_changes: boolean;
  has_uncommitted_changes: boolean;
  show_uncommitted_changes: boolean;
  is_saving: boolean;
  is_loaded: boolean;
  gutter_markers: GutterMarkers;
  cursors: Map<any, any>;
  value?: string;
  load_time_estimate: number;
  error: string;
  errorstyle?: ErrorStyles;
  formatError?: string;
  formatInput?: string;
  status: string;
  rtc_status?: "loading" | "live" | "error" | "reconnecting";
  read_only: boolean;
  read_only_preview?: boolean;
  settings: Map<string, any>; // settings specific to this file (but **not** this user or browser), e.g., spell check language.
  complete: Map<string, any>;
  derived_file_types: iSet<string>;
  visible: boolean;
  switch_to_files: string[];
  pdf_invert_colors?: { [id: string]: boolean };
  // whether this account has a saved custom layout for this file's type
  has_custom_layout?: boolean;
}

/**
 * An error whose toast needs more than flat text -- emphasis, line breaks.
 * `node` is what the toast renders; `text` is the plain-text equivalent, which
 * is what gets reported to error tracking (a react element cannot be).
 */
export interface RichError {
  node: ReactNode;
  text: string;
}

export function isRichError(x: unknown): x is RichError {
  return (
    x != null &&
    typeof x === "object" &&
    "node" in x &&
    typeof (x as RichError).text === "string"
  );
}

export interface BaseEditorInitOptions {
  readOnlyPreview?: boolean;
  syncIdentityPathIsCanonical?: boolean;
}

function getActiveDisplayPathForEditor(actions: {
  path: string;
  project_id: string;
  redux?: any;
}): string {
  const projectStore = actions.redux?.getProjectStore?.(actions.project_id);
  const activeProjectTab = projectStore?.get?.("active_project_tab");
  if (typeof activeProjectTab === "string") {
    const activeDisplayPath = tab_to_path(activeProjectTab);
    if (typeof activeDisplayPath === "string") {
      const activeSyncPath = projectStore?.getIn?.([
        "open_files",
        activeDisplayPath,
        "sync_path",
      ]);
      if (activeSyncPath === actions.path) {
        return activeDisplayPath;
      }
    }
  }

  const openFiles = projectStore?.get?.("open_files");
  let displayPath: string | undefined;
  openFiles?.forEach?.((_obj, path) => {
    if (displayPath != null) {
      return;
    }
    if (openFiles.getIn?.([path, "sync_path"]) === actions.path) {
      displayPath = path;
    }
  });
  return displayPath ?? actions.path;
}

/*
The signature of `BaseEditorActions.programmatically_goto_line`, for the callers
that only have loosely typed editor actions -- `AppRedux.getEditorActions` has
no declared return type, so it hands back `any`.

Callers should type their local against this rather than hand-writing the
signature.  Then renaming or re-signaturing the method below is a compile error
at every call site, instead of silently turning an optional call into a no-op.
*/
/*
Optional capability of editor actions: scroll to where another user is working.
Implemented by editors with a notion of position richer than a line number --
jupyter (cells) and the whiteboard (elements).  Those classes `implements` this,
so renaming the method there is a compile error rather than a silently missing
member at the (untyped) call site in the avatar click handler.
*/
export interface GotoUserActions {
  gotoUser(account_id: string, frameId?: string): void;
}

export type ProgrammaticallyGotoLine =
  BaseEditorActions["programmatically_goto_line"];

export class BaseEditorActions<
  T extends CodeEditorState = CodeEditorState,
> extends BaseActions<T | CodeEditorState> {
  protected _state: "closed" | undefined;
  public _syncstring: SyncString;
  protected _syncdb?: SyncDB; /* auxiliary file optionally used for shared project configuration (e.g., for latex) */
  private _syncstring_init: boolean = false; // true once init has happened.
  private _syncdb_init: boolean = false; // true once init has happened
  protected _key_handler: any;
  protected _cm: { [key: string]: CodeMirror.Editor } = {};

  protected terminals: TerminalManager<T>;
  private code_editors: CodeEditorManager<T>;
  private reconnectResource?: RegisteredReconnectResource;

  protected doctype: string = "syncstring";

  ////////
  // these are for doctype "syncdb":
  protected primary_keys: string[] = [];
  protected string_cols: string[] = [];
  protected syncDocOptions: Partial<SyncOpts> = {};
  protected disable_cursors: boolean = false;
  ////////

  public project_id: string;
  public path: string;
  public store: Store<T>;

  private _save_local_view_state: () => void;
  private _cm_selections: any;
  private _update_misspelled_words_last_hash: any;
  private _active_id_history: string[] = [];
  // Prevent a delayed account-layout lookup from overwriting frame changes
  // made after a fresh editor became interactive.
  private _frame_tree_revision: number = 0;
  private _spellcheck_is_supported: boolean = false;
  private optimisticFastOpenEnabled: boolean = isFastOpenSyncstringEnabled();
  private optimisticFastOpenToken: number = 0;
  private optimisticFastOpenValue?: string;
  private optimisticFastOpenApplied: boolean = false;
  private optimisticFastOpenStatusToken: number = 0;
  private optimisticFastOpenNavigation?: ProgrammaticLineNavigation;
  private optimisticFastOpenNavigationApplied: boolean = false;
  private readOnlyPreview: boolean = false;
  // True when the next syncstring change event is expected to be our own commit,
  // so remote handling can skip re-merging our own write.
  private _suppress_remote_once: boolean = false;
  protected mergeCoordinator?: MergeCoordinator;
  protected syncAdapter?: SyncAdapter;
  private readonly recoverAfterUnexpectedSyncdocClose = () => {
    this.close();
  };
  private readonly handleSyncstringClosed = () => {
    this.syncAdapter?.dispose();
    this.recoverAfterUnexpectedSyncdocClose();
  };
  private readonly handleSyncdbClosed = () => {
    this.recoverAfterUnexpectedSyncdocClose();
  };
  private readonly handleSyncdocDisconnected = () => {
    if (this.tracksLiveSyncdocStatus()) {
      this.setState({ rtc_status: this.disconnectedRtcStatus() });
    }
    syncdocDiagnosticLog("editor syncdoc disconnected", {
      project_id: this.project_id,
      path: this.path,
      state: this.debugSyncdocState(),
    });
    this.reconnectResource?.requestReconnect({
      reason: "editor_syncdoc_disconnected",
    });
  };
  private readonly handleSyncdocConnected = () => {
    if (!this.tracksLiveSyncdocStatus()) {
      return;
    }
    this.setState({
      rtc_status: this.areSyncdocsLiveConnected()
        ? "live"
        : this.disconnectedRtcStatus(),
    });
    syncdocDiagnosticLog("editor syncdoc connected", {
      project_id: this.project_id,
      path: this.path,
      state: this.debugSyncdocState(),
    });
  };

  private tracksLiveSyncdocStatus(): boolean {
    return this.doctype !== "none" && !this.isClosed();
  }

  private disconnectedRtcStatus(): "loading" | "reconnecting" {
    return this.store?.get("is_loaded") ? "reconnecting" : "loading";
  }

  // Centralized merge state between local CM buffer and remote syncstring.
  protected getMergeCoordinator(): MergeCoordinator {
    if (!this.mergeCoordinator) {
      this.mergeCoordinator = new MergeCoordinator({
        getLocal: () => this._get_cm(undefined, true)?.getValue?.(),
        applyMerged: (merged) => this.applyMergedBuffer(merged),
      });
    }
    return this.mergeCoordinator;
  }

  // Safe wrapper to read the latest syncstring version, if available.
  protected getLatestVersion(): PatchId | undefined {
    try {
      const versions = this._syncstring.versions();
      return versions[versions.length - 1];
    } catch {
      return undefined;
    }
  }

  // Apply a merged value into the editor buffer (diffed for minimal cursor jump).
  protected applyMergedBuffer(merged: string): void {
    const cm = this._get_cm(undefined, true);
    if (!cm) {
      this.setState({ value: merged });
      return;
    }
    const cmAny: any = cm;
    cm.operation(() => {
      cmAny._applying_remote = true;
      cmAny.setValueNoJump(merged);
      delete cmAny._applying_remote;
    });
    this.setState({ value: merged });
  }

  private canUseOptimisticFastOpen(): boolean {
    return this.optimisticFastOpenEnabled && this.doctype === "syncstring";
  }

  private startOptimisticFastOpen(): void {
    if (!this.canUseOptimisticFastOpen()) return;
    const fs = this._get_project_actions()?.fs?.();
    if (typeof fs?.readFile !== "function") return;
    const token = ++this.optimisticFastOpenToken;
    void (async () => {
      try {
        const raw = await fs.readFile(this.path, "utf8");
        if (this.isClosed() || token !== this.optimisticFastOpenToken) return;
        if (this._syncstring?.get_state?.() === "ready") return;
        const value =
          typeof raw === "string"
            ? raw
            : ((raw as any)?.toString?.("utf8") ?? `${raw ?? ""}`);
        this.optimisticFastOpenValue = value;
        this.optimisticFastOpenApplied = true;
        this.setState({
          value,
          is_loaded: true,
          read_only: true,
          status: FAST_OPEN_SYNCSTRING_STATUS,
          rtc_status: "loading",
        });
        mark_open_phase(this.project_id, this.path, "optimistic_ready", {
          bytes: value.length,
        });
        // "Visible to user" for fast-open is when this fs.readFile result lands.
        log_opened_time(this.project_id, this.path);
        this.applyPendingOptimisticFastOpenNavigation(token);
      } catch {
        // fallback to normal path when optimistic read fails
      }
    })();
  }

  private applyPendingOptimisticFastOpenNavigation(token: number): void {
    const navigation = this.optimisticFastOpenNavigation;
    if (navigation == null || !this.optimisticFastOpenApplied) return;
    void this.applyProgrammaticLineNavigation(navigation, {
      shouldContinue: () =>
        !this.isClosed() &&
        this.optimisticFastOpenApplied &&
        token === this.optimisticFastOpenToken &&
        navigation === this.optimisticFastOpenNavigation,
      onApplied: () => {
        if (
          this.optimisticFastOpenApplied &&
          token === this.optimisticFastOpenToken &&
          navigation === this.optimisticFastOpenNavigation
        ) {
          this.optimisticFastOpenNavigationApplied = true;
        }
      },
    });
  }

  private completeOptimisticFastOpen(): void {
    const navigation = this.optimisticFastOpenNavigation;
    const navigationApplied = this.optimisticFastOpenNavigationApplied;
    this.optimisticFastOpenNavigation = undefined;
    this.optimisticFastOpenNavigationApplied = false;
    if (!this.optimisticFastOpenApplied) {
      if (navigation != null) {
        void this.applyProgrammaticLineNavigation(navigation);
      }
      return;
    }
    this.optimisticFastOpenToken += 1;
    this.optimisticFastOpenApplied = false;
    let liveValue: string | undefined;
    let differs = false;
    try {
      liveValue = this._syncstring?.to_str();
    } catch {
      liveValue = undefined;
    }
    if (this.optimisticFastOpenValue != null && liveValue != null) {
      if (this.optimisticFastOpenValue !== liveValue) {
        differs = true;
        mark_open_phase(this.project_id, this.path, "handoff_differs", {
          optimistic_bytes: this.optimisticFastOpenValue.length,
          live_bytes: liveValue.length,
        });
      }
      if (differs) {
        // The editor buffer was created from the value read from disk, which
        // can be seconds behind the synced document while others edit it, and
        // a live buffer is not updated from the store (see
        // codemirror-editor.tsx). Show the synced value in it, and make that
        // the merge base: the buffer was read-only, so it has no edits of its
        // own. Otherwise the next merge, or the first save, would take the
        // stale text for the user's edits and revert everyone's recent work.
        this.applyMergedBuffer(liveValue);
        this.getMergeCoordinator().seedBase(liveValue, this.getLatestVersion());
      } else {
        this.setState({ value: liveValue });
      }
    }
    this.optimisticFastOpenValue = undefined;
    if (this.store?.get("status") === FAST_OPEN_SYNCSTRING_STATUS) {
      this.setState({ status: "" });
    }
    this._syncstring_metadata();
    if (differs) {
      this.setTransientOptimisticFastOpenStatus(FAST_OPEN_HANDOFF_DIFF_STATUS);
    }
    this.setState({ rtc_status: "live" });
    mark_open_phase(this.project_id, this.path, "handoff_done");
    if (navigation != null && (differs || !navigationApplied)) {
      void this.applyProgrammaticLineNavigation(navigation);
    }
  }

  private setTransientOptimisticFastOpenStatus(
    status: string,
    durationMs: number = 5000,
  ): void {
    const token = ++this.optimisticFastOpenStatusToken;
    this.setState({ status });
    void (async () => {
      await delay(durationMs);
      if (this.isClosed()) return;
      if (token !== this.optimisticFastOpenStatusToken) return;
      if (this.store?.get("status") === status) {
        this.setState({ status: "" });
      }
    })();
  }

  // Entry point for any syncstring change: merge remote with live buffer and apply.
  protected handleRemoteSyncstringChange(remoteValue: string): void {
    const latest = this.getLatestVersion();
    const manager = this.getMergeCoordinator();
    const isSelfChange = this._suppress_remote_once;
    this._suppress_remote_once = false;
    const cm = this._get_cm(undefined, true);
    const localSnapshot = cm?.getValue?.();

    if (isSelfChange) {
      // Our own commit echoed back. set_syncstring recorded the value it
      // wrote as the base. The committed value can also contain remote
      // changes that the commit was rebased onto and the buffer does not show
      // yet: merge those in, keeping anything typed since the commit.
      if (!cm || localSnapshot === remoteValue) {
        manager.recordLocalCommit(remoteValue, latest);
        // Keep store in sync without rewriting the buffer, but avoid
        // dispatching a redundant store update when nothing changed.
        if (this.store?.get("value") !== remoteValue) {
          this.setState({ value: remoteValue });
        }
        return;
      }
      manager.mergeRemote(remoteValue, latest, localSnapshot);
      return;
    }

    if (manager.getBaseValue() == null) {
      // First remote we see — assume current buffer is the local side so we
      // can preserve unsaved edits when merging.
      manager.seedBase(localSnapshot ?? remoteValue, latest);
    }
    manager.mergeRemote(remoteValue, latest, localSnapshot);
  }

  // We store these actions here so that we can remove the actions
  // and store for time travel when this editor is closed.
  public timeTravelActions?: TimeTravelActions;

  // multifile support. this will be set to the path of the parent file (master)
  protected parent_file: string | undefined = undefined;

  private applyDoctypeForPath(path: string): void {
    if (this.doctype !== "syncstring") return;
    const descriptor = getSyncDocDescriptor(path);
    if (descriptor.doctype === "syncstring") return;
    this.doctype = descriptor.doctype;
    this.primary_keys = descriptor.primary_keys;
    this.string_cols = descriptor.string_cols;
  }

  _init(
    project_id: string,
    path: string,
    store: any,
    initOptions?: BaseEditorInitOptions,
  ): void {
    this._save_local_view_state = debounce(
      () => this.__save_local_view_state(),
      1500,
    );

    this.project_id = project_id;
    this.path = path;
    this.applyDoctypeForPath(path);
    this.store = store;
    this.terminals = new TerminalManager<T>(this);
    this.code_editors = new CodeEditorManager<T>(this);

    this.format = reuseInFlight(this.format.bind(this));

    this.set_resize = debounce(this.set_resize.bind(this), 20, {
      leading: false,
      trailing: true,
    });

    this.readOnlyPreview = !!initOptions?.readOnlyPreview;
    if (this.readOnlyPreview) {
      this.initReadOnlyPreview();
      return;
    }

    if (initOptions?.syncIdentityPathIsCanonical) {
      this.syncDocOptions = {
        ...this.syncDocOptions,
        syncIdentityPathIsCanonical: true,
      };
    }

    this._init_syncstring();
    this.initReconnectResource();

    this.setInitialState();

    if ((this as any)._init2) {
      (this as any)._init2();
    }
  }

  private setInitialState(): void {
    this.setState({
      value: "Loading...",
      local_view_state: this._load_local_view_state(),
      reload: Map(),
      resize: 0,
      misspelled_words: iSet(),
      has_unsaved_changes: false,
      has_uncommitted_changes: false,
      show_uncommitted_changes: false,
      is_saving: false,
      gutter_markers: Map(),
      cursors: Map(),
      settings: fromJS(this._default_settings()),
      complete: Map(),
    });
  }

  private initReadOnlyPreview(): void {
    const syncdoc = this.createReadOnlyPreviewSyncdoc();
    if (syncdoc == null) {
      this.topError(
        `Read-only preview is not supported for doctype '${this.doctype}'.`,
      );
      return;
    }
    this._syncstring = syncdoc as unknown as SyncString;

    restart_open_timer(this.project_id, this.path, {
      source: "read_only_preview",
    });
    this.setInitialState();
    this.setState({
      read_only: true,
      read_only_preview: true,
      status: "Loading read-only preview...",
      rtc_status: "loading",
    });

    if ((this as any)._init2) {
      (this as any)._init2();
    }

    void this.loadReadOnlyPreview();
  }

  public reloadReadOnlyPreview(): void {
    if (!this.readOnlyPreview) {
      return;
    }
    void this.loadReadOnlyPreview({ reload: true });
  }

  private async loadReadOnlyPreview({
    reload = false,
  }: { reload?: boolean } = {}): Promise<void> {
    const fs = this._get_project_actions()?.fs?.();
    if (typeof fs?.readFile !== "function") {
      this.setState({ rtc_status: "error" });
      this.topError(
        "Project filesystem is not available for read-only preview.",
      );
      return;
    }

    this.setState({
      read_only: true,
      read_only_preview: true,
      status: reload
        ? "Reloading read-only preview..."
        : "Loading read-only preview...",
      rtc_status: "loading",
    });

    try {
      const raw = await fs.readFile(this.path, "utf8");
      if (this.isClosed()) return;
      const value =
        typeof raw === "string"
          ? raw
          : ((raw as any)?.toString?.("utf8") ?? `${raw ?? ""}`);
      const wasReady = this._syncstring.get_state?.() === "ready";
      this._syncstring.from_str(value);
      this._syncstring_init = true;
      this._syncstring_metadata();
      if (this.doctype === "syncstring") {
        this._init_settings();
        this._init_syncstring_value();
        this.afterSyncReady();
        this._syncstring.emit("change");
      } else if (wasReady) {
        (this._syncstring as any).emit?.("reload");
      }
      if (!wasReady) {
        (this._syncstring as any).setReady?.();
      }
      this.setState({
        is_loaded: true,
        read_only: true,
        read_only_preview: true,
        status: "",
        rtc_status: "live",
      });
      mark_open_phase(
        this.project_id,
        this.path,
        reload ? "read_only_reload" : "optimistic_ready",
        {
          bytes: value.length,
          read_only: true,
        },
      );
      if (!reload) {
        log_opened_time(this.project_id, this.path);
      }
    } catch (err) {
      if (this.isClosed()) return;
      if (!reload) {
        (this._syncstring as any).setReady?.(err as Error);
      }
      this.setState({
        is_loaded: true,
        read_only: true,
        read_only_preview: true,
        rtc_status: "error",
        status: "",
      });
      this.topError(`Unable to load read-only preview: ${err}`);
    }
  }

  private createReadOnlyPreviewSyncdoc(): unknown | undefined {
    if (this.doctype === "syncstring") {
      return new FakeSyncstring({
        readOnly: true,
        autoReady: false,
      });
    }
    if (this.primary_keys == null || this.primary_keys.length <= 0) {
      return;
    }
    if (this.doctype === "syncdb") {
      return new FakeSyncdb({
        readOnly: true,
        opts: this.syncDocOptions as Record<string, unknown>,
        fromString: (value) =>
          syncdbFromString(value, this.primary_keys, this.string_cols),
      });
    }
    if (this.doctype === "immer") {
      return new FakeSyncdb({
        readOnly: true,
        opts: this.syncDocOptions as Record<string, unknown>,
        fromString: (value) =>
          immerdbFromString(value, this.primary_keys, this.string_cols),
      });
    }
  }

  // Init setting of value whenever syncstring changes --
  // this value in the store is used in derived classes (i.e., other frame editors)
  protected _init_syncstring_value(): void {
    // no-op in base; string editors override this with to_str/merge logic
  }

  // Hook invoked after syncstring is ready (text editors may seed merge state).
  protected afterSyncReady(): void {}

  // Init spellchecking whenever syncstring saves -- only used in derived classes, where
  // spelling makes sense...
  protected _init_spellcheck(): void {
    this._spellcheck_is_supported = true;
    this._syncstring.on(
      "save-to-disk",
      reuseInFlight(async (time) => {
        await this.update_misspelled_words(time);
      }),
    );
  }

  protected _init_syncstring(): void {
    if (this._syncstring == null) {
      // this._syncstring wasn't set in derived class so we set it here
      if (this.doctype == "none") {
        this._syncstring = syncstring({
          project_id: this.project_id,
          path: this.path,
          cursors: !this.disable_cursors,
          before_change_hook: () => this.set_syncstring_to_codemirror(),
          after_change_hook: () => this.set_codemirror_to_syncstring(),
          fake: true,
          patch_interval: 500,
          ...this.syncDocOptions,
        }) as SyncString;
      } else if (this.doctype == "syncstring") {
        this._syncstring = syncstring2({
          project_id: this.project_id,
          path: this.path,
          cursors: !this.disable_cursors,
          ...this.syncDocOptions,
        });
      } else if (this.doctype == "syncdb") {
        if (
          this.primary_keys == null ||
          this.primary_keys.length == null ||
          this.primary_keys.length <= 0
        ) {
          throw Error("primary_keys must be array of positive length");
        }
        this._syncstring = syncdb2({
          project_id: this.project_id,
          path: this.path,
          primary_keys: this.primary_keys,
          string_cols: this.string_cols,
          cursors: !this.disable_cursors,
          ...this.syncDocOptions,
        });
      } else if (this.doctype == "immer") {
        if (
          this.primary_keys == null ||
          this.primary_keys.length == null ||
          this.primary_keys.length <= 0
        ) {
          throw Error("primary_keys must be array of positive length");
        }
        this._syncstring = immerdb2({
          project_id: this.project_id,
          path: this.path,
          primary_keys: this.primary_keys,
          string_cols: this.string_cols,
          cursors: !this.disable_cursors,
          ...this.syncDocOptions,
        });
      } else {
        throw Error(`invalid doctype="${this.doctype}"`);
      }
    }
    this._syncstring.on("disconnected", this.handleSyncdocDisconnected);
    this._syncstring.on("connected", this.handleSyncdocConnected);
    this._syncstring.on("open-phase", this.handleSyncdocOpenPhase);

    // File-open timing starts when live sync initialization actually begins,
    // not when a tab was created in the background.
    restart_open_timer(this.project_id, this.path, { source: "sync_init" });
    if (this.doctype !== "none") {
      this.setState({ rtc_status: "loading" });
    }
    const sessionStart = Date.now();
    // Closes the document and every tab showing it; returns those tabs and
    // which one was in front.
    const closeSyncdocAndFile = (): {
      paths: string[];
      active?: string;
    } => {
      this._syncstring.close();
      const projectActions = this._get_project_actions();
      const store = projectActions?.get_store?.();
      const openFiles = store?.get("open_files");
      const activeTab = store?.get("active_project_tab");
      const syncPath = this.path;
      const toClose = new Set<string>();

      if (openFiles?.has?.(syncPath)) {
        toClose.add(syncPath);
      }
      openFiles?.forEach?.((_obj, displayPath) => {
        const mappedSyncPath = openFiles.getIn([displayPath, "sync_path"]);
        if (mappedSyncPath === syncPath) {
          toClose.add(displayPath);
        }
      });
      if (toClose.size === 0) {
        toClose.add(syncPath);
      }
      let active: string | undefined;
      for (const displayPath of toClose) {
        if (activeTab === path_to_tab(displayPath)) {
          active = displayPath;
          projectActions.close_tab(displayPath);
        } else {
          projectActions.close_file(displayPath);
        }
      }
      return { paths: [...toClose], active };
    };
    // Reopens the file in the same tabs, with one new session (bounded
    // history plan H1b-2: the old session is closed first).
    const reopenSyncdocAndFile = () => {
      const { paths, active } = closeSyncdocAndFile();
      const projectActions = this._get_project_actions();
      setTimeout(() => {
        for (const displayPath of paths) {
          projectActions?.open_file?.({
            path: displayPath,
            foreground: displayPath === active,
          });
        }
      }, 0);
    };
    this._syncstring.on("deleted", () => {
      // the file was deleted -- if we get this right when
      // initializing, we ask user if they want to create file; if
      // file has been opened file a while, just close it.
      if (Date.now() - sessionStart >= 10_000) {
        closeSyncdocAndFile();
      } else {
        // ask user
        (async () => {
          this.openAnywaysModalIsOpen = true;
          if (
            !(await this.redux.getActions("page").popconfirm({
              title: `${this.path} was deleted`,
              okText: "Open Anyways",
              cancelText: "Close",
            }))
          ) {
            closeSyncdocAndFile();
          }
          this.openAnywaysModalIsOpen = false;
        })();
      }
    });
    this._syncstring.on("history-unloadable", ({ restart } = {} as any) => {
      // The edit history holds an entry too large to load, and the saved
      // file does not provably include every edit, so nothing was reset
      // automatically.  Let the user choose (bounded history plan r3, §2.3).
      if (restart != null && restart != "file") {
        // no restart from a saved file is possible (e.g., a board)
        alert_message({
          type: "error",
          title: "The edit history cannot be loaded",
          message: `The edit history of ${this.path} contains an entry too large to load.`,
          block: true,
        });
        return;
      }
      (async () => {
        const page = this.redux.getActions("page");
        const restart = await page.popconfirm({
          title: `The edit history of ${this.path} cannot be loaded`,
          description:
            "Its edit history (TimeTravel) contains an entry too large to load, most likely a huge output. The file on disk is unchanged, but edits made after it was last saved are only in the edit history. You can restart the edit history from the saved file, or close the file and download it from the file explorer first.",
          okText: "Restart history from the saved file…",
          cancelText: "Close the file",
        });
        if (!restart) {
          closeSyncdocAndFile();
          return;
        }
        const confirmed = await page.popconfirm({
          title: "Restart the edit history from the saved file?",
          description:
            "Edits made after the file was last saved will be removed from the live document. They are moved to the archived history, which keeps only what can be loaded and is limited in size, so some of them may not be recoverable.",
          okText: "Restart history",
          cancelText: "Cancel and close the file",
        });
        if (!confirmed) {
          closeSyncdocAndFile();
          return;
        }
        try {
          const result = await this._syncstring.restartHistoryFromSavedFile();
          const lost =
            (result.dropped?.records ?? 0) +
            (result.droppedArchived?.records ?? 0);
          alert_message({
            type: "info",
            title: "Edit history restarted",
            message: `The edit history of ${this.path} was restarted from the saved file, which is opening now. Newer edits were moved to the archived history.${lost > 0 ? ` ${lost} history entries could not be kept in the archive.` : ""}`,
            block: true,
          });
        } catch (err) {
          alert_message({
            type: "error",
            title: "The edit history was not restarted",
            message: `${err}`,
          });
          closeSyncdocAndFile();
        }
      })();
    });
    this._syncstring.on(
      "history-reset",
      ({
        copies,
        cause,
      }: { copies?: string[]; cause?: "reset" | "replaced" } = {}) => {
        // The edit history was reset in another session, or replaced (e.g.,
        // the project was restored).  Everything this tab had is in the new
        // history or in the recovery copies; reopen.
        const what =
          cause == "replaced"
            ? "was replaced, e.g., by restoring the project"
            : "was reset in another session";
        alert_message({
          type: copies?.length ? "warning" : "info",
          title:
            cause == "replaced"
              ? "Edit history was replaced"
              : "Edit history was reset",
          message: copies?.length
            ? `The edit history of ${this.path} ${what}, which removed edits made here. They are saved in ${copies.join(", ")}. ${this.path} is opening again.`
            : `The edit history of ${this.path} ${what}; it is opening again.`,
          block: !!copies?.length,
        });
        reopenSyncdocAndFile();
      },
    );
    this._syncstring.on(
      "history-reset-unsaved",
      ({
        reason,
        copies,
        cause,
      }: {
        reason: string;
        copies?: string[];
        cause?: "reset" | "replaced";
      }) => {
        // NOT SAVED: the edit history was reset in another session (or
        // replaced), and the edits made here could not be saved to a recovery
        // copy.  They are only in this tab: offer a download, then retry or
        // reload.
        void this.handleHistoryResetUnsaved({ reason, copies, cause });
      },
    );

    const handleReady = (err?: Error) => {
      if (this._syncstring_init) {
        return;
      }
      mark_open_phase(this.project_id, this.path, "sync_ready");
      if (this.doctype != "none") {
        // doctype = 'none' must be handled elsewhere, e.g., terminals.
        log_opened_time(this.project_id, this.path);
      }

      if (err) {
        this.setState({ rtc_status: "error" });
        this.topError(`${err}\nFix this, then try opening the file again.`);
        return;
      }
      if (!this._syncstring || this.isClosed()) {
        // the doc could perhaps be closed by the time this init is fired, in which case just bail -- no point in trying to initialize anything.
        return;
      }

      this._syncstring_init = true;
      if (this.doctype !== "none") {
        this.setState({
          rtc_status: this.areSyncdocsLiveConnected()
            ? "live"
            : this.disconnectedRtcStatus(),
        });
      }
      this._syncstring_metadata();
      this._init_settings();
      this._init_syncstring_value();
      this.completeOptimisticFastOpen();
      if (
        !this.store.get("is_loaded") &&
        (this._syncdb === undefined || this._syncdb_init)
      ) {
        this.setState({ is_loaded: true });
      }

      this._syncstring.on(
        "metadata-change",
        this._syncstring_metadata.bind(this),
      );
      this._syncstring.on(
        "cursor_activity",
        this._syncstring_cursor_activity.bind(this),
      );
      this.afterSyncReady();
    };

    this._syncstring.once("ready", handleReady);
    if (this._syncstring.get_state?.() === "ready") {
      handleReady();
    }
    this.startOptimisticFastOpen();

    this._syncstring.once("load-time-estimate", (est) => {
      return this.setState({ load_time_estimate: est });
    });

    this._syncstring.on("save-to-disk", () => {
      // increment save_to_disk counter, so that react components can
      // react to save_to_disk event happening.
      this.set_reload("save_to_disk");
    });

    this._syncstring.once("error", (err) => {
      if (this.doctype !== "none") {
        this.setState({ rtc_status: "error" });
      }
      this.topError(`${err}\nFix this, then try opening the file again.`);
    });

    this._syncstring.once("closed", this.handleSyncstringClosed);

    this._syncstring.on(
      "has-uncommitted-changes",
      (has_uncommitted_changes) => {
        this.setState({ has_uncommitted_changes });
        if (!has_uncommitted_changes) {
          this.set_show_uncommitted_changes(false);
        }
      },
    );

    this._syncstring.on("has-unsaved-changes", (has_unsaved_changes) => {
      this.setState({ has_unsaved_changes });
      if (!has_unsaved_changes) {
        this.set_show_uncommitted_changes(false);
      }
    });

    this._syncstring.on("change", this.activity);
  }

  public get_syncstring() {
    return this._syncstring;
  }

  // Flag that there is activity (causes icon to turn orange).
  private activity = (): void => {
    this._get_project_actions()?.flag_file_activity(this.path);
  };

  private handleSyncdocOpenPhase = (payload: {
    phase?: unknown;
    elapsed_ms?: unknown;
    attempt?: unknown;
    error_code?: unknown;
    error_name?: unknown;
    prevalidated?: unknown;
    string_id_provided?: unknown;
  }): void => {
    const phase =
      typeof payload?.phase === "string" ? payload.phase.trim() : "";
    if (!phase) return;
    const details: Record<string, string | number | boolean | undefined> = {};
    if (Number.isFinite(Number(payload.elapsed_ms))) {
      details.syncdoc_elapsed_ms = Number(payload.elapsed_ms);
    }
    if (Number.isFinite(Number(payload.attempt))) {
      details.attempt = Number(payload.attempt);
    }
    if (typeof payload.error_code === "string") {
      details.error_code = payload.error_code.slice(0, 80);
    }
    if (typeof payload.error_name === "string") {
      details.error_name = payload.error_name.slice(0, 80);
    }
    if (typeof payload.prevalidated === "boolean") {
      details.prevalidated = payload.prevalidated;
    }
    if (typeof payload.string_id_provided === "boolean") {
      details.string_id_provided = payload.string_id_provided;
    }
    mark_file_open_v2_phase(
      this.project_id,
      this.path,
      `syncdoc.${phase}`,
      details,
    );
  };

  // This is currently NOT used in this base class.  It's used in other
  // editors to store shared configuration or other information.  E.g., it's
  // used by the latex editor to store the build command, master file, etc.
  _init_syncdb(
    primary_keys: string[],
    string_cols?: string[],
    path?: string,
  ): void {
    if (primary_keys.length <= 0) {
      throw Error("primary_keys must be array of positive length");
    }
    const aux = aux_file(path || this.path, "syncdb");
    this._syncdb = syncdb2({
      project_id: this.project_id,
      path: aux,
      primary_keys,
      string_cols,
      document_activity_interval: 0, // disable document-activity tracking for syncdb auxiliary files
    });
    this._syncdb.on("disconnected", this.handleSyncdocDisconnected);
    this._syncdb.on("connected", this.handleSyncdocConnected);
    this._syncdb.once("error", (err) => {
      if (this.doctype !== "none") {
        this.setState({ rtc_status: "error" });
      }
      this.topError(`${err}.\nFix this, then try opening the file again.`);
    });

    this._syncdb.once("closed", this.handleSyncdbClosed);

    this._syncdb.once("ready", async () => {
      // TODO -- there is a race condition setting up tables; throwing in this delay makes it work.
      // await delay(1000);
      this._syncdb_init = true;
      if (
        !this.store.get("is_loaded") &&
        (this._syncstring === undefined || this._syncstring_init)
      ) {
        this.setState({ is_loaded: true });
      }
    });

    this._syncdb.on("change", this.activity);
  }

  public not_ready(): boolean {
    return this._syncstring == null || this._syncstring.get_state() != "ready";
  }

  private initReconnectResource(): void {
    if (this.reconnectResource != null || this.doctype === "none") {
      return;
    }
    this.reconnectResource =
      webapp_client.conat_client.registerReconnectResource({
        project_id: this.project_id,
        canReconnect: () =>
          !this.isClosed() &&
          this._syncstring != null &&
          !this.isFakeSyncdoc(this._syncstring),
        isConnected: () => this.areSyncdocsLiveConnected(),
        probeOnForeground: () => !!this.store?.get("visible"),
        priority: () =>
          this.store?.get("visible") ? "foreground" : "background",
        reconnect: async () => {
          const priority = this.store?.get("visible")
            ? "foreground"
            : "background";
          syncdocDiagnosticLog("editor resource reconnect start", {
            project_id: this.project_id,
            path: this.path,
            priority,
            state: this.debugSyncdocState(),
          });
          if (
            !(await this.wait_until_syncdoc_live_connected(
              this._syncstring,
              priority,
            ))
          ) {
            throw Error("syncstring_not_live_connected");
          }
          if (
            !(await this.wait_until_syncdoc_live_connected(
              this._syncdb,
              priority,
            ))
          ) {
            throw Error("syncdb_not_live_connected");
          }
          syncdocDiagnosticLog("editor resource reconnect success", {
            project_id: this.project_id,
            path: this.path,
            priority,
            state: this.debugSyncdocState(),
          });
        },
      });
  }

  private isSyncdocLiveConnected(syncdoc?): boolean {
    if (syncdoc == null || this.isFakeSyncdoc(syncdoc)) {
      return true;
    }
    if (typeof syncdoc.is_live_connected === "function") {
      return syncdoc.is_live_connected();
    }
    return syncdoc.get_state() === "ready";
  }

  private areSyncdocsLiveConnected(): boolean {
    return (
      this.isSyncdocLiveConnected(this._syncstring) &&
      this.isSyncdocLiveConnected(this._syncdb)
    );
  }

  private debugOneSyncdoc(syncdoc: any) {
    if (syncdoc == null) return undefined;
    if (this.isFakeSyncdoc(syncdoc)) {
      return {
        fake: true,
        state: syncdoc.get_state?.(),
        readOnly: syncdoc.is_read_only?.(),
      };
    }
    const debug = syncdoc.debug_live_connection_state?.();
    return {
      state: syncdoc.get_state?.(),
      ready: syncdoc.isReady?.(),
      closed: syncdoc.isClosed?.(),
      readOnly: syncdoc.is_read_only?.(),
      liveConnected: this.isSyncdocLiveConnected(syncdoc),
      debug,
    };
  }

  public debugSyncdocState = () => {
    const store = this.store;
    const messageCache = (this as any).messageCache;
    const chatActions = (this as any).chatActions;
    return {
      name: this.name,
      project_id: this.project_id,
      path: this.path,
      doctype: this.doctype,
      closed: this.isClosed(),
      store: {
        is_loaded: store?.get?.("is_loaded"),
        read_only: store?.get?.("read_only"),
        read_only_preview: store?.get?.("read_only_preview"),
        rtc_status: store?.get?.("rtc_status"),
        status: store?.get?.("status"),
        visible: store?.get?.("visible"),
        has_unsaved_changes: store?.get?.("has_unsaved_changes"),
        has_uncommitted_changes: store?.get?.("has_uncommitted_changes"),
      },
      syncstring: this.debugOneSyncdoc(this._syncstring),
      syncdb: this.debugOneSyncdoc(this._syncdb),
      messageCache: messageCache?.debugState?.(),
      chatActions:
        chatActions == null
          ? undefined
          : Object.fromEntries(
              Object.entries(chatActions).map(([frameId, actions]: any) => [
                frameId,
                actions?.debugChatState?.(),
              ]),
            ),
    };
  };

  private async wait_until_syncdoc_live_connected(
    syncdoc?,
    priority: ReconnectPriority = "background",
  ): Promise<boolean> {
    if (
      syncdoc != null &&
      !this.isFakeSyncdoc(syncdoc) &&
      syncdoc.get_state?.() === "init"
    ) {
      await this.recover_syncdoc_now(syncdoc, priority, true);
    }
    if (!(await this.wait_until_syncdoc_ready(syncdoc))) {
      return false;
    }
    if (syncdoc == null || this.isFakeSyncdoc(syncdoc)) {
      return true;
    }
    await this.recover_syncdoc_now(syncdoc, priority, true);
    if (typeof syncdoc.wait_until_live_connected === "function") {
      try {
        await syncdoc.wait_until_live_connected();
      } catch {
        return false;
      }
      return !this.isClosed();
    }
    if (this.isSyncdocLiveConnected(syncdoc)) {
      return true;
    }
    try {
      await once(syncdoc, "connected");
    } catch {
      return false;
    }
    return !this.isClosed() && this.isSyncdocLiveConnected(syncdoc);
  }

  private async recover_syncdoc_now(
    syncdoc,
    priority: ReconnectPriority,
    force = false,
  ): Promise<void> {
    if (!force && this.isSyncdocLiveConnected(syncdoc)) {
      return;
    }
    const recoverNow = syncdoc?.recoverNow;
    if (typeof recoverNow !== "function") {
      return;
    }
    await recoverNow.call(syncdoc, {
      force,
      priority,
      reason: "editor_resource_reconnect",
    });
  }

  private isFakeSyncdoc(syncdoc): boolean {
    return !!(syncdoc as any)?.is_fake;
  }

  // could be overloaded...
  async _init_value(): Promise<void> {}

  // Reload the document.
  reload(id: string): void {
    if (this._terminal_command(id, "reload")) {
      return;
    }
    if (!this.store.get("is_loaded")) {
      // currently in the process of loading
      return;
    }
    // this sets is_loaded to false... loads, then sets is_loaded to true.
    this._init_value();
  }

  // Update the reload key in the store, which may *trigger* UI to
  // update itself as a result (e.g. a pdf preview or markdown preview pane).
  set_reload(type: string, hash?: number): void {
    if (this.store == null) return;
    const reload: Map<string, any> = this.store.get("reload", Map());
    if (!reload) {
      return;
    }
    if (hash === undefined) {
      if (!this._syncstring) {
        return;
      }
      hash = this._syncstring.hash_of_saved_version();
    }
    this.setState({
      reload: reload.set(type, hash),
    });
  }

  // Call this whenever the frames are moved, so that content can potentially
  // get updated due to resizing.  E.g., this ensures that codemirror editors
  // are properly updated (by calling cm.refresh()), so they don't look broken.
  // This is called when the window is resized.
  // It is only called when the editor is visible, and is always called
  // when it is shown.
  set_resize(): void {
    if (!this.store.get("visible")) return;
    this.setState({
      resize: this.store.get("resize", 0) + 1,
    });
  }

  /* Set the value of the CodeMirror editor document -- assumes it
     has been initialized and loaded (e.g., the react component is
     mounted).  If not, throws an exception (which is fine -- this is
     used for testing only).
    */
  set_cm_value(value: string): void {
    const cm = this._get_cm();
    if (!cm) {
      throw Error("some codemirror MUST be defined!");
    }
    cm.setValue(value);
  }

  isClosed = () => this._state == "closed";

  public close(): void {
    if (this.isClosed()) {
      return;
    }
    this.reconnectResource?.close();
    this.reconnectResource = undefined;
    this._state = "closed";
    window.removeEventListener("resize", this.set_resize);
    this.__save_local_view_state();
    // switch back to non-debounced version, in case called after this point.
    this._save_local_view_state = this.__save_local_view_state;
    if (this._key_handler != null) {
      (this.redux.getActions("page") as any).erase_active_key_handler(
        this._key_handler,
      );
      delete this._key_handler;
    }
    this.close_syncstring();
    this.close_syncdb();
    // Remove underlying codemirror doc from cache.
    cm_doc_cache.close(this.project_id, this.path);
    // Free up any allocated terminals.
    this.terminals.close();
    // Free up stuff related to code editors with different path
    this.code_editors.close();
  }

  private async close_syncstring(): Promise<void> {
    const s = this._syncstring;
    if (s == null) return;
    if (s.get_state() === "ready") {
      // syncstring was initialized; be sure not to
      // lose the very last change user made!
      this.set_syncstring_to_codemirror();
    }
    // @ts-ignore
    delete this._syncstring;
    s.removeListener?.("disconnected", this.handleSyncdocDisconnected);
    s.removeListener?.("connected", this.handleSyncdocConnected);
    s.removeListener?.("open-phase", this.handleSyncdocOpenPhase);
    s.removeListener?.("closed", this.handleSyncstringClosed);
    s.close(); // this should save synctables in syncstring
  }

  private async close_syncdb(): Promise<void> {
    if (this._syncdb == null) return;
    const s = this._syncdb;
    delete this._syncdb;
    s.removeListener?.("disconnected", this.handleSyncdocDisconnected);
    s.removeListener?.("connected", this.handleSyncdocConnected);
    s.removeListener?.("closed", this.handleSyncdbClosed);
    s.close();
  }

  private __save_local_view_state = (): void => {
    if (!this.store?.get("local_view_state")) return;
    this._save_local_view_state_value(this.store.get("local_view_state"));
  };

  private _save_local_view_state_value = (s: unknown): void => {
    let value;
    try {
      value = JSON.stringify(s);
    } catch (err) {
      // window.x = s;
      throw err;
    }
    set_local_storage(this.name, value);
  };

  _load_local_view_state(): LocalViewState {
    let local_view_state;
    const x = get_local_storage(this.name);
    if (x != null) {
      local_view_state = typeof x === "string" ? fromJS(JSON.parse(x)) : x;
    }
    if (local_view_state == null) {
      local_view_state = Map();
    }

    if (!local_view_state.has("version")) {
      // may use to deprecate in case we change format.
      local_view_state = local_view_state.set("version", 1);
    }

    if (!local_view_state.has("editor_state")) {
      local_view_state = local_view_state.set("editor_state", Map());
    }

    if (!local_view_state.has("font_size")) {
      local_view_state = local_view_state.set(
        "font_size",
        get_default_font_size(),
      );
    }

    let frame_tree = local_view_state.get("frame_tree");
    if (frame_tree == null) {
      frame_tree = this._default_frame_tree();
      // Nothing was stored locally for this file, so this is a fresh open:
      // apply the user's saved layout for this file type, if there is one.
      this._apply_custom_layout_if_available();
    } else {
      // There is a local layout, so leave it alone -- but still find out
      // whether a saved layout exists, so the menu entry can be enabled.
      this._check_custom_layout_exists();
      frame_tree = tree_ops.assign_ids(frame_tree);
      frame_tree = tree_ops.ensure_ids_are_unique(frame_tree);
      frame_tree = tree_ops.migrateToNary(frame_tree);
      frame_tree = tree_ops.collapse_trivial(frame_tree);
      try {
        tree_ops.get_some_leaf_id(frame_tree);
      } catch {
        frame_tree = this._default_frame_tree();
      }
    }
    local_view_state = local_view_state.set("frame_tree", frame_tree);

    const active_id = local_view_state.get("active_id");
    if (active_id == null || !tree_ops.is_leaf_id(frame_tree, active_id)) {
      local_view_state = local_view_state.set(
        "active_id",
        tree_ops.get_some_leaf_id(frame_tree),
      );
    }

    return local_view_state;
  }

  reset_local_view_state(): void {
    delete_local_storage(this.name);
    this.setState({ local_view_state: this._load_local_view_state() });
    this.reset_frame_tree();
  }

  set_local_view_state(obj: LocalViewParams): void {
    if (this._state === "closed") {
      return;
    }
    // Set local state related to what we see/search for/etc.
    let local = this.store.get("local_view_state");
    for (const key in obj) {
      const coerced_key = key as keyof LocalViewParams;
      const value = obj[coerced_key];
      local = local.set(coerced_key, fromJS(value));
    }
    this.setState({
      local_view_state: local,
    });
    this._save_local_view_state();
  }

  _is_leaf_id(id: string): boolean {
    return tree_ops.is_leaf_id(
      this.store.getIn(["local_view_state", "frame_tree"]) as any,
      id,
    );
  }

  // removed : void return decl due to codemirror highlighting issue -- https://github.com/sagemathinc/cocalc/issues/3545
  _assert_is_leaf_id(id: string, caller: string) {
    if (!this._is_leaf_id(id)) {
      throw Error(`${caller} -- no leaf with id ${id}`);
    }
  }

  // Set which frame is active (unless setting is blocked).
  // Writes a warning to the console log if try to set an active_id, and there is no
  // leaf with that id.  If ignore_if_missing is true, then don't write warning.
  // If a different frame is maximized, switch out of maximized mode.
  public set_active_id(active_id: string, ignore_if_missing?: boolean): void {
    if (this._state === "closed" || this.store == null) return;
    // Set the active_id, if necessary.
    const local = this.store.get("local_view_state");
    if (local == null) return;
    if (local.get("active_id") === active_id) {
      // already set -- nothing more to do
      return;
    }

    if (!this._is_leaf_id(active_id)) {
      if (ignore_if_missing) return;
      console.warn(`WARNING: set_active_id - no leaf with id "${active_id}"`);
      return;
    }

    // record which id is being made active.
    this._active_id_history.push(active_id);
    if (this._active_id_history.length > 100) {
      this._active_id_history = this._active_id_history.slice(
        this._active_id_history.length - 100,
      );
    }

    // We delete full_id to de-maximize if in full screen mode,
    // so the active_id frame is visible.
    this.setState({
      local_view_state: local.set("active_id", active_id).delete("full_id"),
    });
    this._save_local_view_state();
    this.focus(active_id);
  }

  // Make whatever frame is defined and was most recently active
  // be the current active frame.
  make_most_recent_frame_active(): void {
    let id: string | undefined = this._get_most_recent_active_frame_id();
    if (id) {
      this.set_active_id(id);
      return;
    }
    id = tree_ops.get_some_leaf_id(this._get_tree());
    if (id) {
      // must be true, since tree is always nontrivial!
      this.set_active_id(id);
    }
  }

  // Gets active_id.  the active_id **should** always
  // be defined, but if for some reason it is not, then
  // this function sets it and returns that.
  _get_active_id(): string {
    let id: string | undefined = this.store.getIn([
      "local_view_state",
      "active_id",
    ]);
    if (!id) {
      id = tree_ops.get_some_leaf_id(this._get_tree());
      this.set_active_id(id);
    }
    return id;
  }

  _get_tree(): ImmutableFrameTree {
    let tree: ImmutableFrameTree | undefined = this.store.getIn([
      "local_view_state",
      "frame_tree",
    ]);
    if (tree == null) {
      // Worrisome rare race condition when frame_tree not yet initialized.
      // See https://github.com/sagemathinc/cocalc/issues/3756
      const local_view_state = this._load_local_view_state();
      this.setState({ local_view_state });
      tree = local_view_state.get("frame_tree") as ImmutableFrameTree;
    }
    return tree;
  }

  _get_leaf_ids(): SetMap {
    return tree_ops.get_leaf_ids(this._get_tree());
  }

  public get_frame_ids_in_order(): string[] {
    return tree_ops.get_leaf_ids_in_order(this._get_tree());
  }

  public get_active_frame_id(): string | undefined {
    if (this._state === "closed" || this.store == null) return;
    return this.store.getIn(["local_view_state", "active_id"]);
  }

  public focus_next_frame(): boolean {
    return this.focus_adjacent_frame(1, true);
  }

  public focus_previous_frame(): boolean {
    return this.focus_adjacent_frame(-1, true);
  }

  public focus_next_frame_without_wrap(): boolean {
    return this.focus_adjacent_frame(1, false);
  }

  public focus_previous_frame_without_wrap(): boolean {
    return this.focus_adjacent_frame(-1, false);
  }

  private focus_adjacent_frame(direction: 1 | -1, wrap: boolean): boolean {
    const ids = this.get_frame_ids_in_order();
    if (ids.length <= 1) return false;
    const activeId = this.get_active_frame_id() ?? ids[0];
    const currentIndex = ids.indexOf(activeId);
    if (currentIndex === -1) {
      if (!wrap) return false;
      const nextIndex = direction > 0 ? 0 : ids.length - 1;
      this.set_active_id(ids[nextIndex], true);
      return true;
    }
    const nextIndex = currentIndex + direction;
    if (!wrap && (nextIndex < 0 || nextIndex >= ids.length)) {
      return false;
    }
    const wrappedIndex = (nextIndex + ids.length) % ids.length;
    this.set_active_id(ids[wrappedIndex], true);
    return true;
  }

  private get_parent_id(id): string | undefined {
    return tree_ops.get_parent_id(this._get_tree(), id);
  }

  _tree_op(op, ...args): void {
    let local = this.store.get("local_view_state");
    if (local == null) {
      return;
    }
    const t0 = local.get("frame_tree");
    if (t0 === undefined) {
      return;
    }
    const f: Function | undefined = tree_ops[op];
    if (f === undefined) {
      throw Error(`unknown tree op '${op}'`);
    }
    const t1 = f(t0, ...args);
    if (t1 !== t0) {
      this._frame_tree_revision += 1;
      if (op === "delete_node") {
        if (!tree_ops.is_leaf_id(t1, local.get("full_id"))) {
          local = local.delete("full_id");
        }
      }
      const nextLocal = local.set("frame_tree", t1);
      this.setState({ local_view_state: nextLocal });
      if (op === "delete_node") {
        this._save_local_view_state_value(nextLocal);
      } else {
        this._save_local_view_state();
      }
    }
  }

  // Process a raw frame tree: convert to immutable, assign IDs, ensure uniqueness
  private _process_frame_tree(rawTree: FrameTree): Map<string, any> {
    let frame_tree = fromJS(rawTree) as Map<string, any>;
    frame_tree = tree_ops.assign_ids(frame_tree);
    frame_tree = tree_ops.ensure_ids_are_unique(frame_tree);
    frame_tree = tree_ops.migrateToNary(frame_tree);
    frame_tree = tree_ops.collapse_trivial(frame_tree);
    return frame_tree;
  }

  _default_frame_tree(): Map<string, any> {
    return this._process_frame_tree(this._raw_default_frame_tree());
  }

  // overload this in derived classes to specify the default layout.
  _raw_default_frame_tree(): FrameTree {
    return { type: "cm" };
  }

  // Do a set operation on the frame tree. This is used
  // to change a field in some node in the tree.  Typically
  // obj is of the form {id:'blah', foo:'bar'}, which sets
  // node.foo = 'bar' in the tree node with id 'blah'.
  public set_frame_tree(obj: object): void {
    this._tree_op("set", obj);
  }

  // Same as set_frame_tree, but all fields except id
  // have "data-" prepended to them.  Use this for custom
  // data, so it doesn't interfere with generic data
  // like 'type' or 'font_size'.
  public set_frame_data(obj: object): void {
    const x: any = obj["id"] != null ? { id: obj["id"] } : {};
    for (const key in obj) {
      if (key === "id") continue;
      x["data-" + key] = obj[key];
    }
    this.set_frame_tree(x);
  }

  public _get_frame_data(id: string, key: string, def?: any): any {
    const node = this._get_frame_node(id);
    if (node == null) {
      return;
    }
    return node.get("data-" + key, def);
  }

  // Common logic to apply a processed frame tree and update state
  private _apply_frame_tree(tree: Map<string, any>): void {
    this._frame_tree_revision += 1;
    let local = this.store.get("local_view_state");
    local = local.set("frame_tree", tree);
    // Also make some id active, since existing active_id is no longer valid.
    local = local.set("active_id", tree_ops.get_some_leaf_id(tree));
    // Update state, so visible to UI.
    this.setState({ local_view_state: local });
    // And save this new state to localStorage.
    this._save_local_view_state();
    // Emit new-frame events
    for (const id in this._get_leaf_ids()) {
      const leaf = this._get_frame_node(id);
      if (leaf != null) {
        const type = leaf.get("type");
        this.store.emit("new-frame", { id, type });
      }
    }
  }

  // Reset the frame tree layout to the default.
  reset_frame_tree(): void {
    this._apply_frame_tree(this._default_frame_tree());
  }

  // Replace the entire frame tree with a custom tree structure
  replace_frame_tree(customTree: FrameTree): void {
    this._apply_frame_tree(this._process_frame_tree(customTree));
  }

  // Save the current frame layout as this account's layout for this file type.
  async save_custom_layout(): Promise<void> {
    const frameTree = this.store
      .get("local_view_state")
      ?.get("frame_tree")
      ?.toJS();
    if (frameTree == null) return;
    await saveCustomLayout(this.path, frameTree);
    this.setState({ has_custom_layout: true } as any);
  }

  // Apply this account's saved layout for this file type to the current file.
  async load_custom_layout(): Promise<void> {
    const layout = await loadCustomLayout(this.path);
    if (layout == null) return;
    this.replace_frame_tree(layout);
  }

  // Record whether a saved layout exists, so the menu can enable or gray out
  // the entry for applying it.
  private async _check_custom_layout_exists(): Promise<void> {
    try {
      const has = await hasCustomLayout(this.path);
      if (this._state === "closed") return;
      this.setState({ has_custom_layout: has } as any);
    } catch {
      // ignore -- this only controls whether a menu entry is enabled
    }
  }

  // Called when a file is opened with no locally stored layout: apply the
  // user's saved layout for this file type, if any.
  private async _apply_custom_layout_if_available(): Promise<void> {
    const frameTreeRevision = this._frame_tree_revision;
    try {
      const layout = await loadCustomLayout(this.path);
      if (this._state === "closed") return;
      this.setState({ has_custom_layout: layout != null } as any);
      if (layout != null && this._frame_tree_revision === frameTreeRevision) {
        this.replace_frame_tree(layout);
      }
    } catch {
      // silently ignore -- fall back to the built-in default layout
    }
  }

  set_frame_tree_leafs(obj): void {
    this._tree_op("set_leafs", obj);
  }

  swap_frames(idA: string, idB: string): void {
    this._tree_op("swap_nodes", idA, idB);
    this.set_resize?.();
  }

  move_frame(
    sourceId: string,
    targetId: string,
    position: tree_ops.DropPosition,
  ): void {
    this._tree_op("move_node", sourceId, targetId, position);
    this._tree_op("collapse_trivial");
    const tree = this._get_tree();
    let local = this.store.get("local_view_state");
    const fullId = local?.get("full_id");
    if (fullId) {
      if (position === "tab" || !tree_ops.is_leaf_id(tree, fullId)) {
        local = local.delete("full_id");
        this.setState({ local_view_state: local });
        this._save_local_view_state();
      }
    }
    this.set_active_id(sourceId, true);
    this.set_resize?.();
  }

  add_tab(tabsId: string, type: string, path?: string): void {
    const before = this._get_leaf_ids();
    this._tree_op("add_tab", tabsId, type, path);
    const after = this._get_leaf_ids();
    for (const newId in after) {
      if (!before[newId]) {
        this.set_active_id(newId);
        this.store.emit("new-frame", { id: newId, type });
        break;
      }
    }
    this.set_resize?.();
  }

  reorder_tab(
    tabsId: string,
    sourceFrameId: string,
    beforeFrameId: string | null,
  ): void {
    this._tree_op("reorder_tab", tabsId, sourceFrameId, beforeFrameId);
    this.set_active_id(sourceFrameId, true);
  }

  extract_tab(sourceId: string, position: tree_ops.DropPosition): void {
    this._tree_op("extract_from_tabs", sourceId, position);
    this._tree_op("collapse_trivial");
    this.set_active_id(sourceId, true);
    this.set_resize?.();
  }

  // Set the type of the given node, e.g., 'cm', 'markdown', etc.
  // NOTE: This is only meant to be used in derived classes right now.
  set_frame_type(id: string, type: string): void {
    const node = this._get_frame_node(id);
    if (node == null) return; // no such node
    const old_type = node.get("type");
    if (old_type == type) return; // no need to change type
    // save what is currently the most recent frame of this type.
    const prev_id = this._get_most_recent_active_frame_id_of_type(type);

    // default path
    let path = this.path;

    if (this._cm[id] && type != "cm") {
      // Make sure to clear cm cache in case switching type away,
      // in case the component unmount doesn't do this.
      delete (this._cm[id] as any).cocalc_actions;
      delete this._cm[id];
    }

    if (type != "terminal") {
      this.terminals.close_terminal(id);
    }

    // make sure there is no code editor manager for this frame (those
    // are only for subframe code editors).
    this.code_editors.close_code_editor(id);

    // inform that this frame "closed", e.g., so can clean up; note
    // that changing type is viewed as closing and opening with a new type.
    this.store.emit("close-frame", { id, type: old_type });

    // Reset the font size for the frame based on recent
    // pref for this type.
    let font_size: number = 0;
    if (prev_id) {
      const node = tree_ops.get_node(this._get_tree(), prev_id);
      if (node) {
        font_size = node.get("font_size");
      }
    }
    if (!font_size) {
      font_size = get_default_font_size();
    }
    this.set_frame_tree({
      id,
      type,
      path,
      title: undefined,
      connection_status: undefined,
      is_paused: undefined,
      font_size,
    });

    this.store.emit("new-frame", { id, type });
  }

  // Return undefined if the node with given id does not exist
  public _get_frame_node(id: string): Map<string, any> | undefined {
    return tree_ops.get_node(this._get_tree(), id);
  }

  _get_frame_type(id: string): string | undefined {
    const node = this._get_frame_node(id);
    if (node == null) {
      return;
    }
    return node.get("type");
  }

  _tree_is_single_leaf(): boolean {
    return tree_ops.is_leaf(this._get_tree());
  }

  closeChat() {
    this.redux.getProjectActions(this.project_id).set_chat_state(this.path, "");
  }

  // Delete the frame with given id.
  // If this is the active frame, then the new active frame becomes whichever
  // frame still exists that was most recently active before this frame.
  close_frame(id: string): void {
    if (this._tree_is_single_leaf()) {
      const node = this._get_frame_node(id);
      if (node == null) return; // does not exist.
      // Closing the only frame closes the file. Reset saved layout first so the
      // next open starts from the default frame tree.
      this.reset_local_view_state();
      // Also emit so that the fact it closed is known.
      const type = node.get("type");
      if (type == "chat") {
        this.closeChat();
      } else if (type == "terminal") {
        this.terminals.close_terminal(id);
      }
      this.store.emit("close-frame", { id, type, closingFile: true });
      this._get_project_actions()?.close_tab?.(
        getActiveDisplayPathForEditor(this),
      );
      return;
    }
    const node = this._get_frame_node(id);
    if (node == null) return; // does not exist.
    const type = node.get("type");
    if (type == "chat") {
      this.closeChat();
    }
    this._tree_op("delete_node", id);
    this.save_editor_state(id);
    if (this._cm_selections != null) {
      delete this._cm_selections[id];
    }
    if (this._cm[id] !== undefined) {
      delete (this._cm[id] as any).cocalc_actions;
      delete this._cm[id];
    }
    this.terminals.close_terminal(id);
    this.code_editors.close_code_editor(id);

    // if id is the current active_id, change to most recent one.
    if (id === this.store.getIn(["local_view_state", "active_id"])) {
      this.make_most_recent_frame_active();
    }

    this.store.emit("close-frame", { id, type });
  }

  // Close all frames that have the given path.
  // This will not close anything if path == this.path;
  // this is only for when *other* files are open in frames.
  // Returns number of frames closed.
  close_frames_with_path(path: string): number {
    if (path == this.path) return 0;
    let n = 0;
    for (const id in this._get_leaf_ids()) {
      const leaf = this._get_frame_node(id);
      if (path == leaf?.get("path")) {
        this.close_frame(id);
        n += 1;
      }
    }
    return n;
  }

  // Returns id of new frame, if a frame is created.
  public split_frame(
    direction: FrameDirection,
    id?: string, // id of frame being split (uses active_id by default)
    type?: string, // type of new frame
    extra?: object, // set this data in the new frame immediately.
    first?: boolean, // if true, new frame is left or top instead of right or bottom.
    no_focus?: boolean, // do not change active frame
  ): string | undefined {
    if (!id) {
      id = this.store.getIn(["local_view_state", "active_id"]);
      if (!id) return;
    }
    const before = this._get_leaf_ids();
    if (!before[id]) {
      throw Error(`split_frame -- no frame with id ${id}`);
    }
    this._tree_op("split_leaf", id, direction, type, extra, first);
    const after = this._get_leaf_ids();
    for (const new_id in after) {
      if (!before[new_id]) {
        this.copy_editor_state(id, new_id);
        if (!no_focus) {
          this.set_active_id(new_id);
        }
        // Emit new-frame event so other code can handle or initialize
        // creation of a new frame further.
        if (type === undefined) {
          const node = this._get_frame_node(new_id);
          if (node != null) {
            type = node.get("type");
          }
        }
        this.store.emit("new-frame", {
          id: new_id,
          type,
        });

        return new_id;
      }
    }
    throw Error("BUG -- no new frame created");
  }

  // Create new frame and take the entire existing frame tree
  // and make it a sibling to the newly created frame.
  public new_frame(
    type: string, // type of new frame
    direction?: FrameDirection, // default "col"
    first?: boolean, // if true, new frame is left or top instead of right or bottom.
  ): string {
    const before = this._get_leaf_ids();
    this._tree_op("new_frame", type, direction ?? "col", first ?? false);
    const after = this._get_leaf_ids();
    for (const new_id in after) {
      if (!before[new_id]) {
        // Emit new-frame event so other code can handle or initialize
        // creation of a new frame further.
        this.store.emit("new-frame", {
          id: new_id,
          type,
        });
        return new_id;
      }
    }
    throw Error("BUG -- no new frame created");
  }

  // Set the frame with given id to be full (so only it is displayed).
  set_frame_full(id: string): void {
    this._assert_is_leaf_id(id, "set_frame_full");
    let local = this.store.get("local_view_state");
    local = local.set("full_id", id);
    local = local.set("active_id", id);
    this.setState({ local_view_state: local });
    this._save_local_view_state();
  }

  unset_frame_full(): void {
    let local_view_state = this.store.get("local_view_state");
    if (local_view_state == null || !local_view_state.get("full_id")) return;
    local_view_state = local_view_state.delete("full_id");
    this.setState({ local_view_state });
    this._save_local_view_state();
  }

  // Save some arbitrary state information associated to a given
  // frame.  This is saved in localStorage (in the local_view_state)
  // and deleted when that frame is closed.  It gets converted to
  // immutable.js before storing.  For example, this could be used
  // to save the scroll position of the editor.
  save_editor_state(id: string, new_editor_state?: any): void {
    if (this._state === "closed") {
      return;
    }
    const local = this.store.get("local_view_state");
    if (local == null) {
      return;
    }
    let editor_state = local.get("editor_state") ?? Map();
    if (new_editor_state == null) {
      if (!editor_state.has(id)) {
        return;
      }
      editor_state = editor_state.delete(id);
    } else {
      editor_state = editor_state.set(id, fromJS(new_editor_state));
    }
    this.setState({
      local_view_state: local.set("editor_state", editor_state),
    });
    this._save_local_view_state();
  }

  // Copy state information from one frame to another frame.
  // E.g., this is used when splitting a frame, when we want
  // the two resulting frames to have the same font size as the frame
  // we just split.
  copy_editor_state(id1: string, id2: string): void {
    const info = this.store.getIn(["local_view_state", "editor_state", id1]);
    if (info) {
      this.save_editor_state(id2, info);
    }
  }

  _syncstring_metadata(): void {
    // need to check since this can get called by the close.
    if (!this._syncstring) return;
    const read_only = this._syncstring.is_read_only?.();
    if (read_only == null) return;
    if (read_only !== this.store.get("read_only")) {
      this.setState({ read_only });
    }
  }

  _syncstring_cursor_activity(): void {
    // need to check since this can get called by the close.
    if (!this._syncstring) return;
    // TODO: for now, just for the one syncstring obviously
    // TODO: this is probably naive and slow too...
    let cursors: Map<string, List<Map<string, any>>> = Map();
    this._syncstring
      .get_cursors({
        excludeSelf: redux
          .getStore("account")
          .getIn(["editor_settings", "show_my_other_cursors"])
          ? "heuristic"
          : "always",
      })
      .forEach((info, account_id) => {
        info.get("locs").forEach((loc) => {
          loc = loc.set("time", info.get("time"));
          const locs = cursors.get(account_id, List()).push(loc);
          cursors = cursors.set(account_id, locs as any);
        });
      });
    if (!cursors.equals(this.store.get("cursors"))) {
      this.setState({ cursors });
    }
  }

  // Set the location of all of OUR cursors.  This serves many purposes:
  //  -- propagate to other users via the syncstring.
  //  -- setting uri fragment page= at top of browser, so URL link is useful
  //  -- don't delete trailing whitespace in lines with cursors
  set_cursor_locs(locs: any[]): void {
    if (!this._syncstring) {
      return; // not currently valid.
    }
    if (locs.length === 0) {
      // don't remove on blur -- cursor will fade out just fine
      return;
    }
    this._syncstring.set_cursor_locs(locs);
    if ((this as any).handle_cursor_move !== undefined) {
      // give derived classes a chance to handle cursor movement.
      (this as any).handle_cursor_move(locs);
    }
    if (this.store.get("visible") && typeof locs[0]?.y == "number") {
      Fragment.set({ line: locs[0].y + 1 });
    }
  }

  // Delete trailing whitespace, avoiding any line that contains
  // a cursor.  Also, is a no-op if no actual codemirror editor
  // is initialized.
  public delete_trailing_whitespace(): void {
    const cm = this._get_cm();
    if (cm == null) {
      return;
    }
    const omit_lines: SetMap = {};
    const cursors = this._syncstring.get_cursors?.({
      excludeSelf: "never",
      maxAge: 3 * 60 * 1000,
    }); // there are situations where get_cursors isn't defined (seen this).
    if (cursors) {
      cursors.map((user, _) => {
        const locs = user.get("locs");
        if (!locs) return;
        locs.map((loc) => {
          const y = loc.get("y");
          if (y != null) {
            omit_lines[y] = true;
          }
        });
      });
    }
    cm.delete_trailing_whitespace({ omit_lines });
  }

  // Will get called when this or any subfile is explicitly saved to disk
  // by the user.
  // If returns false then normal save happened.  If true, then nothing further.
  // This is used, e.g., by multifile latex so that explicit save triggers
  // save of all files and build... when a user option for "build on save"
  // is enabled.
  protected async explicit_save() {
    // no-op here
  }

  private openAnywaysModalIsOpen = false;
  // With strict, a failed save to disk is also thrown to the caller, e.g.,
  // so course assign can refuse to copy a stale file.  With autosave, a document
  // with nothing new may leave its file alone.
  async save(
    explicit: boolean,
    opts?: { strict?: boolean; autosave?: boolean },
  ): Promise<void> {
    if (
      !this.store.get("is_loaded") ||
      this._syncstring == null ||
      this._syncstring.get_state() != "ready" ||
      this.isClosed() ||
      this.openAnywaysModalIsOpen
    ) {
      return;
    }
    const hasUnsavedChanges = this.store.get("has_unsaved_changes");
    if (hasUnsavedChanges) {
      recordProductActivity({
        event_name: "project_work",
        project_id: this.project_id,
        properties: { action_category: "editor_save" },
      });
    }
    // TODO: Maybe just move this to some explicit menu of actions, which also includes
    // several other formatting actions.
    // Doing this automatically is fraught with error, since cursors aren't precise...
    if (explicit) {
      const account: any = this.redux.getStore("account");
      if (
        account &&
        account.getIn(["editor_settings", "strip_trailing_whitespace"])
      ) {
        this.delete_trailing_whitespace();
      }
    }
    this.set_syncstring_to_codemirror(undefined, true);
    this.setState({ is_saving: true });
    try {
      await saveToDiskWithFileServerRetry({
        // (what was typed is in the document only since the call above, so the
        // document decides if there is something new)
        save: () =>
          opts?.autosave && this._syncstring.autosave_to_disk != null
            ? this._syncstring.autosave_to_disk()
            : this._syncstring.save_to_disk(),
        shouldRetry: () => this._state !== "closed" && !this.isClosed(),
      });
    } catch (err) {
      console.warn("save_to_disk", this.path, "ERROR", err);
      if (this._state !== "closed") {
        this.set_error(`${SAVE_ERROR} '${this.path}' -- ${err}`);
        log_error({
          string_id: this._syncstring?.get_string_id(),
          path: this.path,
          project_id: this.project_id,
          error: "Error saving file -- has_unsaved_changes",
        });
      }
      if (opts?.strict) throw err;
    } finally {
      this.setState({ is_saving: false });
    }
    if (explicit) {
      this.explicit_save();
    }
    if (hasUnsavedChanges) {
      // No secondary hosts to sync; main project is authoritative.
    }
  }

  // Gets the most recent time of a save; if self_only is false (the default),
  // then includes any files listed in switch_to_files...
  public last_save_time(self_only: boolean = false): number {
    if (this._syncstring == null || this._syncstring.get_state() != "ready") {
      return 0;
    }
    let n = this._syncstring.get_last_save_to_disk_time().valueOf();
    if (self_only) {
      return n;
    }
    const files = this.store.get("switch_to_files");
    if (files == null || files.size <= 1) {
      return n;
    }

    for (const path of files) {
      const actions = this.redux.getEditorActions(this.project_id, path);
      if (actions == null) continue;
      const t = (actions as BaseEditorActions).last_save_time(true);
      n = Math.max(n, t);
    }
    return n;
  }

  _get_project_actions() {
    return this.redux.getProjectActions(this.project_id);
  }

  private handleHistoryResetUnsaved = async ({
    reason,
    copies,
    cause,
  }: {
    reason: string;
    copies?: string[];
    cause?: "reset" | "replaced";
  }): Promise<void> => {
    const syncdoc: any = this._syncstring;
    if (syncdoc == null || syncdoc.isClosed?.()) return;
    const why =
      reason == "too-large"
        ? "the document is too large to save a recovery copy (over 32 MiB, or too complex to measure)"
        : reason == "still-changing"
          ? "it kept changing while a recovery copy was saved"
          : "a recovery copy could not be written";
    const page = this.redux.getActions("page");
    const download = await page.popconfirm({
      title: `NOT SAVED: edits to ${this.path}`,
      description: `The edit history of ${this.path} ${cause == "replaced" ? "was replaced, e.g., by restoring the project" : "was reset in another session"}. Edits made in this tab are not in the new history and were not saved, because ${why}.${copies?.length ? ` Earlier copies: ${copies.join(", ")}.` : ""} Download them before reloading, or try again.`,
      okText: "Download a copy",
      cancelText: "Try again",
    });
    if (syncdoc.isClosed?.()) return;
    if (!download) {
      syncdoc.retryHistoryTransition?.();
      return;
    }
    const { value, generation } = syncdoc.valueForDownload();
    downloadText(value, `${path_split(this.path).tail}.unsaved`);
    const reload = await page.popconfirm({
      title: `Reload ${this.path}?`,
      description:
        "Reload only after the download has finished. Edits made here after the download are not in it; then the file stays open and nothing is reloaded.",
      okText: "Reload",
      cancelText: "Keep this tab",
    });
    if (syncdoc.isClosed?.()) return;
    if (!reload || !syncdoc.reloadAfterDownload(generation)) {
      syncdoc.retryHistoryTransition?.();
    }
  };

  time_travel(opts: { path?: string; frame?: boolean }): void {
    const path = opts?.path ?? this.path;
    if (path.startsWith(".snapshots/")) {
      // see https://github.com/sagemathinc/cocalc/issues/2588
      let file = path.slice(".snapshots/".length);
      // if file's first path segment starts with an iso timestamp like, '2023-06-03-153543', remove that:
      const parts = file.split("/");
      if (parts.length > 0 && /^\d{4}-\d{2}-\d{2}-\d{6}$/.test(parts[0])) {
        parts.shift();
        file = parts.join("/");
      }
      const hist = history_path(file);
      this._get_project_actions().open_file({
        path: hist,
        foreground: true,
      });
      return;
    }

    if (opts.frame) {
      this.show_focused_frame_of_type("time_travel");
    } else {
      this._get_project_actions().open_file({
        path: history_path(path),
        foreground: true,
      });
    }
  }

  help(type: string): void {
    switch (type) {
      case "terminal":
        openProjectDocs({
          projectId: this.project_id,
          slug: "terminal/use-terminal",
        });
        return;
      case "time_travel":
        openProjectDocs({
          projectId: this.project_id,
          slug: "files/timetravel",
        });
        return;
      default:
        open_new_tab(WIKI_HELP_URL + type + "-help");
    }
  }

  guide(id: string, type: string): void {
    console.warn(`Guide for ${type} not implemented. (id=${id})`);
  }

  set_zoom(zoom: number, id?: string) {
    this.change_font_size(undefined, id, zoom);
  }

  toggle_pdf_dark_mode(id: string): void {
    const next = this.store.get("pdf_invert_colors")?.toJS() ?? {};
    next[id] = !(next[id] ?? false);
    this.setState({ pdf_invert_colors: next });
  }

  /* zoom: 1=100%, 1.5=150%, ...*/
  change_font_size(delta?: number, id?: string, zoom?: number): void {
    if (delta == null && zoom == null) return;
    const local = this.store.get("local_view_state");
    if (!id) {
      id = local.get("active_id");
    }
    if (!id) {
      return;
    }
    const node = this._get_frame_node(id);
    if (!node) {
      return;
    }

    // this is 100%
    const default_font_size = get_default_font_size();
    let font_size: number;
    // either +/- delta or set the zoom factor
    if (zoom != null) {
      font_size = default_font_size * zoom;
    } else if (delta != null) {
      font_size = node.get("font_size", default_font_size);
      font_size += delta;
      if (font_size < 2) {
        font_size = 2;
      }
    } else {
      // to make typescript happy
      return;
    }
    this.set_font_size(id, font_size);
  }

  increase_font_size(id: string): void {
    this.change_font_size(1, id);
  }

  decrease_font_size(id: string): void {
    this.change_font_size(-1, id);
  }

  // ATTN: this is overloaded in some derived classes, eg. latex to adjust settings
  // based on font size changing. Code should call this to set the font size instead
  // of directly modifying frame tree.
  set_font_size(id: string, font_size: number): void {
    this.set_frame_tree({ id, font_size });
    this.focus(id);
  }

  set_cm(id: string, cm: CodeMirror.Editor): void {
    (cm as any).cocalc_actions = this;
    this._cm[id] = cm;
    // reference to this actions object, so codemirror plugins
    // can potentially use it.  E.g., see the lean-editor/tab-completions.ts
    if (len(this._cm) == 1) {
      // Creating codemirror for the first time -- need to initialize it.
      this.set_codemirror_to_syncstring();
    }

    const sel =
      this._cm_selections != null ? this._cm_selections[id] : undefined;
    if (sel != null) {
      // restore saved selections (cursor position, selected ranges)
      cm.getDoc().setSelections(sel);
    }
    this.store.emit("cm-mounted", id);
  }

  // 1. if id given, returns cm with given id if id
  // 2. if no id given:
  //   if recent is true, return most recent cm
  //   if recent is not given, return some cm
  // 3. If no cm's return undefined.
  _get_cm(id?: string, recent?: boolean): CodeMirror.Editor | undefined {
    if (this._state === "closed") return;
    if (id) {
      let cm: CodeMirror.Editor | undefined = this._cm[id];
      if (!cm) {
        cm = this._active_cm();
      }
      if (cm) {
        return cm;
      }
    }
    if (recent) {
      return this._get_cm(this._get_most_recent_cm_id(), false);
    } else {
      for (id in this._cm) {
        return this._cm[id];
      }
    }
  }

  // Get the underlying codemirror doc that editors are using.
  _get_doc(): CodeMirror.Doc {
    return cm_doc_cache.get_doc(this.project_id, this.path);
  }

  _recent_cm(): CodeMirror.Editor | undefined {
    if (this._state === "closed") return;
    return this._get_cm(undefined, true);
  }

  _get_most_recent_cm_id(): string | undefined {
    return this._get_most_recent_active_frame_id(
      (node) => node.get("type").slice(0, 2) == "cm",
    );
  }

  _get_most_recent_terminal_id(): string | undefined {
    return this._get_most_recent_active_frame_id(
      (node) => node.get("type").slice(0, 8) == "terminal",
    );
  }

  private getMostRecentShellId(
    command?: string,
    args?: string[],
    terminalScope?: string,
  ): string | undefined {
    const normalizeArgs = (value: any): string[] => {
      const raw =
        typeof value?.toJS === "function"
          ? value.toJS()
          : Array.isArray(value)
            ? value
            : [];
      return raw.map((x) => `${x}`);
    };
    return this._get_most_recent_active_frame_id((node) => {
      if (node.get("type").slice(0, 8) != "terminal") {
        return false;
      }
      if (node.get("data-terminalScope") !== terminalScope) return false;
      const c = node.get("command") ?? "";
      const a = normalizeArgs(node.get("args"));
      const c2 = command ?? "";
      const a2 = normalizeArgs(args);
      if (!c && a.length == 0) {
        return true;
      }
      if (c == c2 && isEqual(a, a2)) {
        return true;
      }
      return false;
    });
  }

  public _active_id(): string {
    return this.store.getIn(["local_view_state", "active_id"]) as any;
  }

  _active_cm(): CodeMirror.Editor | undefined {
    return this._cm[this._active_id()];
  }

  public _get_terminal(
    id: string,
    parent: HTMLElement,
    terminalThemeOverride?: string | null,
    isCurrent?: () => boolean,
  ): Promise<undefined | Terminal<CodeEditorState>> {
    return this.terminals.get_terminal(
      id,
      parent,
      terminalThemeOverride,
      isCurrent,
    );
  }

  // The already-open terminal of a terminal frame, or undefined.  Never
  // creates one.  A terminal frame can live in any editor (a notebook, a
  // LaTeX document, ...), not just in a .term file, so this is on the base
  // actions -- e.g. the agent prompts use it to name the live session.
  public get_terminal(id: string): Terminal<T> | undefined {
    return this.terminals?.get(id);
  }

  set_terminal_cwd(id: string, cwd: string): void {
    this.save_editor_state(id, { cwd });
  }

  // Open a code editor, optionally at the given line.
  // TODO: try to eliminate the async.
  async open_code_editor(opts: {
    focus?: boolean;
    line?: number;
    file?: string; // not supported yet (TODO!)
    cursor?: boolean; // set cursor to line position (not just scroll to it)
    direction?: FrameDirection;
  }): Promise<void> {
    if (opts.focus === undefined) opts.focus = true;
    if (opts.cursor === undefined) opts.cursor = true;
    if (opts.direction === undefined) opts.direction = "col";

    const must_create = this._get_cm() == null;
    if (must_create) {
      // split and make a cm
      this.split_frame(opts.direction, undefined, "cm");
    }

    if (opts.line !== undefined) {
      if (must_create) {
        // Have to wait until after editor gets created
        await delay(1);
        if (this.isClosed()) return;
      }
      this.programmatically_goto_line(opts.line, opts.cursor);
    }

    if (opts.focus) {
      // Have to wait until after editor gets created, and
      // probably also event that caused this open.
      await delay(1);
      if (this.isClosed()) return;
      const cm = this._recent_cm();
      if (cm) {
        cm.focus();
      }
    }
  }

  public focus(id?: string): void {
    if (id === undefined) {
      id = this._get_active_id();
    }

    const cm: CodeMirror.Editor | undefined = this._cm[id];
    if (cm) {
      // Save that it was focused just now; this is just a quick solution to
      // "give me last active cm" -- we will switch to something
      // more generic later -- TODO: switch to use _active_id_history
      (cm as any)._last_active = new Date();
      cm.focus();
      return;
    }
    // no cm, so try to focus a terminal if there is one.
    this.terminals.focus(id);
  }

  syncstring_commit(): void {
    // We also skip if the syncstring hasn't yet been initialized.
    // This happensgetMostRecentShellId in some cases.
    if (this._state === "closed" || this._syncstring?.get_state() != "ready") {
      return;
    }

    this.set_syncstring_to_codemirror(undefined, true);

    // we pass true since here we want any UI for this or any derived
    // editor to immediately react when we commit. This is particularly
    // important in the whiteboard where we draw/move objects, and show
    // a preview, then the real thing only after the change event from commit.
    this._syncstring.commit({ emitChangeImmediately: true });
    this._syncstring.save();
    // set_syncstring recorded the value written from the editor as the merge
    // base. Do not record to_str() here: it can include remote changes the
    // commit was rebased onto that the editor does not show yet, and using it
    // as the base would make the editor's next save delete them.
  }

  // Sets value of syncstring to the given value.  If there are any
  // codemirror editors, their value also gets sets directly.
  // base: the syncstring value that `value` was derived from (e.g. what an
  // editor showed when its user typed); see SyncDoc.from_str.
  public set_value(
    value: string,
    do_not_exit_undo_mode?: boolean,
    localSource?: string,
    base?: string,
  ): void {
    if (this._state === "closed") return;
    const cm = this._get_cm();
    if (cm != null) {
      cm.setValueNoJump(value);
    }
    this.set_syncstring(value, do_not_exit_undo_mode, localSource, base);
  }

  set_syncstring_to_codemirror(
    id?: string,
    do_not_exit_undo_mode?: boolean,
  ): void {
    const cm = id == null ? this._get_cm(undefined, true) : this._get_cm(id);
    if (!cm) {
      return;
    }
    const localText = cm.getValue();
    // The buffer is the merge coordinator's base plus the user's edits.
    this.set_syncstring(
      localText,
      do_not_exit_undo_mode,
      "cm",
      this.mergeCoordinator?.getBaseValue(),
    );
  }

  // Do NOT call this outside of this class to set the value - instead call
  // the public set_value method!
  private set_syncstring(
    value: string,
    do_not_exit_undo_mode?: boolean,
    localSource?: string,
    base?: string,
  ): void {
    // note -- we don't try to set the syncstring if actions are closed
    // or the syncstring isn't initialized yet.  The latter case happens when
    // switching the file that is being edited in a frame, e.g., for latex.
    if (this._state === "closed" || this._syncstring.get_state() != "ready") {
      return;
    }
    if (!do_not_exit_undo_mode) {
      // If we are NOT doing an undo operation, then setting the
      // syncstring due to any
      // change in the codemirror editor (user editing, application of
      // formatting like bold, etc.) should exit undo mode.  Otherwise,
      // if the user *immediately* does an undo, they will undo from
      // the wrong point in time.... which is very confusing.  See
      // https://github.com/sagemathinc/cocalc/issues/1323
      // NOTE: we only have to be careful about this because we
      // are directly using syncstring.from_str below and not set_doc,
      // because tricky stuff involving the codemirror editor having
      // separate state and changing.
      this._syncstring.exit_undo_mode();
    }
    const cur = this._syncstring.to_str();
    if (cur === value) {
      // did not actually change.
      return;
    }
    // There is definitely a nontrivial local change:
    this._suppress_remote_once = true;
    // Now actually set the value. With a base, only the changes from the base
    // are applied, so remote changes the editor has not shown are kept.
    if (base != null) {
      this._syncstring.from_str(value, { base });
    } else {
      this._syncstring.from_str(value);
    }
    this._syncstring.commit();
    this._syncstring.save();
    // The editor now shows exactly this value (the editor's own value, or set
    // into it by set_value); it is the base for merging later changes.
    this.getMergeCoordinator().recordLocalCommit(
      value,
      this.getLatestVersion(),
    );
    // NOTE: above is the only place where syncstring is changed, and when *we* change syncstring,
    // no change event is fired.  However, derived classes may want to update some preview when
    // syncstring changes, so we explicitly emit a change here:
    this._syncstring.emit("change", { local: true, source: localSource });
  }

  async set_codemirror_to_syncstring(): Promise<void> {
    if (
      this._syncstring == null ||
      this.isClosed() ||
      this._syncstring.get_state() == "closed"
    ) {
      // no point in doing anything further.
      return;
    }

    if (this._syncstring.get_state() != "ready") {
      try {
        await once(this._syncstring, "ready");
      } catch {
        // never made it
        return;
      }
      if (this.isClosed()) {
        return;
      }
    }

    // NOTE: we fallback to getting the underlying CM doc, in case all actual
    // cm code-editor frames have been closed (or just aren't visible).
    const cm: CodeMirror.Editor | undefined = this._get_cm(undefined, true);
    if (cm !== undefined) {
      cm.setValueNoJump(this._syncstring.to_str());
    } else {
      let doc: CodeMirror.Doc;
      try {
        // _get_doc either returns a Doc or raises an exception if there isn't one.
        doc = this._get_doc();
      } catch (err) {
        return;
      }
      // doc does not have setValueNoJump, and doesn't need it, since
      // there are no cursors or selections if there are no cm's.
      doc.setValue(this._syncstring.to_str());
    }
  }

  exit_undo_mode(): void {
    // NOTE: this._syncstring could definitely be null if this is somehow being called
    // right as the document is being closed.  We thus definitely do need to check for it.
    this._syncstring?.exit_undo_mode();
  }

  // per-session sync-aware undo -- only work when editing text in
  // a codemirror editor!
  undo(id: string): void {
    if (!canUseSyncDocHistory(this._syncstring)) return;
    const cm = this._get_cm(id);
    if (cm == null) {
      return;
    }
    if (!this._syncstring.in_undo_mode()) {
      this.set_syncstring_to_codemirror();
    }
    const value = this._syncstring.undo().to_str();
    cm.setValueNoJump(value, true);
    cm.focus();
  }

  // per-session sync-aware redo -- only work when editing text in
  // a codemirror editor!
  redo(id: string): void {
    if (!canUseSyncDocHistory(this._syncstring)) return;
    const cm = this._get_cm(id);
    if (cm == null) {
      return;
    }
    if (!this._syncstring.in_undo_mode()) {
      return;
    }
    const doc = this._syncstring.redo();
    if (doc == null) {
      // can't redo if version not defined/not available.
      return;
    }
    const value = doc.to_str();
    cm.setValueNoJump(value, true);
    cm.focus();
  }

  _cm_exec(id: string, command: string): void {
    const cm = this._get_cm(id);
    if (cm) {
      cm.execCommand(command);
    }
  }

  find(id: string): void {
    this._cm_exec(id, "find");
  }

  find_next(id: string): void {
    this._cm_exec(id, "findNext");
  }

  find_prev(id: string): void {
    this._cm_exec(id, "findPrev");
  }

  replace(id: string): void {
    this._cm_exec(id, "replace");
  }

  goto_line(id: string): void {
    this._cm_exec(id, "jumpToLine");
  }

  auto_indent(id: string): void {
    this._cm_exec(id, "indentAuto");
  }

  // Waits until syncdoc is ready. If it will never be
  // ready, e.g., is closed, then returns false.
  async wait_until_syncdoc_ready(syncdoc?): Promise<boolean> {
    if (syncdoc == null) {
      syncdoc = this._syncstring;
    }
    if (syncdoc == null || syncdoc.is_fake) {
      // give up -- don't even have a syncdoc...
      // A derived class that doesn't use a syncdoc
      // might overload programmatically_goto_line to make
      // sense for whatever it works with.
      return false;
    }
    const state = syncdoc.get_state();
    if (state == "ready") return true;
    if (state == "closed") return false;
    {
      try {
        await once(syncdoc, "ready");
      } catch {
        // never mode it
        return false;
      }
      if (this.isClosed()) return false;
    }
    return true;
  }

  // used when clicking on other user avatar,
  // in the latex editor, etc.
  // If cursor is given, moves the cursor to the line too.
  // *NOTE: This function can be called before
  // the syncstring is initialized and will still work fine!*
  async programmatically_goto_line(
    line: string | number,
    cursor?: boolean,
    focus?: boolean,
    frameId?: string, // if given scroll the frame with this id
    ch?: number, // specific character in line
  ): Promise<void> {
    const navigation = this.normalizeProgrammaticLineNavigation({
      line,
      cursor,
      focus,
      frameId,
      ch,
    });
    if (navigation == null) return;

    if (
      this.canUseOptimisticFastOpen() &&
      this._syncstring?.get_state?.() !== "ready"
    ) {
      this.optimisticFastOpenNavigation = navigation;
      this.optimisticFastOpenNavigationApplied = false;
      this.applyPendingOptimisticFastOpenNavigation(
        this.optimisticFastOpenToken,
      );
      return;
    }

    if (!(await this.wait_until_syncdoc_ready())) return;
    await this.applyProgrammaticLineNavigation(navigation);
  }

  private normalizeProgrammaticLineNavigation({
    line,
    cursor,
    focus,
    frameId,
    ch,
  }: {
    line: string | number;
    cursor?: boolean;
    focus?: boolean;
    frameId?: string;
    ch?: number;
  }): ProgrammaticLineNavigation | undefined {
    if (typeof line === "string") {
      line = parseInt(line);
    }
    if (!Number.isFinite(line)) {
      console.log(`WARNING: can't go to non-integer line ${line}`);
      return;
    }
    return {
      // Lines <= 0 cause an exception in CodeMirror. A line beyond the end is
      // clamped after the editor document becomes available.
      line: Math.max(1, line as number),
      cursor,
      focus,
      frameId,
      ch,
    };
  }

  protected async applyProgrammaticLineNavigation(
    navigation: ProgrammaticLineNavigation,
    {
      shouldContinue = () => !this.isClosed(),
      onApplied,
    }: ProgrammaticLineNavigationOptions = {},
  ): Promise<boolean> {
    let { line, frameId } = navigation;
    const { cursor, focus, ch } = navigation;
    if (!shouldContinue()) return false;

    // ensure a cm frame exists.
    if (frameId == null) {
      frameId = this.show_recently_focused_frame_of_type("cm");
    }
    // this gets a CM editor, which will eventually
    // exist because there's a cm frame.
    let cm = this._get_cm(frameId);
    const start = Date.now();
    // This is ugly -- react will render the frame with the
    // editor in it, and after that happens the CodeMirror
    // editor that was created gets registered, and finally
    // this._get_cm will return it.  We thus keep trying until
    // we find it (but for way less than a second).  This sort
    // of crappy code is OK here, since it's just for moving the
    // buffer to a line.
    while (Date.now() - start <= 15000 && cm == null) {
      cm = this._get_cm(frameId);
      if (cm == null) {
        await delay(50);
        if (!shouldContinue()) return false;
      }
    }
    if (cm == null) {
      // still failed -- give up.
      return false;
    }

    const doc = cm.getDoc();
    // there is a moment between when the editor exists and the actual document
    // is loaded into it.
    while (line > doc.lineCount() && Date.now() - start <= 15000) {
      if (!shouldContinue()) return false;
      await delay(50);
    }

    line = Math.min(line, Math.max(1, doc.lineCount()));
    const pos = { line: line - 1, ch: ch ?? 0 };
    const info = cm.getScrollInfo();
    cm.scrollIntoView(pos, info.clientHeight / 2);
    if (focus) {
      cm.focus();
    }
    onApplied?.();
    for (let i = 0; i < 5; i++) {
      if (cursor) {
        doc.setCursor(pos);
        await delay(100);
        if (!shouldContinue()) return true;
        doc.setCursor(pos);
        cm.scrollIntoView(pos, cm.getScrollInfo().clientHeight / 2);
      }
    }
    return true;
  }

  cut(id: string): void {
    const cm = this._get_cm(id);
    if (cm != null) {
      const doc = cm.getDoc();
      set_buffer(doc.getSelection());
      doc.replaceSelection("");
      cm.focus();
    }
  }

  copy(id: string): void {
    if (this._terminal_command(id, "copy")) {
      return;
    }
    const cm = this._get_cm(id);
    if (cm != null) {
      set_buffer(cm.getDoc().getSelection());
      cm.focus();
      return;
    }
  }

  paste(id: string, _value?: string | true): void {
    if (this._terminal_command(id, "paste")) {
      return;
    }
    let value;
    if (value === true || value == null) {
      value = get_buffer();
    }
    if (value === undefined) {
      // nothing to paste
      return;
    }
    const cm = this._get_cm(id);
    if (cm != null) {
      cm.getDoc().replaceSelection(value);
      cm.focus();
      return;
    }
  }

  private formatError = (error?: object | string): string | undefined => {
    if (error === undefined || error === "") {
      return "";
    }
    if (isTimeoutCallingProject(error)) {
      return TIMEOUT_CALLING_PROJECT_MSG;
    }
    return normalizeUserFacingError(error).message;
  };

  // big scary error shown at top
  topError(error?: object | string, style?: ErrorStyles): void {
    const e = this.formatError(error);
    this.setState({ error: e });

    switch (style) {
      case "monospace":
        this.setState({ errorstyle: style });
        break;
      default:
        this.setState({ errorstyle: undefined });
    }
  }

  set_error(error?: object | string | RichError, _style?: ErrorStyles): void {
    // show the error at the a toast if this path is the focused one; otherwise,
    // do not show the error at all.  We have shown a lot of useless errors
    //  and now we will show less, and in a minimally harmful way.
    if (this.redux.getStore("page").get("active_top_tab") != this.project_id) {
      return;
    }
    if (
      !this.redux
        .getProjectStore(this.project_id)
        .get("active_project_tab")
        .includes(this.path)
    ) {
      return;
    }
    const title = path_split(this.path).tail;
    if (isRichError(error)) {
      // Rich content goes to the toast untouched: formatError would flatten
      // it, since normalizeUserFacingError collapses whitespace and stringifies.
      alert_message({
        type: "error",
        title,
        message: error.node,
        trackingMessage: error.text,
      });
      return;
    }
    const e = this.formatError(error);
    if (e) {
      alert_message({
        type: "error",
        title,
        message: e,
      });
    }
  }

  // status - little status message shown at bottom.
  // timeout -- if status message hasn't changed after
  // this long, then blank it.
  async set_status(status: string, timeout?: number): Promise<void> {
    this.setState({ status });
    if (timeout) {
      await delay(timeout);
      if (this.isClosed()) return;
      if (this.store.get("status") === status) {
        this.setState({ status: "" });
      }
    }
  }

  // convenient to have...
  set_uploading(state: boolean): void {
    if (state) {
      this.set_status("Uploading file...", 45);
    } else {
      this.set_status("");
    }
  }

  print(id: string): void {
    const cm = this._get_cm(id);
    if (!cm) {
      return; // nothing to print...
    }
    const node = this._get_frame_node(id);
    // NOTE/TODO: There is an "on-purpose" bug right now
    // where node isn't defined, namely when you make
    // a subframe code editor.  Then the node would be
    // in a completely different store (the original frame
    // for the tab) than where the codemirror editor is.
    // Thus in case of a subframe code editor, the font size
    // is always the default when printing.
    const value = cm.getValue();
    const options = cm.options;
    const font_size = node != null ? node.get("font_size") : undefined;
    void (async () => {
      try {
        const { print_code } = await import("../frame-tree/print-code");
        print_code({
          value,
          options,
          path: this.path,
          font_size,
        });
      } catch (err) {
        this.set_error(err);
      }
    })();
    cm.focus();
  }

  // returns the path, unless we aim to spellcheck for a related file (e.g. rnw, rtex)
  // overwritten in derived classes
  get_spellcheck_path(): string {
    return this.path;
  }

  // Runs spellchecker on the backend last saved file, then
  // sets the misspelled_words part of the state to the immutable
  // Set of those words.  They can then be rendered by any editor/view.
  async update_misspelled_words(time?: number): Promise<void> {
    if (this.isClosed()) return;
    const proj_store = this.redux.getProjectStore(this.project_id);
    if (proj_store != null) {
      // TODO why is this an immutable map? it's project_configuration/Available
      const available = proj_store.get("available_features");
      if (available != null && !available.get("spellcheck", false)) {
        // console.log("Spellcheck not available");
        return;
      }
    }

    // hash combines state of file with spell check setting.
    // TODO: store /type fail.
    const lang: string | undefined = this.store.getIn(["settings", "spell"]);
    if (lang == null) {
      // spell check configuration not yet initialized
      return;
    }
    const hash = this._syncstring.hash_of_saved_version() + lang;
    if (hash === this._update_misspelled_words_last_hash) {
      // same file as before, so do not bother.
      return;
    }
    this._update_misspelled_words_last_hash = hash;
    try {
      const words: string[] | string = await misspelled_words({
        project_id: this.project_id,
        path: this.get_spellcheck_path(),
        lang,
        time,
      });
      if (typeof words == "string") {
        this.setState({ misspelled_words: words });
      } else {
        const x = iSet(words);
        if (!x.equals(this.store.get("misspelled_words"))) {
          this.setState({ misspelled_words: x });
        }
      }
    } catch (err) {
      this.set_error(err);
    }
  }

  // Do a formatting action to whatever code editor
  // is currently active, or the main document if none is
  // focused or force_main is true.
  async format_action(cmd, args?, force_main: boolean = false): Promise<void> {
    if (!force_main) {
      const id = this._get_active_id();
      const editor = this.get_code_editor(id);
      if (editor != null) {
        // This happens when you have a different file being
        // edited in the same tab, e.g., multifile latex uses this.
        try {
          return await editor.get_actions()?.format_action(cmd, args, true);
        } catch (err) {
          // active frame is not a different code editor, so we fallback
          // to case below that we want the main doc (if there is one).
        }
      }
    }

    const cm = this._get_cm(undefined, true);
    if (cm == null) {
      // format bar only makes sense when some cm is there...
      return;
    }
    await cm.edit_selection({ cmd, args, project_id: this.project_id });
    if (this._state !== "closed") {
      cm.focus();
      this.set_syncstring_to_codemirror();
      this._syncstring.commit();
    }
  }

  set_gutter_marker(opts: {
    id?: string; // user-specified unique id for this gutter marker; autogenerated if not given
    line: number; // base-0 line number where gutter is initially positions
    gutter_id: string; // css class name of the gutter
    component: Rendered; // react component that gets rendered as the gutter marker
  }): void {
    if (opts.id == null) {
      // generate a random id, since none was specified.
      opts.id = uuid();
    }
    const gutter_markers: GutterMarkers = this.store.get(
      "gutter_markers",
      Map(),
    );
    const info = new GutterMarker({
      line: opts.line,
      gutter_id: opts.gutter_id,
      component: opts.component,
    });
    this.setState({ gutter_markers: gutter_markers.set(opts.id, info) });
  }

  delete_gutter_marker(id: string): void {
    const gutter_markers: GutterMarkers = this.store.get(
      "gutter_markers",
      Map(),
    );
    if (gutter_markers.has(id)) {
      this.setState({ gutter_markers: gutter_markers.delete(id) });
    }
  }

  // clear all gutter markers in the given gutter
  clear_gutter(gutter_id: string): void {
    let gutter_markers: GutterMarkers = this.store.get("gutter_markers", Map());
    const before = gutter_markers;
    gutter_markers.map((info, id) => {
      if (info !== undefined && info.get("gutter_id") === gutter_id && id) {
        /* && id is to satisfy typescript */
        gutter_markers = gutter_markers.delete(id);
      }
    });
    if (before !== gutter_markers) {
      this.setState({ gutter_markers });
    }
  }

  // The GutterMarker component calls this to save the line handle to the gutter marker,
  // which is needed for tracking the gutter location.
  // Nothing else should directly call this.
  _set_gutter_handle(id: string, handle: string): void {
    // id     = user-specified unique id for this gutter marker
    // handle = determines current line number of gutter marker
    const gutter_markers: GutterMarkers = this.store.get("gutter_markers");
    if (gutter_markers == null) {
      return;
    }
    const info = gutter_markers.get(id);
    if (info == null) {
      return;
    }
    this.setState({
      gutter_markers: gutter_markers.set(id, info.set("handle", handle)),
    });
  }

  async ensure_latest_changes_are_saved(): Promise<boolean> {
    this.set_status("Ensuring your latest changes are saved...");
    let success = false;
    for (let i = 0; i < 2; i++) {
      // TODO: looping/delay is clearly a hack, which I do not think works sufficiently well.
      this.set_syncstring_to_codemirror();
      success = await this.ensure_syncstring_is_saved();
      await delay(25);
    }
    return success;
  }

  async ensure_syncstring_is_saved(): Promise<boolean> {
    try {
      await this._syncstring.save();
      return true;
    } catch (err) {
      this.set_error(`Error saving to server: \n${err}`);
      return false;
    } finally {
      this.set_status("");
    }
  }

  ensureProjectIsRunning = async (what: string): Promise<boolean> => {
    return await ensure_project_running(this.project_id, what);
  };

  public format_support_for_syntax(
    available_features: AvailableFeatures,
    syntax: FormatterSyntax,
  ): false | FormatterTool {
    if (syntax == null) return false;
    // first, check if there exists a tool for that syntax
    const tool: FormatterTool | undefined = syntax2tool[syntax];
    if (tool == null) return false;
    // if so, check if this formatting tool is available in that project
    const formatting = available_features.get("formatting");
    if (formatting == null || formatting == false) return false;
    // Now formatting is either "true" or a map itself.
    if (formatting !== true && !formatting.get(tool)) return false;
    return tool;
  }

  public format_support_for_extension(
    available_features: AvailableFeatures,
    ext: string,
  ): false | FormatterTool {
    const syntax = ext2syntax[ext];
    return this.format_support_for_syntax(available_features, syntax);
  }

  private hasFormatSupport = (
    id: string,
    available_features?: AvailableFeatures, // is in project store
  ): boolean => {
    if (lite) return true;
    if (available_features == null) return false;
    const leaf = this._get_frame_node(id);
    if (leaf != null) {
      // Our default format support is only for
      // normal code editors.  This can be
      // overloaded in derived actions, e.g.,
      // it is in the Jupyter notebook actions.
      if (leaf.get("type") != "cm") return false;
    }
    const ext = filename_extension(this.path).toLowerCase();
    const tool = this.format_support_for_extension(available_features, ext);
    if (!tool) return false;
    return true;
  };

  // ATTN to enable a formatter, you also have to let it show up in the format bar
  // e.g. look into frame-editors/code-editor/editor.ts
  // and the action hasFormatSupport.
  // Also, format is reuseInFlight, so if you call this multiple times while
  // it is being called, it really only does the formatting once, which avoids
  // corrupting your code:  https://github.com/sagemathinc/cocalc/issues/4343
  async format(id: string): Promise<void> {
    const cm = this._get_cm(id);
    if (!cm) return;

    // Important: this function may be called even if there is no format support,
    // because it can be called via a keyboard shortcut.  That's why we gracefully
    // handle this case -- see https://github.com/sagemathinc/cocalc/issues/4180
    const s = this.redux.getProjectStore(this.project_id);
    if (s == null) {
      return;
    }

    // Definitely have format support
    cm.focus();
    const ext = filename_extension(this.path).toLowerCase() as FormatterExts;
    const syntax: FormatterSyntax = ext2syntax[ext];
    const parser = syntax2tool[syntax];
    if (!parser || !this.hasFormatSupport(id, s.get("available_features"))) {
      return;
    }
    const options: FormatterOptions = {
      parser,
      tabWidth: cm.getOption("tabSize") as number,
      useTabs: cm.getOption("indentWithTabs") as boolean,
      lastChanged: this._syncstring.last_changed(),
    };

    const api = webapp_client.project_client.conatApi(this.project_id);
    const str = cm.getValue();

    try {
      this.set_status("Running code formatter...");
      let formatted = await api.editor.formatString({
        str,
        options,
        path: this.path,
      });
      if (formatted != str) {
        const str2 = cm.getValue();
        if (str2 != str) {
          // user made edits *during* formatting, so we "3-way merge" it in, rather
          // than breaking what they did:
          const patch = make_patch(str, formatted);
          formatted = apply_patch(patch, str2)[0];
        }
        cm.setValueNoJump(formatted);
      }
      this.setFormatError("");
    } catch (err) {
      this.setFormatError(`${err}`, this._syncstring?.to_str());
    } finally {
      this.set_status("");
    }
  }

  setFormatError(formatError: string, formatInput: string = "") {
    while (formatError.startsWith("Error: ")) {
      formatError = formatError.slice("Error: ".length);
    }
    this.setState({ formatError, formatInput });
  }

  // call this and get back a function that can be used
  // for testing that realtime sync/set/etc....
  async test(opts: any = {}): Promise<void> {
    if (!opts.cm) {
      opts.cm = this._get_cm();
    }
    await test_line(opts);
  }

  // Get the id of the most recent active frame.
  // If f is given, restrict to frames for which f(node)
  // is true, and if there are no such frames at all,
  // then return undefined.  If there is a matching frame
  // that has never been active in this session, will use that
  // in arbitrary order.
  _get_most_recent_active_frame_id(f?: Function): string | undefined {
    if (this._state === "closed") return;
    const tree = this._get_tree();
    for (let i = this._active_id_history.length - 1; i >= 0; i--) {
      const id = this._active_id_history[i];
      if (tree_ops.is_leaf_id(tree, id)) {
        if (f === undefined || f(tree_ops.get_node(tree, id))) {
          return id;
        }
      }
    }
    // now just check for any frame at all.
    for (const id in this._get_leaf_ids()) {
      if (f === undefined || f(tree_ops.get_node(tree, id))) {
        return id;
      }
    }
    // truly nothing!
    return;
  }

  _get_most_recent_active_frame_id_of_type(type: string): string | undefined {
    return this._get_most_recent_active_frame_id(
      (node) => node.get("type") == type,
    );
  }

  _has_frame_of_type(type: string): boolean {
    return this._get_most_recent_active_frame_id_of_type(type) != null;
  }

  /* Get current value of the cm editor doc. Returns undefined if no
     such editor has been initialized.

     Not part of public API -- this is just used for testing.
     Exception if can't be done, e.g., if editor not mounted.
  */
  _get_cm_value(): string {
    if (this.isClosed()) {
      throw Error("editor is closed");
    }
    const cm = this._get_cm();
    if (!cm) {
      throw Error("cm not defined (maybe editor is not mounted)");
    }
    return cm.getValue();
  }

  /* Get current value of the syncstring.  Returns undefined if syncstring
     not defined.

     Not part of public API -- this is just used for testing.

     Exception if can't be done.
  */
  _get_syncstring_value(): string {
    if (this.isClosed()) {
      throw Error("editor is closed");
    }
    if (!this._syncstring) {
      throw Error("_syncstring not defined.");
    } else {
      return this._syncstring.to_str();
    }
  }

  /* Get jQuery wrapped frame with given id.  Exception if not
  in the DOM and unique.   Meant for testing only.
  This is the **editor** for a frame,
  and does NOT include the titlebar. */
  _get_frame_jquery(id: string): JQuery<HTMLElement> {
    const elt = $("#frame-" + id);
    if (elt.length != 1) {
      throw Error(`unique frame with id ${id} not in DOM`);
    }
    return elt;
  }

  /* Get jQuery wrapped titlebar fro given id. */
  _get_titlebar_jquery(id: string): JQuery<HTMLElement> {
    const elt = $("#titlebar-" + id);
    if (elt.length != 1) {
      throw Error(`unique frame with id ${id} not in DOM`);
    }
    return elt;
  }

  _default_settings(): SettingsObject {
    return {};
  }

  /* Functions related to settings */

  set_settings(obj: object): void {
    this._syncstring.set_settings(obj);
    this.setState({ settings: this._syncstring.get_settings() });
    if (obj.hasOwnProperty("spell")) {
      this.update_misspelled_words();
    }
  }

  _init_settings(): void {
    const settings = this._syncstring.get_settings();
    this.setState({ settings });

    if (this._spellcheck_is_supported) {
      if (!settings?.get("spell")) {
        // ensure spellcheck is a possible setting, if necessary.
        // Use browser spellcheck **by default** if that option is
        // is configured, otherwise default backend spellcheck.
        this.set_settings({
          spell: default_opts(this.path).spellcheck ? "browser" : "default",
        });
      }
      // initial spellcheck
      this.update_misspelled_words();
    }

    this._syncstring.on("settings-change", (settings) => {
      this.setState({ settings });
    });
  }

  set_title(id: string, title: string): void {
    //console.log("set title of term ", id, " to ", title);
    this.set_frame_tree({ id, title });
  }

  set_connection_status(id: string, status?: ConnectionStatus): void {
    //console.log("set title of term ", id, " to ", title);
    this.set_frame_tree({ id, connection_status: status });
  }

  connection_status(_: string): void {
    // no-op, but needed so connection status shows up.
    // This is the action that may happen if we make clicking on
    // the connection status indicator do something (reconnect?  show a dialog?).
  }

  /* Kick other uses out of this frame (only implemented for terminals right now). */
  _terminal_command(id: string, cmd: string): boolean {
    const terminal = this.terminals.get(id);
    if (terminal != null) {
      const f = terminal[cmd];
      if (typeof f !== "function") {
        console.warn(`terminal command "${cmd}" not implemented`);
      } else {
        terminal[cmd]();
      }
      return true;
    }
    return false;
  }

  kick_other_users_out(id: string): void {
    if (this._terminal_command(id, "kick_other_users_out")) {
      return;
    }
  }

  pause(id: string): void {
    this.set_frame_tree({ id: id, is_paused: true });
    this.focus(id);
    if (this._terminal_command(id, "pause")) {
      return;
    }
  }

  unpause(id: string): void {
    this.set_frame_tree({ id: id, is_paused: false });
    this.focus(id);
    if (this._terminal_command(id, "unpause")) {
      return;
    }
  }

  edit_init_script(id: string): void {
    // right now, only terminals have this generically.
    if (this._terminal_command(id, "edit_init_script")) {
      return;
    }
  }

  popout(id: string): void {
    // right now, only terminals have this generically.
    if (this._terminal_command(id, "popout")) {
      return;
    }
  }

  // Override in derived class to set a special env for
  // any launched terminals.
  get_term_env(): { [envvar: string]: string } {
    return DEFAULT_TERM_ENV;
  }

  // If you override show, make sure to still call this
  // super class!
  public async show(): Promise<void> {
    const liveConnected = this.areSyncdocsLiveConnected();
    const nextState: {
      visible: boolean;
      rtc_status?: "loading" | "live" | "reconnecting";
    } = {
      visible: true,
    };
    if (this.doctype !== "none") {
      nextState.rtc_status = liveConnected
        ? "live"
        : (this.disconnectedRtcStatus?.() ?? "loading");
    }
    this.setState(nextState);
    if (!liveConnected) {
      this.reconnectResource?.requestReconnect({
        reason: "editor_became_visible",
        resetBackoff: true,
      });
    }

    await delay(0); // wait until next render loop
    if (this.isClosed()) return;
    this.set_resize();
    this.refresh_visible();
    this.focus();
  }

  // If you override hide, make sure to still call this
  // super class!
  public hide(): void {
    this.setState({ visible: false });
  }

  // Refresh all visible frames.
  public refresh_visible(): void {
    // Right now either there is one that is "fullscreen", and
    // only that one is visible, or all are visible.
    const full_id: string | undefined = this.store.getIn([
      "local_view_state",
      "full_id",
    ]);
    if (full_id != null) {
      this.refresh(full_id);
    } else {
      for (const id in this._get_leaf_ids()) {
        this.refresh(id);
      }
    }
  }

  // Called when frame with given id is displayed.
  // Use this as a hook, e.g., for resizing codemirror etc.
  // This is called after the frame is already displayed,
  // so no need to wait.
  public refresh(id: string): void {
    if (this._cm[id] != null) {
      this._cm[id].refresh();
      return;
    }
    const t = this.terminals.get(id);
    if (t != null) {
      t.refresh();
      return;
    }
  }

  //////////////////////////////////////////
  // shell and get_shell_spec:
  //    This is currently ONLY used by Jupyter to provide a command line console
  //    using the running kernel.  It's too opaque for editing code files.
  //    For that we will instead have a "Run" button. See
  //        https://github.com/sagemathinc/cocalc/issues/6160
  //////////////////////////////////////////

  // Overload this in a derived class to have a possibly more complicated spec.
  protected async get_shell_spec(
    _id?: string,
  ): Promise<undefined | string | { command: string; args: string[] }> {
    return SHELLS[filename_extension(this.path)];
  }

  // Create new shell with given command/args, or set the
  // existing shell with given id to have the given command/args.
  // Also reset to a bash shell by setting command=''.
  // If command/args change, session is reset.
  // If command & args not specified uses a shell designed for the given
  // file type, e.g., editing a .py file creates a Python3 shell.
  shell = async (
    // id could be the frame requesting to make a shell, or the frame to change.
    id?: string,
    {
      command,
      args,
      no_switch,
    }: { no_switch?: boolean; command?: string; args?: string[] } = {},
  ): Promise<void> => {
    let shell_id: string | undefined;

    if (command == null) {
      const x = await this.get_shell_spec(id);
      if (x == null) {
        // generic case - uses bash (the default)
      } else if (typeof x === "string") {
        command = x;
      } else {
        command = x.command;
        args = x.args;
        if (typeof command != "string") {
          throw Error("SHELLS data structure wrong.");
        }
      }
    }

    if (id) {
      const node = this._get_frame_node(id);
      if (node?.get("type") == "terminal") {
        // id = a terminal to change/update
        shell_id = id;
      } else {
        // id = the frame requesting the shell
        shell_id = this.getMostRecentShellId(command, args);
      }
    } else {
      shell_id = this.getMostRecentShellId(command, args);
    }
    // Check shell_id is already a terminal with the given command/args
    // and if so, just focus it.
    if (shell_id == null) {
      // No such terminal already, so we make one and focus it.
      shell_id = this.split_frame("col", id, "terminal", { command, args });
      if (!shell_id) return;
    } else {
      const before = this._get_frame_node(shell_id);
      // Change command/args.
      this.terminals.set_command(shell_id, command, args);
      // Also change the frame description so that the top of the terminal display
      // updates with the correct command.
      this.set_frame_tree({
        id: shell_id,
        command,
        args,
      });
      const beforeArgsRaw = before?.get("args");
      const beforeArgs =
        typeof beforeArgsRaw?.toJS === "function"
          ? beforeArgsRaw.toJS()
          : Array.isArray(beforeArgsRaw)
            ? beforeArgsRaw
            : [];
      if (
        before &&
        (before.get("command") != command || !isEqual(beforeArgs, args ?? []))
      ) {
        // reset it if there was something before so it doesn't
        // have the wrong command/args running
        this.terminals.kill(shell_id);
      }
    }
    if (no_switch) return;

    // De-maximize if in full screen mode.
    this.unset_frame_full();

    // Have to wait until after editor gets created, and
    // probably also event that caused this open.
    await delay(1);
    if (this.isClosed()) return;
    this.set_active_id(shell_id);
  };

  public async terminal(
    id: string,
    no_switch: boolean = false,
    workingDirectory?: string,
    terminalScope?: string,
  ): Promise<void> {
    // Check if there is already a terminal and if so, just focus it.
    let shell_id: string | undefined = this.getMostRecentShellId(
      undefined,
      undefined,
      terminalScope,
    );
    if (shell_id == null) {
      // No such terminal already, so we make one and focus it.
      shell_id = this.split_frame("col", id, "terminal", {
        cwd: workingDirectory,
        ...(terminalScope ? { "data-terminalScope": terminalScope } : {}),
      });
      if (shell_id == null) return;
    }
    if (no_switch) return;

    // De-maximize if in full screen mode.
    this.unset_frame_full();

    // Have to wait until after editor gets created, and
    // probably also event that caused this open.
    await delay(1);
    if (this.isClosed()) return;
    this.set_active_id(shell_id);
  }

  //////////////////////////////////////////
  // run_code:
  //    Run the file being edited in a terminal frame, using the interpreter
  //    or compiler for its extension.  This is the "Run" button, i.e., what
  //    the shell above is deliberately not: an explicit, visible command in a
  //    plain shell, so the user can see it, interact with the program, and
  //    run it again after editing.
  //////////////////////////////////////////

  public async run_code(
    id?: string,
    // The actions of the file the frame actually shows, when that differs
    // from this editor (a cm subframe can edit another file).  We run and
    // save that document, but the frames all belong to this frame tree.
    documentActions?: BaseEditorActions<any>,
    // shift+enter runs without taking the keyboard away: the user is in the
    // middle of editing and should be able to run again after typing more.
    { keepFocus }: { keepFocus?: boolean } = {},
  ): Promise<void> {
    const docActions: BaseEditorActions<any> = documentActions ?? this;
    const cmd = buildRunCommand(docActions.path);
    if (cmd == null) {
      // no interpreter/compiler for this extension
      return;
    }
    if (getStudentProjectFunctionality(this.project_id).disableTerminals) {
      // running a file means opening a terminal, which is off in this project
      return;
    }
    if (this.readOnlyPreview || docActions.readOnlyPreview) {
      // A read-only preview has no syncstring, so save() below is a no-op and
      // we would run whatever happens to be on disk.  Hiding the button is
      // not enough -- shift+enter reaches this directly.
      return;
    }

    // We run the file on disk, so it has to be saved first.
    await docActions.save(true);
    if (this.isClosed() || docActions.isClosed()) return;
    if (docActions._syncstring?.has_unsaved_changes?.()) {
      // save() reports its own error and returns normally, so this is how we
      // notice: running now would run stale contents from disk.
      return;
    }

    let terminalId = this.getRunTerminalId();
    const reusedRunTerminal = terminalId != null;
    if (terminalId == null) {
      terminalId = this.split_frame(
        "col",
        id,
        "terminal",
        { [RUN_CODE_TERMINAL]: true },
        undefined,
        keepFocus, // no_focus
      );
      if (terminalId == null) return;
    }

    // De-maximize if in full screen mode, so the terminal is actually visible.
    this.unset_frame_full();
    await delay(1);
    if (this.isClosed()) return;
    if (keepFocus) {
      if (id != null) {
        this.set_active_id(id);
        this.focus(id);
      }
    } else {
      // The program may want input, and the user needs to see the output.
      this.set_active_id(terminalId);
    }

    const terminal = await this.waitForTerminal(terminalId);
    if (terminal == null) return;
    if (reusedRunTerminal) {
      // This terminal belongs exclusively to Run. Restarting it gives reruns
      // deterministic semantics: stop the previous program (whether it is at
      // a prompt or reading stdin), start a fresh shell, then run the new
      // command. Ordinary user terminals are never selected or touched.
      await terminal.kill();
      if (this.isClosed() || docActions.isClosed()) return;
    }
    terminal.conn_write(`${cmd}\n`);

    if (keepFocus && id != null && this._get_active_id() == id) {
      // a terminal frame that just mounted can take the keyboard; give it back
      this.focus(id);
    }
  }

  // The terminal frame to run a file in. It must have been created and marked
  // by Run itself: an ordinary terminal may contain half-typed input or a
  // program reading stdin, and must never be cleared, killed, or written to.
  private getRunTerminalId(): string | undefined {
    return this._get_most_recent_active_frame_id((node) => {
      if (node.get("type").slice(0, 8) != "terminal") {
        return false;
      }
      return node.get(RUN_CODE_TERMINAL) === true && !node.get("command");
    });
  }

  // A terminal frame has no Terminal object until its React component mounts,
  // so a frame we just split off is not writable yet.  (Once it exists,
  // conn_write itself buffers until the pty is ready, so this is the only
  // wait we need.)
  private async waitForTerminal(id: string): Promise<Terminal<T> | undefined> {
    let terminal = this.terminals?.get(id);
    if (terminal != null) {
      return terminal;
    }
    try {
      await until(
        () => {
          if (this.isClosed()) {
            return true;
          }
          if (this._get_frame_node(id) == null) {
            // the frame was closed again
            return true;
          }
          terminal = this.terminals?.get(id);
          return terminal != null;
        },
        { start: 50, decay: 1.5, max: 500, timeout: 30000 },
      );
    } catch {
      // it never mounted
      return undefined;
    }
    return this.isClosed() ? undefined : terminal;
  }

  public clear_terminal_command(id: string): void {
    this.terminals.kill(id);
  }

  public async clear(id: string) {
    // this is for terminals only
    const node = this._get_frame_node(id);
    if (node == null) return;
    const type = node.get("type");
    if (type == "terminal") {
      this.clear_terminal_command(id);
      const command = node.get("command");
      if (command == "jupyter") {
        // not resetting jupyter
        return;
      }
      // we also wait until it is "back again with a prompt"
      // and issue the reset command, but that doesn't
      // make sense for Jupyter.
      const t = this.terminals.get(id);
      if (t == null) {
        return;
      }
      await t.wait_for_next_render();
      await delay(1); // also wait a little bit
      if (!command || command.endsWith("bash")) {
        t.conn_write("\n" + "reset" + "\n");
      }
    } else {
      throw Error(`"clear" for type="${type}" not implemented`);
    }
  }

  public set_active_key_handler(
    key_handler: (e: any) => void,
    pathOverride?: string,
  ): void {
    const projectStore = this.redux.getProjectStore(this.project_id);
    const activeProjectTab = projectStore?.get("active_project_tab");
    let tabPath = pathOverride ?? this.path;
    if (
      pathOverride == null &&
      typeof activeProjectTab === "string" &&
      activeProjectTab.startsWith("editor-")
    ) {
      const activeDisplayPath = tab_to_path(activeProjectTab);
      if (typeof activeDisplayPath === "string") {
        const activeSyncPath = projectStore?.getIn([
          "open_files",
          activeDisplayPath,
          "sync_path",
        ]);
        if (activeSyncPath === this.path) {
          tabPath = activeDisplayPath;
        }
      }
    }
    (this.redux.getActions("page") as PageActions).set_active_key_handler(
      key_handler,
      this.project_id,
      tabPath,
    );
    this._key_handler = key_handler;
  }

  public erase_active_key_handler(key_handler: (e: any) => void): void {
    (this.redux.getActions("page") as PageActions).erase_active_key_handler(
      key_handler,
    );
  }

  // called when this editor is made not visible
  blur() {
    if (this._key_handler) {
      this.erase_active_key_handler(this._key_handler);
    }
  }

  // Show the most recently focused frame of the given type, or create
  // one of that type.  Does NOT focus that frame.
  public show_recently_focused_frame_of_type(
    type: string,
    dir: FrameDirection = "col",
    first?: boolean,
    pos?: number,
  ): string {
    let id: string | undefined =
      this._get_most_recent_active_frame_id_of_type(type);
    if (id == null) {
      // no such frame, so make one
      id = this.new_frame(type, dir, first);
      if (pos != null) {
        const parent_id = this.get_parent_id(id);
        if (parent_id != null) {
          this.set_frame_tree({ id: parent_id, pos });
        }
      }
      this.set_active_id(id);
    }
    if (id == null) {
      throw Error("bug creating frame");
    }
    const local_view_state = this.store.get("local_view_state");
    if (local_view_state != null && local_view_state.get("full_id") != id) {
      this.unset_frame_full();
    }
    return id;
  }

  // Shows most recent frame of the given type, or creates it.
  // Also focuses that frame.
  public show_focused_frame_of_type(
    type: string,
    dir: FrameDirection = "col",
    first: boolean = false,
    pos: number | undefined = undefined,
  ): string {
    const id = this.show_recently_focused_frame_of_type(type, dir, first, pos);
    this.set_active_id(id);
    return id;
  }

  public async show_pages(_id: string | undefined = undefined): Promise<void> {
    const id = this.show_focused_frame_of_type("pages", "col", true, 0.15);
    await delay(0);
    if (this._state === "closed") return;
    this.set_active_id(id, true);
  }

  public async show_overview(
    _id: string | undefined = undefined,
  ): Promise<void> {
    const id = this.show_focused_frame_of_type("overview", "col", true, 0.3);
    await delay(0);
    if (this._state === "closed") return;
    this.set_active_id(id, true);
  }

  public async show_slideshow(
    _id: string | undefined = undefined,
  ): Promise<void> {
    const id = this.show_focused_frame_of_type("slideshow", "col", true, 0.3);
    await delay(0);
    if (this._state === "closed") return;
    this.set_active_id(id, true);
  }

  public async show_speaker_notes(
    _id: string | undefined = undefined,
  ): Promise<void> {
    const id = this.show_focused_frame_of_type(
      "speaker_notes",
      "row",
      false,
      0.8,
    );
    await delay(0);
    if (this._state === "closed") return;
    this.set_active_id(id, true);
  }

  public async show_search(_id: string | undefined = undefined): Promise<void> {
    const id = this.show_focused_frame_of_type("search", "col", false, 0.8);
    if (id == null) return;
    await delay(0);
    if (this._state === "closed") return;
    this.set_active_id(id, true);
  }

  // Closes the most recently focused frame of the given type.
  public close_recently_focused_frame_of_type(
    type: string,
  ): string | undefined {
    const id: string | undefined =
      this._get_most_recent_active_frame_id_of_type(type);
    if (id != null) {
      this.close_frame(id);
      return id;
    }
  }

  /*
  Open a file for editing with the code editor.  This is typically used for
  opening a path other than this.path for editing.  E.g., this would be useful
  for editing a tex or bib file associated to a master latex document, or editing
  some .py code related to a Jupyter notebook.

  - Will show and focus an existing frame if there already is one for this path.
  - Otherwise, will create a new frame open to edit (using codemirror) the given path.

  Returns the id of the frame with the code editor in it.
  */
  open_code_editor_frame = ({
    path,
    dir = "col",
    first = false,
    pos,
  }: {
    path: string;
    dir?: FrameDirection;
    first?: boolean;
    pos?: number;
  }): string => {
    // See if there is already a frame for path, and if so show
    // display and focus it.
    for (let id in this._get_leaf_ids()) {
      const leaf = this._get_frame_node(id);
      if (
        leaf != null &&
        leaf.get("type") === "cm" &&
        ((this.path === path && leaf.get("path") == null) || // default
          leaf.get("path") === path) // existing frame
      ) {
        // got it!
        this.set_active_id(id);
        return id;
      }
    }

    // There is no frame for path, so we create one.
    // First the easy special case:
    if (this.path === path) {
      return this.show_focused_frame_of_type("cm", dir, first, pos);
    }

    // More difficult case - no such frame and different path
    const active_id = this._get_active_id();
    const id = this.split_frame(dir, active_id, "cm", undefined, first, true);
    if (id == null) {
      throw Error("BUG -- failed to make frame");
    }
    this.setFrameToCodeEditor({ id, path });

    if (pos != null) {
      const parent_id = this.get_parent_id(id);
      if (parent_id != null) {
        this.set_frame_tree({ id: parent_id, pos });
      }
    }
    this.set_active_id(id);
    return id;
  };

  public async switch_to_file(path: string, id?: string): Promise<string> {
    if (id != null) {
      const node = this._get_frame_node(id);
      if (node == null) return id;
      if (node.get("path") == path) return id; // already done;
      // Change it --
      await this.setFrameToCodeEditor({ id, path });
      return id;
    }

    // Check if there is already a code editor frame with the given path.
    id = this.get_matching_frame({ path, type: "cm" });
    if (id) {
      // found one already
      this.set_active_id(id);
      return id;
    }

    // Focus a cm frame then change its path.
    id = this.show_focused_frame_of_type("cm");
    const node = this._get_frame_node(id);
    if (node == null) {
      throw Error("bug");
    }
    if (node.get("path") == path) return id; // already done.

    this.setFrameToCodeEditor({ id, path });
    return id;
  }

  // Init actions and set our new cm frame to the given path.
  private setFrameToCodeEditor = async ({
    id,
    path,
  }: {
    id: string;
    path: string;
  }): Promise<void> => {
    const node = this._get_frame_node(id);
    if (node == null) {
      throw Error(`no frame with id ${id}`);
    }

    // This call to init_code_editor ensures the
    // actions/manager is initialized.  We need
    // to do this here rather than in the frame-tree render
    // loop, in order to ensure that the actions aren't created
    // while rendering, as that causes a state transition which
    // react does NOT appreciate.
    await this.code_editors.init_code_editor(id, path);

    // Now actually change the path field of the frame tree, which causes
    // a render.
    this.set_frame_tree({ id, path, type: "cm" });
  };

  public get_code_editor(id: string): CodeEditor | undefined {
    return this.code_editors.get_code_editor(id);
  }

  public async init_code_editor(id: string, path: string): Promise<void> {
    await this.code_editors.init_code_editor(id, path);
  }

  public get_matching_frame(obj: object): string | undefined {
    const tree = this._get_tree();
    for (const id in this._get_leaf_ids()) {
      const node = tree_ops.get_node(tree, id);
      if (node == null) continue;
      let match = true;
      for (let key in obj) {
        if (node.get(key) != obj[key]) {
          match = false;
          break;
        }
      }
      if (match) return id;
    }
  }

  public set_show_uncommitted_changes(val: boolean): void {
    this.setState({ show_uncommitted_changes: val });
  }

  public set_parent_file(path: string) {
    this.parent_file = path;
  }

  /////////////////////////
  // Document current page and pages.
  // page -- number or string; if number is the n-th page, starting with 1; if string,
  //         then should be in the array pages.
  // pages -- number = number of pages; string[] = names of all pages.
  // We use both strings and numbers because pages can be given by strings
  // instead of numbers, e.g., roman numerals at the beginning of a book.
  // If both page and pages is set, then information is displayed in the
  // title bar showing the current page, and number of pages, and user can
  // edit the current page, which results in calling setPage.
  // If call setPage with a string and that string is not a valid page, then
  // call gets ignored or set to 1.  In particular, set pages first before
  // setting page.

  // Set current page in the document that is or should be displayed
  setPage(id: string, page: string | number): void {
    const pages = this._get_frame_node(id)?.get("pages");
    if (pages == null) return; // no pages info
    if (typeof page == "number") {
      if (typeof pages != "number") {
        // if page is a number and pages is an array of strings, we get
        // the page-th entry instead.
        const p = pages.get(page - 1);
        if (p == null) return; // invalid
        page = p;
      } else {
        page = Math.min(pages, Math.max(1, page));
      }
    }
    this.set_frame_tree({ id, page });
  }

  // Set ordered list of all pages in the document, or total number of pages
  setPages(id: string, pages: string[] | number | null): void {
    this.set_frame_tree({ id, pages });
    if (pages != null) {
      const curPage = this._get_frame_node(id)?.get("page");
      if (typeof pages == "number") {
        if (curPage > pages) {
          this.setPage(id, pages);
        }
      } else if (pages.length > 0) {
        if (!pages.includes(curPage)) {
          this.setPage(id, pages[0]);
        }
      }
    }
  }

  // returns '' if will never be ready; otherwise, returns frame id.
  // This is useful for implementing gotoFragment, which often gets
  // called immediately the moment a file is opened, but before
  // things are initialized... and also gets called when the frame
  // needed to show it isn't available.  This helper function makes
  // that all easier.
  protected async waitUntilFrameReady({
    syncdoc,
    type = "cm",
  }: {
    syncdoc?;
    type: string;
  }): Promise<string> {
    const state = (syncdoc ?? this._syncstring).get_state();
    if (state != "ready" && !(await this.wait_until_syncdoc_ready(syncdoc))) {
      return "";
    }
    const frameId = this.show_focused_frame_of_type(type, "col", true);
    if (state != "ready" && frameId) {
      // TODO: temporary hack until we have gotoFragment
      // as part of constructor!
      await delay(200);
    }
    return frameId;
  }

  // Overload this in a derived class to support editors other than cm.
  // This is used by the Codex command path.
  protected languageModelGetText(
    frameId: string,
    scope: LanguageModelScope = "all",
  ): string {
    switch (scope) {
      case "none":
        return "";
      case "selection":
        return this._get_cm(frameId)?.getSelection() ?? "";
      default:
        return this._get_cm(frameId)?.getValue() ?? "";
    }
  }

  public languageModelGetContext(frameId: string, scope?): string {
    return this.languageModelGetContextInfo(frameId, scope).text;
  }

  // Like languageModelGetContext, but also reports which scope the text came
  // from and -- for CodeMirror based editors -- the 1-based line range it
  // covers, so an agent with full project access can be pointed at the exact
  // lines instead of (or in addition to) the pasted text.
  public languageModelGetContextInfo(
    frameId: string,
    scope?: LanguageModelScope,
  ): LanguageModelContextInfo {
    // only try the scopes this editor actually supports (the base
    // languageModelGetText returns the whole document for anything but
    // "none"/"selection", which would otherwise masquerade as e.g. "cell")
    const supported = this.languageModelGetScopes();
    const scopes: LanguageModelScope[] = scope
      ? [scope]
      : [
          ...(["selection", "cell", "section", "page"] as const).filter((s) =>
            supported.has(s),
          ),
          "all",
        ];
    let resolved: LanguageModelScope = scopes[scopes.length - 1];
    let text = "";
    for (const s of scopes) {
      text = this.languageModelGetText(frameId, s);
      resolved = s;
      if (text) break;
    }
    const info: LanguageModelContextInfo = { text, scope: resolved };
    const cm = this._get_cm(frameId);
    if (cm == null || !text) return info;
    try {
      const cursor = cm.getCursor();
      if (cursor != null) {
        info.cursorLine = cursor.line + 1;
        info.cursorColumn = cursor.ch + 1;
      }
      if (resolved === "selection" && cm.somethingSelected()) {
        const from = cm.getCursor("from");
        const to = cm.getCursor("to");
        info.lineStart = from.line + 1;
        // a selection ending at column 0 does not include that line
        info.lineEnd =
          to.ch === 0 && to.line > from.line ? to.line : to.line + 1;
      } else if (resolved === "all" && text === cm.getValue()) {
        info.lineStart = 1;
        info.lineEnd = cm.lineCount();
      }
    } catch {
      // best effort only
    }
    return info;
  }

  // used to add extra context like ", which is a Jupyter notebook using the Python 3 kernel"
  languageModelExtraFileInfo(codegen: boolean = true): string {
    const ext = filename_extension(this.path).toLowerCase();
    // md is yaml frontmatter, which is confusing
    if (ext === "md") {
      return "Markdown document";
    } else if (ext === "tex") {
      return "LaTeX document";
    } else {
      return `${filenameMode(this.path)} ${codegen ? "code" : "text"}`;
    }
  }

  // This is something like "python" or "py", "r", etc., i.e., what typically
  // goes as an info string in markdown fenced code blocks.
  languageModelGetLanguage(): string {
    return filename_extension(this.path);
  }

  // return the supported scopes for this document type.
  // do not have to include "none" and "all", since they are always supported.
  languageModelGetScopes(): Set<LanguageModelScope> {
    return new Set(["selection"]);
  }

  languageModel = async (frameId: string, options: Options, input: string) => {
    await languageModelCreateChat({
      actions: this as BaseEditorActions<CodeEditorState>,
      frameId,
      options,
      input,
    });
  };

  tour(_id: string, _refs: any): TourProps["steps"] {
    return [];
  }

  // toggle autobuild on save via the menu or button
  public build_on_save(): void {
    const val = redux
      .getStore("account")
      .getIn(["editor_settings", "build_on_save"]);
    set_account_table({ editor_settings: { build_on_save: !val } });
  }

  getTrust = () => {
    return this._syncstring.get_settings()?.get("trust");
  };

  setTrust = async (trust: boolean) => {
    await this._syncstring.set_settings({ trust });
  };

  settings = () => {
    this.redux.getActions("page").settings("editor-settings");
  };

  // Anchored side-chat threads: newest call wins when several opens race.
  private _openAnchorChatGeneration: number = 0;

  // Wait until the side chat frame's ChatActions are usable (syncdb
  // initialized and mounted in the frame tree).
  private async waitForSideChatActions(
    generation: number,
    frameId: string,
  ): Promise<ReturnType<typeof ensureSideChatActions> | undefined> {
    const deadline = Date.now() + ANCHOR_CHAT_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (generation !== this._openAnchorChatGeneration || this.isClosed()) {
        return undefined;
      }
      let actions: ReturnType<typeof ensureSideChatActions>;
      try {
        actions = ensureSideChatActions(this.project_id, this.path);
      } catch {
        return undefined;
      }
      actions.frameTreeActions = this as any;
      actions.frameId = frameId;
      const syncdb = actions.syncdb;
      if (syncdb == null) return undefined;
      if (syncdb.get_state?.() !== "ready") {
        try {
          await once(syncdb, "ready", Math.max(1, deadline - Date.now()));
        } catch {
          // A closed syncdb is replaced by ensureSideChatActions on the next
          // iteration. A timeout naturally exits at the deadline.
          continue;
        }
      }
      if (
        generation === this._openAnchorChatGeneration &&
        !this.isClosed() &&
        actions.syncdb === syncdb &&
        syncdb.get_state?.() === "ready"
      ) {
        // Anchor lookups need hydrated thread-config rows; otherwise a stale
        // hash could be revived as a fresh thread.
        return actions;
      }
    }
    return undefined;
  }

  // Open the side chat showing the newest thread anchored to anchorId,
  // creating a new empty anchored thread when none exists.  Editors
  // provide the anchor semantics via getAnchorLabel/jumpToAnchor.
  async openAnchorChat(anchorId: string, path?: string): Promise<void> {
    if (isChatPath(this.path)) return;
    const generation = ++this._openAnchorChatGeneration;
    this.redux
      .getProjectActions(this.project_id)
      .open_chat({ path: this.path });
    const frameId = this.show_focused_frame_of_type(chat.type);
    const label = (this as any).getAnchorLabel?.(anchorId);
    const actions = await this.waitForSideChatActions(generation, frameId);
    actions?.findOrCreateAnchorThread({ anchorId, label, path });
  }

  // Open the side chat with a fresh empty thread anchored to anchorId,
  // even if other threads for this anchor exist.
  async openAnchorChatNewThread(
    anchorId: string,
    path?: string,
  ): Promise<void> {
    if (isChatPath(this.path)) return;
    const generation = ++this._openAnchorChatGeneration;
    this.redux
      .getProjectActions(this.project_id)
      .open_chat({ path: this.path });
    const frameId = this.show_focused_frame_of_type(chat.type);
    const label = (this as any).getAnchorLabel?.(anchorId);
    const actions = await this.waitForSideChatActions(generation, frameId);
    actions?.createAnchorThread({ anchorId, label, path });
  }

  // Open the side chat showing one specific (typically anchored) thread.
  async openAnchorChatThread(threadKey: string): Promise<void> {
    if (isChatPath(this.path)) return;
    const generation = ++this._openAnchorChatGeneration;
    this.redux
      .getProjectActions(this.project_id)
      .open_chat({ path: this.path });
    const frameId = this.show_focused_frame_of_type(chat.type);
    const actions = await this.waitForSideChatActions(generation, frameId);
    if (actions == null) return;
    actions.clearAllFilters();
    actions.setSelectedThread(threadKey);
  }

  // NOTE: can't be an arrow function because gets called in derived classes
  async gotoFragment(fragmentId: FragmentId) {
    if (fragmentId == null) {
      return;
    }

    if (fragmentId.line) {
      if (this.isClosed()) return;
      this.programmatically_goto_line?.(fragmentId.line, true);
    }

    if (fragmentId.chat && !isChatPath(this.path)) {
      // open side chat
      const generation = ++this._openAnchorChatGeneration;
      this.redux
        .getProjectActions(this.project_id)
        .open_chat({ path: this.path });
      const frameId = this.show_focused_frame_of_type(chat.type);
      const actions = await this.waitForSideChatActions(generation, frameId);
      if (actions == null) return;
      if (fragmentId.thread) {
        actions.clearAllFilters();
        actions.setSelectedThread(fragmentId.thread);
      }
      // open_file already installed the complete fragment, including its
      // explicit thread target. Do not replace it with a chat-only fragment.
      actions.scrollToDate(fragmentId.chat, { persistFragment: false });
    }
  }

  fs = () => {
    const a = this.redux.getProjectActions(this.project_id);
    return a.fs(0);
  };
}

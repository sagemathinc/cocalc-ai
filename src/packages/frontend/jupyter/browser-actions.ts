/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
browser-actions: additional actions that are only available in the
web browser frontend.
*/
import * as awaiting from "awaiting";
import { fromJS, Map, Set as iSet } from "immutable";
import { debounce, isEqual } from "lodash";
import { alert_message } from "@cocalc/frontend/alerts";
import { attachHistoryResetHandlers } from "./history-reset-handlers";
import { jupyter, labels } from "@cocalc/frontend/i18n";
import { openProjectDocs } from "@cocalc/frontend/docs/navigation";
import { getIntl } from "@cocalc/frontend/i18n/get-intl";
import { lite } from "@cocalc/frontend/lite";
import {
  delete_local_storage,
  get_local_storage,
  set_local_storage,
} from "@cocalc/frontend/misc/local-storage";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { RegisteredReconnectResource } from "@cocalc/frontend/conat/reconnect-coordinator";
import { JupyterActions as JupyterActions0 } from "@cocalc/jupyter/redux/actions";
import {
  CellToolbarName,
  type BackendState,
  type KernelState,
} from "@cocalc/jupyter/types";
import { callback2, once, withTimeout } from "@cocalc/util/async-utils";
import type {
  KernelSignalResult,
  KernelStatus,
} from "@cocalc/conat/project/api/jupyter";
import { bufferToBase64 } from "@cocalc/util/base64";
import { Config as FormatterConfig, Syntax } from "@cocalc/util/code-formatter";
import {
  closest_kernel_match,
  cmp,
  field_cmp,
  filename_extension,
  from_json,
  history_path,
  merge_copy,
  path_split,
  to_json,
  uuid,
  uint8ArrayToBase64,
} from "@cocalc/util/misc";
import { sha256Utf8 } from "@cocalc/util/sha256-utf8";
import type {
  JupyterSaveIpynbCondition,
  JupyterSaveIpynbResult,
} from "@cocalc/conat/files/fs";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { withDeterministicCellIds } from "./deterministic-cell-ids";
import { JUPYTER_CLASSIC_MODERN } from "@cocalc/util/theme";
import { cm_options } from "./cm_options";
import { ConfirmDialogOptions } from "./confirm-dialog";
import { parseHeadings } from "./contents";
import { CursorManager } from "./cursor-manager";
import { NBGraderActions } from "./nbgrader/actions";
import * as parsing from "./parsing";
import { whyNotRunOnKernel } from "./remote-kernel-check";
import { WidgetRelay } from "./widgets/frame/relay";
import type { Kernels, Kernel } from "@cocalc/jupyter/util/misc";
import { get_kernels_by_name_or_language } from "@cocalc/jupyter/util/misc";
import { show_kernel_selector_reasons } from "@cocalc/jupyter/redux/store";
import exportToHTML, { PRINT_CSS } from "./nbviewer/export";
import { writePassiveHtmlDocument } from "@cocalc/frontend/misc/print-document";
import { getExportKernelSpec } from "./export-kernelspec";
import { waitForPrintImages } from "./print-images";
import { initializeExport } from "./export-startup";
import { downloadHTML } from "./download-html";
import { JUPYTER_MIMETYPES, splitSourceLines } from "@cocalc/jupyter/util/misc";
import { parse } from "path";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import getKernelSpec from "@cocalc/frontend/jupyter/kernelspecs";
import { get as getUsageInfo } from "@cocalc/conat/project/usage-info";
import { delay } from "awaiting";
import { until } from "@cocalc/util/async-utils";
import {
  jupyterClient,
  type JupyterClient,
  type InputCell,
} from "@cocalc/conat/project/jupyter/run-code";
import {
  canonicalJupyterLiveRunPath,
  jupyterLiveRunKey,
  getJupyterLiveRun,
  jupyterLiveRuns,
  openJupyterLiveRunStore,
  jupyterLiveRunSubject,
  type JupyterLiveRunBatch,
  type JupyterLiveRunSnapshot,
} from "@cocalc/conat/project/jupyter/live-run";
import { OutputHandler } from "@cocalc/jupyter/execute/output-handler";
import { throttle } from "lodash";
import {
  char_idx_to_js_idx,
  codemirror_to_jupyter_pos,
  js_idx_to_char_idx,
} from "@cocalc/jupyter/util/misc";
import {
  DELETED_THRESHOLD,
  DELETED_CHECK_INTERVAL,
} from "@cocalc/sync/editor/generic/sync-doc";
import { type WatchIterator } from "@cocalc/conat/files/watch";
import { isKernelStopConfirmed } from "./kernel-stop-confirmation";
import {
  mark_file_open_v2_phase,
  mark_open_phase,
} from "@cocalc/frontend/project/open-file";
import { effectivePlainEditorSettings } from "@cocalc/frontend/project/workspaces/editor-theme";
import { getBrowserAppearanceStore } from "@cocalc/util/appearance-browser";
import { subscribeAccountSettingsStore } from "./account-settings-watcher";
import {
  resolveRuntimeWorkspaceForPath,
  WORKSPACE_RECORDS_EVENT,
} from "@cocalc/frontend/project/workspaces/records-runtime";
import * as cell_utils from "@cocalc/jupyter/util/cell-utils";
import { IPynbImporter } from "@cocalc/jupyter/ipynb/import-from-ipynb";
import {
  decideInitialWatchSource,
  refineInitialWatchSourceDecision,
} from "./watch-policy";
import {
  classifyRunStreamEnd,
  classifyRunStreamMessage,
  shouldReplayLiveRunSnapshot,
} from "./run-protocol";
import { doesPersistentCellSatisfyRunCellOverlay } from "./run-cell-overlay";
import {
  createRunBatchOrderState,
  enqueueRunBatch,
  hasRunBatchGap,
  parseRunBatchSeq,
  type RunBatchOrderState,
} from "./run-batch-order";
import {
  ensureProjectRunningForJupyter,
  ProjectNotRunningError,
} from "./project-start";
import { getProjectStartPolicyBlockFromError } from "@cocalc/frontend/projects/runtime-start-policy";
import { classifyProjectReadinessUxSegment } from "@cocalc/frontend/project/project-start-warning";
import {
  PROJECT_RUNTIME_RECOVERY_EVENT,
  type RuntimeRecoveryNotice,
} from "@cocalc/frontend/project/runtime-recovery";
import {
  elapsedUxMs,
  recordUxLatencyEvent,
  startUxTimer,
} from "@cocalc/frontend/monitoring/ux-latency";
import {
  afterNextPaint,
  UxLatencyTrace,
} from "@cocalc/frontend/monitoring/ux-latency-trace";
import { recordProductActivity } from "@cocalc/frontend/monitoring/product-activity";

const OUTPUT_FPS = 29;
const DEFAULT_OUTPUT_MESSAGE_LIMIT = 500;
const STALE_LIVE_RUN_IDLE_CHECK_MS = 10_000;
const LIVE_RUN_COMPLETION_REPLAY_GRACE_MS = 60_000;
// How long a run this tab is waiting on may be missing from the live-run store
// before it counts as gone, and how often to ask the kernel about such runs.
const LIVE_RUN_ORPHAN_GRACE_MS = 3_000;
const LIVE_RUN_ORPHAN_KERNEL_CHECK_MS = 3_000;
const KERNEL_STATUS_TIMEOUT_MS = 10_000;
const WATCH_RECREATE_WAIT = 3000;
const JUPYTER_OPEN_INCOMPLETE_AFTER_MS = 45_000;

type LiveRunRenderContext = {
  handlers: globalThis.Map<string, OutputHandler>;
  cellIds: Set<string>;
  finalizedCells: Set<string>;
  getHandlerForId: (id: string) => OutputHandler;
  finalizeHandler: (
    id: string,
    reason: "cell_done" | "run_done" | "stream_end",
    alreadyDone?: boolean,
  ) => void;
};

type JupyterLiveRunStore = {
  get: (key: string) => JupyterLiveRunSnapshot | undefined;
  getAll: () => Record<string, JupyterLiveRunSnapshot>;
  delete: (key: string) => void;
  close?: () => void;
  isClosed?: () => boolean;
};

/** What the user asked for: one run, from the moment of the click until it is
 * sent to the kernel, whatever it waits for meanwhile. */
export interface RunIntent {
  /** the notebook's kernel then; "" if it had none yet, until it gets one */
  kernel: string;
  /** the VM (id) that it is for: the one shown for that kernel then */
  vmId?: string;
  /** aborted when the kernel is interrupted, halted, restarted or changed. The
   * reason is what to tell the user: "" for what the user did. */
  signal: AbortSignal;
}

/** What a view knows right now about a kernel's VM. */
export interface ShownVm {
  id: string;
  /** a successful lookup, not too long ago, says that this is the kernel's VM,
   * up and usable, and it answered SSH: code can be sent to it */
  ready: boolean;
}

/** An open view of the notebook that knows about the VM of a remote kernel. See
 * JupyterActions.setRunGate. */
export interface KernelVmView {
  /** the kernel that it shows; it isn't asked about any other */
  kernel: string;
  gate: (run: RunIntent) => Promise<boolean>;
  errorExplained?: () => Promise<boolean>;
  vm?: () => ShownVm | null | undefined;
  look?: () => Promise<unknown>;
}

const NOT_CONNECTED =
  "The connection to the project failed, so the code did not run. Run it again.";
const KERNEL_CHANGED =
  "This notebook's kernel was changed after you ran the code, so the code did not run. Run it again to use the new kernel.";
const VM_NOT_CHECKED =
  "It could not be confirmed that the VM of this notebook's kernel is ready, so the code did not run. Run it again.";
const VMS_DISAGREE =
  "The open views of this notebook show different VMs for its kernel, so the code did not run. Run it again in a moment, when they are up to date.";

interface DiskIpynbRead {
  bytes: number;
  text: string;
  ipynb?: any;
  // of the bytes read: what a conditional save then requires on disk
  sha256?: string;
}

// What a notebook last saw on disk: the sha256 of its bytes, or no file.
type IpynbDiskState =
  | { sha256: string; absent?: undefined }
  | { absent: true; sha256?: undefined };

// What reloading an empty file gives.
const EMPTY_IPYNB = { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 };

// "a (copy).ipynb" ... "a (copy 20).ipynb"
const MAX_IPYNB_COPY_NAMES = 20;

// The choices when the file changed on disk since this notebook loaded or
// saved it (IpynbSaveConflict).
export type IpynbSaveConflictChoice =
  | "overwrite"
  | "reload"
  | "cancel"
  | "copy";

function normalizePortableIpynbForComparison(ipynb: any): any {
  if (ipynb == null) return ipynb;
  const normalized = JSON.parse(JSON.stringify(ipynb));
  for (const cell of normalized.cells ?? []) {
    if (cell?.cell_type !== "markdown" || cell.attachments == null) continue;
    const entries = cell.metadata?.cocalc?.blob_attachments?.entries;
    if (entries == null || typeof entries !== "object") continue;
    const wasArray = Array.isArray(cell.source);
    const source = wasArray ? cell.source.join("") : `${cell.source ?? ""}`;
    let complete = true;
    const rewritten = source.replace(
      /attachment:([^\s"'<>()[\]]+)/gi,
      (original, encodedName) => {
        let name: string;
        try {
          name = decodeURIComponent(encodedName);
        } catch {
          complete = false;
          return original;
        }
        const entry = entries[name];
        const variant = entry?.variants?.[entry?.primary_mime];
        if (typeof variant?.url !== "string") {
          complete = false;
          return original;
        }
        return variant.url;
      },
    );
    if (!complete) continue;
    cell.source = wasArray ? splitSourceLines(rewritten) : rewritten;
    delete cell.attachments;
  }
  return normalized;
}

// local cache: map project_id (string) -> kernels (immutable)
let jupyter_kernels = Map<string, Kernels>();

export class JupyterActions extends JupyterActions0 {
  private widget_relay?: WidgetRelay;
  public nbgrader_actions: NBGraderActions;
  private cursor_manager: CursorManager;
  private account_change_editor_settings: any;
  private update_keyboard_shortcuts: any;
  public syncdbPath: string;
  public liveRunPath: string;
  private lastCursorMoveTime: number = 0;
  public jupyterEditorActions?;
  private hasUnsavedChanges: boolean = false;
  private saveIpynbInFlight?: Promise<void>;
  private saveIpynbRequested: boolean = false;
  private optimisticFastOpenToken: number = 0;
  private optimisticFastOpenApplied: boolean = false;
  // Settles once the open has chosen between the stored (RTC) notebook and
  // the .ipynb file and applied it (or the editor closed): until then an
  // empty notebook may just not have been loaded yet. A failing load from
  // disk is retried and keeps it pending, since a later successful load
  // replaces every cell.
  private initialSourceDone = false;
  private resolveInitialSource: () => void = () => {};
  private initialSourceSettled: Promise<void> = new Promise((resolve) => {
    this.resolveInitialSource = () => {
      this.initialSourceDone = true;
      resolve();
    };
  });
  private settleInitialSource = (): void => {
    this.resolveInitialSource();
    if (!this.isClosed() && !this.store?.get("initial_source_settled")) {
      this.setState({ initial_source_settled: true });
      // Editing waited for the loaded notebook (sync_read_only).
      if (this.syncdb != null) this.sync_read_only();
    }
  };

  // Until the initial source has settled, what the notebook shows may be the
  // read-only preview of the file (startOptimisticIpynbFastOpen), or nothing
  // loaded yet.  Typing into it then stored only the typed cell, which became
  // the whole notebook (a customer report), so the notebook stays
  // read-only until the file has been loaded or the live notebook chosen.
  override sync_read_only = (): void => {
    if (this._state == "closed") return;
    const read_only =
      !this.store?.get("initial_source_settled") ||
      !!this.syncdb?.is_read_only?.();
    if (this.store?.get("read_only") !== read_only) {
      this.setState({ read_only });
      this.set_cm_options();
    }
  };
  private openInitStartedAt?: number;
  private openInitMarks: Record<string, number> = {};
  private openInitSummaryLogged = false;
  private openInitFirstVisibleLogged = false;
  private openUxTrace?: UxLatencyTrace;
  private openUxIncompleteTimer?: ReturnType<typeof setTimeout>;
  private openUxDocumentReady = false;
  private openUxSyncReady = false;
  private runDebugCounter: number = 0;
  private runDebugMode: "off" | "on" | "json" | undefined;
  private workspaceRecordsChange?: EventListener;
  private unsubscribeAppearance?: () => void;
  private liveRunSub?: any;
  private liveRunStore?: JupyterLiveRunStore;
  private liveRunContexts = new globalThis.Map<string, LiveRunRenderContext>();
  private liveRunSeenSeq = new globalThis.Map<string, number>();
  private liveRunBatchOrder = new globalThis.Map<
    string,
    RunBatchOrderState<JupyterLiveRunBatch>
  >();
  private liveRunReplayPending = false;
  private liveRunReplayBuffer: JupyterLiveRunBatch[] = [];
  private liveRunGapRepairs = new globalThis.Map<
    string,
    {
      timeout?: ReturnType<typeof setTimeout>;
      startedAtMs: number;
      nextExpectedSeq: number;
      attempts: number;
    }
  >();
  private ignoredLiveRunIds = new globalThis.Map<string, number>();
  // Runs that this tab started, while it gets their output directly.
  private localRunIds = new globalThis.Set<string>();
  private liveRunCompletionReplayIds = new globalThis.Map<string, number>();
  // Cells of local runs that lost their connection, until the run's end is seen.
  private liveRunCompletionReplayCells = new globalThis.Map<string, string[]>();
  private liveRunMissingSince = new globalThis.Map<string, number>();
  private liveRunOrphanKernelCheckAt = 0;
  private liveRunReplayPoll?: ReturnType<typeof setInterval>;
  private kernelStatusRefreshTimeout?: ReturnType<typeof setTimeout>;
  private completedLiveRunIds = new globalThis.Map<string, number>();
  private reconnectResource?: RegisteredReconnectResource;
  private projectStore?: any;
  private lastRuntimeRecoveryId?: string;
  private handleSyncdbDisconnected = () => {
    this.reconnectResource?.requestReconnect({
      reason: "jupyter_syncdb_disconnected",
    });
  };
  private reconcileRunCellOverlay = (
    id: string,
    newCell?: Map<string, any>,
  ) => {
    const overlays = this.store?.get("runCellOverlays") as
      | Map<string, Map<string, any>>
      | undefined;
    const overlay = overlays?.get(id);
    if (newCell == null) {
      this.clearRunCellOverlay(id);
      return;
    }
    if (
      overlay != null &&
      doesPersistentCellSatisfyRunCellOverlay(newCell, overlay)
    ) {
      this.clearRunCellOverlay(id);
    }
  };

  private setRunCellOverlay = (
    id: string,
    patch: {
      output?: any;
      exec_count?: number | null;
      state?: string | null;
      start?: number | null;
      end?: number | null;
    },
  ): boolean => {
    if (!id || this.isClosed()) {
      return false;
    }
    if (this.store.getIn(["cells", id]) == null) {
      return false;
    }
    let nextPatch: Map<string, any> = Map();
    if (Object.prototype.hasOwnProperty.call(patch, "output")) {
      nextPatch = nextPatch.set(
        "output",
        patch.output == null ? null : fromJS(patch.output),
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "exec_count") &&
      patch.exec_count != null
    ) {
      nextPatch = nextPatch.set("exec_count", patch.exec_count);
    }
    for (const key of ["state", "start", "end"] as const) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        nextPatch = nextPatch.set(key, patch[key]);
      }
    }
    if (nextPatch.size === 0) {
      return false;
    }
    const overlays =
      (this.store.get("runCellOverlays") as Map<string, Map<string, any>>) ??
      Map<string, Map<string, any>>();
    const current = overlays.get(id) ?? Map<string, any>();
    const updated = current.merge(nextPatch) as Map<string, any>;
    if (updated.equals(current)) {
      return false;
    }
    this.store.setState({ runCellOverlays: overlays.set(id, updated) });
    return true;
  };

  private clearRunCellOverlay = (id: string) => {
    const overlays =
      (this.store?.get("runCellOverlays") as Map<string, Map<string, any>>) ??
      Map<string, Map<string, any>>();
    if (!id || !overlays.has(id)) {
      return;
    }
    this.store.setState({ runCellOverlays: overlays.delete(id) });
  };

  private clearAllRunCellOverlays = () => {
    const overlays =
      (this.store?.get("runCellOverlays") as Map<string, Map<string, any>>) ??
      Map<string, Map<string, any>>();
    if (overlays.size === 0) {
      return;
    }
    this.store.setState({ runCellOverlays: Map() });
  };

  private scheduleKernelStatusRefresh = (delayMs: number = 150): void => {
    if (this.isClosed() || this.kernelStatusRefreshTimeout != null) {
      return;
    }
    this.kernelStatusRefreshTimeout = setTimeout(() => {
      this.kernelStatusRefreshTimeout = undefined;
      void this.refreshKernelStatus().catch((err) => {
        if (!this.isClosed()) {
          console.warn("failed to refresh kernel status after live run", err);
        }
      });
    }, delayMs);
  };

  private markKernelBusyForLocalRun = (runId: string): void => {
    if (this.isClosed()) {
      return;
    }
    this.runDebug("kernel.status.local_busy", {
      runId,
      backend_state: this.get_runtime_setting("backend_state"),
      kernel_state: this.get_runtime_setting("kernel_state"),
    });
    this.set_runtime_settings({
      backend_state: "running",
      kernel_state: "busy",
    });
  };

  private resolveRunDebugMode = (): "off" | "on" | "json" => {
    try {
      const value = get_local_storage("jupyter_run_debug");
      if (value === "json") {
        return "json";
      }
      if (value === "1" || value === "true") {
        return "on";
      }
      if (typeof window !== "undefined") {
        const q = new URLSearchParams(window.location.search).get(
          "jupyter_run_debug",
        );
        if (q === "json") {
          return "json";
        }
        if (q === "1" || q === "true") {
          return "on";
        }
      }
    } catch {
      // ignore logging configuration errors
    }
    return "off";
  };

  private getRunDebugMode = (): "off" | "on" | "json" => {
    if (this.runDebugMode == null) {
      this.runDebugMode = this.resolveRunDebugMode();
    }
    return this.runDebugMode;
  };

  private runDebug = (
    event: string,
    data: Record<string, any> | (() => Record<string, any>) = {},
  ): void => {
    const mode = this.getRunDebugMode();
    if (mode === "off") {
      return;
    }
    const extra = typeof data === "function" ? data() : data;
    const pendingSize = this.store?.get("pendingCells")?.size ?? 0;
    const payload = {
      t: new Date().toISOString(),
      perfNow:
        typeof performance !== "undefined" ? performance.now() : undefined,
      path: this.path,
      runningNow: this.runningNow,
      runQueue: this.getRunQueueLength(),
      pendingSize,
      syncdbState: this.syncdb?.get_state?.(),
      readOnly: this.store?.get?.("read_only") ?? undefined,
      ...extra,
    };
    if (mode === "json") {
      console.log(`[jupyter-run-debug] ${event} ${JSON.stringify(payload)}`);
      return;
    }
    console.log(`[jupyter-run-debug] ${event}`, payload);
  };

  private getRunQueueLength = (): number => {
    return Array.isArray(this.runQueue) ? this.runQueue.length : 0;
  };

  private getMutableRunQueue = (): any[] => {
    if (!Array.isArray(this.runQueue)) {
      this.runQueue = [];
    }
    return this.runQueue;
  };

  private summarizeMesg = (mesg: any) => {
    const content = mesg?.content;
    return {
      id: mesg?.id,
      msg_type: mesg?.msg_type,
      done: !!mesg?.done,
      more_output: !!mesg?.more_output,
      execution_state: content?.execution_state,
      name: content?.name,
      text_len: typeof content?.text === "string" ? content.text.length : 0,
      data_types:
        content?.data != null && typeof content.data === "object"
          ? Object.keys(content.data)
          : undefined,
    };
  };

  private summarizePatch = (patch: any) => {
    if (patch == null) {
      return { hasPatch: false };
    }
    if (typeof patch === "string") {
      return { hasPatch: true, patchType: "string", patchLen: patch.length };
    }
    if (Array.isArray(patch)) {
      return { hasPatch: true, patchType: "array", patchLen: patch.length };
    }
    return {
      hasPatch: true,
      patchType: typeof patch,
      keys:
        typeof patch === "object" && patch != null
          ? Object.keys(patch).slice(0, 8)
          : undefined,
    };
  };

  public noteOpenInitStart = (
    data: Record<string, any> & { project_id?: string } = {},
  ): void => {
    if (this.openInitStartedAt == null) {
      this.openInitStartedAt = Date.now();
      this.openInitMarks = { open_start: 0 };
      this.openInitSummaryLogged = false;
      this.openInitFirstVisibleLogged = false;
      this.openUxTrace = new UxLatencyTrace({
        event_type: "jupyter_open",
        // create_jupyter_actions starts this trace before _init assigns the
        // inherited project_id field.
        project_id: data.project_id ?? this.project_id,
        source: "editor_actions_init",
        surface_visible: true,
        stale_after_ms: JUPYTER_OPEN_INCOMPLETE_AFTER_MS,
        sample_successes: true,
      });
      this.openUxIncompleteTimer = setTimeout(() => {
        this.recordJupyterOpenIncomplete("endpoint_timeout");
      }, JUPYTER_OPEN_INCOMPLETE_AFTER_MS);
      (this.openUxIncompleteTimer as any).unref?.();
    }
    this.runDebug("open.init.start", data);
  };

  public noteOpenInitPhase = (
    phase: string,
    data: Record<string, any> = {},
  ): void => {
    if (this.openInitStartedAt == null) {
      this.noteOpenInitStart();
    }
    const elapsedMs = Math.max(
      0,
      Date.now() - (this.openInitStartedAt as number),
    );
    this.openInitMarks[phase] = elapsedMs;
    this.openUxTrace?.markAt(phase, elapsedMs, {
      source: typeof data.source === "string" ? data.source : undefined,
      mode: typeof data.mode === "string" ? data.mode : undefined,
      reason: typeof data.reason === "string" ? data.reason : undefined,
    });
    if (phase === "optimistic_ready" || phase === "initial_load_done") {
      this.recordJupyterDocumentReady(phase);
    } else if (phase === "initial_load_skipped") {
      this.recordJupyterDocumentReady("rtc");
    } else if (phase === "sync_ready") {
      this.openUxSyncReady = true;
      this.openUxTrace?.record("jupyter_sync_ready_v2", {
        path_ext: filename_extension(this.path ?? ""),
        editor: "jupyter",
        segment: this.optimisticFastOpenApplied ? "optimistic" : "syncdb",
        surface_visible: true,
      });
      this.maybeFinishJupyterOpenTrace();
    }
    this.runDebug(`open.${phase}`, {
      elapsedMs,
      ...data,
    });
  };

  private recordJupyterDocumentReady = (source: string): void => {
    if (this.openUxDocumentReady) return;
    this.openUxDocumentReady = true;
    this.openUxTrace?.record("jupyter_document_ready_v2", {
      path_ext: filename_extension(this.path ?? ""),
      editor: "jupyter",
      segment: source,
      surface_visible: true,
      details: {
        optimistic: this.optimisticFastOpenApplied,
      },
    });
    this.maybeFinishJupyterOpenTrace();
  };

  private maybeFinishJupyterOpenTrace = (): void => {
    if (!this.openUxDocumentReady || !this.openUxSyncReady) return;
    if (this.openUxIncompleteTimer != null) {
      clearTimeout(this.openUxIncompleteTimer);
      this.openUxIncompleteTimer = undefined;
    }
  };

  private recordJupyterOpenIncomplete = (reason: string): void => {
    if (this.openUxTrace == null) return;
    if (this.openUxDocumentReady && this.openUxSyncReady) return;
    this.openUxTrace.record("jupyter_open_incomplete_v2", {
      path_ext: filename_extension(this.path ?? ""),
      editor: "jupyter",
      surface_visible: true,
      details: {
        reason,
        document_ready: this.openUxDocumentReady,
        sync_ready: this.openUxSyncReady,
      },
    });
    if (this.openUxIncompleteTimer != null) {
      clearTimeout(this.openUxIncompleteTimer);
      this.openUxIncompleteTimer = undefined;
    }
  };

  private handleSyncdbOpenPhase = (payload: {
    phase?: string;
    elapsed_ms?: number;
    [key: string]: any;
  }): void => {
    const phase =
      typeof payload?.phase === "string" && payload.phase.length > 0
        ? payload.phase
        : undefined;
    if (phase == null) {
      return;
    }
    mark_file_open_v2_phase(this.project_id, this.path, `syncdoc.${phase}`, {
      syncdoc_elapsed_ms: Number.isFinite(Number(payload.elapsed_ms))
        ? Number(payload.elapsed_ms)
        : undefined,
      attempt: Number.isFinite(Number(payload.attempt))
        ? Number(payload.attempt)
        : undefined,
      error_code:
        typeof payload.error_code === "string"
          ? payload.error_code.slice(0, 80)
          : undefined,
      error_name:
        typeof payload.error_name === "string"
          ? payload.error_name.slice(0, 80)
          : undefined,
      prevalidated:
        typeof payload.prevalidated === "boolean"
          ? payload.prevalidated
          : undefined,
      string_id_provided:
        typeof payload.string_id_provided === "boolean"
          ? payload.string_id_provided
          : undefined,
    });
    this.runDebug("open.syncdoc_phase", payload);
    this.noteOpenInitPhase(`syncdoc.${phase}`, payload);
  };

  private maybeLogOpenInitSummary = (reason: string): void => {
    if (this.openInitSummaryLogged || this.openInitStartedAt == null) {
      return;
    }
    this.openInitSummaryLogged = true;
    this.runDebug("open.summary", {
      reason,
      marks: { ...this.openInitMarks },
      totalMs: Math.max(0, Date.now() - this.openInitStartedAt),
    });
  };

  private maybeLogFirstVisibleCell = (source: string): void => {
    if (this.openInitFirstVisibleLogged) {
      return;
    }
    const cellCount =
      this.store?.get("cell_list")?.size ??
      (this.syncdb?.get_one?.({ type: "cell" }) != null ? 1 : 0);
    if (!cellCount) {
      return;
    }
    this.openInitFirstVisibleLogged = true;
    this.noteOpenInitPhase("first_cell_visible", {
      source,
      cellCount,
    });
    this.maybeLogOpenInitSummary(`first_cell_visible:${source}`);
    afterNextPaint(() => {
      this.openUxTrace?.record("jupyter_first_cell_visible_v2", {
        path_ext: filename_extension(this.path ?? ""),
        editor: "jupyter",
        segment: source,
        surface_visible: true,
        details: {
          paint_observer: "state_update_next_animation_frame",
        },
      });
    });
  };

  private rememberIgnoredLiveRunId = (runId: string) => {
    if (this.isClosed()) {
      return;
    }
    this.ignoredLiveRunIds ??= new globalThis.Map<string, number>();
    this.ignoredLiveRunIds.set(runId, Date.now() + 30_000);
  };

  private forgetIgnoredLiveRunId = (runId: string) => {
    this.ignoredLiveRunIds?.delete(runId);
  };

  private requireLiveRunCompletionReplay = (
    runId: string,
    cellIds: string[] = [],
  ) => {
    this.liveRunCompletionReplayIds.set(
      runId,
      Date.now() + LIVE_RUN_COMPLETION_REPLAY_GRACE_MS,
    );
    this.liveRunCompletionReplayCells.set(runId, cellIds);
  };

  private needsLiveRunCompletionReplay = (runId: string): boolean => {
    const until = this.liveRunCompletionReplayIds.get(runId);
    if (until == null) {
      return false;
    }
    if (until < Date.now()) {
      this.liveRunCompletionReplayIds.delete(runId);
      return false;
    }
    return true;
  };

  private shouldIgnoreLiveRunId = (runId: string): boolean => {
    this.ignoredLiveRunIds ??= new globalThis.Map<string, number>();
    const until = this.ignoredLiveRunIds.get(runId);
    if (until == null) {
      return false;
    }
    if (until < Date.now()) {
      this.ignoredLiveRunIds.delete(runId);
      return false;
    }
    return true;
  };

  private rememberCompletedLiveRunId = (runId: string) => {
    this.liveRunCompletionReplayIds.delete(runId);
    this.liveRunCompletionReplayCells.delete(runId);
    this.liveRunMissingSince.delete(runId);
    this.completedLiveRunIds ??= new globalThis.Map<string, number>();
    this.completedLiveRunIds.set(runId, Date.now() + 30_000);
  };

  private hasCompletedLiveRunId = (runId: string): boolean => {
    this.completedLiveRunIds ??= new globalThis.Map<string, number>();
    const until = this.completedLiveRunIds.get(runId);
    if (until == null) {
      return false;
    }
    if (until < Date.now()) {
      this.completedLiveRunIds.delete(runId);
      return false;
    }
    return true;
  };

  private getLiveRunStore = async (): Promise<JupyterLiveRunStore> => {
    if (this.liveRunStore == null || this.liveRunStore.isClosed?.()) {
      this.liveRunStore = await openJupyterLiveRunStore({
        client: webapp_client.conat_client,
        project_id: this.project_id,
        path: this.liveRunPath,
      });
    }
    return this.liveRunStore;
  };

  private forgetClosedLiveRunStore = (err: unknown): boolean => {
    if (`${err}` !== "Error: closed") {
      return false;
    }
    if (this.liveRunStore?.isClosed?.() !== false) {
      this.liveRunStore = undefined;
    }
    return true;
  };

  private clearLiveRunGapRepair = (runId: string) => {
    const state = this.liveRunGapRepairs.get(runId);
    if (state?.timeout != null) {
      clearTimeout(state.timeout);
    }
    this.liveRunGapRepairs.delete(runId);
  };

  private scheduleLiveRunGapRepair = (
    runId: string,
    nextExpectedSeq: number,
    delayMs: number = 200,
  ) => {
    if (
      !runId ||
      this.isClosed() ||
      this.hasCompletedLiveRunId(runId) ||
      this.shouldIgnoreLiveRunId(runId)
    ) {
      this.clearLiveRunGapRepair(runId);
      return;
    }
    let state = this.liveRunGapRepairs.get(runId);
    if (state == null || state.nextExpectedSeq !== nextExpectedSeq) {
      if (state?.timeout != null) {
        clearTimeout(state.timeout);
      }
      state = {
        startedAtMs: Date.now(),
        nextExpectedSeq,
        attempts: 0,
      };
      this.liveRunGapRepairs.set(runId, state);
    }
    if (state.timeout != null) {
      return;
    }
    state.timeout = setTimeout(() => {
      const current = this.liveRunGapRepairs.get(runId);
      if (current != null) {
        current.timeout = undefined;
      }
      void this.repairLiveRunGap(runId).catch((err) => {
        if (!this.isClosed()) {
          console.warn("failed to repair jupyter live run gap", err);
        }
      });
    }, delayMs);
  };

  private repairLiveRunGap = async (runId: string): Promise<void> => {
    if (
      this.isClosed() ||
      this.hasCompletedLiveRunId(runId) ||
      this.shouldIgnoreLiveRunId(runId)
    ) {
      this.clearLiveRunGapRepair(runId);
      return;
    }
    const order = this.liveRunBatchOrder.get(runId);
    if (order == null || order.pending.size === 0) {
      this.clearLiveRunGapRepair(runId);
      return;
    }
    const liveRunStore = await this.getLiveRunStore();
    if (this.isClosed()) {
      return;
    }
    let snapshot: JupyterLiveRunSnapshot | undefined;
    try {
      snapshot = getJupyterLiveRun(liveRunStore, runId);
    } catch (err) {
      if (this.forgetClosedLiveRunStore(err)) {
        return;
      }
      throw err;
    }
    if (
      snapshot?.path === this.liveRunPath &&
      Array.isArray(snapshot?.batches)
    ) {
      if (this.usePersistentIfOutputDropped(snapshot)) {
        return;
      }
      const batches = [...snapshot.batches].sort(
        (a, b) =>
          Number.parseInt(`${a.seq ?? 0}`, 10) -
          Number.parseInt(`${b.seq ?? 0}`, 10),
      );
      this.runDebug("liveRun.gap.repair.snapshot", {
        runId,
        batches: batches.length,
        done: snapshot.done === true,
        nextExpectedSeq: order.nextSeq,
        pending: order.pending.size,
      });
      for (const batch of batches) {
        this.processSharedLiveRunBatch(batch, "replay");
      }
    }
    const nextOrder = this.liveRunBatchOrder.get(runId);
    if (
      nextOrder == null ||
      nextOrder.pending.size === 0 ||
      !this.liveRunContexts.has(runId)
    ) {
      this.clearLiveRunGapRepair(runId);
      if (snapshot?.done === true) {
        this.scheduleKernelStatusRefresh();
      }
      return;
    }
    const state = this.liveRunGapRepairs.get(runId);
    if (snapshot?.done === true) {
      this.runDebug("liveRun.gap.repair.force_persistent", {
        runId,
        nextExpectedSeq: nextOrder.nextSeq,
        pending: nextOrder.pending.size,
      });
      this.closeLiveRunContext(runId, "run_done", {
        preferPersistent: true,
        refreshKernelStatus: true,
      });
      this.clearLiveRunGapRepair(runId);
      return;
    }
    if (state != null) {
      state.attempts += 1;
      const gapAgeMs = Math.max(0, Date.now() - state.startedAtMs);
      if (gapAgeMs >= 1500) {
        await this.refreshKernelStatus().catch(() => {});
        const backendState = this.get_runtime_setting("backend_state");
        const kernelState = this.get_runtime_setting("kernel_state");
        if (backendState !== "running" || kernelState === "idle") {
          this.runDebug("liveRun.gap.repair.idle_force_persistent", {
            runId,
            gapAgeMs,
            backendState,
            kernelState,
            nextExpectedSeq: nextOrder.nextSeq,
            pending: nextOrder.pending.size,
          });
          this.closeLiveRunContext(runId, "stream_end", {
            preferPersistent: true,
            refreshKernelStatus: false,
          });
          this.clearLiveRunGapRepair(runId);
          return;
        }
      }
    }
    this.scheduleLiveRunGapRepair(runId, nextOrder.nextSeq, 250);
  };

  // The project doesn't keep all output of a very long run for replay. If some
  // that this tab doesn't have is gone, then show what the project saves in the
  // notebook, instead of waiting for it or leaving it out.
  private usePersistentIfOutputDropped = (
    snapshot: JupyterLiveRunSnapshot,
  ): boolean => {
    const { run_id: runId, first_seq } = snapshot;
    const nextSeq = this.liveRunBatchOrder.get(runId)?.nextSeq ?? 1;
    if (first_seq == null || first_seq <= nextSeq) {
      return false;
    }
    this.runDebug("liveRun.replay.dropped", { runId, first_seq, nextSeq });
    if (this.localRunIds.has(runId)) {
      this.liveRunBatchOrder.delete(runId);
      this.rememberIgnoredLiveRunId(runId);
      return true;
    }
    const cellIds = [...(this.liveRunCompletionReplayCells.get(runId) ?? [])];
    this.closeLiveRunContext(runId, "stream_end", {
      preferPersistent: true,
      refreshKernelStatus: true,
    });
    for (const id of cellIds) {
      this.clearRunCellOverlay(id);
    }
    // (also if there was no context)
    this.liveRunBatchOrder.delete(runId);
    this.rememberCompletedLiveRunId(runId);
    return true;
  };

  private closeLiveRunContext = (
    runId: string,
    reason: "cell_done" | "run_done" | "stream_end",
    opts: { preferPersistent?: boolean; refreshKernelStatus?: boolean } = {},
  ) => {
    this.liveRunCompletionReplayIds.delete(runId);
    const ctx = this.liveRunContexts.get(runId);
    if (ctx == null) {
      this.clearLiveRunGapRepair(runId);
      if (opts.refreshKernelStatus) {
        this.scheduleKernelStatusRefresh();
      }
      return;
    }
    const cellIds = Array.from(ctx.cellIds);
    for (const id of Array.from(ctx.handlers.keys())) {
      ctx.finalizeHandler(id, reason);
    }
    if (opts.preferPersistent) {
      for (const id of cellIds) {
        this.clearRunCellOverlay(id);
      }
    }
    this.rememberCompletedLiveRunId(runId);
    this.liveRunContexts.delete(runId);
    this.liveRunSeenSeq.delete(runId);
    this.liveRunBatchOrder.delete(runId);
    this.clearLiveRunGapRepair(runId);
    if (opts.refreshKernelStatus) {
      this.scheduleKernelStatusRefresh();
    }
  };

  private getLiveRunBatchOrder = (
    runId: string,
  ): RunBatchOrderState<JupyterLiveRunBatch> => {
    this.liveRunBatchOrder ??= new globalThis.Map<
      string,
      RunBatchOrderState<JupyterLiveRunBatch>
    >();
    let state = this.liveRunBatchOrder.get(runId);
    if (state == null) {
      state = createRunBatchOrderState<JupyterLiveRunBatch>();
      this.liveRunBatchOrder.set(runId, state);
    }
    return state;
  };

  private createLiveRunContext = (
    runId: string,
    opts: { persistFinal: boolean; source: "local" | "remote" },
  ): LiveRunRenderContext => {
    const handlers = new globalThis.Map<string, OutputHandler>();
    const cellIds = new Set<string>();
    const finalizedCells = new Set<string>();
    const getHandlerForId = (id: string): OutputHandler => {
      const existing = handlers.get(id);
      if (existing != null) {
        return existing;
      }
      cellIds.add(id);
      if (opts.source === "remote") {
        this.reset_more_output(id);
      }
      this.clearRunCellOverlay(id);
      let cell = this.store.getIn(["cells", id])?.toJS();
      if (cell == null) {
        cell = { id };
      }
      const created = this.getOutputHandler(cell, runId, {
        persistFinal: opts.persistFinal,
      });
      handlers.set(id, created);
      this.runDebug("liveRun.handler.open", {
        runId,
        id,
        source: opts.source,
        persistFinal: opts.persistFinal,
      });
      return created;
    };
    const finalizeHandler = (
      id: string,
      reason: "cell_done" | "run_done" | "stream_end",
      alreadyDone = false,
    ) => {
      finalizedCells.add(id);
      const existing = handlers.get(id);
      if (existing == null) {
        return;
      }
      handlers.delete(id);
      if (!alreadyDone) {
        existing.done();
      }
      this.runDebug("liveRun.handler.finalize", {
        runId,
        id,
        reason,
        source: opts.source,
        remainingHandlers: handlers.size,
      });
    };
    return {
      handlers,
      cellIds,
      finalizedCells,
      getHandlerForId,
      finalizeHandler,
    };
  };

  private processOrderedSharedLiveRunBatch = (
    batch: JupyterLiveRunBatch,
    source: "live" | "replay" | "buffered-live" = "live",
  ): void => {
    if (this.isClosed()) {
      return;
    }
    if (batch?.path !== this.liveRunPath) {
      return;
    }
    const runId = `${batch?.run_id ?? ""}`.trim();
    if (!runId || this.shouldIgnoreLiveRunId(runId)) {
      return;
    }
    const batchId = `${batch?.id ?? ""}`.trim();
    const batchSeq = parseRunBatchSeq(batch);
    if (batchSeq != null) {
      this.liveRunSeenSeq.set(runId, batchSeq);
    }
    const mesgs = Array.isArray(batch?.mesgs) ? batch.mesgs : [];
    if (mesgs.length == 0) {
      return;
    }
    this.runDebug("liveRun.batch.process", {
      runId,
      source,
      batchId,
      seq: batchSeq,
      mesgs: mesgs.length,
      firstMesg: this.summarizeMesg(mesgs[0]),
    });
    let ctx = this.liveRunContexts.get(runId);
    if (ctx == null) {
      ctx = this.createLiveRunContext(runId, {
        persistFinal: false,
        source: "remote",
      });
      this.liveRunContexts.set(runId, ctx);
    }
    let sawRunDone = false;
    for (const mesg of mesgs) {
      const decision = classifyRunStreamMessage({
        message: mesg,
        activeRunId: runId,
        finalizedCells: ctx.finalizedCells,
      });
      if (
        decision.kind == "drop_stale_run_id" ||
        decision.kind == "drop_missing_id" ||
        decision.kind == "drop_after_finalize"
      ) {
        continue;
      }
      if (decision.kind == "lifecycle") {
        if (decision.lifecycle == "run_start") {
          continue;
        }
        if (decision.lifecycle == "run_done") {
          sawRunDone = true;
          continue;
        }
        if (decision.id == null) {
          continue;
        }
        const handler = ctx.getHandlerForId(decision.id);
        handler.process(mesg);
        if (decision.lifecycle == "cell_done") {
          ctx.finalizeHandler(decision.id, "cell_done", true);
        }
        continue;
      }
      const handler = ctx.getHandlerForId(decision.id);
      handler.process(mesg);
    }
    if (sawRunDone) {
      this.closeLiveRunContext(runId, "run_done", {
        refreshKernelStatus: true,
      });
    }
  };

  private processSharedLiveRunBatch = (
    batch: JupyterLiveRunBatch,
    source: "live" | "replay" | "buffered-live" = "live",
  ): void => {
    if (this.isClosed()) {
      return;
    }
    if (batch?.path !== this.liveRunPath) {
      return;
    }
    const runId = `${batch?.run_id ?? ""}`.trim();
    if (!runId || this.shouldIgnoreLiveRunId(runId)) {
      return;
    }
    if (this.hasCompletedLiveRunId(runId)) {
      return;
    }
    const batchId = `${batch?.id ?? ""}`.trim();
    const batchSeq = parseRunBatchSeq(batch);
    const order = this.getLiveRunBatchOrder(runId);
    const gapDetected = hasRunBatchGap(order, batch);
    const ready = enqueueRunBatch(order, batch);
    if (ready.length === 0) {
      if (gapDetected || order.pending.size > 0) {
        this.runDebug("liveRun.batch.buffer.waiting_for_gap", {
          runId,
          source,
          batchId,
          seq: batchSeq,
          nextExpectedSeq: order.nextSeq,
          pending: order.pending.size,
        });
        this.scheduleLiveRunGapRepair(runId, order.nextSeq);
      }
      return;
    }
    for (const nextBatch of ready) {
      this.processOrderedSharedLiveRunBatch(nextBatch, source);
    }
    if (order.pending.size === 0) {
      this.clearLiveRunGapRepair(runId);
      return;
    }
    this.scheduleLiveRunGapRepair(runId, order.nextSeq);
  };

  private replaySharedLiveRuns = async (): Promise<void> => {
    if (this.isClosed()) {
      return;
    }
    const liveRunStore = await this.getLiveRunStore();
    if (this.isClosed()) {
      return;
    }
    const staleSnapshotKeys = new Set<string>();
    let liveRunSnapshots: JupyterLiveRunSnapshot[];
    try {
      liveRunSnapshots = jupyterLiveRuns(liveRunStore.getAll());
    } catch (err) {
      if (this.forgetClosedLiveRunStore(err)) {
        return;
      }
      throw err;
    }
    const snapshots0 = liveRunSnapshots.filter((snapshot) => {
      const runId = `${snapshot?.run_id ?? ""}`.trim();
      const needsCompletionReplay =
        runId !== "" &&
        (this.needsLiveRunCompletionReplay(runId) ||
          this.liveRunBatchOrder.has(runId) ||
          this.liveRunContexts.has(runId));
      return (
        snapshot?.path === this.liveRunPath &&
        !this.hasCompletedLiveRunId(runId) &&
        typeof snapshot?.run_id === "string" &&
        Array.isArray(snapshot?.batches) &&
        shouldReplayLiveRunSnapshot({
          done: snapshot?.done,
          needsCompletionReplay,
        })
      );
    });
    const oldActiveSnapshots = snapshots0.filter(
      (snapshot) =>
        snapshot.done !== true &&
        Date.now() - (snapshot.updated_at_ms ?? 0) >=
          STALE_LIVE_RUN_IDLE_CHECK_MS,
    );
    if (oldActiveSnapshots.length > 0) {
      await this.refreshKernelStatus().catch(() => {});
      const backendState = this.get_runtime_setting("backend_state");
      const kernelState = this.get_runtime_setting("kernel_state");
      if (backendState !== "running" || kernelState === "idle") {
        for (const snapshot of oldActiveSnapshots) {
          // (the project deletes the rest of it when a next run starts)
          staleSnapshotKeys.add(
            jupyterLiveRunKey({
              path: this.liveRunPath,
              run_id: snapshot.run_id,
            }),
          );
        }
      }
    }
    for (const key of staleSnapshotKeys) {
      try {
        liveRunStore.delete(key);
      } catch (err) {
        if (this.forgetClosedLiveRunStore(err)) {
          return;
        }
        throw err;
      }
    }
    const snapshots = snapshots0
      .filter(
        (snapshot) =>
          !staleSnapshotKeys.has(
            jupyterLiveRunKey({
              path: this.liveRunPath,
              run_id: snapshot.run_id,
            }),
          ),
      )
      .sort((a, b) => a.updated_at_ms - b.updated_at_ms);
    for (const snapshot of snapshots) {
      if (this.usePersistentIfOutputDropped(snapshot)) {
        continue;
      }
      const batches = [...snapshot.batches].sort(
        (a, b) =>
          Number.parseInt(`${a.seq ?? 0}`, 10) -
          Number.parseInt(`${b.seq ?? 0}`, 10),
      );
      this.runDebug("liveRun.replay.snapshot", {
        runId: snapshot.run_id,
        batches: batches.length,
        updatedAt: snapshot.updated_at_ms,
      });
      for (const batch of batches) {
        this.processSharedLiveRunBatch(batch, "replay");
      }
    }
    if (
      staleSnapshotKeys.size > 0 &&
      !this.hasLocalRunInProgress() &&
      !snapshots.some((snapshot) => snapshot.done !== true)
    ) {
      this.clearStaleActiveRuntimeCellState();
    }
    const present = new Set<string>();
    for (const snapshot of liveRunSnapshots) {
      if (
        snapshot?.path === this.liveRunPath &&
        typeof snapshot?.run_id === "string" &&
        !staleSnapshotKeys.has(
          jupyterLiveRunKey({
            path: this.liveRunPath,
            run_id: snapshot.run_id,
          }),
        )
      ) {
        present.add(snapshot.run_id);
      }
    }
    await this.abandonOrphanedLiveRuns(present);
  };

  // A run this tab is waiting on whose snapshot is gone from the live-run
  // store (e.g., a host restart wiped the store, or it was deleted as stale)
  // will never report its end here.  Once the kernel is not running anything,
  // give it up, so its cells stop showing as running.
  private abandonOrphanedLiveRuns = async (
    present: Set<string>,
  ): Promise<void> => {
    const waiting = this.liveRunsAwaitingEnd();
    for (const runId of Array.from(this.liveRunMissingSince.keys())) {
      if (!waiting.has(runId) || present.has(runId)) {
        this.liveRunMissingSince.delete(runId);
      }
    }
    const now = Date.now();
    // run id -> when it was first seen missing
    const orphans = new globalThis.Map<string, number>();
    for (const runId of waiting) {
      if (present.has(runId)) {
        continue;
      }
      const since = this.liveRunMissingSince.get(runId);
      if (since == null) {
        this.liveRunMissingSince.set(runId, now);
      } else if (now - since >= LIVE_RUN_ORPHAN_GRACE_MS) {
        orphans.set(runId, since);
      }
    }
    if (
      orphans.size === 0 ||
      now - this.liveRunOrphanKernelCheckAt < LIVE_RUN_ORPHAN_KERNEL_CHECK_MS
    ) {
      return;
    }
    this.liveRunOrphanKernelCheckAt = now;
    await this.refreshKernelStatus().catch(() => {});
    if (this.isClosed()) {
      return;
    }
    const backendState = this.get_runtime_setting("backend_state");
    const kernelState = this.get_runtime_setting("kernel_state");
    if (backendState === "running" && kernelState !== "idle") {
      return;
    }
    // Replay polls are not serialized: while this one waited, a snapshot may
    // have shown up (and a newer poll noticed it).  Only abandon a run that is
    // still waiting, still missing from the store, and still missing since
    // the same time.
    let current: Record<string, JupyterLiveRunSnapshot>;
    try {
      current = (await this.getLiveRunStore()).getAll();
    } catch (err) {
      if (this.forgetClosedLiveRunStore(err)) {
        return;
      }
      throw err;
    }
    if (this.isClosed()) {
      return;
    }
    const stillWaiting = this.liveRunsAwaitingEnd();
    const abandonedCells = new Set<string>();
    for (const [runId, since] of orphans) {
      const key = jupyterLiveRunKey({ path: this.liveRunPath, run_id: runId });
      if (
        current[key] != null ||
        !stillWaiting.has(runId) ||
        this.liveRunMissingSince.get(runId) !== since
      ) {
        continue;
      }
      const cellIds = [
        ...(this.liveRunCompletionReplayCells.get(runId) ?? []),
        ...(this.liveRunContexts.get(runId)?.cellIds ?? []),
      ];
      this.runDebug("liveRun.orphan.abandon", {
        runId,
        cells: cellIds.length,
        backendState,
        kernelState,
      });
      this.closeLiveRunContext(runId, "stream_end", {
        preferPersistent: true,
      });
      for (const id of cellIds) {
        this.clearRunCellOverlay(id);
        abandonedCells.add(id);
      }
      this.rememberCompletedLiveRunId(runId);
    }
    if (abandonedCells.size === 0) {
      return;
    }
    // The run's output handlers also wrote its busy state into the cells
    // themselves, and the shared runtime state may still say so too.
    if (!this.hasLocalRunInProgress()) {
      this.clearStaleActiveRuntimeCellState();
    }
    for (const id of abandonedCells) {
      const state = this.store?.getIn(["cells", id, "state"]);
      if (state === "start" || state === "run" || state === "busy") {
        this.set_local_runtime_cell_state(id, { state: "done" });
      }
    }
  };

  private liveRunsAwaitingEnd = (): Set<string> =>
    new Set<string>([
      ...this.liveRunContexts.keys(),
      ...this.liveRunCompletionReplayCells.keys(),
    ]);

  private ensureLiveRunSubscription = async (): Promise<void> => {
    if (this.liveRunSub != null || this.isClosed()) {
      return;
    }
    const subject = jupyterLiveRunSubject({
      project_id: this.project_id,
      path: this.liveRunPath,
    });
    const client = await webapp_client.conat_client.projectConat({
      project_id: this.project_id,
      caller: "JupyterActions.ensureLiveRunSubscription",
    });
    const sub = await client.subscribe(subject);
    if (this.isClosed()) {
      sub.close();
      return;
    }
    this.liveRunSub = sub;
    this.liveRunReplayPending = true;
    this.liveRunReplayBuffer = [];
    (async () => {
      for await (const mesg of sub) {
        if (this.isClosed() || this.liveRunSub !== sub) {
          break;
        }
        const batch = mesg.data as JupyterLiveRunBatch;
        if (this.liveRunReplayPending) {
          this.runDebug("liveRun.batch.buffer", {
            runId: batch?.run_id,
            batchId: batch?.id,
            seq: batch?.seq,
            mesgs: (batch?.mesgs ?? []).length,
          });
          this.liveRunReplayBuffer.push(batch);
          continue;
        }
        this.processSharedLiveRunBatch(batch, "live");
      }
    })().catch((err) => {
      if (!this.isClosed()) {
        console.warn("failed to consume jupyter live run stream", err);
      }
    });
    try {
      await this.replaySharedLiveRuns();
    } catch (err) {
      if (!this.isClosed()) {
        console.warn("failed to replay jupyter live runs", err);
      }
    } finally {
      // close() deletes non-function fields via misc.close(this). A replay can
      // finish afterward, so only the subscription that still owns this
      // actions instance may flush its buffered messages.
      if (this.isClosed() || this.liveRunSub !== sub) {
        return;
      }
      this.liveRunReplayPending = false;
      const buffered = this.liveRunReplayBuffer;
      this.liveRunReplayBuffer = [];
      this.runDebug("liveRun.batch.buffer.flush", {
        count: buffered.length,
      });
      for (const batch of buffered) {
        this.processSharedLiveRunBatch(batch, "buffered-live");
      }
    }
    this.ensureLiveRunReplayPolling();
  };

  private ensureLiveRunReplayPolling = (): void => {
    if (this.liveRunReplayPoll != null || this.isClosed()) {
      return;
    }
    this.liveRunReplayPoll = setInterval(() => {
      if (this.isClosed() || this.liveRunReplayPending) {
        return;
      }
      void this.replaySharedLiveRuns().catch((err) => {
        if (!this.isClosed()) {
          console.warn("failed to poll jupyter live runs", err);
        }
      });
    }, 500);
  };

  private startOptimisticIpynbFastOpen = (): void => {
    if (!this.path?.toLowerCase().endsWith(".ipynb")) return;
    if (this.syncdb?.isReady?.()) return;
    const projectActions = this.redux?.getProjectActions?.(this.project_id);
    const fs = projectActions?.fs?.();
    if (typeof fs?.readFile !== "function") return;

    const token = ++this.optimisticFastOpenToken;
    void (async () => {
      let importer: IPynbImporter | undefined;
      try {
        const raw = await fs.readFile(this.path, "utf8");
        if (this.isClosed() || token !== this.optimisticFastOpenToken) {
          return;
        }
        if (this.syncdb?.isReady?.()) return;
        const content =
          typeof raw === "string"
            ? raw
            : ((raw as any)?.toString?.("utf8") ?? `${raw ?? ""}`);
        const ipynb = JSON.parse(content);

        importer = new IPynbImporter();
        importer.import({
          ipynb,
          new_id: this.new_id.bind(this),
          existing_ids: this.store.get_cell_ids_list?.() ?? [],
        });
        const importedCells = importer.cells() ?? {};
        let cells = Map<string, Map<string, any>>();
        for (const id in importedCells) {
          cells = cells.set(id, fromJS(importedCells[id]));
        }
        const cell_list = cell_utils.sorted_cell_list(cells);
        const kernel = importer.kernel();
        const metadata = importer.metadata();

        if (this.isClosed() || token !== this.optimisticFastOpenToken) {
          return;
        }
        if (this.syncdb?.isReady?.()) return;

        const state: any = {
          cells,
          cell_list,
          read_only: true,
        };
        if (kernel != null) {
          state.kernel = kernel;
          state.kernel_info = this.store.get_kernel_info(kernel);
        }
        if (metadata != null) {
          state.metadata = fromJS(metadata);
        }
        this.setState(state);
        // JupyterEditor renders a loading spinner until cm_options exists.
        // During optimistic open, initialize cm options immediately so cells
        // become visible before syncdb reaches ready.
        this.set_cm_options();
        // Frame-tree wrappers gate rendering on editor_actions.is_loaded.
        // For notebooks, lift that gate as soon as optimistic preview data is ready.
        this.jupyterEditorActions?.setState?.({ is_loaded: true });
        this.store.emit("cell-list-recompute");
        this.optimisticFastOpenApplied = true;
        this.noteOpenInitPhase("optimistic_ready", {
          bytes: content.length,
          cells: cell_list.size,
        });
        this.maybeLogFirstVisibleCell("optimistic");

        mark_open_phase(this.project_id, this.path, "optimistic_ready", {
          bytes: content.length,
          cells: cell_list.size,
        });
        projectActions?.log_opened_time(this.path);
      } catch {
        // If optimistic parsing fails, fallback to normal syncdb initialization.
      } finally {
        importer?.close();
      }
    })();
  };

  protected init2(): void {
    if (this.isClosed() || this.syncdb == null || this.store == null) {
      return;
    }
    this.noteOpenInitPhase("init2.start");
    this.initReconnectResource();
    this.initProjectRuntimeWatcher();
    this.syncdbPath = syncdbPath(this.path);
    this.liveRunPath = canonicalJupyterLiveRunPath(this.path);
    this.setState({
      toolbar: !this.get_local_storage("hide_toolbar"),
      cell_toolbar: this.get_local_storage("cell_toolbar"),
    });

    this.initUsageInfo();

    const do_set = () => {
      if (this.syncdb == null || this._state === "closed") return;
      const has_uncommitted_changes = this.syncdb.has_uncommitted_changes();
      const has_unsaved_changes =
        has_uncommitted_changes || this.hasUnsavedChanges;
      this.setState({ has_unsaved_changes, has_uncommitted_changes });
      this.store.emit("has-unsaved-changes", has_unsaved_changes);
      if (has_uncommitted_changes) {
        this.syncdb.save(); // save them.
      }
    };
    const f = () => {
      do_set();
      return setTimeout(do_set, 2000);
    };
    this.set_save_status = debounce(f, 1000, { leading: true, trailing: true });
    this.syncdb.on("metadata-change", this.set_save_status);
    this.syncdb.on("connected", this.set_save_status);
    this.syncdb.on("has-uncommitted-changes", this.set_save_status);
    this.syncdb.on("disconnected", this.handleSyncdbDisconnected);
    this.syncdb.on("open-phase", this.handleSyncdbOpenPhase);
    // a reset or unloadable edit history (bounded history plan H1b-3)
    attachHistoryResetHandlers({
      project_id: this.project_id,
      path: this.path,
      syncdb: this.syncdb,
      redux: this.redux,
      isClosed: () => this.is_closed(),
    });

    // Also maintain read_only state.
    this.syncdb.on("metadata-change", this.sync_read_only);
    this.syncdb.on("connected", this.sync_read_only);
    this.store.on("cell_change", this.reconcileRunCellOverlay);

    // first update
    this.syncdb.once("change", () => {
      this.updateContentsNow();
      this.updateRunProgress();
      this.ensurePositionsAreUnique();
    });

    this.syncdb.on("change", () => {
      // And activity indicator
      this.activity();
      // Update table of contents -- this is debounced
      this.update_contents();
      // run progress
      this.updateRunProgress();
      this.hasUnsavedChanges = true;
    });

    this.fetch_jupyter_kernels();

    // nbgrader support
    this.nbgrader_actions = new NBGraderActions(this, this.redux);

    const handleSyncdbReady = () => {
      this.noteOpenInitPhase("sync_ready", {
        source: "syncdb",
      });
      mark_open_phase(this.project_id, this.path, "sync_ready", {
        source: "syncdb",
      });
      if (this.optimisticFastOpenApplied) {
        this.optimisticFastOpenApplied = false;
        mark_open_phase(this.project_id, this.path, "handoff_done", {
          source: "syncdb",
        });
      }
      this.sync_read_only();
      const ipywidgets_state = this.syncdb.ipywidgets_state;
      if (ipywidgets_state == null) {
        throw Error(
          "bug -- ipywidgets_state must be defined (browser-actions)",
        );
      }
      const rtcLastChangedMsAtReady = this.getRtcLastChangedMs();

      // Start watch/bootstrap decision before local user heartbeat writes a
      // metadata-only patch, which would otherwise make RTC appear spuriously
      // "newer than disk" at open time.
      this.watchIpynb(rtcLastChangedMsAtReady).finally(
        this.settleInitialSource,
      );
      void this.ensureLiveRunSubscription();

      this.set_runtime_user_state({ id: 0, time: Date.now() });

      // If using nbgrader ensure document is fully updated.
      if (this.store.get("cell_toolbar") == "create_assignment") {
        // We only do this for notebooks where the toolbar is open, not for *any* old
        // random notebook.  It would be dumb to run this always (e.g., for a 1000
        // cell notebook that has nothing to do with nbgrader).
        this.nbgrader_actions.update_metadata();
      }
      this.refreshKernelStatus();
    };

    this.startOptimisticIpynbFastOpen();

    if (this.syncdb.isReady()) {
      handleSyncdbReady();
    } else {
      this.syncdb.once("ready", handleSyncdbReady);
    }

    this.initOpenLog();

    // project doesn't care about cursors, but browser clients do:
    this.syncdb.on("cursor_activity", this.syncdb_cursor_activity);
    this.cursor_manager = new CursorManager();

    if (window != null && (window as any).$ != null) {
      // frontend browser client with jQuery
      this.set_jupyter_kernels(); // must be after setting project_id above.

      // set codemirror editor options whenever account editor_settings change.
      this.initAccountSettingsWatcher();
      this.unsubscribeAppearance?.();
      let appearance = getBrowserAppearanceStore().getSnapshot().resolved;
      this.unsubscribeAppearance = getBrowserAppearanceStore().subscribe(() => {
        const next = getBrowserAppearanceStore().getSnapshot().resolved;
        if (next === appearance || this.isClosed()) return;
        appearance = next;
        this.set_cm_options();
      });
      this.workspaceRecordsChange = ((event: Event) => {
        const detail = (
          event as CustomEvent<{
            project_id?: string;
          }>
        ).detail;
        if (`${detail?.project_id ?? ""}` !== this.project_id) {
          return;
        }
        this.set_cm_options();
      }) as EventListener;
      window.addEventListener(
        WORKSPACE_RECORDS_EVENT,
        this.workspaceRecordsChange,
      );
    }
  }

  private initAccountSettingsWatcher(): void {
    if (this.isClosed()) {
      return;
    }
    const accountStore = this.redux?.getStore?.("account") as any;
    if (accountStore == null) {
      return;
    }
    this.account_change = this.account_change.bind(this);
    this.account_change_editor_settings = subscribeAccountSettingsStore(
      accountStore,
      this.account_change,
    );
  }

  initOpenLog = () => {
    // Put an entry in the project log once the jupyter notebook gets opened and
    // shows cells.
    const reportOpened = () => {
      if (this._state == "closed") {
        return;
      }
      if (this.syncdb.get_one({ type: "cell" }) != null) {
        this.maybeLogFirstVisibleCell("syncdb");
        this.redux
          ?.getProjectActions(this.project_id)
          .log_opened_time(this.path);
        this.syncdb.removeListener("change", reportOpened);
      }
    };
    this.syncdb.on("change", reportOpened);
  };

  initUsageInfo = async () => {
    while (this._state != "closed") {
      try {
        const client = await webapp_client.conat_client.projectConat({
          project_id: this.project_id,
          caller: "JupyterActions.initUsageInfo",
        });
        const kernel_usage = await getUsageInfo({
          project_id: this.project_id,
          path: this.path,
          client,
        });
        if (this._state == ("closed" as any)) return;
        this.setState({ kernel_usage });
      } catch {
        // console.log(`WARNING: getUsageInfo -- ${err}`);
      }
      // Backend actually updates state every 2 seconds, but the
      // main cost is network traffic.
      await delay(3500);
    }
  };

  private async api_call_formatter(
    str: string,
    config: FormatterConfig,
    timeout_ms?: number,
  ): Promise<string | undefined> {
    if (this._state === "closed") {
      throw Error("closed -- api_call_formatter");
    }
    const api = await webapp_client.project_client.api(this.project_id);
    return await api.formatter_string(str, config, timeout_ms);
  }

  // throws an error if anything goes wrong. the error
  // has a formatInput attribute with the input that was
  // sent to the formatter.
  private async format_cell(id: string): Promise<void> {
    const cell = this.store.getIn(["cells", id]);
    if (cell == null) {
      throw new Error(`no cell with id ${id}`);
    }
    let code: string = cell.get("input", "").trim();
    let config: FormatterConfig;
    const cell_type: string = cell.get("cell_type", "code");
    switch (cell_type) {
      case "code":
        const syntax: Syntax | undefined = this.store.get_kernel_syntax();
        if (syntax == null) {
          return; // no-op on these.
        }
        config = { syntax: syntax };
        break;
      case "markdown":
        config = { syntax: "markdown" };
        break;
      default:
        // no-op -- do not format unknown cells
        return;
    }
    //  console.log("FMT", cell_type, options, code);
    let resp: string | undefined;
    code = parsing.process_magics(code, config.syntax, "escape");
    try {
      resp = await this.api_call_formatter(code, config);
    } catch (err) {
      try {
        err.formatInput = code;
      } catch (_err) {
        // it's possible that err = 'timeout', which is a string, and then the above fails.
        // to see this, disconnect your laptop from the internet then try to format a cell.
      }
      throw err;
    }
    resp = parsing.process_magics(resp, config.syntax, "unescape");
    if (resp == null) return; // make everyone happy …
    // We additionally trim the output, because formatting code introduces
    // a trailing newline
    this.set_cell_input(id, JupyterActions.trim_code(resp), false);
  }

  private static trim_code(str: string): string {
    str = str.trim();
    if (str.length > 0 && str.slice(-1) == "\n") {
      return str.slice(0, -2);
    }
    return str;
  }

  // this just throws an exception if the formatting fails
  public async format_cells(
    cell_ids: string[],
    sync: boolean = true,
  ): Promise<void> {
    const jobs: string[] = cell_ids.filter((id) =>
      this.store.is_cell_editable(id),
    );

    // TODO: This is badly implemented in terms of performance.
    // Imagine a notebook
    // with hundreds of cells... this would involves hundreds of distinct
    // calls to the backend to run yapf (say) repeatedly.  It would be
    // absolutely horrendous!  Instead, it should just all be done as
    // one single call (in a single string), and parsed.  Gees.
    await awaiting.map(jobs, 4, this.format_cell.bind(this));

    if (sync) {
      this._sync();
    }
  }

  public async format_all_cells(sync: boolean = true): Promise<void> {
    await this.format_cells(this.store.get_cell_ids_list(), sync);
  }

  // Widgets render in opaque frames (widgets/frame/), which talk only to
  // this notebook's relay.  Created when the first widget is shown.
  widgetRelay = (): WidgetRelay | undefined => {
    if (this.isClosed()) return;
    if (this.widget_relay == null) {
      const ipywidgets_state = this.syncdb?.ipywidgets_state;
      if (
        ipywidgets_state == null ||
        ipywidgets_state.get_state() == "closed"
      ) {
        return;
      }
      this.widget_relay = new WidgetRelay(
        ipywidgets_state,
        this.sendCommMessageToKernel,
        // Only a user who can write the notebook changes widget state or
        // messages the kernel.
        () => !this.store?.get("read_only"),
      );
    }
    return this.widget_relay;
  };

  public async close(): Promise<void> {
    try {
      if (this.isClosed()) return;
      this.widget_relay?.close();
      this.widget_relay = undefined;
      this.exportStartup?.abort();
      this.exportStartup = undefined;
      this.recordJupyterOpenIncomplete("editor_closed");
      this.settleInitialSource();
      this.unsubscribeAppearance?.();
      this.unsubscribeAppearance = undefined;
      this.reconnectResource?.close();
      this.reconnectResource = undefined;
      this.projectStore?.removeListener?.(
        PROJECT_RUNTIME_RECOVERY_EVENT,
        this.handleProjectRuntimeChange,
      );
      this.projectStore = undefined;
      this.syncdb?.removeListener?.(
        "disconnected",
        this.handleSyncdbDisconnected,
      );
      if (window != null && this.workspaceRecordsChange != null) {
        window.removeEventListener(
          WORKSPACE_RECORDS_EVENT,
          this.workspaceRecordsChange,
        );
      }
      this.liveRunSub?.close?.();
      this.liveRunSub = undefined;
      if (this.liveRunReplayPoll != null) {
        clearInterval(this.liveRunReplayPoll);
        this.liveRunReplayPoll = undefined;
      }
      if (this.kernelStatusRefreshTimeout != null) {
        clearTimeout(this.kernelStatusRefreshTimeout);
        this.kernelStatusRefreshTimeout = undefined;
      }
      this.liveRunStore?.close?.();
      this.liveRunStore = undefined;
      this.liveRunContexts.clear();
      this.liveRunSeenSeq.clear();
      this.liveRunBatchOrder.clear();
      this.liveRunReplayPending = false;
      this.liveRunReplayBuffer = [];
      for (const state of this.liveRunGapRepairs.values()) {
        if (state.timeout != null) {
          clearTimeout(state.timeout);
        }
      }
      this.liveRunGapRepairs.clear();
      this.ignoredLiveRunIds.clear();
      this.completedLiveRunIds.clear();
      this.liveRunCompletionReplayIds.clear();
      this.liveRunCompletionReplayCells.clear();
      this.liveRunMissingSince.clear();
      this.clearAllRunCellOverlays();
      this.jupyterClient?.close();
      this.jupyterClient = undefined;
      super.close();
    } catch {}
  }

  private activity(): void {
    if (this._state === "closed") return;
    this.redux.getProjectActions(this.project_id).flag_file_activity(this.path);
  }

  private initReconnectResource(): void {
    if (this.reconnectResource != null) {
      return;
    }
    this.reconnectResource =
      webapp_client.conat_client.registerReconnectResource({
        project_id: this.project_id,
        canReconnect: () => !this.isClosed() && this.syncdb != null,
        isConnected: () => this.isSyncdbLiveConnected(),
        priority: () => "foreground",
        reconnect: async () => {
          if (typeof this.syncdb.wait_until_live_connected === "function") {
            await this.syncdb.wait_until_live_connected();
          }
          await this.wait_until_ready();
          if (this.isClosed()) {
            throw Error("jupyter_closed");
          }
        },
      });
  }

  private initProjectRuntimeWatcher(): void {
    const projectStore = this.redux.getProjectStore?.(this.project_id) as any;
    if (projectStore == null) {
      return;
    }
    this.projectStore = projectStore;
    const notice = projectStore.get?.("runtime_recovery_notice");
    const noticeId = notice?.get?.("id");
    if (typeof noticeId === "string") {
      this.lastRuntimeRecoveryId = noticeId;
    }
    this.handleProjectRuntimeChange =
      this.handleProjectRuntimeChange.bind(this);
    projectStore.on?.(
      PROJECT_RUNTIME_RECOVERY_EVENT,
      this.handleProjectRuntimeChange,
    );
  }

  private handleProjectRuntimeChange(notice: RuntimeRecoveryNotice): void {
    if (
      this.isClosed() ||
      (notice.reason !== "project_runtime_changed" &&
        notice.reason !== "project_runtime_lost") ||
      notice.id === this.lastRuntimeRecoveryId
    ) {
      return;
    }
    this.lastRuntimeRecoveryId = notice.id;
    this.closeJupyterClient(notice.reason);
    const current = this.currentRun;
    if (current != null && (!current.sent || current.run.signal.aborted)) {
      // A run that isn't sent yet, e.g. as it waits for the project to start, and
      // what is queued behind it are not lost; nor is what was queued after the
      // run that is lost was cancelled.
      this.clearCellRunStateKeepingRuns();
      return;
    }
    this.clearRunQueue();
    this.runningNow = false;
    this.clear_all_cell_run_state();
  }

  private isSyncdbLiveConnected(): boolean {
    if (this.syncdb == null) {
      return false;
    }
    if (typeof this.syncdb.is_live_connected === "function") {
      return this.syncdb.is_live_connected();
    }
    return this.syncdb.get_state() === "ready";
  }

  focus = (wait?: any) => {
    this.deprecated("focus", wait);
  };

  blur = (wait?: any) => {
    this.deprecated("blur", wait);
  };

  blur_lock = () => {
    //this.deprecated("blur_lock");
  };

  focus_unlock = () => {
    // this.deprecated("focus_unlock");
  };

  protected close_client_only(): void {
    this.redux
      ?.getStore("account")
      ?.removeListener("change", this.account_change);
    this.syncdb?.removeListener("open-phase", this.handleSyncdbOpenPhase);
    this.store?.removeListener("cell_change", this.reconcileRunCellOverlay);
    this.updateRunProgressSoon.cancel();
  }

  private syncdb_cursor_activity = (): void => {
    if (
      this.store == null ||
      this.syncdb == null ||
      this.cursor_manager == null
    ) {
      return;
    }
    const excludeSelf = this.redux
      .getStore("account")
      .getIn(["editor_settings", "show_my_other_cursors"])
      ? "heuristic"
      : "always";
    const cursors = this.syncdb.get_cursors({ excludeSelf });
    const cells = this.cursor_manager.process(this.store.get("cells"), cursors);
    if (cells != null) {
      this.setState({ cells });
    }
  };

  private account_change(state: Map<string, any>): void {
    // TODO: it might be better to implement redux
    // change listeners for particular keys.
    if (
      !state.get("editor_settings").equals(this.account_change_editor_settings)
    ) {
      const new_settings = state.get("editor_settings");
      if (
        this.account_change_editor_settings.get(
          "jupyter_keyboard_shortcuts",
        ) !== new_settings.get("jupyter_keyboard_shortcuts")
      ) {
        this.update_keyboard_shortcuts();
      }

      this.account_change_editor_settings = new_settings;
      this.set_cm_options();
    }
  }

  _keyboard_settings = () => {
    if (this.account_change_editor_settings == null) {
      console.warn("account settings not loaded"); // should not happen
      return;
    }
    const k = this.account_change_editor_settings.get(
      "jupyter_keyboard_shortcuts",
    );
    if (k != null) {
      return JSON.parse(k);
    } else {
      return {};
    }
  };

  show_find_and_replace = (): void => {
    this.blur_lock();
    this.setState({ find_and_replace: true });
  };

  close_find_and_replace = () => {
    this.setState({ find_and_replace: false });
    this.focus_unlock();
  };

  show_keyboard_shortcuts = (): void => {
    this.blur_lock();
    this.setState({ keyboard_shortcuts: { show: true } });
  };

  close_keyboard_shortcuts = () => {
    this.setState({ keyboard_shortcuts: undefined });
    this.focus_unlock();
  };

  add_keyboard_shortcut = (name: any, shortcut: any) => {
    const k = this._keyboard_settings();
    if (k == null) {
      return;
    }
    const v = k[name] != null ? k[name] : [];
    for (const x of v) {
      if (isEqual(x, shortcut)) {
        return;
      }
    }
    v.push(shortcut);
    k[name] = v;
    return this._set_keyboard_settings(k);
  };

  _set_keyboard_settings = (k: any) => {
    return (this.redux.getTable("account") as any).set({
      editor_settings: { jupyter_keyboard_shortcuts: JSON.stringify(k) },
    });
  };

  delete_keyboard_shortcut = (name: any, shortcut: any) => {
    const k = this._keyboard_settings();
    if (k == null) {
      return;
    }
    const v = k[name] != null ? k[name] : [];
    const w = (() => {
      const result: any = [];
      for (const x of v) {
        if (!isEqual(x, shortcut)) {
          result.push(x);
        }
      }
      return result;
    })();
    if (w.length === v.length) {
      // must be removing a default shortcut
      v.push(merge_copy(shortcut, { remove: true }));
    }
    k[name] = v;
    return this._set_keyboard_settings(k);
  };

  command = (name: any): void => {
    this.deprecated("command", name);
  };

  sendCommMessageToKernel = async ({
    msg_id,
    comm_id,
    target_name,
    data,
    buffers,
  }: {
    msg_id?: string;
    comm_id: string;
    target_name: string;
    data: unknown;
    buffers?: ArrayBuffer[] | ArrayBufferView[];
  }): Promise<string> => {
    if (!msg_id) {
      msg_id = uuid();
    }
    let buffers64;
    if (buffers != null) {
      buffers64 = buffers.map(bufferToBase64);
    } else {
      buffers64 = [];
    }
    const msg = {
      msg_id,
      target_name,
      comm_id,
      data,
      buffers64,
    };
    const api = await this.jupyterApi();
    await api.sendCommMessageToKernel({ path: this.path, msg });
    return msg_id;
  };

  // NOTE: someday move this to the frame-tree actions, since it would
  // be generically useful!
  // Display a confirmation dialog, then return the chosen option.
  public async confirm_dialog(
    confirm_dialog: ConfirmDialogOptions,
  ): Promise<string> {
    this.blur_lock();
    this.setState({ confirm_dialog });
    function dialog_is_closed(state): string | undefined {
      const c = state.get("confirm_dialog");
      if (c == null) {
        // deleting confirm_dialog prop is same as canceling.
        return "cancel";
      } else {
        return c.get("choice");
      }
    }
    try {
      return await callback2(this.store.wait, {
        until: dialog_is_closed,
        timeout: 0,
      });
    } catch (err) {
      console.warn("Jupyter modal dialog error -- ", err);
      return "cancel";
    } finally {
      this.focus_unlock();
    }
  }

  public close_confirm_dialog(choice?: string): void {
    if (choice === undefined) {
      this.setState({ confirm_dialog: undefined });
      return;
    }
    const confirm_dialog = this.store.get("confirm_dialog");
    if (confirm_dialog != null) {
      this.setState({
        confirm_dialog: confirm_dialog.set("choice", choice),
      });
    }
  }

  public async switch_to_classical_notebook(): Promise<void> {
    const choice = await this.confirm_dialog({
      title: "Switch to the Classical Notebook?",
      body:
        "If you are having trouble with the the CoCalc Jupyter Notebook, you can switch to the Classical Jupyter Notebook.   You can always switch back to the CoCalc Jupyter Notebook easily later from Jupyter or account settings (and please let us know what is missing so we can add it!).\n\n---\n\n**WARNING:** Multiple people simultaneously editing a notebook, with some using classical and some using the new mode, will NOT work!  Switching back and forth will likely also cause problems (use TimeTravel to recover).  *Please avoid using classical notebook mode if you possibly can!*\n\n[More info and the latest status...](" +
        JUPYTER_CLASSIC_MODERN +
        ")",
      choices: [
        { title: "Switch to Classical Notebook", style: "warning" },
        { title: "Continue using CoCalc Jupyter Notebook", default: true },
      ],
    });
    if (choice !== "Switch to Classical Notebook") {
      return;
    }
    (this.redux.getTable("account") as any).set({
      editor_settings: { jupyter_classic: true },
    });
    await this.save();
    this.file_action("reopen_file", this.store.get("path"));
  }

  public async confirm_close_and_halt(): Promise<void> {
    const intl = await getIntl();
    const cah = intl.formatMessage(jupyter.editor.close_and_halt_label);
    if (
      (await this.confirm_dialog({
        title: "Close this file and halt the kernel",
        body: intl.formatMessage(jupyter.editor.close_and_halt_body),
        choices: [
          { title: intl.formatMessage(labels.cancel) },
          {
            title: cah,
            style: "danger",
            default: true,
          },
        ],
      })) === cah
    ) {
      await this.close_and_halt();
    }
  }

  public async close_and_halt(): Promise<void> {
    // Display the main file listing page
    this.file_open();
    // Fully shutdown kernel, and save this file.
    await this.shutdown();
    // Close the file
    this.file_action("close_file");
  }

  public nbconvert_has_started(): boolean {
    const state = this.store.getIn(["nbconvert", "state"]);
    return state === "start" || state === "run";
  }

  private exportStartup?: AbortController;

  public cancel_nbconvert_startup(): void {
    // Only cancel initialization, never imply that a submitted conversion stops.
    if (this.exportStartup == null) return;
    this.exportStartup.abort();
    this.exportStartup = undefined;
    const previous = this.store.get("nbconvert");
    this.setState({
      nbconvert: previous.merge({
        state: "done",
        phase: "initialization",
        error: "Export startup cancelled. No conversion was requested.",
        time: Date.now(),
      }),
    });
  }

  public show_nbconvert_dialog(to: string): void {
    this.setState({ nbconvert_dialog: { to } });
  }

  public nbconvert(args: string[]): void {
    if (this.exportStartup != null || this.nbconvert_has_started()) {
      // can't run it while it is already running.
      throw Error("nbconvert is already running");
    }
    if (this.syncdb == null) {
      this.setState({
        nbconvert: fromJS({
          args,
          state: "done",
          phase: "initialization",
          time: Date.now(),
          error:
            "The notebook is not connected. Reopen it and retry the export. No conversion was requested.",
        }),
      });
      return;
    }

    if (args[1] == "cocalc-html" || args[1] == "cocalc-pdf") {
      this.nbconvertToHtml(args[1]);
      return;
    }

    const request = {
      args,
      state: "start",
      error: null,
    };
    // Show feedback immediately, but do not publish the request until the
    // project-side notebook controller exists to consume it.
    const controller = new AbortController();
    this.exportStartup = controller;
    this.setState({
      nbconvert: fromJS({ ...request, phase: "initialization" }),
    });
    void initializeExport(async () => {
      const api = await this.jupyterApi();
      if (!controller.signal.aborted) await api.start(this.syncdbPath);
    }, controller.signal).then(
      () => {
        if (!this.is_closed() && this.exportStartup === controller) {
          this.exportStartup = undefined;
          this.setState({ nbconvert: fromJS(request) });
          this.set_runtime_nbconvert(request);
        }
      },
      (err) => {
        if (!this.is_closed() && this.exportStartup === controller) {
          controller.abort();
          this.exportStartup = undefined;
          this.setState({
            nbconvert: fromJS({
              ...request,
              state: "done",
              phase: "initialization",
              error: String(err),
              time: Date.now(),
            }),
          });
        }
      },
    );
  }

  public show_about(): void {
    this.setState({ about: true });
  }

  public toggle_line_numbers(): void {
    this.set_line_numbers(!this.get_local_storage("line_numbers"));
  }

  public toggle_cell_line_numbers(id: string): void {
    if (this._state === "closed") return;
    const cells = this.store.get("cells");
    const cell = cells.get(id);
    if (cell == null) throw Error(`no cell with id ${id}`);
    const line_numbers: boolean = !!cell.get(
      "line_numbers",
      this.get_local_storage("line_numbers"),
    );
    this.setState({
      cells: cells.set(id, cell.set("line_numbers", !line_numbers)),
    });
  }

  hide(): void {
    this.deprecated("hide");
    // this.blur();
  }

  /** Restart the kernel, then run all cells: on the kernel and VM of now, unless
   * the user interrupts that or changes the kernel meanwhile. */
  restartThenRunAll = async (noHalt: boolean): Promise<void> => {
    this.cancelRuns();
    const run = this.intendRun();
    if (run == null) {
      this.sayNotRun(VMS_DISAGREE);
      return;
    }
    await this.restartKernel();
    if (this.isClosed()) return;
    const dropped = this.whyDropped(run);
    if (dropped != null) {
      this.sayNotRun(dropped);
      return;
    }
    await this.runCells(this.store.get_cell_list().toJS(), { noHalt }, run);
  };

  public async restart_and_run_all_no_halt(frame_actions?): Promise<void> {
    const intl = await getIntl();
    const rara = intl.formatMessage(
      jupyter.editor.restart_and_run_all_no_halt_label,
    );
    const choice = await this.confirm_dialog({
      title: intl.formatMessage(
        jupyter.editor.restart_and_run_all_no_halt_title,
      ),
      body: intl.formatMessage(jupyter.editor.restart_and_run_all_no_halt_body),
      choices: [
        { title: intl.formatMessage(labels.cancel) },
        {
          title: rara,
          style: "danger",
          default: true,
        },
      ],
    });
    if (choice === rara) {
      frame_actions?.set_all_md_cells_not_editing();
      await this.restartThenRunAll(true);
    }
  }

  public async restart_and_run_all(frame_actions?): Promise<void> {
    const intl = await getIntl();
    const STOP = intl.formatMessage(jupyter.editor.restart_and_run_all_stop);
    const NOSTOP = intl.formatMessage(
      jupyter.editor.restart_and_run_all_nostop,
    );
    const choice = await this.confirm_dialog({
      title: intl.formatMessage(jupyter.editor.restart_and_run_all_title),
      body: intl.formatMessage(jupyter.editor.restart_and_run_all_body),
      choices: [
        { title: intl.formatMessage(labels.cancel) },
        {
          title: STOP,
          style: "danger",
          default: true,
        },
        {
          title: NOSTOP,
          style: "danger",
        },
      ],
    });
    if (choice === STOP) {
      frame_actions?.set_all_md_cells_not_editing();
      await this.restartThenRunAll(false);
    }
    if (choice === NOSTOP) {
      frame_actions?.set_all_md_cells_not_editing();
      await this.restartThenRunAll(true);
    }
  }

  public async restart_clear_all_output(): Promise<void> {
    const choice = await this.confirm_dialog({
      title: "Restart kernel and clear all output?",
      body: "Do you want to restart the kernel and clear all output?  All variables and outputs will be lost, though most past output is always available in TimeTravel.",
      choices: [
        { title: "Continue running" },
        {
          title: "Restart and clear all outputs",
          style: "danger",
          default: true,
        },
      ],
    });
    if (choice === "Restart and clear all outputs") {
      this.restart();
      this.clear_all_outputs();
    }
  }

  public async confirm_restart(): Promise<void> {
    const intl = await getIntl();
    const restart = intl.formatMessage(jupyter.editor.confirm_restart_label);
    const choice = await this.confirm_dialog({
      title: intl.formatMessage(jupyter.editor.confirm_restart_title),
      body: intl.formatMessage(jupyter.editor.confirm_restart_body),
      choices: [
        {
          title: intl.formatMessage(
            jupyter.editor.confirm_restart_continue_label,
          ),
        },
        { title: restart, style: "danger", default: true },
      ],
    });
    if (choice === restart) {
      this.restart();
    }
  }

  public async confirm_halt_kernel(): Promise<void> {
    const intl = await getIntl();
    const halt = intl.formatMessage(jupyter.editor.confirm_halt_kernel_halt);
    const choice = await this.confirm_dialog({
      title: intl.formatMessage(jupyter.editor.confirm_halt_kernel_title),
      body: intl.formatMessage(jupyter.editor.confirm_halt_kernel_body),
      choices: [
        {
          title: intl.formatMessage(
            jupyter.editor.confirm_halt_kernel_continue,
          ),
        },
        { title: halt, style: "danger", default: true },
      ],
    });
    if (choice === halt) {
      this.halt();
    }
  }

  public async confirm_remove_kernel(): Promise<void> {
    const remove = "Remove & Halt";
    const choice = await this.confirm_dialog({
      title: "Remove kernel?",
      body: "You're about to remove the kernel from the notebook, which will also terminate it. All variable values will be lost. Afterwards, you have to select a kernel, in order to be able to run code again.",
      choices: [
        { title: "Continue running" },
        { title: remove, style: "danger", default: true },
      ],
    });
    if (choice === remove) {
      this.select_kernel(""); // this will also call this.halt()
    }
  }

  public cell_toolbar(name?: CellToolbarName): void {
    // Set which cell toolbar is visible.
    // At most one may be visible.
    // name=undefined to not show any.
    // When switching to the 'nbgrader' toolbar, the metadata is also updated.
    this.set_local_storage("cell_toolbar", name);
    if (name == "create_assignment") {
      this.nbgrader_actions.update_metadata();
    }
    this.setState({ cell_toolbar: name });
  }

  public custom_jupyter_kernel_docs(): void {
    openProjectDocs({
      projectId: this.project_id,
      slug: "jupyter/custom-kernels",
    });
  }

  /* Wait until the syncdb is ready, the initial load from the .ipynb file (if
     any) is done, and the cells are in the store. An empty notebook is ready
     with no cells: none is created until the user starts editing (see
     createFirstCell).

     If the current state is "closed" there is no way
     it'll ever be ready, so we throw an Error.
  */
  public async wait_until_ready(): Promise<void> {
    switch (this.syncdb.get_state()) {
      case "init":
        await once(this.syncdb, "ready");
        break;
      case "closed":
        throw Error("syncdb is closed so will never be ready");
    }
    await this.initialSourceSettled;
    if (this.isClosed()) {
      throw Error("jupyter actions closed so will never be ready");
    }
    while (
      (this.store.get("cell_list")?.size ?? 0) <= 0 &&
      this.syncdb.get_one({ type: "cell" }) != null
    ) {
      // wait for a change event:
      await once(this.store, "change");
    }
  }

  protected set_cm_options(): void {
    const mode = this.store.get_cm_mode();
    const account = this.redux.getStore("account");
    if (account == null) return;
    const immutable_editor_settings = account.get("editor_settings");
    if (immutable_editor_settings == null) return;
    const workspaceRecord = resolveRuntimeWorkspaceForPath(
      this.project_id,
      this.path,
    );
    const editor_settings = effectivePlainEditorSettings(
      immutable_editor_settings.toJS(),
      workspaceRecord,
      getBrowserAppearanceStore().getSnapshot().resolved,
    );
    const line_numbers =
      this.get_local_storage("line_numbers") ??
      immutable_editor_settings.get("jupyter_line_numbers") ??
      false;
    const read_only = this.store.get("read_only");
    const x = fromJS({
      options: cm_options(mode, editor_settings, line_numbers, read_only),
      markdown: cm_options(
        { name: "gfm2" },
        editor_settings,
        line_numbers,
        read_only,
      ),
    });

    if (!x.equals(this.store.get("cm_options"))) {
      // actually changed
      this.setState({ cm_options: x });
    }
  }

  toggle_toolbar() {
    return this.set_toolbar_state(!this.store.get("toolbar"));
  }

  public set_toolbar_state(toolbar: boolean): void {
    // true = visible
    this.setState({ toolbar });
    this.set_local_storage("hide_toolbar", !toolbar);
  }

  public toggle_header(): void {
    (this.redux.getActions("page") as any).toggle_fullscreen();
  }

  public set_header_state(visible: boolean): void {
    (this.redux.getActions("page") as any).set_fullscreen(
      visible ? "default" : undefined,
    );
  }

  get_local_storage(key: any) {
    const value = get_local_storage(this.name);
    if (value != null) {
      try {
        const x = typeof value === "string" ? from_json(value) : value;
        if (x != null) {
          return x[key];
        }
      } catch {
        // from_json might throw, hence the value is problematic and we delete it
        delete_local_storage(this.name);
      }
    }
  }

  set_line_numbers(show: boolean): void {
    this.set_local_storage("line_numbers", !!show);
    // unset the line_numbers property from all cells
    const cells = this.store
      .get("cells")
      .map((cell) => cell.delete("line_numbers"));
    if (!cells.equals(this.store.get("cells"))) {
      // actually changed
      this.setState({ cells });
    }
    // now cause cells to update
    this.set_cm_options();
  }

  set_local_storage(key, value) {
    if (localStorage == null) return;
    let current_str = get_local_storage(this.name);
    const current =
      current_str != null
        ? typeof current_str === "string"
          ? from_json(current_str)
          : current_str
        : {};
    if (value === null) {
      delete current[key];
    } else {
      current[key] = value;
    }
    set_local_storage(this.name, to_json(current));
  }

  private updateContentsNow = () => {
    if (this.isClosed()) return;
    const store = this.store;
    if (store == null) return;
    const cells = store.get("cells");
    if (cells == null) return;
    const cell_list = store.get("cell_list");
    if (cell_list == null) return;
    const contents = fromJS(parseHeadings(cells, cell_list));
    this.setState({ contents });
  };

  update_contents = debounce(() => {
    if (this.isClosed()) return;
    this.updateContentsNow();
  }, 2000);

  protected __syncdb_change_post_hook(_doInit: boolean) {
    if (this._state === "init") {
      this._state = "ready";
    }
    this.noteKernel();
    this.check_select_kernel();
  }

  // Runtime state changes on every state transition of every cell, so this is
  // debounced: updateRunProgress walks all cells.  maxWait matters -- during a
  // run-all of fast cells the transitions never pause for 500ms, so a
  // trailing-only debounce would not fire until the whole run finished.
  private updateRunProgressSoon = debounce(
    () => {
      if (this.isClosed()) {
        return;
      }
      this.updateRunProgress();
    },
    500,
    { maxWait: 1500 },
  );

  protected __runtime_state_change_post_hook(): void {
    this.updateRunProgressSoon();
  }

  waitUntilProjectIsRunning = reuseInFlight(async () => {
    if (this.isClosed()) return;
    const result = await ensureProjectRunningForJupyter({
      redux: this.redux,
      project_id: this.project_id,
      isClosed: () => this.isClosed(),
    });
    if (!this.isClosed() && !result.wasRunning) {
      this.closeJupyterClient("project_runtime_restarted");
    }
  });

  private getProjectRuntimeState(): string | undefined {
    if (this.isClosed()) {
      return;
    }
    if (lite) {
      return "running";
    }
    const projectsStore = this.redux?.getStore("projects") as any;
    return (
      projectsStore?.get_state?.(this.project_id) ??
      projectsStore
        ?.get?.("project_map")
        ?.getIn?.([this.project_id, "state", "state"])
    );
  }

  private shouldWaitForProjectForPassiveJupyterWork(): boolean {
    const state = this.getProjectRuntimeState();
    return state === "running" || state === "starting";
  }

  fetch_jupyter_kernels = async ({
    noCache,
    autostart = false,
  }: { noCache?: boolean; autostart?: boolean } = {}): Promise<void> => {
    if (this.isClosed()) return;
    if (autostart || this.shouldWaitForProjectForPassiveJupyterWork()) {
      try {
        await this.waitUntilProjectIsRunning();
      } catch (err) {
        if (
          getProjectStartPolicyBlockFromError(err) ||
          (!autostart && err instanceof ProjectNotRunningError)
        ) {
          return;
        }
        throw err;
      }
    } else {
      // Notebook open/toolbar rendering should not hide a cold project start.
      // Explicit actions such as Run Cell or Refresh Kernels opt into autostart.
      this.check_select_kernel();
      return;
    }
    if (this.isClosed()) return;

    let data;
    await until(
      async () => {
        if (this.isClosed()) return true;
        try {
          data = await getKernelSpec({
            project_id: this.project_id,
            noCache,
          });
          return true;
        } catch {
          return false;
        }
      },
      { min: 3000, max: 10000 },
    );
    if (this.isClosed()) return;

    // we filter kernels that are disabled for the cocalc notebook – motivated by a broken GAP kernel
    const kernels = fromJS(data ?? []).filter(
      (k) => !k.getIn(["metadata", "cocalc", "disabled"], false),
    );
    const store = this.store;
    if (store == null) return;
    const key: string = await store.jupyter_kernel_key();
    if (this.isClosed() || this.store !== store) return;
    jupyter_kernels = jupyter_kernels.set(key, kernels); // global
    this.setState({ kernels });
    // We must also update the kernel info (e.g., display name), now that we
    // know the kernels (e.g., maybe it changed or is now known but wasn't before).
    const kernel_info = store.get_kernel_info(store.get("kernel"));
    this.setState({ kernel_info });
    // e.g. "kernel_selection" is derived from "kernels"
    await this.update_select_kernel_data();
    this.check_select_kernel();
  };

  set_jupyter_kernels = async () => {
    if (this.store == null) return;
    const kernels = jupyter_kernels.get(await this.store.jupyter_kernel_key());
    if (kernels != null) {
      this.setState({ kernels });
    } else {
      await this.fetch_jupyter_kernels();
    }
    await this.update_select_kernel_data();
    this.check_select_kernel();
  };

  update_select_kernel_data = async (): Promise<void> => {
    if (this.store == null) return;
    const kernels = jupyter_kernels.get(await this.store.jupyter_kernel_key());
    if (kernels == null) {
      return;
    }
    const kernel_selection = this.store.get_kernel_selection(kernels);
    const [kernels_by_name, kernels_by_language] =
      get_kernels_by_name_or_language(kernels);
    const default_kernel = this.store.get_default_kernel();
    // do we have a similar kernel?
    let closestKernel: Kernel | undefined = undefined;
    const kernel = this.store.get("kernel");
    const kernel_info = this.store.get_kernel_info(kernel);
    // unknown kernel, we try to find a close match
    if (kernel_info == null && kernel != null && kernel !== "") {
      // kernel & kernels must be defined
      closestKernel = closest_kernel_match(kernel, kernels as any) as any;
      // TODO about that any above: closest_kernel_match should be moved here so it knows the typings
    }
    this.setState({
      kernel_selection,
      kernels_by_name,
      kernels_by_language,
      default_kernel,
      closestKernel,
    });
  };

  show_select_kernel = async (
    reason: show_kernel_selector_reasons,
  ): Promise<void> => {
    await this.update_select_kernel_data();
    // we might not have the "kernels" data yet (but we will, once fetching it is complete)
    // the select dialog will show a loading spinner
    this.setState({
      show_kernel_selector_reason: reason,
      show_kernel_selector: true,
    });
  };

  hide_select_kernel = (): void => {
    this.setState({
      show_kernel_selector_reason: undefined,
      show_kernel_selector: false,
    });
  };

  select_kernel = (kernel_name: string | null): void => {
    this.set_kernel(kernel_name);
    if (kernel_name != null && kernel_name !== "") {
      this.set_default_kernel(kernel_name);
    }
    this.focus(true);
    this.hide_select_kernel();
  };

  kernel_dont_ask_again = (dont_ask: boolean): void => {
    // why is "as any" necessary?
    const account_table = this.redux.getTable("account");
    account_table.set({
      editor_settings: { ask_jupyter_kernel: !dont_ask },
    });
  };

  private initKernel = (): void => {
    const store = this.store;
    if (store == null) {
      return;
    }
    if (store.get("kernel") == null) {
      // Creating a new notebook with no kernel set
      // we either let the user select a kernel, or use a stored one
      let using_default_kernel = false;

      const account_store = this.redux.getStore("account");
      const editor_settings = account_store?.get?.("editor_settings");
      if (
        editor_settings != null &&
        !editor_settings.get("ask_jupyter_kernel")
      ) {
        const default_kernel = editor_settings.getIn(["jupyter", "kernel"]);
        // TODO: check if kernel is actually known
        if (default_kernel != null) {
          this.set_kernel(default_kernel, { keepRuns: true });
          using_default_kernel = true;
        }
      }

      if (!using_default_kernel) {
        // otherwise we let the user choose a kernel
        this.show_select_kernel("bad kernel");
      }
      // we also finalize the kernel selection check, because it doesn't switch to true
      // if there is no kernel at all.
      this.setState({ check_select_kernel_init: true });
    } else {
      // Opening an existing notebook
      const default_kernel = store.get_default_kernel();
      if (default_kernel == null && store.get("kernel")) {
        // But user has no default kernel, since they never before explicitly set one.
        // So we set it.  This is so that a user's default
        // kernel is that of the first ipynb they
        // opened, which is very sensible in courses.
        this.set_default_kernel(store.get("kernel"));
      }
    }
  };

  // keepRuns: this isn't the user's choice of another kernel, but gives a
  // notebook without one its kernel; runs that wait for that go on.
  set_kernel = async (
    kernel: string | null,
    { keepRuns = false }: { keepRuns?: boolean } = {},
  ) => {
    const syncdb = this.syncdb;
    const store = this.store;
    if (this.isClosed() || syncdb == null || store == null) {
      return;
    }
    if (syncdb.get_state() != "ready") {
      console.warn("Jupyter syncdb not yet ready -- not setting kernel");
      return;
    }
    if (store.get("kernel") !== kernel) {
      this._set({
        type: "settings",
        kernel,
      });
      // clear error when changing the kernel
      this.set_error(null);
    }
    if (store.get("show_kernel_selector") || kernel === "") {
      this.hide_select_kernel();
    }
    if (!keepRuns) this.cancelRuns();
    try {
      if (kernel === "") {
        await this.haltKernel(); // user "detaches" kernel from notebook, we stop the kernel
      } else {
        await this.restartKernel();
      }
    } catch (err) {
      console.warn(err);
    }
  };

  show_history_viewer = (): void => {
    const project_actions = this.redux.getProjectActions(this.project_id);
    if (project_actions == null) return;
    project_actions.open_file({
      path: history_path(this.path),
      foreground: true,
    });
  };

  private check_select_kernel = (): void => {
    const kernel = this.store?.get("kernel");
    if (kernel == null) return;
    let unknown_kernel = false;
    if (kernel === "") {
      unknown_kernel = false; // it's the "no kernel" kernel
    } else if (this.store.get("kernels") != null) {
      unknown_kernel = this.store.get_kernel_info(kernel) == null;
    }

    // a kernel is set, but we don't know it
    if (unknown_kernel) {
      this.show_select_kernel("bad kernel");
    } else {
      // we got a kernel, close dialog if not requested by user
      if (
        this.store.get("show_kernel_selector") &&
        this.store.get("show_kernel_selector_reason") === "bad kernel"
      ) {
        this.hide_select_kernel();
      }
    }

    // also in the case when the kernel is "" we have to set this to true
    this.setState({ check_select_kernel_init: true });
  };

  save = async () => {
    await this.saveIpynb();
  };

  private getBase64Blobs = async (cells) => {
    const blobs: { [hash: string]: string } = {};
    const failed = new Set<string>();
    const t = new TextDecoder();
    for (const id in cells) {
      const cell = cells[id];
      if (!cell?.output) {
        continue;
      }
      for (const i in cell.output) {
        const mesg = cell.output[i];
        if (!mesg.data) {
          continue;
        }
        if (mesg.data.iframe) {
          const hash = mesg.data.iframe;
          if (failed.has(hash)) {
            continue;
          }
          if (blobs[hash] == null) {
            try {
              const ar = await this.asyncBlobStore.get(hash);
              blobs[hash] = t.decode(ar);
            } catch {
              failed.add(hash);
              continue;
            }
          }
          delete mesg.data["iframe"];
          if (blobs[hash]) {
            mesg.data["text/html"] = blobs[hash];
          }
        } else {
          for (const type of JUPYTER_MIMETYPES) {
            const hash = mesg.data[type];
            if (hash?.length != 40) {
              continue;
            }
            if (failed.has(hash)) {
              continue;
            }
            if (blobs[hash] == null) {
              try {
                const ar = await this.asyncBlobStore.get(hash);
                blobs[hash] = uint8ArrayToBase64(ar);
              } catch {
                failed.add(hash);
                continue;
              }
            }
            if (blobs[hash]) {
              mesg.data[type] = blobs[hash];
            }
          }
        }
      }
    }
  };

  private toExportInput = async () => {
    const store = this.store;
    if (store?.get("cells") == null || store?.get("cell_list") == null) {
      throw Error("not loaded");
    }
    const kernel = store.get("kernel");
    const metadata = store.get("metadata")?.toJS();
    const kernelspec = getExportKernelSpec(
      kernel,
      store.get_kernel_info(kernel),
      metadata,
    );
    const cells = store.get("cells").toJS();
    await this.getBase64Blobs(cells);
    const cocalcJupyter = {
      cells,
      cellList: store.get("cell_list").toJS(),
      metadata,
      kernelspec,
    };
    const { base: title } = parse(this.path);
    return { cocalcJupyter, title };
  };

  // Exports never run their scripts: their HTML outputs are included as is,
  // and there is no notebook trust to vouch for them.
  isPassiveExport = (): boolean => true;

  toHTML = async ({
    passive = this.isPassiveExport(),
  }: { passive?: boolean } = {}) => {
    return exportToHTML({ ...(await this.toExportInput()), passive });
  };

  // The print popup has the app's origin, so every printout, trusted or
  // not, is written through the passive-document boundary (CSP, no
  // navigation, no frames): nothing in a notebook ever runs there.  Trust
  // only decides how outputs are rendered (toHTML).
  writePrintDocument = (popup: Window, html: string): void => {
    writePassiveHtmlDocument(popup, html, { css: PRINT_CSS });
  };

  nbconvertToHtml = async (
    format: "cocalc-html" | "cocalc-pdf" = "cocalc-pdf",
  ) => {
    if (this.isClosed()) return;
    const result = { args: ["--to", format], time: Date.now() };
    let printWindow: Window | null = null;
    try {
      this.setState({ nbconvert: { ...result, state: "run", error: "" } });
      // Reserve the popup while the export click still has user activation.
      if (format === "cocalc-pdf") {
        printWindow = window.open("", "_blank");
        if (printWindow == null) throw Error("failed to open popup window");
      }
      // Decided once, so the document and how it is written agree.
      const passive = this.isPassiveExport();
      const html = await this.toHTML({ passive });
      if (this.isClosed()) {
        printWindow?.close();
        return;
      }
      if (format === "cocalc-html") {
        downloadHTML(html, `${parse(this.path).name}.html`);
        this.setState({ nbconvert: { ...result, state: "done", error: "" } });
        return;
      }
      const popup = printWindow!;
      if (popup.closed) throw Error("Print window was closed. Please retry.");
      this.writePrintDocument(popup, html);
      let printing: Promise<void> | undefined;
      const print = () => {
        return (printing ??= (async () => {
          try {
            if (this.isClosed()) {
              popup.onload = null;
              popup.close();
              return;
            }
            await waitForPrintImages(popup.document);
            if (this.isClosed()) {
              popup.onload = null;
              popup.close();
              return;
            }
            if (popup.closed)
              throw Error("Print window was closed. Please retry.");
            popup.onafterprint = () => {
              popup.onload = null;
              popup.onafterprint = null;
              popup.close();
            };
            popup.print();
            if (this.isClosed()) return;
            this.setState({
              nbconvert: { ...result, state: "done", error: "" },
            });
          } catch (err) {
            popup.onload = null;
            popup.onafterprint = null;
            popup.close();
            if (this.isClosed()) return;
            this.setState({
              nbconvert: { ...result, state: "done", error: `${err}` },
            });
          }
        })());
      };
      popup.onload = print;
      popup.document.close();
      // A fully local document can already be loaded before the handler runs.
      if (popup.document.readyState === "complete") await print();
    } catch (err) {
      printWindow?.close();
      if (this.isClosed()) return;
      this.setState({
        nbconvert: { ...result, state: "done", error: `${err}` },
      });
    }
    return;
  };

  // If the project is running and listening, this call tells it to open this
  // Jupyter notebook so it can provide compute functionality.

  private jupyterApi = async () => {
    const api = webapp_client.project_client.conatApi(this.project_id);
    return api.jupyter;
  };

  initBackend = async () => {
    await until(
      async () => {
        if (this.is_closed()) {
          return true;
        }
        try {
          const api = await this.jupyterApi();
          await api.start(this.syncdbPath);
          return true;
        } catch (err) {
          console.warn("failed to initialize ", this.path, err);
          return false;
        }
      },
      { min: 3000 },
    );
  };

  stopBackend = async () => {
    const api = await this.jupyterApi();
    await api.stop(this.syncdbPath);
  };

  private getOutputHandler = (
    cell,
    runId?: string,
    opts: { persistFinal?: boolean; onFirstWrite?: () => void } = {},
  ) => {
    const handler = new OutputHandler({ cell });
    const persistFinal = opts.persistFinal ?? true;

    // Under heavy output we throttle updates, but on "done" we force an
    // immediate flush to avoid leaving the cell in a stale running state.
    // Rendering state for active runs is purely local; the backend remains
    // authoritative for durable notebook output and exec_count writes.
    let wroteFirstVisibleChange = false;
    const writeCell = (): boolean => {
      const { id, state, output, start, end, exec_count } = cell;
      this.set_local_runtime_cell_state(id, { state, start, end });
      const patch: {
        output?: any;
        exec_count?: number | null;
        state?: string | null;
        start?: number | null;
        end?: number | null;
      } = { state, start, end };
      if (
        output != null ||
        wroteFirstVisibleChange ||
        state === "run" ||
        state === "busy"
      ) {
        patch.output = output ?? null;
      }
      if (exec_count != null) {
        patch.exec_count = exec_count;
      }
      return this.setRunCellOverlay(id, patch);
    };
    const writeCellThrottled = throttle(
      () => {
        void writeCell();
      },
      1000 / OUTPUT_FPS,
      {
        leading: false,
        trailing: true,
      },
    );
    handler.on("change", (save?: boolean) => {
      if (!wroteFirstVisibleChange) {
        if (!writeCell()) {
          return;
        }
        wroteFirstVisibleChange = true;
        opts.onFirstWrite?.();
        this.runDebug("runCells.output.first_write", {
          runId,
          id: cell.id,
          save: !!save && persistFinal,
        });
        return;
      }
      writeCellThrottled();
    });
    handler.on("done", () => {
      writeCellThrottled.flush();
      void writeCell();
      this.runDebug("runCells.handler.done.flush", {
        runId,
        id: cell.id,
        state: cell.state,
        persistFinal,
      });
    });
    return handler;
  };

  private addPendingCells = (ids: string[]) => {
    if (ids.length == 0) {
      return;
    }
    let pendingCells = this.store.get("pendingCells") ?? iSet();
    for (const id of ids) {
      pendingCells = pendingCells.add(id);
    }
    this.store.setState({ pendingCells });
    this.runDebug("pending.add", { ids });
    this.setQueuedCellState(ids);
  };

  private deletePendingCells = (ids: string[]) => {
    if (ids.length == 0) {
      return;
    }
    let pendingCells = this.store.get("pendingCells");
    if (pendingCells == null) {
      return;
    }
    for (const id of ids) {
      pendingCells = pendingCells.delete(id);
    }
    this.store.setState({ pendingCells });
    this.runDebug("pending.delete", { ids });
  };

  private setQueuedCellState = (ids: string[]) => {
    const cells = this.store.get("cells");
    if (cells == null) {
      return;
    }
    for (const id of ids) {
      const state = cells.getIn([id, "state"]);
      if (state === "busy" || state === "run") {
        continue;
      }
      this.set_local_runtime_cell_state(id, {
        state: "run",
        start: null,
        end: null,
      });
    }
  };

  private clearQueuedCellState = (ids: string[]) => {
    const cells = this.store.get("cells");
    if (cells == null) {
      return;
    }
    for (const id of ids) {
      if (cells.getIn([id, "state"]) !== "run") {
        continue;
      }
      this.set_local_runtime_cell_state(id, {
        state: "done",
        end: Date.now(),
      });
    }
  };

  private finishPendingCells = (ids: string[]) => {
    const pending = this.store?.get("pendingCells");
    if (pending == null || pending.size === 0) {
      return;
    }
    const queuedIds = new Set<string>();
    for (const [nextIds] of this.getMutableRunQueue()) {
      for (const id of nextIds) {
        queuedIds.add(id);
      }
    }
    const pendingIds = ids.filter(
      (id) => pending.has(id) && !queuedIds.has(id),
    );
    if (pendingIds.length === 0) {
      return;
    }
    this.clearQueuedCellState(pendingIds);
    this.deletePendingCells(pendingIds);
  };

  private hasLocalRunInProgress = (): boolean => {
    if (this.runningNow) {
      return true;
    }
    const pending = this.store?.get("pendingCells");
    return pending != null && pending.size > 0;
  };

  // uses inheritence so NOT arrow function
  protected clearRunQueue() {
    if (this.isClosed()) {
      return;
    }
    const runQueue = this.getMutableRunQueue();
    const pending = this.store?.get("pendingCells");
    if (pending != null && pending.size > 0) {
      this.clearQueuedCellState(pending.toArray());
    }
    this.runDebug("runQueue.clear", {
      queuedRuns: runQueue.length,
    });
    this.store?.setState({ pendingCells: iSet() });
    runQueue.length = 0;
  }

  private jupyterClient?: JupyterClient;
  private closeJupyterClient = (reason: string): void => {
    const c = this.jupyterClient;
    if (c == null) {
      return;
    }
    this.runDebug("client.close", {
      reason,
      socketState: c.socket?.state,
    });
    this.jupyterClient = undefined;
    c.close();
  };

  private getJupyterClient = reuseInFlight(
    async (): Promise<JupyterClient | null> => {
      if (this.isClosed()) return null;
      let c = this.jupyterClient;
      if (c != null && c.socket.state === "ready") {
        this.runDebug("client.reuse", { socketState: c.socket.state });
        return c;
      }
      if (c != null) {
        if (c.socket.state === "connecting") {
          this.runDebug("client.connect.wait", { socketState: c.socket.state });
          try {
            await c.socket.waitUntilReady();
          } catch (err) {
            this.runDebug("client.connect.failed", {
              err: `${err}`,
              socketState: c.socket.state,
            });
          }
          if (
            !this.isClosed() &&
            this.jupyterClient === c &&
            c.socket.state === "ready"
          ) {
            this.runDebug("client.connect.ready");
            return c;
          }
        }
        if (this.jupyterClient === c) {
          this.closeJupyterClient("socket_not_ready");
        }
      }
      await this.waitUntilProjectIsRunning();
      if (this.isClosed()) return null;
      this.runDebug("client.create.start");
      const client = await webapp_client.conat_client.projectConat({
        project_id: this.project_id,
        caller: "JupyterActions.getJupyterClient",
      });
      // Routing can finish after editor teardown or a project runtime change.
      // Do not open a socket on a closed transport (or close this shared client).
      if (this.isClosed() || client.state === "closed") return null;
      c = jupyterClient({
        path: this.syncdbPath,
        client,
        project_id: this.project_id,
        stdin: async ({ id, prompt, password }) => {
          // set the redux store so that it is known we would like some stdin,
          // wait for the user to respond, and return the result.
          this.setState({ stdin: { id, prompt, password } });
          try {
            const [input] = await once(this.store, "stdin");
            this.setState({ stdin: undefined });
            return input;
          } catch (err) {
            return `${err}`;
          }
        },
      });
      c.socket.on("closed", () => {
        if (this.isClosed()) {
          return;
        }
        this.runDebug("client.socket.closed", {
          previousState: c?.socket?.state,
          currentClient: this.jupyterClient === c,
        });
        if (this.jupyterClient !== c) {
          return;
        }
        this.jupyterClient = undefined;
        // The active run iterator owns run and queue cleanup. A transient
        // transport close does not mean that the kernel stopped executing.
      });
      this.jupyterClient = c;
      this.runDebug("client.create.wait", { socketState: c.socket.state });
      try {
        await c.socket.waitUntilReady();
      } catch (err) {
        this.runDebug("client.create.failed", {
          err: `${err}`,
          socketState: c.socket.state,
        });
        if (this.jupyterClient === c) {
          this.closeJupyterClient("socket_connect_failed");
        } else {
          c.close();
        }
        return null;
      }
      if (this.isClosed() || this.jupyterClient !== c) {
        c.close();
        return null;
      }
      this.runDebug("client.create.done", { socketState: c.socket.state });
      return c;
    },
  );

  private runQueue: any[] = [];
  private runningNow = false;
  // the notebook's open views of its remote kernel, the newest one last
  private vmViews: KernelVmView[] = [];
  // the run whose turn it is, and whether it was sent to the kernel
  private currentRun?: { run: RunIntent; sent: boolean };
  // of all runs that the user made since the last interrupt, halt, restart or
  // change of the kernel. The queue has only such runs.
  private runsSince = new AbortController();
  // the notebook's kernel as last seen
  private seenKernel?: string;
  // the last message that code did not run, until some does
  private saidNotRun = "";

  /** The kernel is interrupted, halted, restarted or changed: all runs from
   * before that are over at once, wherever they wait, unless they were sent.
   * why: what to tell the user, if someone else may have done it. */
  private cancelRuns = (why = ""): void => {
    if (this.isClosed()) return;
    this.runsSince.abort(why);
    this.runsSince = new AbortController();
    if (this.getRunQueueLength() > 0) this.sayNotRun(why);
    this.clearRunQueue();
  };

  /** Drop what is queued behind a run. If that run was cancelled, what was behind
   * it is gone already, and what is queued now was run after that. */
  private clearRunQueueBehind = (run: RunIntent): void => {
    if (!run.signal.aborted) this.clearRunQueue();
  };

  /** Any change of the kernel, by whomever, cancels the runs from before it, also
   * if it is changed back at once. (Not that the notebook gets its first one.) */
  private noteKernel = (): void => {
    const before = this.seenKernel;
    this.seenKernel = this.store?.get("kernel");
    if (before && before !== this.seenKernel) this.cancelRuns(KERNEL_CHANGED);
  };

  /** Show why code did not run, until code runs again. */
  sayNotRun = (why: string): void => {
    if (!why) return; // (the user knows)
    this.saidNotRun = why;
    this.set_kernel_error(why);
  };

  /**
   * The identity (issued by the project) of this notebook's kernel, if it is
   * running or starting, null if there is none, and undefined if the project
   * didn't say.
   */
  getLiveKernelIdentity = async (): Promise<string | null | undefined> => {
    const status = await this.getAuthoritativeKernelStatus();
    if (status == null) return;
    const live = ["spawning", "starting", "running"];
    return live.includes(status.backend_state) ? status.identity : null;
  };

  /**
   * End a kernel that is known to be dead, e.g. as its remote VM stopped, only
   * if it is still the notebook's kernel: another browser may have started a
   * new one, or chosen a local one, since. Runs held at the run gate, and
   * those queued behind them, stay. Resolves undefined if the project can't
   * do that (it must be restarted to update it) or didn't answer.
   */
  endKernelIf = async (opts: {
    identity: string;
    kernel: string;
  }): Promise<boolean | undefined> => {
    let halted: boolean;
    try {
      const api = webapp_client.project_client.conatApi(this.project_id);
      ({ halted } = await api.jupyter.haltKernelIf({
        path: this.path,
        ...opts,
      }));
    } catch (err) {
      this.runDebug("kernel.end_if.failed", { err: `${err}` });
      return;
    }
    if (halted && !this.isClosed()) {
      this.clearCellRunStateKeepingRuns();
      this.set_error("");
    }
    return halted;
  };

  // For when the kernel was halted, say. Synchronous, so no run queued meanwhile
  // is lost; what the user cancelled with that is already gone (cancelRuns).
  private clearCellRunStateKeepingRuns = (): void => {
    if (this.isClosed()) return;
    const queued = this.getMutableRunQueue().slice();
    const pending = this.store?.get("pendingCells")?.toArray() ?? [];
    this.clear_all_cell_run_state();
    this.getMutableRunQueue().push(...queued);
    this.addPendingCells(pending);
    this.runDebug("runQueue.kept_across_reset", { queuedRuns: queued.length });
  };

  /**
   * Something that must be ready before cells run on a kernel, e.g. the VM
   * of a remote kernel, which may have to be started first: runs wait for
   * the gate, which resolves true to run them or false to drop them (and
   * the runs queued behind them), having said why. A gate that is removed
   * resolves false too: its run goes to the gate of another open view, if there
   * is one. The signal aborts when the run is dropped while it waits (e.g. the
   * kernel is halted or interrupted).
   *
   * errorExplained says whether a failed run is already explained to the user
   * (e.g. "the VM stopped"), so no generic error is shown for it. vm is what the
   * view knows about the kernel's VM right now: null if a recent lookup says that
   * the kernel isn't on a managed VM, undefined if that isn't known. look brings
   * that up to date, if it isn't recent. A run is for the VM shown when the user
   * runs the code, and whyNotSend lets it go only to that one.
   *
   * Returns a function that removes the view.
   */
  setRunGate = (view: KernelVmView): (() => void) => {
    this.vmViews.push(view);
    return () => {
      this.vmViews = this.vmViews.filter((other) => other !== view);
    };
  };

  private outputMessageCount = (output: any): number => {
    if (output == null) {
      return 0;
    }
    if (typeof output.size == "number") {
      return output.size;
    }
    return Object.keys(output).length;
  };

  private inferKernelNameForRun = (): string | undefined => {
    const metadataKernel = this.store.getIn(["metadata", "kernelspec", "name"]);
    if (
      metadataKernel &&
      (this.store.get("kernels") === undefined ||
        this.store.get_kernel_info(`${metadataKernel}`))
    ) {
      return `${metadataKernel}`;
    }
  };

  private ensureKernelForRun = async (
    runId: string,
  ): Promise<string | undefined> => {
    const kernel = this.store.get("kernel");
    if (kernel) {
      return `${kernel}`;
    }

    if (kernel === "") {
      this.runDebug("runCells.abort.no_kernel.explicit", { runId });
      await this.show_select_kernel("bad kernel");
      return;
    }

    await this.set_jupyter_kernels();
    const inferredKernel = this.inferKernelNameForRun();
    if (inferredKernel) {
      this.runDebug("runCells.kernel.inferred", {
        runId,
        kernel: inferredKernel,
      });
      await this.set_kernel(inferredKernel, { keepRuns: true });
      return `${this.store.get("kernel") ?? inferredKernel}`;
    }

    this.runDebug("runCells.abort.no_kernel", {
      runId,
      metadataKernel: this.store.getIn(["metadata", "kernelspec", "name"]),
    });
    await this.show_select_kernel("bad kernel");
  };

  private viewsOf = (kernel: string): KernelVmView[] =>
    this.vmViews.filter((view) => view.kernel === kernel);

  /** What the views that know say about a kernel's VM. */
  private shownVms = (kernel: string): (ShownVm | null)[] =>
    this.viewsOf(kernel).flatMap(({ vm }) => {
      const shown = vm?.();
      return shown === undefined ? [] : [shown];
    });

  /** A run that the user asks for now, on the kernel and VM shown now; undefined
   * if the views show different VMs. */
  private intendRun = (): RunIntent | undefined => {
    this.noteKernel();
    const kernel = this.seenKernel ?? "";
    const ids = new Set(this.shownVms(kernel).map((vm) => vm?.id));
    if (ids.size > 1) return;
    return { kernel, vmId: [...ids][0], signal: this.runsSince.signal };
  };

  /** If the VM wasn't known yet when the user ran the code: whatever view knows it
   * by now, the run is for that one, which is still to be checked. */
  private bindToShownVm = (run: RunIntent): void => {
    run.vmId ??= this.shownVms(run.kernel).find((vm) => vm != null)?.id;
  };

  /** The newest view, but not one that is behind (it has not seen the VM yet)
   * while another view knows the VM. */
  private viewFor = ({ kernel, vmId }: RunIntent): KernelVmView | undefined => {
    const isBehind = ({ vm }: KernelVmView) =>
      vmId != null && vm != null && vm() == null;
    const newestFirst = this.viewsOf(kernel).reverse();
    return newestFirst.find((view) => !isBehind(view)) ?? newestFirst[0];
  };

  /** Get a run ready at the gate of a view. False if it declined, and undefined
   * if there is none to ask. */
  private askRunGate = async (run: RunIntent): Promise<boolean | undefined> => {
    while (!this.isClosed() && this.whyDropped(run) == null) {
      this.bindToShownVm(run);
      const view = this.viewFor(run);
      if (view == null) return;
      if (await view.gate(run)) return true;
      if (this.vmViews.includes(view)) return false;
      // it was closed: one that is still open takes the run
    }
  };

  /** Whether a run is over before it was sent, and then what to tell the user:
   * "" if the user dropped it. */
  private whyDropped = ({ signal }: RunIntent): string | undefined => {
    this.noteKernel();
    if (signal.aborted) return `${signal.reason ?? ""}`;
  };

  /**
   * A run that was made for a VM is sent only if a view of the same kernel says,
   * from a successful lookup not too long ago, that this very VM is the kernel's
   * VM, is up, usable and answered SSH, and no view says otherwise. Anything else
   * drops it with a message. So does a VM that some view knows of, if the run
   * passed a gate that didn't.
   *
   * Every run passes this right before it is sent, with nothing awaited in
   * between, whatever the gates said; so does what else can start a kernel (see
   * askKernel). Returns undefined if the run may be sent, and else what to tell
   * the user ("" if the user dropped it).
   */
  private whyNotSend = (run: RunIntent): string | undefined => {
    const dropped = this.whyDropped(run);
    if (dropped != null) return dropped;
    const shown = this.shownVms(run.kernel);
    if (shown.some((vm) => vm?.id !== run.vmId)) {
      return run.vmId == null ? VM_NOT_CHECKED : VMS_DISAGREE;
    }
    // not on a managed VM; or no view knows, and the caller looked it up
    if (run.vmId == null) return;
    if (shown.length === 0) {
      return "No open view of this notebook could check the VM of its kernel, so the code did not run. Run it again.";
    }
    if (!shown.some((vm) => vm?.ready)) return VM_NOT_CHECKED;
  };

  /**
   * Send a request that starts the kernel if it isn't running (completion, say):
   * for a remote kernel by the same check as for a run, but without waiting for
   * the VM and without messages. Resolves undefined if it isn't sent.
   */
  private askKernel = async <T>(
    send: (
      api: Awaited<ReturnType<JupyterActions["jupyterApi"]>>,
    ) => Promise<T>,
  ): Promise<T | undefined> => {
    const request = this.intendRun();
    const api = await this.jupyterApi();
    if (request == null || this.isClosed()) return;
    if (this.whyDropped(request) != null) return;
    request.kernel ||= this.seenKernel ?? ""; // (it may have got one by now)
    const { kernel } = request;
    if (kernel.startsWith("reflect-")) {
      await this.viewFor(request)?.look?.();
      this.bindToShownVm(request);
      if (
        // no view knows where the kernel is, e.g. as whiteboards have none
        this.shownVms(kernel).length === 0 &&
        (await whyNotRunOnKernel(this.project_id, kernel)) != null
      ) {
        return;
      }
    }
    if (this.isClosed() || this.whyNotSend(request) != null) return;
    return await send(api);
  };

  /** The cells of these that can run, as they are now; the output of empty
   * ones is cleared. */
  private runnableCells = (
    ids: string[],
    runId: string,
  ): (InputCell & { pos?: number })[] => {
    const cells: (InputCell & { pos?: number })[] = [];
    for (const id of ids) {
      const cellMap = this.store.getIn(["cells", id]);
      if (cellMap == null) {
        continue;
      }
      if ((cellMap.get("cell_type") ?? "code") != "code") {
        // code is the default type
        continue;
      }
      const input = `${cellMap.get("input") ?? ""}`;
      const start = cellMap.get("start");
      const end = cellMap.get("end");
      const last = start && end ? end - start : null;
      const output = cellMap.get("output");
      const outputCount = this.outputMessageCount(output);
      if (!input.trim()) {
        // nothing to do but clear output
        this._set({ type: "cell", id, last, output: null });
        this.runDebug("runCells.cell.skip.empty_input", { runId, id });

        continue;
      }
      const cell: InputCell & { pos?: number } = {
        id,
        input,
        pos: cellMap.get("pos"),
      };
      this.runDebug("runCells.cell.enqueue", {
        runId,
        id,
        inputLen: input.length,
        outputCount,
      });
      cells.push(cell);
    }
    return cells;
  };

  runCells = async (
    ids: string[],
    opts: { noHalt?: boolean; limit?: number } = {},
    // (of a run that was queued, from when it was)
    run: RunIntent | undefined = this.intendRun(),
  ) => {
    const runId = `${Date.now().toString(36)}-${++this.runDebugCounter}`;
    this.rememberIgnoredLiveRunId(runId);
    if (this.isClosed()) {
      return;
    }
    this.localRunIds.add(runId);
    const runStartedAt = Date.now();
    let cellsPrepared = 0;
    let ackAt: number | null = null;
    let runnerStartedAt: number | null = null;
    let firstChunkAt: number | null = null;
    let firstWriteAt: number | null = null;
    let totalChunks = 0;
    let totalMesgs = 0;
    let runError: string | undefined;
    let runAbortReason: string | undefined;
    let runCompleted = false;
    let runTransportLost = false;
    const readyTimer = startUxTimer();
    const initialProjectState = this.getProjectRuntimeState();
    const readiness = classifyProjectReadinessUxSegment(
      this.project_id,
      initialProjectState,
    );
    this.runDebug("runCells.call", { runId, ids, opts });
    if (this.store?.get("read_only")) {
      this.runDebug("runCells.skip.read_only", { runId });
      return;
    }
    if (run == null) {
      this.sayNotRun(VMS_DISAGREE);
      return;
    }
    if (ids.length) {
      recordProductActivity({
        event_name: "project_work",
        project_id: this.project_id,
        properties: { action_category: "jupyter_execute" },
      });
    }
    if (this.runningNow) {
      const runQueue = this.getMutableRunQueue();
      runQueue.push([ids, opts, run]);
      this.addPendingCells(ids);
      this.runDebug("runCells.queued", {
        runId,
        queuedRuns: runQueue.length,
      });
      return;
    }
    const runUxTrace = new UxLatencyTrace({
      event_type: "jupyter_run",
      project_id: this.project_id,
      source: "run_cells",
      surface_visible: true,
      stale_after_ms: 10 * 60_000,
      sample_successes: true,
    });
    runUxTrace.mark("run_accepted", { cells_requested: ids.length });
    let client: null | JupyterClient = null;
    const refuse = (why: string) => {
      runAbortReason = "run_refused";
      this.sayNotRun(why);
      this.clearRunQueueBehind(run);
    };
    // (whether an error before the run is sent is one of the connection)
    let connecting = false;
    try {
      this.runningNow = true;
      this.currentRun = { run, sent: false };
      this.runDebug("runCells.start", { runId });
      connecting = true;
      await this.waitUntilProjectIsRunning();
      connecting = false;
      runUxTrace.mark("project_running");
      if (this.isClosed()) {
        runAbortReason = "editor_closed_after_project_start";
        return;
      }
      const dropped = this.whyDropped(run);
      if (dropped != null) {
        refuse(dropped);
        return;
      }
      const cells: InputCell[] = [];
      run.kernel ||= (await this.ensureKernelForRun(runId)) ?? "";
      const { kernel } = run;
      if (!kernel) {
        runAbortReason = "kernel_unavailable";
        this.runDebug("runCells.abort.no_kernel_ready", {
          runId,
          ids,
        });
        return;
      }
      runUxTrace.mark("kernel_ready", { kernel });

      this.clearMoreOutput(ids);
      cells.push(...this.runnableCells(ids, runId));
      this.addPendingCells(cells.map(({ id }) => id));
      cellsPrepared = cells.length;
      this.runDebug("runCells.cells.prepared", {
        runId,
        ids: cells.map((x) => x.id),
      });
      if (cells.length === 0) {
        runAbortReason = "no_runnable_cells";
        this.runDebug("runCells.abort.no_runnable_cells", {
          runId,
          requestedIds: ids,
        });
        this.syncdb.save();
        return;
      }

      const limit = opts.limit ?? this.getMessageLimit();
      const gated = kernel.startsWith("reflect-");
      let declined = false;
      let notReady: string | undefined;
      // Get the run ready, and a connection to send it on. The gate is asked
      // again after connecting took time, so that it can still wait or explain.
      for (;;) {
        if (gated) {
          this.runDebug("runCells.gate.wait", { runId, kernel });
          let answer: boolean | undefined;
          try {
            answer = await this.askRunGate(run);
          } catch (err) {
            // not run: the kernel may be on a machine that isn't up
            console.warn("jupyter run gate", err);
            if (!this.isClosed() && !run.signal.aborted) this.set_error(err);
            answer = false;
          }
          this.runDebug("runCells.gate.done", { runId, answer });
          if (this.isClosed()) return;
          declined = answer === false;
          if (declined || this.whyDropped(run) != null) break;
          if (answer === undefined && run.vmId != null) break; // refused below
          client ??= this.jupyterClient ?? null;
          if (client?.socket.state === "ready") {
            const noViewKnows = () => this.shownVms(kernel).length === 0;
            if (run.vmId != null || !noViewKnows()) break;
            // e.g. the views still show another kernel, or are closed, and
            // whiteboards have none
            notReady = await whyNotRunOnKernel(this.project_id, kernel);
            if (this.isClosed()) return;
            if (notReady != null) break;
            // (unless the connection or the views changed meanwhile)
            if (client.socket.state === "ready" && noViewKnows()) break;
            continue;
          }
        }
        connecting = true;
        client = await this.getJupyterClient();
        connecting = false;
        if (client == null || this.isClosed()) {
          this.runDebug("runCells.abort.no_client_or_closed", {
            runId,
            hasClient: client != null,
          });
          if (this.isClosed()) runAbortReason = "editor_closed";
          else {
            refuse(this.whyDropped(run) ?? NOT_CONNECTED);
            runAbortReason = "client_unavailable";
          }
          return;
        }
        if (!gated) break;
      }
      // From here until it is sent, nothing may be awaited.
      const refusal =
        this.whyDropped(run) ??
        (declined ? "" : (notReady ?? this.whyNotSend(run)));
      if (refusal != null || client == null) {
        refuse(refusal ?? "");
        return;
      }
      this.currentRun = { run, sent: true };
      if (gated) {
        // The wait can last minutes: the cells as they are now, without those
        // that were deleted or turned into Markdown, say.
        const waited = cells.splice(0).map(({ id }) => id);
        cells.push(...this.runnableCells(waited, runId));
        if (cells.length === 0) {
          runAbortReason = "no_runnable_cells";
          return;
        }
        // the wait may have reset the cells' run state (e.g. a kernel halt)
        this.addPendingCells(cells.map(({ id }) => id));
      }
      if (this.saidNotRun) {
        // (the banner may say something else by now)
        if (this.store.get("kernel_error") === this.saidNotRun) {
          this.set_kernel_error("");
        }
        this.saidNotRun = "";
      }

      // ensures cells run in order:
      cells.sort(field_cmp("pos"));
      this.markKernelBusyForLocalRun(runId);
      const runner = await client.run(cells, {
        ...opts,
        limit,
        run_id: runId,
        waitForAck: false,
        onAck: () => {
          if (ackAt == null) {
            ackAt = Date.now();
          }
        },
      });
      runnerStartedAt = Date.now();
      runUxTrace.mark("runner_started", { kernel });
      recordUxLatencyEvent({
        event_type: "project_ready",
        metric: "project_jupyter_ready",
        duration_ms: elapsedUxMs(readyTimer),
        project_id: this.project_id,
        path_ext: filename_extension(this.path ?? ""),
        segment: readiness.segment,
        details: {
          cells: cells.length,
          kernel,
          initial_project_state: readiness.initial_state ?? "unknown",
          provisioned: readiness.provisioned as any,
        },
      });
      this.runDebug("runCells.runner.start", {
        runId,
        limit,
        socketState: client.socket.state,
      });
      if (this.isClosed()) return;
      const handlers = new globalThis.Map<string, OutputHandler>();
      const finalizedCells = new Set<string>();
      let sawRunDone = false;
      const getHandlerForId = (id: string): OutputHandler => {
        const existing = handlers.get(id);
        if (existing != null) {
          return existing;
        }
        this.deletePendingCells([id]);
        this.clearRunCellOverlay(id);
        let cell = this.store.getIn(["cells", id])?.toJS();
        if (cell == null) {
          // cell removed?
          cell = { id };
        }
        cell.kernel = kernel;
        const created = this.getOutputHandler(cell, runId, {
          persistFinal: false,
          onFirstWrite: () => {
            if (firstWriteAt == null) {
              firstWriteAt = Date.now();
              afterNextPaint(() => {
                runUxTrace.record("jupyter_first_output_v2", {
                  path_ext: filename_extension(this.path ?? ""),
                  editor: "jupyter",
                  segment: readiness.segment,
                  surface_visible: true,
                  details: {
                    cells: cells.length,
                    kernel,
                    paint_observer: "state_update_next_animation_frame",
                  },
                });
              });
            }
          },
        });
        handlers.set(id, created);
        this.runDebug("runCells.handler.open", {
          runId,
          id,
          hadOutput: Object.keys(cell.output ?? {}).length > 0,
        });
        return created;
      };
      const finalizeHandler = (
        id: string,
        reason: "cell_done" | "run_done" | "stream_end",
        alreadyDone = false,
      ) => {
        finalizedCells.add(id);
        const existing = handlers.get(id);
        if (existing == null) {
          return;
        }
        handlers.delete(id);
        if (!alreadyDone) {
          existing.done();
        }
        this.runDebug("runCells.handler.finalize", {
          runId,
          id,
          reason,
          remainingHandlers: handlers.size,
        });
      };
      for await (const mesgs of runner) {
        totalChunks += 1;
        totalMesgs += mesgs.length;
        if (firstChunkAt == null) {
          firstChunkAt = Date.now();
        }
        this.runDebug("runCells.runner.chunk", () => ({
          runId,
          chunkNo: totalChunks,
          count: mesgs.length,
          mesgs: mesgs.slice(0, 12).map(this.summarizeMesg),
          truncated: mesgs.length > 12,
        }));
        if (this.isClosed()) return;
        for (const mesg of mesgs) {
          const decision = classifyRunStreamMessage({
            message: mesg,
            activeRunId: runId,
            finalizedCells,
          });
          if (decision.kind == "drop_stale_run_id") {
            this.runDebug("runCells.runner.skip.stale_run_id", {
              runId,
              staleRunId: decision.mesgRunId,
              mesg: this.summarizeMesg(mesg),
            });
            continue;
          }
          if (decision.kind == "drop_missing_id") {
            this.runDebug("runCells.runner.skip.missing_id", {
              runId,
              source: decision.source,
              mesg: this.summarizeMesg(mesg),
            });
            continue;
          }
          if (decision.kind == "drop_after_finalize") {
            this.runDebug("runCells.runner.skip.after_finalize", {
              runId,
              id: decision.id,
              mesg: this.summarizeMesg(mesg),
            });
            continue;
          }
          if (decision.kind == "lifecycle") {
            if (decision.lifecycle == "run_start") {
              this.runDebug("runCells.runner.lifecycle.run_start", { runId });
              continue;
            }
            if (decision.lifecycle == "run_done") {
              sawRunDone = true;
              this.runDebug("runCells.runner.lifecycle.run_done", {
                runId,
                openHandlers: handlers.size,
              });
              for (const id of Array.from(handlers.keys())) {
                finalizeHandler(id, "run_done");
              }
              continue;
            }
            const lifecycleId = decision.id;
            if (lifecycleId == null) {
              this.runDebug("runCells.runner.skip.missing_lifecycle_id", {
                runId,
                lifecycle: decision.lifecycle,
                mesg: this.summarizeMesg(mesg),
              });
              continue;
            }
            if (!opts.noHalt && mesg.msg_type == "error") {
              this.runDebug("runCells.runner.error_msg", {
                runId,
                mesg: this.summarizeMesg(mesg),
              });
              this.clearRunQueueBehind(run);
            }
            const handler = getHandlerForId(lifecycleId);
            handler.process(mesg);
            if (decision.lifecycle == "cell_done") {
              finalizeHandler(lifecycleId, "cell_done", true);
            }
            continue;
          }
          if (!opts.noHalt && mesg.msg_type == "error") {
            this.runDebug("runCells.runner.error_msg", {
              runId,
              mesg: this.summarizeMesg(mesg),
            });
            this.clearRunQueueBehind(run);
          }
          const handler = getHandlerForId(decision.id);
          handler.process(mesg);
        }
      }
      const streamEnd = classifyRunStreamEnd({
        sawRunDone,
        socketState: client.socket.state,
      });
      if (streamEnd === "transport_lost") {
        runTransportLost = true;
        runAbortReason = "transport_lost";
        this.runDebug("runCells.runner.transport_lost", {
          runId,
          openHandlers: handlers.size,
          socketState: client.socket.state,
        });
      } else {
        for (const id of Array.from(handlers.keys())) {
          finalizeHandler(id, "stream_end");
        }
        this.runDebug("runCells.runner.done", {
          runId,
          chunkNo: totalChunks,
          totalMesgs,
        });
        runCompleted = true;
      }
      if (this.isClosed()) {
        return;
      }
      if (!runTransportLost) {
        this.scheduleKernelStatusRefresh();
        this.syncdb.save();
        setTimeout(() => {
          if (!this.isClosed()) {
            this.syncdb.save();
          }
        }, 1000);
      }
    } catch (err) {
      runError = `${err}`;
      if (runnerStartedAt != null && client?.socket?.state !== "ready") {
        runTransportLost = true;
        runAbortReason = "transport_lost";
      }
      runUxTrace.record("jupyter_run_failed_v2", {
        path_ext: filename_extension(this.path ?? ""),
        editor: "jupyter",
        segment: readiness.segment,
        surface_visible: true,
        details: {
          error_name: err instanceof Error ? err.name : "unknown",
          runner_started: runnerStartedAt != null,
        },
      });
      this.runDebug("runCells.error", {
        runId,
        err: `${err}`,
        socketState: client?.socket?.state,
      });
      if (client?.socket?.state == "ready") {
        // very strange err that wasn't just caused by the socket closing:
        console.warn("runCells", err);
        this.clearRunQueueBehind(run);
        // (of the run's kernel, not of one chosen since)
        const explained = this.viewsOf(run.kernel).pop()?.errorExplained;
        if (explained == null) {
          this.set_error(err);
        } else {
          void explained()
            .catch(() => false)
            .then((yes) => {
              if (!yes && !this.isClosed()) this.set_error(err);
            });
        }
      } else if (
        this.currentRun?.run === run &&
        !this.currentRun.sent &&
        !this.isClosed()
      ) {
        refuse(
          this.whyDropped(run) ??
            (err instanceof ProjectNotRunningError
              ? `The code did not run. ${err.message}`
              : connecting
                ? NOT_CONNECTED // (or the project's start failed)
                : `The code did not run, because of an error: ${err instanceof Error ? err.message : err}`),
        );
      }
    } finally {
      if (this.currentRun?.run === run) this.currentRun = undefined;
      if (runError == null) {
        const endpoint = runCompleted
          ? "jupyter_run_complete_v2"
          : runAbortReason === "no_runnable_cells"
            ? "jupyter_run_noop_v2"
            : "jupyter_run_incomplete_v2";
        runUxTrace.record(endpoint, {
          path_ext: filename_extension(this.path ?? ""),
          editor: "jupyter",
          segment: readiness.segment,
          surface_visible: true,
          details: {
            reason: runCompleted ? "stream_complete" : runAbortReason,
            cells: cellsPrepared,
            runner_started: runnerStartedAt != null,
            first_output: firstWriteAt != null,
          },
        });
      }
      if (this.isClosed()) return;
      this.localRunIds.delete(runId);
      if (runTransportLost) {
        // Remove local queue bookkeeping without writing a false "done" state.
        // Live-run replay or the runtime-state snapshot remains authoritative.
        this.deletePendingCells(ids);
        this.forgetIgnoredLiveRunId(runId);
        this.requireLiveRunCompletionReplay(runId, ids);
        void this.replaySharedLiveRuns().catch((err) => {
          if (!this.isClosed()) {
            console.warn(
              "failed to replay jupyter run after transport loss",
              err,
            );
          }
        });
      } else {
        this.finishPendingCells(ids);
        this.rememberIgnoredLiveRunId(runId);
      }
      this.runningNow = false;
      const runQueue = this.getMutableRunQueue();
      this.runDebug("runCells.finally", {
        runId,
        queuedRuns: runQueue.length,
      });
      this.runDebug("runCells.summary", {
        runId,
        cellsPrepared,
        durationMs: Date.now() - runStartedAt,
        toRunnerStartMs:
          runnerStartedAt == null
            ? null
            : Math.max(0, runnerStartedAt - runStartedAt),
        toFirstChunkMs:
          firstChunkAt == null
            ? null
            : Math.max(0, firstChunkAt - runStartedAt),
        toAckMs: ackAt == null ? null : Math.max(0, ackAt - runStartedAt),
        ackToFirstChunkMs:
          ackAt == null || firstChunkAt == null
            ? null
            : Math.max(0, firstChunkAt - ackAt),
        firstChunkBeforeAck:
          ackAt == null || firstChunkAt == null ? null : firstChunkAt < ackAt,
        toFirstWriteMs:
          firstWriteAt == null
            ? null
            : Math.max(0, firstWriteAt - runStartedAt),
        waitForAck: false,
        nominalExtraRttsBeforeFirstOutput: 0,
        runnerDurationMs:
          runnerStartedAt == null
            ? null
            : Math.max(0, Date.now() - runnerStartedAt),
        totalChunks,
        totalMesgs,
        error: runError,
      });
      if (runQueue.length > 0) {
        const [ids, opts, run] = runQueue.shift();
        this.runDebug("runCells.dequeue", {
          runId,
          nextIds: ids,
          nextOpts: opts,
          queuedRuns: runQueue.length,
        });
        this.runCells(ids, opts, run);
      }
    }
  };

  refreshKernelStatus = async ({ autostart = false } = {}) => {
    if (autostart || this.shouldWaitForProjectForPassiveJupyterWork()) {
      try {
        await this.waitUntilProjectIsRunning();
      } catch (err) {
        // (nobody has asked for this: there just is no kernel)
        if (!autostart && err instanceof ProjectNotRunningError) return;
        throw err;
      }
    } else {
      return;
    }
    if (this.isClosed()) return;
    let status: {
      backend_state: BackendState;
      kernel_state: KernelState;
    } | null = null;
    await until(
      async () => {
        if (this.isClosed()) return true;
        const client = await this.getJupyterClient();
        if (client == null) {
          return false;
        }
        try {
          status = await client.getKernelStatus({
            timeout: KERNEL_STATUS_TIMEOUT_MS,
          });
          return true;
        } catch {
          // After a project restart the old client's socket can still look
          // ready while nothing serves it (until its keepalive notices, up to
          // 75 s later).  Drop it, so the next attempt connects to the
          // restarted project.
          // Keep it while a prompt waits for input: the answer goes back over
          // this client, and nothing reattaches a pending prompt to a new one.
          if (
            this.jupyterClient === client &&
            this.store?.get("stdin") == null
          ) {
            this.closeJupyterClient("kernel_status_failed");
          }
          return false;
        }
      },
      { min: 500, max: 5000 },
    );
    if (this.isClosed() || status == null) return;
    const kernelStatus = status as {
      backend_state: BackendState;
      kernel_state: KernelState;
    };
    this.set_runtime_settings({
      backend_state: kernelStatus.backend_state,
      kernel_state: kernelStatus.kernel_state,
    });
  };

  getMessageLimit = () => {
    return this.get_runtime_limits()?.limit ?? DEFAULT_OUTPUT_MESSAGE_LIMIT;
  };

  setMessageLimit = (limit: number) => {
    this.set_runtime_limits({ limit });
  };

  private clearMoreOutput = (ids: string[]) => {
    let more_output = this.store.get("more_output") ?? fromJS({});
    let changed = false;
    for (const id of ids) {
      if ((more_output.get(id)?.size ?? 0) > 0) {
        more_output = more_output.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.setState({ more_output });
    }
  };

  fetchMoreOutput = async (id: string) => {
    const client = await this.getJupyterClient();
    if (client == null || this.isClosed()) return;
    let cells = this.store.get("cells");
    const cell = cells?.get(id)?.toJS();
    if (cell == null) {
      return;
    }
    const data = await client.moreOutput(id);
    if (data == null) {
      throw Error("Additional output no longer available");
    }
    let more_output = this.store.get("more_output") ?? fromJS({});

    const handler = new OutputHandler({ cell });
    for (const mesg of data) {
      handler.process(mesg);
    }
    const mesg_list: any[] = [];
    let i = 0;
    while (cell.output?.[i] != null) {
      mesg_list.push(cell.output[i]);
      i++;
    }
    more_output = more_output.set(id, fromJS({ mesg_list, time: Date.now() }));
    this.setState({ more_output });
  };

  is_introspecting(): boolean {
    const actions = this.getFrameActions();
    return actions?.store?.get("introspect") != null;
  }

  introspect_close = () => {
    if (this.is_introspecting()) {
      this.getFrameActions()?.setState({ introspect: undefined });
    }
  };

  introspect_at_pos = async (
    code: string,
    detail_level: 0 | 1 = 0,
    pos: { ch: number; line: number },
  ): Promise<void> => {
    if (code === "") return; // no-op if there is no code (should never happen)
    await this.introspect(
      code,
      detail_level,
      codemirror_to_jupyter_pos(code, pos),
    );
  };

  private introspectRequest: number = 0;
  introspect = async (
    code: string,
    detail_level: 0 | 1,
    cursor_pos?: number,
  ): Promise<Map<string, any> | undefined> => {
    this.introspectRequest++;
    const req = this.introspectRequest;
    if (cursor_pos == null) {
      cursor_pos = code.length;
    }
    cursor_pos = js_idx_to_char_idx(cursor_pos, code);

    let introspect;
    try {
      introspect = await this.askKernel((api) =>
        api.introspect({
          path: this.path,
          code,
          cursor_pos,
          detail_level,
        }),
      );
      if (introspect == null) return;
      if (introspect.status !== "ok") {
        introspect = { error: "completion failed" };
      }
      delete introspect.status;
    } catch (err) {
      introspect = { error: err };
    }
    if (this.introspectRequest > req) return;
    this.getFrameActions()?.setState({ introspect });
    return introspect; // convenient / useful, e.g., for use by whiteboard.
  };

  clear_introspect = (): void => {
    this.introspectRequest =
      (this.introspectRequest != null ? this.introspectRequest : 0) + 1;
    this.getFrameActions()?.setState({ introspect: undefined });
  };

  /*
  complete:

  Attempt to fetch completions for give code and cursor_pos
  If successful, the completions are put in store.get('completions') and looks
  like this (as an immutable map):
     cursor_end   : 2
     cursor_start : 0
     matches      : ['the', 'completions', ...]
     status       : "ok"
     code         : code
     cursor_pos   : cursor_pos

  If not successful, result is:
     status       : "error"
     code         : code
     cursor_pos   : cursor_pos
     error        : 'an error message'

  Only the most recent fetch has any impact, and calling
  clear_complete() ensures any fetch made before that
  is ignored.

  // Returns true if a dialog with options appears, and false otherwise.
  */
  private completeRequest = 0;
  complete = async (
    code: string,
    pos?: { line: number; ch: number } | number,
    id?: string,
    offset?: any,
  ): Promise<boolean> => {
    this.completeRequest++;
    const req = this.completeRequest;
    this.setState({ complete: undefined });

    // pos can be either a {line:?, ch:?} object as in codemirror,
    // or a number.
    let cursor_pos;
    if (pos == null || typeof pos == "number") {
      cursor_pos = pos;
    } else {
      cursor_pos = codemirror_to_jupyter_pos(code, pos);
    }
    cursor_pos = js_idx_to_char_idx(cursor_pos, code);

    const start = Date.now();
    let complete;
    try {
      complete = await this.askKernel((api) =>
        api.complete({ path: this.path, code, cursor_pos }),
      );
      if (complete == null) return false;
    } catch (err) {
      if (this.completeRequest > req) return false;
      this.setState({ complete: { error: err } });
      throw Error(`ignore -- ${err}`);
    }

    if (this.lastCursorMoveTime >= start) {
      // see https://github.com/sagemathinc/cocalc/issues/3611
      throw Error("ignore");
    }
    if (this.completeRequest > req) {
      // future completion or clear happened; so ignore this result.
      throw Error("ignore");
    }

    if (complete.status !== "ok") {
      this.setState({
        complete: {
          error: complete.error ? complete.error : "completion failed",
        },
      });
      return false;
    }

    if (complete.matches == 0) {
      return false;
    }

    delete complete.status;
    complete.base = code;
    complete.code = code;
    complete.pos = char_idx_to_js_idx(cursor_pos, code);
    complete.cursor_start = char_idx_to_js_idx(complete.cursor_start, code);
    complete.cursor_end = char_idx_to_js_idx(complete.cursor_end, code);
    complete.id = id;
    // Set the result so the UI can then react to the change.
    if (offset != null) {
      complete.offset = offset;
    }
    // For some reason, sometimes complete.matches are not unique, which is annoying/confusing,
    // and breaks an assumption in our react code too.
    // I think the reason is e.g., a filename and a variable could be the same.   We're not
    // worrying about that now.
    complete.matches = Array.from(new Set(complete.matches));
    // sort in a way that matches how JupyterLab sorts completions, which
    // is case insensitive with % magics at the bottom
    complete.matches.sort((x, y) => {
      const c = cmp(getCompletionGroup(x), getCompletionGroup(y));
      if (c) {
        return c;
      }
      return cmp(x.toLowerCase(), y.toLowerCase());
    });
    const i_complete = fromJS(complete);
    if (complete.matches && complete.matches.length === 1 && id != null) {
      // special case -- a unique completion and we know id of cell in which completing is given.
      this.select_complete(id, complete.matches[0], i_complete);
      return false;
    } else {
      this.setState({ complete: i_complete });
      return true;
    }
  };

  clear_complete = (): void => {
    this.completeRequest =
      (this.completeRequest != null ? this.completeRequest : 0) + 1;
    this.setState({ complete: undefined });
  };

  public select_complete(
    id: string,
    item: string,
    complete?: Map<string, any>,
  ): void {
    if (complete == null) {
      complete = this.store.get("complete");
    }
    this.clear_complete();
    if (complete == null) {
      return;
    }
    const input = complete.get("code");
    if (input != null && complete.get("error") == null) {
      const starting = input.slice(0, complete.get("cursor_start"));
      const ending = input.slice(complete.get("cursor_end"));
      const new_input = starting + item + ending;
      const base = complete.get("base");
      this.complete_cell(id, base, new_input);
    }
  }

  complete_cell = (id: string, base: string, new_input: string): void => {
    this.merge_cell_input(id, base, new_input);
  };

  set_cursor_locs = (locs: any[] = [], side_effect: boolean = false): void => {
    this.lastCursorMoveTime = Date.now();
    if (this.syncdb == null) {
      // syncdb not always set -- https://github.com/sagemathinc/cocalc/issues/2107
      return;
    }
    if (locs.length === 0) {
      // don't remove on blur -- cursor will fade out just fine
      return;
    }
    this._cursor_locs = locs; // remember our own cursors for splitting cell
    this.syncdb.set_cursor_locs(locs, side_effect);
  };

  private sendKernelSignal = async (
    signal = "SIGINT",
  ): Promise<KernelSignalResult | undefined> => {
    const api = webapp_client.project_client.conatApi(this.project_id);
    let result: KernelSignalResult | undefined;
    try {
      result = await api.jupyter.signal({ path: this.path, signal });
    } catch {}
    // (what is queued by now was run after this signal)
    this.clearCellRunStateKeepingRuns();
    return result;
  };

  signal = async (signal = "SIGINT"): Promise<void> => {
    this.cancelRuns(); // now, not when the project answers
    await this.sendKernelSignal(signal);
  };

  private getAuthoritativeKernelStatus = async (): Promise<
    KernelStatus | undefined
  > => {
    const api = webapp_client.project_client.conatApi(this.project_id);
    try {
      return await withTimeout(
        api.jupyter.getKernelStatus({ path: this.path }),
        2_000,
      );
    } catch {
      return undefined;
    }
  };

  // Kill the running kernel and does NOT start it up again.
  halt = async (): Promise<void> => {
    this.cancelRuns();
    await this.haltKernel();
  };

  private haltKernel = reuseInFlight(async (): Promise<void> => {
    if (this.restartKernelOnClose != null && this.jupyter_kernel != null) {
      this.jupyter_kernel.removeListener("closed", this.restartKernelOnClose);
      delete this.restartKernelOnClose;
    }
    this.clearCellRunStateKeepingRuns();
    const signalResult = await this.sendKernelSignal("SIGKILL");
    // Wait a little, since SIGKILL has to really happen on backend,
    // and server has to respond and change state.
    const not_running = (): boolean => {
      if (this._state === "closed") return true;
      return this.get_runtime_setting("backend_state") != "running";
    };
    let nextAuthoritativeCheck = Date.now() + 1_000;
    let authoritativeCheckDelay = 1_000;
    try {
      await until(
        async () => {
          if (not_running()) {
            return true;
          }
          if (Date.now() < nextAuthoritativeCheck) {
            return false;
          }
          const status = await this.getAuthoritativeKernelStatus();
          if (
            isKernelStopConfirmed({
              status,
              targetIdentity: signalResult?.identity,
            })
          ) {
            return true;
          }
          authoritativeCheckDelay = Math.min(
            authoritativeCheckDelay * 2,
            5_000,
          );
          nextAuthoritativeCheck = Date.now() + authoritativeCheckDelay;
          return false;
        },
        { start: 250, decay: 1, min: 250, max: 250, timeout: 30_000 },
      );
      // worked -- and also no need to show "kernel got killed" message since this was intentional.
      this.set_error("");
    } catch (err) {
      const status = await this.getAuthoritativeKernelStatus();
      if (
        isKernelStopConfirmed({
          status,
          targetIdentity: signalResult?.identity,
        })
      ) {
        this.set_error("");
        return;
      }
      console.warn("Jupyter kernel stop was not confirmed in time", {
        err,
        status,
        targetIdentity: signalResult?.identity,
      });
      this.set_error("");
      alert_message({
        type: "warning",
        title: "Kernel stop is still pending",
        message:
          "CoCalc asked the kernel to stop, but the project did not confirm it within 30 seconds. If the notebook continues working normally, no action is needed.",
      });
    }
  });

  restart = async (): Promise<void> => {
    this.cancelRuns();
    await this.restartKernel();
  };

  private restartKernel = reuseInFlight(async (): Promise<void> => {
    await this.haltKernel();
    if (this.is_closed()) return;
    this.clearCellRunStateKeepingRuns();
  });

  shutdown = reuseInFlight(async (): Promise<void> => {
    if (this.is_closed()) return;
    await this.signal("SIGKILL");
    if (this.is_closed()) return;
    this.clearCellRunStateKeepingRuns();
  });

  // (starts the kernel)
  getConnectionFile = async (): Promise<string> => {
    const file = await this.askKernel((api) =>
      api.getConnectionFile({ path: this.path }),
    );
    if (file == null) {
      throw Error("The VM of this notebook's kernel is not known to be ready.");
    }
    return file;
  };

  private readIpynbFromDisk = async (): Promise<DiskIpynbRead> => {
    const content = Buffer.from(await this.syncdb.fs.readFile(this.path));
    const text = content.toString();
    const sha256 = sha256Utf8(text)?.sha256;
    if (content.length == 0) {
      return { bytes: 0, text, sha256 };
    }
    return {
      bytes: content.length,
      text,
      ipynb: JSON.parse(text),
      sha256,
    };
  };

  // What is on disk, by the hash of its UTF-8-decoded contents (as the server
  // hashes it; never parsed, so a malformed file still has a state): absent
  // only on ENOENT; any other error is thrown.  Distinct invalid UTF-8 byte
  // streams can decode alike and so get the same hash.
  private readIpynbDiskState = async (): Promise<IpynbDiskState> => {
    let content: Buffer;
    try {
      content = Buffer.from(await this.syncdb.fs.readFile(this.path));
    } catch (err: any) {
      if (err?.code == "ENOENT") return { absent: true };
      throw err;
    }
    const sha256 = sha256Utf8(content.toString())?.sha256;
    if (!sha256) throw Error(`unable to hash ${this.path}`);
    return { sha256 };
  };

  // C3: the notebook is saved only over the file it last loaded or saved (or
  // the newest save any client of it recorded), never over a change another
  // writer (Sagebrush, JupyterLab, a terminal) made meanwhile: that is a
  // conflict the user resolves (resolveIpynbSaveConflict).  With no file it
  // is created exclusively; with nothing known about the file, no save is
  // made: it asks (fail closed).
  // What this notebook last saw on disk (loaded or saved), or undefined if
  // not established: then no save is made (fail closed) until the user
  // chooses (the conflict dialog).
  private ipynbDiskState?: IpynbDiskState;
  private ipynbSaveConflict?: { diskSha256?: string };
  // a save adopted another client's newest save as its base in this flush
  private ipynbAdoptedInFlush = false;

  private setIpynbDiskBase = (sha256?: string): void => {
    if (sha256) this.ipynbDiskState = { sha256 };
  };

  // undefined: no state known, so no save
  private ipynbSaveCondition = (): JupyterSaveIpynbCondition | undefined => {
    const bases = new Set<string>();
    const state = this.ipynbDiskState;
    if (state?.sha256) bases.add(state.sha256);
    // another client's save is no conflict: only the newest, so the bytes of
    // an older save written again later (a git checkout) are one
    const newest = this.getIpynbSaves()[0]?.sha256;
    if (newest) bases.add(newest);
    if (state?.absent) {
      // created by this save, never replacing a file that appeared meanwhile
      return { createOnly: true };
    }
    return bases.size > 0 ? { ifDiskSha256: [...bases] } : undefined;
  };

  private raiseIpynbSaveConflict = (diskSha256?: string): void => {
    this.ipynbSaveConflict = { diskSha256 };
    this.hasUnsavedChanges = true;
    this.saveIpynbRequested = false;
    this.runDebug("ipynb.save.conflict", { diskSha256 });
    this.setState({
      ipynb_save_conflict: { disk_sha256: diskSha256, dismissed: false },
    });
  };

  private clearIpynbSaveConflict = (): void => {
    if (this.ipynbSaveConflict == null) return;
    this.ipynbSaveConflict = undefined;
    this.setState({ ipynb_save_conflict: undefined });
  };

  // A pending conflict resolves itself when what is on disk now is no
  // conflict any more: another client of this notebook overwrote it (its
  // save is the newest recorded) or reloaded it (the live notebook matches).
  private ipynbSaveConflictResolved = async (): Promise<boolean> => {
    let read: DiskIpynbRead;
    try {
      read = await this.readIpynbFromDisk();
    } catch {
      return false;
    }
    const newest = this.getIpynbSaves()[0]?.sha256;
    if (
      (read.sha256 != null && read.sha256 === newest) ||
      (await this.diskContentMatchesRtc(read)).matches
    ) {
      this.setIpynbDiskBase(read.sha256);
      this.clearIpynbSaveConflict();
      return true;
    }
    return false;
  };

  resolveIpynbSaveConflict = async (
    choice: IpynbSaveConflictChoice,
  ): Promise<string | undefined> => {
    if (this.isClosed()) return;
    switch (choice) {
      case "cancel":
        // nothing is saved until the conflict is resolved
        if (this.ipynbSaveConflict != null) {
          this.setState({
            ipynb_save_conflict: {
              disk_sha256: this.ipynbSaveConflict.diskSha256,
              dismissed: true,
            },
          });
        }
        return;
      case "overwrite": {
        // over what is on disk now, read again (it may have changed again):
        // a failed read leaves the conflict pending
        this.ipynbDiskState = await this.readIpynbDiskState();
        this.clearIpynbSaveConflict();
        await this.saveIpynb();
        return;
      }
      case "reload": {
        await this.reloadIpynbForConflict();
        return;
      }
      case "copy": {
        const ipynb = await this.toIpynb();
        if (ipynb == null) throw Error("notebook is not loaded");
        const path = await this.saveIpynbCopy(ipynb);
        try {
          // this notebook then shows the file as it is on disk
          await this.reloadIpynbForConflict();
        } catch (err) {
          throw Error(`your version was saved as ${path}, but ${err}`);
        }
        return path;
      }
    }
  };

  // Reload, dropping the live notebook's unsaved changes: an empty file is an
  // empty notebook; a deleted one leaves the conflict pending.
  private reloadIpynbForConflict = async (): Promise<void> => {
    let read: DiskIpynbRead;
    try {
      read = await this.readIpynbFromDisk();
    } catch (err: any) {
      if (err?.code == "ENOENT") {
        throw Error(
          "the file was deleted: choose Overwrite to save this notebook to it again",
        );
      }
      throw err;
    }
    if (read.bytes == 0) {
      await this.setToIpynb(EMPTY_IPYNB);
      this.setIpynbDiskBase(read.sha256);
      this.clearIpynbSaveConflict();
      this.markIpynbSaved();
      return;
    }
    this.clearIpynbSaveConflict();
    await this.loadFromDisk({ diskRead: read });
  };

  reopenIpynbSaveConflict = (): void => {
    if (this.ipynbSaveConflict == null) return;
    this.setState({
      ipynb_save_conflict: {
        disk_sha256: this.ipynbSaveConflict.diskSha256,
        dismissed: false,
      },
    });
  };

  // The live notebook saved under a new name next to the file: "a (copy).ipynb",
  // "a (copy 2).ipynb", ... -- created exclusively, never replacing a file.
  private saveIpynbCopy = async (ipynb: object): Promise<string> => {
    const { head, tail } = path_split(this.path);
    const stem = tail.replace(/\.ipynb$/i, "");
    for (let n = 1; n <= MAX_IPYNB_COPY_NAMES; n++) {
      const name = `${stem} (copy${n == 1 ? "" : ` ${n}`}).ipynb`;
      const path = head ? `${head}/${name}` : name;
      try {
        await this.syncdb.fs.jupyterSaveIpynb!(path, ipynb, {
          createOnly: true,
        });
        return path;
      } catch (err: any) {
        if (err?.code != "ETAG_MISMATCH") throw err;
      }
    }
    throw Error(`no free name for a copy of ${this.path}`);
  };

  private diskContentMatchesRtc = async (
    preloadedDiskRead?: DiskIpynbRead,
  ): Promise<{
    matches: boolean;
    diskRead: DiskIpynbRead;
  }> => {
    const diskRead = preloadedDiskRead ?? (await this.readIpynbFromDisk());
    if (diskRead.bytes == 0) {
      return { matches: false, diskRead };
    }
    const normalizedDisk = normalizePortableIpynbForComparison(diskRead.ipynb);
    const rtcText = JSON.stringify(await this.toIpynb(), undefined, 2);
    return {
      matches: JSON.stringify(normalizedDisk, undefined, 2) === rtcText,
      diskRead,
    };
  };

  // load the ipynb version of this notebook from disk
  loadFromDisk = async ({
    diskRead,
    expectedRtcVersion,
    skipIf,
  }: {
    diskRead?: DiskIpynbRead;
    expectedRtcVersion?: string;
    // Checked after the (slow) import, just before the live cells are
    // replaced.
    skipIf?: () => boolean;
  } = {}) => {
    this.runDebug("ipynb.load.start");
    const read = diskRead ?? (await this.readIpynbFromDisk());
    if (read.bytes == 0) {
      // support empty file to make creating new easy
      this.setIpynbDiskBase(read.sha256);
      this.runDebug("ipynb.load.empty");
      return;
    }
    const imported = await this.syncdb.fs.jupyterImportIpynb!(read.ipynb);
    // Every open tab loads a change of the file, often at the same moment.
    const ipynb = withDeterministicCellIds(imported.ipynb);
    if (
      expectedRtcVersion != null &&
      (this.hasPendingIpynbChanges() ||
        this.getRtcVersion() !== expectedRtcVersion)
    ) {
      this.runDebug("ipynb.load.skipped.rtc_changed", {
        expectedRtcVersion,
        actualRtcVersion: this.getRtcVersion(),
      });
      if (this.saveIpynbInFlight == null) {
        await this.saveIpynb();
      }
      return;
    }
    if (skipIf?.()) {
      this.runDebug("ipynb.load.skipped.by_predicate");
      return;
    }
    // Checked again at the last moment, inside setToIpynb, after its own
    // asynchronous step: what arrives in between must not be overwritten.
    const applied =
      skipIf == null
        ? await this.setToIpynb(ipynb)
        : await this.setToIpynb(ipynb, false, { skipIf });
    if (applied === false) {
      this.runDebug("ipynb.load.skipped.by_predicate");
      return;
    }
    // the live notebook now is this file
    this.setIpynbDiskBase(read.sha256);
    this.clearIpynbSaveConflict();
    this.markIpynbSaved();
    this.runDebug("ipynb.load.done", { bytes: read.bytes });
    // good time to refresh status
    await this.refreshKernelStatus();
  };

  public savedVersion: number = 0;
  private getRtcVersion = (): string | undefined => {
    try {
      return this.syncdb?.newestVersion?.();
    } catch {
      return;
    }
  };

  public hasPendingIpynbChanges = (): boolean => {
    return (
      this.hasUnsavedChanges ||
      this.syncdb?.has_uncommitted_changes?.() === true
    );
  };

  private markIpynbSaved = (): void => {
    this.hasUnsavedChanges = false;
    const has_uncommitted_changes =
      this.syncdb?.has_uncommitted_changes?.() === true;
    const has_unsaved_changes = has_uncommitted_changes;
    this.setState({ has_unsaved_changes, has_uncommitted_changes });
    this.store.emit("has-unsaved-changes", has_unsaved_changes);
  };

  private saveIpynbOnce = async (): Promise<void> => {
    if (this.isClosed() || this.syncdb?.get_state() != "ready") return;

    this.runDebug("ipynb.save.start");
    const versionBeforeSnapshot = this.getRtcVersion();
    const ipynb = await this.toIpynb();
    if (this.isClosed()) return;
    if (ipynb == null) {
      throw Error("notebook is not loaded");
    }
    const snapshotVersion = this.getRtcVersion();
    if (snapshotVersion !== versionBeforeSnapshot) {
      this.hasUnsavedChanges = true;
      this.saveIpynbRequested = true;
      this.runDebug("ipynb.save.retry.snapshot_changed", {
        versionBeforeSnapshot,
        snapshotVersion,
      });
      return;
    }
    if (
      this.ipynbSaveConflict != null &&
      !(await this.ipynbSaveConflictResolved())
    ) {
      // not saved until the user resolves the conflict
      this.hasUnsavedChanges = true;
      this.runDebug("ipynb.save.blocked.conflict");
      return;
    }
    let result: JupyterSaveIpynbResult;
    try {
      const condition = this.ipynbSaveCondition();
      if (condition == null) {
        // what is on disk isn't known: never save over it blindly
        this.raiseIpynbSaveConflict();
        return;
      }
      result = await this.syncdb.fs.jupyterSaveIpynb!(
        this.path,
        ipynb,
        condition,
      );
    } catch (err: any) {
      if (err?.code == "ETAG_MISMATCH") {
        const newest = this.getIpynbSaves()[0]?.sha256;
        if (
          !this.ipynbAdoptedInFlush &&
          err.diskSha256 != null &&
          err.diskSha256 === newest
        ) {
          // what is on disk is another client's newest save (e.g. it created
          // the file first): no conflict, save over that -- once per flush;
          // a second mismatch asks the user
          this.ipynbAdoptedInFlush = true;
          this.setIpynbDiskBase(newest);
          this.hasUnsavedChanges = true;
          this.saveIpynbRequested = true;
          return;
        }
        this.raiseIpynbSaveConflict(err.diskSha256);
        return;
      }
      throw err;
    }
    if (this.isClosed()) return;
    this.setIpynbDiskBase(result.sha256);
    // Recorded even if the notebook changed meanwhile: the file is then older
    // than the live notebook, which must never import it.
    this.recordIpynbSave(result);
    const versionAfterSave = this.getRtcVersion();
    if (versionAfterSave !== snapshotVersion) {
      // The file now contains an older snapshot. Keep the notebook dirty and
      // immediately save the newer RTC state instead of letting the resulting
      // filesystem event import the stale snapshot.
      this.hasUnsavedChanges = true;
      this.saveIpynbRequested = true;
      this.runDebug("ipynb.save.retry.rtc_changed", {
        snapshotVersion,
        versionAfterSave,
      });
      return;
    }
    if (result.converted) {
      await this.setToIpynb(result.ipynb);
      if (this.isClosed()) return;
    }
    this.markIpynbSaved();
    this.runDebug("ipynb.save.done", { bytes: result.bytes });
  };

  private flushIpynbSaves = async (): Promise<void> => {
    try {
      // Never write the notebook before its initial load from the file has
      // settled: until then the live notebook can be empty or partial, and
      // saving it replaced the file (a 99-byte save over a whole notebook, in
      // a customer report).  The pending load then found nothing to load.  Once
      // settled, the save writes what was loaded or chosen.
      if (!this.initialSourceDone) await this.initialSourceSettled;
      this.ipynbAdoptedInFlush = false;
      while (this.saveIpynbRequested && !this.isClosed()) {
        this.saveIpynbRequested = false;
        await this.saveIpynbOnce();
      }
    } finally {
      this.saveIpynbInFlight = undefined;
      // A request can arrive after the loop condition but before cleanup.
      if (this.saveIpynbRequested && !this.isClosed()) {
        await this.saveIpynb();
      }
    }
  };

  saveIpynb = async (): Promise<void> => {
    this.saveIpynbRequested = true;
    if (this.saveIpynbInFlight == null) {
      this.saveIpynbInFlight = this.flushIpynbSaves();
    }
    await this.saveIpynbInFlight;
  };

  setIpynbFromRawEditor = async (ipynb: object): Promise<void> => {
    // setToIpynb replaces the cells directly, without the read_only check of
    // ordinary edits.  Before the initial source has settled the raw JSON
    // shows the preview or nothing, so an edit there would become the
    // notebook (and look like another client's load); it is ignored, not
    // replayed later from that stale snapshot.
    if (!this.initialSourceDone || this.store?.get("read_only")) {
      this.runDebug("raw_editor.change.ignored", {
        settled: this.initialSourceDone,
      });
      return;
    }
    const imported = await this.syncdb.fs.jupyterImportIpynb!(ipynb);
    await this.setToIpynb(imported.ipynb);
  };

  // A file on disk that a client of this notebook saved is never imported:
  // its mtime can be newer than the last live change although its content is
  // older (a save that finished writing after a newer edit arrived), and
  // importing it would erase that edit. The live notebook is saved instead.
  // Only external edits of the file are imported.
  private diskIsIpynbSave = async (
    read: DiskIpynbRead,
    patchSeq?: number,
  ): Promise<boolean> => {
    if (read.bytes == 0 || this.syncdb.get_one?.({ type: "cell" }) == null) {
      // Nothing live to lose.
      return false;
    }
    const mtimeMs = await this.getDiskMtimeMs();
    if (!(await this.isIpynbSave({ text: read.text, mtimeMs }))) {
      this.runDebug("watch.load.not_own_save", () => {
        const saves = this.getIpynbSaves();
        return {
          patchSeq,
          mtimeMs,
          saves: saves.length,
          newestSaveMtimeMs: saves[0]?.mtimeMs,
          newestSavedAt: saves[0]?.savedAt,
        };
      });
      return false;
    }
    this.runDebug("watch.load.skipped.own_save", { patchSeq, mtimeMs });
    // a client of this notebook saved it: no conflict to save over it
    this.setIpynbDiskBase(read.sha256);
    if (this.saveIpynbInFlight == null) {
      void this.saveIpynb().catch((err) => {
        this.runDebug("ipynb.save.failed", { err: `${err}` });
      });
    }
    return true;
  };

  private isIpynbDeleted = false;
  private watchLoadFromDisk = async ({
    patch,
    patchSeq,
    diskRead,
    initial = false,
    intoEmptyRtc = false,
  }: {
    patch?;
    patchSeq?: number;
    diskRead?: DiskIpynbRead;
    initial?: boolean;
    // The initial load chose the file because the live notebook was empty.
    // If another client loaded it meanwhile (users may already have edited
    // it there), importing the older read again would replace their edits,
    // so this client keeps the live notebook.  Before settling no local
    // edit can add a cell (every cell write checks read_only), so any cell
    // is another client's.  Clients that load at the very same moment write
    // the same cells, by withDeterministicCellIds.
    intoEmptyRtc?: boolean;
  } = {}) => {
    this.runDebug("watch.load.start", () => ({
      patchSeq,
      ...this.summarizePatch(patch),
    }));
    try {
      if (!initial) {
        if (this.hasPendingIpynbChanges()) {
          this.runDebug("watch.load.skipped.rtc_dirty", { patchSeq });
          // A local save can emit its filesystem event before its RPC response
          // reaches this browser. That in-flight save will perform its own RTC
          // version check and retry if needed; requesting another save here
          // would turn every local save event into a save loop.
          if (this.saveIpynbInFlight == null) {
            await this.saveIpynb();
          }
          return;
        }
        const expectedRtcVersion = this.getRtcVersion();
        const { matches, diskRead: read } =
          await this.diskContentMatchesRtc(diskRead);
        if (
          this.hasPendingIpynbChanges() ||
          this.getRtcVersion() !== expectedRtcVersion
        ) {
          this.runDebug("watch.load.skipped.rtc_changed", { patchSeq });
          if (this.saveIpynbInFlight == null) {
            await this.saveIpynb();
          }
          return;
        }
        if (matches) {
          this.isIpynbDeleted = false;
          // the file is the live notebook: a base for its next save
          this.setIpynbDiskBase(read.sha256);
          this.runDebug("watch.load.skipped.matches_rtc", { patchSeq });
          return;
        }
        if (await this.diskIsIpynbSave(read, patchSeq)) return;
        await this.loadFromDisk({
          diskRead: read,
          expectedRtcVersion,
        });
      } else {
        // Initial source selection has already compared disk and RTC mtimes.
        const hydratedByPeer = () =>
          intoEmptyRtc && this.syncdb.get_one({ type: "cell" }) != null;
        if (hydratedByPeer()) {
          // The file was loaded (by another client): a success, as below.
          this.isIpynbDeleted = false;
          this.runDebug("watch.initial_load.skipped.hydrated_by_peer");
          return;
        }
        let read = diskRead;
        if (read == null) {
          try {
            read = await this.readIpynbFromDisk();
          } catch (err: any) {
            if (intoEmptyRtc && err?.code == "ENOENT") {
              // A new notebook with no file yet: nothing to load.  Its first
              // save creates the file (createOnly), and is refused if another
              // program created it meanwhile.
              this.ipynbDiskState = { absent: true };
              this.isIpynbDeleted = false;
              this.runDebug("watch.initial_load.no_file");
              return;
            }
            throw err;
          }
        }
        if (await this.diskIsIpynbSave(read, patchSeq)) return;
        await this.loadFromDisk({
          diskRead: read,
          skipIf: hydratedByPeer,
        });
      }
      // Disk notebooks contain native attachment bytes, whereas the live
      // syncdoc contains global blob URLs. Authoritative reload must therefore
      // run through the project-host converter instead of applying patches.
      this.isIpynbDeleted = false;
      this.runDebug("watch.load.full.done", { patchSeq });
    } catch (err) {
      this.isIpynbDeleted = true;
      this.runDebug("watch.load.full.failed", { patchSeq });
      if (initial) {
        // Initial hydration is the authority handoff from the ipynb file to
        // Patchflow. Do not report a failed import as complete: watchIpynb
        // must keep retrying instead of enabling the empty-cell fallback,
        // which could otherwise save an empty notebook over the disk file.
        throw err;
      }
    }
  };

  // TODO: The following code is very similar to code in
  // @cocalc/sync/editor/generic/sync-doc
  // and it seems to work very well.  After writing some more
  // tests, I should refactor it into a separate module that both use.
  private fileWatcher?: WatchIterator;
  private getRtcLastChangedMs = (): number | undefined => {
    try {
      const value = this.syncdb?.last_changed?.();
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return;
      }
      return value;
    } catch {
      return;
    }
  };

  private getDiskMtimeMs = async (): Promise<number | undefined> => {
    try {
      const stats = await this.syncdb.fs.stat(this.path);
      const value = (stats as any)?.mtimeMs;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return;
      }
      return value;
    } catch {
      return;
    }
  };

  watchIpynb = async (rtcLastChangedMsAtReady?: number) => {
    this.noteOpenInitPhase("watch_start");
    this.runDebug("watch.start");
    const done = () => this.isClosed();
    if (done()) {
      this.settleInitialSource();
      return;
    }
    const hasRtcCells = this.syncdb.get_one({ type: "cell" }) != null;
    const rtcLastChangedMs =
      typeof rtcLastChangedMsAtReady === "number" &&
      Number.isFinite(rtcLastChangedMsAtReady) &&
      rtcLastChangedMsAtReady > 0
        ? rtcLastChangedMsAtReady
        : this.getRtcLastChangedMs();
    const diskMtimeMs = await this.getDiskMtimeMs();
    let decision = decideInitialWatchSource({
      hasRtcCells,
      rtcLastChangedMs,
      diskMtimeMs,
    });
    let preloadedDiskRead: DiskIpynbRead | undefined = undefined;
    if (
      decision.reason === "disk_newer_than_rtc" ||
      (decision.reason === "rtc_newer_or_equal" && this.hasUnsavedChanges)
    ) {
      const expectedRtcVersion = this.getRtcVersion();
      try {
        const { matches, diskRead } = await this.diskContentMatchesRtc();
        preloadedDiskRead = diskRead;
        const rtcVersionStable = this.getRtcVersion() === expectedRtcVersion;
        if (rtcVersionStable) {
          decision = refineInitialWatchSourceDecision({
            decision,
            diskContentMatchesRtc: matches,
          });
          if (matches) {
            this.markIpynbSaved();
          }
        }
        this.runDebug("watch.initial_load.disk_compare", {
          matched: matches,
          bytes: diskRead.bytes,
          rtcVersionStable,
        });
      } catch (err) {
        this.runDebug("watch.initial_load.disk_compare.failed", {
          err: `${err}`,
        });
      }
    }
    this.runDebug("watch.initial_load.decision", {
      hasRtcCells,
      rtcLastChangedMs,
      diskMtimeMs,
      loadFromDisk: decision.loadFromDisk,
      reason: decision.reason,
    });
    this.noteOpenInitPhase("initial_source_decision", {
      hasRtcCells,
      rtcLastChangedMs,
      diskMtimeMs,
      loadFromDisk: decision.loadFromDisk,
      reason: decision.reason,
    });
    if (decision.loadFromDisk) {
      await until(
        async () => {
          if (this.isClosed()) return true;
          try {
            await this.watchLoadFromDisk({
              diskRead: preloadedDiskRead,
              initial: true,
              intoEmptyRtc: decision.reason === "rtc_empty",
            });
            this.runDebug("watch.initial_load.done");
            this.noteOpenInitPhase("initial_load_done", {
              mode: "disk",
              reason: decision.reason,
            });
            this.maybeLogFirstVisibleCell("disk_load");
            return true;
          } catch (err) {
            this.runDebug("watch.initial_load.failed", { err: `${err}` });
            console.warn(`Issue watching ipynb file`, err);
            return false;
          }
        },
        { min: 3000 },
      );
    } else {
      // The live history is kept: the file as it is now is what this
      // notebook's next save may replace (and nothing written after this).
      if (preloadedDiskRead?.sha256) {
        this.setIpynbDiskBase(preloadedDiskRead.sha256);
      } else {
        try {
          this.ipynbDiskState = await this.readIpynbDiskState();
        } catch (err) {
          // unknown: the first save asks instead of writing
          this.runDebug("watch.initial_load.disk_state.failed", {
            err: `${err}`,
          });
        }
      }
      this.runDebug("watch.initial_load.skipped", {
        reason: decision.reason,
        hasRtcCells,
        rtcLastChangedMs,
        diskMtimeMs,
      });
      this.noteOpenInitPhase("initial_load_skipped", {
        reason: decision.reason,
      });
      this.maybeLogFirstVisibleCell("rtc");
    }
    this.settleInitialSource();
    if (done()) return;
    // if no kernel, let use select one:
    this.initKernel();
    // An empty notebook stays empty (no cell is stored) until the user starts
    // editing; see createFirstCell.

    const fs = this.syncdb.fs;

    await until(
      async () => {
        if (done()) return true;
        try {
          this.fileWatcher = await fs.watch(this.path, {
            // Use shared (non-unique) watch mode so we receive every event,
            // including those flagged "ignore" during write windows.
            // Unique mode can drop events entirely while ignoreUntil is active.
            unique: false,
            patch: true,
          });
          this.runDebug("watch.stream.opened");
          this.noteOpenInitPhase("watch_stream_opened");
          this.maybeLogOpenInitSummary("watch_stream_opened");
          for await (const { event, ignore, patch, patchSeq } of this
            .fileWatcher) {
            if (done()) return true;
            this.runDebug("watch.event", () => ({
              event,
              ignore,
              patchSeq,
              ...this.summarizePatch(patch),
            }));
            if (event == "unlink") {
              // deleted
              this.runDebug("watch.event.unlink");
              break;
            }
            if (ignore) {
              this.runDebug("watch.event.ignore-flagged", { patchSeq });
            }
            await this.watchLoadFromDisk({ patch, patchSeq });
          }
        } catch (err) {
          this.runDebug("watch.stream.failed", { err: `${err}` });
        }
        // check if file was deleted
        void this.signalIfFileDeleted().catch((err) => {
          this.runDebug("watch.delete-check.failed", { err: `${err}` });
        });
        this.fileWatcher?.close();
        this.runDebug("watch.stream.closed");
        delete this.fileWatcher;
        return false;
      },
      {
        min: WATCH_RECREATE_WAIT,
        max: WATCH_RECREATE_WAIT,
      },
    );
  };

  private signalIfFileDeleted = async (): Promise<void> => {
    if (this.isClosed()) return;
    const syncdb = this.syncdb;
    const fs = syncdb.fs;
    const path = this.path;
    const opts = syncdb.opts;
    const start = Date.now();
    const threshold = opts.deletedThreshold ?? DELETED_THRESHOLD;
    const interval = opts.deletedCheckInterval ?? DELETED_CHECK_INTERVAL;
    while (!this.isClosed() && this.syncdb === syncdb) {
      try {
        if (await fs.exists(path)) {
          // file definitely exists right now -- NOT deleted.
          return;
        }
        // file definitely does NOT exist right now.
      } catch {
        // network not working or project off -- no way to know.
        return;
      }
      if (this.isClosed() || this.syncdb !== syncdb) {
        return;
      }
      const elapsed = Date.now() - start;
      if (elapsed > threshold) {
        // out of time to appear again, and definitely concluded
        // it does not exist above
        // file still doesn't exist -- consider it deleted -- browsers
        // should close the tab and possibly notify user.
        if (!this.isIpynbDeleted) {
          this.isIpynbDeleted = true;
          this.syncdb.emit("deleted");
        }
        return;
      }
      await delay(Math.min(interval, threshold - elapsed));
    }
  };
}

function getCompletionGroup(x: string): number {
  switch (x[0]) {
    case "_":
      return 1;
    case "%":
      return 2;
    default:
      return 0;
  }
}

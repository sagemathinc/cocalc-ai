/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import type { FilesystemClient } from "@cocalc/conat/files/fs";
import type { AccountProjectListWindowRow } from "@cocalc/conat/hub/api/projects";
import {
  jupyterClient,
  type JupyterClient,
  type OutputMessage,
} from "@cocalc/conat/project/jupyter/run-code";
import {
  openJupyterLiveRunStore,
  type JupyterLiveRunSnapshot,
} from "@cocalc/conat/project/jupyter/live-run";
import type { KernelStatus } from "@cocalc/conat/project/api/jupyter";
import {
  editJournalAvailable,
  saveNotebookJournal,
  type NotebookJournalSaveRequest,
} from "@cocalc/conat/project/edit-journal";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { checked_notebook_three_way_merge } from "@cocalc/util/jupyter/merge";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ForwardedRef,
  type RefCallback,
} from "react";
import CodeMirrorEditor, {
  type CodeMirrorEditorHandle,
  type CodeMirrorShortcut,
} from "./codemirror-editor";
import {
  isRefusedSave,
  JournalSaves,
  SaveNeedsReview,
  UNCONFIRMED_MERGE,
  UNCONFIRMED_SAVE,
  wasSavedBeforeConflict,
} from "./journal-saves";
import type { UltraliteSession } from "./session";
import {
  NotebookMarkdownCell,
  NotebookOutputView,
  notebookCodeLanguage,
  parseNotebook,
  sourceText,
  type NotebookCell,
  type NotebookDocument,
  type NotebookOutput,
} from "./notebook-view";
import type { NotebookBlobResolver } from "./notebook-blobs";
import { InlineAlert, LoadingState, OverflowMenu } from "./ui";
import useEditCheckpoint from "./use-edit-checkpoint";
import { ULTRALITE_BEFORE_NAVIGATE } from "./routes";
import {
  recordUltraliteFailure,
  recordUltraliteOutcome,
  recordUltraliteSurfaceReady,
} from "./telemetry";
import { sha256Text } from "./sha256";
import type {
  ExternalMergeHandle,
  ExternalMergeResult,
} from "./external-merge";
import {
  essentialDiagnosticErrorDetails,
  essentialDiagnosticsSnapshot,
  recordEssentialDiagnostic,
} from "./diagnostics";

const MAX_OUTPUT_TEXT = 100_000;
const MAX_OUTPUT_IMAGE = 7 * 1024 * 1024;

export function kernelStatusLabel(status: KernelStatus): string {
  if (status.backend_state === "off" || status.backend_state === "closed") {
    return "not started";
  }
  if (status.backend_state === "running") return status.kernel_state;
  return status.backend_state;
}

function cloneNotebook(notebook: NotebookDocument): NotebookDocument {
  return JSON.parse(JSON.stringify(notebook));
}

function normalizeNotebook(notebook: NotebookDocument): NotebookDocument {
  const value = cloneNotebook(notebook);
  value.nbformat ??= 4;
  value.nbformat_minor ??= 5;
  value.metadata ??= {};
  value.cells = value.cells.map((cell) => ({
    ...cell,
    id: cell.id || crypto.randomUUID(),
    metadata: cell.metadata ?? {},
    outputs: cell.cell_type === "code" ? (cell.outputs ?? []) : undefined,
    source: sourceText(cell.source),
  }));
  return value;
}

function serializeNotebook(notebook: NotebookDocument): string {
  return `${JSON.stringify(notebook, null, 1)}\n`;
}

/** Whether two notebooks have the same cells with the same text. The service
 * writes the rest, e.g. the metadata, in its own way. */
function sameCells(left: string, right: string): boolean {
  const key = (contents: string) =>
    JSON.stringify(
      parseNotebook(contents).cells.map((cell) => [
        cell.id,
        cell.cell_type,
        cellInput(cell),
      ]),
    );
  return key(left) === key(right);
}

function boundedText(value: unknown): string {
  const text = Array.isArray(value) ? value.join("") : `${value ?? ""}`;
  return text.length <= MAX_OUTPUT_TEXT
    ? text
    : `${text.slice(0, MAX_OUTPUT_TEXT)}\n[output truncated]`;
}

function boundedData(value: unknown): Record<string, string> | undefined {
  if (value == null || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  const result: Record<string, string> = {};
  if (data["text/plain"] != null) {
    result["text/plain"] = boundedText(data["text/plain"]);
  }
  for (const mime of ["image/png", "image/jpeg"] as const) {
    const image = `${data[mime] ?? ""}`.replace(/\s/g, "");
    if (image && image.length <= MAX_OUTPUT_IMAGE) result[mime] = image;
  }
  if (data["text/html"] != null || data["application/javascript"] != null) {
    result["text/html"] = "[unsafe rich output omitted]";
  }
  return Object.keys(result).length ? result : undefined;
}

export function notebookOutputFromMessage(
  message: OutputMessage,
): NotebookOutput | undefined {
  const content = message.content ?? {};
  switch (message.msg_type) {
    case "stream":
      return {
        output_type: "stream",
        name: `${content.name ?? "stdout"}`,
        text: boundedText(content.text),
      };
    case "error":
      return {
        output_type: "error",
        ename: `${content.ename ?? "Error"}`,
        evalue: boundedText(content.evalue),
        traceback: Array.isArray(content.traceback)
          ? content.traceback.map(boundedText)
          : [],
      };
    case "display_data":
    case "execute_result":
      return {
        output_type: message.msg_type,
        data: boundedData(content.data),
        execution_count:
          typeof content.execution_count === "number"
            ? content.execution_count
            : null,
        metadata:
          content.metadata && typeof content.metadata === "object"
            ? content.metadata
            : {},
      };
    default:
      return;
  }
}

function asText(value: string | Uint8Array): string {
  return typeof value === "string" ? value : new TextDecoder().decode(value);
}

function cellInput(cell: NotebookCell): string {
  return sourceText(cell.source);
}

function newNotebookCell(
  cellType: "code" | "markdown" | "raw" = "code",
): NotebookCell {
  return {
    cell_type: cellType,
    id: crypto.randomUUID(),
    metadata: {},
    outputs: cellType === "code" ? [] : undefined,
    source: "",
  };
}

export function insertNotebookCellBelow(
  notebook: NotebookDocument,
  index: number,
  cellType: "code" | "markdown" | "raw" = "code",
): { cellId: string; notebook: NotebookDocument } {
  const cell = newNotebookCell(cellType);
  const cells = [...notebook.cells];
  cells.splice(Math.min(index + 1, cells.length), 0, cell);
  return { cellId: cell.id!, notebook: { ...notebook, cells } };
}

function NotebookCellEditor({
  autoFocus,
  cell,
  editorRef,
  index,
  language,
  lineNumbers,
  onChange,
  onSave,
  path,
  readOnly,
  shortcuts,
}: {
  autoFocus: boolean;
  cell: NotebookCell;
  editorRef: RefCallback<CodeMirrorEditorHandle>;
  index: number;
  language?: ReturnType<typeof notebookCodeLanguage>;
  lineNumbers: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  path: string;
  readOnly: boolean;
  shortcuts: CodeMirrorShortcut[];
}) {
  // CodeMirror owns the live draft. Parent updates must not reset its history.
  const [initialValue] = useState(() => cellInput(cell));
  return (
    <CodeMirrorEditor
      ariaLabel={`Source for cell ${index + 1}`}
      autoFocus={autoFocus}
      className="ul-notebook-cm"
      initialValue={initialValue}
      language={cell.cell_type === "markdown" ? "markdown" : language}
      lineNumbers={lineNumbers}
      onChange={onChange}
      onCursorChange={() => undefined}
      onDirtyChange={() => undefined}
      onLanguageError={() => undefined}
      onSave={onSave}
      path={`${path}#${cell.id ?? index}`}
      readOnly={readOnly}
      ref={editorRef}
      shortcuts={shortcuts}
      spellCheck={cell.cell_type === "markdown"}
      wrap={cell.cell_type !== "code"}
    />
  );
}

interface NotebookEditorProps {
  baseContents: string;
  blobResolver?: NotebookBlobResolver;
  externalChanged?: boolean;
  filesystem: FilesystemClient;
  notebook: NotebookDocument;
  onDirtyChange?: (dirty: boolean) => void;
  onExternalConflict?: () => void;
  onReadOnlyView?: () => void;
  onSaved?: (notebook: NotebookDocument, contents: string) => void;
  path: string;
  project: AccountProjectListWindowRow;
  readOnly: boolean;
  session: UltraliteSession;
}

function NotebookEditor(
  {
    baseContents: initialBase,
    blobResolver,
    externalChanged = false,
    filesystem,
    notebook: initialNotebook,
    onDirtyChange,
    onExternalConflict,
    onReadOnlyView,
    onSaved,
    path,
    project,
    readOnly,
    session,
  }: NotebookEditorProps,
  ref: ForwardedRef<ExternalMergeHandle>,
) {
  const [notebook, setNotebook] = useState(() =>
    cloneNotebook(initialNotebook),
  );
  const [baseContents, setBaseContents] = useState(initialBase);
  const [dirty, setDirty] = useState(false);
  const [editRevision, setEditRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [refusedRevision, setRefusedRevision] = useState<number>();
  const [running, setRunning] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [mergeNeedsReview, setMergeNeedsReview] = useState(false);
  const [runningCell, setRunningCell] = useState<string>();
  const [kernelStatus, setKernelStatus] = useState("not started");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [lineNumbers, setLineNumbers] = useState(() => {
    try {
      const stored = window.localStorage.getItem(
        `cocalc-essential:jupyter-line-numbers:${session.accountId}:${project.project_id}:${path}`,
      );
      if (stored != null) return stored === "true";
    } catch {
      // Browser storage may be unavailable; the account preference still works.
    }
    return session.jupyterLineNumbers === true;
  });
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [editingMarkdownCells, setEditingMarkdownCells] = useState<Set<string>>(
    () => new Set(),
  );
  const jupyter = useRef<JupyterClient | undefined>(undefined);
  const cellEditors = useRef(new Map<string, CodeMirrorEditorHandle>());
  const pendingCellRebases = useRef(
    new Map<string, { base: string; value: string }>(),
  );
  const saves = useRef(new JournalSaves<NotebookJournalSaveRequest>());
  const completedLiveRunIds = useRef(new Set<string>());
  const directRunId = useRef<string | undefined>(undefined);
  const dirtyRef = useRef(dirty);
  const runningRef = useRef(running);
  const processLiveRuns = useRef<() => void>(() => undefined);
  const projectApi = useRef<
    Awaited<ReturnType<UltraliteSession["openProjectApi"]>>["api"] | undefined
  >(undefined);
  const notebookRef = useRef(notebook);
  dirtyRef.current = dirty;
  runningRef.current = running;
  notebookRef.current = notebook;
  const runningCellIndex = notebook.cells.findIndex(
    ({ id }) => id === runningCell,
  );

  useEffect(() => {
    recordEssentialDiagnostic("notebook", "opened", {
      cell_count: notebook.cells.length,
      read_only: readOnly,
    });
    return () => recordEssentialDiagnostic("notebook", "closed");
  }, []);

  useEffect(() => {
    recordEssentialDiagnostic("notebook", "state", {
      dirty,
      execution: running ? "running" : "idle",
      kernel: kernelStatus,
      running_cell: runningCellIndex >= 0 ? runningCellIndex + 1 : null,
      saving,
    });
  }, [dirty, kernelStatus, running, runningCellIndex, saving]);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const beforeNavigate = (event: Event) => {
      if (dirty && !window.confirm("Discard unsaved notebook changes?")) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener(ULTRALITE_BEFORE_NAVIGATE, beforeNavigate);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener(ULTRALITE_BEFORE_NAVIGATE, beforeNavigate);
    };
  }, [dirty]);

  useEffect(
    () => () => {
      jupyter.current?.close();
    },
    [],
  );

  useEffect(() => recordUltraliteSurfaceReady("notebook_execute"), []);

  const markEdited = () => {
    setDirty(true);
    setMergeNeedsReview(false);
    setEditRevision((value) => value + 1);
    setNotice(undefined);
  };

  const setMarkdownEditing = (cellKey: string, editing: boolean) => {
    setEditingMarkdownCells((current) => {
      const next = new Set(current);
      if (editing) next.add(cellKey);
      else next.delete(cellKey);
      return next;
    });
  };

  useImperativeHandle(
    ref,
    (): ExternalMergeHandle => ({
      mergeExternal(remoteContents): ExternalMergeResult {
        let baseNotebook: NotebookDocument;
        let remoteNotebook: NotebookDocument;
        try {
          baseNotebook = parseNotebook(baseContents);
          remoteNotebook = parseNotebook(remoteContents);
        } catch (err) {
          setConflict(true);
          setError(
            `The newer notebook could not be merged safely: ${err instanceof Error ? err.message : err}`,
          );
          return {
            clean: false,
            message: "The newer notebook could not be parsed safely.",
          };
        }
        const result = checked_notebook_three_way_merge({
          base: baseNotebook,
          local: notebook,
          remote: remoteNotebook,
        });
        if (!result.clean && saves.current.unconfirmed) {
          return { clean: false, message: UNCONFIRMED_MERGE };
        }
        if (!result.clean) {
          setConflict(true);
          setError(
            "Automatic notebook merging was unsafe because the same cell or notebook setting changed in both versions. Your draft is unchanged; use Full CoCalc to resolve the conflict.",
          );
          setNotice(undefined);
          return {
            clean: false,
            message:
              "Automatic notebook merging was unsafe. Your draft was retained unchanged.",
          };
        }
        if (remoteContents !== baseContents) {
          saves.current.abandon();
          setUnconfirmed(false);
        }
        const remoteCells = new Map(
          remoteNotebook.cells.flatMap((cell) =>
            cell.id ? [[cell.id, cell] as const] : [],
          ),
        );
        pendingCellRebases.current = new Map(
          result.merged.cells.flatMap((cell) =>
            cell.id
              ? [
                  [
                    cell.id,
                    {
                      base: sourceText(remoteCells.get(cell.id)?.source),
                      value: sourceText(cell.source),
                    },
                  ] as const,
                ]
              : [],
          ),
        );
        setBaseContents(remoteContents);
        setNotebook(cloneNotebook(result.merged));
        setEditorEpoch((value) => value + 1);
        setDirty(result.dirty);
        setConflict(false);
        setMergeNeedsReview(result.dirty);
        setError(undefined);
        setNotice(
          result.dirty
            ? "Disk changes were merged into your notebook draft. Review the result, then save it."
            : "The latest disk version is now loaded.",
        );
        return { clean: true, dirty: result.dirty };
      },
    }),
    [baseContents, notebook],
  );

  const updateCell = (index: number, patch: Partial<NotebookCell>) => {
    setNotebook((current) => ({
      ...current,
      cells: current.cells.map((cell, i) =>
        i === index ? { ...cell, ...patch } : cell,
      ),
    }));
    markEdited();
  };

  const openJournal = async () => {
    if (
      !project.host_id ||
      !session.accountId ||
      typeof session.openProjectHost !== "function"
    ) {
      return;
    }
    const { client } = await session.openProjectHost(
      project.project_id,
      project.host_id,
    );
    const target = {
      client,
      account_id: session.accountId,
      project_id: project.project_id,
    };
    if (!(await editJournalAvailable(target))) return;
    return async (request: NotebookJournalSaveRequest) =>
      (await saveNotebookJournal({ ...target, request })).contents;
  };

  // `sent` was saved, and `saved` is the file now. Changes since then, e.g. of
  // the text or the order of cells, stay in the draft as unsaved ones.
  const acceptSaved = (
    sent: string,
    saved: string,
    local: NotebookDocument,
  ): { notebook: NotebookDocument; unsaved: boolean } => {
    const localContents = serializeNotebook(local);
    const savedNotebook = parseNotebook(saved);
    if (localContents === sent) {
      for (const cell of savedNotebook.cells) {
        if (!cell.id) continue;
        cellEditors.current.get(cell.id)?.acknowledgeJournal(cellInput(cell));
      }
      setBaseContents(saved);
      setNotebook(savedNotebook);
      setDirty(false);
      setConflict(false);
      setMergeNeedsReview(false);
      onSaved?.(savedNotebook, saved);
      return { notebook: savedNotebook, unsaved: false };
    }
    const result = checked_notebook_three_way_merge({
      base: parseNotebook(sent),
      local: parseNotebook(localContents),
      remote: savedNotebook,
    });
    if (!result.clean) {
      setBaseContents(sent);
      throw new SaveNeedsReview(
        "Your earlier changes were saved. Somebody else changed the same cell or notebook setting as your later changes, so these can't be merged automatically. Your draft is unchanged; use Full CoCalc to resolve the conflict.",
        true,
      );
    }
    const savedCells = new Map(
      savedNotebook.cells.map((cell) => [cell.id, cell] as const),
    );
    for (const cell of result.merged.cells) {
      if (!cell.id) continue;
      cellEditors.current
        .get(cell.id)
        ?.rebaseValue(
          sourceText(savedCells.get(cell.id)?.source),
          cellInput(cell),
        );
    }
    setBaseContents(saved);
    setNotebook(cloneNotebook(result.merged));
    setDirty(result.dirty);
    setConflict(false);
    setMergeNeedsReview(false);
    onSaved?.(savedNotebook, saved);
    if (result.dirty && saved !== sent && !sameCells(saved, sent)) {
      throw new SaveNeedsReview(
        "Your earlier changes were saved, together with changes of somebody else. Review the result, then save your later changes.",
        false,
      );
    }
    return { notebook: result.merged, unsaved: result.dirty };
  };

  const saveCandidate = async (
    draft: NotebookDocument,
  ): Promise<{
    contents: string;
    notebook: NotebookDocument;
    unsaved: boolean;
  }> => {
    // A repeated save has to find the same cells again.
    if (notebook.cells.some(({ id }) => !id)) setNotebook(draft);
    const saver = saves.current;
    const repeated = saver.unconfirmed;
    let candidate = draft;
    let currentBase = baseContents;
    let sending = repeated;
    let shown = notebookRef.current;
    // Cells can be added, moved and deleted while the answer is awaited.
    const latest = () =>
      notebookRef.current === shown
        ? candidate
        : normalizeNotebook(notebookRef.current);
    try {
      const journal = await openJournal();
      if (repeated && journal) {
        currentBase = await saver.send(repeated, journal);
        const accepted = acceptSaved(repeated.sent, currentBase, latest());
        if (!accepted.unsaved) return { contents: currentBase, ...accepted };
        candidate = normalizeNotebook(accepted.notebook);
        shown = notebookRef.current;
      }
      const contents = serializeNotebook(candidate);
      if (journal) {
        const cell_patches = candidate.cells.flatMap((cell) => {
          if (!cell.id) return [];
          const batch = cellEditors.current.get(cell.id)?.getJournalBatch();
          return batch ? [{ cell_id: cell.id, patch: batch.patch }] : [];
        });
        sending = {
          request: {
            path,
            base_sha256: await sha256Text(currentBase),
            ...saver.nextBatch(),
            contents,
            cell_patches,
          },
          sent: contents,
        };
        const saved = await saver.send(sending, journal);
        return { contents: saved, ...acceptSaved(contents, saved, latest()) };
      }
      await filesystem.writeFileIfUnchanged(path, contents, currentBase, true);
      saver.abandon();
      for (const editor of cellEditors.current.values()) editor.markClean();
      setBaseContents(contents);
      setNotebook(candidate);
      setDirty(false);
      setConflict(false);
      setMergeNeedsReview(false);
      onSaved?.(candidate, contents);
      return { contents, notebook: candidate, unsaved: false };
    } catch (err: any) {
      if (err?.code === "ETAG_MISMATCH") {
        saver.abandon();
        if (sending && wasSavedBeforeConflict(err)) {
          setBaseContents(sending.sent);
        }
      } else if (isRefusedSave(err)) {
        setRefusedRevision(editRevision);
      }
      throw err;
    } finally {
      setUnconfirmed(saver.unconfirmed != null);
    }
  };

  /** Shows the result of a save that is done, but needs a look. */
  const showReview = (err: SaveNeedsReview) => {
    if (err.conflict) {
      recordUltraliteOutcome("notebook_execute", "save_conflict");
      setConflict(true);
      onExternalConflict?.();
      setError(err.message);
    } else {
      setMergeNeedsReview(true);
      setNotice(err.message);
    }
  };

  const saveError = (err: any): string => {
    const message = err instanceof Error ? err.message : `${err}`;
    return saves.current.unconfirmed
      ? `${UNCONFIRMED_SAVE} (${message})`
      : message;
  };

  const save = async () => {
    if (
      readOnly ||
      saving ||
      running ||
      conflict ||
      (externalChanged && !saves.current.unconfirmed) ||
      !dirty
    ) {
      return;
    }
    setSaving(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const { unsaved } = await saveCandidate(normalizeNotebook(notebook));
      if (!unsaved) setNotice("Notebook saved.");
      recordUltraliteOutcome("notebook_execute", "file_save");
    } catch (err: any) {
      if (err instanceof SaveNeedsReview) {
        showReview(err);
        return;
      }
      recordUltraliteFailure("notebook_execute", err);
      if (err?.code === "ETAG_MISMATCH") {
        setConflict(true);
        onExternalConflict?.();
        recordUltraliteOutcome("notebook_execute", "save_conflict");
      }
      setError(
        err?.code === "ETAG_MISMATCH"
          ? wasSavedBeforeConflict(err)
            ? "Your changes up to the last save were written, and then this notebook changed on the server. Your draft is unchanged; reload it or resolve the conflict in full CoCalc."
            : "This notebook changed on the server. Your draft was not written; reload it or resolve the conflict in full CoCalc."
          : saveError(err),
      );
    } finally {
      setSaving(false);
    }
  };
  useEditCheckpoint({
    active:
      dirty &&
      !saving &&
      !running &&
      !conflict &&
      (!externalChanged || unconfirmed) &&
      !mergeNeedsReview &&
      refusedRevision !== editRevision &&
      !readOnly,
    revision: editRevision,
    save,
  });

  const applyMessages = (messages: OutputMessage[]) => {
    const started = messages.find(
      (message) =>
        message.id &&
        (message.lifecycle === "cell_start" ||
          message.msg_type === "cell_start"),
    );
    if (started?.id) setRunningCell(started.id);
    setNotebook((current) => {
      const cells = current.cells.map((cell) => ({ ...cell }));
      for (const message of messages) {
        if (!message.id) continue;
        const index = cells.findIndex(({ id }) => id === message.id);
        if (index < 0) continue;
        const cell = { ...cells[index] };
        if (
          message.lifecycle === "cell_start" ||
          message.msg_type === "cell_start"
        ) {
          cell.outputs = [];
        }
        if (message.msg_type === "clear_output") cell.outputs = [];
        if (
          (message.msg_type === "execute_input" ||
            message.msg_type === "execute_reply") &&
          typeof message.content?.execution_count === "number"
        ) {
          cell.execution_count = message.content.execution_count;
        }
        const output = notebookOutputFromMessage(message);
        if (output) cell.outputs = [...(cell.outputs ?? []), output];
        cells[index] = cell;
      }
      return { ...current, cells };
    });
  };
  const applyMessagesRef = useRef(applyMessages);
  applyMessagesRef.current = applyMessages;

  useEffect(() => {
    if (!project.host_id) return;
    let disposed = false;
    let store: Awaited<ReturnType<typeof openJupyterLiveRunStore>> | undefined;
    const seenBatchIds = new Set<string>();
    const observedRunIds = new Set<string>();
    let recovering = false;
    let queue = Promise.resolve();

    const reloadSavedNotebook = async () => {
      if (dirtyRef.current) {
        setConflict(true);
        onExternalConflict?.();
        setError(
          "Notebook execution finished elsewhere while this draft had unsaved changes. The draft was not overwritten; reload or resolve it in full CoCalc.",
        );
        return;
      }
      const saved = asText(
        (await filesystem.readFile(path, "utf8")) as string | Uint8Array,
      );
      if (disposed) return;
      const savedNotebook = parseNotebook(saved);
      setNotebook(savedNotebook);
      setEditorEpoch((value) => value + 1);
      onSaved?.(savedNotebook, saved);
      setBaseContents(saved);
      setDirty(false);
      setConflict(false);
    };

    const process = async () => {
      if (disposed || !store) return;
      const snapshots = Object.values(
        store.getAll() as Record<string, JupyterLiveRunSnapshot>,
      )
        .filter(
          (snapshot) =>
            snapshot?.path === path &&
            typeof snapshot.run_id === "string" &&
            Array.isArray(snapshot.batches),
        )
        .sort((a, b) => a.updated_at_ms - b.updated_at_ms);
      let hasActiveRun = false;
      for (const snapshot of snapshots) {
        const runId = snapshot.run_id;
        if (
          directRunId.current === runId ||
          completedLiveRunIds.current.has(runId)
        ) {
          continue;
        }
        if (snapshot.done === true && !observedRunIds.has(runId)) continue;
        observedRunIds.add(runId);
        for (const batch of [...snapshot.batches].sort(
          (a, b) => a.seq - b.seq,
        )) {
          if (!batch.id || seenBatchIds.has(batch.id)) continue;
          seenBatchIds.add(batch.id);
          applyMessagesRef.current(batch.mesgs as OutputMessage[]);
        }
        if (snapshot.done === true) {
          completedLiveRunIds.current.add(runId);
          observedRunIds.delete(runId);
          await reloadSavedNotebook();
        } else {
          hasActiveRun = true;
        }
      }
      if (disposed || directRunId.current) return;
      setRunning(hasActiveRun);
      if (hasActiveRun) {
        recovering = true;
        setKernelStatus("reattached to active execution");
      } else if (recovering && observedRunIds.size === 0) {
        recovering = false;
        setRunningCell(undefined);
        setKernelStatus("idle");
      }
    };
    const schedule = () => {
      queue = queue.then(process).catch((err) => {
        if (!disposed) {
          recordUltraliteFailure("notebook_execute", err);
          setError(
            `Unable to recover live notebook execution: ${err instanceof Error ? err.message : err}`,
          );
        }
      });
    };
    processLiveRuns.current = schedule;

    void session
      .openProjectApi(project.project_id, project.host_id)
      .then(async (opened) => {
        if (disposed) return;
        projectApi.current = opened.api;
        if (typeof opened.api.jupyter.getKernelStatus === "function") {
          void opened.api.jupyter
            .getKernelStatus({ path: syncdbPath(path) })
            .then((status) => {
              if (
                !disposed &&
                !runningRef.current &&
                !directRunId.current &&
                !recovering
              ) {
                setKernelStatus(kernelStatusLabel(status));
              } else if (!disposed) {
                recordEssentialDiagnostic(
                  "notebook",
                  "ignored_stale_kernel_status",
                  { discovered: kernelStatusLabel(status) },
                );
              }
            })
            .catch(() => {
              // Status discovery is best effort and must never start compute.
            });
        }
        store = await openJupyterLiveRunStore({
          client: opened.lease.client,
          project_id: project.project_id,
          path,
        });
        if (disposed) {
          store.close();
          return;
        }
        store.on("change", schedule);
        schedule();
      })
      .catch((err) => {
        if (!disposed) {
          recordUltraliteFailure("notebook_execute", err);
          setError(
            `Live notebook recovery is unavailable: ${err instanceof Error ? err.message : err}`,
          );
        }
      });
    return () => {
      disposed = true;
      processLiveRuns.current = () => undefined;
      store?.removeListener("change", schedule);
      store?.close();
    };
  }, [filesystem, path, project.host_id, project.project_id, session]);

  const focusCell = (cellId?: string) => {
    if (!cellId) return;
    requestAnimationFrame(() => cellEditors.current.get(cellId)?.focus());
  };

  const runCells = async (
    indexes: number[],
    notebookCandidate: NotebookDocument = notebook,
    focusAfterRun?: string,
  ) => {
    if (readOnly || running || saving || !project.host_id) return;
    setRunning(true);
    setError(undefined);
    setNotice(undefined);
    setKernelStatus("checking notebook");
    recordEssentialDiagnostic("notebook", "run_requested", {
      cell_count: indexes.length,
    });
    const runId = crypto.randomUUID();
    let accepted = false;
    let completed = false;
    let detached = false;
    try {
      let candidate = normalizeNotebook(notebookCandidate);
      let currentBase = baseContents;
      let resolved = false;
      const cellIds = indexes.map((index) => candidate.cells[index]?.id);
      if (saves.current.unconfirmed) {
        // The newer notebook on the server may be our own.
        const saved = await saveCandidate(candidate);
        candidate = normalizeNotebook(saved.notebook);
        currentBase = saved.contents;
        resolved = true;
      }
      const latest = asText(
        (await filesystem.readFile(path, "utf8")) as string | Uint8Array,
      );
      if (latest !== currentBase) {
        throw Object.assign(new Error("Notebook changed on the server."), {
          code: "ETAG_MISMATCH",
        });
      }
      const candidateContents = serializeNotebook(candidate);
      if (!resolved && (dirty || candidateContents !== currentBase)) {
        await saveCandidate(candidate);
      } else {
        setNotebook(candidate);
      }

      setKernelStatus("starting project");
      await session.ensureProjectRunning(project.project_id, setKernelStatus);
      const opened = await session.openProjectApi(
        project.project_id,
        project.host_id,
      );
      projectApi.current = opened.api;
      const syncPath = syncdbPath(path);
      setKernelStatus("starting kernel");
      await opened.api.jupyter.start(syncPath);
      recordUltraliteSurfaceReady("kernel");
      await opened.api.jupyter.set({ path: syncPath, ipynb: candidate });
      const client = jupyterClient({
        client: opened.lease.client,
        path: syncPath,
        project_id: project.project_id,
      });
      jupyter.current?.close();
      jupyter.current = client;
      await client.socket.waitUntilReady(30_000);
      setKernelStatus("running");
      directRunId.current = runId;
      const inputs = cellIds
        .map((id) => candidate.cells.find((cell) => cell.id === id)!)
        .filter((cell) => cell?.cell_type === "code")
        .map((cell) => ({ id: cell.id!, input: cellInput(cell) }));
      const iterator = await client.run(inputs, {
        limit: 200,
        noHalt: true,
        run_id: runId,
      });
      accepted = true;
      recordEssentialDiagnostic("notebook", "run_accepted", {
        cell_count: inputs.length,
      });
      for await (const messages of iterator) {
        if (
          messages.some(
            ({ lifecycle, msg_type }) =>
              lifecycle === "run_done" || msg_type === "run_done",
          )
        ) {
          completed = true;
        }
        applyMessages(messages);
      }
      if (!completed) {
        detached = true;
        directRunId.current = undefined;
        setKernelStatus("reconnecting to active execution");
        setNotice(
          "The direct execution connection closed. The kernel is still tracked on the project host; this view is reattaching without running cells again.",
        );
        processLiveRuns.current();
        recordEssentialDiagnostic("notebook", "run_detached");
        return;
      }
      completedLiveRunIds.current.add(runId);
      setRunningCell(undefined);
      setKernelStatus("saving outputs");
      await opened.api.jupyter.save({
        expectedCellCount: candidate.cells.length,
        expectedCellIdsInOrder: candidate.cells.map(({ id }) => id!),
        path: syncPath,
      });
      const saved = asText(
        (await filesystem.readFile(path, "utf8")) as string | Uint8Array,
      );
      const savedNotebook = parseNotebook(saved);
      setNotebook(savedNotebook);
      setEditorEpoch((value) => value + 1);
      onSaved?.(savedNotebook, saved);
      setBaseContents(saved);
      setDirty(false);
      setKernelStatus("idle");
      setNotice("Execution finished and notebook outputs were saved.");
      recordEssentialDiagnostic("notebook", "run_completed");
      recordUltraliteOutcome("notebook_execute", "notebook_execute");
    } catch (err: any) {
      if (err instanceof SaveNeedsReview) {
        showReview(err);
        setKernelStatus("idle");
        return;
      }
      recordEssentialDiagnostic("notebook", "run_failed", {
        accepted,
        ...essentialDiagnosticErrorDetails(err),
      });
      recordUltraliteFailure("notebook_execute", err);
      if (accepted && !completed && err?.code !== "ETAG_MISMATCH") {
        detached = true;
        directRunId.current = undefined;
        setKernelStatus("reconnecting to active execution");
        setNotice(
          "The execution connection was interrupted. CoCalc is reattaching to the existing run and will not submit it again.",
        );
        processLiveRuns.current();
        return;
      }
      if (err?.code === "ETAG_MISMATCH") {
        setConflict(true);
        recordUltraliteOutcome("notebook_execute", "save_conflict");
      }
      setKernelStatus("failed");
      setError(
        err?.code === "ETAG_MISMATCH"
          ? "This notebook changed on the server. Nothing was executed or overwritten; reload before continuing."
          : saveError(err),
      );
    } finally {
      if (directRunId.current === runId) directRunId.current = undefined;
      if (!detached) {
        setRunningCell(undefined);
        setRunning(false);
        focusCell(focusAfterRun);
      }
      jupyter.current?.close();
      jupyter.current = undefined;
    }
  };

  const handleCellShortcut = (
    index: number,
    mode: "advance" | "insert" | "stay",
  ) => {
    let candidate = notebook;
    let focusCellId = notebook.cells[index]?.id;
    const currentCellKey = notebook.cells[index]?.id ?? `cell-${index}`;
    if (notebook.cells[index]?.cell_type === "markdown") {
      setMarkdownEditing(currentCellKey, false);
    }
    if (
      mode === "insert" ||
      (mode === "advance" && !notebook.cells[index + 1])
    ) {
      const inserted = insertNotebookCellBelow(notebook, index);
      candidate = inserted.notebook;
      focusCellId = inserted.cellId;
      setNotebook(candidate);
      markEdited();
    } else if (mode === "advance") {
      focusCellId = notebook.cells[index + 1]?.id;
    }

    const focusIndex = candidate.cells.findIndex(
      ({ id }) => id === focusCellId,
    );
    if (candidate.cells[focusIndex]?.cell_type === "markdown" && focusCellId) {
      setMarkdownEditing(focusCellId, true);
    }

    if (notebook.cells[index]?.cell_type === "code") {
      void runCells([index], candidate, focusCellId);
    } else {
      focusCell(focusCellId);
    }
  };

  const interrupt = async () => {
    if (!projectApi.current) return;
    setKernelStatus("interrupting");
    try {
      await projectApi.current.jupyter.signal({
        path: syncdbPath(path),
        signal: "SIGINT",
      });
      setKernelStatus("interrupted");
    } catch (err) {
      recordUltraliteFailure("notebook_execute", err);
      setError(err instanceof Error ? err.message : `${err}`);
    }
  };

  const codeIndexes = notebook.cells
    .map((cell, index) => (cell.cell_type === "code" ? index : -1))
    .filter((index) => index >= 0);
  const codeLanguage = notebookCodeLanguage(notebook);
  const diskBlocked = conflict || (externalChanged && !unconfirmed);
  const toggleLineNumbers = () => {
    setLineNumbers((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(
          `cocalc-essential:jupyter-line-numbers:${session.accountId}:${project.project_id}:${path}`,
          `${next}`,
        );
      } catch {
        // Keep the in-memory preference when browser storage is unavailable.
      }
      return next;
    });
  };
  const copyDiagnostics = async () => {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(essentialDiagnosticsSnapshot(), null, 2),
      );
      setNotice("Essential diagnostics copied.");
    } catch (err) {
      recordEssentialDiagnostic("notebook", "copy_diagnostics_failed", {
        ...essentialDiagnosticErrorDetails(err),
      });
      setError("Unable to copy Essential diagnostics.");
    }
  };

  return (
    <div
      data-dirty={dirty}
      data-essential-surface="notebook"
      data-execution-state={running ? "running" : "idle"}
      data-kernel-status={kernelStatus}
      data-testid="essential-notebook-state"
    >
      <div className="ul-file-view-header">
        <div className="ul-toolbar">
          {onReadOnlyView ? (
            <button
              className="ul-button ul-button-secondary"
              onClick={onReadOnlyView}
              type="button"
            >
              Read-only view
            </button>
          ) : null}
          <button
            className="ul-button"
            disabled={readOnly || !dirty || saving || running || diskBlocked}
            onClick={() => void save()}
            type="button"
          >
            {saving ? "Saving..." : "Save notebook"}
          </button>
          <button
            className="ul-button ul-button-secondary"
            disabled={readOnly || running || diskBlocked || !codeIndexes.length}
            onClick={() => {
              if (
                window.confirm(
                  `Run all ${codeIndexes.length} code ${codeIndexes.length === 1 ? "cell" : "cells"}?`,
                )
              ) {
                void runCells(codeIndexes);
              }
            }}
            type="button"
          >
            Run all
          </button>
          {running ? (
            <button
              className="ul-button ul-button-danger"
              onClick={() => void interrupt()}
              type="button"
            >
              Interrupt
            </button>
          ) : null}
          <OverflowMenu label="More notebook actions">
            <button
              aria-pressed={lineNumbers}
              className="ul-menu-item"
              onClick={toggleLineNumbers}
              type="button"
            >
              {lineNumbers ? "Hide" : "Show"} line numbers
            </button>
            <button
              className="ul-menu-item"
              onClick={() => void copyDiagnostics()}
              type="button"
            >
              Copy diagnostics
            </button>
          </OverflowMenu>
        </div>
        <span aria-live="polite" className="ul-editor-status">
          Kernel: {kernelStatus}
          {dirty ? " · unsaved" : ""}
        </span>
      </div>
      {readOnly ? (
        <InlineAlert kind="warning">
          This notebook is read-only because you are a project viewer or the
          file exceeds the constrained editing limit.
        </InlineAlert>
      ) : null}
      {notice ? <InlineAlert>{notice}</InlineAlert> : null}
      {error ? <InlineAlert kind="error">{error}</InlineAlert> : null}
      {running ? <LoadingState label={`Kernel ${kernelStatus}`} /> : null}
      <div className="ul-notebook">
        {notebook.cells.map((cell, index) => {
          const cellKey = cell.id ?? `cell-${index}`;
          const editingMarkdown =
            cell.cell_type === "markdown" && editingMarkdownCells.has(cellKey);
          const shortcuts: CodeMirrorShortcut[] = [
            {
              key: "Shift-Enter",
              run: () => handleCellShortcut(index, "advance"),
            },
            {
              key: "Alt-Enter",
              run: () => handleCellShortcut(index, "insert"),
            },
            {
              key: "Ctrl-Enter",
              run: () => handleCellShortcut(index, "stay"),
            },
          ];
          return (
            <section className="ul-cell" key={`${editorEpoch}:${cellKey}`}>
              <div className="ul-cell-toolbar">
                {runningCell === cell.id ? (
                  <span className="ul-cell-label">Running</span>
                ) : (
                  <span className="ul-cell-toolbar-spacer" />
                )}
                {cell.cell_type === "code" ? (
                  <button
                    className="ul-icon-button"
                    disabled={readOnly || running || diskBlocked}
                    onClick={() => void runCells([index])}
                    type="button"
                  >
                    Run
                  </button>
                ) : cell.cell_type === "markdown" && !readOnly ? (
                  <button
                    aria-label={`${editingMarkdown ? "Finish editing" : "Edit"} markdown cell ${index + 1}`}
                    className="ul-icon-button"
                    disabled={running || saving}
                    onClick={() =>
                      setMarkdownEditing(cellKey, !editingMarkdown)
                    }
                    type="button"
                  >
                    {editingMarkdown ? "Done" : "Edit"}
                  </button>
                ) : null}
                <button
                  aria-label={`Move cell ${index + 1} up`}
                  className="ul-icon-button"
                  disabled={readOnly || index === 0 || running}
                  onClick={() => {
                    const cells = [...notebook.cells];
                    [cells[index - 1], cells[index]] = [
                      cells[index],
                      cells[index - 1],
                    ];
                    setNotebook({ ...notebook, cells });
                    markEdited();
                  }}
                  type="button"
                >
                  Up
                </button>
                <button
                  aria-label={`Move cell ${index + 1} down`}
                  className="ul-icon-button"
                  disabled={
                    readOnly || index === notebook.cells.length - 1 || running
                  }
                  onClick={() => {
                    const cells = [...notebook.cells];
                    [cells[index], cells[index + 1]] = [
                      cells[index + 1],
                      cells[index],
                    ];
                    setNotebook({ ...notebook, cells });
                    markEdited();
                  }}
                  type="button"
                >
                  Down
                </button>
                <button
                  aria-label={`Delete cell ${index + 1}`}
                  className="ul-icon-button"
                  disabled={readOnly || running}
                  onClick={() => {
                    if (!window.confirm(`Delete cell ${index + 1}?`)) return;
                    setNotebook({
                      ...notebook,
                      cells: notebook.cells.filter((_, i) => i !== index),
                    });
                    markEdited();
                  }}
                  type="button"
                >
                  Delete
                </button>
              </div>
              {cell.cell_type === "markdown" && !editingMarkdown ? (
                <div
                  onDoubleClick={() => {
                    if (!readOnly && !running && !saving) {
                      setMarkdownEditing(cellKey, true);
                    }
                  }}
                >
                  <NotebookMarkdownCell source={sourceText(cell.source)} />
                </div>
              ) : (
                <NotebookCellEditor
                  autoFocus={editingMarkdown}
                  cell={cell}
                  editorRef={(editor) => {
                    if (editor) {
                      cellEditors.current.set(cellKey, editor);
                      const rebase = pendingCellRebases.current.get(cellKey);
                      if (rebase) {
                        editor.rebaseValue(rebase.base, rebase.value);
                        pendingCellRebases.current.delete(cellKey);
                      }
                    } else {
                      cellEditors.current.delete(cellKey);
                    }
                  }}
                  index={index}
                  language={codeLanguage}
                  lineNumbers={lineNumbers}
                  onChange={(source) => updateCell(index, { source })}
                  onSave={() => void save()}
                  path={path}
                  readOnly={readOnly || running || saving}
                  shortcuts={shortcuts}
                />
              )}
              {cell.outputs?.map((output, outputIndex) => (
                <NotebookOutputView
                  blobResolver={blobResolver}
                  index={outputIndex}
                  key={outputIndex}
                  output={output}
                />
              ))}
            </section>
          );
        })}
      </div>
      {!readOnly ? (
        <div className="ul-toolbar ul-notebook-add">
          {(["code", "markdown"] as const).map((cellType) => (
            <button
              className="ul-button ul-button-secondary"
              disabled={running}
              key={cellType}
              onClick={() => {
                const cell = newNotebookCell(cellType);
                setNotebook({
                  ...notebook,
                  cells: [...notebook.cells, cell],
                });
                if (cellType === "markdown") {
                  setMarkdownEditing(cell.id!, true);
                }
                markEdited();
              }}
              type="button"
            >
              Add {cellType} cell
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default forwardRef(NotebookEditor);

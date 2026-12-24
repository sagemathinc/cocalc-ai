/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import type { FilesystemClient } from "@cocalc/conat/files/fs";
import type { AccountProjectListWindowRow } from "@cocalc/conat/hub/api/projects";
import type { TextJournalSaveRequest } from "@cocalc/conat/project/edit-journal";
import { checked_three_way_merge } from "@cocalc/util/dmp";
import {
  forwardRef,
  lazy,
  Suspense,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ForwardedRef,
} from "react";
import type { CodeMirrorEditorHandle } from "./codemirror-editor";
import { languageForPath } from "./code-language";
import HighlightedCode from "./highlighted-code";
import {
  isRefusedSave,
  JournalSaves,
  SaveNeedsReview,
  UNCONFIRMED_MERGE,
  UNCONFIRMED_SAVE,
  wasSavedBeforeConflict,
} from "./journal-saves";
import { sha256Text } from "./sha256";
import type { UltraliteSession } from "./session";
import { ULTRALITE_BEFORE_NAVIGATE } from "./routes";
import {
  recordUltraliteFailure,
  recordUltraliteOutcome,
  recordUltraliteSurfaceReady,
} from "./telemetry";
import { InlineAlert, LoadingState } from "./ui";
import useEditCheckpoint from "./use-edit-checkpoint";
import type {
  ExternalMergeHandle,
  ExternalMergeResult,
} from "./external-merge";

const LazyCodeMirrorEditor = lazy(
  () =>
    new Promise<{ default: typeof import("./codemirror-editor").default }>(
      (resolve, reject) => {
        if (process.env.COCALC_TEST_MODE) {
          resolve({ default: require("./codemirror-editor").default });
          return;
        }
        require.ensure(
          [],
          () => resolve({ default: require("./codemirror-editor").default }),
          reject,
          "ultralite-codemirror",
        );
      },
    ),
);

const LazyMarkdownView = lazy(
  () =>
    new Promise<{ default: typeof import("./markdown-view").default }>(
      (resolve, reject) => {
        if (process.env.COCALC_TEST_MODE) {
          resolve({ default: require("./markdown-view").default });
          return;
        }
        require.ensure(
          [],
          () => resolve({ default: require("./markdown-view").default }),
          reject,
          "ultralite-markdown-view",
        );
      },
    ),
);

interface CodeViewProps {
  contents: string;
  externalChanged?: boolean;
  filesystem: FilesystemClient;
  onDirtyChange: (dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
  onExternalConflict?: () => void;
  onSaved: (contents: string) => void;
  path: string;
  project?: AccountProjectListWindowRow;
  readOnly: boolean;
  session?: UltraliteSession;
}

function CodeView(
  {
    contents,
    externalChanged = false,
    filesystem,
    onDirtyChange,
    onEditingChange,
    onExternalConflict,
    onSaved,
    path,
    project,
    readOnly,
    session,
  }: CodeViewProps,
  ref: ForwardedRef<ExternalMergeHandle>,
) {
  const [base, setBase] = useState(contents);
  const [draft, setDraft] = useState(contents);
  const editorRef = useRef<CodeMirrorEditorHandle>(null);
  const saves = useRef(new JournalSaves<TextJournalSaveRequest>());
  // What this editor itself reported by `onSaved`, until it comes back.
  const reportedContents = useRef<string | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [editRevision, setEditRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [refusedRevision, setRefusedRevision] = useState<number>();
  const [conflict, setConflict] = useState(false);
  const [mergeNeedsReview, setMergeNeedsReview] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [cursor, setCursor] = useState("Ln 1, Col 1");
  const [wrap, setWrap] = useState(false);
  const language = languageForPath(path);

  useEffect(() => {
    const reported = reportedContents.current;
    reportedContents.current = undefined;
    if (reported === contents) return;
    saves.current.abandon();
    setUnconfirmed(false);
    setRefusedRevision(undefined);
    setBase(contents);
    setDraft(contents);
    setDirty(false);
    setConflict(false);
    setMergeNeedsReview(false);
    setError(undefined);
    setNotice(undefined);
  }, [contents, path]);

  useImperativeHandle(
    ref,
    (): ExternalMergeHandle => ({
      mergeExternal(remote): ExternalMergeResult {
        const local = editorRef.current?.getValue() ?? draft;
        const result = checked_three_way_merge({ base, local, remote });
        if (!result.clean && saves.current.unconfirmed) {
          return { clean: false, message: UNCONFIRMED_MERGE };
        }
        if (!result.clean) {
          setConflict(true);
          setError(
            "Automatic merging was unsafe because both versions changed the same text. Your draft is unchanged; use Full CoCalc to resolve the conflict.",
          );
          setNotice(undefined);
          return {
            clean: false,
            message:
              "Automatic merging was unsafe. Your draft was retained unchanged.",
          };
        }
        const nextDirty = result.merged !== remote;
        if (remote !== base) {
          saves.current.abandon();
          setUnconfirmed(false);
        }
        editorRef.current?.rebaseValue(remote, result.merged);
        setBase(remote);
        setDraft(result.merged);
        setDirty(nextDirty);
        setConflict(false);
        setMergeNeedsReview(nextDirty);
        setError(undefined);
        setNotice(
          nextDirty
            ? "Disk changes were merged into your draft. Review the result, then save it."
            : "The latest disk version is now loaded.",
        );
        return { clean: true, dirty: nextDirty };
      },
    }),
    [base, draft],
  );

  useEffect(() => {
    onDirtyChange(dirty);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const beforeNavigate = (event: Event) => {
      if (dirty && !window.confirm("Discard unsaved changes?")) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener(ULTRALITE_BEFORE_NAVIGATE, beforeNavigate);
    return () => {
      onDirtyChange(false);
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener(ULTRALITE_BEFORE_NAVIGATE, beforeNavigate);
    };
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (editing) recordUltraliteSurfaceReady("editor");
  }, [editing]);

  useEffect(() => {
    onEditingChange?.(editing);
    return () => onEditingChange?.(false);
  }, [editing, onEditingChange]);

  const openJournal = async () => {
    if (!project?.host_id || !session) return;
    const { editJournalAvailable, saveTextJournal } =
      await import("@cocalc/conat/project/edit-journal");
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
    return async (request: TextJournalSaveRequest) =>
      (await saveTextJournal({ ...target, request })).contents;
  };

  // `sent` was saved, and `saved` is the file now. Returns whether the editor
  // has changes since then, which stay there as unsaved ones.
  const acceptSaved = (sent: string, saved: string): boolean => {
    const local = editorRef.current?.getValue() ?? draft;
    const result =
      local === sent
        ? { clean: true as const, merged: saved }
        : checked_three_way_merge({ base: sent, local, remote: saved });
    if (!result.clean) {
      editorRef.current?.rebaseValue(sent, local);
      setBase(sent);
      setDraft(local);
      setDirty(true);
      throw new SaveNeedsReview(
        "Your earlier changes were saved. Somebody else changed the same text as your later changes, so these can't be merged automatically. Your draft is unchanged; use Full CoCalc to resolve the conflict.",
        true,
      );
    }
    const unsaved = result.merged !== saved;
    if (unsaved) {
      editorRef.current?.rebaseValue(saved, result.merged);
    } else {
      editorRef.current?.acknowledgeJournal(saved);
    }
    setBase(saved);
    setDraft(result.merged);
    setDirty(unsaved);
    setMergeNeedsReview(false);
    if (saved !== contents) reportedContents.current = saved;
    onSaved(saved);
    if (unsaved && saved !== sent) {
      throw new SaveNeedsReview(
        "Your earlier changes were saved, together with changes of somebody else. Review the result, then save your later changes.",
        false,
      );
    }
    return unsaved;
  };

  const save = async () => {
    const saver = saves.current;
    const repeated = saver.unconfirmed;
    if (
      !dirty ||
      saving ||
      conflict ||
      (externalChanged && !repeated) ||
      readOnly
    ) {
      return;
    }
    setSaving(true);
    setError(undefined);
    setNotice(undefined);
    let sending = repeated;
    try {
      const journal =
        repeated || editorRef.current?.getJournalBatch
          ? await openJournal()
          : undefined;
      let currentBase = base;
      let unsaved = true;
      if (repeated && journal) {
        currentBase = await saver.send(repeated, journal);
        unsaved = acceptSaved(repeated.sent, currentBase);
      }
      if (unsaved) {
        const next = editorRef.current?.getValue() ?? draft;
        let batch = editorRef.current?.getJournalBatch?.();
        if (batch?.base !== currentBase) {
          // E.g. the editor was opened again, with a draft.
          editorRef.current?.rebaseValue(currentBase, next);
          batch = editorRef.current?.getJournalBatch?.();
        }
        if (batch && journal) {
          sending = {
            request: {
              path,
              base_sha256: await sha256Text(batch.base),
              ...saver.nextBatch(),
              patch: batch.patch,
            },
            sent: next,
          };
          unsaved = acceptSaved(next, await saver.send(sending, journal));
        } else {
          await filesystem.writeFileIfUnchanged(path, next, currentBase, true);
          saver.abandon();
          editorRef.current?.markClean();
          setBase(next);
          setDraft(next);
          setDirty(false);
          setMergeNeedsReview(false);
          onSaved(next);
          unsaved = false;
        }
      }
      setRefusedRevision(undefined);
      if (!unsaved) setNotice("Saved.");
      recordUltraliteOutcome("editor", "file_save");
    } catch (err: any) {
      if (err instanceof SaveNeedsReview) {
        recordUltraliteOutcome("editor", "file_save");
        if (err.conflict) {
          recordUltraliteOutcome("editor", "save_conflict");
          setConflict(true);
          onExternalConflict?.();
          setError(err.message);
        } else {
          setMergeNeedsReview(true);
          setNotice(err.message);
        }
        return;
      }
      recordUltraliteFailure("editor", err);
      if (err?.code === "ETAG_MISMATCH") {
        recordUltraliteOutcome("editor", "save_conflict");
        saver.abandon();
        setConflict(true);
        onExternalConflict?.();
        if (sending && wasSavedBeforeConflict(err)) {
          const local = editorRef.current?.getValue() ?? draft;
          editorRef.current?.rebaseValue(sending.sent, local);
          setBase(sending.sent);
          setDraft(local);
          setDirty(true);
          setError(
            "Your changes up to the last save were written, and then this file changed on the server. Your draft is unchanged. Reload or resolve it in full CoCalc.",
          );
        } else {
          setError(
            "This file changed on the server after you opened it. Your draft was not written. Reload or resolve it in full CoCalc.",
          );
        }
      } else {
        const message = err instanceof Error ? err.message : `${err}`;
        if (isRefusedSave(err)) setRefusedRevision(editRevision);
        setError(
          saver.unconfirmed ? `${UNCONFIRMED_SAVE} (${message})` : message,
        );
      }
    } finally {
      setUnconfirmed(saver.unconfirmed != null);
      setSaving(false);
    }
  };
  useEditCheckpoint({
    active:
      editing &&
      dirty &&
      !saving &&
      !conflict &&
      (!externalChanged || unconfirmed) &&
      !mergeNeedsReview &&
      refusedRevision !== editRevision &&
      !readOnly,
    revision: editRevision,
    save,
  });

  return (
    <div>
      <div className="ul-file-view-header">
        <div className="ul-toolbar">
          {!readOnly ? (
            <button
              className="ul-button ul-button-secondary"
              onClick={() => {
                if (editing) {
                  setDraft(editorRef.current?.getValue() ?? draft);
                  setEditing(false);
                } else {
                  setEditing(true);
                }
              }}
              type="button"
            >
              {editing ? "Preview" : "Edit"}
            </button>
          ) : null}
          {editing ? (
            <>
              <button
                className="ul-button"
                disabled={
                  !dirty ||
                  saving ||
                  conflict ||
                  (externalChanged && !unconfirmed)
                }
                onClick={() => void save()}
                type="button"
              >
                {saving ? "Saving..." : "Save"}
              </button>
              <button
                className="ul-button ul-button-secondary"
                disabled={!dirty || saving}
                onClick={() => {
                  if (
                    !dirty ||
                    window.confirm("Revert your unsaved changes?")
                  ) {
                    editorRef.current?.replaceValue(base);
                    setDraft(base);
                    setDirty(false);
                    setConflict(false);
                    setMergeNeedsReview(false);
                    setError(undefined);
                  }
                }}
                type="button"
              >
                Revert
              </button>
            </>
          ) : null}
          <label className="ul-check-label">
            <input
              checked={wrap}
              onChange={(event) => setWrap(event.target.checked)}
              type="checkbox"
            />
            Wrap lines
          </label>
        </div>
        <span aria-live="polite" className="ul-editor-status">
          {editing ? cursor : language || "plain text"}
          {dirty ? " · unsaved" : ""}
        </span>
      </div>
      {readOnly ? (
        <InlineAlert kind="info">
          This file is read-only in Essential CoCalc because you are a viewer or
          it exceeds the 2 MiB editing limit.
        </InlineAlert>
      ) : null}
      {notice ? <InlineAlert>{notice}</InlineAlert> : null}
      {error ? <InlineAlert kind="error">{error}</InlineAlert> : null}
      {editing ? (
        <>
          <Suspense fallback={<LoadingState label="Loading code editor" />}>
            <LazyCodeMirrorEditor
              ariaLabel={`Edit ${path.split("/").pop() || "file"}`}
              initialValue={draft}
              key={path}
              language={language}
              onDirtyChange={(nextDirty) => {
                setDirty(nextDirty);
                setMergeNeedsReview(false);
                setNotice(undefined);
              }}
              onCursorChange={setCursor}
              onChange={() => setEditRevision((value) => value + 1)}
              onLanguageError={setError}
              onSave={() => void save()}
              path={path}
              readOnly={saving}
              ref={editorRef}
              wrap={wrap}
            />
          </Suspense>
          <p className="ul-editor-help">
            Search with Ctrl-F or Command-F. Press Escape, then Tab, to move
            focus out of the editor.
          </p>
        </>
      ) : language === "markdown" ? (
        <Suspense fallback={<LoadingState label="Rendering Markdown" />}>
          <LazyMarkdownView source={draft} />
        </Suspense>
      ) : (
        <HighlightedCode
          contents={draft}
          language={language}
          showStatus
          wrap={wrap}
        />
      )}
    </div>
  );
}

export default forwardRef(CodeView);

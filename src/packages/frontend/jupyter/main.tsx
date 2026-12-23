/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Top-level react component, which ties everything together
*/

import { Button } from "antd";
import * as immutable from "immutable";
import { useCallback, useEffect, useMemo } from "react";
import useResizeObserver from "use-resize-observer";

import { React, redux, useRedux } from "@cocalc/frontend/app-framework";
import { useRef } from "react";

// Support for all the MIME types
import "./output-messages/mime-types/init-frontend";

// React components that implement parts of the Jupyter notebook.
import { alert_message } from "@cocalc/frontend/alerts";
import { useCodexPaymentSource } from "@cocalc/frontend/chat/use-codex-payment-source";
import { ErrorDisplay, Icon, Text, Tooltip } from "@cocalc/frontend/components";
import { openProjectDocs } from "@cocalc/frontend/docs/navigation";
import { Loading } from "@cocalc/frontend/components/loading";
import { AITools, NotebookMode, Scroll } from "@cocalc/jupyter/types";
import { Kernels as KernelsType } from "@cocalc/jupyter/util/misc";
import { COLORS } from "@cocalc/util/theme";
import { JupyterEditorActions } from "../frame-editors/jupyter-editor/actions";
import { About } from "./about";
import type { JupyterActions } from "./browser-actions";
import { CellList } from "./cell-list";
import { ConfirmDialog } from "./confirm-dialog";
import { IpynbSaveConflict } from "./ipynb-save-conflict";
import { EditAttachments } from "./edit-attachments";
import { EditCellMetadata } from "./edit-cell-metadata";
import { FindAndReplace } from "./find-and-replace";
import JupyterClassic from "./jupyter-classic";
import { JupyterContext } from "./jupyter-context";
import useKernelUsage from "./kernel-usage";
import KernelWarning from "./kernel-warning";
import { KeyboardShortcuts } from "./keyboard-shortcuts";
import * as toolComponents from "./ai";
import { NBConvert } from "./nbconvert";
import useNotebookFrameActions from "@cocalc/frontend/frame-editors/jupyter-editor/cell-notebook/hook";
import { Kernel } from "./status";
import type { StudioLayout } from "./studio/types";

const JUPYTER_TEST_SET_KERNEL_ERROR_EVENT =
  "cocalc:jupyter:set-kernel-error-for-test";

function formatNotebookActionError(error: unknown): string {
  const details = `${error}`.trim();
  if (!details) {
    return "A notebook action did not finish. If the notebook is working normally, no action is needed.";
  }
  if (details.toLowerCase() === "timeout") {
    return "A notebook action took longer than expected. If the notebook is working normally, no action is needed.";
  }
  return details;
}

interface Props {
  error?: string;
  actions: JupyterActions;
  editor_actions: JupyterEditorActions;
  name: string; // name of the redux store

  // Comes explicitly from frontend Jupyter state stored in
  // the frame tree, hence it can be different between
  // each view of the notebook, and survives closing and
  // opening the file (or refreshing browser), which is nice!
  is_focused?: boolean;
  is_fullscreen?: boolean; // this means fullscreened frame inside the editor!
  is_visible?: boolean;
  mode: NotebookMode;
  font_size?: number;

  cur_id?: string;
  sel_ids?: immutable.Set<any>; // set of selected cells
  md_edit_ids?: immutable.Set<any>; // ids of markdown cells in edit mode

  scroll?: Scroll; // how to scroll when scroll_seq changes
  scroll_seq?: number; //

  scrollTop?: number;
  hook_offset?: number;
  cellViewMode?: "default" | "studio";
  studioLayout?: StudioLayout;
  readingMode?: boolean;
}

export const JupyterEditor: React.FC<Props> = React.memo((props: Props) => {
  const {
    actions,
    editor_actions,
    name,
    is_focused,
    is_visible,
    font_size,
    mode,
    cur_id,
    sel_ids,
    md_edit_ids,
    scroll,
    scroll_seq,
    scrollTop,
    hook_offset,
    cellViewMode,
    studioLayout = "comfortable",
    readingMode = false,
  } = props;
  // status of tab completion
  const complete: undefined | immutable.Map<any, any> = useRedux([
    name,
    "complete",
  ]);
  const more_output: undefined | immutable.Map<any, any> = useRedux([
    name,
    "more_output",
  ]);
  const find_and_replace: undefined | boolean = useRedux([
    name,
    "find_and_replace",
  ]);
  // string name of the kernel
  const kernelspec = useRedux([name, "kernel_info"]);
  const error: undefined | KernelsType = useRedux([name, "error"]);
  // settings for all the codemirror editors
  const cm_options: undefined | immutable.Map<any, any> = useRedux([
    name,
    "cm_options",
  ]);
  // *FATAL* error; user must edit file to fix.
  const fatal: undefined | string = useRedux([name, "fatal"]);
  // const has_unsaved_changes: undefined | boolean = useRedux([
  //   name,
  //   "has_unsaved_changes",
  // ]);
  // list of ids of cells in order
  const cell_list: undefined | immutable.List<string> = useRedux([
    name,
    "cell_list",
  ]);

  // if there is a stdin request:
  const stdin = useRedux([name, "stdin"]);

  // map from ids to cells
  const cells: undefined | immutable.Map<string, any> = useRedux([
    name,
    "cells",
  ]);
  const project_id: string = useRedux([name, "project_id"]);
  const directory: undefined | string = useRedux([name, "directory"]);
  // const version: undefined | any = useRedux([name, "version"]);
  const about: undefined | boolean = useRedux([name, "about"]);
  const read_only = useRedux([name, "read_only"]);
  const backend_kernel_info: undefined | immutable.Map<any, any> = useRedux([
    name,
    "backend_kernel_info",
  ]);
  const ipynb_save_conflict: undefined | immutable.Map<string, any> = useRedux([
    name,
    "ipynb_save_conflict",
  ]);
  const confirm_dialog: undefined | immutable.Map<any, any> = useRedux([
    name,
    "confirm_dialog",
  ]);
  const keyboard_shortcuts: undefined | immutable.Map<any, any> = useRedux([
    name,
    "keyboard_shortcuts",
  ]);
  // backend convert state
  const nbconvert: undefined | immutable.Map<any, any> = useRedux([
    name,
    "nbconvert",
  ]);
  // frontend modal dialog state
  const nbconvert_dialog: undefined | immutable.Map<any, any> = useRedux([
    name,
    "nbconvert_dialog",
  ]);
  const path: undefined | string = useRedux([name, "path"]);
  const cell_toolbar: undefined | string = useRedux([name, "cell_toolbar"]);
  const edit_attachments: undefined | string = useRedux([
    name,
    "edit_attachments",
  ]);
  const edit_cell_metadata: undefined | immutable.Map<any, any> = useRedux([
    name,
    "edit_cell_metadata",
  ]);
  // There is no notebook trust: every output renders through its isolated
  // path (sanitized HTML, opaque frames, widgets in their own frames), so a
  // live notebook renders like a trusted one.  JavaScript outputs of cells not
  // run in this session wait for a click (active-output-group.tsx).
  const trust = true;
  const check_select_kernel_init: undefined | boolean = useRedux([
    name,
    "check_select_kernel_init",
  ]);
  const pendingCells: undefined | immutable.Set<string> = useRedux([
    name,
    "pendingCells",
  ]);
  const runCellOverlays:
    | undefined
    | immutable.Map<string, immutable.Map<string, any>> = useRedux([
    name,
    "runCellOverlays",
  ]);

  useEffect(() => {
    actions.fetch_jupyter_kernels();
  }, [actions]);

  // this is confusing: it's here because the "nbviewer" code reuses a subset of components
  // and this is here to pass down AI tools related functionality to those, which are used by the frontend
  const projectsStore = redux.getStore("projects");
  const aiAllowedByPolicy = projectsStore.isAIAllowedByPolicy(
    project_id,
    "jupyter",
  );
  const aiEnabledLegacy = projectsStore.hasLanguageModelEnabled(
    project_id,
    "jupyter",
  );
  const { paymentSource } = useCodexPaymentSource({
    projectId: project_id,
    enabled: !aiEnabledLegacy && aiAllowedByPolicy,
    pollMs: 90_000,
  });
  const codexAvailable =
    paymentSource?.source != null && paymentSource.source !== "none";
  // ATTN: if you add values here, make sure to check the memoize check functions in the components –
  // otherwise they will not re-render as expected.
  const aiEnabled = aiEnabledLegacy || (aiAllowedByPolicy && codexAvailable);
  // This only checks if we can use the AI tools at all – detailed checks like "for this project in a course" are by component.
  const aiTools = useMemo<AITools | undefined>(() => {
    if (!aiEnabled) {
      return undefined;
    }
    return {
      toolComponents,
    };
  }, [aiEnabled]);

  // We now always render via lazy-hydrate-once semantics.
  const useLazyRenderOnceRef = useRef<boolean>(true);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const runtime = (window as any).__cocalcJupyterRuntime ?? {};
    const lazyEnabled = useLazyRenderOnceRef.current;
    const lazyForced = true;
    const lazyForceSource = "hardcoded";
    const setKernelErrorForTest = (message?: string) => {
      actions.set_kernel_error(message ?? "");
    };
    const setKernelErrorFromEvent = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail
        ?.message;
      setKernelErrorForTest(message);
    };
    window.addEventListener(
      JUPYTER_TEST_SET_KERNEL_ERROR_EVENT,
      setKernelErrorFromEvent as EventListener,
    );
    (window as any).__cocalcJupyterRuntime = {
      ...runtime,
      test_surface_version: 2,
      windowed_list_enabled: false,
      windowed_list_forced: true,
      windowed_list_default: false,
      windowed_list_force_source: "hardcoded",
      lazy_render_once_enabled: lazyEnabled,
      lazy_render_once_forced: lazyForced,
      lazy_render_once_force_source: lazyForceSource,
      set_kernel_error_for_test: (message?: string) => {
        setKernelErrorForTest(message);
      },
      clear_kernel_error_for_test: () => {
        setKernelErrorForTest("");
      },
    };
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-windowed-list",
      "0",
    );
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-windowed-list-source",
      "hardcoded",
    );
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-windowed-list-forced",
      "1",
    );
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-lazy-render",
      lazyEnabled ? "1" : "0",
    );
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-lazy-render-source",
      lazyForceSource,
    );
    document.documentElement.setAttribute(
      "data-cocalc-jupyter-test-set-kernel-error",
      "1",
    );
    return () => {
      window.removeEventListener(
        JUPYTER_TEST_SET_KERNEL_ERROR_EVENT,
        setKernelErrorFromEvent as EventListener,
      );
      document.documentElement.removeAttribute(
        "data-cocalc-jupyter-test-set-kernel-error",
      );
    };
  }, [actions]);

  const { usage, expected_cell_runtime } = useKernelUsage(name, project_id);

  const frameActions = useNotebookFrameActions();
  const handleLayoutChange = useCallback((layout: StudioLayout) => {
    frameActions.current?.setState({ studioLayout: layout });
  }, []);
  const handleReadingModeChange = useCallback((reading: boolean) => {
    frameActions.current?.setState({ readingMode: reading });
  }, []);

  // Responsive layout: force wider layouts when frame is narrow
  const {
    ref: containerRef,
    width: containerWidth,
    height: containerHeight,
  } = useResizeObserver<HTMLDivElement>();
  const effectiveLayout = useMemo(() => {
    if (cellViewMode !== "studio") return studioLayout;
    const w = containerWidth ?? 9999;
    if (w < 500) return "wide";
    if (w < 800 && studioLayout === "narrow") return "comfortable";
    return studioLayout;
  }, [cellViewMode, studioLayout, containerWidth]);
  // How much room the usage meters may take. Full labelled meters need about
  // 300px, which a split frame does not have; the stacked bars need about 50.
  // The studio bar also carries the width control, the Reading switch, Help,
  // and the switch back to Classic, so it runs out of room sooner than the
  // classic bar, which only has to fit its own view switch.
  const usageDisplay = useMemo((): "full" | "mini" | "hidden" => {
    const w = containerWidth ?? 9999;
    const [fullWidth, miniWidth] =
      cellViewMode === "studio" ? [1000, 500] : [800, 400];
    if (w < miniWidth) return "hidden";
    if (w < fullWidth) return "mini";
    return "full";
  }, [cellViewMode, containerWidth]);
  // Very narrow frames: keep the controls as icons so the switch back to the
  // other view stays reachable, including at 320px and 200% browser zoom.
  const iconsOnly = (containerWidth ?? 9999) < 480;
  // Which options are available at the current width
  const availableLayouts = useMemo(() => {
    const w = containerWidth ?? 9999;
    if (w < 500) return ["wide"] as const;
    if (w < 800) return ["wide", "comfortable"] as const;
    return ["wide", "comfortable", "narrow"] as const;
  }, [containerWidth]);

  const jupyterClassic = useRedux([
    "account",
    "editor_settings",
    "jupyter_classic",
  ]);
  const kernelspecData = useMemo(() => kernelspec?.toJS(), [kernelspec]);
  const jupyterContext = useMemo(
    () => ({ kernelspec: kernelspecData, trust }),
    [kernelspecData, trust],
  );

  useEffect(() => {
    if (!error) return;
    alert_message({
      type: "error",
      title: "Notebook issue",
      message: formatNotebookActionError(error),
    });
    actions.set_error(undefined);
  }, [actions, error]);

  function render_fatal() {
    return (
      <div>
        <h2 style={{ marginLeft: "10px" }}>Fatal Error loading ipynb file</h2>
        <ErrorDisplay error={fatal} style={{ margin: "1ex" }} />
      </div>
    );
  }

  function render_cells() {
    if (
      cell_list == null ||
      font_size == null ||
      cm_options == null ||
      cells == null
    ) {
      return (
        <Loading
          style={{
            fontSize: "24pt",
            textAlign: "center",
            marginTop: "15px",
            color: "#888",
          }}
        />
      );
    }

    return (
      <CellList
        actions={actions}
        read_only={read_only}
        cell_list={cell_list}
        stdin={stdin}
        cell_toolbar={cell_toolbar}
        cells={cells}
        cm_options={cm_options}
        complete={is_focused ? complete : undefined}
        cur_id={cur_id}
        directory={directory}
        font_size={font_size}
        hook_offset={hook_offset}
        is_focused={is_focused}
        is_visible={is_visible}
        md_edit_ids={md_edit_ids}
        mode={mode}
        more_output={more_output}
        name={name}
        project_id={project_id}
        scroll={scroll}
        scroll_seq={scroll_seq}
        scrollTop={scrollTop}
        sel_ids={sel_ids}
        trust={trust}
        aiTools={aiTools}
        pendingCells={pendingCells}
        runCellOverlays={runCellOverlays}
        cellViewMode={cellViewMode}
        studioLayout={effectiveLayout as StudioLayout}
        readingMode={readingMode}
        frameHeight={containerHeight}
      />
    );
  }

  function render_main() {
    if (!check_select_kernel_init) {
      return (
        <Loading
          style={{
            fontSize: "24pt",
            textAlign: "center",
            marginTop: "15px",
            color: COLORS.GRAY,
          }}
        />
      );
    } else {
      return render_cells();
    }
  }

  function render_modals() {
    if (!is_focused) return;
    return (
      <>
        <About
          actions={actions}
          about={about}
          backend_kernel_info={backend_kernel_info}
        />
        {path != null && project_id != null && (
          <NBConvert
            actions={actions}
            path={path}
            project_id={project_id}
            nbconvert={nbconvert}
            nbconvert_dialog={nbconvert_dialog}
            backend_kernel_info={backend_kernel_info}
          />
        )}
        {edit_attachments != null && (
          <EditAttachments
            actions={actions}
            cell={cells?.get(edit_attachments)}
          />
        )}
        {edit_cell_metadata != null && (
          <EditCellMetadata
            actions={actions}
            id={edit_cell_metadata.get("id")}
            metadata={edit_cell_metadata.get("metadata")}
            font_size={font_size}
            cm_options={
              cm_options != null ? cm_options.get("options") : undefined
            }
          />
        )}
        {cells != null && cur_id != null && (
          <FindAndReplace
            actions={actions}
            find_and_replace={find_and_replace}
            sel_ids={sel_ids}
            cur_id={cur_id}
            cells={cells}
            cell_list={cell_list}
          />
        )}
        {actions != null && (
          <KeyboardShortcuts
            actions={actions}
            editor_actions={editor_actions}
            keyboard_shortcuts={keyboard_shortcuts}
          />
        )}
        {actions != null && (
          <IpynbSaveConflict
            actions={actions}
            conflict={
              ipynb_save_conflict == null
                ? undefined
                : { dismissed: !!ipynb_save_conflict.get?.("dismissed") }
            }
          />
        )}
        {actions != null && confirm_dialog != null && (
          <ConfirmDialog actions={actions} confirm_dialog={confirm_dialog} />
        )}
      </>
    );
  }

  if (jupyterClassic) {
    return <JupyterClassic project_id={project_id} />;
  }

  if (fatal) {
    return render_fatal();
  }

  return (
    <JupyterContext.Provider value={jupyterContext}>
      <div
        ref={containerRef}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          // both axes: overflowY hidden alone computes overflow-x to auto,
          // so any 1px-wide child spawns a horizontal scrollbar
          overflow: "hidden",
        }}
      >
        {!read_only && <KernelWarning name={name} actions={actions} />}
        {render_modals()}
        {!read_only && (
          <Kernel
            actions={actions}
            usage={usage}
            expected_cell_runtime={expected_cell_runtime}
            usageDisplay={usageDisplay}
            iconsOnly={iconsOnly}
            vmControlsBelow={(containerWidth ?? 9999) < 1100}
            compact={cellViewMode === "studio"}
            studioLayout={
              cellViewMode === "studio" ? effectiveLayout : undefined
            }
            readingMode={cellViewMode === "studio" ? readingMode : undefined}
            onLayoutChange={
              cellViewMode === "studio" ? handleLayoutChange : undefined
            }
            onReadingModeChange={
              cellViewMode === "studio" ? handleReadingModeChange : undefined
            }
            availableLayouts={
              cellViewMode === "studio" ? availableLayouts : undefined
            }
          />
        )}
        {cell_toolbar === "create_assignment" && (
          <div
            style={{
              paddingLeft: "30px",
              marginBottom: "5px",
              borderBottom: "1px solid #ddd",
            }}
          >
            <Text strong>nbgrader:</Text>{" "}
            <Button
              type="link"
              size="small"
              onClick={() =>
                openProjectDocs({
                  projectId: project_id,
                  slug: "teaching/nbgrader",
                })
              }
            >
              <Icon name="book" /> Docs
            </Button>
            <Tooltip title="Generate the student version of this document, which strips out the extra instructor tests and cells.">
              <Button
                style={{ margin: "5px 15px" }}
                onClick={() => {
                  props.actions.nbgrader_actions.confirm_assign();
                }}
              >
                Create Student Version...
              </Button>
            </Tooltip>
            <Button
              onClick={() => {
                props.actions.cell_toolbar();
              }}
            >
              Close
            </Button>
          </div>
        )}
        {render_main()}
      </div>
    </JupyterContext.Provider>
  );
});

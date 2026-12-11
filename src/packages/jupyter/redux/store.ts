/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The Redux Store For Jupyter Notebooks

This is used by everybody involved in using jupyter -- the project, the browser client, etc.
*/

import { List, Map, OrderedMap, Set } from "immutable";
import { export_to_ipynb } from "@cocalc/jupyter/ipynb/export-to-ipynb";
import { KernelSpec } from "@cocalc/jupyter/ipynb/parse";
import {
  Cell,
  CellToolbarName,
  KernelInfo,
  NotebookMode,
} from "@cocalc/jupyter/types";
import {
  Kernel,
  Kernels,
  get_kernel_selection,
} from "@cocalc/jupyter/util/misc";
import { Syntax } from "@cocalc/util/code-formatter";
import { startswith } from "@cocalc/util/misc";
import { Store } from "@cocalc/util/redux/Store";
import { getCellClipboard, setCellClipboard } from "./cell-clipboard";
import type { ImmutableUsageInfo } from "@cocalc/util/types/project-usage-info";

export type show_kernel_selector_reasons = "bad kernel" | "user request";

export function canonical_language(
  kernel?: string | null,
  kernel_info_lang?: string,
): string | undefined {
  let lang;
  // special case: sage is language "python", but the snippet dialog needs "sage"
  if (startswith(kernel, "sage")) {
    lang = "sage";
  } else {
    lang = kernel_info_lang;
  }
  return lang;
}

export function normalizeLanguageInfo(
  languageInfo: any,
  kernelspec?: KernelSpec,
): { [key: string]: any } | undefined {
  const plain =
    languageInfo?.toJS instanceof Function ? languageInfo.toJS() : languageInfo;
  const kernelLanguage = `${kernelspec?.language ?? ""}`.trim();
  if (!kernelLanguage) {
    return plain == null ? undefined : plain;
  }
  if (plain == null || typeof plain !== "object") {
    return { name: kernelLanguage };
  }
  const name =
    typeof plain.name === "string" ? plain.name.trim().toLowerCase() : "";
  if (!name) {
    return { ...plain, name: kernelLanguage };
  }
  if (name !== kernelLanguage.toLowerCase()) {
    return { name: kernelLanguage };
  }
  return plain;
}

type CodeMirrorMode = string | { name: string; version?: number };

const PYTHON3_CODEMIRROR_MODE = { name: "python", version: 3 } as const;

const LANGUAGE_CODEMIRROR_MODES: { [language: string]: CodeMirrorMode } = {
  ada: "ada",
  asm: "text/x-gas",
  assembly: "text/x-gas",
  bash: "shell",
  c: "text/x-c",
  "c++": "text/x-c++src",
  cpp: "text/x-c++src",
  "c#": "text/x-csharp",
  csharp: "text/x-csharp",
  clojure: "text/x-clojure",
  cobol: "text/x-cobol",
  coffee: "coffeescript",
  coffeescript: "coffeescript",
  css: "css",
  diff: "text/x-diff",
  dockerfile: "dockerfile",
  dtd: "application/xml-dtd",
  eiffel: "text/x-eiffel",
  elm: "text/x-elm",
  erlang: "text/x-erlang",
  fortran: "text/x-fortran",
  f90: "text/x-fortran",
  go: "text/x-go",
  groovy: "groovy",
  haskell: "text/x-haskell",
  haxe: "haxe",
  html: "htmlmixed",
  http: "message/http",
  java: "text/x-java",
  javascript: "javascript",
  js: "javascript",
  node: "javascript",
  nodejs: "javascript",
  jsx: "jsx",
  julia: "text/x-julia",
  jl: "text/x-julia",
  latex: "stex2",
  tex: "stex2",
  lua: "lua",
  macaulay2: "macaulay2",
  markdown: "gfm2",
  md: "gfm2",
  mojo: "mojo",
  octave: "text/x-octave",
  pari: "text/pari",
  gp: "text/pari",
  perl: "text/x-perl",
  php: "php",
  python: PYTHON3_CODEMIRROR_MODE,
  python2: { name: "python", version: 2 },
  python3: PYTHON3_CODEMIRROR_MODE,
  r: "r",
  ruby: "text/x-ruby",
  rust: "text/x-rustsrc",
  sage: PYTHON3_CODEMIRROR_MODE,
  sagemath: PYTHON3_CODEMIRROR_MODE,
  sass: "text/x-sass",
  scala: "text/x-scala",
  scheme: "text/x-scheme",
  sh: "shell",
  shell: "shell",
  smalltalk: "smalltalk",
  sparql: "sparql",
  sql: "text/x-sql",
  toml: "text/x-toml",
  typescript: "application/typescript",
  ts: "application/typescript",
  verilog: "verilog",
  xml: "xml",
  xquery: "xquery",
  yaml: "yaml",
  yml: "yaml",
};

export function codemirrorModeForLanguage(
  language?: string | null,
  fallback: CodeMirrorMode | undefined = PYTHON3_CODEMIRROR_MODE,
): CodeMirrorMode | undefined {
  const normalized = `${language ?? ""}`.trim().toLowerCase();
  if (!normalized) {
    return fallback;
  }
  return LANGUAGE_CODEMIRROR_MODES[normalized] ?? fallback;
}

function normalizeCodemirrorMode(mode: any): any {
  if (typeof mode === "string") {
    return codemirrorModeForLanguage(mode, undefined) ?? mode;
  }
  if (mode?.name != null) {
    const normalized = codemirrorModeForLanguage(mode.name, undefined);
    if (normalized != null) {
      return typeof normalized === "string"
        ? { ...mode, name: normalized }
        : { ...mode, ...normalized };
    }
  }
  return mode;
}

export interface JupyterStoreState {
  about: boolean;
  backend_kernel_info: KernelInfo;
  cell_list: List<string>; // list of id's of the cells, in order by pos.
  cell_toolbar?: CellToolbarName;
  cells: Map<string, Cell>; // map from string id to cell; the structure of a cell is complicated...
  check_select_kernel_init: boolean;
  closestKernel?: Kernel;
  cm_options: any;
  complete: any;
  confirm_dialog: any;
  contents?: List<Map<string, any>>; // optional global contents info (about sections, problems, etc.)
  default_kernel?: string;
  directory: string;
  edit_attachments?: string;
  edit_cell_metadata: any;
  error?: string;
  fatal: string;
  find_and_replace: any;
  has_uncommitted_changes?: boolean;
  has_unsaved_changes?: boolean;
  // The file changed on disk since this notebook last loaded or saved it, so
  // it isn't saved until the user chooses what to do (IpynbSaveConflict).
  ipynb_save_conflict?: { disk_sha256?: string; dismissed?: boolean };
  introspect: any;
  kernel_error?: string;
  kernel_info?: any;
  kernel_selection?: Map<string, string>;
  kernel_usage?: ImmutableUsageInfo;
  kernel?: string | ""; // "": means "no kernel"
  kernels_by_language?: OrderedMap<string, List<string>>;
  kernels_by_name?: OrderedMap<string, Map<string, string>>;
  kernels?: Kernels;
  keyboard_shortcuts: any;
  max_output_length: number;
  md_edit_ids: Set<string>;
  metadata: any; // documented at https://nbformat.readthedocs.io/en/latest/format_description.html#cell-metadata
  mode: NotebookMode;
  more_output: any;
  name: string;
  nbconvert_dialog: any;
  nbconvert: any;
  path: string;
  project_id: string;
  raw_ipynb: any;
  read_only: boolean;
  scroll: any;
  sel_ids: any;
  show_kernel_selector_reason?: show_kernel_selector_reasons;
  show_kernel_selector: boolean;
  start_time: any;
  toolbar?: boolean;
  widgetModelIdState: Map<string, string>; // model_id --> '' (=supported), 'loading' (definitely loading), '(widget module).(widget name)' (=if NOT supported), undefined (=not known yet)
  // run progress = Percent (0-100) of runnable cells that have been run since the last
  // kernel restart. (Thus markdown and empty cells are excluded.)
  runProgress?: number;

  // cells that this particular client has queued up to run. This is
  // only known to this client, goes away on browser refresh, and is used
  // only visually for the user to see.
  pendingCells: Set<string>;
  runCellOverlays?: Map<string, Map<string, any>>;

  stdin?: { id: string; prompt: string; password?: boolean };

  // Set once the open has chosen between the stored notebook and the .ipynb
  // file and applied it; until then no cells may just mean not loaded yet.
  initial_source_settled?: boolean;
}

export const initial_jupyter_store_state: {
  [K in keyof JupyterStoreState]?: JupyterStoreState[K];
} = {
  check_select_kernel_init: false,
  show_kernel_selector: false,
  widgetModelIdState: Map(),
  cell_list: List(),
  cells: Map(),
  runCellOverlays: Map(),
};

export class JupyterStore extends Store<JupyterStoreState> {
  // manipulated in jupyter/project-actions.ts
  _more_output: { [id: string]: any } = {};

  // immutable List
  get_cell_list = (): List<string> => {
    return this.get("cell_list") ?? List();
  };

  // string[]
  get_cell_ids_list(): string[] {
    return this.get_cell_list().toJS();
  }

  get_cell_type(id: string): "markdown" | "code" | "raw" {
    // NOTE: default cell_type is "code", which is common, to save space.
    // TODO: We use unsafe_getIn because maybe the cell type isn't spelled out yet, or our typescript isn't good enough.
    const type = this.unsafe_getIn(["cells", id, "cell_type"], "code");
    if (type != "markdown" && type != "code" && type != "raw") {
      throw Error(`invalid cell type ${type} for cell ${id}`);
    }
    return type;
  }

  get_cell_index(id: string): number {
    const cell_list = this.get("cell_list");
    if (cell_list == null) {
      // truly fatal
      throw Error("ordered list of cell id's not known");
    }
    const i = cell_list.indexOf(id);
    if (i === -1) {
      throw Error(`unknown cell id ${id}`);
    }
    return i;
  }

  // Get the id of the cell that is delta positions from
  // cell with given id (second input).
  // Returns undefined if delta positions moves out of
  // the notebook (so there is no such cell) or there
  // is no cell with the given id; in particular,
  // we do NOT wrap around.
  get_cell_id(delta = 0, id: string): string | undefined {
    let i: number;
    try {
      i = this.get_cell_index(id);
    } catch (_) {
      // no such cell. This can happen, e.g., https://github.com/sagemathinc/cocalc/issues/6686
      return;
    }
    i += delta;
    const cell_list = this.get("cell_list");
    if (cell_list == null || i < 0 || i >= cell_list.size) {
      return; // .get negative for List in immutable wraps around rather than undefined (like Python)
    }
    return cell_list.get(i);
  }

  // One clipboard for all notebooks, shared between browser tabs; see
  // cell-clipboard.ts.
  set_global_clipboard = (clipboard: any) => {
    setCellClipboard(clipboard);
  };

  get_global_clipboard = () => {
    return getCellClipboard();
  };

  get_kernel_info = (
    kernel: string | null | undefined,
  ): KernelSpec | undefined => {
    // slow/inefficient, but ok since this is rarely called
    let info: any = undefined;
    const kernels = this.get("kernels");
    if (kernels === undefined) {
      return;
    }
    if (kernels === null) {
      return {
        name: "No Kernel",
        language: "",
        display_name: "No Kernel",
      };
    }
    kernels.forEach((x: any) => {
      if (x.get("name") === kernel) {
        info = x.toJS() as KernelSpec;
        return false;
      }
    });
    return info;
  };

  // Export the Jupyer notebook to an ipynb object.
  get_ipynb = (blob_store?: any) => {
    if (this.get("cells") == null || this.get("cell_list") == null) {
      // not sufficiently loaded yet.
      return;
    }

    const cell_list = this.get("cell_list");

    const kernel = this.get("kernel");
    const info = this.get_kernel_info(kernel);
    // Catalog lookup can lag registration or fail when a notebook moves to a
    // different project. Never erase its explicit execution target on save.
    const kernelspec = kernel
      ? info?.name === kernel
        ? info
        : { name: kernel, display_name: kernel }
      : undefined;

    // export_to_ipynb mutates its input... mostly not a problem, since
    // we're toJS'ing most of it, but be careful with more_output.
    return export_to_ipynb({
      cells: this.get("cells").toJS(),
      cell_list: cell_list.toJS(),
      metadata: this.get("metadata")?.toJS(), // custom metadata
      kernelspec,
      language_info: this.get_language_info(),
      blob_store,
    });
  };

  get_language_info(): { [key: string]: any } | undefined {
    const kernelspec = this.get_kernel_info(this.get("kernel"));
    for (const key of ["backend_kernel_info", "metadata"]) {
      const language_info = normalizeLanguageInfo(
        this.unsafe_getIn([key, "language_info"]),
        kernelspec,
      );
      if (language_info != null) {
        return language_info;
      }
    }
    return normalizeLanguageInfo(undefined, kernelspec);
  }

  get_cm_mode() {
    let mode: any;
    const kernelspec = this.get_kernel_info(this.get("kernel"));
    const language_info =
      normalizeLanguageInfo(
        this.unsafe_getIn(["backend_kernel_info", "language_info"]),
        kernelspec,
      ) ??
      normalizeLanguageInfo(
        this.unsafe_getIn(["metadata", "language_info"]),
        kernelspec,
      );
    if (language_info != null) {
      if (language_info.codemirror_mode != null) {
        mode = normalizeCodemirrorMode(language_info.codemirror_mode);
      } else if (language_info.name != null) {
        mode = codemirrorModeForLanguage(language_info.name);
      }
    }
    if (mode == null && kernelspec?.language != null) {
      mode = codemirrorModeForLanguage(kernelspec.language);
    }
    if (mode == null) {
      const metadataLanguage = this.unsafe_getIn([
        "metadata",
        "kernelspec",
        "language",
      ]);
      if (metadataLanguage != null) {
        mode = codemirrorModeForLanguage(metadataLanguage);
      }
    }
    if (mode == null) {
      // As a fallback in case none of the metadata has been filled in yet by the backend,
      // we can guess a mode from the kernel in many cases.   Any mode is vastly better
      // than nothing!
      let kernel = this.get("kernel"); // may be better than nothing...; e.g., octave kernel has no mode.
      if (kernel != null) {
        kernel = kernel.toLowerCase();
        // The kernel is just a string that names the kernel, so we use heuristics.
        if (kernel.indexOf("python") != -1) {
          if (kernel.indexOf("python3") != -1) {
            mode = { name: "python", version: 3 };
          } else {
            mode = { name: "python", version: 2 };
          }
        } else if (kernel.indexOf("sage") != -1) {
          mode = { name: "python", version: 3 };
        } else if (kernel.indexOf("anaconda") != -1) {
          mode = { name: "python", version: 3 };
        } else if (kernel.indexOf("octave") != -1) {
          mode = "octave";
        } else if (kernel.indexOf("bash") != -1) {
          mode = "shell";
        } else if (kernel.indexOf("julia") != -1) {
          mode = "text/x-julia";
        } else if (kernel.indexOf("haskell") != -1) {
          mode = "text/x-haskell";
        } else if (kernel.indexOf("javascript") != -1) {
          mode = "javascript";
        } else if (kernel.indexOf("ir") != -1) {
          mode = "r";
        } else if (
          kernel.indexOf("root") != -1 ||
          kernel.indexOf("xeus") != -1
        ) {
          mode = "text/x-c++src";
        } else if (kernel.indexOf("gap") != -1) {
          mode = "gap";
        } else {
          // Python 3 is probably a good fallback.
          mode = { name: "python", version: 3 };
        }
      }
    }
    if (typeof mode === "string") {
      mode = { name: mode }; // some kernels send a string back for the mode; others an object
    }
    return mode;
  }

  get_more_output = (id: string) => {
    // this._more_output only gets set in project-actions in
    // set_more_output, for the project that
    // has that extra output.
    if (this._more_output != null) {
      // This is ONLY used by the backend for storing and retrieving
      // extra output messages.
      const output = this._more_output[id];
      if (output == null) {
        return;
      }
      let { messages } = output;

      for (const x of ["discarded", "truncated"]) {
        if (output[x]) {
          var text;
          if (x === "truncated") {
            text = "WARNING: some intermediate output was truncated.\n";
          } else {
            text = `WARNING: at least ${output[x]} intermediate output ${
              output[x] > 1 ? "messages were" : "message was"
            } ${x}.\n`;
          }
          const warn = [{ text, name: "stderr" }];
          if (messages.length > 0) {
            messages = warn.concat(messages).concat(warn);
          } else {
            messages = warn;
          }
        }
      }
      return messages;
    } else {
      // client  -- return what we know
      const msg_list = this.getIn(["more_output", id, "mesg_list"]);
      if (msg_list != null) {
        return msg_list.toJS();
      }
    }
  };

  get_default_kernel = (): string | undefined => {
    const account = this.redux.getStore("account");
    if (account != null) {
      // TODO: getIn types
      return account.getIn(["editor_settings", "jupyter", "kernel"]);
    } else {
      return undefined;
    }
  };

  get_kernel_selection = (kernels: Kernels): Map<string, string> => {
    return get_kernel_selection(kernels);
  };

  // NOTE: defaults for these happen to be true if not given (due to bad
  // choice of name by some extension author).
  is_cell_editable = (id: string): boolean => {
    return this.get_cell_metadata_flag(id, "editable", true);
  };

  is_cell_deletable = (id: string): boolean => {
    if (!this.is_cell_editable(id)) {
      // I've decided that if a cell is not editable, then it is
      // automatically not deletable.  Relevant facts:
      //    1. It makes sense to me.
      //    2. This is what Jupyter classic does.
      //    3. This is NOT what JupyterLab does.
      //    4. The spec doesn't mention deletable: https://nbformat.readthedocs.io/en/latest/format_description.html#cell-metadata
      // See my rant here: https://github.com/jupyter/notebook/issues/3700
      return false;
    }
    return this.get_cell_metadata_flag(id, "deletable", true);
  };

  get_cell_metadata_flag = (
    id: string,
    key: string,
    default_value: boolean = false,
  ): boolean => {
    return this.unsafe_getIn(["cells", id, "metadata", key], default_value);
  };

  // canonicalize the language of the kernel
  get_kernel_language = (): string | undefined => {
    return canonical_language(
      this.get("kernel"),
      this.getIn(["kernel_info", "language"]),
    );
  };

  // map the kernel language to the syntax of a language we know
  get_kernel_syntax = (): Syntax | undefined => {
    let lang = this.get_kernel_language();
    if (!lang) return undefined;
    lang = lang.toLowerCase();
    switch (lang) {
      case "python":
      case "python3":
        return "python3";
      case "r":
        return "R";
      case "c++":
      case "c++17":
        return "c++";
      case "javascript":
        return "JavaScript";
    }
  };

  jupyter_kernel_key = async (): Promise<string> => {
    return this.get("project_id");
  };
}

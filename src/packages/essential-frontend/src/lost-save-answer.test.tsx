/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// A save arrives, but its answer gets lost, and the person types on. With the
// real editor and journal, and a service that follows the rules of
// project-host/edit-journal-service.ts: each number is carried out once.

import "@testing-library/jest-dom";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { apply_patch } from "@cocalc/util/dmp";
import { openJupyterLiveRunStore } from "@cocalc/conat/project/jupyter/live-run";
import CodeView from "./code-view";
import type { ExternalMergeHandle } from "./external-merge";
import NotebookEditor from "./notebook-editor";

const mockSha = (value: string): string =>
  jest
    .requireActual("node:crypto")
    .createHash("sha256")
    .update(value)
    .digest("hex");

const etag = (message: string) =>
  Object.assign(new Error(message), { code: "ETAG_MISMATCH" });
const timeout = () => Object.assign(new Error("timeout"), { code: 408 });

class Service {
  file = "";
  /** The service's own document. Other editors in CoCalc change it too. */
  doc = "";
  requests: any[] = [];
  lose: "answer" | "request" | undefined;
  refuse: string | undefined;
  /** Until when the next answer takes. */
  wait: Promise<void> | undefined;
  private done = new Set<string>();

  open(contents: string) {
    this.file = this.doc = contents;
    this.requests = [];
    this.lose = this.refuse = this.wait = undefined;
    this.done.clear();
  }

  /** Somebody else edits in CoCalc. */
  edit(contents: string) {
    this.file = this.doc = contents;
  }

  async save(request: any, change: (doc: string) => string) {
    this.requests.push(request);
    const { lose, wait } = this;
    this.lose = this.wait = undefined;
    if (lose === "request") throw timeout();
    if (this.refuse) throw new Error(this.refuse);
    const number = `${request.journal_id}:${request.sequence}`;
    const duplicate = this.done.has(number);
    const hash = mockSha(this.file);
    if (!duplicate && hash !== request.base_sha256) {
      throw etag("file changed on the server");
    }
    if (!duplicate) {
      this.doc = change(this.doc);
      this.done.add(number);
    }
    if (duplicate && hash !== request.base_sha256 && this.file !== this.doc) {
      throw etag("file changed after the journal commit");
    }
    this.file = this.doc;
    if (lose === "answer") throw timeout();
    const answer = { contents: this.doc };
    await wait;
    return answer;
  }
}

const mockService = new Service();

jest.mock("./sha256", () => ({
  sha256Text: async (value: string) => mockSha(value),
}));
jest.mock("@cocalc/conat/project/edit-journal", () => ({
  editJournalAvailable: async () => true,
  saveTextJournal: async ({ request }: any) =>
    mockService.save(
      request,
      (doc) => mockApplyPatch(request.patch, doc)[0] as string,
    ),
  saveNotebookJournal: async ({ request }: any) =>
    mockService.save(request, () => request.contents),
}));
jest.mock("@cocalc/conat/project/jupyter/live-run", () => ({
  openJupyterLiveRunStore: jest.fn(),
}));
const mockApplyPatch = apply_patch as any;

const project = {
  host_id: "host-1",
  project_id: "11111111-1111-4111-8111-111111111111",
} as any;
const session = {
  accountId: "22222222-2222-4222-8222-222222222222",
  openProjectApi: async () => ({
    api: { jupyter: {} },
    lease: { client: {} },
  }),
  openProjectHost: async () => ({ client: {} }),
} as any;
const filesystem = {
  readFile: async () => mockService.file,
  writeFileIfUnchanged: async () => {
    throw new Error("test: not through the journal");
  },
} as any;

beforeEach(() => {
  jest.useFakeTimers();
  window.localStorage.clear();
  jest.mocked(openJupyterLiveRunStore).mockResolvedValue({
    close: () => undefined,
    getAll: () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
  } as any);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const settle = async (ms = 0) =>
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
// A save that a timer began still has to go through its steps.
const pause = async (ms: number) => {
  await settle(ms);
  await settle();
};
const click = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const viewOf = (name: string): EditorView =>
  EditorView.findFromDOM(screen.getByRole("textbox", { name }))!;
const type = (view: EditorView, at: number, insert: string) =>
  act(() => {
    const anchor = at + insert.length;
    view.dispatch({ changes: { from: at, insert }, selection: { anchor } });
  });

describe("a text file", () => {
  const ref = createRef<ExternalMergeHandle>();

  // As file-surface.tsx uses it.
  function Page({ externalChanged }: { externalChanged: boolean }) {
    const [contents, setContents] = useState(mockService.file);
    return (
      <CodeView
        contents={contents}
        externalChanged={externalChanged}
        filesystem={filesystem}
        onDirtyChange={() => undefined}
        onSaved={setContents}
        path="/home/user/notes.txt"
        project={project}
        readOnly={false}
        ref={ref}
        session={session}
      />
    );
  }

  async function open(contents: string) {
    mockService.open(contents);
    const page = render(<Page externalChanged={false} />);
    await click("Edit");
    await settle();
    const view = viewOf("Edit notes.txt");
    return {
      setExternalChanged: (externalChanged: boolean) =>
        page.rerender(<Page externalChanged={externalChanged} />),
      text: () => viewOf("Edit notes.txt").state.doc.toString(),
      view,
    };
  }

  /** Until the state where the person has typed on after a lost answer. */
  async function typedOn(contents = "hello\n") {
    const page = await open(contents);
    type(page.view, 5, " world");
    mockService.lose = "answer";
    await click("Save");
    expect(mockService.file).toBe(contents.replace("hello", "hello world"));
    expect(screen.queryByText("Saved.")).toBeNull();
    type(page.view, 11, ", and more");
    return page;
  }

  it("keeps and saves what was typed after a lost answer", async () => {
    const { text, view } = await typedOn();
    await click("Save");
    expect(text()).toBe("hello world, and more\n");
    expect(mockService.file).toBe("hello world, and more\n");
    expect(view.state.selection.main.head).toBe(21);
    const [first, repeated, next, ...others] = mockService.requests;
    expect(others).toEqual([]);
    expect(repeated).toEqual(first);
    expect(next.sequence).toBe(first.sequence + 1);
    expect(screen.getByText("Saved.")).toBeInTheDocument();
    expect(screen.queryByText(/unsaved/)).toBeNull();
  });

  it("does so without a click too", async () => {
    const { text } = await typedOn();
    await pause(11_000);
    expect(text()).toBe("hello world, and more\n");
    expect(mockService.file).toBe("hello world, and more\n");
  });

  it("does so if the first save never arrived", async () => {
    const { text, view } = await open("hello\n");
    type(view, 5, " world");
    mockService.lose = "request";
    await click("Save");
    type(view, 11, "!");
    await click("Save");
    expect(text()).toBe("hello world!\n");
    expect(mockService.file).toBe("hello world!\n");
  });

  it("does so while its own save is reported as an outside change", async () => {
    const { setExternalChanged, text } = await typedOn();
    setExternalChanged(true);
    await click("Save");
    expect(text()).toBe("hello world, and more\n");
    expect(mockService.file).toBe("hello world, and more\n");
  });

  it("keeps the draft and says so while there is no answer", async () => {
    const { text } = await typedOn();
    mockService.lose = "answer";
    await click("Save");
    expect(text()).toBe("hello world, and more\n");
    expect(screen.getByText(/doesn't know yet whether/)).toBeInTheDocument();
    expect(screen.getByText(/unsaved/)).toBeInTheDocument();
    await click("Save");
    expect(mockService.file).toBe("hello world, and more\n");
  });

  it("joins the changes of a second editor, for review", async () => {
    const { text, view } = await typedOn("hello\nmiddle\nend\n");
    mockService.edit("hello world\nmiddle\nend of theirs\n");
    await click("Save");
    const joined = "hello world, and more\nmiddle\nend of theirs\n";
    expect(text()).toBe(joined);
    expect(view.state.selection.main.head).toBe(21);
    expect(mockService.file).toBe("hello world\nmiddle\nend of theirs\n");
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(screen.getByText(/Review the result/)).toBeInTheDocument();
    await settle(60_000);
    expect(mockService.requests).toHaveLength(2);
    await click("Save");
    expect(mockService.file).toBe(joined);
    expect(screen.getByText("Saved.")).toBeInTheDocument();
  });

  it("drops nothing if a second editor changed the same text", async () => {
    const { text } = await typedOn();
    mockService.edit("hello world, says somebody else\n");
    await click("Save");
    expect(text()).toBe("hello world, and more\n");
    expect(mockService.file).toBe("hello world, says somebody else\n");
    expect(screen.getByText(/can't be merged/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("can merge a file that was changed outside after the save", async () => {
    const { text } = await typedOn("hello\nmiddle\nend\n");
    // (e.g. in a terminal, so not through the service)
    mockService.file = "hello world\nmiddle\nend of theirs\n";
    await click("Save");
    expect(text()).toBe("hello world, and more\nmiddle\nend\n");
    expect(screen.getByText(/last save were written/)).toBeInTheDocument();
    mockService.doc = mockService.file;
    act(() => {
      expect(ref.current!.mergeExternal(mockService.file)).toEqual({
        clean: true,
        dirty: true,
      });
    });
    const joined = "hello world, and more\nmiddle\nend of theirs\n";
    expect(text()).toBe(joined);
    await click("Save");
    expect(mockService.file).toBe(joined);
  });

  it("doesn't repeat a refused save, and never reuses its number", async () => {
    const { text, view } = await open("hello\n");
    type(view, 5, " world");
    mockService.refuse = "edit journal patch is too large";
    await click("Save");
    await settle(120_000);
    expect(mockService.requests).toHaveLength(1);
    expect(text()).toBe("hello world\n");
    mockService.refuse = undefined;
    type(view, 11, "!");
    await pause(11_000);
    expect(mockService.requests.map(({ sequence }) => sequence)).toEqual([
      0, 1,
    ]);
    expect(mockService.file).toBe("hello world!\n");
  });

  it("keeps merged and previewed drafts unsaved until they are saved", async () => {
    const { text, view } = await open("hello\nmiddle\nend\n");
    type(view, 5, " world");
    mockService.edit("hello\nmiddle\nend of theirs\n");
    act(() => {
      ref.current!.mergeExternal(mockService.file);
    });
    expect(screen.getByText(/unsaved/)).toBeInTheDocument();
    await click("Preview");
    await click("Edit");
    expect(screen.getByText(/unsaved/)).toBeInTheDocument();
    type(viewOf("Edit notes.txt"), 11, "!");
    await click("Save");
    expect(text()).toBe("hello world!\nmiddle\nend of theirs\n");
    expect(mockService.file).toBe("hello world!\nmiddle\nend of theirs\n");
  });
});

describe("a notebook", () => {
  const ref = createRef<ExternalMergeHandle>();
  const cell = (id: string | undefined, source: string) => ({
    cell_type: "code",
    execution_count: null,
    ...(id ? { id } : {}),
    metadata: {},
    outputs: [],
    source,
  });
  const contentsOf = (cells: any[]) =>
    `${JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1)}\n`;
  const sources = (contents: string) =>
    JSON.parse(contents).cells.map(({ source }: any) => source);
  const shown = () =>
    screen
      .getAllByRole("textbox")
      .map((element) => EditorView.findFromDOM(element)!.state.doc.toString());

  async function typedOn(cells = [cell("a", "1"), cell("b", "2")]) {
    mockService.open(contentsOf(cells));
    render(
      <NotebookEditor
        baseContents={mockService.file}
        filesystem={filesystem}
        notebook={JSON.parse(mockService.file)}
        path="/home/user/test.ipynb"
        project={project}
        readOnly={false}
        ref={ref}
        session={session}
      />,
    );
    await settle();
    type(viewOf("Source for cell 1"), 1, "0");
    mockService.lose = "answer";
    await click("Save notebook");
    expect(sources(mockService.file)[0]).toBe("10");
    expect(screen.queryByText("Notebook saved.")).toBeNull();
    type(viewOf("Source for cell 1"), 2, "0");
  }

  it("keeps and saves text and cells that came after a lost answer", async () => {
    await typedOn();
    await click("Add code cell");
    type(viewOf("Source for cell 3"), 0, "new");
    await click("Save notebook");
    expect(shown()).toEqual(["100", "2", "new"]);
    expect(sources(mockService.file)).toEqual(["100", "2", "new"]);
    const [first, repeated, next, ...others] = mockService.requests;
    expect(others).toEqual([]);
    expect(repeated).toEqual(first);
    expect(next.sequence).toBe(first.sequence + 1);
    expect(screen.getByText("Notebook saved.")).toBeInTheDocument();
  });

  it("keeps moved and deleted cells", async () => {
    await typedOn([cell("a", "1"), cell("b", "2"), cell("c", "3")]);
    jest.spyOn(window, "confirm").mockReturnValue(true);
    await click("Move cell 1 down");
    await click("Delete cell 3");
    expect(shown()).toEqual(["2", "100"]);
    await click("Save notebook");
    expect(shown()).toEqual(["2", "100"]);
    expect(sources(mockService.file)).toEqual(["2", "100"]);
  });

  it("keeps a cell that is added while the answer is awaited", async () => {
    await typedOn();
    let answer!: () => void;
    mockService.wait = new Promise<void>((resolve) => (answer = resolve));
    await click("Save notebook");
    await click("Move cell 1 down");
    answer();
    await settle();
    expect(shown()).toEqual(["2", "100"]);
    await pause(11_000);
    expect(sources(mockService.file)).toEqual(["2", "100"]);
  });

  it("keeps the cursor and works for cells without an id", async () => {
    await typedOn([cell(undefined, "1"), cell(undefined, "2")]);
    await click("Save notebook");
    expect(shown()).toEqual(["100", "2"]);
    expect(viewOf("Source for cell 1").state.selection.main.head).toBe(3);
    expect(sources(mockService.file)).toEqual(["100", "2"]);
    // (the page makes up the ids, and they must not change for the repetition)
    const [first, repeated] = mockService.requests;
    expect(repeated).toEqual(first);
  });

  it("joins another cell of a second editor, for review", async () => {
    await typedOn();
    mockService.edit(contentsOf([cell("a", "10"), cell("b", "2 theirs")]));
    await click("Save notebook");
    expect(shown()).toEqual(["100", "2 theirs"]);
    expect(sources(mockService.file)).toEqual(["10", "2 theirs"]);
    expect(screen.getByText(/Review the result/)).toBeInTheDocument();
    await settle(60_000);
    expect(mockService.requests).toHaveLength(2);
    await click("Save notebook");
    expect(sources(mockService.file)).toEqual(["100", "2 theirs"]);
  });

  it("drops nothing if a second editor changed the same cell", async () => {
    await typedOn();
    mockService.edit(contentsOf([cell("a", "10 theirs"), cell("b", "2")]));
    await click("Save notebook");
    expect(shown()).toEqual(["100", "2"]);
    expect(sources(mockService.file)).toEqual(["10 theirs", "2"]);
    expect(screen.getByText(/can't be merged/)).toBeInTheDocument();
  });
});

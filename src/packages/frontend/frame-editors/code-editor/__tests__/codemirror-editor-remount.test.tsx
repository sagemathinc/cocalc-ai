/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Splitting a frame unmounts its editor and mounts it again with the same id,
// and the existing CodeMirror instance is then reused.  Typing must be saved
// after that just as before.

import { render } from "@testing-library/react";
import * as CodeMirror from "codemirror";
import { Map } from "immutable";

import { SAVE_DEBOUNCE_MS, SAVE_MAX_WAIT_MS } from "../const";
import { CodemirrorEditor } from "../codemirror-editor";
import { close } from "../doc";

jest.mock("../../generic/codemirror-plugins", () => ({}));
jest.mock("../../codemirror/cm-options", () => ({ cm_options: () => ({}) }));
jest.mock("../../codemirror/util", () => ({ init_style_hacks: () => {} }));
jest.mock("../../codemirror/codemirror-state", () => ({
  get_state: () => undefined,
  set_state: () => {},
}));
jest.mock("@cocalc/frontend/codemirror/util", () => ({
  initFold: () => {},
  saveFold: () => {},
}));
jest.mock("@cocalc/frontend/jupyter/cursors", () => ({ Cursors: () => null }));
jest.mock("../../frame-tree/path", () => ({ Path: () => null }));
jest.mock("../codemirror-gutter-markers", () => ({
  GutterMarkers: () => null,
}));
jest.mock("../codemirror-minimap", () => ({ CodeMirrorMinimap: () => null }));

const PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const PATH = "a.txt";

function fakeActions() {
  const _cm: { [id: string]: CodeMirror.Editor } = {};
  return {
    _cm,
    path: PATH,
    set_cm: (id: string, cm: CodeMirror.Editor) => {
      _cm[id] = cm;
    },
    set_value: jest.fn(),
    syncstring_commit: jest.fn(),
    exit_undo_mode: jest.fn(),
    save_editor_state: jest.fn(),
    set_active_id: jest.fn(),
    set_cursor_locs: jest.fn(),
  };
}

function mount(actions: ReturnType<typeof fakeActions>) {
  return render(
    <CodemirrorEditor
      id="frame-1"
      actions={actions}
      path={PATH}
      project_id={PROJECT_ID}
      font_size={14}
      editor_state={Map() as any}
      read_only={false}
      is_current={false}
      resize={0}
      editor_settings={Map() as any}
    />,
  );
}

function type(cm: CodeMirror.Editor, text: string) {
  cm.getDoc().replaceRange(text, { line: 0, ch: 0 }, undefined, "+input");
}

describe("saving what the user types", () => {
  beforeAll(() => {
    // jsdom has no layout; CodeMirror measures text when it draws.
    const rects = () => [] as unknown as DOMRectList;
    const rect = () => ({ left: 0, right: 0, top: 0, bottom: 0 }) as DOMRect;
    Range.prototype.getClientRects = rects;
    Range.prototype.getBoundingClientRect = rect;
  });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    close(PROJECT_ID, PATH);
  });

  // mounts = how often the frame has been mounted before the user types
  it.each([1, 2, 3])("saves with the frame mounted %d time(s)", (mounts) => {
    const actions = fakeActions();
    let view = mount(actions);
    const cm = actions._cm["frame-1"];
    for (let i = 1; i < mounts; i++) {
      view.unmount();
      view = mount(actions);
    }
    // it really is the same editor, and it is in the page
    expect(actions._cm["frame-1"]).toBe(cm);
    expect(view.container.contains(cm.getWrapperElement())).toBe(true);
    jest.advanceTimersByTime(SAVE_MAX_WAIT_MS);
    actions.syncstring_commit.mockClear();
    actions.exit_undo_mode.mockClear();

    type(cm, "x");
    expect(actions.exit_undo_mode).toHaveBeenCalledTimes(1);
    expect(actions.syncstring_commit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(SAVE_DEBOUNCE_MS);
    // exactly once: no listener of an earlier mount is left
    expect(actions.syncstring_commit).toHaveBeenCalledTimes(1);
  });

  it("saves during steady typing after the frame was mounted again", () => {
    const actions = fakeActions();
    mount(actions).unmount();
    mount(actions);
    const cm = actions._cm["frame-1"];
    jest.advanceTimersByTime(SAVE_MAX_WAIT_MS);
    actions.syncstring_commit.mockClear();

    const step = SAVE_DEBOUNCE_MS / 3;
    for (let t = 0; t <= SAVE_MAX_WAIT_MS; t += step) {
      type(cm, "x");
      jest.advanceTimersByTime(step);
    }
    expect(actions.syncstring_commit).toHaveBeenCalled();
  });

  it("does not save a remote change after the frame was mounted again", () => {
    const actions = fakeActions();
    mount(actions).unmount();
    mount(actions);
    const cm = actions._cm["frame-1"];
    jest.advanceTimersByTime(SAVE_MAX_WAIT_MS);
    actions.syncstring_commit.mockClear();

    (cm as any)._applying_remote = true;
    type(cm, "x");
    (cm as any)._applying_remote = false;
    jest.advanceTimersByTime(SAVE_MAX_WAIT_MS);
    expect(actions.syncstring_commit).not.toHaveBeenCalled();
  });
});

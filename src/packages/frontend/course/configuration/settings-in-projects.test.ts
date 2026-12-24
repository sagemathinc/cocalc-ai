/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// After a course setting is changed, the student projects are configured from
// what is in the course store, so the store must have the new value by then.

import { fromJS } from "immutable";
import { createDbCodec } from "patchflow";

import { CourseActions } from "../actions";

// The course document. As in SyncDoc, a change is only announced after the
// current turn of the event loop, unless the commit asks for it at once.
class CourseDocument {
  private doc: any = createDbCodec({
    primaryKeys: ["table", "handout_id", "student_id", "assignment_id"],
    stringCols: ["title", "description", "email_invite"],
  }).fromString("");
  private changed: any[] = [];

  constructor(private onChange: (changes: any) => void) {}

  get_state = () => "ready";
  has_unsaved_changes = () => false;
  get_one = (where) => {
    const record = this.doc.getOne(
      where.toJS ? { table: where.get("table") } : where,
    );
    return record == null ? undefined : fromJS(record.toJS?.() ?? record);
  };
  set = (obj) => {
    this.doc = this.doc.set(obj);
    this.changed.push({ table: obj.table });
    setTimeout(this.announce, 0);
  };
  commit = ({ emitChangeImmediately = false } = {}) => {
    if (emitChangeImmediately) this.announce();
  };
  private announce = () => {
    if (this.changed.length == 0) return;
    const changes = fromJS(this.changed);
    this.changed = [];
    this.onChange(changes);
  };
}

async function setup() {
  let state: any = fromJS({
    settings: {},
    students: {},
    assignments: {},
    handouts: {},
  });
  const store: any = {
    getState: () => state,
    get: (key: string) => state.get(key),
    getIn: (path: string[]) => state.getIn(path),
    once: (_event: string, f: () => void) => onChange.push(f),
  };
  const onChange: (() => void)[] = [];
  const actions = new CourseActions("course", {
    getStore: () => store,
    _set_state: () => {},
  } as any);
  actions.get_store = () => store;
  actions.setState = ((obj) => {
    state = state.merge(obj);
    for (const f of onChange.splice(0)) f();
  }) as any;
  actions.syncdb = new CourseDocument(actions.syncdb_change) as any;

  // what the student projects are configured with
  const sent: any[] = [];
  const send = async () => {
    sent.push(state.get("settings").toJS());
  };
  actions.student_projects.configure_all_projects = send;
  actions.student_projects.set_all_student_project_course_info = send as any;
  return { configuration: actions.configuration, sent };
}

describe("student projects are configured with the new value of", () => {
  it.each([
    [
      "what students may do in their projects",
      (c) => c.set_student_project_functionality({ disableTerminals: true }),
      { student_project_functionality: { disableTerminals: true } },
    ],
    [
      "whether students may add collaborators",
      (c) => c.set_allow_collabs(false),
      { allow_collabs: false },
    ],
    [
      "who pays",
      (c) => {
        c.set_pay_choice("institute", true);
        return c.configure_all_projects();
      },
      { institute_pay: true, student_pay: false },
    ],
    [
      "the membership that is required",
      (c) => c.set_course_membership({ required_membership_class: "member" }),
      { required_membership_class: "member" },
    ],
    [
      "whether invitations are only for the address they were sent to",
      (c) => c.set_require_invite_email_match(true),
      { require_invite_email_match: true },
    ],
  ])("%s", async (_name, change: (c: any) => unknown, expected) => {
    const { configuration, sent } = await setup();
    await change(configuration);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject(expected);
  });
});

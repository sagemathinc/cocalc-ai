/*
 *  This file is part of CoCalc: Copyright © 2027 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Closing the course while students are being removed.  Opening and closing it,
// and all actions, are the real ones; only the document and the calls to the
// hub are replaced.

const remove = jest.fn();
const alertMessage = jest.fn();
const syncdbs: any[] = [];

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    account_id: "teacher",
    is_signed_in: () => true,
    server_time: () => new Date(),
    async_query: async () => ({
      query: { account_project_index: [{ users_summary: {} }] },
    }),
    project_collaborators: {
      ensure_course_manager_access: async ({ project_ids }) =>
        project_ids.map((project_id: string) => ({
          project_id,
          added_account_ids: [],
        })),
      list_invites: async () => [],
      remove: (...args: any[]) => remove(...args),
    },
  },
}));
jest.mock("@cocalc/frontend/alerts", () => ({
  alert_message: (...args: any[]) => alertMessage(...args),
}));
jest.mock("@cocalc/frontend/app-framework/project-runtime", () => ({
  ensureProjectReduxRuntime: async () => undefined,
}));
jest.mock("../sync", () => ({
  create_sync_db: () => {
    let state = "ready";
    const syncdb = {
      get_state: () => state,
      get_doc: () => undefined,
      get_one: ({ student_id }) => STUDENTS.get(student_id),
      close: () => (state = "closed"),
      set: jest.fn(),
      commit: jest.fn(),
    };
    syncdbs.push(syncdb);
    return syncdb;
  },
}));

jest.mock("@cocalc/frontend/projects/store", () => ({
  store: {
    get: () => undefined,
    getIn: () => undefined,
    get_state: () => "opened",
  },
}));

import { fromJS, Map as iMap } from "immutable";

import { redux } from "@cocalc/frontend/app-framework";
import { ProjectsActions } from "@cocalc/frontend/projects/actions";
import type { CourseActions } from "../actions";
import { init_redux, remove_redux } from "../redux";

const PATH = "a.course";
const COURSE = "course";
const student = (student_id: string, project_id: string) => ({
  student_id,
  project_id,
  account_id: `${student_id}-account`,
  first_name: "Student",
  last_name: student_id.toUpperCase(),
});
const STUDENTS: any = fromJS({
  s1: student("s1", "p1"),
  s2: student("s2", "p2"),
});

function openCourse() {
  const name = init_redux(PATH, redux, COURSE);
  const actions: CourseActions = redux.getActions(name);
  actions.setState({
    students: STUDENTS,
    settings: iMap(),
  } as any);
  const configure = jest.fn();
  actions.student_projects.configure_all_projects = configure;
  return {
    actions,
    configure,
    syncdb: syncdbs[syncdbs.length - 1],
    error: () => actions.get_store().get("error"),
  };
}

const closeCourse = () => remove_redux(PATH, redux, COURSE);

// The hub's answers, given when the test says so: s1 owns their project, and
// removing s2 fails.
let answer: () => void;
let asked: jest.Mock;

beforeEach(() => {
  alertMessage.mockReset();
  const answered = new Promise<void>((resolve) => (answer = resolve));
  asked = jest.fn();
  remove.mockReset().mockImplementation(async ({ project_id }) => {
    asked();
    await answered;
    if (project_id === "p2") throw Error("refused");
    return { not_removed: "owner" };
  });
  const projectsActions = new ProjectsActions("projects", {
    getStore: () => iMap({ account_id: "teacher" }),
    getProjectActions: () => ({ async_log: async () => undefined }),
    _set_state: () => undefined,
  } as any);
  const getStore = redux.getStore.bind(redux);
  jest
    .spyOn(redux, "getStore")
    .mockImplementation(((name: string) =>
      name === "projects"
        ? { removeListener: () => undefined }
        : name === "users"
          ? { get_name: () => undefined }
          : getStore(name)) as any);
  const getActions = redux.getActions.bind(redux);
  jest
    .spyOn(redux, "getActions")
    .mockImplementation(((name: string) =>
      name === "projects" ? projectsActions : getActions(name)) as any);
});

afterEach(() => {
  closeCourse();
  jest.restoreAllMocks();
});

async function untilAsked(times: number) {
  for (let i = 0; i < 100 && asked.mock.calls.length < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(asked).toHaveBeenCalledTimes(times);
}

const OWNS = expect.objectContaining({
  message: expect.stringContaining("Student S1 owns their project."),
});

describe.each<[string, (actions: CourseActions) => Promise<void>, number]>([
  ["removing an owner", ({ students }) => students.delete_student("s1"), 1],
  ["a removal that fails", ({ students }) => students.delete_student("s2"), 1],
  ["'Delete all'", ({ students }) => students.deleteAllStudents(), 2],
])("%s", (what, start, requests) => {
  const owner = what !== "a removal that fails";
  const fails = what !== "removing an owner";

  it("reports the result while the course is open", async () => {
    const course = openCourse();
    const done = start(course.actions);
    await untilAsked(requests);
    answer();
    await done;
    expect(alertMessage.mock.calls).toEqual(owner ? [[OWNS]] : []);
    expect(course.syncdb.commit).toHaveBeenCalledTimes(owner ? 1 : 0);
    if (fails) {
      expect(course.error()).toContain("Student S2: ");
    } else {
      expect(course.error()).toBeFalsy();
    }
    expect(course.configure).toHaveBeenCalledTimes(requests === 2 ? 1 : 0);
  });

  it("says nothing if the course was closed before the answer", async () => {
    const course = openCourse();
    const done = start(course.actions);
    await untilAsked(requests);
    closeCourse();
    answer();
    await done;
    expect(alertMessage).not.toHaveBeenCalled();
    expect(course.syncdb.set).not.toHaveBeenCalled();
    expect(course.configure).not.toHaveBeenCalled();
  });

  it("leaves the course alone if it was closed and opened again", async () => {
    const course = openCourse();
    const done = start(course.actions);
    await untilAsked(requests);
    closeCourse();
    const reopened = openCourse();
    expect(reopened.actions).not.toBe(course.actions);
    answer();
    await done;
    expect(alertMessage).not.toHaveBeenCalled();
    expect(reopened.error()).toBeFalsy();
    expect(reopened.syncdb.set).not.toHaveBeenCalled();
    expect(course.configure).not.toHaveBeenCalled();
    expect(reopened.configure).not.toHaveBeenCalled();
  });
});

it("doesn't configure the projects if the course is closed right after 'Delete all'", async () => {
  const course = openCourse();
  alertMessage.mockImplementation(() => void closeCourse());
  const done = course.actions.students.deleteAllStudents();
  await untilAsked(2);
  answer();
  await done;
  expect(alertMessage).toHaveBeenCalledTimes(1);
  expect(course.configure).not.toHaveBeenCalled();
});

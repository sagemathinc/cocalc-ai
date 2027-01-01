/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Removing students and changing the image when the hub refuses.  The course,
// students and projects actions are the real ones; only the calls to the hub
// are replaced, since what matters is how a refusal gets from there to the
// roster and the instructor.

const ensureAccess = jest.fn();
const listInvites = jest.fn();
const respondInvite = jest.fn();
const remove = jest.fn();
const asyncQuery = jest.fn();
const setCourseInfo = jest.fn();
const setRootfs = jest.fn();
const alertMessage = jest.fn();
let projectMap: any;

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    account_id: "teacher",
    is_signed_in: () => true,
    server_time: () => new Date(),
    async_query: (...args: any[]) => asyncQuery(...args),
    project_collaborators: {
      ensure_course_manager_access: (...args: any[]) => ensureAccess(...args),
      list_invites: (...args: any[]) => listInvites(...args),
      respond_invite: (...args: any[]) => respondInvite(...args),
      remove: (...args: any[]) => remove(...args),
    },
  },
}));
jest.mock("@cocalc/frontend/alerts", () => ({
  alert_message: (...args: any[]) => alertMessage(...args),
}));
jest.mock("@cocalc/frontend/client/api", () => ({
  __esModule: true,
  default: (...args: any[]) => setCourseInfo(...args),
}));
jest.mock("@cocalc/frontend/rootfs/manifest", () => ({
  setProjectRootfsImage: (...args: any[]) => setRootfs(...args),
}));
jest.mock("@cocalc/frontend/app-framework/project-runtime", () => ({
  ensureProjectReduxRuntime: async () => undefined,
}));
jest.mock("@cocalc/frontend/project/use-project-course", () => ({
  ensureProjectCourseInfo: async () => undefined,
}));
jest.mock("@cocalc/frontend/projects/store", () => ({
  store: {
    get: (key: string) => (key === "project_map" ? projectMap : undefined),
    getIn: () => undefined,
    get_state: () => "opened",
    clearOpenAICache: () => undefined,
  },
}));

import { fromJS, Map as iMap } from "immutable";

import { redux } from "@cocalc/frontend/app-framework";
import { ProjectsActions } from "@cocalc/frontend/projects/actions";
import { store as projectsStore } from "@cocalc/frontend/projects/store";
import { StudentsActions } from "../students/actions";
import { CourseStore } from "../store";
import { StudentProjectsActions } from "./actions";

const REFUSED = "user must be a collaborator on project";

// Reasons by project id, as the hub gives them.
let reasons: Record<string, "not-found" | "deleted" | "unchecked">;
let refused: Set<string>;
let currentCourse: any;

function setup(
  students: Record<string, { project_id: string; deleted?: boolean }>,
) {
  const roster = fromJS(
    Object.fromEntries(
      Object.entries(students).map(([student_id, student]) => [
        student_id,
        {
          student_id,
          account_id: `${student_id}-account`,
          first_name: "Student",
          last_name: student_id.toUpperCase(),
          ...student,
        },
      ]),
    ),
  );
  const store = new CourseStore("course-test", redux as any);
  const state = iMap<string, any>({
    course_project_id: "course",
    course_filename: "a.course",
    students: roster,
    settings: fromJS({
      shared_project_id: "shared",
      student_project_rootfs_image: "new-image",
    }),
  });
  jest
    .spyOn(store, "get")
    .mockImplementation(((key: string, dflt: any) =>
      state.get(key, dflt)) as any);
  jest
    .spyOn(store, "getIn")
    .mockImplementation(((path: string[], dflt: any) =>
      state.getIn(path, dflt)) as any);
  const courseActions: any = {
    get_store: () => store,
    is_closed: () => false,
    set: jest.fn(),
    commit: jest.fn(),
    set_activity: jest.fn(() => 1),
    set_error: jest.fn(),
  };
  courseActions.resolve = ({ student_id }: { student_id: string }) => ({
    store,
    student: roster.get(student_id),
  });
  currentCourse = courseActions;
  courseActions.student_projects = new StudentProjectsActions(courseActions);
  courseActions.student_projects.configure_all_projects = jest.fn();
  return {
    students: new StudentsActions(courseActions),
    projects: courseActions.student_projects as StudentProjectsActions,
    removedFromRoster: () =>
      courseActions.set.mock.calls
        .map(([record]: any[]) => record)
        .filter((record: any) => record.deleted)
        .map((record: any) => record.student_id),
    errors: () => courseActions.set_error.mock.calls.map(([err]: any[]) => err),
  };
}

beforeEach(() => {
  reasons = {};
  refused = new Set();
  projectMap = iMap({ p1: iMap(), p2: iMap(), p3: iMap(), shared: iMap() });
  for (const mock of [ensureAccess, listInvites, respondInvite, remove]) {
    mock.mockReset();
  }
  for (const mock of [asyncQuery, setCourseInfo, setRootfs, alertMessage]) {
    mock.mockReset();
  }
  ensureAccess.mockImplementation(async ({ project_ids }) =>
    project_ids.map((project_id: string) => ({
      project_id,
      added_account_ids: [],
      ...(reasons[project_id]
        ? { error: reasons[project_id], reason: reasons[project_id] }
        : {}),
    })),
  );
  listInvites.mockResolvedValue([]);
  const refuse = async ({ project_id }: { project_id: string }) => {
    if (refused.has(project_id)) throw Error(REFUSED);
  };
  remove.mockImplementation(refuse);
  setRootfs.mockImplementation(refuse);
  asyncQuery.mockResolvedValue({
    query: { account_project_index: [{ users_summary: {} }] },
  });
  const projectsActions = new ProjectsActions("projects", {
    getStore: () => iMap({ account_id: "teacher" }),
    getProjectActions: () => ({ async_log: async () => undefined }),
    _set_state: () => undefined,
  } as any);
  jest
    .spyOn(redux, "getActions")
    .mockImplementation(((name: string) =>
      name === "projects" ? projectsActions : currentCourse) as any);
  jest
    .spyOn(redux, "getStore")
    .mockImplementation(((name: string) =>
      name === "users"
        ? { get_name: () => "A Student" }
        : name === "projects"
          ? projectsStore
          : undefined) as any);
});

afterEach(() => jest.restoreAllMocks());

describe("removing a student from a course", () => {
  it("removes them from their project and the shared project", async () => {
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(remove.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "p1",
      "shared",
    ]);
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
  });

  it.each(["p1", "shared"])(
    "keeps them in the roster, with one message, if the removal from %s is refused",
    async (project_id) => {
      refused.add(project_id);
      const course = setup({ s1: { project_id: "p1" } });
      await course.students.delete_student("s1");
      expect(course.removedFromRoster()).toEqual([]);
      expect(course.errors()).toEqual([expect.stringContaining(REFUSED)]);
      expect(alertMessage).not.toHaveBeenCalled();
    },
  );

  it("removes only the students that could be removed, with one message", async () => {
    refused.add("p2");
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
      s3: { project_id: "p3" },
    });
    await course.students.deleteAllStudents();
    expect(course.removedFromRoster().sort()).toEqual(["s1", "s3"]);
    expect(course.errors()).toEqual([expect.stringContaining("s2")]);
    expect(alertMessage).not.toHaveBeenCalled();
  });

  it("keeps them in the roster if the check times out, although all else would work", async () => {
    ensureAccess.mockRejectedValue(Error("timeout"));
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual([]);
    expect(course.errors()).toEqual([expect.stringContaining("timeout")]);
  });

  it("keeps them in the roster if the project couldn't be checked", async () => {
    reasons.p1 = "unchecked";
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual([]);
    expect(course.errors()).toHaveLength(1);
  });

  it.each(["not-found", "deleted"] as const)(
    "removes them if their project is %s",
    async (reason) => {
      reasons.p1 = reason;
      refused.add("p1");
      listInvites.mockRejectedValue(Error(REFUSED));
      const course = setup({ s1: { project_id: "p1" } });
      await course.students.delete_student("s1");
      expect(remove.mock.calls.map(([opts]) => opts.project_id)).toEqual([
        "shared",
      ]);
      expect(course.removedFromRoster()).toEqual(["s1"]);
      expect(course.errors()).toEqual([]);
      expect(alertMessage).not.toHaveBeenCalled();
    },
  );

  it("removes them if the shared project doesn't exist", async () => {
    reasons.shared = "not-found";
    refused.add("shared");
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
  });

  it("keeps them in the roster if the shared project couldn't be checked", async () => {
    reasons.shared = "unchecked";
    refused.add("shared");
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual([]);
    expect(course.errors()).toEqual([expect.stringContaining(REFUSED)]);
  });
});

describe("changing the image of all course projects", () => {
  const updatedInfo = () =>
    setCourseInfo.mock.calls.map(([, { project_id }]) => project_id);

  it("changes the good project and lists the failed one; a removed student doesn't matter", async () => {
    // s1 was removed from the course, and their project doesn't exist
    projectMap = projectMap.delete("p1");
    refused.add("p1").add("p2");
    const course = setup({
      s1: { project_id: "p1", deleted: true },
      s2: { project_id: "p2" },
      s3: { project_id: "p3" },
    });
    await expect(
      course.projects.set_all_student_project_rootfs(),
    ).rejects.toThrow("1 of 3 projects failed");
    expect(setRootfs.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "p2",
      "p3",
      "shared",
    ]);
    expect(updatedInfo()).toEqual(["p3"]);
    expect(course.errors()).toEqual([
      expect.stringContaining(`Student S2: Error: ${REFUSED}`),
    ]);
  });

  it("lists failures of both passes in one message", async () => {
    refused.add("p1");
    setCourseInfo.mockImplementation(async (_, { project_id }) => {
      if (project_id === "p2") throw Error("course info refused");
    });
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
      s3: { project_id: "p3" },
    });
    await expect(
      course.projects.set_all_student_project_rootfs(),
    ).rejects.toThrow("2 of 4 projects failed");
    expect(updatedInfo()).toEqual(["p2", "p3"]);
    expect(course.errors()).toHaveLength(1);
    expect(course.errors()[0]).toContain(`Student S1: Error: ${REFUSED}`);
    expect(course.errors()[0]).toContain(
      "Student S2: Error: course info refused",
    );
  });
});

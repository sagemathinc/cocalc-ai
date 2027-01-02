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
import { CourseActions } from "../actions";
import { StudentsActions } from "../students/actions";
import { CourseStore } from "../store";
import { StudentProjectsActions } from "./actions";

const REFUSED = "user must be a collaborator on project";

const pendingInvite = {
  invite_id: "invite",
  project_id: "p1",
  status: "pending",
  invite_source: "email",
  scope: "course_student",
  context: { student_id: "s1" },
};

// Reasons by project id, as the hub gives them.
let reasons: Record<
  string,
  "not-found" | "deleted" | "unchecked" | "other-course"
>;
let refused: Set<string>;
// project ids that the student who is removed owns
let owned: Set<string>;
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
  let state = iMap<string, any>({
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
  // The real ones, since it matters what the page still shows.
  const { set_error, replace_error, is_error_shown } = new CourseActions(
    "course-test",
    {
      getStore: () => store,
      _set_state: (change) => {
        state = state.merge(change["course-test"]);
      },
    } as any,
  );
  let closed = false;
  const takeOffList = (student_id: string) => {
    state = state.setIn(["students", student_id, "deleted"], true);
  };
  const courseActions: any = {
    get_store: () => {
      if (closed) throw Error("store is null");
      return store;
    },
    is_closed: () => closed,
    set: jest.fn((record) => {
      if (record.table === "students" && record.deleted) {
        takeOffList(record.student_id);
      }
    }),
    commit: jest.fn(),
    set_activity: jest.fn(() => 1),
    set_error,
    replace_error,
    is_error_shown,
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
    // what the page shows in the end
    errors: () => (state.get("error") ?? "").split("\n").filter((err) => err),
    closeErrors: () => set_error(""),
    closePage: () => (closed = true),
    committed: () => courseActions.commit.mock.calls.length > 0,
    takeOffList,
  };
}

beforeEach(() => {
  reasons = {};
  refused = new Set();
  owned = new Set();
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
  remove.mockImplementation(async (opts) => {
    await refuse(opts);
    if (owned.has(opts.project_id)) return { not_removed: "owner" };
  });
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

  it.each([
    ["p1", "the student's project", ["p1"]],
    ["shared", "the shared project", ["p1", "shared"]],
  ])(
    "keeps them in the roster, and says what happened, if the removal from %s is refused",
    async (project_id, label, tried) => {
      refused.add(project_id);
      const course = setup({ s1: { project_id: "p1" } });
      await course.students.delete_student("s1");
      expect(remove.mock.calls.map(([opts]) => opts.project_id)).toEqual(tried);
      expect(course.removedFromRoster()).toEqual([]);
      expect(course.errors()).toHaveLength(1);
      const [error] = course.errors();
      expect(error).toContain(
        `removing the student from ${label} failed: ${REFUSED}`,
      );
      expect(error).toContain("still listed in the course");
      expect(error).toContain("earlier changes may have been made");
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
    expect(course.errors()).toEqual([
      expect.stringContaining("Error deleting 1 student - Student S2: "),
    ]);
    expect(alertMessage).not.toHaveBeenCalled();
  });

  // All later calls would work here, and there is an invite to revoke.
  describe.each([
    ["p1", "the student's project"],
    ["shared", "the shared project"],
  ])("without a clear answer about %s", (project_id, label) => {
    const error = (error: string, reason?: string) => () => [
      { project_id, added_account_ids: [], error, reason },
    ];
    it.each<[string, () => any, string]>([
      ["it's unchecked", error("x", "unchecked"), "couldn't be checked"],
      [
        "an old hub says that it belongs to another course",
        error("project belongs to a different course project"),
        "belongs to a different course project",
      ],
      [
        "it has no course link",
        error(
          "project is not marked as belonging to a course. Run 'Reconfigure all Projects', then try again.",
        ),
        "Run 'Reconfigure all Projects', then try again. The student is still",
      ],
      [
        "an old hub didn't find it",
        error("project not found"),
        "project not found",
      ],
      [
        "an old hub didn't check it",
        error("project was not checked"),
        "project was not checked",
      ],
      ["the reason is unknown", error("x", "something-new"), "can't be used"],
      ["there is no answer for it", () => [], "couldn't be checked"],
      [
        "the answer is for another project",
        () => [{ project_id: "other", added_account_ids: [] }],
        "couldn't be checked",
      ],
      [
        "the check times out",
        () => {
          throw Error("timeout");
        },
        "couldn't be checked; try again (timeout)",
      ],
    ])(
      "revokes and removes nothing, and keeps them in the roster: %s",
      async (_, answer, message) => {
        listInvites.mockResolvedValue([pendingInvite]);
        ensureAccess.mockImplementation(async ({ project_ids }) => [
          ...project_ids
            .filter((id: string) => id !== project_id)
            .map((id: string) => ({ project_id: id, added_account_ids: [] })),
          ...answer(),
        ]);
        const course = setup({ s1: { project_id: "p1" } });
        await course.students.delete_student("s1");
        expect(respondInvite).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(course.removedFromRoster()).toEqual([]);
        expect(course.errors()).toEqual([expect.stringContaining(message)]);
        expect(course.errors()[0]).toContain(label);
        expect(course.errors()[0]).toContain("not removed from any project");
      },
    );
  });

  it("revokes the invite of a student who never accepted it", async () => {
    listInvites.mockResolvedValue([pendingInvite]);
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(respondInvite.mock.calls).toEqual([
      [{ invite_id: "invite", project_id: "p1", action: "revoke" }],
    ]);
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
  });

  it("counts as done when the hub removed them, but the list of projects doesn't catch up", async () => {
    asyncQuery.mockResolvedValue({
      query: {
        account_project_index: [
          { users_summary: { "s1-account": { group: "collaborator" } } },
        ],
      },
    });
    jest.useFakeTimers();
    try {
      const course = setup({ s1: { project_id: "p1" } });
      const done = course.students.delete_student("s1");
      await jest.advanceTimersByTimeAsync(60_000);
      await done;
      expect(remove.mock.calls.map(([opts]) => opts.project_id)).toEqual([
        "p1",
        "shared",
      ]);
      expect(course.removedFromRoster()).toEqual(["s1"]);
      expect(course.errors()).toEqual([]);
      expect(alertMessage).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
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
    expect(remove.mock.calls.map(([opts]) => opts.project_id)).toEqual(["p1"]);
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
  });
});

describe("removing students whose projects belong to another course", () => {
  // the project ids that any call which changes something was made for
  const changed = () =>
    [respondInvite, remove, setCourseInfo, setRootfs]
      .flatMap((mock) => mock.mock.calls)
      .map((args) => args.at(-1).project_id);
  const notices = () => alertMessage.mock.calls.map(([opts]) => opts);

  beforeEach(() => {
    listInvites.mockResolvedValue([pendingInvite]);
  });

  it("changes nothing in them, takes the student off the list and says so", async () => {
    reasons = { p1: "other-course", shared: "other-course" };
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(changed()).toEqual([]);
    expect(listInvites).not.toHaveBeenCalled();
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
    expect(notices()).toEqual([
      {
        type: "info",
        block: true,
        repeat: true,
        message:
          "The project of Student S1 belongs to another course. They were removed from this course's list. Nothing was changed in that project. The shared project belongs to another course. Nobody was removed from it.",
      },
    ]);
  });

  it("still removes them from this course's shared project", async () => {
    reasons.p1 = "other-course";
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(changed()).toEqual(["shared"]);
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(notices().map(({ message }) => message)).toEqual([
      "The project of Student S1 belongs to another course. They were removed from this course's list. Nothing was changed in that project. Students with access to this course's shared project were removed from it.",
    ]);
  });

  it("gives one true notice for a student with an account and one with only an email address", async () => {
    reasons = { p1: "other-course", p2: "other-course" };
    const course = setup({
      s1: { project_id: "p1" },
      s2: {
        project_id: "p2",
        account_id: undefined,
        email_address: "s2@example.com",
      },
    });
    course.projects.configure_all_projects = jest.fn(async () => undefined);
    await course.students.deleteAllStudents();
    expect(changed()).toEqual(["shared"]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(course.removedFromRoster().sort()).toEqual(["s1", "s2"]);
    expect(course.errors()).toEqual([]);
    expect(notices().map(({ message }) => message)).toEqual([
      "The projects of these students belong to another course: Student S1 and Student S2. They were removed from this course's list. Nothing was changed in those projects. Students with access to this course's shared project were removed from it.",
    ]);
  });

  it("still removes them from their own project if only the shared one is another course's", async () => {
    reasons.shared = "other-course";
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(new Set(changed())).toEqual(new Set(["p1"]));
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(notices().map(({ message }) => message)).toEqual([
      "The shared project belongs to another course. Nobody was removed from it.",
    ]);
  });

  it("removes nobody from the list if the other project has no clear answer", async () => {
    reasons = { p1: "other-course", shared: "unchecked" };
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(changed()).toEqual([]);
    expect(course.removedFromRoster()).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it("gives one notice for all students, which stays when the configure run has ended", async () => {
    reasons = {
      p1: "other-course",
      p2: "other-course",
      p3: "other-course",
      shared: "other-course",
    };
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
      s3: { project_id: "p3", deleted: true }, // already off the list
    });
    const configured = jest.fn(async () => {
      // the notice is there before the run, and nothing closes it
      expect(notices()).toHaveLength(1);
    });
    course.projects.configure_all_projects = configured;
    await course.students.deleteAllStudents();
    expect(configured).toHaveBeenCalledTimes(1);
    expect(changed()).toEqual([]);
    expect(course.removedFromRoster().sort()).toEqual(["s1", "s2", "s3"]);
    expect(course.errors()).toEqual([]);
    expect(notices()).toEqual([
      {
        type: "info",
        block: true,
        repeat: true,
        message:
          "The projects of these students belong to another course: Student S1 and Student S2. They were removed from this course's list. Nothing was changed in those projects. The shared project belongs to another course. Nobody was removed from it.",
      },
    ]);
  });
});

describe("removing students who own their projects", () => {
  const messages = () => alertMessage.mock.calls.map(([opts]) => opts.message);

  // The list of projects still has the owner, and always will.
  beforeEach(() => {
    asyncQuery.mockResolvedValue({
      query: {
        account_project_index: [
          { users_summary: { "s1-account": { group: "owner" } } },
        ],
      },
    });
    remove.mockImplementation(async ({ project_id }) => {
      if (owned.has(project_id)) return { not_removed: "owner" };
    });
  });

  it("takes the student off the list, and says at once that they still own the project", async () => {
    owned.add("p1");
    reasons.shared = "not-found";
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(course.errors()).toEqual([]);
    expect(alertMessage.mock.calls).toEqual([
      [
        {
          type: "info",
          block: true,
          repeat: true,
          message:
            "Student S1 owns their project. They were removed from this course's list, but still own that project and can use it.",
        },
      ],
    ]);
  });

  it("gives one notice for several, which doesn't count the others", async () => {
    owned.add("p1").add("p2");
    reasons.shared = "not-found";
    asyncQuery.mockResolvedValue({
      query: { account_project_index: [{ users_summary: {} }] },
    });
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
      s3: { project_id: "p3" },
    });
    await course.students.deleteAllStudents();
    expect(course.removedFromRoster().sort()).toEqual(["s1", "s2", "s3"]);
    expect(messages()).toEqual([
      "These students own their projects: Student S1 and Student S2. They were removed from this course's list, but still own those projects and can use them.",
    ]);
  });

  it("says so for the shared project too", async () => {
    owned.add("shared");
    asyncQuery.mockResolvedValue({
      query: { account_project_index: [{ users_summary: {} }] },
    });
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.removedFromRoster()).toEqual(["s1"]);
    expect(messages()).toEqual([
      "Student S1 owns this course's shared project. They can't be removed from it, and can still use it.",
    ]);
  });

  it("is true for an owner of the shared project beside a student of another course", async () => {
    owned.add("shared");
    reasons.p2 = "other-course";
    remove.mockImplementation(async ({ project_id, account_id }) => {
      if (project_id === "shared" && account_id === "s1-account") {
        return { not_removed: "owner" };
      }
    });
    asyncQuery.mockResolvedValue({
      query: { account_project_index: [{ users_summary: {} }] },
    });
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
    });
    await course.students.deleteAllStudents();
    expect(messages()).toEqual([
      "Student S1 owns this course's shared project. They can't be removed from it, and can still use it. The project of Student S2 belongs to another course. They were removed from this course's list. Nothing was changed in that project. Apart from those who own it, the students who were removed from this course's list were also removed from its shared project, if they had access to it.",
    ]);
  });

  it("names at most 20 students", async () => {
    reasons.shared = "not-found";
    asyncQuery.mockResolvedValue({
      query: { account_project_index: [{ users_summary: {} }] },
    });
    const students = {};
    for (let i = 1; i <= 23; i++) {
      students[`s${i}`] = { project_id: `q${i}` };
      owned.add(`q${i}`);
      projectMap = projectMap.set(`q${i}`, iMap());
    }
    const course = setup(students);
    await course.students.deleteAllStudents();
    const [message] = messages();
    expect(message.match(/Student S\d+/g)).toHaveLength(20);
    expect(message).toContain(" and 3 more. They were removed");
  });

  it("finds them in the list of projects by an id in capital letters too", async () => {
    setup({ s1: { project_id: "p1" } });
    const actions: any = redux.getActions("projects");
    for (const target_account_id of ["s1-account", "S1-ACCOUNT"]) {
      expect(
        await actions.projectedProjectUserMatches({
          project_id: "p1",
          target_account_id,
          expected: null, // gone from the list
        }),
      ).toBe(false);
    }
  });

  it("shows a clear error at once to the other callers", async () => {
    owned.add("p1");
    setup({ s1: { project_id: "p1" } });
    await redux.getActions("projects").remove_collaborator("p1", "s1-account");
    expect(messages()).toEqual([
      expect.stringContaining("the owner of a project can't be removed"),
    ]);
  });
});

describe("the error about students who couldn't be removed", () => {
  const technical = ` - callHub: subject='hub.account.x.api', name='projects.removeCollaborator', code='unknown'`;

  it("has no technical details", async () => {
    remove.mockRejectedValue(Error(REFUSED + technical));
    const course = setup({ s1: { project_id: "p1" } });
    await course.students.delete_student("s1");
    expect(course.errors()).toEqual([expect.stringContaining(REFUSED)]);
    expect(course.errors()[0]).toContain("still listed in the course");
    expect(course.errors()[0]).not.toContain("callHub");
  });

  it("names only those who are left, and goes with the last one", async () => {
    refused.add("p1").add("p2");
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
    });
    await course.students.deleteAllStudents();
    expect(course.errors()).toEqual([
      expect.stringMatching(/^Error deleting 2 students - .*S1: .*S2: /),
    ]);
    refused.delete("p1");
    await course.students.delete_student("s1");
    expect(course.errors()).toEqual([
      expect.stringContaining("Error deleting 1 student - Student S2: "),
    ]);
    refused.delete("p2");
    await course.students.delete_student("s2");
    expect(course.errors()).toEqual([]);
  });

  it("doesn't say that somebody is in the course who was off the list before", async () => {
    reasons.p1 = "unchecked";
    refused.add("p2");
    const course = setup({
      s1: { project_id: "p1", deleted: true },
      s2: { project_id: "p2", deleted: true },
    });
    await course.students.deleteAllStudents();
    const [error] = course.errors();
    expect(error).toContain(
      "no longer in the course, and was not removed from any project",
    );
    expect(error).toContain("no longer listed in the course");
    expect(error).not.toContain("still");
  });

  it("isn't contradicted by the notice about the shared project", async () => {
    reasons.p1 = "other-course";
    refused.add("p2");
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
    });
    await course.students.deleteAllStudents();
    expect(course.errors()).toEqual([expect.stringContaining("S2")]);
    expect(alertMessage.mock.calls.map(([{ message }]) => message)).toEqual([
      "The project of Student S1 belongs to another course. They were removed from this course's list. Nothing was changed in that project. The students who were removed from this course's list were also removed from its shared project, if they had access to it.",
    ]);
  });

  it("doesn't come back after it was closed, when another removal works", async () => {
    refused.add("p1");
    const course = setup({
      s1: { project_id: "p1" },
      s3: { project_id: "p3" },
    });
    await course.students.delete_student("s1");
    expect(course.errors()).toHaveLength(1);
    course.closeErrors();
    await course.students.delete_student("s3");
    expect(course.removedFromRoster()).toEqual(["s3"]);
    expect(course.errors()).toEqual([]);
  });

  it("names only the new failure after it was closed", async () => {
    refused.add("p1").add("p2");
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
    });
    await course.students.delete_student("s1");
    course.closeErrors();
    await course.students.delete_student("s2");
    expect(course.errors()).toEqual([
      expect.stringContaining("Error deleting 1 student - Student S2: "),
    ]);
  });

  it("doesn't name somebody who was removed elsewhere since then", async () => {
    refused.add("p1").add("p2");
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
      s3: { project_id: "p3" },
    });
    await course.students.delete_student("s1");
    await course.students.delete_student("s2");
    course.takeOffList("s1"); // by another teacher
    await course.students.delete_student("s3");
    expect(course.errors()).toEqual([
      expect.stringContaining("Error deleting 1 student - Student S2: "),
    ]);
  });

  it("doesn't keep 'Delete all' from going on when the page was closed", async () => {
    const course = setup({
      s1: { project_id: "p1" },
      s2: { project_id: "p2" },
    });
    course.projects.configure_all_projects = jest.fn();
    remove.mockImplementation(async ({ project_id }) => {
      if (project_id === "p1") {
        course.closePage();
        throw Error(REFUSED);
      }
    });
    await course.students.deleteAllStudents();
    expect(course.removedFromRoster()).toEqual(["s2"]);
    expect(course.committed()).toBe(true);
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
      expect.stringContaining(`Student S2: ${REFUSED}`),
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
    expect(course.errors()[0]).toContain(`Student S1: ${REFUSED}`);
    expect(course.errors()[0]).toContain("Student S2: course info refused");
  });
});

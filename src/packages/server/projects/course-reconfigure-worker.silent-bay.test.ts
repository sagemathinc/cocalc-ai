/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When a bay doesn't answer, a student's project on it is not found. A course
// reconfiguration must not take it for missing and create another.

const MANAGER = "11111111-1111-4111-8111-111111111111";
const COURSE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACCOUNT = "44444444-4444-4444-8444-444444444444";

let op: any;
let claimed: boolean;
let silentBay: boolean;
let existingProjects: Set<string>;
let createProject: jest.Mock;
let reconcile: jest.Mock;
let finish: (update: any) => void;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    connect: async () => ({
      query: async () => ({ rows: [] }),
      release: () => undefined,
    }),
    query: async (_sql: string, [ids]: [string[]]) => ({
      rows: ids
        .filter((id) => existingProjects.has(id))
        .map((project_id) => ({ project_id, bay_id: "bay-0" })),
    }),
  }),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  getInterBayBridge: jest.fn(),
}));
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountById: async (account_id: string) => ({ account_id }),
}));
jest.mock("@cocalc/server/inter-bay/directory", () => ({
  PROJECT_NOT_CHECKED: "project couldn't be checked; try again",
  resolveProjectBay: async () => null,
  resolveProjectBayStrict: async () => {
    if (silentBay) throw Error("timeout");
    return null;
  },
}));
jest.mock("@cocalc/server/lro/lro-db", () => ({
  claimLroOps: async () => {
    if (claimed) return [];
    claimed = true;
    return [op];
  },
  getLro: async () => ({ ...op, status: "running" }),
  touchLro: async () => undefined,
  updateLro: async (update: any) => {
    if (update.status !== "running") finish(update);
    return { ...op, ...update };
  },
}));
jest.mock("@cocalc/server/lro/stream", () => ({
  publishLroEvent: async () => undefined,
  publishLroSummary: async () => undefined,
}));
jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  assertProjectCollaboratorAccessAllowRemote: async () => ({
    users: { [MANAGER]: { group: "owner" } },
  }),
}));
jest.mock("@cocalc/server/projects/create", () => ({
  createProjectWithInternalProjectId: (...args: any[]) =>
    createProject(...args),
}));
jest.mock("@cocalc/server/membership/project-usage", () => ({
  getProjectUsageAccountId: async () => MANAGER,
}));
jest.mock("./course/reconcile-managed-project", () => ({
  courseManagedProjectNeedsReconcile: () => true,
  getCourseManagedProjectStatesLocal: async () => [],
  reconcileCourseManagedProjectLocal: (...args: any[]) => reconcile(...args),
}));

import { startCourseReconfigureLroWorker } from "./course-reconfigure-worker";

async function run(student: object, settings: object = {}) {
  claimed = false;
  op = {
    op_id: "op-1",
    status: "queued",
    created_by: MANAGER,
    scope_type: "project",
    scope_id: COURSE,
    input: {
      course_project_id: COURSE,
      course_path: "/home/user/a.course",
      settings: {
        title: "Course",
        description: "",
        allow_collabs: false,
        ...settings,
      },
      students: [
        {
          student_id: "s1",
          name: "Student",
          project_id: PROJECT,
          create: false,
          ...student,
        },
      ],
    },
  };
  const finished = new Promise<any>((resolve) => (finish = resolve));
  const stop = startCourseReconfigureLroWorker({ intervalMs: 60_000 });
  try {
    const update = await finished;
    return { status: update.status, items: update.result.items };
  } finally {
    stop();
  }
}

describe("course reconfiguration when a bay doesn't answer", () => {
  const SHARED = "55555555-5555-4555-8555-555555555555";

  beforeEach(() => {
    silentBay = true;
    existingProjects = new Set();
    createProject = jest.fn(async ({ project_id }) => {
      existingProjects.add(project_id);
    });
    reconcile = jest.fn(async ({ project_id }) => ({ project_id }));
  });

  const unchecked = {
    status: "failed",
    error: "project couldn't be checked; try again",
  };

  it("creates nothing in place of a project that couldn't be checked", async () => {
    const { status, items } = await run({ account_id: ACCOUNT });
    expect(status).toBe("failed");
    expect(items).toEqual([
      expect.objectContaining({ ...unchecked, project_id: PROJECT }),
    ]);
    expect(createProject).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("doesn't say that a deleted student was removed from such a project", async () => {
    const { items } = await run({ account_id: ACCOUNT, deleted: true });
    expect(items[0]).toMatchObject(unchecked);
    expect(createProject).not.toHaveBeenCalled();
  });

  it("still configures the students whose projects were found", async () => {
    existingProjects.add(PROJECT);
    const { items } = await run(
      { account_id: ACCOUNT },
      { shared_project_id: SHARED },
    );
    expect(items[0]).toMatchObject({ status: "done", project_id: PROJECT });
    expect(items[1]).toMatchObject({ ...unchecked, project_id: SHARED });
    expect(createProject).not.toHaveBeenCalled();
  });

  // An operation stored before ids were put in small letters still has them
  // as they were given.
  it.each([
    ["the student's project", "capital", PROJECT, (id) => id.toUpperCase()],
    [
      "the student's project",
      "mixed",
      PROJECT,
      (id) => id.slice(0, 18).toUpperCase() + id.slice(18),
    ],
    ["the course's project", "capital", COURSE, (id) => id.toUpperCase()],
  ] as [string, string, string, (id: string) => string][])(
    "reconciles once when nbgrader uses %s, with its id in %s letters",
    async (_, _letters, id, write) => {
      existingProjects.add(id);
      existingProjects.add(PROJECT);
      const { items } = await run(
        { account_id: ACCOUNT },
        { nbgrader_project_id: write(id) },
      );
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ status: "done", project_id: PROJECT });
      expect(reconcile).toHaveBeenCalledTimes(1);
    },
  );

  it("still creates the project of a new student", async () => {
    const { items } = await run({ account_id: ACCOUNT, create: true });
    expect(items[0]).toMatchObject({ status: "done", created: true });
    expect(createProject).toHaveBeenCalledTimes(1);
  });
});

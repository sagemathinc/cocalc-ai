/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A course copied from another site names accounts and projects that don't
// exist here. Reconfiguring it must not create a new project on every run.

const MANAGER = "11111111-1111-4111-8111-111111111111";
const COURSE = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const ACCOUNT = "44444444-4444-4444-8444-444444444444";

let op: any;
let claimed: boolean;
let accounts: Set<string>;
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
  getClusterAccountById: async (account_id: string) =>
    accounts.has(account_id) ? { account_id } : null,
}));
jest.mock("@cocalc/server/inter-bay/directory", () => ({
  resolveProjectBay: async (id: string) =>
    existingProjects.has(id) ? { bay_id: "bay-0", epoch: 0 } : null,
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

async function run(student: object) {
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
      settings: { title: "Course", description: "", allow_collabs: false },
      students: [
        {
          student_id: "s1",
          name: "Student",
          project_id: PROJECT,
          create: true,
          ...student,
        },
      ],
    },
  };
  const finished = new Promise<any>((resolve) => (finish = resolve));
  const stop = startCourseReconfigureLroWorker({ intervalMs: 60_000 });
  try {
    const update = await finished;
    return { status: update.status, item: update.result.items[0] };
  } finally {
    stop();
  }
}

describe("course reconfiguration with missing accounts or projects", () => {
  beforeEach(() => {
    accounts = new Set([ACCOUNT]);
    existingProjects = new Set();
    createProject = jest.fn(async ({ project_id }) => {
      existingProjects.add(project_id);
    });
    reconcile = jest.fn(async ({ project_id }) => ({ project_id }));
  });

  it("creates the project of a student whose account exists", async () => {
    const { status, item } = await run({ account_id: ACCOUNT });
    expect(status).toBe("succeeded");
    expect(item).toMatchObject({ status: "done", created: true });
    expect(createProject).toHaveBeenCalledTimes(1);
  });

  it("creates the project of a student known only by email address", async () => {
    const { item } = await run({ email_address: "student@example.com" });
    expect(item).toMatchObject({ status: "done", created: true });
  });

  it("creates no project for a student whose account doesn't exist", async () => {
    accounts.clear();
    const { status, item } = await run({ account_id: ACCOUNT });
    expect(status).toBe("failed");
    expect(item.status).toBe("failed");
    expect(item.created).toBeUndefined();
    expect(item.error).toContain("does not exist on this site");
    expect(createProject).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("says that it created a project also when configuring it fails", async () => {
    reconcile = jest.fn(async () => {
      throw Error("some later failure");
    });
    const { status, item } = await run({ account_id: ACCOUNT });
    expect(status).toBe("failed");
    expect(item).toMatchObject({
      status: "failed",
      created: true,
      project_id: PROJECT,
    });
    expect(item.error).toContain("some later failure");
  });

  it("creates no project for a deleted student", async () => {
    const { status, item } = await run({ account_id: ACCOUNT, deleted: true });
    expect(status).toBe("succeeded");
    expect(item.created).toBeUndefined();
    expect(createProject).not.toHaveBeenCalled();
  });

  it("still removes a deleted student from a project that exists", async () => {
    existingProjects.add(PROJECT);
    const { item } = await run({ account_id: ACCOUNT, deleted: true });
    expect(item.status).toBe("done");
    expect(createProject).not.toHaveBeenCalled();
    expect(reconcile.mock.calls[0][0]).toMatchObject({
      project_id: PROJECT,
      student_deleted: true,
      desired_account_ids: [],
    });
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the course page is told about a student project it can't use. "deleted"
// means that nobody can use it. Only the directory can say "not-found": a
// project that it places on this bay and that isn't here may have moved.

import { after, before, getPool } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import { ensureCourseManagerAccessLocal } from "./ensure-manager-access";

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  syncProjectUsersOnHost: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: jest.fn(async () => undefined),
}));

let beforeWrite: ((db: any) => Promise<unknown>) | undefined;
jest.mock("@cocalc/database/postgres/project-rehome-fence", () => ({
  __esModule: true,
  ...jest.requireActual("@cocalc/database/postgres/project-rehome-fence"),
  assertProjectNotRehoming: jest.fn(async ({ db }) => {
    await beforeWrite?.(db);
  }),
}));

afterEach(() => {
  beforeWrite = undefined;
});

beforeAll(async () => {
  await before({ noConat: true });
}, 15_000);

afterAll(after);

describe("course manager access to projects that can't be used", () => {
  const owner = uuid();
  const manager = uuid();
  const course_project_id = uuid();

  async function project({
    course = course_project_id,
    deleted,
  }: { course?: string | null; deleted?: boolean } = {}) {
    const project_id = uuid();
    await getPool().query(
      `INSERT INTO projects(project_id,users,course,deleted)
       VALUES($1,$2::jsonb,$3::jsonb,$4)`,
      [
        project_id,
        JSON.stringify({ [owner]: { group: "owner" } }),
        JSON.stringify({
          type: "student",
          ...(course == null ? undefined : { project_id: course }),
        }),
        deleted ?? null,
      ],
    );
    return project_id;
  }

  async function ensureAll(
    project_ids: string[],
    opts: { course_project_id?: string; manager_account_ids?: string[] } = {},
  ) {
    return await ensureCourseManagerAccessLocal({
      account_id: manager,
      course_project_id,
      project_ids,
      manager_account_ids: [manager],
      trustedCourseAccess: true,
      ...opts,
    });
  }

  async function ensure(project_id: string) {
    const [result] = await ensureAll([project_id]);
    return result;
  }

  async function usersOf(project_id: string) {
    const { rows } = await getPool().query(
      "SELECT users FROM projects WHERE project_id=$1",
      [project_id],
    );
    return Object.keys(rows[0].users).sort();
  }

  it("gives no reason for a project that exists", async () => {
    const project_id = await project();
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [manager],
    });
  });

  it("doesn't take a project that was undeleted for deleted", async () => {
    const result = await ensure(await project({ deleted: false }));
    expect(result.reason).toBeUndefined();
    expect(result.error).toBeUndefined();
  });

  it("finds a project by its id in capital letters too, and answers under each id as it was given", async () => {
    const project_id = await project();
    const capitals = project_id.toUpperCase();
    expect(await ensureAll([capitals, project_id])).toEqual([
      { project_id: capitals, added_account_ids: [manager] },
      { project_id, added_account_ids: [manager] },
    ]);
    expect(await usersOf(project_id)).toEqual([owner, manager].sort());
  });

  it("also takes the course's and the managers' ids in capital letters", async () => {
    const project_id = await project();
    expect(
      await ensureAll([project_id], {
        course_project_id: course_project_id.toUpperCase(),
        manager_account_ids: [manager.toUpperCase()],
      }),
    ).toEqual([{ project_id, added_account_ids: [manager] }]);
    expect(await usersOf(project_id)).toEqual([owner, manager].sort());
  });

  it("also takes the course link's id in capital letters", async () => {
    const project_id = await project({
      course: course_project_id.toUpperCase(),
    });
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [manager],
    });
  });

  it("says that a project that isn't here couldn't be checked, not that it doesn't exist", async () => {
    const project_id = uuid();
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [],
      error: "project couldn't be checked; try again",
      reason: "unchecked",
    });
  });

  it("adds nobody to a project that is deleted just before the write", async () => {
    const project_id = await project();
    beforeWrite = async (db) =>
      await db.query("UPDATE projects SET deleted=TRUE WHERE project_id=$1", [
        project_id,
      ]);
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [],
      error: "project couldn't be checked; try again",
      reason: "unchecked",
    });
    expect(await usersOf(project_id)).toEqual([owner]);
  });

  it("says that a project is deleted, and adds nobody to it", async () => {
    const project_id = await project({ deleted: true });
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [],
      error: "project is deleted",
      reason: "deleted",
    });
    expect(await usersOf(project_id)).toEqual([owner]);
  });

  it("says that a project belongs to another course, and adds nobody to it", async () => {
    const project_id = await project({ course: uuid() });
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [],
      error: "project belongs to a different course project",
      reason: "other-course",
    });
    expect(await usersOf(project_id)).toEqual([owner]);
  });

  it.each([
    ["no project id", null],
    ["an invalid project id", "not-an-id"],
  ])(
    "doesn't take a course link with %s for another course's",
    async (_, course) => {
      const project_id = await project({ course });
      const result = await ensure(project_id);
      expect(result.error).toContain("not marked as belonging to a course");
      expect(result.reason).toBeUndefined();
      expect(await usersOf(project_id)).toEqual([owner]);
    },
  );
});

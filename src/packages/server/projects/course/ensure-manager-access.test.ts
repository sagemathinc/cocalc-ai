/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the course page is told about a student project it can't use: only
// "not-found" and "deleted" mean that nobody can use it.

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
  }: { course?: string; deleted?: boolean } = {}) {
    const project_id = uuid();
    await getPool().query(
      `INSERT INTO projects(project_id,users,course,deleted)
       VALUES($1,$2::jsonb,$3::jsonb,$4)`,
      [
        project_id,
        JSON.stringify({ [owner]: { group: "owner" } }),
        JSON.stringify({ type: "student", project_id: course }),
        deleted ?? null,
      ],
    );
    return project_id;
  }

  async function ensure(project_id: string) {
    const [result] = await ensureCourseManagerAccessLocal({
      account_id: manager,
      course_project_id,
      project_ids: [project_id],
      manager_account_ids: [manager],
      trustedCourseAccess: true,
    });
    return result;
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

  it("says that a project doesn't exist", async () => {
    expect(await ensure(uuid())).toMatchObject({ reason: "not-found" });
  });

  it("says that a project is deleted, and adds nobody to it", async () => {
    const project_id = await project({ deleted: true });
    expect(await ensure(project_id)).toEqual({
      project_id,
      added_account_ids: [],
      error: "project is deleted",
      reason: "deleted",
    });
    const { rows } = await getPool().query(
      "SELECT users FROM projects WHERE project_id=$1",
      [project_id],
    );
    expect(Object.keys(rows[0].users)).toEqual([owner]);
  });

  it("gives an error but no reason for another course's project", async () => {
    const result = await ensure(await project({ course: uuid() }));
    expect(result.error).toContain("different course");
    expect(result.reason).toBeUndefined();
  });
});

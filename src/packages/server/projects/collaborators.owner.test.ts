/*
 *  This file is part of CoCalc: Copyright © 2027 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Removing a collaborator, against the database: an owner always stays, and
// the caller is told so.

import { after, before, getPool } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import { removeCollaborator } from "./collaborators";

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  syncProjectUsersOnHost: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/server/agents/identity-watchers", () => ({
  __esModule: true,
  dropProjectIdentityWatchers: jest.fn(async () => undefined),
}));

beforeAll(async () => {
  await before({ noConat: true });
}, 15_000);

afterAll(after);

describe("removing a collaborator", () => {
  const owner = uuid();
  const teacher = uuid();
  const student = uuid();
  let project_id: string;

  beforeEach(async () => {
    project_id = uuid();
    await getPool().query(
      "INSERT INTO projects(project_id,users) VALUES($1,$2::jsonb)",
      [
        project_id,
        JSON.stringify({
          [owner]: { group: "owner" },
          [teacher]: { group: "collaborator" },
          [student]: { group: "collaborator" },
        }),
      ],
    );
  });

  async function remove(account_id: string) {
    const result = await removeCollaborator({
      account_id: teacher,
      opts: { account_id, project_id },
    });
    const { rows } = await getPool().query(
      "SELECT users FROM projects WHERE project_id=$1",
      [project_id],
    );
    return { result, users: Object.keys(rows[0].users).sort() };
  }

  it("says that an owner wasn't removed", async () => {
    expect(await remove(owner)).toEqual({
      result: { not_removed: "owner" },
      users: [owner, teacher, student].sort(),
    });
  });

  it("removes a collaborator, and has nothing to say", async () => {
    expect(await remove(student)).toEqual({
      result: undefined,
      users: [owner, teacher].sort(),
    });
  });

  it("has nothing to say about somebody who isn't in the project", async () => {
    expect((await remove(uuid())).result).toBeUndefined();
  });
});

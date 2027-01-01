/*
 *  This file is part of CoCalc: Copyright © 2027 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Removing a collaborator, against the database: an owner always stays, and
// the caller is told so.

import { db } from "@cocalc/database";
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

  async function remove(account_id: string, actor = teacher) {
    const result = await removeCollaborator({
      account_id: actor,
      opts: { account_id, project_id },
    });
    const { rows } = await getPool().query(
      "SELECT users FROM projects WHERE project_id=$1",
      [project_id],
    );
    return { result, users: Object.keys(rows[0].users).sort() };
  }

  describe.each<[string, (id: string) => string]>([
    ["small", (id) => id],
    ["capital", (id) => id.toUpperCase()],
    ["mixed", (id) => id.slice(0, 18).toUpperCase() + id.slice(18)],
  ])("with the account id in %s letters", (_, write) => {
    it("says that an owner wasn't removed", async () => {
      expect(await remove(write(owner))).toEqual({
        result: { not_removed: "owner" },
        users: [owner, teacher, student].sort(),
      });
    });

    it("removes a collaborator, and has nothing to say", async () => {
      expect(await remove(write(student))).toEqual({
        result: undefined,
        users: [owner, teacher].sort(),
      });
    });

    it("lets somebody leave also if only owners may manage collaborators", async () => {
      await getPool().query(
        "UPDATE projects SET manage_users_owner_only=true WHERE project_id=$1",
        [project_id],
      );
      expect(await remove(write(student), student)).toEqual({
        result: undefined,
        users: [owner, teacher].sort(),
      });
    });
  });

  it("still says so if they stop being the owner right after that", async () => {
    const database: any = db();
    const publish = database.publishProjectAccountFeedEventsBestEffort;
    // runs after the commit, before the answer
    database.publishProjectAccountFeedEventsBestEffort = async () => {
      await getPool().query(
        `UPDATE projects
            SET users = users
              || jsonb_build_object($2::text, '{"group":"collaborator"}'::jsonb)
              || jsonb_build_object($3::text, '{"group":"owner"}'::jsonb)
          WHERE project_id=$1`,
        [project_id, owner, teacher],
      );
    };
    try {
      expect(await remove(owner)).toEqual({
        result: { not_removed: "owner" },
        users: [owner, teacher, student].sort(),
      });
    } finally {
      database.publishProjectAccountFeedEventsBestEffort = publish;
    }
  });

  it("has nothing to say about somebody who isn't in the project", async () => {
    expect((await remove(uuid())).result).toBeUndefined();
  });
});

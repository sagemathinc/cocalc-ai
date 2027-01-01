export {};

let assertProjectNotRehomingMock: jest.Mock;
let appendProjectOutboxEventForProjectMock: jest.Mock;
let publishProjectDetailInvalidationBestEffortMock: jest.Mock;
let publishProjectAccountFeedEventsBestEffortMock: jest.Mock;
let syncProjectUsersOnHostMock: jest.Mock;
let inviteCollaboratorMock: jest.Mock;
let inviteCollaboratorWithoutAccountMock: jest.Mock;
let queryMock: jest.Mock;
let centralLogMock: jest.Mock;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: (...args: any[]) => queryMock(...args),
    connect: async () => ({ query: queryMock, release: jest.fn() }),
  })),
}));

jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: (...args: any[]) => centralLogMock(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

jest.mock("@cocalc/database/postgres/project-events-outbox", () => ({
  appendProjectOutboxEventForProject: (...args: any[]) =>
    appendProjectOutboxEventForProjectMock(...args),
}));

jest.mock("@cocalc/database/postgres/project-rehome-fence", () => ({
  assertProjectNotRehoming: (...args: any[]) =>
    assertProjectNotRehomingMock(...args),
}));

jest.mock("@cocalc/server/account/project-detail-feed", () => ({
  publishProjectDetailInvalidationBestEffort: (...args: any[]) =>
    publishProjectDetailInvalidationBestEffortMock(...args),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  publishProjectAccountFeedEventsBestEffort: (...args: any[]) =>
    publishProjectAccountFeedEventsBestEffortMock(...args),
}));

jest.mock("@cocalc/server/project-host/control", () => ({
  syncProjectUsersOnHost: (...args: any[]) =>
    syncProjectUsersOnHostMock(...args),
}));

jest.mock("@cocalc/server/projects/collaborators", () => ({
  inviteCollaborator: (...args: any[]) => inviteCollaboratorMock(...args),
  inviteCollaboratorWithoutAccount: (...args: any[]) =>
    inviteCollaboratorWithoutAccountMock(...args),
}));

// The details the last membership audit context carries for this reconcile.
function reconcileAuditDetails() {
  const calls = queryMock.mock.calls.filter(
    ([sql]) => sql === "SELECT set_config($1, $2, true)",
  );
  return JSON.parse(calls.at(-1)[1][1]).details;
}

describe("course managed project reconciliation", () => {
  const ACTOR = "11111111-1111-4111-8111-111111111111";
  const MANAGER = "22222222-2222-4222-8222-222222222222";
  const OWNER = "33333333-3333-4333-8333-333333333333";
  const STUDENT = "44444444-4444-4444-8444-444444444444";
  const EXTRA = "55555555-5555-4555-8555-555555555555";
  const COURSE = "66666666-6666-4666-8666-666666666666";
  const PROJECT = "77777777-7777-4777-8777-777777777777";
  const INVITE = "99999999-9999-4999-8999-999999999999";

  function request(overrides: Record<string, unknown> = {}) {
    return {
      account_id: ACTOR,
      course_project_id: COURSE,
      course_path: "/home/user/classes/main.course",
      manager_account_ids: [ACTOR, MANAGER],
      project_id: PROJECT,
      type: "student" as const,
      course: {
        type: "student" as const,
        project_id: COURSE,
        path: "classes/main.course",
        datastore: false,
      },
      title: "Student - Course",
      description: "Course project",
      allow_collabs: false,
      desired_account_ids: [STUDENT],
      student_id: "student-1",
      ...overrides,
    };
  }

  function matchingState(overrides: Record<string, unknown> = {}) {
    return {
      project_id: PROJECT,
      users: {
        [ACTOR]: { group: "collaborator" as const, hide: true },
        [MANAGER]: { group: "collaborator" as const },
        [OWNER]: { group: "owner" as const },
        [STUDENT]: { group: "collaborator" as const },
      },
      course: {
        datastore: false,
        path: "classes/main.course",
        project_id: COURSE,
        type: "student",
      },
      title: "Student - Course",
      description: "Course project",
      env: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.resetModules();
    assertProjectNotRehomingMock = jest.fn(async () => undefined);
    appendProjectOutboxEventForProjectMock = jest.fn(async () => undefined);
    publishProjectDetailInvalidationBestEffortMock = jest.fn(
      async () => undefined,
    );
    publishProjectAccountFeedEventsBestEffortMock = jest.fn(
      async () => undefined,
    );
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    centralLogMock = jest.fn(async () => undefined);
    inviteCollaboratorMock = jest.fn(async () => undefined);
    inviteCollaboratorWithoutAccountMock = jest.fn(async () => ({
      invites: [],
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [
            {
              users: {
                [OWNER]: { group: "owner" },
                [ACTOR]: { group: "collaborator", hide: false },
                [EXTRA]: { group: "collaborator" },
              },
              course: null,
              title: "Old",
              description: "Old",
              env: null,
            },
          ],
        };
      }
      return { rows: [] };
    });
  });

  it("requires the operation creator to be a canonical course manager", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await expect(
      reconcileCourseManagedProjectLocal(
        request({ manager_account_ids: [MANAGER] }),
      ),
    ).rejects.toThrow("creator is no longer a course manager");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("refuses to adopt an unlinked project no course manager controls", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [
            {
              users: { [OWNER]: { group: "owner" } },
              course: null,
              title: "Old",
              description: "Old",
              env: null,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await expect(reconcileCourseManagedProjectLocal(request())).rejects.toThrow(
      "no current course manager has project access",
    );
    expect(queryMock).toHaveBeenCalledWith("ROLLBACK");
  });

  it("repairs managers, preserves owners, and removes unrelated collaborators", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await expect(
      reconcileCourseManagedProjectLocal(request()),
    ).resolves.toEqual({ project_id: PROJECT });

    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    const users = JSON.parse(update[1][1]);
    expect(users).toMatchObject({
      [OWNER]: { group: "owner" },
      [ACTOR]: { group: "collaborator", hide: true },
      [MANAGER]: { group: "collaborator" },
    });
    expect(users[EXTRA]).toBeUndefined();
    // Grants are recorded by the membership audit, attributed to the actor.
    const auditCall = queryMock.mock.calls.find(
      ([sql]) => sql === "SELECT set_config($1, $2, true)",
    );
    expect(JSON.parse(auditCall[1][1])).toEqual({
      actor_account_id: ACTOR,
      via: "course-reconcile",
      invite_creator_account_id: null,
    });
    expect(queryMock.mock.calls.indexOf(auditCall)).toBeLessThan(
      queryMock.mock.calls.indexOf(update),
    );
    // The removal is recorded with who did it and why (support #20986):
    // the membership audit adds the reconcile request to its rows.
    expect(reconcileAuditDetails()).toMatchObject({
      course_project_id: COURSE,
      type: "student",
      student_deleted: false,
    });
    expect(centralLogMock).not.toHaveBeenCalled();
    expect(inviteCollaboratorMock).toHaveBeenCalledWith({
      account_id: ACTOR,
      opts: {
        project_id: PROJECT,
        account_id: STUDENT,
        invite_scope: "course_student",
        invite_context: {
          course_project_id: COURSE,
          course_path: "/home/user/classes/main.course",
          require_invite_email_match: false,
          student_id: "student-1",
          student_project_id: PROJECT,
        },
      },
    });
    expect(JSON.parse(update[1][2])).toMatchObject({
      project_id: COURSE,
      path: "classes/main.course",
      type: "student",
    });
  });

  it("does not rewrite a project that already matches", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [
            {
              users: {
                [ACTOR]: { group: "collaborator", hide: true },
                [MANAGER]: { group: "collaborator" },
                [OWNER]: { group: "owner" },
                [STUDENT]: { group: "collaborator" },
              },
              course: {
                datastore: false,
                path: "classes/main.course",
                project_id: COURSE,
                type: "student",
              },
              title: "Student - Course",
              description: "Course project",
              env: null,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await reconcileCourseManagedProjectLocal(request({ allow_collabs: true }));
    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("UPDATE projects")),
    ).toBe(false);
    expect(inviteCollaboratorMock).not.toHaveBeenCalled();
  });

  it("publishes metadata-only changes to the live account project feed", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [matchingState({ title: "Outdated title" })],
        };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(request({ allow_collabs: true }));

    expect(publishProjectDetailInvalidationBestEffortMock).toHaveBeenCalledWith(
      {
        project_id: PROJECT,
        fields: ["title"],
      },
    );
    expect(publishProjectAccountFeedEventsBestEffortMock).toHaveBeenCalledWith({
      project_id: PROJECT,
    });
    expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
  });

  it("removes unexpected collaborators when collaborator management is disabled", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await reconcileCourseManagedProjectLocal(
      request({
        allow_collabs: true,
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
          student_project_functionality: { disableCollaborators: true },
        },
      }),
    );
    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    const users = JSON.parse(update[1][1]);
    expect(users[EXTRA]).toBeUndefined();
    expect(users[OWNER]).toEqual({ group: "owner" });
  });

  it("preserves an accepted student when a stale roster omits account_id", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [
            matchingState({
              course: {
                datastore: false,
                path: "classes/main.course",
                project_id: COURSE,
                type: "student",
                account_id: STUDENT,
              },
            }),
          ],
        };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      }),
    );

    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("UPDATE projects")),
    ).toBe(false);
    expect(inviteCollaboratorMock).not.toHaveBeenCalled();
  });

  it("refuses to reassign a project bound to a different student", async () => {
    const OTHER = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return {
          rows: [
            matchingState({
              course: {
                datastore: false,
                path: "classes/main.course",
                project_id: COURSE,
                type: "student",
                account_id: STUDENT,
              },
            }),
          ],
        };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await expect(
      reconcileCourseManagedProjectLocal(
        request({ desired_account_ids: [OTHER] }),
      ),
    ).rejects.toThrow("student account binding conflict");
    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("UPDATE projects")),
    ).toBe(false);
    expect(centralLogMock).not.toHaveBeenCalled();
  });

  it("defers collaborator cleanup while active student identity is unresolved", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      }),
    );

    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    const users = JSON.parse(update[1][1]);
    expect(users[EXTRA]).toEqual({ group: "collaborator" });
    expect(centralLogMock).not.toHaveBeenCalled();
  });

  function boundStudentMissingQuery(consentRows: unknown[]) {
    return jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        const { [STUDENT]: _student, ...users } = matchingState().users;
        return {
          rows: [
            matchingState({
              users,
              course: {
                datastore: false,
                path: "classes/main.course",
                project_id: COURSE,
                type: "student",
                account_id: STUDENT,
              },
            }),
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return { rows: consentRows };
      }
      return { rows: [] };
    });
  }

  function boundStudentRequest() {
    return request({
      course: {
        type: "student",
        project_id: COURSE,
        path: "classes/main.course",
        datastore: false,
        account_id: STUDENT,
      },
    });
  }

  it("restores a bound student who accepted a course invite but is missing", async () => {
    queryMock = boundStudentMissingQuery([{ invite_id: INVITE }]);
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(boundStudentRequest());

    const consent = queryMock.mock.calls.find(([sql]) =>
      sql.includes("FROM project_collab_invites i"),
    );
    expect(consent[1]).toEqual([
      PROJECT,
      STUDENT,
      "project_collaborator_removed",
      "13 months",
      "course-reconcile",
    ]);
    // The acceptance is consumed, so it can restore access only once.
    const consumed = queryMock.mock.calls.find(([sql]) =>
      sql.includes("'{restored_at}'"),
    );
    expect(consumed[1]).toEqual([INVITE]);
    expect(queryMock.mock.calls.indexOf(consumed)).toBeLessThan(
      queryMock.mock.calls.findIndex(([sql]) => sql === "COMMIT"),
    );
    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    const users = JSON.parse(update[1][1]);
    expect(users[STUDENT]).toEqual({ group: "collaborator" });
    expect(reconcileAuditDetails().restored_accepted_student_account_id).toBe(
      STUDENT,
    );
    expect(inviteCollaboratorMock).not.toHaveBeenCalled();
    expect(syncProjectUsersOnHostMock).toHaveBeenCalledWith({
      project_id: PROJECT,
    });
  });

  it("invites a missing bound student without a standing acceptance", async () => {
    // No restorable legacy acceptance (see the integration test for the
    // predicate itself).
    queryMock = boundStudentMissingQuery([]);
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(boundStudentRequest());

    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("UPDATE projects")),
    ).toBe(false);
    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("'{restored_at}'")),
    ).toBe(false);
    expect(inviteCollaboratorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        opts: expect.objectContaining({
          project_id: PROJECT,
          account_id: STUDENT,
          invite_scope: "course_student",
        }),
      }),
    );
  });

  it("does not restore access for a deleted student", async () => {
    queryMock = boundStudentMissingQuery([{ invite_id: INVITE }]);
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({ desired_account_ids: [], student_deleted: true }),
    );

    expect(
      queryMock.mock.calls.some(([sql]) =>
        sql.includes("FROM project_collab_invites i"),
      ),
    ).toBe(false);
    expect(inviteCollaboratorMock).not.toHaveBeenCalled();
  });

  it("rejects assigning a course manager as a student", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await expect(
      reconcileCourseManagedProjectLocal(
        request({
          desired_account_ids: [MANAGER],
          course: {
            type: "student",
            project_id: COURSE,
            path: "classes/main.course",
            datastore: false,
            account_id: MANAGER,
          },
        }),
      ),
    ).rejects.toThrow("course manager cannot also be assigned as a student");
  });

  it("removes student access when the roster explicitly deletes the student", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        student_deleted: true,
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      }),
    );

    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    const users = JSON.parse(update[1][1]);
    expect(users[EXTRA]).toBeUndefined();
  });

  describe("a project of another course", () => {
    const OTHER_COURSE = "88888888-8888-4888-8888-888888888888";
    const otherCourseState = () =>
      matchingState({
        course: {
          type: "student",
          project_id: OTHER_COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      });
    const removed = { desired_account_ids: [], student_deleted: true };
    const writes = () =>
      queryMock.mock.calls
        .map(([sql]) => `${sql}`)
        .filter((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/.test(sql));

    beforeEach(() => {
      queryMock = jest.fn(async (sql: string) =>
        sql.includes("SELECT users, course")
          ? { rows: [otherCourseState()] }
          : { rows: [] },
      );
    });

    it("is done, with nothing written, for a student removed from this course", async () => {
      const {
        courseManagedProjectNeedsReconcile,
        reconcileCourseManagedProjectLocal,
      } = await import("./reconcile-managed-project");
      expect(
        courseManagedProjectNeedsReconcile(
          request(removed),
          otherCourseState(),
        ),
      ).toBe(false);
      // also when the project's state couldn't be read beforehand
      await expect(
        reconcileCourseManagedProjectLocal(request(removed)),
      ).resolves.toEqual({ project_id: PROJECT });
      expect(writes()).toEqual([]);
      expect(inviteCollaboratorMock).not.toHaveBeenCalled();
      expect(inviteCollaboratorWithoutAccountMock).not.toHaveBeenCalled();
      expect(appendProjectOutboxEventForProjectMock).not.toHaveBeenCalled();
      expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
    });

    it("is still an error for an active student", async () => {
      const {
        courseManagedProjectNeedsReconcile,
        reconcileCourseManagedProjectLocal,
      } = await import("./reconcile-managed-project");
      expect(
        courseManagedProjectNeedsReconcile(request(), otherCourseState()),
      ).toBe(true);
      await expect(
        reconcileCourseManagedProjectLocal(request()),
      ).rejects.toThrow("different course project");
      expect(writes()).toEqual([]);
    });

    it("still needs the removal of a student removed from its own course", async () => {
      const { courseManagedProjectNeedsReconcile } =
        await import("./reconcile-managed-project");
      expect(
        courseManagedProjectNeedsReconcile(request(removed), matchingState()),
      ).toBe(true);
    });
  });

  describe("whose project it is", () => {
    const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const OTHER_COURSE = "88888888-8888-4888-8888-888888888888";
    const ownerOnly = { [OWNER]: { group: "owner" as const } };
    const NO_ACCESS = "no current course manager has project access";

    async function reconcile(
      project_id: string | undefined,
      {
        users,
        course_project_id = ID,
      }: { users?: object; course_project_id?: string } = {},
    ) {
      const state = matchingState({
        course: {
          type: "student",
          path: "classes/main.course",
          datastore: false,
          ...(project_id == null ? undefined : { project_id }),
        },
        ...(users ? { users } : undefined),
      });
      queryMock = jest.fn(async (sql: string) =>
        sql.includes("SELECT users, course")
          ? { rows: [state] }
          : { rows: [], rowCount: 1 },
      );
      const { reconcileCourseManagedProjectLocal } =
        await import("./reconcile-managed-project");
      await reconcileCourseManagedProjectLocal(request({ course_project_id }));
    }
    const writtenCourse = () => {
      const call = queryMock.mock.calls.find(([sql]) =>
        /^\s*UPDATE projects\b/.test(`${sql}`),
      );
      return JSON.stringify(call?.[1] ?? null);
    };

    describe.each([
      ["no link", undefined],
      ["a broken link", "not-an-id"],
    ])("with %s", (_, link) => {
      it("takes the project for the course's if a current manager has access", async () => {
        await reconcile(link);
        expect(writtenCourse()).toContain(ID);
      });

      it("refuses the project if no current manager has access", async () => {
        await expect(reconcile(link, { users: ownerOnly })).rejects.toThrow(
          NO_ACCESS,
        );
        expect(queryMock).toHaveBeenCalledWith("ROLLBACK");
      });
    });

    it.each([
      ["the link", ID.toUpperCase(), ID],
      ["the course's id", ID, ID.toUpperCase()],
    ])(
      "is the course's own if only the letters of %s are capitals",
      async (_, link, course_project_id) => {
        // also without any manager in it
        await reconcile(link, { users: ownerOnly, course_project_id });
        const written = writtenCourse();
        expect(written).toContain("collaborator");
        expect(written).not.toContain(ID.toUpperCase());
      },
    );

    it("is refused if the link names another course, also if a manager has access", async () => {
      await expect(reconcile(OTHER_COURSE)).rejects.toThrow(
        "different course project",
      );
      expect(writtenCourse()).toBe("null");
    });
  });

  function boundStudentState(users?: Record<string, unknown>) {
    return matchingState({
      ...(users ? { users } : {}),
      course: {
        datastore: false,
        path: "classes/main.course",
        project_id: COURSE,
        type: "student",
        account_id: STUDENT,
      },
    });
  }

  it("keeps the student binding when deleting a student the roster never linked", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return { rows: [boundStudentState()] };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        student_deleted: true,
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      }),
    );

    const update = queryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    // access is removed, as before ...
    expect(JSON.parse(update[1][1])[STUDENT]).toBeUndefined();
    // ... but the project still records which account the student is
    expect(JSON.parse(update[1][2])).toMatchObject({
      type: "student",
      account_id: STUDENT,
    });
    expect(reconcileAuditDetails()).toMatchObject({ student_deleted: true });
  });

  it("refuses a deletion that names a different account than the bound student", async () => {
    const OTHER = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return { rows: [boundStudentState()] };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await expect(
      reconcileCourseManagedProjectLocal(
        request({
          desired_account_ids: [],
          student_deleted: true,
          course: {
            type: "student",
            project_id: COURSE,
            path: "classes/main.course",
            datastore: false,
            account_id: OTHER,
          },
        }),
      ),
    ).rejects.toThrow("student account binding conflict");
    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("UPDATE projects")),
    ).toBe(false);
    expect(centralLogMock).not.toHaveBeenCalled();
  });

  it("restoring a deleted student re-invites the account the project is bound to", async () => {
    const { [STUDENT]: _removed, ...usersWithoutStudent } =
      matchingState().users;
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT users, course")) {
        return { rows: [boundStudentState(usersWithoutStudent)] };
      }
      return { rows: [] };
    });
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    // the restored roster entry still does not know the account
    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
        },
      }),
    );

    expect(inviteCollaboratorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        opts: expect.objectContaining({
          project_id: PROJECT,
          account_id: STUDENT,
        }),
      }),
    );
  });

  it("identifies exact matches without entering the mutation path", async () => {
    const { courseManagedProjectNeedsReconcile } =
      await import("./reconcile-managed-project");
    expect(courseManagedProjectNeedsReconcile(request(), matchingState())).toBe(
      false,
    );
    expect(
      courseManagedProjectNeedsReconcile(
        request(),
        matchingState({ title: "Outdated title" }),
      ),
    ).toBe(true);
    expect(
      courseManagedProjectNeedsReconcile(
        request({ send_email_invite: true }),
        matchingState(),
      ),
    ).toBe(true);
  });

  it("loads project state for a bay in one query", async () => {
    const secondProject = "99999999-9999-4999-8999-999999999999";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("project_id=ANY")) {
        return {
          rows: [matchingState(), matchingState({ project_id: secondProject })],
        };
      }
      return { rows: [] };
    });
    const { getCourseManagedProjectStatesLocal } =
      await import("./reconcile-managed-project");
    await expect(
      getCourseManagedProjectStatesLocal({
        project_ids: [PROJECT, secondProject, PROJECT],
      }),
    ).resolves.toHaveLength(2);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0][1]).toEqual([
      [PROJECT, secondProject],
      "bay-0",
    ]);
    expect(queryMock.mock.calls[0][0]).not.toContain("$2::uuid");
  });

  it("passes canonical course context to email invitations", async () => {
    inviteCollaboratorWithoutAccountMock = jest.fn(async () => ({
      invites: [{ invite_id: "invite" }],
    }));
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");
    await expect(
      reconcileCourseManagedProjectLocal(
        request({
          desired_account_ids: [],
          course: {
            type: "student",
            project_id: COURSE,
            path: "classes/main.course",
            datastore: false,
            require_invite_email_match: true,
          },
          student_email_address: "student@example.com",
          send_email_invite: true,
          invite: {
            subject: "Course invitation",
            message: "Join the course",
            email_html: "<p>Join the course</p>",
          },
        }),
      ),
    ).resolves.toMatchObject({
      project_id: PROJECT,
      email_invited_at: expect.any(String),
    });
    expect(inviteCollaboratorWithoutAccountMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACTOR,
        opts: expect.objectContaining({
          invite_scope: "course_student",
          require_email_match: true,
          invite_context: expect.objectContaining({
            course_project_id: COURSE,
            course_path: "/home/user/classes/main.course",
            require_invite_email_match: true,
          }),
        }),
      }),
    );
  });

  it("updates pending invitations without sending another email", async () => {
    const { reconcileCourseManagedProjectLocal } =
      await import("./reconcile-managed-project");

    await reconcileCourseManagedProjectLocal(
      request({
        desired_account_ids: [],
        course: {
          type: "student",
          project_id: COURSE,
          path: "classes/main.course",
          datastore: false,
          require_invite_email_match: true,
        },
      }),
    );

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("require_invite_email_match"),
      [PROJECT, "student-1", true],
    );
    expect(inviteCollaboratorWithoutAccountMock).not.toHaveBeenCalled();
  });
});

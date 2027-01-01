/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

let ensureCourseManagerAccessMock: jest.Mock;
let hardDeleteProjectMock: jest.Mock;
let listInvitesMock: jest.Mock;
let removeCollaboratorMock: jest.Mock;
let respondInviteMock: jest.Mock;

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: {
    getActions: () => ({
      hard_delete_project: (...args: any[]) => hardDeleteProjectMock(...args),
      remove_collaborator: (...args: any[]) => removeCollaboratorMock(...args),
    }),
  },
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    project_collaborators: {
      ensure_course_manager_access: (...args: any[]) =>
        ensureCourseManagerAccessMock(...args),
      list_invites: (...args: any[]) => listInvitesMock(...args),
      respond_invite: (...args: any[]) => respondInviteMock(...args),
    },
  },
}));

import { Map as iMap } from "immutable";

import { StudentProjectsActions } from "./actions";

describe("StudentProjectsActions.removeFromAllStudentProjects", () => {
  beforeEach(() => {
    ensureCourseManagerAccessMock = jest.fn(async ({ project_ids }) =>
      project_ids.map((project_id) => ({ project_id })),
    );
    hardDeleteProjectMock = jest.fn(async () => undefined);
    listInvitesMock = jest.fn(async () => []);
    removeCollaboratorMock = jest.fn(async () => undefined);
    respondInviteMock = jest.fn(async () => undefined);
  });

  function createActions() {
    const store = {
      get_shared_project_id: () => "shared-project",
      get: (key: string) => {
        if (key === "course_project_id") return "course-project";
        if (key === "course_filename") return "class.course";
        return undefined;
      },
    };
    const courseActions = {
      get_store: () => store,
      set_error: jest.fn(),
    };
    return new StudentProjectsActions(courseActions as any);
  }

  it("revokes a pending course invite before removing project access", async () => {
    listInvitesMock.mockResolvedValue([
      {
        context: {
          student_id: "student-1",
          student_project_id: "student-project",
        },
        invite_id: "invite-1",
        invite_source: "course_email",
        scope: "course_student",
        status: "pending",
        target_email: "student@example.com",
      },
      {
        context: {
          student_id: "student-1",
          student_project_id: "student-project",
        },
        invite_id: "invite-2",
        invite_source: "course_email",
        scope: "course_student",
        status: "pending",
        target_email: "old-address@example.com",
      },
      {
        context: {
          student_id: "student-2",
          student_project_id: "other-project",
        },
        invite_id: "unrelated-invite",
        invite_source: "course_email",
        scope: "course_student",
        status: "pending",
        target_email: "other@example.com",
      },
    ]);
    const student = iMap({
      account_id: "student-account",
      email_address: "student@example.com",
      project_id: "student-project",
      student_id: "student-1",
    });
    const actions = createActions();

    await actions.removeFromAllStudentProjects(student as any);

    expect(ensureCourseManagerAccessMock).toHaveBeenCalledWith({
      course_path: "class.course",
      course_project_id: "course-project",
      project_ids: ["student-project"],
    });
    expect(listInvitesMock).toHaveBeenCalledWith({
      direction: "outbound",
      limit: 1000,
      projectWide: true,
      project_id: "student-project",
      status: "pending",
    });
    expect(respondInviteMock).toHaveBeenCalledTimes(2);
    expect(respondInviteMock).toHaveBeenCalledWith({
      action: "revoke",
      invite_id: "invite-1",
      project_id: "student-project",
    });
    expect(respondInviteMock).toHaveBeenCalledWith({
      action: "revoke",
      invite_id: "invite-2",
      project_id: "student-project",
    });
    expect(removeCollaboratorMock).toHaveBeenCalledTimes(2);
    expect(removeCollaboratorMock).toHaveBeenCalledWith(
      "student-project",
      "student-account",
    );
    expect(removeCollaboratorMock).toHaveBeenCalledWith(
      "shared-project",
      "student-account",
    );
  });

  it("does not require an invite when removing an existing collaborator", async () => {
    const student = iMap({
      account_id: "student-account",
      project_id: "student-project",
      student_id: "student-1",
    });
    const actions = createActions();

    await actions.removeFromAllStudentProjects(student as any);

    expect(respondInviteMock).not.toHaveBeenCalled();
    expect(removeCollaboratorMock).toHaveBeenCalledTimes(2);
  });

  const studentOfMissingProject = iMap({
    account_id: "missing-account",
    project_id: "missing-project",
    student_id: "student-1",
  });

  function missing(...ids: string[]) {
    ensureCourseManagerAccessMock = jest.fn(async ({ project_ids }) =>
      project_ids.map((project_id) => ({
        project_id,
        added_account_ids: [],
        ...(ids.includes(project_id) ? { error: "project not found" } : {}),
      })),
    );
    // what the hub answers about a project it doesn't have
    listInvitesMock = jest.fn(async () => {
      throw Error("user must be a collaborator on project");
    });
    removeCollaboratorMock = jest.fn(async (project_id) => {
      if (ids.includes(project_id)) {
        throw Error("user must be a collaborator on project");
      }
    });
  }

  it("removes a student whose project doesn't exist", async () => {
    missing("missing-project");
    const actions = createActions();

    await actions.removeFromAllStudentProjects(studentOfMissingProject as any);

    expect(listInvitesMock).not.toHaveBeenCalled();
    // still removed from the shared project, which exists
    expect(removeCollaboratorMock.mock.calls).toEqual([
      ["shared-project", "missing-account"],
    ]);
    expect((actions as any).course_actions.set_error).not.toHaveBeenCalled();
  });

  it("removes a student when the shared project doesn't exist either", async () => {
    missing("missing-project", "shared-project");
    const actions = createActions();

    await actions.removeFromAllStudentProjects(studentOfMissingProject as any);

    expect((actions as any).course_actions.set_error).not.toHaveBeenCalled();
  });

  it("does not remove a student from a project that exists but can't be changed", async () => {
    missing();
    const actions = createActions();
    await expect(
      actions.removeFromAllStudentProjects(studentOfMissingProject as any),
    ).rejects.toThrow("user must be a collaborator");

    listInvitesMock = jest.fn(async () => []);
    removeCollaboratorMock = jest.fn(async (project_id) => {
      if (project_id === "shared-project") throw Error("not allowed");
    });
    await expect(
      actions.removeFromAllStudentProjects(studentOfMissingProject as any),
    ).rejects.toThrow("not allowed");
  });

  it("does not take a failed check for a missing project", async () => {
    missing();
    ensureCourseManagerAccessMock = jest.fn(async () => {
      throw Error("timeout");
    });
    const actions = createActions();
    await expect(
      actions.removeFromAllStudentProjects(studentOfMissingProject as any),
    ).rejects.toThrow("user must be a collaborator");
  });
});

describe("StudentProjectsActions.deleteAllStudentProjects", () => {
  beforeEach(() => {
    hardDeleteProjectMock = jest.fn(async () => undefined);
    removeCollaboratorMock = jest.fn(async () => undefined);
  });

  function createActions() {
    const store = {
      get_student_ids: () => ["student-1"],
      getIn: ([, studentId, field]: string[]) => {
        if (studentId !== "student-1") return undefined;
        if (field === "project_id") return "student-project";
        if (field === "account_id") return "student-account";
        return undefined;
      },
    };
    const courseActions = {
      get_store: () => store,
      set: jest.fn(),
      set_activity: jest.fn(() => 1),
      set_error: jest.fn(),
    };
    return {
      actions: new StudentProjectsActions(courseActions as any),
      courseActions,
    };
  }

  it("propagates fresh-auth failures to the modal wrapper", async () => {
    const freshAuthFailure = Object.assign(
      new Error("fresh auth is required"),
      { code: "fresh_auth_required" },
    );
    hardDeleteProjectMock.mockRejectedValue(freshAuthFailure);
    const { actions, courseActions } = createActions();

    await expect(actions.deleteAllStudentProjects()).rejects.toBe(
      freshAuthFailure,
    );
    expect(courseActions.set_error).not.toHaveBeenCalled();
  });

  it("continues to report ordinary deletion failures in the course", async () => {
    hardDeleteProjectMock.mockRejectedValue(new Error("project is protected"));
    const { actions, courseActions } = createActions();

    await expect(actions.deleteAllStudentProjects()).resolves.toBeUndefined();
    expect(courseActions.set_error).toHaveBeenCalledWith(
      expect.stringContaining("project is protected"),
    );
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A request that was accepted and stored succeeds even if the status message
// about it cannot be sent, and does not wait for it. A request that itself
// fails is still an error.

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

const publishLroSummaryMock = jest.fn();
const publishLroEventMock = jest.fn();
const createLroMock = jest.fn();
const getLroMock = jest.fn();
const updateLroMock = jest.fn();
const markAcceptedMock = jest.fn();
const clientQueryMock = jest.fn();

jest.mock("@cocalc/server/projects/create", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("@cocalc/server/projects/collaborators", () => ({
  __esModule: true,
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: jest.fn(async () => ({ rows: [] })),
    connect: async () => ({
      query: (...args: any[]) => clientQueryMock(...args),
      release: jest.fn(),
    }),
  })),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  createLro: (...args: any[]) => createLroMock(...args),
  createLroDetailed: jest.fn(),
  ensureLroSchema: jest.fn(async () => undefined),
  getLro: (...args: any[]) => getLroMock(...args),
  updateLro: (...args: any[]) => updateLroMock(...args),
}));

jest.mock("@cocalc/server/lro/stream", () => ({
  __esModule: true,
  publishLroEvent: (...args: any[]) => publishLroEventMock(...args),
  publishLroSummary: (...args: any[]) => publishLroSummaryMock(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  __esModule: true,
  getConfiguredBayId: () => "bay-local",
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: jest.fn(async () => false),
}));

jest.mock("@cocalc/server/projects/hard-delete", () => ({
  __esModule: true,
  assertHardDeleteProjectPermission: jest.fn(async () => undefined),
  assertProjectDeletionProtectionDisabled: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/projects/hard-delete-admission", () => ({
  __esModule: true,
  assertProjectHardDeleteAdmission: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/projects/hard-delete-state", () => ({
  __esModule: true,
  assertProjectNotHardDeleting: jest.fn(async () => undefined),
  markProjectHardDeleteAccepted: (...args: any[]) => markAcceptedMock(...args),
}));

jest.mock("@cocalc/database/postgres/project-events-outbox", () => ({
  __esModule: true,
  appendProjectOutboxEventForProject: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: jest.fn(async () => undefined),
}));

jest.mock("./project-dangerous-auth", () => ({
  __esModule: true,
  PROJECT_DANGEROUS_INTERNAL_AUTH: Symbol("internal"),
  requireDangerousProjectMutationAuth: jest.fn(async () => undefined),
}));

jest.mock("./util", () => ({
  __esModule: true,
  assertCollab: jest.fn(async () => undefined),
  assertCollabAllowRemoteProjectAccess: jest.fn(async () => undefined),
}));

import {
  cancelCourseReconfigureOperation,
  hardDeleteProject,
} from "./projects";
import { COURSE_RECONFIGURE_LRO_KIND } from "@cocalc/server/projects/course-reconfigure-worker";

const TROUBLE: [string, () => Promise<void>][] = [
  ["lost", () => Promise.reject(new Error("timeout"))],
  ["never answered", () => new Promise(() => {})],
];

beforeEach(() => {
  jest.clearAllMocks();
  publishLroSummaryMock.mockRejectedValue(new Error("timeout"));
  publishLroEventMock.mockRejectedValue(new Error("timeout"));
  clientQueryMock.mockResolvedValue({ rows: [] });
});

describe("canceling a course reconfigure", () => {
  const op = {
    op_id: "op-1",
    kind: COURSE_RECONFIGURE_LRO_KIND,
    scope_type: "project",
    scope_id: PROJECT_ID,
    status: "running",
  };
  const cancel = () =>
    cancelCourseReconfigureOperation({
      account_id: ACCOUNT_ID,
      course_project_id: PROJECT_ID,
      op_id: "op-1",
    });

  beforeEach(() => {
    getLroMock.mockResolvedValue(op);
  });

  it.each(TROUBLE)(
    "succeeds when only the status message is %s",
    async (_, send) => {
      publishLroSummaryMock.mockImplementation(send);
      updateLroMock.mockResolvedValue({ ...op, status: "canceled" });
      await expect(cancel()).resolves.toBeUndefined();
      expect(updateLroMock).toHaveBeenCalledWith(
        expect.objectContaining({ op_id: "op-1", status: "canceled" }),
      );
      expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
    },
  );

  it("fails when the cancel cannot be stored", async () => {
    updateLroMock.mockRejectedValue(new Error("database error"));
    await expect(cancel()).rejects.toThrow("database error");
    expect(publishLroSummaryMock).not.toHaveBeenCalled();
  });
});

describe("hard deleting a project", () => {
  const hardDelete = () =>
    hardDeleteProject({ account_id: ACCOUNT_ID, project_id: PROJECT_ID });

  beforeEach(() => {
    createLroMock.mockResolvedValue({
      op_id: "op-2",
      kind: "project-hard-delete",
      scope_type: "account",
      scope_id: ACCOUNT_ID,
      status: "queued",
    });
    updateLroMock.mockResolvedValue(undefined);
  });

  it.each(TROUBLE)(
    "succeeds when only the status message is %s",
    async (_, send) => {
      publishLroSummaryMock.mockImplementation(send);
      markAcceptedMock.mockResolvedValue(true);
      await expect(hardDelete()).resolves.toMatchObject({ op_id: "op-2" });
      expect(clientQueryMock).toHaveBeenCalledWith("COMMIT");
      expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
      // the accepted delete is not marked as failed
      expect(updateLroMock).not.toHaveBeenCalled();
    },
  );

  it("fails when the project cannot be marked for deletion", async () => {
    markAcceptedMock.mockResolvedValue(false);
    await expect(hardDelete()).rejects.toThrow("project not found");
    expect(clientQueryMock).toHaveBeenCalledWith("ROLLBACK");
    expect(updateLroMock).toHaveBeenCalledWith(
      expect.objectContaining({ op_id: "op-2", status: "failed" }),
    );
    expect(publishLroSummaryMock).not.toHaveBeenCalled();
  });
});

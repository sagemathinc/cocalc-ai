const rows = new Map<string, any>();
const mockCallHub = jest.fn();
const mockUpsertProject = jest.fn();
let mockMasterClient: object | undefined = {};

jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: (_table: string, pk: string) => rows.get(pk),
}));
jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: (...args: any[]) => mockCallHub(...args),
}));
jest.mock("../master-conat-client", () => ({
  getMasterConatClient: () => mockMasterClient,
}));
jest.mock("../sqlite/hosts", () => ({
  getLocalHostId: () => "host-1",
}));
jest.mock("../sqlite/projects", () => ({
  upsertProject: (...args: any[]) => mockUpsertProject(...args),
}));

import {
  confirmProjectMemberWithOwningBay,
  isAcpProjectMember,
} from "./project-membership";

const project_id = "11111111-1111-4111-8111-111111111111";
const owner = "22222222-2222-4222-8222-222222222222";
const collaborator = "33333333-3333-4333-8333-333333333333";
const removed = "44444444-4444-4444-8444-444444444444";

describe("isAcpProjectMember", () => {
  beforeEach(() => {
    rows.clear();
    mockCallHub.mockReset();
    mockUpsertProject.mockReset();
    mockMasterClient = {};
    rows.set(JSON.stringify({ project_id }), {
      project_id,
      users: {
        [owner]: { group: "owner" },
        [collaborator]: "collaborator",
      },
    });
  });

  it("accepts owners and collaborators on the local project record", async () => {
    expect(await isAcpProjectMember({ account_id: owner, project_id })).toBe(
      true,
    );
    expect(
      await isAcpProjectMember({ account_id: collaborator, project_id }),
    ).toBe(true);
    // The local record answered: the owning bay is not asked.
    expect(mockCallHub).not.toHaveBeenCalled();
  });

  it("refuses removed accounts, unknown projects and malformed ids", async () => {
    mockCallHub.mockResolvedValue({
      users: { [owner]: { group: "owner" } },
      users_revision: 3,
    });
    expect(await isAcpProjectMember({ account_id: removed, project_id })).toBe(
      false,
    );
    mockCallHub.mockRejectedValue(
      new Error("project is not assigned to host host-1"),
    );
    await expect(
      isAcpProjectMember({
        account_id: owner,
        project_id: "55555555-5555-4555-8555-555555555555",
      }),
    ).rejects.toThrow("did not answer");
    expect(await isAcpProjectMember({ account_id: "owner", project_id })).toBe(
      false,
    );
    expect(mockUpsertProject).not.toHaveBeenCalled();
  });

  it("confirms a local miss with the owning bay and stores its list", async () => {
    // The host's copy lost the owner (how is what the log line records).
    rows.set(JSON.stringify({ project_id }), {
      project_id,
      users: { [collaborator]: "collaborator" },
      users_revision: 4,
    });
    const users = {
      [owner]: { group: "owner" },
      [collaborator]: { group: "collaborator" },
    };
    mockCallHub.mockResolvedValue({ users, users_revision: 5 });
    expect(await isAcpProjectMember({ account_id: owner, project_id })).toBe(
      true,
    );
    expect(mockCallHub).toHaveBeenCalledWith(
      expect.objectContaining({
        host_id: "host-1",
        name: "hosts.getProjectStartMetadata",
        args: [{ project_id }],
      }),
    );
    expect(mockUpsertProject).toHaveBeenCalledWith({
      project_id,
      users,
      users_revision: 5,
    });
  });

  it("a newer local list wins over a stale reply from the bay", async () => {
    rows.set(JSON.stringify({ project_id }), {
      project_id,
      users: { [collaborator]: "collaborator" },
      users_revision: 4,
    });
    // While the bay answers with revision 5 (owner still a member), a
    // collaborator sync installs revision 6, which removed the owner.
    mockCallHub.mockImplementation(async () => {
      rows.set(JSON.stringify({ project_id }), {
        project_id,
        users: { [collaborator]: "collaborator" },
        users_revision: 6,
      });
      return {
        users: { [owner]: { group: "owner" }, [collaborator]: "collaborator" },
        users_revision: 5,
      };
    });
    expect(await isAcpProjectMember({ account_id: owner, project_id })).toBe(
      false,
    );
  });

  it("never answers yes or no when the owning bay cannot be asked", async () => {
    const unanswered = async () => {
      await expect(
        isAcpProjectMember({ account_id: removed, project_id }),
      ).rejects.toThrow("did not answer");
      // Callers that only need yes or no are refused.
      expect(
        await confirmProjectMemberWithOwningBay({
          account_id: removed,
          project_id,
        }),
      ).toEqual({ member: false, users_revision: null, unanswered: true });
    };
    mockCallHub.mockRejectedValue(new Error("timeout"));
    await unanswered();
    mockCallHub.mockResolvedValue({});
    await unanswered();
    mockMasterClient = undefined;
    await unanswered();
    // The host's own list still answers for the accounts it knows.
    expect(await isAcpProjectMember({ account_id: owner, project_id })).toBe(
      true,
    );
  });

  it("confirms an account for a project the host has no record of, without creating one", async () => {
    // An archived project's row is gone until it starts again.
    rows.clear();
    mockCallHub.mockResolvedValue({
      users: { [owner]: { group: "owner" } },
      users_revision: 1,
    });
    expect(
      await confirmProjectMemberWithOwningBay({
        account_id: owner,
        project_id,
        timeout: 5_000,
      }),
    ).toEqual({ member: true, users_revision: 1 });
    expect(mockCallHub).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "hosts.getProjectStartMetadata",
        args: [{ project_id }],
        timeout: 5_000,
      }),
    );
    expect(mockUpsertProject).not.toHaveBeenCalled();
    expect(
      await confirmProjectMemberWithOwningBay({
        account_id: removed,
        project_id,
      }),
    ).toEqual({ member: false, users_revision: 1 });
  });
});

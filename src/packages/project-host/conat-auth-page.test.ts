const mockVerifyProjectHostAuthToken = jest.fn();
const mockGetProject = jest.fn();
const mockGetRow = jest.fn(() => ({ users: {} }));
const mockGetAccountRevokedBeforeMs = jest.fn(() => undefined);
const mockCallHub = jest.fn();
const mockGetMasterConatClient = jest.fn();
const mockConfirmProjectMemberWithOwningBay = jest.fn(
  async (): Promise<any> => ({
    member: false,
    users_revision: null,
  }),
);

jest.mock("@cocalc/conat/auth/project-host-token", () => ({
  verifyProjectHostAuthToken: (...args: any[]) =>
    mockVerifyProjectHostAuthToken(...args),
}));

jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: (...args: any[]) => mockGetRow(...args),
}));

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: (...args: any[]) => mockCallHub(...args),
}));

jest.mock("./auth-public-key", () => ({
  getProjectHostAuthPublicKey: jest.fn(() => "public-key"),
}));

let mockProjectUsersGeneration = 0;
jest.mock("./sqlite/projects", () => ({
  getProject: (...args: any[]) => mockGetProject(...args),
  projectUsersGeneration: () => mockProjectUsersGeneration,
}));

jest.mock("./sqlite/account-revocations", () => ({
  getAccountRevokedBeforeMs: (...args: any[]) =>
    mockGetAccountRevokedBeforeMs(...args),
}));

jest.mock("./master-status", () => ({
  getMasterConatClient: (...args: any[]) => mockGetMasterConatClient(...args),
}));

jest.mock("./acp/project-membership", () => ({
  confirmProjectMemberWithOwningBay: (...args: any[]) =>
    mockConfirmProjectMemberWithOwningBay(...args),
}));

const getProjectHostManagedEgressBlockedMessageMock = jest.fn();

jest.mock("./managed-egress-runtime", () => ({
  getProjectHostManagedEgressBlockedMessage: (...args: any[]) =>
    getProjectHostManagedEgressBlockedMessageMock(...args),
}));

import { createProjectHostConatAuth } from "./conat-auth";

describe("project-host Conat auth: Sagebrush page tokens", () => {
  const host_id = "00000000-1000-4000-8000-000000000099";
  const project_id = "00000000-1000-4000-8000-000000000000";
  const other_project = "00000000-1000-4000-8000-000000000002";
  const account_id = "00000000-1000-4000-8000-000000000001";
  const sid = "00000000-1000-4000-8000-000000000003";
  const nowS = Math.floor(Date.now() / 1000);

  let placement = 7;
  let group: string | undefined = "collaborator";

  beforeEach(() => {
    placement = 7;
    group = "collaborator";
    mockVerifyProjectHostAuthToken.mockReset();
    mockVerifyProjectHostAuthToken.mockReturnValue({
      act: "page",
      v: "phat-page-v1",
      sub: account_id,
      sid,
      iat: nowS - 10,
      exp: nowS + 600,
      page: {
        project_id,
        placement_revision: 7,
        caps: { write: false },
      },
    });
    mockGetProject.mockReset();
    mockGetProject.mockImplementation((id: string) =>
      id === project_id
        ? {
            project_id,
            runtime_lifecycle_revision: placement,
            users: group ? { [account_id]: { group } } : {},
          }
        : undefined,
    );
    mockGetAccountRevokedBeforeMs.mockReset();
    mockGetAccountRevokedBeforeMs.mockReturnValue(undefined);
    mockGetRow.mockReset();
    mockGetRow.mockImplementation(() => ({ users: {} }));
    getProjectHostManagedEgressBlockedMessageMock.mockReturnValue(undefined);
  });

  const connect = async () => {
    const auth = createProjectHostConatAuth({ host_id });
    const user = await auth.getUser(
      { handshake: { auth: { bearer: "page-token" }, headers: {} } } as any,
      undefined as any,
    );
    return { auth, user };
  };

  it("signs a page in as a page principal: no account, project or hub id", async () => {
    const { user } = await connect();
    expect(user).toEqual({
      auth_actor: "page",
      page_account_id: account_id,
      page_project_id: project_id,
      page_placement_revision: 7,
      page_write: false,
      auth_lease_exp_s: nowS + 600,
      auth_iat_s: nowS - 10,
    });
    expect((user as any).account_id).toBeUndefined();
  });

  it("refuses a page whose account's egress is blocked", async () => {
    getProjectHostManagedEgressBlockedMessageMock.mockImplementation(
      (id: string) => (id === account_id ? "over the limit" : undefined),
    );
    await expect(connect()).rejects.toThrow();
    getProjectHostManagedEgressBlockedMessageMock.mockReturnValue(undefined);
    getProjectHostManagedEgressBlockedMessageMock.mockImplementation(
      () => undefined,
    );
    await expect(connect()).resolves.toBeDefined();
  });

  it("refuses at sign-in with the contract codes", async () => {
    placement = 8;
    await expect(connect()).rejects.toMatchObject({ code: "PLACEMENT_STALE" });
    placement = 7;
    group = undefined;
    await expect(connect()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    group = "viewer";
    await expect(connect()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    group = "collaborator";
    // the account is in exam mode, or the project is an exam's own
    mockGetRow.mockImplementation((table: string) =>
      table === "accounts"
        ? { exam_mode: true, exam_project_id: other_project }
        : { users: {} },
    );
    await expect(connect()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    mockGetRow.mockImplementation((table: string) =>
      table === "projects"
        ? {
            local_only: true,
            exam_run_id: "00000000-1000-4000-8000-0000000000ee",
          }
        : { users: {} },
    );
    await expect(connect()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    mockGetRow.mockReturnValue({ users: {} });
    mockGetRow.mockImplementation(() => ({ users: {} }));
    // signed out everywhere after the token was issued
    mockGetAccountRevokedBeforeMs.mockReturnValue((nowS + 1) * 1000);
    await expect(connect()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("allows publishing to its project's file facade, and nothing else", async () => {
    const { auth, user } = await connect();
    const allowed = (subject: string, type: "pub" | "sub" = "pub") =>
      auth.isAllowed({ user, subject, type } as any);
    await expect(allowed(`files.project-${project_id}`)).resolves.toBe(true);
    for (const subject of [
      `files.project-${other_project}`,
      `fs.project-${project_id}`,
      `project.${project_id}.api`,
      `project-runner.${project_id}`,
      `hub.account.${account_id}.api`,
      `_INBOX.page`,
      "files.*",
    ]) {
      await expect(allowed(subject)).resolves.toBe(false);
    }
    // it subscribes to nothing, not even its own subject or an inbox
    for (const subject of [
      `files.project-${project_id}`,
      `_INBOX.account-${account_id}`,
      `_INBOX.page.x`,
    ]) {
      await expect(allowed(subject, "sub")).resolves.toBe(false);
    }
  });

  it("re-checks placement and membership on every call, with the codes", async () => {
    const { auth, user } = await connect();
    const facade = () =>
      auth.isAllowed({
        user,
        subject: `files.project-${project_id}`,
        type: "pub",
      } as any);
    placement = 8;
    await expect(facade()).rejects.toMatchObject({ code: "PLACEMENT_STALE" });
    placement = 7;
    group = undefined;
    await expect(facade()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    // the server's periodic socket recheck gets a plain answer, never a throw
    await expect(
      auth.isAllowed({ user, subject: "", type: "pub" } as any),
    ).resolves.toBe(false);
    group = "collaborator";
    await expect(
      auth.isAllowed({ user, subject: "", type: "pub" } as any),
    ).resolves.toBe(true);
  });

  it("allows nothing once its token's lease has ended", async () => {
    const { auth, user } = await connect();
    (user as any).auth_lease_exp_s = nowS - 1;
    await expect(
      auth.isAllowed({
        user,
        subject: `files.project-${project_id}`,
        type: "pub",
      } as any),
    ).resolves.toBe(false);
  });
});

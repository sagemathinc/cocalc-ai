export {};

let queryMock: jest.Mock;
let getLroMock: jest.Mock;
let listLroMock: jest.Mock;
let updateLroMock: jest.Mock;
let dismissLroMock: jest.Mock;
let publishLroSummaryMock: jest.Mock;
let cancelCopiesByOpIdMock: jest.Mock;
let cancelCourseCollectChildrenMock: jest.Mock;
let cancelStaleProjectStartLrosMock: jest.Mock;
let resolveHostBayMock: jest.Mock;

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  resolveHostBay: (...args: any[]) => resolveHostBayMock(...args),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: queryMock })),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  dismissLro: (...args: any[]) => dismissLroMock(...args),
  getLro: (...args: any[]) => getLroMock(...args),
  listLro: (...args: any[]) => listLroMock(...args),
  updateLro: (...args: any[]) => updateLroMock(...args),
}));

jest.mock("@cocalc/server/lro/stream", () => ({
  __esModule: true,
  publishLroSummary: (...args: any[]) => publishLroSummaryMock(...args),
}));

jest.mock("@cocalc/server/projects/copy-db", () => ({
  __esModule: true,
  cancelCopiesByOpId: (...args: any[]) => cancelCopiesByOpIdMock(...args),
}));

jest.mock("@cocalc/server/projects/course-collect-worker", () => ({
  __esModule: true,
  COURSE_COLLECT_ASSIGNMENT_LRO_KIND: "course-collect-assignment",
  cancelCourseCollectChildren: (...args: any[]) =>
    cancelCourseCollectChildrenMock(...args),
}));

jest.mock("@cocalc/server/projects/start-lro-cleanup", () => ({
  __esModule: true,
  cancelStaleProjectStartLros: (...args: any[]) =>
    cancelStaleProjectStartLrosMock(...args),
}));

jest.mock("./util", () => ({
  __esModule: true,
  assertCollabAllowRemoteProjectAccess: jest.fn(async () => undefined),
}));

describe("lro host authorization", () => {
  beforeEach(() => {
    jest.resetModules();
    process.env.COCALC_BAY_ID = "bay-0";
    resolveHostBayMock = jest.fn(async () => ({ bay_id: "bay-0" }));
    getLroMock = jest.fn(async () => ({
      op_id: "op-1",
      kind: "host-upgrade-software",
      scope_type: "host",
      scope_id: "host-1",
      status: "running",
    }));
    listLroMock = jest.fn(async () => [
      {
        op_id: "op-1",
        kind: "host-upgrade-software",
        scope_type: "host",
        scope_id: "host-1",
        status: "running",
      },
    ]);
    updateLroMock = jest.fn(async () => null);
    dismissLroMock = jest.fn(async () => null);
    publishLroSummaryMock = jest.fn(async () => undefined);
    cancelCopiesByOpIdMock = jest.fn(async () => undefined);
    cancelCourseCollectChildrenMock = jest.fn(async () => undefined);
    cancelStaleProjectStartLrosMock = jest.fn(async () => 0);
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: "host-1",
              metadata: {
                owner: "owner-1",
                collaborators: [],
              },
            },
          ],
        };
      }
      if (sql.includes("FROM accounts")) {
        return { rows: [{ groups: [] }] };
      }
      if (sql.includes("FROM project_host_access")) {
        return { rows: [] };
      }
      if (sql.includes("FROM projects")) {
        const accountId = params[1];
        return { rowCount: accountId === "project-user" ? 1 : 0, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  afterEach(() => {
    delete process.env.COCALC_BAY_ID;
  });

  it("allows a project collaborator on the host to list host operations", async () => {
    const { list } = await import("./lro");

    const rows = await list({
      account_id: "project-user",
      scope_type: "host",
      scope_id: "host-1",
      include_completed: true,
    });

    expect(rows).toHaveLength(1);
    expect(listLroMock).toHaveBeenCalledWith({
      scope_type: "host",
      scope_id: "host-1",
      include_completed: true,
    });
    expect(cancelStaleProjectStartLrosMock).not.toHaveBeenCalled();
  });

  it("refuses to list a host's operations off the host's bay", async () => {
    // Routed to the host's bay (see @cocalc/conat/hub/api/routes), which keeps
    // the authoritative log: never answered from a local copy.
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-1" });
    const { list } = await import("./lro");
    await expect(
      list({
        account_id: "project-user",
        scope_type: "host",
        scope_id: "host-1",
        include_completed: true,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(listLroMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("answers a get only for an operation of the scope it names", async () => {
    const { get } = await import("./lro");
    // The creator reads it, with or without the right scope.
    getLroMock = jest.fn(async () => ({
      op_id: "op-1",
      kind: "host-upgrade-software",
      scope_type: "host",
      scope_id: "host-1",
      status: "running",
      created_by: "creator",
    }));
    await expect(
      get({ account_id: "creator", op_id: "op-1" }),
    ).resolves.toMatchObject({ op_id: "op-1" });
    await expect(
      get({
        account_id: "creator",
        op_id: "op-1",
        scope_type: "host",
        scope_id: "host-1",
      }),
    ).resolves.toMatchObject({ op_id: "op-1" });
    // The same id in another spelling (a UUID in upper case) is the same scope.
    await expect(
      get({
        account_id: "creator",
        op_id: "op-1",
        scope_type: "host",
        scope_id: "HOST-1",
      }),
    ).resolves.toMatchObject({ op_id: "op-1" });
    // Another scope's operation does not answer: the call was routed by it.
    await expect(
      get({
        account_id: "creator",
        op_id: "op-1",
        scope_type: "host",
        scope_id: "host-2",
      }),
    ).resolves.toBeUndefined();
    await expect(
      get({
        account_id: "creator",
        op_id: "op-1",
        scope_type: "project",
        scope_id: "host-1",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["get", "cancel", "dismiss"] as const)(
    "refuses a %s naming a host off the host's bay",
    async (name) => {
      resolveHostBayMock.mockResolvedValue({ bay_id: "bay-1" });
      const api = await import("./lro");
      await expect(
        api[name]({
          account_id: "creator",
          op_id: "op-1",
          scope_type: "host",
          scope_id: "host-1",
        }),
      ).rejects.toMatchObject({ code: 409 });
      expect(getLroMock).not.toHaveBeenCalled();
      // Without a named host it runs where received, as before.
      await api[name]({ account_id: "creator", op_id: "op-1" }).catch(
        () => undefined,
      );
      expect(getLroMock).toHaveBeenCalled();
    },
  );

  it("cancels or dismisses only an operation of the scope it names", async () => {
    const { cancel, dismiss } = await import("./lro");
    getLroMock = jest.fn(async () => ({
      op_id: "op-1",
      kind: "host-upgrade-software",
      scope_type: "host",
      scope_id: "host-1",
      status: "succeeded",
      created_by: "creator",
    }));
    const other = {
      account_id: "creator",
      op_id: "op-1",
      scope_type: "host" as const,
      scope_id: "host-2",
    };
    await cancel(other);
    await dismiss(other);
    expect(updateLroMock).not.toHaveBeenCalled();
    expect(dismissLroMock).not.toHaveBeenCalled();
    const named = { ...other, scope_id: "HOST-1" };
    await cancel(named);
    await dismiss(named);
    expect(updateLroMock).toHaveBeenCalledWith(
      expect.objectContaining({ op_id: "op-1", status: "canceled" }),
    );
    expect(dismissLroMock).toHaveBeenCalledWith(
      expect.objectContaining({ op_id: "op-1" }),
    );
  });

  it("cleans orphaned project-start operations before listing project lros", async () => {
    const { list } = await import("./lro");

    await list({
      account_id: "project-user",
      scope_type: "project",
      scope_id: "project-1",
      include_completed: true,
    });

    expect(cancelStaleProjectStartLrosMock).toHaveBeenCalledWith({
      project_id: "project-1",
    });
    expect(listLroMock).toHaveBeenCalledWith({
      scope_type: "project",
      scope_id: "project-1",
      include_completed: true,
    });
  });

  it("does not allow unrelated users to list host operations", async () => {
    const { list } = await import("./lro");

    await expect(
      list({
        account_id: "other-user",
        scope_type: "host",
        scope_id: "host-1",
      }),
    ).rejects.toThrow("not authorized");
  });

  it("allows an operation creator to read their own operation", async () => {
    getLroMock = jest.fn(async () => ({
      op_id: "op-created",
      kind: "copy-path-between-projects",
      scope_type: "project",
      scope_id: "viewer-source-project",
      status: "running",
      created_by: "creator-1",
    }));
    queryMock = jest.fn(async () => {
      throw new Error("scope access should not be checked for creator reads");
    });

    const { get } = await import("./lro");
    await expect(
      get({ account_id: "creator-1", op_id: "op-created" }),
    ).resolves.toMatchObject({ op_id: "op-created" });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("does not let project collaborators cancel host operations", async () => {
    const { cancel } = await import("./lro");

    await expect(
      cancel({
        account_id: "project-user",
        op_id: "op-1",
      }),
    ).rejects.toThrow("not authorized");

    expect(updateLroMock).not.toHaveBeenCalled();
  });

  it("cancels applying copy rows when canceling a copy operation", async () => {
    getLroMock = jest.fn(async () => ({
      op_id: "op-copy",
      kind: "copy-path-between-projects",
      scope_type: "project",
      scope_id: "project-1",
      status: "running",
    }));
    updateLroMock = jest.fn(async () => ({
      op_id: "op-copy",
      kind: "copy-path-between-projects",
      scope_type: "project",
      scope_id: "project-1",
      status: "canceled",
      error: "canceled",
    }));

    const { cancel } = await import("./lro");
    await cancel({
      account_id: "project-user",
      op_id: "op-copy",
    });

    expect(cancelCopiesByOpIdMock).toHaveBeenCalledWith({
      op_id: "op-copy",
      include_applying: true,
    });
  });

  it("cancels child copy operations when canceling a course collection", async () => {
    getLroMock = jest.fn(async () => ({
      op_id: "op-collect",
      kind: "course-collect-assignment",
      scope_type: "project",
      scope_id: "project-1",
      status: "running",
    }));
    updateLroMock = jest.fn(async () => ({
      op_id: "op-collect",
      kind: "course-collect-assignment",
      scope_type: "project",
      scope_id: "project-1",
      status: "canceled",
      error: "canceled",
    }));

    const { cancel } = await import("./lro");
    await cancel({
      account_id: "project-user",
      op_id: "op-collect",
    });

    expect(cancelCourseCollectChildrenMock).toHaveBeenCalledWith({
      op_id: "op-collect",
    });
  });

  // The change is stored, so the request neither waits for the message about
  // it nor fails because of it.
  describe.each([
    ["is lost", () => Promise.reject(new Error("timeout"))],
    ["never ends", () => new Promise(() => {})],
  ])("when sending the status message %s", (_, send) => {
    const op = (kind: string, status: string) => ({
      op_id: "op-1",
      kind,
      scope_type: "project",
      scope_id: "project-1",
      status,
      created_by: "creator",
    });

    beforeEach(() => {
      publishLroSummaryMock = jest.fn(send);
    });

    it.each([
      ["copy-path-between-projects", 1, 0],
      ["course-collect-assignment", 0, 1],
      ["project-backup", 0, 0],
    ])(
      "a cancel of %s ends its copies and succeeds",
      async (kind, copies, children) => {
        getLroMock = jest.fn(async () => op(kind, "running"));
        updateLroMock = jest.fn(async () => op(kind, "canceled"));
        const { cancel } = await import("./lro");
        await expect(
          cancel({ account_id: "creator", op_id: "op-1" }),
        ).resolves.toBeUndefined();
        expect(cancelCopiesByOpIdMock).toHaveBeenCalledTimes(copies);
        expect(cancelCourseCollectChildrenMock).toHaveBeenCalledTimes(children);
        expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
      },
    );

    it("a dismissal succeeds", async () => {
      getLroMock = jest.fn(async () => op("project-backup", "failed"));
      dismissLroMock = jest.fn(async () => op("project-backup", "failed"));
      const { dismiss } = await import("./lro");
      await expect(
        dismiss({ account_id: "creator", op_id: "op-1" }),
      ).resolves.toBeUndefined();
      expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
    });
  });

  it("sends the message of a cancel before it waits for the copies", async () => {
    const row = {
      op_id: "op-1",
      kind: "copy-path-between-projects",
      scope_type: "project",
      scope_id: "project-1",
      status: "running",
      created_by: "creator",
    };
    getLroMock = jest.fn(async () => row);
    updateLroMock = jest.fn(async () => ({ ...row, status: "canceled" }));
    let sentBefore: number | undefined;
    cancelCopiesByOpIdMock = jest.fn(async () => {
      sentBefore = publishLroSummaryMock.mock.calls.length;
    });
    const { cancel } = await import("./lro");
    await cancel({ account_id: "creator", op_id: "op-1" });
    expect(sentBefore).toBe(1);
  });

  it("reports copies it could not cancel, and still sends the message", async () => {
    const row = {
      op_id: "op-1",
      kind: "copy-path-between-projects",
      scope_type: "project",
      scope_id: "project-1",
      status: "running",
      created_by: "creator",
    };
    getLroMock = jest.fn(async () => row);
    updateLroMock = jest.fn(async () => ({ ...row, status: "canceled" }));
    cancelCopiesByOpIdMock = jest.fn(async () => {
      throw new Error("database error");
    });
    const { cancel } = await import("./lro");
    await expect(
      cancel({ account_id: "creator", op_id: "op-1" }),
    ).rejects.toThrow("database error");
    expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
  });
});

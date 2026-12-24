/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const poolQueryMock = jest.fn();
const disposeOwnedProjectsForAccountDeletionMock = jest.fn();
const assertCanDisposeOwnedProjectsMock = jest.fn();
const deleteRootfsImagesForAccountDeletionMock = jest.fn();
const deleteBlobsForAccountDeletionMock = jest.fn();
const deleteShareViewsForAccountMock = jest.fn();
const endAllSignInSessionsMock = jest.fn();
const recordAccountRevocationMock = jest.fn();
const withAccountRehomeWriteFenceMock = jest.fn();
const cancelEverythingMock = jest.fn();
const executeBillingAuthorityCommandMock = jest.fn();
const setBillingAccountFrozenMock = jest.fn();
const deleteClusterAccountDirectoryEntryMock = jest.fn();
const cleanupSiteLicenseAccessForAccountDeletionMock = jest.fn();
const queueOAuthClientPurgesMock = jest.fn();

const recordHostMonitoringKeyEndsMock = jest.fn(async () => [] as string[]);
const flushApiKeyDirectoryCleanupsMock = jest.fn(async () => ({
  done: 0,
  failed: 0,
}));
jest.mock("@cocalc/server/api/monitoring-key-end", () => ({
  recordHostMonitoringKeyEnds: (...args: any[]) =>
    (recordHostMonitoringKeyEndsMock as any)(...args),
  flushApiKeyDirectoryCleanups: (...args: any[]) =>
    (flushApiKeyDirectoryCleanupsMock as any)(...args),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: poolQueryMock })),
}));

jest.mock("@cocalc/server/projects/ownership", () => ({
  __esModule: true,
  assertCanDisposeOwnedProjects: (...args: any[]) =>
    assertCanDisposeOwnedProjectsMock(...args),
  disposeOwnedProjectsForAccountDeletion: (...args: any[]) =>
    disposeOwnedProjectsForAccountDeletionMock(...args),
}));

jest.mock("@cocalc/server/public-directory-shares/views", () => ({
  __esModule: true,
  deleteShareViewsForAccount: (...args: any[]) =>
    deleteShareViewsForAccountMock(...args),
}));

jest.mock("@cocalc/server/rootfs/catalog", () => ({
  __esModule: true,
  deleteRootfsImagesForAccountDeletion: (...args: any[]) =>
    deleteRootfsImagesForAccountDeletionMock(...args),
}));

jest.mock("@cocalc/server/membership/blob-limits", () => ({
  __esModule: true,
  deleteBlobsForAccountDeletion: (...args: any[]) =>
    deleteBlobsForAccountDeletionMock(...args),
}));

jest.mock("@cocalc/server/membership/account-deletion", () => ({
  __esModule: true,
  cleanupSiteLicenseAccessForAccountDeletion: (...args: any[]) =>
    cleanupSiteLicenseAccessForAccountDeletionMock(...args),
}));

jest.mock("@cocalc/server/auth/auth-sessions", () => ({
  __esModule: true,
  endAllSignInSessions: (...args: any[]) => endAllSignInSessionsMock(...args),
}));

jest.mock("@cocalc/server/accounts/revocation", () => ({
  __esModule: true,
  recordAccountRevocation: (...args: any[]) =>
    recordAccountRevocationMock(...args),
}));

jest.mock("@cocalc/server/accounts/rehome-fence", () => ({
  __esModule: true,
  assertAccountNotRehoming: async () => {},
  withAccountRehomeWriteFence: (...args: any[]) =>
    withAccountRehomeWriteFenceMock(...args),
}));

jest.mock("@cocalc/server/stripe/client", () => ({
  __esModule: true,
  StripeClient: jest.fn(() => ({
    cancelEverything: cancelEverythingMock,
  })),
}));

jest.mock("@cocalc/server/purchases/billing-authority/client", () => ({
  executeBillingAuthorityCommand: (...args: any[]) =>
    executeBillingAuthorityCommandMock(...args),
  setBillingAccountFrozen: (...args: any[]) =>
    setBillingAccountFrozenMock(...args),
}));

jest.mock("@cocalc/server/auth/oauth/purge", () => ({
  __esModule: true,
  queueOAuthClientPurges: (...args: any[]) =>
    queueOAuthClientPurgesMock(...args),
  getOAuthPurgeTargets: async () => ["sagebrush"],
}));

jest.mock("./cluster-directory", () => ({
  __esModule: true,
  deleteClusterAccountDirectoryEntry: (...args: any[]) =>
    deleteClusterAccountDirectoryEntryMock(...args),
}));

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

describe("delete account", () => {
  beforeEach(() => {
    jest.resetModules();
    poolQueryMock.mockReset();
    disposeOwnedProjectsForAccountDeletionMock.mockReset();
    assertCanDisposeOwnedProjectsMock.mockReset().mockResolvedValue(undefined);
    deleteRootfsImagesForAccountDeletionMock.mockReset();
    deleteBlobsForAccountDeletionMock.mockReset();
    deleteShareViewsForAccountMock.mockReset().mockResolvedValue(0);
    endAllSignInSessionsMock.mockReset();
    recordAccountRevocationMock.mockReset();
    withAccountRehomeWriteFenceMock.mockReset();
    cancelEverythingMock.mockReset();
    deleteClusterAccountDirectoryEntryMock.mockReset();
    cleanupSiteLicenseAccessForAccountDeletionMock.mockReset();
    queueOAuthClientPurgesMock.mockReset().mockResolvedValue([]);
    cancelEverythingMock.mockResolvedValue(undefined);
    executeBillingAuthorityCommandMock
      .mockReset()
      .mockImplementation(async (command) => {
        expect(command).toEqual({
          kind: "account-stripe-cleanup",
          account_id: ACCOUNT_ID,
        });
        return await cancelEverythingMock();
      });
    setBillingAccountFrozenMock.mockReset().mockResolvedValue({
      account_id: ACCOUNT_ID,
      frozen: true,
      generation: 1,
    });
    deleteClusterAccountDirectoryEntryMock.mockResolvedValue(undefined);
    cleanupSiteLicenseAccessForAccountDeletionMock.mockResolvedValue(undefined);
    endAllSignInSessionsMock.mockResolvedValue(undefined);
    recordAccountRevocationMock.mockResolvedValue(undefined);
    disposeOwnedProjectsForAccountDeletionMock.mockResolvedValue([]);
    deleteRootfsImagesForAccountDeletionMock.mockResolvedValue([]);
    deleteBlobsForAccountDeletionMock.mockResolvedValue({
      deleted_count: 0,
      deleted_bytes: 0,
    });
    poolQueryMock.mockResolvedValue({
      rows: [{ email_address: "user@example.com" }],
    });
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn({
        query: jest.fn(async () => ({ rows: [], rowCount: 1 })),
      });
    });
  });

  it("changes nothing if another bay can't dispose of projects", async () => {
    assertCanDisposeOwnedProjectsMock.mockRejectedValue(
      new Error("bay-1 is too old"),
    );
    const { default: deleteAccount } = await import("./delete");
    await expect(deleteAccount(ACCOUNT_ID)).rejects.toThrow("too old");
    for (const mock of [
      cleanupSiteLicenseAccessForAccountDeletionMock,
      setBillingAccountFrozenMock,
      cancelEverythingMock,
      endAllSignInSessionsMock,
      recordAccountRevocationMock,
      disposeOwnedProjectsForAccountDeletionMock,
      withAccountRehomeWriteFenceMock,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("does not freeze or delete the account until cleanup succeeds on retry", async () => {
    const { default: deleteAccount } = await import("./delete");
    cleanupSiteLicenseAccessForAccountDeletionMock.mockRejectedValueOnce(
      new Error("home bay unavailable"),
    );
    await expect(deleteAccount(ACCOUNT_ID)).rejects.toThrow(
      "home bay unavailable",
    );
    expect(setBillingAccountFrozenMock).not.toHaveBeenCalled();
    expect(withAccountRehomeWriteFenceMock).not.toHaveBeenCalled();
    expect(deleteClusterAccountDirectoryEntryMock).not.toHaveBeenCalled();
    await deleteAccount(ACCOUNT_ID);
    expect(
      cleanupSiteLicenseAccessForAccountDeletionMock,
    ).toHaveBeenCalledTimes(2);
    expect(deleteClusterAccountDirectoryEntryMock).toHaveBeenCalledTimes(1);
  });

  it("queues client data purges in the transaction that marks the account deleted", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    expect(queueOAuthClientPurgesMock).toHaveBeenCalledWith({
      db,
      account_id: ACCOUNT_ID,
      client_ids: ["sagebrush"],
    });
  });

  it("clears personal data and records who started the deletion, in the same transaction", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID, {
      initiator: "admin",
      actor_account_id: ADMIN_ID,
    });
    const calls = db.query.mock.calls as any[];
    const update = calls.find(([sql]) =>
      `${sql}`.startsWith("UPDATE accounts"),
    );
    expect(update[0]).toContain("deleted=true");
    // a retry keeps the former email and the original deletion time
    expect(update[0]).toContain(
      "email_address_before_delete = CASE WHEN deleted IS TRUE THEN email_address_before_delete ELSE $1::TEXT END",
    );
    expect(update[0]).toContain(
      "deleted_at = CASE WHEN deleted IS TRUE THEN deleted_at ELSE NOW() END",
    );
    for (const field of [
      "display_name",
      "first_name",
      "last_name",
      "password_hash",
      "ssh_keys",
      "lti_id",
      "email_address_verified",
      "api_key",
      "notes",
      "other_settings",
      "groups",
      "auto_balance",
    ]) {
      expect(update[0]).toContain(`${field}=NULL`);
    }
    expect(update[1]).toEqual(["user@example.com", ACCOUNT_ID]);
    const audit = calls.find(([sql]) =>
      `${sql}`.includes("INSERT INTO account_admin_audit_log"),
    );
    expect(audit[1][1]).toBe(ACCOUNT_ID);
    expect(audit[1][2]).toBe("account-deletion");
    expect(audit[1][3]).toBe(ADMIN_ID);
    expect(JSON.parse(audit[1][5])).toEqual({ initiator: "admin" });
  });

  it("ends the account's host monitoring keys in the transaction that marks it deleted", async () => {
    const MON = {
      id: 3,
      key_id: "key-mon",
      capabilities: [],
      scope: { version: 1, account: ["hosts:read-admin-view"], projects: [] },
    };
    const db = {
      query: jest.fn(async (sql: string) => ({
        rows: `${sql}`.includes("DELETE FROM api_keys") ? [MON] : [],
        rowCount: 1,
      })),
    };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    recordHostMonitoringKeyEndsMock.mockClear();
    recordHostMonitoringKeyEndsMock.mockResolvedValueOnce(["key-mon"]);
    flushApiKeyDirectoryCleanupsMock.mockClear();
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    expect(recordHostMonitoringKeyEndsMock).toHaveBeenCalledWith(db, [MON], {
      account_id: ACCOUNT_ID,
      home_bay_id: expect.any(String),
      // (a system deletion: no actor, never the owner)
      actor_account_id: null,
      reason: "account_deleted",
    });
    expect(flushApiKeyDirectoryCleanupsMock).toHaveBeenCalledWith(["key-mon"]);
  });

  it("deletes the account's cloud /home volumes before the account is marked, in the same transaction", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    const calls = db.query.mock.calls as any[];
    const index = (text: string) =>
      calls.findIndex(([sql]) => `${sql}`.includes(text));
    expect(index("FROM compute_cloud_volumes")).toBeGreaterThanOrEqual(0);
    expect(calls[index("FROM compute_cloud_volumes")][1]).toEqual([ACCOUNT_ID]);
    expect(index("FROM compute_cloud_volumes")).toBeLessThan(
      index("UPDATE accounts"),
    );
  });

  it("a failed directory cleanup after commit neither fails the deletion nor skips the account's directory removal", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    recordHostMonitoringKeyEndsMock.mockResolvedValueOnce(["key-mon"]);
    flushApiKeyDirectoryCleanupsMock.mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    deleteClusterAccountDirectoryEntryMock.mockClear();
    const { default: deleteAccount } = await import("./delete");
    await expect(deleteAccount(ACCOUNT_ID)).resolves.toBeUndefined();
    expect(deleteClusterAccountDirectoryEntryMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
  });

  it("a failed key-end write fails the deletion's transaction (not marked deleted; retryable)", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    let committed = false;
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
      committed = true;
    });
    recordHostMonitoringKeyEndsMock.mockRejectedValueOnce(
      new Error("central_log unavailable"),
    );
    flushApiKeyDirectoryCleanupsMock.mockClear();
    const { default: deleteAccount } = await import("./delete");
    await expect(deleteAccount(ACCOUNT_ID)).rejects.toThrow(
      "central_log unavailable",
    );
    expect(committed).toBe(false);
    expect(flushApiKeyDirectoryCleanupsMock).not.toHaveBeenCalled();
  });

  it("records a system deletion when no initiator is given", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    const audit = (db.query.mock.calls as any[]).find(([sql]) =>
      `${sql}`.includes("INSERT INTO account_admin_audit_log"),
    );
    expect(audit[1][3]).toBeNull();
    expect(JSON.parse(audit[1][5])).toEqual({ initiator: "system" });
  });

  it("queues no purges when marking the account deleted fails", async () => {
    withAccountRehomeWriteFenceMock.mockRejectedValue(new Error("fenced"));
    const { default: deleteAccount } = await import("./delete");
    await expect(deleteAccount(ACCOUNT_ID)).rejects.toThrow("fenced");
    expect(queueOAuthClientPurgesMock).not.toHaveBeenCalled();
  });

  it("disposes owned projects before marking the account deleted", async () => {
    const calls: string[] = [];
    disposeOwnedProjectsForAccountDeletionMock.mockImplementation(async () => {
      calls.push("dispose-projects");
    });
    deleteRootfsImagesForAccountDeletionMock.mockImplementation(async () => {
      calls.push("delete-rootfs-images");
    });
    deleteBlobsForAccountDeletionMock.mockImplementation(async () => {
      calls.push("delete-blobs");
    });
    deleteShareViewsForAccountMock.mockImplementation(async () => {
      calls.push("delete-share-views");
    });
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      calls.push("mark-deleted");
      await fn({
        query: jest.fn(async () => ({ rows: [], rowCount: 1 })),
      });
    });
    deleteClusterAccountDirectoryEntryMock.mockImplementation(async () => {
      calls.push("delete-directory-entry");
    });

    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);

    expect(setBillingAccountFrozenMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      frozen: true,
      cause: "deletion",
      reason: "account deletion",
    });
    expect(
      cleanupSiteLicenseAccessForAccountDeletionMock.mock
        .invocationCallOrder[0],
    ).toBeLessThan(setBillingAccountFrozenMock.mock.invocationCallOrder[0]);
    expect(cleanupSiteLicenseAccessForAccountDeletionMock).toHaveBeenCalledWith(
      { account_id: ACCOUNT_ID },
    );
    expect(
      setBillingAccountFrozenMock.mock.invocationCallOrder[0],
    ).toBeLessThan(
      executeBillingAuthorityCommandMock.mock.invocationCallOrder[0],
    );

    expect(disposeOwnedProjectsForAccountDeletionMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(deleteRootfsImagesForAccountDeletionMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(deleteBlobsForAccountDeletionMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
    });
    expect(recordAccountRevocationMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.any(Number),
      { banned: true },
    );
    expect(deleteClusterAccountDirectoryEntryMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(calls).toEqual([
      "dispose-projects",
      "delete-rootfs-images",
      "delete-blobs",
      "delete-share-views",
      "mark-deleted",
      "delete-directory-entry",
    ]);
  });
});

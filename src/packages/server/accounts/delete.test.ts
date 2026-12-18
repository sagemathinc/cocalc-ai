/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const poolQueryMock = jest.fn();
const disposeOwnedProjectsForAccountDeletionMock = jest.fn();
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

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: poolQueryMock })),
}));

jest.mock("@cocalc/server/projects/ownership", () => ({
  __esModule: true,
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

  it("crypto-shreds the account's cloud /home volumes in the same transaction", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    const calls = db.query.mock.calls as any[];
    const shred = calls.findIndex(([sql]) =>
      `${sql}`.includes("UPDATE compute_cloud_volumes"),
    );
    const mark = calls.findIndex(([sql]) =>
      `${sql}`.startsWith("UPDATE accounts"),
    );
    expect(shred).toBeGreaterThanOrEqual(0);
    expect(shred).toBeLessThan(mark);
    expect(calls[shred][0]).toContain("password_encrypted=NULL");
    expect(calls[shred][1]).toContain(ACCOUNT_ID);
    expect(calls[shred][1]).toContain("account-delete");
  });

  it("marks the account's managed VMs on this bay for deletion in the same transaction", async () => {
    const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID, {
      initiator: "admin",
      actor_account_id: ADMIN_ID,
    });
    const calls = db.query.mock.calls as any[];
    const homes = calls.findIndex(([sql]) =>
      `${sql}`.includes("cloud_home_on_delete"),
    );
    const vms = calls.findIndex(([sql]) =>
      `${sql}`.includes("INSERT INTO compute_resource_work"),
    );
    const mark = calls.findIndex(([sql]) =>
      `${sql}`.startsWith("UPDATE accounts"),
    );
    const shred = calls.findIndex(([sql]) =>
      `${sql}`.includes("UPDATE compute_cloud_volumes"),
    );
    expect(homes).toBeGreaterThanOrEqual(0);
    expect(vms).toBeGreaterThan(homes);
    // the VM rows are locked before the volumes are shredded
    expect(vms).toBeLessThan(shred);
    expect(shred).toBeLessThan(mark);
    expect(calls[vms][0]).toContain("desired_state='deleted'");
    expect(calls[vms][1][0]).toBe(ACCOUNT_ID);
    expect(calls[vms][1].slice(2)).toEqual([
      ADMIN_ID,
      "human",
      `account-delete:${ACCOUNT_ID}`,
    ]);
  });

  it("also deletes the account's compute volumes on this bay, in the same transaction", async () => {
    const db = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    withAccountRehomeWriteFenceMock.mockImplementation(async ({ fn }) => {
      await fn(db);
    });
    const { default: deleteAccount } = await import("./delete");
    await deleteAccount(ACCOUNT_ID);
    const calls = db.query.mock.calls as any[];
    const volumes = calls.findIndex(([sql]) =>
      `${sql}`.includes("UPDATE compute_volumes"),
    );
    const mark = calls.findIndex(([sql]) =>
      `${sql}`.startsWith("UPDATE accounts"),
    );
    expect(volumes).toBeGreaterThanOrEqual(0);
    expect(volumes).toBeLessThan(mark);
    // the explicit deletion marker (never reverted) and delete_volume work
    expect(calls[volumes][0]).toContain("delete_requested_by");
    expect(calls[volumes][0]).toContain("'delete_volume'");
    expect(calls[volumes][1][0]).toBe(ACCOUNT_ID);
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

export {};

let queryMock: jest.Mock;
const getAdminAccountMembershipStatusMapMock = jest.fn();

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: queryMock })),
  getCachedReadPool: jest.fn(() => ({ query: queryMock })),
}));

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
  getLogger: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: jest.fn(() => "bay-0"),
}));

jest.mock("@cocalc/server/membership/admin-account-status", () => ({
  getAdminAccountMembershipStatusMap: (...args: any[]) =>
    getAdminAccountMembershipStatusMapMock(...args),
}));

describe("accounts.cluster-directory", () => {
  beforeEach(() => {
    jest.resetModules();
    getAdminAccountMembershipStatusMapMock.mockReset();
    getAdminAccountMembershipStatusMapMock.mockResolvedValue(
      new Map([
        [
          "11111111-1111-4111-8111-111111111111",
          {
            membership_class: "student-ucla-summer-2026",
            membership_label: "UCLA Student",
            membership_source: "grant",
          },
        ],
      ]),
    );
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO cluster_account_directory")) {
        return {
          rows: [
            {
              account_id: "11111111-1111-4111-8111-111111111111",
              email_address: "new@example.com",
              display_name: "QA Directory",
              first_name: "QA",
              last_name: "Directory",
              home_bay_id: "bay-2",
              created: null,
              last_active: null,
              banned: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("DELETE FROM cluster_account_directory")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM cluster_account_directory")) {
        return {
          rows: [
            {
              account_id: "11111111-1111-4111-8111-111111111111",
              email_address: "new@example.com",
              display_name: "QA Directory",
              first_name: "QA",
              last_name: "Directory",
              home_bay_id: "bay-2",
              created: null,
              last_active: null,
              banned: false,
            },
          ],
        };
      }
      if (sql.includes("FROM accounts")) {
        return {
          rows: [
            {
              account_id: "11111111-1111-4111-8111-111111111111",
              email_address: "old@example.com",
              display_name: "QA Local",
              first_name: "QA",
              last_name: "Local",
              home_bay_id: "bay-1",
              created: null,
              last_active: new Date("2026-07-16T12:00:00.000Z"),
              banned: false,
              email_address_verified: true,
              groups: ["admin"],
            },
          ],
        };
      }
      return { rows: [], rowCount: 0 };
    });
  });

  it("keeps revoked API keys as tombstones so stale writes cannot restore them", async () => {
    const {
      deleteClusterAccountApiKeyDirectoryEntryDirect,
      getClusterAccountApiKeyByKeyIdDirect,
      upsertClusterAccountApiKeyDirectoryEntryDirect,
    } = await import("./cluster-directory");
    await deleteClusterAccountApiKeyDirectoryEntryDirect("key-1");
    await upsertClusterAccountApiKeyDirectoryEntryDirect({
      key_id: "key-1",
      account_id: "11111111-1111-4111-8111-111111111111",
      home_bay_id: "bay-0",
      hash: "hash",
      scope_revision: 1,
    });
    await getClusterAccountApiKeyByKeyIdDirect("key-1");
    const statements = queryMock.mock.calls.map(([sql]) => `${sql}`);
    expect(
      statements.find((sql) => sql.includes("SET revoked_at=NOW()")),
    ).toContain("scope_revision=scope_revision+1");
    expect(
      statements.find((sql) => sql.includes("ON CONFLICT (key_id)")),
    ).toContain("revoked_at IS NULL");
    expect(
      statements.find((sql) => sql.includes("SELECT key_id, account_id")),
    ).toContain("revoked_at IS NULL");
  });

  it("creates a tombstone when revocation wins the race with first upsert", async () => {
    queryMock.mockImplementation(async (sql: string) => ({
      rows: [],
      rowCount: sql.includes("INSERT INTO cluster_account_api_key_directory")
        ? 1
        : 0,
    }));
    const { deleteClusterAccountApiKeyDirectoryEntryDirect } =
      await import("./cluster-directory");
    await deleteClusterAccountApiKeyDirectoryEntryDirect("key-2", {
      account_id: "11111111-1111-4111-8111-111111111111",
      home_bay_id: "bay-2",
    });
    const sql = queryMock.mock.calls
      .map(([statement]) => `${statement}`)
      .find((statement) =>
        statement.includes("INSERT INTO cluster_account_api_key_directory"),
      );
    expect(sql).toContain("revoked_at");
    expect(sql).toContain("ON CONFLICT (key_id) DO UPDATE");
    expect(sql).toContain("account_id=EXCLUDED.account_id");
  });

  it("uses directory identity fields after an account moves to another bay", async () => {
    const { getClusterAccountByIdDirect } = await import("./cluster-directory");
    const account = await getClusterAccountByIdDirect(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(account).toMatchObject({
      account_id: "11111111-1111-4111-8111-111111111111",
      email_address: "new@example.com",
      display_name: "QA Directory",
      last_name: "Directory",
      home_bay_id: "bay-2",
      last_active: new Date("2026-07-16T12:00:00.000Z").valueOf(),
    });
  });

  it("does not resolve a retained non-home account row by its obsolete email", async () => {
    queryMock = jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM cluster_account_directory")) {
        return { rows: [] };
      }
      if (
        sql.includes("FROM accounts") &&
        sql.includes("WHERE email_address=$1")
      ) {
        expect(params).toEqual(["old@example.com", "bay-0"]);
        expect(sql).toContain("BTRIM(home_bay_id)");
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    });

    const { getClusterAccountByEmailDirect } =
      await import("./cluster-directory");
    await expect(
      getClusterAccountByEmailDirect("OLD@EXAMPLE.COM"),
    ).resolves.toBeNull();
  });

  it("preserves admin-only is_admin across cluster directory merge", async () => {
    const { searchClusterAccountsDirect } = await import("./cluster-directory");
    const [account] = await searchClusterAccountsDirect({
      query: "qa",
      admin: true,
    });

    expect(account).toMatchObject({
      account_id: "11111111-1111-4111-8111-111111111111",
      home_bay_id: "bay-2",
      is_admin: true,
      membership_class: "student-ucla-summer-2026",
      membership_label: "UCLA Student",
      membership_source: "grant",
    });
    expect(getAdminAccountMembershipStatusMapMock).toHaveBeenCalledWith([
      "11111111-1111-4111-8111-111111111111",
    ]);
  });

  it("preserves directory email verification status for remote account search results", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM cluster_account_directory")) {
        return {
          rows: [
            {
              account_id: "11111111-1111-4111-8111-111111111111",
              email_address: "qa@example.com",
              display_name: "QA Directory",
              first_name: "QA",
              last_name: "Directory",
              home_bay_id: "bay-2",
              created: null,
              last_active: null,
              banned: false,
              email_address_verified: true,
            },
          ],
        };
      }
      if (sql.includes("FROM accounts")) {
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    });

    const { searchClusterAccountsDirect } = await import("./cluster-directory");
    const [account] = await searchClusterAccountsDirect({
      query: "qa",
      admin: true,
    });

    expect(account).toMatchObject({
      account_id: "11111111-1111-4111-8111-111111111111",
      email_address_verified: true,
      home_bay_id: "bay-2",
    });
  });

  it("lets only admins search the directory for any part of a name or email", async () => {
    const { searchClusterAccountsDirect } = await import("./cluster-directory");
    for (const [admin, pattern] of [
      [true, "%rofess%"],
      [false, "rofess%"],
    ] as const) {
      queryMock.mockClear();
      await searchClusterAccountsDirect({ query: "rofess", admin });
      const searches = queryMock.mock.calls.filter(([sql]) =>
        /FROM cluster_account_directory[^]*LIKE \$3/.test(sql),
      );
      expect(searches).toHaveLength(1);
      expect(searches[0][1]).toEqual([expect.any(Number), "bay-0", pattern]);
    }
  });

  it("filters domain searches by locally owned, verified account emails", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("information_schema.columns")) {
        return { rows: [{ exists: true }] };
      }
      if (
        sql.includes("CREATE TABLE") ||
        sql.includes("CREATE INDEX") ||
        sql.includes("UPDATE cluster_account_directory")
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH candidates AS")) {
        return {
          rows: [
            {
              account_id: "11111111-1111-4111-8111-111111111111",
              email_address: "ada@example.edu",
              display_name: "Ada Lovelace",
              first_name: "Ada",
              last_name: "Lovelace",
              home_bay_id: "bay-2",
              created: null,
              last_active: null,
              banned: false,
              email_address_verified: true,
            },
          ],
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const { searchClusterAccountsByVerifiedEmailDomainsDirect } =
      await import("./cluster-directory");
    await expect(
      searchClusterAccountsByVerifiedEmailDomainsDirect({
        query: "Ada",
        verified_email_domains: ["EXAMPLE.EDU"],
        limit: 10,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: "11111111-1111-4111-8111-111111111111",
        email_address: "ada@example.edu",
      }),
    ]);

    const [sql, params] = queryMock.mock.calls.find(([sql]) =>
      sql.includes("WITH candidates AS"),
    );
    expect(sql).toContain("email_address_verified ? email_address");
    expect(sql).toContain("NOT IN ('null'::jsonb, 'false'::jsonb)");
    expect(sql).toContain("email_address_verified IS TRUE");
    expect(sql).toContain(
      "lower(split_part(email_address, '@', 2))=ANY($1::TEXT[])",
    );
    expect(sql).toMatch(
      /COALESCE\(\s+NULLIF\(BTRIM\(accounts\.home_bay_id\), ''\),\s+\$3::TEXT\s+\) = \$3::TEXT/,
    );
    expect(sql).toContain("LIMIT $4::INTEGER");
    expect(params).toEqual([["example.edu"], "%ada%", "bay-0", 10]);
  });

  it("does not add is_admin to non-admin cluster searches", async () => {
    const { searchClusterAccountsDirect } = await import("./cluster-directory");
    const [account] = await searchClusterAccountsDirect({
      query: "qa",
      admin: false,
    });

    expect(account).toMatchObject({
      account_id: "11111111-1111-4111-8111-111111111111",
      home_bay_id: "bay-2",
    });
    expect(account.is_admin).toBeUndefined();
    expect(account.membership_class).toBeUndefined();
    expect(getAdminAccountMembershipStatusMapMock).not.toHaveBeenCalled();
  });

  it("upserts email address reservations through the directory", async () => {
    const { updateClusterAccountEmailAddressDirect } =
      await import("./cluster-directory");
    const account = await updateClusterAccountEmailAddressDirect({
      account_id: "11111111-1111-4111-8111-111111111111",
      email_address: "NEW@example.com",
    });

    expect(account.email_address).toBe("new@example.com");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("ON CONFLICT (account_id) DO UPDATE"),
      [
        "11111111-1111-4111-8111-111111111111",
        "new@example.com",
        "QA Directory",
        null,
        null,
        "bay-2",
      ],
    );
  });

  it("uses provider-specific matching when finding equivalent banned accounts", async () => {
    const { getClusterBanEquivalentEmailAccountsDirect } =
      await import("./cluster-directory");

    await getClusterBanEquivalentEmailAccountsDirect({
      email_address: "Co.Dex+abuse@googlemail.com",
    });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("$1"), [
      "codex",
      ["gmail.com", "googlemail.com"],
      1000,
      "bay-0",
    ]);

    await getClusterBanEquivalentEmailAccountsDirect({
      email_address: "co.dex+abuse@outlook.com",
    });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("$1"), [
      "co.dex",
      ["outlook.com"],
      1000,
      "bay-0",
    ]);

    await getClusterBanEquivalentEmailAccountsDirect({
      email_address: "codex-abuse@yahoo.com",
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("position('-'"),
      ["codex", ["yahoo.com"], 1000, "bay-0"],
    );
  });

  it("touches directory account activity without scanning accounts", async () => {
    const { touchClusterAccountDirectoryEntryDirect } =
      await import("./cluster-directory");

    await touchClusterAccountDirectoryEntryDirect(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("SET last_active=NOW()"),
      ["11111111-1111-4111-8111-111111111111"],
    );
  });

  it("deletes stale local directory rows by email", async () => {
    const { deleteStaleLocalClusterAccountDirectoryEntryByEmail } =
      await import("./cluster-directory");

    await deleteStaleLocalClusterAccountDirectoryEntryByEmail(
      "STALE@example.com",
    );

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM cluster_account_directory"),
      ["stale@example.com", "bay-0"],
    );
  });
});

import { getHubApiPrincipalPolicy, transformArgs } from "./index";

const METHODS = ["create", "consume", "revoke", "get", "list"];

test.each(METHODS)(
  "releaseApprovals.%s requires a human account and binds its actor",
  async (method) => {
    const name = `releaseApprovals.${method}`;
    expect(getHubApiPrincipalPolicy(name)).toBe("account");
    const [opts] = await transformArgs({
      name,
      args: [{ account_id: "forged", approval_id: "a" }],
      account_id: "actual",
    });
    expect(opts).toMatchObject({ account_id: "actual", approval_id: "a" });
    for (const principal of [
      {},
      { project_id: "project" },
      { host_id: "host" },
      { account_id: "agent", auth_actor: "agent" as const },
    ]) {
      await expect(
        transformArgs({ name, args: [{}], ...principal }),
      ).rejects.toThrow();
    }
  },
);

test.each(["create", "revoke"])(
  "releaseApprovals.%s binds only the caller's own session",
  async (method) => {
    const name = `releaseApprovals.${method}`;
    // a caller can never nominate a session, with or without its own
    for (const auth_session_hash of ["bound", null]) {
      await expect(
        transformArgs({
          name,
          account_id: "actual",
          auth_session_hash,
          args: [{ session_hash: "forged" }],
        }),
      ).rejects.toThrow("caller's own authenticated session");
    }
    const [own] = await transformArgs({
      name,
      account_id: "actual",
      auth_session_hash: "bound",
      args: [{}],
    });
    expect(own.session_hash).toBe("bound");
    // an API key has no session, so fresh auth will refuse it
    const [key] = await transformArgs({
      name,
      account_id: "actual",
      auth_session_hash: null,
      args: [{}],
    });
    expect(key.session_hash).toBeNull();
  },
);

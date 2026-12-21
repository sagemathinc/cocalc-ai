import { getHubApiPrincipalPolicy, transformArgs } from "./index";

test.each(["create", "get", "list", "approve", "appendEvent"])(
  "releases.%s requires a human account and binds its actor",
  async (method) => {
    const name = `releases.${method}`;
    expect(getHubApiPrincipalPolicy(name)).toBe("account");
    const [opts] = await transformArgs({
      name,
      args: [{ account_id: "forged", number: 1 }],
      account_id: "actual",
    });
    expect(opts).toMatchObject({ account_id: "actual", number: 1 });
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

test("releases.approve binds only the caller's own session", async () => {
  const name = "releases.approve";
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
  const [key] = await transformArgs({
    name,
    account_id: "actual",
    auth_session_hash: null,
    args: [{}],
  });
  expect(key.session_hash).toBeNull();
});

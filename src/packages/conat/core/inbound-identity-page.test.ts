/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { ConatServer, init } from "./server";

describe("inbound admission identity of a Sagebrush page", () => {
  afterAll(async () => {
    await ConatServer.closeAllForTests();
  });

  it("is its account's: pages of different accounts have their own budgets", () => {
    const server = init({ port: 0 }) as any;
    const keyOf = (user: object) => {
      server.stats["s"] = { user };
      return server.inboundIdentityKey({ id: "s" });
    };
    const page = (account: string) => ({
      auth_actor: "page",
      page_account_id: account,
      page_project_id: "p",
    });
    expect(keyOf(page("a1"))).toBe("account:a1");
    expect(keyOf(page("a2"))).toBe("account:a2");
    // the same budget as the account's own sockets
    expect(keyOf({ account_id: "a1" })).toBe("account:a1");
    // not a page: no page_account_id attribution
    expect(keyOf({ page_account_id: "a1" })).toBe("anonymous");
  });
});

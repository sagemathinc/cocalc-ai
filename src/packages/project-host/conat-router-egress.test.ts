/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { __test__ } from "./conat-router-egress";

describe("project-host conat router managed egress", () => {
  it("aggregates outbound-byte deltas by authenticated browser account", () => {
    expect(
      __test__.summarizeManagedConatEgressDeltas({
        previous: {
          socketA: {
            user: { account_id: "account-1" },
            browser_id: "browser-a",
            send: { messages: 1, bytes: 100 },
            recv: { messages: 1, bytes: 500 },
            egress: { messages: 1, bytes: 1000 },
            subs: 1,
          },
        },
        current: {
          socketA: {
            user: { account_id: "account-1" },
            browser_id: "browser-a",
            send: { messages: 2, bytes: 250 },
            recv: { messages: 2, bytes: 750 },
            egress: { messages: 2, bytes: 1250 },
            subs: 1,
          },
          socketB: {
            user: { account_id: "account-1" },
            browser_id: "browser-b",
            send: { messages: 1, bytes: 5 },
            recv: { messages: 1, bytes: 200 },
            egress: { messages: 1, bytes: 55 },
            subs: 1,
          },
          socketC: {
            user: { account_id: "account-2" },
            browser_id: "browser-c",
            send: { messages: 1, bytes: 7 },
            recv: { messages: 1, bytes: 80 },
            egress: { messages: 1, bytes: 70 },
            subs: 1,
          },
          socketD: {
            user: { hub_id: "system" },
            browser_id: "browser-d",
            send: { messages: 1, bytes: 999 },
            recv: { messages: 1, bytes: 999 },
            egress: { messages: 1, bytes: 999 },
            subs: 1,
          },
          socketE: {
            user: { account_id: "account-3" },
            send: { messages: 1, bytes: 999 },
            recv: { messages: 1, bytes: 999 },
            egress: { messages: 1, bytes: 999 },
            subs: 1,
          },
        },
      }),
    ).toEqual([
      {
        account_id: "account-1",
        bytes: 305,
        socket_ids: ["socketA", "socketB"],
        browser_ids: ["browser-a", "browser-b"],
      },
      {
        account_id: "account-2",
        bytes: 70,
        socket_ids: ["socketC"],
        browser_ids: ["browser-c"],
      },
      {
        account_id: "account-3",
        bytes: 999,
        socket_ids: ["socketE"],
        browser_ids: [],
      },
    ]);
  });

  it("treats a counter reset as a fresh delta", () => {
    expect(
      __test__.summarizeManagedConatEgressDeltas({
        previous: {
          socketA: {
            user: { account_id: "account-1" },
            browser_id: "browser-a",
            send: { messages: 5, bytes: 500 },
            recv: { messages: 5, bytes: 500 },
            egress: { messages: 5, bytes: 5000 },
            subs: 1,
          },
        },
        current: {
          socketA: {
            user: { account_id: "account-1" },
            browser_id: "browser-a",
            send: { messages: 1, bytes: 40 },
            recv: { messages: 1, bytes: 40 },
            egress: { messages: 1, bytes: 40 },
            subs: 1,
          },
        },
      }),
    ).toEqual([
      {
        account_id: "account-1",
        bytes: 40,
        socket_ids: ["socketA"],
        browser_ids: ["browser-a"],
      },
    ]);
  });

  it("formats the interactive session block message", () => {
    expect(
      __test__.buildBlockedMessage({
        blocked_by: "7d",
        managed_egress_5h_bytes: 373_000_000,
        managed_egress_7d_bytes: 500_000_000,
        egress_5h_bytes: 200_000_000,
        egress_7d_bytes: 1_000_000_000,
        managed_egress_categories_5h_bytes: {
          "interactive-conat": 373_000_000,
        },
        managed_egress_categories_7d_bytes: {
          "interactive-conat": 500_000_000,
        },
      }),
    ).toContain("Limit triggered by the 7-day network usage window.");
  });

  it("meters, limits and disconnects a Sagebrush page's socket with its account", () => {
    const page = (account: string) => ({
      auth_actor: "page",
      page_account_id: account,
      page_project_id: "project-1",
    });
    const stats = (user: object, bytes: number) => ({
      user,
      send: { messages: 1, bytes: 1 },
      recv: { messages: 1, bytes: 1 },
      egress: { messages: 1, bytes },
      subs: 0,
    });
    const current = {
      pageA: stats(page("account-1"), 400),
      tabA: stats({ account_id: "account-1" }, 100),
      pageB: stats(page("account-2"), 50),
    } as any;
    expect(
      __test__.summarizeManagedConatEgressDeltas({ previous: {}, current }),
    ).toEqual([
      expect.objectContaining({
        account_id: "account-1",
        bytes: 500,
        socket_ids: ["pageA", "tabA"],
      }),
      expect.objectContaining({
        account_id: "account-2",
        bytes: 50,
        socket_ids: ["pageB"],
      }),
    ]);
    const byAccount = __test__.summarizeActiveSocketsByAccount(current);
    expect(byAccount.get("account-1")).toEqual(["pageA", "tabA"]);
    expect(byAccount.get("account-2")).toEqual(["pageB"]);
  });
});

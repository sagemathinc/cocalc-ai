/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import {
  billingAuthorityAccountIds,
  billingAuthorityActorAccountId,
} from "./protocol";

const ACTOR = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";

describe("billing authority account attribution", () => {
  it("indexes the payer of an independent funding approval", () => {
    expect(
      billingAuthorityAccountIds({
        kind: "account-local",
        operation: "apply-funding-approval",
        actor_account_id: ACTOR,
        input: { payer_account_id: TARGET },
      }),
    ).toEqual([TARGET, ACTOR]);
  });
  it("indexes both actor and target for cross-account HTTP commands", () => {
    const command = {
      kind: "http" as const,
      operation: "cancel-payment-intent" as const,
      actor_account_id: ACTOR,
      input: {
        target_account_id: TARGET,
        id: "pi_1",
      },
    };
    expect(billingAuthorityActorAccountId(command)).toBe(ACTOR);
    expect(billingAuthorityAccountIds(command)).toEqual([TARGET, ACTOR]);
  });

  it("does not govern a site-license request by the package owner", () => {
    const call = (name: string) => ({
      kind: "hub-api" as const,
      call: {
        name,
        args: [
          { account_id: ACTOR, owner_account_id: TARGET, package_id: "p" },
        ],
      },
    });
    // the requester only: the package owner's billing state isn't theirs
    expect(
      billingAuthorityAccountIds(
        call("purchases.requestSiteLicensePool") as any,
      ),
    ).toEqual([ACTOR]);
    // other calls still govern an owner they act for
    expect(
      billingAuthorityAccountIds(
        call("purchases.updateMembershipPackage") as any,
      ),
    ).toEqual([TARGET, ACTOR]);
  });

  it("does not trust business metadata as actor or account identity", () => {
    const command = {
      kind: "http" as const,
      operation: "create-payment-intent" as const,
      input: {
        account_id: TARGET,
        metadata: {
          admin_account_id: ACTOR,
          actor_account_id: ACTOR,
          user_account_id: ACTOR,
        },
      },
    };
    expect(billingAuthorityActorAccountId(command)).toBeUndefined();
    expect(billingAuthorityAccountIds(command)).toEqual([TARGET]);
  });

  it("finds account metadata nested in modern Stripe invoices", () => {
    expect(
      billingAuthorityAccountIds({
        kind: "stripe-webhook",
        event: {
          id: "evt_1",
          data: {
            object: {
              parent: {
                invoice_details: { metadata: { account_id: TARGET } },
              },
            },
          },
        },
      }),
    ).toEqual([TARGET]);
  });
});

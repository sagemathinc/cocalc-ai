/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { isComputeFundingRefusal } from "@cocalc/util/compute-funding";
import { payerApi } from "./vm-funding";

const mockExecute = jest.fn();
jest.mock("@cocalc/server/purchases/billing-authority/client", () => ({
  executeBillingAuthorityCommand: (...args: any[]) => mockExecute(...args),
}));
jest.mock("@cocalc/server/purchases/billing-authority/config", () => ({
  isBillingAuthorityEnabled: () => true,
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  ...jest.requireActual("@cocalc/server/cluster-config"),
  getConfiguredClusterRole: () => "attached",
}));

const check = async (code: unknown, status: unknown) => {
  mockExecute.mockRejectedValue(
    Object.assign(new Error("no"), { code, status }),
  );
  return await (await payerApi("payer"))
    .checkComputeVmFunding({ account_id: "payer", binding: {} as any })
    .then(
      () => undefined,
      (err) => err,
    );
};

describe("a check of the payer through the billing authority", () => {
  it("is refused if the account's billing is restricted", async () => {
    const err = await check(423, 423);
    expect(err).toMatchObject({ code: "funding_unavailable" });
    expect(isComputeFundingRefusal(err)).toBe(true);
  });

  it("keeps the code of a refusal by the check itself", async () => {
    const err = await check("funding_conflict", 400);
    expect(isComputeFundingRefusal(err)).toBe(true);
    expect(err.message).toBe("no");
  });

  it.each([
    [400, 400],
    [408, 408],
    [409, 409],
    [413, 413],
    [503, 503],
    ["billing_authority_outcome_uncertain", 504],
  ])("any other error (%s) is no refusal", async (code, status) => {
    const err = await check(code, status);
    expect(err).toMatchObject({ code, status });
    expect(isComputeFundingRefusal(err)).toBe(false);
  });
});

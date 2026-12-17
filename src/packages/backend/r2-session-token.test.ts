/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { signR2Request } from "./r2";

describe("signing with a temporary R2 credential", () => {
  const auth = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    accessKey: "AKID",
    secretKey: "secret",
    bucket: "b",
  };

  test("the session token is sent and signed", () => {
    const signed = signR2Request({
      auth: { ...auth, sessionToken: "token-123" },
      method: "DELETE",
      key: "vols/x/HEAD",
      payloadSha256: "UNSIGNED-PAYLOAD",
    });
    expect(signed.headers["x-amz-security-token"]).toBe("token-123");
    expect(signed.headers.authorization).toMatch(
      /SignedHeaders=[^,]*x-amz-security-token/,
    );
  });

  test("without one, no token header", () => {
    const signed = signR2Request({
      auth,
      method: "GET",
      payloadSha256: "UNSIGNED-PAYLOAD",
    });
    expect(signed.headers["x-amz-security-token"]).toBeUndefined();
  });
});

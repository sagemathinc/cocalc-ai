/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomBytes } from "node:crypto";
import { MAX_PAYLOAD } from "@cocalc/conat/core/constants";
import { encryptProjectSecretValue } from "@cocalc/util/project-secrets";
import {
  PROJECT_SECRET_NAME_MAX_LENGTH,
  PROJECT_SECRET_VALUE_MAX_BYTES,
  PROJECT_SECRETS_MAX_COUNT,
} from "@cocalc/util/project-secrets-constants";

describe("project secret limits", () => {
  it("allows 50 secrets per project", () => {
    expect(PROJECT_SECRETS_MAX_COUNT).toBe(50);
  });

  it("keeps a full project's secrets well inside one conat message", () => {
    // All of a project's secrets travel in one message: the host's runtime
    // cache (getProjectSecretsRuntimeCache: base64 ciphertext, about 4/3 of
    // the value) and the inter-bay copy export (plaintext, smaller). Measure
    // the encoded worst case, not the raw values, and keep it under 60% of
    // MAX_PAYLOAD to leave room for the rest of the message.
    const key = randomBytes(32);
    const project_id = "00000000-0000-4000-8000-000000000001";
    const name = "A".repeat(PROJECT_SECRET_NAME_MAX_LENGTH);
    const value = "x".repeat(PROJECT_SECRET_VALUE_MAX_BYTES);
    const entry = {
      name,
      encrypted_value: encryptProjectSecretValue({
        project_id,
        name,
        value,
        key,
      }),
      value_bytes: PROJECT_SECRET_VALUE_MAX_BYTES,
      updated_at: new Date().toISOString(),
    };
    const cache = {
      key_base64: key.toString("base64"),
      generation: Number.MAX_SAFE_INTEGER,
      entries: Array.from({ length: PROJECT_SECRETS_MAX_COUNT }, () => entry),
    };
    const encoded = Buffer.byteLength(JSON.stringify(cache));
    const plaintextCopy = Buffer.byteLength(
      JSON.stringify(
        Array.from({ length: PROJECT_SECRETS_MAX_COUNT }, () => ({
          name,
          value,
        })),
      ),
    );
    expect(encoded).toBeLessThan(MAX_PAYLOAD * 0.6);
    expect(plaintextCopy).toBeLessThan(encoded);
  });
});

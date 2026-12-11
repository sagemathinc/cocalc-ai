/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomBytes } from "node:crypto";
import { DataEncoding, encode } from "@cocalc/conat/core/codec";
import { MAX_PAYLOAD } from "@cocalc/conat/core/constants";
import { encryptProjectSecretValue } from "@cocalc/util/project-secrets";
import {
  PROJECT_SECRET_NAME_MAX_LENGTH,
  PROJECT_SECRET_VALUE_MAX_BYTES,
  PROJECT_SECRETS_MAX_COUNT,
} from "@cocalc/util/project-secrets-constants";

// Every production path ships all of a project's secrets in ONE conat
// message, MsgPack-encoded (conat's default; none of these paths uses the
// JSON codec):
// - the host runtime cache (getProjectSecretsRuntimeCache, sent with host
//   control/start): AES-GCM envelopes with base64 ciphertext, about 4/3 of
//   each value;
// - the inter-bay copy export (exportProjectSecretsForCopy): plaintext;
// - getProjectSecretsForRuntime: plaintext name -> value map.
// The worst case (all secrets at maximum name and value length) must stay
// under 60% of MAX_PAYLOAD (8,000,000 bytes), leaving room for the rest of the
// message. At 50 the runtime cache is about 4.4 MB: above the 4 MiB typed
// service fast-RPC budget, so that rare worst case uses conat's request
// transport fallback (conat/service/typed.ts); realistic secrets are far
// smaller and stay on the fast path.
const LIMIT = MAX_PAYLOAD * 0.6;
const msgpackBytes = (mesg: unknown) =>
  encode({ encoding: DataEncoding.MsgPack, mesg }).length;

const project_id = "00000000-0000-4000-8000-000000000001";
const key = randomBytes(32);
// 64 KiB of UTF-8 bytes (MsgPack strings are their UTF-8 bytes).
const value = "x".repeat(PROJECT_SECRET_VALUE_MAX_BYTES);
const names = Array.from({ length: PROJECT_SECRETS_MAX_COUNT }, (_, i) =>
  `S${i}`.padEnd(PROJECT_SECRET_NAME_MAX_LENGTH, "_"),
);

describe("project secret limits", () => {
  it("allows 50 secrets per project", () => {
    expect(PROJECT_SECRETS_MAX_COUNT).toBe(50);
  });

  it("keeps the worst-case host runtime cache inside one conat message", () => {
    const cache = {
      key_base64: key.toString("base64"),
      generation: Number.MAX_SAFE_INTEGER,
      entries: names.map((name) => ({
        name,
        encrypted_value: encryptProjectSecretValue({
          project_id,
          name,
          value,
          key,
        }),
        value_bytes: PROJECT_SECRET_VALUE_MAX_BYTES,
        updated_at: new Date(),
      })),
    };
    const bytes = msgpackBytes(cache);
    expect(bytes).toBeGreaterThan(PROJECT_SECRETS_MAX_COUNT * 87_384);
    expect(bytes).toBeLessThan(LIMIT);
  });

  it("keeps the worst-case plaintext copy and runtime maps inside one message", () => {
    const secrets = Object.fromEntries(names.map((name) => [name, value]));
    expect(msgpackBytes({ missing: [], secrets })).toBeLessThan(LIMIT);
    expect(msgpackBytes(secrets)).toBeLessThan(LIMIT);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomBytes } from "node:crypto";
import { DataEncoding, encode } from "@cocalc/conat/core/codec";
import { MAX_FAST_RPC_TYPED_SERVICE_BYTES } from "@cocalc/conat/service/typed";
import { encryptProjectSecretValue } from "@cocalc/util/project-secrets";
import {
  PROJECT_SECRET_NAME_MAX_LENGTH,
  PROJECT_SECRET_VALUE_MAX_BYTES,
  PROJECT_SECRETS_MAX_COUNT,
} from "@cocalc/util/project-secrets-constants";

// Every production path ships all of a project's secrets in ONE conat
// message, MsgPack-encoded (none of these paths uses the JSON codec):
// - the host runtime cache (getProjectSecretsRuntimeCache), sent hub -> host
//   in typed-service requests (start, runtime sync): AES-GCM envelopes with
//   base64 ciphertext, about 4/3 of each value;
// - the inter-bay copy export (exportProjectSecretsForCopy): plaintext;
// - getProjectSecretsForRuntime: plaintext name -> value map.
// The limit is chosen so the worst case (every secret at maximum name and
// value length) stays on the 4 MiB typed-service fast-RPC path.
const msgpackBytes = (mesg: unknown) =>
  encode({ encoding: DataEncoding.MsgPack, mesg }).length;

const project_id = "00000000-0000-4000-8000-000000000001";
const key = randomBytes(32);
// 64 KiB of UTF-8 bytes (MsgPack strings are their UTF-8 bytes).
const value = "x".repeat(PROJECT_SECRET_VALUE_MAX_BYTES);
const namesFor = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    `S${i}`.padEnd(PROJECT_SECRET_NAME_MAX_LENGTH, "_"),
  );

function runtimeCacheBytes(count: number): number {
  return msgpackBytes({
    key_base64: key.toString("base64"),
    generation: Number.MAX_SAFE_INTEGER,
    entries: namesFor(count).map((name) => ({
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
  });
}

describe("project secret limits", () => {
  it("allows 45 secrets per project", () => {
    expect(PROJECT_SECRETS_MAX_COUNT).toBe(45);
  });

  it("keeps the worst-case host runtime cache on the fast-RPC path", () => {
    const bytes = runtimeCacheBytes(PROJECT_SECRETS_MAX_COUNT);
    // base64 floor: the measurement can't be of raw values
    expect(bytes).toBeGreaterThan(PROJECT_SECRETS_MAX_COUNT * 87_384);
    // at least 200 KB left for the rest of the start message
    expect(bytes).toBeLessThan(MAX_FAST_RPC_TYPED_SERVICE_BYTES - 200_000);
  });

  it("would not fit at 48 (negative control for the bound)", () => {
    expect(runtimeCacheBytes(48)).toBeGreaterThan(
      MAX_FAST_RPC_TYPED_SERVICE_BYTES,
    );
  });

  it("keeps the worst-case plaintext copy and runtime maps on the fast path", () => {
    const secrets = Object.fromEntries(
      namesFor(PROJECT_SECRETS_MAX_COUNT).map((name) => [name, value]),
    );
    expect(msgpackBytes({ missing: [], secrets })).toBeLessThan(
      MAX_FAST_RPC_TYPED_SERVICE_BYTES - 200_000,
    );
    expect(msgpackBytes(secrets)).toBeLessThan(
      MAX_FAST_RPC_TYPED_SERVICE_BYTES - 200_000,
    );
  });
});

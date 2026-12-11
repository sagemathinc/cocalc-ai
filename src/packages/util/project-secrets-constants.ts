/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export const PROJECT_SECRETS_MOUNT_PATH = "/run/secrets/cocalc";
export const PROJECT_SECRETS_ENV = "COCALC_SECRETS";
export const PROJECT_SECRETS_SSH_PRIVATE_KEY_NAME = "SSH_PRIVATE_KEY";
export const PROJECT_SECRETS_SSH_PRIVATE_KEY_PATH = ".ssh/id_ed25519";
export const PROJECT_SECRETS_SSH_PUBLIC_KEY_PATH = ".ssh/id_ed25519.pub";
export const PROJECT_SECRETS_PURPOSE = "project-secrets:v1";
export const PROJECT_SECRETS_KEY_ID = "site-master-key-v1";
// All of a project's secrets ship in one MsgPack conat message (the host
// runtime cache carries base64 ciphertext, about 4/3 of each value). At 50
// full 64 KiB secrets that is about 4.4 MB: under 60% of MAX_PAYLOAD
// (8,000,000 bytes), over the 4 MiB fast-RPC budget (conat falls back to its
// request transport). project-secrets-limits.test.ts measures each shape;
// 100 would fail it.
export const PROJECT_SECRETS_MAX_COUNT = 50;
export const PROJECT_SECRET_NAME_MAX_LENGTH = 128;
export const PROJECT_SECRET_VALUE_MAX_BYTES = 64 * 1024;

export const PROJECT_ENV_MAX_COUNT = 50;
export const PROJECT_ENV_KEY_MAX_LENGTH = 128;
export const PROJECT_ENV_VALUE_MAX_BYTES = 16 * 1024;
export const PROJECT_ENV_TOTAL_MAX_BYTES = 128 * 1024;

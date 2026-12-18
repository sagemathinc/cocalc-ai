/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The bay's own cloud /home keys (compute_cloud_home_keys), generated once
// and stored encrypted with the site keyring; never given to a VM.
// - "retention": SBCLOUD_HUB_KEY_FILE of the hub's retention runs. sb-cloud
//   signs the tombstones it writes with it, so a tombstone a VM adds (the
//   forgotten list is VM-writable) can't drive an early drop.

import { randomBytes } from "node:crypto";
import getPool from "@cocalc/database/pool";
import {
  decryptSecretStorageValue,
  encryptSecretStorageValue,
} from "@cocalc/database/settings/secret-settings";
import { isEncryptedSecretSettingValue } from "@cocalc/util/secret-settings-crypto";

export type CloudHomeKeyName = "retention";

/** Must match scanComputeCloudHomeKeys in
 * database/settings/master-key-migration.ts. */
export function cloudHomeKeyAad(name: CloudHomeKeyName): string {
  return `compute-cloud-home-key:${name}`;
}

async function readKey(name: CloudHomeKeyName): Promise<string | undefined> {
  const { rows } = await getPool().query(
    "SELECT key_encrypted FROM compute_cloud_home_keys WHERE name=$1",
    [name],
  );
  return rows[0]?.key_encrypted ?? undefined;
}

/** The key (43 base64url characters: 32 random bytes), created on first
 * use. A concurrent first use keeps whichever key was stored first. */
export async function ensureCloudHomeKey(
  name: CloudHomeKeyName,
): Promise<string> {
  let stored = await readKey(name);
  if (!stored) {
    const encrypted = await encryptSecretStorageValue(
      cloudHomeKeyAad(name),
      randomBytes(32).toString("base64url"),
    );
    await getPool().query(
      `INSERT INTO compute_cloud_home_keys (name, key_encrypted, created_at)
       VALUES ($1, $2, NOW()) ON CONFLICT (name) DO NOTHING`,
      [name, encrypted],
    );
    stored = await readKey(name);
  }
  if (!stored || !isEncryptedSecretSettingValue(stored)) {
    throw new Error(`the cloud /home ${name} key is not stored encrypted`);
  }
  const { value } = await decryptSecretStorageValue(
    cloudHomeKeyAad(name),
    stored,
  );
  if (value.length < 32) {
    throw new Error(`the cloud /home ${name} key is too short`);
  }
  return value;
}

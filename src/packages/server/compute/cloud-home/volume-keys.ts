/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What opens a cloud /home volume: its password (a random one, stored only
// encrypted with the site keyring) and the id of the key file it opens (not a
// secret, only saves time: see sbCloudKeyFileEnv).

import { randomBytes } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  decryptSecretStorageValue,
  encryptSecretStorageValue,
} from "@cocalc/database/settings/secret-settings";
import { isEncryptedSecretSettingValue } from "@cocalc/util/secret-settings-crypto";
import { sbCloudKeyFile, type SbCloudStdout } from "./sb-cloud";
import { requireCloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:volume-keys");

interface PasswordRow {
  id: string;
  role: string;
  owning_bay_id: string;
}

/** The AAD binding a password to its row: a ciphertext copied to another
 * row (or bay) doesn't decrypt. So moving a volume to another bay must
 * decrypt the password with the old owning_bay_id and encrypt it again with
 * the new one, or the volume can't be opened there. Must match the master-key
 * migration scanner in @cocalc/database/settings/master-key-migration. */
export function cloudVolumePasswordAad(v: PasswordRow): string {
  const role = requireCloudVolumeRole(v.role);
  return `sb-cloud-volume:v1:${v.id}:${role}:${v.owning_bay_id}`;
}

/** A new random password for a new volume, encrypted for its row's
 * password_encrypted. */
export async function newCloudVolumePassword(v: PasswordRow): Promise<string> {
  return await encryptSecretStorageValue(
    cloudVolumePasswordAad(v),
    randomBytes(32).toString("base64url"),
  );
}

/** The password in a row's password_encrypted, for the caller to pass on
 * stdin only. Throws if there is none (NULL once the volume is being
 * deleted) or if it isn't encrypted. */
export async function decryptCloudVolumePassword(
  v: PasswordRow,
  password_encrypted: string | null | undefined,
): Promise<string> {
  if (
    !password_encrypted ||
    !isEncryptedSecretSettingValue(password_encrypted)
  ) {
    throw new Error(
      `cloud volume ${v.id.slice(0, 8)} has no encrypted password`,
    );
  }
  const { value } = await decryptSecretStorageValue(
    cloudVolumePasswordAad(v),
    password_encrypted,
  );
  if (!value) throw new Error("cloud volume password is empty");
  return value;
}

/** What of a volume's row opens it (the password stays in the database). */
export interface CloudVolumeKeys extends PasswordRow {
  key_file: string | null;
}

/** The volume's password, read and decrypted for one run. */
export async function getCloudVolumePassword(v: PasswordRow): Promise<string> {
  const { rows } = await getPool().query(
    "SELECT password_encrypted FROM compute_cloud_volumes WHERE id=$1",
    [v.id],
  );
  return await decryptCloudVolumePassword(v, rows[0]?.password_encrypted);
}

/** After every sb-cloud command on a volume, whatever its outcome: store the
 * key file it reports if that isn't the one known. Returns the key file for
 * the next command. Never throws: not storing it only makes a later open
 * slower.
 * Stored only once the hub has recorded a HEAD: from then on it is one more
 * sign that the volume was saved (volume-start.ts), which one learned while
 * the repository is being created must not be. Until then there is hardly more
 * than one key file to try.
 * Not fenced by the work lease: only a hint, right or wrong for any server. */
export async function learnCloudVolumeKeyFile(
  volume: { id: string; key_file: string | null },
  result: SbCloudStdout,
): Promise<string | null> {
  const reported = sbCloudKeyFile(result);
  if (!reported || reported === volume.key_file) return volume.key_file;
  try {
    await getPool().query(
      `UPDATE compute_cloud_volumes SET key_file=$2, updated_at=NOW()
        WHERE id=$1 AND key_file IS DISTINCT FROM $2
          AND head_generation IS NOT NULL`,
      [volume.id, reported],
    );
  } catch (err) {
    logger.warn("cloud /home: could not store a volume's key file id", {
      volume_id: volume.id,
      err: `${(err as Error)?.message ?? err}`.slice(0, 300),
    });
  }
  return reported;
}

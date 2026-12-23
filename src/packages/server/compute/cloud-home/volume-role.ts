/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** What a cloud /home volume holds: always the VM user's whole home. A folder
 * inside it with a volume of its own would be saved twice, once with /home.
 * The column stays, because the encryption of the volume's password binds it
 * (cloudVolumePasswordAad). */
export type CloudVolumeRole = "home";

/** For a role from a row or an argument: any other is refused. */
export function requireCloudVolumeRole(role: string): CloudVolumeRole {
  if (role !== "home") throw new Error("unsupported cloud volume role");
  return role;
}

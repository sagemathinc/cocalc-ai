/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a VM's owner is told about its cloud /home without asking.

export const CLOUD_HOME_NOTICES = [
  /** saves of the running VM fail, or none is made */
  "save-fails",
  /** its final save fails, so it isn't stopped yet */
  "stop-waits",
  /** the next stop that day while nobody pays may be without any try to save it */
  "no-last-save",
  /** it was stopped without that save, and changes are lost */
  "changes-lost",
  /** its next start would need a larger disk */
  "larger-disk",
] as const;

export type CloudHomeNoticeKind = (typeof CLOUD_HOME_NOTICES)[number];

/** From the VM's bay to its owner's home bay: not a public API. */
export interface CloudHomeNotice {
  id: string;
  account_id: string;
  vm_id: string;
  /** as it is now, or was when the VM was deleted; it can be empty */
  vm_name: string;
  kind: CloudHomeNoticeKind;
  /** null: nothing was ever saved. For changes-lost: as it was then */
  last_good_save_at: string | null;
  /** what the VM's page says about it too */
  why: string | null;
  /** who has to do something before a save is worth another try */
  waits_for: "owner" | "operator" | null;
  /** nobody pays for the VM now */
  unpaid: boolean;
  /** for changes-lost: when the VM was stopped, whether because nobody paid, and whether
   * its final save was tried in that stop. `gone`: it wasn't stopped, its server was
   * lost at the provider, and `at` is when CoCalc noticed that. */
  lost: { at: string; unpaid: boolean; tried: boolean; gone?: boolean } | null;
  /** for larger-disk */
  sizes: {
    home_bytes: number;
    needed_bytes: number;
    room_bytes: number;
  } | null;
}

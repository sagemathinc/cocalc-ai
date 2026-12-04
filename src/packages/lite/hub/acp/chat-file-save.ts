/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Write a chat's live document to its .chat file when an agent turn reaches a
// terminal state.  The turn writer only commits and saves to the live sync
// stream; without this, the file on disk keeps whatever the last user send or
// browser close wrote, so anything that reads the file itself (a terminal,
// git, a download, a file-level backup, another agent) sees an older chat.
//
// Saving to disk is best effort: a failure is logged and never fails the
// turn, and a slow filesystem cannot hold terminal finalization for longer
// than the timeout.

import getLogger from "@cocalc/backend/logger";

const logger = getLogger("lite:hub:acp:chat-file-save");

export const CHAT_FILE_SAVE_TIMEOUT_MS = 30_000;

export interface ChatFileSaveTarget {
  save_to_disk?: () => Promise<void>;
  has_unsaved_changes?: () => boolean | undefined;
}

export type ChatFileSaveResult = "saved" | "unchanged" | "skipped" | "failed";

export async function saveChatFileToDiskBestEffort({
  syncdb,
  reason,
  project_id,
  path,
  onlyIfUnsaved = false,
  timeoutMs = CHAT_FILE_SAVE_TIMEOUT_MS,
}: {
  syncdb: ChatFileSaveTarget | null | undefined;
  reason: string;
  project_id?: string;
  path?: string;
  // Skip the write when the document reports that the file already holds
  // the current value.  Only used where a terminal save normally ran first.
  onlyIfUnsaved?: boolean;
  timeoutMs?: number;
}): Promise<ChatFileSaveResult> {
  if (syncdb == null || typeof syncdb.save_to_disk !== "function") {
    return "skipped";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (onlyIfUnsaved && syncdb.has_unsaved_changes?.() === false) {
      return "unchanged";
    }
    await Promise.race([
      syncdb.save_to_disk(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `chat file save to disk timed out after ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    return "saved";
  } catch (err) {
    logger.warn("chat file save to disk failed; the turn is not affected", {
      reason,
      project_id,
      path,
      err: `${err}`,
    });
    return "failed";
  } finally {
    if (timer != null) {
      clearTimeout(timer);
    }
  }
}

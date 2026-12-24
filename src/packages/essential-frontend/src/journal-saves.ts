/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// The bookkeeping for saves through the edit journal, whose answer can be lost.

import type { EditJournalBatch } from "@cocalc/conat/project/edit-journal";

export interface JournalSave<Request extends EditJournalBatch> {
  request: Request;
  /** The whole document that this save makes, if nobody else changed it. */
  sent: string;
}

/** The save itself is done, but its result can't simply replace the draft. */
export class SaveNeedsReview extends Error {
  constructor(
    message: string,
    /** The draft and the saved version could not be merged. */
    readonly conflict: boolean,
  ) {
    super(message);
    this.name = "SaveNeedsReview";
  }
}

// The service refuses these before it changes anything, each time in the same
// way (see project-host/edit-journal-service.ts). It has no codes for them.
const REFUSALS = [
  /edit journal patch is too large/,
  /notebook is too large for the edit journal/,
  /notebook edit journal paths must end with/,
  /is not a collaborator on project/,
  /(path|journal_id|cell_id) must be /,
  /(sequence|base_sha256) must be /,
];

/** Whether the service definitely answered "no", so that a repetition of the
 * same request is pointless. After anything else, e.g. a time-out, a closed
 * connection or a failed write, the request may have been carried out. */
export function isRefusedSave(err: any): boolean {
  if (err?.code === "ETAG_MISMATCH") return true;
  const message = `${err?.message ?? err}`;
  return REFUSALS.some((pattern) => pattern.test(message));
}

/** Whether a save was refused only because somebody else changed the file
 * after this save had been carried out. */
export function wasSavedBeforeConflict(err: any): boolean {
  return (
    err?.code === "ETAG_MISMATCH" &&
    /changed after the journal commit/.test(`${err?.message ?? ""}`)
  );
}

/**
 * The service carries out each number once, and answers a repeated number with
 * the document as it is. So a request without a definite answer is kept and
 * repeated exactly as it was. A number is never used for another request, since
 * the service would take that for the repetition and ignore its changes.
 */
export class JournalSaves<Request extends EditJournalBatch> {
  private readonly journal_id = crypto.randomUUID();
  private sequence = 0;
  private current?: JournalSave<Request>;

  /** The save that has no definite answer yet. */
  get unconfirmed(): JournalSave<Request> | undefined {
    return this.current;
  }

  nextBatch(): EditJournalBatch {
    return { journal_id: this.journal_id, sequence: this.sequence };
  }

  async send<Response>(
    save: JournalSave<Request>,
    call: (request: Request) => Promise<Response>,
  ): Promise<Response> {
    if (this.current && this.current !== save) {
      throw new Error("the previous save has no definite answer yet");
    }
    this.current = save;
    let response: Response;
    try {
      response = await call(save.request);
    } catch (err) {
      if (isRefusedSave(err)) this.finish();
      throw err;
    }
    this.finish();
    return response;
  }

  /** The draft now has another base, so the old request doesn't matter. */
  abandon(): void {
    if (this.current) this.finish();
  }

  private finish(): void {
    this.current = undefined;
    this.sequence += 1;
  }
}

export const UNCONFIRMED_SAVE =
  "CoCalc doesn't know yet whether the last save arrived. Your text is still here, and the save is tried again.";

export const UNCONFIRMED_MERGE =
  "CoCalc doesn't know yet whether your last save arrived, so this newer version may be your own. Save again before merging.";

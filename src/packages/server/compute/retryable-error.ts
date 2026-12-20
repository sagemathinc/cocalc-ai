/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Work that isn't finished yet and is tried again at `retryAt`: not a
 * failure. Its own module, so provider adapters can throw it without
 * importing the worker. */
export class RetryableComputeWorkError extends Error {
  constructor(
    message: string,
    readonly retryAt: Date,
    /** null: the VM's state and error are left as they are */
    readonly failureState:
      | "provisioning"
      | "recovering"
      | "ready"
      | "stopping"
      | null = "recovering",
    /** a provider state that should end on its own (e.g. a volume still
     * "creating"): retried with backoff, and failed once it has lasted past
     * `deadline_ms` since it was first seen (see boundedPendingRetry) */
    readonly pending?: {
      state: string;
      deadline_ms: number;
      /** the operation that is pending: "create" (create or adopt) or
       * "delete" */
      op: string;
    },
  ) {
    super(message);
    this.name = "RetryableComputeWorkError";
  }
}

/** The provider positively reported a volume that may be this row's (by its
 * name or recorded id) but that can't be used: not free (e.g. "error",
 * "deleting"), a duplicate, the wrong size, another name under the recorded
 * id, or one that couldn't be read again. Not retryable by itself; the
 * worker records it on the row (provider_seen) whatever happens next, and a
 * settlement refuses while it is there. */
export class ProviderVolumeObservedError extends Error {
  constructor(
    message: string,
    readonly observed: { state: string; id?: string; name?: string },
  ) {
    super(message);
    this.name = "ProviderVolumeObservedError";
  }
}

/** A provider's sighting of a volume that couldn't be written to its row
 * yet. Retried, never failed: the worker carries the sighting in the retry
 * work's payload (PROVIDER_SEEN_UNRECORDED_KEY), and the retry records it
 * first, before any provider call. */
export class ProviderSightingUnrecordedError extends RetryableComputeWorkError {
  constructor(
    message: string,
    readonly seen: { state: string; id?: string; name?: string; at: string },
    /** the volume it is about (work on a VM can sight its home volume) */
    readonly volume_id?: string,
  ) {
    super(message, new Date(Date.now() + 30_000), null);
    this.name = "ProviderSightingUnrecordedError";
  }
}
export const PROVIDER_SEEN_UNRECORDED_KEY = "provider_seen_unrecorded";

/** The pending state of a create deferred because an earlier create of the
 * same volume has no known outcome yet (nothing was found at the provider).
 * Its record is dropped when the next create is dispatched (see
 * recordComputeVolumeCreateAttempt). */
export const UNKNOWN_CREATE_OUTCOME_STATE =
  "an earlier create with no known outcome";

// backoff of a pending retry: 30 s, doubling, at most 15 min
export const PENDING_RETRY_FIRST_MS = 30_000;
export const PENDING_RETRY_MAX_MS = 15 * 60_000;
// where a resource row records its pending episode (metadata)
export const PROVIDER_PENDING_KEY = "provider_pending";

export interface ProviderPendingMarker {
  state: string;
  since: string;
  last_seen: string;
  op: string;
}

/** When the current pending episode began. The clock keeps running while the
 * same operation is pending, however long nothing is seen (a worker or queue
 * outage, or a failure at the deadline followed by more scans): it restarts
 * only when the resource is resolved (ready, which drops the record, or gone)
 * or a different operation becomes pending (e.g. a delete after a failed
 * create). */
export function pendingSince(
  marker: Partial<ProviderPendingMarker> | null | undefined,
  op: string,
  now: number,
): number {
  const since = Date.parse(`${marker?.since ?? ""}`);
  return Number.isFinite(since) && marker?.op === op ? since : now;
}

/** The next step for work whose provider state is pending since `since`:
 * retry later (exponential backoff by the attempt count, never past the
 * deadline), or, past the deadline, give up with an error saying how long
 * it has been stuck. */
export function boundedPendingRetry(
  opts: { since: number; attempts: number },
  pending: { state: string; deadline_ms: number },
  now: number,
):
  | { give_up: false; retryAt: Date; attempts: number }
  | { give_up: true; message: string } {
  const { since, attempts } = opts;
  if (now - since >= pending.deadline_ms) {
    return {
      give_up: true,
      message: `stuck in ${pending.state} since ${new Date(since).toISOString()}`,
    };
  }
  const delay = Math.min(
    PENDING_RETRY_FIRST_MS * 2 ** attempts,
    PENDING_RETRY_MAX_MS,
  );
  return {
    give_up: false,
    retryAt: new Date(Math.min(now + delay, since + pending.deadline_ms)),
    attempts: attempts + 1,
  };
}

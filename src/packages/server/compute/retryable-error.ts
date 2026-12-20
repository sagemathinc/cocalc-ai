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
    readonly pending?: { state: string; deadline_ms: number },
  ) {
    super(message);
    this.name = "RetryableComputeWorkError";
  }
}

// backoff of a pending retry: 30 s, doubling, at most 15 min
export const PENDING_RETRY_FIRST_MS = 30_000;
export const PENDING_RETRY_MAX_MS = 15 * 60_000;
// a pending state seen again within this gap is the same episode (longer
// than the longest backoff); after a longer gap it starts again
export const PENDING_EPISODE_GAP_MS = 30 * 60_000;
// where a resource row records its pending episode (metadata)
export const PROVIDER_PENDING_KEY = "provider_pending";

export interface ProviderPendingMarker {
  state: string;
  since: string;
  last_seen: string;
}

/** When the current pending episode began: the recorded one if it was seen
 * within PENDING_EPISODE_GAP_MS, else now. */
export function pendingSince(
  marker: Partial<ProviderPendingMarker> | null | undefined,
  now: number,
): number {
  const since = Date.parse(`${marker?.since ?? ""}`);
  const last = Date.parse(`${marker?.last_seen ?? ""}`);
  return Number.isFinite(since) &&
    Number.isFinite(last) &&
    now - last <= PENDING_EPISODE_GAP_MS
    ? since
    : now;
}

/** Metadata without the pending episode (written when the resource is
 * ready, so a later episode starts afresh). */
export function withoutProviderPending<T extends Record<string, any>>(
  metadata: T | null | undefined,
): Omit<T, typeof PROVIDER_PENDING_KEY> {
  const { [PROVIDER_PENDING_KEY]: _done, ...rest } = (metadata ?? {}) as any;
  return rest;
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

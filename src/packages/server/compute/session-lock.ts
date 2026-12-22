/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { withSessionAdvisoryLock } from "@cocalc/database/pool";
import { RetryableComputeWorkError } from "./work-errors";

export type SessionLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false };

/** withSessionAdvisoryLock, telling a busy lock apart from a result: it
 * returns undefined both when the lock is busy and when fn returns
 * undefined, so a caller could take "busy" for "done". */
export async function trySessionLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
): Promise<SessionLockResult<T>> {
  const result = await withSessionAdvisoryLock({
    lockKey,
    fn: async () => ({ value: await fn() }),
  });
  return result ? { acquired: true, value: result.value } : { acquired: false };
}

/** A session lock that must be held: busy is a retryable error. */
export async function withSessionLockOrRetry<T>(
  lockKey: string,
  fn: () => Promise<T>,
  what: string,
): Promise<T> {
  const result = await trySessionLock(lockKey, fn);
  if (!result.acquired) {
    throw new RetryableComputeWorkError(
      `${what} is busy in another worker; retrying`,
      new Date(Date.now() + 2_000 + Math.floor(Math.random() * 8_000)),
    );
  }
  return result.value;
}

const heldVmBillingLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** Serializes every billing change of one VM (its settlements, funding
 * transitions, the site-funded sweep) across workers. Re-entrant within one
 * holder: a nested call for the same VM runs under the outer lock. Busy is
 * a retryable error, never success. */
export async function withVmBillingLock<T>(
  vmId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const held = heldVmBillingLocks.getStore();
  if (held?.has(vmId)) return await fn();
  return await withSessionLockOrRetry(
    `compute-vm-billing:${vmId}`,
    () => heldVmBillingLocks.run(new Set([...(held ?? []), vmId]), fn),
    `billing of compute VM ${vmId.slice(0, 8)}`,
  );
}

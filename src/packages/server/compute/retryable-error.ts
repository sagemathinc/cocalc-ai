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
  ) {
    super(message);
    this.name = "RetryableComputeWorkError";
  }
}

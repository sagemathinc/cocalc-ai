/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Work that cannot proceed yet: retried at retryAt, never counted as a
 * failed provision. failureState is the VM state shown meanwhile. */
export class RetryableComputeWorkError extends Error {
  constructor(
    message: string,
    readonly retryAt: Date,
    readonly failureState:
      | "provisioning"
      | "recovering"
      | "starting" = "recovering",
  ) {
    super(message);
    this.name = "RetryableComputeWorkError";
  }
}

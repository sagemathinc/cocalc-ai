/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** The code of Google's error, if the message is exactly its JSON. */
function googleErrorCode(message: unknown): unknown {
  try {
    return JSON.parse(`${message}`).error.code;
  } catch {
    return undefined;
  }
}

/** What the provider answered: every HTTP status and gRPC code of the error. Empty
 * if it has none. */
export function providerErrorCodes(err: unknown): number[] {
  const { code, status, statusCode, response, message } = (err ?? {}) as any;
  return [code, status, statusCode, response?.status, googleErrorCode(message)]
    .map((value) => (value === "NOT_FOUND" ? 5 : Number(value)))
    .filter((n) => n > 0);
}

/** The provider's code says that what was asked for doesn't exist: HTTP 404 or
 * gRPC 5, and no other code beside it. What the text says doesn't matter. */
export function hasNotFoundCode(err: unknown): boolean {
  const codes = providerErrorCodes(err);
  return codes.length > 0 && codes.every((n) => n === 404 || n === 5);
}

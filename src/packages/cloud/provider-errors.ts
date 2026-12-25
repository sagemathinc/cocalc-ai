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

// An answer that the request isn't taken as it is. Not one that can come after it was
// taken (a timeout, an internal error), nor "not found".
const refusal = (code: number): boolean =>
  code >= 400
    ? code < 500 && code !== 404 && code !== 408
    : [3, 7, 8, 9, 12, 16].includes(code);

// The errors of requests that can't have an effect any more.
const overRequests = new WeakSet<object>();

/** Sends one request (that the client doesn't repeat by itself), and remembers whether
 * the provider refused it: requestIsOver. An error of what comes after it, like the
 * wait for its operation, says nothing about that, whatever its code. */
export async function sendOnce<T>(send: () => PromiseLike<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    const codes = providerErrorCodes(err);
    if (codes.length && codes.every(refusal)) noteRequestIsOver(err);
    throw err;
  }
}

/** The request was taken, and has ended with this error. */
export function noteRequestIsOver(err: unknown): void {
  if (err != null && typeof err === "object") overRequests.add(err);
}

/** Whether the request that failed with this error is surely over: refused, or ended
 * without success. If not, it can still be carried out later. */
export const requestIsOver = (err: unknown): boolean =>
  err != null && typeof err === "object" && overRequests.has(err);

/** The provider's code says that what was asked for doesn't exist: HTTP 404 or
 * gRPC 5, and no other code beside it. What the text says doesn't matter. */
export function hasNotFoundCode(err: unknown): boolean {
  const codes = providerErrorCodes(err);
  return codes.length > 0 && codes.every((n) => n === 404 || n === 5);
}

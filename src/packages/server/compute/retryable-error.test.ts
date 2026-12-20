/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  boundedPendingRetry,
  PENDING_RETRY_FIRST_MS,
  PENDING_RETRY_MAX_MS,
  pendingSince,
} from "./retryable-error";

const HOUR = 60 * 60_000;
const pending = { state: "creating", deadline_ms: HOUR };
const now = Date.parse("2026-12-20T04:00:00Z");
const iso = (t: number) => new Date(t).toISOString();

describe("a pending provider state is retried with backoff, then given up", () => {
  it("doubles from 30 s, at most 15 minutes", () => {
    const delays = [0, 1, 2, 3, 4, 5, 6, 10].map((attempts) => {
      const next = boundedPendingRetry(
        { since: now - 60_000, attempts },
        { state: "creating", deadline_ms: 24 * HOUR },
        now,
      );
      return next.give_up ? -1 : next.retryAt.valueOf() - now;
    });
    expect(delays).toEqual([
      PENDING_RETRY_FIRST_MS,
      60_000,
      120_000,
      240_000,
      480_000,
      PENDING_RETRY_MAX_MS,
      PENDING_RETRY_MAX_MS,
      PENDING_RETRY_MAX_MS,
    ]);
  });

  it("never schedules past the deadline", () => {
    const since = now - HOUR + 10_000;
    const next = boundedPendingRetry({ since, attempts: 8 }, pending, now);
    expect(!next.give_up && next.retryAt.valueOf()).toBe(since + HOUR);
  });

  it("past the deadline since it was first pending: given up, saying how long", () => {
    expect(
      boundedPendingRetry({ since: now - HOUR, attempts: 0 }, pending, now),
    ).toEqual({
      give_up: true,
      message: `stuck in creating since ${iso(now - HOUR)}`,
    });
  });

  it("(control) just before the deadline: retried", () => {
    expect(
      boundedPendingRetry({ since: now - HOUR + 1, attempts: 0 }, pending, now)
        .give_up,
    ).toBe(false);
  });
});

describe("the pending episode", () => {
  it("continues while the same operation is pending, however long nothing was seen", () => {
    expect(
      pendingSince(
        {
          since: iso(now - 30 * HOUR),
          last_seen: iso(now - 10 * HOUR),
          op: "delete",
        },
        "delete",
        now,
      ),
    ).toBe(now - 30 * HOUR);
  });

  it("starts again for a different operation, or with no record", () => {
    expect(
      pendingSince(
        {
          since: iso(now - 2 * HOUR),
          last_seen: iso(now - 60_000),
          op: "create",
        },
        "delete",
        now,
      ),
    ).toBe(now);
    expect(pendingSince(undefined, "create", now)).toBe(now);
  });
});

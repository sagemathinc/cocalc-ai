/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  addedOnDay,
  countAdded,
  nextUtcDay,
  cloudHomeSaveHealth,
  countUnpaidTime,
  endUnpaidTime,
  finalSaveStep,
  giveBackTry,
  lastGoodSaveAt,
  nextSaveAt,
  refusedByCleanUp,
  saveRequested,
  SAVE_OVERDUE_MS,
  saveWaitsFor,
  spareBytes,
  unpaidTimeLeft,
  unpaidTryTime,
} from "./policy";
import type { SbCloudOutcome } from "./sb-cloud";
import type { CloudVolume } from "./volumes";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));

const running = {
  attempts: 0,
  save_failing_since: null,
  save_waits_for: null,
  last_push_at: at(10),
  last_restore_at: at(0),
  push_started_at: at(9),
  last_push_error_at: null,
  save_requested_at: null,
  save_waits_until: null,
} as const;

test("a save that the owner asked for is due until one was tried", () => {
  const asked = { ...running, save_requested_at: at(12) };
  expect(saveRequested(running)).toBe(false);
  expect(saveRequested(asked)).toBe(true);
  expect(nextSaveAt(asked)).toEqual(at(12));
  // (an older one that ends after that isn't that try)
  for (const ended of ["last_push_at", "last_push_error_at"]) {
    expect(nextSaveAt({ ...asked, [ended]: at(13) })).toEqual(at(12));
  }
  const failing = { ...asked, save_failing_since: at(9), attempts: 5 };
  expect(nextSaveAt(failing)).toEqual(at(12));
  expect(nextSaveAt({ ...failing, save_waits_for: "owner" })).toEqual(at(12));
  expect(
    nextSaveAt({ ...failing, save_waits_for: "operator" }),
  ).toBeUndefined();
});

test("a running VM is saved every 15 minutes, counted from its restore at first", () => {
  expect(nextSaveAt(running)).toEqual(at(25));
  expect(
    nextSaveAt({ ...running, last_push_at: null, push_started_at: null }),
  ).toEqual(at(15));
  // a restore on a new server comes after the last save
  expect(nextSaveAt({ ...running, last_restore_at: at(60) })).toEqual(at(75));
});

test("a push whose end isn't known, or that couldn't be confirmed, isn't repeated at once", () => {
  // the hub died meanwhile, or its look at R2 is paused for hours: not counted
  expect(nextSaveAt({ ...running, push_started_at: at(200) })).toEqual(at(215));
  // the hub couldn't look: counted, but no failure
  expect(
    nextSaveAt({ ...running, push_started_at: at(200), attempts: 2 }),
  ).toEqual(at(215));
});

test("a failed save is tried again after 5 minutes, and after 5 of them every hour", () => {
  const failed = {
    ...running,
    save_failing_since: at(20),
    push_started_at: at(20),
  };
  for (const attempts of [1, 4]) {
    expect(nextSaveAt({ ...failed, attempts })).toEqual(at(25));
    // also one that failed before its push started
    expect(
      nextSaveAt({ ...failed, attempts, last_push_error_at: at(22) }),
    ).toEqual(at(27));
  }
  expect(nextSaveAt({ ...failed, attempts: 5 })).toEqual(at(80));
  expect(nextSaveAt({ ...failed, attempts: 50 })).toEqual(at(80));
  // (the drive took all that it may on this day)
  const waits = { ...failed, attempts: 1, save_waits_until: at(300) };
  expect(nextSaveAt(waits)).toEqual(at(300));
  expect(nextSaveAt({ ...waits, push_started_at: at(400) })).toEqual(at(405));
  expect(nextSaveAt({ ...waits, save_requested_at: at(30) })).toEqual(at(30));
});

test("what a drive took is counted for each UTC day", () => {
  const noon = Date.parse("2026-12-30T12:00Z");
  const none = { added_day: null, added_day_bytes: 0 };
  expect(addedOnDay(none, noon)).toBe(0);
  const one = countAdded(none, 5, noon);
  const two = countAdded(one, 7, Date.parse("2026-12-30T23:59:59.999Z"));
  expect(two).toEqual({ added_day: "2026-12-30", added_day_bytes: 12 });
  const midnight = nextUtcDay(noon);
  expect(midnight).toEqual(new Date("2026-12-31T00:00Z"));
  expect(addedOnDay(two, Number(midnight))).toBe(0);
  expect(countAdded(two, 3, Number(midnight))).toEqual({
    added_day: "2026-12-31",
    added_day_bytes: 3,
  });
});

test("what the owner has to repair is tried every hour, what an operator has to isn't", () => {
  const failed = {
    ...running,
    attempts: 1,
    save_failing_since: at(20),
    last_push_error_at: at(22),
  };
  expect(nextSaveAt({ ...failed, save_waits_for: "owner" })).toEqual(at(82));
  expect(nextSaveAt({ ...failed, save_waits_for: "operator" })).toBe(undefined);
});

test("who has to act after each kind of failure", () => {
  const cases: [SbCloudOutcome, "owner" | "operator" | null][] = [
    [{ kind: "error", message: "" }, null],
    [{ kind: "credentials-expired" }, null],
    [{ kind: "secrets-not-written", message: "" }, null],
    [{ kind: "key-problem", problem: "not-all-tried" }, null],
    [{ kind: "key-problem", problem: "wrong-password" }, "operator"],
    [{ kind: "key-problem", problem: "none-opens" }, "operator"],
    [{ kind: "files-skipped" }, "owner"],
    [{ kind: "empty-folder" }, "owner"],
    [{ kind: "folder-gone" }, "owner"],
    [{ kind: "folder-refused", reason: "other-folder" }, "owner"],
    [{ kind: "stale" }, "operator"],
    [{ kind: "head-problem" }, "operator"],
    [{ kind: "emptied" }, "operator"],
    [{ kind: "bad-arguments", message: "" }, "operator"],
    [{ kind: "no-result" }, "operator"],
  ];
  for (const [outcome, who] of cases) expect(saveWaitsFor(outcome)).toBe(who);
});

test("room to spare: a tenth, and at least 2 GB", () => {
  expect(spareBytes(0)).toBe(2e9);
  expect(spareBytes(20e9)).toBe(2e9);
  expect(spareBytes(100e9)).toBe(10e9);
});

describe("what the owner is told", () => {
  const volume = (fields: Partial<CloudVolume>) =>
    ({
      attempts: 0,
      save_waits_for: null,
      save_failing_since: null,
      last_push_at: at(10),
      last_restore_at: at(0),
      head_generation: 3,
      home_bytes: 10e9,
      disk_room_bytes: 50e9,
      restore_started_instance: "a",
      restored_instance: "a",
      stop_instance: null,
      stop_attempts: 0,
      stop_requested_at: null,
      error: null,
      ...fields,
    }) as CloudVolume;

  const health = (fields: Partial<CloudVolume>, now = at(30)) =>
    cloudHomeSaveHealth(volume(fields), now.valueOf());

  test("a /home with no room on such a disk is told, as far as that is known", () => {
    const told = (fields: Partial<CloudVolume>) =>
      health({ home_bytes: 49e9, ...fields }).needs_larger_disk;
    expect(told({})).toEqual({
      home_bytes: 49e9,
      needed_bytes: 53.9e9,
      room_bytes: 50e9,
    });
    for (const unknown of [
      { home_bytes: null },
      { disk_room_bytes: null },
      { restore_started_instance: "b" },
    ]) {
      expect(told(unknown)).toBeNull();
    }
  });

  test("the first failed save is told, a lasting one is told as such", () => {
    expect(health({})).toEqual({
      last_good_save_at: at(10),
      failing_since: null,
      why: null,
      overdue: false,
      stop_id: null,
      stop_fails: false,
      lasting: false,
      waits_for: null,
      needs_larger_disk: null,
    });
    const failing = { save_failing_since: at(20), error: "no network" };
    expect(health({ ...failing, attempts: 1 })).toEqual({
      last_good_save_at: at(10),
      failing_since: at(20),
      why: "no network",
      overdue: false,
      stop_id: null,
      stop_fails: false,
      lasting: false,
      waits_for: null,
      needs_larger_disk: null,
    });
    expect(health({ ...failing, attempts: 4 }).lasting).toBe(false);
    expect(health({ ...failing, attempts: 5 }).lasting).toBe(true);
    // (until the next day)
    expect(
      health({ ...failing, attempts: 1, save_waits_until: at(9e6) }).lasting,
    ).toBe(true);
    expect(
      health({ ...failing, attempts: 1, save_waits_until: at(1) }).lasting,
    ).toBe(false);
    expect(
      health({ ...failing, attempts: 1, save_waits_for: "owner" }),
    ).toMatchObject({ lasting: true, waits_for: "owner" });
  });

  test("an error that isn't about a save isn't shown as one", () => {
    expect(health({ error: "restore" }).why).toBe(null);
  });

  test("a stop that doesn't get done is told, also if other saves work", () => {
    const told = (fields: Partial<CloudVolume>) => {
      const { stop_fails, lasting } = health({ stop_attempts: 5, ...fields });
      expect(lasting).toBe(stop_fails);
      return stop_fails;
    };
    expect(told({ stop_instance: "a" })).toBe(true);
    expect(told({ stop_instance: "a", stop_attempts: 4 })).toBe(false);
    // or it takes too long, however often it was tried
    const old = { stop_instance: "a", stop_attempts: 0 };
    const [late, early] = [30, 31].map((minutes) =>
      at(minutes - SAVE_OVERDUE_MS / 60_000),
    );
    expect(told({ ...old, stop_requested_at: late })).toBe(true);
    expect(told({ ...old, stop_requested_at: early })).toBe(false);
    expect(told({ ...old, stop_requested_at: late, stop_instance: "b" })).toBe(
      false,
    );
    // of an earlier server, or none
    expect(told({ stop_instance: "b" })).toBe(false);
    expect(told({})).toBe(false);
  });

  test("no save for two hours is told, also if none has failed", () => {
    const hours = SAVE_OVERDUE_MS / 60_000;
    const told = (fields: Partial<CloudVolume>, minutes: number) => {
      const { overdue, lasting, failing_since } = health(fields, at(minutes));
      expect(lasting).toBe(overdue);
      expect(failing_since).toBeNull();
      return overdue;
    };
    // (the last one was at 10 min)
    expect(told({}, 9 + hours)).toBe(false);
    expect(told({}, 10 + hours)).toBe(true);
    // a new server has just got it
    expect(told({ last_restore_at: at(60) }, 10 + hours)).toBe(false);
    // nothing was ever saved
    expect(told({ last_push_at: null, head_generation: null }, hours)).toBe(
      true,
    );
  });

  test("when the last good save was", () => {
    const [last_push_at, last_restore_at] = [null, at(3)];
    expect(
      lastGoodSaveAt({ last_push_at, last_restore_at, head_generation: null }),
    ).toBe(null);
    // the hub never recorded it, but it was restored
    expect(
      lastGoodSaveAt({ last_push_at, last_restore_at, head_generation: 4 }),
    ).toEqual(at(3));
  });
});

describe("a save that was refused because of the hub's own clean-up", () => {
  const refused = {
    push_instance: "vm:g1",
    push_started_at: at(10),
    last_push_error_at: at(20),
    retention_removal_began: at(5),
    retention_removal_ended: at(12),
  };
  test.each([
    ["it was under way when the push began", {}, true],
    ["it began during the push", { retention_removal_began: at(15) }, true],
    ["it goes on", { retention_removal_ended: null }, true],
    ["there was none", { retention_removal_began: null }, false],
    ["it had ended before", { retention_removal_ended: at(9) }, false],
    [
      "it began after it",
      { retention_removal_began: at(21), retention_removal_ended: null },
      false,
    ],
    [
      "its hub died long ago",
      { retention_removal_began: at(-111), retention_removal_ended: null },
      false,
    ],
    ["it was another server's push", { push_instance: "vm:g0" }, false],
  ])("%s", (_, more, expected) => {
    expect(refusedByCleanUp({ ...refused, ...more }, "vm:g1")).toBe(expected);
  });

  describe("its try", () => {
    const DAY = "2026-01-01";
    const before = {
      stop_attempts: 3,
      unpaid_day: DAY,
      unpaid_ms: 10 * 60_000,
      unpaid_usd: 1,
      unpaid_try_day: null,
    };
    const after = (minutes: number, usd: number, more: object = {}) =>
      giveBackTry(
        {
          unpaid_day: DAY,
          unpaid_ms: minutes * 60_000,
          unpaid_usd: usd,
          unpaid_try_day: null,
          retention_removal_excused: false,
          ...more,
        },
        before,
      );

    test("gives back what it used, and no more than a stop may use", () => {
      expect(after(40, 4)).toEqual({
        stop_attempts: 3,
        unpaid_ms: 10 * 60_000,
        unpaid_usd: 1,
        unpaid_try_day: null,
        stop_attempt_at: null,
        retention_removal_excused: true,
      });
      expect(after(100, 21)).toMatchObject({
        unpaid_ms: 40 * 60_000,
        unpaid_usd: 16,
      });
      // (nothing was counted on this day before it)
      expect(after(30, 3, { unpaid_day: "2026-01-02" })).toMatchObject({
        unpaid_ms: 0,
        unpaid_usd: 0,
      });
      // or only the day's extra try
      expect(after(10, 1, { unpaid_try_day: DAY })).toMatchObject({
        unpaid_ms: 10 * 60_000,
        unpaid_usd: 1,
        unpaid_try_day: null,
        retention_removal_excused: true,
      });
    });

    test("is no failed one, but nothing is given back if it used nothing, or a second time", () => {
      const only = { stop_attempts: 3 };
      expect(after(10, 1)).toEqual(only);
      expect(after(40, 4, { retention_removal_excused: true })).toEqual(only);
      expect(
        giveBackTry(
          { ...before, retention_removal_excused: false },
          { ...before, stop_attempts: 0 },
        ),
      ).toEqual({ stop_attempts: 1 });
    });
  });
});

describe("time that nobody pays for", () => {
  const MINUTE = 60_000;
  const none = {
    unpaid_day: null,
    unpaid_ms: 0,
    unpaid_usd: 0,
    unpaid_usd_per_hour: 0,
    unpaid_instance: null,
    unpaid_counted_at: null,
    unpaid_try_day: null,
    stop_paid_until: null,
  };
  const noon = Date.UTC(2026, 0, 1, 12);
  const count = (
    v: Parameters<typeof countUnpaidTime>[0],
    minutes: number,
    opts = {},
  ) =>
    countUnpaidTime(v, {
      instance: "vm:g1",
      paid: false,
      usd_per_hour: 6,
      now: noon + minutes * MINUTE,
      ...opts,
    });

  test("counts from the first call without credit, whatever happens in between", () => {
    const began = count(none, 0);
    expect(began).toEqual({
      unpaid_day: "2026-01-01",
      unpaid_ms: 0,
      unpaid_usd: 0,
      unpaid_usd_per_hour: 6,
      unpaid_instance: "vm:g1",
      unpaid_counted_at: new Date(noon),
    });
    const later = count(count(began, 1), 20);
    expect(later.unpaid_ms).toBe(20 * MINUTE);
    expect(later.unpaid_usd).toBeCloseTo(2);
    // a clock that is behind takes nothing away
    expect(count(later, 5).unpaid_ms).toBe(20 * MINUTE);
  });

  test("not while someone pays, and what was used before still counts", () => {
    const paid = {
      ...none,
      ...count(count(none, 0), 20, { paid: true }),
    };
    expect(paid).toMatchObject({
      unpaid_ms: 20 * MINUTE,
      unpaid_counted_at: null,
    });
    // (the paid time ended 3 minutes before this call)
    const stop_paid_until = new Date(noon + 297 * MINUTE);
    const again = count({ ...paid, stop_paid_until }, 300);
    expect(again.unpaid_ms).toBe(23 * MINUTE);
    expect(again.unpaid_usd).toBeCloseTo(2.3);
  });

  test("another server of the VM on the same day goes on where the last one ended", () => {
    const first = count(count(none, 0), 20);
    const second = count(first, 200, { instance: "vm:g2" });
    expect(second.unpaid_ms).toBe(20 * MINUTE);
    expect(count(second, 210, { instance: "vm:g2" }).unpaid_ms).toBe(
      30 * MINUTE,
    );
  });

  test("ends with the stop: what was used since the last count counts, once", () => {
    const began = count(none, 0);
    const now = noon + 20 * MINUTE;
    const ended = { ...began, ...endUnpaidTime(began, "vm:g1", now) };
    expect(ended).toMatchObject({
      unpaid_ms: 20 * MINUTE,
      unpaid_counted_at: null,
    });
    // (at the price that was counted last)
    expect(ended.unpaid_usd).toBeCloseTo(2);
    expect(endUnpaidTime(ended, "vm:g1", now + MINUTE)).toEqual({});
    expect(endUnpaidTime(none, "vm:g1", now)).toEqual({});
    // (of a server that vanished: only what was counted)
    expect(endUnpaidTime(began, "vm:g2", now)).toEqual({
      unpaid_counted_at: null,
    });
  });

  test("from the end of the paid time, once it is known that nobody pays", () => {
    const stop_paid_until = new Date(noon + 10 * MINUTE);
    const waits = { ...none, ...count(none, 0, { paid: true }) };
    const v = { ...waits, stop_paid_until };
    expect(count(v, 40)).toMatchObject({
      unpaid_ms: 30 * MINUTE,
      unpaid_usd: 3,
    });
    // (nobody has said so: credit may have been added)
    expect(endUnpaidTime(v, "vm:g1", noon + 40 * MINUTE)).toEqual({});
    // counted once: what was counted goes on from there
    const looked = { ...v, ...count(v, 30) };
    expect(looked.unpaid_ms).toBe(20 * MINUTE);
    expect(endUnpaidTime(looked, "vm:g1", noon + 40 * MINUTE).unpaid_ms).toBe(
      30 * MINUTE,
    );
    // somebody has added credit: nothing was unpaid
    expect(count(v, 40, { paid: true }).unpaid_ms).toBe(0);
  });

  test("that began before midnight belongs to that day, also if the first look comes after it", () => {
    const v = {
      ...none,
      unpaid_day: "2026-01-01",
      unpaid_ms: 50 * MINUTE,
      unpaid_instance: "vm:g1",
      stop_paid_until: new Date(Date.UTC(2026, 0, 1, 23, 55)),
    };
    const day = { unpaid_day: "2026-01-01", unpaid_ms: 57 * MINUTE };
    expect(count(v, 12 * 60 + 2)).toMatchObject(day);
  });

  test("a new day is new, but midnight gives a stop under way no more", () => {
    const before = count(none, 11.5 * 60);
    const after = count(before, 12.5 * 60);
    expect(after).toMatchObject({
      unpaid_day: "2026-01-01",
      unpaid_ms: 60 * MINUTE,
    });
    expect(count(after, 13 * 60, { instance: "vm:g2" })).toMatchObject({
      unpaid_day: "2026-01-02",
      unpaid_ms: 0,
      unpaid_usd: 0,
    });
  });

  test("an hour or $5, whichever comes first", () => {
    const left = (minutes: number, usd: number, price: number) =>
      unpaidTimeLeft(
        { ...none, unpaid_ms: minutes * MINUTE, unpaid_usd: usd },
        price,
      ) / MINUTE;
    expect(left(0, 0, 1)).toBe(60);
    expect(left(0, 0, 5)).toBe(60);
    expect(left(0, 0, 80)).toBeCloseTo(3.75);
    expect(left(10, 2, 1)).toBe(50);
    expect(left(1, 4, 60)).toBeCloseTo(1);
    expect(left(61, 0, 1)).toBe(0);
    expect(left(1, 5.1, 1)).toBe(0);
    for (const price of [0, NaN, -1]) expect(left(20, 0, price)).toBe(40);
  });

  describe("the next step of a final save", () => {
    const now = at(100).valueOf();
    const v = { ...running, ...none, stop_attempt_at: null };
    const step = (fields: object, unpaid: boolean, usd_per_hour = 6) =>
      finalSaveStep({ ...v, ...fields }, { unpaid, usd_per_hour, now });
    const tried = (minutes: number) => ({ stop_attempt_at: at(minutes) });

    test("the first try comes at once", () => {
      for (const unpaid of [true, false]) {
        expect(step({}, unpaid)).toBe("try");
        expect(step({ attempts: 9 }, unpaid)).toBe("try");
        for (const save_waits_for of ["owner", "operator"]) {
          expect(step({ save_waits_for }, unpaid)).toBe("try");
        }
        // also if an earlier stop has used up the time, once a day
        const used = { unpaid_usd: 5, unpaid_day: "2026-01-01" };
        expect(step(used, unpaid)).toBe("try");
        const before = { ...used, unpaid_try_day: "2025-12-31" };
        expect(step(before, unpaid)).toBe("try");
        const again = { ...used, unpaid_try_day: "2026-01-01" };
        expect(step(again, unpaid)).toBe(unpaid ? "stop" : "try");
        expect(step({ ...again, unpaid_usd: 4 }, unpaid)).toBe("try");
      }
    });

    test("paid: every 2 minutes, after 5 failures every hour, without an end", () => {
      expect(step({ ...tried(99), stop_attempts: 1 }, false)).toEqual({
        wait_until: at(101),
      });
      expect(step({ ...tried(98), stop_attempts: 4 }, false)).toBe("try");
      expect(step({ ...tried(98), stop_attempts: 5 }, false)).toEqual({
        wait_until: at(158),
      });
      // (saves that work in between, or don't, change nothing about it)
      expect(step({ ...tried(98), stop_attempts: 1, attempts: 9 }, false)).toBe(
        "try",
      );
      expect(step({ ...tried(40), stop_attempts: 500 }, false)).toBe("try");
      const used = { unpaid_ms: 60 * MINUTE, unpaid_usd: 5 };
      expect(step({ ...tried(98), ...used, stop_attempts: 4 }, false)).toBe(
        "try",
      );
    });

    test("unpaid: every 2 minutes, until the time is used up", () => {
      const last = { ...tried(98), stop_attempts: 30 };
      expect(step(last, true)).toBe("try");
      expect(step({ ...last, unpaid_ms: 60 * MINUTE }, true)).toBe("stop");
      expect(step({ ...last, unpaid_usd: 5 }, true)).toBe("stop");
      expect(step({ ...tried(99), unpaid_ms: 59.5 * MINUTE }, true)).toEqual({
        wait_until: new Date(now + MINUTE / 2),
      });
      expect(step(tried(99), true)).toEqual({ wait_until: at(101) });
    });

    test("what waits for the owner is tried every hour while it is paid, what waits for an operator isn't", () => {
      const v = { ...tried(50), stop_attempts: 1 };
      expect(step({ ...v, save_waits_for: "owner" }, false)).toEqual({
        wait_until: at(110),
      });
      expect(step({ ...v, ...tried(40), save_waits_for: "owner" }, false)).toBe(
        "try",
      );
      const operator = { ...tried(10), save_waits_for: "operator" };
      expect(step(operator, false)).toEqual({});
      expect(step({ ...operator, unpaid_ms: 60 * MINUTE }, false)).toEqual({});
    });

    test("what waits for somebody is tried like any other while it is unpaid", () => {
      const used = { unpaid_ms: 60 * MINUTE };
      for (const save_waits_for of ["owner", "operator"]) {
        const v = { ...tried(10), save_waits_for };
        expect(step(v, true)).toBe("try");
        expect(step({ ...v, ...tried(99) }, true)).toEqual({
          wait_until: at(101),
        });
        expect(step({ ...v, ...used }, true)).toBe("stop");
      }
    });

    test("how long a try may take", () => {
      const time = (fields: object, usd_per_hour: number, paid_ms = 0) => {
        const { ms, extra } = unpaidTryTime(
          { ...v, unpaid_day: "2026-01-01", ...fields },
          { usd_per_hour, paid_ms },
        );
        return [Math.round((ms / MINUTE) * 100) / 100, extra];
      };
      expect(time({}, 1)).toEqual([60, false]);
      expect(time({}, 100)).toEqual([3, false]);
      // the first one never gets more than a first stop of the day would, nor nothing
      const used = { unpaid_ms: 55 * MINUTE, unpaid_usd: 5 };
      expect(time(used, 1)).toEqual([10, true]);
      expect(time(used, 100)).toEqual([3, true]);
      expect(time({ ...used, unpaid_usd: 1 }, 1)).toEqual([10, true]);
      expect(time({ ...used, ...tried(10) }, 1)).toEqual([0, false]);
      const left = { ...used, unpaid_usd: 1 };
      expect(time({ ...left, ...tried(10) }, 1)).toEqual([5, false]);
      // nor does another one on that day
      const again = { unpaid_try_day: "2026-01-01" };
      expect(time({ ...used, ...again }, 1)).toEqual([0, false]);
      expect(time({ ...left, ...again }, 1)).toEqual([5, false]);
      // one that begins while someone pays has as long in all
      expect(time({ ...used, ...tried(10) }, 1, 4 * MINUTE)).toEqual([6, true]);
      expect(time(used, 1, 10 * MINUTE)).toEqual([0, false]);
      expect(time(used, 1, Infinity)).toEqual([0, false]);
    });
  });
});

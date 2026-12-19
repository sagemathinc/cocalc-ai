/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { storageOverrunParts } from "./vm-settlement";

// Storage kept past the storage deadline: only a course's is CoCalc's own
// cost outside the sponsorship budget; it starts no earlier than the end of
// running (the running price already includes the disk).

const hour = 3600_000;
const deadline = new Date("2027-01-10T12:00:00Z");
const at = (h: number) => new Date(deadline.valueOf() + h * hour);
const parts = (source_kind: string, run_end: Date, storage_end?: Date) =>
  storageOverrunParts({
    source_kind,
    storage_hourly_cost_usd: "0.01",
    running_started: true,
    run_end,
    storage_end,
    storage_delete_at: deadline.toISOString(),
  });

it("a course: storage past the deadline is CoCalc's, apart", () => {
  const p = parts("course", at(-3), at(2));
  expect(p.storageOverrun.toNumber()).toBeCloseTo(0.02, 10);
  expect(p.platformStorageOverrun.toNumber()).toBeCloseTo(0.02, 10);
});

it("personal funding: the same overrun, but none of it is the course's", () => {
  const p = parts("personal", at(-3), at(2));
  expect(p.storageOverrun.toNumber()).toBeCloseTo(0.02, 10);
  expect(p.platformStorageOverrun.toNumber()).toBe(0);
});

it("a VM stopped after the deadline: kept storage starts at the stop, not the deadline", () => {
  // stopped 55 minutes after the deadline, storage observed at that moment
  const stop = new Date(deadline.valueOf() + 55 * 60_000);
  expect(parts("course", stop, stop).storageOverrun.toNumber()).toBe(0);
  // and one hour later
  expect(
    parts(
      "course",
      stop,
      new Date(stop.valueOf() + hour),
    ).storageOverrun.toNumber(),
  ).toBeCloseTo(0.01, 10);
});

it("(control) nothing before the deadline, and nothing without storage", () => {
  expect(parts("course", at(-3), at(-1)).storageOverrun.toNumber()).toBe(0);
  expect(parts("course", at(-3), undefined).storageOverrun.toNumber()).toBe(0);
});

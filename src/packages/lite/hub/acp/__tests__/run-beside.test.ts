/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { RunBeside } from "../run-beside";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function hanging() {
  const ends: (() => void)[] = [];
  const isOver: (() => boolean)[] = [];
  const run = jest.fn(async (over: () => boolean) => {
    isOver.push(over);
    await new Promise<void>((resolve) => ends.push(resolve));
  });
  const beside = new RunBeside({ run, maxMs: 1000, onError: jest.fn() });
  return { beside, run, ends, isOver };
}

it("runs one at a time", async () => {
  const { beside, run, ends } = hanging();
  beside.start();
  beside.start();
  expect(run).toHaveBeenCalledTimes(1);
  expect(beside.isRunning()).toBe(true);
  ends[0]();
  await beside.finish();
  expect(beside.isRunning()).toBe(false);
  beside.start();
  expect(run).toHaveBeenCalledTimes(2);
});

it("doesn't wait for a run beyond its limit, and lets the next one begin", async () => {
  const { beside, run, ends, isOver } = hanging();
  beside.start();
  const finished = beside.finish();
  await jest.advanceTimersByTimeAsync(1000);
  await finished;
  expect(isOver[0]()).toBe(true);
  expect(beside.isRunning()).toBe(false);
  beside.start();
  expect(run).toHaveBeenCalledTimes(2);
  // the first one ends late, which doesn't end the second
  ends[0]();
  await jest.advanceTimersByTimeAsync(0);
  expect(beside.isRunning()).toBe(true);
  expect(isOver[1]()).toBe(false);
});

it("reports an error and can run again", async () => {
  const onError = jest.fn();
  const run = jest.fn().mockRejectedValue(Error("no"));
  const beside = new RunBeside({ run, maxMs: 1000, onError });
  beside.start();
  await beside.finish();
  expect(onError).toHaveBeenCalledWith(Error("no"));
  expect(beside.isRunning()).toBe(false);
});

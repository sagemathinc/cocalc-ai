/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Runs something beside a loop that mustn't wait for it, one at a time. A run
 * that takes longer than `maxMs` no longer counts: it can't be stopped, but the
 * loop needn't stay for it, and the next one may begin. */
export class RunBeside {
  private current?: { until: number; done: Promise<void> };

  constructor(
    private readonly options: {
      /** It should begin nothing new once `isOver`. */
      run: (isOver: () => boolean) => Promise<void>;
      maxMs: number;
      onError: (err: unknown) => void;
    },
  ) {}

  isRunning(): boolean {
    return this.current != null && Date.now() < this.current.until;
  }

  /** Begins a run, unless there is one. */
  start(): void {
    if (this.isRunning()) return;
    const { run, maxMs, onError } = this.options;
    const until = Date.now() + maxMs;
    const current = { until, done: Promise.resolve() };
    this.current = current;
    current.done = (async () => {
      try {
        await run(() => Date.now() >= until);
      } catch (err) {
        onError(err);
      } finally {
        if (this.current === current) this.current = undefined;
      }
    })();
  }

  /** Waits for the present run, at most until it no longer counts. */
  async finish(): Promise<void> {
    if (!this.current) return;
    const { until, done } = this.current;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, until - Date.now()));
      }),
    ]);
    clearTimeout(timer);
  }
}

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The one shutdown owner of a process (node only). On SIGTERM, SIGINT,
// SIGHUP or SIGQUIT it runs the registered steps, then ends the process
// ONCE, always by the signal itself. Modules register steps; none of them
// exits or re-raises a signal on its own while the owner is installed.
//
// The order:
//   1. "persist" at once (synchronous commits of queued persist writes:
//      they depend on nothing else);
//   2. "flush" and "drain" together, capped at the process's
//      shutdown cap (getShutdownMaxMs):
//        flush - bounded work that must be durable before the end (the
//                cloud /home repair refusal audit, billing);
//        drain - child processes to stop and wait for (forked persist
//                servers);
//   3. "persist" again, for anything queued meanwhile;
//   4. "final" (e.g. stopping a local Postgres this process started);
//   5. the synchronous hooks (registerShutdownSync), read at that moment:
//      they account for whatever is still pending, also for work that
//      arrived after the shutdown began;
//   6. every listener for the signal is removed and the signal is raised
//      again: the process dies by its default action (as without a
//      handler: nothing is closed or checkpointed, and a supervisor sees
//      a death by that signal).
//
// A second signal while shutting down runs the "persist" steps and the
// synchronous hooks at once, then ends the process the same way. Each step
// bounds its own time; a failing step is logged and doesn't stop the
// others.
//
// The cap: COCALC_SHUTDOWN_MAX_MS if set, else the default (12 s, below
// the 15 s TimeoutStopSec of the bay hub units), raised by modules that
// need more (billing authority: 40 s, below its unit's 45 s).

import { constants } from "os";
import { getLogger } from "@cocalc/conat/logger";

const logger = getLogger("process-shutdown");

export type ShutdownPhase = "persist" | "flush" | "drain" | "final";
export const SHUTDOWN_SIGNALS: NodeJS.Signals[] = [
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "SIGQUIT",
];
export const DEFAULT_SHUTDOWN_MAX_MS = 12_000;

export interface ShutdownStep {
  name: string;
  phase: ShutdownPhase;
  /** bounded by the step itself; a "persist" step should be synchronous */
  run: (signal: NodeJS.Signals) => Promise<void> | void;
}

const steps: ShutdownStep[] = [];
const syncHooks: { name: string; run: (why: string) => void }[] = [];
const listeners = new Map<NodeJS.Signals, () => void>();
let installed = false;
let raisedMaxMs = 0;
let running: Promise<void> | undefined;
let ending: NodeJS.Signals | undefined;
let ended = false;

/** whether this process has a shutdown owner */
export function isShutdownOwnerInstalled(): boolean {
  return installed;
}

/** whether a shutdown has begun (work arriving now may not be written) */
export function isShuttingDown(): boolean {
  return ending != null;
}

/** Install the owner (once). Install it early, before modules that would
 * otherwise handle signals themselves (persist, a local Postgres). */
export function installShutdownOwner(): void {
  if (installed) return;
  installed = true;
  for (const signal of SHUTDOWN_SIGNALS) {
    const listener = () => onSignal(signal);
    listeners.set(signal, listener);
    process.on(signal, listener);
  }
}

/** A step of the shutdown (it runs only if the owner is installed). */
export function registerShutdownStep(step: ShutdownStep): void {
  steps.push(step);
}

/** A synchronous hook run just before the process ends, whichever way (the
 * steps ended, the cap, a second signal). Registered at any time, also
 * after the shutdown began. */
export function registerShutdownSync(
  name: string,
  run: (why: string) => void,
): void {
  syncHooks.push({ name, run });
}

/** at least `ms` for this process's shutdown (unless COCALC_SHUTDOWN_MAX_MS
 * is set) */
export function raiseShutdownMaxMs(ms: number): void {
  raisedMaxMs = Math.max(raisedMaxMs, ms);
}

export function getShutdownMaxMs(): number {
  const env = Number(process.env.COCALC_SHUTDOWN_MAX_MS);
  if (Number.isFinite(env) && env > 0) return env;
  return Math.max(DEFAULT_SHUTDOWN_MAX_MS, raisedMaxMs);
}

async function runPhase(phase: ShutdownPhase, signal: NodeJS.Signals) {
  const started = Date.now();
  await runPhaseSteps(phase, signal);
  // (how long each phase took: a slow persist commit shows up here before
  //  it ever meets a supervisor's SIGKILL)
  logger.info("shutdown phase done", {
    phase,
    ms: Date.now() - started,
    steps: steps.filter((s) => s.phase === phase).map((s) => s.name),
  });
}

async function runPhaseSteps(phase: ShutdownPhase, signal: NodeJS.Signals) {
  await Promise.all(
    steps
      .filter((step) => step.phase === phase)
      .map(async ({ name, run }) => {
        try {
          await run(signal);
        } catch (err) {
          logger.error("shutdown step failed", {
            name,
            err: `${err}`.slice(0, 200),
          });
        }
      }),
  );
}

/** the "persist" steps, called synchronously (a second signal) */
function runPersistNow(signal: NodeJS.Signals) {
  for (const { name, run } of steps.filter((s) => s.phase === "persist")) {
    try {
      void Promise.resolve(run(signal)).catch(() => {});
    } catch (err) {
      logger.error("shutdown step failed", {
        name,
        err: `${err}`.slice(0, 200),
      });
    }
  }
}

function runSyncHooks(why: string) {
  for (const { name, run } of syncHooks) {
    try {
      run(why);
    } catch (err) {
      logger.error("shutdown hook failed", { name, err: `${err}` });
    }
  }
}

/** The steps in their order, once per process; resolves when they ended
 * (the flush and drain phases at most after the cap). */
export function runShutdownSteps(
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  running ??= (async () => {
    await runPhase("persist", signal);
    const maxMs = getShutdownMaxMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([runPhase("flush", signal), runPhase("drain", signal)]),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.error("shutdown steps didn't end in time", {
              max_ms: maxMs,
            });
            resolve();
          }, maxMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await runPhase("persist", signal);
    await runPhase("final", signal);
  })();
  return running;
}

function onSignal(signal: NodeJS.Signals): void {
  if (ended) return;
  if (ending) {
    // a second signal: what must not be lost, now, then the end
    logger.warn("second signal while shutting down: ending now", {
      signal,
      ending,
    });
    runPersistNow(signal);
    end(signal, "second signal");
    return;
  }
  ending = signal;
  logger.info("shutting down", { signal, steps: steps.map((s) => s.name) });
  void runShutdownSteps(signal).finally(() => end(signal, "shutdown"));
}

function end(signal: NodeJS.Signals, why: string): void {
  if (ended) return;
  ended = true;
  runSyncHooks(why);
  terminate(signal);
}

let terminate = (signal: NodeJS.Signals): void => {
  for (const [s, listener] of listeners) process.removeListener(s, listener);
  listeners.clear();
  // (any other listener too: the signal's default action must end it)
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // (should the signal not end it, e.g. it is ignored)
  setTimeout(
    () => process.exit(128 + (constants.signals[signal] ?? 15)),
    1000,
  ).unref?.();
};

export const __test__ = {
  reset() {
    steps.length = 0;
    syncHooks.length = 0;
    for (const [s, listener] of listeners) process.removeListener(s, listener);
    listeners.clear();
    installed = false;
    running = undefined;
    ending = undefined;
    ended = false;
    raisedMaxMs = 0;
  },
  setTerminate(fn: (signal: NodeJS.Signals) => void) {
    terminate = fn;
  },
  onSignal,
};

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The one shutdown owner of a process (node only). On SIGTERM, SIGINT,
// SIGHUP or SIGQUIT it runs the registered steps, phase by phase, then
// ends the process ONCE. Modules register steps; none of them exits or
// re-raises a signal on its own while the owner is installed.
//
// Phases, in order (the steps of one phase run together):
//   "flush"   - bounded work that must be durable before the process ends
//               (e.g. the cloud /home repair refusal audit, billing);
//   "drain"   - child processes to stop and wait for (forked persist
//               servers);
//   "persist" - this process's queued persist writes.
//
// Each step bounds its own time; the "flush" and "drain" phases together
// are also capped at SHUTDOWN_MAX_MS, so a step that hangs can't hold the
// exit. The "persist" phase (synchronous commits) always runs after them.
// A step's failure is logged and doesn't stop the others.
//
// The end: the owner removes its listeners and re-raises the signal, so
// the process dies by the signal's default action, as it would have
// without a handler (a persist stream isn't closed or checkpointed). If
// another listener for that signal is still there, re-raising wouldn't end
// the process: it then exits with 128 + the signal number.

import { constants } from "os";
import { getLogger } from "@cocalc/conat/logger";

const logger = getLogger("process-shutdown");

export type ShutdownPhase = "flush" | "drain" | "persist";
export const SHUTDOWN_PHASES: ShutdownPhase[] = ["flush", "drain", "persist"];
export const SHUTDOWN_SIGNALS: NodeJS.Signals[] = [
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "SIGQUIT",
];
export const SHUTDOWN_MAX_MS = 45_000;

export interface ShutdownStep {
  name: string;
  phase: ShutdownPhase;
  /** bounded by the step itself */
  run: (signal: NodeJS.Signals) => Promise<void> | void;
}

const steps: ShutdownStep[] = [];
const listeners = new Map<NodeJS.Signals, () => void>();
let installed = false;
let running: Promise<void> | undefined;
let ending: NodeJS.Signals | undefined;

/** whether this process has a shutdown owner */
export function isShutdownOwnerInstalled(): boolean {
  return installed;
}

/** Install the owner (once). Install it early, before modules that would
 * otherwise handle signals themselves (persist). */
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

/** The steps, phase by phase, once per process; resolves when all ended,
 * or after SHUTDOWN_MAX_MS. */
export function runShutdownSteps(
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  const runPhase = (phase: ShutdownPhase) =>
    Promise.all(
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
  running ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = (async () => {
      await runPhase("flush");
      await runPhase("drain");
    })();
    try {
      await Promise.race([
        capped,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.error("shutdown steps didn't end in time", {
              max_ms: SHUTDOWN_MAX_MS,
            });
            resolve();
          }, SHUTDOWN_MAX_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await runPhase("persist");
  })();
  return running;
}

function onSignal(signal: NodeJS.Signals): void {
  if (ending) {
    logger.warn("signal while shutting down (the shutdown goes on)", {
      signal,
      ending,
    });
    return;
  }
  ending = signal;
  logger.info("shutting down", { signal, steps: steps.map((s) => s.name) });
  void runShutdownSteps(signal).finally(() => endProcess(signal));
}

let endProcess = (signal: NodeJS.Signals): void => {
  for (const [s, listener] of listeners) process.removeListener(s, listener);
  listeners.clear();
  if (process.listenerCount(signal) === 0) {
    // (the signal's default action: as if there had been no handler)
    process.kill(process.pid, signal);
    return;
  }
  process.exit(128 + (constants.signals[signal] ?? 15));
};

export const __test__ = {
  reset() {
    steps.length = 0;
    for (const [s, listener] of listeners) process.removeListener(s, listener);
    listeners.clear();
    installed = false;
    running = undefined;
    ending = undefined;
  },
  setEndProcess(fn: (signal: NodeJS.Signals) => void) {
    endProcess = fn;
  },
  onSignal,
};

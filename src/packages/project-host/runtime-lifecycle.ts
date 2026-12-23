/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getProject, upsertProject } from "./sqlite/projects";

interface LifecycleWaiter {
  /** Takes the place; false if it stopped waiting. */
  admit: () => boolean;
}
interface LifecycleQueue {
  /** What the project is doing now. */
  running?: { operation: string; since: number };
  waiting: LifecycleWaiter[];
}

// A project has an entry only while an operation on it runs.
const lifecycleQueues = new Map<string, LifecycleQueue>();
const lifecycleRevisions = new Map<string, number>();
// The newest restart that gave up before its stop ran, by its revision. The hub
// already counts it, so an older start that was delayed must not run any more.
// Everything else older still may: a stop or a key update that was sent once
// must not get lost because of a restart that did nothing.
const abandonedRestarts = new Map<string, number>();

// Each queued operation holds one of the host's shared RPC handler slots while
// it waits. One project whose start or stop hangs must not use them all, so
// further operations for it fail fast instead of queueing without bound.
export const MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT = 16;

function normalizeRevision(value: unknown): number | undefined {
  const revision = Number(value);
  return Number.isFinite(revision) && revision >= 0
    ? Math.floor(revision)
    : undefined;
}

// Checks a requested revision against the project's current one and records a
// newer one. Synchronous, so no other lifecycle step interleaves with it.
function admitRevision({
  project_id,
  revision,
  require_revision,
  allow_unversioned,
}: {
  project_id: string;
  revision?: number;
  require_revision?: boolean;
  allow_unversioned?: boolean;
}): void {
  let current = lifecycleRevisions.get(project_id);
  if (current == null) {
    current =
      normalizeRevision(getProject(project_id)?.runtime_lifecycle_revision) ??
      0;
    lifecycleRevisions.set(project_id, current);
  }
  const requested = normalizeRevision(revision);
  if (requested == null) {
    if (require_revision || (current > 0 && !allow_unversioned)) {
      throw new Error(
        `runtime lifecycle revision required for project ${project_id}`,
      );
    }
  } else if (requested < current) {
    throw new Error(
      `stale runtime lifecycle for project ${project_id}: requested ${requested}, current ${current}`,
    );
  } else if (requested > current) {
    upsertProject({
      project_id,
      runtime_lifecycle_revision: requested,
    });
    lifecycleRevisions.set(project_id, requested);
  }
}

/** A restart gave up before its stop ran. */
export function noteAbandonedRestart(
  project_id: string,
  revision?: number,
): void {
  const abandoned = normalizeRevision(revision);
  if (
    abandoned != null &&
    abandoned > (abandonedRestarts.get(project_id) ?? -1)
  ) {
    abandonedRestarts.set(project_id, abandoned);
  }
}

function assertNoNewerRestart(project_id: string, revision?: number): void {
  const abandoned = abandonedRestarts.get(project_id);
  if (abandoned == null) return;
  const requested = normalizeRevision(revision);
  if (requested == null || requested < abandoned) {
    throw new Error(
      `stale runtime lifecycle for project ${project_id}: requested ${requested ?? "no revision"}, a restart with ${abandoned} came later`,
    );
  }
}

function busyError(project_id: string): Error {
  const running = lifecycleQueues.get(project_id)?.running;
  const what = running
    ? `${running.operation} of this project has been running for ${Math.round(
        (Date.now() - running.since) / 1000,
      )} seconds`
    : "another operation on this project is still running";
  return Object.assign(
    new Error(`${what} and has not finished; try again in a few minutes`),
    { code: 503 },
  );
}

// Waits for the caller's turn. The place is handed over directly from one
// operation to the next, so nothing gets in between.
async function takeTurn(
  queue: LifecycleQueue,
  {
    operation,
    max_wait_ms,
    onGiveUp,
  }: { operation: string; max_wait_ms?: number; onGiveUp: () => void },
): Promise<boolean> {
  const deadline =
    max_wait_ms == null ? undefined : performance.now() + max_wait_ms;
  return await new Promise<boolean>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const waiter: LifecycleWaiter = {
      admit: () => {
        clearTimeout(timer);
        // The timer can be late when the process is busy.
        if (deadline != null && performance.now() >= deadline) {
          onGiveUp();
          resolve(false);
          return false;
        }
        queue.running = { operation, since: Date.now() };
        resolve(true);
        return true;
      },
    };
    queue.waiting.push(waiter);
    if (max_wait_ms != null) {
      timer = setTimeout(() => {
        // leaves nothing behind, however long the running one still takes
        queue.waiting.splice(queue.waiting.indexOf(waiter), 1);
        onGiveUp();
        resolve(false);
      }, max_wait_ms);
    }
  });
}

// Runs fn once every earlier operation on the project has ended: at most one
// runs at a time, in the order they came. With max_wait_ms, one that waits
// longer than that fails and never runs. The running one is not disturbed and
// keeps its place, so nothing ever runs beside it, however long it takes.
export async function withProjectRuntimeLifecycle<T>({
  project_id,
  operation = "another operation",
  is_start = false,
  part_of_restart = false,
  revision,
  require_revision,
  allow_unversioned,
  max_wait_ms,
  fn,
}: {
  project_id: string;
  /** For the error of those that give up waiting: "a stop", "a start". */
  operation?: string;
  /** Must not run once a newer restart was requested, even if that gave up. */
  is_start?: boolean;
  /** The stop of a restart. */
  part_of_restart?: boolean;
  revision?: number;
  require_revision?: boolean;
  allow_unversioned?: boolean;
  /** Default: no limit. */
  max_wait_ms?: number;
  fn: () => Promise<T>;
}): Promise<T> {
  let queue = lifecycleQueues.get(project_id);
  if (queue == null) {
    queue = { waiting: [] };
    lifecycleQueues.set(project_id, queue);
  }
  const onGiveUp = () => {
    if (part_of_restart) noteAbandonedRestart(project_id, revision);
  };
  const queued = queue.waiting.length + (queue.running ? 1 : 0);
  if (queued >= MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT) {
    onGiveUp();
    throw Object.assign(
      new Error(
        `project ${project_id} has ${queued} runtime lifecycle operations waiting; try again later`,
      ),
      { code: 503 },
    );
  }
  if (queue.running == null) {
    queue.running = { operation, since: Date.now() };
  } else if (!(await takeTurn(queue, { operation, max_wait_ms, onGiveUp }))) {
    throw busyError(project_id);
  }
  try {
    if (is_start) assertNoNewerRestart(project_id, revision);
    admitRevision({
      project_id,
      revision,
      require_revision,
      allow_unversioned,
    });
    // Only now that the start's own revision is stored does it keep older
    // starts out by itself.
    if (is_start) abandonedRestarts.delete(project_id);
    return await fn();
  } finally {
    queue.running = undefined;
    let next = queue.waiting.shift();
    while (next != null && !next.admit()) next = queue.waiting.shift();
    if (next == null && lifecycleQueues.get(project_id) === queue) {
      lifecycleQueues.delete(project_id);
    }
  }
}

export async function endsWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The result of an operation for a caller that can't wait for all of it: after
// ms the caller gets the error, while the operation goes on and keeps its place.
export async function replyWithin<T>(
  operation: Promise<T>,
  ms: number,
  message: () => string,
): Promise<T> {
  if (
    await endsWithin(
      operation.catch(() => undefined),
      ms,
    )
  ) {
    return await operation;
  }
  throw Object.assign(new Error(message()), { code: 503 });
}

// For authority updates that are safe without the queue (the collaborator map,
// whose own revision keeps only the newest list): they need the restart fence,
// but waiting behind a start or stop that hangs would block agent and browser
// token issuance for the project, and pile up handlers until the host's whole
// API refuses every request.
export function applyProjectRuntimeAuthorityUpdate<T>({
  project_id,
  revision,
  fn,
}: {
  project_id: string;
  revision?: number;
  fn: () => T;
}): T {
  admitRevision({ project_id, revision });
  return fn();
}

export function resetProjectRuntimeLifecycleForTesting(): void {
  lifecycleQueues.clear();
  lifecycleRevisions.clear();
  abandonedRestarts.clear();
}

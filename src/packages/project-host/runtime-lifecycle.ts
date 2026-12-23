/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getProject, upsertProject } from "./sqlite/projects";

interface LifecycleWaiter {
  admit: () => void;
}
interface LifecycleQueue {
  /** What the project is doing now. */
  running?: { operation: string; since: number };
  waiting: LifecycleWaiter[];
}

// A project has an entry only while an operation on it runs.
const lifecycleQueues = new Map<string, LifecycleQueue>();
const lifecycleRevisions = new Map<string, number>();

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

// Keeps a newer revision of an operation that does not run after all. The hub
// already counts it, so anything older that still waits or arrives late, such
// as a delayed start from before a restart, must not run.
function keepNewerRevision(project_id: string, revision?: number): void {
  const requested = normalizeRevision(revision);
  if (requested == null) return;
  try {
    admitRevision({ project_id, revision: requested });
  } catch {
    // not newer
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
  { operation, max_wait_ms }: { operation: string; max_wait_ms?: number },
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return await new Promise<boolean>((resolve) => {
    const waiter: LifecycleWaiter = {
      admit: () => {
        clearTimeout(timer);
        queue.running = { operation, since: Date.now() };
        resolve(true);
      },
    };
    queue.waiting.push(waiter);
    if (max_wait_ms != null) {
      timer = setTimeout(() => {
        // leaves nothing behind, however long the running one still takes
        queue.waiting.splice(queue.waiting.indexOf(waiter), 1);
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
  revision,
  require_revision,
  allow_unversioned,
  max_wait_ms,
  fn,
}: {
  project_id: string;
  /** For the error of those that give up waiting: "a stop", "a start". */
  operation?: string;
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
  const queued = queue.waiting.length + (queue.running ? 1 : 0);
  if (queued >= MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT) {
    throw Object.assign(
      new Error(
        `project ${project_id} has ${queued} runtime lifecycle operations waiting; try again later`,
      ),
      { code: 503 },
    );
  }
  if (queue.running == null) {
    queue.running = { operation, since: Date.now() };
  } else if (!(await takeTurn(queue, { operation, max_wait_ms }))) {
    keepNewerRevision(project_id, revision);
    throw busyError(project_id);
  }
  try {
    admitRevision({
      project_id,
      revision,
      require_revision,
      allow_unversioned,
    });
    return await fn();
  } finally {
    queue.running = undefined;
    const next = queue.waiting.shift();
    if (next) next.admit();
    else if (lifecycleQueues.get(project_id) === queue) {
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
}

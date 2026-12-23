/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getProject, upsertProject } from "./sqlite/projects";

const lifecycleTails = new Map<string, Promise<void>>();
const lifecycleRevisions = new Map<string, number>();
const lifecycleQueued = new Map<string, number>();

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

// How long an operation waits for the ones before it. Waiting without a limit
// made every later restart of a project hang behind one stop that hung.
export const DEFAULT_LIFECYCLE_MAX_WAIT_MS = 5 * 60_000;

// What each project is doing now, for the error an operation gets that gave up
// waiting for it.
const lifecycleRunning = new Map<
  string,
  { operation: string; since: number }
>();

function busyError(project_id: string): Error {
  const running = lifecycleRunning.get(project_id);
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

// Runs fn once every earlier operation on the project has ended: at most one
// runs at a time, in the order they came. One that waits longer than
// max_wait_ms fails and never runs. The running one is not disturbed and keeps
// its place, so nothing ever runs beside it, however long it takes.
export async function withProjectRuntimeLifecycle<T>({
  project_id,
  operation = "another operation",
  revision,
  require_revision,
  allow_unversioned,
  max_wait_ms = DEFAULT_LIFECYCLE_MAX_WAIT_MS,
  fn,
}: {
  project_id: string;
  /** For the error of those that wait: "a stop", "a start". */
  operation?: string;
  revision?: number;
  require_revision?: boolean;
  allow_unversioned?: boolean;
  max_wait_ms?: number;
  fn: () => Promise<T>;
}): Promise<T> {
  const queued = lifecycleQueued.get(project_id) ?? 0;
  if (queued >= MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT) {
    throw Object.assign(
      new Error(
        `project ${project_id} has ${queued} runtime lifecycle operations waiting; try again later`,
      ),
      { code: 503 },
    );
  }
  lifecycleQueued.set(project_id, queued + 1);
  const previous = lifecycleTails.get(project_id);
  let release!: () => void;
  const own = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Ends when this one AND all before it have ended: those behind an operation
  // that gave up still wait for the one it was waiting for.
  const tail = previous ? previous.then(() => own) : own;
  lifecycleTails.set(project_id, tail);
  void tail.then(() => {
    if (lifecycleTails.get(project_id) === tail) {
      lifecycleTails.delete(project_id);
    }
  });
  try {
    if (previous && !(await endsWithin(previous, max_wait_ms))) {
      throw busyError(project_id);
    }
    admitRevision({
      project_id,
      revision,
      require_revision,
      allow_unversioned,
    });
    lifecycleRunning.set(project_id, { operation, since: Date.now() });
    try {
      return await fn();
    } finally {
      lifecycleRunning.delete(project_id);
    }
  } finally {
    const left = (lifecycleQueued.get(project_id) ?? 1) - 1;
    if (left > 0) lifecycleQueued.set(project_id, left);
    else lifecycleQueued.delete(project_id);
    release();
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
  message: string,
): Promise<T> {
  if (
    await endsWithin(
      operation.catch(() => undefined),
      ms,
    )
  ) {
    return await operation;
  }
  throw Object.assign(new Error(message), { code: 503 });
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
  lifecycleTails.clear();
  lifecycleRevisions.clear();
  lifecycleQueued.clear();
  lifecycleRunning.clear();
}

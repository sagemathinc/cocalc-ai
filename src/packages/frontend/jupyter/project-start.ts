import { once, until } from "@cocalc/util/async-utils";
import type { ProjectActiveOperationSummary } from "@cocalc/conat/hub/api/projects";

import type { ProjectState } from "@cocalc/util/db-schema/projects";
import { lite } from "@cocalc/frontend/lite";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  getProjectStartPolicyBlock,
  throwProjectStartPolicyBlock,
} from "@cocalc/frontend/projects/runtime-start-policy";

/** For so long (ms) the project may be seen neither running nor starting before the
 * hub is asked if a start is under way at all. */
export const NO_START_MS = 10_000;

/** For so long (ms) it waits at most while nobody can tell: the hub doesn't answer
 * that question, or the project stays in a state that should soon end. */
export const UNCLEAR_START_MS = 120_000;

/** (a start may follow. The hub hardly ever stores these: mostly it goes on saying
 * "running" until the project is stopped, and then "opened") */
const PASSING_STATES = ["stopping", "opening", "unarchiving"];

/** No start of the project is under way: waiting for it would never end. */
export class ProjectNotRunningError extends Error {
  constructor() {
    super(
      "The project isn't running and could not be started. Start the project, then try again.",
    );
    this.name = "ProjectNotRunningError";
  }
}

/** Starts the project if need be, and waits until it runs, or the editor is closed.
 * Throws if it can't be started, or if a start that was under way ends without it. */
export async function ensureProjectRunningForJupyter({
  redux,
  project_id,
  isClosed,
  getProjectState,
  getActiveOperation,
}: {
  redux: {
    getStore: (name: string) => {
      get_state: (project_id: string) => string | undefined;
      get?: (key: string) => any;
      getIn?: (path: string[]) => any;
    };
    getActions: (name: string) => {
      start_project: (
        project_id: string,
        opts?: { autostart?: boolean; waitForStart?: boolean },
      ) => Promise<unknown> | void;
    };
  };
  project_id: string;
  isClosed: () => boolean;
  getProjectState?: (project_id: string) => Promise<ProjectState | undefined>;
  getActiveOperation?: (
    project_id: string,
  ) => Promise<Pick<ProjectActiveOperationSummary, "action"> | null>;
}): Promise<{ initialState?: string; started: boolean; wasRunning: boolean }> {
  if (isClosed()) return { started: false, wasRunning: false };
  if (lite) {
    return { initialState: "running", started: false, wasRunning: true };
  }
  const store = redux.getStore("projects");
  // (whether the last look got an answer: a new project has no state yet)
  let answered = false;
  const getFreshProjectState = async (): Promise<string | undefined> => {
    try {
      const fresh = await (getProjectState ?? defaultGetProjectState)(
        project_id,
      );
      answered = true;
      return fresh?.state;
    } catch {
      answered = false;
      return undefined;
    }
  };
  // The state alone doesn't tell: it is "opened" or "archived" until the project's
  // host is done with what comes before "starting" (after the stop of a restart, or
  // as somebody else starts the project), which can take long on a busy host.
  const isStartUnderWay = async (): Promise<boolean | undefined> => {
    try {
      const op = await (getActiveOperation ?? defaultGetActiveOperation)(
        project_id,
      );
      return op?.action === "start" || op?.action === "restart";
    } catch {
      return undefined; // (nobody knows)
    }
  };
  const freshState = await getFreshProjectState();
  if (isClosed())
    return {
      initialState: freshState,
      started: false,
      wasRunning: freshState === "running",
    };
  const state = freshState ?? store.get_state(project_id);
  let started = false;
  if (state !== "running" && state !== "starting" && !isClosed()) {
    const accountStore = redux.getStore("account");
    const block = getProjectStartPolicyBlock({
      project: store.getIn?.(["project_map", project_id]),
      account_id: accountStore?.get?.("account_id"),
      is_admin: !!accountStore?.get?.("is_admin"),
      autostart: true,
    });
    if (block) {
      throwProjectStartPolicyBlock(block);
    }
    await redux
      .getActions("projects")
      // (throws if the start fails. But it also just returns if it starts nothing,
      //  e.g. as the project's host is down, or the store is behind and says "running")
      .start_project(project_id, { autostart: true, waitForStart: true });
    started = true;
  }
  let idleSince: number | undefined;
  let askAt = 0;
  let isPassing = false;
  await until(
    async () => {
      if (isClosed()) return true;
      let isOver = false;
      if (idleSince != null && Date.now() >= askAt) {
        // (asked before the state: a start may end in between)
        const underWay = await isStartUnderWay();
        if (isClosed()) return true;
        askAt = Date.now() + NO_START_MS;
        if (underWay) {
          idleSince = undefined;
        } else {
          isOver =
            (underWay === false && !isPassing) ||
            Date.now() - idleSince >= UNCLEAR_START_MS;
        }
      }
      const freshState = await getFreshProjectState();
      if (isClosed()) return true;
      if (
        freshState == "running" ||
        (freshState == null && store.get_state(project_id) == "running")
      ) {
        return true;
      }
      if (
        // (e.g. there is no connection)
        !answered ||
        freshState === "starting" ||
        // (another part of this page has just asked for a start)
        store.get_state(project_id) === "starting"
      ) {
        idleSince = undefined;
      } else {
        const wasPassing = isPassing;
        isPassing = PASSING_STATES.includes(freshState ?? "");
        if (idleSince == null || isPassing !== wasPassing) {
          idleSince = Date.now();
          askAt = idleSince + NO_START_MS;
        } else if (isOver) {
          throw new ProjectNotRunningError();
        }
      }
      await waitForProjectStoreChangeOrTimeout(store);
      return false;
    },
    { min: 500, max: 500 },
  );
  return { initialState: state, started, wasRunning: state === "running" };
}

async function defaultGetProjectState(
  project_id: string,
): Promise<ProjectState | undefined> {
  return await webapp_client.conat_client.hub.projects.getProjectState({
    project_id,
  });
}

async function defaultGetActiveOperation(
  project_id: string,
): Promise<ProjectActiveOperationSummary | null> {
  return await webapp_client.conat_client.hub.projects.getProjectActiveOperation(
    { project_id },
  );
}

async function waitForProjectStoreChangeOrTimeout(store): Promise<void> {
  if (store == null || typeof store.once !== "function") {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return;
  }
  // (a timeout, or a store that is closed, is just the time for another look)
  await once(store as any, "change", 500).catch(() => {});
}

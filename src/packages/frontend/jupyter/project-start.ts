import { once, until } from "@cocalc/util/async-utils";

import type { ProjectState } from "@cocalc/util/db-schema/projects";
import { lite } from "@cocalc/frontend/lite";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  getProjectStartPolicyBlock,
  throwProjectStartPolicyBlock,
} from "@cocalc/frontend/projects/runtime-start-policy";

/** For so long (ms) the project may be seen neither running nor starting before a
 * start counts as over: during a restart it is briefly stopped. */
export const NO_START_MS = 10_000;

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
  await until(
    async () => {
      if (isClosed()) return true;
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
        idleSince ??= Date.now();
        if (Date.now() - idleSince >= NO_START_MS) {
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

async function waitForProjectStoreChangeOrTimeout(store): Promise<void> {
  if (store == null || typeof store.once !== "function") {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return;
  }
  // (a timeout, or a store that is closed, is just the time for another look)
  await once(store as any, "change", 500).catch(() => {});
}

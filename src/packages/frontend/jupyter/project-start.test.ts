import { EventEmitter } from "events";

jest.mock("@cocalc/frontend/lite", () => ({ lite: false }));

import {
  ensureProjectRunningForJupyter,
  NO_START_MS,
  ProjectNotRunningError,
  UNCLEAR_START_MS,
} from "./project-start";

class ProjectsStore extends EventEmitter {
  private state: string | undefined;
  private project: any;

  constructor(state: string | undefined, project?: any) {
    super();
    this.state = state;
    this.project = project;
  }

  get_state = (_project_id: string) => this.state;
  getIn = () => this.project;

  setState(state: string) {
    this.state = state;
    this.emit("change");
  }
}

function projectStateFromStore(store: ProjectsStore) {
  return jest.fn(async () => ({ state: store.get_state("project-1") as any }));
}

describe("ensureProjectRunningForJupyter", () => {
  it("does not read disposed redux or fetch state after editor teardown", async () => {
    const getProjectState = jest.fn();
    await expect(
      ensureProjectRunningForJupyter({
        redux: undefined as any,
        project_id: "project-1",
        isClosed: () => true,
        getProjectState,
      }),
    ).resolves.toEqual({ started: false, wasRunning: false });
    expect(getProjectState).not.toHaveBeenCalled();
  });

  it("stops polling when the editor closes during the state request", async () => {
    let closed = false;
    const store = new ProjectsStore("stopped");
    const getStore = jest.fn(() => store);
    const start_project = jest.fn();
    const getProjectState = jest.fn(async () => {
      closed = true;
      return { state: "stopped" as const };
    });
    await ensureProjectRunningForJupyter({
      redux: { getStore, getActions: () => ({ start_project }) },
      project_id: "project-1",
      isClosed: () => closed,
      getProjectState,
    });
    expect(start_project).not.toHaveBeenCalled();
    expect(getProjectState).toHaveBeenCalledTimes(1);
  });

  it("reports an already running project without starting it", async () => {
    const store = new ProjectsStore("running");
    const getProjectState = projectStateFromStore(store);
    const start_project = jest.fn();

    const result = await ensureProjectRunningForJupyter({
      redux: {
        getStore: () => store as any,
        getActions: () => ({ start_project }),
      },
      project_id: "project-1",
      isClosed: () => false,
      getProjectState,
    });

    expect(start_project).not.toHaveBeenCalled();
    expect(result).toEqual({
      initialState: "running",
      started: false,
      wasRunning: true,
    });
  });

  it.each(["running", "stopped", undefined])(
    "does not read disposed state when an in-flight poll returns %s",
    async (state) => {
      let closed = false;
      const store = new ProjectsStore("starting");
      const getState = jest.spyOn(store, "get_state");
      const getStore = jest.fn(() => store);
      const start_project = jest.fn();
      let pollStarted!: () => void;
      const polling = new Promise<void>((resolve) => (pollStarted = resolve));
      let finish!: (result: any) => void;
      const stateRequest = new Promise<any>((resolve) => (finish = resolve));
      const getProjectState = jest
        .fn()
        .mockResolvedValueOnce({ state: "starting" })
        .mockImplementationOnce(() => {
          pollStarted();
          return stateRequest;
        });

      const pending = ensureProjectRunningForJupyter({
        redux: { getStore, getActions: () => ({ start_project }) },
        project_id: "project-1",
        isClosed: () => closed,
        getProjectState,
      });
      await polling;
      closed = true;
      getState.mockImplementation(() => {
        throw Error("disposed store");
      });
      finish(state == null ? undefined : { state });

      await expect(pending).resolves.toEqual({
        initialState: "starting",
        started: false,
        wasRunning: false,
      });
      expect(getState).not.toHaveBeenCalled();
      expect(getStore).toHaveBeenCalledTimes(1);
      expect(start_project).not.toHaveBeenCalled();
      expect(getProjectState).toHaveBeenCalledTimes(2);
    },
  );

  it("starts a stopped project before waiting for the notebook runtime", async () => {
    const store = new ProjectsStore("stopped");
    const getProjectState = projectStateFromStore(store);
    const start_project = jest.fn(async (_project_id: string) => {
      store.setState("starting");
      setTimeout(() => {
        store.setState("running");
      }, 0);
    });

    const result = await ensureProjectRunningForJupyter({
      redux: {
        getStore: () => store as any,
        getActions: () => ({ start_project }),
      },
      project_id: "project-1",
      isClosed: () => false,
      getProjectState,
    });

    expect(start_project).toHaveBeenCalledWith("project-1", {
      autostart: true,
      waitForStart: true,
    });
    expect(result).toEqual({
      initialState: "stopped",
      started: true,
      wasRunning: false,
    });
    expect(store.get_state("project-1")).toBe("running");
  });

  it("does not issue another start request when the project is already starting", async () => {
    const store = new ProjectsStore("starting");
    const getProjectState = projectStateFromStore(store);
    const start_project = jest.fn();
    setTimeout(() => {
      store.setState("running");
    }, 0);

    const result = await ensureProjectRunningForJupyter({
      redux: {
        getStore: () => store as any,
        getActions: () => ({ start_project }),
      },
      project_id: "project-1",
      isClosed: () => false,
      getProjectState,
    });

    expect(start_project).not.toHaveBeenCalled();
    expect(result).toEqual({
      initialState: "starting",
      started: false,
      wasRunning: false,
    });
    expect(store.get_state("project-1")).toBe("running");
  });

  it("uses fresh project state instead of stale local running state", async () => {
    const store = new ProjectsStore("running");
    const freshStates = ["stopped", "running"];
    const getProjectState = jest.fn(async () => ({
      state: (freshStates.shift() ?? "running") as any,
    }));
    const start_project = jest.fn();

    const result = await ensureProjectRunningForJupyter({
      redux: {
        getStore: () => store as any,
        getActions: () => ({ start_project }),
      },
      project_id: "project-1",
      isClosed: () => false,
      getProjectState,
    });

    expect(start_project).toHaveBeenCalledWith("project-1", {
      autostart: true,
      waitForStart: true,
    });
    expect(result).toEqual({
      initialState: "stopped",
      started: true,
      wasRunning: false,
    });
    expect(getProjectState).toHaveBeenCalledTimes(2);
  });

  it("fails if the start does, instead of waiting for good", async () => {
    // (as start_project does: it only throws if asked to wait for the outcome)
    const store = new ProjectsStore("stopped");
    const start_project = jest.fn(async (_project_id: string, opts?: any) => {
      if (opts?.waitForStart) throw Error("no such image");
    });
    await expect(
      ensureProjectRunningForJupyter({
        redux: {
          getStore: () => store as any,
          getActions: () => ({ start_project }),
        },
        project_id: "project-1",
        isClosed: () => false,
        getProjectState: projectStateFromStore(store),
      }),
    ).rejects.toThrow("no such image");
  });

  it("does not autostart when automatic starts are disabled", async () => {
    const store = new ProjectsStore("stopped", { autostart_enabled: false });
    const getProjectState = projectStateFromStore(store);
    const start_project = jest.fn();

    await expect(
      ensureProjectRunningForJupyter({
        redux: {
          getStore: () => store as any,
          getActions: () => ({ start_project }),
        },
        project_id: "project-1",
        isClosed: () => false,
        getProjectState,
      }),
    ).rejects.toThrow("Automatic starts are disabled");

    expect(start_project).not.toHaveBeenCalled();
  });

  describe("if no start is under way any more", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** Waits for a project whose state on the hub is that of `states`, each for so
     * many seconds, and "offline" is no answer. So is what the hub says is under way,
     * in `operations`: nothing, by default. */
    async function wait({
      states,
      operations = [[null, 0]],
      store = new ProjectsStore(states[0][0]),
      start_project = jest.fn(async () => false),
    }: {
      states: [string | undefined, number][];
      operations?: [string | null, number][];
      store?: ProjectsStore;
      start_project?: jest.Mock;
    }) {
      const began = Date.now();
      const ended: { after?: number; result?: any; error?: any } = {};
      const done = () => (ended.after = (Date.now() - began) / 1000);
      const now = <T>(list: [T, number][]): T => {
        let at = (Date.now() - began) / 1000;
        const [value] = list.find(([, s]) => (at -= s) < 0) ?? list.at(-1)!;
        if (value === "offline") throw Error("not connected");
        return value;
      };
      const getActiveOperation = jest.fn(async () => {
        const action = now(operations);
        return action == null ? null : { action: action as any };
      });
      void ensureProjectRunningForJupyter({
        redux: {
          getStore: () => store as any,
          getActions: () => ({ start_project }),
        },
        project_id: "project-1",
        isClosed: () => false,
        getProjectState: async () => ({ state: now(states) as any }),
        getActiveOperation,
      }).then(
        (result) => {
          ended.result = result;
          done();
        },
        (error) => {
          ended.error = error;
          done();
        },
      );
      const total = states.reduce((sum, [, s]) => sum + s, 0);
      await jest.advanceTimersByTimeAsync(total * 1000);
      return { ...ended, start_project, getActiveOperation };
    }

    const seconds = NO_START_MS / 1000;

    it.each(["stopped", "archived", undefined])(
      "ends, if nothing was started and it stays %s",
      async (state) => {
        const { error, after, start_project } = await wait({
          states: [[state, 60]],
        });
        expect(error).toBeInstanceOf(ProjectNotRunningError);
        expect(after).toBeGreaterThanOrEqual(seconds);
        expect(after).toBeLessThan(seconds + 3);
        expect(start_project).toHaveBeenCalledTimes(1);
      },
    );

    it("ends, if the start that was under way fails", async () => {
      const { error, after, start_project } = await wait({
        states: [
          ["starting", 60],
          ["opened", 60],
        ],
        // (the page has seen it end too)
        store: new ProjectsStore("opened"),
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(60 + seconds);
      expect(start_project).not.toHaveBeenCalled();
    });

    it("goes on during a slow start, and while it is stopped for a moment in a restart", async () => {
      const store = new ProjectsStore("stopped");
      const { result, error } = await wait({
        states: [
          ["starting", 600],
          ["stopped", seconds - 3],
          ["starting", 60],
          ["stopped", seconds - 3],
          ["running", 10],
        ],
        store,
      });
      expect(error).toBeUndefined();
      expect(result).toMatchObject({ initialState: "starting" });
      // (no look leaves anything behind)
      expect(store.listenerCount("change")).toBe(0);
    });

    // (the hub says "opened" or "archived" until the project's host is done with what
    //  comes before "starting")
    it.each([
      ["restart", "opened"],
      ["start", "archived"],
    ])(
      "goes on while the hub says that a %s is under way, though the project is still %s",
      async (action, state) => {
        const { result, error, getActiveOperation } = await wait({
          states: [
            ["starting", 5],
            [state, 90],
            ["starting", 20],
            ["running", 10],
          ],
          operations: [
            [action, 115],
            [null, 10],
          ],
          store: new ProjectsStore(state),
        });
        expect(error).toBeUndefined();
        expect(result).toBeTruthy();
        // (now and then, not at each look)
        expect(getActiveOperation.mock.calls.length).toBeGreaterThan(5);
        expect(getActiveOperation.mock.calls.length).toBeLessThan(10);
      },
    );

    it("ends soon after such a start has failed", async () => {
      const { error, after } = await wait({
        states: [["opened", 120]],
        operations: [
          ["restart", 60],
          [null, 60],
        ],
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(60);
      expect(after).toBeLessThan(60 + seconds + 3);
    });

    it("ends, if what is under way is a stop", async () => {
      const { error, after } = await wait({
        states: [["opened", 60]],
        operations: [["stop", 60]],
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeLessThan(seconds + 3);
    });

    it("goes on while the hub doesn't say if a start is under way", async () => {
      const { result, error } = await wait({
        states: [
          ["opened", 60],
          ["running", 10],
        ],
        operations: [["offline", 70]],
      });
      expect(error).toBeUndefined();
      expect(result).toBeTruthy();
    });

    it("ends after a while, if the hub never says if a start is under way", async () => {
      const { error, after, getActiveOperation } = await wait({
        states: [["opened", 600]],
        operations: [["offline", 600]],
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(UNCLEAR_START_MS / 1000);
      expect(after).toBeLessThan(UNCLEAR_START_MS / 1000 + seconds + 3);
      expect(getActiveOperation.mock.calls.length).toBeLessThan(15);
    });

    it("counts anew after the hub has said that a start is under way", async () => {
      const { result, error } = await wait({
        states: [
          ["opened", 360],
          ["running", 10],
        ],
        operations: [
          ["restart", 150],
          ["offline", 60],
          ["restart", 90],
          ["offline", 70],
        ],
      });
      expect(error).toBeUndefined();
      expect(result).toBeTruthy();
    });

    it("ends soon after the hub does say that no start is under way", async () => {
      const { error, after } = await wait({
        states: [["opened", 600]],
        operations: [
          ["offline", 35],
          [null, 600],
        ],
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(35);
      expect(after).toBeLessThan(35 + seconds + 3);
    });

    it.each(["stopping", "opening", "unarchiving"])(
      "goes on while it is %s",
      async (state) => {
        const { result, error } = await wait({
          states: [
            [state, 60],
            // (what comes next has its own time)
            ["opened", seconds - 3],
            ["starting", 60],
            ["running", 10],
          ],
          store: new ProjectsStore("opened"),
        });
        expect(error).toBeUndefined();
        expect(result).toBeTruthy();
      },
    );

    // (whenever in between two questions that is)
    it.each([56, 59, 62, 65, 68])(
      "gives a start time to follow after a stop that took %s seconds",
      async (stop) => {
        const { result, error } = await wait({
          states: [
            ["stopping", stop],
            ["opened", seconds - 2],
            ["running", 10],
          ],
        });
        expect(error).toBeUndefined();
        expect(result).toBeTruthy();
      },
    );

    it("ends, if it is stopped for good after a slow stop", async () => {
      const { error, after } = await wait({
        states: [
          ["stopping", 60],
          ["opened", 60],
        ],
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(60 + seconds);
      expect(after).toBeLessThan(60 + seconds + 3);
    });

    it("ends after a while, if it never gets beyond stopping", async () => {
      const { error, after } = await wait({ states: [["stopping", 600]] });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(after).toBeGreaterThanOrEqual(UNCLEAR_START_MS / 1000);
      expect(after).toBeLessThan(UNCLEAR_START_MS / 1000 + seconds + 3);
    });

    it("goes on for as long as a restart takes, also if its stop is very slow", async () => {
      const { result, error } = await wait({
        states: [
          ["stopping", 400],
          ["opened", 200],
          ["starting", 60],
          ["running", 10],
        ],
        operations: [["restart", 670]],
        store: new ProjectsStore("running"),
      });
      expect(error).toBeUndefined();
      expect(result).toBeTruthy();
    });

    it("sees that it runs, if the start ends just as the hub is asked", async () => {
      let running = false;
      const ended = ensureProjectRunningForJupyter({
        redux: {
          getStore: () => new ProjectsStore("opened") as any,
          getActions: () => ({ start_project: async () => false }),
        },
        project_id: "project-1",
        isClosed: () => false,
        getProjectState: async () => ({
          state: running ? "running" : "opened",
        }),
        getActiveOperation: async () => {
          running = true;
          return null;
        },
      }).then(
        () => "running",
        (err) => err,
      );
      await jest.advanceTimersByTimeAsync(60_000);
      expect(await ended).toBe("running");
    });

    it("looks no further, if the editor is closed as the hub is asked", async () => {
      let closed = false;
      const getProjectState = jest.fn(async () => {
        if (closed) throw Error("looked at a closed editor's project");
        return { state: "opened" as const };
      });
      let looks = 0;
      const ended = ensureProjectRunningForJupyter({
        redux: {
          getStore: () => new ProjectsStore("opened") as any,
          getActions: () => ({ start_project: async () => false }),
        },
        project_id: "project-1",
        isClosed: () => closed,
        getProjectState,
        getActiveOperation: async () => {
          closed = true;
          looks = getProjectState.mock.calls.length;
          return null;
        },
      });
      await jest.advanceTimersByTimeAsync(60_000);
      await expect(ended).resolves.toMatchObject({ initialState: "opened" });
      expect(getProjectState).toHaveBeenCalledTimes(looks);
    });

    it("goes on while a start that this page asked for isn't seen on the hub yet", async () => {
      const { result, error } = await wait({
        states: [
          ["stopped", 60],
          ["running", 10],
        ],
        store: new ProjectsStore("starting"),
      });
      expect(error).toBeUndefined();
      expect(result).toBeTruthy();
    });

    it("goes on without a connection", async () => {
      const { result, error } = await wait({
        states: [
          ["starting", 5],
          ["offline", 120],
          ["running", 10],
        ],
        store: new ProjectsStore("stopped"),
      });
      expect(error).toBeUndefined();
      expect(result).toBeTruthy();
    });

    // (the page may wait only because it refreshes something in the background, and
    //  that must not start a project that was just stopped)
    it("is asked for once only, also if the page notices late that it has stopped", async () => {
      const store = new ProjectsStore("running");
      setTimeout(() => store.setState("stopped"), 3000);
      const { error, start_project } = await wait({
        states: [["stopped", 60]],
        store,
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(start_project).toHaveBeenCalledTimes(1);
    });

    it("ends, if the page goes on taking it for running", async () => {
      const { error, start_project } = await wait({
        states: [["stopped", 60]],
        store: new ProjectsStore("running"),
      });
      expect(error).toBeInstanceOf(ProjectNotRunningError);
      expect(start_project).toHaveBeenCalledTimes(1);
    });
  });
});

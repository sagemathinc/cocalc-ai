import { mintPodmanLaunchPolicy } from "@cocalc/backend/podman/launch-policy-mint";
import {
  PodmanLaunchRefused,
  setPodmanPinnedRuntime,
} from "@cocalc/backend/podman/launch-policy";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  containedPodmanEnv,
  runContainedSandboxCommand,
} from "./sandbox-command-containment";

const mockSpawn = jest.fn();
const mockExecFile = jest.fn();
jest.mock("node:child_process", () => ({
  spawn: (...args) => mockSpawn(...args),
  execFile: (...args) => mockExecFile(...args),
}));
jest.mock("@cocalc/backend/podman/env", () => ({
  podmanEnv: () => ({ PATH: "/usr/bin" }),
}));

// a policy as the launch gate makes it for an exec into the container
const execPolicy = (container: string) =>
  mintPodmanLaunchPolicy({
    kind: "exec-project",
    verb: "exec",
    usernsArgs: [],
    container,
  });

function fixture(onCleanupConfirmed?: () => void) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn(),
  });
  mockSpawn.mockReturnValue(child);
  const controller = new AbortController();
  const output = jest.fn();
  const result = runContainedSandboxCommand({
    project_id: "00000000-0000-4000-8000-000000000001",
    args: ["exec", "project-fixture", "command"],
    policy: execPolicy("project-fixture"),
    signal: controller.signal,
    timeoutMs: 10000,
    onOutput: output,
    onCleanupConfirmed,
  });
  const frame = (value) => child.stdout.write(JSON.stringify(value) + "\n");
  const jobId = mockSpawn.mock.calls.at(-1)[1][4];
  const scope = `job-${process.pid}-1-42-2-999999999999-${jobId}`;
  return { child, controller, output, result, frame, scope };
}

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

test("uses the trusted helper and requires its final cleanup proof", async () => {
  const { child, result, frame, output } = fixture();
  expect(mockSpawn.mock.calls[0][0]).toBe("sudo");
  expect(mockSpawn.mock.calls[0][1]).toContain("supervise-project-job");
  frame({
    type: "output",
    stream: "stdout",
    data: Buffer.from("build\n").toString("base64"),
  });
  frame({ type: "exit", code: 7, cleanup: true });
  child.emit("close", 0);
  expect(await result).toMatchObject({ code: 7, cleanupConfirmed: true });
  expect(output).toHaveBeenCalledWith("stdout", "build\n");
});

test("project output cannot forge cleanup proof; transport success is not cleanup", async () => {
  const { child, result, frame } = fixture();
  frame({
    type: "output",
    stream: "stdout",
    data: Buffer.from('{"type":"exit","code":0,"cleanup":true}\n').toString(
      "base64",
    ),
  });
  child.emit("close", 0);
  expect(await result).toMatchObject({ code: null, cleanupConfirmed: false });
});

test("cancel ends the lease; a killed transport never claims cleanup", async () => {
  jest.useFakeTimers();
  const { child, result, controller } = fixture();
  controller.abort();
  expect(child.stdin.writableEnded).toBe(true);
  // Not while the helper may still be cleaning up: lock wait and scope kill
  // within its 30 s output drain.
  await jest.advanceTimersByTimeAsync(44_999);
  expect(child.kill).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  child.emit("close", null, "SIGKILL");
  expect(await result).toMatchObject({ cleanupConfirmed: false });
});

test("deadline ends the lease and waits for authoritative cleanup", async () => {
  jest.useFakeTimers();
  const { child, result, frame } = fixture();
  await jest.advanceTimersByTimeAsync(10000);
  expect(child.stdin.writableEnded).toBe(true);
  frame({ type: "exit", code: 130, cleanup: true });
  child.emit("close", 0);
  expect(await result).toMatchObject({ code: 130, cleanupConfirmed: true });
});

test("malformed, truncated and post-proof frames fail closed", async () => {
  for (const payload of [
    "not-json\n",
    '{"type":',
    '{"type":"exit","code":0,"cleanup":true}\n{}\n',
  ]) {
    const { child, result } = fixture();
    child.stdout.write(payload);
    child.emit("close", 0);
    expect(await result).toMatchObject({ cleanupConfirmed: false });
  }
});

test("UTF-8 is decoded across independently framed byte chunks", async () => {
  const { child, result, frame, output } = fixture();
  const bytes = Buffer.from("\u{1F600}");
  for (const byte of bytes)
    frame({
      type: "output",
      stream: "stdout",
      data: Buffer.from([byte]).toString("base64"),
    });
  frame({ type: "exit", code: 0, cleanup: true });
  child.emit("close", 0);
  await result;
  expect(output.mock.calls.map((call) => call[1]).join("")).toBe("\u{1F600}");
});

test("missing helper cannot fall back to unsupervised execution", async () => {
  const { child, result } = fixture();
  child.emit("error", Error("missing helper"));
  child.emit("close", 1);
  expect(await result).toMatchObject({ cleanupConfirmed: false, code: null });
  expect(mockSpawn).toHaveBeenCalledTimes(1);
});

test("a refused admission is an ordinary failure, not a cleanup fence", async () => {
  jest.useFakeTimers();
  for (const frames of [[{ type: "rejected", reason: "host-busy" }], []]) {
    const confirmed = jest.fn();
    const { child, result, frame } = fixture(confirmed);
    for (const value of frames) frame(value);
    // A current helper says why; an old one exits nonzero with no frame.
    child.emit("close", 1);
    const value = await result;
    expect(value).toMatchObject({ code: null, cleanupConfirmed: true });
    expect(value.stderr).toMatch(/not started.*Nothing ran; try again/);
    if (frames.length) expect(value.stderr).toContain("busy");
    expect(confirmed).toHaveBeenCalledTimes(1);
  }
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockExecFile).not.toHaveBeenCalled();
});

test("cancelling while admission waits is a refusal, not a cleanup fence", async () => {
  jest.useFakeTimers();
  const confirmed = jest.fn();
  const { child, controller, result, frame } = fixture(confirmed);
  controller.abort();
  // The helper sees stdin end during its lock wait and refuses, well before
  // the 20 s SIGKILL fallback.
  expect(child.stdin.writableEnded).toBe(true);
  frame({ type: "rejected", reason: "cancelled" });
  child.emit("close", 1);
  const value = await result;
  expect(value).toMatchObject({ code: null, cleanupConfirmed: true });
  expect(value.stderr).toContain("cancelled");
  expect(confirmed).toHaveBeenCalledTimes(1);
});

test("a rejection cannot follow or precede other frames, and must be known", async () => {
  jest.useFakeTimers();
  const cases = [
    (frame, scope) => {
      frame({ type: "scope", scope });
      frame({ type: "rejected", reason: "host-busy" });
    },
    (frame) => {
      frame({ type: "rejected", reason: "host-busy" });
      frame({ type: "exit", code: 0, cleanup: true });
    },
    (frame) => frame({ type: "rejected", reason: "anything the helper says" }),
    (frame) => {
      frame({ type: "output", stream: "stderr", data: "" });
      frame({ type: "rejected", reason: "host-busy" });
    },
  ];
  for (const write of cases) {
    // No recovery callback: a retained scope would leak into later tests.
    const { child, result, frame, scope } = fixture();
    write(frame, scope);
    child.emit("close", 1);
    expect(await result).toMatchObject({ cleanupConfirmed: false });
  }
});

test("only a helper that exited by itself without a scope proves nothing ran", async () => {
  for (const close of [[0], [null, "SIGKILL"]]) {
    const confirmed = jest.fn();
    const { child, result } = fixture(confirmed);
    child.emit("close", ...close);
    expect(await result).toMatchObject({ cleanupConfirmed: false });
    expect(confirmed).not.toHaveBeenCalled();
  }
});

test("cancellation before admission needs no scope and does not spawn", async () => {
  const abort = new AbortController();
  abort.abort();
  expect(
    await runContainedSandboxCommand({
      project_id: "fixture",
      args: ["exec", "x", "true"],
      policy: execPolicy("x"),
      signal: abort.signal,
      timeoutMs: 1000,
      onOutput: jest.fn(),
    }),
  ).toMatchObject({ code: 130, cleanupConfirmed: true });
  expect(mockSpawn).not.toHaveBeenCalled();
});

test("recovery requires an exact trusted proof and retries errors without secrets", async () => {
  jest.useFakeTimers();
  const confirmed = jest.fn();
  const { child, result, frame, scope } = fixture(confirmed);
  frame({ type: "scope", scope });
  child.emit("close", 1);
  expect(await result).toMatchObject({ cleanupConfirmed: false });
  const proof = { project_id: "00000000-0000-4000-8000-000000000001", scope };
  const responses = [
    [
      Error("privileged diagnostic must not escape"),
      JSON.stringify({ confirmed: [proof] }),
    ],
    [null, ""], // An old/missing helper or mere exit success is not a proof.
    [null, '{"confirmed":[]}'],
    [null, '{"confirmed":'],
    [
      null,
      JSON.stringify({
        confirmed: [{ ...proof, project_id: "another-project" }],
      }),
    ],
    [
      null,
      JSON.stringify({
        confirmed: [{ ...proof, scope: scope.replace("-42-", "-43-") }],
      }),
    ],
    [null, JSON.stringify({ confirmed: [proof] })],
  ];
  mockExecFile.mockImplementation((command, args, options, callback) => {
    expect(command).toBe("sudo");
    expect(args).toEqual([
      "-n",
      "/usr/local/sbin/cocalc-runtime-storage",
      "confirm-project-job-cleanup",
    ]);
    expect(options).toMatchObject({ timeout: 30_000, maxBuffer: 65536 });
    const stdin = new PassThrough();
    stdin.on("data", (data) => {
      expect(JSON.parse(data.toString())).toEqual({ jobs: [proof] });
      callback(...responses.shift()!);
    });
    return { stdin };
  });
  // The first check runs soon after the job, then every 30 seconds.
  await jest.advanceTimersByTimeAsync(5_000);
  expect(mockExecFile).toHaveBeenCalledTimes(1);
  expect(confirmed).not.toHaveBeenCalled();
  for (let i = 0; i < 5; i++) {
    await jest.advanceTimersByTimeAsync(30_000);
    expect(confirmed).not.toHaveBeenCalled();
  }
  await jest.advanceTimersByTimeAsync(30_000);
  expect(confirmed).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockExecFile).toHaveBeenCalledTimes(7);
});

test("untrusted output and mismatched scope identities cannot obtain a recovery handle", async () => {
  jest.useFakeTimers();
  for (const mode of ["output", "owner", "job"]) {
    const confirmed = jest.fn();
    const { child, result, frame, scope } = fixture(confirmed);
    if (mode === "output")
      frame({
        type: "output",
        stream: "stdout",
        data: Buffer.from(JSON.stringify({ type: "scope", scope })).toString(
          "base64",
        ),
      });
    else
      frame({
        type: "scope",
        scope:
          mode === "owner"
            ? scope.replace(`job-${process.pid}-`, "job-0-")
            : scope.slice(0, -1) + "x",
      });
    child.emit("close", 0);
    expect(await result).toMatchObject({ cleanupConfirmed: false });
    await jest.advanceTimersByTimeAsync(30_000);
    expect(confirmed).not.toHaveBeenCalled();
  }
  expect(mockExecFile).not.toHaveBeenCalled();
});

test("recovery polling never overlaps a stalled privileged query, and abandons it", async () => {
  jest.useFakeTimers();
  const confirmed = jest.fn();
  const { child, result, frame, scope } = fixture(confirmed);
  frame({ type: "scope", scope });
  child.emit("close", 1);
  await result;
  const finish: (() => void)[] = [];
  const queries: (EventEmitter & { kill: jest.Mock })[] = [];
  mockExecFile.mockImplementation((_command, _args, _options, callback) => {
    const stdin = new PassThrough();
    stdin.on("data", (data) => {
      finish.push(() =>
        callback(
          null,
          JSON.stringify({ confirmed: JSON.parse(data.toString()).jobs }),
        ),
      );
    });
    const query = Object.assign(new EventEmitter(), { stdin, kill: jest.fn() });
    queries.push(query);
    return query;
  });
  // The query at 5 s never settles: after 45 s it is abandoned and asked to
  // stop (sudo relays SIGTERM to the helper; SIGKILL would orphan it).
  await jest.advanceTimersByTimeAsync(49_999);
  expect(mockExecFile).toHaveBeenCalledTimes(1);
  expect(queries[0].kill).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(queries[0].kill).toHaveBeenCalledWith("SIGTERM");
  // An abandoned query's late reply proves nothing.
  finish[0]();
  await jest.advanceTimersByTimeAsync(0);
  expect(confirmed).not.toHaveBeenCalled();
  // No other query starts while the abandoned one may still run: here it
  // exits 20 s after SIGTERM.
  await jest.advanceTimersByTimeAsync(20_000);
  expect(mockExecFile).toHaveBeenCalledTimes(1);
  queries[0].emit("exit", null, "SIGTERM");
  expect(queries[0].kill).not.toHaveBeenCalledWith("SIGKILL");
  // The next 30 s check asks again.
  await jest.advanceTimersByTimeAsync(20_000);
  expect(mockExecFile).toHaveBeenCalledTimes(2);
  finish[1]();
  queries[1].emit("exit", 0, null);
  await jest.advanceTimersByTimeAsync(0);
  expect(confirmed).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockExecFile).toHaveBeenCalledTimes(2);
});

test("an abandoned recheck that ignores SIGTERM cannot stop recovery for good", async () => {
  jest.useFakeTimers();
  const confirmed = jest.fn();
  const { child, result, frame, scope } = fixture(confirmed);
  frame({ type: "scope", scope });
  child.emit("close", 1);
  await result;
  const finish: (() => void)[] = [];
  const queries: (EventEmitter & { kill: jest.Mock })[] = [];
  mockExecFile.mockImplementation((_command, _args, _options, callback) => {
    const stdin = new PassThrough();
    stdin.on("data", (data) => {
      finish.push(() =>
        callback(
          null,
          JSON.stringify({ confirmed: JSON.parse(data.toString()).jobs }),
        ),
      );
    });
    const query = Object.assign(new EventEmitter(), { stdin, kill: jest.fn() });
    queries.push(query);
    return query;
  });
  // Abandoned at 50 s; it never exits (stuck in the kernel).
  await jest.advanceTimersByTimeAsync(50_000);
  expect(queries[0].kill).toHaveBeenCalledWith("SIGTERM");
  await jest.advanceTimersByTimeAsync(29_999);
  expect(queries[0].kill).not.toHaveBeenCalledWith("SIGKILL");
  expect(mockExecFile).toHaveBeenCalledTimes(1);
  // After the 30 s grace: sudo is killed and recovery resumes at the next
  // check.
  await jest.advanceTimersByTimeAsync(1);
  expect(queries[0].kill).toHaveBeenCalledWith("SIGKILL");
  await jest.advanceTimersByTimeAsync(10_000);
  expect(mockExecFile).toHaveBeenCalledTimes(2);
  finish[1]();
  queries[1].emit("exit", 0, null);
  await jest.advanceTimersByTimeAsync(0);
  expect(confirmed).toHaveBeenCalledTimes(1);
});

test("a proof whose callback throws does not lose the other proofs", async () => {
  jest.useFakeTimers();
  const delivered: string[] = [];
  const first = fixture(() => {
    delivered.push("first");
    throw Error("callback failed");
  });
  first.frame({ type: "scope", scope: first.scope });
  first.child.emit("close", 1);
  await first.result;
  const second = fixture(() => delivered.push("second"));
  second.frame({ type: "scope", scope: second.scope });
  second.child.emit("close", 1);
  await second.result;
  mockExecFile.mockImplementation((_command, _args, _options, callback) => {
    const stdin = new PassThrough();
    stdin.on("data", (data) =>
      callback(
        null,
        JSON.stringify({ confirmed: JSON.parse(data.toString()).jobs }),
      ),
    );
    return { stdin };
  });
  await jest.advanceTimersByTimeAsync(5_000);
  expect(delivered).toEqual(["first", "second"]);
  // Both were proven: nothing is left to recheck.
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockExecFile).toHaveBeenCalledTimes(1);
});

test("contained Podman cannot move itself into the user's systemd session", () => {
  expect(containedPodmanEnv()).toEqual({
    PATH: "/usr/bin",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null/cocalc-no-user-bus",
  });
});

describe("off keep-id, a managed exec is refused before the helper runs", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  afterEach(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    setPodmanPinnedRuntime(undefined);
  });
  const run = () =>
    runContainedSandboxCommand({
      project_id: "00000000-0000-4000-8000-000000000001",
      args: ["exec", "project-fixture", "command"],
      policy: execPolicy("project-fixture"),
      signal: new AbortController().signal,
      timeoutMs: 10000,
      onOutput: jest.fn(),
    });

  it.each(["separate", "invalid-mode"])("mode %s", (mode) => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = mode;
    expect(run).toThrow(PodmanLaunchRefused);
    expect(run).toThrow("Managed commands are not available on this host yet.");
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("a pinned runtime refuses it too (the helper can't carry the pin)", () => {
    delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    setPodmanPinnedRuntime("/usr/local/libexec/cocalc/crun");
    expect(run).toThrow(PodmanLaunchRefused);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("keep-id with no pin runs the helper as before", () => {
    delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    fixture();
    expect(mockSpawn.mock.calls[0][0]).toBe("sudo");
  });
});

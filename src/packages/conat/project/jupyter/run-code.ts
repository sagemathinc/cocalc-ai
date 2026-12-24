/*
Tests are in

packages/backend/conat/test/juypter/run-code.test.s

*/

import { type Client as ConatClient } from "@cocalc/conat/core/client";
import {
  type ConatSocketServer,
  type ServerSocket,
} from "@cocalc/conat/socket";
import { EventIterator } from "@cocalc/util/event-iterator";
import type { KernelStatus } from "@cocalc/conat/project/api/jupyter";
import { getLogger } from "@cocalc/conat/logger";
import { recordServiceAdmissionDenial } from "@cocalc/conat/admission/denials";
import { Throttle } from "@cocalc/util/throttle";
import {
  JupyterRunInput,
  type JupyterInputPrompt,
  type JupyterInputRequest,
} from "./run-input";
import {
  canonicalJupyterLiveRunPath,
  getJupyterLiveRun,
  jupyterLiveRunKey,
  jupyterLiveRunPage,
  JupyterLiveRunWriter,
  openJupyterLiveRunStore,
  jupyterLiveRunSubject,
  pruneJupyterLiveRuns,
  splitJupyterLiveRunMessages,
  type JupyterLiveRunBatch,
  type JupyterLiveRunLimits,
  type JupyterLiveRunPage,
} from "@cocalc/conat/project/jupyter/live-run";
import { DataEncoding, decode, encode } from "@cocalc/conat/core/codec";
const MAX_MSGS_PER_SECOND = parseInt(
  process.env.COCALC_JUPYTER_MAX_MSGS_PER_SECOND ?? "20",
);
export const JUPYTER_BATCH_SEQUENCE_HEADER = "jupyter-batch-sequence";
const SOCKET_KEEP_ALIVE = parsePositiveInt(
  process.env.COCALC_JUPYTER_SOCKET_KEEP_ALIVE,
  25_000,
);
const SOCKET_KEEP_ALIVE_TIMEOUT = parsePositiveInt(
  process.env.COCALC_JUPYTER_SOCKET_KEEP_ALIVE_TIMEOUT,
  10_000,
);
const MAX_ACTIVE_RUNS = parsePositiveInt(
  process.env.COCALC_JUPYTER_MAX_ACTIVE_RUNS,
  8,
);
const MAX_ACTIVE_SOCKETS = parsePositiveInt(
  process.env.COCALC_JUPYTER_MAX_ACTIVE_SOCKETS,
  64,
);
const logger = getLogger("conat:project:jupyter:run-code");
const LIVE_RUN_REPLAY_GRACE_MS = 60_000;
// More than the project keeps for replay.
const MAX_LARGE_BATCH_BYTES = 64 * 1024 * 1024;
// How long an encoded large batch is kept, while somebody reads it in pieces.
const FRAGMENT_CACHE_MS = 15_000;

function getSubject({ project_id }: { project_id: string }) {
  return `jupyter.project-${project_id}.0`;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? "", 10);
  if (Number.isFinite(n) && n > 0) {
    return n;
  }
  return fallback;
}

let runIdCounter = 0;
function nextRunId(): string {
  runIdCounter += 1;
  return `run-${Date.now().toString(36)}-${runIdCounter.toString(36)}`;
}

export interface InputCell {
  id: string;
  input: string;
  output?: { [n: string]: OutputMessage | null } | null;
  state?: "done" | "busy" | "run";
  exec_count?: number | null;
  start?: number | null;
  end?: number | null;
  cell_type?: "code";
}

export interface OutputMessage {
  // id = id of the cell
  id?: string;
  // application-level run id for dropping stale messages.
  run_id?: string;
  // explicit lifecycle marker used by frontend/backend handlers.
  lifecycle?: LifecycleMessageType;
  // everything below is exactly from Jupyter
  metadata?;
  content?;
  buffers?;
  msg_type?: string;
  done?: boolean;
  more_output?: boolean;
  output_truncated?: boolean;
}

export interface JupyterRunAck {
  run_id: string;
  server_received_at_ms: number;
}

export type LifecycleMessageType =
  | "run_start"
  | "run_done"
  | "cell_start"
  | "cell_done";

const LIFECYCLE_MSG_TYPES = new Set<LifecycleMessageType>([
  "run_start",
  "run_done",
  "cell_start",
  "cell_done",
]);

function getLifecycleType(
  mesg: OutputMessage | undefined,
): LifecycleMessageType | null {
  const lifecycle = mesg?.lifecycle;
  if (
    typeof lifecycle === "string" &&
    LIFECYCLE_MSG_TYPES.has(lifecycle as any)
  ) {
    return lifecycle as LifecycleMessageType;
  }
  const msg_type = mesg?.msg_type;
  if (
    typeof msg_type === "string" &&
    LIFECYCLE_MSG_TYPES.has(msg_type as any)
  ) {
    return msg_type as LifecycleMessageType;
  }
  return null;
}

function isLifecycleMessage(mesg: OutputMessage | undefined): boolean {
  return getLifecycleType(mesg) != null;
}

function normalizeOutputMessage(
  mesg: OutputMessage,
  run_id: string,
): OutputMessage {
  const normalized: OutputMessage =
    mesg.run_id === run_id ? mesg : { ...mesg, run_id };
  const lifecycle = getLifecycleType(normalized);
  if (lifecycle == null) {
    return normalized;
  }
  if (normalized.lifecycle === lifecycle && normalized.msg_type === lifecycle) {
    return normalized;
  }
  return { ...normalized, lifecycle, msg_type: lifecycle };
}

function isCoalescableStreamMessage(mesg: OutputMessage | undefined): boolean {
  if (mesg == null || mesg.msg_type !== "stream") return false;
  if (isLifecycleMessage(mesg)) return false;
  if (mesg.more_output || mesg.done) return false;
  if (typeof mesg.id !== "string") return false;
  if (mesg.buffers != null && mesg.buffers.length > 0) return false;
  const content = mesg.content;
  if (content == null || typeof content !== "object") return false;
  if (typeof content.name !== "string") return false;
  if (typeof content.text !== "string") return false;
  return true;
}

function cloneOutputMessage(mesg: OutputMessage): OutputMessage {
  const content =
    mesg.content != null && typeof mesg.content === "object"
      ? { ...mesg.content }
      : mesg.content;
  const metadata =
    mesg.metadata != null && typeof mesg.metadata === "object"
      ? { ...mesg.metadata }
      : mesg.metadata;
  return {
    ...mesg,
    content,
    metadata,
    buffers: Array.isArray(mesg.buffers) ? [...mesg.buffers] : mesg.buffers,
  };
}

function appendOutputMessage(
  output: OutputMessage[],
  mesg: OutputMessage,
): boolean {
  const prev = output[output.length - 1];
  if (
    isCoalescableStreamMessage(prev) &&
    isCoalescableStreamMessage(mesg) &&
    prev.run_id === mesg.run_id &&
    prev.id === mesg.id &&
    prev.content.name === mesg.content.name
  ) {
    prev.content.text += mesg.content.text;
    return false;
  }
  output.push(cloneOutputMessage(mesg));
  return true;
}

function coalesceOutputBatch(mesgs: OutputMessage[]): OutputMessage[] {
  const output: OutputMessage[] = [];
  for (const mesg of mesgs) {
    appendOutputMessage(output, mesg);
  }
  return output;
}

export interface RunOptions {
  // syncdb path
  path: string;
  // array of input cells to run
  cells: InputCell[];
  // application-level id used for cross-layer timing correlation
  run_id?: string;
  // if true do not halt running the cells, even if one fails with an error
  noHalt?: boolean;
  // the socket is used for raw_input, to communicate between the client
  // that initiated the request and the server.
  socket: ServerSocket;
  stdin?: (prompt: JupyterInputPrompt) => Promise<string>;
}

type JupyterCodeRunner = (
  opts: RunOptions,
) => Promise<AsyncGenerator<OutputMessage, void, unknown>>;

interface OutputHandler {
  process: (mesg: OutputMessage) => void;
  done: () => void;
}

type CreateOutputHandler = (opts: {
  path: string;
  cells: InputCell[];
}) => OutputHandler;

export function jupyterServer({
  client,
  project_id,
  // run takes a path and cells to run and returns an async iterator
  // over the outputs.
  run,
  // outputHandler takes a path and returns an OutputHandler, which can be
  // used to process the output and include it in the notebook.  It is used
  // as a fallback in case the client that initiated running cells is
  // disconnected, so output won't be lost.
  outputHandler,
  mirrorOutputHandler = false,
  getKernelStatus,
  maxActiveRuns = MAX_ACTIVE_RUNS,
  maxActiveSockets = MAX_ACTIVE_SOCKETS,
  liveRunLimits,
}: {
  client: ConatClient;
  project_id: string;
  run: JupyterCodeRunner;
  outputHandler?: CreateOutputHandler;
  mirrorOutputHandler?: boolean;
  getKernelStatus: (opts: { path: string }) => Promise<KernelStatus>;
  maxActiveRuns?: number;
  maxActiveSockets?: number;
  // how much is kept for those who connect later
  liveRunLimits?: Partial<JupyterLiveRunLimits>;
}) {
  const subject = getSubject({ project_id });
  const server: ConatSocketServer = client.socket.listen(subject, {
    keepAlive: SOCKET_KEEP_ALIVE,
    keepAliveTimeout: SOCKET_KEEP_ALIVE_TIMEOUT,
  });
  logger.debug("server: listening on ", { subject });
  const moreOutput: { [path: string]: { [id: string]: any[] } } = {};
  let activeRuns = 0;
  let activeSockets = 0;
  let activeReplayReads = 0;
  // Reading a large batch in pieces must not encode all of it for each piece.
  let largeBatch: { id: string; data: Uint8Array } | undefined;
  let largeBatchTimer: ReturnType<typeof setTimeout> | undefined;
  const encodeBatch = (batch: JupyterLiveRunBatch): Uint8Array => {
    const id = `${batch.path}\n${batch.id}`;
    if (largeBatch?.id !== id) {
      largeBatch = {
        id,
        data: encode({ encoding: DataEncoding.MsgPack, mesg: batch }),
      };
    }
    clearTimeout(largeBatchTimer);
    largeBatchTimer = setTimeout(() => {
      largeBatch = undefined;
    }, FRAGMENT_CACHE_MS);
    largeBatchTimer.unref?.();
    return largeBatch.data;
  };
  const runInputs = new Map<string, JupyterRunInput>();
  const inputKey = (path: unknown, runId: unknown) => {
    if (
      typeof path !== "string" ||
      path.length > 4096 ||
      typeof runId !== "string" ||
      !runId ||
      runId.length > 256
    )
      throw Error("invalid run input target");
    return jupyterLiveRunKey({
      path: canonicalJupyterLiveRunPath(path),
      run_id: runId,
    });
  };
  server.once("closed", () => {
    for (const input of runInputs.values()) input.close();
    runInputs.clear();
    clearTimeout(largeBatchTimer);
    largeBatch = undefined;
  });

  server.on("connection", (socket: ServerSocket) => {
    if (activeSockets >= maxActiveSockets) {
      recordServiceAdmissionDenial({
        surface: "jupyter-run-code",
        source: "project-service",
        limit: "COCALC_JUPYTER_MAX_ACTIVE_SOCKETS",
        current: activeSockets,
        maximum: maxActiveSockets,
        reason: "jupyter socket active cap reached",
        subject,
        project_id,
      });
      logger.warn("rejecting jupyter socket; active socket cap reached", {
        active: activeSockets,
        max: maxActiveSockets,
        subject,
      });
      socket.end();
      return;
    }
    activeSockets += 1;
    logger.debug("server: got new connection", {
      id: socket.id,
      subject: socket.subject,
    });

    socket.on("request", async (mesg) => {
      const { data } = mesg;
      const { cmd, path } = data;
      if (cmd === "get-input" || cmd === "answer-input") {
        try {
          const input = runInputs.get(inputKey(path, data.run_id));
          if (cmd === "get-input") mesg.respondSync(input?.get() ?? null);
          else {
            if (!input) throw Error("run input is unavailable");
            mesg.respondSync({
              status: input.answer(data.request_id, data.answer),
            });
          }
        } catch (err) {
          mesg.respondSync(null, { headers: { error: `${err}` } });
        }
      } else if (cmd === "get-run") {
        if (activeReplayReads >= maxActiveRuns) {
          mesg.respondSync(null, {
            headers: { error: "jupyter replay service is busy" },
          });
          return;
        }
        activeReplayReads++;
        try {
          if (
            typeof path !== "string" ||
            path.length > 4096 ||
            typeof data.run_id !== "string" ||
            !data.run_id ||
            data.run_id.length > 256
          ) {
            throw Error("invalid run replay target");
          }
          const store = await openJupyterLiveRunStore({
            client,
            project_id,
            path,
          });
          try {
            const snapshot = getJupyterLiveRun(store, data.run_id);
            mesg.respondSync(
              snapshot == null
                ? null
                : jupyterLiveRunPage(
                    snapshot,
                    data.after_seq,
                    data.limit,
                    data.fragment_offset,
                    encodeBatch,
                  ),
            );
          } finally {
            store.close();
          }
        } catch (err) {
          mesg.respondSync(null, { headers: { error: `${err}` } });
        } finally {
          activeReplayReads--;
        }
      } else if (cmd == "more") {
        logger.debug("more output ", { id: data.id });
        mesg.respondSync(moreOutput[path]?.[data.id]);
      } else if (cmd == "get-kernel-status") {
        mesg.respondSync(await getKernelStatus({ path }));
      } else if (cmd == "run") {
        const { cells, noHalt, limit } = data;
        const run_id =
          typeof data.run_id == "string" ? data.run_id : nextRunId();
        if (activeRuns >= maxActiveRuns) {
          const error = "jupyter run service is busy";
          recordServiceAdmissionDenial({
            surface: "jupyter-run-code",
            source: "project-service",
            limit: "COCALC_JUPYTER_MAX_ACTIVE_RUNS",
            current: activeRuns,
            maximum: maxActiveRuns,
            reason: error,
            subject,
            project_id,
            path,
            key: run_id,
          });
          logger.warn(error, {
            active: activeRuns,
            max: maxActiveRuns,
            path,
            socket_id: socket.id,
          });
          mesg.respondSync(null, { headers: { error } });
          return;
        }
        let key: string;
        try {
          key = inputKey(path, run_id);
          if (runInputs.has(key)) throw Error("run is already active");
        } catch (err) {
          mesg.respondSync(null, { headers: { error: `${err}` } });
          return;
        }
        const input = new JupyterRunInput();
        runInputs.set(key, input);
        try {
          activeRuns += 1;
          mesg.respondSync({
            run_id,
            server_received_at_ms: Date.now(),
          } satisfies JupyterRunAck);
          if (moreOutput[path] == null) {
            moreOutput[path] = {};
          }
          logger.debug("run request", {
            run_id,
            path,
            cells: cells?.length,
            limit,
            noHalt,
            socket_id: socket.id,
          });
          await handleRequest({
            client,
            project_id,
            run_id,
            socket,
            run,
            outputHandler,
            mirrorOutputHandler,
            path,
            cells,
            noHalt,
            limit,
            moreOutput: moreOutput[path],
            liveRunLimits,
            isActiveRun: (id) => runInputs.has(inputKey(path, id)),
            stdin: (prompt: JupyterInputPrompt) => {
              const result = input.request(prompt);
              const request = input.get()!;
              // Legacy delivery and authenticated recovery compete for the same
              // pending request. A lost socket leaves it available until expiry.
              if (socket.state !== "ready") return result;
              const delivery = new AbortController();
              const stopDelivery = () => delivery.abort();
              void result.then(stopDelivery, stopDelivery);
              void socket
                .request(
                  { type: "stdin", ...request },
                  {
                    timeout: Math.max(1, request.expires_at - Date.now()),
                    signal: delivery.signal,
                  },
                )
                .then(({ data }) => {
                  input.answer(request.request_id, data);
                })
                .catch(() => {});
              return result;
            },
          });
        } catch (err) {
          logger.debug("server: failed to handle execute request -- ", err);
          if (socket.state != "closed") {
            try {
              logger.debug("sending to client: ", {
                headers: { error: `${err}` },
              });
              socket.write(null, { headers: { foo: "bar", error: `${err}` } });
            } catch (err) {
              // an error trying to report an error shouldn't crash everything
              logger.debug("WARNING: unable to send error to client", err);
            }
          }
        } finally {
          input.close();
          runInputs.delete(key);
          activeRuns -= 1;
        }
      } else {
        const error = `Unknown command '${cmd}'`;
        logger.debug(error);
        mesg.respondSync(null, { headers: { error } });
      }
    });

    socket.on("closed", () => {
      logger.debug("socket closed", { id: socket.id });
      activeSockets -= 1;
    });
  });

  return server;
}

async function handleRequest({
  client,
  project_id,
  run_id,
  socket,
  run,
  outputHandler,
  mirrorOutputHandler,
  path,
  cells,
  noHalt,
  limit,
  moreOutput,
  liveRunLimits,
  isActiveRun,
  stdin,
}: {
  client: ConatClient;
  project_id: string;
  run_id: string;
  socket: ServerSocket;
  run: JupyterCodeRunner;
  outputHandler?: CreateOutputHandler;
  mirrorOutputHandler: boolean;
  path: string;
  cells: InputCell[];
  noHalt?: boolean;
  limit?: number;
  moreOutput: { [id: string]: any[] };
  liveRunLimits?: Partial<JupyterLiveRunLimits>;
  isActiveRun: (run_id: string) => boolean;
  stdin?: (prompt: JupyterInputPrompt) => Promise<string>;
}) {
  const startedAt = Date.now();
  let firstMesgAt: number | null = null;
  let totalMesgs = 0;
  let totalBatches = 0;
  let enobufs = 0;
  let fallbackActivated = false;
  let fallbackReplayed = 0;
  let fallbackProcessed = 0;
  let moreOutputBuffered = 0;
  let summaryError: string | undefined;
  let firstClientBatchFastLane = false;
  let socketClosedDuringRun = false;
  let firstClientWriteAt: number | null = null;
  let firstLivePublishAt: number | null = null;
  const liveRunPath = canonicalJupyterLiveRunPath(path);
  const liveRunSubject = jupyterLiveRunSubject({
    project_id,
    path: liveRunPath,
  });
  const liveRunStore = await openJupyterLiveRunStore({
    client,
    project_id,
    path: liveRunPath,
  });
  // In the background: a run doesn't wait for this.
  void pruneJupyterLiveRuns(liveRunStore, isActiveRun, liveRunLimits).catch(
    (err) => {
      logger.debug("deleting output of earlier runs failed", {
        path,
        error: `${err}`,
      });
    },
  );
  const runner = await run({ path, cells, noHalt, socket, run_id, stdin });
  const output: OutputMessage[] = [];
  // The limit is for each cell: with one count for the whole run, "Run All"
  // showed no output at all of the cells after the limit was reached.
  const visibleCount = new Map<string, number>();
  const atLimit = new Set<string>();
  for (const cell of cells) {
    moreOutput[cell.id] = [];
  }
  const liveRun = new JupyterLiveRunWriter(
    liveRunStore,
    { path: liveRunPath, run_id },
    liveRunLimits,
  );
  logger.debug(
    `handleRequest to evaluate ${cells.length} cells with limit=${limit} for path=${path}`,
  );

  const throttle = new Throttle<OutputMessage>(MAX_MSGS_PER_SECOND);
  let unhandledClientWriteError: any = undefined;
  let writeQueue: Promise<void> = Promise.resolve();
  let livePublishQueue: Promise<void> = Promise.resolve();
  // returns the sequence number
  const publishLiveBatch = (mesgs: OutputMessage[]): number => {
    if (firstLivePublishAt == null) {
      firstLivePublishAt = Date.now();
    }
    const batch = liveRun.add(mesgs);
    livePublishQueue = livePublishQueue.then(async () => {
      await client.publish(liveRunSubject, batch);
    });
    return batch.seq;
  };
  const writeBatchToClient = async (
    mesgs: OutputMessage[],
    opts?: { fastLane?: boolean },
  ) => {
    if (mesgs.length == 0) {
      return;
    }
    // (so that each of them fits into a page when it is read again, except if
    // a single output is larger)
    for (const part of splitJupyterLiveRunMessages(
      coalesceOutputBatch(mesgs),
    )) {
      await writePartToClient(part, opts);
    }
  };
  const writePartToClient = async (
    coalescedMesgs: OutputMessage[],
    opts?: { fastLane?: boolean },
  ) => {
    totalBatches += 1;
    const headers = {
      [JUPYTER_BATCH_SEQUENCE_HEADER]: publishLiveBatch(coalescedMesgs),
    };
    if (socket.state == "closed") {
      return;
    }
    try {
      if (firstClientWriteAt == null) {
        firstClientWriteAt = Date.now();
      }
      socket.write(coalescedMesgs, { headers });
      if (opts?.fastLane) {
        firstClientBatchFastLane = true;
      }
    } catch (err) {
      if (err.code == "ENOBUFS") {
        enobufs += 1;
        // wait for the over-filled socket to finish writing out data.
        await socket.drain();
        socket.write(coalescedMesgs, { headers });
        if (opts?.fastLane) {
          firstClientBatchFastLane = true;
        }
      } else {
        unhandledClientWriteError = err;
      }
    }
  };
  const enqueueWriteBatch = (
    mesgs: OutputMessage[],
    opts?: { fastLane?: boolean },
  ) => {
    writeQueue = writeQueue.then(async () => {
      await writeBatchToClient(mesgs, opts);
    });
    return writeQueue;
  };
  throttle.on("data", (mesgs) => {
    void enqueueWriteBatch(mesgs);
  });
  const handleVisibleMesg = async (mesg: OutputMessage) => {
    if (socket.state != "closed" && unhandledClientWriteError) {
      throw unhandledClientWriteError;
    }
    const wasAppended = appendOutputMessage(output, mesg);
    if (isLifecycleMessage(mesg)) {
      const lifecycle = getLifecycleType(mesg);
      if (lifecycle == "cell_done" || lifecycle == "run_done") {
        // Keep completion lifecycle in the same throttled stream as output
        // so done events cannot overtake buffered output.
        throttle.write(mesg);
        return;
      }
      await enqueueWriteBatch([mesg], { fastLane: totalBatches == 0 });
      return;
    }
    if (typeof mesg.id != "string") {
      return;
    }
    if (wasAppended) {
      visibleCount.set(mesg.id, (visibleCount.get(mesg.id) ?? 0) + 1);
    }
    if (
      mesg.output_truncated ||
      limit == null ||
      (visibleCount.get(mesg.id) ?? 0) < limit
    ) {
      if (totalBatches == 0) {
        // Fast-lane the very first output batch for lower latency.
        // We keep existing throttling for all subsequent output.
        await enqueueWriteBatch([mesg], { fastLane: true });
      } else {
        throttle.write(mesg);
      }
    } else {
      if (!atLimit.has(mesg.id)) {
        // only once: more output of a stream doesn't change the count
        atLimit.add(mesg.id);
        throttle.write({
          id: mesg.id,
          run_id,
          more_output: true,
        });
        moreOutput[mesg.id] = [];
      }
      if (moreOutput[mesg.id] == null) {
        moreOutput[mesg.id] = [];
      }
      appendOutputMessage(moreOutput[mesg.id], mesg);
      moreOutputBuffered += 1;
    }
  };

  try {
    let backendHandler: OutputHandler | null = null;
    let outputProcess: ((mesg: OutputMessage) => void) | null = null;
    const ensureHandler = () => {
      if (backendHandler != null && outputProcess != null) {
        return;
      }
      if (outputHandler == null) {
        throw Error("no output handler available");
      }
      backendHandler = outputHandler({ path, cells });
      if (backendHandler == null) {
        throw Error("bug -- outputHandler must return a handler");
      }
      outputProcess = (mesg) => {
        if (backendHandler == null) return;
        const lifecycle = getLifecycleType(mesg);
        if (lifecycle != null) {
          if (lifecycle == "cell_start" && typeof mesg.id == "string") {
            backendHandler.process({
              id: mesg.id,
              content: { execution_state: "busy" },
            });
          } else if (lifecycle == "cell_done" && typeof mesg.id == "string") {
            backendHandler.process({ id: mesg.id, done: true });
          }
          fallbackProcessed += 1;
          return;
        }
        if (typeof mesg.id != "string") {
          fallbackProcessed += 1;
          return;
        }
        backendHandler.process(mesg);
        fallbackProcessed += 1;
      };
    };

    if (mirrorOutputHandler && outputHandler != null) {
      ensureHandler();
    }

    for await (const mesg0 of runner) {
      const mesg = normalizeOutputMessage(mesg0, run_id);
      totalMesgs += 1;
      if (firstMesgAt == null) {
        firstMesgAt = Date.now();
      }
      if (socket.state == "closed") {
        socketClosedDuringRun = true;
        // client socket has closed -- the backend server must take over!
        if (backendHandler == null || outputProcess == null) {
          fallbackActivated = true;
          logger.debug("socket closed -- server must handle output");
          ensureHandler();
          fallbackReplayed += output.length;
          for (const prev of output) {
            outputProcess!(prev);
          }
          output.length = 0;
        }
      }
      const activeProcess = outputProcess as
        | ((mesg: OutputMessage) => void)
        | null;
      if (
        activeProcess != null &&
        (mirrorOutputHandler || socket.state == "closed")
      ) {
        activeProcess(mesg);
      }
      await handleVisibleMesg(mesg);
    }
    // no errors happened, so close up and flush and
    // remaining data immediately:
    const activeHandler = backendHandler as OutputHandler | null;
    activeHandler?.done();
    throttle.flush();
    await writeQueue;
    liveRun.finish();
    if (socket.state != "closed") {
      socket.write(null);
    }
    void livePublishQueue.catch((err) => {
      logger.debug("live replay publish failed after direct completion", {
        run_id,
        path,
        error: `${err}`,
      });
    });
  } catch (err) {
    summaryError = `${err}`;
    liveRun.finish();
    throw err;
  } finally {
    throttle.close();
    const cleanupTimer = setTimeout(async () => {
      try {
        await liveRun.remove();
      } catch {
        // ignore cleanup failures for ephemeral replay state
      } finally {
        liveRunStore.close();
      }
    }, LIVE_RUN_REPLAY_GRACE_MS);
    cleanupTimer.unref?.();
    logger.debug("run summary", {
      run_id,
      path,
      cells: cells.length,
      limit: limit ?? null,
      duration_ms: Date.now() - startedAt,
      first_message_ms:
        firstMesgAt == null ? null : Math.max(0, firstMesgAt - startedAt),
      first_client_write_ms:
        firstClientWriteAt == null
          ? null
          : Math.max(0, firstClientWriteAt - startedAt),
      first_live_publish_ms:
        firstLivePublishAt == null
          ? null
          : Math.max(0, firstLivePublishAt - startedAt),
      total_messages: totalMesgs,
      total_batches: totalBatches,
      more_output_buffered: moreOutputBuffered,
      first_batch_fast_lane: firstClientBatchFastLane,
      fallback_activated: fallbackActivated || socketClosedDuringRun,
      fallback_replayed: fallbackReplayed,
      fallback_processed: fallbackProcessed,
      enobufs,
      socket_state: socket.state,
      error: summaryError,
    });
  }
}

export class JupyterRunTransportError extends Error {
  readonly code = "JUPYTER_RUN_TRANSPORT_LOST";
  constructor(readonly run_id: string) {
    super(
      "Jupyter output connection closed before completion; the run may still be executing",
    );
    this.name = "JupyterRunTransportError";
  }
}

export class JupyterRunIterator extends EventIterator<OutputMessage[]> {
  private sequences = new WeakMap<OutputMessage[], number>();
  // Undefined means a legacy or discontinuous stream cannot be resumed safely.
  public replayCursor: number | undefined = 0;

  constructor(
    ...args: ConstructorParameters<typeof EventIterator<OutputMessage[]>>
  ) {
    super(...args);
    const include = this.filter;
    this.filter = (batch) => {
      if (!include(batch)) return false;
      if (batch.length > 0) {
        const sequence = this.sequences.get(batch);
        this.sequences.delete(batch);
        // EventIterator filters at consumption, not enqueue. Canceled queues
        // must not advance the cursor past output the caller never received.
        this.replayCursor =
          this.replayCursor != null && sequence === this.replayCursor + 1
            ? sequence
            : undefined;
      }
      return true;
    };
  }

  recordSequence(batch: OutputMessage[], sequence: unknown): void {
    if (typeof sequence === "string" && /^[1-9][0-9]*$/.test(sequence)) {
      sequence = Number(sequence);
    }
    if (Number.isSafeInteger(sequence) && (sequence as number) > 0) {
      this.sequences.set(batch, sequence as number);
    }
  }
}

export class JupyterClient {
  private iter?: EventIterator<OutputMessage[]>;
  private activeRunId?: string;
  public readonly socket;
  constructor(
    private client: ConatClient,
    private subject: string,
    private path: string,
    private stdin: (opts: {
      id: string;
      prompt: string;
      password?: boolean;
    }) => Promise<string>,
  ) {
    this.socket = this.client.socket.connect(this.subject);
    const endIterator = () => {
      if (this.iter != null && !this.iter.ended && this.activeRunId != null) {
        this.iter.cancel(new JupyterRunTransportError(this.activeRunId));
      }
    };
    this.socket.once("closed", endIterator);
    this.socket.once("close", endIterator);
    // Reauthorization may never succeed after revocation. Do not leave a run
    // iterator waiting for a reconnect, or mistake transport loss for completion.
    this.socket.on("disconnected", endIterator);
    this.socket.on("request", async (mesg) => {
      const { data } = mesg;
      try {
        switch (data.type) {
          case "stdin":
            await mesg.respond(await this.stdin(data));
            return;
          default:
            console.warn(`Jupyter: got unknown message type '${data.type}'`);
            await mesg.respond(
              new Error(`unknown message type '${data.type}'`),
            );
        }
      } catch (err) {
        console.warn("error responding to jupyter request", err);
      }
    });
  }

  close = () => {
    try {
      this.iter?.end();
      delete this.iter;
      this.socket.close();
    } catch {}
  };

  moreOutput = async (id: string) => {
    const { data } = await this.socket.request({
      cmd: "more",
      path: this.path,
      id,
    });
    return data;
  };

  // Retained output only: null means unavailable/expired, not "never executed".
  // done marks stream termination; callers must inspect output for execution errors.
  getRun = async (
    run_id: string,
    options: { after_seq?: number; limit?: number } = {},
    requestOptions?: { timeout?: number },
  ): Promise<JupyterLiveRunPage | null> => {
    const read = async (
      fragment_offset: number,
    ): Promise<JupyterLiveRunPage | null> => {
      const { data } = await this.socket.request(
        {
          cmd: "get-run",
          path: this.path,
          run_id,
          ...options,
          fragment_offset,
        },
        requestOptions,
      );
      return data;
    };
    let page = await read(0);
    if (page?.fragment == null) return page;
    // The next batch is larger than a page: get all of it.
    const { seq, total } = page.fragment;
    if (!(total <= MAX_LARGE_BATCH_BYTES)) {
      throw Error("run replay of a large output is too large");
    }
    const data = new Uint8Array(total);
    let received = 0;
    while (true) {
      const fragment = page?.fragment;
      if (
        page == null ||
        fragment == null ||
        fragment.seq !== seq ||
        fragment.total !== total ||
        fragment.offset !== received ||
        fragment.data.length === 0 ||
        received + fragment.data.length > total
      ) {
        throw Error("run replay of a large output was interrupted");
      }
      data.set(fragment.data, received);
      received += fragment.data.length;
      if (received === total) break;
      page = await read(received);
    }
    const { fragment: _, ...rest } = page;
    // (has_more: there can be more after it, which the next page tells)
    return {
      ...rest,
      batches: [decode({ encoding: DataEncoding.MsgPack, data })],
      next_seq: seq,
      has_more: true,
    };
  };

  getKernelStatus = async (options?: {
    timeout?: number;
  }): Promise<KernelStatus> => {
    const { data } = await this.socket.request(
      {
        cmd: "get-kernel-status",
        path: this.path,
      },
      options,
    );
    return data;
  };

  getInput = async (
    run_id: string,
    options?: { timeout?: number },
  ): Promise<JupyterInputRequest | null> => {
    const { data } = await this.socket.request(
      { cmd: "get-input", path: this.path, run_id },
      options,
    );
    return data;
  };

  answerInput = async (
    run_id: string,
    request_id: string,
    answer: string,
    options?: { timeout?: number },
  ): Promise<{ status: "accepted" | "already-accepted" }> => {
    const { data } = await this.socket.request(
      { cmd: "answer-input", path: this.path, run_id, request_id, answer },
      options,
    );
    return data;
  };

  run = (
    cells: InputCell[],
    opts: {
      noHalt?: boolean;
      limit?: number;
      run_id?: string;
      waitForAck?: boolean;
      onAck?: (ack: JupyterRunAck) => void;
    } = {},
  ) => {
    const effectiveRunId = opts.run_id ?? nextRunId();
    if (this.iter) {
      // one evaluation at a time -- starting a new one ends the previous one.
      // Each client browser has a separate instance of JupyterClient, so
      // a properly implemented frontend client would never hit this.
      this.iter.end();
      delete this.iter;
    }
    const iter = new JupyterRunIterator(this.socket, "data", {
      map: (args) => {
        if (args[1]?.error) {
          iter.throw(Error(args[1].error));
          return [];
        }
        if (args[0] == null) {
          iter.end();
          return [];
        } else {
          const batch = args[0];
          const filtered = Array.isArray(batch)
            ? batch.filter((mesg) => mesg?.run_id === effectiveRunId)
            : [];
          if (filtered.length == 0) {
            return [];
          }
          iter.recordSequence(
            filtered,
            args[1]?.[JUPYTER_BATCH_SEQUENCE_HEADER],
          );
          return filtered;
        }
      },
    });
    this.iter = iter;
    this.activeRunId = effectiveRunId;
    // get rid of any fields except id and input from the cells, since, e.g.,
    // if there is a lot of output in a cell, there is no need to send that to the backend.
    const cells1 = cells.map(({ id, input }) => {
      return { id, input };
    });
    const { waitForAck = true, onAck, ...requestOpts0 } = opts;
    const requestOpts = {
      ...requestOpts0,
      run_id: effectiveRunId,
    };
    const request = this.socket.request({
      cmd: "run",
      ...requestOpts,
      path: this.path,
      cells: cells1,
    });
    void request.then(
      (resp) => {
        const data = resp?.data;
        if (data != null && typeof data === "object") {
          onAck?.(data as JupyterRunAck);
        }
      },
      () => {
        // The request error is handled below by the awaited request or iterator.
      },
    );
    if (waitForAck) {
      return request.then(() => iter);
    }
    // Important latency optimization: optionally don't wait for the
    // request/response ack before returning the iterator. This lets the caller
    // start consuming output immediately and can remove one RTT from the
    // critical path.
    void request.catch((err) => {
      if (this.iter === iter && !iter.ended) {
        iter.throw(err);
      }
    });
    return Promise.resolve(iter);
  };
}

export function jupyterClient(opts: {
  path: string;
  project_id: string;
  client: ConatClient;
  stdin?: (opts: {
    id: string;
    prompt: string;
    password?: boolean;
  }) => Promise<string>;
}): JupyterClient {
  const subject = getSubject(opts);
  return new JupyterClient(
    opts.client,
    subject,
    opts.path,
    opts.stdin ?? (async () => "stdin not implemented"),
  );
}

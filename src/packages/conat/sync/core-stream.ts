/*
core-stream.ts  = the Core Stream data structure for conat.

This is the core data structure that easy-to-use ephemeral and persistent
streams and kv stores are built on.  It is NOT meant to be super easy and
simple to use, with save in the background. Instead, operations
are async, and the API is complicated. We build dkv, dstream, akv, etc. on
top of this with a much friendly API.

NOTE: unlike in conat, in kv mode, the keys can be any utf-8 string.
We use the subject to track communication involving this stream, but
otherwise it has no relevant to the keys.   Conat's core pub/sub/request/
reply model is very similar to NATS, but the analogue of Jetstream is
different because I don't find Jetstream useful at all, and find this
much more useful.

DEVELOPMENT:

~/cocalc/src/packages/backend$ node

   require('@cocalc/backend/conat'); a = require('@cocalc/conat/sync/core-stream'); s = await a.cstream({name:'test'})

*/

import { EventEmitter } from "events";
import { MissingSeqs } from "./missing-seqs";
import {
  Message,
  type Headers,
  messageData,
  decode,
} from "@cocalc/conat/core/client";
import { isNumericString } from "@cocalc/util/misc";
import refCache from "@cocalc/util/refcache";
import type { Client } from "@cocalc/conat/core/client";
import jsonStableStringify from "json-stable-stringify";
import type {
  SetOperation,
  DeleteOperation,
  MetadataOperation,
  CheckpointsOperation,
  ChangefeedOperation,
  StoredMessage,
  Configuration,
  StreamCheckpoints,
  CheckpointUpdate,
  StreamCheckpoint,
} from "@cocalc/conat/persist/storage";
import type { Changefeed } from "@cocalc/conat/persist/client";
export type { Configuration };
import { posix } from "path";
import {
  type StorageOptions,
  type PersistStreamClient,
  stream as persist,
  type SetOptions,
  type GetAllInfo,
} from "@cocalc/conat/persist/client";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { once, until } from "@cocalc/util/async-utils";
import { type PartialInventory } from "@cocalc/conat/persist/storage";
import { getLogger } from "@cocalc/conat/logger";
import type { JSONValue } from "@cocalc/util/types";
import type { RegisteredRecoverableResource } from "@cocalc/conat/recovery/scheduler";

const logger = getLogger("sync:core-stream");

const PUBLISH_MANY_BATCH_SIZE = 500;

const DEFAULT_GET_ALL_TIMEOUT = 30_000;
const PERSIST_RECOVERY_WAIT_SLICE_MS = 1_000;
// Missing seqs are fetched in requests of at most this many seqs.
const MISSING_FETCH_BATCH = 1_000;
const GET_ALL_RETRY_START = 1_500;
const GET_ALL_RETRY_MAX = 30_000;
const GET_ALL_RETRY_DECAY = 1.5;

const log = (..._args) => {};
//const log = console.log;

function isClosedPersistError(err: unknown): boolean {
  if (err instanceof Error) {
    return err.message.toLowerCase() === "closed";
  }
  return `${err ?? ""}`.toLowerCase() === "closed";
}

// when this many bytes of key:value have been changed (so need to be freed),
// we do a garbage collection pass.
export const KEY_GC_THRESH = 10 * 1e6;

// NOTE: when you do delete this.deleteKv(key), we ensure the previous
// messages with the given key is completely deleted from sqlite, and
// also create a *new* lightweight tombstone. That tombstone has this
// ttl, which defaults to DEFAULT_TOMBSTONE_TTL (one day), so the tombstone
// itself will be removed after 1 day.  The tombstone is only needed for
// clients that go offline during the delete, then come back, and replay the
// partial log of what was missed.  Such clients should reset if the
// offline time is longer than DEFAULT_TOMBSTONE_TTL.
// This only happens if allow_msg_ttl is configured to true, which is
// done with dkv, but not on by default otherwise.
export const DEFAULT_TOMBSTONE_TTL = 24 * 60 * 60 * 1000; // 1 day

export interface RawMsg extends Message {
  timestamp: number;
  seq: number;
  key?: string;
}

export interface ChangeEvent<T> {
  mesg?: T;
  raw?: Partial<RawMsg>;
  key?: string;
  prev?: T;
  msgID?: string;
}

export interface HistoryGapEvent {
  requested_start_seq: number;
  effective_start_seq: number;
  oldest_retained_seq?: number;
  newest_retained_seq?: number;
}

export type RecoveryState =
  | "ready"
  | "disconnected"
  | "recovering"
  | "paused"
  | "closed";

export type CoreStreamInitPhase =
  | "init_start"
  | "persist_client_created"
  | "persist_socket_connect_start"
  | "persist_socket_get_server_id_start"
  | "persist_socket_get_server_id_done"
  | "persist_socket_subscribe_start"
  | "persist_socket_subscribe_done"
  | "persist_socket_connect_command_start"
  | "persist_socket_connect_command_done"
  | "persist_socket_ready"
  | "persist_changefeed_start"
  | "persist_changefeed_done"
  | "persist_get_all_start"
  | "persist_get_all_done"
  | "persist_request_many_start"
  | "persist_request_many_subscribed"
  | "persist_request_many_first_chunk"
  | "persist_request_many_done"
  | "persist_config_start"
  | "persist_config_done"
  | "listen_started"
  | "init_done";

export type CoreStreamInitPhaseReporter = (
  phase: CoreStreamInitPhase,
  details?: { [key: string]: string | number | boolean | undefined },
) => void;

const HEADER_PREFIX = "CN-";

export const COCALC_TOMBSTONE_HEADER = `${HEADER_PREFIX}Tombstone`;
export const COCALC_STREAM_HEADER = `${HEADER_PREFIX}Stream`;
export const COCALC_OPTIONS_HEADER = `${HEADER_PREFIX}Options`;

export interface CoreStreamOptions {
  // what it's called
  name: string;
  // where it is located -- this is who **owns the resource**, which
  // may or may not being who is accessing it.
  account_id?: string;
  project_id?: string;
  host_id?: string;
  config?: Partial<Configuration>;
  // only load historic messages starting at the given seq number.
  start_seq?: number;
  // optionally start bootstrap from the seq stored in this named checkpoint.
  start_checkpoint?: string;
  // the persist instance (see getPersistInstance) that start_seq or
  // start_checkpoint came from; if the stream's instance is now different
  // they mean nothing there, and the stream is read from the start.
  start_instance?: string | null;

  ephemeral?: boolean;
  sync?: boolean;

  client?: Client;

  noCache?: boolean;
  bootstrapRetry?: boolean;

  // the name of the cluster of persistence servers to use -- this is
  // by default SERVICE from conat/persist/util.ts.  Set it to something
  // else to use special different servers, e.g., we use a different service
  // for sharing cluster state date, where the servers are ephemeral and
  // there is one for each node.
  service?: string;
  // The identity the persist service is asked as, when it isn't the one the
  // storage path belongs to: a project host's board manager writes a
  // project's board stream as the hub (conat/persist/board-policy.ts).
  persistUser?: User;

  initPhaseReporter?: CoreStreamInitPhaseReporter;
}

function requireSyncClient<T extends { client?: Client }>(
  options: T,
  name: string,
): T & { client: Client } {
  if (options.client == null) {
    throw Error(`${name}: client must be specified`);
  }
  return options as T & { client: Client };
}

export interface User {
  account_id?: string;
  project_id?: string;
  host_id?: string;
}

export function storagePath({
  account_id,
  project_id,
  host_id,
  name,
}: User & { name: string }) {
  let userPath;
  if (account_id) {
    userPath = `accounts/${account_id}`;
  } else if (project_id) {
    userPath = `projects/${project_id}`;
  } else if (host_id) {
    userPath = `hosts/${host_id}`;
  } else {
    userPath = "hub";
  }
  // This is a persistence protocol key, not a host filesystem path.
  return posix.join(userPath, name);
}

const stats = {
  created: 0,
  closed: 0,
  active: 0,
  syncFromPersistRuns: 0,
  syncFromPersistRetries: 0,
  listenLoops: 0,
  listenRecoveries: 0,
  missingRecoveryRuns: 0,
  missingRecoveryRetries: 0,
  // probes made finding where an older message goes (binary search)
  insertSearchSteps: 0,
};

export function getCoreStreamDebugStats() {
  return { ...stats };
}

export class CoreStream<T = any> extends EventEmitter {
  public readonly name: string;

  private pendingConfigOptions?: Partial<Configuration>;
  private currentConfig?: Configuration;
  private currentMetadata?: JSONValue;
  private currentCheckpoints?: StreamCheckpoints;
  private _start_seq?: number;
  private _start_checkpoint?: string;

  // don't do "this.raw=" or "this.messages=" anywhere in this class
  // because dstream directly references the public raw/messages.
  public readonly raw: RawMsg[] = [];
  public readonly messages: T[] = [];
  public readonly kv: { [key: string]: { mesg: T; raw: RawMsg } } = {};
  private kvChangeBytes = 0;

  // this msgID's is ONLY used in ephemeral mode by the leader.
  private readonly msgIDs = new Set<any>();
  // lastSeq used by clients to keep track of what they have received; if one
  // is skipped they reconnect starting with the last one they didn't miss.
  private lastSeq: number = 0;
  private lastValueByKey = new Map<string, T>();
  // IMPORTANT: user here means the *owner* of the resource, **NOT** the
  // client who is accessing it!  For example, a stream of edits of a file
  // in a project has user {project_id} even if it is being accessed by
  // an account.
  private user: User;
  private persistUser?: User;
  private storage: StorageOptions;
  private client?: Client;
  private persistClient: PersistStreamClient;
  private changefeed?: Changefeed;
  private service?: string;
  private initPhaseReporter?: CoreStreamInitPhaseReporter;
  private initStartedAtMs?: number;
  private recoveryState: RecoveryState = "recovering";
  private recoveryPaused = false;
  private listening = false;
  private listenPromise?: Promise<void>;
  private listenGeneration = 0;
  private restartingChangefeed = false;
  private recoveryRegistration?: RegisteredRecoverableResource;
  private readonly bootstrapRetry: boolean;

  constructor({
    name,
    project_id,
    account_id,
    host_id,
    config,
    start_seq,
    start_checkpoint,
    start_instance,
    ephemeral = false,
    sync,
    client,
    service,
    persistUser,
    initPhaseReporter,
    bootstrapRetry = true,
  }: CoreStreamOptions) {
    super();
    logger.debug("constructor", name);
    stats.created += 1;
    stats.active += 1;
    if (client == null) {
      throw Error("client must be specified");
    }
    this.client = client;
    this.service = service;
    this.user = { account_id, project_id, host_id };
    this.persistUser = persistUser;
    this.name = name;
    this.storage = {
      path: storagePath({ account_id, project_id, host_id, name }),
      ephemeral,
      sync,
    };
    this._start_seq = start_seq;
    this._start_checkpoint = start_checkpoint;
    this._start_instance = start_instance;
    this.requestedConfig = { ...(config ?? {}) };
    this.bootstrapRetry = bootstrapRetry;
    this.pendingConfigOptions = config;
    this.initPhaseReporter = initPhaseReporter;
    this.recoveryRegistration = this.client.recoveryScheduler.registerResource({
      canRecover: () => !this.recoveryPaused && !this.isClosed(),
      isConnected: () => this.getRecoveryState() === "ready",
      recover: async ({ force, reason } = {}) => {
        await this.recoverNow({ force, reason: reason ?? "scheduler" });
      },
    });
    return new Proxy(this, {
      get(target, prop) {
        return typeof prop == "string" && isNumericString(prop)
          ? target.get(parseInt(prop))
          : target[String(prop)];
      },
    });
  }

  private initialized = false;
  private initDone = false;
  private persistInstanceResets = 0;
  private _start_instance?: string | null;
  // the persist instance this stream's state came from: undefined before the
  // first read, null if the server sends none (see PersistStreamClient)
  private persistInstance?: string | null;
  // every configuration this stream has asked for, so it can be applied again
  // to a new instance of an ephemeral stream, which starts with defaults
  private requestedConfig: Partial<Configuration> = {};
  // set from that reset until the configuration is applied again; a failed
  // attempt keeps it, and recovery tries again
  private configReapplyPending = false;
  // meanwhile writes wait at this gate, so none land under the defaults; it
  // opens when the configuration is applied, or after a bound
  private writeGate?: {
    promise: Promise<void>;
    open: () => void;
  };
  private hasPendingConfigChanges = () =>
    this.pendingConfigOptions != null &&
    Object.keys(this.pendingConfigOptions).length > 0;

  private emitInitPhase = (
    phase: CoreStreamInitPhase,
    details?: { [key: string]: string | number | boolean | undefined },
  ) => {
    this.initPhaseReporter?.(phase, {
      name: this.name,
      component_elapsed_ms:
        this.initStartedAtMs == null
          ? undefined
          : Math.max(0, Date.now() - this.initStartedAtMs),
      ...(details ?? {}),
    });
  };

  private setRecoveryState = (next: RecoveryState) => {
    if (this.recoveryState === next) {
      return;
    }
    this.recoveryState = next;
    this.emit("recovery-state", next);
    if (next === "disconnected") {
      this.emit("disconnected");
    } else if (next === "recovering") {
      this.emit("recovering");
    } else if (next === "paused") {
      this.emit("paused");
    } else if (next === "ready") {
      this.emit("recovered");
    }
  };

  getRecoveryState = (): RecoveryState => this.recoveryState;

  private requestRecovery = ({
    reason = "recover",
    resetBackoff = false,
  }: {
    reason?: string;
    resetBackoff?: boolean;
  } = {}) => {
    if (this.recoveryPaused || this.isClosed()) {
      return;
    }
    this.setRecoveryState("recovering");
    this.recoveryRegistration?.requestRecovery({ reason, resetBackoff });
  };

  // Until init finishes, its own retry loops are the recovery: a full
  // recoverNow() would emit the bootstrap history as live changes and report
  // ready before init does.  So during init just reconnect the persist client.
  private recoverPersistDisconnect = () => {
    if (!this.initDone) {
      void this.persistClient
        ?.recoverNow({ reason: "persist_disconnected" })
        .catch(() => {});
      return;
    }
    this.requestRecovery({ reason: "persist_disconnected" });
  };

  // The persist client is shared by every stream on this path, so it may have
  // disconnected before we subscribed.  Then we never see the event, and if
  // the stream that did see it closes, nobody else recovers it.
  private recoverIfPersistDisconnected = () => {
    if (
      !this.recoveryPaused &&
      this.persistClient?.getRecoveryState() === "disconnected"
    ) {
      this.recoverPersistDisconnect();
    }
  };

  private startListen = () => {
    if (this.listening || this.isClosed()) {
      return;
    }
    this.listening = true;
    const generation = ++this.listenGeneration;
    const promise = this.listen(generation);
    this.listenPromise = promise;
    void promise.finally(() => {
      if (this.listenPromise === promise) {
        this.listenPromise = undefined;
      }
    });
  };

  init = async () => {
    if (this.initialized) {
      throw Error("init can only be called once");
    }
    this.initialized = true;
    this.initStartedAtMs = Date.now();
    this.emitInitPhase("init_start");
    if (this.client == null) {
      throw Error("CoreStream.init: client must be specified");
    }
    this.persistClient = persist({
      client: this.client,
      user: this.persistUser ?? this.user,
      storage: this.storage,
      service: this.service,
      registerRecoveryWithScheduler: false,
      initReporter: (phase, details) => {
        this.emitInitPhase(phase as CoreStreamInitPhase, details);
      },
    });
    this.emitInitPhase("persist_client_created");
    this.persistClient.on("error", (err) => {
      if (!process.env.COCALC_TEST_MODE) {
        console.log(`WARNING: persistent stream issue -- ${err}`);
      }
    });
    this.persistClient.on("disconnected", () => {
      if (this.isClosed()) {
        return;
      }
      this.setRecoveryState("disconnected");
      if (this.recoveryPaused) {
        this.setRecoveryState("paused");
        return;
      }
      if (this.initDone) {
        this.requestRecovery({ reason: "persist_disconnected" });
      }
      // else: init's retry loops reconnect the persist client
    });
    this.persistClient.on("recovering", () => {
      if (!this.isClosed() && !this.recoveryPaused) {
        this.setRecoveryState("recovering");
      }
    });
    this.persistClient.on("instance-changed", (instance) => {
      this.resetForNewPersistInstance(instance);
    });
    this.persistClient.on("paused", () => {
      this.setRecoveryState("paused");
    });
    this.recoverIfPersistDisconnected();
    const bootstrap = await this.getAllFromPersist({
      start_seq: this._start_seq,
      start_checkpoint: this._start_checkpoint,
      noEmit: true,
      includeConfig: !this.hasPendingConfigChanges(),
      retry: this.bootstrapRetry,
    });
    if (!this.hasPendingConfigChanges() && bootstrap.config != null) {
      this.currentConfig = bootstrap.config;
    }
    this.currentMetadata = bootstrap.metadata;
    this.currentCheckpoints = bootstrap.checkpoints;

    if (this.hasPendingConfigChanges()) {
      await until(
        async () => {
          if (this.client == null) {
            return true;
          }
          try {
            this.emitInitPhase("persist_config_start");
            this.currentConfig = await this.config(this.pendingConfigOptions);
            this.pendingConfigOptions = undefined;
            this.emitInitPhase("persist_config_done");
            return true;
          } catch (err) {
            if (err.code == 403) {
              // fatal permission error
              throw err;
            }
            this.recoverIfPersistDisconnected();
          }
          return false;
        },
        { start: 750 },
      );
    }
    this.emitInitPhase("listen_started");
    this.initDone = true;
    this.startListen();
    this.setRecoveryState("ready");
    this.emitInitPhase("init_done");
  };

  pauseRecovery = (reason: string) => {
    this.recoveryPaused = true;
    this.persistClient?.pauseRecovery(reason);
    if (!this.isClosed()) {
      this.setRecoveryState("paused");
    }
  };

  resumeRecovery = async (
    opts: {
      epoch?: number;
      priority?: "foreground" | "background";
    } = {},
  ) => {
    this.recoveryPaused = false;
    if (!this.isClosed()) {
      await this.recoverNow(opts);
    }
  };

  /** Cheap fetch of missed updates; see PersistStreamClient.catchUp. */
  catchUp = async (opts: { timeout?: number } = {}): Promise<void> => {
    if (this.isClosed()) {
      return;
    }
    await this.persistClient?.catchUp({ ...opts, after: this.lastSeq });
  };

  recoverNow = async (
    opts: {
      epoch?: number;
      force?: boolean;
      priority?: "foreground" | "background";
      reason?: string;
    } = {},
  ) => {
    if (this.isClosed()) {
      return;
    }
    this.recoveryPaused = false;
    this.setRecoveryState("recovering");
    if (opts.force) {
      await this.restartChangefeedForRecovery();
    }
    await this.persistClient?.recoverNow(opts);
    if (this.isClosed()) {
      return;
    }
    await this.waitUntilPersistClientRecovered(opts);
    if (this.isClosed()) {
      return;
    }
    await this.getAllFromPersist({
      start_seq: this.lastSeq + 1,
      noEmit: false,
      retry: false,
    });
    await this.getAllMissingMessages({ retry: false });
    if (!this.isClosed()) {
      this.startListen();
      this.setRecoveryState("ready");
    }
  };

  private restartChangefeedForRecovery = async (): Promise<void> => {
    const changefeed = this.changefeed;
    const listenPromise = this.listenPromise;
    if (changefeed == null && !this.listening) {
      return;
    }
    this.restartingChangefeed = true;
    changefeed?.close();
    if (listenPromise != null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        listenPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PERSIST_RECOVERY_WAIT_SLICE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer != null) {
        clearTimeout(timer);
      }
    }
    if (this.changefeed === changefeed) {
      delete this.changefeed;
    }
    this.listening = false;
    this.restartingChangefeed = false;
  };

  private waitUntilPersistClientRecovered = async (
    opts: {
      epoch?: number;
      priority?: "foreground" | "background";
      reason?: string;
    } = {},
  ) => {
    const persistClient = this.persistClient;
    if (persistClient == null) {
      return;
    }
    const deadline = Date.now() + DEFAULT_GET_ALL_TIMEOUT;
    while (!this.isClosed() && persistClient.getRecoveryState() !== "ready") {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw Error(
          `persist client did not recover within ${DEFAULT_GET_ALL_TIMEOUT}ms`,
        );
      }
      try {
        await once(
          persistClient,
          "recovered",
          Math.min(PERSIST_RECOVERY_WAIT_SLICE_MS, remaining),
        );
      } catch {
        if (persistClient.getRecoveryState() === "ready") {
          return;
        }
        await persistClient.recoverNow(opts);
      }
    }
  };

  debugStats = () => {
    return {
      rawLength: this.raw.length,
      messagesLength: this.messages.length,
      kvLength: this.lengthKv,
      lastValueByKeySize: this.lastValueByKey.size,
    };
  };

  config = async (
    config: Partial<Configuration> = {},
  ): Promise<Configuration> => {
    if (this.storage == null) {
      throw Error("bug -- storage must be set");
    }
    if (this.persistClient == null) {
      throw Error("disconnected");
    }
    this.requestedConfig = { ...this.requestedConfig, ...config };
    this.currentConfig = await this.persistClient.config({ config });
    return this.currentConfig;
  };

  // the persist instance this stream's state came from (see
  // CoreStreamOptions.start_instance)
  getPersistInstance = (): string | null | undefined => this.persistInstance;

  getMetadata = (): JSONValue | undefined => {
    return this.currentMetadata;
  };

  setMetadata = async (
    metadata?: JSONValue,
  ): Promise<JSONValue | undefined> => {
    if (this.persistClient == null) {
      throw Error("disconnected");
    }
    this.currentMetadata = await this.persistClient.setMetadata(metadata);
    return this.currentMetadata;
  };

  patchMetadata = async (delta: JSONValue): Promise<JSONValue | undefined> => {
    if (this.persistClient == null) {
      throw Error("disconnected");
    }
    this.currentMetadata = await this.persistClient.patchMetadata(delta);
    return this.currentMetadata;
  };

  getCheckpoints = (): StreamCheckpoints => {
    return { ...(this.currentCheckpoints ?? {}) };
  };

  getCheckpoint = (name: string) => {
    return this.currentCheckpoints?.[name];
  };

  setCheckpoint = async (
    checkpoint: CheckpointUpdate,
  ): Promise<StreamCheckpoint> => {
    const value = await this.persistClient.setCheckpoint(checkpoint);
    this.currentCheckpoints = {
      ...(this.currentCheckpoints ?? {}),
      [checkpoint.name]: {
        seq: value.seq,
        time: value.time,
        data: value.data,
      },
    };
    return value;
  };

  deleteCheckpoint = async (name: string): Promise<void> => {
    await this.persistClient.deleteCheckpoint(name);
    if (this.currentCheckpoints != null) {
      const next = { ...this.currentCheckpoints };
      delete next[name];
      this.currentCheckpoints = next;
    }
  };

  private isClosed = () => {
    return this.client === undefined;
  };

  close = () => {
    logger.debug("close", this.name);
    this.openWriteGate();
    stats.closed += 1;
    stats.active = Math.max(0, stats.active - 1);
    this.listening = false;
    this.setRecoveryState("closed");
    this.recoveryRegistration?.close();
    this.recoveryRegistration = undefined;
    delete this.client;
    this.removeAllListeners();
    this.persistClient?.close();
    // @ts-ignore
    delete this.persistClient;
    // @ts-ignore
    delete this.kv;
    // @ts-ignore
    delete this.messages;
    // @ts-ignore
    delete this.raw;
    // @ts-ignore
    delete this.msgIDs;
    // @ts-ignore
    delete this.storage;
  };

  inventory = async (): Promise<PartialInventory> => {
    return await this.persistClient.inventory();
  };

  private getAllFromPersist = async ({
    start_seq = 0,
    start_checkpoint,
    noEmit,
    includeConfig,
    retry = false,
  }: {
    start_seq?: number;
    start_checkpoint?: string;
    noEmit?: boolean;
    includeConfig?: boolean;
    retry?: boolean;
  } = {}): Promise<
    Pick<
      GetAllInfo,
      | "config"
      | "metadata"
      | "checkpoints"
      | "effective_start_seq"
      | "oldest_retained_seq"
      | "newest_retained_seq"
    >
  > => {
    if (this.storage == null) {
      throw Error("bug -- storage must be set");
    }
    stats.syncFromPersistRuns += 1;
    let attempt = 0;
    const runOnce = async () => {
      attempt += 1;
      const resets = this.persistInstanceResets;
      let result = await this.fetchAllFromPersist({
        attempt,
        start_seq,
        start_checkpoint,
        includeConfig,
      });
      const info = (r: typeof result) =>
        r.bootstrap as {
          instance?: string | null;
          newest_retained_seq?: number;
        };
      const instance = info(result).instance ?? null;
      // what our state (or the requested start) belongs to
      const expected =
        this.persistInstance !== undefined
          ? this.persistInstance
          : start_seq != null || start_checkpoint != null
            ? this._start_instance
            : undefined;
      if (expected !== undefined && instance !== expected) {
        // The shared persist client may have seen the change (and emitted
        // instance-changed) before this stream subscribed.
        this.resetForNewPersistInstance(instance);
      }
      const startedPastEnd =
        expected === undefined &&
        instance != null &&
        typeof start_seq == "number" &&
        typeof info(result).newest_retained_seq == "number" &&
        start_seq > info(result).newest_retained_seq! + 1;
      if (
        (this.persistInstanceResets !== resets || startedPastEnd) &&
        (start_seq != null || start_checkpoint != null)
      ) {
        // What we asked for (from an old last seq) is not all this instance
        // has.  A start beyond its newest message also means the start came
        // from another instance.
        result = await this.fetchAllFromPersist({ attempt, includeConfig });
      }
      this.persistInstance = info(result).instance ?? null;
      await this.reapplyConfigIfNeeded();
      this.processPersistentMessages(result.messages, {
        noEmit,
        noSeqCheck: true,
      });
      // A complete reply holds every retained message from
      // effective_start_seq on; seqs before it are outside this stream's view
      // (pruned, or before the requested start). So a reply with no messages
      // still means "received through effective_start_seq - 1": without this,
      // the first live message after an empty load looked like a gap back to 1.
      const effectiveStart = Number(
        (result.bootstrap as { effective_start_seq?: number })
          .effective_start_seq,
      );
      if (
        Number.isFinite(effectiveStart) &&
        effectiveStart - 1 > this.processPersistentSetLargestSeq
      ) {
        this.processPersistentSetLargestSeq = effectiveStart - 1;
      }
      this.applyPersistentBootstrap(result.bootstrap, { noEmit });
      return result.bootstrap;
    };
    if (!retry) {
      return await runOnce();
    }
    let bootstrap: Pick<
      GetAllInfo,
      | "config"
      | "metadata"
      | "checkpoints"
      | "effective_start_seq"
      | "oldest_retained_seq"
      | "newest_retained_seq"
    > = {};
    await until(
      async () => {
        try {
          if (this.isClosed()) {
            return true;
          }
          bootstrap = await runOnce();
          return true;
        } catch (err) {
          if (this.isClosed()) {
            return true;
          }
          if (isClosedPersistError(err)) {
            this.close();
            return true;
          }
          if (!process.env.COCALC_TEST_MODE) {
            console.log(
              `WARNING: getAllFromPersist - failed -- ${err}, code=${err.code}, service=${this.service}, storage=${JSON.stringify(this.storage)} -- will retry`,
            );
          }
          stats.syncFromPersistRetries += 1;
          // Retrying a disconnected persist client fails at once unless
          // something reconnects it.
          this.recoverIfPersistDisconnected();
          // 413: the stream holds a message too large to replay, which
          // retrying cannot fix.
          if (
            err.code == 400 ||
            err.code == 403 ||
            err.code == 413 ||
            err.code == 429
          ) {
            throw err;
          }
          return false;
        }
      },
      {
        start: GET_ALL_RETRY_START,
        max: GET_ALL_RETRY_MAX,
        decay: GET_ALL_RETRY_DECAY,
        unrefTimer: true,
      },
    );
    return bootstrap;
  };

  private fetchAllFromPersist = async ({
    attempt,
    start_seq,
    start_checkpoint,
    includeConfig,
  }: {
    attempt: number;
    start_seq?: number;
    start_checkpoint?: string;
    includeConfig?: boolean;
  }) => {
    if (this.isClosed()) {
      return { messages: [], bootstrap: {} };
    }
    if (this.changefeed == null) {
      this.emitInitPhase("persist_changefeed_start", {
        attempt,
        piggybacked_on_get_all: true,
      });
      this.changefeed = await this.persistClient.changefeed({
        activateRemote: false,
      });
      this.emitInitPhase("persist_changefeed_done", {
        attempt,
        piggybacked_on_get_all: true,
      });
    }
    this.emitInitPhase("persist_get_all_start", {
      attempt,
      start_seq,
      start_checkpoint,
      changefeed: true,
      include_config: includeConfig,
      include_metadata: true,
      include_checkpoints: true,
    });
    const result = await this.persistClient.getAllWithInfo({
      start_seq,
      start_checkpoint,
      timeout: DEFAULT_GET_ALL_TIMEOUT,
      changefeed: true,
      includeConfig,
    });
    const bootstrap = {
      instance: result.instance ?? null,
      effective_start_seq: result.effective_start_seq,
      oldest_retained_seq: result.oldest_retained_seq,
      newest_retained_seq: result.newest_retained_seq,
      config: result.config,
      metadata: result.metadata,
      checkpoints: result.checkpoints,
    };
    if (
      typeof start_seq == "number" &&
      start_seq > 0 &&
      typeof result.effective_start_seq == "number" &&
      result.effective_start_seq > start_seq
    ) {
      this.emit("history-gap", {
        requested_start_seq: start_seq,
        effective_start_seq: result.effective_start_seq,
        oldest_retained_seq: result.oldest_retained_seq,
        newest_retained_seq: result.newest_retained_seq,
      } satisfies HistoryGapEvent);
    }
    let bytes = 0;
    for (const mesg of result.messages) {
      bytes += mesg.raw?.length ?? 0;
    }
    this.emitInitPhase("persist_get_all_done", {
      attempt,
      start_seq,
      start_checkpoint,
      messages: result.messages.length,
      bytes,
      effective_start_seq: bootstrap.effective_start_seq,
      oldest_retained_seq: bootstrap.oldest_retained_seq,
      newest_retained_seq: bootstrap.newest_retained_seq,
      received_config: bootstrap.config != null,
      received_metadata: bootstrap.metadata !== undefined,
      received_checkpoints: bootstrap.checkpoints != null,
    });
    return { messages: result.messages, bootstrap };
  };

  private processPersistentMessages = (
    messages: (ChangefeedOperation | StoredMessage)[],
    opts: { noEmit?: boolean; noSeqCheck?: boolean },
  ) => {
    if (this.raw === undefined) {
      // closed
      return;
    }
    let seq = undefined;
    for (const mesg of messages) {
      try {
        this.processPersistentMessage(mesg, opts);
        if (mesg["seq"] != null) {
          seq = mesg["seq"];
        }
      } catch (err) {
        console.log("WARNING: issue processing message", mesg, err);
      }
    }
    return seq;
  };

  private processPersistentMessage = (
    mesg: ChangefeedOperation | StoredMessage,
    opts: { noEmit?: boolean; noSeqCheck?: boolean },
  ) => {
    if ((mesg as DeleteOperation).op == "delete") {
      this.processPersistentDelete(mesg as DeleteOperation, opts);
    } else if ((mesg as MetadataOperation).op == "metadata") {
      this.processPersistentMetadata(mesg as MetadataOperation, opts);
    } else if ((mesg as CheckpointsOperation).op == "checkpoints") {
      this.processPersistentCheckpoints(mesg as CheckpointsOperation, opts);
    } else {
      // set is the default
      this.processPersistentSet(mesg as SetOperation, opts);
    }
  };

  private applyPersistentBootstrap = (
    bootstrap: Pick<GetAllInfo, "config" | "metadata" | "checkpoints">,
    opts: { noEmit?: boolean },
  ) => {
    this.processPersistentMetadata(
      { op: "metadata", metadata: bootstrap.metadata },
      opts,
    );
    this.processPersistentCheckpoints(
      {
        op: "checkpoints",
        checkpoints: bootstrap.checkpoints ?? {},
      },
      opts,
    );
  };

  private processPersistentMetadata = (
    { metadata }: MetadataOperation,
    { noEmit }: { noEmit?: boolean },
  ) => {
    const changed =
      jsonStableStringify(this.currentMetadata) !==
      jsonStableStringify(metadata);
    this.currentMetadata = metadata;
    if (!noEmit && changed) {
      this.emit("metadata-change", metadata);
    }
  };

  private processPersistentCheckpoints = (
    { checkpoints }: CheckpointsOperation,
    { noEmit }: { noEmit?: boolean },
  ) => {
    const next = { ...checkpoints };
    const changed =
      jsonStableStringify(this.currentCheckpoints) !==
      jsonStableStringify(next);
    this.currentCheckpoints = next;
    if (!noEmit && changed) {
      this.emit("checkpoints-change", this.getCheckpoints());
    }
  };

  private processPersistentDelete = (
    { seqs, through }: DeleteOperation,
    { noEmit }: { noEmit?: boolean },
  ) => {
    if (this.raw == null) return;
    const X = new Set<number>(seqs ?? []);
    // The server deleted these, so they are not coming: not missing.
    if (!this.missingMessages.isEmpty()) {
      if (typeof through === "number") {
        this.missingMessages.delete(Number.MIN_SAFE_INTEGER, through);
      }
      for (const seq of seqs ?? []) {
        this.missingMessages.delete(seq);
      }
    }
    // A history reset deletes every message with seq <= through, and lists
    // seqs only for a small history (bounded history plan H1c §2).
    const deleted = (seq: number) =>
      X.has(seq) ||
      (typeof through === "number" &&
        typeof seq === "number" &&
        seq <= through);
    // We remove every entry from this.raw, this.messages, and this.kv
    // whose seq is deleted by mutating raw/messages/kv,
    // not by making new objects (since external references).
    // This is a rare operation so we're not worried too much
    // about performance.
    const keys: { [seq: number]: string } = {};
    for (const key in this.kv) {
      const seq = this.kv[key]?.raw?.seq;
      if (deleted(seq)) {
        delete this.kv[key];
        this.lastValueByKey.delete(key);
        keys[seq] = key;
      }
    }
    const indexes: number[] = [];
    for (let i = 0; i < this.raw.length; i++) {
      const seq = this.raw[i].seq;
      if (deleted(seq)) {
        indexes.push(i);
        if (!noEmit) {
          this.emitChange({
            mesg: undefined,
            raw: { seq },
            key: keys[seq],
            prev: this.messages[i],
          });
        }
      }
    }

    // remove this.raw[i] and this.messages[i] for all i in indexes,
    // with special case to be fast in the very common case of contiguous indexes.
    if (indexes.length > 1 && indexes.every((v, i) => v === indexes[0] + i)) {
      // Contiguous: bulk remove for performance
      const start = indexes[0];
      const deleteCount = indexes.length;
      this.raw.splice(start, deleteCount);
      this.messages.splice(start, deleteCount);
    } else {
      // Non-contiguous: fallback to individual reverse splices
      for (let i = indexes.length - 1; i >= 0; i--) {
        const idx = indexes[i];
        this.raw.splice(idx, 1);
        this.messages.splice(idx, 1);
      }
    }
  };

  private processPersistentSetLargestSeq: number = 0;
  private missingMessages = new MissingSeqs();

  // Every message with seq at most this has been received (or deleted before
  // it could be): the largest seq received, unless the changefeed skipped
  // some that are not recovered yet.
  receivedThroughSeq = (): number => {
    const firstMissing = this.missingMessages.min();
    return firstMissing == null
      ? this.processPersistentSetLargestSeq
      : Math.min(this.processPersistentSetLargestSeq, firstMissing - 1);
  };

  // Was seq received (or deleted before it could be)?  Only meaningful for
  // seq at most the largest seq received.
  isReceivedSeq = (seq: number): boolean =>
    seq <= this.processPersistentSetLargestSeq &&
    !this.missingMessages.has(seq);
  private processPersistentSet = (
    { seq, time, key, encoding, raw: data, headers, msgID }: SetOperation,
    {
      noEmit,
      noSeqCheck,
    }: {
      noEmit?: boolean;
      noSeqCheck?: boolean;
    },
  ) => {
    if (this.raw == null) return;
    if (!noSeqCheck) {
      const expected = this.processPersistentSetLargestSeq + 1;
      if (seq > expected) {
        log(
          "processPersistentSet -- detected missed seq number",
          { seq, expected: this.processPersistentSetLargestSeq + 1 },
          this.storage,
        );
        // We record that some are missing (one range, however many).
        this.missingMessages.add(expected, seq - 1);
        this.requestRecovery({
          reason: "missing_messages",
          resetBackoff: true,
        });
      }
    }

    if (seq > this.processPersistentSetLargestSeq) {
      this.processPersistentSetLargestSeq = seq;
    }
    // it arrived (e.g. late, after the jump that marked it missing)
    this.missingMessages.delete(seq);

    const mesg = decode({ encoding, data });
    const raw = {
      timestamp: time,
      headers,
      seq,
      raw: data,
      key,
    } as RawMsg;
    let alreadyProcessed = false;
    if (seq > (this.raw.slice(-1)[0]?.seq ?? 0)) {
      // easy fast initial load to the end of the list (common special case)
      this.messages.push(mesg);
      this.raw.push(raw);
    } else {
      // Insert in the correct place: this happens when older messages
      // arrive, e.g. loading more history or recovering missing seqs.  A
      // binary search finds the first entry with seq >= this seq (a scan from
      // the start made recovering a large hole quadratic).
      let i = 0;
      let end = this.raw.length;
      while (i < end) {
        stats.insertSearchSteps += 1;
        const mid = (i + end) >> 1;
        if (this.raw[mid].seq < seq) {
          i = mid + 1;
        } else {
          end = mid;
        }
      }
      // after the above loop, either:
      //   - this.raw[i] is undefined because i = this.raw.length and every known entry was less than seq,
      //     so we just append it, or
      //   - this.raw[i] is defined and this.raw[i].seq >= seq.  If they are equal, do nothing, since we already
      //     have it.  If not equal, then splice it in.
      if (i >= this.raw.length) {
        this.raw.push(raw);
        this.messages.push(mesg);
      } else if (this.raw[i].seq > seq) {
        this.raw.splice(i, 0, raw);
        this.messages.splice(i, 0, mesg);
      } else {
        alreadyProcessed = true;
      }
    }
    let prev: T | undefined = undefined;
    if (alreadyProcessed) {
      if (typeof key == "string") {
        prev = this.kv[key]?.mesg ?? this.lastValueByKey.get(key);
      }
      this.lastSeq = Math.max(this.lastSeq, seq);
      if (!noEmit) {
        this.emitChange({ mesg, raw, key, prev, msgID });
      }
      return;
    }

    // Issue #8702: Capture the previous raw message for this key BEFORE updating this.kv.
    // This is needed for the client-side cleanup below (see the processPersistentDelete call).
    // https://github.com/sagemathinc/cocalc/issues/8702
    const prevRaw = typeof key == "string" ? this.kv[key]?.raw : undefined;
    if (typeof key == "string") {
      prev = this.kv[key]?.mesg ?? this.lastValueByKey.get(key);
      if (raw.headers?.[COCALC_TOMBSTONE_HEADER]) {
        delete this.kv[key];
        this.lastValueByKey.delete(key);
      } else {
        if (this.kv[key] !== undefined) {
          const { raw } = this.kv[key];
          this.kvChangeBytes += raw.raw.length;
        }

        this.kv[key] = { raw, mesg };
        this.lastValueByKey.set(key, mesg);

        if (this.kvChangeBytes >= KEY_GC_THRESH) {
          this.gcKv();
        }
      }
    }
    // Issue #8702: Client-side cleanup for keyed updates.
    // When the server processes a keyed update, it deletes the old row for that key
    // and inserts a new one. However, the server does NOT emit delete events for
    // these overwrites (see storage.ts:450). Without this cleanup, clients would
    // never remove old entries from raw[] and messages[], causing unbounded memory
    // growth. This fix removes the old entry when a new keyed message arrives.
    // https://github.com/sagemathinc/cocalc/issues/8702
    if (typeof key == "string" && prevRaw?.seq != null && prevRaw.seq !== seq) {
      this.processPersistentDelete(
        { op: "delete", seqs: [prevRaw.seq] },
        { noEmit: true },
      );
    }
    this.lastSeq = Math.max(this.lastSeq, seq);
    if (!noEmit) {
      this.emitChange({ mesg, raw, key, prev, msgID });
    }
  };

  // The ephemeral stream's server lost everything (e.g., it restarted) and
  // numbers messages from 1 again.  Drop what we have, as deletes so views
  // built on this stream (dkv, dko, dstream) drop it too; the recovery that
  // follows reads the new contents from the start.
  private resetForNewPersistInstance = (instance?: string | null) => {
    if (this.raw == null) {
      return;
    }
    this.persistInstanceResets += 1;
    if (instance !== undefined) {
      this.persistInstance = instance;
    }
    // A new ephemeral instance starts with defaults, so this stream's
    // configuration is applied again.  A disk-backed stream resets when its
    // files were replaced (e.g., restored, conat/persist/fence.ts): they keep
    // their own configuration, and nothing from before is written to them
    // (applying a limit could delete restored messages).
    if (
      this.storage.ephemeral &&
      Object.keys(this.requestedConfig).length > 0
    ) {
      this.configReapplyPending = true;
      this.closeWriteGate();
    }
    // Before any message of the new instance: consumers that track seqs
    // themselves (e.g., which ones they have already shown) must forget them,
    // since the new instance numbers from 1 again.
    this.emit("instance-reset", this.persistInstance);
    const seqs = this.raw.map(({ seq }) => seq);
    if (seqs.length > 0) {
      this.processPersistentDelete(
        { op: "delete", seqs },
        { noEmit: !this.initDone },
      );
    }
    for (const key in this.kv) {
      delete this.kv[key];
    }
    this.lastValueByKey.clear();
    this.kvChangeBytes = 0;
    this.msgIDs.clear();
    this.missingMessages.clear();
    this.processPersistentSetLargestSeq = 0;
    this.lastSeq = 0;
  };

  private closeWriteGate = () => {
    if (this.writeGate != null) {
      return;
    }
    let resolve: () => void = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    // never hold writes forever, e.g., if recovery stalls; the configuration
    // is still applied once recovery succeeds
    const timer = setTimeout(() => gate.open(), DEFAULT_GET_ALL_TIMEOUT);
    timer.unref?.();
    const gate = {
      promise,
      open: () => {
        clearTimeout(timer);
        if (this.writeGate === gate) {
          this.writeGate = undefined;
        }
        resolve();
      },
    };
    this.writeGate = gate;
  };

  private openWriteGate = () => {
    this.writeGate?.open();
  };

  // Throws if the configuration can't be applied, so the recovery read that
  // called it fails and is retried.
  private reapplyConfigIfNeeded = async () => {
    if (!this.configReapplyPending || this.isClosed()) {
      return;
    }
    this.currentConfig = await this.persistClient.config({
      config: this.requestedConfig,
    });
    this.configReapplyPending = false;
    this.openWriteGate();
  };

  private emitChange = (e: ChangeEvent<T>) => {
    if (this.raw == null) return;
    this.emit("change", e);
  };

  private listen = async (generation: number) => {
    stats.listenLoops += 1;
    let changefeed: Changefeed | undefined;
    try {
      if (this.changefeed == null) {
        this.changefeed = await this.persistClient.changefeed({
          activateRemote: false,
        });
        if (this.isClosed()) {
          return;
        }
      }
      changefeed = this.changefeed;

      for await (const updates of changefeed) {
        this.processPersistentMessages(updates, {
          noEmit: false,
          noSeqCheck: false,
        });
        if (this.isClosed()) {
          return;
        }
      }
    } catch (err) {
      // There should never be a case where the changefeed throws
      // an error or ends without this whole streaming being closed.
      // If that happens its an unexpected bug. Instead of failing,
      // we log this and schedule a coordinated recovery.
      if (!process.env.COCALC_TEST_MODE) {
        log(`WARNING: core-stream changefeed error -- ${err}`, this.storage);
      }
    } finally {
      if (this.listenGeneration === generation) {
        this.listening = false;
      }
    }

    if (this.changefeed === changefeed) {
      delete this.changefeed;
    }

    if (this.client == null) {
      return;
    }
    if (this.restartingChangefeed) {
      return;
    }
    stats.listenRecoveries += 1;
    this.requestRecovery({ reason: "changefeed_ended", resetBackoff: true });
  };

  publish = async (
    mesg: T,
    options?: PublishOptions,
  ): Promise<{ seq: number; time: number } | undefined> => {
    if (mesg === undefined) {
      if (options?.key !== undefined) {
        // undefined can't be JSON encoded, so we can't possibly represent it, and this
        // *must* be treated as a delete.
        this.deleteKv(options?.key, { previousSeq: options?.previousSeq });
        return;
      } else {
        throw Error("stream non-kv publish - mesg must not be 'undefined'");
      }
    }

    if (options?.msgID && this.msgIDs.has(options.msgID)) {
      // it's a dup
      return;
    }
    const md = messageData(mesg, { headers: options?.headers });
    if (this.writeGate != null) {
      // only then: an await here would reorder writes behind later requests
      await this.writeGate.promise;
    }
    const x = await this.persistClient.set({
      key: options?.key,
      messageData: md,
      previousSeq: options?.previousSeq,
      msgID: options?.msgID,
      checkpoint: options?.checkpoint,
      ttl: options?.ttl,
      timeout: options?.timeout,
    });
    if (options?.msgID) {
      this.msgIDs?.add(options.msgID);
    }
    return x;
  };

  private waitForLocalPublish = async (
    x: { seq: number },
    options?: PublishOptions,
  ) => {
    await until(
      () => {
        if (this.raw == null) {
          return true;
        }
        if (options?.key != null) {
          if (options.headers?.[COCALC_TOMBSTONE_HEADER]) {
            return this.lastSeq >= x.seq && this.kv[options.key] == null;
          }
          return this.kv[options.key]?.raw.seq === x.seq;
        }
        return this.lastSeq >= x.seq;
      },
      { start: 1, min: 1, max: 25, timeout: options?.timeout ?? 5000 },
    );
  };

  publishMany = async (
    messages: { mesg: T; options?: PublishOptions }[],
  ): Promise<
    ({ seq: number; time: number } | { error: string; code?: any })[]
  > => {
    let result: (
      | { seq: number; time: number }
      | { error: string; code?: any }
    )[] = [];

    for (let i = 0; i < messages.length; i += PUBLISH_MANY_BATCH_SIZE) {
      const batch = messages.slice(i, i + PUBLISH_MANY_BATCH_SIZE);
      result = result.concat(await this.publishMany0(batch));
    }

    return result;
  };

  private publishMany0 = async (
    messages: { mesg: T; options?: PublishOptions }[],
  ): Promise<
    ({ seq: number; time: number } | { error: string; code?: any })[]
  > => {
    const v: SetOptions[] = [];
    let timeout: number | undefined = undefined;
    for (const { mesg, options } of messages) {
      if (options?.timeout) {
        if (timeout === undefined) {
          timeout = options.timeout;
        } else {
          timeout = Math.min(timeout, options.timeout);
        }
      }
      const md = messageData(mesg, { headers: options?.headers });
      v.push({
        key: options?.key,
        messageData: md,
        previousSeq: options?.previousSeq,
        msgID: options?.msgID,
        checkpoint: options?.checkpoint,
        ttl: options?.ttl,
      });
    }
    if (this.writeGate != null) {
      // only then: an await here would reorder writes behind later requests
      await this.writeGate.promise;
    }
    return await this.persistClient.setMany(v, { timeout });
  };

  get = (n?): T | T[] => {
    if (n == null) {
      return this.getAll();
    } else {
      return this.messages[n];
    }
  };

  seq = (n: number): number | undefined => {
    return this.raw[n]?.seq;
  };

  getAll = (): T[] => {
    return [...this.messages];
  };

  get length(): number {
    return this.messages.length;
  }

  get start_seq(): number | undefined {
    return this._start_seq;
  }

  headers = (n: number): { [key: string]: any } | undefined => {
    return this.raw[n]?.headers;
  };

  // key:value interface for subset of messages pushed with key option set.
  // NOTE: This does NOT throw an error if our local seq is out of date (leave that
  // to dkv built on this).
  setKv = async (
    key: string,
    mesg: T,
    options?: {
      headers?: Headers;
      previousSeq?: number;
    },
  ): Promise<{ seq: number; time: number } | undefined> => {
    const publishOptions = { ...options, key };
    const x = await this.publish(mesg, publishOptions);
    if (x != null) {
      await this.waitForLocalPublish(x, publishOptions);
    }
    return x;
  };

  setKvMany = async (
    x: {
      key: string;
      mesg: T;
      options?: {
        headers?: Headers;
        previousSeq?: number;
      };
    }[],
  ): Promise<
    ({ seq: number; time: number } | { error: string; code?: any })[]
  > => {
    const messages: { mesg: T; options?: PublishOptions }[] = [];
    for (const { key, mesg, options } of x) {
      messages.push({ mesg, options: { ...options, key } });
    }
    return await this.publishMany(messages);
  };

  deleteKv = async (
    key: string,
    options?: {
      msgID?: string;
      previousSeq?: number;
      force?: boolean;
      waitForLocal?: boolean;
    },
  ) => {
    if (!options?.force && this.kv[key] === undefined) {
      // nothing to do
      return;
    }
    const publishOptions = {
      ...options,
      headers: { [COCALC_TOMBSTONE_HEADER]: true },
      key,
      ttl: DEFAULT_TOMBSTONE_TTL,
    };
    const x = await this.publish(null as any, publishOptions);
    if (x != null && options?.waitForLocal !== false) {
      await this.waitForLocalPublish(x, publishOptions);
    }
    return x;
  };

  getKv = (key: string): T | undefined => {
    return this.kv?.[key]?.mesg;
  };

  hasKv = (key: string): boolean => {
    return this.kv?.[key] !== undefined;
  };

  getAllKv = (): { [key: string]: T } => {
    const all: { [key: string]: T } = {};
    if (this.kv == null) {
      return all;
    }
    for (const key in this.kv) {
      all[key] = this.kv[key].mesg;
    }
    return all;
  };

  // efficient way to get just the keys -- use this instead of
  // getAllKv if you just need the keys.
  keysKv = (): string[] => {
    return Object.keys(this.kv ?? {});
  };

  seqKv = (key: string): number | undefined => {
    return this.kv?.[key]?.raw.seq;
  };

  timeKv = (key?: string): Date | { [key: string]: Date } | undefined => {
    if (key === undefined) {
      const all: { [key: string]: Date } = {};
      if (this.kv == null) {
        return all;
      }
      for (const key in this.kv) {
        all[key] = new Date(this.kv[key].raw.timestamp);
      }
      return all;
    }
    const r = this.kv?.[key]?.raw;
    if (r == null) {
      return;
    }
    return new Date(r.timestamp);
  };

  headersKv = (key: string): { [key: string]: any } | undefined => {
    return this.kv?.[key]?.raw?.headers;
  };

  get lengthKv(): number {
    return Object.keys(this.kv ?? {}).length;
  }

  // load older messages starting at start_seq up to the oldest message
  // we currently have.  This can throw an exception in case of heavy
  // load or network issues, but should completely succeed or make
  // no change.
  load = async ({
    start_seq,
    noEmit,
  }: {
    start_seq: number;
    noEmit?: boolean;
  }) => {
    // This is used for loading more TimeTravel history
    if (this.storage == null) {
      throw Error("bug");
    }
    // this is one before the oldest we have
    const end_seq = (this.raw[0]?.seq ?? this._start_seq ?? 1) - 1;
    if (start_seq > end_seq) {
      // nothing to load
      return;
    }
    // we're moving start_seq back to this point
    this._start_seq = start_seq;
    const messages = await this.persistClient.getAll({
      start_seq,
      end_seq,
    });
    this.processPersistentMessages(messages, { noEmit, noSeqCheck: true });
  };

  private getAllMissingMessages = reuseInFlight(
    async ({ retry = false }: { retry?: boolean } = {}) => {
      stats.missingRecoveryRuns += 1;
      const fetchMissingOnce = async () => {
        if (this.client == null || this.missingMessages.isEmpty()) {
          return;
        }
        log(
          "core-stream: getMissingSeq",
          {
            missing: this.missingMessages.size,
            ranges: this.missingMessages.rangeCount,
          },
          this.storage,
        );
        // Fetch exactly the missing ranges, in ascending numeric order and in
        // bounded requests. A range is marked received only after its request
        // succeeded: the reply holds every retained message in it, and a seq
        // the reply lacks was deleted, so it is not coming.
        for (const [lo, hi] of this.missingMessages.list()) {
          for (let start = lo; start <= hi; start += MISSING_FETCH_BATCH) {
            const end = Math.min(hi, start + MISSING_FETCH_BATCH - 1);
            const messages = await this.persistClient.getAll({
              start_seq: start,
              end_seq: end,
            });
            if (this.isClosed()) {
              return;
            }
            this.processPersistentMessages(messages, {
              noEmit: false,
              noSeqCheck: true,
            });
            this.missingMessages.delete(start, end);
          }
        }
      };
      if (!retry) {
        await fetchMissingOnce();
        return;
      }
      await until(
        async () => {
          if (this.client == null || this.missingMessages.isEmpty()) {
            return true;
          }
          try {
            await fetchMissingOnce();
            return true;
          } catch (err) {
            stats.missingRecoveryRetries += 1;
            log(
              "core-stream: WARNING -- issue getting missing updates",
              err,
              this.storage,
            );
            return false;
          }
        },
        {
          start: GET_ALL_RETRY_START,
          max: GET_ALL_RETRY_MAX,
          decay: GET_ALL_RETRY_DECAY,
        },
      );
    },
  );

  // get server assigned time of n-th message in stream
  time = (n: number): Date | undefined => {
    const r = this.raw[n];
    if (r == null) {
      return;
    }
    return new Date(r.timestamp);
  };

  times = () => {
    const v: (Date | undefined)[] = [];
    for (let i = 0; i < this.length; i++) {
      v.push(this.time(i));
    }
    return v;
  };

  stats = ({
    start_seq = 1,
  }: {
    start_seq?: number;
  } = {}): { count: number; bytes: number } | undefined => {
    if (this.raw == null) {
      return;
    }
    let count = 0;
    let bytes = 0;
    for (const { raw, seq } of this.raw) {
      if (seq == null) {
        continue;
      }
      if (seq < start_seq) {
        continue;
      }
      count += 1;
      bytes += raw.length;
    }
    return { count, bytes };
  };

  // delete all messages up to and including the
  // one at position index, i.e., this.messages[index]
  // is deleted.
  // NOTE: For ephemeral streams, clients will NOT see the result of a delete,
  // except when they load the stream later.  For persistent streams all
  // **connected** clients will see the delete.  THAT said, this is not a "proper"
  // distributed computing primitive with tombstones, etc.  This is primarily
  // meant for reducing space usage, and shouldn't be relied on for
  // any other purpose.
  delete = async ({
    all,
    last_index,
    seq,
    last_seq,
    key,
    seqs,
  }: {
    // give exactly ONE parameter -- by default nothing happens with no params
    // all: delete everything
    all?: boolean;
    // last_index: everything up to and including index'd message
    last_index?: number;
    // seq: delete message with this sequence number
    seq?: number;
    // seqs: delete the messages in this array of sequence numbers
    seqs?: number[];
    // last_seq: delete everything up to and including this sequence number
    last_seq?: number;
    // key: delete the message with this key
    key?: string;
  } = {}): Promise<{ seqs: number[] }> => {
    let opts;
    if (all) {
      opts = { all: true };
    } else if (last_index != null) {
      if (last_index >= this.raw.length) {
        opts = { all: true };
      } else if (last_index < 0) {
        return { seqs: [] };
      } else {
        const last_seq = this.raw[last_index].seq;
        if (last_seq === undefined) {
          throw Error(`BUG: invalid index ${last_index}`);
        }
        opts = { last_seq };
      }
    } else if (seq != null) {
      opts = { seq };
    } else if (seqs != null) {
      opts = { seqs };
    } else if (last_seq != null) {
      opts = { last_seq };
    } else if (key != null) {
      const seq = this.kv[key]?.raw?.seq;
      if (seq === undefined) {
        return { seqs: [] };
      }
      opts = { seq };
    }
    if (this.writeGate != null) {
      // only then: an await here would reorder writes behind later requests
      await this.writeGate.promise;
    }
    return await this.persistClient.delete(opts);
  };

  // delete messages that are no longer needed since newer values have been written
  gcKv = () => {
    this.kvChangeBytes = 0;
    for (let i = 0; i < this.raw.length; i++) {
      const key = this.raw[i].key;
      // (a key that was deleted has a tombstone here, but isn't in kv)
      if (key !== undefined && this.kv[key] !== undefined) {
        if (this.raw[i].raw.length > 0 && this.raw[i] !== this.kv[key].raw) {
          this.raw[i] = {
            ...this.raw[i],
            headers: undefined,
            raw: Buffer.from(""),
          } as RawMsg;
          this.messages[i] = undefined as T;
        }
      }
    }
  };
}

export interface PublishOptions {
  // headers for this message
  headers?: Headers;
  // unique id for this message to dedup so if you send the same
  // message more than once with the same id it doesn't get published
  // multiple times.
  msgID?: string;
  // key -- if specified a key field is also stored on the server,
  // and any previous messages with the same key are deleted. Also,
  // an entry is set in this.kv[key] so that this.getKv(key), etc. work.
  key?: string;
  // if key is specified and previousSeq is set, the server throws
  // an error if the sequence number of the current key is
  // not previousSeq.  We use this with this.seqKv(key) to
  // provide read/change/write semantics and to know when we
  // should resovle a merge conflict. This is ignored if
  // key is not specified.
  previousSeq?: number;
  // if set to a number of ms AND the config option allow_msg_ttl
  // is set on this persistent stream, then
  // this message will be deleted after the given amount of time (in ms).
  ttl?: number;
  checkpoint?: CheckpointUpdate;
  timeout?: number;
}

export const cache = refCache<
  CoreStreamOptions & { client: Client },
  CoreStream
>({
  name: "core-stream",
  createObject: async (options: CoreStreamOptions & { client: Client }) => {
    const cstream = new CoreStream(options);
    await cstream.init();
    return cstream;
  },
  createKey: ({ client, ...options }) => {
    return jsonStableStringify({ id: client?.id, ...options })!;
  },
});

export async function cstream<T>(
  options: CoreStreamOptions & { client: Client },
): Promise<CoreStream<T>> {
  return await cache(requireSyncClient(options, "cstream"));
}

/*
core/client.ts -- core conat client

This is a client that has a similar API to NATS / Socket.io, but is much,
much better in so many ways:

- It has global pub/sub just like with NATS. This uses the server to
  rebroadcast messages, and for authentication.
    Better than NATS: Authentication is done for a subject *as
    needed* instead of at connection time.

- Message can be arbitrarily large and they are *automatically* divided
  into chunks and reassembled.   Better than both NATS and socket.io.

- There are multiple supported ways of encoding messages, and
  no coordination is required with the server or other clients!  E.g.,
  one message can be sent with one encoding and the next with a different
  encoding and that's fine.
     - MsgPack: https://msgpack.org/ -- a very compact encoding that handles
       dates nicely and small numbers efficiently.  This also works
       well with binary Buffer objects, which is nice.
     - JsonCodec: uses JSON.stringify and TextEncoder.  This does not work
       with Buffer or Date and is less compact, but can be very fast.

- One BIG DIFFERENCE from Nats is that when a message is sent the sender
  can optionally find out how many clients received it.  They can also wait
  until there is interest and send the message again.  This is automated so
  it's very easy to use, and it makes writing distributed services without
  race conditions making them broken temporarily much easier.  HOWEVER,
  there is one caveat -- if as an admin you create a "tap", i.e., you
  subscribe to all messages matching some pattern just to see what's going
  on, then currently that counts in the delivery count and interest, and that
  would then cause these race conditions to happen again. E.g., a user
  signs in, subscribes to their INBOX, sends a request, and gets a response
  to that inbox, but does this all quickly, and in a cluster, the server doesn't
  see the inbox yet, so it fails.  As a workaround, subscriptions to the
  subject pattern '>' are invisible, so you can always tap into '>' for debugging
  purposes.  TODO: implement a general way of making an invisible subscriber that
  doesn't count.


THE CORE API

This section contains the crucial information you have to know to build a distributed
system using Conat.   It's our take on the NATS primitives (it's not exactly the
same, but it is close).  It's basically a symmetrical pub/sub/reqest/respond model
for messaging on which you can build distributed systems.  The tricky part, which
NATS.js gets wrong (in my opinion), is implementing  this in a way that is robust
and scalable, in terms for authentication, real world browser connectivity and
so on.  Our approach is to use proven mature technology like socket.io and sqlite,
instead of writing everything from scratch.

Clients: We view all clients as plugged into a common "dial tone",
except for optional permissions that are configured when starting the server.
The methods you call on the client to build everything are:

 - subscribe, subscribeSync - subscribe to a subject which returns an
   async iterator over all messages that match the subject published by
   anyone with permission to do so.   If you provide the same optional
   queue parameter for multiple subscribers, then one subscriber in each queue
   group receives each message. The async form of this functino confirms
   the subscription was created before returning. If a client creates multiple
   subscriptions at the same time, the queue group must be the same.
   Subscriptions are guaranteed to stay valid until the client ends them;
   they do not stop working due to client or server reconnects or restarts.
   (If you need more subscriptions with different queue groups, make another
   client object.)

 - publish, publishSync - publish to a subject. The async version returns
   a count of the number of recipients, whereas the sync version is
   fire-and-forget.
   **There is no a priori size limit on messages since chunking
     is automatic.  However, we have to impose some limit, but
     it can be much larger than the socketio message size limit.**

 - request - send a message to a subject, and if there is at least one
   subscriber listening, it may respond.  If there are no subscribers,
   it throws a 503 error.  To create a microservice, subscribe
   to a subject pattern and called mesg.respond(...) on each message you
   receive.

 - requestMany - send a message to a subject, and receive many
   messages in reply.   Typically you end the response stream by sending
   a null message, but what you do is up to you.  This is very useful
   for streaming arbitrarily large data, long running changefeeds, AI
   responses, etc.


Messages:  A message mesg is:

 - Data:
   - subject  - the subject the message was sent to
   - encoding - usually MessagePack
   - raw      - encoded binary data
   - headers  - a JSON-able Javascript object.

 - Methods:
   - data: this is a property, so if you do mesg.data, then it decodes raw
     and returns the resulting Javascript object.
   - respond, respondSync: if REPLY_HEADER is set, calling this publishes a
     respond message to the original sender of the message.


Persistence:

We also implement persistent streams, where you can also set a key.  This can
be used to build the analogue of Jetstream's streams and kv stores.  The object
store isn't necessary since there is no limit on message size.  Conat's persistent
streams are compressed by default and backed by individual sqlite files, which
makes them very memory efficient and it is easy to tier storage to cloud storage.

UNIT TESTS: See packages/server/conat/test/core

MISC NOTES:

NOTE: There is a socketio msgpack parser, but it just doesn't
work at all, which is weird.  Also, I think it's impossible to
do the sort of chunking we want at the level of a socket.io
parser -- it's just not possible in that the encoding.  We customize
things purely client side without using a parser, and get a much
simpler and better result, inspired by how NATS approaches things
with opaque messages.


SUBSCRIPTION ROBUSTNESS: When you call client.subscribe(...) you get back an async iterator.
It ONLY ends when you explicitly do the standard ways of terminating
such an iterator, including calling .close() on it.  It is a MAJOR BUG
if it were to terminate for any other reason.  In particular, the subscription
MUST NEVER throw an error or silently end when the connection is dropped
then resumed, or the server is restarted, or the client connects to
a different server!  These situations can, of course, result in missing
some messages, but that's understood.  There are no guarantees at all with
a subscription that every message is received.  Finally, any time a client
disconnects and reconnects, the client ensures that all subscriptions
exist for it on the server via a sync process.

Subscription robustness is a major difference with NATS.js, which would
mysteriously terminate subscriptions for a variety of reasons, meaning that any
code using subscriptions had to be wrapped in ugly complexity to be
usable in production.

INTEREST AWARENESS: In Conat there is a cluster-aware event driving way to
wait for interest in a subject.  This is an extremely useful extension to
NATS functionality, since it makes it much easier to dynamically setup
a client and a server and exchange messages without having to poll and fail
potentially a few times.  This makes certain operations involving complicated
steps behind the scenes -- upload a file, open a file to edit with sync, etc. --
feel more responsive.

USAGE:

The following should mostly work to interactively play around with this
code and develop it.  It's NOT automatically tested and depends on your
environment though, so may break.  See the unit tests in

        packages/server/conat/test/core/

for something that definitely works perfectly.


For developing at the command line, cd to packages/backend, then in node:

   c = require('@cocalc/backend/conat/conat').connect()

or

   c = require('@cocalc/conat/core/client').connect('http://localhost:3000')

   c.watch('a')

   s = await c.subscribe('a');  for await (const x of s) { console.log(x.length)}

// in another console

   c = require('@cocalc/backend/conat/conat').connect()
   c.publish('a', 'hello there')

// in browser (right now)

   cc.conat.conat()

// client server:

   s = await c.subscribe('eval'); for await(const x of s) { x.respond(eval(x.data)) }

then in another console

   f = async () => (await c.request('eval', '2+3')).data
   await f()

   t = Date.now(); for(i=0;i<1000;i++) { await f()} ; Date.now()-t

// slower, but won't silently fail due to errors, etc.

   f2 = async () => (await c.request('eval', '2+3', {confirm:true})).data

Wildcard subject:


   c = require('@cocalc/conat/core/client').connect(); c.watch('a.*');


   c = require('@cocalc/conat/core/client').connect(); c.publish('a.x', 'foo')


Testing disconnect

   c.sub('>')
   c.conn.io.engine.close();0;

other:

  a=0; setInterval(()=>c.pub('a',a++), 250)

*/

import {
  connect as connectToSocketIO,
  type SocketOptions,
  type ManagerOptions,
} from "socket.io-client";
import { EventIterator } from "@cocalc/util/event-iterator";
import { ReceiveBudget, type ReceiveLimits } from "./receive-budget";
import type { ConnectionStats, ServerInfo } from "./types";
import { DataEncoding, decode, encode } from "./codec";
import {
  MAX_MESSAGE_HEADER_BYTES,
  REPLY_HEADER,
  validateReplySubject,
} from "./message-headers";
export { DataEncoding, decode, encode } from "./codec";
import { randomId } from "@cocalc/conat/names";
import type { JSONValue } from "@cocalc/util/types";
import { EventEmitter } from "events";
import { RecoveryScheduler } from "@cocalc/conat/recovery/scheduler";
import { HeartbeatScheduler } from "@cocalc/conat/recovery/heartbeat-scheduler";
import {
  isValidSubject,
  isValidSubjectWithoutWildcards,
  ConatError,
  headerToError,
  serviceErrorAttributes,
} from "@cocalc/conat/util";
export { ConatError, headerToError };
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { once, TimeoutError, until } from "@cocalc/util/async-utils";
import { getLogger } from "@cocalc/conat/logger";
import { refCacheSync } from "@cocalc/util/refcache";
import jsonStableStringify from "json-stable-stringify";
import { join } from "path";
import { dko, type DKO } from "@cocalc/conat/sync/dko";
import { dkv, type DKVOptions, type DKV } from "@cocalc/conat/sync/dkv";
import {
  dstream,
  type DStreamOptions,
  type DStream,
} from "@cocalc/conat/sync/dstream";
import { akv, type AKV } from "@cocalc/conat/sync/akv";
import { astream, type AStream } from "@cocalc/conat/sync/astream";
import type {
  SyncString,
  SyncStringOptions,
} from "@cocalc/conat/sync-doc/syncstring";
import type { SyncDB, SyncDBOptions } from "@cocalc/conat/sync-doc/syncdb";
import type { ImmerDB, ImmerDBOptions } from "@cocalc/conat/sync-doc/immer-db";
import {
  ensureSyncDocFactories,
  getSyncDocFactories,
} from "@cocalc/conat/sync-doc/factories";
import {
  fsClient,
  fsSubject,
  shareFsSubject,
  viewerFsSubject,
} from "@cocalc/conat/files/fs";
import TTL from "@isaacs/ttlcache";
import { abortable } from "./abort";
import { emitWithDeadline } from "./deadline-socket";
import { unsentCounts, type UnsentCounts } from "./unsent";
import {
  ConatSocketServer,
  ConatSocketClient,
  ServerSocket,
  type SocketConfiguration,
} from "@cocalc/conat/socket";
export { type ConatSocketServer, ConatSocketClient, ServerSocket };
import {
  type SyncTableOptions,
  type ConatSyncTable,
  createSyncTable,
} from "@cocalc/conat/sync/synctable";

export const MAX_INTEREST_TIMEOUT = 90_000;

const DEFAULT_WAIT_FOR_INTEREST_TIMEOUT = 30_000;

export const DEFAULT_SOCKETIO_CLIENT_OPTIONS = {
  // A major problem if we allow long polling is that we must always use at most
  // half the chunk size... because there is no way to know if recipients will be
  // using long polling to RECEIVE messages.  Not insurmountable.
  transports: ["websocket"],
  rememberUpgrade: true,

  // nodejs specific for project processes in some settings
  rejectUnauthorized: false,

  reconnection: true,
  reconnectionDelay: process.env.COCALC_TEST_MODE ? 50 : 500,
  reconnectionDelayMax: process.env.COCALC_TEST_MODE ? 500 : 15000,
  reconnectionAttempts: 9999999999, // infinite
};

const SOCKETIO_DEFAULT_TIMEOUT = 20_000;
const SERVER_DISCONNECT_RECONNECT_MIN_MS = process.env.COCALC_TEST_MODE
  ? 50
  : 1_000;
const SERVER_DISCONNECT_RECONNECT_MAX_MS = process.env.COCALC_TEST_MODE
  ? 500
  : 30_000;
const SOCKETIO_DEFAULT_RANDOMIZATION_FACTOR = 0.5;

export type InitialConnectionPolicy = {
  timeout: number;
  reconnectionDelay: number;
  reconnectionDelayMax: number;
  randomizationFactor: number;
  restoreAfterMs: number;
};

type State = "disconnected" | "connected" | "closed";

const logger = getLogger("core/client");

interface Options {
  // address = the address of a cocalc server, including the base url, e.g.,
  //
  //   https://cocalc.ai
  //
  // or for a dev server running locally with a base url:
  //
  //   http://localhost:4043/3fa218e5-7196-4020-8b30-e2127847cc4f/port/5002
  //
  // The socketio path is always /conat (after the base url) and is set automatically.
  //
  address?: string;
  inboxPrefix?: string;
  systemAccountPassword?: string;
  // set this to support using a different conat client automatically
  // for certain subjects -- this is VERY powerful, since it allows
  // doing client side routing to several different conat clusters
  // in a clean and simple way.
  routeSubject?: (
    subject: string,
  ) => { address?: string; client?: Client } | undefined;
  // Optionally retry the first transport connection more aggressively. The
  // normal Socket.IO settings are restored after connecting or after the
  // bounded startup window expires.
  initialConnectionPolicy?: InitialConnectionPolicy;
  // Reconnect, with jittered backoff, even after the server disconnects this
  // client or rejects its authentication. Socket.IO never reconnects on its
  // own after a server-initiated disconnect, so a long-lived internal client
  // (e.g., the inter-bay fabric) would otherwise stay down until restarted.
  // The server authenticates every reconnect, so revocation still holds.
  // Leave this unset for clients that a server disconnects on purpose.
  reconnectAfterServerDisconnect?: boolean;
  // Never subscribe to a reply inbox (and so never make requests). For
  // principals that may not subscribe to _INBOX at all, e.g. a connected
  // computer, which only receives on its own subject and publishes replies
  // to subjects it is given.
  disableInbox?: boolean;
}

export type ClientOptions = Options & {
  noCache?: boolean;
  recoveryConcurrency?: number;
  heartbeatConcurrency?: number;
} & Partial<SocketOptions> &
  Partial<ManagerOptions>;

const INBOX_PREFIX = "_INBOX";
const MAX_HEADER_SIZE = MAX_MESSAGE_HEADER_BYTES;

const STATS_LOOP = 45 * 1000;
const IDLE_STATS_LOOP = 5 * 60 * 1000;

// fairly long since this is to avoid leaks, not for responsiveness in the UI.
export const DEFAULT_SUBSCRIPTION_TIMEOUT = 60_000;

// long so servers don't get DOS's on startup, etc.  Also, we use interest-based
// checks when publish and request fail, so we're not depending on these to
// fail as part of the normal startup process for anything.
export let DEFAULT_REQUEST_TIMEOUT = 30_000;
export let DEFAULT_PUBLISH_TIMEOUT = 30_000;

export function setDefaultTimeouts({
  request = DEFAULT_REQUEST_TIMEOUT,
  publish = DEFAULT_PUBLISH_TIMEOUT,
}: {
  request?: number;
  publish?: number;
}) {
  DEFAULT_REQUEST_TIMEOUT = request;
  DEFAULT_PUBLISH_TIMEOUT = publish;
}

export type ConatTraceDirection = "send" | "recv";

export type ConatTracePhase =
  | "publish_chunk"
  | "recv_chunk"
  | "recv_message"
  | "drop_chunk_seq"
  | "drop_chunk_timeout";

export type ConatTraceEvent = {
  seq: number;
  ts: string;
  direction: ConatTraceDirection;
  phase: ConatTracePhase;
  client_id: string;
  address?: string;
  subject: string;
  chunk_id?: string;
  chunk_seq?: number;
  chunk_done?: boolean;
  chunk_bytes?: number;
  raw_bytes?: number;
  encoding?: DataEncoding;
  headers?: { [key: string]: JSONValue };
  decoded_preview?: string;
  decode_error?: string;
  message?: string;
};

export type ConatTraceListener = (event: ConatTraceEvent) => void;

const conatTraceListeners = new Set<ConatTraceListener>();
let conatTraceSeq = 0;

function safeStringifyPreview(value: unknown, maxChars = 2000): string {
  let text = "";
  try {
    const seen = new WeakSet<object>();
    text = JSON.stringify(
      value,
      (_key, next) => {
        if (typeof next === "object" && next != null) {
          if (seen.has(next as object)) {
            return "[Circular]";
          }
          seen.add(next as object);
        }
        if (typeof next === "bigint") {
          return `${next}n`;
        }
        if (typeof next === "function") {
          return `[Function ${next.name || "anonymous"}]`;
        }
        return next;
      },
      0,
    );
  } catch {
    try {
      text = `${value as any}`;
    } catch {
      text = "[unprintable]";
    }
  }
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}…`;
}

function emitConatTrace(event: Omit<ConatTraceEvent, "seq" | "ts">): void {
  if (conatTraceListeners.size === 0) {
    return;
  }
  const full: ConatTraceEvent = {
    ...event,
    seq: ++conatTraceSeq,
    ts: new Date().toISOString(),
  };
  for (const listener of conatTraceListeners) {
    try {
      listener(full);
    } catch {
      // never let tracing break message transport
    }
  }
}

export function onConatTrace(listener: ConatTraceListener): () => void {
  conatTraceListeners.add(listener);
  return () => {
    conatTraceListeners.delete(listener);
  };
}

interface SubscriptionOptions {
  receiveLimits?: ReceiveLimits;
  maxQueue?: number;
  maxWait?: number;
  mesgLimit?: number;
  queue?: string;
  respond?: Function;
  // timeout to create the subscription -- this may wait *until* you connect before
  // it starts ticking.
  timeout?: number;
}

interface RpcServiceOptions {
  queue?: string;
  timeout?: number;
}

type RpcServiceHandle = {
  subject: string;
  close: () => void;
  stop: () => void;
};

type RawRpcPending = {
  subject: string;
  ignoreErrorHeader?: boolean;
  resolve: (message: Message) => void;
  reject: (err: any) => void;
  timer: ReturnType<typeof setTimeout>;
  start: number;
};

// WARNING!  This is the default and you can't just change it!
// Yes, for specific messages you can, but in general DO NOT.  The reason is because, e.g.,
// JSON will turn Dates into strings, and we no longer fix that.  So unless you modify the
// JsonCodec to handle Date's properly, don't change this!!
const DEFAULT_ENCODING = DataEncoding.MsgPack;
const LOG_CLIENT_CREATION =
  process.env.COCALC_CONAT_LOG_CLIENT_CREATION === "1";
const LOG_CLIENT_CREATION_STACK =
  process.env.COCALC_CONAT_LOG_CLIENT_CREATION_STACK === "1";

function summarizeClientOptions(opts: ClientOptions) {
  const {
    address,
    path,
    inboxPrefix,
    routeSubject,
    systemAccountPassword,
    auth,
    query,
    extraHeaders,
    transports,
    noCache,
    ...rest
  } = opts as ClientOptions & {
    auth?: unknown;
    query?: unknown;
    extraHeaders?: unknown;
    transports?: unknown;
  };
  return {
    address,
    path,
    inboxPrefix,
    routeSubject: routeSubject != null,
    systemAccountPassword:
      systemAccountPassword != null ? "[redacted]" : undefined,
    auth: auth != null ? "[present]" : undefined,
    query: query != null ? "[present]" : undefined,
    extraHeaders: extraHeaders != null ? "[present]" : undefined,
    transports,
    noCache,
    ...rest,
  };
}

function clientCacheKey(opts: ClientOptions): string {
  const { routeSubject, ...rest } = opts as any;
  const key = jsonStableStringify(rest) ?? "";
  return routeSubject ? `route:${key}` : key;
}

function cocalcServerToSocketioAddress(url: string): {
  address: string;
  path: string;
} {
  const u = new URL(url, "http://dummy.org");
  const address = u.origin;
  const path = join(u.pathname, "conat");
  return { address, path };
}

const cache = refCacheSync<ClientOptions, Client>({
  name: "conat-client",
  createKey: clientCacheKey,
  createObject: (opts: ClientOptions) => {
    if (LOG_CLIENT_CREATION) {
      logger.debug("Conat: creating cached client", {
        // The cache key contains authentication headers. Never include it in
        // diagnostics; summarizeClientOptions records the useful safe shape.
        options: summarizeClientOptions(opts),
        stack: LOG_CLIENT_CREATION_STACK
          ? new Error("conat client creation").stack
          : undefined,
      });
    }
    return new Client(opts);
  },
});

export function connect(opts: ClientOptions = {}) {
  if (Object.keys(opts).length == 0) {
    // if calling connect() with no input, try cache first -- that's our default
    // for this client.  If cache empty, create with no args, which falls back
    // to an env variable.
    return cache.one() ?? cache(opts);
  }
  return cache(opts);
}

// Get any cached client, if there is one; otherwise make one
// with default options.
export function getClient() {
  return cache.one() ?? connect();
}

export class Client extends EventEmitter {
  private static readonly testInstances = new Set<Client>();
  public conn: ReturnType<typeof connectToSocketIO>;
  // queueGroups is a map from subject to the queue group for the subscription to that subject
  private queueGroups: { [subject: string]: string } = {};
  private subs: { [subject: string]: SubscriptionEmitter } = {};
  private rpcServiceQueues: { [subject: string]: string } = {};
  private rpcServiceImpls: { [subject: string]: any } = {};
  private fastRpcServiceHandlers: {
    [subject: string]: (
      payload: any,
      context?: { caller?: AuthenticatedCaller; subject?: string },
    ) => any;
  } = {};
  private rawRpcPending: Map<string, RawRpcPending> = new Map();
  private sockets: {
    // all socket servers created using this Client
    servers: { [subject: string]: ConatSocketServer };
    // all client connections created using this Client.
    clients: { [subject: string]: { [id: string]: ConatSocketClient } };
  } = { servers: {}, clients: {} };
  public readonly options: ClientOptions;
  private inboxSubject: string;
  private initializedInboxPrefix?: string;
  private inboxConnectionId?: string;
  private inbox?: EventEmitter;
  private inboxRequests = new Map<
    EventEmitter,
    Map<
      EventIterator<Message>,
      { subject: string; onInvalidate?: (err: ConatError) => void }
    >
  >();
  private inboxSubscription?: Subscription;
  private inboxGeneration = 0;
  private permissionError = {
    pub: new TTL<string, string>({ ttl: 1000 * 60 }),
    sub: new TTL<string, string>({ ttl: 1000 * 60 }),
  };
  public info: ServerInfo | undefined = undefined;
  // total number of
  public readonly stats: ConnectionStats & {
    recv0: { messages: number; bytes: number };
  } = {
    send: { messages: 0, bytes: 0 },
    recv: { messages: 0, bytes: 0 },
    // recv0 = count since last connect
    recv0: { messages: 0, bytes: 0 },
    subs: 0,
  };

  public readonly id: string = randomId();
  public state: State = "disconnected";
  private routeSubjectFn?: (
    subject: string,
  ) => { address?: string; client?: Client } | undefined;
  private routedClients: { [address: string]: Client } = {};
  private scheduledSyncSubscriptionsTimer?: ReturnType<typeof setTimeout>;
  private statsLoopTimer?: ReturnType<typeof setTimeout>;
  private statsLoopResolve?: () => void;
  private initialConnectionPolicyTimer?: ReturnType<typeof setTimeout>;
  private initialConnectionPolicyActive = false;
  private serverDisconnectReconnectTimer?: ReturnType<typeof setTimeout>;
  private serverDisconnectReconnectAttempts = 0;
  private initialConnectionSteadyOptions?: {
    timeout: number;
    reconnectionDelay: number;
    reconnectionDelayMax: number;
    randomizationFactor: number;
  };
  private lastSentRecvStats = { messages: 0, bytes: 0 };
  private lastSentRecvStatsAt = 0;
  public readonly recoveryScheduler: RecoveryScheduler;
  public readonly heartbeatScheduler: HeartbeatScheduler;

  private getAddressForLog(): string {
    return this.options?.address ?? "<unknown address>";
  }

  constructor(options: ClientOptions) {
    super();
    if (process.env.COCALC_TEST_MODE) {
      Client.testInstances.add(this);
    }
    if (!options.address) {
      if (!process.env.CONAT_SERVER) {
        throw Error(
          "Must specify address or set CONAT_SERVER environment variable",
        );
      }
      options = { ...options, address: process.env.CONAT_SERVER };
    }
    const {
      routeSubject,
      initialConnectionPolicy,
      reconnectAfterServerDisconnect,
      ...rest
    } = options;
    this.routeSubjectFn = routeSubject;
    this.options = {
      ...rest,
      initialConnectionPolicy,
      reconnectAfterServerDisconnect,
    } as ClientOptions;
    this.setMaxListeners(1000);
    this.recoveryScheduler = new RecoveryScheduler({
      canRun: () => !this.isClosed(),
      isTransportReady: () => this.isConnected(),
      maxConcurrentRecoveries: this.options.recoveryConcurrency,
    });
    this.heartbeatScheduler = new HeartbeatScheduler({
      canRun: () => !this.isClosed(),
      maxConcurrentHeartbeats: this.options.heartbeatConcurrency,
    });
    this.on("connected", this.recoveryScheduler.noteTransportConnected);
    this.on("disconnected", this.recoveryScheduler.noteTransportDisconnected);

    // for socket.io the address has no base url
    const { address, path } = cocalcServerToSocketioAddress(
      this.options.address!,
    );
    const useInitialConnectionPolicy =
      initialConnectionPolicy != null &&
      (rest.reconnection ?? DEFAULT_SOCKETIO_CLIENT_OPTIONS.reconnection) !==
        false;
    const initialSocketOptions = useInitialConnectionPolicy
      ? {
          timeout: initialConnectionPolicy.timeout,
          reconnectionDelay: initialConnectionPolicy.reconnectionDelay,
          reconnectionDelayMax: initialConnectionPolicy.reconnectionDelayMax,
          randomizationFactor: initialConnectionPolicy.randomizationFactor,
        }
      : undefined;
    if (useInitialConnectionPolicy) {
      this.initialConnectionPolicyActive = true;
      this.initialConnectionSteadyOptions = {
        timeout: rest.timeout ?? SOCKETIO_DEFAULT_TIMEOUT,
        reconnectionDelay:
          rest.reconnectionDelay ??
          DEFAULT_SOCKETIO_CLIENT_OPTIONS.reconnectionDelay,
        reconnectionDelayMax:
          rest.reconnectionDelayMax ??
          DEFAULT_SOCKETIO_CLIENT_OPTIONS.reconnectionDelayMax,
        randomizationFactor:
          rest.randomizationFactor ?? SOCKETIO_DEFAULT_RANDOMIZATION_FACTOR,
      };
    }
    logger.debug(`Conat: Connecting to ${this.getAddressForLog()}...`);
    //     if (options.extraHeaders == null) {
    //       console.trace("WARNING: no auth set");
    //     }
    this.conn = connectToSocketIO(address, {
      ...DEFAULT_SOCKETIO_CLIENT_OPTIONS,
      // it is necessary to manually managed reconnects due to a bugs
      // in socketio that has stumped their devs
      //   -- https://github.com/socketio/socket.io/issues/5197
      // So no matter what options are set, we never use socketio's
      // reconnection logic. if options.reconnection is true or
      // not given, then we implement (in this file) reconnect ourselves.
      // The browser frontend explicit sets options.reconnection false
      // and uses its own logic.
      ...rest,
      ...initialSocketOptions,
      ...(rest.systemAccountPassword
        ? {
            extraHeaders: {
              ...rest.extraHeaders,
              Cookie: `sys=${rest.systemAccountPassword}`,
            },
          }
        : undefined),
      path,
      reconnection:
        rest.reconnection ?? DEFAULT_SOCKETIO_CLIENT_OPTIONS.reconnection,
    });

    this.conn.on("info", (info, ack) => {
      if (typeof ack == "function") {
        ack();
      }
      // close() deletes this.options; a late info event must not touch it.
      if (this.isClosed()) {
        return;
      }
      const firstTime = this.info == null;
      this.info = info;
      const prefixChanged =
        this.initializedInboxPrefix !== this.getInboxPrefix();
      if (
        !this.options.disableInbox &&
        (firstTime || prefixChanged || this.inboxConnectionId !== this.conn.id)
      ) {
        void this.initInbox({ preserve: !prefixChanged }).catch((err) => {
          if (this.isClosed()) {
            return;
          }
          logger.debug(`Conat: failed to initialize inbox -- ${err}`);
        });
      }
      this.emit("info", info);
      if (this.scheduledSyncSubscriptionsTimer != null) {
        clearTimeout(this.scheduledSyncSubscriptionsTimer);
      }
      this.scheduledSyncSubscriptionsTimer = setTimeout(
        () => {
          this.scheduledSyncSubscriptionsTimer = undefined;
          void this.syncSubscriptions();
          // Re-sent on every sign-in, so a failure here (e.g., the socket
          // dropped again mid-sync) is retried by the next connection.
          void this.syncRpcServices().catch((err) => {
            logger.debug(
              `Conat: failed to sync rpc services with ${this.getAddressForLog()} -- ${err}`,
            );
          });
        },
        firstTime ? 3000 : 0,
      );
      this.scheduledSyncSubscriptionsTimer.unref?.();
    });
    this.conn.on("permission", ({ message, type, subject }) => {
      logger.debug(message);
      this.permissionError[type]?.set(subject, message);
    });
    this.conn.on("rpc-request", this.handleRpcRequest);
    this.conn.on("rpc-raw-request", this.handleRawRpcRequest);
    this.conn.on("fast-rpc-request", this.handleFastRpcRequest);
    this.conn.on("rpc-raw-response", this.handleRawRpcResponse);
    this.conn.on("connect", async () => {
      this.restoreInitialConnectionPolicy();
      this.serverDisconnectReconnectAttempts = 0;
      logger.debug(`Conat: Connected to ${this.getAddressForLog()}`);
      if (this.conn.connected) {
        this.setState("connected");
      }
    });
    this.conn.io.on("error", (err) => {
      logger.debug(
        `Conat: Error connecting to ${this.getAddressForLog()} -- ${err}`,
      );
    });
    this.conn.on("connect_error", (err) => {
      // A rejected connection is final for Socket.IO; an active socket is
      // still retrying under the normal reconnection policy.
      if (!this.conn.active) {
        this.scheduleServerDisconnectReconnect(`connect_error: ${err}`);
      }
    });
    this.conn.on("disconnect", async (reason) => {
      if (this.isClosed()) {
        return;
      }
      if (reason === "io server disconnect") {
        this.scheduleServerDisconnectReconnect(reason);
      }
      this.stats.recv0 = { messages: 0, bytes: 0 }; // reset on disconnect
      this.lastSentRecvStats = { messages: 0, bytes: 0 };
      this.lastSentRecvStatsAt = 0;
      this.setState("disconnected");
      this.disconnectAllSockets();
    });
    if (rest.autoConnect !== false) {
      this.startInitialConnectionPolicyTimer();
      this.conn.io.connect();
    }
    this.statsLoop();
  }

  // Allow late binding of a routing function so callers can retrofit routing onto
  // an already-created client (useful when an early connection was made before
  // routing was configured).
  public setRouteSubject(
    routeSubject?: (
      subject: string,
    ) => { address?: string; client?: Client } | undefined,
  ) {
    this.routeSubjectFn = routeSubject;
    return this;
  }

  // The client whose connection actually carries traffic for subject; this
  // client itself unless routeSubject sends it elsewhere.
  transportClientFor = (subject: string): Client => this.resolveClient(subject);

  private resolveClient = (subject: string): Client => {
    const routed = this.routeSubjectFn?.(subject);
    if (!routed) {
      return this;
    }
    if (routed.client) {
      return routed.client;
    }
    const address = routed.address;
    if (!address || address === this.options.address) {
      return this;
    }
    if (!this.routedClients[address]) {
      this.routedClients[address] = connect({
        ...(this.options as ClientOptions),
        address,
        routeSubject: undefined,
      });
    }
    return this.routedClients[address];
  };

  cluster = async () => {
    return await this.conn.timeout(10000).emitWithAck("cluster");
  };

  disconnect = () => {
    if (this.isClosed()) {
      return;
    }
    this.disconnectAllSockets();
    // @ts-ignore
    const timer = setTimeout(() => this.conn.io.disconnect(), 1);
    timer.unref?.();
  };

  connect = () => {
    this.startInitialConnectionPolicyTimer();
    this.conn.io.connect();
  };

  private scheduleServerDisconnectReconnect = (reason: string) => {
    if (
      !this.options.reconnectAfterServerDisconnect ||
      this.isClosed() ||
      this.serverDisconnectReconnectTimer != null
    ) {
      return;
    }
    const base = Math.min(
      SERVER_DISCONNECT_RECONNECT_MAX_MS,
      SERVER_DISCONNECT_RECONNECT_MIN_MS *
        2 ** Math.min(this.serverDisconnectReconnectAttempts, 16),
    );
    this.serverDisconnectReconnectAttempts += 1;
    const delay = Math.round(base * (0.5 + Math.random()));
    logger.debug(
      `Conat: ${this.getAddressForLog()} ended the connection (${reason}); reconnecting in ${delay}ms`,
    );
    this.serverDisconnectReconnectTimer = setTimeout(() => {
      this.serverDisconnectReconnectTimer = undefined;
      if (this.isClosed() || this.conn.connected || this.conn.active) {
        return;
      }
      this.conn.connect();
    }, delay);
    this.serverDisconnectReconnectTimer.unref?.();
  };

  private startInitialConnectionPolicyTimer = () => {
    if (
      !this.initialConnectionPolicyActive ||
      this.initialConnectionPolicyTimer != null
    ) {
      return;
    }
    const restoreAfterMs = this.options.initialConnectionPolicy?.restoreAfterMs;
    if (restoreAfterMs == null) {
      return;
    }
    this.initialConnectionPolicyTimer = setTimeout(
      this.restoreInitialConnectionPolicy,
      restoreAfterMs,
    );
    this.initialConnectionPolicyTimer.unref?.();
  };

  private restoreInitialConnectionPolicy = () => {
    if (!this.initialConnectionPolicyActive) {
      return;
    }
    this.initialConnectionPolicyActive = false;
    if (this.initialConnectionPolicyTimer != null) {
      clearTimeout(this.initialConnectionPolicyTimer);
      this.initialConnectionPolicyTimer = undefined;
    }
    const steady = this.initialConnectionSteadyOptions;
    this.initialConnectionSteadyOptions = undefined;
    if (steady == null || this.isClosed()) {
      return;
    }
    this.conn.io.timeout(steady.timeout);
    this.conn.io.reconnectionDelay(steady.reconnectionDelay);
    this.conn.io.reconnectionDelayMax(steady.reconnectionDelayMax);
    this.conn.io.randomizationFactor(steady.randomizationFactor);
  };

  isConnected = () => this.state == "connected";

  getUnsentCounts = (): UnsentCounts => {
    const engine = this.conn.io?.engine;
    const { packets, bytes } = unsentCounts(
      engine?.writeBuffer,
      (engine?.transport as any)?.ws,
    );
    // sendBuffer: kept until connected again
    return { packets: packets + this.conn.sendBuffer.length, bytes };
  };

  isSignedIn = () => !!(this.info?.user && !this.info?.user?.error);

  // this has NO timeout by default
  waitUntilSignedIn = reuseInFlight(
    async ({ timeout }: { timeout?: number } = {}) => {
      const deadline =
        timeout != null && timeout > 0 ? Date.now() + timeout : undefined;
      // not "signed in" if --
      //   - not connected, or
      //   - no info at all (which gets sent on sign in)
      //   - or the user is {error:....}, which is what happens when sign in fails
      //     e.g., do to an expired cookie
      while (
        this.info == null ||
        this.state != "connected" ||
        this.info?.user?.error
      ) {
        // A caller may arrive after the failed handshake's info event. Do not
        // wait for another event on that connection; a disconnected client can
        // still wait for a new handshake instead of reusing the old failure.
        if (
          this.state === "connected" &&
          this.info?.user?.error &&
          !this.options.reconnectAfterServerDisconnect
        ) {
          throw Error(`failed to sign in - ${this.info.user.error}`);
        }
        // A client that reconnects after a rejected handshake (e.g., the
        // inter-bay fabric while the seed's registry is unavailable) waits
        // for its next handshake instead, until the caller's timeout.
        const remaining = deadline == null ? timeout : deadline - Date.now();
        if (remaining != null && remaining <= 0) {
          throw new TimeoutError(
            `once: timeout of ${timeout}ms waiting for "info"`,
          );
        }
        await once(this, "info", remaining);
        if (
          this.info?.user?.error &&
          !this.options.reconnectAfterServerDisconnect
        ) {
          throw Error(`failed to sign in - ${this.info.user.error}`);
        }
      }
    },
  );

  private waitForStatsLoopTick = async (ms: number) => {
    const delayMs = Math.max(0, ms);
    await new Promise<void>((resolve) => {
      this.statsLoopResolve = () => {
        this.statsLoopResolve = undefined;
        resolve();
      };
      this.statsLoopTimer = setTimeout(() => {
        this.statsLoopTimer = undefined;
        this.statsLoopResolve?.();
      }, delayMs);
      this.statsLoopTimer.unref?.();
    });
  };

  private statsLoop = async () => {
    while (!this.isClosed()) {
      try {
        await this.waitUntilConnected();
        if (this.isClosed()) {
          return;
        }
        const recv0 = this.stats.recv0;
        const recvChanged =
          recv0.messages !== this.lastSentRecvStats.messages ||
          recv0.bytes !== this.lastSentRecvStats.bytes;
        const now = Date.now();
        const idleRefreshDue =
          this.lastSentRecvStatsAt === 0 ||
          now - this.lastSentRecvStatsAt >= IDLE_STATS_LOOP;
        if (recvChanged || idleRefreshDue) {
          this.conn.emit("stats", { recv0 });
          this.lastSentRecvStats = {
            messages: recv0.messages,
            bytes: recv0.bytes,
          };
          this.lastSentRecvStatsAt = now;
        }
      } catch {}
      if (this.isClosed()) {
        return;
      }
      await this.waitForStatsLoopTick(STATS_LOOP);
    }
  };

  interest = async (subject: string): Promise<boolean> => {
    return await this.waitForInterest(subject, { timeout: 0 });
  };

  waitForInterest = async (
    subject: string,
    {
      timeout = MAX_INTEREST_TIMEOUT,
      deadline,
      signal,
    }: {
      timeout?: number;
      deadline?: number;
      signal?: AbortSignal;
    } = {},
  ) => {
    if (!isValidSubjectWithoutWildcards(subject)) {
      throw Error(
        `subject ${subject} must be a valid subject without wildcards`,
      );
    }
    timeout = Math.min(timeout, MAX_INTEREST_TIMEOUT);
    try {
      if (deadline != null) {
        return await emitWithDeadline(
          this.conn,
          "wait-for-interest",
          (remaining) => ({ subject, timeout: remaining }),
          {
            timeout,
            deadline,
            signal,
            isReady: () =>
              this.isConnected() && this.info != null && !this.info.user?.error,
            isClosed: this.isClosed,
          },
        );
      }
      const response = await this.conn
        .timeout(timeout ? timeout : 10000)
        .emitWithAck("wait-for-interest", { subject, timeout });
      return response;
    } catch (err) {
      signal?.throwIfAborted();
      throw toConatError(err, { subject });
    }
  };

  recvStats = (bytes: number) => {
    this.stats.recv.messages += 1;
    this.stats.recv.bytes += bytes;
    this.stats.recv0.messages += 1;
    this.stats.recv0.bytes += bytes;
  };

  // There should usually be no reason to call this because socket.io
  // is so good at abstracting this away. It's useful for unit testing.
  waitUntilConnected = reuseInFlight(async () => {
    if (this.conn.connected) {
      return;
    }
    // @ts-ignore
    await once(this.conn, "connect");
  });

  waitUntilReady = reuseInFlight(async () => {
    await this.waitUntilSignedIn();
    await this.waitUntilConnected();
  });

  private setState = (state: State) => {
    if (this.isClosed() || this.state == state) {
      return;
    }
    this.state = state;
    this.emit(state);
  };

  private temporaryInboxSubject = () => {
    if (!this.inboxSubject) {
      throw Error("inbox not setup properly");
    }
    return `${this.inboxSubject}.${randomId()}`;
  };

  // Separate branch from request/reply multiplexing for persistent protocols.
  socketInboxSubject = async (): Promise<string> => {
    await this.getInbox();
    return `${this.inboxSubject}.socket.${randomId()}`;
  };

  private getInbox = reuseInFlight(async (): Promise<EventEmitter> => {
    // options is deleted by close(); a closed client fails below with "closed".
    if (this.options?.disableInbox) {
      throw new ConatError("this client has no inbox (disableInbox)", {
        code: 400,
      });
    }
    if (this.inbox == null) {
      if (this.isClosed()) {
        throw Error("closed");
      }
      try {
        await once(this, "inbox");
      } catch (err) {
        const message = `${err?.message ?? err ?? ""}`;
        if (
          this.isClosed() ||
          message.includes(`not emitted before "closed"`)
        ) {
          throw new ConatError("closed", { code: 408 });
        }
        throw err;
      }
    }
    if (this.inbox == null) {
      throw Error("bug");
    }
    return this.inbox;
  });

  // if inboxPrefixHook is set, it will be called with the sign-in
  // info, and what it retujrns will be used as the inboxPrefix,
  // instead of using this.options.inboxPrefix.  This is useful because
  // the inbox prefix you might want to use could depend on your
  // identity wrt a remote server (example: a project api key knows
  // the project_id but the client might not).
  public inboxPrefixHook?: (info: ServerInfo | undefined) => string | undefined;
  private getInboxPrefix = () =>
    this.inboxPrefixHook?.(this.info) ??
    this.options?.inboxPrefix ??
    INBOX_PREFIX;

  private initInbox = async ({ preserve = false } = {}) => {
    const preservedInbox = preserve ? this.inbox : undefined;
    const preservedSubject = preservedInbox ? this.inboxSubject : undefined;
    for (const inbox of this.inboxRequests.keys()) {
      if (inbox !== preservedInbox) this.invalidateInboxRequests(inbox);
    }
    // A new authenticated namespace must not reuse replies or subscriptions
    // from the previous one, including an initialization still in flight.
    const generation = ++this.inboxGeneration;
    this.inboxSubscription?.close();
    this.inboxSubscription = undefined;
    this.inbox = undefined;
    // For request/respond instead of setting up one
    // inbox *every time there is a request*, we setup a single
    // inbox once and for all for all responses.  We listen for
    // everything to inbox...Prefix.* and emit it via this.inbox.
    // The request sender then listens on this.inbox for the response.
    // We *could* use a regular subscription for each request,
    // but (1) that massively increases the load on the server for
    // every single request (having to create and destroy subscriptions)
    // and (2) there is a race condition between creating that subscription
    // and getting the response; it's fine with one server, but with
    // multiple servers solving the race condition would slow everything down
    // due to having to wait for so many acknowledgements.  Instead, we
    // remove all those problems by just using a single inbox subscription.
    const inboxPrefix = this.getInboxPrefix();
    if (!inboxPrefix.startsWith(INBOX_PREFIX)) {
      throw Error(`custom inboxPrefix must start with '${INBOX_PREFIX}'`);
    }
    this.initializedInboxPrefix = inboxPrefix;
    this.inboxConnectionId = this.conn.id;
    const inboxSubject = preservedSubject ?? `${inboxPrefix}.${randomId()}`;
    this.inboxSubject = inboxSubject;
    const superseded = () =>
      this.isClosed() || generation !== this.inboxGeneration;
    let sub;
    await until(
      async () => {
        if (superseded()) return true;
        try {
          await this.waitUntilSignedIn();
          if (superseded()) return true;
          sub = await this.subscribe(inboxSubject + ".*");
          return true;
        } catch (err) {
          if (superseded()) {
            return true;
          }
          // this should only fail due to permissions issues, at which point
          // request can't work, but pub/sub can.
          if (!process.env.COCALC_TEST_MODE) {
            console.log(`WARNING: inbox not available -- ${err}`);
          }
        }
        return false;
      },
      { start: 3000, max: 30000 },
    );
    if (superseded()) {
      sub?.close();
      return;
    }

    this.inboxSubscription = sub;
    const inbox = preservedInbox ?? new EventEmitter();
    this.inbox = inbox;
    (async () => {
      for await (const mesg of sub) {
        if (superseded()) {
          return;
        }
        inbox.emit(mesg.subject, mesg);
      }
    })();
    this.emit("inbox", inboxSubject);
  };

  private trackInboxRequest(
    inbox: EventEmitter,
    sub: EventIterator<Message>,
    subject: string,
    onInvalidate?: (err: ConatError) => void,
  ) {
    if (inbox !== this.inbox || this.isClosed()) {
      sub.cancel();
      throw new ConatError("request reply inbox was replaced", {
        code: "CONNECTION_LOST",
        subject,
      });
    }
    let requests = this.inboxRequests.get(inbox);
    if (!requests) {
      requests = new Map();
      this.inboxRequests.set(inbox, requests);
    }
    requests.set(sub, { subject, onInvalidate });
  }

  private untrackInboxRequest(
    inbox: EventEmitter,
    sub: EventIterator<Message>,
  ) {
    const requests = this.inboxRequests.get(inbox);
    requests?.delete(sub);
    if (!requests?.size) this.inboxRequests.delete(inbox);
  }

  private invalidateInboxRequests(inbox: EventEmitter) {
    const requests = this.inboxRequests.get(inbox);
    this.inboxRequests.delete(inbox);
    for (const [sub, { subject, onInvalidate }] of requests ?? []) {
      // Losing the response channel says nothing about execution. Recovery
      // belongs to the operation protocol, not automatic transport replay.
      const err = new ConatError("request reply inbox was replaced or closed", {
        code: "CONNECTION_LOST",
        subject,
      });
      // Stop pending transport admission too, not just response consumption.
      // Normal iterator completion only untracks and must not invoke this.
      onInvalidate?.(err);
      sub.cancel(err);
    }
  }

  private isClosed = () => {
    return this.state == "closed";
  };

  close = () => {
    if (this.isClosed()) {
      return;
    }
    if (this.scheduledSyncSubscriptionsTimer != null) {
      clearTimeout(this.scheduledSyncSubscriptionsTimer);
      this.scheduledSyncSubscriptionsTimer = undefined;
    }
    if (this.statsLoopTimer != null) {
      clearTimeout(this.statsLoopTimer);
      this.statsLoopTimer = undefined;
    }
    if (this.initialConnectionPolicyTimer != null) {
      clearTimeout(this.initialConnectionPolicyTimer);
      this.initialConnectionPolicyTimer = undefined;
    }
    if (this.serverDisconnectReconnectTimer != null) {
      clearTimeout(this.serverDisconnectReconnectTimer);
      this.serverDisconnectReconnectTimer = undefined;
    }
    this.recoveryScheduler.close();
    this.heartbeatScheduler.close();
    this.statsLoopResolve?.();
    delete this.statsLoopResolve;
    for (const addr in this.routedClients) {
      try {
        this.routedClients[addr]?.close();
      } catch {}
    }
    this.routedClients = {};
    this.setState("closed");
    for (const inbox of this.inboxRequests.keys())
      this.invalidateInboxRequests(inbox);
    this.removeAllListeners();
    this.closeAllSockets();
    // @ts-ignore
    delete this.sockets;
    for (const subject in this.queueGroups) {
      this.conn.emit("unsubscribe", { subject });
      delete this.queueGroups[subject];
    }
    for (const subject in this.rpcServiceQueues) {
      this.conn.emit("rpc-service-close", { subject });
      delete this.rpcServiceQueues[subject];
      delete this.rpcServiceImpls[subject];
      delete this.fastRpcServiceHandlers[subject];
    }
    for (const pending of this.rawRpcPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ConatError("closed", { code: 499 }));
    }
    this.rawRpcPending.clear();
    for (const sub of Object.values(this.subs)) {
      sub.refCount = 0;
      sub.close();
      // @ts-ignore
      delete this.subs;
    }
    // @ts-ignore
    delete this.queueGroups;
    // @ts-ignore
    delete this.rpcServiceQueues;
    // @ts-ignore
    delete this.rpcServiceImpls;
    // @ts-ignore
    delete this.fastRpcServiceHandlers;
    // @ts-ignore
    delete this.rawRpcPending;
    // @ts-ignore
    delete this.inboxSubject;
    delete this.inbox;
    // @ts-ignore
    delete this.options;
    // @ts-ignore
    delete this.info;
    // @ts-ignore
    delete this.permissionError;

    try {
      const manager: any = this.conn.io;
      if (manager != null) {
        manager.opts = { ...manager.opts, reconnection: false };
        manager.skipReconnect = true;
        manager._reconnecting = false;
      }
    } catch {}
    try {
      this.conn.disconnect();
    } catch {}
    try {
      this.conn.close();
    } catch {}
    Client.testInstances.delete(this);
  };

  static closeAllForTests = (): void => {
    if (!process.env.COCALC_TEST_MODE) {
      return;
    }
    for (const client of Array.from(Client.testInstances)) {
      try {
        client.close();
      } catch {
        // best-effort test cleanup only
      }
    }
  };

  private syncSubscriptions = reuseInFlight(async () => {
    let fails = 0;
    await until(
      async () => {
        if (this.isClosed()) return true;
        try {
          if (this.info == null) {
            // no point in trying until we are signed in and connected
            await once(this, "info");
          }
          if (this.isClosed()) return true;
          await this.waitUntilConnected();
          if (this.isClosed()) return true;
          const stable = await this.syncSubscriptions0(10000);
          if (stable) {
            return true;
          }
        } catch (err) {
          fails++;
          if (fails >= 3) {
            console.log(
              `WARNING: failed to sync subscriptions ${fails} times -- ${err}`,
            );
          }
        }
        return false;
      },
      { start: 1000, max: 15000 },
    );
  });

  // syncSubscriptions0 ensures that we're subscribed on server
  // to what we think we're subscribed to, or throws an error.
  private syncSubscriptions0 = async (timeout: number): Promise<boolean> => {
    if (this.isClosed()) return true;
    if (this.info == null) {
      throw Error("not signed in");
    }
    const subs = await this.getSubscriptions(timeout);
    //     console.log("syncSubscriptions", {
    //       server: subs,
    //       client: Object.keys(this.queueGroups),
    //     });
    const missing: { subject: string; queue: string }[] = [];
    for (const subject in this.queueGroups) {
      // subscribe on backend to all subscriptions we think we should have that
      // the server does not have
      if (!subs.has(subject)) {
        missing.push({
          subject,
          queue: this.queueGroups[subject],
        });
      }
    }
    let stable = true;
    if (missing.length > 0) {
      stable = false;
      const resp = await this.conn
        .timeout(timeout)
        .emitWithAck("subscribe", missing);
      // some subscription could fail due to permissions changes, e.g., user got
      // removed from a project.
      for (let i = 0; i < missing.length; i++) {
        if (resp[i].error) {
          const sub = this.subs[missing[i].subject];
          if (sub != null) {
            sub.close(true);
          }
        }
      }
    }
    const extra: { subject: string }[] = [];
    for (const subject of subs) {
      if (this.queueGroups[subject] == null) {
        // server thinks we're subscribed but we do not think so, so cancel that
        extra.push({ subject });
      }
    }
    if (extra.length > 0) {
      await this.conn.timeout(timeout).emitWithAck("unsubscribe", extra);
      stable = false;
    }
    return stable;
  };

  private syncRpcServices = reuseInFlight(async () => {
    if (this.isClosed() || isEmpty(this.rpcServiceQueues)) {
      return;
    }
    await this.waitUntilConnected();
    if (this.isClosed() || isEmpty(this.rpcServiceQueues)) {
      return;
    }
    const services = Object.entries(this.rpcServiceQueues).map(
      ([subject, queue]) => ({ subject, queue }),
    );
    const resp = await this.conn
      .timeout(DEFAULT_SUBSCRIPTION_TIMEOUT)
      .emitWithAck("rpc-service", services);
    for (let i = 0; i < services.length; i++) {
      if (resp?.[i]?.error) {
        delete this.rpcServiceQueues[services[i].subject];
        delete this.rpcServiceImpls[services[i].subject];
        delete this.fastRpcServiceHandlers[services[i].subject];
      }
    }
  });

  private handleRpcRequest = async (
    { subject, pattern, encoding, raw, headers, caller },
    respond,
  ) => {
    if (respond == null) {
      return;
    }
    const impl = this.rpcServiceImpls[pattern];
    if (impl == null) {
      respond({
        error: `rpc service '${pattern}' is not registered`,
        code: 503,
      });
      return;
    }
    const request = new Message({
      encoding,
      raw,
      headers,
      client: this,
      subject,
      caller,
    });
    this.recvStats(raw?.byteLength ?? raw?.length ?? 0);
    try {
      const [name, args] = request.data;
      const f = impl[name];
      if (f == null) {
        throw Error(`${name} not defined`);
      }
      const response = messageData(await f.apply(request, args));
      this.stats.send.messages += 1;
      this.stats.send.bytes += response.raw.length;
      respond({
        encoding: response.encoding,
        raw: response.raw,
        headers: response.headers,
      });
    } catch (err) {
      const response = messageData(null, {
        headers: {
          error: err instanceof Error ? err.message : `${err}`,
          error_attrs: {
            code: (err as any)?.code,
            errno: (err as any)?.errno,
            path: (err as any)?.path,
            syscall: (err as any)?.syscall,
            subject: (err as any)?.subject,
          },
        },
      });
      respond({
        encoding: response.encoding,
        raw: response.raw,
        headers: response.headers,
      });
    }
  };

  private handleRawRpcRequest = async ({
    requestId,
    subject,
    pattern,
    encoding,
    raw,
    headers,
    caller,
  }) => {
    const respond = (response) => {
      if (!this.isClosed()) {
        this.conn.emit("rpc-raw-response", { requestId, ...response });
      }
    };
    const impl = this.rpcServiceImpls[pattern];
    if (impl == null) {
      respond({
        error: `rpc service '${pattern}' is not registered`,
        code: 503,
      });
      return;
    }
    const request = new Message({
      encoding,
      raw,
      headers,
      client: this,
      subject,
      caller,
    });
    this.recvStats(raw?.byteLength ?? raw?.length ?? 0);
    try {
      const [name, args] = request.data;
      const f = impl[name];
      if (f == null) {
        throw Error(`${name} not defined`);
      }
      const response = messageData(await f.apply(request, args));
      this.stats.send.messages += 1;
      this.stats.send.bytes += response.raw.length;
      respond({
        encoding: response.encoding,
        raw: response.raw,
        headers: response.headers,
      });
    } catch (err) {
      const response = messageData(null, {
        headers: {
          error: err instanceof Error ? err.message : `${err}`,
          error_attrs: {
            code: (err as any)?.code,
            errno: (err as any)?.errno,
            path: (err as any)?.path,
            syscall: (err as any)?.syscall,
            subject: (err as any)?.subject,
          },
        },
      });
      respond({
        encoding: response.encoding,
        raw: response.raw,
        headers: response.headers,
      });
    }
  };

  private handleRawRpcResponse = (response) => {
    const requestId = response?.requestId;
    const pending = this.rawRpcPending.get(requestId);
    if (pending == null) {
      return;
    }
    clearTimeout(pending.timer);
    this.rawRpcPending.delete(requestId);
    if (response?.error) {
      pending.reject(
        new ConatError(response.error, {
          code: response.code,
          subject: pending.subject,
        }),
      );
      return;
    }
    const resp = new Message({
      encoding: response.encoding,
      raw: response.raw,
      headers: response.headers,
      client: this,
      subject: pending.subject,
    });
    this.recvStats(response.raw?.byteLength ?? response.raw?.length ?? 0);
    if (!pending.ignoreErrorHeader && resp.headers?.error) {
      pending.reject(headerToError(resp.headers));
      return;
    }
    pending.resolve(resp);
  };

  private handleFastRpcRequest = async (
    { pattern, payload, caller, subject },
    respond,
  ) => {
    const handlerStart = Date.now();
    if (respond == null) {
      return;
    }
    const handler = this.fastRpcServiceHandlers[pattern];
    if (handler == null) {
      respond({
        error: `fast rpc service '${pattern}' is not registered`,
        code: 503,
        serviceHandlerMs: Date.now() - handlerStart,
      });
      return;
    }
    try {
      const response = await handler(payload, { caller, subject });
      respond({
        ...response,
        serviceHandlerMs: Date.now() - handlerStart,
      });
    } catch (err) {
      respond({
        error: err instanceof Error ? err.message : `${err}`,
        ...serviceErrorAttributes(err),
        serviceHandlerMs: Date.now() - handlerStart,
      });
    }
  };

  numSubscriptions = () => Object.keys(this.queueGroups).length;

  private getSubscriptions = async (
    timeout = DEFAULT_REQUEST_TIMEOUT,
  ): Promise<Set<string>> => {
    const subs = await this.conn
      .timeout(timeout)
      .emitWithAck("subscriptions", null);
    return new Set(subs);
  };

  // returns EventEmitter that emits 'message', mesg: Message
  private subscriptionEmitter = (
    subject: string,
    {
      closeWhenOffCalled,
      queue,
      confirm,
      timeout,
      receiveLimits,
    }: {
      // if true, when the off method of the event emitter is called, then
      // the entire subscription is closed. This is very useful when we wrap the
      // EvenEmitter in an async iterator.
      closeWhenOffCalled?: boolean;

      // the queue group -- if not given, then one is randomly assigned.
      queue?: string;

      // confirm -- get confirmation back from server that subscription was created
      confirm?: boolean;

      // how long to wait to confirm creation of the subscription;
      // only explicitly *used* when confirm=true, but always must be set.
      timeout?: number;
      receiveLimits?: ReceiveLimits;
    } = {},
  ): { sub: SubscriptionEmitter; promise? } => {
    // Having timeout set at all is absolutely critical because if the connection
    // goes down while making the subscription, having some timeout causes
    // socketio to throw an error, which avoids a huge potential subscription
    // leak.  We set this by default to DEFAULT_SUBSCRIPTION_TIMEOUT.
    if (!timeout) {
      timeout = DEFAULT_SUBSCRIPTION_TIMEOUT;
    }
    if (this.isClosed()) {
      throw Error("closed");
    }
    if (!isValidSubject(subject)) {
      throw Error(`invalid subscribe subject '${subject}'`);
    }
    if (this.permissionError.sub.has(subject)) {
      const message = this.permissionError.sub.get(subject)!;
      logger.debug(message);
      throw new ConatError(message, { code: 403 });
    }
    let sub = this.subs[subject];
    if (sub != null) {
      if (!sub.matchesReceiveLimits(receiveLimits))
        throw Error("incompatible receive limits for shared subscription");
      if (queue && this.queueGroups[subject] != queue) {
        throw Error(
          `client can only have one queue group subscription for a given subject -- subject='${subject}', queue='${queue}'`,
        );
      }
      sub.refCount += 1;
      return { sub, promise: undefined };
    }
    if (this.queueGroups[subject] != null) {
      throw Error(`already subscribed to '${subject}'`);
    }
    if (!queue) {
      queue = randomId();
    }
    this.queueGroups[subject] = queue;
    sub = new SubscriptionEmitter({
      client: this,
      subject,
      closeWhenOffCalled,
      receiveLimits,
    });
    this.subs[subject] = sub;
    this.stats.subs++;
    let promise;
    if (confirm) {
      const f = async () => {
        let response;
        try {
          if (timeout) {
            response = await this.conn
              .timeout(timeout)
              .emitWithAck("subscribe", { subject, queue });
          } else {
            // this should never be used -- see above
            response = await this.conn.emitWithAck("subscribe", {
              subject,
              queue,
            });
          }
        } catch (err) {
          throw toConatError(err, { subject });
        }
        if (response?.error) {
          throw new ConatError(response.error, { code: response.code });
        }
        return response;
      };
      promise = f();
    } else {
      this.conn.emit("subscribe", { subject, queue });
      promise = undefined;
    }
    sub.once("closed", () => {
      if (this.isClosed()) {
        return;
      }
      this.conn.emit("unsubscribe", { subject });
      delete this.queueGroups[subject];
      if (this.subs[subject] != null) {
        this.stats.subs--;
        delete this.subs[subject];
      }
    });
    return { sub, promise };
  };

  private subscriptionIterator = (
    sub,
    opts?: SubscriptionOptions,
  ): Subscription => {
    // @ts-ignore
    const iter = new EventIterator<Message>(sub, "message", {
      idle: opts?.maxWait,
      limit: opts?.mesgLimit,
      map: (args) => args[0],
      maxQueue: opts?.maxQueue,
    });
    return iter;
  };

  subscribeSync = (
    subject: string,
    opts?: SubscriptionOptions,
  ): Subscription => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return client.subscribeSync(subject, opts);
    }
    const { sub } = this.subscriptionEmitter(subject, {
      confirm: false,
      closeWhenOffCalled: true,
      queue: opts?.queue,
      receiveLimits: opts?.receiveLimits,
    });
    return this.subscriptionIterator(sub, opts);
  };

  subscribe = async (
    subject: string,
    opts?: SubscriptionOptions,
  ): Promise<Subscription> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.subscribe(subject, opts);
    }
    await this.waitUntilSignedIn();
    const { sub, promise } = this.subscriptionEmitter(subject, {
      confirm: true,
      closeWhenOffCalled: true,
      queue: opts?.queue,
      timeout: opts?.timeout,
      receiveLimits: opts?.receiveLimits,
    });
    try {
      await promise;
    } catch (err) {
      sub.close();
      throw err;
    }
    return this.subscriptionIterator(sub, opts);
  };

  sub = this.subscribe;

  /*
  A service is a subscription with a function to respond to requests by name.
  Call service with an implementation:

     service = await client1.service('arith',  {mul : async (a,b)=>{a*b}, add : async (a,b)=>a+b})

  Use the service:

     arith = await client2.call('arith')
     await arith.mul(2,3)
     await arith.add(2,3)

  There's by default a single queue group '0', so if you create multiple services on various
  computers, then requests are load balanced across them automatically.  Explicitly set
  a random queue group (or something else) and use callMany if you don't want this behavior.

  Close the service when done:

     service.close();

  See backend/conat/test/core/services.test.ts for a tested and working example
  that involves typescript and shows how to use wildcard subjects and get the
  specific subject used for a call by using that this is bound to the calling mesg.
  */
  service: <T = any>(
    subject: string,
    impl: T,
    opts?: SubscriptionOptions,
  ) => Promise<Subscription> = async (subject, impl, opts) => {
    const sub = await this.subscribe(subject, {
      ...opts,
      queue: opts?.queue ?? "0",
    });
    const respond = async (mesg: Message) => {
      try {
        const [name, args] = mesg.data;
        // call impl[name], but with 'this' set to the object {subject:...},
        // so inside the service, it is possible to know what subject was used
        // in the request, in case subject is a wildcard subject.
        //         const result = await impl[name].apply(
        //           { subject: mesg.subject },
        //           ...args,
        //         );
        //         const result = await impl[name].apply(
        //           { subject: mesg.subject },
        //           ...args,
        //         );
        //         mesg.respondSync(result);
        let f = impl[name];
        if (f == null) {
          throw Error(`${name} not defined`);
        }
        const result = await f.apply(mesg, args);
        // use await mesg.respond so waitForInterest is on, which is almost always
        // good for services.
        await mesg.respond(result);
      } catch (err) {
        let error = err.message;
        if (!error) {
          error = `${err}`.slice("Error: ".length);
        }
        await mesg.respond(null, {
          noThrow: true, // we're not catching this respond
          headers: {
            error,
            error_attrs: {
              code: err.code,
              errno: err.errno,
              path: err.path,
              syscall: err.syscall,
              subject: err.subject,
              // a refusal that asks the caller to retry later (admission)
              retry_after_ms: err.retry_after_ms,
            },
          },
        });
      }
    };
    const loop = async () => {
      // todo -- param to set max number of responses at once.
      for await (const mesg of sub) {
        respond(mesg);
      }
    };
    loop();
    return sub;
  };

  // Call a service as defined above.
  call<T = any>(subject: string, opts?: PublishOptions): T {
    const call = async (name: string, args: any[]) => {
      const resp = await this.request(subject, [name, args], opts);
      return resp.data;
    };

    return new Proxy(
      { subject },
      {
        get: (target, name) => {
          const s = target[String(name)];
          if (s !== undefined) {
            return s;
          }
          if (typeof name !== "string" || name == "then") {
            return undefined;
          }
          return async (...args) => await call(name, args);
        },
      },
    ) as T;
  }

  rpcService: <T = any>(
    subject: string,
    impl: T,
    opts?: RpcServiceOptions,
  ) => Promise<RpcServiceHandle> = async (subject, impl, opts = {}) => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.rpcService(subject, impl, opts);
    }
    if (!isValidSubject(subject)) {
      throw Error(`invalid rpc service subject '${subject}'`);
    }
    await this.waitUntilSignedIn();
    const queue = opts.queue ?? "0";
    this.rpcServiceQueues[subject] = queue;
    this.rpcServiceImpls[subject] = impl;
    try {
      const response = await this.conn
        .timeout(opts.timeout ?? DEFAULT_SUBSCRIPTION_TIMEOUT)
        .emitWithAck("rpc-service", { subject, queue });
      if (response?.error) {
        throw new ConatError(response.error, { code: response.code });
      }
    } catch (err) {
      delete this.rpcServiceQueues[subject];
      delete this.rpcServiceImpls[subject];
      delete this.fastRpcServiceHandlers[subject];
      throw err;
    }
    const close = () => {
      if (this.rpcServiceQueues?.[subject] == null) {
        return;
      }
      delete this.rpcServiceQueues[subject];
      delete this.rpcServiceImpls[subject];
      delete this.fastRpcServiceHandlers[subject];
      if (!this.isClosed()) {
        this.conn.emit("rpc-service-close", { subject });
      }
    };
    return { subject, close, stop: close };
  };

  fastRpcService = async (
    subject: string,
    handler: (
      payload: any,
      context?: { caller?: AuthenticatedCaller; subject?: string },
    ) => any,
    opts: RpcServiceOptions = {},
  ): Promise<RpcServiceHandle> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.fastRpcService(subject, handler, opts);
    }
    if (!isValidSubject(subject)) {
      throw Error(`invalid fast rpc service subject '${subject}'`);
    }
    await this.waitUntilSignedIn();
    const queue = opts.queue ?? "0";
    this.rpcServiceQueues[subject] = queue;
    this.fastRpcServiceHandlers[subject] = handler;
    try {
      const response = await this.conn
        .timeout(opts.timeout ?? DEFAULT_SUBSCRIPTION_TIMEOUT)
        .emitWithAck("rpc-service", { subject, queue });
      if (response?.error) {
        throw new ConatError(response.error, { code: response.code });
      }
    } catch (err) {
      delete this.rpcServiceQueues[subject];
      delete this.fastRpcServiceHandlers[subject];
      throw err;
    }
    const close = () => {
      if (this.rpcServiceQueues?.[subject] == null) {
        return;
      }
      delete this.rpcServiceQueues[subject];
      delete this.fastRpcServiceHandlers[subject];
      if (!this.isClosed()) {
        this.conn.emit("rpc-service-close", { subject });
      }
    };
    return { subject, close, stop: close };
  };

  fastRpcRequest = async (
    subject: string,
    payload: any,
    { timeout = DEFAULT_REQUEST_TIMEOUT }: { timeout?: number } = {},
  ): Promise<any> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.fastRpcRequest(subject, payload, { timeout });
    }
    if (timeout <= 0) {
      throw Error("timeout must be positive");
    }
    await this.waitUntilSignedIn();
    let response;
    try {
      response = await this.conn.timeout(timeout).emitWithAck("fast-rpc", {
        subject,
        payload,
        timeout,
      });
    } catch (err) {
      throw toConatError(err, { subject });
    }
    if (response?.error) {
      throw new ConatError(response.error, {
        ...serviceErrorAttributes(response),
        subject,
      });
    }
    return response;
  };

  rpcRequest = async (
    subject: string,
    mesg: any,
    {
      timeout = DEFAULT_REQUEST_TIMEOUT,
      ignoreErrorHeader,
      phaseReporter,
      ...options
    }: PublishOptions & { ignoreErrorHeader?: boolean } = {},
  ): Promise<Message> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.rpcRequest(subject, mesg, {
        timeout,
        ignoreErrorHeader,
        ...options,
      });
    }
    if (timeout <= 0) {
      throw Error("timeout must be positive");
    }
    await this.waitUntilSignedIn();
    const start = Date.now();
    const request = messageData(mesg, options);
    this.stats.send.messages += 1;
    this.stats.send.bytes += request.raw.length;
    let response;
    try {
      response = await this.conn.timeout(timeout).emitWithAck("rpc", {
        subject,
        encoding: request.encoding,
        raw: request.raw,
        headers: request.headers,
        timeout,
      });
    } catch (err) {
      throw toConatError(err, { subject });
    }
    phaseReporter?.("publish_done", {
      elapsed_ms: Date.now() - start,
      count: response?.count ?? 0,
      server_auth_ms: response?.serverAuthMs,
      server_route_ms: response?.serverRouteMs,
      server_handler_ms: response?.serverHandlerMs,
    });
    if (response?.error) {
      throw new ConatError(response.error, { code: response.code });
    }
    const resp = new Message({
      encoding: response.encoding,
      raw: response.raw,
      headers: response.headers,
      client: this,
      subject,
    });
    this.recvStats(response.raw?.byteLength ?? response.raw?.length ?? 0);
    phaseReporter?.("response_received", {
      elapsed_ms: Date.now() - start,
    });
    if (!ignoreErrorHeader && resp.headers?.error) {
      throw headerToError(resp.headers);
    }
    return resp;
  };

  rpcCall<T = any>(subject: string, opts?: PublishOptions): T {
    const call = async (name: string, args: any[]) => {
      const resp = await this.rpcRequest(subject, [name, args], opts);
      return resp.data;
    };

    return new Proxy(
      { subject },
      {
        get: (target, name) => {
          const s = target[String(name)];
          if (s !== undefined) {
            return s;
          }
          if (typeof name !== "string" || name == "then") {
            return undefined;
          }
          return async (...args) => await call(name, args);
        },
      },
    ) as T;
  }

  rawRpcRequest = async (
    subject: string,
    mesg: any,
    {
      timeout = DEFAULT_REQUEST_TIMEOUT,
      ignoreErrorHeader,
      ...options
    }: PublishOptions & { ignoreErrorHeader?: boolean } = {},
  ): Promise<Message> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.rawRpcRequest(subject, mesg, {
        timeout,
        ignoreErrorHeader,
        ...options,
      });
    }
    if (timeout <= 0) {
      throw Error("timeout must be positive");
    }
    await this.waitUntilSignedIn();
    const requestId = randomId();
    const request = messageData(mesg, options);
    this.stats.send.messages += 1;
    this.stats.send.bytes += request.raw.length;
    return await new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rawRpcPending.delete(requestId);
        reject(
          new ConatError(
            `timeout waiting for raw RPC response to '${subject}'`,
            {
              code: 408,
              subject,
            },
          ),
        );
      }, timeout);
      timer.unref?.();
      this.rawRpcPending.set(requestId, {
        subject,
        ignoreErrorHeader,
        resolve,
        reject,
        timer,
        start: Date.now(),
      });
      this.conn.emit("rpc-raw", {
        requestId,
        subject,
        encoding: request.encoding,
        raw: request.raw,
        headers: request.headers,
        timeout,
      });
    });
  };

  rawRpcCall<T = any>(subject: string, opts?: PublishOptions): T {
    const call = async (name: string, args: any[]) => {
      const resp = await this.rawRpcRequest(subject, [name, args], opts);
      return resp.data;
    };

    return new Proxy(
      { subject },
      {
        get: (target, name) => {
          const s = target[String(name)];
          if (s !== undefined) {
            return s;
          }
          if (typeof name !== "string" || name == "then") {
            return undefined;
          }
          return async (...args) => await call(name, args);
        },
      },
    ) as T;
  }

  callMany<T = any>(subject: string, opts?: RequestManyOptions): T {
    const maxWait = opts?.maxWait ? opts?.maxWait : DEFAULT_REQUEST_TIMEOUT;
    const self = this;
    async function* callMany(name: string, args: any[]) {
      const sub = await self.requestMany(subject, [name, args], {
        ...opts,
        maxWait,
      });
      for await (const resp of sub) {
        if (resp.headers?.error) {
          yield new ConatError(`${resp.headers.error}`, {
            code: resp.headers.code as string | number,
          });
        } else {
          yield resp.data;
        }
      }
    }

    return new Proxy(
      {},
      {
        get: (_, name) => {
          if (typeof name !== "string") {
            return undefined;
          }
          return async (...args) => await callMany(name, args);
        },
      },
    ) as T;
  }

  publishSync = (
    subject: string,
    mesg,
    opts?: PublishOptions,
  ): { bytes: number } => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return client.publishSync(subject, mesg, opts);
    }
    if (this.isClosed()) {
      // already closed
      return { bytes: 0 };
    }
    // must NOT confirm
    return this._publish(subject, mesg, { ...opts, confirm: false });
  };

  publish = async (
    subject: string,
    mesg,
    opts: PublishOptions = {},
  ): Promise<{
    // bytes encoded (doesn't count some extra wrapping)
    bytes: number;
    // count is the number of matching subscriptions
    // that the server *sent* this message to since the server knows about them.
    // However, there's no guaranteee that the subscribers actually exist
    // **right now** or received these messages.
    count: number;
  }> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.publish(subject, mesg, opts);
    }
    try {
      if (this.isClosed()) {
        // already closed
        return { bytes: 0, count: 0 };
      }
      opts.signal?.throwIfAborted();
      await abortable(
        this.waitUntilSignedIn({ timeout: opts.timeout }),
        opts.signal,
      );
      opts.signal?.throwIfAborted();
      const start = Date.now();
      const { bytes, getCount, getServerTiming, promise } = this._publish(
        subject,
        mesg,
        {
          ...opts,
          confirm: true,
        },
      );
      await abortable(promise!, opts.signal);
      let count = getCount?.()!;
      const serverTiming = getServerTiming?.();
      opts.phaseReporter?.("publish_done", {
        elapsed_ms: Date.now() - start,
        count,
        server_auth_ms: serverTiming?.server_auth_ms,
        server_route_ms: serverTiming?.server_route_ms,
        server_handler_ms: serverTiming?.server_handler_ms,
      });

      if (
        opts.waitForInterest &&
        count != null &&
        count == 0 &&
        !this.isClosed() &&
        (opts.timeout == null || Date.now() - start <= opts.timeout)
      ) {
        let timeout = opts.timeout ?? DEFAULT_WAIT_FOR_INTEREST_TIMEOUT;
        const waitStart = Date.now();
        await abortable(
          this.waitForInterest(subject, {
            timeout: timeout ? timeout - (Date.now() - start) : undefined,
            deadline: opts.deadline,
            signal: opts.signal,
          }),
          opts.signal,
        );
        opts.signal?.throwIfAborted();
        opts.phaseReporter?.("publish_wait_for_interest_done", {
          elapsed_ms: Date.now() - waitStart,
        });
        if (this.isClosed()) {
          return { bytes, count };
        }
        const elapsed = Date.now() - start;
        timeout -= elapsed;
        if (opts.deadline != null) {
          timeout = Math.min(timeout, opts.deadline - Date.now());
          if (timeout <= 0) throw new ConatError("timeout", { code: 408 });
        }
        // client and there is interest
        if (timeout <= 500) {
          // but... not enough time left to try again even if there is interest,
          // i.e., will fail anyways due to network latency
          return { bytes, count };
        }
        const { getCount, getServerTiming, promise } = this._publish(
          subject,
          mesg,
          {
            ...opts,
            timeout,
            confirm: true,
          },
        );
        const retryStart = Date.now();
        await abortable(promise!, opts.signal);
        count = getCount?.()!;
        const retryServerTiming = getServerTiming?.();
        opts.phaseReporter?.("publish_retry_done", {
          elapsed_ms: Date.now() - retryStart,
          count,
          server_auth_ms: retryServerTiming?.server_auth_ms,
          server_route_ms: retryServerTiming?.server_route_ms,
          server_handler_ms: retryServerTiming?.server_handler_ms,
        });
      }
      return { bytes, count };
    } catch (err) {
      if (opts.noThrow) {
        return { bytes: 0, count: 0 };
      } else {
        throw err;
      }
    }
  };

  private _publish = (
    subject: string,
    mesg,
    {
      headers,
      raw,
      encoding = DEFAULT_ENCODING,
      confirm,
      timeout = DEFAULT_PUBLISH_TIMEOUT,
      noThrow,
      phaseReporter: _phaseReporter,
      signal,
      deadline,
    }: PublishOptions & { confirm?: boolean } = {},
  ) => {
    signal?.throwIfAborted();
    if (deadline != null) {
      timeout = Math.min(timeout, deadline - Date.now());
      if (timeout <= 0) {
        throw new ConatError("timeout", { code: 408 });
      }
    }
    if (this.isClosed()) {
      return { bytes: 0 };
    }
    if (!isValidSubjectWithoutWildcards(subject)) {
      throw Error(`invalid publish subject ${subject}`);
    }
    if (this.permissionError.pub.has(subject)) {
      const message = this.permissionError.pub.get(subject)!;
      logger.debug(message);
      throw new ConatError(message, { code: 403 });
    }
    raw = raw ?? encode({ encoding, mesg });
    this.stats.send.messages += 1;
    this.stats.send.bytes += raw.length;

    // default to 1MB is safe since it's at least that big.
    const chunkSize = Math.max(
      1000,
      (this.info?.max_payload ?? 1e6) - MAX_HEADER_SIZE,
    );
    let seq = 0;
    let id = randomId();
    const promises: any[] = [];
    let count = 0;
    let serverTiming:
      | {
          server_auth_ms?: number;
          server_route_ms?: number;
          server_handler_ms?: number;
        }
      | undefined;
    for (let i = 0; i < raw.length; i += chunkSize) {
      // !!FOR TESTING ONLY!!
      //       if (Math.random() <= 0.01) {
      //         console.log("simulating a chunk drop", { subject, seq });
      //         seq += 1;
      //         continue;
      //       }
      const done = i + chunkSize >= raw.length ? 1 : 0;
      const chunk = raw.slice(i, i + chunkSize);
      const v: any[] = [
        subject,
        id,
        seq,
        done,
        encoding,
        chunk,
        // position v[6] is used for clusters
      ];
      if (done && headers) {
        v.push(headers);
      }
      if (conatTraceListeners.size > 0) {
        emitConatTrace({
          direction: "send",
          phase: "publish_chunk",
          client_id: this.id,
          address: this.options.address,
          subject,
          chunk_id: id,
          chunk_seq: seq,
          chunk_done: !!done,
          chunk_bytes: chunk.length,
          encoding,
          ...(done ? { raw_bytes: raw.length } : {}),
          ...(done && headers ? { headers } : {}),
        });
      }
      if (confirm) {
        const f = async () => {
          let response;
          try {
            response =
              deadline != null
                ? await emitWithDeadline(this.conn, "publish", () => v, {
                    timeout,
                    deadline,
                    signal,
                    // Match waitUntilSignedIn: no-auth servers send info
                    // without a user identity, which is valid readiness.
                    isReady: () =>
                      this.isConnected() &&
                      this.info != null &&
                      !this.info.user?.error,
                    isClosed: this.isClosed,
                  })
                : timeout
                  ? await this.conn.timeout(timeout).emitWithAck("publish", v)
                  : await this.conn.emitWithAck("publish", v);
          } catch (err) {
            signal?.throwIfAborted();
            throw toConatError(err, { subject });
          }
          // Server rejections are not Socket.IO timeouts. Preserve their code
          // for callers, including header validation (400) and admission (429).
          if (response?.error) {
            throw new ConatError(response.error, {
              code: response.code,
              subject,
            });
          }
          return response;
        };
        const promise = (async () => {
          try {
            const response = await f();
            count = Math.max(count, response.count ?? 0);
            serverTiming = {
              server_auth_ms:
                typeof response?.serverAuthMs == "number"
                  ? response.serverAuthMs
                  : undefined,
              server_route_ms:
                typeof response?.serverRouteMs == "number"
                  ? response.serverRouteMs
                  : undefined,
              server_handler_ms:
                typeof response?.serverHandlerMs == "number"
                  ? response.serverHandlerMs
                  : undefined,
            };
          } catch (err) {
            if (!noThrow) {
              throw err;
            }
          }
        })();
        promises.push(promise);
      } else {
        this.conn.emit("publish", v);
      }
      seq += 1;
    }
    if (confirm) {
      return {
        bytes: raw.length,
        getCount: () => count,
        getServerTiming: () => serverTiming,
        promise: Promise.all(promises),
      };
    }
    return { bytes: raw.length };
  };

  pub = this.publish;

  request = async (
    subject: string,
    mesg: any,
    {
      timeout = DEFAULT_REQUEST_TIMEOUT,
      ignoreErrorHeader,
      phaseReporter,
      ...options
    }: PublishOptions & { ignoreErrorHeader?: boolean } = {},
  ): Promise<Message> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.request(subject, mesg, {
        timeout,
        ignoreErrorHeader,
        phaseReporter,
        ...options,
      });
    }
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw Error("timeout must be finite and positive");
    }
    // Expiry stops new transport handoffs, never shared readiness. Already
    // handed-off packets (including binary frames) have an unknown outcome;
    // cancellation cannot undo a mutation or withdraw downstream buffers.
    const deadline = Math.min(
      options.deadline ?? Infinity,
      Date.now() + timeout,
    );
    const controller = new AbortController();
    const { signal } = controller;
    const expire = () =>
      controller.abort(new ConatError("timeout", { code: 408 }));
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    let sub: EventIterator<Message> | undefined;
    const cancelResponse = () => sub?.cancel(signal.reason);
    signal.addEventListener("abort", cancelResponse, { once: true });
    try {
      signal.throwIfAborted();
      const inbox = await abortable(this.getInbox(), signal);
      signal.throwIfAborted();
      const inboxSubject = this.temporaryInboxSubject();
      sub = new EventIterator<Message>(inbox, inboxSubject, {
        limit: 1,
        map: (args) => args[0],
        onEnd: () => this.untrackInboxRequest(inbox, sub!),
      });
      this.trackInboxRequest(inbox, sub, subject, (err) =>
        controller.abort(err),
      );

      const { count } = await abortable(
        this.publish(subject, mesg, {
          ...options,
          timeout,
          deadline,
          signal,
          phaseReporter,
          headers: { ...options.headers, [REPLY_HEADER]: inboxSubject },
        }),
        signal,
      );
      signal.throwIfAborted();
      if (!count) {
        // if you hit this, consider using the option waitForInterest:true
        throw new ConatError(
          `request -- no subscribers matching '${subject}'`,
          {
            code: 503,
          },
        );
      }
      const responseWaitStart = Date.now();
      for await (const resp of sub) {
        signal.throwIfAborted();
        phaseReporter?.("response_received", {
          elapsed_ms: Date.now() - responseWaitStart,
        });
        if (!ignoreErrorHeader && resp.headers?.error) {
          throw headerToError(resp.headers);
        }
        return resp;
      }
      throw new ConatError("timeout", { code: 408 });
    } finally {
      clearTimeout(timer);
      // An early ACK failure must also stop chunks still waiting for admission.
      controller.abort();
      options.signal?.removeEventListener("abort", abort);
      signal.removeEventListener("abort", cancelResponse);
      sub?.stop();
    }
  };

  // NOTE: Using requestMany returns a Subscription sub, and
  // you can call sub.close().  However, the sender doesn't
  // know that this happened and the messages are still going
  // to your inbox.    Similarly if you set a maxWait, the
  // subscription just ends at that point, but the server
  // sending messages doesn't know.  This is a shortcoming the
  // pub/sub model.  You must decide entirely based on your
  // own application protocol how to terminate.
  requestMany = async (
    subject: string,
    mesg: any,
    {
      maxMessages,
      maxWait,
      maxQueue,
      maxQueueBytes,
      signal,
      ...options
    }: RequestManyOptions = {},
  ): Promise<Subscription> => {
    const client = this.resolveClient(subject);
    if (client !== this) {
      return await client.requestMany(subject, mesg, {
        maxMessages,
        maxWait,
        maxQueue,
        maxQueueBytes,
        signal,
        ...options,
      });
    }
    if (maxMessages != null && maxMessages <= 0) {
      throw Error("maxMessages must be positive");
    }
    if (maxWait != null && maxWait <= 0) {
      throw Error("maxWait must be positive");
    }
    signal?.throwIfAborted();
    const inbox = await abortable(this.getInbox(), signal);
    signal?.throwIfAborted();
    const inboxSubject = this.temporaryInboxSubject();
    const abort = () => sub.cancel(signal?.reason ?? Error("request aborted"));
    const sub = new EventIterator<Message>(inbox, inboxSubject, {
      idle: maxWait,
      limit: maxMessages,
      maxQueue,
      maxQueueBytes,
      sizeOf: (message) => message.length,
      overflow: "throw",
      map: (args) => args[0],
      onEnd: () => {
        signal?.removeEventListener("abort", abort);
        this.untrackInboxRequest(inbox, sub);
      },
    });
    this.trackInboxRequest(inbox, sub, subject);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const { count } = await this.publish(subject, mesg, {
        ...options,
        signal,
        headers: { ...options?.headers, [REPLY_HEADER]: inboxSubject },
      });
      signal?.throwIfAborted();
      if (!count) {
        throw new ConatError(
          `requestMany -- no subscribers matching ${subject}`,
          { code: 503 },
        );
      }
      return sub;
    } catch (err) {
      sub.cancel();
      throw err;
    }
  };

  // watch: this is mainly for debugging and interactive use.
  watch = (
    subject: string,
    cb = (x) => console.log(`${new Date()}: ${x.subject}:`, x.data, x.headers),
    opts?: SubscriptionOptions,
  ) => {
    const sub = this.subscribeSync(subject, opts);
    const f = async () => {
      for await (const x of sub) {
        cb(x);
      }
    };
    f();
    return sub;
  };

  fs = (opts: {
    project_id: string;
    service?: string;
    timeout?: number;
    waitForInterest?: boolean;
  }) => {
    return fsClient({
      subject: fsSubject(opts),
      timeout: opts.timeout,
      waitForInterest: opts.waitForInterest,
      client: this,
    });
  };

  viewerFs = (opts: {
    project_id: string;
    account_id: string;
    service?: string;
    timeout?: number;
    waitForInterest?: boolean;
  }) => {
    return fsClient({
      subject: viewerFsSubject(opts),
      timeout: opts.timeout,
      waitForInterest: opts.waitForInterest,
      client: this,
    });
  };

  shareFs = (opts: {
    project_id: string;
    share_id: string;
    account_id: string;
    service?: string;
    timeout?: number;
    waitForInterest?: boolean;
  }) => {
    return fsClient({
      subject: shareFsSubject(opts),
      timeout: opts.timeout,
      waitForInterest: opts.waitForInterest,
      client: this,
    });
  };

  sync = {
    ensure: ensureSyncDocFactories,
    dkv: async <T>(opts: DKVOptions): Promise<DKV<T>> =>
      await dkv<T>({ ...opts, client: this }),
    akv: <T>(opts: DKVOptions): AKV<T> => akv<T>({ ...opts, client: this }),
    dko: async <T>(opts: DKVOptions): Promise<DKO<T>> =>
      await dko<T>({ ...opts, client: this }),
    dstream: async <T>(opts: DStreamOptions): Promise<DStream<T>> =>
      await dstream<T>({ ...opts, client: this }),
    astream: <T>(opts: DStreamOptions): AStream<T> =>
      astream<T>({ ...opts, client: this }),
    synctable: async (opts: SyncTableOptions): Promise<ConatSyncTable> =>
      await createSyncTable({ ...opts, client: this }),
    string: (opts: Omit<Omit<SyncStringOptions, "client">, "fs">): SyncString =>
      getSyncDocFactories().string({ ...opts, client: this }),
    db: (opts: Omit<Omit<SyncDBOptions, "client">, "fs">): SyncDB =>
      getSyncDocFactories().db({ ...opts, client: this }),
    immer: (opts: Omit<Omit<ImmerDBOptions, "client">, "fs">): ImmerDB =>
      getSyncDocFactories().immer({ ...opts, client: this }),
  };

  socket = {
    listen: (
      subject: string,
      opts?: SocketConfiguration & { id?: string },
    ): ConatSocketServer => {
      if (this.state == "closed") {
        throw Error("closed");
      }
      if (this.sockets.servers[subject] !== undefined) {
        throw Error(
          `there can be at most one socket server per client listening on a subject (subject='${subject}')`,
        );
      }
      const server = new ConatSocketServer({
        subject,
        role: "server",
        client: this,
        // ok to use this.id as default since can have at most
        // one server per client for a given subject
        id: this.id,
        ...opts,
      });
      this.sockets.servers[subject] = server;
      server.once("closed", () => {
        delete this.sockets.servers[subject];
      });
      return server;
    },

    connect: (
      subject: string,
      opts?: SocketConfiguration & { id?: string },
    ): ConatSocketClient => {
      if (this.state == "closed") {
        throw Error("closed");
      }
      const id = opts?.id ?? randomId();
      const client = new ConatSocketClient({
        subject,
        role: "client",
        client: this,
        id,
        ...opts,
      });
      if (this.sockets.clients[subject] === undefined) {
        this.sockets.clients[subject] = { [id]: client };
      } else {
        this.sockets.clients[subject][id] = client;
      }
      client.once("closed", () => {
        const v = this.sockets.clients[subject];
        if (v != null) {
          delete v[id];
          if (isEmpty(v)) {
            delete this.sockets.clients[subject];
          }
        }
      });
      return client;
    },
  };

  private disconnectAllSockets = () => {
    if (this.state == "closed") {
      return;
    }
    for (const subject in this.sockets.servers) {
      this.sockets.servers[subject].disconnect();
    }
    for (const subject in this.sockets.clients) {
      for (const id in this.sockets.clients[subject]) {
        this.sockets.clients[subject][id].disconnect();
      }
    }
  };

  private closeAllSockets = () => {
    for (const subject in this.sockets.servers) {
      this.sockets.servers[subject].close();
    }
    for (const subject in this.sockets.clients) {
      for (const id in this.sockets.clients[subject]) {
        this.sockets.clients[subject][id].close();
      }
    }
  };

  message = (mesg, options?) => messageData(mesg, options);

  bench = {
    publish: async (n: number = 1000, subject = "bench"): Promise<number> => {
      const t0 = Date.now();
      console.log(`publishing ${n} messages to`, { subject });
      for (let i = 0; i < n - 1; i++) {
        this.publishSync(subject, null);
      }
      // then send one final message and wait for an ack.
      // since messages are in order, we know that all other
      // messages were delivered to the server.
      const { count } = await this.publish(subject, null);
      console.log("listeners: ", count);
      const t1 = Date.now();
      const rate = Math.round((n / (t1 - t0)) * 1000);
      console.log(rate, "messages per second delivered");
      return rate;
    },

    subscribe: async (n: number = 1000, subject = "bench"): Promise<number> => {
      const sub = await this.subscribe(subject);
      // send the data
      for (let i = 0; i < n; i++) {
        this.publishSync(subject, null);
      }
      const t0 = Date.now();
      let i = 0;
      for await (const _ of sub) {
        i += 1;
        if (i >= n) {
          break;
        }
      }
      const t1 = Date.now();
      return Math.round((n / (t1 - t0)) * 1000);
    },
  };
}

interface PublishOptions {
  signal?: AbortSignal;
  // Absolute admission/response deadline. After transport handoff, outcome is
  // unknown on timeout/cancellation; this does not retract downstream buffers.
  deadline?: number;
  headers?: Headers;
  // if encoding is given, it specifies the encoding used to encode the message
  encoding?: DataEncoding;
  // if raw is given, then it is assumed to be the raw binary
  // encoded message (using encoding) and any mesg parameter
  // is *IGNORED*.
  raw?;

  // timeout used when publishing a message and awaiting a response.
  timeout?: number;

  // waitForInterest -- if publishing async so its possible to tell whether or not
  // there were any recipients, and there were NO recipients, it will wait until
  // there is a recipient and send again.  This does NOT use polling, but instead
  // uses a cluster aware and fully event based primitive in the server.
  // There is thus only a speed penality doing this on failure and never
  // on success.  Note that waitForInterest always has a timeout, defaulting
  // to DEFAULT_WAIT_FOR_INTEREST_TIMEOUT if above timeout not given.
  waitForInterest?: boolean;

  // noThrow -- if set and publishing would throw an exception, it is
  // instead silently dropped and undefined is returned instead.
  // Returned value of bytes and count will are not defined.
  // Use this where you might want to use publishSync, but still want
  // to ensure there is interest; however, it's not important to know
  // if there was an error sending or that sending worked.
  noThrow?: boolean;

  phaseReporter?: (
    phase:
      | "publish_done"
      | "publish_wait_for_interest_done"
      | "publish_retry_done"
      | "response_received",
    details?: { [key: string]: number | boolean | undefined },
  ) => void;
}

interface RequestManyOptions extends PublishOptions {
  maxWait?: number;
  maxMessages?: number;
  maxQueue?: number;
  maxQueueBytes?: number;
}

interface Chunk {
  id: string;
  seq: number;
  done: number;
  encoding: DataEncoding;
  buffer: Buffer;
  headers?: any;
  caller?: AuthenticatedCaller;
}

// if an incoming message has chunks at least this old
// we give up on it and discard all of them.  This avoids
// memory leaks when a chunk is dropped.
const MAX_CHUNK_TIME = 2 * 60000;

export class SubscriptionEmitter extends EventEmitter {
  private readonly receiveBudget?: ReceiveBudget;
  private incoming: { [id: string]: (Partial<Chunk> & { time: number })[] } =
    Object.create(null);
  private client: Client;
  private closeWhenOffCalled?: boolean;
  private subject: string;
  public refCount: number = 1;
  private dropOldTimer?: ReturnType<typeof setTimeout>;
  private dropOldSleepResolve?: () => void;

  constructor({ client, subject, closeWhenOffCalled, receiveLimits }) {
    super();
    this.client = client;
    this.subject = subject;
    this.receiveBudget = receiveLimits
      ? new ReceiveBudget(receiveLimits)
      : undefined;
    this.client.conn.on(subject, this.handle);
    this.closeWhenOffCalled = closeWhenOffCalled;
    this.dropOldLoop();
  }

  matchesReceiveLimits(limits?: ReceiveLimits): boolean {
    const previous = this.receiveBudget?.limits;
    return (
      previous?.maxMessageBytes === limits?.maxMessageBytes &&
      previous?.maxInflightBytes === limits?.maxInflightBytes &&
      previous?.maxInflightMessages === limits?.maxInflightMessages &&
      previous?.maxFragmentsPerMessage ===
        (limits ? (limits.maxFragmentsPerMessage ?? 1024) : undefined)
    );
  }

  close = (force?) => {
    this.refCount -= 1;
    // console.log("SubscriptionEmitter.close - refCount =", this.refCount, this.subject);
    if (this.client == null || (!force && this.refCount > 0)) {
      return;
    }
    if (this.dropOldTimer != null) {
      clearTimeout(this.dropOldTimer);
      this.dropOldTimer = undefined;
    }
    this.dropOldSleepResolve?.();
    this.dropOldSleepResolve = undefined;
    this.receiveBudget?.clear();
    this.emit("closed");
    this.client.conn.removeListener(this.subject, this.handle);
    // @ts-ignore
    delete this.incoming;
    // @ts-ignore
    delete this.client;
    // @ts-ignore
    delete this.subject;
    // @ts-ignore
    delete this.closeWhenOffCalled;
    this.removeAllListeners();
  };

  off(a, b) {
    super.off(a, b);
    if (this.closeWhenOffCalled) {
      this.close();
    }
    return this;
  }

  private handle = ({ subject, data }) => {
    if (this.client == null) {
      return;
    }
    const traceEnabled = conatTraceListeners.size > 0;
    const [id, seq, done, encoding, buffer, headers, , caller] = data;
    if (
      this.receiveBudget &&
      !(buffer instanceof Uint8Array || buffer instanceof ArrayBuffer)
    ) {
      delete this.incoming[id];
      this.receiveBudget.remove(id);
      return;
    }
    // console.log({ id, seq, done, encoding, buffer, headers });
    const chunk = {
      seq,
      done,
      encoding,
      buffer:
        this.receiveBudget && buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer)
          : buffer,
      headers,
      caller,
    };
    const { incoming } = this;
    if (incoming[id] == null) {
      if (seq != 0) {
        // part of a dropped message -- by definition this should just
        // silently happen and be handled via application level encodings
        // elsewhere
        console.log(
          `WARNING: drop packet from ${this.subject} -- first message has wrong seq`,
          { seq },
        );
        if (traceEnabled) {
          emitConatTrace({
            direction: "recv",
            phase: "drop_chunk_seq",
            client_id: this.client.id,
            address: this.client.options.address,
            subject: this.subject,
            chunk_id: id,
            chunk_seq: seq,
            chunk_done: !!done,
            chunk_bytes: buffer?.length ?? buffer?.byteLength ?? 0,
            encoding,
            message: "first chunk has non-zero sequence",
          });
        }
        return;
      }
      incoming[id] = [];
    } else {
      const prev = incoming[id].slice(-1)[0].seq ?? -1;
      if (prev + 1 != seq) {
        console.log(
          `WARNING: drop packet from ${this.subject} -- seq number wrong`,
          { prev, seq },
        );
        if (traceEnabled) {
          emitConatTrace({
            direction: "recv",
            phase: "drop_chunk_seq",
            client_id: this.client.id,
            address: this.client.options.address,
            subject: this.subject,
            chunk_id: id,
            chunk_seq: seq,
            chunk_done: !!done,
            chunk_bytes: buffer?.length ?? buffer?.byteLength ?? 0,
            encoding,
            message: `unexpected seq (prev=${prev}, seq=${seq})`,
          });
        }
        // part of message was dropped -- discard everything
        delete incoming[id];
        this.receiveBudget?.remove(id);
        return;
      }
    }
    if (traceEnabled) {
      emitConatTrace({
        direction: "recv",
        phase: "recv_chunk",
        client_id: this.client.id,
        address: this.client.options.address,
        subject: this.subject,
        chunk_id: id,
        chunk_seq: seq,
        chunk_done: !!done,
        chunk_bytes: buffer?.length ?? buffer?.byteLength ?? 0,
        encoding,
        ...(done && headers ? { headers } : {}),
      });
    }
    if (
      this.receiveBudget &&
      !this.receiveBudget.add(id, buffer?.byteLength ?? buffer?.length ?? NaN)
    ) {
      delete incoming[id];
      return;
    }
    incoming[id].push({ ...chunk, time: Date.now() });
    if (chunk.done) {
      // console.log("assembling ", incoming[id].length, "chunks");
      const chunks = incoming[id].map((x) => x.buffer!);
      // TESTING ONLY!!
      // This is not necessary due to the above checks as messages arrive.
      //       for (let i = 0; i < incoming[id].length; i++) {
      //         if (incoming[id][i]?.seq != i) {
      //           console.log(`WARNING: bug -- invalid chunk data! -- ${subject}`);
      //           throw Error("bug -- invalid chunk data!");
      //         }
      //       }
      const raw = concatArrayBuffers(chunks);
      if (traceEnabled) {
        let decoded_preview: string | undefined = undefined;
        let decode_error: string | undefined = undefined;
        try {
          decoded_preview = safeStringifyPreview(
            decode({ encoding, data: raw }),
            4000,
          );
        } catch (err) {
          decode_error = `${err}`;
        }
        emitConatTrace({
          direction: "recv",
          phase: "recv_message",
          client_id: this.client.id,
          address: this.client.options.address,
          subject: this.subject,
          chunk_id: id,
          chunk_done: true,
          raw_bytes: raw.byteLength ?? raw.length ?? 0,
          encoding,
          ...(headers ? { headers } : {}),
          ...(decoded_preview ? { decoded_preview } : {}),
          ...(decode_error ? { decode_error } : {}),
        });
      }

      // TESTING ONLY!!
      //       try {
      //         decode({ encoding, data: raw });
      //       } catch (err) {
      //         console.log(`ERROR - invalid data ${subject}`, incoming[id], err);
      //       }

      const authenticatedCaller = incoming[id]?.[0]?.caller;
      delete incoming[id];
      this.receiveBudget?.remove(id);
      const mesg = new Message({
        encoding,
        raw,
        headers,
        client: this.client,
        subject,
        caller: authenticatedCaller,
      });
      this.emit("message", mesg);
      this.client.recvStats(raw.byteLength);
    }
  };

  private sleepDropOld = (ms: number) =>
    new Promise<void>((resolve) => {
      this.dropOldSleepResolve = () => {
        if (this.dropOldTimer != null) {
          clearTimeout(this.dropOldTimer);
          this.dropOldTimer = undefined;
        }
        this.dropOldSleepResolve = undefined;
        resolve();
      };
      this.dropOldTimer = setTimeout(() => {
        this.dropOldTimer = undefined;
        this.dropOldSleepResolve = undefined;
        resolve();
      }, ms);
      this.dropOldTimer.unref?.();
    });

  dropOldLoop = async () => {
    while (this.incoming != null) {
      const cutoff = Date.now() - MAX_CHUNK_TIME;
      for (const id in this.incoming) {
        const chunks = this.incoming[id];
        if (chunks.length > 0 && chunks[0].time <= cutoff) {
          console.log(
            `WARNING: drop partial message from ${this.subject} due to timeout`,
          );
          const first = chunks[0];
          if (conatTraceListeners.size > 0) {
            emitConatTrace({
              direction: "recv",
              phase: "drop_chunk_timeout",
              client_id: this.client.id,
              address: this.client.options.address,
              subject: this.subject,
              chunk_id: id,
              chunk_seq: first?.seq,
              chunk_done: !!first?.done,
              chunk_bytes:
                first?.buffer?.length ?? first?.buffer?.byteLength ?? undefined,
              encoding: first?.encoding,
              message: `partial message timed out with ${chunks.length} chunk(s)`,
            });
          }
          delete this.incoming[id];
          this.receiveBudget?.remove(id);
        }
      }
      await this.sleepDropOld(MAX_CHUNK_TIME / 2);
    }
  };
}

function concatArrayBuffers(buffers) {
  if (buffers.length == 1) {
    return buffers[0];
  }
  if (Buffer.isBuffer(buffers[0])) {
    return Buffer.concat(buffers);
  }
  // browser fallback
  const totalLength = buffers.reduce((sum, buf) => sum + buf.byteLength, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const buf of buffers) {
    result.set(new Uint8Array(buf), offset);
    offset += buf.byteLength;
  }

  return result.buffer;
}

export type Headers = { [key: string]: JSONValue };

export interface AuthenticatedCaller {
  // Opaque server-derived binding for project-host API-key mutation receipts.
  // This is attribution for deduplication, not permission to execute a request.
  file_mutation_authority?: string;
  cluster_id?: string;
  bay_id?: string;
  bay_credential_id?: string;
  socket_return?: string;
  // Only on Hub API requests from an account connection: that account and its
  // authenticated session (null when it has none, e.g. an API key).
  account_id?: string;
  auth_session_hash?: string | null;
  // Only on the host-status subject from a host connection: that host's own
  // id, so the status service never trusts a host_id in the request (068).
  host_id?: string;
  // Only for the federated token broker's connection: its signer's unique id
  // (a decimal string), as verified at authentication. Never set together
  // with any other identity.
  federated_broker_signer_id?: string;
  // With it, the broker connection's id, minted by the server per accepted
  // socket and never part of the user object (G3b design v3.4.2 §1).
  federated_broker_connection_id?: string;
  // Only on the server-derived transport-loss event of a broker connection
  // (§2): that connection's id. No client can produce this stamp.
  federated_broker_transport_lost?: string;
}

export class MessageData<T = any> {
  public readonly encoding: DataEncoding;
  public readonly raw;
  public readonly headers?: Headers;

  constructor({ encoding, raw, headers }) {
    this.encoding = encoding;
    this.raw = raw;
    this.headers = headers;
  }

  get data(): T {
    return decode({ encoding: this.encoding, data: this.raw });
  }

  get length(): number {
    // raw is binary data so it's the closest thing we have to the
    // size of this message.  It would also make sense to include
    // the headers, but JSON'ing them would be expensive, so we don't.
    const length = this.raw.byteLength ?? this.raw.length;
    if (!Number.isSafeInteger(length) || length < 0) {
      throw Error("invalid message byte length");
    }
    return length;
  }
}

export class Message<T = any> extends MessageData<T> {
  private client: Client;
  public readonly subject;
  public readonly caller?: AuthenticatedCaller;

  constructor({
    encoding,
    raw,
    headers,
    client,
    subject,
    caller,
  }: {
    encoding: DataEncoding;
    raw: any;
    headers?: Headers;
    client: Client;
    subject: string;
    caller?: AuthenticatedCaller;
  }) {
    super({ encoding, raw, headers });
    this.client = client;
    this.subject = subject;
    this.caller = caller;
  }

  isRequest = (): boolean => !!this.headers?.[REPLY_HEADER];

  private respondSubject = () => {
    const subject = this.headers?.[REPLY_HEADER];
    if (subject == null) return;
    validateReplySubject(subject);
    return subject;
  };

  respondSync = (mesg, opts?: PublishOptions): { bytes: number } => {
    const subject = this.respondSubject();
    if (!subject) return { bytes: 0 };
    return this.client.publishSync(subject, mesg, opts);
  };

  // Bidirectional streaming protocols use the reply inbox as their return
  // channel, retaining this message's routed client and inbox authorization.
  respondMany = (mesg, opts?: RequestManyOptions): Promise<Subscription> => {
    const subject = this.respondSubject();
    if (!subject) throw Error("message has no reply subject");
    return this.client.requestMany(subject, mesg, {
      waitForInterest: true,
      ...opts,
    });
  };

  respond = (
    mesg,
    opts: PublishOptions = {},
  ): Promise<{ bytes: number; count: number }> => {
    const subject = this.respondSubject();
    if (!subject) {
      return Promise.resolve({ bytes: 0, count: 0 });
    }
    const promise = this.client.publish(subject, mesg, {
      // we *always* wait for interest for async respond, since
      // it is by far the most likely situation where it wil be needed, due
      // to inboxes when users first sign in.
      waitForInterest: true,
      ...opts,
    });
    // Many request handlers use mesg.respond(...) fire-and-forget.  Keep
    // awaited callers seeing failures, but prevent cleanup races from becoming
    // process-level unhandled rejections when the caller intentionally ignores
    // the returned promise.
    promise.catch(() => undefined);
    return promise;
  };
}

export function messageData(
  mesg,
  { headers, raw, encoding = DEFAULT_ENCODING }: PublishOptions = {},
) {
  return new MessageData({
    encoding,
    raw: raw ?? encode({ encoding, mesg }),
    headers,
  });
}

export type Subscription = EventIterator<Message>;

function isEmpty(obj: object): boolean {
  for (const _x in obj) {
    return false;
  }
  return true;
}

function toConatError(socketIoError, { subject }: { subject?: string } = {}) {
  // only errors are "disconnected" and a timeout
  const e = `${socketIoError}`;
  if (e.includes("disconnected")) {
    // A lost acknowledgment does not establish whether the operation executed.
    // Keep this distinct from admission denial or a safe-to-retry failure.
    return new ConatError(e, { code: "CONNECTION_LOST", subject });
  } else {
    return new ConatError(
      `timeout - ${e}${subject ? " subject:" + subject : ""}`,
      {
        code: 408,
        subject,
      },
    );
  }
}

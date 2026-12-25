/*

Just try it out, start up node.js in this directory and:

    s = require('@cocalc/conat/core/server').init({port:4567, getUser:()=>{return {hub_id:'hub'}}})
    c = s.client();
    c.watch('foo')
    c2 = s.client();
    c2.pub('foo', 'bar')

To connect from another terminal:

    c = require('@cocalc/conat/core/client').connect({address:"http://localhost:4567"})
    c.state
      // 'connected'


cd packages/server


   s = await require('@cocalc/server/conat/socketio').initConatServer()

   s0 = await require('@cocalc/server/conat/socketio').initConatServer({port:3000}); 0


---

*/

import type { ConnectionStats, ServerInfo } from "./types";
import { stampFileReadPrincipal } from "../files/read-principal";
import { fileMutationAuthority } from "../files/mutation-authority";
import {
  validateMessageHeaders,
  EGRESS_LABEL_HEADER,
  REPLY_HEADER,
  SOCKET_RETURN_HEADER,
} from "./message-headers";
import {
  addEgressBytes,
  CONTROL_KEY,
  ReplySubjectAttribution,
} from "./egress-attribution";
import {
  isValidSubject,
  isValidSubjectWithoutWildcards,
} from "@cocalc/conat/util";
import { formatRetryInAbout } from "@cocalc/conat/auth/retry-window";
import { Server } from "socket.io";
import { delay } from "awaiting";
import {
  ConatError,
  connect,
  Client,
  type AuthenticatedCaller,
  type ClientOptions,
  MAX_INTEREST_TIMEOUT,
} from "./client";
import {
  RESOURCE,
  MAX_PAYLOAD,
  MAX_SUBSCRIPTIONS_PER_CLIENT,
  MAX_SUBSCRIPTIONS_PER_HUB,
} from "./constants";
import { matchesPattern, Patterns } from "./patterns";
import { DataEncoding, encode } from "./codec";
import { unsentCounts } from "./unsent";
import { is_array } from "@cocalc/util/misc";
import { UsageMonitor } from "@cocalc/conat/monitor/usage";
import { until } from "@cocalc/util/async-utils";
import {
  clusterLink,
  CLUSTER_INTEREST_CLOSE,
  CLUSTER_INTEREST_DELTA,
  CLUSTER_INTEREST_OPEN,
  CLUSTER_INTEREST_PROTOCOL,
  CLUSTER_INTEREST_SNAPSHOT_REQUEST,
  CLUSTER_LINK_COOKIE_NAME,
  type ClusterLink,
  type ClusterInterestOpen,
  type ClusterInterestOpenResponse,
  type ClusterInterestSnapshotRequest,
  type ClusterInterestSnapshotResponse,
  Interest,
  hashInterest,
  serializeInterest,
} from "./cluster";

function unrefDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as any).unref?.();
  });
}

function emitWithAckTimeoutUnref(
  socket: any,
  event: string,
  payload: any,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timeout waiting for ${event} ack`));
    }, timeoutMs);
    timer.unref?.();
    socket.emit(event, payload, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function emitWithAckTimeoutValue(
  socket: any,
  event: string,
  payload: any,
  timeoutMs: number,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timeout waiting for ${event} ack`));
    }, timeoutMs);
    timer.unref?.();
    socket.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

export async function waitForAnyTrue(
  promises: Array<Promise<boolean>>,
): Promise<boolean> {
  if (promises.length === 0) {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    let remaining = promises.length;
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishFalse = () => {
      remaining -= 1;
      if (remaining === 0) {
        finish(false);
      }
    };
    for (const promise of promises) {
      promise.then(
        (value) => (value ? finish(true) : finishFalse()),
        finishFalse,
      );
    }
  });
}

function socketIoCompressionEnabled(): boolean {
  const value = `${process.env.COCALC_CONAT_SOCKET_IO_COMPRESSION ?? ""}`
    .trim()
    .toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}
import { throttle } from "lodash";
import { getLogger } from "@cocalc/conat/logger";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { type SysConatServer, sysApiSubject, sysApi } from "./sys";
import { forkedConatServer } from "./start-server";
import { EventEmitter } from "events";
import { Metrics } from "../types";
import {
  recordServiceAdmissionDenial,
  recordServiceAdmissionNearLimit,
} from "@cocalc/conat/admission/denials";
import {
  getServiceAdmissionLimit,
  serviceAdmissionLimitEnvName,
} from "@cocalc/conat/admission/limits";

const logger = getLogger("conat:core:server");

const DEFAULT_AUTOSCAN_INTERVAL = 15_000;
const DEFAULT_LONG_AUTOSCAN_INTERVAL = 60_000;

// If a cluster node has been disconnected for this long,
// unjoin it, thus freeing the streams tracking its state (so memory),
// If it comes back it will have to explicitly
// join the cluster again.  This is primarily to not leak RAM
// when nodes are removed on purpose, and also avoid a cluttered log
// of constant reconnect errors.  Supercluster nodes are never
// automatically forgotten.
const DEFAULT_FORGET_CLUSTER_NODE_INTERVAL = 30 * 60_000; // 30 minutes by default

const DEBUG = false;

/**
 * The only socket events a connected computer may send ("subscriptions" lists
 * the socket's own subscriptions, which the client syncs on every sign-in).
 */
const COMPUTER_EVENTS = new Set([
  "publish",
  "subscribe",
  "unsubscribe",
  "subscriptions",
  "stats",
]);

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

const AUTH_FAIL_WINDOW_MS = Math.max(
  5_000,
  envNumber("COCALC_CONAT_AUTH_FAIL_WINDOW_MS", 60_000),
);
const AUTH_FAIL_LIMIT = Math.max(
  1,
  envNumber("COCALC_CONAT_AUTH_FAIL_LIMIT", 100),
);
const AUTH_FAIL_BLOCK_MS = Math.max(
  5_000,
  envNumber("COCALC_CONAT_AUTH_FAIL_BLOCK_MS", 60_000),
);

const DEFAULT_INBOUND_EVENT_WINDOW_MS = 10_000;
const DEFAULT_MAX_INBOUND_EVENTS_PER_SOCKET_WINDOW = 10_000;
const DEFAULT_MAX_INBOUND_EVENTS_PER_IDENTITY_WINDOW = 50_000;
const DEFAULT_INBOUND_EVENT_BLOCK_MS = 10_000;

function encodedPacketSize(encoded: any): number {
  if (typeof encoded === "string") {
    return Buffer.byteLength(encoded);
  }
  const byteLength = encoded?.byteLength;
  if (typeof byteLength === "number" && Number.isFinite(byteLength)) {
    return byteLength;
  }
  const length = encoded?.length;
  if (typeof length === "number" && Number.isFinite(length)) {
    return length;
  }
  return 0;
}

function measureServerEgressPacketBytes(socket: any, packet: any): number {
  const transport = socket?.conn?.transport;
  const parser = transport?.parser;
  if (typeof parser?.encodePacket !== "function") {
    return 0;
  }
  let bytes = 0;
  parser.encodePacket(packet, Boolean(transport?.supportsBinary), (encoded) => {
    bytes = encodedPacketSize(encoded);
  });
  return bytes;
}

// hub.account.<account_id>.api: the subject the Hub API serves accounts on.
function isAccountHubApiSubject(subject: string): boolean {
  const segments = subject.split(".");
  return (
    segments.length === 4 &&
    segments[0] === "hub" &&
    segments[1] === "account" &&
    segments[3] === "api"
  );
}

function isHubUser(user: any): boolean {
  return (
    user != null &&
    typeof user === "object" &&
    typeof user.hub_id === "string" &&
    user.hub_id.length > 0
  );
}

function isProjectUser(user: any): boolean {
  return (
    user != null &&
    typeof user === "object" &&
    typeof user.project_id === "string" &&
    user.project_id.length > 0
  );
}

export interface InterestUpdate {
  op: "add" | "delete";
  subject: string;
  queue?: string;
  room: string;
  version?: number;
}

export function init(opts: Options) {
  if (opts.clusterName && opts.getUser && !opts.clusterLinkPassword) {
    throw Error("authenticated cluster must have clusterLinkPassword set");
  }
  return new ConatServer(opts);
}

export type UserFunction = (
  socket,
  systemAccounts?: { [cookieName: string]: { password: string; user: any } },
  options?: { revalidation?: boolean },
) => Promise<any>;

// The federated token broker's transport identifiers (G3b design v3.4.2
// §§1-2). Module-private: no property of any user object carries them, so
// stats, admin views, permission errors and logs that serialize a user can't
// contain them. Only the stamp code reads them.
const brokerConnectionIds = new WeakMap<object, string>();
const brokerLossPrincipals = new WeakMap<object, string>();
const BROKER_SIGNER_ID_RE = /^[1-9][0-9]{5,31}$/;
export const BROKER_CONNECTION_ID_RE = /^[A-Za-z0-9_-]{22}$/;

function newBrokerConnectionId(): string {
  const bytes = new Uint8Array(16); // 128 bits
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

function isBareBrokerUser(user: any): boolean {
  return (
    user != null &&
    typeof user === "object" &&
    user.federated_broker_signer_id !== undefined &&
    typeof user.federated_broker_signer_id === "string" &&
    BROKER_SIGNER_ID_RE.test(user.federated_broker_signer_id) &&
    user.cluster_id == null &&
    user.bay_id == null &&
    user.bay_credential_id == null &&
    user.account_id == null &&
    user.project_id == null &&
    user.host_id == null
  );
}

/**
 * Whether `user` is the synthetic principal of a broker transport-loss event
 * (created only by this module's disconnect path; never by authentication).
 */
export function isFederatedBrokerLossPrincipal(user: unknown): boolean {
  return (
    user != null && typeof user === "object" && brokerLossPrincipals.has(user)
  );
}

export type AllowFunction = (opts: {
  type: "pub" | "sub";
  user: any;
  subject: string;
  forwardedCaller?: AuthenticatedCaller;
}) => Promise<boolean>;

// The host -> bay status and registry services' subjects
// (conat/project-host/api.ts).
export const HOST_STATUS_SUBJECT = "project-hosts.status";
export const HOST_REGISTRY_SUBJECT = "project-hosts.api";
const HOST_BOUND_SUBJECTS = new Set([
  HOST_STATUS_SUBJECT,
  HOST_REGISTRY_SUBJECT,
]);

export interface Options {
  /** Called once when an authenticated socket goes away (with its user). */
  onDisconnect?: (user: any) => void;
  /**
   * The federated token broker's transport-loss subject (G3b design v3.4.2
   * §2). When set, the server publishes one empty message there, as a
   * synthetic principal stamped with the connection id, whenever a broker
   * socket it holds disconnects.
   */
  federatedBrokerLossSubject?: string;
  /** How often a connected computer is rechecked (default 15 s). */
  computerRevalidationMs?: number;
  id?: string;
  httpServer?;
  // The embedding HTTP server owns and rejects non-Conat upgrade requests.
  allowOtherUpgradeHandlers?: boolean;
  port?: number;
  path?: string;
  getUser?: UserFunction;
  isAllowed?: AllowFunction;
  maxSubscriptionsPerClient?: number;
  maxSubscriptionsPerHub?: number;
  systemAccountPassword?: string;
  // Authentication used only between nodes of this Conat cluster.
  clusterLinkPassword?: string;
  // if true, use https when creating an internal client.
  ssl?: boolean;

  // WARNING: **superclusters are NOT fully iplemented yet.**
  //
  // if clusterName is set, enable clustering. Each node
  // in the cluster must have a different name. clusterLinkPassword
  // must also be set. This only has an impact when the id is '0'.
  // This publishes interest state in a stream, so uses more resources.
  clusterName?: string;

  // autoscanInterval = shortest interval when cluster will automatically
  // be scanned for new nodes.  It may be longer if there's no activity.
  // Set to 0 to disable autoscan, which is very useful for unit tests.
  // Defaults to 10_000 = 10 seconds.
  autoscanInterval?: number;
  longAutoscanInterval?: number;
  forgetClusterNodeInterval?: number;

  // if localClusterSize >=2 (and clusterName, etc. configured above),
  // creates a local cluster by spawning child processes with
  // ports the above port +1, +2, etc.
  localClusterSize?: number;

  // the ip address of this server on the cluster.
  clusterIpAddress?: string;

  // If true, only trust forwarded client-IP headers when the immediate peer
  // is a trusted local proxy endpoint (loopback). This is intended for
  // deployments where cloudflared runs locally and forwards internet traffic.
  //
  // SECURITY CONTEXT:
  // Conat tracks auth failures per client address and can temporarily block
  // repeated failures. If client IP is spoofable, that protection is weaker
  // (attackers can evade blocks, or potentially cause noisy false blocks).
  // Strict mode prevents trusting spoofable forwarded headers from untrusted
  // peers.
  strictCloudflareProxy?: boolean | (() => boolean);

  // Lower-level socket.io admission guard. This caps inbound Conat protocol
  // events per socket before they reach publish/RPC/subscription handlers.
  maxInboundEventsPerSocketWindow?: number;
  maxInboundEventsPerIdentityWindow?: number;
  inboundEventWindowMs?: number;
  inboundEventBlockMs?: number;
}

type State = "init" | "ready" | "closed";

type RawRpcPending = {
  callerSocketId: string;
  targetSocketId: string;
  clientRequestId: string;
  timer: ReturnType<typeof setTimeout>;
  handlerStart: number;
  authMs: number;
  routeMs: number;
};

type InboundAdmissionRecord = {
  windowStart: number;
  count: number;
  blockedUntil: number;
  lastLogged: number;
};

type InboundAdmissionDimension = "socket" | "identity" | "socket-event";

type ClusterInterestPeer = {
  socket: any;
  clusterName: string;
  id?: string;
  openedAt: number;
};

export class ConatServer extends EventEmitter {
  private static readonly testInstances = new Set<ConatServer>();
  public readonly io;
  public readonly id: string;

  private getUser: UserFunction;
  private isAllowed: AllowFunction;
  public readonly options: Partial<Options>;
  private cluster?: boolean;

  private sockets: { [id: string]: any } = {};
  private stats: { [id: string]: ConnectionStats } = {};
  // Egress attribution: the label of the routed message being emitted right
  // now (packetCreate fires synchronously inside emit), and which subject
  // each pending reply inbox answers.
  private egressLabel?: string;
  private replySubjects = new ReplySubjectAttribution();
  private usage: UsageMonitor;
  public state: State = "init";
  private readonly configuredMaxInboundEventsPerSocketWindow: number;
  private readonly configuredMaxInboundEventsPerIdentityWindow: number;
  private readonly configuredInboundEventWindowMs: number;
  private readonly configuredInboundEventBlockMs: number;
  private readonly explicitMaxInboundEventsPerSocketWindow: boolean;
  private readonly explicitMaxInboundEventsPerIdentityWindow: boolean;
  private readonly explicitInboundEventWindowMs: boolean;
  private readonly explicitInboundEventBlockMs: boolean;
  private readonly noAuth: boolean;
  private inboundAdmissionBySocket: Map<string, InboundAdmissionRecord> =
    new Map();
  private inboundAdmissionByIdentity: Map<string, InboundAdmissionRecord> =
    new Map();
  private inboundAdmissionBySocketEvent: Map<string, InboundAdmissionRecord> =
    new Map();
  private inboundAdmissionDeniedCount = 0;
  private inboundIdentityAdmissionDeniedCount = 0;
  private lastInboundAdmissionPrune = 0;

  private authFailuresByAddress: Map<
    string,
    { windowStart: number; count: number; blockedUntil: number }
  > = new Map();

  private subscriptions: { [socketId: string]: Set<string> } = {};
  public interest: Interest = new Patterns();
  public rpcServices: Interest = new Patterns();
  private rpcServiceSubjects: { [socketId: string]: Set<string> } = {};
  private rawRpcPending: Map<string, RawRpcPending> = new Map();

  private clusterLinks: {
    [clusterName: string]: { [id: string]: ClusterLink };
  } = {};
  private clusterLinksByAddress: { [address: string]: ClusterLink } = {};
  private clusterInterestPeers = new Map<string, ClusterInterestPeer>();
  public readonly clusterName?: string;
  private interestVersion = 0;

  constructor(options: Options) {
    super();
    if (process.env.COCALC_TEST_MODE) {
      ConatServer.testInstances.add(this);
    }
    const {
      httpServer,
      port = 3000,
      ssl = false,
      id = "0",
      path = "/conat",
      getUser,
      isAllowed,
      maxSubscriptionsPerClient = MAX_SUBSCRIPTIONS_PER_CLIENT,
      maxSubscriptionsPerHub = MAX_SUBSCRIPTIONS_PER_HUB,
      systemAccountPassword,
      clusterLinkPassword,
      clusterName,
      autoscanInterval = DEFAULT_AUTOSCAN_INTERVAL,
      longAutoscanInterval = DEFAULT_LONG_AUTOSCAN_INTERVAL,
      forgetClusterNodeInterval = DEFAULT_FORGET_CLUSTER_NODE_INTERVAL,
      localClusterSize = 1,
      clusterIpAddress,
      strictCloudflareProxy = false,
      maxInboundEventsPerSocketWindow = Math.max(
        1,
        envNumber(
          "COCALC_CONAT_MAX_INBOUND_EVENTS_PER_SOCKET_WINDOW",
          DEFAULT_MAX_INBOUND_EVENTS_PER_SOCKET_WINDOW,
        ),
      ),
      maxInboundEventsPerIdentityWindow = Math.max(
        1,
        envNumber(
          "COCALC_CONAT_MAX_INBOUND_EVENTS_PER_IDENTITY_WINDOW",
          DEFAULT_MAX_INBOUND_EVENTS_PER_IDENTITY_WINDOW,
        ),
      ),
      inboundEventWindowMs = Math.max(
        1_000,
        envNumber(
          "COCALC_CONAT_INBOUND_EVENT_WINDOW_MS",
          DEFAULT_INBOUND_EVENT_WINDOW_MS,
        ),
      ),
      inboundEventBlockMs = Math.max(
        1_000,
        envNumber(
          "COCALC_CONAT_INBOUND_EVENT_BLOCK_MS",
          DEFAULT_INBOUND_EVENT_BLOCK_MS,
        ),
      ),
    } = options;
    this.noAuth = getUser == null;
    this.clusterName = clusterName;
    this.explicitMaxInboundEventsPerSocketWindow =
      options.maxInboundEventsPerSocketWindow != null;
    this.explicitMaxInboundEventsPerIdentityWindow =
      options.maxInboundEventsPerIdentityWindow != null;
    this.explicitInboundEventWindowMs = options.inboundEventWindowMs != null;
    this.explicitInboundEventBlockMs = options.inboundEventBlockMs != null;
    this.configuredMaxInboundEventsPerSocketWindow =
      maxInboundEventsPerSocketWindow;
    this.configuredMaxInboundEventsPerIdentityWindow =
      maxInboundEventsPerIdentityWindow;
    this.configuredInboundEventWindowMs = inboundEventWindowMs;
    this.configuredInboundEventBlockMs = inboundEventBlockMs;
    this.options = {
      port,
      ssl,
      id,
      path,
      maxSubscriptionsPerClient,
      maxSubscriptionsPerHub,
      systemAccountPassword,
      clusterLinkPassword,
      clusterName,
      autoscanInterval,
      longAutoscanInterval,
      forgetClusterNodeInterval,
      localClusterSize,
      clusterIpAddress,
      strictCloudflareProxy,
      maxInboundEventsPerSocketWindow,
      maxInboundEventsPerIdentityWindow,
      inboundEventWindowMs,
      inboundEventBlockMs,
      onDisconnect: options.onDisconnect,
      federatedBrokerLossSubject: options.federatedBrokerLossSubject,
      computerRevalidationMs: options.computerRevalidationMs,
    };
    this.log("client address mode", {
      mode: resolveStrictCloudflareProxy(strictCloudflareProxy)
        ? "strict-cloudflare"
        : "legacy",
    });
    this.cluster = !!id && !!clusterName;
    this.getUser = async (socket, _, options) => {
      if (getUser == null) {
        // no auth at all
        return null;
      } else {
        let systemAccounts;
        if (this.options.systemAccountPassword) {
          systemAccounts = {
            sys: {
              password: this.options.systemAccountPassword,
              user: { hub_id: "system" },
            },
          };
        } else {
          systemAccounts = undefined;
        }
        if (this.options.clusterLinkPassword) {
          systemAccounts ??= {};
          systemAccounts[CLUSTER_LINK_COOKIE_NAME] = {
            password: this.options.clusterLinkPassword,
            user: { hub_id: "cluster-link" },
          };
        }
        return await getUser(socket, systemAccounts, options);
      }
    };
    this.isAllowed = isAllowed ?? (async () => true);
    this.id = id;
    this.log("Starting Conat server...", {
      id,
      path,
      port: this.options.port,
      httpServer: httpServer ? "httpServer(...)" : undefined,
    });

    // NOTE: do NOT enable connectionStateRecovery; it seems to cause issues
    // when restarting the server.
    let adapter: any = undefined;

    const socketIoCompression = socketIoCompressionEnabled();
    const socketioOptions = {
      destroyUpgrade: !options.allowOtherUpgradeHandlers,
      maxHttpBufferSize: MAX_PAYLOAD,
      path,
      adapter,
      transports: ["websocket" as const],
      cors: {
        origin: true,
        credentials: true,
      },
      // Conat clients force websocket transport, and most control-plane
      // messages are tiny. Avoid compression negotiation and zlib overhead on
      // the router hot path.
      httpCompression: socketIoCompression
        ? { threshold: 1024 }
        : (false as const),
      perMessageDeflate: socketIoCompression,
    };
    this.log(socketioOptions);
    if (httpServer) {
      this.io = new Server(httpServer, socketioOptions);
    } else {
      this.io = new Server(port, socketioOptions);
      const address = this.io.httpServer?.address();
      if (typeof address === "object" && address?.port) {
        this.options.port = address.port;
      }
      this.log(`listening on port ${this.options.port}`);
    }
    this.initUsage();
    this.io.on("connection", this.handleSocket);
    this.init();
  }

  private setState = (state: State) => {
    if (this.state == state) return;
    this.emit(state);
    this.state = state;
  };

  private isClosed = () => this.state == "closed";

  private init = async () => {
    if (this.options.systemAccountPassword) {
      await this.initSystemService();
    }
    if (this.clusterName) {
      await this.initCluster();
    }
    this.setState("ready");
  };

  private initUsage = () => {
    this.usage = new UsageMonitor({
      maxPerUser: getServiceAdmissionLimit("conat_max_connections_per_user"),
      getMaxPerUser: (user) =>
        isHubUser(user)
          ? getServiceAdmissionLimit("conat_max_connections_per_hub_user")
          : getServiceAdmissionLimit("conat_max_connections_per_user"),
      max: getServiceAdmissionLimit("conat_max_connections"),
      getMax: () => getServiceAdmissionLimit("conat_max_connections"),
      resource: RESOURCE,
      log: (...args) => this.log("usage", ...args),
    });
    this.usage.on("deny", (user, limit, type) => {
      const userRecord =
        typeof user === "object" && user != null ? (user as any) : {};
      recordServiceAdmissionDenial({
        surface: "conat-websocket",
        source: type === "global" ? "connection-total" : "connection-user",
        limit:
          type === "global"
            ? serviceAdmissionLimitEnvName("conat_max_connections")
            : isHubUser(user)
              ? serviceAdmissionLimitEnvName(
                  "conat_max_connections_per_hub_user",
                )
              : serviceAdmissionLimitEnvName("conat_max_connections_per_user"),
        current: type === "global" ? this.usage.stats().total : limit,
        maximum: limit,
        reason: "Conat websocket connection limit reached",
        account_id:
          typeof userRecord.account_id === "string"
            ? userRecord.account_id
            : undefined,
        project_id:
          typeof userRecord.project_id === "string"
            ? userRecord.project_id
            : undefined,
      });
    });
    this.usage.on("total", (total, limit) => {
      recordServiceAdmissionNearLimit({
        surface: "conat-websocket",
        source: "connection-total",
        limit: serviceAdmissionLimitEnvName("conat_max_connections"),
        current: total,
        maximum: limit ?? 0,
        reason: "Conat websocket connection total is near capacity",
      });
    });
    this.usage.on("add", (user, count, limit) => {
      const userRecord =
        typeof user === "object" && user != null ? (user as any) : {};
      recordServiceAdmissionNearLimit({
        surface: "conat-websocket",
        source: "connection-user",
        limit: isHubUser(user)
          ? serviceAdmissionLimitEnvName("conat_max_connections_per_hub_user")
          : serviceAdmissionLimitEnvName("conat_max_connections_per_user"),
        current: count,
        maximum: limit ?? 0,
        reason: "Conat websocket user connection count is near capacity",
        account_id:
          typeof userRecord.account_id === "string"
            ? userRecord.account_id
            : undefined,
        project_id:
          typeof userRecord.project_id === "string"
            ? userRecord.project_id
            : undefined,
      });
    });
  };

  private maxInboundEventsPerSocketWindow = (): number =>
    this.explicitMaxInboundEventsPerSocketWindow
      ? this.configuredMaxInboundEventsPerSocketWindow
      : getServiceAdmissionLimit("conat_inbound_events_per_socket_window");

  private maxInboundEventsPerIdentityWindow = (): number =>
    this.explicitMaxInboundEventsPerIdentityWindow
      ? this.configuredMaxInboundEventsPerIdentityWindow
      : getServiceAdmissionLimit("conat_inbound_events_per_identity_window");

  private maxSubscriptionRequestsPerSocketWindow = (): number =>
    getServiceAdmissionLimit("conat_subscriptions_requests_per_socket_window");

  private inboundEventWindowMs = (): number =>
    this.explicitInboundEventWindowMs
      ? this.configuredInboundEventWindowMs
      : getServiceAdmissionLimit("conat_inbound_event_window_ms");

  private inboundEventBlockMs = (): number =>
    this.explicitInboundEventBlockMs
      ? this.configuredInboundEventBlockMs
      : getServiceAdmissionLimit("conat_inbound_event_block_ms");

  public getUsage = (): Metrics => {
    return {
      ...this.usage.getMetrics(),
      "inbound-deny:count": this.inboundAdmissionDeniedCount,
      "inbound-identity-deny:count": this.inboundIdentityAdmissionDeniedCount,
      "inbound-event-window:limit": this.maxInboundEventsPerSocketWindow(),
      "inbound-identity-event-window:limit":
        this.maxInboundEventsPerIdentityWindow(),
      "inbound-subscriptions-window:limit":
        this.maxSubscriptionRequestsPerSocketWindow(),
      "inbound-event-window:ms": this.inboundEventWindowMs(),
    };
  };

  public getStatsSnapshot = (): { [id: string]: ConnectionStats } => {
    const snapshot: { [id: string]: ConnectionStats } = {};
    for (const [id, stats] of Object.entries(this.stats)) {
      snapshot[id] = {
        ...stats,
        user: stats.user == null ? undefined : { ...stats.user },
        send: { ...stats.send },
        recv: { ...stats.recv },
        egress: stats.egress == null ? undefined : { ...stats.egress },
        egress_by_subject:
          stats.egress_by_subject == null
            ? undefined
            : { ...stats.egress_by_subject },
      };
    }
    return snapshot;
  };

  public disconnectSockets(ids: string | string[]): void {
    const values = typeof ids === "string" ? [ids] : ids;
    for (const id of values) {
      this.io.in(id).disconnectSockets();
    }
  }

  // this is for the Kubernetes health check -- I haven't
  // thought at all about what to do here, really.
  // Hopefully experience can teach us.
  isHealthy = () => {
    if (this.isClosed()) {
      return false;
    }
    return true;
  };

  close = async () => {
    if (this.isClosed()) {
      return;
    }
    this.setState("closed");

    for (const clusterName in this.clusterLinks) {
      const link = this.clusterLinks[clusterName];
      for (const id in link) {
        link[id].close();
        delete link[id];
      }
      delete this.clusterLinks[clusterName];
    }
    for (const address in this.clusterLinksByAddress) {
      delete this.clusterLinksByAddress[address];
    }
    this.clusterInterestPeers.clear();
    this.scanSoon.cancel?.();

    await unrefDelay(100);
    await new Promise<void>((resolve) => {
      this.io.close(() => resolve());
    });
    for (const pending of this.rawRpcPending.values()) {
      clearTimeout(pending.timer);
    }
    this.rawRpcPending.clear();
    for (const prop of [
      "interest",
      "rpcServices",
      "rpcServiceSubjects",
      "rawRpcPending",
      "subscriptions",
      "sockets",
      "services",
    ]) {
      delete this[prop];
    }
    this.usage?.close();
    this.interest?.close();
    this.subscriptions = {};
    this.stats = {};
    this.sockets = {};
    this.authFailuresByAddress.clear();
    this.inboundAdmissionBySocket.clear();
    this.inboundAdmissionByIdentity.clear();
    this.inboundAdmissionBySocketEvent.clear();
    ConatServer.testInstances.delete(this);
  };

  static closeAllForTests = async (): Promise<void> => {
    if (!process.env.COCALC_TEST_MODE) {
      return;
    }
    await Promise.all(
      Array.from(ConatServer.testInstances).map(async (server) => {
        try {
          await server.close();
        } catch {
          // best-effort test cleanup only
        }
      }),
    );
  };

  private info = (): ServerInfo => {
    return {
      max_payload: MAX_PAYLOAD,
      id: this.id,
      clusterName: this.clusterName,
    };
  };

  private log = (...args) => {
    logger.debug("id", this.id, ":", ...args);
  };

  private pruneAuthFailures = (now = Date.now()) => {
    for (const [address, rec] of this.authFailuresByAddress) {
      if (rec.blockedUntil > now) continue;
      if (now - rec.windowStart <= AUTH_FAIL_WINDOW_MS) continue;
      this.authFailuresByAddress.delete(address);
    }
  };

  private isAddressAuthBlocked = (
    address: string,
    now = Date.now(),
  ): boolean => {
    const rec = this.authFailuresByAddress.get(address);
    if (!rec) return false;
    if (rec.blockedUntil > now) return true;
    if (now - rec.windowStart > AUTH_FAIL_WINDOW_MS) {
      this.authFailuresByAddress.delete(address);
      return false;
    }
    return false;
  };

  private recordAuthFailure = (address: string, now = Date.now()) => {
    const rec = this.authFailuresByAddress.get(address);
    if (!rec || now - rec.windowStart > AUTH_FAIL_WINDOW_MS) {
      this.authFailuresByAddress.set(address, {
        windowStart: now,
        count: 1,
        blockedUntil: 0,
      });
      return;
    }
    rec.count += 1;
    if (rec.count >= AUTH_FAIL_LIMIT) {
      rec.blockedUntil = now + AUTH_FAIL_BLOCK_MS;
    }
  };

  private clearAuthFailures = (address: string) => {
    this.authFailuresByAddress.delete(address);
  };

  private inboundIdentityKey = (socket): string => {
    const user = this.stats[socket.id]?.user;
    if (user != null && typeof user === "object") {
      if (typeof user.account_id === "string" && user.account_id.length > 0) {
        return `account:${user.account_id}`;
      }
      if (typeof user.project_id === "string" && user.project_id.length > 0) {
        return `project:${user.project_id}`;
      }
      if (typeof user.hub_id === "string" && user.hub_id.length > 0) {
        return `hub:${user.hub_id}`;
      }
      const computer_id = (user as { computer_id?: unknown }).computer_id;
      if (typeof computer_id === "string" && computer_id.length > 0) {
        return `computer:${computer_id}`;
      }
    }
    return "anonymous";
  };

  private inboundSocketLimit = (socket): number => {
    const user = this.stats[socket.id]?.user;
    if (isHubUser(user) || isProjectUser(user)) {
      return Number.MAX_SAFE_INTEGER;
    }
    return this.maxInboundEventsPerSocketWindow();
  };

  private isInboundHubIdentity = (socket): boolean => {
    const user = this.stats[socket.id]?.user;
    // Use the authenticated server principal, never a client-supplied label.
    // Mixed principals retain the account/project budget, matching key precedence.
    return isHubUser(user) && !user?.account_id && !user?.project_id;
  };

  private inboundAdmissionLimitEnvName = (
    dimension: InboundAdmissionDimension,
    socket: any,
  ): string => {
    switch (dimension) {
      case "identity":
        return serviceAdmissionLimitEnvName(
          this.isInboundHubIdentity(socket)
            ? "conat_inbound_events_per_hub_identity_window"
            : "conat_inbound_events_per_identity_window",
        );
      case "socket-event":
        return serviceAdmissionLimitEnvName(
          "conat_subscriptions_requests_per_socket_window",
        );
      case "socket":
        return serviceAdmissionLimitEnvName(
          "conat_inbound_events_per_socket_window",
        );
    }
  };

  private pruneInboundAdmission = (now: number) => {
    const windowMs = this.inboundEventWindowMs();
    if (now - this.lastInboundAdmissionPrune < windowMs) {
      return;
    }
    this.lastInboundAdmissionPrune = now;
    const maxAge = windowMs + this.inboundEventBlockMs();
    const prune = (records: Map<string, InboundAdmissionRecord>) => {
      for (const [key, record] of records) {
        if (record.blockedUntil > now) {
          continue;
        }
        if (now - record.windowStart <= maxAge) {
          continue;
        }
        records.delete(key);
      }
    };
    prune(this.inboundAdmissionBySocket);
    prune(this.inboundAdmissionByIdentity);
    prune(this.inboundAdmissionBySocketEvent);
  };

  private denyInboundEvent = ({
    socket,
    event,
    record,
    now,
    dimension,
    key,
    limit,
    respond,
  }: {
    socket: any;
    event: string;
    record: InboundAdmissionRecord;
    now: number;
    dimension: InboundAdmissionDimension;
    key: string;
    limit: number;
    respond?: (response: {
      error: string;
      code: number;
      retryMs: number;
    }) => void;
  }): false => {
    if (dimension === "identity") {
      this.inboundIdentityAdmissionDeniedCount += 1;
    } else {
      this.inboundAdmissionDeniedCount += 1;
    }
    const retryMs = Math.max(1_000, record.blockedUntil - now);
    const stats = this.stats[socket.id];
    const user = stats?.user;
    recordServiceAdmissionDenial({
      surface: "conat-socket",
      source: dimension,
      limit: this.inboundAdmissionLimitEnvName(dimension, socket),
      current: record.count,
      maximum: limit,
      reason: "high-rate Conat socket event stream",
      account_id:
        typeof user?.account_id === "string" ? user.account_id : undefined,
      project_id:
        typeof user?.project_id === "string" ? user.project_id : undefined,
      browser_id:
        typeof stats?.browser_id === "string" ? stats.browser_id : undefined,
      socket_id: socket.id,
      subject: event,
      key,
    });
    if (now - record.lastLogged >= this.inboundEventBlockMs()) {
      record.lastLogged = now;
      logger.warn("rejecting high-rate Conat socket event stream", {
        id: this.id,
        socket_id: socket.id,
        dimension,
        key,
        event,
        count: record.count,
        limit,
        windowMs: this.inboundEventWindowMs(),
        retryMs,
        user: this.stats[socket.id]?.user,
      });
    }
    respond?.({
      error:
        dimension === "identity"
          ? `too many Conat socket messages from this authenticated identity; retry later`
          : `too many Conat socket messages from this connection; retry later`,
      code: 429,
      retryMs,
    });
    return false;
  };

  private admitInboundRecord = ({
    socket,
    event,
    records,
    key,
    dimension,
    limit,
    now,
    respond,
  }: {
    socket: any;
    event: string;
    records: Map<string, InboundAdmissionRecord>;
    key: string;
    dimension: InboundAdmissionDimension;
    limit: number;
    now: number;
    respond?: (response: {
      error: string;
      code: number;
      retryMs: number;
    }) => void;
  }): boolean => {
    let record = records.get(key);
    if (
      record == null ||
      now - record.windowStart > this.inboundEventWindowMs() ||
      (record.blockedUntil > 0 && record.blockedUntil <= now)
    ) {
      records.set(key, {
        windowStart: now,
        count: 1,
        blockedUntil: 0,
        lastLogged: 0,
      });
      return true;
    }
    if (record.blockedUntil > now) {
      return this.denyInboundEvent({
        socket,
        event,
        record,
        now,
        dimension,
        key,
        limit,
        respond,
      });
    }
    record.count += 1;
    if (record.count <= limit) {
      const stats = this.stats[socket.id];
      const user = stats?.user;
      recordServiceAdmissionNearLimit({
        surface: "conat-socket",
        source: dimension,
        limit: this.inboundAdmissionLimitEnvName(dimension, socket),
        current: record.count,
        maximum: limit,
        reason: "Conat socket event stream is near capacity",
        account_id:
          typeof user?.account_id === "string" ? user.account_id : undefined,
        project_id:
          typeof user?.project_id === "string" ? user.project_id : undefined,
        browser_id:
          typeof stats?.browser_id === "string" ? stats.browser_id : undefined,
        socket_id: socket.id,
        subject: event,
        key,
      });
      return true;
    }
    record.blockedUntil = now + this.inboundEventBlockMs();
    return this.denyInboundEvent({
      socket,
      event,
      record,
      now,
      dimension,
      key,
      limit,
      respond,
    });
  };

  private admitInboundEvent = ({
    socket,
    event,
    respond,
  }: {
    socket: any;
    event: string;
    respond?: (response: {
      error: string;
      code: number;
      retryMs: number;
    }) => void;
  }): boolean => {
    const now = Date.now();
    this.pruneInboundAdmission(now);
    if (
      event === "subscriptions" &&
      this.inboundSocketLimit(socket) < Number.MAX_SAFE_INTEGER &&
      !this.admitInboundRecord({
        socket,
        event,
        records: this.inboundAdmissionBySocketEvent,
        key: `${socket.id}:${event}`,
        dimension: "socket-event",
        limit: this.maxSubscriptionRequestsPerSocketWindow(),
        now,
        respond,
      })
    ) {
      return false;
    }
    if (
      !this.admitInboundRecord({
        socket,
        event,
        records: this.inboundAdmissionBySocket,
        key: socket.id,
        dimension: "socket",
        limit: this.inboundSocketLimit(socket),
        now,
        respond,
      })
    ) {
      return false;
    }
    return this.admitInboundRecord({
      socket,
      event,
      records: this.inboundAdmissionByIdentity,
      key: this.inboundIdentityKey(socket),
      dimension: "identity",
      // Internal hub sockets carry work and replies for many accounts under one
      // shared hub identity. Keep a service budget, not an end-user budget.
      limit: this.isInboundHubIdentity(socket)
        ? getServiceAdmissionLimit(
            "conat_inbound_events_per_hub_identity_window",
          )
        : this.maxInboundEventsPerIdentityWindow(),
      now,
      respond,
    });
  };

  private unsubscribe = async ({ socket, subject }) => {
    if (DEBUG) {
      this.log("unsubscribe ", { id: socket.id, subject });
    }
    const room = socketSubjectRoom({ socket, subject });
    socket.leave(room);
    await this.updateInterest({ op: "delete", subject, room });
  };

  private unregisterRpcService = async ({ socket, subject }) => {
    updateInterest(
      { op: "delete", subject, room: socket.id },
      this.rpcServices,
    );
    this.rpcServiceSubjects[socket.id]?.delete(subject);
  };

  ////////////////////////////////////
  // CLUSTER STREAM
  ////////////////////////////////////

  private isClusterLinkUser = (user: any): boolean => {
    return user?.hub_id === "cluster-link";
  };

  private isClusterControlUser = (user: any): boolean => {
    // Some tests and local no-auth deployments omit getUser entirely, in
    // which case all connections have user=null. In authenticated deployments
    // the cluster control protocol is restricted to the cluster-link user.
    return this.isClusterLinkUser(user) || (this.noAuth && user == null);
  };

  private clusterInterestSnapshot = () =>
    serializeInterest(this.interest, this.interestVersion);

  private registerClusterInterestPeer = ({
    socket,
    payload,
  }: {
    socket: any;
    payload: ClusterInterestOpen;
  }): ClusterInterestOpenResponse => {
    if (payload?.protocol !== CLUSTER_INTEREST_PROTOCOL) {
      return {
        ok: false,
        error: `unsupported cluster interest protocol ${payload?.protocol}`,
        code: 400,
      };
    }
    if (!this.clusterName || payload.clusterName !== this.clusterName) {
      return {
        ok: false,
        error: `cluster interest open for wrong cluster '${payload?.clusterName}'`,
        code: 400,
      };
    }
    this.clusterInterestPeers.set(socket.id, {
      socket,
      clusterName: payload.clusterName,
      id: payload.nodeId,
      openedAt: Date.now(),
    });
    return { ok: true, snapshot: this.clusterInterestSnapshot() };
  };

  private unregisterClusterInterestPeer = (socketId: string) => {
    this.clusterInterestPeers.delete(socketId);
  };

  private registerClusterInterestHandlers = ({ socket, user }) => {
    const requireSystemPeer = (respond?): boolean => {
      if (!this.isClusterControlUser(user)) {
        respond?.({
          ok: false,
          error: "cluster interest protocol requires cluster-link account",
          code: 403,
        });
        return false;
      }
      return true;
    };

    socket.on(
      CLUSTER_INTEREST_OPEN,
      (payload: ClusterInterestOpen, respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: CLUSTER_INTEREST_OPEN,
            respond,
          })
        ) {
          return;
        }
        if (!requireSystemPeer(respond)) {
          return;
        }
        respond?.(this.registerClusterInterestPeer({ socket, payload }));
      },
    );

    socket.on(
      CLUSTER_INTEREST_SNAPSHOT_REQUEST,
      (payload: ClusterInterestSnapshotRequest, respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: CLUSTER_INTEREST_SNAPSHOT_REQUEST,
            respond,
          })
        ) {
          return;
        }
        if (!requireSystemPeer(respond)) {
          return;
        }
        if (payload?.protocol !== CLUSTER_INTEREST_PROTOCOL) {
          respond?.({
            ok: false,
            error: `unsupported cluster interest protocol ${payload?.protocol}`,
            code: 400,
          } satisfies ClusterInterestSnapshotResponse);
          return;
        }
        respond?.({
          ok: true,
          snapshot: this.clusterInterestSnapshot(),
        } satisfies ClusterInterestSnapshotResponse);
      },
    );

    socket.on(CLUSTER_INTEREST_CLOSE, (_payload, respond) => {
      if (
        !this.admitInboundEvent({
          socket,
          event: CLUSTER_INTEREST_CLOSE,
          respond,
        })
      ) {
        return;
      }
      this.unregisterClusterInterestPeer(socket.id);
      respond?.({ ok: true });
    });
  };

  private broadcastClusterInterestDelta = (interest: InterestUpdate) => {
    if (!this.clusterName || this.clusterInterestPeers.size == 0) {
      return;
    }
    for (const [socketId, peer] of this.clusterInterestPeers) {
      if (
        peer.clusterName !== this.clusterName ||
        peer.socket.disconnected ||
        peer.socket.conn?.readyState == "closed"
      ) {
        this.clusterInterestPeers.delete(socketId);
        continue;
      }
      peer.socket.emit(CLUSTER_INTEREST_DELTA, interest);
    }
  };

  ///////////////////////////////////////
  // INTEREST - PATTERNS USERS ARE SUBSCRIBED TO
  ///////////////////////////////////////

  private updateInterest = async (interest: InterestUpdate) => {
    if (this.isClosed()) return;
    const versionedInterest = {
      ...interest,
      version: ++this.interestVersion,
    };
    // update our local state
    updateInterest(versionedInterest, this.interest);
    // publish to peers after local state is authoritative for this version.
    this.broadcastClusterInterestDelta(versionedInterest);
  };

  ///////////////////////////////////////
  // SUBSCRIBE and PUBLISH
  ///////////////////////////////////////

  private subscribe = async ({ socket, subject, queue, user }) => {
    if (DEBUG) {
      this.log("subscribe ", { id: socket.id, subject, queue });
    }
    if (typeof queue != "string") {
      throw Error("queue must be defined");
    }
    if (!isValidSubject(subject)) {
      throw Error("invalid subject");
      return;
    }
    if (!(await this.isAllowed({ user, subject, type: "sub" }))) {
      const message = `permission denied subscribing to '${subject}' from ${JSON.stringify(
        user,
      )}`;
      this.log(message);
      throw new ConatError(message, {
        code: 403,
      });
    }
    let maxSubs;
    if (user?.hub_id) {
      maxSubs =
        this.options.maxSubscriptionsPerHub ?? MAX_SUBSCRIPTIONS_PER_HUB;
    } else {
      maxSubs =
        this.options.maxSubscriptionsPerClient ?? MAX_SUBSCRIPTIONS_PER_CLIENT;
    }
    if (maxSubs) {
      const numSubs = this.subscriptions?.[socket.id]?.size ?? 0;
      if (numSubs >= maxSubs) {
        // error 429 == "too many requests"
        throw new ConatError(
          `there is a limit of at most ${maxSubs} subscriptions and you currently have ${numSubs} subscriptions -- subscription to '${subject}' denied`,
          { code: 429 },
        );
      }
    }
    const room = socketSubjectRoom({ socket, subject });
    // critical to await socket.join so we don't advertise that there is
    // a subscriber before the socket is actually getting messages.
    await socket.join(room);
    await this.updateInterest({ op: "add", subject, room, queue });
    if (DEBUG) {
      this.log("subscribe - succeeded ", {
        id: socket.id,
        subject,
        queue,
        room,
      });
    }
  };

  private registerRpcService = async ({ socket, subject, queue, user }) => {
    if (typeof queue != "string") {
      throw Error("queue must be defined");
    }
    if (!isValidSubject(subject)) {
      throw Error("invalid subject");
    }
    if (!(await this.isAllowed({ user, subject, type: "sub" }))) {
      const message = `permission denied registering RPC service '${subject}' from ${JSON.stringify(
        user,
      )}`;
      this.log(message);
      throw new ConatError(message, { code: 403 });
    }
    updateInterest(
      { op: "add", subject, queue, room: socket.id },
      this.rpcServices,
    );
    this.rpcServiceSubjects[socket.id] ??= new Set<string>();
    this.rpcServiceSubjects[socket.id].add(subject);
  };

  private resolveRpcService = (subject: string) => {
    for (const pattern of this.rpcServices.matches(subject)) {
      const g = this.rpcServices.get(pattern)!;
      for (const queue in g) {
        const target = this.loadBalance({ targets: g[queue] });
        if (target !== undefined) {
          return { pattern, target };
        }
      }
    }
  };

  // get all interest in this subject across the cluster (NOT supercluster)
  // This is a map from node id to array of patterns.
  private clusterInterest = (subject: string) => {
    const X: {
      [pattern: string]: { [queue: string]: { [nodeId: string]: Set<string> } };
    } = {};
    for (const pattern of this.interest.matches(subject)) {
      X[pattern] = {};
      const g = this.interest.get(pattern)!;
      for (const queue in g) {
        X[pattern][queue] = { [this.id]: g[queue] };
      }
    }
    if (this.clusterName == null) {
      return X;
    }
    const thisCluster = this.clusterLinks[this.clusterName];
    if (thisCluster == null) {
      return X;
    }
    for (const id in thisCluster) {
      const link = thisCluster[id];
      if (!link.isConnected()) {
        continue;
      }
      for (const pattern of link.interest.matches(subject)) {
        if (X[pattern] === undefined) {
          X[pattern] = {};
        }
        const g = link.interest.get(pattern)!;
        for (const queue in g) {
          if (X[pattern][queue] === undefined) {
            X[pattern][queue] = { [id]: g[queue] };
          } else {
            X[pattern][queue][id] = g[queue];
          }
        }
      }
    }
    return X;
  };

  private deliver = ({
    subject,
    data,
    targets,
  }: {
    subject: string;
    data: any;
    targets: { pattern: string; target: string }[];
  }): number => {
    // Deliver the messages to these targets, which should all be
    // connected to this server. This is used for cluster routing only.
    for (const { pattern, target } of targets) {
      this.emitRouted({ target, pattern, subject, data });
    }
    return targets.length;
  };

  private emitRouted = ({
    target,
    pattern,
    subject,
    data,
  }: {
    target: string;
    pattern: string;
    subject: string;
    data: any;
  }): void => {
    this.egressLabel = this.replySubjects.label(subject);
    try {
      this.io.to(target).emit(pattern, { subject, data });
    } finally {
      this.egressLabel = undefined;
    }
  };

  // The broker's transport loss (§2): one empty message, published by this
  // server as a fresh synthetic principal whose only stamp is the closing
  // connection's id. Best effort; the bays' 30 s registration lease covers a
  // lost event.
  private publishBrokerTransportLoss = async (user: any): Promise<void> => {
    const subject = this.options.federatedBrokerLossSubject;
    const connection =
      user != null && typeof user === "object"
        ? brokerConnectionIds.get(user)
        : undefined;
    if (!subject || connection === undefined) return;
    brokerConnectionIds.delete(user);
    const principal = {};
    brokerLossPrincipals.set(principal, connection);
    try {
      const encoding = DataEncoding.MsgPack;
      await this.publish({
        subject,
        data: [
          `broker-loss-${newBrokerConnectionId()}`,
          0,
          true,
          encoding,
          encode({ encoding, mesg: null }),
        ],
        from: principal,
      });
    } catch {
      this.log("federated broker transport loss not published");
    } finally {
      brokerLossPrincipals.delete(principal);
    }
  };

  private authenticatedCaller = (
    user: any,
    subject: string,
  ): AuthenticatedCaller | undefined => {
    // The federated token broker: only its verified signer id (set by the
    // hub's authentication, never from a request). A user that mixes it with
    // any other identity gets no stamp at all.
    // The server-derived transport-loss event of a broker connection: only
    // that connection's id.
    if (user != null && typeof user === "object") {
      const lost = brokerLossPrincipals.get(user);
      if (lost !== undefined) return { federated_broker_transport_lost: lost };
    }
    if (user?.federated_broker_signer_id !== undefined) {
      const connection = brokerConnectionIds.get(user);
      if (isBareBrokerUser(user) && connection !== undefined) {
        return {
          federated_broker_signer_id: user.federated_broker_signer_id,
          federated_broker_connection_id: connection,
        };
      }
      return undefined;
    }
    if (
      typeof user?.cluster_id === "string" &&
      typeof user?.bay_id === "string" &&
      typeof user?.bay_credential_id === "string"
    ) {
      return {
        cluster_id: user.cluster_id,
        bay_id: user.bay_id,
        bay_credential_id: user.bay_credential_id,
      };
    }
    let caller: AuthenticatedCaller | undefined;
    const file_mutation_authority = fileMutationAuthority(user);
    if (file_mutation_authority) caller = { file_mutation_authority };
    // Hub API handlers derive fresh-auth policy from the caller's own session,
    // never from the request. Only the Hub API subject carries it, so other
    // subscribers never learn a session reference.
    // Host-status and registry requests come from a host principal: stamp its
    // own id, which those services bind every request to (finding 068).
    if (
      HOST_BOUND_SUBJECTS.has(subject) &&
      !isHubUser(user) &&
      typeof user?.host_id === "string" &&
      user.host_id &&
      user?.account_id == null &&
      user?.project_id == null
    ) {
      caller = { ...caller, host_id: user.host_id };
    }
    if (isAccountHubApiSubject(subject) && !isHubUser(user)) {
      const account_id = user?.account_id;
      if (typeof account_id === "string" && account_id) {
        const hash = user?.auth_session_hash;
        caller = {
          ...caller,
          account_id,
          auth_session_hash: typeof hash === "string" && hash ? hash : null,
        };
      }
    }
    return caller;
  };

  private isLocalClusterControlSubject = (subject: string): boolean => {
    const clusterSubject = sysApiSubject({ clusterName: this.clusterName });
    return (
      subject === clusterSubject ||
      subject === sysApiSubject({ clusterName: this.clusterName, id: this.id })
    );
  };

  private requireCurrentLease = (user: any, subject: string): void => {
    const expiry = Number(user?.auth_lease_exp_s) * 1000;
    // Timer teardown may run after a queued request or asynchronous policy check.
    // An expired session is never new authority, nor a permanent scope denial.
    if (Number.isFinite(expiry) && expiry > 0 && Date.now() >= expiry) {
      throw new ConatError("authentication lease expired", {
        code: "CONNECTION_LOST",
        subject,
      });
    }
  };

  private authorizePublication = async (
    options: Omit<Parameters<AllowFunction>[0], "type">,
  ): Promise<void> => {
    const { user, subject } = options;
    this.requireCurrentLease(user, subject);
    const allowed = await this.isAllowed({ ...options, type: "pub" });
    this.requireCurrentLease(user, subject);
    if (!allowed) {
      const message = `permission denied publishing to '${subject}' from ${JSON.stringify(user)}`;
      this.log(message);
      throw new ConatError(message, { code: 403 });
    }
  };

  private publish = async ({
    subject,
    data,
    from,
    retainAuthority,
  }: {
    subject: string;
    data: any;
    from: any;
    retainAuthority?: () => boolean;
  }): Promise<{
    count: number;
    auth_ms: number;
    route_ms: number;
  }> => {
    if (!isValidSubjectWithoutWildcards(subject)) {
      throw Error("invalid subject");
    }

    const authStart = Date.now();
    const clusterForward = this.isClusterLinkUser(from);
    if (
      clusterForward &&
      data[6] == null &&
      !this.isLocalClusterControlSubject(subject)
    ) {
      throw new ConatError("cluster-link publish is missing delivery targets", {
        code: 403,
      });
    }
    // Slot 6 is server-owned delivery metadata: only another server of this
    // cluster (a cluster link, a fully trusted hub principal, or anyone in a
    // no-auth deployment) may name targets, and only rooms subscribed to a
    // pattern this subject matches. A client choosing it would bypass
    // interest matching and deliver into other sockets' subscriptions.
    if (data[6] != null) {
      if (!this.isClusterControlUser(from) && !isHubUser(from)) {
        throw new ConatError("delivery targets are server-owned", {
          code: 403,
        });
      }
      if (!validClusterDeliveryTargets(subject, data[6])) {
        throw new ConatError("invalid cluster delivery targets", {
          code: 403,
        });
      }
    }
    await this.authorizePublication({
      user: from,
      subject,
      forwardedCaller: clusterForward ? data[7] : undefined,
    });
    if (retainAuthority && !retainAuthority())
      throw new ConatError("API-key publication authority is unavailable", {
        code: 403,
      });
    // Includes CN-Reply validation; malformed input must be rejected here,
    // not delivered to a service that would fail trying to answer it.
    validateMessageHeaders(data[5]);
    const replySubject = data[5]?.[REPLY_HEADER];
    if (typeof replySubject === "string") {
      this.replySubjects.remember(
        replySubject,
        subject,
        Date.now(),
        data[5]?.[EGRESS_LABEL_HEADER],
      );
    }
    const socketReturn = data[5]?.[SOCKET_RETURN_HEADER] as string | undefined;
    if (
      socketReturn &&
      !clusterForward &&
      !(await this.isAllowed({
        user: from,
        subject: socketReturn,
        type: "sub",
      }))
    ) {
      throw new ConatError("socket return inbox is not authorized", {
        code: 403,
      });
    }
    if (retainAuthority && !retainAuthority())
      throw new ConatError("API-key publication authority is unavailable", {
        code: 403,
      });
    this.requireCurrentLease(from, subject);
    stampFileReadPrincipal({
      subject,
      data,
      user: from,
      trusted: isHubUser(from),
    });
    // This slot is server-owned authenticated caller metadata. Direct clients
    // can never choose it; trusted cluster links preserve the value stamped by
    // the first server while forwarding the message.
    if (!clusterForward || data[7] == null) {
      data[7] = this.authenticatedCaller(from, subject);
      if (socketReturn && !clusterForward) {
        data[7] = { ...data[7], socket_return: socketReturn };
      }
    }
    const auth_ms = Date.now() - authStart;
    const routeStart = Date.now();

    // note -- position 6 of data is special cluster delivery data, to avoid
    // a message bouncing back and forth in case the interest stream
    // were slightly out of sync and also so we no exactly where
    // to deliver the message.
    const targets = data[6];
    if (targets != null) {
      return {
        count: this.deliver({ subject, data, targets }),
        auth_ms,
        route_ms: Date.now() - routeStart,
      };
    }

    if (!this.cluster) {
      // Simpler non-cluster (or no forward) case.  We ONLY have to
      // consider data about this server, and no other nodes.
      let count = 0;
      for (const pattern of this.interest.matches(subject)) {
        const g = this.interest.get(pattern)!;
        if (DEBUG) {
          this.log("publishing", { subject, data, g });
        }
        // send to exactly one in each queue group
        for (const queue in g) {
          const target = this.loadBalance({
            targets: g[queue],
          });
          if (target !== undefined) {
            this.emitRouted({ target, pattern, subject, data });
            if (!isSilentPattern(pattern)) {
              count++;
            }
          }
        }
      }
      return { count, auth_ms, route_ms: Date.now() - routeStart };
    }

    // More complicated cluster case, where we have to consider the
    // entire cluster, or possibly the supercluster.
    let count = 0;
    const outsideTargets: {
      [id: string]: { pattern: string; target: string }[];
    } = {};

    // const queueGroups: { [pattern: string]: Set<string> } = {};
    const clusterInterest = this.clusterInterest(subject);
    for (const pattern in clusterInterest) {
      const g = clusterInterest[pattern];
      for (const queue in g) {
        const t = this.clusterLoadBalance({
          targets: g[queue],
        });
        if (t !== undefined) {
          const { id, target } = t;
          if (id == this.id) {
            // another client of this server
            this.emitRouted({ target, pattern, subject, data });
            if (!isSilentPattern(pattern)) {
              count++;
            }
          } else {
            // client connected to a different server -- we note this, and
            // will send everything for each server at once, instead of
            // potentially sending the same message multiple times for
            // different patterns.
            if (outsideTargets[id] == null) {
              outsideTargets[id] = [{ pattern, target }];
            } else {
              outsideTargets[id].push({ pattern, target });
            }
          }
        }
      }
    }

    if (!this.clusterName) {
      throw Error("clusterName must be set");
    }

    // Send the messages to the outsideTargets.  We send the message
    // along with exactly who it should be delivered to.  There is of
    // course no guarantee that a target doesn't vanish just as we are
    // sending this...
    for (const id in outsideTargets) {
      const link = this.clusterLinks[this.clusterName]?.[id];
      const data1 = [subject, ...data];
      // use explicit index since length of data depends on
      // whether or not there are headers!
      data1[7] = outsideTargets[id];
      for (const { pattern } of data1[7]) {
        if (!isSilentPattern(pattern)) {
          count++;
        }
      }
      link?.client.conn.emit("publish", data1);
    }

    //
    // TODO: Supercluster routing.  NOT IMPLEMENTED YET
    //
    //     // if no matches in local cluster, try the supercluster (if there is one)
    //     if (count == 0) {
    //       // nothing in this cluster, so try other clusters
    //       for (const clusterName in this.clusterLinks) {
    //         if (clusterName == this.clusterName) continue;
    //         const links = this.clusterLinks[clusterName];
    //         for (const id in links) {
    //           const link = links[id];
    //           const count2 = link.publish({ subject, data, queueGroups });
    //           if (count2 > 0) {
    //             count += count2;
    //             // once we publish to any other cluster, we are done.
    //             break;
    //           }
    //         }
    //       }
    //     }

    return { count, auth_ms, route_ms: Date.now() - routeStart };
  };

  ///////////////////////////////////////
  // WHO GETS PUBLISHED MESSAGE:
  ///////////////////////////////////////
  private loadBalance = ({
    targets,
  }: {
    targets: Set<string>;
  }): string | undefined => {
    if (targets.size == 0) {
      return undefined;
    }
    return randomChoice(targets);
  };

  clusterLoadBalance = ({
    targets: targets0,
  }: {
    targets: { [id: string]: Set<string> };
  }): { id: string; target: string } | undefined => {
    let size = 0;
    for (const id in targets0) {
      size += targets0[id].size;
    }
    if (size == 0) {
      return undefined;
    }
    let index = Math.floor(Math.random() * size);
    for (const id in targets0) {
      for (const target of targets0[id]) {
        if (index == 0) {
          return { id, target };
        }
        index--;
      }
    }
    return undefined;
  };

  // Messages to clients that are still in this process, e.g., because a
  // client reads too slowly.
  getUnsentCounts = () => {
    const total = { connections: 0, packets: 0, bytes: 0, largestBytes: 0 };
    for (const id in this.sockets) {
      const engine = this.sockets[id].conn;
      const { packets, bytes } = unsentCounts(
        engine?.writeBuffer,
        engine?.transport?.socket,
      );
      total.connections += 1;
      total.packets += packets;
      total.bytes += bytes;
      total.largestBytes = Math.max(total.largestBytes, bytes);
    }
    return total;
  };

  ///////////////////////////////////////
  // MANAGING A CONNECTION FROM A CLIENT SOCKET
  ///////////////////////////////////////
  private handleSocket = async (socket) => {
    this.sockets[socket.id] = socket;
    socket.once("closed", () => {
      this.log("connection closed", socket.id);
      delete this.sockets[socket.id];
      delete this.stats[socket.id];
      this.inboundAdmissionBySocket.delete(socket.id);
      this.inboundAdmissionBySocketEvent.delete(`${socket.id}:subscriptions`);
    });

    this.stats[socket.id] = {
      send: { messages: 0, bytes: 0 },
      recv: { messages: 0, bytes: 0 },
      egress: { messages: 0, bytes: 0 },
      subs: 0,
      connected: Date.now(),
      address: getAddress(socket, {
        strictCloudflareProxy: resolveStrictCloudflareProxy(
          this.options.strictCloudflareProxy,
        ),
      }),
      browser_id: getBrowserId(socket),
    };
    const onServerPacketCreate = (packet: any) => {
      const stats = this.stats[socket.id];
      if (stats == null) return;
      stats.egress ??= { messages: 0, bytes: 0 };
      stats.egress.messages += 1;
      const bytes = measureServerEgressPacketBytes(socket, packet);
      stats.egress.bytes += bytes;
      stats.egress_by_subject ??= {};
      addEgressBytes(
        stats.egress_by_subject,
        this.egressLabel ?? CONTROL_KEY,
        bytes,
      );
      stats.active = Date.now();
    };
    socket.conn?.on?.("packetCreate", onServerPacketCreate);
    const address = this.stats[socket.id].address
      ? `ip:${this.stats[socket.id].address}`
      : `socket:${socket.id}`;
    this.pruneAuthFailures();
    let user: any = null;
    let added = false;
    try {
      if (this.isAddressAuthBlocked(address)) {
        const rec = this.authFailuresByAddress.get(address);
        const waitMs = Math.max(
          1_000,
          (rec?.blockedUntil ?? Date.now()) - Date.now(),
        );
        const waitSec = Math.ceil(waitMs / 1000);
        throw new ConatError(
          `too many authentication failures from ${address}; ${formatRetryInAbout(waitSec)}`,
          { code: 429 },
        );
      }
      try {
        user = await this.getUser(socket);
      } catch (err) {
        // Only authentication failures count against the per-address
        // abuse window. Resource-limit denials below are legitimate
        // backpressure and must not poison auth state.
        if (err?.code !== 429 && err?.authFailure !== false) {
          this.recordAuthFailure(address);
        }
        throw err;
      }
      this.clearAuthFailures(address);
      // A broker socket gets its own connection id, kept off the user object.
      if (isBareBrokerUser(user)) {
        brokerConnectionIds.set(user, newBrokerConnectionId());
      }
      this.usage.add(user);
      added = true;
    } catch (err) {
      // getUser is supposed to throw an error if authentication fails
      // for any reason
      // Also, if the connection limit is hit they still connect, but as
      // the error user who can't do anything (hence not waste resources).
      user = { error: `${err}`, code: err.code };
    }
    this.stats[socket.id].user = user;
    const id = socket.id;
    const leaseExpiry = Number(user?.auth_lease_exp_s) * 1000;
    const leaseTimer =
      !user?.error && Number.isFinite(leaseExpiry) && leaseExpiry > 0
        ? setTimeout(
            () => {
              socket.disconnect(true);
              socket.conn?.close?.();
            },
            Math.max(0, leaseExpiry - Date.now()),
          )
        : undefined;
    leaseTimer?.unref?.();
    // API-key sockets can carry subscriptions for a long time. Reauthenticate
    // the original credential so revocation also closes existing interests.
    let apiKeyRefreshInFlight = false;
    // Reply inboxes do not identify the project that authorized a request.
    // Retain publication authority for the lifetime of an API-key connection,
    // including requests whose replies or streams outlive their initial send.
    const apiKeyPublicationSubjects = new Set<string>();
    const trackApiKeyPublication = (
      subject: string,
      respond?: (response: { error: string; code: number }) => void,
    ): boolean => {
      if (user?.auth_method !== "api_key") return true;
      if (!socket.connected) {
        respond?.({ error: "API-key connection is closed", code: 403 });
        return false;
      }
      if (
        !isValidSubjectWithoutWildcards(subject) ||
        subject.startsWith("_INBOX.")
      )
        return true;
      if (
        !apiKeyPublicationSubjects.has(subject) &&
        apiKeyPublicationSubjects.size >=
          (this.options.maxSubscriptionsPerClient ??
            MAX_SUBSCRIPTIONS_PER_CLIENT)
      ) {
        respond?.({
          error: "API-key connection authorization interest limit reached",
          code: 429,
        });
        socket.disconnect(true);
        socket.conn?.close?.();
        return false;
      }
      apiKeyPublicationSubjects.add(subject);
      return true;
    };
    const apiKeyRefreshTimer =
      !user?.error && user?.auth_method === "api_key"
        ? setInterval(async () => {
            if (!socket.connected) return;
            if (apiKeyRefreshInFlight) {
              socket.disconnect(true);
              socket.conn?.close?.();
              return;
            }
            apiKeyRefreshInFlight = true;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              const current = await Promise.race([
                (async () => {
                  const current = await this.getUser(socket, undefined, {
                    revalidation: true,
                  });
                  const interests = new Set([
                    ...(this.subscriptions[id] ?? []),
                    ...(this.rpcServiceSubjects[id] ?? []),
                  ]);
                  for (const subject of interests) {
                    if (!socket.connected) throw Error("socket disconnected");
                    // Keep the original connection's reply namespace. A fresh
                    // login principal may carry a different random namespace.
                    if (!(await this.isAllowed({ user, subject, type: "sub" })))
                      throw Error("API key subscription authority changed");
                  }
                  for (const subject of apiKeyPublicationSubjects) {
                    if (!socket.connected) throw Error("socket disconnected");
                    if (!(await this.isAllowed({ user, subject, type: "pub" })))
                      throw Error("API key request authority changed");
                  }
                  return current;
                })(),
                new Promise<never>((_, reject) => {
                  timeout = setTimeout(
                    () => reject(new Error("API key revalidation timed out")),
                    10_000,
                  );
                }),
              ]);
              if (
                current?.auth_method !== "api_key" ||
                current.account_id !== user.account_id ||
                current.key_id !== user.key_id ||
                current.scope_revision !== user.scope_revision
              ) {
                throw new Error("API key authorization changed");
              }
            } catch {
              socket.disconnect(true);
              socket.conn?.close?.();
            } finally {
              if (timeout) clearTimeout(timeout);
              apiKeyRefreshInFlight = false;
            }
          }, 15_000)
        : undefined;
    apiKeyRefreshTimer?.unref?.();
    // A paired computer (on its project's host: project-host/computers.ts)
    // can be revoked, or its project can gain a collaborator, at any time:
    // recheck it ("") and every interest it holds, and drop the socket the
    // moment any is refused, errs, or takes longer than 10 s.
    let computerRefreshInFlight = false;
    const computerRevalidationMs =
      this.options.computerRevalidationMs ?? 15_000;
    const computerRefreshTimer =
      !user?.error && typeof user?.computer_id === "string"
        ? setInterval(async () => {
            if (!socket.connected) return;
            if (computerRefreshInFlight) {
              // The previous check never finished: fail closed.
              socket.disconnect(true);
              socket.conn?.close?.();
              return;
            }
            computerRefreshInFlight = true;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                (async () => {
                  // "" is the session itself (and records it alive).
                  const interests = [
                    "",
                    ...(this.subscriptions[id] ?? []),
                    ...(this.rpcServiceSubjects[id] ?? []),
                  ];
                  for (const subject of interests) {
                    if (!socket.connected) throw Error("socket disconnected");
                    if (
                      !(await this.isAllowed({ user, subject, type: "sub" }))
                    ) {
                      throw Error("computer session ended");
                    }
                  }
                })(),
                new Promise<never>((_, reject) => {
                  timeout = setTimeout(
                    () => reject(new Error("computer revalidation timed out")),
                    Math.min(10_000, (computerRevalidationMs * 2) / 3),
                  );
                }),
              ]);
            } catch {
              socket.disconnect(true);
              socket.conn?.close?.();
            } finally {
              if (timeout) clearTimeout(timeout);
              computerRefreshInFlight = false;
            }
          }, computerRevalidationMs)
        : undefined;
    computerRefreshTimer?.unref?.();
    this.log("new connection", { id, user });
    if (this.subscriptions[id] == null) {
      this.subscriptions[id] = new Set<string>();
    }
    socket.on("disconnecting", async () => {
      if (leaseTimer) clearTimeout(leaseTimer);
      if (apiKeyRefreshTimer) clearInterval(apiKeyRefreshTimer);
      if (computerRefreshTimer) clearInterval(computerRefreshTimer);
      if (!user?.error) {
        try {
          this.options.onDisconnect?.(user);
        } catch (err) {
          this.log("onDisconnect failed", err);
        }
      }
      void this.publishBrokerTransportLoss(user);
      apiKeyPublicationSubjects.clear();
      this.log("disconnecting", { id, user });
      this.unregisterClusterInterestPeer(socket.id);
      socket.conn?.off?.("packetCreate", onServerPacketCreate);
      // Always remove from tracked sockets on teardown so auth-failed
      // connections do not linger in memory if "closed" is not emitted.
      delete this.sockets[socket.id];
      delete this.stats[socket.id];
      this.inboundAdmissionBySocket.delete(socket.id);
      this.inboundAdmissionBySocketEvent.delete(`${socket.id}:subscriptions`);
      if (added) {
        this.usage.delete(user);
      }
      const subjects = Array.from(this.subscriptions[id] ?? []);
      for (const subject of subjects) {
        await this.unsubscribe({ socket, subject });
      }
      delete this.subscriptions[id];
      const rpcSubjects = Array.from(this.rpcServiceSubjects[id] ?? []);
      for (const subject of rpcSubjects) {
        await this.unregisterRpcService({ socket, subject });
      }
      delete this.rpcServiceSubjects[id];
      for (const [requestId, pending] of this.rawRpcPending.entries()) {
        if (pending.callerSocketId === id || pending.targetSocketId === id) {
          clearTimeout(pending.timer);
          this.rawRpcPending.delete(requestId);
        }
      }
    });

    if (user?.error) {
      // Send one explicit auth-failure info packet so clients can surface the
      // reason, then immediately disconnect to avoid lingering unauthenticated
      // websocket sessions.
      try {
        socket.emit("info", { ...this.info(), user });
      } catch {
        // ignore
      }
      const forceDisconnect = () => {
        try {
          socket.disconnect(true);
        } catch {
          // ignore
        }
        // Fallback: ensure transport is torn down even if namespace disconnect
        // does not immediately close the underlying socket.
        try {
          socket.conn?.close?.();
        } catch {
          // ignore
        }
      };
      setTimeout(forceDisconnect, 25);
      return;
    }

    if (typeof (user as { computer_id?: unknown })?.computer_id === "string") {
      // A connected computer gets a default-deny event surface: it receives
      // on its own subject and publishes replies, nothing else (no cluster
      // addresses, RPC services, raw RPC or interest waits).
      socket.use((packet, next) => {
        if (COMPUTER_EVENTS.has(packet[0])) return next();
        const ack = packet[packet.length - 1];
        if (typeof ack === "function") {
          ack({ error: "not allowed for a computer", code: 403 });
        }
      });
    }
    this.registerClusterInterestHandlers({ socket, user });
    this.sendInfo(socket, user);

    socket.on("stats", (payload: any = {}) => {
      if (!this.admitInboundEvent({ socket, event: "stats" })) {
        return;
      }
      const { recv0 } = payload ?? {};
      const s = this.stats[socket.id];
      if (s == null) return;
      s.recv = recv0;
    });

    const authorizeSocketPublication = async (subject: string, respond) => {
      try {
        await this.authorizePublication({ user, subject });
        return true;
      } catch (err) {
        if (err.code === 403) {
          socket.emit("permission", {
            message: err.message,
            subject,
            type: "pub",
          });
        }
        respond({ error: `${err}`, code: err.code });
        return false;
      }
    };

    socket.on("wait-for-interest", async (payload: any = {}, respond) => {
      if (respond == null) {
        return;
      }
      if (
        !this.admitInboundEvent({
          socket,
          event: "wait-for-interest",
          respond,
        })
      ) {
        return;
      }
      const { subject, timeout = MAX_INTEREST_TIMEOUT } = payload ?? {};
      if (!isValidSubjectWithoutWildcards(subject)) {
        respond({ error: "invalid subject" });
        return;
      }
      if (!(await authorizeSocketPublication(subject, respond))) return;
      if (!trackApiKeyPublication(subject, respond)) return;
      try {
        respond(await this.waitForInterest(subject, timeout, socket.id));
      } catch (err) {
        respond({ error: `${err}` });
      }
    });

    const handlePublish = async (payload: any, respond) => {
      if (!Array.isArray(payload)) {
        respond?.({ error: "invalid publish payload", code: 400 });
        return;
      }
      const [subject, ...data] = payload;
      if (user?.auth_method === "api_key" && !socket.connected) {
        respond?.({ error: "API-key connection is closed", code: 403 });
        return;
      }
      const handlerStart = Date.now();
      const stats = this.stats[socket.id];
      // The per-socket publish queue can outlive a disconnected socket. The
      // publish must still run (the same logical client may have reconnected),
      // but its deleted connection statistics can no longer be updated.
      if (stats != null && data?.[2]) {
        // done
        stats.send.messages += 1;
      }
      if (stats != null) {
        stats.send.bytes += data[4]?.length ?? 0;
        stats.active = Date.now();
      }
      // this.log(JSON.stringify(this.stats));

      try {
        const { count, auth_ms, route_ms } = await this.publish({
          subject,
          data,
          from: user,
          retainAuthority: () => trackApiKeyPublication(subject),
        });
        respond?.({
          count,
          serverAuthMs: auth_ms,
          serverRouteMs: route_ms,
          serverHandlerMs: Date.now() - handlerStart,
        });
      } catch (err) {
        // console.log(this.id, "ERROR", err);
        if (err.code == 403) {
          socket.emit("permission", {
            message: err.message,
            subject,
            type: "pub",
          });
        }
        respond?.({ error: `${err}`, code: err.code });
      }
    };

    let publishQueue = Promise.resolve();
    socket.on("publish", (payload, respond) => {
      if (
        !this.admitInboundEvent({
          socket,
          event: "publish",
          respond,
        })
      ) {
        return;
      }
      // Publish order is part of Conat's delivery contract.  Socket.IO delivers
      // events in order, but this handler does async auth/routing work; without
      // a per-connection queue, later publishes can overtake earlier ones.
      publishQueue = publishQueue
        .catch(() => undefined)
        .then(() => handlePublish(payload, respond));
    });

    const registerRpcService = async ({ subject, queue }) => {
      try {
        await this.registerRpcService({ socket, subject, queue, user });
        this.stats[socket.id].active = Date.now();
        return { status: "added" };
      } catch (err) {
        if (err.code == 403) {
          socket.emit("permission", {
            message: err.message,
            subject,
            type: "sub",
          });
        }
        return { error: `${err}`, code: err.code };
      }
    };

    socket.on(
      "rpc-service",
      async (x: { subject; queue } | { subject; queue }[], respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: "rpc-service",
            respond,
          })
        ) {
          return;
        }
        let r;
        if (is_array(x)) {
          const v: any[] = [];
          for (const y of x) {
            v.push(await registerRpcService(y));
          }
          r = v;
        } else {
          r = await registerRpcService(x);
        }
        respond?.(r);
      },
    );

    const unregisterRpcService = ({ subject }: { subject: string }) => {
      if (!this.rpcServiceSubjects[id]?.has(subject)) {
        return;
      }
      this.unregisterRpcService({ socket, subject });
      this.stats[socket.id].active = Date.now();
    };

    socket.on(
      "rpc-service-close",
      (x: { subject: string } | { subject: string }[], respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: "rpc-service-close",
            respond,
          })
        ) {
          return;
        }
        let r;
        if (is_array(x)) {
          r = x.map(unregisterRpcService);
        } else {
          r = unregisterRpcService(x);
        }
        respond?.(r);
      },
    );

    socket.on("rpc", async (payload: any = {}, respond) => {
      const handlerStart = Date.now();
      if (respond == null) {
        return;
      }
      if (
        !this.admitInboundEvent({
          socket,
          event: "rpc",
          respond,
        })
      ) {
        return;
      }
      const {
        subject,
        encoding,
        raw,
        headers,
        timeout = MAX_INTEREST_TIMEOUT,
      } = payload ?? {};
      if (!isValidSubjectWithoutWildcards(subject)) {
        respond({ error: "invalid subject" });
        return;
      }
      const authStart = Date.now();
      if (!(await authorizeSocketPublication(subject, respond))) return;
      const authMs = Date.now() - authStart;
      if (!trackApiKeyPublication(subject, respond)) return;
      const routeStart = Date.now();
      const target = this.resolveRpcService(subject);
      const routeMs = Date.now() - routeStart;
      if (target == null) {
        respond({
          error: `rpc -- no services matching '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      const targetSocket = this.sockets[target.target];
      if (targetSocket == null) {
        respond({
          error: `rpc -- target service disconnected for '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      try {
        const response = await emitWithAckTimeoutValue(
          targetSocket,
          "rpc-request",
          {
            subject,
            pattern: target.pattern,
            encoding,
            raw,
            headers,
            caller: this.authenticatedCaller(user, subject),
          },
          Math.min(timeout, MAX_INTEREST_TIMEOUT),
        );
        respond({
          ...response,
          count: 1,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
      } catch (err) {
        respond({
          error: `${err}`,
          code: 408,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
      }
    });

    socket.on("fast-rpc", async (request: any = {}, respond) => {
      const handlerStart = Date.now();
      if (respond == null) {
        return;
      }
      if (
        !this.admitInboundEvent({
          socket,
          event: "fast-rpc",
          respond,
        })
      ) {
        return;
      }
      const {
        subject,
        payload,
        timeout = MAX_INTEREST_TIMEOUT,
      } = request ?? {};
      if (!isValidSubjectWithoutWildcards(subject)) {
        respond({ error: "invalid subject", code: 400 });
        return;
      }
      const authStart = Date.now();
      if (!(await authorizeSocketPublication(subject, respond))) return;
      const authMs = Date.now() - authStart;
      if (!trackApiKeyPublication(subject, respond)) return;
      const routeStart = Date.now();
      const target = this.resolveRpcService(subject);
      const routeMs = Date.now() - routeStart;
      if (target == null) {
        respond({
          error: `fast-rpc -- no services matching '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      const targetSocket = this.sockets[target.target];
      if (targetSocket == null) {
        respond({
          error: `fast-rpc -- target service disconnected for '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      try {
        const targetAckStart = Date.now();
        const response = await emitWithAckTimeoutValue(
          targetSocket,
          "fast-rpc-request",
          {
            subject,
            pattern: target.pattern,
            payload,
            caller: this.authenticatedCaller(user, subject),
          },
          Math.min(timeout, MAX_INTEREST_TIMEOUT),
        );
        const targetAckMs = Date.now() - targetAckStart;
        respond({
          ...response,
          count: 1,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverTargetAckMs: targetAckMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
      } catch (err) {
        respond({
          error: `${err}`,
          code: 408,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
      }
    });

    socket.on("rpc-raw", async (payload: any = {}) => {
      const {
        requestId,
        subject,
        encoding,
        raw,
        headers,
        timeout = MAX_INTEREST_TIMEOUT,
      } = payload ?? {};
      const handlerStart = Date.now();
      const respond = (response) => {
        socket.emit("rpc-raw-response", { requestId, ...response });
      };
      if (
        !this.admitInboundEvent({
          socket,
          event: "rpc-raw",
          respond,
        })
      ) {
        return;
      }
      if (!requestId) {
        respond({ error: "missing requestId", code: 400 });
        return;
      }
      if (!isValidSubjectWithoutWildcards(subject)) {
        respond({ error: "invalid subject", code: 400 });
        return;
      }
      const authStart = Date.now();
      if (!(await authorizeSocketPublication(subject, respond))) return;
      const authMs = Date.now() - authStart;
      if (!trackApiKeyPublication(subject, respond)) return;
      const routeStart = Date.now();
      const target = this.resolveRpcService(subject);
      const routeMs = Date.now() - routeStart;
      if (target == null) {
        respond({
          error: `rpc-raw -- no services matching '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      const targetSocket = this.sockets[target.target];
      if (targetSocket == null) {
        respond({
          error: `rpc-raw -- target service disconnected for '${subject}'`,
          code: 503,
          serverAuthMs: authMs,
          serverRouteMs: routeMs,
          serverHandlerMs: Date.now() - handlerStart,
        });
        return;
      }
      const serverRequestId = `${socket.id}:${requestId}`;
      const timer = setTimeout(
        () => {
          const pending = this.rawRpcPending.get(serverRequestId);
          if (pending == null) {
            return;
          }
          this.rawRpcPending.delete(serverRequestId);
          this.sockets[pending.callerSocketId]?.emit("rpc-raw-response", {
            requestId: pending.clientRequestId,
            error: `timeout waiting for raw RPC service response to '${subject}'`,
            code: 408,
            serverAuthMs: pending.authMs,
            serverRouteMs: pending.routeMs,
            serverHandlerMs: Date.now() - pending.handlerStart,
          });
        },
        Math.min(timeout, MAX_INTEREST_TIMEOUT),
      );
      timer.unref?.();
      this.rawRpcPending.set(serverRequestId, {
        callerSocketId: socket.id,
        targetSocketId: target.target,
        clientRequestId: requestId,
        timer,
        handlerStart,
        authMs,
        routeMs,
      });
      targetSocket.emit("rpc-raw-request", {
        requestId: serverRequestId,
        subject,
        pattern: target.pattern,
        encoding,
        raw,
        headers,
        caller: this.authenticatedCaller(user, subject),
      });
    });

    socket.on("rpc-raw-response", (response) => {
      if (!this.admitInboundEvent({ socket, event: "rpc-raw-response" })) {
        return;
      }
      const serverRequestId = response?.requestId;
      const pending = this.rawRpcPending.get(serverRequestId);
      if (pending == null || pending.targetSocketId !== socket.id) {
        return;
      }
      clearTimeout(pending.timer);
      this.rawRpcPending.delete(serverRequestId);
      this.sockets[pending.callerSocketId]?.emit("rpc-raw-response", {
        ...response,
        requestId: pending.clientRequestId,
        count: 1,
        serverAuthMs: pending.authMs,
        serverRouteMs: pending.routeMs,
        serverHandlerMs: Date.now() - pending.handlerStart,
      });
    });

    const subscribe = async ({ subject, queue }) => {
      try {
        if (this.subscriptions[id].has(subject)) {
          return { status: "already-added" };
        }
        await this.subscribe({ socket, subject, queue, user });
        this.subscriptions[id].add(subject);
        this.stats[socket.id].subs += 1;
        this.stats[socket.id].active = Date.now();
        return { status: "added" };
      } catch (err) {
        if (err.code == 403) {
          socket.emit("permission", {
            message: err.message,
            subject,
            type: "sub",
          });
        }
        return { error: `${err}`, code: err.code };
      }
    };

    socket.on(
      "subscribe",
      async (x: { subject; queue } | { subject; queue }[], respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: "subscribe",
            respond,
          })
        ) {
          return;
        }
        let r;
        if (is_array(x)) {
          const v: any[] = [];
          for (const y of x) {
            v.push(await subscribe(y));
          }
          r = v;
        } else {
          r = await subscribe(x);
        }
        respond?.(r);
      },
    );

    socket.on("subscriptions", (_, respond) => {
      if (respond == null) {
        return;
      }
      if (
        !this.admitInboundEvent({
          socket,
          event: "subscriptions",
          respond,
        })
      ) {
        return;
      }
      respond(Array.from(this.subscriptions[id]));
    });

    const unsubscribe = ({ subject }: { subject: string }) => {
      if (!this.subscriptions[id].has(subject)) {
        return;
      }
      this.unsubscribe({ socket, subject });
      this.subscriptions[id].delete(subject);
      this.stats[socket.id].subs -= 1;
      this.stats[socket.id].active = Date.now();
    };

    socket.on(
      "unsubscribe",
      (x: { subject: string } | { subject: string }[], respond) => {
        if (
          !this.admitInboundEvent({
            socket,
            event: "unsubscribe",
            respond,
          })
        ) {
          return;
        }
        let r;
        if (is_array(x)) {
          r = x.map(unsubscribe);
        } else {
          r = unsubscribe(x);
        }
        respond?.(r);
      },
    );

    socket.on("cluster", (respond) => {
      if (
        !this.admitInboundEvent({
          socket,
          event: "cluster",
          respond,
        })
      ) {
        return;
      }
      respond?.(this.clusterAddresses(this.clusterName));
    });
  };

  sendInfo = async (socket, user) => {
    // we send info with an ack because I think sometimes the initial "info"
    // message gets dropped, leaving a broken hanging connection that never
    // does anything (until the user explicitly refreshes their browser).
    // I did see what is probably this in production frequently.
    try {
      await until(
        async () => {
          if (!socket.conn?.readyState.startsWith("o")) {
            // logger.debug(`failed to send "info" message to ${socket.id}`);
            // readyState not defined or not opened or opening, so connection must
            // have been closed before success.
            return true;
          }
          try {
            await emitWithAckTimeoutUnref(
              socket,
              "info",
              { ...this.info(), user },
              7500,
            );
            return true;
          } catch (err) {
            // logger.debug(`error sending "info" message to ${socket.id}`, err);
            return false;
          }
        },
        { min: 5000, max: 30000, timeout: 120_000, unrefTimer: true },
      );
    } catch {
      // never ack'd "info" after a few minutes -- could just be an old client,
      // so don't do anything at this point.
    }
  };

  address = () => getServerAddress(this.options);

  // create new client in the same process connected to this server.
  // This is especially useful for unit testing and is not cached
  // by default (i.e., multiple calls return distinct clients).
  client = (options?: ClientOptions): Client => {
    const address = this.address();
    this.log("client: connecting to - ", { address });
    return connect({
      address,
      noCache: true,
      ...options,
    });
  };

  private initCluster = async () => {
    if (!this.cluster) {
      return;
    }
    if (!this.id) {
      throw Error("if cluster is enabled, then the id must be set");
    }
    if (!this.clusterName) {
      throw Error("if cluster is enabled, then the clusterName must be set");
    }
    if (!this.noAuth && !this.options.clusterLinkPassword) {
      throw Error("authenticated cluster must have clusterLinkPassword set");
    }

    this.log("enabling cluster support", {
      id: this.id,
      clusterName: this.clusterName,
    });
    this.initAutoscan();
    await this.initClusterNodes();
    this.log("cluster successfully initialized");
  };

  private initClusterNodes = async () => {
    const localClusterSize = this.options.localClusterSize ?? 1;
    if (localClusterSize < 2) {
      return;
    }
    // spawn additional servers as separate processes to form a cluster
    const port = this.options.port;
    if (!port) {
      throw Error("bug -- port must be set");
    }
    const f = async (i: number) => {
      const opts = {
        path: this.options.path,
        ssl: this.options.ssl,
        systemAccountPassword: this.options.systemAccountPassword,
        clusterLinkPassword: this.options.clusterLinkPassword,
        clusterName: this.options.clusterName,
        autoscanInterval: this.options.autoscanInterval,
        longAutoscanInterval: this.options.longAutoscanInterval,
        forgetClusterNodeInterval: this.options.forgetClusterNodeInterval,
        port: port + i,
        id: `${this.options.id}-${i}`,
      };
      await forkedConatServer(opts);
      await this.join(getServerAddress(opts));
    };
    const v: any[] = [];
    for (let i = 1; i < localClusterSize; i++) {
      v.push(f(i));
    }
    await Promise.all(v);
  };

  private initAutoscan = async () => {
    if (!this.options.autoscanInterval) {
      this.log("Cluster autoscan is DISABLED.");
      return;
    }
    this.log(`Cluster autoscan interval ${this.options.autoscanInterval}ms`);
    let lastCount = 1;
    while (!this.isClosed()) {
      let x;
      try {
        x = await this.scan();
        if (this.isClosed()) return;
      } catch (err) {
        // this should never happen unless there is a serious bug (?).
        this.log(`WARNING/BUG?: serious problem scanning -- ${err}`);
        throw err;
        await delay(this.options.longAutoscanInterval);
        continue;
      }
      if (x.errors.length > 0) {
        this.log(`WARNING: errors while scanning cluster`, x.errors);
      }
      if (x.count > 0 || lastCount > 0) {
        this.log(
          `cluster scan added ${x.count} links -- will scan again in ${this.options.autoscanInterval}`,
        );
        await unrefDelay(
          this.options.autoscanInterval ?? DEFAULT_AUTOSCAN_INTERVAL,
        );
      } else {
        this.log(
          `cluster scan found no new links -- waiting ${this.options.longAutoscanInterval}ms before next scan`,
        );
        await unrefDelay(
          this.options.longAutoscanInterval ?? DEFAULT_LONG_AUTOSCAN_INTERVAL,
        );
      }
      lastCount = x.count;
    }
  };

  private scanSoon = throttle(
    async () => {
      if (this.isClosed() || !this.options.autoscanInterval) {
        return;
      }
      let x;
      try {
        x = await this.scan();
      } catch (err) {
        this.log(
          `WARNING/BUG?: scanSoon -- serious problem scanning -- ${err}`,
        );
        return;
      }
      if (x.errors.length > 0) {
        this.log(
          `WARNING: scanSoon -- errors while scanning cluster`,
          x.errors,
        );
      }
    },

    10_000,
    {
      leading: true,
      trailing: true,
    },
  );

  // Join this node to the cluster that contains a node with the given address.
  // - the address obviously must be reachable over the network
  // - the clusterLinkPassword of this node and the one with the given
  //   address must be the same.
  join = reuseInFlight(
    async (
      address: string,
      { timeout }: { timeout?: number } = {},
    ): Promise<ClusterLink> => {
      if (!this.noAuth && !this.options.clusterLinkPassword) {
        throw Error("authenticated cluster must have clusterLinkPassword set");
      }
      logger.debug("join: connecting to ", address);
      const link0 = this.clusterLinksByAddress[address];
      if (link0 != null) {
        logger.debug("join: already connected to ", address);
        return link0;
      }
      try {
        const link = await clusterLink(
          address,
          this.options.clusterLinkPassword,
          timeout,
          this.id,
        );
        const { clusterName, id } = link;
        if (this.clusterLinks[clusterName] == null) {
          this.clusterLinks[clusterName] = {};
        }
        this.clusterLinks[clusterName][id] = link;
        this.clusterLinksByAddress[address] = link;
        this.scanSoon();
        logger.debug("join: successfully created new connection to ", address);
        return link;
      } catch (err) {
        logger.debug(
          "join: FAILED creating a new connection to ",
          address,
          err,
        );
        throw err;
      }
    },
  );

  unjoin = ({
    id,
    clusterName,
    address,
  }: {
    clusterName?: string;
    id?: string;
    address?: string;
  }) => {
    if (!clusterName && !id && !address) {
      throw Error(
        "at least one of clusterName, id or address must be specified",
      );
    }
    let link;
    if (address) {
      link = this.clusterLinksByAddress[address];
    } else {
      if (!id) {
        throw Error("if address is not given then id must be given");
      }
      const cluster = clusterName ?? this.clusterName;
      if (!cluster) {
        throw "clusterName must be set";
      }
      link = this.clusterLinks[cluster]?.[id];
    }
    if (link === undefined) {
      // already gone
      return;
    }

    link.close();
    delete this.clusterLinks[link.clusterName][link.id];
    delete this.clusterLinksByAddress[link.address];
    if (Object.keys(this.clusterLinks[link.clusterName]).length == 0) {
      delete this.clusterLinks[link.clusterName];
    }
  };

  private initSystemService = async () => {
    if (!this.options.systemAccountPassword) {
      throw Error("system service requires system account");
    }
    this.log("starting service listening on sys...");
    const client = this.client({
      extraHeaders: { Cookie: `sys=${this.options.systemAccountPassword}` },
    });

    const stats = async () => {
      return { [this.id]: this.getStatsSnapshot() };
    };
    const usage = async () => {
      return { [this.id]: this.usage.stats() };
    };
    // user has to explicitly refresh their browser after
    // being disconnected this way:
    const disconnect = async (ids: string | string[]) => {
      this.disconnectSockets(ids);
    };

    const subject = sysApiSubject({ clusterName: this.clusterName });
    // services that ALL servers answer, i.e., a single request gets
    // answers from all members of the cluster.
    await client.service<SysConatServer>(
      subject,
      {
        stats,
        usage,
        disconnect,
        join: () => {
          throw Error("wrong service");
        },
        unjoin: () => {
          throw Error("wrong service");
        },
        clusterTopology: () => {
          throw Error("wrong service");
        },
        clusterAddresses: () => {
          throw Error("wrong service");
        },
        interestSnapshot: () => {
          throw Error("wrong service");
        },
      },
      { queue: `${this.clusterName}-${this.id}` },
    );
    this.log(`successfully started ${subject} service`);

    const subject2 = sysApiSubject({
      clusterName: this.clusterName,
      id: this.id,
    });

    await client.service<SysConatServer>(subject2, {
      stats,
      usage,
      // user has to explicitly refresh there browser after
      // being disconnected this way
      disconnect,
      join: async (address: string) => {
        await this.join(address);
      },
      unjoin: async (opts: { clusterName?: string; id: string }) => {
        await this.unjoin(opts);
      },

      clusterTopology: async (): Promise<{
        // map from id to address
        [clusterName: string]: { [id: string]: string };
      }> => this.clusterTopology(),

      // addresses of all nodes in the (super-)cluster
      clusterAddresses: async (clusterName?: string): Promise<string[]> =>
        this.clusterAddresses(clusterName),

      interestSnapshot: async () =>
        serializeInterest(this.interest, this.interestVersion),
    });
    this.log(`successfully started ${subject2} service`);
  };

  clusterAddresses = (clusterName?: string) => {
    const v: string[] = [];
    if (!clusterName) {
      v.push(this.address());
      for (const addr in this.clusterLinksByAddress) {
        const link = this.clusterLinksByAddress[addr];
        if (link.isConnected()) {
          v.push(addr);
        }
      }
      return v;
    }
    if (clusterName == this.clusterName) {
      v.push(this.address());
    }
    for (const address in this.clusterLinksByAddress) {
      if (
        this.clusterLinksByAddress[address].isConnected() &&
        this.clusterLinksByAddress[address].clusterName == clusterName
      ) {
        v.push(address);
      }
    }
    return v;
  };

  clusterTopology = (): {
    // map from id to address
    [clusterName: string]: { [id: string]: string };
  } => {
    if (!this.clusterName || !this.id) {
      throw Error("not in cluster mode");
    }
    const addresses: { [clusterName: string]: { [id: string]: string } } = {};
    for (const clusterName in this.clusterLinks) {
      addresses[clusterName] = {};
      const C = this.clusterLinks[clusterName];
      for (const id in C) {
        addresses[clusterName][id] = C[id].address;
      }
    }
    if (addresses[this.clusterName] == null) {
      addresses[this.clusterName] = {};
    }
    addresses[this.clusterName][this.id] = this.address();
    return addresses;
  };

  // scan via any nodes we're connected to for other known nodes in the cluster
  // that we're NOT connected to.  If every node does this periodically (and the
  // cluster isn't constantly changing, then each component of the digraph
  // will eventually be a complete graph.  In particular, this function returns
  // the number of links created (count), so if it returns 0 when called on all nodes, then
  // we're done until new nodes are added.
  scan = reuseInFlight(async (): Promise<{ count: number; errors: any[] }> => {
    if (this.isClosed()) {
      return { count: 0, errors: [] };
    }
    const knownByUs = new Set(this.clusterAddresses(this.clusterName));
    const unknownToUs = new Set<string>([]);
    const errors: { err: any; desc: string }[] = [];

    // in parallel, we use the sys api to call all nodes we know about
    // and ask them "heh, what nodes in this cluster do *YOU* know about"?
    // if any come back that we don't know about, we add them to unknownToUs.
    let count = 0;

    const f = async (client) => {
      // Guard against race condition: client may be closed during scan
      const address = client?.options?.address;
      if (!address) {
        return;
      }
      try {
        const sys = sysApi(client);
        const knownByRemoteNode = new Set(
          await sys.clusterAddresses(this.clusterName),
        );
        if (this.isClosed()) return;
        logger.debug(
          "scan: remote",
          address,
          "knows about ",
          knownByRemoteNode,
        );
        for (const addr of knownByRemoteNode) {
          if (!knownByUs.has(addr)) {
            unknownToUs.add(addr);
          }
        }
        if (!knownByRemoteNode.has(this.address())) {
          // we know about them, but they don't know about us, so ask them to link to us.
          logger.debug("scan: asking remote ", address, " to link to us");
          await sys.join(this.address());
          if (this.isClosed()) return;
          count += 1;
        }
      } catch (err) {
        errors.push({
          err,
          desc: `requesting remote ${address} join us`,
        });
      }
    };

    if (!this.clusterName) {
      throw Error("if cluster is enabled, then the clusterName must be set");
    }

    await Promise.all(
      Object.values(this.clusterLinks[this.clusterName] ?? {})
        .filter((link) => {
          if (link.isConnected()) {
            return true;
          } else {
            if (
              link.howLongDisconnected() >=
              (this.options.forgetClusterNodeInterval ??
                DEFAULT_FORGET_CLUSTER_NODE_INTERVAL)
            ) {
              // forget about this link
              this.unjoin(link);
            }
          }
        })
        .map((link) => f(link.client)),
    );
    if (unknownToUs.size == 0 || this.isClosed()) {
      return { count, errors };
    }

    // Now (in parallel), join with all unknownToUs nodes.
    const g = async (address: string) => {
      try {
        await this.join(address);
        count += 1;
      } catch (err) {
        errors.push({ err, desc: `joining to ${address}` });
      }
    };
    const v = Array.from(unknownToUs).map(g);

    await Promise.all(v);

    return { count, errors };
  });

  private waitForInterest = async (
    subject: string,
    timeout: number,
    socketId: string,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (!this.cluster) {
      // not a cluster
      return await this.waitForInterestOnThisNode(
        subject,
        timeout,
        socketId,
        signal,
      );
    }
    // check if there is already  known interest
    const links = this.superclusterLinks();
    for (const link of links) {
      if (link.hasInterest(subject)) {
        return true;
      }
    }

    // wait for interest in any node on any cluster
    return await this.waitForInterestInLinks(
      subject,
      timeout,
      socketId,
      signal,
      links,
    );
  };

  private superclusterLinks = (): ClusterLink[] => {
    let links: ClusterLink[] = [];
    for (const clusterName in this.clusterLinks) {
      links = links.concat(Object.values(this.clusterLinks[clusterName]));
    }
    return links;
  };

  private waitForInterestInLinks = async (
    subject,
    timeout,
    socketId,
    signal,
    links: ClusterLink[],
  ): Promise<boolean> => {
    const v: any[] = [];
    // we use AbortController etc below so we can cancel waiting once
    // we get any interest.
    const nothrow = async (f) => {
      try {
        return await f;
      } catch {}
      return false;
    };
    const controller = new AbortController();
    const signal2 = controller.signal;
    v.push(
      nothrow(
        this.waitForInterestOnThisNode(subject, timeout, socketId, signal2),
      ),
    );
    for (const link of links) {
      v.push(nothrow(link.waitForInterest(subject, timeout, signal2)));
    }
    if (!timeout) {
      // with timeout=0 they all immediately answer (so no need to worry about abort/promise)
      const w = await Promise.all(v);
      for (const x of w) {
        if (x) {
          return true;
        }
      }
      return false;
    }

    const handleAbort = () => controller.abort();
    signal?.addEventListener("abort", handleAbort, { once: true });
    try {
      // A negative answer from one cluster link says nothing about the other
      // links. Only return false once every candidate has answered false.
      return await waitForAnyTrue(v);
    } finally {
      signal?.removeEventListener("abort", handleAbort);
      controller.abort();
    }
  };

  private waitForInterestOnThisNode = async (
    subject: string,
    timeout: number,
    socketId: string,
    signal?: AbortSignal,
  ) => {
    const matches = this.interest.matches(subject);
    if (matches.length > 0 || !timeout) {
      // NOTE: we never return the actual matches, since this is a
      // potential security vulnerability.
      // it could make it very easy to figure out private inboxes, etc.
      return matches.length > 0;
    }
    if (timeout > MAX_INTEREST_TIMEOUT) {
      timeout = MAX_INTEREST_TIMEOUT;
    }
    const start = Date.now();
    while (!this.isClosed() && this.sockets[socketId] && !signal?.aborted) {
      if (Date.now() - start >= timeout) {
        throw Error("timeout");
      }
      try {
        // Recheck periodically so a change that lands between hasMatch() and
        // waitForChange() cannot make this waiter sleep until an unrelated
        // future interest update.
        await this.interest.waitForChange(1000);
      } catch {
        continue;
      }
      if (this.isClosed() || !this.sockets[socketId] || signal?.aborted) {
        return false;
      }
      const hasMatch = this.interest.hasMatch(subject);
      if (hasMatch) {
        return true;
      }
    }
    return false;
  };

  hash = (): { interest: number } => {
    return {
      interest: hashInterest(this.interest),
    };
  };
}

function socketSubjectRoom({ socket, subject }) {
  return JSON.stringify({ id: socket.id, subject });
}

/**
 * Cluster delivery targets as a peer server sends them: a list of
 * {pattern, target} where target is exactly the subscription room for that
 * pattern ({id, subject: pattern}) and the published subject matches it.
 * There is no count limit: only cluster links and hubs may send targets, a
 * legitimate list can be large (one hub may hold MAX_SUBSCRIPTIONS_PER_HUB
 * subscriptions), and the socket payload limit already bounds the frame.
 */
export function validClusterDeliveryTargets(
  subject: string,
  targets: unknown,
): boolean {
  if (!Array.isArray(targets)) {
    return false;
  }
  for (const t of targets) {
    if (t == null || typeof t !== "object") return false;
    const { pattern, target } = t as { pattern?: unknown; target?: unknown };
    if (typeof pattern !== "string" || typeof target !== "string") {
      return false;
    }
    let room: any;
    try {
      room = JSON.parse(target);
    } catch {
      return false;
    }
    if (
      room == null ||
      typeof room !== "object" ||
      Object.keys(room).length !== 2 ||
      typeof room.id !== "string" ||
      room.subject !== pattern ||
      !isValidSubject(pattern) ||
      !matchesPattern(pattern, subject)
    ) {
      return false;
    }
  }
  return true;
}

export function randomChoice<T>(v: Set<T>): T {
  if (v.size == 0) {
    throw Error("v must have size at least 1");
  }
  let index = Math.floor(Math.random() * v.size);
  for (const x of v) {
    if (index == 0) {
      return x;
    }
    index--;
  }
  throw Error("bug: failed to select from nonempty set");
}

function normalizeIp(value?: string): string | undefined {
  if (!value) return undefined;
  let v = value.trim();
  if (!v) return undefined;
  if (v.startsWith("[") && v.endsWith("]")) {
    v = v.slice(1, -1);
  }
  if (v.startsWith('"') && v.endsWith('"')) {
    v = v.slice(1, -1);
  }
  if (v.startsWith("::ffff:")) {
    v = v.slice("::ffff:".length);
  }
  const zoneIndex = v.indexOf("%");
  if (zoneIndex >= 0) {
    v = v.slice(0, zoneIndex);
  }
  return v;
}

function isTrustedLocalProxyPeer(addr?: string): boolean {
  const ip = normalizeIp(addr);
  return ip === "127.0.0.1" || ip === "::1";
}

function parseForwardedForHeader(header: string): string | undefined {
  for (const directive of header.split(",")[0].split(";")) {
    const trimmed = directive.trim();
    if (trimmed.startsWith("for=")) {
      return normalizeIp(trimmed.substring(4));
    }
  }
  return undefined;
}

function getBrowserId(socket): string | undefined {
  const value = `${socket?.handshake?.auth?.browser_id ?? ""}`.trim();
  if (!value) return;
  // Keep intentionally strict; browser_id is expected to be a short random token.
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(value)) return;
  return value;
}

function resolveStrictCloudflareProxy(
  value: boolean | (() => boolean) | undefined,
): boolean {
  if (typeof value === "function") {
    try {
      return !!value();
    } catch {
      return false;
    }
  }
  return !!value;
}

// See https://socket.io/how-to/get-the-ip-address-of-the-client
//
// SECURITY CONTEXT:
// The returned address feeds abuse controls (e.g. auth failure throttling/
// temporary bans) and operational observability. In strict mode, we only
// honor forwarded headers when the immediate peer is trusted (loopback
// cloudflared/local proxy); otherwise we must use the direct peer address.
export function getAddress(
  socket,
  { strictCloudflareProxy = false }: { strictCloudflareProxy?: boolean } = {},
) {
  const peer =
    normalizeIp(socket.handshake.address) ?? socket.handshake.address;
  const headers = socket.handshake.headers ?? {};
  const trustForwarded =
    !strictCloudflareProxy || isTrustedLocalProxyPeer(peer);

  if (trustForwarded) {
    for (const other of ["cf-connecting-ip", "fastly-client-ip"]) {
      const addr = normalizeIp(headers[other]);
      if (addr) {
        return addr;
      }
    }

    const xff = normalizeIp(headers["x-forwarded-for"]?.split(",")?.[0]);
    if (xff) {
      return xff;
    }

    const forwarded = headers["forwarded"];
    if (typeof forwarded === "string") {
      const addr = parseForwardedForHeader(forwarded);
      if (addr) {
        return addr;
      }
    }
  }

  return peer;
}

export function updateInterest(update: InterestUpdate, interest: Interest) {
  const { op, subject, queue, room } = update;
  const groups = interest.get(subject);
  if (op == "add") {
    if (typeof queue != "string") {
      throw Error("queue must not be null for add");
    }
    if (groups === undefined) {
      interest.set(subject, { [queue]: new Set([room]) });
    } else if (groups[queue] == null) {
      groups[queue] = new Set([room]);
    } else {
      groups[queue].add(room);
    }
  } else if (op == "delete") {
    if (groups != null) {
      let nonempty = false;
      for (const queue in groups) {
        groups[queue].delete(room);
        if (groups[queue].size == 0) {
          delete groups[queue];
        } else {
          nonempty = true;
        }
      }
      if (!nonempty) {
        // no interest anymore
        interest.delete(subject);
      }
    }
  } else {
    throw Error(`invalid op ${op}`);
  }
}

function getServerAddress(options: Options) {
  const port = options.port;
  const path = options.path?.slice(0, -"/conat".length) ?? "";
  return `http${options.ssl || port == 443 ? "s" : ""}://${
    options.clusterIpAddress ?? "localhost"
  }:${port}${path}`;
}

/*
Without this, if an admin subscribed to '>' then suddenly all the algorithms
for responding to messages, sockets, etc., based on "waiting for interest"
would start failing.  The following is a hack to allow subscribing to '>'.
Really we need something more general for other admin "wire taps", but
this will have to do for now.
*/
function isSilentPattern(pattern: string): boolean {
  return pattern == ">";
}

export const __test__ = {
  measureServerEgressPacketBytes,
};

/*
const watching = new Set(["xyz"]);
let last = Date.now();
function watch(action, { subject, data, id, from }) {
  for (const x of watching) {
    if (subject.includes(x)) {
      console.log(Date.now() - last, new Date(), action, id, {
        subject,
        data,
        from,
      });
      last = Date.now();
      if (data[5]?.["CN-Reply"]) {
        watching.add(data[5]["CN-Reply"]);
      }
    }
  }
}
function trace(subject, ...args) {
  for (const x of watching) {
    if (subject.includes(x)) {
      console.log(Date.now() - last, new Date(), subject, ...args);
      last = Date.now();
    }
  }
}
*/

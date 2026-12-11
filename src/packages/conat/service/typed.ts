import {
  callConatService,
  createConatService,
  serviceSubject,
  type ConatService,
} from "./service";
import type { Options, ServiceCall } from "./service";
import { until } from "@cocalc/util/async-utils";
import { randomId } from "@cocalc/conat/names";
import { DataEncoding, decode, encode } from "../core/codec";
import type { AuthenticatedCaller } from "../core/client";
import {
  recordServiceAdmissionDenial,
  recordServiceAdmissionNearLimit,
} from "@cocalc/conat/admission/denials";
import {
  getServiceAdmissionLimit,
  serviceAdmissionLimitEnvName,
} from "@cocalc/conat/admission/limits";
export type { ConatService };

type ServiceTransport = "fast-rpc" | "request";

interface TypedServiceCall extends Omit<ServiceCall, "mesg"> {
  mesg: { name: string; args: any[] };
  transport?: ServiceTransport;
}

type TypedServiceOptions = Omit<TypedServiceCall, "mesg">;

const FAST_RPC_PING = "__conat_ping";
const TYPED_SERVICE_ENCODING = DataEncoding.MsgPack;
// Fast RPC rides on a single socket.io ack packet, so it must stay well under
// the conat payload ceiling. Typed services treat this as a bounded hot path
// and fall back to legacy request transport whenever either side would exceed
// this budget.
export const MAX_FAST_RPC_TYPED_SERVICE_BYTES = 4 * 1024 * 1024;

function assertAuthenticatedSourceBayClaims(
  value: unknown,
  caller?: AuthenticatedCaller,
  seen = new Set<unknown>(),
): void {
  if (!caller || value == null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertAuthenticatedSourceBayClaims(item, caller, seen);
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === "source_bay_id" && item !== caller.bay_id) {
      throw Error(
        `source_bay_id must match authenticated bay '${caller.bay_id}'`,
      );
    }
    assertAuthenticatedSourceBayClaims(item, caller, seen);
  }
}

function serviceTransport(options: { transport?: ServiceTransport }) {
  return (
    options.transport ??
    (process.env.COCALC_CONAT_SERVICE_TRANSPORT == "request"
      ? "request"
      : "fast-rpc")
  );
}

async function callTypedConatService({
  transport,
  ...options
}: TypedServiceCall): Promise<any> {
  if (serviceTransport({ transport }) == "request") {
    return await callConatService(options);
  }
  if (typeof options.client.fastRpcRequest != "function") {
    return await callConatService(options);
  }
  const raw = encode({ encoding: TYPED_SERVICE_ENCODING, mesg: options.mesg });
  if (raw.length > MAX_FAST_RPC_TYPED_SERVICE_BYTES) {
    return await callConatService(options);
  }
  let response;
  try {
    response = await options.client.fastRpcRequest(
      serviceSubject(options),
      { raw },
      { timeout: options.timeout },
    );
  } catch (err) {
    const message = `${err}`;
    if (
      (err as any)?.code == 413 ||
      message.includes("disconnected") ||
      message.includes("no services matching")
    ) {
      return await callConatService(options);
    }
    throw err;
  }
  if (
    response?.error &&
    (response.code == 413 || `${response.error}`.includes("too large"))
  ) {
    return await callConatService(options);
  }
  if (response?.raw == null) {
    throw Error("fast-rpc typed service response is missing raw payload");
  }
  return decode({ encoding: TYPED_SERVICE_ENCODING, data: response?.raw });
}

function requireFastRpcSizedRaw(mesg: any): Uint8Array {
  const raw = encode({ encoding: TYPED_SERVICE_ENCODING, mesg });
  if (raw.length > MAX_FAST_RPC_TYPED_SERVICE_BYTES) {
    const err = new Error(
      `typed service response too large for fast-rpc (${raw.length} bytes)`,
    );
    (err as any).code = 413;
    throw err;
  }
  return raw;
}

export interface Extra {
  ping: (opts?: { maxWait?: number }) => Promise<void>;
  waitFor: (opts?: { maxWait?: number }) => Promise<void>;
}

export interface ServiceApi {
  conat: Extra;
}

export function createServiceClient<Api>(options: TypedServiceOptions) {
  return new Proxy(
    {},
    {
      get: (_, prop) => {
        if (typeof prop !== "string") {
          return undefined;
        }
        // Service clients are ordinary RPC proxies, not Promises/thenables.
        // Returning a synthetic method for "then" makes async wrappers that
        // return a service client accidentally trigger a remote "then" call
        // during Promise resolution.
        if (prop == "then" || prop == "catch" || prop == "finally") {
          return undefined;
        }
        if (prop == "conat") {
          return {
            ping: async (opts: { maxWait?: number } = {}) =>
              await pingTypedConatService({ options, ...opts }),
            waitFor: async (opts: { maxWait?: number } = {}) =>
              await waitForTypedConatService({ options, ...opts }),
          };
        }
        return async (...args) => {
          try {
            return await callTypedConatService({
              ...options,
              mesg: { name: prop, args },
            });
          } catch (err) {
            if (err instanceof Error) {
              err.message = `calling remote function '${prop}': ${err.message}`;
              throw err;
            }
            throw Error(`calling remote function '${prop}': ${err}`);
          }
        };
      },
    },
  ) as Api & ServiceApi;
}

export function createServiceHandler<Api>({
  impl,
  bindArgs,
  ...options
}: Omit<Options, "handler"> & {
  impl: Api;
  transport?: ServiceTransport;
  // Called with every request's method name, arguments and the server's
  // authenticated caller before the method runs: returns the arguments to use
  // (e.g. the caller's own id in place of one in the request), or throws.
  bindArgs?: (name: string, args: any[], caller?: AuthenticatedCaller) => any[];
}): ConatService {
  const bound = (name: string, args: any[], caller?: AuthenticatedCaller) =>
    bindArgs ? bindArgs(name, args, caller) : args;
  if (serviceTransport(options) == "request") {
    return createConatService({
      ...options,
      handler: async (mesg, context) => {
        assertAuthenticatedSourceBayClaims(mesg.args, context?.caller);
        return await impl[mesg.name](
          ...bound(mesg.name, mesg.args, context?.caller),
        );
      },
    });
  }
  const subject = serviceSubject(options);
  let closed = false;
  let handle: { close: () => void; stop: () => void } | undefined;
  let activeFastRpcHandlers = 0;
  const maxFastRpcHandlers = () =>
    options.maxParallelHandlers ??
    getServiceAdmissionLimit("conat_service_max_parallel_active");
  const runFastRpcHandler = async (
    { raw }: { raw: Uint8Array },
    context?: { caller?: AuthenticatedCaller },
  ) => {
    const maximum = maxFastRpcHandlers();
    if (activeFastRpcHandlers >= maximum) {
      recordServiceAdmissionDenial({
        surface: "conat-typed-service",
        source: "fast-rpc-handler",
        limit: serviceAdmissionLimitEnvName(
          "conat_service_max_parallel_active",
        ),
        current: activeFastRpcHandlers,
        maximum,
        reason: `typed service '${options.service}' is busy`,
        subject,
        project_id: options.project_id,
        account_id: options.account_id,
        key: options.service,
      });
      const err = new Error(`typed service '${options.service}' is busy`);
      (err as any).code = 503;
      throw err;
    }
    recordServiceAdmissionNearLimit({
      surface: "conat-typed-service",
      source: "fast-rpc-handler",
      limit: serviceAdmissionLimitEnvName("conat_service_max_parallel_active"),
      current: activeFastRpcHandlers + 1,
      maximum,
      reason: `typed service '${options.service}' is near capacity`,
      subject,
      project_id: options.project_id,
      account_id: options.account_id,
      key: options.service,
    });
    activeFastRpcHandlers += 1;
    try {
      const mesg = decode({ encoding: TYPED_SERVICE_ENCODING, data: raw });
      if (mesg?.name == FAST_RPC_PING) {
        return {
          raw: requireFastRpcSizedRaw("pong"),
        };
      }
      const name = mesg?.name;
      const args = mesg?.args ?? [];
      if (typeof name != "string" || typeof impl[name] != "function") {
        throw Error(`unknown service method '${String(name)}'`);
      }
      assertAuthenticatedSourceBayClaims(args, context?.caller);
      const boundArgs = bound(name, args, context?.caller);
      return {
        raw: requireFastRpcSizedRaw(await impl[name](...boundArgs)),
      };
    } finally {
      activeFastRpcHandlers -= 1;
    }
  };
  void (async () => {
    handle = await options.client.fastRpcService(subject, runFastRpcHandler, {
      queue: options.all ? randomId() : "0",
    });
    if (closed) {
      handle.close();
    }
  })();
  const legacyService = createConatService({
    ...options,
    handler: async (mesg, context) => {
      assertAuthenticatedSourceBayClaims(mesg.args, context?.caller);
      return await impl[mesg.name](
        ...bound(mesg.name, mesg.args, context?.caller),
      );
    },
  });

  return {
    subject,
    name: options.service,
    close: () => {
      closed = true;
      handle?.close();
      legacyService.close();
    },
    stop: () => {
      closed = true;
      handle?.stop();
      legacyService.close();
    },
  } as unknown as ConatService;
}

async function pingTypedConatService({
  options,
  maxWait = 3000,
}: {
  options: TypedServiceOptions;
  maxWait?: number;
}): Promise<string[]> {
  if (serviceTransport(options) == "request") {
    const pong = await callConatService({
      ...options,
      mesg: "ping",
      timeout: Math.max(3000, maxWait),
      noRetry: true,
    });
    return [pong];
  }
  const pong = await callTypedConatService({
    ...options,
    mesg: { name: FAST_RPC_PING, args: [] },
    timeout: Math.max(3000, maxWait),
  });
  return [pong];
}

async function waitForTypedConatService({
  options,
  maxWait = 60000,
}: {
  options: TypedServiceOptions;
  maxWait?: number;
}) {
  let ping: string[] = [];
  let pingMaxWait = 250;
  await until(
    async () => {
      pingMaxWait = Math.min(3000, pingMaxWait * 1.4);
      try {
        ping = await pingTypedConatService({ options, maxWait: pingMaxWait });
        return ping.length > 0;
      } catch {
        return false;
      }
    },
    {
      start: 1000,
      max: 10000,
      decay: 1.3,
      timeout: maxWait,
    },
  );
  return ping;
}

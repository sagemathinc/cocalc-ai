/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// RunPod REST API v2 client (https://api.runpod.io/v2; its OpenAPI is GET
// /v2/openapi.json). Only the REST API is used: RunPod discourages the
// GraphQL API, and the keys CoCalc gets have no GraphQL write access.
//
// The API key is passed to every call (never stored globally, never logged)
// and sent only as a Bearer header.
//
// Errors (checked live, Dec 2026; also the sagebrush-gpu adapter's notes):
// - 400 is either "no capacity" or a rule violation, told apart only by the
//   detail text ("There are no longer any instances available ...");
// - 402 insufficient balance, 403 not allowed (or a scope the key lacks),
//   404 gone, 409 conflict, 422 invalid request: never retried;
// - 429 is retried after Retry-After, 5xx after a short backoff (bounded).

import getLogger from "@cocalc/backend/logger";

const logger = getLogger("cloud:runpod:client");

export const RUNPOD_API_BASE = "https://api.runpod.io/v2";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 30_000;

export type RunpodPodStatus =
  | "PROVISIONING"
  | "STARTING"
  | "RUNNING"
  | "EXITED"
  | "ERROR"
  | "TERMINATED";

export interface RunpodSshEndpoint {
  host: string;
  port: number;
  username?: string;
}

export interface RunpodPod {
  id: string;
  name: string;
  status: RunpodPodStatus | string;
  image?: string;
  dataCenterId?: string | null;
  cloud?: string;
  gpu?: { id: string; count: number; vcpuCount?: number; memory?: number };
  cpu?: { id: string; vcpuCount?: number; memory?: number };
  ports?: string[];
  env?: Record<string, string>;
  mounts?: {
    network?: { volumeId: string; path: string }[];
    persistent?: unknown;
  };
  ssh?: { direct?: RunpodSshEndpoint | null; proxy?: unknown } | null;
  cost?: number;
  disk?: number;
  tags?: { key: string; value: string }[] | Record<string, string>;
  createdAt?: string;
  startedAt?: string | null;
  stopAt?: string | null;
}

export interface RunpodNetworkVolume {
  id: string;
  name: string;
  size: number;
  dataCenter: string;
  type?: string;
}

export type RunpodAvailability = "NONE" | "LOW" | "MEDIUM" | "HIGH";

export interface RunpodGpuType {
  id: string;
  name?: string;
  manufacturer?: string;
  /** VRAM in GB */
  memory?: number;
  secure?: boolean;
  /** list price per GPU per hour */
  price?: { secure?: number; community?: number };
  maxCount?: { secure?: number; community?: number };
  minVcpuCount?: number;
  minRam?: number;
  availability?: RunpodAvailability;
  dataCenters?: {
    id: string;
    name?: string;
    availability?: RunpodAvailability;
  }[];
}

export interface RunpodCpuType {
  id: string;
  name?: string;
  group?: string;
  vcpu?: { min?: number; max?: number };
  ramGbPerVcpu?: number;
  maxContainerDiskGbPerVcpu?: number;
  /** price per vCPU per hour */
  price?: { secure?: number; perVcpu?: number } & Record<string, unknown>;
  availability?: RunpodAvailability;
  dataCenters?: {
    id: string;
    name?: string;
    availability?: RunpodAvailability;
  }[];
}

export class RunpodApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly method: string,
    readonly path: string,
  ) {
    super(
      status === 401 || status === 403
        ? `the API key was rejected (${status}: ${detail}): it may have been revoked or lack a permission CoCalc needs, so an admin needs to enter a valid RunPod API key in the site settings`
        : `RunPod API ${method} ${path} failed (${status}): ${detail}`,
    );
    this.name = "RunpodApiError";
  }
}

export function isRunpodNotFound(err: unknown): boolean {
  return (err as any)?.status === 404;
}

// The text RunPod returns (with 400) when no machine matches right now.
const NO_CAPACITY_RE =
  /(no longer any instances available|no (available )?instances|not enough (capacity|resources|gpus?)|insufficient (capacity|resources)|no (gpu|capacity) (is )?available|out of stock|could not find (any|a) (machine|host))/i;

export function isRunpodNoCapacityError(err: unknown): boolean {
  const status = (err as any)?.status;
  if (status != null && status !== 400 && status !== 409) return false;
  return NO_CAPACITY_RE.test(
    `${(err as any)?.detail ?? (err as any)?.message ?? err ?? ""}`,
  );
}

/** Hook for tests: the fetch implementation. */
let fetchImpl: typeof fetch = (input, init) => fetch(input, init);
export function setRunpodFetchForTests(impl?: typeof fetch) {
  fetchImpl = impl ?? ((input, init) => fetch(input, init));
}
let sleepImpl = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
export function setRunpodSleepForTests(impl?: (ms: number) => Promise<void>) {
  sleepImpl =
    impl ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

function retryAfterMs(header: string | null, attempt: number): number {
  const seconds = Number(header);
  const ms =
    Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : 1000 * 2 ** attempt;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text);
    return `${parsed?.detail ?? parsed?.title ?? parsed?.error ?? text}`.slice(
      0,
      1000,
    );
  } catch {
    return text.slice(0, 1000);
  }
}

export async function runpodRequest<T = any>(
  apiKey: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T | undefined> {
  if (!apiKey) throw new Error("the RunPod API key is not configured");
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(`${RUNPOD_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // network error or timeout: retried (GET/DELETE are idempotent; a POST
      // is retried only by the caller, which adopts what it already made)
      if (method !== "POST" && attempt + 1 < MAX_ATTEMPTS) {
        await sleepImpl(retryAfterMs(null, attempt));
        continue;
      }
      throw err;
    }
    if (response.ok) {
      if (response.status === 204) return undefined;
      const text = await response.text();
      return (text ? JSON.parse(text) : undefined) as T | undefined;
    }
    const retryable =
      response.status === 429 || (response.status >= 500 && method !== "POST");
    if (retryable && attempt + 1 < MAX_ATTEMPTS) {
      const wait = retryAfterMs(response.headers.get("retry-after"), attempt);
      logger.debug("retrying RunPod request", {
        method,
        path,
        status: response.status,
        wait,
      });
      await response.text().catch(() => undefined);
      await sleepImpl(wait);
      continue;
    }
    throw new RunpodApiError(
      response.status,
      await errorDetail(response),
      method,
      path,
    );
  }
}

async function getOrUndefined<T>(
  apiKey: string,
  path: string,
): Promise<T | undefined> {
  try {
    return await runpodRequest<T>(apiKey, "GET", path);
  } catch (err) {
    if (isRunpodNotFound(err)) return undefined;
    throw err;
  }
}

async function deleteIfPresent(apiKey: string, path: string): Promise<void> {
  try {
    await runpodRequest(apiKey, "DELETE", path);
  } catch (err) {
    if (!isRunpodNotFound(err)) throw err;
  }
}

// ---- pods ----

export async function listPods(apiKey: string): Promise<RunpodPod[]> {
  const pods: RunpodPod[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: "1000" });
    if (cursor) query.set("cursor", cursor);
    const result: any = await runpodRequest(apiKey, "GET", `/pods?${query}`);
    pods.push(...(Array.isArray(result?.pods) ? result.pods : []));
    cursor = result?.pagination?.hasNextPage
      ? result.pagination.nextCursor
      : undefined;
    if (!cursor) return pods;
  }
  throw new Error("RunPod pod list did not end after 100 pages");
}

export async function getPod(
  apiKey: string,
  id: string,
): Promise<RunpodPod | undefined> {
  return await getOrUndefined<RunpodPod>(
    apiKey,
    `/pods/${encodeURIComponent(id)}`,
  );
}

export async function createPod(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<RunpodPod> {
  const pod = await runpodRequest<RunpodPod>(apiKey, "POST", "/pods", body);
  if (!pod?.id) throw new Error("RunPod did not return the created pod");
  return pod;
}

/** Terminate a pod (it is deleted, with its container disk). */
export async function deletePod(apiKey: string, id: string): Promise<void> {
  await deleteIfPresent(apiKey, `/pods/${encodeURIComponent(id)}`);
}

// ---- network volumes ----

export async function listNetworkVolumes(
  apiKey: string,
): Promise<RunpodNetworkVolume[]> {
  const volumes: RunpodNetworkVolume[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: "1000" });
    if (cursor) query.set("cursor", cursor);
    const result: any = await runpodRequest(
      apiKey,
      "GET",
      `/network-volumes?${query}`,
    );
    volumes.push(
      ...(Array.isArray(result?.networkVolumes) ? result.networkVolumes : []),
    );
    cursor = result?.pagination?.hasNextPage
      ? result.pagination.nextCursor
      : undefined;
    if (!cursor) return volumes;
  }
  throw new Error("RunPod network volume list did not end after 100 pages");
}

export async function getNetworkVolume(
  apiKey: string,
  id: string,
): Promise<RunpodNetworkVolume | undefined> {
  return await getOrUndefined<RunpodNetworkVolume>(
    apiKey,
    `/network-volumes/${encodeURIComponent(id)}`,
  );
}

export async function createNetworkVolume(
  apiKey: string,
  opts: { name: string; size: number; dataCenter: string },
): Promise<RunpodNetworkVolume> {
  const volume = await runpodRequest<RunpodNetworkVolume>(
    apiKey,
    "POST",
    "/network-volumes",
    opts,
  );
  if (!volume?.id) throw new Error("RunPod did not return the created volume");
  return volume;
}

/** Grow a network volume (RunPod volumes can't shrink). */
export async function resizeNetworkVolume(
  apiKey: string,
  id: string,
  size: number,
): Promise<RunpodNetworkVolume | undefined> {
  return await runpodRequest<RunpodNetworkVolume>(
    apiKey,
    "PATCH",
    `/network-volumes/${encodeURIComponent(id)}`,
    { size },
  );
}

export async function deleteNetworkVolume(
  apiKey: string,
  id: string,
): Promise<void> {
  await deleteIfPresent(apiKey, `/network-volumes/${encodeURIComponent(id)}`);
}

// ---- catalog (needs the key's catalog:read scope) ----

/** Secure Cloud GPU types for pods of `count` GPUs, with availability per
 * data center. */
export async function getGpuCatalog(
  apiKey: string,
  count = 1,
): Promise<RunpodGpuType[]> {
  const query = new URLSearchParams({
    include: "AVAILABILITY",
    product: "POD",
    cloud: "SECURE",
    count: `${count}`,
  });
  const result: any = await runpodRequest(
    apiKey,
    "GET",
    `/catalog/gpus?${query}`,
  );
  return Array.isArray(result?.gpus) ? result.gpus : [];
}

/** CPU flavors for pods, with availability per data center. */
export async function getCpuCatalog(apiKey: string): Promise<RunpodCpuType[]> {
  const query = new URLSearchParams({
    include: "AVAILABILITY",
    product: "POD",
  });
  const result: any = await runpodRequest(
    apiKey,
    "GET",
    `/catalog/cpus?${query}`,
  );
  return Array.isArray(result?.cpus) ? result.cpus : [];
}

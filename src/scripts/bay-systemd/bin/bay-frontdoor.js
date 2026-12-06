#!/usr/bin/env node
"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");

function env(name, fallback) {
  const value = process.env[name];
  return value == null || value === "" ? fallback : value;
}

function intEnv(name, fallback) {
  const value = Number.parseInt(env(name, `${fallback}`), 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const bindHost = env("COCALC_BAY_FRONTDOOR_HOST", "127.0.0.1");
const bindPort = intEnv("COCALC_BAY_FRONTDOOR_PORT", 9400);
const publicIngressMode = env(
  "COCALC_BAY_PUBLIC_INGRESS_MODE",
  "cloudflare-tunnel",
);
if (!["cloudflare-tunnel", "cloudflare-proxy"].includes(publicIngressMode)) {
  throw new Error(
    `invalid COCALC_BAY_PUBLIC_INGRESS_MODE: ${publicIngressMode}`,
  );
}
const healthPath = env(
  "COCALC_BAY_FRONTDOOR_HEALTH_PATH",
  "/_cocalc/frontdoor/healthz",
);
const defaultDrainFile = process.env.COCALC_BAY_STATE_DIR
  ? `${process.env.COCALC_BAY_STATE_DIR}/frontdoor-drain-workers`
  : "";
const drainFile = env("COCALC_BAY_FRONTDOOR_DRAIN_FILE", defaultDrainFile);
const workerHost = env("COCALC_BAY_HUB_BIND_HOST", "127.0.0.1");
const workerBasePort = intEnv("COCALC_BAY_HUB_BASE_PORT", 9300);
const workerCount = intEnv("COCALC_BAY_WORKER_COUNT", 1);
const workerHealthPath = env("COCALC_BAY_HUB_HEALTH_PATH", "/alive");
const affinityCookieName = env(
  "COCALC_BAY_FRONTDOOR_AFFINITY_COOKIE",
  "cocalc_bay_frontdoor_worker",
);
const affinityMaxAgeSeconds = intEnv(
  "COCALC_BAY_FRONTDOOR_AFFINITY_MAX_AGE_SECONDS",
  3600,
);
const immutableStaticMaxAgeSeconds = 365 * 24 * 60 * 60;
const minHealthyWorkers = Math.min(
  intEnv("COCALC_BAY_MIN_HEALTHY_WORKERS", 1),
  workerCount,
);
const healthIntervalMs = intEnv(
  "COCALC_BAY_FRONTDOOR_HEALTH_INTERVAL_MS",
  1000,
);
const unhealthyThreshold = intEnv(
  "COCALC_BAY_FRONTDOOR_UNHEALTHY_THRESHOLD",
  3,
);
const applicationTimeoutWindowMs = intEnv(
  "COCALC_BAY_FRONTDOOR_APPLICATION_TIMEOUT_WINDOW_MS",
  60_000,
);
const maxApplicationTimeoutObservations = 1024;
const healthErrorMaxBytes = intEnv(
  "COCALC_BAY_FRONTDOOR_HEALTH_ERROR_MAX_BYTES",
  2048,
);
const upstreamTimeoutMs = intEnv(
  "COCALC_BAY_FRONTDOOR_UPSTREAM_TIMEOUT_MS",
  15000,
);
// The readiness probe only proves the worker's HTTP listener and Conat
// routing. A worker can pass it while every real application request hangs,
// so the frontdoor also issues its own request to a representative
// application route. Set the path to "off" to disable.
const appProbePathSetting = env(
  "COCALC_BAY_FRONTDOOR_APP_PROBE_PATH",
  "/customize",
);
const appProbePath = appProbePathSetting === "off" ? "" : appProbePathSetting;
const appProbeIntervalMs = intEnv(
  "COCALC_BAY_FRONTDOOR_APP_PROBE_INTERVAL_MS",
  5000,
);
const appProbeTimeoutMs = intEnv(
  "COCALC_BAY_FRONTDOOR_APP_PROBE_TIMEOUT_MS",
  5000,
);
const appProbeUnhealthyThreshold = intEnv(
  "COCALC_BAY_FRONTDOOR_APP_PROBE_UNHEALTHY_THRESHOLD",
  3,
);

function nonNegativeIntEnv(name, fallback) {
  const value = Number.parseInt(env(name, `${fallback}`), 10);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

// While no worker is routable (for example while every hub worker restarts
// during a release or a rollback), a request first waits up to
// unavailableHoldMs for a worker instead of failing at once. If none comes
// back, a browser page load gets a small self-reloading "Loading..." page for
// up to unavailableGraceMs after the outage began, and a clear error page
// after that; other clients get the plain 503. A hold of 0 disables waiting.
const unavailableHoldMs = nonNegativeIntEnv(
  "COCALC_BAY_FRONTDOOR_UNAVAILABLE_HOLD_MS",
  5000,
);
const unavailableGraceMs = intEnv(
  "COCALC_BAY_FRONTDOOR_UNAVAILABLE_GRACE_MS",
  60_000,
);
const unavailableRetrySeconds = intEnv(
  "COCALC_BAY_FRONTDOOR_UNAVAILABLE_RETRY_SECONDS",
  3,
);
const unavailableErrorRetrySeconds = 30;
const maxHeldRequests = intEnv("COCALC_BAY_FRONTDOOR_MAX_HELD_REQUESTS", 1000);
const heldPollMs = 250;

let nextWorkerOffset = 0;
const workers = Array.from({ length: workerCount }, (_, index) => ({
  id: index + 1,
  host: workerHost,
  port: workerBasePort + index,
  healthy: false,
  consecutiveFailures: 0,
  lastOk: 0,
  lastError: "not checked yet",
  applicationTimeouts: [],
  lastApplicationTimeout: 0,
  lastApplicationTimeoutError: "",
  appProbeFailures: 0,
  appProbeLastOk: 0,
  appProbeLastError: "",
  appProbeIsolated: false,
  upgrades: new Set(),
}));

const signingKey = readSigningKey();

function log(message, extra) {
  const suffix = extra == null ? "" : ` ${JSON.stringify(extra)}`;
  console.log(`[bay-frontdoor] ${message}${suffix}`);
}

function readSigningKey() {
  const credentialDir = process.env.CREDENTIALS_DIRECTORY;
  const candidates = [
    credentialDir ? `${credentialDir}/site-master-key` : "",
    "/etc/cocalc/site-master-key",
  ].filter(Boolean);
  for (const path of candidates) {
    try {
      const key = fs.readFileSync(path);
      if (key.length > 0) {
        return key;
      }
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "EACCES") {
        log("failed to read affinity signing key", {
          path,
          error: err.message,
        });
      }
    }
  }
  return undefined;
}

function evictWorkerUpgrades(worker) {
  if (worker.upgrades.size === 0) {
    return;
  }
  log("evicting upgraded connections from unhealthy worker", {
    worker_id: worker.id,
    connections: worker.upgrades.size,
  });
  for (const connection of [...worker.upgrades]) {
    connection.socket.destroy();
    connection.upstream.destroy();
  }
}

function recordWorkerHealth(worker, ok, error = "", now = Date.now()) {
  const wasHealthy = worker.healthy;
  if (ok) {
    worker.healthy = true;
    worker.consecutiveFailures = 0;
    worker.lastOk = now;
    worker.lastError = "";
  } else {
    worker.consecutiveFailures += 1;
    worker.lastError = error;
    if (worker.consecutiveFailures >= unhealthyThreshold) {
      worker.healthy = false;
    }
  }
  if (wasHealthy && !worker.healthy) {
    log("worker became unhealthy", {
      worker_id: worker.id,
      consecutive_failures: worker.consecutiveFailures,
      error: worker.lastError,
    });
    evictWorkerUpgrades(worker);
  } else if (!wasHealthy && worker.healthy) {
    log("worker recovered", { worker_id: worker.id });
  }
}

// Application requests are client-controlled and may intentionally run longer
// than the proxy timeout. Keep bounded evidence, but only the independent
// worker readiness probe may change global routing health.
function recordWorkerApplicationTimeout(worker, error, now = Date.now()) {
  const cutoff = now - applicationTimeoutWindowMs;
  worker.applicationTimeouts = (worker.applicationTimeouts ?? []).filter(
    (observedAt) => observedAt >= cutoff,
  );
  if (worker.applicationTimeouts.length >= maxApplicationTimeoutObservations) {
    worker.applicationTimeouts.splice(
      0,
      worker.applicationTimeouts.length - maxApplicationTimeoutObservations + 1,
    );
  }
  worker.applicationTimeouts.push(now);
  worker.lastApplicationTimeout = now;
  worker.lastApplicationTimeoutError = error;
  const timeoutCount = worker.applicationTimeouts.length;
  if ([1, 10, 100, 1000].includes(timeoutCount)) {
    log("upstream application request timed out", {
      worker_id: worker.id,
      timeout_count: timeoutCount,
      timeout_window_ms: applicationTimeoutWindowMs,
      error,
    });
  }
  return timeoutCount;
}

function recentApplicationTimeouts(worker, now = Date.now()) {
  const cutoff = now - applicationTimeoutWindowMs;
  worker.applicationTimeouts = (worker.applicationTimeouts ?? []).filter(
    (observedAt) => observedAt >= cutoff,
  );
  return worker.applicationTimeouts;
}

function formatHealthError(statusCode, body) {
  const detail = `${body ?? ""}`.replace(/\s+/g, " ").trim();
  return detail
    ? `health status ${statusCode}: ${detail}`
    : `health status ${statusCode}`;
}

function checkWorker(worker) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, error = "") => {
      if (settled) {
        return;
      }
      settled = true;
      recordWorkerHealth(worker, ok, error);
      resolve();
    };
    const req = http.request(
      {
        hostname: worker.host,
        port: worker.port,
        path: workerHealthPath,
        method: "GET",
        timeout: Math.min(5000, upstreamTimeoutMs),
      },
      (res) => {
        const ok =
          res.statusCode != null &&
          res.statusCode >= 200 &&
          res.statusCode < 400;
        if (ok) {
          res.resume();
          finish(true);
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          if (bytes >= healthErrorMaxBytes) {
            return;
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const selected = buffer.subarray(0, healthErrorMaxBytes - bytes);
          chunks.push(selected);
          bytes += selected.length;
        });
        res.once("end", () => {
          finish(
            false,
            formatHealthError(
              res.statusCode,
              Buffer.concat(chunks).toString("utf8"),
            ),
          );
        });
        res.once("error", (err) => finish(false, err.message));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("health timeout"));
    });
    req.on("error", (err) => {
      finish(false, err.message);
    });
    req.end();
  });
}

// Frontdoor-generated application probes are independent of client behavior,
// unlike proxied application timeouts, which stay observational.
function checkWorkerApplication(worker) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, error = "") => {
      if (settled) {
        return;
      }
      settled = true;
      recordWorkerAppProbe(worker, ok, error);
      resolve();
    };
    const req = http.request(
      {
        hostname: worker.host,
        port: worker.port,
        path: appProbePath,
        method: "GET",
        headers: { "x-cocalc-bay-frontdoor-probe": "1" },
        timeout: appProbeTimeoutMs,
      },
      (res) => {
        const status = res.statusCode;
        res.resume();
        res.once("end", () => {
          if (status != null && status >= 200 && status < 400) {
            finish(true);
          } else {
            finish(false, `app probe status ${status}`);
          }
        });
        res.once("error", (err) => finish(false, err.message));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`app probe timeout after ${appProbeTimeoutMs}ms`));
    });
    req.on("error", (err) => finish(false, err.message));
    req.end();
  });
}

function recordWorkerAppProbe(worker, ok, error = "", now = Date.now()) {
  if (ok) {
    worker.appProbeFailures = 0;
    worker.appProbeLastOk = now;
    worker.appProbeLastError = "";
  } else {
    worker.appProbeFailures += 1;
    worker.appProbeLastError = error;
  }
}

// Isolate a worker only when it repeatedly fails the application probe while
// a strict majority of the other ready workers pass it. A shared dependency
// (database, settings) slows every worker at once; it must never shrink the
// routable pool, and a single worker is never isolated. With exactly two
// workers a 1-1 split cannot distinguish a wedged worker from a shared
// slowdown, so two-worker bays rely on the readiness probe and the watchdog
// alone; this is intentional.
function computeAppProbeIsolation(
  candidates,
  {
    drained = new Set(),
    threshold = appProbeUnhealthyThreshold,
    minHealthy = minHealthyWorkers,
  } = {},
) {
  const ready = candidates.filter(
    (worker) => worker.healthy && !drained.has(worker.id),
  );
  const failing = ready.filter(
    (worker) => (worker.appProbeFailures ?? 0) >= threshold,
  );
  const passing = ready.filter(
    (worker) => (worker.appProbeFailures ?? 0) === 0,
  );
  const isolated = new Set();
  if (
    failing.length > 0 &&
    passing.length > failing.length &&
    passing.length >= Math.max(1, minHealthy)
  ) {
    for (const worker of failing) {
      isolated.add(worker.id);
    }
  }
  return isolated;
}

// Isolation ends only when the worker passes an application probe. Draining
// it or a failed readiness probe drops it from the majority calculation, but
// must not re-admit an app-wedged worker as soon as it is undrained.
function nextAppProbeIsolation(worker, isolated) {
  return (
    isolated.has(worker.id) ||
    (worker.appProbeIsolated === true && (worker.appProbeFailures ?? 0) > 0)
  );
}

function applyAppProbeIsolation() {
  const isolated = computeAppProbeIsolation(workers, {
    drained: drainedWorkerIds(),
  });
  for (const worker of workers) {
    const next = nextAppProbeIsolation(worker, isolated);
    if (next && !worker.appProbeIsolated) {
      worker.appProbeIsolated = true;
      log("worker isolated after failing application probes", {
        worker_id: worker.id,
        consecutive_failures: worker.appProbeFailures,
        path: appProbePath,
        error: worker.appProbeLastError,
      });
      evictWorkerUpgrades(worker);
    } else if (!next && worker.appProbeIsolated) {
      worker.appProbeIsolated = false;
      log("worker passed application probes again", { worker_id: worker.id });
    }
  }
}

let appProbeInFlight;
function scheduleAppProbe() {
  if (!appProbePath || appProbeInFlight != null) {
    return appProbeInFlight;
  }
  appProbeInFlight = Promise.all(workers.map(checkWorkerApplication))
    .then(applyAppProbeIsolation)
    .catch((err) => log("application probe failed", { error: err.message }))
    .finally(() => {
      appProbeInFlight = undefined;
    });
  return appProbeInFlight;
}

function isRoutable(worker) {
  return worker.healthy && !worker.appProbeIsolated;
}

async function refreshHealth() {
  await Promise.all(workers.map(checkWorker));
  noteRoutableWorkers();
}

// Start of the current interval with no routable worker, or undefined. The
// "Loading..." grace period is measured from here, so a visitor who arrives
// late in a long outage gets the error page rather than another minute of
// "Loading...".
let unavailableSince;

function noteRoutableWorkers(
  now = Date.now(),
  routable = healthyWorkers().length,
) {
  if (routable > 0) {
    if (unavailableSince != null) {
      log("routable hub workers restored", {
        unavailable_ms: now - unavailableSince,
      });
      unavailableSince = undefined;
    }
  } else if (unavailableSince == null) {
    unavailableSince = now;
    log("no routable hub workers");
  }
  return unavailableSince;
}

let healthRefreshInFlight;
function scheduleHealthRefresh() {
  if (healthRefreshInFlight != null) {
    return healthRefreshInFlight;
  }
  healthRefreshInFlight = refreshHealth()
    .catch((err) => log("health refresh failed", { error: err.message }))
    .finally(() => {
      healthRefreshInFlight = undefined;
    });
  return healthRefreshInFlight;
}

function healthyWorkers() {
  const drained = drainedWorkerIds();
  return workers.filter(
    (worker) => isRoutable(worker) && !drained.has(worker.id),
  );
}

function workerById(id) {
  return workers.find((worker) => worker.id === id);
}

function isAvailable(worker) {
  return (
    worker != null && isRoutable(worker) && !drainedWorkerIds().has(worker.id)
  );
}

function parseCookies(header) {
  const cookies = new Map();
  for (const part of `${header ?? ""}`.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function signWorkerId(id) {
  if (signingKey == null) {
    return `${id}`;
  }
  const mac = crypto
    .createHmac("sha256", signingKey)
    .update(`${id}`)
    .digest("base64url")
    .slice(0, 32);
  return `${id}.${mac}`;
}

function verifyWorkerCookie(value) {
  const [idText, mac] = `${value ?? ""}`.split(".");
  const id = Number.parseInt(idText, 10);
  if (!Number.isInteger(id) || id < 1 || id > workerCount) {
    return undefined;
  }
  if (signingKey == null) {
    return id;
  }
  const expected = signWorkerId(id).split(".")[1];
  const macBuffer = Buffer.from(`${mac ?? ""}`);
  const expectedBuffer = Buffer.from(expected);
  if (macBuffer.length !== expectedBuffer.length) {
    return undefined;
  }
  if (crypto.timingSafeEqual(macBuffer, expectedBuffer)) {
    return id;
  }
  return undefined;
}

function affinityWorker(req) {
  const cookie = parseCookies(req.headers.cookie).get(affinityCookieName);
  const id = verifyWorkerCookie(cookie);
  if (id == null) {
    return undefined;
  }
  const worker = workerById(id);
  return isAvailable(worker) ? worker : undefined;
}

// A hard navigation tears down the current page's API and WebSocket traffic,
// so it is a safe recovery boundary for worker affinity. Rotating here means a
// browser refresh escapes a worker whose readiness probe still succeeds
// while normal application requests are stuck. Requests made by the loaded
// application remain pinned to the newly selected worker.
function isTopLevelDocumentNavigation(req) {
  if (`${req?.method ?? ""}`.toUpperCase() !== "GET") {
    return false;
  }
  const mode = `${req?.headers?.["sec-fetch-mode"] ?? ""}`.toLowerCase();
  const destination = `${req?.headers?.["sec-fetch-dest"] ?? ""}`.toLowerCase();
  return mode === "navigate" && destination === "document";
}

function selectWorkerCandidate({ candidates, sticky, rotate, offset }) {
  if (sticky != null && !rotate) {
    return { worker: sticky, changed: false, nextOffset: offset };
  }
  if (candidates.length === 0) {
    return undefined;
  }
  const pool =
    rotate && sticky != null && candidates.length > 1
      ? candidates.filter((worker) => worker.id !== sticky.id)
      : candidates;
  const worker = pool[offset % pool.length];
  return {
    worker,
    changed: sticky == null || worker.id !== sticky.id,
    nextOffset: offset + 1,
  };
}

function drainedWorkerIds() {
  const drained = new Set();
  if (!drainFile) {
    return drained;
  }
  try {
    for (const id of fs.readFileSync(drainFile, "utf8").split(/[\s,]+/)) {
      const value = Number.parseInt(id, 10);
      if (Number.isInteger(value) && value > 0) {
        drained.add(value);
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      log("failed to read drain file", { drainFile, error: err.message });
    }
  }
  return drained;
}

function chooseWorker(req) {
  const sticky = req == null ? undefined : affinityWorker(req);
  const candidates = healthyWorkers();
  const selected = selectWorkerCandidate({
    candidates,
    sticky,
    rotate: isTopLevelDocumentNavigation(req),
    offset: nextWorkerOffset,
  });
  if (selected == null) {
    return undefined;
  }
  nextWorkerOffset = selected.nextOffset;
  return { worker: selected.worker, changed: selected.changed };
}

function affinitySetCookie(worker) {
  return [
    `${affinityCookieName}=${signWorkerId(worker.id)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
    `Max-Age=${affinityMaxAgeSeconds}`,
  ].join("; ");
}

function addAffinityCookie(headers, worker, changed) {
  if (!changed) {
    return headers;
  }
  const nextHeaders = { ...headers };
  const cookie = affinitySetCookie(worker);
  const existing = nextHeaders["set-cookie"];
  if (existing == null) {
    nextHeaders["set-cookie"] = cookie;
  } else if (Array.isArray(existing)) {
    nextHeaders["set-cookie"] = [...existing, cookie];
  } else {
    nextHeaders["set-cookie"] = [existing, cookie];
  }
  return nextHeaders;
}

function isContentAddressedStaticRequest(req) {
  const pathname = `${req?.url ?? ""}`.split(/[?#]/, 1)[0];
  const basename = pathname.slice(pathname.lastIndexOf("/") + 1);
  return (
    /(?:^|\/)static\//.test(pathname) &&
    /(?:^|[-.])[0-9a-f]{16,}(?=[-.]|$)/i.test(basename)
  );
}

// Only a successfully served asset is safe to pin. A hashed URL that 404s or
// errors during a release must never be stored: `immutable` would keep that
// failure at the edge, and in every browser that saw it, for a full year.
function isImmutableStaticStatus(statusCode) {
  return statusCode === 200 || statusCode === 203 || statusCode === 304;
}

// A response marked `public` may be stored by Cloudflare and by any proxy
// between us and the browser. Attaching the per-client worker-affinity cookie
// to one hands whichever worker the first visitor drew to everyone who is
// later served that stored copy, and makes Cloudflare bypass the asset. A
// response that must carry affinity has to say `private` (or no-store).
function isPubliclyCacheable(headers) {
  const value = headers?.["cache-control"];
  const text = Array.isArray(value) ? value.join(",") : `${value ?? ""}`;
  return text
    .split(",")
    .some((directive) => directive.trim().toLowerCase() === "public");
}

function prepareResponseHeaders(req, headers, worker, changed, statusCode) {
  if (isContentAddressedStaticRequest(req)) {
    if (!isImmutableStaticStatus(statusCode)) {
      return { ...headers, "cache-control": "no-store" };
    }
    return {
      ...headers,
      "cache-control": `public, max-age=${immutableStaticMaxAgeSeconds}, immutable`,
      expires: new Date(
        Date.now() + immutableStaticMaxAgeSeconds * 1000,
      ).toUTCString(),
    };
  }
  if (isPubliclyCacheable(headers)) {
    return headers;
  }
  return addAffinityCookie(headers, worker, changed);
}

function firstHeaderValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function normalizeRemoteAddress(req) {
  const address = `${req.socket?.remoteAddress ?? ""}`.trim();
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

function proxyRequestHeaders(req, worker) {
  const headers = { ...req.headers };
  headers["x-forwarded-host"] = req.headers.host ?? "";
  headers["x-cocalc-bay-frontdoor-worker"] = `${worker.id}`;

  if (publicIngressMode === "cloudflare-proxy") {
    // Cloud Armor limits the external load balancer to Cloudflare source
    // ranges. Replace, rather than append to, user-controlled forwarding
    // headers before the loopback frontdoor passes them to Express.
    const connectingIp = `${
      firstHeaderValue(req.headers["cf-connecting-ip"]) ?? ""
    }`.trim();
    headers["x-forwarded-for"] = net.isIP(connectingIp)
      ? connectingIp
      : normalizeRemoteAddress(req);
    headers["x-forwarded-proto"] = "https";
    delete headers.forwarded;
    delete headers["x-real-ip"];
  } else {
    headers["x-forwarded-proto"] = req.headers["cf-visitor"] ? "https" : "http";
  }

  return headers;
}

function serializeProxyRequest(req, headers) {
  const requestLine = `${req.method} ${req.url} HTTP/${req.httpVersion}`;
  const lines = [requestLine];
  for (const [name, value] of Object.entries(headers)) {
    if (value == null) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      lines.push(`${name}: ${item}`);
    }
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

function writeHealth(res) {
  const now = Date.now();
  const healthy = healthyWorkers();
  const drained = drainedWorkerIds();
  const ok = healthy.length >= minHealthyWorkers;
  const body = JSON.stringify(
    {
      ok,
      healthy_workers: healthy.length,
      min_healthy_workers: minHealthyWorkers,
      workers: workers.map((worker) => ({
        id: worker.id,
        port: worker.port,
        // Routable: ready and not isolated by application probes. The hub
        // watchdog restarts workers that stay unhealthy here.
        healthy: isRoutable(worker),
        ready: worker.healthy,
        drained: drained.has(worker.id),
        consecutive_failures: worker.consecutiveFailures,
        active_upgrades: worker.upgrades.size,
        application_timeouts: recentApplicationTimeouts(worker, now).length,
        // Retained for consumers of the original circuit-breaker health shape.
        quarantined_until: null,
        last_application_timeout: worker.lastApplicationTimeout
          ? new Date(worker.lastApplicationTimeout).toISOString()
          : null,
        last_application_timeout_error:
          worker.lastApplicationTimeoutError || null,
        last_ok: worker.lastOk ? new Date(worker.lastOk).toISOString() : null,
        last_error: worker.lastError || null,
        app_probe: appProbePath
          ? {
              path: appProbePath,
              isolated: worker.appProbeIsolated,
              consecutive_failures: worker.appProbeFailures,
              last_ok: worker.appProbeLastOk
                ? new Date(worker.appProbeLastOk).toISOString()
                : null,
              last_error: worker.appProbeLastError || null,
            }
          : null,
      })),
      affinity: {
        cookie: affinityCookieName,
        max_age_seconds: affinityMaxAgeSeconds,
        signed: signingKey != null,
      },
    },
    null,
    2,
  );
  res.writeHead(ok ? 200 : 503, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(`${body}\n`);
}

// Requests waiting for a worker while none is routable. One shared poll
// releases them as soon as a worker comes back.
const heldRequests = new Set();
let heldPoll;

// Wait up to timeoutMs for a worker to become routable for req. Resolves
// { selected } with the chosen worker, { selected: undefined } on timeout or
// when too many requests are already held, and { aborted: true } when the
// client goes away first (closeEmitter emits "close" or "error").
function holdForWorker(
  req,
  closeEmitter,
  {
    choose = chooseWorker,
    timeoutMs = unavailableHoldMs,
    pollMs = heldPollMs,
  } = {},
) {
  return new Promise((resolve) => {
    if (timeoutMs <= 0 || heldRequests.size >= maxHeldRequests) {
      resolve({ selected: undefined });
      return;
    }
    let timer;
    const held = { req, choose, finish };
    function finish(result) {
      if (!heldRequests.delete(held)) {
        return;
      }
      clearTimeout(timer);
      closeEmitter.removeListener("close", onClose);
      closeEmitter.removeListener("error", onClose);
      if (heldRequests.size === 0 && heldPoll != null) {
        clearInterval(heldPoll);
        heldPoll = undefined;
      }
      resolve(result);
    }
    function onClose() {
      finish({ aborted: true });
    }
    heldRequests.add(held);
    timer = setTimeout(() => finish({ selected: undefined }), timeoutMs);
    closeEmitter.once("close", onClose);
    closeEmitter.once("error", onClose);
    if (heldPoll == null) {
      heldPoll = setInterval(() => releaseHeldRequests(), pollMs);
      heldPoll.unref();
    }
  });
}

// Hand a worker to each held request, oldest first, once one is routable.
function releaseHeldRequests(available = () => healthyWorkers().length > 0) {
  if (heldRequests.size === 0 || !available()) {
    return;
  }
  for (const held of [...heldRequests]) {
    const selected = held.choose(held.req);
    if (selected == null) {
      return;
    }
    held.finish({ selected });
  }
}

// A browser loading a page (not an API call, script or image) gets HTML.
function wantsHtmlPage(req) {
  if (isTopLevelDocumentNavigation(req)) {
    return true;
  }
  const method = `${req?.method ?? ""}`.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }
  const destination = `${req?.headers?.["sec-fetch-dest"] ?? ""}`.toLowerCase();
  if (destination !== "" && destination !== "document") {
    return false;
  }
  return `${req?.headers?.accept ?? ""}`.toLowerCase().includes("text/html");
}

function unavailablePage({ title, message, retrySeconds }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${retrySeconds}">
<meta name="color-scheme" content="light dark">
<title>CoCalc</title>
<style>
body { font-family: system-ui, sans-serif; margin: 0; min-height: 100vh;
  display: flex; align-items: center; justify-content: center; }
main { text-align: center; padding: 1em; }
p { opacity: 0.75; }
</style>
</head>
<body>
<main role="status" aria-live="polite">
<h1>${title}</h1>
<p>${message}</p>
</main>
</body>
</html>
`;
}

// The response for a request that found no routable worker. Within the grace
// period a page load sees "Loading..." and reloads itself every few seconds,
// so a restart that takes under a minute looks like a slow page load. Every
// variant is 503 with Retry-After and no-store, so no cache keeps it.
function unavailableResponse(req, { now = Date.now(), since = now } = {}) {
  if (!wantsHtmlPage(req)) {
    return {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": `${unavailableRetrySeconds}`,
      },
      body: "no healthy hub workers\n",
    };
  }
  const loading = now - since < unavailableGraceMs;
  const retrySeconds = loading
    ? unavailableRetrySeconds
    : unavailableErrorRetrySeconds;
  return {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": `${retrySeconds}`,
    },
    body: loading
      ? unavailablePage({
          title: "Loading&hellip;",
          message:
            "CoCalc is restarting. This page will reload automatically in a moment.",
          retrySeconds,
        })
      : unavailablePage({
          title: "CoCalc is temporarily unavailable",
          message: `Please try again in a few minutes. This page retries every ${retrySeconds} seconds.`,
          retrySeconds,
        }),
  };
}

function writeUnavailable(req, res) {
  const now = Date.now();
  const { status, headers, body } = unavailableResponse(req, {
    now,
    since: unavailableSince ?? now,
  });
  res.writeHead(status, headers);
  res.end(body);
}

function proxyHttp(req, res) {
  if (req.url === healthPath) {
    writeHealth(res);
    return;
  }
  const selected = chooseWorker(req);
  if (selected != null) {
    forwardHttp(req, res, selected);
    return;
  }
  noteRoutableWorkers();
  holdForWorker(req, res).then(({ selected: later, aborted }) => {
    if (aborted || res.writableEnded) {
      return;
    }
    if (later != null) {
      forwardHttp(req, res, later);
      return;
    }
    writeUnavailable(req, res);
  });
}

function forwardHttp(req, res, selected) {
  const { worker, changed } = selected;

  const headers = proxyRequestHeaders(req, worker);
  let receivedUpstreamResponse = false;
  let recordedApplicationTimeout = false;

  const upstream = http.request(
    {
      hostname: worker.host,
      port: worker.port,
      method: req.method,
      path: req.url,
      headers,
      timeout: upstreamTimeoutMs,
    },
    (upstreamRes) => {
      receivedUpstreamResponse = true;
      const statusCode = upstreamRes.statusCode ?? 502;
      res.writeHead(
        statusCode,
        prepareResponseHeaders(
          req,
          upstreamRes.headers,
          worker,
          changed,
          statusCode,
        ),
      );
      upstreamRes.pipe(res);
    },
  );
  upstream.on("timeout", () => {
    if (!receivedUpstreamResponse) {
      recordedApplicationTimeout = true;
      const pathname = `${req.url ?? ""}`.split("?", 1)[0].slice(0, 512);
      recordWorkerApplicationTimeout(
        worker,
        `upstream timeout before response: ${req.method} ${pathname}`,
      );
    }
    upstream.destroy(new Error("upstream timeout"));
  });
  upstream.on("error", (err) => {
    // Isolated client/proxy failures do not change health. Repeated failures
    // before response headers are handled by the timeout circuit breaker.
    if (!recordedApplicationTimeout) {
      worker.lastError = err.message;
    }
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end("upstream hub worker failed\n");
  });
  req.pipe(upstream);
}

function serializeUpgradeRejection(status, message, extraHeaders = {}) {
  const extra = Object.entries(extraHeaders)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  return (
    `HTTP/1.1 ${status} ${message}\r\n` +
    "Connection: close\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    extra +
    `Content-Length: ${Buffer.byteLength(message) + 1}\r\n` +
    "\r\n" +
    `${message}\n`
  );
}

function rejectUpgrade(socket, status, message, extraHeaders) {
  socket.write(serializeUpgradeRejection(status, message, extraHeaders));
  socket.destroy();
}

// The WebSocket form of the plain unavailable 503: same Retry-After and
// no-store as unavailableResponse() gives non-page HTTP requests.
const unavailableUpgradeHeaders = {
  "Retry-After": `${unavailableRetrySeconds}`,
  "Cache-Control": "no-store",
};

function proxyUpgrade(req, socket, head) {
  const selected = chooseWorker(req);
  if (selected != null) {
    forwardUpgrade(req, socket, head, selected);
    return;
  }
  noteRoutableWorkers();
  holdForWorker(req, socket).then(({ selected: later, aborted }) => {
    if (aborted || socket.destroyed) {
      return;
    }
    if (later == null) {
      rejectUpgrade(
        socket,
        503,
        "no healthy hub workers",
        unavailableUpgradeHeaders,
      );
      return;
    }
    forwardUpgrade(req, socket, head, later);
  });
}

function forwardUpgrade(req, socket, head, selected) {
  const { worker } = selected;

  const upstream = net.connect(worker.port, worker.host);
  const connection = { socket, upstream };
  worker.upgrades.add(connection);
  const forgetConnection = () => worker.upgrades.delete(connection);
  socket.once("close", forgetConnection);
  upstream.once("close", forgetConnection);
  upstream.setTimeout(upstreamTimeoutMs);
  upstream.once("connect", () => {
    // The timeout above is only a connect timeout. After the upgrade succeeds,
    // this is a long-lived websocket and normal Engine.IO ping intervals can be
    // longer than the HTTP upstream timeout.
    upstream.setTimeout(0);
    socket.setTimeout(0);
    upstream.write(
      serializeProxyRequest(req, proxyRequestHeaders(req, worker)),
    );
    if (head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("timeout", () => {
    upstream.destroy(new Error("upstream timeout"));
  });
  upstream.on("error", (err) => {
    // Client/proxy upgrade failures are not health checks. The poller owns
    // worker health so one reset/timeout cannot briefly remove the whole bay.
    worker.lastError = err.message;
    if (!socket.destroyed) {
      rejectUpgrade(socket, 502, "upstream hub worker failed");
    }
  });
  socket.on("error", () => upstream.destroy());
}

const server = http.createServer(proxyHttp);
server.on("upgrade", proxyUpgrade);
function start() {
  server.listen(bindPort, bindHost, async () => {
    log("listening", {
      bind: `${bindHost}:${bindPort}`,
      workers: workers.map((worker) => `${worker.host}:${worker.port}`),
      healthPath,
      workerHealthPath,
      unhealthyThreshold,
      applicationTimeoutWindowMs,
      appProbePath,
      appProbeIntervalMs,
      appProbeUnhealthyThreshold,
      publicIngressMode,
    });
    await scheduleHealthRefresh();
  });

  setInterval(scheduleHealthRefresh, healthIntervalMs).unref();
  if (appProbePath) {
    setInterval(scheduleAppProbe, appProbeIntervalMs).unref();
  }
}

if (require.main === module) {
  start();
}

module.exports = {
  checkWorkerApplication,
  computeAppProbeIsolation,
  evictWorkerUpgrades,
  formatHealthError,
  holdForWorker,
  isContentAddressedStaticRequest,
  isImmutableStaticStatus,
  isPubliclyCacheable,
  isTopLevelDocumentNavigation,
  nextAppProbeIsolation,
  noteRoutableWorkers,
  prepareResponseHeaders,
  proxyRequestHeaders,
  recordWorkerAppProbe,
  recordWorkerApplicationTimeout,
  recordWorkerHealth,
  recentApplicationTimeouts,
  releaseHeldRequests,
  selectWorkerCandidate,
  serializeProxyRequest,
  serializeUpgradeRejection,
  unavailableResponse,
  unavailableUpgradeHeaders,
  wantsHtmlPage,
};

#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const test = require("node:test");

process.env.COCALC_BAY_FRONTDOOR_UNHEALTHY_THRESHOLD = "3";
process.env.COCALC_BAY_FRONTDOOR_APPLICATION_TIMEOUT_WINDOW_MS = "60000";
process.env.COCALC_BAY_PUBLIC_INGRESS_MODE = "cloudflare-proxy";
process.env.COCALC_BAY_FRONTDOOR_APP_PROBE_TIMEOUT_MS = "200";
process.env.COCALC_BAY_FRONTDOOR_APP_PROBE_UNHEALTHY_THRESHOLD = "3";
process.env.COCALC_BAY_FRONTDOOR_MAX_HELD_REQUESTS = "3";

const {
  checkWorkerApplication,
  computeAppProbeIsolation,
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
} = require("./bay-frontdoor.js");

test("recognizes only top-level browser document navigations", () => {
  assert.equal(
    isTopLevelDocumentNavigation({
      method: "GET",
      headers: {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    }),
    true,
  );
  assert.equal(
    isTopLevelDocumentNavigation({
      method: "GET",
      headers: { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
    }),
    false,
  );
  assert.equal(
    isTopLevelDocumentNavigation({
      method: "POST",
      headers: {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    }),
    false,
  );
});

test("rotates document navigations away from their pinned worker", () => {
  const workers = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const sticky = workers[1];
  assert.deepEqual(
    selectWorkerCandidate({
      candidates: workers,
      sticky,
      rotate: false,
      offset: 0,
    }),
    { worker: sticky, changed: false, nextOffset: 0 },
  );
  assert.deepEqual(
    selectWorkerCandidate({
      candidates: workers,
      sticky,
      rotate: true,
      offset: 0,
    }),
    { worker: workers[0], changed: true, nextOffset: 1 },
  );
  assert.deepEqual(
    selectWorkerCandidate({
      candidates: [sticky],
      sticky,
      rotate: true,
      offset: 0,
    }),
    { worker: sticky, changed: false, nextOffset: 1 },
  );
});

test("recognizes content-addressed static assets only", () => {
  assert.equal(
    isContentAddressedStaticRequest({
      url: "/static/app-6e50741dfe558fe6.js",
    }),
    true,
  );
  assert.equal(
    isContentAddressedStaticRequest({
      url: "/base/static/7386645f80d6d0a6.wasm?cache=1",
    }),
    true,
  );
  assert.equal(
    isContentAddressedStaticRequest({ url: "/static/app.html" }),
    false,
  );
  assert.equal(
    isContentAddressedStaticRequest({ url: "/api/static/report-deadbeef" }),
    false,
  );
});

test("does not poison immutable static assets with the affinity cookie", () => {
  const headers = prepareResponseHeaders(
    { url: "/static/app-6e50741dfe558fe6.js" },
    {
      "cache-control": "public, max-age=864000, must-revalidate",
      etag: 'W/"asset"',
    },
    { id: 2 },
    true,
    200,
  );
  assert.equal(headers["set-cookie"], undefined);
  assert.equal(headers["cache-control"], "public, max-age=31536000, immutable");
  const expiresInMs = Date.parse(headers.expires) - Date.now();
  assert.ok(expiresInMs > 364 * 24 * 60 * 60 * 1000);
  assert.ok(expiresInMs <= 365 * 24 * 60 * 60 * 1000);
  assert.equal(headers.etag, 'W/"asset"');
});

test("keeps the immutable policy on hashed asset revalidations", () => {
  const headers = prepareResponseHeaders(
    { url: "/static/app-6e50741dfe558fe6.js" },
    { etag: 'W/"asset"' },
    { id: 2 },
    true,
    304,
  );
  assert.equal(headers["cache-control"], "public, max-age=31536000, immutable");
});

test("never pins a failed hashed asset response", () => {
  for (const statusCode of [404, 500, 502, 503]) {
    const headers = prepareResponseHeaders(
      { url: "/static/app-6e50741dfe558fe6.js" },
      { "content-type": "text/plain; charset=utf-8" },
      { id: 2 },
      true,
      statusCode,
    );
    assert.equal(headers["cache-control"], "no-store", `status ${statusCode}`);
    assert.equal(headers["set-cookie"], undefined, `status ${statusCode}`);
  }
});

test("classifies which statuses may be pinned immutably", () => {
  assert.equal(isImmutableStaticStatus(200), true);
  assert.equal(isImmutableStaticStatus(203), true);
  assert.equal(isImmutableStaticStatus(304), true);
  assert.equal(isImmutableStaticStatus(206), false);
  assert.equal(isImmutableStaticStatus(302), false);
  assert.equal(isImmutableStaticStatus(404), false);
  assert.equal(isImmutableStaticStatus(502), false);
  assert.equal(isImmutableStaticStatus(undefined), false);
});

test("never attaches the affinity cookie to a public response", () => {
  for (const url of ["/", "/webapp/serviceWorker.js", "/favicon.ico"]) {
    const headers = prepareResponseHeaders(
      { url },
      { "cache-control": "public, max-age=864000, must-revalidate" },
      { id: 2 },
      true,
      200,
    );
    assert.equal(headers["set-cookie"], undefined, url);
    assert.equal(
      headers["cache-control"],
      "public, max-age=864000, must-revalidate",
      url,
    );
  }
});

test("recognizes the public directive without matching max-age tokens", () => {
  assert.equal(isPubliclyCacheable({ "cache-control": "public" }), true);
  assert.equal(
    isPubliclyCacheable({ "cache-control": "public, max-age=10" }),
    true,
  );
  assert.equal(
    isPubliclyCacheable({ "cache-control": ["private", "public"] }),
    true,
  );
  assert.equal(
    isPubliclyCacheable({ "cache-control": "private, max-age=10" }),
    false,
  );
  assert.equal(isPubliclyCacheable({ "cache-control": "no-store" }), false);
  assert.equal(isPubliclyCacheable({}), false);
});

test("keeps affinity on mutable shells and dynamic responses", () => {
  const worker = { id: 2 };
  const cacheControl = {
    "/static/app.html": "private, max-age=10, must-revalidate",
    "/api/v2/projects": "no-store",
  };
  for (const [url, value] of Object.entries(cacheControl)) {
    const headers = prepareResponseHeaders(
      { url },
      { "cache-control": value },
      worker,
      true,
      200,
    );
    assert.match(
      headers["set-cookie"],
      /^cocalc_bay_frontdoor_worker=2(?:\.|;)/,
      url,
    );
  }
});

test("includes a normalized readiness body in health errors", () => {
  assert.equal(
    formatHealthError(503, " conat routing\n round trip failed: timeout "),
    "health status 503: conat routing round trip failed: timeout",
  );
  assert.equal(formatHealthError(503, ""), "health status 503");
});

test("replaces untrusted forwarding headers on a direct proxied route", () => {
  const req = {
    headers: {
      host: "staging.cocalc.ai",
      "cf-connecting-ip": "203.0.113.17",
      "x-forwarded-for": "192.0.2.1, 192.0.2.2",
      "x-forwarded-proto": "http",
      "x-real-ip": "192.0.2.3",
      forwarded: "for=192.0.2.4;proto=http",
    },
    socket: { remoteAddress: "130.211.0.10" },
  };
  const headers = proxyRequestHeaders(req, { id: 3 });
  assert.equal(headers["x-forwarded-for"], "203.0.113.17");
  assert.equal(headers["x-forwarded-proto"], "https");
  assert.equal(headers["x-forwarded-host"], "staging.cocalc.ai");
  assert.equal(headers["x-cocalc-bay-frontdoor-worker"], "3");
  assert.equal(headers["x-real-ip"], undefined);
  assert.equal(headers.forwarded, undefined);
});

test("falls back to the load balancer peer when Cloudflare sends no client IP", () => {
  const headers = proxyRequestHeaders(
    {
      headers: { host: "staging.cocalc.ai" },
      socket: { remoteAddress: "::ffff:35.191.4.9" },
    },
    { id: 1 },
  );
  assert.equal(headers["x-forwarded-for"], "35.191.4.9");
});

test("serializes normalized WebSocket upgrade headers", () => {
  const request = serializeProxyRequest(
    {
      method: "GET",
      url: "/socket.io/?transport=websocket",
      httpVersion: "1.1",
    },
    {
      host: "staging.cocalc.ai",
      upgrade: "websocket",
      "x-forwarded-for": "203.0.113.17",
      "set-cookie": ["a=1", "b=2"],
    },
  );
  assert.match(
    request,
    /^GET \/socket\.io\/\?transport=websocket HTTP\/1\.1\r\n/,
  );
  assert.match(request, /x-forwarded-for: 203\.0\.113\.17\r\n/);
  assert.match(request, /set-cookie: a=1\r\nset-cookie: b=2\r\n/);
  assert.match(request, /\r\n\r\n$/);
});

class MockSocket extends EventEmitter {
  destroyed = false;

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

test("evicts upgraded sockets only after repeated worker health failures", () => {
  const socket = new MockSocket();
  const upstream = new MockSocket();
  const connection = { socket, upstream };
  const worker = {
    id: 2,
    healthy: true,
    consecutiveFailures: 0,
    lastOk: Date.now(),
    lastError: "",
    upgrades: new Set([connection]),
  };
  socket.once("close", () => worker.upgrades.delete(connection));
  upstream.once("close", () => worker.upgrades.delete(connection));

  recordWorkerHealth(worker, false, "failure 1");
  recordWorkerHealth(worker, false, "failure 2");
  assert.equal(worker.healthy, true);
  assert.equal(socket.destroyed, false);
  assert.equal(upstream.destroyed, false);

  recordWorkerHealth(worker, false, "failure 3");
  assert.equal(worker.healthy, false);
  assert.equal(socket.destroyed, true);
  assert.equal(upstream.destroyed, true);
  assert.equal(worker.upgrades.size, 0);

  recordWorkerHealth(worker, true);
  assert.equal(worker.healthy, true);
  assert.equal(worker.consecutiveFailures, 0);
  assert.equal(worker.lastError, "");
});

test("application timeouts never alter independently probed worker health", () => {
  const socket = new MockSocket();
  const upstream = new MockSocket();
  const connection = { socket, upstream };
  const worker = {
    id: 3,
    healthy: true,
    consecutiveFailures: 0,
    lastOk: 1_000,
    lastError: "",
    applicationTimeouts: [],
    lastApplicationTimeout: 0,
    lastApplicationTimeoutError: "",
    upgrades: new Set([connection]),
  };

  assert.equal(recordWorkerApplicationTimeout(worker, "timeout 1", 10_000), 1);
  assert.equal(recordWorkerApplicationTimeout(worker, "timeout 2", 20_000), 2);
  assert.equal(worker.healthy, true);
  assert.equal(recordWorkerApplicationTimeout(worker, "timeout 3", 30_000), 3);
  assert.equal(worker.healthy, true);
  assert.equal(socket.destroyed, false);
  assert.equal(upstream.destroyed, false);
  assert.equal(worker.lastApplicationTimeout, 30_000);
  assert.equal(worker.lastApplicationTimeoutError, "timeout 3");

  recordWorkerHealth(worker, true, "", 40_000);
  assert.equal(worker.healthy, true);
  assert.equal(worker.applicationTimeouts.length, 3);
});

test("application timeout accounting uses a sliding window", () => {
  const worker = {
    id: 4,
    healthy: true,
    consecutiveFailures: 0,
    lastOk: 1_000,
    lastError: "",
    applicationTimeouts: [],
    lastApplicationTimeout: 0,
    lastApplicationTimeoutError: "",
    upgrades: new Set(),
  };

  recordWorkerApplicationTimeout(worker, "old timeout", 1_000);
  recordWorkerApplicationTimeout(worker, "timeout 1", 62_000);
  recordWorkerApplicationTimeout(worker, "timeout 2", 63_000);
  assert.equal(worker.healthy, true);
  assert.deepEqual(worker.applicationTimeouts, [62_000, 63_000]);
  assert.deepEqual(recentApplicationTimeouts(worker, 123_001), []);
});

test("application timeout observations remain bounded", () => {
  const worker = {
    id: 4,
    healthy: true,
    applicationTimeouts: [],
    lastApplicationTimeout: 0,
    lastApplicationTimeoutError: "",
  };

  for (let i = 0; i < 1100; i += 1) {
    recordWorkerApplicationTimeout(worker, `timeout ${i}`, 10_000 + i);
  }
  assert.equal(worker.applicationTimeouts.length, 1024);
  assert.equal(worker.applicationTimeouts[0], 10_076);
  assert.equal(worker.applicationTimeouts.at(-1), 11_099);
});

function probeWorker(id, { healthy = true, appProbeFailures = 0 } = {}) {
  return {
    id,
    healthy,
    appProbeFailures,
    appProbeLastOk: 0,
    appProbeLastError: "",
    appProbeIsolated: false,
  };
}

test("isolates one worker that fails application probes while peers pass", () => {
  const workers = [
    probeWorker(1, { appProbeFailures: 3 }),
    probeWorker(2),
    probeWorker(3),
    probeWorker(4),
  ];
  assert.deepEqual([...computeAppProbeIsolation(workers)], [1]);
});

test("does not isolate before the application probe threshold", () => {
  const workers = [
    probeWorker(1, { appProbeFailures: 2 }),
    probeWorker(2),
    probeWorker(3),
  ];
  assert.equal(computeAppProbeIsolation(workers).size, 0);
});

test("never isolates workers when application probe failures are shared", () => {
  const allFailing = [1, 2, 3, 4].map((id) =>
    probeWorker(id, { appProbeFailures: 5 }),
  );
  assert.equal(computeAppProbeIsolation(allFailing).size, 0);

  const half = [
    probeWorker(1, { appProbeFailures: 5 }),
    probeWorker(2, { appProbeFailures: 5 }),
    probeWorker(3),
    probeWorker(4),
  ];
  assert.equal(computeAppProbeIsolation(half).size, 0);
});

test("never isolates the only worker", () => {
  assert.equal(
    computeAppProbeIsolation([probeWorker(1, { appProbeFailures: 10 })]).size,
    0,
  );
});

test("counts only ready, undrained peers as passing", () => {
  const workers = [
    probeWorker(1, { appProbeFailures: 3 }),
    probeWorker(2, { healthy: false }),
    probeWorker(3),
    probeWorker(4),
  ];
  assert.equal(
    computeAppProbeIsolation(workers, { drained: new Set([4]) }).size,
    0,
  );
  assert.deepEqual([...computeAppProbeIsolation(workers)], [1]);
});

test("respects the minimum healthy worker count when isolating", () => {
  const workers = [
    probeWorker(1, { appProbeFailures: 3 }),
    probeWorker(2),
    probeWorker(3),
  ];
  assert.equal(computeAppProbeIsolation(workers, { minHealthy: 3 }).size, 0);
  assert.deepEqual(
    [...computeAppProbeIsolation(workers, { minHealthy: 2 })],
    [1],
  );
});

test("a passing application probe clears accumulated failures", () => {
  const worker = probeWorker(1);
  recordWorkerAppProbe(worker, false, "timeout", 1_000);
  recordWorkerAppProbe(worker, false, "timeout", 2_000);
  assert.equal(worker.appProbeFailures, 2);
  assert.equal(worker.appProbeLastError, "timeout");
  recordWorkerAppProbe(worker, true, "", 3_000);
  assert.equal(worker.appProbeFailures, 0);
  assert.equal(worker.appProbeLastOk, 3_000);
  assert.equal(worker.appProbeLastError, "");
});

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("application probe fails against a worker whose route hangs", async () => {
  await withServer(
    () => {
      // Accept the request and never answer, like a wedged hub route.
    },
    async (port) => {
      const worker = { ...probeWorker(1), host: "127.0.0.1", port };
      await checkWorkerApplication(worker);
      assert.equal(worker.appProbeFailures, 1);
      assert.match(worker.appProbeLastError, /app probe timeout/);
    },
  );
});

test("application probe passes against a responsive worker", async () => {
  await withServer(
    (req, res) => {
      assert.equal(req.headers["x-cocalc-bay-frontdoor-probe"], "1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    },
    async (port) => {
      const worker = {
        ...probeWorker(1, { appProbeFailures: 2 }),
        host: "127.0.0.1",
        port,
      };
      await checkWorkerApplication(worker);
      assert.equal(worker.appProbeFailures, 0);
      assert.ok(worker.appProbeLastOk > 0);
    },
  );
});

test("application probe treats server errors as failures", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500);
      res.end("boom");
    },
    async (port) => {
      const worker = { ...probeWorker(1), host: "127.0.0.1", port };
      await checkWorkerApplication(worker);
      assert.equal(worker.appProbeFailures, 1);
      assert.equal(worker.appProbeLastError, "app probe status 500");
    },
  );
});

test("isolation persists through drain and readiness loss until a probe passes", () => {
  const workers = [
    probeWorker(1, { appProbeFailures: 3 }),
    probeWorker(2),
    probeWorker(3),
  ];
  const [wedged] = workers;
  wedged.appProbeIsolated = nextAppProbeIsolation(
    wedged,
    computeAppProbeIsolation(workers),
  );
  assert.equal(wedged.appProbeIsolated, true);

  // Drained during a watchdog restart: no longer counted, still isolated.
  const whileDrained = computeAppProbeIsolation(workers, {
    drained: new Set([1]),
  });
  assert.equal(whileDrained.has(1), false);
  assert.equal(nextAppProbeIsolation(wedged, whileDrained), true);

  // Readiness lost: same.
  wedged.healthy = false;
  assert.equal(
    nextAppProbeIsolation(wedged, computeAppProbeIsolation(workers)),
    true,
  );

  // Only a passing application probe re-admits it.
  wedged.healthy = true;
  recordWorkerAppProbe(wedged, true, "", 10_000);
  assert.equal(
    nextAppProbeIsolation(wedged, computeAppProbeIsolation(workers)),
    false,
  );
});

test("a never-isolated worker is not isolated by stale failures alone", () => {
  const worker = probeWorker(1, { appProbeFailures: 5 });
  assert.equal(nextAppProbeIsolation(worker, new Set()), false);
});

const navigation = {
  method: "GET",
  url: "/",
  headers: {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    accept: "text/html,application/xhtml+xml",
  },
};
const apiCall = {
  method: "POST",
  url: "/api/v2/x",
  headers: {
    accept: "*/*",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  },
};

test("only page loads get the HTML unavailable page", () => {
  assert.equal(wantsHtmlPage(navigation), true);
  assert.equal(
    wantsHtmlPage({ method: "GET", headers: { accept: "text/html" } }),
    true,
  );
  assert.equal(wantsHtmlPage(apiCall), false);
  assert.equal(
    wantsHtmlPage({ method: "GET", headers: { accept: "*/*" } }),
    false,
  );
  assert.equal(
    wantsHtmlPage({
      method: "GET",
      headers: { accept: "text/html", "sec-fetch-dest": "script" },
    }),
    false,
  );
  assert.equal(
    wantsHtmlPage({ method: "POST", headers: { accept: "text/html" } }),
    false,
  );
});

test("a page load within the grace period gets a self-reloading Loading page", () => {
  const res = unavailableResponse(navigation, { now: 30_000, since: 0 });
  assert.equal(res.status, 503);
  assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["retry-after"], "3");
  assert.match(res.body, /<h1>Loading&hellip;<\/h1>/);
  assert.match(res.body, /<meta http-equiv="refresh" content="3">/);
  assert.doesNotMatch(res.body, /no healthy hub workers/);
});

test("a page load after the grace period gets a clear error page", () => {
  const res = unavailableResponse(navigation, { now: 60_000, since: 0 });
  assert.equal(res.status, 503);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["retry-after"], "30");
  assert.match(res.body, /CoCalc is temporarily unavailable/);
  assert.match(res.body, /<meta http-equiv="refresh" content="30">/);
  assert.doesNotMatch(res.body, /Loading/);
});

test("non-page requests keep the plain 503, now with Retry-After", () => {
  const res = unavailableResponse(apiCall, { now: 1000, since: 0 });
  assert.equal(res.status, 503);
  assert.equal(res.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["retry-after"], "3");
  assert.equal(res.body, "no healthy hub workers\n");
});

const neverPoll = { pollMs: 3_600_000 };

test("a held request is forwarded once a worker becomes routable", async () => {
  const worker = { worker: { id: 2 }, changed: true };
  let routable = false;
  const choose = () => (routable ? worker : undefined);
  const emitter = new EventEmitter();
  const pending = holdForWorker({}, emitter, {
    ...neverPoll,
    choose,
    timeoutMs: 10_000,
  });
  releaseHeldRequests(() => true); // still none routable: stays held
  routable = true;
  releaseHeldRequests(() => true);
  assert.deepEqual(await pending, { selected: worker });
  assert.equal(emitter.listenerCount("close"), 0);
  assert.equal(emitter.listenerCount("error"), 0);
});

test("a held request gives up after the hold time", async () => {
  const emitter = new EventEmitter();
  const started = Date.now();
  const result = await holdForWorker({}, emitter, {
    ...neverPoll,
    choose: () => undefined,
    timeoutMs: 50,
  });
  assert.deepEqual(result, { selected: undefined });
  assert.ok(Date.now() - started >= 40);
  assert.equal(emitter.listenerCount("close"), 0);
});

test("a held request ends quietly when the client goes away", async () => {
  const emitter = new EventEmitter();
  const pending = holdForWorker({}, emitter, {
    ...neverPoll,
    choose: () => ({ worker: { id: 1 }, changed: false }),
    timeoutMs: 10_000,
  });
  emitter.emit("close");
  assert.deepEqual(await pending, { aborted: true });
  // A worker appearing later must not resurrect the closed request.
  releaseHeldRequests(() => true);
  assert.equal(emitter.listenerCount("close"), 0);
});

test("a hold of 0 disables waiting", async () => {
  const result = await holdForWorker({}, new EventEmitter(), {
    ...neverPoll,
    choose: () => ({ worker: { id: 1 }, changed: false }),
    timeoutMs: 0,
  });
  assert.deepEqual(result, { selected: undefined });
});

test("held requests are released oldest first while workers are available", async () => {
  const order = [];
  let budget = 0;
  const choose = (req) => {
    if (budget <= 0) {
      return undefined;
    }
    budget -= 1;
    order.push(req.n);
    return { worker: { id: 1 }, changed: false };
  };
  const pending = [1, 2, 3].map((n) =>
    holdForWorker({ n }, new EventEmitter(), {
      ...neverPoll,
      choose,
      timeoutMs: 10_000,
    }),
  );
  budget = 2;
  releaseHeldRequests(() => true);
  assert.deepEqual(order, [1, 2]);
  budget = 1;
  releaseHeldRequests(() => true);
  assert.deepEqual(order, [1, 2, 3]);
  for (const result of await Promise.all(pending)) {
    assert.equal(result.selected.worker.id, 1);
  }
});

test("the WebSocket unavailable rejection carries Retry-After and no-store", () => {
  const raw = serializeUpgradeRejection(
    503,
    "no healthy hub workers",
    unavailableUpgradeHeaders,
  );
  const [head, body] = raw.split("\r\n\r\n");
  const lines = head.split("\r\n");
  assert.equal(lines[0], "HTTP/1.1 503 no healthy hub workers");
  assert.ok(lines.includes("Retry-After: 3"));
  assert.ok(lines.includes("Cache-Control: no-store"));
  assert.ok(lines.includes("Connection: close"));
  assert.ok(lines.includes(`Content-Length: ${Buffer.byteLength(body)}`));
  assert.equal(body, "no healthy hub workers\n");
});

test("other upgrade rejections keep their original headers", () => {
  const raw = serializeUpgradeRejection(502, "upstream hub worker failed");
  assert.doesNotMatch(raw, /Retry-After|Cache-Control/);
  assert.match(raw, /^HTTP\/1\.1 502 upstream hub worker failed\r\n/);
});

test("at most MAX_HELD_REQUESTS wait; the next one fails at once", async () => {
  const choose = () => undefined;
  const opts = { ...neverPoll, choose, timeoutMs: 10_000 };
  const emitters = [1, 2, 3].map(() => new EventEmitter());
  const held = emitters.map((emitter) => holdForWorker({}, emitter, opts));
  assert.deepEqual(await holdForWorker({}, new EventEmitter(), opts), {
    selected: undefined,
  });
  for (const emitter of emitters) {
    emitter.emit("close");
  }
  for (const result of await Promise.all(held)) {
    assert.deepEqual(result, { aborted: true });
  }
});

test("a held WebSocket whose socket errors is dropped quietly", async () => {
  const socket = new EventEmitter();
  const pending = holdForWorker({}, socket, {
    ...neverPoll,
    choose: () => undefined,
    timeoutMs: 10_000,
  });
  socket.emit("error", new Error("reset"));
  assert.deepEqual(await pending, { aborted: true });
  assert.equal(socket.listenerCount("error"), 0);
});

test("the outage clock starts at the first unroutable moment and resets on recovery", () => {
  assert.equal(noteRoutableWorkers(1000, 2), undefined);
  assert.equal(noteRoutableWorkers(2000, 0), 2000);
  assert.equal(noteRoutableWorkers(9000, 0), 2000);
  assert.equal(noteRoutableWorkers(10_000, 1), undefined);
  assert.equal(noteRoutableWorkers(11_000, 0), 11_000);
  assert.equal(noteRoutableWorkers(12_000, 4), undefined);
});

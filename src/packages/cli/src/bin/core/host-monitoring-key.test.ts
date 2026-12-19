import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  assertMonitoringListOptions,
  checkMonitoringHostRows,
  listHostsWithMonitoringKey,
  writePrivateFile,
} from "./host-monitoring-key";
import { parseMonitoringKeyExpiry } from "../commands/admin/host-monitoring-key";

function row(i: number) {
  return {
    id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
    name: `h${i}`,
    status: "running",
    funding_mode: null,
    bay_id: i % 2 ? "bay-1" : "bay-0",
  };
}

async function withFetch(
  reply: unknown,
  fn: (calls: Array<{ url: string; init: any }>) => Promise<void>,
  status = 200,
) {
  const calls: Array<{ url: string; init: any }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: `${url}`, init });
    return {
      ok: status === 200,
      status,
      json: async () => reply,
    } as any;
  }) as any;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test("a monitoring key's host list is one HTTP call with exactly [{admin_view: true}], and 501 hosts come through whole", async () => {
  const hosts = Array.from({ length: 501 }, (_, i) => row(i));
  await withFetch(hosts, async (calls) => {
    const rows = await listHostsWithMonitoringKey({
      apiBaseUrl: "https://example.test",
      apiKey: "sk-synthetic",
    });
    assert.equal(rows.length, 501);
    assert.equal(rows[500].host_id, hosts[500].id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://example.test/api/conat/hub");
    assert.equal(calls[0].init.headers.Authorization, "Bearer sk-synthetic");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      name: "hosts.listHosts",
      args: [{ admin_view: true }],
    });
  });
});

test("a malformed, truncated or non-array reply fails, never an empty or partial list", () => {
  for (const bad of [
    null,
    {},
    "x",
    [{ ...row(1), extra: 1 }],
    [{ id: row(1).id, name: "n", status: "running", bay_id: null }],
    [{ ...row(1), status: 5 }],
    [{ ...row(1), bay_id: {} }],
    [row(1), null],
  ]) {
    assert.throws(
      () => checkMonitoringHostRows(bad),
      /malformed host inventory/,
    );
  }
  assert.deepEqual(checkMonitoringHostRows([]), []);
});

test("refusals keep their code end to end (the monitor's exit code depends on it)", async () => {
  for (const code of [
    "api_key_rejected",
    "api_key_rate_limited",
    "host_inventory_incomplete",
  ]) {
    await withFetch({ error: "refused", code }, async () => {
      await assert.rejects(
        listHostsWithMonitoringKey({
          apiBaseUrl: "https://example.test",
          apiKey: "sk-synthetic",
        }),
        (err: any) => err?.code === code,
      );
    });
  }
});

test("host list with a key needs --admin-view and refuses the other options", () => {
  assertMonitoringListOptions({ adminView: true, limit: "500" });
  assert.throws(() => assertMonitoringListOptions({}), /needs --admin-view/);
  for (const flag of ["includeDeleted", "catalog", "routeHealth"]) {
    assert.throws(
      () => assertMonitoringListOptions({ adminView: true, [flag]: true }),
      /isn't available with an API key/,
    );
  }
});

test("the key and its expiry file are created 0600 and never over an existing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-monitoring-key-"));
  try {
    const path = join(dir, "key");
    writePrivateFile(path, "secret\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8"), "secret\n");
    assert.throws(() => writePrivateFile(path, "other\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the mint's expiry is at most 90 days", () => {
  const now = Date.UTC(2027, 0, 1);
  assert.equal(
    parseMonitoringKeyExpiry("90d", now).valueOf(),
    now + 90 * 86_400_000,
  );
  assert.equal(
    parseMonitoringKeyExpiry("12h", now).valueOf(),
    now + 12 * 3_600_000,
  );
  for (const bad of ["91d", "0d", "1y", "", "90"]) {
    assert.throws(() => parseMonitoringKeyExpiry(bad, now));
  }
});

async function runCli(args: string[], reply: unknown) {
  const home = mkdtempSync(join(tmpdir(), "host-monitoring-cli-"));
  const keyFile = join(home, "key");
  writePrivateFile(keyFile, "sk-cocalc-v2.synthetic.secret\n");
  const entrypoint = resolve(__dirname, "../cocalc.js");
  // (fetch is the only network: one request, to the hub route; a session
  //  or Conat connection would need something else and fail the run)
  const fixture = `
    const assert = require('node:assert/strict');
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      assert.equal(calls, 1);
      assert.equal(String(url), 'https://monitor.test/api/conat/hub');
      assert.deepEqual(JSON.parse(init.body), {name: 'hosts.listHosts', args: [{admin_view: true}]});
      return new Response(JSON.stringify(${JSON.stringify(reply)}));
    };
    process.on('exit', () => { if (calls !== 1) process.stderr.write('fetch calls: ' + calls + '\\n'); });
    process.argv.splice(1, 0, ${JSON.stringify(entrypoint)});
    require(${JSON.stringify(entrypoint)});
  `;
  try {
    return await promisify(execFile)(
      process.execPath,
      [
        "-e",
        fixture,
        "--",
        "--api",
        "https://monitor.test",
        "--api-key-file",
        keyFile,
        "--no-daemon",
        ...args,
      ],
      {
        timeout: 20_000,
        cwd: resolve(__dirname, "../../.."),
        env: { PATH: process.env.PATH, HOME: home },
      },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("the CLI with --api-key-file lists hosts over HTTP only (no session, no Conat)", async () => {
  const hosts = Array.from({ length: 3 }, (_, i) => row(i));
  const { stdout } = await runCli(
    ["host", "list", "--admin-view", "--json"],
    hosts,
  );
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.equal(out.data.length, 3);
  assert.equal(out.data[0].host_id, hosts[0].id);
});

test("the CLI exits non-zero with the refusal's code, and 2 for an unsupported flag", async () => {
  await assert.rejects(
    runCli(["host", "list", "--admin-view", "--json"], {
      error:
        "must be signed in and MUST provide an api key (cookies are not allowed)",
      code: "api_key_rejected",
    }),
    (err: any) =>
      err.code === 1 && /api_key_rejected/.test(`${err.stdout}${err.stderr}`),
  );
  await assert.rejects(
    runCli(["host", "list", "--admin-view", "--include-deleted", "--json"], []),
    (err: any) => err.code === 2,
  );
});

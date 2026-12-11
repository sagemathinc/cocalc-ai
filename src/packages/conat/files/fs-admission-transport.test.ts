/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// C2 end to end: a real conat server, fsServer and fsClient.

import { setServiceAdmissionLimitOverrides } from "@cocalc/conat/admission/limits";
import { Client, connect } from "../core/client";
import { ConatServer, init } from "../core/server";
import {
  fsClient,
  fsServer,
  isRetryLaterRefusal,
  retryAdmissionRefusal,
} from "./fs";
import { FS_ADMISSION_RETRY_AFTER_MS } from "./fs-admission";

const project_id = "00000000-0000-4000-8000-000000000002";
const subject = `fs.project-${project_id}`;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe("fs admission through the transport (C2)", () => {
  let filesystem: Awaited<ReturnType<typeof fsServer>> | undefined;
  afterEach(async () => {
    setServiceAdmissionLimitOverrides({});
    filesystem?.close();
    filesystem = undefined;
    Client.closeAllForTests();
    await ConatServer.closeAllForTests();
  });

  async function fixture() {
    const slow = gate();
    const calls: string[] = [];
    const server = init({
      port: 0,
      getUser: async () => ({ hub_id: "service" }),
      isAllowed: async () => true,
    });
    const service = connect({ address: server.address(), noCache: true });
    await service.waitUntilSignedIn({ timeout: 5000 });
    filesystem = await fsServer({
      service: "fs",
      project_id,
      client: service,
      fs: async () =>
        ({
          stat: async (path: string) => {
            calls.push(`stat ${path}`);
            if (path === "slow") await slow.opened;
            return { size: 1 };
          },
          ripgrep: async () => {
            calls.push("ripgrep");
            await slow.opened;
            return { stdout: "", stderr: "", code: 0 };
          },
          constants: async () => ({}),
        }) as any,
      jupyter: {
        importIpynb: async () => ({ ipynb: {} }),
        saveIpynb: async () => ({ ipynb: {}, bytes: 0, converted: false }),
      },
    });
    const connection = connect({ address: server.address(), noCache: true });
    await connection.waitUntilSignedIn({ timeout: 5000 });
    return {
      slow,
      calls,
      connection,
      fs: fsClient({ client: connection, subject, timeout: 10_000 }),
    };
  }

  it("carries code 429 and retry_after_ms to the caller", async () => {
    setServiceAdmissionLimitOverrides({ fs_project_max_active: 1 });
    const { slow, connection } = await fixture();
    const raw = connection.call<any>(subject, { timeout: 5000 });
    const busy = raw.stat("slow");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const err = await raw.stat("other").catch((err) => err);
    expect(`${err.code}`).toBe("429");
    expect(err.retry_after_ms).toBe(FS_ADMISSION_RETRY_AFTER_MS);
    expect(isRetryLaterRefusal(err)).toBe(true);
    slow.open();
    await busy;
  });

  it("fsClient retries a refused call, which never ran, until a slot frees", async () => {
    setServiceAdmissionLimitOverrides({ fs_project_max_active: 1 });
    const { slow, calls, fs } = await fixture();
    const busy = fs.stat("slow");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const waiting = fs.stat("next");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // refused at least once, and the refused attempt didn't run
    expect(calls).toEqual(["stat slow"]);
    slow.open();
    await busy;
    await expect(waiting).resolves.toMatchObject({ size: 1 });
    expect(calls).toEqual(["stat slow", "stat next"]);
  }, 20_000);

  it("keeps long-running calls out of the ordinary budget", async () => {
    setServiceAdmissionLimitOverrides({
      fs_project_max_active: 2,
      fs_project_max_active_long: 2,
    });
    const { slow, calls, fs } = await fixture();
    const searches = [fs.ripgrep("x", "."), fs.ripgrep("y", ".")];
    await new Promise((resolve) => setTimeout(resolve, 50));
    // both long slots are taken, and a stat still goes straight through
    const started = Date.now();
    await expect(fs.stat("quick")).resolves.toMatchObject({ size: 1 });
    expect(Date.now() - started).toBeLessThan(FS_ADMISSION_RETRY_AFTER_MS);
    expect(calls.filter((c) => c === "ripgrep")).toHaveLength(2);
    slow.open();
    await Promise.all(searches);
  });
});

describe("retryAdmissionRefusal", () => {
  const refusal = () =>
    Object.assign(new Error("busy"), { code: 429, retry_after_ms: 1000 });

  it("gives up after a bounded number of retries, with the last refusal", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const err = await retryAdmissionRefusal(
      async () => {
        attempts += 1;
        throw refusal();
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    ).catch((err) => err);
    expect(err).toMatchObject({ code: 429, retry_after_ms: 1000 });
    expect(attempts).toBe(4);
    // backoff grows with each attempt (plus up to 250 ms of jitter)
    expect(sleeps).toHaveLength(3);
    sleeps.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(1000 * (i + 1));
      expect(ms).toBeLessThan(1000 * (i + 1) + 250);
    });
  });

  it("doesn't retry a 429 without retry_after_ms, or any other error", async () => {
    for (const error of [
      Object.assign(new Error("capacity"), { code: 429 }),
      Object.assign(new Error("gone"), { code: "ENOENT" }),
    ]) {
      let attempts = 0;
      await expect(
        retryAdmissionRefusal(
          async () => {
            attempts += 1;
            throw error;
          },
          { sleep: async () => {} },
        ),
      ).rejects.toBe(error);
      expect(attempts).toBe(1);
    }
  });
});

describe("fsClient's retry wrapper keeps the client an ordinary object", () => {
  it("passes through inherited methods and overrides, and still retries remote calls", async () => {
    const calls: string[] = [];
    let refuse = 1;
    const fakeClient: any = {
      call: () =>
        new Proxy(
          { subject: "fs.project-x" },
          {
            get: (target, name) => {
              const s = target[String(name)];
              if (s !== undefined) return s;
              if (typeof name !== "string" || name == "then") return undefined;
              return async (...args) => {
                calls.push(name);
                if (name === "exists" && refuse-- > 0) {
                  throw Object.assign(new Error("busy"), {
                    code: 429,
                    retry_after_ms: 1,
                  });
                }
                return args.length;
              };
            },
          },
        ),
    };
    const fs: any = fsClient({ client: fakeClient, subject: "fs.project-x" });
    expect(String(fs)).toBe("[object Object]");
    expect(`${fs}`).toBe("[object Object]");
    expect(fs.constructor).toBe(Object);
    expect(typeof fs.hasOwnProperty).toBe("function");
    // a synthesized remote method is retried after an admission refusal
    await expect(fs.exists("a")).resolves.toBe(1);
    expect(calls).toEqual(["exists", "exists"]);
  });
});

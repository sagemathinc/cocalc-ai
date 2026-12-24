/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { delay } from "awaiting";
import { Client, connect } from "./client";
import { ConatServer, init } from "./server";
import { unsentCounts } from "./unsent";

const MB = 1024 * 1024;

describe("unsentCounts", () => {
  it("adds up packets of any kind and what the WebSocket holds", () => {
    expect(unsentCounts(undefined, undefined)).toEqual({
      packets: 0,
      bytes: 0,
    });
    expect(
      unsentCounts([{ data: "text" }, { data: Buffer.alloc(10) }, {}], {
        bufferedAmount: 100,
      }),
    ).toEqual({ packets: 3, bytes: 114 });
  });
});

// Real WebSockets over loopback, where one end stops reading.
describe("unsent bytes of a connection whose other end does not read", () => {
  afterEach(async () => {
    Client.closeAllForTests();
    await ConatServer.closeAllForTests();
  });

  async function until(f: () => boolean) {
    for (let i = 0; i < 400 && !f(); i++) await delay(25);
    expect(f()).toBe(true);
  }

  async function fixture() {
    const server = init({ port: 0 });
    const client = connect({ address: server.address(), noCache: true });
    await client.waitUntilSignedIn({ timeout: 5000 });
    // the TCP connections of the two ends
    const clientEnd = (client.conn.io.engine.transport as any).ws._socket;
    const serverEnd = (server as any).sockets[client.conn.id!].conn.transport
      .socket._socket;
    // what signing in still sends
    await until(() => client.getUnsentCounts().bytes === 0);
    await until(() => server.getUnsentCounts().bytes === 0);
    return { server, client, clientEnd, serverEnd };
  }

  it("counts them in the client", async () => {
    const { client, serverEnd } = await fixture();
    serverEnd.pause();
    const data = Buffer.alloc(40 * MB);
    const failed = client
      .publish("test.unsent", data, { confirm: true, timeout: 500 })
      .catch((err) => err);
    expect(await failed).toMatchObject({ code: 408 });
    // Some of it is in the buffers of the operating system. The rest stays,
    // although the publish has timed out.
    expect(client.getUnsentCounts().bytes).toBeGreaterThan(20 * MB);
    serverEnd.resume();
    await until(() => client.getUnsentCounts().bytes === 0);
  });

  it("counts them in the server", async () => {
    const { server, client, clientEnd } = await fixture();
    const subscription = await client.subscribe("test.unsent");
    const sender = connect({ address: server.address(), noCache: true });
    await sender.waitUntilSignedIn({ timeout: 5000 });
    await until(() => server.getUnsentCounts().bytes === 0);
    expect(server.getUnsentCounts()).toEqual({
      connections: 2,
      packets: 0,
      bytes: 0,
      largestBytes: 0,
    });
    clientEnd.pause();
    await sender.publish("test.unsent", Buffer.alloc(40 * MB));
    await until(() => server.getUnsentCounts().bytes > 20 * MB);
    const { bytes, largestBytes } = server.getUnsentCounts();
    expect(largestBytes).toBeLessThanOrEqual(bytes);
    expect(largestBytes).toBeGreaterThan(20 * MB);
    clientEnd.resume();
    await subscription.next();
    await until(() => server.getUnsentCounts().bytes === 0);
  });
});

/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import type { AddressInfo } from "node:net";
import express from "express";

import initEssentialRedirect, { essentialRedirect } from "./essential-redirect";

const ID = "11111111-1111-4111-8111-111111111111";
const FILES = `/projects/${ID}/files/`;
const P = `/essential/projects/${ID}`;

test.each([
  ["/essential", "/projects"],
  ["/essential/", "/projects"],
  ["/essential/projects", "/projects"],
  ["/essential/notifications", "/projects"],
  ["/static/ultralite.html", "/projects"],
  ["/essential/docs", "/docs"],
  ["/essential/docs/jupyter/use-jupyter", "/docs/jupyter/use-jupyter"],
  [P, FILES],
  [`${P}/terminal`, FILES],
  [`${P}/settings`, `/projects/${ID}/settings`],
  [`${P}/codex`, FILES],
  [`${P}/files`, FILES],
  [`${P}/files/home/user/a%5Cb.txt`, `${FILES}home/user/a%5Cb.txt`],
  [`${P}/files/`, FILES],
  [`${P}/files/home/user/a.txt`, `${FILES}home/user/a.txt`],
  [`${P}/files/home/user/b/`, `${FILES}home/user/b/`],
  [
    `${P}/files/home/user/a%20%23%3F%25.txt`,
    `${FILES}home/user/a%20%23%3F%25.txt`,
  ],
  [`${P}/files/home/user/%C3%BC.txt`, `${FILES}home/user/%C3%BC.txt`],
])("%s goes to %s", (path, expected) => {
  expect(essentialRedirect(path, "/")).toBe(expected);
  expect(essentialRedirect(path, "/base")).toBe(`/base${expected}`);
  expect(essentialRedirect(path, "/base/")).toBe(`/base${expected}`);
});

test.each([
  "/essential//evil.example.com",
  "/essential/%2F%2Fevil.example.com",
  "/essential/https://evil.example.com/",
  "/essential/https%3A%2F%2Fevil.example.com",
  "/essential/\\evil.example.com",
  "/essential/%5C%5Cevil.example.com",
  "/essential/docs//evil.example.com",
  "/essential/docs/%2F%2Fevil.example.com",
  "/essential/projects//evil.example.com/files/x",
  "/essential/projects/not-a-project/files/x",
  "/essential/%",
  "/essential/%E0%A4%A",
  "/essential/%0d%0aLocation:%20https:%2F%2Fevil.example.com",
  `${P}/files//evil.example.com//x`,
  `${P}/files/%2F%2Fevil.example.com`,
  `${P}/files/https://evil.example.com/x`,
  `${P}/files/../../../../evil`,
  `${P}/files/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil`,
  `${P}/files/..%2F..%2F..%2F..%2Fevil`,
  `${P}/files/a%0d%0aSet-Cookie:%20x`,
  "/static/ultralite.html//evil.example.com",
])("%s stays on this site", (path) => {
  for (const base of ["/", "/base"]) {
    const target = essentialRedirect(path, base);
    const url = new URL(target, "https://site.example.com/essential/x");
    expect(url.origin).toBe("https://site.example.com");
    expect(url.pathname).toBe(target);
    expect(target).toMatch(
      base === "/"
        ? /^\/(projects|docs)(\/|$)/
        : /^\/base\/(projects|docs)(\/|$)/,
    );
    expect(target).not.toMatch(/\/\/|\\|[\r\n]/);
  }
});

const THREAD = "22222222-2222-4222-8222-222222222222";
const CHAT = { path: "/home/user/a.chat", thread: THREAD };

test("a conversation goes to its chat file and thread", () => {
  const to = (query: Record<string, unknown>) =>
    essentialRedirect(`${P}/codex/chat`, "/base", query);
  const files = `/base${FILES}`;
  expect(to(CHAT)).toBe(`${files}home/user/a.chat#thread=${THREAD}`);
  expect(to({ ...CHAT, thread: "legacy-thread-0" })).toBe(
    `${files}home/user/a.chat#thread=legacy-thread-0`,
  );
  // the query is already decoded: "%25" is part of the name
  expect(to({ ...CHAT, path: "/home/user/50%25 off.chat" })).toBe(
    `${files}home/user/50%2525%20off.chat#thread=${THREAD}`,
  );
  expect(to({ ...CHAT, path: "//evil.example.com//./../../b.chat" })).toBe(
    `${files}b.chat#thread=${THREAD}`,
  );
  for (const query of [
    {},
    { path: CHAT.path },
    { thread: THREAD },
    { ...CHAT, path: [CHAT.path, CHAT.path] },
    { ...CHAT, thread: [THREAD, THREAD] },
    { ...CHAT, path: "/home/user/a.txt" },
    { ...CHAT, thread: "" },
    { ...CHAT, thread: "a#b" },
    { ...CHAT, thread: "a&chat=1" },
    { ...CHAT, thread: "a\r\nSet-Cookie: x" },
    { ...CHAT, thread: `${THREAD}\n` },
    { ...CHAT, thread: "a".repeat(201) },
  ]) {
    expect(to(query)).toBe(files);
  }
});

test("through express, with a base path", async () => {
  const app = express();
  const router = express.Router();
  initEssentialRedirect(router, "/base");
  app.use("/base", router);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const to = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/base${path}`, {
        redirect: "manual",
      });
      return [response.status, response.headers.get("location")];
    };
    const query = "path=%2Fhome%2Fuser%2F50%25+off.chat";
    expect(await to(`${P}/codex/chat?${query}&thread=${THREAD}`)).toEqual([
      302,
      `/base${FILES}home/user/50%25%20off.chat#thread=${THREAD}`,
    ]);
    expect(
      await to(`${P}/codex/chat?${query}&thread=${THREAD}&thread=x`),
    ).toEqual([302, `/base${FILES}`]);
    expect(await to(`${P}/files/home/user/a%20b%23.txt`)).toEqual([
      302,
      `/base${FILES}home/user/a%20b%23.txt`,
    ]);
    expect(await to("/static/ultralite.html")).toEqual([302, "/base/projects"]);
    expect(await to("/essential")).toEqual([302, "/base/projects"]);
    expect((await to("/essentials"))[0]).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

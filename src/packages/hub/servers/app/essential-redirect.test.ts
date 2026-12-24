/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { essentialRedirect } from "./essential-redirect";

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
  [`${P}/files`, FILES],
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

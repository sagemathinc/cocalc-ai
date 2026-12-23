/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What listR2ObjectKeys makes of R2's answers. The backups of bays and projects and
// the external inbox rely on it as it is, also on what it lets pass.

import { EventEmitter } from "node:events";
import https from "node:https";
import { listR2ObjectKeys } from "./r2";

const auth = {
  endpoint: "https://r2.example.com",
  accessKey: "ak",
  secretKey: "sk",
  bucket: "b",
};
let answers: string[];
let asked: Record<string, string>[];
let request: jest.SpyInstance;
beforeEach(() => {
  asked = [];
  request = jest
    .spyOn(https, "request")
    .mockImplementation((opts: any, done: any) => {
      asked.push(
        Object.fromEntries(new URL(`https://x${opts.path}`).searchParams),
      );
      expect(opts.headers).not.toHaveProperty("x-amz-security-token");
      const req: any = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        const res: any = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        setImmediate(() => {
          done(res);
          res.emit("data", Buffer.from(answers.shift()!));
          res.emit("end");
        });
      };
      return req;
    });
});
afterEach(() => request.mockRestore());

const list = (keys: string[], rest = "<IsTruncated>false</IsTruncated>") =>
  `<ListBucketResult>${keys
    .map((key) => `<Contents><Key>${key}</Key></Contents>`)
    .join("")}${rest}</ListBucketResult>`;
const more = (token: string) =>
  `<IsTruncated>true</IsTruncated><NextContinuationToken>${token}</NextContinuationToken>`;

test("all pages, or as many keys as asked for", async () => {
  answers = [list(["p/a%20b", "p/c"], more("t&amp;1")), list(["p/d"])];
  expect(await listR2ObjectKeys({ auth, prefix: "p/" })).toEqual([
    "p/a b",
    "p/c",
    "p/d",
  ]);
  const query = { "list-type": "2", "encoding-type": "url", prefix: "p/" };
  expect(asked).toEqual([query, { ...query, "continuation-token": "t&1" }]);
  asked = [];
  answers = [list(["p/a", "p/b"], more("t1")), list(["p/c", "p/d"])];
  expect(await listR2ObjectKeys({ auth, prefix: "p/", limit: 3 })).toEqual([
    "p/a",
    "p/b",
    "p/c",
  ]);
  expect(asked.map((q) => q["max-keys"])).toEqual(["3", "1"]);
  expect(await listR2ObjectKeys({ auth, limit: 0 })).toEqual([]);
});

test("an answer that isn't a list, or says nothing about its end, is no error", async () => {
  for (const [answer, keys] of [
    ["", []],
    ["<html>busy</html>", []],
    ["<ListBucketResult></ListBucketResult>", []],
    [list(["another/prefix"], ""), ["another/prefix"]],
    [list(["p/a"]).slice(0, -30), ["p/a"]],
  ] as [string, string[]][]) {
    answers = [answer];
    expect(await listR2ObjectKeys({ auth, prefix: "p/" })).toEqual(keys);
  }
  answers = [list(["p/a"], "<IsTruncated>true</IsTruncated>")];
  await expect(listR2ObjectKeys({ auth, prefix: "p/" })).rejects.toThrow(
    "truncated without continuation token",
  );
});

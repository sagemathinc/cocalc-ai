/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { EventEmitter } from "node:events";

import type { RuntimePackage } from "@cocalc/comm/project-status/types";

const projectInfo: any = new EventEmitter();
projectInfo.start = jest.fn();
let missing: RuntimePackage[] = [];

jest.mock("../project-info", () => ({
  get_ProjectInfoServer: () => projectInfo,
}));
jest.mock("../runtime-bootstrap", () => ({
  getRuntimePackagesNotInstalled: jest.fn(async () => missing),
}));
jest.mock("@cocalc/conat/project/project-status", () => ({
  createPublisher: jest.fn(),
}));
jest.mock("@cocalc/project/conat/connection", () => ({
  getIdentity: jest.fn(),
}));

import { ProjectStatusServer } from "./server";

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("packages that couldn't be installed", () => {
  let now = 1_800_000_000_000;
  let server: ProjectStatusServer;
  let alerts: any[];

  async function info(seconds: number) {
    now += seconds * 1000;
    projectInfo.emit("info", {
      timestamp: now,
      disk_usage: { project: { free: 10_000, usage: 1 }, tmp: { usage: 0 } },
      processes: {},
    });
    await flush();
  }

  beforeEach(() => {
    jest.spyOn(Date, "now").mockImplementation(() => now);
    projectInfo.removeAllListeners();
    server = new ProjectStatusServer();
    server.on("status", (status) => (alerts = status.alerts));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("are an alert from the first status on, which ends once they are there", async () => {
    missing = ["sudo"];
    await server.start();
    expect(alerts).toEqual([{ type: "runtime-packages", packages: ["sudo"] }]);
    await info(5);
    expect(alerts).toHaveLength(1);

    missing = [];
    await info(61);
    await info(5);
    expect(alerts).toEqual([]);
  });

  it("are no alert if nothing is missing", async () => {
    missing = [];
    await server.start();
    await info(61);
    await info(5);
    expect(alerts).toEqual([]);
  });
});

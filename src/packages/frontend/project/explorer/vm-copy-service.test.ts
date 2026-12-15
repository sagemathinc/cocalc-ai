/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { EventEmitter } from "events";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  startVmCopy,
  parseDuBytes,
  parseRsyncProgress,
  remoteDirectory,
  shellQuote,
  vmCopyRsyncArgs,
} from "./vm-copy-service";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: { project_client: {} },
}));

describe("copying files between a project and a VM", () => {
  it("copies project files into a folder on the VM with rsync over the VM's alias", () => {
    const args = vmCopyRsyncArgs({
      direction: "to-vm",
      alias: "gpu-vm",
      sources: ["/home/user/data", "/home/user/my notes.txt"],
      destination: "~/incoming",
    });
    // -s: remote paths verbatim (no remote shell), so spaces are safe
    expect(args.slice(0, 2)).toEqual(["-a", "-s"]);
    expect(args).toContain("--info=progress2");
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "/home/user/data",
      "/home/user/my notes.txt",
      "gpu-vm:incoming/",
    ]);
    // the VM's home
    expect(
      vmCopyRsyncArgs({
        direction: "to-vm",
        alias: "gpu-vm",
        sources: ["a"],
        destination: "",
      }).pop(),
    ).toBe("gpu-vm:");
  });

  it("copies paths on the VM into a project folder", () => {
    const args = vmCopyRsyncArgs({
      direction: "from-vm",
      alias: "gpu-vm",
      sources: ["checkpoints/final", " results.csv "],
      destination: "/home/user/project",
    });
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "gpu-vm:checkpoints/final",
      "gpu-vm:results.csv",
      "/home/user/project/",
    ]);
  });

  it("never lets a path or alias become an rsync option", () => {
    const args = vmCopyRsyncArgs({
      direction: "to-vm",
      alias: "vm",
      sources: ["-e evil"],
      destination: "",
    });
    expect(args).toContain("./-e evil");
    for (const alias of ["-oProxyCommand=x", "a b", "a:b", ""]) {
      expect(() =>
        vmCopyRsyncArgs({
          direction: "to-vm",
          alias,
          sources: ["a"],
          destination: "",
        }),
      ).toThrow("invalid VM alias");
    }
    expect(() =>
      vmCopyRsyncArgs({
        direction: "to-vm",
        alias: "vm",
        sources: ["a\nb"],
        destination: "",
      }),
    ).toThrow("invalid path");
    expect(() =>
      vmCopyRsyncArgs({
        direction: "to-vm",
        alias: "vm",
        sources: [],
        destination: "",
      }),
    ).toThrow("nothing to copy");
  });

  it("reads rsync's progress, using the latest record", () => {
    expect(
      parseRsyncProgress(
        "      32,768   1%    1.00MB/s    0:00:30\r  1,234,567  45%   10.52MB/s    0:00:03 (xfr#2, to-chk=0/3)",
      ),
    ).toEqual({
      bytes: 1234567,
      percent: 45,
      rate: "10.52MB/s",
      eta: "0:00:03",
    });
    expect(parseRsyncProgress("sending incremental file list")).toBeUndefined();
  });

  it("reads sizes, quotes remote paths and normalizes the VM folder", () => {
    expect([
      ...parseDuBytes("4096\tdata\n12\tmy notes.txt\n").entries(),
    ]).toEqual([
      ["data", 4096],
      ["my notes.txt", 12],
    ]);
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(remoteDirectory("~/")).toBe("");
    expect(remoteDirectory(" out ")).toBe("out/");
  });
});

it("ignores progress that arrives after the copy finished", () => {
  const stream = new EventEmitter();
  (webapp_client.project_client as any).execStream = () => stream;
  const progress: number[] = [];
  const done = jest.fn();
  startVmCopy({
    project_id: "p",
    args: ["-a"],
    onProgress: (p) => progress.push(p.percent),
    onDone: done,
  });
  stream.emit("stdout", "  1,000  40%   1.00MB/s    0:00:01");
  stream.emit("done", { exit_code: 0 });
  // seen live: a late chunk moved the bar back from 100% to 79%
  stream.emit("stdout", "  2,000  79%   1.00MB/s    0:00:01");
  expect(progress).toEqual([40]);
  expect(done).toHaveBeenCalledTimes(1);
  expect(done).toHaveBeenCalledWith({ ok: true });
});

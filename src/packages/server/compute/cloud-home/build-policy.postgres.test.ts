/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which builds of sb-cloud may clean up, by what they say themselves, and what is recorded
// of a server's.

let mockPinned: string;
jest.mock("./sb-cloud-binary", () => ({
  ...jest.requireActual("./sb-cloud-binary"),
  pinnedSbCloudBinary: async () => ({ sha256: mockPinned }),
  sbCloudBinaryPath: () => "/opt/sb-cloud",
}));

import * as serverSettings from "@cocalc/database/settings/server-settings";
import {
  FAKE_BUILD,
  firstServer,
  nextServer,
  placement,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import {
  buildCanCleanUp,
  forgetBuildAnswers,
  keepsLastSaves,
  recordServerBuild,
} from "./build-policy";
import type { HubSbCloudResult } from "./hub-run";
import { ensureCloudVolume } from "./volumes";

useCloudHomeDatabase();

/** the last 3 versions, whatever their age, and nothing else */
const LAST_3 = {
  cli_flags: ["--no-lock-age"],
  daily: 0,
  grace_hours: 48,
  hourly: 0,
  last: 3,
  monthly: 0,
  policy: "home",
  v: 2,
  weekly: 0,
};
const exited = (stdout: string, exit_code = 0): HubSbCloudResult => ({
  kind: "exited",
  exit_code,
  stdout,
  stdout_cut: false,
});
const site = (managed_vm_home_cleanup: string) =>
  jest
    .spyOn(serverSettings, "getServerSettings")
    .mockResolvedValue({ managed_vm_home_cleanup } as any);
beforeEach(() => {
  mockPinned = FAKE_BUILD;
  process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
  forgetBuildAnswers();
  site("look");
});
afterEach(() => {
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  jest.restoreAllMocks();
});

describe("what it says", () => {
  const says = (change: object) =>
    keepsLastSaves(`${JSON.stringify({ ...LAST_3, ...change })}\n`);

  test("the last 3 saves, or a longer grace", () => {
    expect(says({})).toBe(true);
    expect(says({ grace_hours: 72 })).toBe(true);
    expect(says({ cli_flags: ["--other", "--no-lock-age"] })).toBe(true);
  });
  test.each([
    [{ last: 2 }],
    [{ last: 4 }],
    [{ last: "3" }],
    [{ hourly: 1 }],
    [{ daily: 7 }],
    [{ weekly: 1 }],
    [{ monthly: 1 }],
    [{ v: 3 }],
    [{ policy: "other" }],
    [{ grace_hours: 47 }],
    [{ grace_hours: undefined }],
    [{ grace_hours: "48" }],
    [{ cli_flags: [] }],
    [{ cli_flags: "--no-lock-age" }],
    [{ yearly: 0 }],
    [{ weekly: undefined }],
  ])("not %j", (change) => expect(says(change)).toBe(false));
  test("not anything else", () => {
    for (const text of ["", "null", "3", "[]", "error: no such option"]) {
      expect(keepsLastSaves(text)).toBe(false);
    }
  });
});

describe("asking it", () => {
  test("once for a build, without a volume or a secret", async () => {
    const run = jest.fn(async (_: any) => exited(JSON.stringify(LAST_3)));
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(true);
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({
      kind: "policy",
      command: ["/opt/sb-cloud", "forget", "--show-policy", "home", "--json"],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    });
    expect(Object.keys(run.mock.calls[0][0].env)).toEqual(["PATH"]);
  });

  test("a no is asked again after 10 minutes", async () => {
    const now = jest.spyOn(Date, "now");
    const began = Date.now();
    const run = jest.fn(async (_: any) => exited("", 2));
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(false);
    run.mockResolvedValue(exited(JSON.stringify(LAST_3)));
    now.mockReturnValue(began + 9 * 60_000);
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(false);
    now.mockReturnValue(began + 11 * 60_000);
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  test("no: a run that didn't end well, or can't be made", async () => {
    const good = JSON.stringify(LAST_3);
    for (const run of [
      async () => exited(good, 1),
      async () => ({ ...exited(good), stdout_cut: true }) as HubSbCloudResult,
      async () => ({ kind: "timeout", stdout_cut: false }) as HubSbCloudResult,
      async () => ({ kind: "busy" }) as HubSbCloudResult,
      async () => {
        throw new Error("no such file");
      },
    ]) {
      forgetBuildAnswers();
      expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(false);
    }
    const run = jest.fn(async (_: any) => exited(good));
    // another build than the hub's
    forgetBuildAnswers();
    expect(await buildCanCleanUp("e".repeat(64), run)).toBe(false);
    // a hub that may not run it at all
    delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
    expect(await buildCanCleanUp(FAKE_BUILD, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a server's build", () => {
  test("is recorded for that server only, and never stops a start", async () => {
    const { vm, volume, server } = await firstServer();
    await ensureCloudVolume({ instance: server.instance, placement });
    const { id } = await volumeOf(vm);
    const run = async () => exited(JSON.stringify(LAST_3));
    await buildCanCleanUp(FAKE_BUILD, run);
    await recordServerBuild(id, server.instance, FAKE_BUILD);
    const first = {
      instance: server.instance,
      sha256: FAKE_BUILD,
      cleans_up: true,
    };
    expect((await volumeOf(vm)).sb_cloud_build).toEqual(first);
    // (it isn't asked for by a start if the site doesn't clean up)
    site("no");
    await recordServerBuild(id, server.instance, FAKE_BUILD);
    expect((await volumeOf(vm)).sb_cloud_build?.cleans_up).toBe(false);
    site("yes");
    // the next server has one that can't
    const next = await nextServer(vm, volume);
    mockPinned = "e".repeat(64);
    delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
    // (the old one's hub comes late)
    await recordServerBuild(id, server.instance, FAKE_BUILD);
    await recordServerBuild(id, next.instance, mockPinned);
    expect((await volumeOf(vm)).sb_cloud_build).toEqual({
      instance: next.instance,
      sha256: mockPinned,
      cleans_up: false,
    });
    await recordServerBuild(id, server.instance, FAKE_BUILD);
    expect((await volumeOf(vm)).sb_cloud_build?.instance).toBe(next.instance);
    // no such volume: nothing is thrown
    await recordServerBuild(vm.id, next.instance, mockPinned);
  });
});

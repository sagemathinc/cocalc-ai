/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restoring and saving a VM's /home, on a real database and with the real commands
// in a real shell. The stand-ins are in __tests__/fake-vm.ts.

import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getPool } from "@cocalc/server/test";
import {
  auditActions,
  FakeR2,
  FakeServer,
  firstServer,
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import { ComputeWorkLeaseLostError } from "../work-lease";
import {
  cloudHomeSaveHealth,
  nextSaveAt,
  SAVE_INTERVAL_MS,
  SAVE_OVERDUE_MS,
  SAVE_RETRY_MS,
} from "./policy";
import { restoreCloudHome, saveCloudHome } from "./run";
import { runCloudStorageMeter } from "./storage-meter";
import { sbCloudRunCommand } from "./vm-commands";

/** of this site */
let setting: { managed_vm_home_max_added_gb_per_day?: string } = {};
jest.mock("@cocalc/database/settings/server-settings", () => {
  const real = jest.requireActual("@cocalc/database/settings/server-settings");
  return {
    ...real,
    getServerSettings: async () => ({
      ...(await real.getServerSettings()),
      ...setting,
    }),
  };
});

useCloudHomeDatabase();

const RESTORED = { kind: "restored" };
const SAVED = { kind: "saved" };
const start = (server: FakeServer) => restoreCloudHome(server, placement);
const ops = (volume: FakeR2) => volume.runs.map(({ op }) => op);
const SNAP = "ab".repeat(32);
/** The stand-in has another save, which isn't in a folder. */
const newHead = (volume: FakeR2) => {
  volume.head = { generation: volume.head!.generation + 1, snapshot: SNAP };
  return volume.head;
};
const OPENING = { kind: "unknown", reason: "opening" } as const;

/** A VM whose first server started with an empty /home and saved one file. */
async function saved() {
  const s = await firstServer();
  expect(await start(s.server)).toEqual(RESTORED);
  s.server.write("notes.txt", "hello");
  expect(await saveCloudHome(s.server, "timer")).toEqual(SAVED);
  return s;
}

describe("starting", () => {
  test("a new volume: its repository is created, and /home starts empty", async () => {
    const { vm, volume, server } = await firstServer();
    expect(await start(server)).toEqual(RESTORED);
    expect(ops(volume)).toEqual(["init"]);
    expect(server.installs).toHaveLength(1);
    expect(await volumeOf(vm)).toMatchObject({
      state: "ready",
      restored_instance: server.instance,
      head_generation: null,
    });
    expect(await auditActions((await volumeOf(vm)).id)).toEqual([
      "cloud_home_restored",
    ]);
  });

  test("how long it took, how much it was and where is recorded, for each restore and save", async () => {
    const { vm, volume, server } = await saved();
    const next = await nextServer(vm, volume);
    Object.assign(next, { at: { provider: "nebius", vm_region: "eu-north1" } });
    expect(await start(next)).toEqual(RESTORED);
    const { rows } = await getPool().query(
      `SELECT action, details FROM compute_resource_events
        WHERE resource_id=$1 AND details->>'took_ms' IS NOT NULL ORDER BY created_at`,
      [(await volumeOf(vm)).id],
    );
    const { home_bytes } = await volumeOf(vm);
    const took_ms = expect.any(Number);
    expect(rows).toEqual([
      {
        action: "cloud_home_restored",
        details: { instance: server.instance, took_ms, drive_region: "enam" },
      },
      {
        action: "cloud_home_saved",
        details: {
          instance: server.instance,
          trigger: "timer",
          took_ms,
          added_bytes: 7,
          files_bytes: home_bytes,
          drive_region: "enam",
        },
      },
      {
        action: "cloud_home_restored",
        details: {
          instance: next.instance,
          provider: "nebius",
          vm_region: "eu-north1",
          took_ms,
          copy_ms: expect.any(Number),
          files_bytes: home_bytes,
          drive_region: "enam",
        },
      },
    ]);
  });

  test("the next server gets all of /home, hidden files and caches too", async () => {
    const { vm, volume, server } = await saved();
    server.write(".cache");
    server.write(".bashrc");
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
    const next = await nextServer(vm, volume);
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual([".bashrc", ".cache", "notes.txt"]);
    expect(readFileSync(join(next.home, "notes.txt"), "utf8")).toBe("hello");
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: next.instance,
      head_generation: 2,
    });
    // and can save on top of it, while the old one can't any more
    next.write("more.txt");
    expect(await saveCloudHome(next, "timer")).toEqual(SAVED);
    expect(volume.files).toContain("more.txt");
    server.write("late.txt");
    expect(await saveCloudHome(server, "stop")).toEqual({
      kind: "not-this-server",
    });
    expect(volume.files).not.toContain("late.txt");
  });

  test("a /home in use is never restored again", async () => {
    const { volume, server } = await saved();
    server.write("notes.txt", "changed since");
    const before = server.commands.length;
    expect(await start(server)).toEqual(RESTORED);
    // (it is only asked whether it says the same)
    expect(server.commands.slice(before)).toEqual([
      expect.stringContaining('"action":"look"'),
    ]);
    expect(ops(volume)).toEqual(["init", "push"]);
    expect(readFileSync(join(server.home, "notes.txt"), "utf8")).toBe(
      "changed since",
    );
  });

  test("what is true of an old server is no answer for the VM any more", async () => {
    // one that has /home
    const { vm, volume, server } = await saved();
    const next = await nextServer(vm, volume);
    expect(await start(server)).toEqual({ kind: "superseded" });
    // and one that failed
    volume.say({ pull: { exit: 1, stdout: "{}", stderr: "lost" } });
    expect(await start(next)).toMatchObject({ kind: "failed" });
    volume.say({});
    const third = await nextServer(vm, volume);
    expect(await start(next)).toEqual({ kind: "superseded" });
    expect(await start(third)).toEqual(RESTORED);
    // and the current one of a VM that is being deleted
    await getPool().query(
      "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
      [vm.id],
    );
    const before = third.commands.length;
    expect(await start(third)).toEqual({ kind: "superseded" });
    expect(third.commands).toHaveLength(before);
  });

  test("a newer save isn't put over the files of the one before", async () => {
    const { vm, volume, server } = await saved();
    server.write("old.txt");
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
    // pulled, but then the hub can't look at R2 again
    const next = await nextServer(vm, volume);
    let looks = 0;
    next.readHead = async () => (looks++ ? OPENING : await volume.readHead());
    expect(await start(next)).toMatchObject({ kind: "not-yet" });
    expect(next.files).toEqual(["notes.txt", "old.txt"]);
    // meanwhile there is another save, without that file
    cpSync(join(volume.dir, volume.head!.snapshot), join(volume.dir, SNAP), {
      recursive: true,
    });
    rmSync(join(volume.dir, SNAP, "old.txt"));
    volume.head = { generation: 3, snapshot: SNAP };
    next.readHead = () => volume.readHead();
    expect(await start(next)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("Start the VM again"),
    });
    expect(ops(volume).filter((op) => op === "pull")).toHaveLength(1);
    expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
    const third = await nextServer(vm, volume);
    expect(await start(third)).toEqual(RESTORED);
    expect(third.files).toEqual(["notes.txt"]);
  });

  test("a restore that is done isn't made again to be recorded", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    let looks = 0;
    next.readHead = async () => (looks++ ? OPENING : await volume.readHead());
    expect(await start(next)).toMatchObject({ kind: "not-yet" });
    next.readHead = () => volume.readHead();
    expect(await start(next)).toEqual(RESTORED);
    expect(ops(volume).filter((op) => op === "pull")).toHaveLength(1);
  });

  test("progress is told in numbers, without names of files", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    await start(next);
    expect(next.progress).toContainEqual(
      expect.objectContaining({
        phase: "restore",
        bytes_done: 5,
        bytes_total: 9,
      }),
    );
    expect(JSON.stringify(next.progress)).not.toContain("secret");
  });

  test("a server's own SSH keys in /home are neither restored nor saved, and its owner's files are", async () => {
    const own = ["id_ed25519", "my_host_key", "ssh_host_notes"];
    const keys = ["ssh_host_rsa_key", "ssh_host_rsa_key.pub"];
    const { vm, volume, server } = await firstServer();
    await start(server);
    await server.shell.run(
      `mkdir -p "$HOME/.ssh" "$HOME/.cocalc-managed-vm/ssh-host-keys" && cd "$HOME/.ssh" && touch ${[...own, ...keys].join(" ")}`,
    );
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    const next = await nextServer(vm, volume);
    await start(next);
    const inSsh = ({ home }: typeof next) =>
      readdirSync(join(home, ".ssh")).filter((f) => f !== "authorized_keys");
    for (const server_ of [server, next]) {
      expect(inSsh(server_)).toEqual(own);
      expect(
        existsSync(join(server_.home, ".cocalc-managed-vm", "ssh-host-keys")),
      ).toBe(false);
    }
    // also if the save has one
    const saved_ = join(volume.dir, volume.head!.snapshot, ".ssh");
    for (const key of keys) writeFileSync(join(saved_, key), "");
    const third = await nextServer(vm, volume);
    await start(third);
    expect(inSsh(third)).toEqual(own);
  });

  test("the key file that the password opened is remembered for the next run", async () => {
    const { vm, volume, server } = await saved();
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect((await volumeOf(vm)).key_file).toBe("c".repeat(64));
    await start(await nextServer(vm, volume));
    expect(volume.runs.map(({ op, key_file }) => [op, key_file])).toEqual([
      ["init", null],
      ["push", null],
      ["push", null],
      ["pull", "c".repeat(64)],
    ]);
  });

  test("a save that doesn't fit the disk with room to spare: nothing is restored", async () => {
    const { vm, volume, server } = await saved();
    await setVolume(vm, "home_bytes=100000000000");
    const next = await nextServer(vm, volume);
    next.intercept = (command) =>
      command.includes('"action":"prepare"')
        ? {
            exit_code: 1,
            stdout: JSON.stringify({ refused: "no-room", room: 109999999999 }),
          }
        : undefined;
    const outcome = await start(next);
    expect(outcome).toMatchObject({ kind: "failed" });
    expect((outcome as any).message).toMatch(
      /100\.0 GB and need a disk with room for 110\.0 GB.*has 110\.0 GB.*Nothing was restored.*larger disk/,
    );
    expect(ops(volume)).toEqual(["init", "push"]);
    expect(next.files).toEqual([]);
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: server.instance,
      restore_failures: 1,
      head_generation: 1,
    });
    await setVolume(vm, "home_bytes=1000");
    const larger = await nextServer(vm, volume);
    expect(await start(larger)).toEqual(RESTORED);
    expect(larger.files).toEqual(["notes.txt"]);
  });

  test("the size comes from the save, and the room from the real disk", async () => {
    const { vm, volume, server } = await saved();
    expect((await volumeOf(vm)).home_bytes).toBe(server.homeBytes);
    await setVolume(vm, "home_bytes=1000000000000000");
    const next = await nextServer(vm, volume);
    expect(await start(next)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("1000000.0 GB"),
    });
    expect(ops(volume)).toEqual(["init", "push"]);
  });

  test("the size is what the files need on a disk, not their length", async () => {
    const { vm, volume, server } = await saved();
    server.write("big", "x".repeat(3_000_000));
    linkSync(join(server.home, "big"), join(server.home, "the same"));
    writeFileSync(join(server.home, "holes"), "x");
    truncateSync(join(server.home, "holes"), 1e12);
    // (the stand-in copies files whole, and this one is large)
    volume.say({
      push: { exit: 0, stdout: JSON.stringify({ head: newHead(volume) }) },
    });
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    const { home_bytes } = await volumeOf(vm);
    expect(home_bytes).toBe(server.homeBytes);
    expect(home_bytes).toBeGreaterThanOrEqual(3_000_000);
    expect(home_bytes).toBeLessThan(4_000_000);
  });

  test("sb-cloud's own check of the space is left out only if the hub made one", async () => {
    const { vm, volume } = await saved();
    await start(await nextServer(vm, volume));
    await setVolume(vm, "home_bytes=NULL");
    await start(await nextServer(vm, volume));
    expect(
      volume.runs
        .filter(({ op }) => op === "pull")
        .map(({ args }) => args.includes("--no-space-check")),
    ).toEqual([true, false]);
  });

  test("what is mounted inside /home isn't saved, so its size doesn't count", async () => {
    const { vm, volume, server } = await saved();
    const next = await nextServer(vm, volume);
    expect(await start(next)).toEqual(RESTORED);
    for (const { commands } of [server, next]) {
      const measured = commands.filter((c) => c.includes("du -s"));
      expect(measured.length).toBeGreaterThan(0);
      for (const c of measured) expect(c).toContain("du -s -x -B1 /home/user");
    }
  });

  test("a save whose size can't be measured is a save", async () => {
    const { vm, volume, server } = await saved();
    for (const instead of [
      { stdout: "?" },
      { stdout: "0" },
      { exit_code: 1 },
      // (du prints what it could count, also if that isn't all)
      { stdout: "4096\t/home/user\n", exit_code: 1 },
      "throw",
    ]) {
      server.write("more.txt", JSON.stringify(instead));
      server.intercept = (command) => {
        if (!command.startsWith("du ")) return;
        if (typeof instead === "string") throw new Error("connection lost");
        return instead;
      };
      expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
      expect(await volumeOf(vm)).toMatchObject({
        home_bytes: null,
        attempts: 0,
        error: null,
      });
    }
    // measured the next time, also if nothing changed; and then no more (but each save
    // compares /home with the limit first)
    server.intercept = undefined;
    const measured = () =>
      server.commands.filter((c) => c.startsWith("du ")).length;
    const before = measured();
    for (let i = 0; i < 2; i++) {
      expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
      expect((await volumeOf(vm)).home_bytes).toBe(server.homeBytes);
    }
    expect(measured()).toBe(before + 2 + 1);
    expect(volume.head!.generation).toBe(6);
  });

  test("a /home that grew too large for the next start is told while the VM runs", async () => {
    const { vm, volume } = await saved();
    // (measured on the new server, before anything is on its disk)
    const next = await nextServer(vm, volume);
    let used = 1_000;
    next.intercept = (command) =>
      command.startsWith("df ")
        ? { stdout: "50000000000\n0\n" }
        : command.startsWith("du ")
          ? { stdout: `${used}\n` }
          : undefined;
    expect(await start(next)).toEqual(RESTORED);
    const told = async () =>
      cloudHomeSaveHealth(await volumeOf(vm)).needs_larger_disk;
    const save = async (bytes: number) => {
      used = bytes;
      next.write("more.txt", `${bytes}`);
      expect(await saveCloudHome(next, "timer")).toEqual(SAVED);
    };
    await save(45_454_545_454);
    expect(await told()).toBeNull();
    // all saves work, and still
    await save(45_454_545_455);
    expect(await told()).toEqual({
      home_bytes: 45_454_545_455,
      needed_bytes: 50_000_000_001,
      room_bytes: 50_000_000_000,
    });
    // the next start says the same
    const third = await nextServer(vm, volume);
    third.intercept = (command) =>
      command.startsWith("df ")
        ? { stdout: "50000000000\n0\n" }
        : command.includes('"action":"prepare"')
          ? {
              exit_code: 1,
              stdout: JSON.stringify({ refused: "no-room", room: 5e10 }),
            }
          : undefined;
    expect(await start(third)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("larger disk"),
    });
    expect(
      third.commands.filter((c) => c.includes('"action":"prepare"')),
    ).toEqual([expect.stringContaining('"needed":50000000001')]);
    // (the room is that of the new server: nothing is known of the old one's)
    expect(await told()).toBeNull();
  });

  test("a newer save that the hub couldn't confirm isn't measured by the size of the one before", async () => {
    const { vm, volume, server } = await saved();
    // (that one was large)
    await setVolume(vm, "home_bytes=1000000000000000");
    server.write("more.txt");
    volume.hubReads = OPENING;
    expect(await saveCloudHome(server, "stop")).toMatchObject({
      kind: "unconfirmed",
    });
    volume.hubReads = undefined;
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 1,
      home_bytes: 1e15,
    });
    const next = await nextServer(vm, volume);
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["more.txt", "notes.txt"]);
    // nor is the next server's
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 2,
      home_bytes: null,
    });
    const third = await nextServer(vm, volume);
    expect(await start(third)).toEqual(RESTORED);
    // until a save is confirmed; a restore of that one keeps its size
    expect(await saveCloudHome(third, "timer")).toEqual(SAVED);
    const home_bytes = third.homeBytes;
    expect(await volumeOf(vm)).toMatchObject({ home_bytes });
    expect(await start(await nextServer(vm, volume))).toEqual(RESTORED);
    expect(await volumeOf(vm)).toMatchObject({ home_bytes });
  });

  test("of an unknown size, the tool's own refusal is as plain", async () => {
    const { vm, volume } = await saved();
    await setVolume(vm, "home_bytes=NULL");
    const next = await nextServer(vm, volume);
    volume.say({ pull: { exit: 1, stdout: '{"too_big":"needs 9"}' } });
    expect(await start(next)).toEqual({
      kind: "failed",
      message:
        "Restoring /home failed: the saved /home doesn't fit on this server's disk",
    });
  });

  test("a pull that failed: no empty /home, no save, and not again on this server", async () => {
    const { vm, volume, server } = await saved();
    const next = await nextServer(vm, volume);
    volume.say({
      pull: { exit: 1, stdout: "{}", stderr: "lost token=abc connection\n" },
    });
    const failed = {
      kind: "failed",
      message: "Restoring /home failed: lost token=[redacted] connection",
    };
    expect(await start(next)).toEqual(failed);
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: server.instance,
      restore_failed_instance: next.instance,
      error: failed.message,
    });
    volume.say({});
    expect(await start(next)).toEqual(failed);
    expect(ops(volume)).toEqual(["init", "push", "pull"]);
    next.write("new.txt");
    expect(await saveCloudHome(next, "stop")).toEqual({
      kind: "not-this-server",
    });
    expect(volume.files).toEqual(["notes.txt"]);
    expect(await auditActions((await volumeOf(vm)).id)).toContain(
      "cloud_home_restore_failed",
    );
    // the owner starts the VM again
    const third = await nextServer(vm, volume);
    expect(await start(third)).toEqual(RESTORED);
    expect(third.files).toEqual(["notes.txt"]);
    expect(await volumeOf(vm)).toMatchObject({
      restore_failures: 0,
      error: null,
    });
  });

  test.each([
    ["another version", { restored: SNAP }, /another version/],
    ["older files", { stale: ["x"] }, /older save/],
    ["output that is no result", null, /could not be read/],
  ])("a pull that reports %s isn't a restore", async (_, says, reason) => {
    const { vm, volume, server } = await saved();
    const head = volume.head!;
    const next = await nextServer(vm, volume);
    volume.say({
      pull: {
        exit: 0,
        stdout: says
          ? JSON.stringify({ head, restored: head.snapshot, ...says })
          : "done",
      },
    });
    expect(await start(next)).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(reason),
    });
    expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
    expect(server.mark).toMatchObject({ instance: server.instance });
    expect(next.mark).toBeNull();
    expect(next.files).toEqual([]);
  });

  test("a save that is gone or behind in R2 is no empty start", async () => {
    const { vm, volume } = await saved();
    volume.hubReads = { kind: "none" };
    expect(await start(await nextServer(vm, volume))).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(/isn't as it was recorded \(no-head\)/),
    });
    volume.hubReads = { kind: "head", generation: 1, snapshot: SNAP };
    expect(await start(await nextServer(vm, volume))).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("(head-behind)"),
    });
    expect(ops(volume)).toEqual(["init", "push"]);
  });

  test("a save that can't be looked up yet is waited for, but not for good", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    // (tries on an earlier server don't count)
    await setVolume(vm, "attempts=9");
    volume.hubReads = OPENING;
    expect(await start(next)).toEqual({ kind: "not-yet", retry_at: undefined });
    const paused_until = new Date();
    volume.hubReads = { kind: "unknown", reason: "paused", paused_until };
    for (let i = 0; i < 5; i++) {
      expect(await start(next)).toEqual({
        kind: "not-yet",
        retry_at: paused_until,
      });
    }
    volume.hubReads = OPENING;
    expect(await start(next)).toMatchObject({ kind: "not-yet" });
    expect(await volumeOf(vm)).toMatchObject({
      attempts: 2,
      restore_failures: 0,
      error: null,
    });
    expect(await start(next)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("(opening)"),
    });
    expect(ops(volume)).toEqual(["init", "push"]);
  });

  test("looked up at last: restored, and the tries are forgotten", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    volume.hubReads = OPENING;
    await start(next);
    volume.hubReads = undefined;
    expect(await start(next)).toEqual(RESTORED);
    expect((await volumeOf(vm)).attempts).toBe(0);
  });

  test("a password that opens nothing isn't tried again", async () => {
    const { vm, volume } = await saved();
    volume.hubReads = {
      kind: "unknown",
      reason: "key-problem",
      problem: "wrong-password",
    };
    expect(await start(await nextServer(vm, volume))).toMatchObject({
      kind: "failed",
    });
  });

  test("a new volume: every answer but the right one ends it", async () => {
    const { server, volume } = await firstServer();
    volume.hubReads = OPENING;
    expect(await start(server)).toMatchObject({ kind: "not-yet" });
    volume.hubReads = { kind: "head", generation: 1, snapshot: SNAP };
    expect(await start(server)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("(unexpected-head)"),
    });
    const other = await firstServer();
    other.volume.say({ init: { exit: 1, stdout: "{}", stderr: "no bucket" } });
    expect(await start(other.server)).toMatchObject({
      kind: "failed",
      message: "Restoring /home failed: no bucket",
    });
    expect(await volumeOf(other.vm)).toMatchObject({ state: "new" });
  });

  test("the VM got another server meanwhile", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    next.intercept = async (command) => {
      if (command.startsWith("df ")) await nextServer(vm, volume);
    };
    expect(await start(next)).toEqual({ kind: "superseded" });
    expect(await volumeOf(vm)).toMatchObject({ restore_failures: 0 });
    // and a failure of the old one isn't recorded for the new one
    const third = await nextServer(vm, volume);
    third.intercept = async (command) => {
      if (!command.startsWith("df ")) return;
      await nextServer(vm, volume);
      throw new Error("the connection was lost");
    };
    expect(await start(third)).toEqual({ kind: "superseded" });
    expect(await volumeOf(vm)).toMatchObject({
      restore_failures: 0,
      error: null,
    });
  });

  test("a lost lease isn't a failure of the restore", async () => {
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    next.intercept = () => {
      throw new ComputeWorkLeaseLostError();
    };
    await expect(start(next)).rejects.toThrow(ComputeWorkLeaseLostError);
    expect((await volumeOf(vm)).restore_failures).toBe(0);
  });
});

describe("credentials", () => {
  test("each run has its own: read-only for a restore, and only as long as needed", async () => {
    const { vm, volume, server } = await saved();
    expect(await saveCloudHome(server, "stop", 60_000)).toEqual(SAVED);
    await start(await nextServer(vm, volume));
    expect(volume.runs.map(({ op, token }) => [op, token])).toEqual([
      ["init", "object-read-write:900:start"],
      ["push", "object-read-write:3900:refresh"],
      ["push", "object-read-write:360:stop"],
      ["pull", "object-read-only:7500:start"],
    ]);
  });

  test("they are on the VM only while the tool runs, and never in a command", async () => {
    const { vm, volume, server } = await saved();
    const next = await nextServer(vm, volume);
    volume.say({ pull: { exit: 1, stdout: "{}" } });
    await start(next);
    for (const { commands, run } of [server, next]) {
      expect(existsSync(join(run, "home"))).toBe(false);
      for (const command of commands) {
        expect(command).not.toMatch(/SECRET|API-TOKEN|object-read/);
      }
    }
    // the password was there: 32 bytes, base64url
    expect(new Set(volume.runs.map(({ password }) => password))).toEqual(
      new Set([43]),
    );
  });

  test("the tool's cache isn't in /home, whatever the user's session says", async () => {
    const { volume, server } = await saved();
    for (const { cache } of volume.runs) {
      expect(cache.startsWith(join(server.dir, "state"))).toBe(true);
    }
    expect(server.files).toEqual(["notes.txt"]);
  });

  test("their end is recorded, also after a run that failed", async () => {
    const { vm, server } = await saved();
    server.intercept = (command) => {
      if (command.includes(" push ")) throw new Error("gone");
    };
    await saveCloudHome(server, "timer");
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM compute_resource_events
        WHERE resource_id=$1 AND action='cloud_home_credential_retired'`,
      [(await volumeOf(vm)).id],
    );
    expect(rows[0].n).toBe(3);
  });
});

describe("saving", () => {
  test("records the save the hub read in R2", async () => {
    const { vm, volume, server } = await saved();
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 1,
      head_snapshot: volume.head!.snapshot,
      last_push_bytes: 7,
      home_bytes: server.homeBytes,
      attempts: 0,
    });
  });

  test("an unused /home is saved like any other, and its next change too", async () => {
    const { vm, volume, server } = await saved();
    const first = await volumeOf(vm);
    for (let i = 0; i < 2; i++) {
      expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
      const v = await volumeOf(vm);
      expect(v).toMatchObject({
        head_generation: 1,
        save_waits_for: null,
        error: null,
        attempts: 0,
        last_push_bytes: 0,
        pushed_bytes_since_measured: 7,
        home_bytes: server.homeBytes,
      });
      expect(v.last_push_at!.valueOf()).toBeGreaterThan(
        first.last_push_at!.valueOf(),
      );
    }
    server.write("later.txt");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files.sort()).toEqual(["later.txt", "notes.txt"]);
    expect((await volumeOf(vm)).head_generation).toBe(2);
    expect(ops(volume)).toEqual(["init", "push", "push", "push", "push"]);
  });

  test("the last save named again, without 'nothing changed', isn't one", async () => {
    const { vm, volume, server } = await saved();
    volume.say({
      push: { exit: 0, stdout: JSON.stringify({ head: volume.head }) },
    });
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("(head-moved)"),
    });
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: "operator" });
  });

  test("the first failure is on record, with its reason, until a save works", async () => {
    const { vm, volume, server } = await saved();
    const good = (await volumeOf(vm)).last_push_at;
    volume.say({
      push: { exit: 1, stdout: "{}", stderr: "refused password=hunter2\n" },
    });
    const message = "Saving /home failed: refused password=[redacted]";
    expect(await saveCloudHome(server, "timer")).toEqual({
      kind: "failed",
      message,
    });
    const first = cloudHomeSaveHealth(await volumeOf(vm));
    expect(first).toEqual({
      last_good_save_at: good,
      failing_since: expect.any(Date),
      why: message,
      overdue: false,
      stop_id: null,
      stop_fails: false,
      lasting: false,
      waits_for: null,
      needs_larger_disk: null,
    });
    // it stays the time of the first one
    await setVolume(
      vm,
      "save_failing_since = save_failing_since - interval '1 hour'",
    );
    for (let i = 0; i < 4; i++) await saveCloudHome(server, "timer");
    const v = await volumeOf(vm);
    expect(v.attempts).toBe(5);
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      last_good_save_at: good,
      failing_since: new Date(first.failing_since!.valueOf() - 3_600_000),
      lasting: true,
    });
    volume.say({});
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(await volumeOf(vm)).toMatchObject({
      attempts: 0,
      save_failing_since: null,
      error: null,
    });
  });

  test("a folder that isn't the restored one is refused, until it is that one again", async () => {
    const { vm, volume, server } = await saved();
    renameSync(server.home, `${server.home}-before`);
    mkdirSync(server.home);
    server.write("notes.txt", "hello");
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("isn't the folder"),
    });
    expect(volume.files).toEqual(["notes.txt"]);
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: "owner" });
    rmSync(server.home, { recursive: true });
    renameSync(`${server.home}-before`, server.home);
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: null });
  });

  test("the final save tries even if the timer's doesn't", async () => {
    const { vm, server } = await saved();
    await setVolume(vm, "save_waits_for='owner'");
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
  });

  test("skipped files: not a save, although the rest was pushed", async () => {
    const { vm, volume, server } = await saved();
    const head = { generation: 2, snapshot: SNAP };
    volume.say({
      push: { exit: 0, stdout: JSON.stringify({ head, skipped_total: 3 }) },
    });
    expect(await saveCloudHome(server, "stop")).toEqual({
      kind: "failed",
      message: "Saving /home failed: 3 files are too large to be saved",
    });
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 1,
      save_waits_for: "owner",
    });
  });

  test("someone else's save isn't overwritten, and only a stop tries again", async () => {
    const { vm, volume, server } = await saved();
    volume.head = { generation: 9, snapshot: SNAP };
    expect(await saveCloudHome(server, "owner")).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("somewhere else"),
    });
    for (const trigger of ["timer", "owner"] as const) {
      expect(await saveCloudHome(server, trigger)).toEqual({ kind: "waiting" });
    }
    expect(ops(volume)).toEqual(["init", "push", "push"]);
    // (an operator may have repaired it; if not, it is refused again)
    expect(await saveCloudHome(server, "stop")).toMatchObject({
      kind: "failed",
    });
    expect(ops(volume)).toEqual(["init", "push", "push", "push"]);
    expect(volume.head).toEqual({ generation: 9, snapshot: SNAP });
    expect(await volumeOf(vm)).toMatchObject({
      save_waits_for: "operator",
      head_generation: 1,
    });
  });

  test("a removal begins right before a timed save would: that waits, and nothing is counted", async () => {
    const { vm, volume, server } = await saved();
    await setVolume(
      vm,
      "retention_removal_began=NOW(), retention_removal_ended=NULL",
    );
    const before = await volumeOf(vm);
    expect(await saveCloudHome(server, "timer")).toEqual({ kind: "waiting" });
    expect(await volumeOf(vm)).toEqual(before);
    expect(ops(volume)).toEqual(["init", "push"]);
    for (const trigger of ["owner", "stop"] as const) {
      expect(await saveCloudHome(server, trigger)).toEqual(SAVED);
    }
  });

  /** A push that is refused as the volume has changed since it began. */
  const CHANGED = { push: { exit: 3, stdout: '{"error":"stale"}' } };

  test("refused, but HEAD is still the last save: an ordinary failure, tried again soon", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt", "new");
    volume.say(CHANGED);
    for (const trigger of ["timer", "owner", "timer"] as const) {
      expect(await saveCloudHome(server, trigger)).toEqual({
        kind: "failed",
        message: expect.stringMatching(/tidied up.*saved again soon/),
        changed_meanwhile: true,
      });
    }
    const v = await volumeOf(vm);
    expect(v).toMatchObject({ save_waits_for: null, attempts: 3 });
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      lasting: false,
      waits_for: null,
    });
    const again = nextSaveAt(v)!.valueOf() - v.last_push_error_at!.valueOf();
    expect(again).toBe(SAVE_RETRY_MS);
    volume.say({});
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files).toEqual(["more.txt", "notes.txt"]);
    expect(await volumeOf(vm)).toMatchObject({ attempts: 0, error: null });
  });

  test("refused, and HEAD can't be read: tried again too, and nobody hears of another save", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt", "new");
    volume.say(CHANGED);
    volume.hubReads = { kind: "unknown", reason: "opening" };
    const { message } = (await saveCloudHome(server, "timer")) as any;
    expect(message).toMatch(/couldn't be looked at/);
    expect(message).not.toMatch(/somewhere else/);
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: null });
    volume.hubReads = undefined;
    volume.say({});
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
  });

  test("refused, and there is no save any more: a person has to look", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt", "new");
    volume.say(CHANGED);
    volume.hubReads = { kind: "none" };
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: "operator" });
  });

  test("an empty folder saved over the files needs a person", async () => {
    const { vm, volume, server } = await saved();
    const head = { generation: 2, snapshot: SNAP };
    volume.say({
      push: { exit: 0, stdout: JSON.stringify({ head, emptied: true }) },
    });
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
    const { rows } = await getPool().query(
      `SELECT details FROM compute_resource_events
        WHERE resource_id=$1 AND action='cloud_home_save_failed'`,
      [(await volumeOf(vm)).id],
    );
    expect(rows).toEqual([
      { details: expect.objectContaining({ waits_for: "operator" }) },
    ]);
    const v = await volumeOf(vm);
    expect(v).toMatchObject({
      save_waits_for: "operator",
      attempts: 1,
      head_generation: 1,
    });
    expect(v.emptied_at).toBeTruthy();
    expect(cloudHomeSaveHealth(v).failing_since).toBeTruthy();
  });

  test("an empty folder never gets as far as sb-cloud, so none is 'unchanged'", async () => {
    const EMPTY =
      "Saving /home failed: /home is empty, and an empty /home isn't saved";
    const { vm, volume, server } = await saved();
    const before = await volumeOf(vm);
    rmSync(join(server.home, "notes.txt"));
    rmSync(join(server.home, ".ssh"), { recursive: true });
    // sb-cloud refuses to save it over the files. But if HEAD is empty already (made
    // while the files went, and the hub died before it could record it), sb-cloud says
    // that nothing changed
    for (const headIsEmpty of [false, true]) {
      if (headIsEmpty) {
        const { snapshot } = newHead(volume);
        mkdirSync(join(volume.dir, snapshot));
        writeFileSync(join(server.dir, "state", "home", "base"), snapshot);
      }
      await setVolume(vm, "save_waits_for = NULL");
      expect(await saveCloudHome(server, "timer")).toEqual({
        kind: "failed",
        message: EMPTY,
      });
      expect(await volumeOf(vm)).toMatchObject({
        save_waits_for: "owner",
        head_generation: 1,
        last_push_at: before.last_push_at,
      });
    }
    expect(ops(volume)).toEqual(["init", "push"]);
    // the next file is saved
    server.write("new.txt");
    expect(await saveCloudHome(server, "owner")).toEqual(SAVED);
    expect((await volumeOf(vm)).head_generation).toBe(3);
  });

  test("a save that R2 doesn't show isn't one", async () => {
    const { vm, volume, server } = await saved();
    volume.hubReads = { kind: "head", generation: 7, snapshot: SNAP };
    expect(await saveCloudHome(server, "stop")).toEqual({
      kind: "failed",
      message:
        "Saving /home failed: the save could not be verified (head-mismatch)",
    });
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 1,
      save_waits_for: "operator",
    });
  });

  test("a save the hub can't check yet is no failure, until that lasts", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt");
    await setVolume(vm, "last_push_at = last_push_at - interval '2 hours'");
    const paused_until = new Date(Date.now() + 6 * 3_600_000);
    volume.hubReads = { kind: "unknown", reason: "paused", paused_until };
    expect(await saveCloudHome(server, "stop")).toEqual({
      kind: "unconfirmed",
    });
    const paused = await volumeOf(vm);
    expect(paused).toMatchObject({ attempts: 0 });
    // what it stored costs storage (7 bytes a push), and no save for so long is told
    expect(paused.pushed_bytes_since_measured).toBe(14);
    expect(cloudHomeSaveHealth(paused).overdue).toBe(false);
    expect(
      cloudHomeSaveHealth(paused, Date.now() + SAVE_OVERDUE_MS),
    ).toMatchObject({ overdue: true, lasting: true, failing_since: null });
    // the next one as usual: not at once, and not after the pause
    expect(nextSaveAt(paused)!.valueOf()).toBe(
      paused.push_started_at!.valueOf() + SAVE_INTERVAL_MS,
    );
    volume.hubReads = OPENING;
    for (const attempts of [1, 2]) {
      expect(await saveCloudHome(server, "stop")).toMatchObject({
        kind: "unconfirmed",
      });
      expect(await volumeOf(vm)).toMatchObject({
        attempts,
        save_failing_since: null,
        head_generation: 1,
      });
    }
    expect(await saveCloudHome(server, "stop")).toMatchObject({
      kind: "failed",
    });
    expect(await volumeOf(vm)).toMatchObject({
      attempts: 3,
      save_failing_since: expect.any(Date),
      save_waits_for: null,
    });
    // the first of them made a save, and the later ones found nothing new: checked
    volume.hubReads = undefined;
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 2,
      head_snapshot: volume.head!.snapshot,
      home_bytes: server.homeBytes,
      pushed_bytes_since_measured: 14,
    });
  });

  test("a volume the hub can't open needs an operator at once", async () => {
    const { vm, volume, server } = await saved();
    volume.hubReads = { kind: "unknown", reason: "head-problem" };
    await saveCloudHome(server, "timer");
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: "operator" });
  });

  test("one that takes too long is ended on the VM too, and failed", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt");
    volume.say({ push: { sleep: 30 } });
    expect(await saveCloudHome(server, "stop", 2500)).toEqual({
      kind: "failed",
      message: "Saving /home failed: it took longer than 1 min",
    });
    expect(await volumeOf(vm)).toMatchObject({
      attempts: 1,
      head_generation: 1,
    });
  });

  test("nor one that couldn't be checked, or that was empty", async () => {
    const answers: [string, object | undefined][] = [
      ["unconfirmed", undefined],
      ["emptied", { head: { generation: 2, snapshot: SNAP }, emptied: true }],
    ];
    for (const [, says] of answers) {
      const { vm, volume, server } = await saved();
      server.write("more.txt");
      if (says) volume.say({ push: { exit: 0, stdout: JSON.stringify(says) } });
      server.intercept = async (command) => {
        if (says && command.includes(" push ")) await nextServer(vm, volume);
      };
      if (!says) {
        server.readHead = async () => {
          await nextServer(vm, volume);
          return OPENING;
        };
      }
      expect(await saveCloudHome(server, "timer")).toEqual({
        kind: "not-this-server",
      });
      expect(await volumeOf(vm)).toMatchObject({
        attempts: 0,
        error: null,
        emptied_at: null,
      });
    }
  });

  test("one that was killed on the VM says so", async () => {
    const { server } = await saved();
    server.intercept = (command) =>
      command.includes(" push ") ? { exit_code: 137 } : undefined;
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      message: expect.stringContaining("no memory was left"),
    });
  });

  test("after a lost connection, the next save waits until the earlier one has ended", async () => {
    const { vm, volume, server } = await saved();
    server.write("more.txt");
    volume.say({ push: { sleep: 3 } });
    server.intercept = (command) => {
      server.dropAfterMs = command.includes(" push ") ? 1000 : undefined;
    };
    expect(await saveCloudHome(server, "timer")).toEqual({
      kind: "failed",
      message: "Saving /home failed: connection lost",
    });
    expect(volume.head!.generation).toBe(1);
    server.intercept = undefined;
    server.dropAfterMs = undefined;
    volume.say({});
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    // the first one went on to its end, and the second found nothing new
    expect(volume.overlapped).toBe(false);
    expect(await volumeOf(vm)).toMatchObject({
      head_generation: 2,
      last_push_bytes: 0,
      error: null,
    });
    expect(volume.files).toContain("more.txt");
    expect(existsSync(join(server.run, "home"))).toBe(false);
  });

  test("one that hangs, also if it ignores being ended, holds up only its own time", async () => {
    const { volume, server } = await saved();
    server.write("more.txt");
    volume.say({ push: { sleep: 60, stubborn: true } });
    server.intercept = (command) => {
      server.dropAfterMs = command.includes(" push ") ? 1000 : undefined;
    };
    expect(await saveCloudHome(server, "timer", 10_000)).toMatchObject({
      kind: "failed",
    });
    server.intercept = undefined;
    server.dropAfterMs = undefined;
    volume.say({});
    // not within its time
    expect(await saveCloudHome(server, "timer", 3000)).toEqual({
      kind: "failed",
      message:
        "Saving /home failed: an earlier save or restore is still running",
    });
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.overlapped).toBe(false);
  });

  test("a run that lost what started it still holds up the next one", async () => {
    const { server } = await firstServer();
    // (its parent is the program of sbCloudRunCommand)
    server.write(
      "orphan.sh",
      'kill -9 "$PPID"; sleep 3; echo ended > "$HOME/log"',
    );
    const run = (command: string) =>
      server.shell.run(sbCloudRunCommand("home", command, 20), {
        stdin: JSON.stringify({ creds: "x", password: "x" }),
      });
    server.dropAfterMs = 1000;
    await run('. "$HOME/orphan.sh"');
    server.dropAfterMs = undefined;
    expect(server.files).not.toContain("log");
    expect(await run('cat "$HOME/log"')).toMatchObject({
      exit_code: 0,
      stdout: expect.stringMatching(/ended\n$/),
    });
  });

  test("a failure of a server that was replaced meanwhile isn't recorded", async () => {
    const { vm, volume, server } = await saved();
    server.intercept = async (command) => {
      if (!command.includes(" push ")) return;
      await nextServer(vm, volume);
      return { exit_code: 1, stderr: "gone" };
    };
    expect(await saveCloudHome(server, "timer")).toEqual({
      kind: "not-this-server",
    });
    expect(await volumeOf(vm)).toMatchObject({ attempts: 0, error: null });
  });

  test("a lost lease isn't a failed save", async () => {
    const { vm, server } = await saved();
    server.intercept = () => {
      throw new ComputeWorkLeaseLostError();
    };
    await expect(saveCloudHome(server, "timer")).rejects.toThrow(
      ComputeWorkLeaseLostError,
    );
    expect((await volumeOf(vm)).attempts).toBe(0);
  });
});

describe("a /home that is larger than the membership of its owner allows", () => {
  const limited = async () => {
    const s = await saved();
    const { server } = s;
    let max_bytes = server.homeBytes;
    const asked: string[] = [];
    server.limits = async (account_id) => {
      asked.push(account_id);
      return { max_bytes, max_volumes: 1 };
    };
    const allow = (bytes: number) => (max_bytes = bytes);
    return { ...s, asked, allow };
  };
  const grow = (server: FakeServer) =>
    server.write("large.bin", "x".repeat(3_000_000));

  test("isn't saved while the VM runs, until it is small enough again", async () => {
    const { vm, volume, server, asked } = await limited();
    server.write("notes.txt", "changed");
    // (as much as is allowed is allowed)
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(asked).toEqual([vm.owner]);
    grow(server);
    const pushes = ops(volume).length;
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(
        /it has 1 GB, and the membership of the VM's owner allows 0\.\d+ GB\. It is still saved when the VM is stopped/,
      ),
    });
    const v = await volumeOf(vm);
    expect(v).toMatchObject({ save_waits_for: "owner", head_generation: 2 });
    // (nobody has to say that it is smaller again)
    expect(nextSaveAt(v)).toEqual(
      new Date(v.last_push_error_at!.valueOf() + 60 * 60_000),
    );
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      lasting: true,
      waits_for: "owner",
    });
    // the owner's own request doesn't go around it
    expect(await saveCloudHome(server, "owner")).toMatchObject({
      kind: "failed",
    });
    expect(ops(volume)).toHaveLength(pushes);
    rmSync(join(server.home, "large.bin"));
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(await volumeOf(vm)).toMatchObject({
      save_waits_for: null,
      save_failing_since: null,
      error: null,
    });
  });

  test("is saved again once more is allowed", async () => {
    const { server, allow } = await limited();
    grow(server);
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
    allow(1e9);
    expect(await saveCloudHome(server, "owner")).toEqual(SAVED);
  });

  test("is saved when the VM is stopped, also by a save that ends nothing", async () => {
    const { vm, volume, server, asked } = await limited();
    grow(server);
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
    expect(volume.files).toContain("large.bin");
    server.write("more.txt");
    await setVolume(vm, `stop_instance='${server.instance}'`);
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files).toContain("more.txt");
    expect(asked).toEqual([]);
    // (one of an earlier server says nothing)
    await setVolume(vm, `stop_instance='${vm.id}:g9'`);
    server.write("later.txt");
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
  });

  test("is saved if nobody can tell the limit, or its size", async () => {
    const { volume, server } = await limited();
    grow(server);
    const { limits } = server;
    server.limits = async () => {
      throw new Error("no answer");
    };
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    server.limits = limits;
    server.intercept = (command) =>
      command.startsWith("du ") ? { exit_code: 1 } : undefined;
    server.write("more.txt");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files).toContain("more.txt");
  });
});

describe("the most that may be added to a drive on one day", () => {
  const capped = async (gb: string | undefined) => {
    setting = { managed_vm_home_max_added_gb_per_day: gb };
    const s = await saved();
    const today = new Date().toISOString().slice(0, 10);
    const added = (bytes: number, day = today) =>
      setVolume(s.vm, `added_day='${day}', added_day_bytes=${bytes}`);
    return { ...s, today, added };
  };
  const midnight = () => new Date(Math.ceil(Date.now() / 864e5) * 864e5);
  afterEach(() => {
    setting = {};
  });

  test("each save counts, and a measurement doesn't take it back", async () => {
    const { vm, server, today, added } = await capped("5");
    await added(1e9);
    server.write("a.txt", "x".repeat(100_000));
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    const v = await volumeOf(vm);
    expect(v.added_day).toBe(today);
    expect(v.last_push_bytes).toBeGreaterThan(0);
    expect(v.added_day_bytes).toBe(1e9 + v.last_push_bytes!);
    await runCloudStorageMeter({ measure: async () => 3e9 });
    expect(await volumeOf(vm)).toMatchObject({
      pushed_bytes_since_measured: 0,
      added_day_bytes: v.added_day_bytes,
    });
    // (nothing new is nothing more)
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect((await volumeOf(vm)).added_day_bytes).toBe(v.added_day_bytes);
  });

  test.each([
    ["files that were left out", { skipped_total: 3 }, 0],
    ["an empty folder", { emptied: true }, 0],
    ["a failure after it was stored", { error: "broken" }, 1],
    ["another save than the one in the cloud", {}, 0],
  ])(
    "what a push stored counts, though it isn't a save: %s",
    async (_, said, exit) => {
      const { vm, volume, server, added } = await capped("5");
      await added(1e9);
      const { pushed_bytes_since_measured: before } = await volumeOf(vm);
      const head = { generation: 2, snapshot: SNAP };
      const summary = { data_added: 4e9 };
      volume.say({
        push: { exit, stdout: JSON.stringify({ head, summary, ...said }) },
      });
      expect(await saveCloudHome(server, "owner")).toMatchObject({
        kind: "failed",
      });
      expect(await volumeOf(vm)).toMatchObject({
        added_day_bytes: 5e9,
        pushed_bytes_since_measured: (before ?? 0) + 4e9,
        head_generation: 1,
      });
      // (so its owner's next one waits)
      volume.say({});
      await setVolume(vm, "save_waits_for=NULL");
      expect(await saveCloudHome(server, "owner")).toMatchObject({
        message: expect.stringContaining("more than 5 GB"),
      });
    },
  );

  test("at the limit its saves wait for the next day, and it is told", async () => {
    const { vm, volume, server, added } = await capped("5");
    await added(5e9 - 1);
    server.write("a.txt");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    await added(5e9);
    server.write("b.txt");
    const pushes = ops(volume).length;
    for (const trigger of ["timer", "owner"] as const) {
      expect(await saveCloudHome(server, trigger)).toMatchObject({
        kind: "failed",
        message: expect.stringMatching(
          /more than 5 GB were added to the cloud drive today.*after midnight \(UTC\).*still saved when the VM is stopped/,
        ),
      });
    }
    expect(ops(volume)).toHaveLength(pushes);
    const v = await volumeOf(vm);
    expect(nextSaveAt(v)).toEqual(midnight());
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      lasting: true,
      waits_for: null,
      why: expect.stringContaining("more than 5 GB"),
    });
    // the next day it goes on
    await added(5e9, "2026-01-01");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files).toContain("b.txt");
    expect(cloudHomeSaveHealth(await volumeOf(vm)).lasting).toBe(false);
  });

  test("a stop is never held up, nor any save while the VM is being stopped", async () => {
    const { vm, volume, server, added } = await capped("5");
    await added(9e12);
    server.write("a.txt");
    expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
    await setVolume(vm, `stop_instance='${server.instance}'`);
    server.write("b.txt");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    expect(volume.files).toContain("b.txt");
  });

  test("only 0 is no limit; without a setting it is 1000 GB", async () => {
    const { server, added } = await capped("0");
    await added(9e12);
    server.write("a.txt");
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    // (nor is one that makes no sense "no limit": an empty one is stored as NaN)
    for (const gb of [undefined, null, "", NaN, "x", "0oops", -5, Infinity]) {
      setting = { managed_vm_home_max_added_gb_per_day: gb as any };
      server.write("b.txt");
      expect(await saveCloudHome(server, "timer")).toMatchObject({
        kind: "failed",
        message: expect.stringContaining("more than 1000 GB"),
      });
    }
  });
});

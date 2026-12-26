/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// How a restore ends, whatever breaks off: the real program (vm-restore.ts) on folders
// of this machine, and the hub's row on a real database. The stand-ins are in
// __tests__/fake-vm.ts.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getPool } from "@cocalc/server/test";
import {
  FakeR2,
  FakeServer,
  firstServer,
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import { finalSaveCloudHome } from "./final-save";
import {
  beginRestore,
  endGrant,
  grantRestore,
  keepHeldServer,
} from "./restore-grant";
import { EARLIER_RUN_EXIT } from "./vm-commands";
import { HELD_SERVER_MESSAGE, restoreCloudHome, saveCloudHome } from "./run";
import { recordCloudVolumeStart, type RestoreGrant } from "./volumes";

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(),
}));

useCloudHomeDatabase();
beforeEach(() => jest.mocked(adminAlert).mockClear());

const RESTORED = { kind: "restored" };
const SAVED = { kind: "saved" };
const NOT_YET = { kind: "not-yet" };
const HELD = { kind: "failed", message: HELD_SERVER_MESSAGE };

/** An admin looks at the server that is held now, and keeps it. */
const keep = async (vm: { id: string }) => {
  const { id, server_hold } = await volumeOf(vm);
  const { instance, since } = server_hold!;
  return (await keepHeldServer(id, { instance, since, decided: null })).applied;
};
const start = (server: FakeServer) => restoreCloudHome(server, placement);
const pulls = (volume: FakeR2) =>
  volume.runs.filter(({ op }) => op === "pull").length;
const setVm = (vm: { id: string }, set: string) =>
  getPool().query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [vm.id]);
const stopVm = (vm: { id: string }) =>
  setVm(
    vm,
    "desired_state='stopped', stop_generation=COALESCE(stop_generation,0)+1",
  );
const startVm = (vm: { id: string }) => setVm(vm, "desired_state='running'");
const lastSave = (server: FakeServer) =>
  finalSaveCloudHome(server, {
    controllerPublicKey: "ssh-ed25519 AAAA hub",
    usd_per_hour: 1,
    paidTimeLeft: async () => Infinity,
    stillWanted: async () => true,
  });
/** The folders beside /home/user. */
const beside = (server: FakeServer) =>
  readdirSync(server.homes)
    .filter((name) => name !== "user")
    .sort();
const read = (server: FakeServer, name: string) =>
  readFileSync(join(server.home, name), "utf8");

/** A VM whose first server saved a file, and its next server. */
async function second() {
  const { vm, volume, server } = await firstServer();
  expect(await start(server)).toEqual(RESTORED);
  server.write("notes.txt", "hello");
  expect(await saveCloudHome(server, "stop")).toEqual(SAVED);
  const next = await nextServer(vm, volume);
  next.write("of the image");
  return { vm, volume, server, next };
}

/** The program ends without a word right before (or after) the line with this text:
 * once. Returns whether it did. */
function breakAt(server: FakeServer, text: string, after = false) {
  let done = false;
  server.edit = (command) => {
    if (done || !command.includes(".cocalc-restore")) return command;
    const lines = command.split("\n");
    const at = lines.flatMap((line, i) => (line.includes(text) ? [i] : []));
    if (at.length !== 1) throw new Error(`${at.length} lines have '${text}'`);
    const action = /"action":"(\w+)"/.exec(command)![1];
    if (action !== (FINISH.has(text) ? "finish" : "prepare")) return command;
    done = true;
    const indent = /^ */.exec(lines[at[0]])![0];
    lines.splice(at[0] + (after ? 1 : 0), 0, `${indent}os._exit(9)`);
    return lines.join("\n");
  };
  return () => done;
}

const NOTE = `write("note"`;
const EXCHANGE = "        exchange()";
const SYNC = "if identity(home) != expected";
const MARK = `write("mark", {**what, "folder": expected})`;
const FINISH = new Set([NOTE, EXCHANGE, SYNC, MARK]);

test("the restored folder takes the place of the old one, which stays beside it", async () => {
  const { next } = await second();
  const old = statSync(next.home).ino;
  expect(await start(next)).toEqual(RESTORED);
  expect(next.files).toEqual(["notes.txt"]);
  expect(beside(next)).toEqual([
    expect.stringMatching(/^\.cocalc-before-[0-9a-f]{16}$/),
  ]);
  const before = join(next.homes, beside(next)[0]);
  expect(statSync(before).ino).toBe(old);
  expect(readdirSync(before)).toEqual(["of the image"]);
  expect(next.mark).toMatchObject({
    instance: next.instance,
    folder: { inode: statSync(next.home).ino, filesystem: "uuid-1" },
  });
});

test.each([
  [`half("filling")`, false],
  ["result = restore(secret)", false],
  ["result = restore(secret)", true],
  [`half("making-ready")`, true],
  ["    make_ready(new)", true],
])(
  "the long half breaks off at `%s` (after it: %s): nothing was touched, and the next server gets all",
  async (line, after) => {
    const { vm, volume, next } = await second();
    const broke = breakAt(next, line, after);
    expect(await start(next)).toMatchObject({ kind: "failed" });
    expect(broke()).toBe(true);
    expect(next.mark).toBeNull();
    expect(next.files).toEqual(["of the image"]);
    expect(await volumeOf(vm)).toMatchObject({
      restore_grant: null,
      server_hold: null,
    });
    // nothing on it is needed
    expect(await lastSave(next)).toMatchObject({
      action: "stop",
      because: "nothing-to-save",
    });
    const third = await nextServer(vm, volume);
    expect(await start(third)).toEqual(RESTORED);
    expect(third.files).toEqual(["notes.txt"]);
  },
);

const LAST_STEPS: [string, boolean][] = [
  [NOTE, false],
  [NOTE, true],
  [EXCHANGE, true],
  [SYNC, false],
  [MARK, false],
  [MARK, true],
];

test.each(LAST_STEPS)(
  "the last step breaks off at `%s` (after it: %s): the next try ends it",
  async (line, after) => {
    const { vm, volume, next } = await second();
    const broke = breakAt(next, line, after);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(broke()).toBe(true);
    const { restore_grant } = await volumeOf(vm);
    expect(restore_grant).toMatchObject({ instance: next.instance });
    // a key that was removed since isn't in a folder that isn't in place yet
    const exchanged = next.files.includes("notes.txt");
    next.keys = ["ssh-ed25519 BBBB hub"];
    expect(await start(next)).toEqual(RESTORED);
    if (!exchanged) {
      expect(read(next, ".ssh/authorized_keys")).toBe("ssh-ed25519 BBBB hub\n");
    }
    expect(next.files).toEqual(["notes.txt"]);
    expect(next.mark).toMatchObject({ instance: next.instance });
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: next.instance,
      restore_grant: null,
    });
    // all of it was there already
    expect(pulls(volume)).toBe(1);
    next.write("more.txt");
    expect(await saveCloudHome(next, "timer")).toEqual(SAVED);
    expect(volume.files.sort()).toEqual(["more.txt", "notes.txt"]);
  },
);

test.each(LAST_STEPS)(
  "a stop comes when the last step broke off at `%s` (after it: %s)",
  async (line, after) => {
    const { vm, volume, next } = await second();
    breakAt(next, line, after);
    expect(await start(next)).toMatchObject(NOT_YET);
    const exchanged = next.files.includes("notes.txt");
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({
      action: "stop",
      because: exchanged ? "saved" : "nothing-to-save",
    });
    expect(!!next.mark).toBe(exchanged);
    const { restored_instance, restore_grant } = await volumeOf(vm);
    expect(restored_instance).not.toBe(next.instance);
    expect(restore_grant).toBeNull();
    expect(volume.files).toEqual(["notes.txt"]);
  },
);

describe("an older worker", () => {
  test("that waited until a later one was done writes no older list of keys", async () => {
    const { next } = await second();
    next.edit = (command) => {
      if (!command.includes(`"action":"prepare"`)) return command;
      const [before, after] = command.split("    run_lock()\n    # (that can");
      expect(after).toBeTruthy();
      return `${before}    run_lock()\n    write("number", {"number": number + 1})\n    # (that can${after}`;
    };
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(beside(next)).toEqual([]);
  });

  /** The server does what it is asked, but the hub never hears of it: and then a later
   * worker is at it. `late` runs that command now. */
  async function heldUp(action: string) {
    const s = await second();
    let late: (() => Promise<any>) | undefined;
    s.next.intercept = (command) => {
      if (late || !command.includes(`"action":"${action}"`)) return;
      late = async () => await s.next.shell.run(command);
      throw new Error("the connection was lost");
    };
    const first = await start(s.next);
    return { ...s, first, late: () => late!() };
  }

  test("that is held up before the last step does nothing after a stop", async () => {
    const { vm, next, first, late } = await heldUp("finish");
    expect(first).toMatchObject(NOT_YET);
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "nothing-to-save" });
    expect((await late()).stdout).toContain(`"refused": "newer"`);
    expect(next.files).toEqual(["of the image"]);
    expect(next.mark).toBeNull();
  });

  test("nor after a later try, which gets the same files", async () => {
    const { volume, next, late } = await heldUp("finish");
    expect(await start(next)).toEqual(RESTORED);
    next.write("new.txt");
    expect((await late()).stdout).toContain(`"refused": "newer"`);
    expect(next.files).toEqual(["new.txt", "notes.txt"]);
    expect(pulls(volume)).toBe(1);
  });

  test("the answer to how it ended is lost too, and both come in any order", async () => {
    const { vm, next, late } = await heldUp("finish");
    const late2: (() => Promise<any>)[] = [];
    next.intercept = (command) => {
      if (late2.length || !command.includes(`"action":"settle"`)) return;
      late2.push(async () => await next.shell.run(command));
      throw new Error("the connection was lost");
    };
    expect(await start(next)).toMatchObject(NOT_YET);
    // the older one first: it is still the latest that the server knows
    expect((await late()).stdout).toContain(`"state": "finished"`);
    expect((await late2[0]()).stdout).toContain(`"state": "finished"`);
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "saved" });
  });

  test("a stop between the long half and the last step: there is no last step", async () => {
    const { vm, next } = await second();
    next.intercept = async (command) => {
      if (command.includes(`"action":"finish"`)) throw new Error("too late");
      if (command.includes(`"action":"prepare"`)) await stopVm(vm);
    };
    expect(await start(next)).toEqual({ kind: "superseded" });
    // stopped and started again: that try has no say any more either
    await startVm(vm);
    next.intercept = async (command) => {
      if (!command.includes(`"action":"prepare"`)) return;
      next.intercept = undefined;
      await stopVm(vm);
      await startVm(vm);
    };
    expect(await start(next)).toEqual({ kind: "superseded" });
    expect(next.mark).toBeNull();
    expect(await start(next)).toEqual(RESTORED);
  });

  test("only the latest try is granted its end, and no other begins until that is known", async () => {
    const { vm, next } = await second();
    const { id, head_snapshot } = await volumeOf(vm);
    const begin = async () =>
      (await beginRestore(id, next.instance, head_snapshot)) as RestoreGrant;
    const [older, latest] = [await begin(), await begin()];
    expect(latest.number).toBeGreaterThan(older.number);
    expect(await grantRestore(id, older)).toBe(false);
    expect(await grantRestore(id, latest)).toBe(true);
    expect(await grantRestore(id, latest)).toBe(false);
    expect(await begin()).toBe("open");
    // (the older one can't end it either)
    expect(
      await recordCloudVolumeStart(id, older, next.readHead),
    ).toMatchObject({ reason: "superseded" });
    expect((await volumeOf(vm)).restored_instance).not.toBe(next.instance);
    await endGrant(id, older);
    expect(await begin()).toBe("open");
    await endGrant(id, latest);
    expect((await begin()).number).toBeGreaterThan(latest.number);
  });

  test("a stop while the hub looks at R2: nothing is recorded, and the stop saves it", async () => {
    const { vm, volume, next } = await second();
    let looks = 0;
    next.readHead = async () => {
      if (++looks === 2) await stopVm(vm);
      return await volume.readHead();
    };
    expect(await start(next)).toEqual({ kind: "superseded" });
    expect(await volumeOf(vm)).toMatchObject({
      restore_grant: { instance: next.instance },
    });
    expect((await volumeOf(vm)).restored_instance).not.toBe(next.instance);
    expect(await lastSave(next)).toMatchObject({ because: "saved" });
  });
});

describe("a server that gives no answer", () => {
  const MINUTE = 60_000;
  const silent = (server: FakeServer) =>
    (server.intercept = () => {
      throw new Error("no answer");
    });
  /** It has given none for so long. (Only if that was noted.) */
  const silentFor = (vm: { id: string }, minutes: number) =>
    setVolume(
      vm,
      `no_answer=jsonb_set(no_answer,'{since}',to_jsonb('${new Date(Date.now() - minutes * MINUTE).toISOString()}'::text))`,
    );
  const why = async (vm: { id: string }) =>
    (await volumeOf(vm)).server_hold?.why;

  test("if it has /home: held after 30 minutes, also through a stop and another start", async () => {
    const { vm, next } = await second();
    expect(await start(next)).toEqual(RESTORED);
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 20);
    await stopVm(vm);
    await startVm(vm);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 29);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(adminAlert).not.toHaveBeenCalled();
    await silentFor(vm, 31);
    expect(await start(next)).toEqual(HELD);
    expect(await start(next)).toEqual(HELD);
    expect(await why(vm)).toBe("no-answer");
    expect(adminAlert).toHaveBeenCalledTimes(1);
  });

  test("an answer ends that time, and so does an admin who keeps it", async () => {
    const { vm, next } = await second();
    expect(await start(next)).toEqual(RESTORED);
    silent(next);
    await start(next);
    await silentFor(vm, 29);
    next.intercept = undefined;
    expect(await start(next)).toEqual(RESTORED);
    expect((await volumeOf(vm)).no_answer).toBeNull();
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 31);
    expect(await start(next)).toEqual(HELD);
    expect(await keep(vm)).toBe(true);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 29);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(await why(vm)).toBe("no-answer"); // (that of before, and kept)
    await silentFor(vm, 31);
    await stopVm(vm);
    expect(await lastSave(next)).toEqual({ action: "held" });
  });

  test("if it isn't known whether its restore ended: held after 3 hours, by a start or a stop", async () => {
    const { vm, next } = await second();
    breakAt(next, EXCHANGE, true);
    expect(await start(next)).toMatchObject(NOT_YET);
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 179);
    expect(await start(next)).toMatchObject(NOT_YET);
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ action: "keep-running" });
    await silentFor(vm, 181);
    expect(await lastSave(next)).toEqual({ action: "held" });
    expect(await why(vm)).toBe("no-answer");
    // it had the only copy of nothing, but only an admin can know that
    expect(next.files).toEqual(["notes.txt"]);
  });

  test("one that an admin keeps has 30 minutes, also if its restore was never settled", async () => {
    const { vm, next } = await second();
    breakAt(next, EXCHANGE, true);
    await start(next);
    silent(next);
    await start(next);
    await silentFor(vm, 181);
    expect(await start(next)).toEqual(HELD);
    expect(await keep(vm)).toBe(true);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 31);
    expect(await start(next)).toEqual(HELD);
    expect((await volumeOf(vm)).server_hold?.keep).toBeUndefined();
  });

  /** The last step fails each time. */
  const FINISHES = '"action":"finish"';
  const noFinish = (command: string) =>
    command.includes(FINISHES) ? { exit_code: 1 } : undefined;
  const NOT_IN_PLACE = {
    kind: "failed",
    message: expect.stringContaining("couldn't be put in their place"),
  };
  /** Its first failure was so long ago. */
  const failedFor = (vm: { id: string }, minutes: number) =>
    setVolume(
      vm,
      `not_exchanged=jsonb_set(not_exchanged,'{since}',to_jsonb('${new Date(Date.now() - minutes * MINUTE).toISOString()}'::text))`,
    );
  const times = async (vm: { id: string }) =>
    (await volumeOf(vm)).not_exchanged?.times;

  test("the last step of its restore fails each time: the start fails after 5 times and 10 minutes", async () => {
    const { vm, volume, next } = await second();
    let last = "";
    next.intercept = (command) => {
      if (command.includes(FINISHES)) last = command;
      return noFinish(command);
    };
    // (the first try finds nothing to ask about)
    for (let i = 0; i < 7; i++) {
      expect(await start(next)).toMatchObject(NOT_YET);
    }
    expect(await times(vm)).toBe(6);
    await failedFor(vm, 9);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(adminAlert).not.toHaveBeenCalled();
    await failedFor(vm, 11);
    expect(await start(next)).toMatchObject(NOT_IN_PLACE);
    expect(adminAlert).toHaveBeenCalledTimes(1);
    expect(await volumeOf(vm)).toMatchObject({
      server_hold: null,
      restore_grant: null,
    });
    // a late last step does nothing any more
    next.intercept = undefined;
    const late = await next.shell.run(last, { timeoutMs: 60_000 });
    expect(late.stdout).toContain('"refused": "newer"');
    expect(next.files).toEqual(["of the image"]);
    // (also if it would work now: the VM gets a new server)
    expect(await start(next)).toMatchObject(NOT_IN_PLACE);
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "nothing-to-save" });
    // which begins anew
    const third = await nextServer(vm, volume);
    third.intercept = noFinish;
    await start(third);
    await start(third);
    expect(await times(vm)).toBe(1);
    third.intercept = undefined;
    expect(await start(third)).toEqual(RESTORED);
    expect((await volumeOf(vm)).not_exchanged).toBeNull();
  });

  test("10 minutes, but not 5 times: it goes on", async () => {
    const { vm, next } = await second();
    next.intercept = noFinish;
    await start(next);
    await start(next);
    await failedFor(vm, 60);
    for (let i = 0; i < 3; i++) {
      expect(await start(next)).toMatchObject(NOT_YET);
    }
    expect(await times(vm)).toBe(4);
    expect(await start(next)).toMatchObject(NOT_IN_PLACE);
  });

  test("the same if it says nothing at all now and then: that isn't counted", async () => {
    const { vm, next } = await second();
    const mute = () => ({ exit_code: 255 });
    for (let i = 1; i <= 4; i++) {
      next.intercept = noFinish;
      expect(await start(next)).toMatchObject(NOT_YET);
      next.intercept = mute;
      expect(await start(next)).toMatchObject(NOT_YET);
      expect(await times(vm)).toBe(i === 1 ? undefined : i - 1);
    }
    await failedFor(vm, 11);
    next.intercept = noFinish;
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(await start(next)).toMatchObject(NOT_IN_PLACE);
  });

  test("nor is what a stop hears", async () => {
    const { vm, next } = await second();
    next.intercept = noFinish;
    await start(next);
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "nothing-to-save" });
    expect((await volumeOf(vm)).not_exchanged).toBeNull();
  });

  test("not if the last step was done at last, and only its answers are lost", async () => {
    const { vm, next } = await second();
    next.intercept = noFinish;
    for (let i = 0; i < 4; i++) await start(next);
    await failedFor(vm, 60);
    expect(await times(vm)).toBe(3);
    next.intercept = undefined;
    breakAt(next, EXCHANGE, true);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect(next.files).toEqual(["notes.txt"]);
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 181);
    expect(await start(next)).toEqual(HELD);
    expect(next.files).toEqual(["notes.txt"]);
  });

  test("nor while a last step still runs, whose connection is lost: it is waited for", async () => {
    const { vm, next } = await second();
    next.intercept = noFinish;
    for (let i = 0; i < 4; i++) await start(next);
    expect(await times(vm)).toBe(3);
    next.intercept = undefined;
    const [there, go] = ["there", "go"].map((x) => join(next.homes, x));
    next.edit = (command) => {
      if (command.includes(FINISHES)) {
        next.dropAfterMs = 1500;
        return command.replace(
          `${EXCHANGE}\n`,
          `        open("${there}", "w").close()
        while not os.path.exists("${go}"): time.sleep(0.05)
${EXCHANGE}\n`,
        );
      }
      // (what asks about it doesn't wait for long)
      return command.replace(/"seconds":\d+/, '"seconds":1');
    };
    expect(await start(next)).toMatchObject(NOT_YET);
    next.dropAfterMs = undefined;
    while (!existsSync(there))
      await new Promise((done) => setTimeout(done, 50));
    // one more answer that it wasn't done would end the start
    expect(await times(vm)).toBe(4);
    await failedFor(vm, 60);
    for (let i = 0; i < 2; i++) {
      expect(await start(next)).toMatchObject(NOT_YET);
      expect(await times(vm)).toBe(4);
    }
    expect((await volumeOf(vm)).restore_grant).not.toBeNull();
    expect(next.files).toEqual(["of the image"]);
    writeFileSync(go, "");
    while (!next.mark) await new Promise((done) => setTimeout(done, 50));
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["notes.txt"]);
    expect(await volumeOf(vm)).toMatchObject({
      not_exchanged: null,
      server_hold: null,
    });
    expect(adminAlert).not.toHaveBeenCalled();
  });

  /** It was silent for a long time, then this happened: the next silence is a new one. */
  const isNewSilence = async (vm: { id: string }) => {
    const { no_answer } = await volumeOf(vm);
    expect(Date.now() - Date.parse(no_answer!.since)).toBeLessThan(MINUTE);
  };

  test("it says that its restore hadn't ended: the time begins anew", async () => {
    const { vm, next } = await second();
    breakAt(next, NOTE);
    await start(next);
    silent(next);
    await start(next);
    await silentFor(vm, 170);
    next.intercept = undefined;
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "nothing-to-save" });
    expect((await volumeOf(vm)).no_answer).toBeNull();
    // (the stop is cancelled)
    await startVm(vm);
    breakAt(next, EXCHANGE);
    expect(await start(next)).toMatchObject(NOT_YET);
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await isNewSilence(vm);
  });

  test("an earlier copy has ended, and all is there: the time begins anew", async () => {
    const { vm, next } = await second();
    next.intercept = (command) =>
      command.includes(`"action":"prepare"`)
        ? { exit_code: EARLIER_RUN_EXIT }
        : undefined;
    await start(next);
    await silentFor(vm, 170);
    next.intercept = undefined;
    breakAt(next, NOTE);
    expect(await start(next)).toMatchObject(NOT_YET);
    expect((await volumeOf(vm)).no_answer).toBeNull();
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await isNewSilence(vm);
  });

  test("a stop saves its files, and is cancelled: the time begins anew", async () => {
    const { vm, next } = await second();
    await start(next);
    silent(next);
    await start(next);
    await silentFor(vm, 29);
    next.intercept = undefined;
    await stopVm(vm);
    expect(await saveCloudHome(next, "stop")).toEqual(SAVED);
    expect((await volumeOf(vm)).no_answer).toBeNull();
    await startVm(vm);
    silent(next);
    expect(await start(next)).toMatchObject(NOT_YET);
    await isNewSilence(vm);
  });

  test("an earlier copy that doesn't end within 3 hours: the start has failed, and nothing is held", async () => {
    const { vm, next } = await second();
    next.intercept = (command) =>
      command.includes(`"action":"prepare"`)
        ? { exit_code: EARLIER_RUN_EXIT }
        : undefined;
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 179);
    expect(await start(next)).toMatchObject(NOT_YET);
    await silentFor(vm, 181);
    expect(await start(next)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("still running"),
    });
    expect((await volumeOf(vm)).server_hold).toBeNull();
    await stopVm(vm);
    expect(await lastSave(next)).toMatchObject({ because: "nothing-to-save" });
  });

  test("not if it answers, and only R2 doesn't", async () => {
    const { vm, volume, next } = await second();
    breakAt(next, EXCHANGE, true);
    await start(next);
    silent(next);
    await start(next);
    next.intercept = undefined;
    await stopVm(vm);
    volume.hubReads = { kind: "unknown", reason: "failed" };
    expect(await lastSave(next)).toMatchObject({ action: "keep-running" });
    expect((await volumeOf(vm)).no_answer).toBeNull();
    volume.hubReads = undefined;
    expect(await lastSave(next)).toMatchObject({ because: "saved" });
  });
});

describe("a server whose records don't agree with the hub's", () => {
  /** Nothing on it was touched, and nothing can delete it. */
  async function isHeld(vm: { id: string }, server: FakeServer) {
    const files = server.files;
    expect((await volumeOf(vm)).server_hold).toMatchObject({
      instance: server.instance,
    });
    expect(adminAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: expect.stringContaining(server.instance),
      }),
    );
    const before = server.commands.length;
    expect(await start(server)).toEqual(HELD);
    await stopVm(vm);
    expect(await lastSave(server)).toEqual({ action: "held" });
    expect(server.commands).toHaveLength(before);
    expect(server.files).toEqual(files);
  }

  test("recorded, and no mark: never a second restore over newer files", async () => {
    const { vm, volume, next } = await second();
    expect(await start(next)).toEqual(RESTORED);
    next.write("newer.txt");
    rmSync(join(next.dir, "state", "restored-home.json"));
    expect(await start(next)).toEqual(HELD);
    expect(next.files).toEqual(["newer.txt", "notes.txt"]);
    expect(pulls(volume)).toBe(1);
    await isHeld(vm, next);
  });

  test.each([
    ["another volume's", { volume: "other" }],
    ["another server's", { instance: "other" }],
    ["another save's", { snapshot: "ab".repeat(32) }],
  ])("a mark that is %s, recorded or not", async (_, other) => {
    for (const recorded of [true, false]) {
      jest.mocked(adminAlert).mockClear();
      const { vm, volume, next } = await second();
      if (recorded) expect(await start(next)).toEqual(RESTORED);
      const { id } = await volumeOf(vm);
      const mark = {
        volume: id,
        instance: next.instance,
        snapshot: volume.head!.snapshot,
        folder: {},
        ...other,
      };
      writeFileSync(
        join(next.dir, "state", "restored-home.json"),
        JSON.stringify(mark),
      );
      expect(await start(next)).toEqual(HELD);
      await isHeld(vm, next);
    }
  });

  test.each(["", "[1]", "x".repeat(100_000)])(
    "a mark that can't be read: %#",
    async (text) => {
      const { vm, next } = await second();
      expect(await start(next)).toEqual(RESTORED);
      writeFileSync(join(next.dir, "state", "restored-home.json"), text);
      expect(await start(next)).toEqual(HELD);
      await isHeld(vm, next);
    },
  );

  test("a note about another save than the hub's row: no exchange", async () => {
    const { vm, next } = await second();
    breakAt(next, NOTE, true);
    expect(await start(next)).toMatchObject(NOT_YET);
    const file = join(next.dir, "state", "restore", "note.json");
    const note = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...note, snapshot: "ab".repeat(32) }));
    expect(await start(next)).toEqual(HELD);
    expect(next.files).toEqual(["of the image"]);
    await isHeld(vm, next);
  });

  test("folders that are neither as noted nor exchanged", async () => {
    const { vm, next } = await second();
    breakAt(next, NOTE, true);
    await start(next);
    renameSync(next.home, join(next.homes, "moved"));
    mkdirSync(next.home);
    expect(await start(next)).toEqual(HELD);
    await isHeld(vm, next);
  });

  test("a file system without an identity", async () => {
    const { vm, next } = await second();
    writeFileSync(join(next.dir, "bin", "findmnt"), "#!/bin/sh\nexit 1\n");
    expect(await start(next)).toEqual(HELD);
    expect(next.files).toEqual(["of the image"]);
    await isHeld(vm, next);
  });

  test("an admin has looked, and it is right: it is used, and saved, again", async () => {
    const { vm, volume, next } = await second();
    expect(await start(next)).toEqual(RESTORED);
    next.write("newer.txt");
    rmSync(join(next.dir, "state", "restored-home.json"));
    expect(await start(next)).toEqual(HELD);
    expect(await keep(vm)).toBe(true);
    expect(await start(next)).toEqual(RESTORED);
    expect(await volumeOf(vm)).toMatchObject({
      server_hold: null,
      restored_instance: next.instance,
    });
    expect(await lastSave(next)).toMatchObject({ because: "saved" });
    expect(volume.files.sort()).toEqual(["newer.txt", "notes.txt"]);
  });
});

describe("what is in the save", () => {
  const inSave = (volume: FakeR2, name: string) =>
    join(volume.dir, volume.head!.snapshot, name);

  test.each([
    [
      ".ssh isn't a folder of its own",
      (v: FakeR2, home: string) => {
        symlinkSync(join(home, ".ssh"), inSave(v, ".ssh"));
      },
    ],
    [".ssh is a file", (v: FakeR2) => writeFileSync(inSave(v, ".ssh"), "mine")],
    [
      "the key file isn't a file of its own",
      (v: FakeR2, home: string) => {
        mkdirSync(inSave(v, ".ssh"));
        symlinkSync(
          join(home, "of the image"),
          inSave(v, ".ssh/authorized_keys"),
        );
      },
    ],
    [
      "others may write to .ssh",
      (v: FakeR2) => mkdirSync(inSave(v, ".ssh"), { mode: 0o777 }),
    ],
    ["there is no .ssh", () => {}],
  ])("%s: the VM's present keys, in a real file", async (_, make) => {
    const { volume, next } = await second();
    rmSync(inSave(volume, ".ssh"), { recursive: true, force: true });
    make(volume, next.home);
    expect(await start(next)).toEqual(RESTORED);
    expect(read(next, ".ssh/authorized_keys")).toBe(
      `${next.keys.join("\n")}\n`,
    );
    expect(statSync(join(next.home, ".ssh")).mode & 0o777).toBe(0o700);
    expect(statSync(join(next.home, ".ssh/authorized_keys")).mode & 0o777).toBe(
      0o600,
    );
    // the other folder is as it was
    const [before] = beside(next);
    expect(readFileSync(join(next.homes, before, "of the image"), "utf8")).toBe(
      "of the image",
    );
  });

  test("a try that broke off while .ssh was replaced: the next one restores anew", async () => {
    const { vm, volume, next } = await second();
    rmSync(inSave(volume, ".ssh"), { recursive: true, force: true });
    symlinkSync("elsewhere", inSave(volume, ".ssh"));
    breakAt(next, "    make_ready(new)", true);
    expect(await start(next)).toMatchObject({ kind: "failed" });
    // (a hub that was lost doesn't record a failure)
    await setVolume(vm, "restore_failed_instance=NULL");
    expect(await start(next)).toEqual(RESTORED);
    expect(pulls(volume)).toBe(2);
    expect(beside(next)).toHaveLength(2);
    expect(read(next, ".ssh/authorized_keys")).toContain("hub");
  });
});

describe("a folder that is half restored", () => {
  test("is filled further, if it is of the same save", async () => {
    const { vm, volume, next } = await second();
    breakAt(next, "result = restore(secret)");
    await start(next);
    writeFileSync(join(next.homes, ".cocalc-restore", "half"), "");
    await setVolume(vm, "restore_failed_instance=NULL");
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["half", "notes.txt"]);
    expect(pulls(volume)).toBe(1);
    expect(beside(next)).toHaveLength(1);
  });

  test("is set aside if nobody knows what it is", async () => {
    const { next } = await second();
    mkdirSync(join(next.homes, ".cocalc-restore"));
    writeFileSync(join(next.homes, ".cocalc-restore", "whose"), "");
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["notes.txt"]);
    const names = beside(next).flatMap((name) =>
      readdirSync(join(next.homes, name)),
    );
    expect(names.sort()).toEqual(["of the image", "whose"]);
  });

  test("is set aside if another folder has its name by now", async () => {
    const { vm, next } = await second();
    breakAt(next, "result = restore(secret)");
    await start(next);
    const half = join(next.homes, ".cocalc-restore");
    renameSync(half, join(next.dir, "elsewhere"));
    mkdirSync(half);
    writeFileSync(join(half, "whose"), "");
    await setVolume(vm, "restore_failed_instance=NULL");
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["notes.txt"]);
  });

  test.each([
    ["files that weren't written", { skipped: 1 }],
    ["files of another save", { stale_total: 2 }],
    ["an incomplete folder", { incomplete: true }],
  ])("isn't whole if the tool says so: %s", async (_, said) => {
    const { vm, volume, next } = await second();
    const restored = volume.head!.snapshot;
    volume.say({
      pull: {
        exit: 0,
        stdout: JSON.stringify({ head: volume.head, restored, ...said }),
      },
    });
    expect(await start(next)).toMatchObject({ kind: "failed" });
    expect(next.mark).toBeNull();
    // the next try doesn't take it for whole either
    volume.say({});
    await setVolume(vm, "restore_failed_instance=NULL");
    expect(await start(next)).toEqual(RESTORED);
    expect(next.files).toEqual(["notes.txt"]);
  });

  test("is set aside once if the tool refuses it, not twice", async () => {
    const { vm, volume, next } = await second();
    breakAt(next, "result = restore(secret)");
    await start(next);
    writeFileSync(join(next.homes, ".cocalc-restore", "refuse-me"), "");
    await setVolume(vm, "restore_failed_instance=NULL");
    expect(await start(next)).toEqual(RESTORED);
    expect(pulls(volume)).toBe(2);
    const third = await nextServer(vm, volume);
    volume.say({ pull: { exit: 1, stdout: `{"refused":"other-version"}` } });
    expect(await start(third)).toMatchObject({ kind: "failed" });
    expect(pulls(volume)).toBe(4);
    expect(third.mark).toBeNull();
  });

  test("counts for the room on the disk", async () => {
    const { vm, next } = await second();
    breakAt(next, "result = restore(secret)");
    await start(next);
    // (much more than there is)
    const again = async () => {
      await setVolume(
        vm,
        "restore_failed_instance=NULL,home_bytes=500000000000000",
      );
      return await start(next);
    };
    expect(await again()).toMatchObject({
      message: expect.stringContaining("larger disk"),
    });
    // unless that much of it is there already
    writeFileSync(
      join(next.dir, "bin", "du"),
      `#!/bin/sh\ncase "$*" in *.cocalc-restore) echo 1000000000000000 x;; *) echo 1 x;; esac\n`,
      { mode: 0o755 },
    );
    expect(await again()).toEqual(RESTORED);
  });
});

test("/home/user that isn't a plain folder isn't touched", async () => {
  const { next } = await second();
  renameSync(next.home, join(next.homes, "elsewhere"));
  symlinkSync("elsewhere", next.home);
  expect(await start(next)).toMatchObject({
    kind: "failed",
    message: expect.stringContaining("isn't a plain folder"),
  });
  expect(readdirSync(join(next.homes, "elsewhere"))).toEqual(["of the image"]);
});

describe("a new drive", () => {
  test("starts in the folder that is there, and is marked too", async () => {
    const { vm, server } = await firstServer();
    server.write("of the image");
    expect(await start(server)).toEqual(RESTORED);
    expect(server.files).toEqual(["of the image"]);
    expect(beside(server)).toEqual([]);
    expect(server.mark).toMatchObject({
      instance: server.instance,
      snapshot: null,
    });
    // the first save, then another start on the same server: nothing is restored
    expect(await saveCloudHome(server, "timer")).toEqual(SAVED);
    server.write("later.txt");
    expect(await start(server)).toEqual(RESTORED);
    expect(server.files).toEqual(["later.txt", "of the image"]);
    expect((await volumeOf(vm)).restore_grant).toBeNull();
  });

  test.each([
    [MARK, false],
    [MARK, true],
  ])("the hub is lost at `%s` (after it: %s)", async (line, after) => {
    const { vm, volume, server } = await firstServer();
    server.write("of the image");
    breakAt(server, line, after);
    expect(await start(server)).toMatchObject(NOT_YET);
    expect(await start(server)).toEqual(RESTORED);
    expect(pulls(volume)).toBe(0);
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: server.instance,
      restore_grant: null,
    });
  });
});

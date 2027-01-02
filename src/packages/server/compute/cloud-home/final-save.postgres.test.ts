/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save before a server is deleted, on a real database. The server is the one
// of __tests__/fake-vm.ts, and the provider only deletes it when it is told to.

import adminAlert from "@cocalc/server/messages/admin-alert";
import { getPool } from "@cocalc/server/test";
import {
  auditActions,
  elapse,
  FakeR2,
  FakeServer,
  firstServer,
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import {
  agreeToLoseUnsaved,
  cancelFinalSave,
  finalSaveCloudHome,
  type FinalSaveOptions,
  type FinalSaveResult,
} from "./final-save";
import {
  cloudHomeSaveHealth,
  FINAL_SAVE_RETRY_MS,
  lastGoodSaveAt,
} from "./policy";
import { restoreCloudHome, saveCloudHome } from "./run";

jest.mock("@cocalc/server/messages/admin-alert");

// Unpaid time is counted by the UTC day on which it began, and here time goes by as the
// rows are moved back (elapse). On the real clock that would cross midnight whenever these
// tests run soon after it, or during it. So whoever asks which day it is gets another
// clock: noon as each test begins. All other times are the real ones, as in the database.
let mockAhead = 0;
jest.mock("./policy", () => {
  const policy = jest.requireActual<typeof import("./policy")>("./policy");
  const move = (at: Date | null, ms: number) =>
    at && new Date(at.valueOf() + ms);
  type Unpaid = Parameters<typeof policy.endUnpaidTime>[0];
  const ahead = <V extends Unpaid>(v: V): V => ({
    ...v,
    unpaid_counted_at: move(v.unpaid_counted_at, mockAhead),
    stop_paid_until: move(v.stop_paid_until, mockAhead),
  });
  const back = <R extends Partial<Unpaid>>(r: R): R =>
    r.unpaid_counted_at
      ? { ...r, unpaid_counted_at: move(r.unpaid_counted_at, -mockAhead) }
      : r;
  return {
    ...policy,
    countUnpaidTime: (
      v: Unpaid,
      opts: Parameters<typeof policy.countUnpaidTime>[1],
    ) =>
      back(
        policy.countUnpaidTime(ahead(v), {
          ...opts,
          now: opts.now + mockAhead,
        }),
      ),
    endUnpaidTime: (v: Unpaid, instance: string, now: number) =>
      back(policy.endUnpaidTime(ahead(v), instance, now + mockAhead)),
  };
});
const DAY = 24 * 60 * 60_000;
/** It is now so many ms after midnight (UTC). */
const setTimeOfDay = (ms: number) => {
  mockAhead = ms - (Date.now() % DAY);
};
/** the UTC day that it is now */
const today = () => new Date(Date.now() + mockAhead).toISOString().slice(0, 10);
beforeEach(() => setTimeOfDay(DAY / 2));

const alerts = () => jest.mocked(adminAlert).mock.calls;
beforeEach(() => jest.mocked(adminAlert).mockReset());

useCloudHomeDatabase();

const MINUTE = 60_000;
const KEY = `ssh-ed25519 ${"A".repeat(68)} hub`;
const FAILS = { push: { exit: 1, stdout: "{}", stderr: "no route to host\n" } };
const paid = async () => Infinity;
const unpaid = async () => 0;

async function saved(volume = new FakeR2()) {
  const s = await firstServer(volume);
  await restoreCloudHome(s.server, placement);
  s.server.write("notes.txt", "hello");
  expect(await saveCloudHome(s.server, "timer")).toEqual({ kind: "saved" });
  return s;
}

const finalSave = (
  server: FakeServer,
  opts: Partial<FinalSaveOptions> = {},
): Promise<FinalSaveResult> =>
  finalSaveCloudHome(server, {
    controllerPublicKey: KEY,
    usd_per_hour: 2,
    paidTimeLeft: paid,
    stillWanted: async () => true,
    ...opts,
  });

/** The provider's side of a stop: the server runs, and costs, until it may be deleted
 * or `most` minutes have passed. */
async function stop(
  vm: { id: string },
  server: FakeServer,
  opts: Partial<FinalSaveOptions>,
  most = 24 * 60,
) {
  let minutes = 0;
  let calls = 0;
  for (;;) {
    const result = await finalSave(server, opts);
    calls += 1;
    if (result.action !== "keep-running" || minutes >= most) {
      return { result, minutes, calls };
    }
    const wait = (result.try_again_at?.valueOf() ?? Infinity) - Date.now();
    const ms = Math.max(1000, Math.min(wait, (most - minutes) * MINUTE));
    await elapse(vm, ms);
    minutes += ms / MINUTE;
  }
}

/** What the owner answers to what is shown now. */
async function agreement(vm: { id: string; owner: string }) {
  const v = await volumeOf(vm);
  const { stop_id, last_good_save_at } = cloudHomeSaveHealth(v);
  return {
    instance: v.stop_instance!,
    stop_id: stop_id!,
    account_id: vm.owner,
    shown_save_at: last_good_save_at,
  };
}

/** Someone else saved to the volume: only an operator can say which save counts. */
const elsewhere = (volume: FakeR2) => {
  volume.head = { generation: 9, snapshot: "ab".repeat(32) };
};

const pushes = (volume: FakeR2) =>
  volume.runs.filter(({ op }) => op === "push").length;

describe("a save that works", () => {
  test("comes after the user's programs have ended, and then the server may go", async () => {
    const { vm, volume, server } = await saved();
    server.write("late.txt");
    server.intercept = (command) => {
      if (command.includes(" push ")) expect(server.quiesced).toBe(1);
    };
    const result = await finalSave(server);
    const v = await volumeOf(vm);
    expect(result).toEqual({
      action: "stop",
      because: "saved",
      last_good_save_at: v.last_push_at,
    });
    expect(volume.files).toEqual(["late.txt", "notes.txt"]);
    expect(v).toMatchObject({
      restored_instance: null,
      released_instance: server.instance,
      released_because: "saved",
    });
    expect(volume.runs.at(-1)!.token).toContain(":stop");
    // the hub was restarted before the server was deleted: nothing more to do
    expect(await finalSave(server)).toEqual(result);
    expect(pushes(volume)).toBe(2);
    expect(await auditActions(v.id)).toEqual([
      "cloud_home_restored",
      "cloud_home_saved",
      "cloud_home_saved",
    ]);
  });

  test("a save that is refused because the storage was tidied up meanwhile: the next one is soon, and nobody is asked", async () => {
    const { vm, volume, server } = await saved();
    server.write("late.txt", "new");
    volume.say({ push: { exit: 3, stdout: '{"error":"stale"}' } });
    const result: any = await finalSave(server);
    expect(result).toMatchObject({ action: "keep-running" });
    const v = await volumeOf(vm);
    expect(v).toMatchObject({ save_waits_for: null, stop_attempts: 1 });
    expect(result.try_again_at.valueOf() - v.stop_attempt_at!.valueOf()).toBe(
      FINAL_SAVE_RETRY_MS,
    );
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      stop_fails: false,
      lasting: false,
    });
    volume.say({});
    await elapse(vm, 2 * MINUTE);
    expect(await finalSave(server)).toMatchObject({
      action: "stop",
      because: "saved",
    });
    expect(volume.files).toEqual(["late.txt", "notes.txt"]);
  });

  test("a server that never had /home, or whose /home was deleted, has nothing to save", async () => {
    const nothing = { action: "stop", because: "nothing-to-save" };
    const { vm, volume } = await saved();
    const next = await nextServer(vm, volume);
    expect(await finalSave(next)).toMatchObject(nothing);
    expect(next.commands).toEqual([]);
    // (but a start that came first keeps it)
    const stillWanted = async () => false;
    expect(await finalSave(next, { stillWanted })).toEqual({
      action: "cancelled",
    });
    const other = await saved();
    await setVolume(
      other.vm,
      `state='deleting', password_encrypted=NULL, delete_requested_at=NOW(),
       delete_reason='vm-delete', delete_requested_by=owner_account_id`,
    );
    expect(await finalSave(other.server)).toMatchObject(nothing);
    expect(pushes(other.volume)).toBe(1);
  });

  test("without a cloud /home there is no answer: the caller is wrong about the VM", async () => {
    const { server } = await firstServer();
    const stillWanted = jest.fn(async () => true);
    await expect(finalSave(server, { stillWanted })).rejects.toThrow(
      "no cloud /home",
    );
    expect(stillWanted).not.toHaveBeenCalled();
    expect(await cancelFinalSave(server.instance, paid)).toBe("no-stop");
  });

  test("nor is there one for a server that the VM has replaced", async () => {
    const { vm, volume, server } = await saved();
    await nextServer(vm, volume);
    for (const paidTimeLeft of [paid, unpaid]) {
      await expect(finalSave(server, { paidTimeLeft })).rejects.toThrow(
        "doesn't have /home any more",
      );
    }
    expect(server.quiesced).toBe(0);
    expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
  });

  test("a start that came first: nobody is thrown out, nothing is saved", async () => {
    const { vm, volume, server } = await saved();
    const stillWanted = async () => false;
    expect(await finalSave(server, { stillWanted })).toEqual({
      action: "cancelled",
    });
    expect(server.quiesced).toBe(0);
    expect(pushes(volume)).toBe(1);
    expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
    expect(await cancelFinalSave(server.instance, paid)).toBe("cancelled");
    expect(await cancelFinalSave(server.instance, paid)).toBe("no-stop");
  });

  test("a cancel that comes while somebody finds out who pays: nothing is tried", async () => {
    for (const [then, tried] of [
      ["nothing", 0],
      ["another stop", 0],
      ["another stop", 1],
    ] as const) {
      const { vm, volume, server } = await saved();
      const paidTimeLeft = async () => {
        await cancelFinalSave(server.instance, paid);
        if (then === "another stop") {
          // (its first try is still to come, or was just made)
          const all = "stop_id=gen_random_uuid(), stop_requested_at=NOW()";
          const first = tried ? "stop_attempt_at=NOW(), stop_attempts=1," : "";
          await setVolume(
            vm,
            `${first} stop_instance=restored_instance, ${all}`,
          );
        }
        return Infinity;
      };
      const before = server.commands.length;
      expect(await finalSave(server, { paidTimeLeft })).toEqual({
        action: "cancelled",
      });
      expect(server.commands).toHaveLength(before);
      expect(pushes(volume)).toBe(1);
      expect(await volumeOf(vm)).toMatchObject({
        stop_attempts: tried,
        stop_attempt_at: tried ? expect.any(Date) : null,
      });
    }
  });

  test("a cancel that comes after the question still keeps the server", async () => {
    // (the caller must not let that happen; for an agreement see below)
    for (const paidTimeLeft of [paid, unpaid]) {
      const { vm, volume, server } = await saved();
      const { instance } = server;
      if (paidTimeLeft === unpaid) {
        volume.say(FAILS);
        await stop(vm, server, { paidTimeLeft }, 50);
        await elapse(vm, 20 * MINUTE);
      }
      const stillWanted = async () => {
        expect(await cancelFinalSave(instance, paid)).toBe("cancelled");
        return true;
      };
      expect(await finalSave(server, { paidTimeLeft, stillWanted })).toEqual({
        action: "cancelled",
      });
      const v = await volumeOf(vm);
      expect(v.restored_instance).toBe(instance);
      expect(await auditActions(v.id)).not.toContain("cloud_home_unsaved_lost");
    }
  });

  test("an earlier save that still runs is waited for, not ended", async () => {
    const { volume, server } = await saved();
    server.write("more.txt");
    volume.say({ push: { sleep: 3 } });
    server.intercept = (command) => {
      server.dropAfterMs = command.includes(" push ") ? 1000 : undefined;
      if (command.includes("quiesce:")) {
        // (it made its save, with all that was there)
        expect(volume.head!.generation).toBe(2);
      }
    };
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
    expect(volume.head!.generation).toBe(1);
    server.intercept = ((before) => (command) => {
      if (command.includes("quiesce:")) return before(command);
    })(server.intercept);
    server.dropAfterMs = undefined;
    volume.say({});
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    expect(server.quiesced).toBe(1);
    expect(volume.files).toEqual(["more.txt", "notes.txt"]);
  });

  test("one that doesn't end in time is a failed try, and nobody is thrown out", async () => {
    for (const [exit_code, error] of [
      [96, "an earlier save or restore is still running"],
      [
        127,
        "it could not be found out whether an earlier save still runs: no python3",
      ],
    ] as const) {
      const { vm, server } = await saved();
      server.intercept = (command) =>
        command.startsWith("python3")
          ? { exit_code, stderr: "no python3\n" }
          : undefined;
      expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
      expect(server.quiesced).toBe(0);
      expect(await volumeOf(vm)).toMatchObject({
        error: `Saving /home failed: ${error}`,
        stop_attempts: 1,
      });
    }
  });
});

describe("once /home was let go, that is final", () => {
  // the hub died before it deleted the server, and the owner starts the VM
  test.each(["saved", "discarded", "no-credit"] as const)(
    "%s",
    async (because) => {
      const { vm, volume, server } = await saved();
      const { instance } = server;
      let opts: Partial<FinalSaveOptions> = {};
      if (because !== "saved") {
        volume.say(FAILS);
        await finalSave(server);
      }
      if (because === "discarded") {
        await agreeToLoseUnsaved(await agreement(vm));
      }
      if (because === "no-credit") {
        opts = { paidTimeLeft: unpaid };
        await finalSave(server, opts);
        await elapse(vm, 61 * MINUTE);
      }
      const result = await finalSave(server, opts);
      expect(result).toMatchObject({ action: "stop", because });
      volume.say({});
      const events = await auditActions((await volumeOf(vm)).id);

      const stillWanted = jest.fn(async () => false);
      expect(await finalSave(server, { stillWanted })).toEqual(result);
      expect(stillWanted).not.toHaveBeenCalled();
      expect(await cancelFinalSave(instance, paid)).toBe("too-late");
      expect(await saveCloudHome(server, "timer")).toEqual({
        kind: "not-this-server",
      });
      expect(await finalSave(server, opts)).toEqual(result);
      expect(await auditActions((await volumeOf(vm)).id)).toEqual(events);

      // the next server isn't one that was let go
      const next = await nextServer(vm, volume);
      expect(await cancelFinalSave(next.instance)).toBe("no-stop");
      await restoreCloudHome(next, placement);
      expect(await finalSave(next, { stillWanted })).toEqual({
        action: "cancelled",
      });
      expect(await cancelFinalSave(next.instance)).toBe("cancelled");
    },
  );

  test("also if two hubs work at the same stop", async () => {
    const { vm, server } = await saved();
    let first: FinalSaveResult | undefined;
    const stillWanted = async () => {
      await elapse(vm, 3 * MINUTE);
      first ??= await finalSave(server);
      return true;
    };
    const second = await finalSave(server, { stillWanted }).catch(
      (err) => `${err}`,
    );
    expect(first).toMatchObject({ because: "saved" });
    // (it finds nothing to save there any more, and has the answer the next time)
    expect(second).toContain("doesn't have /home any more");
    expect(await finalSave(server)).toEqual(first);
  });

  test("a loss that can't be recorded is no loss yet", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    await finalSave(server);
    await agreeToLoseUnsaved(await agreement(vm));
    const rename = (from: string, to: string) =>
      getPool().query(`ALTER TABLE ${from} RENAME TO ${to}`);
    await rename("compute_resource_events", "events_away");
    try {
      await expect(finalSave(server)).rejects.toThrow();
    } finally {
      await rename("events_away", "compute_resource_events");
    }
    expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
    expect(await finalSave(server)).toMatchObject({ because: "discarded" });
    expect(await auditActions((await volumeOf(vm)).id)).toContain(
      "cloud_home_unsaved_discarded",
    );
  });
});

describe("a save that fails while the server is paid", () => {
  test("never stops the server by itself, however long it takes", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const { result, calls } = await stop(vm, server, {}, 12 * 60);
    expect(result).toMatchObject({ action: "keep-running" });
    // 5 tries soon, then one an hour
    expect(calls).toBeGreaterThanOrEqual(15);
    expect(calls).toBeLessThanOrEqual(18);
    const v = await volumeOf(vm);
    expect(v).toMatchObject({
      restored_instance: server.instance,
      save_failing_since: expect.any(Date),
      error: "Saving /home failed: no route to host",
      unpaid_ms: 0,
    });
    // and as soon as it works, the stop goes on
    volume.say({});
    server.write("rescued.txt");
    await elapse(vm, 60 * MINUTE);
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    expect(volume.files).toContain("rescued.txt");
  }, 60_000);

  test("the user is thrown out once, and again only when a save has worked", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    await stop(vm, server, {}, 10);
    expect(server.quiesced).toBe(1);
    volume.say({});
    await elapse(vm, 60 * MINUTE);
    const before = pushes(volume);
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    expect(server.quiesced).toBe(2);
    expect(pushes(volume)).toBe(before + 2);
  });

  test("a later try doesn't wait for the hub's clean-up, as timed saves do", async () => {
    const { vm, volume, server } = await saved();
    server.write("late.txt");
    volume.say(FAILS);
    await finalSave(server);
    await elapse(vm, FINAL_SAVE_RETRY_MS);
    volume.say({});
    await setVolume(
      vm,
      "retention_removal_began=NOW(), retention_removal_ended=NULL",
    );
    const before = pushes(volume);
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    // (the one that throws nobody out, and the last one)
    expect(pushes(volume)).toBe(before + 2);
    expect(volume.files).toContain("late.txt");
  });

  test("called too early, it does nothing", async () => {
    const { volume, server } = await saved();
    volume.say(FAILS);
    const first = await finalSave(server);
    const commands = server.commands.length;
    const again = await finalSave(server);
    expect(server.commands).toHaveLength(commands);
    expect(again).toEqual(first);
    const { try_again_at } = first as { try_again_at: Date };
    const minutes = (try_again_at.valueOf() - Date.now()) / MINUTE;
    expect(minutes).toBeGreaterThan(1.5);
    expect(minutes).toBeLessThanOrEqual(2);
  });

  test("one that can't work by itself waits for someone, without a time", async () => {
    const { vm, volume, server } = await saved();
    elsewhere(volume);
    expect(await finalSave(server)).toEqual({
      action: "keep-running",
      try_again_at: undefined,
    });
    await elapse(vm, 24 * 60 * MINUTE);
    expect(await finalSave(server)).toEqual({
      action: "keep-running",
      try_again_at: undefined,
    });
    expect(pushes(volume)).toBe(2);
    // the admins are told at once, and again (adminAlert drops the same in one day)
    const { id } = await volumeOf(vm);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[0][0]).toMatchObject({
      subject: `The cloud /home of a VM can't be saved: volume ${id}`,
      body: expect.stringContaining("It runs on until"),
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
  });

  test("one that the owner has to repair is tried every hour, and throws nobody out before it works", async () => {
    const { vm, volume, server } = await saved();
    volume.say({
      push: {
        exit: 0,
        stdout: JSON.stringify({
          head: { generation: 2, snapshot: "0".repeat(64) },
          skipped_total: 1,
        }),
      },
    });
    const before = pushes(volume);
    const { result } = await stop(vm, server, {}, 5 * 60);
    expect(result).toMatchObject({
      action: "keep-running",
      try_again_at: expect.any(Date),
    });
    // (the first one, and then one an hour)
    expect([5, 6]).toContain(pushes(volume) - before);
    expect(await volumeOf(vm)).toMatchObject({ save_waits_for: "owner" });
    expect(server.quiesced).toBe(1);
    // the owner deletes the file, and does nothing else
    volume.say({});
    await elapse(vm, 60 * MINUTE);
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    expect(server.quiesced).toBe(2);
    expect(alerts()).toEqual([]);
  }, 60_000);

  test("what waits for an operator is tried once by every stop: it may be repaired", async () => {
    for (const paidTimeLeft of [paid, unpaid]) {
      const { vm, volume, server } = await saved();
      server.write("late.txt");
      await setVolume(vm, "save_waits_for='operator', attempts=1");
      expect(await saveCloudHome(server, "timer")).toEqual({ kind: "waiting" });
      expect(await saveCloudHome(server, "owner")).toEqual({ kind: "waiting" });
      expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
        because: "saved",
      });
      expect(volume.files).toContain("late.txt");
      expect(await volumeOf(vm)).toMatchObject({ save_waits_for: null });
    }
    expect(alerts()).toEqual([]);
  });

  test("the admins hear of it also if that try fails for another reason", async () => {
    for (const paidTimeLeft of [paid, unpaid]) {
      jest.mocked(adminAlert).mockReset();
      const { vm, volume, server } = await saved();
      await setVolume(
        vm,
        `save_waits_for='operator', unpaid_ms=${60 * MINUTE},
         unpaid_day='${today()}'`,
      );
      volume.say(FAILS);
      expect(await finalSave(server, { paidTimeLeft })).toMatchObject(
        paidTimeLeft === paid
          ? { action: "keep-running" }
          : { because: "no-credit" },
      );
      expect(alerts()).toHaveLength(1);
      const { subject, body } = alerts()[0][0];
      expect(subject).toContain((await volumeOf(vm)).id);
      if (paidTimeLeft === unpaid) {
        expect(subject).toContain("and it has stopped");
        expect(body).toMatch(/has stopped, and what changed .* is lost/);
        expect(body).not.toMatch(/hour|repaired/);
      }
    }
  });

  test("nor do they hear of lost changes that another call saved meanwhile", async () => {
    const { vm, volume, server } = await saved();
    await setVolume(
      vm,
      `save_waits_for='operator', unpaid_ms=${60 * MINUTE},
       unpaid_day='${today()}'`,
    );
    volume.say(FAILS);
    let looks = 0;
    const paidTimeLeft = async () => {
      if (++looks === 2) {
        await setVolume(
          vm,
          `released_instance=restored_instance, restored_instance=NULL,
           released_because='saved'`,
        );
      }
      return 0;
    };
    await finalSave(server, { paidTimeLeft }).catch(() => {});
    expect(alerts()).toEqual([]);
    // (or right before it lets go)
    const other = await saved();
    await setVolume(
      other.vm,
      `save_waits_for='operator', unpaid_ms=${60 * MINUTE},
       unpaid_day='${today()}'`,
    );
    other.server.intercept = (command) =>
      command.startsWith("python3") ? { exit_code: 1 } : undefined;
    const stillWanted = async () => {
      await setVolume(
        other.vm,
        `released_instance=restored_instance, restored_instance=NULL,
         released_because='saved'`,
      );
      return true;
    };
    expect(
      await finalSave(other.server, { paidTimeLeft: unpaid, stillWanted }),
    ).toMatchObject({ action: "stop", because: "saved" });
    expect(alerts()).toEqual([]);
  });

  test("programs that can't be ended are a failed save", async () => {
    const { vm, volume, server } = await saved();
    server.intercept = (command) =>
      command.includes("quiesce:")
        ? { exit_code: 1, stderr: "quiesce: 2 user process(es) still running" }
        : undefined;
    expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
    expect(pushes(volume)).toBe(1);
    expect(await volumeOf(vm)).toMatchObject({
      attempts: 1,
      error: expect.stringContaining("2 user process(es) still running"),
    });
  });

  test("the last save alone fails: tried less and less, and told", async () => {
    const { vm, server } = await saved();
    server.intercept = (command) =>
      command.includes("quiesce:") ? { exit_code: 1 } : undefined;
    // (each later try begins with a save that works)
    const { calls } = await stop(vm, server, {}, 100);
    expect(calls).toBeLessThanOrEqual(8);
    const v = await volumeOf(vm);
    expect(v.attempts).toBe(1);
    expect(v.stop_attempts).toBeGreaterThanOrEqual(6);
    expect(cloudHomeSaveHealth(v)).toMatchObject({
      stop_fails: true,
      lasting: true,
      overdue: false,
    });
    // a new stop begins anew
    await cancelFinalSave(server.instance, paid);
    expect(cloudHomeSaveHealth(await volumeOf(vm)).stop_fails).toBe(false);
    await finalSave(server);
    expect((await volumeOf(vm)).stop_attempts).toBe(1);
  }, 60_000);

  test("if nobody knows who pays, it isn't stopped either", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const paidTimeLeft = async () => undefined;
    const { result } = await stop(vm, server, { paidTimeLeft }, 5 * 60);
    expect(result).toMatchObject({ action: "keep-running" });
    // nor when that was known before: the time still counts, once it is known again
    await finalSave(server, { paidTimeLeft: unpaid });
    await elapse(vm, 59 * MINUTE);
    expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
      action: "keep-running",
    });
    await elapse(vm, 2 * MINUTE);
    expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
      because: "no-credit",
    });
  }, 60_000);

  test("nor if the save can't work by itself", async () => {
    const { volume, server } = await saved();
    elsewhere(volume);
    const paidTimeLeft = async () => undefined;
    for (let i = 0; i < 2; i++) {
      const result = await finalSave(server, { paidTimeLeft });
      expect(result).toMatchObject({ action: "keep-running" });
      // (who pays has to be asked again soon, and nothing is tried for that)
      const { try_again_at } = result as { try_again_at: Date };
      const minutes = (try_again_at.valueOf() - Date.now()) / MINUTE;
      expect(minutes).toBeGreaterThan(1.9);
      expect(minutes).toBeLessThanOrEqual(2);
      expect(pushes(volume)).toBe(2);
    }
  });
});

describe("the owner agrees to lose what isn't saved", () => {
  async function failing() {
    const s = await saved();
    s.volume.say(FAILS);
    await finalSave(s.server);
    const v = await volumeOf(s.vm);
    return { ...s, shown_save_at: lastGoodSaveAt(v)!, v };
  }

  test("knowing the last good save: the server may go, and that is on record", async () => {
    const { vm, volume, server, shown_save_at, v } = await failing();
    expect(await agreeToLoseUnsaved(await agreement(vm))).toEqual({
      kind: "agreed",
    });
    expect(await volumeOf(vm)).toMatchObject({
      discard_agreed_at: expect.any(Date),
      discard_agreed_by: vm.owner,
      discard_shown_save_at: shown_save_at,
    });
    const before = server.commands.length;
    expect(await finalSave(server)).toEqual({
      action: "stop",
      because: "discarded",
      last_good_save_at: shown_save_at,
    });
    expect(server.commands).toHaveLength(before);
    // the last good save is still there, and the next server gets it
    volume.say({});
    const next = await nextServer(vm, volume);
    expect(await restoreCloudHome(next, placement)).toEqual({
      kind: "restored",
    });
    expect(next.files).toEqual(["notes.txt"]);
    const { rows } = await getPool().query(
      `SELECT actor_account_id, details FROM compute_resource_events
        WHERE resource_id=$1 AND action='cloud_home_unsaved_discarded'`,
      [v.id],
    );
    expect(rows).toEqual([
      {
        actor_account_id: vm.owner,
        details: {
          instance: server.instance,
          last_good_save_at: shown_save_at.toISOString(),
          shown_save_at: shown_save_at.toISOString(),
          unpaid_ms: 0,
        },
      },
    ]);
  });

  test("who then starts the VM after all keeps the server", async () => {
    const { vm, server } = await failing();
    const { instance } = server;
    // before the question, at the question, and right after it (which the caller must
    // not let happen)
    for (const stillWanted of [
      async () => false,
      async () => (await cancelFinalSave(instance, paid)) !== "cancelled",
      async () => (await cancelFinalSave(instance, paid)) === "cancelled",
      // (another stop has begun since: the agreement wasn't about that one)
      async () => {
        await cancelFinalSave(instance, paid);
        await finalSave(server);
        await agreeToLoseUnsaved(await agreement(vm));
        return true;
      },
    ]) {
      await finalSave(server);
      expect(await agreeToLoseUnsaved(await agreement(vm))).toEqual({
        kind: "agreed",
      });
      expect(await finalSave(server, { stillWanted })).toEqual({
        action: "cancelled",
      });
      const v = await volumeOf(vm);
      expect(v).toMatchObject({
        restored_instance: instance,
        released_instance: null,
      });
      expect(await auditActions(v.id)).not.toContain(
        "cloud_home_unsaved_discarded",
      );
      await cancelFinalSave(instance, paid);
    }
  });

  test("shown another time, or by someone else, it isn't an agreement", async () => {
    const { vm, server, shown_save_at } = await failing();
    const right = await agreement(vm);
    for (const shown of [null, new Date(shown_save_at.valueOf() - 1)]) {
      expect(
        await agreeToLoseUnsaved({ ...right, shown_save_at: shown }),
      ).toEqual({
        kind: "changed",
        stop_id: right.stop_id,
        last_good_save_at: shown_save_at,
      });
    }
    await expect(
      agreeToLoseUnsaved({ ...right, account_id: vm.id }),
    ).rejects.toThrow("only the VM's owner");
    expect((await volumeOf(vm)).discard_agreed_at).toBe(null);
    await elapse(vm, 5 * MINUTE);
    expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
  });

  test("of a VM that was never saved: there is no time to show", async () => {
    const { vm, volume, server } = await firstServer();
    await restoreCloudHome(server, placement);
    volume.say(FAILS);
    await finalSave(server);
    const right = await agreement(vm);
    expect(right.shown_save_at).toBe(null);
    expect(
      await agreeToLoseUnsaved({ ...right, shown_save_at: new Date() }),
    ).toMatchObject({ kind: "changed", last_good_save_at: null });
    expect(await agreeToLoseUnsaved(right)).toEqual({ kind: "agreed" });
    expect(await finalSave(server)).toEqual({
      action: "stop",
      because: "discarded",
      last_good_save_at: null,
    });
  });

  test("only for a stop that is under way, and not for the next one", async () => {
    const { vm, volume, server } = await failing();
    const { instance } = server;
    const first = await agreement(vm);
    expect(await agreeToLoseUnsaved(first)).toEqual({ kind: "agreed" });
    // the owner starts the VM again instead
    expect(await cancelFinalSave(instance, paid)).toBe("cancelled");
    expect(await agreeToLoseUnsaved(first)).toEqual({ kind: "no-stop" });
    expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
    // an answer to the first question comes late: it isn't about this stop, although
    // the last good save is still the same
    const second = await agreement(vm);
    expect(second.shown_save_at).toEqual(first.shown_save_at);
    expect(await agreeToLoseUnsaved(first)).toEqual({
      kind: "changed",
      stop_id: second.stop_id,
      last_good_save_at: second.shown_save_at,
    });
    expect((await volumeOf(vm)).discard_agreed_at).toBe(null);
    // nor for the next server
    expect(await agreeToLoseUnsaved(second)).toEqual({ kind: "agreed" });
    volume.say({});
    const next = await nextServer(vm, volume);
    await restoreCloudHome(next, placement);
    const { instance: latest } = next;
    expect(await agreeToLoseUnsaved({ ...second, instance: latest })).toEqual({
      kind: "no-stop",
    });
    expect(await agreeToLoseUnsaved(second)).toEqual({ kind: "no-stop" });
    volume.say(FAILS);
    expect(await finalSave(next)).toMatchObject({ action: "keep-running" });
    expect((await volumeOf(vm)).discard_agreed_at).toBe(null);
  });

  test("a late answer isn't one for the next stop of a VM that was never saved", async () => {
    const { vm, volume, server } = await firstServer();
    await restoreCloudHome(server, placement);
    volume.say(FAILS);
    await finalSave(server);
    const first = await agreement(vm);
    await cancelFinalSave(server.instance, paid);
    await finalSave(server);
    expect(await agreeToLoseUnsaved(first)).toMatchObject({
      kind: "changed",
      last_good_save_at: null,
    });
    await elapse(vm, 5 * MINUTE);
    expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
  });

  test("the next good save ends it, also one with nothing new", async () => {
    for (const change of [true, false]) {
      const { vm, volume, server } = await failing();
      await agreeToLoseUnsaved(await agreement(vm));
      volume.say({});
      if (change) server.write("newer.txt");
      // (the timer goes on while the stop waits)
      expect(await saveCloudHome(server, "timer")).toEqual({ kind: "saved" });
      expect(await volumeOf(vm)).toMatchObject({
        discard_agreed_at: null,
        discard_agreed_by: null,
        discard_shown_save_at: null,
      });
      volume.say(FAILS);
      await elapse(vm, 5 * MINUTE);
      server.write("newest.txt");
      expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
      expect((await volumeOf(vm)).restored_instance).toBe(server.instance);
    }
  });

  test("also a save that ends just before the server would be let go", async () => {
    const { vm, volume, server } = await failing();
    await agreeToLoseUnsaved(await agreement(vm));
    volume.say({});
    server.write("newer.txt");
    const stillWanted = async () => {
      await saveCloudHome(server, "timer");
      return true;
    };
    const result = await finalSave(server, { stillWanted });
    expect(result).toMatchObject({ action: "keep-running" });
    const { try_again_at } = result as { try_again_at: Date };
    expect(try_again_at.valueOf()).toBeLessThanOrEqual(Date.now());
    const v = await volumeOf(vm);
    expect(v.restored_instance).toBe(server.instance);
    expect(await auditActions(v.id)).not.toContain(
      "cloud_home_unsaved_discarded",
    );
    // the stop goes on
    await elapse(vm, 3 * MINUTE);
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
  });
});

describe("a save that fails while nobody pays", () => {
  const cost = (minutes: number, usd_per_hour: number) =>
    (minutes / 60) * usd_per_hour;

  test.each([
    ["a cheap server: an hour", 2, 60],
    ["one of $20 an hour: $5", 20, 15],
    ["one without a known price: an hour", 0, 60],
  ])(
    "%s",
    async (_, usd_per_hour, most) => {
      const { vm, volume, server } = await saved();
      volume.say(FAILS);
      const opts = { usd_per_hour, paidTimeLeft: unpaid };
      const { result, minutes, calls } = await stop(vm, server, opts);
      const v = await volumeOf(vm);
      expect(result).toEqual({
        action: "stop",
        because: "no-credit",
        last_good_save_at: v.last_push_at,
      });
      expect(minutes).toBeGreaterThan(most - 1);
      expect(minutes).toBeLessThanOrEqual(most + 0.1);
      expect(cost(minutes, usd_per_hour)).toBeLessThanOrEqual(5.05);
      expect(calls).toBeGreaterThan(most / 3);
      expect(v.restored_instance).toBe(null);
      expect(await auditActions(v.id)).toContain("cloud_home_unsaved_lost");
      // the last good save is kept
      volume.say({});
      const next = await nextServer(vm, volume);
      await restoreCloudHome(next, placement);
      expect(next.files).toEqual(["notes.txt"]);

      // the same again on the same day: no second hour, only one try
      volume.say(FAILS);
      const tries = pushes(volume);
      const again = await stop(vm, next, opts);
      expect(again.result).toMatchObject({ because: "no-credit" });
      expect(again.calls).toBe(1);
      expect(pushes(volume)).toBe(tries + 1);
      // the next day has its own
      const third = await nextServer(vm, volume);
      volume.say({});
      await restoreCloudHome(third, placement);
      await setVolume(vm, "unpaid_day='2020-01-01'");
      expect(await finalSave(third, opts)).toMatchObject({ because: "saved" });
    },
    120_000,
  );

  /** On the VM a try ends a little before the time is over. The rest isn't enough for
   * another one, so nothing but the end of that time follows. */
  const untilStop = async (
    server: FakeServer,
    opts: Partial<FinalSaveOptions>,
  ) => {
    const first = await finalSave(server, opts);
    if (first.action !== "keep-running") return first;
    const wait = first.try_again_at!.valueOf() - Date.now();
    expect(wait).toBeLessThan(2000);
    await new Promise((done) => setTimeout(done, Math.max(0, wait) + 20));
    return await finalSave(server, opts);
  };

  describe("refused because the volume had changed", () => {
    const CHANGED = { push: { exit: 3, stdout: '{"error":"stale"}' } };
    /** The hub's clean-up began to remove something so many minutes ago. */
    const removal = (vm: { id: string }, began: number, ended?: number) =>
      setVolume(
        vm,
        `retention_removal_began=NOW() - interval '${began} minutes',
         retention_removal_ended=${ended == null ? "NULL" : `NOW() - interval '${ended} minutes'`},
         retention_removal_excused=FALSE`,
      );
    /** no time is left today, but the day's extra try */
    const usedUp = async () => {
      const s = await saved();
      s.server.write("late.txt");
      await setVolume(
        s.vm,
        `unpaid_day='${today()}', unpaid_ms=${60 * MINUTE}`,
      );
      s.volume.say(CHANGED);
      return s;
    };
    const opts = { paidTimeLeft: unpaid };

    test("while the hub cleaned up: one more whole try, which saves all", async () => {
      const { vm, volume, server } = await usedUp();
      await removal(vm, 5);
      expect(await finalSave(server, opts)).toMatchObject({
        action: "keep-running",
      });
      const v = await volumeOf(vm);
      expect(v).toMatchObject({
        stop_attempt_at: null,
        unpaid_try_day: null,
        retention_removal_excused: true,
      });
      expect(v.unpaid_ms).toBeLessThanOrEqual(60 * MINUTE);
      volume.say({});
      expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("late.txt");
    });

    test("again, for the same removal: it stops", async () => {
      const { vm, volume, server } = await usedUp();
      await removal(vm, 5);
      await finalSave(server, opts);
      const before = pushes(volume);
      expect(await finalSave(server, opts)).toMatchObject({
        because: "no-credit",
      });
      expect(pushes(volume)).toBe(before + 1);
    });

    test.each([
      ["and the hub removed nothing", null, CHANGED],
      ["and the removal had ended before", [30, 20], CHANGED],
      ["or rather, for another reason", [5], FAILS],
    ] as const)("%s: it stops as always", async (_, times, says) => {
      const { vm, volume, server } = await usedUp();
      if (times) await removal(vm, times[0], times[1]);
      volume.say(says as any);
      expect(await finalSave(server, opts)).toMatchObject({
        because: "no-credit",
      });
    });

    test("late: the time and the money that it took are given back", async () => {
      const { vm, volume, server } = await saved();
      const costs = { ...opts, usd_per_hour: 30 };
      volume.say(CHANGED);
      await removal(vm, 1);
      server.intercept = async (command) => {
        // (the money of the day would be used up)
        if (command.includes(" push ")) await elapse(vm, 40 * MINUTE);
        return undefined;
      };
      expect(await finalSave(server, costs)).toMatchObject({
        action: "keep-running",
      });
      const v = await volumeOf(vm);
      expect(v.unpaid_ms).toBeLessThan(MINUTE);
      // ($20 of it, and no more than $5 are given back)
      expect(v.unpaid_usd).toBeCloseTo(15, 0);
      server.intercept = undefined;
      volume.say({});
      expect(await finalSave(server, costs)).toMatchObject({
        because: "saved",
      });
    });
  });

  describe("a paid try that is refused because the hub cleans up", () => {
    const refused = { push: { exit: 3, stdout: '{"error":"stale"}' } };
    const UNDER_WAY = `retention_removal_began=NOW() - interval '1 minute',
      retention_removal_ended=NULL, retention_removal_excused=FALSE`;
    /** the server is paid for so many minutes more */
    const begin = async (minutes: number, unpaid_ms = 0) => {
      const s = await saved();
      s.server.write("late.txt");
      await setVolume(
        s.vm,
        `unpaid_day='${today()}', unpaid_ms=${unpaid_ms}, ${UNDER_WAY}`,
      );
      s.volume.say(refused);
      const first = await finalSave(s.server, {
        paidTimeLeft: async () => minutes * MINUTE,
      });
      expect(first).toMatchObject({ action: "keep-running" });
      return s;
    };

    test("is an ordinary failure, and the next one saves while that goes on", async () => {
      const { vm, volume, server } = await begin(300);
      expect(await volumeOf(vm)).toMatchObject({
        stop_attempts: 1,
        stop_attempt_at: expect.any(Date),
        retention_removal_excused: false,
      });
      const before = pushes(volume);
      volume.say({});
      // (not at once)
      await finalSave(server);
      expect(pushes(volume)).toBe(before);
      await setVolume(
        vm,
        `stop_attempt_at=stop_attempt_at - interval '${FINAL_SAVE_RETRY_MS} milliseconds'`,
      );
      expect(await finalSave(server)).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("late.txt");
    });

    test("not even five of them make the next one late, and its user is thrown out once", async () => {
      const { vm, volume, server } = await begin(300);
      const later = async () =>
        await setVolume(
          vm,
          `stop_attempt_at=stop_attempt_at - interval '${FINAL_SAVE_RETRY_MS} milliseconds'`,
        );
      for (let i = 2; i <= 6; i++) {
        await later();
        await finalSave(server);
        expect(volume.runs.filter(({ op }) => op === "push")).toHaveLength(
          i + 1,
        );
      }
      const v = await volumeOf(vm);
      expect(v.stop_attempts).toBe(1);
      expect(cloudHomeSaveHealth(v).stop_fails).toBe(false);
      expect(server.quiesced).toBe(1);
      volume.say({});
      await setVolume(vm, "retention_removal_ended=NOW()");
      await later();
      expect(await finalSave(server)).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("late.txt");
    });

    test("and once nobody pays, one that is refused by the same removal is given back", async () => {
      const { vm, volume, server } = await begin(300, 60 * MINUTE);
      const opts = { paidTimeLeft: unpaid };
      expect(await finalSave(server, opts)).toMatchObject({
        action: "keep-running",
      });
      expect(await volumeOf(vm)).toMatchObject({
        unpaid_try_day: null,
        retention_removal_excused: true,
      });
      volume.say({});
      expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("late.txt");
    });

    test("without a removal at that time it counts like any other", async () => {
      const { vm, server } = await begin(300);
      await setVolume(
        vm,
        `retention_removal_began=NOW() - interval '30 minutes',
         retention_removal_ended=NOW() - interval '20 minutes',
         stop_attempt_at=stop_attempt_at - interval '${FINAL_SAVE_RETRY_MS} milliseconds'`,
      );
      await finalSave(server);
      expect(await volumeOf(vm)).toMatchObject({
        stop_attempts: 2,
        retention_removal_excused: false,
      });
    });

    test("nothing is given up if the paid time ends while that goes on, and no time is left today", async () => {
      const { vm, volume, server } = await saved();
      server.write("late.txt");
      await setVolume(vm, `unpaid_day='${today()}', unpaid_ms=${60 * MINUTE}`);
      volume.say(FAILS);
      await finalSave(server);
      await setVolume(
        vm,
        `${UNDER_WAY}, stop_attempt_at=stop_attempt_at - interval '${FINAL_SAVE_RETRY_MS} milliseconds'`,
      );
      // the next try, with 5 minutes left, and then the credit ends
      const before = pushes(volume);
      volume.say(refused);
      await finalSave(server, { paidTimeLeft: async () => 5 * MINUTE });
      expect(pushes(volume)).toBe(before + 1);
      volume.say({});
      expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
        because: "saved",
      });
      expect(volume.files).toContain("late.txt");
    });

    test("the day's extra try is given back, if it was that", async () => {
      const { vm, volume, server } = await begin(5, 60 * MINUTE);
      expect(await volumeOf(vm)).toMatchObject({
        stop_attempt_at: null,
        unpaid_try_day: null,
        retention_removal_excused: true,
      });
      volume.say({});
      expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
        because: "saved",
      });
      expect(volume.files).toContain("late.txt");
    });
  });

  test("a refused try is given back also if nobody can say then who pays", async () => {
    const { vm, volume, server } = await saved();
    await setVolume(
      vm,
      `unpaid_day='${today()}', unpaid_ms=${60 * MINUTE},
       retention_removal_began=NOW() - interval '1 minute',
       retention_removal_excused=FALSE`,
    );
    volume.say({ push: { exit: 3, stdout: '{"error":"stale"}' } });
    const answers = [0, undefined];
    await finalSave(server, { paidTimeLeft: async () => answers.shift() });
    expect(await volumeOf(vm)).toMatchObject({
      unpaid_try_day: null,
      retention_removal_excused: true,
    });
    volume.say({});
    expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
      because: "saved",
    });
  });

  test("one that takes long ends with the unpaid time, not after an hour", async () => {
    const { volume, server } = await saved();
    volume.say({ push: { sleep: 20 } });
    const began = Date.now();
    // $5 last 2 seconds
    const opts = { usd_per_hour: 9000, paidTimeLeft: unpaid };
    expect(await untilStop(server, opts)).toMatchObject({
      because: "no-credit",
    });
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(pushes(volume)).toBe(2);
  }, 30_000);

  test("credit that ends during a try: the try ends with it, and the rest counts", async () => {
    const { vm, volume, server } = await saved();
    volume.say({ push: { sleep: 20 } });
    let credit = 1000;
    const paidTimeLeft = async () => {
      const left = credit;
      credit = 0;
      return left;
    };
    expect(
      await untilStop(server, { usd_per_hour: 9000, paidTimeLeft }),
    ).toMatchObject({ because: "no-credit" });
    expect((await volumeOf(vm)).unpaid_ms).toBeGreaterThanOrEqual(1900);
    expect(pushes(volume)).toBe(2);
  }, 30_000);

  test("who adds credit and starts the VM keeps the server", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const opts = { paidTimeLeft: unpaid, stillWanted: async () => false };
    // the limit is used up before anything is tried
    await stop(vm, server, { paidTimeLeft: unpaid }, 50);
    await elapse(vm, 20 * MINUTE);
    expect(await finalSave(server, opts)).toEqual({ action: "cancelled" });
    const v = await volumeOf(vm);
    expect(v.restored_instance).toBe(server.instance);
    expect(await auditActions(v.id)).not.toContain("cloud_home_unsaved_lost");
    // the credit ends during a save that comes before that question
    await cancelFinalSave(server.instance, paid);
    await setVolume(vm, "unpaid_ms = 0, unpaid_usd = 0");
    await finalSave(server);
    await elapse(vm, 3 * MINUTE);
    let credit = 1;
    const paidTimeLeft = async () => credit--;
    await setVolume(vm, `unpaid_day='${today()}', unpaid_ms = ${60 * MINUTE}`);
    const quiesced = server.quiesced;
    expect(await finalSave(server, { ...opts, paidTimeLeft })).toEqual({
      action: "cancelled",
    });
    expect(server.quiesced).toBe(quiesced);
  });

  test("one that waits for somebody has that hour too, and a repair in it saves all", async () => {
    const opts = { paidTimeLeft: unpaid };
    for (const who of ["owner", "operator"]) {
      const { vm, volume, server } = await saved();
      server.write("late.txt");
      const { head } = volume;
      if (who === "operator") elsewhere(volume);
      else
        volume.say({ push: { exit: 1, stdout: '{"refused":"empty-folder"}' } });
      const { result } = await stop(vm, server, opts, 30);
      expect(result).toMatchObject({ action: "keep-running" });
      expect(await volumeOf(vm)).toMatchObject({ save_waits_for: who });
      expect(alerts().length > 0).toBe(who === "operator");
      if (who === "operator") {
        expect(alerts()[0][0]).toMatchObject({
          subject: `The cloud /home of a VM can't be saved, and it stops within an hour: volume ${(await volumeOf(vm)).id}`,
          body: expect.stringContaining("in an hour at most it stops"),
        });
      }
      jest.mocked(adminAlert).mockReset();
      volume.say({});
      volume.head = head;
      await elapse(vm, 3 * MINUTE);
      expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("late.txt");
    }
  }, 60_000);

  test("and if nobody repairs it, the server stops after that hour", async () => {
    const { vm, volume, server } = await saved();
    elsewhere(volume);
    const { result, minutes } = await stop(vm, server, {
      paidTimeLeft: unpaid,
    });
    expect(result).toMatchObject({ because: "no-credit" });
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThanOrEqual(60.1);
    expect(alerts().at(-1)![0].subject).toContain("and it has stopped");
  }, 60_000);

  describe("credit that ends while a paid stop waits", () => {
    /** the credit lasts so many minutes from now, as long as elapse() says */
    const creditFor = (minutes: number) => {
      const end = Date.now() + minutes * MINUTE;
      let gone = 0;
      return {
        paidTimeLeft: async () => Math.max(0, end - Date.now() - gone),
        wait: async (vm: { id: string }, more: number) => {
          gone += more * MINUTE;
          await elapse(vm, more * MINUTE);
        },
      };
    };

    test("is looked at when it ends, also if nothing would be tried then", async () => {
      for (const how of ["often tried", "waits for the owner"]) {
        const { vm, volume, server } = await saved();
        volume.say(FAILS);
        await finalSave(server);
        await setVolume(
          vm,
          how === "often tried" ? "stop_attempts=9" : "save_waits_for='owner'",
        );
        const { paidTimeLeft } = creditFor(10);
        const result = await finalSave(server, { paidTimeLeft });
        expect(result).toMatchObject({ action: "keep-running" });
        const { try_again_at } = result as { try_again_at: Date };
        expect((await volumeOf(vm)).stop_paid_until).toEqual(try_again_at);
        const minutes = (try_again_at.valueOf() - Date.now()) / MINUTE;
        expect(minutes).toBeGreaterThan(9.9);
        expect(minutes).toBeLessThanOrEqual(10);
      }
    });

    test("the unpaid time counts from there, however late that look comes", async () => {
      const { vm, volume, server } = await saved();
      volume.say(FAILS);
      const { paidTimeLeft, wait } = creditFor(10);
      await finalSave(server, { paidTimeLeft });
      await wait(vm, 40);
      await finalSave(server, { paidTimeLeft });
      const v = await volumeOf(vm);
      expect(v.unpaid_ms / MINUTE).toBeCloseTo(30, 0);
      expect(v.unpaid_usd).toBeCloseTo(1, 1);
    });

    describe("and the stop ends before anybody looks", () => {
      const stops = ["is cancelled", "goes on, as the owner agreed"] as const;
      const end = async (
        how: (typeof stops)[number],
        { vm, server }: Awaited<ReturnType<typeof saved>>,
        paidTimeLeft: FinalSaveOptions["paidTimeLeft"],
      ) => {
        if (how === "is cancelled") {
          const { instance } = server;
          expect(await cancelFinalSave(instance, paidTimeLeft)).toBe(
            "cancelled",
          );
        } else {
          expect(await agreeToLoseUnsaved(await agreement(vm))).toEqual({
            kind: "agreed",
          });
          expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
            because: "discarded",
          });
        }
      };

      test.each(stops)("it %s: the unpaid time counts, once", async (how) => {
        const s = await saved();
        const { vm, volume, server } = s;
        volume.say(FAILS);
        const { paidTimeLeft, wait } = creditFor(10);
        await finalSave(server, { paidTimeLeft });
        await wait(vm, 40);
        await end(how, s, paidTimeLeft);
        const v = await volumeOf(vm);
        expect(v.unpaid_ms / MINUTE).toBeCloseTo(30, 0);
        expect(v.unpaid_usd).toBeCloseTo(1, 1);
        expect(v.unpaid_counted_at).toBeNull();
        // hours later, another stop of that day
        await wait(vm, 5 * 60);
        volume.say({});
        const next =
          how === "is cancelled" ? server : await nextServer(vm, volume);
        if (next !== server) await restoreCloudHome(next, placement);
        expect(await finalSave(next, { paidTimeLeft })).toMatchObject({
          because: "saved",
        });
        expect((await volumeOf(vm)).unpaid_ms / MINUTE).toBeCloseTo(30, 0);
      });

      test.each(
        stops.flatMap((how) =>
          (["unknown", "an error", "no answer"] as const).map(
            (then) => [how, then] as const,
          ),
        ),
      )(
        "it %s, and who pays is %s: none",
        async (how, then) => {
          const s = await saved();
          s.volume.say(FAILS);
          const { paidTimeLeft, wait } = creditFor(10);
          await finalSave(s.server, { paidTimeLeft });
          await wait(s.vm, 40);
          const began = Date.now();
          await end(how, s, async () => {
            if (then === "an error")
              throw new Error("the account's bay is away");
            if (then === "no answer") await new Promise(() => {});
            return undefined;
          });
          expect(Date.now() - began).toBeLessThan(15_000);
          const v = await volumeOf(s.vm);
          expect([v.unpaid_ms, v.unpaid_counted_at]).toEqual([0, null]);
        },
        30_000,
      );

      test("but time that is known to be unpaid counts until then, also if that isn't known any more", async () => {
        const { vm, volume, server } = await saved();
        volume.say(FAILS);
        await finalSave(server, { paidTimeLeft: unpaid });
        await elapse(vm, 20 * MINUTE);
        await cancelFinalSave(server.instance, async () => undefined);
        expect((await volumeOf(vm)).unpaid_ms / MINUTE).toBeCloseTo(20, 0);
      });

      test.each([
        [0, 1],
        [undefined, 0],
        [1000, 0],
      ])(
        "it goes on, as the last save works after that, with %s ms of credit then: counted %s",
        async (left, counts) => {
          const { vm, server } = await saved();
          server.intercept = async (command) => {
            if (command.includes(" push ")) {
              await new Promise((done) => setTimeout(done, 1200));
            }
          };
          let answer: number | undefined = 500;
          const paidTimeLeft = async () => {
            const ms = answer;
            answer = left;
            return ms;
          };
          expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
            because: "saved",
          });
          const { unpaid_ms } = await volumeOf(vm);
          expect(unpaid_ms > 600).toBe(counts === 1);
          if (!counts) expect(unpaid_ms).toBe(0);
        },
      );

      test.each(stops)("it %s, after credit was added: none", async (how) => {
        const s = await saved();
        s.volume.say(FAILS);
        const { paidTimeLeft, wait } = creditFor(10);
        await finalSave(s.server, { paidTimeLeft });
        await wait(s.vm, 40);
        await end(how, s, paid);
        expect((await volumeOf(s.vm)).unpaid_ms).toBe(0);
      });
    });

    test("over midnight: it belongs to the day when the credit ended", async () => {
      mockAhead = 0; // (that day is given)
      const { vm, volume, server } = await saved();
      volume.say(FAILS);
      await finalSave(server, { paidTimeLeft: creditFor(10).paidTimeLeft });
      await setVolume(
        vm,
        `unpaid_day='2026-01-01', unpaid_ms=${50 * MINUTE},
         stop_paid_until='2026-01-01T23:55:00Z'`,
      );
      await finalSave(server, { paidTimeLeft: unpaid });
      const v = await volumeOf(vm);
      expect(v.unpaid_day).toBe("2026-01-01");
      expect(v.unpaid_ms).toBeGreaterThan(50 * MINUTE);
    });

    test("and nobody can say who pays just then: that is asked again soon", async () => {
      const { vm, volume, server } = await saved();
      elsewhere(volume);
      const { paidTimeLeft, wait } = creditFor(10);
      await finalSave(server, { paidTimeLeft });
      await wait(vm, 11);
      const result = await finalSave(server, {
        paidTimeLeft: async () => undefined,
      });
      expect(result).toMatchObject({ action: "keep-running" });
      const { try_again_at } = result as { try_again_at: Date };
      expect(try_again_at.valueOf() - Date.now()).toBeLessThanOrEqual(
        2 * MINUTE,
      );
      await wait(vm, 2);
      await finalSave(server, { paidTimeLeft });
      expect((await volumeOf(vm)).unpaid_ms / MINUTE).toBeCloseTo(3, 0);
    });

    /** the day's hour is used up, and a paid stop has failed */
    const usedUp = async () => {
      const s = await saved();
      s.volume.say(FAILS);
      await finalSave(s.server);
      await setVolume(
        s.vm,
        `unpaid_ms=${60 * MINUTE},
         unpaid_day='${today()}'`,
      );
      return s;
    };

    test("a try that begins just before that is a real one all the same", async () => {
      const { vm, volume, server } = await usedUp();
      await elapse(vm, 3 * MINUTE);
      volume.say({});
      server.write("repaired.txt");
      let left = 1;
      const paidTimeLeft = async () => {
        await new Promise((done) => setTimeout(done, 20));
        return left--;
      };
      let result = await finalSave(server, { paidTimeLeft });
      if (result.action === "keep-running") {
        result = await finalSave(server, { paidTimeLeft: unpaid });
      }
      expect(result).toMatchObject({ because: "saved" });
      expect(volume.files).toContain("repaired.txt");
    });

    test("one that was under way as the credit ended isn't made again", async () => {
      const { vm, volume, server } = await usedUp();
      await elapse(vm, 3 * MINUTE);
      const tries = pushes(volume);
      let left = Infinity;
      const paidTimeLeft = async () => {
        const ms = left;
        left = 0;
        return ms;
      };
      expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
        because: "no-credit",
      });
      expect(pushes(volume)).toBe(tries + 1);
    });

    test("small credits, again and again: one more try a day, then it stops at once", async () => {
      const { vm, volume, server } = await usedUp();
      // (the credit is added during the try, and is used up soon)
      let left = 0;
      const paidTimeLeft = async () => {
        const ms = left;
        left = 1000;
        return ms;
      };
      expect(await finalSave(server, { paidTimeLeft })).toMatchObject({
        action: "keep-running",
      });
      const tries = pushes(volume);
      expect(tries).toBe(3);
      await elapse(vm, 3 * MINUTE);
      expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
        because: "no-credit",
      });
      expect(pushes(volume)).toBe(tries);
      // the next server of that day has none either
      const next = await nextServer(vm, volume);
      volume.say({});
      await restoreCloudHome(next, placement);
      expect(await finalSave(next, { paidTimeLeft: unpaid })).toMatchObject({
        because: "no-credit",
      });
      expect(pushes(volume)).toBe(tries);
    });

    test("one more try is made then, before anything is given up", async () => {
      // the owner repaired it long ago, and nobody tried again
      for (const time of ["unpaid_ms=0", `unpaid_ms=${60 * MINUTE}`]) {
        const { vm, volume, server } = await saved();
        volume.say(FAILS);
        await finalSave(server);
        await setVolume(
          vm,
          `save_waits_for='owner', ${time},
           unpaid_day='${today()}'`,
        );
        volume.say({});
        server.write("two days.txt");
        await elapse(vm, 48 * 60 * MINUTE);
        expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject(
          { because: "saved" },
        );
        expect(volume.files).toContain("two days.txt");
      }
    });

    test("but only one, if the time of the day is used up", async () => {
      const { vm, volume, server } = await saved();
      volume.say(FAILS);
      await finalSave(server);
      await setVolume(
        vm,
        `unpaid_ms=${60 * MINUTE},
         unpaid_day='${today()}'`,
      );
      expect(await finalSave(server, { paidTimeLeft: unpaid })).toMatchObject({
        because: "no-credit",
      });
      expect(pushes(volume)).toBe(3);
    });
  });

  test("no time is spent on a save before the one that counts", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const opts = { paidTimeLeft: unpaid };
    await finalSave(server, opts);
    volume.say({});
    await elapse(vm, 3 * MINUTE);
    expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
    expect(server.quiesced).toBe(2);
    expect(pushes(volume)).toBe(3);
  });

  test("a hub that was down meanwhile makes the hour no longer", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const opts = { paidTimeLeft: unpaid };
    expect(await finalSave(server, opts)).toMatchObject({
      action: "keep-running",
    });
    await elapse(vm, 61 * MINUTE);
    const tries = pushes(volume);
    expect(await finalSave(server, opts)).toMatchObject({
      because: "no-credit",
    });
    expect(pushes(volume)).toBe(tries);
  });

  test("the time after a stop was cancelled doesn't count for a later stop", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const opts = { paidTimeLeft: unpaid };
    await stop(vm, server, opts, 10);
    // (the last 5 minutes were counted by no call: they end with the stop)
    await elapse(vm, 5 * MINUTE);
    expect(await cancelFinalSave(server.instance, paid)).toBe("cancelled");
    // it runs on for hours, and then the credit ends again
    await elapse(vm, 5 * 60 * MINUTE);
    volume.say({});
    server.write("later.txt");
    expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
    expect(volume.files).toEqual(["later.txt", "notes.txt"]);
    // what was used before the cancel still counts
    const { unpaid_ms } = await volumeOf(vm);
    expect(unpaid_ms / MINUTE).toBeGreaterThan(14);
    expect(unpaid_ms / MINUTE).toBeLessThan(17);
  });

  test("what good saves take counts too, of every stop on that day", async () => {
    const { vm, volume, server } = await saved();
    // (as if the last save took so long)
    let minutes = 0;
    const slow = (s: FakeServer) => {
      s.intercept = async (command) => {
        if (command.includes(" push ")) await elapse(vm, minutes * MINUTE);
      };
    };
    const opts = { paidTimeLeft: unpaid, usd_per_hour: 3 };
    slow(server);
    minutes = 20;
    expect(await finalSave(server, opts)).toMatchObject({ because: "saved" });
    const first = await volumeOf(vm);
    expect(first.unpaid_ms / MINUTE).toBeCloseTo(20, 0);
    expect(first.unpaid_usd).toBeCloseTo(1, 1);
    const next = await nextServer(vm, volume);
    await restoreCloudHome(next, placement);
    slow(next);
    minutes = 15;
    expect(await finalSave(next, opts)).toMatchObject({ because: "saved" });
    expect((await volumeOf(vm)).unpaid_ms / MINUTE).toBeCloseTo(35, 0);
    expect((await volumeOf(vm)).unpaid_counted_at).toBe(null);
  });

  test("nothing begins on the server once the time is over", async () => {
    // $5 last 2 seconds, and each of these steps uses them up
    const opts = { usd_per_hour: 9000, paidTimeLeft: unpaid };
    for (const [step, after] of [
      ["quiesce:", / push |sb-cloud/],
      [" push ", /^du /],
    ] as const) {
      const { server } = await saved();
      server.write("more.txt");
      const from = server.commands.length;
      server.intercept = async (command) => {
        if (command.includes(step)) {
          await new Promise((done) => setTimeout(done, 2100));
        }
      };
      await finalSave(server, opts);
      const commands = server.commands.slice(from);
      const slow = commands.findIndex((c) => c.includes(step));
      expect(slow).toBeGreaterThanOrEqual(0);
      expect(commands.slice(slow + 1).filter((c) => after.test(c))).toEqual([]);
    }
  }, 30_000);

  test("a server that vanished in that time leaves its end open, not to the next one", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    const opts = { paidTimeLeft: unpaid };
    await stop(vm, server, opts, 10);
    volume.say({});
    // (nobody told the hub that it is gone)
    await elapse(vm, 5 * 60 * MINUTE);
    const next = await nextServer(vm, volume);
    await restoreCloudHome(next, placement);
    await elapse(vm, 5 * 60 * MINUTE);
    expect(await finalSave(next, opts)).toMatchObject({ because: "saved" });
    const { unpaid_ms } = await volumeOf(vm);
    expect(unpaid_ms / MINUTE).toBeGreaterThan(9);
    expect(unpaid_ms / MINUTE).toBeLessThan(12);
  });

  describe("over midnight", () => {
    /** Unlike elapse() alone, this moves the clock on, so it can become another day. */
    const later = async (vm: { id: string }, ms: number) => {
      mockAhead += ms;
      await elapse(vm, ms);
    };
    const opts = { paidTimeLeft: unpaid };

    /** a stop that nobody pays for, from 23:50 to 00:10 */
    const overMidnight = async () => {
      const s = await saved();
      s.volume.say(FAILS);
      setTimeOfDay(DAY - 10 * MINUTE);
      const day = today();
      expect(await finalSave(s.server, opts)).toMatchObject({
        action: "keep-running",
      });
      await later(s.vm, 20 * MINUTE);
      expect(today()).not.toBe(day);
      return { ...s, day };
    };

    test("a stop under way stays with the day when it began, and gets no more time", async () => {
      const { vm, server, day } = await overMidnight();
      expect(await finalSave(server, opts)).toMatchObject({
        action: "keep-running",
      });
      const v = await volumeOf(vm);
      expect(v.unpaid_day).toBe(day);
      expect(v.unpaid_ms / MINUTE).toBeCloseTo(20, 0);
      await later(vm, 39 * MINUTE);
      expect(await finalSave(server, opts)).toMatchObject({
        action: "keep-running",
      });
      // the hour that began at 23:50 ends at 00:50
      await later(vm, 2 * MINUTE);
      expect(await finalSave(server, opts)).toMatchObject({
        action: "stop",
        because: "no-credit",
      });
      expect(await volumeOf(vm)).toMatchObject({ unpaid_day: day });
    });

    test("only time that begins after midnight is a new count", async () => {
      const { vm, server, day } = await overMidnight();
      // credit is added, and ends again on the new day
      expect(await cancelFinalSave(server.instance, unpaid)).toBe("cancelled");
      const before = await volumeOf(vm);
      expect(before.unpaid_day).toBe(day);
      expect(before.unpaid_ms / MINUTE).toBeCloseTo(20, 0);
      await later(vm, 60 * MINUTE);
      await finalSave(server, opts);
      await later(vm, 5 * MINUTE);
      await finalSave(server, opts);
      const v = await volumeOf(vm);
      expect(v.unpaid_day).toBe(today());
      expect(v.unpaid_ms / MINUTE).toBeCloseTo(5, 0);
    });
  });

  test("credit added in time: the owner is asked again", async () => {
    const { vm, volume, server } = await saved();
    volume.say(FAILS);
    await stop(vm, server, { paidTimeLeft: unpaid }, 30);
    const { result } = await stop(vm, server, {}, 5 * 60);
    expect(result).toMatchObject({ action: "keep-running" });
    const v = await volumeOf(vm);
    expect(v.unpaid_ms / MINUTE).toBeGreaterThan(29);
    expect(v.unpaid_ms / MINUTE).toBeLessThan(33);
  }, 60_000);
});

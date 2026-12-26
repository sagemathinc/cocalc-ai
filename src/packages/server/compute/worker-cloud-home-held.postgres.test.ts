/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM whose server has files that aren't as CoCalc has recorded: it is switched off, and
// nothing that the worker does may touch its files before an admin has looked.

import { randomUUID } from "node:crypto";
import { getClient, type PoolClient } from "@cocalc/database/pool";
import type { HeldComputeServer } from "@cocalc/conat/hub/api/compute";
import { getPool } from "@cocalc/server/test";
import {
  alerts,
  alertTexts,
  ask,
  askToDelete,
  charges,
  cloud,
  expectLoss,
  r2,
  read,
  running,
  server,
  until,
  work,
} from "./cloud-home/__tests__/fake-worker";
import { setVolume, volumeOf } from "./cloud-home/__tests__/fake-vm";
import {
  decideCloudHomeOfDeletedVm,
  deleteCloudVolumesOfAccount,
} from "./cloud-home/deletion-request";
import {
  alertHeldServers,
  decideHeldServer,
  HELD_SERVERS_SUBJECT,
  listHeldServers,
} from "./cloud-home/held-servers";
import { holdServer } from "./cloud-home/restore-grant";
import { HELD_SERVER_MESSAGE } from "./cloud-home/run";
import { updateComputeVm } from "./db";

const transaction = async (act: (db: PoolClient) => Promise<unknown>) => {
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    await act(db);
    await db.query("COMMIT");
  } finally {
    db.release();
  }
};

const admin = randomUUID();
beforeAll(() =>
  getPool().query(
    "INSERT INTO accounts (account_id, email_address, groups) VALUES ($1, 'admin@example.com', ARRAY['admin'])",
    [admin],
  ),
);
/** Its line in the list. */
const listed = async (vm: { id: string }) =>
  (await listHeldServers()).find(({ vm_id }) => vm_id === vm.id)!;
const decide = async (
  vm: { id: string },
  decision: "keep" | "give-up",
  line?: HeldComputeServer,
) => {
  const { instance, since, decided } = line ?? (await listed(vm));
  const seen = { instance, since, decided };
  await decideHeldServer({ vm_id: vm.id, seen, decision, account_id: admin });
};
/** What is recorded about the VM's holds, the oldest first. */
const recorded = async (vm: { id: string }) =>
  (
    await getPool().query(
      `SELECT action, status, actor_account_id, details FROM compute_resource_events
        WHERE resource_id=$1
          AND action IN ('cloud_home_server_hold_ended', 'cloud_home_unsaved_lost')
        ORDER BY created_at, action`,
      [(await volumeOf(vm)).id],
    )
  ).rows;
const decisions = async (vm: { id: string }) =>
  (await recorded(vm))
    .filter(({ action }) => action === "cloud_home_server_hold_ended")
    .map(
      ({ status, details }) =>
        `${details.decision}: ${details.refused ?? status}`,
    );

/** "a" is saved, "b" isn't. */
async function inUse() {
  const vm = await running("a");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  await ask(vm, "running");
  await until(vm, "ready");
  server(vm).write("b");
  return vm;
}

/** And what the server says about its /home is wrong. */
async function held() {
  const vm = await inUse();
  expect(await holdServer((await volumeOf(vm)).id, `${vm.id}:g2`, "mark")).toBe(
    true,
  );
  return vm;
}

/** Whatever is tried, its files stay as they are, and it is off. */
async function staysUntouched(vm: { id: string }) {
  const { commands } = server(vm);
  const before = commands.length;
  const calls = cloud.calls.length;
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
  expect(commands).toHaveLength(before);
  expect(r2.files).toEqual(["a"]);
  expect(cloud.of(vm)!.status).toBe("stopped");
  // (it was at most switched off)
  expect(cloud.calls.slice(calls).filter((call) => call !== "stop")).toEqual(
    [],
  );
  // (and it isn't taken for lost, or for one that its user shut down)
  expect(cloud.made).toHaveLength(2);
  expect((await volumeOf(vm)).restored_instance).toBe(`${vm.id}:g2`);
  expect((await charges(vm)).pop()).not.toBe("running...");
}

it("a stop waits: the server is switched off with its files, and its owner isn't charged", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({
    state: "stopping",
    error: HELD_SERVER_MESSAGE,
  });
  expect((await charges(vm)).pop()).toBe("stopped...");
  const list = await listHeldServers();
  expect(list.filter(({ vm_id }) => vm_id === vm.id)).toEqual([
    expect.objectContaining({
      instance: `${vm.id}:g2`,
      why: "mark",
      decided: null,
      off: true,
      usd_per_hour: expect.any(Number),
    }),
  ]);
});

it("a server in use whose note isn't right any more is held by the next start, and switched off", async () => {
  const vm = await inUse();
  const { mark } = server(vm);
  server(vm).mark = { ...mark, snapshot: "0".repeat(64) };
  await ask(vm, "stopped");
  await ask(vm, "running");
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // (the same once it is right again: only an admin ends it)
  server(vm).mark = mark;
  await staysUntouched(vm);
  // (its start was given up)
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
  expect((await read(vm)).error).toContain("You can start the VM again");
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a", "b"]);
  expect((await read(vm)).error).toBeNull();
});

/** Its silence began so long ago. */
const silentFor = (vm: { id: string }, minutes: number) =>
  setVolume(
    vm,
    `no_answer=jsonb_set(no_answer,'{since}',to_jsonb('${new Date(Date.now() - minutes * 60_000).toISOString()}'::text))`,
  );

it("a server that gives no answer about its files isn't waited for without end: it is held, and off", async () => {
  const vm = await inUse();
  await updateComputeVm(vm.id, { state: "starting" });
  server(vm).intercept = (command) =>
    command.includes('"action":"look"') ? { exit_code: 255 } : undefined;
  const look = async (minutes: number) => {
    await silentFor(vm, minutes);
    await work(vm).catch(() => {});
    return (await read(vm)).state;
  };
  expect(await look(0)).toBe("starting");
  expect(await look(29)).toBe("starting");
  expect(cloud.of(vm)!.status).toBe("running");
  await look(31);
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // an admin finds that all is well
  server(vm).intercept = undefined;
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("it can't be switched off: that is tried again, and admins read it", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  cloud.stopFails = true;
  for (let i = 0; i < 2; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)).toMatchObject({ status: "running" });
  // (as for any stop: the charge ends with it, not before)
  expect((await charges(vm)).pop()).toBe("running...");
  alertTexts.length = 0;
  await alertHeldServers();
  expect(alertTexts.join()).toContain("IT ISN'T OFF YET");
  cloud.stopFails = false;
  await staysUntouched(vm);
  await alertHeldServers();
  expect(alertTexts.pop()).toContain("It is off");
});

it("one that is off isn't started for its last save", async () => {
  const vm = await held();
  cloud.of(vm)!.status = "stopped";
  await ask(vm, "stopped");
  const calls = cloud.calls.length;
  await staysUntouched(vm);
  expect(cloud.calls).toHaveLength(calls);
  expect(cloud.of(vm)!.status).toBe("stopped");
});

it("a start that is asked for meanwhile doesn't get it either", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await ask(vm, "running");
  await staysUntouched(vm);
  expect((await read(vm)).state).not.toBe("ready");
});

it.each(["start", "reconcile, start"])(
  "it is off, and its owner starts the VM (%s): nothing is changed or switched on at the provider",
  async (actions) => {
    const vm = await held();
    await ask(vm, "stopped");
    await work(vm);
    expect(cloud.of(vm)!.status).toBe("stopped");
    await ask(vm, "running");
    const calls = cloud.calls.length;
    // (a reconcile only queues the start)
    for (const action of actions.split(", ")) await work(vm, action);
    expect(cloud.calls).toHaveLength(calls);
    expect(await read(vm)).toMatchObject({
      desired_state: "stopped",
      error: HELD_SERVER_MESSAGE,
    });
    await staysUntouched(vm);
  },
);

it("keep: its files are saved by the stop that waited, before it is deleted", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
  expect(cloud.machines.size).toBe(0);
  expect(await volumeOf(vm)).toMatchObject({
    server_hold: null,
    released_because: "saved",
  });
  expect((await read(vm)).error).toBeNull();
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a", "b"]);
});

it("keep, and the VM is started: the same server goes on", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  await ask(vm, "running");
  await until(vm, "ready");
  expect(cloud.made).toHaveLength(2);
  expect(server(vm).files).toEqual(["a", "b"]);
  expect((await charges(vm)).pop()).toBe("running...");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("keep, but the server can't be reached: it stays until it can", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  server(vm).intercept = () => ({ exit_code: 255, stderr: "no route" });
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
  server(vm).intercept = undefined;
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("keep, but its files aren't marked within 30 minutes: it is held again, and off", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  const starts = () => cloud.calls.filter((call) => call === "start").length;
  /** Its work finds it off. */
  const look = async () => {
    cloud.of(vm)!.status = "stopped";
    const before = starts();
    await work(vm).catch(() => {});
    return starts() - before;
  };
  expect(await look()).toBe(1);
  await silentFor(vm, 29);
  expect(await look()).toBe(1);
  expect((await volumeOf(vm)).server_hold).toMatchObject({ keep: true });
  await silentFor(vm, 31);
  alerts.length = 0;
  expect(await look()).toBe(0);
  expect((await volumeOf(vm)).server_hold).toEqual({
    instance: `${vm.id}:g2`,
    since: expect.any(String),
    why: "no-answer",
  });
  // (not the text of the first time, which is sent only once a day)
  expect(alerts).toEqual([expect.stringContaining("held again")]);
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // the same by a start, after a second decision
  await decide(vm, "keep");
  await silentFor(vm, 31);
  const began = starts();
  await ask(vm, "running");
  await work(vm, "start");
  expect(starts()).toBe(began);
  await staysUntouched(vm);
  // and once it stays on, all is well
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("give-up: it is deleted, and its owner is told that changes are lost", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  const seen = await listed(vm);
  await decide(vm, "give-up");
  await until(vm, "stopped");
  expectLoss("b");
  expect(await recorded(vm)).toEqual([
    expect.objectContaining({
      action: "cloud_home_server_hold_ended",
      status: "success",
      actor_account_id: admin,
      details: {
        instance: seen.instance,
        since: seen.since,
        decided: null,
        decision: "give-up",
        why: "mark",
      },
    }),
    expect.objectContaining({ action: "cloud_home_unsaved_lost" }),
  ]);
  expect(cloud.machines.size).toBe(0);
  expect((await volumeOf(vm)).lost_changes).toEqual([
    expect.objectContaining({ instance: `${vm.id}:g2` }),
  ]);
  expect((await read(vm)).error).toBeNull();
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a"]);
  await expect(decide(vm, "give-up", seen)).rejects.toThrow("look at the list");
  expect(await decisions(vm)).toEqual(["give-up: success", "give-up: changed"]);
});

describe("a decision is about the hold that the admin saw in the list", () => {
  /** All that a decision could change. */
  const rows = async (vm: { id: string }) => {
    const [{ updated_at: _, ...home }] = (
      await getPool().query(
        "SELECT * FROM compute_cloud_volumes WHERE vm_id=$1",
        [vm.id],
      )
    ).rows;
    const { error, metadata } = await read(vm);
    return { home, error, metadata };
  };
  /** It is refused, that is recorded, and nothing else happened. */
  async function isRefused(
    vm: { id: string },
    decision: "keep" | "give-up",
    seen: HeldComputeServer,
    refused: "changed" | "decided" | "other-server" = "changed",
  ) {
    const before = await rows(vm);
    const events = (await recorded(vm)).length;
    await expect(decide(vm, decision, seen)).rejects.toThrow(
      {
        changed: "look at the list again",
        decided: "already decided",
        "other-server": "another server now",
      }[refused],
    );
    expect(await rows(vm)).toEqual(before);
    // (one that says the same again isn't recorded again)
    const added = (await recorded(vm)).slice(events);
    expect(added).toEqual(
      refused === "decided"
        ? []
        : [
            expect.objectContaining({
              action: "cloud_home_server_hold_ended",
              status: "failure",
              details: expect.objectContaining({ decision, refused }),
            }),
          ],
    );
  }

  it("late, and another server is held by now: that one stays as it is", async () => {
    const vm = await held();
    const seen = await listed(vm);
    await ask(vm, "stopped");
    await decide(vm, "give-up");
    await until(vm, "stopped");
    expectLoss("b");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("c");
    const { id } = await volumeOf(vm);
    expect(await holdServer(id, `${vm.id}:g3`, "folder")).toBe(true);
    await isRefused(vm, "give-up", seen);
    await isRefused(vm, "keep", seen);
    // (also with the time of the present hold: both have to be right)
    const { since } = await listed(vm);
    await isRefused(vm, "give-up", { ...seen, since });
    await decide(vm, "keep");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "c"]);
  });

  it("late, and the same server is held a second time: somebody has to look again", async () => {
    const vm = await held();
    const seen = await listed(vm);
    await ask(vm, "stopped");
    await work(vm);
    await decide(vm, "keep");
    await silentFor(vm, 31);
    cloud.of(vm)!.status = "stopped";
    await work(vm).catch(() => {});
    const now = await listed(vm);
    expect(now).toMatchObject({ instance: seen.instance, decided: null });
    expect(now.since).not.toBe(seen.since);
    await isRefused(vm, "give-up", seen);
    await isRefused(vm, "keep", seen);
    await staysUntouched(vm);
    await decide(vm, "keep", now);
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
  });

  it("give-up after another admin's keep: only by one who has seen that", async () => {
    const vm = await held();
    const seen = await listed(vm);
    await ask(vm, "stopped");
    await decide(vm, "keep");
    await isRefused(vm, "give-up", seen);
    await isRefused(vm, "keep", seen, "decided");
    const kept = await listed(vm);
    expect(kept).toEqual({ ...seen, decided: "keep" });
    await isRefused(vm, "keep", kept, "decided");
    expect(await decisions(vm)).toEqual(["keep: success", "give-up: changed"]);
    await decide(vm, "give-up", kept);
    await until(vm, "stopped");
    expectLoss("b");
    expect((await decisions(vm)).pop()).toBe("give-up: success");
  });

  it("give-up when the hold is gone: the server isn't taken for lost", async () => {
    const vm = await held();
    const seen = await listed(vm);
    await ask(vm, "stopped");
    await work(vm);
    await decide(vm, "keep");
    await ask(vm, "running");
    await until(vm, "ready");
    expect((await volumeOf(vm)).server_hold).toBeNull();
    await isRefused(vm, "give-up", seen);
    await isRefused(vm, "give-up", { ...seen, decided: "keep" });
    expect(await volumeOf(vm)).toMatchObject({
      restored_instance: `${vm.id}:g2`,
      lost_changes: null,
    });
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
  });

  it("keep, but the VM has another server by now: refused", async () => {
    const vm = await held();
    const generation = (n: number) =>
      getPool().query(
        "UPDATE compute_vms SET instance_generation=$2 WHERE id=$1",
        [vm.id, n],
      );
    await generation(3);
    await isRefused(vm, "keep", await listed(vm), "other-server");
    await generation(2);
    await ask(vm, "stopped");
    await staysUntouched(vm);
  });

  it("a refused one doesn't tell the owner that the VM can be started again", async () => {
    const vm = await held();
    const seen = await listed(vm);
    await ask(vm, "stopped");
    await work(vm);
    const { owner_account_id: account_id } = await read(vm);
    await transaction((db) =>
      deleteCloudVolumesOfAccount(db, {
        account_id,
        actor_account_id: null,
        initiator: "test",
      }),
    );
    expect((await read(vm)).error).toBe(HELD_SERVER_MESSAGE);
    await expect(decide(vm, "keep", seen)).rejects.toThrow(
      "can't be saved any more",
    );
    await isRefused(vm, "give-up", { ...seen, decided: "keep" });
    expect((await read(vm)).error).toBe(HELD_SERVER_MESSAGE);
    expect(await decisions(vm)).toEqual(["keep: deleting", "give-up: changed"]);
  });

  /** Of two at once, exactly one is done, and the other one is told so. */
  async function oneOfBoth(
    vm: { id: string },
    both: readonly ("keep" | "give-up")[],
    during: (begin: () => Promise<void>) => Promise<void> = (begin) => begin(),
  ) {
    const seen = await listed(vm);
    let ends: Promise<PromiseSettledResult<void>[]> | undefined;
    await during(async () => {
      ends = Promise.allSettled(
        both.map((decision) => decide(vm, decision, seen)),
      );
    });
    const [first, second] = await ends!;
    const done = first.status === "fulfilled" ? 0 : 1;
    const [won, other] = [both[done], both[1 - done]];
    const again = won === "keep" && other === "keep";
    expect([first, second][done].status).toBe("fulfilled");
    // (in full: another error, like a deadlock, would be a fault)
    expect([first, second][1 - done]).toMatchObject({
      status: "rejected",
      reason: {
        message: again
          ? "an admin has already decided that its files are saved"
          : 'it isn\'t held any more as it was in your list: look at the list again ("cocalc vm held-servers")',
      },
    });
    expect((await decisions(vm)).sort()).toEqual(
      [`${won}: success`, ...(again ? [] : [`${other}: changed`])].sort(),
    );
    await ask(vm, "stopped");
    await until(vm, "stopped");
    if (won === "keep") expect(r2.files.sort()).toEqual(["a", "b"]);
    else expectLoss("b");
    expect(
      (await recorded(vm)).filter(
        ({ action }) => action === "cloud_home_unsaved_lost",
      ),
    ).toHaveLength(won === "keep" ? 0 : 1);
  }

  const pairs = [
    ["keep", "give-up"],
    ["give-up", "keep"],
    ["keep", "keep"],
    ["give-up", "give-up"],
  ] as const;
  it.each(pairs)(
    "%s and %s at the same moment: one of them is done, all of it",
    async (...both) => await oneOfBoth(await held(), both),
  );

  // (PGlite has only one connection)
  const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;

  /** Somebody else has the volume's row while `act` runs, until so many wait. */
  async function whileLocked(
    vm: { id: string },
    waiting: number,
    act: () => Promise<void>,
    change = "id=id",
  ) {
    // (a third connection: the test's pool has only two)
    const other = getClient();
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `UPDATE compute_cloud_volumes SET ${change} WHERE vm_id=$1`,
        [vm.id],
      );
      await act();
      for (let n = 0; n < waiting; ) {
        const { rows } = await other.query(
          `SELECT count(*)::INT AS n FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock'`,
        );
        n = rows[0].n;
      }
      await other.query("COMMIT");
    } finally {
      await other.end();
    }
  }

  postgresIt.each(pairs)(
    "%s and %s, both begun before either can write: they don't block each other",
    async (...both) => {
      const vm = await held();
      await oneOfBoth(vm, both, (begin) => whileLocked(vm, 2, begin));
    },
  );

  postgresIt.each(["keep", "give-up"] as const)(
    "%s, while the hold is being changed: it waits for that, and is refused",
    async (decision) => {
      const vm = await held();
      const seen = await listed(vm);
      let answer: Promise<unknown> | undefined;
      await whileLocked(
        vm,
        1,
        async () => {
          answer = decide(vm, decision, seen).then(
            () => "done",
            (err) => err.message,
          );
        },
        `server_hold=jsonb_set(server_hold, '{since}', '"2026-01-01T00:00:00.000Z"')`,
      );
      expect(await answer).toContain("look at the list again");
      expect(await decisions(vm)).toEqual([`${decision}: changed`]);
      expect(await volumeOf(vm)).toMatchObject({
        server_hold: { why: "mark", since: "2026-01-01T00:00:00.000Z" },
        restored_instance: `${vm.id}:g2`,
      });
    },
  );

  const DECISION = "action <> 'cloud_home_server_hold_ended'";
  const LOSS = "action <> 'cloud_home_unsaved_lost'";
  it.each([
    ["keep", "its record", "compute_resource_events", DECISION],
    ["keep", "the VM's message", "compute_vms", "error IS NOT NULL"],
    ["give-up", "its record", "compute_resource_events", DECISION],
    ["give-up", "the loss", "compute_resource_events", LOSS],
    ["give-up", "the VM's message", "compute_vms", "error IS NOT NULL"],
  ] as const)(
    "%s, and %s can't be written: nothing of it was done, and it can be decided again",
    async (decision, _what, table, check) => {
      const vm = await held();
      await ask(vm, "stopped");
      await work(vm).catch(() => {});
      const before = await rows(vm);
      expect(before.error).toBe(HELD_SERVER_MESSAGE);
      await getPool().query(
        `ALTER TABLE ${table} ADD CONSTRAINT fails CHECK (${check}) NOT VALID`,
      );
      try {
        await expect(decide(vm, decision)).rejects.toThrow('"fails"');
      } finally {
        await getPool().query(`ALTER TABLE ${table} DROP CONSTRAINT fails`);
      }
      expect(await rows(vm)).toEqual(before);
      expect(await recorded(vm)).toEqual([]);
      await staysUntouched(vm);
      await decide(vm, decision);
      await until(vm, "stopped");
      if (decision === "keep") {
        expect(r2.files.sort()).toEqual(["a", "b"]);
      } else {
        expectLoss("b");
      }
    },
  );

  it("one that doesn't name what is in the list is refused, as by an older command line", async () => {
    const vm = await held();
    const seen = await listed(vm);
    const nothing = {
      instance: undefined,
      since: undefined,
      decided: undefined,
    };
    for (const wrong of [
      nothing,
      { instance: undefined },
      { since: undefined },
      { decided: undefined },
      { instance: `${randomUUID()}:g2` },
      { instance: "x" },
      { since: "today" },
      { since: "2026-12-26" },
      { decided: "yes" },
    ]) {
      for (const decision of ["keep", "give-up"] as const) {
        await expect(
          decide(vm, decision, { ...seen, ...wrong } as HeldComputeServer),
        ).rejects.toThrow("name the held server as it is in the list");
      }
    }
    expect(await recorded(vm)).toEqual([]);
    expect(await listed(vm)).toEqual(seen);
    await ask(vm, "stopped");
    await staysUntouched(vm);
  });
});

it("its owner deletes the VM with its /home: that needs no admin", async () => {
  const vm = await held();
  await askToDelete(vm);
  const { owner_account_id } = await read(vm);
  await transaction((db) =>
    decideCloudHomeOfDeletedVm(db, {
      vm_id: vm.id,
      delete_home: true,
      actor_account_id: owner_account_id,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    }),
  );
  await until(vm, "deleted");
  expectLoss("b");
  expect(cloud.machines.size).toBe(0);
});

it("the VM is deleted by the system, as when nobody pays any more: the server stays", async () => {
  const vm = await held();
  const { owner_account_id } = await read(vm);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,1000,'credit',NOW())",
    [owner_account_id],
  );
  await updateComputeVm(vm.id, { desired_state: "deleted" });
  await staysUntouched(vm);
  expect((await charges(vm)).pop()).not.toBe("running...");
  await decide(vm, "keep");
  await until(vm, "deleted");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("the account is closed: the server stays, and only an admin can give it up", async () => {
  const vm = await held();
  const { owner_account_id: account_id } = await read(vm);
  await transaction((db) =>
    deleteCloudVolumesOfAccount(db, {
      account_id,
      actor_account_id: null,
      initiator: "test",
    }),
  );
  await updateComputeVm(vm.id, { desired_state: "deleted" });
  await staysUntouched(vm);
  await expect(decide(vm, "keep")).rejects.toThrow("can't be saved any more");
  expect(await decisions(vm)).toEqual(["keep: deleting"]);
  await staysUntouched(vm);
  await decide(vm, "give-up");
  await until(vm, "deleted");
  expectLoss("b");
  expect(cloud.machines.size).toBe(0);
});

it("a server that vanished holds nothing up", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  cloud.drop(cloud.of(vm)!);
  await until(vm, "stopped");
  expectLoss("b");
  expect((await volumeOf(vm)).server_hold).toBeNull();
});

it("admins are told every day which there are", async () => {
  const vm = await held();
  alerts.length = alertTexts.length = 0;
  expect(await alertHeldServers()).toBeGreaterThan(0);
  expect(alerts).toEqual([HELD_SERVERS_SUBJECT]);
  // (an hour later it says the same: another text would be sent at once, not once a day)
  const [text] = alertTexts.splice(0);
  expect(text).toContain(vm.id);
  const later = Date.now() + 3_600_000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(later);
  await alertHeldServers();
  clock.mockRestore();
  expect(alertTexts).toEqual([text]);
  await ask(vm, "stopped");
  await decide(vm, "keep");
  await until(vm, "stopped");
});

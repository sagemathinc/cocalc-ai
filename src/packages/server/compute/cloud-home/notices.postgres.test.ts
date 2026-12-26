/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What owners and admins are told, on a real database, from rows as final-save.ts and
// run.ts leave them.

import adminAlert from "@cocalc/server/messages/admin-alert";
import { receiveCloudHomeNotice } from "@cocalc/server/notifications/cloud-home";
import { getPool } from "@cocalc/server/test";
import type { CloudHomeNotice } from "@cocalc/util/cloud-home-notices";
import {
  FakeR2,
  firstServer,
  makeVm,
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import { tellCloudHomeOwners } from "./notices";
import { restoreCloudHome, saveCloudHome } from "./run";
import { releaseCloudVolumeInstance, type ReleasedBecause } from "./volumes";

let mockHome: string | undefined;
let mockHomeOf: ((account_id: string) => string) | undefined;
const mockRemote = jest.fn();
jest.mock("@cocalc/server/messages/admin-alert");
jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: async ({ account_id }) => ({
    home_bay_id:
      mockHomeOf?.(account_id) ??
      mockHome ??
      require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
const mockHomedHere = jest.fn();
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  ...jest.requireActual("@cocalc/server/inter-bay/accounts"),
  localAccountRowIfHomedHere: (account_id: string) => mockHomedHere(account_id),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => ({}),
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  ...jest.requireActual("@cocalc/conat/inter-bay/api"),
  createInterBayAccountLocalClient: ({ dest_bay }) => ({
    computeFundingReceiveCloudHomeNotice: (notice) =>
      mockRemote(dest_bay, notice),
  }),
}));

useCloudHomeDatabase();

const alerts = () =>
  jest.mocked(adminAlert).mock.calls.map(([{ subject }]) => subject);

beforeEach(async () => {
  mockHome = undefined;
  mockHomeOf = undefined;
  mockRemote.mockReset();
  mockHomedHere.mockReset();
  jest.mocked(adminAlert).mockReset();
  // (each test has only its own volumes)
  await getPool().query("DELETE FROM compute_cloud_volumes");
  // (no volumes: the next pass begins with the first one)
  await tellCloudHomeOwners();
});

async function saved() {
  const s = await firstServer(new FakeR2());
  await getPool().query("UPDATE compute_vms SET name='gpu-1' WHERE id=$1", [
    s.vm.id,
  ]);
  await restoreCloudHome(s.server, placement);
  s.server.write("notes.txt", "hello");
  expect(await saveCloudHome(s.server, "timer")).toEqual({ kind: "saved" });
  return s;
}

/** Its server is stopped, by a final save that ended so. */
async function stopped(
  { server }: { server: { instance: string } },
  because: ReleasedBecause,
) {
  expect(await releaseCloudVolumeInstance(server.instance, because)).toBe(true);
}

/** all that this owner was told, in order */
async function told(vm: { owner: string }) {
  const { rows } = await getPool().query(
    `SELECT e.payload_json AS p FROM notification_events e
       JOIN notification_targets t USING (event_id)
      WHERE t.target_account_id=$1 ORDER BY e.created_at`,
    [vm.owner],
  );
  return rows.map(({ p }) => ({
    kind: p.cloud_home_notice,
    title: p.title,
    text: p.body_markdown,
  }));
}

const kinds = async (vm: { owner: string }) =>
  (await told(vm)).map(({ kind }) => kind);

/** the notices were sent so long ago */
const toldBefore = (vm: { id: string }, hours: number) =>
  setVolume(
    vm,
    `owner_told = (SELECT jsonb_object_agg(key, value || jsonb_build_object('at',
       to_char((value->>'at')::timestamptz AT TIME ZONE 'UTC' - interval '${hours} hours',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       FROM jsonb_each(owner_told))`,
  );

const FAILING = `save_failing_since=NOW()-interval '1 hour', attempts=5,
  error='Saving /home failed: no \`route\` to host'`;

describe("saves that fail", () => {
  test("a /home over the limit: no more saves by themselves, a stop still saves, and what a lost server means", async () => {
    const { vm, server } = await saved();
    server.limits = async () => ({ max_bytes: 1, max_volumes: 1 });
    server.write("more.txt");
    expect(await saveCloudHome(server, "timer")).toMatchObject({
      kind: "failed",
    });
    await tellCloudHomeOwners();
    const [{ kind, text }] = await told(vm);
    expect(kind).toBe("save-fails");
    for (const said of [
      "isn't being saved",
      "the membership of the VM's owner allows",
      "It is still saved when the VM is stopped",
      "The last good save was at",
      "is lost if its server fails",
      "CoCalc doesn't try again by itself",
    ]) {
      expect(text).toContain(said);
    }
  });

  test("nothing is said while all is well, or a failure may still pass", async () => {
    const { vm } = await saved();
    await tellCloudHomeOwners();
    await setVolume(vm, "save_failing_since=NOW(), attempts=2, error='x'");
    await tellCloudHomeOwners();
    expect(await told(vm)).toEqual([]);
    expect(alerts()).toEqual([]);
  });

  test("told once with the reason and the last good save, and again every day", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    for (let i = 0; i < 3; i++) await tellCloudHomeOwners();
    const [notice, ...more] = await told(vm);
    expect(more).toEqual([]);
    const at = (await volumeOf(vm)).last_push_at!.toISOString();
    expect(notice.title).toBe("The files of your VM aren't being saved: gpu-1");
    expect(notice.text).toContain(
      "The reason: `Saving /home failed: no route to host`.",
    );
    expect(notice.text).toContain(
      `The last good save was at ${at.slice(0, 16).replace("T", " ")} UTC.`,
    );
    expect(notice.text).toContain("CoCalc goes on trying");
    expect(alerts()).toEqual([
      `Cloud /home of a VM, save-fails: volume ${(await volumeOf(vm)).id}`,
    ]);
    await toldBefore(vm, 23);
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toHaveLength(1);
    await toldBefore(vm, 2);
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual(["save-fails", "save-fails"]);
  });

  test("failures that come and go are told every few hours at most", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    await tellCloudHomeOwners();
    await setVolume(vm, "save_failing_since=NOW()");
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toHaveLength(1);
    await toldBefore(vm, 5);
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toHaveLength(2);
  });

  test("who has to act is told so, and the admins only hear what isn't the owner's", async () => {
    const mine = await saved();
    await setVolume(mine.vm, `${FAILING}, save_waits_for='owner'`);
    await tellCloudHomeOwners();
    expect((await told(mine.vm))[0].text).toContain("fix this on the VM");
    expect(alerts()).toEqual([]);
    const ours = await saved();
    await setVolume(ours.vm, `${FAILING}, save_waits_for='operator'`);
    await tellCloudHomeOwners();
    expect((await told(ours.vm))[0].text).toContain("You can't fix this");
    expect(alerts()).toHaveLength(1);
  });

  test("a server that nobody saves is told too, but not one that isn't there", async () => {
    const { vm, volume } = await saved();
    const old = "interval '3 hours'";
    await setVolume(
      vm,
      `last_push_at=last_push_at-${old}, last_restore_at=last_restore_at-${old}`,
    );
    const { rowCount } = await getPool().query(
      "UPDATE compute_vms SET deleted_at=NOW() WHERE id=$1",
      [vm.id],
    );
    expect(rowCount).toBe(1);
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual([]);
    await getPool().query(
      "UPDATE compute_vms SET deleted_at=NULL WHERE id=$1",
      [vm.id],
    );
    await tellCloudHomeOwners();
    const [{ kind, text }] = await told(vm);
    expect(kind).toBe("save-fails");
    expect(text).not.toContain("reason");
    // a stopped VM has nothing to save, nor one whose next server is starting
    const stopped = await saved();
    await setVolume(
      stopped.vm,
      `last_push_at=last_push_at-${old}, last_restore_at=last_restore_at-${old},
       released_instance=restored_instance, restored_instance=NULL,
       released_because='saved'`,
    );
    const next = await saved();
    await setVolume(next.vm, FAILING);
    await nextServer(next.vm, volume);
    await tellCloudHomeOwners();
    expect(await kinds(stopped.vm)).toEqual([]);
    expect(await kinds(next.vm)).toEqual([]);
  });
});

describe("a stop that can't save", () => {
  const STOP = `stop_instance=restored_instance, stop_id=gen_random_uuid(),
    stop_requested_at=NOW(), stop_attempts=1`;

  test("paid: the VM runs on and costs, and that is told instead of the failure", async () => {
    const { vm } = await saved();
    await setVolume(vm, `${STOP}, ${FAILING}`);
    await setVolume(vm, "stop_attempts=5");
    await tellCloudHomeOwners();
    const [{ title, text }, ...more] = await told(vm);
    expect(more).toEqual([]);
    expect(title).toBe("Your VM isn't stopped yet: gpu-1");
    expect(text).toContain("Your VM `gpu-1` is to be stopped");
    expect(text).toContain("you go on paying");
    expect(text).toContain("stop the VM without that save");
    expect(alerts()).toHaveLength(1);
    // another stop, for which it is the same again
    await setVolume(vm, "stop_id=gen_random_uuid()");
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual(["stop-waits", "stop-waits"]);
  });

  test("unpaid: told at the first failure, since an hour is all there is", async () => {
    const { vm } = await saved();
    const unpaid = "unpaid_instance=restored_instance, unpaid_counted_at=NOW()";
    await setVolume(vm, `${STOP}, ${unpaid}`);
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual([]);
    await setVolume(vm, "save_failing_since=NOW(), attempts=1, error='x'");
    await tellCloudHomeOwners();
    const [{ kind, text }] = await told(vm);
    expect(kind).toBe("stop-waits");
    expect(text).toContain("within an hour");
    expect(text).toContain("add credit");
    // paid again, and it still fails
    await setVolume(vm, "unpaid_counted_at=NULL, stop_attempts=5");
    await tellCloudHomeOwners();
    expect((await told(vm))[1].text).toContain("you go on paying");
  });

  test("unpaid, and only an operator can repair it: the same, and its end is told too", async () => {
    const s = await saved();
    const { vm } = s;
    const unpaid = "unpaid_instance=restored_instance, unpaid_counted_at=NOW()";
    await setVolume(
      vm,
      `${STOP}, ${unpaid}, ${FAILING}, save_waits_for='operator'`,
    );
    await tellCloudHomeOwners();
    const [{ text }] = await told(vm);
    expect(text).toContain("within an hour");
    expect(text).not.toContain("Nothing is lost");
    // (final-save.ts has told the admins)
    expect(alerts()).toEqual([]);
    await stopped(s, "no-credit");
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual(["stop-waits", "changes-lost"]);
  });

  test("lost changes are told once, unless the owner agreed to lose them", async () => {
    const lost = await saved();
    await stopped(lost, "no-credit");
    const agreed = await saved();
    await setVolume(agreed.vm, "discard_agreed_by=owner_account_id");
    await stopped(agreed, "discarded");
    const byUs = await saved();
    await setVolume(byUs.vm, "discard_agreed_by=gen_random_uuid()");
    await stopped(byUs, "discarded");
    const fine = await saved();
    await stopped(fine, "saved");
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    const [{ kind, text }, ...more] = await told(lost.vm);
    expect(more).toEqual([]);
    expect(kind).toBe("changes-lost");
    expect(text).toContain("Everything that was saved until then is kept");
    expect(await kinds(byUs.vm)).toEqual(["changes-lost"]);
    expect(await told(agreed.vm)).toEqual([]);
    expect(await told(fine.vm)).toEqual([]);
    expect(alerts()).toHaveLength(1);
  });

  const FAILED = "without a last save of its /home, which had failed. Changes";
  const USED_UP = "to save without credit was used up. Changes";
  test.each([
    ["it failed", "no-credit", "stop_attempts=1", FAILED, USED_UP],
    [
      "no time was left for one",
      "no-credit",
      "stop_attempts=0",
      USED_UP,
      FAILED,
    ],
    // (the tries of an earlier server's stop aren't this one's)
    [
      "an earlier one failed",
      "no-credit",
      "stop_instance='x'",
      USED_UP,
      FAILED,
    ],
    [
      "someone else gave it up before",
      "discarded",
      "stop_attempts=0, discard_agreed_by=gen_random_uuid()",
      "without a last save of its /home. Changes",
      "credit",
    ],
  ] as const)(
    "lost changes are told with what became of the last save: %s",
    async (_, because, row, says, not) => {
      const s = await saved();
      await setVolume(s.vm, STOP);
      await setVolume(s.vm, row);
      await stopped(s, because);
      await tellCloudHomeOwners();
      const [{ text }, ...more] = await told(s.vm);
      expect(more).toEqual([]);
      expect(text).toContain(says);
      expect(text).not.toContain(not);
    },
  );

  test("lost changes are told as they were, also after the VM was started again", async () => {
    const s = await saved();
    const { vm, volume } = s;
    await setVolume(vm, `${STOP}, last_push_at='2026-01-02 03:04Z'`);
    await stopped(s, "no-credit");
    mockHome = "another-bay";
    mockRemote.mockRejectedValue(new Error("no reply"));
    await tellCloudHomeOwners();
    const next = await nextServer(vm, volume);
    await restoreCloudHome(next, placement);
    next.write("notes.txt", "more");
    expect(await saveCloudHome(next, "timer")).toEqual({ kind: "saved" });
    expect((await volumeOf(vm)).released_because).toBe(null);
    await tellCloudHomeOwners();
    expect(await told(vm)).toEqual([]);
    mockHome = undefined;
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    const [{ kind, text }, ...more] = await told(vm);
    expect(more).toEqual([]);
    expect(kind).toBe("changes-lost");
    expect(text).toContain(FAILED);
    expect(text).toContain("Changes after 2026-01-02 03:04 UTC are lost");
    expect((await volumeOf(vm)).lost_changes).toBe(null);
    // (the admins didn't have to wait, and heard it once)
    expect(alerts()).toHaveLength(1);
  });

  test("two stops that lost changes, before the owner could be told of the first", async () => {
    const s = await saved();
    await stopped(s, "no-credit");
    mockHome = "another-bay";
    mockRemote.mockRejectedValue(new Error("no reply"));
    await tellCloudHomeOwners();
    const next = await nextServer(s.vm, s.volume);
    await restoreCloudHome(next, placement);
    await stopped({ server: next }, "no-credit");
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    // (two subjects: a second alert with the same one would be dropped)
    const { id } = await volumeOf(s.vm);
    const about = [s.server, next].map(
      ({ instance }) =>
        `Cloud /home of a VM, changes-lost: volume ${id}, server ${instance}`,
    );
    expect(alerts()).toEqual(about);
    // the second one arrives first
    mockRemote.mockReset();
    mockRemote.mockRejectedValueOnce(new Error("no reply"));
    await tellCloudHomeOwners();
    const waiting = (await volumeOf(s.vm)).lost_changes!;
    expect(waiting.map(({ instance }) => instance)).toEqual([
      s.server.instance,
    ]);
    await tellCloudHomeOwners();
    await tellCloudHomeOwners();
    const ids = mockRemote.mock.calls.map(([, { id }]) => id);
    expect(ids).toEqual([ids[0], ids[1], ids[0]]);
    expect(ids[1]).not.toBe(ids[0]);
    expect((await volumeOf(s.vm)).lost_changes).toBe(null);
    // (the admins had heard of both, whichever the owner heard of first)
    expect(alerts()).toEqual(about);
  });

  test.each([
    ["no credit twice", null, 2],
    ["no credit, and then given up by someone else", "gen_random_uuid()", 1],
  ])(
    "two stops that lost changes before the first pass: %s",
    async (_, given_up_by, told_admins) => {
      const s = await saved();
      await stopped(s, "no-credit");
      const next = await nextServer(s.vm, s.volume);
      await restoreCloudHome(next, placement);
      if (given_up_by)
        await setVolume(s.vm, `discard_agreed_by=${given_up_by}`);
      await stopped({ server: next }, given_up_by ? "discarded" : "no-credit");
      for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
      expect(await kinds(s.vm)).toEqual(["changes-lost", "changes-lost"]);
      const subjects = alerts();
      expect(new Set(subjects).size).toBe(told_admins);
      expect(subjects).toHaveLength(told_admins);
      expect(subjects[0]).toContain(s.server.instance);
    },
  );

  test("a stop that loses changes while a pass goes on is told in the next one", async () => {
    const both = [await saved(), await saved()];
    const ids = await Promise.all(
      both.map(async ({ vm }) => (await volumeOf(vm)).id),
    );
    // (in the order of the pass)
    const [first, second] = ids[0] < ids[1] ? both : [both[1], both[0]];
    await stopped(first, "no-credit");
    await stopped(second, "no-credit");
    mockHome = "another-bay";
    mockRemote.mockImplementationOnce(async () => {
      const next = await nextServer(second.vm, second.volume);
      await restoreCloudHome(next, placement);
      await stopped({ server: next }, "no-credit");
    });
    await tellCloudHomeOwners();
    expect(mockRemote).toHaveBeenCalledTimes(2);
    expect(alerts()).toHaveLength(2);
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    expect(mockRemote).toHaveBeenCalledTimes(3);
    expect(new Set(mockRemote.mock.calls.map(([, { id }]) => id)).size).toBe(3);
    expect(new Set(alerts()).size).toBe(3);
  });

  test("lost changes of a VM that is deleted, or whose volume was detached", async () => {
    const gone = await saved();
    await stopped(gone, "no-credit");
    await getPool().query(
      "UPDATE compute_vms SET deleted_at=NOW() WHERE id=$1",
      [gone.vm.id],
    );
    const detached = await saved();
    await stopped(detached, "no-credit");
    await setVolume(detached.vm, "detached_from_vm_id=vm_id, vm_id=NULL");
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    for (const { vm } of [gone, detached]) {
      const [{ kind, text }, ...more] = await told(vm);
      expect(more).toEqual([]);
      expect(kind).toBe("changes-lost");
      expect(text).toContain("CoCalc stopped your VM `gpu-1` without");
      expect(text).toContain("if you start the VM again");
    }
    const { rows } = await getPool().query(
      `SELECT payload_json->>'resource_id' AS id FROM notification_events e
         JOIN notification_targets t USING (event_id)
        WHERE t.target_account_id=$1`,
      [detached.vm.owner],
    );
    expect(rows).toEqual([{ id: detached.vm.id }]);
    expect(alerts()).toHaveLength(2);
  });

  test("lost changes don't get the name of the VM that has the volume now", async () => {
    const s = await saved();
    await stopped(s, "no-credit");
    const other = await makeVm();
    await getPool().query("UPDATE compute_vms SET name='other' WHERE id=$1", [
      other.id,
    ]);
    await setVolume(s.vm, `vm_id='${other.id}'`);
    await tellCloudHomeOwners();
    const [{ title, text }] = await told(s.vm);
    expect(title).toBe("Changes on your VM are lost");
    expect(text).toContain("CoCalc stopped your VM without");
  });

  test("after the day's extra try: told in advance, once the VM is paid again", async () => {
    const { vm } = await saved();
    const day = (ago = 0) =>
      `to_char((NOW() AT TIME ZONE 'UTC') - interval '${ago} days', 'YYYY-MM-DD')`;
    const used = (ago = 0) =>
      `unpaid_day=${day(ago)}, unpaid_try_day=${day(ago)}, unpaid_ms=3600000`;
    const unpaid = "unpaid_instance=restored_instance, unpaid_counted_at=NOW()";
    // the time of the day is used up, but the extra try is left
    await setVolume(vm, `unpaid_day=${day()}, unpaid_ms=3600000`);
    await tellCloudHomeOwners();
    // that of yesterday doesn't matter
    await setVolume(vm, used(1));
    await tellCloudHomeOwners();
    // the stop itself, which is told in its own words if its save fails
    await setVolume(vm, `${STOP}, ${unpaid}, ${used()}`);
    await tellCloudHomeOwners();
    expect(await told(vm)).toEqual([]);
    // credit was added, and the VM started again
    await setVolume(
      vm,
      "stop_instance=NULL, stop_id=NULL, stop_attempts=0, unpaid_counted_at=NULL",
    );
    for (let i = 0; i < 2; i++) await tellCloudHomeOwners();
    await toldBefore(vm, 23);
    await tellCloudHomeOwners();
    const [{ kind, title, text }, ...more] = await told(vm);
    expect(more).toEqual([]);
    expect(kind).toBe("no-last-save");
    expect(title).toContain("If your credit runs out again today");
    expect(text).toContain("before midnight UTC");
    expect(text).toContain("The last good save was at");
    expect(alerts()).toEqual([]);
    // (so another such day is told again)
    const { owner_told, unpaid_try_day } = await volumeOf(vm);
    expect(owner_told!["no-last-save"]!.episode).toBe(unpaid_try_day);
  });

  test("lost changes of a VM that was never saved", async () => {
    const { vm, server } = await firstServer();
    await restoreCloudHome(server, placement);
    await stopped({ server }, "no-credit");
    await tellCloudHomeOwners();
    const [{ title, text }] = await told(vm);
    expect(title).toBe("Changes on your VM are lost");
    expect(text).toContain("Nothing had been saved before");
    // (it has no name)
    expect(text).toContain("CoCalc stopped your VM without");
  });
});

test("a /home that needs a larger disk is told once for each server", async () => {
  const { vm } = await saved();
  await setVolume(vm, "home_bytes=48000000000, disk_room_bytes=50000000000");
  await tellCloudHomeOwners();
  await toldBefore(vm, 48);
  await tellCloudHomeOwners();
  const [{ kind, text }, ...more] = await told(vm);
  expect(more).toEqual([]);
  expect(kind).toBe("larger-disk");
  expect(text).toContain("takes 48.0 GB");
  expect(text).toContain("needs room for 52.8 GB, and it has 50.0 GB");
  expect(alerts()).toEqual([]);
});

test("one that needs a larger disk and can't be saved is told both, without a contradiction", async () => {
  const { vm } = await saved();
  await setVolume(
    vm,
    `home_bytes=48000000000, disk_room_bytes=50000000000, ${FAILING}`,
  );
  await tellCloudHomeOwners();
  const notices = await told(vm);
  expect(notices.map(({ kind }) => kind).sort()).toEqual([
    "larger-disk",
    "save-fails",
  ]);
  const { text } = notices.find(({ kind }) => kind === "larger-disk")!;
  expect(text).toContain("The last good save of the /home of your VM `gpu-1`");
  expect(text).not.toMatch(/nothing is wrong|everything is saved/i);
});

test("a VM's name is shown as it is", async () => {
  const { vm } = await saved();
  await getPool().query("UPDATE compute_vms SET name=$2 WHERE id=$1", [
    vm.id,
    "a`b **c** [d](e)",
  ]);
  await setVolume(vm, FAILING);
  await tellCloudHomeOwners();
  expect((await told(vm))[0].text).toContain(
    "your VM `a b **c** [d](e)` isn't",
  );
});

describe("delivery", () => {
  test("goes to the owner's home bay, and is repeated until it got there", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    mockHome = "another-bay";
    mockRemote.mockRejectedValueOnce(new Error("no reply"));
    await tellCloudHomeOwners();
    // (only that the admins were)
    expect(Object.keys((await volumeOf(vm)).owner_told!)).toEqual([
      "save-fails:admins",
    ]);
    await tellCloudHomeOwners();
    await tellCloudHomeOwners();
    expect(mockRemote.mock.calls.map(([bay]) => bay)).toEqual([
      "another-bay",
      "another-bay",
    ]);
    const [first, second] = mockRemote.mock.calls.map(
      ([, notice]) => notice as CloudHomeNotice,
    );
    // (the first may have arrived: the same id)
    expect(second).toEqual(first);
    await receiveCloudHomeNotice(first);
    await receiveCloudHomeNotice(second);
    expect(await kinds(vm)).toEqual(["save-fails"]);
    // the next day's is another one
    await toldBefore(vm, 25);
    await tellCloudHomeOwners();
    expect(mockRemote.mock.calls[2][1].id).not.toBe(first.id);
  });

  test("one that can't be sent holds up no other, and all volumes get their turn", async () => {
    const vms: { id: string; owner: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { vm } = await saved();
      await setVolume(vm, FAILING);
      vms.push(vm);
    }
    mockHome = "another-bay";
    mockRemote.mockRejectedValueOnce(new Error("no reply"));
    await tellCloudHomeOwners({ limit: 2 });
    expect(mockRemote).toHaveBeenCalledTimes(2);
    await tellCloudHomeOwners({ limit: 2 });
    expect(mockRemote).toHaveBeenCalledTimes(3);
    await tellCloudHomeOwners({ limit: 2 });
    expect(mockRemote).toHaveBeenCalledTimes(4);
    const accounts = mockRemote.mock.calls.map(([, n]) => n.account_id);
    expect(new Set(accounts)).toEqual(new Set(vms.map(({ owner }) => owner)));
    expect(alerts()).toHaveLength(3);
  });

  test("a bay that doesn't answer is left alone for the rest of the pass, others aren't", async () => {
    const vms: { id: string; owner: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { vm } = await saved();
      await setVolume(vm, FAILING);
      vms.push(vm);
    }
    const failing = async (code?: number | string) => {
      mockRemote.mockReset();
      mockRemote.mockRejectedValue(Object.assign(new Error("x"), { code }));
      mockHome = "another-bay";
      await tellCloudHomeOwners();
      return mockRemote.mock.calls.length;
    };
    for (const silent of [408, 499, 503, "CONNECTION_LOST"])
      expect(await failing(silent)).toBe(1);
    // an answer: another owner's notice can still be right
    for (const answer of [undefined, 403, "23505"])
      expect(await failing(answer)).toBe(3);
    // (each volume's alert was sent once in all these passes)
    expect(alerts()).toHaveLength(3);
    // one owner's bay is silent, the others' isn't
    mockRemote.mockReset();
    mockRemote.mockImplementation(async (bay) => {
      if (bay === "silent") throw Object.assign(new Error("x"), { code: 408 });
    });
    const { rows } = await getPool().query(
      "SELECT vm_id FROM compute_cloud_volumes ORDER BY id",
    );
    const first = vms.find(({ id }) => id === rows[0].vm_id)!.owner;
    mockHomeOf = (account_id) =>
      account_id === first ? "silent" : "another-bay";
    await tellCloudHomeOwners();
    expect(mockRemote.mock.calls.map(([bay]) => bay)).toEqual([
      "silent",
      "another-bay",
      "another-bay",
    ]);
  });

  test("a directory that doesn't answer is asked once in a pass, and not needed for this bay's own accounts", async () => {
    const vms: { id: string; owner: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { vm } = await saved();
      await setVolume(vm, FAILING);
      vms.push(vm);
    }
    const { rows } = await getPool().query(
      "SELECT vm_id FROM compute_cloud_volumes ORDER BY id",
    );
    const owners = rows.map(
      ({ vm_id }) => vms.find(({ id }) => id === vm_id)!.owner,
    );
    const lookups: string[] = [];
    const failing = async (code?: number) => {
      lookups.length = 0;
      mockHomeOf = (account_id) => {
        lookups.push(account_id);
        throw Object.assign(new Error("x"), { code });
      };
      await tellCloudHomeOwners();
      return lookups;
    };
    // (an answer, about this one account)
    expect(await failing()).toEqual(owners);
    expect(mockHomedHere).not.toHaveBeenCalled();
    mockHomedHere.mockImplementation(async (account_id) =>
      account_id === owners[2] ? { account_id } : null,
    );
    expect(await failing(408)).toEqual([owners[0]]);
    expect(mockRemote).not.toHaveBeenCalled();
    const kindsOf = async () =>
      await Promise.all(owners.map(async (owner) => await kinds({ owner })));
    expect(await kindsOf()).toEqual([[], [], ["save-fails"]]);
    // the next pass asks again
    mockHomeOf = undefined;
    await tellCloudHomeOwners();
    expect(await kindsOf()).toEqual(owners.map(() => ["save-fails"]));
  });

  test("only one pass goes on at a time", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    mockHome = "another-bay";
    let answer!: () => void;
    let asked!: () => void;
    const isAsked = new Promise<void>((done) => (asked = done));
    mockRemote.mockImplementation(async () => {
      asked();
      await new Promise<void>((done) => (answer = done));
    });
    const pass = tellCloudHomeOwners();
    await isAsked;
    // (also with other arguments)
    const another = tellCloudHomeOwners({ limit: 5 });
    await new Promise((done) => setTimeout(done, 200));
    expect(mockRemote).toHaveBeenCalledTimes(1);
    answer();
    await Promise.all([pass, another]);
    expect(mockRemote).toHaveBeenCalledTimes(1);
  });

  test("the receiving bay refuses what isn't a notice, or is another account's", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    mockHome = "another-bay";
    await tellCloudHomeOwners();
    const notice: CloudHomeNotice = mockRemote.mock.calls[0][1];
    for (const wrong of [
      { kind: "other" },
      { vm_id: "x" },
      { vm_name: "n".repeat(201) },
      { why: "w".repeat(501) },
      { waits_for: "nobody" },
      { unpaid: "no" },
      { kind: "changes-lost", lost: null },
      { kind: "changes-lost", lost: { at: "x", unpaid: true, tried: true } },
      { kind: "changes-lost", lost: { at: "2026-01-01", unpaid: true } },
      { last_good_save_at: "yesterday" },
      { kind: "larger-disk", sizes: null },
    ]) {
      await expect(
        receiveCloudHomeNotice({ ...notice, ...wrong } as CloudHomeNotice),
      ).rejects.toThrow();
    }
    await receiveCloudHomeNotice(notice);
    mockHome = undefined;
    const other = await saved();
    await expect(
      receiveCloudHomeNotice({ ...notice, account_id: other.vm.owner }),
    ).rejects.toThrow("Conflicting");
    expect(await told(other.vm)).toEqual([]);
  });
});

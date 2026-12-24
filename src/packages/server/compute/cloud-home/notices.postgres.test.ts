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
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import { tellCloudHomeOwners } from "./notices";
import { restoreCloudHome, saveCloudHome } from "./run";

let mockHome: string | undefined;
const mockRemote = jest.fn();
jest.mock("@cocalc/server/messages/admin-alert");
jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: async () => ({
    home_bay_id:
      mockHome ?? require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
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
  mockRemote.mockReset();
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
    expect(text).toContain('Your VM "gpu-1" is to be stopped');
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
    const { vm } = await saved();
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
    await setVolume(
      vm,
      `released_instance=restored_instance, restored_instance=NULL,
       released_because='no-credit'`,
    );
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual(["stop-waits", "changes-lost"]);
  });

  test("lost changes are told once, unless the owner agreed to lose them", async () => {
    const release = (because: string, more = "") =>
      `released_instance=restored_instance, restored_instance=NULL,
       released_because='${because}'${more}`;
    const lost = await saved();
    await setVolume(lost.vm, release("no-credit"));
    const by = (account: string) =>
      release("discarded", `, discard_agreed_by=${account}`);
    const agreed = await saved();
    await setVolume(agreed.vm, by("owner_account_id"));
    const byUs = await saved();
    await setVolume(byUs.vm, by("gen_random_uuid()"));
    const fine = await saved();
    await setVolume(fine.vm, release("saved"));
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
  ])(
    "lost changes are told with what became of the last save: %s",
    async (_, because, row, says, not) => {
      const { vm } = await saved();
      await setVolume(vm, STOP);
      await setVolume(
        vm,
        `${row}, released_instance=restored_instance, restored_instance=NULL,
         released_because='${because}'`,
      );
      await tellCloudHomeOwners();
      const [{ kind, text }, ...more] = await told(vm);
      expect(more).toEqual([]);
      expect(kind).toBe("changes-lost");
      expect(text).toContain(says);
      expect(text).not.toContain(not);
    },
  );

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
    // another day, on which the same happened
    const { owner_told, unpaid_try_day } = await volumeOf(vm);
    expect(owner_told!["no-last-save"]!.episode).toBe(unpaid_try_day);
    await setVolume(
      vm,
      `owner_told=jsonb_set(owner_told, '{no-last-save,episode}', '"2026-01-01"')`,
    );
    await tellCloudHomeOwners();
    expect(await kinds(vm)).toEqual(["no-last-save", "no-last-save"]);
  });

  test("lost changes of a VM that was never saved", async () => {
    const { vm, server } = await firstServer();
    await restoreCloudHome(server, placement);
    await setVolume(
      vm,
      `released_instance=restored_instance, restored_instance=NULL,
       released_because='no-credit'`,
    );
    await tellCloudHomeOwners();
    expect((await told(vm))[0].text).toContain("begins with an empty /home");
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

describe("delivery", () => {
  test("goes to the owner's home bay, and is repeated until it got there", async () => {
    const { vm } = await saved();
    await setVolume(vm, FAILING);
    mockHome = "another-bay";
    mockRemote.mockRejectedValueOnce(new Error("no reply"));
    await tellCloudHomeOwners();
    expect((await volumeOf(vm)).owner_told).toBe(null);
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
    expect(alerts()).toHaveLength(4);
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
      { tried: undefined },
      { last_good_save_at: "yesterday" },
      { kind: "larger-disk", sizes: null },
    ]) {
      await expect(
        receiveCloudHomeNotice({ ...notice, ...wrong } as CloudHomeNotice),
      ).rejects.toThrow();
    }
    await receiveCloudHomeNotice(notice);
    const other = await saved();
    await expect(
      receiveCloudHomeNotice({ ...notice, account_id: other.vm.owner }),
    ).rejects.toThrow("Conflicting");
    expect(await told(other.vm)).toEqual([]);
  });
});

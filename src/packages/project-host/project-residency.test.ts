/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

let localRow: any;
let ledger: any;
jest.mock("./sqlite/projects", () => ({ getProject: () => localRow }));
jest.mock("./sqlite/provisioning", () => ({
  getProjectProvisioning: () => ledger,
}));
let homeVolume: any;
jest.mock("./sqlite/project-volumes", () => ({
  getProjectVolume: (_id: string, kind: string) =>
    kind === "home" ? homeVolume : undefined,
  markProjectVolumeAbsent: (_id: string, kind: string) => {
    if (kind === "home" && homeVolume?.present !== false) {
      homeVolume = { present: false };
    }
    return true;
  },
}));

import {
  assertProjectResident,
  getResidentHomeOrCreate,
  isProjectResident,
  removingHome,
  PROJECT_NOT_RESIDENT,
  whileProjectStorageDeleting,
} from "./project-residency";
import { withProjectVolumeLifecycleLock } from "./project-volume-lifecycle";

describe("whether this host holds a project's files", () => {
  beforeEach(() => {
    homeVolume = undefined;
  });

  it("doesn't once its home was recorded removed, whatever the ledger says", () => {
    localRow = { project_id: "p" };
    ledger = { provisioned: true };
    homeVolume = { present: false };
    expect(isProjectResident("p")).toBe(false);
    // a start or restore records it present again
    homeVolume = { present: true };
    expect(isProjectResident("p")).toBe(true);
  });

  it("does for a provisioned project, and for a new one never started", () => {
    localRow = { project_id: "p" };
    ledger = { provisioned: true };
    expect(isProjectResident("p")).toBe(true);
    // placed, never started: no ledger row, nothing to restore
    ledger = undefined;
    expect(isProjectResident("p")).toBe(true);
  });

  it("doesn't for a project archived or moved away", () => {
    // archive and move delete the local row
    localRow = undefined;
    ledger = undefined;
    expect(isProjectResident("p")).toBe(false);
    // or its ledger says its files aren't here
    localRow = { project_id: "p" };
    ledger = { provisioned: false };
    expect(isProjectResident("p")).toBe(false);
    expect(() => assertProjectResident("p")).toThrow(
      expect.objectContaining({ code: PROJECT_NOT_RESIDENT }),
    );
  });
});

describe("G1 against a deletion racing client file access", () => {
  // a deletion shaped like deleteVolume: the lifecycle lock held from start to
  // the ledger update, the marker set before the caches are invalidated
  function startDeletion() {
    let proceed!: () => void;
    const paused = new Promise<void>((resolve) => (proceed = resolve));
    let invalidated!: () => void;
    const atInvalidation = new Promise<void>((r) => (invalidated = r));
    const done = withProjectVolumeLifecycleLock("p", async () => {
      await whileProjectStorageDeleting("p", async () => {
        home = undefined; // storage removed, caches invalidated
        invalidated();
        await paused; // the window before the ledger update
        ledger = { provisioned: false };
      });
    });
    return { atInvalidation, proceed, done };
  }

  let home: string | undefined;
  let created: number;
  const access = () =>
    getResidentHomeOrCreate({
      project_id: "p",
      existing: async () => home,
      create: async () => {
        created += 1;
        home = "new empty home";
        return home;
      },
    });

  beforeEach(() => {
    localRow = { project_id: "p" };
    ledger = { provisioned: true };
    homeVolume = undefined;
    home = "home";
    created = 0;
  });

  it("refuses a call that arrives after the caches were invalidated", async () => {
    const deletion = startDeletion();
    await deletion.atInvalidation;
    // the ledger still says provisioned: only the marker stops this
    expect(ledger).toEqual({ provisioned: true });
    await expect(access()).rejects.toMatchObject({
      code: PROJECT_NOT_RESIDENT,
    });
    deletion.proceed();
    await deletion.done;
    await expect(access()).rejects.toMatchObject({
      code: PROJECT_NOT_RESIDENT,
    });
    expect(created).toBe(0);
    expect(home).toBeUndefined();
  });

  it("never recreates the home for a call that passed the check just before", async () => {
    // the call checks residency, finds no home, then a deletion starts
    // before it can create one
    home = undefined;
    let deletion: ReturnType<typeof startDeletion> | undefined;
    const call = getResidentHomeOrCreate({
      project_id: "p",
      existing: async () => {
        deletion ??= startDeletion();
        return home;
      },
      create: async () => {
        created += 1;
        return "new empty home";
      },
    });
    await deletion!.atInvalidation;
    deletion!.proceed();
    await expect(call).rejects.toMatchObject({ code: PROJECT_NOT_RESIDENT });
    await deletion!.done;
    expect(created).toBe(0);
  });

  it("still creates the home of a resident project with none yet", async () => {
    home = undefined;
    await expect(access()).resolves.toBe("new empty home");
    expect(created).toBe(1);
  });

  it("lets client access through again when a deletion fails", async () => {
    await expect(
      withProjectVolumeLifecycleLock("p", () =>
        whileProjectStorageDeleting("p", async () => {
          throw new Error("btrfs said no");
        }),
      ),
    ).rejects.toThrow("btrfs said no");
    await expect(access()).resolves.toBe("home");
  });

  it("refuses access queued behind a deletion whose cleanup failed after the home was gone", async () => {
    // A call passes the residency check before the deletion starts; by the
    // time it looks, the home is gone, so it queues for the lifecycle lock.
    // The deletion removes the home (recorded absent), then a later cleanup
    // step throws before the ledger update, and the mark drops.
    let homeGone!: () => void;
    const gone = new Promise<void>((resolve) => (homeGone = resolve));
    let created2 = 0;
    const queued = getResidentHomeOrCreate({
      project_id: "p",
      existing: async () => {
        await gone;
        return home;
      },
      create: async () => {
        created2 += 1;
        return "new empty home";
      },
    });
    const outcome = queued.then(
      () => "created",
      (err) => err?.code,
    );
    const deletion = withProjectVolumeLifecycleLock("p", () =>
      whileProjectStorageDeleting("p", async () => {
        home = undefined;
        homeVolume = { present: false };
        homeGone();
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("persist volume cleanup failed");
      }),
    );
    await expect(deletion).rejects.toThrow("cleanup failed");
    expect(await outcome).toBe(PROJECT_NOT_RESIDENT);
    expect(ledger).toEqual({ provisioned: true });
    expect(created2).toBe(0);
  });

  it("refuses access after a deletion that leaves the ledger to its caller", async () => {
    // e.g. reportProvisioned:false: the ledger still says provisioned
    await withProjectVolumeLifecycleLock("p", () =>
      whileProjectStorageDeleting("p", async () => {
        home = undefined;
        homeVolume = { present: false };
      }),
    );
    await expect(access()).rejects.toMatchObject({
      code: PROJECT_NOT_RESIDENT,
    });
    expect(created).toBe(0);
  });

  it("marks the home absent before removing it, so a cleanup that throws after the delete leaves the project not resident", async () => {
    homeVolume = { present: true };
    let created3 = 0;
    // a waiter that passed the check before the deletion, then finds no home
    let homeGone!: () => void;
    const gone = new Promise<void>((resolve) => (homeGone = resolve));
    const outcome = getResidentHomeOrCreate({
      project_id: "p",
      existing: async () => {
        await gone;
        return home;
      },
      create: async () => {
        created3 += 1;
        return "new empty home";
      },
    }).then(
      () => "created",
      (err) => err?.code,
    );
    const deletion = withProjectVolumeLifecycleLock("p", () =>
      whileProjectStorageDeleting("p", () =>
        removingHome("p", async () => {
          home = undefined; // the subvolume is deleted...
          homeGone();
          // ...then staged archive cleanup throws
          throw new Error("deleteStagedArchiveSnapshots failed");
        }),
      ),
    );
    await expect(deletion).rejects.toThrow("deleteStagedArchiveSnapshots");
    expect(await outcome).toBe(PROJECT_NOT_RESIDENT);
    expect(created3).toBe(0);
    expect(isProjectResident("p")).toBe(false);
    // the refusal says what to do
    expect(() => assertProjectResident("p")).toThrow(/start or restore it/);
  });
});

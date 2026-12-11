import {
  FsAdmission,
  fsAdmissionStats,
  resetFsAdmissionStatsForTests,
  withFsAdmission,
} from "./fs-admission";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("fs admission (C2)", () => {
  beforeEach(() => resetFsAdmissionStatsForTests());

  it("refuses a project's call over its cap with 429 and retry_after_ms, and frees the slot when one finishes", async () => {
    const admission = new FsAdmission({ maxPerSubject: () => 2 });
    const gates = [deferred(), deferred()];
    const running = gates.map((gate) =>
      admission.run("fs.project-a", "readFile", () => gate.promise),
    );
    expect(admission.activeFor("fs.project-a")).toBe(2);

    const refused = admission.run("fs.project-a", "readFile", async () => 1);
    await expect(refused).rejects.toMatchObject({
      code: 429,
      retry_after_ms: 1000,
    });
    expect(fsAdmissionStats().denied).toBe(1);

    gates[0].resolve();
    await running[0];
    await expect(
      admission.run("fs.project-a", "readFile", async () => "ok"),
    ).resolves.toBe("ok");
    gates[1].resolve();
    await running[1];
    expect(admission.activeFor("fs.project-a")).toBe(0);
  });

  it("counts each project separately", async () => {
    const admission = new FsAdmission({ maxPerSubject: () => 1 });
    const gate = deferred();
    const busy = admission.run("fs.project-a", "writeFile", () => gate.promise);
    await expect(
      admission.run("fs.project-b", "writeFile", async () => "b"),
    ).resolves.toBe("b");
    gate.resolve();
    await busy;
  });

  it("frees the slot when a call throws, and counts ETAG_MISMATCH refusals", async () => {
    const admission = new FsAdmission({ maxPerSubject: () => 1 });
    const mismatch = Object.assign(new Error("Mismatched base version"), {
      code: "ETAG_MISMATCH",
    });
    await expect(
      admission.run("fs.project-a", "writeFile", async () => {
        throw mismatch;
      }),
    ).rejects.toBe(mismatch);
    expect(fsAdmissionStats().etagMismatch).toBe(1);
    expect(admission.activeFor("fs.project-a")).toBe(0);
  });

  it("wraps every service method and keeps `this`, so the subject is read from the request", async () => {
    const admission = new FsAdmission({ maxPerSubject: () => 1 });
    const gate = deferred();
    const impl = withFsAdmission(
      {
        async slow(this: { subject?: string }) {
          await gate.promise;
          return this.subject;
        },
        async fast(this: { subject?: string }) {
          return this.subject;
        },
      },
      admission,
    );
    const slow = impl.slow.call({ subject: "fs.project-a" });
    await expect(
      impl.fast.call({ subject: "fs.project-a" }),
    ).rejects.toMatchObject({ code: 429 });
    await expect(impl.fast.call({ subject: "fs.project-b" })).resolves.toBe(
      "fs.project-b",
    );
    gate.resolve();
    await expect(slow).resolves.toBe("fs.project-a");
  });
});

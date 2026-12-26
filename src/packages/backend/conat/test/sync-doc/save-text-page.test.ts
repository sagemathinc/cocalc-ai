/*
Saving a text document while something else than CoCalc changes the file: both
the change and what was typed must survive (see writeTextFile in sync-doc.ts
and saveSyncedFile in the sandbox).

pnpm test ./save-text-page.test.ts
*/

import {
  appendFile,
  readFile,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  before,
  after,
  uuid,
  connect,
  delay,
  server,
  once,
  wait,
  waitUntilSynced,
} from "./setup";
import { SyncFsService } from "@cocalc/backend/sandbox/sync-fs-service";

beforeAll(before);
afterAll(after);
jest.setTimeout(30_000);

const sha256 = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const SMALL = "one\ntwo\nthree\n";
const LARGE = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join("");
const OUTSIDE = "from a terminal\n";
const count = (text: string, part: string) => text.split(part).length - 1;

describe("saving a text document", () => {
  const project_id = uuid();
  const docs: any[] = [];
  let n = 0;
  let path: string;
  let disk: string;
  let alerts: jest.Mock;

  const open = async () => {
    const doc: any = connect().sync.string({
      project_id,
      path,
      service: server.service,
      firstReadLockTimeout: 1,
    });
    docs.push(doc);
    doc.client.alert_message = alerts;
    await once(doc, "ready");
    return doc;
  };
  // calls f before the page's next saves
  const beforeSaving = (doc, f: (i: number) => Promise<any>) => {
    const fs = doc.fs;
    let i = 0;
    doc.fs = new Proxy(fs, {
      get: (target, prop) =>
        prop !== "saveSyncedFile"
          ? target[prop]
          : async (...args) =>
              (await f(i++)) ?? (await target.saveSyncedFile(...args)),
    });
    return () => (doc.fs = fs);
  };

  beforeEach(() => {
    path = `page-${n++}.txt`;
    disk = join(server.path, project_id, path);
    alerts = jest.fn();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const doc of docs.splice(0)) {
      try {
        await doc.close();
      } catch {}
    }
  });

  const onDisk = async () => await readFile(disk, "utf8");
  const type = (doc, text: string) => {
    doc.from_str(text);
    doc.commit();
  };
  const versions = (doc): string[] =>
    doc.versions().map((v) => doc.version(v).to_str());

  for (const [size, text] of [
    ["small", SMALL],
    ["large", LARGE],
  ]) {
    it(`keeps an outside change made just before: ${size} file`, async () => {
      const doc = await open();
      type(doc, text);
      await doc.save_to_disk();
      for (let i = 0; i < 3; i++) {
        await appendFile(disk, `outside ${i}\n`);
        type(doc, `typed ${i}\n` + doc.to_str());
        await doc.save_to_disk();
        // in the file after this one save, and what the page shows
        const now = await onDisk();
        expect(now).toBe(doc.to_str());
        expect(count(now, `outside ${i}\n`)).toBe(1);
        expect(count(now, `typed ${i}\n`)).toBe(1);
        expect(doc.has_unsaved_changes()).toBe(false);
      }
      // the watcher, which is later, doesn't take anything in again
      const final = await onDisk();
      await delay(600);
      expect(doc.to_str()).toBe(final);
      expect(await onDisk()).toBe(final);
      expect(alerts).not.toHaveBeenCalled();
    });
  }

  it("keeps what two people type and an outside change", async () => {
    const a = await open();
    type(a, SMALL);
    await a.save_to_disk();
    const b = await open();
    await appendFile(disk, OUTSIDE);
    type(a, "a\n" + SMALL);
    type(b, SMALL.replace("two\n", "two\nb\n"));
    await Promise.all([a.save_to_disk(), b.save_to_disk()]);
    await waitUntilSynced([a, b]);
    await a.save_to_disk();
    expect(await onDisk()).toBe("a\none\ntwo\nb\nthree\n" + OUTSIDE);
    expect(a.to_str()).toBe(b.to_str());
    expect(alerts).not.toHaveBeenCalled();
  });

  it("two people saving in turn see no message, and nothing is taken in", async () => {
    const a = await open();
    type(a, SMALL);
    await a.save_to_disk();
    const b = await open();
    for (let i = 0; i < 3; i++) {
      type(a, a.to_str() + `a${i}\n`);
      await a.save_to_disk();
      await waitUntilSynced([a, b]);
      type(b, b.to_str() + `b${i}\n`);
      await b.save_to_disk();
      await waitUntilSynced([a, b]);
    }
    expect(await onDisk()).toBe(SMALL + "a0\nb0\na1\nb1\na2\nb2\n");
    await delay(600);
    const entries = a.dstream().getAll();
    expect(entries.filter((x) => x.meta?.disk != null)).toEqual([]);
    expect(alerts).not.toHaveBeenCalled();
  });

  it("keeps what is typed while the save waits", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    await appendFile(disk, OUTSIDE);
    beforeSaving(doc, async (i) => {
      type(doc, `typed ${i}\n` + doc.to_str());
    });
    await doc.save_to_disk();
    // the first try found the change, and the second one was of this text
    expect(await onDisk()).toBe("typed 0\n" + SMALL + OUTSIDE);
    expect(doc.to_str()).toBe("typed 1\ntyped 0\n" + SMALL + OUTSIDE);
    expect(doc.has_unsaved_changes()).toBe(true);
  });

  it("a file that was put back with its old time, open and opened again", async () => {
    let doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    const { mtime } = await doc.fs.stat(path);
    type(doc, SMALL + "second\n");
    await doc.save_to_disk();
    // as from a snapshot
    await writeFile(disk, SMALL);
    await utimes(disk, mtime, mtime);
    type(doc, SMALL + "second\nthird\n");
    await doc.save_to_disk();
    expect(await onDisk()).toBe(SMALL + "third\n");

    await doc.close();
    await writeFile(disk, SMALL);
    await utimes(disk, mtime, mtime);
    doc = await open();
    await wait({ until: () => doc.to_str() === SMALL });
    type(doc, SMALL + "fourth\n");
    await doc.save_to_disk();
    expect(await onDisk()).toBe(SMALL + "fourth\n");
    expect(alerts).not.toHaveBeenCalled();
  });

  it("writes a file again that was deleted just before", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    await unlink(disk);
    type(doc, SMALL + "typed\n");
    await doc.save_to_disk();
    expect(await onDisk()).toBe(SMALL + "typed\n");
  });

  it("a file that was deleted and came back", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    // the watcher only reports a file that it knew for a moment
    await delay(800);
    await unlink(disk);
    await wait({ until: () => doc.isDeleted && doc.to_str() === "" });
    await writeFile(disk, "back\n");
    await wait({ until: () => doc.to_str() === "back\n" });
    type(doc, "back\nend\n");
    await doc.save_to_disk();
    expect(await onDisk()).toBe("back\nend\n");
    expect(alerts).not.toHaveBeenCalled();
  });

  it("stops when a program keeps changing the file", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    const stop = beforeSaving(doc, async (i) => {
      await appendFile(disk, `log ${i}\n`);
    });
    type(doc, "typed\n" + SMALL);
    await expect(doc.save_to_disk()).rejects.toThrow("keeps changing on disk");
    expect(await onDisk()).toBe(SMALL + "log 0\nlog 1\nlog 2\n");
    stop();
    await doc.save_to_disk();
    expect(await onDisk()).toBe("typed\n" + SMALL + "log 0\nlog 1\nlog 2\n");
  });

  describe("when it isn't known which version was in the file", () => {
    // The file has a text that no version of the document had.
    const openUnknown = async () => {
      const doc = await open();
      // Opening ends on the host after the page is ready. If that came after
      // the save, the host would know the version.
      await doc.sendBackendFsWatch(true);
      type(doc, SMALL);
      const captureFileProof = doc.captureFileProof;
      doc.captureFileProof = () => undefined;
      await doc.save_to_disk();
      doc.captureFileProof = captureFileProof;
      return doc;
    };

    it("keeps both texts in the history, and says so once", async () => {
      const doc = await openUnknown();
      const other = await open();
      await writeFile(disk, SMALL + OUTSIDE);
      type(doc, "typed\n" + SMALL);
      const seen: string[] = [];
      doc.on("change", () => seen.push(doc.to_str()));
      await doc.save_to_disk();
      expect(await onDisk()).toBe("typed\n" + SMALL);
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      expect(versions(doc)).toContain(SMALL + OUTSIDE);
      // the editor never shows the other text for a moment
      expect(seen).not.toContain(SMALL + OUTSIDE);
      expect(alerts).toHaveBeenCalledTimes(1);
      expect(alerts.mock.calls[0][0].message).toContain(
        "the other text is in TimeTravel",
      );

      type(doc, "more\n" + doc.to_str());
      await doc.save_to_disk();
      await delay(600);
      await waitUntilSynced([doc, other]);
      expect(other.to_str()).toBe("more\ntyped\n" + SMALL);
      expect(await onDisk()).toBe("more\ntyped\n" + SMALL);
      const hash = sha256(SMALL + OUTSIDE);
      expect(
        doc
          .dstream()
          .getAll()
          .filter((x) => x.meta?.disk?.sha256 === hash),
      ).toHaveLength(1);
      expect(alerts).toHaveBeenCalledTimes(1);
    });

    // Holds what the watcher reports until release(). Then reported(text)
    // resolves once the watcher was through with that text in the file.
    const holdWatcher = () => {
      const { takeIn } = SyncFsService.prototype;
      const seen = new Set<string | undefined>();
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      jest
        .spyOn(SyncFsService.prototype, "takeIn")
        .mockImplementation(async function (this: any, file, meta, opts) {
          const byWatcher = file.endsWith(path) && !opts?.forPage;
          if (byWatcher) await released;
          const result = await takeIn.call(this, file, meta, opts);
          if (byWatcher && "sha256" in result) seen.add(result.sha256);
          return result;
        });
      return {
        release,
        reported: async (text: string) =>
          await wait({ until: () => seen.has(sha256(text)) }),
      };
    };

    it("the person's text stays, also if the file changes twice", async () => {
      const doc = await openUnknown();
      const watcher = holdWatcher();
      await writeFile(disk, SMALL + OUTSIDE);
      type(doc, "typed\n" + SMALL);
      // e.g. a formatter that runs after git; the page answers so late that
      // the watcher is first
      const stop = beforeSaving(doc, async (i) => {
        if (i !== 1) return;
        await writeFile(disk, SMALL + "formatted\n");
        watcher.release();
        await watcher.reported(SMALL + "formatted\n");
      });
      await doc.save_to_disk();
      stop();
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      expect(await onDisk()).toBe("typed\n" + SMALL);
      expect(versions(doc)).toContain(SMALL + OUTSIDE);
      expect(versions(doc)).toContain(SMALL + "formatted\n");
      expect(alerts).toHaveBeenCalledTimes(1);
    });

    // The file changes twice, e.g. by git and then by a formatter: once before
    // the save, and again when the page has both texts and tries again. What
    // comes out depends on what the watcher sees between the two, so its
    // events are held back here until letEventIn.
    describe("and the file changes twice", () => {
      const FIRST = SMALL + OUTSIDE;
      const SECOND = SMALL + "formatted\n";
      const proto = SyncFsService.prototype as any;

      const holdEvents = () => {
        const takeIn = jest.spyOn(proto, "takeIn");
        const onFsEvent = proto.onFsEvent;
        const held: { service: any; args: any[] }[] = [];
        jest.spyOn(proto, "onFsEvent").mockImplementation(function (
          this: any,
          ...args: any[]
        ) {
          if (args[1].endsWith(`/${path}`)) {
            held.push({ service: this, args });
          } else {
            onFsEvent.apply(this, args);
          }
        });
        // The watcher looks at the file now; returns what came of it. If its
        // event was let in before, this is the same one again, but late.
        return async () => {
          await wait({ until: () => held.length > 0 });
          const { service, args } = held[held.length - 1];
          const before = takeIn.mock.calls.length;
          onFsEvent.apply(service, args);
          // only the watcher says if the file was deleted, a page doesn't
          const mine = () =>
            takeIn.mock.calls.findIndex(
              ([name, , opts]: any[], i) =>
                i >= before &&
                takeIn.mock.contexts[i] === service &&
                name === args[1] &&
                opts?.deleted != null,
            );
          await wait({ until: () => mine() !== -1 });
          return await takeIn.mock.results[mine()].value;
        };
      };

      // the entries by which this text of the file came into the history
      const entriesOf = (doc, text: string) =>
        doc
          .dstream()
          .getAll()
          .filter((x) => x.meta?.disk?.sha256 === sha256(text));

      it("the person's text stays if the watcher only sees the second", async () => {
        const doc = await openUnknown();
        await delay(800); // the watcher knows the file
        const letEventIn = holdEvents();
        await writeFile(disk, FIRST);
        type(doc, "typed\n" + SMALL);
        const stop = beforeSaving(doc, async (i) => {
          if (i !== 1) return;
          await writeFile(disk, SECOND);
          // the watcher is before the page, and leaves this text to it
          expect(await letEventIn()).toEqual({
            status: "unproven",
            sha256: sha256(SECOND),
          });
        });
        await doc.save_to_disk();
        stop();
        expect(doc.to_str()).toBe("typed\n" + SMALL);
        expect(await onDisk()).toBe("typed\n" + SMALL);
        expect(versions(doc)).toContain(FIRST);
        expect(versions(doc)).toContain(SECOND);
        const entries = entriesOf(doc, SECOND);
        expect(entries).toHaveLength(1);
        expect(entries[0].meta.disk.base).toBeUndefined();
        expect(alerts).toHaveBeenCalledTimes(1);
      });

      it("the second change is merged if the host knows the first", async () => {
        const doc = await openUnknown();
        await delay(800); // the watcher knows the file
        const letEventIn = holdEvents();
        const record = jest.spyOn(SyncFsService.prototype, "setSavedFile");
        await writeFile(disk, FIRST);
        type(doc, "typed\n" + SMALL);
        const stop = beforeSaving(doc, async (i) => {
          if (i !== 1) return;
          // The page has added the first text to the history, so the host now
          // knows which version is in the file.
          await letEventIn();
          await wait({
            until: () =>
              record.mock.calls.some(
                ([name, saved]) =>
                  name.endsWith(`/${path}`) &&
                  saved.sha256 === sha256(FIRST) &&
                  saved.version != null,
              ),
          });
          await writeFile(disk, SECOND);
        });
        await doc.save_to_disk();
        stop();
        // as with every outside change of a known version
        const merged = "typed\n" + SECOND;
        expect(doc.to_str()).toBe(merged);
        expect(await onDisk()).toBe(merged);
        expect(versions(doc)).toContain(FIRST);
        expect(versions(doc)).toContain(SECOND);
        const entries = entriesOf(doc, SECOND);
        expect(entries).toHaveLength(1);
        expect(entries[0].meta.disk.base).toBe(sha256(FIRST));
        expect(alerts).toHaveBeenCalledTimes(1);

        // a late event for the same file doesn't take anything in again
        expect(await letEventIn()).toEqual({ status: "known" });
        expect(doc.to_str()).toBe(merged);
        expect(await onDisk()).toBe(merged);
      });
    });

    it("the person's text stays, also if the watcher is before the save", async () => {
      const doc = await openUnknown();
      const watcher = holdWatcher();
      type(doc, "typed\n" + SMALL);
      await doc.save();
      await writeFile(disk, SMALL + OUTSIDE);
      watcher.release();
      await watcher.reported(SMALL + OUTSIDE);
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      await doc.save_to_disk();
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      expect(await onDisk()).toBe("typed\n" + SMALL);
      expect(versions(doc)).toContain("typed\n" + SMALL);
      expect(versions(doc)).toContain(SMALL + OUTSIDE);
      expect(alerts).toHaveBeenCalledTimes(1);
      expect(alerts.mock.calls[0][0].message).toContain(
        "the other text is in TimeTravel",
      );
    });

    it("the person's text stays if the document is opened after the change", async () => {
      const typist = await openUnknown();
      const watcher = holdWatcher();
      type(typist, "typed\n" + SMALL);
      await typist.save();
      await writeFile(disk, SMALL + OUTSIDE);
      watcher.release();
      await watcher.reported(SMALL + OUTSIDE);
      await typist.close();
      const doc = await open();
      await doc.sendBackendFsWatch(true);
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      type(doc, "more\ntyped\n" + SMALL);
      await doc.save_to_disk();
      expect(await onDisk()).toBe("more\ntyped\n" + SMALL);
      expect(doc.to_str()).toBe("more\ntyped\n" + SMALL);
      expect(versions(doc)).toContain("typed\n" + SMALL);
      expect(versions(doc)).toContain(SMALL + OUTSIDE);
      expect(alerts).toHaveBeenCalledTimes(1);
    });

    it("takes in a change at once if nothing was typed since the save", async () => {
      const doc = await openUnknown();
      await writeFile(disk, SMALL + OUTSIDE);
      await wait({ until: () => doc.to_str() === SMALL + OUTSIDE });
      expect(versions(doc)).toContain(SMALL);
      expect(alerts).not.toHaveBeenCalled();
    });

    it("doesn't write if the person's text can't be added", async () => {
      const doc = await openUnknown();
      await writeFile(disk, SMALL + OUTSIDE);
      type(doc, "typed\n" + SMALL);
      const session = doc.patchflowSession;
      const commit = session.commit.bind(session);
      let failing = true;
      session.commit = (value, opts) => {
        if (failing && !opts?.file) throw Error("no space");
        return commit(value, opts);
      };
      jest.spyOn(console, "warn").mockImplementation(() => {});
      await expect(doc.save_to_disk()).rejects.toThrow();
      expect(await onDisk()).toBe(SMALL + OUTSIDE);
      expect(doc.to_str()).toBe("typed\n" + SMALL);
      failing = false;
      await doc.save();
      await doc.save_to_disk();
      expect(await onDisk()).toBe("typed\n" + SMALL);
      expect(versions(doc)).toContain(SMALL + OUTSIDE);
    });

    it("has both in the history if no page answers", async () => {
      const record = jest.spyOn(SyncFsService.prototype, "setSavedFile");
      const doc = await openUnknown();
      const service: any = record.mock.contexts[0];
      const { leftToPageMs } = service;
      service.leftToPageMs = 1500;
      try {
        await writeFile(disk, SMALL + OUTSIDE);
        type(doc, "typed\n" + SMALL);
        await doc.save();
        await expect(
          doc.fs.saveSyncedFile(path, doc.to_str(), {
            sha256: sha256(doc.to_str()),
            epoch: 0,
            seq: doc.dstream().receivedThroughSeq(),
          }),
        ).resolves.toEqual({
          status: "outside",
          sha256: sha256(SMALL + OUTSIDE),
        });
        // and the last tab is closed
        await doc.close();
        await delay(900);
        const reader: any = connect().sync.string({
          project_id,
          path,
          service: server.service,
          noBackendFsWatch: true,
        });
        docs.push(reader);
        await once(reader, "ready");
        // the watcher left it to the page
        expect(versions(reader)).not.toContain(SMALL + OUTSIDE);
        await wait({
          until: () => versions(reader).includes(SMALL + OUTSIDE),
        });
        expect(versions(reader)).toContain("typed\n" + SMALL);
        expect(await onDisk()).toBe(SMALL + OUTSIDE);
      } finally {
        service.leftToPageMs = leftToPageMs;
      }
    });
  });

  describe("opening a file that is older than the history", () => {
    // Typed, but not saved to the file by a page that the host knows of.
    const typeOnly = async (...texts: string[]) => {
      const typist: any = connect().sync.string({
        project_id,
        path,
        service: server.service,
        noAutosave: true,
        noBackendFsWatch: true,
        firstReadLockTimeout: 1,
      });
      docs.push(typist);
      await once(typist, "ready");
      for (const text of texts) {
        type(typist, text);
        await typist.save();
      }
      await typist.close();
    };

    it("keeps a text that the history doesn't have, and says so once", async () => {
      await typeOnly(SMALL);
      await writeFile(disk, OUTSIDE);
      await utimes(disk, new Date(1e12), new Date(1e12));
      const doc = await open();
      expect(doc.to_str()).toBe(SMALL);
      expect(versions(doc)).not.toContain(OUTSIDE);
      type(doc, SMALL + "typed\n");
      await doc.save_to_disk();
      expect(await onDisk()).toBe(SMALL + "typed\n");
      expect(doc.to_str()).toBe(SMALL + "typed\n");
      expect(versions(doc)).toContain(OUTSIDE);
      expect(alerts).toHaveBeenCalledTimes(1);

      type(doc, SMALL + "typed\nmore\n");
      await doc.save_to_disk();
      expect(await onDisk()).toBe(SMALL + "typed\nmore\n");
      expect(alerts).toHaveBeenCalledTimes(1);
    });

    describe("and the watcher reports the file only after it was opened", () => {
      const proto = SyncFsService.prototype as any;
      const TYPED = SMALL + "typed\n";
      let takeIn: jest.SpyInstance;

      // Opens the file with OUTSIDE in it. The folder is watched already, so
      // there is an event for this write; it is held back until letEventIn.
      const openWithHeldEvent = async () => {
        await typeOnly(SMALL);
        const name = path;
        path = `neighbour-of-${name}`;
        await (await open()).sendBackendFsWatch(true);
        path = name;

        takeIn = jest.spyOn(proto, "takeIn");
        const onFsEvent = proto.onFsEvent;
        const held: { service: any; args: any[] }[] = [];
        const hold = jest
          .spyOn(proto, "onFsEvent")
          .mockImplementation(function (this: any, ...args: any[]) {
            if (args[1].endsWith(`/${name}`)) {
              held.push({ service: this, args });
            } else {
              onFsEvent.apply(this, args);
            }
          });
        await writeFile(disk, OUTSIDE);
        await utimes(disk, new Date(1e12), new Date(1e12));
        const doc = await open();
        await doc.sendBackendFsWatch(true); // the host is done with opening
        expect(doc.to_str()).toBe(SMALL);

        const letEventIn = async () => {
          await wait({ until: () => held.length > 0 });
          hold.mockRestore();
          const before = takeIn.mock.calls.length;
          const { service, args } = held[held.length - 1];
          service.onFsEvent(...args);
          await wait({ until: () => takeIn.mock.calls.length > before });
          await takeIn.mock.results[before].value;
        };
        return { doc, letEventIn };
      };

      const expectBothKept = async (doc) => {
        expect(await onDisk()).toBe(TYPED);
        expect(doc.to_str()).toBe(TYPED);
        expect(versions(doc)).toContain(OUTSIDE);
        expect(alerts).toHaveBeenCalledTimes(1);
      };

      it("keeps both texts if that is after the typing", async () => {
        const { doc, letEventIn } = await openWithHeldEvent();
        type(doc, TYPED);
        await doc.save();
        await letEventIn();
        await doc.save_to_disk();
        await expectBothKept(doc);
      });

      it("also if the file had another text for a moment", async () => {
        const { doc, letEventIn } = await openWithHeldEvent();
        type(doc, TYPED);
        await doc.save();
        await writeFile(disk, "other\n");
        await writeFile(disk, OUTSIDE);
        await letEventIn();
        await doc.save_to_disk();
        await expectBothKept(doc);
      });

      for (const [name, text] of [
        ["another text", "other\n"],
        ["more text", OUTSIDE + "new\n"],
      ]) {
        it(`keeps both if the file changes after the typing: ${name}`, async () => {
          const { doc, letEventIn } = await openWithHeldEvent();
          type(doc, TYPED);
          await doc.save();
          await letEventIn();
          const before = takeIn.mock.calls.length;
          await writeFile(disk, text);
          await wait({ until: () => takeIn.mock.calls.length > before });
          await Promise.all(takeIn.mock.results.map(({ value }) => value));
          expect(doc.to_str()).toBe(TYPED);
          await doc.save_to_disk();
          expect(await onDisk()).toBe(TYPED);
          expect(doc.to_str()).toBe(TYPED);
          expect(versions(doc)).toContain(text);
          expect(alerts).toHaveBeenCalledTimes(1);
        });
      }

      it("takes in a change that is made after that", async () => {
        const { doc, letEventIn } = await openWithHeldEvent();
        await letEventIn();
        expect(doc.to_str()).toBe(SMALL);
        await appendFile(disk, "new\n");
        await wait({ until: () => doc.to_str() === OUTSIDE + "new\n" });
        expect(versions(doc)).toContain(SMALL);
      });

      it("has both in the history if no page answers", async () => {
        const { doc, letEventIn } = await openWithHeldEvent();
        await letEventIn();
        const service: any = takeIn.mock.contexts[0];
        const { leftToPageMs } = service;
        service.leftToPageMs = 300;
        try {
          type(doc, TYPED);
          await doc.save();
          const hash = sha256(TYPED);
          await expect(
            doc.fs.saveSyncedFile(path, TYPED, {
              sha256: hash,
              epoch: 0,
              seq: doc.dstream().receivedThroughSeq(),
            }),
          ).resolves.toEqual({ status: "outside", sha256: sha256(OUTSIDE) });
          await wait({ until: () => versions(doc).includes(OUTSIDE) });
          expect(versions(doc)).toContain(TYPED);
        } finally {
          service.leftToPageMs = leftToPageMs;
        }
      });
    });

    it("says nothing if the history has the text", async () => {
      await typeOnly(SMALL);
      await writeFile(disk, SMALL);
      await delay(50);
      await typeOnly(SMALL + "not saved\n");
      const doc = await open();
      expect(doc.to_str()).toBe(SMALL + "not saved\n");
      type(doc, SMALL + "not saved\ntyped\n");
      await doc.save_to_disk();
      expect(await onDisk()).toBe(SMALL + "not saved\ntyped\n");
      expect(alerts).not.toHaveBeenCalled();
    });
  });

  it("doesn't write over a file that wasn't UTF-8 text when it was opened first", async () => {
    const bytes = Buffer.from("caf\xe9\n", "latin1");
    await writeFile(disk, bytes);
    const doc = await open();
    await wait({ until: () => doc.to_str() === "caf\ufffd\n" });
    type(doc, "caf\ufffd\ntyped\n");
    await expect(doc.save_to_disk()).rejects.toThrow("UTF-8");
    expect(await readFile(disk)).toEqual(bytes);
    expect(doc.to_str()).toBe("caf\ufffd\ntyped\n");
  });

  it("doesn't write over a file that isn't UTF-8 text", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    const bytes = Buffer.from("caf\xe9\n", "latin1");
    await writeFile(disk, bytes);
    type(doc, SMALL + "typed\n");
    await expect(doc.save_to_disk()).rejects.toThrow("UTF-8");
    expect(await readFile(disk)).toEqual(bytes);
    expect(doc.to_str()).toBe(SMALL + "typed\n");
  });

  it("says that it couldn't save if the change or the history isn't there in time", async () => {
    const doc = await open();
    type(doc, SMALL);
    await doc.save_to_disk();
    path = `page-${n++}.txt`;
    const offline = await open();
    type(offline, SMALL);
    await offline.save_to_disk();

    path = `page-${n++}.txt`;
    const before = await open();
    type(before, SMALL);
    await before.save_to_disk();
    const beforeDisk = join(server.path, project_id, path);

    beforeSaving(doc, async () => ({
      status: "outside",
      sha256: sha256(""),
      entry: "never",
    }));
    // without a connection from the start
    before.patches_table.save = () => new Promise(() => {});
    const asked = jest.fn(async () => undefined);
    beforeSaving(before, asked);
    type(before, SMALL + "typed\n");
    beforeSaving(offline, async () => {
      offline.patches_table.save = () => new Promise(() => {});
      return { status: "outside", sha256: sha256(SMALL) };
    });
    await Promise.all([
      expect(doc.save_to_disk()).rejects.toThrow("please try again"),
      expect(offline.save_to_disk()).rejects.toThrow("wasn't saved yet"),
      expect(before.save_to_disk()).rejects.toThrow("wasn't saved yet"),
    ]);
    expect(asked).not.toHaveBeenCalled();
    expect(await readFile(beforeDisk, "utf8")).toBe(SMALL);
    expect(before.to_str()).toBe(SMALL + "typed\n");
  });

  it("saves as before with an older file server", async () => {
    const doc = await open();
    let calls = 0;
    beforeSaving(doc, async () => {
      calls++;
      throw Error("saveSyncedFile not defined");
    });
    type(doc, SMALL);
    await doc.save_to_disk();
    expect(await onDisk()).toBe(SMALL);
    type(doc, SMALL + "more\n");
    await doc.save_to_disk();
    expect(await onDisk()).toBe(SMALL + "more\n");
    expect(calls).toBe(1);
    expect(alerts).not.toHaveBeenCalled();
  });
});

/*
Saving a synced text file never replaces bytes that its history doesn't have:
a change made outside of CoCalc (a terminal, an agent, a restored snapshot)
just before a save must not be lost.

pnpm test ./save-synced-file.test.ts
*/

import { appendFile, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { saveSyncedText } from "@cocalc/conat/files/fs";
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
import { SAVED_FILE_CHECKPOINT } from "@cocalc/sync/editor/generic/file-proof";

beforeAll(before);
afterAll(after);
jest.setTimeout(30_000);

const sha256 = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const SMALL = "one\ntwo\nthree\n";
const LARGE = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join("");
const OUTSIDE = "from a terminal\n";

describe("saveSyncedFile", () => {
  const project_id = uuid();
  const docs: any[] = [];
  let count = 0;
  let name: string;
  let disk: string;

  // As a page has it, but normally without a watcher on the host, so that
  // nothing else takes the file into the history.
  const open = async ({ watch = false } = {}) => {
    const doc = connect().sync.string({
      project_id,
      path: name,
      service: server.service,
      noAutosave: true,
      noBackendFsWatch: !watch,
      firstReadLockTimeout: 1,
    });
    docs.push(doc);
    await once(doc, "ready");
    return doc;
  };

  beforeEach(() => {
    name = `save-${count++}.txt`;
    disk = join(server.path, project_id, name);
  });

  afterAll(async () => {
    for (const doc of docs) {
      try {
        await doc.close();
      } catch {}
    }
  });

  const edit = async (doc, text: string) => {
    doc.from_str(text);
    doc.commit();
    await doc.save();
  };
  const onDisk = async () => await readFile(disk, "utf8");
  const seqOf = (doc): number => doc.dstream().receivedThroughSeq();
  const entriesFor = (doc, hash: string): number =>
    doc
      .dstream()
      .getAll()
      .filter((x) => x.meta?.disk?.sha256 === hash).length;
  const save = async (doc, opts: any = {}) =>
    await saveText(doc, doc.to_str(), opts);
  const saveText = async (doc, text: string, opts: any = {}) => {
    return await saveSyncedText(doc.fs, name, text, {
      sha256: sha256(text),
      epoch: doc.history_epoch ?? 0,
      seq: seqOf(doc),
      proven: true,
      ...opts,
    });
  };
  const saved = { status: "saved" };
  // the save of a page from before this call existed
  const oldSave = async (doc) => {
    await doc.fs.writeFileDelta(name, doc.to_str(), {
      baseContents: doc.valueOnDisk,
      saveLast: true,
    });
  };

  // with the proof that such a page adds then
  const oldSaveWithProof = async (doc) => {
    const text = doc.to_str();
    await oldSave(doc);
    await doc.dstream().setCheckpoint({
      name: SAVED_FILE_CHECKPOINT,
      seq: seqOf(doc),
      data: { sha256: sha256(text), bytes: Buffer.byteLength(text), epoch: 0 },
    });
  };

  for (const [size, text] of [
    ["small", SMALL],
    ["large", LARGE],
  ]) {
    it(`doesn't write over an outside change: ${size} file`, async () => {
      const doc = await open();
      await edit(doc, text);
      expect(await save(doc)).toEqual(saved);
      expect(await onDisk()).toBe(text);

      await appendFile(disk, OUTSIDE);
      await edit(doc, "typed\n" + text);
      // As long as the page doesn't have the entry with the outside change,
      // the answer names it. The difference and the whole text are the same.
      const old = { seq: seqOf(doc), text: doc.to_str() };
      const oldSave = { seq: old.seq, sha256: sha256(old.text) };
      const outside = {
        status: "outside",
        sha256: sha256(text + OUTSIDE),
        entry: expect.any(String),
      };
      const result: any = await saveText(doc, old.text, oldSave);
      expect(result).toEqual(outside);
      expect(
        await saveText(doc, old.text, { ...oldSave, baseContents: text }),
      ).toEqual(result);
      expect(await onDisk()).toBe(text + OUTSIDE);

      // With both changes in it, the text can be saved.
      await wait({ until: () => doc.to_str() !== old.text });
      expect(doc.to_str()).toBe("typed\n" + text + OUTSIDE);
      expect(await save(doc, { baseContents: text })).toEqual(saved);
      expect(await onDisk()).toBe("typed\n" + text + OUTSIDE);
      expect(entriesFor(doc, sha256(text + OUTSIDE))).toBe(1);

      // The same bytes put back later are a new change.
      await writeFile(disk, text + OUTSIDE);
      await edit(doc, doc.to_str() + "end\n");
      const again: any = await save(doc);
      expect(again).toEqual(outside);
      expect(again.entry).not.toBe(result.entry);
    });

    it(`two people save in turn: ${size} file`, async () => {
      const a = await open();
      await edit(a, text);
      expect(await save(a)).toEqual(saved);
      const b = await open();
      await edit(b, text + "b\n");
      expect(await save(b, { baseContents: text })).toEqual(saved);
      await waitUntilSynced([a, b]);
      await edit(a, "a\n" + text + "b\n");
      // a doesn't know what b has saved
      expect(await save(a, { baseContents: text })).toEqual(saved);
      expect(await onDisk()).toBe("a\n" + text + "b\n");
    });
  }

  it("creates a missing file, and accepts one that has the text already", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    await writeFile(disk, SMALL);
    expect(await save(doc)).toEqual(saved);
    const { unlink } = await import("node:fs/promises");
    await unlink(disk);
    await edit(doc, SMALL + "more\n");
    expect(await save(doc, { baseContents: SMALL })).toEqual(saved);
    expect(await onDisk()).toBe(SMALL + "more\n");
  });

  it("an older text that was put back is an outside change", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    expect(await save(doc)).toEqual(saved);
    await edit(doc, SMALL + "second\n");
    expect(await save(doc)).toEqual(saved);
    await edit(doc, SMALL + "second\nthird\n");
    // as with git
    await writeFile(disk, SMALL);
    expect(await save(doc)).toMatchObject({ status: "outside" });
    expect(await onDisk()).toBe(SMALL);
    // "second" was taken back outside, "third" was typed since
    await wait({ until: () => doc.to_str() === SMALL + "third\n" });
    expect(await save(doc)).toEqual(saved);
  });

  it("so is one that was put back with the time it had then", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    expect(await save(doc)).toEqual(saved);
    const { mtime } = await doc.fs.stat(name);
    await edit(doc, SMALL + "second\n");
    expect(await save(doc)).toEqual(saved);
    await edit(doc, SMALL + "second\nthird\n");
    // as from a snapshot
    await writeFile(disk, SMALL);
    await utimes(disk, mtime, mtime);
    expect(await save(doc)).toMatchObject({ status: "outside" });
    expect(await onDisk()).toBe(SMALL);
    await wait({ until: () => doc.to_str() === SMALL + "third\n" });
  });

  it("saves over a save by an old page, with and without its proof", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    expect(await save(doc)).toEqual(saved);

    await edit(doc, SMALL + "old\n");
    await oldSave(doc); // no proof yet
    await edit(doc, SMALL + "old\nnew\n");
    expect(await save(doc)).toEqual(saved);

    await edit(doc, SMALL + "old\nnew\nold again\n");
    await doc.save_to_disk();
    const text = doc.to_str();
    await wait({
      until: () =>
        doc.dstream().getCheckpoint(SAVED_FILE_CHECKPOINT)?.data?.sha256 ===
        sha256(text),
    });
    // The time of the file says nothing, only the proof does.
    await utimes(disk, new Date(1e12), new Date(1e12));
    await edit(doc, text + "new again\n");
    expect(await save(doc)).toEqual(saved);
    expect(await onDisk()).toBe(text + "new again\n");
  });

  describe("merges an outside change with what was typed", () => {
    const base = "alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\ngolf\n";
    const typed = base.replace("bravo", "bravo typed");
    const count = (text: string, part: string) => text.split(part).length - 1;
    const cases: {
      name: string;
      old?: string; // an old page saved this after the last save
      now: string; // what the page saves
      file: string; // what is in the file by then
      result?: string;
      once?: string[];
    }[] = [
      {
        name: "another line",
        now: typed,
        file: base + "OUTSIDE\n",
        result: typed + "OUTSIDE\n",
      },
      {
        name: "the same line",
        now: base.replace("delta", "delta typed"),
        file: base.replace("delta", "DELTA"),
        once: ["DELTA", " typed", "echo"],
      },
      {
        name: "the lines around it were deleted",
        now: "alpha\n",
        file: base.replace("foxtrot\n", "foxtrot\nOUTSIDE\n"),
        result: "alpha\nOUTSIDE\n",
      },
      {
        name: "after the save of an old page",
        old: base + "OLD PAGE\n",
        now: base + "OLD PAGE\n",
        file: base + "OLD PAGE\nAGENT\n",
        result: base + "OLD PAGE\nAGENT\n",
      },
      {
        name: "after the save of an old page, and typing",
        old: base + "OLD PAGE\n",
        now: typed + "OLD PAGE\n",
        file: base + "OLD PAGE\nAGENT\n",
        result: typed + "OLD PAGE\nAGENT\n",
      },
      {
        name: "only the save of an old page",
        old: base + "hello\n",
        now: base + "hello world\n",
        file: base + "hello\n",
        result: base + "hello world\n",
      },
      {
        name: "typing in the line that an old page saved",
        old: base + "hello\n",
        now: base + "hello world\n",
        file: base + "hello\nAGENT\n",
        result: base + "hello world\nAGENT\n",
      },
    ];
    for (const { name: what, old, now, file, result, once } of cases) {
      it(what, async () => {
        const doc = await open();
        await edit(doc, base);
        expect(await save(doc)).toEqual(saved);
        if (old != null) {
          await edit(doc, old);
          await oldSaveWithProof(doc);
        }
        await writeFile(disk, file);
        await edit(doc, now);
        for (let i = 0; i < 2; i++) {
          const answer: any = await save(doc);
          if (answer.status === "saved") break;
          await wait({ until: () => doc.versions().includes(answer.entry) });
        }
        const text = await onDisk();
        expect(text).toBe(doc.to_str());
        if (result != null) expect(text).toBe(result);
        for (const part of once ?? []) expect(count(text, part)).toBe(1);
      });
    }
  });

  it("takes a change in once, also if the host restarts in between", async () => {
    const takeIn = jest.spyOn(SyncFsService.prototype, "takeIn");
    const doc = await open();
    await edit(doc, SMALL);
    expect(await save(doc)).toEqual(saved);
    await edit(doc, SMALL + "second\n");
    expect(await save(doc)).toEqual(saved);
    await writeFile(disk, SMALL + "second\n" + OUTSIDE);
    await edit(doc, "typed\n" + SMALL + "second\n");
    // the first time only to get hold of the service and the record
    const before = { seq: seqOf(doc), text: doc.to_str() };
    const send = async () =>
      await saveText(doc, before.text, { seq: before.seq });
    const record = (service: any, path: string) => service.getSavedFile(path);
    let service: any;
    let path = "";
    let old: any;
    takeIn.mockImplementationOnce(async function (this: any, p, ...args) {
      service = this;
      path = p;
      old = record(this, p);
      return await this.takeIn(p, ...args);
    });
    const first: any = await send();
    expect(first.status).toBe("outside");
    expect(old.sha256).toBe(sha256(SMALL + "second\n"));
    // The entry was added, but the host stopped before it recorded that.
    service.setSavedFile(path, old);
    service.recorded.clear();
    expect(await send()).toEqual(first);
    // restarted after both
    service.recorded.clear();
    expect(await send()).toEqual(first);
    await wait({ until: () => doc.versions().includes(first.entry) });
    expect(entriesFor(doc, first.sha256)).toBe(1);
    expect(await save(doc)).toEqual(saved);
    expect(await onDisk()).toBe("typed\n" + SMALL + "second\n" + OUTSIDE);
    takeIn.mockRestore();
  });

  it("an old page saves over a change that it doesn't have yet", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    expect(await save(doc)).toEqual(saved);
    await edit(doc, "typed\n" + SMALL);
    const text = doc.to_str();
    await writeFile(disk, SMALL + OUTSIDE);
    const { entry }: any = await save(doc);
    await doc.fs.writeFileDelta(name, text, { saveLast: true });
    await wait({ until: () => doc.versions().includes(entry) });
    // What that page did to the file isn't a change from the outside, and the
    // change is still in the document.
    await edit(doc, doc.to_str() + "end\n");
    expect(await save(doc)).toEqual(saved);
    expect(await onDisk()).toBe("typed\n" + SMALL + OUTSIDE + "end\n");
  });

  describe("two people save almost at once, the older version last", () => {
    const A = "one A\ntwo\nthree\n";
    const AB = "one A\ntwo\nthree B\n";
    let service: any;
    // a and b, and in the file and in the history what b typed after a
    const start = async () => {
      const record = jest.spyOn(SyncFsService.prototype, "setSavedFile");
      const a = await open();
      const b = await open();
      await edit(a, SMALL);
      expect(await save(a)).toEqual(saved);
      service = record.mock.contexts[0];
      record.mockRestore();
      await edit(a, A);
      const old = { seq: seqOf(a), heads: a.getHeads() };
      await waitUntilSynced([a, b]);
      await edit(b, AB);
      expect(await save(b)).toEqual(saved);
      await waitUntilSynced([a, b]);
      return { a, b, old };
    };
    const proof = async (doc, text: string, seq: number) =>
      await doc.dstream().setCheckpoint({
        name: SAVED_FILE_CHECKPOINT,
        seq,
        data: {
          sha256: sha256(text),
          bytes: Buffer.byteLength(text),
          epoch: 0,
        },
      });
    const outsideEntries = (doc) =>
      doc
        .dstream()
        .getAll()
        .filter((x) => x.meta?.disk != null);

    for (const withProof of [true, false]) {
      it(`the last one from an old page, ${withProof ? "with" : "without"} its proof`, async () => {
        const { a, b, old } = await start();
        await proof(b, AB, seqOf(b));
        await a.fs.writeFileDelta(name, A, { saveLast: true });
        if (withProof) await proof(a, A, old.seq);
        await edit(b, "more\n" + AB);
        expect(await save(b)).toEqual(saved);
        expect(b.to_str()).toBe("more\n" + AB);
        expect(await onDisk()).toBe("more\n" + AB);
        expect(outsideEntries(b)).toEqual([]);
      });
    }

    for (const withProof of [true, false]) {
      it(`the last one from an old page, then a program, ${withProof ? "with" : "without"} the old page's proof`, async () => {
        const { a, b, old } = await start();
        await proof(b, AB, seqOf(b));
        await a.fs.writeFileDelta(name, A, { saveLast: true });
        if (withProof) await proof(a, A, old.seq);
        // before anybody has looked at the file
        await appendFile(disk, OUTSIDE);
        const answer: any = await save(b);
        await wait({ until: () => b.versions().includes(answer.entry) });
        expect(b.to_str()).toBe(AB + OUTSIDE);
        expect(await save(b)).toEqual(saved);
        expect(await onDisk()).toBe(AB + OUTSIDE);
        expect(outsideEntries(b)).toHaveLength(1);
      });
    }

    for (const [what, now] of [
      ["typed on", "typed there\nand more\n"],
      ["deleted that", ""],
    ]) {
      it(`the old page's save is older than one on another host: then ${what}`, async () => {
        const { a, b, old } = await start();
        await a.fs.writeFileDelta(name, A, { saveLast: true });
        await proof(a, A, old.seq);
        // longer than clocks may differ
        await delay(5500);
        // this host sees nothing of that save but the file and the proof
        await edit(b, AB + "typed there\n");
        await writeFile(disk, AB + "typed there\n");
        await proof(b, AB + "typed there\n", seqOf(b));
        await edit(b, AB + now);
        await appendFile(disk, OUTSIDE);
        const answer: any = await save(b);
        await wait({ until: () => b.versions().includes(answer.entry) });
        expect(b.to_str()).toBe(AB + now + OUTSIDE);
      });
    }

    it("what an agent wrote in the same way is an outside change", async () => {
      const { b } = await start();
      await b.fs.writeFileDelta(name, AB + "agent\n", { saveLast: true });
      await appendFile(disk, OUTSIDE);
      const answer: any = await save(b);
      await wait({ until: () => b.versions().includes(answer.entry) });
      expect(b.to_str()).toBe(AB + "agent\n" + OUTSIDE);
    });

    it("a text that an old page once wrote and git puts back", async () => {
      const { a, b } = await start();
      await a.fs.writeFileDelta(name, A, { saveLast: true });
      // then a save as by a page from before, but not through this host
      await edit(b, AB + "next\n");
      await writeFile(disk, AB + "next\n");
      await edit(b, AB + "next\nlast\n");
      expect(await save(b)).toEqual(saved);
      await writeFile(disk, A);
      expect(await save(b)).toMatchObject({
        status: "outside",
        entry: expect.any(String),
      });
      expect(await onDisk()).toBe(A);
    });

    for (const proven of [true, false]) {
      it(`then an outside change after the host restarted, last save ${proven ? "" : "not "}proven`, async () => {
        const { a, b, old } = await start();
        expect(
          await saveText(a, A, {
            seq: old.seq,
            proven,
            heads: proven ? old.heads : undefined,
          }),
        ).toEqual(saved);
        // b's proof came last
        await proof(b, AB, seqOf(b));
        service.recorded.clear();
        await appendFile(disk, OUTSIDE);
        const answer: any = await save(b);
        if (proven) {
          await wait({ until: () => b.versions().includes(answer.entry) });
          expect(b.to_str()).toBe(AB + OUTSIDE);
          expect(await save(b)).toEqual(saved);
          expect(await onDisk()).toBe(AB + OUTSIDE);
        } else {
          // nobody can say from which version it is: left to the page
          expect(answer).toEqual({
            status: "outside",
            sha256: sha256(A + OUTSIDE),
          });
          expect(b.to_str()).toBe(AB);
        }
      });
    }

    it("a save that has more than its seq says", async () => {
      const { a, b, old } = await start();
      // committed after seq was taken, but it is one of the heads
      expect(
        await saveText(b, AB, { seq: old.seq, heads: b.getHeads() }),
      ).toEqual(saved);
      service.recorded.clear();
      await appendFile(disk, OUTSIDE);
      const answer: any = await save(b);
      expect(answer.entry).toBeDefined();
      await wait({ until: () => a.versions().includes(answer.entry) });
      expect(a.to_str()).toBe(AB + OUTSIDE);
    });

    it("a second save of the same bytes without a proof changes nothing", async () => {
      const { b } = await start();
      expect(await save(b, { proven: false })).toEqual(saved);
      service.recorded.clear();
      await appendFile(disk, OUTSIDE);
      const answer: any = await save(b);
      expect(answer.entry).toBeDefined();
    });
  });

  it("a file from before there were proofs is no outside change", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    await oldSave(doc);
    await edit(doc, SMALL + "typed\n");
    expect(await save(doc)).toEqual(saved);
    expect(await onDisk()).toBe(SMALL + "typed\n");
  });

  it("a save without proof still counts as a save", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    // e.g. somebody else's edits were on their way; nothing in the history
    // has exactly this text
    const text = "a mix\n";
    expect(
      await save(
        { ...docLike(doc), to_str: () => text },
        { proven: false, sha256: sha256(text) },
      ),
    ).toEqual(saved);
    expect(await save(doc)).toEqual(saved);
    expect(await onDisk()).toBe(SMALL);
  });

  // what save() uses of a document
  const docLike = (doc) => ({
    fs: doc.fs,
    history_epoch: doc.history_epoch,
    dstream: () => doc.dstream(),
  });

  it("compares bytes, not text", async () => {
    const doc = await open();
    await edit(doc, "caf\ufffd\n");
    expect(await save(doc)).toEqual(saved);
    // read as text, this is the same
    const latin1 = Buffer.from("caf\xe9\n", "latin1");
    expect(latin1.toString("utf8")).toBe(doc.to_str());
    await writeFile(disk, latin1);
    await edit(doc, "caf\ufffd\ntyped\n");
    expect(await save(doc)).toEqual({
      status: "outside",
      sha256: sha256(latin1),
    });
    expect(await readFile(disk)).toEqual(latin1);
  });

  it("refuses a text that isn't the announced one, and invalid options", async () => {
    const doc = await open();
    await edit(doc, SMALL);
    await expect(save(doc, { sha256: sha256("other") })).rejects.toMatchObject({
      code: "EINVAL",
    });
    for (const bad of [
      { sha256: "x" },
      { epoch: "0" },
      { seq: -0.5 },
      { heads: "x" },
      { heads: [1] },
    ]) {
      await expect(save(doc, bad)).rejects.toMatchObject({ code: "EINVAL" });
    }
    await expect(readFile(disk)).rejects.toMatchObject({ code: "ENOENT" });
  });

  describe("together with the watcher", () => {
    const watch = { watch: true };
    const realLoadDoc = (SyncFsService.prototype as any).loadDocViaSyncDoc;

    for (const delayMs of [0, 150, 450, 800]) {
      it(`an outside change comes in once: save after ${delayMs} ms`, async () => {
        const doc = await open(watch);
        await edit(doc, SMALL);
        expect(await save(doc)).toEqual(saved);
        await delay(800); // the watcher has seen this save
        await writeFile(disk, SMALL + OUTSIDE);
        await edit(doc, "typed\n" + SMALL);
        await delay(delayMs);
        const answer: any = await save(doc);
        if (answer.status !== "saved") {
          await wait({ until: () => doc.versions().includes(answer.entry) });
          expect(await save(doc)).toEqual(saved);
        }
        expect(await onDisk()).toBe("typed\n" + SMALL + OUTSIDE);
        await delay(800);
        expect(doc.to_str()).toBe("typed\n" + SMALL + OUTSIDE);
        expect(entriesFor(doc, sha256(SMALL + OUTSIDE))).toBe(1);
      });
    }

    it("a file that was changed while nobody had it open", async () => {
      const before = await open(watch);
      await edit(before, SMALL);
      expect(await save(before)).toEqual(saved);
      await before.close();
      await appendFile(disk, OUTSIDE);
      const doc = await open(watch);
      expect(doc.to_str()).toBe(SMALL + OUTSIDE);
      await edit(doc, "typed\n" + doc.to_str());
      expect(await save(doc)).toEqual(saved);
      expect(await onDisk()).toBe("typed\n" + SMALL + OUTSIDE);
      expect(entriesFor(doc, sha256(SMALL + OUTSIDE))).toBe(1);
    });

    it("a document from before there were proofs is opened and saved", async () => {
      const before = await open();
      await edit(before, SMALL);
      await oldSave(before);
      await before.close();
      const doc = await open(watch);
      const entries = doc.dstream().getAll().length;
      await edit(doc, SMALL + "typed\n");
      expect(await save(doc)).toEqual(saved);
      await delay(800);
      expect(doc.dstream().getAll()).toHaveLength(entries + 1);
      expect(await onDisk()).toBe(SMALL + "typed\n");
    });

    it("somebody types while the file is opened", async () => {
      const typist = await open();
      await edit(typist, SMALL);
      const typed = SMALL + "typed\n";
      // the same text, but nobody knows that it is from a save
      await writeFile(disk, typed);
      await utimes(disk, new Date(1e12), new Date(1e12));
      const load = jest.spyOn(
        SyncFsService.prototype as any,
        "loadDocViaSyncDoc",
      );
      load.mockImplementationOnce(async function (this: any, ...args) {
        await edit(typist, typed);
        return await realLoadDoc.apply(this, args);
      });
      const record = jest.spyOn(SyncFsService.prototype, "setSavedFile");
      await open(watch);
      load.mockRestore();
      // not the new text with the heads of the older one
      const opened = record.mock.calls.map(([, x]) => x);
      record.mockRestore();
      expect(opened).toEqual([]);
    });

    it("opening a file with an unknown text doesn't make it a save", async () => {
      const typist = await open();
      await edit(typist, SMALL);
      await writeFile(disk, OUTSIDE);
      await utimes(disk, new Date(1e12), new Date(1e12));
      const doc = await open(watch);
      // its time is older than the history, so it doesn't replace that
      expect(doc.to_str()).toBe(SMALL);
      await edit(doc, SMALL + "typed\n");
      expect(await save(doc)).toEqual({
        status: "outside",
        sha256: sha256(OUTSIDE),
      });
      expect(await onDisk()).toBe(OUTSIDE);
    });

    it("nor does opening a file for the first time that isn't UTF-8", async () => {
      const latin1 = Buffer.from("caf\xe9\n", "latin1");
      await writeFile(disk, latin1);
      const doc = await open(watch);
      await wait({ until: () => doc.to_str() === "caf\ufffd\n" });
      await edit(doc, "caf\ufffd\ntyped\n");
      expect(await save(doc)).toEqual({
        status: "outside",
        sha256: sha256(latin1),
      });
      expect(await readFile(disk)).toEqual(latin1);
    });

    it("a file that was deleted is a change that is taken in once", async () => {
      const doc = await open(watch);
      await edit(doc, SMALL);
      expect(await save(doc)).toEqual(saved);
      await delay(800);
      await doc.fs.unlink(name);
      await wait({ until: () => doc.isDeleted && doc.to_str() === "" });
      await delay(800);
      expect(entriesFor(doc, "deleted")).toBe(1);
      await edit(doc, "again\n");
      expect(await save(doc)).toEqual(saved);
      expect(await onDisk()).toBe("again\n");
    });
  });
});

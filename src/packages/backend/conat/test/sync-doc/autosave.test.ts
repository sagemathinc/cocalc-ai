/*
The autosave of an editor, which comes every 45 s for each open file. With
nothing new in the document it must not touch the file.

pnpm test ./autosave.test.ts
*/

import { existsSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { before, after, uuid, connect, server, once, wait } from "./setup";

beforeAll(before);
afterAll(after);
jest.setTimeout(30_000);

const LINE = '\n{"desc":"from a program","task_id":"2"}';

// Unless its file is watched, a document never hears of a change of it, like a
// page in the moment before it does.
async function open({
  project_id = uuid(),
  existing,
  watched,
  slowRead,
}: {
  project_id?: string;
  existing?: string;
  watched?: string;
  // the file is read (captured), but its text arrives only after release
  slowRead?: { captured: () => void; release: Promise<void> };
} = {}) {
  const file = join(server.path, project_id, "a.tasks");
  if (watched != null || existing != null) {
    // The file is there before it is watched: the watcher says nothing about
    // one that is created and deleted again within moments.
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, watched ?? existing!);
  }
  const client = connect();
  const fs = client.fs({ project_id, service: server.service });
  const slowFs = new Proxy(fs, {
    get: (target, name) =>
      name !== "readFile"
        ? target[name]
        : async (...args) => {
            const text = await (target.readFile as any)(...args);
            slowRead?.captured();
            await slowRead?.release;
            return text;
          },
  });
  const doc: any = client.sync.db({
    project_id,
    path: "a.tasks",
    service: server.service,
    ...(slowRead != null ? { fs: slowFs } : {}),
    primary_keys: ["task_id"],
    string_cols: ["desc"],
    noBackendFsWatch: watched == null,
    noAutosave: true,
  });
  await once(doc, "ready");
  const recorded: any[] = [];
  const { publishFileProof } = doc;
  doc.publishFileProof = async (proof) => {
    recorded.push(proof);
    return await publishFileProof(proof);
  };
  const events = { save: 0 };
  doc.on("save-to-disk", () => {
    events.save += 1;
  });
  return { project_id, doc, file, recorded, events };
}

const DESC = { short: "buy milk", long: "buy milk ".repeat(500) };

async function saved(size: "short" | "long") {
  const x = await open();
  const { doc, file } = x;
  const desc = DESC[size];
  doc.set({ task_id: "1", desc });
  doc.commit();
  await doc.save_to_disk();
  const text = doc.to_str();
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(text.length > 1024).toBe(size === "long");
  expect(x.recorded.length).toBe(1);
  expect(x.events.save).toBe(1);
  return { ...x, text };
}

describe.each(["short", "long"] as const)("a %s task list", (size) => {
  it("doesn't replace what a program has just written, nor count as saved", async () => {
    const { doc, file, text, recorded, events } = await saved(size);
    await appendFile(file, LINE);
    const { ino } = statSync(file);
    const last = doc.get_last_save_to_disk_time();
    await doc.autosave_to_disk();
    expect(readFileSync(file, "utf8")).toBe(text + LINE);
    // a program that has the file open goes on writing to this one
    expect(statSync(file).ino).toBe(ino);
    expect(recorded.length).toBe(1);
    expect(events.save).toBe(1);
    expect(doc.get_last_save_to_disk_time()).toBe(last);
  });

  it("just opened: doesn't replace what a program has just written", async () => {
    const existing = JSON.stringify({ task_id: "1", desc: DESC[size] });
    const { doc, file, recorded, events } = await open({ existing });
    await wait({ until: () => doc.valueOnDisk != null });
    expect(doc.to_str()).toBe(existing);
    await appendFile(file, LINE);
    await doc.autosave_to_disk();
    expect(readFileSync(file, "utf8")).toBe(existing + LINE);
    expect(recorded.length).toBe(0);
    expect(events.save).toBe(0);
  });

  it.each(["committed", "a draft"])("writes a change, %s", async (state) => {
    const { doc, file, text, events } = await saved(size);
    doc.set({ task_id: "1", done: true });
    if (state === "committed") doc.commit();
    expect(doc.to_str()).not.toBe(text);
    await doc.autosave_to_disk();
    expect(readFileSync(file, "utf8")).toBe(doc.to_str());
    expect(events.save).toBe(2);
    expect(doc.has_unsaved_changes()).toBe(false);
  });

  it("isn't put back if its file was just deleted", async () => {
    const { doc, file } = await saved(size);
    await unlink(file);
    await doc.autosave_to_disk();
    expect(existsSync(file)).toBe(false);
  });

  it("is written if the document knows that its file was deleted", async () => {
    const watched = JSON.stringify({ desc: DESC[size], task_id: "1" });
    const { doc, file } = await open({ watched });
    expect(doc.to_str()).toContain(DESC[size]);
    await unlink(file);
    await wait({ until: () => doc.isDeleted, timeout: 15_000 });
    doc.set({ task_id: "3", desc: "again" });
    doc.commit();
    await doc.autosave_to_disk();
    expect(readFileSync(file, "utf8")).toBe(doc.to_str());
  });
});

// The page last wrote the text that it has again, but the file has another one.
describe("back at the text that was saved", () => {
  const desc = (doc) => doc.get_one({ task_id: "1" })?.get("desc");

  const back = async (doc, text: string) => {
    doc.set({ task_id: "1", desc: "buy milk" });
    doc.commit();
    expect(doc.to_str()).toBe(text);
    await doc.autosave_to_disk();
  };

  it("after the change of a program was taken in", async () => {
    const watched = JSON.stringify({ desc: "bread", task_id: "1" });
    const { doc, file } = await open({ watched });
    doc.set({ task_id: "1", desc: "buy milk" });
    doc.commit();
    await doc.save_to_disk();
    const text = doc.to_str();
    expect(readFileSync(file, "utf8")).toBe(text);

    const other = text.replace("buy milk", "from a program");
    await writeFile(file, other);
    await wait({
      until: () => desc(doc) === "from a program",
      timeout: 15_000,
    });
    expect(readFileSync(file, "utf8")).toBe(other);

    await back(doc, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("after somebody else changed and saved it", async () => {
    const { project_id, doc, file, text } = await saved("short");
    const { doc: doc2 } = await open({ project_id });
    await wait({ until: () => desc(doc2) === "buy milk" });
    doc2.set({ task_id: "1", desc: "from somebody else" });
    doc2.commit();
    await doc2.autosave_to_disk();
    const other = doc2.to_str();
    expect(readFileSync(file, "utf8")).toBe(other);
    await wait({ until: () => doc.to_str() === other });
    await doc2.close();

    await back(doc, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("while the file is still being read for opening it", async () => {
    const { project_id, doc: other, file, text } = await saved("short");
    let captured, release;
    const wasRead = new Promise<void>((resolve) => (captured = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const { doc } = await open({
      project_id,
      slowRead: { captured, release: released },
    });
    await wasRead;
    expect(doc.to_str()).toBe(text);
    expect(doc.valueOnDisk).toBe(undefined);

    other.set({ task_id: "1", desc: "from somebody else" });
    other.commit();
    await other.autosave_to_disk();
    const otherText = other.to_str();
    expect(readFileSync(file, "utf8")).toBe(otherText);
    await wait({ until: () => doc.to_str() === otherText });
    await other.close();

    doc.set({ task_id: "1", desc: "buy milk" });
    doc.commit();
    release();
    await wait({ until: () => doc.valueOnDisk != null });
    // what was read is no longer in the file
    expect(doc.valueOnDisk).toBe(text);
    expect(doc.to_str()).toBe(text);
    await doc.autosave_to_disk();
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});

it("an explicit save makes the empty file of a new document", async () => {
  const { doc, file } = await open();
  expect(existsSync(file)).toBe(false);
  // as for a chat whose file is missing
  doc.valueOnDisk = "";
  expect(doc.to_str()).toBe("");
  await doc.save_to_disk();
  expect(readFileSync(file, "utf8")).toBe("");
});

it("a short text file: what a program has just written is taken in", async () => {
  const project_id = uuid();
  const doc: any = connect().sync.string({
    project_id,
    path: "a.txt",
    service: server.service,
    noAutosave: true,
  });
  await once(doc, "ready");
  doc.from_str("one\n");
  doc.commit();
  await doc.save_to_disk();
  const file = join(server.path, project_id, "a.txt");
  await appendFile(file, "two\n");
  await doc.autosave_to_disk();
  expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
  await wait({ until: () => doc.to_str() === "one\ntwo\n" });
});

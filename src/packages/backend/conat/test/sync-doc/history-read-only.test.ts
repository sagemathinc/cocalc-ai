/*
A document opened with historyReadOnly (e.g., to export its history) only
reads: on the real stack, it repairs no checkpoint, adds nothing to the
metadata (not even itself as a user), and makes no snapshot or patch, even
while a collaborator keeps editing.
*/

import { before, after, connect, uuid, server, once, wait } from "./setup";

beforeAll(before);
afterAll(after);
jest.setTimeout(30_000);

const READER = {
  historyReadOnly: true,
  noSaveToDisk: true,
  noBackendFsWatch: true,
  document_activity_interval: 0,
};

describe("a history reader", () => {
  const project_id = uuid();
  const docs: any[] = [];
  const clients: any[] = [];
  const open = async (path: string, opts = {}) => {
    const client = connect();
    clients.push(client);
    const doc = client.sync.string({
      project_id,
      path,
      service: server.service,
      ...opts,
    });
    docs.push(doc);
    await once(doc, "ready");
    return doc;
  };
  afterAll(async () => {
    for (const doc of docs) {
      try {
        await doc.close();
      } catch {}
    }
    for (const client of clients) client.close();
  });

  // A writer's document with some history and a snapshot.
  const written = async (path: string) => {
    const writer = await open(path);
    for (let i = 1; i <= 4; i++) {
      writer.from_str(`line ${i}\n`.repeat(i));
      writer.commit();
      await writer.save();
    }
    await writer.snapshot(writer.versions().at(-1));
    writer.from_str("after the snapshot\n");
    writer.commit();
    await writer.save();
    return writer;
  };

  const persisted = (doc) => doc.patches_table.dstream.stream.persistClient;

  it("leaves a missing checkpoint missing, and the users as they were", async () => {
    const writer = await written("missing.txt");
    const versions = writer.versions().length;
    await writer.patches_table.dstream.deleteCheckpoint("latest_snapshot");
    const users = (await persisted(writer).getMetadata()).users;

    const reader = await open("missing.txt", READER);
    const readerId = reader.client_id();
    await reader.loadMoreHistory({ all: true });
    expect(reader.versions()).toHaveLength(versions);
    expect(reader.to_str()).toBe("after the snapshot\n");
    expect(reader.export_history({ details: true }).length).toBeGreaterThan(0);
    reader.from_str("not saved");
    expect(reader.commit()).toBe(false);
    await reader.save();
    await reader.close();

    const store = persisted(writer);
    expect((await store.getCheckpoints()).latest_snapshot).toBeUndefined();
    expect((await store.getMetadata()).users).toEqual(users);
    expect(users).not.toContain(readerId);
  });

  it("exports the history of a document that has no users in its metadata", async () => {
    // e.g. a file copied into the project and never opened in an editor: a
    // reader adds no users to the metadata
    const reader = await open("never-opened.txt", READER);
    expect((await persisted(reader).getMetadata())?.users).toBeUndefined();
    expect(reader.export_history({ details: true })).toEqual(expect.any(Array));
  });

  it("leaves a stale checkpoint as it is, and still reads all history", async () => {
    const writer = await written("stale.txt");
    const versions = writer.versions().length;
    const dstream = writer.patches_table.dstream;
    // a checkpoint at a patch that is not a snapshot
    const stale = { name: "latest_snapshot", seq: dstream.seq(1) };
    await dstream.setCheckpoint({
      ...stale,
      data: { patchId: dstream[1].time },
    });

    const reader = await open("stale.txt", READER);
    await reader.loadMoreHistory({ all: true });
    expect(reader.versions()).toHaveLength(versions);
    expect(reader.to_str()).toBe("after the snapshot\n");
    await reader.close();

    expect(
      (await persisted(writer).getCheckpoints()).latest_snapshot,
    ).toMatchObject({ seq: stale.seq });
  });

  it("writes nothing while a collaborator keeps editing", async () => {
    const writer = await written("remote.txt");
    await writer.set_snapshot_interval(1);
    const users = (await persisted(writer).getMetadata()).users;

    // opened from the snapshot, without loading all history: remote patches
    // then normally make it check whether to snapshot
    const reader = await open("remote.txt", READER);
    const dstream = reader.patches_table.dstream;
    const writes = [
      jest.spyOn(reader.patches_table, "set"),
      jest.spyOn(dstream, "setCheckpoint"),
      jest.spyOn(dstream, "deleteCheckpoint"),
      jest.spyOn(dstream, "setMetadata"),
    ];
    for (let i = 0; i < 4; i++) {
      writer.from_str(`remote ${i}\n`);
      writer.commit();
      await writer.save();
    }
    await wait({ until: () => reader.to_str() == "remote 3\n" });
    // past the snapshot check's throttle
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const write of writes) {
      expect(write).not.toHaveBeenCalled();
    }
    expect((await persisted(writer).getMetadata()).users).toEqual(users);
  });
});

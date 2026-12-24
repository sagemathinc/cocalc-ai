/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
Saves of the former light interface are ordinary entries of the edit history
with a field of their own in their meta data.  They must load as before.
*/

import { before, after, uuid, connect, server, once } from "./setup";

beforeAll(before);
afterAll(after);

it("loads a history with entries of the former light interface", async () => {
  const project_id = uuid();
  const open = async () => {
    const doc: any = (connect() as any).sync.string({
      project_id,
      service: server.service,
      path: "a.txt",
      noSaveToDisk: true,
      noBackendFsWatch: true,
      firstReadLockTimeout: 1,
    });
    await once(doc, "ready");
    return doc;
  };
  const doc = await open();
  doc.from_str("one");
  doc.commit();
  const meta = { essential_edit_journal: { journal_id: "j", sequence: 1 } };
  const session = doc.requirePatchflowSession();
  const next = doc.patchflowCodec.fromString("one, two");
  const entry = session.commit(next, {
    meta,
    source: "essential-edit-journal",
  });
  await doc.patches_table.save();

  const reader = await open();
  expect(reader.to_str()).toBe("one, two");
  expect(reader.version(entry.time).to_str()).toBe("one, two");
  expect(
    reader
      .requirePatchflowSession()
      .history()
      .find(({ time }) => time === entry.time).meta,
  ).toEqual(meta);
  // and is edited as before
  reader.from_str("one, two, three");
  reader.commit();
  await reader.save();
  expect((await open()).to_str()).toBe("one, two, three");
  await reader.close();
  await doc.close();
});

/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
commitExactPatch when the history has several heads, i.e., others edited at
the same time: their edits stay in the document.

pnpm test ./exact-commit.test.ts
*/

import { before, after, uuid, connect, server, once, wait } from "./setup";
import { make_patch } from "@cocalc/util/dmp";

beforeAll(before);
afterAll(after);

const ACCOUNT = "00000000-1000-4000-8000-000000000001";

// documents of the same path, each with its own connection
async function open(kind: "string" | "db", count: number) {
  const project_id = uuid();
  const docs: any[] = [];
  const add = async () => {
    const options = {
      project_id,
      service: server.service,
      path: kind == "string" ? "a.txt" : "a.db",
      noSaveToDisk: true,
      noAutosave: true,
      noBackendFsWatch: true,
      firstReadLockTimeout: 1,
      trustedAccountId: ACCOUNT,
      ...(kind == "db"
        ? { primary_keys: ["type", "id"], string_cols: ["input"] }
        : undefined),
    };
    const doc: any = connect().sync[kind](options as any);
    await once(doc, "ready");
    doc.on("inconsistency", (info) => inconsistencies.push(info));
    docs.push(doc);
    return doc;
  };
  const inconsistencies: any[] = [];
  for (let i = 0; i < count; i++) await add();
  return {
    docs,
    add,
    inconsistencies,
    close: async () => {
      for (const doc of docs) await doc.close();
    },
  };
}

const heads = (doc) => doc.requirePatchflowSession().getHeads().length;

describe("text", () => {
  const LINES = ["one", "two", "three", "four", "five", "six", "seven"];

  it.each([1, 2])("keeps the edits of %s others", async (others) => {
    const { docs, add, inconsistencies, close } = await open(
      "string",
      1 + others,
    );
    const [a] = docs;
    const text = LINES.join("\n");
    a.from_str(text);
    a.commit();
    await a.save();
    await wait({ until: () => docs.every((doc) => doc.to_str() === text) });

    // everybody at once: each doesn't know of the others' edits
    const first = a.commitExactPatch(
      make_patch(text, text.replace("seven", "seven, saved")),
    );
    const typed = docs.slice(1).map((doc, i) => {
      doc.from_str(text.replace(LINES[i], `${LINES[i]}, typed`));
      doc.commit();
      return doc.save();
    });
    await Promise.all([first, ...typed]);
    const both = LINES.map((line, i) =>
      i < others ? `${line}, typed` : i == 6 ? "seven, saved" : line,
    ).join("\n");
    await wait({ until: () => a.to_str() === both });
    expect(heads(a)).toBe(1 + others);

    const next = both.replace("four", "four, saved again");
    await a.commitExactPatch(make_patch(both, next));
    expect(a.to_str()).toBe(next);
    expect(heads(a)).toBe(1);
    await wait({ until: () => docs.every((doc) => doc.to_str() === next) });
    expect((await add()).to_str()).toBe(next);
    expect(inconsistencies).toEqual([]);
    await close();
  });
});

describe("a database", () => {
  const cells = (doc) =>
    doc
      .get({ type: "cell" })
      .toJS()
      .sort((a, b) => a.id - b.id)
      .map(({ input }) => input);
  const cell = (id: number, input: any) => ({ type: "cell", id, input });

  it("keeps an edit made at the same time", async () => {
    const { docs, add, inconsistencies, close } = await open("db", 2);
    const [a, b] = docs;
    for (const id of [0, 1, 2]) a.set(cell(id, `cell ${id}`));
    a.commit();
    await a.save();
    await wait({ until: () => b.get({ type: "cell" }).size == 3 });

    const first = a.commitExactPatch([
      1,
      [cell(2, make_patch("cell 2", "cell 2, saved"))],
    ]);
    b.set(cell(0, "cell 0, typed"));
    b.commit();
    await Promise.all([first, b.save()]);
    const both = ["cell 0, typed", "cell 1", "cell 2, saved"];
    await wait({ until: () => `${cells(a)}` === `${both}` });
    expect(heads(a)).toBe(2);

    await a.commitExactPatch([
      1,
      [cell(1, make_patch("cell 1", "cell 1, saved"))],
    ]);
    const next = ["cell 0, typed", "cell 1, saved", "cell 2, saved"];
    expect(cells(a)).toEqual(next);
    await wait({ until: () => `${cells(b)}` === `${next}` });
    expect(cells(await add())).toEqual(next);
    expect(inconsistencies).toEqual([]);
    await close();
  });

  it("keeps what the first save put in, if another first entry comes in late", async () => {
    const { docs, add, inconsistencies, close } = await open("db", 2);
    const [a, b] = docs;
    // both don't know of any history
    const first = a.commitExactPatch([
      1,
      [0, 1, 2].map((id) => cell(id, `cell ${id}`)),
    ]);
    b.set({ type: "settings", kernel: "python3" });
    b.commit();
    await Promise.all([first, b.save()]);
    await wait({ until: () => heads(a) == 2 });
    await a.commitExactPatch([
      1,
      [cell(2, make_patch("cell 2", "cell 2, saved"))],
    ]);
    const next = ["cell 0", "cell 1", "cell 2, saved"];
    expect(cells(a)).toEqual(next);
    expect(a.get_one({ type: "settings" }).get("kernel")).toBe("python3");
    await wait({ until: () => `${cells(b)}` === `${next}` });
    expect(cells(await add())).toEqual(next);
    expect(inconsistencies).toEqual([]);
    await close();
  });
});

describe("a commit after which the document isn't what was to be saved", () => {
  const TEXT = "one\ntwo\nthree\nfour\nfive";
  const journal = (sequence: number) => ({ journalId: "j", sequence });
  const meta = { essential_edit_journal: { journal_id: "j", sequence: 0 } };

  // the supplied patch in place of every diff, as it was before, for the
  // first commits
  function spoil(doc, commits: number) {
    const session = doc.requirePatchflowSession();
    const codec = doc.patchflowCodec;
    const commit = session.commit;
    let n = 0;
    session.commit = (next, opts) => {
      if (n++ < commits) {
        const patch = codec.makePatch(session.getDocument(), next);
        codec.makePatch = () => patch;
      }
      return commit.call(session, next, opts);
    };
    return () => {
      session.commit = commit;
    };
  }

  async function twoHeads() {
    const all = await open("string", 2);
    const [a, b] = all.docs;
    a.from_str(TEXT);
    a.commit();
    await a.save();
    await wait({ until: () => b.to_str() === TEXT });
    const first = a.commitExactPatch(
      make_patch(TEXT, TEXT.replace("five", "five, saved")),
    );
    b.from_str(TEXT.replace("one", "one, typed"));
    b.commit();
    await Promise.all([first, b.save()]);
    await wait({ until: () => heads(a) == 2 });
    const both = a.to_str();
    expect(both).toBe("one, typed\ntwo\nthree\nfour\nfive, saved");
    return { ...all, a, b, both, next: both.replace("three", "three, saved") };
  }

  it("is put right with an ordinary commit", async () => {
    const { a, b, both, next, add, close } = await twoHeads();
    const { makePatch } = a.patchflowCodec;
    const restore = spoil(a, 1);
    try {
      await a.commitExactPatch(make_patch(both, next), { meta });
    } finally {
      restore();
      a.patchflowCodec.makePatch = makePatch;
    }
    expect(a.to_str()).toBe(next);
    // a repeated request is known as saved
    expect(a.hasEditJournalCommit(journal(0))).toBe(true);
    await wait({ until: () => b.to_str() === next });
    expect((await add()).to_str()).toBe(next);
    await close();
  });

  it("is an error if that doesn't help, also when the save is repeated", async () => {
    const { a, both, next, add, close } = await twoHeads();
    const { makePatch } = a.patchflowCodec;
    const session = a.requirePatchflowSession();
    const { commit } = session;
    session.commit = (doc, opts) => {
      a.patchflowCodec.makePatch = () => make_patch("", "wrong");
      return commit.call(session, doc, opts);
    };
    try {
      await expect(
        a.commitExactPatch(make_patch(both, next), { meta }),
      ).rejects.toThrow(/^Not saved. Your change is only on this page/);
    } finally {
      session.commit = commit;
      a.patchflowCodec.makePatch = makePatch;
    }
    expect(a.to_str()).toBe(session.getDocument().to_str());
    const damaged = /^Not saved. An earlier attempt of this save is damaged/;
    expect(() => a.hasEditJournalCommit(journal(0))).toThrow(damaged);
    expect(a.hasEditJournalCommit(journal(1))).toBe(false);
    // also after a restart, by the recorded hash
    await a.save();
    const again = await add();
    expect(() => again.hasEditJournalCommit(journal(0))).toThrow(damaged);
    await close();
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { fromJS } from "immutable";

const exec = jest.fn();
jest.mock("../../frame-editors/generic/client", () => ({
  exec: (opts) => exec(opts),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({ webapp_client: {} }));

import { exportEditHistory, studentFilename } from "./edit-history";
import {
  STATE_EVERY,
  type HistoryDoc,
  type OpenHistoryDoc,
} from "@cocalc/conat/sync-doc/history-export";

// A document with n versions, whose content at version i is "v<i>".
function fakeDoc(n: number): HistoryDoc & { closed: boolean } {
  const ids = Array.from({ length: n }, (_, i) => `id${i}`);
  return {
    closed: false,
    loadMoreHistory: jest.fn(async () => false),
    hasFullHistory: () => true,
    export_history: () =>
      ids.map((id, i) => ({
        id,
        time_utc: new Date(1000 * i),
        account_id: "student-account",
        patch: [[[[1, `${i}`]], 0, 0, 0, 1]],
        patch_length: 20,
      })),
    versions: () => ids,
    version: (id) => ({ to_str: () => `v${id.slice(2)}` }),
    close() {
      this.closed = true;
    },
  };
}

const students = fromJS({
  s1: { student_id: "s1", account_id: "a1", project_id: "p1" },
  s2: { student_id: "s2", account_id: "a2" }, // no project yet
  s3: { student_id: "s3", project_id: "p3", deleted: true },
}) as any;
const names = { s1: "Ada Lovelace", s2: "Bob", s3: "Gone" };

// The student's project reports its own home: not this browser's default.
const studentHome = async () => ({ home: "/srv/student", reported: true });

async function run(open: OpenHistoryDoc, resolveHome = studentHome) {
  exec.mockResolvedValue({
    stdout: "./a.ipynb\n./notes/b.md\n./.hidden/c.md\n./.d.md\n",
  });
  const written: { [name: string]: any } = {};
  const ensureAccess = jest.fn(async () => {});
  const result = await exportEditHistory({
    course_project_id: "course",
    // the assignment's files in the course project ...
    src_path: "src/hw1",
    // ... and where they are in each student's project
    target_path: "hw1",
    students,
    get_name: (id) => names[id],
    ensureAccess,
    write: async (filename, content) => {
      written[filename] = JSON.parse(content);
    },
    open,
    resolveHome,
    now: () => new Date(0),
  });
  return { result, written, ensureAccess };
}

describe("export of an assignment's edit history", () => {
  it("writes each student's history of every assignment file", async () => {
    const docs: any[] = [];
    const open: OpenHistoryDoc = jest.fn(async ({ project_id, doc }) => {
      const d = fakeDoc(250);
      docs.push({ project_id, doc, d });
      return d;
    });
    const { result, written, ensureAccess } = await run(open);

    expect(exec).toHaveBeenCalledWith(
      expect.objectContaining({ args: [".", "-type", "f"], path: "src/hw1" }),
    );
    // hidden files are not assignment files; a notebook's history is in its
    // hidden syncdb
    expect(docs.map(({ project_id, doc }) => [project_id, doc])).toEqual([
      [
        "p1",
        {
          history_path: "/srv/student/hw1/.a.ipynb.sage-jupyter2",
          doctype: "syncdb",
          primary_keys: ["type", "id"],
          string_cols: ["input"],
        },
      ],
      [
        "p1",
        { history_path: "/srv/student/hw1/notes/b.md", doctype: "syncstring" },
      ],
    ]);
    expect(docs.every(({ d }) => d.closed)).toBe(true);
    expect(ensureAccess).toHaveBeenCalledWith("p1");

    const ada = written["Ada-Lovelace-s1.json"];
    expect(ada).toMatchObject({
      format: "cocalc-edit-history",
      format_version: 1,
      student_id: "s1",
      student_name: "Ada Lovelace",
      account_id: "a1",
      project_id: "p1",
      home: "/srv/student",
    });
    expect(ada.warnings).toBeUndefined();
    expect(ada.files.map((f) => f.path)).toEqual([
      "hw1/a.ipynb",
      "hw1/notes/b.md",
    ]);
    const [notebook] = ada.files;
    expect(notebook.complete).toBe(true);
    expect(notebook.versions).toHaveLength(250);
    expect(notebook.versions[3]).toMatchObject({
      id: "id3",
      account_id: "student-account",
      patch_length: 20,
    });
    // the whole document every STATE_EVERY versions and at the last one
    expect(STATE_EVERY).toBe(100);
    expect(notebook.states).toEqual([
      { id: "id99", index: 99, content: "v99" },
      { id: "id199", index: 199, content: "v199" },
      { id: "id249", index: 249, content: "v249" },
    ]);

    expect(written["Bob-s2.json"]).toMatchObject({
      error: "the student has no project",
      files: [],
    });
    // deleted students are skipped
    expect(Object.keys(written).sort()).toEqual([
      "Ada-Lovelace-s1.json",
      "Bob-s2.json",
      "index.json",
    ]);
    expect(written["index.json"]).toMatchObject({
      assignment_path: "hw1",
      files: ["hw1/a.ipynb", "hw1/notes/b.md"],
      students: [
        { student_id: "s1", filename: "Ada-Lovelace-s1.json", versions: 500 },
        {
          student_id: "s2",
          filename: "Bob-s2.json",
          errors: ["the student has no project"],
        },
      ],
    });
    expect(result).toEqual({ students: 2, errors: 1, warnings: 0 });
  });

  it("records a file whose history can't be read, and goes on", async () => {
    const open: OpenHistoryDoc = async ({ doc }) => {
      if (doc.doctype == "syncdb") throw Error("timed out opening its history");
      return fakeDoc(1);
    };
    const { written, result } = await run(open);
    const ada = written["Ada-Lovelace-s1.json"];
    expect(ada.files[0]).toEqual({
      path: "hw1/a.ipynb",
      history_path: "/srv/student/hw1/.a.ipynb.sage-jupyter2",
      doctype: "syncdb",
      error: "Error: timed out opening its history",
    });
    expect(ada.files[1].states).toEqual([
      { id: "id0", index: 0, content: "v0" },
    ]);
    expect(written["index.json"].students[0].errors).toEqual([
      "hw1/a.ipynb: Error: timed out opening its history",
    ]);
    expect(result.errors).toBe(2);
  });
});

describe("warnings", () => {
  it("reports history that is incomplete or under a home the project didn't report", async () => {
    const open: OpenHistoryDoc = async () => ({
      ...fakeDoc(3),
      hasFullHistory: () => false,
    });
    const { written, result } = await run(open, async () => ({
      home: "/home/user",
      reported: false,
    }));
    const warnings = [
      "the project didn't report its home directory (is it running?), so relative paths were taken to be in /home/user",
      "hw1/a.ipynb: older history could not be loaded",
      "hw1/notes/b.md: older history could not be loaded",
    ];
    expect(written["Ada-Lovelace-s1.json"].warnings).toEqual(warnings);
    expect(written["index.json"].students[0]).toMatchObject({ warnings });
    expect(written["index.json"].students[0].errors).toBeUndefined();
    expect(result).toEqual({ students: 2, errors: 1, warnings: 1 });
  });
});

describe("helpers", () => {
  it("names a student's file readably and uniquely", () => {
    expect(studentFilename(" José  Núñez/../x ", "id-1")).toBe(
      "José-Núñez-..-x-id-1.json",
    );
    expect(studentFilename("", "id-2")).toBe("id-2.json");
  });
});

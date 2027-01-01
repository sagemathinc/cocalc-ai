/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { StudentProjectsActions } from "./actions";

describe("the result of configuring all projects", () => {
  it("saves the id of every created project, also if configuring it failed", () => {
    const set = jest.fn();
    const actions = new StudentProjectsActions({
      is_closed: () => false,
      get_store: () => ({ get_student: () => ({}) }),
      set,
    } as any);
    const item = (student_id: string, rest: object) => ({
      key: `student:${student_id}`,
      type: "student",
      student_id,
      project_id: `project-of-${student_id}`,
      ...rest,
    });

    (actions as any).apply_course_reconfigure_result({
      result: {
        items: [
          item("done", { status: "done" }),
          item("created", { status: "failed", created: true, error: "x" }),
          item("not-created", { status: "failed", error: "x" }),
        ],
      },
    });

    expect(
      set.mock.calls.map(([{ student_id, project_id }]) => [
        student_id,
        project_id,
      ]),
    ).toEqual([
      ["done", "project-of-done"],
      ["created", "project-of-created"],
    ]);
  });
});

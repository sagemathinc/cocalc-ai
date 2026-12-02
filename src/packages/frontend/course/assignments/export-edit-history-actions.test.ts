/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const exportEditHistory = jest.fn();
jest.mock("../export/edit-history", () => ({
  exportEditHistory: (opts) => exportEditHistory(opts),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: { project_client: { write_text_file: jest.fn() } },
}));

import { fromJS } from "immutable";
import { AssignmentsActions } from "./actions";

it("exports the history of the assignment where it is in the students' projects", async () => {
  // the instructor's copy and the students' copies are in different places
  const assignment = fromJS({
    assignment_id: "a1",
    path: "instructor/hw1",
    target_path: "hw1",
    collect_path: "course-collect/hw1",
  });
  const store = {
    get: (key: string) =>
      ({ course_project_id: "course", students: fromJS({}) })[key],
    get_student_name: (id: string) => id,
  };
  const ensure = jest.fn(async () => undefined);
  const courseActions: any = {
    get_store: () => store,
    resolve: () => ({ assignment, store }),
    student_projects: { ensure_course_manager_access: ensure },
  };
  exportEditHistory.mockResolvedValue({ students: 0, errors: 0, warnings: 0 });
  const actions = new AssignmentsActions(courseActions);
  await actions.export_edit_history("a1", "out");
  expect(exportEditHistory).toHaveBeenCalledWith(
    expect.objectContaining({
      course_project_id: "course",
      src_path: "instructor/hw1",
      target_path: "hw1",
    }),
  );
  await exportEditHistory.mock.calls[0][0].ensureAccess("p1");
  expect(ensure).toHaveBeenCalledWith({ project_ids: ["p1"] });
});

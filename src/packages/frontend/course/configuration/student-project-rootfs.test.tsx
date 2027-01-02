/** @jest-environment jsdom */

/*
 *  This file is part of CoCalc: Copyright © 2027 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The dialog for changing the image of the existing projects must not cover
// the error, which the course page shows.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Map as iMap } from "immutable";

import { StudentProjectRootfsConfig } from "./student-project-rootfs";

jest.mock("@cocalc/frontend/app-framework", () => ({
  useStore: () => ({
    get: () => "course-project",
    get_student_project_ids: () => ["p1", "p2"],
    get_shared_project_id: () => undefined,
  }),
}));
jest.mock("@cocalc/frontend/components", () => ({
  Icon: ({ name }: { name: string }) => <span>{name}</span>,
}));
jest.mock("@cocalc/frontend/docs/navigation", () => ({
  openProjectDocs: jest.fn(),
}));
jest.mock("@cocalc/frontend/project/use-project-rootfs", () => ({
  useProjectRootfs: () => ({ rootfs: undefined }),
}));
jest.mock("@cocalc/frontend/rootfs/manifest", () => ({
  managedRootfsCatalogUrl: () => "catalog",
  useRootfsImages: () => ({ images: [], loading: false }),
}));
jest.mock("@cocalc/frontend/rootfs/catalog-ui", () => ({
  groupedRootfsOptions: () => [],
  latestRootfsVersionEntries: () => [],
}));

it.each([
  ["fails", async () => Promise.reject(Error("1 of 2 projects failed"))],
  ["works", async () => undefined],
])("closes the dialog when changing the image %s", async (_, change) => {
  const set_all_student_project_rootfs = jest.fn(change);
  render(
    <StudentProjectRootfsConfig
      actions={{ student_projects: { set_all_student_project_rootfs } } as any}
      name="course"
      settings={iMap({ student_project_rootfs_image: "image" })}
    />,
  );
  fireEvent.click(screen.getByText(/Apply To Existing Student/));
  fireEvent.click(await screen.findByText("Change 2 student/shared projects"));
  await waitFor(() =>
    expect(set_all_student_project_rootfs).toHaveBeenCalledTimes(1),
  );
  await waitFor(() =>
    expect(
      screen.queryByText(/Apply RootFS image to existing/),
    ).not.toBeInTheDocument(),
  );
});

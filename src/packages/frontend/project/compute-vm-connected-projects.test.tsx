/** @jest-environment jsdom */

/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fromJS } from "immutable";
import { useState } from "react";

import {
  ConnectedProjectsSelect,
  defaultCourseConnectedProjectIds,
  resolveCourseConnectedProjectIds,
  vmConnectedProjects,
  type VmConnectedProject,
} from "./compute-vm-connected-projects";

jest.mock("@cocalc/frontend/components", () => ({
  Icon: ({ name }: { name: string }) => <span>{name}</span>,
  TimeAgo: ({ date }: { date: Date }) => <span>{date.toISOString()}</span>,
}));

const accountId = "account-1";

it("orders eligible projects by account activity and identifies course projects", () => {
  const projects = vmConnectedProjects(
    fromJS({
      older: {
        project_id: "older",
        title: "Older course",
        users: { [accountId]: { group: "collaborator" } },
        course: { project_id: "course-1" },
        last_active: { [accountId]: "2026-09-18T12:00:00.000Z" },
      },
      newest: {
        project_id: "newest",
        title: "Newest course",
        users: { [accountId]: { group: "owner" } },
        course: { project_id: "course-2" },
        last_active: { [accountId]: "2026-09-20T12:00:00.000Z" },
      },
      personal: {
        project_id: "personal",
        title: "Personal project",
        users: { [accountId]: { group: "collaborator" } },
        last_active: { [accountId]: "2026-09-19T12:00:00.000Z" },
      },
      viewer: {
        project_id: "viewer",
        title: "View only",
        users: { [accountId]: { group: "viewer" } },
        course: { project_id: "course-3" },
      },
    }) as any,
    accountId,
  );

  expect(projects.map(({ project_id }) => project_id)).toEqual([
    "newest",
    "personal",
    "older",
  ]);
  expect(defaultCourseConnectedProjectIds(projects)).toEqual([
    "newest",
    "older",
  ]);
});

it("resolves course metadata that is omitted from the project list", async () => {
  const projects: VmConnectedProject[] = [
    { project_id: "student", title: "Student project", course: false },
    { project_id: "personal", title: "Personal project", course: false },
    { project_id: "embedded", title: "Known course", course: true },
  ];
  const getCourseInfo = jest.fn(async (projectId: string) =>
    projectId === "student" ? { type: "student" } : null,
  );

  expect(
    Array.from(
      await resolveCourseConnectedProjectIds({ projects, getCourseInfo }),
    ),
  ).toEqual(["embedded", "student"]);
  expect(getCourseInfo).toHaveBeenCalledTimes(2);
});

it("shows connected projects as removable tags and connects the most recent one in one click", async () => {
  const user = userEvent.setup();
  const projects: VmConnectedProject[] = [
    { project_id: "one", title: "First", course: true },
    { project_id: "two", title: "Second", course: false },
  ];

  function Harness({ initial }: { initial: string[] }) {
    const [value, setValue] = useState(initial);
    return (
      <ConnectedProjectsSelect
        projects={projects}
        value={value}
        onChange={setValue}
      />
    );
  }

  render(<Harness initial={["one", "two"]} />);
  expect(
    screen.getByText(/connect or disconnect projects at any time/i),
  ).toBeInTheDocument();
  const list = screen.getByRole("list", { name: "Connected projects" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);

  // one click disconnects
  await user.click(screen.getByRole("button", { name: "Disconnect Second" }));
  expect(within(list).getAllByRole("listitem")).toHaveLength(1);

  // the full list, and unselect all
  await user.click(
    screen.getByRole("button", { name: "Add or remove projects..." }),
  );
  expect(
    screen.getByText(/add a public key in advanced options/i),
  ).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: /first/i })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: /second/i })).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: /unselect all/i }));
  expect(screen.getByText("No projects connected yet.")).toBeInTheDocument();

  // one click connects the project used most recently (listed first)
  await user.click(screen.getByRole("button", { name: /Connect First$/ }));
  expect(
    within(screen.getByRole("list", { name: "Connected projects" })).getByText(
      "First",
    ),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /Connect First$/ }),
  ).not.toBeInTheDocument();
});

it("for someone with one project, offers just the one-click connect", () => {
  render(
    <ConnectedProjectsSelect
      projects={[{ project_id: "only", title: "My class", course: true }]}
      value={[]}
      onChange={jest.fn()}
    />,
  );
  expect(
    screen.getByRole("button", { name: /Connect My class$/ }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Choose projects..." }),
  ).not.toBeInTheDocument();
});

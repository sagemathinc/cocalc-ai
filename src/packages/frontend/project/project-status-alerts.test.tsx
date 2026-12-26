/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import { fromJS } from "immutable";

import { getAlertName } from "@cocalc/comm/project-status/types";
import {
  ProjectStatusAlertDetails,
  visibleProjectStatusAlerts,
} from "./project-status-alerts";

function show(alerts: object[]) {
  render(
    <ProjectStatusAlertDetails
      alerts={visibleProjectStatusAlerts(fromJS({ alerts }))}
      onOpenInfo={() => {}}
    />,
  );
  return document.body.textContent;
}

describe("packages that the image lacks", () => {
  it("says what is missing, what that means and what to do", () => {
    const text = show([{ type: "runtime-packages", packages: ["sudo"] }]);
    expect(getAlertName("runtime-packages")).toBe("Image");
    expect(text).toContain("The image of this project lacks sudo");
    expect(text).toContain("installing it at the start of the project failed");
    expect(text).toContain("you can't install system software");
    expect(text).toContain("choose another image in the project settings");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names every package", () => {
    const text = show([
      { type: "runtime-packages", packages: ["ca-certificates", "libatomic"] },
    ]);
    expect(text).toContain(
      "lacks ca-certificates, libatomic, and installing them",
    );
    expect(text).toContain(
      "open https connections; some programs may not start.",
    );
  });

  it("keeps the button to the processes for other alerts", () => {
    show([{ type: "memory" }]);
    expect(
      screen.getByRole("button", { name: "Open process list" }),
    ).toBeTruthy();
  });
});

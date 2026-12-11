/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

let localRow: any;
let ledger: any;
jest.mock("./sqlite/projects", () => ({ getProject: () => localRow }));
jest.mock("./sqlite/provisioning", () => ({
  getProjectProvisioning: () => ledger,
}));

import {
  assertProjectResident,
  isProjectResident,
  PROJECT_NOT_RESIDENT,
} from "./project-residency";

describe("whether this host holds a project's files", () => {
  it("does for a provisioned project, and for a new one never started", () => {
    localRow = { project_id: "p" };
    ledger = { provisioned: true };
    expect(isProjectResident("p")).toBe(true);
    // placed, never started: no ledger row, nothing to restore
    ledger = undefined;
    expect(isProjectResident("p")).toBe(true);
  });

  it("doesn't for a project archived or moved away", () => {
    // archive and move delete the local row
    localRow = undefined;
    ledger = undefined;
    expect(isProjectResident("p")).toBe(false);
    // or its ledger says its files aren't here
    localRow = { project_id: "p" };
    ledger = { provisioned: false };
    expect(isProjectResident("p")).toBe(false);
    expect(() => assertProjectResident("p")).toThrow(
      expect.objectContaining({ code: PROJECT_NOT_RESIDENT }),
    );
  });
});

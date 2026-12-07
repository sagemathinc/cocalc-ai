const rows = new Map<string, object>();
const ledger = new Map<string, { provisioned: boolean }>();

jest.mock("./sqlite/projects", () => ({
  getProject: (project_id: string) => rows.get(project_id),
}));
jest.mock("./sqlite/provisioning", () => ({
  getProjectProvisioning: (project_id: string) => ledger.get(project_id),
}));

import {
  assertProjectResident,
  isProjectResident,
  PROJECT_NOT_RESIDENT,
} from "./project-residency";

const PROJECT = "00000000-0000-4000-8000-000000000001";

describe("project residency (G1)", () => {
  beforeEach(() => {
    rows.clear();
    ledger.clear();
  });

  it("is resident when the local row exists and the ledger says provisioned", () => {
    rows.set(PROJECT, { project_id: PROJECT });
    ledger.set(PROJECT, { provisioned: true });
    expect(isProjectResident(PROJECT)).toBe(true);
    expect(() => assertProjectResident(PROJECT)).not.toThrow();
  });

  it("treats a never-started project (row, no ledger entry) as resident, so its volume is created on first use", () => {
    rows.set(PROJECT, { project_id: PROJECT });
    expect(isProjectResident(PROJECT)).toBe(true);
  });

  it("refuses a project whose local row is gone (archived or moved away)", () => {
    ledger.set(PROJECT, { provisioned: true });
    expect(isProjectResident(PROJECT)).toBe(false);
    expect(() => assertProjectResident(PROJECT)).toThrow(
      expect.objectContaining({ code: PROJECT_NOT_RESIDENT }),
    );
  });

  it("refuses a project whose volume was deleted here (provisioned=0), even with a row", () => {
    rows.set(PROJECT, { project_id: PROJECT });
    ledger.set(PROJECT, { provisioned: false });
    expect(() => assertProjectResident(PROJECT)).toThrow(
      expect.objectContaining({ code: PROJECT_NOT_RESIDENT }),
    );
  });
});

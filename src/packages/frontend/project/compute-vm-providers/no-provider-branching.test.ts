/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Guard: the VM and volume dialogs never compare managed compute provider
// ids; they call the adapter in this directory or check a capability, so a
// new provider can never silently use GCP's or Nebius's dialog behaviour.
// (The server has the same guard in server/compute/providers.)

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const FRONTEND = join(__dirname, "..", "..");

const SCANNED_FILES = [
  "course/course-vm-template-model.ts",
  ...readdirSync(join(FRONTEND, "project"))
    .filter(
      (name) =>
        /^compute-vms.*\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
    )
    .map((name) => `project/${name}`),
];

// Any quoted provider id is a provider-specific branch in disguise (a
// comparison, an includes() list, an object key, an argument, a template
// literal), as are GCP- and Nebius-specific helpers.
const PATTERNS: RegExp[] = [
  /["'`](gcp|nebius|hyperstack|runpod)["'`]/,
  /\b(gcp|nebius|hyperstack|runpod)\s*:/i,
  /\b(getGcp|getNebius)\w*\(/,
  /\bNEBIUS_/,
  /\bgcpMachine\w*\(/,
];

// Lines that may match, as "path:trimmed line", each with its reason.
const ALLOWLIST = new Set<string>([]);

describe("managed compute provider branching in the VM dialogs", () => {
  it("scans the VM dialog files", () => {
    expect(SCANNED_FILES).toContain("project/compute-vms.tsx");
    expect(SCANNED_FILES).toContain("project/compute-vms-egress.ts");
  });

  it("finds no provider-id comparisons or provider-specific helpers", () => {
    const violations: string[] = [];
    for (const file of SCANNED_FILES) {
      readFileSync(join(FRONTEND, file), "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (
            PATTERNS.some((pattern) => pattern.test(line)) &&
            !ALLOWLIST.has(`${file}:${line.trim()}`)
          ) {
            violations.push(
              `${relative(FRONTEND, join(FRONTEND, file))}:${index + 1}: ${line.trim()}`,
            );
          }
        });
    }
    expect(violations).toEqual([]);
  });
});

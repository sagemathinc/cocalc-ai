/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Guard: provider-specific managed compute behaviour lives in the adapters in
// this directory (see ./types.ts). Everything else asks the adapter registry
// or a capability from @cocalc/util/compute-vm-providers, so that adding a
// provider can never silently fall into the GCP or Nebius code path.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const PACKAGES = join(__dirname, "..", "..", "..");

// Directories scanned recursively (test files are skipped).
const SCANNED_DIRS = ["server/compute"];
// Single files scanned outside those directories.
const SCANNED_FILES = [
  "server/conat/api/compute.ts",
  "server/project-host/spend.ts",
  "util/compute-vm-funding.ts",
  "util/compute-vm-providers.ts",
  "util/course-vm-template.ts",
  "util/project-host-pricing.ts",
];
// Provider-specific code is allowed here.
const EXEMPT_DIRS = ["server/compute/providers"];

const PATTERNS: RegExp[] = [
  /[!=]==\s*["'](gcp|nebius)["']/,
  /["'](gcp|nebius)["']\s*[!=]==/,
  /\?\s*(gcp|nebius)Provider\b/,
  /\b(gcp|nebius)Provider\s*:/,
  /\bcase\s+["'](gcp|nebius)["']\s*:/,
  /provider\s*=\s*'(gcp|nebius)'/,
  /\[\s*["'](gcp)["']\s*,\s*["'](nebius)["']/,
];

// Sites that still compare provider ids, as "path:trimmed line". Each needs a
// reason; remove the entry when the site is converted.
const ALLOWLIST = new Set<string>([
  // The single list of provider ids that everything else derives from.
  'util/compute-vm-providers.ts:export const MANAGED_COMPUTE_PROVIDER_IDS = ["gcp", "nebius"] as const;',
  // Production rollout credentials include Cloudflare (DNS), so this is a
  // list of credential kinds, not of managed compute providers.
  'server/compute/funding/production-rollout-manifest.ts:if (!["gcp", "nebius", "cloudflare"].includes(credential.provider))',
  // Dedicated-host rate estimation is shared with project hosts, whose
  // providers are not managed compute providers; the switch already returns
  // no rate for any other provider instead of falling into one of these.
  'server/project-host/spend.ts:case "gcp":',
  'server/project-host/spend.ts:case "nebius":',
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

function scannedFiles(): string[] {
  const files = [
    ...SCANNED_DIRS.flatMap((dir) => sourceFiles(join(PACKAGES, dir))),
    ...SCANNED_FILES.map((file) => join(PACKAGES, file)),
  ];
  return files.filter((file) => {
    const rel = relative(PACKAGES, file);
    return !EXEMPT_DIRS.some((dir) => rel.startsWith(`${dir}/`));
  });
}

describe("managed compute provider branching", () => {
  it("scans the converted files", () => {
    const files = scannedFiles().map((file) => relative(PACKAGES, file));
    expect(files).toContain("server/compute/provider.ts");
    expect(files).toContain("server/compute/worker.ts");
    expect(files).toContain("server/conat/api/compute.ts");
    expect(files).not.toContain("server/compute/providers/gcp.ts");
  });

  it("finds no literal provider-id comparisons outside the adapters", () => {
    const violations: string[] = [];
    const allowed = new Set<string>();
    for (const file of scannedFiles()) {
      const rel = relative(PACKAGES, file);
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (!PATTERNS.some((pattern) => pattern.test(line))) return;
          const key = `${rel}:${line.trim()}`;
          if (ALLOWLIST.has(key)) {
            allowed.add(key);
          } else {
            violations.push(`${rel}:${index + 1}: ${line.trim()}`);
          }
        });
    }
    expect(violations).toEqual([]);
    // keep the allowlist honest: every entry must still match a real site
    expect([...ALLOWLIST].filter((key) => !allowed.has(key))).toEqual([]);
  });
});

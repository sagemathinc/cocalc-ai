/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A compute VM's metadata is written only as patches of the keys a writer
// owns, on the locked row: a whole-metadata write from a copy read earlier
// erases keys written meanwhile (a give-up's stop time, a pending stop
// settlement, a new start's mark). This scans every server source file that
// can write compute_vms for whole-metadata writes, and fails on any site
// that is not in the reviewed allowlist below. updateComputeVm itself
// refuses a metadata field at run time.

import { readdirSync, readFileSync } from "node:fs";
// (a query reaching the pool would be a bug here: none is expected)
jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
import { join, relative } from "node:path";

type Form = "spread" | "assign" | "sql" | "update-call" | "update-indirect";
interface Finding {
  file: string;
  fn: string;
  form: Form;
  line: number;
  text: string;
}

const SPREAD =
  /\.\.\.\s*\(?\s*[A-Za-z_$][\w$]*(?:\??\.[\w$]+|!)*\??\.metadata\b/g;
const ASSIGN = /Object\.assign\([^;]*?\bmetadata\b/g;
// SQL: SET … metadata=<anything but a patch of the current value>, within
// one statement (also across "…" + "…" concatenation)
const SQL_SET =
  /\bSET\b[^;]{0,600}?\bmetadata\s*=\s*(?!jsonb_set\s*\(|\(?\s*COALESCE\s*\(\s*metadata\b|metadata\b|CASE\b)/g;
// top-level functions (nested arrows belong to their enclosing function)
const FUNCTION =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)|^(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]*)?=>/gm;

function enclosingFunction(source: string, index: number): string {
  let name = "(top level)";
  FUNCTION.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FUNCTION.exec(source)) && m.index < index) {
    name = m[1] ?? m[2] ?? name;
  }
  return name;
}

function lineOf(source: string, index: number) {
  return source.slice(0, index).split("\n").length;
}

/** Whole-metadata writes in one source file. */
export function scanMetadataWrites(source: string, file: string): Finding[] {
  const findings: Finding[] = [];
  const add = (form: Form, index: number, text: string) =>
    findings.push({
      file,
      form,
      fn: enclosingFunction(source, index),
      line: lineOf(source, index),
      text: text.replace(/\s+/g, " ").slice(0, 100),
    });
  const scan = (re: RegExp, form: Form) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) add(form, m.index, m[0]);
  };
  scan(SPREAD, "spread");
  scan(ASSIGN, "assign");
  scan(SQL_SET, "sql");
  // updateComputeVm(...) with a metadata field, or with a patch variable
  const call = /\bupdateComputeVm\(/g;
  let c: RegExpExecArray | null;
  while ((c = call.exec(source))) {
    let i = c.index + c[0].length;
    let depth = 1;
    while (i < source.length && depth > 0) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")") depth--;
      i++;
    }
    const args = source.slice(c.index + c[0].length, i - 1);
    const second = args.slice(args.indexOf(",") + 1).trim();
    if (/\bmetadata\b/.test(args)) add("update-call", c.index, args);
    else if (/^[A-Za-z_$][\w$]*\s*,?$/.test(second))
      add("update-indirect", c.index, args);
  }
  return findings;
}

// Reviewed sites: "<file>#<function>#<form>" -> why it is safe.
const ALLOWED: Record<string, string> = {
  // compute_volumes, not compute_vms
  "compute/worker.ts#transitionVolumeFunding#spread": "volume metadata",
  "compute/worker.ts#enforceComputeVolumeFunding#spread": "volume metadata",
  "compute/worker.ts#attachAndMountHomeVolume#spread": "volume metadata",
  "compute/worker.ts#provisionOnce#spread": "volume metadata (disk)",
  "compute/worker.ts#start#spread": "volume metadata (attachment)",
  "compute/worker.ts#remove#spread": "volume metadata",
  "compute/worker.ts#provisionVolume#spread": "volume metadata",
  "compute/worker.ts#resizeVolume#spread": "volume metadata",
  "compute/worker.ts#reconcileVolume#spread": "volume metadata",
  "compute/funding/vm-personal.ts#reviewVm#spread":
    "volume course-funding binding (read)",
  "compute/worker.ts#meterComputeVmPublicEgress#spread":
    "its own billing.egress key, from a fresh read, written by jsonb_set",
  "conat/api/compute.ts#resizeVolumeLocal#spread": "volume metadata",
  // provider runtime, not compute_vms
  "compute/worker.ts#computeRuntimeMetadata#spread": "provider runtime",
  // locked-row patches: computed from the row updateComputeVmIf locked
  "compute/worker.ts#countProvisionFailures#spread": "locked row",
  "compute/worker.ts#alertOncePerGeneration#spread": "locked row",
  "compute/worker.ts#recordGiveUpStopBoundary#spread": "locked row",
  "compute/worker.ts#settlePendingStop#spread": "locked row",
  "compute/worker.ts#recordDeleteBillingCutoff#spread": "locked row",
  "compute/worker.ts#recordStopSettlement#spread": "locked row",
  // a whole-patch variable without metadata (checked at run time too)
  "conat/api/compute.ts#setVmPricingModelLocal#update-indirect":
    "pricingUpdates has no metadata",
};

const SERVER = join(__dirname, "..");
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist"].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts")
    )
      out.push(path);
  }
  return out;
}
// every file that can write compute_vms: by SQL, or through a VM writer
const WRITES_COMPUTE_VMS =
  /compute_vms|\bupdateComputeVm(?:If|PatchingMetadata)?\b|\bupdateVm(?:If|Patching\w*)\b/;

describe("whole-metadata writes of compute VMs", () => {
  it("updateComputeVm refuses a metadata field", async () => {
    const { updateComputeVm } = await import("./db");
    await expect(
      updateComputeVm("11111111-1111-4111-8111-111111111111", {
        state: "stopped",
        metadata: {},
      }),
    ).rejects.toThrow("cannot replace metadata");
  });

  it("are only the reviewed sites, in every server file that writes compute_vms", () => {
    const findings = sourceFiles(SERVER)
      .map((path) => ({ path, source: readFileSync(path, "utf8") }))
      .filter(({ source }) => WRITES_COMPUTE_VMS.test(source))
      .flatMap(({ path, source }) =>
        scanMetadataWrites(source, relative(SERVER, path).replace(/\\/g, "/")),
      );
    const key = (f: Finding) => `${f.file}#${f.fn}#${f.form}`;
    const unreviewed = findings
      .filter((f) => !(key(f) in ALLOWED))
      .map((f) => `${f.file}:${f.line} ${f.fn} ${f.form}: ${f.text}`);
    expect(unreviewed).toEqual([]);
    // no stale allowlist entry
    const found = new Set(findings.map(key));
    expect(Object.keys(ALLOWED).filter((k) => !found.has(k))).toEqual([]);
  });

  // one fixture per form: each is found
  it.each<[Form, string]>([
    [
      "spread",
      "async function f(vm) { await w(vm.id, { metadata: { ...vm.metadata, x: 1 } }); }",
    ],
    [
      "spread",
      "async function f(vm) { await w(vm.id, { metadata: { ...(vm.metadata ?? {}), x: 1 } }); }",
    ],
    [
      "spread",
      "async function f(vm) { const billing = { ...vm.metadata?.billing, y: 2 }; }",
    ],
    [
      "assign",
      "async function f(vm) { const m = Object.assign({}, vm.metadata, { x: 1 }); }",
    ],
    [
      "sql",
      'async function f(id, m) { await q("UPDATE compute_vms " + "SET metadata=$2::jsonb WHERE id=$1", [id, m]); }',
    ],
    [
      "sql",
      "async function f(id, m) { await q(`UPDATE compute_vms SET state='x', metadata = $3 WHERE id=$1`); }",
    ],
    [
      "update-call",
      "async function f(vm, metadata) { await updateComputeVm(vm.id, { state: 'x', metadata }); }",
    ],
    [
      "update-indirect",
      "async function f(vm, patch) { await updateComputeVm(vm.id, patch); }",
    ],
  ])("finds the %s form", (form, source) => {
    expect(
      scanMetadataWrites(source, "fixture.ts").map((f) => f.form),
    ).toContain(form);
  });

  it("(control) patches of the current value are not whole-metadata writes", () => {
    for (const source of [
      "async function f(id, v) { await q(`UPDATE compute_vms SET metadata=jsonb_set(metadata,'{a}',$2::jsonb) WHERE id=$1`); }",
      "async function f(id, v) { await q(`UPDATE compute_vms SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb WHERE id=$1`); }",
      "async function f(id) { await q(`UPDATE compute_vms SET metadata=CASE WHEN $2 THEN metadata - 'a' ELSE metadata END`); }",
      "async function f(id) { await updateComputeVmPatchingMetadata(id, {}, (metadata) => ({ ...metadata, a: 1 })); }",
      "async function f(vm) { await updateComputeVm(vm.id, { state: 'stopped' }); }",
    ]) {
      expect(scanMetadataWrites(source, "fixture.ts")).toEqual([]);
    }
  });
});

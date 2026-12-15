/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Reflect sets up a kernel environment in seconds on a machine whose Python
// already has the exact versions it pins, and in minutes otherwise (it
// installs copies; on RunPod's network /home, about 6 minutes). CoCalc's
// RunPod image is chosen to have them, and its contents are recorded in
// runpod-image.json. Building Reflect checks that record against the pins of
// the Reflect being built, so a change on either side that breaks the match
// fails here rather than as slow kernel setups.
//
//   node check-reflect-pins.cjs <reflect.mjs> <runpod-image.json>

const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

/** Problems with the image for these pins (empty: the image matches). */
function imageMismatches(pins, image) {
  const have = image.packages ?? {};
  const problems = [];
  const wanted = { ...pins.jupyter, ...pins["pytorch-cu128"] };
  for (const [name, version] of Object.entries(wanted)) {
    // NumPy needn't match: when it differs (RunPod's image has 2.1.2),
    // Reflect installs just its pinned NumPy into the environment (seconds)
    if (name === "numpy") continue;
    const actual =
      name === "torch" ? `${have.torch ?? ""}`.split("+")[0] : have[name];
    if (actual !== version) {
      problems.push(
        `${name}: Reflect pins ${version}, the image has ${actual || "none"}`,
      );
    }
  }
  return problems;
}

function reflectPins(reflect) {
  return JSON.parse(
    execFileSync(process.execPath, [reflect, "jupyter", "pins", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

function main([reflect, imageFile]) {
  const image = JSON.parse(readFileSync(imageFile, "utf8"));
  let pins;
  try {
    pins = reflectPins(reflect);
  } catch (err) {
    if (/unknown command/i.test(`${err.stderr ?? err}`)) {
      // TODO(reflect pin bump): Reflect before sagemathinc/reflect-sync#24
      // doesn't report its pins; make this an error once the pin includes it
      console.warn(
        "check-reflect-pins: this Reflect doesn't report its environment pins; not checked",
      );
      return;
    }
    throw err;
  }
  const problems = imageMismatches(pins, image);
  if (problems.length) {
    console.error(
      `The RunPod image (${image.image}) no longer has exactly the packages Reflect pins, so every new kernel setup on RunPod would take minutes instead of seconds:\n  ${problems.join("\n  ")}\nUpdate RUNPOD_MANAGED_VM_IMAGE and runpod-image.json together (src/scripts/compute/runpod-image-record.py), or Reflect's pins.`,
    );
    process.exit(1);
  }
  console.log("check-reflect-pins: the RunPod image matches Reflect's pins");
}

module.exports = { imageMismatches };
if (require.main === module) main(process.argv.slice(2));

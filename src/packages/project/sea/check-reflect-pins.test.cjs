const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { imageMismatches } = require("./check-reflect-pins.cjs");

const PINS = {
  jupyter: { ipykernel: "6.30.1", ipywidgets: "8.1.7" },
  "pytorch-cu128": { numpy: "2.2.6", torch: "2.8.0", cuda: "12.8" },
};
const IMAGE = path.join(
  __dirname,
  "../../server/compute/providers/runpod-image.json",
);

test("the recorded RunPod image has exactly Reflect's current pins", () => {
  const image = JSON.parse(readFileSync(IMAGE, "utf8"));
  assert.deepEqual(imageMismatches(PINS, image), []);
  assert.match(image.image, /@sha256:[0-9a-f]{64}$/);
});

test("(control) a drift on either side is reported, NumPy aside", () => {
  const image = {
    packages: {
      ipykernel: "6.31.0",
      ipywidgets: "8.1.7",
      numpy: "1.26.4",
      torch: "2.8.0+cu126",
      cuda: "12.6",
    },
  };
  assert.deepEqual(imageMismatches(PINS, image), [
    "ipykernel: Reflect pins 6.30.1, the image has 6.31.0",
    "cuda: Reflect pins 12.8, the image has 12.6",
  ]);
  assert.deepEqual(
    imageMismatches(
      { ...PINS, "pytorch-cu128": { ...PINS["pytorch-cu128"], torch: "2.9.0" } },
      { packages: { ipykernel: "6.30.1", ipywidgets: "8.1.7", torch: "2.8.0+cu128", cuda: "12.8" } },
    ),
    ["torch: Reflect pins 2.9.0, the image has 2.8.0"],
  );
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The notice when CoCalc ends a VM (stop first, never delete first): why,
// what is kept and billed, and how to use it again.

import { systemStopText } from "./compute-resource";

it("a requested stop says it is stopping; only a completed one says stopped", () => {
  expect(
    systemStopText({ reason: "lease_expired", phase: "requested" }),
  ).toContain("so CoCalc is stopping it.");
  expect(
    systemStopText({ reason: "lease_expired", phase: "completed" }),
  ).toContain("so CoCalc stopped it.");
});

it("mentions the cloud drive only for a cloud-drive VM, and never claims a save that may not have happened", () => {
  expect(
    systemStopText({
      reason: "lease_expired",
      phase: "requested",
      cloud_home: true,
    }),
  ).toContain("CoCalc is stopping it, saving its cloud drive first.");
  expect(
    systemStopText({
      reason: "lease_expired",
      phase: "completed",
      cloud_home: true,
    }),
  ).toContain("CoCalc stopped it; its cloud drive keeps its last save.");
  for (const phase of ["requested", "completed"] as const) {
    const disk = systemStopText({ reason: "lease_expired", phase });
    expect(disk).not.toContain("cloud drive");
    expect(disk).not.toContain("final save");
  }
});

it.each(["lease_expired", "billing_unpaid"] as const)(
  "%s: says storage is still billed until the VM is deleted",
  (reason) => {
    expect(systemStopText({ reason })).toContain(
      "its storage is still billed until you delete the VM.",
    );
  },
);

it("course funding ended: both routes, the instructor's renewal or your own payment", () => {
  const text = systemStopText({ reason: "course_funding_ended" });
  expect(text).toContain("ask your instructor to renew the course funding");
  expect(text).toContain("switch it to your own payment");
});

it("(control) any other notice gets no system-stop text", () => {
  expect(systemStopText({ reason: "spot_price_above_max" })).toBe("");
  expect(systemStopText({})).toBe("");
});

it.each([
  "course_funding_ended",
  "lease_expired",
  "billing_unpaid",
  "lease_expired_stop_failed",
] as const)(
  "%s: the payer's copy has its own text, about a student's VM",
  (reason) => {
    const student = systemStopText({ reason, phase: "completed" });
    const payer = systemStopText({
      reason,
      phase: "completed",
      audience: "payer",
    });
    expect(payer).toContain("A VM your course pays for (owned by a student)");
    expect(payer).not.toBe(student);
    expect(payer).not.toContain("ask your instructor");
    expect(payer).not.toContain("until you delete the VM");
  },
);

it("a stop CoCalc gave up on: says so, and that it may still run and be billed", () => {
  const text = systemStopText({ reason: "lease_expired_stop_failed" });
  expect(text).toContain("CoCalc could not stop it; we're looking into it");
  expect(text).toContain("its compute is billed while it runs");
  expect(text).not.toContain("CoCalc is stopping it");
});

it("the payer's copy of a stop CoCalc gave up on says the course funding may still be billed", () => {
  expect(
    systemStopText({
      reason: "lease_expired_stop_failed",
      audience: "payer",
    }),
  ).toContain("billed to the course funding until it is stopped");
});

it("a course VM's deadline passed: the student is told to ask the instructor or support (they can't change it)", () => {
  const text = systemStopText({ reason: "lease_expired", course: true });
  expect(text).toContain(
    "ask your instructor (who pays for the course) or CoCalc support",
  );
  expect(text).not.toContain("extend or remove the deadline");
});

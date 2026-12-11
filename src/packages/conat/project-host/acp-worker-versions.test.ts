/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  acpWorkerDrainingNote,
  classifyAcpWorkerVersions,
  describeAcpWorkerVersions,
} from "./acp-worker-versions";

const NEW = "20991231T000000Z-newbuild0001";
const OLD1 = "20991230T000000Z-oldbuild0001";
const OLD2 = "20991229T000000Z-oldbuild0002";

describe("classifyAcpWorkerVersions", () => {
  test("only the new version is running: done", () => {
    const c = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [NEW],
    });
    expect(c).toEqual({
      state: "ok",
      done: true,
      desired_version: NEW,
      running_versions: [NEW],
      other_versions: [],
    });
    expect(acpWorkerDrainingNote(c)).toBeUndefined();
    expect(describeAcpWorkerVersions(c)).toBe(`done: ${NEW} is running`);
  });

  test("new plus one old draining worker: done, draining reported", () => {
    const c = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [OLD1, NEW],
    });
    expect(c.state).toBe("draining");
    expect(c.done).toBe(true);
    expect(c.other_versions).toEqual([OLD1]);
    expect(acpWorkerDrainingNote(c)).toBe(
      `draining or other: ${OLD1} (by design; old acp-workers exit when their active work finishes)`,
    );
    expect(describeAcpWorkerVersions(c)).toMatch(/^done: /);
  });

  test("new plus two old draining workers: still done", () => {
    const c = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [NEW, OLD1, OLD2, OLD1],
    });
    expect(c.state).toBe("draining");
    expect(c.done).toBe(true);
    expect(c.other_versions).toEqual([OLD1, OLD2]);
    expect(acpWorkerDrainingNote(c)).toContain(`${OLD1}, ${OLD2}`);
  });

  test("only an old version is running: not done", () => {
    const c = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [OLD1],
    });
    expect(c.state).toBe("missing");
    expect(c.done).toBe(false);
    expect(c.other_versions).toEqual([OLD1]);
    expect(acpWorkerDrainingNote(c)).toBeUndefined();
    expect(describeAcpWorkerVersions(c)).toBe(
      `replacement not running yet: desired ${NEW}, running ${OLD1}`,
    );
  });

  test("no worker is running: not done", () => {
    for (const running_versions of [[], undefined, null, ["", "  "]]) {
      const c = classifyAcpWorkerVersions({
        desired_version: NEW,
        running_versions,
      });
      expect(c.state).toBe("none");
      expect(c.done).toBe(false);
      expect(describeAcpWorkerVersions(c)).toBe("no acp-worker is running");
    }
  });

  test("only drain_then_replace lets older workers linger", () => {
    const drain = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [NEW, OLD1],
      rollout_policy: "drain_then_replace",
    });
    expect(drain.state).toBe("draining");
    expect(drain.done).toBe(true);
    const restart = classifyAcpWorkerVersions({
      desired_version: NEW,
      running_versions: [NEW, OLD1],
      rollout_policy: "restart_now",
    });
    expect(restart.state).toBe("mixed");
    expect(restart.done).toBe(false);
    expect(acpWorkerDrainingNote(restart)).toBeUndefined();
    // the policy does not matter when only the desired version runs
    expect(
      classifyAcpWorkerVersions({
        desired_version: NEW,
        running_versions: [NEW],
        rollout_policy: "restart_now",
      }).done,
    ).toBe(true);
  });

  test("an unknown desired version is not judged done", () => {
    const c = classifyAcpWorkerVersions({
      desired_version: " ",
      running_versions: [NEW],
    });
    expect(c.state).toBe("unknown");
    expect(c.done).toBe(false);
  });
});

/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  managedVmAliases,
  managedVmMarkers,
  managedVmShortId,
} from "./managed-vm-ssh-config";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "BBBBBBBB-1111-4111-8111-111111111111";

function block(id: string, alias: string) {
  const { start, end } = managedVmMarkers(id);
  return `${start}\nHost ${alias}\n  HostName vm.example.com\n${end}\n`;
}

describe("the VM behind an SSH alias", () => {
  it("is the one its managed entry is marked with", () => {
    const content = `Host mine\n  HostName x\n\n${block(A, "gpu")}\n${block(B, "cpu")}`;
    expect([...managedVmAliases(content)]).toEqual([
      ["gpu", managedVmShortId(A)],
      ["cpu", managedVmShortId(B)],
    ]);
    // an alias the user defined is not a managed VM's
    expect(managedVmAliases(content).has("mine")).toBe(false);
    expect(managedVmAliases("").size).toBe(0);
  });

  it("is unknown if an earlier block that applies to it sets HostName", () => {
    const vm = block(A, "vm-gpu");
    for (const [earlier, known] of [
      ["Host vm*\n  HostName elsewhere\n", false],
      ["Host other vm-???\n  User me\n  hostname=elsewhere\n", false],
      ["Match user me\n  HostName elsewhere\n", false],
      ["HostName elsewhere\n", false],
      // (controls) it doesn't apply, or sets something else
      ["Host vm* !vm-gpu\n  HostName elsewhere\n", true],
      ["Host gpu vm-g\n  HostName elsewhere\n", true],
      ["Host *\n  ServerAliveInterval 5\nMatch all\n  User me\n", true],
    ] as const) {
      expect([earlier, managedVmAliases(earlier + vm).get("vm-gpu")]).toEqual([
        earlier,
        known ? managedVmShortId(A) : null,
      ]);
      // SSH uses the first HostName: a later one changes nothing
      expect(managedVmAliases(vm + earlier).get("vm-gpu")).toBe(
        managedVmShortId(A),
      );
    }
  });

  it("is unknown if the alias is defined more than once", () => {
    for (const extra of [block(B, "gpu"), "Host other GPU # mine\n"]) {
      expect(managedVmAliases(extra + block(A, "gpu")).get("gpu")).toBeNull();
    }
  });
});

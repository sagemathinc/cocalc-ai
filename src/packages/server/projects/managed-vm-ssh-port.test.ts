/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { assertManagedVmSshPortWritten } from "./managed-vm-ssh-config";

describe("a project's SSH entry for a VM on a mapped port", () => {
  it("asks for a project restart when the project could not write the port", () => {
    // a project started before SSH entries had ports returns no port
    expect(() =>
      assertManagedVmSshPortWritten({ enabled: true, port: 31022 }, {}),
    ).toThrow("restart the project");
  });

  it("(controls) is fine when the port was written, or none is needed", () => {
    for (const [opts, result] of [
      [{ enabled: true, port: 31022 }, { port: 31022 }],
      [{ enabled: true, port: 22 }, {}],
      [{ enabled: true }, {}],
      // removing the entry, or writing a stopped VM's entry, needs no port
      [{ enabled: false, port: 31022 }, {}],
      [{ enabled: true, stopped: true, port: 31022 }, {}],
    ] as const) {
      expect(() => assertManagedVmSshPortWritten(opts, result)).not.toThrow();
    }
  });
});

describe("a project's SSH entry for a VM with a temporary /home", () => {
  it("asks for a project restart when the project could not pin keys per instance", () => {
    // an older project would pin the first instance's key, then refuse the
    // VM as a changed host at its next start
    expect(() =>
      assertManagedVmSshPortWritten(
        { enabled: true, host_key_generation: 4 },
        {},
      ),
    ).toThrow("restart the project");
    // (controls) written, or not needed
    expect(() =>
      assertManagedVmSshPortWritten(
        { enabled: true, host_key_generation: 4 },
        { host_key_generation: 4 },
      ),
    ).not.toThrow();
    expect(() =>
      assertManagedVmSshPortWritten(
        { enabled: true, stopped: true, host_key_generation: 4 },
        {},
      ),
    ).not.toThrow();
  });
});

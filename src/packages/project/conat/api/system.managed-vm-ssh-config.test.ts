/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncManagedVmSshConfig, updateManagedVmSshConfig } from "./system";

const vmId = "12345678-aaaa-bbbb-cccc-0123456789ab";

describe("managed VM SSH config", () => {
  it("adds an exact, stable v2 block without changing existing config", () => {
    const original = `Host personal
  HostName personal.example.com
  User alice
`;
    const result = updateManagedVmSshConfig({
      content: original,
      vm_id: vmId,
      vm_name: "build-machine",
      hostname: "vm-0123456789abcdef0123456789abcdef.example.com",
      enabled: true,
    });

    expect(result.alias).toBe("build-machine");
    expect(result.content).toContain(original.trim());
    expect(result.content).toContain("# >>> cocalc managed vm 12345678 >>>");
    expect(result.content).toContain("Host build-machine");
    expect(result.content).toContain("  User user");
    expect(result.content).toContain("  BatchMode yes");
    expect(result.content).toContain("# <<< cocalc managed vm 12345678 <<<");
  });

  it("makes ssh to a stopped VM report the stop, not use its old address", () => {
    const stopped = updateManagedVmSshConfig({
      content: "",
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-0123.example.com",
      enabled: true,
      stopped: true,
    });
    expect(stopped.content).toContain(
      "  ProxyCommand sh -c 'echo \"cocalc: this VM is not running (stopped, or still starting); start it in CoCalc and wait until it is running, then try again.\" >&2; exit 255'",
    );
    // started again: no ProxyCommand
    const started = updateManagedVmSshConfig({
      content: stopped.content,
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-0123.example.com",
      enabled: true,
    });
    expect(started.content).not.toContain("ProxyCommand");
    expect(started.content).toContain("  HostName vm-0123.example.com");
  });

  it("updates one managed block idempotently and preserves other blocks", () => {
    const first = updateManagedVmSshConfig({
      content: "Host personal\n  HostName personal.example.com\n",
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-old.example.com",
      enabled: true,
    });
    const second = updateManagedVmSshConfig({
      content: `${first.content}\n# unrelated tail\n`,
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-new.example.com",
      enabled: true,
    });
    const third = updateManagedVmSshConfig({
      content: second.content,
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-new.example.com",
      enabled: true,
    });

    expect(second.content).not.toContain("vm-old.example.com");
    expect(second.content).toContain("vm-new.example.com");
    expect(second.content).toContain("# unrelated tail");
    expect(
      second.content.match(/# >>> cocalc managed vm 12345678 >>>/g),
    ).toHaveLength(1);
    expect(third).toEqual(second);
  });

  it("removes only the matching managed block", () => {
    const enabled = updateManagedVmSshConfig({
      content: "Include .cocalc/config\n",
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-build.example.com",
      enabled: true,
    });
    const disabled = updateManagedVmSshConfig({
      content: `${enabled.content}Host another\n  HostName another.example.com\n`,
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-build.example.com",
      enabled: false,
    });

    expect(disabled.content).toBe(
      "Include .cocalc/config\n\nHost another\n  HostName another.example.com\n",
    );
  });

  it("replaces the old suffixed alias using the stable VM markers", () => {
    const result = updateManagedVmSshConfig({
      content: `# >>> cocalc managed vm 12345678 >>>
Host vm-build-12345678
  HostName vm-old.example.com
# <<< cocalc managed vm 12345678 <<<
`,
      vm_id: vmId,
      vm_name: "build",
      hostname: "vm-new.example.com",
      enabled: true,
    });

    expect(result.alias).toBe("build");
    expect(result.content).toContain("Host build\n");
    expect(result.content).not.toContain("Host vm-build-12345678");
  });

  it("rejects an ambiguous exact alias already owned by the project", () => {
    expect(() =>
      updateManagedVmSshConfig({
        content: "Host build other\n  HostName personal.example.com\n",
        vm_id: vmId,
        vm_name: "build",
        hostname: "vm-build.example.com",
        enabled: true,
      }),
    ).toThrow("SSH config already defines Host 'build'");
  });
});

describe("writing a managed VM's entry", () => {
  // (the project runs in its home directory)
  const cwd = process.cwd();
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "vm-ssh-config-"));
    process.chdir(home);
  });
  afterEach(async () => {
    process.chdir(cwd);
    await rm(home, { recursive: true, force: true });
  });

  it("answers whether the entry says that the VM is stopped", async () => {
    const sync = async (opts: { enabled: boolean; stopped?: boolean }) =>
      await syncManagedVmSshConfig({
        vm_id: vmId,
        vm_name: "build",
        hostname: "vm.example.com",
        ...opts,
      });
    const config = async () =>
      await readFile(join(home, ".ssh", "config"), "utf8");
    const alias = "build";
    expect(await sync({ enabled: true })).toEqual({
      alias,
      changed: true,
      stopped: false,
    });
    for (const changed of [true, false]) {
      expect(await sync({ enabled: true, stopped: true })).toEqual({
        alias,
        changed,
        stopped: true,
      });
      expect(await config()).toContain("this VM is not running");
    }
    // removed: there is no entry to say so
    expect(await sync({ enabled: false, stopped: true })).toEqual({
      alias,
      changed: true,
      stopped: false,
    });
    expect(await config()).not.toContain("build");
  });
});

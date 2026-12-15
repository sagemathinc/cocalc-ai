/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { updateManagedVmSshConfig } from "./system";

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
    // known_hosts keys on the VM, not its address, which changes on every
    // start where a stop deletes the server
    expect(result.content).toContain(
      "  HostKeyAlias cocalc-managed-vm-12345678",
    );
    expect(result.content).toContain("# <<< cocalc managed vm 12345678 <<<");
  });

  it("pins each instance's host key separately for a VM whose identity is lost at every stop", () => {
    const config = (host_key_generation?: number) =>
      updateManagedVmSshConfig({
        content: "",
        vm_id: vmId,
        vm_name: "scratch",
        hostname: "62.169.158.57",
        enabled: true,
        host_key_generation,
      }).content;
    // a temporary /home: every start is a new host key, trusted on first
    // use under its own alias instead of refused as a changed key
    expect(config(7)).toContain("  HostKeyAlias cocalc-managed-vm-12345678-g7");
    expect(config(8)).toContain("  HostKeyAlias cocalc-managed-vm-12345678-g8");
    // (control) a VM with a persistent identity keeps one alias
    expect(config()).toContain("  HostKeyAlias cocalc-managed-vm-12345678\n");
    // (control) a malformed generation is ignored, not written
    expect(config(-1 as any)).toContain(
      "  HostKeyAlias cocalc-managed-vm-12345678\n",
    );
  });

  it("accepts the VM's IP address as its host name", () => {
    const result = updateManagedVmSshConfig({
      content: "",
      vm_id: vmId,
      vm_name: "build",
      hostname: "62.169.158.57",
      enabled: true,
    });
    expect(result.content).toContain("  HostName 62.169.158.57");
  });

  it("adds the VM's SSH port when its provider maps port 22 elsewhere", () => {
    const vm_id = "0123456789abcdef0123456789abcdef";
    const withPort = updateManagedVmSshConfig({
      content: "",
      vm_id,
      vm_name: "gpu-pod",
      hostname: "203.0.113.7",
      enabled: true,
      port: 31022,
    }).content;
    expect(withPort).toContain("  HostName 203.0.113.7\n  Port 31022\n");
    // (controls) port 22 or none: no Port line, as before
    for (const port of [22, undefined]) {
      expect(
        updateManagedVmSshConfig({
          content: "",
          vm_id,
          vm_name: "gpu-pod",
          hostname: "203.0.113.7",
          enabled: true,
          port,
        }).content,
      ).not.toContain("Port ");
    }
    // a new start (new port) replaces the block, never adds a second one
    const next = updateManagedVmSshConfig({
      content: withPort,
      vm_id,
      vm_name: "gpu-pod",
      hostname: "198.51.100.4",
      enabled: true,
      port: 40500,
    }).content;
    expect(next.match(/Port /g)).toHaveLength(1);
    expect(next).toContain("  Port 40500\n");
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
    // started again: the address, no ProxyCommand
    const started = updateManagedVmSshConfig({
      content: stopped.content,
      vm_id: vmId,
      vm_name: "build",
      hostname: "62.169.158.57",
      enabled: true,
    });
    expect(started.content).not.toContain("ProxyCommand");
    expect(started.content).toContain("  HostName 62.169.158.57");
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

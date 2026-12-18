/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// SSH key handling for providers with sshKeySync "ssh" (Nebius, Hyperstack):
// the bootstrap records the authoritative key list in
// /var/lib/cocalc-managed-vm/authorized_keys and installs it for the user at
// every boot, and the worker replaces that list over SSH. Shared so each such
// provider behaves the same.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { managedVmSshHostIdentityScript } from "../ssh-host-identity";
import {
  providerComputeSshHost,
  providerComputeSshPort,
  sshPortArgs,
} from "../provider";
import type { ComputeVmRow } from "../types";

const execFileAsync = promisify(execFile);

export function managedVmSshKeySyncArgs(opts: {
  privateKeyPath: string;
  host: string;
  encoded: string;
  /** the VM's SSH port, if not 22 */
  port?: number;
}): string[] {
  // OpenSSH concatenates every argument after the host into one remote shell
  // command. Keep the script in exactly one argument so substitutions and
  // redirects happen in that shell instead of being split around `bash -lc`.
  const command =
    `tmp=$(mktemp) && printf %s ${opts.encoded} | base64 -d > "$tmp"` +
    ` && sudo install -d -m 0755 /var/lib/cocalc-managed-vm` +
    ` && sudo install -m 0600 "$tmp" /var/lib/cocalc-managed-vm/authorized_keys` +
    // VMs without a home volume read keys only from here (root-owned,
    // outside /home); harmless elsewhere
    ` && sudo install -d -m 0755 -o root -g root /etc/ssh/authorized_keys.d` +
    ` && sudo install -m 0644 -o root -g root "$tmp" /etc/ssh/authorized_keys.d/user` +
    ` && install -d -m 0700 ~/.ssh` +
    ` && install -m 0600 "$tmp" ~/.ssh/authorized_keys` +
    ` && rm -f "$tmp"`;
  return [
    "-i",
    opts.privateKeyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=/dev/null",
    ...sshPortArgs(opts.port),
    // "--" ends the options: the destination can never be read as one.
    "--",
    `user@${opts.host}`,
    command,
  ];
}

/** Bootstrap lines that record the authoritative key list and install it for
 * the user at every boot. */
export function managedVmSshKeysBootstrapScript(encodedKeys: string): string {
  return `install -d -m 0755 /var/lib/cocalc-managed-vm
printf '%s' '${encodedKeys}' | base64 -d >/var/lib/cocalc-managed-vm/authorized_keys
chmod 0600 /var/lib/cocalc-managed-vm/authorized_keys
cat >/usr/local/sbin/cocalc-restore-managed-ssh-keys <<'EOF'
#!/bin/bash
set -euo pipefail
test -f /var/lib/cocalc-managed-vm/authorized_keys || exit 0
install -d -m 0700 -o user -g user /home/user/.ssh
install -m 0600 -o user -g user /var/lib/cocalc-managed-vm/authorized_keys /home/user/.ssh/authorized_keys
EOF
chmod 0755 /usr/local/sbin/cocalc-restore-managed-ssh-keys
cat >/etc/systemd/system/cocalc-restore-managed-ssh-keys.service <<'EOF'
[Unit]
Description=Restore CoCalc managed SSH keys
After=local-fs.target
Before=ssh.service sshd.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/cocalc-restore-managed-ssh-keys

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable cocalc-restore-managed-ssh-keys.service
/usr/local/sbin/cocalc-restore-managed-ssh-keys
`;
}

/** Bootstrap lines that keep the SSH host identity and reload sshd. */
export function managedVmSshHostIdentityBootstrapScript(): string {
  return `${managedVmSshHostIdentityScript()}
/usr/sbin/sshd -t
if systemctl is-active --quiet ssh.service; then
  systemctl reload ssh.service
elif systemctl is-active --quiet sshd.service; then
  systemctl reload sshd.service
fi
`;
}

/** Replace the VM's managed key list over SSH (the controller's own key is
 * always included, so it keeps access). */
export async function syncManagedVmSshKeys(
  vm: ComputeVmRow,
  controller: { publicKey: string; privateKeyPath: string },
): Promise<void> {
  const host = providerComputeSshHost(vm);
  if (!host) throw new Error("managed compute VM has no SSH address");
  const keys = Array.from(
    new Set([
      vm.ssh_public_key,
      ...(vm.metadata?.ssh_public_keys ?? []),
      ...(vm.metadata?.project_ssh_public_keys ?? []),
      controller.publicKey,
    ]),
  )
    .map((key) => `${key ?? ""}`.trim())
    .filter(Boolean)
    .join("\n");
  const encoded = Buffer.from(`${keys}\n`).toString("base64");
  await execFileAsync(
    "ssh",
    managedVmSshKeySyncArgs({
      privateKeyPath: controller.privateKeyPath,
      host,
      encoded,
      port: providerComputeSshPort(vm),
    }),
    { timeout: 30_000 },
  );
}

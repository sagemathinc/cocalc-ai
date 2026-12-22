/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The bootstrap of a managed VM that is a container (capabilities
// containerInstance, e.g. a RunPod pod): it is the container's entrypoint,
// runs as root on every start of a new container, and ends by running sshd
// in the foreground, so the container lives as long as sshd does. There is
// no systemd and no cloud-init.
//
// /home is a network filesystem the provider mounts ("provider-mount"). On
// RunPod (MooseFS, checked live Dec 2026) root may not chown on it and file
// modes are not enforced, while files a user creates are owned by that
// user. So /home/user is created as the user, nothing depends on modes
// there, and sshd runs with StrictModes off (its checks would reject any
// authorized_keys on such a filesystem). The container has no other local
// users, so the modes protect nothing.
//
// It carries public SSH keys and, for a cloud /home pod, the pod's own SSH
// host private key, generated and pinned by the hub (vm-host-key.ts). A
// pod's entrypoint is metadata readable with the hub's RunPod account and,
// in the pod, its command line: acceptable for a host key (RunPod runs the
// server, and the VM's users have root on it), never for anything else.

/** Shell-safe: base64 has no quotes. */
function assertBase64(value: string): string {
  if (!/^[A-Za-z0-9+/=]*$/.test(value)) {
    throw new Error("the managed SSH key list must be base64");
  }
  return value;
}

export function managedContainerVmBootstrapScript(opts: {
  encodedKeys: string;
  bootstrapRevision: number | string;
  /** false: no /home volume; /home is the container's own disk, erased at
   * every stop (a temporary /home, chosen when the VM was created) */
  homeVolume?: boolean;
  /** the pod's hub-generated SSH host private key (OpenSSH format): only
   * with no /home volume, where each container gets a new identity */
  hostKey?: string;
}): string {
  const encodedKeys = assertBase64(opts.encodedKeys);
  if (opts.hostKey && opts.homeVolume !== false) {
    throw new Error("a hub host key is only for a pod without a /home volume");
  }
  if (
    opts.hostKey &&
    !/^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END OPENSSH PRIVATE KEY-----\n?$/.test(
      opts.hostKey,
    )
  ) {
    throw new Error("unexpected SSH host private key");
  }
  const encodedHostKey = opts.hostKey
    ? Buffer.from(opts.hostKey, "utf8").toString("base64")
    : undefined;
  const revision = `${opts.bootstrapRevision}`;
  if (!/^[A-Za-z0-9._:-]+$/.test(revision)) {
    throw new Error("unexpected bootstrap revision");
  }
  return `set -euo pipefail
install -d -m 0755 /var/log/cocalc-managed-vm
exec > >(tee -a /var/log/cocalc-managed-vm/bootstrap.log) 2>&1
echo "cocalc managed VM bootstrap $(date -u +%FT%TZ)"
export DEBIAN_FRONTEND=noninteractive

# the user: uid 1001, passwordless sudo; the image's own ubuntu user goes
getent group user >/dev/null || groupadd --gid 1001 user
if ! id user >/dev/null 2>&1; then
  useradd --uid 1001 --gid user --no-create-home --home-dir /home/user --shell /bin/bash user
fi
test "$(id -u user)" = 1001
test "$(id -gn user)" = user
if id ubuntu >/dev/null 2>&1; then
  userdel ubuntu
fi
! id ubuntu >/dev/null 2>&1
if ! command -v sudo >/dev/null || ! test -x /usr/sbin/sshd; then
  apt-get update -qq
  apt-get install -y -qq sudo openssh-server >/dev/null
fi
usermod -aG sudo user
printf 'user ALL=(ALL) NOPASSWD:ALL\\n' >/etc/sudoers.d/cocalc-user
chmod 0440 /etc/sudoers.d/cocalc-user

${
  opts.homeVolume === false
    ? `# /home: temporary (no volume), the container's own disk
install -d -m 0755 /home
`
    : `# /home: the provider's network volume, mounted before the container starts
for _ in $(seq 1 60); do
  mountpoint -q /home && break
  sleep 1
done
mountpoint -q /home
`
}if ! test -d /home/user; then
  runuser -u user -- mkdir /home/user 2>/dev/null || {
    mkdir /home/user
    chown user:user /home/user || true
  }
fi
if ! test -e /home/user/.bashrc; then
  runuser -u user -- cp -r --no-preserve=ownership /etc/skel/. /home/user/ || true
fi

# the authoritative key list (replaced, never merged: /home outlives every
# container, and a merge would keep a revoked key)
install -d -m 0755 /var/lib/cocalc-managed-vm
printf %s '${encodedKeys}' | base64 -d >/var/lib/cocalc-managed-vm/authorized_keys
chmod 0600 /var/lib/cocalc-managed-vm/authorized_keys
runuser -u user -- mkdir -p /home/user/.ssh
runuser -u user -- tee /home/user/.ssh/authorized_keys </var/lib/cocalc-managed-vm/authorized_keys >/dev/null
runuser -u user -- chmod 0700 /home/user/.ssh 2>/dev/null || true
runuser -u user -- chmod 0600 /home/user/.ssh/authorized_keys 2>/dev/null || true
${
  opts.homeVolume === false
    ? `# sshd reads the keys ONLY from here (AuthorizedKeysFile below): root-owned,
# outside /home, so a ~/.ssh/authorized_keys restored with a cloud /home is
# never consulted (it could hold a key revoked since). The worker rewrites
# this file from the hub's records on every start.
install -d -m 0755 -o root -g root /etc/ssh/authorized_keys.d
install -m 0644 -o root -g root /var/lib/cocalc-managed-vm/authorized_keys /etc/ssh/authorized_keys.d/user
`
    : ""
}
${
  opts.homeVolume === false
    ? `# the SSH host identity: new for every container. /home starts empty
# (temporary) or is restored from the cloud (cloud /home), so keeping the
# private keys there would erase them (temporary) or copy them into the
# saved /home and onto the next instance (cloud /home). Each instance's
# key is pinned under its own alias instead.
rm -f /etc/ssh/ssh_host_*
${
  encodedHostKey
    ? `# the key the hub generated and pinned before creating this pod (root
# only, never under /home); the only host key sshd offers
(umask 077; printf %s '${encodedHostKey}' | base64 -d >/etc/ssh/ssh_host_ed25519_key)
chown root:root /etc/ssh/ssh_host_ed25519_key
chmod 0600 /etc/ssh/ssh_host_ed25519_key
ssh-keygen -y -f /etc/ssh/ssh_host_ed25519_key >/etc/ssh/ssh_host_ed25519_key.pub
install -d -m 0755 /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/00-cocalc-host-key.conf <<'EOF'
HostKey /etc/ssh/ssh_host_ed25519_key
EOF`
    : "ssh-keygen -A"
}
`
    : `# the SSH host identity lives on /home, so it survives every stop (a new
# container each time) and a project's pinned host key stays valid
saved=/home/user/.cocalc-managed-vm/ssh-host-keys
rm -f /etc/ssh/ssh_host_*
restored=no
if compgen -G "$saved/ssh_host_*_key" >/dev/null; then
  # each key is checked from a 0600 copy on the local disk: ssh-keygen
  # refuses a key file others can read, and the volume reports
  # every file as 0666 (seen live: the identity was lost on every start)
  tmpkey=$(mktemp)
  for key in "$saved"/ssh_host_*_key; do
    install -m 0600 "$key" "$tmpkey"
    if ssh-keygen -y -f "$tmpkey" >/dev/null 2>&1; then
      install -m 0600 "$tmpkey" "/etc/ssh/$(basename "$key")"
      ssh-keygen -y -f "$tmpkey" >"/etc/ssh/$(basename "$key").pub"
      restored=yes
    fi
  done
  rm -f "$tmpkey"
fi
if test "$restored" = no; then
  rm -f /etc/ssh/ssh_host_*
  ssh-keygen -A
  runuser -u user -- mkdir -p "$saved"
  for key in /etc/ssh/ssh_host_*_key; do
    runuser -u user -- tee "$saved/$(basename "$key")" <"$key" >/dev/null
    runuser -u user -- chmod 0600 "$saved/$(basename "$key")" 2>/dev/null || true
  done
fi

`
}
# sshd: keys only, no root, only the user. /home is a network filesystem:
# package caches go to the container's local disk (fast, and they need no
# persistence; uv's cache alone filled a 10 GB /home during a PyTorch
# install), and Jupyter is told that files there can't be made private
# (it refuses to start a kernel otherwise; the volume ignores modes, and
# the container has no other users).
install -d -m 0755 /etc/ssh/sshd_config.d /run/sshd
install -d -m 0755 -o user -g user /var/cache/cocalc-user
cat >/etc/ssh/sshd_config.d/00-cocalc-managed-vm.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers user
StrictModes no
${opts.homeVolume === false ? "AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u\n" : ""}SetEnv UV_CACHE_DIR=/var/cache/cocalc-user/uv PIP_CACHE_DIR=/var/cache/cocalc-user/pip JUPYTER_ALLOW_INSECURE_WRITES=1
EOF
/usr/sbin/sshd -t

# the container's GPU and CUDA environment, for SSH logins
env | grep -E '^(PATH|LD_LIBRARY_PATH|CUDA_[A-Z_]*|NVIDIA_[A-Z_]*|NV_[A-Z_]*)=' \\
  | sed -e "s/'/'\\\\\\\\''/g" -e "s/=\\(.*\\)/='\\1'/" -e 's/^/export /' \\
  >/etc/profile.d/00-cocalc-container-env.sh || true

install -d -m 0755 /run/cocalc-managed-vm
printf '%s\\n' '${revision}' >/var/lib/cocalc-managed-vm/bootstrap-ready
cp /var/lib/cocalc-managed-vm/bootstrap-ready /run/cocalc-managed-vm/bootstrap-ready
echo "cocalc managed VM bootstrap done; starting sshd"
exec /usr/sbin/sshd -D -e
`;
}

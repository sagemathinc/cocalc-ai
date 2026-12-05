/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The options podman create and run take before the image, at the version the
container runtime bundle ships (PODMAN_VERSION in build-runtime-bundle.sh): the
"Options:" of `podman create --help` and `podman run --help`, plus the root
command's persistent flags (`podman --help`), which Cobra also accepts after
the verb. --runtime is one of those. Run and create don't intersperse: the
first operand is the image, and everything after it is the container's
command, which Podman never reads as its own options.

A test fails when the bundle's Podman version changes, so the tables are
redone from that version's help output.
*/

export const PODMAN_OPTIONS_VERSION = "5.8.6";

// root persistent flags (cmd/podman/root.go)
export const PODMAN_ROOT_VALUE_OPTIONS: readonly string[] = [
  "--cdi-spec-dir",
  "--cgroup-manager",
  "--config",
  "--conmon",
  "--connection",
  "--events-backend",
  "--hooks-dir",
  "--identity",
  "--imagestore",
  "--log-level",
  "--module",
  "--network-cmd-path",
  "--network-config-dir",
  "--out",
  "--root",
  "--runroot",
  "--runtime",
  "--runtime-flag",
  "--ssh",
  "--storage-driver",
  "--storage-opt",
  "--tls-ca",
  "--tls-cert",
  "--tls-key",
  "--tmpdir",
  "--url",
  "--volumepath",
];
export const PODMAN_ROOT_BOOLEAN_OPTIONS: readonly string[] = [
  "--remote",
  "--syslog",
  "--transient-store",
];

const CREATE_VALUE: readonly string[] = [
  "--add-host",
  "--annotation",
  "--arch",
  "--attach",
  "--authfile",
  "--blkio-weight",
  "--blkio-weight-device",
  "--cap-add",
  "--cap-drop",
  "--cert-dir",
  "--cgroup-conf",
  "--cgroup-parent",
  "--cgroupns",
  "--cgroups",
  "--chrootdirs",
  "--cidfile",
  "--conmon-pidfile",
  "--cpu-period",
  "--cpu-quota",
  "--cpu-rt-period",
  "--cpu-rt-runtime",
  "--cpu-shares",
  "--cpus",
  "--cpuset-cpus",
  "--cpuset-mems",
  "--creds",
  "--decryption-key",
  "--device",
  "--device-cgroup-rule",
  "--device-read-bps",
  "--device-read-iops",
  "--device-write-bps",
  "--device-write-iops",
  "--dns",
  "--dns-option",
  "--dns-search",
  "--entrypoint",
  "--env",
  "--env-file",
  "--env-merge",
  "--expose",
  "--gidmap",
  "--gpus",
  "--group-add",
  "--group-entry",
  "--health-cmd",
  "--health-interval",
  "--health-log-destination",
  "--health-max-log-count",
  "--health-max-log-size",
  "--health-on-failure",
  "--health-retries",
  "--health-start-period",
  "--health-startup-cmd",
  "--health-startup-interval",
  "--health-startup-retries",
  "--health-startup-success",
  "--health-startup-timeout",
  "--health-timeout",
  "--hostname",
  "--hosts-file",
  "--hostuser",
  "--image-volume",
  "--init-ctr",
  "--init-path",
  "--ip",
  "--ip6",
  "--ipc",
  "--label",
  "--label-file",
  "--log-driver",
  "--log-opt",
  "--mac-address",
  "--memory",
  "--memory-reservation",
  "--memory-swap",
  "--memory-swappiness",
  "--mount",
  "--name",
  "--network",
  "--network-alias",
  "--oom-score-adj",
  "--os",
  "--passwd-entry",
  "--personality",
  "--pid",
  "--pidfile",
  "--pids-limit",
  "--platform",
  "--pod",
  "--pod-id-file",
  "--publish",
  "--pull",
  "--rdt-class",
  "--requires",
  "--restart",
  "--retry",
  "--retry-delay",
  "--sdnotify",
  "--seccomp-policy",
  "--secret",
  "--security-opt",
  "--shm-size",
  "--shm-size-systemd",
  "--stop-signal",
  "--stop-timeout",
  "--subgidname",
  "--subuidname",
  "--sysctl",
  "--systemd",
  "--timeout",
  "--tmpfs",
  "--tz",
  "--uidmap",
  "--ulimit",
  "--umask",
  "--unsetenv",
  "--user",
  "--userns",
  "--uts",
  "--variant",
  "--volume",
  "--volumes-from",
  "--workdir",
];
const CREATE_BOOLEAN: readonly string[] = [
  "--disable-content-trust",
  "--env-host",
  "--help",
  "--http-proxy",
  "--init",
  "--interactive",
  "--no-healthcheck",
  "--no-hostname",
  "--no-hosts",
  "--oom-kill-disable",
  "--privileged",
  "--publish-all",
  "--quiet",
  "--read-only",
  "--read-only-tmpfs",
  "--replace",
  "--rm",
  "--rootfs",
  "--tls-verify",
  "--tty",
  "--unsetenv-all",
];
const RUN_VALUE: readonly string[] = [
  "--add-host",
  "--annotation",
  "--arch",
  "--attach",
  "--authfile",
  "--blkio-weight",
  "--blkio-weight-device",
  "--cap-add",
  "--cap-drop",
  "--cert-dir",
  "--cgroup-conf",
  "--cgroup-parent",
  "--cgroupns",
  "--cgroups",
  "--chrootdirs",
  "--cidfile",
  "--conmon-pidfile",
  "--cpu-period",
  "--cpu-quota",
  "--cpu-rt-period",
  "--cpu-rt-runtime",
  "--cpu-shares",
  "--cpus",
  "--cpuset-cpus",
  "--cpuset-mems",
  "--creds",
  "--decryption-key",
  "--detach-keys",
  "--device",
  "--device-cgroup-rule",
  "--device-read-bps",
  "--device-read-iops",
  "--device-write-bps",
  "--device-write-iops",
  "--dns",
  "--dns-option",
  "--dns-search",
  "--entrypoint",
  "--env",
  "--env-file",
  "--env-merge",
  "--expose",
  "--gidmap",
  "--gpus",
  "--group-add",
  "--group-entry",
  "--health-cmd",
  "--health-interval",
  "--health-log-destination",
  "--health-max-log-count",
  "--health-max-log-size",
  "--health-on-failure",
  "--health-retries",
  "--health-start-period",
  "--health-startup-cmd",
  "--health-startup-interval",
  "--health-startup-retries",
  "--health-startup-success",
  "--health-startup-timeout",
  "--health-timeout",
  "--hostname",
  "--hosts-file",
  "--hostuser",
  "--image-volume",
  "--init-path",
  "--ip",
  "--ip6",
  "--ipc",
  "--label",
  "--label-file",
  "--log-driver",
  "--log-opt",
  "--mac-address",
  "--memory",
  "--memory-reservation",
  "--memory-swap",
  "--memory-swappiness",
  "--mount",
  "--name",
  "--network",
  "--network-alias",
  "--oom-score-adj",
  "--os",
  "--passwd-entry",
  "--personality",
  "--pid",
  "--pidfile",
  "--pids-limit",
  "--platform",
  "--pod",
  "--pod-id-file",
  "--preserve-fd",
  "--preserve-fds",
  "--publish",
  "--pull",
  "--rdt-class",
  "--requires",
  "--restart",
  "--retry",
  "--retry-delay",
  "--sdnotify",
  "--seccomp-policy",
  "--secret",
  "--security-opt",
  "--shm-size",
  "--shm-size-systemd",
  "--stop-signal",
  "--stop-timeout",
  "--subgidname",
  "--subuidname",
  "--sysctl",
  "--systemd",
  "--timeout",
  "--tmpfs",
  "--tz",
  "--uidmap",
  "--ulimit",
  "--umask",
  "--unsetenv",
  "--user",
  "--userns",
  "--uts",
  "--variant",
  "--volume",
  "--volumes-from",
  "--workdir",
];
const RUN_BOOLEAN: readonly string[] = [
  "--detach",
  "--disable-content-trust",
  "--env-host",
  "--help",
  "--http-proxy",
  "--init",
  "--interactive",
  "--no-healthcheck",
  "--no-hostname",
  "--no-hosts",
  "--oom-kill-disable",
  "--passwd",
  "--privileged",
  "--publish-all",
  "--quiet",
  "--read-only",
  "--read-only-tmpfs",
  "--replace",
  "--rm",
  "--rmi",
  "--rootfs",
  "--sig-proxy",
  "--tls-verify",
  "--tty",
  "--unsetenv-all",
];

interface VerbOptions {
  longValue: ReadonlySet<string>;
  longBoolean: ReadonlySet<string>;
  shortValue: string;
  shortBoolean: string;
}

export const PODMAN_VERB_OPTIONS: Record<"create" | "run", VerbOptions> = {
  create: {
    longValue: new Set([...CREATE_VALUE, ...PODMAN_ROOT_VALUE_OPTIONS]),
    longBoolean: new Set([...CREATE_BOOLEAN, ...PODMAN_ROOT_BOOLEAN_OPTIONS]),
    shortValue: "acehlmpuvw",
    shortBoolean: "Piqt",
  },
  run: {
    longValue: new Set([...RUN_VALUE, ...PODMAN_ROOT_VALUE_OPTIONS]),
    longBoolean: new Set([...RUN_BOOLEAN, ...PODMAN_ROOT_BOOLEAN_OPTIONS]),
    shortValue: "acehlmpuvw",
    shortBoolean: "Pdiqt",
  },
};

export interface PodmanCreatePrefix {
  // index of the image operand
  image: number;
  // every option before the image, with its value (undefined: a boolean)
  options: { name: string; value?: string; index: number }[];
}

/**
 * The options of a podman create/run argv before its image, read from
 * `from` (just after the verb). Undefined when the prefix can't be read
 * exactly: an unknown option, a missing value, "--", "-", or no image.
 */
export function parsePodmanCreatePrefix(
  args: readonly string[],
  from: number,
  verb: "create" | "run",
): PodmanCreatePrefix | undefined {
  const spec = PODMAN_VERB_OPTIONS[verb];
  const options: PodmanCreatePrefix["options"] = [];
  for (let i = from; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" || arg === "-") return undefined;
    if (!arg.startsWith("-")) return { image: i, options };
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq < 0 ? arg : arg.slice(0, eq);
      if (spec.longValue.has(name)) {
        if (eq >= 0) options.push({ name, value: arg.slice(eq + 1), index: i });
        else {
          if (i + 1 >= args.length) return undefined;
          options.push({ name, value: args[i + 1], index: i });
          i += 1;
        }
      } else if (spec.longBoolean.has(name)) {
        if (eq >= 0 && !["true", "false"].includes(arg.slice(eq + 1)))
          return undefined;
        options.push({ name, index: i });
      } else {
        return undefined;
      }
      continue;
    }
    // a cluster of short options: -it, -e VALUE, -eVALUE
    const letters = arg.slice(1);
    for (let k = 0; k < letters.length; k++) {
      const c = letters[k];
      if (spec.shortBoolean.includes(c)) {
        options.push({ name: `-${c}`, index: i });
        continue;
      }
      if (!spec.shortValue.includes(c)) return undefined;
      if (k < letters.length - 1) {
        options.push({ name: `-${c}`, value: letters.slice(k + 1), index: i });
      } else {
        if (i + 1 >= args.length) return undefined;
        options.push({ name: `-${c}`, value: args[i + 1], index: i });
        i += 1;
      }
      break;
    }
  }
  return undefined;
}

#!/usr/bin/env python3
"""Python-first project-host bootstrap.

This script replaces the legacy monolithic shell bootstrap. It is stdlib-only
and driven by split bootstrap state files written by bootstrap-host.ts.

High-level responsibilities:
  1) Sanity checks (OS/arch, required tools) and logging bootstrap state.
  2) APT setup: update + install base packages with retries/timeouts.
  3) Storage: configure /mnt/cocalc (disk or loopback), helpers, and /mnt/cocalc/data.
  4) Podman storage config (rootful + rootless) and runtime dir.
  5) Project-host env file (including public IP substitution if needed).
  6) Fetch + verify bundles/tools and unpack them into cocalc-host paths.
  7) Install Node (root-owned, /opt/cocalc/node), write wrapper + helper scripts.
  8) Optional cloudflared setup, GPU setup, and autostart cron.
  9) Start project-host, enable managed security updates, mark bootstrap done.
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import grp
import hashlib
import json
import os
import posixpath
import pwd
import re
import shlex
import signal
import shutil
import ssl
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from pathlib import Path, PurePosixPath
from typing import Any, Callable

STATE_SCHEMA_VERSION = 1
HELPER_SCHEMA_VERSION = "20261120-r24"
HOST_INTRUSION_SNAPSHOT_HELPER = r'''import collections
import datetime
import hashlib
import ipaddress
import json
import os
import pathlib
import pwd
import re
import stat
import subprocess
import time

MAX_ITEMS = 500
MAX_PERSISTENCE_FILES = 500
MAX_OUTPUT_BYTES = 500 * 1024
COLLECTOR_DEADLINE = time.monotonic() + 105
PERSISTENCE_ROOTS = [
    "/etc/systemd/system",
    "/usr/local/lib/systemd/system",
    "/etc/cron.d",
    "/etc/cron.daily",
    "/etc/cron.hourly",
    "/etc/cron.weekly",
    "/etc/cron.monthly",
    "/etc/crontab",
    "/var/spool/cron/crontabs",
    "/etc/sudoers.d",
    "/etc/rc.local",
    "/etc/ld.so.preload",
    "/etc/profile",
    "/etc/profile.d",
    "/etc/modules",
    "/etc/modules-load.d",
    "/etc/modprobe.d",
    "/etc/network/if-up.d",
    "/etc/init.d",
    "/root/.ssh/authorized_keys",
    "/root/.bashrc",
    "/root/.profile",
    "/home/ubuntu/.ssh/authorized_keys",
    "/home/ubuntu/.bashrc",
    "/home/ubuntu/.profile",
    "/etc/ssh/sshd_config",
    "/etc/ssh/sshd_config.d",
]
PRIVILEGED_ROOTS = [
    path
    for path in ["/usr", "/opt", "/etc"]
    if os.path.exists(path)
]
issues = []
truncated = {}


def clean(value, limit=1000):
    text = str(value)
    text = re.sub(r"[\x00-\x1f\x7f-\x9f]", "?", text)
    return text[:limit]


def issue(section, code):
    if len(issues) >= 100:
        truncated["issues"] = True
        return
    section = clean(section, 64)
    code = clean(code, 64)
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", section):
        section = "collector"
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", code):
        code = "FAILED"
    issues.append({"section": section, "code": code})


def run(section, args, timeout=30, max_lines=MAX_ITEMS):
    remaining = COLLECTOR_DEADLINE - time.monotonic()
    if remaining <= 0:
        issue(section, "DEADLINE_EXCEEDED")
        return []
    try:
        result = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=min(timeout, max(0.1, remaining)),
            check=False,
        )
    except subprocess.TimeoutExpired:
        issue(section, "TIMEOUT")
        return []
    except Exception:
        issue(section, "EXEC_FAILED")
        return []
    if result.returncode != 0:
        issue(section, f"EXIT_{result.returncode}")
    lines = [clean(line) for line in result.stdout.splitlines() if line.strip()]
    if len(lines) > max_lines:
        truncated[section] = True
    return lines[:max_lines]


def read_text(path, limit=64 * 1024):
    try:
        with open(path, "rb") as handle:
            return handle.read(limit).decode("utf-8", "replace")
    except OSError:
        return ""


def read_link(path):
    try:
        return os.readlink(path)
    except OSError:
        return ""


def status_value(text, key):
    match = re.search(rf"^{re.escape(key)}:\s+(.+)$", text, re.MULTILINE)
    return match.group(1).strip() if match else ""


def file_record(path):
    try:
        info = os.lstat(path)
    except OSError:
        return None
    record = {
        "path": clean(path),
        "uid": info.st_uid,
        "gid": info.st_gid,
        "mode": f"{stat.S_IMODE(info.st_mode):04o}",
        "mtime": datetime.datetime.fromtimestamp(
            info.st_mtime, datetime.timezone.utc
        ).isoformat(),
        "size": info.st_size,
        "type": "symlink" if stat.S_ISLNK(info.st_mode) else "file",
    }
    if stat.S_ISLNK(info.st_mode):
        try:
            target = os.readlink(path)
            checked = os.lstat(path)
            if (
                not stat.S_ISLNK(checked.st_mode)
                or checked.st_dev != info.st_dev
                or checked.st_ino != info.st_ino
            ):
                issue("persistence", "FILE_CHANGED")
                return record
            record["link_target"] = clean(target)
        except OSError:
            issue("persistence", "READLINK_FAILED")
    if stat.S_ISREG(info.st_mode) and info.st_size <= 1024 * 1024:
        descriptor = None
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
            opened = os.fstat(descriptor)
            if not stat.S_ISREG(opened.st_mode) or (
                opened.st_dev != info.st_dev or opened.st_ino != info.st_ino
            ):
                issue("persistence", "FILE_CHANGED")
                return record
            digest = hashlib.sha256()
            with os.fdopen(descriptor, "rb") as handle:
                descriptor = None
                for chunk in iter(lambda: handle.read(128 * 1024), b""):
                    digest.update(chunk)
            record["sha256"] = digest.hexdigest()
        except OSError:
            issue("persistence", "HASH_FAILED")
        finally:
            if descriptor is not None:
                os.close(descriptor)
    return record


def collect_persistence():
    paths = set()
    limit_reached = False
    for root in PERSISTENCE_ROOTS:
        if os.path.isfile(root) or os.path.islink(root):
            paths.add(root)
            continue
        if not os.path.isdir(root):
            continue
        for current, directories, files in os.walk(root, followlinks=False):
            directories[:] = sorted(directories)
            for name in sorted(files):
                paths.add(os.path.join(current, name))
                if len(paths) >= MAX_PERSISTENCE_FILES:
                    limit_reached = True
                    break
            if limit_reached:
                break
        if limit_reached:
            break
    records = [file_record(path) for path in sorted(paths)]
    return [record for record in records if record is not None], limit_reached


def collect_accounts():
    uid_zero = []
    interactive = []
    for entry in pwd.getpwall():
        record = {
            "name": clean(entry.pw_name, 128),
            "uid": entry.pw_uid,
            "gid": entry.pw_gid,
            "home": clean(entry.pw_dir),
            "shell": clean(entry.pw_shell),
        }
        if entry.pw_uid == 0:
            uid_zero.append(record)
        if entry.pw_uid >= 1000 and entry.pw_shell not in ("/usr/sbin/nologin", "/bin/false"):
            interactive.append(record)
    return {"uid_zero": uid_zero, "interactive": interactive}


def process_cgroup(proc):
    for line in read_text(proc / "cgroup", 16384).splitlines():
        fields = line.split(":", 2)
        if len(fields) != 3 or fields[0] != "0" or fields[1]:
            continue
        path = clean(fields[2], 512)
        return re.sub(
            r"^/cocalc-backup-browsers/browser-[0-9]+$",
            "/cocalc-backup-browsers/browser-*",
            path,
        )
    return ""


def collect_processes():
    host_mnt = read_link("/proc/1/ns/mnt")
    host_user = read_link("/proc/1/ns/user")
    records = []
    scanned = 0
    for proc in pathlib.Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        scanned += 1
        status_text = read_text(proc / "status")
        uid_fields = status_value(status_text, "Uid").split()
        uid = int(uid_fields[0]) if uid_fields else -1
        same_mount_namespace = read_link(proc / "ns/mnt") == host_mnt
        same_user_namespace = read_link(proc / "ns/user") == host_user
        if uid != 0 and not (same_mount_namespace and same_user_namespace):
            continue
        exe = read_link(proc / "exe")
        if not exe:
            continue
        comm = clean(read_text(proc / "comm", 256).strip(), 64) or "[unknown]"
        capability_mask = clean(status_value(status_text, "CapEff"), 32)
        target = exe.removesuffix(" (deleted)")
        executable_uid = None
        executable_mode = None
        try:
            info = os.stat(target)
            executable_uid = info.st_uid
            executable_mode = f"{stat.S_IMODE(info.st_mode):04o}"
        except OSError:
            pass
        flags = []
        if uid == 0 and not same_mount_namespace:
            flags.append("root-with-isolated-mount-namespace")
        if uid == 0 and not same_user_namespace:
            flags.append("root-with-isolated-user-namespace")
        if exe.endswith(" (deleted)"):
            flags.append("deleted-executable")
        if exe.startswith("memfd:") or "/memfd:" in exe:
            flags.append("memfd-executable")
        if exe.startswith(("/tmp/", "/var/tmp/", "/dev/shm/")):
            flags.append("temporary-executable")
        if uid == 0 and exe.startswith(("/home/", "/mnt/cocalc/")):
            flags.append("root-from-writable-tree")
        if uid == 0 and executable_uid not in (None, 0):
            flags.append("root-executable-not-owned-by-root")
        if executable_mode is not None and int(executable_mode, 8) & 0o022:
            flags.append("executable-group-or-world-writable")
        records.append(
            {
                "pid": int(proc.name),
                "uid": uid,
                "comm": comm,
                "exe": clean(exe),
                "capability_mask": capability_mask,
                "executable_uid": executable_uid,
                "executable_mode": executable_mode,
                "cgroup": process_cgroup(proc),
                "flags": flags,
            }
        )
    grouped = collections.Counter(
        (
            record["uid"],
            record["comm"],
            record["exe"],
            record["capability_mask"],
            record["executable_uid"],
            record["executable_mode"],
            record["cgroup"],
        )
        for record in records
    )
    summary = []
    for key, count in sorted(grouped.items(), key=lambda item: (-item[1], item[0])):
        item = {
            "count": count,
            "uid": key[0],
            "comm": key[1],
            "exe": key[2],
            "capability_mask": key[3],
        }
        if key[4] is not None:
            item["executable_uid"] = key[4]
        if key[5] is not None:
            item["executable_mode"] = key[5]
        if key[6]:
            item["cgroup"] = key[6]
        summary.append(item)
    findings = []
    for record in records:
        if not record["flags"]:
            continue
        finding = {key: value for key, value in record.items() if value is not None}
        findings.append(finding)
    return {
        "scanned_process_count": scanned,
        "process_count": len(records),
        "summary": summary[:MAX_ITEMS],
        "findings": findings[:MAX_ITEMS],
    }, {record["pid"] for record in records}


def socket_endpoint(value):
    value = value.strip()
    if value.startswith("["):
        closing = value.rfind("]:")
        if closing >= 0:
            return value[1:closing], value[closing + 2:]
    host, separator, port = value.rpartition(":")
    return (host, port) if separator else (value, "")


def is_loopback_host(host):
    candidate = host.split("%", 1)[0]
    try:
        return ipaddress.ip_address(candidate).is_loopback
    except ValueError:
        return candidate == "localhost"


def established_endpoints(fields):
    # `ss ... state established` normally omits the state column, while some
    # versions retain it. In both forms endpoints follow the queue columns.
    offset = 0 if fields and fields[0].isdigit() else 1
    local_index = offset + 2
    peer_index = offset + 3
    if len(fields) <= peer_index:
        return None
    return fields[local_index], fields[peer_index]


def parse_listener_lines(listener_lines, host_pids):
    listener_counts = collections.Counter()
    listening_ports = set()
    for line in listener_lines:
        pid_match = re.search(r"pid=(\d+)", line)
        if pid_match and int(pid_match.group(1)) not in host_pids:
            continue
        fields = line.split()
        if len(fields) < 6:
            continue
        process_match = re.search(r'users:\(\("([^\"]+)\"', line)
        process = clean(process_match.group(1), 128) if process_match else "unattributed"
        local = clean(fields[4], 256)
        listener_counts[(clean(fields[0], 16), process, local)] += 1
        listening_ports.add(local.rsplit(":", 1)[-1])
    return listener_counts, listening_ports


def collect_network(host_pids):
    listener_lines = run("network_listeners", ["/usr/bin/ss", "-H", "-lntup"], max_lines=5000)
    listener_counts, listening_ports = parse_listener_lines(listener_lines, host_pids)
    if any(key[1] == "unattributed" for key in listener_counts):
        # ss can observe a pasta forwarding socket while its owning process is
        # exiting, after the users/PID metadata has already disappeared. Use a
        # second complete sample so persistent unattributed sockets remain
        # visible while teardown races do not become security alerts.
        time.sleep(0.2)
        listener_lines = run(
            "network_listeners_resample",
            ["/usr/bin/ss", "-H", "-lntup"],
            max_lines=5000,
        )
        listener_counts, listening_ports = parse_listener_lines(listener_lines, host_pids)
    listeners = [
        {"count": count, "protocol": key[0], "process": key[1], "local": key[2]}
        for key, count in listener_counts.most_common(200)
    ]
    if len(listener_counts) > len(listeners):
        truncated["network_listeners"] = True

    connection_lines = run(
        "network_established",
        ["/usr/bin/ss", "-H", "-tanp", "state", "established"],
        max_lines=5000,
    )
    connection_counts = collections.Counter()
    for line in connection_lines:
        pid_match = re.search(r"pid=(\d+)", line)
        if not pid_match or int(pid_match.group(1)) not in host_pids:
            continue
        fields = line.split()
        endpoints = established_endpoints(fields)
        if endpoints is None:
            continue
        process_match = re.search(r'users:\(\("([^\"]+)\"', line)
        process = clean(process_match.group(1), 128) if process_match else "unknown"
        local, peer = endpoints
        _local_host, local_port = socket_endpoint(local)
        peer_host, peer_port = socket_endpoint(peer)
        if is_loopback_host(peer_host):
            continue
        normalized_peer = peer_host if local_port in listening_ports else f"{peer_host}:{peer_port}"
        connection_counts[(process, clean(local_port, 16), clean(normalized_peer, 256))] += 1
    established = [
        {"count": count, "process": key[0], "local_port": key[1], "peer": key[2]}
        for key, count in connection_counts.most_common(200)
    ]
    if len(connection_counts) > len(established):
        truncated["network_established"] = True
    return {"listeners": listeners, "established": established}


def snap_mount_unit(name, revision):
    # systemd path escaping uses '-' as the path separator, so literal hyphens
    # in snap names are escaped in generated mount unit names.
    escaped_name = name.replace("-", "\\x2d")
    return f"snap-{escaped_name}-{revision}.mount"


def mountinfo_path(value):
    return re.sub(
        r"\\([0-7]{3})",
        lambda match: chr(int(match.group(1), 8)),
        value,
    )


def collect_loop_mount_backing_files(
    mountinfo_file="/proc/self/mountinfo",
    sys_dev_root="/sys/dev/block",
):
    backing_files = {}
    for line in read_text(mountinfo_file, 4 * 1024 * 1024).splitlines():
        fields = line.split()
        try:
            separator = fields.index("-")
        except ValueError:
            continue
        if (
            len(fields) <= separator + 2
            or len(fields) < 5
            or fields[separator + 1] != "squashfs"
            or not re.fullmatch(r"[0-9]+:[0-9]+", fields[2])
        ):
            continue
        backing_file = read_text(
            pathlib.Path(sys_dev_root) / fields[2] / "loop" / "backing_file",
            4096,
        ).strip()
        if not backing_file:
            continue
        if not backing_file.startswith("/"):
            backing_file = f"/{backing_file}"
        backing_files[os.path.normpath(mountinfo_path(fields[4]))] = os.path.normpath(
            backing_file
        )
    return backing_files


def parse_systemd_unit(text):
    sections = {}
    current = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith(("#", ";")):
            continue
        section_match = re.fullmatch(r"\[([A-Za-z]+)\]", line)
        if section_match:
            current = section_match.group(1)
            sections.setdefault(current, [])
            continue
        if current is None or line.endswith("\\") or "=" not in line:
            return None
        key, value = line.split("=", 1)
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", key):
            return None
        sections[current].append((key, value))
    return sections


def verified_snap_mount_unit(
    unit_path,
    name,
    revision,
    backing_image,
    revision_directory,
    systemd_root,
):
    try:
        info = unit_path.lstat()
    except OSError:
        return False
    if (
        info.st_uid != 0
        or info.st_gid != 0
        or not stat.S_ISREG(info.st_mode)
        or stat.S_IMODE(info.st_mode) != 0o644
        or info.st_size > 16 * 1024
    ):
        return False
    sections = parse_systemd_unit(read_text(unit_path, 16 * 1024))
    expected = {
        "Unit": collections.Counter(
            [
                ("Description", f"Mount unit for {name}, revision {revision}"),
                ("After", "snapd.mounts-pre.target"),
                ("Before", "snapd.mounts.target"),
            ]
        ),
        "Mount": collections.Counter(
            [
                ("What", os.path.normpath(backing_image)),
                ("Where", os.path.normpath(revision_directory)),
                ("Type", "squashfs"),
                ("Options", "nodev,ro,x-gdu.hide,x-gvfs-hide"),
                ("LazyUnmount", "yes"),
            ]
        ),
        "Install": collections.Counter(
            [
                ("WantedBy", "snapd.mounts.target"),
                ("WantedBy", "multi-user.target"),
            ]
        ),
    }
    if sections is None or set(sections) != set(expected):
        return False
    if any(
        collections.Counter(sections[key]) != value
        for key, value in expected.items()
    ):
        return False
    for wants in ("multi-user.target.wants", "snapd.mounts.target.wants"):
        link = pathlib.Path(systemd_root) / wants / unit_path.name
        try:
            link_info = link.lstat()
        except OSError:
            return False
        if (
            link_info.st_uid != 0
            or link_info.st_gid != 0
            or not stat.S_ISLNK(link_info.st_mode)
            or stat.S_IMODE(link_info.st_mode) != 0o777
            or os.path.normpath(read_link(link)) != os.path.normpath(unit_path)
        ):
            return False
    return True


def collect_snap_mount_units(
    snap_root="/snap",
    snap_state_root="/var/lib/snapd/snaps",
    mountinfo_file="/proc/self/mountinfo",
    sys_dev_root="/sys/dev/block",
    systemd_root="/etc/systemd/system",
):
    units = []
    backing_files = collect_loop_mount_backing_files(mountinfo_file, sys_dev_root)
    try:
        snap_directories = sorted(pathlib.Path(snap_root).iterdir())
    except OSError:
        return units
    for snap_directory in snap_directories:
        name = snap_directory.name
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name):
            continue
        try:
            revision_directories = sorted(snap_directory.iterdir())
        except OSError:
            continue
        for revision_directory in revision_directories:
            revision = revision_directory.name
            if not re.fullmatch(r"[1-9][0-9]*", revision):
                continue
            backing_image = pathlib.Path(snap_state_root) / f"{name}_{revision}.snap"
            if backing_files.get(os.path.normpath(revision_directory)) != os.path.normpath(
                backing_image
            ):
                continue
            try:
                info = backing_image.lstat()
            except OSError:
                continue
            if (
                info.st_uid != 0
                or info.st_gid != 0
                or not stat.S_ISREG(info.st_mode)
                or stat.S_IMODE(info.st_mode) & 0o022
            ):
                continue
            unit = snap_mount_unit(name, revision)
            if not verified_snap_mount_unit(
                pathlib.Path(systemd_root) / unit,
                name,
                revision,
                backing_image,
                revision_directory,
                systemd_root,
            ):
                continue
            units.append(unit)
    return sorted(set(units))[:MAX_ITEMS]


def collect_authentication():
    lines = run(
        "authentication",
        ["/usr/bin/journalctl", "--since", "7 days ago", "-n", "20000", "-u", "ssh", "-u", "sshd", "--no-pager", "-o", "cat"],
        timeout=60,
        max_lines=20000,
    )
    accepted = collections.Counter()
    failed = 0
    invalid = 0
    for line in lines:
        match = re.search(r"Accepted (\S+) for (\S+) from ([^ ]+)", line)
        if match:
            accepted[(clean(match.group(1), 32), clean(match.group(2), 128), clean(match.group(3), 128))] += 1
        if "Failed password" in line or "Failed publickey" in line:
            failed += 1
        if "Invalid user" in line:
            invalid += 1
    accepted_records = [
        {"count": count, "method": key[0], "user": key[1], "source": key[2]}
        for key, count in accepted.most_common(100)
    ]
    return {"accepted": accepted_records, "failed": failed, "invalid_user": invalid}


def collect_kernel_signals():
    lines = run(
        "kernel_signals",
        ["/usr/bin/journalctl", "-k", "--since", "7 days ago", "-n", "20000", "--no-pager", "-o", "cat"],
        timeout=60,
        max_lines=20000,
    )
    patterns = {
        "apparmor_denied": re.compile(r"apparmor.*denied", re.I),
        "oom": re.compile(r"oom-kill|out of memory", re.I),
        "segfault": re.compile(r"segfault|general protection", re.I),
        "tainted": re.compile(r"taint", re.I),
        "module_verification_failed": re.compile(r"module verification failed", re.I),
    }
    counts = collections.Counter()
    for line in lines:
        for name, pattern in patterns.items():
            if pattern.search(line):
                counts[name] += 1
    return dict(sorted(counts.items()))


def bound_output(output):
    encoded = json.dumps(output, sort_keys=True, separators=(",", ":")).encode()
    if len(encoded) <= MAX_OUTPUT_BYTES:
        return output

    output["coverage"] = "partial"
    output["truncated"]["output_budget"] = True
    sections = [
        (output["persistence"], "files", "persistence"),
        (output["host_processes"], "summary", "process_summary"),
        (output["host_processes"], "findings", "process_findings"),
        (output["privileged_files"], "writable", "privileged_writable"),
        (output["privileged_files"], "suid_sgid", "suid_sgid"),
        (output["privileged_files"], "capabilities", "file_capabilities"),
        (output["services"], "enabled", "enabled_services"),
        (output["services"], "failed", "failed_services"),
        (output["network"], "listeners", "network_listeners"),
        (output["network"], "established", "network_established"),
        (output["authentication_7d"], "accepted", "authentication"),
        (output["package_integrity"], "differences", "package_integrity"),
        (output["accounts"], "interactive", "interactive_accounts"),
        (output["accounts"], "uid_zero", "uid_zero_accounts"),
    ]
    while len(encoded) > MAX_OUTPUT_BYTES:
        candidates = [
            (len(container[key]), container, key, name)
            for container, key, name in sections
            if container[key]
        ]
        if not candidates:
            raise RuntimeError("intrusion snapshot metadata exceeded output budget")
        length, container, key, name = max(candidates, key=lambda item: item[0])
        del container[key][-max(1, length // 4):]
        output["truncated"][name] = True
        encoded = json.dumps(output, sort_keys=True, separators=(",", ":")).encode()
    return output


def main():
    started = time.monotonic()
    captured_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    processes, host_pids = collect_processes()
    persistence_files, persistence_truncated = collect_persistence()
    if persistence_truncated:
        truncated["persistence"] = True
    writable = run(
        "privileged_writable",
        ["/usr/bin/find", *PRIVILEGED_ROOTS, "-xdev", "-type", "f", "(", "-perm", "-002", "-o", "-perm", "-020", ")", "-printf", "%p\\t%U:%G\\t%m\\n"],
        timeout=60,
    ) if PRIVILEGED_ROOTS else []
    suid_sgid = run(
        "suid_sgid",
        ["/usr/bin/find", *PRIVILEGED_ROOTS, "-xdev", "-type", "f", "-perm", "/6000", "-printf", "%p\\t%U:%G\\t%m\\n"],
        timeout=60,
    ) if PRIVILEGED_ROOTS else []
    capabilities = run(
        "file_capabilities",
        ["/usr/sbin/getcap", "-r", *PRIVILEGED_ROOTS],
        timeout=60,
    ) if PRIVILEGED_ROOTS else []
    enabled = run(
        "enabled_services",
        ["/usr/bin/systemctl", "list-unit-files", "--state=enabled", "--no-legend", "--no-pager"],
    )
    failed = run(
        "failed_services",
        ["/usr/bin/systemctl", "--failed", "--no-legend", "--no-pager"],
    )
    package_differences = run(
        "package_integrity",
        ["/usr/bin/dpkg", "--verify"],
        timeout=90,
        max_lines=200,
    )
    accounts = collect_accounts()
    snap_mount_units = collect_snap_mount_units()
    network = collect_network(host_pids)
    authentication = collect_authentication()
    kernel_signals = collect_kernel_signals()
    boot_id = clean(read_text("/proc/sys/kernel/random/boot_id", 256).strip(), 128)
    output = {
        "version": 2,
        "captured_at": captured_at,
        "duration_ms": 0,
        "hostname": clean(os.uname().nodename, 256),
        "kernel": clean(os.uname().release, 256),
        "boot_id": boot_id,
        "coverage": "partial" if issues or any(truncated.values()) else "complete",
        "accounts": accounts,
        "host_processes": processes,
        "persistence": {"files": persistence_files, "truncated": persistence_truncated},
        "privileged_files": {
            "writable": writable,
            "suid_sgid": suid_sgid,
            "capabilities": capabilities,
        },
        "services": {"enabled": enabled, "failed": failed},
        "snap_mount_units": snap_mount_units,
        "network": network,
        "authentication_7d": authentication,
        "kernel_signals_7d": kernel_signals,
        "package_integrity": {"manager": "dpkg", "differences": package_differences},
        "issues": issues,
        "truncated": truncated,
    }
    bound_output(output)
    output["duration_ms"] = int((time.monotonic() - started) * 1000)
    print(json.dumps(output, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
'''
RUNTIME_WRAPPER_VERSION = "20260926-v19"
BOOTSTRAP_LIFECYCLE_EXPORT_DIR = Path("/var/lib/cocalc/bootstrap-lifecycle")
NVM_VERSION = "0.40.4"
# Node for the project-host services: installed and owned by root, so the
# runtime user (which the services run as) can't modify the program it runs
# or the node runtime mounted into projects.
NODE_ROOT = Path("/opt/cocalc/node")
NODE_DIST_URL = "https://nodejs.org/dist"
NODE_KEEP_VERSIONS = 3
# Compatibility libraries mounted into projects next to node (root-owned;
# project-runner uses them when current, see prepareNodeRuntimeCompatLibs).
NODE_RUNTIME_LIBS_ROOT = Path("/opt/cocalc/runtime-libs")
HOST_LIBATOMIC_CANDIDATES = (
    "/lib/x86_64-linux-gnu/libatomic.so.1",
    "/usr/lib/x86_64-linux-gnu/libatomic.so.1",
    "/lib/aarch64-linux-gnu/libatomic.so.1",
    "/usr/lib/aarch64-linux-gnu/libatomic.so.1",
    "/lib64/libatomic.so.1",
    "/usr/lib64/libatomic.so.1",
)
CLOUDFLARED_VERSION = "2026.10.3"
CLOUDFLARED_DEB_SHA256 = {
    "amd64": "297d906a8fef396ec888b51571e783d594bde280f3b44d63e8fa343ef2c4cc4e",
    "arm64": "9382c5406c5cb64821114360550b8903c600b20052e9e82359acf343834be2b7",
}
BOOTSTRAP_LOG_MAX_BYTES = 4 * 1024 * 1024
BUNDLE_RETENTION_COUNT = 3
BUNDLE_REFERENCE_SCAN_SECONDS = 10
PROC_ROOT = Path("/proc")
ROOTLESS_SUBID_MIN_TOTAL = 4 * 1024 * 1024
ROOTLESS_SUBID_ALIGNMENT = 65536
PROJECT_HOST_RUNTIME_UID = 2000
PROJECT_HOST_RUNTIME_GID = 2000
HOST_CRITICAL_OOM_SCORE_ADJ = -900
DEFAULT_PROJECT_POOL_CGROUP = "/sys/fs/cgroup/cocalc-project-pool"
LEGACY_PROJECT_POOL_MEMORY_RESERVE_MB = 3072
DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB = "auto"
DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MIN_MB = 3072
DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MAX_MB = 8192
MIN_PROJECT_POOL_MEMORY_MB = 1024
DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES = "auto"
DYNAMIC_PROJECT_POOL_CPU_RESERVE_MIN_CORES = 1
DYNAMIC_PROJECT_POOL_CPU_RESERVE_MAX_CORES = 4
DYNAMIC_PROJECT_POOL_CPU_RESERVE_DIVISOR = 4
MIN_PROJECT_POOL_CPU_CORES = 1
PROJECT_POOL_CPU_PERIOD_US = 100000
NVIDIA_CDI_PODMAN4_VERSION = "0.5.0"
PROJECT_HOST_RUNTIME_SUBID_RANGES = (
    (231072, ROOTLESS_SUBID_ALIGNMENT),
    (327680, ROOTLESS_SUBID_MIN_TOTAL - ROOTLESS_SUBID_ALIGNMENT),
)
# Host uids for project containers that run with a separate runtime uid
# (project_runtime_uid_mode "separate"). The block is appended after the
# container ranges, so their rootless inner ids don't move, and it sits far
# above the ranges useradd allocates (SUB_UID_MAX/SUB_GID_MAX are pinned below
# it). The first uid is the shared project runtime uid.
PROJECT_RUNTIME_UID_BLOCK = (1 << 30, 65536)
PROJECT_RUNTIME_SEPARATE_UID = PROJECT_RUNTIME_UID_BLOCK[0]
PROJECT_RUNTIME_UID_MODES = ("keep-id", "separate")
LOGIN_DEFS_PATH = Path("/etc/login.defs")
APT_RETRIES = 5
APT_ACQUIRE_TIMEOUT_S = 60
APT_LOCK_TIMEOUT_S = 120
APT_UPDATE_TIMEOUT_S = 180
APT_INSTALL_TIMEOUT_S = 600
RUNTIME_USERNS_MAP_PROBE_TIMEOUT_S = 10
RUNTIME_TREE_REMOVE_TIMEOUT_S = 120
APPARMOR_PROFILE_PROBE_TIMEOUT_S = 2
PODMAN_STALE_BOOT_ERROR_PATTERNS = (
    re.compile(r"current system boot ID differs from cached boot ID", re.IGNORECASE),
    re.compile(
        r"cannot re-exec process to join the existing user namespace", re.IGNORECASE
    ),
    re.compile(r"cannot join.*user namespace", re.IGNORECASE),
    # setns into the namespace of a stale pause.pid that names a reused PID.
    re.compile(r"cannot set user namespace(?! mode)", re.IGNORECASE),
    re.compile(r"failed to reexec", re.IGNORECASE),
    re.compile(r"invalid internal status", re.IGNORECASE),
)
NODE_RUNTIME_APT_PACKAGES = ("libatomic1",)
AUTOMATIC_SECURITY_UPDATES_CONFIG = """// Managed by CoCalc project-host bootstrap.
// CoCalc's own systemd timer runs unattended-upgrade; disable the distro's
// overlapping periodic scheduler.
APT::Periodic::Enable "0";
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::SyslogEnable "true";
"""
GCE_UBUNTU_MIRROR_RE = re.compile(
    r"https?://[A-Za-z0-9.-]*gce(?:\.clouds)?\.archive\.ubuntu\.com/ubuntu/?"
)
DATA_ROOT = "/mnt/cocalc/data"
# The bay's startup script keeps bootstrap state (this script, host facts, the
# desired state with the bootstrap token, the log) in this root-only directory
# and trusts only root-owned markers to skip first boot. Older scripts kept it
# in DATA_ROOT/.host-bootstrap, which the runtime user can rename.
BOOTSTRAP_STATE_ROOT = "/var/lib/cocalc-host-bootstrap"
OLD_BOOTSTRAP_STATE_NAME = ".host-bootstrap"
FINGERPRINT_MAX_FILE_BYTES = 1 << 20
HOST_OWNED_DATA_TREE_DIRS = (
    "secrets",
    "sync",
    "rustic",
    "backup-index",
    "forensics",
    "logs",
)
HOST_OWNED_DATA_TOPLEVEL_DIRS = ("cache",)
HOST_OWNED_DATA_FILES = (
    "log",
    "daemon.pid",
    "host-agent.log",
    "host-agent.pid",
    "supervision-events.jsonl",
    "host-agent-state.json",
    "conat-router.log",
)
HOST_OWNED_SQLITE_RE = re.compile(
    r"^(sqlite\.db|sync-fs\.sqlite|sync-fs-snapshots\.sqlite)(?:-(?:wal|shm))?$"
)
ENV_ASSIGNMENT_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

PROJECT_IO_POLICY_HELPER = r'''#!/usr/bin/env python3
"""Resolve project I/O policy into concrete cgroup v2 device limits."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any

GIB = 1024 * 1024 * 1024
MIB = 1024 * 1024
POLICY_VERSION = 1
CAPACITY_VERSION = 1
DYNAMIC_CAPACITY_MODE = "gcp-pd-balanced"
GCP_BALANCED_BTRFS_HEADROOM_PERCENT = 90
CLASSES = ("standard", "member", "premium")
SCOPES = ("pool", "lifecycle-pool", "maintenance", "startup", *CLASSES)
METRICS = ("rbps", "wbps", "riops", "wiops")

DEFAULTS = {
    "version": POLICY_VERSION,
    "mode": "disabled",
    "mountpoint": "/mnt/cocalc",
    "profile": "unconfigured",
    "capacitySource": "unconfigured",
    "capacity": {"mode": "static"},
    "pool": {"rbps": 0, "wbps": 0, "riops": 0, "wiops": 0},
    "leafClasses": {
        "standard": {
            "weight": 100,
            "rbps": 0,
            "wbps": 0,
            "riops": 0,
            "wiops": 0,
        },
        "member": {
            "weight": 200,
            "rbps": 0,
            "wbps": 0,
            "riops": 0,
            "wiops": 0,
        },
        "premium": {
            "weight": 400,
            "rbps": 0,
            "wbps": 0,
            "riops": 0,
            "wiops": 0,
        },
    },
}


def object_value(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be an object")
    return value


def load_object(path: str, *, missing_ok: bool = False) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as handle:
            return object_value(json.load(handle), path)
    except FileNotFoundError:
        if missing_ok:
            return {}
        raise


def merge(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    result = dict(left)
    for key, value in right.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merge(result[key], value)
        else:
            result[key] = value
    return result


def clean_text(value: Any, fallback: str, name: str) -> str:
    text = str(value or "").strip() or fallback
    if any(char in text for char in ("\t", "\n", "\0")):
        raise ValueError(f"invalid {name}")
    return text


def integer(
    row: dict[str, Any], key: str, *, positive: bool = False
) -> int:
    value = row.get(key, 0)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"invalid {key}")
    if positive and value <= 0:
        raise ValueError(f"missing enforced {key}")
    return value


def normalize_policy(
    policy_path: str, override_path: str, io_class: str
) -> dict[str, Any]:
    if io_class not in CLASSES:
        io_class = "standard"
    policy = merge(
        merge(DEFAULTS, load_object(policy_path, missing_ok=True)),
        load_object(override_path, missing_ok=True),
    )
    version = policy.get("version")
    if isinstance(version, bool) or version != POLICY_VERSION:
        raise ValueError("project I/O policy version must be 1")
    mode = policy.get("mode")
    if mode not in ("disabled", "observe", "enforce"):
        raise ValueError("invalid project I/O policy mode")
    mountpoint = clean_text(
        policy.get("mountpoint"), "/mnt/cocalc", "project I/O mountpoint"
    )
    if not mountpoint.startswith("/"):
        raise ValueError("invalid project I/O mountpoint")
    capacity = object_value(policy.get("capacity") or {}, "capacity")
    capacity_mode = capacity.get("mode") or "static"
    if capacity_mode not in ("static", DYNAMIC_CAPACITY_MODE):
        raise ValueError("invalid project I/O capacity mode")
    pool = object_value(policy.get("pool") or {}, "pool")
    leaf_classes = object_value(
        policy.get("leafClasses") or {}, "leafClasses"
    )
    leaf = object_value(leaf_classes.get(io_class) or {}, io_class)
    require_static = mode == "enforce" and capacity_mode == "static"
    pool_values = {
        key: integer(pool, key, positive=require_static) for key in METRICS
    }
    leaf_values = {
        key: integer(leaf, key, positive=require_static) for key in METRICS
    }
    if require_static:
        for key in METRICS:
            if leaf_values[key] > pool_values[key]:
                raise ValueError(f"leaf {key} exceeds pool {key}")
    weight = integer(leaf, "weight", positive=True)
    if weight > 10000:
        raise ValueError("I/O weight exceeds 10000")
    return {
        "version": version,
        "mode": mode,
        "mountpoint": mountpoint,
        "profile": clean_text(
            policy.get("profile"), "unconfigured", "profile"
        ),
        "capacity_source": clean_text(
            policy.get("capacitySource"),
            "unconfigured",
            "capacitySource",
        ),
        "capacity_mode": capacity_mode,
        "pool": pool_values,
        "leaf": {**leaf_values, "weight": weight},
        "io_class": io_class,
    }


def policy_fields(policy: dict[str, Any]) -> str:
    return "\t".join(
        map(
            str,
            [
                policy["mode"],
                policy["mountpoint"],
                *[policy["pool"][key] for key in METRICS],
                *[policy["leaf"][key] for key in METRICS],
                policy["leaf"]["weight"],
                policy["io_class"],
                policy["version"],
                policy["profile"],
                policy["capacity_source"],
                policy["capacity_mode"],
            ],
        )
    )


def run_output(args: list[str]) -> str:
    result = subprocess.run(
        args,
        check=False,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=10,
    )
    if result.returncode:
        raise ValueError(
            f"{args[0]} failed ({result.returncode}): "
            f"{result.stderr.strip() or result.stdout.strip()}"
        )
    return result.stdout.strip()


def btrfs_devices(mountpoint: str) -> list[str]:
    output = run_output(
        ["/usr/bin/btrfs", "filesystem", "show", "--raw", mountpoint]
    )
    devices = []
    for line in output.splitlines():
        parts = line.split()
        if parts and parts[0] == "devid":
            devices.append(parts[-1])
    return devices


def mounted_device(mountpoint: str) -> list[str]:
    source = run_output(
        ["/usr/bin/findmnt", "-n", "-o", "SOURCE", "-T", mountpoint]
    )
    return [source] if source else []


def capacity_targets(capacity_path: str) -> tuple[str, list[dict[str, Any]]]:
    capacity = load_object(capacity_path)
    version = capacity.get("version")
    if isinstance(version, bool) or version != CAPACITY_VERSION:
        raise ValueError("project I/O capacity version must be 1")
    provider = clean_text(capacity.get("provider"), "unknown", "provider")
    targets = capacity.get("targets")
    if not isinstance(targets, list) or not targets:
        raise ValueError("project I/O capacity targets must not be empty")
    normalized = []
    for index, value in enumerate(targets):
        target = object_value(value, f"targets[{index}]")
        mountpoint = clean_text(
            target.get("mountpoint"), "", f"targets[{index}].mountpoint"
        )
        if not mountpoint.startswith("/"):
            raise ValueError(f"invalid targets[{index}].mountpoint")
        discovery = target.get("discovery")
        if discovery not in ("btrfs", "mount"):
            raise ValueError(f"invalid targets[{index}].discovery")
        disk_type = clean_text(
            target.get("disk_type"), "unknown", f"targets[{index}].disk_type"
        )
        required = target.get("required", True)
        if not isinstance(required, bool):
            raise ValueError(f"invalid targets[{index}].required")
        normalized.append(
            {
                "mountpoint": mountpoint,
                "discovery": discovery,
                "disk_type": disk_type,
                "required": required,
            }
        )
    return provider, normalized


def scheduler_for(device: str) -> str | None:
    name = os.path.basename(os.path.realpath(device))
    path = Path("/sys/class/block") / name / "queue" / "scheduler"
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    for value in text.split():
        if value.startswith("[") and value.endswith("]"):
            return value[1:-1]
    return None


def filesystem_for(mountpoint: str) -> str:
    try:
        return run_output(
            ["/usr/bin/findmnt", "-n", "-o", "FSTYPE", "-T", mountpoint]
        )
    except ValueError:
        return "unknown"


def inspect_device(
    device: str,
    *,
    provider: str,
    disk_type: str,
    mountpoint: str,
) -> dict[str, Any]:
    resolved = os.path.realpath(device)
    device_stat = os.stat(resolved)
    if not stat.S_ISBLK(device_stat.st_mode):
        raise ValueError(f"project I/O device is not a block device: {device}")
    size_text = run_output(["/usr/sbin/blockdev", "--getsize64", resolved])
    size_bytes = int(size_text)
    if size_bytes <= 0:
        raise ValueError(f"project I/O device has invalid size: {device}")
    return {
        "device": resolved,
        "major_minor": (
            f"{os.major(device_stat.st_rdev)}:{os.minor(device_stat.st_rdev)}"
        ),
        "scheduler": scheduler_for(resolved),
        "size_bytes": size_bytes,
        "provider": provider,
        "disk_type": disk_type,
        "mountpoints": [mountpoint],
        "filesystems": [filesystem_for(mountpoint)],
    }


def discover_devices(
    policy: dict[str, Any], capacity_path: str
) -> list[dict[str, Any]]:
    if policy["capacity_mode"] == "static":
        provider = "static"
        targets = [
            {
                "mountpoint": policy["mountpoint"],
                "discovery": "btrfs",
                "disk_type": "static",
                "required": True,
            }
        ]
    else:
        provider, targets = capacity_targets(capacity_path)
    devices: dict[str, dict[str, Any]] = {}
    for target in targets:
        mountpoint = target["mountpoint"]
        if target["discovery"] == "btrfs":
            paths = btrfs_devices(mountpoint)
        else:
            paths = mounted_device(mountpoint)
        if not paths and target["required"]:
            raise ValueError(
                f"no block devices discovered for required mountpoint {mountpoint}"
            )
        for path in paths:
            row = inspect_device(
                path,
                provider=provider,
                disk_type=target["disk_type"],
                mountpoint=mountpoint,
            )
            existing = devices.get(row["major_minor"])
            if existing is None:
                devices[row["major_minor"]] = row
                continue
            if (
                existing["provider"] != row["provider"]
                or existing["disk_type"] != row["disk_type"]
            ):
                raise ValueError(
                    f"conflicting capacity metadata for {row['major_minor']}"
                )
            existing["mountpoints"] = sorted(
                set(existing["mountpoints"] + row["mountpoints"])
            )
            existing["filesystems"] = sorted(
                set(existing["filesystems"] + row["filesystems"])
            )
    if not devices:
        raise ValueError("no project-writable block devices discovered")
    return sorted(devices.values(), key=lambda row: row["major_minor"])


def balanced_device_capacity(device: dict[str, Any]) -> dict[str, int]:
    if device["provider"] != "gcp" or device["disk_type"] != "balanced":
        raise ValueError(
            "gcp-pd-balanced capacity requires GCP balanced disks only"
        )
    size_bytes = device["size_bytes"]
    physical_iops = min(15000, 3000 + (6 * size_bytes) // GIB)
    size_throughput = (
        140 * MIB + (28 * size_bytes * MIB) // (100 * GIB)
    )
    return {
        "physical_read_bps": min(240 * MIB, size_throughput),
        # 200 MiB/s is below the smallest documented pd-balanced write cap.
        "physical_write_bps": min(200 * MIB, size_throughput),
        "physical_iops": physical_iops,
    }


def effective_limits(
    policy: dict[str, Any],
    devices: list[dict[str, Any]],
    scope: str,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    if scope not in SCOPES:
        raise ValueError(
            "scope must be pool, lifecycle-pool, maintenance, startup, standard, member, or premium"
        )
    if policy["capacity_mode"] == "static":
        if scope in ("pool", "lifecycle-pool"):
            limits = policy["pool"]
        elif scope == "maintenance":
            limits = {
                key: max(1, policy["pool"][key] // 10) for key in METRICS
            }
        elif scope == "startup":
            limits = policy["pool"]
        else:
            limits = policy["leaf"]
        return [
            {**row, "limits": {key: limits[key] for key in METRICS}}
            for row in devices
        ], None
    factors = {
        "pool": {key: 100 for key in METRICS},
        # While a lifecycle operation is active, ordinary projects yield a
        # part of their write budget. The startup sibling can use 50% of
        # physical write capacity, while the ordinary pool temporarily drops
        # from 25% to 15% and retains its full read budget. Staging showed that
        # 20% left too little margin for Podman metadata work under sustained
        # buffered writes.
        "lifecycle-pool": {
            "rbps": 100,
            "wbps": 60,
            "riops": 100,
            "wiops": 60,
        },
        "maintenance": {key: 10 for key in METRICS},
        # Ordinary projects reserve 25% of write capacity. Give lifecycle
        # work 50%, leaving 25% uncommitted while a start is active.
        "startup": {"rbps": 100, "wbps": 200, "riops": 100, "wiops": 200},
        "standard": {key: 25 for key in METRICS},
        "member": {key: 50 for key in METRICS},
        "premium": {key: 75 for key in METRICS},
    }[scope]
    # Each Persistent Disk has its own size-derived limits; combining capacities
    # before applying the formula loses the baseline capacity of every extra disk.
    capacities = [balanced_device_capacity(row) for row in devices]
    rows = []
    for row, capacity in zip(devices, capacities):
        btrfs_project_data = (
            "btrfs" in row.get("filesystems", []) and scope != "maintenance"
        )
        if btrfs_project_data:
            # Low nested io.max ceilings turn Btrfs metadata transactions into
            # throttled filesystem-wide lock holders. Give project and lifecycle
            # work nearly the physical device envelope instead; io.weight and
            # direct offender eviction provide fairness under real contention.
            pool = {
                "rbps": max(
                    1,
                    (
                        capacity["physical_read_bps"]
                        * GCP_BALANCED_BTRFS_HEADROOM_PERCENT
                    )
                    // 100,
                ),
                "wbps": max(
                    1,
                    (
                        capacity["physical_write_bps"]
                        * GCP_BALANCED_BTRFS_HEADROOM_PERCENT
                    )
                    // 100,
                ),
                "riops": max(
                    1,
                    (
                        capacity["physical_iops"]
                        * GCP_BALANCED_BTRFS_HEADROOM_PERCENT
                    )
                    // 100,
                ),
                "wiops": max(
                    1,
                    (
                        capacity["physical_iops"]
                        * GCP_BALANCED_BTRFS_HEADROOM_PERCENT
                    )
                    // 100,
                ),
            }
            scope_factors = {key: 100 for key in METRICS}
        else:
            pool = {
                "rbps": max(1, (capacity["physical_read_bps"] * 50) // 100),
                "wbps": max(1, (capacity["physical_write_bps"] * 25) // 100),
                "riops": max(1, (capacity["physical_iops"] * 50) // 100),
                "wiops": max(1, (capacity["physical_iops"] * 25) // 100),
            }
            scope_factors = factors
        rows.append(
            {
                **row,
                "limits": {
                    key: max(1, (pool[key] * scope_factors[key]) // 100)
                    for key in METRICS
                },
            }
        )
    total_bytes = sum(row["size_bytes"] for row in devices)
    return rows, {
        "total_bytes": total_bytes,
        "device_count": len(devices),
        "physical_read_bps": sum(
            row["physical_read_bps"] for row in capacities
        ),
        "physical_write_bps": sum(
            row["physical_write_bps"] for row in capacities
        ),
        "physical_iops": sum(row["physical_iops"] for row in capacities),
    }


def limit_rows_tsv(rows: list[dict[str, Any]]) -> str:
    lines = []
    for row in rows:
        limits = row["limits"]
        lines.append(
            "\t".join(
                map(
                    str,
                    [
                        row["major_minor"],
                        *[limits[key] for key in METRICS],
                        row["device"],
                        row.get("scheduler") or "",
                        row["size_bytes"],
                        row["provider"],
                        row["disk_type"],
                        json.dumps(row["mountpoints"], separators=(",", ":")),
                        json.dumps(row["filesystems"], separators=(",", ":")),
                    ],
                )
            )
        )
    return "\n".join(lines)


def policy_status(
    policy: dict[str, Any], capacity_path: str
) -> dict[str, Any]:
    result = {
        "policy_mode": policy["mode"],
        "policy_version": policy["version"],
        "policy_profile": policy["profile"],
        "capacity_source": policy["capacity_source"],
        "capacity_mode": policy["capacity_mode"],
        "mountpoint": policy["mountpoint"],
        "mountpoints": [policy["mountpoint"]],
        "filesystem": "unknown",
        "devices": [],
    }
    try:
        devices = discover_devices(policy, capacity_path)
        rows, capacity = effective_limits(policy, devices, "pool")
        result["devices"] = [
            {
                key: row[key]
                for key in (
                    "device",
                    "major_minor",
                    "scheduler",
                    "size_bytes",
                    "provider",
                    "disk_type",
                    "mountpoints",
                    "filesystems",
                    "limits",
                )
                if row.get(key) is not None
            }
            for row in rows
        ]
        result["mountpoints"] = sorted(
            {path for row in rows for path in row["mountpoints"]}
        )
        filesystems = sorted(
            {value for row in rows for value in row["filesystems"]}
        )
        result["filesystem"] = (
            filesystems[0] if len(filesystems) == 1 else ",".join(filesystems)
        )
        if capacity is not None:
            result["derived_capacity"] = capacity
    except Exception as exc:
        result["discovery_error"] = str(exc)
    return result


def main() -> int:
    if len(sys.argv) < 2:
        raise ValueError("missing command")
    command = sys.argv[1]
    if command == "fields" and len(sys.argv) == 5:
        policy = normalize_policy(sys.argv[2], sys.argv[3], sys.argv[4])
        print(policy_fields(policy))
        return 0
    if command in ("limits", "status") and len(sys.argv) == 7:
        policy = normalize_policy(sys.argv[2], sys.argv[3], sys.argv[6])
        if command == "status":
            print(
                json.dumps(
                    policy_status(policy, sys.argv[4]),
                    separators=(",", ":"),
                )
            )
            return 0
        devices = discover_devices(policy, sys.argv[4])
        rows, _capacity = effective_limits(policy, devices, sys.argv[5])
        print(limit_rows_tsv(rows))
        return 0
    if command == "calculate" and len(sys.argv) == 3:
        devices = json.load(sys.stdin)
        policy = {
            "capacity_mode": DYNAMIC_CAPACITY_MODE,
            "pool": {},
            "leaf": {},
        }
        rows, capacity = effective_limits(policy, devices, sys.argv[2])
        print(json.dumps({"rows": rows, "capacity": capacity}, separators=(",", ":")))
        return 0
    raise ValueError("invalid project I/O policy helper arguments")


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"project I/O policy error: {exc}", file=sys.stderr)
        raise SystemExit(1)
'''

NVIDIA_CDI_NORMALIZER_SCRIPT = f"""#!/usr/bin/env python3
import sys
from pathlib import Path

COMPAT_VERSION = "{NVIDIA_CDI_PODMAN4_VERSION}"
CDI_PATHS = (Path("/etc/cdi/nvidia.yaml"), Path("/var/run/cdi/nvidia.yaml"))


def strip_yaml_field(lines, field):
    out = []
    i = 0
    needle = f"{{field}}:"
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped == needle:
            indent = len(line) - len(line.lstrip(" "))
            i += 1
            while i < len(lines):
                next_line = lines[i]
                next_stripped = next_line.strip()
                if not next_stripped:
                    i += 1
                    continue
                next_indent = len(next_line) - len(next_line.lstrip(" "))
                if next_indent > indent:
                    i += 1
                    continue
                break
            continue
        out.append(line)
        i += 1
    return out


def normalize(path):
    if not path.exists():
        return False
    original = path.read_text(encoding="utf-8")
    lines = original.splitlines(keepends=True)
    lines = strip_yaml_field(lines, "additionalGids")
    changed_version = False
    for i, line in enumerate(lines):
        if line.startswith("cdiVersion:"):
            replacement = f"cdiVersion: {{COMPAT_VERSION}}\\n"
            if line != replacement:
                lines[i] = replacement
                changed_version = True
            break
    updated = "".join(lines)
    if updated == original and not changed_version:
        return False
    path.write_text(updated, encoding="utf-8")
    path.chmod(0o644)
    return True


changed = False
paths = [Path(arg) for arg in sys.argv[1:]] or list(CDI_PATHS)
for path in paths:
    changed = normalize(path) or changed
raise SystemExit(0)
"""


@dataclass(frozen=True)
class BundleSpec:
    url: str
    sha256: str | None
    remote: str
    root: str
    dir: str
    current: str
    version: str | None = None
    manifest_url: str | None = None
    # Used only when the desired version is neither installed nor downloadable
    # (the server keeps a desired version the store no longer serves when the
    # host reported it as installed, but that report can be stale).
    fallback_manifest_url: str | None = None


COCALC_INSTALL_ROOT = Path("/opt/cocalc")
COCALC_INSTALL_OWNER = (0, 0)
# Root keeps its state here and mounts the loop image from here by name.
COCALC_STATE_ROOT = Path("/var/lib/cocalc")


@dataclass(frozen=True)
class CloudflaredSpec:
    enabled: bool
    hostname: str | None = None
    port: int | None = None
    exam_hostname: str | None = None
    ssh_hostname: str | None = None
    ssh_port: int | None = None
    token: str | None = None
    tunnel_id: str | None = None
    creds_json: str | None = None
    protocol: str = "auto"
    grace_period_seconds: int = 10


@dataclass(frozen=True)
class BootstrapConfig:
    bootstrap_user: str
    bootstrap_home: str
    bootstrap_root: str
    bootstrap_dir: str
    bootstrap_tmp: str
    log_file: str
    expected_os: str
    expected_arch: str
    image_size_gb_raw: str
    root_reserve_gb_raw: str
    data_disk_devices: str
    data_disk_candidates: str
    shared_scratch_enabled: bool
    shared_scratch_devices: str
    shared_scratch_mount: str
    shared_scratch_project_mount: str
    shared_scratch_filesystem: str
    project_io_capacity: dict[str, Any]
    project_io_policy: dict[str, Any]
    apt_packages: list[str]
    has_gpu: bool
    ssh_user: str
    env_file: str
    env_lines: list[str]
    node_version: str
    bootstrap_selector: str | None
    bootstrap_py_url: str | None
    project_host_bundle: BundleSpec
    project_bundle: BundleSpec
    tools_bundle: BundleSpec
    cloudflared: CloudflaredSpec
    conat_url: str | None
    status_url: str | None
    bootstrap_token: str | None
    ca_cert_path: str | None
    bootstrap_done_paths: list[str]
    container_runtime_bundle: BundleSpec | None = None
    allow_loopback_rustic_rest: bool = False
    # "keep-id" (today) or "separate": whether the host's subuid allocation
    # includes PROJECT_RUNTIME_UID_BLOCK. Nothing runs projects with it yet.
    project_runtime_uid_mode: str = "keep-id"
    # Standalone (CoCalc Star) hosts only: run without the per-project network
    # policy when the kernel cannot express it, instead of refusing projects.
    allow_unenforceable_project_network: bool = False


@dataclass(frozen=True)
class PrivilegedWrapperConfig:
    """Minimal configuration needed outside managed cloud-host bootstrap."""

    ssh_user: str
    project_io_capacity: dict[str, Any]
    project_io_policy: dict[str, Any]
    container_runtime_bundle: BundleSpec | None = None
    allow_loopback_rustic_rest: bool = False
    # Standalone (CoCalc Star) hosts only: run without the per-project network
    # policy when the kernel cannot express it, instead of refusing projects.
    allow_unenforceable_project_network: bool = False


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def _ensure_str(value: Any, name: str) -> str:
    if isinstance(value, str):
        return value
    raise RuntimeError(f"{name} missing or invalid")


def _ensure_bool(value: Any, name: str, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    raise RuntimeError(f"{name} must be boolean")


def _ensure_list(value: Any, name: str) -> list[Any]:
    if isinstance(value, list):
        return value
    raise RuntimeError(f"{name} must be list")


def _ensure_object(value: Any, name: str) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    raise RuntimeError(f"{name} must be object")


def build_project_io_policy(capacity: dict[str, Any]) -> dict[str, Any]:
    targets = capacity.get("targets")
    supports_dynamic_capacity = (
        capacity.get("provider") == "gcp"
        and isinstance(targets, list)
        and bool(targets)
        and all(
            isinstance(target, dict) and target.get("disk_type") == "balanced"
            for target in targets
        )
    )
    pool = (
        {"rbps": 67108864, "wbps": 33554432, "riops": 2000, "wiops": 1000}
        if supports_dynamic_capacity
        else {"rbps": 0, "wbps": 0, "riops": 0, "wiops": 0}
    )
    return {
        "version": 1,
        "mode": "enforce" if supports_dynamic_capacity else "disabled",
        "mountpoint": "/mnt/cocalc",
        "profile": (
            "gcp-pd-balanced-btrfs-headroom"
            if supports_dynamic_capacity
            else "unconfigured"
        ),
        "capacitySource": (
            "gcp-pd-balanced-btrfs-headroom-2026-08-04"
            if supports_dynamic_capacity
            else "unconfigured"
        ),
        "capacity": {
            "mode": "gcp-pd-balanced" if supports_dynamic_capacity else "static"
        },
        "pool": pool,
        "leafClasses": {
            "standard": {
                "weight": 100,
                **{key: value // 4 for key, value in pool.items()},
            },
            "member": {
                "weight": 200,
                **{key: value // 2 for key, value in pool.items()},
            },
            "premium": {
                "weight": 400,
                **{key: (value * 3) // 4 for key, value in pool.items()},
            },
        },
        "adaptive": {
            "enabled": False,
            "sampleMs": 5000,
            "enterSamples": 6,
            "recoverSamples": 24,
        },
        "ioCost": {"mode": "disabled"},
    }


def standalone_privileged_wrapper_config(
    ssh_user: str,
) -> PrivilegedWrapperConfig:
    """Build fail-safe wrapper settings for a standalone btrfs project host."""

    _require(bool(ssh_user.strip()), "standalone runtime user must not be empty")
    capacity = {
        "version": 1,
        "provider": "standalone",
        "targets": [
            {
                "mountpoint": "/mnt/cocalc",
                "discovery": "btrfs",
                "disk_type": "unknown",
                "required": True,
            }
        ],
    }
    return PrivilegedWrapperConfig(
        ssh_user=ssh_user,
        project_io_capacity=capacity,
        project_io_policy=build_project_io_policy(capacity),
        allow_loopback_rustic_rest=True,
        allow_unenforceable_project_network=True,
    )


def load_config(bootstrap_dir: str) -> BootstrapConfig:
    facts_path = Path(bootstrap_dir) / "bootstrap-host-facts.json"
    desired_path = Path(bootstrap_dir) / "bootstrap-desired-state.json"
    facts = json_load(facts_path)
    desired = json_load(desired_path)
    _require(bool(facts), f"missing bootstrap host facts: {facts_path}")
    _require(bool(desired), f"missing bootstrap desired state: {desired_path}")
    bundle_host = desired.get("project_host_bundle") or {}
    bundle_container_runtime = desired.get("container_runtime_bundle") or None
    bundle_project = desired.get("project_bundle") or {}
    bundle_tools = desired.get("tools_bundle") or {}
    cloudflared = desired.get("cloudflared") or {}
    shared_scratch = desired.get("shared_scratch") or {}
    bootstrap_meta = desired.get("bootstrap") or {}
    bootstrap_connection = desired.get("bootstrap_connection") or {}
    cloudflared_protocol = str(cloudflared.get("protocol") or "auto").strip().lower()
    _require(
        cloudflared_protocol in {"auto", "quic", "http2"},
        "cloudflared.protocol must be auto, quic, or http2",
    )
    cloudflared_grace_period_seconds = int(
        cloudflared.get("gracePeriodSeconds")
        or cloudflared.get("grace_period_seconds")
        or 10
    )
    _require(
        1 <= cloudflared_grace_period_seconds <= 30,
        "cloudflared.gracePeriodSeconds must be between 1 and 30",
    )
    project_io_capacity = _ensure_object(
        desired.get("project_io_capacity")
        or {
            "version": 1,
            "provider": "unknown",
            "targets": [
                {
                    "mountpoint": "/mnt/cocalc",
                    "discovery": "btrfs",
                    "disk_type": "unknown",
                    "required": True,
                }
            ],
        },
        "bootstrap-desired-state.project_io_capacity",
    )
    return BootstrapConfig(
        bootstrap_user=_ensure_str(
            facts.get("bootstrap_user"), "bootstrap-host-facts.bootstrap_user"
        ),
        bootstrap_home=_ensure_str(
            facts.get("bootstrap_home"), "bootstrap-host-facts.bootstrap_home"
        ),
        bootstrap_root=_ensure_str(
            facts.get("bootstrap_root"), "bootstrap-host-facts.bootstrap_root"
        ),
        bootstrap_dir=_ensure_str(
            facts.get("bootstrap_dir"), "bootstrap-host-facts.bootstrap_dir"
        ),
        bootstrap_tmp=_ensure_str(
            facts.get("bootstrap_tmp"), "bootstrap-host-facts.bootstrap_tmp"
        ),
        log_file=_ensure_str(facts.get("log_file"), "bootstrap-host-facts.log_file"),
        expected_os=_ensure_str(
            facts.get("expected_os"), "bootstrap-host-facts.expected_os"
        ),
        expected_arch=_ensure_str(
            facts.get("expected_arch"), "bootstrap-host-facts.expected_arch"
        ),
        image_size_gb_raw=_ensure_str(
            desired.get("image_size_gb_raw") or "auto",
            "bootstrap-desired-state.image_size_gb_raw",
        ),
        root_reserve_gb_raw=_ensure_str(
            desired.get("root_reserve_gb_raw") or "25",
            "bootstrap-desired-state.root_reserve_gb_raw",
        ),
        data_disk_devices=_ensure_str(
            facts.get("data_disk_devices") or "",
            "bootstrap-host-facts.data_disk_devices",
        ),
        data_disk_candidates=_ensure_str(
            facts.get("data_disk_candidates") or "",
            "bootstrap-host-facts.data_disk_candidates",
        ),
        shared_scratch_enabled=_ensure_bool(
            shared_scratch.get("enabled"),
            "bootstrap-desired-state.shared_scratch.enabled",
            False,
        ),
        shared_scratch_devices=_ensure_str(
            facts.get("shared_scratch_disk_devices") or "",
            "bootstrap-host-facts.shared_scratch_disk_devices",
        ),
        shared_scratch_mount=_ensure_str(
            shared_scratch.get("mount") or "/mnt/cocalc-scratch",
            "bootstrap-desired-state.shared_scratch.mount",
        ),
        shared_scratch_project_mount=_ensure_str(
            shared_scratch.get("project_mount") or "/scratch",
            "bootstrap-desired-state.shared_scratch.project_mount",
        ),
        shared_scratch_filesystem=_ensure_str(
            shared_scratch.get("filesystem") or "ext4",
            "bootstrap-desired-state.shared_scratch.filesystem",
        ),
        project_io_capacity=project_io_capacity,
        project_io_policy=_ensure_object(
            desired.get("project_io_policy")
            or build_project_io_policy(project_io_capacity),
            "bootstrap-desired-state.project_io_policy",
        ),
        apt_packages=[
            str(p)
            for p in _ensure_list(
                desired.get("apt_packages") or [],
                "bootstrap-desired-state.apt_packages",
            )
        ],
        has_gpu=_ensure_bool(facts.get("has_gpu"), "bootstrap-host-facts.has_gpu"),
        ssh_user=_ensure_str(
            facts.get("runtime_user") or facts.get("ssh_user"),
            "bootstrap-host-facts.runtime_user",
        ),
        env_file=_ensure_str(facts.get("env_file"), "bootstrap-host-facts.env_file"),
        env_lines=[
            str(line)
            for line in _ensure_list(
                desired.get("env_lines") or [],
                "bootstrap-desired-state.env_lines",
            )
        ],
        node_version=_ensure_str(
            desired.get("node_version"), "bootstrap-desired-state.node_version"
        ),
        bootstrap_selector=(bootstrap_meta.get("selector") or None),
        bootstrap_py_url=(bootstrap_meta.get("url") or None),
        project_host_bundle=BundleSpec(
            url=_ensure_str(bundle_host.get("url"), "project_host_bundle.url"),
            sha256=bundle_host.get("sha256") or None,
            remote=_ensure_str(bundle_host.get("remote"), "project_host_bundle.remote"),
            root=_ensure_str(bundle_host.get("root"), "project_host_bundle.root"),
            dir=_ensure_str(bundle_host.get("dir"), "project_host_bundle.dir"),
            current=_ensure_str(bundle_host.get("current"), "project_host_bundle.current"),
            version=bundle_host.get("version"),
            manifest_url=bundle_host.get("manifest_url") or None,
            fallback_manifest_url=bundle_host.get("fallback_manifest_url") or None,
        ),
        project_bundle=BundleSpec(
            url=_ensure_str(bundle_project.get("url"), "project_bundle.url"),
            sha256=bundle_project.get("sha256") or None,
            remote=_ensure_str(bundle_project.get("remote"), "project_bundle.remote"),
            root=_ensure_str(bundle_project.get("root"), "project_bundle.root"),
            dir=_ensure_str(bundle_project.get("dir"), "project_bundle.dir"),
            current=_ensure_str(bundle_project.get("current"), "project_bundle.current"),
            version=bundle_project.get("version"),
            manifest_url=bundle_project.get("manifest_url") or None,
            fallback_manifest_url=bundle_project.get("fallback_manifest_url") or None,
        ),
        tools_bundle=BundleSpec(
            url=_ensure_str(bundle_tools.get("url"), "tools_bundle.url"),
            sha256=bundle_tools.get("sha256") or None,
            remote=_ensure_str(bundle_tools.get("remote"), "tools_bundle.remote"),
            root=_ensure_str(bundle_tools.get("root"), "tools_bundle.root"),
            dir=_ensure_str(bundle_tools.get("dir"), "tools_bundle.dir"),
            current=_ensure_str(bundle_tools.get("current"), "tools_bundle.current"),
            version=bundle_tools.get("version"),
            manifest_url=bundle_tools.get("manifest_url") or None,
            fallback_manifest_url=bundle_tools.get("fallback_manifest_url") or None,
        ),
        cloudflared=CloudflaredSpec(
            enabled=_ensure_bool(cloudflared.get("enabled"), "cloudflared.enabled"),
            hostname=cloudflared.get("hostname"),
            port=cloudflared.get("port"),
            exam_hostname=cloudflared.get("examHostname")
            or cloudflared.get("exam_hostname"),
            ssh_hostname=cloudflared.get("sshHostname")
            or cloudflared.get("ssh_hostname"),
            ssh_port=cloudflared.get("sshPort") or cloudflared.get("ssh_port"),
            token=cloudflared.get("token"),
            tunnel_id=cloudflared.get("tunnelId") or cloudflared.get("tunnel_id"),
            creds_json=cloudflared.get("credsJson") or cloudflared.get("creds_json"),
            protocol=cloudflared_protocol,
            grace_period_seconds=cloudflared_grace_period_seconds,
        ),
        conat_url=bootstrap_connection.get("conat_url") or None,
        status_url=bootstrap_connection.get("status_url") or None,
        bootstrap_token=bootstrap_connection.get("bootstrap_token") or None,
        ca_cert_path=bootstrap_connection.get("ca_cert_path") or None,
        bootstrap_done_paths=[
            str(p)
            for p in _ensure_list(
                desired.get("bootstrap_done_paths") or [],
                "bootstrap-desired-state.bootstrap_done_paths",
            )
        ],
        container_runtime_bundle=(
            BundleSpec(
                url=_ensure_str(
                    bundle_container_runtime.get("url"),
                    "container_runtime_bundle.url",
                ),
                sha256=bundle_container_runtime.get("sha256") or None,
                remote=_ensure_str(
                    bundle_container_runtime.get("remote"),
                    "container_runtime_bundle.remote",
                ),
                root=_ensure_str(
                    bundle_container_runtime.get("root"),
                    "container_runtime_bundle.root",
                ),
                dir=_ensure_str(
                    bundle_container_runtime.get("dir"),
                    "container_runtime_bundle.dir",
                ),
                current=_ensure_str(
                    bundle_container_runtime.get("current"),
                    "container_runtime_bundle.current",
                ),
                version=bundle_container_runtime.get("version"),
                manifest_url=bundle_container_runtime.get("manifest_url") or None,
                fallback_manifest_url=bundle_container_runtime.get(
                    "fallback_manifest_url"
                )
                or None,
            )
            if bundle_container_runtime
            else None
        ),
        project_runtime_uid_mode=effective_project_runtime_uid_mode(
            desired.get("project_runtime_uid_mode"),
            facts.get("env_file"),
        ),
    )


def effective_project_runtime_uid_mode(desired_value: Any, env_file: Any) -> str:
    """The host's project runtime uid mode.

    COCALC_PROJECT_RUNTIME_UID_MODE in the operator's local env file (the
    same file project-host reads) wins over the desired state, so one setting
    per host drives both the subuid allocation and project-host.
    """
    if isinstance(env_file, str) and env_file:
        local = read_env_assignments(project_host_local_env_path(Path(env_file)))
        value = local.get("COCALC_PROJECT_RUNTIME_UID_MODE", "").strip()
        if value:
            return parse_project_runtime_uid_mode(value)
    return parse_project_runtime_uid_mode(desired_value)


def parse_project_runtime_uid_mode(value: Any) -> str:
    """A valid mode, or "invalid": a typo must not stop a host's bootstrap.
    project-host refuses project starts on an invalid mode and reports it in
    its health; here it keeps the separate block, the strictest allocation
    (the block comes after the container ranges, so keep-id is unaffected)."""
    if value is None or value == "":
        return "keep-id"
    if isinstance(value, str) and value in PROJECT_RUNTIME_UID_MODES:
        return value
    print(
        # never the value as set: it is environment content
        "bootstrap: invalid project runtime uid mode "
        f"(expected one of {', '.join(PROJECT_RUNTIME_UID_MODES)}); keeping the "
        "separate uid block, and project-host refuses project starts",
        file=sys.stderr,
    )
    return "invalid"


def parse_only(arg: str | None) -> set[str] | None:
    if not arg:
        return None
    parts = [p.strip().lower() for p in arg.split(",") if p.strip()]
    if not parts:
        return None
    return set(parts)


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def bootstrap_host_facts_path(cfg: BootstrapConfig) -> Path:
    return Path(cfg.bootstrap_dir) / "bootstrap-host-facts.json"


def bootstrap_desired_state_path(cfg: BootstrapConfig) -> Path:
    return Path(cfg.bootstrap_dir) / "bootstrap-desired-state.json"


def bootstrap_state_path(cfg: BootstrapConfig) -> Path:
    return Path(cfg.bootstrap_dir) / "bootstrap-state.json"


def current_bootstrap_sha256() -> str | None:
    try:
        path = Path(__file__).resolve()
        h = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return None


def json_write_atomic(path: Path, payload: dict[str, Any]) -> None:
    text_write_atomic(
        path,
        json.dumps(payload, indent=2, sort_keys=True) + "\n",
    )


def text_write_atomic(
    path: Path, content: str, *, default_mode: int = 0o644, fsync: bool = False
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
        suffix=".tmp",
        text=True,
    )
    tmp = Path(tmp_name)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(content)
        if fsync:
            handle.flush()
            os.fsync(handle.fileno())
    try:
        mode = path.stat().st_mode & 0o777
    except FileNotFoundError:
        mode = default_mode
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def bootstrap_lock_path(cfg: BootstrapConfig) -> Path:
    return Path(cfg.bootstrap_dir) / "bootstrap.lock"


def bootstrap_lock_timeout_seconds() -> float:
    raw = os.environ.get("COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS", "").strip()
    if not raw:
        return 300.0
    try:
        value = float(raw)
    except ValueError:
        return 300.0
    if value <= 0:
        return 300.0
    return value


@contextmanager
def bootstrap_operation_lock(cfg: BootstrapConfig):
    lock_path = bootstrap_lock_path(cfg)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    timeout_seconds = bootstrap_lock_timeout_seconds()
    deadline = time.monotonic() + timeout_seconds
    with lock_path.open("a+", encoding="utf-8") as handle:
        log_line(cfg, f"bootstrap: acquiring lifecycle lock {lock_path}")
        next_wait_log_at = time.monotonic() + 30.0
        while True:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                now = time.monotonic()
                if now >= deadline:
                    raise TimeoutError(
                        f"timed out waiting for lifecycle lock {lock_path} after {int(timeout_seconds)}s"
                    )
                if now >= next_wait_log_at:
                    remaining = max(0, int(deadline - now))
                    log_line(
                        cfg,
                        f"bootstrap: waiting for lifecycle lock {lock_path} remaining={remaining}s",
                    )
                    next_wait_log_at = now + 30.0
                time.sleep(min(1.0, max(0.05, deadline - now)))
        try:
            log_line(cfg, f"bootstrap: acquired lifecycle lock {lock_path}")
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def parse_env_assignment_line(line: str) -> tuple[str, str] | None:
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return None
    eq = stripped.find("=")
    if eq <= 0:
        raise RuntimeError(f"invalid env assignment line: {line!r}")
    key = stripped[:eq].strip()
    if not ENV_ASSIGNMENT_KEY_RE.match(key):
        raise RuntimeError(f"invalid env assignment key {key!r} in line: {line!r}")
    value = stripped[eq + 1 :]
    if "\n" in value or "\r" in value:
        raise RuntimeError(f"invalid env assignment value in line: {line!r}")
    return key, value


DEFAULT_PROJECT_HOST_PORT = 9002
DEFAULT_PROJECT_HOST_ENV_FILE = "/etc/cocalc/project-host.env"


def project_host_local_env_path(env_path: Path) -> Path:
    """The operator override file that project-host reads after env_path."""
    return env_path.with_name(
        env_path.name[:-4] + ".local.env"
        if env_path.name.endswith(".env")
        else "project-host.local.env"
    )


JS_DECIMAL_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
JS_RADIX_NUMBER = {"0x": (16, "0123456789abcdef"), "0o": (8, "01234567"), "0b": (2, "01")}


def js_positive_integer(value: str | None) -> int | None:
    """JavaScript's Number(value) when it is a positive integer, else None:
    how project-host reads its port settings (parsePort, parsePositiveInteger)."""
    text = str(value if value is not None else "").strip()
    if JS_DECIMAL_NUMBER.fullmatch(text):
        number = float(text)
    elif (
        text[:2].lower() in JS_RADIX_NUMBER
        and len(text) > 2
        and all(c in JS_RADIX_NUMBER[text[:2].lower()][1] for c in text[2:].lower())
    ):
        number = float(int(text[2:], JS_RADIX_NUMBER[text[:2].lower()][0]))
    else:
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return int(number) if number == int(number) and number > 0 else None


def project_conat_router_port(env_lines: list[str]) -> int:
    """The port of this host's conat router, a host-local service projects
    may connect to. Derived as project-host derives it (project-host/daemon.ts):
    COCALC_PROJECT_HOST_CONAT_ROUTER_PORT, else PORT + 100, with PORT
    defaulting to 9002. That is daemon index 0, the only one bootstrap runs;
    another daemon on the same host (index > 0, PORT 9002 + index) would need
    its router port allowed too."""
    return project_host_derived_port(
        env_lines, "COCALC_PROJECT_HOST_CONAT_ROUTER_PORT", 100
    )


def project_site_codex_proxy_port(env_lines: list[str]) -> int:
    """The first port of the site-funded Codex proxy range, which projects
    may connect to: COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT, else PORT + 300
    (siteFundedCodexProxyPorts in project-host/codex/site-funded-proxy.ts)."""
    return project_host_derived_port(
        env_lines, "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT", 300, minimum=1024
    )


def project_host_derived_port(
    env_lines: list[str], key: str, offset: int, minimum: int = 1
) -> int:
    env: dict[str, str] = {}
    for line in env_lines:
        try:
            parsed = parse_env_assignment_line(line)
        except RuntimeError:
            continue
        if parsed is not None:
            env[parsed[0]] = parsed[1].strip().strip("\"'")

    def valid(number: int | None) -> int | None:
        return number if number is not None and number <= 65535 else None

    # The explicit key is read with Number(); PORT is read by parsePort, i.e.
    # Number() of the text after the last ":".
    explicit = valid(js_positive_integer(env.get(key)))
    if explicit is not None and explicit >= minimum:
        return explicit
    raw_port = env.get("PORT")
    base = (
        js_positive_integer(raw_port.rsplit(":", 1)[-1]) if raw_port else None
    ) or DEFAULT_PROJECT_HOST_PORT
    return valid(base + offset) or DEFAULT_PROJECT_HOST_PORT + offset


def read_env_assignments(path: str | Path) -> dict[str, str]:
    env: dict[str, str] = {}
    p = Path(path)
    if not p.exists():
        return env
    for raw_line in p.read_text(encoding="utf-8").splitlines():
        try:
            parsed = parse_env_assignment_line(raw_line)
        except RuntimeError:
            continue
        if parsed is None:
            continue
        key, value = parsed
        env[key] = value
    return env


def project_pool_memory_reserve_env_value(existing_env: dict[str, str]) -> str:
    existing = existing_env.get("COCALC_PROJECT_POOL_MEMORY_RESERVE_MB", "").strip()
    if existing and existing != str(LEGACY_PROJECT_POOL_MEMORY_RESERVE_MB):
        return existing
    return str(DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB)


def project_pool_cpu_reserve_env_value(existing_env: dict[str, str]) -> str:
    existing = existing_env.get("COCALC_PROJECT_POOL_CPU_RESERVE_CORES", "").strip()
    if existing:
        return existing
    return str(DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES)


def render_env_text(lines: list[str]) -> str:
    normalized: list[str] = []
    for line in lines:
        parsed = parse_env_assignment_line(line)
        if parsed is None:
            continue
        key, value = parsed
        normalized.append(f"{key}={value}")
    return "\n".join(normalized) + "\n"


def write_env_file_atomic(path: Path, text: str) -> None:
    previous_text = None
    if path.exists():
        previous_text = path.read_text(encoding="utf-8")
        if previous_text == text:
            return
    if previous_text is not None:
        text_write_atomic(path.with_suffix(path.suffix + ".prev"), previous_text)
    text_write_atomic(path, text)


def json_load(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def symlink_version(path: str) -> str | None:
    current = Path(path)
    try:
        if current.is_symlink():
            target = os.readlink(current)
            return Path(target).name or None
        if current.exists():
            return current.name or None
    except Exception:
        return None
    return None


def normalize_map_line(line: str) -> str:
    return " ".join(line.strip().split())


def normalize_map_lines(lines: list[str]) -> list[str]:
    return [normalized for line in lines if (normalized := normalize_map_line(line))]


def runtime_userns_map_fingerprint(uid_map: list[str], gid_map: list[str]) -> str:
    payload = (
        f"uid:{chr(10).join(normalize_map_lines(uid_map))}\n"
        f"gid:{chr(10).join(normalize_map_lines(gid_map))}\n"
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def first_free_numeric_id(used: set[int], start: int) -> int:
    candidate = max(1000, int(start))
    while candidate in used:
        candidate += 1
    return candidate


def resolve_runtime_user_identity(cfg: BootstrapConfig) -> tuple[int, int]:
    user = cfg.ssh_user
    try:
        pw = pwd.getpwnam(user)
        return pw.pw_uid, pw.pw_gid
    except KeyError:
        pass

    used_uids = {entry.pw_uid for entry in pwd.getpwall()}
    used_gids = {entry.gr_gid for entry in grp.getgrall()}

    try:
        group = grp.getgrnam(user)
        desired_gid = group.gr_gid
    except KeyError:
        shared_candidate = first_free_numeric_id(
            used_uids | used_gids,
            max(PROJECT_HOST_RUNTIME_UID, PROJECT_HOST_RUNTIME_GID),
        )
        return shared_candidate, shared_candidate

    if desired_gid not in used_uids:
        return desired_gid, desired_gid
    return first_free_numeric_id(used_uids, PROJECT_HOST_RUNTIME_UID), desired_gid


def runtime_subid_ranges(cfg: BootstrapConfig) -> tuple[tuple[int, int], ...]:
    """The runtime user's subuid/subgid allocation, in /etc/subuid order."""
    # separate, or invalid (the strictest case): with the block
    if getattr(cfg, "project_runtime_uid_mode", "keep-id") != "keep-id":
        return (*PROJECT_HOST_RUNTIME_SUBID_RANGES, PROJECT_RUNTIME_UID_BLOCK)
    return PROJECT_HOST_RUNTIME_SUBID_RANGES


def expected_runtime_userns_map(
    cfg: BootstrapConfig,
    ranges: tuple[tuple[int, int], ...] | None = None,
) -> tuple[list[str], list[str]]:
    desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
    uid_map = [f"0 {desired_uid} 1"]
    gid_map = [f"0 {desired_gid} 1"]
    inside = 1
    for start, length in runtime_subid_ranges(cfg) if ranges is None else ranges:
        uid_map.append(f"{inside} {start} {length}")
        gid_map.append(f"{inside} {start} {length}")
        inside += length
    return uid_map, gid_map


def accepted_runtime_userns_maps(
    cfg: BootstrapConfig,
) -> list[tuple[list[str], list[str]]]:
    """The live rootless maps the contract accepts.

    Rootless Podman reads /etc/subuid only when it creates its user namespace,
    and recreating it stops every container on the host. So a host whose
    allocation gained or lost PROJECT_RUNTIME_UID_BLOCK keeps its previous map
    until its next reboot. Accept exactly the map with and the map without
    that one trailing extent; anything else is still a mismatch.
    """
    with_block = (*PROJECT_HOST_RUNTIME_SUBID_RANGES, PROJECT_RUNTIME_UID_BLOCK)
    return [
        expected_runtime_userns_map(cfg, PROJECT_HOST_RUNTIME_SUBID_RANGES),
        expected_runtime_userns_map(cfg, with_block),
    ]


def runtime_userns_map_has_project_uid_block(uid_map: Any) -> bool:
    start, length = PROJECT_RUNTIME_UID_BLOCK
    return isinstance(uid_map, list) and any(
        line.split()[1:] == [str(start), str(length)] for line in uid_map
    )


def expected_runtime_user_contract(cfg: BootstrapConfig) -> dict[str, Any]:
    desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
    uid_map, gid_map = expected_runtime_userns_map(cfg)
    subid_ranges = [f"{start}:{length}" for start, length in runtime_subid_ranges(cfg)]
    return {
        "user": cfg.ssh_user,
        "identity": f"{cfg.ssh_user}:{desired_uid}:{desired_gid}",
        "host_uid": desired_uid,
        "host_gid": desired_gid,
        "subuid_ranges": subid_ranges,
        "subgid_ranges": subid_ranges,
        "uid_map": uid_map,
        "gid_map": gid_map,
        "fingerprint": runtime_userns_map_fingerprint(uid_map, gid_map),
    }


def read_user_subid_ranges(path: Path, user: str) -> list[tuple[int, int]]:
    _raw_lines, entries = parse_subid_entries(path)
    return [(start, length) for name, start, length in entries if name == user]


def run_bounded_capture(
    args: list[str], timeout_s: float
) -> subprocess.CompletedProcess[str]:
    """Capture a command without allowing descendants to survive a timeout."""
    proc = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout, stderr = proc.communicate()
        return subprocess.CompletedProcess(args, 124, stdout, stderr)
    return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)


def podman_apparmor_exec_prefix() -> list[str]:
    aa_exec = shutil.which("aa-exec")
    if not aa_exec:
        return []
    try:
        probe = subprocess.run(
            [aa_exec, "-p", "podman", "--", "true"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=APPARMOR_PROFILE_PROBE_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if probe.returncode == 0:
        return [aa_exec, "-p", "podman", "--"]
    return []


def podman_probe_error(proc: subprocess.CompletedProcess[str]) -> str:
    return " ".join(f"{proc.stderr or ''}\n{proc.stdout or ''}".split())[:1000]


def podman_has_stale_boot_state(proc: subprocess.CompletedProcess[str]) -> bool:
    error = podman_probe_error(proc)
    return any(pattern.search(error) for pattern in PODMAN_STALE_BOOT_ERROR_PATTERNS)


def repair_stale_podman_boot_state(
    cfg: BootstrapConfig,
    *,
    uid: int,
    gid: int,
    runtime_dir: str,
    run_as_runtime_user: Callable[[list[str]], Any],
    podman_unshare: list[str] | None = None,
) -> None:
    if project_host_runtime_is_active():
        raise RuntimeError(
            "refusing to clear stale Podman boot state while project runtimes are active"
        )
    expected_runtime_dir = Path(default_podman_runtime_dir(uid))
    if Path(runtime_dir) != expected_runtime_dir:
        raise RuntimeError(
            "refusing to clear stale Podman boot state outside the managed runtime "
            f"directory (configured={runtime_dir!r}, expected={str(expected_runtime_dir)!r})"
        )
    rootless_run = Path("/run/cocalc/containers/rootless") / cfg.ssh_user
    runtime_tmp = expected_runtime_dir / "libpod" / "tmp"
    for path in (
        rootless_run,
        expected_runtime_dir,
        expected_runtime_dir / "libpod",
        runtime_tmp,
    ):
        if path.is_symlink():
            raise RuntimeError(
                f"refusing to clear stale Podman boot state through symlink {path}"
            )
    # runtime_tmp first: it holds the stale pause state, which `podman
    # unshare` would otherwise try to join.
    for path in (runtime_tmp, rootless_run):
        remove_runtime_tree(
            path, run_as_runtime_user, podman_unshare, runtime_ids=(uid, gid)
        )
    ensure_owned_runtime_dir(rootless_run, uid, gid)
    ensure_owned_runtime_dir(expected_runtime_dir, uid, gid)
    log_line(
        cfg,
        "bootstrap: cleared stale rootless Podman boot-scoped state after host reboot",
    )


def read_current_runtime_user_contract(cfg: BootstrapConfig) -> dict[str, Any]:
    contract: dict[str, Any] = {"user": cfg.ssh_user}
    try:
        pw = pwd.getpwnam(cfg.ssh_user)
    except KeyError:
        return contract
    contract["host_uid"] = pw.pw_uid
    contract["host_gid"] = pw.pw_gid
    contract["identity"] = f"{cfg.ssh_user}:{pw.pw_uid}:{pw.pw_gid}"
    contract["subuid_ranges"] = [
        f"{start}:{length}" for start, length in read_user_subid_ranges(Path("/etc/subuid"), cfg.ssh_user)
    ]
    contract["subgid_ranges"] = [
        f"{start}:{length}" for start, length in read_user_subid_ranges(Path("/etc/subgid"), cfg.ssh_user)
    ]
    runtime_current = Path(
        os.environ.get(
            "COCALC_CONTAINER_RUNTIME_CURRENT",
            "/opt/cocalc/container-runtime/current",
        )
    )
    managed_podman = runtime_current / "bin" / "podman"
    managed_conf = runtime_current / "etc" / "containers" / "containers.conf"
    runtime_env: list[str] = []
    runtime_dir = default_podman_runtime_dir(pw.pw_uid)
    if managed_podman.is_file() and os.access(managed_podman, os.X_OK):
        podman = str(managed_podman)
        env_assignments = read_env_assignments(cfg.env_file)
        runtime_dir = (
            env_assignments.get("COCALC_PODMAN_RUNTIME_DIR")
            or env_assignments.get("XDG_RUNTIME_DIR")
            or default_podman_runtime_dir(pw.pw_uid)
        )
        runtime_env = [
            f"PATH={runtime_current / 'bin'}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            f"CONTAINERS_CONF_OVERRIDE={managed_conf}",
            f"XDG_RUNTIME_DIR={runtime_dir}",
            f"COCALC_PODMAN_RUNTIME_DIR={runtime_dir}",
            'CONTAINERS_CGROUP_MANAGER=cgroupfs',
        ]
    else:
        podman = shutil.which("podman")
    if not podman:
        return contract
    if os.geteuid() == 0 and cfg.ssh_user != "root":
        prefix = ["sudo", "-u", cfg.ssh_user, "-H", "env", *runtime_env]
    else:
        prefix = ["env", *runtime_env] if runtime_env else []
    apparmor_prefix = podman_apparmor_exec_prefix()
    podman_command = shlex.join(
        [*apparmor_prefix, podman, "unshare", "cat", "/proc/self/uid_map"]
    )
    uid_proc = run_bounded_capture(
        prefix + ["bash", "-lc", f'cd "$HOME" && exec {podman_command}'],
        RUNTIME_USERNS_MAP_PROBE_TIMEOUT_S,
    )
    if uid_proc.returncode != 0 and podman_has_stale_boot_state(uid_proc):

        def run_as_runtime_user(argv: list[str]) -> subprocess.CompletedProcess[str]:
            return run_bounded_capture(
                prefix + ["bash", "-lc", f'cd "$HOME" && exec {shlex.join(argv)}'],
                RUNTIME_TREE_REMOVE_TIMEOUT_S,
            )

        try:
            repair_stale_podman_boot_state(
                cfg,
                uid=pw.pw_uid,
                gid=pw.pw_gid,
                runtime_dir=runtime_dir,
                run_as_runtime_user=run_as_runtime_user,
                podman_unshare=[*apparmor_prefix, podman, "unshare"],
            )
            uid_proc = run_bounded_capture(
                prefix + ["bash", "-lc", f'cd "$HOME" && exec {podman_command}'],
                RUNTIME_USERNS_MAP_PROBE_TIMEOUT_S,
            )
        except Exception as exc:
            contract["probe_error"] = (
                f"{podman_probe_error(uid_proc)}; automatic stale-boot repair failed: {exc}"
            )[:2000]
            return contract
    if uid_proc.returncode != 0:
        contract["probe_error"] = podman_probe_error(uid_proc)
        log_line(
            cfg,
            "bootstrap: unable to inspect runtime uid map "
            f"(exit={uid_proc.returncode}); continuing without userns map facts",
        )
        return contract
    podman_command = shlex.join(
        [*apparmor_prefix, podman, "unshare", "cat", "/proc/self/gid_map"]
    )
    gid_proc = run_bounded_capture(
        prefix + ["bash", "-lc", f'cd "$HOME" && exec {podman_command}'],
        RUNTIME_USERNS_MAP_PROBE_TIMEOUT_S,
    )
    if uid_proc.returncode == 0 and gid_proc.returncode == 0:
        uid_map = normalize_map_lines(uid_proc.stdout.splitlines())
        gid_map = normalize_map_lines(gid_proc.stdout.splitlines())
        contract["uid_map"] = uid_map
        contract["gid_map"] = gid_map
        contract["fingerprint"] = runtime_userns_map_fingerprint(uid_map, gid_map)
    return contract


def helper_schema_installed(cfg: BootstrapConfig) -> str | None:
    path = project_host_rootctl_path(cfg)
    try:
        text = path.read_text(encoding="utf-8")
    except Exception:
        return None
    match = re.search(r'^HELPER_SCHEMA_VERSION="([^"]+)"$', text, re.MULTILINE)
    return match.group(1) if match else None


def runtime_wrapper_version_installed() -> str | None:
    return (
        RUNTIME_WRAPPER_VERSION
        if Path("/usr/local/sbin/cocalc-runtime-storage").exists()
        else None
    )


def build_host_facts(cfg: BootstrapConfig) -> dict[str, Any]:
    desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
    return {
        "schema_version": STATE_SCHEMA_VERSION,
        "recorded_at": now_iso(),
        "bootstrap_user": cfg.bootstrap_user,
        "bootstrap_home": cfg.bootstrap_home,
        "bootstrap_root": cfg.bootstrap_root,
        "bootstrap_dir": cfg.bootstrap_dir,
        "bootstrap_tmp": cfg.bootstrap_tmp,
        "log_file": cfg.log_file,
        "runtime_user": cfg.ssh_user,
        "expected_os": cfg.expected_os,
        "expected_arch": cfg.expected_arch,
        "has_gpu": cfg.has_gpu,
        "env_file": cfg.env_file,
        "data_disk_devices": cfg.data_disk_devices,
        "data_disk_candidates": cfg.data_disk_candidates,
        "shared_scratch_disk_devices": cfg.shared_scratch_devices,
        "runtime_user_host_uid": desired_uid,
        "runtime_user_host_gid": desired_gid,
        "project_host_bundle_root": cfg.project_host_bundle.root,
        "container_runtime_root": (
            cfg.container_runtime_bundle.root
            if cfg.container_runtime_bundle is not None
            else None
        ),
        "project_bundle_root": cfg.project_bundle.root,
        "tools_root": cfg.tools_bundle.root,
    }


def build_bootstrap_connection(cfg: BootstrapConfig) -> dict[str, Any]:
    return {
        "conat_url": cfg.conat_url,
        "status_url": cfg.status_url,
        "bootstrap_token": cfg.bootstrap_token,
        "ca_cert_path": cfg.ca_cert_path,
    }


def build_desired_state(cfg: BootstrapConfig) -> dict[str, Any]:
    state = {
        "schema_version": STATE_SCHEMA_VERSION,
        "recorded_at": now_iso(),
        "bootstrap": {
            "selector": cfg.bootstrap_selector,
            "url": cfg.bootstrap_py_url,
            "sha256": current_bootstrap_sha256(),
        },
        "helper_schema_version": HELPER_SCHEMA_VERSION,
        "runtime_wrapper_version": RUNTIME_WRAPPER_VERSION,
        "node_version": cfg.node_version,
        "image_size_gb_raw": cfg.image_size_gb_raw,
        "root_reserve_gb_raw": cfg.root_reserve_gb_raw,
        "apt_packages": cfg.apt_packages,
        "env_lines": cfg.env_lines,
        "bootstrap_done_paths": cfg.bootstrap_done_paths,
        "shared_scratch": {
            "enabled": cfg.shared_scratch_enabled,
            "mount": cfg.shared_scratch_mount,
            "project_mount": cfg.shared_scratch_project_mount,
            "filesystem": cfg.shared_scratch_filesystem,
        },
        "project_io_capacity": cfg.project_io_capacity,
        "project_io_policy": cfg.project_io_policy,
        "runtime_user_contract": expected_runtime_user_contract(cfg),
        "bootstrap_connection": build_bootstrap_connection(cfg),
        "project_host_bundle": {
            "url": cfg.project_host_bundle.url,
            "sha256": cfg.project_host_bundle.sha256,
            "remote": cfg.project_host_bundle.remote,
            "version": cfg.project_host_bundle.version,
            "root": cfg.project_host_bundle.root,
            "dir": cfg.project_host_bundle.dir,
            "current": cfg.project_host_bundle.current,
            "fallback_manifest_url": cfg.project_host_bundle.fallback_manifest_url,
        },
        "project_bundle": {
            "url": cfg.project_bundle.url,
            "sha256": cfg.project_bundle.sha256,
            "remote": cfg.project_bundle.remote,
            "version": cfg.project_bundle.version,
            "root": cfg.project_bundle.root,
            "dir": cfg.project_bundle.dir,
            "current": cfg.project_bundle.current,
            "fallback_manifest_url": cfg.project_bundle.fallback_manifest_url,
        },
        "tools_bundle": {
            "url": cfg.tools_bundle.url,
            "sha256": cfg.tools_bundle.sha256,
            "remote": cfg.tools_bundle.remote,
            "version": cfg.tools_bundle.version,
            "root": cfg.tools_bundle.root,
            "dir": cfg.tools_bundle.dir,
            "current": cfg.tools_bundle.current,
            "manifest_url": cfg.tools_bundle.manifest_url,
            "fallback_manifest_url": cfg.tools_bundle.fallback_manifest_url,
        },
        "cloudflared": {
            "enabled": cfg.cloudflared.enabled,
            "hostname": cfg.cloudflared.hostname,
            "exam_hostname": cfg.cloudflared.exam_hostname,
            "port": cfg.cloudflared.port,
            "ssh_hostname": cfg.cloudflared.ssh_hostname,
            "ssh_port": cfg.cloudflared.ssh_port,
            "tunnel_id": cfg.cloudflared.tunnel_id,
            "protocol": cfg.cloudflared.protocol,
            "grace_period_seconds": cfg.cloudflared.grace_period_seconds,
        },
    }
    if cfg.container_runtime_bundle is not None:
        state["container_runtime_bundle"] = {
            "url": cfg.container_runtime_bundle.url,
            "sha256": cfg.container_runtime_bundle.sha256,
            "remote": cfg.container_runtime_bundle.remote,
            "version": cfg.container_runtime_bundle.version,
            "root": cfg.container_runtime_bundle.root,
            "dir": cfg.container_runtime_bundle.dir,
            "current": cfg.container_runtime_bundle.current,
            "manifest_url": cfg.container_runtime_bundle.manifest_url,
            "fallback_manifest_url": cfg.container_runtime_bundle.fallback_manifest_url,
        }
    return state


def refresh_installed_state(cfg: BootstrapConfig, base: dict[str, Any] | None = None) -> dict[str, Any]:
    state = dict(base or {})
    state["schema_version"] = STATE_SCHEMA_VERSION
    state["recorded_at"] = now_iso()
    state["bootstrap"] = {
        "sha256": current_bootstrap_sha256(),
        "url": cfg.bootstrap_py_url,
        "selector": cfg.bootstrap_selector,
    }
    state["helper_schema_version"] = helper_schema_installed(cfg)
    state["runtime_wrapper_version"] = runtime_wrapper_version_installed()
    state["runtime_user_contract"] = read_current_runtime_user_contract(cfg)
    state["installed"] = {
        "project_host_bundle_version": symlink_version(cfg.project_host_bundle.current),
        "project_bundle_version": symlink_version(cfg.project_bundle.current),
        "tools_bundle_version": symlink_version(cfg.tools_bundle.current),
        "container_runtime_version": (
            symlink_version(cfg.container_runtime_bundle.current)
            if cfg.container_runtime_bundle is not None
            else None
        ),
    }
    return state


def write_bootstrap_state_files(cfg: BootstrapConfig) -> None:
    json_write_atomic(bootstrap_host_facts_path(cfg), build_host_facts(cfg))
    json_write_atomic(bootstrap_desired_state_path(cfg), build_desired_state(cfg))
    state = refresh_installed_state(cfg, json_load(bootstrap_state_path(cfg)))
    json_write_atomic(bootstrap_state_path(cfg), state)
    write_bootstrap_lifecycle_export(cfg)


def _selected_fields(source: dict[str, Any], fields: list[str]) -> dict[str, Any]:
    return {field: source[field] for field in fields if field in source}


def write_bootstrap_lifecycle_export(cfg: BootstrapConfig) -> None:
    """Publish only the non-secret state needed by project-host heartbeats."""
    desired = json_load(bootstrap_desired_state_path(cfg))
    installed = json_load(bootstrap_state_path(cfg))
    facts = json_load(bootstrap_host_facts_path(cfg))
    public_desired = _selected_fields(
        desired,
        [
            "schema_version",
            "recorded_at",
            "helper_schema_version",
            "runtime_wrapper_version",
            "runtime_user_contract",
        ],
    )
    public_desired["bootstrap"] = _selected_fields(
        desired.get("bootstrap") or {}, ["selector", "url", "sha256"]
    )
    for key in (
        "project_host_bundle",
        "project_bundle",
        "tools_bundle",
        "container_runtime_bundle",
    ):
        fields = ["version"]
        if key == "project_host_bundle":
            fields.append("root")
        public_desired[key] = _selected_fields(desired.get(key) or {}, fields)
    public_desired["tools_bundle"]["root"] = cfg.tools_bundle.root
    public_desired["tools_bundle"]["retention_lock_protocol"] = 1
    public_desired["cloudflared"] = _selected_fields(
        desired.get("cloudflared") or {}, ["enabled"]
    )

    public_installed = _selected_fields(
        installed,
        [
            "schema_version",
            "recorded_at",
            "helper_schema_version",
            "runtime_wrapper_version",
            "runtime_user_contract",
            "installed",
            "current_operation",
            "last_error",
            "last_provision_started_at",
            "last_provision_finished_at",
            "last_provision_result",
            "last_reconcile_started_at",
            "last_reconcile_finished_at",
            "last_reconcile_result",
            "provisioned",
        ],
    )
    public_installed["bootstrap"] = _selected_fields(
        installed.get("bootstrap") or {}, ["selector", "url", "sha256"]
    )
    public_facts = _selected_fields(
        facts,
        [
            "schema_version",
            "recorded_at",
            "bootstrap_root",
            "project_host_bundle_root",
        ],
    )

    export_dir = BOOTSTRAP_LIFECYCLE_EXPORT_DIR
    export_dir.mkdir(parents=True, exist_ok=True)
    export_dir.chmod(0o755)
    exports = {
        "bootstrap-desired-state.json": public_desired,
        "bootstrap-state.json": public_installed,
        "bootstrap-host-facts.json": public_facts,
    }
    for name, payload in exports.items():
        path = export_dir / name
        json_write_atomic(path, payload)
        path.chmod(0o644)


def record_operation_start(cfg: BootstrapConfig, operation: str) -> None:
    write_bootstrap_state_files(cfg)
    state = refresh_installed_state(cfg, json_load(bootstrap_state_path(cfg)))
    state[f"last_{operation}_started_at"] = now_iso()
    state[f"last_{operation}_result"] = "running"
    state["current_operation"] = operation
    state["last_error"] = None
    json_write_atomic(bootstrap_state_path(cfg), state)
    write_bootstrap_lifecycle_export(cfg)


def record_operation_success(cfg: BootstrapConfig, operation: str) -> None:
    state = refresh_installed_state(cfg, json_load(bootstrap_state_path(cfg)))
    state[f"last_{operation}_finished_at"] = now_iso()
    state[f"last_{operation}_result"] = "success"
    state["current_operation"] = None
    state["last_error"] = None
    if operation == "provision":
        state["provisioned"] = True
    json_write_atomic(bootstrap_state_path(cfg), state)
    write_bootstrap_lifecycle_export(cfg)


def record_operation_failure(cfg: BootstrapConfig, operation: str, error: str) -> None:
    state = refresh_installed_state(cfg, json_load(bootstrap_state_path(cfg)))
    state[f"last_{operation}_finished_at"] = now_iso()
    state[f"last_{operation}_result"] = "error"
    state["current_operation"] = None
    state["last_error"] = error
    json_write_atomic(bootstrap_state_path(cfg), state)
    write_bootstrap_lifecycle_export(cfg)


def log_line(cfg: BootstrapConfig, message: str) -> None:
    ts = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    line = f"{ts} {message}\n"
    sys.stdout.write(line)
    sys.stdout.flush()
    if cfg.log_file:
        Path(cfg.log_file).parent.mkdir(parents=True, exist_ok=True)
        try:
            with open(cfg.log_file, "a", encoding="utf-8") as handle:
                handle.write(line)
        except PermissionError:
            pass


def rotate_bootstrap_log(cfg: BootstrapConfig) -> None:
    if not cfg.log_file:
        return
    log_path = Path(cfg.log_file)
    try:
        if not log_path.exists() or log_path.stat().st_size <= BOOTSTRAP_LOG_MAX_BYTES:
            return
        rotated = log_path.with_name(f"{log_path.name}.1")
        if rotated.exists():
            rotated.unlink()
        log_path.rename(rotated)
    except OSError:
        pass


def run_cmd(
    cfg: BootstrapConfig,
    args: list[str],
    desc: str,
    *,
    timeout: int | None = None,
    check: bool = True,
    as_user: str | None = None,
    env: dict[str, str] | None = None,
    cwd: str | Path | None = None,
    pass_fds: tuple[int, ...] = (),
) -> subprocess.CompletedProcess[str]:
    cmd = args
    if as_user and os.geteuid() == 0 and as_user != "root":
        cmd = ["sudo", "-u", as_user, "-H"] + args
    run_cwd = str(cwd) if cwd is not None else None
    cwd_label = f" cwd={run_cwd}" if run_cwd else ""
    log_line(cfg, f"bootstrap: running {desc}{cwd_label}: {' '.join(cmd)}")
    result = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
        env=env,
        cwd=run_cwd,
        pass_fds=pass_fds,
    )
    if result.stdout:
        for line in result.stdout.splitlines():
            log_line(cfg, line)
    if check and result.returncode != 0:
        raise RuntimeError(f"{desc} failed with exit code {result.returncode}")
    return result


def run_best_effort(
    cfg: BootstrapConfig,
    args: list[str],
    desc: str,
    *,
    timeout: int | None = None,
) -> None:
    try:
        run_cmd(cfg, args, desc, check=False, timeout=timeout)
    except Exception as exc:
        log_line(cfg, f"bootstrap: {desc} failed (ignored): {exc}")


def install_nvidia_cdi_normalizer() -> None:
    path = Path("/usr/local/sbin/cocalc-nvidia-cdi-normalize")
    path.write_text(NVIDIA_CDI_NORMALIZER_SCRIPT, encoding="utf-8")
    os.chmod(path, 0o755)


def normalize_nvidia_cdi_for_podman(cfg: BootstrapConfig) -> None:
    # Ubuntu 24.04 currently ships Podman 4.9, which does not understand the
    # NVIDIA Toolkit 1.19 default CDI 0.7 spec. Normalize to the older subset
    # that Podman 4 accepts so rootless project containers can resolve GPUs.
    run_best_effort(
        cfg,
        ["/usr/local/sbin/cocalc-nvidia-cdi-normalize"],
        "normalize nvidia cdi for podman",
    )


def ensure_platform(cfg: BootstrapConfig) -> None:
    os_name = os.uname().sysname.lower()
    if os_name != cfg.expected_os:
        raise RuntimeError(f"unsupported OS {os_name} (expected {cfg.expected_os})")
    arch_raw = os.uname().machine
    if arch_raw in ("x86_64", "amd64"):
        arch = "amd64"
    elif arch_raw in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        raise RuntimeError(f"unsupported architecture {arch_raw}")
    if arch != cfg.expected_arch:
        raise RuntimeError(f"unsupported architecture {arch} (expected {cfg.expected_arch})")


def compute_root_reserve_gb(cfg: BootstrapConfig) -> int:
    raw = cfg.root_reserve_gb_raw
    try:
        return max(1, int(raw))
    except (TypeError, ValueError):
        return 15


def compute_image_size(cfg: BootstrapConfig) -> int:
    raw = cfg.image_size_gb_raw
    if raw and raw != "auto":
        try:
            return max(5, int(raw))
        except ValueError:
            pass
    usage = shutil.disk_usage("/")
    total_gb = int(usage.total / (1024**3))
    reserve_gb = compute_root_reserve_gb(cfg)
    target = total_gb - reserve_gb
    if target < 5:
        target = 5
    log_line(
        cfg,
        f"bootstrap: computed btrfs image size {target}G (disk {total_gb}G, reserve {reserve_gb}G)",
    )
    return target


def disable_unattended(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: pausing automatic apt activity")
    run_best_effort(
        cfg,
        [
            "systemctl",
            "stop",
            "apt-daily.timer",
            "apt-daily-upgrade.timer",
            "apt-daily.service",
            "apt-daily-upgrade.service",
            "cocalc-security-updates.timer",
            "cocalc-security-updates.service",
        ],
        "stop automatic apt timers and services",
        timeout=APT_LOCK_TIMEOUT_S,
    )


def apt_run(cfg: BootstrapConfig, args: list[str], desc: str, retries: int, timeout: int) -> None:
    for attempt in range(1, retries + 1):
        try:
            run_cmd(cfg, args, desc, timeout=timeout)
            return
        except Exception as exc:
            if attempt == retries:
                raise
            log_line(cfg, f"bootstrap: {desc} failed (attempt {attempt}/{retries}): {exc}")
            time.sleep(5 if desc == "apt-get update" else 10)


def reconcile_gce_ubuntu_apt_sources(
    cfg: BootstrapConfig, paths: list[Path] | None = None
) -> None:
    source_paths = paths or [
        Path("/etc/apt/sources.list.d/ubuntu.sources"),
        Path("/etc/apt/sources.list"),
    ]
    mirror: str | None = None
    existing: list[tuple[Path, str]] = []
    for path in source_paths:
        if not path.exists():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except Exception as exc:
            log_line(cfg, f"bootstrap: unable to read apt sources from {path}: {exc}")
            continue
        existing.append((path, text))
        if mirror is None:
            match = GCE_UBUNTU_MIRROR_RE.search(text)
            if match:
                mirror = match.group(0).rstrip("/")
    if mirror is None:
        return
    for path, text in existing:
        updated = (
            text.replace("https://security.ubuntu.com/ubuntu/", f"{mirror}/")
            .replace("http://security.ubuntu.com/ubuntu/", f"{mirror}/")
            .replace("https://security.ubuntu.com/ubuntu", mirror)
            .replace("http://security.ubuntu.com/ubuntu", mirror)
        )
        if updated == text:
            continue
        path.write_text(updated, encoding="utf-8")
        log_line(
            cfg,
            f"bootstrap: rewrote Ubuntu security mirror in {path} to {mirror}",
        )


def apt_update_install(cfg: BootstrapConfig) -> None:
    reconcile_gce_ubuntu_apt_sources(cfg)
    log_line(cfg, "bootstrap: updating apt package lists")
    apt_opts = [
        "-y",
        "-o",
        "Acquire::ForceIPv4=true",
        "-o",
        f"Acquire::Retries={APT_RETRIES}",
        "-o",
        f"Acquire::http::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"Acquire::https::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"Acquire::ftp::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"DPkg::Lock::Timeout={APT_LOCK_TIMEOUT_S}",
    ]
    apt_run(
        cfg,
        ["apt-get", *apt_opts, "update"],
        "apt-get update",
        retries=APT_RETRIES,
        timeout=APT_UPDATE_TIMEOUT_S,
    )
    log_line(cfg, "bootstrap: installing base packages")
    apt_install_opts = (
        apt_opts
        + ["--no-install-recommends", "install"]
        + effective_apt_packages(cfg)
    )
    apt_run(
        cfg,
        ["apt-get", *apt_install_opts],
        "apt-get install",
        retries=APT_RETRIES,
        timeout=APT_INSTALL_TIMEOUT_S,
    )


def ensure_automatic_security_updates(
    cfg: BootstrapConfig,
    *,
    config_path: Path = Path("/etc/apt/apt.conf.d/52cocalc-periodic"),
    helper_path: Path = Path("/usr/local/sbin/cocalc-security-update"),
    service_path: Path = Path(
        "/etc/systemd/system/cocalc-security-updates.service"
    ),
    timer_path: Path = Path("/etc/systemd/system/cocalc-security-updates.timer"),
    status_dir: Path = Path("/var/lib/cocalc/security-updates"),
) -> None:
    log_line(cfg, "bootstrap: configuring automatic security updates")
    reconcile_gce_ubuntu_apt_sources(cfg)
    apt_opts = [
        "-y",
        "-o",
        "Acquire::ForceIPv4=true",
        "-o",
        f"Acquire::Retries={APT_RETRIES}",
        "-o",
        f"Acquire::http::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"Acquire::https::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"Acquire::ftp::Timeout={APT_ACQUIRE_TIMEOUT_S}",
        "-o",
        f"DPkg::Lock::Timeout={APT_LOCK_TIMEOUT_S}",
    ]
    apt_run(
        cfg,
        ["apt-get", *apt_opts, "update"],
        "apt-get update for automatic security updates",
        retries=APT_RETRIES,
        timeout=APT_UPDATE_TIMEOUT_S,
    )
    apt_run(
        cfg,
        [
            "apt-get",
            *apt_opts,
            "--no-install-recommends",
            "install",
            "unattended-upgrades",
        ],
        "install unattended-upgrades",
        retries=APT_RETRIES,
        timeout=APT_INSTALL_TIMEOUT_S,
    )
    if shutil.which("unattended-upgrade") is None:
        raise RuntimeError("unattended-upgrade executable is missing after install")
    text_write_atomic(config_path, AUTOMATIC_SECURITY_UPDATES_CONFIG)
    status_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(status_dir, 0o755)
    status_dir_shell = shlex.quote(str(status_dir))
    helper = f"""#!/usr/bin/env bash
set -euo pipefail
umask 022

STATUS_DIR={status_dir_shell}
STATUS_FILE="$STATUS_DIR/status.json"
LOCK_FILE=/run/lock/cocalc-security-updates.lock

mkdir -p "$STATUS_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
write_status() {{
  local result="$1" exit_code="$2" finished_at tmp
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tmp="$(mktemp "$STATUS_DIR/.status.XXXXXX")"
  printf '{{\n  "schema": "cocalc-security-updates-v1",\n  "result": "%s",\n  "exit_code": %s,\n  "started_at": "%s",\n  "finished_at": "%s"\n}}\n' \
    "$result" "$exit_code" "$STARTED_AT" "$finished_at" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$STATUS_FILE"
}}
record_failure() {{
  local exit_code="$?"
  set +e
  write_status failed "$exit_code"
}}
trap record_failure EXIT

write_status running 0
export DEBIAN_FRONTEND=noninteractive
apt-get -y \
  -o Acquire::ForceIPv4=true \
  -o Acquire::Retries={APT_RETRIES} \
  -o Acquire::http::Timeout={APT_ACQUIRE_TIMEOUT_S} \
  -o Acquire::https::Timeout={APT_ACQUIRE_TIMEOUT_S} \
  -o Acquire::ftp::Timeout={APT_ACQUIRE_TIMEOUT_S} \
  -o DPkg::Lock::Timeout={APT_LOCK_TIMEOUT_S} \
  update
unattended-upgrade --verbose
write_status ok 0
trap - EXIT
"""
    text_write_atomic(helper_path, helper, default_mode=0o755)
    os.chmod(helper_path, 0o755)
    service = f"""[Unit]
Description=Install CoCalc project-host security updates
Wants=network-online.target
After=network-online.target
ConditionPathIsExecutable={helper_path}

[Service]
Type=oneshot
ExecStart={helper_path}
TimeoutStartSec=45min
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
CPUWeight=10
IOWeight=10
UMask=0022
"""
    timer = """[Unit]
Description=Daily CoCalc project-host security updates

[Timer]
OnCalendar=*-*-* 05:00:00 UTC
RandomizedDelaySec=3h
FixedRandomDelay=true
Persistent=true
AccuracySec=1min
Unit=cocalc-security-updates.service

[Install]
WantedBy=timers.target
"""
    text_write_atomic(service_path, service)
    text_write_atomic(timer_path, timer)
    run_cmd(
        cfg,
        ["systemctl", "daemon-reload"],
        "reload systemd security update units",
        timeout=30,
    )
    run_cmd(
        cfg,
        [
            "systemctl",
            "disable",
            "--now",
            "apt-daily.timer",
            "apt-daily-upgrade.timer",
        ],
        "disable distro automatic apt timers",
        timeout=APT_LOCK_TIMEOUT_S,
    )
    run_cmd(
        cfg,
        [
            "systemctl",
            "enable",
            "--now",
            "cocalc-security-updates.timer",
        ],
        "enable managed security update timer",
        timeout=APT_LOCK_TIMEOUT_S,
    )
    for timer in ("cocalc-security-updates.timer",):
        run_cmd(
            cfg,
            ["systemctl", "is-enabled", timer],
            f"verify {timer} enabled",
            timeout=30,
        )
        run_cmd(
            cfg,
            ["systemctl", "is-active", timer],
            f"verify {timer} active",
            timeout=30,
        )


def node_major_version(node_version: str) -> int:
    match = re.match(r"^v?(\d+)(?:\.|$)", node_version.strip())
    if not match:
        return 0
    return int(match.group(1))


def effective_apt_packages(cfg: BootstrapConfig) -> list[str]:
    packages = list(cfg.apt_packages)
    if node_major_version(cfg.node_version) >= 26:
        existing = set(packages)
        for package in NODE_RUNTIME_APT_PACKAGES:
            if package not in existing:
                packages.append(package)
                existing.add(package)
    return packages


def configure_chrony(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: configuring time sync")
    run_best_effort(cfg, ["systemctl", "disable", "--now", "systemd-timesyncd"], "disable timesyncd")
    run_best_effort(cfg, ["systemctl", "enable", "--now", "chrony"], "enable chrony")
    chrony_conf = "pool pool.ntp.org iburst maxsources 4\nmakestep 1.0 -1\nrtcsync\n"
    Path("/etc/chrony/chrony.conf").write_text(chrony_conf, encoding="utf-8")
    run_best_effort(cfg, ["systemctl", "restart", "chrony"], "restart chrony")


def configure_journald_limits(
    cfg: BootstrapConfig,
    *,
    dropin_dir: Path = Path("/etc/systemd/journald.conf.d"),
) -> None:
    if shutil.which("systemctl") is None:
        return
    log_line(cfg, "bootstrap: configuring journald disk limits")
    dropin_dir.mkdir(parents=True, exist_ok=True)
    dropin = dropin_dir / "90-cocalc-root-disk.conf"
    content = "[Journal]\nSystemMaxUse=200M\nRuntimeMaxUse=100M\n"
    try:
        changed = dropin.read_text(encoding="utf-8") != content
    except OSError:
        changed = True
    if not changed:
        log_line(cfg, "bootstrap: journald disk limits already current")
        return
    dropin.write_text(content, encoding="utf-8")
    run_best_effort(
        cfg,
        ["systemctl", "restart", "--no-block", "systemd-journald"],
        "queue systemd-journald restart",
        timeout=15,
    )
    if shutil.which("journalctl") is not None:
        run_best_effort(
            cfg,
            ["journalctl", "--vacuum-size=200M"],
            "vacuum systemd journal",
            timeout=60,
        )


def configure_daily_root_cleanup(
    cfg: BootstrapConfig,
    *,
    helper_path: Path = Path("/usr/local/sbin/cocalc-root-cleanup"),
    service_path: Path = Path(
        "/etc/systemd/system/cocalc-root-cleanup.service"
    ),
    timer_path: Path = Path("/etc/systemd/system/cocalc-root-cleanup.timer"),
    status_dir: Path = Path("/var/lib/cocalc/root-cleanup"),
) -> None:
    log_line(cfg, "bootstrap: configuring daily safe root cleanup")
    if status_dir.is_symlink():
        raise RuntimeError(
            f"root cleanup status directory is a symlink: {status_dir}"
        )
    status_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(status_dir, 0o755)
    helper = f"""#!/usr/bin/env bash
set -uo pipefail
umask 022

STATUS_DIR={shlex.quote(str(status_dir))}
STATUS_FILE="$STATUS_DIR/status.json"
LOCK_FILE="$STATUS_DIR/cleanup.lock"
MIN_FREE_BYTES=$((5 * 1024 * 1024 * 1024))
DRY_RUN=0

case "${{1:-}}" in
  "") ;;
  --dry-run) DRY_RUN=1 ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

mkdir -p "$STATUS_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

dir_bytes() {{
  local total=0 path value
  for path in "$@"; do
    [ -e "$path" ] || continue
    value="$(du -sx -B1 -- "$path" 2>/dev/null | cut -f1)"
    if echo "$value" | grep -Eq '^[0-9]+$'; then
      total=$((total + value))
    fi
  done
  echo "$total"
}}

freed_bytes() {{
  local before="$1" after="$2"
  if [ "$before" -gt "$after" ]; then
    echo $((before - after))
  else
    echo 0
  fi
}}

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ROOT_FREE_BEFORE="$(df --output=avail -B1 / | tail -n 1 | tr -d ' ')"
SNAP_BEFORE="$(dir_bytes /var/lib/snapd/cache)"
APT_BEFORE="$(dir_bytes /var/cache/apt)"
JOURNAL_BEFORE="$(dir_bytes /var/log/journal /run/log/journal)"
RUSTIC_BEFORE="$(dir_bytes /root/.cache/rustic)"

# Every path below is an explicit cache or bounded log location. Do not add
# release directories or project data without a separate retention design.
if [ "$DRY_RUN" -eq 0 ]; then
  if [ -d /var/lib/snapd/cache ] && [ ! -L /var/lib/snapd/cache ]; then
    find /var/lib/snapd/cache -xdev -type f -delete 2>/dev/null || true
  fi
  if command -v apt-get >/dev/null 2>&1; then
    flock -n /run/lock/cocalc-security-updates.lock \
      timeout 10m apt-get clean >/dev/null 2>&1 || true
  fi
  if command -v journalctl >/dev/null 2>&1; then
    journalctl --vacuum-size=200M >/dev/null 2>&1 || true
  fi
  if [ -d /root/.cache/rustic ] && [ ! -L /root/.cache/rustic ]; then
    flock -n /run/lock/cocalc-privileged-rustic-cache.lock \
      bash -c 'if ! pgrep -x rustic >/dev/null 2>&1; then
        find /root/.cache/rustic -mindepth 1 -maxdepth 1 \
          ! -name CACHEDIR.TAG -exec rm -rf --one-file-system -- {{}} +
      fi' >/dev/null 2>&1 || true
  fi
fi

SNAP_AFTER="$(dir_bytes /var/lib/snapd/cache)"
APT_AFTER="$(dir_bytes /var/cache/apt)"
JOURNAL_AFTER="$(dir_bytes /var/log/journal /run/log/journal)"
RUSTIC_AFTER="$(dir_bytes /root/.cache/rustic)"
ROOT_FREE_AFTER="$(df --output=avail -B1 / | tail -n 1 | tr -d ' ')"
RESULT=ok
if [ "$DRY_RUN" -eq 1 ]; then
  RESULT=dry-run
elif ! echo "$ROOT_FREE_AFTER" | grep -Eq '^[0-9]+$' || \
   [ "$ROOT_FREE_AFTER" -lt "$MIN_FREE_BYTES" ]; then
  RESULT=insufficient
fi
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TMP="$(mktemp "$STATUS_DIR/.status.XXXXXX")"
printf '{{\n  "schema": "cocalc-root-cleanup-v1",\n  "result": "%s",\n  "started_at": "%s",\n  "finished_at": "%s",\n  "root_free_before_bytes": %s,\n  "root_free_after_bytes": %s,\n  "snap_freed_bytes": %s,\n  "apt_freed_bytes": %s,\n  "journal_freed_bytes": %s,\n  "privileged_rustic_freed_bytes": %s\n}}\n' \
  "$RESULT" "$STARTED_AT" "$FINISHED_AT" \
  "${{ROOT_FREE_BEFORE:-0}}" "${{ROOT_FREE_AFTER:-0}}" \
  "$(freed_bytes "$SNAP_BEFORE" "$SNAP_AFTER")" \
  "$(freed_bytes "$APT_BEFORE" "$APT_AFTER")" \
  "$(freed_bytes "$JOURNAL_BEFORE" "$JOURNAL_AFTER")" \
  "$(freed_bytes "$RUSTIC_BEFORE" "$RUSTIC_AFTER")" >"$TMP"
chmod 0644 "$TMP"
mv -f "$TMP" "$STATUS_FILE"
logger -t cocalc-root-cleanup \
  "result=$RESULT root_free_before=${{ROOT_FREE_BEFORE:-unknown}} root_free_after=${{ROOT_FREE_AFTER:-unknown}}"
"""
    text_write_atomic(helper_path, helper, default_mode=0o755)
    os.chmod(helper_path, 0o755)
    service = f"""[Unit]
Description=Reclaim safe CoCalc project-host root caches
ConditionPathIsExecutable={helper_path}

[Service]
Type=oneshot
ExecStart={helper_path}
TimeoutStartSec=30min
Nice=15
IOSchedulingClass=best-effort
IOSchedulingPriority=7
CPUWeight=5
IOWeight=5
UMask=0022
"""
    timer = """[Unit]
Description=Daily safe CoCalc project-host root cleanup

[Timer]
OnCalendar=*-*-* 10:00:00 UTC
RandomizedDelaySec=2h
FixedRandomDelay=true
Persistent=true
AccuracySec=5min
Unit=cocalc-root-cleanup.service

[Install]
WantedBy=timers.target
"""
    text_write_atomic(service_path, service)
    text_write_atomic(timer_path, timer)
    run_cmd(
        cfg,
        ["systemctl", "daemon-reload"],
        "reload systemd root cleanup units",
        timeout=30,
    )
    run_cmd(
        cfg,
        ["systemctl", "enable", "--now", "cocalc-root-cleanup.timer"],
        "enable safe root cleanup timer",
        timeout=30,
    )
    for check in ("is-enabled", "is-active"):
        run_cmd(
            cfg,
            ["systemctl", check, "cocalc-root-cleanup.timer"],
            f"verify root cleanup timer {check}",
            timeout=30,
        )


HOST_INTEGRITY_WATCH_SCRIPT = r'''#!/usr/bin/env python3
"""CoCalc project-host integrity watcher. Runs as root (systemd).

Every few seconds it checks where the processes of the runtime (service) user
and of the runtime user's subordinate uid ranges are running: inside a
container, or as one of the host's known services. A process that is neither
is reported. Every minute it also hashes a short list of host configuration
files and reports changes made outside a bootstrap run.

Results go to a root-owned status file that the project host includes in its
heartbeat, and new findings are also written to the serial console when there
is one. Findings never include command lines, environment or file contents.
"""

import argparse
import fcntl
import fnmatch
import glob
import hashlib
import json
import os
import pwd
import signal
import stat
import struct
import sys
import time

SCHEMA = "cocalc-host-integrity-v1"
VERSION = 1

# Programs are matched by their full path. A "*" matches within one path
# component and "{home}" is the runtime user's home directory; entries that are
# not absolute paths are ignored.
_PODMAN_HELPERS = (
    "conmon",
    "catatonit",
    "pasta",
    "pasta.avx2",
    "podman",
    "crun",
    "runc",
    "slirp4netns",
    "fuse-overlayfs",
    "rootlessport",
    "aardvark-dns",
    "netavark",
    "newuidmap",
    "newgidmap",
)
_PODMAN_EXES = (
    tuple("/usr/bin/" + name for name in _PODMAN_HELPERS)
    + tuple("/opt/cocalc/container-runtime/*/bin/" + name for name in _PODMAN_HELPERS)
    + ("/usr/sbin/runc", "/usr/libexec/podman/*")
)
# Programs the runtime user runs as host services (host user namespace).
DEFAULT_HOST_EXES = _PODMAN_EXES + (
    "/opt/cocalc/node/*/bin/node",
    "/opt/cocalc/tools/*/sshpiperd",
    "/opt/cocalc/tools/*/rustic",
    "/usr/local/libexec/cocalc-rustic",
    "/usr/lib/systemd/systemd",
    "/usr/lib/systemd/systemd-executor",
    "/usr/bin/sudo",
    "/usr/bin/dbus-daemon",
    "/usr/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/usr/bin/btrfs",
)
# Programs that belong in the container runtime's user namespace.
DEFAULT_RUNTIME_EXES = _PODMAN_EXES
# A trusted program must also be owned by root all the way up (file and every
# directory above it, none writable by group or others); otherwise it's
# reported as trusted-program-writable. Programs under these directories are
# still installed by the runtime user, so they aren't checked yet.
RUNTIME_OWNED_PROGRAM_DIRS = ("/opt/cocalc/container-runtime/", "/opt/cocalc/tools/")
# Placement rules: processes with these uids must run in one of these cgroups
# (prefixes; "{runtime_uid}" is replaced), or, with container_mount_ns_ok, in a
# mount namespace other than the host's (inside a container). "uids" is
# "runtime", "subordinate" or a list of [start, count] ranges. More rules come
# from the allowlist file's "placement_rules", e.g. for a dedicated project uid.
DEFAULT_PLACEMENT_RULES = (
    {
        "name": "runtime-user-outside-expected-cgroups",
        "severity": "high",
        "uids": "runtime",
        "allowed_cgroups": [
            "/cocalc-host-services",
            "/cocalc-project-pool",
            "/cocalc-project-startup",
            "/cocalc-maintenance",
            "/user.slice/user-{runtime_uid}.slice",
            "/system.slice/cocalc-project-host-watchdog.service",
        ],
        "container_mount_ns_ok": False,
    },
)
# Root-owned service cgroups whose scripts run as the runtime user: any program
# there is expected (the runtime user cannot move a process into them).
DEFAULT_SCRIPT_CGROUPS = ("/system.slice/cocalc-project-host-watchdog.service",)
# Container cgroups: a process in another user namespace counts as inside a
# container only in one of these and in a mount namespace of its own.
DEFAULT_CONTAINER_CGROUPS = ("/cocalc-project-pool",)
# Host configuration whose changes are reported: files, globs, and whole
# trees ("dir/**", walked without following links; a symlink is recorded by
# its target). Files up to 1 MB.
DEFAULT_CONFIG_PATHS = (
    "/etc/passwd",
    "/etc/shadow",
    "/etc/group",
    "/etc/gshadow",
    "/etc/subuid",
    "/etc/subgid",
    "/etc/sudoers",
    "/etc/sudoers.d/**",
    "/etc/ssh/sshd_config",
    "/etc/ssh/sshd_config.d/**",
    "/root/.ssh/authorized_keys",
    "/home/*/.ssh/authorized_keys",
    "/root/.bashrc",
    "/root/.profile",
    "/etc/crontab",
    "/etc/cron.d/**",
    "/var/spool/cron/crontabs/**",
    # units, drop-ins, enablement links, generators
    "/etc/systemd/system/**",
    "/usr/local/lib/systemd/system/**",
    "/etc/systemd/system-generators/**",
    "/usr/local/lib/systemd/system-generators/**",
    "/etc/rc.local",
    "/etc/init.d/**",
    "/etc/profile",
    "/etc/profile.d/**",
    "/etc/environment",
    "/etc/pam.d/**",
    "/etc/update-motd.d/**",
    "/etc/apt/apt.conf.d/**",
    "/etc/udev/rules.d/**",
    "/etc/logrotate.d/**",
    "/etc/modules",
    "/etc/modules-load.d/**",
    "/etc/modprobe.d/**",
    "/etc/network/if-up.d/**",
    "/etc/ld.so.preload",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d/**",
    "/usr/local/sbin/*",
    "/usr/local/libexec/*",
)
# Package installs and upgrades (unattended-upgrades) legitimately change many
# of these: while dpkg holds its lock, or changed its state in the last
# PACKAGE_QUIET_S seconds, the configuration is rebaselined, as during a
# bootstrap run. And a difference is reported only once two consecutive checks
# saw it with no package activity, so a file dpkg replaced just before it
# updated its state isn't reported either.
PACKAGE_QUIET_S = 600
DPKG_LOCKS = ("/var/lib/dpkg/lock-frontend", "/var/lib/dpkg/lock")
MAX_TREE_ENTRIES = 5000
MAX_ABSORBED = 50

MAX_FINDINGS = 100
SEVERITY_RANK = {"critical": 0, "high": 1}
FINDING_KEEP_S = 24 * 3600
MAX_CONFIG_CHANGES = 200
# A config change is reported while its file differs from the baseline, and
# kept (no longer refreshed) for a day after that.
CONFIG_CHANGE_KEEP_S = 24 * 3600
MAX_INVENTORY = 300
MAX_CHAIN = 5
CONFIG_MAX_BYTES = 1 << 20
SERIAL_REPEAT_S = 3600
HEARTBEAT_WRITE_S = 15


def now_iso(t=None):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t if t else time.time()))


def read_text(path, limit=65536):
    try:
        with open(path, "rb") as f:
            return f.read(limit).decode("utf-8", "replace")
    except OSError:
        return None


def read_link(path):
    try:
        return os.readlink(path)
    except OSError:
        return None


def subordinate_ranges(user, path="/etc/subuid"):
    ranges = []
    text = read_text(path) or ""
    for line in text.splitlines():
        parts = line.strip().split(":")
        if len(parts) != 3 or parts[0] != user:
            continue
        try:
            start, count = int(parts[1]), int(parts[2])
        except ValueError:
            continue
        if count > 0:
            ranges.append((start, count))
    return ranges


def in_ranges(uid, ranges):
    return any(start <= uid < start + count for start, count in ranges)


class Proc:
    """What the rules need from one /proc/<pid>, and nothing else."""

    __slots__ = ("pid", "ppid", "comm", "uids", "exe", "userns", "mntns", "cgroup", "exe_root")

    def __init__(self, pid, ppid, comm, uids, exe, userns, cgroup, mntns=None, exe_root=None):
        self.pid = pid
        # for an executable deleted while it runs: whether the running inode
        # is root's (see exe_inode_root_owned)
        self.exe_root = exe_root
        self.ppid = ppid
        self.comm = comm
        self.uids = uids
        self.exe = exe
        self.userns = userns
        self.mntns = mntns
        self.cgroup = cgroup


def read_proc(proc_root, pid):
    base = os.path.join(proc_root, str(pid))
    status = read_text(os.path.join(base, "status"))
    if status is None:
        return None
    comm, ppid, uids = "", 0, ()
    for line in status.splitlines():
        if line.startswith("Name:"):
            comm = line.split(":", 1)[1].strip()[:64]
        elif line.startswith("PPid:"):
            try:
                ppid = int(line.split()[1])
            except (IndexError, ValueError):
                ppid = 0
        elif line.startswith("Uid:"):
            try:
                uids = tuple(int(v) for v in line.split()[1:5])
            except ValueError:
                uids = ()
    if not uids:
        return None
    exe = read_link(os.path.join(base, "exe"))
    userns = read_link(os.path.join(base, "ns", "user"))
    cgroup = ""
    text = read_text(os.path.join(base, "cgroup"), 4096) or ""
    for line in text.splitlines():
        if line.startswith("0::"):
            cgroup = line[3:][:200]
            break
    mntns = read_link(os.path.join(base, "ns", "mnt"))
    exe_root = None
    if exe and exe.endswith(" (deleted)"):
        exe_root = exe_inode_root_owned(base)
        if exe_root is None:
            return None  # exited meanwhile
    return Proc(pid, ppid, comm, uids, exe, userns, cgroup, mntns, exe_root)


def exe_inode_root_owned(proc_dir):
    """Whether the executable a process runs (the inode, also once deleted)
    is a root-owned regular file without group/other write; None if it
    can't be read (the process exited)."""
    try:
        st = os.stat(os.path.join(proc_dir, "exe"))
    except OSError:
        return None
    return stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022


def list_procs(proc_root):
    procs = {}
    try:
        names = os.listdir(proc_root)
    except OSError:
        return procs
    for name in names:
        if not name.isdigit():
            continue
        p = read_proc(proc_root, int(name))
        if p is not None:
            procs[p.pid] = p
    return procs


def userns_kind(proc_root, ns, member_pid, host_ns, runtime_uid, cache):
    """'host', 'runtime' (the container runtime's namespace: its root is the
    runtime user) or 'other' (a container, or anything else)."""
    if ns is None:
        return "unknown"
    if ns == host_ns:
        return "host"
    if ns in cache:
        return cache[ns]
    kind = "other"
    text = read_text(os.path.join(proc_root, str(member_pid), "uid_map")) or ""
    for line in text.splitlines():
        parts = line.split()
        # exactly root -> the runtime user, as rootless podman maps it
        if parts == ["0", str(runtime_uid), "1"]:
            kind = "runtime"
            break
    cache[ns] = kind
    return kind


def compile_exe_patterns(patterns, home):
    compiled = []
    for pattern in patterns:
        pattern = str(pattern).replace("{home}", home.rstrip("/"))
        if pattern.startswith("/"):
            compiled.append(pattern.split("/"))
    return compiled


def root_owned_chain(path, lstat=os.lstat):
    """True if path and every directory above it are owned by root, are not
    writable by group or others, and none is a symlink."""
    parts = [part for part in path.split("/") if part]
    if not path.startswith("/"):
        return False
    for i in range(len(parts) + 1):
        try:
            st = lstat("/" + "/".join(parts[:i]))
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            return False
    return True


def program_status(exe, patterns, cache, exe_root=None):
    """'trusted', 'writable' (an expected program whose path the runtime user
    could change) or 'unknown'. exe_root: for a deleted executable, whether
    its running inode is root's."""
    if not exe_allowed(exe, patterns):
        return "unknown"
    deleted = exe.endswith(" (deleted)")
    path = exe[: -len(" (deleted)")] if deleted else exe
    if path.startswith(RUNTIME_OWNED_PROGRAM_DIRS):
        return "trusted"
    # A binary replaced by an upgrade while it runs is gone from its path:
    # then the running inode must be root's, and the directory it ran from
    # root's all the way up.
    if deleted and not exe_root:
        return "writable"
    checked = os.path.dirname(path) if deleted else path
    if checked not in cache:
        cache[checked] = root_owned_chain(checked)
    return "trusted" if cache[checked] else "writable"


def exe_allowed(exe, patterns):
    """True if exe (as /proc/<pid>/exe shows it; a binary replaced while it
    runs reads " (deleted)") matches a pattern, component by component."""
    if not exe:
        return False
    if exe.endswith(" (deleted)"):
        exe = exe[: -len(" (deleted)")]
    parts = exe.split("/")
    return any(
        len(parts) == len(pattern)
        and all(fnmatch.fnmatchcase(a, b) for a, b in zip(parts, pattern))
        for pattern in patterns
    )


def parent_chain(procs, proc):
    chain, seen, cur = [], set(), procs.get(proc.ppid)
    while cur is not None and len(chain) < MAX_CHAIN and cur.pid not in seen:
        seen.add(cur.pid)
        chain.append(cur.comm)
        cur = procs.get(cur.ppid)
    return chain


def compile_placement_rules(rules, runtime_uid, project_ranges):
    """Rules with their uid ranges and cgroup prefixes resolved; invalid
    rules are skipped."""
    compiled = []
    for rule in rules:
        if not isinstance(rule, dict) or not rule.get("name"):
            continue
        spec = rule.get("uids")
        if spec == "runtime":
            ranges = [(runtime_uid, 1)]
        elif spec == "subordinate":
            ranges = list(project_ranges)
        elif isinstance(spec, list):
            try:
                ranges = [(int(a), int(b)) for a, b in spec]
            except (TypeError, ValueError):
                continue
        else:
            continue
        prefixes = [
            str(p).replace("{runtime_uid}", str(runtime_uid)).rstrip("/")
            for p in rule.get("allowed_cgroups", [])
        ]
        compiled.append(
            {
                "name": str(rule["name"]),
                "severity": str(rule.get("severity", "high")),
                "ranges": ranges,
                "prefixes": prefixes,
                "container_mount_ns_ok": bool(rule.get("container_mount_ns_ok")),
            }
        )
    return compiled


def root_id(proc_root, pid):
    """(device, inode) of the process's root directory, or None."""
    try:
        st = os.stat(os.path.join(proc_root, str(pid), "root"))
    except OSError:
        return None
    return (st.st_dev, st.st_ino)


def cgroup_allowed(cgroup, prefixes):
    return any(cgroup == p or cgroup.startswith(p + "/") for p in prefixes)


def placement_violation(p, rule, host_mntns):
    if not any(in_ranges(u, rule["ranges"]) for u in p.uids):
        return False
    if cgroup_allowed(p.cgroup, rule["prefixes"]):
        return False
    if rule["container_mount_ns_ok"] and p.mntns and p.mntns != host_mntns:
        return False
    return True


def evaluate(procs, proc_root, host_ns, runtime_uid, project_ranges, host_exes,
             runtime_exes, self_pid, placement_rules=(), host_mntns=None,
             script_cgroups=(), container_cgroups=()):
    """Returns (findings, inventory keys) for one scan. A finding is a dict
    without any command line, environment or file content."""
    findings, inventory, cache, chains = [], [], {}, {}
    host_root = root_id(proc_root, 1)

    def finding(p, rule, severity, kind):
        return {
            "rule": rule,
            "severity": severity,
            "pid": p.pid,
            "comm": p.comm,
            "exe": p.exe or "",
            "uids": list(p.uids),
            "userns": kind,
            "parents": parent_chain(procs, p),
            "cgroup": p.cgroup,
        }

    for p in procs.values():
        if p.pid == self_pid:
            continue
        for rule in placement_rules:
            if placement_violation(p, rule, host_mntns):
                kind = userns_kind(
                    proc_root, p.userns, p.pid, host_ns, runtime_uid, cache
                )
                findings.append(finding(p, rule["name"], rule["severity"], kind))
        runtime = runtime_uid in p.uids
        project = any(in_ranges(u, project_ranges) for u in p.uids)
        if not runtime and not project:
            continue
        kind = userns_kind(proc_root, p.userns, p.pid, host_ns, runtime_uid, cache)
        if (
            kind == "other"
            and p.mntns
            and p.mntns != host_mntns
            and cgroup_allowed(p.cgroup, container_cgroups)
            and root_id(proc_root, p.pid) not in (None, host_root)
        ):
            continue  # inside a container (its own root, not the host's)
        # Anything else is checked as a host process: a user namespace
        # alone (e.g. one made by the runtime user) doesn't contain it.
        inventory.append(
            "%s|%s|%s" % (kind, "project" if project else "runtime", p.exe or "?")
        )
        rule = None
        if project:
            rule, severity = "project-uid-outside-container", "critical"
        elif kind == "runtime":
            status = program_status(p.exe, runtime_exes, chains, p.exe_root)
            if status == "unknown":
                rule, severity = "unexpected-process-in-container-runtime", "critical"
            elif status == "writable":
                rule, severity = "trusted-program-writable", "high"
        elif not cgroup_allowed(p.cgroup, script_cgroups):
            status = program_status(p.exe, host_exes, chains, p.exe_root)
            if status == "unknown":
                rule, severity = "unexpected-runtime-user-process", "high"
            elif status == "writable":
                rule, severity = "trusted-program-writable", "high"
        if rule is None:
            continue
        findings.append(finding(p, rule, severity, kind))
    return findings, inventory


def tree_entries(top):
    """(entries, total, rest): files and symlinks under top (not following
    links), the first MAX_TREE_ENTRIES of them, how many there are, and a
    digest of the others' metadata (path, size, mtime, ctime, mode, owner,
    group, link target), so a change past the cap still shows. ([top], 1, "") if top
    doesn't exist (so its creation shows)."""
    if not os.path.isdir(top) or os.path.islink(top):
        return [top], 1, ""
    entries, total, rest = [], 0, hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(top):
        dirnames.sort()
        for name in sorted(filenames) + [d for d in dirnames if os.path.islink(os.path.join(dirpath, d))]:
            total += 1
            path = os.path.join(dirpath, name)
            if len(entries) < MAX_TREE_ENTRIES:
                entries.append(path)
                continue
            try:
                st = os.lstat(path)
                link = read_link(path) if stat.S_ISLNK(st.st_mode) else ""
                rest.update(
                    (
                        "%s\0%d\0%d\0%d\0%o\0%d\0%d\0%s\n"
                        % (path, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_mode, st.st_uid, st.st_gid, link)
                    ).encode()
                )
            except OSError:
                rest.update(("%s\0gone\n" % path).encode())
    return entries, total, rest.hexdigest()


def hash_config(patterns):
    digests = {}
    for pattern in patterns:
        if pattern.endswith("/**"):
            tops = sorted(glob.glob(pattern[:-3])) if any(c in pattern[:-3] for c in "*?[") else [pattern[:-3]]
            for top in tops:
                # the directories themselves: who owns them and who may
                # write them (not mtime: entries added or removed show anyway)
                if os.path.isdir(top) and not os.path.islink(top):
                    for dirpath, _dirnames, _filenames in os.walk(top):
                        try:
                            st = os.lstat(dirpath)
                        except OSError:
                            continue
                        digests[dirpath.rstrip("/") + "/"] = "dir:%o:%d:%d" % (
                            st.st_mode,
                            st.st_uid,
                            st.st_gid,
                        )
                entries, total, rest = tree_entries(top)
                for path in entries:
                    if path == top and not os.path.exists(top):
                        digests[path] = "missing"
                    else:
                        digests.update(hash_config([path]))
                if total > len(entries):
                    # entries past the cap still count
                    digests[top + "/**"] = "truncated:%d:%s" % (total, rest)
            continue
        matches = sorted(glob.glob(pattern)) if any(c in pattern for c in "*?[") else [pattern]
        for path in matches:
            try:
                st = os.lstat(path)
            except OSError:
                if path == pattern:
                    digests[path] = "missing"
                continue
            if not os.path.isfile(path) or os.path.islink(path):
                digests[path] = "link:%s" % (read_link(path) or "") if os.path.islink(path) else "special"
                continue
            if st.st_size > CONFIG_MAX_BYTES:
                digests[path] = "size:%d" % st.st_size
                continue
            try:
                with open(path, "rb") as f:
                    digests[path] = hashlib.sha256(f.read()).hexdigest()
            except OSError:
                digests[path] = "unreadable"
    return digests


def bootstrap_busy(state_path, now, quiet_s=300, max_operation_s=3 * 3600):
    """True while a bootstrap operation runs, or finished in the last quiet_s
    seconds (its writes to host configuration are expected). An operation
    recorded as running for longer than max_operation_s (e.g. a bootstrap
    killed before it recorded the result) no longer counts."""
    if not state_path:
        return False
    try:
        st = os.stat(state_path)
        with open(state_path) as f:
            state = json.load(f)
    except (OSError, ValueError):
        return False
    age = now - st.st_mtime
    if state.get("current_operation"):
        return age < max_operation_s
    return age < quiet_s


def lock_held(path):
    """True if another process holds an fcntl lock on path (as dpkg and apt
    do on their locks). Only queries (F_GETLK): never takes the lock."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOCTTY)
    except OSError:
        return False
    try:
        query = struct.pack("hhqqi4x", fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
        answer = fcntl.fcntl(fd, fcntl.F_GETLK, query)
        return struct.unpack("hhqqi4x", answer)[0] != fcntl.F_UNLCK
    except OSError:
        return False
    finally:
        os.close(fd)


def packages_busy(state_path, now, quiet_s=PACKAGE_QUIET_S):
    """True while dpkg holds its lock, or if it changed its state in the last
    quiet_s seconds (a package install or upgrade, which writes host
    configuration)."""
    if not state_path:
        return False
    if any(lock_held(path) for path in DPKG_LOCKS):
        return True
    try:
        return now - os.stat(state_path).st_mtime < quiet_s
    except OSError:
        return False


class Watcher:
    def __init__(self, args):
        self.args = args
        self.proc_root = args.proc
        pw = pwd.getpwnam(args.runtime_user)
        self.runtime_uid = pw.pw_uid
        self.project_ranges = subordinate_ranges(args.runtime_user, args.subuid)
        allow = self.load_allowlist(args.allowlist)
        self.host_exes = compile_exe_patterns(
            list(DEFAULT_HOST_EXES) + list(allow.get("host_exes", [])), pw.pw_dir
        )
        self.runtime_exes = compile_exe_patterns(
            list(DEFAULT_RUNTIME_EXES) + list(allow.get("runtime_exes", [])), pw.pw_dir
        )
        self.config_paths = list(DEFAULT_CONFIG_PATHS) + list(allow.get("config_paths", []))
        self.script_cgroups = [
            str(c).rstrip("/")
            for c in list(DEFAULT_SCRIPT_CGROUPS) + list(allow.get("script_cgroups", []))
        ]
        self.container_cgroups = [
            str(c).rstrip("/")
            for c in list(DEFAULT_CONTAINER_CGROUPS) + list(allow.get("container_cgroups", []))
        ]
        self.placement_rules = compile_placement_rules(
            list(DEFAULT_PLACEMENT_RULES) + list(allow.get("placement_rules", [])),
            self.runtime_uid,
            self.project_ranges,
        )
        self.findings = {}
        self.inventory = {}
        # The configuration baseline and its changes survive restarts (a change
        # made while the watcher was stopped is still a change); only bootstrap
        # and SIGHUP set a new baseline.
        self.config_state_path = os.path.join(args.status_dir, "config-state.json")
        self.config_changes = {}
        self.config_baseline = None
        self.config_baseline_at = None
        self.config_state_written = None
        # differences seen at the last check, not yet reported
        self.config_pending = set()
        # files a package run changed, accepted into the baseline: path -> when
        self.config_absorbed = {}
        self.load_config_state()
        self.started_at = time.time()
        self.scans = 0
        self.errors = 0
        self.last_scan_ms = 0
        self.last_write = 0.0
        self.last_config = 0.0
        self.rebaseline = False
        self.serial_sent = {}

    @staticmethod
    def load_allowlist(path):
        if not path:
            return {}
        try:
            with open(path) as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def load_config_state(self):
        try:
            with open(self.config_state_path) as f:
                state = json.load(f)
            baseline = state["baseline"]
            changes = state.get("changes", {})
            if not isinstance(baseline, dict) or not isinstance(changes, dict):
                return
        except (OSError, ValueError, KeyError, TypeError):
            return
        self.config_baseline = {str(k): str(v) for k, v in baseline.items()}
        self.config_baseline_at = state.get("baseline_at")
        self.config_changes = {
            str(path): entry
            for path, entry in changes.items()
            if isinstance(entry, dict) and isinstance(entry.get("last_seen"), str)
        }
        absorbed = state.get("absorbed", {})
        if isinstance(absorbed, dict):
            self.config_absorbed = {
                str(path): at for path, at in absorbed.items() if isinstance(at, str)
            }

    def save_config_state(self):
        text = json.dumps(
            {
                "baseline": self.config_baseline,
                "baseline_at": self.config_baseline_at,
                "changes": self.config_changes,
                "absorbed": self.config_absorbed,
            },
            sort_keys=True,
        )
        if text == self.config_state_written:
            return
        os.makedirs(self.args.status_dir, mode=0o755, exist_ok=True)
        tmp = self.config_state_path + ".%d.tmp" % os.getpid()
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp, self.config_state_path)
        self.config_state_written = text

    def host_ns(self):
        return read_link(os.path.join(self.proc_root, "1", "ns", "user"))

    def scan(self, now):
        started = time.monotonic()
        procs = list_procs(self.proc_root)
        found, inventory = evaluate(
            procs,
            self.proc_root,
            self.host_ns(),
            self.runtime_uid,
            self.project_ranges,
            self.host_exes,
            self.runtime_exes,
            os.getpid(),
            self.placement_rules,
            read_link(os.path.join(self.proc_root, "1", "ns", "mnt")),
            self.script_cgroups,
            self.container_cgroups,
        )
        self.scans += 1
        self.last_scan_ms = int((time.monotonic() - started) * 1000)
        for key in inventory:
            if key in self.inventory or len(self.inventory) < MAX_INVENTORY:
                self.inventory[key] = self.inventory.get(key, 0) + 1
        new = []
        for f in found:
            key = "%s|%s|%s|%s" % (f["rule"], f["userns"], f["exe"], f["uids"][0])
            entry = self.findings.get(key)
            if entry is None:
                entry = dict(f, first_seen=now_iso(now), count=0)
                self.findings[key] = entry
                new.append(entry)
            entry.update(f, last_seen=now_iso(now))
            entry["count"] += 1
        # A finding not seen for a day is dropped; past the cap, the least
        # severe go first, and the oldest of a severity before newer ones.
        expired = now_iso(now - FINDING_KEEP_S)
        for key in [k for k, f in self.findings.items() if f["last_seen"] < expired]:
            del self.findings[key]
        if len(self.findings) > MAX_FINDINGS:
            def eviction_order(key):
                f = self.findings[key]
                return (-SEVERITY_RANK.get(f["severity"], 2), f["last_seen"])

            ordered = sorted(self.findings, key=eviction_order)
            for key in ordered[: len(self.findings) - MAX_FINDINGS]:
                del self.findings[key]
        return new

    def check_config(self, now):
        """Reports files that differ from the baseline. A change stays current
        (last_seen refreshed) while its file differs; once repaired or
        accepted by a new baseline it is kept a day as history."""
        digests = hash_config(self.config_paths)
        new, differ = [], set()
        if (
            self.config_baseline is None
            or self.rebaseline
            or bootstrap_busy(self.args.bootstrap_state, now)
        ):
            self.config_baseline = digests
            self.config_baseline_at = now_iso(now)
            self.rebaseline = False
            self.config_pending = set()
        elif packages_busy(getattr(self.args, "package_state", ""), now):
            # A package run: what changed becomes the baseline (recorded as
            # absorbed), except files already reported, which stay reported.
            active = {p for p, e in self.config_changes.items() if e.get("current")}
            changed = {
                path
                for path in set(digests) | set(self.config_baseline)
                if digests.get(path) != self.config_baseline.get(path)
            }
            for path in changed - active:
                if path in digests:
                    self.config_baseline[path] = digests[path]
                else:
                    self.config_baseline.pop(path, None)
                self.config_absorbed[path] = now_iso(now)
            for path in sorted(self.config_absorbed, key=self.config_absorbed.get)[
                : max(0, len(self.config_absorbed) - MAX_ABSORBED)
            ]:
                del self.config_absorbed[path]
            differ = changed & active
            self.config_pending = set()
        else:
            seen = {
                path
                for path in set(digests) | set(self.config_baseline)
                if digests.get(path) != self.config_baseline.get(path)
            }
            # A new difference counts once the previous check saw it too.
            differ = {
                path
                for path in seen
                if path in self.config_pending
                or self.config_changes.get(path, {}).get("current")
            }
            self.config_pending = seen
        for path in sorted(differ):
            entry = self.config_changes.get(path)
            if entry is None or not entry.get("current"):
                # new, or changed again after it was repaired
                entry = {
                    "rule": "host-config-changed",
                    "severity": "high",
                    "path": path,
                    "first_seen": now_iso(now),
                }
                self.config_changes[path] = entry
                new.append(entry)
            entry["current"] = True
            entry["last_seen"] = now_iso(now)
        for path, entry in self.config_changes.items():
            if path not in differ:
                entry["current"] = False
        expired = now_iso(now - CONFIG_CHANGE_KEEP_S)
        ordered = sorted(
            self.config_changes, key=lambda p: self.config_changes[p]["last_seen"]
        )
        for path in ordered[: max(0, len(ordered) - MAX_CONFIG_CHANGES)]:
            del self.config_changes[path]
        for path in list(self.config_changes):
            if self.config_changes[path]["last_seen"] < expired:
                del self.config_changes[path]
        self.save_config_state()
        return new

    def serial(self, entries, now):
        """Best effort: one line per new finding (at most hourly per key) on
        the serial console, which the cloud keeps off the host."""
        path = self.args.serial
        if not path or not entries or not os.path.exists(path):
            return
        lines = []
        for e in entries:
            key = "%s|%s|%s" % (e.get("rule"), e.get("exe", ""), e.get("path", ""))
            if key in self.serial_sent and now - self.serial_sent[key] < SERIAL_REPEAT_S:
                continue
            self.serial_sent[key] = now
            short = {k: e.get(k) for k in ("rule", "severity", "exe", "uids", "userns", "path") if k in e}
            lines.append("COCALC-HOST-INTEGRITY %s %s\n" % (now_iso(now), json.dumps(short, sort_keys=True)))
        if not lines:
            return
        try:
            fd = os.open(path, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
            try:
                os.write(fd, "".join(lines).encode()[:4096])
            finally:
                os.close(fd)
        except OSError:
            pass

    def status(self, now):
        return {
            "schema": SCHEMA,
            "version": VERSION,
            "started_at": now_iso(self.started_at),
            "heartbeat_at": now_iso(now),
            "scans": self.scans,
            "last_scan_ms": self.last_scan_ms,
            "errors": self.errors,
            "runtime_uid": self.runtime_uid,
            "project_uid_ranges": [list(r) for r in self.project_ranges],
            "placement_rules": [r["name"] for r in self.placement_rules],
            "findings": sorted(self.findings.values(), key=lambda e: e["last_seen"], reverse=True),
            "config": {
                "baseline_at": self.config_baseline_at,
                "files": len(self.config_baseline or {}),
                "changes": sorted(
                    self.config_changes.values(),
                    key=lambda e: (e["last_seen"], e["first_seen"]),
                    reverse=True,
                ),
                "change_count": len(self.config_changes),
                # accepted during package runs (not reported as changes)
                "absorbed": [
                    {"path": path, "at": at}
                    for path, at in sorted(
                        self.config_absorbed.items(), key=lambda kv: kv[1], reverse=True
                    )
                ],
            },
            "inventory": dict(
                sorted(self.inventory.items(), key=lambda kv: kv[1], reverse=True)
            ),
        }

    def write_status(self, now):
        directory = self.args.status_dir
        os.makedirs(directory, mode=0o755, exist_ok=True)
        os.chmod(directory, 0o755)
        tmp = os.path.join(directory, ".status.%d.tmp" % os.getpid())
        with open(tmp, "w") as f:
            json.dump(self.status(now), f, sort_keys=True)
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(directory, "status.json"))
        self.last_write = now

    def step(self, now):
        new = []
        try:
            new += self.scan(now)
            if now - self.last_config >= self.args.config_interval or self.rebaseline:
                self.last_config = now
                new += self.check_config(now)
        except Exception:  # keep watching; the error count is reported
            self.errors += 1
        if new or now - self.last_write >= HEARTBEAT_WRITE_S:
            try:
                self.write_status(now)
            except OSError:
                self.errors += 1
        self.serial(new, now)
        return new


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--runtime-user", required=True)
    parser.add_argument("--status-dir", default="/var/lib/cocalc-host-integrity")
    parser.add_argument("--proc", default="/proc")
    parser.add_argument("--subuid", default="/etc/subuid")
    parser.add_argument("--allowlist", default="/etc/cocalc/host-integrity-allowlist.json")
    parser.add_argument("--bootstrap-state", default="")
    parser.add_argument("--package-state", default="/var/lib/dpkg/status")
    parser.add_argument("--serial", default="/dev/ttyS0")
    parser.add_argument("--interval", type=float, default=2.0)
    parser.add_argument("--config-interval", type=float, default=60.0)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    watcher = Watcher(args)

    def on_hup(_sig, _frame):
        watcher.rebaseline = True

    signal.signal(signal.SIGHUP, on_hup)
    while True:
        now = time.time()
        watcher.step(now)
        if args.once:
            watcher.write_status(now)
            return 0
        time.sleep(args.interval)


if __name__ == "__main__":
    sys.exit(main())
'''


BTRFS_SCRUB_SCRIPT = r'''#!/usr/bin/env python3
"""Scrubs the project-data btrfs filesystem once a period, a little at a time.

Run hourly by a systemd timer, as root. Each run decides from the saved
status whether a scrub is due (once a period after the last completed one; the
first one at a point in the period derived from the machine id, so hosts don't
all scrub at once), and if so starts or resumes it while the host is quiet,
for at most a daily budget of time, at a throttled speed, and only at night
where the host is (00:00-06:00 by default, in the timezone of its cloud zone). btrfs keeps a
cancelled scrub's progress, so a scrub spans as many runs as it needs. The
status, with btrfs's error counters and the files with uncorrectable errors,
is written for the project host to report (its heartbeat reader is a
follow-up).

Scrubbing happens only where the root-owned config enables it
({"enabled": true}); it can also set period_days, grace_days, daily_hours and
speed (bytes/s). Elsewhere the status still says when one would be due."""

import argparse
import calendar
import datetime
import grp
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import time
import urllib.request
import zoneinfo

GIB = 1 << 30
MIB = 1 << 20
# Commands by absolute path (the unit's PATH is minimal too): a root job must
# not pick up a planted binary from an earlier PATH entry.
BTRFS = "/usr/bin/btrfs"
FINDMNT = "/usr/bin/findmnt"
JOURNALCTL = "/usr/bin/journalctl"
# Night where the host physically is: the timezone of its GCP region.
GCP_REGION_TIMEZONES = {
    "us-west1": "America/Los_Angeles",
    "us-west2": "America/Los_Angeles",
    "us-west3": "America/Denver",
    "us-west4": "America/Los_Angeles",
    "us-central1": "America/Chicago",
    "us-south1": "America/Chicago",
    "us-east1": "America/New_York",
    "us-east4": "America/New_York",
    "us-east5": "America/New_York",
    "northamerica-northeast1": "America/Toronto",
    "northamerica-northeast2": "America/Toronto",
    "northamerica-south1": "America/Mexico_City",
    "southamerica-east1": "America/Sao_Paulo",
    "southamerica-west1": "America/Santiago",
    "europe-west1": "Europe/Brussels",
    "europe-west2": "Europe/London",
    "europe-west3": "Europe/Berlin",
    "europe-west4": "Europe/Amsterdam",
    "europe-west6": "Europe/Zurich",
    "europe-west8": "Europe/Rome",
    "europe-west9": "Europe/Paris",
    "europe-west10": "Europe/Berlin",
    "europe-west12": "Europe/Rome",
    "europe-north1": "Europe/Helsinki",
    "europe-north2": "Europe/Stockholm",
    "europe-central2": "Europe/Warsaw",
    "europe-southwest1": "Europe/Madrid",
    "asia-east1": "Asia/Taipei",
    "asia-east2": "Asia/Hong_Kong",
    "asia-northeast1": "Asia/Tokyo",
    "asia-northeast2": "Asia/Tokyo",
    "asia-northeast3": "Asia/Seoul",
    "asia-south1": "Asia/Kolkata",
    "asia-south2": "Asia/Kolkata",
    "asia-southeast1": "Asia/Singapore",
    "asia-southeast2": "Asia/Jakarta",
    "australia-southeast1": "Australia/Sydney",
    "australia-southeast2": "Australia/Melbourne",
    "me-west1": "Asia/Jerusalem",
    "me-central1": "Asia/Qatar",
    "me-central2": "Asia/Riyadh",
    "africa-south1": "Africa/Johannesburg",
}
# A region not listed above: its continent at least.
GCP_PREFIX_TIMEZONES = (
    ("us-", "America/Chicago"),
    ("northamerica-", "America/Toronto"),
    ("southamerica-", "America/Sao_Paulo"),
    ("europe-", "Europe/Berlin"),
    ("asia-", "Asia/Singapore"),
    ("australia-", "Australia/Sydney"),
    ("me-", "Asia/Dubai"),
    ("africa-", "Africa/Johannesburg"),
)
GCP_ZONE_URL = "http://metadata.google.internal/computeMetadata/v1/instance/zone"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MAX_PATH_CHARS = 512
# How long to keep retrying a cancel that fails before leaving the scrub,
# still throttled, to the next run.
CANCEL_GIVE_UP_S = 600
DAY = 86400
STATUS_VERSION = 1
MAX_PATHS = 100
# The default throttle: this share of a disk's read bandwidth (the GCP
# pd-balanced formula bootstrap also uses for I/O limits), or a fixed speed.
SHARE = 0.2
DEFAULT_SPEED = 50 * MIB
COUNTERS = (
    "read_errors",
    "csum_errors",
    "verify_errors",
    "super_errors",
    "malloc_errors",
    "uncorrectable_errors",
    "unverified_errors",
    "corrected_errors",
    "data_bytes_scrubbed",
    "tree_bytes_scrubbed",
)
PATH_RE = re.compile(r"\(path: (.*)\)\s*$")


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def parse_iso(text):
    try:
        return float(calendar.timegm(time.strptime(text, "%Y-%m-%dT%H:%M:%SZ")))
    except (TypeError, ValueError):
        return None


class Host:
    """Everything that touches the system, replaceable in tests."""

    def __init__(self, sysfs="/sys", proc="/proc", machine_id="/etc/machine-id"):
        self.sysfs = sysfs
        self.proc = proc
        self.machine_id_path = machine_id

    def now(self):
        return time.time()

    def sleep(self, seconds):
        time.sleep(seconds)

    def run(self, args):
        p = subprocess.run(args, capture_output=True, text=True, timeout=120)
        return p.returncode, p.stdout, p.stderr

    def read(self, path):
        with open(path, encoding="utf-8") as f:
            return f.read()

    def write(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def read_trusted(self, path):
        """A config file's text, if it is a regular file root owns and only
        root can write; otherwise None."""
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
                return None
            with os.fdopen(os.dup(fd), encoding="utf-8") as f:
                return f.read(1 << 20)
        finally:
            os.close(fd)

    def listdir(self, path):
        try:
            return sorted(os.listdir(path))
        except OSError:
            return []

    def cloud_zone(self):
        """The GCP zone this VM runs in (e.g. us-west2-a), or None."""
        req = urllib.request.Request(GCP_ZONE_URL, headers={"Metadata-Flavor": "Google"})
        try:
            with urllib.request.urlopen(req, timeout=2) as resp:
                return resp.read(256).decode().rsplit("/", 1)[-1].strip() or None
        except (OSError, ValueError):
            return None

    def system_timezone(self):
        try:
            return self.read("/etc/timezone").strip() or None
        except OSError:
            return None

    def machine_id(self):
        try:
            return self.read(self.machine_id_path).strip()
        except OSError:
            return ""


def filesystem(host, mount):
    """(fsid, devices) of the btrfs filesystem at mount, or None."""
    code, out, _ = host.run([FINDMNT, "-n", "-o", "FSTYPE,UUID", "--target", mount])
    parts = out.split()
    if code != 0 or len(parts) != 2 or parts[0] != "btrfs" or not UUID_RE.match(parts[1]):
        return None
    fsid = parts[1]
    base = os.path.join(host.sysfs, "fs", "btrfs", fsid)
    devids = host.listdir(os.path.join(base, "devinfo"))
    names = host.listdir(os.path.join(base, "devices"))
    if not devids:
        return None
    return fsid, {"devids": devids, "names": names}


def device_bytes(host, name):
    try:
        return int(host.read(os.path.join(host.sysfs, "class", "block", name, "size"))) * 512
    except (OSError, ValueError):
        return 0


def balanced_read_bps(size_bytes):
    # bootstrap.py balanced_device_capacity(): physical_read_bps
    return min(240 * MIB, 140 * MIB + (28 * size_bytes * MIB) // (100 * GIB))


def default_speed(host, capacity_path, devices):
    """Bytes/s for scrub_speed_max: a share of the disk's read bandwidth on
    GCP pd-balanced disks, otherwise a fixed speed."""
    try:
        capacity = json.loads(host.read_trusted(capacity_path) or "{}")
    except ValueError:
        capacity = {}
    targets = capacity.get("targets") if isinstance(capacity, dict) else None
    balanced = (
        isinstance(capacity, dict)
        and capacity.get("provider") == "gcp"
        and isinstance(targets, list)
        and bool(targets)
        and all(isinstance(t, dict) and t.get("disk_type") == "balanced" for t in targets)
    )
    sizes = [device_bytes(host, name) for name in devices["names"]]
    if balanced and sizes and all(sizes):
        return max(MIB, int(min(balanced_read_bps(s) for s in sizes) * SHARE))
    return DEFAULT_SPEED


def valid_timezone(name):
    try:
        return zoneinfo.ZoneInfo(name) if isinstance(name, str) and name else None
    except (zoneinfo.ZoneInfoNotFoundError, ValueError):
        return None


def zone_timezone(zone):
    region = zone.rsplit("-", 1)[0] if zone and zone.count("-") >= 2 else zone
    if region in GCP_REGION_TIMEZONES:
        return GCP_REGION_TIMEZONES[region]
    for prefix, tz in GCP_PREFIX_TIMEZONES:
        if region and region.startswith(prefix):
            return tz
    return None


def host_timezone(host, override):
    """(tzinfo, name, source, warning) for when night is, where the host is."""
    tz = valid_timezone(override)
    if tz:
        return tz, override, "config", None
    zone = host.cloud_zone()
    name = zone_timezone(zone) if zone else None
    if valid_timezone(name):
        return valid_timezone(name), name, "zone %s" % zone, None
    name = host.system_timezone()
    if name not in (None, "Etc/UTC", "UTC") and valid_timezone(name):
        return valid_timezone(name), name, "system", None
    return datetime.timezone.utc, "UTC", "fallback", "host location unknown: night is UTC"


def night_window(now, tz, start_hour, hours):
    """(start, end) timestamps of the night window containing now, or of the
    next one if now is outside any."""
    local = datetime.datetime.fromtimestamp(now, tz)
    for days in (-1, 0, 1):
        day = (local + datetime.timedelta(days=days)).date()
        start_local = datetime.datetime(day.year, day.month, day.day, start_hour, tzinfo=tz)
        # wall-clock hours: the window keeps its local times across DST
        start = start_local.timestamp()
        end = (start_local + datetime.timedelta(hours=hours)).timestamp()
        if now < end:
            return start, end
    return start, end


def pressure(host):
    """The io 'full' share over the last minute, in percent (100 if unknown)."""
    try:
        for line in host.read(os.path.join(host.proc, "pressure", "io")).splitlines():
            if line.startswith("full "):
                for field in line.split():
                    if field.startswith("avg60="):
                        return float(field[len("avg60="):])
    except (OSError, ValueError):
        pass
    return 100.0


def scrub_status(host, mount):
    """btrfs scrub status -R as a dict: 'status' (finished, running,
    interrupted, aborted, none, or unknown when it can't be read) and the raw
    counters."""
    try:
        code, out, _ = host.run([BTRFS, "scrub", "status", "-R", mount])
    except Exception:
        code, out = 1, ""
    result = {"status": "unknown"}
    seen = set()
    if code != 0:
        return result
    result["status"] = "none"
    for line in out.splitlines():
        key, sep, value = line.strip().partition(":")
        if not sep:
            continue
        key = key.strip().lower().replace(" ", "_")
        value = value.strip()
        seen.add(key)
        if key == "status":
            result["status"] = value.split()[0].lower() if value else "none"
        elif key in COUNTERS:
            try:
                result[key] = int(value.split()[0])
            except (IndexError, ValueError):
                pass
    if "no stats available" in out:
        result["status"] = "none"
    elif "status" not in seen:
        # older btrfs-progs: the state is only in the plain output
        _, plain, _ = host.run([BTRFS, "scrub", "status", mount])
        for line in plain.splitlines():
            key, sep, value = line.strip().partition(":")
            if sep and key.strip().lower() == "status" and value.strip():
                result["status"] = value.split()[0].lower()
    return result


def error_paths(host, since):
    """Files the kernel named while scrubbing, for errors it couldn't fix."""
    # kernel messages from every boot (-k means this boot only): a scrub
    # resumed after a reboot counts errors found before it
    code, out, _ = host.run(
        [JOURNALCTL, "_TRANSPORT=kernel", "--no-pager", "-o", "cat", "--since", "@%d" % int(since)]
    )
    if code != 0:
        return [], False
    paths = []
    for line in out.splitlines():
        if "BTRFS" not in line or "error" not in line:
            continue
        m = PATH_RE.search(line)
        # user-controlled names: bounded, and shown only as text
        path = m.group(1)[:MAX_PATH_CHARS] if m else None
        if path and path not in paths:
            paths.append(path)
    return paths[:MAX_PATHS], len(paths) > MAX_PATHS


def cancel(host, mount):
    """Cancels the scrub; True once its status confirms it no longer runs."""
    try:
        host.run([BTRFS, "scrub", "cancel", mount])
    except Exception:
        pass
    for _ in range(5):
        # confirmed only by a status read that worked
        if scrub_status(host, mount)["status"] not in ("running", "unknown"):
            return True
        host.sleep(1)
    return False


def knob_paths(host, fsid, devices):
    return {
        os.path.join(host.sysfs, "fs", "btrfs", fsid, "devinfo", devid, "scrub_speed_max")
        for devid in devices["devids"]
    }


KNOB_VALUE_RE = re.compile(r"^[0-9]{1,20}$")


def kept_values(kept, knobs):
    """The saved throttle values to restore: only this filesystem's knobs, and
    only numbers (the status file must not be a way to write elsewhere)."""
    if not isinstance(kept, dict):
        return {}
    return {
        k: v
        for k, v in kept.items()
        if k in knobs and isinstance(v, str) and KNOB_VALUE_RE.match(v)
    }


def read_speeds(host, knobs):
    """The knobs' current values (decimal strings), without changing them."""
    values = {}
    for path in sorted(knobs):
        try:
            value = host.read(path).strip()
        except OSError:
            continue
        if KNOB_VALUE_RE.match(value):
            values[path] = value
    return values


def set_speed(host, knobs, speed):
    """Sets scrub_speed_max on each knob (whose old values are saved first);
    True only if every one of them reads back the cap."""
    capped = True
    for path in sorted(knobs):
        try:
            host.write(path, "%d" % speed)
            capped = capped and host.read(path).strip() == "%d" % speed
        except OSError:
            capped = False
    return capped


def restore_speed(host, previous):
    """Puts the saved values back; returns those it couldn't write."""
    failed = {}
    for path, value in previous.items():
        try:
            host.write(path, value or "0")
        except OSError:
            failed[path] = value
    return failed


class StatusDir:
    """The status directory and file: owned by root, readable by the project
    host's group only (the status names customer files), never through a
    symlink."""

    NAME = "status.json"

    def __init__(self, path, gid):
        self.gid = gid
        try:
            os.mkdir(path, 0o750)
        except FileExistsError:
            pass
        self.fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        os.fchown(self.fd, os.geteuid(), gid)
        os.fchmod(self.fd, 0o750)

    def load(self):
        try:
            fd = os.open(self.NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=self.fd)
        except OSError:
            return {}
        try:
            with os.fdopen(fd, encoding="utf-8") as f:
                data = json.load(f)
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}

    def save(self, status):
        tmp = "%s.%d.tmp" % (self.NAME, os.getpid())
        try:
            os.unlink(tmp, dir_fd=self.fd)
        except FileNotFoundError:
            pass
        fd = os.open(
            tmp,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o640,
            dir_fd=self.fd,
        )
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            os.fchown(f.fileno(), os.geteuid(), self.gid)
            os.fchmod(f.fileno(), 0o640)
            json.dump(status, f, indent=2, sort_keys=True)
            f.write("\n")
        os.replace(tmp, self.NAME, src_dir_fd=self.fd, dst_dir_fd=self.fd)


def due_at(status, host, period_s, now, next_due=None):
    """When the next scrub is due: a period after the last completed one; the
    first one, at a point in the first period from the machine's id. A
    configured next_due brings it forward once: it counts only until a scrub
    completes after it."""
    last = (status.get("last_completed") or {}).get("finished_at")
    last_ts = parse_iso(last) if last else None
    if last_ts is not None:
        due = last_ts + period_s
    else:
        first_seen = parse_iso(status.get("first_seen_at")) or now
        digest = hashlib.sha256(host.machine_id().encode()).digest()
        offset = int.from_bytes(digest[:8], "big") % max(1, int(period_s))
        due = first_seen + offset
    if next_due is not None and (last_ts is None or last_ts < next_due):
        due = min(due, next_due)
    return due


# Settings the config may set, within bounds, so even a wrong config can't
# make the scrub hog the disk.
CONFIG_KEYS = {
    "period_days": (float, 1, 365),
    "grace_days": (float, 0, 60),
    "daily_hours": (float, 0.25, 24),
    "speed": (int, MIB, 512 * MIB),
    "night_start_hour": (int, 0, 23),
    "night_hours": (float, 1, 24),
}


def apply_config(args, host):
    """True if scrubbing is enabled; settings in the config override args. A
    config that isn't root's alone counts as absent."""
    try:
        config = json.loads(host.read_trusted(args.config) or "null")
    except ValueError:
        return False
    if not isinstance(config, dict):
        return False
    for key, (kind, low, high) in CONFIG_KEYS.items():
        value = config.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and low <= value <= high:
            setattr(args, key, kind(value))
    if isinstance(config.get("timezone"), str):
        args.timezone = config["timezone"]
    # one scrub due at this time (a pilot, say), unless one completed since
    next_due = parse_iso(config.get("next_due")) if isinstance(config.get("next_due"), str) else None
    if next_due is not None:
        args.next_due = next_due
    return config.get("enabled") is True


def run(args, host, store):
    enabled = apply_config(args, host)
    status = store.load()
    now = host.now()
    status.setdefault("version", STATUS_VERSION)
    status.setdefault("first_seen_at", iso(now))
    status["mount"] = args.mount
    period_s = args.period_days * DAY
    fs = filesystem(host, args.mount)
    if fs is None:
        status.update(state="unsupported", reason="not a btrfs filesystem", updated_at=iso(now))
        store.save(status)
        return 0
    fsid, devices = fs
    if status.get("fsid") not in (None, fsid):
        # a new filesystem at the mount: what was scrubbed is gone
        for key in ("last_completed", "current", "overdue_since", "runtime_day", "runtime_today_s"):
            status.pop(key, None)
        status["first_seen_at"] = iso(now)
    status["fsid"] = fsid
    due = due_at(status, host, period_s, now, args.next_due)
    status["due_at"] = iso(due)
    current = status.get("current")
    tz, tz_name, tz_source, tz_warning = host_timezone(host, args.timezone)
    window_start, window_end = night_window(now, tz, args.night_start_hour, args.night_hours)
    # The daily budget is per night (one per local day), not per UTC day: a
    # night that crosses 00:00 UTC is still one budget.
    day = iso(window_start)
    if status.get("runtime_day") != day:
        status["runtime_day"], status["runtime_today_s"] = day, 0
    budget_s = args.daily_hours * 3600 - status.get("runtime_today_s", 0)
    status["night"] = {
        "timezone": tz_name,
        "source": tz_source,
        "start": iso(window_start),
        "end": iso(window_end),
    }
    if tz_warning:
        status["night"]["warning"] = tz_warning
    in_night = window_start <= now < window_end
    st = scrub_status(host, args.mount)
    if st["status"] == "unknown":
        return_unknown = True
    else:
        return_unknown = False
    # Ours only if a run was watching it (phase "running") and died without
    # confirming a cancel (SIGKILL, a crash). After a confirmed cancel
    # (phase "interrupted"), a running scrub was started by someone else.
    orphan = (
        current is not None
        and current.get("phase") == "running"
        and st["status"] == "running"
    )

    knobs = knob_paths(host, fsid, devices)

    def restore_kept_throttle():
        # a throttle a run had to leave on, with the values it replaced
        failed = restore_speed(host, kept_values(status.pop("throttle_restore", None), knobs))
        if failed:
            status["throttle_restore"] = failed  # the next run tries again

    def stop_orphan():
        """False if our scrub runs on: it couldn't be cancelled."""
        if not orphan:
            return True
        if not cancel(host, args.mount):
            return False
        current["phase"] = "interrupted"
        restore_kept_throttle()
        return True

    def leave(state, reason):
        # a scrub this service won't watch now must not run on unwatched
        if not stop_orphan():
            return finish("error", "the scrub could not be cancelled; throttle kept")
        return finish(state, reason)

    if return_unknown:
        status["state"], status["reason"] = "error", "btrfs scrub status unavailable"
        status["updated_at"] = iso(now)
        store.save(status)
        return 0
    if not orphan and "throttle_restore" in status:
        # no scrub of ours runs any more: put the kept throttle back now
        restore_kept_throttle()

    def settle(state, reason=None):
        status["state"] = state
        if reason:
            status["reason"] = reason
        else:
            status.pop("reason", None)
        if host.now() > due + args.grace_days * DAY and state != "idle":
            status.setdefault("overdue_since", iso(due + args.grace_days * DAY))
            # an error (a scrub that couldn't be cancelled, say) stays one
            if state == "paused":
                status["state"] = "overdue"
        status["updated_at"] = iso(host.now())

    def finish(state, reason=None):
        settle(state, reason)
        store.save(status)
        return 0

    def complete(st, started_at):
        errors = {k: st.get(k, 0) for k in COUNTERS}
        paths, truncated = [], False
        if errors["uncorrectable_errors"] or errors["csum_errors"] or errors["read_errors"]:
            paths, truncated = error_paths(host, parse_iso(started_at) or now)
        finished = host.now()
        status["last_completed"] = {
            "started_at": started_at,
            "finished_at": iso(finished),
            "errors": errors,
            "error_paths": paths,
            "error_paths_truncated": truncated,
        }
        status["current"] = None
        status["due_at"] = iso(finished + period_s)
        status.pop("overdue_since", None)
        status["state"] = "idle"
        status.pop("reason", None)
        status["updated_at"] = iso(finished)
        store.save(status)
        return 0

    if current is not None and st["status"] == "finished":
        if current.get("launched", True):
            # finished after the last run stopped watching it
            return complete(st, current.get("started_at"))
        # saved just before a start or resume that never ran: the stats are
        # the previous scrub's, so this one is still to do
        status["current"] = current = None
    if not enabled:
        if not stop_orphan():
            return finish("error", "the scrub could not be cancelled; throttle kept")
        status["state"], status["reason"] = "disabled", "not enabled on this host"
        status["updated_at"] = iso(now)
        store.save(status)
        return 0
    if current is None and now < due:
        return finish("idle", "not due")
    if not in_night:
        return leave("paused", "outside the night window")
    if budget_s <= 0:
        return leave("paused", "daily time budget used")
    if pressure(host) > args.resume_below:
        return leave("paused", "host I/O pressure")

    if not orphan and st["status"] == "running":
        # someone else's scrub (an admin's, say): leave it alone
        return finish("paused", "a scrub not started by this service is running")

    speed = args.speed or default_speed(host, args.capacity, devices)
    status["speed_max_bytes"] = speed
    kept = kept_values(status.pop("throttle_restore", None), knobs)
    previous = read_speeds(host, knobs)
    if kept:
        # the knobs hold our own throttle (our scrub's, or one a restore
        # couldn't undo): restore what it replaced
        previous.update(kept)
    # Saved before any knob changes: whenever a run dies from here on (even
    # by SIGKILL), a later run puts these values back.
    status["throttle_restore"] = previous
    store.save(status)
    started = host.now()
    # Until the loop below sees the scrub end or cancels it, leaving any other
    # way (an exception, SIGTERM from systemd) cancels it: a scrub never runs
    # without this service watching its pressure and time budget.
    supervising = False
    try:
        if not (knobs and set(previous) == knobs and set_speed(host, knobs, speed)):
            # The cap is the scrub's only throttle: no scrub runs unless every
            # device has it (and its old value saved to restore).
            supervising = orphan  # one of ours that runs on is cancelled
            return finish("error", "the scrub speed could not be capped")
        if orphan:
            # watch it again, throttled
            current["launched"] = True
            supervising = True
        else:
            before = dict(current) if current is not None else None
            # recorded before the scrub runs, so a run killed from here on
            # leaves it adoptable
            current = dict(current or {"started_at": iso(started)})
            current["phase"] = "running"
            # until start or resume works, a "finished" status is the last
            # scrub's, not this one's
            current["launched"] = False
            status["current"] = current
            store.save(status)
            supervising = True
            resumed = False
            if before is not None:
                code, _, _ = host.run([BTRFS, "scrub", "resume", args.mount])
                resumed = code == 0
            if not resumed:
                current["started_at"] = iso(started)
                code, _, err = host.run([BTRFS, "scrub", "start", args.mount])
                if code != 0:
                    supervising = False
                    status["current"] = before
                    return finish("error", "btrfs scrub start failed: %s" % err.strip()[:300])
            current["launched"] = True
        status["current"] = current
        status["state"] = "running"
        store.save(status)
        reason = None
        failed_cancels = 0
        accounted = started
        while True:
            host.sleep(args.poll_seconds)
            st = scrub_status(host, args.mount)
            elapsed = host.now() - started
            # counted as it goes: a SIGTERM (or worse) doesn't reset the day
            status["runtime_today_s"] = status.get("runtime_today_s", 0) + int(host.now() - accounted)
            accounted = host.now()
            if st["status"] != "unknown":
                current["data_bytes_scrubbed"] = st.get("data_bytes_scrubbed", 0)
            store.save(status)
            if st["status"] == "finished":
                supervising = False
                break
            # "unknown": it may still run, so it is watched as running
            if st["status"] not in ("running", "unknown"):
                supervising = False
                current["phase"] = "interrupted"
                reason = "scrub stopped (%s)" % st["status"]
                break
            if pressure(host) > args.pause_above:
                reason = "host I/O pressure"
            elif elapsed >= budget_s:
                reason = "daily time budget used"
            elif host.now() >= window_end:
                reason = "outside the night window"
            else:
                continue
            if not cancel(host, args.mount):
                # still running: keep watching it (and its throttle) a while,
                # then leave it to the next run, throttled
                failed_cancels += 1
                reason = None
                if failed_cancels * args.poll_seconds >= CANCEL_GIVE_UP_S:
                    break
                continue
            supervising = False
            current["phase"] = "interrupted"
            break
        if supervising:
            return 0  # couldn't stop it: finally reports it and keeps the throttle
        if reason is not None:
            return finish("paused", reason)
        return complete(st, current.get("started_at"))
    finally:
        if supervising:
            if cancel(host, args.mount):
                supervising = False
                if status.get("current"):
                    status["current"]["phase"] = "interrupted"
                if status.get("state") == "running":
                    # stopped here: not left reported as running until the
                    # next run (an error set before stays one)
                    settle("paused", "the scrub was stopped as this run ended")
            else:
                # it runs on: leave its throttle (throttle_restore stays), and
                # the next run adopts it
                status["state"] = "error"
                status["reason"] = "the scrub could not be cancelled; throttle kept"
        if not supervising:
            failed = restore_speed(host, previous)
            if failed:
                status["throttle_restore"] = failed  # the next run tries again
            else:
                status.pop("throttle_restore", None)
        try:
            store.save(status)
        except OSError:
            pass


def main(argv=None, host=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--mount", default="/mnt/cocalc")
    p.add_argument("--status-dir", default="/var/lib/cocalc-btrfs-scrub")
    p.add_argument("--status-group", default="", help="group that may read the status")
    p.add_argument("--capacity", default="/etc/cocalc/project-io-capacity.json")
    p.add_argument("--config", default="/etc/cocalc/btrfs-scrub.json")
    p.add_argument("--period-days", type=float, default=30)
    p.add_argument("--grace-days", type=float, default=7)
    p.add_argument("--daily-hours", type=float, default=6)
    p.add_argument("--speed", type=int, default=0, help="bytes/s (default: derived)")
    p.add_argument("--resume-below", type=float, default=2.0, help="io full avg60 %%")
    p.add_argument("--pause-above", type=float, default=5.0, help="io full avg60 %%")
    p.add_argument("--poll-seconds", type=float, default=60)
    p.add_argument("--timezone", default="", help="IANA name (default: from the cloud zone)")
    p.add_argument("--night-start-hour", type=int, default=0)
    p.add_argument("--night-hours", type=float, default=6)
    p.set_defaults(next_due=None)
    args = p.parse_args(argv)
    try:
        gid = grp.getgrnam(args.status_group).gr_gid if args.status_group else os.getegid()
    except KeyError:
        gid = os.getegid()
    # systemd stops a run with SIGTERM (stop, or the start timeout): exit
    # through finally, which cancels a scrub this run supervises.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    return run(args, host or Host(), StatusDir(args.status_dir, gid))


if __name__ == "__main__":
    sys.exit(main())
'''


def configure_btrfs_scrub(
    cfg: BootstrapConfig,
    *,
    script_path: Path = Path("/usr/local/libexec/cocalc-btrfs-scrub"),
    service_path: Path = Path("/etc/systemd/system/cocalc-btrfs-scrub.service"),
    timer_path: Path = Path("/etc/systemd/system/cocalc-btrfs-scrub.timer"),
) -> None:
    """An hourly root check that scrubs the project data filesystem once a
    period, throttled, while the host is quiet (BTRFS_SCRUB_SCRIPT). It only
    scrubs where /etc/cocalc/btrfs-scrub.json enables it; its status (which
    names files with errors) is readable by the runtime user's group only."""
    log_line(cfg, "bootstrap: configuring btrfs scrub")

    def current(path: Path) -> str | None:
        try:
            return path.read_text(encoding="utf-8")
        except OSError:
            return None

    if current(script_path) != BTRFS_SCRUB_SCRIPT:
        text_write_atomic(script_path, BTRFS_SCRUB_SCRIPT, default_mode=0o755)
    os.chmod(script_path, 0o755)
    status_group = shlex.quote(cfg.ssh_user or "root")
    service = f"""[Unit]
Description=CoCalc btrfs scrub of the project data filesystem
ConditionPathIsExecutable={script_path}
ConditionPathIsMountPoint=/mnt/cocalc

[Service]
Type=oneshot
Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/bin/python3 -I {script_path} --mount /mnt/cocalc --status-dir /var/lib/cocalc-btrfs-scrub --status-group {status_group}
UMask=0027
Nice=10
# the script bounds a run (its daily budget and night window, 24 h at most,
# counted as it goes); a stop or timeout sends SIGTERM, on which it cancels
# the scrub it is watching
TimeoutStartSec=25h
NoNewPrivileges=yes
PrivateTmp=yes
# not strict: btrfs scrub writes /var/lib/btrfs
ProtectSystem=full
ProtectHome=yes
ProtectKernelModules=yes
RestrictSUIDSGID=yes
"""
    timer = """[Unit]
Description=Hourly check for a due btrfs scrub

[Timer]
OnCalendar=hourly
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
"""
    for path, text in ((service_path, service), (timer_path, timer)):
        if current(path) != text:
            text_write_atomic(path, text)
    run_cmd(
        cfg,
        ["systemctl", "daemon-reload"],
        "reload systemd btrfs scrub units",
        timeout=30,
    )
    run_cmd(
        cfg,
        ["systemctl", "enable", "--now", "cocalc-btrfs-scrub.timer"],
        "enable btrfs scrub timer",
        timeout=30,
    )


def configure_host_integrity_watch(
    cfg: BootstrapConfig,
    *,
    script_path: Path = Path("/usr/local/libexec/cocalc-host-integrity"),
    service_path: Path = Path(
        "/etc/systemd/system/cocalc-host-integrity.service"
    ),
) -> None:
    """A root service that reports where the runtime user's processes and its
    container uid ranges run, and changes to host configuration. The status
    lives in a root-owned directory (StateDirectory) that the project host
    reads into its heartbeat."""
    log_line(cfg, "bootstrap: configuring host integrity watcher")

    def current(path: Path) -> str | None:
        try:
            return path.read_text(encoding="utf-8")
        except OSError:
            return None

    changed = current(script_path) != HOST_INTEGRITY_WATCH_SCRIPT
    if changed:
        text_write_atomic(
            script_path, HOST_INTEGRITY_WATCH_SCRIPT, default_mode=0o755
        )
    os.chmod(script_path, 0o755)
    args = " ".join(
        shlex.quote(part)
        for part in [
            "/usr/bin/python3",
            "-I",
            str(script_path),
            "--runtime-user",
            cfg.ssh_user,
            "--status-dir",
            "/var/lib/cocalc-host-integrity",
            "--bootstrap-state",
            str(bootstrap_state_path(cfg)),
        ]
    )
    service = f"""[Unit]
Description=CoCalc project-host integrity watcher
ConditionPathIsExecutable={script_path}

[Service]
Type=simple
ExecStart={args}
ExecReload=/bin/kill -HUP $MAINPID
Restart=always
RestartSec=5
StateDirectory=cocalc-host-integrity
StateDirectoryMode=0755
UMask=0022
Nice=10
CPUQuota=10%
MemoryMax=128M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
"""
    if current(service_path) != service:
        text_write_atomic(service_path, service)
        changed = True
    run_cmd(
        cfg,
        ["systemctl", "daemon-reload"],
        "reload systemd host integrity unit",
        timeout=30,
    )
    # A changed script or unit takes effect now; an unchanged running watcher
    # keeps its findings and inventory.
    run_cmd(
        cfg,
        [
            "systemctl",
            "restart" if changed else "start",
            "cocalc-host-integrity.service",
        ],
        "start host integrity watcher",
        timeout=30,
    )
    run_cmd(
        cfg,
        ["systemctl", "enable", "cocalc-host-integrity.service"],
        "enable host integrity watcher",
        timeout=30,
    )


RSYSLOG_LOGROTATE_CONTENT = """/var/log/syslog
/var/log/mail.log
/var/log/kern.log
/var/log/auth.log
/var/log/user.log
/var/log/cron.log
{
    daily
    rotate 3
    maxsize 256M
    missingok
    notifempty
    compress
    sharedscripts
    postrotate
        /usr/lib/rsyslog/rsyslog-rotate
    endscript
}
"""

RSYSLOG_EMERGENCY_WALL_RE = re.compile(
    r"^(?P<indent>[ \t]*)(?P<rule>\*\.emerg[ \t]+:omusrmsg:\*[ \t]*(?:#.*)?)$",
    re.MULTILINE,
)
RSYSLOG_CONSOLE_OUTPUT_RE = re.compile(
    r"^(?P<indent>[ \t]*)(?P<rule>[^#\s][^\n]*[ \t]+-?/dev/console[ \t]*(?:#.*)?)$",
    re.MULTILINE,
)
RSYSLOG_HEADLESS_OUTPUT_COMMENT = (
    "# CoCalc headless hosts retain emergency messages in syslog and journald."
)


def disable_rsyslog_headless_outputs(config_dir: Path) -> bool:
    changed = False
    for config_path in sorted(config_dir.glob("*.conf")):
        changed = disable_rsyslog_headless_outputs_in_file(config_path) or changed
    return changed


def disable_rsyslog_headless_outputs_in_file(config_path: Path) -> bool:
    try:
        content = config_path.read_text(encoding="utf-8")
    except OSError:
        return False

    def comment_rule(match: re.Match[str]) -> str:
        indent = match.group("indent")
        rule = match.group("rule").rstrip()
        return (
            f"{indent}{RSYSLOG_HEADLESS_OUTPUT_COMMENT}\n"
            f"{indent}# {rule}"
        )

    updated, wall_count = RSYSLOG_EMERGENCY_WALL_RE.subn(comment_rule, content)
    updated, console_count = RSYSLOG_CONSOLE_OUTPUT_RE.subn(
        comment_rule, updated
    )
    if wall_count + console_count == 0:
        return False
    config_path.write_text(updated, encoding="utf-8")
    return True


def configure_rsyslog_limits(
    cfg: BootstrapConfig,
    *,
    logrotate_path: Path = Path("/etc/logrotate.d/rsyslog"),
    rsyslog_config_dir: Path = Path("/etc/rsyslog.d"),
) -> None:
    if not logrotate_path.parent.exists():
        return
    log_line(cfg, "bootstrap: configuring classic system log limits")
    try:
        logrotate_changed = (
            logrotate_path.read_text(encoding="utf-8")
            != RSYSLOG_LOGROTATE_CONTENT
        )
    except OSError:
        logrotate_changed = True
    if logrotate_changed:
        logrotate_path.write_text(RSYSLOG_LOGROTATE_CONTENT, encoding="utf-8")
    headless_outputs_changed = disable_rsyslog_headless_outputs(
        rsyslog_config_dir
    )
    if not logrotate_changed and not headless_outputs_changed:
        log_line(cfg, "bootstrap: classic system log limits already current")
        return
    if shutil.which("systemctl") is None:
        return
    if logrotate_changed:
        run_best_effort(
            cfg,
            ["systemctl", "start", "--no-block", "logrotate.service"],
            "queue classic system log rotation",
            timeout=15,
        )
    if headless_outputs_changed:
        run_best_effort(
            cfg,
            ["systemctl", "restart", "--no-block", "rsyslog.service"],
            "queue rsyslog restart after disabling interactive delivery",
            timeout=15,
        )


ALGIF_AEAD_DISABLE_CONF = (
    'install algif_aead /bin/false\n'
)

def configure_kernel_module_hardening(
    cfg: BootstrapConfig,
    *,
    modprobe_dir: Path = Path("/etc/modprobe.d"),
) -> None:
    log_line(cfg, "bootstrap: disabling algif_aead kernel module")
    modprobe_dir.mkdir(parents=True, exist_ok=True)
    conf = modprobe_dir / "disable-algif-aead.conf"
    conf.write_text(ALGIF_AEAD_DISABLE_CONF, encoding="utf-8")
    run_best_effort(cfg, ["rmmod", "algif_aead"], "unload algif_aead")


KERNEL_HARDENING_SYSCTL_CONF_NAME = "92-cocalc-project-host-hardening.conf"
# Set on every project host. io_uring is a large kernel attack surface that
# nothing on the host needs: io_uring_setup then fails with EPERM and libuv
# (which creates a ring when an event loop starts) falls back to epoll;
# project containers already get ENOSYS from seccomp. The setting only refuses
# new rings, so it is applied before the project-host stack starts: here,
# before every daemon start in the root helper, and at boot by systemd-sysctl.
# userfaultfd stays limited to privileged users.
KERNEL_HARDENING_SYSCTLS: dict[str, int] = {
    "kernel.io_uring_disabled": 2,
    "vm.unprivileged_userfaultfd": 0,
}
# Checked but not written: the supported images' defaults are at least this
# strict, and writing these values could lower a stricter default (Ubuntu uses
# unprivileged_bpf_disabled=2 and perf_event_paranoid=4).
KERNEL_HARDENING_MINIMUMS: dict[str, int] = {
    "kernel.apparmor_restrict_unprivileged_userns": 1,
    "kernel.unprivileged_bpf_disabled": 1,
    "kernel.perf_event_paranoid": 3,
}


def kernel_hardening_sysctl_conf() -> str:
    lines = [
        "# Managed by CoCalc project-host: kernel attack surface reduction.",
        *(f"{key} = {value}" for key, value in KERNEL_HARDENING_SYSCTLS.items()),
    ]
    return "\n".join(lines) + "\n"


def kernel_hardening_problems(proc_sys: Path = Path("/proc/sys")) -> list[str]:
    problems: list[str] = []

    def read(key: str) -> int | None:
        try:
            return int(
                (proc_sys / key.replace(".", "/")).read_text(encoding="utf-8").strip()
            )
        except (OSError, ValueError):
            return None

    for key, value in KERNEL_HARDENING_SYSCTLS.items():
        actual = read(key)
        # A larger value is stricter for io_uring_disabled; userfaultfd must be 0.
        ok = actual is not None and (
            actual == 0 if value == 0 else actual >= value
        )
        if not ok:
            problems.append(f"{key}={actual if actual is not None else 'missing'} (want {value})")
    for key, minimum in KERNEL_HARDENING_MINIMUMS.items():
        actual = read(key)
        if actual is None or actual < minimum:
            problems.append(
                f"{key}={actual if actual is not None else 'missing'} (want >= {minimum})"
            )
    return problems


def configure_kernel_sysctl_hardening(
    cfg: BootstrapConfig,
    *,
    sysctl_dir: Path = Path("/etc/sysctl.d"),
    proc_sys: Path = Path("/proc/sys"),
) -> None:
    log_line(cfg, "bootstrap: configuring kernel hardening sysctls")
    sysctl_dir.mkdir(parents=True, exist_ok=True)
    conf = sysctl_dir / KERNEL_HARDENING_SYSCTL_CONF_NAME
    conf.write_text(kernel_hardening_sysctl_conf(), encoding="utf-8")
    os.chmod(conf, 0o644)
    # -e: a kernel without one of these keys must not fail the host.
    run_best_effort(cfg, ["sysctl", "-e", "-p", str(conf)], "sysctl kernel hardening")
    # Warn rather than fail: the host-agent reports the same checks in its
    # metrics, and the hub's admin health raises them.
    for problem in kernel_hardening_problems(proc_sys):
        log_line(cfg, f"bootstrap: WARNING kernel hardening drift: {problem}")


def configure_kernel_key_limits(
    cfg: BootstrapConfig,
    *,
    sysctl_dir: Path = Path("/etc/sysctl.d"),
) -> None:
    log_line(cfg, "bootstrap: configuring kernel key quotas for rootless containers")
    sysctl_dir.mkdir(parents=True, exist_ok=True)
    conf = sysctl_dir / "60-cocalc-project-host-keyring.conf"
    conf.unlink(missing_ok=True)
    run_best_effort(cfg, ["sysctl", "-w", "kernel.keys.maxkeys=20000"], "sysctl kernel.keys.maxkeys")
    run_best_effort(cfg, ["sysctl", "-w", "kernel.keys.maxbytes=25000000"], "sysctl kernel.keys.maxbytes")


def configure_inotify_limits(
    cfg: BootstrapConfig,
    *,
    sysctl_dir: Path = Path("/etc/sysctl.d"),
) -> None:
    log_line(cfg, "bootstrap: configuring inotify limits for project workloads")
    sysctl_dir.mkdir(parents=True, exist_ok=True)
    conf = sysctl_dir / "60-cocalc-project-host-inotify.conf"
    conf.unlink(missing_ok=True)
    run_best_effort(
        cfg,
        ["sysctl", "-w", "fs.inotify.max_user_instances=8192"],
        "sysctl fs.inotify.max_user_instances",
    )
    run_best_effort(
        cfg,
        ["sysctl", "-w", "fs.inotify.max_user_watches=2097152"],
        "sysctl fs.inotify.max_user_watches",
    )
    run_best_effort(
        cfg,
        ["sysctl", "-w", "fs.inotify.max_queued_events=65536"],
        "sysctl fs.inotify.max_queued_events",
    )


def detect_public_ip(cfg: BootstrapConfig) -> str | None:
    for url in ("https://api.ipify.org", "https://ifconfig.me"):
        try:
            log_line(cfg, f"bootstrap: detecting public IP via {url}")
            with urllib.request.urlopen(url, timeout=10) as resp:
                value = resp.read().decode("utf-8").strip()
            if value:
                return value
        except Exception:
            continue
    log_line(cfg, "bootstrap: could not determine public IP")
    return None


def substitute_public_ip(cfg: BootstrapConfig) -> None:
    if not any("$PUBLIC_IP" in line for line in cfg.env_lines):
        return
    public_ip = detect_public_ip(cfg)
    if not public_ip:
        return
    cfg.env_lines[:] = [line.replace("$PUBLIC_IP", public_ip) for line in cfg.env_lines]


def enable_userns(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: enabling unprivileged user namespaces")
    run_best_effort(cfg, ["sysctl", "-w", "kernel.unprivileged_userns_clone=1"], "sysctl userns")


def ensure_runtime_user(cfg: BootstrapConfig) -> None:
    user = cfg.ssh_user
    if not user or user == "root":
        return
    desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
    try:
        group = grp.getgrnam(user)
        if group.gr_gid != desired_gid:
            raise RuntimeError(
                f"runtime group {user} has gid {group.gr_gid}, expected {desired_gid}; reprovision the host"
            )
    except KeyError:
        try:
            existing = grp.getgrgid(desired_gid)
            raise RuntimeError(
                f"runtime gid {desired_gid} is already owned by group {existing.gr_name}; reprovision the host"
            )
        except KeyError:
            log_line(cfg, f"bootstrap: creating runtime group {user} gid={desired_gid}")
            run_cmd(
                cfg,
                ["groupadd", "-g", str(desired_gid), user],
                "create runtime group",
            )
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        try:
            existing = pwd.getpwuid(desired_uid)
            raise RuntimeError(
                f"runtime uid {desired_uid} is already owned by user {existing.pw_name}; reprovision the host"
            )
        except KeyError:
            log_line(cfg, f"bootstrap: creating runtime user {user} uid={desired_uid} gid={desired_gid}")
            run_cmd(
                cfg,
                [
                    "useradd",
                    "-m",
                    "-u",
                    str(desired_uid),
                    "-g",
                    str(desired_gid),
                    "-s",
                    "/bin/bash",
                    user,
                ],
                "create runtime user",
            )
        pw = pwd.getpwnam(user)
    if pw.pw_uid != desired_uid or pw.pw_gid != desired_gid:
        raise RuntimeError(
            f"runtime user {user} has uid/gid {pw.pw_uid}:{pw.pw_gid}, expected {desired_uid}:{desired_gid}; reprovision the host"
        )
    home = pw.pw_dir or f"/home/{user}"
    Path(home).mkdir(parents=True, exist_ok=True)
    run_best_effort(cfg, ["chown", f"{user}:{user}", home], "chown runtime home")


def parse_subid_entries(path: Path) -> tuple[list[str], list[tuple[str, int, int]]]:
    if path.exists():
        raw_lines = path.read_text(encoding="utf-8").splitlines()
    else:
        raw_lines = []
    entries: list[tuple[str, int, int]] = []
    for line in raw_lines:
        parts = line.split(":")
        if len(parts) != 3:
            continue
        name = parts[0].strip()
        try:
            start = int(parts[1])
            length = int(parts[2])
        except ValueError:
            continue
        entries.append((name, start, length))
    return raw_lines, entries


def ensure_exact_subid_file(
    path: Path, user: str, ranges: tuple[tuple[int, int], ...]
) -> bool:
    raw_lines, _entries = parse_subid_entries(path)
    preserved_lines: list[str] = []
    user_lines: list[str] = []
    for line in raw_lines:
        parts = line.split(":")
        if len(parts) == 3 and parts[0].strip() == user:
            user_lines.append(f"{user}:{parts[1].strip()}:{parts[2].strip()}")
            continue
        preserved_lines.append(line)
    expected_lines = [f"{user}:{start}:{length}" for start, length in ranges]
    if user_lines == expected_lines:
        return False
    path.write_text("\n".join([*preserved_lines, *expected_lines]) + "\n", encoding="utf-8")
    return True


def project_uid_block_overlaps(path: Path, user: str) -> list[str]:
    """Entries of other users that overlap PROJECT_RUNTIME_UID_BLOCK."""
    start, length = PROJECT_RUNTIME_UID_BLOCK
    _raw_lines, entries = parse_subid_entries(path)
    return [
        f"{name}:{entry_start}:{entry_length}"
        for name, entry_start, entry_length in entries
        if name != user
        and entry_start < start + length
        and start < entry_start + entry_length
    ]


def ensure_login_defs_subid_max(path: Path = LOGIN_DEFS_PATH) -> bool:
    """Keep useradd's automatic subuid/subgid ranges below the project block.

    Ubuntu's default SUB_UID_MAX (600100000) is already below it; this pins
    the bound so a changed default or a local edit can't reach the block.
    """
    limit = PROJECT_RUNTIME_UID_BLOCK[0] - 1
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        lines = []
    seen: set[str] = set()
    changed = False
    out: list[str] = []
    for line in lines:
        parts = line.split()
        if len(parts) >= 2 and parts[0] in ("SUB_UID_MAX", "SUB_GID_MAX"):
            seen.add(parts[0])
            try:
                ok = int(parts[1]) <= limit
            except ValueError:
                ok = False
            if not ok:
                line = f"{parts[0]} {600100000}"
                changed = True
        out.append(line)
    for key in ("SUB_UID_MAX", "SUB_GID_MAX"):
        if key not in seen:
            out.append(f"{key} {600100000}")
            changed = True
    if changed:
        text_write_atomic(path, "\n".join(out) + "\n", fsync=True)
    return changed


def ensure_subuids(cfg: BootstrapConfig) -> None:
    log_line(cfg, f"bootstrap: ensuring subuid/subgid ranges for {cfg.ssh_user}")
    ranges = runtime_subid_ranges(cfg)
    if ranges != PROJECT_HOST_RUNTIME_SUBID_RANGES:
        overlaps = [
            *project_uid_block_overlaps(Path("/etc/subuid"), cfg.ssh_user),
            *project_uid_block_overlaps(Path("/etc/subgid"), cfg.ssh_user),
        ]
        if overlaps:
            raise RuntimeError(
                "subuid/subgid entries overlap the project runtime uid block "
                f"{PROJECT_RUNTIME_UID_BLOCK[0]}:{PROJECT_RUNTIME_UID_BLOCK[1]}: "
                + ", ".join(overlaps)
            )
        if ensure_login_defs_subid_max():
            log_line(cfg, "bootstrap: pinned SUB_UID_MAX/SUB_GID_MAX below the project runtime uid block")
    changed_subuid = ensure_exact_subid_file(Path("/etc/subuid"), cfg.ssh_user, ranges)
    changed_subgid = ensure_exact_subid_file(Path("/etc/subgid"), cfg.ssh_user, ranges)
    if changed_subuid or changed_subgid:
        log_line(
            cfg,
            "bootstrap: set exact subuid/subgid allocation "
            f"for {cfg.ssh_user} to "
            + ", ".join(f"{start}:{length}" for start, length in ranges)
            + " (Podman picks up a changed allocation at the next reboot)",
        )


def verify_runtime_user_contract(cfg: BootstrapConfig) -> None:
    desired = expected_runtime_user_contract(cfg)
    installed = read_current_runtime_user_contract(cfg)
    # A changed allocation reaches the live map only at the next reboot (see
    # accepted_runtime_userns_maps): compare the live map with the accepted
    # variant it matches.
    for uid_map, gid_map in accepted_runtime_userns_maps(cfg):
        if installed.get("uid_map") == uid_map and installed.get("gid_map") == gid_map:
            if uid_map != desired.get("uid_map"):
                log_line(
                    cfg,
                    "bootstrap: the live rootless map predates the current "
                    "subuid allocation; it takes effect at the next reboot",
                )
            desired = {
                **desired,
                "uid_map": uid_map,
                "gid_map": gid_map,
                "fingerprint": runtime_userns_map_fingerprint(uid_map, gid_map),
            }
            break
    mismatches: list[str] = []
    for key in (
        "identity",
        "subuid_ranges",
        "subgid_ranges",
        "uid_map",
        "gid_map",
        "fingerprint",
    ):
        if installed.get(key) != desired.get(key):
            mismatches.append(
                f"{key} expected={desired.get(key)!r} installed={installed.get(key)!r}"
            )
    if mismatches:
        probe_error = installed.get("probe_error")
        probe_detail = (
            f"; podman probe failed: {probe_error}" if probe_error else ""
        )
        raise RuntimeError(
            "runtime userns contract mismatch; reprovision the host or reset "
            f"the {cfg.ssh_user} rootless Podman state "
            f"({'; '.join(mismatches)}{probe_detail})"
        )


def enable_linger(cfg: BootstrapConfig) -> None:
    log_line(cfg, f"bootstrap: enabling linger for {cfg.ssh_user}")
    if shutil.which("loginctl") is None:
        raise RuntimeError("loginctl not available; cannot ensure /run/user")
    run_cmd(cfg, ["loginctl", "enable-linger", cfg.ssh_user], "enable linger")


def ensure_owned_runtime_dir(path: Path, uid: int, gid: int) -> None:
    """Created if missing and handed to the runtime user through a
    descriptor: parents such as /mnt/cocalc/data/tmp are the runtime user's,
    so nothing on the way is followed (UnsafeRuntimePath)."""
    fd = open_dir_nofollow(path, create=True)
    try:
        os.fchown(fd, uid, gid)
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)


def remove_empty_dir_at(path: Path) -> bool:
    """Removes the directory path through its parent's descriptor (no symlink
    followed on the way; a symlink or file at path is refused), but only if
    it is empty: False if it still has entries, True once it is gone."""
    try:
        parent_fd = open_dir_nofollow(path.parent)
    except FileNotFoundError:
        return True
    try:
        try:
            info = os.stat(path.name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            return True
        if not stat.S_ISDIR(info.st_mode):
            raise UnsafeRuntimePath(f"{path} is not a directory")
        try:
            os.rmdir(path.name, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
        except OSError as err:
            if err.errno in (errno.ENOTEMPTY, errno.EEXIST, errno.EBUSY):
                return False
            raise
        return True
    finally:
        os.close(parent_fd)


def remove_runtime_tree(
    path: Path,
    run_as_runtime_user: Callable[[list[str]], Any],
    podman_unshare: list[str] | None = None,
    *,
    runtime_ids: tuple[int, int] | None = None,
) -> None:
    """Removes a directory the runtime user can write. Root never walks into
    it, since anything inside could have been moved in from elsewhere: the
    runtime user empties it (then, for files of its subordinate ids, through
    `podman unshare`), and root only removes the emptied directory. Nothing
    falls back to deleting as root."""
    if remove_empty_dir_at(path):
        return
    rm = ["rm", "-rf", "--one-file-system", "--", str(path)]
    attempts = [rm]
    if podman_unshare:
        attempts.append([*podman_unshare, *rm])
    for argv in attempts:
        run_as_runtime_user(argv)
        if remove_empty_dir_at(path):
            return
    runtime = f"{runtime_ids[0]}:{runtime_ids[1]}" if runtime_ids else "unknown"
    raise RuntimeError(
        f"could not empty {path} as runtime uid:gid {runtime} (left: "
        f"{runtime_tree_residue(path)}); refusing root fallback (#94)"
    )


def runtime_tree_residue(path: Path, limit: int = 3) -> str:
    """At most limit top-level entries left in path, as name (uid:gid), for
    the operator: one lazy scan, lstat only, nothing opened below path."""
    found: list[str] = []
    try:
        fd = open_dir_nofollow(path)
    except (OSError, UnsafeRuntimePath):
        return "unknown"
    try:
        with os.scandir(fd) as entries:
            for entry in entries:
                if len(found) >= limit:
                    break
                try:
                    info = os.stat(entry.name, dir_fd=fd, follow_symlinks=False)
                    owner = f"{info.st_uid}:{info.st_gid}"
                except OSError:
                    owner = "?"
                found.append(f"{ascii(entry.name[:64])} ({owner})")
    except OSError:
        pass
    finally:
        os.close(fd)
    return ", ".join(found) or "unknown"


def default_podman_runtime_dir(uid: int) -> str:
    return f"/mnt/cocalc/data/tmp/cocalc-podman-runtime-{uid}"


def ensure_runtime_user_manager(cfg: BootstrapConfig) -> None:
    user = cfg.ssh_user
    if not user or user == "root":
        return
    pw = pwd.getpwnam(user)
    uid = pw.pw_uid
    gid = pw.pw_gid
    log_line(cfg, f"bootstrap: ensuring runtime manager for {user} uid={uid}")
    if shutil.which("loginctl") is not None:
        run_best_effort(
            cfg,
            ["loginctl", "enable-linger", user],
            "enable runtime user linger",
        )
    run_dir = Path("/run/user") / str(uid)
    ensure_owned_runtime_dir(run_dir, uid, gid)
    if shutil.which("systemctl") is not None:
        service = f"user@{uid}.service"
        run_best_effort(
            cfg,
            ["systemctl", "reset-failed", service],
            "reset failed runtime user manager",
        )
        run_best_effort(
            cfg,
            ["systemctl", "start", service],
            "start runtime user manager",
        )
    ensure_owned_runtime_dir(run_dir, uid, gid)
    env = read_env_assignments(cfg.env_file)
    configured_runtime = (
        env.get("COCALC_PODMAN_RUNTIME_DIR")
        or env.get("XDG_RUNTIME_DIR")
        or default_podman_runtime_dir(uid)
    ).strip()
    if Path(configured_runtime).is_absolute():
        try:
            ensure_owned_runtime_dir(Path(configured_runtime), uid, gid)
        except UnsafeRuntimePath as err:
            log_line(cfg, f"bootstrap: refusing podman runtime dir: {err}")


def prepare_dirs(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: preparing cocalc directories")
    ensure_cocalc_install_root()
    for path in ["/etc/cocalc", "/mnt/cocalc"]:
        Path(path).mkdir(parents=True, exist_ok=True)
    ensure_cocalc_state_root(cfg)


IMAGE_CACHE_ROOT = Path("/mnt/cocalc/data/cache/images")
IMAGE_ROOT_LINKS = (("etc", "mtab"), ("var", "run"))


def open_pinned_directory(path: Path) -> int:
    """Open an absolute directory one component at a time, never following
    a symlink (a symlinked component raises)."""
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for part in path.parts[1:]:
            nextfd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            os.close(fd)
            fd = nextfd
    except BaseException:
        os.close(fd)
        raise
    return fd


def migrate_image_root_links(cfg: BootstrapConfig, cache_root: Path = IMAGE_CACHE_ROOT,
                             subuid: Path = Path("/etc/subuid"), subgid: Path = Path("/etc/subgid")) -> int:
    """Images normalized before the fix hold root-owned etc/mtab and
    var/run links, which a confined copy cannot reproduce (it fails
    closed).  Hand exactly those to the container root: per image, only
    where each is a symlink owned by uid or gid 0, resolved without
    following symlinks.  Nothing else is touched.  A few stat calls per
    image, so it runs on every reconcile."""
    try:
        rootfd = open_pinned_directory(cache_root)
    except FileNotFoundError:
        return 0
    except OSError as err:
        log_line(cfg, f"bootstrap: not migrating image links: {cache_root}: {err}")
        return 0
    owner = []
    for path in (subuid, subgid):
        _raw, entries = parse_subid_entries(path)
        starts = sorted(start for name, start, _length in entries if name == cfg.ssh_user)
        if not starts:
            os.close(rootfd)
            log_line(cfg, f"bootstrap: not migrating image links: no {path} entry for {cfg.ssh_user}")
            return 0
        owner.append(starts[0])
    changed = 0
    try:
        for image in os.listdir(rootfd):
            if image.startswith("."):
                continue
            try:
                imagefd = os.open(image, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=rootfd)
            except OSError:
                continue
            try:
                for parent, name in IMAGE_ROOT_LINKS:
                    try:
                        parentfd = os.open(parent, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=imagefd)
                    except OSError:
                        continue
                    try:
                        info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
                        if stat.S_ISLNK(info.st_mode) and (info.st_uid == 0 or info.st_gid == 0):
                            os.chown(name, owner[0], owner[1], dir_fd=parentfd, follow_symlinks=False)
                            changed += 1
                    except OSError as err:
                        if err.errno != errno.ENOENT:
                            log_line(cfg, f"bootstrap: image link {image}/{parent}/{name}: {err}")
                    finally:
                        os.close(parentfd)
            finally:
                os.close(imagefd)
    finally:
        os.close(rootfd)
    if changed:
        log_line(cfg, f"bootstrap: handed {changed} root-owned image links to the container root")
    return changed


def ensure_cocalc_state_root(cfg: BootstrapConfig) -> None:
    """Root-owned and not writable by others: root scripts keep state in
    /var/lib/cocalc and mount the loop image from it by name, so the runtime
    user must not be able to rename or replace anything there.  The runtime
    user only reads the published bootstrap-lifecycle view."""
    if os.geteuid() != 0:
        log_line(cfg, f"bootstrap: not root; leaving {COCALC_STATE_ROOT} ownership unchanged")
        return
    path = COCALC_STATE_ROOT
    _require(path.resolve() == path, f"CoCalc state root contains a symlink: {path}")
    path.mkdir(mode=0o755, parents=True, exist_ok=True)
    # Older bootstrap made /var/lib/cocalc runtime-owned. Migrate only that
    # inode; its children keep their ownership.
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if (info.st_uid, info.st_gid) != (0, 0) or info.st_mode & 0o022:
            log_line(cfg, f"bootstrap: making {path} root-owned (was {info.st_uid}:{info.st_gid} {stat.S_IMODE(info.st_mode):o})")
        os.fchown(fd, 0, 0)
        os.fchmod(fd, 0o755)
    finally:
        os.close(fd)


def tree_has_unexpected_ownership(path: Path, uid: int, gid: int) -> bool:
    if not path.exists():
        return False
    try:
        stat = path.lstat()
        if stat.st_uid != uid or stat.st_gid != gid:
            return True
        if not path.is_dir():
            return False
        for root, dirs, files in os.walk(path):
            root_path = Path(root)
            try:
                stat = root_path.lstat()
                if stat.st_uid != uid or stat.st_gid != gid:
                    return True
            except FileNotFoundError:
                continue
            for name in dirs + files:
                child = root_path / name
                try:
                    stat = child.lstat()
                except FileNotFoundError:
                    continue
                if stat.st_uid != uid or stat.st_gid != gid:
                    return True
    except FileNotFoundError:
        return False
    return False


def path_has_unexpected_ownership(path: Path, uid: int, gid: int) -> bool:
    if not path.exists():
        return False
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return False
    return stat.st_uid != uid or stat.st_gid != gid


def repair_host_data_ownership(cfg: BootstrapConfig) -> None:
    """Hands host-owned data back to the runtime user, through descriptors
    of the data dir (the runtime user's own): no symlink is followed, and a
    hard-linked file is never chowned."""
    if cfg.ssh_user == "root":
        return
    desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
    data_root = Path(DATA_ROOT)
    try:
        data_fd = open_dir_nofollow(data_root)
    except FileNotFoundError:
        return
    except UnsafeRuntimePath as err:
        log_line(cfg, f"bootstrap: refusing to repair {data_root}: {err}")
        return
    try:
        for dirname in HOST_OWNED_DATA_TREE_DIRS:
            # the descriptor walk itself decides what needs changing (a check
            # by path first would follow a symlink at the top)
            chown_tree_at(cfg, data_fd, dirname, desired_uid, desired_gid)
        for dirname in HOST_OWNED_DATA_TOPLEVEL_DIRS:
            try:
                fd = os.open(dirname, O_DIR_NOFOLLOW, dir_fd=data_fd)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if (info.st_uid, info.st_gid) != (desired_uid, desired_gid):
                    os.fchown(fd, desired_uid, desired_gid)
            finally:
                os.close(fd)
        for name in os.listdir(data_fd):
            if name not in HOST_OWNED_DATA_FILES and not HOST_OWNED_SQLITE_RE.match(name):
                continue
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=data_fd)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if (
                    stat.S_ISREG(info.st_mode)
                    and info.st_nlink == 1
                    and (info.st_uid, info.st_gid) != (desired_uid, desired_gid)
                ):
                    os.fchown(fd, desired_uid, desired_gid)
            finally:
                os.close(fd)
    finally:
        os.close(data_fd)


def chown_tree_at(cfg: BootstrapConfig, parent_fd: int, name: str, uid: int, gid: int) -> None:
    """chown -R, through descriptors: the tree is walked without following a
    symlink, and a hard-linked file (which could be another file's inode)
    is left alone."""
    try:
        top = os.open(name, O_DIR_NOFOLLOW, dir_fd=parent_fd)
    except OSError as err:
        if err.errno in (errno.ELOOP, errno.ENOTDIR):
            log_line(cfg, f"bootstrap: refusing to repair {name}: a symlink or not a directory")
        return
    try:
        info = os.fstat(top)
        if (info.st_uid, info.st_gid) != (uid, gid):
            os.fchown(top, uid, gid)
        for _dir, dirs, files, dfd in os.fwalk(dir_fd=top, follow_symlinks=False):
            for entry in [*dirs, *files]:
                try:
                    info = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(info.st_mode) and info.st_nlink > 1:
                    continue
                if (info.st_uid, info.st_gid) != (uid, gid):
                    os.chown(entry, uid, gid, dir_fd=dfd, follow_symlinks=False)
    finally:
        os.close(top)


def ensure_legacy_btrfs_link(cfg: BootstrapConfig) -> None:
    legacy = Path("/btrfs")
    target = "/mnt/cocalc"
    try:
        if legacy.is_symlink():
            if os.readlink(legacy) == target:
                return
            legacy.unlink()
            legacy.symlink_to(target, target_is_directory=True)
            return
        if legacy.exists():
            # Leave existing non-symlink legacy path untouched.
            return
        legacy.symlink_to(target, target_is_directory=True)
    except Exception as err:
        log_line(cfg, f"bootstrap: could not create legacy /btrfs symlink: {err}")


def runtime_home(cfg: BootstrapConfig) -> str:
    try:
        return pwd.getpwnam(cfg.ssh_user).pw_dir
    except Exception:
        return cfg.bootstrap_home


def project_host_runtime_root(cfg: BootstrapConfig) -> Path:
    root = Path(cfg.project_host_bundle.root)
    if root.name == "bundles":
        return root.parent
    return Path(cfg.bootstrap_root)


def project_host_rootctl_path(_cfg: BootstrapConfig | None = None) -> Path:
    return Path("/usr/local/sbin/cocalc-project-host-rootctl")


def chown_paths_best_effort(
    cfg: BootstrapConfig,
    owner: str,
    paths: list[str | Path],
    desc: str,
    *,
    recursive: bool = False,
) -> None:
    normalized = [str(path) for path in paths if path]
    if not normalized:
        return
    args = ["chown"]
    if recursive:
        args.append("-R")
    args.append(f"{owner}:{owner}")
    args.extend(normalized)
    if os.geteuid() == 0:
        run_best_effort(cfg, args, desc)
        return
    run_best_effort(cfg, ["sudo", *args], f"sudo {desc}")


# Runtime-owned trees (the project-host root and its bin, bundle roots) are
# written through descriptors: the runtime user controls their entries, so a
# root write, chmod or chown by path could be sent through a symlink to any
# file on the host.
O_DIR_NOFOLLOW = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class UnsafeRuntimePath(RuntimeError):
    """A runtime-owned path bootstrap refuses to write through."""


def runtime_file_owner(cfg: BootstrapConfig) -> tuple[int, int] | None:
    """(uid, gid) for runtime files, as `chown user:user` gave them; None when
    not root (nothing to hand over) or the user doesn't exist."""
    if os.geteuid() != 0 or not cfg.ssh_user or cfg.ssh_user == "root":
        return None
    try:
        pw = pwd.getpwnam(cfg.ssh_user)
    except KeyError:
        return None
    try:
        gid = grp.getgrnam(cfg.ssh_user).gr_gid
    except KeyError:
        gid = pw.pw_gid
    return pw.pw_uid, gid


def open_dir_nofollow(path: str | Path, *, create: bool = False) -> int:
    """A descriptor for the directory path, opened one component at a time
    from / without following a symlink anywhere on the way."""
    path = Path(os.path.abspath(path))
    fd = os.open("/", O_DIR_NOFOLLOW)
    try:
        for part in path.parts[1:]:
            try:
                try:
                    next_fd = os.open(part, O_DIR_NOFOLLOW, dir_fd=fd)
                except FileNotFoundError:
                    if not create:
                        raise
                    try:
                        os.mkdir(part, 0o755, dir_fd=fd)
                    except FileExistsError:
                        pass
                    next_fd = os.open(part, O_DIR_NOFOLLOW, dir_fd=fd)
            except OSError as err:
                if err.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise UnsafeRuntimePath(
                        f"{path}: {part} is a symlink or not a directory"
                    ) from err
                raise
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def require_dir_owner(fd: int, path: str | Path, owners: set[int]) -> None:
    owner = os.fstat(fd).st_uid
    if owner not in owners:
        raise UnsafeRuntimePath(f"{path} is owned by uid {owner}")


def write_file_at(
    dirfd: int,
    name: str,
    text: str | bytes,
    mode: int,
    owner: tuple[int, int] | None,
) -> None:
    """Writes name in the directory dirfd as a new file (a temporary name,
    then renamed over name), so whatever is at name, a symlink or a hard link,
    is replaced and never written through."""
    tmp = f".{name}.{os.getpid()}.{os.urandom(4).hex()}"
    fd = os.open(
        tmp,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
        dir_fd=dirfd,
    )
    try:
        try:
            data = text.encode("utf-8") if isinstance(text, str) else text
            while data:
                data = data[os.write(fd, data) :]
            os.fchmod(fd, mode)
            if owner is not None:
                os.fchown(fd, *owner)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=dirfd)
        except OSError:
            pass
        raise


@contextmanager
def runtime_bin_dir(cfg: BootstrapConfig):
    """The project-host root's bin as a descriptor, both opened without
    following a symlink, owned by root or the runtime user; bin is handed to
    the runtime user as before."""
    root = project_host_runtime_root(cfg)
    owner = runtime_file_owner(cfg)
    owners = {0, os.geteuid()} | ({owner[0]} if owner else set())
    root_fd = open_dir_nofollow(root, create=True)
    try:
        require_dir_owner(root_fd, root, owners)
        try:
            os.mkdir("bin", 0o755, dir_fd=root_fd)
        except FileExistsError:
            pass
        try:
            bin_fd = os.open("bin", O_DIR_NOFOLLOW, dir_fd=root_fd)
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR):
                raise UnsafeRuntimePath(
                    f"{root}/bin is a symlink or not a directory"
                ) from err
            raise
    finally:
        os.close(root_fd)
    try:
        require_dir_owner(bin_fd, root / "bin", owners)
        if owner is not None:
            os.fchown(bin_fd, *owner)
        yield bin_fd
    finally:
        os.close(bin_fd)


def ensure_runtime_owned_dirs(cfg: BootstrapConfig, root: Path, children: list[str]) -> None:
    """root and its direct children, created if missing and handed to the
    runtime user through descriptors (no symlink followed on the way)."""
    owner = runtime_file_owner(cfg)
    try:
        root_fd = open_dir_nofollow(root, create=True)
    except UnsafeRuntimePath as err:
        log_line(cfg, f"bootstrap: refusing to set up {root}: {err}")
        return
    try:
        if owner is not None:
            os.fchown(root_fd, *owner)
        for child in children:
            try:
                os.mkdir(child, 0o755, dir_fd=root_fd)
            except FileExistsError:
                pass
            try:
                fd = os.open(child, O_DIR_NOFOLLOW, dir_fd=root_fd)
            except OSError as err:
                if err.errno in (errno.ELOOP, errno.ENOTDIR):
                    log_line(cfg, f"bootstrap: refusing to set up {root}/{child}: a symlink or not a directory")
                    continue
                raise
            try:
                if owner is not None:
                    os.fchown(fd, *owner)
            finally:
                os.close(fd)
    finally:
        os.close(root_fd)


def in_root_only_bootstrap_state(path: str | Path) -> bool:
    root = os.path.normpath(BOOTSTRAP_STATE_ROOT)
    path = os.path.normpath(str(path))
    return path == root or path.startswith(root + "/")


def ensure_root_bootstrap_done_marker(cfg: BootstrapConfig) -> None:
    """The marker the bay's startup script trusts to skip first boot: in the
    root-only state root, which is created root 0700 if it doesn't exist."""
    if os.geteuid() != 0:
        return
    root_fd = open_dir_nofollow(BOOTSTRAP_STATE_ROOT, create=True)
    try:
        info = os.fstat(root_fd)
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (0, 0, 0o700):
            os.fchown(root_fd, 0, 0)
            os.fchmod(root_fd, 0o700)
        fd = os.open(
            ".bootstrap_done",
            os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=root_fd,
        )
        os.close(fd)
    finally:
        os.close(root_fd)


def mark_bootstrap_done(cfg: BootstrapConfig) -> None:
    """After a completed first boot: only the root-only marker. The other
    markers older scripts listed (in the runtime user's data dir, or in
    /var/lib/cocalc, which was the runtime user's before r19) are read-only
    transition input for the startup script and never written here: a root
    write by path there goes wherever that user points it."""
    ensure_root_bootstrap_done_marker(cfg)


# What older startup scripts and bootstrap.py left in DATA_ROOT/.host-bootstrap:
# only this tree is removed, nothing that merely looks harmless.
OLD_BOOTSTRAP_STATE_DIRS = ("bootstrap", "tmp")
OLD_BOOTSTRAP_STATE_FILES = frozenset(
    {
        "bootstrap.py",
        "bootstrap.py.sha256",
        "bootstrap-host-facts.json",
        "bootstrap-desired-state.json",
        "bootstrap-state.json",
        "bootstrap-config.json",
        "bootstrap.lock",
        "bootstrap.log",
        "bootstrap.log.1",
        "bootstrap.payload.sh",
        "bootstrap.sh",
    }
)
# text_write_atomic's temp names, left behind by an interrupted write
OLD_BOOTSTRAP_STATE_TEMP = re.compile(
    r"\.bootstrap-(host-facts|desired-state|state)\.json\.[A-Za-z0-9_]{1,16}\.tmp"
)


def old_bootstrap_state_problem(
    top_fd: int, runtime_uid: int, runtime_gid: int, admin_uids: set[int]
) -> str | None:
    """Why the tree open as top_fd isn't exactly an old bootstrap state dir
    (None if it is), read only through top_fd. An allow-list: the top holds
    only bootstrap/ and tmp/; bootstrap/ only the files bootstrap wrote there,
    including bootstrap.py; tmp/ nothing. Every entry is a directory or
    regular file of root or the bootstrap user, not in the runtime user's
    group, on one filesystem, and no directory is writable by group or
    others (so nothing can be added while it is removed)."""

    def entry_problem(st: os.stat_result, rel: str) -> str | None:
        if st.st_uid not in admin_uids:
            return f"{rel} is owned by uid {st.st_uid}"
        if st.st_uid == runtime_uid or st.st_gid == runtime_gid:
            return f"{rel} belongs to the runtime user"
        if st.st_dev != top.st_dev:
            return f"{rel} is on another filesystem"
        if stat.S_ISDIR(st.st_mode) and st.st_mode & 0o022:
            return f"{rel} is writable by group or others"
        return None

    top = os.fstat(top_fd)
    if not stat.S_ISDIR(top.st_mode):
        return "not a directory"
    if top.st_uid not in admin_uids:
        return f"owned by uid {top.st_uid}"
    if top.st_gid == runtime_gid:
        return "its group is the runtime user's"
    if top.st_mode & 0o022:
        return "writable by group or others"
    names = os.listdir(top_fd)
    unexpected = sorted(set(names) - set(OLD_BOOTSTRAP_STATE_DIRS))
    if unexpected:
        return f"unexpected entries {unexpected[:5]}"
    if "bootstrap" not in names:
        return "no bootstrap/"
    for sub in names:
        st = os.lstat(sub, dir_fd=top_fd)
        if not stat.S_ISDIR(st.st_mode):
            return f"{sub} is not a directory"
        problem = entry_problem(st, sub)
        if problem:
            return problem
        sub_fd = os.open(sub, O_DIR_NOFOLLOW, dir_fd=top_fd)
        try:
            opened = os.fstat(sub_fd)
            if (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino):
                return f"{sub} changed while being checked"
            entries = os.listdir(sub_fd)
            for entry in entries:
                rel = f"{sub}/{entry}"
                if sub == "tmp" or not (
                    entry in OLD_BOOTSTRAP_STATE_FILES
                    or OLD_BOOTSTRAP_STATE_TEMP.fullmatch(entry)
                ):
                    return f"unexpected entry {rel}"
                est = os.lstat(entry, dir_fd=sub_fd)
                if not stat.S_ISREG(est.st_mode):
                    return f"{rel} is not a regular file"
                problem = entry_problem(est, rel)
                if problem:
                    return problem
            if sub == "bootstrap" and "bootstrap.py" not in entries:
                return "no bootstrap/bootstrap.py"
        finally:
            os.close(sub_fd)
    return None


def remove_dir_contents_at(dir_fd: int, dev: int) -> None:
    """Empties the directory open as dir_fd, through descriptors: each
    subdirectory is opened without following a symlink and must still be the
    entry that was listed, on the same filesystem."""
    for entry in os.listdir(dir_fd):
        st = os.lstat(entry, dir_fd=dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            os.unlink(entry, dir_fd=dir_fd)
            continue
        if st.st_dev != dev:
            raise UnsafeRuntimePath(f"{entry} is on another filesystem")
        child = os.open(entry, O_DIR_NOFOLLOW, dir_fd=dir_fd)
        try:
            opened = os.fstat(child)
            if (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino):
                raise UnsafeRuntimePath(f"{entry} changed while being removed")
            remove_dir_contents_at(child, dev)
        finally:
            os.close(child)
        os.rmdir(entry, dir_fd=dir_fd)


def remove_old_bootstrap_state(cfg: BootstrapConfig) -> None:
    """Retires DATA_ROOT/.host-bootstrap once this run used the root-only state
    root: it held root's bootstrap.py and a bootstrap token, under a directory
    the runtime user owns. The tree is opened once, checked and emptied through
    that descriptor, and its name removed only if it still names the same
    directory; anything else is left in place for inspection."""
    if os.geteuid() != 0 or not in_root_only_bootstrap_state(cfg.bootstrap_dir):
        return
    old = f"{DATA_ROOT}/{OLD_BOOTSTRAP_STATE_NAME}"
    try:
        data_fd = open_dir_nofollow(DATA_ROOT)
    except FileNotFoundError:
        return
    except UnsafeRuntimePath as err:
        log_line(cfg, f"bootstrap: refusing to remove old bootstrap dir {old}: {err}")
        return
    top_fd = None
    try:
        try:
            top_fd = os.open(OLD_BOOTSTRAP_STATE_NAME, O_DIR_NOFOLLOW, dir_fd=data_fd)
        except FileNotFoundError:
            return
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR):
                log_line(cfg, f"bootstrap: refusing to remove old bootstrap dir {old}: a symlink or not a directory")
                return
            raise
        runtime = runtime_file_owner(cfg)
        admin_uids = {0}
        try:
            admin_uids.add(pwd.getpwnam(cfg.bootstrap_user).pw_uid)
        except (KeyError, TypeError):
            pass
        problem = old_bootstrap_state_problem(
            top_fd,
            runtime[0] if runtime else -1,
            runtime[1] if runtime else -1,
            admin_uids,
        )
        if problem:
            log_line(cfg, f"bootstrap: refusing to remove old bootstrap dir {old}: {problem}")
            return
        top = os.fstat(top_fd)
        remove_dir_contents_at(top_fd, top.st_dev)
        current = os.lstat(OLD_BOOTSTRAP_STATE_NAME, dir_fd=data_fd)
        if (current.st_dev, current.st_ino) != (top.st_dev, top.st_ino):
            log_line(
                cfg,
                f"bootstrap: refusing to remove old bootstrap dir {old}: it was replaced while being removed (its contents are gone; the name now holds something else)",
            )
            return
        # Only an empty directory can go: rmdir by name can't take more.
        os.rmdir(OLD_BOOTSTRAP_STATE_NAME, dir_fd=data_fd)
        log_line(cfg, f"bootstrap: removed old bootstrap dir {old}")
    except (OSError, UnsafeRuntimePath) as err:
        log_line(cfg, f"bootstrap: refusing to remove old bootstrap dir {old}: {err}")
    finally:
        if top_fd is not None:
            os.close(top_fd)
        os.close(data_fd)


def finish_successful_run(cfg: BootstrapConfig) -> None:
    """After a successful run: the root-only marker (so the bay's script keeps
    taking the reconcile path once it stops trusting the data disk's marker),
    then the old state dir. Neither may fail the run."""
    for label, step in (
        ("root-only bootstrap marker", ensure_root_bootstrap_done_marker),
        ("old bootstrap dir cleanup", remove_old_bootstrap_state),
    ):
        try:
            step(cfg)
        except Exception as err:
            log_line(cfg, f"bootstrap: {label} failed (ignored): {err}")


def ensure_bootstrap_paths(cfg: BootstrapConfig) -> None:
    Path(cfg.bootstrap_root).mkdir(parents=True, exist_ok=True)
    Path(cfg.bootstrap_dir).mkdir(parents=True, exist_ok=True)
    Path(cfg.bootstrap_tmp).mkdir(parents=True, exist_ok=True)
    Path(cfg.log_file).parent.mkdir(parents=True, exist_ok=True)
    rotate_bootstrap_log(cfg)
    if cfg.bootstrap_user and cfg.bootstrap_user != "root":
        # Root-only state stays root's; only older state roots are handed to
        # the bootstrap user, as before.
        owner_paths = [
            path
            for path in (
                cfg.bootstrap_root,
                cfg.bootstrap_dir,
                cfg.bootstrap_tmp,
                str(Path(cfg.log_file).parent),
            )
            if not in_root_only_bootstrap_state(path)
        ]
        chown_paths_best_effort(
            cfg,
            cfg.bootstrap_user,
            owner_paths,
            "chown bootstrap-owner dirs",
        )
    if not cfg.ssh_user or cfg.ssh_user == "root":
        return


def prune_bundle_versions(
    cfg: BootstrapConfig,
    bundle: BundleSpec,
    *,
    keep: int = BUNDLE_RETENTION_COUNT,
) -> None:
    root = Path(bundle.root)
    if not root.is_dir():
        return
    # The root is the runtime user's: list and delete through a descriptor
    # opened without following a symlink, so nothing outside it is touched.
    try:
        root_fd = open_dir_nofollow(root)
    except UnsafeRuntimePath as err:
        log_line(cfg, f"bootstrap: refusing to prune {root}: {err}")
        chown_runtime_bundle_roots(cfg)
        return
    try:
        prune_bundle_versions_at(cfg, bundle, root, root_fd, keep)
    finally:
        os.close(root_fd)
    chown_runtime_bundle_roots(cfg)


def prune_bundle_versions_at(
    cfg: BootstrapConfig, bundle: BundleSpec, root: Path, root_fd: int, keep: int
) -> None:
    keep_resolved: set[Path] = set()
    try:
        live_versions = live_mounted_bundle_versions(root)
        live_versions.update(live_process_bundle_versions(root))
    except OSError as err:
        # Retention is optional; incomplete /proc visibility is not evidence
        # that an old runtime is unused. Still repair runtime-root ownership.
        log_line(cfg, f"bootstrap: skipping bundle pruning for {root}: {err}")
        live_versions = None
    if root.resolve() == Path(cfg.tools_bundle.root).resolve():
        # The project-host collector also knows stopped-container and SQLite
        # references. Bootstrap must not apply a weaker tools deletion policy.
        live_versions = None
    for version in sorted(live_versions or ()):
        live_dir = root / version
        if live_dir.exists() and live_dir.is_dir():
            keep_resolved.add(live_dir.resolve())
            log_line(
                cfg,
                f"bootstrap: preserving live-referenced bundle dir {live_dir}",
            )
    desired_dir = Path(bundle.dir)
    if desired_dir.exists() and desired_dir.is_dir():
        keep_resolved.add(desired_dir.resolve())
    current_path = Path(bundle.current)
    try:
        if current_path.is_symlink() or current_path.exists():
            resolved = current_path.resolve()
            if resolved.exists() and resolved.is_dir():
                keep_resolved.add(resolved)
    except Exception:
        pass
    candidates: list[Path] = []
    mtimes: dict[str, float] = {}
    for name in os.listdir(root_fd):
        if name.startswith(".") or name == "current":
            continue
        try:
            info = os.stat(name, dir_fd=root_fd, follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        mtimes[name] = info.st_mtime
        candidates.append(root / name)
    candidates.sort(
        key=lambda child: (mtimes.get(child.name, 0), child.name),
        reverse=True,
    )
    for child in candidates:
        if live_versions is None:
            break
        try:
            resolved = child.resolve()
        except Exception:
            resolved = child
        if resolved in keep_resolved:
            continue
        if len(keep_resolved) < keep:
            if resolved.exists():
                keep_resolved.add(resolved)
            continue
        log_line(cfg, f"bootstrap: pruning old bundle dir {child}")
        shutil.rmtree(child.name, dir_fd=root_fd, ignore_errors=True)


def chown_runtime_bundle_roots(cfg: BootstrapConfig) -> None:
    """The bundle roots belong to the runtime user. As root each is handed
    over through its own descriptor, opened without following a symlink."""
    runtime_paths = [
        cfg.project_host_bundle.root,
        cfg.project_bundle.root,
        cfg.tools_bundle.root,
        *(
            [cfg.container_runtime_bundle.root]
            if cfg.container_runtime_bundle is not None
            else []
        ),
    ]
    runtime_paths = [path for path in runtime_paths if Path(path).exists()]
    if not runtime_paths:
        return
    if os.geteuid() == 0:
        owner = runtime_file_owner(cfg)
        if owner is None:
            return
        for path in runtime_paths:
            try:
                fd = open_dir_nofollow(path)
            except (UnsafeRuntimePath, FileNotFoundError) as err:
                log_line(cfg, f"bootstrap: not handing over {path}: {err}")
                continue
            try:
                os.fchown(fd, *owner)
            finally:
                os.close(fd)
    else:
        # A privileged chown by path would follow a symlink in any component;
        # without root there is no safe way to hand these over.
        log_line(cfg, "bootstrap: not root; runtime bundle roots keep their owner")


def decode_mountinfo_path(value: str) -> str:
    return re.sub(
        r"\\([0-7]{3})",
        lambda match: chr(int(match.group(1), 8)),
        value,
    )


def strip_deleted_mount_suffix(value: str) -> str:
    for suffix in ["//deleted", " (deleted)"]:
        if value.endswith(suffix):
            return value[: -len(suffix)]
    return value


def check_bundle_reference_scan_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise TimeoutError("live bundle reference scan exceeded time limit")


def live_mounted_bundle_versions(root: Path) -> set[str]:
    """Return version directories under root referenced by live mountinfo.

    Podman inspect can report a symlink source such as /opt/cocalc/tools/current,
    while the kernel mount namespace records the resolved bind source. When a
    host upgrade prunes that source, live containers can end up with
    /opt/cocalc/tools/<version>//deleted mounted and lose files. Mountinfo is the
    authoritative signal for protecting runtime versions from pruning.
    """
    try:
        root_abs = root.resolve()
    except Exception:
        root_abs = root.absolute()
    root_text = str(root_abs)
    versions: set[str] = set()
    deadline = time.monotonic() + BUNDLE_REFERENCE_SCAN_SECONDS
    for proc in PROC_ROOT.iterdir():
        check_bundle_reference_scan_deadline(deadline)
        if not proc.name.isdigit():
            continue
        mountinfo = proc / "mountinfo"
        try:
            lines = mountinfo.read_text(
                encoding="utf-8",
                errors="replace",
            ).splitlines()
        except (FileNotFoundError, ProcessLookupError):
            continue
        for line in lines:
            check_bundle_reference_scan_deadline(deadline)
            fields = line.split(" ")
            if len(fields) < 5:
                continue
            source_root = strip_deleted_mount_suffix(
                decode_mountinfo_path(fields[3])
            )
            if source_root == root_text:
                continue
            if not source_root.startswith(f"{root_text}/"):
                continue
            remainder = source_root[len(root_text) + 1 :]
            version = remainder.split("/", 1)[0]
            if version and version != "current":
                versions.add(version)
    return versions


def live_process_bundle_versions(root: Path) -> set[str]:
    """Protect bundles referenced by process paths, files, maps or command lines.

    Component-scoped rollouts can intentionally leave project-host services on
    different artifact versions. Node can overwrite its command line, so inspect
    kernel references independently of argv. Do not read process environments or
    open file contents. Unreadable references abort pruning, not installation.
    """
    try:
        root_abs = root.resolve()
    except Exception:
        root_abs = root.absolute()
    root_prefix = f"{root_abs}/"
    versions: set[str] = set()
    deadline = time.monotonic() + BUNDLE_REFERENCE_SCAN_SECONDS

    def add_path(value: str) -> None:
        value = os.path.normpath(strip_deleted_mount_suffix(value))
        if not value.startswith(root_prefix):
            return
        version = value[len(root_prefix):].split("/", 1)[0]
        if version and version not in {"current", ".", ".."}:
            versions.add(version)

    def add_link(link: Path) -> None:
        check_bundle_reference_scan_deadline(deadline)
        try:
            add_path(os.readlink(link))
        except (FileNotFoundError, ProcessLookupError):
            # Processes exit, descriptors close, and kernel threads have no exe.
            pass

    for proc in PROC_ROOT.iterdir():
        check_bundle_reference_scan_deadline(deadline)
        if not proc.name.isdigit():
            continue
        try:
            cmdline = (proc / "cmdline").read_bytes().replace(b"\0", b" ")
            text = os.fsdecode(cmdline)
        except (FileNotFoundError, ProcessLookupError):
            text = ""
        offset = 0
        while True:
            check_bundle_reference_scan_deadline(deadline)
            start = text.find(root_prefix, offset)
            if start < 0:
                break
            remainder = text[start + len(root_prefix) :]
            first = remainder.split("/", 1)[0].split(None, 1)
            if first:
                add_path(root_prefix + first[0])
            offset = start + len(root_prefix)
        for name in ("cwd", "exe", "root"):
            add_link(proc / name)
        try:
            for fd in (proc / "fd").iterdir():
                add_link(fd)
        except (FileNotFoundError, ProcessLookupError):
            pass
        try:
            with (proc / "maps").open(encoding="utf-8", errors="replace") as maps:
                for line in maps:
                    check_bundle_reference_scan_deadline(deadline)
                    fields = line.split(None, 5)
                    if len(fields) == 6:
                        add_path(decode_mountinfo_path(fields[5].rstrip("\n")))
        except (FileNotFoundError, ProcessLookupError):
            pass
    return versions


def pick_unmounted_or_target_disk(
    cfg: BootstrapConfig,
    devices: list[str],
    *,
    mountpoint: str,
    min_size_bytes: int = 10 * 1024 * 1024 * 1024,
) -> str | None:
    for dev in devices:
        if not dev or not Path(dev).exists():
            continue
        try:
            mountpoints = (
                subprocess.check_output(["lsblk", "-nr", "-o", "MOUNTPOINT", dev], text=True)
                .strip()
                .splitlines()
            )
        except Exception:
            mountpoints = []
        mountpoints = [m for m in mountpoints if m]
        if mountpoints and mountpoint in mountpoints:
            return dev
        if mountpoints:
            log_line(cfg, f"bootstrap: skipping {dev} (mounted at {mountpoints})")
            continue
        try:
            size_bytes = int(
                subprocess.check_output(["lsblk", "-nb", "-o", "SIZE", dev], text=True)
                .strip()
                .splitlines()[0]
            )
        except Exception:
            size_bytes = 0
        if size_bytes and size_bytes < min_size_bytes:
            log_line(cfg, f"bootstrap: skipping {dev} (size {size_bytes}B too small)")
            continue
        return dev
    return None


def pick_data_disk(cfg: BootstrapConfig, devices: list[str]) -> str | None:
    return pick_unmounted_or_target_disk(cfg, devices, mountpoint="/mnt/cocalc")


def setup_btrfs(cfg: BootstrapConfig, image_size_gb: int) -> None:
    legacy_mount = Path("/btrfs")
    if legacy_mount.is_mount() and not Path("/mnt/cocalc").is_mount():
        run_best_effort(
            cfg,
            ["mount", "--bind", "/btrfs", "/mnt/cocalc"],
            "bind legacy /btrfs mount at /mnt/cocalc",
        )
    data_disk_devices = [d for d in cfg.data_disk_devices.split() if d]
    data_disk = None
    if data_disk_devices:
        log_line(cfg, "bootstrap: waiting for data disk (up to 600s)")
        for attempt in range(60):
            data_disk = pick_data_disk(cfg, data_disk_devices)
            if data_disk:
                break
            log_line(cfg, f"bootstrap: data disk not ready (attempt {attempt + 1}/60)")
            time.sleep(10)
    if data_disk:
        log_line(cfg, f"bootstrap: using data disk {data_disk}")
        fstype = subprocess.check_output(["lsblk", "-no", "FSTYPE", data_disk], text=True).strip()
        if not fstype:
            run_cmd(cfg, ["mkfs.btrfs", "-f", data_disk], "mkfs.btrfs")
        elif fstype != "btrfs":
            raise RuntimeError(f"refusing to format {data_disk} (filesystem={fstype})")
        if not Path("/mnt/cocalc").is_mount():
            run_cmd(cfg, ["mount", data_disk, "/mnt/cocalc"], "mount data disk")
        uuid = subprocess.check_output(["blkid", "-s", "UUID", "-o", "value", data_disk], text=True).strip()
        fstab_line = f"UUID={uuid} /mnt/cocalc btrfs defaults,nofail 0 0"
        update_fstab(fstab_line)
        ensure_legacy_btrfs_link(cfg)
        return
    log_line(cfg, "bootstrap: no data disk found; using loopback image")
    image_path = Path("/var/lib/cocalc/cocalc.img")
    legacy_image_path = Path("/var/lib/cocalc/btrfs.img")
    if not image_path.exists() and legacy_image_path.exists():
        image_path = legacy_image_path
    image_path.parent.mkdir(parents=True, exist_ok=True)
    if not image_path.exists():
        run_cmd(cfg, ["truncate", "-s", f"{image_size_gb}G", str(image_path)], "truncate btrfs image")
        run_cmd(cfg, ["mkfs.btrfs", "-f", str(image_path)], "mkfs.btrfs image")
    if not Path("/mnt/cocalc").is_mount():
        run_cmd(cfg, ["mount", "-o", "loop", str(image_path), "/mnt/cocalc"], "mount btrfs image")
    fstab_line = f"{image_path} /mnt/cocalc btrfs loop,defaults,nofail 0 0 # cocalc-btrfs"
    update_fstab(fstab_line)
    ensure_legacy_btrfs_link(cfg)


def setup_shared_scratch(cfg: BootstrapConfig) -> None:
    if not cfg.shared_scratch_enabled:
        return
    if cfg.shared_scratch_filesystem != "ext4":
        raise RuntimeError(
            f"unsupported shared scratch filesystem: {cfg.shared_scratch_filesystem}"
        )
    scratch_mount = Path(cfg.shared_scratch_mount)
    scratch_mount.mkdir(parents=True, exist_ok=True)
    devices = [d for d in cfg.shared_scratch_devices.split() if d]
    if not devices:
        raise RuntimeError("shared scratch is enabled but no candidate devices were configured")

    log_line(cfg, "bootstrap: waiting for shared scratch disk (up to 600s)")
    scratch_disk = None
    for attempt in range(60):
        scratch_disk = pick_unmounted_or_target_disk(
            cfg,
            devices,
            mountpoint=cfg.shared_scratch_mount,
        )
        if scratch_disk:
            break
        log_line(
            cfg,
            f"bootstrap: shared scratch disk not ready (attempt {attempt + 1}/60)",
        )
        time.sleep(10)
    if not scratch_disk:
        raise RuntimeError("shared scratch disk was not found")

    log_line(cfg, f"bootstrap: using shared scratch disk {scratch_disk}")
    fstype = subprocess.check_output(
        ["lsblk", "-no", "FSTYPE", scratch_disk],
        text=True,
    ).strip()
    if not fstype:
        run_cmd(cfg, ["mkfs.ext4", "-F", scratch_disk], "mkfs.ext4 shared scratch")
    elif fstype != "ext4":
        raise RuntimeError(
            f"refusing to mount shared scratch disk {scratch_disk} (filesystem={fstype})"
        )
    if not scratch_mount.is_mount():
        run_cmd(
            cfg,
            ["mount", scratch_disk, cfg.shared_scratch_mount],
            "mount shared scratch disk",
        )
    uuid = subprocess.check_output(
        ["blkid", "-s", "UUID", "-o", "value", scratch_disk],
        text=True,
    ).strip()
    fstab_line = (
        f"UUID={uuid} {cfg.shared_scratch_mount} ext4 defaults,nofail 0 2 # cocalc-scratch"
    )
    update_fstab(
        fstab_line,
        mountpoint=cfg.shared_scratch_mount,
        marker="cocalc-scratch",
    )
    run_best_effort(cfg, ["resize2fs", scratch_disk], "resize shared scratch filesystem")
    os.chmod(cfg.shared_scratch_mount, 0o1777)


def update_fstab(
    line: str,
    *,
    mountpoint: str = "/mnt/cocalc",
    marker: str = "cocalc-btrfs",
) -> None:
    fstab = Path("/etc/fstab")
    existing = fstab.read_text(encoding="utf-8") if fstab.exists() else ""
    lines = []
    for existing_line in existing.splitlines():
        if marker and marker in existing_line:
            continue
        if f" {mountpoint} " in existing_line:
            continue
        if mountpoint == "/mnt/cocalc" and " /btrfs " in existing_line:
            continue
        lines.append(existing_line)
    lines.append(line)
    fstab.write_text("\n".join(lines) + "\n", encoding="utf-8")


def install_btrfs_helper(cfg: BootstrapConfig) -> None:
    helper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-grow-btrfs must run as root" >&2
  exit 1
fi
TARGET_GB="${1:-}"
IMAGE_NEW="/var/lib/cocalc/cocalc.img"
IMAGE_OLD="/var/lib/cocalc/btrfs.img"
IMAGE="$IMAGE_NEW"
if [ ! -f "$IMAGE" ] && [ -f "$IMAGE_OLD" ]; then
  IMAGE="$IMAGE_OLD"
fi
MOUNTPOINT="/mnt/cocalc"
ENV_FILE="/etc/cocalc/project-host.env"
if [ -n "$TARGET_GB" ]; then
  TARGET_GB="${TARGET_GB%%[!0-9]*}"
fi
if [ -n "$TARGET_GB" ] && [ -f "$ENV_FILE" ]; then
  if grep -q '^COCALC_BTRFS_IMAGE_GB=' "$ENV_FILE"; then
    sed -i.bak "s/^COCALC_BTRFS_IMAGE_GB=.*/COCALC_BTRFS_IMAGE_GB=${TARGET_GB}/" "$ENV_FILE"
  else
    echo "COCALC_BTRFS_IMAGE_GB=${TARGET_GB}" >> "$ENV_FILE"
  fi
fi
if ! mountpoint -q "$MOUNTPOINT"; then
  exit 0
fi
MOUNT_SOURCE="$(findmnt -n -o SOURCE "$MOUNTPOINT" 2>/dev/null || true)"
refresh_block_device() {
  local source="$1"
  local resolved parent_name parent part_num base rescan_path
  resolved="$(readlink -f "$source" 2>/dev/null || printf '%s' "$source")"
  parent_name="$(lsblk -no PKNAME "$resolved" 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
  part_num="$(lsblk -no PARTN "$resolved" 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
  if [ -n "$parent_name" ]; then
    parent="/dev/$parent_name"
  else
    parent="$resolved"
  fi
  base="$(basename "$parent")"
  rescan_path="/sys/class/block/$base/device/rescan"
  if [ -w "$rescan_path" ]; then
    echo 1 > "$rescan_path" || true
  fi
  blockdev --rereadpt "$parent" >/dev/null 2>&1 || true
  if command -v partprobe >/dev/null 2>&1; then
    partprobe "$parent" >/dev/null 2>&1 || true
  fi
  if command -v udevadm >/dev/null 2>&1; then
    udevadm settle >/dev/null 2>&1 || true
  fi
  if [ -n "$part_num" ]; then
    if ! command -v growpart >/dev/null 2>&1; then
      echo "growpart is required to grow partition-backed filesystem $resolved" >&2
      return 1
    fi
    growpart "$parent" "$part_num" >/dev/null 2>&1 || true
    blockdev --rereadpt "$parent" >/dev/null 2>&1 || true
    if command -v partprobe >/dev/null 2>&1; then
      partprobe "$parent" >/dev/null 2>&1 || true
    fi
    if command -v udevadm >/dev/null 2>&1; then
      udevadm settle >/dev/null 2>&1 || true
    fi
  fi
}
if [ "$MOUNT_SOURCE" = "$IMAGE" ] || [ "${MOUNT_SOURCE#/dev/loop}" != "$MOUNT_SOURCE" ]; then
  if [ ! -f "$IMAGE" ]; then
    exit 0
  fi
  if [ -z "$TARGET_GB" ] && [ -f "$ENV_FILE" ]; then
    AUTO_MODE="$(grep -E '^COCALC_BTRFS_IMAGE_AUTO=' "$ENV_FILE" | tail -n1 | cut -d= -f2 || true)"
    if [ "$AUTO_MODE" = "1" ]; then
      ROOT_TOTAL_GB="$(df -BG / | awk 'NR==2 {gsub(/G/, "", $2); print $2}' || true)"
      RESERVE_GB="$(grep -E '^COCALC_BTRFS_ROOT_RESERVE_GB=' "$ENV_FILE" | tail -n1 | cut -d= -f2 || true)"
      if ! echo "$RESERVE_GB" | grep -Eq '^[0-9]+$'; then
        RESERVE_GB=15
      fi
      if echo "$ROOT_TOTAL_GB" | grep -Eq '^[0-9]+$'; then
        TARGET_GB="$((ROOT_TOTAL_GB - RESERVE_GB))"
        if [ "$TARGET_GB" -lt 5 ]; then
          TARGET_GB=5
        fi
      fi
    fi
  fi
  if [ -z "$TARGET_GB" ] && [ -f "$ENV_FILE" ]; then
    TARGET_GB="$(grep -E '^COCALC_BTRFS_IMAGE_GB=' "$ENV_FILE" | tail -n1 | cut -d= -f2 || true)"
  fi
  if [ -z "$TARGET_GB" ] || ! echo "$TARGET_GB" | grep -Eq '^[0-9]+$'; then
    exit 0
  fi
  CURRENT_BYTES="$(stat -c %s "$IMAGE" 2>/dev/null || echo 0)"
  TARGET_BYTES="$((TARGET_GB * 1024 * 1024 * 1024))"
  if [ "$CURRENT_BYTES" -lt "$TARGET_BYTES" ]; then
    echo "bootstrap: growing btrfs image to ${TARGET_GB}G"
    truncate -s "${TARGET_GB}G" "$IMAGE"
    LOOP_DEV="$(losetup -j "$IMAGE" | head -n1 | cut -d: -f1 || true)"
    if [ -n "$LOOP_DEV" ]; then
      losetup -c "$LOOP_DEV" || true
    fi
  fi
  btrfs filesystem resize max "$MOUNTPOINT" >/dev/null 2>&1 || true
  exit 0
fi
refresh_block_device "$MOUNT_SOURCE" || true
btrfs filesystem resize max "$MOUNTPOINT" >/dev/null 2>&1 || true
"""
    helper_path = Path("/usr/local/sbin/cocalc-grow-btrfs")
    helper_path.write_text(helper, encoding="utf-8")
    helper_path.chmod(0o755)


def ensure_cocalc_mount(cfg: BootstrapConfig) -> None:
    if Path("/mnt/cocalc").is_mount():
        return
    log_line(cfg, "bootstrap: ensuring /mnt/cocalc is mounted")
    if Path("/usr/local/sbin/cocalc-mount-data").exists():
        run_best_effort(
            cfg,
            ["/usr/local/sbin/cocalc-mount-data"],
            "mount /mnt/cocalc via cocalc-mount-data",
        )
    if not Path("/mnt/cocalc").is_mount():
        run_best_effort(cfg, ["mount", "/mnt/cocalc"], "mount /mnt/cocalc")


MANAGED_PROJECT_JOB_HELPER = r'''#!/usr/bin/python3
# Trusted lifecycle supervisor. Never execute project code with host privileges.
import base64
from contextlib import contextmanager
import ctypes
import errno
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import select
import selectors
import signal
import sys
import time
import uuid

POOL = Path("__PROJECT_POOL_CGROUP__")
RUNTIME_USER = "__RUNTIME_USER__"
LOCK = Path("/run/lock/cocalc-project-cgroups.lock")
STATE = Path("/run/cocalc-managed-project-jobs")
PODMAN = "/opt/cocalc/container-runtime/current/bin/podman"
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
JOB = re.compile(r"job-(\d+)-(\d+)-(\d+)-(\d+)-(\d+)-(" + UUID + r")$")
# The OOM policy of every project process (as the project launcher applies).
PROJECT_OOM_SCORE_ADJ = "500"
LEGACY_JOB = re.compile(r"job-\d+-\d+-\d+-\d+-" + UUID + r"$")

class LifecycleBusy(RuntimeError):
    pass

class AdmissionBlocked(RuntimeError):
    pass

class AdmissionCancelled(RuntimeError):
    pass

def stdin_closed():
    # The runtime cancels by ending stdin, then SIGKILLs sudo 45s later, while
    # admission may wait much longer for the lifecycle lock. Detect the hangup
    # without reading: the job configuration may still be queued unread.
    hangup = select.POLLHUP | select.POLLERR | getattr(select, "POLLRDHUP", 0)
    poller = select.poll()
    poller.register(0, select.POLLIN | getattr(select, "POLLRDHUP", 0))
    return any(events & hangup for _, events in poller.poll(0))

@contextmanager
def lifecycle_lock(wait=15, cancelled=None):
    fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        if os.fstat(fd).st_uid != 0:
            raise RuntimeError("untrusted lifecycle lock")
        until = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if cancelled is not None and cancelled():
                    raise AdmissionCancelled("cancelled while waiting for the lifecycle lock")
                if time.monotonic() >= until:
                    raise LifecycleBusy("project lifecycle busy")
                time.sleep(0.05)
        yield fd
    finally:
        os.close(fd)

def require_inherited_lock():
    # These operations are internal calls from the root storage wrapper, which
    # already holds fd 9. Never acquire a second open-file-description lock.
    actual, expected = os.fstat(9), LOCK.stat()
    if (actual.st_dev, actual.st_ino, actual.st_uid) != (expected.st_dev, expected.st_ino, 0):
        raise RuntimeError("missing lifecycle lock")
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)

def state_path(project):
    if not re.fullmatch(UUID, project):
        raise ValueError("invalid project")
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise RuntimeError("untrusted admission state")
    return STATE / project

def read_state(project):
    path = state_path(project)
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None

def write_state(project, value):
    path = state_path(project)
    temporary = path.with_name(project + ".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(path)

def parent_scope(project):
    parent = POOL / ("project-" + project)
    if not parent.is_dir() or parent.is_symlink() or parent.stat().st_uid != 0:
        raise RuntimeError("project containment unavailable")
    return parent

def member(pid, scope):
    expected = "/" + str(scope.relative_to(Path("/sys/fs/cgroup")))
    return "0::" + expected in Path(f"/proc/{pid}/cgroup").read_text().splitlines()

def active_state(project):
    value = read_state(project)
    parent = parent_scope(project)
    if (not value or value["status"] != "active" or
        value["inode"] != parent.stat().st_ino or
        not alive(value["init"], value["start"]) or not member(value["init"], parent)):
        raise AdmissionBlocked("project job admission is blocked")
    return value

def activate(project, init):
    with lifecycle_lock():
        previous = read_state(project)
        if previous and previous["status"] == "stopping":
            raise RuntimeError("project cleanup is unresolved")
        parent = parent_scope(project)
        start = identity(init)
        if not member(init, parent):
            raise RuntimeError("project generation is not contained")
        reap_project_locked(project)
        # Repeated finalization is idempotent; it cannot replace a live generation.
        if previous and previous["status"] == "active":
            if active_state(project)["init"] != init or previous["start"] != start:
                raise RuntimeError("project generation changed without cleanup")
            return
        if any(path.is_dir() for path in parent.iterdir()):
            raise RuntimeError("unresolved project job scopes")
        write_state(project, {"status": "active", "generation": str(uuid.uuid4()),
                             "inode": parent.stat().st_ino, "init": init, "start": start})

def begin_stop_locked(project):
    # Persist before either startup or main cgroup is killed. Failed teardown,
    # helper/worker crashes and retries must never reopen admission.
    write_state(project, {"status": "stopping"})
    parent = POOL / ("project-" + project)
    if parent.exists():
        parent_scope(project)
        (parent / "cgroup.kill").write_text("1\n")

def cleanup_locked(project):
    begin_stop_locked(project)
    parent = POOL / ("project-" + project)
    if parent.exists():
        parent_scope(project)
        failed = False
        until = time.monotonic() + 10
        for scope in parent.iterdir():
            if not scope.is_dir():
                continue
            try:
                validate_scope(scope)
                kill_scope(scope, max(0, until - time.monotonic()))
            except Exception:
                failed = True
        if failed:
            raise RuntimeError("project job cleanup not confirmed")
        kill_scope(parent, max(0, until - time.monotonic()))
    write_state(project, {"status": "stopped"})
    quarantine_path(project).unlink(missing_ok=True)

def validate_scope(scope):
    if (scope.is_symlink() or scope.stat().st_uid != 0 or
        not (JOB.fullmatch(scope.name) or LEGACY_JOB.fullmatch(scope.name))):
        raise RuntimeError("unrecognized job scope")

def identity(pid):
    text = Path(f"/proc/{pid}/stat").read_text()
    fields = text[text.rindex(")") + 2:].split()
    if fields[0] in ("Z", "X"):
        raise ProcessLookupError("process is dead")
    return fields[19]

def alive(pid, start):
    try:
        return identity(int(pid)) == start
    except (FileNotFoundError, ProcessLookupError):
        return False

class BackgroundWarningTracker:
    # The in-project supervisor may already have warned before killing its
    # process group. Only deduplicate diagnostics; never affect cgroup cleanup.
    note = (b"Background processes were terminated when the command exited; "
            b"use cocalc project terminal spawn for persistent services.\n")

    def __init__(self):
        self.seen = False
        self.tail = b""

    def observe(self, stream, chunk):
        if stream != "stderr" or self.seen:
            return
        text = self.tail + chunk
        self.seen = self.note in text
        self.tail = b"" if self.seen else text[-(len(self.note) - 1):]

# Podman's own processes for the exec session (e.g. conmon) can outlive the
# command for a moment. They are not the command's leftovers.
JOB_INFRASTRUCTURE = frozenset({"conmon", "podman", "catatonit", "crun", "runc"})

def process_name(pid):
    return Path(f"/proc/{pid}/comm").read_text().strip()

def live_scope_processes(scope, grace=0.5):
    # Diagnostic only. Cleanup always uses atomic cgroup.kill, never this count.
    # Allow exiting processes a moment to go, so that the "remaining job
    # processes" note is printed only for processes the command left behind.
    until = time.monotonic() + grace
    while True:
        try:
            pids = (scope / "cgroup.procs").read_text().split()
        except OSError:
            return 0
        count = 0
        for pid in pids:
            try:
                identity(int(pid))
                name = process_name(int(pid))
            except (OSError, ValueError):
                continue
            if name not in JOB_INFRASTRUCTURE:
                count += 1
        if count == 0 or time.monotonic() >= until:
            return count
        time.sleep(0.05)

def kill_scope(scope, timeout=10):
    # cgroup.kill covers fork/setsid/reparenting races, unlike PID enumeration.
    try:
        (scope / "cgroup.kill").write_text("1\n")
    except FileNotFoundError:
        if not scope.exists():
            return
        raise
    until = time.monotonic() + timeout
    while True:
        try:
            if "populated 0" in (scope / "cgroup.events").read_text().splitlines():
                scope.rmdir()
                return
        except FileNotFoundError:
            if not scope.exists():
                return
            raise
        except OSError as error:
            if error.errno != errno.EBUSY:
                raise
        if time.monotonic() >= until:
            raise RuntimeError("job containment cleanup not confirmed")
        time.sleep(0.05)

def quarantine_path(project):
    return state_path(project).with_suffix(".quarantine")

def reap_project_locked(project):
    # Only this project's cleanup gates its admission. No waits for dying
    # processes under the host-wide lock: subsequent sweeps retry busy scopes.
    quarantine = quarantine_path(project)
    try:
        sweep_project_locked(project)
    except Exception:
        temporary = quarantine.with_suffix(".quarantine.tmp")
        temporary.write_text(json.dumps({"cleanup_error": "job cleanup not confirmed",
                                         "observed_at": time.time()}))
        temporary.replace(quarantine)
        raise
    quarantine.unlink(missing_ok=True)

def sweep_project_locked(project):
    parent = POOL / ("project-" + project)
    if not parent.exists():
        return
    parent_scope(project)
    failed = False
    try:
        active_state(project)
        stopping = False
    except Exception:
        stopping = True
    for scope in parent.iterdir():
        if not scope.is_dir():
            continue
        try:
            validate_scope(scope)
            match = JOB.fullmatch(scope.name)
            expired = True  # Legacy scopes have no enforceable deadline.
            if match:
                owner, owner_start, guard, guard_start, deadline, _ = match.groups()
                expired = (stopping or time.monotonic() * 1000 >= int(deadline) or
                           not alive(owner, owner_start) or not alive(guard, guard_start))
            if expired:
                kill_scope(scope, timeout=0)
        except Exception:
            failed = True
    if failed:
        raise RuntimeError("abandoned job cleanup not confirmed")

def reap():
    failed = 0
    for parent in POOL.glob("project-*"):
        if not re.fullmatch("project-" + UUID, parent.name):
            continue
        try:
            with lifecycle_lock():
                reap_project_locked(parent.name.removeprefix("project-"))
        except Exception:
            failed += 1
    # This aggregate is diagnostic only (periodic caller logs a warning), never
    # an admission decision. Every other project has already been attempted.
    if failed:
        raise RuntimeError("some project job sweeps failed")

def confirm_cleanup():
    # Read-only, bounded recovery for identities emitted by this supervisor.
    # A successful global sweep is NOT evidence that a particular job is gone.
    jobs = config_from_stdin().get("jobs")
    if not isinstance(jobs, list) or len(jobs) > 64:
        raise ValueError("invalid cleanup queries")
    for job in jobs:
        if (not isinstance(job, dict) or
            not isinstance(job.get("project_id"), str) or
            not re.fullmatch(UUID, job["project_id"]) or
            not isinstance(job.get("scope"), str) or
            len(job["scope"]) > 256 or not JOB.fullmatch(job["scope"])):
            raise ValueError("invalid cleanup identity")
    confirmed = []
    with lifecycle_lock():
        # Refuse missing/untrusted mounts rather than treating them as cleanup.
        if POOL.is_symlink() or POOL.stat().st_uid != 0:
            raise RuntimeError("untrusted containment pool")
        for job in jobs:
            try:
                parent = POOL / ("project-" + job["project_id"])
                if parent.is_symlink():
                    continue
                if parent.exists():
                    parent_scope(job["project_id"])
                scope = parent / job["scope"]
                # lstat distinguishes absence from symlinks and read errors.
                try:
                    scope.lstat()
                except FileNotFoundError:
                    confirmed.append({"project_id": job["project_id"], "scope": job["scope"]})
            except OSError:
                continue
            except RuntimeError:
                continue
    print(json.dumps({"confirmed": confirmed}), flush=True)

def config_from_stdin():
    # Bound startup waiting and input before creating any execution authority.
    sel = selectors.DefaultSelector()
    sel.register(0, selectors.EVENT_READ)
    data = bytearray()
    until = time.monotonic() + 5
    try:
        while b"\n" not in data:
            if time.monotonic() >= until:
                raise RuntimeError("missing job configuration")
            if not sel.select(0.1):
                continue
            chunk = os.read(0, 4096)
            if not chunk:
                raise RuntimeError("job owner disconnected")
            data.extend(chunk)
            if len(data) > 128 * 1024:
                raise ValueError("job configuration too large")
        return json.loads(data.split(b"\n", 1)[0])
    finally:
        sel.close()

def apply_project_oom_policy(pid, proc=Path("/proc")):
    # A job inherits this supervisor's host-service OOM protection. Without
    # resetting it, at the project's memory limit the kernel spares a huge job
    # (e.g. parallel test workers) and kills the project's agent instead.
    path = proc / str(pid) / "oom_score_adj"
    path.write_text(PROJECT_OOM_SCORE_ADJ + "\n")
    if path.read_text().strip() != PROJECT_OOM_SCORE_ADJ:
        raise RuntimeError("project OOM policy not applied")

def launch_locked(scope, account, args, env, pipes):
    # Child cannot exec (or fork) until its parent has placed it in the scope
    # and verified membership under the same lock used by project stop.
    gate_read, gate_write = os.pipe()
    child = os.fork()
    if child == 0:
        try:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            signal.signal(signal.SIGINT, signal.SIG_DFL)
            os.dup2(pipes[0][0], 0)  # Replace the host control lease immediately.
            os.dup2(pipes[1][1], 1)
            os.dup2(pipes[2][1], 2)
            os.dup2(gate_read, 3)
            os.closerange(4, 65536)  # Includes the inherited lifecycle lock.
            if os.read(3, 1) != b"1":
                os._exit(125)
            os.close(3)
            os.setsid()
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.prctl(8, 0, 0, 0, 0) != 0:  # PR_SET_KEEPCAPS
                os._exit(125)
            os.initgroups(account.pw_name, account.pw_gid)
            os.setresgid(account.pw_gid, account.pw_gid, account.pw_gid)
            os.setresuid(account.pw_uid, account.pw_uid, account.pw_uid)
            caps = Path("/proc/self/status").read_text().splitlines()
            if any(int(line.split()[1], 16) for line in caps
                   if line.startswith(("CapEff:", "CapPrm:", "CapAmb:"))):
                os._exit(125)
            # Do not set PR_SET_NO_NEW_PRIVS: it is inherited through podman
            # exec, so sudo and other setuid tools would fail in agent commands
            # although they work in the same project's terminals. The command
            # runs as the host runtime user, which already execs into project
            # containers without that flag.
            os.chdir("/")
            # Supplied environment/argv are only used after dropping privileges.
            executable = PODMAN if Path(PODMAN).is_file() else "/usr/bin/podman"
            args = ["exec", "-e", "COCALC_MANAGED_JOB_SCOPE=" + scope.name, *args[1:]]
            os.execve(executable, [executable, *args], env)
        except BaseException:
            os._exit(125)
    os.close(gate_read)
    try:
        (scope / "cgroup.procs").write_text(str(child))
        if not member(child, scope):
            raise RuntimeError("launcher containment not confirmed")
        # Before the child can exec: it and everything it starts get it.
        apply_project_oom_policy(child)
        os.write(gate_write, b"1")
        return child
    except BaseException:
        # The child might still be outside the scope if migration failed.
        try:
            os.kill(child, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(child, 0)
        raise
    finally:
        os.close(gate_write)

def lease_connected():
    probe = selectors.DefaultSelector()
    probe.register(0, selectors.EVENT_READ)
    remaining = 64 * 1024
    until = time.monotonic() + 0.05
    try:
        while probe.select(0):
            if remaining <= 0 or time.monotonic() >= until:
                return False
            chunk = os.read(0, min(remaining, 4096))
            if not chunk:
                return False
            remaining -= len(chunk)
        return True
    finally:
        probe.close()

# Frames queued for the runtime before the helper stops reading the command's
# output. The command then blocks on its own pipe writes until the runtime
# catches up (backpressure), instead of fast output failing the whole job.
OUTPUT_HIGH_WATER = 64 * 1024
# After the command's processes are gone, how long remaining output and the
# exit frame may wait for a slow runtime before cleanup is reported unconfirmed.
OUTPUT_FINAL_DRAIN_SECONDS = 30

class OutputRelay:
    """Newline-delimited JSON frames to the runtime over a non-blocking fd."""
    def __init__(self, fd=1):
        self.fd = fd
        self.pending = bytearray()
    def emit(self, value):
        self.pending.extend(json.dumps(value, separators=(",", ":")).encode() + b"\n")
    @property
    def full(self):
        return len(self.pending) >= OUTPUT_HIGH_WATER
    def flush(self):
        if self.pending:
            try:
                del self.pending[:os.write(self.fd, self.pending)]
            except BlockingIOError:
                pass
    def wait_below_high_water(self, until):
        """Block, at most until `until`, while too much output is queued."""
        while self.full:
            remaining = until - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("job output transport stalled")
            select.select([], [self.fd], [], min(remaining, 0.5))
            self.flush()

# Rootless Podman moves itself into a scope of the runtime user's systemd
# session when it does not own its cgroup, i.e. out of the job's root-owned
# scope. Without a reachable user bus it stays; with cgroupfs it needs none.
NO_USER_BUS = "unix:path=/dev/null/cocalc-no-user-bus"

def launcher_config(config):
    args, env = config["args"], config["env"]
    if (not isinstance(args, list) or not args or args[0] != "exec" or
        not all(isinstance(x, str) and "\0" not in x for x in args) or
        not isinstance(env, dict) or
        not all(isinstance(k, str) and isinstance(v, str) and
                re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) and "\0" not in v
                for k, v in env.items())):
        raise ValueError("invalid launcher configuration")
    # Enforced here, not trusted from the caller.
    return args, dict(env, DBUS_SESSION_BUS_ADDRESS=NO_USER_BUS)

class ProjectRestarted(RuntimeError):
    pass

# Host maintenance (e.g. the I/O policy reconcile) can hold the lifecycle lock
# for a minute or more. Admission waits it out instead of failing the command.
ADMISSION_LOCK_WAIT_SECONDS = 120

def admission_wait(deadline):
    return max(0, min(ADMISSION_LOCK_WAIT_SECONDS, deadline - time.monotonic()))

def rejection_reason(error):
    # Fixed codes only: privileged diagnostics never reach the runtime.
    if isinstance(error, LifecycleBusy):
        return "host-busy"
    if isinstance(error, AdmissionBlocked):
        return "project-not-running"
    if isinstance(error, ProjectRestarted):
        return "project-restarted"
    if isinstance(error, AdmissionCancelled):
        return "cancelled"
    if isinstance(error, ValueError):
        return "invalid-request"
    return "admission-failed"

def reject(error):
    # Only before the scope exists, so no process was launched. Without this
    # frame the runtime could not tell a refusal from an unconfirmed cleanup.
    frame = json.dumps({"type": "rejected", "reason": rejection_reason(error)}).encode() + b"\n"
    try:
        os.write(1, frame)
    except OSError:
        pass

def supervise(project, job, owner, timeout_ms):
    admitted = time.monotonic()
    try:
        if not re.fullmatch(UUID, project) or not re.fullmatch(UUID, job):
            raise ValueError("invalid job identity")
        if not 0 < timeout_ms <= 86400000:
            raise ValueError("invalid deadline")
        deadline = admitted + timeout_ms / 1000
        account = pwd.getpwnam(RUNTIME_USER)
        if account.pw_uid == 0 or account.pw_gid == 0:
            raise ValueError("managed jobs require an unprivileged runtime account")
        if Path(f"/proc/{owner}").stat().st_uid != account.pw_uid:
            raise ValueError("job owner is not the runtime user")
        owner_start = identity(owner)
        with lifecycle_lock(admission_wait(deadline), cancelled=stdin_closed):
            generation = active_state(project)["generation"]
        args, env = launcher_config(config_from_stdin())
    except Exception as error:
        reject(error)
        raise
    parent = POOL / ("project-" + project)
    # Kernel-owned directory name is durable reaper metadata, including the
    # monotonic hard deadline. A SIGSTOP'ed but live guard cannot renew it.
    scope = parent / f"job-{owner}-{owner_start}-{os.getpid()}-{identity(os.getpid())}-{int(deadline * 1000)}-{job}"
    child = None
    completed = False
    pipes = []
    sel = selectors.DefaultSelector()
    relay = OutputRelay(1)
    emit, flush = relay.emit, relay.flush
    background_warning = BackgroundWarningTracker()
    stopped = False
    result = 1
    final_until = None
    # Set just before the scope is created; until then nothing can need cleanup.
    attempted = False
    rejection = None
    def stop(*_):
        nonlocal stopped
        stopped = True
    def emit_output(stream, chunk):
        background_warning.observe(stream, chunk)
        emit({"type": "output", "stream": stream,
              "data": base64.b64encode(chunk).decode("ascii")})
    os.set_blocking(1, False)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        with lifecycle_lock(admission_wait(deadline),
                            cancelled=lambda: stopped or stdin_closed()):
            reap_project_locked(project)
            if active_state(project)["generation"] != generation:
                raise ProjectRestarted("project generation changed before admission")
            # Observe cancellation after the sweep/lock wait, not before it.
            if stopped or time.monotonic() >= deadline or not alive(owner, owner_start) or not lease_connected():
                result = 130
                return
            attempted = True
            scope.mkdir(mode=0o755)
            if not (scope / "cgroup.kill").exists():
                raise RuntimeError("atomic job cancellation unavailable")
            # Publish the root-owned identity before creating any process. The
            # short write is atomic (PIPE_BUF); failure prevents launch. Readers
            # can later check absence under this same lock: this invocation never
            # creates the scope again, even if its final cleanup frame is lost.
            identity_frame = json.dumps({"type": "scope", "scope": scope.name}).encode() + b"\n"
            if os.write(1, identity_frame) != len(identity_frame):
                raise RuntimeError("job identity transport failed")
            for _ in range(3):
                pipes.append(os.pipe())
            child = launch_locked(scope, account, args, env, pipes)
        os.close(pipes[0][0])
        os.close(pipes[1][1])
        os.close(pipes[2][1])
        heartbeat = pipes[0][1]
        os.set_blocking(heartbeat, False)
        sel.register(0, selectors.EVENT_READ, "lease")
        for fd, stream in [(pipes[1][0], "stdout"), (pipes[2][0], "stderr")]:
            os.set_blocking(fd, False)
            sel.register(fd, selectors.EVENT_READ, stream)
        last_lease = last_beat = time.monotonic()
        while not stopped:
            now = time.monotonic()
            # A dead owner is caught by alive() at once; the lease only covers
            # a live but unresponsive one. Its event loop can stall for many
            # seconds under I/O pressure (16 s on wstein, 2026-10-30), which
            # with a 5 s lease killed the command and left its cleanup unproven.
            if now >= deadline or now - last_lease >= 30 or not alive(owner, owner_start):
                stopped = True
                break
            # The in-project supervisor is defense in depth, not the boundary.
            if now - last_beat >= 1:
                try:
                    os.write(heartbeat, b".\n")
                except (BrokenPipeError, BlockingIOError):
                    pass
                last_beat = now
            if relay.full:
                # Backpressure: leave the command's pipes unread, so it blocks
                # on its writes, until the runtime reads the queued frames.
                # Lease, heartbeat, deadline and exit checks continue.
                readable, _, _ = select.select([0], [relay.fd], [], 0.05)
                if readable:
                    if not os.read(0, 4096):
                        stopped = True
                    last_lease = time.monotonic()
            else:
                for key, _ in sel.select(0.05):
                    chunk = os.read(key.fd, 4096)
                    if key.data == "lease":
                        if not chunk:
                            stopped = True
                        last_lease = time.monotonic()
                    elif chunk:
                        emit_output(key.data, chunk)
                    else:
                        sel.unregister(key.fd)
            flush()
            pid, status = os.waitpid(child, os.WNOHANG)
            if pid:
                child = None
                completed = True
                result = os.waitstatus_to_exitcode(status)
                break
        if stopped:
            result = 130
    except Exception as error:
        if not attempted:
            rejection = error
        raise
    finally:
        # Even success kills detached leftovers. Do not report success until
        # populated=0 AND rmdir confirm that there is no remaining authority.
        final_until = time.monotonic() + OUTPUT_FINAL_DRAIN_SECONDS
        try:
            leftovers = 0
            # Before the scope was attempted there is nothing to kill, so do not
            # wait for the lock again (it may be why admission failed).
            if attempted:
                with lifecycle_lock():
                    leftovers = live_scope_processes(scope) if completed and not stopped else 0
                    kill_scope(scope)
            if child is not None:
                os.waitpid(child, 0)
            for fd in ([pipes[0][0]] + [pair[1] for pair in pipes]) if pipes else []:
                try:
                    os.close(fd)
                except OSError:
                    pass
            # Drain output after all writers have exited, without a lifetime buffer.
            for pair in pipes[1:]:
                fd = pair[0]
                while True:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        break
                    relay.wait_below_high_water(final_until)
                    emit_output("stdout" if pair is pipes[1] else "stderr", chunk)
                    flush()
            if leftovers and not background_warning.seen:
                note = ("Remaining job processes were terminated when the command exited; "
                        "use cocalc project terminal spawn for persistent services.\n")
                emit({"type": "output", "stream": "stderr",
                      "data": base64.b64encode(note.encode()).decode("ascii")})
            if rejection is not None:
                emit({"type": "rejected", "reason": rejection_reason(rejection)})
            else:
                emit({"type": "exit", "code": result, "cleanup": True})
        except Exception:
            # Leave the cgroup for the independent orphan sweep; no clean exit frame.
            raise RuntimeError("job containment cleanup not confirmed") from None
        finally:
            sel.close()
            until = max(time.monotonic() + 1, final_until or 0)
            while relay.pending and time.monotonic() < until:
                try:
                    flush()
                except BrokenPipeError:
                    break
                time.sleep(0.01)

if __name__ == "__main__":
    try:
        if os.geteuid() != 0:
            raise RuntimeError("requires trusted runtime helper")
        if sys.argv[1:] == ["reap"]:
            reap()
        elif sys.argv[1:] == ["confirm-cleanup"]:
            confirm_cleanup()
        elif len(sys.argv) == 4 and sys.argv[1] == "activate":
            activate(sys.argv[2], int(sys.argv[3]))
        elif len(sys.argv) == 3 and sys.argv[1] in ("begin-stop-locked", "cleanup-locked"):
            require_inherited_lock()
            if sys.argv[1] == "begin-stop-locked":
                begin_stop_locked(sys.argv[2])
            else:
                cleanup_locked(sys.argv[2])
        elif len(sys.argv) == 6 and sys.argv[1] == "run":
            supervise(sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
        else:
            raise ValueError("invalid helper operation")
    except Exception:
        print("Managed job containment unavailable or cleanup unconfirmed", file=sys.stderr)
        sys.exit(1)
'''

RUNTIME_STORAGE_PATH_HELPER = r'''#!/usr/bin/python3
"""Root-owned, openat2-anchored path mutations for cocalc-runtime-storage.

The sudo caller owns /opt/cocalc/project-host, so this helper must never load
code, Node, or native addons from that tree.  Keep this file self-contained and
installed below /usr/local with root ownership.
"""

import contextlib
import ctypes
import errno
import fcntl
import json
import os
import pwd
import re
import select
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.parse


ALLOWED_ROOTS = {
    "/mnt/cocalc",
    "/mnt/cocalc-scratch",
    "/opt/cocalc/container-runtime",
    "/opt/cocalc/project-bundles",
    "/opt/cocalc/project-host",
    "/opt/cocalc/tools",
    "/var/lib/cocalc",
    "/var/lib/cocalc/star/project-host/0/cache",
    "/var/lib/cocalc/star/project-host/0/secrets/rustic",
}
# Backup credentials are read only by the rustic verbs.
SECRET_ROOTS = {"/var/lib/cocalc/star/project-host/0/secrets/rustic"}
# Beneath these roots generic verbs reach only the listed paths with the
# listed verbs, or nothing within the listed protected subtrees.  Owning the
# image behind /mnt/cocalc would be raw access to that filesystem, so the
# images only take truncate, and only to create a new one.
GENERIC_ONLY_PATHS = {"/var/lib/cocalc": ({"btrfs.img", "cocalc.img"}, {"truncate"})}
CREATE_ONLY_ROOTS = {"/var/lib/cocalc"}
GENERIC_PROTECTED_PATHS = {"/mnt/cocalc": ("data/secrets", ".cocalc-confined-restore")}
# The data filesystem's root stays root-owned: BEES and the R1 project-root
# hardening rely on it, so no generic verb may change it.
GENERIC_FIXED_ROOTS = {"/mnt/cocalc"}
# Verbs that act on a whole tree must not take a protected subtree with them.
TREE_COMMANDS = {"copy-tree-preserve", "copy-tree-reflink", "rename", "rm", "rmdir"}
STICKY_ROOTS = {"/mnt/cocalc-scratch"}
RUNTIME_USER = "__RUNTIME_USER__"
# R1 project runtime ids (P), outside every subordinate range.
PROJECT_RUNTIME_ID_START = 1073741824
PROJECT_RUNTIME_ID_COUNT = 65536
SUBID_FILES = ("/etc/subuid", "/etc/subgid")
COMMANDS = {
    "chmod",
    "chattr-cow",
    "chown",
    "copy-tree-preserve",
    "copy-tree-reflink",
    "mkdir",
    "rename",
    "rm",
    "rmdir",
    "truncate",
}
ANCHORED_COMMANDS = {
    "mount-overlay-project",
    "normalize-rootfs",
    "umount-overlay-project",
}
RUSTIC_COMMANDS = {
    "rustic-project-backup",
    "rustic-project-restore",
    "rustic-rootfs-backup",
    "rustic-rootfs-restore",
}
RUSTIC_PROFILE_MAX_BYTES = 1024 * 1024
RUSTIC_PROFILE_KEYS = {"repository", "password", "options"}
RUSTIC_OPTION_KEYS = {
    "access_key_id",
    "bucket",
    "endpoint",
    "region",
    "root",
    "secret_access_key",
}
ALLOW_LOOPBACK_RUSTIC_REST = "__ALLOW_LOOPBACK_RUSTIC_REST__" == "1"
# Sparse files make apparent size independent of disk usage, and Rustic reads
# every hole. Files larger than the limit are not backed up; the decision uses
# the same apparent size as Rustic, and files exactly at the limit are kept.
# The caller derives project limits from the disk quota; clamp them so it can
# neither disable the limit nor make ordinary files ineligible.
RUSTIC_BACKUP_DEFAULT_MAX_FILE_BYTES = 100 * 1000**3
RUSTIC_BACKUP_MIN_MAX_FILE_BYTES = 1000**3
RUSTIC_BACKUP_CEILING_MAX_FILE_BYTES = 1000**4
OVERSIZED_FILES_MARKER = "COCALC_BACKUP_OVERSIZED_FILES"
OVERSIZED_FILES_MAX_PATHS = 20
OVERSIZED_FILES_MAX_RECORD_BYTES = 1024 * 1024
OVERSIZED_SCAN_MAX_SUBPATHS = 1000
OVERSIZED_SCAN_MAX_RUNTIME_SECONDS = 10 * 60
# One open directory per level: well below the open-file limit.
OVERSIZED_SCAN_MAX_DEPTH = 512
# scan-changed-since: whether anything in a project changed after a time (its
# latest snapshot). The caller only needs to know whether anything besides its
# own runtime files changed, so a few paths are enough.
CHANGED_SINCE_MAX_PATHS = 64
CHANGED_SINCE_MAX_RUNTIME_SECONDS = 60
# The unprivileged caller cannot signal this root-owned helper, so its own
# timeout cannot stop Rustic. Supervise every child here instead.
RUSTIC_MAX_RUNTIME_SECONDS = 12 * 60 * 60
RUSTIC_TERMINATE_GRACE_SECONDS = 10
PR_SET_PDEATHSIG = 1
SYS_OPENAT2 = 437
RESOLVE_NO_MAGICLINKS = 0x02
RESOLVE_NO_SYMLINKS = 0x04
RESOLVE_BENEATH = 0x08
RESOLVE_FLAGS = RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH
RESOLVE_NO_XDEV = 0x01
RESOLVE_IN_ROOT = 0x10
O_PATH = getattr(os, "O_PATH", 0o10000000)
LIBC = ctypes.CDLL(None, use_errno=True)


class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]


def fail(message):
    raise ValueError(message)


def validate_relative(path, *, allow_root=False):
    if allow_root and path == ".":
        return
    if not path or path.startswith("/"):
        fail(f"path must be relative: {path!r}")
    if any(part in ("", ".", "..") for part in path.split("/")):
        fail(f"path must stay beneath root: {path!r}")


def openat2(dirfd, path, flags, mode=0, resolve=RESOLVE_FLAGS):
    encoded = os.fsencode(path)
    if b"\0" in encoded:
        fail("path contains NUL")
    how = OpenHow(flags=flags, mode=mode, resolve=resolve)
    result = LIBC.syscall(
        SYS_OPENAT2,
        ctypes.c_int(dirfd),
        ctypes.c_char_p(encoded),
        ctypes.byref(how),
        ctypes.sizeof(how),
    )
    if result < 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), path)
    return result


def open_root(root, allowed_roots):
    if root not in allowed_roots or os.path.realpath(root) != root:
        fail(f"root is not allowed: {root!r}")
    return os.open(root, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)


def open_parent(rootfd, path):
    parts = path.split("/")
    parent = "/".join(parts[:-1]) or "."
    fd = openat2(rootfd, parent, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    return fd, parts[-1]


def open_existing(rootfd, path):
    return openat2(rootfd, path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)


def mkdir_beneath(rootfd, path, recursive, mode):
    if not recursive:
        parentfd, name = open_parent(rootfd, path)
        try:
            os.mkdir(name, mode, dir_fd=parentfd)
        finally:
            os.close(parentfd)
        return
    current = os.dup(rootfd)
    try:
        for part in path.split("/"):
            try:
                os.mkdir(part, mode, dir_fd=current)
            except FileExistsError:
                pass
            nextfd = openat2(current, part, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            os.close(current)
            current = nextfd
    finally:
        os.close(current)


def remove_entry(parentfd, name, recursive, force):
    for _attempt in range(4):
        try:
            info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
        except FileNotFoundError:
            if force:
                return
            raise
        if stat.S_ISDIR(info.st_mode):
            if not recursive:
                raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), name)
            try:
                childfd = openat2(
                    parentfd,
                    name,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK | os.O_CLOEXEC,
                )
            except (FileNotFoundError, NotADirectoryError):
                continue
            try:
                for child in os.listdir(childfd):
                    remove_entry(childfd, child, True, force)
            finally:
                os.close(childfd)
            try:
                os.rmdir(name, dir_fd=parentfd)
                return
            except (FileNotFoundError, NotADirectoryError):
                if force:
                    return
                continue
        else:
            try:
                os.unlink(name, dir_fd=parentfd)
                return
            except FileNotFoundError:
                if force:
                    return
                continue
            except IsADirectoryError:
                continue
    raise OSError(errno.EBUSY, "path changed repeatedly during removal", name)


def parse_rustic(argv):
    command = argv[0]
    values = {"tag": [], "delete": False, "no-cache": False}
    value_options = {
        "--root",
        "--path",
        "--profile-root",
        "--profile-path",
        "--host",
        "--parent",
        "--snapshot",
        "--tag",
        "--max-file-bytes",
    }
    i = 1
    while i < len(argv):
        option = argv[i]
        if option in ("--delete", "--no-cache"):
            key = option[2:]
            if values[key]:
                fail(f"duplicate {option}")
            values[key] = True
            i += 1
            continue
        if option not in value_options or i + 1 >= len(argv):
            fail(f"invalid Rustic option: {option}")
        key = option[2:]
        if key == "tag":
            values["tag"].append(argv[i + 1])
        elif key in values:
            fail(f"duplicate Rustic option: {option}")
        else:
            values[key] = argv[i + 1]
        i += 2

    common = {"root", "path", "profile-root", "profile-path", "tag", "delete", "no-cache"}
    allowed = {
        "rustic-project-backup": common | {"host", "parent", "max-file-bytes"},
        "rustic-rootfs-backup": common | {"host"},
        "rustic-project-restore": common | {"snapshot"},
        "rustic-rootfs-restore": common | {"snapshot"},
    }[command]
    if any(key not in allowed for key in values):
        fail("option is not valid for Rustic command")
    required = {"root", "path", "profile-root", "profile-path"}
    required.add("host" if command.endswith("backup") else "snapshot")
    for key in required:
        if key not in values:
            fail(f"missing --{key}")
    if values["delete"] and command != "rustic-rootfs-restore":
        fail("--delete is only valid for rootfs restore")
    if values["no-cache"] and command != "rustic-project-restore":
        fail("--no-cache is only valid for project restore")
    if values["tag"] and not command.endswith("backup"):
        fail("--tag is only valid for backup")
    validate_relative(values["path"], allow_root=True)
    validate_relative(values["profile-path"])
    for name in ("host", "parent", "snapshot"):
        value = values.get(name)
        if value is None:
            continue
        if (
            not value
            or value.startswith("-")
            or len(value) > 4096
            or any(ord(char) < 32 or ord(char) == 127 for char in value)
        ):
            fail(f"invalid Rustic {name}")
    for tag in values["tag"]:
        if (
            not tag
            or tag.startswith("-")
            or len(tag) > 1024
            or any(ord(char) < 32 or ord(char) == 127 for char in tag)
        ):
            fail("invalid Rustic tag")
    if command == "rustic-rootfs-backup":
        values["max-file-bytes"] = parse_max_file_bytes(None)
    elif "max-file-bytes" in values:
        values["max-file-bytes"] = parse_max_file_bytes(values["max-file-bytes"])
    else:
        # Project-host versions that cannot report skipped files do not ask
        # for a limit; never skip files they would not know about.
        values["max-file-bytes"] = None
    return command, values


def parse_max_file_bytes(value):
    if value is None:
        return RUSTIC_BACKUP_DEFAULT_MAX_FILE_BYTES
    if not re.fullmatch(r"[1-9][0-9]{0,18}", value):
        fail("invalid max-file-bytes")
    return min(
        max(int(value), RUSTIC_BACKUP_MIN_MAX_FILE_BYTES),
        RUSTIC_BACKUP_CEILING_MAX_FILE_BYTES,
    )


def read_validated_rustic_profile(rootfd, path, allow_loopback_rest=False):
    fd = openat2(rootfd, path, os.O_RDONLY | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            fail("Rustic profile must be a regular file")
        if info.st_size <= 0 or info.st_size > RUSTIC_PROFILE_MAX_BYTES:
            fail("Rustic profile has invalid size")
        data = bytearray()
        while len(data) <= RUSTIC_PROFILE_MAX_BYTES:
            chunk = os.read(fd, min(65536, RUSTIC_PROFILE_MAX_BYTES + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
        if len(data) > RUSTIC_PROFILE_MAX_BYTES:
            fail("Rustic profile is too large")
    finally:
        os.close(fd)
    try:
        document = tomllib.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as err:
        fail(f"invalid Rustic profile: {err}")
    if set(document) != {"repository"} or not isinstance(
        document["repository"], dict
    ):
        fail("Rustic profile must contain only [repository]")
    repository = document["repository"]
    if not set(repository).issubset(RUSTIC_PROFILE_KEYS):
        fail("Rustic profile contains unsupported repository keys")
    if not {"repository", "password"}.issubset(repository):
        fail("Rustic profile is missing repository or password")
    for key in ("repository", "password"):
        if not isinstance(repository[key], str):
            fail(f"Rustic profile {key} must be a string")
    repository_url = repository["repository"]
    if repository_url == "opendal:s3":
        options = repository.get("options", {})
        if not isinstance(options, dict) or set(options) != RUSTIC_OPTION_KEYS:
            fail("Rustic profile contains unsupported repository options")
        if any(
            not isinstance(value, str)
            or not value
            or any(ord(char) < 32 or ord(char) == 127 for char in value)
            for value in options.values()
        ):
            fail("Rustic repository options must be nonempty strings")
        endpoint = urllib.parse.urlsplit(options["endpoint"])
        if (
            endpoint.scheme != "https"
            or not endpoint.hostname
            or endpoint.username is not None
            or endpoint.password is not None
        ):
            fail("privileged Rustic requires an HTTPS object-store endpoint")
    elif allow_loopback_rest and repository_url.startswith("rest:"):
        if "options" in repository:
            fail("loopback Rustic REST profiles do not support options")
        endpoint = urllib.parse.urlsplit(repository_url[len("rest:") :])
        try:
            port = endpoint.port
        except ValueError:
            fail("privileged Rustic loopback REST endpoint has an invalid port")
        if (
            endpoint.scheme != "http"
            or endpoint.hostname not in {"127.0.0.1", "::1"}
            or port is None
            or endpoint.path in {"", "/"}
            or endpoint.query
            or endpoint.fragment
        ):
            fail("privileged Rustic REST endpoint must use local loopback HTTP")
    else:
        fail("privileged Rustic requires the managed opendal:s3 backend")
    return bytes(data)


def write_private_rustic_profile(
    data, directory="/run/cocalc-rustic-profiles", required_uid=0
):
    try:
        os.mkdir(directory, 0o700)
    except FileExistsError:
        pass
    info = os.lstat(directory)
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != required_uid
        or stat.S_IMODE(info.st_mode) & 0o077
    ):
        fail("unsafe privileged Rustic profile directory")
    fd, path = tempfile.mkstemp(prefix="profile-", suffix=".toml", dir=directory)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except Exception:
        os.unlink(path)
        raise
    return path


RUSTIC_CANDIDATES = ("/usr/local/libexec/cocalc-rustic",)


def select_privileged_rustic_binary(candidates=None):
    require_root_ownership = candidates is None
    candidates = candidates or RUSTIC_CANDIDATES
    for candidate in candidates:
        try:
            info = os.stat(candidate)
        except FileNotFoundError:
            continue
        if (
            stat.S_ISREG(info.st_mode)
            and (not require_root_ownership or info.st_uid == 0)
            and not stat.S_IMODE(info.st_mode) & 0o022
            and os.access(candidate, os.X_OK)
        ):
            return candidate
    fail("trusted privileged Rustic binary is unavailable")


def raise_on_signal(signum, _frame):
    fail(f"interrupted by signal {signum}")


def parent_death_signal(parent_pid):
    def setup():
        # Kill the child if this helper dies before it can clean up.
        LIBC.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        if os.getppid() != parent_pid:
            os._exit(1)

    return setup


def terminate_process_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=RUSTIC_TERMINATE_GRACE_SECONDS)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()


# The caller (sudo) as of this helper's start: a helper reparented since
# then has lost its caller, also between supervised commands.
CALLER_PID = os.getppid()


def run_supervised(args, *, deadline, quiet=False, on_stdout=None, **kwargs):
    """Run args in its own process group and never leave it running.

    The caller is sudo, which an unprivileged timeout may kill outright. Stop
    the whole group when the caller disappears, the deadline passes, or this
    helper is interrupted, and return the exit status otherwise.
    """
    caller = CALLER_PID
    if os.getppid() != caller:
        fail(f"caller exited; not starting {os.path.basename(args[0])}")
    # A shared deadline (several scans, then Rustic) may already be spent.
    if time.monotonic() >= deadline:
        fail(f"deadline exceeded; not starting {os.path.basename(args[0])}")
    if on_stdout is not None:
        stdout = subprocess.PIPE
    else:
        stdout = subprocess.DEVNULL if quiet else None
    proc = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=stdout,
        stderr=subprocess.DEVNULL if quiet else None,
        start_new_session=True,
        preexec_fn=parent_death_signal(os.getpid()),
        **kwargs,
    )
    try:
        reading = on_stdout is not None
        while True:
            if reading:
                ready, _, _ = select.select([proc.stdout], [], [], 1)
                if ready:
                    chunk = os.read(proc.stdout.fileno(), 65536)
                    if chunk:
                        on_stdout(chunk)
                    else:
                        reading = False
            else:
                try:
                    return proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass
            if os.getppid() != caller:
                fail(f"caller exited; stopped {os.path.basename(args[0])}")
            if time.monotonic() >= deadline:
                fail(f"deadline exceeded; stopped {os.path.basename(args[0])}")
    finally:
        if proc.returncode is None:
            terminate_process_group(proc)
        if proc.stdout is not None:
            proc.stdout.close()


def new_oversized_report(max_file_bytes):
    return {"max_file_bytes": max_file_bytes, "count": 0, "files": []}


def add_oversized_file(report, path, size):
    report["count"] += 1
    if len(report["files"]) < OVERSIZED_FILES_MAX_PATHS:
        report["files"].append({"path": path, "size": size})


# The oversized-file walk, run by scan_oversized_files as a supervised child
# with the tree as its working directory. It prints find's former records
# ("<size> <path>\0"). Each directory is opened relative to its parent
# without following symlinks, so the walk cannot leave the tree; and unlike
# find it does not take a directory whose (device, inode) equals an
# ancestor's for a loop: OverlayFS with xino=off, as project root filesystems
# are mounted, does not give directories unique inode numbers, and find then
# failed on a loop that does not exist. Without symlinks there are no loops.
# Arguments: max file bytes, 1 for -xdev, maximum depth.
OVERSIZED_WALK_PROGRAM = """
import os, sys
limit, xdev, max_depth = int(sys.argv[1]), sys.argv[2] == "1", int(sys.argv[3])
out = sys.stdout.buffer
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
try:
    root = os.open(".", flags)
    root_dev = os.fstat(root).st_dev
    stack = [(root, os.scandir(root), b"")]
    while stack:
        fd, entries, rel = stack[-1]
        entry = next(entries, None)
        if entry is None:
            entries.close()
            os.close(fd)
            stack.pop()
            continue
        if entry.name == ".snapshots":
            continue
        name = os.fsencode(entry.name)
        try:
            # The type comes from the listing: only regular files (for their
            # size) and, with -xdev, directories (for their device) are stat'ed.
            if entry.is_file(follow_symlinks=False):
                size = entry.stat(follow_symlinks=False).st_size
                if size > limit:
                    out.write(b"%d %s\\0" % (size, rel + name))
                continue
            if not entry.is_dir(follow_symlinks=False):
                continue
            if xdev and entry.stat(follow_symlinks=False).st_dev != root_dev:
                continue
            if len(stack) >= max_depth:
                sys.exit("directory tree too deep to scan for large files")
            child = os.open(entry.name, flags, dir_fd=fd)
        except FileNotFoundError:
            continue  # removed since it was listed
        stack.append((child, os.scandir(child), rel + name + b"/"))
    out.flush()
except OSError as err:
    sys.exit(f"oversized file scan: {err.strerror}")
"""


def scan_oversized_files(
    datafd, *, max_file_bytes, one_file_system, deadline, report=None, prefix=""
):
    """Find regular files Rustic will skip, without reading their contents."""
    # Isolated: the working directory is the user's tree, which must not
    # supply modules to a root Python.
    args = [
        sys.executable or "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        OVERSIZED_WALK_PROGRAM,
        str(max_file_bytes),
        "1" if one_file_system else "0",
        str(OVERSIZED_SCAN_MAX_DEPTH),
    ]
    if report is None:
        report = new_oversized_report(max_file_bytes)
    pending = bytearray()

    def on_stdout(chunk):
        pending.extend(chunk)
        while True:
            end = pending.find(b"\0")
            if end < 0:
                break
            size, _, path = bytes(pending[:end]).partition(b" ")
            del pending[: end + 1]
            add_oversized_file(report, prefix + os.fsdecode(path), int(size))
        if len(pending) > OVERSIZED_FILES_MAX_RECORD_BYTES:
            fail("oversized file scan produced an unbounded record")

    status = run_supervised(
        args,
        deadline=deadline,
        on_stdout=on_stdout,
        cwd=f"/proc/self/fd/{datafd}",
        env={"LANG": "C", "PATH": "/usr/bin:/bin"},
        pass_fds=(datafd,),
    )
    if status != 0 or pending:
        fail("unable to scan for files larger than the backup limit")
    return report


# The change walk, run by scan_changed_since like the oversized-file walk (the
# tree as working directory, directories opened relative to their parent
# without following symlinks, one filesystem). It prints the path ("." for
# the top) of each entry whose ctime is at or after the given time, each
# followed by \\0, and stops after the given number. ctime moves with every
# write, chmod, rename and link and, on the parent directory, every delete;
# an unprivileged process cannot set it. The top-level .snapshots directory
# only holds the project's snapshots, so managing them is not a change. Any
# other directory on another filesystem ends the walk with status 3.
# Arguments: time in ns, maximum paths, maximum depth.
CHANGED_SINCE_WALK_PROGRAM = """
import os, sys
since_ns, max_paths, max_depth = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
out = sys.stdout.buffer
# O_NOATIME: reading a directory must not write its access time, which on a
# relatime mount would change the subvolume the caller checks is unchanged.
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NOATIME
found = 0
def report(path):
    global found
    out.write(path + b"\\0")
    found += 1
    if found >= max_paths:
        out.flush()
        sys.exit(0)
try:
    root = os.open(".", flags)
    info = os.fstat(root)
    root_dev = info.st_dev
    if info.st_ctime_ns >= since_ns:
        report(b".")
    stack = [(root, os.scandir(root), b"")]
    while stack:
        fd, entries, rel = stack[-1]
        entry = next(entries, None)
        if entry is None:
            entries.close()
            os.close(fd)
            stack.pop()
            continue
        if not rel and entry.name == ".snapshots":
            continue
        name = os.fsencode(entry.name)
        try:
            st = entry.stat(follow_symlinks=False)
            if st.st_ctime_ns >= since_ns:
                report(rel + name)
            if not entry.is_dir(follow_symlinks=False):
                continue
            if st.st_dev != root_dev:
                # A nested subvolume or mount: changes below it move neither
                # the ctimes seen here nor the project's generation. Can't
                # tell (exit status 3).
                out.flush()
                sys.exit(3)
            if len(stack) >= max_depth:
                sys.exit("directory tree too deep to scan for changes")
            child = os.open(entry.name, flags, dir_fd=fd)
        except FileNotFoundError:
            continue  # removed since it was listed: its directory changed
        stack.append((child, os.scandir(child), rel + name + b"/"))
    out.flush()
except OSError as err:
    sys.exit(f"change scan: {err.strerror}")
"""


def scan_changed_since(datafd, *, since_ns, deadline):
    """Up to CHANGED_SINCE_MAX_PATHS paths changed at or after since_ns,
    without reading any file."""
    # Isolated: the working directory is the user's tree, which must not
    # supply modules to a root Python (needs Python >= 3.11: -I implies -P).
    args = [
        sys.executable or "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        CHANGED_SINCE_WALK_PROGRAM,
        str(since_ns),
        str(CHANGED_SINCE_MAX_PATHS),
        str(OVERSIZED_SCAN_MAX_DEPTH),
    ]
    paths = []
    pending = bytearray()

    def on_stdout(chunk):
        pending.extend(chunk)
        while True:
            end = pending.find(b"\0")
            if end < 0:
                break
            paths.append(os.fsdecode(bytes(pending[:end])))
            del pending[: end + 1]
        if (
            len(paths) > CHANGED_SINCE_MAX_PATHS
            or len(pending) > OVERSIZED_FILES_MAX_RECORD_BYTES
        ):
            fail("change scan produced unbounded output")

    status = run_supervised(
        args,
        deadline=deadline,
        on_stdout=on_stdout,
        cwd=f"/proc/self/fd/{datafd}",
        env={"LANG": "C", "PATH": "/usr/bin:/bin"},
        pass_fds=(datafd,),
    )
    foreign_filesystem = status == 3
    if (status != 0 and not foreign_filesystem) or pending:
        fail("unable to scan for changes")
    return {
        "since_ns": since_ns,
        "paths": paths,
        "truncated": len(paths) >= CHANGED_SINCE_MAX_PATHS,
        "foreign_filesystem": foreign_filesystem,
    }


def run_scan_changed_since(argv, allowed_roots=ALLOWED_ROOTS):
    """Print, as JSON, project-relative paths changed at or after --since-ns."""
    values = {}
    i = 1
    while i < len(argv):
        option = argv[i]
        if option not in ("--root", "--path", "--since-ns") or i + 1 >= len(argv):
            fail(f"invalid scan option: {option}")
        key = option[2:]
        if key in values:
            fail(f"duplicate scan option: {option}")
        values[key] = argv[i + 1]
        i += 2
    for key in ("root", "path", "since-ns"):
        if key not in values:
            fail(f"missing --{key}")
    validate_relative(values["path"], allow_root=True)
    since = values["since-ns"]
    if not since or len(since) > 20 or any(c not in "0123456789" for c in since):
        fail("invalid --since-ns")
    deadline = time.monotonic() + CHANGED_SINCE_MAX_RUNTIME_SECONDS
    rootfd = open_root(values["root"], allowed_roots)
    datafd = None
    try:
        datafd = openat2(
            rootfd, values["path"], O_PATH | os.O_DIRECTORY | os.O_CLOEXEC
        )
        report = scan_changed_since(datafd, since_ns=int(since), deadline=deadline)
    finally:
        if datafd is not None:
            os.close(datafd)
        os.close(rootfd)
    print(json.dumps(report, ensure_ascii=True, separators=(",", ":")))


def run_scan_oversized_files(argv, allowed_roots=ALLOWED_ROOTS):
    """Print the files a project backup would skip, as JSON on stdout.

    With --subpath, only those project-relative paths are scanned. Each one is
    opened without following symlinks, so it cannot leave the project.
    """
    values = {"subpath": []}
    i = 1
    while i < len(argv):
        option = argv[i]
        if (
            option not in ("--root", "--path", "--max-file-bytes", "--subpath")
            or i + 1 >= len(argv)
        ):
            fail(f"invalid scan option: {option}")
        key = option[2:]
        if key == "subpath":
            values["subpath"].append(argv[i + 1])
        elif key in values:
            fail(f"duplicate scan option: {option}")
        else:
            values[key] = argv[i + 1]
        i += 2
    for key in ("root", "path"):
        if key not in values:
            fail(f"missing --{key}")
    validate_relative(values["path"], allow_root=True)
    if len(values["subpath"]) > OVERSIZED_SCAN_MAX_SUBPATHS:
        fail("too many scan subpaths")
    for subpath in values["subpath"]:
        validate_relative(subpath)
    max_file_bytes = parse_max_file_bytes(values.get("max-file-bytes"))
    deadline = time.monotonic() + OVERSIZED_SCAN_MAX_RUNTIME_SECONDS
    report = new_oversized_report(max_file_bytes)
    rootfd = open_root(values["root"], allowed_roots)
    datafd = None
    try:
        datafd = openat2(
            rootfd, values["path"], O_PATH | os.O_DIRECTORY | os.O_CLOEXEC
        )
        for subpath in values["subpath"] or [None]:
            if subpath is None:
                scan_oversized_files(
                    datafd,
                    max_file_bytes=max_file_bytes,
                    one_file_system=True,
                    deadline=deadline,
                    report=report,
                )
                continue
            try:
                fd = openat2(datafd, subpath, O_PATH | os.O_CLOEXEC)
            except OSError as err:
                # A symlink is copied as a link, never as a large file.
                if err.errno == errno.ELOOP:
                    continue
                raise
            try:
                info = os.fstat(fd)
                if stat.S_ISDIR(info.st_mode):
                    scan_oversized_files(
                        fd,
                        max_file_bytes=max_file_bytes,
                        one_file_system=True,
                        deadline=deadline,
                        report=report,
                        prefix=f"{subpath.rstrip('/')}/",
                    )
                elif stat.S_ISREG(info.st_mode) and info.st_size > max_file_bytes:
                    add_oversized_file(report, subpath, info.st_size)
            finally:
                os.close(fd)
    finally:
        if datafd is not None:
            os.close(datafd)
        os.close(rootfd)
    print(json.dumps(report, ensure_ascii=True, separators=(",", ":")))


# Restores and tree copies write content that cocalc-host controls (its own
# backup repositories and trees), so they never run as real root.  A
# confined child sees only a private mount namespace (a tmpfs root with the
# read-only system binds below and the pinned work directories, but no host
# /proc), and runs as the runtime user in a user namespace that maps the
# runtime ids and their subordinate extents to themselves and leaves uid 0
# unmapped.  It keeps only the capabilities below.  Root writes the id maps
# itself (newuidmap would check them against root's own subordinate ids).
CONFINED_RUN_DIR = "/run/cocalc-confined"
CONFINED_CAPS = (0, 1, 2, 3, 4)  # CHOWN DAC_OVERRIDE DAC_READ_SEARCH FOWNER FSETID
CAP_SETFCAP = 31
CONFINED_SYSTEM_DIRS = ("/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32")
CONFINED_ETC_FILES = ("passwd", "group", "nsswitch.conf", "hosts", "host.conf", "gai.conf", "resolv.conf", "ld.so.cache")
CONFINED_ETC_DIRS = ("ssl",)
CONFINED_DEVICES = ("null", "zero", "urandom")
CONFINED_WORK_TARGETS = {"/staging", "/home", "/src", "/dest"}
CONFINED_PROFILE_TARGET = "/profile.toml"
CONFINED_RSYNC = ["/usr/bin/rsync", "-aAX", "--super", "--numeric-ids"]
# cp writes regular files through existing destination symlinks, so reflink
# copies run confined too.  Across the jail's two bind mounts FICLONE gives
# EXDEV and cp falls back to copy_file_range, which btrfs still clones.
CONFINED_CP = ["/usr/bin/cp", "-a", "--reflink=auto", "--remove-destination"]
CONFINED_ENV = {
    "HOME": "/tmp",
    "LANG": "C.UTF-8",
    "PATH": "/usr/bin:/bin",
    "RUSTIC_PROGRESS_INTERVAL": "1s",
    "SSL_CERT_DIR": "/etc/ssl/certs",
    "TMPDIR": "/tmp",
}
# rsync exit 23 ("partial transfer") is tolerated for project restores only
# when every error is one the confinement causes on purpose: an entry owned
# by an unmapped id (uid 0), a device node, or a host-global file capability.
# Such entries are suspicious in project trees, so the caller logs them.
CONFINED_SKIP_PATTERNS = (
    re.compile(r'^rsync: \[[a-z]+\] chown ".*" failed: Invalid argument \(22\)$'),
    re.compile(r'^rsync: \[[a-z]+\] send_files failed to open ".*": Permission denied \(13\)$'),
    re.compile(r'^rsync: \[[a-z]+\] mknod ".*" failed: Operation not permitted \(1\)$'),
    re.compile(r'^rsync: \[[a-z]+\] rsync_xal_set: lsetxattr\(".*","security\.capability"\) failed: (Operation not permitted \(1\)|Invalid argument \(22\))$'),
)
CONFINED_PARTIAL_LINE = re.compile(r"^rsync error: some files/attrs were not transferred .*\(code 23\).*$")
CONFINED_SKIPPED_MARKER = "COCALC_CONFINED_SKIPPED_ENTRIES"
MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_NOEXEC = 8
MS_REMOUNT = 32
MS_BIND = 4096
MS_REC = 16384
MS_PRIVATE = 1 << 18
CLONE_NEWNS = 0x00020000
CLONE_NEWPID = 0x20000000
# The jail's own procfs (Rustic needs /proc/self/exe): a fresh instance for
# the child's PID namespace, showing only the jail's processes and none of
# the system files.
CONFINED_PROC_OPTIONS = "hidepid=invisible,subset=pid"
# The new mount API (same numbers on x86_64 and arm64).  The pinned work
# directories were opened in the host mount namespace, and a classic bind
# from another namespace fails with EINVAL; a detached clone (open_tree)
# taken before unshare can be attached inside the new one (move_mount).
# pivot_root has no glibc wrapper and an arch-specific number.
SYS_PIVOT_ROOT = {"x86_64": 155, "aarch64": 41}
MNT_DETACH = 2
SYS_OPEN_TREE = 428
SYS_MOVE_MOUNT = 429
SYS_MOUNT_SETATTR = 442
OPEN_TREE_CLONE = 1
AT_EMPTY_PATH = 0x1000
AT_FDCWD = -100
MOVE_MOUNT_F_EMPTY_PATH = 0x4
MOUNT_ATTR_RDONLY = 0x1
MOUNT_ATTR_NOSUID = 0x2
MOUNT_ATTR_NODEV = 0x4
MOUNT_ATTR_NOEXEC = 0x8
# No symlink is followed in any path walk on the work directories (copies
# still read and create links as links): a second layer under the jail.
MOUNT_ATTR_NOSYMFOLLOW = 0x00200000
CLONE_NEWUSER = 0x10000000
PR_SET_KEEPCAPS = 8
PR_CAPBSET_DROP = 24
PR_SET_NO_NEW_PRIVS = 38
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_RAISE = 2
PR_CAP_AMBIENT_CLEAR_ALL = 4
LINUX_CAPABILITY_VERSION_3 = 0x20080522


class CapHeader(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]


class CapData(ctypes.Structure):
    _fields_ = [
        ("effective", ctypes.c_uint32),
        ("permitted", ctypes.c_uint32),
        ("inheritable", ctypes.c_uint32),
    ]


def libc_check(result, what):
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, f"{what}: {os.strerror(error)}")


def confined_id_maps(user=RUNTIME_USER, subid_files=SUBID_FILES):
    """Identity uid and gid maps: the runtime ids and their subordinate
    extents, each mapped to itself.  Never 0, never overlapping."""
    uid, gid = runtime_user_ids(user)
    maps = []
    for own, path in ((uid, subid_files[0]), (gid, subid_files[1])):
        extents = sorted({(own, 1), *subordinate_ranges(path, user, uid)})
        for start, count in extents:
            if start <= 0 or count <= 0 or start + count > 2**32 - 1:
                fail(f"invalid id extent {start}:{count}")
        for (a, n), (b, _m) in zip(extents, extents[1:]):
            if a + n > b:
                fail("overlapping id extents")
        maps.append("".join(f"{start} {start} {count}\n" for start, count in extents))
    return uid, gid, maps[0], maps[1]


def confined_mount_plan(jail, binds, executable_dirs, path_exists=os.path.lexists,
                        is_link=os.path.islink, read_link=os.readlink, real_path=os.path.realpath):
    """The mounts that make up the jail, in order: (kind, source, target,
    flags).  kind is tmpfs, bind (then remounted with flags), mkdir, file
    (an empty mountpoint), or symlink (source is the link text)."""
    plan = [("tmpfs", "tmpfs", jail, MS_NOSUID | MS_NODEV, "mode=0755,size=16m")]
    system = MS_RDONLY | MS_NOSUID | MS_NODEV
    for path in CONFINED_SYSTEM_DIRS:
        if not path_exists(path):
            continue
        if is_link(path):
            plan.append(("symlink", read_link(path), jail + path, 0, None))
        else:
            plan.append(("mkdir", None, jail + path, 0, None))
            plan.append(("bind", path, jail + path, system, None))
    plan.append(("mkdir", None, jail + "/etc", 0, None))
    for name in CONFINED_ETC_FILES:
        source = "/etc/" + name
        if path_exists(source):
            plan.append(("file", None, f"{jail}/etc/{name}", 0, None))
            # resolv.conf is often a link into /run: bind its target only.
            plan.append(("bind", real_path(source), f"{jail}/etc/{name}", system, None))
    for name in CONFINED_ETC_DIRS:
        if path_exists("/etc/" + name):
            plan.append(("mkdir", None, f"{jail}/etc/{name}", 0, None))
            plan.append(("bind", "/etc/" + name, f"{jail}/etc/{name}", system, None))
    plan.append(("mkdir", None, jail + "/dev", 0, None))
    for name in CONFINED_DEVICES:
        plan.append(("file", None, f"{jail}/dev/{name}", 0, None))
        plan.append(("bind", "/dev/" + name, f"{jail}/dev/{name}", MS_NOSUID | MS_NOEXEC, None))
    plan.append(("mkdir", None, jail + "/proc", 0, None))
    plan.append(("proc", "proc", jail + "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, CONFINED_PROC_OPTIONS))
    plan.append(("mkdir", None, jail + "/tmp", 0, None))
    plan.append(("tmpfs", "tmpfs", jail + "/tmp", MS_NOSUID | MS_NODEV | MS_NOEXEC, "mode=1777,size=256m"))
    for path in executable_dirs:
        plan.append(("mkdirs", None, jail + path, 0, None))
        plan.append(("bind", path, jail + path, MS_RDONLY | MS_NOSUID | MS_NODEV, None))
    for fd, target, writable in binds:
        if target == CONFINED_PROFILE_TARGET:
            plan.append(("file", None, jail + target, 0, None))
        else:
            plan.append(("mkdir", None, jail + target, 0, None))
        flags = MS_NOSUID | MS_NODEV | MS_NOEXEC | (0 if writable else MS_RDONLY)
        # source is the pinned fd itself: never re-resolved by path.
        plan.append(("tree", fd, jail + target, flags, None))
    return plan


def confined_mount(source, target, fstype, flags, data=None):
    encode = lambda value: None if value is None else os.fsencode(value)
    libc_check(
        LIBC.mount(encode(source), encode(target), encode(fstype), ctypes.c_ulong(flags), encode(data)),
        f"mount {target}",
    )


class MountAttr(ctypes.Structure):
    _fields_ = [
        ("attr_set", ctypes.c_uint64),
        ("attr_clr", ctypes.c_uint64),
        ("propagation", ctypes.c_uint64),
        ("userns_fd", ctypes.c_uint64),
    ]


def clone_pinned_trees(plan):
    """Before unshare: a detached, non-recursive clone of each pinned work
    directory, with its mount flags already set.  Returns {plan index:
    tree fd}, so one pinned fd may be bound at several targets."""
    trees = {}
    for index, (kind, source, _target, flags, _data) in enumerate(plan):
        if kind != "tree":
            continue
        tree = LIBC.syscall(
            SYS_OPEN_TREE, ctypes.c_int(source), b"",
            ctypes.c_uint(OPEN_TREE_CLONE | os.O_CLOEXEC | AT_EMPTY_PATH),
        )
        if tree < 0:
            error = ctypes.get_errno()
            raise OSError(error, f"open_tree: {os.strerror(error)}")
        attr = MountAttr(
            (MOUNT_ATTR_NOSUID if flags & MS_NOSUID else 0)
            | (MOUNT_ATTR_NODEV if flags & MS_NODEV else 0)
            | (MOUNT_ATTR_NOEXEC if flags & MS_NOEXEC else 0)
            | (MOUNT_ATTR_RDONLY if flags & MS_RDONLY else 0)
            | MOUNT_ATTR_NOSYMFOLLOW,
            0, 0, 0,
        )
        libc_check(
            LIBC.syscall(SYS_MOUNT_SETATTR, ctypes.c_int(tree), b"", ctypes.c_uint(AT_EMPTY_PATH),
                         ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr))),
            "mount_setattr",
        )
        trees[index] = tree
    return trees


def build_jail(plan, trees=None):
    confined_mount(None, "/", None, MS_REC | MS_PRIVATE)
    for index, (kind, source, target, flags, data) in enumerate(plan):
        if kind == "tmpfs":
            confined_mount(source, target, "tmpfs", flags, data)
        elif kind == "proc":
            confined_mount(source, target, "proc", flags, data)
        elif kind == "mkdir":
            os.mkdir(target, 0o755)
        elif kind == "mkdirs":
            os.makedirs(target, 0o755, exist_ok=True)
        elif kind == "file":
            os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o644))
        elif kind == "symlink":
            os.symlink(source, target)
        elif kind == "bind":
            confined_mount(source, target, None, MS_BIND)
            confined_mount(None, target, None, MS_REMOUNT | MS_BIND | flags)
        elif kind == "tree":
            tree = trees.pop(index)
            try:
                libc_check(
                    LIBC.syscall(SYS_MOVE_MOUNT, ctypes.c_int(tree), b"", ctypes.c_int(AT_FDCWD),
                                 os.fsencode(target), ctypes.c_uint(MOVE_MOUNT_F_EMPTY_PATH)),
                    f"move_mount {target}",
                )
            finally:
                os.close(tree)
            # A clone may share the source's peer group: never propagate.
            confined_mount(None, target, None, MS_PRIVATE)


def enter_jail(jail):
    """Make the jail the mount namespace's root (pivot_root, not chroot:
    the kernel refuses CLONE_NEWUSER from a chroot), then detach the old
    root, so no host mount is left in the namespace."""
    number = SYS_PIVOT_ROOT.get(os.uname().machine)
    if number is None:
        fail(f"pivot_root: unsupported machine {os.uname().machine}")
    os.mkdir(os.path.join(jail, ".old"), 0o700)
    os.chdir(jail)
    libc_check(LIBC.syscall(number, b".", b".old"), "pivot_root")
    os.chdir("/")
    libc_check(LIBC.umount2(b"/.old", MNT_DETACH), "detach old root")
    os.rmdir("/.old")


def confined_drop(uid, gid, caps, last_cap):
    libc_check(LIBC.prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0), "keepcaps")
    os.setresgid(gid, gid, gid)
    os.setresuid(uid, uid, uid)
    last = last_cap
    for cap in range(last + 1):
        if cap not in caps:
            libc_check(LIBC.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0), f"bounding drop {cap}")
    mask = sum(1 << cap for cap in caps)
    header = CapHeader(LINUX_CAPABILITY_VERSION_3, 0)
    data = (CapData * 2)(CapData(mask, mask, mask), CapData(0, 0, 0))
    libc_check(LIBC.capset(ctypes.byref(header), data), "capset")
    libc_check(LIBC.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0), "ambient clear")
    for cap in caps:
        libc_check(LIBC.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, cap, 0, 0), f"ambient {cap}")
    libc_check(LIBC.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")


def parse_confined_spec(text, rustic_candidates=None):
    spec = json.loads(text)
    if set(spec) != {"argv", "binds", "setfcap", "tolerate_skips"}:
        fail("invalid confined spec")
    argv, binds = spec["argv"], spec["binds"]
    if not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv):
        fail("invalid confined argv")
    allowed_programs = {CONFINED_RSYNC[0], CONFINED_CP[0], *(rustic_candidates or RUSTIC_CANDIDATES)}
    if argv[0] == CONFINED_EXEC_PATH:
        # Only the capability walker, with its fixed arguments.
        if len(argv) != 4 or argv[1:3] != [IMAGE_CAPS_WALK, "--rootid"] or not re.fullmatch(r"[1-9][0-9]{0,9}", argv[3]):
            fail("only the image capability walker may run the helper confined")
    elif argv[0] not in allowed_programs:
        fail(f"program is not allowed in confinement: {argv[0]!r}")
    targets = set()
    parsed = []
    for bind in binds:
        fd, target, writable = bind
        if (
            not isinstance(fd, int)
            or fd < 3
            or target not in CONFINED_WORK_TARGETS | {CONFINED_PROFILE_TARGET}
            or target in targets
            or not isinstance(writable, bool)
            or (target == CONFINED_PROFILE_TARGET and writable)
        ):
            fail("invalid confined bind")
        targets.add(target)
        parsed.append((fd, target, writable))
    if not isinstance(spec["setfcap"], bool) or not isinstance(spec["tolerate_skips"], bool):
        fail("invalid confined spec")
    return argv, parsed, spec["setfcap"], spec["tolerate_skips"]


class ConfinedErrors:
    """Classifies rsync's stderr as it streams, every line, no cap.  Exit 23
    is tolerable only if every rsync error line was a deliberate confinement
    skip, there was at least one, and rsync ended with its partial-transfer
    line."""

    def __init__(self):
        self.skipped = 0
        self.unexpected = False
        self.partial = False

    def feed(self, line):
        line = line.rstrip("\n")
        if not line.startswith("rsync"):
            return
        if CONFINED_PARTIAL_LINE.match(line):
            self.partial = True
        elif any(pattern.match(line) for pattern in CONFINED_SKIP_PATTERNS):
            self.skipped += 1
        else:
            self.unexpected = True

    def tolerable(self):
        return not self.unexpected and self.skipped > 0 and self.partial


def classify_confined_errors(lines):
    """Return (tolerable, skipped) for rsync stderr lines (see ConfinedErrors)."""
    errors = ConfinedErrors()
    for line in lines:
        errors.feed(line)
    return errors.tolerable(), errors.skipped


def run_confined_exec(argv, run_dir=CONFINED_RUN_DIR, id_maps=None, rustic_candidates=None):
    """_confined-exec SPEC: run SPEC's program confined (see above).  Started
    by run_confined through run_supervised, which owns the deadline."""
    if len(argv) != 2:
        fail("usage: _confined-exec SPEC")
    program_argv, binds, setfcap, tolerate_skips = parse_confined_spec(argv[1], rustic_candidates)
    uid, gid, uid_map, gid_map = id_maps or confined_id_maps()
    caps = CONFINED_CAPS + ((CAP_SETFCAP,) if setfcap else ())
    program_dir = os.path.dirname(program_argv[0])
    executable_dirs = (
        []
        if any(program_dir == top or program_dir.startswith(top + "/") for top in CONFINED_SYSTEM_DIRS)
        else [program_dir]
    )
    ensure_private_root_directory(run_dir, 0, 0o700)
    jail = tempfile.mkdtemp(prefix="jail-", dir=run_dir)
    plan = confined_mount_plan(jail, binds, executable_dirs)
    ready_r, ready_w = os.pipe()
    go_r, go_w = os.pipe()
    err_r, err_w = os.pipe()
    # The child is PID 1 of a new PID namespace (its procfs shows only the
    # jail); this helper stays outside, keeps its real pid for the id maps,
    # and supervises it directly.  PID 1 cannot ignore SIGKILL from here.
    os.unshare(CLONE_NEWPID)
    pid = os.fork()
    if pid == 0:
        step = "setup"
        try:
            os.close(ready_r)
            os.close(go_w)
            os.close(err_r)
            os.dup2(err_w, 2)
            step = "setgroups"
            os.setgroups([])
            step = "pinned trees"
            trees = clone_pinned_trees(plan)
            step = "mount namespace"
            os.unshare(CLONE_NEWNS)
            step = "jail"
            build_jail(plan, trees)
            # The pinned fds point into the host mount namespace; once bound
            # they are not needed, and kept open they would lead back to the
            # host tree after pivot_root.
            # Read while the host /proc is still visible (the jail's procfs
            # has no /proc/sys).
            with open("/proc/sys/kernel/cap_last_cap") as handle:
                last_cap = int(handle.read())
            keep = {0, 1, 2, ready_w, go_r}
            for name in os.listdir("/proc/self/fd"):
                if int(name) not in keep:
                    try:
                        os.close(int(name))
                    except OSError:
                        pass
            step = "pivot root"
            enter_jail(jail)
            step = "user namespace"
            os.unshare(CLONE_NEWUSER)
            os.write(ready_w, b"1")
            if os.read(go_r, 1) != b"1":
                os._exit(125)
            step = "drop"
            confined_drop(uid, gid, caps, last_cap)
            step = "exec"
            os.execve(program_argv[0], program_argv, CONFINED_ENV)
        except BaseException as err:
            os.write(2, f"SECURITY_DENY code=confined-{step.replace(' ', '-')} detail={err}\n".encode())
            os._exit(126)
    os.close(ready_w)
    os.close(go_r)
    os.close(err_w)
    status = None
    try:
        try:
            if os.read(ready_r, 1) == b"1":
                with open(f"/proc/{pid}/setgroups", "w") as f:
                    f.write("deny")
                with open(f"/proc/{pid}/uid_map", "w") as f:
                    f.write(uid_map)
                with open(f"/proc/{pid}/gid_map", "w") as f:
                    f.write(gid_map)
                os.write(go_w, b"1")
        finally:
            os.close(go_w)
            os.close(ready_r)
        errors = ConfinedErrors()
        with os.fdopen(err_r, "r", errors="replace") as stream:
            for line in stream:
                sys.stderr.write(line)
                errors.feed(line)
        sys.stderr.flush()
        _pid, status = os.waitpid(pid, 0)
    finally:
        if status is None:
            # Stopped (deadline, caller gone, signal): the child is PID 1 of
            # its namespace and ignores SIGTERM, so kill it, which ends
            # every process in the namespace.
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
        try:
            os.rmdir(jail)
        except OSError:
            if status is not None:
                raise  # only after a clean run; never mask the original error
    code = os.waitstatus_to_exitcode(status)
    if code == 23 and tolerate_skips and errors.tolerable():
        print(f"{CONFINED_SKIPPED_MARKER} count={errors.skipped}", file=sys.stderr, flush=True)
        return 0
    return code


CONFINED_EXEC_PATH = "/usr/local/libexec/cocalc-runtime-storage-path-helper"


def run_confined(program_argv, binds, *, deadline, setfcap=False, tolerate_skips=False, exec_path=CONFINED_EXEC_PATH):
    """Run program_argv confined, binding each (fd, target, writable)."""
    spec = json.dumps(
        {
            "argv": program_argv,
            "binds": [[fd, target, writable] for fd, target, writable in binds],
            "setfcap": setfcap,
            "tolerate_skips": tolerate_skips,
        }
    )
    return run_supervised(
        [exec_path, "_confined-exec", spec],
        deadline=deadline,
        pass_fds=tuple(fd for fd, _target, _writable in binds),
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"},
    )


# normalize-rootfs (re)creates these links as root; in a container tree they
# belong to the container root.  A confined copy cannot recreate a uid-0
# owner and fails closed, so they are handed to the container root first.
ROOT_OWNED_IMAGE_LINKS = (("etc", "mtab"), ("var", "run"))


def container_root_ids(user=RUNTIME_USER, subid_files=SUBID_FILES):
    uid, gid = runtime_user_ids(user)
    uids = sorted(subordinate_ranges(subid_files[0], user, uid))
    gids = sorted(subordinate_ranges(subid_files[1], user, gid))
    if not uids or not gids:
        fail("the runtime user has no subordinate ids")
    return uids[0][0], gids[0][0]


def own_root_links(treefd, owner):
    """lchown etc/mtab and var/run beneath the pinned tree to owner, only
    where each is a symlink owned by uid or gid 0.  Their parents are
    resolved without following symlinks; nothing else is touched.  Returns
    how many links changed."""
    changed = 0
    for parent, name in ROOT_OWNED_IMAGE_LINKS:
        try:
            parentfd = openat2(treefd, parent, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        except OSError:
            continue
        try:
            info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
            if stat.S_ISLNK(info.st_mode) and (info.st_uid == 0 or info.st_gid == 0):
                os.chown(name, *owner, dir_fd=parentfd, follow_symlinks=False)
                changed += 1
        except FileNotFoundError:
            pass
        finally:
            os.close(parentfd)
    return changed


# File capabilities in image trees (finding 014).  Image extraction ran as
# root and kept host-global (v2) capabilities, which are effective when the
# host runs the file.  Each image is walked once, confined with SETFCAP over
# a writable bind (see run_confined): v1/v2 become v3 rooted at the container
# root, keeping the permitted, inheritable and effective bits; v3 rooted at
# the container root is kept; any other rootid is removed, never re-rooted.
VFS_CAP_REVISION_MASK = 0xFF000000
VFS_CAP_FLAGS_EFFECTIVE = 0x000001
VFS_CAP_SIZES = {0x01000000: 12, 0x02000000: 20, 0x03000000: 24}
VFS_CAP_REVISION_3 = 0x03000000
IMAGE_CAPS_VERSION = 1
IMAGE_CAPS_WALK = "_image-caps-walk"
IMAGE_CAPS_TARGET = "/dest"
IMAGE_CAPS_STATE = "/var/lib/cocalc/image-caps.json"
IMAGE_CAPS_STATE_MAX_BYTES = 4 * 1024 * 1024
IMAGE_CAPS_STATE_MAX_IMAGES = 20000
BTRFS_IOC_GET_SUBVOL_INFO = (2 << 30) | (504 << 16) | (0x94 << 8) | 60


def parse_file_capability(value):
    """(revision, flags, (p0, i0, p1, i1), rootid or None); strict."""
    if len(value) < 4:
        fail("malformed file capability")
    magic = struct.unpack_from("<I", value)[0]
    revision = magic & VFS_CAP_REVISION_MASK
    flags = magic & ~VFS_CAP_REVISION_MASK
    if revision not in VFS_CAP_SIZES or len(value) != VFS_CAP_SIZES[revision]:
        fail("malformed file capability")
    if flags & ~VFS_CAP_FLAGS_EFFECTIVE:
        fail("file capability has unknown flags")
    if revision == 0x01000000:
        p0, i0 = struct.unpack_from("<II", value, 4)
        return revision, flags, (p0, i0, 0, 0), None
    words = struct.unpack_from("<IIII", value, 4)
    rootid = struct.unpack_from("<I", value, 20)[0] if revision == VFS_CAP_REVISION_3 else None
    return revision, flags, words, rootid


def v3_file_capability(flags, words, rootid):
    return struct.pack("<IIIIII", VFS_CAP_REVISION_3 | flags, *words, rootid)


def image_caps_walk(top, rootid):
    """Inside the confinement: convert or remove the capabilities beneath
    top (see above).  Regular files only; any traversal error, malformed
    value or unexpected errno fails the walk."""
    counts = {"converted": 0, "kept": 0, "stripped": 0}

    def raise_error(err):
        raise err

    for _dirpath, _dirnames, filenames, dirfd in os.fwalk(top, follow_symlinks=False, onerror=raise_error):
        for name in filenames:
            info = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                continue
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dirfd)
            try:
                opened = os.fstat(fd)
                if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
                    fail(f"file changed during the capability walk: {name!r}")
                try:
                    value = os.getxattr(fd, "security.capability")
                except OSError as err:
                    if err.errno == errno.ENODATA:
                        continue
                    if err.errno == errno.EOVERFLOW:
                        # Rooted outside this namespace: not ours to keep.
                        os.removexattr(fd, "security.capability")
                        counts["stripped"] += 1
                        continue
                    raise
                revision, flags, words, current = parse_file_capability(value)
                if revision == VFS_CAP_REVISION_3 and current == rootid:
                    counts["kept"] += 1
                elif revision == VFS_CAP_REVISION_3:
                    os.removexattr(fd, "security.capability")
                    counts["stripped"] += 1
                else:
                    os.setxattr(fd, "security.capability", v3_file_capability(flags, words, rootid))
                    counts["converted"] += 1
            finally:
                os.close(fd)
    return counts


def run_image_caps_walk_entry(argv):
    """The confined walker's entry point: exactly
    _image-caps-walk --rootid N, always on /dest."""
    if len(argv) != 3 or argv[:2] != [IMAGE_CAPS_WALK, "--rootid"] or not re.fullmatch(r"[1-9][0-9]{0,9}", argv[2]):
        fail("usage: _image-caps-walk --rootid N")
    counts = image_caps_walk(IMAGE_CAPS_TARGET, int(argv[2]))
    print(json.dumps(counts, sort_keys=True), flush=True)
    return 0


def image_identity(fd):
    """A key for an image root that survives remounts: a btrfs subvolume
    root is named by its UUID (subvolume roots all have inode 256 and their
    device numbers are reassigned); anything else by device, inode and
    ctime.  After a walk only root extraction could add a host-global
    capability again, and normalize-rootfs then forces a walk."""
    info = os.fstat(fd)
    if info.st_ino == BTRFS_FIRST_FREE_OBJECTID:
        # ioctl needs a real fd; the pinned one may be O_PATH.
        realfd = os.open(f"/proc/self/fd/{fd}", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            args = bytearray(504)
            try:
                fcntl.ioctl(realfd, BTRFS_IOC_GET_SUBVOL_INFO, args)
            except OSError as err:
                # Only "not btrfs" may fall back to the inode key.
                if err.errno != errno.ENOTTY:
                    raise
            else:
                uuid = bytes(args[296:312]).hex()
                if uuid == "0" * 32:
                    fail("btrfs subvolume without a UUID")
                return f"subvol:{uuid}"
        finally:
            os.close(realfd)
    return f"inode:{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}"


def read_image_caps_state(path=IMAGE_CAPS_STATE):
    """{identity: version}; anything unreadable or malformed counts as
    empty (images are walked again, never skipped)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:  # missing, or a symlink (O_NOFOLLOW)
        return {}
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 \
                or info.st_size > IMAGE_CAPS_STATE_MAX_BYTES:
            return {}
        data = os.read(fd, IMAGE_CAPS_STATE_MAX_BYTES + 1)
    finally:
        os.close(fd)
    try:
        state = json.loads(data)
    except ValueError:
        return {}
    images = state.get("images") if isinstance(state, dict) else None
    if not isinstance(images, dict) or len(images) > IMAGE_CAPS_STATE_MAX_IMAGES:
        return {}
    return {
        key: value
        for key, value in images.items()
        if isinstance(key, str) and len(key) <= 128 and isinstance(value, int)
    }


def write_image_caps_state(images, path=IMAGE_CAPS_STATE):
    directory, name = os.path.split(path)
    data = json.dumps({"images": images}, sort_keys=True).encode()
    for _attempt in range(16):
        temp = f".{name}.{os.urandom(8).hex()}"
        try:
            fd = os.open(os.path.join(directory, temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        except FileExistsError:
            continue
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(os.path.join(directory, temp), path)
        dirfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)
        return
    fail("could not write the image capability state")


def subvolume_readonly(treefd):
    if os.fstat(treefd).st_ino != BTRFS_FIRST_FREE_OBJECTID:
        return False
    fd = os.open(f"/proc/self/fd/{treefd}", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        flags = bytearray(8)
        try:
            fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, flags)
        except OSError:
            return False
        return bool(struct.unpack("<Q", flags)[0] & BTRFS_SUBVOL_RDONLY)
    finally:
        os.close(fd)


def set_subvolume_readonly(treefd, readonly):
    fd = os.open(f"/proc/self/fd/{treefd}", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        flags = bytearray(8)
        fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, flags)
        value = struct.unpack("<Q", flags)[0]
        value = value | BTRFS_SUBVOL_RDONLY if readonly else value & ~BTRFS_SUBVOL_RDONLY
        fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_SETFLAGS, bytearray(struct.pack("<Q", value)))
    finally:
        os.close(fd)


# normalize-rootfs before helper schema 20261120-r23 created apt's partial
# dirs (and a missing lists or archives) as host root, after the ownership
# bridge (the root cause found with finding 093).  An unmapped owner's 0700
# dir cannot be read by the confined walk, so exactly these dirs, while
# still 0:0, go to the container root first, which is the owner the step
# meant them to have.
HOST_ROOT_APT_REPAIRS = (
    "var/lib/apt/lists",
    "var/lib/apt/lists/partial",
    "var/lib/apt/lists/auxfiles",
    "var/cache/apt/archives",
    "var/cache/apt/archives/partial",
)


def repair_host_root_apt_dirs(treefd, owner=None):
    """Give the allowlisted apt dirs that are real directories owned 0:0 on
    the tree's device to the container root.  No symlink is followed and no
    mount crossed; anything else, their contents included, is left to the
    walk, which fails closed on what it cannot read.  Returns the relative
    paths changed."""
    dev = os.fstat(treefd).st_dev
    repaired = []
    for rel in HOST_ROOT_APT_REPAIRS:
        try:
            fd = openat2(
                treefd,
                rel,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                resolve=RESOLVE_FLAGS | RESOLVE_NO_XDEV,
            )
        except OSError:
            continue  # absent, a symlink on the way, not a directory, a mount
        try:
            info = os.fstat(fd)
            if info.st_dev != dev or (info.st_uid, info.st_gid) != (0, 0):
                continue
            if owner is None:
                owner = container_root_ids()
            if 0 in owner:
                fail("the container root must not be host root")
            os.fchown(fd, *owner)
            repaired.append(rel)
        finally:
            os.close(fd)
    return repaired


def image_caps_preflight(treefd, *, deadline, state_path=IMAGE_CAPS_STATE, confined=None, rootid=None, force=False):
    """Walk an image root once (see image_caps_walk) unless its identity is
    stamped for this version; stamp the identity read again from the same
    pinned fd after a successful walk.  Returns the walk's outcome, or
    "stamped"."""
    confined = confined or run_confined
    lockfd = os.open(state_path + ".lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(lockfd, fcntl.LOCK_EX)
        if not force and read_image_caps_state(state_path).get(image_identity(treefd)) == IMAGE_CAPS_VERSION:
            return "stamped"
        rootid = rootid or container_root_ids()[0]
        # A read-only subvolume is made writable for the walk only.
        readonly = subvolume_readonly(treefd)
        if readonly:
            set_subvolume_readonly(treefd, False)
        try:
            repaired = repair_host_root_apt_dirs(treefd)
            status = confined(
                [CONFINED_EXEC_PATH, IMAGE_CAPS_WALK, "--rootid", str(rootid)],
                [(treefd, IMAGE_CAPS_TARGET, True)],
                deadline=deadline,
                setfcap=True,
            )
        finally:
            if readonly:
                set_subvolume_readonly(treefd, True)
        if status != 0:
            raise subprocess.CalledProcessError(status, [IMAGE_CAPS_WALK])
        images = read_image_caps_state(state_path)
        key = image_identity(treefd)
        images.pop(key, None)
        images[key] = IMAGE_CAPS_VERSION
        # Oldest first out: entries for deleted images age out, and a new
        # image is always stamped (an evicted one is just walked again).
        if len(images) > IMAGE_CAPS_STATE_MAX_IMAGES:
            images = dict(list(images.items())[-IMAGE_CAPS_STATE_MAX_IMAGES:])
        write_image_caps_state(images, state_path)
        if repaired:
            return "walked; repaired host-root apt dirs: " + ", ".join(repaired)
        return "walked"
    finally:
        os.close(lockfd)


IMAGE_CACHE_RELATIVE = "data/cache/images"


def open_image_cache(cache_root, cache_relative):
    rootfd = open_root(cache_root, {cache_root})
    try:
        return openat2(rootfd, cache_relative, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    finally:
        os.close(rootfd)


def run_image_caps_preflight(argv, cache_root="/mnt/cocalc", cache_relative=IMAGE_CACHE_RELATIVE, preflight=None):
    """image-caps-preflight --root /mnt/cocalc --path data/cache/images/NAME:
    an image workflow's explicit preflight of one image root.  Only image
    roots directly in the pinned image cache: a host-global capability
    anywhere else (a project home) is evidence of a crafted restore
    (finding 011) to investigate, and the runtime user must not be able to
    convert it away."""
    values, _flags = parse_named_options(argv, "image-caps-preflight", {"--root", "--path"}, {"--root", "--path"})
    prefix = cache_relative + "/"
    name = values["path"][len(prefix):] if values["path"].startswith(prefix) else ""
    if values["root"] != cache_root or not name or "/" in name or name in (".", ".."):
        fail("image-caps-preflight only takes an image root in the image cache")
    preflight = preflight or image_caps_preflight
    cachefd = open_image_cache(cache_root, cache_relative)
    try:
        treefd = openat2(cachefd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    finally:
        os.close(cachefd)
    try:
        outcome = preflight(treefd, deadline=time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS)
    finally:
        os.close(treefd)
    print(json.dumps({"image_caps": outcome}), flush=True)
    return 0


def run_migrate_image_caps(argv, cache_root="/mnt/cocalc", cache_relative=IMAGE_CACHE_RELATIVE, preflight=None):
    """migrate-image-caps: preflight every image under the pinned image
    cache (a one-off after rollout; stamped images are skipped).  Reports
    each entry.  Only regular metadata files are skipped; an entry that
    cannot be examined, opened or walked, one that vanished during the pass,
    or any other type (a symlink) counts as failed (exit 1): the cache is
    writable by the runtime user, so a pass that met any of these is rerun."""
    if argv != ["migrate-image-caps"]:
        fail("usage: migrate-image-caps")
    preflight = preflight or image_caps_preflight
    cachefd = open_image_cache(cache_root, cache_relative)
    failed = 0

    def report(name, outcome):
        print(json.dumps({"image": name, "image_caps": outcome}), flush=True)

    try:
        for name in sorted(os.listdir(cachefd)):
            try:
                info = os.stat(name, dir_fd=cachefd, follow_symlinks=False)
            except FileNotFoundError:
                failed += 1
                report(name, "vanished")
                continue
            except OSError as err:
                failed += 1
                report(name, f"failed: {err}")
                continue
            if stat.S_ISREG(info.st_mode):
                continue  # metadata files (.<image>.json)
            if not stat.S_ISDIR(info.st_mode):
                failed += 1
                report(name, "failed: not a directory")
                continue
            try:
                treefd = openat2(cachefd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            except FileNotFoundError:
                failed += 1
                report(name, "vanished")
                continue
            except OSError as err:
                failed += 1
                report(name, f"failed: {err}")
                continue
            try:
                outcome = preflight(treefd, deadline=time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS)
            except (OSError, ValueError, subprocess.CalledProcessError) as err:
                failed += 1
                outcome = f"failed: {err}"
            finally:
                os.close(treefd)
            report(name, outcome)
    finally:
        os.close(cachefd)
    return 1 if failed else 0


def make_staging_directory(parentfd, prefix, uid, gid):
    """A fresh, empty directory for the confined runtime user: created by
    root beneath a pinned parent, then handed to the runtime user."""
    for _attempt in range(16):
        name = f"{prefix}{os.urandom(8).hex()}"
        try:
            os.mkdir(name, 0o700, dir_fd=parentfd)
        except FileExistsError:
            continue
        fd = openat2(parentfd, name, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        os.fchown(fd, uid, gid)
        return name, fd
    fail("could not create a staging directory")


# Project restores stage here, beneath the data root and on the same
# filesystem; generic verbs never reach it (GENERIC_PROTECTED_PATHS).
RESTORE_STAGING_DIR = ".cocalc-confined-restore"


def open_restore_staging_parent(rootfd):
    try:
        os.mkdir(RESTORE_STAGING_DIR, 0o711, dir_fd=rootfd)
    except FileExistsError:
        pass
    fd = openat2(rootfd, RESTORE_STAGING_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o022:
        os.close(fd)
        fail("unsafe restore staging directory")
    return fd


def restore_project_confined(rootfd, destfd, profile_fd, program, delete, uid, gid, deadline,
                             confined=None):
    """Restore into a fresh staging directory, then merge it into the
    destination with rsync, both confined.  The destination is the pinned
    directory itself, so no symlink in it or above it leaves the jail."""
    confined = confined or run_confined
    parentfd = open_restore_staging_parent(rootfd)
    name, stagefd = make_staging_directory(parentfd, "restore-", uid, gid)
    try:
        status = confined(
            program,
            [(stagefd, "/staging", True), (profile_fd, CONFINED_PROFILE_TARGET, False)],
            deadline=deadline,
        )
        if status != 0:
            raise subprocess.CalledProcessError(status, program[:1])
        # Finding 015 on the confined path: the rustic step restores into an
        # EMPTY staging directory, so the merge is the only place an existing
        # file could be trusted by size and modification time (both are easy
        # to keep while changing the bytes).  --checksum compares content and
        # still leaves identical files in place; --ignore-times would rewrite
        # every file.
        merge = [*CONFINED_RSYNC, "--checksum", *(["--delete"] if delete else []), "--", "/staging/", "/home/"]
        status = confined(
            merge,
            [(stagefd, "/staging", False), (destfd, "/home", True)],
            deadline=deadline,
            tolerate_skips=True,
        )
        if status != 0:
            raise subprocess.CalledProcessError(status, merge[:1])
    finally:
        os.close(stagefd)
        try:
            remove_entry(parentfd, name, True, True)
        finally:
            os.close(parentfd)


def restore_tree_confined(rootfd, path, profile_fd, program, uid, gid, deadline, confined=None):
    """Whole-tree (RootFS) restore: confined into a fresh directory beside
    the destination, which then replaces it.  File capabilities namespaced
    to a mapped root (container images) are kept; host-global ones cannot be
    written from the confinement."""
    confined = confined or run_confined
    parentfd, name = open_parent(rootfd, path)
    stage_name, stagefd = make_staging_directory(parentfd, f".{name}.confined-", uid, gid)
    try:
        status = confined(
            program,
            [(stagefd, "/staging", True), (profile_fd, CONFINED_PROFILE_TARGET, False)],
            deadline=deadline,
            setfcap=True,
        )
        if status != 0:
            raise subprocess.CalledProcessError(status, program[:1])
        old = f".{name}.replaced-{os.urandom(8).hex()}"
        try:
            os.rename(name, old, src_dir_fd=parentfd, dst_dir_fd=parentfd)
        except FileNotFoundError:
            old = None
        os.rename(stage_name, name, src_dir_fd=parentfd, dst_dir_fd=parentfd)
        stage_name = None
        if old is not None:
            remove_entry(parentfd, old, True, True)
    finally:
        os.close(stagefd)
        try:
            if stage_name is not None:
                remove_entry(parentfd, stage_name, True, True)
        finally:
            os.close(parentfd)


def run_rustic(
    argv,
    allowed_roots=ALLOWED_ROOTS,
    rustic_candidates=None,
    profile_run_dir="/run/cocalc-rustic-profiles",
    profile_run_dir_uid=0,
    allow_loopback_rest=ALLOW_LOOPBACK_RUSTIC_REST,
    confined=None,
):
    command, values = parse_rustic(argv)
    rootfd = open_root(values["root"], allowed_roots)
    profile_rootfd = open_root(values["profile-root"], allowed_roots)
    datafd = None
    profile_path = None
    try:
        datafd = openat2(
            rootfd,
            values["path"],
            O_PATH | os.O_DIRECTORY | os.O_CLOEXEC,
        )
        profile_data = read_validated_rustic_profile(
            profile_rootfd,
            values["profile-path"],
            allow_loopback_rest=allow_loopback_rest,
        )
        profile_path = write_private_rustic_profile(
            profile_data, profile_run_dir, profile_run_dir_uid
        )
        profile_arg = profile_path[: -len(".toml")]
        rustic = select_privileged_rustic_binary(rustic_candidates)
        base = [rustic, "-P", profile_arg]
        # Root's cache is pinned twice on purpose: the flag here, and
        # RUSTIC_CACHE_DIR below (with HOME=/root as the last fallback). The
        # flag conflicts with --no-cache, so it is left out when that is asked.
        if not values["no-cache"]:
            base += ["--cache-dir", "/root/.cache/rustic"]
        env = {
            "HOME": "/root",
            "LANG": "C.UTF-8",
            "LOGNAME": "root",
            "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "RUSTIC_CACHE_DIR": "/root/.cache/rustic",
            "RUSTIC_PROGRESS_INTERVAL": "1s",
            "SSL_CERT_DIR": "/etc/ssl/certs",
            "USER": "root",
        }

        deadline = time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS

        def invoke(args, *, quiet=False):
            return run_supervised(
                [*base, *args],
                deadline=deadline,
                quiet=quiet,
                cwd=f"/proc/self/fd/{datafd}",
                env=env,
                pass_fds=(datafd,),
            )

        def ensure_rootfs_repository():
            if invoke(["repoinfo"], quiet=True) == 0:
                return
            init_status = invoke(["init"], quiet=True)
            # Another host may win initialization after our first probe. Object
            # storage visibility can lag that successful create briefly, so wait
            # for the shared repository rather than failing the publication.
            for delay in (0, 0.25, 0.5, 1, 2, 4, 8):
                if delay:
                    time.sleep(delay)
                if invoke(["repoinfo"], quiet=True) == 0:
                    return
            raise subprocess.CalledProcessError(init_status or 1, base)

        if command.endswith("backup"):
            max_file_bytes = values["max-file-bytes"]
            oversized = None
            if max_file_bytes is not None:
                oversized = scan_oversized_files(
                    datafd,
                    max_file_bytes=max_file_bytes,
                    one_file_system=command == "rustic-project-backup",
                    deadline=deadline,
                )
            flags = ["backup"]
            if command == "rustic-project-backup":
                flags.append("-x")
            flags.extend(["--json", "--no-scan", "--host", values["host"]])
            if max_file_bytes is not None:
                flags.extend(["--exclude-larger-than", str(max_file_bytes)])
            if oversized and oversized["count"]:
                summary = json.dumps(
                    oversized, ensure_ascii=True, separators=(",", ":")
                )
                if command == "rustic-rootfs-backup":
                    # An image silently missing files would be broken.
                    fail(f"RootFS has files larger than the backup limit: {summary}")
                # The caller reads this line; the snapshot keeps the same record.
                print(f"{OVERSIZED_FILES_MARKER} {summary}", file=sys.stderr, flush=True)
                flags.extend(["--description", f"{OVERSIZED_FILES_MARKER} {summary}"])
            for tag in values["tag"]:
                flags.extend(["--tag", tag])
            if values.get("parent"):
                flags.extend(["--parent", values["parent"]])
            if command == "rustic-project-backup":
                flags.extend(
                    ["--glob", "!.snapshots", "--glob", "!.snapshots/**"]
                )
            flags.append(".")
            if command == "rustic-rootfs-backup":
                ensure_rootfs_repository()
                status = invoke(flags)
            else:
                status = invoke(flags)
                if status != 0 and invoke(["repoinfo"], quiet=True) != 0:
                    if invoke(["init"], quiet=True) == 0 or invoke(
                        ["repoinfo"], quiet=True
                    ) == 0:
                        status = invoke(flags)
            if status != 0:
                raise subprocess.CalledProcessError(status, base)
            return

        # Restores never run as root and never write into an existing tree:
        # Rustic restores confined into a fresh staging directory (it fails,
        # and would follow symlinks, in a tree it did not create).
        uid, gid = runtime_user_ids()
        profile_fd = os.open(profile_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            # Readable by the confined runtime user only through the jail.
            os.fchown(profile_fd, 0, gid)
            os.fchmod(profile_fd, 0o640)
            program = [
                rustic,
                "-P",
                CONFINED_PROFILE_TARGET[: -len(".toml")],
                "restore",
                "--no-cache",
                "--numeric-id",
                values["snapshot"],
                "/staging",
            ]
            if command == "rustic-project-restore":
                restore_project_confined(
                    rootfd, datafd, profile_fd, program, values["delete"], uid, gid, deadline,
                    confined=confined,
                )
            else:
                restore_tree_confined(
                    rootfd, values["path"], profile_fd, program, uid, gid, deadline, confined=confined
                )
        finally:
            os.close(profile_fd)
    finally:
        if profile_path is not None:
            os.unlink(profile_path)
        if datafd is not None:
            os.close(datafd)
        os.close(profile_rootfd)
        os.close(rootfd)


def parse_named_options(argv, command, allowed, required):
    if not argv or argv[0] != command:
        fail(f"invalid {command} command")
    values = {}
    flags = set()
    i = 1
    while i < len(argv):
        option = argv[i]
        if option == "--skip-ownership-bridge":
            if option not in allowed or option in flags:
                fail(f"invalid {command} option: {option}")
            flags.add(option)
            i += 1
            continue
        if option not in allowed or i + 1 >= len(argv):
            fail(f"invalid {command} option: {option}")
        key = option[2:]
        if key in values:
            fail(f"duplicate {command} option: {option}")
        values[key] = argv[i + 1]
        i += 2
    missing = [option for option in required if option[2:] not in values]
    if missing:
        fail(f"missing {command} option: {missing[0]}")
    return values, flags


def open_named_directory(values, name, allowed_roots):
    root = values[f"{name}-root"]
    path = values[f"{name}-path"]
    validate_relative(path, allow_root=True)
    rootfd = open_root(root, allowed_roots)
    try:
        datafd = openat2(rootfd, path, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    finally:
        os.close(rootfd)
    return datafd


def run_overlay(argv, allowed_roots=ALLOWED_ROOTS):
    # An idmapped upper (--idmap) and its cleanup at unmount change the views.
    if argv and (argv[0] == "umount-overlay-project" or "--idmap" in argv):
        with view_lock():
            return _run_overlay(argv, allowed_roots)
    return _run_overlay(argv, allowed_roots)


def _run_overlay(argv, allowed_roots=ALLOWED_ROOTS):
    command = argv[0]
    names = (
        ("lower", "upper", "work", "merged")
        if command == "mount-overlay-project"
        else ("merged",)
    )
    options = {f"--{name}-{kind}" for name in names for kind in ("root", "path")}
    allowed = options | ({"--idmap"} if command == "mount-overlay-project" else set())
    values, _flags = parse_named_options(argv, command, allowed, options)
    view_uid = validate_view_uid(values["idmap"]) if "idmap" in values else None
    run_root = values["merged-root"] == PROJECT_ROOTFS_ROOT
    if run_root:
        project_id = values["merged-path"].split("/")[0]
        if values["merged-path"] != f"{validate_project_id(project_id)}/root":
            fail("invalid project rootfs mountpoint")
        if command == "mount-overlay-project":
            ensure_rootfs_mountpoint(project_id)
    else:
        # The merged dir is named after the project (allow_overlay_mountpoint).
        project_id = os.path.basename(values["merged-path"])
    if view_uid is not None and not run_root:
        fail(f"an idmapped overlay must be mounted beneath {PROJECT_ROOTFS_ROOT}")
    if view_uid is not None:
        validate_project_id(project_id)
        for name in ("upper", "work"):
            if values[f"{name}-root"] != PROJECT_UPPER_ROOT or not values[
                f"{name}-path"
            ].startswith(f"project-{project_id}/"):
                fail(f"an idmapped overlay {name} must be in project {project_id}'s home")
    descriptors = []
    staged = False
    try:
        for name in names:
            roots = (
                {*allowed_roots, PROJECT_ROOTFS_ROOT}
                if name == "merged" and run_root
                else allowed_roots
            )
            descriptors.append(open_named_directory(values, name, roots))
        if command == "mount-overlay-project" and view_uid is not None:
            # --idmap: the upper (and workdir) through an idmapped view, so
            # files the project creates keep the runtime user as owner on disk.
            lowerfd, upperfd, workfd, mergedfd = descriptors
            stagingfd, upper_name, work_name = mount_idmapped_upper(
                project_id, upperfd, workfd, view_uid
            )
            staged = True
            descriptors.append(stagingfd)
            for original, name in ((upperfd, upper_name), (workfd, work_name)):
                fd = openat2(stagingfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
                descriptors.append(fd)
                a, b = os.fstat(fd), os.fstat(original)
                if (a.st_dev, a.st_ino) != (b.st_dev, b.st_ino):
                    fail("idmapped overlay upper does not match the requested upper")
            paths = [f"/proc/self/fd/{fd}" for fd in (lowerfd, descriptors[-2], descriptors[-1], mergedfd)]
        else:
            paths = [f"/proc/self/fd/{fd}" for fd in descriptors]
        if command == "mount-overlay-project":
            lower, upper, work, merged = paths
            mount_options = (
                f"lowerdir={lower},upperdir={upper},workdir={work},"
                "xino=off,metacopy=on,redirect_dir=on,index=off"
            )
            args = [
                "/bin/mount",
                "-t",
                "overlay",
                "overlay",
                "-o",
                mount_options,
                merged,
            ]
        else:
            args = ["/bin/umount", "-l", paths[0]]
        subprocess.run(
            args,
            pass_fds=tuple(descriptors),
            check=True,
            stdin=subprocess.DEVNULL,
        )
        staged = False
    finally:
        for fd in descriptors:
            os.close(fd)
        if staged:
            umount_view_target(f"{PROJECT_VIEW_ROOT}/{project_id}/{PROJECT_VIEW_ROOTFS_UPPER}")
    if command == "umount-overlay-project" and run_root:
        for path in (f"{PROJECT_ROOTFS_ROOT}/{project_id}/root", f"{PROJECT_ROOTFS_ROOT}/{project_id}"):
            try:
                os.rmdir(path)
            except OSError:
                break
    if command == "umount-overlay-project" and PROJECT_ID_RE.fullmatch(project_id):
        # An idmapped upper (--idmap) stays mounted until the overlay is gone.
        upper = f"{PROJECT_VIEW_ROOT}/{project_id}/{PROJECT_VIEW_ROOTFS_UPPER}"
        if upper in view_mountpoints():
            umount_view_target(upper)
            os.rmdir(upper)

def ensure_private_root_directory(path, required_uid=0, mode=0o700):
    try:
        os.mkdir(path, mode)
    except FileExistsError:
        pass
    info = os.lstat(path)
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != required_uid
        or stat.S_IMODE(info.st_mode) & 0o022
    ):
        fail(f"unsafe privileged runtime directory: {path}")


# normalize-rootfs changes an image tree as host root (finding 093).  The
# tree's content is the image's, so every path in it is resolved against the
# pinned tree as its root (RESOLVE_IN_ROOT: absolute and ".." symlinks stay
# inside), never across a mount, and each mutation goes through a pinned fd
# whose type, device and link count were checked first.  A refusal fails the
# normalize; nothing falls back to a path-based operation.
RESOLVE_IMAGE = RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV
# One component beneath a held directory: no symlink is followed, no mount crossed.
RESOLVE_WALK = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV
IMAGE_RESOLVE_ATTEMPTS = 8
IMAGE_WALK_MAX_DEPTH = 256
AT_EMPTY_PATH = 0x1000
AT_SYMLINK_NOFOLLOW = 0x100
NORMALIZE_REFUSED = "normalize-image-path-refused"
NORMALIZE_SHELLS = ("/bin/bash", "/bin/sh")
NORMALIZE_PACKAGE_MANAGERS = (
    ("apt-get", "debian"),
    ("dnf", "rhel"),
    ("microdnf", "rhel"),
    ("yum", "rhel"),
    ("zypper", "sles"),
)
NORMALIZE_CA_PATHS = (
    ("etc/ssl/certs", stat.S_IFDIR),
    ("etc/ssl/cert.pem", stat.S_IFREG),
    ("etc/pki/tls/certs/ca-bundle.crt", stat.S_IFREG),
    ("etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", stat.S_IFREG),
    ("etc/ssl/ca-bundle.pem", stat.S_IFREG),
)
NORMALIZE_GLIBC_PATHS = (
    "lib64/ld-linux-x86-64.so.2",
    "lib/x86_64-linux-gnu/libc.so.6",
    "lib/ld-linux-aarch64.so.1",
    "lib64/ld-linux-aarch64.so.1",
    "lib/aarch64-linux-gnu/libc.so.6",
)
APT_STATE_TREES = ("var/lib/apt/lists", "var/cache/apt/archives")
APT_STATE_DIRS = (
    ("var/lib/apt/lists", 0o755),
    ("var/lib/apt/lists/auxfiles", 0o755),
    ("var/cache/apt/archives", 0o755),
    ("var/lib/apt/lists/partial", 0o700),
    ("var/cache/apt/archives/partial", 0o700),
)


class NormalizeRefused(ValueError):
    """A stable SECURITY_DENY line; detail names a path inside the image only."""

    def __init__(self, code, rel, reason):
        # ascii() escapes newlines and control bytes in image names, so
        # the line stays one record.
        super().__init__(f"SECURITY_DENY code={code} detail={ascii(rel)[1:-1]}: {reason}")
        self.code = code


class NormalizePreflightFailed(Exception):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


class ImageTree:
    """The pinned image root: its device, and once inventoried, how many
    links inside the tree each multiply linked nondirectory has."""

    def __init__(self, fd):
        self.fd = fd
        self.dev = os.fstat(fd).st_dev
        self.links = None
        self.changed = set()


def image_resolve(tree, rel, flags, mode=0):
    """openat2 rel with the pinned tree as its root.  Missing paths raise
    FileNotFoundError or NotADirectoryError; everything else refuses."""
    for _attempt in range(IMAGE_RESOLVE_ATTEMPTS):
        try:
            return openat2(tree.fd, rel, flags | os.O_CLOEXEC, mode, resolve=RESOLVE_IMAGE)
        except (FileNotFoundError, NotADirectoryError):
            raise
        except OSError as err:
            if err.errno == errno.EAGAIN:
                continue
            if err.errno in (errno.ENOSYS, errno.EINVAL):
                raise NormalizeRefused("normalize-openat2-unavailable", rel, os.strerror(err.errno)) from None
            raise NormalizeRefused(NORMALIZE_REFUSED, rel, os.strerror(err.errno)) from None
    raise NormalizeRefused(NORMALIZE_REFUSED, rel, "resolution kept racing")


def image_check(tree, fd, rel, kind=None):
    info = os.fstat(fd)
    if info.st_dev != tree.dev:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "on another filesystem")
    if kind is not None and stat.S_IFMT(info.st_mode) != kind:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "unexpected file type")
    return info


def image_open(tree, rel, flags, kind=None):
    fd = image_resolve(tree, rel, flags)
    try:
        return fd, image_check(tree, fd, rel, kind)
    except BaseException:
        os.close(fd)
        raise


def image_stat(tree, rel):
    """What rel resolves to inside the tree (symlinks followed inside it), or None."""
    try:
        fd, info = image_open(tree, rel, O_PATH)
    except (FileNotFoundError, NotADirectoryError):
        return None
    os.close(fd)
    return info


def image_executable(tree, rel):
    info = image_stat(tree, rel)
    return info is not None and stat.S_ISREG(info.st_mode) and bool(info.st_mode & 0o111)


def image_probe(tree):
    """The facts the old shell probes read, resolved inside the image."""
    shell = next((path for path in NORMALIZE_SHELLS if image_executable(tree, path.lstrip("/"))), None)
    if shell is None:
        raise NormalizeRefused("rootfs-shell-missing", ".", "no executable bin/bash or bin/sh")
    sudo_present = image_executable(tree, "usr/bin/sudo") or image_executable(tree, "bin/sudo")
    ca_present = False
    for rel, kind in NORMALIZE_CA_PATHS:
        info = image_stat(tree, rel)
        if info is not None and stat.S_IFMT(info.st_mode) == kind:
            ca_present = True
            break
    distro_family, package_manager = "unknown", "none"
    for name, family in NORMALIZE_PACKAGE_MANAGERS:
        if image_executable(tree, f"usr/bin/{name}") or image_executable(tree, f"bin/{name}"):
            distro_family, package_manager = family, name
            break
    if not any(image_stat(tree, rel) is not None for rel in NORMALIZE_GLIBC_PATHS):
        raise NormalizePreflightFailed("rootfs preflight failed: glibc is required", 43)
    if (not sudo_present or not ca_present) and package_manager == "none":
        raise NormalizePreflightFailed(
            "rootfs preflight failed: startup bootstrap requires sudo and CA certificates, but this image has neither a supported package manager nor the required packages preinstalled",
            44,
        )
    return {
        "ok": True,
        "distro_family": distro_family,
        "package_manager": package_manager,
        "shell": shell,
        "glibc": True,
        "sudo_present": sudo_present,
        "ca_certificates_present": ca_present,
    }


def fchown_pinned(fd, uid, gid):
    """Change the owner of exactly the inode fd pins (O_PATH fds included;
    a symlink itself, never its target)."""
    if LIBC.fchownat(ctypes.c_int(fd), b"", ctypes.c_uint(uid), ctypes.c_uint(gid), AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def chmod_pinned(fd, mode):
    # The magic link names the pinned inode, which is never a symlink here.
    os.chmod(f"/proc/self/fd/{fd}", mode)


def image_split(rel):
    parent, _, name = rel.rpartition("/")
    return parent or ".", name


def image_ensure_dir(tree, rel, owner, mode=0o755):
    """mkdir -p inside the image.  Existing components resolve inside the
    tree; only a directory created here is given owner and mode."""
    parts = rel.split("/")
    for index in range(len(parts)):
        sub = "/".join(parts[: index + 1])
        try:
            fd, _info = image_open(tree, sub, O_PATH | os.O_DIRECTORY, stat.S_IFDIR)
            os.close(fd)
            continue
        except (FileNotFoundError, NotADirectoryError):
            pass
        parent, name = image_split(sub)
        parentfd, _info = image_open(tree, parent, os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
        try:
            try:
                os.mkdir(name, 0o700, dir_fd=parentfd)
            except FileExistsError:
                # A dangling symlink or a non-directory is in the way.
                raise NormalizeRefused(NORMALIZE_REFUSED, sub, "not a directory") from None
            fd = image_open_child(parentfd, name, os.O_RDONLY | os.O_DIRECTORY, sub)
            try:
                image_check(tree, fd, sub, stat.S_IFDIR)
                fchown_pinned(fd, *owner)
                os.fchmod(fd, mode)
            finally:
                os.close(fd)
        finally:
            os.close(parentfd)


def image_chmod_dir(tree, rel, mode):
    """chmod an existing directory resolved inside the tree; absent is fine."""
    try:
        fd, _info = image_open(tree, rel, os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
    except (FileNotFoundError, NotADirectoryError):
        return
    try:
        os.fchmod(fd, mode)
    finally:
        os.close(fd)


def image_remove_tree(tree, parentfd, name, rel, depth=0):
    if depth > IMAGE_WALK_MAX_DEPTH:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "too deep")
    fd = image_open_child(parentfd, name, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK, rel)
    try:
        image_check(tree, fd, rel, stat.S_IFDIR)
        for child in os.listdir(fd):
            info = os.stat(child, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                image_remove_tree(tree, fd, child, f"{rel}/{child}", depth + 1)
            else:
                os.unlink(child, dir_fd=fd)
    finally:
        os.close(fd)
    os.rmdir(name, dir_fd=parentfd)


def image_replace_with_symlink(tree, rel, target, owner):
    """ln -snf target rel, where rel's parent resolves inside the tree and
    rel itself is never followed.  A host-root link ends with owner (as
    own_root_links does where the parent is not itself a symlink)."""
    parent, name = image_split(rel)
    parentfd, _info = image_open(tree, parent, os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
    try:
        try:
            info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
        except FileNotFoundError:
            info = None
        if not (info is not None and stat.S_ISLNK(info.st_mode) and os.readlink(name, dir_fd=parentfd) == target):
            if info is not None and stat.S_ISDIR(info.st_mode):
                image_remove_tree(tree, parentfd, name, rel)
            elif info is not None:
                os.unlink(name, dir_fd=parentfd)
            os.symlink(target, name, dir_fd=parentfd)
        fd = image_open_child(parentfd, name, O_PATH | os.O_NOFOLLOW, rel)
        try:
            link = image_check(tree, fd, rel, stat.S_IFLNK)
            if link.st_uid == 0 or link.st_gid == 0:
                set_pinned_owner(tree, fd, link, rel, *owner)
        finally:
            os.close(fd)
    finally:
        os.close(parentfd)


def image_empty_file(tree, rel, mode, owner):
    """The equivalent of ': >rel; chmod mode rel' without truncating anything
    before it is known to be a singly linked regular file in the tree."""
    parent, name = image_split(rel)
    parentfd, _info = image_open(tree, parent, os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
    try:
        try:
            pathfd = image_open_child(parentfd, name, O_PATH | os.O_NOFOLLOW, rel)
        except FileNotFoundError:
            fd = image_open_child(parentfd, name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, rel, mode)
            try:
                image_check(tree, fd, rel, stat.S_IFREG)
                fchown_pinned(fd, *owner)
                os.fchmod(fd, mode)
            finally:
                os.close(fd)
            return
        try:
            info = image_check(tree, pathfd, rel, stat.S_IFREG)
            if info.st_size == 0 and stat.S_IMODE(info.st_mode) == mode:
                return
            if info.st_nlink != 1:
                raise NormalizeRefused(NORMALIZE_REFUSED, rel, "hard linked")
            fd = os.open(f"/proc/self/fd/{pathfd}", os.O_WRONLY | os.O_NOCTTY | os.O_CLOEXEC)
        finally:
            os.close(pathfd)
        try:
            again = os.fstat(fd)
            if (again.st_dev, again.st_ino) != (info.st_dev, info.st_ino) or again.st_nlink != 1:
                raise NormalizeRefused(NORMALIZE_REFUSED, rel, "changed while opening")
            os.ftruncate(fd, 0)
            os.fchmod(fd, mode)
        finally:
            os.close(fd)
    finally:
        os.close(parentfd)


def walk_image_tree(tree, dirfd, rel, visit, depth=0):
    """Visit every entry beneath the held directory dirfd.  Each entry is
    opened without following it, beneath dirfd, on the tree's device, and
    must still be the inode lstat saw; visit gets that pinned fd."""
    if depth > IMAGE_WALK_MAX_DEPTH:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "too deep")
    for name in os.listdir(dirfd):
        child = name if rel == "." else f"{rel}/{name}"
        seen = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
        if seen.st_dev != tree.dev:
            raise NormalizeRefused(NORMALIZE_REFUSED, child, "on another filesystem")
        directory = stat.S_ISDIR(seen.st_mode)
        flags = (os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK) if directory else (O_PATH | os.O_NOFOLLOW)
        try:
            fd = image_open_child(dirfd, name, flags, child)
        except FileNotFoundError:
            raise NormalizeRefused(NORMALIZE_REFUSED, child, "changed during the walk") from None
        try:
            info = image_check(tree, fd, child, stat.S_IFMT(seen.st_mode))
            if info.st_ino != seen.st_ino:
                raise NormalizeRefused(NORMALIZE_REFUSED, child, "changed during the walk")
            visit(fd, info, child)
            if directory:
                walk_image_tree(tree, fd, child, visit, depth + 1)
        finally:
            os.close(fd)


def image_open_child(parentfd, name, flags, rel, mode=0):
    """One component beneath a held directory; a missing one raises
    FileNotFoundError, anything else refuses."""
    try:
        return openat2(parentfd, name, flags | os.O_CLOEXEC, mode, resolve=RESOLVE_WALK)
    except FileNotFoundError:
        raise
    except OSError as err:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, os.strerror(err.errno)) from None


def image_open_root(tree):
    fd, _info = image_open(tree, ".", os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
    return fd


def inventory_image_links(tree):
    """Count each multiply linked nondirectory's links inside the tree.  A
    link count above that means a link outside it: refuse before any change."""
    seen = {}
    nlinks = {}

    def count(_fd, info, _rel):
        if not stat.S_ISDIR(info.st_mode) and info.st_nlink > 1:
            key = (info.st_dev, info.st_ino)
            seen[key] = seen.get(key, 0) + 1
            nlinks[key] = info.st_nlink

    rootfd = image_open_root(tree)
    try:
        walk_image_tree(tree, rootfd, ".", count)
    finally:
        os.close(rootfd)
    for key, links in seen.items():
        if nlinks[key] != links:
            raise NormalizeRefused(NORMALIZE_REFUSED, ".", "a file is hard linked outside the image")
    tree.links = seen


def image_claim_inode(tree, info, rel):
    """True when this pinned inode should be changed now: once per inode,
    and a multiply linked one only while all its links are in the tree."""
    if stat.S_ISDIR(info.st_mode) or info.st_nlink == 1:
        return True
    key = (info.st_dev, info.st_ino)
    if tree.links is None or tree.links.get(key) != info.st_nlink:
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "hard linked outside the image")
    if key in tree.changed:
        return False
    tree.changed.add(key)
    return True


def set_pinned_owner(tree, fd, info, rel, uid, gid):
    # Fresh at the change: the link count, owner and mode the claim and the
    # chown act on are read from the pinned fd now, not when it was opened.
    # (A writer racing after this check is outside the model: nothing but
    # this helper writes an image tree while it is being normalized.)
    fresh = os.fstat(fd)
    if (fresh.st_dev, fresh.st_ino, stat.S_IFMT(fresh.st_mode)) != (info.st_dev, info.st_ino, stat.S_IFMT(info.st_mode)):
        raise NormalizeRefused(NORMALIZE_REFUSED, rel, "changed during the walk")
    info = fresh
    if (info.st_uid, info.st_gid) == (uid, gid) or not image_claim_inode(tree, info, rel):
        return
    fchown_pinned(fd, uid, gid)
    # chown clears setuid/setgid; put them back as the old remap did.
    if not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o6000:
        chmod_pinned(fd, stat.S_IMODE(info.st_mode))


def parse_id_map(text):
    ranges = []
    for line in text.splitlines():
        parts = line.split()
        if not parts:
            continue
        if len(parts) != 3 or not all(part.isdigit() for part in parts):
            fail("unexpected rootless podman id map")
        ranges.append(tuple(int(part) for part in parts))
    if not ranges:
        fail("missing rootless podman id map")
    return ranges


def rootfs_id_mapper(ranges, runtime_id, ownership_source):
    """The old to-canonical pass followed by its to-host pass, as one
    function of an inode's current id (both passes were per inode)."""
    if ownership_source not in ("keep-id", "oci-extract"):
        fail("unsupported RootFS ownership source")

    def host_to_intermediate(identifier):
        for ns_start, host_start, length in ranges:
            if host_start <= identifier < host_start + length:
                return ns_start + (identifier - host_start)
        return None

    def intermediate_to_host(identifier):
        for ns_start, host_start, length in ranges:
            if ns_start <= identifier < ns_start + length:
                return host_start + (identifier - ns_start)
        fail(f"id {identifier} is not covered by the rootless podman map; the host subuid/subgid allocation is too small for this image")

    def to_canonical(identifier):
        intermediate = host_to_intermediate(identifier)
        if intermediate is None or ownership_source == "oci-extract":
            return identifier if intermediate is None else intermediate
        if intermediate == 0:
            return runtime_id
        if 0 < intermediate <= runtime_id:
            return intermediate - 1
        return intermediate

    def to_host(identifier):
        intermediate = host_to_intermediate(identifier)
        if intermediate is None:
            intermediate = identifier
        if intermediate < runtime_id:
            intermediate += 1
        elif intermediate == runtime_id:
            intermediate = 0
        return intermediate_to_host(intermediate)

    return lambda identifier: to_host(to_canonical(identifier))


def remap_image_ids(tree, uid_ranges, gid_ranges, ownership_source, runtime_id=2001):
    map_uid = rootfs_id_mapper(uid_ranges, runtime_id, ownership_source)
    map_gid = rootfs_id_mapper(gid_ranges, runtime_id, ownership_source)
    if tree.links is None:
        inventory_image_links(tree)
    tree.changed = set()

    def remap(fd, info, rel):
        set_pinned_owner(tree, fd, info, rel, map_uid(info.st_uid), map_gid(info.st_gid))

    rootfd = image_open_root(tree)
    try:
        remap(rootfd, os.fstat(rootfd), ".")
        walk_image_tree(tree, rootfd, ".", remap)
    finally:
        os.close(rootfd)


def normalize_apt_state(tree, owner):
    """The apt state trees go to the container root, then the partial dirs
    apt needs exist with the modes apt expects."""

    def own(fd, info, rel):
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
            raise NormalizeRefused(NORMALIZE_REFUSED, rel, "special file in apt state")
        set_pinned_owner(tree, fd, info, rel, *owner)

    if tree.links is None:
        inventory_image_links(tree)
    tree.changed = set()
    for rel in APT_STATE_TREES:
        parent, name = image_split(rel)
        try:
            parentfd, _info = image_open(tree, parent, os.O_RDONLY | os.O_DIRECTORY, stat.S_IFDIR)
        except (FileNotFoundError, NotADirectoryError):
            continue
        try:
            try:
                info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode):
                continue
            try:
                fd = image_open_child(parentfd, name, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK, rel)
            except FileNotFoundError:
                raise NormalizeRefused(NORMALIZE_REFUSED, rel, "changed during the walk") from None
            try:
                top = image_check(tree, fd, rel, stat.S_IFDIR)
                if top.st_ino != info.st_ino:
                    raise NormalizeRefused(NORMALIZE_REFUSED, rel, "changed during the walk")
                own(fd, top, rel)
                walk_image_tree(tree, fd, rel, own)
            finally:
                os.close(fd)
        finally:
            os.close(parentfd)
    for rel, _mode in APT_STATE_DIRS:
        image_ensure_dir(tree, rel, owner)
    for rel, mode in APT_STATE_DIRS:
        image_chmod_dir(tree, rel, mode)


def normalize_image_layout(tree, owner):
    """The directories, links and marker files every project image needs."""
    for rel in ("home", "home/user", "tmp", "var/tmp", "run", "etc", "var"):
        image_ensure_dir(tree, rel, owner)
    for rel in ("tmp", "var/tmp"):
        image_chmod_dir(tree, rel, 0o1777)
    tree.changed = set()
    image_replace_with_symlink(tree, "var/run", "/run", owner)
    image_replace_with_symlink(tree, "etc/mtab", "/proc/mounts", owner)
    image_empty_file(tree, "run/podman-init", 0o755, owner)
    image_empty_file(tree, "run/.containerenv", 0o644, owner)


def normalize_image_tree(tree, ownership_source, skip_bridge, read_id_maps, owner):
    """Everything normalize-rootfs does to the tree as host root, in order.
    Returns the probe result the caller prints."""
    result = image_probe(tree)
    # Before any change, on both paths: every multiply linked nondirectory
    # has all its links inside the tree.
    inventory_image_links(tree)
    if not skip_bridge:
        uid_ranges, gid_ranges = read_id_maps()
        remap_image_ids(tree, uid_ranges, gid_ranges, ownership_source)
    normalize_image_layout(tree, owner)
    if not skip_bridge and result["package_manager"] == "apt-get":
        normalize_apt_state(tree, owner)
    return result


def run_normalize_rootfs(
    argv,
    allowed_roots=ALLOWED_ROOTS,
    runtime_root="/run/cocalc-rootfs-normalize",
    runtime_root_uid=0,
):
    allowed = {
        "--root",
        "--path",
        "--ownership-source",
        "--podman-user",
        "--skip-ownership-bridge",
    }
    required = {"--root", "--path", "--ownership-source", "--podman-user"}
    values, flags = parse_named_options(
        argv, "normalize-rootfs", allowed, required
    )
    ownership_source = values["ownership-source"]
    if ownership_source not in ("keep-id", "oci-extract"):
        fail("unsupported RootFS ownership source")
    podman_user = values["podman-user"]
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", podman_user):
        fail("invalid RootFS Podman user")

    datafd = open_named_directory(
        {
            "rootfs-root": values["root"],
            "rootfs-path": values["path"],
        },
        "rootfs",
        allowed_roots,
    )
    # The rootless Podman child must traverse this directory to consume the
    # bind-mounted RootFS. It is intentionally searchable but never writable
    # by the runtime user, and random mountpoint names prevent accidental use.
    ensure_private_root_directory(runtime_root, runtime_root_uid, 0o711)
    mountpoint = tempfile.mkdtemp(prefix="rootfs-", dir=runtime_root)
    mounted = False
    try:
        subprocess.run(
            ["/bin/mount", "--bind", f"/proc/self/fd/{datafd}", mountpoint],
            pass_fds=(datafd,),
            check=True,
            stdin=subprocess.DEVNULL,
        )
        mounted = True
        wrapper = "/usr/local/sbin/cocalc-runtime-storage"
        skip_bridge = "--skip-ownership-bridge" in flags

        def read_id_maps():
            maps = []
            for kind in ("uid", "gid"):
                output = subprocess.run(
                    [wrapper, "_normalize-rootfs-idmap", "--podman-user", podman_user, kind],
                    check=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    text=True,
                ).stdout
                maps.append(parse_id_map(output))
            return maps

        owner = container_root_ids()
        if 0 in owner:
            fail("the container root must not be host root")
        result = normalize_image_tree(ImageTree(datafd), ownership_source, skip_bridge, read_id_maps, owner)
        if not skip_bridge:
            # Setuid helpers and sudo go back to the container root inside a
            # rootless container, where host paths cannot be reached.
            subprocess.run(
                [
                    wrapper,
                    "_normalize-rootfs-setid",
                    "--podman-user",
                    podman_user,
                    "--shell",
                    result["shell"],
                    mountpoint,
                ],
                check=True,
                stdin=subprocess.DEVNULL,
            )
        own_root_links(datafd, owner)
        # A newly normalized image never keeps host-global capabilities.
        image_caps_preflight(datafd, deadline=time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS, force=True)
        print(json.dumps(result, separators=(",", ":")), flush=True)
    finally:
        if mounted:
            subprocess.run(
                ["/bin/umount", "-l", mountpoint],
                check=False,
                stdin=subprocess.DEVNULL,
            )
        os.rmdir(mountpoint)
        os.close(datafd)


def parse(argv):
    if not argv or argv[0] not in COMMANDS:
        fail("unsupported command")
    command = argv[0]
    values = {"recursive": False, "force": False}
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg in ("--recursive", "--force"):
            values[arg[2:]] = True
            i += 1
            continue
        if arg not in (
            "--root",
            "--path",
            "--dest-root",
            "--dest",
            "--mode",
            "--length",
            "--uid",
            "--gid",
        ):
            fail(f"unknown option: {arg}")
        if i + 1 >= len(argv) or arg[2:] in values:
            fail(f"invalid option: {arg}")
        values[arg[2:]] = argv[i + 1]
        i += 2
    root = values.get("root", "")
    path = values.get("path", "")
    validate_relative(
        path,
        allow_root=command
        in ("chmod", "chown", "copy-tree-preserve", "copy-tree-reflink"),
    )
    if command in ("copy-tree-preserve", "copy-tree-reflink"):
        validate_relative(values.get("dest", ""), allow_root=True)
    elif command == "rename":
        validate_relative(values.get("dest", ""))
    elif "dest" in values:
        fail("--dest is only valid for rename")
    allowed = {
        "chmod": {"root", "path", "mode", "recursive", "force"},
        "chattr-cow": {"root", "path", "recursive", "force"},
        "chown": {"root", "path", "uid", "gid", "recursive", "force"},
        "copy-tree-preserve": {
            "root",
            "path",
            "dest-root",
            "dest",
            "recursive",
            "force",
        },
        "copy-tree-reflink": {
            "root",
            "path",
            "dest-root",
            "dest",
            "recursive",
            "force",
        },
        "mkdir": {"root", "path", "mode", "recursive", "force"},
        "rename": {"root", "path", "dest", "recursive", "force"},
        "rm": {"root", "path", "recursive", "force"},
        "rmdir": {"root", "path", "recursive", "force"},
        "truncate": {"root", "path", "length", "recursive", "force"},
    }[command]
    if any(key not in allowed for key in values):
        fail("option is not valid for command")
    for required in {
        "chmod": ("mode",),
        "chown": ("uid", "gid"),
        "copy-tree-preserve": ("dest-root", "dest"),
        "copy-tree-reflink": ("dest-root", "dest"),
        "mkdir": ("mode",),
        "rename": ("dest",),
        "truncate": ("length",),
    }.get(command, ()):
        if required not in values:
            fail(f"missing --{required}")
    return command, root, path, values


def parse_uint(value, name, maximum=(2**53 - 1)):
    if not value.isdigit():
        fail(f"{name} must be a non-negative integer")
    result = int(value)
    if result > maximum:
        fail(f"{name} is too large")
    return result


# Project views: idmapped bind mounts that show the runtime user's files
# (owner RUNTIME_USER on disk) as owned by a separate host uid, so a project
# container can run its user as that uid while everything on disk keeps its
# owner. Views live under PROJECT_VIEW_ROOT/<project-id>/<kind>; the root and
# the per-project dirs are root-owned 0710 with the runtime group, so the
# runtime user can reach the views to hand them to Podman but can't rename or
# replace what this helper mounts on, and the view uid can't enter at all.
PROJECT_VIEW_ROOT = "/run/cocalc/project-views"
# Serializes every change beneath PROJECT_VIEW_ROOT (mounts, unmounts, gc and
# idmapped overlay uppers), so a check for an existing mount and the mount
# itself can't interleave with another helper.
PROJECT_VIEW_LOCK = "/run/cocalc/project-views.lock"
PROJECT_VIEW_UMOUNT_ROUNDS = 16
PROJECT_VIEW_UID_START = 1073741824
PROJECT_VIEW_UID_COUNT = 65536
PROJECT_VIEW_MAX_ID = 4294967294
# kind -> (allowed source (root, relative path template), read-only)
PROJECT_VIEW_KINDS = {
    "home": (("/mnt/cocalc", "project-{id}"), False),
    "scratch": (("/mnt/cocalc", "project-{id}-scratch"), False),
    "browser-run": (("/mnt/cocalc", "data/tmp/cocalc-browser-run/{id}"), False),
    "secrets": (("/mnt/cocalc", "data/tmp/cocalc-project-secrets/{id}"), True),
}
PROJECT_VIEW_ROOTFS_UPPER = "rootfs-upper"
# The only names beneath PROJECT_VIEW_ROOT/<project-id>: every mount the
# helper makes is exactly one of these, so it never unmounts anything else.
PROJECT_VIEW_TARGETS = (*PROJECT_VIEW_KINDS, PROJECT_VIEW_ROOTFS_UPPER)
PROJECT_VIEW_MOUNT_OPTIONS = "nosuid,nodev"
# An idmapped overlay upper must live in the project's own home.
PROJECT_UPPER_ROOT = "/mnt/cocalc"
# Merged rootfs mountpoints for --idmap: <root>/<project-id>/root.
# Podman adds o+x to every parent of a --rootfs path that the container's root
# doesn't own, and fails if it can't. So <root> is root-owned 0711 (already
# traversable), and <root>/<project-id> belongs to the container root's host
# ids with mode 0700: podman leaves it alone and crun reaches it as root of the
# rootless namespace, but no project uid (or any other host uid) can enter it.
# The overlay itself is mounted on <root>/<project-id>/root.
PROJECT_ROOTFS_ROOT = "/run/cocalc/project-rootfs"
PROJECT_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
PROJECT_VIEW_COMMANDS = {
    "project-view-mount",
    "project-view-umount",
    "project-view-gc",
    "project-view-harden",
}
# project-view-harden: the project data root becomes root:<runtime group>
# 0750, so only root and the runtime user can reach anything beneath it (raw
# homes, scratch, data); a separate runtime uid reaches its files only
# through its views. Raw homes owned by the runtime user also go to 0700.
PROJECT_DATA_ROOT = "/mnt/cocalc"
PROJECT_HOME_RE = re.compile(r"project-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def runtime_ids():
    # the stricter check (unknown user or uid/gid 0 is a failure)
    return runtime_user_ids()


def validate_project_id(value):
    if not isinstance(value, str) or not PROJECT_ID_RE.fullmatch(value):
        fail(f"invalid project id: {value!r}")
    return value


def validate_view_uid(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{0,9}", value):
        fail(f"invalid view uid: {value!r}")
    uid = int(value)
    if not PROJECT_VIEW_UID_START <= uid < PROJECT_VIEW_UID_START + PROJECT_VIEW_UID_COUNT:
        fail(f"view uid is outside the project runtime uid block: {uid}")
    return uid


def project_view_idmap(disk_uid, disk_gid, view_uid):
    """X-mount.idmap value: disk ids map to themselves, except the runtime
    user's uid/gid, which show as view_uid; view_uid on disk stays unmapped.
    util-linux reads each extent as <type>:<id on disk>:<id in mount>:<count>.
    """
    extents = []
    for kind, disk in (("u", disk_uid), ("g", disk_gid)):
        if not 0 < disk < view_uid:
            fail("view uid must be above the runtime user's ids")
        extents.append(f"{kind}:0:0:{disk}")
        extents.append(f"{kind}:{disk}:{view_uid}:1")
        if view_uid - disk - 1 > 0:
            extents.append(f"{kind}:{disk + 1}:{disk + 1}:{view_uid - disk - 1}")
        extents.append(f"{kind}:{view_uid + 1}:{view_uid + 1}:{PROJECT_VIEW_MAX_ID - view_uid}")
    return " ".join(extents)


def ensure_view_dir(parentfd, name, gid, mode=0o710):
    """A root-owned dir beneath parentfd (no symlinks), with group gid."""
    try:
        os.mkdir(name, mode, dir_fd=parentfd)
    except FileExistsError:
        pass
    fd = openat2(parentfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    info = os.fstat(fd)
    if info.st_uid != 0:
        os.close(fd)
        fail(f"unsafe project view directory: {name}")
    os.chown(f"/proc/self/fd/{fd}", 0, gid)
    os.chmod(f"/proc/self/fd/{fd}", mode)
    return fd


def open_view_root(gid, create=True):
    """PROJECT_VIEW_ROOT, root-owned 0710 with the runtime group."""
    parent, name = os.path.split(PROJECT_VIEW_ROOT)
    if create:
        os.makedirs(parent, mode=0o711, exist_ok=True)
    check_view_parent(parent)
    parentfd = os.open(parent, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if not create:
            return openat2(parentfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        return ensure_view_dir(parentfd, name, gid)
    finally:
        os.close(parentfd)


def check_view_parent(path):
    """/run/cocalc must be a root-owned dir that only root can write."""
    info = os.lstat(path)
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.geteuid()
        or stat.S_IMODE(info.st_mode) & 0o022
    ):
        fail(f"unsafe project view parent: {path}")


@contextlib.contextmanager
def view_lock():
    import fcntl

    os.makedirs(os.path.dirname(PROJECT_VIEW_LOCK), mode=0o711, exist_ok=True)
    check_view_parent(os.path.dirname(PROJECT_VIEW_LOCK))
    fd = os.open(PROJECT_VIEW_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        if os.fstat(fd).st_uid != os.geteuid():
            fail(f"unsafe project view lock: {PROJECT_VIEW_LOCK}")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def view_mountpoints():
    """Mount targets beneath PROJECT_VIEW_ROOT, deepest first; a target with
    stacked mounts appears once per mount."""
    targets = []
    with open("/proc/self/mountinfo", encoding="utf-8") as f:
        for line in f:
            target = line.split()[4].encode().decode("unicode_escape")
            if target.startswith(PROJECT_VIEW_ROOT + "/"):
                targets.append(target)
    return sorted(targets, key=len, reverse=True)


def umount_view_target(target):
    """Unmount one exact view target (a root-owned mountpoint the helper
    created) until nothing is mounted there; MNT_DETACH takes any mounts
    beneath it along."""
    for _round in range(PROJECT_VIEW_UMOUNT_ROUNDS):
        if target not in view_mountpoints():
            return
        subprocess.run(["/bin/umount", "-l", target], check=True, stdin=subprocess.DEVNULL)
    fail(f"project view mounts remain at {target}")


def assert_view_direction(source, view, uid, gid, view_uid):
    """The view must show the runtime user's ids as view_uid and every other
    owner unchanged (a guard against the idmap fields being read the other
    way round)."""
    for kind, disk, seen, runtime in (("uid", source.st_uid, view.st_uid, uid), ("gid", source.st_gid, view.st_gid, gid)):
        expected = view_uid if disk == runtime else disk
        if seen != expected:
            fail(f"project view shows {kind} {disk} as {seen}, expected {expected}")


def verify_view(projectfd, name, sourcefd, uid, gid, view_uid):
    """Check a fresh view against its source; unmount it if it's wrong."""
    fd = openat2(projectfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        assert_view_direction(os.fstat(sourcefd), os.fstat(fd), uid, gid, view_uid)
    except ValueError:
        umount_view_target(f"{PROJECT_VIEW_ROOT}/{os.path.basename(os.readlink(f'/proc/self/fd/{projectfd}'))}/{name}")
        raise
    finally:
        os.close(fd)


def container_root_ids():
    """Host uid/gid of the containers' root: the start of the runtime user's
    first subordinate range."""
    ids = []
    for path in ("/etc/subuid", "/etc/subgid"):
        with open(path, encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(":")
                if len(parts) == 3 and parts[0] == RUNTIME_USER and parts[1].isdigit():
                    ids.append(int(parts[1]))
                    break
            else:
                fail(f"no subordinate range for {RUNTIME_USER} in {path}")
    return ids[0], ids[1]


def ensure_rootfs_mountpoint(project_id):
    """PROJECT_ROOTFS_ROOT/<project-id>/root, see PROJECT_ROOTFS_ROOT."""
    croot_uid, croot_gid = container_root_ids()
    parent, name = os.path.split(PROJECT_ROOTFS_ROOT)
    os.makedirs(parent, mode=0o711, exist_ok=True)
    check_view_parent(parent)
    parentfd = os.open(parent, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    rootfd = projectfd = None
    try:
        try:
            os.mkdir(name, 0o711, dir_fd=parentfd)
        except FileExistsError:
            pass
        rootfd = openat2(parentfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        info = os.fstat(rootfd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o711:
            fail(f"unsafe project rootfs root: {PROJECT_ROOTFS_ROOT}")
        try:
            os.mkdir(project_id, 0o700, dir_fd=rootfd)
            created = True
        except FileExistsError:
            created = False
        projectfd = openat2(rootfd, project_id, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        if created:
            os.chown(f"/proc/self/fd/{projectfd}", croot_uid, croot_gid)
        info = os.fstat(projectfd)
        if (info.st_uid, info.st_gid) != (croot_uid, croot_gid) or stat.S_IMODE(info.st_mode) != 0o700:
            fail(f"unsafe project rootfs dir: {PROJECT_ROOTFS_ROOT}/{project_id}")
        try:
            os.mkdir("root", 0o755, dir_fd=projectfd)
        except FileExistsError:
            pass
    finally:
        for fd in (projectfd, rootfd):
            if fd is not None:
                os.close(fd)
        os.close(parentfd)


def harden_project_data_root(uid, gid):
    rootfd = os.open(PROJECT_DATA_ROOT, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if os.fstat(rootfd).st_uid != os.geteuid():
            fail(f"unsafe project data root: {PROJECT_DATA_ROOT}")
        os.chown(f"/proc/self/fd/{rootfd}", os.geteuid(), gid)
        os.chmod(f"/proc/self/fd/{rootfd}", 0o750)
        for name in os.listdir(f"/proc/self/fd/{rootfd}"):
            if not PROJECT_HOME_RE.fullmatch(name):
                continue
            try:
                fd = openat2(rootfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if info.st_uid == uid and stat.S_IMODE(info.st_mode) != 0o700:
                    os.chmod(f"/proc/self/fd/{fd}", 0o700)
            finally:
                os.close(fd)
    finally:
        os.close(rootfd)


def make_view_private(projectfd, name):
    """Stop propagation into a fresh view: the sources live on shared mounts,
    so mounts made later beneath a source would otherwise appear in it."""
    fd = openat2(projectfd, name, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        subprocess.run(
            ["/bin/mount", "--make-private", f"/proc/self/fd/{fd}"],
            pass_fds=(fd,),
            check=True,
            stdin=subprocess.DEVNULL,
        )
    finally:
        os.close(fd)


def umount_project_views(project_id, names=PROJECT_VIEW_TARGETS):
    for name in names:
        umount_view_target(f"{PROJECT_VIEW_ROOT}/{project_id}/{name}")


def remove_view_tree(rootfd, project_id):
    try:
        projectfd = openat2(rootfd, project_id, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    except FileNotFoundError:
        return
    try:
        for name in os.listdir(f"/proc/self/fd/{projectfd}"):
            if name not in PROJECT_VIEW_TARGETS:
                fail(f"unexpected entry in project views: {name!r}")
            os.rmdir(name, dir_fd=projectfd)
    finally:
        os.close(projectfd)
    os.rmdir(project_id, dir_fd=rootfd)


def run_project_view(argv, allowed_roots=ALLOWED_ROOTS):
    with view_lock():
        return _run_project_view(argv, allowed_roots)


def _run_project_view(argv, allowed_roots=ALLOWED_ROOTS):
    command = argv[0]
    uid, gid = runtime_ids()
    if command == "project-view-mount":
        options = {"--project", "--kind", "--uid", "--source-root", "--source-path"}
        values, _flags = parse_named_options(argv, command, options, options)
        project_id = validate_project_id(values["project"])
        kind = values["kind"]
        if kind not in PROJECT_VIEW_KINDS:
            fail(f"invalid project view kind: {kind!r}")
        view_uid = validate_view_uid(values["uid"])
        (source_root, template), read_only = PROJECT_VIEW_KINDS[kind]
        if values["source-root"] != source_root or values["source-path"] != template.format(id=project_id):
            fail(f"source is not the {kind} of project {project_id}")
        sourcefd = open_named_directory(values, "source", allowed_roots)
        target = f"{PROJECT_VIEW_ROOT}/{project_id}/{kind}"
        if target in view_mountpoints():
            os.close(sourcefd)
            fail(f"project view is already mounted: {target}")
        rootfd = projectfd = targetfd = None
        try:
            rootfd = open_view_root(gid)
            projectfd = ensure_view_dir(rootfd, project_id, gid)
            targetfd = ensure_view_dir(projectfd, kind, gid, mode=0o700)
            options = (
                f"X-mount.idmap={project_view_idmap(uid, gid, view_uid)},"
                + PROJECT_VIEW_MOUNT_OPTIONS
            )
            if read_only:
                options += ",ro"
            subprocess.run(
                [
                    "/bin/mount",
                    "--bind",
                    "-o",
                    options,
                    f"/proc/self/fd/{sourcefd}",
                    f"/proc/self/fd/{targetfd}",
                ],
                pass_fds=(sourcefd, targetfd),
                check=True,
                stdin=subprocess.DEVNULL,
            )
            # Mounted: from here on, any failure takes the view down again.
            try:
                make_view_private(projectfd, kind)
                verify_view(projectfd, kind, sourcefd, uid, gid, view_uid)
            except BaseException:
                umount_view_target(target)
                raise
        finally:
            for fd in (targetfd, projectfd, rootfd, sourcefd):
                if fd is not None:
                    os.close(fd)
        return
    if command == "project-view-umount":
        values, _flags = parse_named_options(argv, command, {"--project"}, {"--project"})
        project_id = validate_project_id(values["project"])
        try:
            rootfd = open_view_root(gid, create=False)
        except FileNotFoundError:
            return
        try:
            umount_project_views(project_id)
            remove_view_tree(rootfd, project_id)
        finally:
            os.close(rootfd)
        return
    if command == "project-view-harden":
        parse_named_options(argv, command, set(), set())
        harden_project_data_root(uid, gid)
        return
    if command == "project-view-gc":
        values, _flags = parse_named_options(argv, command, {"--keep"}, {"--keep"})
        keep = {validate_project_id(value) for value in values["keep"].split(",") if value}
        try:
            rootfd = open_view_root(gid, create=False)
        except FileNotFoundError:
            return
        try:
            for name in os.listdir(f"/proc/self/fd/{rootfd}"):
                if name in keep:
                    continue
                if not PROJECT_ID_RE.fullmatch(name):
                    fail(f"unexpected entry in {PROJECT_VIEW_ROOT}: {name!r}")
                umount_project_views(name)
                remove_view_tree(rootfd, name)
        finally:
            os.close(rootfd)
        return
    fail(f"invalid project view command: {command}")


def mount_idmapped_upper(project_id, upperfd, workfd, view_uid):
    """Bind the dir holding upperdir and workdir, idmapped, beneath the
    project's views; return (staging fd, upper name, work name).

    Overlay needs upperdir and workdir on one mount, so both must be direct
    children of the same directory.
    """
    upper_parent = os.stat("..", dir_fd=upperfd)
    work_parent = os.stat("..", dir_fd=workfd)
    if (upper_parent.st_dev, upper_parent.st_ino) != (work_parent.st_dev, work_parent.st_ino):
        fail("overlay upperdir and workdir must share a parent directory")
    upper_name = os.path.basename(os.readlink(f"/proc/self/fd/{upperfd}"))
    work_name = os.path.basename(os.readlink(f"/proc/self/fd/{workfd}"))
    uid, gid = runtime_ids()
    target = f"{PROJECT_VIEW_ROOT}/{project_id}/{PROJECT_VIEW_ROOTFS_UPPER}"
    if target in view_mountpoints():
        fail(f"idmapped overlay upper is already mounted: {target}")
    parentfd = os.open(f"/proc/self/fd/{upperfd}/..", O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    rootfd = projectfd = stagingfd = None
    try:
        if (os.fstat(parentfd).st_dev, os.fstat(parentfd).st_ino) != (upper_parent.st_dev, upper_parent.st_ino):
            fail("overlay upper parent changed while mounting")
        rootfd = open_view_root(gid)
        projectfd = ensure_view_dir(rootfd, project_id, gid)
        stagingfd = ensure_view_dir(projectfd, PROJECT_VIEW_ROOTFS_UPPER, gid, mode=0o700)
        subprocess.run(
            [
                "/bin/mount",
                "--bind",
                "-o",
                f"X-mount.idmap={project_view_idmap(uid, gid, view_uid)}",
                f"/proc/self/fd/{parentfd}",
                f"/proc/self/fd/{stagingfd}",
            ],
            pass_fds=(parentfd, stagingfd),
            check=True,
            stdin=subprocess.DEVNULL,
        )
        # Mounted: from here on, any failure takes the staged upper down again.
        try:
            make_view_private(projectfd, PROJECT_VIEW_ROOTFS_UPPER)
            verify_view(projectfd, PROJECT_VIEW_ROOTFS_UPPER, parentfd, uid, gid, view_uid)
            mounted = openat2(projectfd, PROJECT_VIEW_ROOTFS_UPPER, O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        except BaseException:
            umount_view_target(target)
            raise
        return mounted, upper_name, work_name
    finally:
        for fd in (stagingfd, projectfd, rootfd, parentfd):
            if fd is not None:
                os.close(fd)


def runtime_user_ids(user=RUNTIME_USER):
    try:
        entry = pwd.getpwnam(user)
    except KeyError:
        fail(f"runtime user is unknown: {user!r}")
    if entry.pw_uid == 0 or entry.pw_gid == 0:
        fail("runtime user must not be root")
    return entry.pw_uid, entry.pw_gid


def subordinate_ranges(path, user, uid):
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return []
    ranges = []
    for line in lines:
        parts = line.strip().split(":")
        if len(parts) != 3 or parts[0] not in (user, str(uid)):
            continue
        if all(re.fullmatch(r"[0-9]{1,10}", part) for part in parts[1:]):
            ranges.append((int(parts[1]), int(parts[2])))
    return ranges


def owner_policy(user=RUNTIME_USER, subid_files=SUBID_FILES):
    """Ids that generic chown may assign: the runtime user, its subordinate
    ranges (container root and project ranges) and the R1 project ids."""
    uid, gid = runtime_user_ids(user)
    project = (PROJECT_RUNTIME_ID_START, PROJECT_RUNTIME_ID_COUNT)
    return {
        "uid": [(uid, 1), project, *subordinate_ranges(subid_files[0], user, uid)],
        "gid": [(gid, 1), project, *subordinate_ranges(subid_files[1], user, uid)],
    }


def parse_owner_id(value, name, ranges):
    if not re.fullmatch(r"[0-9]{1,10}", value):
        fail(f"{name} must be a non-negative integer")
    result = int(value)
    if result == 0 or not any(start <= result < start + count for start, count in ranges):
        fail(f"{name} {result} is not an allowed owner")
    return result


def parse_mode(value, root, sticky_roots=STICKY_ROOTS):
    if not re.fullmatch(r"[0-7]{3,4}", value):
        fail(f"mode must be 3 or 4 octal digits: {value!r}")
    mode = int(value, 8)
    if mode & 0o6000:
        fail(f"setuid and setgid modes are not allowed: {value!r}")
    if mode & 0o1000 and root not in sticky_roots:
        fail(f"the sticky bit is only allowed beneath scratch: {value!r}")
    return mode


def check_generic_path(root, path, command, generic_roots):
    if root not in generic_roots:
        fail(f"root is not allowed: {root!r}")
    only = GENERIC_ONLY_PATHS.get(root)
    if only is not None and (path not in only[0] or command not in only[1]):
        fail(f"{command} of this path is not allowed beneath {root}: {path!r}")
    if path == "." and root in GENERIC_FIXED_ROOTS:
        fail(f"{command} of {root} itself is not allowed")
    for protected in GENERIC_PROTECTED_PATHS.get(root, ()):
        if path == protected or path.startswith(protected + "/"):
            fail(f"path is protected: {path!r}")
        if command in TREE_COMMANDS and (path == "." or protected.startswith(path + "/")):
            fail(f"path contains a protected path: {path!r}")


def open_single_link(rootfd, path):
    # A second hard link would let a path outside a protected subtree reach
    # an inode inside it.
    fd = open_existing(rootfd, path)
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) and info.st_nlink != 1:
        os.close(fd)
        fail(f"path has more than one hard link: {path!r}")
    return fd


def btrfs_ioc(direction, nr, size):
    return (direction << 30) | (size << 16) | (0x94 << 8) | nr


# btrfs takes only the command shapes callers use.  Every path operand is
# pinned beneath BTRFS_ROOTS without following symlinks and must be on btrfs.
# Subvolume create, snapshot and delete and the ro property are ioctls on the
# pinned descriptors (btrfs-progs re-resolves some of these paths by name);
# the remaining shapes run btrfs-progs on /proc/self/fd/N.
BTRFS_ROOTS = ("/mnt/cocalc", "/mnt/cocalc-scratch")
BTRFS_SUPER_MAGIC = 0x9123683E
BTRFS_FIRST_FREE_OBJECTID = 256
BTRFS_SUBVOL_RDONLY = 1 << 1
BTRFS_NAME_MAX = 255
BTRFS_IOC_SUBVOL_CREATE = btrfs_ioc(1, 14, 4096)
BTRFS_IOC_SNAP_DESTROY = btrfs_ioc(1, 15, 4096)
BTRFS_IOC_SNAP_CREATE_V2 = btrfs_ioc(1, 23, 4096)
BTRFS_IOC_SUBVOL_GETFLAGS = btrfs_ioc(2, 25, 8)
BTRFS_IOC_SUBVOL_SETFLAGS = btrfs_ioc(1, 26, 8)
BTRFS_EXECUTABLE = "/usr/bin/btrfs"
MKFS_IMAGE_ROOT = "/var/lib/cocalc"
MKFS_IMAGES = {"btrfs.img", "cocalc.img"}


def is_qgroup_id(value):
    # Only a project's quota group, never a subvolume's own (level 0).
    return re.fullmatch(r"1/[0-9]{1,15}", value) is not None


def parse_btrfs(argv):
    """Return (action, operands) for an allowed btrfs command line.  Operands
    are literal strings or (kind, path): "dir" an existing directory, "new" a
    name to create, "dest" a snapshot destination, "old" a name to delete."""

    def dirs(*paths):
        return [("dir", path) for path in paths]

    match argv:
        case ["subvolume", "create", path]:
            return "create", [("new", path)]
        case ["subvolume", "snapshot", "-r", source, dest]:
            return "snapshot-ro", [("dir", source), ("dest", dest)]
        case ["subvolume", "snapshot", source, dest]:
            return "snapshot", [("dir", source), ("dest", dest)]
        case ["subvolume", "delete", path]:
            return "delete", [("old", path)]
        case ["property", "get", "-ts", path, "ro"]:
            return "get-ro", dirs(path)
        case ["property", "set", "-ts", path, "ro", ("true" | "false") as value]:
            return "set-ro", [*dirs(path), value]
        case ["subvolume", "show", path] | ["subvolume", "list", path]:
            return "exec", [*argv[:2], *dirs(path)]
        case ["subvolume", "list", ("-o" | "-u") as flag, path]:
            return "exec", ["subvolume", "list", flag, *dirs(path)]
        case ["filesystem", ("show" | "sync") as sub, path]:
            return "exec", ["filesystem", sub, *dirs(path)]
        case ["filesystem", "usage", "-b", path] | ["filesystem", "du", "-s", path]:
            return "exec", [*argv[:3], *dirs(path)]
        case ["qgroup", "show", *flags, path] if len(flags) <= 3 and all(
            re.fullmatch(r"-[pcreFf]{1,6}|--raw|--sync", flag) for flag in flags
        ):
            return "exec", ["qgroup", "show", *flags, *dirs(path)]
        case ["qgroup", ("create" | "destroy") as sub, group, path] if is_qgroup_id(group):
            return "exec", ["qgroup", sub, group, *dirs(path)]
        case ["qgroup", "assign", "--no-rescan", source, group, path] if is_qgroup_id(group):
            return "exec", ["qgroup", "assign", "--no-rescan", *dirs(source), group, *dirs(path)]
        case ["qgroup", "limit", size, target, path] if re.fullmatch(
            r"[0-9]{1,20}[KMGTPEkmgtpe]?|none", size
        ):
            target_operand = target if is_qgroup_id(target) else ("dir", target)
            return "exec", ["qgroup", "limit", size, target_operand, *dirs(path)]
        case ["quota", "enable", "--simple", path] | ["quota", "disable", path]:
            return "exec", [*argv[:-1], *dirs(path)]
    fail(f"btrfs command is not allowed: {' '.join(argv[:3])!r}")


def btrfs_root_and_rel(path, roots):
    if not path.startswith("/"):
        fail(f"btrfs path must be absolute: {path!r}")
    for root in roots:
        if path == root:
            return root, "."
        if path.startswith(root + "/"):
            rel = path[len(root) + 1 :]
            validate_relative(rel)
            return root, rel
    fail(f"btrfs path is not allowed: {path!r}")


def require_btrfs(fd, path):
    buf = ctypes.create_string_buffer(512)
    if LIBC.fstatfs(fd, buf) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), path)
    if ctypes.c_long.from_buffer(buf).value & 0xFFFFFFFF != BTRFS_SUPER_MAGIC:
        fail(f"Not a Btrfs filesystem: {path!r}")


def open_btrfs_directory(path, roots):
    root, rel = btrfs_root_and_rel(path, roots)
    rootfd = open_root(root, set(roots))
    try:
        fd = openat2(rootfd, rel, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK | os.O_CLOEXEC)
    finally:
        os.close(rootfd)
    try:
        require_btrfs(fd, path)
    except BaseException:
        os.close(fd)
        raise
    return fd


def open_btrfs_parent(path, roots):
    root, rel = btrfs_root_and_rel(path, roots)
    if rel == ".":
        fail(f"btrfs path needs a parent beneath {root}: {path!r}")
    parent, _, name = rel.rpartition("/")
    if len(os.fsencode(name)) > BTRFS_NAME_MAX:
        fail(f"btrfs name is too long: {path!r}")
    return open_btrfs_directory(root if not parent else f"{root}/{parent}", roots), name


def btrfs_vol_args(name, fd=0, flags=None):
    # struct btrfs_ioctl_vol_args (fd, name[4088]) or, with flags,
    # btrfs_ioctl_vol_args_v2 (fd, transid, flags, unused[4], name[4040]).
    args = bytearray(4096)
    encoded = os.fsencode(name)
    if flags is None:
        struct.pack_into("q", args, 0, fd)
        args[8 : 8 + len(encoded)] = encoded
    else:
        struct.pack_into("qQQ", args, 0, fd, 0, flags)
        args[56 : 56 + len(encoded)] = encoded
    return args


def require_subvolume(info, path):
    if not stat.S_ISDIR(info.st_mode) or info.st_ino != BTRFS_FIRST_FREE_OBJECTID:
        fail(f"Not a Btrfs subvolume: {path!r}")


def run_btrfs(argv, roots=BTRFS_ROOTS, executable=BTRFS_EXECUTABLE):
    action, operands = parse_btrfs(argv)
    fds = []

    def pin(path):
        fd = open_btrfs_directory(path, roots)
        fds.append(fd)
        return fd

    def pin_parent(path):
        fd, name = open_btrfs_parent(path, roots)
        fds.append(fd)
        return fd, name

    try:
        if action == "create":
            path = operands[0][1]
            parentfd, name = pin_parent(path)
            fcntl.ioctl(parentfd, BTRFS_IOC_SUBVOL_CREATE, btrfs_vol_args(name))
            print(f"Create subvolume '{path}'")
        elif action in ("snapshot", "snapshot-ro"):
            source, dest = operands[0][1], operands[1][1]
            sourcefd = pin(source)
            require_subvolume(os.fstat(sourcefd), source)
            parentfd, name = pin_parent(dest)
            try:
                info = os.stat(name, dir_fd=parentfd, follow_symlinks=False)
            except FileNotFoundError:
                info = None
            if info is not None:
                if not stat.S_ISDIR(info.st_mode):
                    fail(f"snapshot destination exists: {dest!r}")
                # As btrfs-progs: an existing directory receives the snapshot
                # under the source's name.
                parentfd = openat2(parentfd, name, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK | os.O_CLOEXEC)
                fds.append(parentfd)
                name = source.rstrip("/").rpartition("/")[2]
            flags = BTRFS_SUBVOL_RDONLY if action == "snapshot-ro" else 0
            fcntl.ioctl(parentfd, BTRFS_IOC_SNAP_CREATE_V2, btrfs_vol_args(name, sourcefd, flags))
            kind = "a readonly snapshot" if flags else "a snapshot"
            print(f"Create {kind} of '{source}' in '{dest}'")
        elif action == "delete":
            path = operands[0][1]
            parentfd, name = pin_parent(path)
            require_subvolume(os.stat(name, dir_fd=parentfd, follow_symlinks=False), path)
            # The kernel looks the name up in the pinned parent; a symlink
            # there is not a subvolume.
            fcntl.ioctl(parentfd, BTRFS_IOC_SNAP_DESTROY, btrfs_vol_args(name))
            print(f"Delete subvolume (no-commit): '{path}'")
        elif action in ("get-ro", "set-ro"):
            path = operands[0][1]
            fd = pin(path)
            require_subvolume(os.fstat(fd), path)
            buf = bytearray(8)
            fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, buf)
            flags = struct.unpack("Q", buf)[0]
            if action == "get-ro":
                print(f"ro={'true' if flags & BTRFS_SUBVOL_RDONLY else 'false'}")
            else:
                if operands[1] == "true":
                    flags |= BTRFS_SUBVOL_RDONLY
                else:
                    flags &= ~BTRFS_SUBVOL_RDONLY
                fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_SETFLAGS, bytearray(struct.pack("Q", flags)))
        else:
            args = [executable]
            for operand in operands:
                args.append(operand if isinstance(operand, str) else f"/proc/self/fd/{pin(operand[1])}")
            sys.stdout.flush()
            return subprocess.run(args, pass_fds=tuple(fds), stdin=subprocess.DEVNULL).returncode
        sys.stdout.flush()
        return 0
    finally:
        for fd in fds:
            os.close(fd)


def run_mkfs_btrfs(argv, image_root=MKFS_IMAGE_ROOT, owner_uid=0, executable=None):
    """mkfs.btrfs only on a new image: a root-owned regular file with one link
    and no allocated blocks (as truncate creates it), opened without
    following symlinks.  mkfs.btrfs itself refuses an existing filesystem
    without -f, which is never passed."""
    values, _flags = parse_named_options(argv, "mkfs-btrfs", {"--root", "--path"}, {"--root", "--path"})
    if values["root"] != image_root or values["path"] not in MKFS_IMAGES:
        fail(f"mkfs.btrfs is only allowed on {image_root}/{{{','.join(sorted(MKFS_IMAGES))}}}")
    rootfd = open_root(image_root, {image_root})
    try:
        fd = openat2(rootfd, values["path"], os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC)
    finally:
        os.close(rootfd)
    try:
        # Two concurrent calls must not both see a fresh image.
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("mkfs.btrfs is already running on this image")
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != owner_uid
            or info.st_nlink != 1
            or info.st_blocks != 0
            or info.st_size == 0
        ):
            fail("mkfs.btrfs needs a new, empty image file")
        if executable is None:
            executable = "/usr/sbin/mkfs.btrfs" if os.path.exists("/usr/sbin/mkfs.btrfs") else "/sbin/mkfs.btrfs"
        sys.stdout.flush()
        return subprocess.run([executable, f"/proc/self/fd/{fd}"], pass_fds=(fd,), stdin=subprocess.DEVNULL).returncode
    finally:
        os.close(fd)


# Read-only tree tools the wrapper runs as root.  The helper pins the tree
# without following symlinks and re-enters the wrapper's internal verb with
# /proc/self/fd/N; that verb refuses to run under sudo.
PIN_EXEC_VERBS = {"du-bytes", "rootfs-manifest", "tar-sha256-tree"}
STORAGE_WRAPPER = "/usr/local/sbin/cocalc-runtime-storage"


def run_pin_exec(argv, allowed_roots=ALLOWED_ROOTS, wrapper=STORAGE_WRAPPER):
    values, _flags = parse_named_options(
        argv, "pin-exec", {"--root", "--path", "--verb"}, {"--root", "--path", "--verb"}
    )
    if values["verb"] not in PIN_EXEC_VERBS:
        fail(f"pin-exec verb is not allowed: {values['verb']!r}")
    validate_relative(values["path"], allow_root=True)
    rootfd = open_root(values["root"], set(allowed_roots) - SECRET_ROOTS)
    try:
        fd = openat2(rootfd, values["path"], O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    finally:
        os.close(rootfd)
    try:
        env = {key: value for key, value in os.environ.items() if not key.startswith("SUDO_")}
        sys.stdout.flush()
        return subprocess.run(
            [wrapper, f"_{values['verb']}-pinned", f"/proc/self/fd/{fd}"],
            pass_fds=(fd,),
            env=env,
            stdin=subprocess.DEVNULL,
        ).returncode
    finally:
        os.close(fd)


def run(argv, allowed_roots=ALLOWED_ROOTS, rustic_candidates=None, owners=None, confined=None):
    if argv and argv[0] == "scan-oversized-files":
        return run_scan_oversized_files(argv, allowed_roots)
    if argv and argv[0] == "scan-changed-since":
        return run_scan_changed_since(argv, allowed_roots)
    if argv and argv[0] in RUSTIC_COMMANDS:
        return run_rustic(argv, allowed_roots, rustic_candidates)
    if argv and argv[0] in PROJECT_VIEW_COMMANDS:
        return run_project_view(argv, allowed_roots)
    if argv and argv[0] in ANCHORED_COMMANDS:
        if argv[0] == "normalize-rootfs":
            return run_normalize_rootfs(argv, allowed_roots)
        return run_overlay(argv, allowed_roots)
    command, root, path, values = parse(argv)
    generic_roots = set(allowed_roots) - SECRET_ROOTS
    check_generic_path(root, path, command, generic_roots)
    if command == "rename":
        check_generic_path(root, values["dest"], command, generic_roots)
    elif command in ("copy-tree-preserve", "copy-tree-reflink"):
        check_generic_path(values["dest-root"], values["dest"], command, generic_roots)
    if command in ("chmod", "mkdir"):
        mode = parse_mode(values["mode"], root)
    elif command == "chown":
        owners = owners or owner_policy()
        uid = parse_owner_id(values["uid"], "uid", owners["uid"])
        gid = parse_owner_id(values["gid"], "gid", owners["gid"])
    rootfd = open_root(root, generic_roots)
    try:
        if command == "mkdir":
            mkdir_beneath(rootfd, path, values["recursive"], mode)
        elif command == "rename":
            sourcefd, source = open_parent(rootfd, path)
            destfd, dest = open_parent(rootfd, values["dest"])
            try:
                os.rename(source, dest, src_dir_fd=sourcefd, dst_dir_fd=destfd)
            finally:
                os.close(sourcefd)
                os.close(destfd)
        elif command in ("rm", "rmdir"):
            parentfd, name = open_parent(rootfd, path)
            try:
                if command == "rmdir" and not values["recursive"]:
                    os.rmdir(name, dir_fd=parentfd)
                else:
                    remove_entry(parentfd, name, values["recursive"], values["force"])
            finally:
                os.close(parentfd)
        elif command == "chmod":
            fd = open_single_link(rootfd, path)
            try:
                os.fchmod(fd, mode)
            finally:
                os.close(fd)
        elif command == "chown":
            fd = open_single_link(rootfd, path)
            try:
                os.fchown(fd, uid, gid)
            finally:
                os.close(fd)
        elif command in ("copy-tree-preserve", "copy-tree-reflink"):
            dest_rootfd = open_root(values["dest-root"], generic_roots)
            try:
                created = False
                if values["dest"] != ".":
                    try:
                        os.stat(values["dest"], dir_fd=dest_rootfd, follow_symlinks=False)
                    except FileNotFoundError:
                        created = True
                    mkdir_beneath(dest_rootfd, values["dest"], True, 0o755)
                sourcefd = openat2(
                    rootfd,
                    path,
                    O_PATH | os.O_DIRECTORY | os.O_CLOEXEC,
                )
                destfd = openat2(
                    dest_rootfd,
                    values["dest"],
                    O_PATH | os.O_DIRECTORY | os.O_CLOEXEC,
                )
                try:
                    source = f"/proc/self/fd/{sourcefd}"
                    dest = f"/proc/self/fd/{destfd}"
                    if command == "copy-tree-preserve":
                        # Owners, modes and namespaced file capabilities are
                        # kept, confined (see run_confined); a tree of the
                        # runtime user's cannot become root's.
                        uid, gid = runtime_user_ids()
                        if created:
                            # destfd is O_PATH: chown through its magic link.
                            os.chown(dest, uid, gid)
                        status = (confined or run_confined)(
                            [*CONFINED_RSYNC, "--", "/src/", "/dest/"],
                            [(sourcefd, "/src", False), (destfd, "/dest", True)],
                            deadline=time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS,
                            setfcap=True,
                        )
                        if status != 0:
                            raise subprocess.CalledProcessError(status, CONFINED_RSYNC[:1])
                        return
                    # copy-tree-reflink: confined as well (see CONFINED_CP).
                    uid, gid = runtime_user_ids()
                    if created:
                        os.chown(dest, uid, gid)
                    status = (confined or run_confined)(
                        [*CONFINED_CP, "--", "/src/.", "/dest/"],
                        [(sourcefd, "/src", False), (destfd, "/dest", True)],
                        deadline=time.monotonic() + RUSTIC_MAX_RUNTIME_SECONDS,
                        setfcap=True,
                    )
                    if status != 0:
                        raise subprocess.CalledProcessError(status, CONFINED_CP[:1])
                finally:
                    os.close(sourcefd)
                    os.close(destfd)
            finally:
                os.close(dest_rootfd)
        elif command == "truncate":
            flags = os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK | os.O_CLOEXEC
            if root in CREATE_ONLY_ROOTS:
                flags |= os.O_EXCL
            fd = openat2(rootfd, path, flags, 0o600)
            try:
                os.ftruncate(fd, parse_uint(values["length"], "length"))
            finally:
                os.close(fd)
        elif command == "chattr-cow":
            fd = open_existing(rootfd, path)
            try:
                subprocess.run(
                    ["/usr/bin/chattr", "+C", f"/proc/self/fd/{fd}"],
                    pass_fds=(fd,),
                    check=True,
                    stdin=subprocess.DEVNULL,
                )
            finally:
                os.close(fd)
    finally:
        os.close(rootfd)


def main(argv=None, allowed_roots=ALLOWED_ROOTS):
    if os.geteuid() != 0:
        # The capability walker runs confined as the runtime user; nothing
        # else runs without root.
        walker = sys.argv[1:] if argv is None else argv
        if walker and walker[0] == IMAGE_CAPS_WALK:
            try:
                return run_image_caps_walk_entry(walker)
            except (OSError, ValueError) as err:
                print(f"SECURITY_DENY code=image-caps-walk-failed detail={err}", file=sys.stderr)
                return 2
        print("cocalc runtime storage path helper must run as root", file=sys.stderr)
        return 1
    # sudo relays these; turning them into exceptions lets supervised
    # children be stopped instead of orphaned.
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, raise_on_signal)
    argv = sys.argv[1:] if argv is None else argv
    try:
        # These two pass the tool's own exit status through.
        if argv and argv[0] == "btrfs":
            return run_btrfs(argv[1:])
        if argv and argv[0] == "mkfs-btrfs":
            return run_mkfs_btrfs(argv)
        if argv and argv[0] == "pin-exec":
            return run_pin_exec(argv, allowed_roots)
        if argv and argv[0] == "image-caps-preflight":
            return run_image_caps_preflight(argv)
        if argv and argv[0] == "migrate-image-caps":
            return run_migrate_image_caps(argv)
        if argv and argv[0] == "_confined-exec":
            return run_confined_exec(argv)
        run(argv, allowed_roots)
        return 0
    except NormalizeRefused as err:
        print(err, file=sys.stderr)
        return 2
    except NormalizePreflightFailed as err:
        print(err, file=sys.stderr)
        return err.status
    except (OSError, ValueError, subprocess.CalledProcessError) as err:
        print(f"SECURITY_DENY code=path-helper-failed detail={err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
'''


LEGACY_MANAGED_PROJECT_IO_OVERRIDE = {
    "version": 1,
    "mode": "enforce",
    "mountpoint": "/mnt/cocalc",
    "profile": "prod-gcp-pd-balanced-dynamic-v1",
    "capacitySource": "gcp-pd-balanced-size-formula-2026-07-24",
    "capacity": {"mode": "gcp-pd-balanced"},
    "adaptive": {
        "enabled": False,
        "sampleMs": 5000,
        "enterSamples": 6,
        "recoverSamples": 24,
    },
    "ioCost": {"mode": "disabled"},
}


def retire_legacy_managed_project_io_override(override_path: Path) -> None:
    if not override_path.exists():
        return
    try:
        override = json.loads(override_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return
    if override != LEGACY_MANAGED_PROJECT_IO_OVERRIDE:
        return
    retired_path = override_path.with_name(
        f"{override_path.name}.retired-gcp-pd-balanced-size-formula-2026-07-24"
    )
    if retired_path.exists():
        retired_path.unlink()
    override_path.replace(retired_path)
    os.chown(retired_path, 0, 0)
    retired_path.chmod(0o600)


def write_project_io_configuration(
    cfg: BootstrapConfig | PrivilegedWrapperConfig,
    *,
    policy_path: Path = Path("/etc/cocalc/project-io-policy.json"),
    override_path: Path = Path("/etc/cocalc/project-io-policy.override.json"),
    capacity_path: Path = Path("/etc/cocalc/project-io-capacity.json"),
) -> None:
    retire_legacy_managed_project_io_override(override_path)
    text_write_atomic(
        policy_path,
        json.dumps(cfg.project_io_policy, indent=2, sort_keys=True) + "\n",
        default_mode=0o644,
    )
    os.chown(policy_path, 0, 0)
    policy_path.chmod(0o644)
    if override_path.exists():
        os.chown(override_path, 0, 0)
        override_path.chmod(0o600)
    text_write_atomic(
        capacity_path,
        json.dumps(cfg.project_io_capacity, indent=2, sort_keys=True) + "\n",
        default_mode=0o644,
    )
    os.chown(capacity_path, 0, 0)
    capacity_path.chmod(0o644)


def install_privileged_wrappers(
    cfg: BootstrapConfig | PrivilegedWrapperConfig,
) -> None:
    storage_wrapper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-runtime-storage must run as root" >&2
  exit 1
fi
if [ "$#" -lt 1 ]; then
  echo "usage: cocalc-runtime-storage <command> [args...]" >&2
  exit 2
fi
cmd="$1"
shift
cd /
BEES_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-bees"
BEES_CGROUP_MAX_WORKERS="4"
BEES_CGROUP_CPU_PERIOD="100000"
BEES_CGROUP_CPU_WEIGHT="1"
BEES_CGROUP_IO_WEIGHT="1"
BEES_CGROUP_IO_READ_BPS="$((64 * 1024 * 1024))"
BEES_CGROUP_IO_WRITE_BPS="$((16 * 1024 * 1024))"
BEES_CGROUP_MEMORY_HIGH_MAX="$((4 * 1024 * 1024 * 1024))"
BEES_CGROUP_MEMORY_MAX_MAX="$((8 * 1024 * 1024 * 1024))"
BEES_CGROUP_MEMORY_HIGH_MIN="$((1 * 1024 * 1024 * 1024))"
BEES_CGROUP_MEMORY_MAX_MIN="$((2 * 1024 * 1024 * 1024))"
BEES_CGROUP_PIDS_MAX="64"
MAINTENANCE_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-maintenance"
MAINTENANCE_CGROUP_CPU_MAX="200000 100000"
MAINTENANCE_CGROUP_CPU_WEIGHT="10"
MAINTENANCE_CGROUP_IO_WEIGHT="10"
MAINTENANCE_CGROUP_MEMORY_HIGH="$((4 * 1024 * 1024 * 1024))"
MAINTENANCE_CGROUP_MEMORY_MAX="$((8 * 1024 * 1024 * 1024))"
MAINTENANCE_CGROUP_PIDS_MAX="256"
HOST_SERVICE_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-host-services"
HOST_SERVICE_CGROUP_CPU_WEIGHT="10000"
HOST_SERVICE_CGROUP_IO_WEIGHT="10000"
BACKUP_BROWSER_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-backup-browsers"
BACKUP_BROWSER_POOL_CPU_MAX="200000 100000"
BACKUP_BROWSER_POOL_MEMORY_HIGH="$((3 * 1024 * 1024 * 1024))"
BACKUP_BROWSER_POOL_MEMORY_MAX="$((4 * 1024 * 1024 * 1024))"
BACKUP_BROWSER_POOL_PIDS_MAX="512"
BACKUP_BROWSER_CGROUP_CPU_MAX="200000 100000"
BACKUP_BROWSER_CGROUP_CPU_WEIGHT="100"
BACKUP_BROWSER_CGROUP_IO_WEIGHT="100"
BACKUP_BROWSER_CGROUP_MEMORY_HIGH="$((1280 * 1024 * 1024))"
BACKUP_BROWSER_CGROUP_MEMORY_MAX="$((2 * 1024 * 1024 * 1024))"
BACKUP_BROWSER_CGROUP_PIDS_MAX="128"
PROJECT_STARTUP_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-project-startup"
PROJECT_STARTUP_CREATE_CGROUP_DEFAULT="${PROJECT_STARTUP_CGROUP_DEFAULT}/create"
PROJECT_STARTUP_CGROUP_CPU_MAX="200000 100000"
PROJECT_STARTUP_CGROUP_CPU_WEIGHT="10000"
PROJECT_STARTUP_CGROUP_IO_WEIGHT="10000"
# Memory charged while a process is in a child cgroup stays charged to this
# hierarchy after the process moves and the child is removed. An aggregate
# limit therefore grows with every project start and eventually throttles
# Podman while it holds global runtime locks. Bound each startup leaf instead.
PROJECT_STARTUP_CGROUP_MEMORY_HIGH="max"
PROJECT_STARTUP_CGROUP_MEMORY_MAX="max"
PROJECT_STARTUP_CREATE_CGROUP_MEMORY_HIGH="$((4 * 1024 * 1024 * 1024))"
PROJECT_STARTUP_CREATE_CGROUP_MEMORY_MAX="$((8 * 1024 * 1024 * 1024))"
PROJECT_STARTUP_CGROUP_PIDS_MAX="4096"
PROJECT_POOL_CGROUP_DEFAULT="__PROJECT_POOL_CGROUP__"
PROJECT_IO_POLICY_DEFAULT="/etc/cocalc/project-io-policy.json"
PROJECT_IO_POLICY_OVERRIDE_DEFAULT="/etc/cocalc/project-io-policy.override.json"
PROJECT_IO_CAPACITY_DEFAULT="/etc/cocalc/project-io-capacity.json"
PROJECT_IO_POLICY_HELPER="/usr/local/libexec/cocalc-project-io-policy"
# This state is needed when cgroups are reconstructed at boot, before each
# project has necessarily restarted and reported its authoritative class.
PROJECT_IO_CLASS_STATE_DIR="/var/lib/cocalc/project-io-classes"
PROJECT_IO_CLASS_STATE_RETENTION_DAYS="90"
PROJECT_STORAGE_WORKER_MEMORY_MAX="$((2 * 1024 * 1024 * 1024))"
PROJECT_STORAGE_WORKER_MEMORY_HIGH="$((1 * 1024 * 1024 * 1024))"
PROJECT_PROCESS_OOM_SCORE_ADJ="500"
RUNTIME_USER="__RUNTIME_USER__"
CONTAINER_RUNTIME_CURRENT="/opt/cocalc/container-runtime/current"
CONTAINER_RUNTIME_REQUIRED="__CONTAINER_RUNTIME_REQUIRED__"
PROJECT_LEAF_POOL_HEADROOM_BYTES="$((2 * 1024 * 1024 * 1024))"
MIN_PROJECT_LEAF_MEMORY_MAX_BYTES="$((512 * 1024 * 1024))"
PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB="__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB__"
PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB="__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB__"
MIN_PROJECT_POOL_MEMORY_MB="__MIN_PROJECT_POOL_MEMORY_MB__"
PROJECT_PASTA_NOFILE_LIMIT="4096"
PROJECT_TCP_NEW_RATE="50"
PROJECT_TCP_NEW_BURST="200"
PROJECT_UDP_NEW_RATE="100"
PROJECT_UDP_NEW_BURST="400"
# Cloud providers can multiplex metadata, DNS, and NTP on these addresses.
# Block metadata HTTP(S) without breaking the DNS service projects inherit
# from the host (notably GCP's 169.254.169.254:53 resolver).
PROJECT_METADATA_IPV4="169.254.169.254"
PROJECT_METADATA_IPV6="fd20:ce::254"
PROJECT_METADATA_TCP_PORTS="{ 80, 443 }"
# Projects must not open connections to the host itself or into the private
# network: through pasta, a project's connection to its gateway address
# arrives at the host's own services (sshd, the project-host API, ...), and a
# connection to a VPC address leaves as the host. The only host-local services
# a project needs are the host resolver (pasta forwards the project's DNS to
# it), this host's conat router and the site-funded Codex proxy. DNS to a
# private address stays allowed so a host whose resolver is on its VPC keeps
# working; on GCP the project's DNS goes to the host's 127.0.0.53, so this
# could later be narrowed to the host's actual resolvers. The router and proxy
# ports are read from the daemon's env files when the rules are emitted (see
# project_host_derived_port); these bootstrap-derived values apply only when
# neither file sets them.
PROJECT_CONAT_ROUTER_PORT_DEFAULT="__PROJECT_CONAT_ROUTER_PORT__"
PROJECT_SITE_CODEX_PROXY_PORT_DEFAULT="__PROJECT_SITE_CODEX_PROXY_PORT__"
PROJECT_SITE_CODEX_PROXY_PORT_COUNT=16
PROJECT_HOST_ENV_FILE="__PROJECT_HOST_ENV_FILE__"
PROJECT_HOST_LOCAL_ENV_FILE="__PROJECT_HOST_LOCAL_ENV_FILE__"
PROJECT_PRIVATE_IPV4="{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 }"
PROJECT_PRIVATE_IPV6="fc00::/7"
PROJECT_NETWORK_NFT="/usr/sbin/nft"
PROJECT_NETWORK_TABLE="cocalc_project_network"
PROJECT_NETWORK_CHAIN="output"
PROJECT_CGROUP_LOCK_WAIT_SECONDS="5"
# Background maintenance takes the lock once per project, so it waits longer
# rather than failing the whole sweep on one busy moment.
PROJECT_IO_RECONCILE_LOCK_WAIT_SECONDS="60"
# A recovered host can legitimately hold the global cgroup lock while its
# project I/O policy is reconciled. Foreground starts should wait for that
# bounded maintenance pass instead of failing after the short mutation timeout.
PROJECT_STARTUP_CGROUP_LOCK_WAIT_SECONDS="120"
# Recursive storage operations can run concurrently and may begin while a
# recovered host is reconciling its cgroup hierarchy. Existing project cgroups
# only need a shared lock, but repair must tolerate that bounded maintenance.
PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS="120"
PROJECT_IO_RESERVATION_LOCK="/run/lock/cocalc-project-io-reservation.lock"
PROJECT_IO_NORMAL_LIMITS_SNAPSHOT="/run/cocalc-project-pool-normal-io.max"
PROJECT_IO_PRESSURE_MODE_STATE="/run/cocalc-project-pool-pressure-mode"
PROJECT_NETWORK_RECONCILE_ATTEMPTS="3"
PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS="20"
PROJECT_NETWORK_BOOT_RECONCILE_DELAY_SECONDS="2"
PRIVILEGED_RUSTIC_CACHE="/root/.cache/rustic"
PRIVILEGED_RUSTIC_CACHE_LOCK="/run/lock/cocalc-privileged-rustic-cache.lock"
PRIVILEGED_RUSTIC_CACHE_MAX_BYTES="$((4 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_CACHE_TARGET_BYTES="$((3 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_CACHE_HARD_BYTES="$((6 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_ROOT_MIN_FREE_BYTES="$((5 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_ROOT_TARGET_FREE_BYTES="$((6 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_ROOT_CRITICAL_FREE_BYTES="$((2 * 1024 * 1024 * 1024))"
PRIVILEGED_RUSTIC_CACHE_MIN_AGE_SECONDS="$((24 * 60 * 60))"
# Full-chain reads are only used by background reconciliation and can take
# over ten seconds on a busy host with hundreds of cgroup/socket rules.
# Foreground project creation uses an append-only write and does not pay this
# timeout unless it must repair a missing table.
PROJECT_NETWORK_NFT_TIMEOUT_SECONDS="30"

deny() {
  local code="$1"
  local detail="$2"
  echo "SECURITY_DENY code=${code} detail=${detail}" >&2
  exit 2
}

# Rootless Podman joins the user namespace of the process named in
# libpod/tmp/pause.pid. This runtime directory is on persistent storage, so
# after a reboot or a new container the PID can belong to an unrelated process
# of the runtime user; Podman then exits with "cannot set user namespace"
# instead of starting a new pause process. Keep pause.pid only while it names
# this runtime's live Podman pause process: same user, another user namespace,
# and _PODMAN_PAUSE=1 plus XDG_RUNTIME_DIR=<this runtime dir> in its
# environment (the runtime user has a second runtime dir for project-host).
# Podman publishes pause.pid before the new pause process has set its
# environment, so wait briefly for it before deleting. This runs as the
# runtime user, so neither the checks nor the unlink have more authority than
# the owner of the runtime tree.
STALE_PODMAN_PAUSE_PID_CHECK='
pause_pid_file="$1"
runtime_dir="$2"
[ -f "$pause_pid_file" ] || exit 0
pid="$(head -c 32 -- "$pause_pid_file" 2>/dev/null)"
case "$pid" in
  ""|*[!0-9]*) pid="" ;;
esac
pause_environment() {
  tr "\\0" "\\n" <"/proc/$pid/environ" 2>/dev/null >"$environment" || return 1
  grep -qx "_PODMAN_PAUSE=1" "$environment" &&
    grep -qxF "XDG_RUNTIME_DIR=$runtime_dir" "$environment"
}
if [ -n "$pid" ] &&
   [ "$(stat -c %u "/proc/$pid" 2>/dev/null)" = "$(id -u)" ] &&
   [ -n "$(readlink "/proc/$pid/ns/user" 2>/dev/null)" ] &&
   [ "$(readlink "/proc/$pid/ns/user" 2>/dev/null)" != "$(readlink /proc/self/ns/user)" ]; then
  environment="$(mktemp)"
  attempt=0
  while [ "$attempt" -lt 20 ]; do
    if pause_environment; then
      rm -f -- "$environment"
      exit 0
    fi
    attempt=$((attempt + 1))
    sleep 0.1
  done
  rm -f -- "$environment"
fi
rm -f -- "$pause_pid_file"
'

drop_stale_podman_pause_pid() {
  local runtime_dir="$1" podman_user="$2"
  /usr/bin/sudo -u "$podman_user" -H /usr/bin/env -i PATH=/usr/bin:/bin \\
    /bin/bash -c "$STALE_PODMAN_PAUSE_PID_CHECK" bash \\
    "${runtime_dir}/libpod/tmp/pause.pid" "$runtime_dir" || true
}

run_rootfs_podman_as_user() {
  local podman_user="$1"
  local runtime_uid runtime_dir podman_bin
  local -a runtime_env podman_prefix=()
  shift
  if [ "$podman_user" != "$RUNTIME_USER" ]; then
    deny "rootfs-podman-user-mismatch" "$podman_user"
  fi
  runtime_uid="$(id -u -- "$podman_user")"
  runtime_dir="/mnt/cocalc/data/tmp/cocalc-podman-runtime-${runtime_uid}"
  drop_stale_podman_pause_pid "$runtime_dir" "$podman_user"
  runtime_env=(
    "XDG_RUNTIME_DIR=${runtime_dir}"
    "COCALC_PODMAN_RUNTIME_DIR=${runtime_dir}"
    "CONTAINERS_CGROUP_MANAGER=cgroupfs"
  )
  if [ -x "${CONTAINER_RUNTIME_CURRENT}/bin/podman" ]; then
    podman_bin="${CONTAINER_RUNTIME_CURRENT}/bin/podman"
    runtime_env+=(
      "CONTAINERS_CONF_OVERRIDE=${CONTAINER_RUNTIME_CURRENT}/etc/containers/containers.conf"
      "PATH=${CONTAINER_RUNTIME_CURRENT}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    )
  elif [ "$CONTAINER_RUNTIME_REQUIRED" = "1" ]; then
    deny "managed-podman-missing" "${CONTAINER_RUNTIME_CURRENT}/bin/podman"
  elif [ -x /usr/bin/podman ]; then
    # Legacy bootstrap payloads without a managed runtime remain supported.
    podman_bin="/usr/bin/podman"
  else
    deny "podman-missing" "/usr/bin/podman"
  fi
  # Ubuntu grants unprivileged user namespaces to Podman via this profile.
  # The managed binary is under /opt, so enter the profile explicitly.
  if [ -x /usr/bin/aa-exec ] && \
     grep -q '^podman ' /sys/kernel/security/apparmor/profiles 2>/dev/null; then
    podman_prefix=(/usr/bin/aa-exec -p podman --)
  fi
  /usr/bin/sudo -u "$podman_user" -H /usr/bin/env \
    "${runtime_env[@]}" \
    "${podman_prefix[@]}" \
    "$podman_bin" "$@"
}

maintain_privileged_rustic_cache() {
  local cache_bytes root_free_bytes urgent cutoff entry_bytes newest entry
  if [ ! -d "$PRIVILEGED_RUSTIC_CACHE" ]; then
    return 0
  fi
  cache_bytes="$(du -s -B1 -- "$PRIVILEGED_RUSTIC_CACHE" 2>/dev/null | cut -f1)"
  root_free_bytes="$(df --output=avail -B1 / 2>/dev/null | tail -n 1 | tr -d ' ')"
  if ! echo "$cache_bytes" | grep -Eq '^[0-9]+$' || \
     ! echo "$root_free_bytes" | grep -Eq '^[0-9]+$'; then
    return 0
  fi
  if [ "$cache_bytes" -le "$PRIVILEGED_RUSTIC_CACHE_MAX_BYTES" ] && \
     [ "$root_free_bytes" -ge "$PRIVILEGED_RUSTIC_ROOT_MIN_FREE_BYTES" ]; then
    return 0
  fi

  urgent=false
  if [ "$cache_bytes" -gt "$PRIVILEGED_RUSTIC_CACHE_HARD_BYTES" ] || \
     [ "$root_free_bytes" -lt "$PRIVILEGED_RUSTIC_ROOT_CRITICAL_FREE_BYTES" ]; then
    urgent=true
  fi
  cutoff="$(($(date +%s) - PRIVILEGED_RUSTIC_CACHE_MIN_AGE_SECONDS))"
  while IFS=$'\t' read -r entry_bytes newest entry; do
    if [ "$cache_bytes" -le "$PRIVILEGED_RUSTIC_CACHE_TARGET_BYTES" ] && \
       [ "$root_free_bytes" -ge "$PRIVILEGED_RUSTIC_ROOT_TARGET_FREE_BYTES" ]; then
      break
    fi
    if ! echo "$entry_bytes" | grep -Eq '^[0-9]+$' || \
       ! echo "$newest" | grep -Eq '^[0-9]+$'; then
      continue
    fi
    case "$entry" in
      "$PRIVILEGED_RUSTIC_CACHE"/[0-9a-fA-F][0-9a-fA-F]*) ;;
      *) continue ;;
    esac
    if [ "${#entry}" -ne "$((${#PRIVILEGED_RUSTIC_CACHE} + 65))" ] || \
       ! basename "$entry" | grep -Eq '^[0-9a-fA-F]{64}$' || \
       [ ! -d "$entry" ] || [ -L "$entry" ]; then
      continue
    fi
    if [ "$urgent" = false ] && [ "$newest" -ge "$cutoff" ]; then
      continue
    fi
    # Also protect Rustic processes not yet updated to use the shared lock.
    if pgrep -x rustic >/dev/null 2>&1; then
      return 0
    fi
    if rm -rf --one-file-system -- "$entry"; then
      cache_bytes="$((cache_bytes > entry_bytes ? cache_bytes - entry_bytes : 0))"
      root_free_bytes="$((root_free_bytes + entry_bytes))"
      logger -t cocalc-runtime-storage \
        "removed stale privileged Rustic cache entry=$(basename "$entry") bytes=$entry_bytes"
    fi
  done < <(
    for entry in "$PRIVILEGED_RUSTIC_CACHE"/*; do
      [ -d "$entry" ] && [ ! -L "$entry" ] || continue
      basename "$entry" | grep -Eq '^[0-9a-fA-F]{64}$' || continue
      du -s -B1 --time --time-style=+%s -- "$entry" 2>/dev/null || true
    done | sort -t $'\t' -k2,2n
  )
}

prepare_privileged_rustic_cache() {
  exec 7>"$PRIVILEGED_RUSTIC_CACHE_LOCK"
  # An exclusive lock is available only when no cooperating Rustic operation
  # is active. If it is unavailable, join the existing shared lock below.
  if flock -n -x 7; then
    maintain_privileged_rustic_cache || true
  fi
  if ! flock -s -w 120 7; then
    deny "privileged-rustic-cache-lock-timeout" "$PRIVILEGED_RUSTIC_CACHE_LOCK"
  fi
}

acquire_project_cgroup_lock() {
  local wait="${1:-$PROJECT_CGROUP_LOCK_WAIT_SECONDS}"
  exec 9>/run/lock/cocalc-project-cgroups.lock
  if ! flock -x -w "$wait" 9; then
    deny "project-cgroup-lock-timeout" "$wait"
  fi
}

acquire_project_cgroup_shared_lock() {
  exec 9>/run/lock/cocalc-project-cgroups.lock
  if ! flock -s -w "$PROJECT_CGROUP_LOCK_WAIT_SECONDS" 9; then
    deny "project-cgroup-lock-timeout" "$PROJECT_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

acquire_project_startup_cgroup_shared_lock() {
  exec 9>/run/lock/cocalc-project-cgroups.lock
  if ! flock -s -w "$PROJECT_STARTUP_CGROUP_LOCK_WAIT_SECONDS" 9; then
    deny "project-cgroup-lock-timeout" "$PROJECT_STARTUP_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

acquire_project_storage_cgroup_lock() {
  exec 9>/run/lock/cocalc-project-cgroups.lock
  if ! flock -x -w "$PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS" 9; then
    deny "project-cgroup-lock-timeout" "$PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

acquire_project_storage_cgroup_shared_lock() {
  exec 9>/run/lock/cocalc-project-cgroups.lock
  if ! flock -s -w "$PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS" 9; then
    deny "project-cgroup-lock-timeout" "$PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

release_project_lock() {
  flock -u 9 || true
  exec 9>&-
}

acquire_project_io_reservation_lock() {
  exec 8>"$PROJECT_IO_RESERVATION_LOCK"
  if ! flock -x -w "$PROJECT_CGROUP_LOCK_WAIT_SECONDS" 8; then
    deny "project-io-reservation-lock-timeout" "$PROJECT_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

acquire_project_io_reservation_shared_lock() {
  exec 8>"$PROJECT_IO_RESERVATION_LOCK"
  if ! flock -s -w "$PROJECT_CGROUP_LOCK_WAIT_SECONDS" 8; then
    deny "project-io-reservation-lock-timeout" "$PROJECT_CGROUP_LOCK_WAIT_SECONDS"
  fi
}

release_project_io_reservation_lock() {
  flock -u 8 || true
  exec 8>&-
}

is_project_uuid() {
  echo "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
}

require_live_pid() {
  local pid="$1"
  if ! echo "$pid" | grep -Eq '^[0-9]+$' || [ "$pid" -le 1 ] || ! kill -0 "$pid" 2>/dev/null; then
    deny "project-pid-invalid" "$pid"
  fi
}

require_runtime_owned_pid() {
  local pid="$1" expected_uid="${SUDO_UID:-}" actual_uid
  require_live_pid "$pid"
  if ! echo "$expected_uid" | grep -Eq '^[0-9]+$' || [ "$expected_uid" -eq 0 ]; then
    deny "project-runtime-uid-invalid" "${expected_uid:-missing}"
  fi
  actual_uid="$(awk '/^Uid:/ {print $2}' "/proc/${pid}/status" 2>/dev/null || true)"
  if [ "$actual_uid" != "$expected_uid" ]; then
    deny "project-pid-owner-mismatch" "pid=${pid},expected=${expected_uid},actual=${actual_uid:-missing}"
  fi
}

is_trusted_conmon_executable() {
  local executable="$1" runtime_relative version owner_uid runtime_uid mode
  case "$executable" in
    /usr/bin/conmon) ;;
    /opt/cocalc/container-runtime/*/bin/conmon)
      runtime_relative="${executable#/opt/cocalc/container-runtime/}"
      version="${runtime_relative%%/*}"
      [ "$runtime_relative" = "${version}/bin/conmon" ] || return 1
      echo "$version" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' || return 1
      ;;
    *) return 1 ;;
  esac
  [ -f "$executable" ] || return 1
  owner_uid="$(stat -Lc '%u' "$executable" 2>/dev/null || true)"
  mode="$(stat -Lc '%a' "$executable" 2>/dev/null || true)"
  runtime_uid="${SUDO_UID:-0}"
  echo "$runtime_uid" | grep -Eq '^[0-9]+$' || return 1
  [ "$owner_uid" = "0" ] ||
    { [ "$runtime_uid" -gt 0 ] && [ "$owner_uid" = "$runtime_uid" ]; } ||
    return 1
  echo "$mode" | grep -Eq '^[0-7]{3,4}$' || return 1
  [ "$((8#$mode & 022))" -eq 0 ] || return 1
}

host_service_process_title() {
  local title=""
  IFS= read -r -d '' title 2>/dev/null < "/proc/$1/cmdline" || true
  printf '%s\n' "$title"
}

require_host_service_pid() {
  local pid="$1" runtime_uid actual_uid title
  require_live_pid "$pid"
  runtime_uid="$(id -u "$RUNTIME_USER")"
  actual_uid="$(awk '/^Uid:/ {print $2}' "/proc/${pid}/status" 2>/dev/null || true)"
  if [ "$actual_uid" != "$runtime_uid" ]; then
    deny "host-service-pid-owner-mismatch" "pid=${pid},expected=${runtime_uid},actual=${actual_uid:-missing}"
  fi
  title="$(host_service_process_title "$pid")"
  if ! grep -Eq '^project-host:(app|host-agent(:[0-9]+)?|conat-router|conat-persist|acp-worker|conat-router-cluster-node)$' <<< "$title"; then
    deny "host-service-process-title-invalid" "pid=${pid},title=${title:-missing}"
  fi
}

project_pool_relative_path() {
  printf '%s\n' "${PROJECT_POOL_CGROUP_DEFAULT#/sys/fs/cgroup}"
}

project_legacy_cgroup() {
  printf '%s/legacy\n' "$PROJECT_POOL_CGROUP_DEFAULT"
}

project_cgroup() {
  printf '%s/project-%s\n' "$PROJECT_POOL_CGROUP_DEFAULT" "$1"
}

project_startup_runtime_cgroup() {
  printf '%s/project-%s\n' "$PROJECT_STARTUP_CGROUP_DEFAULT" "$1"
}

project_startup_runtime_cgroup_relative_path() {
  printf '%s/project-%s\n' "${PROJECT_STARTUP_CGROUP_DEFAULT#/sys/fs/cgroup}" "$1"
}

project_cgroup_relative_path() {
  printf '%s/project-%s\n' "$(project_pool_relative_path)" "$1"
}

project_io_policy_fields() {
  local io_class="${1:-standard}"
  case "$io_class" in
    standard|member|premium) ;;
    *) io_class="standard" ;;
  esac
  "$PROJECT_IO_POLICY_HELPER" fields \
    "$PROJECT_IO_POLICY_DEFAULT" \
    "$PROJECT_IO_POLICY_OVERRIDE_DEFAULT" \
    "$io_class"
}

project_io_limit_rows() {
  local scope="$1" io_class="${2:-standard}"
  "$PROJECT_IO_POLICY_HELPER" limits \
    "$PROJECT_IO_POLICY_DEFAULT" \
    "$PROJECT_IO_POLICY_OVERRIDE_DEFAULT" \
    "$PROJECT_IO_CAPACITY_DEFAULT" \
    "$scope" \
    "$io_class"
}

project_io_policy_status() {
  "$PROJECT_IO_POLICY_HELPER" status \
    "$PROJECT_IO_POLICY_DEFAULT" \
    "$PROJECT_IO_POLICY_OVERRIDE_DEFAULT" \
    "$PROJECT_IO_CAPACITY_DEFAULT" \
    "pool" \
    "standard"
}

clear_stale_io_max() {
  local cgroup="$1" current_devices="$2" device snapshot
  [ -w "$cgroup/io.max" ] || return 0
  snapshot="$(cat "$cgroup/io.max")"
  while read -r device _rest; do
    [ -n "$device" ] || continue
    if ! grep -Fqx "$device" <<< "$current_devices"; then
      printf '%s rbps=max wbps=max riops=max wiops=max\n' "$device" > "$cgroup/io.max"
    fi
  done <<< "$snapshot"
}

apply_io_max() {
  local cgroup="$1" scope="$2" mode="$3" io_class="${4:-standard}"
  local rows="${5:-}" devices device rbps wbps riops wiops line snapshot
  if [ ! -w "$cgroup/io.max" ]; then
    [ "$mode" = "enforce" ] && deny "project-io-max-unavailable" "$cgroup"
    return 0
  fi
  if [ "$mode" != "enforce" ]; then
    # Disabling containment must not depend on storage discovery succeeding.
    # Clear every existing device cap, including devices removed from the
    # current capacity manifest.
    snapshot="$(cat "$cgroup/io.max")"
    while read -r device _rest; do
      [ -n "$device" ] || continue
      printf '%s rbps=max wbps=max riops=max wiops=max\n' "$device" > "$cgroup/io.max"
    done <<< "$snapshot"
    return 0
  fi
  if [ -z "$rows" ]; then
    if ! rows="$(project_io_limit_rows "$scope" "$io_class")"; then
      deny "project-io-device-unavailable" "$scope"
    fi
  fi
  devices="$(cut -f1 <<< "$rows")"
  [ -n "$devices" ] || {
    deny "project-io-device-unavailable" "$scope"
  }
  clear_stale_io_max "$cgroup" "$devices"
  while IFS=$'\t' read -r device rbps wbps riops wiops _rest; do
    [ -n "$device" ] || continue
    line="$device rbps=$rbps wbps=$wbps riops=$riops wiops=$wiops"
    printf '%s\n' "$line" > "$cgroup/io.max"
  done <<< "$rows"
}

verify_io_max() {
  local cgroup="$1" scope="$2" io_class="${3:-standard}"
  local rows="${4:-}" device rbps wbps riops wiops line
  [ -r "$cgroup/io.max" ] || deny "project-io-max-unavailable" "$cgroup"
  if [ -z "$rows" ]; then
    rows="$(project_io_limit_rows "$scope" "$io_class")" ||
      deny "project-io-device-unavailable" "$scope"
  fi
  [ -n "$rows" ] || deny "project-io-device-unavailable" "$scope"
  while IFS=$'\t' read -r device rbps wbps riops wiops _rest; do
    [ -n "$device" ] || continue
    line="$(awk -v device="$device" '$1 == device {print; exit}' "$cgroup/io.max")"
    for expected in "rbps=$rbps" "wbps=$wbps" "riops=$riops" "wiops=$wiops"; do
      grep -qw "$expected" <<< "$line" || deny "project-io-limit-mismatch" "cgroup=$cgroup,device=$device,expected=$expected,actual=${line:-missing}"
    done
  done <<< "$rows"
}

project_startup_runtime_active_count() {
  local cgroup count=0
  for cgroup in "${PROJECT_STARTUP_CGROUP_DEFAULT}"/project-*; do
    [ -d "$cgroup" ] || continue
    if grep -q '^populated 1$' "$cgroup/cgroup.events" 2>/dev/null ||
      [ -n "$(cat "$cgroup/cgroup.procs" 2>/dev/null || true)" ]; then
      count="$((count + 1))"
    fi
  done
  printf '%s\n' "$count"
}

current_project_pool_io_scope() {
  if project_io_pressure_protection_enabled ||
    [ "$(project_startup_runtime_active_count)" -gt 0 ]; then
    printf 'lifecycle-pool\n'
  else
    printf 'pool\n'
  fi
}

project_io_pressure_protection_enabled() {
  [ "$(cat "$PROJECT_IO_PRESSURE_MODE_STATE" 2>/dev/null || true)" = "protect" ]
}

apply_project_pool_io_policy() {
  local scope="${1:-}" fields mode rows=""
  [ -n "$scope" ] || scope="$(current_project_pool_io_scope)"
  fields="$(project_io_policy_fields standard)" || deny "project-io-policy-invalid" "pool"
  IFS=$'\t' read -r mode _rest <<< "$fields"
  if [ "$mode" = "enforce" ]; then
    rows="$(project_io_limit_rows "$scope")" ||
      deny "project-io-device-unavailable" "$scope"
  fi
  apply_io_max "$PROJECT_POOL_CGROUP_DEFAULT" "$scope" "$mode" standard "$rows"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$PROJECT_POOL_CGROUP_DEFAULT" "$scope" standard "$rows"
  fi
}

apply_project_pool_io_snapshot() {
  local snapshot="$1" line
  [ -s "$snapshot" ] || deny "project-io-normal-snapshot-missing" "$snapshot"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf '%s\n' "$line" > "${PROJECT_POOL_CGROUP_DEFAULT}/io.max"
  done < "$snapshot"
}

verify_project_pool_io_snapshot() {
  local snapshot="$1" device expected line
  [ -s "$snapshot" ] || deny "project-io-normal-snapshot-missing" "$snapshot"
  while read -r device expected; do
    [ -n "$device" ] || continue
    line="$(awk -v device="$device" '$1 == device {print; exit}' "${PROJECT_POOL_CGROUP_DEFAULT}/io.max")"
    for expected in $expected; do
      grep -qw "$expected" <<< "$line" ||
        deny "project-io-normal-snapshot-mismatch" \
          "device=${device},expected=${expected},actual=${line:-missing}"
    done
  done < "$snapshot"
}

reserve_project_startup_io_capacity() {
  local fields mode snapshot_tmp
  acquire_project_io_reservation_lock
  fields="$(project_io_policy_fields standard)" || deny "project-io-policy-invalid" "pool"
  IFS=$'\t' read -r mode _rest <<< "$fields"
  if [ "$mode" != "enforce" ]; then
    # Disabled and observational policy intentionally leave pool io.max empty.
    # There is no normal ceiling to preserve or lifecycle headroom to grant.
    release_project_io_reservation_lock
    return 0
  fi
  if project_io_pressure_protection_enabled; then
    release_project_io_reservation_lock
    return 0
  fi
  if [ -s "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT" ]; then
    release_project_io_reservation_lock
    return 0
  fi
  snapshot_tmp="${PROJECT_IO_NORMAL_LIMITS_SNAPSHOT}.$$"
  umask 077
  cat "${PROJECT_POOL_CGROUP_DEFAULT}/io.max" > "$snapshot_tmp"
  [ -s "$snapshot_tmp" ] || deny "project-io-normal-snapshot-empty" "$snapshot_tmp"
  mv -f "$snapshot_tmp" "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
  apply_project_pool_io_policy "lifecycle-pool"
  release_project_io_reservation_lock
}

release_project_startup_io_capacity() {
  acquire_project_io_reservation_lock
  if [ "$(project_startup_runtime_active_count)" -gt 0 ]; then
    release_project_io_reservation_lock
    return 0
  fi
  if project_io_pressure_protection_enabled; then
    rm -f "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
    release_project_io_reservation_lock
    return 0
  fi
  if [ -s "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT" ]; then
    apply_project_pool_io_snapshot "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
    verify_project_pool_io_snapshot "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
    rm -f "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
  else
    # Recover safely after an interrupted helper upgrade or manual cgroup edit.
    apply_project_pool_io_policy "pool"
  fi
  release_project_io_reservation_lock
}

set_project_pool_pressure_mode() {
  local mode="$1" state_tmp
  acquire_project_io_reservation_lock
  case "$mode" in
    protect)
      state_tmp="${PROJECT_IO_PRESSURE_MODE_STATE}.$$"
      umask 077
      printf 'protect\n' > "$state_tmp"
      mv -f "$state_tmp" "$PROJECT_IO_PRESSURE_MODE_STATE"
      apply_project_pool_io_policy "lifecycle-pool"
      ;;
    normal)
      rm -f "$PROJECT_IO_PRESSURE_MODE_STATE"
      if [ "$(project_startup_runtime_active_count)" -gt 0 ]; then
        apply_project_pool_io_policy "lifecycle-pool"
      else
        apply_project_pool_io_policy "pool"
        rm -f "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
      fi
      ;;
    *) deny "project-io-pressure-mode-invalid" "$mode" ;;
  esac
  release_project_io_reservation_lock
}

reconcile_project_pool_io_reservation() {
  local scope
  acquire_project_io_reservation_lock
  scope="$(current_project_pool_io_scope)"
  apply_project_pool_io_policy "$scope"
  if [ "$scope" = "pool" ]; then
    rm -f "$PROJECT_IO_NORMAL_LIMITS_SNAPSHOT"
  fi
  release_project_io_reservation_lock
}

configure_maintenance_cgroup() {
  local fields mode
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$MAINTENANCE_CGROUP_DEFAULT"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/cpu.max" ] &&
    printf '%s\n' "$MAINTENANCE_CGROUP_CPU_MAX" > "${MAINTENANCE_CGROUP_DEFAULT}/cpu.max"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/cpu.weight" ] &&
    printf '%s\n' "$MAINTENANCE_CGROUP_CPU_WEIGHT" > "${MAINTENANCE_CGROUP_DEFAULT}/cpu.weight"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/io.weight" ] &&
    printf 'default %s\n' "$MAINTENANCE_CGROUP_IO_WEIGHT" > "${MAINTENANCE_CGROUP_DEFAULT}/io.weight"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/memory.high" ] &&
    printf '%s\n' "$MAINTENANCE_CGROUP_MEMORY_HIGH" > "${MAINTENANCE_CGROUP_DEFAULT}/memory.high"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/memory.max" ] &&
    printf '%s\n' "$MAINTENANCE_CGROUP_MEMORY_MAX" > "${MAINTENANCE_CGROUP_DEFAULT}/memory.max"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/memory.swap.max" ] &&
    printf '0\n' > "${MAINTENANCE_CGROUP_DEFAULT}/memory.swap.max"
  [ -w "${MAINTENANCE_CGROUP_DEFAULT}/pids.max" ] &&
    printf '%s\n' "$MAINTENANCE_CGROUP_PIDS_MAX" > "${MAINTENANCE_CGROUP_DEFAULT}/pids.max"
  fields="$(project_io_policy_fields standard)" ||
    deny "project-io-policy-invalid" "maintenance"
  IFS=$'\t' read -r mode _rest <<< "$fields"
  apply_io_max "$MAINTENANCE_CGROUP_DEFAULT" "maintenance" "$mode"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$MAINTENANCE_CGROUP_DEFAULT" "maintenance"
  fi
}

configure_host_service_cgroup() {
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$HOST_SERVICE_CGROUP_DEFAULT"
  [ -w "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.max" ] &&
    printf 'max 100000\n' > "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.max"
  [ -w "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.weight" ] &&
    printf '%s\n' "$HOST_SERVICE_CGROUP_CPU_WEIGHT" > "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.weight"
  [ -w "${HOST_SERVICE_CGROUP_DEFAULT}/io.weight" ] &&
    printf 'default %s\n' "$HOST_SERVICE_CGROUP_IO_WEIGHT" > "${HOST_SERVICE_CGROUP_DEFAULT}/io.weight"
  [ -w "${HOST_SERVICE_CGROUP_DEFAULT}/memory.max" ] &&
    printf 'max\n' > "${HOST_SERVICE_CGROUP_DEFAULT}/memory.max"
  [ -w "${HOST_SERVICE_CGROUP_DEFAULT}/pids.max" ] &&
    printf 'max\n' > "${HOST_SERVICE_CGROUP_DEFAULT}/pids.max"
}

host_service_cgroup_ready() {
  [ -d "$HOST_SERVICE_CGROUP_DEFAULT" ] || return 1
  [ "$(cat "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.max" 2>/dev/null || true)" = "max 100000" ] || return 1
  [ "$(cat "${HOST_SERVICE_CGROUP_DEFAULT}/cpu.weight" 2>/dev/null || true)" = "$HOST_SERVICE_CGROUP_CPU_WEIGHT" ] || return 1
  if [ -e "${HOST_SERVICE_CGROUP_DEFAULT}/io.weight" ]; then
    [ "$(awk '$1 == "default" {print $2}' "${HOST_SERVICE_CGROUP_DEFAULT}/io.weight" 2>/dev/null || true)" = "$HOST_SERVICE_CGROUP_IO_WEIGHT" ] || return 1
  fi
  [ "$(cat "${HOST_SERVICE_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)" = "max" ] || return 1
  [ "$(cat "${HOST_SERVICE_CGROUP_DEFAULT}/pids.max" 2>/dev/null || true)" = "max" ] || return 1
}

attach_host_service_pid() {
  local pid="$1" actual
  require_host_service_pid "$pid"
  configure_host_service_cgroup
  printf '%s\n' "$pid" > "${HOST_SERVICE_CGROUP_DEFAULT}/cgroup.procs"
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  [ "$actual" = "${HOST_SERVICE_CGROUP_DEFAULT#/sys/fs/cgroup}" ] ||
    deny "host-service-cgroup-attachment-failed" "pid=${pid},actual=${actual:-missing}"
}

backup_browser_cgroup_for_pid() {
  local pid="$1"
  echo "$pid" | grep -Eq '^[0-9]+$' || deny "backup-browser-pid-invalid" "$pid"
  [ "$pid" -gt 1 ] || deny "backup-browser-pid-invalid" "$pid"
  printf '%s/browser-%s\n' "$BACKUP_BROWSER_CGROUP_DEFAULT" "$pid"
}

configure_backup_browser_cgroup_parent() {
  local leaf
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$BACKUP_BROWSER_CGROUP_DEFAULT"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/cpu.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_POOL_CPU_MAX" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/cpu.max"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/cpu.weight" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_CPU_WEIGHT" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/cpu.weight"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/io.weight" ] &&
    printf 'default %s\n' "$BACKUP_BROWSER_CGROUP_IO_WEIGHT" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/io.weight"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.high" ] &&
    printf '%s\n' "$BACKUP_BROWSER_POOL_MEMORY_HIGH" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.high"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_POOL_MEMORY_MAX" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.max"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.swap.max" ] &&
    printf '0\n' > "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.swap.max"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.oom.group" ] &&
    printf '1\n' > "${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.oom.group"
  [ -w "${BACKUP_BROWSER_CGROUP_DEFAULT}/pids.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_POOL_PIDS_MAX" > "${BACKUP_BROWSER_CGROUP_DEFAULT}/pids.max"
  enable_cgroup_controllers "$BACKUP_BROWSER_CGROUP_DEFAULT"
  for leaf in "${BACKUP_BROWSER_CGROUP_DEFAULT}"/browser-*; do
    [ -d "$leaf" ] || continue
    if [ -z "$(cat "${leaf}/cgroup.procs" 2>/dev/null || true)" ]; then
      rmdir "$leaf" 2>/dev/null || true
    fi
  done
}

attach_backup_browser_pid() {
  local pid="$1" leaf actual
  require_runtime_owned_pid "$pid"
  configure_backup_browser_cgroup_parent
  leaf="$(backup_browser_cgroup_for_pid "$pid")"
  mkdir -p "$leaf"
  [ -w "${leaf}/cpu.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_CPU_MAX" > "${leaf}/cpu.max"
  [ -w "${leaf}/cpu.weight" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_CPU_WEIGHT" > "${leaf}/cpu.weight"
  [ -w "${leaf}/io.weight" ] &&
    printf 'default %s\n' "$BACKUP_BROWSER_CGROUP_IO_WEIGHT" > "${leaf}/io.weight"
  [ -w "${leaf}/memory.high" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_MEMORY_HIGH" > "${leaf}/memory.high"
  [ -w "${leaf}/memory.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_MEMORY_MAX" > "${leaf}/memory.max"
  [ -w "${leaf}/memory.swap.max" ] &&
    printf '0\n' > "${leaf}/memory.swap.max"
  [ -w "${leaf}/memory.oom.group" ] &&
    printf '1\n' > "${leaf}/memory.oom.group"
  [ -w "${leaf}/pids.max" ] &&
    printf '%s\n' "$BACKUP_BROWSER_CGROUP_PIDS_MAX" > "${leaf}/pids.max"
  printf '%s\n' "$pid" > "${leaf}/cgroup.procs"
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  [ "$actual" = "${leaf#/sys/fs/cgroup}" ] ||
    deny "backup-browser-cgroup-attachment-failed" "pid=${pid},actual=${actual:-missing}"
}

remove_backup_browser_cgroup() {
  local pid="$1" leaf
  leaf="$(backup_browser_cgroup_for_pid "$pid")"
  [ -d "$leaf" ] || return 0
  [ -z "$(cat "${leaf}/cgroup.procs" 2>/dev/null || true)" ] ||
    deny "backup-browser-cgroup-not-empty" "pid=${pid}"
  rmdir "$leaf" 2>/dev/null || true
}

reconcile_host_service_pid() {
  local pid="$1"
  # Discovery is a snapshot: a managed process may exit during an upgrade.
  # Keep validation fatal for live processes and ignore only departed ones.
  if (require_host_service_pid "$pid" &&
      printf '%s\n' "$pid" > "${HOST_SERVICE_CGROUP_DEFAULT}/cgroup.procs"); then
    return 0
  fi
  kill -0 "$pid" 2>/dev/null || return 0
  deny "host-service-reconcile-failed" "pid=${pid}"
}

reconcile_host_service_cgroup() {
  local pid_file pid title runtime_uid actual_uid
  configure_host_service_cgroup
  runtime_uid="$(id -u "$RUNTIME_USER")"
  for pid_file in \
    /mnt/cocalc/data/daemon.pid \
    /mnt/cocalc/data/project-host-app.pid \
    /mnt/cocalc/data/conat-router.pid \
    /mnt/cocalc/data/conat-persist.pid \
    /mnt/cocalc/data/conat-persist-app.pid \
    /mnt/cocalc/data/host-agent.pid \
    /mnt/cocalc/data/acp-worker.pid; do
    [ -r "$pid_file" ] || continue
    pid="$(cat "$pid_file")"
    if ! echo "$pid" | grep -Eq '^[0-9]+$' || [ "$pid" -le 1 ] || ! kill -0 "$pid" 2>/dev/null; then
      continue
    fi
    actual_uid="$(awk '/^Uid:/ {print $2}' "/proc/${pid}/status" 2>/dev/null || true)"
    [ "$actual_uid" = "$runtime_uid" ] || continue
    title="$(host_service_process_title "$pid")"
    grep -Eq '^project-host:(app|host-agent(:[0-9]+)?|conat-router|conat-persist|acp-worker|conat-router-cluster-node)$' <<< "$title" || continue
    reconcile_host_service_pid "$pid"
  done
}

configure_project_startup_cgroup() {
  local fields mode pid attempt remaining
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$PROJECT_STARTUP_CGROUP_DEFAULT"
  mkdir -p "$PROJECT_STARTUP_CREATE_CGROUP_DEFAULT"
  # Helper v21 attached podman-create launchers directly to the parent. Move
  # any mixed-version processes into the compatibility leaf before enabling
  # controllers; cgroup v2 forbids internal processes in a delegated parent.
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    while IFS= read -r pid; do
      [ -n "$pid" ] || continue
      printf '%s\n' "$pid" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cgroup.procs" || true
    done < "${PROJECT_STARTUP_CGROUP_DEFAULT}/cgroup.procs"
    remaining="$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/cgroup.procs")"
    [ -z "$remaining" ] && break
    sleep 0.01
  done
  if [ -n "${remaining:-}" ]; then
    deny "project-startup-internal-processes-remain" "$remaining"
  fi
  enable_cgroup_controllers "$PROJECT_STARTUP_CGROUP_DEFAULT"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.max" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_CPU_MAX" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.max"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.weight" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_CPU_WEIGHT" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.weight"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/io.weight" ] &&
    printf 'default %s\n' "$PROJECT_STARTUP_CGROUP_IO_WEIGHT" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/io.weight"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.high" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_MEMORY_HIGH" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.high"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.max" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_MEMORY_MAX" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.max"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.swap.max" ] &&
    printf '0\n' > "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.swap.max"
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/pids.max" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_PIDS_MAX" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/pids.max"
  fields="$(project_io_policy_fields standard)" ||
    deny "project-io-policy-invalid" "startup"
  IFS=$'\t' read -r mode _rest <<< "$fields"
  apply_io_max "$PROJECT_STARTUP_CGROUP_DEFAULT" "startup" "$mode"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$PROJECT_STARTUP_CGROUP_DEFAULT" "startup"
  fi
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.max" ] &&
    printf 'max 100000\n' > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.max"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.weight" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_CPU_WEIGHT" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.weight"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/io.weight" ] &&
    printf 'default %s\n' "$PROJECT_STARTUP_CGROUP_IO_WEIGHT" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/io.weight"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.high" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CREATE_CGROUP_MEMORY_HIGH" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.high"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.max" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CREATE_CGROUP_MEMORY_MAX" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.max"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.swap.max" ] &&
    printf '0\n' > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.swap.max"
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/pids.max" ] &&
    printf '%s\n' "$PROJECT_STARTUP_CGROUP_PIDS_MAX" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/pids.max"
  apply_io_max "$PROJECT_STARTUP_CREATE_CGROUP_DEFAULT" "startup" "$mode"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$PROJECT_STARTUP_CREATE_CGROUP_DEFAULT" "startup"
  fi
}

project_startup_cgroup_ready() {
  local controller
  [ -d "$PROJECT_STARTUP_CGROUP_DEFAULT" ] || return 1
  [ -d "$PROJECT_STARTUP_CREATE_CGROUP_DEFAULT" ] || return 1
  [ -w "${PROJECT_STARTUP_CGROUP_DEFAULT}/cgroup.procs" ] || return 1
  [ -w "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cgroup.procs" ] || return 1
  [ -z "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/cgroup.procs" 2>/dev/null || true)" ] || return 1
  for controller in cpu memory pids io; do
    if [ "$controller" = io ] && ! grep -qw io /sys/fs/cgroup/cgroup.controllers; then
      continue
    fi
    grep -qw "$controller" "${PROJECT_STARTUP_CGROUP_DEFAULT}/cgroup.subtree_control" || return 1
  done
  [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.max" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_CPU_MAX" ] || return 1
  [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/cpu.weight" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_CPU_WEIGHT" ] || return 1
  if [ -e "${PROJECT_STARTUP_CGROUP_DEFAULT}/io.weight" ]; then
    [ "$(awk '$1 == "default" {print $2}' "${PROJECT_STARTUP_CGROUP_DEFAULT}/io.weight" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_IO_WEIGHT" ] || return 1
  fi
  [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.high" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_MEMORY_HIGH" ] || return 1
  [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_MEMORY_MAX" ] || return 1
  if [ -e "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.swap.max" ]; then
    [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.swap.max" 2>/dev/null || true)" = "0" ] || return 1
  fi
  [ "$(cat "${PROJECT_STARTUP_CGROUP_DEFAULT}/pids.max" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_PIDS_MAX" ] || return 1
  [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.max" 2>/dev/null || true)" = "max 100000" ] || return 1
  [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cpu.weight" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_CPU_WEIGHT" ] || return 1
  if [ -e "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/io.weight" ]; then
    [ "$(awk '$1 == "default" {print $2}' "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/io.weight" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_IO_WEIGHT" ] || return 1
  fi
  [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.high" 2>/dev/null || true)" = "$PROJECT_STARTUP_CREATE_CGROUP_MEMORY_HIGH" ] || return 1
  [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)" = "$PROJECT_STARTUP_CREATE_CGROUP_MEMORY_MAX" ] || return 1
  if [ -e "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.swap.max" ]; then
    [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.swap.max" 2>/dev/null || true)" = "0" ] || return 1
  fi
  [ "$(cat "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/pids.max" 2>/dev/null || true)" = "$PROJECT_STARTUP_CGROUP_PIDS_MAX" ] || return 1
  return 0
}

apply_existing_project_io_policy() {
  local cgroup="$1" project_id="$2" io_class="standard" fields
  local mode mountpoint _pool_rbps _pool_wbps _pool_riops _pool_wiops
  local rbps wbps riops wiops weight _class
  if [ -r "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}" ]; then
    io_class="$(cat "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}")"
    case "$io_class" in
      standard|member|premium) ;;
      *) io_class="standard" ;;
    esac
    printf '%s\n' "$io_class" > "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}"
  fi
  fields="$(project_io_policy_fields "$io_class")" || deny "project-io-policy-invalid" "$io_class"
  IFS=$'\t' read -r mode mountpoint _pool_rbps _pool_wbps _pool_riops _pool_wiops rbps wbps riops wiops weight _class _policy_version _policy_profile _capacity_source _capacity_mode <<< "$fields"
  if [ -w "$cgroup/io.weight" ]; then
    printf 'default %s\n' "$weight" > "$cgroup/io.weight"
  fi
  apply_io_max "$cgroup" "$io_class" "$mode" "$io_class"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$cgroup" "$io_class" "$io_class"
  fi
}

normalize_project_io_class_state() {
  # Runs under the host-wide cgroup lock, once per state file: there is one
  # file for every project that ever ran here, so the loop must not fork (prod
  # hosts had 2k-29k files; with three forks each, a busy 2-vCPU host took
  # five minutes and hit the 300 s reconcile timeout), and must not rewrite
  # valid files, so that a file's mtime is when its project last set it.
  local state_file project_id io_class
  local uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  local -a stale=()
  mkdir -p "$PROJECT_IO_CLASS_STATE_DIR"
  for state_file in "${PROJECT_IO_CLASS_STATE_DIR}"/*; do
    [ -f "$state_file" ] || continue
    project_id="${state_file##*/}"
    if ! [[ "$project_id" =~ $uuid_re ]]; then
      rm -f -- "$state_file"
      continue
    fi
    io_class=""
    read -r io_class < "$state_file" || true
    case "$io_class" in
      standard|member|premium) ;;
      *) printf '%s\n' "standard" > "$state_file" ;;
    esac
  done
  # Forget projects that have not set their class for a long time and have no
  # cgroup here now. A project's next start writes its class again; until then
  # its storage workers get the lowest class. Reconciling a live cgroup
  # rewrites its file, so running projects stay fresh.
  while IFS= read -r -d '' state_file; do
    project_id="${state_file##*/}"
    [ -d "${PROJECT_POOL_CGROUP_DEFAULT}/project-${project_id}" ] && continue
    [ -d "${PROJECT_STARTUP_CGROUP_DEFAULT}/project-${project_id}" ] && continue
    stale+=("$state_file")
  done < <(find "$PROJECT_IO_CLASS_STATE_DIR" -maxdepth 1 -type f \
    -mtime "+${PROJECT_IO_CLASS_STATE_RETENTION_DAYS}" -print0)
  local i
  for ((i = 0; i < ${#stale[@]}; i += 1000)); do
    rm -f -- "${stale[@]:i:1000}"
  done
}

reconcile_project_io_policy() {
  local pool project_id
  # (background maintenance: it waits for a start or snapshot holding the
  # lock, rather than failing the whole host reconcile after 5 s)
  acquire_project_cgroup_lock "$PROJECT_IO_RECONCILE_LOCK_WAIT_SECONDS"
  normalize_project_io_class_state
  configure_project_pool_hierarchy
  configure_maintenance_cgroup
  release_project_lock
  # Lock each project separately: the whole sweep can take minutes on a busy
  # host, and holding the host-wide lock that long fails job admission,
  # snapshots and project starts, whose waits are seconds. Starts apply their
  # own policy under the lock, and a project that stopped meanwhile is skipped.
  for pool in "${PROJECT_POOL_CGROUP_DEFAULT}"/project-*; do
    project_id="${pool##*/project-}"
    is_project_uuid "$project_id" || continue
    acquire_project_cgroup_lock "$PROJECT_IO_RECONCILE_LOCK_WAIT_SECONDS"
    if [ -d "$pool" ]; then
      apply_existing_project_io_policy "$pool" "$project_id"
    fi
    release_project_lock
  done
}

enable_cgroup_controllers() {
  local parent="$1" controller
  [ -w "${parent}/cgroup.subtree_control" ] || return 0
  for controller in cpu memory pids io; do
    if grep -qw "$controller" "${parent}/cgroup.controllers"; then
      printf '+%s\n' "$controller" > "${parent}/cgroup.subtree_control"
    fi
  done
}

configure_project_pool_hierarchy() {
  local legacy pid attempt remaining
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$PROJECT_POOL_CGROUP_DEFAULT"
  legacy="$(project_legacy_cgroup)"
  mkdir -p "$legacy"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    while IFS= read -r pid; do
      [ -n "$pid" ] || continue
      printf '%s\n' "$pid" > "${legacy}/cgroup.procs" || true
    done < "${PROJECT_POOL_CGROUP_DEFAULT}/cgroup.procs"
    remaining="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/cgroup.procs")"
    [ -z "$remaining" ] && break
    sleep 0.05
  done
  if [ -n "${remaining:-}" ]; then
    deny "project-pool-internal-processes-remain" "$remaining"
  fi
  enable_cgroup_controllers "$PROJECT_POOL_CGROUP_DEFAULT"
  reconcile_project_pool_io_reservation
  # The startup cgroup is a root-level sibling so container creation can use
  # capacity reserved from ordinary projects without executing project code.
  configure_project_startup_cgroup
}

project_pool_hierarchy_ready() {
  local controller
  [ -d "$PROJECT_POOL_CGROUP_DEFAULT" ] || return 1
  [ -d "$(project_legacy_cgroup)" ] || return 1
  [ -r "${PROJECT_POOL_CGROUP_DEFAULT}/cgroup.subtree_control" ] || return 1
  for controller in cpu memory pids io; do
    if [ "$controller" = io ] && ! grep -qw io /sys/fs/cgroup/cgroup.controllers; then
      continue
    fi
    grep -qw "$controller" "${PROJECT_POOL_CGROUP_DEFAULT}/cgroup.subtree_control" || return 1
  done
  return 0
}

configure_default_project_pool_memory_limit() {
  local memory_max parent_max total_kib total_bytes total_mb reserve_mb
  local reserve_bytes min_pool_bytes pool_bytes high_bytes
  memory_max="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)"
  if echo "$memory_max" | grep -Eq '^[0-9]+$' && [ "$memory_max" -gt 0 ]; then
    return
  fi

  total_kib="$(awk '/MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || true)"
  echo "$total_kib" | grep -Eq '^[0-9]+$' ||
    deny "project-pool-memory-total-unavailable" "${total_kib:-missing}"
  total_bytes="$((total_kib * 1024))"
  parent_max="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)"
  if echo "$parent_max" | grep -Eq '^[0-9]+$' &&
     [ "$parent_max" -gt 0 ] && [ "$parent_max" -lt "$total_bytes" ]; then
    total_bytes="$parent_max"
  fi
  total_mb="$((total_bytes / 1024 / 1024))"
  reserve_mb="$((total_mb / 8))"
  if [ "$reserve_mb" -lt "$PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB" ]; then
    reserve_mb="$PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB"
  elif [ "$reserve_mb" -gt "$PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB" ]; then
    reserve_mb="$PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB"
  fi
  if [ "$((total_mb - reserve_mb))" -lt "$MIN_PROJECT_POOL_MEMORY_MB" ]; then
    reserve_mb="$((total_mb - MIN_PROJECT_POOL_MEMORY_MB))"
    [ "$reserve_mb" -ge 0 ] || reserve_mb=0
  fi
  reserve_bytes="$((reserve_mb * 1024 * 1024))"
  min_pool_bytes="$((MIN_PROJECT_POOL_MEMORY_MB * 1024 * 1024))"
  pool_bytes="$((total_bytes - reserve_bytes))"
  if [ "$pool_bytes" -lt "$min_pool_bytes" ]; then
    pool_bytes="$total_bytes"
  fi
  [ "$pool_bytes" -gt 0 ] ||
    deny "project-pool-memory-total-unavailable" "total_bytes=${total_bytes}"
  high_bytes="$((pool_bytes * 95 / 100))"
  printf '%s\n' "$pool_bytes" > "${PROJECT_POOL_CGROUP_DEFAULT}/memory.max"
  if [ -w "${PROJECT_POOL_CGROUP_DEFAULT}/memory.high" ]; then
    printf '%s\n' "$high_bytes" > "${PROJECT_POOL_CGROUP_DEFAULT}/memory.high"
  fi
}

require_finite_project_pool_memory_max() {
  local memory_max
  configure_default_project_pool_memory_limit
  memory_max="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)"
  if ! echo "$memory_max" | grep -Eq '^[0-9]+$' || [ "$memory_max" -le 0 ]; then
    deny "project-pool-memory-max-unbounded" "${memory_max:-missing}"
  fi
}

valid_cgroup_limit() {
  [ "$1" = "max" ] || echo "$1" | grep -Eq '^[0-9]+$'
}

valid_positive_cgroup_limit() {
  echo "$1" | grep -Eq '^[0-9]+$' && [ "$1" -gt 0 ]
}

effective_project_memory_max() {
  local requested="$1" pool_max ceiling
  pool_max="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)"
  valid_positive_cgroup_limit "$pool_max" || deny "project-pool-memory-max-unbounded" "${pool_max:-missing}"
  ceiling="$((pool_max - PROJECT_LEAF_POOL_HEADROOM_BYTES))"
  if [ "$ceiling" -lt "$MIN_PROJECT_LEAF_MEMORY_MAX_BYTES" ]; then
    deny "project-pool-memory-headroom-insufficient" "pool_max=${pool_max},ceiling=${ceiling}"
  fi
  if [ "$requested" = "max" ] || [ "$requested" -gt "$ceiling" ]; then
    printf '%s\n' "$ceiling"
  else
    printf '%s\n' "$requested"
  fi
}

configure_project_cgroup() {
  local cgroup="$1" memory_max="$2" memory_high="$3" memory_low="$4"
  local memory_swap_max="$5" pids_max="$6" cpu_quota="$7"
  local cpu_period="$8" cpu_weight="$9" io_weight="${10}" io_class="${11:-standard}"
  local value requested_memory_max fields io_mode io_mountpoint
  local _pool_rbps _pool_wbps _pool_riops _pool_wiops rbps wbps riops wiops policy_weight
  for value in "$memory_max" "$memory_high" "$memory_low" "$memory_swap_max" "$pids_max" "$cpu_quota"; do
    valid_cgroup_limit "$value" || deny "project-cgroup-limit-invalid" "$value"
  done
  valid_positive_cgroup_limit "$cpu_period" || deny "project-cgroup-cpu-period-invalid" "$cpu_period"
  if ! valid_positive_cgroup_limit "$cpu_weight" || [ "$cpu_weight" -gt 10000 ]; then
    deny "project-cgroup-cpu-weight-invalid" "$cpu_weight"
  fi
  if ! valid_positive_cgroup_limit "$io_weight" || [ "$io_weight" -gt 10000 ]; then
    deny "project-cgroup-io-weight-invalid" "$io_weight"
  fi
  fields="$(project_io_policy_fields "$io_class")" || deny "project-io-policy-invalid" "$io_class"
  IFS=$'\t' read -r io_mode io_mountpoint _pool_rbps _pool_wbps _pool_riops _pool_wiops rbps wbps riops wiops policy_weight io_class _policy_version _policy_profile _capacity_source <<< "$fields"
  if [ "$io_mode" = "enforce" ]; then
    io_weight="$policy_weight"
  fi
  requested_memory_max="$memory_max"
  memory_max="$(effective_project_memory_max "$memory_max")"
  if [ "$memory_high" != "max" ] && [ "$memory_high" -gt "$memory_max" ]; then
    memory_high="$memory_max"
  fi
  if [ "$memory_low" != "max" ] && [ "$memory_low" -gt "$memory_max" ]; then
    memory_low="$memory_max"
  fi
  if [ "$requested_memory_max" != "$memory_max" ]; then
    echo "project cgroup memory limit clamped: requested=${requested_memory_max} effective=${memory_max}" >&2
  fi
  mkdir -p "$cgroup"
  printf '%s\n' "$memory_max" > "$cgroup/memory.max"
  printf '%s\n' "$memory_high" > "$cgroup/memory.high"
  printf '%s\n' "$memory_low" > "$cgroup/memory.low"
  printf '%s\n' "$memory_swap_max" > "$cgroup/memory.swap.max"
  printf '%s\n' "$pids_max" > "$cgroup/pids.max"
  printf '%s %s\n' "$cpu_quota" "$cpu_period" > "$cgroup/cpu.max"
  printf '%s\n' "$cpu_weight" > "$cgroup/cpu.weight"
  if [ -w "$cgroup/io.weight" ]; then
    printf 'default %s\n' "$io_weight" > "$cgroup/io.weight"
  fi
  apply_io_max "$cgroup" "$io_class" "$io_mode" "$io_class"
  if [ "$io_mode" = "enforce" ]; then
    verify_io_max "$cgroup" "$io_class" "$io_class"
  fi
  mkdir -p "$PROJECT_IO_CLASS_STATE_DIR"
  chmod 0755 "$PROJECT_IO_CLASS_STATE_DIR"
  printf '%s\n' "$io_class" > "${PROJECT_IO_CLASS_STATE_DIR}/$(basename "$cgroup" | sed 's/^project-//')"
  # Keep the hard project cap, but let the kernel kill the process that caused
  # the OOM instead of terminating every terminal, kernel, and project daemon.
  printf '0\n' > "$cgroup/memory.oom.group"
}

configure_project_startup_runtime_leaf() {
  local cgroup="$1" memory_max="$2" memory_high="$3" memory_low="$4"
  local memory_swap_max="$5" pids_max="$6" cpu_quota="$7"
  local cpu_period="$8" startup_cpu_weight="$9"
  local startup_io_weight="${10}" io_class="${11:-standard}"
  local fields mode
  configure_project_cgroup \
    "$cgroup" "$memory_max" "$memory_high" "$memory_low" \
    "$memory_swap_max" "$pids_max" "$cpu_quota" "$cpu_period" \
    "$startup_cpu_weight" "$startup_io_weight" "$io_class"
  fields="$(project_io_policy_fields "$io_class")" ||
    deny "project-io-policy-invalid" "$io_class"
  IFS=$'\t' read -r mode _rest <<< "$fields"
  apply_io_max "$cgroup" "startup" "$mode" "$io_class"
  if [ "$mode" = "enforce" ]; then
    verify_io_max "$cgroup" "startup" "$io_class"
  fi
  # Enforced policy normally replaces the caller's requested weight. Give a
  # starting runtime first service inside the bounded startup parent.
  printf '%s\n' "$startup_cpu_weight" > "$cgroup/cpu.weight"
  if [ -w "$cgroup/io.weight" ]; then
    printf 'default %s\n' "$startup_io_weight" > "$cgroup/io.weight"
  fi
}

project_pid_is_in_pool() {
  local project_id="$1" pid="$2" actual expected
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  expected="$(project_cgroup_relative_path "$project_id")"
  case "$actual" in
    "$expected"|"$expected"/*) return 0 ;;
  esac
  return 1
}

verify_project_pid_in_startup_runtime() {
  local project_id="$1" pid="$2" actual expected
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  expected="$(project_startup_runtime_cgroup_relative_path "$project_id")"
  [ "$actual" = "$expected" ] ||
    deny "project-startup-runtime-cgroup-verification-failed" \
      "pid=${pid},expected=${expected},actual=${actual:-missing}"
}

verify_project_pid_in_pool() {
  local project_id="$1" pid="$2" actual expected
  if project_pid_is_in_pool "$project_id" "$pid"; then
    return 0
  fi
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  expected="$(project_cgroup_relative_path "$project_id")"
  echo "project cgroup verification failed: pid=${pid} expected=${expected} actual=${actual:-missing}" >&2
  return 1
}

attach_project_launcher() {
  local project_id="$1" pid="$2" target
  require_runtime_owned_pid "$pid"
  pid_in_managed_project_job "$pid" && return 0
  target="$(project_cgroup "$project_id")"
  [ -d "$target" ] || target="$(project_legacy_cgroup)"
  [ -d "$target" ] || target="$PROJECT_POOL_CGROUP_DEFAULT"
  printf '%s\n' "$pid" > "${target}/cgroup.procs"
  printf '%s\n' "$PROJECT_PROCESS_OOM_SCORE_ADJ" > "/proc/${pid}/oom_score_adj"
}

bees_cgroup() {
  printf '%s\n' "${BEES_CGROUP_DEFAULT}"
}

bees_worker_count() {
  local cpu_count
  cpu_count="$(/usr/bin/nproc 2>/dev/null || printf '1\n')"
  if ! echo "$cpu_count" | grep -Eq '^[0-9]+$' || [ "$cpu_count" -lt 1 ]; then
    cpu_count=1
  fi
  if [ "$cpu_count" -gt "$BEES_CGROUP_MAX_WORKERS" ]; then
    cpu_count="$BEES_CGROUP_MAX_WORKERS"
  fi
  printf '%s\n' "$cpu_count"
}

bees_memory_limits() {
  local total_kib total_bytes memory_high memory_max
  total_kib="$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null || true)"
  if ! echo "$total_kib" | grep -Eq '^[0-9]+$' || [ "$total_kib" -le 0 ]; then
    printf '%s %s\n' "$BEES_CGROUP_MEMORY_HIGH_MAX" "$BEES_CGROUP_MEMORY_MAX_MAX"
    return 0
  fi
  total_bytes="$((total_kib * 1024))"
  memory_high="$((total_bytes / 16))"
  memory_max="$((total_bytes / 8))"
  if [ "$memory_high" -lt "$BEES_CGROUP_MEMORY_HIGH_MIN" ]; then
    memory_high="$BEES_CGROUP_MEMORY_HIGH_MIN"
  elif [ "$memory_high" -gt "$BEES_CGROUP_MEMORY_HIGH_MAX" ]; then
    memory_high="$BEES_CGROUP_MEMORY_HIGH_MAX"
  fi
  if [ "$memory_max" -lt "$BEES_CGROUP_MEMORY_MAX_MIN" ]; then
    memory_max="$BEES_CGROUP_MEMORY_MAX_MIN"
  elif [ "$memory_max" -gt "$BEES_CGROUP_MEMORY_MAX_MAX" ]; then
    memory_max="$BEES_CGROUP_MEMORY_MAX_MAX"
  fi
  printf '%s %s\n' "$memory_high" "$memory_max"
}

configure_bees_cgroup() {
  local pool="$1" mountpoint="$2" workers memory_high memory_max
  local fields mode policy_profile rows
  local device major_hex minor_hex major minor
  local -a io_limits=()
  enable_cgroup_controllers /sys/fs/cgroup
  mkdir -p "$pool"
  workers="$(bees_worker_count)"
  read -r memory_high memory_max < <(bees_memory_limits)
  printf '%s %s\n' "$((workers * BEES_CGROUP_CPU_PERIOD))" "$BEES_CGROUP_CPU_PERIOD" > "${pool}/cpu.max"
  printf '%s\n' "$BEES_CGROUP_CPU_WEIGHT" > "${pool}/cpu.weight"
  printf '%s\n' "$memory_high" > "${pool}/memory.high"
  printf '%s\n' "$memory_max" > "${pool}/memory.max"
  if [ -w "${pool}/memory.swap.max" ]; then
    printf '0\n' > "${pool}/memory.swap.max"
  fi
  printf '0\n' > "${pool}/memory.oom.group"
  printf '%s\n' "$BEES_CGROUP_PIDS_MAX" > "${pool}/pids.max"
  if [ -w "${pool}/io.weight" ]; then
    printf 'default %s\n' "$BEES_CGROUP_IO_WEIGHT" > "${pool}/io.weight"
  fi
  if [ -w "${pool}/io.max" ]; then
    fields="$(project_io_policy_fields standard)" ||
      deny "project-io-policy-invalid" "bees"
    IFS=$'\t' read -r mode _mountpoint _pool_rbps _pool_wbps _pool_riops _pool_wiops _rbps _wbps _riops _wiops _weight _io_class _policy_version policy_profile _capacity_source _capacity_mode <<< "$fields"
    if [ "$mode" = "enforce" ] &&
      [ "$policy_profile" = "gcp-pd-balanced-btrfs-headroom" ]; then
      # BEES performs Btrfs metadata transactions. A low io.max can turn it
      # into a filesystem-wide lock holder even though it is nice/idle and has
      # I/O weight 1. Use the same finite device-headroom envelope as the
      # project pool; CPU, weight, and idle scheduling still keep it subordinate.
      rows="$(project_io_limit_rows pool standard)" ||
        deny "project-io-device-unavailable" "bees"
      apply_io_max "$pool" "pool" "$mode" standard "$rows"
      verify_io_max "$pool" "pool" standard "$rows"
      return 0
    fi
    while IFS= read -r device; do
      [ -b "$device" ] || continue
      read -r major_hex minor_hex < <(stat -Lc '%t %T' "$device")
      major="$((16#$major_hex))"
      minor="$((16#$minor_hex))"
      io_limits+=("${major}:${minor} rbps=${BEES_CGROUP_IO_READ_BPS} wbps=${BEES_CGROUP_IO_WRITE_BPS}")
    done < <(/usr/bin/btrfs filesystem show --raw "$mountpoint" 2>/dev/null | awk '$1 == "devid" {print $NF}')
    if [ "${#io_limits[@]}" -gt 0 ]; then
      printf '%s\n' "${io_limits[@]}" > "${pool}/io.max"
    fi
  fi
}

pid_in_managed_project_job() {
  local actual
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/$1/cgroup" 2>/dev/null)" || return 0
  case "$actual" in
    "$(project_pool_relative_path)"/project-*/job-*) return 0 ;;
  esac
  return 1
}

attach_pid_to_project_pool_storage() {
  local pid="$1" pool="$2"
  if [ -z "$pid" ] || ! echo "$pid" | grep -Eq '^[0-9]+$' || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  # Reconciliation must not flatten a managed job into the project leaf:
  # doing so would remove it from that job's atomic cancellation scope.
  pid_in_managed_project_job "$pid" && return 0
  printf '%s\n' "$pid" > "$pool/cgroup.procs"
}

attach_pid_tree_to_project_pool_storage() {
  local root_pid="$1" pool="$2" pending pid child children_file children
  if [ -z "$root_pid" ] || ! kill -0 "$root_pid" 2>/dev/null; then
    return 0
  fi
  pending="$root_pid"
  while [ -n "$pending" ]; do
    pid="${pending%% *}"
    if [ "$pending" = "$pid" ]; then
      pending=""
    else
      pending="${pending#* }"
    fi
    attach_pid_to_project_pool_storage "$pid" "$pool" || true
    children_file="/proc/${pid}/task/${pid}/children"
    children=""
    if [ -r "$children_file" ]; then
      read -r children < "$children_file" || true
    fi
    for child in $children; do
      [ -n "$child" ] || continue
      pending="${pending:+${pending} }${child}"
    done
  done
}

move_project_startup_runtime_to_pool() {
  local project_id="$1" pool="$2" source pid attempt remaining
  source="$(project_startup_runtime_cgroup "$project_id")"
  [ -d "$source" ] || return 1
  # Move every process from the root-owned leaf, rather than relying only on a
  # process-tree snapshot. Once init is moved, new children inherit the final
  # leaf; retries close the small fork race for conmon and networking helpers.
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    while IFS= read -r pid; do
      [ -n "$pid" ] || continue
      printf '%s\n' "$pid" > "$pool/cgroup.procs" || true
    done < "$source/cgroup.procs"
    remaining="$(cat "$source/cgroup.procs" 2>/dev/null || true)"
    [ -z "$remaining" ] && break
    sleep 0.01
  done
  [ -z "${remaining:-}" ] ||
    deny "project-startup-runtime-processes-remain" \
      "project=${project_id},pids=${remaining}"
  rmdir "$source" 2>/dev/null ||
    deny "project-startup-runtime-cleanup-failed" "$project_id"
  return 0
}

find_project_conmon_pids() {
  local project_id="$1" name="project-$1"
  ps -eo pid=,args= | awk -v name="$name" '
    /(^|\\/)conmon([[:space:]]|$)/ &&
    $0 !~ /--exec-attach/ &&
    $0 !~ /--exec-process-spec/ &&
    index($0, " -n " name " ") > 0 { print $1 }
  '
}

find_pasta_pids() {
  ps -eo pid=,comm= | awk '$2 == "pasta" || $2 ~ /^pasta[.]/ {print $1}'
}

find_pasta_pids_for_netns() {
  local expected_netns_path="$1" pid proc arg expect_netns netns_path
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    proc="/proc/${pid}"
    netns_path=""
    expect_netns=0
    while IFS= read -r arg; do
      if [ "$expect_netns" = "1" ]; then
        netns_path="$arg"
        break
      fi
      case "$arg" in
        --netns) expect_netns=1 ;;
        --netns=*) netns_path="${arg#--netns=}"; break ;;
      esac
    done < <(tr '\\0' '\\n' < "$proc/cmdline" 2>/dev/null || true)
    [ "$netns_path" = "$expected_netns_path" ] && printf '%s\n' "$pid"
  done < <(find_pasta_pids)
}

find_pasta_pids_for_project() {
  local project_id="$1" expected pid actual
  expected="$(project_cgroup_relative_path "$project_id")"
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
    [ "$actual" = "$expected" ] && printf '%s\\n' "$pid"
  done < <(find_pasta_pids)
}

project_network_cgroup_path() {
  local project_id="$1"
  printf '%s/project-%s\\n' "$(project_network_pool_cgroup_path)" "$project_id"
}

project_network_pool_cgroup_path() {
  local relative
  relative="${PROJECT_POOL_CGROUP_DEFAULT#/sys/fs/cgroup/}"
  relative="${relative#/}"
  printf '%s\\n' "$relative"
}

project_network_cgroup_level() {
  local path
  path="$(project_network_cgroup_path "$1")"
  awk -F/ '{print NF}' <<< "$path"
}

project_network_rule_marker() {
  printf 'cocalc-project-network-%s\\n' "$1"
}

project_network_policy_dir() {
  printf '/var/lib/cocalc/project-network-policies\\n'
}

exam_runtime_dir() {
  printf '/var/lib/cocalc/exam-runtime\\n'
}

exam_current_run_file() {
  printf '%s/current-run\\n' "$(exam_runtime_dir)"
}

set_current_exam_run() {
  local run_id="$1" dir
  is_project_uuid "$run_id" || deny "exam-run-id-invalid" "$run_id"
  dir="$(exam_runtime_dir)"
  /usr/bin/install -d -m 0700 -o root -g root "$dir"
  printf '%s\\n' "$run_id" > "$(exam_current_run_file)"
  chmod 0600 "$(exam_current_run_file)"
}

clear_current_exam_run() {
  local run_id="$1" current=""
  is_project_uuid "$run_id" || deny "exam-run-id-invalid" "$run_id"
  if [ -r "$(exam_current_run_file)" ]; then
    current="$(cat "$(exam_current_run_file)" 2>/dev/null || true)"
  fi
  if [ -n "$current" ] && [ "$current" != "$run_id" ]; then
    deny "exam-run-id-mismatch" "$run_id"
  fi
  rm -f "$(exam_current_run_file)"
}

poweroff_exam_host() {
  local run_id="$1" current=""
  is_project_uuid "$run_id" || deny "exam-run-id-invalid" "$run_id"
  if [ -r "$(exam_current_run_file)" ]; then
    current="$(cat "$(exam_current_run_file)" 2>/dev/null || true)"
  fi
  [ "$current" = "$run_id" ] || deny "exam-run-id-mismatch" "$run_id"
  write_data_dir_file host-shutdown-intent "exam-deadline:${run_id}"
  /usr/bin/systemctl poweroff --no-block
}

write_data_dir_file() {
  # /mnt/cocalc/data is the runtime user's: the file is written through
  # descriptors (no symlink followed anywhere), as a new file renamed over
  # the name, and owned like the data dir.
  /usr/bin/python3 -I - "$1" "$2" <<'PY'
import os
import sys

name, text = sys.argv[1], sys.argv[2]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
fd = os.open("/", flags)
for part in ("mnt", "cocalc", "data"):
    next_fd = os.open(part, flags, dir_fd=fd)
    os.close(fd)
    fd = next_fd
info = os.fstat(fd)
tmp = ".%s.%d.%s" % (name, os.getpid(), os.urandom(4).hex())
out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=fd)
try:
    os.write(out, (text + chr(10)).encode())
    os.fchown(out, info.st_uid, info.st_gid)
finally:
    os.close(out)
os.rename(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
PY
}

project_network_policy_file() {
  printf '%s/%s\\n' "$(project_network_policy_dir)" "$1"
}

project_network_policy() {
  local file
  file="$(project_network_policy_file "$1")"
  if [ -r "$file" ] && [ "$(cat "$file" 2>/dev/null || true)" = "disabled" ]; then
    printf 'disabled\\n'
  else
    printf 'normal\\n'
  fi
}

set_project_network_policy() {
  local project_id="$1" policy="$2" dir file
  is_project_uuid "$project_id" || deny "project-id-invalid" "$project_id"
  dir="$(project_network_policy_dir)"
  file="$(project_network_policy_file "$project_id")"
  /usr/bin/install -d -m 0700 -o root -g root "$dir"
  case "$policy" in
    disabled)
      printf 'disabled\\n' > "$file"
      chmod 0600 "$file"
      ;;
    normal)
      rm -f "$file"
      ;;
    *)
      deny "project-network-policy-invalid" "$policy"
      ;;
  esac
}

require_project_network_tools() {
  [ -x "$PROJECT_NETWORK_NFT" ] || deny "project-network-tool-missing" "$PROJECT_NETWORK_NFT"
  [ -x /usr/bin/prlimit ] || deny "project-network-tool-missing" "/usr/bin/prlimit"
  [ -x /usr/bin/timeout ] || deny "project-network-tool-missing" "/usr/bin/timeout"
}

run_project_network_nft() {
  /usr/bin/timeout --signal=TERM --kill-after=2s \
    "${PROJECT_NETWORK_NFT_TIMEOUT_SECONDS}s" "$PROJECT_NETWORK_NFT" "$@"
}

configure_project_network_table() {
  require_project_network_tools
  if ! run_project_network_nft list table inet "$PROJECT_NETWORK_TABLE" >/dev/null 2>&1; then
    if ! run_project_network_nft add table inet "$PROJECT_NETWORK_TABLE" 2>/dev/null; then
      run_project_network_nft list table inet "$PROJECT_NETWORK_TABLE" >/dev/null
    fi
  fi
  if ! run_project_network_nft list chain inet "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" >/dev/null 2>&1; then
    if ! printf 'add chain inet %s %s { type filter hook output priority filter; policy accept; }\\n' \
      "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" | run_project_network_nft -f - 2>/dev/null; then
      run_project_network_nft list chain inet "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" >/dev/null
    fi
  fi
}

# Per-project network policy (metadata block, egress rate limits, disabled
# network) identifies a project's traffic with the nftables `socket cgroupv2`
# match, and the disabled policy also needs `fib daddr type local`. Some
# kernels lack these expressions (e.g. Docker Desktop's LinuxKit VM has neither
# nft_socket nor nft_fib_inet). Only a deterministic "expression unavailable"
# result counts; any other nft failure leaves the policy enforced and is
# retried later. The result is cached for this boot and kernel only.
PROJECT_NETWORK_CAPABILITY_FILE="/run/cocalc-project-network-capability"
PROJECT_NETWORK_DEGRADED_FILE="/run/cocalc-project-network-degraded"
# The policy is an anti-abuse measure for public sites with untrusted accounts.
# Only a host installed with the standalone (CoCalc Star) profile may run
# without it on such a kernel; everywhere else project starts and network
# reconciliation fail closed.
PROJECT_NETWORK_UNENFORCEABLE_ALLOWED="__ALLOW_UNENFORCEABLE_PROJECT_NETWORK__"

project_network_kernel_identity() {
  printf '%s %s' "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)" "$(uname -r)"
}

# Prints supported, unsupported or unknown.
project_network_capability() {
  local identity cached probe_table pool_path level output status=0
  identity="$(project_network_kernel_identity)"
  cached="$(cat "$PROJECT_NETWORK_CAPABILITY_FILE" 2>/dev/null || true)"
  case "$cached" in
    "supported $identity") echo supported; return 0 ;;
    "unsupported $identity") echo unsupported; return 0 ;;
  esac
  require_project_network_tools
  configure_project_pool_hierarchy
  if [ ! -d "$PROJECT_POOL_CGROUP_DEFAULT" ]; then
    echo unknown
    return 0
  fi
  pool_path="$(project_network_pool_cgroup_path)"
  level="$(awk -F/ '{print NF}' <<< "$pool_path")"
  probe_table="cocalc_capability_probe_$$_${RANDOM}"
  # A control rule proves that nft works at all, so that a failure below can
  # only come from the expressions being probed.
  if ! printf 'add table inet %s\\nadd chain inet %s probe { type filter hook output priority filter; policy accept; }\\nadd rule inet %s probe meta l4proto tcp counter\\n' \\
    "$probe_table" "$probe_table" "$probe_table" |
    run_project_network_nft -f - >/dev/null 2>&1; then
    run_project_network_nft delete table inet "$probe_table" >/dev/null 2>&1 || true
    echo unknown
    return 0
  fi
  output="$(
    printf 'add rule inet %s probe socket cgroupv2 level %s "%s" counter\\nadd rule inet %s probe fib daddr type local counter\\n' \\
      "$probe_table" "$level" "$pool_path" "$probe_table" |
      run_project_network_nft -f - 2>&1
  )" || status=$?
  run_project_network_nft delete table inet "$probe_table" >/dev/null 2>&1 || true
  if [ "$status" -eq 0 ]; then
    printf 'supported %s\\n' "$identity" > "$PROJECT_NETWORK_CAPABILITY_FILE"
    echo supported
    return 0
  fi
  # The kernel rejects an expression whose module it lacks with ENOENT. The
  # pool cgroup path exists (checked above), so that is the only cause here.
  if [ "$status" -eq 1 ] &&
    grep -q 'Could not process rule: No such file or directory' <<< "$output"; then
    printf 'unsupported %s\\n' "$identity" > "$PROJECT_NETWORK_CAPABILITY_FILE"
    echo unsupported
    return 0
  fi
  echo unknown
}

# Reported once per boot, kernel and outcome, to the journal and stderr.
report_project_network_degraded() {
  local state="$1" message="$2" marker
  marker="${state} $(project_network_kernel_identity)"
  if [ "$(cat "$PROJECT_NETWORK_DEGRADED_FILE" 2>/dev/null || true)" != "$marker" ]; then
    printf '%s\\n' "$marker" > "$PROJECT_NETWORK_DEGRADED_FILE" || true
    logger -t cocalc-runtime-storage -p user.warning "$message" || true
    echo "WARNING: $message" >&2
  fi
}

# Succeeds when the policy is unenforceable and this host may run without it;
# refuses (deny) when it is unenforceable anywhere else.
project_network_policy_unenforceable() {
  local capability
  capability="$(project_network_capability)"
  [ "$capability" = unsupported ] || return 1
  if [ "$PROJECT_NETWORK_UNENFORCEABLE_ALLOWED" != 1 ]; then
    report_project_network_degraded blocked \\
      "project network policy cannot be enforced: this kernel lacks the nftables socket cgroupv2 or fib expressions; project starts are refused"
    deny "project-network-policy-unenforceable" "kernel lacks nftables socket cgroupv2 or fib expressions"
  fi
  report_project_network_degraded off \\
    "project network policy is OFF: this kernel lacks the nftables socket cgroupv2 or fib expressions (allowed on this standalone host)"
  return 0
}

ensure_project_network_rule() {
  local project_id="$1"
  is_project_uuid "$project_id" || deny "project-id-invalid" "$project_id"
  if project_network_policy_unenforceable; then
    return 0
  fi
  # Listing a cgroup/socket rule chain can take many seconds on a busy host.
  # Project creation must not depend on that read path: append containment
  # rules atomically, then let the periodic full reconciliation remove any
  # duplicate or stale rules. Bootstrap normally creates the table first; the
  # fallback keeps a cold or manually repaired host self-healing.
  if emit_project_network_rules "$project_id" | run_project_network_nft -f -; then
    return 0
  fi
  configure_project_network_table
  {
    emit_project_metadata_rules
    emit_project_startup_network_rules
    emit_project_network_rules "$project_id"
  } | run_project_network_nft -f -
}

emit_project_startup_network_rules() {
  local path level marker="cocalc-project-network-startup"
  path="${PROJECT_STARTUP_CGROUP_DEFAULT#/sys/fs/cgroup/}"
  level="$(awk -F/ '{print NF}' <<< "$path")"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ip daddr %s tcp dport %s counter drop comment "%s-ipv4"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_METADATA_IPV4" "$PROJECT_METADATA_TCP_PORTS" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ip6 daddr %s tcp dport %s counter drop comment "%s-ipv6"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_METADATA_IPV6" "$PROJECT_METADATA_TCP_PORTS" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" meta l4proto tcp tcp flags & (fin | syn | rst | ack) == syn limit rate over %s/second burst %s packets counter drop comment "%s-tcp"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_TCP_NEW_RATE" "$PROJECT_TCP_NEW_BURST" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" meta l4proto udp ct state new limit rate over %s/second burst %s packets counter drop comment "%s-udp"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_UDP_NEW_RATE" "$PROJECT_UDP_NEW_BURST" "$marker"
  # Pasta creates its published-port listener sockets before the runtime is
  # migrated out of this cgroup. Socket cgroup identity is fixed at creation,
  # so permit replies on established inbound connections from those listeners.
  # New outbound connections remain blocked by the final deny rule.
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state established,related counter accept comment "%s-established"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
  # A temporary runtime leaf has no project-specific policy identity. Deny
  # all traffic until verified migration into the final per-project cgroup;
  # retries made by the project daemon resume under its normal/exam policy.
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" counter drop comment "%s-deny"\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
}

# Prints the value of the last KEY=value line in an env file, parsed as
# project-host's parseEnvFile does (trimmed, one pair of matching quotes
# removed); fails when the file does not set the key.
project_host_env_file_value() {
  local file="$1" key="$2"
  [ -r "$file" ] || return 1
  awk -v key="$key" '
    BEGIN { found = 0; dq = sprintf("%c", 34); sq = sprintf("%c", 39) }
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      sub(/[[:space:]]+$/, "", line)
      if (line == "" || substr(line, 1, 1) == "#") next
      eq = index(line, "=")
      if (eq == 0) next
      k = substr(line, 1, eq - 1)
      sub(/[[:space:]]+$/, "", k)
      if (k != key) next
      v = substr(line, eq + 1)
      sub(/^[[:space:]]+/, "", v)
      first = substr(v, 1, 1)
      if (length(v) >= 2 && (first == dq || first == sq) && substr(v, length(v), 1) == first) {
        v = substr(v, 2, length(v) - 2)
      }
      value = v
      found = 1
    }
    END { if (found) print value; exit !found }
  ' "$file"
}

# The daemon's value of an env key: project-host.local.env overrides
# project-host.env, as in project-host's resolveEnv.
project_host_env_value() {
  project_host_env_file_value "$PROJECT_HOST_LOCAL_ENV_FILE" "$1" ||
    project_host_env_file_value "$PROJECT_HOST_ENV_FILE" "$1"
}

# JavaScript's Number(value) as project-host reads its port settings: prints
# it when it is an integer from 1 to 65535, else nothing. Accepts what Number
# accepts: surrounding whitespace, decimal with sign, fraction and exponent
# (9010.0, 9.01e3, +9010), and 0x/0o/0b literals.
project_host_port_number() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if [[ "$value" =~ ^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$ ]]; then
    awk -v s="$value" 'BEGIN { n = s + 0; if (n == int(n) && n >= 1 && n <= 65535) printf "%d", n }'
    return 0
  elif [[ "$value" =~ ^0[xX]0*[0-9a-fA-F]{1,4}$ ]]; then
    value="$((16#${value:2}))"
  elif [[ "$value" =~ ^0[oO]0*[0-7]{1,6}$ ]]; then
    value="$((8#${value:2}))"
  elif [[ "$value" =~ ^0[bB]0*[01]{1,16}$ ]]; then
    value="$((2#${value:2}))"
  else
    return 0
  fi
  if [[ "$value" =~ ^[0-9]+$ ]] && [ "$value" -ge 1 ] && [ "$value" -le 65535 ]; then
    echo "$value"
  fi
}

# A project-host port derived as project-host derives it from the daemon's env
# files: the explicit key ($1) when it is at least the minimum ($4, default 1),
# else PORT + offset ($2), where an empty or unparsable PORT means the default
# 9002. Presence matters: an empty value in the local file still overrides the
# managed one. Only when neither file sets either key does the
# bootstrap-derived value ($3) apply.
project_host_derived_port() {
  local key="$1" offset="$2" bootstrap_default="$3" min="${4:-1}" explicit="" base="" has_explicit=0 has_base=0
  if explicit="$(project_host_env_value "$key")"; then
    has_explicit=1
  fi
  if base="$(project_host_env_value PORT)"; then
    has_base=1
  fi
  if [ "$has_explicit" -eq 0 ] && [ "$has_base" -eq 0 ]; then
    echo "$bootstrap_default"
    return
  fi
  # The explicit key is read with Number(); PORT goes through parsePort,
  # i.e. Number() of the text after the last ":".
  explicit="$(project_host_port_number "$explicit")"
  if [ "$has_explicit" -eq 1 ] && [ -n "$explicit" ] && [ "$explicit" -ge "$min" ]; then
    echo "$explicit"
    return
  fi
  base="$(project_host_port_number "${base##*:}")"
  [ -n "$base" ] || base=9002
  if [ "$((base + offset))" -le 65535 ]; then
    echo "$((base + offset))"
  else
    echo "$((9002 + offset))"
  fi
}

# The port of this host's conat router, a host-local TCP service projects may
# connect to: COCALC_PROJECT_HOST_CONAT_ROUTER_PORT, else PORT + 100.
project_conat_router_port() {
  project_host_derived_port COCALC_PROJECT_HOST_CONAT_ROUTER_PORT 100 \\
    "$PROJECT_CONAT_ROUTER_PORT_DEFAULT"
}

# The ports of the site-funded Codex provider proxy, which Codex in a project
# reaches as host.containers.internal: the first is
# COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT, else PORT + 300, and each ACP
# worker binds the first free one of PROJECT_SITE_CODEX_PROXY_PORT_COUNT (see
# siteFundedCodexProxyPorts in project-host/codex/site-funded-proxy-port.ts).
# The runtime user cannot bind privileged ports, so an explicit start below
# 1024 falls back like an invalid one. Prints "first last".
project_site_codex_proxy_ports() {
  local first last
  first="$(project_host_derived_port COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT 300 \\
    "$PROJECT_SITE_CODEX_PROXY_PORT_DEFAULT" 1024)"
  last="$((first + PROJECT_SITE_CODEX_PROXY_PORT_COUNT - 1))"
  [ "$last" -le 65535 ] || last=65535
  echo "$first $last"
}

# The host-local TCP ports projects may open new connections to, as nft set
# elements: DNS, the conat router and the Codex proxy range. Elements may not
# overlap in an nft set, so a port inside the range is left to the range.
project_egress_local_tcp_ports() {
  local router first last elements=""
  router="$(project_conat_router_port)"
  read -r first last <<< "$(project_site_codex_proxy_ports)"
  if [ 53 -lt "$first" ] || [ 53 -gt "$last" ]; then
    elements="53, "
  fi
  if [ "$router" -ne 53 ] && { [ "$router" -lt "$first" ] || [ "$router" -gt "$last" ]; }; then
    elements="${elements}${router}, "
  fi
  if [ "$first" -eq "$last" ]; then
    echo "${elements}${first}"
  else
    echo "${elements}${first}-${last}"
  fi
}

emit_project_metadata_rules() {
  local path level marker="cocalc-project-network-metadata"
  path="$(project_network_pool_cgroup_path)"
  level="$(awk -F/ '{print NF}' <<< "$path")"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ip daddr %s tcp dport %s counter drop comment "%s-ipv4"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_METADATA_IPV4" "$PROJECT_METADATA_TCP_PORTS" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ip6 daddr %s tcp dport %s counter drop comment "%s-ipv6"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_METADATA_IPV6" "$PROJECT_METADATA_TCP_PORTS" "$marker"
  # Shared egress block for every project policy. These are drop-only rules:
  # the pool rules run before the per-project rules, so an accept here would
  # bypass the disabled policy's DNS reject, and these drops also cover the
  # disabled policy's broad local accept. Only new connections are dropped;
  # replies on the inbound pasta forwards (SSH into the project, the host
  # proxy) go to host-local client ports and must keep flowing.
  # Host-local: DNS over TCP and UDP, and over TCP only the conat router and
  # the site-funded Codex proxy (both HTTP).
  marker="cocalc-project-network-egress"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state new fib daddr type local meta l4proto tcp tcp dport != { %s } counter drop comment "%s-local-tcp"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$(project_egress_local_tcp_ports)" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state new fib daddr type local meta l4proto udp udp dport != 53 counter drop comment "%s-local-udp"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state new ip daddr %s meta l4proto { tcp, udp } th dport != 53 counter drop comment "%s-private-ipv4"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_PRIVATE_IPV4" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state new ip6 daddr %s meta l4proto { tcp, udp } th dport != 53 counter drop comment "%s-private-ipv6"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_PRIVATE_IPV6" "$marker"
}

emit_project_network_rules() {
  local project_id="$1" path level marker policy
  path="$(project_network_cgroup_path "$project_id")"
  level="$(project_network_cgroup_level "$project_id")"
  marker="$(project_network_rule_marker "$project_id")"
  policy="$(project_network_policy "$project_id")"
  if [ "$policy" = "disabled" ]; then
    printf 'add rule inet %s %s socket cgroupv2 level %s "%s" meta l4proto { tcp, udp } th dport 53 counter reject comment "%s-disabled-dns"\\n' \
      "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
    printf 'add rule inet %s %s socket cgroupv2 level %s "%s" fib daddr type local counter accept comment "%s-disabled-local"\\n' \
      "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
    printf 'add rule inet %s %s socket cgroupv2 level %s "%s" ct state established,related counter accept comment "%s-disabled-established"\\n' \
      "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
    printf 'add rule inet %s %s socket cgroupv2 level %s "%s" counter reject comment "%s-disabled-reject"\\n' \
      "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" "$marker"
    return
  fi
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" meta l4proto tcp tcp flags & (fin | syn | rst | ack) == syn limit rate over %s/second burst %s packets counter drop comment "%s-tcp"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_TCP_NEW_RATE" "$PROJECT_TCP_NEW_BURST" "$marker"
  printf 'add rule inet %s %s socket cgroupv2 level %s "%s" meta l4proto udp ct state new limit rate over %s/second burst %s packets counter drop comment "%s-udp"\\n' \
    "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" "$level" "$path" \
    "$PROJECT_UDP_NEW_RATE" "$PROJECT_UDP_NEW_BURST" "$marker"
}

apply_pasta_resource_limits() {
  local pid="$1" err
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 0
  if ! err="$(/usr/bin/prlimit --pid "$pid" \
    --nofile="${PROJECT_PASTA_NOFILE_LIMIT}:${PROJECT_PASTA_NOFILE_LIMIT}" 2>&1)"; then
    # A pasta process that exited meanwhile (its project stopped) needs no
    # limit: only fail for one that is still there.
    kill -0 "$pid" 2>/dev/null || return 0
    printf '%s\\n' "$err" >&2
    return 1
  fi
}

project_cgroup_has_processes() {
  local cgroup="$1" pid=""
  [ -r "$cgroup/cgroup.procs" ] || return 1
  read -r pid < "$cgroup/cgroup.procs" || true
  [ -n "$pid" ]
}

verify_project_network_limits() {
  local project_id="$1" unenforceable marker rules metadata_ipv4_count metadata_ipv6_count egress_local_tcp_count egress_local_udp_count egress_private_ipv4_count egress_private_ipv6_count startup_established_count startup_deny_count tcp_count udp_count disabled_dns_count disabled_local_count disabled_established_count disabled_reject_count policy pid found=0 limits
  is_project_uuid "$project_id" || deny "project-id-invalid" "$project_id"
  require_project_network_tools
  marker="$(project_network_rule_marker "$project_id")"
  policy="$(project_network_policy "$project_id")"
  unenforceable=0
  if project_network_policy_unenforceable; then
    unenforceable=1
    rules=""
  elif ! rules="$(run_project_network_nft list chain inet "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN" 2>/dev/null)"; then
    echo "project network nftables chain is missing" >&2
    return 1
  fi
  metadata_ipv4_count="$(grep -Fc 'comment "cocalc-project-network-metadata-ipv4"' <<< "$rules" || true)"
  metadata_ipv6_count="$(grep -Fc 'comment "cocalc-project-network-metadata-ipv6"' <<< "$rules" || true)"
  egress_local_tcp_count="$(grep -Fc 'comment "cocalc-project-network-egress-local-tcp"' <<< "$rules" || true)"
  egress_local_udp_count="$(grep -Fc 'comment "cocalc-project-network-egress-local-udp"' <<< "$rules" || true)"
  egress_private_ipv4_count="$(grep -Fc 'comment "cocalc-project-network-egress-private-ipv4"' <<< "$rules" || true)"
  egress_private_ipv6_count="$(grep -Fc 'comment "cocalc-project-network-egress-private-ipv6"' <<< "$rules" || true)"
  startup_established_count="$(grep -Fc 'comment "cocalc-project-network-startup-established"' <<< "$rules" || true)"
  startup_deny_count="$(grep -Fc 'comment "cocalc-project-network-startup-deny"' <<< "$rules" || true)"
  tcp_count="$(grep -Fc "comment \\\"${marker}-tcp\\\"" <<< "$rules" || true)"
  udp_count="$(grep -Fc "comment \\\"${marker}-udp\\\"" <<< "$rules" || true)"
  disabled_dns_count="$(grep -Fc "comment \\\"${marker}-disabled-dns\\\"" <<< "$rules" || true)"
  disabled_local_count="$(grep -Fc "comment \\\"${marker}-disabled-local\\\"" <<< "$rules" || true)"
  disabled_established_count="$(grep -Fc "comment \\\"${marker}-disabled-established\\\"" <<< "$rules" || true)"
  disabled_reject_count="$(grep -Fc "comment \\\"${marker}-disabled-reject\\\"" <<< "$rules" || true)"
  # Where the kernel cannot express the rules (see
  # project_network_policy_unenforceable) none are installed, so only the
  # pasta limits below are verified.
  if [ "$unenforceable" -eq 0 ]; then
    if [ "$metadata_ipv4_count" -ne 1 ] || [ "$metadata_ipv6_count" -ne 1 ] || [ "$startup_established_count" -ne 1 ] || [ "$startup_deny_count" -ne 1 ]; then
      echo "project shared network rules are missing or duplicated: metadata_ipv4=${metadata_ipv4_count} metadata_ipv6=${metadata_ipv6_count} startup_established=${startup_established_count} startup_deny=${startup_deny_count}" >&2
      return 1
    fi
    if [ "$egress_local_tcp_count" -ne 1 ] || [ "$egress_local_udp_count" -ne 1 ] || [ "$egress_private_ipv4_count" -ne 1 ] || [ "$egress_private_ipv6_count" -ne 1 ]; then
      echo "project egress block rules are missing or duplicated: local_tcp=${egress_local_tcp_count} local_udp=${egress_local_udp_count} private_ipv4=${egress_private_ipv4_count} private_ipv6=${egress_private_ipv6_count}" >&2
      return 1
    fi
    if [ "$policy" = "disabled" ]; then
      if [ "$tcp_count" -ne 0 ] || [ "$udp_count" -ne 0 ] || [ "$disabled_dns_count" -ne 1 ] || [ "$disabled_local_count" -ne 1 ] || [ "$disabled_established_count" -ne 1 ] || [ "$disabled_reject_count" -ne 1 ]; then
        echo "disabled project network rules are missing or duplicated: dns=${disabled_dns_count} local=${disabled_local_count} established=${disabled_established_count} reject=${disabled_reject_count} tcp=${tcp_count} udp=${udp_count}" >&2
        return 1
      fi
    elif [ "$tcp_count" -ne 1 ] || [ "$udp_count" -ne 1 ] || [ "$disabled_dns_count" -ne 0 ] || [ "$disabled_local_count" -ne 0 ] || [ "$disabled_established_count" -ne 0 ] || [ "$disabled_reject_count" -ne 0 ]; then
      echo "normal project network rules are missing or duplicated: tcp=${tcp_count} udp=${udp_count} dns=${disabled_dns_count} local=${disabled_local_count} established=${disabled_established_count} reject=${disabled_reject_count}" >&2
      return 1
    fi
  fi
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    found=1
    limits="$(awk '$1 == "Max" && $2 == "open" && $3 == "files" {print $4 " " $5}' "/proc/${pid}/limits" 2>/dev/null || true)"
    if [ "$limits" != "${PROJECT_PASTA_NOFILE_LIMIT} ${PROJECT_PASTA_NOFILE_LIMIT}" ]; then
      echo "pasta nofile limit mismatch: pid=${pid} limits=${limits:-missing}" >&2
      return 1
    fi
  done < <(find_pasta_pids_for_project "$project_id")
  if [ "$found" -ne 1 ]; then
    echo "project pasta process is missing" >&2
    return 1
  fi
}

render_project_network_rules() {
  local snapshot="$1" cgroup project_id
  {
    # Add a complete fresh rule set before deleting the handles observed in
    # the snapshot. The nft batch is atomic, so containment is never absent.
    # Rules appended by a concurrent project start are not in the snapshot
    # and survive. A concurrent cleanup can only make this batch retry.
    emit_project_metadata_rules
    emit_project_startup_network_rules
    for cgroup in "${PROJECT_POOL_CGROUP_DEFAULT}"/project-*; do
      [ -d "$cgroup" ] || continue
      project_cgroup_has_processes "$cgroup" || continue
      project_id="${cgroup##*/project-}"
      is_project_uuid "$project_id" || continue
      emit_project_network_rules "$project_id"
    done
    awk -v table="$PROJECT_NETWORK_TABLE" -v chain="$PROJECT_NETWORK_CHAIN" '
      index($0, "comment \\"cocalc-project-network-") {
        for (i = 1; i < NF; i++) {
          if ($i == "handle" && $(i + 1) ~ /^[0-9]+$/) {
            printf "delete rule inet %s %s handle %s\\n", table, chain, $(i + 1)
          }
        }
      }
    ' <<< "$snapshot"
  }
}

apply_project_network_process_limits() {
  local pid actual pool_relative
  pool_relative="${PROJECT_POOL_CGROUP_DEFAULT#/sys/fs/cgroup}"
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
    case "$actual" in
      "${pool_relative}/project-"*) apply_pasta_resource_limits "$pid" ;;
    esac
  done < <(find_pasta_pids)
}

reconcile_project_network_limits() {
  local attempt snapshot rules applied
  # During early boot, systemd may still be settling the cgroup v2 tree. nft
  # resolves socket cgroup paths while parsing the batch and rejects rules
  # whose paths are not visible yet. Recreate the hierarchy on every attempt
  # and give it time to become stable instead of aborting host bootstrap.
  for attempt in $(seq 1 "$PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS"); do
    configure_project_pool_hierarchy
    applied=0
    if ! project_network_policy_unenforceable; then
      configure_project_network_table
      snapshot="$(run_project_network_nft -a list chain inet "$PROJECT_NETWORK_TABLE" "$PROJECT_NETWORK_CHAIN")"
      rules="$(render_project_network_rules "$snapshot")"
      if printf '%s\\n' "$rules" | run_project_network_nft -f -; then
        applied=1
      fi
    else
      # The kernel cannot express the rules; the pasta process limits still
      # apply.
      applied=1
    fi
    if [ "$applied" = 1 ]; then
      apply_project_network_process_limits
      return 0
    fi
    sleep "$PROJECT_NETWORK_BOOT_RECONCILE_DELAY_SECONDS"
  done
  echo "project network nftables reconciliation failed after ${PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS} attempts" >&2
  return 1
}

# du-bytes, rootfs-manifest and tar-sha256-tree: the path helper pins the
# tree (pin-exec) and re-enters as _<verb>-pinned /proc/self/fd/N, which only
# root can do: sudo always sets SUDO_UID and closes descriptors above 2.
pin_tree_and_reenter() {
  require_allowed_path_parts "$1"
  exec /usr/local/libexec/cocalc-runtime-storage-path-helper pin-exec --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL" --verb "$cmd"
}

enter_pinned_tree() {
  if [ -n "${SUDO_UID:-}${SUDO_USER:-}${SUDO_COMMAND:-}" ]; then
    deny "pinned-verb-not-allowed" "$cmd"
  fi
  if ! [[ "$1" =~ ^/proc/self/fd/([0-9]{1,4})$ ]] || [ "${BASH_REMATCH[1]}" -lt 3 ]; then
    deny "pinned-path-invalid" "$1"
  fi
  cd -- "$1" || deny "pinned-path-invalid" "$1"
}

# BEES runs only on the data filesystem's root.  It and its .beeshome must be
# root-owned real directories that nobody else can write: root opens files
# beneath them by name.
root_only_directory() {
  local path="$1" mode
  [ ! -L "$path" ] && [ -d "$path" ] || return 1
  [ "$(stat -c '%u' "$path" 2>/dev/null)" = "0" ] || return 1
  mode="$(stat -c '%a' "$path" 2>/dev/null)"
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] && [ "$((8#$mode & 022))" -eq 0 ]
}

require_bees_mountpoint() {
  local mountpoint="$1"
  if [ "$mountpoint" != "/mnt/cocalc" ]; then
    deny "bees-mountpoint-not-allowed" "$mountpoint"
  fi
  if ! root_only_directory "$mountpoint"; then
    deny "bees-mountpoint-not-root-owned" "$mountpoint"
  fi
}

require_bees_home() {
  local beeshome="$1/.beeshome"
  if ! root_only_directory "$beeshome"; then
    deny "bees-home-invalid" "$beeshome"
  fi
}

find_bees_pid() {
  local mountpoint="$1" proc pid
  for proc in /proc/[0-9]*; do
    pid="${proc##*/}"
    if [ "$pid" = "$$" ]; then
      continue
    fi
    if [ ! -r "$proc/comm" ] || [ ! -r "$proc/cmdline" ]; then
      continue
    fi
    if [ "$(cat "$proc/comm" 2>/dev/null || true)" != "bees" ]; then
      continue
    fi
    if [ "$(tr '\\0' '\\n' <"$proc/cmdline" 2>/dev/null | tail -n 1)" = "$mountpoint" ]; then
      printf '%s\\n' "$pid"
      return 0
    fi
  done
  return 0
}

apply_bees_runtime_policy() {
  local pid="$1" mountpoint="$2" pool task tid
  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  pool="$(bees_cgroup)"
  configure_bees_cgroup "$pool" "$mountpoint"
  attach_pid_to_project_pool_storage "$pid" "$pool" || true
  for task in "/proc/${pid}/task/"[0-9]*; do
    [ -d "$task" ] || continue
    tid="${task##*/}"
    /usr/bin/renice -n 19 -p "$tid" >/dev/null 2>&1 || true
    /usr/bin/ionice -c3 -p "$tid" >/dev/null 2>&1 || true
  done
}

emit_bees_status() {
  local mountpoint="$1" pid pool
  pid="$(find_bees_pid "$mountpoint")"
  pool="$(bees_cgroup)"
  /usr/bin/python3 - "$mountpoint" "$pid" "$pool" <<'PY'
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

mountpoint, raw_pid, cgroup = sys.argv[1:4]
beeshome = os.path.join(mountpoint, ".beeshome")


def read_text(path, limit=1024 * 1024):
    try:
        with open(path, "rb") as handle:
            return handle.read(limit).decode("utf-8", errors="replace")
    except OSError:
        return None


def file_status(path, include_hash=False):
    try:
        stat = os.stat(path)
    except OSError:
        return {"exists": False}
    result = {
        "exists": True,
        "mtime_ms": int(stat.st_mtime * 1000),
        "size_bytes": stat.st_size,
    }
    if include_hash:
        digest = hashlib.sha256()
        try:
            with open(path, "rb") as handle:
                while chunk := handle.read(128 * 1024):
                    digest.update(chunk)
            result["sha256"] = digest.hexdigest()
        except OSError:
            pass
    return result


def parse_number(value):
    try:
        return int(value)
    except ValueError:
        try:
            return float(value)
        except ValueError:
            return value


def parse_key_value_lines(text):
    result = {}
    for line in (text or "").splitlines():
        words = line.split()
        if len(words) == 2:
            result[words[0]] = parse_number(words[1])
    return result


def parse_stats(text):
    total = {}
    progress = []
    in_total = False
    in_progress = False
    for line in (text or "").splitlines():
        stripped = line.strip()
        if stripped == "TOTAL:":
            in_total = True
            continue
        if stripped == "RATES:":
            in_total = False
            continue
        if stripped.startswith("extsz"):
            in_progress = True
        if in_progress:
            progress.append(line.rstrip())
        if not in_total:
            continue
        for word in stripped.split():
            if "=" not in word:
                continue
            key, value = word.split("=", 1)
            total[key] = parse_number(value)
    return {"total": total, "progress": "\\n".join(progress)[:32768]}


stats_path = os.path.join(beeshome, "beesstats.txt")
crawl_path = os.path.join(beeshome, "beescrawl.dat")
stats_text = read_text(stats_path)
crawl_text = read_text(crawl_path)
stats = file_status(stats_path)
stats.update(parse_stats(stats_text))
crawl = file_status(crawl_path, include_hash=True)
crawl["root_count"] = sum(
    1 for line in (crawl_text or "").splitlines() if line.startswith("root ")
)

pid = int(raw_pid) if raw_pid.isdigit() and int(raw_pid) > 1 else None
process_cgroup = None
if pid is not None:
    process_cgroup = read_text(f"/proc/{pid}/cgroup", 64 * 1024)
    if process_cgroup is not None:
        process_cgroup = process_cgroup.strip()

result = {
    "sampled_at": datetime.now(timezone.utc).isoformat(),
    "pid": pid,
    "process_cgroup": process_cgroup,
    "stats": stats,
    "crawl": crawl,
    "cgroup": {
        "path": cgroup,
        "cpu_max": (read_text(os.path.join(cgroup, "cpu.max")) or "").strip() or None,
        "cpu_weight": parse_number((read_text(os.path.join(cgroup, "cpu.weight")) or "").strip()),
        "cpu_stat": parse_key_value_lines(read_text(os.path.join(cgroup, "cpu.stat"))),
        "cpu_pressure": (read_text(os.path.join(cgroup, "cpu.pressure")) or "").strip() or None,
        "io_weight": (read_text(os.path.join(cgroup, "io.weight")) or "").strip() or None,
        "io_max": (read_text(os.path.join(cgroup, "io.max")) or "").strip() or None,
        "io_stat": (read_text(os.path.join(cgroup, "io.stat")) or "").strip() or None,
        "io_pressure": (read_text(os.path.join(cgroup, "io.pressure")) or "").strip() or None,
        "memory_current": parse_number((read_text(os.path.join(cgroup, "memory.current")) or "").strip()),
        "memory_high": parse_number((read_text(os.path.join(cgroup, "memory.high")) or "").strip()),
        "memory_max": parse_number((read_text(os.path.join(cgroup, "memory.max")) or "").strip()),
        "memory_peak": parse_number((read_text(os.path.join(cgroup, "memory.peak")) or "").strip()),
        "memory_events": parse_key_value_lines(read_text(os.path.join(cgroup, "memory.events"))),
        "memory_pressure": (read_text(os.path.join(cgroup, "memory.pressure")) or "").strip() or None,
        "pids_current": parse_number((read_text(os.path.join(cgroup, "pids.current")) or "").strip()),
        "pids_max": parse_number((read_text(os.path.join(cgroup, "pids.max")) or "").strip()),
    },
}
json.dump(result, sys.stdout, separators=(",", ":"))
sys.stdout.write("\\n")
PY
}

lexical_absolute_path_is_safe() {
  local path="$1" part
  case "$path" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$path" in
    *$'\n'*|*$'\r'*) return 1 ;;
  esac
  IFS='/' read -r -a _path_parts <<< "${path#/}"
  for part in "${_path_parts[@]}"; do
    case "$part" in
      ""|"."|"..") return 1 ;;
    esac
  done
  return 0
}

# Resolve an absolute caller path to a fixed root plus a relative path.  The
# fixed roots are selected here, never supplied by the sudo caller.  Mutating
# operations pass these values to the native openat2 helper below, so a caller
# cannot escape by replacing a checked directory with a symlink after validation.
set_allowed_path_parts() {
  local path="$1"
  lexical_absolute_path_is_safe "$path" || return 1
  ALLOWED_PATH_ROOT=""
  ALLOWED_PATH_REL=""
  case "$path" in
    /mnt/cocalc-scratch)
      ALLOWED_PATH_ROOT="/mnt/cocalc-scratch"; ALLOWED_PATH_REL="." ;;
    /mnt/cocalc-scratch/*)
      ALLOWED_PATH_ROOT="/mnt/cocalc-scratch"; ALLOWED_PATH_REL="${path#/mnt/cocalc-scratch/}" ;;
    /mnt/cocalc)
      ALLOWED_PATH_ROOT="/mnt/cocalc"; ALLOWED_PATH_REL="." ;;
    /mnt/cocalc/*)
      ALLOWED_PATH_ROOT="/mnt/cocalc"; ALLOWED_PATH_REL="${path#/mnt/cocalc/}" ;;
    /var/lib/cocalc/cocalc.img|/var/lib/cocalc/btrfs.img)
      ALLOWED_PATH_ROOT="/var/lib/cocalc"; ALLOWED_PATH_REL="${path#/var/lib/cocalc/}" ;;
    /var/lib/cocalc/star/project-host/0/cache)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/cache"; ALLOWED_PATH_REL="." ;;
    /var/lib/cocalc/star/project-host/0/cache/*)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/cache"; ALLOWED_PATH_REL="${path#/var/lib/cocalc/star/project-host/0/cache/}" ;;
    /var/lib/cocalc/star/project-host/0/secrets/rustic/rootfs-images)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/secrets/rustic"; ALLOWED_PATH_REL="rootfs-images" ;;
    /var/lib/cocalc/star/project-host/0/secrets/rustic/rootfs-images/*)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/secrets/rustic"; ALLOWED_PATH_REL="${path#/var/lib/cocalc/star/project-host/0/secrets/rustic/}" ;;
    /var/lib/cocalc/star/project-host/0/secrets/rustic/project-*.toml)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/secrets/rustic"; ALLOWED_PATH_REL="${path#/var/lib/cocalc/star/project-host/0/secrets/rustic/}" ;;
    /var/lib/cocalc/star/project-host/0/secrets/rustic/project-site-migrations/*/repo.toml)
      ALLOWED_PATH_ROOT="/var/lib/cocalc/star/project-host/0/secrets/rustic"; ALLOWED_PATH_REL="${path#/var/lib/cocalc/star/project-host/0/secrets/rustic/}" ;;
    /opt/cocalc/project-host)
      ALLOWED_PATH_ROOT="/opt/cocalc/project-host"; ALLOWED_PATH_REL="." ;;
    /opt/cocalc/project-host/*)
      ALLOWED_PATH_ROOT="/opt/cocalc/project-host"; ALLOWED_PATH_REL="${path#/opt/cocalc/project-host/}" ;;
    /opt/cocalc/container-runtime)
      ALLOWED_PATH_ROOT="/opt/cocalc/container-runtime"; ALLOWED_PATH_REL="." ;;
    /opt/cocalc/container-runtime/*)
      ALLOWED_PATH_ROOT="/opt/cocalc/container-runtime"; ALLOWED_PATH_REL="${path#/opt/cocalc/container-runtime/}" ;;
    /opt/cocalc/project-bundles)
      ALLOWED_PATH_ROOT="/opt/cocalc/project-bundles"; ALLOWED_PATH_REL="." ;;
    /opt/cocalc/project-bundles/*)
      ALLOWED_PATH_ROOT="/opt/cocalc/project-bundles"; ALLOWED_PATH_REL="${path#/opt/cocalc/project-bundles/}" ;;
    /opt/cocalc/tools)
      ALLOWED_PATH_ROOT="/opt/cocalc/tools"; ALLOWED_PATH_REL="." ;;
    /opt/cocalc/tools/*)
      ALLOWED_PATH_ROOT="/opt/cocalc/tools"; ALLOWED_PATH_REL="${path#/opt/cocalc/tools/}" ;;
    *) return 1 ;;
  esac
  return 0
}

allow_path() {
  set_allowed_path_parts "${1//\\\\:/:}"
}

require_allowed_path_parts() {
  local path="$1"
  if ! set_allowed_path_parts "$path"; then
    deny "path-not-allowed" "$path"
  fi
}

path_helper() {
  /usr/local/libexec/cocalc-runtime-storage-path-helper "$@"
}

allow_overlay_mountpoint() {
  local path="${1//\\\\:/:}"
  case "$path" in
    /mnt/cocalc/data/cache/project-roots/*|/var/lib/cocalc/star/project-host/0/cache/project-roots/*)
      ;;
    /run/cocalc/project-rootfs/*/root)
      # the path helper creates and removes /run/cocalc/project-rootfs/<id>/root
      path="$(dirname "$path")"
      [ "$path" = "/run/cocalc/project-rootfs/$(basename "$path")" ] || return 1
      ;;
    *)
      return 1
      ;;
  esac
  local base
  base="$(basename "$path")"
  # project ids are UUID-like; keep this strict to avoid broad mount targets.
  if ! echo "$base" | grep -Eq '^[0-9a-fA-F-]{32,64}$'; then
    return 1
  fi
  return 0
}

allow_privileged_delete_root() {
  local path="${1//\\\\:/:}"
  lexical_absolute_path_is_safe "$path" || return 1
  echo "$path" | grep -Eq '^/mnt/cocalc/project-[0-9a-fA-F-]{32,64}(-scratch)?$'
}

project_id_from_delete_root() {
  local root="${1//\\\\:/:}" base project_id
  allow_privileged_delete_root "$root" || return 1
  base="$(basename "$root")"
  project_id="${base#project-}"
  project_id="${project_id%-scratch}"
  is_project_uuid "$project_id" || return 1
  printf '%s\n' "$project_id"
}

attach_storage_worker_to_project() {
  local root="$1" project_id target io_class="standard"
  project_id="$(project_id_from_delete_root "$root")" || deny "storage-worker-project-invalid" "$root"
  target="$(project_cgroup "$project_id")"

  # Moving a process into an existing leaf does not mutate the hierarchy, so
  # concurrent storage helpers can safely share the global cgroup lock.
  acquire_project_storage_cgroup_shared_lock
  if project_pool_hierarchy_ready && [ -d "$target" ]; then
    require_finite_project_pool_memory_max
    printf '%s\n' "$$" > "$target/cgroup.procs"
    verify_project_pid_in_pool "$project_id" "$$" || deny "storage-worker-cgroup-mismatch" "$project_id"
    release_project_lock
    return 0
  fi
  release_project_lock

  # Repair or leaf creation changes shared hierarchy state. Recheck after
  # obtaining the exclusive lock because another helper may have repaired it.
  acquire_project_storage_cgroup_lock
  if ! project_pool_hierarchy_ready; then
    configure_project_pool_hierarchy
  fi
  require_finite_project_pool_memory_max
  if [ ! -d "$target" ]; then
    if [ -r "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}" ]; then
      io_class="$(cat "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}")"
    fi
    configure_project_cgroup \
      "$target" "$PROJECT_STORAGE_WORKER_MEMORY_MAX" "$PROJECT_STORAGE_WORKER_MEMORY_HIGH" 0 0 64 \
      100000 100000 50 100 "$io_class"
  fi
  [ -d "$target" ] || deny "storage-worker-cgroup-missing" "$target"
  printf '%s\n' "$$" > "$target/cgroup.procs"
  verify_project_pid_in_pool "$project_id" "$$" || deny "storage-worker-cgroup-mismatch" "$project_id"
  release_project_lock
}

attach_maintenance_worker() {
  local actual
  acquire_project_cgroup_lock
  configure_maintenance_cgroup
  printf '%s\n' "$$" > "${MAINTENANCE_CGROUP_DEFAULT}/cgroup.procs"
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/$$/cgroup" 2>/dev/null || true)"
  if [ "$actual" != "${MAINTENANCE_CGROUP_DEFAULT#/sys/fs/cgroup}" ]; then
    deny "maintenance-worker-cgroup-mismatch" "${actual:-missing}"
  fi
  release_project_lock
}

check_relative_delete_path() {
  local rel="$1"
  if [ -z "$rel" ]; then
    return 1
  fi
  case "$rel" in
    /*)
      return 1
      ;;
  esac
  IFS='/' read -r -a _parts <<< "$rel"
  for _part in "${_parts[@]}"; do
    case "$_part" in
      ""|"."|"..")
        return 1
        ;;
    esac
  done
  return 0
}

check_args() {
  local arg value
  for arg in "$@"; do
    if [[ "$arg" == /* ]]; then
      if ! allow_path "$arg"; then
        deny "path-not-allowed" "$arg"
      fi
      continue
    fi
    if [[ "$arg" == *=/* ]]; then
      value="${arg#*=}"
      IFS=':' read -r -a _parts <<< "$value"
      for _part in "${_parts[@]}"; do
        [ -z "$_part" ] && continue
        if [[ "$_part" == /* ]] && ! allow_path "$_part"; then
          deny "path-not-allowed" "$_part"
        fi
      done
      continue
    fi
    if [[ "$arg" == */* ]] && [[ "$arg" != -* ]]; then
      deny "relative-path-not-allowed" "$arg"
    fi
  done
}

# btrfs qgroup commands also take quota group ids ("level/id"): only a
# project's quota group (level 1, project-host project-quota-group.ts) is
# allowed besides paths, never a subvolume's own (level 0).
check_qgroup_args() {
  local arg
  local -a rest=()
  for arg in "$@"; do
    if [[ "$arg" =~ ^1/[0-9]{1,15}$ ]]; then
      continue
    fi
    rest+=("$arg")
  done
  check_args "${rest[@]}"
}

set_rustic_profile_parts() {
  local profile="$1"
  if [[ "$profile" != *.toml ]]; then
    profile="${profile}.toml"
  fi
  if ! [[ "$profile" =~ ^/mnt/cocalc/data/secrets/rustic/project-[0-9a-fA-F-]{32,64}\\.toml$|^/mnt/cocalc/data/secrets/rustic/rootfs-images/[0-9a-fA-F]{64}\\.toml$|^/mnt/cocalc/data/secrets/rustic/project-site-migrations/[0-9a-fA-F-]{32,64}/repo\\.toml$|^/var/lib/cocalc/star/project-host/0/secrets/rustic/project-[0-9a-fA-F-]{32,64}\\.toml$|^/var/lib/cocalc/star/project-host/0/secrets/rustic/rootfs-images/[0-9a-fA-F]{64}\\.toml$|^/var/lib/cocalc/star/project-host/0/secrets/rustic/project-site-migrations/[0-9a-fA-F-]{32,64}/repo\\.toml$ ]]; then
    deny "rustic-profile-path-not-allowed" "$profile"
  fi
  require_allowed_path_parts "$profile"
  RUSTIC_PROFILE_ROOT="$ALLOWED_PATH_ROOT"
  RUSTIC_PROFILE_REL="$ALLOWED_PATH_REL"
}

escape_overlay_path() {
  local path="$1"
  # Escape backslash/colon/comma for overlay mount option parsing.
  # Using sed here avoids fragile nested escaping through Python -> bash.
  printf '%s' "$path" | /usr/bin/sed -e 's/[\\\\,:]/\\\\&/g'
}

case "$cmd" in
  attach-backup-browser-cgroup)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage attach-backup-browser-cgroup <pid>" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    attach_backup_browser_pid "$1"
    release_project_lock
    ;;
  remove-backup-browser-cgroup)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage remove-backup-browser-cgroup <pid>" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    remove_backup_browser_cgroup "$1"
    release_project_lock
    ;;
  attach-host-service-cgroup)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage attach-host-service-cgroup <pid>" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    attach_host_service_pid "$1"
    release_project_lock
    ;;
  verify-host-service-cgroup)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage verify-host-service-cgroup <pid>" >&2
      exit 2
    fi
    require_host_service_pid "$1"
    host_service_cgroup_ready || deny "host-service-cgroup-not-ready" "$HOST_SERVICE_CGROUP_DEFAULT"
    actual="$(awk -F: '$1 == "0" {print $3}' "/proc/$1/cgroup" 2>/dev/null || true)"
    [ "$actual" = "${HOST_SERVICE_CGROUP_DEFAULT#/sys/fs/cgroup}" ] ||
      deny "host-service-cgroup-mismatch" "pid=$1,actual=${actual:-missing}"
    ;;
  reconcile-host-service-cgroup)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage reconcile-host-service-cgroup" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    reconcile_host_service_cgroup
    release_project_lock
    ;;
  prepare-project-startup-cgroup)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage prepare-project-startup-cgroup <project-id> <launcher-pid>" >&2
      exit 2
    fi
    project_id="$1"
    launcher_pid="$2"
    require_runtime_owned_pid "$launcher_pid"
    acquire_project_startup_cgroup_shared_lock
    if ! project_startup_cgroup_ready; then
      release_project_lock
      acquire_project_cgroup_lock
      configure_project_startup_cgroup
    fi
    printf '%s\n' "$launcher_pid" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/cgroup.procs"
    printf '%s\n' "$PROJECT_PROCESS_OOM_SCORE_ADJ" > "/proc/${launcher_pid}/oom_score_adj"
    actual_startup_cgroup="$(awk -F: '$1 == "0" {print $3}' "/proc/${launcher_pid}/cgroup" 2>/dev/null || true)"
    [ "$actual_startup_cgroup" = "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT#/sys/fs/cgroup}" ] ||
      deny "project-startup-cgroup-verification-failed" "pid=${launcher_pid},actual=${actual_startup_cgroup:-missing}"
    release_project_lock
    ;;
  prepare-project-cgroup)
    if [ "$#" -ne 11 ] && [ "$#" -ne 12 ] && [ "$#" -ne 13 ]; then
      echo "usage: cocalc-runtime-storage prepare-project-cgroup <project-id> <launcher-pid> <memory-max> <memory-high> <memory-low> <memory-swap-max> <pids-max> <cpu-quota|max> <cpu-period> <cpu-weight> <io-weight> <io-class> [<startup-io-weight>]" >&2
      exit 2
    fi
    project_id="$1"
    launcher_pid="$2"
    memory_max="$3"
    memory_high="$4"
    memory_low="$5"
    memory_swap_max="$6"
    pids_max="$7"
    cpu_quota="$8"
    cpu_period="$9"
    cpu_weight="${10}"
    io_weight="${11}"
    # Bootstrap helpers may converge before the project-host artifact. Keep
    # the old caller safe during that window by selecting the lowest class.
    io_class="${12:-standard}"
    startup_io_weight="${13:-$io_weight}"
    if ! is_project_uuid "$project_id"; then
      deny "project-id-invalid" "$project_id"
    fi
    require_runtime_owned_pid "$launcher_pid"
    # Starts operate on distinct project leaves, so they can safely share the
    # hierarchy lock. Take the exclusive repair path only when the parent
    # hierarchy has drifted or has not yet been initialized.
    acquire_project_cgroup_shared_lock
    if ! project_pool_hierarchy_ready; then
      release_project_lock
      acquire_project_cgroup_lock
      configure_project_pool_hierarchy
    fi
    require_finite_project_pool_memory_max
    pool="$(project_cgroup "$project_id")"
    configure_project_cgroup \
      "$pool" "$memory_max" "$memory_high" "$memory_low" \
      "$memory_swap_max" "$pids_max" "$cpu_quota" "$cpu_period" \
      "$cpu_weight" "$io_weight" "$io_class"
    if ! valid_positive_cgroup_limit "$startup_io_weight" || [ "$startup_io_weight" -gt 10000 ]; then
      deny "project-cgroup-io-weight-invalid" "$startup_io_weight"
    fi
    if [ -w "$pool/io.weight" ]; then
      printf 'default %s\n' "$startup_io_weight" > "$pool/io.weight"
    fi
    printf '%s\n' "$launcher_pid" > "$pool/cgroup.procs"
    printf '%s\n' "$PROJECT_PROCESS_OOM_SCORE_ADJ" > "/proc/${launcher_pid}/oom_score_adj"
    verify_project_pid_in_pool "$project_id" "$launcher_pid"
    release_project_lock
    ensure_project_network_rule "$project_id"
    ;;
  prepare-project-startup-runtime-cgroup)
    if [ "$#" -ne 13 ]; then
      echo "usage: cocalc-runtime-storage prepare-project-startup-runtime-cgroup <project-id> <launcher-pid> <memory-max> <memory-high> <memory-low> <memory-swap-max> <pids-max> <cpu-quota|max> <cpu-period> <final-cpu-weight> <final-io-weight> <io-class> <startup-io-weight>" >&2
      exit 2
    fi
    project_id="$1"
    launcher_pid="$2"
    memory_max="$3"
    memory_high="$4"
    memory_low="$5"
    memory_swap_max="$6"
    pids_max="$7"
    cpu_quota="$8"
    cpu_period="$9"
    final_cpu_weight="${10}"
    final_io_weight="${11}"
    io_class="${12}"
    startup_io_weight="${13}"
    if ! is_project_uuid "$project_id"; then
      deny "project-id-invalid" "$project_id"
    fi
    require_runtime_owned_pid "$launcher_pid"
    if ! valid_positive_cgroup_limit "$startup_io_weight" || [ "$startup_io_weight" -gt 10000 ]; then
      deny "project-cgroup-io-weight-invalid" "$startup_io_weight"
    fi
    acquire_project_cgroup_shared_lock
    if ! project_pool_hierarchy_ready || ! project_startup_cgroup_ready; then
      release_project_lock
      acquire_project_cgroup_lock
      configure_project_pool_hierarchy
    fi
    require_finite_project_pool_memory_max
    pool="$(project_cgroup "$project_id")"
    startup_pool="$(project_startup_runtime_cgroup "$project_id")"
    if [ -d "$startup_pool" ] && project_cgroup_has_processes "$startup_pool"; then
      deny "project-startup-runtime-already-active" "$project_id"
    fi
    configure_project_cgroup \
      "$pool" "$memory_max" "$memory_high" "$memory_low" \
      "$memory_swap_max" "$pids_max" "$cpu_quota" "$cpu_period" \
      "$final_cpu_weight" "$final_io_weight" "$io_class"
    configure_project_startup_runtime_leaf \
      "$startup_pool" "$memory_max" "$memory_high" "$memory_low" \
      "$memory_swap_max" "$pids_max" "$cpu_quota" "$cpu_period" \
      "$PROJECT_STARTUP_CGROUP_CPU_WEIGHT" "$startup_io_weight" "$io_class"
    printf '%s\n' "$launcher_pid" > "$startup_pool/cgroup.procs"
    printf '%s\n' "$PROJECT_PROCESS_OOM_SCORE_ADJ" > "/proc/${launcher_pid}/oom_score_adj"
    verify_project_pid_in_startup_runtime "$project_id" "$launcher_pid"
    # The launcher cannot exec Podman until this helper returns. Mark it as
    # active first so concurrent finalization cannot release the reservation
    # between the active-start check and applying the reduced pool ceiling.
    reserve_project_startup_io_capacity
    release_project_lock
    # This also repairs the startup deny rule before the launcher can exec.
    ensure_project_network_rule "$project_id"
    ;;
  enter-project-cgroup)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage enter-project-cgroup <project-id> <launcher-pid>" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    configure_project_pool_hierarchy
    require_finite_project_pool_memory_max
    attach_project_launcher "$1" "$2"
    release_project_lock
    ;;
  supervise-project-job)
    if [ "$#" -ne 4 ] || ! is_project_uuid "$1" || ! is_project_uuid "$2"; then
      echo "usage: cocalc-runtime-storage supervise-project-job <project-id> <job-id> <owner-pid> <timeout-ms>" >&2
      exit 2
    fi
    require_runtime_owned_pid "$3"
    exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
      /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job run "$@"
    ;;
  reap-project-jobs)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage reap-project-jobs" >&2
      exit 2
    fi
    exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
      /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job reap
    ;;
  confirm-project-job-cleanup)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage confirm-project-job-cleanup" >&2
      exit 2
    fi
    exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
      /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job confirm-cleanup
    ;;
  verify-project-pool)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage verify-project-pool <project-id> <pid>" >&2
      exit 2
    fi
    # Container init uses a subordinate UID under rootless keep-id. This is a
    # read-only containment check, so only require a live PID here.
    require_live_pid "$2"
    verify_project_pid_in_pool "$1" "$2"
    ;;
  attach-project-cgroup)
    if [ "$#" -ne 11 ] && [ "$#" -ne 12 ]; then
      echo "usage: cocalc-runtime-storage attach-project-cgroup <project-id> <podman-netns-path|-> <memory-max> <memory-high> <memory-low> <memory-swap-max> <pids-max> <cpu-quota|max> <cpu-period> <cpu-weight> <io-weight> <io-class>" >&2
      exit 2
    fi
    project_id="$1"
    netns_path="$2"
    memory_max="$3"
    memory_high="$4"
    memory_low="$5"
    memory_swap_max="$6"
    pids_max="$7"
    cpu_quota="$8"
    cpu_period="$9"
    cpu_weight="${10}"
    io_weight="${11}"
    io_class="${12:-standard}"
    if ! is_project_uuid "$project_id"; then
      deny "project-id-invalid" "$project_id"
    fi
    if [ "$netns_path" != "-" ]; then
      case "$netns_path" in
        /mnt/cocalc/data/tmp/cocalc-podman-runtime-*/netns/netns-*|/run/user/*/netns/netns-*) ;;
        *) deny "podman-netns-path-invalid" "$netns_path" ;;
      esac
    fi
    acquire_project_cgroup_lock
    configure_project_pool_hierarchy
    require_finite_project_pool_memory_max
    pool="$(project_cgroup "$project_id")"
    configure_project_cgroup \
      "$pool" "$memory_max" "$memory_high" "$memory_low" \
      "$memory_swap_max" "$pids_max" "$cpu_quota" "$cpu_period" \
      "$cpu_weight" "$io_weight" "$io_class"
    release_project_lock
    # Process discovery and migration can be slow for a project with a very
    # large process tree. The cgroup now exists with its final limits, so keep
    # that work outside the global hierarchy lock; cleanup races are harmless
    # because these attachments are already best effort.
    while IFS= read -r conmon_pid; do
      attach_pid_tree_to_project_pool_storage "$conmon_pid" "$pool" || true
    done < <(find_project_conmon_pids "$project_id")
    if [ "$netns_path" != "-" ]; then
      while IFS= read -r pasta_pid; do
        attach_pid_to_project_pool_storage "$pasta_pid" "$pool" || true
        apply_pasta_resource_limits "$pasta_pid"
      done < <(find_pasta_pids_for_netns "$netns_path")
    fi
    ;;
  attach-prepared-project-runtime)
    if [ "$#" -ne 2 ] && [ "$#" -ne 4 ] && [ "$#" -ne 5 ] && [ "$#" -ne 6 ]; then
      echo "usage: cocalc-runtime-storage attach-prepared-project-runtime <project-id> <podman-netns-path|-> [<init-pid> <conmon-pid> [<final-cpu-weight> [<final-io-weight>]]]" >&2
      exit 2
    fi
    project_id="$1"
    netns_path="$2"
    init_pid="${3:-}"
    conmon_pid="${4:-}"
    final_cpu_weight="${5:-}"
    final_io_weight="${6:-}"
    if ! is_project_uuid "$project_id"; then
      deny "project-id-invalid" "$project_id"
    fi
    if [ "$netns_path" != "-" ]; then
      case "$netns_path" in
        /mnt/cocalc/data/tmp/cocalc-podman-runtime-*/netns/netns-*|/run/user/*/netns/netns-*) ;;
        *) deny "podman-netns-path-invalid" "$netns_path" ;;
      esac
    fi
    # The pre-exec launcher creates this leaf and applies its final policy
    # before Podman starts. Do not repeat global hierarchy convergence here:
    # concurrent starts otherwise serialize on the global cgroup lock.
    require_finite_project_pool_memory_max
    pool="$(project_cgroup "$project_id")"
    [ -d "$pool" ] || deny "project-cgroup-missing" "$pool"
    if [ -n "$init_pid" ]; then
      # The enhanced caller obtains these PIDs from one Podman inspect. Check
      # identity and ownership before using them so an untrusted PID can never
      # be migrated into another project's cgroup.
      require_live_pid "$init_pid"
      require_runtime_owned_pid "$conmon_pid"
      conmon_exe="$(readlink -f "/proc/${conmon_pid}/exe" 2>/dev/null || true)"
      is_trusted_conmon_executable "$conmon_exe" ||
        deny "project-conmon-executable-invalid" "pid=${conmon_pid},exe=${conmon_exe:-missing}"
      conmon_cmdline="$(tr '\\0' ' ' < "/proc/${conmon_pid}/cmdline" 2>/dev/null || true)"
      case " $conmon_cmdline " in
        *" -n project-${project_id} "*) ;;
        *) deny "project-conmon-name-mismatch" "pid=${conmon_pid},project=${project_id}" ;;
      esac
      startup_pool="$(project_startup_runtime_cgroup "$project_id")"
      if [ -d "$startup_pool" ]; then
        move_project_startup_runtime_to_pool "$project_id" "$pool"
        release_project_startup_io_capacity
      fi
      # Podman 4 may move conmon and init from the prepared leaf into a
      # transient user-systemd scope even with container cgroups disabled.
      # Always fall back to the trusted conmon process tree when draining the
      # prepared leaf did not establish final containment.
      if ! project_pid_is_in_pool "$project_id" "$init_pid" ||
        ! project_pid_is_in_pool "$project_id" "$conmon_pid"; then
        attach_pid_tree_to_project_pool_storage "$conmon_pid" "$pool" || true
      fi
    else
      # Compatibility with project-host versions deployed before helper v18.
      while IFS= read -r discovered_conmon_pid; do
        attach_pid_tree_to_project_pool_storage "$discovered_conmon_pid" "$pool" || true
      done < <(find_project_conmon_pids "$project_id")
    fi
    if [ "$netns_path" != "-" ]; then
      while IFS= read -r pasta_pid; do
        attach_pid_to_project_pool_storage "$pasta_pid" "$pool" || true
        apply_pasta_resource_limits "$pasta_pid"
      done < <(find_pasta_pids_for_netns "$netns_path")
    fi
    if [ -n "$init_pid" ]; then
      verify_project_pid_in_pool "$project_id" "$init_pid" ||
        deny "project-cgroup-verification-failed" "pid=${init_pid},project=${project_id}"
      verify_project_pid_in_pool "$project_id" "$conmon_pid" ||
        deny "project-cgroup-verification-failed" "pid=${conmon_pid},project=${project_id}"
    fi
    if [ -n "$final_cpu_weight" ]; then
      if ! valid_positive_cgroup_limit "$final_cpu_weight" || [ "$final_cpu_weight" -gt 10000 ]; then
        deny "project-cgroup-cpu-weight-invalid" "$final_cpu_weight"
      fi
      printf '%s\n' "$final_cpu_weight" > "$pool/cpu.weight"
      actual_cpu_weight="$(cat "$pool/cpu.weight" 2>/dev/null || true)"
      [ "$actual_cpu_weight" = "$final_cpu_weight" ] ||
        deny "project-cgroup-cpu-weight-mismatch" "expected=${final_cpu_weight},actual=${actual_cpu_weight:-missing}"
    fi
    if [ -n "$final_io_weight" ]; then
      if ! valid_positive_cgroup_limit "$final_io_weight" || [ "$final_io_weight" -gt 10000 ]; then
        deny "project-cgroup-io-weight-invalid" "$final_io_weight"
      fi
      if [ -w "$pool/io.weight" ]; then
        printf 'default %s\n' "$final_io_weight" > "$pool/io.weight"
        actual_io_weight="$(awk '$1 == "default" {print $2; exit}' "$pool/io.weight" 2>/dev/null || true)"
        [ "$actual_io_weight" = "$final_io_weight" ] ||
          deny "project-cgroup-io-weight-mismatch" "expected=${final_io_weight},actual=${actual_io_weight:-missing}"
      fi
    fi
    # Only verified startup finalization opens managed-job admission. Resource
    # reconciliation must not clear a stopping/failed-cleanup generation.
    if [ -n "$init_pid" ]; then
      /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
        /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job activate "$project_id" "$init_pid"
    fi
    ;;
  finish-project-startup-cgroup)
    if [ "$#" -ne 2 ]; then
      echo "usage: cocalc-runtime-storage finish-project-startup-cgroup <project-id> <cpu-weight>" >&2
      exit 2
    fi
    project_id="$1"
    cpu_weight="$2"
    if ! is_project_uuid "$project_id"; then
      deny "project-id-invalid" "$project_id"
    fi
    if ! valid_positive_cgroup_limit "$cpu_weight" || [ "$cpu_weight" -gt 10000 ]; then
      deny "project-cgroup-cpu-weight-invalid" "$cpu_weight"
    fi
    pool="$(project_cgroup "$project_id")"
    [ -d "$pool" ] || deny "project-cgroup-missing" "$pool"
    printf '%s\n' "$cpu_weight" > "$pool/cpu.weight"
    actual_cpu_weight="$(cat "$pool/cpu.weight" 2>/dev/null || true)"
    [ "$actual_cpu_weight" = "$cpu_weight" ] ||
      deny "project-cgroup-cpu-weight-mismatch" "expected=${cpu_weight},actual=${actual_cpu_weight:-missing}"
    ;;
  verify-project-io-limits)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage verify-project-io-limits <project-id> <io-class>" >&2
      exit 2
    fi
    fields="$(project_io_policy_fields "$2")" || deny "project-io-policy-invalid" "$2"
    IFS=$'\t' read -r io_mode io_mountpoint _pool_rbps _pool_wbps _pool_riops _pool_wiops rbps wbps riops wiops _weight io_class _policy_version _policy_profile _capacity_source _capacity_mode <<< "$fields"
    if [ "$io_mode" = "enforce" ]; then
      acquire_project_io_reservation_shared_lock
      pool_scope="$(current_project_pool_io_scope)"
      verify_io_max "$PROJECT_POOL_CGROUP_DEFAULT" "$pool_scope"
      release_project_io_reservation_lock
      verify_io_max "$(project_cgroup "$1")" "$io_class" "$io_class"
    fi
    ;;
  verify-project-io-policy)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage verify-project-io-policy" >&2
      exit 2
    fi
    fields="$(project_io_policy_fields standard)" || deny "project-io-policy-invalid" "pool"
    IFS=$'\t' read -r io_mode io_mountpoint pool_rbps pool_wbps pool_riops pool_wiops _leaf_rbps _leaf_wbps _leaf_riops _leaf_wiops _weight _class policy_version policy_profile capacity_source capacity_mode <<< "$fields"
    if [ "$io_mode" = "enforce" ]; then
      acquire_project_io_reservation_shared_lock
      pool_scope="$(current_project_pool_io_scope)"
      verify_io_max "$PROJECT_POOL_CGROUP_DEFAULT" "$pool_scope"
      release_project_io_reservation_lock
      verify_io_max "$MAINTENANCE_CGROUP_DEFAULT" "maintenance"
    fi
    ;;
  project-io-status)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage project-io-status" >&2
      exit 2
    fi
    fields="$(project_io_policy_fields standard)" || deny "project-io-policy-invalid" "status"
    IFS=$'\t' read -r io_mode io_mountpoint pool_rbps pool_wbps pool_riops pool_wiops _rest <<< "$fields"
    policy_status="$(project_io_policy_status)" || deny "project-io-policy-invalid" "status"
    acquire_project_io_reservation_shared_lock
    pool_scope="$(current_project_pool_io_scope)"
    startup_runtime_active_count="$(project_startup_runtime_active_count)"
    pressure_protection_enabled="false"
    project_io_pressure_protection_enabled && pressure_protection_enabled="true"
    if [ "$io_mode" = "enforce" ]; then
      verify_io_max "$PROJECT_POOL_CGROUP_DEFAULT" "$pool_scope"
    fi
    release_project_io_reservation_lock
    pool_io_max="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/io.max" 2>/dev/null || true)"
    pool_pressure="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/io.pressure" 2>/dev/null || true)"
    legacy_processes="$(cat "$(project_legacy_cgroup)/cgroup.procs" 2>/dev/null || true)"
    pool_io_weight="$(cat "${PROJECT_POOL_CGROUP_DEFAULT}/io.weight" 2>/dev/null || true)"
    maintenance_io_max="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/io.max" 2>/dev/null || true)"
    maintenance_pressure="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/io.pressure" 2>/dev/null || true)"
    maintenance_io_weight="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/io.weight" 2>/dev/null || true)"
    maintenance_processes="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/cgroup.procs" 2>/dev/null || true)"
    maintenance_cpu_max="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/cpu.max" 2>/dev/null || true)"
    maintenance_memory_high="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/memory.high" 2>/dev/null || true)"
    maintenance_memory_max="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/memory.max" 2>/dev/null || true)"
    maintenance_pids_max="$(cat "${MAINTENANCE_CGROUP_DEFAULT}/pids.max" 2>/dev/null || true)"
    /usr/bin/python3 - "$policy_status" "$pool_io_max" "$pool_io_weight" "$pool_pressure" "$legacy_processes" "$maintenance_io_max" "$maintenance_io_weight" "$maintenance_pressure" "$maintenance_processes" "$maintenance_cpu_max" "$maintenance_memory_high" "$maintenance_memory_max" "$maintenance_pids_max" "$pool_scope" "$startup_runtime_active_count" "$pressure_protection_enabled" <<'PY'
import json
import sys

(
    status_json,
    io_max,
    io_weight,
    pressure,
    legacy,
    maintenance_io_max,
    maintenance_io_weight,
    maintenance_pressure,
    maintenance_processes,
    maintenance_cpu_max,
    maintenance_memory_high,
    maintenance_memory_max,
    maintenance_pids_max,
    pool_scope,
    startup_runtime_active_count,
    pressure_protection_enabled,
) = sys.argv[1:]
result = json.loads(status_json)
discovery_error = result.pop("discovery_error", None)
if discovery_error:
    result["capability"] = "unsupported"
    result["capability_reason"] = discovery_error
elif result["policy_mode"] == "enforce":
    result["capability"] = "validated"
else:
    result["capability"] = "available"

pressure_values = {}
def parse_pressure(raw, prefix):
    values_out = {}
    for row in raw.splitlines():
        columns = row.split()
        if not columns:
            continue
        kind = columns[0]
        values = dict(
            column.split("=", 1)
            for column in columns[1:]
            if "=" in column
        )
        if "avg10" in values:
            values_out[f"{prefix}{kind}_percent"] = float(values["avg10"])
        if "total" in values:
            values_out[f"{prefix}{kind}_total"] = int(values["total"])
    return values_out

pressure_values.update(parse_pressure(pressure, "pressure_"))
maintenance_pressure_values = parse_pressure(
    maintenance_pressure, "maintenance_pressure_"
)

result.update({
    "pool_cgroup": "/sys/fs/cgroup/cocalc-project-pool",
    "pool_io_max": io_max.strip(),
    "pool_io_weight": io_weight.strip(),
    "pool_limit_scope": pool_scope,
    "startup_runtime_active_count": int(startup_runtime_active_count),
    "pressure_protection_enabled": pressure_protection_enabled == "true",
    "legacy_process_count": len(legacy.split()),
    "maintenance_cgroup": "/sys/fs/cgroup/cocalc-maintenance",
    "maintenance_io_max": maintenance_io_max.strip(),
    "maintenance_io_weight": maintenance_io_weight.strip(),
    "maintenance_process_count": len(maintenance_processes.split()),
    "maintenance_cpu_max": maintenance_cpu_max.strip(),
    "maintenance_memory_high": maintenance_memory_high.strip(),
    "maintenance_memory_max": maintenance_memory_max.strip(),
    "maintenance_pids_max": maintenance_pids_max.strip(),
    **pressure_values,
    **maintenance_pressure_values,
})
print(json.dumps(result, separators=(",", ":")))
PY
    ;;
  reconcile-project-io-policy)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage reconcile-project-io-policy" >&2
      exit 2
    fi
    reconcile_project_io_policy
    ;;
  set-project-pool-pressure-mode)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage set-project-pool-pressure-mode <normal|protect>" >&2
      exit 2
    fi
    set_project_pool_pressure_mode "$1"
    ;;
  verify-project-network-limits)
    if [ "$#" -ne 1 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage verify-project-network-limits <project-id>" >&2
      exit 2
    fi
    verify_project_network_limits "$1"
    ;;
  reconcile-project-network-limits)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage reconcile-project-network-limits" >&2
      exit 2
    fi
    reconcile_project_network_limits
    ;;
  prepare-project-network-policy)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage prepare-project-network-policy <project-id> <normal|disabled>" >&2
      exit 2
    fi
    # Startup has not created the project cgroup yet. Persisting the policy is
    # sufficient: prepare-project-startup-runtime-cgroup installs its rule
    # before the launcher can exec Podman.
    set_project_network_policy "$1" "$2"
    ;;
  set-project-network-policy)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage set-project-network-policy <project-id> <normal|disabled>" >&2
      exit 2
    fi
    set_project_network_policy "$1" "$2"
    reconcile_project_network_limits
    ;;
  verify-project-network-policy)
    if [ "$#" -ne 2 ] || ! is_project_uuid "$1"; then
      echo "usage: cocalc-runtime-storage verify-project-network-policy <project-id> <normal|disabled>" >&2
      exit 2
    fi
    actual="$(project_network_policy "$1")"
    if [ "$actual" != "$2" ]; then
      echo "project network policy mismatch: expected=$2 actual=$actual" >&2
      exit 1
    fi
    verify_project_network_limits "$1"
    ;;
  set-current-exam-run)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage set-current-exam-run <run-id>" >&2
      exit 2
    fi
    set_current_exam_run "$1"
    ;;
  clear-current-exam-run)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage clear-current-exam-run <run-id>" >&2
      exit 2
    fi
    clear_current_exam_run "$1"
    ;;
  reconcile-project-pool-memory)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage reconcile-project-pool-memory" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    configure_project_pool_hierarchy
    require_finite_project_pool_memory_max
    release_project_lock
    ;;
  poweroff-exam-host)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage poweroff-exam-host <run-id>" >&2
      exit 2
    fi
    poweroff_exam_host "$1"
    ;;
  cleanup-project-cgroup)
    if [ "$#" -ne 1 ] || ! is_project_uuid "$1"; then
      deny "project-id-invalid" "${1:-missing}"
    fi
    acquire_project_cgroup_lock
    /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
      /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job begin-stop-locked "$1"
    pool="$(project_cgroup "$1")"
    startup_pool="$(project_startup_runtime_cgroup "$1")"
    if [ -d "$startup_pool" ]; then
      if [ -w "$startup_pool/cgroup.kill" ]; then
        printf '1\n' > "$startup_pool/cgroup.kill" 2>/dev/null || true
      fi
      for _attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        rmdir "$startup_pool" 2>/dev/null && break
        sleep 0.1
      done
      if [ -d "$startup_pool" ]; then
        deny "project-startup-runtime-cleanup-failed" "$1"
      fi
      release_project_startup_io_capacity
    fi
    /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
      /usr/bin/python3 -I /usr/local/libexec/cocalc-managed-project-job cleanup-locked "$1"
    release_project_lock
    # Periodic reconciliation removes the now-stale socket-cgroup rules.
    # Avoid a global foreground nftables lock and start/stop deletion races.
    ;;
  attach-pasta-cgroups)
    if [ "$#" -ne 0 ]; then
      echo "usage: cocalc-runtime-storage attach-pasta-cgroups" >&2
      exit 2
    fi
    acquire_project_cgroup_lock
    configure_project_pool_hierarchy
    pool="$(project_legacy_cgroup)"
    while IFS= read -r pasta_pid; do
      actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pasta_pid}/cgroup" 2>/dev/null || true)"
      case "$actual" in
        "$(project_pool_relative_path)/project-"*) ;;
        *) attach_pid_to_project_pool_storage "$pasta_pid" "$pool" || true ;;
      esac
    done < <(find_pasta_pids)
    release_project_lock
    reconcile_project_network_limits
    ;;
  btrfs|btrfs-maintenance)
    # The path helper allows only the command shapes callers use and pins
    # every path operand without following symlinks.
    if [ "$cmd" = "btrfs-maintenance" ]; then
      attach_maintenance_worker
    fi
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper btrfs "$@"
    ;;
  mkfs.btrfs)
    if [ "$#" -ne 1 ]; then
      deny "mkfs-btrfs-args-invalid" "$*"
    fi
    require_allowed_path_parts "$1"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper mkfs-btrfs --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL"
    ;;
  mount-overlay-project)
    # Optional: --idmap <uid> mounts the upper through an idmapped view.
    idmap_args=()
    if [ "${1:-}" = "--idmap" ] && [ "$#" -ge 2 ]; then
      idmap_args=(--idmap "$2")
      shift 2
    fi
    if [ "$#" -ne 4 ]; then
      echo "usage: cocalc-runtime-storage mount-overlay-project [--idmap <uid>] <lowerdir> <upperdir> <workdir> <merged>" >&2
      exit 2
    fi
    lowerdir="$1"
    upperdir="$2"
    workdir="$3"
    merged="$4"
    if ! allow_overlay_mountpoint "$merged"; then
      deny "overlay-mountpoint-not-allowed" "$merged"
    fi
    require_allowed_path_parts "$lowerdir"
    lower_root="$ALLOWED_PATH_ROOT"
    lower_rel="$ALLOWED_PATH_REL"
    require_allowed_path_parts "$upperdir"
    upper_root="$ALLOWED_PATH_ROOT"
    upper_rel="$ALLOWED_PATH_REL"
    require_allowed_path_parts "$workdir"
    work_root="$ALLOWED_PATH_ROOT"
    work_rel="$ALLOWED_PATH_REL"
    if [ "$merged" = "/run/cocalc/project-rootfs/$(basename "$(dirname "$merged")")/root" ]; then
      merged_root="/run/cocalc/project-rootfs"
      merged_rel="$(basename "$(dirname "$merged")")/root"
    else
      require_allowed_path_parts "$merged"
      merged_root="$ALLOWED_PATH_ROOT"
      merged_rel="$ALLOWED_PATH_REL"
    fi
    # Use the xattr-capable OverlayFS mode:
    # - metacopy=on avoids copying full file contents into upperdir for
    #   metadata-only changes, which keeps environment overlays smaller.
    # - redirect_dir=on makes lowerdir-backed directory renames behave normally
    #   instead of forcing expensive EXDEV-style fallbacks.
    # - index=off keeps the upperdir portable across hosts / equivalent lowers.
    #   With index=on, overlayfs stamps trusted.overlay.origin onto the upper
    #   root itself, which makes the entire upperdir fail to remount against a
    #   replaced-but-equivalent lower tree with "Stale file handle".
    # Tradeoff: copied-up lower hardlinks may lose hardlink identity, but that
    # is preferable to making project RootFS deltas non-portable.
    # Backup/restore of project overlay data must still preserve
    # trusted.overlay.* xattrs via the dedicated privileged rustic wrapper path.
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      mount-overlay-project \
      --lower-root "$lower_root" --lower-path "$lower_rel" \
      --upper-root "$upper_root" --upper-path "$upper_rel" \
      --work-root "$work_root" --work-path "$work_rel" \
      --merged-root "$merged_root" --merged-path "$merged_rel" \
      "${idmap_args[@]}"
    ;;
  project-view)
    # Idmapped views of a project's dirs for a separate runtime uid; the path
    # helper validates the project id, kind, uid and source.
    sub="${1:-}"
    shift || true
    case "$sub" in
      probe)
        # Capability probe: callers gate separate mode on this output, never
        # on HELPER_SCHEMA_VERSION. No side effects.
        if [ "$#" -ne 0 ]; then
          echo "usage: cocalc-runtime-storage project-view probe" >&2
          exit 2
        fi
        echo "project-view:1 overlay-idmap:1"
        exit 0
        ;;
      mount)
        if [ "$#" -ne 4 ]; then
          echo "usage: cocalc-runtime-storage project-view mount <project-id> <kind> <uid> <source>" >&2
          exit 2
        fi
        require_allowed_path_parts "$4"
        exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
          project-view-mount --project "$1" --kind "$2" --uid "$3" \
          --source-root "$ALLOWED_PATH_ROOT" --source-path "$ALLOWED_PATH_REL"
        ;;
      umount)
        if [ "$#" -ne 1 ]; then
          echo "usage: cocalc-runtime-storage project-view umount <project-id>" >&2
          exit 2
        fi
        exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
          project-view-umount --project "$1"
        ;;
      harden)
        if [ "$#" -ne 0 ]; then
          echo "usage: cocalc-runtime-storage project-view harden" >&2
          exit 2
        fi
        exec /usr/local/libexec/cocalc-runtime-storage-path-helper project-view-harden
        ;;
      gc)
        if [ "$#" -gt 1 ]; then
          echo "usage: cocalc-runtime-storage project-view gc [<project-id>,...]" >&2
          exit 2
        fi
        exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
          project-view-gc --keep "${1:-}"
        ;;
      *)
        echo "usage: cocalc-runtime-storage project-view probe|mount|umount|gc|harden ..." >&2
        exit 2
        ;;
    esac
    ;;
  umount-overlay-project)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage umount-overlay-project <merged>" >&2
      exit 2
    fi
    merged="$1"
    if ! allow_overlay_mountpoint "$merged"; then
      deny "overlay-mountpoint-not-allowed" "$merged"
    fi
    if [ "$merged" = "/run/cocalc/project-rootfs/$(basename "$(dirname "$merged")")/root" ]; then
      merged_root="/run/cocalc/project-rootfs"
      merged_rel="$(basename "$(dirname "$merged")")/root"
    else
      require_allowed_path_parts "$merged"
      merged_root="$ALLOWED_PATH_ROOT"
      merged_rel="$ALLOWED_PATH_REL"
    fi
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      umount-overlay-project \
      --merged-root "$merged_root" --merged-path "$merged_rel"
    ;;
  mknod)
    if [ "$#" -ne 5 ] || [ "$1" != "-m660" ] || [ "$3" != "b" ] || [ "$4" != "7" ]; then
      deny "mknod-args-invalid" "$*"
    fi
    if ! echo "$2" | grep -Eq '^/dev/loop[0-9]+$' || ! echo "$5" | grep -Eq '^[0-9]+$'; then
      deny "mknod-loop-invalid" "$*"
    fi
    exec /usr/bin/mknod "$@"
    ;;
  chown)
    if [ "$#" -lt 2 ]; then
      deny "chown-args-invalid" "$*"
    fi
    owner="$1"
    shift
    case "$owner" in
      *:*) owner_user="${owner%%:*}"; owner_group="${owner#*:}" ;;
      *) deny "chown-owner-invalid" "$owner" ;;
    esac
    if echo "$owner_user" | grep -Eq '^[0-9]+$'; then
      owner_uid="$owner_user"
    else
      owner_uid="$(id -u "$owner_user" 2>/dev/null || true)"
    fi
    if echo "$owner_group" | grep -Eq '^[0-9]+$'; then
      owner_gid="$owner_group"
    else
      owner_gid="$(getent group "$owner_group" | cut -d: -f3 || true)"
    fi
    if ! echo "$owner_uid" | grep -Eq '^[0-9]+$' || ! echo "$owner_gid" | grep -Eq '^[0-9]+$'; then
      deny "chown-owner-invalid" "$owner"
    fi
    runtime_uid="$(id -u "$RUNTIME_USER")"
    runtime_gid="$(id -g "$RUNTIME_USER")"
    if [ "$owner_uid" != "$runtime_uid" ] || [ "$owner_gid" != "$runtime_gid" ]; then
      deny "chown-owner-not-runtime-user" "$owner"
    fi
    for path in "$@"; do
      require_allowed_path_parts "$path"
      path_helper chown --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL" --uid "$owner_uid" --gid "$owner_gid"
    done
    ;;
  chmod)
    if [ "$#" -lt 2 ] || ! echo "$1" | grep -Eq '^([0-7]{3}|0[0-7]{3})$'; then
      deny "chmod-args-invalid" "$*"
    fi
    mode="$1"
    shift
    for path in "$@"; do
      require_allowed_path_parts "$path"
      path_helper chmod --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL" --mode "$mode"
    done
    ;;
  chattr)
    if [ "$#" -ne 2 ] || [ "$1" != "+C" ]; then
      deny "chattr-args-invalid" "$*"
    fi
    require_allowed_path_parts "$2"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper chattr-cow --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL"
    ;;
  truncate)
    if [ "$#" -ne 3 ] || [ "$1" != "-s" ]; then
      deny "truncate-args-invalid" "$*"
    fi
    length="$(numfmt --from=iec "$2" 2>/dev/null || true)"
    if ! echo "$length" | grep -Eq '^[0-9]+$'; then
      deny "truncate-length-invalid" "$2"
    fi
    require_allowed_path_parts "$3"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper truncate --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL" --length "$length"
    ;;
  mkdir)
    recursive=false
    if [ "${1:-}" = "-p" ]; then
      recursive=true
      shift
    fi
    if [ "$#" -lt 1 ]; then
      deny "mkdir-args-invalid" "$*"
    fi
    for path in "$@"; do
      require_allowed_path_parts "$path"
      if [ "$ALLOWED_PATH_REL" = "." ]; then
        if [ "$recursive" = true ] && [ -d "$ALLOWED_PATH_ROOT" ]; then
          continue
        fi
        deny "mkdir-root-not-allowed" "$path"
      fi
      helper_args=(mkdir --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL" --mode 0755)
      if [ "$recursive" = true ]; then
        helper_args+=(--recursive)
      fi
      path_helper "${helper_args[@]}"
    done
    ;;
  mv)
    if [ "$#" -ne 2 ]; then
      deny "mv-args-invalid" "$*"
    fi
    require_allowed_path_parts "$1"
    source_root="$ALLOWED_PATH_ROOT"
    source_rel="$ALLOWED_PATH_REL"
    require_allowed_path_parts "$2"
    if [ "$source_root" != "$ALLOWED_PATH_ROOT" ]; then
      deny "mv-cross-root-not-allowed" "$1 -> $2"
    fi
    if [ "$source_rel" = "." ] || [ "$ALLOWED_PATH_REL" = "." ]; then
      deny "mv-root-not-allowed" "$1 -> $2"
    fi
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper rename --root "$source_root" --path "$source_rel" --dest "$ALLOWED_PATH_REL"
    ;;
  rm)
    recursive=false
    force=false
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -rf|-fr)
          recursive=true; force=true; shift ;;
        -r|-R|--recursive)
          recursive=true; shift ;;
        -f|--force)
          force=true; shift ;;
        --)
          shift; break ;;
        -*)
          deny "rm-option-invalid" "$1" ;;
        *)
          break ;;
      esac
    done
    if [ "$#" -lt 1 ]; then
      deny "rm-args-invalid" "$*"
    fi
    for path in "$@"; do
      require_allowed_path_parts "$path"
      if [ "$ALLOWED_PATH_REL" = "." ]; then
        deny "rm-root-not-allowed" "$path"
      fi
      helper_args=(rm --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL")
      if [ "$recursive" = true ]; then helper_args+=(--recursive); fi
      if [ "$force" = true ]; then helper_args+=(--force); fi
      path_helper "${helper_args[@]}"
    done
    ;;
  sandbox-rm)
    if [ "$#" -lt 2 ]; then
      echo "usage: cocalc-runtime-storage sandbox-rm <root> <relative-path> [--recursive] [--force]" >&2
      exit 2
    fi
    root="$1"
    rel="$2"
    shift 2
    check_args "$root"
    if ! allow_privileged_delete_root "$root"; then
      deny "sandbox-delete-root-not-allowed" "$root"
    fi
    if ! check_relative_delete_path "$rel"; then
      deny "sandbox-delete-path-invalid" "$rel"
    fi
    attach_storage_worker_to_project "$root"
    project_rel="${root#/mnt/cocalc/}"
    helper=(/usr/local/libexec/cocalc-runtime-storage-path-helper rm --root /mnt/cocalc --path "${project_rel}/${rel}")
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --recursive|--force)
          helper+=("$1")
          ;;
        *)
          deny "sandbox-delete-option-invalid" "$1"
          ;;
      esac
      shift
    done
    exec "${helper[@]}"
    ;;
  sandbox-rmdir)
    if [ "$#" -lt 2 ]; then
      echo "usage: cocalc-runtime-storage sandbox-rmdir <root> <relative-path> [--recursive]" >&2
      exit 2
    fi
    root="$1"
    rel="$2"
    shift 2
    check_args "$root"
    if ! allow_privileged_delete_root "$root"; then
      deny "sandbox-delete-root-not-allowed" "$root"
    fi
    if ! check_relative_delete_path "$rel"; then
      deny "sandbox-delete-path-invalid" "$rel"
    fi
    attach_storage_worker_to_project "$root"
    project_rel="${root#/mnt/cocalc/}"
    helper=(/usr/local/libexec/cocalc-runtime-storage-path-helper rmdir --root /mnt/cocalc --path "${project_rel}/${rel}")
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --recursive)
          helper+=("$1")
          ;;
        *)
          deny "sandbox-delete-option-invalid" "$1"
          ;;
      esac
      shift
    done
    exec "${helper[@]}"
    ;;
  copy-tree-preserve)
    if [ "$#" -ne 2 ]; then
      echo "usage: cocalc-runtime-storage copy-tree-preserve <src> <dest>" >&2
      exit 2
    fi
    src="$1"
    dest="$2"
    require_allowed_path_parts "$src"
    source_root="$ALLOWED_PATH_ROOT"
    source_rel="$ALLOWED_PATH_REL"
    require_allowed_path_parts "$dest"
    # Do not preserve hardlinks when copying from a merged overlayfs view.
    # Rsync's -H inference can misidentify unrelated files as hardlinked when
    # inode identity comes from overlayfs, which corrupts published child
    # RootFS trees.
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      copy-tree-preserve \
      --root "$source_root" \
      --path "$source_rel" \
      --dest-root "$ALLOWED_PATH_ROOT" \
      --dest "$ALLOWED_PATH_REL"
    ;;
  copy-tree-reflink)
    if [ "$#" -ne 2 ]; then
      echo "usage: cocalc-runtime-storage copy-tree-reflink <src> <dest>" >&2
      exit 2
    fi
    src="$1"
    dest="$2"
    require_allowed_path_parts "$src"
    source_root="$ALLOWED_PATH_ROOT"
    source_rel="$ALLOWED_PATH_REL"
    require_allowed_path_parts "$dest"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      copy-tree-reflink \
      --root "$source_root" \
      --path "$source_rel" \
      --dest-root "$ALLOWED_PATH_ROOT" \
      --dest "$ALLOWED_PATH_REL"
    ;;
  normalize-rootfs)
    skip_ownership_bridge=false
    ownership_source="${COCALC_ROOTFS_OWNERSHIP_SOURCE:-keep-id}"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --skip-ownership-bridge)
          skip_ownership_bridge=true
          shift
          ;;
        --ownership-source)
          if [ "$#" -lt 2 ]; then
            echo "usage: cocalc-runtime-storage normalize-rootfs [--skip-ownership-bridge] [--ownership-source keep-id|oci-extract] <rootfs>" >&2
            exit 2
          fi
          ownership_source="$2"
          shift 2
          ;;
        --ownership-source=*)
          ownership_source="${1#--ownership-source=}"
          shift
          ;;
        --)
          shift
          break
          ;;
        -*)
          echo "usage: cocalc-runtime-storage normalize-rootfs [--skip-ownership-bridge] [--ownership-source keep-id|oci-extract] <rootfs>" >&2
          exit 2
          ;;
        *)
          break
          ;;
      esac
    done
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage normalize-rootfs [--skip-ownership-bridge] [--ownership-source keep-id|oci-extract] <rootfs>" >&2
      exit 2
    fi
    rootfs="$1"
    require_allowed_path_parts "$rootfs"
    case "${COCALC_ROOTFS_SKIP_OWNERSHIP_BRIDGE:-}" in
      1|true|TRUE|yes|YES|on|ON)
        skip_ownership_bridge=true
        ;;
    esac
    case "$ownership_source" in
      keep-id|oci-extract) ;;
      *) deny "rootfs-ownership-source-invalid" "$ownership_source" ;;
    esac
    podman_user="${SUDO_USER:-}"
    if [ -z "$podman_user" ] || [ "$podman_user" != "$RUNTIME_USER" ]; then
      deny "rootfs-podman-user-mismatch" "${podman_user:-missing}"
    fi
    helper_args=(
      normalize-rootfs
      --root "$ALLOWED_PATH_ROOT"
      --path "$ALLOWED_PATH_REL"
      --ownership-source "$ownership_source"
      --podman-user "$podman_user"
    )
    if [ "$skip_ownership_bridge" = true ]; then
      helper_args+=(--skip-ownership-bridge)
    fi
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper "${helper_args[@]}"
    ;;
  _normalize-rootfs-idmap)
    # The rootless Podman id map normalize-rootfs remaps an image with
    # (finding 093: the image itself is changed by the path helper, by fd).
    if [ "$#" -ne 3 ] || [ "$1" != "--podman-user" ] || [ "$2" != "$RUNTIME_USER" ]; then
      deny "rootfs-idmap-args-invalid" "$*"
    fi
    case "$3" in
      uid|gid) ;;
      *) deny "rootfs-idmap-args-invalid" "$3" ;;
    esac
    run_rootfs_podman_as_user "$2" unshare cat "/proc/self/${3}_map"
    ;;
  _normalize-rootfs-setid)
    # Setuid helpers and sudo go to the container root inside a rootless
    # container over the helper's private bind mount of the image.
    if [ "$#" -ne 5 ] || [ "$1" != "--podman-user" ] || [ "$2" != "$RUNTIME_USER" ] || [ "$3" != "--shell" ]; then
      deny "rootfs-setid-args-invalid" "$*"
    fi
    podman_user="$2"
    shell_path="$4"
    rootfs="$5"
    case "$shell_path" in
      /bin/bash|/bin/sh) ;;
      *) deny "rootfs-setid-args-invalid" "$shell_path" ;;
    esac
    case "$rootfs" in
      /run/cocalc-rootfs-normalize/rootfs-*) ;;
      *) deny "rootfs-anchored-path-invalid" "$rootfs" ;;
    esac
    if [ ! -d "$rootfs" ] || [ -L "$rootfs" ] || ! /usr/bin/mountpoint -q "$rootfs"; then
      deny "rootfs-anchored-mount-invalid" "$rootfs"
    fi
    runtime_dir="$(dirname "$rootfs")"
    runtime_dir_uid="$(stat -c '%u' "$runtime_dir")"
    runtime_dir_mode="$(stat -c '%a' "$runtime_dir")"
    if [ "$runtime_dir_uid" != "0" ] || \
       ! echo "$runtime_dir_mode" | grep -Eq '^[0-7]{3,4}$' || \
       [ "$((8#$runtime_dir_mode & 022))" -ne 0 ]; then
      deny "rootfs-anchored-owner-invalid" "$rootfs"
    fi
    fix_setid_runtime_helpers_script="$(cat <<'EOF_COCALC_FIX_SETID_RUNTIME_HELPERS'
set -euo pipefail
runtime_uid="${COCALC_RUNTIME_UID:?}"
runtime_gid="${COCALC_RUNTIME_GID:?}"
for dir in /bin /sbin /usr/bin /usr/sbin /usr/local/bin /usr/local/sbin /usr/libexec; do
  [ -d "$dir" ] || continue
  find "$dir" -xdev -type f '(' -perm -4000 -o -perm -2000 ')' \
    -uid "$runtime_uid" -gid "$runtime_gid" -print0 |
  while IFS= read -r -d '' path; do
    mode="$(stat -c '%a' "$path")"
    chown root:root "$path"
    chmod "$mode" "$path"
  done
done
for sudo_path in /usr/bin/sudo /bin/sudo; do
  [ -e "$sudo_path" ] || continue
  chown root:root "$sudo_path"
  chmod 4755 "$sudo_path"
done
for sudo_conf_path in /etc/sudo.conf /etc/sudoers /etc/sudoers.d; do
  [ -e "$sudo_conf_path" ] || continue
  chown root:root "$sudo_conf_path"
done
if [ -d /etc/sudoers.d ]; then
  find /etc/sudoers.d -mindepth 1 -maxdepth 1 -exec chown root:root {} +
fi
EOF_COCALC_FIX_SETID_RUNTIME_HELPERS
)"
    run_rootfs_podman_as_user "$podman_user" \
      run --rm --network host \
        --userns=keep-id:uid=2001,gid=2001 \
        --user 0:0 \
        --workdir / \
        -e HOME=/root \
        -e USER=root \
        -e LOGNAME=root \
        -e COCALC_RUNTIME_UID=2001 \
        -e COCALC_RUNTIME_GID=2001 \
        --security-opt label=disable \
        --rootfs "$rootfs" "$shell_path" -lc \
        "$fix_setid_runtime_helpers_script" >/dev/null
    ;;
  rootfs-rustic-backup)
    if [ "$#" -lt 3 ]; then
      echo "usage: cocalc-runtime-storage rootfs-rustic-backup <src> <repo-profile> <host> [rustic args...]" >&2
      exit 2
    fi
    src="$1"
    repo_profile="$2"
    host_name="$3"
    shift 3
    tag_args=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --tag)
          if [ "$#" -lt 2 ]; then
            deny "rootfs-rustic-backup-bad-args" "missing-tag-value"
          fi
          tag_args+=("$1" "$2")
          shift 2
          ;;
        *)
          deny "rootfs-rustic-backup-bad-args" "$1"
          ;;
      esac
    done
    require_allowed_path_parts "$src"
    source_root="$ALLOWED_PATH_ROOT"
    source_rel="$ALLOWED_PATH_REL"
    set_rustic_profile_parts "$repo_profile"
    prepare_privileged_rustic_cache
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      rustic-rootfs-backup \
      --root "$source_root" \
      --path "$source_rel" \
      --profile-root "$RUSTIC_PROFILE_ROOT" \
      --profile-path "$RUSTIC_PROFILE_REL" \
      --host "$host_name" \
      "${tag_args[@]}"
    ;;
  rootfs-rustic-restore)
    if [ "$#" -lt 3 ]; then
      echo "usage: cocalc-runtime-storage rootfs-rustic-restore <repo-profile> <snapshot> <dest> [rustic args...]" >&2
      exit 2
    fi
    repo_profile="$1"
    snapshot="$2"
    dest="$3"
    shift 3
    delete_args=()
    if [ "$#" -gt 0 ]; then
      if [ "$#" -ne 1 ] || [ "$1" != "--delete" ]; then
        deny "rootfs-rustic-restore-bad-args" "$*"
      fi
      delete_args=("--delete")
    fi
    require_allowed_path_parts "$dest"
    dest_root="$ALLOWED_PATH_ROOT"
    dest_rel="$ALLOWED_PATH_REL"
    set_rustic_profile_parts "$repo_profile"
    prepare_privileged_rustic_cache
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      rustic-rootfs-restore \
      --root "$dest_root" \
      --path "$dest_rel" \
      --profile-root "$RUSTIC_PROFILE_ROOT" \
      --profile-path "$RUSTIC_PROFILE_REL" \
      --snapshot "$snapshot" \
      "${delete_args[@]}"
    ;;
  project-rustic-backup|project-rustic-backup-maintenance)
    if [ "$#" -lt 3 ]; then
      echo "usage: cocalc-runtime-storage project-rustic-backup <src> <repo-profile> <host> [--tag <tag>] [--parent <snapshot>]..." >&2
      exit 2
    fi
    src="$1"
    repo_profile="$2"
    host_name="$3"
    shift 3
    case "$host_name" in
      -*)
        deny "project-rustic-backup-bad-host" "$host_name"
        ;;
    esac
    tag_args=()
    parent_args=()
    max_file_args=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --tag)
          if [ "$#" -lt 2 ]; then
            deny "project-rustic-backup-bad-args" "missing-tag-value"
          fi
          tag_args+=("$1" "$2")
          shift 2
          ;;
        --max-file-bytes)
          if [ "$#" -lt 2 ] || [ "${#max_file_args[@]}" -gt 0 ]; then
            deny "project-rustic-backup-bad-args" "max-file-bytes"
          fi
          case "$2" in
            ""|*[!0-9]*)
              deny "project-rustic-backup-bad-max-file-bytes" "$2"
              ;;
          esac
          max_file_args=("$1" "$2")
          shift 2
          ;;
        --parent)
          if [ "$#" -lt 2 ]; then
            deny "project-rustic-backup-bad-args" "missing-parent-value"
          fi
          case "$2" in
            -*)
              deny "project-rustic-backup-bad-parent" "$2"
              ;;
          esac
          parent_args+=("$1" "$2")
          shift 2
          ;;
        *)
          deny "project-rustic-backup-bad-args" "$1"
          ;;
      esac
    done
    require_allowed_path_parts "$src"
    source_root="$ALLOWED_PATH_ROOT"
    source_rel="$ALLOWED_PATH_REL"
    set_rustic_profile_parts "$repo_profile"
    if [ "$cmd" = "project-rustic-backup-maintenance" ]; then
      attach_maintenance_worker
    fi
    prepare_privileged_rustic_cache
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      rustic-project-backup \
      --root "$source_root" \
      --path "$source_rel" \
      --profile-root "$RUSTIC_PROFILE_ROOT" \
      --profile-path "$RUSTIC_PROFILE_REL" \
      --host "$host_name" \
      "${tag_args[@]}" \
      "${parent_args[@]}" \
      "${max_file_args[@]}"
    ;;
  project-oversized-files)
    if [ "$#" -lt 1 ]; then
      echo "usage: cocalc-runtime-storage project-oversized-files <src> [--max-file-bytes <n>] [--subpath <path>]..." >&2
      exit 2
    fi
    src="$1"
    shift
    scan_args=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --max-file-bytes|--subpath)
          if [ "$#" -lt 2 ]; then
            deny "project-oversized-files-bad-args" "missing-value"
          fi
          scan_args+=("$1" "$2")
          shift 2
          ;;
        *)
          deny "project-oversized-files-bad-args" "$1"
          ;;
      esac
    done
    require_allowed_path_parts "$src"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      scan-oversized-files \
      --root "$ALLOWED_PATH_ROOT" \
      --path "$ALLOWED_PATH_REL" \
      "${scan_args[@]}"
    ;;
  project-changed-since)
    if [ "$#" -ne 3 ] || [ "$2" != "--since-ns" ]; then
      echo "usage: cocalc-runtime-storage project-changed-since <src> --since-ns <n>" >&2
      exit 2
    fi
    src="$1"
    since_ns="$3"
    case "$since_ns" in
      ''|*[!0-9]*)
        deny "project-changed-since-bad-args" "$since_ns"
        ;;
    esac
    require_allowed_path_parts "$src"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      scan-changed-since \
      --root "$ALLOWED_PATH_ROOT" \
      --path "$ALLOWED_PATH_REL" \
      --since-ns "$since_ns"
    ;;
  project-rustic-restore)
    if [ "$#" -ne 3 ] && [ "$#" -ne 4 ]; then
      echo "usage: cocalc-runtime-storage project-rustic-restore <repo-profile> <snapshot> <dest> [--no-cache]" >&2
      exit 2
    fi
    repo_profile="$1"
    snapshot="$2"
    dest="$3"
    no_cache_args=()
    if [ "$#" -eq 4 ]; then
      if [ "$4" != "--no-cache" ]; then
        deny "project-rustic-restore-bad-option" "$4"
      fi
      no_cache_args=(--no-cache)
    fi
    case "$snapshot" in
      -*)
        deny "project-rustic-restore-bad-snapshot" "$snapshot"
        ;;
    esac
    require_allowed_path_parts "$dest"
    dest_root="$ALLOWED_PATH_ROOT"
    dest_rel="$ALLOWED_PATH_REL"
    set_rustic_profile_parts "$repo_profile"
    prepare_privileged_rustic_cache
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper \
      rustic-project-restore \
      --root "$dest_root" \
      --path "$dest_rel" \
      --profile-root "$RUSTIC_PROFILE_ROOT" \
      --profile-path "$RUSTIC_PROFILE_REL" \
      --snapshot "$snapshot" \
      "${no_cache_args[@]}"
    ;;
  rootfs-manifest|_rootfs-manifest-pinned)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage rootfs-manifest <path>" >&2
      exit 2
    fi
    if [ "$cmd" = "rootfs-manifest" ]; then
      pin_tree_and_reenter "$1"
    fi
    enter_pinned_tree "$1"
    tree="."
    exec /bin/bash -lc 'set -euo pipefail; python3 - "$1" <<'"'"'PY'"'"'
import hashlib
import json
import os
import stat
import sys
from datetime import datetime, timezone

root = sys.argv[1]
records = []
hardlink_paths = {}
counts = {
    "entry_count": 0,
    "regular_file_count": 0,
    "directory_count": 0,
    "symlink_count": 0,
    "other_count": 0,
    "total_regular_bytes": 0,
}


def detect_type(st):
    mode = st.st_mode
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "directory"
    if stat.S_ISLNK(mode):
        return "symlink"
    if stat.S_ISBLK(mode):
        return "block"
    if stat.S_ISCHR(mode):
        return "char"
    if stat.S_ISFIFO(mode):
        return "fifo"
    if stat.S_ISSOCK(mode):
        return "socket"
    return "other"


def sha256_file(path):
    h = hashlib.sha256()
    # The entry was lstat-ed as a regular file; never follow a swapped-in link.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def manifest_line(record, hardlink_group="", hardlink_group_size=1):
    return json.dumps(
        [
            record["type"],
            record["path"],
            record["mode"],
            record["uid"],
            record["gid"],
            record["size"],
            record.get("sha256", ""),
            record.get("target", ""),
            hardlink_group,
            hardlink_group_size,
            record.get("rdev", ""),
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def walk(path, relative_path):
    st = os.lstat(path)
    file_type = detect_type(st)
    is_root_entry = relative_path == "."
    record = {
        "type": file_type,
        "path": relative_path,
        # The mounted/cache root directory itself is transport scaffolding, not
        # semantic RootFS content, so normalize its ownership/mode fields.
        "mode": "0000" if is_root_entry else format(stat.S_IMODE(st.st_mode), "04o"),
        "uid": "0" if is_root_entry else str(st.st_uid),
        "gid": "0" if is_root_entry else str(st.st_gid),
        # Directory and special-file st_size values are allocator details, not
        # semantic tree content, and differ between overlay views and restored
        # standalone trees.
        "size": "0",
    }
    counts["entry_count"] += 1
    if file_type == "file":
        counts["regular_file_count"] += 1
        counts["total_regular_bytes"] += int(st.st_size)
        record["size"] = str(st.st_size)
        record["sha256"] = sha256_file(path)
        if st.st_nlink > 1:
            key = f"{st.st_dev}:{st.st_ino}"
            record["hardlink_key"] = key
            hardlink_paths.setdefault(key, []).append(relative_path)
    elif file_type == "directory":
        counts["directory_count"] += 1
    elif file_type == "symlink":
        counts["symlink_count"] += 1
        record["target"] = os.readlink(path)
    else:
        counts["other_count"] += 1
        record["rdev"] = str(st.st_rdev)
    records.append(record)
    if file_type != "directory":
        return
    with os.scandir(path) as entries:
        names = sorted(entry.name for entry in entries)
    for name in names:
        child_path = os.path.join(path, name)
        child_relative = name if relative_path == "." else f"{relative_path}/{name}"
        walk(child_path, child_relative)


walk(root, ".")

hardlink_groups = {}
hardlink_group_count = 0
hardlink_member_count = 0
for key, paths in hardlink_paths.items():
    if len(paths) <= 1:
        continue
    paths.sort()
    hardlink_groups[key] = {
        "group_id": paths[0],
        "visible_count": len(paths),
    }
    hardlink_group_count += 1
    hardlink_member_count += len(paths)

lines = []
for record in records:
    group = hardlink_groups.get(record.get("hardlink_key", ""))
    lines.append(
        manifest_line(
            record,
            group["group_id"] if group else "",
            group["visible_count"] if group else 1,
        )
    )

manifest_text = ("\\n".join(lines) + "\\n") if lines else "\\n"
hardlink_lines = [
    json.dumps(
        [group["group_id"], group["visible_count"]],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    for group in hardlink_groups.values()
]
hardlink_text = ("\\n".join(hardlink_lines) + "\\n") if hardlink_lines else ""

result = {
    "generated_at": datetime.now(timezone.utc).isoformat(),
    "manifest_sha256": hashlib.sha256(manifest_text.encode("utf-8")).hexdigest(),
    "hardlink_sha256": hashlib.sha256(hardlink_text.encode("utf-8")).hexdigest(),
    "entry_count": counts["entry_count"],
    "regular_file_count": counts["regular_file_count"],
    "directory_count": counts["directory_count"],
    "symlink_count": counts["symlink_count"],
    "other_count": counts["other_count"],
    "hardlink_group_count": hardlink_group_count,
    "hardlink_member_count": hardlink_member_count,
    "total_regular_bytes": counts["total_regular_bytes"],
}
json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))
sys.stdout.write("\\n")
PY' bash "$tree"
    ;;
  tar-sha256-tree|_tar-sha256-tree-pinned)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage tar-sha256-tree <path>" >&2
      exit 2
    fi
    if [ "$cmd" = "tar-sha256-tree" ]; then
      pin_tree_and_reenter "$1"
    fi
    enter_pinned_tree "$1"
    tree="."
    exec /bin/bash -lc 'set -euo pipefail; tar --sort=name --mtime='"'"'UTC 1970-01-01'"'"' --numeric-owner --owner=0 --group=0 --format=posix --acls --xattrs --xattrs-include='"'"'*'"'"' -cf - -C "$1" . | sha256sum | awk '"'"'{print $1}'"'"'' bash "$tree"
    ;;
  image-caps-preflight)
    # One image root: convert or remove its file capabilities (finding 014).
    # Image roots in the image cache only, never project homes: a
    # host-global capability there is incident evidence (finding 011).
    if [ "$#" -ne 1 ]; then
      deny "image-caps-preflight-args-invalid" "$*"
    fi
    case "$1" in
      /mnt/cocalc/data/cache/images/*/*|/mnt/cocalc/data/cache/images/.|/mnt/cocalc/data/cache/images/..)
        deny "image-caps-preflight-not-an-image" "$1" ;;
      /mnt/cocalc/data/cache/images/?*) ;;
      *) deny "image-caps-preflight-not-an-image" "$1" ;;
    esac
    require_allowed_path_parts "$1"
    exec /usr/local/libexec/cocalc-runtime-storage-path-helper image-caps-preflight --root "$ALLOWED_PATH_ROOT" --path "$ALLOWED_PATH_REL"
    ;;
  migrate-image-caps)
    # The one-off pass over the whole image cache, at idle priority.
    if [ "$#" -ne 0 ]; then
      deny "migrate-image-caps-args-invalid" "$*"
    fi
    exec /usr/bin/nice -n 19 /usr/bin/ionice -c3 /usr/local/libexec/cocalc-runtime-storage-path-helper migrate-image-caps
    ;;
  du-bytes|_du-bytes-pinned)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage du-bytes <path>" >&2
      exit 2
    fi
    if [ "$cmd" = "du-bytes" ]; then
      pin_tree_and_reenter "$1"
    fi
    enter_pinned_tree "$1"
    exec /usr/bin/du -sb .
    ;;
  df)
    check_args "$@"
    exec /bin/df "$@"
    ;;
  reconcile-bees)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage reconcile-bees <mountpoint>" >&2
      exit 2
    fi
    mountpoint="$1"
    require_bees_mountpoint "$mountpoint"
    existing_pid="$(find_bees_pid "$mountpoint")"
    if [ -n "$existing_pid" ] && kill -0 "$existing_pid" 2>/dev/null; then
      apply_bees_runtime_policy "$existing_pid" "$mountpoint"
      echo "BEES_POLICY_RECONCILED mountpoint=${mountpoint} pid=${existing_pid}" >&2
    else
      echo "BEES_NOT_RUNNING mountpoint=${mountpoint}" >&2
    fi
    ;;
  bees-status)
    if [ "$#" -ne 1 ]; then
      echo "usage: cocalc-runtime-storage bees-status <mountpoint>" >&2
      exit 2
    fi
    mountpoint="$1"
    require_bees_mountpoint "$mountpoint"
    require_bees_home "$mountpoint"
    emit_bees_status "$mountpoint"
    ;;
  bees-gate)
    # The project-host BEES gate: freeze BEES while it would hurt (frozen
    # tasks hold no locks and keep their state), thaw it with a 1-CPU cap
    # when it may run, or stop it for good (kill what is in its cgroup and
    # leave the cgroup thawed, so a later BEES does not start frozen).
    if [ "$#" -ne 2 ]; then
      echo "usage: cocalc-runtime-storage bees-gate <mountpoint> freeze|thaw|stop" >&2
      exit 2
    fi
    mountpoint="$1"
    action="$2"
    require_bees_mountpoint "$mountpoint"
    pool="$(bees_cgroup)"
    case "$action" in
      freeze)
        # Also before BEES ever started (a fresh boot): an empty cgroup,
        # frozen, so the BEES started next attaches to it frozen.
        # configure_bees_cgroup sets its limits when BEES starts.
        mkdir -p "$pool"
        if [ ! -w "${pool}/cgroup.freeze" ]; then
          echo "BEES_GATE_FREEZE_FAILED reason=no-cgroup-freeze mountpoint=${mountpoint}" >&2
          exit 1
        fi
        printf '1\n' > "${pool}/cgroup.freeze"
        ;;
      thaw)
        if [ -d "$pool" ]; then
          configure_bees_cgroup "$pool" "$mountpoint"
          # One CPU, not io.max: a low io.max can turn BEES into a
          # filesystem-wide lock holder (configure_bees_cgroup).
          printf '%s %s\n' "$BEES_CGROUP_CPU_PERIOD" "$BEES_CGROUP_CPU_PERIOD" > "${pool}/cpu.max"
          printf '0\n' > "${pool}/cgroup.freeze"
        fi
        ;;
      stop)
        # Thaw only once the cgroup is proven empty: thawing a BEES that is
        # still there would revive it.
        if [ -d "$pool" ]; then
          if [ ! -w "${pool}/cgroup.kill" ]; then
            echo "BEES_GATE_STOP_FAILED reason=no-cgroup-kill mountpoint=${mountpoint}" >&2
            exit 1
          fi
          printf '1\n' > "${pool}/cgroup.kill"
          stopped=""
          for _ in $(seq 1 50); do
            if grep -q '^populated 0' "${pool}/cgroup.events" 2>/dev/null; then
              stopped=1
              break
            fi
            sleep 0.1
          done
          if [ -z "$stopped" ]; then
            echo "BEES_GATE_STOP_FAILED reason=still-populated mountpoint=${mountpoint}" >&2
            exit 1
          fi
          printf '0\n' > "${pool}/cgroup.freeze"
        fi
        ;;
      *)
        deny "bees-gate-action-not-allowed" "$action"
        ;;
    esac
    echo "BEES_GATE action=${action} mountpoint=${mountpoint}" >&2
    ;;
  bees)
    # Only the shape project-host sends: -v N [-c N] /mnt/cocalc.
    if ! [[ "$#" -ge 3 && "$1" == "-v" && "$2" =~ ^[0-9]{1,2}$ ]]; then
      deny "bees-args-invalid" "$*"
    fi
    if [ "$#" -eq 5 ]; then
      if ! [[ "$3" == "-c" && "$4" =~ ^[1-9][0-9]{0,3}$ ]]; then
        deny "bees-args-invalid" "$*"
      fi
    elif [ "$#" -ne 3 ]; then
      deny "bees-args-invalid" "$*"
    fi
    mountpoint="${!#}"
    require_bees_mountpoint "$mountpoint"
    require_bees_home "$mountpoint"
    beeshome="$mountpoint/.beeshome"
    if ! command -v flock >/dev/null 2>&1; then
      deny "flock-missing" "flock"
    fi
    existing_pid="$(find_bees_pid "$mountpoint")"
    if [ -n "$existing_pid" ] && kill -0 "$existing_pid" 2>/dev/null; then
      apply_bees_runtime_policy "$existing_pid" "$mountpoint"
      echo "BEES_ALREADY_RUNNING mountpoint=${mountpoint} pid=${existing_pid}" >&2
      exit 75
    fi
    lock_path="$beeshome/cocalc-bees.lock"
    exec 9>"$lock_path"
    if ! flock -n 9; then
      echo "BEES_ALREADY_RUNNING mountpoint=${mountpoint} lock=${lock_path}" >&2
      exit 75
    fi
    pool="$(bees_cgroup)"
    configure_bees_cgroup "$pool" "$mountpoint"
    # Before joining the cgroup: the BEES gate may hold it frozen, which
    # freezes this wrapper too (the project host waits for this line).
    echo "BEES_STARTING mountpoint=${mountpoint} pid=$$" >&2
    attach_pid_to_project_pool_storage "$$" "$pool" || true
    if [ -x /usr/local/libexec/cocalc-bees ]; then
      exec /usr/bin/ionice -c3 /usr/bin/nice -n 19 /usr/local/libexec/cocalc-bees "$@"
    fi
    if command -v /usr/bin/bees >/dev/null 2>&1; then
      exec /usr/bin/ionice -c3 /usr/bin/nice -n 19 /usr/bin/bees "$@"
    fi
    exec /usr/bin/ionice -c3 /usr/bin/nice -n 19 /bin/bees "$@"
    ;;
  grow-btrfs)
    if [ "$#" -gt 1 ]; then
      deny "grow-btrfs-bad-args" "too-many-arguments"
    fi
    if [ "$#" -eq 1 ] && ! echo "$1" | grep -Eq '^[0-9]+$'; then
      deny "grow-btrfs-bad-args" "non-numeric-argument"
    fi
    /usr/local/sbin/cocalc-grow-btrfs "$@"
    reconcile_project_io_policy
    ;;
  grow-shared-scratch)
    if [ "$#" -gt 1 ]; then
      deny "grow-shared-scratch-bad-args" "too-many-arguments"
    fi
    if [ "$#" -eq 1 ] && ! echo "$1" | grep -Eq '^[0-9]+$'; then
      deny "grow-shared-scratch-bad-args" "non-numeric-argument"
    fi
    scratch_target_gib="${1:-}"
    scratch_mount="/mnt/cocalc-scratch"
    if ! mountpoint -q "$scratch_mount"; then
      deny "shared-scratch-not-mounted" "$scratch_mount"
    fi
    scratch_source="$(findmnt -n -o SOURCE "$scratch_mount" 2>/dev/null || true)"
    case "$scratch_source" in
      /dev/*)
        ;;
      *)
        deny "shared-scratch-source-not-allowed" "$scratch_source"
        ;;
    esac
    scratch_source="$(readlink -f "$scratch_source" 2>/dev/null || printf '%s' "$scratch_source")"
    scratch_parent_name="$(lsblk -no PKNAME "$scratch_source" 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
    scratch_part_num="$(lsblk -no PARTN "$scratch_source" 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
    if [ -n "$scratch_parent_name" ]; then
      scratch_parent="/dev/$scratch_parent_name"
    else
      scratch_parent="$scratch_source"
    fi
    scratch_base="$(basename "$scratch_parent")"
    scratch_rescan="/sys/class/block/$scratch_base/device/rescan"
    if [ -w "$scratch_rescan" ]; then
      echo 1 > "$scratch_rescan" || true
    fi
    blockdev --rereadpt "$scratch_parent" >/dev/null 2>&1 || true
    if command -v partprobe >/dev/null 2>&1; then
      partprobe "$scratch_parent" >/dev/null 2>&1 || true
    fi
    if command -v udevadm >/dev/null 2>&1; then
      udevadm settle >/dev/null 2>&1 || true
    fi
    if [ -n "$scratch_part_num" ]; then
      if ! command -v growpart >/dev/null 2>&1; then
        deny "growpart-missing" "cloud-guest-utils"
      fi
      growpart "$scratch_parent" "$scratch_part_num" >/dev/null 2>&1 || true
      blockdev --rereadpt "$scratch_parent" >/dev/null 2>&1 || true
      if command -v partprobe >/dev/null 2>&1; then
        partprobe "$scratch_parent" >/dev/null 2>&1 || true
      fi
      if command -v udevadm >/dev/null 2>&1; then
        udevadm settle >/dev/null 2>&1 || true
      fi
    fi
    resize2fs "$scratch_source"
    if [ -n "$scratch_target_gib" ]; then
      scratch_actual_bytes="$(blockdev --getsize64 "$scratch_parent" 2>/dev/null || blockdev --getsize64 "$scratch_source" 2>/dev/null || printf '0')"
      scratch_target_bytes=$((scratch_target_gib * 1024 * 1024 * 1024))
      if [ "$scratch_actual_bytes" -lt "$scratch_target_bytes" ]; then
        deny "shared-scratch-grow-incomplete" "device_size_bytes=${scratch_actual_bytes} target_gib=${scratch_target_gib}"
      fi
    fi
    chmod 1777 "$scratch_mount"
    reconcile_project_io_policy
    ;;
  unmount-shared-scratch)
    if [ "$#" -ne 0 ]; then
      deny "unmount-shared-scratch-bad-args" "too-many-arguments"
    fi
    scratch_mount="/mnt/cocalc-scratch"
    if mountpoint -q "$scratch_mount"; then
      umount "$scratch_mount"
    fi
    if [ -f /etc/fstab ]; then
      sed -i.bak '/# cocalc-scratch$/d' /etc/fstab
    fi
    ;;
  sync)
    exec /bin/sync "$@"
    ;;
  *)
    deny "unsupported-command" "$cmd"
    ;;
esac
"""
    mount_wrapper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-mount-data must run as root" >&2
  exit 1
fi
exec /bin/mount /mnt/cocalc
"""
    cloud_ctl_wrapper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-cloudflared-ctl must run as root" >&2
  exit 1
fi
cmd="${1:-status}"
service="cocalc-cloudflared.service"
case "$cmd" in
  start|stop|restart|status)
    exec /bin/systemctl "$cmd" "$service"
    ;;
  *)
    echo "usage: ${0} {start|stop|restart|status}" >&2
    exit 2
    ;;
esac
"""
    cloud_logs_wrapper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-cloudflared-logs must run as root" >&2
  exit 1
fi
service="cocalc-cloudflared.service"
lines="${1:-200}"
if ! echo "$lines" | grep -Eq '^[0-9]+$'; then
  lines="200"
fi
if [ "$lines" -lt 1 ]; then
  lines=1
elif [ "$lines" -gt 5000 ]; then
  lines=5000
fi
mode="${2:-snapshot}"
case "$mode" in
  snapshot)
    exec /bin/journalctl -u "$service" -o short-iso-precise --no-pager -n "$lines"
    ;;
  follow)
    exec /bin/journalctl -u "$service" -o short-iso-precise -f -n "$lines"
    ;;
  *)
    echo "usage: ${0} [lines] {snapshot|follow}" >&2
    exit 2
    ;;
esac
"""
    storage_wrapper = storage_wrapper.replace(
        "__PROJECT_POOL_CGROUP__", DEFAULT_PROJECT_POOL_CGROUP
    )
    storage_wrapper = storage_wrapper.replace("__RUNTIME_USER__", cfg.ssh_user)
    storage_wrapper = storage_wrapper.replace(
        "__ALLOW_UNENFORCEABLE_PROJECT_NETWORK__",
        "1" if cfg.allow_unenforceable_project_network else "0",
    )
    storage_wrapper = storage_wrapper.replace(
        "__CONTAINER_RUNTIME_REQUIRED__",
        "1" if cfg.container_runtime_bundle is not None else "0",
    )
    storage_wrapper = storage_wrapper.replace(
        "__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB__",
        str(DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MIN_MB),
    )
    storage_wrapper = storage_wrapper.replace(
        "__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB__",
        str(DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MAX_MB),
    )
    storage_wrapper = storage_wrapper.replace(
        "__MIN_PROJECT_POOL_MEMORY_MB__",
        str(MIN_PROJECT_POOL_MEMORY_MB),
    )
    # Standalone hosts (PrivilegedWrapperConfig) have no env lines and run
    # project-host on its default ports.
    storage_wrapper = storage_wrapper.replace(
        "__PROJECT_CONAT_ROUTER_PORT__",
        str(project_conat_router_port(getattr(cfg, "env_lines", None) or [])),
    ).replace(
        "__PROJECT_SITE_CODEX_PROXY_PORT__",
        str(project_site_codex_proxy_port(getattr(cfg, "env_lines", None) or [])),
    )
    env_path = Path(getattr(cfg, "env_file", None) or DEFAULT_PROJECT_HOST_ENV_FILE)
    storage_wrapper = storage_wrapper.replace(
        "__PROJECT_HOST_ENV_FILE__", str(env_path)
    ).replace(
        "__PROJECT_HOST_LOCAL_ENV_FILE__", str(project_host_local_env_path(env_path))
    )
    storage_path_helper = RUNTIME_STORAGE_PATH_HELPER.replace(
        "__ALLOW_LOOPBACK_RUSTIC_REST__",
        "1" if cfg.allow_loopback_rustic_rest else "0",
    ).replace("__RUNTIME_USER__", cfg.ssh_user)
    wrappers = {
        "/usr/local/libexec/cocalc-managed-project-job": MANAGED_PROJECT_JOB_HELPER.replace(
            "__PROJECT_POOL_CGROUP__", DEFAULT_PROJECT_POOL_CGROUP
        ).replace("__RUNTIME_USER__", cfg.ssh_user),
        "/usr/local/libexec/cocalc-runtime-storage-path-helper": storage_path_helper,
        "/usr/local/libexec/cocalc-project-io-policy": PROJECT_IO_POLICY_HELPER,
        "/usr/local/sbin/cocalc-runtime-storage": storage_wrapper,
        "/usr/local/sbin/cocalc-mount-data": mount_wrapper,
        "/usr/local/sbin/cocalc-cloudflared-ctl": cloud_ctl_wrapper,
        "/usr/local/sbin/cocalc-cloudflared-logs": cloud_logs_wrapper,
    }
    for path, content in wrappers.items():
        p = Path(path)
        text_write_atomic(p, content, default_mode=0o755)
        os.chown(p, 0, 0)
        p.chmod(0o755)

    write_project_io_configuration(cfg)


def reconcile_bees_runtime_policy(cfg: BootstrapConfig) -> None:
    run_best_effort(
        cfg,
        [
            "/usr/local/sbin/cocalc-runtime-storage",
            "reconcile-bees",
            "/mnt/cocalc",
        ],
        "reconcile BEES runtime policy",
    )


def reconcile_project_network_limits(cfg: BootstrapConfig) -> None:
    run_cmd(
        cfg,
        [
            "/usr/local/sbin/cocalc-runtime-storage",
            "reconcile-project-network-limits",
        ],
        "reconcile per-project network containment",
        timeout=60,
    )


def reconcile_project_io_policy(cfg: BootstrapConfig) -> None:
    run_cmd(
        cfg,
        [
            "/usr/local/sbin/cocalc-runtime-storage",
            "reconcile-project-io-policy",
        ],
        "reconcile per-project I/O containment",
        # Device discovery can approach two minutes on small, busy hosts.
        # Keep this bounded while leaving enough margin for fleet reconciliation.
        timeout=300,
    )


def reconcile_host_service_cgroup(cfg: BootstrapConfig) -> None:
    run_cmd(
        cfg,
        [
            "/usr/local/sbin/cocalc-runtime-storage",
            "reconcile-host-service-cgroup",
        ],
        "reconcile project-host service priority",
        timeout=30,
    )


def reconcile_storage_and_containment(cfg: BootstrapConfig) -> None:
    # Network reconciliation creates the project-pool hierarchy, which also
    # applies io.max. Establish every required writable mount before that
    # fail-closed policy can inspect the capacity manifest.
    ensure_cocalc_mount(cfg)
    setup_shared_scratch(cfg)
    ensure_btrfs_data(cfg)
    reconcile_bees_runtime_policy(cfg)
    reconcile_project_network_limits(cfg)
    reconcile_project_io_policy(cfg)
    reconcile_host_service_cgroup(cfg)


def ensure_btrfs_data(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: ensuring /mnt/cocalc/data subvolume")
    try:
        run_cmd(cfg, ["btrfs", "subvolume", "show", "/mnt/cocalc/data"], "btrfs subvolume show", check=False)
    except Exception:
        pass
    if not Path(DATA_ROOT).exists():
        try:
            run_cmd(cfg, ["btrfs", "subvolume", "create", DATA_ROOT], "btrfs subvolume create", check=False)
        except Exception:
            Path(DATA_ROOT).mkdir(parents=True, exist_ok=True)
    # The data dir is handed to the runtime user, so its entries are theirs:
    # set them up through descriptors, refusing a symlink.
    owner = runtime_file_owner(cfg)
    data_fd = open_dir_nofollow(DATA_ROOT)
    try:
        if owner is not None:
            os.fchown(data_fd, *owner)
        for name, mode in (("secrets", None), ("tmp", 0o1777)):
            try:
                os.mkdir(name, 0o755, dir_fd=data_fd)
            except FileExistsError:
                pass
            try:
                fd = os.open(name, O_DIR_NOFOLLOW, dir_fd=data_fd)
            except OSError as err:
                if err.errno in (errno.ELOOP, errno.ENOTDIR):
                    log_line(cfg, f"bootstrap: refusing {DATA_ROOT}/{name}: a symlink or not a directory")
                    continue
                raise
            try:
                if mode is not None:
                    os.fchmod(fd, mode)
                if owner is not None:
                    os.fchown(fd, *owner)
            finally:
                os.close(fd)
    finally:
        os.close(data_fd)
    repair_host_data_ownership(cfg)


def project_host_runtime_is_active() -> bool:
    markers = (b"project-host:app", b"cocalc-project-podman", b"/conmon")
    proc = Path("/proc")
    try:
        entries = proc.iterdir()
    except OSError:
        return True
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            cmdline = (entry / "cmdline").read_bytes()
        except (FileNotFoundError, PermissionError, ProcessLookupError, OSError):
            continue
        if any(marker in cmdline for marker in markers):
            return True
    return False


def configured_podman_runroot(path: Path) -> str | None:
    # In the runtime user's home: no symlink followed on the way, only a file.
    try:
        dir_fd = open_dir_nofollow(path.parent)
    except (OSError, UnsafeRuntimePath):
        return None
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    except OSError:
        return None
    finally:
        os.close(dir_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        with os.fdopen(fd, "r", encoding="utf-8", closefd=False) as f:
            text = f.read(1 << 20)
    except (OSError, ValueError):
        return None
    finally:
        os.close(fd)
    match = re.search(r'^\s*runroot\s*=\s*"([^"]+)"', text, re.MULTILINE)
    return match.group(1) if match else None


ROOT_PODMAN_UNITS_TO_STOP = ("podman-auto-update.timer", "podman.socket")
ROOT_PODMAN_UNITS_TO_MASK = (
    "podman-auto-update.timer",
    "podman-auto-update.service",
    "podman.service",
    "podman.socket",
    "podman-clean-transient.service",
)


def disable_root_podman_units(cfg: BootstrapConfig) -> None:
    """The distribution's root podman units (auto-update, the API socket,
    boot-time prune) aren't used by CoCalc: stopped and masked, on every
    reconcile. Our own podman calls are unaffected."""
    if shutil.which("systemctl") is None:
        return
    run_best_effort(
        cfg,
        ["systemctl", "disable", "--now", *ROOT_PODMAN_UNITS_TO_STOP],
        "stop the distribution's root podman units",
    )
    run_best_effort(
        cfg,
        ["systemctl", "mask", *ROOT_PODMAN_UNITS_TO_MASK],
        "mask the distribution's root podman units",
    )


def configure_podman(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: configuring podman storage")
    runtime_run_root = Path("/run/cocalc")
    container_run_root = runtime_run_root / "containers"
    rootless_run_root = container_run_root / "rootless"
    root_run = container_run_root / "root"
    rootless_run = rootless_run_root / cfg.ssh_user
    user_config_root = Path(runtime_home(cfg)) / ".config"
    user_config = user_config_root / "containers"
    user_storage_conf = user_config / "storage.conf"
    current_rootless_run = configured_podman_runroot(user_storage_conf)
    migration_pending = Path(DATA_ROOT) / "containers" / "runroot-migration-pending"
    if (
        current_rootless_run
        and current_rootless_run != str(rootless_run)
        and project_host_runtime_is_active()
    ):
        # under the runtime user's data dir: written through a descriptor
        marker_dir = open_dir_nofollow(migration_pending.parent, create=True)
        try:
            write_file_at(
                marker_dir,
                migration_pending.name,
                f"current={current_rootless_run}\ndesired={rootless_run}\n",
                0o644,
                None,
            )
        finally:
            os.close(marker_dir)
        log_line(
            cfg,
            "bootstrap: deferring Podman runroot migration until the next safe host boot",
        )
        return

    runtime_run_root.mkdir(parents=True, exist_ok=True)
    container_run_root.mkdir(parents=True, exist_ok=True)
    rootless_run_root.mkdir(parents=True, exist_ok=True)
    root_run.mkdir(parents=True, exist_ok=True)
    run_best_effort(
        cfg,
        [
            "chmod",
            "0711",
            str(runtime_run_root),
            str(container_run_root),
            str(rootless_run_root),
        ],
        "make Podman runroot parents traversable",
    )
    run_best_effort(
        cfg,
        ["chmod", "0700", str(root_run)],
        "restrict root Podman runroot",
    )
    Path("/etc/containers").mkdir(parents=True, exist_ok=True)
    Path("/etc/containers/storage.conf").write_text(
        '[storage]\n'
        'driver = "overlay"\n'
        f'runroot = "{root_run}"\n'
        # root's own store stays root's (the distribution default), never
        # under the runtime user's data dir; CoCalc doesn't run root podman
        'graphroot = "/var/lib/containers/storage"\n',
        encoding="utf-8",
    )
    Path("/etc/containers/containers.conf").write_text(
        '[engine]\n'
        'cgroup_manager = "cgroupfs"\n',
        encoding="utf-8",
    )
    if cfg.ssh_user != "root":
        desired_uid, desired_gid = resolve_runtime_user_identity(cfg)
        rootless_root = Path(f"/mnt/cocalc/data/containers/rootless/{cfg.ssh_user}")
        rootless_storage = rootless_root / "storage"
        ensure_runtime_owned_dirs(cfg, rootless_root, ["storage"])
        rootless_run.mkdir(parents=True, exist_ok=True)
        run_best_effort(
            cfg,
            [
                "chown",
                f"{cfg.ssh_user}:{cfg.ssh_user}",
                str(rootless_run),
            ],
            "chown rootless podman runroot",
        )
        run_best_effort(
            cfg,
            ["chmod", "0700", str(rootless_run)],
            "restrict rootless Podman runroot",
        )
        user_files = {
            str(user_config / "storage.conf"): (
                '[storage]\n'
                'driver = "overlay"\n'
                f'runroot = "{rootless_run}"\n'
                f'graphroot = "{rootless_storage}"\n'
            ),
            str(user_config / "containers.conf"): (
                '[engine]\n'
                'cgroup_manager = "cgroupfs"\n'
            ),
        }
        if os.geteuid() == 0:
            # In the runtime user's home: written by that user, not by root.
            run_python_as_user(
                cfg,
                cfg.ssh_user,
                USER_FILES_WRITE,
                "write_user_files",
                {"files": user_files},
                "writing podman user config",
            )
        else:
            _user_files_namespace["write_user_files"](user_files)
    try:
        marker_dir = open_dir_nofollow(migration_pending.parent)
    except (FileNotFoundError, UnsafeRuntimePath):
        marker_dir = -1
    if marker_dir >= 0:
        try:
            os.unlink(migration_pending.name, dir_fd=marker_dir)
        except FileNotFoundError:
            pass
        finally:
            os.close(marker_dir)


def write_env(cfg: BootstrapConfig, image_size_gb: int) -> None:
    log_line(cfg, f"bootstrap: writing project-host env to {cfg.env_file}")
    substitute_public_ip(cfg)
    env_path = Path(cfg.env_file)
    env_path.parent.mkdir(parents=True, exist_ok=True)
    existing_env = read_env_assignments(env_path)
    env_assignments: dict[str, str] = {}
    for line in cfg.env_lines:
        parsed = parse_env_assignment_line(line)
        if parsed is None:
            continue
        key, value = parsed
        env_assignments[key] = value
    local_env_path = project_host_local_env_path(env_path)
    if not local_env_path.exists():
        text_write_atomic(
            local_env_path,
            (
                "# Local project-host overrides.\n"
                "#\n"
                "# Bootstrap manages project-host.env and does not overwrite this file.\n"
                "# Put durable site-specific settings here, for example:\n"
                "# COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS=1\n"
                "# COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC=10\n"
            ),
        )
    uid = pwd.getpwnam(cfg.ssh_user).pw_uid if cfg.ssh_user else None
    if uid is not None:
        runtime_dir = default_podman_runtime_dir(uid)
        owner = runtime_file_owner(cfg)
        if owner is not None:
            try:
                fd = open_dir_nofollow(runtime_dir, create=True)
                try:
                    os.fchown(fd, *owner)
                finally:
                    os.close(fd)
            except UnsafeRuntimePath as err:
                log_line(cfg, f"bootstrap: refusing podman runtime dir: {err}")
        env_assignments["COCALC_PODMAN_RUNTIME_DIR"] = runtime_dir
    env_assignments["COCALC_BTRFS_ROOT_RESERVE_GB"] = str(compute_root_reserve_gb(cfg))
    env_assignments["COCALC_PROJECT_HOST_BOOTSTRAP_DIR"] = str(
        BOOTSTRAP_LIFECYCLE_EXPORT_DIR
    )
    env_assignments.setdefault(
        "COCALC_PROJECT_POOL_CGROUP",
        existing_env.get(
            "COCALC_PROJECT_POOL_CGROUP",
            DEFAULT_PROJECT_POOL_CGROUP,
        ),
    )
    env_assignments["COCALC_PROJECT_POOL_MEMORY_RESERVE_MB"] = (
        project_pool_memory_reserve_env_value(
            {
                **existing_env,
                "COCALC_PROJECT_POOL_MEMORY_RESERVE_MB": env_assignments.get(
                    "COCALC_PROJECT_POOL_MEMORY_RESERVE_MB",
                    existing_env.get("COCALC_PROJECT_POOL_MEMORY_RESERVE_MB", ""),
                ),
            }
        )
    )
    env_assignments["COCALC_PROJECT_POOL_CPU_RESERVE_CORES"] = (
        project_pool_cpu_reserve_env_value(
            {
                **existing_env,
                "COCALC_PROJECT_POOL_CPU_RESERVE_CORES": env_assignments.get(
                    "COCALC_PROJECT_POOL_CPU_RESERVE_CORES",
                    existing_env.get("COCALC_PROJECT_POOL_CPU_RESERVE_CORES", ""),
                ),
            }
        )
    )
    env_assignments.setdefault(
        "COCALC_PROJECT_QUOTA_LEDGER_MODE",
        existing_env.get("COCALC_PROJECT_QUOTA_LEDGER_MODE", "enforce"),
    )
    env_assignments.setdefault(
        "COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS",
        existing_env.get("COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS", "1"),
    )
    env_assignments.setdefault(
        "COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC",
        existing_env.get("COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC", "5"),
    )
    if cfg.image_size_gb_raw == "auto":
        env_assignments["COCALC_BTRFS_IMAGE_AUTO"] = "1"
        env_assignments["COCALC_BTRFS_IMAGE_GB"] = str(image_size_gb)
    else:
        env_assignments["COCALC_BTRFS_IMAGE_AUTO"] = "0"
        env_assignments.pop("COCALC_BTRFS_IMAGE_GB", None)
    write_env_file_atomic(
        env_path,
        render_env_text([f"{key}={value}" for key, value in env_assignments.items()]),
    )


PODMAN_BASHRC_BLOCK_START = "# >>> CoCalc project-host podman env >>>"
PODMAN_BASHRC_BLOCK_END = "# <<< CoCalc project-host podman env <<<"


def runtime_podman_env_lines(cfg: BootstrapConfig) -> list[str]:
    runtime_dir = None
    if Path(cfg.env_file).exists():
        for line in Path(cfg.env_file).read_text(encoding="utf-8").splitlines():
            if line.startswith("COCALC_PODMAN_RUNTIME_DIR="):
                runtime_dir = line.split("=", 1)[1].strip()
                if runtime_dir:
                    break
    if not runtime_dir and cfg.ssh_user:
        try:
            uid = pwd.getpwnam(cfg.ssh_user).pw_uid
        except Exception:
            uid = None
        if uid is not None:
            runtime_dir = default_podman_runtime_dir(uid)
    if not runtime_dir:
        return []
    lines = [
        f'export XDG_RUNTIME_DIR="{runtime_dir}"',
        f'export COCALC_PODMAN_RUNTIME_DIR="{runtime_dir}"',
        'export CONTAINERS_CGROUP_MANAGER="cgroupfs"',
    ]
    runtime_current = Path(
        os.environ.get(
            "COCALC_CONTAINER_RUNTIME_CURRENT",
            "/opt/cocalc/container-runtime/current",
        )
    )
    managed_podman = runtime_current / "bin" / "podman"
    if managed_podman.is_file() and os.access(managed_podman, os.X_OK):
        managed_conf = runtime_current / "etc" / "containers" / "containers.conf"
        lines.extend(
            [
                f'export PATH="{runtime_current / "bin"}:$PATH"',
                f'export CONTAINERS_CONF_OVERRIDE="{managed_conf}"',
            ]
        )
    return lines


# The managed-block edit, self-contained: configure_runtime_shell_env runs it
# in its own interpreter as the runtime user (nothing of bootstrap's state or
# open locks inherited) when bootstrap is root.
BASHRC_BLOCK_UPSERT = r"""
def upsert_bashrc_block(path, start, end, comment, lines):
    import os

    existing_lines = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            existing_lines = f.read().splitlines()
    out = []
    in_block = False
    for line in existing_lines:
        if line == start:
            in_block = True
            continue
        if line == end:
            in_block = False
            continue
        if not in_block:
            out.append(line)
    while out and out[-1] == "":
        out.pop()
    if out:
        out.append("")
    out.extend([start, comment, *lines, end, ""])
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out))
"""
_bashrc_block_namespace: dict[str, Any] = {}
exec(BASHRC_BLOCK_UPSERT, _bashrc_block_namespace)
PODMAN_BASHRC_COMMENT = (
    "# Added by CoCalc project-host bootstrap so rootless podman works in login shells."
)


def bashrc_block_args(path: Path, lines: list[str]) -> dict[str, Any]:
    return {
        "path": str(path),
        "start": PODMAN_BASHRC_BLOCK_START,
        "end": PODMAN_BASHRC_BLOCK_END,
        "comment": PODMAN_BASHRC_COMMENT,
        "lines": list(lines),
    }


def upsert_managed_bashrc_block(path: Path, lines: list[str]) -> None:
    _bashrc_block_namespace["upsert_bashrc_block"](**bashrc_block_args(path, lines))


# Writes files (creating their directories) as whoever runs it: used for the
# runtime user's own config files.
USER_FILES_WRITE = r"""
def write_user_files(files):
    import os

    for path, text in files.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = "%s.tmp-%d" % (path, os.getpid())
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
"""
_user_files_namespace: dict[str, Any] = {}
exec(USER_FILES_WRITE, _user_files_namespace)


def run_python_as_user(
    cfg: BootstrapConfig, user: str, source: str, call: str, args: dict[str, Any], desc: str
) -> bool:
    """Runs call(**args), defined in source, in a separate interpreter with the
    user's uid and gid (no extra groups, a minimal environment): their home
    is theirs, so nothing there is written, or chowned, as root."""
    pw = pwd.getpwnam(user)
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            source + f"\nimport json, sys\n{call}(**json.load(sys.stdin))\n",
        ],
        input=json.dumps(args),
        text=True,
        capture_output=True,
        user=pw.pw_uid,
        group=pw.pw_gid,
        extra_groups=[],
        env={"PATH": "/usr/bin:/bin", "HOME": pw.pw_dir, "LANG": "C.UTF-8"},
        cwd="/",
        close_fds=True,
        timeout=60,
    )
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()[-1:] or [""]
        log_line(cfg, f"bootstrap: {desc} as {user} failed (ignored): {detail[0][:300]}")
        return False
    return True


def upsert_bashrc_block_as_user(
    cfg: BootstrapConfig, user: str, path: Path, lines: list[str]
) -> None:
    run_python_as_user(
        cfg,
        user,
        BASHRC_BLOCK_UPSERT,
        "upsert_bashrc_block",
        bashrc_block_args(path, lines),
        f"updating {path}",
    )


def configure_runtime_shell_env(cfg: BootstrapConfig) -> None:
    if not cfg.ssh_user or cfg.ssh_user == "root":
        return
    lines = runtime_podman_env_lines(cfg)
    if not lines:
        return
    bashrc = Path(runtime_home(cfg)) / ".bashrc"
    if os.geteuid() != 0:
        upsert_managed_bashrc_block(bashrc, lines)
        return
    try:
        upsert_bashrc_block_as_user(cfg, cfg.ssh_user, bashrc, lines)
    except (KeyError, OSError, subprocess.SubprocessError) as err:
        log_line(cfg, f"bootstrap: could not update {bashrc} as {cfg.ssh_user} (ignored): {err}")

def upsert_env(path: str, key: str, value: str) -> None:
    env = read_env_assignments(path)
    env[key] = value
    write_env_file_atomic(
        Path(path),
        render_env_text([f"{name}={val}" for name, val in env.items()]),
    )


def ensure_env_default(path: str, key: str, value: str) -> None:
    env = read_env_assignments(path)
    if key in env:
        return
    env[key] = value
    write_env_file_atomic(
        Path(path),
        render_env_text([f"{name}={val}" for name, val in env.items()]),
    )


def report_bootstrap_status(
    cfg: BootstrapConfig,
    status: str,
    message: str | None = None,
) -> None:
    if not cfg.status_url or not cfg.bootstrap_token:
        return
    payload: dict[str, Any] = {"status": status}
    if message:
        payload["message"] = message
    headers = {
        "Authorization": f"Bearer {cfg.bootstrap_token}",
        "User-Agent": "cocalc-bootstrap/1.0 (status)",
        "Content-Type": "application/json",
        "Accept": "application/json,text/plain,*/*",
    }
    context = None
    if cfg.ca_cert_path:
        try:
            context = ssl.create_default_context(cafile=cfg.ca_cert_path)
        except Exception:
            context = None
    try:
        request = urllib.request.Request(
            cfg.status_url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(request, context=context, timeout=10):
            return
    except Exception as err:
        log_line(cfg, f"bootstrap: status update failed ({err})")


def setup_master_conat_token(cfg: BootstrapConfig) -> None:
    if not cfg.conat_url or not cfg.bootstrap_token:
        return
    path = Path(DATA_ROOT) / "secrets" / "master-conat-token"
    owner = runtime_file_owner(cfg)
    # The data disk is the runtime user's: the token is read, written and
    # handed over through a descriptor of secrets/, never by path.
    secrets_fd = open_dir_nofollow(path.parent, create=True)
    try:
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=secrets_fd)
        except FileNotFoundError:
            fd = -1
        except OSError as err:
            if err.errno != errno.ELOOP:
                raise
            fd = -1  # a symlink at the name: replaced below
        if fd >= 0:
            try:
                info = os.fstat(fd)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    log_line(cfg, "bootstrap: master conat token already present")
                    os.fchmod(fd, 0o600)
                    if owner is not None:
                        os.fchown(fd, *owner)
                    return
            finally:
                os.close(fd)
        data = fetch_master_conat_token(cfg)
        write_file_at(secrets_fd, path.name, data, 0o600, owner)
    finally:
        os.close(secrets_fd)


def fetch_master_conat_token(cfg: BootstrapConfig) -> bytes:
    log_line(cfg, "bootstrap: fetching master conat token")
    headers = {
        "Authorization": f"Bearer {cfg.bootstrap_token}",
        "User-Agent": "cocalc-bootstrap/1.0 (master-conat-token)",
        "Accept": "text/plain,*/*",
    }
    context = None
    if cfg.ca_cert_path:
        try:
            context = ssl.create_default_context(cafile=cfg.ca_cert_path)
        except Exception:
            context = None
    try:
        request = urllib.request.Request(cfg.conat_url, headers=headers)
        with urllib.request.urlopen(request, context=context) as resp:
            return resp.read()
    except Exception as err:
        log_line(cfg, f"bootstrap: master-conat-token fetch failed via urllib ({err}); trying curl")
        if shutil.which("curl") is None:
            raise
    # to a private temp file of root's, then read back; the bearer token goes
    # in a header file, not in argv (readable by anyone via /proc)
    with tempfile.TemporaryDirectory(prefix="cocalc-token-") as tmpdir:
        dest = Path(tmpdir) / "token"
        header_file = Path(tmpdir) / "auth-header"
        fd = os.open(header_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(f"Authorization: Bearer {cfg.bootstrap_token}\n")
        run_cmd(
            cfg,
            [
                "curl",
                "-fsSL",
                "-o",
                str(dest),
                "-H",
                f"@{header_file}",
                "-H",
                "User-Agent: cocalc-bootstrap/1.0 (master-conat-token)",
                "-H",
                "Accept: text/plain,*/*",
                cfg.conat_url,
            ],
            "fetch master conat token via curl",
        )
        return dest.read_bytes()


def download_file(
    cfg: BootstrapConfig, url: str, dest: str, *, attempts: int = 4
) -> None:
    log_line(cfg, f"bootstrap: downloading {url}")
    Path(dest).parent.mkdir(parents=True, exist_ok=True)
    headers = {
        "User-Agent": "cocalc-bootstrap/1.0 (curl-compatible)",
        "Accept": "*/*",
    }
    context = None
    if cfg.ca_cert_path:
        try:
            context = ssl.create_default_context(cafile=cfg.ca_cert_path)
        except Exception:
            context = None
    last_error: Exception | None = None
    attempts = max(1, attempts)
    for attempt in range(1, attempts + 1):
        try:
            request = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(request, context=context) as resp:
                data = resp.read()
            Path(dest).write_bytes(data)
            return
        except Exception as err:
            last_error = err
            log_line(
                cfg,
                f"bootstrap: download failed via urllib ({err}); trying curl",
            )
        if shutil.which("curl") is None:
            raise RuntimeError("curl not available for download fallback")
        try:
            run_cmd(
                cfg,
                ["curl", "-fsSL", "-o", dest, url],
                f"download {url} via curl",
            )
            return
        except Exception as err:
            last_error = err
            if attempt >= attempts:
                break
            delay = min(5 * attempt, 20)
            log_line(
                cfg,
                f"bootstrap: download attempt {attempt}/{attempts} failed ({err}); retrying in {delay}s",
            )
            time.sleep(delay)
    raise RuntimeError(f"download {url} failed after {attempts} attempts: {last_error}")


def verify_sha256(cfg: BootstrapConfig, path: str, expected: str | None) -> None:
    if not expected:
        return
    if not expected:
        return
    expected = expected.strip().lower()
    if not expected:
        return
    log_line(cfg, "bootstrap: verifying checksum")
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            h.update(chunk)
    if h.hexdigest() != expected:
        raise RuntimeError("checksum mismatch")
    log_line(cfg, "bootstrap: checksum ok")


def fetch_json(cfg: BootstrapConfig, url: str) -> dict[str, Any]:
    log_line(cfg, f"bootstrap: fetching manifest {url}")
    if cfg.ca_cert_path:
        context = ssl.create_default_context(cafile=cfg.ca_cert_path)
    else:
        context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(url, context=context, timeout=60) as response:
            payload = response.read().decode("utf-8")
            return json.loads(payload)
    except Exception as err:
        log_line(cfg, f"bootstrap: manifest fetch via urllib failed ({err}); trying curl")
    if shutil.which("curl") is None:
        raise RuntimeError("curl not available for manifest fetch fallback")
    payload = subprocess.check_output(["curl", "-fsSL", url], text=True)
    return json.loads(payload)


def extract_version_from_bundle_url(url: str) -> str | None:
    try:
        path = urllib.parse.urlparse(url).path
    except Exception:
        return None
    parts = [part for part in path.split("/") if part]
    if len(parts) < 2:
        return None
    version = parts[-2].strip()
    return version or None


def resolve_bundle_spec(cfg: BootstrapConfig, bundle: BundleSpec) -> BundleSpec:
    if not bundle.manifest_url:
        return bundle
    manifest = fetch_json(cfg, bundle.manifest_url)
    url = f"{manifest.get('url') or ''}".strip()
    if not url:
        raise RuntimeError(f"manifest missing bundle url: {bundle.manifest_url}")
    version = f"{manifest.get('version') or ''}".strip()
    if not version:
        version = extract_version_from_bundle_url(url) or bundle.version or "latest"
    sha256 = f"{manifest.get('sha256') or ''}".strip() or bundle.sha256
    resolved = BundleSpec(
        url=url,
        sha256=sha256,
        remote=bundle.remote,
        root=bundle.root,
        dir=f"{bundle.root}/{version}",
        current=bundle.current,
        version=version,
        manifest_url=bundle.manifest_url,
    )
    log_line(
        cfg,
        f"bootstrap: resolved manifest {bundle.manifest_url} to version={version} url={url}",
    )
    return resolved


def ensure_cocalc_install_root() -> None:
    path = COCALC_INSTALL_ROOT
    _require(path.resolve() == path, f"CoCalc installation root contains a symlink: {path}")
    path.mkdir(mode=0o755, exist_ok=True)
    # Older bootstrap made /opt/cocalc runtime-owned. Migrate only that inode;
    # project-host, tools, bundles and container-runtime retain their ownership.
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fchown(fd, *COCALC_INSTALL_OWNER)
        os.fchmod(fd, 0o755)
    finally:
        os.close(fd)
    info = path.lstat()
    _require(
        stat.S_ISDIR(info.st_mode)
        and (info.st_uid, info.st_gid) == COCALC_INSTALL_OWNER
        and not info.st_mode & 0o022,
        f"CoCalc installation root must be root-owned and not writable by others: {path}",
    )


def extract_bundle(cfg: BootstrapConfig, bundle: BundleSpec) -> BundleSpec:
    if Path(bundle.root).resolve() == Path(cfg.tools_bundle.root).resolve():
        with tools_artifact_lock(bundle.root):
            return extract_bundle_unlocked(cfg, bundle)
    return extract_bundle_unlocked(cfg, bundle)


@contextmanager
def tools_artifact_lock(root: str):
    """Coordinate tools extraction/activation with the project-host collector.

    The tools root may belong to the runtime user, so nothing in it is
    opened, created or changed by path: the lock is opened relative to a
    descriptor of the root without following a symlink, and a lock file that
    isn't bootstrap's own (root's) regular file is replaced, never followed.
    """
    Path(root).mkdir(parents=True, exist_ok=True)
    try:
        dirfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as err:
        raise RuntimeError(f"tools artifact root {root} is not a directory: {err}")
    try:
        fd = _open_tools_lock(dirfd)
        if fd is None:
            _replace_tools_lock(dirfd)
            fd = _open_tools_lock(dirfd)
            if fd is None:
                raise RuntimeError(
                    f"{root}/{TOOLS_LOCK_NAME} was changed while it was being replaced; not extracting tools"
                )
        try:
            # Keep the inode permanently: unlinking it would split the lock domain.
            os.fchmod(fd, 0o644)
            deadline = time.monotonic() + bootstrap_lock_timeout_seconds()
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("timed out waiting for tools artifact lock")
                    time.sleep(0.1)
            try:
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
    finally:
        os.close(dirfd)


TOOLS_LOCK_NAME = ".artifact.lock"


def _open_tools_lock(dirfd: int) -> int | None:
    """The lock file in the tools root, if it is a regular file owned by
    bootstrap's user (root), with one link and no group/other write. Opened
    relative to the root's descriptor; a symlink is never followed."""
    try:
        fd = os.open(
            TOOLS_LOCK_NAME,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o644,
            dir_fd=dirfd,
        )
    except OSError as err:
        if err.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO):
            return None
        raise
    info = os.fstat(fd)
    if (
        stat.S_ISREG(info.st_mode)
        and info.st_uid == os.geteuid()
        and info.st_nlink == 1
        and not info.st_mode & 0o022
    ):
        return fd
    os.close(fd)
    return None


def _replace_tools_lock(dirfd: int) -> None:
    """A fresh lock file renamed over whatever has the lock's name (rename
    replaces the entry itself, never what a symlink points at)."""
    fresh = f"{TOOLS_LOCK_NAME}.{os.getpid()}.{os.urandom(4).hex()}"
    fd = os.open(
        fresh,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o644,
        dir_fd=dirfd,
    )
    try:
        os.fchmod(fd, 0o644)
    finally:
        os.close(fd)
    try:
        os.rename(fresh, TOOLS_LOCK_NAME, src_dir_fd=dirfd, dst_dir_fd=dirfd)
    except OSError:
        os.unlink(fresh, dir_fd=dirfd)
        raise


def extract_bundle_unlocked(cfg: BootstrapConfig, bundle: BundleSpec) -> BundleSpec:
    bundle = resolve_bundle_spec(cfg, bundle)
    Path(cfg.bootstrap_tmp).mkdir(parents=True, exist_ok=True)
    if (
        cfg.bootstrap_user
        and cfg.bootstrap_user != "root"
        and not in_root_only_bootstrap_state(cfg.bootstrap_tmp)
    ):
        run_best_effort(
            cfg,
            ["chown", f"{cfg.bootstrap_user}:{cfg.bootstrap_user}", cfg.bootstrap_tmp],
            "chown bootstrap tmp",
        )
    root = Path(bundle.root)
    desired_dir = Path(bundle.dir)
    current_path = Path(bundle.current)
    if desired_dir.parent != root:
        raise RuntimeError(f"bundle dir {desired_dir} must be an entry of {root}")
    # The root is the runtime user's: everything below happens through a
    # descriptor opened without following a symlink, never by path.
    root_fd = open_dir_nofollow(root, create=True)
    try:
        if entry_is_dir(root_fd, desired_dir.name):
            try:
                target = read_link_at(current_path)
            except OSError:
                target = None
            if target in (str(desired_dir), desired_dir.name):
                log_line(
                    cfg,
                    f"bootstrap: bundle already current version={bundle.version or desired_dir.name} root={bundle.root}",
                )
                os.close(root_fd)
                root_fd = -1
                prune_bundle_versions(cfg, bundle)
                return bundle
            log_line(
                cfg,
                f"bootstrap: reusing existing bundle version={bundle.version or desired_dir.name} root={bundle.root}",
            )
        else:
            try:
                if bundle.fallback_manifest_url and not bundle.sha256:
                    # A kept version the store no longer serves: there is no
                    # checksum to verify a download against, so don't try one.
                    raise RuntimeError("no checksum for a kept version that is not installed")
                download_file(cfg, bundle.url, bundle.remote)
                verify_sha256(cfg, bundle.remote, bundle.sha256)
            except Exception as err:
                if not bundle.fallback_manifest_url:
                    raise
                log_line(
                    cfg,
                    f"bootstrap: desired bundle version={bundle.version} is not installed and could not be downloaded ({err}); falling back to {bundle.fallback_manifest_url}",
                )
                os.close(root_fd)
                root_fd = -1
                return extract_bundle_unlocked(
                    cfg,
                    replace(
                        bundle,
                        manifest_url=bundle.fallback_manifest_url,
                        fallback_manifest_url=None,
                    ),
                )
            install_bundle_tree(cfg, bundle, root_fd, desired_dir.name)
        # current may live elsewhere (project-host: next to bundles/)
        if current_path.parent == root:
            point_link_at(root_fd, current_path.name, str(desired_dir))
        else:
            link_dir_fd = open_dir_nofollow(current_path.parent, create=True)
            try:
                point_link_at(link_dir_fd, current_path.name, str(desired_dir))
            finally:
                os.close(link_dir_fd)
    finally:
        if root_fd >= 0:
            os.close(root_fd)
    prune_bundle_versions(cfg, bundle)
    return bundle


def read_link_at(path: Path) -> str:
    """The target of the symlink path, read through its parent's descriptor."""
    dir_fd = open_dir_nofollow(path.parent)
    try:
        return os.readlink(path.name, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def entry_is_dir(dirfd: int, name: str) -> bool:
    try:
        return stat.S_ISDIR(os.stat(name, dir_fd=dirfd, follow_symlinks=False).st_mode)
    except FileNotFoundError:
        return False


def install_bundle_tree(
    cfg: BootstrapConfig, bundle: BundleSpec, root_fd: int, version: str
) -> None:
    """Extracts the verified archive into a fresh root-only dir inside the
    root (reached through its descriptor, so a rename of the name can't
    redirect tar), strips setuid/setgid bits, hands the tree to the runtime
    user, then renames it into place as version."""
    staging = f".staging-{version}-{os.getpid()}-{os.urandom(4).hex()}"
    os.mkdir(staging, 0o700, dir_fd=root_fd)
    staging_fd = os.open(staging, O_DIR_NOFOLLOW, dir_fd=root_fd)
    try:
        try:
            run_cmd(
                cfg,
                [
                    "tar",
                    "-xJf",
                    bundle.remote,
                    "--strip-components=1",
                    "--no-same-owner",
                    "-C",
                    f"/proc/self/fd/{staging_fd}",
                ],
                f"extract {bundle.url}",
                pass_fds=(staging_fd,),
            )
            owner = runtime_file_owner(cfg)
            for _dir, dirs, files, dfd in os.fwalk(dir_fd=staging_fd, follow_symlinks=False):
                for name in [*dirs, *files]:
                    info = os.stat(name, dir_fd=dfd, follow_symlinks=False)
                    if (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) and info.st_mode & (
                        stat.S_ISUID | stat.S_ISGID
                    ):
                        os.chmod(name, stat.S_IMODE(info.st_mode) & ~(stat.S_ISUID | stat.S_ISGID), dir_fd=dfd)
                    if owner is not None:
                        os.chown(name, *owner, dir_fd=dfd, follow_symlinks=False)
            # whatever is at the version's name is replaced, never followed
            if entry_is_dir(root_fd, version):
                shutil.rmtree(version, dir_fd=root_fd)
            else:
                try:
                    os.unlink(version, dir_fd=root_fd)
                except FileNotFoundError:
                    pass
            os.rename(staging, version, src_dir_fd=root_fd, dst_dir_fd=root_fd)
        except BaseException:
            shutil.rmtree(staging, dir_fd=root_fd, ignore_errors=True)
            raise
        # through the descriptor: the name may have changed since the rename
        os.fchmod(staging_fd, 0o755)
        if owner is not None:
            os.fchown(staging_fd, *owner)
    finally:
        os.close(staging_fd)


def point_link_at(dirfd: int, name: str, target: str) -> None:
    """Makes name in dirfd a symlink to target: a new link renamed over the
    name, so whatever is there is replaced (a directory is removed first)."""
    tmp = f".{name}.{os.getpid()}.{os.urandom(4).hex()}"
    os.symlink(target, tmp, dir_fd=dirfd)
    try:
        try:
            os.rename(tmp, name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
        except OSError as err:
            if err.errno not in (errno.EISDIR, errno.ENOTEMPTY, errno.EEXIST) or not entry_is_dir(dirfd, name):
                raise
            shutil.rmtree(name, dir_fd=dirfd)
            os.rename(tmp, name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=dirfd)
        except OSError:
            pass
        raise


def install_privileged_tool_binaries_from_archive(
    archive_path: Path,
    *,
    destinations: dict[str, Path] | None = None,
    destination_uid: int = 0,
    destination_gid: int = 0,
) -> None:
    """Install root-run tools from an archive already trusted by the caller.

    cocalc-runtime-storage runs Rustic and BEES as root. The ordinary tools tree
    is intentionally owned by the project-host runtime account, so executing
    copies in that tree would turn a project-container escape into host root.
    The caller must authenticate this archive or explicitly trust its contents
    before invoking this function.
    """

    destinations = destinations or {
        "bin/bees": Path("/usr/local/libexec/cocalc-bees"),
        "bin/rustic": Path("/usr/local/libexec/cocalc-rustic"),
    }
    with tarfile.open(archive_path, mode="r:xz") as archive:
        members = archive.getmembers()
        for member_name, destination in destinations.items():
            candidates = [
                member
                for member in members
                if member.isfile() and Path(member.name).as_posix() == member_name
            ]
            if len(candidates) != 1:
                raise RuntimeError(
                    f"tools bundle must contain exactly one regular {member_name}"
                )
            source = archive.extractfile(candidates[0])
            if source is None:
                raise RuntimeError(
                    f"could not extract {member_name} from tools bundle"
                )
            destination.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                dir=str(destination.parent),
                prefix=f".{destination.name}.",
                suffix=".tmp",
            )
            tmp = Path(tmp_name)
            try:
                with os.fdopen(fd, "wb") as target:
                    shutil.copyfileobj(source, target)
                    target.flush()
                    os.fsync(target.fileno())
                os.chown(tmp, destination_uid, destination_gid)
                os.chmod(tmp, 0o755)
                os.replace(tmp, destination)
            finally:
                source.close()
                tmp.unlink(missing_ok=True)


def install_privileged_tool_binaries(
    cfg: BootstrapConfig,
    bundle: BundleSpec | None = None,
    *,
    destinations: dict[str, Path] | None = None,
    destination_uid: int = 0,
    destination_gid: int = 0,
) -> None:
    """Install trusted root-run tools from a checksum-verified tools bundle."""

    bundle = resolve_bundle_spec(cfg, bundle or cfg.tools_bundle)
    if not bundle.sha256 or not bundle.sha256.strip():
        raise RuntimeError("tools bundle checksum is required for privileged tools")
    remote = Path(bundle.remote)
    try:
        verify_sha256(cfg, str(remote), bundle.sha256)
    except (FileNotFoundError, RuntimeError):
        download_file(cfg, bundle.url, str(remote))
        verify_sha256(cfg, str(remote), bundle.sha256)
    install_privileged_tool_binaries_from_archive(
        remote,
        destinations=destinations,
        destination_uid=destination_uid,
        destination_gid=destination_gid,
    )


# The pinned crun (version and per-arch sha256), embedded from
# src/packages/backend/podman/container-runtime-pins.json: the daemon checks
# the copy installed below against the same digest.
CONTAINER_RUNTIME_PINS = json.loads(r'''{
  "crun": {
    "version": "1.29.1",
    "sha256": {
      "amd64": "0a5ea25cafe618bbfbf1c747871155063619f18025ccdd8ad648c97633f35d57",
      "arm64": "1ea99c6fc7a8e17a4a1d666df09cccb0769a4db0aa738cf38c967a777a731b1d"
    }
  }
}
''')
# The one OCI runtime a separate-uid host runs projects with. Root-owned, so
# the runtime user (who owns everything else of Podman's) can't replace it.
OCI_RUNTIME_PATH = Path("/usr/local/libexec/cocalc/crun")
OCI_RUNTIME_MEMBER = "container-runtime/bin/crun"
OCI_RUNTIME_MAX_BYTES = 32 * 1024 * 1024
OCI_RUNTIME_ARCHES = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}


def pinned_crun_sha256(machine: str | None = None) -> str:
    arch = OCI_RUNTIME_ARCHES.get(machine or os.uname().machine)
    value = CONTAINER_RUNTIME_PINS["crun"]["sha256"].get(arch or "")
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise RuntimeError(f"no pinned crun digest for {machine or os.uname().machine}")
    return value


def _hash_fd(fd: int) -> str:
    h = hashlib.sha256()
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            return h.hexdigest()
        h.update(chunk)


def _write_all(fd: int, data: bytes) -> None:
    """os.write until every byte is written (a write may be short)."""
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            raise RuntimeError("short write")
        view = view[n:]


def open_oci_runtime_dir(
    path: Path, *, owner_uid: int = 0, owner_gid: int = 0, trusted_parents=None
) -> int:
    """A descriptor of P's directory: created owner:owner 0755 if absent.
    An existing one must be a real directory, owner:owner, with no group or
    other write; it is never chowned or chmodded into shape. Refused too if a
    directory above it isn't root-owned and unwritable by others."""
    trusted_parents = trusted_parents or root_owned_parents
    if not trusted_parents(path):
        raise RuntimeError(f"a directory above {path} isn't root-owned")
    try:
        os.mkdir(path, 0o700)
        created = True
    except FileExistsError:
        created = False
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as err:
        raise RuntimeError(f"{path} is not a directory: {err.strerror}") from None
    try:
        if created:
            os.fchown(fd, owner_uid, owner_gid)
            os.fchmod(fd, 0o755)
        st = os.fstat(fd)
        if (
            st.st_uid != owner_uid
            or st.st_gid != owner_gid
            or st.st_mode & 0o022
        ):
            raise RuntimeError(
                f"{path} exists, but is not {owner_uid}:{owner_gid} without group/other write; not installing crun"
            )
        return fd
    except BaseException:
        os.close(fd)
        raise


def installed_oci_runtime_ok(dirfd: int, name: str, expected: str, owner_uid: int = 0) -> bool:
    """P is a regular owner-owned 0755 file (not a link) with digest D."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dirfd)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        return (
            stat.S_ISREG(st.st_mode)
            and st.st_uid == owner_uid
            and stat.S_IMODE(st.st_mode) == 0o755
            and st.st_nlink == 1
            and _hash_fd(fd) == expected
        )
    finally:
        os.close(fd)


def crun_member(archive: tarfile.TarFile) -> tarfile.TarInfo:
    """The one container-runtime/bin/crun of the archive, after walking every
    member: no absolute, "..", "." or empty component, no "./" prefix, no
    duplicates, and crun a regular file within the size bound."""
    seen: set[str] = set()
    found: list[tarfile.TarInfo] = []
    for member in archive:
        name = member.name
        components = name.split("/")
        if (
            not name
            or name.startswith("/")
            or name.startswith("./")
            or any(c in ("", ".", "..") for c in components)
        ):
            raise RuntimeError(f"container runtime bundle has a bad member name {name!r}")
        if name in seen:
            raise RuntimeError(f"container runtime bundle has {name!r} twice")
        seen.add(name)
        if name == OCI_RUNTIME_MEMBER:
            found.append(member)
    if len(found) != 1:
        raise RuntimeError(f"container runtime bundle must contain exactly one {OCI_RUNTIME_MEMBER}")
    member = found[0]
    if not member.isreg():
        raise RuntimeError(f"{OCI_RUNTIME_MEMBER} in the container runtime bundle is not a regular file")
    if member.size > OCI_RUNTIME_MAX_BYTES:
        raise RuntimeError(f"{OCI_RUNTIME_MEMBER} in the container runtime bundle is too large")
    return member


def install_oci_runtime_from_archive(
    archive_path: Path | str,
    *,
    archive_sha256: str,
    expected: str,
    destination: Path = OCI_RUNTIME_PATH,
    owner_uid: int = 0,
    owner_gid: int = 0,
    trusted_parents=None,
) -> bool:
    """Install crun from the container runtime bundle as a root-owned P.

    The archive is opened once, without following a link, and everything
    (its digest, the member walk, the copy) reads that one descriptor. The
    copy is hashed while it is written and must be the pinned digest
    `expected`: that, not the bundle, is the authority. Returns True if P
    was (re)written, False if it already was the pinned crun."""
    dirfd = open_oci_runtime_dir(
        destination.parent,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
        trusted_parents=trusted_parents,
    )
    try:
        if installed_oci_runtime_ok(dirfd, destination.name, expected, owner_uid):
            return False
        fd = os.open(archive_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise RuntimeError("container runtime bundle is not a regular file")
            if _hash_fd(fd) != archive_sha256.strip().lower():
                raise RuntimeError("container runtime bundle checksum mismatch")
            os.lseek(fd, 0, os.SEEK_SET)
            with os.fdopen(os.dup(fd), "rb") as handle, tarfile.open(fileobj=handle, mode="r:xz") as archive:
                member = crun_member(archive)
                source = archive.extractfile(member)
                if source is None:
                    raise RuntimeError(f"could not read {OCI_RUNTIME_MEMBER}")
                tmp: str | None = f".{destination.name}.{os.getpid()}.{os.urandom(4).hex()}"
                out = os.open(
                    tmp,
                    os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=dirfd,
                )
                try:
                    h = hashlib.sha256()
                    written = 0
                    try:
                        while True:
                            chunk = source.read(1024 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > OCI_RUNTIME_MAX_BYTES:
                                raise RuntimeError(f"{OCI_RUNTIME_MEMBER} is too large")
                            h.update(chunk)
                            _write_all(out, chunk)
                        if h.hexdigest() != expected:
                            raise RuntimeError(
                                f"{OCI_RUNTIME_MEMBER} in the container runtime bundle is not the pinned crun"
                            )
                        os.fsync(out)
                        # what is on disk, not what was meant to be written:
                        # a bad copy is unlinked and the old P stays
                        if os.fstat(out).st_size != written or _hash_fd(out) != expected:
                            raise RuntimeError(f"the copy of {OCI_RUNTIME_MEMBER} is not the pinned crun")
                        os.fchown(out, owner_uid, owner_gid)
                        os.fchmod(out, 0o755)
                    finally:
                        os.close(out)
                    os.rename(tmp, destination.name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
                    tmp = None
                finally:
                    source.close()
                    if tmp is not None:
                        try:
                            os.unlink(tmp, dir_fd=dirfd)
                        except OSError:
                            pass
        finally:
            os.close(fd)
        os.fsync(dirfd)
        if not installed_oci_runtime_ok(dirfd, destination.name, expected, owner_uid):
            raise RuntimeError(f"{destination} is not the pinned crun after installing it")
        return True
    finally:
        os.close(dirfd)


# Beside P, on a host configured for separate: the daemon then treats its
# data directory (and its quarantine store) as provisioned state, so a
# deleted one is refused instead of looking like a fresh host.
SEPARATE_UID_MARKER = OCI_RUNTIME_PATH.parent / ".separate-uid-installed"


def separate_uid_marker_ok(dirfd: int, name: str, owner_uid: int = 0, owner_gid: int = 0) -> bool:
    """False if absent; True if a regular owner:owner 0444 file (one link);
    raises for anything else (a symlink, another mode or owner)."""
    try:
        st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    if (
        not stat.S_ISREG(st.st_mode)
        or st.st_uid != owner_uid
        or st.st_gid != owner_gid
        or stat.S_IMODE(st.st_mode) != 0o444
        or st.st_nlink != 1
    ):
        raise RuntimeError(f"{name} beside the pinned crun is not a {owner_uid}:{owner_gid} 0444 regular file")
    return True


def install_separate_uid_marker(
    destination: Path = SEPARATE_UID_MARKER,
    *,
    owner_uid: int = 0,
    owner_gid: int = 0,
    trusted_parents=None,
) -> bool:
    """Create the (empty) marker through P's directory descriptor with
    O_CREAT|O_EXCL|O_NOFOLLOW, set it owner:owner 0444 on its fd and fsync
    the directory; an existing one is verified, never fixed up. Returns True
    if it was created."""
    dirfd = open_oci_runtime_dir(
        destination.parent,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
        trusted_parents=trusted_parents,
    )
    try:
        if separate_uid_marker_ok(dirfd, destination.name, owner_uid, owner_gid):
            return False
        try:
            fd = os.open(
                destination.name,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                0o400,
                dir_fd=dirfd,
            )
        except FileExistsError:
            # appeared meanwhile: verified like any existing one
            if not separate_uid_marker_ok(dirfd, destination.name, owner_uid, owner_gid):
                raise RuntimeError(f"{destination} is missing after it appeared") from None
            return False
        try:
            os.fchown(fd, owner_uid, owner_gid)
            os.fchmod(fd, 0o444)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(dirfd)
        if not separate_uid_marker_ok(dirfd, destination.name, owner_uid, owner_gid):
            raise RuntimeError(f"{destination} is missing after writing it")
        return True
    finally:
        os.close(dirfd)


def install_oci_runtime(cfg: BootstrapConfig, bundle: BundleSpec) -> None:
    """The root step for the pinned OCI runtime (see the daemon's
    oci-runtime.ts). A separate-uid host refuses starts without it, so there
    a failure fails bootstrap; elsewhere it is logged."""
    try:
        expected = pinned_crun_sha256()
        if not bundle.sha256 or not bundle.sha256.strip():
            raise RuntimeError("container runtime bundle checksum is required for crun")
        remote = Path(bundle.remote)
        try:
            changed = install_oci_runtime_from_archive(
                remote, archive_sha256=bundle.sha256, expected=expected
            )
        except (FileNotFoundError, RuntimeError) as err:
            if not isinstance(err, FileNotFoundError) and "bundle checksum mismatch" not in str(err):
                raise
            # not downloaded (the bundle was already current) or an older one
            download_file(cfg, bundle.url, str(remote))
            changed = install_oci_runtime_from_archive(
                remote, archive_sha256=bundle.sha256, expected=expected
            )
        log_line(
            cfg,
            f"bootstrap: pinned crun {'installed' if changed else 'already installed'} at {OCI_RUNTIME_PATH}",
        )
        if cfg.project_runtime_uid_mode == "separate":
            install_separate_uid_marker()
            log_line(cfg, f"bootstrap: separate-uid marker verified at {SEPARATE_UID_MARKER}")
    except Exception as err:
        if cfg.project_runtime_uid_mode == "separate":
            raise
        log_line(cfg, f"bootstrap: WARNING: could not install the pinned crun: {err}")


ROOT_UID = 0


def chown_root(path: Path | str) -> None:
    os.lchown(path, ROOT_UID, ROOT_UID)


def root_owned_parents(path: Path, lstat=os.lstat) -> bool:
    """True if every directory above path is owned by root, isn't writable
    by group or others and isn't a symlink."""
    for parent in Path(path).parents:
        try:
            st = lstat(parent)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            return False
    return True


def prepare_root_dir(root: Path) -> None:
    """Creates root (0755, root-owned). Fails closed if root is a symlink or
    a directory above it could be changed by another user."""
    if root.is_symlink():
        raise RuntimeError(f"{root} is a symlink")
    if not root_owned_parents(root):
        raise RuntimeError(f"a directory above {root} isn't root-owned")
    root.mkdir(parents=True, exist_ok=True)
    chown_root(root)
    os.chmod(root, 0o755)


def root_owned_tree(path: Path) -> bool:
    """True if path is a directory (not a symlink) and everything in it is
    owned by root, not writable by group or others and not setuid/setgid,
    with every symlink resolving inside it."""
    if path.is_symlink() or not path.is_dir():
        return False
    base = os.path.realpath(path)
    for dirpath, dirnames, filenames in os.walk(path):
        for entry in [dirpath, *(os.path.join(dirpath, n) for n in dirnames + filenames)]:
            st = os.lstat(entry)
            if stat.S_ISLNK(st.st_mode):
                target = os.path.realpath(entry)
                if target != base and not target.startswith(base + os.sep):
                    return False
                continue
            if (
                st.st_uid != ROOT_UID
                or st.st_mode & 0o022
                or st.st_mode & (stat.S_ISUID | stat.S_ISGID)
            ):
                return False
    return True


def node_tree_ok(path: Path) -> bool:
    node = path / "bin" / "node"
    return root_owned_tree(path) and node.is_file() and not node.is_symlink()


def current_node_version(root: Path) -> str | None:
    """The version root/current points at, if it is a plain version name
    whose tree checks out."""
    current = root / "current"
    if not current.is_symlink():
        return None
    name = os.readlink(current)
    if not re.fullmatch(r"v\d+\.\d+\.\d+", name) or not node_tree_ok(root / name):
        return None
    return name


def node_dist_arch() -> str:
    machine = os.uname().machine
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(
        machine
    )
    if arch is None:
        raise RuntimeError(f"unsupported architecture for node: {machine}")
    return arch


def node_version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.lstrip("v").split("."))


def node_version_selector(cfg: BootstrapConfig) -> str:
    """cfg.node_version as "26", "26.12" or "26.12.1" (an optional leading
    "v" is dropped). nvm aliases such as "lts/*" or "node" aren't supported:
    they are refused rather than reinterpreted."""
    wanted = cfg.node_version.strip()
    wanted = wanted[1:] if wanted.startswith("v") else wanted
    if not re.fullmatch(r"\d+(\.\d+){0,2}", wanted):
        raise RuntimeError(
            f"unsupported node version {cfg.node_version!r}: use a major, "
            "major.minor or exact version (e.g. 26, 26.12 or 26.12.1)"
        )
    return wanted


def node_version_matches(version: str, selector: str) -> bool:
    """True if version (e.g. "v26.12.1") is selector or within it."""
    return version == f"v{selector}" or version.startswith(f"v{selector}.")


def resolve_node_version(cfg: BootstrapConfig) -> str:
    """The node release for cfg.node_version: as given if exact ("26.12.1"),
    else the newest release that matches it ("26" or "26.12"), as nvm picks."""
    selector = node_version_selector(cfg)
    if re.fullmatch(r"\d+\.\d+\.\d+", selector):
        return f"v{selector}"
    releases = fetch_json(cfg, f"{NODE_DIST_URL}/index.json")
    versions = [
        str(entry.get("version", ""))
        for entry in releases
        if isinstance(entry, dict)
        and re.fullmatch(r"v\d+\.\d+\.\d+", str(entry.get("version", "")))
        and node_version_matches(str(entry.get("version", "")), selector)
    ]
    if not versions:
        raise RuntimeError(f"no node release found for {cfg.node_version}")
    return max(versions, key=node_version_key)


def extract_node_archive(archive: Path, dest: Path) -> None:
    """Unpacks node-<v>-linux-<arch>.tar.xz into dest without its top
    directory. The data filter refuses links out of the tree and device
    files, and clears setuid/setgid and group/other write bits."""
    with tarfile.open(archive, "r:xz") as tar:
        members = []
        for member in tar.getmembers():
            parts = PurePosixPath(member.name).parts
            if len(parts) < 2:
                continue
            member.name = str(PurePosixPath(*parts[1:]))
            members.append(member)
        tar.extractall(dest, members=members, filter="data")


def node_versions_in_use(root: Path, proc_root: str = "/proc") -> set[str]:
    """Versions under root that a process runs, or that a mount namespace
    (a project container's) has mounted (kept when pruning)."""
    used: set[str] = set()
    prefix = str(root) + "/"
    try:
        dev = os.stat(root).st_dev
        device = f"{os.major(dev)}:{os.minor(dev)}"
    except OSError:
        device = None
    # the mount's source path within its filesystem: .../<root name>/<version>
    mounted = re.compile(rf"/{re.escape(root.name)}/([^/\s]+)(?:/|$)")
    try:
        pids = [name for name in os.listdir(proc_root) if name.isdigit()]
    except OSError:
        return used
    namespaces: set[str] = set()
    for pid in pids:
        try:
            exe = os.readlink(os.path.join(proc_root, pid, "exe"))
            if exe.startswith(prefix):
                used.add(exe[len(prefix) :].split("/", 1)[0])
        except OSError:
            pass
        if device is None:
            continue
        try:
            namespace = os.readlink(os.path.join(proc_root, pid, "ns", "mnt"))
        except OSError:
            continue
        if namespace in namespaces:
            continue
        try:
            with open(os.path.join(proc_root, pid, "mountinfo")) as f:
                lines = f.read().splitlines()
        except OSError:
            continue  # (e.g. it exited) another process may show the namespace
        namespaces.add(namespace)
        for line in lines:
            fields = line.split()
            if len(fields) > 4 and fields[2] == device:
                match = mounted.search(fields[3])
                if match:
                    used.add(match.group(1))
    return used


def install_node(cfg: BootstrapConfig, *, root: Path = NODE_ROOT) -> Path:
    """Installs node as root under root/<version> (checked against the
    release's SHASUMS256.txt), points root/current at it and prunes old
    versions that no process runs. Returns the node binary."""
    log_line(cfg, f"bootstrap: installing node {cfg.node_version} under {root}")
    prepare_root_dir(root)
    current = root / "current"
    selector = node_version_selector(cfg)
    try:
        version = resolve_node_version(cfg)
    except Exception as exc:
        installed = current_node_version(root)
        if installed and node_version_matches(installed, selector):
            log_line(
                cfg,
                f"bootstrap: unable to look up node releases ({exc}); keeping {installed}",
            )
            return current / "bin" / "node"
        raise
    target = root / version
    if not node_tree_ok(target):
        name = f"node-{version}-linux-{node_dist_arch()}.tar.xz"
        with tempfile.TemporaryDirectory(dir=root, prefix=".install-") as tmp:
            archive = Path(tmp) / name
            sums = Path(tmp) / "SHASUMS256.txt"
            download_file(cfg, f"{NODE_DIST_URL}/{version}/{name}", str(archive))
            download_file(cfg, f"{NODE_DIST_URL}/{version}/SHASUMS256.txt", str(sums))
            expected = next(
                (
                    line.split()[0]
                    for line in sums.read_text(encoding="utf-8").splitlines()
                    if line.split()[1:] == [name]
                ),
                None,
            )
            if not expected:
                raise RuntimeError(f"no checksum for {name} in SHASUMS256.txt")
            verify_sha256(cfg, str(archive), expected)
            staging = Path(tmp) / "node"
            staging.mkdir()
            extract_node_archive(archive, staging)
            if not (staging / "bin" / "node").is_file():
                raise RuntimeError(f"{name} has no bin/node")
            for dirpath, _dirnames, filenames in os.walk(staging):
                for entry in [dirpath, *(os.path.join(dirpath, f) for f in filenames)]:
                    chown_root(entry)
            os.chmod(staging, 0o755)
            if not root_owned_tree(staging):
                raise RuntimeError(f"{name} did not unpack as a root-owned tree")
            # Only now that the replacement is ready: move a tree we can't
            # trust out of the way rather than deleting it, since project
            # containers may have it mounted (removed once nothing uses it).
            if target.is_symlink() or target.is_file():
                target.unlink()
            elif target.exists():
                log_line(cfg, f"bootstrap: replacing {target}: not entirely root-owned")
                os.rename(target, root / f".replaced-{version}-{time.time_ns()}")
            os.rename(staging, target)
    link = root / f".current-{os.getpid()}"
    if link.is_symlink() or link.exists():
        link.unlink()
    os.symlink(version, link)
    os.replace(link, current)
    in_use = node_versions_in_use(root) | {version}
    versions = sorted(
        (
            entry.name
            for entry in root.iterdir()
            if entry.is_dir()
            and not entry.is_symlink()
            and re.fullmatch(r"v\d+\.\d+\.\d+", entry.name)
        ),
        key=node_version_key,
        reverse=True,
    )
    for old in versions[NODE_KEEP_VERSIONS:]:
        if old not in in_use:
            log_line(cfg, f"bootstrap: removing node {old}")
            shutil.rmtree(root / old, ignore_errors=True)
    for entry in root.iterdir():
        if entry.name.startswith(".replaced-") and entry.name not in in_use:
            log_line(cfg, f"bootstrap: removing replaced node tree {entry.name}")
            shutil.rmtree(entry, ignore_errors=True)
    return current / "bin" / "node"


def install_node_runtime_libs(
    cfg: BootstrapConfig,
    *,
    root: Path = NODE_RUNTIME_LIBS_ROOT,
    candidates: tuple[str, ...] = HOST_LIBATOMIC_CANDIDATES,
) -> None:
    """Publishes the host's libatomic.so.1 (node needs it in older project
    images) as a root-owned file; project-host mounts the directory."""
    source = next((c for c in candidates if os.path.isfile(c)), None)
    if source is None:
        log_line(cfg, "bootstrap: libatomic.so.1 not found; skipping node runtime libs")
        return
    prepare_root_dir(root)
    target = root / "libatomic.so.1"
    data = Path(source).read_bytes()
    try:
        st = os.lstat(target)
    except OSError:
        st = None
    if (
        st is not None
        and stat.S_ISREG(st.st_mode)
        and st.st_uid == ROOT_UID
        and st.st_mode & 0o7777 == 0o644
        and st.st_nlink == 1
        and target.read_bytes() == data
    ):
        # Current and only ever writable by root: keep this inode. Anything
        # else gets a new inode even with equal bytes, since a process that
        # opened the old one for writing would keep that descriptor.
        return
    if target.is_dir() and not target.is_symlink():
        shutil.rmtree(target)
    # Never rewrite the published file in place: running processes may map
    # it. os.replace also replaces a symlink rather than following it.
    staged = root / f".libatomic.so.1.{os.getpid()}"
    staged.write_bytes(data)
    chown_root(staged)
    os.chmod(staged, 0o644)
    os.replace(staged, target)
    log_line(cfg, f"bootstrap: published {source} as {target}")


# `setcap cap_net_bind_service=+ep` as the kernel stores it (struct
# vfs_cap_data, revision 2): the effective flag, then permitted and inheritable
# for capabilities 0-31 and 32-63. CAP_NET_BIND_SERVICE is 10.
NODE_BIND_SERVICE_CAPABILITY = struct.pack("<5I", 0x02000001, 1 << 10, 0, 0, 0)


def configure_node_bind_service_capability(cfg: BootstrapConfig) -> None:
    direct_port = next(
        (
            line.split("=", 1)[1].strip()
            for line in cfg.env_lines
            if line.startswith("COCALC_PROJECT_HOST_DIRECT_HTTPS_PORT=")
        ),
        "",
    )
    if not direct_port:
        return
    # Everything this step depends on (the node binary and its tree) is
    # checked first, so any failure skips only the capability: the HTTPS
    # listener then can't bind, and the rest of the reconcile still runs.
    try:
        set_node_bind_service_capability(cfg)
    except Exception as err:
        log_line(cfg, f"bootstrap: refusing to set the node bind capability: {err}")


def set_node_bind_service_capability(cfg: BootstrapConfig) -> None:
    # The capability must be on the binary the project-host wrapper runs: the
    # root-owned node under NODE_ROOT (#1526) when it is executable, else the
    # runtime user's nvm node (the wrapper's fallback).
    if os.access(NODE_ROOT / "current" / "bin" / "node", os.X_OK):
        set_root_node_bind_service_capability(cfg)
    else:
        set_nvm_node_bind_service_capability(cfg)


def set_root_node_bind_service_capability(cfg: BootstrapConfig) -> None:
    # NODE_ROOT is root's, so resolving its "current" link is safe; bin/ and the
    # binary are then opened without following a symlink and must be root's own regular,
    # not group/other-writable file, and the capability is set on that
    # descriptor (setcap takes only a path).
    root = NODE_ROOT.resolve()
    release = (NODE_ROOT / "current").resolve()  # only the "current" link is followed
    if not release.is_relative_to(root) or release == root:
        raise RuntimeError("unable to resolve the project-host node binary")
    node_path = release / "bin" / "node"
    dirfd = open_dir_nofollow(str(release / "bin"))
    try:
        try:
            fd = os.open(
                "node",
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=dirfd,
            )
        except OSError as err:
            if err.errno == errno.ELOOP:
                raise UnsafeRuntimePath(f"{node_path} is a symlink") from err
            raise
    finally:
        os.close(dirfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeRuntimePath(f"{node_path} is not a regular file")
        if st.st_uid != 0:
            raise UnsafeRuntimePath(f"{node_path} is owned by uid {st.st_uid}")
        if st.st_mode & 0o022:
            raise UnsafeRuntimePath(f"{node_path} is group/other-writable")
        log_line(cfg, f"bootstrap: allow project-host node to bind HTTPS port 443: {node_path}")
        os.setxattr(fd, "security.capability", NODE_BIND_SERVICE_CAPABILITY)
    finally:
        os.close(fd)


def set_nvm_node_bind_service_capability(cfg: BootstrapConfig) -> None:
    # Fallback when the root-owned node isn't installed (the wrapper falls back to nvm too).
    nvm_dir = Path(runtime_home(cfg)) / ".nvm"
    result = run_cmd(
        cfg,
        [
            "bash",
            "-lc",
            f'export NVM_DIR="{nvm_dir}"; . "$NVM_DIR/nvm.sh"; nvm which default',
        ],
        "resolve project-host node binary",
        timeout=120,
        as_user=cfg.ssh_user,
    )
    output_lines = [line.strip() for line in (result.stdout or "").splitlines()]
    node_path = os.path.normpath(output_lines[-1]) if output_lines else ""
    versions_root = str(nvm_dir / "versions" / "node")
    if not node_path.startswith(versions_root + "/"):
        raise RuntimeError("unable to resolve the project-host nvm node binary")
    # The runtime user owns everything under its home, so the binary is opened
    # without following a symlink anywhere on its path, and the capability is
    # set on that descriptor (setcap takes only a path).
    dirfd = open_dir_nofollow(os.path.dirname(node_path))
    try:
        try:
            fd = os.open(
                os.path.basename(node_path),
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                dir_fd=dirfd,
            )
        except OSError as err:
            if err.errno == errno.ELOOP:
                raise UnsafeRuntimePath(f"{node_path} is a symlink") from err
            raise
    finally:
        os.close(dirfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise UnsafeRuntimePath(f"{node_path} is not a regular file")
        if st.st_uid != pwd.getpwnam(cfg.ssh_user).pw_uid:
            raise UnsafeRuntimePath(f"{node_path} is owned by uid {st.st_uid}")
        log_line(cfg, f"bootstrap: allow project-host node to bind HTTPS port 443: {node_path}")
        os.setxattr(fd, "security.capability", NODE_BIND_SERVICE_CAPABILITY)
    finally:
        os.close(fd)


def write_wrapper(cfg: BootstrapConfig) -> None:
    host_dir = project_host_runtime_root(cfg)
    bundle_root = cfg.project_host_bundle.current
    if not bundle_root:
        bundle_root = str(host_dir / "bundles" / "current")
    bundle_entry = f"{bundle_root}/bundle/index.js"
    runtime_home_dir = runtime_home(cfg)
    node_glob = f'$NVM_DIR/versions/node/v{cfg.node_version}*/bin/node'
    root_node = NODE_ROOT / "current" / "bin" / "node"
    wrapper = f"""#!/usr/bin/env bash
set -euo pipefail
# Node installed and owned by root (bootstrap); nvm only as a fallback.
NODE_BIN="{root_node}"
if [ ! -x "$NODE_BIN" ]; then
  RUNTIME_HOME="{runtime_home_dir}"
  export NVM_DIR="$RUNTIME_HOME/.nvm"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    . "$NVM_DIR/nvm.sh"
    nvm use --silent default >/dev/null 2>&1 || true
  fi
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  else
    shopt -s nullglob
    NODE_CANDIDATES=( {node_glob} )
    shopt -u nullglob
    if [ "${{#NODE_CANDIDATES[@]}}" -gt 0 ] && [ -x "${{NODE_CANDIDATES[0]}}" ]; then
      NODE_BIN="${{NODE_CANDIDATES[0]}}"
    else
      echo "node not found for project-host wrapper (looked in {root_node}, PATH and {node_glob})" >&2
      exit 127
    fi
  fi
fi
# project-host serves every project's filesystem API from one process on the
# shared libuv worker pool (default 4). Give it ample headroom so a few slow
# or large native copy/removal operations cannot starve unrelated fs/dns/zlib
# work for other projects. The sandbox layer additionally caps how many native
# async operations run at once. Honor an operator override if already set.
export UV_THREADPOOL_SIZE="${{UV_THREADPOOL_SIZE:-64}}"
exec "$NODE_BIN" "{bundle_entry}" "$@"
"""
    try:
        with runtime_bin_dir(cfg) as bin_fd:
            write_file_at(bin_fd, "project-host", wrapper, 0o755, runtime_file_owner(cfg))
    except UnsafeRuntimePath as err:
        # Skip only this write; the running services are left alone.
        log_line(cfg, f"bootstrap: refusing to write the project-host wrapper: {err}")


def write_helpers(cfg: BootstrapConfig) -> None:
    runtime_root = project_host_runtime_root(cfg)
    rootctl_path = project_host_rootctl_path(cfg)
    core_handler_path = rootctl_path.with_name("cocalc-project-host-core-handler")
    ctl = """#!/usr/bin/env bash
set -euo pipefail
cmd="${1:-status}"
shift || true
RUNTIME_ROOT="__RUNTIME_ROOT__"
bin="$RUNTIME_ROOT/bin/project-host"
pid_file="/mnt/cocalc/data/daemon.pid"
rootctl="__ROOTCTL__"
case "${cmd}" in
  start|ensure|restart|stop)
    exec sudo -n "${rootctl}" "${cmd}" "$@"
    ;;
  status)
    pid=""
    if [ -r "${pid_file}" ]; then
      pid="$(cat "${pid_file}" 2>/dev/null || true)"
    elif command -v sudo >/dev/null 2>&1; then
      pid="$(sudo -n cat "${pid_file}" 2>/dev/null || true)"
    fi
    if [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null; then
      echo "project-host running (pid ${pid})"
    else
      echo "project-host not running"
      exit 1
    fi
    ;;
  doctor)
    exec sudo -n "${rootctl}" doctor "$@"
    ;;
  *)
    echo "usage: ${0} {start|stop|restart|ensure|status|doctor}" >&2
    exit 2
    ;;
esac
"""
    ctl = ctl.replace("__RUNTIME_ROOT__", str(runtime_root))
    ctl = ctl.replace("__ROOTCTL__", str(rootctl_path))
    start_ph = """#!/usr/bin/env bash
set -euo pipefail
RUNTIME_ROOT="__RUNTIME_ROOT__"
CTL="$RUNTIME_ROOT/bin/ctl"
WATCHDOG_LOG="/mnt/cocalc/data/logs/project-host-watchdog.log"
for attempt in $(seq 1 60); do
  if mountpoint -q /mnt/cocalc; then
    mkdir -p "$(dirname "$WATCHDOG_LOG")"
    exec >>"$WATCHDOG_LOG" 2>&1
    if [ -x /usr/local/sbin/cocalc-runtime-storage ]; then
      sudo -n /usr/local/sbin/cocalc-runtime-storage grow-btrfs || true
    fi
    exec "$CTL" ensure
  fi
  echo "waiting for /mnt/cocalc mount (attempt $attempt/60)"
  sudo -n /usr/local/sbin/cocalc-mount-data || true
  sleep 5
done
echo "timeout waiting for /mnt/cocalc mount"
exit 1
"""
    logs_script = """#!/usr/bin/env bash
set -euo pipefail
lines="${1:-200}"
log_file="/mnt/cocalc/data/log"
if [ -r "$log_file" ]; then
  exec tail -n "$lines" -f "$log_file"
fi
if command -v sudo >/dev/null 2>&1 && sudo -n test -r "$log_file" >/dev/null 2>&1; then
  exec sudo -n tail -n "$lines" -f "$log_file"
fi
if [ -e "$log_file" ]; then
  echo "project-host log exists but is not readable: $log_file" >&2
else
  echo "project-host log not found at $log_file" >&2
fi
exit 1
"""
    acp_status_script = """#!/usr/bin/env bash
set -euo pipefail
data_dir="${DATA:-${COCALC_DATA:-/mnt/cocalc/data}}"
pid_file="$data_dir/acp-worker.pid"
log_file="$data_dir/logs/acp-worker.log"

echo "ACP worker status"
echo "================="
echo "data dir: $data_dir"
echo "pid file: $pid_file"
echo "log file: $log_file"
echo

if [ -f "$pid_file" ]; then
  pid="$(tr -d '[:space:]' < "$pid_file")"
  echo "worker pid: $pid"
  if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
    echo "worker state: running"
    ps -fp "$pid" || true
  else
    echo "worker state: pid file exists but process is not running"
  fi
else
  echo "worker state: pid file missing"
fi

echo
if [ -f "$log_file" ]; then
  echo "worker log: present"
  ls -lh "$log_file"
  echo
  echo "recent worker log lines:"
  tail -n 20 "$log_file" || true
else
  echo "worker log: missing"
fi

echo
if command -v podman >/dev/null 2>&1; then
  echo "codex containers:"
  podman ps -a --format "table {{.Names}}\\t{{.Status}}" | awk 'NR == 1 || $1 ~ /^codex-/'
else
  echo "podman not installed"
fi
"""
    acp_logs_script = """#!/usr/bin/env bash
set -euo pipefail
data_dir="${DATA:-${COCALC_DATA:-/mnt/cocalc/data}}"
log_file="$data_dir/logs/acp-worker.log"
lines="${1:-80}"
if ! [[ "$lines" =~ ^[0-9]+$ ]]; then
  echo "usage: ${0} [lines]" >&2
  exit 1
fi
if [ -f "$log_file" ]; then
  exec tail -n "$lines" -f "$log_file"
fi
echo "ACP worker log not found: $log_file" >&2
exit 1
"""
    logs_cf_script = """#!/usr/bin/env bash
set -euo pipefail
service="cocalc-cloudflared.service"
if ! command -v journalctl >/dev/null 2>&1; then
  echo "journalctl not found" >&2
  exit 1
fi
if ! sudo -n /usr/local/sbin/cocalc-cloudflared-ctl status >/dev/null 2>&1; then
  echo "cloudflared service not enabled on this host ($service)" >&2
  exit 1
fi
exec sudo -n /usr/local/sbin/cocalc-cloudflared-logs 200 follow
"""
    ctl_cf_script = """#!/usr/bin/env bash
set -euo pipefail
cmd="${1:-status}"
service="cocalc-cloudflared.service"
case "$cmd" in
  start|stop|restart|status)
    exec sudo -n /usr/local/sbin/cocalc-cloudflared-ctl "$cmd"
    ;;
  *)
    echo "usage: ${0} {start|stop|restart|status}" >&2
    exit 2
    ;;
esac
"""
    core_handler = """#!/usr/bin/env bash
set -euo pipefail
pid="${1:-}"
uid="${2:-}"
gid="${3:-}"
signal="${4:-}"
timestamp="${5:-}"
executable="${6:-project-host}"
runtime_user="__RUNTIME_USER__"
pid_file="/mnt/cocalc/data/project-host-app.pid"
# root's own dir: the data disk belongs to the runtime user, whose process
# crash runs this handler as root
core_dir="/var/lib/cocalc-project-host-core-dumps"
max_bytes=$((1024 * 1024 * 1024))

if ! [[ "${pid}" =~ ^[0-9]+$ ]] || ! [[ "${uid}" =~ ^[0-9]+$ ]]; then
  exit 0
fi
expected_uid="$(id -u "${runtime_user}" 2>/dev/null || true)"
expected_pid=""
if [ -f "${pid_file}" ] && [ ! -L "${pid_file}" ]; then
  expected_pid="$(head -c 32 -- "${pid_file}" 2>/dev/null | tr -d '[:space:]' || true)"
fi
if [ -z "${expected_uid}" ] || [ "${uid}" != "${expected_uid}" ] || [ "${pid}" != "${expected_pid}" ]; then
  exit 0
fi
supervisor_pid="$(tr '\\0' '\\n' < "/proc/${pid}/environ" 2>/dev/null | sed -n 's/^COCALC_PROJECT_HOST_SUPERVISOR_PID=//p' | tail -n1 || true)"
parent_pid="$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/${pid}/status" 2>/dev/null || true)"
if ! [[ "${supervisor_pid}" =~ ^[0-9]+$ ]] || [ "${parent_pid}" != "${supervisor_pid}" ]; then
  exit 0
fi

if [ -L "${core_dir}" ] || [ "$(stat -c %u /var/lib)" != "0" ]; then
  exit 0
fi
# on the root filesystem now: never let crashes fill it
reserve_bytes=$((5 * 1024 * 1024 * 1024))
avail_bytes="$(df --output=avail -B1 /var/lib 2>/dev/null | tail -n1 | tr -d '[:space:]' || true)"
if ! [[ "${avail_bytes}" =~ ^[0-9]+$ ]] || [ "${avail_bytes}" -lt $((max_bytes + reserve_bytes)) ]; then
  exit 0
fi
install -d -o root -g root -m 0700 "${core_dir}"
exec 9>"${core_dir}/capture.lock"
flock -x 9
safe_executable="$(printf '%s' "${executable}" | tr -cd 'A-Za-z0-9._:-' | cut -c1-48)"
[ -n "${safe_executable}" ] || safe_executable="project-host"
[[ "${timestamp}" =~ ^[0-9]+$ ]] || timestamp="$(date +%s)"
base="core.${safe_executable}.${pid}.${timestamp}"
tmp="$(mktemp "${core_dir}/.${base}.XXXXXX")"
chmod 0600 "${tmp}"
dd iflag=fullblock bs=1048576 count=1024 conv=sparse of="${tmp}" status=none || true
if [ ! -s "${tmp}" ]; then
  rm -f "${tmp}"
  exit 0
fi
mv "${tmp}" "${core_dir}/${base}"
cat > "${core_dir}/${base}.meta" <<META
captured_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
pid=${pid}
uid=${uid}
gid=${gid}
signal=${signal}
executable=${safe_executable}
supervisor_pid=${supervisor_pid}
max_bytes=${max_bytes}
META
chmod 0600 "${core_dir}/${base}" "${core_dir}/${base}.meta"

kept=0
while IFS= read -r name; do
  kept=$((kept + 1))
  if [ "${kept}" -gt 3 ]; then
    rm -f -- "${core_dir}/${name}" "${core_dir}/${name}.meta"
  fi
done < <(find "${core_dir}" -maxdepth 1 -type f -name 'core.*' ! -name '*.meta' -printf '%T@ %f\\n' | sort -nr | cut -d' ' -f2-)
"""
    core_handler = core_handler.replace("__RUNTIME_USER__", cfg.ssh_user)
    rootctl = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "cocalc-project-host-rootctl must run as root" >&2
  exit 1
fi
cmd="${1:-ensure}"
shift || true
cd /
RUNTIME_ROOT="__RUNTIME_ROOT__"
RUNTIME_USER="__RUNTIME_USER__"
RUNTIME_BIN="$RUNTIME_ROOT/bin/project-host"
PID_FILE="/mnt/cocalc/data/daemon.pid"
HOST_AGENT_PID_FILE="/mnt/cocalc/data/host-agent.pid"
CONAT_ROUTER_PID_FILE="/mnt/cocalc/data/conat-router.pid"
CONAT_PERSIST_PID_FILE="/mnt/cocalc/data/conat-persist.pid"
# root's alone, in a root-owned dir: a lock file in the runtime user's tmp
# could be swapped for a symlink, and opening it by path would follow it.
DAEMON_CONTROL_LOCK="/run/cocalc/project-host-daemon-control.lock"
DAEMON_CONTROL_LOCK_WAIT_SECONDS="${COCALC_PROJECT_HOST_CONTROL_LOCK_WAIT_SECONDS:-30}"
BOOTSTRAP_USER="__BOOTSTRAP_USER__"
BOOTSTRAP_LIFECYCLE_LOCK="__BOOTSTRAP_LIFECYCLE_LOCK__"
BOOTSTRAP_LIFECYCLE_LOCK_WAIT_SECONDS="${COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS:-300}"
FORENSICS_ROOT="/var/lib/cocalc-project-host-forensics"
MAX_FORENSICS_DURATION_SECONDS="30"
MAX_FORENSICS_FILE_BLOCKS="65536"
OOM_ADJ="${COCALC_PROJECT_HOST_OOM_SCORE_ADJ:__OOM_ADJ_LITERAL__}"
PROJECT_OOM_ADJ="500"
ENV_FILE="/etc/cocalc/project-host.env"
LOCAL_ENV_FILE="/etc/cocalc/project-host.local.env"
PROJECT_POOL_CGROUP_DEFAULT="__PROJECT_POOL_CGROUP__"
PROJECT_POOL_MEMORY_RESERVE_MB_DEFAULT="__PROJECT_POOL_MEMORY_RESERVE_MB__"
PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB="__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB__"
PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB="__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB__"
MIN_PROJECT_POOL_MEMORY_MB="__MIN_PROJECT_POOL_MEMORY_MB__"
PROJECT_POOL_CPU_RESERVE_CORES_DEFAULT="__PROJECT_POOL_CPU_RESERVE_CORES__"
PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES="__PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES__"
PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES="__PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES__"
PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR="__PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR__"
MIN_PROJECT_POOL_CPU_CORES="__MIN_PROJECT_POOL_CPU_CORES__"
PROJECT_POOL_CPU_PERIOD_US="__PROJECT_POOL_CPU_PERIOD_US__"
SYSCTL_CONFIG_PATH="/etc/sysctl.d/90-cocalc-project-host.conf"
CORE_SYSCTL_CONFIG_PATH="/etc/sysctl.d/91-cocalc-project-host-core.conf"
HARDENING_SYSCTL_CONFIG_PATH="/etc/sysctl.d/92-cocalc-project-host-hardening.conf"
LEGACY_CORE_SUDOERS_CONFIG_PATH="/etc/sudoers.d/cocalc-project-host-core"
CORE_HANDLER="/usr/local/sbin/cocalc-project-host-core-handler"
CORE_ORIGINAL_PATTERN="/var/lib/cocalc/project-host-core-pattern.original"
CORE_ORIGINAL_PIPE_LIMIT="/var/lib/cocalc/project-host-core-pipe-limit.original"
CORE_PATTERN="|/usr/local/sbin/cocalc-project-host-core-handler %P %u %g %s %t %e"
HELPER_SCHEMA_VERSION="__HELPER_SCHEMA_VERSION__"

deny() {
  local code="$1"
  local detail="$2"
  echo "SECURITY_DENY code=${code} detail=${detail}" >&2
  exit 2
}

run_daemon() {
  cd /
  sudo -n -u "${RUNTIME_USER}" -H "${RUNTIME_BIN}" daemon "$@"
}

acquire_daemon_control_lock() {
  local lock_dir old_umask
  ensure_owned_runtime_dir /mnt/cocalc/data/tmp
  lock_dir="$(dirname "${DAEMON_CONTROL_LOCK}")"
  # /run is a tmpfs: (re)create the dir each time, and use it only if it is
  # exactly root's 0711 directory.
  install -d -o root -g root -m 0711 "${lock_dir}"
  if [ -L "${lock_dir}" ] || [ "$(stat -c '%u:%g %a %F' "${lock_dir}")" != "0:0 711 directory" ]; then
    echo "refusing daemon control lock dir ${lock_dir}: not root's 0711 directory" >&2
    exit 1
  fi
  # root-only, so the runtime user can't open it and hold the lock
  old_umask="$(umask)"
  umask 077
  exec 8>>"${DAEMON_CONTROL_LOCK}"
  umask "${old_umask}"
  chmod 0600 "${DAEMON_CONTROL_LOCK}"
  if ! flock -x -w "${DAEMON_CONTROL_LOCK_WAIT_SECONDS}" 8; then
    echo "timed out waiting for project-host daemon control lock" >&2
    exit 1
  fi
}

acquire_bootstrap_lifecycle_lock() {
  install -d -o "${BOOTSTRAP_USER}" -g "${BOOTSTRAP_USER}" -m 0700 \
    "$(dirname "${BOOTSTRAP_LIFECYCLE_LOCK}")"
  touch "${BOOTSTRAP_LIFECYCLE_LOCK}"
  chown "${BOOTSTRAP_USER}:${BOOTSTRAP_USER}" "${BOOTSTRAP_LIFECYCLE_LOCK}"
  chmod 0600 "${BOOTSTRAP_LIFECYCLE_LOCK}"
  exec 7>>"${BOOTSTRAP_LIFECYCLE_LOCK}"
  if ! flock -x -w "${BOOTSTRAP_LIFECYCLE_LOCK_WAIT_SECONDS}" 7; then
    echo "timed out waiting for bootstrap lifecycle lock" >&2
    exit 1
  fi
}

# Like acquire_bootstrap_lifecycle_lock, but never waits: returns 1 (and
# holds nothing) if bootstrap holds the lock.
try_acquire_bootstrap_lifecycle_lock() {
  install -d -o "${BOOTSTRAP_USER}" -g "${BOOTSTRAP_USER}" -m 0700 \
    "$(dirname "${BOOTSTRAP_LIFECYCLE_LOCK}")"
  touch "${BOOTSTRAP_LIFECYCLE_LOCK}"
  chown "${BOOTSTRAP_USER}:${BOOTSTRAP_USER}" "${BOOTSTRAP_LIFECYCLE_LOCK}"
  chmod 0600 "${BOOTSTRAP_LIFECYCLE_LOCK}"
  exec 7>>"${BOOTSTRAP_LIFECYCLE_LOCK}"
  if ! flock -x -n 7; then
    exec 7>&-
    return 1
  fi
}

apply_project_host_sysctls() {
  rm -f \
    /etc/sysctl.d/60-cocalc-project-host-keyring.conf \
    /etc/sysctl.d/60-cocalc-project-host-inotify.conf
  cat > "${SYSCTL_CONFIG_PATH}" <<'SYSCTL'
# Managed by CoCalc project-host.
# Keep these limits high enough for many rootless project containers,
# but low enough that drift is visible before one project can dominate.
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 2097152
fs.inotify.max_queued_events = 65536
kernel.keys.maxkeys = 20000
kernel.keys.maxbytes = 25000000
# Project listeners use 30,000-59,999. Exclude those ports from ephemeral
# client allocation while preserving a large ephemeral pool around them.
net.ipv4.ip_local_port_range = 10000 65535
net.ipv4.ip_local_reserved_ports = 30000-59999
SYSCTL
  chmod 0644 "${SYSCTL_CONFIG_PATH}"
  sysctl -p "${SYSCTL_CONFIG_PATH}"
  apply_kernel_hardening_sysctls
}

# Before every daemon start: io_uring_disabled only refuses new rings, so a
# daemon started first would keep the ring its event loop created. Never
# fails the start: drift is reported by project-host and admin health.
apply_kernel_hardening_sysctls() {
  # Keep in sync with KERNEL_HARDENING_SYSCTLS (bootstrap.py) and
  # PROJECT_HOST_KERNEL_HARDENING (conat/project-host/kernel-hardening.ts).
  cat > "${HARDENING_SYSCTL_CONFIG_PATH}" <<'SYSCTL'
# Managed by CoCalc project-host: kernel attack surface reduction.
kernel.io_uring_disabled = 2
vm.unprivileged_userfaultfd = 0
SYSCTL
  chmod 0644 "${HARDENING_SYSCTL_CONFIG_PATH}"
  sysctl -e -p "${HARDENING_SYSCTL_CONFIG_PATH}" >/dev/null ||
    echo "warning: unable to apply ${HARDENING_SYSCTL_CONFIG_PATH}" >&2
}

read_env_file_value() {
  local file="$1" key="$2"
  if [ -r "${file}" ]; then
    grep -E "^${key}=" "${file}" | tail -n1 | cut -d= -f2- || true
  fi
}

read_env_value() {
  local key="$1"
  if [ -r "${LOCAL_ENV_FILE}" ] && grep -qE "^${key}=" "${LOCAL_ENV_FILE}"; then
    read_env_file_value "${LOCAL_ENV_FILE}" "${key}"
    return
  fi
  read_env_file_value "${ENV_FILE}" "${key}"
}

env_value_is_true() {
  case "${1,,}" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

reconcile_app_core_dumps() {
  local desired current original original_pipe_limit
  rm -f "${LEGACY_CORE_SUDOERS_CONFIG_PATH}"
  desired="$(read_env_value COCALC_PROJECT_HOST_APP_CORE_DUMPS)"
  current="$(cat /proc/sys/kernel/core_pattern 2>/dev/null || true)"
  if env_value_is_true "${desired}"; then
    if [ ! -x "${CORE_HANDLER}" ]; then
      echo "missing project-host core handler: ${CORE_HANDLER}" >&2
      return 1
    fi
    install -d -o root -g root -m 0755 "$(dirname "${CORE_ORIGINAL_PATTERN}")"
    if [ ! -e "${CORE_ORIGINAL_PATTERN}" ]; then
      printf '%s\n' "${current}" > "${CORE_ORIGINAL_PATTERN}"
      chmod 0600 "${CORE_ORIGINAL_PATTERN}"
    fi
    if [ ! -e "${CORE_ORIGINAL_PIPE_LIMIT}" ]; then
      cat /proc/sys/kernel/core_pipe_limit > "${CORE_ORIGINAL_PIPE_LIMIT}"
      chmod 0600 "${CORE_ORIGINAL_PIPE_LIMIT}"
    fi
    cat > "${CORE_SYSCTL_CONFIG_PATH}" <<SYSCTL
# Managed by CoCalc project-host. The handler accepts only the supervised app PID.
kernel.core_pattern = ${CORE_PATTERN}
kernel.core_pipe_limit = 4
SYSCTL
    chmod 0644 "${CORE_SYSCTL_CONFIG_PATH}"
    sysctl -w "kernel.core_pattern=${CORE_PATTERN}" >/dev/null
    sysctl -w kernel.core_pipe_limit=4 >/dev/null
    return
  fi
  if [ -e "${CORE_SYSCTL_CONFIG_PATH}" ] || [ "${current}" = "${CORE_PATTERN}" ]; then
    rm -f "${CORE_SYSCTL_CONFIG_PATH}"
    original="$(cat "${CORE_ORIGINAL_PATTERN}" 2>/dev/null || true)"
    if [ -n "${original}" ]; then
      sysctl -w "kernel.core_pattern=${original}" >/dev/null
    fi
    original_pipe_limit="$(cat "${CORE_ORIGINAL_PIPE_LIMIT}" 2>/dev/null || true)"
    if [[ "${original_pipe_limit}" =~ ^[0-9]+$ ]]; then
      sysctl -w "kernel.core_pipe_limit=${original_pipe_limit}" >/dev/null
    fi
    rm -f "${CORE_ORIGINAL_PATTERN}" "${CORE_ORIGINAL_PIPE_LIMIT}"
  fi
}

runtime_uid() {
  id -u "${RUNTIME_USER}"
}

runtime_gid() {
  id -g "${RUNTIME_USER}"
}

runtime_user_run_dir() {
  printf '/run/user/%s\n' "$(runtime_uid)"
}

default_podman_runtime_dir() {
  printf '/mnt/cocalc/data/tmp/cocalc-podman-runtime-%s\n' "$(runtime_uid)"
}

podman_runtime_dir() {
  local value
  value="$(read_env_value COCALC_PODMAN_RUNTIME_DIR)"
  if [ -z "${value}" ]; then
    value="$(read_env_value XDG_RUNTIME_DIR)"
  fi
  if [ -n "${value}" ]; then
    printf '%s\n' "${value}"
  else
    default_podman_runtime_dir
  fi
}

container_runtime_current() {
  local value
  value="$(read_env_value COCALC_CONTAINER_RUNTIME_CURRENT)"
  if [ -z "${value}" ]; then
    value="/opt/cocalc/container-runtime/current"
  fi
  if [ -x "${value}/bin/podman" ]; then
    printf '%s\n' "${value}"
  fi
}

run_podman_as_runtime() {
  local timeout_value="$1" runtime_dir="$2" cgroup_manager="$3"
  local container_runtime podman_bin
  local -a timeout_args=() podman_prefix=()
  shift 3
  if [ "${timeout_value}" != "0" ]; then
    timeout_args=(/usr/bin/timeout "${timeout_value}")
  fi
  # Ubuntu's unprivileged-userns restriction grants Podman access through the
  # distro AppArmor profile. Our versioned Podman binary lives under /opt, so
  # explicitly enter that profile when it is available.
  if command -v aa-exec >/dev/null 2>&1 && \
     grep -q '^podman ' /sys/kernel/security/apparmor/profiles 2>/dev/null; then
    podman_prefix=(aa-exec -p podman --)
  fi
  container_runtime="$(container_runtime_current)"
  if [ -n "${container_runtime}" ]; then
    podman_bin="${container_runtime}/bin/podman"
    "${timeout_args[@]}" sudo -n -u "${RUNTIME_USER}" -H env \
      XDG_RUNTIME_DIR="${runtime_dir}" \
      COCALC_PODMAN_RUNTIME_DIR="${runtime_dir}" \
      CONTAINERS_CGROUP_MANAGER="${cgroup_manager}" \
      CONTAINERS_CONF_OVERRIDE="${container_runtime}/etc/containers/containers.conf" \
      PATH="${container_runtime}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      "${podman_prefix[@]}" "${podman_bin}" "$@"
    return
  fi
  "${timeout_args[@]}" sudo -n -u "${RUNTIME_USER}" -H env \
    XDG_RUNTIME_DIR="${runtime_dir}" \
    COCALC_PODMAN_RUNTIME_DIR="${runtime_dir}" \
    CONTAINERS_CGROUP_MANAGER="${cgroup_manager}" \
    "${podman_prefix[@]}" podman "$@"
}

run_as_runtime_user() {
  (cd / && sudo -n -u "${RUNTIME_USER}" -H "$@")
}

remove_runtime_path() {
  # Parents such as /mnt/cocalc/data are the runtime user's, so root never
  # walks into a directory here: anything inside could have been moved in
  # from elsewhere. The runtime user empties it (then, for files of its
  # subordinate ids, through `podman unshare`); root only removes the top
  # entry (a file, a link, or the emptied directory) through its parent's
  # descriptor. A symlinked parent is refused (nothing removed). Nothing
  # falls back to deleting as root.
  local path="$1" cgroup_manager
  remove_runtime_path_entry "${path}" && return 0
  run_as_runtime_user rm -rf --one-file-system -- "${path}" >/dev/null 2>&1 || true
  remove_runtime_path_entry "${path}" && return 0
  cgroup_manager="$(read_env_value CONTAINERS_CGROUP_MANAGER)"
  run_podman_as_runtime 60s "$(podman_runtime_dir)" "${cgroup_manager:-cgroupfs}" \\
    unshare rm -rf --one-file-system -- "${path}" >/dev/null 2>&1 || true
  remove_runtime_path_entry "${path}" && return 0
  echo "could not empty ${path} as runtime uid:gid $(runtime_uid):$(runtime_gid) (left: $(remove_runtime_path_entry "${path}" residue)); refusing root fallback (#94)" >&2
  return 1
}

remove_runtime_path_entry() {
  # Exit 0 once the path is gone (or refused), 3 while it is a directory
  # with entries: never recursive. With "residue", it only prints at most
  # 3 top-level entries left, as name (uid:gid), for the operator: one lazy
  # scan, lstat only, nothing opened below the path.
  python3 -I - "$1" "${2:-remove}" <<'PY'
import errno
import os
import stat
import sys

path, mode = sys.argv[1], sys.argv[2]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
parts = [part for part in path.split("/") if part]
if not parts:
    sys.exit("refusing to remove /")


def residue(top_fd, limit=3):
    found = []
    try:
        with os.scandir(top_fd) as entries:
            for entry in entries:
                if len(found) >= limit:
                    break
                try:
                    info = os.stat(entry.name, dir_fd=top_fd, follow_symlinks=False)
                    owner = f"{info.st_uid}:{info.st_gid}"
                except OSError:
                    owner = "?"
                found.append(f"{ascii(entry.name[:64])} ({owner})")
    except OSError:
        pass
    return ", ".join(found) or "unknown"


fd = os.open("/", flags)
try:
    for part in parts[:-1]:
        try:
            next_fd = os.open(part, flags, dir_fd=fd)
        except FileNotFoundError:
            sys.exit(0)
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR):
                print(f"refusing to remove {path}: {part} is a symlink or not a directory", file=sys.stderr)
                sys.exit(0)
            raise
        os.close(fd)
        fd = next_fd
    name = parts[-1]
    if mode == "residue":
        try:
            top_fd = os.open(name, flags, dir_fd=fd)
        except OSError:
            print("unknown")
            sys.exit(0)
        try:
            print(residue(top_fd))
        finally:
            os.close(top_fd)
        sys.exit(0)
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode):
            os.unlink(name, dir_fd=fd)
        else:
            os.rmdir(name, dir_fd=fd)
    except FileNotFoundError:
        pass
    except OSError as err:
        if err.errno in (errno.ENOTEMPTY, errno.EEXIST, errno.EBUSY):
            sys.exit(3)
        raise
finally:
    os.close(fd)
PY
}

ensure_owned_runtime_dir() {
  # Through descriptors, without following a symlink anywhere: a parent may
  # be the runtime user's own (e.g. /run/user/<uid>), so a chown or chmod by
  # path could be sent to any file.
  python3 -I - "$1" "$(runtime_uid)" "$(runtime_gid)" <<'PY'
import errno
import os
import sys

path, uid, gid = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
parts = [part for part in path.split("/") if part]
fd = os.open("/", flags)
try:
    for index, part in enumerate(parts):
        try:
            try:
                next_fd = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                os.mkdir(part, 0o700 if index == len(parts) - 1 else 0o755, dir_fd=fd)
                next_fd = os.open(part, flags, dir_fd=fd)
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR):
                sys.exit(f"refusing runtime dir {path}: {part} is a symlink or not a directory")
            raise
        os.close(fd)
        fd = next_fd
    os.fchown(fd, uid, gid)
    os.fchmod(fd, 0o700)
finally:
    os.close(fd)
PY
}

ensure_podman_runroot() {
  local uid gid runroot
  uid="$(runtime_uid)"
  gid="$(runtime_gid)"
  install -d -o root -g root -m 0711 \
    /run/cocalc \
    /run/cocalc/containers \
    /run/cocalc/containers/rootless
  runroot="/run/cocalc/containers/rootless/${RUNTIME_USER}"
  install -d -o "${uid}" -g "${gid}" -m 0700 "${runroot}"
  chown "${uid}:${gid}" "${runroot}"
  chmod 0700 "${runroot}"
}

repair_runtime_environment() {
  local uid run_dir runtime_dir service
  uid="$(runtime_uid)"
  run_dir="/run/user/${uid}"
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "${RUNTIME_USER}" >/dev/null 2>&1 || true
  fi
  ensure_owned_runtime_dir "${run_dir}"
  if command -v systemctl >/dev/null 2>&1; then
    service="user@${uid}.service"
    systemctl reset-failed "${service}" >/dev/null 2>&1 || true
    systemctl start "${service}" >/dev/null 2>&1 || true
  fi
  ensure_owned_runtime_dir "${run_dir}"
  ensure_owned_runtime_dir "${run_dir}/containers"
  ensure_podman_runroot
  runtime_dir="$(podman_runtime_dir)"
  if [ -n "${runtime_dir}" ]; then
    ensure_owned_runtime_dir "${runtime_dir}"
  fi
}

podman_info_once() {
  local runtime_dir="$1" cgroup_manager="$2"
  run_podman_as_runtime 0 "${runtime_dir}" "${cgroup_manager}" \
    info >/dev/null
}

podman_ps_once() {
  local runtime_dir="$1" cgroup_manager="$2"
  run_podman_as_runtime 15s "${runtime_dir}" "${cgroup_manager}" \
    ps -a --format '{{.ID}}' >/dev/null
}

podman_runtime_namespace_error() {
  grep -qiE 'cannot re-exec process to join the existing user namespace|cannot join.*user namespace|cannot set user namespace($|[^ ]| [^m])|failed to reexec|invalid internal status' <<< "$1"
}

project_host_app_running() {
  local pid
  pid="$(read_pid_file "${PID_FILE}")"
  [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null
}

remove_safe_runtime_dir() {
  local path="$1" uid run_dir legacy_dir
  if [ -z "${path}" ]; then
    return 0
  fi
  uid="$(runtime_uid)"
  run_dir="/run/user/${uid}"
  legacy_dir="/mnt/cocalc/data/tmp/cocalc-podman-runtime-${uid}"
  case "${path}" in
    "${run_dir}/cocalc-podman-runtime"|${legacy_dir})
      remove_runtime_path "${path}"
      ;;
    *)
      echo "refusing to remove unsafe Podman runtime dir: ${path}" >&2
      ;;
  esac
}

cleanup_podman_runtime_state() {
  local runtime_dir runroot legacy_runroot
  if project_host_app_running; then
    echo "project-host app is running; refusing to clean Podman runtime state" >&2
    return 1
  fi
  runtime_dir="$(podman_runtime_dir)"
  remove_safe_runtime_dir "${runtime_dir}"
  runroot="/run/cocalc/containers/rootless/${RUNTIME_USER}"
  if [ -e "${runroot}" ]; then
    remove_runtime_path "${runroot}"
  fi
  legacy_runroot="/mnt/cocalc/data/containers/rootless/${RUNTIME_USER}/run"
  if [ -e "${legacy_runroot}" ]; then
    remove_runtime_path "${legacy_runroot}"
  fi
  repair_runtime_environment
}

project_runtime_processes_active() {
  local proc comm
  for proc in /proc/[0-9]*; do
    comm="$(cat "${proc}/comm" 2>/dev/null || true)"
    case "${comm}" in
      conmon|crun|podman|podman-init|project-host:ap*|project-host:ho*)
        echo "project runtime process active: pid=${proc##*/} comm=${comm}" >&2
        return 0
        ;;
    esac
  done
  return 1
}

wait_for_project_runtime_processes_idle() {
  local active deadline
  if ! active="$(project_runtime_processes_active 2>&1)"; then
    return 0
  fi
  echo "project runtime process observed during boot preparation; waiting for transient startup work" >&2
  deadline="$((SECONDS + 30))"
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    sleep 1
    if ! active="$(project_runtime_processes_active 2>&1)"; then
      return 0
    fi
  done
  printf '%s\n' "${active}" >&2
  return 1
}

migrate_podman_database_runroot() {
  local db_path="$1" desired_runroot="$2" legacy_runroot="$3"
  if [ ! -f "${db_path}" ]; then
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "python3 is required to migrate the Podman database runroot" >&2
    return 1
  fi
  (
    cd /tmp
    sudo -n -u "${RUNTIME_USER}" -H python3 - \
      "${db_path}" "${desired_runroot}" "${legacy_runroot}" <<'PY'
import sqlite3
import sys

db_path, desired_runroot, legacy_runroot = sys.argv[1:]
conn = sqlite3.connect(f"file:{db_path}?mode=rw", uri=True, timeout=30)
try:
    conn.execute("PRAGMA busy_timeout = 30000")
    if conn.execute("PRAGMA quick_check").fetchone() != ("ok",):
        raise RuntimeError("Podman database quick_check failed")
    conn.execute("BEGIN IMMEDIATE")
    columns = {
        row[1] for row in conn.execute("PRAGMA table_info(DBConfig)").fetchall()
    }
    if "ID" not in columns or "RunRoot" not in columns:
        raise RuntimeError("Podman DBConfig schema does not contain ID and RunRoot")
    rows = conn.execute("SELECT ID, RunRoot FROM DBConfig").fetchall()
    if len(rows) != 1 or rows[0][0] != 1:
        raise RuntimeError(f"unexpected Podman DBConfig rows: {rows!r}")
    current_runroot = rows[0][1]
    if current_runroot == desired_runroot:
        conn.commit()
    elif current_runroot == legacy_runroot:
        cursor = conn.execute(
            "UPDATE DBConfig SET RunRoot = ? WHERE ID = 1 AND RunRoot = ?",
            (desired_runroot, legacy_runroot),
        )
        if cursor.rowcount != 1:
            raise RuntimeError("Podman DBConfig runroot update did not affect one row")
        conn.commit()
        print(
            f"migrated Podman database runroot from {legacy_runroot} "
            f"to {desired_runroot}"
        )
    else:
        raise RuntimeError(
            f"refusing unexpected Podman database runroot {current_runroot!r}"
        )
finally:
    conn.close()
PY
  )
}

# A failed boot preparation (typically a disk too busy at boot for its Podman
# calls) used to keep project-host down until someone restarted the prepare
# unit by hand. The watchdog's ensure retries it here, at most once per
# PODMAN_BOOT_PREPARE_RETRY_SECONDS. The caller already holds the daemon
# control lock, and bootstrap takes the lifecycle lock before that one, so
# never wait for the lifecycle lock here: if bootstrap holds it, skip this
# attempt without spending the retry interval (bootstrap prepares the host
# itself, and the watchdog comes back a minute later).
# Only retry while the project-host daemon is NOT running: preparation removes
# the rootless Podman runroot and migrates storage, which must never happen
# under a live daemon. With the daemon up, ensure (and restart, which checks
# before it stops the daemon) refuses exactly as before this retry existed and
# the daemon keeps running; the next ensure after it is gone retries.
# (prepare_podman_boot also refuses while project processes are active; this
# check does not depend on process titles.)
# A retrying ensure holds the daemon control lock for the whole preparation,
# up to about 600 s (the watchdog unit's TimeoutStartSec): a start, stop,
# restart or protect issued meanwhile waits for it.
# Sets PODMAN_BOOT_PREPARE_RETRY_OK=1 on success. It reports through that
# variable, not its status, because it must never run as a condition: bash
# ignores errexit for everything inside one, even a subshell that sets -e, and
# prepare_podman_boot relies on errexit to stop at its first failing step.
retry_failed_podman_boot_preparation() {
  # Fixed path: this runs as root, so the stamp location is not taken from
  # the environment.
  local stamp="/run/cocalc/podman-boot-prepare-retry"
  local interval="${PODMAN_BOOT_PREPARE_RETRY_SECONDS:-300}"
  local now last status
  PODMAN_BOOT_PREPARE_RETRY_OK=0
  if project_host_app_running; then
    echo "project-host is running; not retrying Podman boot preparation under it" >&2
    return 0
  fi
  now="$(date +%s)"
  last="$(cat "${stamp}" 2>/dev/null || true)"
  case "${last}" in
    ""|*[!0-9]*) last=0 ;;
  esac
  if [ $((now - last)) -lt "${interval}" ]; then
    return 0
  fi
  if ! try_acquire_bootstrap_lifecycle_lock; then
    echo "bootstrap is running; not retrying Podman boot preparation now" >&2
    return 0
  fi
  # The stamp's dir is /run/cocalc itself, which the runtime user must be able
  # to traverse to its rootless runroot and the project views (0711, as
  # ensure_podman_runroot makes it): never tighten it here (install -d sets the
  # mode of an existing dir too).
  install -d -o root -g root -m 0711 "$(dirname "${stamp}")"
  echo "${now}" > "${stamp}"
  echo "Podman boot preparation failed earlier; retrying it" >&2
  set +e
  ( set -e; prepare_podman_boot )
  status="$?"
  set -e
  exec 7>&-
  if [ "${status}" -ne 0 ]; then
    echo "Podman boot preparation retry failed (status ${status})" >&2
    return 0
  fi
  systemctl reset-failed cocalc-project-host-prepare.service >/dev/null 2>&1 || true
  echo "Podman boot preparation succeeded on retry" >&2
  PODMAN_BOOT_PREPARE_RETRY_OK=1
}

require_podman_boot_preparation_not_failed() {
  if command -v systemctl >/dev/null 2>&1 && \
     systemctl is-failed --quiet cocalc-project-host-prepare.service; then
    retry_failed_podman_boot_preparation
    if [ "${PODMAN_BOOT_PREPARE_RETRY_OK}" = 1 ]; then
      return 0
    fi
    echo "Podman boot preparation failed; refusing to start project-host" >&2
    return 1
  fi
}

prepare_podman_boot() {
  local home config_dir storage_conf desired_runroot legacy_runroot current_runroot
  local runtime_dir cgroup_manager tmp graphroot db_path reported_runroot
  local status _attempt probe_errors
  if ! mountpoint -q /mnt/cocalc; then
    echo "/mnt/cocalc is not mounted; refusing Podman boot preparation" >&2
    return 1
  fi
  if ! wait_for_project_runtime_processes_idle; then
    echo "project runtime processes are active; refusing Podman boot preparation" >&2
    return 1
  fi
  home="$(getent passwd "${RUNTIME_USER}" | cut -d: -f6)"
  if [ -z "${home}" ]; then
    echo "unable to resolve home directory for ${RUNTIME_USER}" >&2
    return 1
  fi
  config_dir="${home}/.config/containers"
  storage_conf="${config_dir}/storage.conf"
  desired_runroot="/run/cocalc/containers/rootless/${RUNTIME_USER}"
  legacy_runroot="/mnt/cocalc/data/containers/rootless/${RUNTIME_USER}/run"
  graphroot="/mnt/cocalc/data/containers/rootless/${RUNTIME_USER}/storage"
  db_path="${graphroot}/db.sql"
  # Read as the runtime user: the file is in their home.
  current_runroot="$(cd /tmp && sudo -n -u "${RUNTIME_USER}" -H sed -n 's/^[[:space:]]*runroot[[:space:]]*=[[:space:]]*"\\([^"]*\\)".*/\\1/p' "${storage_conf}" 2>/dev/null | head -n1)"
  case "${current_runroot}" in
    ""|"${desired_runroot}"|"${legacy_runroot}")
      ;;
    *)
      echo "refusing unexpected Podman runroot migration from ${current_runroot}" >&2
      return 1
      ;;
  esac

  runtime_dir="$(podman_runtime_dir)"
  remove_safe_runtime_dir "${runtime_dir}"
  remove_runtime_path "${desired_runroot}"
  remove_runtime_path "${legacy_runroot}"
  repair_runtime_environment

  # The runtime user's home is theirs: storage.conf is written by that user,
  # so nothing there is created, written or chowned as root.
  (
    cd /tmp
    sudo -n -u "${RUNTIME_USER}" -H /bin/sh -s -- \
      "${config_dir}" "${desired_runroot}" "${graphroot}" <<'SH'
set -eu
umask 077
mkdir -p "$1"
chmod 0700 "$1"
tmp="$(mktemp "$1/storage.conf.tmp.XXXXXX")"
cat > "$tmp" <<EOF
[storage]
driver = "overlay"
runroot = "$2"
graphroot = "$3"
EOF
chmod 0600 "$tmp"
mv -f "$tmp" "$1/storage.conf"
SH
  )
  remove_runtime_path /mnt/cocalc/data/containers/runroot-migration-pending

  migrate_podman_database_runroot \
    "${db_path}" "${desired_runroot}" "${legacy_runroot}"

  cgroup_manager="$(read_env_value CONTAINERS_CGROUP_MANAGER)"
  if [ -z "${cgroup_manager}" ]; then
    cgroup_manager="cgroupfs"
  fi
  # A disk busy at boot (btrfs cleanup after a crash or mass delete) can make
  # these first Podman calls slow; a timeout here keeps project-host down.
  run_podman_as_runtime 120s "${runtime_dir}" "${cgroup_manager}" system migrate
  # `system migrate` tears down the rootless pause process, and on Ubuntu the
  # next Podman invocation is transitioned into the unprivileged_userns
  # AppArmor profile, where re-executing /proc/self/exe is denied.  The
  # following attempt always succeeds, so retry once before giving up.
  # Keep stderr out of the captured value: a successful `podman info` may still
  # warn (rootless storage, cgroups), and merging that into stdout would corrupt
  # the runroot comparison below.
  reported_runroot=""
  status=0
  probe_errors="$(mktemp)"
  for _attempt in 1 2; do
    set +e
    reported_runroot="$(
      run_podman_as_runtime 120s "${runtime_dir}" "${cgroup_manager}" \
        info --format '{{.Store.RunRoot}}' 2>"${probe_errors}"
    )"
    status="$?"
    set -e
    if [ "${status}" -eq 0 ]; then
      break
    fi
    podman_runtime_namespace_error "$(cat "${probe_errors}")" || break
  done
  if [ "${status}" -ne 0 ]; then
    cat "${probe_errors}" >&2
    rm -f "${probe_errors}"
    return "${status}"
  fi
  rm -f "${probe_errors}"
  if [ "${reported_runroot}" != "${desired_runroot}" ]; then
    echo "Podman runroot validation failed: expected=${desired_runroot} reported=${reported_runroot}" >&2
    return 1
  fi
  podman_ps_once "${runtime_dir}" "${cgroup_manager}" || return "$?"
  # Cgroup io.max does not survive a reboot. Restore the project I/O policy
  # before project-host starts: its startup conformance check fails closed
  # on a missing limit, which cost an extra project-host restart per boot.
  # Best effort; the regular reconcile and that check still enforce it.
  if [ -x /usr/local/sbin/cocalc-runtime-storage ]; then
    timeout --kill-after=5s 90s /usr/local/sbin/cocalc-runtime-storage \
      reconcile-project-io-policy >&2 ||
      echo "warning: unable to restore project I/O policy before project-host start" >&2
  fi
}

preflight_podman_runtime() {
  local runtime_dir cgroup_manager output status
  if [ -z "$(container_runtime_current)" ] && \
     ! command -v podman >/dev/null 2>&1; then
    echo "podman not found" >&2
    exit 1
  fi
  runtime_dir="$(podman_runtime_dir)"
  cgroup_manager="$(read_env_value CONTAINERS_CGROUP_MANAGER)"
  if [ -z "${cgroup_manager}" ]; then
    cgroup_manager="cgroupfs"
  fi
  set +e
  output="$(podman_info_once "${runtime_dir}" "${cgroup_manager}" 2>&1)"
  status="$?"
  set -e
  if [ "${status}" -eq 0 ]; then
    return 0
  fi
  if podman_runtime_namespace_error "${output}"; then
    echo "podman info failed with stale user namespace state; cleaning runtime state and retrying once" >&2
    cleanup_podman_runtime_state || true
    runtime_dir="$(podman_runtime_dir)"
    set +e
    output="$(podman_info_once "${runtime_dir}" "${cgroup_manager}" 2>&1)"
    status="$?"
    set -e
    if [ "${status}" -eq 0 ]; then
      return 0
    fi
  fi
  printf '%s\n' "${output}" >&2
  return "${status}"
}

project_pool_cgroup() {
  local value
  value="$(read_env_value COCALC_PROJECT_POOL_CGROUP)"
  if [ -n "${value}" ]; then
    printf '%s\n' "${value}"
  else
    printf '%s\n' "${PROJECT_POOL_CGROUP_DEFAULT}"
  fi
}

project_pool_memory_max_bytes() {
  local reserve_mb total_kb total_mb total_bytes reserve_bytes min_pool_bytes pool_bytes max_dynamic min_dynamic
  reserve_mb="$(read_env_value COCALC_PROJECT_POOL_MEMORY_RESERVE_MB)"
  total_kb="$(awk '/MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || true)"
  if ! echo "${total_kb}" | grep -Eq '^[0-9]+$'; then
    printf '%s\n' "max"
    return
  fi
  total_mb="$((total_kb / 1024))"
  if [ -z "${reserve_mb}" ] || [ "${reserve_mb}" = "auto" ]; then
    min_dynamic="${PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB}"
    max_dynamic="${PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB}"
    reserve_mb="$((total_mb / 8))"
    if [ "${reserve_mb}" -lt "${min_dynamic}" ]; then
      reserve_mb="${min_dynamic}"
    fi
    if [ "${reserve_mb}" -gt "${max_dynamic}" ]; then
      reserve_mb="${max_dynamic}"
    fi
    if [ "$((total_mb - reserve_mb))" -lt "${MIN_PROJECT_POOL_MEMORY_MB}" ]; then
      reserve_mb="$((total_mb - MIN_PROJECT_POOL_MEMORY_MB))"
      if [ "${reserve_mb}" -lt 0 ]; then
        reserve_mb=0
      fi
    fi
  elif ! echo "${reserve_mb}" | grep -Eq '^[0-9]+$'; then
    reserve_mb="${PROJECT_POOL_MEMORY_RESERVE_MB_DEFAULT}"
    if [ "${reserve_mb}" = "auto" ]; then
      reserve_mb="${PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB}"
    fi
  fi
  total_bytes="$((total_kb * 1024))"
  reserve_bytes="$((reserve_mb * 1024 * 1024))"
  min_pool_bytes="$((MIN_PROJECT_POOL_MEMORY_MB * 1024 * 1024))"
  pool_bytes="$((total_bytes - reserve_bytes))"
  if [ "${pool_bytes}" -lt "${min_pool_bytes}" ]; then
    if [ "${total_bytes}" -le "${min_pool_bytes}" ]; then
      pool_bytes="${total_bytes}"
    else
      pool_bytes="${min_pool_bytes}"
    fi
  fi
  if [ "${pool_bytes}" -ge "${total_bytes}" ]; then
    printf '%s\n' "max"
    return
  fi
  printf '%s\n' "${pool_bytes}"
}

project_pool_memory_high_bytes() {
  local max_bytes="$1"
  if ! echo "${max_bytes}" | grep -Eq '^[0-9]+$'; then
    printf '%s\n' "max"
    return
  fi
  printf '%s\n' "$((max_bytes * 95 / 100))"
}

project_pool_cpu_max_value() {
  local reserve_cores cpu_count pool_cores quota
  reserve_cores="$(read_env_value COCALC_PROJECT_POOL_CPU_RESERVE_CORES)"
  cpu_count="$(nproc 2>/dev/null || true)"
  if ! echo "${cpu_count}" | grep -Eq '^[0-9]+$' || [ "${cpu_count}" -le 0 ]; then
    printf '%s\n' "max"
    return
  fi
  if [ -z "${reserve_cores}" ] || [ "${reserve_cores}" = "auto" ]; then
    reserve_cores="$((cpu_count / PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR))"
    if [ "${reserve_cores}" -lt "${PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES}" ]; then
      reserve_cores="${PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES}"
    fi
    if [ "${reserve_cores}" -gt "${PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES}" ]; then
      reserve_cores="${PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES}"
    fi
  elif ! echo "${reserve_cores}" | grep -Eq '^[0-9]+$'; then
    reserve_cores="${PROJECT_POOL_CPU_RESERVE_CORES_DEFAULT}"
    if [ "${reserve_cores}" = "auto" ]; then
      reserve_cores="${PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES}"
    fi
  fi
  if [ "${reserve_cores}" -le 0 ]; then
    printf '%s\n' "max"
    return
  fi
  pool_cores="$((cpu_count - reserve_cores))"
  if [ "${pool_cores}" -lt "${MIN_PROJECT_POOL_CPU_CORES}" ]; then
    pool_cores="${MIN_PROJECT_POOL_CPU_CORES}"
  fi
  if [ "${pool_cores}" -ge "${cpu_count}" ]; then
    printf '%s\n' "max"
    return
  fi
  quota="$((pool_cores * PROJECT_POOL_CPU_PERIOD_US))"
  printf '%s %s\n' "${quota}" "${PROJECT_POOL_CPU_PERIOD_US}"
}

enable_project_pool_controllers() {
  local parent="$1" controller
  [ -w "${parent}/cgroup.subtree_control" ] || return 0
  for controller in cpu memory pids io; do
    if grep -qw "${controller}" "${parent}/cgroup.controllers"; then
      printf '+%s\n' "${controller}" > "${parent}/cgroup.subtree_control"
    fi
  done
}

configure_project_pool_cgroup() {
  local pool legacy max_bytes high_bytes cpu_max pid attempt remaining
  pool="$(project_pool_cgroup)"
  legacy="${pool}/legacy"
  enable_project_pool_controllers /sys/fs/cgroup
  mkdir -p "${pool}"
  max_bytes="$(project_pool_memory_max_bytes)"
  high_bytes="$(project_pool_memory_high_bytes "${max_bytes}")"
  printf '%s\n' "${max_bytes}" > "${pool}/memory.max"
  printf '%s\n' "${high_bytes}" > "${pool}/memory.high"
  cpu_max="$(project_pool_cpu_max_value)"
  if [ -w "${pool}/cpu.max" ]; then
    printf '%s\n' "${cpu_max}" > "${pool}/cpu.max" || true
  fi
  mkdir -p "${legacy}"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    while IFS= read -r pid; do
      [ -n "${pid}" ] || continue
      printf '%s\n' "${pid}" > "${legacy}/cgroup.procs" || true
    done < "${pool}/cgroup.procs"
    remaining="$(cat "${pool}/cgroup.procs")"
    [ -z "${remaining}" ] && break
    sleep 0.05
  done
  if [ -n "${remaining:-}" ]; then
    echo "project pool still has internal processes: ${remaining}" >&2
    return 1
  fi
  enable_project_pool_controllers "${pool}"
}

attach_pid_to_project_pool() {
  local pid="$1" target="${2:-}"
  if [ -z "${pid}" ] || ! kill -0 "${pid}" 2>/dev/null; then
    return 0
  fi
  local actual
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null)" || return 0
  case "${actual}" in
    "$(project_pool_cgroup | sed 's#^/sys/fs/cgroup##')"/project-*/job-*) return 0 ;;
  esac
  if [ -z "${target}" ]; then
    target="$(project_pool_cgroup)/legacy"
  fi
  if ! printf '%s\n' "${pid}" > "${target}/cgroup.procs" 2>/dev/null; then
    local marker="/run/cocalc-runtime-storage-cgroup-attach-warning"
    local now last=0
    now="$(date +%s)"
    if [ -e "${marker}" ]; then
      last="$(stat -c %Y "${marker}" 2>/dev/null || echo 0)"
    fi
    if [ $((now - last)) -ge 60 ]; then
      echo "cgroup attach failed: pid=${pid} target=${target}" >&2
      touch "${marker}" 2>/dev/null || true
    fi
    return 1
  fi
  printf '%s\n' "${PROJECT_OOM_ADJ}" > "/proc/${pid}/oom_score_adj" 2>/dev/null || true
}

pid_in_project_pool() {
  local pid="$1" actual pool
  actual="$(awk -F: '$1 == "0" {print $3}' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  pool="${PROJECT_POOL_CGROUP_DEFAULT#/sys/fs/cgroup}"
  case "$actual" in
    "$pool"|"$pool"/*) return 0 ;;
    *) return 1 ;;
  esac
}

attach_pid_tree_to_project_pool() {
  local root_pid="$1" target="${2:-}" pending pid child children_file children
  if [ -z "${root_pid}" ] || ! kill -0 "${root_pid}" 2>/dev/null; then
    return 0
  fi
  pending="${root_pid}"
  while [ -n "${pending}" ]; do
    pid="${pending%% *}"
    if [ "${pending}" = "${pid}" ]; then
      pending=""
    else
      pending="${pending#* }"
    fi
    attach_pid_to_project_pool "${pid}" "${target}" || true
    children_file="/proc/${pid}/task/${pid}/children"
    children=""
    if [ -r "${children_file}" ]; then
      read -r children < "${children_file}" || true
    fi
    for child in ${children}; do
      [ -n "${child}" ] || continue
      pending="${pending:+${pending} }${child}"
    done
  done
}

attach_external_pid_tree_to_project_pool() {
  local root_pid="$1" target="$2"
  if [ -z "$root_pid" ] || ! kill -0 "$root_pid" 2>/dev/null; then
    return 0
  fi
  pid_in_project_pool "$root_pid" && return 0
  attach_pid_tree_to_project_pool "$root_pid" "$target"
}

read_pid_file() {
  # The pid files are in the runtime user's data dir: only a regular file,
  # at most a few bytes, and only digits count.
  local file="$1" value
  if [ -f "${file}" ] && [ ! -L "${file}" ]; then
    value="$(head -c 32 -- "${file}" 2>/dev/null | tr -d '[:space:]' || true)"
    case "${value}" in
      ""|*[!0-9]*) ;;
      *) printf '%s' "${value}" ;;
    esac
  fi
}

first_running_pid() {
  local pid=""
  for file in "$@"; do
    pid="$(read_pid_file "${file}")"
    if [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null; then
      printf '%s\n' "${pid}"
      return 0
    fi
  done
  return 1
}

protect_pid() {
  local pid=""
  pid="$(first_running_pid "${PID_FILE}" "${HOST_AGENT_PID_FILE}" || true)"
  if [ -z "${pid}" ]; then
    echo "project-host pid not found at ${PID_FILE} or ${HOST_AGENT_PID_FILE}" >&2
    exit 1
  fi
  if [ -x /usr/bin/choom ]; then
    /usr/bin/choom -n "${OOM_ADJ}" -p "${pid}" >/dev/null
  else
    printf '%s\\n' "${OOM_ADJ}" > "/proc/${pid}/oom_score_adj"
  fi
}

attach_running_project_processes() {
  local runtime_dir cgroup_manager cid line project_pid conmon_pid legacy
  configure_project_pool_cgroup
  legacy="$(project_pool_cgroup)/legacy"
  runtime_dir="$(podman_runtime_dir)"
  cgroup_manager="$(read_env_value CONTAINERS_CGROUP_MANAGER)"
  if [ -z "${cgroup_manager}" ]; then
    cgroup_manager="cgroupfs"
  fi
  if [ -z "${runtime_dir}" ]; then
    return 0
  fi
  while IFS= read -r cid; do
    [ -n "${cid}" ] || continue
    line="$(
      run_podman_as_runtime 0 "${runtime_dir}" "${cgroup_manager}" \
        inspect --format '{{.State.Pid}} {{.State.ConmonPid}}' "${cid}" 2>/dev/null || true
    )"
    project_pid="$(printf '%s\n' "${line}" | awk '{print $1}')"
    conmon_pid="$(printf '%s\n' "${line}" | awk '{print $2}')"
    attach_external_pid_tree_to_project_pool "${conmon_pid}" "${legacy}" || true
    attach_external_pid_tree_to_project_pool "${project_pid}" "${legacy}" || true
  done < <(
    run_podman_as_runtime 0 "${runtime_dir}" "${cgroup_manager}" \
      ps -q 2>/dev/null || true
  )
}

forensics_pid_file() {
  case "$1" in
    project-host) printf '%s\\n' "${PID_FILE}" ;;
    conat-router) printf '%s\\n' "${CONAT_ROUTER_PID_FILE}" ;;
    conat-persist) printf '%s\\n' "${CONAT_PERSIST_PID_FILE}" ;;
    *) return 1 ;;
  esac
}

require_forensics_pid() {
  local component="$1" pid="$2" pid_file expected_pid actual_uid title
  pid_file="$(forensics_pid_file "${component}")" || deny "forensics-component-invalid" "${component}"
  expected_pid="$(read_pid_file "${pid_file}" || true)"
  if [ -z "${expected_pid}" ] || [ "${expected_pid}" != "${pid}" ]; then
    deny "forensics-pid-mismatch" "component=${component} requested=${pid} expected=${expected_pid:-missing}"
  fi
  if ! kill -0 "${pid}" 2>/dev/null; then
    deny "forensics-pid-not-running" "${pid}"
  fi
  actual_uid="$(awk '/^Uid:/ {print $2}' "/proc/${pid}/status" 2>/dev/null || true)"
  if [ "${actual_uid}" != "$(runtime_uid)" ]; then
    deny "forensics-pid-owner-mismatch" "pid=${pid} uid=${actual_uid:-missing}"
  fi
  title="$(tr '\\0' '\\n' < "/proc/${pid}/cmdline" 2>/dev/null | head -n1 || true)"
  case "${component}:${title}" in
    project-host:project-host:app|conat-router:project-host:conat-router|conat-persist:project-host:conat-persist) ;;
    *) deny "forensics-process-title-mismatch" "component=${component} title=${title:-missing}" ;;
  esac
}

prepare_forensics_root() {
  if [ "$(stat -c %u /var/lib)" != "0" ] || [ "$((8#$(stat -c %a /var/lib) & 8#022))" -ne 0 ]; then
    deny "forensics-parent-insecure" "/var/lib"
  fi
  if [ -L "${FORENSICS_ROOT}" ]; then
    deny "forensics-root-symlink" "${FORENSICS_ROOT}"
  fi
  /usr/bin/install -d -o root -g "${RUNTIME_USER}" -m 0750 "${FORENSICS_ROOT}"
  if [ "$(readlink -f "${FORENSICS_ROOT}")" != "${FORENSICS_ROOT}" ] || [ "$(stat -c %u "${FORENSICS_ROOT}")" != "0" ]; then
    deny "forensics-root-invalid" "${FORENSICS_ROOT}"
  fi
}

capture_forensics() {
  local component="$1"
  local pid="$2"
  local duration_seconds="$3"
  local capture_dir status=0 task_dir task_file tid task_count=0
  case "${component}" in
    project-host|conat-router|conat-persist)
      ;;
    *)
      echo "invalid component '${component}'" >&2
      exit 2
      ;;
  esac
  if ! echo "${pid}" | grep -Eq '^[0-9]+$' || [ "${pid}" -le 0 ]; then
    echo "invalid pid '${pid}'" >&2
    exit 2
  fi
  if ! echo "${duration_seconds}" | grep -Eq '^[0-9]+$' || [ "${duration_seconds}" -le 0 ] || [ "${duration_seconds}" -gt "${MAX_FORENSICS_DURATION_SECONDS}" ]; then
    echo "invalid duration '${duration_seconds}'" >&2
    exit 2
  fi
  require_forensics_pid "${component}" "${pid}"
  prepare_forensics_root
  capture_dir="$(mktemp -d -p "${FORENSICS_ROOT}" "${component}-pid${pid}-XXXXXXXX")"
  chmod 0700 "${capture_dir}"
  printf 'CAPTURE_DIR=%s\\n' "${capture_dir}"

  if [ -r "/proc/${pid}/cmdline" ]; then
    {
      tr '\\0' ' ' < "/proc/${pid}/cmdline"
      printf '\\n'
    } > "${capture_dir}/cmdline.txt"
  else
    printf 'ERROR: unable to read /proc/%s/cmdline\\n' "${pid}" > "${capture_dir}/cmdline.txt"
  fi
  chmod 600 "${capture_dir}/cmdline.txt" || true

  if ! cat "/proc/${pid}/stack" > "${capture_dir}/proc-stack.txt" 2>&1; then
    :
  fi
  chmod 600 "${capture_dir}/proc-stack.txt" || true

  task_dir="/proc/${pid}/task"
  {
    if [ -d "${task_dir}" ]; then
      for task_file in "${task_dir}"/*; do
        [ -e "${task_file}" ] || continue
        task_count="$((task_count + 1))"
        if [ "${task_count}" -gt 256 ]; then
          printf 'ERROR: task stack capture truncated at 256 threads\\n'
          break
        fi
        tid="$(basename "${task_file}")"
        printf '===== %s =====\\n' "${tid}"
        if ! cat "${task_file}/stack" 2>&1; then
          :
        fi
        printf '\\n'
      done
    else
      printf 'ERROR: unable to read %s\\n' "${task_dir}"
    fi
  } > "${capture_dir}/task-stacks.txt"
  chmod 600 "${capture_dir}/task-stacks.txt" || true

  ps -L -p "${pid}" -o pid,tid,pcpu,pmem,stat,wchan,comm > "${capture_dir}/ps-threads.txt" 2>&1 || true
  chmod 600 "${capture_dir}/ps-threads.txt" || true

  if command -v lsof >/dev/null 2>&1; then
    (ulimit -f "${MAX_FORENSICS_FILE_BLOCKS}"; lsof -p "${pid}") > "${capture_dir}/lsof.txt" 2>&1 || true
  else
    printf 'ERROR: lsof not installed\\n' > "${capture_dir}/lsof.txt"
  fi
  chmod 600 "${capture_dir}/lsof.txt" || true

  # Recheck immediately before ptrace to reject stale/reused pids.  Use one
  # bounded trace file instead of one unbounded file per thread.
  require_forensics_pid "${component}" "${pid}"
  set +e
  (ulimit -f "${MAX_FORENSICS_FILE_BLOCKS}"; /usr/bin/timeout "${duration_seconds}s" strace -f -ttt -T -s 256 -yy -o "${capture_dir}/strace.txt" -p "${pid}") > "${capture_dir}/strace-run.txt" 2>&1
  status="$?"
  set -e
  chmod 600 "${capture_dir}/strace-run.txt" || true
  chown -R "${RUNTIME_USER}:${RUNTIME_USER}" "${capture_dir}" >/dev/null 2>&1 || true
  exit "${status}"
}

doctor_pid_status() {
  local label="$1" file="$2" pid=""
  pid="$(read_pid_file "${file}" || true)"
  if [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null; then
    printf '%s: running pid=%s\n' "${label}" "${pid}"
    return 0
  fi
  if [ -n "${pid}" ]; then
    printf '%s: stale pid=%s file=%s\n' "${label}" "${pid}" "${file}"
  else
    printf '%s: missing file=%s\n' "${label}" "${file}"
  fi
  return 1
}

doctor() {
  local status=0 runtime_dir cgroup_manager output
  printf 'helper_schema_version: %s\n' "${HELPER_SCHEMA_VERSION}"
  printf 'runtime_user: %s uid=%s gid=%s\n' "${RUNTIME_USER}" "$(runtime_uid)" "$(runtime_gid)"
  if mountpoint -q /mnt/cocalc; then
    printf 'mount /mnt/cocalc: mounted\n'
  else
    printf 'mount /mnt/cocalc: not-mounted\n'
    status=1
  fi
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet "user@$(runtime_uid).service"; then
      printf 'user@%s.service: active\n' "$(runtime_uid)"
    else
      printf 'user@%s.service: inactive\n' "$(runtime_uid)"
      status=1
    fi
  fi
  doctor_pid_status "project-host app" "${PID_FILE}" || status=1
  doctor_pid_status "project-host host-agent" "${HOST_AGENT_PID_FILE}" || status=1
  runtime_dir="$(podman_runtime_dir)"
  cgroup_manager="$(read_env_value CONTAINERS_CGROUP_MANAGER)"
  if [ -z "${cgroup_manager}" ]; then
    cgroup_manager="cgroupfs"
  fi
  printf 'podman_runtime_dir: %s\n' "${runtime_dir}"
  if env_value_is_true "$(read_env_value COCALC_PROJECT_HOST_APP_CORE_DUMPS)"; then
    if [ "$(cat /proc/sys/kernel/core_pattern 2>/dev/null || true)" = "${CORE_PATTERN}" ]; then
      printf 'project-host app core dumps: enabled\n'
    else
      printf 'project-host app core dumps: misconfigured\n'
      status=1
    fi
  else
    printf 'project-host app core dumps: disabled\n'
  fi
  output="$(podman_info_once "${runtime_dir}" "${cgroup_manager}" 2>&1)" || {
    printf 'podman info: failed\n%s\n' "${output}"
    status=1
    return "${status}"
  }
  printf 'podman info: ok\n'
  output="$(podman_ps_once "${runtime_dir}" "${cgroup_manager}" 2>&1)" || {
    printf 'podman ps: failed\n%s\n' "${output}"
    status=1
    return "${status}"
  }
  printf 'podman ps: ok\n'
  return "${status}"
}

intrusion_snapshot() {
  /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 /usr/bin/python3 - <<'PY'
__HOST_INTRUSION_SNAPSHOT_HELPER__
PY
}

# Lock order, everywhere: bootstrap lifecycle lock, then daemon control lock
# (bootstrap holds the former while it stops and starts the daemon).
if [ "${cmd}" = "prepare-podman-boot" ]; then
  acquire_bootstrap_lifecycle_lock
fi

case "${cmd}" in
  start|ensure|restart|stop|protect|prepare-podman-boot)
    acquire_daemon_control_lock
    ;;
esac

case "${cmd}" in
  start|ensure)
    require_podman_boot_preparation_not_failed
    repair_runtime_environment
    preflight_podman_runtime
    reconcile_app_core_dumps
    apply_kernel_hardening_sysctls
    run_daemon "${cmd}" "$@"
    protect_pid
    attach_running_project_processes || true
    ;;
  restart)
    require_podman_boot_preparation_not_failed
    repair_runtime_environment
    preflight_podman_runtime
    reconcile_app_core_dumps
    apply_kernel_hardening_sysctls
    run_daemon stop "$@" || true
    run_daemon start "$@"
    protect_pid
    attach_running_project_processes || true
    ;;
  protect)
    repair_runtime_environment
    preflight_podman_runtime
    reconcile_app_core_dumps
    protect_pid
    attach_running_project_processes || true
    ;;
  capture-forensics)
    if [ "$#" -ne 3 ]; then
      echo "usage: ${0} capture-forensics <component> <pid> <duration-seconds>" >&2
      exit 2
    fi
    capture_forensics "$1" "$2" "$3"
    ;;
  intrusion-snapshot)
    if [ "$#" -ne 0 ]; then
      echo "usage: ${0} intrusion-snapshot" >&2
      exit 2
    fi
    intrusion_snapshot
    ;;
  apply-sysctls)
    apply_project_host_sysctls
    reconcile_app_core_dumps
    ;;
  prepare-podman-boot)
    prepare_podman_boot
    ;;
  noop)
    exit 0
    ;;
  stop)
    repair_runtime_environment
    run_daemon stop "$@"
    ;;
  status)
    repair_runtime_environment
    preflight_podman_runtime
    pid="$(first_running_pid "${PID_FILE}" "${HOST_AGENT_PID_FILE}" || true)"
    if [ -n "${pid}" ]; then
      if [ -r "${PID_FILE}" ] && [ "$(read_pid_file "${PID_FILE}")" = "${pid}" ]; then
        echo "project-host running (pid ${pid})"
      else
        echo "project-host host-agent running (pid ${pid})"
      fi
    else
      echo "project-host not running"
      exit 1
    fi
    ;;
  doctor)
    doctor
    ;;
  *)
    echo "usage: ${0} {start|stop|restart|ensure|status|doctor|protect|capture-forensics|intrusion-snapshot|apply-sysctls|prepare-podman-boot|noop}" >&2
    exit 2
    ;;
esac
"""
    start_ph = start_ph.replace("__RUNTIME_ROOT__", str(runtime_root))
    rootctl = rootctl.replace("__RUNTIME_ROOT__", str(runtime_root))
    rootctl = rootctl.replace("__RUNTIME_USER__", cfg.ssh_user)
    rootctl = rootctl.replace("__BOOTSTRAP_USER__", cfg.bootstrap_user)
    rootctl = rootctl.replace(
        "__BOOTSTRAP_LIFECYCLE_LOCK__", str(bootstrap_lock_path(cfg))
    )
    rootctl = rootctl.replace(
        "__OOM_ADJ_LITERAL__", f"--{abs(HOST_CRITICAL_OOM_SCORE_ADJ)}"
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CGROUP__", DEFAULT_PROJECT_POOL_CGROUP
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_MEMORY_RESERVE_MB__",
        str(DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB__",
        str(DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MIN_MB),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB__",
        str(DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MAX_MB),
    )
    rootctl = rootctl.replace(
        "__MIN_PROJECT_POOL_MEMORY_MB__",
        str(MIN_PROJECT_POOL_MEMORY_MB),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CPU_RESERVE_CORES__",
        str(DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES__",
        str(DYNAMIC_PROJECT_POOL_CPU_RESERVE_MIN_CORES),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES__",
        str(DYNAMIC_PROJECT_POOL_CPU_RESERVE_MAX_CORES),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR__",
        str(DYNAMIC_PROJECT_POOL_CPU_RESERVE_DIVISOR),
    )
    rootctl = rootctl.replace(
        "__MIN_PROJECT_POOL_CPU_CORES__",
        str(MIN_PROJECT_POOL_CPU_CORES),
    )
    rootctl = rootctl.replace(
        "__PROJECT_POOL_CPU_PERIOD_US__",
        str(PROJECT_POOL_CPU_PERIOD_US),
    )
    rootctl = rootctl.replace("__HELPER_SCHEMA_VERSION__", HELPER_SCHEMA_VERSION)
    rootctl = rootctl.replace(
        "__HOST_INTRUSION_SNAPSHOT_HELPER__", HOST_INTRUSION_SNAPSHOT_HELPER
    )
    runtime_scripts = {
        "ctl": ctl,
        "start-project-host": start_ph,
        "logs": logs_script,
        "acp-status": acp_status_script,
        "acp-logs": acp_logs_script,
        "logs-cf": logs_cf_script,
        "ctl-cf": ctl_cf_script,
    }
    rootctl_path.parent.mkdir(parents=True, exist_ok=True)
    rootctl_path.write_text(rootctl, encoding="utf-8")
    core_handler_path.parent.mkdir(parents=True, exist_ok=True)
    core_handler_path.write_text(core_handler, encoding="utf-8")
    rootctl_path.chmod(0o755)
    core_handler_path.chmod(0o755)

    # The fetch-*.sh tools run bootstrap.py, which is root's: they are admin
    # wrappers only (below), never runtime-owned scripts that root might run.
    bootstrap_dir = Path(cfg.bootstrap_dir)
    bootstrap_py = bootstrap_dir / "bootstrap.py"
    fetch_scripts = {
        f"fetch-{label}.sh": f"""#!/usr/bin/env bash
set -euo pipefail
# bootstrap.py and its state are root's: run as root
if [ "$(id -u)" -ne 0 ]; then
  exec sudo -n "$0" "$@"
fi
cd /
exec python3 -I "{bootstrap_py}" --bootstrap-dir "{bootstrap_dir}" --only {only}
"""
        for label, only in (
            ("project-bundle", "project_bundle"),
            ("project-host", "project_host_bundle"),
            ("tools", "tools_bundle"),
        )
    }
    owner = runtime_file_owner(cfg)
    try:
        with runtime_bin_dir(cfg) as bin_fd:
            for name, script in runtime_scripts.items():
                write_file_at(bin_fd, name, script, 0o755, owner)
            for name in fetch_scripts:
                # copies from older bootstraps (runtime-owned)
                try:
                    os.unlink(name, dir_fd=bin_fd)
                except FileNotFoundError:
                    pass
    except UnsafeRuntimePath as err:
        # Skip only these writes; the running services are left alone.
        log_line(cfg, f"bootstrap: refusing to write runtime helper scripts: {err}")

    admin_root = Path(cfg.bootstrap_root)
    if admin_root != runtime_root:
        admin_bin = admin_root / "bin"
        admin_bin.mkdir(parents=True, exist_ok=True)
        for name in [
            "ctl",
            "start-project-host",
            "logs",
            "acp-status",
            "acp-logs",
            "logs-cf",
            "ctl-cf",
        ]:
            script = (
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                f'RUNTIME_USER="{cfg.ssh_user}"\n'
                f'RUNTIME_SCRIPT="{runtime_root / "bin" / name}"\n'
                'if [ "$(id -un)" = "$RUNTIME_USER" ]; then\n'
                '  exec "$RUNTIME_SCRIPT" "$@"\n'
                "fi\n"
                "cd /\n"
                'exec sudo -n -u "$RUNTIME_USER" -H "$RUNTIME_SCRIPT" "$@"\n'
            )
            target = admin_bin / name
            target.write_text(script, encoding="utf-8")
            target.chmod(0o755)
        for name, script in fetch_scripts.items():
            target = admin_bin / name
            target.write_text(script, encoding="utf-8")
            target.chmod(0o755)
        if cfg.bootstrap_user and cfg.bootstrap_user != "root":
            admin_paths = [
                admin_bin / "ctl",
                admin_bin / "start-project-host",
                admin_bin / "logs",
                admin_bin / "acp-status",
                admin_bin / "acp-logs",
                admin_bin / "logs-cf",
                admin_bin / "ctl-cf",
                admin_bin / "fetch-project-bundle.sh",
                admin_bin / "fetch-project-host.sh",
                admin_bin / "fetch-tools.sh",
            ]
            chown_paths_best_effort(
                cfg,
                cfg.bootstrap_user,
                [admin_bin, *admin_paths],
                "chown admin helper scripts",
            )
    # project-exec (and the record the daemon checks it against)
    project_exec_step(cfg)


PERSIST_TMPFILES_CONF = "/etc/tmpfiles.d/cocalc-persist.conf"


def persist_tmpfiles_conf(user: str) -> str:
    """tmpfiles.d line for /run/cocalc-persist (finding 028 B-3a)."""
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user):
        raise ValueError(f"unexpected account name for tmpfiles.d: {user!r}")
    return f"d /run/cocalc-persist 0700 {user} {user} -\n"


def configure_autostart(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: configuring project-host autostart")
    runtime_root = project_host_runtime_root(cfg)
    rootctl = project_host_rootctl_path(cfg)
    watchdog_log = "/mnt/cocalc/data/logs/project-host-watchdog.log"
    watchdog_lock = "/mnt/cocalc/data/tmp/project-host-watchdog.lock"
    watchdog_command = (
        "mkdir -p /mnt/cocalc/data/logs /mnt/cocalc/data/tmp; "
        f"flock -n -E 0 {watchdog_lock} {runtime_root}/bin/ctl ensure "
        f">> {watchdog_log} 2>&1"
    )
    watchdog_service = f"""[Unit]
Description=CoCalc project-host watchdog
After=network-online.target
Wants=network-online.target
ConditionPathIsMountPoint=/mnt/cocalc

[Service]
Type=oneshot
User={cfg.ssh_user}
Group={cfg.ssh_user}
WorkingDirectory=/
ExecStart=/bin/bash -lc "{watchdog_command}"
KillMode=process
# ensure may retry a failed boot preparation (see the rootctl).
TimeoutStartSec=600
"""
    watchdog_timer = """[Unit]
Description=Run CoCalc project-host watchdog every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=15s
Persistent=true
Unit=cocalc-project-host-watchdog.service

[Install]
WantedBy=timers.target
"""
    prepare_service = f"""[Unit]
Description=Prepare CoCalc Podman runtime after boot
After=mnt-cocalc.mount
Before=cocalc-project-host-start.service podman-restart.service
Before=google-startup-scripts.service
Conflicts=podman-restart.service
RequiresMountsFor=/mnt/cocalc

[Service]
Type=oneshot
User=root
Group=root
WorkingDirectory=/
ExecStart={rootctl} prepare-podman-boot
TimeoutStartSec=600
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
"""
    boot_service = f"""[Unit]
Description=Start CoCalc project-host after boot
After=network-online.target cocalc-project-host-prepare.service
Wants=network-online.target
Requires=cocalc-project-host-prepare.service
ConditionPathIsMountPoint=/mnt/cocalc

[Service]
Type=oneshot
User={cfg.ssh_user}
Group={cfg.ssh_user}
WorkingDirectory=/
ExecStart={runtime_root}/bin/start-project-host
ExecStop=/bin/bash -lc "printf host-shutdown > /mnt/cocalc/data/host-shutdown-intent; {runtime_root}/bin/ctl stop"
TimeoutStartSec=360
TimeoutStopSec=25
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
"""
    shutdown_service = f"""[Unit]
Description=Notify CoCalc before project host shutdown
After=network-online.target cocalc-project-host-start.service
Wants=network-online.target
ConditionPathIsMountPoint=/mnt/cocalc

[Service]
Type=oneshot
User={cfg.ssh_user}
Group={cfg.ssh_user}
WorkingDirectory=/
ExecStart=/bin/true
ExecStop=/bin/bash -lc "printf host-shutdown > /mnt/cocalc/data/host-shutdown-intent; {runtime_root}/bin/ctl stop"
TimeoutStopSec=25
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
"""
    Path("/etc/systemd/system/cocalc-project-host-watchdog.service").write_text(
        watchdog_service, encoding="utf-8"
    )
    Path("/etc/systemd/system/cocalc-project-host-watchdog.timer").write_text(
        watchdog_timer, encoding="utf-8"
    )
    Path("/etc/systemd/system/cocalc-project-host-prepare.service").write_text(
        prepare_service, encoding="utf-8"
    )
    Path("/etc/systemd/system/cocalc-project-host-start.service").write_text(
        boot_service, encoding="utf-8"
    )
    Path("/etc/systemd/system/cocalc-project-host-shutdown.service").write_text(
        shutdown_service, encoding="utf-8"
    )
    os.chmod("/etc/systemd/system/cocalc-project-host-watchdog.service", 0o644)
    os.chmod("/etc/systemd/system/cocalc-project-host-watchdog.timer", 0o644)
    os.chmod("/etc/systemd/system/cocalc-project-host-prepare.service", 0o644)
    os.chmod("/etc/systemd/system/cocalc-project-host-start.service", 0o644)
    os.chmod("/etc/systemd/system/cocalc-project-host-shutdown.service", 0o644)
    # The persist server's durability records (finding 028): a per-boot tmpfs
    # directory that only the project-host account can write, provisioned by
    # tmpfiles.d (never a unit's RuntimeDirectory=, which a restart removes).
    # The persist server refuses disk streams (and pages) if it is missing or
    # unsafe, so a failure here is caught there.
    Path("/etc/tmpfiles.d").mkdir(parents=True, exist_ok=True)
    Path(PERSIST_TMPFILES_CONF).write_text(
        persist_tmpfiles_conf(cfg.ssh_user), encoding="utf-8"
    )
    os.chmod(PERSIST_TMPFILES_CONF, 0o644)
    run_best_effort(
        cfg,
        ["systemd-tmpfiles", "--create", PERSIST_TMPFILES_CONF],
        "create the persist records directory",
    )
    run_best_effort(cfg, ["systemctl", "daemon-reload"], "reload systemd")
    # The distribution unit manages rootful containers and races with CoCalc's
    # dedicated rootless runtime during boot. Managed hosts must never use it.
    run_best_effort(
        cfg,
        ["systemctl", "disable", "podman-restart.service"],
        "disable system Podman container restart service",
    )
    run_best_effort(
        cfg,
        ["systemctl", "mask", "podman-restart.service"],
        "mask system Podman container restart service",
    )
    run_best_effort(
        cfg,
        [
            "systemctl",
            "reset-failed",
            "podman-restart.service",
            "cocalc-project-host-prepare.service",
        ],
        "clear stale Podman boot preparation failures",
    )
    run_best_effort(
        cfg,
        ["systemctl", "enable", "cocalc-project-host-prepare.service"],
        "enable Podman boot preparation service",
    )
    run_best_effort(
        cfg,
        ["systemctl", "enable", "cocalc-project-host-start.service"],
        "enable project-host boot service",
    )
    run_best_effort(
        cfg,
        [
            "systemctl",
            "enable",
            "--now",
            "cocalc-project-host-shutdown.service",
        ],
        "enable project-host shutdown notifier",
    )
    run_best_effort(
        cfg,
        ["systemctl", "enable", "--now", "cocalc-project-host-watchdog.timer"],
        "enable project-host watchdog timer",
    )
    run_best_effort(
        cfg,
        ["rm", "-f", "/etc/cron.d/cocalc-project-host"],
        "remove legacy project-host cron watchdog",
    )


# project-exec, the operator's `podman exec` helper. It used to be written
# only by the cloud-init startup script, into the bootstrap user's home, so a
# reconcile never updated it, and the daemon (another uid) can't always enter
# that home to check it. bootstrap.py now installs it, root's, at
# PROJECT_EXEC_PATH next to the pinned runtime, in every run that writes the
# helpers; then a root-owned record naming the runtime user and the helper's
# digest; then, for the operator, a launcher at the README's
# $HOME/cocalc-host/bin/project-exec. project-runner's separate-mode preflight
# reads the record, checks the helper at PROJECT_EXEC_PATH against
# PROJECT_EXEC_SHA256 and refuses separate starts until they match; it never
# looks at the launcher.
PROJECT_EXEC_TEMPLATE = r'''#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 2 ]; then
  echo "Usage: project-exec <project-id|project-container-name> <command> [args...]" >&2
  exit 2
fi
project="$1"
shift
case "$project" in
  project-*) container="$project" ;;
  *) container="project-$project" ;;
esac
# Whose podman runs the containers: the runtime user named in the root-owned
# identity record bootstrap.py writes after installing this helper, read by
# the same closed grammar as the daemon's: one line, its newline, then EOF.
record=__IDENTITY_PATH__
if [ -L "$record" ] || [ ! -f "$record" ]; then
  echo "project-exec: $record is missing; reconcile the host's helpers" >&2
  exit 1
fi
if [ "$(/usr/bin/stat -c '%u %a' -- "$record")" != "0 644" ]; then
  echo "project-exec: refused: $record is not root's with mode 0644" >&2
  exit 1
fi
# bytes, not characters, for the length check and the patterns below
LC_ALL=C
malformed() {
  echo "project-exec: refused: $record is malformed or names another helper" >&2
  exit 1
}
size="$(/usr/bin/stat -c %s -- "$record")"
[ "$size" -ge 1 ] && [ "$size" -le 512 ] || malformed
# exactly one newline, and it is the last byte
[ "$(LC_ALL=C /usr/bin/tr -cd '\n' < "$record" | /usr/bin/wc -c)" = 1 ] || malformed
[ "$(/usr/bin/tail -c 1 -- "$record" | /usr/bin/od -An -tx1 | /usr/bin/tr -d ' \n')" = 0a ] || malformed
line=""
IFS= read -r line < "$record" || malformed
[ "${#line}" = "$((size - 1))" ] || malformed
re='^v2 ([a-z_][a-z0-9_-]{0,31}) (0|[1-9][0-9]{0,9}) (0|[1-9][0-9]{0,9}) ([^ ]+) [0-9a-f]{64}$'
[[ "$line" =~ $re ]] || malformed
[ "${BASH_REMATCH[4]}" = __PROJECT_EXEC_PATH__ ] || malformed
runtime_user="${BASH_REMATCH[1]}"
runtime_uid="${BASH_REMATCH[2]}"
runtime_gid="${BASH_REMATCH[3]}"
(( runtime_uid <= 4294967294 && runtime_gid <= 4294967294 )) || malformed
# the name must still be that uid and gid: no passwd change since bootstrap
# wrote the record
if [ "$(/usr/bin/id -u -- "$runtime_user" 2>/dev/null)" != "$runtime_uid" ] ||
  [ "$(/usr/bin/id -g -- "$runtime_user" 2>/dev/null)" != "$runtime_gid" ]; then
  echo "project-exec: refused: $runtime_user is no longer uid $runtime_uid gid $runtime_gid; reconcile the host's helpers" >&2
  exit 1
fi
# A separate host runs project containers only with the pinned runtime, and
# an exec's cleanup takes the runtime of the exec's own invocation: pass it.
# The mode is read the way project-host reads it (daemon.ts parseEnvFile):
# project-host.env, then project-host.local.env, which wins; in each, every
# line trimmed, comments and lines without "=" skipped, the key and the value
# trimmed, one pair of outer quotes removed, and the last assignment wins. A
# line that mentions the key must be printable ASCII (tab and CR allowed). An
# env file that exists but can't be read refuses, so does a line breaking that
# rule, and so does any mode but exactly keep-id or separate (an empty value
# is keep-id). project-host takes its mode from these files only, by the same
# rules (project-runner's runtimeUidModeFromEnvFiles).
base_env=/etc/cocalc/project-host.env
local_env=/etc/cocalc/project-host.local.env
mode=keep-id
for env_file in "$base_env" "$local_env"; do
  [ -e "$env_file" ] || continue
  if [ ! -r "$env_file" ]; then
    echo "project-exec: can't read $env_file to find the runtime uid mode" >&2
    exit 1
  fi
  # C locale, one awk: the byte class and the trim don't depend on either
  found="$(LC_ALL=C /usr/bin/awk -v q="'" '
    function trim(s) { sub(/^[ \t\r\v\f]+/, "", s); sub(/[ \t\r\v\f]+$/, "", s); return s }
    index($0, "COCALC_PROJECT_RUNTIME_UID_MODE") > 0 && $0 ~ /[^\t\r -~]/ { bad = 1 }
    {
      line = trim($0)
      if (line == "" || substr(line, 1, 1) == "#") next
      eq = index(line, "=")
      if (eq == 0) next
      if (trim(substr(line, 1, eq - 1)) != "COCALC_PROJECT_RUNTIME_UID_MODE") next
      v = trim(substr(line, eq + 1))
      first = substr(v, 1, 1); last = substr(v, length(v), 1)
      if (length(v) >= 1 && ((first == "\"" && last == "\"") || (first == q && last == q)))
        v = substr(v, 2, length(v) - 2)
      value = v; set = 1
    }
    END { if (bad) printf "bad"; else if (set) printf "set:%s", value }
  ' "$env_file")"
  if [ "$found" = bad ]; then
    echo "project-exec: refused: $env_file sets the runtime uid mode on a line that is not printable ASCII" >&2
    exit 1
  fi
  if [ -n "$found" ]; then
    mode="${found#set:}"
    [ -n "$mode" ] || mode=keep-id
  fi
done
case "$mode" in
  keep-id) runtime=() ;;
  separate) runtime=(--runtime __OCI_RUNTIME_PATH__) ;;
  *)
    echo "project-exec: refused: the runtime uid mode is invalid" >&2
    exit 1 ;;
esac
# The managed podman with the environment bootstrap gives project-host's own
# podman calls (fixed paths, nothing from the caller's PATH or HOME); a
# keep-id host without the managed runtime uses the system podman.
runtime_current=/opt/cocalc/container-runtime/current
runtime_dir="/mnt/cocalc/data/tmp/cocalc-podman-runtime-$runtime_uid"
run=(/usr/bin/env
  "XDG_RUNTIME_DIR=$runtime_dir"
  "COCALC_PODMAN_RUNTIME_DIR=$runtime_dir"
  CONTAINERS_CGROUP_MANAGER=cgroupfs)
if [ -x "$runtime_current/bin/podman" ]; then
  run+=("PATH=$runtime_current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    "CONTAINERS_CONF_OVERRIDE=$runtime_current/etc/containers/containers.conf"
    "$runtime_current/bin/podman")
elif [ "$mode" = keep-id ] && [ -x /usr/bin/podman ]; then
  run+=(PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /usr/bin/podman)
else
  echo "project-exec: refused: the managed podman ($runtime_current/bin/podman) is missing" >&2
  exit 1
fi
# the runtime user can't always enter the caller's working directory
cd /
if [ "$(/usr/bin/id -u)" = "$runtime_uid" ]; then
  if [ "$(/usr/bin/id -g)" != "$runtime_gid" ]; then
    echo "project-exec: refused: running as uid $runtime_uid but not gid $runtime_gid" >&2
    exit 1
  fi
  exec "${run[@]}" "${runtime[@]}" exec "$container" "$@"
fi
exec /usr/bin/sudo -H -u "$runtime_user" -- "${run[@]}" "${runtime[@]}" exec "$container" "$@"
'''
PROJECT_EXEC_PATH = "/usr/local/libexec/cocalc/project-exec"
PROJECT_EXEC_LAUNCHER = '#!/bin/sh\nexec /usr/local/libexec/cocalc/project-exec "$@"\n'
PROJECT_EXEC_IDENTITY_DIR = "/etc/cocalc"
PROJECT_EXEC_IDENTITY_NAME = "project-exec-identity"
PROJECT_EXEC_IDENTITY_MAX_BYTES = 512
PASSWD_PATH = "/etc/passwd"
PASSWD_MAX_BYTES = 1024 * 1024
PASSWD_MAX_LINE = 4096
IDENTITY_NAME_RE = re.compile(r"[a-z_][a-z0-9_-]{0,31}")
IDENTITY_ID_RE = re.compile(r"0|[1-9][0-9]{0,9}")
IDENTITY_ID_MAX = 4294967294
IDENTITY_PATH_RE = re.compile(r"/[A-Za-z0-9._/-]{1,255}")
IDENTITY_SHA_RE = re.compile(r"[0-9a-f]{64}")
# Warnings a keep-id host's run reports instead of failing (see
# project_exec_step); the final status of the run names them.
PROJECT_EXEC_WARNINGS: list[str] = []


class ProjectExecInstallError(RuntimeError):
    """project-exec or its identity record could not be installed and
    verified; reason is a short token (identity, helper, record)."""

    def __init__(self, reason: str, detail: str):
        # every status and log line that shows the error names project-exec
        super().__init__(f"project-exec-install:{reason}: {detail}")
        self.reason = reason
        self.detail = detail


def project_exec_text() -> str:
    return (
        PROJECT_EXEC_TEMPLATE.replace("__OCI_RUNTIME_PATH__", str(OCI_RUNTIME_PATH))
        .replace("__PROJECT_EXEC_PATH__", PROJECT_EXEC_PATH)
        .replace("__IDENTITY_PATH__", f"{PROJECT_EXEC_IDENTITY_DIR}/{PROJECT_EXEC_IDENTITY_NAME}")
    )


def project_exec_sha256() -> str:
    return hashlib.sha256(project_exec_text().encode("utf-8")).hexdigest()


def identity_path_ok(path: str) -> bool:
    if not IDENTITY_PATH_RE.fullmatch(path) or path == "/" or path.endswith("/"):
        return False
    parts = path.split("/")[1:]
    return all(part not in ("", ".", "..") for part in parts)


def identity_id_ok(value: str) -> bool:
    return bool(IDENTITY_ID_RE.fullmatch(value)) and int(value) <= IDENTITY_ID_MAX


def identity_record_bytes(name: str, uid: int, gid: int, path: str, sha256: str) -> bytes:
    """The record's exact bytes: the runtime user, its ids, the helper's
    path and digest. Every field is checked against the closed grammar
    first, so a value the reader would reject is never written."""
    fields = ["v2", name, str(uid), str(gid), path, sha256]
    if not IDENTITY_NAME_RE.fullmatch(name):
        raise ProjectExecInstallError("identity", "the runtime user's name is outside the grammar")
    if not (identity_id_ok(fields[2]) and identity_id_ok(fields[3])):
        raise ProjectExecInstallError("identity", "the runtime user's uid or gid is out of range")
    if path != PROJECT_EXEC_PATH or not identity_path_ok(path):
        raise ProjectExecInstallError("identity", "the helper path is not the canonical one")
    if not IDENTITY_SHA_RE.fullmatch(sha256):
        raise ProjectExecInstallError("identity", "the helper digest is malformed")
    data = (" ".join(fields) + "\n").encode("ascii")
    if len(data) > PROJECT_EXEC_IDENTITY_MAX_BYTES:
        raise ProjectExecInstallError("identity", "the record would be too long")
    return data


def parse_identity_record(data: bytes) -> tuple[str, int, int, str, str] | None:
    """(name, uid, gid, path, sha256), or None if data is not exactly one
    record line in the closed grammar, naming the canonical helper
    (project-runner parses the same way)."""
    if len(data) > PROJECT_EXEC_IDENTITY_MAX_BYTES or not data.endswith(b"\n"):
        return None
    line = data[:-1]
    if b"\n" in line:
        return None
    try:
        text = line.decode("ascii")
    except UnicodeDecodeError:
        return None
    fields = text.split(" ")
    if len(fields) != 6 or fields[0] != "v2":
        return None
    _, name, uid, gid, path, sha256 = fields
    if not (
        IDENTITY_NAME_RE.fullmatch(name)
        and identity_id_ok(uid)
        and identity_id_ok(gid)
        and identity_path_ok(path)
        and path == PROJECT_EXEC_PATH
        and IDENTITY_SHA_RE.fullmatch(sha256)
    ):
        return None
    return name, int(uid), int(gid), path, sha256


def read_passwd_identity(name: str, passwd_path: str = PASSWD_PATH) -> tuple[int, int, str]:
    """(uid, gid, home) from the ONE local passwd line for name, read through
    a descriptor (never NSS): zero lines, duplicates, an unsafe or unstable
    file, or a malformed line refuses."""
    try:
        fd = os.open(
            passwd_path,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC | os.O_NOCTTY,
        )
    except OSError as err:
        raise ProjectExecInstallError("identity", f"can't open {passwd_path}: {err.strerror}") from err
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise ProjectExecInstallError("identity", f"{passwd_path} is not a regular file")
        if before.st_uid != 0 and os.geteuid() == 0:
            raise ProjectExecInstallError("identity", f"{passwd_path} is not root's")
        if before.st_mode & 0o022:
            raise ProjectExecInstallError("identity", f"{passwd_path} is group or other writable")
        if before.st_size > PASSWD_MAX_BYTES:
            raise ProjectExecInstallError("identity", f"{passwd_path} is too large")
        chunks: list[bytes] = []
        remaining = before.st_size
        while remaining > 0:
            chunk = os.read(fd, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        after = os.fstat(fd)
    finally:
        os.close(fd)
    if remaining != 0 or len(data) != before.st_size or (
        before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns
    ) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
        raise ProjectExecInstallError("identity", f"{passwd_path} changed while it was read")
    if any(b < 0x20 and b != 0x0A for b in data) or 0x7F in data:
        raise ProjectExecInstallError("identity", f"{passwd_path} contains control bytes")
    matches = []
    for raw in data.split(b"\n"):
        if len(raw) > PASSWD_MAX_LINE:
            raise ProjectExecInstallError("identity", f"{passwd_path} has an overlong line")
        fields = raw.split(b":")
        if fields and fields[0] == name.encode("ascii", "replace"):
            matches.append(fields)
    if len(matches) != 1:
        raise ProjectExecInstallError(
            "identity", f"{passwd_path} has {len(matches)} lines for {name}, not 1"
        )
    fields = matches[0]
    if len(fields) != 7:
        raise ProjectExecInstallError("identity", f"{passwd_path}'s line for {name} is malformed")
    try:
        uid_text, gid_text, home = (f.decode("ascii") for f in (fields[2], fields[3], fields[5]))
    except UnicodeDecodeError as err:
        raise ProjectExecInstallError("identity", f"{name}'s passwd fields are not ASCII") from err
    if not (identity_id_ok(uid_text) and identity_id_ok(gid_text)):
        raise ProjectExecInstallError("identity", f"{name}'s uid or gid is out of range")
    return int(uid_text), int(gid_text), home


def open_checked_dirs(
    path: str,
    *,
    anchor: str,
    trusted: set[int],
    owner_from: str | None,
    owner: int,
    create: tuple[str, ...] = (),
) -> int:
    """A descriptor for directory path, opened one component at a time from
    anchor (normally "/") with O_DIRECTORY|O_NOFOLLOW. Each directory must be
    owned by a trusted uid (and, at or below owner_from, owner may own it too)
    and have no group or other write bit. Components named in create are made
    (0755, then owned by owner) when missing."""
    path = os.path.normpath(path)
    anchor = os.path.normpath(anchor)
    if path != anchor and not path.startswith(anchor.rstrip("/") + "/"):
        raise ProjectExecInstallError("helper", f"{path} is not under {anchor}")
    fd = os.open(anchor, O_DIR_NOFOLLOW)
    current = anchor

    def check(dir_fd: int, where: str) -> None:
        info = os.fstat(dir_fd)
        below = owner_from is not None and (where == owner_from or where.startswith(owner_from + "/"))
        allowed = trusted | ({owner} if below else set())
        if info.st_uid not in allowed:
            raise ProjectExecInstallError("helper", f"{where} has an unexpected owner")
        if info.st_mode & 0o022:
            raise ProjectExecInstallError("helper", f"{where} is group or other writable")

    try:
        check(fd, current)
        rest = path[len(anchor):].strip("/")
        for part in rest.split("/") if rest else []:
            current = os.path.join(current, part)
            try:
                next_fd = os.open(part, O_DIR_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                if part not in create:
                    raise ProjectExecInstallError("helper", f"{current} does not exist") from None
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, O_DIR_NOFOLLOW, dir_fd=fd)
                if os.geteuid() == 0:
                    os.fchown(next_fd, owner, -1)
            except OSError as err:
                if err.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise ProjectExecInstallError(
                        "helper", f"{current} is a symlink or not a directory"
                    ) from err
                raise ProjectExecInstallError("helper", f"{current}: {err.strerror}") from err
            os.close(fd)
            fd = next_fd
            check(fd, current)
        return fd
    except BaseException:
        os.close(fd)
        raise


def write_synced_at(dirfd: int, name: str, data: bytes, mode: int, owner: tuple[int, int] | None) -> None:
    """name in dirfd replaced atomically: a new temporary file (O_EXCL,
    O_NOFOLLOW), its bytes, mode and owner, fsync, rename, then fsync of the
    directory. On any failure only that temporary name is removed."""
    tmp = f".{name}.{os.getpid()}.{os.urandom(4).hex()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dirfd)
    try:
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            os.fchmod(fd, mode)
            if owner is not None:
                os.fchown(fd, *owner)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
        os.fsync(dirfd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=dirfd)
        except OSError:
            pass
        raise


def read_back_at(dirfd: int, name: str, limit: int) -> tuple[os.stat_result, bytes]:
    """The file's fstat and bytes (at most limit + 1, read until EOF: a read
    may legally return less), opened without following a symlink."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NOCTTY, dir_fd=dirfd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise OSError(errno.EINVAL, "not a regular file of the expected size")
        chunks: list[bytes] = []
        size = 0
        while size <= limit:
            chunk = os.read(fd, limit + 1 - size)
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
    finally:
        os.close(fd)
    return info, b"".join(chunks)


def install_project_exec(
    cfg: BootstrapConfig,
    *,
    anchor: str = "/",
    exec_dir: str | None = None,
    identity_dir: str | None = None,
    passwd_path: str | None = None,
    trusted: set[int] | None = None,
) -> None:
    """Install and verify project-exec (root's), then write the record, all
    in this run: a helper that fails its read-back leaves no new record. Any
    failure raises ProjectExecInstallError (project_exec_step decides whether
    that is fatal). Last, the operator's launcher, whose failure is only
    logged: nothing checks or depends on it."""
    trusted = {0} if trusted is None else trusted
    exec_dir = os.path.dirname(PROJECT_EXEC_PATH) if exec_dir is None else exec_dir
    identity_dir = PROJECT_EXEC_IDENTITY_DIR if identity_dir is None else identity_dir
    passwd_path = PASSWD_PATH if passwd_path is None else passwd_path
    name = cfg.ssh_user
    if not IDENTITY_NAME_RE.fullmatch(name or ""):
        raise ProjectExecInstallError("identity", "the runtime user's name is outside the grammar")
    uid, gid, _home = read_passwd_identity(name, passwd_path)
    text = project_exec_text().encode("utf-8")
    expected = hashlib.sha256(text).hexdigest()
    record = identity_record_bytes(name, uid, gid, PROJECT_EXEC_PATH, expected)
    as_root = os.geteuid() == 0
    me = 0 if as_root else os.geteuid()

    # 1. the helper, root's, in root-owned directories
    exec_fd = open_checked_dirs(
        exec_dir, anchor=anchor, trusted=trusted, owner_from=None, owner=0,
        create=("libexec", os.path.basename(exec_dir)),
    )
    try:
        try:
            write_synced_at(exec_fd, "project-exec", text, 0o755, (0, 0) if as_root else None)
            info, data = read_back_at(exec_fd, "project-exec", len(text))
        except OSError as err:
            raise ProjectExecInstallError("helper", err.strerror or str(err)) from err
        if (
            stat.S_IMODE(info.st_mode) != 0o755
            or info.st_uid != me
            or hashlib.sha256(data).hexdigest() != expected
        ):
            raise ProjectExecInstallError("helper", "the installed helper does not read back")
    finally:
        os.close(exec_fd)

    # 2. only now the record, root's
    try:
        dir_fd = open_checked_dirs(
            identity_dir, anchor=anchor, trusted=trusted, owner_from=None, owner=0,
            create=(os.path.basename(identity_dir),),
        )
    except ProjectExecInstallError as err:
        raise ProjectExecInstallError("record", err.detail) from err
    try:
        try:
            write_synced_at(dir_fd, PROJECT_EXEC_IDENTITY_NAME, record, 0o644, (0, 0) if as_root else None)
            info, data = read_back_at(dir_fd, PROJECT_EXEC_IDENTITY_NAME, PROJECT_EXEC_IDENTITY_MAX_BYTES)
        except OSError as err:
            raise ProjectExecInstallError("record", err.strerror or str(err)) from err
        if (
            stat.S_IMODE(info.st_mode) != 0o644
            or info.st_uid != me
            or parse_identity_record(data) != (name, uid, gid, PROJECT_EXEC_PATH, expected)
        ):
            raise ProjectExecInstallError("record", "the written record does not read back")
    finally:
        os.close(dir_fd)

    # 3. the operator's launcher (README path)
    try:
        install_project_exec_launcher(cfg, anchor=anchor, passwd_path=passwd_path, trusted=trusted)
    except Exception as err:
        log_line(cfg, f"bootstrap: project-exec launcher not installed (not fatal): {err}")


def install_project_exec_launcher(
    cfg: BootstrapConfig, *, anchor: str, passwd_path: str, trusted: set[int]
) -> None:
    """$HOME/cocalc-host/bin/project-exec of the bootstrap user: a two-line
    script that runs PROJECT_EXEC_PATH, the bootstrap user's."""
    name = cfg.bootstrap_user
    if not IDENTITY_NAME_RE.fullmatch(name or ""):
        raise ProjectExecInstallError("launcher", "the bootstrap user's name is outside the grammar")
    uid, gid, home = read_passwd_identity(name, passwd_path)
    if not identity_path_ok(home):
        raise ProjectExecInstallError("launcher", "the bootstrap user's home is outside the grammar")
    data = PROJECT_EXEC_LAUNCHER.encode("utf-8")
    bin_fd = open_checked_dirs(
        home + "/cocalc-host/bin", anchor=anchor, trusted=trusted, owner_from=home, owner=uid,
        create=("cocalc-host", "bin"),
    )
    try:
        write_synced_at(bin_fd, "project-exec", data, 0o755, (uid, gid) if os.geteuid() == 0 else None)
    finally:
        os.close(bin_fd)


def project_exec_step(cfg: BootstrapConfig, **kwargs: Any) -> None:
    """install_project_exec, by the host's runtime uid mode: on a keep-id host
    a failure is a visible warning (logged, named in the run's final status);
    on a separate host, or with an invalid mode, it fails the run."""
    PROJECT_EXEC_WARNINGS.clear()
    try:
        install_project_exec(cfg, **kwargs)
    except Exception as exc:
        # any failure, not only the expected ones (an OSError from a mkdir,
        # chown or read the code doesn't wrap), has the same outcome
        err = (
            exc
            if isinstance(exc, ProjectExecInstallError)
            else ProjectExecInstallError("unexpected", f"{type(exc).__name__}: {exc}")
        )
        if cfg.project_runtime_uid_mode == "keep-id":
            log_line(cfg, f"bootstrap: project-exec install failed (keep-id, not fatal): {err}")
            PROJECT_EXEC_WARNINGS.append(f"project-exec-install:{err.reason}")
            return
        log_line(cfg, f"bootstrap: project-exec install failed: {err}")
        if err is exc:
            raise
        raise err from exc


def with_project_exec_warnings(message: str) -> str:
    """A run's final status message, naming any project-exec warning."""
    if not PROJECT_EXEC_WARNINGS:
        return message
    return f"{message} (completed with warning {', '.join(sorted(set(PROJECT_EXEC_WARNINGS)))})"
def configure_runtime_sudoers(cfg: BootstrapConfig) -> None:
    user = cfg.ssh_user
    if not user or user == "root":
        return
    log_line(cfg, f"bootstrap: configuring sudoers whitelist for {user}")
    project_host_rootctl = project_host_rootctl_path(cfg)
    rules = f"""Defaults:{user} !requiretty
Defaults:{user} secure_path=/usr/sbin:/usr/bin:/sbin:/bin
Cmnd_Alias COCALC_RUNTIME_STORAGE = /usr/local/sbin/cocalc-runtime-storage
Cmnd_Alias COCALC_RUNTIME_CLOUD = /usr/local/sbin/cocalc-cloudflared-ctl, /usr/local/sbin/cocalc-cloudflared-logs, /usr/local/sbin/cocalc-mount-data
Cmnd_Alias COCALC_RUNTIME_PROJECT_HOST = {project_host_rootctl}
{user} ALL=(root) NOPASSWD: COCALC_RUNTIME_STORAGE, COCALC_RUNTIME_CLOUD, COCALC_RUNTIME_PROJECT_HOST
"""
    path = Path("/etc/sudoers.d/cocalc-project-host-runtime")
    path.write_text(rules, encoding="utf-8")
    os.chmod(path, 0o440)
    if shutil.which("visudo"):
        run_cmd(
            cfg,
            ["visudo", "-c", "-f", str(path)],
            "validate runtime sudoers",
        )


def verify_runtime_sudoers(cfg: BootstrapConfig) -> None:
    user = cfg.ssh_user
    if not user or user == "root":
        return
    log_line(cfg, f"bootstrap: verifying sudo whitelist behavior for {user}")
    run_cmd(
        cfg,
        ["sudo", "-n", "/usr/local/sbin/cocalc-runtime-storage", "sync"],
        "runtime sudo allowlist check",
        as_user=user,
    )
    run_cmd(
        cfg,
        ["sudo", "-n", str(project_host_rootctl_path(cfg)), "noop"],
        "runtime project-host sudo allowlist check",
        as_user=user,
    )
    denied = run_cmd(
        cfg,
        ["sudo", "-n", "/bin/true"],
        "runtime sudo denylist check",
        as_user=user,
        check=False,
    )
    if denied.returncode == 0:
        raise RuntimeError(
            "runtime sudo policy too broad: non-whitelisted command /bin/true was allowed"
        )
    mount_denied = run_cmd(
        cfg,
        [
            "sudo",
            "-n",
            "/usr/local/sbin/cocalc-runtime-storage",
            "mount",
            "-t",
            "overlay",
            "overlay",
            "/mnt/cocalc/data",
        ],
        "runtime generic mount command denied check",
        as_user=user,
        check=False,
    )
    if mount_denied.returncode == 0:
        raise RuntimeError(
            "runtime storage wrapper still allows generic mount command; expected deny"
        )


def configure_critical_service_oom_protection(cfg: BootstrapConfig) -> None:
    log_line(cfg, "bootstrap: protecting host critical services from OOM kills")
    services = ["ssh.service", "sshd.service"]
    if cfg.cloudflared.enabled:
        services.append("cocalc-cloudflared.service")
    dropin_text = f"""[Service]
OOMScoreAdjust={HOST_CRITICAL_OOM_SCORE_ADJ}
"""
    for service in services:
        dropin_dir = Path("/etc/systemd/system") / f"{service}.d"
        dropin_dir.mkdir(parents=True, exist_ok=True)
        dropin_path = dropin_dir / "cocalc-oom-protect.conf"
        dropin_path.write_text(dropin_text, encoding="utf-8")
    run_best_effort(cfg, ["systemctl", "daemon-reload"], "reload systemd after OOM drop-ins")
    run_best_effort(
        cfg,
        [
            "bash",
            "-lc",
            (
                f'for pid in $(pgrep -x sshd 2>/dev/null || true); do '
                f'/usr/bin/choom -n {HOST_CRITICAL_OOM_SCORE_ADJ} -p "$pid" >/dev/null 2>&1 || '
                f'printf "%s\\n" {HOST_CRITICAL_OOM_SCORE_ADJ} >"/proc/$pid/oom_score_adj" 2>/dev/null || true; '
                "done"
            ),
        ],
        "protect sshd from OOM kills",
    )
    if cfg.cloudflared.enabled:
        run_best_effort(
            cfg,
            [
                "bash",
                "-lc",
                (
                    'pid="$(systemctl show -p MainPID --value cocalc-cloudflared.service 2>/dev/null || true)"; '
                    'if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null; then '
                    f'/usr/bin/choom -n {HOST_CRITICAL_OOM_SCORE_ADJ} -p "$pid" >/dev/null 2>&1 || '
                    f'printf "%s\\n" {HOST_CRITICAL_OOM_SCORE_ADJ} >"/proc/$pid/oom_score_adj" 2>/dev/null || true; '
                    "fi"
                ),
            ],
            "protect cloudflared from OOM kills",
        )


CLOUDFLARED_NO_MPTCP_DROPIN = "[Service]\nEnvironment=GODEBUG=multipathtcp=0\n"


def configure_cloudflared(cfg: BootstrapConfig) -> None:
    if not cfg.cloudflared.enabled:
        return
    configure_cloudflared_with_options(cfg, install_package=True)


def configure_cloudflared_with_options(
    cfg: BootstrapConfig, *, install_package: bool
) -> None:
    if not cfg.cloudflared.enabled:
        return
    cloudflared_missing = shutil.which("cloudflared") is None
    should_install = install_package or cloudflared_missing
    if not should_install:
        installed = run_cmd(
            cfg,
            ["/usr/bin/cloudflared", "--version"],
            "inspect cloudflared version",
            check=False,
            timeout=15,
        )
        match = re.search(r"cloudflared version\s+([^\s(]+)", installed.stdout or "")
        installed_version = match.group(1) if match else "unknown"
        should_install = installed_version != CLOUDFLARED_VERSION
        if should_install:
            log_line(
                cfg,
                f"bootstrap: upgrading cloudflared version drift installed={installed_version} expected={CLOUDFLARED_VERSION}",
            )
    service_changed = should_install
    if should_install:
        log_line(cfg, f"bootstrap: installing cloudflared {CLOUDFLARED_VERSION}")
        arch = cfg.expected_arch
        expected_sha256 = CLOUDFLARED_DEB_SHA256.get(arch)
        if not expected_sha256:
            raise RuntimeError(f"unsupported cloudflared architecture: {arch}")
        deb_name = f"cloudflared-linux-{arch}.deb"
        download_file(
            cfg,
            f"https://github.com/cloudflare/cloudflared/releases/download/{CLOUDFLARED_VERSION}/{deb_name}",
            "/tmp/cloudflared.deb",
            attempts=6,
        )
        verify_sha256(cfg, "/tmp/cloudflared.deb", expected_sha256)
        run_cmd(cfg, ["dpkg", "-i", "/tmp/cloudflared.deb"], "install cloudflared")
    else:
        log_line(cfg, "bootstrap: reconciling cloudflared config")
    cloudflared_dir = Path("/etc/cloudflared")
    cloudflared_dir.mkdir(parents=True, exist_ok=True)
    credentials_path = cloudflared_dir / f"{cfg.cloudflared.tunnel_id}.json"
    token_path = cloudflared_dir / "token"

    def read_legacy_token_env() -> str | None:
        env_path = cloudflared_dir / "token.env"
        if not env_path.exists():
            return None
        for line in env_path.read_text(encoding="utf-8").splitlines():
            key, sep, value = line.partition("=")
            if sep and key.strip() == "CLOUDFLARED_TOKEN":
                token = value.strip()
                return token or None
        return None

    def write_text_if_changed(path: Path, content: str) -> bool:
        existing: str | None = None
        try:
            existing = path.read_text(encoding="utf-8")
            if existing == content:
                return False
        except OSError:
            pass
        old_sha = (
            hashlib.sha256(existing.encode("utf-8")).hexdigest()[:12]
            if existing is not None
            else "missing"
        )
        new_sha = hashlib.sha256(content.encode("utf-8")).hexdigest()[:12]
        log_line(
            cfg,
            f"bootstrap: updating cloudflared file path={path} old_sha={old_sha} new_sha={new_sha}",
        )
        path.write_text(content, encoding="utf-8")
        return True

    token = cfg.cloudflared.token
    if cfg.cloudflared.creds_json:
        service_changed = (
            write_text_if_changed(credentials_path, cfg.cloudflared.creds_json)
            or service_changed
        )
        os.chmod(credentials_path, 0o600)
    use_credentials = credentials_path.exists()
    if not use_credentials:
        token = token or read_legacy_token_env()
        if not token:
            raise RuntimeError(
                "cloudflared enabled but no tunnel credentials JSON or token is available"
            )
        service_changed = (
            write_text_if_changed(token_path, token + "\n") or service_changed
        )
        os.chmod(token_path, 0o600)
    def yaml_quote(value: str) -> str:
        return json.dumps(value)

    ingress_lines = [
        "ingress:",
        f"  - hostname: {yaml_quote(cfg.cloudflared.hostname)}",
        f"    service: http://localhost:{cfg.cloudflared.port}",
    ]
    if (
        cfg.cloudflared.exam_hostname
        and cfg.cloudflared.exam_hostname != cfg.cloudflared.hostname
    ):
        ingress_lines.extend(
            [
                f"  - hostname: {yaml_quote(cfg.cloudflared.exam_hostname)}",
                f"    service: http://localhost:{cfg.cloudflared.port}",
            ]
        )
    if cfg.cloudflared.ssh_hostname and cfg.cloudflared.ssh_port:
        ingress_lines.extend(
            [
                f"  - hostname: {yaml_quote(cfg.cloudflared.ssh_hostname)}",
                f"    service: ssh://localhost:{cfg.cloudflared.ssh_port}",
            ]
        )
    ingress_lines.append("  - service: http_status:404")
    ingress = "\n".join(ingress_lines)
    config_lines = [
        f"protocol: {cfg.cloudflared.protocol}",
        f"grace-period: {cfg.cloudflared.grace_period_seconds}s",
    ]
    if use_credentials:
        config_lines.append(f"tunnel: {cfg.cloudflared.tunnel_id}")
        config_lines.append(f"credentials-file: {credentials_path}")
    config_lines.append(ingress)
    service_changed = (
        write_text_if_changed(
            Path("/etc/cloudflared/config.yml"), "\n".join(config_lines) + "\n"
        )
        or service_changed
    )
    unit = """[Unit]
Description=Cloudflare Tunnel for CoCalc Project Host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
"""
    unit += "ExecStart=/usr/bin/cloudflared --no-autoupdate --config /etc/cloudflared/config.yml tunnel run"
    if not use_credentials:
        unit += f" --token-file {token_path}"
    unit += "\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=multi-user.target\n"
    unit_changed = write_text_if_changed(
        Path("/etc/systemd/system/cocalc-cloudflared.service"), unit
    )
    recovery_dropin_dir = Path(
        "/etc/systemd/system/cocalc-cloudflared.service.d"
    )
    recovery_dropin_dir.mkdir(parents=True, exist_ok=True)
    recovery_dropin_changed = write_text_if_changed(
        recovery_dropin_dir / "cocalc-recovery.conf",
        "[Service]\nTimeoutStopSec=30\n",
    )
    # cloudflared is a Go program, and Go listeners use MPTCP by default; its
    # metrics listener is loopback-only, but MPTCP is surface it doesn't
    # need. A drop-in of its own, and not a service change: it takes effect at
    # the next restart instead of forcing one.
    no_mptcp_dropin_changed = write_text_if_changed(
        recovery_dropin_dir / "cocalc-no-mptcp.conf",
        CLOUDFLARED_NO_MPTCP_DROPIN,
    )
    service_changed = unit_changed or service_changed
    if unit_changed or recovery_dropin_changed or no_mptcp_dropin_changed:
        run_cmd(cfg, ["systemctl", "daemon-reload"], "daemon-reload", timeout=30)
    run_cmd(cfg, ["systemctl", "enable", "cocalc-cloudflared"], "enable cloudflared")
    active = run_cmd(
        cfg,
        ["systemctl", "is-active", "--quiet", "cocalc-cloudflared"],
        "check cloudflared status",
        check=False,
        timeout=15,
    )
    if service_changed or active.returncode != 0:
        run_cmd(
            cfg,
            ["systemctl", "restart", "cocalc-cloudflared"],
            "restart cloudflared",
            timeout=45,
        )
    else:
        log_line(cfg, "bootstrap: cloudflared config unchanged; keeping tunnel running")


def preserve_newer_nvidia_toolkit(cfg: BootstrapConfig) -> bool:
    policy = run_cmd(
        cfg, ["apt-cache", "policy", "nvidia-container-toolkit"],
        "inspect nvidia toolkit versions",
        timeout=30, env={**os.environ, "LC_ALL": "C"},
    )
    versions = {}
    for line in policy.stdout.splitlines():
        key, sep, value = line.strip().partition(":")
        if sep and key in ("Installed", "Candidate"):
            versions[key] = value.strip()
    installed = versions.get("Installed")
    candidate = versions.get("Candidate")
    if not installed or not candidate:
        raise RuntimeError("unable to determine nvidia toolkit package versions")
    if installed == "(none)":
        return False
    newer = candidate == "(none)"
    if not newer:
        comparison = run_cmd(
            cfg, ["dpkg", "--compare-versions", installed, "gt", candidate],
            "compare nvidia toolkit versions", check=False, timeout=10,
        )
        if comparison.returncode not in (0, 1):
            raise RuntimeError("unable to compare nvidia toolkit package versions")
        newer = comparison.returncode == 0
    if newer:
        # Provider images may pin an older repository version. Do not downgrade
        # a working, newer toolkit (and its tightly coupled base package).
        run_cmd(cfg, ["nvidia-ctk", "--version"], "verify installed nvidia toolkit", timeout=30)
        log_line(cfg, f"bootstrap: preserving nvidia toolkit {installed}; apt candidate is {candidate}")
    return newer


def install_gpu_support(cfg: BootstrapConfig) -> None:
    if not cfg.has_gpu:
        return
    log_line(cfg, "bootstrap: installing nvidia container toolkit")
    apt_run(cfg, ["apt-get", "-y", "install", "ca-certificates", "gnupg"], "install nvidia deps", retries=3, timeout=120)
    run_best_effort(cfg, ["rm", "-f", "/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg"], "remove old nvidia keyring")
    run_cmd(
        cfg,
        [
            "bash",
            "-lc",
            "curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | "
            "gpg --batch --yes --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg",
        ],
        "import nvidia key",
    )
    run_cmd(
        cfg,
        [
            "bash",
            "-lc",
            "curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | "
            "sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#' | "
            "tee /etc/apt/sources.list.d/nvidia-container-toolkit.list",
        ],
        "write nvidia repo",
    )
    apt_run(cfg, ["apt-get", "-y", "update"], "apt-get update (nvidia)", retries=3, timeout=60)
    if not preserve_newer_nvidia_toolkit(cfg):
        install_nvidia_toolkit_package(cfg)
    configure_nvidia_toolkit(cfg)


def install_nvidia_toolkit_package(cfg: BootstrapConfig) -> None:
    apt_run(
        cfg,
        [
            "apt-get",
            "-y",
            "--allow-change-held-packages",
            "install",
            "nvidia-container-toolkit",
        ],
        "install nvidia-container-toolkit",
        retries=3,
        timeout=180,
    )


def configure_nvidia_toolkit(cfg: BootstrapConfig) -> None:
    run_best_effort(cfg, ["ldconfig"], "ldconfig")
    install_nvidia_cdi_normalizer()
    run_best_effort(cfg, ["nvidia-ctk", "cdi", "generate", "--output=/etc/cdi/nvidia.yaml"], "nvidia cdi generate")
    normalize_nvidia_cdi_for_podman(cfg)
    run_best_effort(cfg, ["usermod", "-aG", "video,render", cfg.ssh_user], "usermod nvidia groups")
    helper = """#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  exit 0
fi
if [ ! -x /usr/bin/nvidia-ctk ]; then
  exit 0
fi
if [ -f /etc/cdi/nvidia.yaml ]; then
  /usr/local/sbin/cocalc-nvidia-cdi-normalize || true
  exit 0
fi
ldconfig || true
if command -v nvidia-smi >/dev/null 2>&1 || ldconfig -p 2>/dev/null | grep -q libnvidia-ml.so.1; then
  /usr/bin/nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml || exit 0
  /usr/local/sbin/cocalc-nvidia-cdi-normalize || true
fi
exit 0
"""
    Path("/usr/local/sbin/cocalc-nvidia-cdi").write_text(helper, encoding="utf-8")
    os.chmod("/usr/local/sbin/cocalc-nvidia-cdi", 0o755)
    Path("/etc/cron.d/cocalc-nvidia-cdi").write_text(
        "*/5 * * * * root /usr/local/sbin/cocalc-nvidia-cdi >/dev/null 2>&1\n",
        encoding="utf-8",
    )
    os.chmod("/etc/cron.d/cocalc-nvidia-cdi", 0o644)


def project_host_restart_fingerprint(cfg: BootstrapConfig) -> dict[str, str]:
    """Digests of what a running project-host stack loaded at startup.

    The boot-time reconcile rewrites everything; it must only restart the
    stack (which systemd already started at boot) when one of these changed.
    Keys name the component so a restart can say why; values are digests.
    """
    parts: dict[str, str] = {}

    def digest_bytes(data: bytes) -> str:
        return hashlib.sha256(data).hexdigest()

    def add_file(key: str, path: Path | str, dir_fd: int | None = None) -> None:
        # Some of these are in runtime-owned dirs: never follow a symlink
        # there, read only regular files, and at most a bounded size.
        try:
            fd = os.open(
                path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd
            )
            try:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    parts[key] = "not-a-regular-file"
                    return
                info = os.fstat(fd)
                with os.fdopen(fd, "rb", closefd=False) as f:
                    data = f.read(FINGERPRINT_MAX_FILE_BYTES + 1)
                if len(data) > FINGERPRINT_MAX_FILE_BYTES:
                    # stable, so an unchanged big file isn't a change
                    parts[key] = f"too-large:{info.st_size}:{info.st_mtime_ns}"
                    return
                parts[key] = digest_bytes(data)
            finally:
                os.close(fd)
        except FileNotFoundError:
            parts[key] = "missing"
        except OSError as exc:
            # Unknown is a change: never skip a restart on a read failure.
            parts[key] = f"unreadable:{os.urandom(8).hex()}:{exc.errno}"

    for name, bundle in (
        ("project_host_bundle", cfg.project_host_bundle),
        ("project_bundle", cfg.project_bundle),
        ("tools_bundle", cfg.tools_bundle),
        ("container_runtime_bundle", cfg.container_runtime_bundle),
    ):
        if bundle is not None:
            parts[f"bundle:{name}"] = (
                os.path.realpath(bundle.current) if bundle.current else ""
            )
    parts["node"] = f"{cfg.node_version}"
    # the release current points at (a selector like "26" moves with patches)
    current_node = NODE_ROOT / "current"
    parts["node_current"] = (
        os.path.realpath(current_node) if os.path.lexists(current_node) else "missing"
    )
    # and which file it is: a reinstall of the same version (a repaired tree)
    # is a new inode
    try:
        info = os.stat(current_node / "bin" / "node")
        parts["node_binary"] = f"{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_size}"
    except OSError:
        parts["node_binary"] = "missing"
    # R/bin through the same no-follow descriptors as the writes
    bin_fd = -1
    try:
        root_fd = open_dir_nofollow(project_host_runtime_root(cfg))
        try:
            bin_fd = os.open("bin", O_DIR_NOFOLLOW, dir_fd=root_fd)
        except OSError as err:
            if err.errno in (errno.ELOOP, errno.ENOTDIR):
                raise UnsafeRuntimePath("bin is a symlink or not a directory") from err
            raise
        finally:
            os.close(root_fd)
        for name in sorted(os.listdir(bin_fd)):
            info = os.stat(name, dir_fd=bin_fd, follow_symlinks=False)
            if stat.S_ISREG(info.st_mode):
                add_file(f"bin:{name}", name, dir_fd=bin_fd)
    except FileNotFoundError:
        parts["bin"] = "missing"
    except UnsafeRuntimePath:
        parts["bin"] = "unsafe"  # stable: refused the same way every time
    except OSError as exc:
        # Unknown is a change: never skip a restart on a read failure.
        parts["bin"] = f"unreadable:{os.urandom(8).hex()}:{exc.errno}"
    finally:
        if bin_fd >= 0:
            os.close(bin_fd)
    env_path = Path(cfg.env_file)
    local_env_path = env_path.with_name(
        env_path.name[:-4] + ".local.env"
        if env_path.name.endswith(".env")
        else "project-host.local.env"
    )
    # Per key, so a restart names the setting that changed (never its value).
    for label, path in (("env", env_path), ("local_env", local_env_path)):
        try:
            env = read_env_assignments(path)
            for key, value in env.items():
                # A GCP Spot VM gets a new ephemeral IP on every start, so this
                # changes on every boot. The control plane takes the endpoint
                # from the provider for GCP, so it is not worth a restart.
                if (
                    key == "PROJECT_HOST_SSH_SERVER"
                    and env.get("PROJECT_HOST_CLOUD_PROVIDER") == "gcp"
                ):
                    continue
                parts[f"{label}:{key}"] = digest_bytes(value.encode())
        except Exception as exc:
            parts[label] = f"unreadable:{os.urandom(8).hex()}:{type(exc).__name__}"
    add_file("master_conat_token", "/mnt/cocalc/data/secrets/master-conat-token")
    containers = Path(runtime_home(cfg)) / ".config" / "containers"
    add_file("podman:storage.conf", containers / "storage.conf")
    add_file("podman:containers.conf", containers / "containers.conf")
    return parts


def changed_fingerprint_parts(
    before: dict[str, str], after: dict[str, str]
) -> list[str]:
    return sorted(
        key for key in set(before) | set(after) if before.get(key) != after.get(key)
    )


def project_host_running(cfg: BootstrapConfig) -> bool:
    ctl_path = project_host_runtime_root(cfg) / "bin" / "ctl"
    if not ctl_path.exists():
        return False
    status = run_cmd(
        cfg,
        [str(ctl_path), "status"],
        "project-host status",
        check=False,
        as_user=cfg.ssh_user,
        cwd=runtime_home(cfg),
    )
    return status.returncode == 0


def start_project_host(cfg: BootstrapConfig) -> None:
    ctl_path = str(project_host_runtime_root(cfg) / "bin" / "ctl")
    ctl_cwd = runtime_home(cfg)
    # Sanity check: bundle must contain a compiled entrypoint.
    bundle_candidates = [
        Path(cfg.project_host_bundle.current) if cfg.project_host_bundle.current else None,
        Path(cfg.project_host_bundle.dir) if cfg.project_host_bundle.dir else None,
    ]
    bundle_candidates = [p for p in bundle_candidates if p]
    entry_candidates = [
        Path("bundle") / "index.js",
        Path("main") / "index.js",
        Path("dist") / "main.js",
    ]
    entry_found = None
    for root in bundle_candidates:
        for rel in entry_candidates:
            candidate = root / rel
            if candidate.exists():
                entry_found = candidate
                break
        if entry_found:
            break
    if not entry_found:
        roots = ", ".join(str(p) for p in bundle_candidates if p) or "unknown"
        log_line(cfg, f"bootstrap: missing project-host entrypoint (searched: bundle/index.js, main/index.js, dist/main.js) in {roots}")
        log_line(cfg, "bootstrap: project-host bundle appears incomplete; re-run bundle build/publish and re-bootstrap")
        raise RuntimeError("project-host bundle missing entrypoint")
    ensure_runtime_user_manager(cfg)
    if Path(ctl_path).exists():
        run_cmd(
            cfg,
            [ctl_path, "stop"],
            "project-host stop",
            check=False,
            as_user=cfg.ssh_user,
            cwd=ctl_cwd,
        )
    result = run_cmd(
        cfg,
        [ctl_path, "start"],
        "project-host start",
        check=False,
        as_user=cfg.ssh_user,
        cwd=ctl_cwd,
    )
    if result.returncode == 0:
        return
    output = result.stdout or ""
    if "already running" in output:
        log_line(
            cfg,
            "bootstrap: project-host reported already running after start; "
            "verifying current instance with daemon ensure",
        )
        run_cmd(
            cfg,
            [ctl_path, "ensure"],
            "project-host ensure",
            as_user=cfg.ssh_user,
            cwd=ctl_cwd,
        )
        return
    status = run_cmd(
        cfg,
        [ctl_path, "status"],
        "project-host status after failed start",
        check=False,
        as_user=cfg.ssh_user,
        cwd=ctl_cwd,
    )
    if status.returncode == 0:
        log_line(
            cfg,
            "bootstrap: project-host start failed, but status reports running; "
            "treating the daemon as healthy",
        )
        return
    raise RuntimeError(f"project-host start failed with exit code {result.returncode}")


def touch_paths(paths: list[str]) -> None:
    for path in paths:
        try:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).touch()
        except Exception:
            pass


def run_provision(cfg: BootstrapConfig) -> int:
    log_line(cfg, "bootstrap: starting provision")
    # Before anything is written beneath /var/lib/cocalc by name.
    ensure_cocalc_state_root(cfg)
    report_bootstrap_status(cfg, "running", "Preparing bootstrap environment")
    record_operation_start(cfg, "provision")
    try:
        ensure_runtime_user(cfg)
        ensure_bootstrap_paths(cfg)
        ensure_platform(cfg)
        image_size_gb = compute_image_size(cfg)
        disable_unattended(cfg)
        report_bootstrap_status(cfg, "running", "Installing Ubuntu packages")
        apt_update_install(cfg)
        configure_kernel_module_hardening(cfg)
        configure_kernel_sysctl_hardening(cfg)
        configure_kernel_key_limits(cfg)
        configure_inotify_limits(cfg)
        report_bootstrap_status(cfg, "running", "Configuring storage and containers")
        install_gpu_support(cfg)
        configure_chrony(cfg)
        configure_journald_limits(cfg)
        configure_rsyslog_limits(cfg)
        enable_userns(cfg)
        ensure_subuids(cfg)
        enable_linger(cfg)
        ensure_runtime_user_manager(cfg)
        prepare_dirs(cfg)
        setup_btrfs(cfg, image_size_gb)
        setup_shared_scratch(cfg)
        record_operation_success(cfg, "provision")
        log_line(cfg, "bootstrap: provision completed successfully")
        return 0
    except Exception as exc:
        record_operation_failure(cfg, "provision", str(exc))
        raise


def run_reconcile(cfg: BootstrapConfig, restart_if_changed: bool = False) -> int:
    log_line(cfg, "bootstrap: starting reconcile")
    # Before anything is written beneath /var/lib/cocalc by name.
    ensure_cocalc_state_root(cfg)
    report_bootstrap_status(cfg, "running", "Reconciling host software")
    record_operation_start(cfg, "reconcile")
    # At boot, systemd has already started the stack; restarting it again
    # minutes later interrupted users and freshly resumed agent turns.
    fingerprint_before = (
        project_host_restart_fingerprint(cfg) if restart_if_changed else None
    )
    try:
        ensure_runtime_user(cfg)
        ensure_bootstrap_paths(cfg)
        ensure_automatic_security_updates(cfg)
        configure_daily_root_cleanup(cfg)
        configure_host_integrity_watch(cfg)
        configure_btrfs_scrub(cfg)
        configure_kernel_module_hardening(cfg)
        configure_kernel_sysctl_hardening(cfg)
        configure_kernel_key_limits(cfg)
        configure_inotify_limits(cfg)
        configure_journald_limits(cfg)
        configure_rsyslog_limits(cfg)
        image_size_gb = compute_image_size(cfg)
        install_btrfs_helper(cfg)
        install_privileged_wrappers(cfg)
        migrate_image_root_links(cfg)
        reconcile_storage_and_containment(cfg)
        ensure_subuids(cfg)
        ensure_runtime_user_manager(cfg)
        if cfg.container_runtime_bundle is not None:
            report_bootstrap_status(
                cfg, "running", "Installing container runtime"
            )
            install_oci_runtime(
                cfg, extract_bundle(cfg, cfg.container_runtime_bundle)
            )
        # stopped before the config changes, so no root podman runs meanwhile
        disable_root_podman_units(cfg)
        configure_podman(cfg)
        verify_runtime_user_contract(cfg)
        write_env(cfg, image_size_gb)
        ensure_runtime_user_manager(cfg)
        configure_runtime_shell_env(cfg)
        setup_master_conat_token(cfg)
        report_bootstrap_status(cfg, "running", "Downloading CoCalc software bundles")
        extract_bundle(cfg, cfg.project_host_bundle)
        extract_bundle(cfg, cfg.project_bundle)
        tools_bundle = extract_bundle(cfg, cfg.tools_bundle)
        install_privileged_tool_binaries(cfg, tools_bundle)
        report_bootstrap_status(cfg, "running", "Installing runtime tools")
        install_node(cfg)
        install_node_runtime_libs(cfg)
        configure_node_bind_service_capability(cfg)
        write_wrapper(cfg)
        write_helpers(cfg)
        configure_runtime_sudoers(cfg)
        verify_runtime_sudoers(cfg)
        configure_cloudflared_with_options(cfg, install_package=False)
        configure_critical_service_oom_protection(cfg)
        configure_autostart(cfg)
        keep_running = False
        if fingerprint_before is not None:
            changed = changed_fingerprint_parts(
                fingerprint_before, project_host_restart_fingerprint(cfg)
            )
            if changed:
                log_line(
                    cfg,
                    "bootstrap: project-host software changed ("
                    + ", ".join(changed)
                    + "); restarting the stack",
                )
            elif not project_host_running(cfg):
                log_line(cfg, "bootstrap: project-host not running; starting it")
            else:
                keep_running = True
                log_line(
                    cfg,
                    "bootstrap: project-host software unchanged and running; "
                    "leaving the running stack alone",
                )
        if not keep_running:
            report_bootstrap_status(
                cfg, "running", "Restarting project-host services"
            )
            start_project_host(cfg)
        # The egress block exempts the conat router port from the daemon's
        # env files, which write_env may have changed after the containment
        # pass above. A changed key also restarts the stack (the fingerprint
        # covers both files), so rebuild the rules for the env it now runs with.
        reconcile_project_network_limits(cfg)
        record_operation_success(cfg, "reconcile")
        report_bootstrap_status(cfg, "done", with_project_exec_warnings("Host software reconciled"))
        log_line(cfg, "bootstrap: reconcile completed successfully")
        return 0
    except Exception as exc:
        record_operation_failure(cfg, "reconcile", str(exc))
        raise


def run_reconcile_helpers(cfg: BootstrapConfig) -> int:
    log_line(cfg, "bootstrap: starting helper-only reconcile")
    # Before anything is written beneath /var/lib/cocalc by name.
    ensure_cocalc_state_root(cfg)
    report_bootstrap_status(cfg, "running", "Reconciling privileged host helpers")
    record_operation_start(cfg, "reconcile")
    try:
        ensure_runtime_user(cfg)
        ensure_bootstrap_paths(cfg)
        configure_rsyslog_limits(cfg)
        configure_daily_root_cleanup(cfg)
        configure_host_integrity_watch(cfg)
        configure_btrfs_scrub(cfg)
        configure_kernel_sysctl_hardening(cfg)
        disable_root_podman_units(cfg)
        install_privileged_wrappers(cfg)
        migrate_image_root_links(cfg)
        install_privileged_tool_binaries(cfg)
        write_helpers(cfg)
        configure_runtime_sudoers(cfg)
        verify_runtime_sudoers(cfg)
        configure_autostart(cfg)
        reconcile_bees_runtime_policy(cfg)
        reconcile_project_network_limits(cfg)
        reconcile_project_io_policy(cfg)
        reconcile_host_service_cgroup(cfg)
        configure_cloudflared_with_options(cfg, install_package=False)
        record_operation_success(cfg, "reconcile")
        report_bootstrap_status(cfg, "done", with_project_exec_warnings("Privileged host helpers reconciled"))
        log_line(cfg, "bootstrap: helper-only reconcile completed successfully")
        return 0
    except Exception as exc:
        record_operation_failure(cfg, "reconcile", str(exc))
        raise


def run_reconcile_environment(cfg: BootstrapConfig) -> int:
    log_line(cfg, "bootstrap: starting environment-only reconcile")
    # Before anything is written beneath /var/lib/cocalc by name.
    ensure_cocalc_state_root(cfg)
    report_bootstrap_status(
        cfg, "running", "Reconciling managed project-host environment"
    )
    record_operation_start(cfg, "reconcile")
    try:
        ensure_runtime_user(cfg)
        ensure_bootstrap_paths(cfg)
        image_size_gb = compute_image_size(cfg)
        write_env(cfg, image_size_gb)
        write_bootstrap_state_files(cfg)
        # No network reconcile here: the running daemon keeps its conat port
        # until it restarts, and its reconciler rebuilds the egress rules from
        # the env files it loaded on its first pass after starting.
        record_operation_success(cfg, "reconcile")
        report_bootstrap_status(
            cfg, "done", "Managed project-host environment reconciled (environment only; helpers not reconciled)"
        )
        log_line(cfg, "bootstrap: environment-only reconcile completed successfully")
        return 0
    except Exception as exc:
        record_operation_failure(cfg, "reconcile", str(exc))
        raise


def run_bootstrap(cfg: BootstrapConfig) -> int:
    run_provision(cfg)
    run_reconcile(cfg)
    report_bootstrap_status(cfg, "running", "Starting project-host services")
    start_project_host(cfg)
    report_bootstrap_status(cfg, "running", with_project_exec_warnings("Finalizing bootstrap"))
    mark_bootstrap_done(cfg)
    write_bootstrap_state_files(cfg)
    log_line(cfg, "bootstrap: completed successfully")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "mode",
        nargs="?",
        default="bootstrap",
        choices=[
            "bootstrap",
            "provision",
            "reconcile",
            "helpers",
            "environment",
            "status",
        ],
    )
    parser.add_argument("--bootstrap-dir")
    parser.add_argument("--config", help=argparse.SUPPRESS)
    parser.add_argument(
        "--restart-if-changed",
        action="store_true",
        help="reconcile: keep a running project-host unless its software changed",
    )
    parser.add_argument(
        "--only",
        help="Comma-separated subset (container_runtime_bundle, project_bundle, project_host_bundle, tools_bundle, cloudflared)",
    )
    args = parser.parse_args(argv)
    bootstrap_dir = args.bootstrap_dir
    if not bootstrap_dir and args.config:
        bootstrap_dir = str(Path(args.config).resolve().parent)
    if not bootstrap_dir:
        parser.error("one of --bootstrap-dir or --config is required")
    cfg = load_config(bootstrap_dir)
    # Every mode writes beneath /var/lib/cocalc by name (lifecycle export,
    # status): make it root's first.
    ensure_cocalc_state_root(cfg)
    only = parse_only(args.only)
    log_line(cfg, "bootstrap: starting python bootstrap")
    log_line(cfg, f"bootstrap: user={cfg.bootstrap_user} home={cfg.bootstrap_home} root={cfg.bootstrap_root}")
    try:
        if only:
            with bootstrap_operation_lock(cfg):
                ensure_runtime_user(cfg)
                ensure_bootstrap_paths(cfg)
                write_bootstrap_state_files(cfg)
                log_line(cfg, f"bootstrap: running subset {sorted(only)}")
                if "project_host_bundle" in only:
                    extract_bundle(cfg, cfg.project_host_bundle)
                    write_wrapper(cfg)
                    write_helpers(cfg)
                    if PROJECT_EXEC_WARNINGS:
                        report_bootstrap_status(
                            cfg, "done", with_project_exec_warnings("Project-host bundle refreshed")
                        )
                if (
                    "container_runtime_bundle" in only
                    and cfg.container_runtime_bundle is not None
                ):
                    install_oci_runtime(
                        cfg, extract_bundle(cfg, cfg.container_runtime_bundle)
                    )
                if "project_bundle" in only:
                    extract_bundle(cfg, cfg.project_bundle)
                if "tools_bundle" in only:
                    tools_bundle = extract_bundle(cfg, cfg.tools_bundle)
                    install_privileged_tool_binaries(cfg, tools_bundle)
                if "cloudflared" in only:
                    configure_cloudflared_with_options(cfg, install_package=False)
                write_bootstrap_state_files(cfg)
                return 0
        if args.mode == "status":
            # Status republishes cleanup capability, so it must wait for any
            # older bootstrap invocation to finish before enabling deletion.
            with bootstrap_operation_lock(cfg):
                cfg = load_config(bootstrap_dir)
                write_bootstrap_state_files(cfg)
                sys.stdout.write(
                    json.dumps(json_load(bootstrap_state_path(cfg)), indent=2, sort_keys=True)
                    + "\n"
                )
            return 0
        if args.mode == "provision":
            with bootstrap_operation_lock(cfg):
                return run_provision(cfg)
        if args.mode == "reconcile":
            with bootstrap_operation_lock(cfg):
                cfg = load_config(bootstrap_dir)
                if args.restart_if_changed:
                    rc = run_reconcile(cfg, restart_if_changed=True)
                else:
                    rc = run_reconcile(cfg)
                if rc == 0:
                    finish_successful_run(cfg)
                return rc
        if args.mode == "helpers":
            with bootstrap_operation_lock(cfg):
                cfg = load_config(bootstrap_dir)
                rc = run_reconcile_helpers(cfg)
                if rc == 0:
                    finish_successful_run(cfg)
                return rc
        if args.mode == "environment":
            with bootstrap_operation_lock(cfg):
                cfg = load_config(bootstrap_dir)
                rc = run_reconcile_environment(cfg)
                if rc == 0:
                    finish_successful_run(cfg)
                return rc
        with bootstrap_operation_lock(cfg):
            cfg = load_config(bootstrap_dir)
            rc = run_bootstrap(cfg)
            if rc == 0:
                finish_successful_run(cfg)
            return rc
    except Exception as exc:
        log_line(cfg, f"bootstrap: failed: {exc}")
        # Bootstrap may fail before the host can heartbeat its local state.
        # Do not leave the control plane displaying the last running phase.
        report_bootstrap_status(cfg, "error", str(exc))
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/env python3

import contextlib
import errno
import fcntl
import io
import functools
import hashlib
import inspect
import json
import os
import pwd
import re
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import tarfile
import threading
import time
import unittest
from collections import namedtuple
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from pathlib import Path
from unittest import mock

import bootstrap


# Never touch a real data disk from the tests (/mnt/cocalc/data can exist on a
# dev host): everything under DATA_ROOT goes to a throwaway dir.
bootstrap.DATA_ROOT = tempfile.mkdtemp(prefix="bootstrap-test-data-")
# Nor the root-only bootstrap state root (/var/lib can be writable on a dev host).
bootstrap.BOOTSTRAP_STATE_ROOT = tempfile.mkdtemp(prefix="bootstrap-test-state-")
# Nor the system manager of the machine running the tests (the mode tests run
# whole reconciles): the real function is tested with systemctl stubbed.
REAL_DISABLE_ROOT_PODMAN_UNITS = bootstrap.disable_root_podman_units
bootstrap.disable_root_podman_units = lambda _cfg: None
# Nor the machine's /etc: project-exec's install (identity record in
# /etc/cocalc, helper under the bootstrap user's home) is tested on its own
# with temp paths (ProjectExecInstallTest); whole runs get a no-op.
REAL_PROJECT_EXEC_STEP = bootstrap.project_exec_step
bootstrap.project_exec_step = lambda _cfg, **_kwargs: None
# r20 merge: public main's reconcile steps that write real system paths by
# default (systemd units, /usr/local/libexec, /etc/fstab) run only when a test
# hands them explicit temp paths; whole-reconcile tests get a no-op.
REAL_CONFIGURE_HOST_INTEGRITY_WATCH = bootstrap.configure_host_integrity_watch
REAL_CONFIGURE_BTRFS_SCRUB = bootstrap.configure_btrfs_scrub


def _only_with_temp_paths(real, keys):
    def guarded(cfg, **kwargs):
        if keys <= set(kwargs):
            return real(cfg, **kwargs)
        return None
    return guarded


bootstrap.configure_host_integrity_watch = _only_with_temp_paths(
    REAL_CONFIGURE_HOST_INTEGRITY_WATCH, {"script_path", "service_path"}
)
bootstrap.configure_btrfs_scrub = _only_with_temp_paths(
    REAL_CONFIGURE_BTRFS_SCRUB, {"script_path", "service_path", "timer_path"}
)
# install_oci_runtime writes /usr/local/libexec/cocalc/crun: never from a
# whole-reconcile test (OciRuntimeInstallTest calls the real one with temp paths).
REAL_INSTALL_OCI_RUNTIME = bootstrap.install_oci_runtime
bootstrap.install_oci_runtime = lambda *_args, **_kwargs: None
# update_fstab always writes /etc/fstab (no path parameter): never from tests.
REAL_UPDATE_FSTAB = bootstrap.update_fstab
bootstrap.update_fstab = lambda *_args, **_kwargs: None


def bootstrap_storage_wrapper_for(cfg) -> str:
    """The cocalc-runtime-storage script install_privileged_wrappers writes."""
    captured: dict[str, str] = {}
    original = (bootstrap.text_write_atomic, bootstrap.os.chmod, bootstrap.os.chown)

    def capture_write(path, data, **_kwargs):
        captured[str(path)] = data
        return len(data)

    try:
        bootstrap.text_write_atomic = capture_write
        bootstrap.os.chmod = lambda *_args, **_kwargs: None
        bootstrap.os.chown = lambda *_args, **_kwargs: None
        bootstrap.install_privileged_wrappers(cfg)
    finally:
        bootstrap.text_write_atomic, bootstrap.os.chmod, bootstrap.os.chown = original
    return captured["/usr/local/sbin/cocalc-runtime-storage"]


def make_cfg(tmpdir: str) -> bootstrap.BootstrapConfig:
    base = Path(tmpdir)
    return bootstrap.BootstrapConfig(
        bootstrap_user="ubuntu",
        bootstrap_home=str(base / "home"),
        bootstrap_root=str(base / "bootstrap-root"),
        bootstrap_dir=str(base / "bootstrap-dir"),
        bootstrap_tmp=str(base / "bootstrap-tmp"),
        log_file=str(base / "bootstrap.log"),
        expected_os="linux",
        expected_arch="amd64",
        image_size_gb_raw="10",
        root_reserve_gb_raw="25",
        data_disk_devices="",
        data_disk_candidates="",
        shared_scratch_enabled=False,
        shared_scratch_devices="",
        shared_scratch_mount="/mnt/cocalc-scratch",
        shared_scratch_project_mount="/scratch",
        shared_scratch_filesystem="ext4",
        project_io_capacity={
            "version": 1,
            "provider": "gcp",
            "targets": [
                {
                    "mountpoint": "/mnt/cocalc",
                    "discovery": "btrfs",
                    "disk_type": "balanced",
                    "required": True,
                }
            ],
        },
        project_io_policy={
            "version": 1,
            "mode": "enforce",
            "mountpoint": "/mnt/cocalc",
            "profile": "gcp-pd-balanced-btrfs-headroom",
            "capacitySource": "gcp-pd-balanced-btrfs-headroom-2026-08-04",
            "capacity": {"mode": "gcp-pd-balanced"},
            "pool": {
                "rbps": 67108864,
                "wbps": 33554432,
                "riops": 2000,
                "wiops": 1000,
            },
            "leafClasses": {
                "standard": {
                    "weight": 100,
                    "rbps": 16777216,
                    "wbps": 8388608,
                    "riops": 500,
                    "wiops": 250,
                },
                "member": {
                    "weight": 200,
                    "rbps": 33554432,
                    "wbps": 16777216,
                    "riops": 1000,
                    "wiops": 500,
                },
                "premium": {
                    "weight": 400,
                    "rbps": 50331648,
                    "wbps": 25165824,
                    "riops": 1500,
                    "wiops": 750,
                },
            },
            "adaptive": {
                "enabled": False,
                "sampleMs": 5000,
                "enterSamples": 6,
                "recoverSamples": 24,
            },
            "ioCost": {"mode": "disabled"},
        },
        apt_packages=[],
        has_gpu=False,
        ssh_user="missing-runtime-user",
        env_file=str(base / "project-host.env"),
        env_lines=[],
        node_version="20",
        bootstrap_selector="latest",
        bootstrap_py_url="https://example.invalid/software/bootstrap/latest/bootstrap.py",
        project_host_bundle=bootstrap.BundleSpec("", None, "", "", "", ""),
        project_bundle=bootstrap.BundleSpec("", None, "", "", "", ""),
        tools_bundle=bootstrap.BundleSpec("", None, "", "", "", ""),
        cloudflared=bootstrap.CloudflaredSpec(False),
        conat_url=None,
        status_url=None,
        bootstrap_token=None,
        ca_cert_path=None,
        bootstrap_done_paths=[],
    )


def make_sparse_file(path: Path, size: int) -> None:
    with open(path, "wb") as f:
        f.truncate(size)


class RuntimeStoragePathHelperTest(unittest.TestCase):
    def helper_namespace(self):
        namespace = {"__name__": "runtime_storage_path_helper_test"}
        exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, namespace)
        return namespace

    def helper_run(self):
        return self.helper_namespace()["run"]

    def own_owners(self):
        return {"uid": [(os.getuid(), 1)], "gid": [(os.getgid(), 1)]}

    def test_generic_verbs_keep_every_caller_working(self) -> None:
        # The wrapper's callers: mkdir -p (always 0755), chmod 700 (bees),
        # chown to the runtime user (staging, subvolumes, the mount root).
        run = self.helper_run()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            roots = {str(root)}
            run(["mkdir", "--root", str(root), "--path", "a/b", "--mode", "0755", "--recursive"], allowed_roots=roots)
            self.assertEqual(stat.S_IMODE((root / "a" / "b").stat().st_mode) & 0o755, 0o755)
            (root / "dat").write_bytes(b"")
            run(["chmod", "--root", str(root), "--path", "dat", "--mode", "700"], allowed_roots=roots)
            self.assertEqual(stat.S_IMODE((root / "dat").stat().st_mode), 0o700)
            for path in ("a/b", ".", "dat"):
                run(
                    ["chown", "--root", str(root), "--path", path, "--uid", str(os.getuid()), "--gid", str(os.getgid())],
                    allowed_roots=roots,
                    owners=self.own_owners(),
                )

    def test_generic_modes_refuse_special_bits(self) -> None:
        namespace = self.helper_namespace()
        parse_mode = namespace["parse_mode"]
        self.assertEqual(parse_mode("0755", "/mnt/cocalc"), 0o755)
        self.assertEqual(parse_mode("700", "/mnt/cocalc"), 0o700)
        self.assertEqual(parse_mode("1777", "/mnt/cocalc-scratch"), 0o1777)
        for bad in ("4755", "2755", "6755", "7777", "04755", "1777", "17777", "0o755", "+x", "u+s",
                    "755\n", " 755", "7_55", "-755", "", "75", "0x1ed", "٧٥٥"):
            with self.subTest(mode=bad), self.assertRaises(ValueError):
                parse_mode(bad, "/mnt/cocalc")
        run = namespace["run"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "f").write_bytes(b"")
            os.chmod(root / "f", 0o644)
            for command, path in (("chmod", "f"), ("mkdir", "d")):
                with self.subTest(command=command), self.assertRaises(ValueError):
                    run([command, "--root", str(root), "--path", path, "--mode", "4755"], allowed_roots={str(root)})
            self.assertEqual(stat.S_IMODE((root / "f").stat().st_mode), 0o644)
            self.assertFalse((root / "d").exists())

    def test_generic_chown_allows_only_listed_ids(self) -> None:
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            subuid = Path(tmpdir) / "subuid"
            subgid = Path(tmpdir) / "subgid"
            subuid.write_text("other:100000:65536\ncocalc-host:231072:65536\n2000:300000:10\nbad\n", encoding="utf-8")
            subgid.write_text("cocalc-host:231072:65536\n", encoding="utf-8")
            entry = mock.Mock(pw_uid=2000, pw_gid=2000)
            with mock.patch.object(namespace["pwd"], "getpwnam", return_value=entry):
                owners = namespace["owner_policy"]("cocalc-host", (str(subuid), str(subgid)))
        parse_owner_id = namespace["parse_owner_id"]
        for uid in ("2000", "231072", "296607", "300009", "1073741824", "1073807359"):
            self.assertEqual(parse_owner_id(uid, "uid", owners["uid"]), int(uid))
        for uid in ("0", "1", "1999", "2001", "100000", "231071", "296608", "300010", "1073741823",
                    "1073807360", "4294967295", "-1", "2000 ", " 2000", "2000\n", "٢٠٠٠", ""):
            with self.subTest(uid=uid), self.assertRaises(ValueError):
                parse_owner_id(uid, "uid", owners["uid"])
        with self.assertRaises(ValueError):
            parse_owner_id("300000", "gid", owners["gid"])
        root_entry = mock.Mock(pw_uid=0, pw_gid=0)
        with mock.patch.object(namespace["pwd"], "getpwnam", return_value=root_entry):
            with self.assertRaises(ValueError):
                namespace["owner_policy"]("root")
        run = namespace["run"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "d").mkdir()
            for uid, gid in (("0", "0"), (str(os.getuid()), "0"), ("0", str(os.getgid()))):
                with self.subTest(uid=uid, gid=gid), self.assertRaises(ValueError):
                    run(
                        ["chown", "--root", str(root), "--path", "d", "--uid", uid, "--gid", gid],
                        allowed_roots={str(root)},
                        owners=self.own_owners(),
                    )

    def test_generic_verbs_never_reach_rustic_secrets(self) -> None:
        namespace = self.helper_namespace()
        run = namespace["run"]
        allowed = namespace["ALLOWED_ROOTS"]
        secrets = "/var/lib/cocalc/star/project-host/0/secrets/rustic"
        self.assertIn(secrets, allowed)
        generic = [
            ["chmod", "--path", "x.toml", "--mode", "600"],
            ["chown", "--path", "x.toml", "--uid", "1", "--gid", "1"],
            ["chattr-cow", "--path", "x"],
            ["mkdir", "--path", "x", "--mode", "0755"],
            ["rename", "--path", "x", "--dest", "y"],
            ["rm", "--path", "x"],
            ["rmdir", "--path", "x"],
            ["truncate", "--path", "x", "--length", "0"],
        ]
        for args in generic:
            with self.subTest(args=args), self.assertRaisesRegex(ValueError, "root is not allowed"):
                run([args[0], "--root", secrets, *args[1:]], owners=self.own_owners())
        with self.assertRaisesRegex(ValueError, "root is not allowed"):
            run(["copy-tree-reflink", "--root", "/mnt/cocalc", "--path", "project-1",
                 "--dest-root", secrets, "--dest", "x"])
        check = namespace["check_generic_path"]
        generic_roots = allowed - namespace["SECRET_ROOTS"]
        # The same secrets as seen from /mnt/cocalc, and from /var/lib/cocalc.
        for command, path in (
            ("chmod", "data/secrets"),
            ("chown", "data/secrets/rustic/project-1.toml"),
            ("truncate", "data/secrets/rustic/x"),
            ("mkdir", "data/secrets/rustic/x"),
            ("rm", "data"),
            ("rm", "."),
            ("rename", "data"),
            ("copy-tree-preserve", "."),
            ("copy-tree-reflink", "data"),
        ):
            with self.subTest(command=command, path=path), self.assertRaises(ValueError):
                check("/mnt/cocalc", path, command, generic_roots)
        for path in ("star/project-host/0/secrets/rustic/x.toml", "star", ".", "other.img"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                check("/var/lib/cocalc", path, "truncate", generic_roots)
        # Owning or opening up the image behind /mnt/cocalc is raw access.
        for command in ("chown", "chmod", "chattr-cow", "rename", "rm", "mkdir", "copy-tree-reflink"):
            with self.subTest(command=command), self.assertRaises(ValueError):
                check("/var/lib/cocalc", "cocalc.img", command, generic_roots)
        # The data filesystem's root itself stays root's (BEES, R1).
        for command in ("chown", "chmod", "chattr-cow", "truncate"):
            with self.subTest(command=command), self.assertRaisesRegex(ValueError, "itself"):
                check("/mnt/cocalc", ".", command, generic_roots)
        # Callers that stay allowed.
        check("/mnt/cocalc", "project-1", "chown", generic_roots)
        check("/mnt/cocalc", "data", "chmod", generic_roots)
        check("/mnt/cocalc", "data/secrets-other", "rm", generic_roots)
        check("/mnt/cocalc", "project-1", "rm", generic_roots)
        check("/var/lib/cocalc", "cocalc.img", "truncate", generic_roots)
        check("/var/lib/cocalc", "btrfs.img", "truncate", generic_roots)
        # Rustic verbs keep reading profiles from the secrets root.
        self.assertIn(secrets, allowed)

    def test_generic_chown_chmod_refuse_path_tricks(self) -> None:
        run = self.helper_run()
        with tempfile.TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            root = base / "root"
            outside = base / "outside"
            root.mkdir()
            outside.mkdir()
            target = outside / "target"
            target.write_bytes(b"")
            os.chmod(target, 0o600)
            (root / "link").symlink_to(target)
            (root / "dirlink").symlink_to(outside, target_is_directory=True)
            roots = {str(root)}
            owners = self.own_owners()
            ids = ["--uid", str(os.getuid()), "--gid", str(os.getgid())]
            for path in ("link", "dirlink/target", "../outside/target", "./link", "a//b", "/etc/passwd", ""):
                for args in (["chmod", "--mode", "644"], ["chown", *ids]):
                    with self.subTest(path=path, command=args[0]), self.assertRaises((OSError, ValueError)):
                        run([args[0], "--root", str(root), "--path", path, *args[1:]],
                            allowed_roots=roots, owners=owners)
            for bad_root in (str(outside), str(root) + "/", str(root) + "/.", str(base / "root" / ".." / "outside")):
                with self.subTest(root=bad_root), self.assertRaises(ValueError):
                    run(["chmod", "--root", bad_root, "--path", "target", "--mode", "644"],
                        allowed_roots=roots)
            # A second hard link would reach an inode from outside its subtree.
            os.link(target, root / "hardlink")
            for args in (["chmod", "--mode", "644"], ["chown", *ids]):
                with self.subTest(command=args[0]), self.assertRaisesRegex(ValueError, "hard link"):
                    run([args[0], "--root", str(root), "--path", "hardlink", *args[1:]],
                        allowed_roots=roots, owners=owners)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    def test_storage_wrapper_has_no_loop_device_verbs(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        self.assertNotIn("losetup", script)
        self.assertNotIn("\n  losetup)", script)
        # An unknown verb, such as losetup now, is denied.
        self.assertIn('deny "unsupported-command" "$cmd"', script)
        chown = script.split("\n  chown)\n", 1)[1].split("\n    ;;\n", 1)[0]
        self.assertNotIn("/dev/loop", chown)
        self.assertNotIn("/bin/chown", chown)
        self.assertIn('path_helper chown --root "$ALLOWED_PATH_ROOT"', chown)

        def function(name):
            return name + "() {" + script.split(name + "() {", 1)[1].split("\n}\n", 1)[0] + "\n}\n"

        harness = (
            function("lexical_absolute_path_is_safe")
            + function("set_allowed_path_parts")
            + 'for p in "$@"; do if set_allowed_path_parts "$p"; then echo "allow $p $ALLOWED_PATH_ROOT"; '
            + 'else echo "deny $p"; fi; done\n'
        )
        paths = ["/dev/loop0", "/dev/loop12", "/dev/sda", "/dev/loop-control", "/mnt/cocalc/x", "/var/lib/cocalc/cocalc.img"]
        out = subprocess.run(
            ["bash", "-c", harness, "_", *paths], check=True, capture_output=True, text=True
        ).stdout.splitlines()
        self.assertEqual(
            out,
            [
                "deny /dev/loop0",
                "deny /dev/loop12",
                "deny /dev/sda",
                "deny /dev/loop-control",
                "allow /mnt/cocalc/x /mnt/cocalc",
                "allow /var/lib/cocalc/cocalc.img /var/lib/cocalc",
            ],
        )
        # mknod keeps its own loop-device check.
        mknod = script.split("\n  mknod)\n", 1)[1].split("\n    ;;\n", 1)[0]
        self.assertIn("^/dev/loop[0-9]+$", mknod)

    # Every btrfs command line a caller sends (file-server/btrfs, project-host).
    BTRFS_CALLER_SHAPES = [
        ["subvolume", "create", "/mnt/cocalc/project-1"],
        ["subvolume", "snapshot", "-r", "/mnt/cocalc/project-1", "/mnt/cocalc/project-1/.snapshots/s"],
        ["subvolume", "snapshot", "/mnt/cocalc/a", "/mnt/cocalc/b"],
        ["subvolume", "delete", "/mnt/cocalc/project-1/.snapshots/s"],
        ["subvolume", "show", "/mnt/cocalc/project-1"],
        ["subvolume", "list", "/mnt/cocalc"],
        ["subvolume", "list", "-o", "/mnt/cocalc/project-1"],
        ["subvolume", "list", "-u", "/mnt/cocalc"],
        ["property", "get", "-ts", "/mnt/cocalc/s", "ro"],
        ["property", "set", "-ts", "/mnt/cocalc/s", "ro", "true"],
        ["property", "set", "-ts", "/mnt/cocalc/s", "ro", "false"],
        ["filesystem", "show", "/mnt/cocalc"],
        ["filesystem", "sync", "/mnt/cocalc"],
        ["filesystem", "usage", "-b", "/mnt/cocalc"],
        ["filesystem", "du", "-s", "/mnt/cocalc/project-1"],
        ["qgroup", "show", "-prc", "--raw", "/mnt/cocalc"],
        ["qgroup", "show", "-pcre", "/mnt/cocalc"],
        ["qgroup", "show", "--sync", "-reF", "/mnt/cocalc"],
        ["qgroup", "create", "1/7", "/mnt/cocalc"],
        ["qgroup", "destroy", "1/7", "/mnt/cocalc"],
        ["qgroup", "assign", "--no-rescan", "/mnt/cocalc/project-1", "1/7", "/mnt/cocalc"],
        ["qgroup", "limit", "10G", "1/7", "/mnt/cocalc"],
        ["qgroup", "limit", "1073741824", "/mnt/cocalc/v", "/mnt/cocalc"],
        ["qgroup", "limit", "none", "1/7", "/mnt/cocalc"],
        ["quota", "enable", "--simple", "/mnt/cocalc"],
        ["quota", "disable", "/mnt/cocalc"],
    ]

    def test_btrfs_allows_only_caller_shapes(self) -> None:
        parse_btrfs = self.helper_namespace()["parse_btrfs"]
        for args in self.BTRFS_CALLER_SHAPES:
            with self.subTest(args=args):
                parse_btrfs(args)
        for args in [
            ["device", "add", "/mnt/cocalc/x", "/mnt/cocalc"],
            ["device", "add", "-f", "/dev/sda", "/mnt/cocalc"],
            ["device", "remove", "1", "/mnt/cocalc"],
            ["replace", "start", "1", "/mnt/cocalc/x", "/mnt/cocalc"],
            ["rescue", "zero-log", "/mnt/cocalc/x"],
            ["check", "--repair", "/mnt/cocalc/x"],
            ["restore", "/mnt/cocalc/img", "/mnt/cocalc/out"],
            ["send", "-f", "/mnt/cocalc/out", "/mnt/cocalc/s"],
            ["receive", "-f", "/mnt/cocalc/in", "/mnt/cocalc"],
            ["balance", "start", "/mnt/cocalc"],
            ["scrub", "start", "/mnt/cocalc"],
            ["inspect-internal", "dump-tree", "/mnt/cocalc/x"],
            ["filesystem", "resize", "1G", "/mnt/cocalc"],
            ["filesystem", "defragment", "-r", "/mnt/cocalc"],
            ["filesystem", "label", "/mnt/cocalc", "x"],
            ["filesystem", "du", "/mnt/cocalc"],
            ["subvolume", "set-default", "5", "/mnt/cocalc"],
            ["subvolume", "delete", "-R", "/mnt/cocalc/x"],
            ["subvolume", "delete", "--commit-after", "/mnt/cocalc/x"],
            ["subvolume", "delete", "/mnt/cocalc/a", "/mnt/cocalc/b"],
            ["subvolume", "create", "-i", "1/7", "/mnt/cocalc/x"],
            ["subvolume", "snapshot", "-i", "1/7", "/mnt/cocalc/a", "/mnt/cocalc/b"],
            ["property", "set", "-ts", "/mnt/cocalc/s", "compression", "zstd"],
            ["property", "set", "/mnt/cocalc/s", "ro", "true"],
            ["property", "set", "-ts", "/mnt/cocalc/s", "ro", "true", "-f"],
            ["qgroup", "show", "-prc", "--raw", "--sync", "-x", "/mnt/cocalc"],
            ["qgroup", "limit", "-e", "1/7", "/mnt/cocalc"],
            ["qgroup", "limit", "10G;x", "1/7", "/mnt/cocalc"],
            ["quota", "enable", "/mnt/cocalc"],
            ["quota", "rescan", "/mnt/cocalc"],
            ["--version"],
            [],
        ]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                parse_btrfs(args)

    def btrfs_tree(self, root: Path) -> Path:
        """A fake btrfs-progs that records its arguments, resolving pinned
        /proc/self/fd paths to what they point at."""
        fake = root / "fake-btrfs"
        fake.write_text(
            "#!/bin/sh\n"
            'out="$FAKE_BTRFS_OUT"\n'
            ': > "$out"\n'
            'for a in "$@"; do case "$a" in /proc/self/fd/*) echo "fd:$(readlink "$a")" >> "$out" ;; '
            '*) echo "$a" >> "$out" ;; esac; done\n',
            encoding="utf-8",
        )
        fake.chmod(0o755)
        return fake

    def test_btrfs_pins_paths_without_symlinks(self) -> None:
        namespace = self.helper_namespace()
        namespace["require_btrfs"] = lambda _fd, _path: None
        run_btrfs = namespace["run_btrfs"]
        with tempfile.TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            root = base / "mnt"
            outside = base / "outside"
            (root / "project-1").mkdir(parents=True)
            outside.mkdir()
            (root / "link").symlink_to(outside, target_is_directory=True)
            (root / "project-1" / "sub").symlink_to(outside, target_is_directory=True)
            fake = self.btrfs_tree(base)
            out = base / "out"
            roots = (str(root),)
            with mock.patch.dict(os.environ, {"FAKE_BTRFS_OUT": str(out)}):
                code = run_btrfs(["qgroup", "assign", "--no-rescan", f"{root}/project-1", "1/7", str(root)],
                                 roots=roots, executable=str(fake))
                self.assertEqual(code, 0)
                self.assertEqual(
                    out.read_text().splitlines(),
                    ["qgroup", "assign", "--no-rescan", f"fd:{root}/project-1", "1/7", f"fd:{root}"],
                )
                code = run_btrfs(["filesystem", "usage", "-b", str(root)], roots=roots, executable=str(fake))
                self.assertEqual(out.read_text().splitlines(), ["filesystem", "usage", "-b", f"fd:{root}"])
                out.unlink()
                for path in (f"{root}/link", f"{root}/project-1/sub", f"{root}/project-1/sub/x", f"{root}/link/x"):
                    for args in (["subvolume", "show", path], ["filesystem", "du", "-s", path]):
                        with self.subTest(args=args), self.assertRaises(OSError):
                            run_btrfs(args, roots=roots, executable=str(fake))
                for path in (str(outside), "/etc", f"{root}/../outside", f"{root}/./project-1", "relative", f"{root}x"):
                    with self.subTest(path=path), self.assertRaises(ValueError):
                        run_btrfs(["subvolume", "show", path], roots=roots, executable=str(fake))
                self.assertFalse(out.exists())

    def test_btrfs_ioctls_use_the_pinned_parent(self) -> None:
        namespace = self.helper_namespace()
        namespace["require_btrfs"] = lambda _fd, _path: None
        namespace["require_subvolume"] = lambda info, path: (
            None if stat.S_ISDIR(info.st_mode) else namespace["fail"](f"Not a Btrfs subvolume: {path!r}")
        )
        run_btrfs = namespace["run_btrfs"]
        calls = []

        def ioctl(fd, request, arg):
            name = bytes(arg[56:] if request == namespace["BTRFS_IOC_SNAP_CREATE_V2"] else arg[8:]).split(b"\0")[0]
            calls.append((os.readlink(f"/proc/self/fd/{fd}"), request, name.decode()))
            return 0

        with tempfile.TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            root = base / "mnt"
            outside = base / "outside"
            (root / "p" / ".snapshots").mkdir(parents=True)
            (outside / "victim").mkdir(parents=True)
            (root / "plink").symlink_to(outside, target_is_directory=True)
            (root / "p" / ".snapshots" / "slink").symlink_to(outside / "victim", target_is_directory=True)
            roots = (str(root),)
            with mock.patch.object(namespace["fcntl"], "ioctl", side_effect=ioctl), \
                    mock.patch("sys.stdout", new_callable=io.StringIO):
                run_btrfs(["subvolume", "create", f"{root}/p/new"], roots=roots)
                run_btrfs(["subvolume", "snapshot", "-r", f"{root}/p", f"{root}/p/.snapshots/s1"], roots=roots)
                # An existing directory receives the snapshot under the source's name.
                run_btrfs(["subvolume", "snapshot", f"{root}/p", f"{root}/p/.snapshots"], roots=roots)
                (root / "p" / ".snapshots" / "old").mkdir()
                run_btrfs(["subvolume", "delete", f"{root}/p/.snapshots/old"], roots=roots)
                self.assertEqual(
                    calls,
                    [
                        (f"{root}/p", namespace["BTRFS_IOC_SUBVOL_CREATE"], "new"),
                        (f"{root}/p/.snapshots", namespace["BTRFS_IOC_SNAP_CREATE_V2"], "s1"),
                        (f"{root}/p/.snapshots", namespace["BTRFS_IOC_SNAP_CREATE_V2"], "p"),
                        (f"{root}/p/.snapshots", namespace["BTRFS_IOC_SNAP_DESTROY"], "old"),
                    ],
                )
                calls.clear()
                for args, error in [
                    (["subvolume", "create", f"{root}/plink/x"], OSError),
                    (["subvolume", "snapshot", f"{root}/plink", f"{root}/p/.snapshots/s2"], OSError),
                    (["subvolume", "snapshot", f"{root}/p", f"{root}/plink/s2"], OSError),
                    (["subvolume", "delete", f"{root}/plink/victim"], OSError),
                    # A symlink as the name itself is not a subvolume.
                    (["subvolume", "delete", f"{root}/p/.snapshots/slink"], ValueError),
                    (["subvolume", "snapshot", f"{root}/p", f"{root}/p/.snapshots/slink"], ValueError),
                    (["subvolume", "delete", str(root)], ValueError),
                    (["property", "set", "-ts", f"{root}/plink", "ro", "true"], OSError),
                ]:
                    with self.subTest(args=args), self.assertRaises(error):
                        run_btrfs(args, roots=roots)
                self.assertEqual(calls, [])
            self.assertTrue((outside / "victim").is_dir())

    def test_btrfs_requires_a_btrfs_subvolume(self) -> None:
        namespace = self.helper_namespace()
        require_subvolume = namespace["require_subvolume"]
        with tempfile.TemporaryDirectory() as tmpdir:
            plain = Path(tmpdir) / "plain"
            plain.mkdir()
            (Path(tmpdir) / "link").symlink_to(plain, target_is_directory=True)
            for path in (plain, Path(tmpdir) / "link"):
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Not a Btrfs subvolume"):
                    require_subvolume(os.lstat(path), str(path))
        fake_subvolume = os.stat_result((stat.S_IFDIR | 0o755, 256, 0, 1, 0, 0, 0, 0, 0, 0))
        require_subvolume(fake_subvolume, "/mnt/cocalc/x")
        # procfs is never btrfs (overlayfs, which passes btrfs ioctls through
        # to its upper layer, is refused the same way).
        fd = os.open("/proc", os.O_RDONLY | os.O_DIRECTORY)
        try:
            with self.assertRaisesRegex(ValueError, "Not a Btrfs filesystem"):
                namespace["require_btrfs"](fd, "/proc")
        finally:
            os.close(fd)

    @unittest.skipUnless(os.environ.get("COCALC_TEST_BTRFS_DIR"), "needs a btrfs directory")
    def test_btrfs_ioctls_on_real_btrfs(self) -> None:
        namespace = self.helper_namespace()
        run_btrfs = namespace["run_btrfs"]
        with tempfile.TemporaryDirectory(dir=os.environ["COCALC_TEST_BTRFS_DIR"]) as tmpdir:
            root = str(Path(tmpdir).resolve())
            roots = (root,)
            with mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                run_btrfs(["subvolume", "create", f"{root}/sv"], roots=roots)
                run_btrfs(["subvolume", "snapshot", "-r", f"{root}/sv", f"{root}/ro"], roots=roots)
                run_btrfs(["subvolume", "snapshot", f"{root}/sv", f"{root}/rw"], roots=roots)
                run_btrfs(["property", "get", "-ts", f"{root}/ro", "ro"], roots=roots)
                run_btrfs(["property", "get", "-ts", f"{root}/rw", "ro"], roots=roots)
                run_btrfs(["property", "set", "-ts", f"{root}/rw", "ro", "true"], roots=roots)
                run_btrfs(["property", "get", "-ts", f"{root}/rw", "ro"], roots=roots)
                run_btrfs(["property", "set", "-ts", f"{root}/rw", "ro", "false"], roots=roots)
                with self.assertRaises(FileExistsError):
                    run_btrfs(["subvolume", "create", f"{root}/sv"], roots=roots)
            self.assertEqual(
                [line for line in out.getvalue().splitlines() if line.startswith("ro=")],
                ["ro=true", "ro=false", "ro=true"],
            )
            self.assertEqual(Path(f"{root}/sv").stat().st_ino, 256)
            os.mkdir(f"{root}/plain")
            with self.assertRaisesRegex(ValueError, "Not a Btrfs subvolume"):
                run_btrfs(["subvolume", "delete", f"{root}/plain"], roots=roots)
            for name in ("ro", "rw", "sv"):
                subprocess.run(["btrfs", "property", "set", "-ts", f"{root}/{name}", "ro", "false"],
                               capture_output=True)
                subprocess.run(["btrfs", "subvolume", "delete", f"{root}/{name}"], capture_output=True)

    def test_mkfs_btrfs_refuses_a_concurrent_run(self) -> None:
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            with open(root / "cocalc.img", "wb") as f:
                f.truncate(1 << 20)
            held = os.open(root / "cocalc.img", os.O_RDWR)
            try:
                fcntl.flock(held, fcntl.LOCK_EX)
                with self.assertRaisesRegex(ValueError, "already running"):
                    namespace["run_mkfs_btrfs"](
                        ["mkfs-btrfs", "--root", str(root), "--path", "cocalc.img"],
                        image_root=str(root), owner_uid=os.getuid(), executable="/bin/false",
                    )
            finally:
                os.close(held)

    def test_mkfs_btrfs_only_on_a_new_image(self) -> None:
        namespace = self.helper_namespace()
        run_mkfs = namespace["run_mkfs_btrfs"]
        with tempfile.TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            root = base / "lib"
            root.mkdir()
            fake = self.btrfs_tree(base)
            out = base / "out"
            image = root / "cocalc.img"
            kwargs = {"image_root": str(root), "owner_uid": os.getuid(), "executable": str(fake)}
            args = ["mkfs-btrfs", "--root", str(root), "--path", "cocalc.img"]
            with open(image, "wb") as f:
                f.truncate(1 << 20)
            with mock.patch.dict(os.environ, {"FAKE_BTRFS_OUT": str(out)}):
                self.assertEqual(run_mkfs(args, **kwargs), 0)
                self.assertEqual(out.read_text().splitlines(), [f"fd:{image}"])
                out.unlink()
                refused = []
                # An image with data (an existing filesystem) is never formatted.
                image.write_bytes(b"x" * 8192)
                refused.append(("data", args))
                for label, argv in refused:
                    with self.subTest(label), self.assertRaises(ValueError):
                        run_mkfs(argv, **kwargs)
                image.unlink()
                outside = base / "victim"
                with open(outside, "wb") as f:
                    f.truncate(1 << 20)
                image.symlink_to(outside)
                with self.assertRaises(OSError):
                    run_mkfs(args, **kwargs)
                image.unlink()
                os.link(outside, image)
                with self.assertRaisesRegex(ValueError, "new, empty image"):
                    run_mkfs(args, **kwargs)
                image.unlink()
                image.mkdir()
                with self.assertRaises(OSError):
                    run_mkfs(args, **kwargs)
                image.rmdir()
                with open(image, "wb") as f:
                    f.truncate(1 << 20)
                with self.assertRaisesRegex(ValueError, "new, empty image"):
                    run_mkfs(args, **{**kwargs, "owner_uid": os.getuid() + 1})
                for argv in (
                    ["mkfs-btrfs", "--root", str(root), "--path", "other.img"],
                    ["mkfs-btrfs", "--root", str(base), "--path", "lib/cocalc.img"],
                    ["mkfs-btrfs", "--root", str(root), "--path", "cocalc.img", "--force", "x"],
                    ["mkfs-btrfs", "--root", str(root)],
                ):
                    with self.subTest(argv=argv), self.assertRaises(ValueError):
                        run_mkfs(argv, **kwargs)
                self.assertFalse(out.exists())
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        branch = script.split("\n  mkfs.btrfs)\n", 1)[1].split("\n    ;;\n", 1)[0]
        self.assertIn('[ "$#" -ne 1 ]', branch)
        self.assertIn("cocalc-runtime-storage-path-helper mkfs-btrfs", branch)
        self.assertNotIn("exec /usr/sbin/mkfs.btrfs", branch)

    def wrapper_function(self, script: str, name: str) -> str:
        return name + "() {" + script.split("\n" + name + "() {", 1)[1].split("\n}\n", 1)[0] + "\n}\n"

    def test_pin_exec_reenters_with_a_pinned_tree(self) -> None:
        namespace = self.helper_namespace()
        run_pin_exec = namespace["run_pin_exec"]
        with tempfile.TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            root = base / "mnt"
            (root / "tree").mkdir(parents=True)
            (base / "outside").mkdir()
            (root / "link").symlink_to(base / "outside", target_is_directory=True)
            out = base / "out"
            fake = base / "fake-wrapper"
            fake.write_text(
                "#!/bin/sh\n"
                f'echo "$1 $(readlink "$2") sudo=${{SUDO_UID:-none}}" > {out}\n',
                encoding="utf-8",
            )
            fake.chmod(0o755)
            with mock.patch.dict(os.environ, {"SUDO_UID": "2000", "SUDO_USER": "cocalc-host"}):
                for verb in ("du-bytes", "rootfs-manifest", "tar-sha256-tree"):
                    args = ["pin-exec", "--root", str(root), "--path", "tree", "--verb", verb]
                    self.assertEqual(run_pin_exec(args, allowed_roots={str(root)}, wrapper=str(fake)), 0)
                    self.assertEqual(out.read_text().split(), [f"_{verb}-pinned", f"{root}/tree", "sudo=none"])
                out.unlink()
                for path, verb, error in [
                    ("link", "du-bytes", OSError),
                    ("link/x", "rootfs-manifest", OSError),
                    ("../outside", "du-bytes", ValueError),
                    ("tree", "chown", ValueError),
                    ("tree", "_du-bytes-pinned", ValueError),
                ]:
                    with self.subTest(path=path, verb=verb), self.assertRaises(error):
                        run_pin_exec(["pin-exec", "--root", str(root), "--path", path, "--verb", verb],
                                     allowed_roots={str(root)}, wrapper=str(fake))
                with self.assertRaises(ValueError):
                    run_pin_exec(["pin-exec", "--root", str(base), "--path", "outside", "--verb", "du-bytes"],
                                 allowed_roots={str(root)}, wrapper=str(fake))
                self.assertFalse(out.exists())

    def test_pinned_verbs_refuse_sudo_and_unpinned_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        harness = (
            'deny() { echo "DENY $1"; exit 2; }\ncmd=_du-bytes-pinned\n'
            + self.wrapper_function(script, "enter_pinned_tree")
            + 'enter_pinned_tree "$1"; echo "OK $(pwd -P)"\n'
        )

        def enter(path, env=None, fd_dir=None):
            fds = ()
            if fd_dir is not None:
                fd = os.open(fd_dir, os.O_PATH | os.O_DIRECTORY)
                fds = (fd,)
                path = path.format(fd=fd)
            try:
                clean = {k: v for k, v in os.environ.items() if not k.startswith("SUDO_")}
                return subprocess.run(
                    ["bash", "-c", harness, "_", path], capture_output=True, text=True,
                    env={**clean, **(env or {})}, pass_fds=fds,
                ).stdout.strip()
            finally:
                for fd in fds:
                    os.close(fd)

        with tempfile.TemporaryDirectory() as tmpdir:
            real = str(Path(tmpdir).resolve())
            self.assertEqual(enter("/proc/self/fd/{fd}", fd_dir=tmpdir), f"OK {real}")
            self.assertEqual(enter("/proc/self/fd/{fd}", {"SUDO_UID": "2000"}, fd_dir=tmpdir), "DENY pinned-verb-not-allowed")
            self.assertEqual(enter("/proc/self/fd/{fd}", {"SUDO_COMMAND": "x"}, fd_dir=tmpdir), "DENY pinned-verb-not-allowed")
            for path in ("/proc/self/fd/0", "/proc/self/fd/2", tmpdir, "/proc/self/fd/3/..", "/proc/1/fd/3", "/proc/self/fd/99"):
                with self.subTest(path=path):
                    self.assertTrue(enter(path).startswith("DENY pinned-path-invalid"), enter(path))
        for verb in ("du-bytes", "rootfs-manifest", "tar-sha256-tree"):
            branch = script.split(f"\n  {verb}|_{verb}-pinned)\n", 1)[1].split("\n    ;;\n", 1)[0]
            with self.subTest(verb=verb):
                self.assertIn(f'if [ "$cmd" = "{verb}" ]; then\n      pin_tree_and_reenter "$1"', branch)
                self.assertLess(branch.index("pin_tree_and_reenter"), branch.index('enter_pinned_tree "$1"'))
                self.assertNotIn("check_args", branch)
        self.assertIn("exec /usr/bin/du -sb .", script)

    def test_bees_verbs_take_only_the_data_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        bees = script.split("\n  bees)\n", 1)[1].split('    require_bees_mountpoint "$mountpoint"', 1)[0]
        harness = 'deny() { echo "DENY $1"; exit 2; }\n' + bees + 'echo "OK $mountpoint"\n'

        def check(*args):
            return subprocess.run(["bash", "-c", harness, "_", *args], capture_output=True, text=True).stdout.strip()

        self.assertEqual(check("-v", "6", "/mnt/cocalc"), "OK /mnt/cocalc")
        self.assertEqual(check("-v", "6", "-c", "4", "/mnt/cocalc"), "OK /mnt/cocalc")
        for args in (
            ["/mnt/cocalc"],
            ["-v", "6"],
            ["-v", "x", "/mnt/cocalc"],
            ["-v", "6", "-c", "0", "/mnt/cocalc"],
            ["-v", "6", "--strip-paths", "/mnt/cocalc"],
            ["-v", "6", "-c", "4", "-x", "1", "/mnt/cocalc"],
            ["-v", "6", "-c", "4", "/mnt/cocalc", "/etc"],
        ):
            with self.subTest(args=args):
                self.assertEqual(check(*args), "DENY bees-args-invalid")
        functions = (
            self.wrapper_function(script, "root_only_directory")
            + self.wrapper_function(script, "require_bees_mountpoint")
            + self.wrapper_function(script, "require_bees_home")
        )
        # As root would see it: owner 0 and a given mode.
        fake_stat = 'stat() { case "$2" in %u) echo 0 ;; %a) echo "$FAKE_MODE" ;; esac; }\n'
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / ".beeshome").mkdir()
            for mode, expected in (("755", "OK"), ("700", "OK"), ("775", "DENY"), ("757", "DENY"), ("1777", "DENY")):
                with self.subTest(mode=mode):
                    out = subprocess.run(
                        ["bash", "-c", 'deny() { echo "DENY $1"; exit 2; }\n' + fake_stat + functions
                         + 'require_bees_home "$1"; echo OK', "_", tmpdir],
                        capture_output=True, text=True, env={**os.environ, "FAKE_MODE": mode},
                    ).stdout.strip()
                    self.assertTrue(out.startswith(expected), out)
        harness = 'deny() { echo "DENY $1"; exit 2; }\n' + functions + '"$1" "$2"; echo OK\n'

        def require(name, path):
            return subprocess.run(["bash", "-c", harness, "_", name, path], capture_output=True, text=True).stdout.strip()

        for path in ("/mnt/cocalc/x", "/mnt/cocalc/", "/tmp", "/mnt/cocalc-scratch"):
            with self.subTest(path=path):
                self.assertEqual(require("require_bees_mountpoint", path), "DENY bees-mountpoint-not-allowed")
        with tempfile.TemporaryDirectory() as tmpdir:
            # Not root-owned (the tests do not run as root), or a symlink.
            (Path(tmpdir) / ".beeshome").mkdir()
            self.assertEqual(require("require_bees_home", tmpdir), "DENY bees-home-invalid")
            other = Path(tmpdir) / "other"
            (other).mkdir()
            (other / ".beeshome").symlink_to("/", target_is_directory=True)
            self.assertEqual(require("require_bees_home", str(other)), "DENY bees-home-invalid")
        self.assertEqual(require("require_bees_home", "/"), "DENY bees-home-invalid")
        for verb in ("reconcile-bees", "bees-status", "bees-gate", "bees"):
            branch = script.split(f"\n  {verb})\n", 1)[1].split("\n    ;;\n", 1)[0]
            with self.subTest(verb=verb):
                self.assertIn('require_bees_mountpoint "$mountpoint"', branch)
                self.assertNotIn("check_args", branch)
                self.assertNotIn("/mnt/cocalc/*", branch)

    def test_wrapper_check_args_only_for_lexical_uses(self) -> None:
        # After 010, check_args no longer guards a root tool that opens the
        # path: what is left are lexical uses (sandbox roots, df's statfs).
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        users = []
        branch = None
        for line in script.splitlines():
            if re.match(r"^  [a-z_|.-]+\)$", line):
                branch = line.strip()
            if branch and re.search(r"\bcheck_(qgroup_)?args \"", line):
                users.append(branch)
        self.assertEqual(sorted(set(users)), ["df)", "sandbox-rm)", "sandbox-rmdir)"])

    def test_image_truncate_only_creates(self) -> None:
        namespace = self.helper_namespace()
        run = namespace["run"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            namespace["CREATE_ONLY_ROOTS"] = {str(root)}
            namespace["GENERIC_ONLY_PATHS"] = {str(root): ({"cocalc.img"}, {"truncate"})}
            args = ["truncate", "--root", str(root), "--path", "cocalc.img", "--length"]
            run([*args, "4096"], allowed_roots={str(root)})
            self.assertEqual((root / "cocalc.img").stat().st_size, 4096)
            # An existing (possibly mounted) image can't be shrunk or regrown.
            with self.assertRaises(FileExistsError):
                run([*args, "0"], allowed_roots={str(root)})
            self.assertEqual((root / "cocalc.img").stat().st_size, 4096)
            for command in (["chmod", "--mode", "666"], ["chown", "--uid", str(os.getuid()), "--gid", str(os.getgid())]):
                with self.subTest(command=command[0]), self.assertRaises(ValueError):
                    run([command[0], "--root", str(root), "--path", "cocalc.img", *command[1:]],
                        allowed_roots={str(root)}, owners=self.own_owners())

    def test_path_helper_install_names_the_runtime_user(self) -> None:
        self.assertIn('RUNTIME_USER = "__RUNTIME_USER__"', bootstrap.RUNTIME_STORAGE_PATH_HELPER)
        source = inspect.getsource(bootstrap)
        self.assertRegex(
            source,
            r'storage_path_helper = RUNTIME_STORAGE_PATH_HELPER\.replace\([^)]*\)\.replace\("__RUNTIME_USER__", cfg\.ssh_user\)',
        )

    def test_rustic_no_cache_is_restricted_to_project_restore(self) -> None:
        parse_rustic = self.helper_namespace()["parse_rustic"]
        common = [
            "--root", "/mnt/cocalc",
            "--path", "project-1",
            "--profile-root", "/mnt/cocalc/data/secrets/rustic",
            "--profile-path", "project-1.toml",
        ]
        command, restore = parse_rustic(
            ["rustic-project-restore", *common, "--snapshot", "backup-id:data", "--no-cache"]
        )
        self.assertEqual(command, "rustic-project-restore")
        self.assertTrue(restore["no-cache"])
        with self.assertRaises(ValueError):
            parse_rustic(["rustic-project-backup", *common, "--host", "project-1", "--no-cache"])

    def fake_confined(self, calls):
        """Stand-in for run_confined: records each call and does its work on
        the bound directories (/src -> /dest, /staging -> /home)."""

        def confined(argv, binds, **kwargs):
            calls.append((argv, [(target, writable) for _fd, target, writable in binds], kwargs))
            paths = {target: os.readlink(f"/proc/self/fd/{fd}") for fd, target, _w in binds}
            if argv[0].endswith(("rsync", "/cp")):
                source = paths.get("/src") or paths["/staging"]
                dest = paths.get("/dest") or paths["/home"]
                shutil.copytree(source, dest, symlinks=True, dirs_exist_ok=True)
            else:
                Path(paths["/staging"], "restored").write_text("restored\n", encoding="utf-8")
            return 0

        return confined

    def real_rsync_confined(self, calls, staged, stamp):
        """Like fake_confined, but the merge runs the REAL rsync with the
        helper's argv on the bound directories (/staging/ and /home/ mapped to
        them), so rsync's own skip rules are what the test sees.  The restore
        step writes `staged` into staging with mtime `stamp`.  --super is
        dropped when not root: without it rsync does not try the chowns a
        test user cannot do; it does not change which files are transferred."""

        def confined(argv, binds, **kwargs):
            calls.append((argv, [(target, writable) for _fd, target, writable in binds], kwargs))
            paths = {target: os.readlink(f"/proc/self/fd/{fd}") for fd, target, _w in binds}
            if argv[0].endswith("rsync"):
                mapped = []
                for arg in argv:
                    if arg == "/staging/":
                        arg = paths["/staging"] + "/"
                    elif arg == "/home/":
                        arg = paths["/home"] + "/"
                    if arg == "--super" and os.geteuid() != 0:
                        continue
                    mapped.append(arg)
                result = subprocess.run(mapped, capture_output=True, text=True, check=False)
                if result.returncode != 0 and "not supported" in result.stderr:
                    self.skipTest(f"rsync -A/-X not supported here: {result.stderr.strip()[:200]}")
                return result.returncode
            for name, data in staged.items():
                target = Path(paths["/staging"], name)
                target.write_bytes(data)
                os.utime(target, (stamp, stamp))
            return 0

        return confined

    def test_restore_merge_compares_content_not_size_and_mtime(self) -> None:
        """Finding 015 on the confined restore path (port of #86 onto the
        release line): the staging -> home merge uses --checksum.  An existing
        file with the snapshot's size and mtime but other bytes is
        OVERWRITTEN; an identical file is left in place (same inode), which
        --ignore-times would not do."""
        if not os.path.exists("/usr/bin/rsync"):
            self.skipTest("needs /usr/bin/rsync")
        namespace = self.helper_namespace()
        restore = namespace["restore_project_confined"]
        stamp = 1_700_000_000
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            (home / "changed").write_bytes(b"old-bytes")
            (home / "same").write_bytes(b"same-bytes")
            for name in ("changed", "same"):
                os.utime(home / name, (stamp, stamp))
            same_inode = (home / "same").stat().st_ino
            profile = root / "profile.toml"
            profile.write_text("", encoding="utf-8")
            # Same size and mtime as the existing files; only "changed" has other bytes.
            staged = {"changed": b"new-bytes", "same": b"same-bytes"}
            self.assertEqual(len(staged["changed"]), len(b"old-bytes"))
            calls = []
            rootfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            destfd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
            profile_fd = os.open(profile, os.O_RDONLY)
            try:
                restore(
                    rootfd, destfd, profile_fd, ["/usr/bin/rustic", "restore"], False,
                    os.getuid(), os.getgid(), None,
                    confined=self.real_rsync_confined(calls, staged, stamp),
                )
            finally:
                for fd in (rootfd, destfd, profile_fd):
                    os.close(fd)
            merge = calls[-1][0]
            self.assertIn("--checksum", merge)
            self.assertNotIn("--ignore-times", merge)
            self.assertEqual((home / "changed").read_bytes(), b"new-bytes")
            self.assertEqual((home / "same").read_bytes(), b"same-bytes")
            self.assertEqual((home / "same").stat().st_ino, same_inode)
            self.assertEqual(list((root / ".cocalc-confined-restore").iterdir()), [])

    def test_confined_jail_has_no_host_proc_and_minimal_etc(self) -> None:
        namespace = self.helper_namespace()
        plan = namespace["confined_mount_plan"](
            "/run/cocalc-confined/jail-x",
            [(5, "/staging", True), (6, "/home", True), (7, "/profile.toml", False)],
            [],
            path_exists=lambda path: path != "/libx32",
            is_link=lambda path: path in ("/bin", "/sbin", "/lib", "/lib64"),
            read_link=lambda path: "usr" + path,
            real_path=lambda path: "/run/systemd/resolve/stub-resolv.conf" if path.endswith("resolv.conf") else path,
        )
        jail = "/run/cocalc-confined/jail-x"
        sources = [source for kind, source, _t, _f, _d in plan if kind == "bind"]
        targets = [target[len(jail):] for _k, _s, target, _f, _d in plan]
        # Nothing from the host's /proc but the pinned fds themselves, and
        # no /etc/cocalc, /run, /var or /mnt.
        self.assertFalse([s for s in sources if s.startswith("/proc/") and not s.startswith("/proc/self/fd/")])
        # /proc is the jail's own procfs instance, never the host's.
        proc = [entry for entry in plan if entry[2] == jail + "/proc"]
        self.assertEqual(proc, [("mkdir", None, jail + "/proc", 0, None),
                                ("proc", "proc", jail + "/proc", 2 | 4 | 8, "hidepid=invisible,subset=pid")])
        for source in sources:
            self.assertFalse(source.startswith(("/etc/cocalc", "/var", "/mnt", "/home")), source)
        self.assertEqual(
            [s for s in sources if s.startswith("/run")], ["/run/systemd/resolve/stub-resolv.conf"]
        )
        etc = sorted({t for t in targets if t.startswith("/etc/")})
        self.assertEqual(
            etc,
            sorted(["/etc/" + name for name in namespace["CONFINED_ETC_FILES"]] + ["/etc/ssl"]),
        )
        self.assertEqual(sorted({t for t in targets if t.startswith("/dev/")}), ["/dev/null", "/dev/urandom", "/dev/zero"])
        flags = {target[len(jail):]: f for kind, _s, target, f, _d in plan if kind in ("bind", "tree")}
        # The pinned work dirs are attached from their fds (detached clones
        # taken before unshare), never bound by path.
        trees = {target[len(jail):]: source for kind, source, target, _f, _d in plan if kind == "tree"}
        self.assertEqual(trees, {"/staging": 5, "/home": 6, "/profile.toml": 7})
        MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC = 1, 2, 4, 8
        for target in ("/staging", "/home"):
            self.assertEqual(flags[target], MS_NOSUID | MS_NODEV | MS_NOEXEC)
        self.assertEqual(flags["/profile.toml"], MS_NOSUID | MS_NODEV | MS_NOEXEC | MS_RDONLY)
        self.assertEqual(flags["/usr"], MS_RDONLY | MS_NOSUID | MS_NODEV)
        # usr-merged links are recreated, not bound.
        self.assertIn(("symlink", "usr/bin", jail + "/bin", 0, None), plan)
        self.assertEqual(plan[0][0], "tmpfs")

    @unittest.skipUnless(
        os.geteuid() == 0 and os.environ.get("COCALC_TEST_CONFINED") == "1",
        "needs real root and COCALC_TEST_CONFINED=1 (builds a real jail)",
    )
    def test_confined_exec_builds_a_real_jail(self) -> None:
        # Real unshare, open_tree/move_mount, chroot and user namespace: the
        # mocked tests above cannot catch kernel-level failures.
        namespace = self.helper_namespace()
        run_exec = namespace["run_confined_exec"]
        uid = gid = int(os.environ.get("COCALC_TEST_CONFINED_UID", "2000"))
        id_maps = (uid, gid, f"{uid} {uid} 1\n", f"{gid} {gid} 1\n")
        with tempfile.TemporaryDirectory(dir=os.environ.get("COCALC_TEST_CONFINED_DIR")) as tmpdir:
            base = Path(tmpdir)
            os.chmod(base, 0o711)
            run_dir = base / "run"
            src = base / "src"
            src.mkdir()
            (src / "a").write_text("a\n", encoding="utf-8")
            os.symlink("/etc/passwd", src / "link")
            victim = base / "victim"
            victim.write_text("original\n", encoding="utf-8")
            victim.chmod(0o600)
            profile = base / "profile.toml"
            profile.write_text("[repository]\n", encoding="utf-8")
            os.chown(profile, 0, gid)
            profile.chmod(0o640)
            for path in (src, src / "a"):
                os.chown(path, uid, gid)
            os.lchown(src / "link", uid, gid)

            def fresh(name):
                path = base / name
                path.mkdir()
                os.chown(path, uid, gid)
                return path

            def spec(argv, binds):
                return json.dumps({"argv": argv, "binds": binds, "setfcap": False, "tolerate_skips": False})

            def run(argv, binds, on_child=None):
                # In a forked child, as the helper runs it: unshare(NEWPID)
                # changes where every later fork of the caller goes.
                child = os.fork()
                if child == 0:
                    code = 70
                    try:
                        signal.signal(signal.SIGTERM, namespace["raise_on_signal"])
                        code = run_exec(["_confined-exec", spec(argv, binds)], run_dir=str(run_dir), id_maps=id_maps)
                    finally:
                        os._exit(code if 0 <= code < 256 else 71)
                if on_child is not None:
                    on_child(child)
                _pid, status = os.waitpid(child, 0)
                return os.waitstatus_to_exitcode(status)

            srcfd = os.open(src, os.O_PATH | os.O_DIRECTORY)
            proffd = os.open(profile, os.O_RDONLY)
            try:
                # 1. rsync: a rw dir, a ro dir and the ro profile file.
                dest = fresh("dest")
                os.symlink(str(victim), dest / "a")  # a host path: must not be followed
                os.lchown(dest / "a", uid, gid)
                destfd = os.open(dest, os.O_PATH | os.O_DIRECTORY)
                code = run(["/usr/bin/rsync", "-a", "--", "/src/", "/dest/"],
                           [[srcfd, "/src", False], [destfd, "/dest", True], [proffd, "/profile.toml", False]])
                os.close(destfd)
                self.assertEqual(code, 0)
                self.assertEqual((dest / "a").read_text(encoding="utf-8"), "a\n")
                self.assertEqual(os.readlink(dest / "link"), "/etc/passwd")
                self.assertEqual(victim.read_text(encoding="utf-8"), "original\n")
                # 2. cp -a --reflink=auto --remove-destination.
                dest2 = fresh("dest2")
                destfd = os.open(dest2, os.O_PATH | os.O_DIRECTORY)
                code = run(["/usr/bin/cp", "-a", "--reflink=auto", "--remove-destination", "--", "/src/.", "/dest/"],
                           [[srcfd, "/src", False], [destfd, "/dest", True]])
                os.close(destfd)
                self.assertEqual(code, 0)
                self.assertEqual((dest2 / "a").read_text(encoding="utf-8"), "a\n")
                # 3. A read-only bind refuses writes.
                destfd = os.open(dest2, os.O_PATH | os.O_DIRECTORY)
                code = run(["/usr/bin/rsync", "-a", "--", "/dest/", "/src/sub/"],
                           [[srcfd, "/src", False], [destfd, "/dest", True]])
                os.close(destfd)
                self.assertNotEqual(code, 0)
                self.assertFalse((src / "sub").exists())
                # 3b. The host tree is detached (pivot_root): no /proc, no /mnt,
                # no old root left in the namespace.
                # (/proc is the jail's own procfs now; 3c checks it.)
                for host_path in ("/mnt/", "/run/", "/.old/", "/etc/cocalc/"):
                    destfd = os.open(dest2, os.O_PATH | os.O_DIRECTORY)
                    code = run(["/usr/bin/rsync", "-a", "--", host_path, "/dest/host/"],
                               [[srcfd, "/src", False], [destfd, "/dest", True]])
                    os.close(destfd)
                    with self.subTest(host_path=host_path):
                        self.assertNotEqual(code, 0)
                        # rsync may create the destination before it finds
                        # the source missing; nothing may arrive in it.
                        host = dest2 / "host"
                        self.assertTrue(not host.exists() or list(host.iterdir()) == [])
                        if host.exists():
                            host.rmdir()
                # 3c. The jail's own procfs: /proc/1/root is the jail, no host
                # pid or /proc/sys; Rustic (it needs /proc/self/exe) runs.
                destfd = os.open(dest2, os.O_PATH | os.O_DIRECTORY)
                code = run(["/usr/bin/rsync", "-a", "--", "/proc/1/root/src/a", "/dest/via-proc"],
                           [[srcfd, "/src", False], [destfd, "/dest", True]])
                self.assertEqual(code, 0)
                self.assertEqual((dest2 / "via-proc").read_text(encoding="utf-8"), "a\n")
                for host_path in (f"/proc/{os.getpid()}/cmdline", "/proc/sys/kernel/osrelease", "/proc/kcore"):
                    code = run(["/usr/bin/rsync", "-a", "--", host_path, "/dest/leak"],
                               [[srcfd, "/src", False], [destfd, "/dest", True]])
                    with self.subTest(host_path=host_path):
                        self.assertNotEqual(code, 0)
                        self.assertFalse((dest2 / "leak").exists())
                os.close(destfd)
                rustic = namespace["RUSTIC_CANDIDATES"][0]
                if os.path.exists(rustic):
                    self.assertEqual(run([rustic, "--version"], [[srcfd, "/src", False]]), 0)
                # 3d. A stopped helper kills the jail: its PID 1 ignores SIGTERM,
                # and the helper's cleanup sends SIGKILL.
                os.mkfifo(src / "block")
                os.chown(src / "block", uid, gid)
                dest4 = fresh("dest4")
                destfd = os.open(dest4, os.O_PATH | os.O_DIRECTORY)
                jailed = {}

                def stop_helper(helper_pid):
                    for _ in range(100):
                        for entry in os.listdir("/proc"):
                            if entry.isdigit():
                                try:
                                    if b"/src/block" in Path(f"/proc/{entry}/cmdline").read_bytes():
                                        jailed["pid"] = int(entry)
                                except OSError:
                                    pass
                        if jailed:
                            break
                        time.sleep(0.05)
                    os.kill(helper_pid, signal.SIGTERM)

                code = run(["/usr/bin/cp", "--copy-contents", "--", "/src/block", "/dest/out"],
                           [[srcfd, "/src", False], [destfd, "/dest", True]], on_child=stop_helper)
                os.close(destfd)
                self.assertNotEqual(code, 0)
                self.assertIn("pid", jailed)
                for _ in range(50):
                    if not os.path.exists(f"/proc/{jailed['pid']}"):
                        break
                    time.sleep(0.1)
                self.assertFalse(os.path.exists(f"/proc/{jailed['pid']}"))
                (src / "block").unlink()
                # 4. While the confined program runs: no host fds, the runtime
                # uid, only the 5 capabilities, no_new_privs.
                os.mkfifo(src / "fifo")
                os.chown(src / "fifo", uid, gid)
                dest3 = fresh("dest3")
                destfd = os.open(dest3, os.O_PATH | os.O_DIRECTORY)
                result = {}
                runner = threading.Thread(target=lambda: result.setdefault("code", run(
                    ["/usr/bin/cp", "--copy-contents", "--", "/src/fifo", "/dest/out"],
                    [[srcfd, "/src", False], [destfd, "/dest", True]])))
                runner.start()
                pid = None
                for _ in range(100):
                    for entry in os.listdir("/proc"):
                        if entry.isdigit():
                            try:
                                if b"/src/fifo" in Path(f"/proc/{entry}/cmdline").read_bytes():
                                    pid = int(entry)
                            except OSError:
                                pass
                    if pid:
                        break
                    time.sleep(0.05)
                self.assertIsNotNone(pid)
                status = Path(f"/proc/{pid}/status").read_text()
                fields = dict(line.split(":", 1) for line in status.splitlines() if ":" in line)
                self.assertEqual(fields["Uid"].split()[0], str(uid))
                self.assertEqual(int(fields["CapEff"].strip(), 16), 0x1F)
                self.assertEqual(int(fields["CapBnd"].strip(), 16), 0x1F)
                self.assertEqual(fields["NoNewPrivs"].strip(), "1")
                self.assertEqual(sorted(int(fd) for fd in os.listdir(f"/proc/{pid}/fd")), [0, 1, 2])
                # The old root is detached: a host-only sentinel is not
                # reachable through the child's root, nor is /.old.
                sentinel = base / "host-sentinel"
                sentinel.write_text("host\n", encoding="utf-8")
                self.assertFalse(os.path.lexists(f"/proc/{pid}/root{sentinel}"))
                self.assertFalse(os.path.lexists(f"/proc/{pid}/root/.old"))
                self.assertFalse(os.path.lexists(f"/proc/{pid}/root/mnt"))
                self.assertTrue(os.path.isdir(f"/proc/{pid}/root/src"))
                with open(src / "fifo", "w") as writer:
                    writer.write("through the fifo\n")
                runner.join(30)
                os.close(destfd)
                self.assertEqual(result.get("code"), 0)
                self.assertEqual((dest3 / "out").read_text(encoding="utf-8"), "through the fifo\n")
                self.assertEqual(os.listdir(run_dir), [])
            finally:
                os.close(srcfd)
                os.close(proffd)

    def test_root_owned_image_links_go_to_the_container_root(self) -> None:
        namespace = self.helper_namespace()
        own_root_links = namespace["own_root_links"]
        with tempfile.TemporaryDirectory() as tmpdir:
            tree = Path(tmpdir) / "tree"
            (tree / "etc").mkdir(parents=True)
            (tree / "var").mkdir()
            os.symlink("/proc/mounts", tree / "etc" / "mtab")
            os.symlink("/run", tree / "var" / "run")
            outside = Path(tmpdir) / "outside"
            outside.mkdir()
            os.symlink("x", outside / "run")
            chowns = []
            real_stat = os.stat

            def fake_stat(path, *args, **kwargs):
                # Pretend the links are root's (a test user cannot make that).
                info = real_stat(path, *args, **kwargs)
                if not kwargs.get("follow_symlinks", True) and stat.S_ISLNK(info.st_mode):
                    values = list(info)
                    values[4] = values[5] = 0
                    return os.stat_result(values)
                return info

            def fake_chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
                chowns.append((os.readlink(f"/proc/self/fd/{dir_fd}"), path, uid, gid, follow_symlinks))

            fd = os.open(tree, os.O_PATH | os.O_DIRECTORY)
            try:
                with mock.patch.object(namespace["os"], "stat", side_effect=fake_stat), \
                        mock.patch.object(namespace["os"], "chown", side_effect=fake_chown):
                    self.assertEqual(own_root_links(fd, (231072, 231072)), 2)
                    self.assertEqual(
                        sorted(chowns),
                        [(f"{tree}/etc", "mtab", 231072, 231072, False), (f"{tree}/var", "run", 231072, 231072, False)],
                    )
                    # A symlinked parent is never followed; a non-link is left alone.
                    chowns.clear()
                    os.unlink(tree / "etc" / "mtab")
                    (tree / "etc" / "mtab").write_text("x")
                    (tree / "var" / "run").unlink()
                    (tree / "var").rmdir()
                    os.symlink(outside, tree / "var")
                    self.assertEqual(own_root_links(fd, (231072, 231072)), 0)
                    self.assertEqual(chowns, [])
            finally:
                os.close(fd)

    def test_one_pinned_fd_may_be_bound_twice(self) -> None:
        namespace = self.helper_namespace()
        plan = namespace["confined_mount_plan"]("/jail", [(5, "/src", False), (5, "/dest", True)], [])
        calls = []

        class FakeLibc:
            def syscall(self, number, *args):
                calls.append(number)
                return 100 + len(calls) if number == namespace["SYS_OPEN_TREE"] else 0

        namespace["LIBC"] = FakeLibc()
        trees = namespace["clone_pinned_trees"](plan)
        tree_entries = [i for i, entry in enumerate(plan) if entry[0] == "tree"]
        self.assertEqual(sorted(trees), tree_entries)
        self.assertEqual(len(set(trees.values())), 2)

    def test_file_capabilities_parse_strictly_and_convert_exactly(self) -> None:
        namespace = self.helper_namespace()
        parse = namespace["parse_file_capability"]
        v3 = namespace["v3_file_capability"]
        v2 = struct.pack("<IIIII", 0x02000001, 0x1000, 0x2, 0x1, 0x4)
        self.assertEqual(parse(v2), (0x02000000, 1, (0x1000, 0x2, 0x1, 0x4), None))
        converted = v3(1, (0x1000, 0x2, 0x1, 0x4), 231072)
        self.assertEqual(converted, struct.pack("<IIIIII", 0x03000001, 0x1000, 0x2, 0x1, 0x4, 231072))
        self.assertEqual(parse(converted), (0x03000000, 1, (0x1000, 0x2, 0x1, 0x4), 231072))
        v1 = struct.pack("<III", 0x01000000, 0x80, 0)
        self.assertEqual(parse(v1), (0x01000000, 0, (0x80, 0, 0, 0), None))
        for bad in (b"", b"\x01\x02", v2[:-1], v2 + b"\0", struct.pack("<IIIII", 0x02000003, 1, 0, 0, 0),
                    struct.pack("<IIIII", 0x04000000, 1, 0, 0, 0), converted[:-4]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(bad)

    def test_image_caps_walk_converts_keeps_and_strips(self) -> None:
        namespace = self.helper_namespace()
        walk = namespace["image_caps_walk"]
        v2 = struct.pack("<IIIII", 0x02000001, 1 << 12, 0, 0, 0)
        mine = struct.pack("<IIIIII", 0x03000001, 1 << 13, 0, 0, 0, 231072)
        other = struct.pack("<IIIIII", 0x03000001, 1 << 13, 0, 0, 0, 2000)
        with tempfile.TemporaryDirectory() as tmpdir:
            top = Path(tmpdir) / "image"
            (top / "usr" / "bin").mkdir(parents=True)
            names = {"v2": v2, "mine": mine, "other": other, "plain": None, "foreign": "EOVERFLOW"}
            for name in names:
                (top / "usr" / "bin" / name).write_text(name)
            os.symlink("v2", top / "usr" / "bin" / "link")
            os.mkfifo(top / "usr" / "bin" / "fifo")
            xattrs = {}
            for name, value in names.items():
                xattrs[(top / "usr" / "bin" / name).stat().st_ino] = value
            writes = []

            def ino(fd):
                return os.fstat(fd).st_ino

            def getxattr(fd, attr, *args, **kwargs):
                self.assertEqual(attr, "security.capability")
                value = xattrs.get(ino(fd))
                if value is None:
                    raise OSError(errno.ENODATA, "no data")
                if value == "EOVERFLOW":
                    raise OSError(errno.EOVERFLOW, "overflow")
                return value

            def setxattr(fd, attr, value, *args, **kwargs):
                writes.append(("set", Path(os.readlink(f"/proc/self/fd/{fd}")).name, value))

            def removexattr(fd, attr, *args, **kwargs):
                writes.append(("remove", Path(os.readlink(f"/proc/self/fd/{fd}")).name, None))

            with mock.patch.object(namespace["os"], "getxattr", side_effect=getxattr), \
                    mock.patch.object(namespace["os"], "setxattr", side_effect=setxattr), \
                    mock.patch.object(namespace["os"], "removexattr", side_effect=removexattr):
                counts = walk(str(top), 231072)
            self.assertEqual(counts, {"converted": 1, "kept": 1, "stripped": 2})
            self.assertEqual(
                sorted(writes),
                [("remove", "foreign", None), ("remove", "other", None),
                 ("set", "v2", struct.pack("<IIIIII", 0x03000001, 1 << 12, 0, 0, 0, 231072))],
            )
            # A malformed value or any other error fails the walk.
            xattrs[(top / "usr" / "bin" / "plain").stat().st_ino] = b"\x02\x00"
            with mock.patch.object(namespace["os"], "getxattr", side_effect=getxattr), \
                    mock.patch.object(namespace["os"], "setxattr"), mock.patch.object(namespace["os"], "removexattr"):
                with self.assertRaises(ValueError):
                    walk(str(top), 231072)
            # Traversal errors are raised, not skipped.
            (top / "locked").mkdir()
            (top / "locked").chmod(0)
            try:
                if os.geteuid() != 0:
                    with mock.patch.object(namespace["os"], "getxattr", side_effect=OSError(errno.ENODATA, "x")):
                        with self.assertRaises(PermissionError):
                            walk(str(top), 231072)
            finally:
                (top / "locked").chmod(0o755)

    @unittest.skipUnless(os.environ.get("COCALC_TEST_BTRFS_DIR"), "needs a btrfs directory")
    def test_image_identity_names_subvolumes_by_uuid(self) -> None:
        namespace = self.helper_namespace()
        identity = namespace["image_identity"]
        with tempfile.TemporaryDirectory(dir=os.environ["COCALC_TEST_BTRFS_DIR"]) as tmpdir:
            root = str(Path(tmpdir).resolve())
            with mock.patch("sys.stdout", new_callable=io.StringIO):
                for name in ("a", "b"):
                    namespace["run_btrfs"](["subvolume", "create", f"{root}/{name}"], roots=(root,))
            os.mkdir(f"{root}/plain")
            fds = {name: os.open(f"{root}/{name}", os.O_PATH | os.O_DIRECTORY) for name in ("a", "b", "plain")}
            try:
                a, b, plain = (identity(fds[name]) for name in ("a", "b", "plain"))
                # Subvolume roots all have inode 256 and reusable st_dev
                # values: they are told apart by UUID.
                self.assertTrue(a.startswith("subvol:") and b.startswith("subvol:"))
                self.assertNotEqual(a.split(":")[1], b.split(":")[1])
                self.assertTrue(plain.startswith("inode:"))
                self.assertEqual(identity(fds["a"]), a)  # stable
            finally:
                for fd in fds.values():
                    os.close(fd)

    @unittest.skipUnless(
        os.geteuid() == 0 and os.environ.get("COCALC_TEST_CONFINED") == "1",
        "needs real root and COCALC_TEST_CONFINED=1 (runs the walker confined)",
    )
    def test_image_caps_walker_in_a_real_jail(self) -> None:
        namespace = self.helper_namespace()
        uid = int(os.environ.get("COCALC_TEST_CONFINED_UID", "2000"))
        container = int(os.environ.get("COCALC_TEST_CONTAINER_ROOT", "231072"))
        id_maps = (uid, uid, f"{uid} {uid} 1\n{container} {container} 65536\n", f"{uid} {uid} 1\n{container} {container} 65536\n")
        with tempfile.TemporaryDirectory(dir=os.environ.get("COCALC_TEST_CONFINED_DIR")) as tmpdir:
            image = Path(tmpdir) / "image"
            (image / "usr" / "bin").mkdir(parents=True)
            for path in (image, image / "usr", image / "usr" / "bin"):
                os.chown(path, container, container)
            v2 = struct.pack("<IIIII", 0x02000001, 1 << 12, 0, 0, 0)  # cap_net_admin=ep, host-global
            foreign = struct.pack("<IIIIII", 0x03000001, 1 << 13, 0, 0, 0, container + 1000)
            for name, value in (("helper", v2), ("foreign", foreign), ("plain", None)):
                path = image / "usr" / "bin" / name
                shutil.copy("/bin/true", path)
                os.chown(path, container, container)
                if value is not None:
                    os.setxattr(path, "security.capability", value)
            fd = os.open(image, os.O_PATH | os.O_DIRECTORY)
            spec = json.dumps({
                "argv": ["/usr/local/libexec/cocalc-runtime-storage-path-helper", "_image-caps-walk", "--rootid", str(container)],
                "binds": [[fd, "/dest", True]], "setfcap": True, "tolerate_skips": False,
            })
            child = os.fork()  # unshare(NEWPID) changes later forks of the caller
            if child == 0:
                code = 70
                try:
                    code = namespace["run_confined_exec"](["_confined-exec", spec], run_dir=f"{tmpdir}/run", id_maps=id_maps)
                finally:
                    os._exit(code if 0 <= code < 256 else 71)
            os.close(fd)
            _pid, status = os.waitpid(child, 0)
            code = os.waitstatus_to_exitcode(status)
            self.assertEqual(code, 0)
            converted = os.getxattr(image / "usr" / "bin" / "helper", "security.capability")
            self.assertEqual(converted, struct.pack("<IIIIII", 0x03000001, 1 << 12, 0, 0, 0, container))
            with self.assertRaises(OSError):
                os.getxattr(image / "usr" / "bin" / "foreign", "security.capability")

    @unittest.skipUnless(
        os.geteuid() == 0 and os.environ.get("COCALC_TEST_CONFINED") == "1",
        "needs real root and COCALC_TEST_CONFINED=1 (runs the walker and copies confined)",
    )
    def test_unmapped_owners_in_a_real_jail(self) -> None:
        # Host 0 is not mapped in the jail: the walk and the confined copies
        # must fail closed on it, never skip it, and pass once the repair has
        # given the known host-root apt dirs to the container root.
        namespace = self.helper_namespace()
        uid = int(os.environ.get("COCALC_TEST_CONFINED_UID", "2000"))
        container = int(os.environ.get("COCALC_TEST_CONTAINER_ROOT", "231072"))
        id_map = f"{uid} {uid} 1\n{container} {container} 65536\n"
        id_maps = (uid, uid, id_map, id_map)
        v2 = struct.pack("<IIIII", 0x02000001, 1 << 12, 0, 0, 0)  # cap_net_admin=ep, host-global
        converted = struct.pack("<IIIIII", 0x03000001, 1 << 12, 0, 0, 0, container)
        walker = ["/usr/local/libexec/cocalc-runtime-storage-path-helper", "_image-caps-walk", "--rootid", str(container)]
        with tempfile.TemporaryDirectory(dir=os.environ.get("COCALC_TEST_CONFINED_DIR")) as tmpdir:
            base = Path(tmpdir)
            os.chmod(base, 0o711)

            def run(argv, binds, setfcap=True):
                spec = json.dumps({"argv": argv, "binds": binds, "setfcap": setfcap, "tolerate_skips": False})
                child = os.fork()
                if child == 0:
                    code = 70
                    try:
                        code = namespace["run_confined_exec"](["_confined-exec", spec], run_dir=f"{tmpdir}/run", id_maps=id_maps)
                    finally:
                        os._exit(code if 0 <= code < 256 else 71)
                _pid, status = os.waitpid(child, 0)
                return os.waitstatus_to_exitcode(status)

            def image(name):
                root = base / name
                (root / "usr" / "bin").mkdir(parents=True)
                for path in (root, root / "usr", root / "usr" / "bin"):
                    os.chown(path, container, container)
                return root

            def capped(path, owner):
                shutil.copy("/bin/true", path)
                os.chown(path, owner, owner)
                os.setxattr(path, "security.capability", v2)

            def walk(root):
                fd = os.open(root, os.O_PATH | os.O_DIRECTORY)
                try:
                    return run(walker, [[fd, "/dest", True]])
                finally:
                    os.close(fd)

            def copy(root, argv):
                dest = base / f"dest-{len(os.listdir(base))}"
                dest.mkdir()
                os.chown(dest, uid, uid)
                srcfd = os.open(root, os.O_PATH | os.O_DIRECTORY)
                destfd = os.open(dest, os.O_PATH | os.O_DIRECTORY)
                try:
                    return run([*argv, "--", "/src/" if "rsync" in argv[0] else "/src/.", "/dest/"],
                               [[srcfd, "/src", False], [destfd, "/dest", True]])
                finally:
                    os.close(srcfd)
                    os.close(destfd)

            # 1. A 0700 dir in the container range is read and converted.
            sealed = image("sealed")
            (sealed / "usr" / "lib" / "private").mkdir(parents=True)
            os.chown(sealed / "usr" / "lib", container, container)
            os.chown(sealed / "usr" / "lib" / "private", container, container)
            os.chmod(sealed / "usr" / "lib" / "private", 0o700)
            capped(sealed / "usr" / "lib" / "private" / "helper", container)
            self.assertEqual(walk(sealed), 0)
            self.assertEqual(os.getxattr(sealed / "usr" / "lib" / "private" / "helper", "security.capability"), converted)

            # 2. The #205 shape: apt's partial dirs left 0:0 0700 by an old normalize.
            apt = image("apt")
            lists = apt / "var" / "lib" / "apt" / "lists"
            lists.mkdir(parents=True)
            for path in (apt / "var", apt / "var" / "lib", apt / "var" / "lib" / "apt", lists):
                os.chown(path, container, container)
            (lists / "partial").mkdir()
            os.chown(lists / "partial", 0, 0)
            os.chmod(lists / "partial", 0o700)
            capped(apt / "usr" / "bin" / "helper", container)
            self.assertNotEqual(walk(apt), 0)
            for argv in (namespace["CONFINED_RSYNC"], namespace["CONFINED_CP"]):
                with self.subTest(copy=argv[0], repaired=False):
                    self.assertNotEqual(copy(apt, argv), 0)
            fd = os.open(apt, os.O_PATH | os.O_DIRECTORY)
            try:
                self.assertEqual(namespace["repair_host_root_apt_dirs"](fd, owner=(container, container)), ["var/lib/apt/lists/partial"])
            finally:
                os.close(fd)
            info = os.stat(lists / "partial")
            self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (container, container, 0o700))
            self.assertEqual(walk(apt), 0)
            self.assertEqual(os.getxattr(apt / "usr" / "bin" / "helper", "security.capability"), converted)
            for argv in (namespace["CONFINED_RSYNC"], namespace["CONFINED_CP"]):
                with self.subTest(copy=argv[0], repaired=True):
                    self.assertEqual(copy(apt, argv), 0)

            # 3. A READABLE host-root file with a host-global cap: getxattr may
            # work, but the cap cannot be rewritten on an unmapped inode, so the
            # walk fails (the image stays unstamped) and the repair leaves it.
            readable = image("readable")
            capped(readable / "usr" / "bin" / "rootcap", 0)
            os.chmod(readable / "usr" / "bin" / "rootcap", 0o755)
            self.assertNotEqual(walk(readable), 0)
            self.assertEqual(os.getxattr(readable / "usr" / "bin" / "rootcap", "security.capability"), v2)
            fd = os.open(readable, os.O_PATH | os.O_DIRECTORY)
            try:
                self.assertEqual(namespace["repair_host_root_apt_dirs"](fd, owner=(container, container)), [])
            finally:
                os.close(fd)
            self.assertEqual(os.stat(readable / "usr" / "bin" / "rootcap").st_uid, 0)

    def test_image_caps_state_is_validated_and_written_atomically(self) -> None:
        namespace = self.helper_namespace()
        read, write = namespace["read_image_caps_state"], namespace["write_image_caps_state"]
        with tempfile.TemporaryDirectory() as tmpdir:
            path = str(Path(tmpdir) / "image-caps.json")
            self.assertEqual(read(path), {})
            write({"subvol:ab:7": 1}, path)
            self.assertEqual(read(path), {"subvol:ab:7": 1})
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
            self.assertEqual(sorted(os.listdir(tmpdir)), ["image-caps.json"])
            os.chmod(path, 0o644)
            self.assertEqual(read(path), {})  # not private: ignored, images re-walked
            os.chmod(path, 0o600)
            for bad in (b"not json", b'{"images": []}', b'{"images": {"k": "1"}}', b"{}"):
                Path(path).write_bytes(bad)
                os.chmod(path, 0o600)
                with self.subTest(bad=bad):
                    self.assertEqual(read(path), {})
            os.unlink(path)
            os.symlink("/etc/passwd", path)
            self.assertEqual(read(path), {})  # never followed

    def test_image_caps_preflight_stamps_only_after_a_good_walk(self) -> None:
        namespace = self.helper_namespace()
        preflight = namespace["image_caps_preflight"]
        # pre-walk, post-walk, then the second call, then a new unstamped image.
        identities = iter(["inode:1:2:3", "inode:1:2:4", "inode:1:2:4", "inode:9:9:9"])
        namespace["image_identity"] = lambda _fd: next(identities)
        namespace["subvolume_readonly"] = lambda _fd: False
        namespace["repair_host_root_apt_dirs"] = lambda _fd: []
        with tempfile.TemporaryDirectory() as tmpdir:
            state = str(Path(tmpdir) / "image-caps.json")
            calls = []

            def confined(argv, binds, **kwargs):
                calls.append((argv, [(t, w) for _fd, t, w in binds], kwargs))
                return 0

            self.assertEqual(preflight(3, deadline=0, state_path=state, confined=confined, rootid=231072), "walked")
            self.assertEqual(calls, [(["/usr/local/libexec/cocalc-runtime-storage-path-helper", "_image-caps-walk",
                                       "--rootid", "231072"], [("/dest", True)], {"deadline": 0, "setfcap": True})])
            # Stamped with the identity read after the walk.
            self.assertEqual(namespace["read_image_caps_state"](state), {"inode:1:2:4": 1})
            self.assertEqual(preflight(3, deadline=0, state_path=state, confined=confined, rootid=231072), "stamped")
            self.assertEqual(len(calls), 1)
            # A failed walk stamps nothing.
            with self.assertRaises(subprocess.CalledProcessError):
                preflight(3, deadline=0, state_path=state, confined=lambda *_a, **_k: 2, rootid=231072)
            self.assertEqual(namespace["read_image_caps_state"](state), {"inode:1:2:4": 1})
        # At the bound the oldest entries go; a new image is still stamped.
        with tempfile.TemporaryDirectory() as tmpdir:
            state = str(Path(tmpdir) / "image-caps.json")
            namespace["write_image_caps_state"]({f"inode:0:{i}:0": 1 for i in range(5)}, state)
            namespace["IMAGE_CAPS_STATE_MAX_IMAGES"] = 5
            namespace["image_identity"] = lambda _fd: "inode:9:9:9"
            self.assertEqual(preflight(3, deadline=0, state_path=state, confined=lambda *_a, **_k: 0, rootid=231072), "walked")
            images = namespace["read_image_caps_state"](state)
            self.assertEqual(len(images), 5)
            self.assertIn("inode:9:9:9", images)
            self.assertNotIn("inode:0:0:0", images)

    @contextmanager
    def host_root_view(self, namespace, root: Path, owned_by_root):
        """fstat reports 0:0 for the paths in owned_by_root (a test user
        cannot create host-root files); fchown is recorded, not done."""
        real_fstat = os.fstat
        chowns = []

        def fstat(fd):
            info = real_fstat(fd)
            try:
                path = os.readlink(f"/proc/self/fd/{fd}")
            except OSError:
                return info
            if path in {str(root / rel) for rel in owned_by_root}:
                values = list(info)
                values[4] = values[5] = 0
                return os.stat_result(values)
            return info

        def fchown(fd, uid, gid):
            chowns.append((os.path.relpath(os.readlink(f"/proc/self/fd/{fd}"), root), uid, gid))

        with mock.patch.object(namespace["os"], "fstat", side_effect=fstat), \
                mock.patch.object(namespace["os"], "fchown", side_effect=fchown):
            yield chowns

    def test_host_root_apt_dirs_are_repaired_exactly(self) -> None:
        namespace = self.helper_namespace()
        repair = namespace["repair_host_root_apt_dirs"]
        allowlist = list(namespace["HOST_ROOT_APT_REPAIRS"])
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "image"
            for rel in allowlist:
                (root / rel).mkdir(parents=True, exist_ok=True)
            (root / "var" / "cache" / "apt" / "archives" / "lock").write_text("")
            everything = [*allowlist, "var/lib/apt", "var/cache/apt", "var/cache/apt/archives/lock"]
            fd = os.open(root, os.O_PATH | os.O_DIRECTORY)
            try:
                with self.host_root_view(namespace, root, everything) as chowns:
                    self.assertEqual(repair(fd, owner=(231072, 231072)), allowlist)
                # Only the allowlisted dirs; their parents and contents stay for the walk.
                self.assertEqual(chowns, [(rel, 231072, 231072) for rel in allowlist])
                # Exactly 0:0 only: a dir already in the container range is left alone.
                with self.host_root_view(namespace, root, []) as chowns:
                    self.assertEqual(repair(fd, owner=(231072, 231072)), [])
                self.assertEqual(chowns, [])
                with self.host_root_view(namespace, root, allowlist):
                    with self.assertRaises(ValueError):
                        repair(fd, owner=(0, 231072))
            finally:
                os.close(fd)

    def test_host_root_apt_repair_never_follows_links(self) -> None:
        namespace = self.helper_namespace()
        repair = namespace["repair_host_root_apt_dirs"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "image"
            outside = Path(tmpdir) / "outside"
            (outside / "partial").mkdir(parents=True)
            (root / "var" / "lib" / "apt").mkdir(parents=True)
            (root / "var" / "lib" / "apt" / "lists").symlink_to(str(outside))
            (root / "var" / "cache" / "apt").mkdir(parents=True)
            (root / "var" / "cache" / "apt" / "archives").write_text("not a dir")
            fd = os.open(root, os.O_PATH | os.O_DIRECTORY)
            try:
                # Even with the link targets reported 0:0, nothing is followed.
                view = [str(outside), str(outside / "partial")]
                with self.host_root_view(namespace, root, view) as chowns:
                    self.assertEqual(repair(fd, owner=(231072, 231072)), [])
                self.assertEqual(chowns, [])
            finally:
                os.close(fd)

    def test_image_caps_preflight_repairs_inside_the_writable_window(self) -> None:
        namespace = self.helper_namespace()
        preflight = namespace["image_caps_preflight"]
        events = []
        namespace["image_identity"] = lambda _fd: "inode:1:2:3"
        namespace["subvolume_readonly"] = lambda _fd: True
        namespace["set_subvolume_readonly"] = lambda _fd, readonly: events.append(("readonly", readonly))

        def repair(_fd):
            events.append(("repair",))
            return ["var/lib/apt/lists/partial"]

        namespace["repair_host_root_apt_dirs"] = repair

        def confined(*_args, **_kwargs):
            events.append(("walk",))
            return 0

        with tempfile.TemporaryDirectory() as tmpdir:
            state = str(Path(tmpdir) / "image-caps.json")
            outcome = preflight(3, deadline=0, state_path=state, confined=confined, rootid=231072)
            self.assertEqual(outcome, "walked; repaired host-root apt dirs: var/lib/apt/lists/partial")
            self.assertEqual(events, [("readonly", False), ("repair",), ("walk",), ("readonly", True)])
            # A walk that fails after a repair still stamps nothing.
            events.clear()
            namespace["image_identity"] = lambda _fd: "inode:9:9:9"
            with self.assertRaises(subprocess.CalledProcessError):
                preflight(3, deadline=0, state_path=state, confined=lambda *_a, **_k: 2, rootid=231072)
            self.assertEqual(events[-1], ("readonly", True))
            self.assertEqual(namespace["read_image_caps_state"](state), {"inode:1:2:3": 1})

    def test_image_caps_walker_is_the_only_confined_helper_entry(self) -> None:
        namespace = self.helper_namespace()
        parse = namespace["parse_confined_spec"]
        helper = "/usr/local/libexec/cocalc-runtime-storage-path-helper"

        def spec(argv):
            return json.dumps({"argv": argv, "binds": [[5, "/dest", True]], "setfcap": True, "tolerate_skips": False})

        self.assertEqual(parse(spec([helper, "_image-caps-walk", "--rootid", "231072"]))[0][1], "_image-caps-walk")
        for argv in ([helper], [helper, "rm", "--root", "/mnt/cocalc"], [helper, "_image-caps-walk", "--rootid", "0"],
                     [helper, "_image-caps-walk", "--rootid", "1", "/etc"], [helper, "_image-caps-walk", "/etc", "1"]):
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                parse(spec(argv))
        entry = namespace["run_image_caps_walk_entry"]
        for argv in (["_image-caps-walk"], ["_image-caps-walk", "--rootid", "x"], ["_image-caps-walk", "--root", "/etc"]):
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                entry(argv)
        if os.geteuid() != 0:
            self.assertEqual(namespace["main"](["rm", "--root", "/mnt/cocalc", "--path", "x"]), 1)

    def test_migrate_image_caps_covers_each_image_and_reports_failures(self) -> None:
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            cache = root / "data" / "cache" / "images"
            for name in ("a", "b", ".a.json"):
                (cache / name).mkdir(parents=True) if not name.endswith(".json") else (cache / name).write_text("{}")
            os.symlink(root, cache / "link")
            seen = []

            def preflight(fd, **_kwargs):
                name = Path(os.readlink(f"/proc/self/fd/{fd}")).name
                seen.append(name)
                if name == "b":
                    raise subprocess.CalledProcessError(2, ["walk"])
                return "walked"

            (cache / ".partial").mkdir()  # dot-directories are walked too
            with mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                code = namespace["run_migrate_image_caps"](["migrate-image-caps"], cache_root=str(root), preflight=preflight)
            self.assertEqual(code, 1)
            self.assertEqual(seen, [".partial", "a", "b"])
            self.assertIn('"image": "b"', out.getvalue())
            # An image that cannot be examined or opened fails the run; one
            # that vanished mid-pass is reported, not counted.
            seen.clear()
            real_stat, real_openat2 = namespace["os"].stat, namespace["openat2"]

            def broken_stat(name, *args, **kwargs):
                if name == "a":
                    raise PermissionError(errno.EACCES, "denied")
                if name == ".partial":
                    raise FileNotFoundError(errno.ENOENT, "gone")
                return real_stat(name, *args, **kwargs)

            def broken_openat2(dirfd, name, *args, **kwargs):
                if name == "b":
                    raise OSError(errno.EIO, "I/O error")
                return real_openat2(dirfd, name, *args, **kwargs)

            namespace["openat2"] = broken_openat2
            with mock.patch.object(namespace["os"], "stat", side_effect=broken_stat), \
                    mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                code = namespace["run_migrate_image_caps"](["migrate-image-caps"], cache_root=str(root),
                                                           preflight=lambda fd, **_k: "walked")
            namespace["openat2"] = real_openat2
            reports = {r["image"]: r["image_caps"] for r in map(json.loads, out.getvalue().splitlines())}
            self.assertEqual(code, 1)
            self.assertTrue(reports["a"].startswith("failed:"))
            self.assertTrue(reports["b"].startswith("failed:"))
            self.assertEqual(reports[".partial"], "vanished")
            self.assertTrue(reports["link"].startswith("failed:"))
        # In isolation: a pass where an image vanished, or that met a
        # symlinked entry, must be rerun (exit 1), not reported clean.
        for setup in ("vanish", "symlink"):
            with tempfile.TemporaryDirectory() as tmpdir, self.subTest(setup=setup):
                root = Path(tmpdir)
                cache = root / "data" / "cache" / "images"
                cache.mkdir(parents=True)
                (cache / ".ok.json").write_text("{}")
                if setup == "vanish":
                    (cache / "gone").mkdir()
                    real_stat = namespace["os"].stat

                    def vanishing(name, *args, **kwargs):
                        if name == "gone":
                            raise FileNotFoundError(errno.ENOENT, "gone")
                        return real_stat(name, *args, **kwargs)

                    patch = mock.patch.object(namespace["os"], "stat", side_effect=vanishing)
                else:
                    (cache / "elsewhere").symlink_to(root, target_is_directory=True)
                    patch = contextlib.nullcontext()
                with patch, mock.patch("sys.stdout", new_callable=io.StringIO):
                    code = namespace["run_migrate_image_caps"](["migrate-image-caps"], cache_root=str(root),
                                                               preflight=lambda fd, **_k: "walked")
                self.assertEqual(code, 1)

    def test_image_caps_preflight_only_takes_image_cache_roots(self) -> None:
        namespace = self.helper_namespace()
        run = namespace["run_image_caps_preflight"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "data" / "cache" / "images" / "ubuntu").mkdir(parents=True)
            (root / "project-1").mkdir()
            (root / "data" / "cache" / "images" / "home").symlink_to(root / "project-1", target_is_directory=True)
            seen = []

            def preflight(fd, **_kwargs):
                seen.append(os.readlink(f"/proc/self/fd/{fd}"))
                return "walked"

            with mock.patch("sys.stdout", new_callable=io.StringIO):
                self.assertEqual(run(["image-caps-preflight", "--root", str(root), "--path", "data/cache/images/ubuntu"],
                                     cache_root=str(root), preflight=preflight), 0)
            self.assertEqual(seen, [str(root / "data" / "cache" / "images" / "ubuntu")])
            for root_arg, path, error in [
                (str(root), "project-1", ValueError),  # a project home: refused
                (str(root), "data/cache/images", ValueError),
                (str(root), "data/cache/images/ubuntu/usr", ValueError),
                (str(root), "data/cache/images/..", ValueError),
                (str(root), "data/cache/imagesX/ubuntu", ValueError),
                ("/var/lib/cocalc", "data/cache/images/ubuntu", ValueError),
                (str(root), "data/cache/images/home", OSError),  # symlinked entry never followed
            ]:
                with self.subTest(path=path), self.assertRaises(error):
                    run(["image-caps-preflight", "--root", root_arg, "--path", path],
                        cache_root=str(root), preflight=preflight)
            self.assertEqual(len(seen), 1)
        with tempfile.TemporaryDirectory() as tmpdir:
            script = bootstrap_storage_wrapper_for(make_cfg(tmpdir))
        branch = script.split("\n  image-caps-preflight)\n", 1)[1].split("\n    ;;\n", 1)[0]
        self.assertIn("image-caps-preflight-not-an-image", branch)

    def test_confined_spec_is_strict(self) -> None:
        namespace = self.helper_namespace()
        parse = namespace["parse_confined_spec"]
        ok = {"argv": ["/usr/bin/rsync", "-a"], "binds": [[5, "/src", False], [6, "/dest", True]],
              "setfcap": True, "tolerate_skips": False}
        argv, binds, setfcap, tolerate = parse(json.dumps(ok))
        self.assertEqual((argv[0], binds, setfcap, tolerate), ("/usr/bin/rsync", [(5, "/src", False), (6, "/dest", True)], True, False))
        self.assertEqual(parse(json.dumps({**ok, "argv": ["/usr/local/libexec/cocalc-rustic", "restore"]}))[0][0],
                         "/usr/local/libexec/cocalc-rustic")
        self.assertEqual(parse(json.dumps({**ok, "argv": ["/usr/bin/cp", "-a"]}))[0][0], "/usr/bin/cp")
        rustic_cache = {**ok, "argv": ["/usr/local/libexec/cocalc-rustic", "restore"], "binds": [[5, "/cache", True]]}
        self.assertEqual(parse(json.dumps(rustic_cache))[1], [(5, "/cache", True)])
        for bad in (
            {**ok, "binds": [[5, "/cache", True]]},
            {**ok, "argv": ["/usr/bin/cp", "-a"], "binds": [[5, "/cache", True]]},
            {**ok, "argv": ["/bin/sh", "-c", "id"]},
            {**ok, "argv": ["/bin/cp", "-a"]},
            {**ok, "argv": []},
            {**ok, "binds": [[2, "/src", False]]},
            {**ok, "binds": [[5, "/etc", False]]},
            {**ok, "binds": [[5, "/src", False], [6, "/src", True]]},
            {**ok, "binds": [[5, "/profile.toml", True]]},
            {**ok, "binds": [[5, "/src", "yes"]]},
            {**ok, "setfcap": 1},
            {**ok, "extra": 1},
        ):
            with self.subTest(bad=bad), self.assertRaises((ValueError, TypeError)):
                parse(json.dumps(bad))

    def test_confined_id_maps_are_identity_without_root(self) -> None:
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            subuid = Path(tmpdir) / "subuid"
            subgid = Path(tmpdir) / "subgid"
            subuid.write_text("cocalc-host:231072:65536\ncocalc-host:327680:4128768\nother:100000:65536\n", encoding="utf-8")
            subgid.write_text("cocalc-host:231072:65536\n", encoding="utf-8")
            entry = mock.Mock(pw_uid=2000, pw_gid=2000)
            with mock.patch.object(namespace["pwd"], "getpwnam", return_value=entry):
                uid, gid, uid_map, gid_map = namespace["confined_id_maps"]("cocalc-host", (str(subuid), str(subgid)))
                self.assertEqual((uid, gid), (2000, 2000))
                self.assertEqual(uid_map, "2000 2000 1\n231072 231072 65536\n327680 327680 4128768\n")
                self.assertEqual(gid_map, "2000 2000 1\n231072 231072 65536\n")
                subuid.write_text("cocalc-host:231072:65536\ncocalc-host:231100:10\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "overlapping"):
                    namespace["confined_id_maps"]("cocalc-host", (str(subuid), str(subgid)))
                subuid.write_text("cocalc-host:0:65536\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "invalid id extent"):
                    namespace["confined_id_maps"]("cocalc-host", (str(subuid), str(subgid)))

    def test_confined_skips_are_tolerated_only_when_deliberate(self) -> None:
        classify = self.helper_namespace()["classify_confined_errors"]
        # Verbatim rsync 3.2.7 lines from the staging2 probe (finding 011).
        skips = [
            'rsync: [generator] chown "/home/fifo" failed: Invalid argument (22)\n',
            'rsync: [generator] mknod "/home/nulldev" failed: Operation not permitted (1)\n',
            'rsync: [sender] send_files failed to open "/staging/root-0600": Permission denied (13)\n',
            'rsync: [receiver] rsync_xal_set: lsetxattr("/home/.cap-container.t3EnCO","security.capability") failed: Operation not permitted (1)\n',
            'rsync: [receiver] rsync_xal_set: lsetxattr("/home/.cap-container.8E0Vqb","security.capability") failed: Invalid argument (22)\n',
            'rsync: [receiver] chown "/home/.suid-root.7z6Zfz" failed: Invalid argument (22)\n',
            "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1356) [sender=3.2.7]\n",
        ]
        self.assertEqual(classify(skips), (True, 6))
        self.assertEqual(classify(["sending incremental file list\n", *skips]), (True, 6))
        for other in (
            'rsync: [receiver] write failed on "/home/big": No space left on device (28)\n',
            'rsync: [receiver] rename "/home/.x.abc" -> "x": Permission denied (13)\n',
            'rsync: [receiver] chown "/home/x" failed: Operation not permitted (1)\n',
            'rsync: [receiver] rsync_xal_set: lsetxattr("/home/x","user.foo") failed: Operation not permitted (1)\n',
            'rsync: [receiver] rsync_xal_set: lsetxattr("/home/x","trusted.overlay.opaque") failed: Operation not permitted (1)\n',
        ):
            with self.subTest(other=other):
                self.assertFalse(classify([*skips[:2], other, skips[-1]])[0])
        # Nothing to tolerate, or no terminal partial-transfer line: not clean.
        self.assertEqual(classify([]), (False, 0))
        self.assertFalse(classify(skips[:-1])[0])
        self.assertFalse(classify([skips[-1]])[0])
        # Every line counts, however many come first (no prefix cap).
        many = [skips[0]] * 20000
        late = 'rsync: [receiver] write failed on "/home/big": No space left on device (28)\n'
        self.assertEqual(classify([*many, skips[-1]]), (True, 20000))
        self.assertFalse(classify([*many, late, skips[-1]])[0])

    def test_project_restore_cleans_staging_on_failure(self) -> None:
        namespace = self.helper_namespace()
        restore = namespace["restore_project_confined"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "home").mkdir()
            rootfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            destfd = os.open(root / "home", os.O_PATH | os.O_DIRECTORY)
            try:
                for failing_step in (0, 1):
                    calls = []

                    def confined(argv, binds, **kwargs):
                        calls.append(argv)
                        return 23 if len(calls) - 1 == failing_step else 0

                    with self.subTest(step=failing_step), self.assertRaises(subprocess.CalledProcessError):
                        restore(rootfd, destfd, destfd, ["/usr/local/libexec/cocalc-rustic", "restore"], False,
                                os.getuid(), os.getgid(), time.monotonic() + 60, confined=confined)
                    self.assertEqual(len(calls), failing_step + 1)
                    self.assertEqual(list((root / ".cocalc-confined-restore").iterdir()), [])
                # A staging parent someone else could write is refused.
                os.chmod(root / ".cocalc-confined-restore", 0o777)
                with self.assertRaisesRegex(ValueError, "unsafe restore staging"):
                    restore(rootfd, destfd, destfd, ["x"], False, os.getuid(), os.getgid(),
                            time.monotonic() + 60, confined=lambda *_a, **_k: 0)
            finally:
                os.close(rootfd)
                os.close(destfd)

    def test_tree_restore_replaces_the_destination_only_on_success(self) -> None:
        namespace = self.helper_namespace()
        restore = namespace["restore_tree_confined"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "images" / "rootfs").mkdir(parents=True)
            (root / "images" / "rootfs" / "old").write_text("old\n", encoding="utf-8")
            rootfd = os.open(root, os.O_PATH | os.O_DIRECTORY)
            calls = []
            try:
                with self.assertRaises(subprocess.CalledProcessError):
                    restore(rootfd, "images/rootfs", 3, ["rustic"], os.getuid(), os.getgid(),
                            time.monotonic() + 60, confined=lambda *_a, **_k: 1)
                self.assertEqual(sorted(p.name for p in (root / "images").iterdir()), ["rootfs"])
                self.assertTrue((root / "images" / "rootfs" / "old").exists())
                restore(rootfd, "images/rootfs", 3, ["rustic"], os.getuid(), os.getgid(),
                        time.monotonic() + 60, confined=self.fake_confined(calls))
            finally:
                os.close(rootfd)
            self.assertEqual(sorted(p.name for p in (root / "images").iterdir()), ["rootfs"])
            self.assertEqual(sorted(p.name for p in (root / "images" / "rootfs").iterdir()), ["restored"])
            [(_argv, binds, kwargs)] = calls
            self.assertEqual(binds, [("/staging", True), ("/profile.toml", False), ("/cache", True)])
            self.assertTrue(kwargs["setfcap"])

    def cache_writing_confined(self, status, seen):
        """A Rustic step that fills its bound cache (as a real restore does),
        records the cache directory and returns status."""

        def confined(argv, binds, **kwargs):
            paths = {target: os.readlink(f"/proc/self/fd/{fd}") for fd, target, _w in binds}
            if "/cache" in paths:
                self.assertIn(("/cache", True), [(target, w) for _fd, target, w in binds])
                self.assertEqual(os.listdir(paths["/cache"]), [], "the cache starts empty")
                Path(paths["/cache"], "trees").mkdir()
                Path(paths["/cache"], "trees", "pack").write_bytes(b"tree pack")
                seen.append(paths["/cache"])
                Path(paths["/staging"], "restored").write_text("restored\n", encoding="utf-8")
            return status

        return confined

    def test_confined_restores_get_a_fresh_cache_that_is_always_removed(self) -> None:
        """Rustic without a cache fetches every tree blob as a separate serial
        request (a RootFS restore then outlived its caller's timeout), so each
        confined restore gets its own empty cache, removed with its staging
        directory whether the restore succeeds or fails."""
        namespace = self.helper_namespace()
        tree = namespace["restore_tree_confined"]
        project = namespace["restore_project_confined"]
        for status in (0, 1):
            with self.subTest(kind="tree", status=status), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                (root / "images" / "rootfs").mkdir(parents=True)
                rootfd = os.open(root, os.O_PATH | os.O_DIRECTORY)
                seen = []
                try:
                    run = lambda: tree(rootfd, "images/rootfs", 3, ["rustic"], os.getuid(), os.getgid(),
                                       time.monotonic() + 60, confined=self.cache_writing_confined(status, seen))
                    if status:
                        with self.assertRaises(subprocess.CalledProcessError):
                            run()
                    else:
                        run()
                finally:
                    os.close(rootfd)
                [cache] = seen
                self.assertEqual(Path(cache).parent, root / "images")
                self.assertFalse(Path(cache).exists())
                self.assertEqual(sorted(p.name for p in (root / "images").iterdir()), ["rootfs"])
            with self.subTest(kind="project", status=status), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                (root / "home").mkdir()
                rootfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
                destfd = os.open(root / "home", os.O_PATH | os.O_DIRECTORY)
                seen = []
                try:
                    run = lambda: project(rootfd, destfd, destfd, ["/usr/local/libexec/cocalc-rustic", "restore"],
                                          False, os.getuid(), os.getgid(), time.monotonic() + 60,
                                          confined=self.cache_writing_confined(status, seen))
                    if status:
                        with self.assertRaises(subprocess.CalledProcessError):
                            run()
                    else:
                        run()
                finally:
                    os.close(rootfd)
                    os.close(destfd)
                [cache] = seen
                self.assertEqual(Path(cache).parent, root / ".cocalc-confined-restore")
                self.assertEqual(list((root / ".cocalc-confined-restore").iterdir()), [])

    def run_tree_restore(self, namespace, root, confined):
        rootfd = os.open(root, os.O_PATH | os.O_DIRECTORY)
        try:
            return namespace["restore_tree_confined"](
                rootfd, "images/rootfs", 3, ["rustic"], os.getuid(), os.getgid(),
                time.monotonic() + 60, confined=confined)
        finally:
            os.close(rootfd)

    def run_project_restore(self, namespace, root, confined):
        rootfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        destfd = os.open(root / "home", os.O_PATH | os.O_DIRECTORY)
        try:
            return namespace["restore_project_confined"](
                rootfd, destfd, destfd, ["/usr/local/libexec/cocalc-rustic", "restore"], False,
                os.getuid(), os.getgid(), time.monotonic() + 60, confined=confined)
        finally:
            os.close(rootfd)
            os.close(destfd)

    def restore_roots(self, tmpdir):
        root = Path(tmpdir)
        (root / "images" / "rootfs").mkdir(parents=True)
        (root / "home").mkdir()
        return root

    def assert_no_restore_leftovers(self, root):
        self.assertEqual(sorted(p.name for p in (root / "images").iterdir()), ["rootfs"])
        staging = root / ".cocalc-confined-restore"
        self.assertEqual(list(staging.iterdir()) if staging.exists() else [], [])

    def test_confined_restore_cleans_up_when_the_run_raises(self) -> None:
        """A deadline, a signal or a setup error in the confined run raises
        instead of returning a status: the original exception propagates and
        staging and cache are still removed."""
        namespace = self.helper_namespace()
        for kind in ("tree", "project"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmpdir:
                root = self.restore_roots(tmpdir)
                seen = []

                def confined(argv, binds, **kwargs):
                    self.cache_writing_confined(0, seen)(argv, binds, **kwargs)
                    raise TimeoutError("deadline exceeded")

                run = self.run_tree_restore if kind == "tree" else self.run_project_restore
                with self.assertRaisesRegex(TimeoutError, "deadline exceeded"):
                    run(namespace, root, confined)
                self.assertEqual(len(seen), 1)
                self.assert_no_restore_leftovers(root)

    def test_confined_restore_removes_staging_when_the_cache_cannot_be_made(self) -> None:
        namespace = self.helper_namespace()
        real_make = namespace["make_staging_directory"]

        def make_staging_directory(parentfd, prefix, uid, gid):
            if "cache-" in prefix:
                raise OSError("no space for the cache")
            return real_make(parentfd, prefix, uid, gid)

        namespace["make_staging_directory"] = make_staging_directory
        for kind in ("tree", "project"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmpdir:
                root = self.restore_roots(tmpdir)
                run = self.run_tree_restore if kind == "tree" else self.run_project_restore
                with self.assertRaisesRegex(OSError, "no space for the cache"):
                    run(namespace, root, lambda *_a, **_k: self.fail("ran without a cache"))
                self.assert_no_restore_leftovers(root)

    def test_confined_restore_cache_is_private_and_only_bound_for_rustic(self) -> None:
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = self.restore_roots(tmpdir)
            calls = []

            def confined(argv, binds, **kwargs):
                paths = {target: os.readlink(f"/proc/self/fd/{fd}") for fd, target, _w in binds}
                if "/cache" in paths:
                    info = os.stat(paths["/cache"])
                    calls.append((argv[0], stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid))
                else:
                    calls.append((argv[0], sorted(paths), None, None))
                return 0

            self.run_project_restore(namespace, root, confined)
            (rustic, mode, uid, gid), (merge, merge_targets, _u, _g) = calls
            self.assertEqual((mode, uid, gid), (0o700, os.getuid(), os.getgid()))
            self.assertEqual(merge, "/usr/bin/rsync")
            self.assertEqual(merge_targets, ["/home", "/staging"])

    def test_confined_restore_cache_is_removed_even_if_staging_removal_fails(self) -> None:
        namespace = self.helper_namespace()
        real_remove = namespace["remove_entry"]

        def remove_entry(parentfd, name, *args):
            # Only the staging directory itself (remove_entry also recurses
            # through this name for the entries inside a directory).
            if ".confined-" in name or name.startswith("restore-"):
                raise OSError("staging removal failed")
            return real_remove(parentfd, name, *args)

        namespace["remove_entry"] = remove_entry
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "images" / "rootfs").mkdir(parents=True)
            rootfd = os.open(root, os.O_PATH | os.O_DIRECTORY)
            seen = []
            try:
                with self.assertRaisesRegex(OSError, "staging removal failed"):
                    namespace["restore_tree_confined"](
                        rootfd, "images/rootfs", 3, ["rustic"], os.getuid(), os.getgid(),
                        time.monotonic() + 60, confined=self.cache_writing_confined(1, seen))
            finally:
                os.close(rootfd)
            [cache] = seen
            self.assertFalse(Path(cache).exists())
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "home").mkdir()
            rootfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            destfd = os.open(root / "home", os.O_PATH | os.O_DIRECTORY)
            seen = []
            try:
                with self.assertRaisesRegex(OSError, "staging removal failed"):
                    namespace["restore_project_confined"](
                        rootfd, destfd, destfd, ["/usr/local/libexec/cocalc-rustic", "restore"], False,
                        os.getuid(), os.getgid(), time.monotonic() + 60,
                        confined=self.cache_writing_confined(1, seen))
            finally:
                os.close(rootfd)
                os.close(destfd)
            [cache] = seen
            self.assertFalse(Path(cache).exists())

    def test_generic_verbs_never_reach_restore_staging(self) -> None:
        namespace = self.helper_namespace()
        check = namespace["check_generic_path"]
        generic_roots = namespace["ALLOWED_ROOTS"] - namespace["SECRET_ROOTS"]
        for command, path in (("rm", ".cocalc-confined-restore"), ("chown", ".cocalc-confined-restore/restore-1"),
                              ("rename", ".cocalc-confined-restore/restore-1")):
            with self.subTest(command=command), self.assertRaises(ValueError):
                check("/mnt/cocalc", path, command, generic_roots)

    def test_tree_copy_uses_anchored_directories(self) -> None:
        namespace = self.helper_namespace()
        namespace["runtime_user_ids"] = lambda *_args: (os.getuid(), os.getgid())
        # A copy never changes its source (the image link migration runs at
        # reconcile and after normalize-rootfs, never on copy sources).
        namespace["own_root_links"] = lambda *_args: self.fail("copy-tree changed its source")
        calls = []
        run = functools.partial(namespace["run"], confined=self.fake_confined(calls))
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = root / "source"
            preserve_dest = root / "preserve-dest"
            reflink_dest = root / "reflink-dest"
            outside = root / "outside"
            source.mkdir()
            outside.mkdir()
            (source / "marker").write_text("marker\n", encoding="utf-8")

            allowed_roots = {str(root)}
            run(
                [
                    "copy-tree-preserve",
                    "--root",
                    str(root),
                    "--path",
                    "source",
                    "--dest-root",
                    str(root),
                    "--dest",
                    "preserve-dest",
                ],
                allowed_roots=allowed_roots,
            )
            run(
                [
                    "copy-tree-reflink",
                    "--root",
                    str(root),
                    "--path",
                    "source",
                    "--dest-root",
                    str(root),
                    "--dest",
                    "reflink-dest",
                ],
                allowed_roots=allowed_roots,
            )
            self.assertEqual(
                (preserve_dest / "marker").read_text(encoding="utf-8"),
                "marker\n",
            )
            # Both tree copies run confined, keeping namespaced file caps.
            [(preserve, preserve_binds, preserve_kwargs), (reflink, reflink_binds, reflink_kwargs)] = calls
            self.assertEqual(preserve, ["/usr/bin/rsync", "-aAX", "--sparse", "--super", "--numeric-ids", "--", "/src/", "/dest/"])
            self.assertEqual(
                reflink,
                ["/usr/bin/cp", "-a", "--reflink=auto", "--remove-destination", "--", "/src/.", "/dest/"],
            )
            for binds, kwargs in ((preserve_binds, preserve_kwargs), (reflink_binds, reflink_kwargs)):
                self.assertEqual(binds, [("/src", False), ("/dest", True)])
                self.assertTrue(kwargs["setfcap"])
            self.assertEqual(
                (reflink_dest / "marker").read_text(encoding="utf-8"),
                "marker\n",
            )

            (root / "source-link").symlink_to(outside, target_is_directory=True)
            with self.assertRaises(OSError):
                run(
                    [
                        "copy-tree-preserve",
                        "--root",
                        str(root),
                        "--path",
                        "source-link",
                        "--dest-root",
                        str(root),
                        "--dest",
                        "preserve-dest",
                    ],
                    allowed_roots=allowed_roots,
                )

            (root / "dest-link").symlink_to(outside, target_is_directory=True)
            with self.assertRaises(OSError):
                run(
                    [
                        "copy-tree-reflink",
                        "--root",
                        str(root),
                        "--path",
                        "source",
                        "--dest-root",
                        str(root),
                        "--dest",
                        "dest-link",
                    ],
                    allowed_roots=allowed_roots,
                )
            self.assertEqual(list(outside.iterdir()), [])

    def test_overlay_uses_anchored_directories(self) -> None:
        namespace = self.helper_namespace()
        run_overlay = namespace["run_overlay"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            for name in ("lower", "upper", "work", "merged", "outside"):
                (root / name).mkdir()
            with mock.patch.object(namespace["subprocess"], "run") as run:
                run_overlay(
                    [
                        "mount-overlay-project",
                        "--lower-root",
                        str(root),
                        "--lower-path",
                        "lower",
                        "--upper-root",
                        str(root),
                        "--upper-path",
                        "upper",
                        "--work-root",
                        str(root),
                        "--work-path",
                        "work",
                        "--merged-root",
                        str(root),
                        "--merged-path",
                        "merged",
                    ],
                    allowed_roots={str(root)},
                )
            args = run.call_args.args[0]
            self.assertEqual(args[:4], ["/bin/mount", "-t", "overlay", "overlay"])
            self.assertIn("metacopy=on,redirect_dir=on,index=off", args[5])
            self.assertRegex(args[-1], r"^/proc/self/fd/[0-9]+$")

            (root / "lower").rmdir()
            (root / "lower").symlink_to(root / "outside", target_is_directory=True)
            with self.assertRaises(OSError):
                run_overlay(
                    [
                        "mount-overlay-project",
                        "--lower-root",
                        str(root),
                        "--lower-path",
                        "lower",
                        "--upper-root",
                        str(root),
                        "--upper-path",
                        "upper",
                        "--work-root",
                        str(root),
                        "--work-path",
                        "work",
                        "--merged-root",
                        str(root),
                        "--merged-path",
                        "merged",
                    ],
                    allowed_roots={str(root)},
                )

    def normalize_fixture(self, tree: Path) -> None:
        """A minimal image a normalize accepts: bash, glibc, sudo, CA certs."""
        (tree / "usr" / "bin").mkdir(parents=True)
        for name in ("bash", "sudo", "apt-get"):
            (tree / "usr" / "bin" / name).write_text("#!x\n")
            (tree / "usr" / "bin" / name).chmod(0o755)
        (tree / "bin").symlink_to("usr/bin")
        (tree / "lib64").mkdir()
        (tree / "lib64" / "ld-linux-x86-64.so.2").write_text("")
        (tree / "etc" / "ssl" / "certs").mkdir(parents=True)

    def normalize_argv(self, root: Path, *extra: str) -> list:
        return [
            "normalize-rootfs",
            "--root",
            str(root),
            "--path",
            "rootfs",
            "--ownership-source",
            "keep-id",
            "--podman-user",
            "cocalc-host",
            *extra,
        ]

    def test_normalize_rootfs_uses_private_bind_mount(self) -> None:
        namespace = self.helper_namespace()
        namespace["container_root_ids"] = lambda *_args: (os.getuid(), os.getgid())
        preflights = []
        namespace["image_caps_preflight"] = lambda fd, **_kwargs: preflights.append(fd) or "walked"
        chowns = []
        namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append((uid, gid))
        run_normalize_rootfs = namespace["run_normalize_rootfs"]
        uid_map = f"0 {os.getuid()} 1\n1 231072 65536\n"
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            self.normalize_fixture(root / "rootfs")
            runtime_root = root / "run"

            def fake_run(args, **kwargs):
                if args[1] == "_normalize-rootfs-idmap":
                    self.assertEqual(kwargs["stdout"], subprocess.PIPE)
                    return subprocess.CompletedProcess(args, 0, stdout=uid_map)
                return subprocess.CompletedProcess(args, 0)

            stdout = io.StringIO()
            with mock.patch.object(namespace["subprocess"], "run", side_effect=fake_run) as run, \
                    contextlib.redirect_stdout(stdout):
                run_normalize_rootfs(
                    self.normalize_argv(root),
                    allowed_roots={str(root)},
                    runtime_root=str(runtime_root),
                    runtime_root_uid=os.getuid(),
                )
            invocations = [call.args[0] for call in run.call_args_list]
            self.assertEqual(invocations[0][:2], ["/bin/mount", "--bind"])
            wrapper = "/usr/local/sbin/cocalc-runtime-storage"
            self.assertEqual(
                invocations[1:3],
                [
                    [wrapper, "_normalize-rootfs-idmap", "--podman-user", "cocalc-host", "uid"],
                    [wrapper, "_normalize-rootfs-idmap", "--podman-user", "cocalc-host", "gid"],
                ],
            )
            self.assertEqual(
                invocations[3][:6],
                [wrapper, "_normalize-rootfs-setid", "--podman-user", "cocalc-host", "--shell", "/bin/bash"],
            )
            self.assertTrue(invocations[3][6].startswith(f"{runtime_root}/rootfs-"))
            self.assertEqual(invocations[4][:2], ["/bin/umount", "-l"])
            self.assertEqual(len(preflights), 1)
            result = json.loads(stdout.getvalue().strip().splitlines()[-1])
            self.assertEqual(
                result,
                {
                    "ok": True,
                    "distro_family": "debian",
                    "package_manager": "apt-get",
                    "shell": "/bin/bash",
                    "glibc": True,
                    "sudo_present": True,
                    "ca_certificates_present": True,
                },
            )
            tree = root / "rootfs"
            self.assertTrue((tree / "var" / "lib" / "apt" / "lists" / "partial").is_dir())
            self.assertEqual(stat.S_IMODE((tree / "var" / "cache" / "apt" / "archives" / "partial").stat().st_mode), 0o700)
            self.assertEqual(os.readlink(tree / "var" / "run"), "/run")
            self.assertEqual(stat.S_IMODE((tree / "tmp").stat().st_mode), 0o1777)
            self.assertEqual(stat.S_IMODE((tree / "run" / "podman-init").stat().st_mode), 0o755)
            # The test user's own files map through keep-id to the container root.
            self.assertIn((231072, 231072), chowns)

            # The skip path runs no Podman at all.
            with mock.patch.object(namespace["subprocess"], "run", side_effect=fake_run) as run, \
                    contextlib.redirect_stdout(io.StringIO()):
                run_normalize_rootfs(
                    self.normalize_argv(root, "--skip-ownership-bridge"),
                    allowed_roots={str(root)},
                    runtime_root=str(runtime_root),
                    runtime_root_uid=os.getuid(),
                )
            self.assertEqual(
                [call.args[0][0] for call in run.call_args_list],
                ["/bin/mount", "/bin/umount"],
            )

            shutil.rmtree(tree)
            tree.symlink_to(root / "outside", target_is_directory=True)
            with self.assertRaises(OSError):
                run_normalize_rootfs(
                    self.normalize_argv(root),
                    allowed_roots={str(root)},
                    runtime_root=str(runtime_root),
                    runtime_root_uid=os.getuid(),
                )

    # Finding 093: normalize-rootfs changed image paths as host root by name,
    # so an image's symlinks reached host files.  Every case below puts an
    # image symlink at a host sentinel and checks the sentinel is untouched.

    @contextmanager
    def image_tree(self):
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            tree = Path(tmpdir) / "tree"
            tree.mkdir()
            outside = Path(tmpdir) / "outside"
            outside.mkdir()
            (outside / "secret").write_text("unchanged\n")
            (outside / "secret").chmod(0o640)
            fd = os.open(tree, os.O_PATH | os.O_DIRECTORY)
            try:
                yield namespace, namespace["ImageTree"](fd), tree, outside
            finally:
                os.close(fd)

    def assert_sentinel(self, outside: Path) -> None:
        secret = outside / "secret"
        self.assertEqual(secret.read_text(), "unchanged\n")
        self.assertEqual(stat.S_IMODE(secret.stat().st_mode), 0o640)
        self.assertEqual(sorted(os.listdir(outside)), ["secret"])
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o755)

    def assert_refused(self, namespace, call, code="normalize-image-path-refused"):
        with self.assertRaises(namespace["NormalizeRefused"]) as caught:
            call()
        self.assertEqual(caught.exception.code, code)
        self.assertTrue(str(caught.exception).startswith(f"SECURITY_DENY code={code} detail="))
        self.assertNotIn("/tmp", str(caught.exception))
        return caught.exception

    def test_image_paths_resolve_inside_the_image(self) -> None:
        with self.image_tree() as (namespace, tree, root, outside):
            owner = (os.getuid(), os.getgid())
            (root / "var" / "home").mkdir(parents=True)
            (root / "home").symlink_to("/var/home")
            (root / "escape").symlink_to("../outside")
            (root / "absolute").symlink_to(str(outside))
            namespace["image_ensure_dir"](tree, "home/user", owner)
            self.assertTrue((root / "var" / "home" / "user").is_dir())
            self.assertIsNone(namespace["image_stat"](tree, "escape/secret"))
            self.assertIsNone(namespace["image_stat"](tree, "absolute/secret"))
            # Absolute and relative links that stay inside resolve as in a chroot.
            (root / "etc").mkdir()
            (root / "etc" / "os-release").write_text("x")
            (root / "var" / "link").symlink_to("/etc/os-release")
            self.assertTrue(stat.S_ISREG(namespace["image_stat"](tree, "var/link").st_mode))
            for rel in ("escape", "absolute"):
                self.assert_refused(namespace, lambda rel=rel: namespace["image_ensure_dir"](tree, f"{rel}/new", owner))
            self.assert_sentinel(outside)

    def test_image_resolution_fails_closed(self) -> None:
        with self.image_tree() as (namespace, tree, _root, _outside):
            calls = []

            def raising(code):
                def openat2(*args, **kwargs):
                    calls.append(kwargs.get("resolve"))
                    raise OSError(code, os.strerror(code))

                return openat2

            for code, expected in (
                (errno.ENOSYS, "normalize-openat2-unavailable"),
                (errno.EINVAL, "normalize-openat2-unavailable"),
                (errno.EXDEV, "normalize-image-path-refused"),
                (errno.ELOOP, "normalize-image-path-refused"),
            ):
                with mock.patch.dict(namespace, {"openat2": raising(code)}):
                    self.assert_refused(namespace, lambda: namespace["image_stat"](tree, "etc"), expected)
            calls.clear()
            with mock.patch.dict(namespace, {"openat2": raising(errno.EAGAIN)}):
                self.assert_refused(namespace, lambda: namespace["image_stat"](tree, "etc"))
            self.assertEqual(len(calls), namespace["IMAGE_RESOLVE_ATTEMPTS"])
            self.assertEqual(set(calls), {namespace["RESOLVE_IMAGE"]})
            resolve = namespace["RESOLVE_IMAGE"]
            self.assertEqual(resolve & namespace["RESOLVE_BENEATH"], 0)
            self.assertEqual(resolve & 0x13, 0x13)

    def test_image_entries_on_another_device_are_refused(self) -> None:
        with self.image_tree() as (namespace, tree, root, _outside):
            (root / "etc").mkdir()
            tree.dev = tree.dev + 1
            self.assert_refused(namespace, lambda: namespace["image_stat"](tree, "etc"))
            self.assert_refused(namespace, lambda: namespace["inventory_image_links"](tree))

    def test_image_layout_never_follows_image_links_to_the_host(self) -> None:
        owner = (os.getuid(), os.getgid())
        for case in ("tmp", "run", "var-run", "podman-init", "fifo", "hardlink", "etc"):
            with self.subTest(case=case), self.image_tree() as (namespace, tree, root, outside):
                layout = lambda: namespace["normalize_image_layout"](tree, owner)
                (root / "run").mkdir()
                (root / "var").mkdir()
                if case == "tmp":
                    (root / "tmp").symlink_to(str(outside))
                    self.assert_refused(namespace, layout)
                elif case == "run":
                    shutil.rmtree(root / "run")
                    (root / "run").symlink_to(str(outside))
                    self.assert_refused(namespace, layout)
                elif case == "etc":
                    (root / "etc").symlink_to("../outside")
                    self.assert_refused(namespace, layout)
                elif case == "var-run":
                    (root / "var" / "run").symlink_to(str(outside))
                    layout()
                    self.assertEqual(os.readlink(root / "var" / "run"), "/run")
                elif case == "podman-init":
                    (root / "run" / "podman-init").symlink_to(str(outside / "secret"))
                    self.assert_refused(namespace, layout)
                elif case == "fifo":
                    os.mkfifo(root / "run" / "podman-init")
                    self.assert_refused(namespace, layout)
                elif case == "hardlink":
                    os.link(outside / "secret", root / "run" / "podman-init")
                    self.assert_refused(namespace, layout)
                    self.assertEqual((outside / "secret").stat().st_nlink, 2)
                self.assert_sentinel(outside)

    def test_image_layout_creates_and_empties_marker_files(self) -> None:
        owner = (os.getuid(), os.getgid())
        with self.image_tree() as (namespace, tree, root, _outside):
            (root / "var" / "run" / "sub").mkdir(parents=True)
            (root / "var" / "run" / "sub" / "pid").write_text("1")
            (root / "etc").mkdir()
            (root / "etc" / "mtab").write_text("old")
            (root / "run").mkdir()
            (root / "run" / ".containerenv").write_text("engine=x\n")
            (root / "var" / "tmp").mkdir()
            (root / "tmp").symlink_to("var/tmp")
            namespace["normalize_image_layout"](tree, owner)
            self.assertEqual(os.readlink(root / "var" / "run"), "/run")
            self.assertEqual(os.readlink(root / "etc" / "mtab"), "/proc/mounts")
            self.assertEqual((root / "run" / ".containerenv").read_bytes(), b"")
            self.assertEqual(stat.S_IMODE((root / "run" / ".containerenv").stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE((root / "run" / "podman-init").stat().st_mode), 0o755)
            # tmp -> var/tmp resolves inside the image; the target gets the mode.
            self.assertEqual(stat.S_IMODE((root / "var" / "tmp").stat().st_mode), 0o1777)
            self.assertTrue((root / "home" / "user").is_dir())
            # An empty marker with the right mode is left alone, even if linked.
            os.link(root / "run" / "podman-init", root / "podman-init-copy")
            namespace["normalize_image_layout"](tree, owner)
            self.assertEqual((root / "run" / "podman-init").stat().st_nlink, 2)

    def test_apt_state_stays_inside_the_image(self) -> None:
        owner = (os.getuid(), os.getgid())
        for case in ("apt-link", "lists-link", "fifo", "external-hardlink"):
            with self.subTest(case=case), self.image_tree() as (namespace, tree, root, outside):
                chowns = []
                namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append(os.readlink(f"/proc/self/fd/{fd}"))
                (root / "var" / "lib").mkdir(parents=True)
                (root / "var" / "cache" / "apt").mkdir(parents=True)
                if case == "apt-link":
                    (root / "var" / "lib" / "apt").symlink_to(str(outside))
                    self.assert_refused(namespace, lambda: namespace["normalize_apt_state"](tree, (1, 1)))
                elif case == "lists-link":
                    (root / "var" / "lib" / "apt").mkdir()
                    (root / "var" / "lib" / "apt" / "lists").symlink_to("../../../../outside")
                    self.assert_refused(namespace, lambda: namespace["normalize_apt_state"](tree, (1, 1)))
                elif case == "fifo":
                    (root / "var" / "lib" / "apt" / "lists").mkdir(parents=True)
                    os.mkfifo(root / "var" / "lib" / "apt" / "lists" / "pipe")
                    self.assert_refused(namespace, lambda: namespace["normalize_apt_state"](tree, (1, 1)))
                elif case == "external-hardlink":
                    (root / "var" / "lib" / "apt" / "lists").mkdir(parents=True)
                    os.link(outside / "secret", root / "var" / "lib" / "apt" / "lists" / "Release")
                    self.assert_refused(namespace, lambda: namespace["inventory_image_links"](tree))
                    self.assert_refused(namespace, lambda: namespace["normalize_apt_state"](tree, (1, 1)))
                self.assertEqual([path for path in chowns if not path.startswith(str(root))], [])
                if case != "fifo":
                    self.assertEqual(chowns, [])
                self.assert_sentinel(outside)

    def test_apt_state_changes_each_inode_once(self) -> None:
        with self.image_tree() as (namespace, tree, root, _outside):
            chowns = []
            namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append(os.readlink(f"/proc/self/fd/{fd}"))
            lists = root / "var" / "lib" / "apt" / "lists"
            lists.mkdir(parents=True)
            (root / "etc").mkdir()
            (lists / "a").write_text("x")
            os.link(lists / "a", root / "etc" / "b")
            (lists / "link").symlink_to("/etc/passwd")
            namespace["inventory_image_links"](tree)
            namespace["normalize_apt_state"](tree, (1, 1))
            self.assertEqual(chowns.count(str(lists / "a")), 1)
            # The symlink itself is changed through its pinned fd, never its target.
            self.assertIn(str(lists / "link"), chowns)
            self.assertTrue((lists / "auxfiles").is_dir())
            self.assertEqual(stat.S_IMODE((lists / "partial").stat().st_mode), 0o700)
            # A link added after the inventory is caught before the change.
            chowns.clear()
            tree.changed.clear()
            os.link(lists / "a", root / "c")
            self.assert_refused(namespace, lambda: namespace["normalize_apt_state"](tree, (1, 1)))

    def test_image_walk_refuses_a_swapped_entry(self) -> None:
        with self.image_tree() as (namespace, tree, root, _outside):
            (root / "etc").mkdir()
            (root / "etc" / "passwd").write_text("x")
            real_stat = os.stat

            def swapped(path, *args, **kwargs):
                info = real_stat(path, *args, **kwargs)
                if path == "passwd" and not kwargs.get("follow_symlinks", True):
                    values = list(info)
                    values[1] += 1
                    return os.stat_result(values)
                return info

            with mock.patch.object(namespace["os"], "stat", side_effect=swapped):
                error = self.assert_refused(namespace, lambda: namespace["inventory_image_links"](tree))
            self.assertIn("etc/passwd", str(error))

    def test_image_probe_resolves_links_inside_the_image(self) -> None:
        with self.image_tree() as (namespace, tree, root, _outside):
            self.normalize_fixture(root)
            (root / "bin").unlink()
            (root / "bin").symlink_to("/usr/bin")
            (root / "lib64" / "ld-linux-x86-64.so.2").unlink()
            (root / "lib" / "x86_64-linux-gnu").mkdir(parents=True)
            (root / "lib" / "x86_64-linux-gnu" / "ld.so").write_text("")
            (root / "lib64" / "ld-linux-x86-64.so.2").symlink_to("/lib/x86_64-linux-gnu/ld.so")
            result = namespace["image_probe"](tree)
            self.assertEqual(result["shell"], "/bin/bash")
            self.assertEqual(result["package_manager"], "apt-get")
            # A link to a host path that exists only on the host is not glibc.
            (root / "lib64" / "ld-linux-x86-64.so.2").unlink()
            (root / "lib64" / "ld-linux-x86-64.so.2").symlink_to("/proc/self/exe")
            with self.assertRaises(namespace["NormalizePreflightFailed"]) as caught:
                namespace["image_probe"](tree)
            self.assertEqual(caught.exception.status, 43)
            shutil.rmtree(root / "usr")
            self.assert_refused(namespace, lambda: namespace["image_probe"](tree), "rootfs-shell-missing")

    def test_remap_matches_the_old_two_pass_rewrite(self) -> None:
        namespace = self.helper_namespace()
        ranges = [(0, 2001, 1), (1, 231072, 65536)]

        # The removed script's two passes, verbatim in effect.
        def old(identifier, source, runtime_id=2001):
            def h2i(x):
                for ns, host, length in ranges:
                    if host <= x < host + length:
                        return ns + (x - host)
                raise RuntimeError("uncovered")

            def i2h(x):
                for ns, host, length in ranges:
                    if ns <= x < ns + length:
                        return host + (x - ns)
                raise RuntimeError("uncovered")

            try:
                intermediate = h2i(identifier)
                if source == "oci-extract":
                    canonical = intermediate
                elif intermediate == 0:
                    canonical = runtime_id
                elif 0 < intermediate <= runtime_id:
                    canonical = intermediate - 1
                else:
                    canonical = intermediate
            except RuntimeError:
                canonical = identifier
            try:
                x = h2i(canonical)
            except RuntimeError:
                x = canonical
            x = x + 1 if x < runtime_id else (0 if x == runtime_id else x)
            return i2h(x)

        ids = [0, 1, 2, 999, 2000, 2001, 2002, 65535, 65536, 231071, 231072, 231073, 233073, 296607, 296608, 4294967294]
        for source in ("keep-id", "oci-extract"):
            mapper = namespace["rootfs_id_mapper"](ranges, 2001, source)
            for identifier in ids:
                with self.subTest(source=source, identifier=identifier):
                    try:
                        expected = old(identifier, source)
                    except RuntimeError:
                        with self.assertRaises(ValueError):
                            mapper(identifier)
                        continue
                    self.assertEqual(mapper(identifier), expected)
        self.assertEqual(namespace["rootfs_id_mapper"](ranges, 2001, "keep-id")(0), 231072)
        with self.assertRaises(ValueError):
            namespace["rootfs_id_mapper"](ranges, 2001, "other")
        with self.assertRaises(ValueError):
            namespace["parse_id_map"]("0 2001 1\n1 x 65536\n")

    def test_remap_changes_pinned_inodes_inside_the_image(self) -> None:
        with self.image_tree() as (namespace, tree, root, outside):
            chowns = []
            namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append((os.readlink(f"/proc/self/fd/{fd}"), uid, gid))
            (root / "usr" / "bin").mkdir(parents=True)
            (root / "usr" / "bin" / "tool").write_text("x")
            os.link(root / "usr" / "bin" / "tool", root / "usr" / "bin" / "tool2")
            (root / "escape").symlink_to(str(outside / "secret"))
            os.mkfifo(root / "fifo")
            ranges = [(0, os.getuid(), 1), (1, 231072, 65536)]
            namespace["inventory_image_links"](tree)
            namespace["remap_image_ids"](tree, ranges, [(0, os.getgid(), 1), (1, 231072, 65536)], "keep-id")
            paths = [path for path, _uid, _gid in chowns]
            self.assertEqual(len(paths), len(set(paths)))
            self.assertEqual([p for p in paths if p.endswith("/tool") or p.endswith("/tool2")].__len__(), 1)
            self.assertIn(str(root / "escape"), paths)
            self.assertIn(str(root / "fifo"), paths)
            self.assertTrue(all(path == str(root) or path.startswith(f"{root}/") for path in paths))
            self.assert_sentinel(outside)

    def test_skip_path_inventories_before_any_change(self) -> None:
        # review B1: a correct var/run link hard linked outside the image is
        # refused on the skip path too, before anything is changed.
        owner = (os.getuid(), os.getgid())
        for rel in ("var/run", "etc/mtab"):
            with self.subTest(rel=rel), self.image_tree() as (namespace, tree, root, outside):
                self.normalize_fixture(root)
                chowns = []
                namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append(fd)
                (root / "var").mkdir(exist_ok=True)
                (root / rel).symlink_to("/run" if rel == "var/run" else "/proc/mounts")
                os.link(root / rel, outside / "link", follow_symlinks=False)
                maps = lambda: self.fail("the skip path reads no id map")
                self.assert_refused(namespace, lambda: namespace["normalize_image_tree"](tree, "keep-id", True, maps, owner))
                self.assertEqual(chowns, [])
                self.assertFalse((root / "home").exists())
                self.assertEqual(os.lstat(outside / "link").st_nlink, 2)

    def test_apt_hardlink_ends_with_the_container_root_after_the_remap(self) -> None:
        # review B2: the remap and the apt pass each claim inodes for
        # themselves, so an internally linked apt file ends with the apt owner.
        with self.image_tree() as (namespace, tree, root, _outside):
            self.normalize_fixture(root)
            lists = root / "var" / "lib" / "apt" / "lists"
            lists.mkdir(parents=True)
            (lists / "Release").write_text("x")
            os.link(lists / "Release", root / "etc" / "Release")
            owners = {}

            def fchown_pinned(fd, uid, gid):
                owners[os.fstat(fd).st_ino] = (uid, gid)

            namespace["fchown_pinned"] = fchown_pinned
            uid, gid = os.getuid(), os.getgid()
            maps = lambda: ([(0, uid, 1), (1, 231072, 65536)], [(0, gid, 1), (1, 231072, 65536)])
            # Distinct from where the remap puts the test user (231072), so
            # only the apt pass can produce it.
            container = (231999, 231999)
            result = namespace["normalize_image_tree"](tree, "keep-id", False, maps, container)
            self.assertEqual(result["package_manager"], "apt-get")
            self.assertEqual(owners[(lists / "Release").stat().st_ino], container)
            self.assertEqual(owners[lists.stat().st_ino], container)

    def test_link_count_is_read_again_at_the_change(self) -> None:
        # review B3: a link made after the walk opened the entry, but before
        # the change, is caught by the fresh fstat on the pinned fd.
        with self.image_tree() as (namespace, tree, root, outside):
            (root / "etc").mkdir()
            target = root / "etc" / "shadow"
            target.write_text("x")
            namespace["inventory_image_links"](tree)
            chowns = []
            namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append(os.readlink(f"/proc/self/fd/{fd}"))
            real_fstat = os.fstat
            state = {"linked": False}

            def fstat(fd):
                info = real_fstat(fd)
                if not state["linked"] and info.st_ino == target.stat().st_ino:
                    # The walk's check saw nlink 1; link it outside right after.
                    state["linked"] = True
                    os.link(target, outside / "shadow")
                return info

            ranges = [(0, os.getuid(), 1), (1, 231072, 65536)]
            gids = [(0, os.getgid(), 1), (1, 231072, 65536)]
            with mock.patch.object(namespace["os"], "fstat", side_effect=fstat):
                self.assert_refused(namespace, lambda: namespace["remap_image_ids"](tree, ranges, gids, "keep-id"))
            self.assertTrue(state["linked"])
            self.assertNotIn(str(target), chowns)

    def test_refusal_lines_escape_image_names(self) -> None:
        # review S1: an image file name cannot forge a second record line.
        namespace = self.helper_namespace()
        error = namespace["NormalizeRefused"]("normalize-image-path-refused", "a\nSECURITY_DENY code=x\x01\\", "hard linked")
        self.assertEqual(str(error).count("\n"), 0)
        self.assertEqual(str(error), "SECURITY_DENY code=normalize-image-path-refused detail=a\\nSECURITY_DENY code=x\\x01\\\\: hard linked")

    def test_links_under_a_symlinked_parent_go_to_the_container_root(self) -> None:
        # review S2: etc and var may be links inside the image; the links made
        # there are owned through their pinned fd, not left to own_root_links.
        with self.image_tree() as (namespace, tree, root, _outside):
            (root / "private" / "etc").mkdir(parents=True)
            (root / "private" / "var").mkdir(parents=True)
            (root / "etc").symlink_to("/private/etc")
            (root / "var").symlink_to("private/var")
            chowns = []
            namespace["fchown_pinned"] = lambda fd, uid, gid: chowns.append((os.readlink(f"/proc/self/fd/{fd}"), uid, gid))
            real_fstat = os.fstat

            def fstat(fd):
                # A test user cannot make host-root links: report them as root's.
                info = real_fstat(fd)
                if stat.S_ISLNK(info.st_mode):
                    values = list(info)
                    values[4] = values[5] = 0
                    return os.stat_result(values)
                return info

            with mock.patch.object(namespace["os"], "fstat", side_effect=fstat):
                namespace["normalize_image_layout"](tree, (231072, 231072))
            self.assertEqual(os.readlink(root / "private" / "etc" / "mtab"), "/proc/mounts")
            self.assertIn((str(root / "private" / "etc" / "mtab"), 231072, 231072), chowns)
            self.assertIn((str(root / "private" / "var" / "run"), 231072, 231072), chowns)

    def test_rustic_rejects_executable_profile_configuration(self) -> None:
        run_rustic = self.helper_namespace()["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            (root / "profile.toml").write_text(
                """[repository]
repository = "opendal:s3"
password-command = "id"
""",
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                run_rustic(
                    [
                        "rustic-project-backup",
                        "--root",
                        str(root),
                        "--path",
                        "source",
                        "--profile-root",
                        str(root),
                        "--profile-path",
                        "profile.toml",
                        "--host",
                        "project-test",
                    ],
                    allowed_roots={str(root)},
                    rustic_candidates=[str(root / "not-used")],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )

    def test_rustic_allows_loopback_rest_only_when_enabled(self) -> None:
        run_rustic = self.helper_namespace()["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            profile = root / "profile.toml"
            profile.write_text(
                """[repository]
repository = "rest:http://user:secret@127.0.0.1:9345/rootfs-images"
password = "audit-password"
""",
                encoding="utf-8",
            )
            fake_rustic = root / "rustic"
            fake_rustic.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_rustic.chmod(0o755)
            args = [
                "rustic-rootfs-backup",
                "--root",
                str(root),
                "--path",
                "source",
                "--profile-root",
                str(root),
                "--profile-path",
                "profile.toml",
                "--host",
                "rootfs-test",
            ]

            with self.assertRaisesRegex(
                ValueError, "managed opendal:s3 backend"
            ):
                run_rustic(
                    args,
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run-denied"),
                    profile_run_dir_uid=os.getuid(),
                )

            run_rustic(
                args,
                allowed_roots={str(root)},
                rustic_candidates=[str(fake_rustic)],
                profile_run_dir=str(root / "run-allowed"),
                profile_run_dir_uid=os.getuid(),
                allow_loopback_rest=True,
            )

            profile.write_text(
                profile.read_text(encoding="utf-8").replace(
                    "127.0.0.1", "169.254.169.254"
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "local loopback HTTP"):
                run_rustic(
                    args,
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run-non-loopback"),
                    profile_run_dir_uid=os.getuid(),
                    allow_loopback_rest=True,
                )

    def test_rustic_uses_anchored_validated_profile_snapshot(self) -> None:
        namespace = self.helper_namespace()
        namespace["runtime_user_ids"] = lambda *_args: (os.getuid(), os.getgid())
        run_rustic = namespace["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = root / "source"
            source.mkdir()
            (root / "profile.toml").write_text(
                """[repository]
repository = "opendal:s3"
password = "audit-password"
[repository.options]
access_key_id = "access"
bucket = "bucket"
endpoint = "https://object.invalid"
region = "auto"
root = "project-test"
secret_access_key = "secret"
""",
                encoding="utf-8",
            )
            invocation = root / "invocation"
            fake_rustic = root / "rustic"
            fake_rustic.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                f"printf '%s\\n' \"$PWD\" \"$@\" > {invocation}\n",
                encoding="utf-8",
            )
            fake_rustic.chmod(0o755)
            profile_run_dir = root / "run"
            run_rustic(
                [
                    "rustic-project-backup",
                    "--root",
                    str(root),
                    "--path",
                    "source",
                    "--profile-root",
                    str(root),
                    "--profile-path",
                    "profile.toml",
                    "--host",
                    "project-test",
                    "--tag",
                    "audit",
                ],
                allowed_roots={str(root)},
                rustic_candidates=[str(fake_rustic)],
                profile_run_dir=str(profile_run_dir),
                profile_run_dir_uid=os.getuid(),
            )
            lines = invocation.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], str(source))
            self.assertIn("backup", lines)
            self.assertIn("--host", lines)
            # root's cache is pinned by the argv, not only by the env and HOME
            self.assertEqual(
                lines[lines.index("--cache-dir") + 1], "/root/.cache/rustic"
            )
            self.assertEqual(list(profile_run_dir.iterdir()), [])

            calls = []
            # Root hands the profile to the runtime group; not as a test user.
            with mock.patch.object(namespace["os"], "fchown"):
                run_rustic(
                    [
                        "rustic-project-restore",
                        "--root", str(root),
                        "--path", "source",
                        "--profile-root", str(root),
                        "--profile-path", "profile.toml",
                        "--snapshot", "backup-id:data",
                        "--no-cache",
                    ],
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(profile_run_dir),
                    profile_run_dir_uid=os.getuid(),
                    confined=self.fake_confined(calls),
                )
            # Restored confined into fresh staging, then merged into the
            # pinned destination; the staging directory is gone.
            (restore, restore_binds, restore_kwargs), (merge, merge_binds, merge_kwargs) = calls
            self.assertEqual(
                restore,
                [str(fake_rustic), "-P", "/profile", "--cache-dir", "/cache", "restore", "--numeric-id",
                 "backup-id:data", "/staging"],
            )
            self.assertEqual(restore_binds, [("/staging", True), ("/profile.toml", False), ("/cache", True)])
            self.assertFalse(restore_kwargs.get("setfcap", False))
            self.assertEqual(
                merge,
                ["/usr/bin/rsync", "-aAX", "--sparse", "--super", "--numeric-ids", "--checksum", "--", "/staging/", "/home/"],
            )
            self.assertEqual(merge_binds, [("/staging", False), ("/home", True)])
            self.assertTrue(merge_kwargs["tolerate_skips"])
            self.assertEqual((source / "restored").read_text(encoding="utf-8"), "restored\n")
            self.assertEqual(list((root / ".cocalc-confined-restore").iterdir()), [])
            self.assertEqual(list(profile_run_dir.iterdir()), [])

            outside = root / "outside-profile.toml"
            outside.write_text(
                """[repository]
repository = "opendal:s3"
password = "audit"
[repository.options]
access_key_id = "access"
bucket = "bucket"
endpoint = "https://object.invalid"
region = "auto"
root = "project-test"
secret_access_key = "secret"
""",
                encoding="utf-8",
            )
            (root / "profile-link.toml").symlink_to(outside)
            with self.assertRaises(OSError):
                run_rustic(
                    [
                        "rustic-project-backup",
                        "--root",
                        str(root),
                        "--path",
                        "source",
                        "--profile-root",
                        str(root),
                        "--profile-path",
                        "profile-link.toml",
                        "--host",
                        "project-test",
                    ],
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(profile_run_dir),
                    profile_run_dir_uid=os.getuid(),
                )

    def test_rootfs_rustic_reconciles_concurrent_initialization(self) -> None:
        namespace = self.helper_namespace()
        run_rustic = namespace["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            (root / "profile.toml").write_text(
                """[repository]
repository = "opendal:s3"
password = "audit-password"
[repository.options]
access_key_id = "access"
bucket = "bucket"
endpoint = "https://object.invalid"
region = "auto"
root = "rootfs-test"
secret_access_key = "secret"
""",
                encoding="utf-8",
            )
            fake_rustic = root / "rustic"
            fake_rustic.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_rustic.chmod(0o755)
            calls: list[list[str]] = []
            repoinfo_results = iter((1, 1, 0))

            def rustic_run(args, **_kwargs):
                if args[0] == "find":
                    return 0
                calls.append(args)
                if "repoinfo" in args:
                    return next(repoinfo_results)
                if "init" in args:
                    # Another publisher initialized the repository first.
                    return 1
                return 0

            with (
                # time.sleep is patched for the whole process, and the
                # capability probe's subprocess timeout polls with it
                mock.patch.dict(
                    namespace,
                    {
                        "run_supervised": rustic_run,
                        "rustic_capabilities": lambda *_args: {},
                    },
                ),
                mock.patch.object(namespace["time"], "sleep") as sleep,
            ):
                run_rustic(
                    [
                        "rustic-rootfs-backup",
                        "--root",
                        str(root),
                        "--path",
                        "source",
                        "--profile-root",
                        str(root),
                        "--profile-path",
                        "profile.toml",
                        "--host",
                        "rootfs-test",
                    ],
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )

            self.assertEqual(sum("repoinfo" in call for call in calls), 3)
            self.assertEqual(sum("init" in call for call in calls), 1)
            self.assertEqual(sum("backup" in call for call in calls), 1)
            init_call = next(call for call in calls if "init" in call)
            self.assertNotIn("--no-progress", init_call)
            sleep.assert_called_once_with(0.25)

    def write_rustic_fixture(
        self, root: Path, capabilities: dict | None = None
    ) -> tuple[Path, Path]:
        (root / "profile.toml").write_text(
            """[repository]
repository = "opendal:s3"
password = "audit-password"
[repository.options]
access_key_id = "access"
bucket = "bucket"
endpoint = "https://object.invalid"
region = "auto"
root = "project-test"
secret_access_key = "secret"
""",
            encoding="utf-8",
        )
        invocation = root / "invocation"
        fake_rustic = root / "rustic"
        # `version --json` reports these capabilities (None: an old build
        # without the command) and leaves the recorded invocation alone.
        version = (
            "exit 2"
            if capabilities is None
            else "printf '%s\\n' "
            + shlex.quote(json.dumps({"schema_version": 1, "capabilities": capabilities}))
        )
        fake_rustic.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            f'if [ "${{1:-}}" = version ]; then {version}; exit 0; fi\n'
            f"printf '%s\\n' \"$@\" > {invocation}\n",
            encoding="utf-8",
        )
        fake_rustic.chmod(0o755)
        return fake_rustic, invocation

    def rustic_backup_args(self, root: Path, command: str, *extra: str) -> list[str]:
        return [
            command,
            "--root", str(root),
            "--path", "source",
            "--profile-root", str(root),
            "--profile-path", "profile.toml",
            "--host", "project-test",
            *extra,
        ]

    def test_rustic_max_file_bytes_is_validated_and_clamped(self) -> None:
        namespace = self.helper_namespace()
        parse_rustic = namespace["parse_rustic"]
        base = self.rustic_backup_args(Path("/mnt/cocalc"), "rustic-project-backup")
        # Without an explicit limit, project backups skip nothing.
        self.assertIsNone(parse_rustic(base)[1]["max-file-bytes"])
        self.assertEqual(
            parse_rustic([*base, "--max-file-bytes", "1"])[1]["max-file-bytes"],
            namespace["RUSTIC_BACKUP_MIN_MAX_FILE_BYTES"],
        )
        self.assertEqual(
            parse_rustic([*base, "--max-file-bytes", "9" * 19])[1]["max-file-bytes"],
            namespace["RUSTIC_BACKUP_CEILING_MAX_FILE_BYTES"],
        )
        self.assertEqual(
            parse_rustic([*base, "--max-file-bytes", "40000000000"])[1][
                "max-file-bytes"
            ],
            40_000_000_000,
        )
        for bad in ("0", "-5", "1e9", "", "9" * 20):
            with self.assertRaises(ValueError):
                parse_rustic([*base, "--max-file-bytes", bad])
        rootfs = self.rustic_backup_args(Path("/mnt/cocalc"), "rustic-rootfs-backup")
        with self.assertRaises(ValueError):
            parse_rustic([*rootfs, "--max-file-bytes", "40000000000"])

    def test_rustic_backup_excludes_and_reports_oversized_files(self) -> None:
        run_rustic = self.helper_namespace()["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = root / "source"
            (source / "sub").mkdir(parents=True)
            (source / ".snapshots").mkdir()
            (source / "small").write_text("hi", encoding="utf-8")
            limit = 1_000_000_000
            # Sparse files: apparent size only, no disk usage.
            make_sparse_file(source / "at-limit", limit)
            make_sparse_file(source / "sub" / "huge sparse\nname", limit + 1)
            make_sparse_file(source / ".snapshots" / "ignored", limit * 2)
            fake_rustic, invocation = self.write_rustic_fixture(root)
            stderr = io.StringIO()
            with mock.patch("sys.stderr", stderr):
                run_rustic(
                    self.rustic_backup_args(
                        root, "rustic-project-backup", "--max-file-bytes", str(limit)
                    ),
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )
            args = invocation.read_text(encoding="utf-8").split("\n")
            self.assertEqual(
                args[args.index("--exclude-larger-than") + 1], str(limit)
            )
            marker, _, payload = stderr.getvalue().strip().partition(" ")
            self.assertEqual(marker, "COCALC_BACKUP_OVERSIZED_FILES")
            report = json.loads(payload)
            self.assertEqual(
                report,
                {
                    "max_file_bytes": limit,
                    "count": 1,
                    "files": [{"path": "sub/huge sparse\nname", "size": limit + 1}],
                },
            )
            description = args[args.index("--description") + 1]
            self.assertTrue(description.startswith("COCALC_BACKUP_OVERSIZED_FILES "))

    def test_rustic_project_backup_without_limit_skips_nothing(self) -> None:
        run_rustic = self.helper_namespace()["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            (root / "source" / "small").write_text("hi", encoding="utf-8")
            make_sparse_file(root / "source" / "huge", 200 * 1000**3)
            fake_rustic, invocation = self.write_rustic_fixture(root)
            stderr = io.StringIO()
            with mock.patch("sys.stderr", stderr):
                run_rustic(
                    self.rustic_backup_args(root, "rustic-project-backup"),
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )
            args = invocation.read_text(encoding="utf-8").split("\n")
            self.assertNotIn("--exclude-larger-than", args)
            self.assertNotIn("--description", args)
            self.assertEqual(stderr.getvalue(), "")

    HOLE_AWARE = {"hole_aware_backup": True, "sparse_required_restore": True}

    def test_hole_aware_rustic_backs_up_sparse_files_to_the_ceiling(self) -> None:
        namespace = self.helper_namespace()
        run_rustic = namespace["run_rustic"]
        ceiling = namespace["RUSTIC_BACKUP_CEILING_MAX_FILE_BYTES"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = root / "source"
            source.mkdir()
            limit = 1_000_000_000
            # over the quota-derived limit, but sparse: backed up
            make_sparse_file(source / "sparse", limit + 1)
            # over the ceiling: still skipped and reported
            make_sparse_file(source / "huge", ceiling + 1)
            fake_rustic, invocation = self.write_rustic_fixture(root, self.HOLE_AWARE)
            stderr = io.StringIO()
            with mock.patch("sys.stderr", stderr):
                run_rustic(
                    self.rustic_backup_args(
                        root, "rustic-project-backup", "--max-file-bytes", str(limit)
                    ),
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )
            args = invocation.read_text(encoding="utf-8").split("\n")
            self.assertEqual(args[0], "-P")
            self.assertEqual(
                args[args.index("--exclude-larger-than") + 1], str(ceiling)
            )
            report = json.loads(stderr.getvalue().strip().partition(" ")[2])
            self.assertEqual(report["max_file_bytes"], ceiling)
            self.assertEqual(
                report["files"], [{"path": "huge", "size": ceiling + 1}]
            )

    def test_backup_limit_follows_the_capability(self) -> None:
        namespace = self.helper_namespace()
        limit = namespace["backup_max_file_bytes"]
        ceiling = namespace["RUSTIC_BACKUP_CEILING_MAX_FILE_BYTES"]
        self.assertEqual(limit(5, {"hole_aware_backup": True}), ceiling)
        self.assertEqual(limit(5, {}), 5)
        # only an explicit true counts
        self.assertEqual(limit(5, {"hole_aware_backup": "yes"}), 5)
        self.assertIsNone(limit(None, {"hole_aware_backup": True}))

    def test_capabilities_of_old_or_broken_builds_are_empty(self) -> None:
        capabilities = self.helper_namespace()["rustic_capabilities"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            old, _ = self.write_rustic_fixture(root)
            self.assertEqual(capabilities(str(old), {}), {})
            garbage = root / "garbage"
            garbage.write_text("#!/bin/sh\necho not-json\n", encoding="utf-8")
            garbage.chmod(0o755)
            self.assertEqual(capabilities(str(garbage), {}), {})
            self.assertEqual(capabilities(str(root / "missing"), {}), {})
            (root / "new").mkdir()
            new, _ = self.write_rustic_fixture(root / "new", self.HOLE_AWARE)
            self.assertEqual(capabilities(str(new), {}), self.HOLE_AWARE)

    def rustic_restore(self, root: Path, capabilities: dict | None) -> list[str]:
        """The rustic argv of a confined project restore."""
        (root / "dest").mkdir()
        fake_rustic, _invocation = self.write_rustic_fixture(root, capabilities)
        namespace = self.helper_namespace()
        namespace["runtime_user_ids"] = lambda *_args: (os.getuid(), os.getgid())
        calls = []
        # Root hands the profile to the runtime group; not as a test user.
        with mock.patch.object(namespace["os"], "fchown"):
            namespace["run_rustic"](
                [
                    "rustic-project-restore",
                    "--root", str(root),
                    "--path", "dest",
                    "--profile-root", str(root),
                    "--profile-path", "profile.toml",
                    "--snapshot", "backup-id:data",
                ],
                allowed_roots={str(root)},
                rustic_candidates=[str(fake_rustic)],
                profile_run_dir=str(root / "run"),
                profile_run_dir_uid=os.getuid(),
                confined=self.fake_confined(calls),
            )
        return calls[0][0]

    def test_restore_is_sparse_where_rustic_supports_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            args = self.rustic_restore(Path(tmpdir), self.HOLE_AWARE)
            restore = args.index("restore")
            self.assertEqual(
                args[restore + 1 : restore + 3], ["--sparse", "by-content-required"]
            )
        with tempfile.TemporaryDirectory() as tmpdir:
            # an old build doesn't know the option: restore as before
            args = self.rustic_restore(Path(tmpdir), None)
            self.assertNotIn("--sparse", args)

    def test_oversized_scan_uses_the_backup_limit_of_the_installed_rustic(self) -> None:
        run = self.helper_run()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            limit = 1_000_000_000
            make_sparse_file(root / "source" / "sparse", limit + 1)
            scan = [
                "scan-oversized-files",
                "--root", str(root),
                "--path", "source",
                "--max-file-bytes", str(limit),
            ]
            for capabilities, count in ((None, 1), (self.HOLE_AWARE, 0)):
                (root / "bin").mkdir(exist_ok=True)
                fake_rustic, _ = self.write_rustic_fixture(root / "bin", capabilities)
                stdout = io.StringIO()
                with mock.patch("sys.stdout", stdout):
                    run(scan, allowed_roots={str(root)}, rustic_candidates=[str(fake_rustic)])
                self.assertEqual(json.loads(stdout.getvalue())["count"], count)

    def test_preserving_copy_keeps_holes(self) -> None:
        namespace = self.helper_namespace()
        namespace["runtime_user_ids"] = lambda *_args: (os.getuid(), os.getgid())
        self.assertIn("--sparse", namespace["CONFINED_RSYNC"])
        calls = []

        def real_rsync(argv, binds, **_kwargs):
            # The helper's own rsync argv, run on the bound directories;
            # --super is dropped when not root (no chowns), as elsewhere.
            calls.append(argv)
            paths = {target: os.readlink(f"/proc/self/fd/{fd}") for fd, target, _w in binds}
            mapped = []
            for arg in argv:
                for target, path in paths.items():
                    if arg == target or arg.startswith(target + "/"):
                        arg = path + arg[len(target):]
                        break
                if arg == "--super" and os.geteuid() != 0:
                    continue
                mapped.append(arg)
            return subprocess.run(mapped, check=False).returncode

        run = functools.partial(namespace["run"], confined=real_rsync)
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            (root / "dest").mkdir()
            sparse = root / "source" / "sparse"
            make_sparse_file(sparse, 256 * 1024**2)
            with open(sparse, "r+b") as f:
                f.seek(100 * 1024**2)
                f.write(b"data")
            run(
                [
                    "copy-tree-preserve",
                    "--root", str(root),
                    "--path", "source",
                    "--dest-root", str(root),
                    "--dest", "dest",
                ],
                allowed_roots={str(root)},
            )
            copy = root / "dest" / "sparse"
            self.assertEqual(copy.read_bytes(), sparse.read_bytes())
            # 256 MiB apparent; a dense copy would allocate all of it
            self.assertLess(copy.stat().st_blocks * 512, 16 * 1024**2)

    def test_rootfs_backup_rejects_oversized_files(self) -> None:
        run_rustic = self.helper_namespace()["run_rustic"]
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "source").mkdir()
            make_sparse_file(root / "source" / "huge", 100 * 1000**3 + 1)
            fake_rustic, invocation = self.write_rustic_fixture(root)
            with self.assertRaisesRegex(ValueError, "larger than the backup limit"):
                run_rustic(
                    self.rustic_backup_args(root, "rustic-rootfs-backup"),
                    allowed_roots={str(root)},
                    rustic_candidates=[str(fake_rustic)],
                    profile_run_dir=str(root / "run"),
                    profile_run_dir_uid=os.getuid(),
                )
            self.assertFalse(invocation.exists())

    def run_scan(self, root: Path, *extra: str) -> dict:
        run_scan = self.helper_namespace()["run_scan_oversized_files"]
        stdout = io.StringIO()
        with mock.patch("sys.stdout", stdout):
            run_scan(
                [
                    "scan-oversized-files",
                    "--root", str(root),
                    "--path", "project",
                    "--max-file-bytes", "1000000000",
                    *extra,
                ],
                allowed_roots={str(root)},
            )
        return json.loads(stdout.getvalue())

    def test_scan_oversized_files_whole_project_and_subpaths(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            project = root / "project"
            (project / "a" / "deep").mkdir(parents=True)
            (project / "b").mkdir()
            (project / ".snapshots").mkdir()
            make_sparse_file(project / "a" / "deep" / "big", 2_000_000_000)
            make_sparse_file(project / "b" / "big", 3_000_000_000)
            make_sparse_file(project / "b" / "exact", 1_000_000_000)
            make_sparse_file(project / ".snapshots" / "big", 3_000_000_000)
            make_sparse_file(project / "top", 4_000_000_000)
            (project / "link").symlink_to(project / "top")
            (project / "a" / "escape").symlink_to("/")

            everything = self.run_scan(root)
            self.assertEqual(everything["count"], 3)
            self.assertEqual(
                sorted(f["path"] for f in everything["files"]),
                ["a/deep/big", "b/big", "top"],
            )

            selected = self.run_scan(
                root, "--subpath", "a", "--subpath", "top", "--subpath", "link"
            )
            self.assertEqual(
                sorted(
                    (f["path"], f["size"]) for f in selected["files"]
                ),
                [("a/deep/big", 2_000_000_000), ("top", 4_000_000_000)],
            )
            self.assertEqual(selected["count"], 2)

            with self.assertRaises(ValueError):
                self.run_scan(root, "--subpath", "../project")
            # Symlinked directories inside a subpath are never followed.
            self.assertEqual(
                self.run_scan(root, "--subpath", "a/escape/etc")["count"], 0
            )
            with self.assertRaises(FileNotFoundError):
                self.run_scan(root, "--subpath", "missing")

    def scan_tree(self, root: Path, **kwargs) -> dict:
        namespace = kwargs.pop("namespace", None) or self.helper_namespace()
        fd = os.open(root, namespace["O_PATH"] | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            return namespace["scan_oversized_files"](
                fd,
                max_file_bytes=kwargs.pop("max_file_bytes", 1_000_000_000),
                one_file_system=kwargs.pop("one_file_system", True),
                deadline=kwargs.pop("deadline", time.monotonic() + 60),
                **kwargs,
            )
        finally:
            os.close(fd)

    def test_scan_oversized_files_runs_the_walker_not_find(self) -> None:
        # find judged directories by (device, inode) and failed on a loop
        # that does not exist when OverlayFS (xino=off) gave a directory its
        # ancestor's inode number. The walker, supervised like find was, runs
        # in an isolated Python: its working directory is the user's tree.
        namespace = self.helper_namespace()
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "etc" / "X11" / "fonts" / "Type1").mkdir(parents=True)
            make_sparse_file(root / "etc" / "X11" / "fonts" / "Type1" / "big", 2_000_000_000)
            make_sparse_file(root / "odd\nname", 3_000_000_000)
            (root / "os.py").write_text("raise SystemExit('imported from the tree')\n")
            supervised = mock.Mock(wraps=namespace["run_supervised"])
            with mock.patch.dict(namespace, {"run_supervised": supervised}):
                report = self.scan_tree(root, namespace=namespace)
            args = supervised.call_args.args[0]
            self.assertNotIn("find", args)
            self.assertEqual(args[1:4], ["-I", "-S", "-c"])
            self.assertEqual(
                sorted((f["path"], f["size"]) for f in report["files"]),
                [("etc/X11/fonts/Type1/big", 2_000_000_000), ("odd\nname", 3_000_000_000)],
            )

    def test_scan_oversized_files_deadline_and_depth(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "f").touch()
            # An already spent (shared) deadline: nothing more is started.
            with self.assertRaisesRegex(ValueError, "deadline exceeded; not starting"):
                self.scan_tree(root, deadline=time.monotonic() - 1)
        with tempfile.TemporaryDirectory() as tmpdir:
            deep = Path(tmpdir)
            depth = self.helper_namespace()["OVERSIZED_SCAN_MAX_DEPTH"]
            fd = os.open(deep, os.O_RDONLY | os.O_DIRECTORY)
            try:
                # Created relative to each level: the full path is too long.
                for _ in range(depth + 1):
                    os.mkdir("d", dir_fd=fd)
                    child = os.open("d", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
                    os.close(fd)
                    fd = child
            finally:
                os.close(fd)
            with self.assertRaisesRegex(ValueError, "unable to scan"):
                self.scan_tree(deep)

    def run_changed_since(self, root: Path, since_ns: int, path: str = "project") -> dict:
        run_scan = self.helper_namespace()["run_scan_changed_since"]
        stdout = io.StringIO()
        with mock.patch("sys.stdout", stdout):
            run_scan(
                [
                    "scan-changed-since",
                    "--root", str(root),
                    "--path", path,
                    "--since-ns", str(since_ns),
                ],
                allowed_roots={str(root)},
            )
        return json.loads(stdout.getvalue())

    def test_scan_changed_since(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            project = root / "project"
            (project / "a" / "deep").mkdir(parents=True)
            (project / ".snapshots" / "old").mkdir(parents=True)
            (project / "a" / "deep" / "file").write_text("x")
            (project / "gone").write_text("x")
            (project / "mode").write_text("x")
            (project / "forged").write_text("x")
            # An access time older than the mtime: relatime would update it.
            os.utime(project / "a", (0, os.stat(project / "a").st_mtime))
            time.sleep(0.05)
            since = time.time_ns()
            time.sleep(0.05)
            self.assertEqual(
                self.run_changed_since(root, since),
                {
                    "since_ns": since,
                    "paths": [],
                    "truncated": False,
                    "foreign_filesystem": False,
                },
            )
            # Looking writes no access time (O_NOATIME).
            self.assertEqual(os.stat(project / "a").st_atime, 0)
            # Creating and deleting snapshots is not a change to the files.
            (project / ".snapshots" / "new").mkdir()
            (project / ".snapshots" / "old").rmdir()
            self.assertEqual(self.run_changed_since(root, since)["paths"], [])
            # A write deep down; a delete, seen on its directory; a chmod; and
            # an mtime set back, which cannot set back the ctime.
            (project / "a" / "deep" / "file").write_text("y")
            (project / "gone").unlink()
            os.chmod(project / "mode", 0o600)
            os.utime(project / "forged", (0, 0))
            # A new symlink is a change, but it is never followed.
            (project / "a" / "escape").symlink_to("/")
            report = self.run_changed_since(root, since)
            self.assertEqual(
                sorted(report["paths"]),
                [".", "a", "a/deep/file", "a/escape", "forged", "mode"],
            )
            self.assertFalse(report["truncated"])
            # Only the first CHANGED_SINCE_MAX_PATHS paths are listed.
            limit = self.helper_namespace()["CHANGED_SINCE_MAX_PATHS"]
            for i in range(limit + 10):
                (project / f"n{i}").touch()
            report = self.run_changed_since(root, since)
            self.assertEqual(len(report["paths"]), limit)
            self.assertTrue(report["truncated"])
            for bad in ("", "-1", "12a", "1" * 21):
                with self.assertRaisesRegex(ValueError, "invalid --since-ns"):
                    self.run_changed_since(root, bad)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                self.run_changed_since(root, since, path="../project")

    def test_scan_changed_since_runtime_directory(self) -> None:
        # A file deleted next to the runtime's log shows only as the
        # directory's change, reported along with the log.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            runtime = root / "project" / ".cache" / "cocalc" / "project"
            runtime.mkdir(parents=True)
            (runtime / "log").write_text("x")
            (runtime / "important").write_text("x")
            time.sleep(0.05)
            since = time.time_ns()
            time.sleep(0.05)
            (runtime / "log").write_text("y")
            (runtime / "important").unlink()
            self.assertEqual(
                sorted(self.run_changed_since(root, since)["paths"]),
                [".cache/cocalc/project", ".cache/cocalc/project/log"],
            )

    @unittest.skipUnless(shutil.which("btrfs"), "needs btrfs-progs")
    def test_scan_changed_since_nested_subvolume(self) -> None:
        # Changes below a nested subvolume or mount move neither the ctimes the
        # walk sees nor the project's generation: it can't tell.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            project = root / "project"
            project.mkdir()
            nested = project / "nested"
            created = subprocess.run(
                ["btrfs", "subvolume", "create", str(nested)],
                capture_output=True,
            )
            if created.returncode != 0:
                self.skipTest("cannot create a btrfs subvolume here")
            try:
                time.sleep(0.05)
                since = time.time_ns()
                time.sleep(0.05)
                (nested / "file").write_text("x")
                report = self.run_changed_since(root, since)
                self.assertTrue(report["foreign_filesystem"])
            finally:
                subprocess.run(
                    ["btrfs", "subvolume", "delete", str(nested)],
                    capture_output=True,
                )

    def test_scan_stops_and_nothing_follows_when_caller_is_killed(self) -> None:
        # Killing sudo during the scan stops the walk, and the helper starts
        # no Rustic afterwards (it once took the new parent for its caller).
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            tree = tmp / "tree"
            tree.mkdir()
            walker_pid = tmp / "walker.pid"
            rustic_ran = tmp / "rustic.ran"
            script = tmp / "helper.py"
            walk = (
                "import os, time; "
                f"open({str(walker_pid)!r}, 'w').write(str(os.getpid())); "
                "time.sleep(60)"
            )
            script.write_text(
                "import os, sys, time\n"
                f"sys.path.insert(0, {str(Path(bootstrap.__file__).parent)!r})\n"
                "import bootstrap\n"
                "ns = {'__name__': 'helper'}\n"
                "exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, ns)\n"
                # A walk that takes long: records its pid, then waits.
                f"ns['OVERSIZED_WALK_PROGRAM'] = {walk!r}\n"
                f"fd = os.open({str(tree)!r}, ns['O_PATH'] | os.O_DIRECTORY)\n"
                "deadline = time.monotonic() + 60\n"
                "try:\n"
                "    ns['scan_oversized_files'](fd, max_file_bytes=1, one_file_system=True, deadline=deadline)\n"
                "finally:\n"
                f"    ns['run_supervised'](['sh', '-c', 'touch {rustic_ran}; exec sleep 60'], deadline=deadline)\n",
                encoding="utf-8",
            )
            # sh stands in for sudo: the caller the helper must not outlive.
            caller = subprocess.Popen(
                ["sh", "-c", f"{sys.executable} {script} & wait"],
                start_new_session=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                started = time.monotonic() + 15
                while not walker_pid.exists() or not walker_pid.read_text().strip():
                    if time.monotonic() > started:
                        self.fail("the walk did not start")
                    time.sleep(0.05)
                walker = int(walker_pid.read_text())
                os.kill(caller.pid, 9)
                caller.wait()
                self.assertTrue(self.wait_for_exit(walker))
                time.sleep(2)
                self.assertFalse(rustic_ran.exists(), "started a command after the caller died")
            finally:
                try:
                    os.killpg(caller.pid, 9)
                except ProcessLookupError:
                    pass

    def test_supervised_command_stops_at_deadline(self) -> None:
        run_supervised = self.helper_namespace()["run_supervised"]
        started = time.monotonic()
        with self.assertRaisesRegex(ValueError, "deadline exceeded"):
            run_supervised(["sleep", "30"], deadline=time.monotonic() + 0.5)
        self.assertLess(time.monotonic() - started, 5)

    def wait_for_exit(self, pid: int, timeout: float = 15) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            except FileNotFoundError:
                return True
            if state == "Z":
                return True
            time.sleep(0.1)
        return False

    def start_supervisor_child(self, tmp: Path, *, wrap_in_caller: bool):
        pidfile = tmp / "child.pid"
        script = tmp / "supervisor.py"
        script.write_text(
            "import sys, time\n"
            f"sys.path.insert(0, {str(Path(bootstrap.__file__).parent)!r})\n"
            "import bootstrap\n"
            "ns = {'__name__': 'supervisor'}\n"
            "exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, ns)\n"
            "ns['run_supervised'](\n"
            f"    ['sh', '-c', 'echo $$ > {pidfile}; exec sleep 60'],\n"
            "    deadline=time.monotonic() + 60,\n"
            ")\n",
            encoding="utf-8",
        )
        command = [sys.executable, str(script)]
        if wrap_in_caller:
            # Stands in for sudo: the caller the helper must outlive safely.
            command = ["sh", "-c", f"{sys.executable} {script} & wait"]
        proc = subprocess.Popen(
            command,
            start_new_session=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 15
        while not pidfile.exists() or not pidfile.read_text().strip():
            if time.monotonic() > deadline:
                proc.kill()
                self.fail("supervised child did not start")
            time.sleep(0.05)
        return proc, int(pidfile.read_text())

    def test_supervised_command_stops_when_caller_is_killed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            caller, child = self.start_supervisor_child(
                Path(tmpdir), wrap_in_caller=True
            )
            try:
                os.kill(caller.pid, 9)
                caller.wait()
                self.assertTrue(self.wait_for_exit(child))
            finally:
                try:
                    os.killpg(caller.pid, 9)
                except ProcessLookupError:
                    pass

    def test_supervised_command_dies_with_helper(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            helper, child = self.start_supervisor_child(
                Path(tmpdir), wrap_in_caller=False
            )
            try:
                os.kill(helper.pid, 9)
                helper.wait()
                self.assertTrue(self.wait_for_exit(child))
            finally:
                try:
                    os.kill(child, 9)
                except ProcessLookupError:
                    pass


class ProjectHostStartTest(unittest.TestCase):
    def make_project_host_cfg(self, tmpdir: str) -> bootstrap.BootstrapConfig:
        base = Path(tmpdir)
        runtime_root = base / "runtime"
        current = runtime_root / "current"
        (current / "bundle").mkdir(parents=True)
        (current / "bundle" / "index.js").write_text("", encoding="utf-8")
        (runtime_root / "bin").mkdir(parents=True)
        (runtime_root / "bin" / "ctl").write_text("", encoding="utf-8")
        return replace(
            make_cfg(tmpdir),
            project_host_bundle=bootstrap.BundleSpec(
                "",
                None,
                "",
                str(runtime_root / "bundles"),
                str(current),
                str(current),
                "",
            ),
        )
    def test_start_project_host_runs_ctl_from_runtime_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = self.make_project_host_cfg(tmpdir)
            calls = []
            original_run_cmd = bootstrap.run_cmd
            original_ensure_runtime_user_manager = bootstrap.ensure_runtime_user_manager

            def fake_run_cmd(_cfg, args, desc, **kwargs):
                calls.append((args, desc, kwargs))
                return subprocess.CompletedProcess(args, 0, stdout="")

            try:
                bootstrap.run_cmd = fake_run_cmd
                bootstrap.ensure_runtime_user_manager = lambda _cfg: None
                bootstrap.start_project_host(cfg)
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.ensure_runtime_user_manager = original_ensure_runtime_user_manager

            self.assertEqual(
                [call[1] for call in calls],
                ["project-host stop", "project-host start"],
            )
            self.assertEqual(
                [call[2].get("cwd") for call in calls],
                [cfg.bootstrap_home, cfg.bootstrap_home],
            )

    def test_start_project_host_accepts_running_status_after_failed_start(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = self.make_project_host_cfg(tmpdir)
            calls = []
            original_run_cmd = bootstrap.run_cmd
            original_ensure_runtime_user_manager = bootstrap.ensure_runtime_user_manager

            def fake_run_cmd(_cfg, args, desc, **kwargs):
                calls.append((args, desc, kwargs))
                code = 1 if desc == "project-host start" else 0
                return subprocess.CompletedProcess(args, code, stdout="")

            try:
                bootstrap.run_cmd = fake_run_cmd
                bootstrap.ensure_runtime_user_manager = lambda _cfg: None
                bootstrap.start_project_host(cfg)
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.ensure_runtime_user_manager = original_ensure_runtime_user_manager

            self.assertEqual(
                [call[1] for call in calls],
                [
                    "project-host stop",
                    "project-host start",
                    "project-host status after failed start",
                ],
            )
            self.assertEqual(
                [call[2].get("cwd") for call in calls],
                [cfg.bootstrap_home, cfg.bootstrap_home, cfg.bootstrap_home],
            )


class ProjectIoConfigurationTest(unittest.TestCase):
    def test_standalone_wrapper_configuration_disables_io_enforcement(self) -> None:
        cfg = bootstrap.standalone_privileged_wrapper_config("star-user")

        self.assertEqual(cfg.ssh_user, "star-user")
        self.assertIsNone(cfg.container_runtime_bundle)
        self.assertEqual(cfg.project_io_capacity["provider"], "standalone")
        self.assertEqual(cfg.project_io_policy["mode"], "disabled")
        self.assertEqual(cfg.project_io_policy["profile"], "unconfigured")
        self.assertTrue(cfg.allow_loopback_rustic_rest)

    def test_standalone_wrapper_configuration_requires_runtime_user(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "must not be empty"):
            bootstrap.standalone_privileged_wrapper_config("  ")

    def test_derives_managed_policy_from_existing_capacity_metadata(self) -> None:
        policy = bootstrap.build_project_io_policy(
            {
                "version": 1,
                "provider": "gcp",
                "targets": [
                    {
                        "mountpoint": "/mnt/cocalc",
                        "discovery": "btrfs",
                        "disk_type": "balanced",
                        "required": True,
                    }
                ],
            }
        )
        self.assertEqual(policy["mode"], "enforce")
        self.assertEqual(policy["capacity"]["mode"], "gcp-pd-balanced")
        self.assertEqual(
            policy["profile"], "gcp-pd-balanced-btrfs-headroom"
        )
        self.assertEqual(policy["leafClasses"]["premium"]["wiops"], 750)

    def test_fails_safe_for_unsupported_capacity_metadata(self) -> None:
        policy = bootstrap.build_project_io_policy(
            {
                "version": 1,
                "provider": "gcp",
                "targets": [{"disk_type": "ssd"}],
            }
        )
        self.assertEqual(policy["mode"], "disabled")
        self.assertEqual(policy["capacity"]["mode"], "static")

    def test_replaces_managed_policy_and_preserves_local_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            policy_path = Path(tmpdir) / "policy.json"
            override_path = Path(tmpdir) / "override.json"
            capacity_path = Path(tmpdir) / "capacity.json"
            policy_path.write_text('{"mode":"disabled"}\n', encoding="utf-8")
            override_text = '{"mode":"observe"}\n'
            override_path.write_text(override_text, encoding="utf-8")
            original_chown = bootstrap.os.chown
            try:
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.write_project_io_configuration(
                    cfg,
                    policy_path=policy_path,
                    override_path=override_path,
                    capacity_path=capacity_path,
                )
            finally:
                bootstrap.os.chown = original_chown

            self.assertEqual(
                json.loads(policy_path.read_text()), cfg.project_io_policy
            )
            self.assertEqual(
                json.loads(capacity_path.read_text()), cfg.project_io_capacity
            )
            self.assertEqual(override_path.read_text(), override_text)
            self.assertEqual(override_path.stat().st_mode & 0o777, 0o600)

    def test_archives_legacy_managed_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            policy_path = Path(tmpdir) / "policy.json"
            override_path = Path(tmpdir) / "override.json"
            capacity_path = Path(tmpdir) / "capacity.json"
            override_path.write_text(
                json.dumps(bootstrap.LEGACY_MANAGED_PROJECT_IO_OVERRIDE),
                encoding="utf-8",
            )
            original_chown = bootstrap.os.chown
            try:
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.write_project_io_configuration(
                    cfg,
                    policy_path=policy_path,
                    override_path=override_path,
                    capacity_path=capacity_path,
                )
            finally:
                bootstrap.os.chown = original_chown

            retired_path = override_path.with_name(
                f"{override_path.name}.retired-gcp-pd-balanced-size-formula-2026-07-24"
            )
            self.assertFalse(override_path.exists())
            self.assertEqual(
                json.loads(retired_path.read_text()),
                bootstrap.LEGACY_MANAGED_PROJECT_IO_OVERRIDE,
            )
            self.assertEqual(retired_path.stat().st_mode & 0o777, 0o600)


class BootstrapSharedScratchTest(unittest.TestCase):
    def test_reconcile_mounts_scratch_before_containment(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), shared_scratch_enabled=True)
            events: list[str] = []
            originals = {}

            def patch(name: str) -> None:
                originals[name] = getattr(bootstrap, name)
                setattr(
                    bootstrap,
                    name,
                    lambda _cfg, name=name: events.append(name),
                )

            names = [
                "ensure_cocalc_mount",
                "setup_shared_scratch",
                "ensure_btrfs_data",
                "reconcile_bees_runtime_policy",
                "reconcile_project_network_limits",
                "reconcile_project_io_policy",
                "reconcile_host_service_cgroup",
            ]
            try:
                for name in names:
                    patch(name)
                bootstrap.reconcile_storage_and_containment(cfg)
            finally:
                for name, original in originals.items():
                    setattr(bootstrap, name, original)

            self.assertEqual(events, names)

    def test_setup_shared_scratch_formats_mounts_and_records_fstab(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            device = Path(tmpdir) / "scratch-device"
            device.touch()
            mount = Path(tmpdir) / "mnt" / "scratch"
            cfg = replace(
                make_cfg(tmpdir),
                shared_scratch_enabled=True,
                shared_scratch_devices=str(device),
                shared_scratch_mount=str(mount),
            )
            run_calls = []
            best_effort_calls = []
            fstab_lines = []
            chmod_calls = []

            original_check_output = subprocess.check_output
            original_run_cmd = bootstrap.run_cmd
            original_run_best_effort = bootstrap.run_best_effort
            original_update_fstab = bootstrap.update_fstab
            original_chmod = os.chmod
            original_log_line = bootstrap.log_line

            def fake_check_output(args, text=False, **_kwargs):
                if args[:4] == ["lsblk", "-nr", "-o", "MOUNTPOINT"]:
                    return "" if text else b""
                if args[:4] == ["lsblk", "-nb", "-o", "SIZE"]:
                    value = str(200 * 1024 * 1024 * 1024) + "\n"
                    return value if text else value.encode()
                if args[:3] == ["lsblk", "-no", "FSTYPE"]:
                    return "" if text else b""
                if args[:5] == ["blkid", "-s", "UUID", "-o", "value"]:
                    return "scratch-uuid\n" if text else b"scratch-uuid\n"
                return original_check_output(args, text=text, **_kwargs)

            try:
                subprocess.check_output = fake_check_output
                bootstrap.run_cmd = lambda _cfg, args, desc, **_kwargs: run_calls.append(
                    (args, desc)
                )
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc, **_kwargs: best_effort_calls.append(
                        (args, desc)
                    )
                )
                bootstrap.update_fstab = lambda line, **_kwargs: fstab_lines.append(
                    line
                )
                os.chmod = lambda path, mode: chmod_calls.append((path, mode))
                bootstrap.log_line = lambda *_args, **_kwargs: None

                bootstrap.setup_shared_scratch(cfg)
            finally:
                subprocess.check_output = original_check_output
                bootstrap.run_cmd = original_run_cmd
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.update_fstab = original_update_fstab
                os.chmod = original_chmod
                bootstrap.log_line = original_log_line

            self.assertIn(
                (["mkfs.ext4", "-F", str(device)], "mkfs.ext4 shared scratch"),
                run_calls,
            )
            self.assertIn(
                (["mount", str(device), str(mount)], "mount shared scratch disk"),
                run_calls,
            )
            self.assertEqual(
                fstab_lines,
                [f"UUID=scratch-uuid {mount} ext4 defaults,nofail 0 2 # cocalc-scratch"],
            )
            self.assertIn(
                (["resize2fs", str(device)], "resize shared scratch filesystem"),
                best_effort_calls,
            )
            self.assertEqual(chmod_calls, [(str(mount), 0o1777)])


def bootstrap_runtime_helper_names() -> list[str]:
    return [
        "ctl",
        "start-project-host",
        "logs",
        "acp-status",
        "acp-logs",
        "logs-cf",
        "ctl-cf",
    ]



class BootstrapStateRootTest(unittest.TestCase):
    """Finding 017: bootstrap state is root's alone; the old state dir under
    the runtime user's data dir is retired only if it looks untouched."""

    def setUp(self) -> None:
        self.state = tempfile.mkdtemp(prefix="bootstrap-state-test-")
        self.data = tempfile.mkdtemp(prefix="bootstrap-data-test-")
        self.saved = (bootstrap.BOOTSTRAP_STATE_ROOT, bootstrap.DATA_ROOT)
        bootstrap.BOOTSTRAP_STATE_ROOT = self.state
        bootstrap.DATA_ROOT = self.data
        self.logged: list[str] = []
        self.log_patch = mock.patch.object(
            bootstrap, "log_line", lambda _cfg, line: self.logged.append(line)
        )
        self.log_patch.start()

    def tearDown(self) -> None:
        self.log_patch.stop()
        bootstrap.BOOTSTRAP_STATE_ROOT, bootstrap.DATA_ROOT = self.saved
        shutil.rmtree(self.state, ignore_errors=True)
        shutil.rmtree(self.data, ignore_errors=True)

    def cfg(self, tmpdir: str, *, new_root: bool = True):
        cfg = make_cfg(tmpdir)
        if new_root:
            cfg = replace(cfg, bootstrap_dir=os.path.join(self.state, "bootstrap"))
        return cfg

    def old_tree(self) -> Path:
        old = Path(self.data) / ".host-bootstrap"
        (old / "bootstrap").mkdir(parents=True)
        (old / "tmp").mkdir()
        (old / "bootstrap" / "bootstrap.py").write_text("print()\n")
        (old / "bootstrap" / "bootstrap-desired-state.json").write_text("{}")
        for d in (old, old / "bootstrap", old / "tmp"):
            d.chmod(0o755)
        return old

    def as_root(self):
        return mock.patch.object(bootstrap.os, "geteuid", lambda: 0)

    def test_root_only_state_paths(self) -> None:
        self.assertTrue(bootstrap.in_root_only_bootstrap_state(self.state))
        self.assertTrue(
            bootstrap.in_root_only_bootstrap_state(os.path.join(self.state, "bootstrap"))
        )
        self.assertFalse(bootstrap.in_root_only_bootstrap_state(self.state + "-x"))
        self.assertFalse(
            bootstrap.in_root_only_bootstrap_state("/mnt/cocalc/data/.host-bootstrap")
        )

    def test_state_in_the_root_only_root_is_not_handed_to_the_bootstrap_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                self.cfg(tmpdir),
                bootstrap_tmp=os.path.join(self.state, "tmp"),
                log_file=os.path.join(self.state, "bootstrap", "bootstrap.log"),
            )
            chowned: list[list[str]] = []
            with mock.patch.object(
                bootstrap,
                "chown_paths_best_effort",
                lambda _cfg, _owner, paths, _desc, **_kw: chowned.append(list(paths)),
            ):
                bootstrap.ensure_bootstrap_paths(cfg)
            self.assertEqual(chowned, [[cfg.bootstrap_root]])

    def test_old_style_state_is_still_handed_over(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = self.cfg(tmpdir, new_root=False)
            chowned: list[list[str]] = []
            with mock.patch.object(
                bootstrap,
                "chown_paths_best_effort",
                lambda _cfg, _owner, paths, _desc, **_kw: chowned.append(list(paths)),
            ):
                bootstrap.ensure_bootstrap_paths(cfg)
            self.assertIn(cfg.bootstrap_dir, chowned[0])

    def test_writes_the_root_only_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            shutil.rmtree(self.state)
            with self.as_root(), mock.patch.object(bootstrap.os, "fchown"):
                bootstrap.ensure_root_bootstrap_done_marker(self.cfg(tmpdir))
            marker = Path(self.state) / ".bootstrap_done"
            self.assertTrue(marker.is_file())
            self.assertEqual(stat.S_IMODE(marker.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(Path(self.state).stat().st_mode), 0o700)

    def test_marker_refuses_a_symlinked_state_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            elsewhere = Path(tmpdir) / "elsewhere"
            elsewhere.mkdir()
            shutil.rmtree(self.state)
            os.symlink(elsewhere, self.state)
            with self.as_root(), self.assertRaises(bootstrap.UnsafeRuntimePath):
                bootstrap.ensure_root_bootstrap_done_marker(self.cfg(tmpdir))
            self.assertEqual(list(elsewhere.iterdir()), [])
            os.unlink(self.state)

    def test_first_boot_writes_only_the_root_only_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            legacy = os.path.join(tmpdir, "var-lib-cocalc", ".bootstrap_done")
            in_data = os.path.join(self.data, ".bootstrap_done")
            cfg = replace(self.cfg(tmpdir), bootstrap_done_paths=[in_data, legacy])
            with mock.patch.object(bootstrap, "ensure_root_bootstrap_done_marker") as root_marker:
                bootstrap.mark_bootstrap_done(cfg)
            root_marker.assert_called_once()
            self.assertFalse(os.path.exists(legacy))
            self.assertFalse(os.path.exists(in_data))

    def problem(
        self,
        *,
        runtime_uid: int = -1,
        runtime_gid: int = -1,
        admin: set[int] | None = None,
    ):
        fd = os.open(
            os.path.join(self.data, ".host-bootstrap"),
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
        )
        try:
            return bootstrap.old_bootstrap_state_problem(
                fd,
                runtime_uid,
                runtime_gid,
                admin if admin is not None else {os.getuid()},
            )
        finally:
            os.close(fd)

    def test_old_tree_shape(self) -> None:
        old = self.old_tree()
        self.assertIsNone(self.problem())
        self.assertIn("runtime user", self.problem(runtime_uid=os.getuid()))
        self.assertIn("owned by uid", self.problem(admin={0}))
        # the top's own group counts, not only its children's
        self.assertEqual(
            self.problem(runtime_gid=os.getgid()), "its group is the runtime user's"
        )
        old.chmod(0o775)
        self.assertEqual(self.problem(), "writable by group or others")
        old.chmod(0o755)
        (old / "tmp").chmod(0o777)
        self.assertIn("tmp is writable by group or others", self.problem())
        (old / "tmp").chmod(0o755)
        (old / "bootstrap" / "json.py").write_text("x")
        self.assertEqual(self.problem(), "unexpected entry bootstrap/json.py")
        (old / "bootstrap" / "json.py").unlink()
        (old / "bootstrap" / "__pycache__").mkdir()
        self.assertEqual(self.problem(), "unexpected entry bootstrap/__pycache__")
        (old / "bootstrap" / "__pycache__").rmdir()
        os.symlink("/etc/hostname", old / "bootstrap" / "bootstrap.log")
        self.assertEqual(self.problem(), "bootstrap/bootstrap.log is not a regular file")
        (old / "bootstrap" / "bootstrap.log").unlink()
        # an interrupted atomic write is still bootstrap's own
        (old / "bootstrap" / ".bootstrap-state.json.ab12_xyz.tmp").write_text("{}")
        self.assertIsNone(self.problem())

    def test_the_layout_found_on_prod_passes(self) -> None:
        # names and modes from us-south-1 (finding-008/host-bootstrap-names-20261101.txt)
        old = Path(self.data) / ".host-bootstrap"
        (old / "bootstrap").mkdir(parents=True)
        (old / "tmp").mkdir()
        for name, mode in (
            ("bootstrap-desired-state.json", 0o644),
            ("bootstrap-host-facts.json", 0o644),
            ("bootstrap-state.json", 0o644),
            ("bootstrap.lock", 0o600),
            ("bootstrap.log", 0o644),
            ("bootstrap.payload.sh", 0o700),
            ("bootstrap.py", 0o755),
            ("bootstrap.py.sha256", 0o644),
        ):
            (old / "bootstrap" / name).write_text("x")
            (old / "bootstrap" / name).chmod(mode)
        old.chmod(0o755)
        (old / "bootstrap").chmod(0o700)
        (old / "tmp").chmod(0o755)
        self.assertIsNone(self.problem())

    def test_only_the_old_bootstrap_layout_passes(self) -> None:
        old = self.old_tree()
        (old / "private-release-r1").mkdir()
        self.assertEqual(self.problem(), "unexpected entries ['private-release-r1']")
        (old / "private-release-r1").rmdir()
        (old / "tmp" / "download.tar.xz").write_text("x")
        self.assertEqual(self.problem(), "unexpected entry tmp/download.tar.xz")
        (old / "tmp" / "download.tar.xz").unlink()
        (old / "bootstrap" / "bootstrap.py").unlink()
        self.assertEqual(self.problem(), "no bootstrap/bootstrap.py")

    def test_a_tree_moved_in_before_the_run_is_left_intact(self) -> None:
        # the data dir's owner moves an unrelated admin-owned tree (no runtime
        # ids, nothing writable, no python) to the old name before the run
        other = Path(self.data) / ".host-bootstrap"
        (other / "docs").mkdir(parents=True)
        (other / "docs" / "precious.txt").write_text("keep")
        for d in (other, other / "docs"):
            d.chmod(0o755)
        with tempfile.TemporaryDirectory() as tmpdir:
            self.remove(self.cfg(tmpdir))
        self.assertEqual((other / "docs" / "precious.txt").read_text(), "keep")
        self.assertTrue(
            any("unexpected entries ['docs']" in line for line in self.logged)
        )
        # also one that mimics the layout but lacks bootstrap.py
        shutil.rmtree(other)
        (other / "bootstrap").mkdir(parents=True)
        (other / "bootstrap" / "bootstrap.log").write_text("keep")
        for d in (other, other / "bootstrap"):
            d.chmod(0o755)
        with tempfile.TemporaryDirectory() as tmpdir:
            self.remove(self.cfg(tmpdir))
        self.assertEqual((other / "bootstrap" / "bootstrap.log").read_text(), "keep")

    def remove(self, cfg) -> None:
        user = pwd.struct_passwd(
            (cfg.bootstrap_user, "x", os.getuid(), os.getgid(), "", "/", "/bin/sh")
        )
        with self.as_root(), mock.patch.object(
            bootstrap, "runtime_file_owner", lambda _cfg: (99999, 99999)
        ), mock.patch.object(bootstrap.pwd, "getpwnam", lambda _name: user):
            bootstrap.remove_old_bootstrap_state(cfg)

    def test_removes_an_untouched_old_state_dir(self) -> None:
        old = self.old_tree()
        with tempfile.TemporaryDirectory() as tmpdir:
            self.remove(self.cfg(tmpdir))
        self.assertFalse(old.exists())
        self.assertTrue(any("removed old bootstrap dir" in line for line in self.logged))

    def test_keeps_a_tampered_old_state_dir_and_says_so(self) -> None:
        old = self.old_tree()
        victim = Path(tempfile.mkdtemp()) / "victim"
        victim.write_text("keep")
        os.symlink(victim, old / "bootstrap" / "bootstrap.log")
        with tempfile.TemporaryDirectory() as tmpdir:
            self.remove(self.cfg(tmpdir))
        self.assertTrue(old.is_dir())
        self.assertEqual(victim.read_text(), "keep")
        self.assertTrue(
            any("refusing to remove old bootstrap dir" in line for line in self.logged)
        )

    def test_refuses_a_symlinked_or_non_directory_old_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            elsewhere = Path(tmpdir) / "elsewhere"
            elsewhere.mkdir()
            (elsewhere / "precious").write_text("keep")
            os.symlink(elsewhere, Path(self.data) / ".host-bootstrap")
            self.remove(self.cfg(tmpdir))
            self.assertEqual((elsewhere / "precious").read_text(), "keep")
            os.unlink(Path(self.data) / ".host-bootstrap")
            (Path(self.data) / ".host-bootstrap").write_text("a file")
            self.remove(self.cfg(tmpdir))
            self.assertTrue((Path(self.data) / ".host-bootstrap").is_file())
        self.assertEqual(
            sum("refusing to remove old bootstrap dir" in line for line in self.logged), 2
        )

    def test_a_swap_after_the_check_deletes_nothing_outside_the_checked_tree(self) -> None:
        old = self.old_tree()
        moved = Path(self.data) / "moved-aside"
        real_check = bootstrap.old_bootstrap_state_problem

        def check_then_swap(*args):
            problem = real_check(*args)
            # the runtime user swaps another directory in under the name
            old.rename(moved)
            old.mkdir()
            (old / "precious").write_text("keep")
            return problem

        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(
            bootstrap, "old_bootstrap_state_problem", check_then_swap
        ):
            self.remove(self.cfg(tmpdir))
        # the swapped-in directory is untouched; only the checked tree was emptied
        self.assertEqual((old / "precious").read_text(), "keep")
        self.assertEqual(list(moved.iterdir()), [])
        self.assertTrue(
            any("replaced while being removed" in line for line in self.logged)
        )

    def test_entries_appearing_during_removal_are_unlinked_not_followed(self) -> None:
        old = self.old_tree()
        victim_dir = Path(tempfile.mkdtemp())
        (victim_dir / "precious").write_text("keep")
        real_remove = bootstrap.remove_dir_contents_at
        injected = []

        def remove_with_injection(fd, dev):
            # after the check passed: entries appear while the tree is removed
            if not injected:
                injected.append(True)
                os.symlink(victim_dir, old / "bootstrap" / "injected-link")
                os.symlink(victim_dir / "precious", old / "tmp" / "injected-file-link")
            return real_remove(fd, dev)

        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(
            bootstrap, "remove_dir_contents_at", remove_with_injection
        ):
            self.remove(self.cfg(tmpdir))
        self.assertTrue(injected)
        self.assertEqual((victim_dir / "precious").read_text(), "keep")
        self.assertFalse(old.exists())

    def test_keeps_the_old_state_dir_while_it_is_still_in_use(self) -> None:
        old = self.old_tree()
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                self.cfg(tmpdir, new_root=False),
                bootstrap_dir=str(old / "bootstrap"),
            )
            self.remove(cfg)
        self.assertTrue(old.is_dir())

    def test_finish_never_fails_the_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(
            bootstrap, "ensure_root_bootstrap_done_marker", side_effect=OSError("boom")
        ), mock.patch.object(
            bootstrap, "remove_old_bootstrap_state", side_effect=RuntimeError("bang")
        ):
            bootstrap.finish_successful_run(self.cfg(tmpdir))
        self.assertEqual(
            sum("failed (ignored)" in line for line in self.logged), 2
        )


class FetchToolsAreAdminOnlyTest(unittest.TestCase):
    def test_fetch_tools_run_bootstrap_as_root_and_not_from_runtime_bin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            bin_dir = Path(tmpdir) / "runtime-root" / "bin"
            bin_dir.mkdir(parents=True)
            (bin_dir / "fetch-tools.sh").write_text("old runtime copy\n")
            RuntimeTreeWriteTest().write_runtime_files(tmpdir, cfg)
            self.assertEqual(sorted(p.name for p in bin_dir.glob("fetch-*")), [])
            admin_bin = Path(cfg.bootstrap_root) / "bin"
            for name, only in (
                ("fetch-project-bundle.sh", "project_bundle"),
                ("fetch-project-host.sh", "project_host_bundle"),
                ("fetch-tools.sh", "tools_bundle"),
            ):
                script = (admin_bin / name).read_text()
                self.assertIn('exec sudo -n "$0" "$@"', script)
                self.assertIn(
                    f'exec python3 -I "{cfg.bootstrap_dir}/bootstrap.py" --bootstrap-dir "{cfg.bootstrap_dir}" --only {only}',
                    script,
                )
                self.assertNotIn("RUNTIME_SCRIPT", script)


class FirstBootKeepsExistingDisksTest(unittest.TestCase):
    """First boot is also what a host with a recreated boot disk and its old
    data disk runs: it must not format or replace existing filesystems."""

    def run_setup_btrfs(self, cfg, fstype: str, *, image_exists: bool = True):
        commands: list[list[str]] = []

        def check_output(args, **_kwargs):
            if args[:3] == ["lsblk", "-no", "FSTYPE"]:
                return fstype + "\n"
            if args[0] == "blkid":
                return "1234-uuid\n"
            raise AssertionError(args)

        with mock.patch.object(
            bootstrap, "run_cmd", lambda _cfg, args, *_a, **_k: commands.append(args)
        ), mock.patch.object(bootstrap, "run_best_effort", lambda *_a, **_k: None), \
            mock.patch.object(bootstrap.subprocess, "check_output", check_output), \
            mock.patch.object(bootstrap, "pick_data_disk", lambda _cfg, devices: devices[0] if devices else None), \
            mock.patch.object(bootstrap, "update_fstab", lambda _line: None), \
            mock.patch.object(bootstrap, "ensure_legacy_btrfs_link", lambda _cfg: None), \
            mock.patch.object(bootstrap.Path, "is_mount", autospec=True, return_value=True), \
            mock.patch.object(bootstrap.Path, "mkdir", autospec=True), \
            mock.patch.object(bootstrap.Path, "exists", autospec=True, return_value=image_exists), \
            mock.patch.object(bootstrap, "log_line", lambda *_a: None):
            bootstrap.setup_btrfs(cfg, 10)
        return commands

    def test_an_existing_btrfs_data_disk_is_not_formatted(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), data_disk_devices="/dev/sdb")
            commands = self.run_setup_btrfs(cfg, "btrfs")
            self.assertFalse(any(c[0].startswith("mkfs") for c in commands))

    def test_a_data_disk_with_another_filesystem_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), data_disk_devices="/dev/sdb")
            with self.assertRaisesRegex(RuntimeError, "refusing to format"):
                self.run_setup_btrfs(cfg, "ext4")

    def test_a_blank_data_disk_is_formatted(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), data_disk_devices="/dev/sdb")
            commands = self.run_setup_btrfs(cfg, "")
            self.assertIn(["mkfs.btrfs", "-f", "/dev/sdb"], commands)

    def test_an_existing_loop_image_is_not_recreated(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), data_disk_devices="")
            commands = self.run_setup_btrfs(cfg, "", image_exists=True)
            self.assertFalse(
                any(c[0] in ("truncate", "mkfs.btrfs") for c in commands), commands
            )

    def run_setup_scratch(self, tmpdir: str, fstype: str):
        cfg = replace(
            make_cfg(tmpdir),
            shared_scratch_enabled=True,
            shared_scratch_devices="/dev/sdc",
            shared_scratch_mount=os.path.join(tmpdir, "scratch"),
        )
        commands: list[list[str]] = []
        with mock.patch.object(
            bootstrap, "run_cmd", lambda _cfg, args, *_a, **_k: commands.append(args)
        ), mock.patch.object(
            bootstrap, "pick_unmounted_or_target_disk", lambda *_a, **_k: "/dev/sdc"
        ), mock.patch.object(
            bootstrap.subprocess, "check_output", lambda *_a, **_k: fstype + "\n"
        ), mock.patch.object(
            bootstrap.Path, "is_mount", autospec=True, return_value=True
        ), mock.patch.object(bootstrap, "log_line", lambda *_a: None):
            try:
                bootstrap.setup_shared_scratch(cfg)
            except RuntimeError as err:
                return commands, err
        return commands, None

    def test_existing_shared_scratch_is_not_formatted(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            commands, err = self.run_setup_scratch(tmpdir, "ext4")
            self.assertFalse(any(c[0].startswith("mkfs") for c in commands))
            commands, err = self.run_setup_scratch(tmpdir, "xfs")
            self.assertIsNotNone(err)
            self.assertFalse(any(c[0].startswith("mkfs") for c in commands))


class RuntimeTreeWriteTest(unittest.TestCase):
    """Root writes into runtime-owned trees go through descriptors, so a
    symlink the runtime user planted is replaced, never written through."""

    def write_runtime_files(self, tmpdir: str, cfg) -> list[str]:
        logged: list[str] = []
        with mock.patch.object(
            bootstrap, "project_host_runtime_root", lambda _cfg: Path(tmpdir) / "runtime-root"
        ), mock.patch.object(
            bootstrap,
            "project_host_rootctl_path",
            lambda _cfg=None: Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl",
        ), mock.patch.object(
            bootstrap, "run_best_effort", lambda *_args, **_kwargs: None
        ), mock.patch.object(
            bootstrap, "log_line", lambda _cfg, line: logged.append(line)
        ):
            bootstrap.write_wrapper(cfg)
            bootstrap.write_helpers(cfg)
        return logged

    def victim(self, tmpdir: str) -> Path:
        victim = Path(tmpdir) / "victim"
        victim.write_text("victim\n", encoding="utf-8")
        victim.chmod(0o600)
        return victim

    def test_a_symlink_at_a_helper_name_is_replaced_not_followed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            victim = self.victim(tmpdir)
            bin_dir = Path(tmpdir) / "runtime-root" / "bin"
            bin_dir.mkdir(parents=True)
            names = ["project-host", *bootstrap_runtime_helper_names()]
            for name in names:
                (bin_dir / name).symlink_to(victim)
            self.write_runtime_files(tmpdir, cfg)
            self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
            self.assertEqual(stat.S_IMODE(victim.stat().st_mode), 0o600)
            for name in names:
                info = (bin_dir / name).lstat()
                self.assertTrue(stat.S_ISREG(info.st_mode), name)
                self.assertEqual(stat.S_IMODE(info.st_mode), 0o755, name)
            # no temporary files left behind
            self.assertEqual(sorted(p.name for p in bin_dir.iterdir()), sorted(names))

    def test_a_symlinked_bin_dir_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            elsewhere = Path(tmpdir) / "elsewhere"
            elsewhere.mkdir()
            root = Path(tmpdir) / "runtime-root"
            root.mkdir()
            (root / "bin").symlink_to(elsewhere, target_is_directory=True)
            logged = self.write_runtime_files(tmpdir, cfg)
            self.assertEqual(list(elsewhere.iterdir()), [])
            self.assertTrue(any("refusing to write the project-host wrapper" in l for l in logged))
            self.assertTrue(any("refusing to write runtime helper scripts" in l for l in logged))
            # the root-owned helpers outside the runtime tree are still written
            self.assertTrue(
                (Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl").exists()
            )

    def test_a_symlinked_runtime_root_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            elsewhere = Path(tmpdir) / "elsewhere"
            (elsewhere / "bin").mkdir(parents=True)
            (Path(tmpdir) / "runtime-root").symlink_to(elsewhere, target_is_directory=True)
            logged = self.write_runtime_files(tmpdir, cfg)
            self.assertEqual(list((elsewhere / "bin").iterdir()), [])
            self.assertTrue(any("refusing" in l for l in logged))

    def test_a_runtime_dir_with_another_owner_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fd = os.open(tmpdir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                bootstrap.require_dir_owner(fd, tmpdir, {os.getuid()})
                with self.assertRaises(bootstrap.UnsafeRuntimePath):
                    bootstrap.require_dir_owner(fd, tmpdir, {os.getuid() + 12345})
            finally:
                os.close(fd)

    def test_runtime_files_are_owned_through_their_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            owner = (os.getuid(), os.getgid())
            chowned: list[object] = []
            real_fchown = os.fchown

            def fchown(fd, uid, gid):
                chowned.append(fd)
                return real_fchown(fd, uid, gid)

            with mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: owner
            ), mock.patch.object(bootstrap.os, "fchown", fchown):
                self.write_runtime_files(tmpdir, cfg)
            # bin, the wrapper and every helper (once per write_* call for bin)
            self.assertEqual(len(chowned), 2 + 1 + len(bootstrap_runtime_helper_names()))
            self.assertTrue(all(isinstance(fd, int) for fd in chowned))

    def test_as_root_the_bashrc_is_edited_by_the_runtime_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            home = Path(cfg.bootstrap_home)
            home.mkdir(parents=True, exist_ok=True)
            bashrc = home / ".bashrc"
            bashrc.write_text("# existing line\n", encoding="utf-8")
            me = pwd.getpwuid(os.getuid())
            runs: list[tuple[list[str], dict]] = []
            commands: list[list[str]] = []
            real_run = subprocess.run

            def run(argv, **kwargs):
                if argv[:2] == [sys.executable, "-I"]:
                    runs.append((argv, dict(kwargs)))
                # the test can't switch users; run the same child as itself
                for key in ("user", "group", "extra_groups"):
                    kwargs.pop(key, None)
                return real_run(argv, **kwargs)

            def in_process(*_args, **_kwargs):
                raise AssertionError("root must not edit the runtime user's .bashrc itself")

            with mock.patch.object(bootstrap.os, "geteuid", lambda: 0), mock.patch.object(
                bootstrap.pwd, "getpwnam", lambda _name: me
            ), mock.patch.object(bootstrap.subprocess, "run", run), mock.patch.object(
                bootstrap, "upsert_managed_bashrc_block", in_process
            ), mock.patch.object(
                bootstrap, "runtime_podman_env_lines", lambda _cfg: ["export X=1"]
            ), mock.patch.object(
                bootstrap, "runtime_home", lambda _cfg: str(home)
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ):
                bootstrap.configure_runtime_shell_env(cfg)
            self.assertEqual(len(runs), 1)
            argv, kwargs = runs[0]
            self.assertEqual(argv[:3], [sys.executable, "-I", "-c"])
            self.assertEqual(kwargs["user"], me.pw_uid)
            self.assertEqual(kwargs["group"], me.pw_gid)
            self.assertEqual(kwargs["extra_groups"], [])
            self.assertEqual(kwargs["cwd"], "/")
            self.assertEqual(kwargs["env"]["HOME"], me.pw_dir)
            self.assertNotIn("SUDO_USER", kwargs["env"])
            self.assertEqual(commands, [])  # no chown of the path
            text = bashrc.read_text(encoding="utf-8")
            self.assertIn("# existing line\n", text)
            self.assertIn(
                f"{bootstrap.PODMAN_BASHRC_BLOCK_START}\n{bootstrap.PODMAN_BASHRC_COMMENT}\nexport X=1\n{bootstrap.PODMAN_BASHRC_BLOCK_END}\n",
                text,
            )

    def test_the_child_and_in_process_bashrc_edits_agree(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            a = Path(tmpdir) / "a"
            b = Path(tmpdir) / "b"
            for path in (a, b):
                path.write_text(
                    f"x\n{bootstrap.PODMAN_BASHRC_BLOCK_START}\nold\n{bootstrap.PODMAN_BASHRC_BLOCK_END}\ny\n",
                    encoding="utf-8",
                )
            bootstrap.upsert_managed_bashrc_block(a, ["new"])
            subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-c",
                    bootstrap.BASHRC_BLOCK_UPSERT
                    + "\nimport json, sys\nupsert_bashrc_block(**json.load(sys.stdin))\n",
                ],
                input=json.dumps(bootstrap.bashrc_block_args(b, ["new"])),
                text=True,
                check=True,
            )
            self.assertEqual(a.read_text(encoding="utf-8"), b.read_text(encoding="utf-8"))
            self.assertNotIn("old", a.read_text(encoding="utf-8"))

    def test_runtime_owned_dirs_are_set_up_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            victim_dir = Path(tmpdir) / "victim-dir"
            victim_dir.mkdir()
            victim_dir.chmod(0o700)
            root = Path(tmpdir) / "rootless" / "user"
            root.mkdir(parents=True)
            (root / "storage").symlink_to(victim_dir, target_is_directory=True)
            chowned: list[object] = []
            logged: list[str] = []
            with mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: (os.getuid(), os.getgid())
            ), mock.patch.object(
                bootstrap.os, "fchown", lambda fd, *_ids: chowned.append(fd)
            ), mock.patch.object(bootstrap, "log_line", lambda _cfg, line: logged.append(line)):
                bootstrap.ensure_runtime_owned_dirs(cfg, root, ["storage", "other"])
            self.assertTrue((root / "storage").is_symlink())  # left alone
            self.assertEqual(stat.S_IMODE(victim_dir.stat().st_mode), 0o700)
            self.assertTrue((root / "other").is_dir())
            self.assertEqual(len(chowned), 2)  # the root and "other", by descriptor
            self.assertTrue(all(isinstance(fd, int) for fd in chowned))
            self.assertTrue(any("refusing to set up" in line for line in logged))
            # a symlinked root itself: nothing set up
            linked = Path(tmpdir) / "linked"
            linked.symlink_to(victim_dir, target_is_directory=True)
            with mock.patch.object(bootstrap, "log_line", lambda _cfg, line: logged.append(line)):
                bootstrap.ensure_runtime_owned_dirs(cfg, linked, ["storage"])
            self.assertEqual(list(victim_dir.iterdir()), [])

    def test_as_root_the_podman_user_config_is_written_by_the_runtime_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            home = Path(tmpdir) / "home"
            (home / ".config").mkdir(parents=True)
            victim = self.victim(tmpdir)
            # a planted symlink where root used to write and chown
            (home / ".config" / "containers").symlink_to(Path(tmpdir), target_is_directory=True)
            calls: list[tuple] = []
            commands: list[list[str]] = []
            with mock.patch.object(bootstrap.os, "geteuid", lambda: 0), mock.patch.object(
                bootstrap, "runtime_home", lambda _cfg: str(home)
            ), mock.patch.object(
                bootstrap, "resolve_runtime_user_identity", lambda _cfg: (2000, 2000)
            ), mock.patch.object(
                bootstrap, "ensure_runtime_owned_dirs", lambda *_args: None
            ), mock.patch.object(
                bootstrap,
                "run_python_as_user",
                lambda _cfg, user, source, call, args, desc: calls.append((user, call, args)) or True,
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ), mock.patch.object(Path, "write_text", lambda self, *_a, **_k: None), mock.patch.object(
                Path, "mkdir", lambda self, *_a, **_k: None
            ):
                bootstrap.configure_podman(cfg)
            self.assertEqual(len(calls), 1)
            user, call, args = calls[0]
            self.assertEqual((user, call), (cfg.ssh_user, "write_user_files"))
            self.assertEqual(
                sorted(args["files"]),
                sorted(str(home / ".config" / "containers" / n) for n in ("containers.conf", "storage.conf")),
            )
            self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
            for args in commands:
                self.assertFalse(any(str(home) in str(a) for a in args), args)

    def test_the_podman_runroot_reader_does_not_follow_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            target = Path(tmpdir) / "secret"
            target.write_text('runroot = "/leaked"\n', encoding="utf-8")
            link = Path(tmpdir) / "storage.conf"
            link.symlink_to(target)
            self.assertIsNone(bootstrap.configured_podman_runroot(link))
            regular = Path(tmpdir) / "regular.conf"
            regular.write_text('runroot = "/run/x"\n', encoding="utf-8")
            self.assertEqual(bootstrap.configured_podman_runroot(regular), "/run/x")

    def rendered_rootctl(self, tmpdir: str, cfg) -> str:
        self.write_runtime_files(tmpdir, cfg)
        path = Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl"
        subprocess.run(["bash", "-n", str(path)], check=True)
        return path.read_text(encoding="utf-8")

    def shell_function(self, script: str, name: str) -> str:
        start = script.index(f"\n{name}() {{\n") + 1
        return script[start : script.index("\n}\n", start) + 3]

    def test_rootctl_owns_runtime_dirs_without_following_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            function = self.shell_function(
                self.rendered_rootctl(tmpdir, cfg), "ensure_owned_runtime_dir"
            )
            program = (
                "set -euo pipefail\n"
                "runtime_uid() { id -u; }\n"
                "runtime_gid() { id -g; }\n"
                f"{function}\n"
                'ensure_owned_runtime_dir "$1"\n'
            )
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            victim.chmod(0o755)
            run_dir = Path(tmpdir) / "run-user"
            run_dir.mkdir()
            (run_dir / "containers").symlink_to(victim, target_is_directory=True)
            result = subprocess.run(
                ["bash", "-c", program, "bash", str(run_dir / "containers")],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("refusing runtime dir", result.stderr)
            self.assertEqual(stat.S_IMODE(victim.stat().st_mode), 0o755)
            fresh = run_dir / "new" / "dir"
            subprocess.run(["bash", "-c", program, "bash", str(fresh)], check=True)
            self.assertEqual(stat.S_IMODE(fresh.stat().st_mode), 0o700)

    def test_rootctl_podman_boot_writes_storage_conf_as_the_runtime_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            function = self.shell_function(
                self.rendered_rootctl(tmpdir, cfg), "prepare_podman_boot"
            )
            self.assertNotIn('install -d -o "${RUNTIME_USER}"', function)
            self.assertNotIn('chown "${RUNTIME_USER}', function)
            self.assertNotIn('mv -f "${tmp}" "${storage_conf}"', function)
            self.assertIn('sudo -n -u "${RUNTIME_USER}" -H /bin/sh -s --', function)
            self.assertIn('sudo -n -u "${RUNTIME_USER}" -H sed -n', function)
            script = function.split("<<'SH'\n", 1)[1].split("\nSH\n", 1)[0]
            config_dir = Path(tmpdir) / "home" / ".config" / "containers"
            subprocess.run(
                ["sh", "-s", "--", str(config_dir), "/run/rr", "/mnt/gr"],
                input=script,
                text=True,
                check=True,
            )
            conf = config_dir / "storage.conf"
            self.assertEqual(
                conf.read_text(encoding="utf-8"),
                '[storage]\ndriver = "overlay"\nrunroot = "/run/rr"\ngraphroot = "/mnt/gr"\n',
            )
            self.assertEqual(stat.S_IMODE(conf.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(config_dir.stat().st_mode), 0o700)
            self.assertEqual(sorted(p.name for p in config_dir.iterdir()), ["storage.conf"])

    def test_rootctl_daemon_control_lock_is_in_a_root_owned_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            rootctl = self.rendered_rootctl(tmpdir, cfg)
            function = self.shell_function(rootctl, "acquire_daemon_control_lock")
            self.assertIn('DAEMON_CONTROL_LOCK="/run/cocalc/project-host-daemon-control.lock"', rootctl)
            self.assertIn('exec 8>>"${DAEMON_CONTROL_LOCK}"', function)
            self.assertIn('install -d -o root -g root -m 0711 "${lock_dir}"', function)
            self.assertIn('!= "0:0 711 directory"', function)
            self.assertIn("umask 077", function)
            self.assertIn('chmod 0600 "${DAEMON_CONTROL_LOCK}"', function)
            # never opened (truncating, following a symlink) in the runtime user's tmp
            self.assertNotIn("/mnt/cocalc/data/tmp/project-host-daemon-control.lock", rootctl)
            self.assertNotIn('exec 8>"', rootctl)

    def test_runtime_dirs_on_the_data_disk_are_owned_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            victim.chmod(0o755)
            tmp = Path(tmpdir) / "tmp"
            tmp.mkdir()
            (tmp / "final").symlink_to(victim, target_is_directory=True)
            (tmp / "hop").symlink_to(victim, target_is_directory=True)
            me = (os.getuid(), os.getgid())
            for path in (tmp / "final", tmp / "hop" / "runtime"):
                with self.assertRaises(bootstrap.UnsafeRuntimePath):
                    bootstrap.ensure_owned_runtime_dir(path, *me)
            self.assertEqual(list(victim.iterdir()), [])
            self.assertEqual(stat.S_IMODE(victim.stat().st_mode), 0o755)
            fresh = tmp / "cocalc-podman-runtime-1" / "x"
            bootstrap.ensure_owned_runtime_dir(fresh, *me)
            self.assertEqual(stat.S_IMODE(fresh.stat().st_mode), 0o700)

    def test_stale_boot_state_is_removed_through_the_parent_descriptor(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            (victim / "keep-me").write_text("x")
            libpod = Path(tmpdir) / "runtime" / "libpod"
            libpod.mkdir(parents=True)
            (libpod / "tmp").symlink_to(victim, target_is_directory=True)
            unused = lambda argv: self.fail(argv)
            with self.assertRaises(bootstrap.UnsafeRuntimePath):
                bootstrap.remove_runtime_tree(libpod / "tmp", unused)
            self.assertTrue((victim / "keep-me").exists())
            (libpod / "tmp").unlink()
            # an empty directory: root removes it, nothing else runs
            (libpod / "tmp").mkdir()
            bootstrap.remove_runtime_tree(libpod / "tmp", unused)
            self.assertFalse((libpod / "tmp").exists())
            # a symlinked parent: refused, nothing removed
            (Path(tmpdir) / "hop").symlink_to(victim, target_is_directory=True)
            with self.assertRaises(bootstrap.UnsafeRuntimePath):
                bootstrap.remove_runtime_tree(Path(tmpdir) / "hop" / "keep-me", unused)
            self.assertTrue((victim / "keep-me").exists())

    def test_the_refusal_residue_is_a_bounded_top_level_scan(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tree = Path(tmpdir) / "tree"
            (tree / "d" / "deep").mkdir(parents=True)
            for i in range(1000):
                (tree / f"f{i}").write_text("")
            (tree / ("\x1b[31m" + "n" * 200)).write_text("")
            statted: list[str] = []
            real_stat = os.stat

            def counting_stat(path, *args, **kwargs):
                statted.append(str(path))
                return real_stat(path, *args, **kwargs)

            with mock.patch.object(bootstrap.os, "stat", counting_stat), mock.patch.object(
                bootstrap.os, "listdir", lambda *_a: self.fail("listdir")
            ), mock.patch.object(bootstrap.os, "walk", lambda *_a, **_k: self.fail("walk")):
                residue = bootstrap.runtime_tree_residue(tree, limit=2)
            # two entries statted, no child opened, nothing past the bound
            self.assertEqual(len(statted), 2)
            self.assertNotIn("deep", " ".join(statted))
            self.assertEqual(residue.count(f"({os.getuid()}:{os.getgid()})"), 2)
            self.assertEqual(len(bootstrap.runtime_tree_residue(tree).split(", ")), 3)
            self.assertNotIn("\x1b", bootstrap.runtime_tree_residue(tree, limit=2000))
            self.assertLess(len(bootstrap.runtime_tree_residue(tree, limit=2000)), 1002 * 90)
            self.assertEqual(bootstrap.runtime_tree_residue(Path(tmpdir) / "missing"), "unknown")

    def test_root_never_walks_into_a_runtime_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tree = Path(tmpdir) / "runtime" / "libpod" / "tmp"
            (tree / "sub").mkdir(parents=True)
            (tree / "sub" / "keep-me").write_text("x")
            ran: list[list[str]] = []
            # the runtime user can't empty it: nothing is removed by root
            me = f"{os.getuid()}:{os.getgid()}"
            with self.assertRaises(RuntimeError) as refused:
                bootstrap.remove_runtime_tree(
                    tree, ran.append, ["podman", "unshare"], runtime_ids=(2000, 2001)
                )
            self.assertEqual(
                str(refused.exception),
                f"could not empty {tree} as runtime uid:gid 2000:2001 (left: "
                f"'sub' ({me})); refusing root fallback (#94)",
            )
            self.assertTrue((tree / "sub" / "keep-me").exists())
            rm = ["rm", "-rf", "--one-file-system", "--", str(tree)]
            self.assertEqual(ran, [rm, ["podman", "unshare", *rm]])
            # without podman, only the plain attempt
            ran.clear()
            with self.assertRaises(RuntimeError):
                bootstrap.remove_runtime_tree(tree, ran.append)
            self.assertEqual(ran, [rm])

            # files of subordinate ids: only `podman unshare` empties it
            def unshare_only(argv: list[str]) -> None:
                ran.append(argv)
                if argv[0] == "podman":
                    shutil.rmtree(tree / "sub")

            ran.clear()
            bootstrap.remove_runtime_tree(tree, unshare_only, ["podman", "unshare"])
            self.assertFalse(tree.exists())
            self.assertEqual(len(ran), 2)

            # the runtime user empties it but can't remove it (a root-owned
            # parent): root removes the empty directory
            (tree / "sub").mkdir(parents=True)
            ran.clear()
            bootstrap.remove_runtime_tree(
                tree,
                lambda argv: (ran.append(argv), shutil.rmtree(tree / "sub")),
                ["podman", "unshare"],
            )
            self.assertFalse(tree.exists())
            self.assertEqual(ran, [rm])

    def test_write_env_refuses_a_symlinked_podman_runtime_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            me = pwd.getpwuid(os.getuid()).pw_name
            cfg = replace(make_cfg(tmpdir), ssh_user=me)
            Path(cfg.env_file).parent.mkdir(parents=True, exist_ok=True)
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            (Path(tmpdir) / "data-tmp").symlink_to(victim, target_is_directory=True)
            runtime_dir = str(Path(tmpdir) / "data-tmp" / "cocalc-podman-runtime-1")
            logged: list[str] = []
            with mock.patch.object(
                bootstrap, "default_podman_runtime_dir", lambda _uid: runtime_dir
            ), mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: (os.getuid(), os.getgid())
            ), mock.patch.object(bootstrap, "log_line", lambda _cfg, line: logged.append(line)):
                bootstrap.write_env(cfg, 10)
            self.assertEqual(list(victim.iterdir()), [])
            self.assertTrue(any("refusing podman runtime dir" in line for line in logged))

    def test_the_migration_marker_replaces_a_planted_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            data = Path(tmpdir) / "data"
            (data / "containers").mkdir(parents=True)
            victim = self.victim(tmpdir)
            (data / "containers" / "runroot-migration-pending").symlink_to(victim)
            home = Path(tmpdir) / "home"
            conf = home / ".config" / "containers" / "storage.conf"
            conf.parent.mkdir(parents=True)
            conf.write_text('[storage]\nrunroot = "/somewhere/else"\n', encoding="utf-8")
            with mock.patch.object(bootstrap, "DATA_ROOT", str(data)), mock.patch.object(
                bootstrap, "runtime_home", lambda _cfg: str(home)
            ), mock.patch.object(bootstrap, "project_host_runtime_is_active", lambda: True):
                bootstrap.configure_podman(cfg)
            self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
            marker = data / "containers" / "runroot-migration-pending"
            self.assertFalse(marker.is_symlink())
            self.assertIn("current=/somewhere/else", marker.read_text(encoding="utf-8"))

    def test_the_restart_fingerprint_reads_bin_through_descriptors_and_caps(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            root = Path(tmpdir) / "runtime-root"
            (root / "bin").mkdir(parents=True)
            (root / "bin" / "ctl").write_text("#!/bin/sh\n")
            with open(root / "bin" / "big", "wb") as f:
                f.write(b"x" * (bootstrap.FINGERPRINT_MAX_FILE_BYTES + 1))
            with mock.patch.object(bootstrap, "project_host_runtime_root", lambda _cfg: root):
                parts = bootstrap.project_host_restart_fingerprint(cfg)
            self.assertIn("bin:ctl", parts)
            self.assertTrue(parts["bin:big"].startswith("too-large:"))
            # stable: the same big file is not a change
            with mock.patch.object(bootstrap, "project_host_runtime_root", lambda _cfg: root):
                again = bootstrap.project_host_restart_fingerprint(cfg)
            self.assertEqual(again["bin:big"], parts["bin:big"])
            # a symlinked bin is not read through
            elsewhere = Path(tmpdir) / "elsewhere"
            elsewhere.mkdir()
            (elsewhere / "secret").write_text("x")
            shutil.rmtree(root / "bin")
            (root / "bin").symlink_to(elsewhere, target_is_directory=True)
            with mock.patch.object(bootstrap, "project_host_runtime_root", lambda _cfg: root):
                parts = bootstrap.project_host_restart_fingerprint(cfg)
            self.assertNotIn("bin:secret", parts)
            self.assertEqual(parts["bin"], "unsafe")

    def test_rootctl_reads_pid_files_bounded_and_digits_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            rootctl = self.rendered_rootctl(tmpdir, cfg)
            function = self.shell_function(rootctl, "read_pid_file")
            secret = Path(tmpdir) / "secret"
            secret.write_text("12345\n")
            cases = {
                "good": ("123\n", "123"),
                "words": ("root:x:0\n", ""),
            }
            for name, (content, expected) in cases.items():
                path = Path(tmpdir) / name
                path.write_text(content)
                out = subprocess.run(
                    ["bash", "-c", f'{function}\nread_pid_file "$1"', "bash", str(path)],
                    capture_output=True, text=True, check=True,
                ).stdout
                self.assertEqual(out, expected, name)
            link = Path(tmpdir) / "link"
            link.symlink_to(secret)
            out = subprocess.run(
                ["bash", "-c", f'{function}\nread_pid_file "$1"', "bash", str(link)],
                capture_output=True, text=True, check=True,
            ).stdout
            self.assertEqual(out, "")
            lock = self.shell_function(rootctl, "acquire_daemon_control_lock")
            self.assertIn("ensure_owned_runtime_dir /mnt/cocalc/data/tmp", lock)
            self.assertNotIn("install -d -o \"${RUNTIME_USER}\"", lock)

    def test_the_master_conat_token_is_written_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), conat_url="https://example.invalid/token", bootstrap_token="t")
            data = Path(tmpdir) / "data"
            (data / "secrets").mkdir(parents=True)
            victim = self.victim(tmpdir)
            token = data / "secrets" / "master-conat-token"
            token.symlink_to(victim)
            commands: list[list[str]] = []
            with mock.patch.object(bootstrap, "DATA_ROOT", str(data)), mock.patch.object(
                bootstrap, "fetch_master_conat_token", lambda _cfg: b"secret-token"
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ):
                bootstrap.setup_master_conat_token(cfg)
                self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
                self.assertFalse(token.is_symlink())
                self.assertEqual(token.read_bytes(), b"secret-token")
                self.assertEqual(stat.S_IMODE(token.stat().st_mode), 0o600)
                # present: only its mode/owner are repaired, through the descriptor
                token.chmod(0o644)
                with mock.patch.object(
                    bootstrap, "fetch_master_conat_token", side_effect=AssertionError("no fetch")
                ):
                    bootstrap.setup_master_conat_token(cfg)
                self.assertEqual(stat.S_IMODE(token.stat().st_mode), 0o600)
            self.assertEqual(commands, [])

    def test_storage_helper_writes_the_shutdown_intent_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            script = bootstrap_storage_wrapper_for(cfg)
            self.assertIn('write_data_dir_file host-shutdown-intent "exam-deadline:${run_id}"', script)
            self.assertNotIn("> /mnt/cocalc/data/host-shutdown-intent", script)
            function = self.shell_function(script, "write_data_dir_file")
            program = function.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
            data = Path(tmpdir) / "mnt" / "cocalc" / "data"
            data.mkdir(parents=True)
            parts = tuple(p for p in data.parts if p != "/")
            program = program.replace('("mnt", "cocalc", "data")', repr(parts))
            victim = self.victim(tmpdir)
            (data / "host-shutdown-intent").symlink_to(victim)
            subprocess.run(
                [sys.executable, "-I", "-", "host-shutdown-intent", "exam-deadline:x"],
                input=program, text=True, check=True,
            )
            self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
            self.assertEqual((data / "host-shutdown-intent").read_text(), "exam-deadline:x\n")
            # a symlinked data dir is never written through
            other = Path(tmpdir) / "other"
            shutil.rmtree(data)
            (Path(tmpdir) / "elsewhere").mkdir()
            data.symlink_to(Path(tmpdir) / "elsewhere", target_is_directory=True)
            result = subprocess.run(
                [sys.executable, "-I", "-", "host-shutdown-intent", "x"],
                input=program, text=True, capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(list((Path(tmpdir) / "elsewhere").iterdir()), [])

    def test_core_dumps_go_to_a_root_owned_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            self.write_runtime_files(tmpdir, cfg)
            handler = (
                Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-core-handler"
            ).read_text(encoding="utf-8")
            subprocess.run(["bash", "-n", "-c", handler], check=True)
            self.assertIn('core_dir="/var/lib/cocalc-project-host-core-dumps"', handler)
            self.assertNotIn("/mnt/cocalc/data/forensics/core-dumps", handler)
            self.assertIn('if [ -L "${core_dir}" ]', handler)
            self.assertIn('head -c 32 -- "${pid_file}"', handler)

    REMOVE_RUNTIME_PATH_STUBS = """RUNTIME_USER=u
runtime_uid() { echo 2000; }
runtime_gid() { echo 2001; }
read_env_value() { :; }
podman_runtime_dir() { echo /nonexistent; }
run_as_runtime_user() {
  echo "user $*" >> "$LOG"
  if [ "$RUNTIME_RM" = 1 ]; then (cd / && "$@"); fi
}
run_podman_as_runtime() {
  echo "podman $*" >> "$LOG"
  shift 3
  if [ "$PODMAN_RM" = 1 ]; then shift; "$@"; fi
}
"""

    def run_remove_runtime_path(
        self,
        functions: str,
        path: Path,
        *,
        runtime_rm: bool = True,
        podman_rm: bool = False,
        check: bool = True,
    ) -> subprocess.CompletedProcess:
        log = Path(self.remove_log)
        log.write_text("")
        return subprocess.run(
            [
                "bash",
                "-c",
                f'set -euo pipefail\n{self.REMOVE_RUNTIME_PATH_STUBS}{functions}\nremove_runtime_path "$1"',
                "bash",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=check,
            env={
                **os.environ,
                "LOG": str(log),
                "RUNTIME_RM": "1" if runtime_rm else "0",
                "PODMAN_RM": "1" if podman_rm else "0",
            },
        )

    def remove_runtime_path_functions(self, rootctl: str) -> str:
        return "".join(
            self.shell_function(rootctl, name)
            for name in ("remove_runtime_path", "remove_runtime_path_entry")
        )

    def test_rootctl_removes_runtime_paths_without_following_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            rootctl = self.rendered_rootctl(tmpdir, cfg)
            self.assertIn("run_as_runtime_user() {\n  (cd / && sudo -n -u \"${RUNTIME_USER}\" -H \"$@\")\n}", rootctl)
            function = self.remove_runtime_path_functions(rootctl)
            self.remove_log = str(Path(tmpdir) / "runtime-user.log")
            for name in ("remove_safe_runtime_dir", "cleanup_podman_runtime_state", "prepare_podman_boot"):
                body = self.shell_function(rootctl, name)
                self.assertNotIn("rm -rf", body, name)
                self.assertIn("remove_runtime_path", body, name)
            self.assertNotIn("rm -f /mnt/cocalc/data/containers/runroot-migration-pending", rootctl)
            data = Path(tmpdir) / "data"
            data.mkdir()
            outside = Path(tmpdir) / "outside"
            log = Path(self.remove_log)

            def plant(rel: str) -> Path:
                target = outside / rel
                target.mkdir(parents=True, exist_ok=True)
                (target / "keep-me").write_text("x")
                return target

            # (a) the legacy runtime tmp, through a symlinked tmp/
            kept_a = plant("tmp/cocalc-podman-runtime-1")
            (data / "tmp").symlink_to(outside / "tmp", target_is_directory=True)
            result = self.run_remove_runtime_path(function, data / "tmp" / "cocalc-podman-runtime-1")
            self.assertIn("refusing to remove", result.stderr)
            self.assertTrue((kept_a / "keep-me").exists())
            self.assertEqual(log.read_text(), "")
            # (b) the legacy rootless runroot, through a symlinked containers/
            kept_b = plant("containers/rootless/u/run")
            (outside / "containers" / "runroot-migration-pending").write_text("x")
            (data / "containers").symlink_to(outside / "containers", target_is_directory=True)
            self.run_remove_runtime_path(function, data / "containers" / "rootless" / "u" / "run")
            self.assertTrue((kept_b / "keep-me").exists())
            self.assertEqual(log.read_text(), "")
            # (c) the migration marker, through the same symlinked containers/
            self.run_remove_runtime_path(function, data / "containers" / "runroot-migration-pending")
            self.assertTrue((outside / "containers" / "runroot-migration-pending").exists())
            # real paths: emptied as the runtime user; a symlink or file at the
            # path itself is removed by root as an entry
            real = Path(tmpdir) / "real" / "run"
            (real / "sub").mkdir(parents=True)
            (real / "sub" / "f").write_text("x")
            self.run_remove_runtime_path(function, real)
            self.assertFalse(real.exists())
            self.assertEqual(log.read_text(), f"user rm -rf --one-file-system -- {real}\n")
            link = Path(tmpdir) / "real" / "link"
            link.symlink_to(kept_b, target_is_directory=True)
            self.run_remove_runtime_path(function, link)
            self.assertFalse(link.is_symlink())
            self.assertTrue((kept_b / "keep-me").exists())
            marker = Path(tmpdir) / "real" / "runroot-migration-pending"
            marker.write_text("x")
            self.run_remove_runtime_path(function, marker)
            self.assertFalse(marker.exists())
            self.assertEqual(log.read_text(), "")
            # an empty directory: root removes it
            (Path(tmpdir) / "real" / "empty").mkdir()
            self.run_remove_runtime_path(function, Path(tmpdir) / "real" / "empty")
            self.assertFalse((Path(tmpdir) / "real" / "empty").exists())
            self.assertEqual(log.read_text(), "")
            # missing: nothing to do
            self.run_remove_runtime_path(function, Path(tmpdir) / "missing" / "x")

    def test_rootctl_never_removes_a_runtime_tree_as_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            function = self.remove_runtime_path_functions(self.rendered_rootctl(tmpdir, cfg))
            self.remove_log = str(Path(tmpdir) / "runtime-user.log")
            log = Path(self.remove_log)
            tree = Path(tmpdir) / "data" / "containers" / "rootless" / "u" / "run"
            (tree / "sub").mkdir(parents=True)
            (tree / "sub" / "keep-me").write_text("x")
            # neither the runtime user nor `podman unshare` can empty it
            result = self.run_remove_runtime_path(
                function, tree, runtime_rm=False, check=False
            )
            self.assertEqual(result.returncode, 1)
            me = f"{os.getuid()}:{os.getgid()}"
            self.assertEqual(
                result.stderr,
                f"could not empty {tree} as runtime uid:gid 2000:2001 (left: "
                f"'sub' ({me})); refusing root fallback (#94)\n",
            )
            # a large residue: at most 3 entries, names escaped and truncated
            for i in range(500):
                (tree / f"f{i}").write_text("")
            (tree / ("x\n" * 50)).write_text("")
            result = self.run_remove_runtime_path(
                function, tree, runtime_rm=False, check=False
            )
            line = result.stderr.splitlines()
            self.assertEqual(len(line), 1)
            self.assertIn("refusing root fallback (#94)", line[0])
            self.assertEqual(line[0].count(f"({me})"), 3)
            self.assertTrue((tree / "sub" / "keep-me").exists())
            self.assertEqual(
                log.read_text(),
                f"user rm -rf --one-file-system -- {tree}\n"
                f"podman 60s /nonexistent cgroupfs unshare rm -rf --one-file-system -- {tree}\n",
            )
            # files of subordinate ids: `podman unshare` empties it
            self.run_remove_runtime_path(function, tree, runtime_rm=False, podman_rm=True)
            self.assertFalse(tree.exists())

    def test_the_distribution_root_podman_units_are_stopped_and_masked(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            commands: list[list[str]] = []
            with mock.patch.object(bootstrap.shutil, "which", lambda name: f"/usr/bin/{name}"), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ):
                REAL_DISABLE_ROOT_PODMAN_UNITS(cfg)
            self.assertEqual(
                commands,
                [
                    ["systemctl", "disable", "--now", "podman-auto-update.timer", "podman.socket"],
                    [
                        "systemctl",
                        "mask",
                        "podman-auto-update.timer",
                        "podman-auto-update.service",
                        "podman.service",
                        "podman.socket",
                        "podman-clean-transient.service",
                    ],
                ],
            )
            # both reconcile modes do it
            for mode in (bootstrap.run_reconcile, bootstrap.run_reconcile_helpers):
                self.assertIn("disable_root_podman_units(cfg)", inspect.getsource(mode))
            # stopped before root's podman config is rewritten
            source = inspect.getsource(bootstrap.run_reconcile)
            self.assertLess(
                source.index("disable_root_podman_units(cfg)"), source.index("configure_podman(cfg)")
            )

    def test_root_podman_storage_is_not_on_the_data_disk(self) -> None:
        source = inspect.getsource(bootstrap.configure_podman)
        self.assertIn('graphroot = "/var/lib/containers/storage"', source)
        self.assertNotIn('"containers" / "root" / "storage"', source)
        self.assertNotIn("/mnt/cocalc/data/containers/root/storage", source)

    def test_the_restart_fingerprint_does_not_follow_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            victim = self.victim(tmpdir)
            bin_dir = Path(tmpdir) / "runtime-root" / "bin"
            bin_dir.mkdir(parents=True)
            (bin_dir / "ctl").write_text("#!/bin/sh\n", encoding="utf-8")
            (bin_dir / "evil").symlink_to(victim)
            with mock.patch.object(
                bootstrap, "project_host_runtime_root", lambda _cfg: Path(tmpdir) / "runtime-root"
            ):
                parts = bootstrap.project_host_restart_fingerprint(cfg)
            self.assertIn("bin:ctl", parts)
            self.assertNotIn("bin:evil", parts)


class BootstrapRuntimeShellEnvTest(unittest.TestCase):
    def test_writes_and_replaces_managed_bashrc_block(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            env_file = Path(cfg.env_file)
            env_file.write_text(
                "COCALC_PODMAN_RUNTIME_DIR=/tmp/cocalc-podman-runtime-1001\n",
                encoding="utf-8",
            )
            home = Path(cfg.bootstrap_home)
            home.mkdir(parents=True, exist_ok=True)
            bashrc = home / ".bashrc"
            bashrc.write_text("# existing line\n", encoding="utf-8")
            runtime_current = Path(tmpdir) / "container-runtime" / "current"
            managed_podman = runtime_current / "bin" / "podman"
            managed_podman.parent.mkdir(parents=True)
            managed_podman.write_text("#!/bin/sh\n", encoding="utf-8")
            managed_podman.chmod(0o755)

            original = bootstrap.run_best_effort
            original_current = os.environ.get("COCALC_CONTAINER_RUNTIME_CURRENT")
            bootstrap.run_best_effort = lambda *args, **kwargs: None
            try:
                os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = str(runtime_current)
                bootstrap.configure_runtime_shell_env(cfg)
                bootstrap.configure_runtime_shell_env(cfg)
            finally:
                bootstrap.run_best_effort = original
                if original_current is None:
                    os.environ.pop("COCALC_CONTAINER_RUNTIME_CURRENT", None)
                else:
                    os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = original_current

            text = bashrc.read_text(encoding="utf-8")
            self.assertIn("# existing line\n", text)
            self.assertEqual(text.count(bootstrap.PODMAN_BASHRC_BLOCK_START), 1)
            self.assertEqual(text.count(bootstrap.PODMAN_BASHRC_BLOCK_END), 1)
            self.assertIn(
                'export XDG_RUNTIME_DIR="/tmp/cocalc-podman-runtime-1001"', text
            )
            self.assertIn(
                'export COCALC_PODMAN_RUNTIME_DIR="/tmp/cocalc-podman-runtime-1001"',
                text,
            )
            self.assertIn('export CONTAINERS_CGROUP_MANAGER="cgroupfs"', text)
            self.assertIn(
                f'export PATH="{runtime_current / "bin"}:$PATH"', text
            )
            self.assertIn(
                f'export CONTAINERS_CONF_OVERRIDE="{runtime_current / "etc" / "containers" / "containers.conf"}"',
                text,
            )


class BootstrapBundleManifestResolutionTest(unittest.TestCase):
    def test_resolves_latest_tools_bundle_from_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            bundle = bootstrap.BundleSpec(
                url="https://example.invalid/software/tools/old/tools-linux-amd64.tar.xz",
                sha256="oldsha",
                remote=str(Path(tmpdir) / "tools.tar.xz"),
                root="/opt/cocalc/tools",
                dir="/opt/cocalc/tools/old",
                current="/opt/cocalc/tools/current",
                version="old",
                manifest_url="https://example.invalid/software/tools/latest-linux-amd64.json",
            )

            original = bootstrap.fetch_json
            bootstrap.fetch_json = lambda _cfg, _url: {
                "url": "https://example.invalid/software/tools/1774551251773/tools-linux-amd64.tar.xz",
                "sha256": "newsha",
                "version": "1774551251773",
            }
            try:
                resolved = bootstrap.resolve_bundle_spec(cfg, bundle)
            finally:
                bootstrap.fetch_json = original

            self.assertEqual(
                resolved.url,
                "https://example.invalid/software/tools/1774551251773/tools-linux-amd64.tar.xz",
            )
            self.assertEqual(resolved.sha256, "newsha")
            self.assertEqual(resolved.version, "1774551251773")
            self.assertEqual(resolved.dir, "/opt/cocalc/tools/1774551251773")
            self.assertEqual(
                resolved.manifest_url,
                "https://example.invalid/software/tools/latest-linux-amd64.json",
            )

    def test_installs_privileged_rustic_from_verified_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            remote = Path(tmpdir) / "tools.tar.xz"
            payload = b"#!/usr/bin/env bash\nexit 0\n"
            with tarfile.open(remote, mode="w:xz") as archive:
                for name in ("bin/bees", "bin/rustic"):
                    member = tarfile.TarInfo(name)
                    member.mode = 0o755
                    member.size = len(payload)
                    archive.addfile(member, io.BytesIO(payload))
            bundle = replace(
                cfg.tools_bundle,
                url="https://example.invalid/tools.tar.xz",
                sha256=bootstrap.hashlib.sha256(remote.read_bytes()).hexdigest(),
                remote=str(remote),
            )
            destinations = {
                "bin/bees": Path(tmpdir) / "trusted" / "bees",
                "bin/rustic": Path(tmpdir) / "trusted" / "rustic",
            }

            bootstrap.install_privileged_tool_binaries(
                cfg,
                bundle,
                destinations=destinations,
                destination_uid=os.getuid(),
                destination_gid=os.getgid(),
            )

            for destination in destinations.values():
                self.assertEqual(destination.read_bytes(), payload)
                self.assertEqual(destination.stat().st_mode & 0o777, 0o755)

    def test_installs_privileged_tools_from_trusted_local_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            remote = Path(tmpdir) / "tools.tar.xz"
            payload = b"#!/usr/bin/env bash\nexit 0\n"
            with tarfile.open(remote, mode="w:xz") as archive:
                for name in ("bin/bees", "bin/rustic"):
                    member = tarfile.TarInfo(name)
                    member.mode = 0o755
                    member.size = len(payload)
                    archive.addfile(member, io.BytesIO(payload))
            destinations = {
                "bin/bees": Path(tmpdir) / "trusted" / "bees",
                "bin/rustic": Path(tmpdir) / "trusted" / "rustic",
            }

            bootstrap.install_privileged_tool_binaries_from_archive(
                remote,
                destinations=destinations,
                destination_uid=os.getuid(),
                destination_gid=os.getgid(),
            )

            for destination in destinations.values():
                self.assertEqual(destination.read_bytes(), payload)
                self.assertEqual(destination.stat().st_mode & 0o777, 0o755)

    def test_download_file_retries_curl_fallback_failures(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            dest = str(Path(tmpdir) / "download.bin")
            attempts = []
            sleeps = []
            original_urlopen = bootstrap.urllib.request.urlopen
            original_which = bootstrap.shutil.which
            original_run_cmd = bootstrap.run_cmd
            original_sleep = bootstrap.time.sleep
            try:
                def fail_urlopen(*_args, **_kwargs):
                    raise RuntimeError("urllib failed")

                def fake_which(name):
                    if name == "curl":
                        return "/usr/bin/curl"
                    return original_which(name)

                def fake_run_cmd(_cfg, args, desc, **_kwargs):
                    attempts.append((args, desc))
                    if len(attempts) == 1:
                        raise RuntimeError("curl failed")
                    Path(dest).write_text("ok", encoding="utf-8")
                    return subprocess.CompletedProcess(args, 0)

                bootstrap.urllib.request.urlopen = fail_urlopen
                bootstrap.shutil.which = fake_which
                bootstrap.run_cmd = fake_run_cmd
                bootstrap.time.sleep = lambda seconds: sleeps.append(seconds)

                bootstrap.download_file(
                    cfg,
                    "https://example.invalid/file.tar.xz",
                    dest,
                    attempts=2,
                )
            finally:
                bootstrap.urllib.request.urlopen = original_urlopen
                bootstrap.shutil.which = original_which
                bootstrap.run_cmd = original_run_cmd
                bootstrap.time.sleep = original_sleep

            self.assertEqual(Path(dest).read_text(encoding="utf-8"), "ok")
            self.assertEqual(len(attempts), 2)
            self.assertEqual(sleeps, [5])


class BootstrapSizingTest(unittest.TestCase):
    def test_compute_image_size_respects_configured_root_reserve(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            cfg = replace(cfg, image_size_gb_raw="auto", root_reserve_gb_raw="24")

            original_disk_usage = bootstrap.shutil.disk_usage
            DiskUsage = namedtuple("usage", ["total", "used", "free"])
            bootstrap.shutil.disk_usage = lambda _path: DiskUsage(
                100 * (1024**3), 0, 100 * (1024**3)
            )
            try:
                self.assertEqual(bootstrap.compute_image_size(cfg), 76)
            finally:
                bootstrap.shutil.disk_usage = original_disk_usage


class BootstrapKernelModuleHardeningTest(unittest.TestCase):
    def test_disables_algif_aead_and_unloads_module_best_effort(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            calls: list[tuple[list[str], str]] = []

            original = bootstrap.run_best_effort
            bootstrap.run_best_effort = (
                lambda _cfg, args, desc: calls.append((args, desc))
            )
            try:
                bootstrap.configure_kernel_module_hardening(
                    cfg, modprobe_dir=Path(tmpdir) / "modprobe.d"
                )
            finally:
                bootstrap.run_best_effort = original

            conf = Path(tmpdir) / "modprobe.d" / "disable-algif-aead.conf"
            self.assertEqual(
                conf.read_text(encoding="utf-8"),
                'install algif_aead /bin/false\n',
            )
            self.assertEqual(
                calls,
                [(["rmmod", "algif_aead"], "unload algif_aead")],
            )


class BootstrapKernelKeyLimitsTest(unittest.TestCase):
    def test_configures_kernel_key_quotas_for_rootless_containers(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            calls: list[tuple[list[str], str]] = []
            stale_conf = (
                Path(tmpdir) / "sysctl.d" / "60-cocalc-project-host-keyring.conf"
            )
            stale_conf.parent.mkdir(parents=True)
            stale_conf.write_text(
                "[kernel]\nkeys.maxkeys = 100\n", encoding="utf-8"
            )

            original = bootstrap.run_best_effort
            bootstrap.run_best_effort = (
                lambda _cfg, args, desc: calls.append((args, desc))
            )
            try:
                bootstrap.configure_kernel_key_limits(
                    cfg, sysctl_dir=Path(tmpdir) / "sysctl.d"
                )
            finally:
                bootstrap.run_best_effort = original

            conf = Path(tmpdir) / "sysctl.d" / "60-cocalc-project-host-keyring.conf"
            self.assertFalse(conf.exists())
            self.assertEqual(
                calls,
                [
                    (
                        ["sysctl", "-w", "kernel.keys.maxkeys=20000"],
                        "sysctl kernel.keys.maxkeys",
                    ),
                    (
                        ["sysctl", "-w", "kernel.keys.maxbytes=25000000"],
                        "sysctl kernel.keys.maxbytes",
                    ),
                ],
            )


class BootstrapKernelSysctlHardeningTest(unittest.TestCase):
    def _proc_sys(self, root: Path, values: dict[str, str]) -> Path:
        for key, value in values.items():
            path = root / key.replace(".", "/")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f"{value}\n", encoding="utf-8")
        return root

    def test_writes_and_applies_the_managed_hardening_sysctls(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            calls: list[tuple[list[str], str]] = []
            logged: list[str] = []
            proc_sys = self._proc_sys(
                Path(tmpdir) / "proc-sys",
                {
                    "kernel.io_uring_disabled": "2",
                    "vm.unprivileged_userfaultfd": "0",
                    "kernel.apparmor_restrict_unprivileged_userns": "1",
                    "kernel.unprivileged_bpf_disabled": "2",
                    "kernel.perf_event_paranoid": "4",
                },
            )
            with mock.patch.object(
                bootstrap,
                "run_best_effort",
                lambda _cfg, args, desc: calls.append((args, desc)),
            ), mock.patch.object(
                bootstrap, "log_line", lambda _cfg, line: logged.append(line)
            ):
                bootstrap.configure_kernel_sysctl_hardening(
                    cfg,
                    sysctl_dir=Path(tmpdir) / "sysctl.d",
                    proc_sys=proc_sys,
                )
            conf = (
                Path(tmpdir) / "sysctl.d" / "92-cocalc-project-host-hardening.conf"
            )
            self.assertEqual(
                conf.read_text(encoding="utf-8"),
                "# Managed by CoCalc project-host: kernel attack surface reduction.\n"
                "kernel.io_uring_disabled = 2\n"
                "vm.unprivileged_userfaultfd = 0\n",
            )
            self.assertEqual(
                calls,
                [(["sysctl", "-e", "-p", str(conf)], "sysctl kernel hardening")],
            )
            self.assertFalse([line for line in logged if "WARNING" in line])

    def test_reports_drift_without_failing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            proc_sys = self._proc_sys(
                Path(tmpdir),
                {
                    "kernel.io_uring_disabled": "0",
                    "vm.unprivileged_userfaultfd": "1",
                    "kernel.apparmor_restrict_unprivileged_userns": "0",
                    "kernel.unprivileged_bpf_disabled": "0",
                    "kernel.perf_event_paranoid": "2",
                },
            )
            self.assertEqual(
                bootstrap.kernel_hardening_problems(proc_sys),
                [
                    "kernel.io_uring_disabled=0 (want 2)",
                    "vm.unprivileged_userfaultfd=1 (want 0)",
                    "kernel.apparmor_restrict_unprivileged_userns=0 (want >= 1)",
                    "kernel.unprivileged_bpf_disabled=0 (want >= 1)",
                    "kernel.perf_event_paranoid=2 (want >= 3)",
                ],
            )
            # A kernel without a key is reported, never raised.
            self.assertEqual(
                bootstrap.kernel_hardening_problems(Path(tmpdir) / "missing"),
                [
                    "kernel.io_uring_disabled=missing (want 2)",
                    "vm.unprivileged_userfaultfd=missing (want 0)",
                    "kernel.apparmor_restrict_unprivileged_userns=missing (want >= 1)",
                    "kernel.unprivileged_bpf_disabled=missing (want >= 1)",
                    "kernel.perf_event_paranoid=missing (want >= 3)",
                ],
            )

    def test_stricter_defaults_are_not_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            proc_sys = self._proc_sys(
                Path(tmpdir),
                {
                    "kernel.io_uring_disabled": "2",
                    "vm.unprivileged_userfaultfd": "0",
                    "kernel.apparmor_restrict_unprivileged_userns": "1",
                    "kernel.unprivileged_bpf_disabled": "2",
                    "kernel.perf_event_paranoid": "4",
                },
            )
            self.assertEqual(bootstrap.kernel_hardening_problems(proc_sys), [])

    def test_rootctl_apply_sysctls_writes_the_same_hardening_file(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        sysctls = body.split("apply_project_host_sysctls() {", 1)[1].split(
            "\n}\n", 1
        )[0]
        self.assertIn("apply_kernel_hardening_sysctls", sysctls)
        apply = body.split("apply_kernel_hardening_sysctls() {", 1)[1].split(
            "\n}\n", 1
        )[0]
        heredoc = apply.split(
            'cat > "${HARDENING_SYSCTL_CONFIG_PATH}" <<\'SYSCTL\'\n', 1
        )[1].split("SYSCTL\n", 1)[0]
        self.assertEqual(heredoc, bootstrap.kernel_hardening_sysctl_conf())
        self.assertIn('sysctl -e -p "${HARDENING_SYSCTL_CONFIG_PATH}"', apply)
        # A drifted or missing key must never fail a daemon start.
        self.assertIn('-p "${HARDENING_SYSCTL_CONFIG_PATH}" >/dev/null ||', apply)
        self.assertIn(
            'echo "warning: unable to apply ${HARDENING_SYSCTL_CONFIG_PATH}" >&2',
            apply,
        )
        self.assertIn(
            'HARDENING_SYSCTL_CONFIG_PATH="/etc/sysctl.d/'
            + bootstrap.KERNEL_HARDENING_SYSCTL_CONF_NAME
            + '"',
            body,
        )


class BootstrapKernelHardeningOrderTest(unittest.TestCase):
    # io_uring_disabled only refuses new rings: the project-host daemon's
    # event loop creates one at startup, so the setting must be in place
    # before any daemon start.
    def test_rootctl_applies_hardening_before_every_daemon_start(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        dispatch = body.split('case "${cmd}" in\n  start|ensure)', 1)[1]
        start = dispatch.split(";;", 1)[0]
        restart = dispatch.split("  restart)", 1)[1].split(";;", 1)[0]
        for name, branch in (("start|ensure", start), ("restart", restart)):
            self.assertIn("apply_kernel_hardening_sysctls", branch, name)
            self.assertLess(
                branch.index("apply_kernel_hardening_sysctls"),
                branch.index("run_daemon"),
                name,
            )

    def test_bootstrap_applies_hardening_before_starting_project_host(
        self,
    ) -> None:
        reconcile = inspect.getsource(bootstrap.run_reconcile)
        self.assertLess(
            reconcile.index("configure_kernel_sysctl_hardening("),
            reconcile.index("start_project_host("),
        )
        provision = inspect.getsource(bootstrap.run_provision)
        self.assertIn("configure_kernel_sysctl_hardening(", provision)
        bootstrap_flow = inspect.getsource(bootstrap.run_bootstrap)
        self.assertLess(
            bootstrap_flow.index("run_provision("),
            bootstrap_flow.index("start_project_host("),
        )

    def test_rootctl_hardening_never_fails_a_daemon_start(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        function = "apply_kernel_hardening_sysctls() {" + body.split(
            "apply_kernel_hardening_sysctls() {", 1
        )[1].split("\n}\n", 1)[0] + "\n}\n"
        with tempfile.TemporaryDirectory() as tmpdir:
            conf = Path(tmpdir) / "92.conf"
            for sysctl_rc in (0, 1):
                result = subprocess.run(
                    [
                        "bash",
                        "-c",
                        "set -euo pipefail\n"
                        f"HARDENING_SYSCTL_CONFIG_PATH='{conf}'\n"
                        f"sysctl() {{ return {sysctl_rc}; }}\n"
                        + function
                        + "apply_kernel_hardening_sysctls\necho started\n",
                    ],
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, "started\n")
                self.assertEqual(
                    conf.read_text(encoding="utf-8"),
                    bootstrap.kernel_hardening_sysctl_conf(),
                )
                self.assertEqual(
                    "unable to apply" in result.stderr, sysctl_rc != 0
                )

    def test_helper_only_reconcile_applies_hardening(self) -> None:
        self.assertIn(
            "configure_kernel_sysctl_hardening(",
            inspect.getsource(bootstrap.run_reconcile_helpers),
        )


class BootstrapInotifyLimitsTest(unittest.TestCase):
    def test_configures_inotify_quotas_for_project_workloads(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            calls: list[tuple[list[str], str]] = []
            stale_conf = (
                Path(tmpdir) / "sysctl.d" / "60-cocalc-project-host-inotify.conf"
            )
            stale_conf.parent.mkdir(parents=True)
            stale_conf.write_text(
                "[fs.inotify]\nmax_user_instances = 100\n", encoding="utf-8"
            )

            original = bootstrap.run_best_effort
            bootstrap.run_best_effort = (
                lambda _cfg, args, desc: calls.append((args, desc))
            )
            try:
                bootstrap.configure_inotify_limits(
                    cfg, sysctl_dir=Path(tmpdir) / "sysctl.d"
                )
            finally:
                bootstrap.run_best_effort = original

            conf = Path(tmpdir) / "sysctl.d" / "60-cocalc-project-host-inotify.conf"
            self.assertFalse(conf.exists())
            self.assertEqual(
                calls,
                [
                    (
                        ["sysctl", "-w", "fs.inotify.max_user_instances=8192"],
                        "sysctl fs.inotify.max_user_instances",
                    ),
                    (
                        ["sysctl", "-w", "fs.inotify.max_user_watches=2097152"],
                        "sysctl fs.inotify.max_user_watches",
                    ),
                    (
                        ["sysctl", "-w", "fs.inotify.max_queued_events=65536"],
                        "sysctl fs.inotify.max_queued_events",
                    ),
                ],
            )


class BootstrapJournaldLimitsTest(unittest.TestCase):
    def test_unchanged_limits_do_not_restart_or_vacuum_journald(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            dropin_dir = Path(tmpdir) / "journald.conf.d"
            dropin_dir.mkdir()
            (dropin_dir / "90-cocalc-root-disk.conf").write_text(
                "[Journal]\nSystemMaxUse=200M\nRuntimeMaxUse=100M\n",
                encoding="utf-8",
            )
            calls = []
            original_run_best_effort = bootstrap.run_best_effort
            original_which = bootstrap.shutil.which
            try:
                bootstrap.run_best_effort = lambda *args, **kwargs: calls.append(
                    (args, kwargs)
                )
                bootstrap.shutil.which = lambda _name: "/usr/bin/systemctl"
                bootstrap.configure_journald_limits(
                    cfg,
                    dropin_dir=dropin_dir,
                )
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.shutil.which = original_which

            self.assertEqual(calls, [])

    def test_changed_limits_use_nonblocking_bounded_operations(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            dropin_dir = Path(tmpdir) / "journald.conf.d"
            calls = []
            original_run_best_effort = bootstrap.run_best_effort
            original_which = bootstrap.shutil.which
            try:
                bootstrap.run_best_effort = lambda *args, **kwargs: calls.append(
                    (args, kwargs)
                )
                bootstrap.shutil.which = lambda _name: "/usr/bin/tool"
                bootstrap.configure_journald_limits(
                    cfg,
                    dropin_dir=dropin_dir,
                )
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.shutil.which = original_which

            self.assertEqual(
                (dropin_dir / "90-cocalc-root-disk.conf").read_text(
                    encoding="utf-8"
                ),
                "[Journal]\nSystemMaxUse=200M\nRuntimeMaxUse=100M\n",
            )
            self.assertEqual(
                calls,
                [
                    (
                        (
                            cfg,
                            [
                                "systemctl",
                                "restart",
                                "--no-block",
                                "systemd-journald",
                            ],
                            "queue systemd-journald restart",
                        ),
                        {"timeout": 15},
                    ),
                    (
                        (
                            cfg,
                            ["journalctl", "--vacuum-size=200M"],
                            "vacuum systemd journal",
                        ),
                        {"timeout": 60},
                    ),
                ],
            )


class BootstrapRsyslogLimitsTest(unittest.TestCase):
    def test_unchanged_limits_do_not_queue_rotation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            logrotate_path = Path(tmpdir) / "logrotate.d" / "rsyslog"
            logrotate_path.parent.mkdir()
            logrotate_path.write_text(
                bootstrap.RSYSLOG_LOGROTATE_CONTENT,
                encoding="utf-8",
            )
            rsyslog_config_dir = Path(tmpdir) / "rsyslog.d"
            rsyslog_config_dir.mkdir()
            (rsyslog_config_dir / "50-default.conf").write_text(
                f"{bootstrap.RSYSLOG_HEADLESS_OUTPUT_COMMENT}\n"
                "# *.emerg :omusrmsg:*\n",
                encoding="utf-8",
            )
            calls = []
            original_run_best_effort = bootstrap.run_best_effort
            try:
                bootstrap.run_best_effort = lambda *args, **kwargs: calls.append(
                    (args, kwargs)
                )
                bootstrap.configure_rsyslog_limits(
                    cfg,
                    logrotate_path=logrotate_path,
                    rsyslog_config_dir=rsyslog_config_dir,
                )
            finally:
                bootstrap.run_best_effort = original_run_best_effort

            self.assertEqual(calls, [])

    def test_changed_limits_queue_nonblocking_rotation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            logrotate_path = Path(tmpdir) / "logrotate.d" / "rsyslog"
            logrotate_path.parent.mkdir()
            rsyslog_config_dir = Path(tmpdir) / "rsyslog.d"
            calls = []
            original_run_best_effort = bootstrap.run_best_effort
            original_which = bootstrap.shutil.which
            try:
                bootstrap.run_best_effort = lambda *args, **kwargs: calls.append(
                    (args, kwargs)
                )
                bootstrap.shutil.which = lambda _name: "/usr/bin/systemctl"
                bootstrap.configure_rsyslog_limits(
                    cfg,
                    logrotate_path=logrotate_path,
                    rsyslog_config_dir=rsyslog_config_dir,
                )
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.shutil.which = original_which

            self.assertEqual(
                logrotate_path.read_text(encoding="utf-8"),
                bootstrap.RSYSLOG_LOGROTATE_CONTENT,
            )
            self.assertEqual(
                calls,
                [
                    (
                        (
                            cfg,
                            [
                                "systemctl",
                                "start",
                                "--no-block",
                                "logrotate.service",
                            ],
                            "queue classic system log rotation",
                        ),
                        {"timeout": 15},
                    )
                ],
            )

    def test_disables_headless_interactive_delivery(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            logrotate_path = Path(tmpdir) / "logrotate.d" / "rsyslog"
            logrotate_path.parent.mkdir()
            logrotate_path.write_text(
                bootstrap.RSYSLOG_LOGROTATE_CONTENT,
                encoding="utf-8",
            )
            rsyslog_config_dir = Path(tmpdir) / "rsyslog.d"
            rsyslog_config_dir.mkdir()
            default_config_path = rsyslog_config_dir / "50-default.conf"
            default_config_path.write_text(
                "auth,authpriv.* /var/log/auth.log\n"
                "*.emerg                 :omusrmsg:*\n",
                encoding="utf-8",
            )
            google_config_path = rsyslog_config_dir / "90-google.conf"
            google_config_path.write_text(
                "daemon,kern.* /dev/console\n",
                encoding="utf-8",
            )
            calls = []
            original_run_best_effort = bootstrap.run_best_effort
            original_which = bootstrap.shutil.which
            try:
                bootstrap.run_best_effort = lambda *args, **kwargs: calls.append(
                    (args, kwargs)
                )
                bootstrap.shutil.which = lambda _name: "/usr/bin/systemctl"
                bootstrap.configure_rsyslog_limits(
                    cfg,
                    logrotate_path=logrotate_path,
                    rsyslog_config_dir=rsyslog_config_dir,
                )
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.shutil.which = original_which

            self.assertEqual(
                default_config_path.read_text(encoding="utf-8"),
                "auth,authpriv.* /var/log/auth.log\n"
                f"{bootstrap.RSYSLOG_HEADLESS_OUTPUT_COMMENT}\n"
                "# *.emerg                 :omusrmsg:*\n",
            )
            self.assertEqual(
                google_config_path.read_text(encoding="utf-8"),
                f"{bootstrap.RSYSLOG_HEADLESS_OUTPUT_COMMENT}\n"
                "# daemon,kern.* /dev/console\n",
            )
            self.assertEqual(
                calls,
                [
                    (
                        (
                            cfg,
                            [
                                "systemctl",
                                "restart",
                                "--no-block",
                                "rsyslog.service",
                            ],
                            "queue rsyslog restart after disabling interactive delivery",
                        ),
                        {"timeout": 15},
                    )
                ],
            )


class BootstrapSubidAllocationTest(unittest.TestCase):
    def test_rewrites_user_subid_ranges_to_the_exact_contract(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "subuid"
            path.write_text("ubuntu:100000:65536\n", encoding="utf-8")

            changed = bootstrap.ensure_exact_subid_file(
                path, "cocalc-host", bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES
            )

            self.assertTrue(changed)
            lines = path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], "ubuntu:100000:65536")
            self.assertEqual(lines[1], "cocalc-host:231072:65536")
            self.assertEqual(lines[2], "cocalc-host:327680:4128768")

    def test_keeps_existing_exact_subid_ranges(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "subgid"
            path.write_text(
                "cocalc-host:231072:65536\ncocalc-host:327680:4128768\n",
                encoding="utf-8",
            )

            changed = bootstrap.ensure_exact_subid_file(
                path, "cocalc-host", bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES
            )

            self.assertFalse(changed)
            self.assertEqual(
                path.read_text(encoding="utf-8"),
                "cocalc-host:231072:65536\ncocalc-host:327680:4128768\n",
            )

    def test_replaces_non_contract_ranges_for_runtime_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "subuid"
            path.write_text(
                "ubuntu:100000:65536\ncocalc-host:100000:65536\n",
                encoding="utf-8",
            )

            changed = bootstrap.ensure_exact_subid_file(
                path, "cocalc-host", bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES
            )

            self.assertTrue(changed)
            lines = path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], "ubuntu:100000:65536")
            self.assertEqual(lines[1], "cocalc-host:231072:65536")
            self.assertEqual(lines[2], "cocalc-host:327680:4128768")


class BootstrapStateFilesTest(unittest.TestCase):
    def test_writes_split_state_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            lifecycle_export_dir = Path(tmpdir) / "public-lifecycle"
            cfg = replace(
                cfg,
                conat_url="https://hub.example.invalid/conat/master-token",
                status_url="https://hub.example.invalid/bootstrap/status",
                bootstrap_token="bootstrap-secret",
                ca_cert_path="/etc/ssl/cocalc-ca.pem",
                project_host_bundle=replace(
                    cfg.project_host_bundle,
                    root="/opt/cocalc/project-host/bundles",
                    version="project-host-version",
                ),
                project_bundle=replace(
                    cfg.project_bundle,
                    root="/opt/cocalc/project/bundles",
                ),
                tools_bundle=replace(
                    cfg.tools_bundle,
                    root="/opt/cocalc/tools",
                ),
            )
            original_resolve = bootstrap.resolve_runtime_user_identity
            original_export_dir = bootstrap.BOOTSTRAP_LIFECYCLE_EXPORT_DIR
            try:
                bootstrap.resolve_runtime_user_identity = lambda _cfg: (2000, 2000)
                bootstrap.BOOTSTRAP_LIFECYCLE_EXPORT_DIR = lifecycle_export_dir
                bootstrap.write_bootstrap_state_files(cfg)
            finally:
                bootstrap.resolve_runtime_user_identity = original_resolve
                bootstrap.BOOTSTRAP_LIFECYCLE_EXPORT_DIR = original_export_dir

            facts = json.loads(
                (Path(cfg.bootstrap_dir) / "bootstrap-host-facts.json").read_text(
                    encoding="utf-8"
                )
            )
            desired = json.loads(
                (Path(cfg.bootstrap_dir) / "bootstrap-desired-state.json").read_text(
                    encoding="utf-8"
                )
            )
            state = json.loads(
                (Path(cfg.bootstrap_dir) / "bootstrap-state.json").read_text(
                    encoding="utf-8"
                )
            )
            public_desired = json.loads(
                (lifecycle_export_dir / "bootstrap-desired-state.json").read_text(
                    encoding="utf-8"
                )
            )
            public_state = json.loads(
                (lifecycle_export_dir / "bootstrap-state.json").read_text(
                    encoding="utf-8"
                )
            )

            self.assertEqual(facts["runtime_user"], "missing-runtime-user")
            self.assertEqual(desired["bootstrap"]["selector"], "latest")
            self.assertEqual(
                desired["bootstrap_connection"]["conat_url"],
                "https://hub.example.invalid/conat/master-token",
            )
            self.assertEqual(
                desired["bootstrap_connection"]["bootstrap_token"],
                "bootstrap-secret",
            )
            self.assertEqual(
                desired["project_host_bundle"]["root"],
                "/opt/cocalc/project-host/bundles",
            )
            self.assertEqual(
                desired["runtime_user_contract"]["identity"],
                "missing-runtime-user:2000:2000",
            )
            self.assertEqual(
                desired["runtime_user_contract"]["fingerprint"],
                bootstrap.runtime_userns_map_fingerprint(
                    [
                        "0 2000 1",
                        "1 231072 65536",
                        "65537 327680 4128768",
                    ],
                    [
                        "0 2000 1",
                        "1 231072 65536",
                        "65537 327680 4128768",
                    ],
                ),
            )
            self.assertEqual(state["runtime_user_contract"]["user"], "missing-runtime-user")
            self.assertIn("installed", state)
            self.assertNotIn("bootstrap_connection", public_desired)
            self.assertNotIn("env_lines", public_desired)
            self.assertNotIn("bootstrap-secret", json.dumps(public_desired))
            self.assertEqual(public_desired["tools_bundle"]["retention_lock_protocol"], 1)
            self.assertEqual(public_desired["tools_bundle"]["root"], cfg.tools_bundle.root)
            self.assertEqual(
                public_desired["project_host_bundle"],
                {
                    "root": "/opt/cocalc/project-host/bundles",
                    "version": "project-host-version",
                },
            )
            self.assertEqual(
                public_state["runtime_user_contract"]["user"],
                "missing-runtime-user",
            )
            self.assertEqual(lifecycle_export_dir.stat().st_mode & 0o777, 0o755)
            self.assertEqual(
                (lifecycle_export_dir / "bootstrap-state.json").stat().st_mode
                & 0o777,
                0o644,
            )


class CocalcInstallRootTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        patcher = mock.patch.object(bootstrap, "COCALC_INSTALL_ROOT", self.base)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = mock.patch.object(bootstrap, "log_line")
        patcher.start()
        self.addCleanup(patcher.stop)

    def assert_install_root_migration(self, *, prepare: bool) -> None:
        cfg = replace(make_cfg(str(self.base)), ssh_user="cocalc-host")
        runtime_owner = (2000, 2000)
        owners = {self.base: runtime_owner}
        children = []
        for name in ("project-host", "project-bundles", "tools", "container-runtime"):
            path = self.base / name
            path.mkdir()
            path.chmod(0o775)
            (path / "keep").write_text("runtime data")
            owners[path] = owners[path / "keep"] = runtime_owner
            children.append(path)
        original_lstat = Path.lstat
        original_mkdir = Path.mkdir
        migrations = []
        chowns = []

        def lstat(path, *args, **kwargs):
            values = list(original_lstat(path, *args, **kwargs))
            values[4], values[5] = owners.get(path, (0, 0))
            return os.stat_result(values)

        def fchown(fd, uid, gid):
            path = Path(os.readlink(f"/proc/self/fd/{fd}"))
            migrations.append((path, uid, gid))
            owners[path] = (uid, gid)

        def chown(path, uid, gid, **_kwargs):
            path = Path(path)
            chowns.append(path)
            owners[path] = (uid, gid)

        def mkdir(path, *args, **kwargs):
            if str(path) in {"/var/lib/cocalc", "/etc/cocalc", "/mnt/cocalc"}:
                return None
            return original_mkdir(path, *args, **kwargs)

        with mock.patch.object(Path, "lstat", lstat), \
            mock.patch.object(Path, "mkdir", mkdir), \
            mock.patch.object(bootstrap.os, "fchown", fchown), \
            mock.patch.object(bootstrap.os, "chown", chown), \
            mock.patch.object(bootstrap, "run_best_effort") as commands:
            if prepare:
                state = self.base / "state"
                state.mkdir()
                state.chmod(0o775)
                owners[state] = runtime_owner
                (state / "keep").write_text("state")
                owners[state / "keep"] = runtime_owner
                with mock.patch.object(bootstrap, "COCALC_STATE_ROOT", state), \
                        mock.patch.object(bootstrap.os, "geteuid", return_value=0):
                    bootstrap.prepare_dirs(cfg)
                self.assertEqual(owners[self.base], (0, 0))
                # /var/lib/cocalc is root's now; only that inode migrates.
                self.assertEqual(owners[state], (0, 0))
                self.assertEqual(state.stat().st_mode & 0o777, 0o755)
                self.assertEqual(owners[state / "keep"], runtime_owner)
                commands.assert_not_called()
                migrations.remove((state, 0, 0))
            bootstrap.ensure_cocalc_install_root()
            self.assertEqual(owners[self.base], (0, 0))
            self.assertEqual(self.base.stat().st_mode & 0o777, 0o755)
            self.assertTrue(migrations)
            self.assertEqual(set(migrations), {(self.base, 0, 0)})
            for child in children:
                self.assertEqual(owners[child], runtime_owner)
                self.assertEqual(owners[child / "keep"], runtime_owner)
                self.assertEqual(child.stat().st_mode & 0o777, 0o775)
                self.assertEqual((child / "keep").read_text(), "runtime data")
                self.assertNotIn(child, chowns)
                self.assertNotIn(child / "keep", chowns)

    def test_prepare_dirs_then_install_preserves_runtime_children(self) -> None:
        self.assert_install_root_migration(prepare=True)

    def test_existing_host_install_migrates_only_parent(self) -> None:
        self.assert_install_root_migration(prepare=False)

    def test_image_link_migration_touches_only_root_owned_links(self) -> None:
        cfg = replace(make_cfg(str(self.base)), ssh_user="cocalc-host")
        cache = self.base / "cache" / "images"
        image = cache / "ubuntu"
        (image / "etc").mkdir(parents=True)
        (image / "var").mkdir()
        os.symlink("/proc/mounts", image / "etc" / "mtab")
        os.symlink("/run", image / "var" / "run")
        (cache / ".ubuntu.json").write_text("{}")
        other = cache / "planted"
        other.mkdir()
        os.symlink(self.base, other / "etc")  # a symlinked parent: never followed
        subuid = self.base / "subuid"
        subuid.write_text("cocalc-host:231072:65536\nother:100000:65536\n")
        chowns = []
        real_stat = os.stat

        def fake_stat(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            if not kwargs.get("follow_symlinks", True) and stat.S_ISLNK(info.st_mode):
                values = list(info)
                values[4] = values[5] = 0
                return os.stat_result(values)
            return info

        def fake_chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
            chowns.append((os.readlink(f"/proc/self/fd/{dir_fd}"), path, uid, gid, follow_symlinks))

        with mock.patch.object(bootstrap.os, "stat", side_effect=fake_stat), \
                mock.patch.object(bootstrap.os, "chown", side_effect=fake_chown):
            self.assertEqual(bootstrap.migrate_image_root_links(cfg, cache, subuid, subuid), 2)
        self.assertEqual(
            sorted(chowns),
            [(f"{image}/etc", "mtab", 231072, 231072, False), (f"{image}/var", "run", 231072, 231072, False)],
        )
        # A symlinked cache root is refused outright.
        link = self.base / "cache-link"
        os.symlink(cache, link)
        self.assertEqual(bootstrap.migrate_image_root_links(cfg, link, subuid, subuid), 0)
        self.assertEqual(bootstrap.migrate_image_root_links(cfg, self.base / "missing", subuid, subuid), 0)

    def test_install_root_migration_rejects_symlink(self) -> None:
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()
        redirected = self.base / "redirected"
        redirected.symlink_to(elsewhere, target_is_directory=True)
        with mock.patch.object(bootstrap, "COCALC_INSTALL_ROOT", redirected), \
            mock.patch.object(bootstrap.os, "fchown") as chown, \
            self.assertRaisesRegex(RuntimeError, "symlink"):
            bootstrap.ensure_cocalc_install_root()
        chown.assert_not_called()


class BootstrapRuntimeUserContractTest(unittest.TestCase):
    def test_runtime_manager_prepares_default_podman_runtime_dir(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        cfg = replace(cfg, ssh_user="runtime-user")
        prepared = []
        original_getpwnam = bootstrap.pwd.getpwnam
        original_which = bootstrap.shutil.which
        original_read_env = bootstrap.read_env_assignments
        original_ensure_dir = bootstrap.ensure_owned_runtime_dir
        try:
            bootstrap.pwd.getpwnam = lambda _user: type(
                "Pwd", (), {"pw_uid": 2000, "pw_gid": 2000}
            )()
            bootstrap.shutil.which = lambda _name: None
            bootstrap.read_env_assignments = lambda _path: {}
            bootstrap.ensure_owned_runtime_dir = (
                lambda path, uid, gid: prepared.append((str(path), uid, gid))
            )

            bootstrap.ensure_runtime_user_manager(cfg)
        finally:
            bootstrap.pwd.getpwnam = original_getpwnam
            bootstrap.shutil.which = original_which
            bootstrap.read_env_assignments = original_read_env
            bootstrap.ensure_owned_runtime_dir = original_ensure_dir

        self.assertEqual(
            prepared,
            [
                ("/run/user/2000", 2000, 2000),
                ("/run/user/2000", 2000, 2000),
                ("/mnt/cocalc/data/tmp/cocalc-podman-runtime-2000", 2000, 2000),
            ],
        )

    def test_bounded_capture_kills_hung_process_group(self) -> None:
        started = time.monotonic()
        result = bootstrap.run_bounded_capture(
            [sys.executable, "-c", "import time; time.sleep(60)"], 0.05
        )
        self.assertEqual(result.returncode, 124)
        self.assertLess(time.monotonic() - started, 2)

    def test_runtime_user_contract_stops_after_timed_out_uid_probe(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        cfg = replace(cfg, ssh_user=pwd.getpwuid(os.getuid()).pw_name)
        calls = []
        original_which = bootstrap.shutil.which
        original_probe = bootstrap.run_bounded_capture
        try:
            bootstrap.shutil.which = lambda _name: "/usr/bin/podman"

            def fake_probe(args, timeout_s):
                calls.append((args, timeout_s))
                return subprocess.CompletedProcess(args, 124, "", "timed out")

            bootstrap.run_bounded_capture = fake_probe
            contract = bootstrap.read_current_runtime_user_contract(cfg)
        finally:
            bootstrap.shutil.which = original_which
            bootstrap.run_bounded_capture = original_probe

        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], bootstrap.RUNTIME_USERNS_MAP_PROBE_TIMEOUT_S)
        self.assertNotIn("uid_map", contract)
        self.assertEqual(contract["probe_error"], "timed out")

    def test_runtime_user_contract_repairs_stale_boot_state_and_retries(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        cfg = replace(cfg, ssh_user=pwd.getpwuid(os.getuid()).pw_name)
        calls = []
        repairs = []
        original_which = bootstrap.shutil.which
        original_probe = bootstrap.run_bounded_capture
        original_repair = bootstrap.repair_stale_podman_boot_state
        try:
            bootstrap.shutil.which = lambda _name: "/usr/bin/podman"

            def fake_probe(args, timeout_s):
                calls.append((args, timeout_s))
                if len(calls) == 1:
                    return subprocess.CompletedProcess(
                        args,
                        125,
                        "",
                        "current system boot ID differs from cached boot ID; "
                        "an unhandled reboot has occurred",
                    )
                map_text = "0 2000 1\n1 231072 65536\n65537 327680 4128768\n"
                return subprocess.CompletedProcess(args, 0, map_text, "")

            bootstrap.run_bounded_capture = fake_probe
            bootstrap.repair_stale_podman_boot_state = lambda _cfg, **kwargs: repairs.append(
                kwargs
            )
            contract = bootstrap.read_current_runtime_user_contract(cfg)
            self.assertEqual(len(calls), 3)
            repairs[0]["run_as_runtime_user"](["rm", "-rf", "--", "/a b"])
            self.assertEqual(
                calls[-1][0][-3:],
                ["bash", "-lc", 'cd "$HOME" && exec rm -rf -- \'/a b\''],
            )
            self.assertEqual(calls[-1][1], bootstrap.RUNTIME_TREE_REMOVE_TIMEOUT_S)
        finally:
            bootstrap.shutil.which = original_which
            bootstrap.run_bounded_capture = original_probe
            bootstrap.repair_stale_podman_boot_state = original_repair

        self.assertEqual(len(repairs), 1)
        self.assertEqual(repairs[0]["uid"], os.getuid())
        self.assertEqual(repairs[0]["podman_unshare"][-2:], ["/usr/bin/podman", "unshare"])
        self.assertIn("fingerprint", contract)
        self.assertNotIn("probe_error", contract)

    def test_stale_boot_detection_includes_runtime_namespace_failures(self) -> None:
        for error in (
            "current system boot ID differs from cached boot ID",
            "Error: cannot re-exec process to join the existing user namespace",
            "cannot join the existing user namespace",
            "failed to reexec runtime",
            "invalid internal status",
            "cannot set user namespace",
        ):
            with self.subTest(error=error):
                proc = subprocess.CompletedProcess([], 125, "", error)
                self.assertTrue(bootstrap.podman_has_stale_boot_state(proc))
        for error in (
            "operation timed out",
            "cannot set user namespace mode when joining pod with infra container",
        ):
            proc = subprocess.CompletedProcess([], 125, "", error)
            self.assertFalse(bootstrap.podman_has_stale_boot_state(proc))

    def test_stale_boot_repair_refuses_live_project_runtimes(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        original_active = bootstrap.project_host_runtime_is_active
        try:
            bootstrap.project_host_runtime_is_active = lambda: True
            with self.assertRaisesRegex(RuntimeError, "project runtimes are active"):
                bootstrap.repair_stale_podman_boot_state(
                    cfg,
                    uid=2000,
                    gid=2000,
                    runtime_dir=bootstrap.default_podman_runtime_dir(2000),
                    run_as_runtime_user=lambda argv: self.fail(argv),
                )
        finally:
            bootstrap.project_host_runtime_is_active = original_active

    def test_stale_boot_repair_only_removes_boot_scoped_paths(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        cfg = replace(cfg, ssh_user="cocalc-host")
        removed = []
        owned = []
        original_active = bootstrap.project_host_runtime_is_active
        original_exists = Path.exists
        original_is_symlink = Path.is_symlink
        original_remove = bootstrap.remove_runtime_tree
        original_ensure_owned = bootstrap.ensure_owned_runtime_dir
        runner = lambda argv: None
        try:
            bootstrap.project_host_runtime_is_active = lambda: False
            Path.exists = lambda _self: True  # type: ignore[method-assign]
            Path.is_symlink = lambda _self: False  # type: ignore[method-assign]
            bootstrap.remove_runtime_tree = lambda path, run, unshare, runtime_ids: removed.append(
                (str(path), run, unshare, runtime_ids)
            )
            bootstrap.ensure_owned_runtime_dir = (
                lambda path, uid, gid: owned.append((str(path), uid, gid))
            )
            bootstrap.repair_stale_podman_boot_state(
                cfg,
                uid=2000,
                gid=2000,
                runtime_dir=bootstrap.default_podman_runtime_dir(2000),
                run_as_runtime_user=runner,
                podman_unshare=["podman", "unshare"],
            )
        finally:
            bootstrap.project_host_runtime_is_active = original_active
            Path.exists = original_exists  # type: ignore[method-assign]
            Path.is_symlink = original_is_symlink  # type: ignore[method-assign]
            bootstrap.remove_runtime_tree = original_remove
            bootstrap.ensure_owned_runtime_dir = original_ensure_owned

        # the stale pause state first, so that `podman unshare` can work
        self.assertEqual(
            removed,
            [
                (
                    "/mnt/cocalc/data/tmp/cocalc-podman-runtime-2000/libpod/tmp",
                    runner,
                    ["podman", "unshare"],
                    (2000, 2000),
                ),
                (
                    "/run/cocalc/containers/rootless/cocalc-host",
                    runner,
                    ["podman", "unshare"],
                    (2000, 2000),
                ),
            ],
        )
        self.assertEqual(
            owned,
            [
                ("/run/cocalc/containers/rootless/cocalc-host", 2000, 2000),
                ("/mnt/cocalc/data/tmp/cocalc-podman-runtime-2000", 2000, 2000),
            ],
        )
        self.assertFalse(any("/containers/rootless/" in path for path in removed[1:]))

    def test_runtime_user_contract_uses_managed_podman(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            cfg = replace(cfg, ssh_user=pwd.getpwuid(os.getuid()).pw_name)
            current = Path(tmpdir) / "runtime" / "current"
            podman = current / "bin" / "podman"
            conf = current / "etc" / "containers" / "containers.conf"
            podman.parent.mkdir(parents=True)
            conf.parent.mkdir(parents=True)
            podman.write_text("#!/bin/sh\n", encoding="utf-8")
            podman.chmod(0o755)
            conf.write_text("[engine]\n", encoding="utf-8")
            calls = []
            original_current = os.environ.get("COCALC_CONTAINER_RUNTIME_CURRENT")
            original_probe = bootstrap.run_bounded_capture
            try:
                os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = str(current)

                def fake_probe(args, timeout_s):
                    calls.append((args, timeout_s))
                    map_text = "0 2000 1\n1 231072 65536\n65537 327680 4128768\n"
                    return subprocess.CompletedProcess(args, 0, map_text, "")

                bootstrap.run_bounded_capture = fake_probe
                contract = bootstrap.read_current_runtime_user_contract(cfg)
            finally:
                bootstrap.run_bounded_capture = original_probe
                if original_current is None:
                    os.environ.pop("COCALC_CONTAINER_RUNTIME_CURRENT", None)
                else:
                    os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = original_current

            self.assertEqual(len(calls), 2)
            self.assertIn(str(podman), calls[0][0][-1])
            self.assertIn(
                f"CONTAINERS_CONF_OVERRIDE={conf}",
                calls[0][0],
            )
            self.assertTrue(
                any(value.startswith("XDG_RUNTIME_DIR=") for value in calls[0][0])
            )
            self.assertIn("fingerprint", contract)

    def test_runtime_user_contract_uses_loaded_podman_apparmor_profile(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            cfg = replace(cfg, ssh_user=pwd.getpwuid(os.getuid()).pw_name)
            current = Path(tmpdir) / "runtime" / "current"
            podman = current / "bin" / "podman"
            conf = current / "etc" / "containers" / "containers.conf"
            podman.parent.mkdir(parents=True)
            conf.parent.mkdir(parents=True)
            podman.write_text("#!/bin/sh\n", encoding="utf-8")
            podman.chmod(0o755)
            conf.write_text("[engine]\n", encoding="utf-8")
            calls = []
            original_current = os.environ.get("COCALC_CONTAINER_RUNTIME_CURRENT")
            original_probe = bootstrap.run_bounded_capture
            original_run = bootstrap.subprocess.run
            original_which = bootstrap.shutil.which
            try:
                os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = str(current)
                bootstrap.shutil.which = lambda name: (
                    "/usr/bin/aa-exec" if name == "aa-exec" else original_which(name)
                )
                bootstrap.subprocess.run = lambda *args, **kwargs: subprocess.CompletedProcess(
                    args[0], 0
                )

                def fake_probe(args, timeout_s):
                    calls.append((args, timeout_s))
                    map_text = "0 2000 1\n1 231072 65536\n65537 327680 4128768\n"
                    return subprocess.CompletedProcess(args, 0, map_text, "")

                bootstrap.run_bounded_capture = fake_probe
                contract = bootstrap.read_current_runtime_user_contract(cfg)
            finally:
                bootstrap.run_bounded_capture = original_probe
                bootstrap.subprocess.run = original_run
                bootstrap.shutil.which = original_which
                if original_current is None:
                    os.environ.pop("COCALC_CONTAINER_RUNTIME_CURRENT", None)
                else:
                    os.environ["COCALC_CONTAINER_RUNTIME_CURRENT"] = original_current

            self.assertEqual(len(calls), 2)
            for args, _timeout_s in calls:
                self.assertIn(
                    f"/usr/bin/aa-exec -p podman -- {podman} unshare cat",
                    args[-1],
                )
            self.assertIn("fingerprint", contract)

    def test_runtime_user_contract_skips_missing_podman_apparmor_profile(self) -> None:
        original_run = bootstrap.subprocess.run
        original_which = bootstrap.shutil.which
        try:
            bootstrap.shutil.which = lambda name: (
                "/usr/bin/aa-exec" if name == "aa-exec" else original_which(name)
            )
            bootstrap.subprocess.run = lambda *args, **kwargs: subprocess.CompletedProcess(
                args[0], 1
            )
            self.assertEqual(bootstrap.podman_apparmor_exec_prefix(), [])
        finally:
            bootstrap.subprocess.run = original_run
            bootstrap.shutil.which = original_which

    def test_verify_runtime_user_contract_raises_on_drift(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        original_expected = bootstrap.expected_runtime_user_contract
        original_read = bootstrap.read_current_runtime_user_contract
        try:
            bootstrap.expected_runtime_user_contract = lambda _cfg: {
                "identity": "cocalc-host:1002:1003",
                "subuid_ranges": ["231072:65536", "327680:4128768"],
                "subgid_ranges": ["231072:65536", "327680:4128768"],
                "uid_map": ["0 1002 1", "1 231072 65536", "65537 327680 4128768"],
                "gid_map": ["0 1003 1", "1 231072 65536", "65537 327680 4128768"],
                "fingerprint": "expected",
            }
            bootstrap.read_current_runtime_user_contract = lambda _cfg: {
                "identity": "cocalc-host:1002:1003",
                "subuid_ranges": ["231072:65536", "327680:4128768"],
                "subgid_ranges": ["231072:65536", "327680:4128768"],
                "uid_map": ["0 1002 1", "1 231072 65536", "65537 327680 4128768"],
                "gid_map": ["0 1003 1", "1 231072 65536", "65537 327680 4128768"],
                "fingerprint": "different",
                "probe_error": "current system boot ID differs from cached boot ID",
            }
            with self.assertRaisesRegex(
                RuntimeError,
                "podman probe failed: current system boot ID differs",
            ):
                bootstrap.verify_runtime_user_contract(cfg)
        finally:
            bootstrap.expected_runtime_user_contract = original_expected
            bootstrap.read_current_runtime_user_contract = original_read


class BootstrapRootlessPodmanResetTest(unittest.TestCase):
    def test_configure_podman_defers_live_runroot_migration(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            owned_dirs: list[tuple[str, list[str]]] = []
            home = Path(tmpdir) / "home"
            storage_conf = home / ".config" / "containers" / "storage.conf"
            storage_conf.parent.mkdir(parents=True)
            storage_conf.write_text(
                '[storage]\nrunroot = "/mnt/cocalc/data/containers/rootless/missing-runtime-user/run"\n',
                encoding="utf-8",
            )
            writes = []
            original_runtime_home = bootstrap.runtime_home
            original_runtime_active = bootstrap.project_host_runtime_is_active
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            try:
                bootstrap.runtime_home = lambda _cfg: str(home)
                bootstrap.project_host_runtime_is_active = lambda: True
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": writes.append(  # type: ignore[method-assign]
                    (str(self), text)
                )
                # never the real /mnt: record what would be set up
                with mock.patch.object(
                    bootstrap,
                    "ensure_runtime_owned_dirs",
                    lambda _cfg, root, children: owned_dirs.append((str(root), children)),
                ):
                    bootstrap.configure_podman(cfg)
            finally:
                bootstrap.runtime_home = original_runtime_home
                bootstrap.project_host_runtime_is_active = original_runtime_active
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]

            # written through a descriptor of the data dir, not by path
            self.assertEqual(writes, [])
            marker = Path(bootstrap.DATA_ROOT) / "containers" / "runroot-migration-pending"
            self.assertIn(
                "desired=/run/cocalc/containers/rootless/missing-runtime-user",
                marker.read_text(encoding="utf-8"),
            )
            marker.unlink()

    def test_configure_podman_does_not_clear_rootless_state_on_subuid_ownership(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            owned_dirs: list[tuple[str, list[str]]] = []
            recorded = []
            removed = []
            writes = []

            original_run_best_effort = bootstrap.run_best_effort
            original_runtime_home = bootstrap.runtime_home
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_has_unexpected = bootstrap.tree_has_unexpected_ownership
            original_rmtree = bootstrap.shutil.rmtree
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.runtime_home = lambda _cfg: str(Path(tmpdir) / "home")
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": writes.append(  # type: ignore[method-assign]
                    (str(self), text)
                )
                bootstrap.tree_has_unexpected_ownership = lambda *_args, **_kwargs: True
                bootstrap.shutil.rmtree = lambda path, ignore_errors=False: removed.append(
                    (str(path), ignore_errors)
                )
                # never the real /mnt: record what would be set up
                with mock.patch.object(
                    bootstrap,
                    "ensure_runtime_owned_dirs",
                    lambda _cfg, root, children: owned_dirs.append((str(root), children)),
                ):
                    bootstrap.configure_podman(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.runtime_home = original_runtime_home
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                bootstrap.tree_has_unexpected_ownership = original_has_unexpected
                bootstrap.shutil.rmtree = original_rmtree

            self.assertEqual([], removed)
            self.assertIn(
                (
                    "/etc/containers/containers.conf",
                    '[engine]\ncgroup_manager = "cgroupfs"\n',
                ),
                writes,
            )
            containers = Path(tmpdir) / "home" / ".config" / "containers"
            self.assertEqual(
                (containers / "containers.conf").read_text(encoding="utf-8"),
                '[engine]\ncgroup_manager = "cgroupfs"\n',
            )
            self.assertEqual(
                (containers / "storage.conf").read_text(encoding="utf-8"),
                '[storage]\ndriver = "overlay"\nrunroot = "/run/cocalc/containers/rootless/missing-runtime-user"\ngraphroot = "/mnt/cocalc/data/containers/rootless/missing-runtime-user/storage"\n',
            )
            self.assertIn(
                (
                    "/mnt/cocalc/data/containers/rootless/missing-runtime-user",
                    ["storage"],
                ),
                owned_dirs,
            )
            self.assertIn(
                (
                    [
                        "chown",
                        "missing-runtime-user:missing-runtime-user",
                        "/run/cocalc/containers/rootless/missing-runtime-user",
                    ],
                    "chown rootless podman runroot",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "chmod",
                        "0711",
                        "/run/cocalc",
                        "/run/cocalc/containers",
                        "/run/cocalc/containers/rootless",
                    ],
                    "make Podman runroot parents traversable",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "chmod",
                        "0700",
                        "/run/cocalc/containers/rootless/missing-runtime-user",
                    ],
                    "restrict rootless Podman runroot",
                ),
                recorded,
            )


class BootstrapRuntimeUserIdentityResolutionTest(unittest.TestCase):
    def test_prefers_first_shared_free_uid_gid_starting_at_2000(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        original_getpwnam = bootstrap.pwd.getpwnam
        original_getgrnam = bootstrap.grp.getgrnam
        original_getpwall = bootstrap.pwd.getpwall
        original_getgrall = bootstrap.grp.getgrall
        try:
            bootstrap.pwd.getpwnam = lambda _user: (_ for _ in ()).throw(KeyError())
            bootstrap.grp.getgrnam = lambda _user: (_ for _ in ()).throw(KeyError())
            bootstrap.pwd.getpwall = lambda: [
                type("Pwd", (), {"pw_uid": 2000})(),
                type("Pwd", (), {"pw_uid": 2001})(),
            ]
            bootstrap.grp.getgrall = lambda: [
                type("Grp", (), {"gr_gid": 2000})(),
                type("Grp", (), {"gr_gid": 2001})(),
            ]
            self.assertEqual(
                bootstrap.resolve_runtime_user_identity(cfg),
                (2002, 2002),
            )
        finally:
            bootstrap.pwd.getpwnam = original_getpwnam
            bootstrap.grp.getgrnam = original_getgrnam
            bootstrap.pwd.getpwall = original_getpwall
            bootstrap.grp.getgrall = original_getgrall

    def test_reuses_existing_runtime_group_gid_and_picks_free_uid(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        original_getpwnam = bootstrap.pwd.getpwnam
        original_getgrnam = bootstrap.grp.getgrnam
        original_getpwall = bootstrap.pwd.getpwall
        original_getgrall = bootstrap.grp.getgrall
        try:
            bootstrap.pwd.getpwnam = lambda _user: (_ for _ in ()).throw(KeyError())
            bootstrap.grp.getgrnam = lambda _user: type("Grp", (), {"gr_gid": 1500})()
            bootstrap.pwd.getpwall = lambda: [
                type("Pwd", (), {"pw_uid": 1500})(),
                type("Pwd", (), {"pw_uid": 2000})(),
            ]
            bootstrap.grp.getgrall = lambda: [type("Grp", (), {"gr_gid": 1500})()]
            self.assertEqual(
                bootstrap.resolve_runtime_user_identity(cfg),
                (2001, 1500),
            )
        finally:
            bootstrap.pwd.getpwnam = original_getpwnam
            bootstrap.grp.getgrnam = original_getgrnam
            bootstrap.pwd.getpwall = original_getpwall
            bootstrap.grp.getgrall = original_getgrall


class BootstrapLogRotationTest(unittest.TestCase):
    def test_rotates_large_bootstrap_log(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            log_path = Path(cfg.log_file)
            log_path.write_text("x" * (bootstrap.BOOTSTRAP_LOG_MAX_BYTES + 1), encoding="utf-8")

            bootstrap.rotate_bootstrap_log(cfg)

            self.assertFalse(log_path.exists())
            self.assertTrue(log_path.with_name("bootstrap.log.1").exists())


class BootstrapBundleFallbackManifestTest(unittest.TestCase):
    """A kept installed version whose directory is gone and that can't be
    downloaded falls back to the latest manifest instead of failing."""

    def make_fixture(self, tmpdir: str, *, fallback: bool):
        cfg = replace(make_cfg(tmpdir), bootstrap_user="", ssh_user="")
        root = Path(tmpdir) / "bundles"
        root.mkdir()
        tarball = Path(tmpdir) / "latest.tar.xz"
        with tarfile.open(tarball, mode="w:xz") as archive:
            payload = b"ok\n"
            member = tarfile.TarInfo("bundle/marker")
            member.size = len(payload)
            archive.addfile(member, io.BytesIO(payload))
        bundle = bootstrap.BundleSpec(
            url="https://example.invalid/software/project-host/kept/bundle-linux.tar.xz",
            sha256=None,
            remote=str(Path(tmpdir) / "download.tar.xz"),
            root=str(root),
            dir=str(root / "kept"),
            current=str(root / "current"),
            version="kept",
            fallback_manifest_url=(
                "https://example.invalid/software/project-host/latest-linux.json"
                if fallback
                else None
            ),
        )
        return cfg, bundle, root, tarball

    def download(self, tarball: Path):
        def fake_download(_cfg, url, dest):
            if "/kept/" in url:
                raise RuntimeError("HTTP Error 404: Not Found")
            Path(dest).write_bytes(tarball.read_bytes())

        return fake_download

    def test_falls_back_to_latest_manifest_when_kept_version_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_fixture(tmpdir, fallback=True)
            manifest = {
                "url": "https://example.invalid/software/project-host/latest-v/bundle-linux.tar.xz",
                "sha256": hashlib.sha256(tarball.read_bytes()).hexdigest(),
                "version": "latest-v",
            }
            with mock.patch.object(
                bootstrap, "download_file", side_effect=self.download(tarball)
            ) as download, mock.patch.object(
                bootstrap, "fetch_json", return_value=manifest
            ), mock.patch.object(bootstrap, "prune_bundle_versions"):
                resolved = bootstrap.extract_bundle_unlocked(cfg, bundle)
            # Without a checksum the kept version is never downloaded: only
            # the verified latest bundle is.
            self.assertEqual(
                [call.args[1] for call in download.call_args_list],
                [manifest["url"]],
            )
            self.assertEqual(resolved.version, "latest-v")
            self.assertEqual((root / "current").resolve(), root / "latest-v")
            self.assertTrue((root / "latest-v" / "marker").exists())

    def test_reuses_kept_version_when_installed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_fixture(tmpdir, fallback=True)
            (root / "kept").mkdir()
            with mock.patch.object(
                bootstrap, "download_file", side_effect=self.download(tarball)
            ) as download, mock.patch.object(bootstrap, "prune_bundle_versions"):
                resolved = bootstrap.extract_bundle_unlocked(cfg, bundle)
            download.assert_not_called()
            self.assertEqual(resolved.version, "kept")
            self.assertEqual((root / "current").resolve(), root / "kept")

    def test_fallback_manifest_survives_desired_state_rewrite(self) -> None:
        # record_operation_start rewrites bootstrap-desired-state.json before
        # extraction, and `bootstrap.py --only ...` reloads it later: the
        # fallback must round-trip or the guard against an unverified
        # download disappears on retries and subset refreshes.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            fallback = "https://example.invalid/software/project-host/latest-linux.json"
            cfg = replace(
                cfg,
                project_host_bundle=replace(
                    cfg.project_host_bundle, fallback_manifest_url=fallback
                ),
                project_bundle=replace(
                    cfg.project_bundle,
                    fallback_manifest_url="https://example.invalid/software/project/latest-linux.json",
                ),
            )
            state_dir = Path(tmpdir) / "state"
            state_dir.mkdir()
            (state_dir / "bootstrap-host-facts.json").write_text(
                json.dumps(bootstrap.build_host_facts(cfg))
            )
            (state_dir / "bootstrap-desired-state.json").write_text(
                json.dumps(bootstrap.build_desired_state(cfg))
            )
            reloaded = bootstrap.load_config(str(state_dir))
            self.assertEqual(reloaded.project_host_bundle.fallback_manifest_url, fallback)
            self.assertEqual(
                reloaded.project_bundle.fallback_manifest_url,
                "https://example.invalid/software/project/latest-linux.json",
            )
            self.assertIsNone(reloaded.tools_bundle.fallback_manifest_url)

    def test_raises_without_a_fallback_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, _root, tarball = self.make_fixture(tmpdir, fallback=False)
            with mock.patch.object(
                bootstrap, "download_file", side_effect=self.download(tarball)
            ), mock.patch.object(bootstrap, "prune_bundle_versions"):
                with self.assertRaises(RuntimeError):
                    bootstrap.extract_bundle_unlocked(cfg, bundle)


class RootNodeBindServiceCapabilityTest(unittest.TestCase):
    """The root-owned node (#1526): resolved under NODE_ROOT, opened without
    following a symlink, root's own regular file, not group/other-writable."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "node"
        self.version = self.root / "v24.1.0"
        (self.version / "bin").mkdir(parents=True)
        self.node = self.version / "bin" / "node"
        self.node.write_text("node\n", encoding="utf-8")
        self.node.chmod(0o755)
        (self.root / "current").symlink_to(self.version, target_is_directory=True)
        self.cfg = replace(make_cfg(tmp.name), env_lines=["COCALC_PROJECT_HOST_DIRECT_HTTPS_PORT=443"])
        self.set_calls: list = []
        self.logged: list[str] = []
        self.nvm_calls: list = []
        for name, value in (
            ("NODE_ROOT", self.root),
            ("log_line", lambda _cfg, line: self.logged.append(line)),
            ("set_nvm_node_bind_service_capability", lambda cfg: self.nvm_calls.append(cfg)),
        ):
            p = mock.patch.object(bootstrap, name, value)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(bootstrap.os, "setxattr", lambda fd, name, value: self.set_calls.append((os.fstat(fd), name, value)))
        p.start()
        self.addCleanup(p.stop)
        # the tests can't chown to root: the owner check is against the test uid
        real_fstat = os.fstat

        def fstat_as_root(fd):
            st = real_fstat(fd)
            if st.st_uid == os.getuid():
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, 0, 0, st.st_size, int(st.st_atime), int(st.st_mtime), int(st.st_ctime)))
            return st
        self.fstat_as_root = fstat_as_root

    def run_it(self, as_root=True):
        with mock.patch.object(bootstrap.os, "fstat", self.fstat_as_root if as_root else os.fstat):
            bootstrap.configure_node_bind_service_capability(self.cfg)

    def test_root_node_is_chosen_and_set_by_descriptor(self) -> None:
        self.run_it()
        self.assertEqual(self.nvm_calls, [])
        self.assertEqual(len(self.set_calls), 1)
        st, name, value = self.set_calls[0]
        self.assertEqual(st.st_ino, self.node.stat().st_ino)
        self.assertEqual(name, "security.capability")
        self.assertEqual(value.hex(), "0100000200040000" + "00" * 12)
        self.assertFalse(any("refusing" in l for l in self.logged))

    def test_symlinked_root_node_binary_is_refused(self) -> None:
        real = self.version / "bin" / "node-real"
        self.node.rename(real)
        self.node.symlink_to(real)
        self.run_it()
        self.assertEqual(self.set_calls, [])
        self.assertTrue(any("refusing to set the node bind capability" in l for l in self.logged))

    def test_root_node_not_owned_by_root_is_refused(self) -> None:
        self.run_it(as_root=False)
        self.assertEqual(self.set_calls, [])
        self.assertTrue(any("is owned by uid" in l for l in self.logged))

    def test_group_writable_root_node_is_refused(self) -> None:
        self.node.chmod(0o775)
        self.run_it()
        self.assertEqual(self.set_calls, [])
        self.assertTrue(any("group/other-writable" in l for l in self.logged))

    def test_current_pointing_outside_node_root_is_refused(self) -> None:
        outside = self.root.parent / "outside"
        (outside / "bin").mkdir(parents=True)
        (outside / "bin" / "node").write_text("x\n", encoding="utf-8")
        (outside / "bin" / "node").chmod(0o755)
        (self.root / "current").unlink()
        (self.root / "current").symlink_to(outside, target_is_directory=True)
        self.run_it()
        self.assertEqual(self.set_calls, [])
        self.assertTrue(any("unable to resolve" in l for l in self.logged))

    def test_no_executable_root_node_falls_back_to_nvm(self) -> None:
        self.node.chmod(0o644)
        self.run_it()
        self.assertEqual(len(self.nvm_calls), 1)
        self.assertEqual(self.set_calls, [])


class NodeBindServiceCapabilityTest(unittest.TestCase):
    """The HTTPS bind capability goes on the binary the wrapper runs: the
    root-owned node under NODE_ROOT (#1526) when it is executable, else the
    runtime user's nvm node, in both cases through a descriptor. Any failure
    skips only the capability, never the rest of the reconcile. These tests
    use a NODE_ROOT without a node, i.e. the nvm fallback; RootNodeBind...
    covers the root node."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(bootstrap, "NODE_ROOT", Path(tmp.name) / "no-node")
        patcher.start()
        self.addCleanup(patcher.stop)

    def setup_node(self, tmpdir: str) -> Path:
        node = Path(tmpdir) / "home" / ".nvm" / "versions" / "node" / "v20.1.0" / "bin" / "node"
        node.parent.mkdir(parents=True)
        node.write_text("node\n", encoding="utf-8")
        return node

    def port_cfg(self, tmpdir: str):
        return replace(
            make_cfg(tmpdir), env_lines=["COCALC_PROJECT_HOST_DIRECT_HTTPS_PORT=443"]
        )

    def configure(self, tmpdir: str, node_path: str, *, uid: int | None = None, on_set=None, run_cmd=None, getpwnam=None):
        cfg = self.port_cfg(tmpdir)
        user = pwd.struct_passwd(
            (
                cfg.ssh_user,
                "x",
                os.getuid() if uid is None else uid,
                os.getgid(),
                "",
                str(Path(tmpdir) / "home"),
                "/bin/bash",
            )
        )
        commands: list[list[str]] = []
        set_calls: list[tuple[os.stat_result, str, bytes]] = []
        logged: list[str] = []

        def fake_run_cmd(_cfg, args, _desc, **_kwargs):
            commands.append(args)
            return subprocess.CompletedProcess(args, 0, stdout=f"{node_path}\n")

        def fake_setxattr(fd, name, value):
            if on_set is not None:
                on_set()
            set_calls.append((os.fstat(fd), name, value))

        with mock.patch.object(
            bootstrap, "run_cmd", run_cmd or fake_run_cmd
        ), mock.patch.object(
            bootstrap.pwd, "getpwnam", getpwnam or (lambda _name: user)
        ), mock.patch.object(bootstrap.os, "setxattr", fake_setxattr), mock.patch.object(
            bootstrap, "log_line", lambda _cfg, line: logged.append(line)
        ):
            bootstrap.configure_node_bind_service_capability(cfg)
        return commands, set_calls, logged

    def assert_skipped(self, set_calls, logged) -> None:
        self.assertEqual(set_calls, [])
        self.assertTrue(
            any("refusing to set the node bind capability" in line for line in logged),
            logged,
        )

    def test_sets_the_capability_on_the_node_binary(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            commands, set_calls, logged = self.configure(tmpdir, str(node))
            # only `nvm which` runs; no setcap by path
            self.assertEqual(len(commands), 1)
            self.assertIn("nvm which default", commands[0][-1])
            self.assertEqual(len(set_calls), 1)
            st, name, value = set_calls[0]
            self.assertEqual((st.st_dev, st.st_ino), (node.stat().st_dev, node.stat().st_ino))
            self.assertEqual(name, "security.capability")
            # what `setcap cap_net_bind_service=+ep` writes (getfattr -e hex)
            self.assertEqual(value.hex(), "0100000200040000" + "00" * 12)
            self.assertFalse(any("refusing" in line for line in logged))

    def test_a_path_swapped_after_the_checks_is_not_followed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            victim = Path(tmpdir) / "victim"
            victim.write_text("victim\n", encoding="utf-8")
            original = (node.stat().st_dev, node.stat().st_ino)

            def swap() -> None:
                node.rename(node.with_name("node.old"))
                node.symlink_to(victim)

            _, set_calls, _ = self.configure(tmpdir, str(node), on_set=swap)
            self.assertEqual(len(set_calls), 1)
            self.assertEqual((set_calls[0][0].st_dev, set_calls[0][0].st_ino), original)

    def test_a_symlinked_binary_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            victim = node.with_name("node-real")
            victim.write_text("victim\n", encoding="utf-8")
            node.unlink()
            node.symlink_to(victim)
            _, set_calls, logged = self.configure(tmpdir, str(node))
            self.assert_skipped(set_calls, logged)

    def test_a_symlinked_directory_on_the_path_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            elsewhere = Path(tmpdir) / "elsewhere"
            node.parent.rename(elsewhere)
            node.parent.symlink_to(elsewhere, target_is_directory=True)
            _, set_calls, logged = self.configure(tmpdir, str(node))
            self.assert_skipped(set_calls, logged)

    def test_a_binary_that_is_not_a_regular_file_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            node.unlink()
            os.mkfifo(node)  # must not block on open either
            _, set_calls, logged = self.configure(tmpdir, str(node))
            self.assert_skipped(set_calls, logged)

    def test_a_binary_not_owned_by_the_runtime_user_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            _, set_calls, logged = self.configure(tmpdir, str(node), uid=os.getuid() + 1)
            self.assert_skipped(set_calls, logged)

    def test_a_missing_binary_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            node.unlink()
            _, set_calls, logged = self.configure(tmpdir, str(node))
            self.assert_skipped(set_calls, logged)

    def test_a_binary_outside_the_nvm_versions_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            for path in ("/usr/bin/ping", f"{node.parents[2]}/../../../../victim", ""):
                with self.subTest(path=path):
                    _, set_calls, logged = self.configure(tmpdir, path)
                    self.assert_skipped(set_calls, logged)
                    self.assertTrue(any("unable to resolve" in line for line in logged))

    def test_a_failing_nvm_is_skipped(self) -> None:
        def failing(_cfg, _args, desc, **_kwargs):
            raise RuntimeError(f"{desc} failed with exit code 3")

        def hanging(_cfg, args, _desc, **kwargs):
            self.assertEqual(kwargs.get("timeout"), 120)
            raise subprocess.TimeoutExpired(args, kwargs["timeout"])

        with tempfile.TemporaryDirectory() as tmpdir:
            for run_cmd in (failing, hanging):
                with self.subTest(run_cmd=run_cmd.__name__):
                    _, set_calls, logged = self.configure(tmpdir, "", run_cmd=run_cmd)
                    self.assert_skipped(set_calls, logged)

    def test_a_missing_runtime_user_is_skipped(self) -> None:
        def missing(name):
            raise KeyError(name)

        with tempfile.TemporaryDirectory() as tmpdir:
            node = self.setup_node(tmpdir)
            with mock.patch.object(bootstrap, "runtime_home", lambda _cfg: str(Path(tmpdir) / "home")):
                _, set_calls, logged = self.configure(tmpdir, str(node), getpwnam=missing)
            self.assert_skipped(set_calls, logged)

    def test_the_reconcile_continues_after_a_refusal(self) -> None:
        # the steps after it (wrapper, helpers, sudoers) still run
        steps = (
            "ensure_runtime_user ensure_bootstrap_paths "
            "ensure_automatic_security_updates configure_daily_root_cleanup "
            "configure_kernel_module_hardening configure_kernel_sysctl_hardening "
            "configure_kernel_key_limits "
            "configure_inotify_limits configure_journald_limits "
            "configure_rsyslog_limits install_btrfs_helper "
            "install_privileged_wrappers reconcile_storage_and_containment "
            "ensure_subuids ensure_runtime_user_manager configure_podman "
            "verify_runtime_user_contract write_env configure_runtime_shell_env "
            "setup_master_conat_token install_privileged_tool_binaries "
            "install_node install_node_runtime_libs write_wrapper "
            "configure_host_integrity_watch configure_btrfs_scrub ensure_cocalc_state_root "
            "write_helpers configure_runtime_sudoers verify_runtime_sudoers "
            "configure_cloudflared_with_options "
            "configure_critical_service_oom_protection configure_autostart "
            "reconcile_project_network_limits "
            "record_operation_start record_operation_success "
            "record_operation_failure report_bootstrap_status log_line"
        ).split()
        called: list[str] = []

        def refuse(_cfg):
            called.append("set_node_bind_service_capability")
            raise bootstrap.UnsafeRuntimePath("node is a symlink")

        with tempfile.TemporaryDirectory() as tmpdir, ExitStack() as stack:
            cfg = self.port_cfg(tmpdir)
            for name in steps:
                stack.enter_context(
                    mock.patch.object(
                        bootstrap, name, lambda *a, _name=name, **k: called.append(_name)
                    )
                )
            stack.enter_context(mock.patch.object(bootstrap, "set_node_bind_service_capability", refuse))
            stack.enter_context(mock.patch.object(bootstrap, "compute_image_size", return_value=10))
            stack.enter_context(mock.patch.object(bootstrap, "extract_bundle", return_value=None))
            stack.enter_context(
                mock.patch.object(bootstrap, "project_host_restart_fingerprint", return_value={})
            )
            stack.enter_context(mock.patch.object(bootstrap, "project_host_running", return_value=True))
            stack.enter_context(mock.patch.object(bootstrap, "start_project_host"))
            self.assertEqual(bootstrap.run_reconcile(cfg), 0)
        self.assertIn("set_node_bind_service_capability", called)
        after = called[called.index("set_node_bind_service_capability") + 1 :]
        for name in ("write_wrapper", "write_helpers", "configure_runtime_sudoers", "verify_runtime_sudoers"):
            self.assertIn(name, after)
        self.assertNotIn("record_operation_failure", called)

    def test_nothing_without_the_direct_https_port(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(
            bootstrap, "run_cmd"
        ) as run_cmd, mock.patch.object(bootstrap.os, "setxattr") as setxattr:
            bootstrap.configure_node_bind_service_capability(make_cfg(tmpdir))
            run_cmd.assert_not_called()
            setxattr.assert_not_called()


class BootstrapBundleExtractionTest(unittest.TestCase):
    """Extraction into a runtime-owned bundle root goes through descriptors."""

    def make_bundle(self, tmpdir: str, *, root=None, current=None, mode=0o644):
        cfg = make_cfg(tmpdir)
        root = Path(root or Path(tmpdir) / "bundles")
        root.mkdir(parents=True, exist_ok=True)
        tarball = Path(tmpdir) / "bundle.tar.xz"
        with tarfile.open(tarball, mode="w:xz") as archive:
            directory = tarfile.TarInfo("bundle/shared")
            directory.type = tarfile.DIRTYPE
            directory.mode = 0o2775
            archive.addfile(directory)
            for name, payload, member_mode in (
                ("bundle/marker", b"ok\n", 0o644),
                ("bundle/bin/tool", b"#!/bin/sh\n", mode),
            ):
                member = tarfile.TarInfo(name)
                member.size = len(payload)
                member.mode = member_mode
                member.uid = 0
                archive.addfile(member, io.BytesIO(payload))
        bundle = bootstrap.BundleSpec(
            url="https://example.invalid/software/tools/v2/tools.tar.xz",
            sha256=hashlib.sha256(tarball.read_bytes()).hexdigest(),
            remote=str(Path(tmpdir) / "download.tar.xz"),
            root=str(root),
            dir=str(root / "v2"),
            current=str(current or root / "current"),
            version="v2",
        )
        return cfg, bundle, root, tarball

    def extract(self, cfg, bundle, tarball):
        def fake_download(_cfg, _url, dest):
            Path(dest).write_bytes(tarball.read_bytes())

        with mock.patch.object(bootstrap, "download_file", side_effect=fake_download), mock.patch.object(
            bootstrap, "prune_bundle_versions"
        ), mock.patch.object(bootstrap, "run_best_effort"):
            return bootstrap.extract_bundle_unlocked(cfg, bundle)

    def test_extracts_into_place_and_points_current(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_bundle(tmpdir)
            self.extract(cfg, bundle, tarball)
            self.assertEqual((root / "v2" / "marker").read_text(), "ok\n")
            self.assertEqual(os.readlink(root / "current"), str(root / "v2"))
            self.assertEqual(stat.S_IMODE((root / "v2").stat().st_mode), 0o755)
            # nothing left of the staging dir or temporary links
            self.assertEqual(sorted(p.name for p in root.iterdir()), ["current", "v2"])

    def test_no_setuid_or_setgid_bit_survives(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_bundle(tmpdir, mode=0o6755)
            self.extract(cfg, bundle, tarball)
            for path in (root / "v2").rglob("*"):
                if not path.is_symlink():
                    self.assertEqual(path.stat().st_mode & 0o6000, 0, path)
            self.assertTrue((root / "v2" / "shared").is_dir())
            self.assertEqual(stat.S_IMODE((root / "v2" / "bin" / "tool").stat().st_mode), 0o755)

    def test_a_symlinked_bundle_root_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            linked = Path(tmpdir) / "linked"
            linked.symlink_to(victim, target_is_directory=True)
            cfg, bundle, _root, tarball = self.make_bundle(tmpdir)
            bundle = replace(bundle, root=str(linked), dir=str(linked / "v2"), current=str(linked / "current"))
            with self.assertRaises(bootstrap.UnsafeRuntimePath):
                self.extract(cfg, bundle, tarball)
            self.assertEqual(list(victim.iterdir()), [])

    def test_a_symlink_at_the_version_or_current_name_is_replaced(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_bundle(tmpdir)
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            (victim / "keep-me").write_text("x")
            (root / "v2").symlink_to(victim, target_is_directory=True)
            self.extract(cfg, bundle, tarball)
            self.assertFalse((root / "v2").is_symlink())
            self.assertTrue((root / "v2" / "marker").exists())
            self.assertEqual(sorted(p.name for p in victim.iterdir()), ["keep-me"])
            # a real directory at current (an old layout) becomes the link
            shutil.rmtree(root / "v2")
            os.unlink(root / "current")
            (root / "current").mkdir()
            (root / "current" / "old").write_text("x")
            self.extract(cfg, bundle, tarball)
            self.assertEqual(os.readlink(root / "current"), str(root / "v2"))

    def test_current_outside_the_root_like_project_host(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            host = Path(tmpdir) / "project-host"
            cfg, bundle, root, tarball = self.make_bundle(
                tmpdir, root=host / "bundles", current=host / "current"
            )
            self.extract(cfg, bundle, tarball)
            self.assertEqual(os.readlink(host / "current"), str(root / "v2"))
            # and reused (already current) without re-downloading
            with mock.patch.object(bootstrap, "download_file") as download, mock.patch.object(
                bootstrap, "prune_bundle_versions"
            ):
                bootstrap.extract_bundle_unlocked(cfg, bundle)
            download.assert_not_called()

    def test_files_are_handed_to_the_runtime_user_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, tarball = self.make_bundle(tmpdir)
            chowned: list[tuple] = []
            fchowned: list[int] = []
            real_chown = os.chown
            with mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: (os.getuid(), os.getgid())
            ), mock.patch.object(
                bootstrap.os, "chown", lambda name, uid, gid, **kw: chowned.append((name, kw))
            ), mock.patch.object(bootstrap.os, "fchown", lambda fd, *_ids: fchowned.append(fd)):
                self.extract(cfg, bundle, tarball)
            self.assertTrue(chowned)
            for _name, kw in chowned:
                self.assertIn("dir_fd", kw)
                self.assertIs(kw.get("follow_symlinks"), False)
            self.assertEqual(len(fchowned), 1)  # the version dir itself


class BootstrapBundleRetentionTest(unittest.TestCase):
    def setUp(self) -> None:
        repair = mock.patch.object(bootstrap, "run_best_effort")
        repair.start()
        self.addCleanup(repair.stop)

    def make_fixture(self, tmpdir: str):
        cfg = make_cfg(tmpdir)
        root = Path(tmpdir) / "bundles"
        root.mkdir()
        for index in range(1, 10):
            version = root / f"v{index}"
            version.mkdir()
            (version / "supervisor").mkdir()
            os.utime(version, (index, index))
        current = root / "current"
        current.symlink_to(root / "v8", target_is_directory=True)
        bundle = bootstrap.BundleSpec(
            "", None, "", str(root), str(root / "v9"), str(current), "v9",
        )
        proc_root = Path(tmpdir) / "proc"
        proc = proc_root / "123"
        proc.mkdir(parents=True)
        # Like a Node process after setting process.title: no bundle path in argv.
        (proc / "cmdline").write_bytes(b"project-host:host-agent\0")
        (proc / "mountinfo").write_text("")
        (proc / "maps").write_text("")
        (proc / "fd").mkdir()
        return cfg, bundle, root, proc_root, proc

    def remaining(self, root: Path) -> list[str]:
        return sorted(
            child.name for child in root.iterdir()
            if child.is_dir() and not child.is_symlink()
        )

    def test_a_symlinked_bundle_root_is_not_pruned_through(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, _ = self.make_fixture(tmpdir)
            linked = Path(tmpdir) / "linked-bundles"
            linked.symlink_to(root, target_is_directory=True)
            bundle = replace(bundle, root=str(linked))
            logged: list[str] = []
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root), mock.patch.object(
                bootstrap, "log_line", lambda _cfg, line: logged.append(line)
            ):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=1)
            self.assertEqual(self.remaining(root), [f"v{i}" for i in range(1, 10)])
            self.assertTrue(any("refusing to prune" in line for line in logged))

    def test_a_symlink_named_like_a_version_is_not_followed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, _ = self.make_fixture(tmpdir)
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            (victim / "keep-me").write_text("x", encoding="utf-8")
            (root / "v0").symlink_to(victim, target_is_directory=True)
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=2)
            self.assertTrue((victim / "keep-me").exists())
            self.assertTrue((root / "v0").is_symlink())
            self.assertIn("v9", self.remaining(root))

    def test_runtime_bundle_roots_are_handed_over_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, _proc_root, _ = self.make_fixture(tmpdir)
            other = Path(tmpdir) / "other-root"
            other.mkdir()
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            linked = Path(tmpdir) / "linked-root"
            linked.symlink_to(victim, target_is_directory=True)
            cfg = replace(
                cfg,
                project_host_bundle=replace(bundle, root=str(root)),
                project_bundle=replace(bundle, root=str(other)),
                tools_bundle=replace(bundle, root=str(linked)),
            )
            chowned: list[int] = []
            commands: list[list[str]] = []
            logged: list[str] = []
            with mock.patch.object(bootstrap.os, "geteuid", lambda: 0), mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: (os.getuid(), os.getgid())
            ), mock.patch.object(
                bootstrap.os, "fchown", lambda fd, *_ids: chowned.append(fd)
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ), mock.patch.object(bootstrap, "log_line", lambda _cfg, line: logged.append(line)):
                bootstrap.chown_runtime_bundle_roots(cfg)
            self.assertEqual(len(chowned), 2)  # root and other; not the symlinked one
            self.assertEqual(commands, [])  # no chown by path
            self.assertTrue(any("not handing over" in line and str(linked) in line for line in logged))

    def test_without_root_no_privileged_chown_by_path_is_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, _proc_root, _ = self.make_fixture(tmpdir)
            # an intermediate symlink: chown -h would still follow it
            elsewhere = Path(tmpdir) / "elsewhere"
            (elsewhere / "bundles").mkdir(parents=True)
            hop = Path(tmpdir) / "hop"
            hop.symlink_to(elsewhere, target_is_directory=True)
            cfg = replace(cfg, tools_bundle=replace(bundle, root=str(hop / "bundles")))
            commands: list[list[str]] = []
            with mock.patch.object(bootstrap.os, "geteuid", lambda: 1000), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ), mock.patch.object(bootstrap, "log_line", lambda *_a: None):
                bootstrap.chown_runtime_bundle_roots(cfg)
            self.assertEqual(commands, [])

    def test_tools_pruning_is_delegated_to_project_host(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, _ = self.make_fixture(tmpdir)
            cfg = replace(cfg, tools_bundle=bundle)
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=1)
            self.assertEqual(self.remaining(root), [f"v{i}" for i in range(1, 10)])

    def test_tools_extraction_holds_shared_lock_including_reused_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, _ = self.make_fixture(tmpdir)
            cfg = replace(cfg, tools_bundle=bundle, bootstrap_user="", ssh_user="")
            lock_path = root / ".artifact.lock"
            original_resolve = bootstrap.resolve_bundle_spec

            def checked_resolve(cfg, bundle):
                probe = subprocess.run(["flock", "-n", str(lock_path), "true"])
                self.assertEqual(probe.returncode, 1)
                return original_resolve(cfg, bundle)

            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root), mock.patch.object(
                bootstrap, "resolve_bundle_spec", side_effect=checked_resolve
            ):
                bootstrap.extract_bundle(cfg, bundle)
            self.assertEqual((root / "current").resolve(), root / "v9")
            self.assertEqual(subprocess.run(["flock", "-n", str(lock_path), "true"]).returncode, 0)

    def test_prunes_old_bundle_versions_but_keeps_current_and_desired(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            root = Path(tmpdir) / "bundles"
            root.mkdir(parents=True, exist_ok=True)
            created: list[Path] = []
            for index in range(1, 8):
                version_dir = root / f"v{index}"
                version_dir.mkdir()
                (version_dir / "README.txt").write_text(f"v{index}\n", encoding="utf-8")
                os.utime(version_dir, (index, index))
                created.append(version_dir)
            current = root / "current"
            current.symlink_to(created[5], target_is_directory=True)
            bundle = bootstrap.BundleSpec(
                url="",
                sha256=None,
                remote="",
                root=str(root),
                dir=str(created[6]),
                current=str(current),
                version="v7",
            )

            proc_root = Path(tmpdir) / "proc"
            proc_root.mkdir()
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)

            remaining = sorted(
                child.name
                for child in root.iterdir()
                if child.is_dir() and not child.is_symlink()
            )
            self.assertEqual(remaining, ["v5", "v6", "v7"])

    def test_prune_preserves_live_mountinfo_bundle_versions(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            root = Path(tmpdir) / "bundles"
            root.mkdir(parents=True, exist_ok=True)
            created: list[Path] = []
            for index in range(1, 8):
                version_dir = root / f"v{index}"
                version_dir.mkdir()
                (version_dir / "README.txt").write_text(f"v{index}\n", encoding="utf-8")
                os.utime(version_dir, (index, index))
                created.append(version_dir)
            current = root / "current"
            current.symlink_to(created[5], target_is_directory=True)
            proc_root = Path(tmpdir) / "proc"
            pid_dir = proc_root / "123"
            pid_dir.mkdir(parents=True)
            (pid_dir / "mountinfo").write_text(
                (
                    f"36 25 0:32 {created[1]}//deleted /opt/cocalc/bin2 "
                    "rw,relatime - ext4 /dev/sda rw\n"
                    f"37 25 0:32 {created[2]}\\040(deleted) "
                    "/opt/cocalc/project-bundle rw,relatime - ext4 /dev/sda rw\n"
                ),
                encoding="utf-8",
            )
            bundle = bootstrap.BundleSpec(
                url="",
                sha256=None,
                remote="",
                root=str(root),
                dir=str(created[6]),
                current=str(current),
                version="v7",
            )

            original_proc_root = bootstrap.PROC_ROOT
            try:
                bootstrap.PROC_ROOT = proc_root
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            finally:
                bootstrap.PROC_ROOT = original_proc_root

            remaining = sorted(
                child.name
                for child in root.iterdir()
                if child.is_dir() and not child.is_symlink()
            )
            self.assertEqual(remaining, ["v2", "v3", "v6", "v7"])

    def test_prune_preserves_live_process_bundle_versions(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            root = Path(tmpdir) / "bundles"
            root.mkdir(parents=True, exist_ok=True)
            created: list[Path] = []
            for index in range(1, 8):
                version_dir = root / f"v{index}"
                version_dir.mkdir()
                (version_dir / "supervisor").mkdir()
                os.utime(version_dir, (index, index))
                created.append(version_dir)
            current = root / "current"
            current.symlink_to(created[5], target_is_directory=True)
            proc_root = Path(tmpdir) / "proc"
            pid_dir = proc_root / "123"
            pid_dir.mkdir(parents=True)
            (pid_dir / "cmdline").write_bytes(
                b"project-host:conat-persist\0"
                + os.fsencode(created[1] / "supervisor" / "index.js")
                + b"\0"
            )
            bundle = bootstrap.BundleSpec(
                url="",
                sha256=None,
                remote="",
                root=str(root),
                dir=str(created[6]),
                current=str(current),
                version="v7",
            )

            original_proc_root = bootstrap.PROC_ROOT
            try:
                bootstrap.PROC_ROOT = proc_root
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            finally:
                bootstrap.PROC_ROOT = original_proc_root

            remaining = sorted(
                child.name
                for child in root.iterdir()
                if child.is_dir() and not child.is_symlink()
            )
            self.assertEqual(remaining, ["v2", "v6", "v7"])

    def test_prune_preserves_kernel_references_without_bundle_in_argv(self) -> None:
        for reference in ("cwd", "exe", "root", "fd", "fd-directory", "maps"):
            for deleted in (False, True):
                with self.subTest(reference=reference, deleted=deleted), \
                        tempfile.TemporaryDirectory() as tmpdir:
                    cfg, bundle, root, proc_root, proc = self.make_fixture(tmpdir)
                    target = str(root / "v1" / "supervisor")
                    if reference in ("exe", "fd", "maps"):
                        target += "/file with spaces"
                    if deleted:
                        target += " (deleted)"
                    if reference == "maps":
                        (proc / "maps").write_text(
                            f"1000-2000 r-xp 00000000 08:01 42 {target}\n"
                        )
                    else:
                        link = proc / "fd" / "3" if reference.startswith("fd") else proc / reference
                        link.symlink_to(target)
                    with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                        bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
                    self.assertEqual(self.remaining(root), ["v1", "v8", "v9"])

    def test_live_references_can_exceed_retention_count(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, proc = self.make_fixture(tmpdir)
            (proc / "cwd").symlink_to(root / "v1")
            (proc / "exe").symlink_to(root / "v2" / "node")
            (proc / "fd" / "3").symlink_to(root / "v3" / "index.js")
            (proc / "maps").write_text(
                f"1000-2000 r-xp 00000000 08:01 42 {root}/v4/addon.node\n"
            )
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            self.assertEqual(self.remaining(root), ["v1", "v2", "v3", "v4", "v8", "v9"])

    def test_process_paths_do_not_match_sibling_bundle_roots(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, proc = self.make_fixture(tmpdir)
            (proc / "cwd").symlink_to(f"{root}-other/v1")
            (proc / "exe").symlink_to(root / "v1-other" / "node")
            (proc / "fd" / "3").symlink_to("socket:[123]")
            (proc / "fd" / "4").symlink_to(root / "v1" / ".." / "v7")
            (proc / "cmdline").write_bytes(os.fsencode(root) + b"/\0")
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            self.assertEqual(self.remaining(root), ["v7", "v8", "v9"])

    def test_unreadable_references_skip_pruning_but_keep_ownership_repair(self) -> None:
        for reference in ("cmdline", "cwd", "exe", "root", "fd", "fd/3", "maps", "mountinfo", "proc"):
            with self.subTest(reference=reference), tempfile.TemporaryDirectory() as tmpdir:
                cfg, bundle, root, proc_root, proc = self.make_fixture(tmpdir)
                cfg = replace(cfg, project_host_bundle=bundle)
                target = proc_root if reference == "proc" else proc / reference
                original_open = Path.open
                original_iterdir = Path.iterdir
                original_readlink = os.readlink

                def checked_open(path, *args, **kwargs):
                    if path == target:
                        raise PermissionError("injected unreadable process reference")
                    return original_open(path, *args, **kwargs)

                def checked_iterdir(path):
                    if path == target:
                        raise PermissionError("injected unreadable process reference")
                    return original_iterdir(path)

                def checked_readlink(path, *args, **kwargs):
                    if Path(path) == target:
                        raise PermissionError("injected unreadable process reference")
                    return original_readlink(path, *args, **kwargs)

                (proc / "fd" / "3").symlink_to(root / "v1")
                with mock.patch.object(bootstrap, "PROC_ROOT", proc_root), \
                        mock.patch.object(Path, "open", checked_open), \
                        mock.patch.object(Path, "iterdir", checked_iterdir), \
                        mock.patch.object(os, "readlink", checked_readlink), \
                        mock.patch.object(bootstrap, "chown_runtime_bundle_roots") as repair:
                    bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
                self.assertEqual(self.remaining(root), [f"v{i}" for i in range(1, 10)])
                self.assertIn("skipping bundle pruning", Path(cfg.log_file).read_text())
                repair.assert_called_once_with(cfg)

    def test_missing_proc_root_skips_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, _proc_root, _proc = self.make_fixture(tmpdir)
            with mock.patch.object(bootstrap, "PROC_ROOT", Path(tmpdir) / "missing"):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            self.assertEqual(self.remaining(root), [f"v{i}" for i in range(1, 10)])

    def test_reference_scan_deadline_skips_pruning(self) -> None:
        for scanner in ("live_mounted_bundle_versions", "live_process_bundle_versions"):
            with self.subTest(scanner=scanner), tempfile.TemporaryDirectory() as tmpdir:
                cfg, bundle, root, proc_root, _proc = self.make_fixture(tmpdir)
                with mock.patch.object(bootstrap, "PROC_ROOT", proc_root), \
                        mock.patch.object(bootstrap, "BUNDLE_REFERENCE_SCAN_SECONDS", 0):
                    with self.assertRaises(TimeoutError):
                        getattr(bootstrap, scanner)(root)
                    bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
                self.assertEqual(self.remaining(root), [f"v{i}" for i in range(1, 10)])

    def test_disappearing_process_and_fd_references_do_not_block_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, proc = self.make_fixture(tmpdir)
            (proc_root / "456").symlink_to(Path(tmpdir) / "gone-process")
            fd = proc / "fd" / "3"
            fd.symlink_to(root / "v1")
            original_readlink = os.readlink

            def disappearing_readlink(path, *args, **kwargs):
                if Path(path) == fd:
                    raise FileNotFoundError("descriptor closed during scan")
                return original_readlink(path, *args, **kwargs)

            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root), \
                    mock.patch.object(os, "readlink", disappearing_readlink):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
            self.assertEqual(self.remaining(root), ["v7", "v8", "v9"])

    @unittest.skipUnless(sys.platform == "linux", "requires Linux /proc")
    def test_running_process_cwd_survives_pruning_until_process_exits(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg, bundle, root, proc_root, _proc = self.make_fixture(tmpdir)
            cwd = root / "v1" / "supervisor"
            with subprocess.Popen(
                [sys.executable, "-u", "-c",
                 "import os, sys; print('ready'); sys.stdin.readline(); print(os.getcwd())"],
                cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True,
            ) as child:
                try:
                    self.assertEqual(child.stdout.readline(), "ready\n")
                    (proc_root / str(child.pid)).symlink_to(Path("/proc") / str(child.pid))
                    with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                        bootstrap.prune_bundle_versions(cfg, bundle, keep=3)
                    self.assertTrue(cwd.is_dir())
                    output, errors = child.communicate("\n", timeout=5)
                    self.assertEqual(child.returncode, 0, errors)
                    self.assertEqual(output.strip(), str(cwd))
                finally:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=5)
            with mock.patch.object(bootstrap, "PROC_ROOT", proc_root):
                bootstrap.prune_bundle_versions(cfg, bundle, keep=2)
            self.assertEqual(self.remaining(root), ["v8", "v9"])


class BootstrapOwnershipScopeTest(unittest.TestCase):
    def test_ensure_bootstrap_paths_does_not_recurse_over_bootstrap_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            recorded = []

            original_run_best_effort = bootstrap.run_best_effort
            original_geteuid = bootstrap.os.geteuid
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.os.geteuid = lambda: 0
                bootstrap.ensure_bootstrap_paths(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.os.geteuid = original_geteuid

            self.assertTrue(recorded)
            for args, _desc in recorded:
                self.assertNotIn("-R", args)
            self.assertIn(
                (
                    [
                        "chown",
                        "ubuntu:ubuntu",
                        cfg.bootstrap_root,
                        cfg.bootstrap_dir,
                        cfg.bootstrap_tmp,
                        str(Path(cfg.log_file).parent),
                    ],
                    "chown bootstrap-owner dirs",
                ),
                recorded,
            )

    def test_ensure_btrfs_data_sets_up_entries_through_descriptors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            data = Path(tmpdir) / "data"
            data.mkdir()
            victim = Path(tmpdir) / "victim-dir"
            victim.mkdir()
            victim.chmod(0o700)
            (data / "secrets").symlink_to(victim, target_is_directory=True)
            commands: list[list[str]] = []
            fchowned: list[int] = []
            logged: list[str] = []
            with mock.patch.object(bootstrap, "DATA_ROOT", str(data)), mock.patch.object(
                bootstrap, "run_cmd", lambda *_a, **_k: None
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ), mock.patch.object(
                bootstrap, "runtime_file_owner", lambda _cfg: (os.getuid(), os.getgid())
            ), mock.patch.object(
                bootstrap.os, "fchown", lambda fd, *_ids: fchowned.append(fd)
            ), mock.patch.object(
                bootstrap, "repair_host_data_ownership", lambda _cfg: None
            ), mock.patch.object(bootstrap, "log_line", lambda _cfg, line: logged.append(line)):
                bootstrap.ensure_btrfs_data(cfg)
            self.assertEqual(commands, [])  # no chown or chmod by path
            self.assertEqual(stat.S_IMODE(victim.stat().st_mode), 0o700)
            self.assertTrue((data / "secrets").is_symlink())
            self.assertTrue(any("refusing" in line and "secrets" in line for line in logged))
            self.assertEqual(stat.S_IMODE((data / "tmp").stat().st_mode), 0o1777)
            self.assertEqual(len(fchowned), 2)  # the data dir and tmp

    def test_repair_host_data_ownership_never_traverses_a_symlinked_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            data = Path(tmpdir) / "data"
            data.mkdir()
            elsewhere = Path(tmpdir) / "elsewhere"
            (elsewhere / "deep").mkdir(parents=True)
            (data / "logs").symlink_to(elsewhere, target_is_directory=True)
            me = (os.getuid(), os.getgid())
            listed: list[object] = []
            real_listdir = os.listdir
            real_scandir = os.scandir

            def listdir(path=".", *a, **k):
                listed.append(path)
                return real_listdir(path, *a, **k)

            def scandir(path=".", *a, **k):
                listed.append(path)
                return real_scandir(path, *a, **k)

            with mock.patch.object(bootstrap, "DATA_ROOT", str(data)), mock.patch.object(
                bootstrap, "resolve_runtime_user_identity", lambda _cfg: (me[0] + 1, me[1] + 1)
            ), mock.patch.object(bootstrap.os, "chown", lambda *a, **k: None), mock.patch.object(
                bootstrap.os, "fchown", lambda *a, **k: None
            ), mock.patch.object(bootstrap.os, "scandir", scandir), mock.patch.object(
                bootstrap, "log_line", lambda *_a: None
            ):
                bootstrap.repair_host_data_ownership(cfg)
            self.assertFalse(any(str(elsewhere) in str(p) for p in listed), listed)

    def test_repair_host_data_ownership_walks_without_following(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            data = Path(tmpdir) / "data"
            (data / "logs" / "sub").mkdir(parents=True)
            (data / "cache").mkdir()
            victim_file = Path(tmpdir) / "victim-file"
            victim_file.write_text("x")
            victim_dir = Path(tmpdir) / "victim-dir"
            victim_dir.mkdir()
            (data / "logs" / "a.log").write_text("x")
            (data / "logs" / "hardlinked").write_text("x")
            os.link(data / "logs" / "hardlinked", Path(tmpdir) / "other-link")
            (data / "logs" / "evil").symlink_to(victim_dir, target_is_directory=True)
            (data / "sync-fs.sqlite").write_text("x")
            (data / "daemon.pid").symlink_to(victim_file)
            chowned: list[tuple] = []
            fchowned: list[tuple] = []
            commands: list[list[str]] = []
            me = (os.getuid(), os.getgid())
            other = (me[0] + 1, me[1] + 1)
            with mock.patch.object(bootstrap, "DATA_ROOT", str(data)), mock.patch.object(
                bootstrap, "resolve_runtime_user_identity", lambda _cfg: other
            ), mock.patch.object(
                bootstrap, "tree_has_unexpected_ownership",
                side_effect=AssertionError("no walk by path"),
            ), mock.patch.object(
                bootstrap.os, "chown", lambda name, uid, gid, **kw: chowned.append((name, kw))
            ), mock.patch.object(
                bootstrap.os, "fchown", lambda fd, *ids: fchowned.append((os.fstat(fd).st_ino, ids))
            ), mock.patch.object(
                bootstrap, "run_best_effort", lambda _cfg, args, desc: commands.append(args)
            ):
                bootstrap.repair_host_data_ownership(cfg)
            self.assertEqual(commands, [])
            names = sorted(name for name, _kw in chowned)
            self.assertEqual(names, ["a.log", "evil", "sub"])  # not the hard-linked file
            for _name, kw in chowned:
                self.assertIn("dir_fd", kw)
                self.assertIs(kw.get("follow_symlinks"), False)
            inodes = {ino for ino, _ids in fchowned}
            self.assertIn((data / "logs").stat().st_ino, inodes)
            self.assertIn((data / "cache").stat().st_ino, inodes)
            self.assertIn((data / "sync-fs.sqlite").stat().st_ino, inodes)
            self.assertNotIn(victim_file.stat().st_ino, inodes)  # the symlinked pid file

    def test_configure_podman_chowns_rootless_storage_children(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            owned_dirs: list[tuple[str, list[str]]] = []
            recorded = []
            writes = []

            original_run_best_effort = bootstrap.run_best_effort
            original_runtime_home = bootstrap.runtime_home
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.runtime_home = lambda _cfg: str(Path(tmpdir) / "home")
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": writes.append(  # type: ignore[method-assign]
                    (str(self), text)
                )
                # never the real /mnt: record what would be set up
                with mock.patch.object(
                    bootstrap,
                    "ensure_runtime_owned_dirs",
                    lambda _cfg, root, children: owned_dirs.append((str(root), children)),
                ):
                    bootstrap.configure_podman(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.runtime_home = original_runtime_home
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]

            self.assertIn(
                (
                    "/etc/containers/containers.conf",
                    '[engine]\ncgroup_manager = "cgroupfs"\n',
                ),
                writes,
            )
            containers = Path(tmpdir) / "home" / ".config" / "containers"
            self.assertEqual(
                (containers / "containers.conf").read_text(encoding="utf-8"),
                '[engine]\ncgroup_manager = "cgroupfs"\n',
            )
            # nothing in the runtime home is chowned by path
            for args, _desc in recorded:
                self.assertFalse(any(str(Path(tmpdir) / "home") in str(a) for a in args), args)
            self.assertIn(
                (
                    "/mnt/cocalc/data/containers/rootless/missing-runtime-user",
                    ["storage"],
                ),
                owned_dirs,
            )
            self.assertIn(
                (
                    [
                        "chown",
                        "missing-runtime-user:missing-runtime-user",
                        "/run/cocalc/containers/rootless/missing-runtime-user",
                    ],
                    "chown rootless podman runroot",
                ),
                recorded,
            )


class ProjectIoPolicyHelperTest(unittest.TestCase):
    def run_calculation(
        self, devices: list[dict[str, object]], scope: str
    ) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as tmpdir:
            helper = Path(tmpdir) / "cocalc-project-io-policy"
            helper.write_text(
                bootstrap.PROJECT_IO_POLICY_HELPER, encoding="utf-8"
            )
            return subprocess.run(
                [sys.executable, str(helper), "calculate", scope],
                input=json.dumps(devices),
                text=True,
                capture_output=True,
                check=False,
            )

    def test_balanced_capacity_tracks_all_project_writable_devices(self) -> None:
        devices = [
            {
                "device": "/dev/sdb",
                "major_minor": "8:16",
                "size_bytes": 150 * 1024**3,
                "provider": "gcp",
                "disk_type": "balanced",
                "mountpoints": ["/mnt/cocalc"],
                "filesystems": ["btrfs"],
            },
            {
                "device": "/dev/sdc",
                "major_minor": "8:32",
                "size_bytes": 500 * 1024**3,
                "provider": "gcp",
                "disk_type": "balanced",
                "mountpoints": ["/mnt/cocalc-scratch"],
                "filesystems": ["ext4"],
            },
        ]
        result = self.run_calculation(devices, "pool")
        self.assertEqual(result.returncode, 0, result.stderr)
        calculated = json.loads(result.stdout)
        self.assertEqual(
            calculated["capacity"],
            {
                "total_bytes": 650 * 1024**3,
                "device_count": 2,
                "physical_read_bps": 422 * 1024**2,
                "physical_write_bps": 382 * 1024**2,
                "physical_iops": 9900,
            },
        )
        # Scaled IOPS limits stop at each disk's own IOPS (sdb 3900, sdc
        # 6000); lifecycle-pool keeps its device-request budget.
        self.assertEqual(
            calculated["rows"][0]["limits"],
            {
                "rbps": 171_756_748,
                "wbps": 171_756_748,
                "riops": 3900,
                "wiops": 3900,
            },
        )
        self.assertEqual(
            calculated["rows"][1]["limits"],
            {
                "rbps": 120 * 1024**2,
                "wbps": 50 * 1024**2,
                "riops": 6000,
                "wiops": 6000,
            },
        )

        premium = self.run_calculation(devices, "premium")
        self.assertEqual(premium.returncode, 0, premium.stderr)
        premium_rows = json.loads(premium.stdout)["rows"]
        self.assertEqual(
            premium_rows[0]["limits"],
            {
                "rbps": 171_756_748,
                "wbps": 171_756_748,
                "riops": 3900,
                "wiops": 3900,
            },
        )
        self.assertEqual(
            premium_rows[1]["limits"],
            {
                "rbps": 90 * 1024**2,
                "wbps": 39_321_600,
                "riops": 6000,
                "wiops": 4500,
            },
        )

        maintenance = self.run_calculation(devices, "maintenance")
        self.assertEqual(maintenance.returncode, 0, maintenance.stderr)
        maintenance_rows = json.loads(maintenance.stdout)["rows"]
        self.assertEqual(
            maintenance_rows[0]["limits"],
            {
                "rbps": 9_542_041,
                "wbps": 4_771_020,
                "riops": 195,
                "wiops": 97,
            },
        )
        self.assertEqual(
            maintenance_rows[1]["limits"],
            {
                "rbps": 12 * 1024**2,
                "wbps": 5 * 1024**2,
                "riops": 300,
                "wiops": 150,
            },
        )

        startup = self.run_calculation(devices, "startup")
        self.assertEqual(startup.returncode, 0, startup.stderr)
        self.assertEqual(
            json.loads(startup.stdout)["rows"][0]["limits"],
            {
                "rbps": 171_756_748,
                "wbps": 171_756_748,
                "riops": 3900,
                "wiops": 3900,
            },
        )
        self.assertEqual(
            json.loads(startup.stdout)["rows"][1]["limits"],
            {
                "rbps": 120 * 1024**2,
                "wbps": 100 * 1024**2,
                "riops": 6000,
                "wiops": 6000,
            },
        )

        lifecycle_pool = self.run_calculation(devices, "lifecycle-pool")
        self.assertEqual(lifecycle_pool.returncode, 0, lifecycle_pool.stderr)
        lifecycle_rows = json.loads(lifecycle_pool.stdout)["rows"]
        self.assertEqual(
            lifecycle_rows[0]["limits"],
            {
                "rbps": 171_756_748,
                "wbps": 171_756_748,
                "riops": 3510,
                "wiops": 3510,
            },
        )
        self.assertEqual(
            lifecycle_rows[1]["limits"],
            {
                "rbps": 120 * 1024**2,
                "wbps": 30 * 1024**2,
                "riops": 3000,
                "wiops": 900,
            },
        )

    def test_iops_limits_count_pre_merge_bios(self) -> None:
        # blk-throttle counts bios before the scheduler merges them, while
        # the Persistent Disk IOPS budget counts device requests. Synthetic
        # host shaped like a prod scratch disk (2026-12-22): a 750 GiB
        # balanced ext4 disk, 7500 device IOPS. A premium project issuing
        # ~2800 small sequential read bios/s (~800 device requests/s) was
        # pinned at riops 2812 while the disk was mostly idle.
        devices = [
            {
                "device": "/dev/sdc",
                "major_minor": "8:32",
                "size_bytes": 750 * 1024**3,
                "provider": "gcp",
                "disk_type": "balanced",
                "mountpoints": ["/mnt/cocalc-scratch"],
                "filesystems": ["ext4"],
            }
        ]
        observed_read_bios_per_s = 2806
        expected = {
            # 4x the device-request budget (50% of 7500, then the scope
            # share), at most the disk's 7500 IOPS
            "pool": (7500, 7500),
            # protect keeps its device-request budget
            "lifecycle-pool": (3750, 1125),
            "standard": (3750, 1875),
            "member": (7500, 3750),
            "premium": (7500, 5625),
            # unchanged: maintenance keeps its deliberate device budget
            "maintenance": (375, 187),
        }
        for scope, (riops, wiops) in expected.items():
            with self.subTest(scope=scope):
                result = self.run_calculation(devices, scope)
                self.assertEqual(result.returncode, 0, result.stderr)
                limits = json.loads(result.stdout)["rows"][0]["limits"]
                self.assertEqual((limits["riops"], limits["wiops"]), (riops, wiops))
                # bps limits are unchanged by the bio conversion
                self.assertLessEqual(limits["rbps"], 120 * 1024**2)
        premium = json.loads(self.run_calculation(devices, "premium").stdout)
        self.assertGreater(
            premium["rows"][0]["limits"]["riops"], observed_read_bios_per_s
        )

    def test_policy_switches_bound_the_pre_merge_scaling(self) -> None:
        # Both switches are on: protect's lifecycle-pool IOPS caps stay
        # unscaled, and no scaled IOPS limit exceeds the device. Turning
        # either one off must change the limits (each one is in effect).
        on_excluded = 'BLK_THROTTLE_IOPS_PREMERGE_EXCLUDED_SCOPES = ("maintenance", "lifecycle-pool")'
        off_excluded = 'BLK_THROTTLE_IOPS_PREMERGE_EXCLUDED_SCOPES = ("maintenance",)'
        on_cap = "CAP_SCALED_IOPS_AT_PHYSICAL = True"
        off_cap = "CAP_SCALED_IOPS_AT_PHYSICAL = False"
        source = bootstrap.PROJECT_IO_POLICY_HELPER
        self.assertEqual(source.count(on_excluded), 1)
        self.assertEqual(source.count(on_cap), 1)
        variants = {
            "both on": source,
            "protect scaled": source.replace(on_excluded, off_excluded),
            "no device cap": source.replace(on_cap, off_cap),
        }
        expected = {
            # the device does 7500 IOPS
            "both on": {
                "pool": (7500, 7500),
                "premium": (7500, 5625),
                "lifecycle-pool": (3750, 1125),
                "maintenance": (375, 187),
            },
            "protect scaled": {
                "pool": (7500, 7500),
                "premium": (7500, 5625),
                "lifecycle-pool": (7500, 4500),
                "maintenance": (375, 187),
            },
            "no device cap": {
                "pool": (15000, 7500),
                "premium": (11250, 5625),
                "lifecycle-pool": (3750, 1125),
                "maintenance": (375, 187),
            },
        }
        devices = [
            {
                "device": "/dev/sdc",
                "major_minor": "8:32",
                "size_bytes": 750 * 1024**3,
                "provider": "gcp",
                "disk_type": "balanced",
                "mountpoints": ["/mnt/cocalc-scratch"],
                "filesystems": ["ext4"],
            }
        ]
        with tempfile.TemporaryDirectory() as tmpdir:
            for index, (name, text) in enumerate(variants.items()):
                helper = Path(tmpdir) / f"cocalc-project-io-policy-{index}"
                helper.write_text(text, encoding="utf-8")
                for scope, limits in expected[name].items():
                    with self.subTest(variant=name, scope=scope):
                        result = subprocess.run(
                            [sys.executable, str(helper), "calculate", scope],
                            input=json.dumps(devices),
                            text=True,
                            capture_output=True,
                            check=False,
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)
                        row = json.loads(result.stdout)["rows"][0]["limits"]
                        self.assertEqual((row["riops"], row["wiops"]), limits)

    def test_dynamic_capacity_rejects_unmodeled_storage(self) -> None:
        result = self.run_calculation(
            [
                {
                    "device": "/dev/nvme0n1",
                    "major_minor": "259:0",
                    "size_bytes": 500 * 1024**3,
                    "provider": "gcp",
                    "disk_type": "ssd",
                    "mountpoints": ["/mnt/cocalc"],
                    "filesystems": ["btrfs"],
                }
            ],
            "pool",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "gcp-pd-balanced capacity requires GCP balanced disks only",
            result.stderr,
        )

    def test_dynamic_policy_does_not_require_static_limits(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            helper = Path(tmpdir) / "cocalc-project-io-policy"
            helper.write_text(
                bootstrap.PROJECT_IO_POLICY_HELPER, encoding="utf-8"
            )
            policy_path = Path(tmpdir) / "policy.json"
            override_path = Path(tmpdir) / "override.json"
            policy_path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "mode": "enforce",
                        "capacity": {"mode": "gcp-pd-balanced"},
                    }
                ),
                encoding="utf-8",
            )
            override_path.write_text("{}\n", encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    str(helper),
                    "fields",
                    str(policy_path),
                    str(override_path),
                    "standard",
                ],
                text=True,
                capture_output=True,
                check=True,
            )
            self.assertEqual(result.stdout.strip().split("\t")[-1], "gcp-pd-balanced")


class BootstrapWrapperScriptTest(unittest.TestCase):
    def test_managed_job_helper_forces_no_user_bus(self) -> None:
        import types

        helper = types.ModuleType("managed_project_job_helper")
        exec(compile(bootstrap.MANAGED_PROJECT_JOB_HELPER, "helper", "exec"), helper.__dict__)
        args, env = helper.launcher_config(
            {
                "args": ["exec", "-i", "project-x", "true"],
                "env": {
                    "PATH": "/usr/bin",
                    "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1001/bus",
                },
            }
        )
        self.assertEqual(args, ["exec", "-i", "project-x", "true"])
        self.assertEqual(
            env,
            {
                "PATH": "/usr/bin",
                "DBUS_SESSION_BUS_ADDRESS": "unix:path=/dev/null/cocalc-no-user-bus",
            },
        )
        with self.assertRaises(ValueError):
            helper.launcher_config({"args": ["run"], "env": {}})

    def test_standalone_wrapper_uses_explicit_runtime_user(self) -> None:
        cfg = bootstrap.standalone_privileged_wrapper_config("star-user")
        captured: dict[str, str] = {}

        def capture_write(path, data, **_kwargs):
            captured[str(path)] = data
            return len(data)

        with (
            mock.patch.object(
                bootstrap, "text_write_atomic", side_effect=capture_write
            ),
            mock.patch.object(bootstrap.os, "chmod"),
            mock.patch.object(bootstrap.os, "chown"),
        ):
            bootstrap.install_privileged_wrappers(cfg)

        script = captured["/usr/local/sbin/cocalc-runtime-storage"]
        path_helper = captured[
            "/usr/local/libexec/cocalc-runtime-storage-path-helper"
        ]
        self.assertIn('RUNTIME_USER="star-user"', script)
        self.assertIn('CONTAINER_RUNTIME_REQUIRED="0"', script)
        self.assertNotIn("__RUNTIME_USER__", script)
        self.assertIn('ALLOW_LOOPBACK_RUSTIC_REST = "1" == "1"', path_helper)
        self.assertNotIn("__ALLOW_LOOPBACK_RUSTIC_REST__", path_helper)
        self.assertEqual(
            json.loads(captured["/etc/cocalc/project-io-policy.json"])[
                "mode"
            ],
            "disabled",
        )

    def test_storage_wrapper_drops_stale_podman_pause_pid(self) -> None:
        # The RootFS helper's Podman runtime dir is on persistent storage, so
        # after a reboot or a new container pause.pid can name a reused PID;
        # Podman then fails with "cannot set user namespace".
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            captured: dict[str, str] = {}
            original_text_write_atomic = bootstrap.text_write_atomic
            original_chmod = bootstrap.os.chmod
            original_chown = bootstrap.os.chown

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            try:
                bootstrap.text_write_atomic = capture_write
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.install_privileged_wrappers(cfg)
            finally:
                bootstrap.text_write_atomic = original_text_write_atomic
                bootstrap.os.chmod = original_chmod
                bootstrap.os.chown = original_chown

            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            self.assertIn(
                'drop_stale_podman_pause_pid "$runtime_dir" "$podman_user"',
                script.split("\nrun_rootfs_podman_as_user() {", 1)[1],
            )
            # The check and the unlink run as the runtime user, not root.
            dropper = script.split("\ndrop_stale_podman_pause_pid() {", 1)[1]
            dropper = dropper.split("\n}\n", 1)[0]
            self.assertIn('/usr/bin/sudo -u "$podman_user"', dropper)
            check_script = script.split("\nSTALE_PODMAN_PAUSE_PID_CHECK='", 1)[1]
            check_script = check_script.split("\n'\n", 1)[0]
            self.assertNotIn("'", check_script)
            runtime_dir = Path(tmpdir) / "runtime"
            pause_pid_file = runtime_dir / "libpod" / "tmp" / "pause.pid"
            pause_pid_file.parent.mkdir(parents=True)

            def kept(content: str) -> bool:
                pause_pid_file.write_text(content, encoding="utf-8")
                subprocess.run(
                    [
                        "bash",
                        "-c",
                        check_script,
                        "bash",
                        str(pause_pid_file),
                        str(runtime_dir),
                    ],
                    check=True,
                )
                return pause_pid_file.exists()

            def started(argv: list[str]) -> subprocess.Popen:
                proc = subprocess.Popen(argv, stderr=subprocess.DEVNULL)
                time.sleep(0.2)
                if proc.poll() is not None:
                    self.skipTest("unprivileged user namespaces are unavailable")
                return proc

            # An unrelated live process of this user in this user namespace
            # (the reused-PID case), a gone PID and malformed contents.
            unrelated = subprocess.Popen(["sleep", "30"])
            try:
                self.assertFalse(kept(f"{unrelated.pid}\n"))
            finally:
                unrelated.kill()
                unrelated.wait()
            self.assertFalse(kept(f"{unrelated.pid}\n"))
            self.assertFalse(kept("not-a-pid"))
            self.assertFalse(kept("12abc34"))

            # Another user namespace alone is not enough (e.g. a rootless
            # container process after PID reuse), nor is the pause process of
            # the user's other runtime dir; this runtime's pause is marked.
            pause_env = ["_PODMAN_PAUSE=1", f"XDG_RUNTIME_DIR={runtime_dir}"]
            other_env = ["_PODMAN_PAUSE=1", "XDG_RUNTIME_DIR=/run/user/elsewhere"]
            for argv, expected in (
                (["unshare", "--user", "sleep", "30"], False),
                (["unshare", "--user", "env", *other_env, "sleep", "30"], False),
                (["unshare", "--user", "env", *pause_env, "sleep", "30"], True),
            ):
                proc = started(argv)
                try:
                    with self.subTest(argv=argv):
                        self.assertEqual(kept(f"{proc.pid}\n"), expected)
                finally:
                    proc.kill()
                    proc.wait()

            # Podman publishes pause.pid as soon as the pause process is in
            # its new user namespace, before it sets its environment.
            own_userns = os.readlink("/proc/self/ns/user")
            late = subprocess.Popen(
                [
                    "unshare",
                    "--user",
                    "sh",
                    "-c",
                    "sleep 0.3; exec env " + " ".join(pause_env) + " sleep 30",
                ],
                stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 5
                while os.readlink(f"/proc/{late.pid}/ns/user") == own_userns:
                    if late.poll() is not None or time.monotonic() > deadline:
                        self.skipTest("unprivileged user namespaces are unavailable")
                    time.sleep(0.01)
                self.assertTrue(kept(str(late.pid)))
            finally:
                late.kill()
                late.wait()

    def test_storage_wrapper_project_network_policy_is_off_without_socket_cgroup_match(
        self,
    ) -> None:
        # Kernels without nftables socket cgroupv2 matching (Docker Desktop's
        # LinuxKit VM) cannot express per-project rules. A standalone (CoCalc
        # Star) host runs without the policy; any other host fails closed.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            original_text_write_atomic = bootstrap.text_write_atomic
            original_chmod = bootstrap.os.chmod
            original_chown = bootstrap.os.chown

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            try:
                bootstrap.text_write_atomic = capture_write
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.install_privileged_wrappers(cfg)
            finally:
                bootstrap.text_write_atomic = original_text_write_atomic
                bootstrap.os.chmod = original_chmod
                bootstrap.os.chown = original_chown

            script = captured["/usr/local/sbin/cocalc-runtime-storage"]

            def body(name: str) -> str:
                return (
                    f"{name}() {{"
                    + script.split(f"\n{name}() {{", 1)[1].split("\n}\n", 1)[0]
                    + "\n}\n"
                )

            functions = "".join(
                body(name)
                for name in (
                    "project_network_kernel_identity",
                    "project_network_capability",
                    "report_project_network_degraded",
                    "project_network_policy_unenforceable",
                    "ensure_project_network_rule",
                    "reconcile_project_network_limits",
                )
            )

            def run_probe(
                mode: str, allowed: bool = True, label: str = ""
            ) -> tuple[str, Path, subprocess.CompletedProcess]:
                work = Path(tmpdir) / (label or mode)
                (work / "pool").mkdir(parents=True)
                harness = "\n".join(
                    [
                        "set -euo pipefail",
                        'deny() { echo "DENY $*" >&2; exit 3; }',
                        "is_project_uuid() { return 0; }",
                        "require_project_network_tools() { :; }",
                        "configure_project_pool_hierarchy() { :; }",
                        "configure_project_network_table() { :; }",
                        "project_network_pool_cgroup_path() { echo cocalc-project-pool; }",
                        "emit_project_network_rules() { echo 'add rule project'; }",
                        "emit_project_metadata_rules() { :; }",
                        "emit_project_startup_network_rules() { :; }",
                        "render_project_network_rules() { echo 'add rule project'; }",
                        "project_network_policy() { echo disabled; }",
                        f"apply_project_network_process_limits() {{ echo applied >> '{work}/limits.log'; }}",
                        f"PROJECT_POOL_CGROUP_DEFAULT='{work}/pool'",
                        f"PROJECT_NETWORK_CAPABILITY_FILE='{work}/capability'",
                        f"PROJECT_NETWORK_DEGRADED_FILE='{work}/degraded'",
                        f"PROJECT_NETWORK_UNENFORCEABLE_ALLOWED={'1' if allowed else '0'}",
                        f"logger() {{ echo \"$*\" >> '{work}/journal.log'; }}",
                        "PROJECT_NETWORK_TABLE=t PROJECT_NETWORK_CHAIN=c",
                        "PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS=1",
                        "PROJECT_NETWORK_BOOT_RECONCILE_DELAY_SECONDS=0",
                        f"MODE={mode}",
                        "run_project_network_nft() {",
                        '  local input=""',
                        '  if [ "${1:-}" = -f ]; then input="$(cat)"; fi',
                        f'  printf "%s\\n" "$* $input" >> \'{work}/nft.log\'',
                        '  if grep -q "socket cgroupv2" <<< "$input"; then',
                        '    case "$MODE" in',
                        '      enoent) echo "Error: Could not process rule: No such file or directory" >&2; return 1 ;;',
                        "      timeout) return 124 ;;",
                        "    esac",
                        "  fi",
                        "  return 0",
                        "}",
                        functions,
                        "if project_network_policy_unenforceable; then echo UNENFORCEABLE; else echo ENFORCED; fi",
                        'cut -d" " -f1 "$PROJECT_NETWORK_CAPABILITY_FILE" 2>/dev/null || echo NOCACHE',
                        'if [ "$MODE" = enoent ]; then',
                        "  ensure_project_network_rule 11111111-1111-4111-8111-111111111111",
                        "  reconcile_project_network_limits",
                        "fi",
                    ]
                )
                result = subprocess.run(
                    ["bash", "-c", harness], capture_output=True, text=True
                )
                if allowed:
                    self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout, work, result

            # Standalone host, kernel lacks the expressions: policy off, cached,
            # project starts install no rules; the pasta limits still apply,
            # and the degraded state is reported once.
            out, work, result = run_probe("enoent")
            self.assertEqual(out, "UNENFORCEABLE\nunsupported\n")
            self.assertNotIn("add rule project", (work / "nft.log").read_text())
            self.assertEqual((work / "limits.log").read_text(), "applied\n")
            journal = (work / "journal.log").read_text()
            self.assertEqual(journal.count("project network policy is OFF"), 1)
            self.assertIn("WARNING: project network policy is OFF", result.stderr)
            # The cache is bound to this boot and kernel.
            identity = subprocess.run(
                ["bash", "-c", "printf '%s %s' \"$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)\" \"$(uname -r)\""],
                capture_output=True, text=True,
            ).stdout
            self.assertEqual(
                (work / "capability").read_text(), f"unsupported {identity}\n"
            )
            # Any other host fails closed: the probe result refuses the project
            # start (before any rule or process change) and reports it.
            out, work, result = run_probe("enoent", allowed=False, label="cloud")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(out, "")
            self.assertIn("DENY project-network-policy-unenforceable", result.stderr)
            self.assertFalse((work / "limits.log").exists())
            self.assertIn(
                "project starts are refused", (work / "journal.log").read_text()
            )
            # An operational failure (timeout) keeps enforcing and is not cached.
            out, _, _ = run_probe("timeout")
            self.assertEqual(out, "ENFORCED\nNOCACHE\n")
            # A kernel with both expressions enforces the policy.
            out, work, _ = run_probe("supported")
            self.assertEqual(out, "ENFORCED\nsupported\n")
            self.assertIn("fib daddr type local", (work / "nft.log").read_text())
            # The fallback is off unless the install profile allows it.
            self.assertIn('PROJECT_NETWORK_UNENFORCEABLE_ALLOWED="0"', script)
            self.assertIn(
                'PROJECT_NETWORK_UNENFORCEABLE_ALLOWED="1"',
                bootstrap_storage_wrapper_for(
                    bootstrap.standalone_privileged_wrapper_config("star-user")
                ),
            )

    def test_io_policy_reconcile_locks_each_project_separately(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            with mock.patch.object(
                bootstrap,
                "text_write_atomic",
                side_effect=lambda path, data, **_kwargs: captured.__setitem__(
                    str(path), data
                ),
            ), mock.patch.object(bootstrap.os, "chmod"), mock.patch.object(
                bootstrap.os, "chown"
            ):
                bootstrap.install_privileged_wrappers(cfg)
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            self.assertIn('PROJECT_IO_RECONCILE_LOCK_WAIT_SECONDS="60"', script)
            body = (
                "reconcile_project_io_policy() {"
                + script.split("reconcile_project_io_policy() {", 1)[1].split(
                    "\n}\n", 1
                )[0]
                + "\n}\n"
            )
            pool = Path(tmpdir) / "pool"
            ids = [f"00000000-0000-4000-8000-00000000000{i}" for i in (1, 2)]
            for project_id in ids:
                (pool / f"project-{project_id}").mkdir(parents=True)
            (pool / "project-not-a-uuid").mkdir()
            log = Path(tmpdir) / "log"
            harness = f"""
set -euo pipefail
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool))}
PROJECT_IO_RECONCILE_LOCK_WAIT_SECONDS=60
LOG={json.dumps(str(log))}
is_project_uuid() {{ [[ "$1" =~ ^[0-9a-f-]{{36}}$ ]]; }}
acquire_project_cgroup_lock() {{ echo "lock ${{1:-default}}" >> "$LOG"; }}
release_project_lock() {{ echo unlock >> "$LOG"; }}
normalize_project_io_class_state() {{ echo normalize >> "$LOG"; }}
configure_project_pool_hierarchy() {{ echo hierarchy >> "$LOG"; }}
configure_maintenance_cgroup() {{ echo maintenance >> "$LOG"; }}
apply_existing_project_io_policy() {{
  echo "apply $2" >> "$LOG"
  # Another project stops while the sweep has released the lock.
  rmdir "${{1%/*}}/project-{ids[1]}"
}}
{body}
reconcile_project_io_policy
"""
            subprocess.run(
                ["bash", "-c", harness], check=True, capture_output=True, text=True
            )
            # Shared setup under one hold, then one short hold per project;
            # the stopped project is skipped under its own hold.
            self.assertEqual(
                log.read_text().splitlines(),
                [
                    "lock 60",
                    "normalize",
                    "hierarchy",
                    "maintenance",
                    "unlock",
                    "lock 60",
                    f"apply {ids[0]}",
                    "unlock",
                    "lock 60",
                    "unlock",
                ],
            )

    def test_pasta_limits_ignore_a_process_that_exits_meanwhile(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            with mock.patch.object(
                bootstrap,
                "text_write_atomic",
                side_effect=lambda path, data, **_kwargs: captured.__setitem__(
                    str(path), data
                ),
            ), mock.patch.object(bootstrap.os, "chmod"), mock.patch.object(
                bootstrap.os, "chown"
            ):
                bootstrap.install_privileged_wrappers(cfg)
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            body = (
                "apply_pasta_resource_limits() {"
                + script.split("apply_pasta_resource_limits() {", 1)[1].split(
                    "\n}\n", 1
                )[0]
                + "\n}\n"
            )
            # A pid that no longer exists: prlimit fails with ESRCH.  The
            # process exits between the check and prlimit when kill -0
            # succeeds only once; it is still there when it always does.
            sleeper = subprocess.Popen(["sleep", "0"])
            sleeper.wait()
            gone = sleeper.pid

            def run(alive: str) -> subprocess.CompletedProcess:
                harness = f"""
set -euo pipefail
PROJECT_PASTA_NOFILE_LIMIT=1024
CHECKS=0
kill() {{
  CHECKS=$((CHECKS + 1))
  {alive}
}}
{body}
apply_pasta_resource_limits {gone}
"""
                return subprocess.run(
                    ["bash", "-c", harness], capture_output=True, text=True
                )

            exited = run('[ "$CHECKS" -eq 1 ]')
            self.assertEqual(exited.returncode, 0, exited.stderr)
            self.assertEqual(exited.stderr, "")
            still_there = run("return 0")
            self.assertNotEqual(still_there.returncode, 0)
            self.assertIn("prlimit", still_there.stderr)

    def test_io_class_state_normalize_is_fork_free_and_forgets_stale_projects(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            with mock.patch.object(
                bootstrap,
                "text_write_atomic",
                side_effect=lambda path, data, **_kwargs: captured.__setitem__(
                    str(path), data
                ),
            ), mock.patch.object(bootstrap.os, "chmod"), mock.patch.object(
                bootstrap.os, "chown"
            ):
                bootstrap.install_privileged_wrappers(cfg)
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            self.assertIn('PROJECT_IO_CLASS_STATE_RETENTION_DAYS="90"', script)
            body = (
                "normalize_project_io_class_state() {"
                + script.split("normalize_project_io_class_state() {", 1)[1].split(
                    "\n}\n", 1
                )[0]
                + "\n}\n"
            )
            # The per-file loop must not fork: prod hosts had up to 29k files.
            loop = body.split("for state_file in", 1)[1].split("\n  done\n", 1)[0]
            self.assertNotIn("$(", loop)
            self.assertNotIn("is_project_uuid", loop)
            self.assertNotIn("cat ", loop)

            state = Path(tmpdir) / "io-class"
            pool = Path(tmpdir) / "pool"
            startup = Path(tmpdir) / "startup"
            state.mkdir()
            pool.mkdir()
            startup.mkdir()
            old = time.time() - 120 * 24 * 3600

            def pid(i: int) -> str:
                return f"00000000-0000-4000-8000-{i:012d}"

            # Many valid, recent files: kept and not rewritten.
            for i in range(3000):
                (state / pid(i)).write_text("member\n")
                os.utime(state / pid(i), (old + 1, time.time() - 3600))
            recent_mtime = (state / pid(0)).stat().st_mtime
            # Invalid content is normalized to the lowest class.
            (state / pid(3000)).write_text("bogus\n")
            # Not a project id: removed.
            (state / "not-a-uuid").write_text("member\n")
            # Old files: removed unless the project has a cgroup here.
            for i in (4001, 4002, 4003):
                (state / pid(i)).write_text("premium\n")
                os.utime(state / pid(i), (old, old))
            (pool / f"project-{pid(4002)}").mkdir()
            (startup / f"project-{pid(4003)}").mkdir()
            harness = f"""
set -euo pipefail
PROJECT_IO_CLASS_STATE_DIR={json.dumps(str(state))}
PROJECT_IO_CLASS_STATE_RETENTION_DAYS=90
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool))}
PROJECT_STARTUP_CGROUP_DEFAULT={json.dumps(str(startup))}
{body}
normalize_project_io_class_state
"""
            started = time.monotonic()
            subprocess.run(
                ["bash", "-c", harness], check=True, capture_output=True, text=True
            )
            # The old loop forked three processes per file (tens of seconds
            # here); the fork-free one is well under a second.
            self.assertLess(time.monotonic() - started, 10)
            self.assertEqual((state / pid(0)).read_text(), "member\n")
            self.assertEqual((state / pid(0)).stat().st_mtime, recent_mtime)
            self.assertEqual((state / pid(3000)).read_text(), "standard\n")
            self.assertFalse((state / "not-a-uuid").exists())
            self.assertFalse((state / pid(4001)).exists())
            self.assertEqual((state / pid(4002)).read_text(), "premium\n")
            self.assertEqual((state / pid(4003)).read_text(), "premium\n")
            self.assertEqual(len(list(state.iterdir())), 3000 + 1 + 2)

    def test_project_conat_router_port_follows_project_host(self) -> None:
        port = bootstrap.project_conat_router_port
        self.assertEqual(port([]), 9102)
        self.assertEqual(port(["PORT=9010"]), 9110)
        self.assertEqual(port(['PORT="9010"']), 9110)
        self.assertEqual(
            port(["PORT=9010", "COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=9555"]),
            9555,
        )
        # Malformed or out-of-range values fall back like project-host does.
        self.assertEqual(port(["PORT=nope", "garbage line"]), 9102)
        self.assertEqual(port(["COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=0"]), 9102)
        self.assertEqual(port(["PORT=65500"]), 9102)
        self.assertEqual(port(["PORT=127.0.0.1:9010"]), 9110)

    def _storage_wrapper_for(self, cfg) -> str:
        captured: dict[str, str] = {}
        original_text_write_atomic = bootstrap.text_write_atomic
        original_chmod = bootstrap.os.chmod
        original_chown = bootstrap.os.chown

        def capture_write(path, data, **_kwargs):
            captured[str(path)] = data
            return len(data)

        try:
            bootstrap.text_write_atomic = capture_write
            bootstrap.os.chmod = lambda *_args, **_kwargs: None
            bootstrap.os.chown = lambda *_args, **_kwargs: None
            bootstrap.install_privileged_wrappers(cfg)
        finally:
            bootstrap.text_write_atomic = original_text_write_atomic
            bootstrap.os.chmod = original_chmod
            bootstrap.os.chown = original_chown
        return captured["/usr/local/sbin/cocalc-runtime-storage"]

    def test_storage_wrapper_templates_the_conat_router_port(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), env_lines=["PORT=9010"])
            script = self._storage_wrapper_for(cfg)
            env_file = Path(cfg.env_file)
        self.assertIn('PROJECT_CONAT_ROUTER_PORT_DEFAULT="9110"', script)
        self.assertIn('PROJECT_SITE_CODEX_PROXY_PORT_DEFAULT="9310"', script)
        self.assertIn(f'PROJECT_HOST_ENV_FILE="{env_file}"', script)
        self.assertIn(
            f'PROJECT_HOST_LOCAL_ENV_FILE="{bootstrap.project_host_local_env_path(env_file)}"',
            script,
        )

    def _egress_rules(
        self,
        env: str | None = None,
        local_env: str | None = None,
        env_lines: list[str] | None = None,
    ) -> list[str]:
        """Run the wrapper's real shell functions and return the nft rules
        emit_project_metadata_rules prints, with the daemon's env files
        (absent when None) in a temporary directory."""
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            if env_lines is not None:
                cfg = replace(cfg, env_lines=env_lines)
            script = self._storage_wrapper_for(cfg)
            env_file = Path(tmpdir) / "project-host.env"
            local_env_file = Path(tmpdir) / "project-host.local.env"
            if env is not None:
                env_file.write_text(env)
            if local_env is not None:
                local_env_file.write_text(local_env)
            variables = "\n".join(
                line
                for line in script.splitlines()
                if line.startswith(
                    (
                        "PROJECT_METADATA_",
                        "PROJECT_CONAT_ROUTER_PORT_DEFAULT=",
                        "PROJECT_SITE_CODEX_PROXY_PORT_",
                        "PROJECT_PRIVATE_IPV",
                        "PROJECT_NETWORK_TABLE=",
                        "PROJECT_NETWORK_CHAIN=",
                    )
                )
            )

            def function(name: str) -> str:
                return f"{name}() {{" + script.split(f"\n{name}() {{", 1)[1].split(
                    "\n}\n", 1
                )[0] + "\n}\n"

            program = "\n".join(
                [
                    variables,
                    f'PROJECT_HOST_ENV_FILE="{env_file}"',
                    f'PROJECT_HOST_LOCAL_ENV_FILE="{local_env_file}"',
                    'project_network_pool_cgroup_path() { echo "cocalc-project-pool"; }',
                    *(
                        function(name)
                        for name in (
                            "project_host_env_file_value",
                            "project_host_env_value",
                            "project_host_port_number",
                            "project_host_derived_port",
                            "project_conat_router_port",
                            "project_site_codex_proxy_ports",
                            "project_egress_local_tcp_ports",
                            "emit_project_metadata_rules",
                        )
                    ),
                    "emit_project_metadata_rules",
                ]
            )
            return subprocess.run(
                ["bash", "-c", program], check=True, capture_output=True, text=True
            ).stdout.splitlines()

    def _local_tcp_exemptions(self, rules: list[str]) -> list[str]:
        local_tcp = [rule for rule in rules if "egress-local-tcp" in rule]
        self.assertEqual(len(local_tcp), 1)
        return (
            local_tcp[0].split("tcp dport != { ", 1)[1].split(" }", 1)[0].split(", ")
        )

    def _conat_exemption(self, rules: list[str]) -> str:
        exemptions = self._local_tcp_exemptions(rules)
        self.assertEqual(len(exemptions), 3)
        self.assertEqual(exemptions[0], "53")
        return exemptions[1]

    def test_project_egress_allows_the_site_codex_proxy_range(self) -> None:
        cases = [
            ({}, ["53", "9102", "9302-9317"]),
            ({"env_lines": ["PORT=9010"]}, ["53", "9110", "9310-9325"]),
            ({"env": "PORT=9010\n"}, ["53", "9110", "9310-9325"]),
            (
                {
                    "env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=9500\n",
                    "local_env": "PORT=9020\n",
                },
                ["53", "9120", "9500-9515"],
            ),
            (
                {"local_env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=nope\n"},
                ["53", "9102", "9302-9317"],
            ),
            # PORT + 300 past 65535 falls back to the default range.
            ({"env": "PORT=65300\n"}, ["53", "65400", "9302-9317"]),
            # The range stops at 65535.
            (
                {"env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=65530\n"},
                ["53", "9102", "65530-65535"],
            ),
            (
                {"env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=65535\n"},
                ["53", "9102", "65535"],
            ),
            # nft sets may not overlap: a port inside the range is left to it.
            (
                {"env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=9100\n"},
                ["53", "9100-9115"],
            ),
            (
                {"env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=9090\n"},
                ["53", "9090-9105"],
            ),
            # The runtime user cannot bind privileged ports: fall back.
            (
                {"env": "PORT=9010\nCOCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=1023\n"},
                ["53", "9110", "9310-9325"],
            ),
            (
                {"env": "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=1024\n"},
                ["53", "9102", "1024-1039"],
            ),
            (
                {"env": "COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=53\n"},
                ["53", "9302-9317"],
            ),
        ]
        for kwargs, expected in cases:
            with self.subTest(**kwargs):
                self.assertEqual(
                    self._local_tcp_exemptions(self._egress_rules(**kwargs)), expected
                )

    def test_project_site_codex_proxy_port_follows_project_host(self) -> None:
        port = bootstrap.project_site_codex_proxy_port
        self.assertEqual(port([]), 9302)
        self.assertEqual(port(["PORT=9010"]), 9310)
        self.assertEqual(port(["PORT=127.0.0.1:9010"]), 9310)
        self.assertEqual(
            port(["PORT=9010", "COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=9555"]),
            9555,
        )
        self.assertEqual(port(["COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=0"]), 9302)
        self.assertEqual(
            port(["COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=1023"]), 9302
        )
        self.assertEqual(
            port(["COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT=1024"]), 1024
        )
        self.assertEqual(port(["PORT=65300"]), 9302)

    def test_project_egress_conat_port_follows_the_daemon_env_files(self) -> None:
        # No env files: the bootstrap-derived default.
        self.assertEqual(self._conat_exemption(self._egress_rules()), "9102")
        self.assertEqual(
            self._conat_exemption(self._egress_rules(env_lines=["PORT=9010"])), "9110"
        )
        # The managed file, then the local override file, as resolveEnv merges them.
        self.assertEqual(
            self._conat_exemption(self._egress_rules(env="PORT=9010\n")), "9110"
        )
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(env="PORT=9010\n", local_env="PORT=9020\n")
            ),
            "9120",
        )
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(
                    env="PORT=9010\nCOCALC_PROJECT_HOST_CONAT_ROUTER_PORT=9500\n",
                    local_env='# override\n  COCALC_PROJECT_HOST_CONAT_ROUTER_PORT = "9555"\n',
                )
            ),
            "9555",
        )
        # An explicit router port in the managed file beats a local PORT.
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(
                    env="COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=9500\n",
                    local_env="PORT=9020\n",
                )
            ),
            "9500",
        )
        # The files win over the bootstrap-derived value; invalid values fall back.
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(env="PORT=9030\n", env_lines=["PORT=9010"])
            ),
            "9130",
        )
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(
                    env="PORT=9010\n",
                    local_env="COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=nope\n",
                )
            ),
            "9110",
        )
        self.assertEqual(
            self._conat_exemption(self._egress_rules(env="PORT=65500\n")), "9102"
        )
        # A key present but empty in the local file still overrides the managed
        # value: project-host then falls back to its default PORT 9002.
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(
                    env="PORT=9010\n", local_env="PORT=\n", env_lines=["PORT=9010"]
                )
            ),
            "9102",
        )
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(local_env="PORT=\n", env_lines=["PORT=9010"])
            ),
            "9102",
        )
        # parsePort takes the text after the last ":".
        self.assertEqual(
            self._conat_exemption(self._egress_rules(env="PORT=127.0.0.1:9010\n")),
            "9110",
        )

    # JavaScript's Number(value) for each input, restricted to ports 1-65535,
    # as checked against node: project-host reads its port settings this way.
    JS_PORT_CASES = [
        ("9010", 9010), ("9010.0", 9010), ("9.01e3", 9010), ("+9010", 9010),
        (" 9010 ", 9010), ("0x2332", 9010), ("0X2332", 9010), ("0o21462", 9010),
        ("0b10001100110010", 9010), ("09010", 9010), ("9010.", 9010),
        ("  +.9010e4 ", 9010), (".5e4", 5000), ("1.0e+3", 1000), ("65535", 65535),
        ("-9010", None), ("9010abc", None), ("", None), ("1_000", None),
        ("Infinity", None), ("0", None), ("9010.5", None), ("1e999", None),
        ("+0x10", None), ("00x10", None), ("0x", None), ("65536", None),
    ]

    def test_port_parsing_matches_javascript_number(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            script = self._storage_wrapper_for(make_cfg(tmpdir))
        function = "project_host_port_number() {" + script.split(
            "\nproject_host_port_number() {", 1
        )[1].split("\n}\n", 1)[0] + "\n}\n"
        for value, expected in self.JS_PORT_CASES:
            with self.subTest(value=value):
                shell = subprocess.run(
                    ["bash", "-c", function + 'project_host_port_number "$1"', "_", value],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()
                self.assertEqual(int(shell) if shell else None, expected)
                python = bootstrap.js_positive_integer(value)
                self.assertEqual(
                    python if python is not None and python <= 65535 else None,
                    expected,
                )

    def test_btrfs_qgroup_commands_take_only_project_quota_groups(self) -> None:
        namespace = {"__name__": "runtime_storage_path_helper_test"}
        exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, namespace)
        parse_btrfs = namespace["parse_btrfs"]
        with tempfile.TemporaryDirectory() as tmpdir:
            script = self._storage_wrapper_for(make_cfg(tmpdir))
        branch = script.split("  btrfs|btrfs-maintenance)", 1)[1].split("\n    ;;", 1)[0]
        self.assertIn('cocalc-runtime-storage-path-helper btrfs "$@"', branch)
        self.assertNotIn("/usr/bin/btrfs", branch)
        for args in [
            ["qgroup", "create", "1/162710717947708", "/mnt/cocalc"],
            ["qgroup", "destroy", "1/7", "/mnt/cocalc"],
            ["qgroup", "assign", "--no-rescan", "/mnt/cocalc/project-x", "1/7", "/mnt/cocalc"],
            ["qgroup", "limit", "1073741824", "1/7", "/mnt/cocalc"],
            ["qgroup", "show", "-prcF", "--raw", "/mnt/cocalc/project-x"],
        ]:
            with self.subTest(args=args):
                parse_btrfs(args)
        for args in [
            # a subvolume's own quota group
            ["qgroup", "remove", "0/256", "1/7", "/mnt/cocalc"],
            ["qgroup", "create", "1/7/../x", "/mnt/cocalc"],
            ["qgroup", "create", "2/7", "/mnt/cocalc"],
            ["qgroup", "create", "0/256", "/mnt/cocalc"],
        ]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                parse_btrfs(args)

    def test_project_egress_conat_port_accepts_what_project_host_accepts(self) -> None:
        # Values project-host runs with even though they are not plain digits.
        self.assertEqual(
            self._conat_exemption(self._egress_rules(env="PORT=9010.0\n")), "9110"
        )
        self.assertEqual(
            self._conat_exemption(self._egress_rules(local_env="PORT=h:9.01e3\n")),
            "9110",
        )
        self.assertEqual(
            self._conat_exemption(
                self._egress_rules(
                    env="COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=+9555\n"
                )
            ),
            "9555",
        )
        self.assertEqual(
            bootstrap.project_conat_router_port(["PORT=9010.0"]), 9110
        )
        self.assertEqual(
            bootstrap.project_conat_router_port(
                ["COCALC_PROJECT_HOST_CONAT_ROUTER_PORT=0x2553"]
            ),
            9555,
        )

    def test_project_egress_rules_render_as_nft(self) -> None:
        rules = self._egress_rules()
        prefix = 'add rule inet cocalc_project_network output socket cgroupv2 level 1 "cocalc-project-pool"'
        self.assertEqual(
            rules[2:],
            [
                f"{prefix} ct state new fib daddr type local meta l4proto tcp tcp dport != {{ 53, 9102, 9302-9317 }} counter drop comment \"cocalc-project-network-egress-local-tcp\"",
                f"{prefix} ct state new fib daddr type local meta l4proto udp udp dport != 53 counter drop comment \"cocalc-project-network-egress-local-udp\"",
                f"{prefix} ct state new ip daddr {{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 }} meta l4proto {{ tcp, udp }} th dport != 53 counter drop comment \"cocalc-project-network-egress-private-ipv4\"",
                f"{prefix} ct state new ip6 daddr fc00::/7 meta l4proto {{ tcp, udp }} th dport != 53 counter drop comment \"cocalc-project-network-egress-private-ipv6\"",
            ],
        )
        self.assertTrue(rules[0].endswith('comment "cocalc-project-network-metadata-ipv4"'))
        self.assertTrue(rules[1].endswith('comment "cocalc-project-network-metadata-ipv6"'))

    def test_project_oom_scores_put_free_projects_first(self) -> None:
        """The kernel kills the process with the highest OOM score. Every
        project launcher gets its tier's adjustment (free well above paying,
        both above host services), taken from the class passed in or, for an
        exec into a running project, the class last recorded for it."""
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec("", None, "", "", "", ""),
            )
            captured: dict[str, str] = {}

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            with mock.patch.object(bootstrap, "text_write_atomic", capture_write), \
                    mock.patch.object(bootstrap.os, "chmod", lambda *_a, **_k: None), \
                    mock.patch.object(bootstrap.os, "chown", lambda *_a, **_k: None):
                bootstrap.install_privileged_wrappers(cfg)
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]

            # Every write of a project process's score goes through the tier.
            writes = [line for line in script.splitlines() if "/oom_score_adj" in line]
            self.assertEqual(
                [line.strip() for line in writes],
                ['project_oom_score_adj "$2" > "/proc/$1/oom_score_adj"'],
            )
            self.assertEqual(script.count("set_project_oom_score_adj "), 4)

            def function(name):
                return f"{name}() {{" + script.split(f"\n{name}() {{", 1)[1].split("\n}\n", 1)[0] + "\n}\n"

            state = Path(tmpdir) / "classes"
            state.mkdir()
            (state / "paid-project").write_text("premium\n")
            (state / "free-project").write_text("standard\n")
            (state / "odd-project").write_text("root\n")
            harness = (
                'PROJECT_FREE_PROCESS_OOM_SCORE_ADJ="800"\n'
                'PROJECT_PAID_PROCESS_OOM_SCORE_ADJ="300"\n'
                f"PROJECT_IO_CLASS_STATE_DIR={json.dumps(str(state))}\n"
                + function("project_oom_score_adj")
                + function("recorded_project_io_class")
                + 'for c in standard member premium "" bogus; do printf "%s=%s\\n" "$c" "$(project_oom_score_adj "$c")"; done\n'
                + 'for p in paid-project free-project odd-project missing-project; do printf "%s=%s\\n" "$p" "$(project_oom_score_adj "$(recorded_project_io_class "$p")")"; done\n'
            )
            out = subprocess.run(["bash", "-c", harness], capture_output=True, text=True, check=True).stdout
            self.assertEqual(
                out.split(),
                [
                    "standard=800", "member=300", "premium=300", "=800", "bogus=800",
                    "paid-project=300", "free-project=800", "odd-project=800", "missing-project=800",
                ],
            )

    def rendered_storage_wrapper(self, tmpdir) -> str:
        cfg = replace(
            make_cfg(tmpdir),
            container_runtime_bundle=bootstrap.BundleSpec("", None, "", "", "", ""),
        )
        captured: dict[str, str] = {}

        def capture_write(path, data, **_kwargs):
            captured[str(path)] = data
            return len(data)

        with mock.patch.object(bootstrap, "text_write_atomic", capture_write), \
                mock.patch.object(bootstrap.os, "chmod", lambda *_a, **_k: None), \
                mock.patch.object(bootstrap.os, "chown", lambda *_a, **_k: None):
            bootstrap.install_privileged_wrappers(cfg)
        return captured["/usr/local/sbin/cocalc-runtime-storage"]

    def test_project_execs_share_the_cgroup_lock(self) -> None:
        """Every podman exec into a project enters its cgroup first. Execs only
        move a launcher into an existing leaf, so they share the host's cgroup
        lock: a burst of execs (many agents in one project) must not queue
        behind each other and time out. A real repair still takes the lock
        exclusively, once, and an exclusive holder is waited for."""
        with tempfile.TemporaryDirectory() as tmpdir:
            script = self.rendered_storage_wrapper(tmpdir)
            self.assertIn('PROJECT_EXEC_CGROUP_LOCK_WAIT_SECONDS="3"', script)
            verb = script.split("  enter-project-cgroup)", 1)[1].split("\n    ;;", 1)[0]
            self.assertIn('enter_project_launcher "$1" "$2"', verb)
            self.assertNotIn("configure_project_pool_hierarchy", verb)

            def function(name):
                return f"{name}() {{" + script.split(f"\n{name}() {{", 1)[1].split("\n}\n", 1)[0] + "\n}\n"

            lock_path = Path(tmpdir) / "project-cgroups.lock"
            locks = "".join(
                function(name).replace("/run/lock/cocalc-project-cgroups.lock", str(lock_path))
                for name in ("acquire_project_exec_cgroup_shared_lock", "acquire_project_exec_cgroup_lock")
            )
            marker_dir = Path(tmpdir) / "markers"
            marker_dir.mkdir()
            log = Path(tmpdir) / "log"
            pool = Path(tmpdir) / "pool"
            pool.mkdir()
            (pool / "memory.max").write_text("8589934592\n")
            state = Path(tmpdir) / "state"
            state.mkdir()
            # The real code that sets the pool's memory limit, with the
            # rendered constants, so the exec path under test is not stubbed.
            constants = "".join(
                line + "\n"
                for line in script.splitlines()
                if line.startswith(("PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_", "MIN_PROJECT_POOL_MEMORY_MB="))
            )
            pool_limit = constants + "".join(
                function(name)
                for name in ("configure_default_project_pool_memory_limit", "require_finite_project_pool_memory_max")
            )
            self.assertNotIn("__", constants)

            def harness(ready, wait="3", rendezvous=False):
                return f"""
set -euo pipefail
PROJECT_EXEC_CGROUP_LOCK_WAIT_SECONDS={wait}
MARKER_DIR={json.dumps(str(marker_dir))}
LOG={json.dumps(str(log))}
STATE_DIR={json.dumps(str(state))}
LOCK_PATH={json.dumps(str(lock_path))}
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool))}
deny() {{ printf 'SECURITY_DENY code=%s detail=%s\\n' "$1" "$2" >&2; exit 2; }}
release_project_lock() {{ flock -u 9; exec 9>&-; }}
project_pool_hierarchy_ready() {{ [ "{ready}" = yes ] || [ -e "$STATE_DIR/repaired" ]; }}
configure_project_pool_hierarchy() {{ echo configure >> "$LOG"; : > "$STATE_DIR/repaired"; }}
# A pass-through probe, not a stub: the real pool memory limit code reads
# MemTotal with awk just before it writes the limit. Record whether the
# exclusive lock is held at that point (another shared holder could get in
# otherwise), then run the real awk.
awk() {{
  if flock -n -s "$LOCK_PATH" true; then echo "pool-limit-write-NOT-EXCLUSIVE" >> "$LOG";
  else echo "pool-limit-write-exclusive" >> "$LOG"; fi
  command awk "$@"
}}
attach_project_launcher() {{
  echo "attach $1 $2" >> "$LOG"
  if [ "{"yes" if rendezvous else "no"}" = yes ]; then
    : > "$MARKER_DIR/$$"
    for _ in $(seq 1 100); do
      [ "$(find "$MARKER_DIR" -type f | wc -l)" -ge 2 ] && return 0
      sleep 0.02
    done
    return 1
  fi
}}
{locks}{pool_limit}{function("project_pool_memory_max_finite")}{function("enter_project_launcher")}
enter_project_launcher 11111111-1111-4111-8111-111111111111 $$
"""

            def run_all(scripts, timeout=10):
                procs = [subprocess.Popen(["bash", "-c", text], stdout=subprocess.PIPE,
                                          stderr=subprocess.PIPE, text=True) for text in scripts]
                return [(proc, *proc.communicate(timeout=timeout)) for proc in procs]

            # Two execs at once both hold the lock: each waits inside the lock
            # for the other to arrive. With an exclusive lock this times out.
            for proc, _out, err in run_all([harness("yes", rendezvous=True)] * 2):
                self.assertEqual(proc.returncode, 0, err)
            self.assertEqual(log.read_text().count("attach "), 2)
            self.assertNotIn("configure", log.read_text())
            # With a finite limit, the exec path sets nothing.
            self.assertNotIn("pool-limit-write", log.read_text())

            # An exclusive holder (a start, a cleanup, an I/O reconcile) is
            # waited for, within the exec wait.
            log.write_text("")
            holder = subprocess.Popen(["flock", "-x", str(lock_path), "sleep", "1"])
            time.sleep(0.2)
            [(proc, _out, err)] = run_all([harness("yes")])
            holder.wait(timeout=5)
            self.assertEqual(proc.returncode, 0, err)
            # ... and refused with the documented code past it.
            holder = subprocess.Popen(["flock", "-x", str(lock_path), "sleep", "3"])
            time.sleep(0.2)
            [(proc, _out, err)] = run_all([harness("yes", wait="1")])
            holder.wait(timeout=10)
            self.assertEqual(proc.returncode, 2)
            self.assertIn("SECURITY_DENY code=project-cgroup-lock-timeout detail=1", err)

            # A hierarchy that needs repair is repaired once, under the
            # exclusive lock, even when two execs find it at the same time.
            log.write_text("")
            for proc, _out, err in run_all([harness("no")] * 2):
                self.assertEqual(proc.returncode, 0, err)
            self.assertEqual(log.read_text().count("configure"), 1)
            self.assertEqual(log.read_text().count("attach "), 2)

            # Hostile: the hierarchy is ready but the pool's memory limit is
            # unbounded. The real code sets it, which writes global cgroup
            # state: once, under the exclusive lock, never while the exec
            # path holds the lock shared; both execs then attach.
            log.write_text("")
            (pool / "memory.max").write_text("max\n")
            (pool / "memory.high").write_text("max\n")
            for proc, _out, err in run_all([harness("yes")] * 2):
                self.assertEqual(proc.returncode, 0, err)
            self.assertEqual(log.read_text().count("pool-limit-write-exclusive"), 1, log.read_text())
            self.assertNotIn("pool-limit-write-NOT-EXCLUSIVE", log.read_text())
            self.assertNotIn("configure", log.read_text())
            self.assertEqual(log.read_text().count("attach "), 2)
            pool_max = (pool / "memory.max").read_text().strip()
            self.assertRegex(pool_max, r"^[1-9][0-9]*$")
            self.assertRegex((pool / "memory.high").read_text().strip(), r"^[1-9][0-9]*$")

    def test_shared_cgroup_lock_holders_set_the_pool_memory_limit_exclusively(self) -> None:
        """Storage-worker attach and the project start verbs share the host's
        cgroup lock (attach-prepared-project-runtime takes none). Setting the
        pool's memory limit writes global cgroup state, so each of them must
        do it only under the exclusive lock, once, even when two find it unset
        at the same time. Runs the real pool memory limit code."""
        with tempfile.TemporaryDirectory() as tmpdir:
            script = self.rendered_storage_wrapper(tmpdir)

            def function(name):
                return f"{name}() {{" + script.split(f"\n{name}() {{", 1)[1].split("\n}\n", 1)[0] + "\n}\n"

            def verb(name):
                body = script.split(f"\n  {name})\n", 1)[1].split("\n    ;;", 1)[0]
                return f"run_verb() {{\n{body}\n}}\n"

            lock_path = Path(tmpdir) / "project-cgroups.lock"
            locks = "".join(
                function(name).replace("/run/lock/cocalc-project-cgroups.lock", str(lock_path))
                for name in (
                    "acquire_project_cgroup_shared_lock",
                    "acquire_project_cgroup_lock",
                    "acquire_project_storage_cgroup_shared_lock",
                    "acquire_project_storage_cgroup_lock",
                    "release_project_lock",
                )
            )
            constants = "".join(
                line + "\n"
                for line in script.splitlines()
                if line.startswith(("PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_", "MIN_PROJECT_POOL_MEMORY_MB="))
            )
            self.assertNotIn("__", constants)
            pool_limit = constants + "".join(
                function(name)
                for name in (
                    "configure_default_project_pool_memory_limit",
                    "require_finite_project_pool_memory_max",
                    "project_pool_memory_max_finite",
                    "valid_positive_cgroup_limit",
                )
            )
            log = Path(tmpdir) / "log"
            pool = Path(tmpdir) / "pool"
            pool.mkdir()
            leaf = Path(tmpdir) / "leaf"
            leaf.mkdir()
            project = "11111111-1111-4111-8111-111111111111"
            args = " ".join(["1"] * 9)
            targets = {
                "storage-worker attach": (
                    function("attach_storage_worker_to_project"),
                    "attach_storage_worker_to_project /mnt/cocalc/project-x",
                ),
                "prepare-project-cgroup": (
                    verb("prepare-project-cgroup"),
                    f"run_verb {project} $$ {args} standard",
                ),
                "prepare-project-startup-runtime-cgroup": (
                    verb("prepare-project-startup-runtime-cgroup"),
                    f"run_verb {project} $$ {args} standard 100",
                ),
                "attach-prepared-project-runtime": (
                    verb("attach-prepared-project-runtime"),
                    f"run_verb {project} -",
                ),
            }

            def harness(code, call):
                return f"""
set -euo pipefail
PROJECT_CGROUP_LOCK_WAIT_SECONDS=5
PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS=5
PROJECT_STARTUP_CGROUP_CPU_WEIGHT=100
LOG={json.dumps(str(log))}
LOCK_PATH={json.dumps(str(lock_path))}
LEAF={json.dumps(str(leaf))}
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool))}
PROJECT_IO_CLASS_STATE_DIR={json.dumps(str(Path(tmpdir) / "io-class"))}
deny() {{ printf 'SECURITY_DENY code=%s detail=%s\\n' "$1" "$2" >&2; exit 2; }}
# A pass-through probe, not a stub: the real pool memory limit code reads
# MemTotal with awk just before it writes the limit. Record whether the
# exclusive lock is held at that point, then run the real awk.
awk() {{
  if flock -n -s "$LOCK_PATH" true; then echo "pool-limit-write-NOT-EXCLUSIVE" >> "$LOG";
  else echo "pool-limit-write-exclusive" >> "$LOG"; fi
  command awk "$@"
}}
# Per-project leaf work and process checks are not under test here.
is_project_uuid() {{ return 0; }}
require_runtime_owned_pid() {{ :; }}
require_live_pid() {{ :; }}
project_id_from_delete_root() {{ printf '%s\\n' {project}; }}
project_cgroup() {{ printf '%s\\n' "$LEAF"; }}
project_startup_runtime_cgroup() {{ printf '%s\\n' "$LEAF/startup"; }}
project_cgroup_has_processes() {{ return 1; }}
project_pool_hierarchy_ready() {{ return 0; }}
project_startup_cgroup_ready() {{ return 0; }}
configure_project_pool_hierarchy() {{ echo configure >> "$LOG"; }}
configure_project_cgroup() {{ mkdir -p "$1"; }}
configure_project_startup_runtime_leaf() {{ mkdir -p "$1"; }}
set_project_oom_score_adj() {{ :; }}
verify_project_pid_in_pool() {{ return 0; }}
verify_project_pid_in_startup_runtime() {{ :; }}
reserve_project_startup_io_capacity() {{ :; }}
ensure_project_network_rule() {{ :; }}
find_project_conmon_pids() {{ :; }}
{locks}{pool_limit}{code}
{call}
echo "done" >> "$LOG"
"""

            for name, (code, call) in targets.items():
                with self.subTest(name):
                    # Unset limit, two at once: set once, exclusively.
                    log.write_text("")
                    (pool / "memory.max").write_text("max\n")
                    (pool / "memory.high").write_text("max\n")
                    procs = [
                        subprocess.Popen(["bash", "-c", harness(code, call)], stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True)
                        for _ in range(2)
                    ]
                    for proc in procs:
                        _out, err = proc.communicate(timeout=20)
                        self.assertEqual(proc.returncode, 0, err)
                    text = log.read_text()
                    self.assertEqual(text.count("done"), 2, text)
                    self.assertEqual(text.count("pool-limit-write-exclusive"), 1, text)
                    self.assertNotIn("pool-limit-write-NOT-EXCLUSIVE", text)
                    # The hierarchy is ready: only the limit is set, no repair.
                    self.assertNotIn("configure", text)
                    self.assertRegex((pool / "memory.max").read_text().strip(), r"^[1-9][0-9]*$")
                    self.assertRegex((pool / "memory.high").read_text().strip(), r"^[1-9][0-9]*$")

                    # Finite limit: nothing is written and no repair happens.
                    log.write_text("")
                    [proc] = [subprocess.Popen(["bash", "-c", harness(code, call)], stdout=subprocess.PIPE,
                                               stderr=subprocess.PIPE, text=True)]
                    _out, err = proc.communicate(timeout=20)
                    self.assertEqual(proc.returncode, 0, err)
                    self.assertEqual(log.read_text(), "done\n")

    def test_normal_limits_command_is_read_only(self) -> None:
        # The storage admission gate reads the pool's normal limits with this
        # command; it must print the helper's "pool" rows and change nothing.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            original_text_write_atomic = bootstrap.text_write_atomic
            original_chmod = bootstrap.os.chmod
            original_chown = bootstrap.os.chown

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            try:
                bootstrap.text_write_atomic = capture_write
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.install_privileged_wrappers(cfg)
            finally:
                bootstrap.text_write_atomic = original_text_write_atomic
                bootstrap.os.chmod = original_chmod
                bootstrap.os.chown = original_chown
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            body = script.split("  project-io-normal-limits)\n", 1)[1].split(
                "\n    ;;\n", 1
            )[0]
            self.assertIn("project_io_limit_rows pool", body)
            for mutating in ("apply_", "verify_", "> ", "rm ", "mv "):
                self.assertNotIn(mutating, body)
            harness = f"""
set -euo pipefail
project_io_policy_fields() {{ printf '%s\\t\\n' "$POLICY_MODE"; }}
project_io_limit_rows() {{ printf '8:32\\t125829120\\t52428800\\t15000\\t7500\\n'; }}
deny() {{ printf 'SECURITY_DENY code=%s\\n' "$1" >&2; exit 2; }}
set -- project-io-normal-limits
case "$1" in
  project-io-normal-limits)
    shift
{body}
    ;;
esac
"""
            for mode, expected in (
                ("enforce", "8:32\t125829120\t52428800\t15000\t7500\n"),
                ("observe", ""),
            ):
                result = subprocess.run(
                    ["bash"],
                    input=harness,
                    text=True,
                    capture_output=True,
                    env={**os.environ, "POLICY_MODE": mode},
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, expected)

    def test_policy_change_during_a_reservation_restores_the_new_normal_limits(
        self,
    ) -> None:
        # Review on #1842: a start reserves capacity, snapshotting the old
        # normal pool limits; a reconcile (an upgrade changing the limits)
        # applies the new lifecycle limits during that start; the last
        # release then restored the OLD snapshot, and the next verification
        # of the new normal limits failed with project-io-limit-mismatch.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}
            original_text_write_atomic = bootstrap.text_write_atomic
            original_chmod = bootstrap.os.chmod
            original_chown = bootstrap.os.chown

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            try:
                bootstrap.text_write_atomic = capture_write
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.install_privileged_wrappers(cfg)
            finally:
                bootstrap.text_write_atomic = original_text_write_atomic
                bootstrap.os.chmod = original_chmod
                bootstrap.os.chown = original_chown
            script = captured["/usr/local/sbin/cocalc-runtime-storage"]

            def function(name: str) -> str:
                body = script.split(f"{name}() {{", 1)[1].split("\n}\n", 1)[0]
                return f"{name}() {{{body}\n}}\n"

            functions = "".join(
                function(name)
                for name in (
                    "apply_project_pool_io_snapshot",
                    "verify_project_pool_io_snapshot",
                    "refresh_project_pool_normal_snapshot",
                    "reserve_project_startup_io_capacity",
                    "release_project_startup_io_capacity",
                    "reconcile_project_pool_io_reservation",
                    "verify_io_max",
                )
            )
            pool_dir = Path(tmpdir) / "project-pool"
            pool_dir.mkdir()
            # The old helper's normal limits, as applied before the upgrade.
            (pool_dir / "io.max").write_text(
                "8:32 rbps=125829120 wbps=52428800 riops=3750 wiops=1875\n",
                encoding="utf-8",
            )
            startup_active = Path(tmpdir) / "startup-active"
            harness = f"""
set -euo pipefail
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool_dir))}
PROJECT_IO_NORMAL_LIMITS_SNAPSHOT={json.dumps(str(Path(tmpdir) / "normal-io.max"))}
STARTUP_ACTIVE={json.dumps(str(startup_active))}
project_io_policy_fields() {{ printf 'enforce\\t\\n'; }}
acquire_project_io_reservation_lock() {{ :; }}
release_project_io_reservation_lock() {{ :; }}
project_io_pressure_protection_enabled() {{ return 1; }}
project_startup_runtime_active_count() {{
  if [ -e "$STARTUP_ACTIVE" ]; then echo 1; else echo 0; fi
}}
current_project_pool_io_scope() {{
  if [ -e "$STARTUP_ACTIVE" ]; then echo lifecycle-pool; else echo pool; fi
}}
# The new helper's limits (one device, so io.max holds one line).
project_io_limit_rows() {{
  case "$1" in
    pool) printf '8:32\\t125829120\\t52428800\\t15000\\t7500\\n' ;;
    lifecycle-pool) printf '8:32\\t125829120\\t31457280\\t15000\\t4500\\n' ;;
  esac
}}
apply_project_pool_io_policy() {{
  project_io_limit_rows "$1" |
    awk -F'\\t' '{{print $1 " rbps=" $2 " wbps=" $3 " riops=" $4 " wiops=" $5}}' \\
      > "$PROJECT_POOL_CGROUP_DEFAULT/io.max"
}}
deny() {{ printf 'SECURITY_DENY code=%s detail=%s\\n' "$1" "$2" >&2; exit 2; }}
{functions}
: > "$STARTUP_ACTIVE"
reserve_project_startup_io_capacity
reconcile_project_pool_io_reservation
rm -f "$STARTUP_ACTIVE"
release_project_startup_io_capacity
verify_io_max "$PROJECT_POOL_CGROUP_DEFAULT" pool standard "$(project_io_limit_rows pool)"
cat "$PROJECT_POOL_CGROUP_DEFAULT/io.max"
"""
            result = subprocess.run(
                ["bash"], input=harness, text=True, capture_output=True
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                result.stdout,
                "8:32 rbps=125829120 wbps=52428800 riops=15000 wiops=7500\n",
            )

    def test_storage_wrapper_uses_xattr_overlay_mounts_and_project_rustic_commands(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                container_runtime_bundle=bootstrap.BundleSpec(
                    "", None, "", "", "", ""
                ),
            )
            captured: dict[str, str] = {}

            original_text_write_atomic = bootstrap.text_write_atomic
            original_chmod = bootstrap.os.chmod
            original_chown = bootstrap.os.chown

            def capture_write(path, data, **_kwargs):
                captured[str(path)] = data
                return len(data)

            try:
                bootstrap.text_write_atomic = capture_write
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.os.chown = lambda *_args, **_kwargs: None
                bootstrap.install_privileged_wrappers(cfg)
            finally:
                bootstrap.text_write_atomic = original_text_write_atomic
                bootstrap.os.chmod = original_chmod
                bootstrap.os.chown = original_chown

            script = captured["/usr/local/sbin/cocalc-runtime-storage"]
            reconcile_pid = "reconcile_host_service_pid() {" + script.split(
                "reconcile_host_service_pid() {", 1
            )[1].split("\n}\n", 1)[0] + "\n}\n"
            # Exercise churn after discovery, while preserving fail-closed
            # behavior for live invalid processes and failed cgroup writes.
            for valid, alive, writable, expected in [
                (False, False, True, 0),
                (False, True, True, 2),
                (True, True, True, 0),
                (True, False, False, 0),
                (True, True, False, 2),
            ]:
                cgroup = Path(tmpdir) / ("cgroup" if writable else "absent")
                if writable:
                    cgroup.mkdir(exist_ok=True)
                result = subprocess.run(
                    ["bash", "-c", f"""
set -e
HOST_SERVICE_CGROUP_DEFAULT='{cgroup}'
deny() {{ exit 2; }}
require_host_service_pid() {{ {'return 0' if valid else 'deny invalid'}; }}
kill() {{ return {0 if alive else 1}; }}
{reconcile_pid}
reconcile_host_service_pid 123
"""],
                    text=True, capture_output=True,
                )
                self.assertEqual(result.returncode, expected, result.stderr)
            subprocess.run(
                ["bash", "-n"],
                input=script,
                text=True,
                check=True,
            )
            # project-view probe reports capabilities and takes no arguments.
            project_view = "case \"$cmd\" in\n  project-view)" + script.split(
                "\n  project-view)", 1
            )[1].split("\n  umount-overlay-project)", 1)[0] + "\nesac\n"
            for args, code, out in [
                (["probe"], 0, "project-view:1 overlay-idmap:1\n"),
                (["probe", "x"], 2, ""),
            ]:
                result = subprocess.run(
                    ["bash", "-c", 'cmd=project-view\n' + project_view, "_", *args],
                    text=True, capture_output=True,
                )
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(result.stdout, out)
            policy_helper = captured[
                "/usr/local/libexec/cocalc-project-io-policy"
            ]
            compile(policy_helper, "cocalc-project-io-policy.py", "exec")
            policy_path = Path(tmpdir) / "io-policy.json"
            override_path = Path(tmpdir) / "io-policy-override.json"
            override_path.write_text("{}\n", encoding="utf-8")
            complete_limits = {
                "rbps": 64,
                "wbps": 32,
                "riops": 2000,
                "wiops": 1000,
            }
            policy = {
                "version": 1,
                "mode": "enforce",
                "mountpoint": "/mnt/cocalc",
                "pool": complete_limits,
                "leafClasses": {
                    "standard": {**complete_limits, "weight": 100},
                    "member": {**complete_limits, "weight": 200},
                    "premium": {**complete_limits, "weight": 400},
                },
            }
            policy_path.write_text(json.dumps(policy), encoding="utf-8")
            parser_result = subprocess.run(
                [
                    sys.executable,
                    "-",
                    "fields",
                    str(policy_path),
                    str(override_path),
                    "standard",
                ],
                input=policy_helper,
                text=True,
                capture_output=True,
            )
            self.assertEqual(parser_result.returncode, 0, parser_result.stderr)
            policy["leafClasses"]["standard"]["rbps"] = 65
            policy_path.write_text(json.dumps(policy), encoding="utf-8")
            parser_result = subprocess.run(
                [
                    sys.executable,
                    "-",
                    "fields",
                    str(policy_path),
                    str(override_path),
                    "standard",
                ],
                input=policy_helper,
                text=True,
                capture_output=True,
            )
            self.assertNotEqual(parser_result.returncode, 0)
            self.assertIn("leaf rbps exceeds pool rbps", parser_result.stderr)
            self.assertIn(
                "metacopy=on,redirect_dir=on,index=off",
                bootstrap.RUNTIME_STORAGE_PATH_HELPER,
            )
            self.assertIn(
                "project-rustic-backup|project-rustic-backup-maintenance)",
                script,
            )
            self.assertIn("project-rustic-restore)", script)
            self.assertIn("        --max-file-bytes)\n", script)
            self.assertIn('      "${max_file_args[@]}"\n', script)
            self.assertIn(
                "rustic-project-backup",
                bootstrap.RUNTIME_STORAGE_PATH_HELPER,
            )
            self.assertNotIn('backup_status="$?"', script)
            self.assertNotIn("/opt/cocalc/tools/current/rustic", script)
            self.assertNotIn("/opt/cocalc/tools/current/bees", script)
            self.assertIn("/usr/local/libexec/cocalc-bees", script)
            self.assertIn("set_rustic_profile_parts()", script)
            self.assertIn(
                "/usr/local/libexec/cocalc-runtime-storage-path-helper",
                script,
            )
            self.assertIn(
                '["--glob", "!.snapshots", "--glob", "!.snapshots/**"]',
                bootstrap.RUNTIME_STORAGE_PATH_HELPER,
            )
            self.assertIn(
                'PRIVILEGED_RUSTIC_CACHE="/root/.cache/rustic"', script
            )
            self.assertIn(
                'PRIVILEGED_RUSTIC_CACHE_LOCK="/run/lock/cocalc-privileged-rustic-cache.lock"',
                script,
            )
            self.assertIn("maintain_privileged_rustic_cache()", script)
            self.assertIn("prepare_privileged_rustic_cache()", script)
            self.assertEqual(script.count("prepare_privileged_rustic_cache"), 5)
            self.assertIn("flock -n -x 7", script)
            self.assertIn("flock -s -w 120 7", script)
            self.assertIn("rm -rf --one-file-system", script)
            self.assertIn("PRIVILEGED_RUSTIC_CACHE_MIN_AGE_SECONDS", script)
            self.assertIn("parent_args=()", script)
            self.assertIn("--parent)", script)
            self.assertIn('"${parent_args[@]}"', script)
            self.assertIn("normalize-rootfs)", script)
            self.assertIn("BEES_ALREADY_RUNNING", script)
            self.assertIn("BEES_STARTING", script)
            self.assertIn("flock -n 9", script)
            self.assertIn("flock-missing", script)
            self.assertIn(
                'BEES_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-bees"', script
            )
            self.assertIn('BEES_CGROUP_MAX_WORKERS="4"', script)
            self.assertIn(
                'BEES_CGROUP_IO_READ_BPS="$((64 * 1024 * 1024))"', script
            )
            self.assertIn(
                'BEES_CGROUP_IO_WRITE_BPS="$((16 * 1024 * 1024))"', script
            )
            self.assertIn(
                '[ "$policy_profile" = "gcp-pd-balanced-btrfs-headroom" ]',
                script,
            )
            self.assertIn(
                'rows="$(project_io_limit_rows pool standard)"', script
            )
            self.assertIn(
                'apply_io_max "$pool" "pool" "$mode" standard "$rows"',
                script,
            )
            self.assertIn(
                'verify_io_max "$pool" "pool" standard "$rows"',
                script,
            )
            self.assertIn(
                'BEES_CGROUP_MEMORY_HIGH_MAX="$((4 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'BEES_CGROUP_MEMORY_MAX_MAX="$((8 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'BACKUP_BROWSER_POOL_MEMORY_HIGH="$((3 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'BACKUP_BROWSER_POOL_MEMORY_MAX="$((4 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                '"${BACKUP_BROWSER_CGROUP_DEFAULT}/cpu.max"',
                script,
            )
            self.assertIn(
                '"${BACKUP_BROWSER_CGROUP_DEFAULT}/memory.max"',
                script,
            )
            self.assertEqual(script.count("$BACKUP_BROWSER_POOL_CPU_MAX"), 1)
            self.assertEqual(script.count("$BACKUP_BROWSER_POOL_MEMORY_MAX"), 1)
            self.assertIn(
                '> "${parent}/cgroup.subtree_control"',
                script,
            )
            self.assertIn('> "${pool}/cpu.max"', script)
            self.assertIn('> "${pool}/cpu.weight"', script)
            self.assertIn('> "${pool}/io.weight"', script)
            self.assertIn('attach_pid_to_project_pool_storage "$$" "$pool"', script)
            self.assertIn("attach-pasta-cgroups)", script)
            self.assertIn("prepare-project-cgroup)", script)
            self.assertIn("enter-project-cgroup)", script)
            self.assertIn("supervise-project-job)", script)
            self.assertIn("reap-project-jobs)", script)
            self.assertIn("pid_in_managed_project_job", script)
            self.assertIn('cocalc-managed-project-job cleanup-locked "$1"', script)
            self.assertIn('cocalc-managed-project-job begin-stop-locked "$1"', script)
            self.assertIn('cocalc-managed-project-job activate "$project_id" "$init_pid"', script)
            self.assertIn('/usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8', script)
            self.assertIn("verify-project-pool)", script)
            self.assertIn("attach-project-cgroup)", script)
            self.assertIn("attach-prepared-project-runtime)", script)
            self.assertIn("finish-project-startup-cgroup)", script)
            finish_startup_body = script.split(
                "  attach-prepared-project-runtime)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertIn('> "$pool/cpu.weight"', finish_startup_body)
            self.assertIn("project-cgroup-cpu-weight-mismatch", finish_startup_body)
            self.assertIn(
                "[<init-pid> <conmon-pid> [<final-cpu-weight> [<final-io-weight>]]]",
                script,
            )
            self.assertIn('> "$pool/io.weight"', finish_startup_body)
            self.assertIn("project-cgroup-io-weight-mismatch", finish_startup_body)
            self.assertIn("project_pid_is_in_pool", finish_startup_body)
            self.assertIn(
                "Podman 4 may move conmon and init",
                finish_startup_body,
            )
            self.assertNotIn(
                'elif ! project_pid_is_in_pool "$project_id" "$init_pid"',
                finish_startup_body,
            )
            self.assertIn('require_runtime_owned_pid "$conmon_pid"', script)
            self.assertIn("is_trusted_conmon_executable()", script)
            self.assertIn(
                "/opt/cocalc/container-runtime/*/bin/conmon)",
                script,
            )
            self.assertIn(
                'is_trusted_conmon_executable "$conmon_exe"',
                script,
            )
            self.assertIn('runtime_uid="${SUDO_UID:-0}"', script)
            self.assertIn('[ "$owner_uid" = "$runtime_uid" ]', script)
            self.assertIn(
                'deny "project-conmon-executable-invalid"',
                script,
            )
            self.assertIn(
                'verify_project_pid_in_pool "$project_id" "$init_pid"',
                script,
            )
            self.assertIn(
                "Compatibility with project-host versions deployed before helper v18",
                script,
            )
            self.assertIn("verify-project-network-limits)", script)
            self.assertIn("verify-project-io-limits)", script)
            self.assertIn("verify-project-io-policy)", script)
            self.assertIn("project-io-status)", script)
            self.assertIn("configure_maintenance_cgroup", script)
            self.assertIn("configure_project_startup_cgroup", script)
            self.assertIn("prepare-project-startup-cgroup)", script)
            self.assertIn("prepare-project-startup-runtime-cgroup)", script)
            self.assertIn("attach-host-service-cgroup)", script)
            self.assertIn("verify-host-service-cgroup)", script)
            self.assertIn("reconcile-host-service-cgroup)", script)
            self.assertIn("attach-backup-browser-cgroup)", script)
            self.assertIn("remove-backup-browser-cgroup)", script)
            self.assertIn(
                'HOST_SERVICE_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-host-services"',
                script,
            )
            self.assertIn(
                'BACKUP_BROWSER_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-backup-browsers"',
                script,
            )
            self.assertIn(
                'BACKUP_BROWSER_CGROUP_MEMORY_HIGH="$((1280 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'BACKUP_BROWSER_CGROUP_MEMORY_MAX="$((2 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                '"$HOST_SERVICE_CGROUP_IO_WEIGHT" > "${HOST_SERVICE_CGROUP_DEFAULT}/io.weight"',
                script,
            )
            self.assertIn(
                'PROJECT_STARTUP_CREATE_CGROUP_DEFAULT="${PROJECT_STARTUP_CGROUP_DEFAULT}/create"',
                script,
            )
            self.assertIn('PROJECT_STARTUP_CGROUP_MEMORY_HIGH="max"', script)
            self.assertIn('PROJECT_STARTUP_CGROUP_MEMORY_MAX="max"', script)
            self.assertIn(
                'PROJECT_STARTUP_CREATE_CGROUP_MEMORY_HIGH="$((4 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'PROJECT_STARTUP_CREATE_CGROUP_MEMORY_MAX="$((8 * 1024 * 1024 * 1024))"',
                script,
            )
            startup_cgroup_body = script.split(
                "configure_project_startup_cgroup() {", 1
            )[1].split("\n}\n", 1)[0]
            self.assertIn(
                '"$PROJECT_STARTUP_CGROUP_MEMORY_HIGH" > "${PROJECT_STARTUP_CGROUP_DEFAULT}/memory.high"',
                startup_cgroup_body,
            )
            self.assertIn(
                '"$PROJECT_STARTUP_CREATE_CGROUP_MEMORY_HIGH" > "${PROJECT_STARTUP_CREATE_CGROUP_DEFAULT}/memory.high"',
                startup_cgroup_body,
            )
            self.assertIn("project-startup-runtime-cgroup-verification-failed", script)
            self.assertIn("move_project_startup_runtime_to_pool", script)
            self.assertIn("project_startup_runtime_active_count", script)
            self.assertIn("reserve_project_startup_io_capacity", script)
            self.assertIn("release_project_startup_io_capacity", script)
            self.assertIn("reconcile_project_pool_io_reservation", script)
            self.assertIn("apply_project_pool_io_snapshot", script)
            self.assertIn("verify_project_pool_io_snapshot", script)
            self.assertIn("set_project_pool_pressure_mode", script)
            self.assertIn("set-project-pool-pressure-mode)", script)
            self.assertIn(
                'PROJECT_IO_NORMAL_LIMITS_SNAPSHOT="/run/cocalc-project-pool-normal-io.max"',
                script,
            )
            self.assertIn(
                'PROJECT_IO_PRESSURE_MODE_STATE="/run/cocalc-project-pool-pressure-mode"',
                script,
            )
            reserve_startup_io_body = script.split(
                "reserve_project_startup_io_capacity() {", 1
            )[1].split("\n}\n", 1)[0]
            self.assertIn(
                'fields="$(project_io_policy_fields standard)"',
                reserve_startup_io_body,
            )
            self.assertIn(
                'if [ "$mode" != "enforce" ]; then',
                reserve_startup_io_body,
            )
            self.assertIn(
                'deny "project-io-normal-snapshot-empty"',
                reserve_startup_io_body,
            )
            self.assertLess(
                reserve_startup_io_body.index(
                    'if [ "$mode" != "enforce" ]; then'
                ),
                reserve_startup_io_body.index(
                    'deny "project-io-normal-snapshot-empty"'
                ),
            )
            reserve_startup_io_function = (
                "reserve_project_startup_io_capacity() {"
                + reserve_startup_io_body
                + "\n}\n"
            )
            pool_dir = Path(tmpdir) / "project-pool"
            pool_dir.mkdir()
            (pool_dir / "io.max").write_text("", encoding="utf-8")
            snapshot_path = Path(tmpdir) / "normal-io.max"
            released_path = Path(tmpdir) / "released"
            reservation_harness = f"""
set -euo pipefail
PROJECT_POOL_CGROUP_DEFAULT={json.dumps(str(pool_dir))}
PROJECT_IO_NORMAL_LIMITS_SNAPSHOT={json.dumps(str(snapshot_path))}
project_io_policy_fields() {{ printf '%s\\t\\n' "$POLICY_MODE"; }}
acquire_project_io_reservation_lock() {{ :; }}
release_project_io_reservation_lock() {{ : > {json.dumps(str(released_path))}; }}
project_io_pressure_protection_enabled() {{ return 1; }}
apply_project_pool_io_policy() {{ :; }}
deny() {{ printf 'SECURITY_DENY code=%s detail=%s\\n' "$1" "$2" >&2; exit 2; }}
{reserve_startup_io_function}
reserve_project_startup_io_capacity
"""
            disabled_result = subprocess.run(
                ["bash"],
                input=reservation_harness,
                text=True,
                capture_output=True,
                env={**os.environ, "POLICY_MODE": "disabled"},
            )
            self.assertEqual(
                disabled_result.returncode, 0, disabled_result.stderr
            )
            self.assertTrue(released_path.exists())
            self.assertFalse(snapshot_path.exists())
            released_path.unlink()
            enforced_result = subprocess.run(
                ["bash"],
                input=reservation_harness,
                text=True,
                capture_output=True,
                env={**os.environ, "POLICY_MODE": "enforce"},
            )
            self.assertEqual(enforced_result.returncode, 2)
            self.assertIn(
                "SECURITY_DENY code=project-io-normal-snapshot-empty",
                enforced_result.stderr,
            )
            self.assertIn(
                '"pressure_protection_enabled": pressure_protection_enabled == "true"',
                script,
            )
            self.assertIn('"pool_limit_scope": pool_scope', script)
            self.assertIn(
                '"startup_runtime_active_count": int(startup_runtime_active_count)',
                script,
            )
            prepare_runtime_body = script.split(
                "  prepare-project-startup-runtime-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertLess(
                prepare_runtime_body.index(
                    'verify_project_pid_in_startup_runtime "$project_id" "$launcher_pid"'
                ),
                prepare_runtime_body.index("reserve_project_startup_io_capacity"),
            )
            self.assertLess(
                prepare_runtime_body.index("reserve_project_startup_io_capacity"),
                prepare_runtime_body.rindex("release_project_lock"),
            )
            self.assertLess(
                finish_startup_body.index("move_project_startup_runtime_to_pool"),
                finish_startup_body.index("release_project_startup_io_capacity"),
            )
            self.assertIn("attach_maintenance_worker", script)
            self.assertIn("btrfs|btrfs-maintenance)", script)
            self.assertIn(
                "project-rustic-backup|project-rustic-backup-maintenance)",
                script,
            )
            self.assertIn(
                'MAINTENANCE_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-maintenance"',
                script,
            )
            self.assertIn(
                'apply_io_max "$MAINTENANCE_CGROUP_DEFAULT" "maintenance" "$mode"',
                script,
            )
            self.assertIn(
                'apply_io_max "$PROJECT_STARTUP_CGROUP_DEFAULT" "startup" "$mode"',
                script,
            )
            self.assertIn(
                'PROJECT_STARTUP_CGROUP_DEFAULT="/sys/fs/cgroup/cocalc-project-startup"',
                script,
            )
            self.assertIn("cocalc-project-network-startup", script)
            self.assertIn('counter accept comment "%s-established"', script)
            self.assertIn('counter drop comment "%s-deny"', script)
            self.assertLess(
                script.index('counter accept comment "%s-established"'),
                script.index('counter drop comment "%s-deny"'),
            )
            self.assertIn(
                '"maintenance_process_count": len(maintenance_processes.split())',
                script,
            )
            self.assertIn('result["capability"] = "validated"', script)
            self.assertIn(
                'PROJECT_IO_CAPACITY_DEFAULT="/etc/cocalc/project-io-capacity.json"',
                script,
            )
            self.assertIn(
                'PROJECT_IO_POLICY_HELPER="/usr/local/libexec/cocalc-project-io-policy"',
                script,
            )
            self.assertIn(
                "Disabling containment must not depend on storage discovery",
                script,
            )
            self.assertNotIn('if [ "$mode" = "observe" ]; then', script)
            self.assertIn('"policy_profile": policy["profile"]', policy_helper)
            self.assertIn(
                '"capacity_source": policy["capacity_source"]', policy_helper
            )
            self.assertIn('"pool_io_weight": io_weight.strip()', script)
            self.assertIn(
                "io_class _policy_version _policy_profile _capacity_source",
                script,
            )
            self.assertIn('*) io_class="standard" ;;', script)
            self.assertIn(
                '"$io_class" > "${PROJECT_IO_CLASS_STATE_DIR}/${project_id}"',
                script,
            )
            self.assertIn('io_class="${12:-standard}"', script)
            self.assertIn("reconcile-project-io-policy)", script)
            reconcile_source = inspect.getsource(
                bootstrap.reconcile_project_io_policy
            )
            self.assertIn(
                '"reconcile per-project I/O containment"', reconcile_source
            )
            self.assertIn("timeout=300", reconcile_source)
            self.assertIn("normalize_project_io_class_state", script)
            self.assertIn(
                'PROJECT_IO_CLASS_STATE_DIR="/var/lib/cocalc/project-io-classes"',
                script,
            )
            self.assertNotIn(
                'PROJECT_IO_CLASS_STATE_DIR="/run/cocalc-project-io-classes"',
                script,
            )
            self.assertIn("reconcile-project-network-limits)", script)
            self.assertIn('PROJECT_PASTA_NOFILE_LIMIT="4096"', script)
            self.assertIn('PROJECT_TCP_NEW_RATE="50"', script)
            self.assertIn('PROJECT_UDP_NEW_RATE="100"', script)
            self.assertIn('PROJECT_METADATA_IPV4="169.254.169.254"', script)
            self.assertIn('PROJECT_METADATA_IPV6="fd20:ce::254"', script)
            self.assertIn(
                'PROJECT_METADATA_TCP_PORTS="{ 80, 443 }"', script
            )
            self.assertIn('PROJECT_CONAT_ROUTER_PORT_DEFAULT="9102"', script)
            self.assertNotIn("__PROJECT_CONAT_ROUTER_PORT__", script)
            self.assertIn('PROJECT_SITE_CODEX_PROXY_PORT_DEFAULT="9302"', script)
            self.assertNotIn("__PROJECT_SITE_CODEX_PROXY_PORT__", script)
            self.assertNotIn("__PROJECT_HOST_ENV_FILE__", script)
            self.assertNotIn("__PROJECT_HOST_LOCAL_ENV_FILE__", script)
            self.assertIn(
                'PROJECT_PRIVATE_IPV4="{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 }"',
                script,
            )
            self.assertIn('PROJECT_PRIVATE_IPV6="fc00::/7"', script)
            self.assertIn("socket cgroupv2 level", script)
            self.assertIn("apply_pasta_resource_limits", script)
            self.assertIn("ensure_project_network_rule", script)
            self.assertIn("emit_project_metadata_rules", script)
            self.assertIn("emit_project_network_rules", script)
            self.assertIn("prepare-project-network-policy)", script)
            self.assertIn("set-project-network-policy)", script)
            self.assertIn("verify-project-network-policy)", script)
            prepare_network_policy_body = script.split(
                "  prepare-project-network-policy)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertIn(
                'set_project_network_policy "$1" "$2"',
                prepare_network_policy_body,
            )
            self.assertNotIn(
                "reconcile_project_network_limits",
                prepare_network_policy_body,
            )
            self.assertIn("set-current-exam-run)", script)
            self.assertIn("poweroff-exam-host)", script)
            emit_network_body = script.split(
                "emit_project_network_rules() {", 1
            )[1].split("\n}\n\napply_pasta_resource_limits()", 1)[0]
            self.assertIn('comment "%s-disabled-dns"', emit_network_body)
            self.assertIn('comment "%s-disabled-local"', emit_network_body)
            self.assertIn('comment "%s-disabled-reject"', emit_network_body)
            self.assertLess(
                emit_network_body.index('comment "%s-disabled-dns"'),
                emit_network_body.index('comment "%s-disabled-local"'),
            )
            emit_metadata_body = script.split(
                "emit_project_metadata_rules() {", 1
            )[1].split("\n}\n\nemit_project_network_rules()", 1)[0]
            self.assertIn('comment "%s-ipv4"', emit_metadata_body)
            self.assertIn('comment "%s-ipv6"', emit_metadata_body)
            self.assertEqual(emit_metadata_body.count("tcp dport %s"), 2)
            self.assertNotIn(
                'ip daddr %s counter drop', emit_metadata_body
            )
            self.assertNotIn(
                'ip6 daddr %s counter drop', emit_metadata_body
            )
            self.assertIn(
                'marker="cocalc-project-network-metadata"', emit_metadata_body
            )
            self.assertIn(
                'path="$(project_network_pool_cgroup_path)"', emit_metadata_body
            )
            # The shared egress block: new connections only, drop-only, and
            # after the metadata rules in the shared pool rules.
            self.assertIn(
                'marker="cocalc-project-network-egress"', emit_metadata_body
            )
            for comment in ("local-tcp", "local-udp", "private-ipv4", "private-ipv6"):
                self.assertIn(f'comment "%s-{comment}"', emit_metadata_body)
            self.assertEqual(emit_metadata_body.count("ct state new"), 4)
            self.assertNotIn("counter accept", emit_metadata_body)
            # The conat router and Codex proxy ports are exempt for TCP only;
            # UDP keeps only DNS.
            self.assertIn(
                "ct state new fib daddr type local meta l4proto tcp tcp dport != { %s } counter drop",
                emit_metadata_body,
            )
            self.assertIn('"$(project_egress_local_tcp_ports)"', emit_metadata_body)
            self.assertIn(
                "ct state new fib daddr type local meta l4proto udp udp dport != 53 counter drop",
                emit_metadata_body,
            )
            self.assertEqual(emit_metadata_body.count("th dport != 53"), 2)
            verify_network_body = script.split(
                "verify_project_network_limits() {", 1
            )[1].split("\n}\n\nrender_project_network_rules()", 1)[0]
            self.assertIn("metadata_ipv4_count", verify_network_body)
            self.assertIn("metadata_ipv6_count", verify_network_body)
            for name in ("local-tcp", "local-udp", "private-ipv4", "private-ipv6"):
                self.assertIn(
                    f'comment "cocalc-project-network-egress-{name}"',
                    verify_network_body,
                )
            self.assertIn(
                "project egress block rules are missing or duplicated",
                verify_network_body,
            )
            ensure_network_body = script.split(
                "ensure_project_network_rule() {", 1
            )[1].split("\n}\n\nemit_project_metadata_rules()", 1)[0]
            self.assertNotIn("project_network_rule_handles", ensure_network_body)
            self.assertIn(
                'if emit_project_network_rules "$project_id" | run_project_network_nft -f -; then',
                ensure_network_body,
            )
            self.assertIn("configure_project_network_table", ensure_network_body)
            self.assertNotIn("flush chain inet", script)
            render_network_body = script.split(
                "render_project_network_rules() {", 1
            )[1].split("\n}\n\napply_project_network_process_limits()", 1)[0]
            self.assertLess(
                render_network_body.index("emit_project_metadata_rules"),
                render_network_body.index(
                    'for cgroup in "${PROJECT_POOL_CGROUP_DEFAULT}"/project-*'
                ),
            )
            self.assertLess(
                render_network_body.index("emit_project_metadata_rules"),
                render_network_body.index("delete rule inet"),
            )
            self.assertIn('local snapshot="$1"', render_network_body)
            self.assertIn(
                "printf '%s\\n' \"$rules\" | run_project_network_nft -f -",
                script,
            )
            self.assertIn('PROJECT_CGROUP_LOCK_WAIT_SECONDS="5"', script)
            self.assertIn(
                'PROJECT_STARTUP_CGROUP_LOCK_WAIT_SECONDS="120"', script
            )
            self.assertIn(
                'PROJECT_STORAGE_CGROUP_LOCK_WAIT_SECONDS="120"', script
            )
            self.assertIn("acquire_project_cgroup_shared_lock", script)
            prepare_startup_body = script.split(
                "  prepare-project-startup-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertIn(
                "    acquire_project_startup_cgroup_shared_lock\n",
                prepare_startup_body,
            )
            self.assertNotIn(
                "    acquire_project_cgroup_shared_lock\n", prepare_startup_body
            )
            self.assertIn("project_pool_hierarchy_ready", script)
            self.assertIn('PROJECT_NETWORK_RECONCILE_ATTEMPTS="3"', script)
            self.assertIn(
                'PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS="20"', script
            )
            self.assertIn(
                'PROJECT_NETWORK_BOOT_RECONCILE_DELAY_SECONDS="2"', script
            )
            self.assertIn('PROJECT_NETWORK_NFT_TIMEOUT_SECONDS="30"', script)
            self.assertIn("project-cgroup-lock-timeout", script)
            self.assertIn("attach_storage_worker_to_project", script)
            storage_attach_body = script.split(
                "attach_storage_worker_to_project() {", 1
            )[1].split("\n}\n", 1)[0]
            self.assertIn(
                "acquire_project_storage_cgroup_shared_lock",
                storage_attach_body,
            )
            self.assertIn(
                'if project_pool_hierarchy_ready && project_pool_memory_max_finite && [ -d "$target" ]; then',
                storage_attach_body,
            )
            self.assertLess(
                storage_attach_body.index(
                    "acquire_project_storage_cgroup_shared_lock"
                ),
                storage_attach_body.index("acquire_project_storage_cgroup_lock"),
            )
            self.assertLess(
                storage_attach_body.index("release_project_lock"),
                storage_attach_body.index("acquire_project_storage_cgroup_lock"),
            )
            self.assertIn(
                "if ! project_pool_hierarchy_ready; then",
                storage_attach_body,
            )
            storage_attach_function = (
                "attach_storage_worker_to_project() {"
                + storage_attach_body
                + "\n}\n"
            )
            cgroup_dir = Path(tmpdir) / "storage-project-cgroup"
            cgroup_dir.mkdir()
            marker_dir = Path(tmpdir) / "storage-attach-markers"
            marker_dir.mkdir()
            lock_path = Path(tmpdir) / "project-cgroups.lock"
            concurrency_harness = f"""
set -euo pipefail
LOCK_PATH={json.dumps(str(lock_path))}
CGROUP_DIR={json.dumps(str(cgroup_dir))}
MARKER_DIR={json.dumps(str(marker_dir))}
PROJECT_IO_CLASS_STATE_DIR={json.dumps(str(Path(tmpdir) / "io-class"))}
project_id_from_delete_root() {{ printf '%s\n' test-project; }}
project_cgroup() {{ printf '%s\n' "$CGROUP_DIR"; }}
project_pool_hierarchy_ready() {{ return 0; }}
project_pool_memory_max_finite() {{ return 0; }}
require_finite_project_pool_memory_max() {{ return 99; }}
configure_project_pool_hierarchy() {{ return 99; }}
configure_project_cgroup() {{ return 99; }}
acquire_project_cgroup_lock() {{
  exec 9>"$LOCK_PATH"
  flock -x -w 2 9
}}
acquire_project_storage_cgroup_shared_lock() {{
  exec 9>"$LOCK_PATH"
  flock -s -w 2 9
}}
acquire_project_storage_cgroup_lock() {{
  exec 9>"$LOCK_PATH"
  flock -x -w 2 9
}}
release_project_lock() {{ flock -u 9; exec 9>&-; }}
verify_project_pid_in_pool() {{
  : > "$MARKER_DIR/$$"
  for _attempt in $(seq 1 100); do
    [ "$(find "$MARKER_DIR" -type f | wc -l)" -ge 2 ] && return 0
    sleep 0.02
  done
  return 1
}}
deny() {{ printf 'SECURITY_DENY code=%s detail=%s\n' "$1" "$2" >&2; exit 2; }}
{storage_attach_function}
attach_storage_worker_to_project /mnt/cocalc/project-test
"""
            workers = [
                subprocess.Popen(
                    ["bash", "-c", concurrency_harness],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                for _ in range(2)
            ]
            worker_results = [worker.communicate(timeout=5) for worker in workers]
            for worker, (_stdout, stderr) in zip(workers, worker_results):
                self.assertEqual(worker.returncode, 0, stderr)
            self.assertIn('"$$" > "$target/cgroup.procs"', script)
            self.assertIn("PROJECT_STORAGE_WORKER_MEMORY_MAX", script)
            self.assertNotIn("project-network-lock-timeout", script)
            self.assertNotIn("acquire_project_network_lock", script)
            self.assertIn("--kill-after=2s", script)
            attach_body = script.split(
                "  attach-project-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertNotIn(
                'ensure_project_network_rule "$project_id"',
                attach_body,
            )
            self.assertLess(
                attach_body.index("release_project_lock"),
                attach_body.index("find_project_conmon_pids"),
            )
            reconcile_body = script.split(
                "reconcile_project_network_limits() {", 1
            )[1].split("\n}\n", 1)[0]
            self.assertNotIn(
                'ensure_project_network_rule "$project_id"',
                reconcile_body,
            )
            self.assertLess(
                reconcile_body.index(
                    'for attempt in $(seq 1 "$PROJECT_NETWORK_BOOT_RECONCILE_ATTEMPTS")'
                ),
                reconcile_body.index("configure_project_pool_hierarchy"),
            )
            self.assertIn(
                'sleep "$PROJECT_NETWORK_BOOT_RECONCILE_DELAY_SECONDS"',
                reconcile_body,
            )
            self.assertLess(
                reconcile_body.index("configure_project_pool_hierarchy"),
                reconcile_body.index("configure_project_network_table"),
            )
            self.assertLess(
                reconcile_body.index(
                    'snapshot="$(run_project_network_nft -a list chain'
                ),
                reconcile_body.index(
                    'rules="$(render_project_network_rules "$snapshot")"'
                ),
            )
            self.assertLess(
                reconcile_body.index("run_project_network_nft -f -"),
                reconcile_body.index("apply_project_network_process_limits"),
            )
            prepare_body = script.split(
                "  prepare-project-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertIn('ensure_project_network_rule "$project_id"', prepare_body)
            self.assertNotIn("acquire_project_network_lock", prepare_body)
            startup_prepare_body = script.split(
                "  prepare-project-startup-runtime-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertIn(
                "configure_project_startup_runtime_leaf",
                startup_prepare_body,
            )
            startup_leaf_body = script.split(
                "configure_project_startup_runtime_leaf() {", 1
            )[1].split("\n}\n", 1)[0]
            self.assertIn(
                'apply_io_max "$cgroup" "startup" "$mode" "$io_class"',
                startup_leaf_body,
            )
            self.assertIn(
                'verify_io_max "$cgroup" "startup" "$io_class"',
                startup_leaf_body,
            )
            self.assertIn(
                'ensure_project_network_rule "$project_id"',
                startup_prepare_body,
            )
            cleanup_body = script.split(
                "  cleanup-project-cgroup)", 1
            )[1].split("\n    ;;", 1)[0]
            self.assertNotIn("remove_project_network_rule", cleanup_body)
            self.assertIn("project_cgroup_has_processes", script)
            self.assertNotIn('[ -s "$cgroup/cgroup.procs" ]', script)
            self.assertIn(
                'pool="$(project_cgroup "$project_id")"', script
            )
            self.assertIn("configure_project_pool_hierarchy", script)
            self.assertIn('> "$cgroup/memory.max"', script)
            self.assertIn("configure_default_project_pool_memory_limit()", script)
            require_pool_memory_body = script.split(
                "require_finite_project_pool_memory_max() {", 1
            )[1].split("\n}", 1)[0]
            self.assertIn(
                "configure_default_project_pool_memory_limit",
                require_pool_memory_body,
            )
            self.assertIn(
                "PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB="
                f'"{bootstrap.DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MIN_MB}"',
                script,
            )
            self.assertIn(
                "PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB="
                f'"{bootstrap.DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MAX_MB}"',
                script,
            )
            reconcile_pool_memory_body = script.split(
                "  reconcile-project-pool-memory)", 1
            )[1].split("    ;;", 1)[0]
            self.assertIn(
                "configure_project_pool_hierarchy", reconcile_pool_memory_body
            )
            self.assertIn(
                "require_finite_project_pool_memory_max",
                reconcile_pool_memory_body,
            )
            self.assertIn("effective_project_memory_max()", script)
            self.assertIn(
                'PROJECT_LEAF_POOL_HEADROOM_BYTES="$((2 * 1024 * 1024 * 1024))"',
                script,
            )
            self.assertIn(
                'memory_max="$(effective_project_memory_max "$memory_max")"',
                script,
            )
            self.assertIn("project-pool-memory-headroom-insufficient", script)
            self.assertIn(
                "printf '0\n' > \"$cgroup/memory.oom.group\"", script
            )
            self.assertNotIn(
                "printf '1\n' > \"$cgroup/memory.oom.group\"", script
            )
            self.assertIn('(parent / "cgroup.kill").write_text', bootstrap.MANAGED_PROJECT_JOB_HELPER)
            self.assertIn('raise RuntimeError("project job cleanup not confirmed")', bootstrap.MANAGED_PROJECT_JOB_HELPER)
            self.assertIn("cocalc-project-cgroups.lock", script)
            self.assertIn('PROJECT_FREE_PROCESS_OOM_SCORE_ADJ="800"', script)
            self.assertIn('PROJECT_PAID_PROCESS_OOM_SCORE_ADJ="300"', script)
            self.assertIn("/usr/bin/ionice -c3 /usr/bin/nice -n 19", script)
            self.assertIn("find_bees_pid()", script)
            self.assertIn("apply_bees_runtime_policy()", script)
            self.assertIn("configure_bees_cgroup()", script)
            self.assertIn('pool="$(bees_cgroup)"', script)
            self.assertIn('configure_bees_cgroup "$pool" "$mountpoint"', script)
            self.assertIn('> "${pool}/memory.high"', script)
            self.assertIn('> "${pool}/memory.max"', script)
            self.assertIn('> "${pool}/pids.max"', script)
            self.assertIn('> "${pool}/io.max"', script)
            self.assertIn("emit_bees_status()", script)
            self.assertIn("bees-status)", script)
            self.assertIn("reconcile-bees)", script)
            # The project-host BEES gate: freeze, thaw with one CPU, or stop
            # (kill the cgroup's tasks, then leave it thawed).
            gate = script[script.index("  bees-gate)") : script.index("  bees)")]
            self.assertIn('deny "bees-gate-action-not-allowed"', gate)
            self.assertIn("printf '1\n' > \"${pool}/cgroup.freeze\"", gate)
            # Freeze works before BEES ever ran: it creates the empty cgroup
            # first, and fails rather than succeeding without freezing.
            freeze = gate[gate.index("      freeze)") : gate.index("      thaw)")]
            self.assertLess(
                freeze.index('mkdir -p "$pool"'),
                freeze.index("printf '1\n' > \"${pool}/cgroup.freeze\""),
            )
            self.assertIn("BEES_GATE_FREEZE_FAILED reason=no-cgroup-freeze", freeze)
            # BEES starts in a cgroup the gate may hold frozen: the startup
            # handshake comes before the wrapper joins it.
            start = script[script.index("  bees)") :]
            self.assertLess(
                start.index('echo "BEES_STARTING'),
                start.index('attach_pid_to_project_pool_storage "$$" "$pool"'),
            )
            self.assertIn(
                'printf \'%s %s\n\' "$BEES_CGROUP_CPU_PERIOD" "$BEES_CGROUP_CPU_PERIOD" > "${pool}/cpu.max"',
                gate,
            )
            # Stop thaws only a cgroup proven empty, and needs cgroup.kill.
            stop = gate[gate.index("      stop)") :]
            self.assertIn("BEES_GATE_STOP_FAILED reason=no-cgroup-kill", stop)
            self.assertIn("BEES_GATE_STOP_FAILED reason=still-populated", stop)
            self.assertLess(
                stop.index('> "${pool}/cgroup.kill"'),
                stop.index("^populated 0"),
            )
            self.assertLess(
                stop.index("reason=still-populated"),
                stop.index("printf '0\n' > \"${pool}/cgroup.freeze\""),
            )
            self.assertNotIn("\x00", script)
            self.assertIn("tr '\\0' '\\n'", script)
            self.assertIn('/usr/bin/renice -n 19 -p "$tid"', script)
            self.assertIn('/usr/bin/ionice -c3 -p "$tid"', script)
            bees_branch = script.index("  bees)")
            existing_check = script.index(
                'existing_pid="$(find_bees_pid "$mountpoint")"', bees_branch
            )
            lock_check = script.index('lock_path="$beeshome/cocalc-bees.lock"')
            self.assertLess(existing_check, lock_check)
            self.assertIn('cat "$proc/comm"', script)
            self.assertIn("sandbox-rm)", script)
            self.assertIn("sandbox-rmdir)", script)
            self.assertIn("allow_privileged_delete_root", script)
            self.assertIn("cocalc-runtime-storage-path-helper", script)
            self.assertNotIn(
                "/opt/cocalc/project-host/bin/project-host privileged-rm-helper",
                script,
            )
            self.assertIn("lexical_absolute_path_is_safe", script)
            self.assertIn('deny "relative-path-not-allowed"', script)
            self.assertIn('path_helper chmod --root "$ALLOWED_PATH_ROOT"', script)
            self.assertIn("mv-cross-root-not-allowed", script)
            self.assertIn("rm-root-not-allowed", script)
            self.assertNotIn('exec /bin/chmod "$@"', script)
            self.assertNotIn('exec /bin/chown "$@"', script)
            self.assertNotIn('exec /bin/rm "$@"', script)
            self.assertIn("grow-shared-scratch)", script)
            self.assertIn("/mnt/cocalc-scratch", script)
            self.assertIn("/var/lib/cocalc/star/project-host/0/cache", script)
            self.assertIn(
                "/var/lib/cocalc/star/project-host/0/cache/project-roots/*",
                script,
            )
            self.assertIn('echo 1 > "$scratch_rescan"', script)
            self.assertIn('growpart "$scratch_parent" "$scratch_part_num"', script)
            self.assertIn('partprobe "$scratch_parent"', script)
            self.assertIn('resize2fs "$scratch_source"', script)
            self.assertIn('scratch_target_gib="${1:-}"', script)
            self.assertIn('blockdev --getsize64 "$scratch_parent"', script)
            self.assertIn("shared-scratch-grow-incomplete", script)
            self.assertIn('unshare cat "/proc/self/${3}_map"', script)
            self.assertIn("run_rootfs_podman_as_user()", script)
            self.assertIn('CONTAINER_RUNTIME_REQUIRED="1"', script)
            self.assertIn(
                'podman_bin="${CONTAINER_RUNTIME_CURRENT}/bin/podman"',
                script,
            )
            self.assertIn(
                '"CONTAINERS_CONF_OVERRIDE=${CONTAINER_RUNTIME_CURRENT}/etc/containers/containers.conf"',
                script,
            )
            self.assertIn('podman_prefix=(/usr/bin/aa-exec -p podman --)', script)
            self.assertNotIn(
                'bash -lc "cd ~ && /usr/bin/podman unshare', script
            )
            self.assertNotIn("/usr/bin/podman run --rm", script)
            # Finding 093: the image is changed by the path helper through
            # pinned fds; the wrapper keeps only the Podman steps.
            self.assertIn("  _normalize-rootfs-idmap)", script)
            self.assertIn("  _normalize-rootfs-setid)", script)
            self.assertNotIn("_normalize-rootfs-anchored", script)
            for host_path_op in ('"$rootfs/', "chown -R", "reverse_keep_id", "ln -snf"):
                self.assertNotIn(host_path_op, script)
            self.assertIn('find "$dir" -xdev -type f', script)
            self.assertIn("COCALC_RUNTIME_UID", script)
            self.assertIn("--userns=keep-id:uid=2001,gid=2001", script)
            self.assertIn("startup bootstrap requires sudo and CA certificates", bootstrap.RUNTIME_STORAGE_PATH_HELPER)
            helper = captured[
                "/usr/local/libexec/cocalc-runtime-storage-path-helper"
            ]
            helper_namespace = {"__name__": "bootstrap_path_helper_test"}
            exec(helper, helper_namespace)
            safe_root = Path(tmpdir) / "safe-root"
            outside = Path(tmpdir) / "outside"
            safe_root.mkdir()
            outside.mkdir()
            (outside / "secret").write_text("unchanged", encoding="utf-8")
            (safe_root / "escape").symlink_to(outside, target_is_directory=True)
            run_helper = helper_namespace["run"]
            allowed_roots = {str(safe_root)}
            run_helper(
                [
                    "mkdir",
                    "--root",
                    str(safe_root),
                    "--path",
                    "a/b",
                    "--recursive",
                    "--mode",
                    "0750",
                ],
                allowed_roots,
            )
            (safe_root / "a" / "b" / "data").write_text(
                "abcdef", encoding="utf-8"
            )
            run_helper(
                [
                    "truncate",
                    "--root",
                    str(safe_root),
                    "--path",
                    "a/b/data",
                    "--length",
                    "2",
                ],
                allowed_roots,
            )
            self.assertEqual(
                (safe_root / "a" / "b" / "data").read_text(encoding="utf-8"),
                "ab",
            )
            with self.assertRaises(OSError):
                run_helper(
                    [
                        "chmod",
                        "--root",
                        str(safe_root),
                        "--path",
                        "escape/secret",
                        "--mode",
                        "0600",
                    ],
                    allowed_roots,
                )
            self.assertEqual(
                (outside / "secret").read_text(encoding="utf-8"), "unchanged"
            )
            wrapper_path = Path(tmpdir) / "cocalc-runtime-storage"
            wrapper_path.write_text(script, encoding="utf-8")
            subprocess.run(["bash", "-n", str(wrapper_path)], check=True)
            telemetry_python = script.split("emit_bees_status() {", 1)[1]
            telemetry_python = telemetry_python.split("<<'PY'\n", 1)[1]
            telemetry_python = telemetry_python.split("\nPY\n", 1)[0]
            compile(telemetry_python, "bees-status", "exec")

    def test_reconcile_bees_runtime_policy_uses_storage_wrapper(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            recorded = []
            original_run_best_effort = bootstrap.run_best_effort
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.reconcile_bees_runtime_policy(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort

            self.assertEqual(
                recorded,
                [
                    (
                        [
                            "/usr/local/sbin/cocalc-runtime-storage",
                            "reconcile-bees",
                            "/mnt/cocalc",
                        ],
                        "reconcile BEES runtime policy",
                    )
                ],
            )

    def test_btrfs_grow_helper_refreshes_block_device_before_online_resize(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            captured: dict[str, str] = {}

            original_write_text = bootstrap.Path.write_text
            original_chmod = bootstrap.Path.chmod

            def capture_write(self, data, encoding="utf-8"):
                captured[str(self)] = data
                return len(data)

            try:
                bootstrap.Path.write_text = capture_write
                bootstrap.Path.chmod = lambda *_args, **_kwargs: None
                bootstrap.install_btrfs_helper(cfg)
            finally:
                bootstrap.Path.write_text = original_write_text
                bootstrap.Path.chmod = original_chmod

            script = captured["/usr/local/sbin/cocalc-grow-btrfs"]
            self.assertIn('refresh_block_device "$MOUNT_SOURCE"', script)
            self.assertIn('echo 1 > "$rescan_path"', script)
            self.assertIn('growpart "$parent" "$part_num"', script)
            self.assertIn('partprobe "$parent"', script)
            wrapper_path = Path(tmpdir) / "cocalc-grow-btrfs"
            wrapper_path.write_text(script, encoding="utf-8")
            subprocess.run(["bash", "-n", str(wrapper_path)], check=True)

    def test_write_helpers_chowns_only_targeted_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            recorded = []

            original_run_best_effort = bootstrap.run_best_effort
            original_runtime_root = bootstrap.project_host_runtime_root
            original_rootctl_path = bootstrap.project_host_rootctl_path
            original_geteuid = bootstrap.os.geteuid
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.project_host_runtime_root = lambda _cfg: Path(tmpdir) / "runtime-root"
                bootstrap.project_host_rootctl_path = (
                    lambda _cfg=None: Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl"
                )
                bootstrap.os.geteuid = lambda: 0
                # euid is faked as root; the test user owns the dirs
                with mock.patch.object(bootstrap, "require_dir_owner", lambda *_a: None):
                    bootstrap.write_helpers(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.project_host_runtime_root = original_runtime_root
                bootstrap.project_host_rootctl_path = original_rootctl_path
                bootstrap.os.geteuid = original_geteuid

            for args, _desc in recorded:
                self.assertNotIn("-R", args)
            runtime_bin = Path(tmpdir) / "runtime-root" / "bin"
            rootctl = Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl"
            core_handler = rootctl.with_name("cocalc-project-host-core-handler")
            # Runtime files are owned through their descriptors, never by a
            # chown of their paths.
            for args, _desc in recorded:
                self.assertFalse(any(str(runtime_bin) in str(arg) for arg in args), args)
            for name in bootstrap_runtime_helper_names():
                info = (runtime_bin / name).lstat()
                self.assertTrue(stat.S_ISREG(info.st_mode), name)
                self.assertEqual(stat.S_IMODE(info.st_mode), 0o755, name)
            self.assertTrue(rootctl.exists())
            self.assertTrue(core_handler.exists())
            ctl_text = (runtime_bin / "ctl").read_text(encoding="utf-8")
            rootctl_text = rootctl.read_text(encoding="utf-8")
            self.assertIn(str(rootctl), ctl_text)
            self.assertIn("start|ensure|restart|stop)", ctl_text)
            self.assertIn(
                'DAEMON_CONTROL_LOCK="/run/cocalc/project-host-daemon-control.lock"',
                rootctl_text,
            )
            self.assertIn(
                f'BOOTSTRAP_LIFECYCLE_LOCK="{bootstrap.bootstrap_lock_path(cfg)}"',
                rootctl_text,
            )
            self.assertIn(
                'flock -x -w "${DAEMON_CONTROL_LOCK_WAIT_SECONDS}" 8',
                rootctl_text,
            )
            self.assertIn("acquire_bootstrap_lifecycle_lock()", rootctl_text)
            self.assertIn(
                'flock -x -w "${BOOTSTRAP_LIFECYCLE_LOCK_WAIT_SECONDS}" 7',
                rootctl_text,
            )
            self.assertIn(
                'if [ "${cmd}" = "prepare-podman-boot" ]; then',
                rootctl_text,
            )
            self.assertIn(
                "start|ensure|restart|stop|protect|prepare-podman-boot)",
                rootctl_text,
            )
            self.assertIn("prepare_podman_boot()", rootctl_text)
            self.assertIn(
                "project runtime processes are active; refusing Podman boot preparation",
                rootctl_text,
            )
            self.assertIn(
                "project runtime process observed during boot preparation; waiting for transient startup work",
                rootctl_text,
            )
            self.assertIn(
                "Podman boot preparation failed; refusing to start project-host",
                rootctl_text,
            )
            self.assertIn(
                "require_podman_boot_preparation_not_failed",
                rootctl_text,
            )
            # storage.conf is written by the runtime user; the runroot is an
            # argument of that script
            self.assertIn('runroot = "$2"', rootctl_text)
            self.assertIn(
                '"${config_dir}" "${desired_runroot}" "${graphroot}"',
                rootctl_text,
            )
            self.assertIn(
                "migrate_podman_database_runroot()",
                rootctl_text,
            )
            self.assertIn(
                '"UPDATE DBConfig SET RunRoot = ? WHERE ID = 1 AND RunRoot = ?"',
                rootctl_text,
            )
            self.assertIn(
                'if [ "${reported_runroot}" != "${desired_runroot}" ]',
                rootctl_text,
            )
            self.assertIn(
                'run_podman_as_runtime 120s "${runtime_dir}" "${cgroup_manager}" system migrate',
                rootctl_text,
            )
            self.assertIn(
                "info --format '{{.Store.RunRoot}}'",
                rootctl_text,
            )
            self.assertIn("prepare-podman-boot)", rootctl_text)
            self.assertIn(
                'COCALC_PROJECT_HOST_OOM_SCORE_ADJ:--900',
                rootctl_text,
            )
            self.assertIn(
                f'PROJECT_POOL_CGROUP_DEFAULT="{bootstrap.DEFAULT_PROJECT_POOL_CGROUP}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_MEMORY_RESERVE_MB_DEFAULT="{bootstrap.DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MIN_MB="{bootstrap.DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MIN_MB}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_MEMORY_RESERVE_DYNAMIC_MAX_MB="{bootstrap.DYNAMIC_PROJECT_POOL_MEMORY_RESERVE_MAX_MB}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'HELPER_SCHEMA_VERSION="{bootstrap.HELPER_SCHEMA_VERSION}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_CPU_RESERVE_CORES_DEFAULT="{bootstrap.DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_CPU_RESERVE_DYNAMIC_MIN_CORES="{bootstrap.DYNAMIC_PROJECT_POOL_CPU_RESERVE_MIN_CORES}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_CPU_RESERVE_DYNAMIC_MAX_CORES="{bootstrap.DYNAMIC_PROJECT_POOL_CPU_RESERVE_MAX_CORES}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR="{bootstrap.DYNAMIC_PROJECT_POOL_CPU_RESERVE_DIVISOR}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'reserve_cores="$((cpu_count / PROJECT_POOL_CPU_RESERVE_DYNAMIC_DIVISOR))"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                f'MIN_PROJECT_POOL_CPU_CORES="{bootstrap.MIN_PROJECT_POOL_CPU_CORES}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn("project_pool_cpu_max_value()", rootctl.read_text(encoding="utf-8"))
            self.assertIn('> "${pool}/cpu.max"', rootctl.read_text(encoding="utf-8"))
            self.assertIn(
                "for controller in cpu memory pids io",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "repair_runtime_environment()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'children_file="/proc/${pid}/task/${pid}/children"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "ps -eo pid=,ppid=",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "default_podman_runtime_dir()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'ensure_owned_runtime_dir "${run_dir}/containers"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "ensure_podman_runroot()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "install -d -o root -g root -m 0711",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'runroot="/run/cocalc/containers/rootless/${RUNTIME_USER}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "  ensure_podman_runroot\n",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'systemctl start "${service}"',
                rootctl.read_text(encoding="utf-8"),
            )
            # runtime dirs are owned through descriptors, not install -d
            self.assertIn(
                'python3 -I - "$1" "$(runtime_uid)" "$(runtime_gid)" <<\'PY\'',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "preflight_podman_runtime()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "cleanup_podman_runtime_state()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "project_host_app_running()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "project-host app is running; refusing to clean Podman runtime state",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "doctor()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "project-host app",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "project-host host-agent",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "cannot re-exec process to join the existing user namespace",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "run_podman_as_runtime()", rootctl.read_text(encoding="utf-8")
            )
            self.assertIn(
                'CONTAINERS_CONF_OVERRIDE="${container_runtime}/etc/containers/containers.conf"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'podman_bin="${container_runtime}/bin/podman"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "podman_prefix=(aa-exec -p podman --)",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "capture-forensics)",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "apply-sysctls)",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "net.ipv4.ip_local_port_range = 10000 65535",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "net.ipv4.ip_local_reserved_ports = 30000-59999",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "reconcile_app_core_dumps",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'rm -f "${LEGACY_CORE_SUDOERS_CONFIG_PATH}"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "kernel.core_pipe_limit = 4",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "fs.inotify.max_user_instances = 8192",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "/etc/sysctl.d/60-cocalc-project-host-inotify.conf",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "allow_forensics_capture_dir",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'FORENSICS_ROOT="/var/lib/cocalc-project-host-forensics"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "require_forensics_pid",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "deny() {",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'MAX_FORENSICS_DURATION_SECONDS="30"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "intrusion",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'printf \'CAPTURE_DIR=%s\\n\'',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "<capture-dir>",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "{{.State.Pid}} {{.State.ConmonPid}}",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                "enable_project_pool_controllers()",
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'legacy="${pool}/legacy"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertIn(
                'PROJECT_OOM_ADJ="500"',
                rootctl.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "/usr/local/sbin/cocalc-runtime-storage attach-pasta-cgroups",
                rootctl.read_text(encoding="utf-8"),
            )
            subprocess.run(["bash", "-n", str(rootctl)], check=True)
            core_handler_text = core_handler.read_text(encoding="utf-8")
            self.assertNotIn("\0", core_handler_text)
            self.assertIn(
                'pid_file="/mnt/cocalc/data/project-host-app.pid"',
                core_handler_text,
            )
            self.assertIn(
                'parent_pid="$(sed -n',
                core_handler_text,
            )
            self.assertIn("count=1024 conv=sparse", core_handler_text)
            self.assertIn('"${kept}" -gt 3', core_handler_text)
            subprocess.run(["bash", "-n", str(core_handler)], check=True)

    def test_helper_schema_installed_reads_rootctl_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            rootctl = Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl"
            rootctl.parent.mkdir(parents=True)
            rootctl.write_text(
                f'#!/usr/bin/env bash\nHELPER_SCHEMA_VERSION="{bootstrap.HELPER_SCHEMA_VERSION}"\n',
                encoding="utf-8",
            )

            original_rootctl_path = bootstrap.project_host_rootctl_path
            try:
                bootstrap.project_host_rootctl_path = lambda _cfg=None: rootctl
                self.assertEqual(
                    bootstrap.helper_schema_installed(cfg),
                    bootstrap.HELPER_SCHEMA_VERSION,
                )
                rootctl.write_text("#!/usr/bin/env bash\n", encoding="utf-8")
                self.assertIsNone(bootstrap.helper_schema_installed(cfg))
            finally:
                bootstrap.project_host_rootctl_path = original_rootctl_path

    def test_write_env_sets_project_pool_defaults_without_overriding_existing_values(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                env_lines=["COCALC_PROJECT_POOL_MEMORY_RESERVE_MB=4096"],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)

            original_getpwnam = bootstrap.pwd.getpwnam
            original_run_best_effort = bootstrap.run_best_effort
            original_mkdir = bootstrap.Path.mkdir
            try:
                bootstrap.pwd.getpwnam = lambda _user: type(
                    "Pwd", (), {"pw_uid": 1002}
                )()
                bootstrap.run_best_effort = lambda *_args, **_kwargs: None
                bootstrap.Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                bootstrap.write_env(cfg, 10)
            finally:
                bootstrap.pwd.getpwnam = original_getpwnam
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.Path.mkdir = original_mkdir

            text = env_path.read_text(encoding="utf-8")
            self.assertIn(
                f"COCALC_PROJECT_POOL_CGROUP={bootstrap.DEFAULT_PROJECT_POOL_CGROUP}",
                text,
            )
            self.assertIn("COCALC_PROJECT_POOL_MEMORY_RESERVE_MB=4096", text)
            self.assertIn(
                f"COCALC_PROJECT_POOL_CPU_RESERVE_CORES={bootstrap.DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES}",
                text,
            )
            self.assertIn("COCALC_PROJECT_QUOTA_LEDGER_MODE=enforce", text)
            self.assertIn("COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS=1", text)
            self.assertIn(
                "COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC=5", text
            )
            local_env_text = env_path.with_name("project-host.local.env").read_text(
                encoding="utf-8"
            )
            self.assertIn("# Local project-host overrides.", local_env_text)
            self.assertIn(
                "COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS=1", local_env_text
            )

    def test_write_env_migrates_legacy_project_pool_reserve_to_auto(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), ssh_user="")
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text(
                f"COCALC_PROJECT_POOL_MEMORY_RESERVE_MB={bootstrap.LEGACY_PROJECT_POOL_MEMORY_RESERVE_MB}\n",
                encoding="utf-8",
            )

            bootstrap.write_env(cfg, 10)

            self.assertIn(
                f"COCALC_PROJECT_POOL_MEMORY_RESERVE_MB={bootstrap.DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB}",
                env_path.read_text(encoding="utf-8"),
            )

    def test_write_env_preserves_explicit_quota_ledger_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                ssh_user="",
                env_lines=["COCALC_PROJECT_QUOTA_LEDGER_MODE=observe"],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)

            bootstrap.write_env(cfg, 10)

            self.assertIn(
                "COCALC_PROJECT_QUOTA_LEDGER_MODE=observe",
                env_path.read_text(encoding="utf-8"),
            )

    def test_write_env_migrates_legacy_project_pool_reserve_from_env_lines_to_auto(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                ssh_user="",
                env_lines=[
                    f"COCALC_PROJECT_POOL_MEMORY_RESERVE_MB={bootstrap.LEGACY_PROJECT_POOL_MEMORY_RESERVE_MB}"
                ],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)

            bootstrap.write_env(cfg, 10)

            self.assertIn(
                f"COCALC_PROJECT_POOL_MEMORY_RESERVE_MB={bootstrap.DEFAULT_PROJECT_POOL_MEMORY_RESERVE_MB}",
                env_path.read_text(encoding="utf-8"),
            )

    def test_write_env_creates_prev_backup_before_replacing_managed_env(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                ssh_user="",
                env_lines=["MASTER_CONAT_SERVER=http://alpha.example.invalid:9102"],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text(
                "MASTER_CONAT_SERVER=http://old.example.invalid:9102\n",
                encoding="utf-8",
            )

            bootstrap.write_env(cfg, 10)

            self.assertEqual(
                env_path.with_suffix(".env.prev").read_text(encoding="utf-8"),
                "MASTER_CONAT_SERVER=http://old.example.invalid:9102\n",
            )
            self.assertIn(
                "MASTER_CONAT_SERVER=http://alpha.example.invalid:9102",
                env_path.read_text(encoding="utf-8"),
            )

    def test_write_env_ignores_malformed_existing_lines_and_preserves_valid_defaults(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                ssh_user="",
                env_lines=["MASTER_CONAT_SERVER=http://alpha.example.invalid:9102"],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text(
                "c.projecthosts.internal:9102\n"
                "COCALC_PROJECT_POOL_MEMORY_RESERVE_MB=8192\n",
                encoding="utf-8",
            )

            bootstrap.write_env(cfg, 10)

            text = env_path.read_text(encoding="utf-8")
            self.assertIn(
                "MASTER_CONAT_SERVER=http://alpha.example.invalid:9102",
                text,
            )
            self.assertIn("COCALC_PROJECT_POOL_MEMORY_RESERVE_MB=8192", text)
            self.assertIn(
                f"COCALC_PROJECT_POOL_CPU_RESERVE_CORES={bootstrap.DEFAULT_PROJECT_POOL_CPU_RESERVE_CORES}",
                text,
            )
            self.assertNotIn("c.projecthosts.internal:9102", text)

    def test_write_env_rejects_invalid_assignments_without_clobbering_existing_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                ssh_user="",
                env_lines=["c.projecthosts.internal:9102"],
            )
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text(
                "MASTER_CONAT_SERVER=http://old.example.invalid:9102\n",
                encoding="utf-8",
            )

            with self.assertRaisesRegex(RuntimeError, "invalid env assignment line"):
                bootstrap.write_env(cfg, 10)

            self.assertEqual(
                env_path.read_text(encoding="utf-8"),
                "MASTER_CONAT_SERVER=http://old.example.invalid:9102\n",
            )
            self.assertFalse(env_path.with_suffix(".env.prev").exists())

    def test_write_wrapper_uses_runtime_home_for_node_lookup(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            captured = {}

            original_runtime_root = bootstrap.project_host_runtime_root
            original_run_best_effort = bootstrap.run_best_effort
            try:
                bootstrap.project_host_runtime_root = lambda _cfg: Path(tmpdir) / "runtime-root"
                bootstrap.run_best_effort = lambda *_args, **_kwargs: None
                bootstrap.write_wrapper(cfg)
            finally:
                bootstrap.project_host_runtime_root = original_runtime_root
                bootstrap.run_best_effort = original_run_best_effort

            wrapper = Path(tmpdir) / "runtime-root" / "bin" / "project-host"
            self.assertEqual(stat.S_IMODE(wrapper.stat().st_mode), 0o755)
            script = wrapper.read_text(encoding="utf-8")
            # the root-owned node first, nvm only as a fallback
            self.assertIn('NODE_BIN="/opt/cocalc/node/current/bin/node"', script)
            self.assertLess(
                script.index('NODE_BIN="/opt/cocalc/node/current/bin/node"'),
                script.index("NVM_DIR"),
            )
            self.assertIn(f'RUNTIME_HOME="{cfg.bootstrap_home}"', script)
            self.assertIn('export NVM_DIR="$RUNTIME_HOME/.nvm"', script)
            self.assertIn('nvm use --silent default >/dev/null 2>&1 || true', script)
            self.assertIn(
                'NODE_CANDIDATES=( $NVM_DIR/versions/node/v20*/bin/node )',
                script,
            )
            self.assertIn(
                'node not found for project-host wrapper (looked in /opt/cocalc/node/current/bin/node, PATH and $NVM_DIR/versions/node/v20*/bin/node)',
                script,
            )
            self.assertIn('exec "$NODE_BIN"', script)
            pool = 'export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-64}"'
            self.assertIn(pool, script)
            self.assertLess(script.index(pool), script.index('exec "$NODE_BIN"'))

    def _node_release(self, tmpdir: Path, version: str, *, mode: int = 0o775) -> Path:
        """A node-<v>-linux-<arch>.tar.xz like nodejs.org's."""
        top = f"node-{version}-linux-{bootstrap.node_dist_arch()}"
        src = tmpdir / f"src-{version}" / top
        (src / "bin").mkdir(parents=True)
        (src / "lib" / "node_modules").mkdir(parents=True)
        node = src / "bin" / "node"
        node.write_text(f"#!/bin/sh\necho {version}\n")
        node.chmod(mode)
        archive = tmpdir / f"{top}.tar.xz"
        with tarfile.open(archive, "w:xz") as tar:
            tar.add(src, arcname=top)
        return archive

    def _install_node(self, cfg, root: Path, releases: dict, index=None, sums=None):
        """install_node with nodejs.org replaced by local files."""
        downloads = []

        def fake_download(_cfg, url, dest, **_kw):
            downloads.append(url)
            name = url.rsplit("/", 1)[1]
            version = url.rsplit("/", 2)[1]
            if name == "SHASUMS256.txt":
                text = sums(version) if sums else "".join(
                    f"{hashlib.sha256(a.read_bytes()).hexdigest()}  {a.name}\n"
                    for v, a in releases.items()
                    if v == version
                )
                Path(dest).write_text(text)
            else:
                shutil.copy(releases[version], dest)

        def fake_index(_cfg, _url):
            if isinstance(index, Exception):
                raise index
            return index if index is not None else [{"version": v} for v in releases]

        with mock.patch.object(bootstrap, "download_file", fake_download), mock.patch.object(
            bootstrap, "fetch_json", fake_index
        ), self._as_root(), mock.patch.object(
            bootstrap, "node_versions_in_use", lambda _root: set()
        ):
            result = bootstrap.install_node(cfg, root=root)
        return result, downloads

    @contextmanager
    def _as_root(self):
        """The test user stands in for root, and the temp dir's parents
        count as root-owned."""
        with mock.patch.object(bootstrap, "ROOT_UID", os.getuid()), mock.patch.object(
            bootstrap, "root_owned_parents", lambda _p: True
        ), mock.patch.object(bootstrap, "log_line", lambda *_a, **_k: None):
            yield

    def test_install_node_installs_the_newest_release_of_the_major_line(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)  # node_version "20"
            root = tmp / "node"
            releases = {
                "v20.9.0": self._node_release(tmp, "v20.9.0"),
                "v20.11.1": self._node_release(tmp, "v20.11.1"),
            }
            index = [{"version": "v21.0.0"}, {"version": "v20.9.0"}, {"version": "v20.11.1"}]
            node, downloads = self._install_node(cfg, root, releases, index=index)
            self.assertEqual(node, root / "current" / "bin" / "node")
            self.assertEqual(os.readlink(root / "current"), "v20.11.1")
            self.assertIn("v20.11.1", node.read_text())
            # group/other write bits are cleared
            self.assertEqual(oct((root / "v20.11.1" / "bin" / "node").stat().st_mode & 0o777), "0o755")
            self.assertTrue(all(u.startswith("https://nodejs.org/dist/v20.11.1/") for u in downloads))
            # Already installed: no download.
            _node, downloads = self._install_node(cfg, root, releases, index=index)
            self.assertEqual(downloads, [])

    def test_node_version_selectors(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            index = [{"version": v} for v in ("v20.9.0", "v20.11.0", "v20.11.1", "v20.12.0", "v21.0.0")]
            with mock.patch.object(bootstrap, "fetch_json", lambda _c, _u: index):
                for selector, expected in (
                    ("20", "v20.12.0"),
                    ("v20", "v20.12.0"),
                    ("20.11", "v20.11.1"),
                    ("20.11.0", "v20.11.0"),
                    ("v20.9.0", "v20.9.0"),
                ):
                    cfg = bootstrap.replace(cfg, node_version=selector)
                    self.assertEqual(bootstrap.resolve_node_version(cfg), expected, selector)
                # nvm aliases are refused, not reinterpreted
                for selector in ("lts/*", "node", "stable", "lts/iron", "20.x", ""):
                    cfg = bootstrap.replace(cfg, node_version=selector)
                    with self.assertRaises(RuntimeError):
                        bootstrap.resolve_node_version(cfg)
            # "2" doesn't match 20.x
            self.assertFalse(bootstrap.node_version_matches("v20.1.0", "2"))
            self.assertTrue(bootstrap.node_version_matches("v20.11.1", "20.11"))
            self.assertFalse(bootstrap.node_version_matches("v20.110.1", "20.11"))

    def test_install_node_refuses_a_checksum_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            root = tmp / "node"
            releases = {"v20.11.1": self._node_release(tmp, "v20.11.1")}
            name = releases["v20.11.1"].name
            with self.assertRaises(RuntimeError):
                self._install_node(cfg, root, releases, sums=lambda _v: f"{'0' * 64}  {name}\n")
            self.assertFalse((root / "v20.11.1").exists())
            self.assertFalse((root / "current").exists())

    def test_install_node_keeps_the_current_node_when_releases_are_unreachable(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            root = tmp / "node"
            releases = {"v20.11.1": self._node_release(tmp, "v20.11.1")}
            self._install_node(cfg, root, releases)
            node, _ = self._install_node(cfg, root, releases, index=OSError("offline"))
            self.assertEqual(node, root / "current" / "bin" / "node")
            # with no node of that major line installed, the failure stands
            shutil.rmtree(root)
            with self.assertRaises(OSError):
                self._install_node(cfg, root, releases, index=OSError("offline"))

    def test_install_node_prunes_old_versions_but_not_running_ones(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            root = tmp / "node"
            for v in ("v20.1.0", "v20.2.0", "v20.3.0", "v20.4.0"):
                (root / v / "bin").mkdir(parents=True)
                (root / v / "bin" / "node").write_text("old")
            releases = {"v20.5.0": self._node_release(tmp, "v20.5.0")}
            # v20.1.0 is still running: kept although it is the oldest
            downloads = []
            with mock.patch.object(
                bootstrap,
                "download_file",
                lambda _c, url, dest, **_k: (
                    downloads.append(url),
                    Path(dest).write_text(
                        f"{hashlib.sha256(releases['v20.5.0'].read_bytes()).hexdigest()}  {releases['v20.5.0'].name}\n"
                    )
                    if url.endswith("SHASUMS256.txt")
                    else shutil.copy(releases["v20.5.0"], dest),
                ),
            ), mock.patch.object(
                bootstrap, "fetch_json", lambda _c, _u: [{"version": "v20.5.0"}]
            ), self._as_root(), mock.patch.object(
                bootstrap, "node_versions_in_use", lambda _root: {"v20.1.0"}
            ):
                bootstrap.install_node(cfg, root=root)
            self.assertEqual(
                sorted(p.name for p in root.iterdir() if not p.name.startswith(".")),
                ["current", "v20.1.0", "v20.3.0", "v20.4.0", "v20.5.0"],
            )

    def test_install_node_replaces_a_version_dir_it_cannot_trust(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            root = tmp / "node"
            releases = {"v20.11.1": self._node_release(tmp, "v20.11.1")}
            outside = tmp / "evil-node"
            outside.write_text("evil")
            for setup in (
                # a node anyone could rewrite
                lambda d: ((d / "bin").mkdir(parents=True), (d / "bin" / "node").write_text("evil"), (d / "bin" / "node").chmod(0o777)),
                # a group-writable directory
                lambda d: ((d / "bin").mkdir(parents=True), (d / "bin" / "node").write_text("evil"), (d / "bin").chmod(0o775)),
                # bin/node a symlink out of the tree
                lambda d: ((d / "bin").mkdir(parents=True), os.symlink(outside, d / "bin" / "node")),
                # the version dir itself a symlink
                lambda d: (d.parent.mkdir(parents=True, exist_ok=True), os.symlink(tmp, d)),
            ):
                if root.exists():
                    shutil.rmtree(root)
                root.mkdir()
                setup(root / "v20.11.1")
                _node, downloads = self._install_node(cfg, root, releases)
                self.assertTrue(downloads)
                self.assertIn("v20.11.1", (root / "current" / "bin" / "node").read_text())
                with self._as_root():
                    self.assertTrue(bootstrap.node_tree_ok(root / "v20.11.1"))
            self.assertEqual(outside.read_text(), "evil")

    def test_install_node_keeps_a_replaced_tree_projects_still_mount(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            root = tmp / "node"
            releases = {"v20.11.1": self._node_release(tmp, "v20.11.1")}
            self._install_node(cfg, root, releases)
            # the tree became untrusted while a container mounts it
            (root / "v20.11.1" / "bin" / "node").chmod(0o777)
            old_inode = (root / "v20.11.1").stat().st_ino
            in_use = {"v20.11.1"}
            with mock.patch.object(bootstrap, "download_file") as download:
                download.side_effect = OSError("offline")
                with self.assertRaises(OSError), self._as_root(), mock.patch.object(
                    bootstrap, "fetch_json", lambda _c, _u: [{"version": "v20.11.1"}]
                ):
                    bootstrap.install_node(cfg, root=root)
            # a failed download leaves it in place (not deleted)
            self.assertEqual((root / "v20.11.1").stat().st_ino, old_inode)
            # the replacement is staged first, then the old tree moved aside
            def fake_download(_cfg, url, dest, **_kw):
                name = url.rsplit("/", 1)[1]
                archive = releases["v20.11.1"]
                if name == "SHASUMS256.txt":
                    Path(dest).write_text(f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n")
                else:
                    shutil.copy(archive, dest)
            with mock.patch.object(bootstrap, "download_file", fake_download), mock.patch.object(
                bootstrap, "fetch_json", lambda _c, _u: [{"version": "v20.11.1"}]
            ), self._as_root(), mock.patch.object(
                bootstrap, "node_versions_in_use", lambda _r: {n.name for n in root.iterdir() if n.name.startswith(".replaced-")} | in_use
            ):
                bootstrap.install_node(cfg, root=root)
            replaced = [n for n in root.iterdir() if n.name.startswith(".replaced-")]
            self.assertEqual(len(replaced), 1)
            self.assertEqual(replaced[0].stat().st_ino, old_inode)
            with self._as_root():
                self.assertTrue(bootstrap.node_tree_ok(root / "v20.11.1"))
            # once nothing mounts it, the next install removes it
            self._install_node(cfg, root, releases)
            self.assertEqual([n for n in root.iterdir() if n.name.startswith(".replaced-")], [])

    def test_install_node_fails_closed_on_an_untrusted_root_or_current(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            releases = {"v20.11.1": self._node_release(tmp, "v20.11.1")}
            # the root itself a symlink
            (tmp / "elsewhere").mkdir()
            os.symlink(tmp / "elsewhere", tmp / "linked")
            with self.assertRaises(RuntimeError):
                self._install_node(cfg, tmp / "linked", releases)
            # a directory above the root that others could change
            with mock.patch.object(bootstrap, "log_line", lambda *_a, **_k: None), mock.patch.object(
                bootstrap, "root_owned_parents", lambda _p: False
            ), self.assertRaises(RuntimeError):
                bootstrap.install_node(cfg, root=tmp / "node2")
            # offline, with current pointing out of the root or at a tree
            # others could change: no fallback
            root = tmp / "node"
            self._install_node(cfg, root, releases)
            (root / "current").unlink()
            os.symlink("../elsewhere", root / "current")
            with self.assertRaises(OSError):
                self._install_node(cfg, root, releases, index=OSError("offline"))
            (root / "current").unlink()
            os.symlink("v20.11.1", root / "current")
            (root / "v20.11.1" / "bin" / "node").chmod(0o777)
            with self.assertRaises(OSError):
                self._install_node(cfg, root, releases, index=OSError("offline"))

    def test_extract_node_archive_refuses_hostile_members(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)

            def archive_with(add):
                path = tmp / f"a{len(list(tmp.iterdir()))}.tar.xz"
                with tarfile.open(path, "w:xz") as tar:
                    add(tar)
                return path

            def member(name, **kw):
                info = tarfile.TarInfo(name)
                for k, v in kw.items():
                    setattr(info, k, v)
                return info

            for hostile in (
                lambda t: t.addfile(member("node-v/../../escape", size=0), io.BytesIO(b"")),
                lambda t: t.addfile(member("node-v/bin/abs", type=tarfile.SYMTYPE, linkname="/etc/passwd")),
                lambda t: t.addfile(member("node-v/bin/up", type=tarfile.SYMTYPE, linkname="../../../etc")),
                lambda t: t.addfile(member("node-v/dev/null0", type=tarfile.CHRTYPE, devmajor=1, devminor=3)),
            ):
                dest = tmp / f"dest{len(list(tmp.iterdir()))}"
                dest.mkdir()
                with self.assertRaises(tarfile.TarError):
                    bootstrap.extract_node_archive(archive_with(hostile), dest)
            # setuid/setgid and group/other write bits are dropped
            dest = tmp / "ok"
            dest.mkdir()
            data = b"#!/bin/sh\n"
            bootstrap.extract_node_archive(
                archive_with(lambda t: t.addfile(member("node-v/bin/node", size=len(data), mode=0o6777), io.BytesIO(data))),
                dest,
            )
            self.assertEqual(oct((dest / "bin" / "node").stat().st_mode & 0o7777), "0o755")

    def test_node_versions_in_use_reads_running_executables(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            proc = Path(tmpdir) / "proc"
            (proc / "10").mkdir(parents=True)
            os.symlink("/opt/cocalc/node/v20.4.0/bin/node", proc / "10" / "exe")
            (proc / "11").mkdir()
            os.symlink("/usr/bin/bash", proc / "11" / "exe")
            self.assertEqual(
                bootstrap.node_versions_in_use(Path("/opt/cocalc/node"), str(proc)),
                {"v20.4.0"},
            )
            # A project container that bind-mounts an older version's bin/lib
            # (its processes' exe is a container path): that version is kept.
            root = Path(tmpdir) / "node"
            root.mkdir()
            dev = os.stat(root).st_dev
            device = f"{os.major(dev)}:{os.minor(dev)}"
            (proc / "20").mkdir()
            os.symlink("/opt/cocalc/bin/node", proc / "20" / "exe")
            (proc / "20" / "ns").mkdir()
            os.symlink("mnt:[4026532900]", proc / "20" / "ns" / "mnt")
            (proc / "20" / "mountinfo").write_text(
                f"600 500 {device} /some/where/node/v20.2.0/bin /opt/cocalc/bin ro,relatime - ext4 /dev/sda1 rw\n"
                f"601 500 {device} /some/where/node/v20.2.0/lib /opt/cocalc/lib ro,relatime - ext4 /dev/sda1 rw\n"
                # another filesystem with the same layout doesn't count
                f"602 500 999:999 /x/node/v20.3.0/bin /opt/other ro - ext4 /dev/sdb1 rw\n"
            )
            # a second process in the same namespace isn't read again
            (proc / "21").mkdir()
            (proc / "21" / "ns").mkdir()
            os.symlink("mnt:[4026532900]", proc / "21" / "ns" / "mnt")
            self.assertEqual(bootstrap.node_versions_in_use(root, str(proc)), {"v20.2.0"})
            # a replaced tree a container still mounts counts too
            (proc / "22").mkdir()
            (proc / "22" / "ns").mkdir()
            os.symlink("mnt:[4026532999]", proc / "22" / "ns" / "mnt")
            (proc / "22" / "mountinfo").write_text(
                f"603 500 {device} /x/node/.replaced-v20.2.0-1/bin /opt/cocalc/bin ro - ext4 /dev/sda1 rw\n"
            )
            self.assertIn(".replaced-v20.2.0-1", bootstrap.node_versions_in_use(root, str(proc)))
            # A namespace whose first process is gone (no mountinfo) is still
            # read through another of its processes.
            (proc / "15").mkdir()
            (proc / "15" / "ns").mkdir()
            os.symlink("mnt:[4026532901]", proc / "15" / "ns" / "mnt")
            (proc / "16").mkdir()
            (proc / "16" / "ns").mkdir()
            os.symlink("mnt:[4026532901]", proc / "16" / "ns" / "mnt")
            (proc / "16" / "mountinfo").write_text(
                f"700 500 {device} /some/where/node/v20.1.0/bin /opt/cocalc/bin ro - ext4 /dev/sda1 rw\n"
            )
            with mock.patch.object(bootstrap.os, "listdir", lambda _p: ["15", "16", "20", "21"]):
                self.assertEqual(
                    bootstrap.node_versions_in_use(root, str(proc)), {"v20.1.0", "v20.2.0"}
                )

    def test_install_node_runtime_libs_publishes_a_root_owned_copy(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = make_cfg(tmpdir)
            lib = tmp / "libatomic.so.1"
            lib.write_bytes(b"lib-v1")
            root = tmp / "runtime-libs"
            with self._as_root():
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(tmp / "absent"), str(lib)))
                published = root / "libatomic.so.1"
                self.assertEqual(published.read_bytes(), b"lib-v1")
                self.assertEqual(oct(published.stat().st_mode & 0o777), "0o644")
                inode = published.stat().st_ino
                # unchanged: left alone (running processes may map it)
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertEqual(published.stat().st_ino, inode)
                # changed: replaced by a new file, never rewritten in place
                lib.write_bytes(b"lib-v2")
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertEqual(published.read_bytes(), b"lib-v2")
                self.assertNotEqual(published.stat().st_ino, inode)
                # equal bytes but once writable by others: a new inode (an
                # earlier writable descriptor must not reach the published one)
                published.chmod(0o666)
                inode = published.stat().st_ino
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertEqual(oct(published.stat().st_mode & 0o777), "0o644")
                self.assertNotEqual(published.stat().st_ino, inode)
                # trusted as is (root-owned 0644, one link, equal bytes): reused
                inode = published.stat().st_ino
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertEqual(published.stat().st_ino, inode)
                # a second hard link to it: a new inode
                os.link(published, tmp / "extra-link")
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertNotEqual(published.stat().st_ino, inode)
                # a symlink in its place is replaced, its target untouched
                outside = tmp / "outside"
                outside.write_bytes(b"lib-v2")
                published.unlink()
                os.symlink(outside, published)
                bootstrap.install_node_runtime_libs(cfg, root=root, candidates=(str(lib),))
                self.assertFalse(published.is_symlink())
                self.assertEqual(published.read_bytes(), b"lib-v2")
                self.assertEqual(outside.read_bytes(), b"lib-v2")
                # none on the host: nothing published, no failure
                bootstrap.install_node_runtime_libs(cfg, root=tmp / "none", candidates=(str(tmp / "absent"),))
                self.assertFalse((tmp / "none").exists())

    def test_configure_autostart_installs_systemd_watchdog_and_removes_cron(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            runtime_root = Path(tmpdir) / "runtime-root"
            recorded = []
            writes = []

            original_run_best_effort = bootstrap.run_best_effort
            original_runtime_root = bootstrap.project_host_runtime_root
            original_write_text = bootstrap.Path.write_text
            original_chmod = bootstrap.os.chmod
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.project_host_runtime_root = lambda _cfg: runtime_root
                bootstrap.Path.write_text = (
                    lambda self, data, encoding="utf-8": writes.append(
                        (str(self), data, encoding)
                    )
                    or len(data)
                )
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_autostart(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.project_host_runtime_root = original_runtime_root
                bootstrap.Path.write_text = original_write_text
                bootstrap.os.chmod = original_chmod

            written = {path: data for path, data, _ in writes}
            self.assertNotIn("/etc/cron.d/cocalc-project-host", written)
            self.assertIn(
                "/etc/systemd/system/cocalc-project-host-watchdog.service",
                written,
            )
            self.assertIn(
                f'ExecStart=/bin/bash -lc "mkdir -p /mnt/cocalc/data/logs /mnt/cocalc/data/tmp; flock -n -E 0 /mnt/cocalc/data/tmp/project-host-watchdog.lock {runtime_root}/bin/ctl ensure >> /mnt/cocalc/data/logs/project-host-watchdog.log 2>&1"',
                written["/etc/systemd/system/cocalc-project-host-watchdog.service"],
            )
            self.assertIn(
                "KillMode=process",
                written["/etc/systemd/system/cocalc-project-host-watchdog.service"],
            )
            self.assertIn(
                "/etc/systemd/system/cocalc-project-host-watchdog.timer",
                written,
            )
            self.assertIn(
                "OnUnitActiveSec=1min",
                written["/etc/systemd/system/cocalc-project-host-watchdog.timer"],
            )
            self.assertIn(
                "/etc/systemd/system/cocalc-project-host-start.service",
                written,
            )
            self.assertIn(
                "/etc/systemd/system/cocalc-project-host-prepare.service",
                written,
            )
            self.assertIn(
                f"ExecStart={bootstrap.project_host_rootctl_path(cfg)} prepare-podman-boot",
                written[
                    "/etc/systemd/system/cocalc-project-host-prepare.service"
                ],
            )
            self.assertIn(
                "Before=cocalc-project-host-start.service podman-restart.service",
                written[
                    "/etc/systemd/system/cocalc-project-host-prepare.service"
                ],
            )
            self.assertIn(
                "Conflicts=podman-restart.service",
                written[
                    "/etc/systemd/system/cocalc-project-host-prepare.service"
                ],
            )
            self.assertIn(
                "Before=google-startup-scripts.service",
                written[
                    "/etc/systemd/system/cocalc-project-host-prepare.service"
                ],
            )
            self.assertIn(
                "Requires=cocalc-project-host-prepare.service",
                written["/etc/systemd/system/cocalc-project-host-start.service"],
            )
            self.assertIn(
                f"ExecStart={runtime_root}/bin/start-project-host",
                written["/etc/systemd/system/cocalc-project-host-start.service"],
            )
            self.assertIn(
                f'ExecStop=/bin/bash -lc "printf host-shutdown > /mnt/cocalc/data/host-shutdown-intent; {runtime_root}/bin/ctl stop"',
                written["/etc/systemd/system/cocalc-project-host-start.service"],
            )
            self.assertIn(
                "TimeoutStopSec=25",
                written["/etc/systemd/system/cocalc-project-host-start.service"],
            )
            self.assertIn(
                "/etc/systemd/system/cocalc-project-host-shutdown.service",
                written,
            )
            self.assertIn(
                "ExecStart=/bin/true",
                written[
                    "/etc/systemd/system/cocalc-project-host-shutdown.service"
                ],
            )
            self.assertIn(
                f'ExecStop=/bin/bash -lc "printf host-shutdown > /mnt/cocalc/data/host-shutdown-intent; {runtime_root}/bin/ctl stop"',
                written[
                    "/etc/systemd/system/cocalc-project-host-shutdown.service"
                ],
            )
            self.assertIn(
                (
                    ["systemctl", "daemon-reload"],
                    "reload systemd",
                ),
                recorded,
            )
            self.assertIn(
                (
                    ["systemctl", "disable", "podman-restart.service"],
                    "disable system Podman container restart service",
                ),
                recorded,
            )
            self.assertIn(
                (
                    ["systemctl", "mask", "podman-restart.service"],
                    "mask system Podman container restart service",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "systemctl",
                        "reset-failed",
                        "podman-restart.service",
                        "cocalc-project-host-prepare.service",
                    ],
                    "clear stale Podman boot preparation failures",
                ),
                recorded,
            )
            self.assertIn(
                (
                    ["systemctl", "enable", "cocalc-project-host-prepare.service"],
                    "enable Podman boot preparation service",
                ),
                recorded,
            )
            self.assertIn(
                (
                    ["systemctl", "enable", "cocalc-project-host-start.service"],
                    "enable project-host boot service",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "systemctl",
                        "enable",
                        "--now",
                        "cocalc-project-host-shutdown.service",
                    ],
                    "enable project-host shutdown notifier",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "systemctl",
                        "enable",
                        "--now",
                        "cocalc-project-host-watchdog.timer",
                    ],
                    "enable project-host watchdog timer",
                ),
                recorded,
            )
            self.assertIn(
                (
                    ["rm", "-f", "/etc/cron.d/cocalc-project-host"],
                    "remove legacy project-host cron watchdog",
                ),
                recorded,
            )
            self.assertNotIn(
                (
                    [
                        "sudo",
                        "-u",
                        cfg.ssh_user,
                        "-H",
                        "/bin/bash",
                        "-lc",
                        f"{runtime_root}/bin/start-project-host",
                    ],
                    "start project-host now",
                ),
                recorded,
            )

    def test_configure_runtime_sudoers_whitelists_project_host_rootctl(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            recorded = []
            writes = []
            rootctl = Path(tmpdir) / "usr-local-sbin" / "cocalc-project-host-rootctl"

            original_rootctl_path = bootstrap.project_host_rootctl_path
            original_run_cmd = bootstrap.run_cmd
            original_write_text = bootstrap.Path.write_text
            original_chmod = bootstrap.os.chmod
            try:
                bootstrap.project_host_rootctl_path = lambda _cfg=None: rootctl
                bootstrap.run_cmd = (
                    lambda _cfg, args, desc, **kwargs: recorded.append((args, desc))
                )
                bootstrap.Path.write_text = (
                    lambda self, data, encoding="utf-8": writes.append(
                        (str(self), data, encoding)
                    )
                    or len(data)
                )
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_runtime_sudoers(cfg)
            finally:
                bootstrap.project_host_rootctl_path = original_rootctl_path
                bootstrap.run_cmd = original_run_cmd
                bootstrap.Path.write_text = original_write_text
                bootstrap.os.chmod = original_chmod

            sudoers = next(data for path, data, _ in writes if path == "/etc/sudoers.d/cocalc-project-host-runtime")
            self.assertIn(f"Cmnd_Alias COCALC_RUNTIME_PROJECT_HOST = {rootctl}", sudoers)
            self.assertIn("COCALC_RUNTIME_PROJECT_HOST", sudoers)
            self.assertIn(
                (
                    ["visudo", "-c", "-f", "/etc/sudoers.d/cocalc-project-host-runtime"],
                    "validate runtime sudoers",
                ),
                recorded,
            )

    def test_configure_critical_service_oom_protection_writes_dropins_and_applies_choom(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(True),
            )
            writes = []
            mkdirs = []
            recorded = []

            original_mkdir = bootstrap.Path.mkdir
            original_write_text = bootstrap.Path.write_text
            original_run_best_effort = bootstrap.run_best_effort
            try:
                bootstrap.Path.mkdir = (
                    lambda self, parents=False, exist_ok=False: mkdirs.append(
                        (str(self), parents, exist_ok)
                    )
                )
                bootstrap.Path.write_text = (
                    lambda self, data, encoding="utf-8": writes.append(
                        (str(self), data, encoding)
                    )
                    or len(data)
                )
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.configure_critical_service_oom_protection(cfg)
            finally:
                bootstrap.Path.mkdir = original_mkdir
                bootstrap.Path.write_text = original_write_text
                bootstrap.run_best_effort = original_run_best_effort

            self.assertIn(
                (
                    "/etc/systemd/system/ssh.service.d",
                    True,
                    True,
                ),
                mkdirs,
            )
            self.assertIn(
                (
                    "/etc/systemd/system/sshd.service.d",
                    True,
                    True,
                ),
                mkdirs,
            )
            self.assertIn(
                (
                    "/etc/systemd/system/cocalc-cloudflared.service.d",
                    True,
                    True,
                ),
                mkdirs,
            )
            self.assertIn(
                (
                    "/etc/systemd/system/ssh.service.d/cocalc-oom-protect.conf",
                    f"[Service]\nOOMScoreAdjust={bootstrap.HOST_CRITICAL_OOM_SCORE_ADJ}\n",
                    "utf-8",
                ),
                writes,
            )
            self.assertIn(
                (
                    ["systemctl", "daemon-reload"],
                    "reload systemd after OOM drop-ins",
                ),
                recorded,
            )
            self.assertEqual(
                recorded[1][1],
                "protect sshd from OOM kills",
            )
            self.assertEqual(
                recorded[2][1],
                "protect cloudflared from OOM kills",
            )

    def test_reconcile_cloudflared_installs_binary_when_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    ssh_hostname="ssh.example.test",
                    ssh_port=2222,
                    token="token",
                ),
            )
            recorded = []
            downloads = []

            original_run_cmd = bootstrap.run_cmd
            original_download_file = bootstrap.download_file
            original_verify_sha256 = bootstrap.verify_sha256
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_chmod = bootstrap.os.chmod
            try:
                def record_run(_cfg, args, desc, **kwargs):
                    recorded.append((args, desc, kwargs))
                    return bootstrap.subprocess.CompletedProcess(args, 0)

                bootstrap.run_cmd = record_run
                bootstrap.download_file = (
                    lambda _cfg, url, dest, **kwargs: downloads.append(
                        (url, dest, kwargs)
                    )
                )
                bootstrap.verify_sha256 = lambda _cfg, path, expected: recorded.append(
                    (["verify", path, expected], "verify cloudflared", {})
                )
                bootstrap.shutil.which = lambda name: None if name == "cloudflared" else original_which(name)
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, _text, encoding="utf-8": 0  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_cloudflared_with_options(
                    cfg, install_package=False
                )
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.download_file = original_download_file
                bootstrap.verify_sha256 = original_verify_sha256
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            self.assertIn(
                (
                    "https://github.com/cloudflare/cloudflared/releases/download/2026.10.3/cloudflared-linux-amd64.deb",
                    "/tmp/cloudflared.deb",
                    {"attempts": 6},
                ),
                downloads,
            )
            self.assertTrue(
                any(
                    args
                    == [
                        "verify",
                        "/tmp/cloudflared.deb",
                        bootstrap.CLOUDFLARED_DEB_SHA256["amd64"],
                    ]
                    for args, _desc, _kwargs in recorded
                )
            )
            self.assertTrue(
                any(
                    args == ["dpkg", "-i", "/tmp/cloudflared.deb"]
                    and desc == "install cloudflared"
                    for args, desc, _kwargs in recorded
                )
            )
            self.assertTrue(
                any(
                    args == ["systemctl", "restart", "cocalc-cloudflared"]
                    and kwargs.get("timeout") == 45
                    for args, _desc, kwargs in recorded
                )
            )

    def test_reconcile_cloudflared_upgrades_version_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    token="token",
                ),
            )
            recorded = []
            downloads = []

            original_run_cmd = bootstrap.run_cmd
            original_download_file = bootstrap.download_file
            original_verify_sha256 = bootstrap.verify_sha256
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_chmod = bootstrap.os.chmod
            try:
                def record_run(_cfg, args, desc, **kwargs):
                    recorded.append((args, desc, kwargs))
                    stdout = (
                        "cloudflared version 2026.6.0 (built 2026-06-01)"
                        if desc == "inspect cloudflared version"
                        else ""
                    )
                    return bootstrap.subprocess.CompletedProcess(
                        args, 0, stdout=stdout
                    )

                bootstrap.run_cmd = record_run
                bootstrap.download_file = (
                    lambda _cfg, url, dest, **kwargs: downloads.append(
                        (url, dest, kwargs)
                    )
                )
                bootstrap.verify_sha256 = lambda _cfg, path, expected: recorded.append(
                    (["verify", path, expected], "verify cloudflared", {})
                )
                bootstrap.shutil.which = lambda name: (
                    "/usr/bin/cloudflared"
                    if name == "cloudflared"
                    else original_which(name)
                )
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, _text, encoding="utf-8": 0  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_cloudflared_with_options(
                    cfg, install_package=False
                )
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.download_file = original_download_file
                bootstrap.verify_sha256 = original_verify_sha256
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            self.assertEqual(
                downloads,
                [
                    (
                        "https://github.com/cloudflare/cloudflared/releases/download/2026.10.3/cloudflared-linux-amd64.deb",
                        "/tmp/cloudflared.deb",
                        {"attempts": 6},
                    )
                ],
            )
            self.assertTrue(
                any(
                    args == ["dpkg", "-i", "/tmp/cloudflared.deb"]
                    and desc == "install cloudflared"
                    for args, desc, _kwargs in recorded
                )
            )
            self.assertTrue(
                any(
                    args == ["systemctl", "restart", "cocalc-cloudflared"]
                    for args, _desc, _kwargs in recorded
                )
            )

    def test_configure_cloudflared_prefers_credentials_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    exam_hostname="exam.example.test",
                    token="token",
                    tunnel_id="tunnel-id",
                    creds_json='{"TunnelSecret":"secret"}',
                ),
            )
            writes = []

            original_run_cmd = bootstrap.run_cmd
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_exists = Path.exists
            original_chmod = bootstrap.os.chmod
            try:
                bootstrap.run_cmd = lambda _cfg, args, desc, **_kwargs: bootstrap.subprocess.CompletedProcess(
                    args,
                    0,
                    stdout=(
                        f"cloudflared version {bootstrap.CLOUDFLARED_VERSION}"
                        if desc == "inspect cloudflared version"
                        else ""
                    ),
                )
                bootstrap.shutil.which = lambda name: "/usr/bin/cloudflared"
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": writes.append(  # type: ignore[method-assign]
                    (str(self), text, encoding)
                ) or len(text)
                Path.exists = lambda self: str(self) == "/etc/cloudflared/tunnel-id.json"  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_cloudflared_with_options(
                    cfg, install_package=False
                )
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                Path.exists = original_exists  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            config = next(data for path, data, _ in writes if path == "/etc/cloudflared/config.yml")
            unit = next(data for path, data, _ in writes if path == "/etc/systemd/system/cocalc-cloudflared.service")
            recovery_dropin = next(
                data
                for path, data, _ in writes
                if path
                == "/etc/systemd/system/cocalc-cloudflared.service.d/cocalc-recovery.conf"
            )
            self.assertIn("credentials-file: /etc/cloudflared/tunnel-id.json", config)
            self.assertIn("protocol: auto", config)
            self.assertIn("grace-period: 10s", config)
            self.assertIn('hostname: "exam.example.test"', config)
            self.assertIn("--no-autoupdate", unit)
            self.assertNotIn("--token", unit)
            self.assertNotIn("EnvironmentFile=/etc/cloudflared/token.env", unit)
            self.assertEqual(recovery_dropin, "[Service]\nTimeoutStopSec=30\n")
            no_mptcp_dropin = next(
                data
                for path, data, _ in writes
                if path
                == "/etc/systemd/system/cocalc-cloudflared.service.d/cocalc-no-mptcp.conf"
            )
            self.assertEqual(
                no_mptcp_dropin, "[Service]\nEnvironment=GODEBUG=multipathtcp=0\n"
            )

    def test_configure_cloudflared_uses_token_file_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    token="token",
                    tunnel_id="tunnel-id",
                ),
            )
            writes = []

            original_run_cmd = bootstrap.run_cmd
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_exists = Path.exists
            original_chmod = bootstrap.os.chmod
            try:
                bootstrap.run_cmd = lambda _cfg, args, desc, **_kwargs: bootstrap.subprocess.CompletedProcess(
                    args,
                    0,
                    stdout=(
                        f"cloudflared version {bootstrap.CLOUDFLARED_VERSION}"
                        if desc == "inspect cloudflared version"
                        else ""
                    ),
                )
                bootstrap.shutil.which = lambda name: "/usr/bin/cloudflared"
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": writes.append(  # type: ignore[method-assign]
                    (str(self), text, encoding)
                ) or len(text)
                Path.exists = lambda self: False  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.configure_cloudflared_with_options(
                    cfg, install_package=False
                )
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                Path.exists = original_exists  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            token = next(data for path, data, _ in writes if path == "/etc/cloudflared/token")
            config = next(data for path, data, _ in writes if path == "/etc/cloudflared/config.yml")
            unit = next(data for path, data, _ in writes if path == "/etc/systemd/system/cocalc-cloudflared.service")
            self.assertEqual(token, "token\n")
            self.assertNotIn("credentials-file:", config)
            self.assertIn("--token-file /etc/cloudflared/token", unit)
            self.assertNotIn("EnvironmentFile=/etc/cloudflared/token.env", unit)

    def test_reconcile_cloudflared_keeps_active_unchanged_tunnel_running(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    token="token",
                    tunnel_id="tunnel-id",
                    creds_json='{"TunnelSecret":"secret"}',
                ),
            )
            stored: dict[str, str] = {}
            commands = []
            events = []

            original_run_cmd = bootstrap.run_cmd
            original_log_line = bootstrap.log_line
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_read_text = Path.read_text
            original_exists = Path.exists
            original_chmod = bootstrap.os.chmod
            try:
                def record_run(_cfg, args, desc, **kwargs):
                    commands.append((args, desc, kwargs))
                    return bootstrap.subprocess.CompletedProcess(
                        args,
                        0,
                        stdout=(
                            f"cloudflared version {bootstrap.CLOUDFLARED_VERSION}"
                            if desc == "inspect cloudflared version"
                            else ""
                        ),
                    )

                def read_stored(self, encoding="utf-8"):
                    try:
                        return stored[str(self)]
                    except KeyError as exc:
                        raise FileNotFoundError(str(self)) from exc

                bootstrap.run_cmd = record_run
                bootstrap.log_line = lambda _cfg, message: events.append(message)
                bootstrap.shutil.which = lambda _name: "/usr/bin/cloudflared"
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": stored.__setitem__(str(self), text) or len(text)  # type: ignore[method-assign]
                Path.read_text = read_stored  # type: ignore[method-assign]
                Path.exists = lambda self: str(self) in stored or str(self) == "/etc/cloudflared/tunnel-id.json"  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None

                bootstrap.configure_cloudflared_with_options(cfg, install_package=False)
                stored.pop(
                    "/etc/systemd/system/cocalc-cloudflared.service.d/cocalc-recovery.conf"
                )
                commands.clear()
                events.clear()
                bootstrap.configure_cloudflared_with_options(cfg, install_package=False)
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.log_line = original_log_line
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                Path.read_text = original_read_text  # type: ignore[method-assign]
                Path.exists = original_exists  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            self.assertFalse(
                any(args[:2] == ["systemctl", "restart"] for args, _desc, _kwargs in commands)
            )
            self.assertTrue(
                any(args[:2] == ["systemctl", "daemon-reload"] for args, _desc, _kwargs in commands)
            )
            self.assertTrue(
                any(args[:3] == ["systemctl", "is-active", "--quiet"] for args, _desc, _kwargs in commands)
            )
            self.assertIn(
                "bootstrap: cloudflared config unchanged; keeping tunnel running",
                events,
            )

    def test_reconcile_cloudflared_keeps_active_unchanged_tunnel_running_for_the_no_mptcp_dropin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                cloudflared=bootstrap.CloudflaredSpec(
                    True,
                    hostname="host.example.test",
                    port=9002,
                    token="token",
                    tunnel_id="tunnel-id",
                    creds_json='{"TunnelSecret":"secret"}',
                ),
            )
            stored: dict[str, str] = {}
            commands = []
            events = []

            original_run_cmd = bootstrap.run_cmd
            original_log_line = bootstrap.log_line
            original_which = bootstrap.shutil.which
            original_mkdir = Path.mkdir
            original_write_text = Path.write_text
            original_read_text = Path.read_text
            original_exists = Path.exists
            original_chmod = bootstrap.os.chmod
            try:
                def record_run(_cfg, args, desc, **kwargs):
                    commands.append((args, desc, kwargs))
                    return bootstrap.subprocess.CompletedProcess(
                        args,
                        0,
                        stdout=(
                            f"cloudflared version {bootstrap.CLOUDFLARED_VERSION}"
                            if desc == "inspect cloudflared version"
                            else ""
                        ),
                    )

                def read_stored(self, encoding="utf-8"):
                    try:
                        return stored[str(self)]
                    except KeyError as exc:
                        raise FileNotFoundError(str(self)) from exc

                bootstrap.run_cmd = record_run
                bootstrap.log_line = lambda _cfg, message: events.append(message)
                bootstrap.shutil.which = lambda _name: "/usr/bin/cloudflared"
                Path.mkdir = lambda self, parents=False, exist_ok=False: None  # type: ignore[method-assign]
                Path.write_text = lambda self, text, encoding="utf-8": stored.__setitem__(str(self), text) or len(text)  # type: ignore[method-assign]
                Path.read_text = read_stored  # type: ignore[method-assign]
                Path.exists = lambda self: str(self) in stored or str(self) == "/etc/cloudflared/tunnel-id.json"  # type: ignore[method-assign]
                bootstrap.os.chmod = lambda *_args, **_kwargs: None

                bootstrap.configure_cloudflared_with_options(cfg, install_package=False)
                stored.pop(
                    "/etc/systemd/system/cocalc-cloudflared.service.d/cocalc-no-mptcp.conf"
                )
                commands.clear()
                events.clear()
                bootstrap.configure_cloudflared_with_options(cfg, install_package=False)
            finally:
                bootstrap.run_cmd = original_run_cmd
                bootstrap.log_line = original_log_line
                bootstrap.shutil.which = original_which
                Path.mkdir = original_mkdir  # type: ignore[method-assign]
                Path.write_text = original_write_text  # type: ignore[method-assign]
                Path.read_text = original_read_text  # type: ignore[method-assign]
                Path.exists = original_exists  # type: ignore[method-assign]
                bootstrap.os.chmod = original_chmod

            self.assertFalse(
                any(args[:2] == ["systemctl", "restart"] for args, _desc, _kwargs in commands)
            )
            self.assertTrue(
                any(args[:2] == ["systemctl", "daemon-reload"] for args, _desc, _kwargs in commands)
            )
            self.assertTrue(
                any(args[:3] == ["systemctl", "is-active", "--quiet"] for args, _desc, _kwargs in commands)
            )
            self.assertIn(
                "bootstrap: cloudflared config unchanged; keeping tunnel running",
                events,
            )


class BootstrapModesTest(unittest.TestCase):
    def test_status_cannot_enable_cleanup_until_legacy_lifecycle_lock_released(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            export_dir = Path(tmpdir) / "public-lifecycle"
            export_dir.mkdir()
            desired_path = export_dir / "bootstrap-desired-state.json"
            legacy = {"tools_bundle": {"version": "v0"}}
            desired_path.write_text(json.dumps(legacy))
            tools_root = Path(tmpdir) / "tools"
            tools_root.mkdir()
            cfg = replace(cfg, tools_bundle=replace(
                cfg.tools_bundle, root=str(tools_root), version="v6",
            ))
            lock_path = bootstrap.bootstrap_lock_path(cfg)
            lock_path.parent.mkdir(parents=True)
            # Distinct open-file descriptions contend even in one process:
            # this descriptor represents a still-running legacy invocation.
            with lock_path.open("a+") as legacy_lock, \
                mock.patch.dict(os.environ, {"COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS": "0.05"}), \
                mock.patch.object(bootstrap, "load_config", return_value=cfg) as load_config, \
                mock.patch.object(bootstrap, "BOOTSTRAP_LIFECYCLE_EXPORT_DIR", export_dir), \
                mock.patch.object(bootstrap, "resolve_runtime_user_identity", return_value=(2000, 2000)), \
                mock.patch.object(bootstrap, "log_line"), \
                mock.patch.object(bootstrap, "report_bootstrap_status"), \
                mock.patch("sys.stdout", new_callable=io.StringIO):
                bootstrap.fcntl.flock(legacy_lock.fileno(), bootstrap.fcntl.LOCK_EX)
                result = bootstrap.main(["status", "--bootstrap-dir", cfg.bootstrap_dir])
                self.assertEqual(result, 1)
                self.assertEqual(json.loads(desired_path.read_text()), legacy)
                self.assertEqual(load_config.call_count, 1)

                bootstrap.fcntl.flock(legacy_lock.fileno(), bootstrap.fcntl.LOCK_UN)
                result = bootstrap.main(["status", "--bootstrap-dir", cfg.bootstrap_dir])
                self.assertEqual(result, 0)
                desired = json.loads(desired_path.read_text())["tools_bundle"]
                self.assertEqual(desired["retention_lock_protocol"], 1)
                self.assertEqual(desired["version"], "v6")
                self.assertEqual(desired["root"], str(tools_root))
                # Reload configuration after lock acquisition, not just before.
                self.assertEqual(load_config.call_count, 3)

    def test_bootstrap_operation_lock_times_out_when_another_process_holds_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            events: list[str] = []
            original_timeout = os.environ.get("COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS")
            originals = {
                "flock": bootstrap.fcntl.flock,
                "log_line": bootstrap.log_line,
                "monotonic": bootstrap.time.monotonic,
                "sleep": bootstrap.time.sleep,
            }
            clock = {"now": 0.0}

            def fake_flock(_fd: int, operation: int) -> None:
                if operation & bootstrap.fcntl.LOCK_NB:
                    raise BlockingIOError()

            def fake_monotonic() -> float:
                return clock["now"]

            def fake_sleep(seconds: float) -> None:
                clock["now"] += seconds

            os.environ["COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS"] = "1"
            bootstrap.fcntl.flock = fake_flock
            bootstrap.log_line = lambda _cfg, message: events.append(message)
            bootstrap.time.monotonic = fake_monotonic
            bootstrap.time.sleep = fake_sleep
            try:
                with self.assertRaises(TimeoutError) as ctx:
                    with bootstrap.bootstrap_operation_lock(cfg):
                        pass
            finally:
                if original_timeout is None:
                    os.environ.pop("COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS", None)
                else:
                    os.environ["COCALC_BOOTSTRAP_LOCK_TIMEOUT_SECS"] = original_timeout
                bootstrap.fcntl.flock = originals["flock"]
                bootstrap.log_line = originals["log_line"]
                bootstrap.time.monotonic = originals["monotonic"]
                bootstrap.time.sleep = originals["sleep"]

            self.assertIn("timed out waiting for lifecycle lock", str(ctx.exception))
            self.assertTrue(
                any("bootstrap: acquiring lifecycle lock" in event for event in events)
            )
            self.assertFalse(
                any("bootstrap: acquired lifecycle lock" in event for event in events)
            )

    def test_bootstrap_failure_reports_error_before_first_heartbeat(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            error = "Podman cannot load libgpgme.so.11"
            for mode, runner in (([], "run_bootstrap"), (["reconcile"], "run_reconcile")):
                with self.subTest(mode=mode), \
                    mock.patch.object(bootstrap, "load_config", return_value=cfg), \
                    mock.patch.object(bootstrap, "bootstrap_operation_lock"), \
                    mock.patch.object(bootstrap, "log_line"), \
                    mock.patch.object(bootstrap, runner, side_effect=RuntimeError(error)), \
                    mock.patch.object(bootstrap, "report_bootstrap_status") as report:
                    result = bootstrap.main(mode + ["--bootstrap-dir", cfg.bootstrap_dir])
                    self.assertEqual(result, 1)
                    report.assert_called_once_with(cfg, "error", error)

    def test_every_mode_makes_the_state_root_root_owned_first(self) -> None:
        # Each mode writes beneath /var/lib/cocalc by name (lifecycle export,
        # status); the ownership migration must come before any of that.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            for mode in (["provision"], ["reconcile"], ["helpers"], ["environment"], ["status"], ["bootstrap"],
                         ["reconcile", "--only", "cloudflared"]):
                events: list[str] = []

                def record(name):
                    return lambda *_args, **_kwargs: events.append(name) or 0

                with self.subTest(mode=mode), \
                        mock.patch.object(bootstrap, "load_config", return_value=cfg), \
                        mock.patch.object(bootstrap, "bootstrap_operation_lock", return_value=contextlib.nullcontext()), \
                        mock.patch.object(bootstrap, "log_line"), \
                        mock.patch.object(bootstrap, "ensure_cocalc_state_root", side_effect=record("state-root")), \
                        mock.patch.object(bootstrap, "write_bootstrap_state_files", side_effect=record("state-files")), \
                        mock.patch.object(bootstrap, "json_load", return_value={}), \
                        mock.patch.object(bootstrap, "bootstrap_state_path", return_value=Path(tmpdir) / "s.json"), \
                        mock.patch.object(bootstrap, "ensure_runtime_user", side_effect=record("runtime-user")), \
                        mock.patch.object(bootstrap, "ensure_bootstrap_paths"), \
                        mock.patch.object(bootstrap, "configure_cloudflared_with_options"), \
                        mock.patch.object(bootstrap, "run_provision", side_effect=record("run")), \
                        mock.patch.object(bootstrap, "run_reconcile", side_effect=record("run")), \
                        mock.patch.object(bootstrap, "run_reconcile_helpers", side_effect=record("run")), \
                        mock.patch.object(bootstrap, "run_reconcile_environment", side_effect=record("run")), \
                        mock.patch.object(bootstrap, "run_bootstrap", side_effect=record("run")), \
                        mock.patch("sys.stdout", new_callable=io.StringIO):
                    bootstrap.main([*mode, "--bootstrap-dir", cfg.bootstrap_dir])
                    self.assertGreater(len(events), 1)
                    self.assertEqual(events[0], "state-root")
        # And each run_* entry point starts with it, before record_operation_start.
        for runner in ("run_provision", "run_reconcile", "run_reconcile_helpers", "run_reconcile_environment"):
            source = inspect.getsource(getattr(bootstrap, runner))
            with self.subTest(runner=runner):
                self.assertLess(source.index("ensure_cocalc_state_root(cfg)"), source.index("report_bootstrap_status("))
                self.assertLess(source.index("ensure_cocalc_state_root(cfg)"), source.index("record_operation_start("))

    def test_state_root_migration_is_a_noop_without_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            state = Path(tmpdir) / "state"
            state.mkdir(mode=0o775)
            with mock.patch.object(bootstrap, "COCALC_STATE_ROOT", state), \
                    mock.patch.object(bootstrap, "log_line"), \
                    mock.patch.object(bootstrap.os, "geteuid", return_value=1000), \
                    mock.patch.object(bootstrap.os, "fchown") as fchown:
                bootstrap.ensure_cocalc_state_root(make_cfg(tmpdir))
            fchown.assert_not_called()

    def test_reconcile_mode_runs_under_lifecycle_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            events: list[str] = []
            originals = {}

            class FakeLock:
                def __enter__(self_inner):
                    events.append("lock-enter")

                def __exit__(self_inner, exc_type, exc, tb):
                    events.append("lock-exit")

            def patch(name: str, replacement) -> None:
                originals[name] = getattr(bootstrap, name)
                setattr(bootstrap, name, replacement)

            patch("load_config", lambda _bootstrap_dir: cfg)
            patch("bootstrap_operation_lock", lambda _cfg: FakeLock())
            patch(
                "run_reconcile",
                lambda _cfg: events.append("run-reconcile") or 0,
            )
            patch("log_line", lambda *_args, **_kwargs: None)
            try:
                result = bootstrap.main(
                    ["reconcile", "--bootstrap-dir", cfg.bootstrap_dir]
                )
            finally:
                for name, original in originals.items():
                    setattr(bootstrap, name, original)

            self.assertEqual(result, 0)
            self.assertEqual(events, ["lock-enter", "run-reconcile", "lock-exit"])

    def test_managed_modes_reload_configuration_inside_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            old = make_cfg(tmpdir)
            current = replace(old, env_lines=["CONFIG_REFRESHED=1"])
            for mode, runner in (
                ("bootstrap", "run_bootstrap"), ("reconcile", "run_reconcile"),
                ("helpers", "run_reconcile_helpers"), ("environment", "run_reconcile_environment"),
            ):
                locked = False
                class Lock:
                    def __enter__(self):
                        nonlocal locked
                        locked = True
                    def __exit__(self, *_args):
                        nonlocal locked
                        locked = False
                def load(_directory):
                    return current if locked else old
                with self.subTest(mode=mode), \
                    mock.patch.object(bootstrap, "load_config", side_effect=load) as loader, \
                    mock.patch.object(bootstrap, "bootstrap_operation_lock", return_value=Lock()), \
                    mock.patch.object(bootstrap, "log_line"), \
                    mock.patch.object(bootstrap, runner, return_value=0) as run:
                    self.assertEqual(bootstrap.main([mode, "--bootstrap-dir", old.bootstrap_dir]), 0)
                    self.assertEqual(loader.call_count, 2)
                    run.assert_called_once_with(current)

    def test_helper_reconcile_does_not_restart_runtime_services(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            events: list[str] = []
            originals = {}

            def patch(name: str, replacement) -> None:
                originals[name] = getattr(bootstrap, name)
                setattr(bootstrap, name, replacement)

            for name in (
                "ensure_runtime_user",
                "ensure_bootstrap_paths",
                "configure_rsyslog_limits",
                "configure_daily_root_cleanup",
                "configure_host_integrity_watch",
                "configure_btrfs_scrub",
                "configure_kernel_sysctl_hardening",
                "ensure_cocalc_state_root",
                "install_privileged_wrappers",
                "migrate_image_root_links",
                "install_privileged_tool_binaries",
                "write_helpers",
                "configure_runtime_sudoers",
                "verify_runtime_sudoers",
                "configure_autostart",
                "reconcile_bees_runtime_policy",
                "reconcile_project_network_limits",
                "reconcile_project_io_policy",
                "reconcile_host_service_cgroup",
            ):
                patch(name, lambda _cfg, name=name: events.append(name))
            patch(
                "configure_cloudflared_with_options",
                lambda _cfg, *, install_package: events.append(
                    f"configure_cloudflared:{install_package}"
                ),
            )
            patch(
                "start_project_host",
                lambda _cfg: self.fail("helper reconcile restarted project-host"),
            )
            patch(
                "record_operation_start",
                lambda _cfg, operation: events.append(f"start:{operation}"),
            )
            patch(
                "record_operation_success",
                lambda _cfg, operation: events.append(f"success:{operation}"),
            )
            patch(
                "record_operation_failure",
                lambda _cfg, operation, error: events.append(
                    f"failure:{operation}:{error}"
                ),
            )
            patch("report_bootstrap_status", lambda *_args, **_kwargs: None)
            patch("log_line", lambda *_args, **_kwargs: None)
            try:
                result = bootstrap.run_reconcile_helpers(cfg)
            finally:
                for name, original in originals.items():
                    setattr(bootstrap, name, original)

            self.assertEqual(result, 0)
            self.assertEqual(
                events,
                [
                    # Before anything is written beneath /var/lib/cocalc.
                    "ensure_cocalc_state_root",
                    "start:reconcile",
                    "ensure_runtime_user",
                    "ensure_bootstrap_paths",
                    "configure_rsyslog_limits",
                    "configure_daily_root_cleanup",
                    "configure_host_integrity_watch",
                    "configure_btrfs_scrub",
                    "configure_kernel_sysctl_hardening",
                    "install_privileged_wrappers",
                    "migrate_image_root_links",
                    "install_privileged_tool_binaries",
                    "write_helpers",
                    "configure_runtime_sudoers",
                    "verify_runtime_sudoers",
                    "configure_autostart",
                    "reconcile_bees_runtime_policy",
                    "reconcile_project_network_limits",
                    "reconcile_project_io_policy",
                    "reconcile_host_service_cgroup",
                    "configure_cloudflared:False",
                    "success:reconcile",
                ],
            )

    def test_boot_reconcile_restarts_project_host_only_when_software_changed(
        self,
    ) -> None:
        # The provider startup script reconciles on every boot, after systemd
        # already started the stack; restarting it again interrupted users.
        steps = (
            "ensure_runtime_user ensure_bootstrap_paths "
            "ensure_automatic_security_updates configure_daily_root_cleanup "
            "configure_host_integrity_watch configure_btrfs_scrub "
            "configure_kernel_module_hardening configure_kernel_sysctl_hardening "
            "configure_kernel_key_limits "
            "configure_inotify_limits configure_journald_limits "
            "configure_rsyslog_limits install_btrfs_helper "
            "install_privileged_wrappers migrate_image_root_links reconcile_storage_and_containment "
            "ensure_subuids ensure_runtime_user_manager configure_podman "
            "verify_runtime_user_contract write_env configure_runtime_shell_env "
            "setup_master_conat_token install_privileged_tool_binaries "
            "install_node install_node_runtime_libs configure_node_bind_service_capability write_wrapper "
            "write_helpers configure_runtime_sudoers verify_runtime_sudoers "
            "configure_cloudflared_with_options "
            "configure_critical_service_oom_protection configure_autostart "
            "reconcile_project_network_limits "
            "record_operation_start record_operation_success "
            "record_operation_failure report_bootstrap_status log_line"
        ).split()
        cases = [
            # restart_if_changed, fingerprints (before, after), running, restarted
            (True, [{"env": "a"}, {"env": "a"}], True, False),
            (True, [{"env": "a"}, {"env": "b"}], True, True),
            (True, [{"env": "a"}, {"env": "a"}], False, True),
            (False, [], True, True),
        ]
        for restart_if_changed, fingerprints, running, expected in cases:
            with self.subTest(
                restart_if_changed=restart_if_changed,
                fingerprints=fingerprints,
                running=running,
            ), tempfile.TemporaryDirectory() as tmpdir, ExitStack() as stack:
                cfg = make_cfg(tmpdir)
                for name in steps:
                    stack.enter_context(
                        mock.patch.object(bootstrap, name, lambda *a, **k: None)
                    )
                stack.enter_context(
                    mock.patch.object(bootstrap, "compute_image_size", return_value=10)
                )
                stack.enter_context(
                    mock.patch.object(bootstrap, "extract_bundle", return_value=None)
                )
                fingerprint = stack.enter_context(
                    mock.patch.object(
                        bootstrap,
                        "project_host_restart_fingerprint",
                        side_effect=list(fingerprints),
                    )
                )
                stack.enter_context(
                    mock.patch.object(
                        bootstrap, "project_host_running", return_value=running
                    )
                )
                start = stack.enter_context(
                    mock.patch.object(bootstrap, "start_project_host")
                )
                self.assertEqual(
                    bootstrap.run_reconcile(
                        cfg, restart_if_changed=restart_if_changed
                    ),
                    0,
                )
                self.assertEqual(start.called, expected)
                self.assertEqual(fingerprint.call_count, len(fingerprints))

    def test_reconcile_rebuilds_egress_rules_for_the_env_the_stack_runs_with(
        self,
    ) -> None:
        # write_env runs after the containment pass. When it changes the conat
        # router port, the final network reconcile must see the new env file.
        steps = (
            "ensure_runtime_user ensure_bootstrap_paths "
            "ensure_automatic_security_updates configure_daily_root_cleanup "
            "configure_host_integrity_watch configure_btrfs_scrub "
            "configure_kernel_module_hardening configure_kernel_sysctl_hardening "
            "configure_kernel_key_limits "
            "configure_inotify_limits configure_journald_limits "
            "configure_rsyslog_limits install_btrfs_helper "
            "install_privileged_wrappers migrate_image_root_links ensure_cocalc_mount setup_shared_scratch "
            "ensure_btrfs_data reconcile_bees_runtime_policy "
            "reconcile_project_io_policy reconcile_host_service_cgroup "
            "ensure_subuids ensure_runtime_user_manager configure_podman "
            "verify_runtime_user_contract configure_runtime_shell_env "
            "setup_master_conat_token install_privileged_tool_binaries "
            "install_node install_node_runtime_libs configure_node_bind_service_capability write_wrapper "
            "write_helpers configure_runtime_sudoers verify_runtime_sudoers "
            "configure_cloudflared_with_options "
            "configure_critical_service_oom_protection configure_autostart "
            "record_operation_start record_operation_success "
            "record_operation_failure report_bootstrap_status log_line"
        ).split()
        with tempfile.TemporaryDirectory() as tmpdir, ExitStack() as stack:
            cfg = replace(make_cfg(tmpdir), env_lines=["PORT=9020"])
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text("PORT=9010\n")
            events: list[str] = []
            for name in steps:
                stack.enter_context(
                    mock.patch.object(bootstrap, name, lambda *a, **k: None)
                )
            stack.enter_context(
                mock.patch.object(bootstrap, "compute_image_size", return_value=10)
            )
            stack.enter_context(
                mock.patch.object(bootstrap, "extract_bundle", return_value=None)
            )
            stack.enter_context(
                mock.patch.object(
                    bootstrap,
                    "write_env",
                    lambda *_a, **_k: env_path.write_text("PORT=9020\n"),
                )
            )
            stack.enter_context(
                mock.patch.object(
                    bootstrap,
                    "start_project_host",
                    lambda *_a, **_k: events.append("start"),
                )
            )
            stack.enter_context(
                mock.patch.object(
                    bootstrap,
                    "reconcile_project_network_limits",
                    lambda *_a, **_k: events.append(
                        "network " + env_path.read_text().strip()
                    ),
                )
            )
            self.assertEqual(bootstrap.run_reconcile(cfg), 0)
        self.assertEqual(
            events, ["network PORT=9010", "start", "network PORT=9020"]
        )

    def test_restart_fingerprint_tracks_what_the_running_stack_loaded(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            bin_dir = bootstrap.project_host_runtime_root(cfg) / "bin"
            bin_dir.mkdir(parents=True, exist_ok=True)
            (bin_dir / "ctl").write_text("v1")
            env_path = Path(cfg.env_file)
            env_path.parent.mkdir(parents=True, exist_ok=True)
            env_path.write_text("A=1\n")
            with mock.patch.object(bootstrap, "runtime_home", return_value=tmpdir):
                first = bootstrap.project_host_restart_fingerprint(cfg)
                self.assertEqual(first, bootstrap.project_host_restart_fingerprint(cfg))
                (bin_dir / "ctl").write_text("v2")
                second = bootstrap.project_host_restart_fingerprint(cfg)
                self.assertEqual(
                    bootstrap.changed_fingerprint_parts(first, second), ["bin:ctl"]
                )
                env_path.write_text(
                    "A=1\nPROJECT_HOST_CLOUD_PROVIDER=gcp\n"
                    "PROJECT_HOST_SSH_SERVER=203.0.113.7:2222\n"
                )
                gcp = bootstrap.project_host_restart_fingerprint(cfg)
                # A new ephemeral GCP IP alone is not a reason to restart.
                env_path.write_text(
                    "A=1\nPROJECT_HOST_CLOUD_PROVIDER=gcp\n"
                    "PROJECT_HOST_SSH_SERVER=198.51.100.9:2222\n"
                )
                self.assertEqual(
                    bootstrap.changed_fingerprint_parts(
                        gcp, bootstrap.project_host_restart_fingerprint(cfg)
                    ),
                    [],
                )
                second = bootstrap.project_host_restart_fingerprint(cfg)
                env_path.write_text(
                    "A=2\nPROJECT_HOST_CLOUD_PROVIDER=gcp\n"
                    "PROJECT_HOST_SSH_SERVER=198.51.100.9:2222\n"
                )
                self.assertEqual(
                    bootstrap.changed_fingerprint_parts(
                        second, bootstrap.project_host_restart_fingerprint(cfg)
                    ),
                    ["env:A"],
                )

    def test_restart_fingerprint_follows_the_installed_node_release(self) -> None:
        # A selector like "20" resolving to a newer patch restarts the stack
        # onto it.
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            root = Path(tmpdir) / "node"
            (root / "v20.1.0").mkdir(parents=True)
            (root / "v20.2.0").mkdir()
            os.symlink("v20.1.0", root / "current")
            with mock.patch.object(bootstrap, "NODE_ROOT", root), mock.patch.object(
                bootstrap, "runtime_home", return_value=tmpdir
            ):
                before = bootstrap.project_host_restart_fingerprint(cfg)
                (root / "current").unlink()
                os.symlink("v20.2.0", root / "current")
                self.assertEqual(
                    bootstrap.changed_fingerprint_parts(
                        before, bootstrap.project_host_restart_fingerprint(cfg)
                    ),
                    ["node_current"],
                )
                # the same version reinstalled (a repaired tree): a new file
                (root / "v20.2.0" / "bin").mkdir()
                (root / "v20.2.0" / "bin" / "node").write_text("old")
                before = bootstrap.project_host_restart_fingerprint(cfg)
                (root / "v20.2.0" / "bin" / "node").unlink()
                (root / "v20.2.0" / "bin" / "node").write_text("reinstalled")
                self.assertEqual(
                    bootstrap.changed_fingerprint_parts(
                        before, bootstrap.project_host_restart_fingerprint(cfg)
                    ),
                    ["node_binary"],
                )

    def _run_boot_preparation_guard(
        self,
        *,
        failed: bool,
        prepare: str,
        last_retry: str | None = None,
        tmp: Path | None = None,
        daemon_running: bool = False,
        stamp_dir_mode: int | None = None,
    ) -> tuple[subprocess.CompletedProcess, str, Path]:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")

        def function(name: str) -> str:
            return (
                f"{name}() {{"
                + body.split(f"{name}() {{", 1)[1].split("\n}\n", 1)[0]
                + "\n}\n"
            )

        if tmp is None:
            tmp = Path(tempfile.mkdtemp())
            self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(tmp)]))
        stamp = tmp / "run" / "retry-stamp"
        calls = tmp / "calls"
        pid_file = tmp / "daemon.pid"
        if stamp_dir_mode is not None:
            stamp.parent.mkdir(parents=True)
            os.chmod(stamp.parent, stamp_dir_mode)
        if last_retry is not None:
            stamp.parent.mkdir(parents=True, exist_ok=True)
            stamp.write_text(last_retry)
        script = (
            "set -euo pipefail\n"
            f"CALLS='{calls}'\n"
            f"PID_FILE='{pid_file}'\n"
            # a live pid (this shell) when the daemon should look running
            + ("echo $$ > \"$PID_FILE\"\n" if daemon_running else "")
            + f"BOOTSTRAP_LIFECYCLE_LOCK='{tmp / 'lock' / 'bootstrap.lock'}'\n"
            f"BOOTSTRAP_USER='{__import__('getpass').getuser()}'\n"
            # as a non-root test user, `install -o root -g root` cannot chown:
            # drop only the owner options, keep the mode (what these tests check)
            + (
                ""
                if os.geteuid() == 0
                else 'install() { local a=(); while [ "$#" -gt 0 ]; do case "$1" in -o|-g) shift 2;; *) a+=("$1"); shift;; esac; done; command install "${a[@]}"; }\n'
            )
            + "systemctl() { echo \"systemctl $*\" >> \"$CALLS\"; "
            + ("[ \"$1\" = is-failed ] && return 0; " if failed else "[ \"$1\" = is-failed ] && return 1; ")
            + "return 0; }\n"
            + function("read_pid_file")
            + function("project_host_app_running")
            + function("try_acquire_bootstrap_lifecycle_lock")
            + f"prepare_podman_boot() {{ echo prepare >> \"$CALLS\"; {prepare} }}\n"
            # the stamp path is fixed in the root script; point it at tmp here
            + function("retry_failed_podman_boot_preparation").replace(
                '"/run/cocalc/podman-boot-prepare-retry"', f"'{stamp}'"
            )
            + function("require_podman_boot_preparation_not_failed")
            + "require_podman_boot_preparation_not_failed\necho started\n"
        )
        result = subprocess.run(
            ["bash", "-c", script], text=True, capture_output=True
        )
        logged = calls.read_text() if calls.exists() else ""
        return result, logged, stamp

    def test_ensure_starts_when_boot_preparation_did_not_fail(self) -> None:
        result, calls, stamp = self._run_boot_preparation_guard(
            failed=False, prepare="return 0;"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "started\n")
        self.assertNotIn("prepare", calls.splitlines())
        self.assertFalse(stamp.exists())

    def test_ensure_retries_a_failed_boot_preparation(self) -> None:
        # One slow boot used to keep project-host down until a person
        # restarted the prepare unit (alpha, Nov 9 2026).
        result, calls, stamp = self._run_boot_preparation_guard(
            failed=True, prepare="return 0;"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "started\n")
        self.assertEqual(
            calls.splitlines(),
            [
                "systemctl is-failed --quiet cocalc-project-host-prepare.service",
                "prepare",
                "systemctl reset-failed cocalc-project-host-prepare.service",
            ],
        )
        self.assertIn("succeeded on retry", result.stderr)
        self.assertTrue(stamp.read_text().strip().isdigit())

    def test_a_failing_retry_still_refuses_and_stops_at_the_failure(self) -> None:
        result, calls, _ = self._run_boot_preparation_guard(
            failed=True, prepare="false; echo after-failure >> \"$CALLS\";"
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("started", result.stdout)
        self.assertIn(
            "Podman boot preparation failed; refusing to start project-host",
            result.stderr,
        )
        # errexit holds inside the retried preparation.
        self.assertNotIn("after-failure", calls)
        self.assertNotIn("reset-failed", calls)

    def test_failed_boot_preparation_is_retried_at_most_every_interval(
        self,
    ) -> None:
        result, calls, stamp = self._run_boot_preparation_guard(
            failed=True,
            prepare="return 0;",
            last_retry=str(int(__import__("time").time()) - 60),
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("prepare", calls.splitlines())
        self.assertIn("refusing to start project-host", result.stderr)

    def test_retry_never_waits_for_bootstrap_and_keeps_its_slot(self) -> None:
        # ensure holds the daemon control lock; bootstrap holds the lifecycle
        # lock and then waits for the daemon one. Waiting here would deadlock.
        import fcntl
        import time

        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(tmp)]))
        lock_path = tmp / "lock" / "bootstrap.lock"
        lock_path.parent.mkdir()
        with open(lock_path, "a") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            started = time.monotonic()
            result, calls, stamp = self._run_boot_preparation_guard(
                failed=True, prepare="return 0;", tmp=tmp
            )
            self.assertLess(time.monotonic() - started, 10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("bootstrap is running", result.stderr)
        self.assertIn("refusing to start project-host", result.stderr)
        self.assertNotIn("prepare", calls.splitlines())
        self.assertFalse(stamp.exists())
        # Once bootstrap lets go, the next ensure retries right away.
        result, calls, stamp = self._run_boot_preparation_guard(
            failed=True, prepare="return 0;", tmp=tmp
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("prepare", calls.splitlines())

    def test_no_retry_under_a_running_daemon(self) -> None:
        # Preparation removes the rootless runroot and migrates Podman
        # storage; with project-host running, ensure must keep refusing (as
        # before the retry existed) and never prepare under the daemon.
        result, calls, stamp = self._run_boot_preparation_guard(
            failed=True, prepare="return 0;", daemon_running=True
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("started", result.stdout)
        self.assertNotIn("prepare", calls.splitlines())
        self.assertNotIn("reset-failed", calls)
        self.assertIn("project-host is running; not retrying", result.stderr)
        self.assertIn("refusing to start project-host", result.stderr)
        # the retry slot is not spent: once the daemon is gone it retries
        self.assertFalse(stamp.exists())

    def test_retry_keeps_the_stamp_dir_traversable(self) -> None:
        # The stamp's dir is /run/cocalc, 0711 so the runtime user can reach
        # its rootless runroot and the project views beneath it; the retry
        # used to reset it to 0700 (install -d sets an existing dir's mode).
        for existing in (0o711, None):
            result, calls, stamp = self._run_boot_preparation_guard(
                failed=True, prepare="return 0;", stamp_dir_mode=existing
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("prepare", calls.splitlines())
            self.assertEqual(stat.S_IMODE(os.stat(stamp.parent).st_mode), 0o711)

    def test_retry_stamp_dir_is_root_owned_0711_in_the_root_script(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        retry = body.split("retry_failed_podman_boot_preparation() {", 1)[1].split(
            "\n}\n", 1
        )[0]
        self.assertIn(
            'install -d -o root -g root -m 0711 "$(dirname "${stamp}")"', retry
        )
        self.assertNotIn("-m 0700", retry)

    def test_retry_stamp_path_is_fixed_in_the_root_script(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        retry = body.split("retry_failed_podman_boot_preparation() {", 1)[1].split(
            "\n}\n", 1
        )[0]
        self.assertIn('local stamp="/run/cocalc/podman-boot-prepare-retry"', retry)
        self.assertNotIn("PODMAN_BOOT_PREPARE_RETRY_STAMP", body)
        # the daemon check comes before anything is stamped or prepared
        self.assertLess(
            retry.index("if project_host_app_running; then"),
            retry.index('echo "${now}" > "${stamp}"'),
        )

    def test_rootctl_takes_the_lifecycle_lock_before_the_daemon_lock(
        self,
    ) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        dispatch = body.split('acquire_bootstrap_lifecycle_lock\nfi\n', 1)
        self.assertEqual(len(dispatch), 2)
        self.assertIn('if [ "${cmd}" = "prepare-podman-boot" ]; then', dispatch[0][-200:])
        self.assertIn("    acquire_daemon_control_lock\n", dispatch[1][:400])

    def test_boot_preparation_has_room_for_a_busy_disk(self) -> None:
        body = Path(bootstrap.__file__).read_text(encoding="utf-8")
        prepare = body.split("prepare_podman_boot() {", 1)[1].split("\n}\n", 1)[0]
        self.assertNotIn("run_podman_as_runtime 60s", prepare)
        self.assertIn("run_podman_as_runtime 120s", prepare)
        self.assertIn(
            "ExecStart={rootctl} prepare-podman-boot\nTimeoutStartSec=600", body
        )

    def test_podman_boot_preparation_restores_project_io_policy(self) -> None:
        # io.max does not survive a reboot; without restoring it first, the
        # first project-host start failed its conformance check every boot.
        body = bootstrap.PROJECT_HOST_ROOTCTL_SCRIPT if hasattr(
            bootstrap, "PROJECT_HOST_ROOTCTL_SCRIPT"
        ) else Path(bootstrap.__file__).read_text()
        prepare = body.split("prepare_podman_boot() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn("reconcile-project-io-policy", prepare)
        self.assertIn('podman_ps_once "${runtime_dir}" "${cgroup_manager}" || return', prepare)
        self.assertIn("unable to restore project I/O policy", prepare)

    def test_environment_reconcile_only_writes_managed_env(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            events: list[str] = []
            originals = {}

            def patch(name: str, replacement) -> None:
                originals[name] = getattr(bootstrap, name)
                setattr(bootstrap, name, replacement)

            patch(
                "ensure_runtime_user",
                lambda _cfg: events.append("ensure_runtime_user"),
            )
            patch(
                "ensure_bootstrap_paths",
                lambda _cfg: events.append("ensure_bootstrap_paths"),
            )
            patch("compute_image_size", lambda _cfg: 123)
            patch(
                "write_env",
                lambda _cfg, image_size_gb: events.append(
                    f"write_env:{image_size_gb}"
                ),
            )
            patch(
                "write_bootstrap_state_files",
                lambda _cfg: events.append("write_bootstrap_state_files"),
            )
            patch(
                "start_project_host",
                lambda _cfg: self.fail(
                    "environment reconcile restarted project-host"
                ),
            )
            patch(
                "record_operation_start",
                lambda _cfg, operation: events.append(f"start:{operation}"),
            )
            patch(
                "record_operation_success",
                lambda _cfg, operation: events.append(f"success:{operation}"),
            )
            patch(
                "record_operation_failure",
                lambda _cfg, operation, error: events.append(
                    f"failure:{operation}:{error}"
                ),
            )
            patch("report_bootstrap_status", lambda *_args, **_kwargs: None)
            patch("log_line", lambda *_args, **_kwargs: None)
            try:
                result = bootstrap.run_reconcile_environment(cfg)
            finally:
                for name, original in originals.items():
                    setattr(bootstrap, name, original)

            self.assertEqual(result, 0)
            self.assertEqual(
                events,
                [
                    "start:reconcile",
                    "ensure_runtime_user",
                    "ensure_bootstrap_paths",
                    "write_env:123",
                    "write_bootstrap_state_files",
                    "success:reconcile",
                ],
            )

    def test_reconcile_mode_records_success(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            bootstrap_dir = Path(cfg.bootstrap_dir)
            bootstrap_dir.mkdir(parents=True, exist_ok=True)
            (bootstrap_dir / "bootstrap-host-facts.json").write_text(
                json.dumps(
                    {
                        "bootstrap_user": cfg.bootstrap_user,
                        "bootstrap_home": cfg.bootstrap_home,
                        "bootstrap_root": cfg.bootstrap_root,
                        "bootstrap_dir": cfg.bootstrap_dir,
                        "bootstrap_tmp": cfg.bootstrap_tmp,
                        "log_file": cfg.log_file,
                        "expected_os": cfg.expected_os,
                        "expected_arch": cfg.expected_arch,
                        "data_disk_devices": cfg.data_disk_devices,
                        "data_disk_candidates": cfg.data_disk_candidates,
                        "has_gpu": cfg.has_gpu,
                        "runtime_user": cfg.ssh_user,
                        "env_file": cfg.env_file,
                    }
                ),
                encoding="utf-8",
            )
            (bootstrap_dir / "bootstrap-desired-state.json").write_text(
                json.dumps(
                    {
                        "image_size_gb_raw": cfg.image_size_gb_raw,
                        "root_reserve_gb_raw": cfg.root_reserve_gb_raw,
                        "apt_packages": cfg.apt_packages,
                        "env_lines": cfg.env_lines,
                        "node_version": cfg.node_version,
                        "bootstrap_done_paths": [],
                        "bootstrap": {
                            "selector": cfg.bootstrap_selector,
                            "url": cfg.bootstrap_py_url,
                        },
                        "bootstrap_connection": {
                            "conat_url": None,
                            "status_url": None,
                            "bootstrap_token": None,
                            "ca_cert_path": None,
                        },
                        "project_host_bundle": {
                            "url": "",
                            "sha256": None,
                            "remote": "",
                            "root": str(Path(tmpdir) / "project-host"),
                            "dir": str(Path(tmpdir) / "project-host" / "v1"),
                            "current": str(Path(tmpdir) / "project-host" / "current"),
                        },
                        "container_runtime_bundle": {
                            "url": "",
                            "sha256": None,
                            "remote": "",
                            "root": str(Path(tmpdir) / "container-runtime"),
                            "dir": str(Path(tmpdir) / "container-runtime" / "v1"),
                            "current": str(
                                Path(tmpdir) / "container-runtime" / "current"
                            ),
                            "version": "v1",
                        },
                        "project_bundle": {
                            "url": "",
                            "sha256": None,
                            "remote": "",
                            "root": str(Path(tmpdir) / "project"),
                            "dir": str(Path(tmpdir) / "project" / "v1"),
                            "current": str(Path(tmpdir) / "project" / "current"),
                        },
                        "tools_bundle": {
                            "url": "",
                            "sha256": None,
                            "remote": "",
                            "root": str(Path(tmpdir) / "tools"),
                            "dir": str(Path(tmpdir) / "tools" / "v1"),
                            "current": str(Path(tmpdir) / "tools" / "current"),
                        },
                        "cloudflared": {"enabled": False},
                    }
                ),
                encoding="utf-8",
            )

            originals = {}
            events: list[str] = []

            def patch(name: str, replacement) -> None:
                originals[name] = getattr(bootstrap, name)
                setattr(bootstrap, name, replacement)

            patch(
                "BOOTSTRAP_LIFECYCLE_EXPORT_DIR",
                Path(tmpdir) / "bootstrap-lifecycle",
            )
            patch("ensure_runtime_user", lambda _cfg: None)
            patch("ensure_bootstrap_paths", lambda _cfg: None)
            patch("ensure_automatic_security_updates", lambda _cfg: None)
            patch("configure_daily_root_cleanup", lambda _cfg: None)
            patch("configure_host_integrity_watch", lambda _cfg: None)
            patch("configure_btrfs_scrub", lambda _cfg: None)
            patch("compute_image_size", lambda _cfg: 10)
            patch("configure_kernel_module_hardening", lambda _cfg: None)
            patch("configure_kernel_sysctl_hardening", lambda _cfg: None)
            patch("configure_kernel_key_limits", lambda _cfg: None)
            patch("configure_inotify_limits", lambda _cfg: None)
            patch("configure_journald_limits", lambda _cfg: None)
            patch("configure_rsyslog_limits", lambda _cfg: None)
            patch("ensure_cocalc_state_root", lambda _cfg: None)
            patch("install_btrfs_helper", lambda _cfg: None)
            patch("install_privileged_wrappers", lambda _cfg: None)
            patch("migrate_image_root_links", lambda _cfg: 0)
            patch("reconcile_storage_and_containment", lambda _cfg: None)
            patch("reconcile_project_network_limits", lambda _cfg: None)
            patch("reconcile_project_io_policy", lambda _cfg: None)
            patch("reconcile_host_service_cgroup", lambda _cfg: None)
            patch("ensure_cocalc_mount", lambda _cfg: None)
            patch("ensure_btrfs_data", lambda _cfg: None)
            patch("ensure_subuids", lambda _cfg: None)
            patch("configure_podman", lambda _cfg: events.append("configure_podman"))
            patch("verify_runtime_user_contract", lambda _cfg: None)
            patch("write_env", lambda _cfg, _size: events.append("write_env"))
            patch("ensure_runtime_user_manager", lambda _cfg: None)
            patch("configure_runtime_shell_env", lambda _cfg: None)
            patch("setup_master_conat_token", lambda _cfg: None)
            patch(
                "extract_bundle",
                lambda _cfg, bundle: (
                    events.append(f"extract:{bundle.root}"),
                    bundle,
                )[1],
            )
            patch("install_privileged_tool_binaries", lambda _cfg, _bundle: None)
            patch("install_node", lambda _cfg: None)
            patch("install_node_runtime_libs", lambda _cfg: None)
            patch("configure_node_bind_service_capability", lambda _cfg: None)
            patch("write_wrapper", lambda _cfg: None)
            patch("write_helpers", lambda _cfg: None)
            patch("configure_runtime_sudoers", lambda _cfg: None)
            patch("verify_runtime_sudoers", lambda _cfg: None)
            patch("configure_cloudflared_with_options", lambda _cfg, install_package=False: None)
            patch("configure_critical_service_oom_protection", lambda _cfg: None)
            patch("configure_autostart", lambda _cfg: None)
            patch("start_project_host", lambda _cfg: events.append("start_project_host"))
            patch("report_bootstrap_status", lambda _cfg, _status, _message=None: None)

            try:
                result = bootstrap.main(
                    ["reconcile", "--bootstrap-dir", str(bootstrap_dir)]
                )
            finally:
                for name, original in originals.items():
                    setattr(bootstrap, name, original)

            self.assertEqual(result, 0)
            self.assertLess(
                events.index(f"extract:{Path(tmpdir) / 'container-runtime'}"),
                events.index("configure_podman"),
            )
            self.assertLess(events.index("write_env"), events.index("start_project_host"))
            state = json.loads(
                (Path(cfg.bootstrap_dir) / "bootstrap-state.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(state["last_reconcile_result"], "success")


class GpuBootstrapTest(unittest.TestCase):
    def test_nvidia_cdi_normalizer_downgrades_podman4_incompatible_fields(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            script = Path(tmpdir) / "normalize.py"
            spec = Path(tmpdir) / "nvidia.yaml"
            script.write_text(bootstrap.NVIDIA_CDI_NORMALIZER_SCRIPT, encoding="utf-8")
            spec.write_text(
                """---
cdiVersion: 0.7.0
kind: nvidia.com/gpu
devices:
    - name: "0"
      containerEdits:
        deviceNodes:
            - path: /dev/nvidia0
              major: 195
              fileMode: 438
              permissions: rwm
        additionalGids:
            - 44
            - 992
    - name: all
      containerEdits:
        hooks:
            - hookName: createContainer
              path: /usr/bin/nvidia-cdi-hook
        additionalGids:
            - 44
""",
                encoding="utf-8",
            )

            subprocess.run(["python3", str(script), str(spec)], check=True)

            normalized = spec.read_text(encoding="utf-8")
            self.assertIn("cdiVersion: 0.5.0", normalized)
            self.assertNotIn("additionalGids", normalized)
            self.assertIn("path: /dev/nvidia0", normalized)
            self.assertIn("hookName: createContainer", normalized)

    def test_install_gpu_support_allows_held_nvidia_toolkit_upgrade(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), has_gpu=True)
            recorded = []

            original_apt_run = bootstrap.apt_run
            original_run_cmd = bootstrap.run_cmd
            original_run_best_effort = bootstrap.run_best_effort
            original_write_text = bootstrap.Path.write_text
            original_chmod = bootstrap.os.chmod
            original_preserve = bootstrap.preserve_newer_nvidia_toolkit
            try:
                bootstrap.preserve_newer_nvidia_toolkit = lambda _cfg: False
                bootstrap.apt_run = (
                    lambda _cfg, args, desc, **kwargs: recorded.append((args, desc))
                )
                bootstrap.run_cmd = (
                    lambda _cfg, args, desc, **kwargs: recorded.append((args, desc))
                )
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc: recorded.append((args, desc))
                )
                bootstrap.Path.write_text = lambda self, _data, encoding="utf-8": 0
                bootstrap.os.chmod = lambda *_args, **_kwargs: None
                bootstrap.install_gpu_support(cfg)
            finally:
                bootstrap.apt_run = original_apt_run
                bootstrap.run_cmd = original_run_cmd
                bootstrap.run_best_effort = original_run_best_effort
                bootstrap.Path.write_text = original_write_text
                bootstrap.os.chmod = original_chmod
                bootstrap.preserve_newer_nvidia_toolkit = original_preserve

            self.assertIn(
                (
                    ["/usr/local/sbin/cocalc-nvidia-cdi-normalize"],
                    "normalize nvidia cdi for podman",
                ),
                recorded,
            )
            self.assertIn(
                (
                    [
                        "apt-get",
                        "-y",
                        "--allow-change-held-packages",
                        "install",
                        "nvidia-container-toolkit",
                    ],
                    "install nvidia-container-toolkit",
                ),
                recorded,
            )


class NvidiaToolkitVersionTest(unittest.TestCase):
    def test_version_selection(self):
        for installed, candidate, compare_code, expected in [
            ("(none)", "1.18.0-1", 1, False),
            ("1.17.0-1", "1.18.0-1", 1, False),
            ("1.18.0-1", "1.18.0-1", 1, False),
            ("1.18.0-1", "1.17.0-1", 0, True),
            ("1.18.0-1", "(none)", 1, True),
        ]:
            with self.subTest(installed=installed, candidate=candidate), tempfile.TemporaryDirectory() as tmpdir:
                def run(_cfg, args, _desc, **kwargs):
                    if args[0] == "apt-cache":
                        return subprocess.CompletedProcess(args, 0, f"Installed: {installed}\nCandidate: {candidate}\n")
                    return subprocess.CompletedProcess(args, compare_code if args[0] == "dpkg" else 0, "")
                with mock.patch.object(bootstrap, "run_cmd", side_effect=run) as command:
                    self.assertEqual(bootstrap.preserve_newer_nvidia_toolkit(make_cfg(tmpdir)), expected)
                    self.assertEqual(any(call.args[1] == ["nvidia-ctk", "--version"] for call in command.call_args_list), expected)

    def test_unknown_policy_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(
            bootstrap, "run_cmd", return_value=subprocess.CompletedProcess([], 0, "")
        ):
            with self.assertRaisesRegex(RuntimeError, "unable to determine"):
                bootstrap.preserve_newer_nvidia_toolkit(make_cfg(tmpdir))


class AptBootstrapTest(unittest.TestCase):
    def test_disable_unattended_only_stops_automatic_apt_units(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            recorded = []
            original_run_best_effort = bootstrap.run_best_effort
            try:
                bootstrap.run_best_effort = (
                    lambda _cfg, args, desc, **kwargs: recorded.append(
                        (args, desc, kwargs)
                    )
                )
                bootstrap.disable_unattended(cfg)
            finally:
                bootstrap.run_best_effort = original_run_best_effort

            self.assertEqual(len(recorded), 1)
            self.assertEqual(recorded[0][0][0:2], ["systemctl", "stop"])
            self.assertEqual(recorded[0][2]["timeout"], bootstrap.APT_LOCK_TIMEOUT_S)
            flattened = " ".join(recorded[0][0])
            self.assertNotIn("pkill", flattened)
            self.assertNotIn("remove", flattened)

    def test_ensure_automatic_security_updates_is_strict(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            config_path = Path(tmpdir) / "52cocalc-periodic"
            helper_path = Path(tmpdir) / "cocalc-security-update"
            service_path = Path(tmpdir) / "cocalc-security-updates.service"
            timer_path = Path(tmpdir) / "cocalc-security-updates.timer"
            status_dir = Path(tmpdir) / "security-update-status"
            recorded = []
            originals = {
                "apt_run": bootstrap.apt_run,
                "run_cmd": bootstrap.run_cmd,
                "reconcile": bootstrap.reconcile_gce_ubuntu_apt_sources,
                "which": bootstrap.shutil.which,
            }
            try:
                bootstrap.reconcile_gce_ubuntu_apt_sources = (
                    lambda _cfg: recorded.append(("reconcile",))
                )
                bootstrap.apt_run = (
                    lambda _cfg, args, desc, retries, timeout: recorded.append(
                        ("apt", args, desc, retries, timeout)
                    )
                )
                bootstrap.run_cmd = (
                    lambda _cfg, args, desc, **kwargs: recorded.append(
                        ("command", args, desc, kwargs)
                    )
                    or subprocess.CompletedProcess(args, 0, stdout="")
                )
                bootstrap.shutil.which = lambda command: (
                    "/usr/bin/unattended-upgrade"
                    if command == "unattended-upgrade"
                    else None
                )
                bootstrap.ensure_automatic_security_updates(
                    cfg,
                    config_path=config_path,
                    helper_path=helper_path,
                    service_path=service_path,
                    timer_path=timer_path,
                    status_dir=status_dir,
                )
            finally:
                bootstrap.apt_run = originals["apt_run"]
                bootstrap.run_cmd = originals["run_cmd"]
                bootstrap.reconcile_gce_ubuntu_apt_sources = originals["reconcile"]
                bootstrap.shutil.which = originals["which"]

            self.assertEqual(recorded[0], ("reconcile",))
            apt_calls = [entry for entry in recorded if entry[0] == "apt"]
            self.assertEqual(len(apt_calls), 2)
            self.assertEqual(apt_calls[0][1][-1], "update")
            self.assertEqual(apt_calls[1][1][-2:], ["install", "unattended-upgrades"])
            self.assertIn(
                f"DPkg::Lock::Timeout={bootstrap.APT_LOCK_TIMEOUT_S}",
                apt_calls[0][1],
            )
            self.assertEqual(
                config_path.read_text(encoding="utf-8"),
                bootstrap.AUTOMATIC_SECURITY_UPDATES_CONFIG,
            )
            self.assertTrue(helper_path.stat().st_mode & 0o100)
            self.assertIn("unattended-upgrade --verbose", helper_path.read_text())
            subprocess.run(["bash", "-n", str(helper_path)], check=True)
            self.assertIn(
                str(status_dir),
                helper_path.read_text(),
            )
            self.assertIn(
                f"ExecStart={helper_path}",
                service_path.read_text(),
            )
            self.assertIn("FixedRandomDelay=true", timer_path.read_text())
            command_args = [entry[1] for entry in recorded if entry[0] == "command"]
            self.assertIn(
                [
                    "systemctl",
                    "disable",
                    "--now",
                    "apt-daily.timer",
                    "apt-daily-upgrade.timer",
                ],
                command_args,
            )
            self.assertIn(
                [
                    "systemctl",
                    "enable",
                    "--now",
                    "cocalc-security-updates.timer",
                ],
                command_args,
            )
            self.assertIn(
                ["systemctl", "is-active", "cocalc-security-updates.timer"],
                command_args,
            )

    def test_configure_daily_root_cleanup_uses_only_allowlisted_caches(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            helper_path = Path(tmpdir) / "cocalc-root-cleanup"
            service_path = Path(tmpdir) / "cocalc-root-cleanup.service"
            timer_path = Path(tmpdir) / "cocalc-root-cleanup.timer"
            status_dir = Path(tmpdir) / "root-cleanup-status"
            recorded = []
            original_run_cmd = bootstrap.run_cmd
            try:
                bootstrap.run_cmd = (
                    lambda _cfg, args, desc, **kwargs: recorded.append(
                        (args, desc, kwargs)
                    )
                    or subprocess.CompletedProcess(args, 0, stdout="")
                )
                bootstrap.configure_daily_root_cleanup(
                    cfg,
                    helper_path=helper_path,
                    service_path=service_path,
                    timer_path=timer_path,
                    status_dir=status_dir,
                )
            finally:
                bootstrap.run_cmd = original_run_cmd

            script = helper_path.read_text(encoding="utf-8")
            subprocess.run(["bash", "-n", str(helper_path)], check=True)
            subprocess.run([str(helper_path), "--dry-run"], check=True)
            status = json.loads(
                (status_dir / "status.json").read_text(encoding="utf-8")
            )
            self.assertEqual(status["result"], "dry-run")
            self.assertIn("/var/lib/snapd/cache", script)
            self.assertIn("apt-get clean", script)
            self.assertIn("journalctl --vacuum-size=200M", script)
            self.assertIn(
                "/run/lock/cocalc-privileged-rustic-cache.lock", script
            )
            self.assertIn("/root/.cache/rustic", script)
            self.assertIn("--dry-run", script)
            self.assertIn('LOCK_FILE="$STATUS_DIR/cleanup.lock"', script)
            self.assertNotIn("/opt/cocalc/tools/releases", script)
            self.assertNotIn("/mnt/cocalc", script)
            self.assertIn(f"ExecStart={helper_path}", service_path.read_text())
            self.assertIn("FixedRandomDelay=true", timer_path.read_text())
            command_args = [entry[0] for entry in recorded]
            self.assertIn(
                ["systemctl", "enable", "--now", "cocalc-root-cleanup.timer"],
                command_args,
            )

    def test_reconcile_gce_ubuntu_apt_sources_rewrites_security_to_gce_mirror(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            sources = Path(tmpdir) / "ubuntu.sources"
            sources.write_text(
                """Types: deb
URIs: http://us-south1-c.gce.clouds.archive.ubuntu.com/ubuntu/
Suites: noble noble-updates noble-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu
Suites: noble-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
""",
                encoding="utf-8",
            )

            bootstrap.reconcile_gce_ubuntu_apt_sources(cfg, [sources])

            self.assertIn(
                "URIs: http://us-south1-c.gce.clouds.archive.ubuntu.com/ubuntu",
                sources.read_text(encoding="utf-8"),
            )
            self.assertNotIn(
                "security.ubuntu.com/ubuntu",
                sources.read_text(encoding="utf-8"),
            )

    def test_apt_update_install_reconciles_gce_ubuntu_sources_before_update(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), apt_packages=["curl", "git"])
            recorded = []

            original_apt_run = bootstrap.apt_run
            original_reconcile = bootstrap.reconcile_gce_ubuntu_apt_sources
            try:
                bootstrap.reconcile_gce_ubuntu_apt_sources = (
                    lambda _cfg: recorded.append(("reconcile",))
                )
                bootstrap.apt_run = (
                    lambda _cfg, args, desc, retries, timeout: recorded.append(
                        (args, desc, retries, timeout)
                    )
                )
                bootstrap.apt_update_install(cfg)
            finally:
                bootstrap.apt_run = original_apt_run
                bootstrap.reconcile_gce_ubuntu_apt_sources = original_reconcile

            self.assertEqual(recorded[0], ("reconcile",))

    def test_apt_update_install_uses_more_tolerant_network_timeouts(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir), apt_packages=["curl", "git"], node_version="24.15.0"
            )
            recorded = []

            original_apt_run = bootstrap.apt_run
            try:
                bootstrap.apt_run = (
                    lambda _cfg, args, desc, retries, timeout: recorded.append(
                        (args, desc, retries, timeout)
                    )
                )
                bootstrap.apt_update_install(cfg)
            finally:
                bootstrap.apt_run = original_apt_run

            self.assertEqual(
                recorded[0],
                (
                    [
                        "apt-get",
                        "-y",
                        "-o",
                        "Acquire::ForceIPv4=true",
                        "-o",
                        f"Acquire::Retries={bootstrap.APT_RETRIES}",
                        "-o",
                        f"Acquire::http::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"Acquire::https::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"Acquire::ftp::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"DPkg::Lock::Timeout={bootstrap.APT_LOCK_TIMEOUT_S}",
                        "update",
                    ],
                    "apt-get update",
                    bootstrap.APT_RETRIES,
                    bootstrap.APT_UPDATE_TIMEOUT_S,
                ),
            )
            self.assertEqual(
                recorded[1],
                (
                    [
                        "apt-get",
                        "-y",
                        "-o",
                        "Acquire::ForceIPv4=true",
                        "-o",
                        f"Acquire::Retries={bootstrap.APT_RETRIES}",
                        "-o",
                        f"Acquire::http::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"Acquire::https::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"Acquire::ftp::Timeout={bootstrap.APT_ACQUIRE_TIMEOUT_S}",
                        "-o",
                        f"DPkg::Lock::Timeout={bootstrap.APT_LOCK_TIMEOUT_S}",
                        "--no-install-recommends",
                        "install",
                        "curl",
                        "git",
                    ],
                    "apt-get install",
                    bootstrap.APT_RETRIES,
                    bootstrap.APT_INSTALL_TIMEOUT_S,
                ),
            )

    def test_apt_update_install_adds_node26_runtime_library(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(make_cfg(tmpdir), apt_packages=["curl"], node_version="26.2.0")
            recorded = []

            original_apt_run = bootstrap.apt_run
            try:
                bootstrap.apt_run = (
                    lambda _cfg, args, desc, retries, timeout: recorded.append(
                        (args, desc, retries, timeout)
                    )
                )
                bootstrap.apt_update_install(cfg)
            finally:
                bootstrap.apt_run = original_apt_run

            self.assertIn("curl", recorded[1][0])
            self.assertIn("libatomic1", recorded[1][0])
            self.assertEqual(recorded[1][0].count("libatomic1"), 1)

    def test_apt_update_install_deduplicates_node_runtime_library(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = replace(
                make_cfg(tmpdir),
                apt_packages=["curl", "libatomic1"],
                node_version="26.2.0",
            )

            self.assertEqual(
                bootstrap.effective_apt_packages(cfg),
                ["curl", "libatomic1"],
            )


class StarInstallScriptTest(unittest.TestCase):
    @staticmethod
    def script(name: str) -> str:
        src_root = Path(__file__).resolve().parents[4]
        return (src_root / "scripts" / name).read_text(encoding="utf-8")

    def test_privileged_tools_are_snapshotted_before_install(self) -> None:
        script = self.script("star/install-from-tarball.sh")
        snapshot_body = script.split("snapshot_mutable_state() {", 1)[1].split(
            "\n}", 1
        )[0]
        self.assertIn("snapshot_path /usr/local/libexec/cocalc-bees", snapshot_body)
        self.assertIn("snapshot_path /usr/local/libexec/cocalc-rustic", snapshot_body)
        self.assertLess(
            script.index("\nsnapshot_mutable_state\n"),
            script.index('install_privileged_runtime_tools "$tmp_release/source/src"'),
        )

    def test_privileged_tools_are_restored_after_failed_install(self) -> None:
        script = self.script("star/install-from-tarball.sh")
        restore_body = script.split("restore_mutable_state() {", 1)[1].split(
            "\n}", 1
        )[0]
        self.assertIn("restore_path /usr/local/libexec/cocalc-bees", restore_body)
        self.assertIn("restore_path /usr/local/libexec/cocalc-rustic", restore_body)

    def test_registration_requires_a_post_restart_heartbeat(self) -> None:
        script = self.script("star-poc/bootstrap-star-poc.sh")
        self.assertLess(
            script.index('project_host_restart_at="$(date -u'),
            script.index("systemctl restart cocalc-star-project-host"),
        )
        self.assertIn("last_seen >= :'restart_at'::timestamptz", script)



class ManagedProjectJobOutputRelayTest(unittest.TestCase):
    def helper(self):
        namespace = {"__name__": "managed_project_job_helper_test"}
        exec(bootstrap.MANAGED_PROJECT_JOB_HELPER, namespace)
        return namespace

    def small_pipe(self):
        import fcntl
        read_fd, write_fd = os.pipe()
        fcntl.fcntl(write_fd, 1031, 4096)  # F_SETPIPE_SZ
        os.set_blocking(write_fd, False)
        self.addCleanup(lambda: [os.close(fd) for fd in (read_fd, write_fd)])
        return read_fd, write_fd

    def test_fast_output_to_a_slow_runtime_is_delivered_intact(self) -> None:
        import base64
        import threading
        ns = self.helper()
        read_fd, write_fd = self.small_pipe()
        relay = ns["OutputRelay"](write_fd)
        received = bytearray()
        done = threading.Event()

        def slow_runtime():
            while True:
                chunk = os.read(read_fd, 1024)
                if not chunk:
                    break
                received.extend(chunk)
                if b'"exit"' in received[-64:]:
                    break
                time.sleep(0.0005)
            done.set()

        reader = threading.Thread(target=slow_runtime, daemon=True)
        reader.start()
        # 2 MB of one-line output, as from grep matching minified bundles:
        # far more than the old 256 KB transport limit.
        line = (b"x" * (2 * 1024 * 1024 - 1)) + b"\n"
        peak = 0
        until = time.monotonic() + 60
        for i in range(0, len(line), 4096):
            relay.wait_below_high_water(until)
            relay.emit({"type": "output", "stream": "stdout",
                        "data": base64.b64encode(line[i:i + 4096]).decode("ascii")})
            peak = max(peak, len(relay.pending))
            relay.flush()
        relay.emit({"type": "exit", "code": 0, "cleanup": True})
        while relay.pending:
            relay.wait_below_high_water(until)
            relay.flush()
            time.sleep(0.001)
        self.assertTrue(done.wait(30))
        frames = [json.loads(frame) for frame in received.decode().splitlines()]
        self.assertEqual(frames[-1], {"type": "exit", "code": 0, "cleanup": True})
        output = b"".join(base64.b64decode(frame["data"]) for frame in frames[:-1])
        self.assertEqual(output, line)
        # Queued frames stay bounded by the high-water mark plus one frame.
        self.assertLess(peak, ns["OUTPUT_HIGH_WATER"] + 8 * 1024)

    def test_a_runtime_that_never_reads_fails_after_the_deadline(self) -> None:
        ns = self.helper()
        _, write_fd = self.small_pipe()
        relay = ns["OutputRelay"](write_fd)
        while not relay.full:
            relay.emit({"type": "output", "stream": "stdout", "data": "A" * 4096})
            relay.flush()
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "job output transport stalled"):
            relay.wait_below_high_water(time.monotonic() + 0.3)
        self.assertLess(time.monotonic() - started, 5)

    def test_supervisor_stops_reading_command_output_while_the_runtime_lags(self) -> None:
        source = bootstrap.MANAGED_PROJECT_JOB_HELPER
        loop = source[source.index("while not stopped:"):source.index("if stopped:\n            result = 130")]
        paused = loop[loop.index("if relay.full:"):loop.index("else:")]
        # While paused only the lease (fd 0) is read; output pipes are not.
        self.assertIn("select.select([0], [relay.fd], [], 0.05)", paused)
        self.assertNotIn("sel.select", paused)
        self.assertNotIn("emit_output", paused)
        self.assertNotIn("256 * 1024", source)



class ToolsArtifactLockTest(unittest.TestCase):
    """The tools lock bootstrap (root) takes in a directory the runtime user
    may own: nothing in it is followed or changed by path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "tools"
        self.root.mkdir()
        self.lock = self.root / ".artifact.lock"
        timeout = mock.patch.object(bootstrap, "bootstrap_lock_timeout_seconds", return_value=1)
        timeout.start()
        self.addCleanup(timeout.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def hold(self):
        with bootstrap.tools_artifact_lock(str(self.root)):
            probe = subprocess.run(["flock", "-n", str(self.lock), "true"])
            self.assertEqual(probe.returncode, 1)  # held

    def test_a_valid_lock_is_kept_and_held(self) -> None:
        self.lock.write_text("")
        self.lock.chmod(0o644)
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertEqual(self.lock.stat().st_ino, inode)

    def test_a_planted_symlink_is_replaced_never_followed(self) -> None:
        outside = self.base / "shadow"
        outside.write_text("secret")
        outside.chmod(0o640)
        os.symlink(outside, self.lock)
        self.hold()
        self.assertEqual(oct(outside.stat().st_mode & 0o777), "0o640")
        self.assertEqual(outside.read_text(), "secret")
        info = self.lock.lstat()
        self.assertTrue(stat.S_ISREG(info.st_mode))
        self.assertEqual(info.st_uid, os.geteuid())
        self.assertEqual(oct(info.st_mode & 0o777), "0o644")
        # a dangling symlink, too (O_CREAT never follows it)
        self.lock.unlink()
        os.symlink(self.base / "created-by-root", self.lock)
        self.hold()
        self.assertFalse((self.base / "created-by-root").exists())

    def test_a_lock_others_may_write_is_replaced(self) -> None:
        self.lock.write_text("")
        self.lock.chmod(0o666)
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertNotEqual(self.lock.stat().st_ino, inode)
        self.assertEqual(oct(self.lock.stat().st_mode & 0o777), "0o644")
        # a hard link to it elsewhere counts as not ours either
        os.link(self.lock, self.base / "elsewhere")
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertNotEqual(self.lock.stat().st_ino, inode)

    def test_a_symlinked_tools_root_is_refused(self) -> None:
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()
        os.symlink(elsewhere, self.base / "linked")
        with self.assertRaises(RuntimeError):
            with bootstrap.tools_artifact_lock(str(self.base / "linked")):
                pass
        self.assertFalse((elsewhere / ".artifact.lock").exists())

    def test_a_replant_during_replacement_fails_closed(self) -> None:
        outside = self.base / "shadow"
        outside.write_text("secret")
        outside.chmod(0o640)
        os.symlink(outside, self.lock)
        original = bootstrap._replace_tools_lock

        def replace_then_replant(dirfd):
            original(dirfd)
            self.lock.unlink()
            os.symlink(outside, self.lock)

        with mock.patch.object(bootstrap, "_replace_tools_lock", replace_then_replant):
            with self.assertRaises(RuntimeError):
                with bootstrap.tools_artifact_lock(str(self.root)):
                    self.fail("extracted without a valid lock")
        self.assertEqual(oct(outside.stat().st_mode & 0o777), "0o640")
        self.assertEqual(outside.read_text(), "secret")


class ProjectRuntimeUidBlockTest(unittest.TestCase):
    def setUp(self) -> None:
        original = bootstrap.resolve_runtime_user_identity
        bootstrap.resolve_runtime_user_identity = lambda _cfg: (2000, 2000)
        self.addCleanup(setattr, bootstrap, "resolve_runtime_user_identity", original)
        self.cfg = make_cfg(tempfile.mkdtemp())

    def test_block_is_far_from_useradd_and_container_ranges(self) -> None:
        start, length = bootstrap.PROJECT_RUNTIME_UID_BLOCK
        self.assertEqual((start, length), (1 << 30, 65536))
        self.assertEqual(bootstrap.PROJECT_RUNTIME_SEPARATE_UID, start)
        for range_start, range_length in bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES:
            self.assertLessEqual(range_start + range_length, start)

    def test_separate_mode_appends_exactly_one_trailing_extent(self) -> None:
        keep = bootstrap.expected_runtime_userns_map(self.cfg)
        separate_cfg = replace(self.cfg, project_runtime_uid_mode="separate")
        self.assertEqual(
            bootstrap.runtime_subid_ranges(separate_cfg),
            (*bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES, bootstrap.PROJECT_RUNTIME_UID_BLOCK),
        )
        separate = bootstrap.expected_runtime_userns_map(separate_cfg)
        for before, after in zip(keep, separate):
            self.assertEqual(after[:-1], before)
            self.assertEqual(len(after), len(before) + 1)
        # every existing inner id stays put; the block comes after them
        self.assertEqual(separate[0][-1], "4194305 1073741824 65536")
        self.assertEqual(
            bootstrap.expected_runtime_user_contract(separate_cfg)["subuid_ranges"][-1],
            "1073741824:65536",
        )
        self.assertTrue(bootstrap.runtime_userns_map_has_project_uid_block(separate[0]))
        self.assertFalse(bootstrap.runtime_userns_map_has_project_uid_block(keep[0]))

    def test_parse_mode(self) -> None:
        self.assertEqual(bootstrap.parse_project_runtime_uid_mode(None), "keep-id")
        self.assertEqual(bootstrap.parse_project_runtime_uid_mode("separate"), "separate")
        with mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            self.assertEqual(
                bootstrap.parse_project_runtime_uid_mode("separate-per-project"), "invalid"
            )
        self.assertIn("invalid project runtime uid mode", err.getvalue())
        self.assertNotIn("separate-per-project", err.getvalue())

    def test_invalid_mode_keeps_the_block(self) -> None:
        # project-host refuses starts on an invalid mode; the allocation stays
        # the strictest one, so fixing the typo needs no reboot
        invalid_cfg = replace(self.cfg, project_runtime_uid_mode="invalid")
        self.assertEqual(
            bootstrap.runtime_subid_ranges(invalid_cfg),
            (*bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES, bootstrap.PROJECT_RUNTIME_UID_BLOCK),
        )

    def test_local_env_file_sets_the_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            env_file = Path(tmpdir) / "project-host.env"
            local = Path(tmpdir) / "project-host.local.env"
            mode = bootstrap.effective_project_runtime_uid_mode
            self.assertEqual(mode(None, str(env_file)), "keep-id")
            self.assertEqual(mode("separate", str(env_file)), "separate")
            local.write_text("COCALC_PROJECT_RUNTIME_UID_MODE=separate\n", encoding="utf-8")
            self.assertEqual(mode(None, str(env_file)), "separate")
            local.write_text("COCALC_PROJECT_RUNTIME_UID_MODE=keep-id\n", encoding="utf-8")
            self.assertEqual(mode("separate", str(env_file)), "keep-id")
            local.write_text("COCALC_PROJECT_RUNTIME_UID_MODE=sideways\n", encoding="utf-8")
            with mock.patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(mode("separate", str(env_file)), "invalid")

    def check_contract(self, cfg, live_ranges) -> None:
        desired = bootstrap.expected_runtime_user_contract(cfg)
        uid_map, gid_map = bootstrap.expected_runtime_userns_map(cfg, live_ranges)
        installed = {
            **desired,
            "uid_map": uid_map,
            "gid_map": gid_map,
            "fingerprint": bootstrap.runtime_userns_map_fingerprint(uid_map, gid_map),
        }
        original = bootstrap.read_current_runtime_user_contract
        bootstrap.read_current_runtime_user_contract = lambda _cfg: installed
        try:
            bootstrap.verify_runtime_user_contract(cfg)
        finally:
            bootstrap.read_current_runtime_user_contract = original

    def test_contract_accepts_live_map_with_or_without_the_block(self) -> None:
        base = bootstrap.PROJECT_HOST_RUNTIME_SUBID_RANGES
        block = bootstrap.PROJECT_RUNTIME_UID_BLOCK
        for mode in ("keep-id", "separate"):
            cfg = replace(self.cfg, project_runtime_uid_mode=mode)
            # the namespace predates a changed allocation until the next reboot
            self.check_contract(cfg, base)
            self.check_contract(cfg, (*base, block))
            with self.assertRaisesRegex(RuntimeError, "contract mismatch"):
                self.check_contract(cfg, (*base, (block[0], 4096)))
            with self.assertRaisesRegex(RuntimeError, "contract mismatch"):
                self.check_contract(cfg, (block, *base))

    def test_overlapping_entries_are_reported(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "subuid"
            path.write_text(
                "ubuntu:100000:65536\n"
                "cocalc-host:231072:65536\n"
                "cocalc-host:1073741824:65536\n"
                "later:1073770000:65536\n"
                "below:1073676288:65536\n",
                encoding="utf-8",
            )
            self.assertEqual(
                bootstrap.project_uid_block_overlaps(path, "cocalc-host"),
                ["later:1073770000:65536"],
            )

    def test_appending_the_block_keeps_both_existing_lines(self) -> None:
        separate_cfg = replace(self.cfg, project_runtime_uid_mode="separate")
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "subuid"
            path.write_text(
                "ubuntu:100000:65536\n"
                "cocalc-host:231072:65536\n"
                "cocalc-host:327680:4128768\n"
                "other:5000000:65536\n",
                encoding="utf-8",
            )
            ranges = bootstrap.runtime_subid_ranges(separate_cfg)
            self.assertTrue(bootstrap.ensure_exact_subid_file(path, "cocalc-host", ranges))
            # other users kept, both runtime lines kept in order, block last
            self.assertEqual(
                path.read_text(encoding="utf-8").splitlines(),
                [
                    "ubuntu:100000:65536",
                    "other:5000000:65536",
                    "cocalc-host:231072:65536",
                    "cocalc-host:327680:4128768",
                    "cocalc-host:1073741824:65536",
                ],
            )
            _raw, entries = bootstrap.parse_subid_entries(path)
            self.assertEqual(
                [(start, length) for name, start, length in entries if name == "cocalc-host"],
                list(ranges),
            )
            self.assertFalse(bootstrap.ensure_exact_subid_file(path, "cocalc-host", ranges))

    def test_login_defs_pins_subid_max_below_the_block(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "login.defs"
            path.write_text("UMASK 022\nSUB_UID_MAX 2000000000\n", encoding="utf-8")
            self.assertTrue(bootstrap.ensure_login_defs_subid_max(path))
            self.assertEqual(
                path.read_text(encoding="utf-8"),
                "UMASK 022\nSUB_UID_MAX 600100000\nSUB_GID_MAX 600100000\n",
            )
            self.assertFalse(bootstrap.ensure_login_defs_subid_max(path))
            path.write_text("SUB_UID_MAX 500000\nSUB_GID_MAX 700000\n", encoding="utf-8")
            self.assertFalse(bootstrap.ensure_login_defs_subid_max(path))


def stat_mode(path) -> int:
    return os.stat(path).st_mode & 0o7777


class ProjectViewHelperTest(unittest.TestCase):
    PROJECT = "11111111-2222-4333-8444-555555555555"

    def setUp(self) -> None:
        self.ns = {"__name__": "runtime_storage_path_helper_test"}
        exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, self.ns)
        self.ns["runtime_ids"] = lambda: (2000, 2000)
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.views = self.tmp / "views"
        self.views.mkdir()
        self.ns["PROJECT_VIEW_ROOT"] = str(self.views)
        O_PATH = self.ns["O_PATH"]

        def open_view_root(_gid, create=True):
            return os.open(self.views, O_PATH | os.O_DIRECTORY)

        def ensure_view_dir(parentfd, name, _gid, mode=0o710):
            os.makedirs(f"/proc/self/fd/{parentfd}/{name}", exist_ok=True)
            return os.open(f"/proc/self/fd/{parentfd}/{name}", O_PATH | os.O_DIRECTORY)

        # creating root-owned dirs needs root; the real ones are tested below
        self.ns["open_view_root"] = open_view_root
        self.ns["ensure_view_dir"] = ensure_view_dir
        self.ns["view_mountpoints"] = lambda: []
        self.ns["PROJECT_VIEW_LOCK"] = str(self.tmp / "views.lock")
        # no real mounts here; the direction check has its own test
        self.ns["verify_view"] = lambda *_args: None
        self.data = self.tmp / "mnt"
        (self.data / f"project-{self.PROJECT}").mkdir(parents=True)
        (self.data / "data/tmp/cocalc-project-secrets" / self.PROJECT).mkdir(parents=True)
        self.allowed = {str(self.data)}

    def mount(self, kind, source, uid="1073741824"):
        return self.ns["run_project_view"](
            [
                "project-view-mount",
                "--project", self.PROJECT,
                "--kind", kind,
                "--uid", uid,
                "--source-root", "/mnt/cocalc",
                "--source-path", source,
            ],
            allowed_roots=self.allowed,
        )

    def test_idmap_maps_only_the_runtime_ids(self) -> None:
        self.assertEqual(
            self.ns["project_view_idmap"](2000, 2001, 1073741824),
            "u:0:0:2000 u:2000:1073741824:1 u:2001:2001:1073739823 "
            "u:1073741825:1073741825:3221225470 "
            "g:0:0:2001 g:2001:1073741824:1 g:2002:2002:1073739822 "
            "g:1073741825:1073741825:3221225470",
        )

    def test_view_uid_must_be_in_the_block(self) -> None:
        validate = self.ns["validate_view_uid"]
        self.assertEqual(validate("1073741824"), 1073741824)
        self.assertEqual(validate("1073807359"), 1073807359)
        for bad in ("1073807360", "2000", "0", "01073741824", "-1", "1e9", "", "1073741824 "):
            with self.assertRaises(ValueError):
                validate(bad)

    def test_mount_binds_the_kind_source_idmapped(self) -> None:
        self.ns["PROJECT_VIEW_KINDS"] = {
            kind: ((str(self.data), template), ro)
            for kind, ((_root, template), ro) in self.ns["PROJECT_VIEW_KINDS"].items()
        }

        def mount(kind, source):
            self.ns["run_project_view"](
                [
                    "project-view-mount",
                    "--project", self.PROJECT,
                    "--kind", kind,
                    "--uid", "1073741824",
                    "--source-root", str(self.data),
                    "--source-path", source,
                ],
                allowed_roots=self.allowed,
            )

        with mock.patch.object(self.ns["subprocess"], "run") as run:
            mount("home", f"project-{self.PROJECT}")
            mount("secrets", f"data/tmp/cocalc-project-secrets/{self.PROJECT}")
        calls = [call.args[0] for call in run.call_args_list]
        home, secrets = (args for args in calls if "--bind" in args)
        self.assertEqual(home[:3], ["/bin/mount", "--bind", "-o"])
        self.assertTrue(home[3].startswith("X-mount.idmap=u:0:0:2000 u:2000:1073741824:1 "))
        self.assertTrue(home[3].endswith(",nosuid,nodev"))
        self.assertTrue(secrets[3].endswith(",nosuid,nodev,ro"))
        # every view is made private right after its bind
        self.assertEqual([args[1] for args in calls], ["--bind", "--make-private"] * 2)
        for args in (home, secrets):
            self.assertRegex(args[4], r"^/proc/self/fd/[0-9]+$")
            self.assertRegex(args[5], r"^/proc/self/fd/[0-9]+$")
        self.assertTrue((self.views / self.PROJECT / "home").is_dir())

    def test_mount_refuses_other_sources_kinds_and_ids(self) -> None:
        with mock.patch.object(self.ns["subprocess"], "run") as run:
            for kind, source in (
                ("home", "data"),
                ("home", "project-99999999-2222-4333-8444-555555555555"),
                ("secrets", f"project-{self.PROJECT}"),
                ("rootfs", f"project-{self.PROJECT}"),
            ):
                with self.assertRaises(ValueError):
                    self.mount(kind, source)
            with self.assertRaises(ValueError):
                self.mount("home", f"project-{self.PROJECT}", uid="2000")
            with self.assertRaises(ValueError):
                self.ns["run_project_view"](
                    ["project-view-mount", "--project", "../x", "--kind", "home",
                     "--uid", "1073741824", "--source-root", "/mnt/cocalc",
                     "--source-path", "project-../x"],
                    allowed_roots=self.allowed,
                )
        run.assert_not_called()

    def test_mount_refuses_an_already_mounted_view(self) -> None:
        self.ns["view_mountpoints"] = lambda: [f"{self.views}/{self.PROJECT}/home"]
        self.ns["PROJECT_VIEW_KINDS"] = {
            "home": ((str(self.data), "project-{id}"), False),
        }
        with mock.patch.object(self.ns["subprocess"], "run") as run:
            with self.assertRaisesRegex(ValueError, "already mounted"):
                self.ns["run_project_view"](
                    ["project-view-mount", "--project", self.PROJECT, "--kind", "home",
                     "--uid", "1073741824", "--source-root", str(self.data),
                     "--source-path", f"project-{self.PROJECT}"],
                    allowed_roots=self.allowed,
                )
        run.assert_not_called()

    def test_concurrent_mounts_of_one_view_mount_it_once(self) -> None:
        import threading

        self.ns["PROJECT_VIEW_KINDS"] = {"home": ((str(self.data), "project-{id}"), False)}
        mounted: list[str] = []
        self.ns["view_mountpoints"] = lambda: list(mounted)
        target = f"{self.views}/{self.PROJECT}/home"

        def slow_mount(args, **_kwargs):
            if "--bind" in args:
                time.sleep(0.2)  # wide window between the check and the mount
                mounted.append(target)

        results: list[str] = []

        def mount() -> None:
            try:
                self.ns["run_project_view"](
                    ["project-view-mount", "--project", self.PROJECT, "--kind", "home",
                     "--uid", "1073741824", "--source-root", str(self.data),
                     "--source-path", f"project-{self.PROJECT}"],
                    allowed_roots=self.allowed,
                )
                results.append("mounted")
            except ValueError as err:
                results.append(str(err))

        with mock.patch.object(self.ns["subprocess"], "run", side_effect=slow_mount):
            threads = [threading.Thread(target=mount) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
        self.assertEqual(mounted, [target])
        self.assertEqual(results.count("mounted"), 1)
        self.assertTrue(any("already mounted" in result for result in results))

    def test_umount_drains_stacked_mounts(self) -> None:
        target = f"{self.views}/{self.PROJECT}/home"
        (self.views / self.PROJECT / "home").mkdir(parents=True)
        stacked = [target, target]
        self.ns["view_mountpoints"] = lambda: list(stacked)

        def umount(args, **_kwargs):
            stacked.remove(args[-1])

        with mock.patch.object(self.ns["subprocess"], "run", side_effect=umount) as run:
            self.ns["run_project_view"](["project-view-umount", "--project", self.PROJECT])
        self.assertEqual(run.call_count, 2)
        self.assertEqual(stacked, [])
        self.assertFalse((self.views / self.PROJECT).exists())
        stuck = [target]
        self.ns["view_mountpoints"] = lambda: list(stuck)
        (self.views / self.PROJECT / "home").mkdir(parents=True)
        with mock.patch.object(self.ns["subprocess"], "run"):
            with self.assertRaisesRegex(ValueError, "mounts remain"):
                self.ns["run_project_view"](["project-view-umount", "--project", self.PROJECT])

    def test_a_view_is_unmounted_when_making_it_private_fails(self) -> None:
        self.ns["PROJECT_VIEW_KINDS"] = {"home": ((str(self.data), "project-{id}"), False)}
        target = f"{self.views}/{self.PROJECT}/home"
        live: list[str] = []
        self.ns["view_mountpoints"] = lambda: list(live)

        def run(args, **_kwargs):
            if "--bind" in args:
                live.append(target)
            elif "--make-private" in args:
                raise subprocess.CalledProcessError(32, args)
            elif args[:2] == ["/bin/umount", "-l"]:
                live.remove(args[-1])

        with mock.patch.object(self.ns["subprocess"], "run", side_effect=run):
            with self.assertRaises(subprocess.CalledProcessError):
                self.ns["run_project_view"](
                    ["project-view-mount", "--project", self.PROJECT, "--kind", "home",
                     "--uid", "1073741824", "--source-root", str(self.data),
                     "--source-path", f"project-{self.PROJECT}"],
                    allowed_roots=self.allowed,
                )
        self.assertEqual(live, [])

    def test_a_staged_upper_is_unmounted_when_making_it_private_fails(self) -> None:
        O_PATH = self.ns["O_PATH"]
        (self.tmp / "img/upperdir").mkdir(parents=True)
        (self.tmp / "img/workdir").mkdir(parents=True)
        upper = os.open(self.tmp / "img/upperdir", O_PATH | os.O_DIRECTORY)
        work = os.open(self.tmp / "img/workdir", O_PATH | os.O_DIRECTORY)
        target = f"{self.views}/{self.PROJECT}/rootfs-upper"
        live: list[str] = []
        self.ns["view_mountpoints"] = lambda: list(live)

        def run(args, **_kwargs):
            if "--bind" in args:
                live.append(target)
            elif "--make-private" in args:
                raise subprocess.CalledProcessError(32, args)
            elif args[:2] == ["/bin/umount", "-l"]:
                live.remove(args[-1])

        try:
            with mock.patch.object(self.ns["subprocess"], "run", side_effect=run):
                with self.assertRaises(subprocess.CalledProcessError):
                    self.ns["mount_idmapped_upper"](self.PROJECT, upper, work, 1073741824)
        finally:
            os.close(upper)
            os.close(work)
        self.assertEqual(live, [])

    def test_view_direction_check(self) -> None:
        check = self.ns["assert_view_direction"]
        st = namedtuple("st", "st_uid st_gid")
        P = 1073741824
        check(st(2000, 2000), st(P, P), 2000, 2000, P)
        check(st(231072, 231072), st(231072, 231072), 2000, 2000, P)
        for source, view in (
            (st(2000, 2000), st(2000, 2000)),  # not mapped
            (st(2000, 2000), st(65534, 65534)),  # mapped the wrong way round
            (st(2000, 231072), st(P, P)),
            (st(231072, 231072), st(P, 231072)),
        ):
            with self.assertRaisesRegex(ValueError, "project view shows"):
                check(source, view, 2000, 2000, P)

    def test_harden_closes_the_data_root_and_raw_homes(self) -> None:
        data = self.tmp / "data-root"
        data.mkdir()
        os.chmod(data, 0o755)
        home = data / f"project-{self.PROJECT}"
        scratch = data / f"project-{self.PROJECT}-scratch"
        other = data / "data"
        for path, mode in ((home, 0o755), (scratch, 0o1777), (other, 0o700)):
            path.mkdir()
            os.chmod(path, mode)
        self.ns["PROJECT_DATA_ROOT"] = str(data)
        self.ns["runtime_ids"] = lambda: (os.getuid(), os.getgid())
        chowns = []
        with mock.patch.object(self.ns["os"], "chown", side_effect=lambda p, u, g: chowns.append((u, g))):
            self.ns["run_project_view"](["project-view-harden"])
        self.assertEqual(chowns, [(os.geteuid(), os.getgid())])
        self.assertEqual(stat_mode(data), 0o750)
        self.assertEqual(stat_mode(home), 0o700)
        self.assertEqual(stat_mode(scratch), 0o1777)  # /tmp stays usable
        self.assertEqual(stat_mode(other), 0o700)
        with self.assertRaises(ValueError):
            self.ns["run_project_view"](["project-view-harden", "--extra", "x"])

    def test_view_parent_must_not_be_writable_by_others(self) -> None:
        parent = self.tmp / "run-cocalc"
        parent.mkdir(mode=0o711)
        os.chmod(parent, 0o711)
        self.ns["check_view_parent"](str(parent))
        for mode in (0o771, 0o717, 0o1777):
            os.chmod(parent, mode)
            with self.assertRaisesRegex(ValueError, "unsafe project view parent"):
                self.ns["check_view_parent"](str(parent))
        os.chmod(parent, 0o711)
        link = self.tmp / "link"
        link.symlink_to(parent)
        with self.assertRaisesRegex(ValueError, "unsafe project view parent"):
            self.ns["check_view_parent"](str(link))

    def test_umount_touches_only_the_exact_view_targets(self) -> None:
        (self.views / self.PROJECT / "home").mkdir(parents=True)
        live = [
            f"{self.views}/{self.PROJECT}/home/nested",  # propagated beneath a view
            f"{self.views}/{self.PROJECT}/home",
        ]
        self.ns["view_mountpoints"] = lambda: list(live)

        def umount(args, **_kwargs):
            # MNT_DETACH takes the subtree along
            live[:] = [t for t in live if not (t == args[-1] or t.startswith(args[-1] + "/"))]

        with mock.patch.object(self.ns["subprocess"], "run", side_effect=umount) as run:
            self.ns["run_project_view"](["project-view-umount", "--project", self.PROJECT])
        self.assertEqual(
            [call.args[0] for call in run.call_args_list],
            [["/bin/umount", "-l", f"{self.views}/{self.PROJECT}/home"]],
        )
        (self.views / self.PROJECT / "home").mkdir(parents=True)
        (self.views / self.PROJECT / "surprise").mkdir()
        with mock.patch.object(self.ns["subprocess"], "run"):
            with self.assertRaisesRegex(ValueError, "unexpected entry in project views"):
                self.ns["run_project_view"](["project-view-umount", "--project", self.PROJECT])

    def test_ensure_view_dir_refuses_a_dir_not_owned_by_root(self) -> None:
        if os.geteuid() == 0:
            self.skipTest("needs a non-root user")
        exec(bootstrap.RUNTIME_STORAGE_PATH_HELPER, fresh := {"__name__": "x"})
        parent = os.open(self.tmp, fresh["O_PATH"] | os.O_DIRECTORY)
        try:
            with self.assertRaisesRegex(ValueError, "unsafe project view directory"):
                fresh["ensure_view_dir"](parent, "mine", os.getgid())
        finally:
            os.close(parent)

    def test_gc_keeps_listed_projects_and_removes_the_rest(self) -> None:
        other = "99999999-2222-4333-8444-555555555555"
        for project in (self.PROJECT, other):
            (self.views / project / "home").mkdir(parents=True)
        live = [f"{self.views}/{other}/home", f"{self.views}/{self.PROJECT}/home"]
        self.ns["view_mountpoints"] = lambda: list(live)
        with mock.patch.object(
            self.ns["subprocess"], "run", side_effect=lambda args, **_: live.remove(args[-1])
        ) as run:
            self.ns["run_project_view"](["project-view-gc", "--keep", self.PROJECT])
        self.assertEqual(
            [call.args[0] for call in run.call_args_list],
            [["/bin/umount", "-l", f"{self.views}/{other}/home"]],
        )
        self.assertFalse((self.views / other).exists())
        self.assertTrue((self.views / self.PROJECT / "home").is_dir())
        (self.views / "not-a-project").mkdir()
        live.clear()
        with mock.patch.object(self.ns["subprocess"], "run"):
            with self.assertRaisesRegex(ValueError, "unexpected entry"):
                self.ns["run_project_view"](["project-view-gc", "--keep", ""])

    def test_overlay_idmap_uses_the_staged_upper(self) -> None:
        rootfs = self.tmp / "rootfs"
        home = f"project-{self.PROJECT}/.local/share/cocalc/rootfs/img"
        for name in ("lower", f"{home}/upperdir", f"{home}/workdir"):
            (rootfs / name).mkdir(parents=True)
        self.ns["PROJECT_UPPER_ROOT"] = str(rootfs)
        self.ns["PROJECT_ROOTFS_ROOT"] = str(rootfs / "roots")
        self.ns["container_root_ids"] = lambda: (os.getuid(), os.getgid())
        O_PATH = self.ns["O_PATH"]
        staged = []

        def fake_stage(project_id, upperfd, workfd, view_uid):
            staged.append((project_id, view_uid))
            return os.open(rootfs / home, O_PATH | os.O_DIRECTORY), "upperdir", "workdir"

        self.ns["mount_idmapped_upper"] = fake_stage

        def argv(upper=f"{home}/upperdir", work=f"{home}/workdir", uid="1073741824",
                 merged_root=str(rootfs / "roots"), merged=f"{self.PROJECT}/root"):
            return [
                "mount-overlay-project",
                "--lower-root", str(rootfs), "--lower-path", "lower",
                "--upper-root", str(rootfs), "--upper-path", upper,
                "--work-root", str(rootfs), "--work-path", work,
                "--merged-root", merged_root, "--merged-path", merged,
                "--idmap", uid,
            ]

        with mock.patch.object(self.ns["subprocess"], "run") as run:
            self.ns["run_overlay"](argv(), allowed_roots={str(rootfs)})
        self.assertEqual(staged, [(self.PROJECT, 1073741824)])
        # the helper made <root>/<id>/root: <root> 0711, <id> 0700 owned by
        # the container root (here: the test user)
        self.assertEqual(stat_mode(rootfs / "roots"), 0o711)
        self.assertEqual(stat_mode(rootfs / "roots" / self.PROJECT), 0o700)
        self.assertEqual(os.stat(rootfs / "roots" / self.PROJECT).st_uid, os.getuid())
        self.assertTrue((rootfs / "roots" / self.PROJECT / "root").is_dir())
        args = run.call_args.args[0]
        self.assertIn("xino=off,metacopy=on,redirect_dir=on,index=off", args[5])
        other = "99999999-2222-4333-8444-555555555555"
        (rootfs / f"project-{other}/u").mkdir(parents=True)
        with mock.patch.object(self.ns["subprocess"], "run") as run:
            for bad in (
                argv(uid="2000"),
                argv(upper=f"project-{other}/u"),
                argv(upper="lower"),
                argv(work="lower"),
                # an idmapped overlay is only mounted beneath PROJECT_ROOTFS_ROOT
                argv(merged_root=str(rootfs), merged=f"x/{self.PROJECT}"),
                argv(merged=f"{self.PROJECT}/x"),
                argv(merged=self.PROJECT),
            ):
                with self.assertRaises(ValueError):
                    self.ns["run_overlay"](bad, allowed_roots={str(rootfs)})
        run.assert_not_called()
        # an existing <id> dir that isn't 0700 is refused
        os.chmod(rootfs / "roots" / self.PROJECT, 0o755)
        with mock.patch.object(self.ns["subprocess"], "run"):
            with self.assertRaisesRegex(ValueError, "unsafe project rootfs dir"):
                self.ns["run_overlay"](argv(), allowed_roots={str(rootfs)})

    def test_idmapped_upper_needs_upper_and_work_in_one_dir(self) -> None:
        O_PATH = self.ns["O_PATH"]
        (self.tmp / "a/upperdir").mkdir(parents=True)
        (self.tmp / "b/workdir").mkdir(parents=True)
        upper = os.open(self.tmp / "a/upperdir", O_PATH | os.O_DIRECTORY)
        work = os.open(self.tmp / "b/workdir", O_PATH | os.O_DIRECTORY)
        try:
            with self.assertRaisesRegex(ValueError, "share a parent"):
                self.ns["mount_idmapped_upper"](self.PROJECT, upper, work, 1073741824)
        finally:
            os.close(upper)
            os.close(work)

    def test_wrapper_routes_project_view_and_overlay_idmap(self) -> None:
        cfg = make_cfg(tempfile.mkdtemp())
        wrapper = bootstrap_storage_wrapper_for(cfg)
        self.assertIn("  project-view)\n", wrapper)
        self.assertIn('project-view-mount --project "$1" --kind "$2" --uid "$3"', wrapper)
        self.assertIn('project-view-gc --keep "${1:-}"', wrapper)
        self.assertIn('"${idmap_args[@]}"', wrapper)
        self.assertIn('merged_root="/run/cocalc/project-rootfs"', wrapper)
        self.assertIn("project-view-harden", wrapper)
        result = subprocess.run(["bash", "-n"], input=wrapper, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


class HostIntegrityWatchTest(unittest.TestCase):
    """The root watcher, against a fake /proc."""

    HOST_NS = "user:[4026531837]"
    RUNTIME_NS = "user:[4026532301]"
    CONTAINER_NS = "user:[4026532400]"
    # Written to each fake process's cmdline and environ: must never reach
    # the status.
    CANARY = "canary-in-cmdline-and-environ"

    def watch(self):
        namespace = {"__name__": "host_integrity_watch_test"}
        exec(bootstrap.HOST_INTEGRITY_WATCH_SCRIPT, namespace)
        # The fake processes' programs don't exist here: treat every path as
        # root-owned except the ones a test marks writable.
        self.writable_paths = set()
        namespace["root_owned_chain"] = lambda path: path not in self.writable_paths
        # the running inode of a deleted executable: root's unless marked
        self.writable_inodes = set()
        namespace["exe_inode_root_owned"] = (
            lambda proc_dir: int(os.path.basename(proc_dir)) not in self.writable_inodes
        )
        return namespace

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.proc = self.root / "proc"
        self.user = pwd.getpwuid(os.getuid()).pw_name
        self.uid = os.getuid()
        # project ranges as podman sets them up: 231072 + 65536, 327680 + ...
        self.host_root = self.root / "host-root"
        self.subuid = self.root / "subuid"
        self.subuid.write_text(f"{self.user}:231072:65536\n{self.user}:327680:4128768\n")
        self.add_proc(1, 0, "systemd", 0, "/usr/lib/systemd/systemd", self.HOST_NS)
        self.node = "/opt/cocalc/node/v26.12.1/bin/node"
        self.rt = "/opt/cocalc/container-runtime/20261014T214914Z-e2b488dd/bin"

    def tearDown(self):
        self.tmp.cleanup()

    HOST_MNT = "mnt:[4026531841]"
    CONTAINER_MNT = "mnt:[4026532500]"

    def add_proc(
        self,
        pid,
        ppid,
        comm,
        uid,
        exe,
        ns,
        uid_map=None,
        cgroup="/cocalc-host-services",
        mnt=None,
        root=None,
    ):
        base = self.proc / str(pid)
        (base / "ns").mkdir(parents=True)
        # the process's root: the host's, or (in another user namespace) a
        # container rootfs of its own
        if root is None:
            root = self.host_root if ns == self.HOST_NS else self.root / f"rootfs-{pid}"
        Path(root).mkdir(parents=True, exist_ok=True)
        os.symlink(root, base / "root")
        os.symlink(
            mnt or (self.HOST_MNT if ns == self.HOST_NS else self.CONTAINER_MNT),
            base / "ns" / "mnt",
        )
        (base / "status").write_text(
            f"Name:\t{comm}\nPPid:\t{ppid}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n"
        )
        os.symlink(exe, base / "exe")
        os.symlink(ns, base / "ns" / "user")
        (base / "cgroup").write_text(f"0::{cgroup}\n")
        (base / "cmdline").write_text(f"{comm}\0--label\0{self.CANARY}\0")
        (base / "environ").write_text(f"LABEL={self.CANARY}\0")
        if uid_map is not None:
            (base / "uid_map").write_text(uid_map)

    def watcher(self, ns, **overrides):
        args = ns["argparse"].Namespace(
            runtime_user=self.user,
            status_dir=str(self.root / "status"),
            proc=str(self.proc),
            subuid=str(self.subuid),
            allowlist="",
            bootstrap_state="",
            package_state="",
            serial="",
            interval=2.0,
            config_interval=60.0,
            once=True,
        )
        for key, value in overrides.items():
            setattr(args, key, value)
        return ns["Watcher"](args)

    def test_reports_processes_that_run_outside_their_place(self) -> None:
        runtime_map = f"0 {self.uid} 1\n1 231072 65536\n"
        container_map = f"0 231072 2001\n2001 {self.uid} 1\n"
        # expected: the daemon's node and podman's runtime helpers
        self.add_proc(10, 1, "project-host:ap", self.uid, self.node, self.HOST_NS)
        self.add_proc(20, 1, "conmon", self.uid, f"{self.rt}/conmon", self.RUNTIME_NS, runtime_map)
        self.add_proc(21, 1, "pasta.avx2", self.uid, f"{self.rt}/pasta.avx2", self.RUNTIME_NS, runtime_map)
        # inside a container: fine, whatever it runs
        pool = "/cocalc-project-pool/project-1"
        self.add_proc(30, 20, "python3", 231072, "/usr/bin/python3", self.CONTAINER_NS, container_map, cgroup=pool)
        self.add_proc(31, 30, "bash", self.uid, "/usr/bin/bash", self.CONTAINER_NS, container_map, cgroup=pool)
        # root processes are out of scope
        self.add_proc(40, 1, "sshd", 0, "/usr/sbin/sshd", self.HOST_NS)
        # not where they belong
        self.add_proc(50, 20, "sh", 231072, "/usr/bin/dash", self.HOST_NS)
        self.add_proc(51, 20, "bash", self.uid, "/usr/bin/bash", self.RUNTIME_NS, runtime_map)
        self.add_proc(52, 10, "curl", self.uid, "/usr/bin/curl", self.HOST_NS)

        ns = self.watch()
        w = self.watcher(ns)
        new = w.step(1000.0)
        rules = sorted((f["rule"], f["exe"], f["severity"]) for f in new)
        self.assertEqual(
            rules,
            [
                ("project-uid-outside-container", "/usr/bin/dash", "critical"),
                ("unexpected-process-in-container-runtime", "/usr/bin/bash", "critical"),
                ("unexpected-runtime-user-process", "/usr/bin/curl", "high"),
            ],
        )
        by_exe = {f["exe"]: f for f in new}
        self.assertEqual(by_exe["/usr/bin/dash"]["userns"], "host")
        self.assertEqual(by_exe["/usr/bin/dash"]["parents"], ["conmon", "systemd"])
        self.assertEqual(by_exe["/usr/bin/curl"]["parents"], ["project-host:ap", "systemd"])

        # A repeat sighting counts, without a new finding (the status is
        # rewritten at least every 15 s).
        self.assertEqual(w.step(1020.0), [])
        status = json.loads((self.root / "status" / "status.json").read_text())
        self.assertEqual(status["schema"], "cocalc-host-integrity-v1")
        self.assertEqual({f["count"] for f in status["findings"]}, {2})
        self.assertEqual(status["project_uid_ranges"], [[231072, 65536], [327680, 4128768]])
        self.assertIn(f"runtime|runtime|{self.rt}/conmon", status["inventory"])
        self.assertIn(f"host|project|/usr/bin/dash", status["inventory"])
        # (processes in a container's namespace are not inventoried)
        self.assertFalse([k for k in status["inventory"] if k.startswith("other|")])

        # Findings never carry command lines, environment or file contents.
        text = (self.root / "status" / "status.json").read_text()
        self.assertNotIn(self.CANARY, text)
        for finding in status["findings"]:
            self.assertEqual(
                set(finding),
                {"rule", "severity", "pid", "comm", "exe", "uids", "userns",
                 "parents", "cgroup", "first_seen", "last_seen", "count"},
            )
        self.assertEqual(oct(os.stat(self.root / "status" / "status.json").st_mode & 0o777), "0o644")

    def test_placement_rules_key_on_cgroup_and_mount_namespace(self) -> None:
        # The default rule: the runtime user only runs in its known cgroups.
        self.add_proc(60, 1, "node", self.uid, self.node, self.HOST_NS, cgroup="/system.slice/other.service")
        self.add_proc(61, 1, "node", self.uid, self.node, self.HOST_NS, cgroup=f"/user.slice/user-{self.uid}.slice/user@{self.uid}.service")
        # A configured rule, e.g. for a dedicated project uid: only inside a
        # project cgroup, or inside a container's mount namespace.
        p = 5_000_000  # outside the subordinate ranges
        self.add_proc(70, 1, "sh", p, "/usr/bin/dash", self.HOST_NS, cgroup="/user.slice")
        self.add_proc(71, 1, "sh", p, "/usr/bin/dash", self.CONTAINER_NS, cgroup="/user.slice")
        self.add_proc(72, 1, "sh", p, "/usr/bin/dash", self.HOST_NS, cgroup="/cocalc-project-pool/project-1")
        # (a separate executable: findings of the same rule, executable and
        # uid are one finding)
        self.add_proc(73, 1, "bash", p, "/usr/bin/bash", self.HOST_NS, cgroup="/cocalc-project-poolX/project-1")
        allow = self.root / "allow.json"
        allow.write_text(
            json.dumps(
                {
                    "placement_rules": [
                        {
                            "name": "project-user-outside-project-cgroup",
                            "severity": "critical",
                            "uids": [[p, 1]],
                            "allowed_cgroups": ["/cocalc-project-pool"],
                            "container_mount_ns_ok": True,
                        },
                        {"name": "broken", "uids": "nonsense"},
                    ]
                }
            )
        )
        ns = self.watch()
        w = self.watcher(ns, allowlist=str(allow))
        new = w.step(1000.0)
        self.assertEqual(
            sorted((f["rule"], f["pid"], f["severity"]) for f in new),
            [
                ("project-user-outside-project-cgroup", 70, "critical"),
                ("project-user-outside-project-cgroup", 73, "critical"),
                ("runtime-user-outside-expected-cgroups", 60, "high"),
            ],
        )
        status = json.loads((self.root / "status" / "status.json").read_text())
        self.assertEqual(
            status["placement_rules"],
            ["runtime-user-outside-expected-cgroups", "project-user-outside-project-cgroup"],
        )

    def test_scripts_of_known_root_owned_services_are_expected(self) -> None:
        # The project-host watchdog runs shell tools as the runtime user.
        watchdog = "/system.slice/cocalc-project-host-watchdog.service"
        self.add_proc(80, 1, "bash", self.uid, "/usr/bin/bash", self.HOST_NS, cgroup=watchdog)
        self.add_proc(81, 80, "flock", self.uid, "/usr/bin/flock", self.HOST_NS, cgroup=watchdog)
        # the same programs elsewhere are reported
        self.add_proc(82, 1, "flock", self.uid, "/usr/bin/flock", self.HOST_NS, cgroup="/cocalc-host-services")
        ns = self.watch()
        new = self.watcher(ns).step(1000.0)
        self.assertEqual(
            [(f["rule"], f["pid"]) for f in new],
            [("unexpected-runtime-user-process", 82)],
        )

    def test_runtime_namespace_needs_the_exact_root_mapping(self) -> None:
        # Root -> runtime user for a single uid is podman's runtime namespace;
        # a wider mapping from the runtime user is something else.
        self.add_proc(90, 1, "bash", self.uid, "/usr/bin/bash", "user:[4026532777]", f"0 {self.uid} 1\n")
        self.add_proc(91, 1, "bash", self.uid, "/usr/bin/bash", "user:[4026532778]", f"0 {self.uid} 5\n")
        ns = self.watch()
        new = self.watcher(ns).step(1000.0)
        # (the wider one is still checked: it isn't in a container)
        self.assertEqual(
            sorted((f["rule"], f["pid"], f["userns"]) for f in new),
            [
                ("unexpected-process-in-container-runtime", 90, "runtime"),
                ("unexpected-runtime-user-process", 91, "other"),
            ],
        )

    def test_a_user_namespace_alone_is_not_a_container(self) -> None:
        container_map = f"0 231072 2001\n2001 {self.uid} 1\n"
        pool = "/cocalc-project-pool/project-1"
        # in a container: its own mount namespace, in a project cgroup
        self.add_proc(30, 1, "bash", self.uid, "/usr/bin/bash", self.CONTAINER_NS, container_map, cgroup=pool)
        self.add_proc(31, 1, "sh", 231072, "/usr/bin/dash", self.CONTAINER_NS, container_map, cgroup=pool)
        # a container-like user namespace, but in the host mount namespace or
        # outside the project cgroups
        self.add_proc(40, 1, "evil", self.uid, "/tmp/evil", self.CONTAINER_NS, container_map, cgroup=pool, mnt=self.HOST_MNT)
        self.add_proc(41, 1, "sh", 231072, "/usr/bin/dash", self.CONTAINER_NS, container_map, cgroup="/cocalc-host-services")
        # its own namespaces in a project cgroup, but the host's root (as
        # after unshare): not a container either
        self.add_proc(42, 1, "evil2", self.uid, "/tmp/evil2", self.CONTAINER_NS, container_map, cgroup=pool, root=self.host_root)
        ns = self.watch()
        new = self.watcher(ns).step(1000.0)
        self.assertEqual(
            sorted((f["pid"], f["rule"], f["userns"]) for f in new),
            [
                (40, "unexpected-runtime-user-process", "other"),
                (41, "project-uid-outside-container", "other"),
                (42, "unexpected-runtime-user-process", "other"),
            ],
        )

    def test_trusts_programs_by_path_not_by_name(self) -> None:
        # the expected programs, also after an upgrade replaced the binary
        self.add_proc(10, 1, "node", self.uid, self.node, self.HOST_NS)
        self.add_proc(11, 1, "sudo", self.uid, "/usr/bin/sudo (deleted)", self.HOST_NS)
        self.add_proc(12, 1, "sshpiperd", self.uid, "/opt/cocalc/tools/20261030T071949Z-dcbf6646/sshpiperd", self.HOST_NS)
        # the same names anywhere else
        self.add_proc(20, 1, "node", self.uid, "/tmp/x/node", self.HOST_NS)
        self.add_proc(21, 1, "sshpiperd", self.uid, "/opt/cocalc/tools/a/b/sshpiperd", self.HOST_NS)
        self.add_proc(22, 1, "conmon", self.uid, "/var/tmp/conmon", self.RUNTIME_NS, f"0 {self.uid} 1\n")
        self.add_proc(23, 1, "evil", self.uid, f"{self.rt}/evil", self.RUNTIME_NS, f"0 {self.uid} 1\n")
        ns = self.watch()
        new = self.watcher(ns).step(1000.0)
        self.assertEqual(
            sorted((f["pid"], f["rule"]) for f in new),
            [
                (20, "unexpected-runtime-user-process"),
                (21, "unexpected-runtime-user-process"),
                (22, "unexpected-process-in-container-runtime"),
                (23, "unexpected-process-in-container-runtime"),
            ],
        )

    def test_the_findings_cap_keeps_critical_findings(self) -> None:
        # many high findings in one scan (one per program), and one critical
        for i in range(120):
            self.add_proc(1000 + i, 1, "tool", self.uid, f"/usr/bin/tool-{i}", self.HOST_NS)
        self.add_proc(2000, 1, "sh", 231072, "/usr/bin/dash", self.HOST_NS)
        ns = self.watch()
        w = self.watcher(ns)
        w.step(1000.0)
        self.assertEqual(len(w.findings), 100)
        self.assertIn(
            "project-uid-outside-container",
            {f["rule"] for f in w.findings.values()},
        )
        # Later, half of them are gone and a new high finding appears: it is
        # kept, and an older one of the same severity goes.
        for i in range(60):
            shutil.rmtree(self.proc / str(1000 + i))
        self.add_proc(3000, 1, "tool", self.uid, "/usr/bin/tool-new", self.HOST_NS)
        w.step(2000.0)
        exes = {f["exe"] for f in w.findings.values()}
        self.assertEqual(len(w.findings), 100)
        self.assertIn("/usr/bin/tool-new", exes)
        self.assertIn("/usr/bin/dash", exes)
        self.assertTrue(all(f"/usr/bin/tool-{i}" in exes for i in range(60, 120)))
        # Not seen for a day: dropped (the processes that are gone).
        w.step(2000.0 + 24 * 3600 + 60)
        exes = {f["exe"] for f in w.findings.values()}
        self.assertEqual(len(exes), 62)
        self.assertFalse(any(f"/usr/bin/tool-{i}" in exes for i in range(60)))

    def test_trusted_programs_must_be_root_owned_all_the_way_up(self) -> None:
        self.add_proc(10, 1, "node", self.uid, self.node, self.HOST_NS)
        self.add_proc(11, 1, "sudo", self.uid, "/usr/bin/sudo", self.HOST_NS)
        # still installed by the runtime user: not checked yet
        self.add_proc(12, 1, "sshpiperd", self.uid, "/opt/cocalc/tools/20261030T071949Z-dcbf6646/sshpiperd", self.HOST_NS)
        self.add_proc(20, 1, "conmon", self.uid, f"{self.rt}/conmon", self.RUNTIME_NS, f"0 {self.uid} 1\n")
        self.add_proc(21, 1, "catatonit", self.uid, "/usr/bin/catatonit", self.RUNTIME_NS, f"0 {self.uid} 1\n")
        # node in the runtime user's home is no longer a trusted program
        home = pwd.getpwuid(os.getuid()).pw_dir.rstrip("/")
        self.add_proc(30, 1, "node", self.uid, f"{home}/.nvm/versions/node/v26.12.1/bin/node", self.HOST_NS)
        ns = self.watch()
        self.writable_paths |= {
            self.node,
            "/usr/bin/catatonit",
            "/opt/cocalc/tools/20261030T071949Z-dcbf6646/sshpiperd",
            f"{self.rt}/conmon",
        }
        new = self.watcher(ns).step(1000.0)
        self.assertEqual(
            sorted((f["pid"], f["rule"], f["severity"]) for f in new),
            [
                (10, "trusted-program-writable", "high"),
                (21, "trusted-program-writable", "high"),
                (30, "unexpected-runtime-user-process", "high"),
            ],
        )

    def test_a_trusted_program_replaced_while_it_runs_is_checked_by_its_directory(self) -> None:
        # /proc/<pid>/exe of a binary an upgrade replaced: "<path> (deleted)",
        # and the old path no longer exists
        self.add_proc(10, 1, "sudo", self.uid, "/usr/bin/sudo (deleted)", self.HOST_NS)
        self.add_proc(11, 1, "node", self.uid, "/opt/cocalc/node/v26.1.0/bin/node (deleted)", self.HOST_NS)
        ns = self.watch()
        existing = {"/usr/bin", "/opt/cocalc/node/v26.1.0/bin"}
        ns["root_owned_chain"] = lambda path: path in existing
        self.assertEqual(self.watcher(ns).step(1000.0), [])
        # the directory isn't root's: reported
        existing.discard("/opt/cocalc/node/v26.1.0/bin")
        self.assertEqual(
            [(f["pid"], f["rule"]) for f in self.watcher(ns).step(1000.0)],
            [(11, "trusted-program-writable")],
        )
        # a root-owned directory, but the running inode isn't root's (it was
        # writable before it was replaced): reported
        existing.add("/opt/cocalc/node/v26.1.0/bin")
        self.writable_inodes.add(10)
        self.assertEqual(
            [(f["pid"], f["rule"]) for f in self.watcher(ns).step(1000.0)],
            [(10, "trusted-program-writable")],
        )
        # a process that exited between listing and reading is skipped
        ns["exe_inode_root_owned"] = lambda _d: None
        self.assertEqual(self.watcher(ns).step(1000.0), [])

    def test_exe_inode_root_owned_reads_the_running_inode(self) -> None:
        check = {"__name__": "x"}
        exec(bootstrap.HOST_INTEGRITY_WATCH_SCRIPT, check)
        proc_dir = self.root / "p"
        proc_dir.mkdir()
        binary = self.root / "bin-file"
        binary.write_text("x")
        os.symlink(binary, proc_dir / "exe")
        binary.chmod(0o755)
        # owned by the test user, not root: not root's
        self.assertFalse(check["exe_inode_root_owned"](str(proc_dir)))
        binary.unlink()
        self.assertIsNone(check["exe_inode_root_owned"](str(proc_dir)))

    def test_root_owned_chain_checks_every_directory(self) -> None:
        ns = {"__name__": "host_integrity_watch_test"}
        exec(bootstrap.HOST_INTEGRITY_WATCH_SCRIPT, ns)
        chain = ns["root_owned_chain"]
        tree = {
            "/": (0, 0o40755),
            "/opt": (0, 0o40755),
            "/opt/cocalc": (0, 0o40755),
            "/opt/cocalc/node": (0, 0o40755),
            "/opt/cocalc/node/bin": (0, 0o40755),
            "/opt/cocalc/node/bin/node": (0, 0o100755),
            "/opt/cocalc/tools": (2000, 0o40755),
            "/opt/cocalc/tools/x": (0, 0o100755),
            "/opt/cocalc/open": (0, 0o40775),
            "/opt/cocalc/open/x": (0, 0o100755),
            "/opt/cocalc/link": (0, 0o120777),
            "/opt/cocalc/link/x": (0, 0o100755),
            "/usr/bin/sudo": (0, 0o104755),
            "/usr": (0, 0o40755),
            "/usr/bin": (0, 0o40755),
        }

        def lstat(path):
            if path not in tree:
                raise FileNotFoundError(path)
            uid, mode = tree[path]
            return os.stat_result((mode, 0, 0, 1, uid, 0, 0, 0, 0, 0))

        self.assertTrue(chain("/opt/cocalc/node/bin/node", lstat))
        self.assertTrue(chain("/usr/bin/sudo", lstat))  # setuid is fine
        self.assertFalse(chain("/opt/cocalc/tools/x", lstat))  # a parent isn't root's
        self.assertFalse(chain("/opt/cocalc/open/x", lstat))  # group-writable parent
        self.assertFalse(chain("/opt/cocalc/link/x", lstat))  # a symlink in the way
        self.assertFalse(chain("/opt/cocalc/absent", lstat))
        self.assertFalse(chain("relative/path", lstat))

    def test_allowlist_file_extends_the_defaults(self) -> None:
        self.add_proc(52, 1, "curl", self.uid, "/usr/bin/curl", self.HOST_NS)
        self.add_proc(53, 1, "wget", self.uid, "/usr/bin/wget", self.HOST_NS)
        allow = self.root / "allow.json"
        # by path; a bare name matches nothing
        allow.write_text(json.dumps({"host_exes": ["/usr/bin/curl", "wget"]}))
        ns = self.watch()
        self.assertEqual(
            [f["pid"] for f in self.watcher(ns, allowlist=str(allow)).step(1000.0)],
            [53],
        )

    def test_reports_host_config_changes_outside_bootstrap(self) -> None:
        conf = self.root / "etc"
        conf.mkdir()
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n")
        (conf / "authorized_keys").write_text("ssh-ed25519 AAAA one\n")
        state = self.root / "bootstrap-state.json"
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (str(conf / "sudoers"), str(conf / "*_keys"))
        w = self.watcher(ns, bootstrap_state=str(state))
        self.assertEqual(w.step(1000.0), [])  # baseline
        (conf / "authorized_keys").write_text("ssh-ed25519 AAAA one\nssh-ed25519 BBBB evil\n")
        # reported once the next check sees it too (no package activity)
        self.assertEqual(w.step(1100.0), [])
        new = w.step(1160.0)
        self.assertEqual([(f["rule"], f["path"]) for f in new],
                         [("host-config-changed", str(conf / "authorized_keys"))])
        self.assertNotIn("evil", (self.root / "status" / "status.json").read_text())
        # Changes while bootstrap runs are expected: they become the baseline.
        state.write_text(json.dumps({"current_operation": "reconcile"}))
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n# bootstrap\n")
        self.assertEqual(w.step(1230.0), [])
        state.write_text(json.dumps({"current_operation": None}))
        os.utime(state, (0, 0))
        self.assertEqual(w.step(1300.0), [])
        # A bootstrap that died while recorded as running stops counting
        # after 3 hours: changes are reported again.
        state.write_text(json.dumps({"current_operation": "reconcile"}))
        os.utime(state, (1300.0, 1300.0))
        later = 1300.0 + 3 * 3600 + 60
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n# changed later\n")
        self.assertEqual(w.step(later), [])
        self.assertEqual(
            [(f["rule"], f["path"]) for f in w.step(later + 60)],
            [("host-config-changed", str(conf / "sudoers"))],
        )

    def test_config_changes_survive_restarts_and_age_out_once_repaired(self) -> None:
        conf = self.root / "etc"
        conf.mkdir()
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n")
        (conf / "crontab").write_text("# none\n")
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (str(conf / "sudoers"), str(conf / "crontab"))
        self.assertEqual(self.watcher(ns).step(1000.0), [])  # baseline
        # changed while the watcher is stopped: a new watcher still reports it
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\nevil ALL=(ALL) ALL\n")
        w = self.watcher(ns)
        self.assertEqual(w.step(2000.0), [])
        self.assertEqual([f["path"] for f in w.step(2060.0)], [str(conf / "sudoers")])
        state = self.root / "status" / "config-state.json"
        self.assertEqual(oct(os.stat(state).st_mode & 0o777), "0o600")
        self.assertNotIn("evil", state.read_text())
        # ... and after another restart it is the same change, not a new one
        w = self.watcher(ns)
        self.assertEqual(w.step(2100.0), [])
        (conf / "crontab").write_text("* * * * * root true\n")
        self.assertEqual(w.step(2200.0), [])
        self.assertEqual([f["path"] for f in w.step(2260.0)], [str(conf / "crontab")])
        status = json.loads((self.root / "status" / "status.json").read_text())
        # newest first
        self.assertEqual(
            [(c["path"], c["current"]) for c in status["config"]["changes"]],
            [(str(conf / "crontab"), True), (str(conf / "sudoers"), True)],
        )
        self.assertEqual(status["config"]["change_count"], 2)
        # Repaired: no longer refreshed, kept as history for a day.
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n")
        self.assertEqual(w.step(2330.0), [])
        changes = {c["path"]: c for c in w.status(2330.0)["config"]["changes"]}
        self.assertFalse(changes[str(conf / "sudoers")]["current"])
        self.assertEqual(changes[str(conf / "sudoers")]["last_seen"], ns["now_iso"](2260.0))
        # changed again: a new finding
        (conf / "sudoers").write_text("root ALL=(ALL) ALL\n# again\n")
        self.assertEqual(w.step(2400.0), [])
        self.assertEqual([f["path"] for f in w.step(2460.0)], [str(conf / "sudoers")])
        # A new baseline (SIGHUP) accepts the files; the changes age out.
        w.rebaseline = True
        self.assertEqual(w.step(2520.0), [])
        self.assertEqual(
            {c["current"] for c in w.status(2520.0)["config"]["changes"]}, {False}
        )
        w.step(2520.0 + 24 * 3600 + 120)
        self.assertEqual(w.status(2520.0)["config"]["changes"], [])

    def test_hashes_whole_trees_including_drop_ins_and_enablement_links(self) -> None:
        units = self.root / "systemd"
        (units / "app.service.d").mkdir(parents=True)
        (units / "multi-user.target.wants").mkdir()
        (units / "app.service").write_text("[Service]\nExecStart=/usr/bin/app\n")
        (units / "app.service.d" / "limits.conf").write_text("[Service]\nMemoryMax=1G\n")
        os.symlink("../app.service", units / "multi-user.target.wants" / "app.service")
        later = self.root / "generators"  # absent at first
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (f"{units}/**", f"{later}/**")
        w = self.watcher(ns)
        self.assertEqual(w.step(1000.0), [])  # baseline
        # a drop-in that adds a command to an existing service
        (units / "app.service.d" / "evil.conf").write_text("[Service]\nExecStartPre=/tmp/x\n")
        # an enablement link that now points elsewhere, and a new one
        os.unlink(units / "multi-user.target.wants" / "app.service")
        os.symlink("/tmp/other.service", units / "multi-user.target.wants" / "app.service")
        os.symlink("../app.service", units / "multi-user.target.wants" / "new.service")
        # a directory others may now write
        (units / "multi-user.target.wants").chmod(0o777)
        # a tree that didn't exist
        later.mkdir()
        (later / "gen").write_text("#!/bin/sh\n")
        self.assertEqual(w.step(1100.0), [])
        changed = sorted(c["path"] for c in w.step(1160.0))
        self.assertEqual(
            changed,
            sorted(
                [
                    str(later),
                    str(later) + "/",
                    str(later / "gen"),
                    str(units / "multi-user.target.wants") + "/",
                    str(units / "app.service.d" / "evil.conf"),
                    str(units / "multi-user.target.wants" / "app.service"),
                    str(units / "multi-user.target.wants" / "new.service"),
                ]
            ),
        )
        self.assertNotIn("ExecStartPre", (self.root / "status" / "status.json").read_text())

    def test_package_upgrades_are_expected_configuration_changes(self) -> None:
        conf = self.root / "pam.d"
        conf.mkdir()
        (conf / "common-auth").write_text("auth required pam_unix.so\n")
        dpkg_status = self.root / "dpkg-status"
        dpkg_status.write_text("")
        os.utime(dpkg_status, (0, 0))
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (f"{conf}/**",)
        w = self.watcher(ns, package_state=str(dpkg_status))
        self.assertEqual(w.step(1000.0), [])
        # an upgrade rewrites the file and dpkg's state: the new baseline
        (conf / "common-auth").write_text("auth required pam_unix.so nullok\n")
        os.utime(dpkg_status, (1050.0, 1050.0))
        self.assertEqual(w.step(1100.0), [])
        # the same kind of change long after any package activity is reported
        (conf / "common-auth").write_text("auth sufficient pam_permit.so\n")
        self.assertEqual(w.step(1100.0 + 3600), [])
        self.assertEqual(
            [c["path"] for c in w.step(1160.0 + 3600)],
            [str(conf / "common-auth")],
        )

    def test_a_conffile_dpkg_replaces_before_updating_its_state_is_not_reported(self) -> None:
        conf = self.root / "logrotate.d"
        conf.mkdir()
        (conf / "rsyslog").write_text("/var/log/syslog {}\n")
        dpkg_status = self.root / "dpkg-status"
        dpkg_status.write_text("")
        os.utime(dpkg_status, (0, 0))
        serial = self.root / "ttyS0"
        serial.write_text("")
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (f"{conf}/**",)
        w = self.watcher(ns, package_state=str(dpkg_status), serial=str(serial))
        self.assertEqual(w.step(1000.0), [])
        # dpkg replaces the conffile; a check runs before it updates its state
        (conf / "rsyslog").write_text("/var/log/syslog { rotate 4 }\n")
        self.assertEqual(w.step(1060.0), [])
        # then dpkg's state changes: absorbed
        os.utime(dpkg_status, (1090.0, 1090.0))
        self.assertEqual(w.step(1120.0), [])
        self.assertEqual(w.step(1120.0 + 3600), [])
        status = json.loads((self.root / "status" / "status.json").read_text())
        self.assertEqual(status["config"]["changes"], [])
        self.assertEqual(serial.read_text(), "")
        # but it is on record as accepted during a package run
        self.assertEqual(
            [a["path"] for a in status["config"]["absorbed"]], [str(conf / "rsyslog")]
        )

    def test_a_package_run_does_not_accept_a_change_already_reported(self) -> None:
        conf = self.root / "etc"
        conf.mkdir()
        (conf / "authorized_keys").write_text("ssh-ed25519 AAAA one\n")
        (conf / "pam-common").write_text("auth required pam_unix.so\n")
        dpkg_status = self.root / "dpkg-status"
        dpkg_status.write_text("")
        os.utime(dpkg_status, (0, 0))
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (str(conf / "authorized_keys"), str(conf / "pam-common"))
        w = self.watcher(ns, package_state=str(dpkg_status))
        w.step(1000.0)
        (conf / "authorized_keys").write_text("ssh-ed25519 AAAA one\nssh-ed25519 BBBB evil\n")
        w.step(1060.0)
        self.assertEqual([c["path"] for c in w.step(1120.0)], [str(conf / "authorized_keys")])
        # hours later an upgrade runs and changes another file
        os.utime(dpkg_status, (9000.0, 9000.0))
        (conf / "pam-common").write_text("auth required pam_unix.so nullok\n")
        self.assertEqual(w.step(9030.0), [])
        changes = {c["path"]: c for c in w.status(9030.0)["config"]["changes"]}
        # the reported change is still current, refreshed
        self.assertTrue(changes[str(conf / "authorized_keys")]["current"])
        self.assertEqual(changes[str(conf / "authorized_keys")]["last_seen"], ns["now_iso"](9030.0))
        self.assertNotIn(str(conf / "pam-common"), changes)
        # and once the package window is over it stays reported
        w.step(9030.0 + 3600)
        changes = {c["path"]: c for c in w.status(0)["config"]["changes"]}
        self.assertTrue(changes[str(conf / "authorized_keys")]["current"])

    def test_a_long_package_run_holding_the_dpkg_lock_is_not_reported(self) -> None:
        conf = self.root / "pam.d"
        conf.mkdir()
        (conf / "common-auth").write_text("auth required pam_unix.so\n")
        lock = self.root / "lock-frontend"
        lock.write_text("")
        dpkg_status = self.root / "dpkg-status"
        dpkg_status.write_text("")
        os.utime(dpkg_status, (0, 0))
        ns = self.watch()
        ns["DEFAULT_CONFIG_PATHS"] = (f"{conf}/**",)
        ns["DPKG_LOCKS"] = (str(lock),)
        w = self.watcher(ns, package_state=str(dpkg_status))
        self.assertEqual(w.step(1000.0), [])
        # another process (as apt/dpkg) holds the lock over several checks
        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import fcntl, sys, time; f = open(sys.argv[1], 'r+'); "
                "fcntl.lockf(f, fcntl.LOCK_EX); print('locked', flush=True); time.sleep(60)",
                str(lock),
            ],
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "locked")
            self.assertTrue(ns["lock_held"](str(lock)))
            (conf / "common-auth").write_text("auth required pam_unix.so nullok\n")
            for t in (1060.0, 1120.0, 1180.0):
                self.assertEqual(w.step(t), [])
        finally:
            holder.kill()
            holder.wait()
            holder.stdout.close()
        self.assertFalse(ns["lock_held"](str(lock)))
        # released without touching dpkg's state: the run's change was the
        # baseline at the last check while it held the lock
        self.assertEqual(w.step(1240.0), [])
        self.assertEqual(w.step(1300.0), [])

    def test_a_tree_past_the_entry_cap_still_shows_changes_in_its_size(self) -> None:
        tree = self.root / "big"
        tree.mkdir()
        for i in range(5):
            (tree / f"f{i}").write_text("x")
        ns = self.watch()
        ns["MAX_TREE_ENTRIES"] = 3
        digests = ns["hash_config"]([f"{tree}/**"])
        self.assertEqual(len([p for p in digests if not p.endswith(("/**", "/"))]), 3)
        first = digests[f"{tree}/**"]
        self.assertTrue(first.startswith("truncated:5:"))
        # an edit past the cap, with the same number of entries, shows
        (tree / "f4").write_text("changed, longer")
        second = ns["hash_config"]([f"{tree}/**"])[f"{tree}/**"]
        self.assertTrue(second.startswith("truncated:5:"))
        self.assertNotEqual(first, second)
        # a mode or ownership change past the cap shows too (ctime moves)
        third_before = ns["hash_config"]([f"{tree}/**"])[f"{tree}/**"]
        time.sleep(0.01)
        os.chmod(tree / "f4", 0o664)
        self.assertNotEqual(ns["hash_config"]([f"{tree}/**"])[f"{tree}/**"], third_before)
        (tree / "f9").write_text("x")
        self.assertTrue(ns["hash_config"]([f"{tree}/**"])[f"{tree}/**"].startswith("truncated:6:"))

    def test_mirrors_new_findings_to_the_serial_console_at_most_hourly(self) -> None:
        self.add_proc(50, 1, "sh", 231072, "/usr/bin/dash", self.HOST_NS)
        serial = self.root / "ttyS0"
        serial.write_text("")
        ns = self.watch()
        w = self.watcher(ns, serial=str(serial))
        w.step(1000.0)
        lines = serial.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("COCALC-HOST-INTEGRITY "))
        self.assertIn("project-uid-outside-container", lines[0])
        self.assertNotIn(self.CANARY, serial.read_text())
        # the same finding again: no new line within the hour
        w.findings.clear()
        w.step(1100.0)
        self.assertEqual(len(serial.read_text().splitlines()), 1)
        # a missing console is skipped
        self.watcher(ns, serial=str(self.root / "absent")).step(1000.0)

    def test_installs_a_root_service_with_a_root_owned_status_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            script_path = Path(tmpdir) / "cocalc-host-integrity"
            service_path = Path(tmpdir) / "cocalc-host-integrity.service"
            recorded = []
            with mock.patch.object(
                bootstrap,
                "run_cmd",
                lambda _cfg, args, desc, **kwargs: recorded.append(args)
                or subprocess.CompletedProcess(args, 0, stdout=""),
            ), mock.patch.object(bootstrap, "log_line", lambda *_a, **_k: None):
                bootstrap.configure_host_integrity_watch(
                    cfg, script_path=script_path, service_path=service_path
                )
                self.assertEqual(
                    script_path.read_text(), bootstrap.HOST_INTEGRITY_WATCH_SCRIPT
                )
                self.assertEqual(oct(script_path.stat().st_mode & 0o777), "0o755")
                unit = service_path.read_text()
                self.assertIn("StateDirectory=cocalc-host-integrity", unit)
                self.assertIn("StateDirectoryMode=0755", unit)
                self.assertIn("--runtime-user " + cfg.ssh_user, unit)
                self.assertIn("--status-dir /var/lib/cocalc-host-integrity", unit)
                self.assertIn(
                    "--bootstrap-state " + str(bootstrap.bootstrap_state_path(cfg)),
                    unit,
                )
                self.assertIn("ProtectSystem=strict", unit)
                self.assertIn("NoNewPrivileges=yes", unit)
                self.assertNotIn("User=", unit)
                self.assertIn(
                    ["systemctl", "restart", "cocalc-host-integrity.service"], recorded
                )
                # Unchanged: start (a no-op when running), keeping its state.
                recorded.clear()
                bootstrap.configure_host_integrity_watch(
                    cfg, script_path=script_path, service_path=service_path
                )
                self.assertIn(
                    ["systemctl", "start", "cocalc-host-integrity.service"], recorded
                )
                self.assertNotIn(
                    ["systemctl", "restart", "cocalc-host-integrity.service"], recorded
                )
        # The status lives outside /var/lib/cocalc, which the runtime user owns.
        self.assertNotIn("/var/lib/cocalc/", bootstrap.HOST_INTEGRITY_WATCH_SCRIPT)


# cocalc-btrfs-scrub (BTRFS_SCRUB_SCRIPT), run against a fake host.
SCRUB_NS = {"__name__": "btrfs_scrub_test"}
exec(bootstrap.BTRFS_SCRUB_SCRIPT, SCRUB_NS)

SCRUB_DAY = 86400
SCRUB_FSID = "11111111-2222-3333-4444-555555555555"
SCRUB_T0 = 1_790_000_000.0


class ScrubFakeHost(SCRUB_NS["Host"]):
    """A host with one 1000 GB pd-balanced btrfs device and a fake scrub that
    advances `rate` bytes per second of fake time."""

    def __init__(self, total=600 * 10**9, rate=50 * 2**20, psi=0.5):
        self.t = SCRUB_T0
        self.files = {
            "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID: "0",
            "/sys/class/block/sdb/size": str(1000 * 10**9 // 512),
            "/etc/machine-id": "abc123",
            "/etc/cocalc/btrfs-scrub.json": '{"enabled": true}',
        }
        self.dirs = {
            "/sys/fs/btrfs/%s/devinfo" % SCRUB_FSID: ["1"],
            "/sys/fs/btrfs/%s/devices" % SCRUB_FSID: ["sdb"],
        }
        self.psi = psi
        self.total, self.rate = total, rate
        self.done = 0
        self.scrub = "none"  # none, running, interrupted, finished
        self.errors = {}
        self.kernel = ""
        self.calls = []
        self.speed_seen = []
        self.on_sleep = None
        super().__init__(sysfs="/sys", proc="/proc", machine_id="/etc/machine-id")

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        if self.scrub == "running":
            self.speed_seen.append(self.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID])
            self.done = min(self.total, self.done + self.rate * seconds)
            if self.done >= self.total:
                self.scrub = "finished"
        if self.on_sleep:
            self.on_sleep(self)

    def read(self, path):
        if path == "/proc/pressure/io":
            return "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\nfull avg10=%.2f avg60=%.2f avg300=0.10 total=1\n" % (self.psi, self.psi)
        if path in self.files:
            return self.files[path]
        if path.startswith("/etc/cocalc/"):
            return json.dumps({"provider": "gcp", "targets": [{"disk_type": "balanced"}]})
        raise OSError(path)

    untrusted = ()
    cancel_fails = False
    status_fails = False
    zone = None  # no cloud zone, UTC system time: night is UTC
    systz = "Etc/UTC"

    def cloud_zone(self):
        return self.zone

    def system_timezone(self):
        return self.systz

    def read_trusted(self, path):
        if path in self.untrusted:
            return None
        try:
            return self.read(path)
        except OSError:
            return None

    def write(self, path, text):
        if path not in self.files:
            raise OSError(path)
        self.files[path] = text

    def listdir(self, path):
        return list(self.dirs.get(path, []))

    def run(self, args):
        self.calls.append(args)
        if args[0] == SCRUB_NS["FINDMNT"]:
            return 0, "btrfs %s\n" % SCRUB_FSID, ""
        if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "status"]:
            if self.status_fails:
                return 1, "", "status failed"
            if self.scrub == "none":
                return 0, "UUID: %s\n\tno stats available\n" % SCRUB_FSID, ""
            lines = ["UUID: %s" % SCRUB_FSID, "Status: %s" % self.scrub,
                     "\tdata_bytes_scrubbed: %d" % self.done]
            for k in SCRUB_NS["COUNTERS"]:
                if k != "data_bytes_scrubbed":
                    lines.append("\t%s: %d" % (k, self.errors.get(k, 0)))
            return 0, "\n".join(lines) + "\n", ""
        if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "start"]:
            self.done, self.scrub = 0, "running"
            return 0, "", ""
        if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "resume"]:
            if self.scrub != "interrupted":
                return 1, "", "no scrub to resume"
            self.scrub = "running"
            return 0, "", ""
        if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "cancel"]:
            if self.cancel_fails:
                return 1, "", "cancel failed"
            if self.scrub == "running":
                self.scrub = "interrupted"
            return 0, "", ""
        if args[0] == SCRUB_NS["JOURNALCTL"]:
            return 0, self.kernel, ""
        return 1, "", "unexpected"


def scrub_night_after(ts, tz="UTC", start_hour=0):
    """The first night-window start (00:00 local) at or after ts."""
    import datetime, zoneinfo
    zi = zoneinfo.ZoneInfo(tz)
    local = datetime.datetime.fromtimestamp(ts, zi)
    for days in range(0, 3):
        d = (local + datetime.timedelta(days=days)).date()
        start = datetime.datetime(d.year, d.month, d.day, start_hour, tzinfo=zi).timestamp()
        if start >= ts:
            return start + 1
    raise AssertionError


class BtrfsScrubScriptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def run_once(self, host, *extra):
        argv = ["--status-dir", self.dir, "--poll-seconds", "60", *extra]
        self.assertEqual(SCRUB_NS["main"](argv, host=host), 0)
        with open(os.path.join(self.dir, "status.json")) as f:
            return json.load(f)

    def test_first_scrub_waits_for_its_staggered_point_in_the_period(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        due = SCRUB_NS["parse_iso"](status["due_at"])
        self.assertTrue(SCRUB_T0 <= due < SCRUB_T0 + 30 * SCRUB_DAY)
        self.assertNotIn([SCRUB_NS["BTRFS"], "scrub", "start", "/mnt/cocalc"], host.calls)
        other = ScrubFakeHost()
        other.files["/etc/machine-id"] = "different"
        self.assertNotEqual(due, SCRUB_NS["parse_iso"](self.run_once_in(other)["due_at"]))

    def run_once_in(self, host):
        with tempfile.TemporaryDirectory() as d:
            SCRUB_NS["main"](["--status-dir", d], host=host)
            with open(os.path.join(d, "status.json")) as f:
                return json.load(f)

    def test_a_due_scrub_runs_throttled_in_daily_slices_and_completes(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        # 600 GB at 50 MiB/s is ~3.2 h: one 6 h day is enough
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(status["last_completed"]["errors"]["uncorrectable_errors"], 0)
        # 20% of the disk's 240 MiB/s, and put back afterwards
        self.assertEqual(set(host.speed_seen), {str(48 * 2**20)})
        self.assertEqual(host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID], "0")
        due = SCRUB_NS["parse_iso"](status["due_at"])
        self.assertAlmostEqual(due, SCRUB_NS["parse_iso"](status["last_completed"]["finished_at"]) + 30 * SCRUB_DAY)

    def test_the_daily_budget_stops_and_the_next_day_resumes(self):
        host = ScrubFakeHost(total=10**12)  # ~5.5 h at 48 MiB/s
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps({"enabled": True, "daily_hours": 2})
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host)
        self.assertEqual((status["state"], status["reason"]), ("paused", "daily time budget used"))
        self.assertEqual(host.scrub, "interrupted")
        # same day: nothing more
        status = self.run_once(host)
        self.assertEqual(status["reason"], "daily time budget used")
        for _ in range(2):
            host.t += SCRUB_DAY
            status = self.run_once(host)
        self.assertIn([SCRUB_NS["BTRFS"], "scrub", "resume", "/mnt/cocalc"], host.calls)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(sum(1 for c in host.calls if c[:3] == [SCRUB_NS["BTRFS"], "scrub", "start"]), 1)

    def test_pressure_pauses_and_quiet_resumes(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))

        def busy_after_10_min(h):
            if h.t - start > 600:
                h.psi = 9.0

        start = host.t
        host.on_sleep = busy_after_10_min
        status = self.run_once(host)
        self.assertEqual((status["state"], status["reason"]), ("paused", "host I/O pressure"))
        host.on_sleep = None
        # still busy: doesn't resume
        host.t += 3600
        status = self.run_once(host)
        self.assertEqual(status["reason"], "host I/O pressure")
        host.psi = 0.5
        host.t += 3600
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        self.assertIsNotNone(status["last_completed"])

    def test_under_constant_pressure_it_becomes_overdue_not_skipped(self):
        host = ScrubFakeHost(psi=20.0)
        status = self.run_once(host)
        due = SCRUB_NS["parse_iso"](status["due_at"])
        host.t = scrub_night_after(due + 3 * SCRUB_DAY)
        self.assertEqual(self.run_once(host)["state"], "paused")
        host.t = scrub_night_after(due + 8 * SCRUB_DAY)
        status = self.run_once(host)
        self.assertEqual(status["state"], "overdue")
        self.assertEqual(status["reason"], "host I/O pressure")

    def test_uncorrectable_errors_name_the_files(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        host.errors = {"csum_errors": 2, "uncorrectable_errors": 2}
        host.kernel = (
            "BTRFS warning (device sdb): checksum error at logical 123 on dev /dev/sdb, physical 456, root 5, inode 257, offset 0, length 4096, links 1 (path: project-x/data/a.csv)\n"
            "BTRFS error (device sdb): unable to fixup (regular) error at logical 123 on dev /dev/sdb\n"
            "BTRFS warning (device sdb): checksum error at logical 789 on dev /dev/sdb, physical 999, root 5, inode 258, offset 0, length 4096, links 1 (path: project-x/data/b.csv)\n"
        )
        status = self.run_once(host)
        last = status["last_completed"]
        self.assertEqual(last["errors"]["uncorrectable_errors"], 2)
        self.assertEqual(last["error_paths"], ["project-x/data/a.csv", "project-x/data/b.csv"])
        # every boot's kernel messages, not only this boot's (journalctl -k)
        journal = [c for c in host.calls if c[0] == SCRUB_NS["JOURNALCTL"]]
        self.assertIn("_TRANSPORT=kernel", journal[0])
        self.assertNotIn("-k", journal[0])

    def test_a_scrub_that_finished_unwatched_is_recorded_not_restarted(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        self.run_once(host)  # paused by the budget, progress kept
        host.scrub = "finished"
        host.done = host.total
        host.t += SCRUB_DAY
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(sum(1 for c in host.calls if c[:3] == [SCRUB_NS["BTRFS"], "scrub", "start"]), 1)

    def test_it_scrubs_only_where_enabled(self):
        host = ScrubFakeHost()
        del host.files["/etc/cocalc/btrfs-scrub.json"]
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host)
        self.assertEqual(status["state"], "disabled")
        self.assertIn("due_at", status)
        self.assertFalse([c for c in host.calls if c[:3] in ([SCRUB_NS["BTRFS"], "scrub", "start"], [SCRUB_NS["BTRFS"], "scrub", "resume"])])
        host.files["/etc/cocalc/btrfs-scrub.json"] = '{"enabled": false}'
        self.assertEqual(self.run_once(host)["state"], "disabled")

    def test_the_config_overrides_the_defaults(self):
        host = ScrubFakeHost()
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps(
            {"enabled": True, "speed": 10 * 2**20, "period_days": 7, "daily_hours": "x"}
        )
        status = self.run_once(host)
        self.assertLess(SCRUB_NS["parse_iso"](status["due_at"]), SCRUB_T0 + 7 * SCRUB_DAY)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        self.run_once(host)
        self.assertEqual(set(host.speed_seen), {str(10 * 2**20)})

    def test_runs_commands_only_by_absolute_path(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        self.run_once(host)
        self.assertTrue(host.calls)
        self.assertTrue(all(os.path.isabs(c[0]) for c in host.calls), host.calls)

    def test_the_status_is_readable_by_its_group_only(self):
        host = ScrubFakeHost()
        self.run_once(host)
        self.assertEqual(stat.S_IMODE(os.stat(self.dir).st_mode), 0o750)
        path = os.path.join(self.dir, "status.json")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o640)
        self.assertEqual(os.stat(path).st_gid, os.getegid())
        # a planted symlink is replaced, never followed
        os.unlink(path)
        target = os.path.join(self.dir, "elsewhere")
        open(target, "w").close()
        os.symlink(target, path)
        self.run_once(host)
        self.assertFalse(os.path.islink(path))
        self.assertEqual(os.path.getsize(target), 0)

    def test_a_config_root_doesnt_own_alone_counts_as_absent(self):
        host = ScrubFakeHost()
        host.untrusted = ("/etc/cocalc/btrfs-scrub.json",)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        self.assertEqual(self.run_once(host)["state"], "disabled")

    def test_config_values_out_of_bounds_are_ignored(self):
        host = ScrubFakeHost()
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps(
            {"enabled": True, "speed": 10 * 2**30, "daily_hours": 100, "period_days": 0.01}
        )
        status = self.run_once(host)
        due = SCRUB_NS["parse_iso"](status["due_at"])
        self.assertTrue(SCRUB_T0 <= due < SCRUB_T0 + 30 * SCRUB_DAY)
        host.t = due + 1
        self.run_once(host)
        self.assertEqual(set(host.speed_seen), {str(48 * 2**20)})

    def test_a_malformed_fsid_is_not_used_in_sysfs_paths(self):
        host = ScrubFakeHost()
        orig = host.run
        host.run = lambda args: (0, "btrfs ../../x\n", "") if args[0] == SCRUB_NS["FINDMNT"] else orig(args)
        self.assertEqual(self.run_once(host)["state"], "unsupported")

    def test_its_own_scrub_left_running_is_watched_again(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))

        def killed(h):
            raise SystemExit(-9)  # as if SIGKILLed: nothing runs after this

        host.on_sleep = killed
        orig_cancel = host.run

        def no_cancel(args):  # SIGKILL: finally never ran
            if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "cancel"]:
                return 0, "", ""
            return orig_cancel(args)

        host.run = no_cancel
        with self.assertRaises(SystemExit):
            self.run_once(host)
        self.assertEqual(host.scrub, "running")
        host.run = orig_cancel
        host.on_sleep = None
        host.t += 3600
        starts = sum(1 for c in host.calls if c[:3] in ([SCRUB_NS["BTRFS"], "scrub", "start"], [SCRUB_NS["BTRFS"], "scrub", "resume"]))
        status = self.run_once(host)
        # adopted: throttled again, not started or resumed again
        self.assertEqual(starts, sum(1 for c in host.calls if c[:3] in ([SCRUB_NS["BTRFS"], "scrub", "start"], [SCRUB_NS["BTRFS"], "scrub", "resume"])))
        self.assertEqual(set(host.speed_seen[-3:]), {str(48 * 2**20)})
        self.assertIn(status["state"], ("idle", "paused"))

    def test_its_own_scrub_left_running_is_cancelled_when_it_wont_be_watched(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(host.t)
        status["current"] = {"started_at": status["first_seen_at"], "phase": "running"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        host.scrub = "running"
        host.psi = 20.0
        status = self.run_once(host)
        self.assertEqual(status["reason"], "host I/O pressure")
        self.assertEqual(host.scrub, "interrupted")

    def test_someone_elses_scrub_is_left_alone(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        host.scrub = "running"
        status = self.run_once(host)
        self.assertEqual(status["reason"], "a scrub not started by this service is running")
        self.assertEqual(host.scrub, "running")
        self.assertEqual(host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID], "0")

    def test_leaving_abnormally_cancels_the_scrub_and_restores_the_speed(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))

        def terminated(h):
            raise SystemExit(143)

        host.on_sleep = terminated
        with self.assertRaises(SystemExit):
            self.run_once(host)
        self.assertIn([SCRUB_NS["BTRFS"], "scrub", "cancel", "/mnt/cocalc"], host.calls)
        self.assertEqual(host.scrub, "interrupted")
        self.assertEqual(host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID], "0")

    def test_sigterm_exits_through_cleanup(self):
        previous = signal.getsignal(signal.SIGTERM)
        try:
            self.run_once(ScrubFakeHost())
            handler = signal.getsignal(signal.SIGTERM)
            with self.assertRaises(SystemExit):
                handler(signal.SIGTERM, None)
        finally:
            signal.signal(signal.SIGTERM, previous)

    def test_night_is_where_the_host_is(self):
        host = ScrubFakeHost()
        host.zone = "us-west2-a"
        status = self.run_once(host)
        self.assertEqual(status["night"]["timezone"], "America/Los_Angeles")
        self.assertEqual(status["night"]["source"], "zone us-west2-a")
        due = SCRUB_NS["parse_iso"](status["due_at"])
        # midnight UTC is afternoon in Los Angeles: not night there
        import datetime, zoneinfo
        host.t = scrub_night_after(due)
        la = zoneinfo.ZoneInfo("America/Los_Angeles")
        while datetime.datetime.fromtimestamp(host.t, la).hour < 6:
            host.t += 3600  # make it daytime there
        status = self.run_once(host)
        self.assertEqual(status["reason"], "outside the night window")
        self.assertFalse([c for c in host.calls if c[:3] == [SCRUB_NS["BTRFS"], "scrub", "start"]])
        host.t = scrub_night_after(host.t, "America/Los_Angeles")
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        self.assertIsNotNone(status["last_completed"])

    def test_timezone_sources(self):
        host = ScrubFakeHost()
        self.assertEqual(SCRUB_NS["zone_timezone"]("asia-southeast1-b"), "Asia/Singapore")
        self.assertEqual(SCRUB_NS["zone_timezone"]("europe-west3-c"), "Europe/Berlin")
        self.assertEqual(SCRUB_NS["zone_timezone"]("asia-newplace9-a"), "Asia/Singapore")
        self.assertIsNone(SCRUB_NS["zone_timezone"]("mars-1-a"))
        # config override first, then the zone, then a non-UTC system zone
        host.zone = "asia-northeast1-a"
        self.assertEqual(SCRUB_NS["host_timezone"](host, "Europe/Paris")[1:3], ("Europe/Paris", "config"))
        self.assertEqual(SCRUB_NS["host_timezone"](host, "")[1], "Asia/Tokyo")
        host.zone = None
        host.systz = "America/New_York"
        self.assertEqual(SCRUB_NS["host_timezone"](host, "Not/AZone")[1:3], ("America/New_York", "system"))
        host.systz = "Etc/UTC"
        name, source, warning = SCRUB_NS["host_timezone"](host, "")[1:]
        self.assertEqual((name, source), ("UTC", "fallback"))
        self.assertTrue(warning)

    def test_the_night_window_ends_a_scrub(self):
        host = ScrubFakeHost(total=2 * 10**12)
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps({"enabled": True, "night_hours": 2})
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        start = host.t
        status = self.run_once(host)
        self.assertEqual(status["reason"], "outside the night window")
        self.assertEqual(host.scrub, "interrupted")
        self.assertLessEqual(host.t - start, 2 * 3600 + 120)

    def test_a_new_filesystem_starts_its_schedule_over(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host)
        self.assertIsNotNone(status["last_completed"])
        # the data disk is replaced: a new fsid at the same mount
        other = "99999999-8888-7777-6666-555555555555"
        orig = host.run
        host.run = lambda args: (0, "btrfs %s\n" % other, "") if args[0] == SCRUB_NS["FINDMNT"] else orig(args)
        host.dirs = {k.replace(SCRUB_FSID, other): v for k, v in host.dirs.items()}
        host.files = {k.replace(SCRUB_FSID, other): v for k, v in host.files.items()}
        status = self.run_once(host)
        self.assertEqual(status["fsid"], other)
        self.assertNotIn("last_completed", status)
        due = SCRUB_NS["parse_iso"](status["due_at"])
        self.assertTrue(host.t <= due < host.t + 30 * SCRUB_DAY)

    def test_a_failed_cancel_keeps_watching_and_keeps_the_throttle(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        start = host.t

        def busy(h):
            if h.t - start > 600:
                h.psi = 9.0
                h.cancel_fails = True

        host.on_sleep = busy
        self.run_once(host, "--daily-hours", "1")
        # it couldn't stop the scrub: it watched on to the budget, and kept
        # the throttle when it had to give up
        self.assertEqual(host.scrub, "running")
        knob = host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID]
        self.assertEqual(knob, str(48 * 2**20))
        with open(os.path.join(self.dir, "status.json")) as f:
            status = json.load(f)
        self.assertEqual(status["state"], "error")
        self.assertEqual(status["current"]["phase"], "running")
        # once cancel works again, the next run adopts and stops it
        host.on_sleep = None
        host.cancel_fails = False
        host.t += 3600
        self.run_once(host)
        self.assertEqual(host.scrub, "interrupted")
        self.assertEqual(host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID], "0")

    def test_a_manual_scrub_after_a_paused_slice_is_not_taken_over(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host, "--daily-hours", "1")
        self.assertEqual(status["current"]["phase"], "interrupted")
        # an admin starts a scrub by hand before the next run
        host.scrub = "running"
        host.t += SCRUB_DAY
        status = self.run_once(host)
        self.assertEqual(status["reason"], "a scrub not started by this service is running")
        self.assertEqual(host.scrub, "running")
        self.assertNotIn([SCRUB_NS["BTRFS"], "scrub", "resume", "/mnt/cocalc"], host.calls[-5:])

    def test_next_due_brings_one_scrub_forward(self):
        host = ScrubFakeHost()
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps(
            {"enabled": True, "next_due": SCRUB_NS["iso"](SCRUB_T0 + 3600)}
        )
        status = self.run_once(host)
        self.assertEqual(SCRUB_NS["parse_iso"](status["due_at"]), SCRUB_T0 + 3600)
        host.t = scrub_night_after(SCRUB_T0 + 3600)
        status = self.run_once(host)
        self.assertIsNotNone(status["last_completed"])
        # the key is still there, but done with: back to the normal period
        status = self.run_once(host)
        finished = SCRUB_NS["parse_iso"](status["last_completed"]["finished_at"])
        self.assertEqual(SCRUB_NS["parse_iso"](status["due_at"]), finished + 30 * SCRUB_DAY)

    def test_the_night_window_keeps_wall_clock_times_across_dst(self):
        import datetime, zoneinfo
        la = zoneinfo.ZoneInfo("America/Los_Angeles")
        # 2026-03-08: clocks jump from 02:00 to 03:00 in Los Angeles
        now = datetime.datetime(2026, 3, 8, 0, 30, tzinfo=la).timestamp()
        start, end = SCRUB_NS["night_window"](now, la, 0, 6)
        self.assertEqual(datetime.datetime.fromtimestamp(end, la).hour, 6)
        self.assertEqual(end - start, 5 * 3600)

    def test_a_kept_throttle_restores_only_this_filesystems_knobs(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        host.files[knob] = str(48 * 2**20)  # left on by a run that gave up
        host.files["/etc/cron.d/x"] = "original"
        status["throttle_restore"] = {knob: "0", "/etc/cron.d/x": "* * * * * root evil"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        status = self.run_once(host)
        self.assertEqual(host.files[knob], "0")
        self.assertEqual(host.files["/etc/cron.d/x"], "original")
        self.assertNotIn("throttle_restore", status)
        # a non-numeric value for the real knob isn't written either
        host.files[knob] = str(48 * 2**20)
        status["throttle_restore"] = {knob: "0; reboot"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        self.run_once(host)
        self.assertEqual(host.files[knob], str(48 * 2**20))

    def test_after_a_sigkill_the_original_throttle_is_restored(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        # the state a SIGKILLed run leaves: phase running, the scrub running,
        # the knob at our throttle, the original saved
        status["current"] = {"started_at": SCRUB_NS["iso"](host.t), "phase": "running"}
        status["throttle_restore"] = {knob: "0"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        host.scrub, host.done = "running", 10**12
        host.files[knob] = str(48 * 2**20)
        status = self.run_once(host)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(host.files[knob], "0")
        self.assertNotIn("throttle_restore", status)

    def test_an_unreadable_status_never_confirms_a_cancel(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        start = host.t

        def broken(h):
            if h.t - start > 600:
                h.psi = 9.0
                h.cancel_fails = True
                h.status_fails = True

        host.on_sleep = broken
        self.run_once(host, "--daily-hours", "1")
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        self.assertEqual(host.scrub, "running")
        self.assertEqual(host.files[knob], str(48 * 2**20))
        # and a run that can't read the status starts nothing
        host.on_sleep = None
        host.t += 3600
        status = self.run_once(host)
        self.assertEqual(status["reason"], "btrfs scrub status unavailable")
        self.assertEqual(host.files[knob], str(48 * 2**20))

    def test_an_orphan_that_cant_be_cancelled_is_an_error_not_silence(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        status["current"] = {"started_at": status["first_seen_at"], "phase": "running"}
        status["throttle_restore"] = {knob: "0"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        host.scrub = "running"
        host.files[knob] = str(48 * 2**20)
        host.cancel_fails = True
        host.t = scrub_night_after(host.t) + 7 * 3600  # outside the night window
        status = self.run_once(host)
        self.assertEqual(status["state"], "error")
        self.assertEqual(host.files[knob], str(48 * 2**20))
        self.assertIn("throttle_restore", status)

    def test_runtime_is_counted_even_if_the_run_is_stopped(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        start = host.t

        def stopped_after_an_hour(h):
            if h.t - start >= 3600:
                raise SystemExit(143)

        host.on_sleep = stopped_after_an_hour
        with self.assertRaises(SystemExit):
            self.run_once(host)
        with open(os.path.join(self.dir, "status.json")) as f:
            status = json.load(f)
        self.assertGreaterEqual(status["runtime_today_s"], 3540)

    def test_the_original_throttle_is_saved_before_the_knob_changes(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        host.files[knob] = "123456789"  # an admin's setting
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        saved_at_write = []
        orig_write = host.write

        def write(path, text):
            if path == knob and text != "123456789":
                # the moment of the cap: what a SIGKILL right after it leaves
                with open(os.path.join(self.dir, "status.json")) as f:
                    saved_at_write.append(f.read())
            orig_write(path, text)

        host.write = write
        self.run_once(host)
        self.assertTrue(saved_at_write)
        crashed = json.loads(saved_at_write[0])
        self.assertEqual(crashed["throttle_restore"], {knob: "123456789"})
        # a new run, from that state (capped knob, nothing scrubbing)
        host.write = orig_write
        host.files[knob] = str(48 * 2**20)
        host.scrub = "interrupted"
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(crashed, f)
        host.t += 7 * 3600  # outside the night: it only cleans up
        status = self.run_once(host)
        self.assertEqual(host.files[knob], "123456789")
        self.assertNotIn("throttle_restore", status)

    def test_an_error_stays_an_error_when_overdue(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        due = SCRUB_NS["parse_iso"](status["due_at"])
        status["current"] = {"started_at": status["first_seen_at"], "phase": "running"}
        status["throttle_restore"] = {knob: "0"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        host.scrub = "running"
        host.cancel_fails = True
        host.t = scrub_night_after(due + 10 * SCRUB_DAY) + 7 * 3600  # overdue, and daytime
        status = self.run_once(host)
        self.assertEqual(status["state"], "error")
        self.assertIn("overdue_since", status)

    def test_a_throttle_it_couldnt_restore_is_kept_and_retried(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        host.files[knob] = "123456789"  # an admin's setting
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        orig_write = host.write

        def write(path, text):
            if path == knob and text == "123456789":
                raise OSError(path)  # the restore fails, for now
            orig_write(path, text)

        host.write = write
        status = self.run_once(host, "--daily-hours", "1")
        self.assertEqual(status["throttle_restore"], {knob: "123456789"})
        # the next day's slice starts with the knob still capped: the original
        # value is what it keeps, not the cap
        host.t += SCRUB_DAY
        status = self.run_once(host, "--daily-hours", "1")
        self.assertEqual(status["throttle_restore"], {knob: "123456789"})
        # once the write works, the next run puts it back
        host.write = orig_write
        host.t += 3600
        status = self.run_once(host, "--daily-hours", "1")
        self.assertEqual(host.files[knob], "123456789")
        self.assertNotIn("throttle_restore", status)

    def test_no_scrub_runs_unless_every_device_is_capped(self):
        knob = "/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID
        start = [SCRUB_NS["BTRFS"], "scrub", "start", "/mnt/cocalc"]
        # a knob that can't be written
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        orig_write = host.write

        def write(path, text):
            if path == knob:
                raise OSError(path)
            orig_write(path, text)

        host.write = write
        status = self.run_once(host)
        self.assertEqual((status["state"], status["reason"]), ("error", "the scrub speed could not be capped"))
        self.assertNotIn(start, host.calls)
        self.assertEqual(host.files[knob], "0")
        # a second device without a knob: the first one isn't touched either
        host = ScrubFakeHost()
        host.dirs["/sys/fs/btrfs/%s/devinfo" % SCRUB_FSID] = ["1", "2"]
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host)
        self.assertEqual(status["state"], "error")
        self.assertNotIn(start, host.calls)
        self.assertEqual(host.files[knob], "0")
        # our own scrub, left running, that can't be capped is cancelled
        status["current"] = {"started_at": SCRUB_NS["iso"](host.t), "phase": "running"}
        with open(os.path.join(self.dir, "status.json"), "w") as f:
            json.dump(status, f)
        host.scrub, host.done = "running", 10**9
        status = self.run_once(host)
        self.assertEqual(status["state"], "error")
        self.assertEqual(host.scrub, "interrupted")
        self.assertEqual(status["current"]["phase"], "interrupted")

    def test_a_scrub_stopped_by_the_last_cancel_is_reported_paused(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        start = host.t

        def busy(h):
            if h.t - start > 600:
                h.psi = 9.0

        host.on_sleep = busy
        host.cancel_fails = True
        cancels = []
        orig_run = host.run

        def run(args):
            if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "cancel"]:
                # the loop's cancels fail until it gives up; the last one works
                cancels.append(args)
                host.cancel_fails = len(cancels) <= 10
            return orig_run(args)

        host.run = run
        status = self.run_once(host)
        self.assertEqual(len(cancels), 11)
        self.assertEqual(host.scrub, "interrupted")
        self.assertEqual((status["state"], status["reason"]), ("paused", "the scrub was stopped as this run ended"))
        self.assertEqual(status["current"]["phase"], "interrupted")
        self.assertEqual(host.files["/sys/fs/btrfs/%s/devinfo/1/scrub_speed_max" % SCRUB_FSID], "0")

    def test_a_night_that_crosses_utc_midnight_is_one_budget(self):
        host = ScrubFakeHost(total=2 * 10**12)
        host.files["/etc/cocalc/btrfs-scrub.json"] = json.dumps(
            {"enabled": True, "daily_hours": 2, "night_start_hour": 22}
        )
        status = self.run_once(host)
        # 23:30 UTC, in the 22:00-04:00 night: 2 h of scrubbing, to 01:30
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]), start_hour=22) + 5400
        status = self.run_once(host)
        self.assertEqual(status["reason"], "daily time budget used")
        starts = sum(1 for c in host.calls if c[:3] in ([SCRUB_NS["BTRFS"], "scrub", "start"], [SCRUB_NS["BTRFS"], "scrub", "resume"]))
        # an hour later, a new UTC day but the same night: nothing more
        host.t += 3600
        status = self.run_once(host)
        self.assertEqual(status["reason"], "daily time budget used")
        self.assertEqual(
            sum(1 for c in host.calls if c[:3] in ([SCRUB_NS["BTRFS"], "scrub", "start"], [SCRUB_NS["BTRFS"], "scrub", "resume"])),
            starts,
        )
        # the next night has its own budget
        host.t += SCRUB_DAY
        self.run_once(host)
        self.assertIn([SCRUB_NS["BTRFS"], "scrub", "resume", "/mnt/cocalc"], host.calls)

    def test_an_overdue_scrub_stopped_by_the_last_cancel_stays_overdue(self):
        host = ScrubFakeHost(total=2 * 10**12)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]) + 10 * SCRUB_DAY)
        start = host.t

        def busy(h):
            if h.t - start > 600:
                h.psi = 9.0

        host.on_sleep = busy
        host.cancel_fails = True
        cancels = []
        orig_run = host.run

        def run(args):
            if args[:3] == [SCRUB_NS["BTRFS"], "scrub", "cancel"]:
                cancels.append(args)
                host.cancel_fails = len(cancels) <= 10
            return orig_run(args)

        host.run = run
        status = self.run_once(host)
        self.assertEqual(status["state"], "overdue")
        self.assertIn("overdue_since", status)
        self.assertEqual(host.scrub, "interrupted")

    def test_a_run_killed_before_its_start_doesnt_count_the_last_scrub(self):
        host = ScrubFakeHost()
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        status = self.run_once(host)  # the first scrub completes
        self.assertEqual(host.scrub, "finished")
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        orig_run = host.run
        start = [SCRUB_NS["BTRFS"], "scrub", "start", "/mnt/cocalc"]

        def killed_at_start(args):
            if args == start:
                raise SystemExit(137)  # after current was saved, before the start
            return orig_run(args)

        host.run = killed_at_start
        with self.assertRaises(SystemExit):
            self.run_once(host)
        host.run = orig_run
        # the kernel still says "finished" (the last scrub): a new one runs
        host.t += 600
        resumed_at = host.t
        status = self.run_once(host)
        self.assertEqual(sum(1 for c in host.calls if c == start), 2)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(status["last_completed"]["started_at"], SCRUB_NS["iso"](resumed_at))

    def test_not_btrfs_is_reported_and_nothing_runs(self):
        host = ScrubFakeHost()
        host.run = lambda args: (0, "ext4 abc\n", "")
        self.assertEqual(self.run_once(host)["state"], "unsupported")

    def test_default_speed_without_balanced_capacity(self):
        host = ScrubFakeHost()
        host.read = lambda path, orig=host.read: (_ for _ in ()).throw(OSError(path)) if path.endswith("project-io-capacity.json") else orig(path)
        status = self.run_once(host)
        host.t = scrub_night_after(SCRUB_NS["parse_iso"](status["due_at"]))
        self.run_once(host)
        self.assertEqual(set(host.speed_seen), {str(50 * 2**20)})


class BtrfsScrubInstallTest(unittest.TestCase):
    def test_installs_an_hourly_timer_for_a_root_oneshot(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = make_cfg(tmpdir)
            paths = {
                "script_path": Path(tmpdir) / "cocalc-btrfs-scrub",
                "service_path": Path(tmpdir) / "cocalc-btrfs-scrub.service",
                "timer_path": Path(tmpdir) / "cocalc-btrfs-scrub.timer",
            }
            recorded = []
            with mock.patch.object(
                bootstrap,
                "run_cmd",
                lambda _cfg, args, desc, **kwargs: recorded.append(args)
                or subprocess.CompletedProcess(args, 0, stdout=""),
            ), mock.patch.object(bootstrap, "log_line", lambda *_a, **_k: None):
                bootstrap.configure_btrfs_scrub(cfg, **paths)
            self.assertEqual(
                paths["script_path"].read_text(), bootstrap.BTRFS_SCRUB_SCRIPT
            )
            self.assertEqual(oct(paths["script_path"].stat().st_mode & 0o777), "0o755")
            unit = paths["service_path"].read_text()
            self.assertIn("Type=oneshot", unit)
            self.assertIn("TimeoutStartSec=25h", unit)
            self.assertIn("--status-dir /var/lib/cocalc-btrfs-scrub", unit)
            self.assertIn("--status-group " + cfg.ssh_user, unit)
            self.assertIn("Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin", unit)
            self.assertIn("ProtectSystem=full", unit)
            self.assertIn("ProtectHome=yes", unit)
            self.assertIn("RestrictSUIDSGID=yes", unit)
            self.assertIn("ConditionPathIsMountPoint=/mnt/cocalc", unit)
            self.assertNotIn("User=", unit)
            timer = paths["timer_path"].read_text()
            self.assertIn("OnCalendar=hourly", timer)
            self.assertIn("Persistent=true", timer)
            # the timer, not the scrub itself
            self.assertIn(
                ["systemctl", "enable", "--now", "cocalc-btrfs-scrub.timer"], recorded
            )
            self.assertFalse(
                [a for a in recorded if "cocalc-btrfs-scrub.service" in a]
            )

    def test_reconcile_installs_it(self) -> None:
        source = inspect.getsource(bootstrap)
        self.assertEqual(source.count("configure_btrfs_scrub(cfg)"), 2)

    def test_matches_bootstraps_disk_capacity_formula(self) -> None:
        policy = {"__name__": "project_io_policy_test"}
        exec(bootstrap.PROJECT_IO_POLICY_HELPER, policy)
        for size in (100 * 2**30, 500 * 2**30, 1000 * 10**9, 4000 * 2**30):
            self.assertEqual(
                SCRUB_NS["balanced_read_bps"](size),
                policy["balanced_device_capacity"](
                    {"provider": "gcp", "disk_type": "balanced", "size_bytes": size}
                )["physical_read_bps"],
            )


class ToolsArtifactLockTest(unittest.TestCase):
    """The tools lock is taken without following or changing anything in the
    tools directory by path."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "tools"
        self.root.mkdir()
        self.lock = self.root / ".artifact.lock"
        timeout = mock.patch.object(bootstrap, "bootstrap_lock_timeout_seconds", return_value=1)
        timeout.start()
        self.addCleanup(timeout.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def hold(self):
        with bootstrap.tools_artifact_lock(str(self.root)):
            probe = subprocess.run(["flock", "-n", str(self.lock), "true"])
            self.assertEqual(probe.returncode, 1)  # held

    def test_a_valid_lock_is_kept_and_held(self) -> None:
        self.lock.write_text("")
        self.lock.chmod(0o644)
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertEqual(self.lock.stat().st_ino, inode)

    def test_a_planted_symlink_is_replaced_never_followed(self) -> None:
        outside = self.base / "outside-file"
        outside.write_text("original")
        outside.chmod(0o640)
        os.symlink(outside, self.lock)
        self.hold()
        self.assertEqual(oct(outside.stat().st_mode & 0o777), "0o640")
        self.assertEqual(outside.read_text(), "original")
        info = self.lock.lstat()
        self.assertTrue(stat.S_ISREG(info.st_mode))
        self.assertEqual(info.st_uid, os.geteuid())
        self.assertEqual(oct(info.st_mode & 0o777), "0o644")
        # a dangling symlink, too (O_CREAT never follows it)
        self.lock.unlink()
        os.symlink(self.base / "dangling-target", self.lock)
        self.hold()
        self.assertFalse((self.base / "dangling-target").exists())

    def test_a_lock_others_may_write_is_replaced(self) -> None:
        self.lock.write_text("")
        self.lock.chmod(0o666)
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertNotEqual(self.lock.stat().st_ino, inode)
        self.assertEqual(oct(self.lock.stat().st_mode & 0o777), "0o644")
        # a hard link to it elsewhere counts as not ours either
        os.link(self.lock, self.base / "elsewhere")
        inode = self.lock.stat().st_ino
        self.hold()
        self.assertNotEqual(self.lock.stat().st_ino, inode)

    def test_a_symlinked_tools_root_is_refused(self) -> None:
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()
        os.symlink(elsewhere, self.base / "linked")
        with self.assertRaises(RuntimeError):
            with bootstrap.tools_artifact_lock(str(self.base / "linked")):
                pass
        self.assertFalse((elsewhere / ".artifact.lock").exists())

    def test_a_replant_during_replacement_fails_closed(self) -> None:
        outside = self.base / "outside-file"
        outside.write_text("original")
        outside.chmod(0o640)
        os.symlink(outside, self.lock)
        original = bootstrap._replace_tools_lock

        def replace_then_replant(dirfd):
            original(dirfd)
            self.lock.unlink()
            os.symlink(outside, self.lock)

        with mock.patch.object(bootstrap, "_replace_tools_lock", replace_then_replant):
            with self.assertRaises(RuntimeError):
                with bootstrap.tools_artifact_lock(str(self.root)):
                    self.fail("extracted without a valid lock")
        self.assertEqual(oct(outside.stat().st_mode & 0o777), "0o640")
        self.assertEqual(outside.read_text(), "original")



class PersistTmpfilesTest(unittest.TestCase):
    """Finding 028 B-3a: the persist records directory via tmpfiles.d."""

    def test_line_is_a_private_per_boot_directory_of_the_account(self) -> None:
        self.assertEqual(
            bootstrap.persist_tmpfiles_conf("ubuntu"),
            "d /run/cocalc-persist 0700 ubuntu ubuntu -\n",
        )

    def test_refuses_an_account_name_that_could_inject_fields(self) -> None:
        for bad in ["ubuntu root", "ubuntu\nd /etc 0777", "../x", ""]:
            with self.assertRaises(ValueError):
                bootstrap.persist_tmpfiles_conf(bad)

    def test_autostart_writes_and_creates_it(self) -> None:
        source = inspect.getsource(bootstrap.configure_autostart)
        self.assertIn("PERSIST_TMPFILES_CONF", source)
        self.assertIn('"systemd-tmpfiles", "--create", PERSIST_TMPFILES_CONF', source)
        # no unit line provisions it (a restart would remove it)
        pattern = re.compile(r"^\s*RuntimeDirectory=", re.M)
        self.assertIsNotNone(pattern.search("[Service]\nRuntimeDirectory=x\n"))  # can fail
        self.assertIsNone(pattern.search(source))

class OciRuntimeInstallTest(unittest.TestCase):
    """The root step for the pinned crun (option A): one open of the archive,
    every member checked, the copy hashed against the pinned digest."""

    CRUN = b"\x7fELF pretend crun\n" * 64

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.dest = self.base / "libexec" / "cocalc" / "crun"
        self.dest.parent.parent.mkdir()
        self.expected = hashlib.sha256(self.CRUN).hexdigest()

    def archive(self, members) -> Path:
        """members: (name, kind, data) with kind file, dir, symlink or hardlink."""
        path = self.base / f"container-runtime-{len(list(self.base.iterdir()))}.tar.xz"
        with tarfile.open(path, mode="w:xz") as archive:
            for name, kind, data in members:
                info = tarfile.TarInfo(name)
                info.mode = 0o755
                if kind == "dir":
                    info.type = tarfile.DIRTYPE
                    archive.addfile(info)
                elif kind == "symlink":
                    info.type = tarfile.SYMTYPE
                    info.linkname = "/usr/bin/crun"
                    archive.addfile(info)
                elif kind == "hardlink":
                    info.type = tarfile.LNKTYPE
                    info.linkname = "container-runtime/bin/other"
                    archive.addfile(info)
                else:
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
        return path

    def real_layout(self, crun=None):
        return [
            ("container-runtime", "dir", None),
            ("container-runtime/bin", "dir", None),
            ("container-runtime/bin/conmon", "file", b"conmon"),
            ("container-runtime/bin/crun", "file", crun or self.CRUN),
            ("container-runtime/bin/other", "file", b"other"),
        ]

    def install(self, archive: Path, **kwargs):
        opts = dict(
            archive_sha256=hashlib.sha256(archive.read_bytes()).hexdigest(),
            expected=self.expected,
            destination=self.dest,
            owner_uid=os.geteuid(),
            owner_gid=os.getegid(),
            trusted_parents=lambda _path: True,
        )
        opts.update(kwargs)
        return bootstrap.install_oci_runtime_from_archive(archive, **opts)

    def assertRefused(self, members, pattern: str) -> None:
        with self.assertRaisesRegex(RuntimeError, pattern):
            self.install(self.archive(members))
        self.assertFalse(self.dest.exists())
        if self.dest.parent.exists():
            self.assertEqual(list(self.dest.parent.iterdir()), [])

    def test_installs_the_real_layout_once(self) -> None:
        self.assertTrue(self.install(self.archive(self.real_layout())))
        self.assertEqual(self.dest.read_bytes(), self.CRUN)
        self.assertEqual(stat.S_IMODE(self.dest.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(self.dest.parent.stat().st_mode), 0o755)
        self.assertEqual(sorted(p.name for p in self.dest.parent.iterdir()), ["crun"])
        # already the pinned crun: nothing is rewritten
        inode = self.dest.stat().st_ino
        self.assertFalse(self.install(self.archive(self.real_layout())))
        self.assertEqual(self.dest.stat().st_ino, inode)

    def test_replaces_a_wrong_crun(self) -> None:
        self.dest.parent.mkdir(mode=0o755)
        os.chmod(self.dest.parent, 0o755)
        self.dest.write_bytes(b"not crun")
        os.chmod(self.dest, 0o755)
        self.assertTrue(self.install(self.archive(self.real_layout())))
        self.assertEqual(self.dest.read_bytes(), self.CRUN)

    def test_completes_short_writes(self) -> None:
        real_write = os.write

        def short(fd, data):
            return real_write(fd, bytes(data[: max(1, len(data) // 3)]))

        with mock.patch.object(bootstrap.os, "write", short):
            self.assertTrue(self.install(self.archive(self.real_layout())))
        self.assertEqual(self.dest.read_bytes(), self.CRUN)

    def test_a_bad_copy_keeps_the_old_crun(self) -> None:
        self.dest.parent.mkdir(mode=0o755)
        os.chmod(self.dest.parent, 0o755)
        self.dest.write_bytes(b"old crun")
        os.chmod(self.dest, 0o755)
        real_write = os.write
        # the bytes reach the disk wrong (hashing the intended bytes misses it)
        def corrupting(fd, data):
            return real_write(fd, bytes(data).replace(b"pretend", b"PRETEND"))

        with mock.patch.object(bootstrap.os, "write", corrupting):
            with self.assertRaisesRegex(RuntimeError, "copy of .* is not the pinned crun"):
                self.install(self.archive(self.real_layout()))
        self.assertEqual(self.dest.read_bytes(), b"old crun")
        self.assertEqual(sorted(p.name for p in self.dest.parent.iterdir()), ["crun"])
        # a write that makes no progress fails too
        with mock.patch.object(bootstrap.os, "write", lambda fd, data: 0):
            with self.assertRaisesRegex(RuntimeError, "short write"):
                self.install(self.archive(self.real_layout()))
        self.assertEqual(self.dest.read_bytes(), b"old crun")

    def marker(self, **kwargs):
        opts = dict(
            destination=self.dest.parent / ".separate-uid-installed",
            owner_uid=os.geteuid(),
            owner_gid=os.getegid(),
            trusted_parents=lambda _path: True,
        )
        opts.update(kwargs)
        return bootstrap.install_separate_uid_marker(**opts)

    def test_writes_and_verifies_the_separate_uid_marker(self) -> None:
        self.assertTrue(self.marker())
        path = self.dest.parent / ".separate-uid-installed"
        st = os.lstat(path)
        self.assertTrue(stat.S_ISREG(st.st_mode))
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o444)
        self.assertEqual(st.st_nlink, 1)
        self.assertEqual(st.st_size, 0)
        self.assertEqual(sorted(p.name for p in self.dest.parent.iterdir()), [".separate-uid-installed"])
        self.assertFalse(self.marker())  # already there: verified, not rewritten

    def test_the_marker_check_fails_on_a_wrong_mode_or_a_link(self) -> None:
        self.assertTrue(self.marker())
        path = self.dest.parent / ".separate-uid-installed"
        os.chmod(path, 0o644)
        with self.assertRaisesRegex(RuntimeError, "0444 regular file"):
            self.marker()
        os.chmod(path, 0o444)
        os.unlink(path)
        os.symlink(self.base / "elsewhere", path)
        with self.assertRaisesRegex(RuntimeError, "0444 regular file"):
            self.marker()
        os.unlink(path)
        (self.base / "other").write_text("x")
        os.chmod(self.base / "other", 0o444)
        os.link(self.base / "other", path)  # a second link to another file
        with self.assertRaisesRegex(RuntimeError, "0444 regular file"):
            self.marker()

    def test_the_marker_only_on_a_separate_host(self) -> None:
        cfg = make_cfg(self.tmp.name)
        bundle = replace(cfg.tools_bundle, url="https://example.invalid/c.tar.xz", sha256="a" * 64, remote=str(self.base / "c.tar.xz"))
        with mock.patch.object(bootstrap, "install_oci_runtime_from_archive", return_value=False), mock.patch.object(
            bootstrap, "install_separate_uid_marker"
        ) as marker:
            REAL_INSTALL_OCI_RUNTIME(replace(cfg, project_runtime_uid_mode="keep-id"), bundle)
            marker.assert_not_called()
            REAL_INSTALL_OCI_RUNTIME(replace(cfg, project_runtime_uid_mode="separate"), bundle)
            marker.assert_called_once_with()
            marker.side_effect = RuntimeError("not a 0:0 0444 regular file")
            with self.assertRaisesRegex(RuntimeError, "0444"):
                REAL_INSTALL_OCI_RUNTIME(replace(cfg, project_runtime_uid_mode="separate"), bundle)

    def test_the_marker_path_is_the_daemons(self) -> None:
        self.assertEqual(str(bootstrap.SEPARATE_UID_MARKER), "/usr/local/libexec/cocalc/.separate-uid-installed")

    def test_refuses_a_top_level_bin_crun(self) -> None:
        self.assertRefused([("bin", "dir", None), ("bin/crun", "file", self.CRUN)], "exactly one")

    def test_refuses_two_cruns_including_a_dot_slash_alias(self) -> None:
        crun = ("container-runtime/bin/crun", "file", self.CRUN)
        self.assertRefused(self.real_layout() + [crun], "twice")
        self.assertRefused(
            self.real_layout() + [("./container-runtime/bin/crun", "file", self.CRUN)],
            "bad member name",
        )

    def test_refuses_bad_member_names(self) -> None:
        for name in (
            "container-runtime/../bin/crun",
            "/container-runtime/bin/crun",
            "container-runtime//bin/crun",
            "container-runtime/./bin/crun",
        ):
            with self.subTest(name=name):
                self.assertRefused(self.real_layout() + [(name, "file", b"x")], "bad member name")

    def test_refuses_a_link_or_oversize_crun(self) -> None:
        layout = [m for m in self.real_layout() if m[0] != "container-runtime/bin/crun"]
        for kind in ("symlink", "hardlink"):
            with self.subTest(kind=kind):
                self.assertRefused(
                    layout + [("container-runtime/bin/crun", kind, None)], "not a regular file"
                )
        with mock.patch.object(bootstrap, "OCI_RUNTIME_MAX_BYTES", 16):
            self.assertRefused(self.real_layout(), "too large")

    def test_refuses_a_crun_that_is_not_the_pinned_digest(self) -> None:
        self.assertRefused(self.real_layout(crun=b"another crun"), "not the pinned crun")

    def test_refuses_an_archive_with_another_checksum_or_behind_a_link(self) -> None:
        archive = self.archive(self.real_layout())
        with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
            self.install(archive, archive_sha256="0" * 64)
        link = self.base / "link.tar.xz"
        link.symlink_to(archive)
        with self.assertRaises(OSError):
            self.install(link)
        self.assertFalse(self.dest.exists())

    def test_refuses_a_destination_directory_in_another_shape(self) -> None:
        archive = self.archive(self.real_layout())
        self.dest.parent.mkdir()
        os.chmod(self.dest.parent, 0o755)
        # not root-owned (the default owner is root)
        with self.assertRaisesRegex(RuntimeError, "is not 0:0 without group/other write"):
            self.install(archive, owner_uid=0, owner_gid=0)
        os.chmod(self.dest.parent, 0o775)
        with self.assertRaisesRegex(RuntimeError, "without group/other write"):
            self.install(archive)
        os.chmod(self.dest.parent, 0o757)
        with self.assertRaisesRegex(RuntimeError, "without group/other write"):
            self.install(archive)
        # any other mode without group/other write is a valid existing
        # directory, and is left as it is
        for mode in (0o700, 0o711, 0o755):
            os.chmod(self.dest.parent, mode)
            self.install(archive)
            self.assertEqual(stat.S_IMODE(os.stat(self.dest.parent).st_mode), mode)
            os.unlink(self.dest)
        os.rmdir(self.dest.parent)
        self.dest.parent.symlink_to(self.base)
        with self.assertRaisesRegex(RuntimeError, "not a directory"):
            self.install(archive)
        self.dest.parent.unlink()
        # a directory above that isn't root-owned
        with self.assertRaisesRegex(RuntimeError, "isn't root-owned"):
            self.install(archive, trusted_parents=None)

    def test_opens_the_archive_exactly_once(self) -> None:
        archive = self.archive(self.real_layout())
        real_open = os.open
        opened = []

        def spy(path, *args, **kwargs):
            if str(path) == str(archive):
                opened.append(path)
            return real_open(path, *args, **kwargs)

        with mock.patch.object(bootstrap.os, "open", spy), mock.patch(
            "builtins.open", side_effect=AssertionError("open by path")
        ):
            self.assertTrue(self.install(archive))
        self.assertEqual(len(opened), 1)

    def test_the_pinned_digest_is_the_repository_pins_file(self) -> None:
        source = Path(__file__).resolve().parents[3] / "backend" / "podman" / "container-runtime-pins.json"
        raw = source.read_bytes()
        self.assertEqual(bootstrap.CONTAINER_RUNTIME_PINS, json.loads(raw))
        generated = (Path(__file__).resolve().parent / "bootstrap.py").read_bytes()
        quote = b"'" * 3
        self.assertIn(b"CONTAINER_RUNTIME_PINS = json.loads(r" + quote + raw + quote + b")", generated)
        pins = json.loads(raw)["crun"]["sha256"]
        self.assertEqual(bootstrap.pinned_crun_sha256("x86_64"), pins["amd64"])
        self.assertEqual(bootstrap.pinned_crun_sha256("aarch64"), pins["arm64"])
        with self.assertRaisesRegex(RuntimeError, "no pinned crun"):
            bootstrap.pinned_crun_sha256("riscv64")
        self.assertEqual(str(bootstrap.OCI_RUNTIME_PATH), "/usr/local/libexec/cocalc/crun")

    def test_a_failure_fails_bootstrap_only_on_a_separate_host(self) -> None:
        cfg = make_cfg(self.tmp.name)
        bundle = replace(
            cfg.tools_bundle, url="https://example.invalid/c.tar.xz", sha256="a" * 64,
            remote=str(self.base / "missing.tar.xz"),
        )
        failing = mock.patch.object(
            bootstrap, "install_oci_runtime_from_archive",
            side_effect=RuntimeError("not the pinned crun"),
        )
        with failing:
            REAL_INSTALL_OCI_RUNTIME(replace(cfg, project_runtime_uid_mode="keep-id"), bundle)
            with self.assertRaisesRegex(RuntimeError, "not the pinned crun"):
                REAL_INSTALL_OCI_RUNTIME(replace(cfg, project_runtime_uid_mode="separate"), bundle)
        self.assertIn("could not install the pinned crun", Path(cfg.log_file).read_text())

    def test_downloads_the_archive_when_it_is_missing_or_older(self) -> None:
        cfg = replace(make_cfg(self.tmp.name), project_runtime_uid_mode="separate")
        bundle = replace(
            cfg.tools_bundle, url="https://example.invalid/c.tar.xz", sha256="a" * 64,
            remote=str(self.base / "c.tar.xz"),
        )
        calls = []

        def install(*_args, **_kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("container runtime bundle checksum mismatch")
            return True

        with mock.patch.object(bootstrap, "install_oci_runtime_from_archive", install), mock.patch.object(
            bootstrap, "download_file"
        ) as download, mock.patch.object(bootstrap, "install_separate_uid_marker"):
            REAL_INSTALL_OCI_RUNTIME(cfg, bundle)
        download.assert_called_once_with(cfg, bundle.url, bundle.remote)
        self.assertEqual(len(calls), 2)


class ProjectExecInstallTest(unittest.TestCase):
    """bootstrap.py renders and installs project-exec (root's, at the
    canonical path), then the root-owned identity record project-runner's
    separate-mode gate reads, then the operator's launcher."""

    ROOT = Path(__file__).resolve().parents[3]

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = self.tmp.name
        self.home = f"{self.base}/home/tester"
        os.makedirs(self.home)
        os.makedirs(f"{self.base}/etc")
        os.makedirs(f"{self.base}/usr/local")
        self.passwd = f"{self.base}/passwd"
        self.write_passwd(f"tester:x:{os.getuid()}:{os.getgid()}::{self.home}:/bin/bash\n")
        self.cfg = replace(
            make_cfg(self.base),
            bootstrap_user="tester",
            bootstrap_home=self.home,
            bootstrap_root=self.home + "/cocalc-host",
            ssh_user="tester",
            project_runtime_uid_mode="keep-id",
        )
        self.logged: list[str] = []
        patcher = mock.patch.object(bootstrap, "log_line", lambda _cfg, line: self.logged.append(line))
        patcher.start()
        self.addCleanup(patcher.stop)

    def write_passwd(self, text: str) -> None:
        Path(self.passwd).write_text(text, encoding="utf-8")
        os.chmod(self.passwd, 0o644)

    def kwargs(self) -> dict:
        return dict(
            anchor=self.base,
            exec_dir=f"{self.base}/usr/local/libexec/cocalc",
            identity_dir=f"{self.base}/etc/cocalc",
            passwd_path=self.passwd,
            trusted={os.getuid()},
        )

    def install(self, cfg=None) -> None:
        bootstrap.install_project_exec(cfg or self.cfg, **self.kwargs())

    def helper(self) -> Path:
        return Path(self.base) / "usr" / "local" / "libexec" / "cocalc" / "project-exec"

    def launcher(self) -> Path:
        return Path(self.home) / "cocalc-host" / "bin" / "project-exec"

    def record(self) -> Path:
        return Path(self.base) / "etc" / "cocalc" / "project-exec-identity"

    def assertRefused(self, reason: str, cfg=None) -> None:
        with self.assertRaises(bootstrap.ProjectExecInstallError) as ctx:
            self.install(cfg)
        self.assertEqual(ctx.exception.reason, reason, str(ctx.exception))

    # the render
    def test_the_render_pins_the_runtime_and_depends_on_no_caller_state(self) -> None:
        text = bootstrap.project_exec_text()
        self.assertIn(f"separate) runtime=(--runtime {bootstrap.OCI_RUNTIME_PATH}) ;;", text)
        self.assertIn("keep-id) runtime=() ;;", text)
        self.assertNotIn("__", text)
        # no sibling script, no PATH lookup of podman, no caller HOME
        for absent in ("as-runtime", "SCRIPT_DIR", "BASH_SOURCE", "$HOME", "command -v"):
            self.assertNotIn(absent, text)
        self.assertIn(f"record={bootstrap.PROJECT_EXEC_IDENTITY_DIR}/{bootstrap.PROJECT_EXEC_IDENTITY_NAME}\n", text)
        self.assertIn(f'= {bootstrap.PROJECT_EXEC_PATH} ] || malformed', text)
        self.assertEqual(text.count('"${runtime[@]}" exec "$container" "$@"'), 2)
        self.assertEqual(os.path.dirname(bootstrap.PROJECT_EXEC_PATH), str(bootstrap.OCI_RUNTIME_PATH.parent))

    def test_project_runner_pins_this_render(self) -> None:
        gate = (self.ROOT / "project-runner" / "run" / "project-exec-gate.ts").read_text(encoding="utf-8")
        m = re.search(r'PROJECT_EXEC_SHA256 =\s*"([0-9a-f]{64})"', gate)
        self.assertIsNotNone(m)
        self.assertEqual(m.group(1), bootstrap.project_exec_sha256())

    def rendered(
        self, d: Path, base_env: Path, local_env: Path, *, uid: int | None = None, users: dict | None = None
    ) -> Path:
        """The render with its fixed paths moved under d: the record (this
        test's uid stands in for root), the env files, sudo, id (users maps a
        name to its live "uid gid"; the record's tester by default) and the
        managed podman, a stub that prints its environment's runtime dir and
        argv."""
        uid = os.getuid() if uid is None else uid
        users = {"tester": f"{uid} {os.getgid()}"} if users is None else users
        (d / "users").write_text("".join(f"{k} {v}\n" for k, v in users.items()), encoding="utf-8")
        (d / "id").write_text(
            "#!/bin/sh\n"
            '[ "$#" = 1 ] && exec /usr/bin/id "$1"\n'
            f'line=$(grep "^$3 " {d}/users) || {{ echo "id: $3: no such user" >&2; exit 1; }}\n'
            'set -- "$1" $line\n'
            'case "$1" in -u) echo "$3";; -g) echo "$4";; esac\n',
            encoding="utf-8",
        )
        os.chmod(d / "id", 0o755)
        rec = d / "project-exec-identity"
        rec.write_bytes(
            bootstrap.identity_record_bytes("tester", uid, os.getgid(), bootstrap.PROJECT_EXEC_PATH, "0" * 64)
        )
        os.chmod(rec, 0o644)
        current = d / "container-runtime"
        (current / "bin").mkdir(parents=True)
        (current / "bin" / "podman").write_text(
            '#!/bin/sh\necho "podman $@"\necho "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" >&2\n', encoding="utf-8"
        )
        os.chmod(current / "bin" / "podman", 0o755)
        (d / "sudo").write_text('#!/bin/sh\necho "sudo $1 $2 $3 $4" >&2\nshift 4\nexec "$@"\n', encoding="utf-8")
        os.chmod(d / "sudo", 0o755)
        script = (
            bootstrap.project_exec_text()
            .replace(f"record={bootstrap.PROJECT_EXEC_IDENTITY_DIR}/{bootstrap.PROJECT_EXEC_IDENTITY_NAME}", f"record={rec}")
            .replace('!= "0 644"', f'!= "{os.getuid()} 644"')
            .replace("base_env=/etc/cocalc/project-host.env", f"base_env={base_env}")
            .replace("local_env=/etc/cocalc/project-host.local.env", f"local_env={local_env}")
            .replace("runtime_current=/opt/cocalc/container-runtime/current", f"runtime_current={current}")
            .replace("exec /usr/bin/sudo ", f"exec {d}/sudo ")
            .replace("/usr/bin/id ", f"{d}/id ")
        )
        for fixed in ("/etc/cocalc/", "/opt/cocalc/container-runtime", "/usr/bin/sudo", '"0 644"', "/usr/bin/id"):
            self.assertNotIn(fixed, script)
        (d / "project-exec").write_text(script, encoding="utf-8")
        os.chmod(d / "project-exec", 0o755)
        return d / "project-exec"

    def test_the_rendered_script_runs_each_mode(self) -> None:
        d = Path(self.base) / "run"
        d.mkdir()
        env_file = d / "project-host.local.env"
        self.rendered(d, d / "project-host.env", env_file)

        def run(env):
            if env is None:
                env_file.unlink(missing_ok=True)
            else:
                env_file.write_text(env, encoding="utf-8")
            return subprocess.run(
                ["bash", str(d / "project-exec"), "1111", "ls", "-l"], capture_output=True, text=True
            )

        P = str(bootstrap.OCI_RUNTIME_PATH)
        first = run(None)
        self.assertEqual(first.stdout, "podman exec project-1111 ls -l\n")
        # the runtime user's own runtime dir, from the record's uid
        self.assertIn(f"XDG_RUNTIME_DIR=/mnt/cocalc/data/tmp/cocalc-podman-runtime-{os.getuid()}\n", first.stderr)
        self.assertNotIn("sudo", first.stderr)
        self.assertEqual(run("COCALC_PROJECT_RUNTIME_UID_MODE=keep-id\n").stdout, "podman exec project-1111 ls -l\n")
        for line in [
            "COCALC_PROJECT_RUNTIME_UID_MODE=separate",
            'COCALC_PROJECT_RUNTIME_UID_MODE="separate"',
        ]:
            self.assertEqual(run(line + "\n").stdout, f"podman --runtime {P} exec project-1111 ls -l\n")
        # as project-host reads it, "export KEY=..." is another key (the full
        # table is test_the_helper_reads_the_mode_as_project_host_does)
        self.assertEqual(
            run('export COCALC_PROJECT_RUNTIME_UID_MODE="separate"\n').stdout, "podman exec project-1111 ls -l\n"
        )
        bad = run("COCALC_PROJECT_RUNTIME_UID_MODE=separte\n")
        self.assertEqual((bad.returncode, bad.stdout), (1, ""))
        self.assertIn("refused", bad.stderr)
        if os.geteuid() != 0:
            env_file.write_text("COCALC_PROJECT_RUNTIME_UID_MODE=separate\n", encoding="utf-8")
            os.chmod(env_file, 0)
            unreadable = subprocess.run(["bash", str(d / "project-exec"), "1", "x"], capture_output=True, text=True)
            self.assertEqual((unreadable.returncode, unreadable.stdout), (1, ""))

    def test_the_rendered_script_runs_podman_as_the_recorded_runtime_user(self) -> None:
        d = Path(self.base) / "other"
        d.mkdir()
        script = self.rendered(d, d / "project-host.env", d / "project-host.local.env", uid=os.getuid() + 1)
        # (the default users table maps tester to the record's uid)
        run = subprocess.run(["bash", str(script), "1", "id"], capture_output=True, text=True, cwd=self.home)
        self.assertEqual(run.stdout, "podman exec project-1 id\n", run.stderr)
        self.assertIn("sudo -H -u tester --", run.stderr)
        self.assertIn(f"cocalc-podman-runtime-{os.getuid() + 1}", run.stderr)

    def test_the_rendered_script_reads_the_record_by_the_shared_grammar(self) -> None:
        # every case of the table the daemon's and bootstrap.py's parsers use
        cases = json.loads(
            (self.ROOT / "project-runner" / "run" / "fixtures" / "project-exec-identity-cases.json").read_text(
                encoding="utf-8"
            )
        )
        d = Path(self.base) / "grammar"
        d.mkdir()
        script = self.rendered(d, d / "project-host.env", d / "project-host.local.env")
        rec = d / "project-exec-identity"
        for case in cases:
            with self.subTest(case["name"]):
                rec.write_bytes(case["record"].encode("utf-8"))
                os.chmod(rec, 0o644)
                run = subprocess.run(["bash", str(script), "1", "id"], capture_output=True, text=True)
                malformed = "is malformed or names another helper" in run.stderr
                self.assertEqual(malformed, not case["valid"], run.stderr)
                if not case["valid"]:
                    self.assertEqual((run.returncode, run.stdout), (1, ""))

    def test_the_rendered_script_refuses_a_name_whose_ids_changed(self) -> None:
        uid, gid = os.getuid(), os.getgid()
        for name, users in [
            ("the name now another uid", {"tester": f"{uid + 1} {gid}"}),
            ("the name now another gid", {"tester": f"{uid} {gid + 1}"}),
            ("the name gone", {}),
        ]:
            with self.subTest(name):
                d = Path(self.base) / f"ids-{len(users)}-{abs(hash(name)) % 1000}"
                d.mkdir()
                script = self.rendered(d, d / "project-host.env", d / "project-host.local.env", users=users)
                run = subprocess.run(["bash", str(script), "1", "id"], capture_output=True, text=True)
                self.assertEqual((run.returncode, run.stdout), (1, ""), run.stderr)
                self.assertIn("is no longer uid", run.stderr)

    def test_the_rendered_script_refuses_without_a_good_record(self) -> None:
        d = Path(self.base) / "rec"
        d.mkdir()
        script = self.rendered(d, d / "project-host.env", d / "project-host.local.env")
        rec = d / "project-exec-identity"
        good = rec.read_bytes()
        for name, change in [
            ("missing", lambda: rec.unlink()),
            ("mode 0664", lambda: os.chmod(rec, 0o664)),
            ("another helper", lambda: rec.write_bytes(good.replace(bootstrap.PROJECT_EXEC_PATH.encode(), b"/tmp/x"))),
            ("the old version", lambda: rec.write_bytes(b"v1" + good[2:])),
            ("a second line", lambda: rec.write_bytes(good + good)),
            ("no final newline", lambda: rec.write_bytes(good[:-1])),
            ("a NUL byte", lambda: rec.write_bytes(good[:-1] + b"\x00\n")),
            ("a symlink", lambda: (rec.unlink(), (d / "elsewhere").write_bytes(good), rec.symlink_to(d / "elsewhere"))),
        ]:
            with self.subTest(name):
                change()
                run = subprocess.run(["bash", str(script), "1", "id"], capture_output=True, text=True)
                self.assertEqual((run.returncode, run.stdout), (1, ""), run.stderr)
                for p in (rec, d / "elsewhere"):
                    if p.is_symlink() or p.exists():
                        p.unlink()
                rec.write_bytes(good)
                os.chmod(rec, 0o644)

    def test_the_helper_reads_the_mode_as_project_host_does(self) -> None:
        # the table project-host's daemon-env-mode.test.ts checks parseEnvFile on
        cases = json.loads(
            (Path(__file__).resolve().parent / "project-exec-mode-cases.json").read_text(encoding="utf-8")
        )
        d = Path(self.base) / "mode"
        d.mkdir()
        base, local = d / "project-host.env", d / "project-host.local.env"
        self.rendered(d, base, local)
        P = str(bootstrap.OCI_RUNTIME_PATH)
        expected = {
            "keep-id": (0, "podman exec project-1 true\n"),
            "separate": (0, f"podman --runtime {P} exec project-1 true\n"),
            "invalid": (1, ""),
        }
        self.assertEqual({c["mode"] for c in cases}, set(expected))
        for case in cases:
            with self.subTest(case["name"]):
                for path, text in ((base, case["base"]), (local, case["local"])):
                    if text is None:
                        path.unlink(missing_ok=True)
                    else:
                        path.write_text(text, encoding="utf-8")
                run = subprocess.run(["bash", str(d / "project-exec"), "1", "true"], capture_output=True, text=True)
                self.assertEqual((run.returncode, run.stdout), expected[case["mode"]], run.stderr)

    # the shared grammar
    def test_the_record_grammar_matches_project_runner_case_for_case(self) -> None:
        cases = json.loads(
            (self.ROOT / "project-runner" / "run" / "fixtures" / "project-exec-identity-cases.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertGreater(len(cases), 20)
        for case in cases:
            parsed = bootstrap.parse_identity_record(case["record"].encode("utf-8"))
            self.assertEqual(parsed is not None, case["valid"], case["name"])

    def test_the_writer_never_writes_what_the_reader_rejects(self) -> None:
        sha = "0" * 64
        P = bootstrap.PROJECT_EXEC_PATH
        for path in ["/home/a b", "/home/a\tb", "/home/\u00e9", "home/x", "/", "/a//b", "/a/./b", "/a/../b", "/a/", "/home/x", P + "/"]:
            with self.assertRaises(bootstrap.ProjectExecInstallError, msg=repr(path)):
                bootstrap.identity_record_bytes("tester", 1, 1, path, sha)
        with self.assertRaises(bootstrap.ProjectExecInstallError):
            bootstrap.identity_record_bytes("tester", 4294967295, 1, P, sha)
        with self.assertRaises(bootstrap.ProjectExecInstallError):
            bootstrap.identity_record_bytes("Tester", 1, 1, P, sha)
        data = bootstrap.identity_record_bytes("tester", 0, 7, P, sha)
        self.assertEqual(bootstrap.parse_identity_record(data), ("tester", 0, 7, P, sha))

    # a fresh install
    def test_installs_the_helper_then_the_record_then_the_launcher(self) -> None:
        self.install()
        data = self.record().read_bytes()
        self.assertEqual(
            bootstrap.parse_identity_record(data),
            ("tester", os.getuid(), os.getgid(), bootstrap.PROJECT_EXEC_PATH, bootstrap.project_exec_sha256()),
        )
        self.assertEqual(stat.S_IMODE(self.record().stat().st_mode), 0o644)
        self.assertEqual(hashlib.sha256(self.helper().read_bytes()).hexdigest(), bootstrap.project_exec_sha256())
        self.assertEqual(stat.S_IMODE(self.helper().stat().st_mode), 0o755)
        self.assertEqual(
            self.launcher().read_text(encoding="utf-8"),
            f'#!/bin/sh\nexec {bootstrap.PROJECT_EXEC_PATH} "$@"\n',
        )
        self.assertEqual(stat.S_IMODE(self.launcher().stat().st_mode), 0o755)
        # no temporary file left anywhere
        self.assertEqual(sorted(os.listdir(self.helper().parent)), ["project-exec"])
        self.assertEqual(sorted(os.listdir(self.record().parent)), ["project-exec-identity"])
        self.assertEqual(sorted(os.listdir(self.launcher().parent)), ["project-exec"])

    def test_the_record_names_the_runtime_user_not_the_operator(self) -> None:
        uid, gid = os.getuid(), os.getgid()
        self.write_passwd(
            f"tester:x:{uid}:{gid}::{self.home}:/bin/bash\nrunner:x:{uid + 7}:{gid + 7}::/home/runner:/bin/sh\n"
        )
        self.install(replace(self.cfg, ssh_user="runner"))
        name, ruid, rgid, path, _sha = bootstrap.parse_identity_record(self.record().read_bytes())
        self.assertEqual((name, ruid, rgid, path), ("runner", uid + 7, gid + 7, bootstrap.PROJECT_EXEC_PATH))

    def test_an_old_helper_and_an_old_home_helper_are_replaced(self) -> None:
        for path in (self.helper(), self.launcher()):
            path.parent.mkdir(parents=True)
            path.write_text("old\n", encoding="utf-8")
        self.install()
        self.assertEqual(hashlib.sha256(self.helper().read_bytes()).hexdigest(), bootstrap.project_exec_sha256())
        self.assertIn(bootstrap.PROJECT_EXEC_PATH, self.launcher().read_text(encoding="utf-8"))

    def test_a_symlink_at_the_helper_or_record_is_replaced_not_followed(self) -> None:
        victim = Path(self.base) / "victim"
        victim.write_text("victim\n", encoding="utf-8")
        for path in (self.helper(), self.record(), self.launcher()):
            path.parent.mkdir(parents=True)
            path.symlink_to(victim)
        self.install()
        self.assertEqual(victim.read_text(encoding="utf-8"), "victim\n")
        for path in (self.helper(), self.record(), self.launcher()):
            self.assertFalse(path.is_symlink())

    # refusals, each component
    def test_a_symlinked_or_writable_component_is_refused_at_each_level(self) -> None:
        for level in ["local", "libexec", "cocalc"]:
            for kind in ["symlink", "writable"]:
                with self.subTest(level=level, kind=kind):
                    local = Path(self.base) / "usr" / "local"
                    shutil.rmtree(local, ignore_errors=True)
                    local.mkdir()
                    paths = {"local": local, "libexec": local / "libexec", "cocalc": local / "libexec" / "cocalc"}
                    target = paths[level]
                    if level != "local":
                        target.parent.mkdir(parents=True, exist_ok=True)
                    if kind == "symlink":
                        elsewhere = Path(self.base) / f"elsewhere-{level}"
                        elsewhere.mkdir(exist_ok=True)
                        if level == "local":
                            os.rmdir(local)
                        target.symlink_to(elsewhere, target_is_directory=True)
                    else:
                        target.mkdir(exist_ok=True)
                        os.chmod(target, 0o775)
                    self.assertRefused("helper")
                    # refused before the record
                    self.assertFalse(self.record().exists())
                    if kind == "symlink":
                        self.assertEqual(list(elsewhere.iterdir()), [])
                        target.unlink()
                    else:
                        os.chmod(target, 0o755)

    def test_the_launcher_is_never_fatal_and_is_logged(self) -> None:
        # the operator's home is unsafe: the helper and the record install
        os.chmod(self.home, 0o775)
        self.install()
        self.assertTrue(self.record().exists())
        self.assertFalse(self.launcher().exists())
        self.assertTrue(any("project-exec launcher not installed (not fatal)" in l for l in self.logged), self.logged)

    def test_a_symlinked_identity_dir_is_refused(self) -> None:
        elsewhere = Path(self.base) / "elsewhere"
        elsewhere.mkdir()
        (Path(self.base) / "etc" / "cocalc").symlink_to(elsewhere, target_is_directory=True)
        self.assertRefused("record")
        self.assertEqual(list(elsewhere.iterdir()), [])

    # identity
    def test_identity_refusals(self) -> None:
        uid, gid = os.getuid(), os.getgid()
        for name, passwd in [
            ("no line", "other:x:1:1::/home/other:/bin/sh\n"),
            ("two lines", f"tester:x:{uid}:{gid}::{self.home}:/bin/sh\n" * 2),
            ("malformed", f"tester:x:{uid}:{gid}:{self.home}:/bin/sh\n"),
            ("uid overflow", f"tester:x:99999999999:{gid}::{self.home}:/bin/sh\n"),
            ("control byte", f"tester:x:{uid}:{gid}::{self.home}:/bin/sh\x01\n"),
        ]:
            with self.subTest(name):
                self.write_passwd(passwd)
                self.assertRefused("identity")

    def test_the_runtime_user_must_have_one_passwd_line(self) -> None:
        self.assertRefused("identity", replace(self.cfg, ssh_user="nobody-here"))
        self.assertRefused("identity", replace(self.cfg, ssh_user="Bad Name"))

    def test_nss_is_never_consulted(self) -> None:
        with mock.patch.object(bootstrap.pwd, "getpwnam", side_effect=AssertionError("NSS")):
            self.install()

    def test_an_unsafe_passwd_is_refused(self) -> None:
        real = Path(self.passwd)
        link = Path(self.base) / "passwd-link"
        link.symlink_to(real)
        fifo = Path(self.base) / "passwd-fifo"
        os.mkfifo(fifo)
        for path in [link, fifo]:
            with self.subTest(str(path)), self.assertRaises(bootstrap.ProjectExecInstallError):
                bootstrap.read_passwd_identity("tester", str(path))
        with mock.patch.object(bootstrap, "PASSWD_MAX_BYTES", 4):
            with self.assertRaises(bootstrap.ProjectExecInstallError):
                bootstrap.read_passwd_identity("tester", self.passwd)

    # failures and order
    def test_a_failed_write_leaves_no_temporary_file(self) -> None:
        real = os.fsync
        calls = {"n": 0}

        def failing(fd):
            calls["n"] += 1
            if calls["n"] == 1:  # the helper's file fsync, the first
                raise OSError(errno.EIO, "injected")
            return real(fd)

        with mock.patch.object(bootstrap.os, "fsync", failing):
            self.assertRefused("helper")
        self.assertEqual(os.listdir(self.helper().parent), [])
        self.assertFalse(self.record().exists())

    def test_a_helper_failure_leaves_no_new_record(self) -> None:
        self.helper().parent.mkdir(parents=True)
        self.helper().write_text("old\n", encoding="utf-8")
        self.record().parent.mkdir(parents=True)
        self.record().write_text("old record\n", encoding="utf-8")
        for failure in ("write", "read-back"):
            with self.subTest(failure):
                if failure == "write":
                    real = bootstrap.write_synced_at

                    def fail_helper(dirfd, name, *args):
                        if name == "project-exec":
                            raise OSError(errno.EIO, "injected")
                        return real(dirfd, name, *args)

                    patch = mock.patch.object(bootstrap, "write_synced_at", fail_helper)
                else:
                    real_read = bootstrap.read_back_at
                    patch = mock.patch.object(
                        bootstrap, "read_back_at",
                        lambda dirfd, name, limit: (lambda info_data: (info_data[0], b"tampered"))(
                            real_read(dirfd, name, limit)
                        ) if name == "project-exec" else real_read(dirfd, name, limit),
                    )
                with patch:
                    self.assertRefused("helper")
                self.assertEqual(self.record().read_text(encoding="utf-8"), "old record\n")

    # the outcome by mode
    def test_keep_id_warns_separate_and_invalid_fail(self) -> None:
        self.write_passwd("other:x:1:1::/home/other:/bin/sh\n")
        for mode, fatal in [("keep-id", False), ("separate", True), ("invalid", True)]:
            with self.subTest(mode):
                cfg = replace(self.cfg, project_runtime_uid_mode=mode)
                if fatal:
                    with self.assertRaises(bootstrap.ProjectExecInstallError):
                        REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                else:
                    REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                    self.assertEqual(bootstrap.PROJECT_EXEC_WARNINGS, ["project-exec-install:identity"])
                    self.assertIn(
                        "completed with warning project-exec-install:identity",
                        bootstrap.with_project_exec_warnings("Privileged host helpers reconciled"),
                    )
                    self.assertTrue(any("keep-id, not fatal" in l for l in self.logged))
        bootstrap.PROJECT_EXEC_WARNINGS.clear()
        self.assertEqual(bootstrap.with_project_exec_warnings("done"), "done")

    def test_an_unexpected_os_error_has_the_same_outcome_by_mode(self) -> None:
        # raw OSErrors the install doesn't wrap: a mkdir, a chown (as root), the
        # anchor open, the passwd read
        points = {
            "mkdir": (bootstrap.os, "mkdir"),
            "open": (bootstrap.os, "open"),
            "read": (bootstrap.os, "read"),
            "fstat": (bootstrap.os, "fstat"),
        }
        for point, (module, attr) in points.items():
            for err in (errno.EACCES, errno.ENOSPC):
                for mode, fatal in [("keep-id", False), ("separate", True), ("invalid", True)]:
                    with self.subTest(point=point, err=err, mode=mode):
                        shutil.rmtree(Path(self.base) / "usr" / "local" / "libexec", ignore_errors=True)
                        cfg = replace(self.cfg, project_runtime_uid_mode=mode)
                        with mock.patch.object(module, attr, side_effect=OSError(err, "injected")):
                            if fatal:
                                with self.assertRaises(bootstrap.ProjectExecInstallError):
                                    REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                            else:
                                REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                                self.assertEqual(len(bootstrap.PROJECT_EXEC_WARNINGS), 1)
                                self.assertTrue(
                                    bootstrap.PROJECT_EXEC_WARNINGS[0].startswith("project-exec-install:")
                                )
        bootstrap.PROJECT_EXEC_WARNINGS.clear()

    def test_a_chown_error_has_the_same_outcome_by_mode(self) -> None:
        # as root the walk chowns what it creates; simulate root for that call
        for mode, fatal in [("keep-id", False), ("separate", True)]:
            with self.subTest(mode):
                shutil.rmtree(Path(self.base) / "usr" / "local" / "libexec", ignore_errors=True)
                cfg = replace(self.cfg, project_runtime_uid_mode=mode)
                with mock.patch.object(bootstrap.os, "geteuid", return_value=0), mock.patch.object(
                    bootstrap.os, "fchown", side_effect=OSError(errno.EPERM, "injected")
                ):
                    if fatal:
                        with self.assertRaises(bootstrap.ProjectExecInstallError):
                            REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                    else:
                        REAL_PROJECT_EXEC_STEP(cfg, **self.kwargs())
                        self.assertEqual(len(bootstrap.PROJECT_EXEC_WARNINGS), 1)
        bootstrap.PROJECT_EXEC_WARNINGS.clear()

    def run_scope(self, argv: list[str], mode: str) -> tuple[int, list[tuple[str, str]], list[str]]:
        """main(argv) with every step stubbed except write_helpers' project-exec
        step, whose install fails; returns rc, the statuses and the failures."""
        cfg = replace(self.cfg, project_runtime_uid_mode=mode)
        statuses: list[tuple[str, str]] = []
        failures: list[str] = []
        keep = {
            "main", "run_reconcile", "run_reconcile_helpers", "run_reconcile_environment", "run_bootstrap",
            "parse_only", "project_exec_step", "with_project_exec_warnings", "install_project_exec",
            "write_helpers", "log_line", "report_bootstrap_status", "record_operation_failure",
        }
        scope_fns = [bootstrap.main, bootstrap.run_reconcile, bootstrap.run_reconcile_helpers,
                     bootstrap.run_bootstrap, bootstrap.run_provision]
        called = set()
        for fn in scope_fns:
            called |= set(re.findall(r"\b([a-z_][a-z0-9_]*)\(", inspect.getsource(fn)))
        stubs = [
            n for n in sorted(called - keep)
            if inspect.isfunction(getattr(bootstrap, n, None))
        ]
        with ExitStack() as stack:
            for n in stubs:
                stack.enter_context(mock.patch.object(bootstrap, n, lambda *a, **k: 0))
            stack.enter_context(mock.patch.object(bootstrap, "load_config", lambda *_a, **_k: cfg))
            stack.enter_context(mock.patch.object(bootstrap, "bootstrap_operation_lock", lambda *_a, **_k: contextlib.nullcontext()))
            stack.enter_context(mock.patch.object(bootstrap, "project_exec_step", REAL_PROJECT_EXEC_STEP))
            stack.enter_context(mock.patch.object(bootstrap, "write_helpers", lambda c: bootstrap.project_exec_step(c)))
            stack.enter_context(mock.patch.object(
                bootstrap, "install_project_exec",
                side_effect=bootstrap.ProjectExecInstallError("identity", "injected"),
            ))
            stack.enter_context(mock.patch.object(bootstrap, "report_bootstrap_status", lambda _c, st, msg: statuses.append((st, msg))))
            stack.enter_context(mock.patch.object(bootstrap, "record_operation_failure", lambda _c, _op, why: failures.append(why)))
            rc = bootstrap.main(argv)
        return rc, statuses, failures

    def test_each_installing_scope_reports_the_outcome_by_mode(self) -> None:
        d = ["--bootstrap-dir", self.base]
        scopes = {
            "full": (["reconcile", *d], "Host software reconciled"),
            "helpers": (["helpers", *d], "Privileged host helpers reconciled"),
            "first bootstrap": ([*d], "Finalizing bootstrap"),
            "project_host_bundle": (["--only", "project_host_bundle", *d], "Project-host bundle refreshed"),
        }
        for scope, (argv, message) in scopes.items():
            for mode in ("keep-id", "separate", "invalid"):
                with self.subTest(scope=scope, mode=mode):
                    rc, statuses, failures = self.run_scope(argv, mode)
                    if mode == "keep-id":
                        self.assertEqual(rc, 0)
                        self.assertIn(f"{message} (completed with warning project-exec-install:identity)", [m for _s, m in statuses])
                        self.assertNotIn("error", [s for s, _m in statuses])
                    else:
                        self.assertEqual(rc, 1)
                        errors = [m for st, m in statuses if st == "error"]
                        self.assertTrue(errors and errors[-1].startswith("project-exec-install:identity"), statuses)
                        self.assertNotIn(message, [m for _s, m in statuses])
                        if scope in ("full", "helpers"):
                            self.assertTrue(any(f.startswith("project-exec-install:identity") for f in failures), failures)
        bootstrap.PROJECT_EXEC_WARNINGS.clear()

    def test_the_environment_scope_says_it_did_not_reconcile_the_helpers(self) -> None:
        source = inspect.getsource(bootstrap.run_reconcile_environment)
        self.assertIn("(environment only; helpers not reconciled)", source)
        self.assertNotIn("write_helpers", source)

    def test_a_short_read_back_is_read_to_the_end(self) -> None:
        self.install()
        real = os.read

        def short(fd, n):
            return real(fd, min(n, 7))

        dir_fd = os.open(self.helper().parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with mock.patch.object(bootstrap.os, "read", short):
                _info, data = bootstrap.read_back_at(dir_fd, "project-exec", len(bootstrap.project_exec_text()))
        finally:
            os.close(dir_fd)
        self.assertEqual(hashlib.sha256(data).hexdigest(), bootstrap.project_exec_sha256())

    def test_every_installing_scope_runs_the_step_and_environment_does_not(self) -> None:
        self.assertIn("project_exec_step(cfg)", inspect.getsource(bootstrap.write_helpers))
        for fn in (bootstrap.run_reconcile, bootstrap.run_reconcile_helpers):
            self.assertIn("write_helpers(cfg)", inspect.getsource(fn))
        self.assertIn("run_reconcile(cfg)", inspect.getsource(bootstrap.run_bootstrap))
        self.assertIn("write_helpers(cfg)", inspect.getsource(bootstrap.main))  # --only project_host_bundle
        self.assertNotIn("write_helpers", inspect.getsource(bootstrap.run_reconcile_environment))

    def test_a_fatal_failure_fails_the_helpers_reconcile_with_its_reason(self) -> None:
        cfg = replace(self.cfg, project_runtime_uid_mode="separate")
        failures: list[str] = []
        statuses: list[tuple[str, str]] = []
        err = bootstrap.ProjectExecInstallError("helper", "injected")
        with mock.patch.object(bootstrap, "write_helpers", side_effect=err), mock.patch.object(
            bootstrap, "record_operation_failure", lambda _cfg, _op, why: failures.append(why)
        ), mock.patch.object(
            bootstrap, "report_bootstrap_status", lambda _cfg, state, msg: statuses.append((state, msg))
        ):
            names = [n for n, _ in inspect.getmembers(bootstrap, inspect.isfunction)]
            stubs = [
                mock.patch.object(bootstrap, n, lambda *a, **k: None)
                for n in names
                if n.startswith(("configure_", "reconcile_", "install_privileged", "verify_runtime_sudoers", "ensure_"))
                or n in ("disable_root_podman_units", "migrate_image_root_links", "record_operation_start", "record_operation_success")
            ]
            with ExitStack() as stack:
                for s in stubs:
                    stack.enter_context(s)
                with self.assertRaises(bootstrap.ProjectExecInstallError):
                    bootstrap.run_reconcile_helpers(cfg)
        self.assertTrue(any("helper: injected" in f for f in failures), failures)
        self.assertNotIn("done", [s for s, _ in statuses])


if __name__ == "__main__":
    unittest.main()

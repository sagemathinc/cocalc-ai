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
PROJECT_EXEC_TEMPLATE = r'''
@@bootstrap-include embedded/project-exec.sh@@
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

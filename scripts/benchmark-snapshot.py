#!/usr/bin/env python3
"""Create and compare private benchmark database snapshots on the database host."""

from contextlib import ExitStack, closing, contextmanager
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import signal
import sqlite3
import stat
import struct
import sys
import time
from urllib.parse import quote

TABLES = (
    "benchmark_runs", "benchmark_metrics", "comparison_runs", "comparison_metrics",
    "ci_benchmark_runs", "ci_benchmark_metrics",
)
COPY_NAME = "benchmarks.db"
MANIFEST_NAME = "manifest.json"
STAGING = ".pending"
BACKUP_HOME = ".vlist-benchmark-backups"
LIVE_DATABASE = Path("/home/floor/vlist.io/data/benchmarks.db")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
PATH_FLAGS = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC if hasattr(os, "O_PATH") else 0
MAX_DB_BYTES = 256 * 1024 * 1024
MAX_WAL_BYTES = 64 * 1024 * 1024
MAX_WAL_GROWTH = 16 * 1024 * 1024
SPACE_MARGIN = 64 * 1024 * 1024
COPY_SECONDS = 25
VERIFY_SECONDS = 20
SNAPSHOT_SECONDS = 75
COPY_PAGES = 16
COPY_PAUSE = 0.006
RETAIN_SECONDS = 7 * 86400

# Linux syscall numbers on the supported 64-bit architectures.
LANDLOCK_CREATE_RULESET = 444
LANDLOCK_ADD_RULE = 445
LANDLOCK_RESTRICT_SELF = 446
LANDLOCK_VERSION = 1
LANDLOCK_PATH_BENEATH = 1
PR_SET_NO_NEW_PRIVS = 38

# Handled Landlock ABI 3 filesystem rights. The source receives read-file only.
# No execute, symlink, device, FIFO or socket creation is permitted even inside
# the private tree. seccomp also denies metadata writes and indirect syscalls.
LANDLOCK_RIGHTS = (1 << 15) - 1
LANDLOCK_READ_FILE = 1 << 2
LANDLOCK_PRIVATE = sum(1 << bit for bit in (1, 2, 3, 4, 5, 7, 8, 13, 14))
SECCOMP_ALLOW = 0x7FFF0000
SECCOMP_EPERM = 0x00050001
SNAPSHOT_SYSCALLS = """
    read write readv writev pread64 pwrite64 close openat
    fstat newfstatat statx getdents64 fstatfs statfs access faccessat faccessat2
    lseek fcntl flock fsync fdatasync ftruncate
    mkdir mkdirat rmdir unlink unlinkat rename renameat renameat2
    readlink readlinkat getcwd
    mmap munmap mprotect mremap madvise brk futex
    clock_gettime clock_nanosleep nanosleep
    rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack restart_syscall
    getpid gettid getuid geteuid getgid getegid getrandom
    exit exit_group
""".split()


class SnapshotError(Exception):
    status = "Snapshot rejected."


class Unavailable(SnapshotError):
    status = "Snapshot unavailable."


class ProtectionUnavailable(SnapshotError):
    status = "Snapshot protection unavailable."


class ComparisonFailed(SnapshotError):
    status = "Snapshot comparison failed."


class Busy(SnapshotError):
    status = "Snapshot busy."


class LandlockPath(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]


def linux_protection():
    if sys.platform != "linux" or os.uname().machine not in ("x86_64", "aarch64"):
        raise ProtectionUnavailable()
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    try:
        libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    except AttributeError as error:
        raise ProtectionUnavailable() from error
    if libc.syscall(LANDLOCK_CREATE_RULESET, None, 0, LANDLOCK_VERSION) < 3:
        raise ProtectionUnavailable()
    try:
        seccomp = ctypes.CDLL("libseccomp.so.2")
    except OSError as error:
        raise ProtectionUnavailable() from error
    seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    seccomp.seccomp_init.restype = ctypes.c_void_p
    seccomp.seccomp_release.argtypes = [ctypes.c_void_p]
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    seccomp.seccomp_load.argtypes = [ctypes.c_void_p]
    return libc, seccomp


def confine(private, source_files, protection=None):
    libc, seccomp = protection or linux_protection()
    context = seccomp.seccomp_init(SECCOMP_EPERM)
    if not context:
        raise ProtectionUnavailable()
    try:
        for name in SNAPSHOT_SYSCALLS:
            number = seccomp.seccomp_syscall_resolve_name(name.encode("ascii"))
            # Some native architectures use only the *at variants.
            if number >= 0 and seccomp.seccomp_rule_add(context, SECCOMP_ALLOW, number, 0) != 0:
                raise ProtectionUnavailable()
        if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
            raise ProtectionUnavailable()
        rights = ctypes.c_uint64(LANDLOCK_RIGHTS)
        rules = libc.syscall(LANDLOCK_CREATE_RULESET, ctypes.byref(rights), ctypes.sizeof(rights), 0)
        if rules < 0:
            raise ProtectionUnavailable()
        try:
            grants = [(private, LANDLOCK_PRIVATE)]
            grants.extend((fd, LANDLOCK_READ_FILE) for fd in source_files)
            for fd, allowed in grants:
                path = LandlockPath(allowed, fd)
                if libc.syscall(LANDLOCK_ADD_RULE, rules, LANDLOCK_PATH_BENEATH, ctypes.byref(path), 0) != 0:
                    raise ProtectionUnavailable()
            if libc.syscall(LANDLOCK_RESTRICT_SELF, rules, 0) != 0:
                raise ProtectionUnavailable()
        finally:
            os.close(rules)
        if seccomp.seccomp_load(context) != 0:
            raise ProtectionUnavailable()
    finally:
        seccomp.seccomp_release(context)


def open_directory(path):
    """Open every component without following symlinks."""
    if not path.is_absolute() or ".." in path.parts:
        raise SnapshotError()
    directory = os.open("/", DIR_FLAGS)
    try:
        for part in path.parts[1:]:
            next_fd = os.open(part, DIR_FLAGS, dir_fd=directory)
            os.close(directory)
            directory = next_fd
        return directory
    except BaseException:
        os.close(directory)
        raise


def fingerprint(info):
    return [info.st_dev, info.st_ino]


def prepare_source(database):
    directory = open_directory(database.parent)
    opened = []
    try:
        for suffix in ("", "-wal", "-shm"):
            name = database.name + suffix
            fd = os.open(name, PATH_FLAGS, dir_fd=directory)
            opened.append(fd)
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or not os.access(name, os.R_OK, dir_fd=directory, follow_symlinks=False)):
                raise SnapshotError()
        return opened, directory, [fingerprint(os.fstat(fd)) for fd in opened]
    except BaseException:
        for fd in opened:
            os.close(fd)
        os.close(directory)
        raise


def verify_source(database, directory, identities):
    checks = [
        os.stat(database.name + suffix, dir_fd=directory, follow_symlinks=False)
        for suffix in ("", "-wal", "-shm")
    ]
    if [fingerprint(info) for info in checks] != identities or any(
        not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 for info in checks
    ):
        raise SnapshotError()
    return checks[1].st_size


def verify_write_denial(database, directory, identities):
    verify_source(database, directory, identities)
    for suffix in ("", "-wal", "-shm"):
        try:
            fd = os.open(database.name + suffix, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                         dir_fd=directory)
        except PermissionError:
            continue
        # An existing file opened without O_CREAT or O_TRUNC is unchanged.
        os.close(fd)
        raise ProtectionUnavailable()


def open_private(home_fd):
    try:
        return verify_directory(os.open(BACKUP_HOME, DIR_FLAGS, dir_fd=home_fd))
    except FileNotFoundError:
        try:
            os.mkdir(BACKUP_HOME, mode=0o700, dir_fd=home_fd)
        except FileExistsError:
            pass
        return verify_directory(os.open(BACKUP_HOME, DIR_FLAGS, dir_fd=home_fd))


def verify_directory(fd):
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(fd)
        raise SnapshotError()
    return fd


@contextmanager
def closing_directory(path):
    fd = verify_directory(os.open(path, DIR_FLAGS))
    try:
        yield fd
    finally:
        os.close(fd)


def private_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_nlink != 1 or info.st_uid != os.geteuid()):
        raise SnapshotError()
    return info


def remove_candidate(staging):
    try:
        directory = verify_directory(os.open(staging, DIR_FLAGS))
    except FileNotFoundError:
        return
    try:
        allowed = {COPY_NAME, MANIFEST_NAME, COPY_NAME + "-journal", COPY_NAME + "-wal", COPY_NAME + "-shm"}
        names = os.listdir(directory)
        for name in names:
            if name not in allowed:
                raise SnapshotError()
            private_file(staging / name)
        for name in names:
            os.unlink(name, dir_fd=directory)
    finally:
        os.close(directory)
    staging.rmdir()


def uri(path, mode):
    return "file:" + quote(str(path), safe="/") + "?mode=" + mode


def open_read_only(path):
    database = sqlite3.connect(uri(path, "ro"), uri=True, timeout=0.05)
    try:
        database.execute("PRAGMA query_only=ON")
        database.execute("PRAGMA trusted_schema=OFF")
        database.execute("PRAGMA temp_store=MEMORY")
    except BaseException:
        database.close()
        raise
    return database


def copy_database(database, directory, identities, target, private_fd):
    initial_wal = verify_source(database, directory, identities)
    if initial_wal > MAX_WAL_BYTES:
        raise Unavailable()
    deadline = time.monotonic() + COPY_SECONDS
    with closing(sqlite3.connect(uri(target, "rwc"), uri=True, timeout=0.05)) as copy:
        copy.execute("PRAGMA journal_mode=OFF")
        copy.execute("PRAGMA temp_store=MEMORY")
        with closing(open_read_only(database)) as source:
            if source.execute("PRAGMA journal_mode").fetchone() != ("wal",):
                raise SnapshotError()
            page_count = source.execute("PRAGMA page_count").fetchone()[0]
            page_size = source.execute("PRAGMA page_size").fetchone()[0]
            estimate = page_count * page_size
            if not 0 < estimate <= MAX_DB_BYTES:
                raise Unavailable()
            growth_reserve = min(estimate, SPACE_MARGIN)
            reserved = estimate + growth_reserve
            free = os.fstatvfs(private_fd)
            if free.f_bavail * free.f_frsize < reserved + SPACE_MARGIN:
                raise Unavailable()
            # Limit pages (including repeated work if incoming commits restart the
            # copy), busy retries, elapsed time and WAL growth.
            steps_left = max(64, (2 * reserved + page_size * COPY_PAGES - 1) // (page_size * COPY_PAGES))
            busy_left = 12

            def pace(status, _remaining, total):
                nonlocal steps_left, busy_left
                steps_left -= 1
                if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                    busy_left -= 1
                wal_bytes = verify_source(database, directory, identities)
                if (steps_left < 0 or busy_left < 0 or time.monotonic() > deadline or total * page_size > reserved
                        or wal_bytes > MAX_WAL_BYTES or wal_bytes - initial_wal > MAX_WAL_GROWTH):
                    raise Unavailable()
                if status != sqlite3.SQLITE_DONE:
                    time.sleep(COPY_PAUSE)

            source.backup(copy, pages=COPY_PAGES, progress=pace, sleep=COPY_PAUSE)
        # The online backup can copy the WAL-format header. Normalize only the
        # private destination so verifying the copy needs no new WAL sidecars.
        if copy.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
            raise SnapshotError()
    return estimate


def encode(value):
    if value is None:
        return b"n"
    if isinstance(value, int):
        return b"i" + struct.pack(">q", value)
    if isinstance(value, float):
        return b"f" + struct.pack(">d", value)
    if isinstance(value, str):
        raw = value.encode("utf-8")
        return b"t" + struct.pack(">Q", len(raw)) + raw
    if isinstance(value, bytes):
        return b"b" + struct.pack(">Q", len(value)) + value
    raise SnapshotError()


def summarize(path, baseline=None):
    private_file(path)
    deadline = time.monotonic() + VERIFY_SECONDS
    result = {}
    with closing(open_read_only(path)) as database:
        database.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        if database.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise SnapshotError()
        for table in TABLES:
            if database.execute(
                "SELECT type FROM sqlite_schema WHERE name=?", (table,)
            ).fetchone() != ("table",):
                raise SnapshotError()
            columns = database.execute(f"PRAGMA table_info({table})").fetchall()
            key = [column for column in columns if column[5]]
            if len(key) != 1 or key[0][1].lower() != "id" or key[0][2].upper() != "INTEGER":
                raise SnapshotError()
            header = b"benchmark-snapshot-v1" + encode(table) + struct.pack(">I", len(columns))
            header += b"".join(encode(column[1]) + encode(column[2]) for column in columns)
            digest = hashlib.sha256(header)
            historical = digest.copy()
            old = baseline[table] if baseline is not None else None
            maximum = None
            count = old_count = 0
            for row in database.execute(f"SELECT * FROM {table} ORDER BY id"):
                identifier = row[key[0][0]]
                if type(identifier) is not int or identifier < 1 or (maximum is not None and identifier <= maximum):
                    raise SnapshotError()
                if time.monotonic() > deadline:
                    raise Unavailable()
                encoded = b"r" + b"".join(encode(value) for value in row)
                digest.update(encoded)
                if old is not None and old["max_id"] is not None and identifier <= old["max_id"]:
                    historical.update(encoded)
                    old_count += 1
                maximum = identifier
                count += 1
            if old is not None and (count < old["count"] or old_count != old["count"]
                                    or historical.hexdigest() != old["sha256"]):
                raise ComparisonFailed()
            result[table] = {"count": count, "max_id": maximum, "sha256": digest.hexdigest()}
    return result


def read_manifest(directory):
    fd = verify_directory(os.open(directory, DIR_FLAGS))
    try:
        if set(os.listdir(fd)) != {COPY_NAME, MANIFEST_NAME}:
            raise SnapshotError()
        manifest = directory / MANIFEST_NAME
        if private_file(manifest).st_size > 8192:
            raise SnapshotError()
        with manifest.open("r", encoding="utf-8") as input_file:
            return json.load(input_file)
    finally:
        os.close(fd)


def capture(root, private_fd, database, source_dir, identities, phase, sha, libc):
    remove_candidate(root / STAGING)
    present = set(os.listdir(private_fd))
    if phase == "before":
        if present:
            raise SnapshotError()
        baseline = None
    else:
        if present != {"before"}:
            raise SnapshotError()
        before = root / "before"
        manifest = read_manifest(before)
        created_at = manifest["created_at"]
        if (manifest["phase"] != "before" or manifest["workflow_sha"] != sha or manifest["source"] != identities[0]
                or type(created_at) is not int or not 0 <= int(time.time()) - created_at < RETAIN_SECONDS):
            raise SnapshotError()
        baseline = summarize(before / COPY_NAME)
        if baseline != manifest["tables"]:
            raise ComparisonFailed()

    staging = root / STAGING
    staging.mkdir(mode=0o700)
    staging_identity = fingerprint(staging.lstat())
    published = root / phase
    target = staging / COPY_NAME
    try:
        est = copy_database(database, source_dir, identities, target, private_fd)
        summary = summarize(target, baseline)
        captured_at = int(time.time())
        if phase == "after" and not 0 <= captured_at - created_at < RETAIN_SECONDS:
            raise SnapshotError()
        size = private_file(target)
        metadata = {"phase": phase, "workflow_sha": sha, "source": identities[0], "created_at": captured_at,
                    "estimated_bytes": est, "backup_bytes": size.st_size,
                    "allocated_bytes": size.st_blocks * 512, "tables": summary}
        if phase == "after":
            metadata["before_created_at"] = created_at
            metadata["before_manifest_sha256"] = hashlib.sha256(
                json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("ascii")
            ).hexdigest()
        with (staging / MANIFEST_NAME).open("x", encoding="utf-8") as manifest_file:
            json.dump(metadata, manifest_file, separators=(",", ":"))
            manifest_file.flush()
            os.fsync(manifest_file.fileno())
        if set(os.listdir(staging)) != {COPY_NAME, MANIFEST_NAME}:
            raise SnapshotError()
        with target.open("rb") as backup:
            os.fsync(backup.fileno())
        with closing_directory(staging) as stage_fd:
            os.fsync(stage_fd)
        # RENAME_NOREPLACE also refuses an unexpectedly created empty target.
        if libc.renameat2(private_fd, STAGING.encode("ascii"), private_fd, phase.encode("ascii"), 1) != 0:
            raise SnapshotError()
        os.fsync(private_fd)
        return summary
    except BaseException:
        try:
            published_info = published.lstat()
        except FileNotFoundError:
            pass
        else:
            if fingerprint(published_info) == staging_identity:
                remove_candidate(published)
        raise
    finally:
        remove_candidate(staging)


def interrupted(_signal, _frame):
    raise Unavailable()


def safe_channels():
    # Landlock cannot revoke rights on inherited fds. OpenSSH -T carries
    # stdio over pipes/sockets. The harmless null device is also accepted.
    for fd in range(3):
        try:
            info = os.fstat(fd)
        except OSError:
            return False
        mode = info.st_mode
        if stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode):
            continue
        if not stat.S_ISCHR(mode) or (os.major(info.st_rdev), os.minor(info.st_rdev)) != (1, 3):
            return False
    return True


def report(message):
    data = (message + "\n").encode("ascii")
    return os.write(1, data) == len(data)


def main(arguments, *, database=LIVE_DATABASE):
    if not safe_channels():
        return 1
    if len(arguments) != 2 or arguments[0] not in ("before", "after") or not re.fullmatch(r"[0-9a-f]{40}", arguments[1]):
        report(SnapshotError.status)
        return 1
    phase, sha = arguments
    try:
        protection = linux_protection()
        os.umask(0o077)
        for number in os.listdir("/proc/self/fd"):
            if int(number) >= 3:
                try:
                    os.close(int(number))
                except OSError:
                    pass
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGHUP, interrupted)
        signal.signal(signal.SIGALRM, interrupted)
        signal.alarm(SNAPSHOT_SECONDS)
        home = Path.home()
        if home == database or database.is_relative_to(home / BACKUP_HOME):
            raise SnapshotError()
        with ExitStack() as stack:
            home_fd = open_directory(home)
            stack.callback(os.close, home_fd)
            if os.fstat(home_fd).st_uid != os.geteuid() or home == Path("/"):
                raise SnapshotError()
            source_files, source_dir, identities = prepare_source(database)
            for fd in (*source_files, source_dir):
                stack.callback(os.close, fd)
            private_fd = open_private(home_fd)
            stack.callback(os.close, private_fd)
            try:
                fcntl.flock(private_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Busy() from error
            confine(private_fd, source_files, protection)
            verify_write_denial(database, source_dir, identities)
            root = home / BACKUP_HOME
            summary = capture(root, private_fd, database, source_dir, identities, phase, sha, protection[0])
            try:
                if not report(json.dumps(summary, separators=(",", ":"))):
                    raise OSError()
            except BaseException:
                remove_candidate(root / phase)
                raise
    except (Exception, KeyboardInterrupt) as error:
        try:
            report(error.status if isinstance(error, SnapshotError) else SnapshotError.status)
        except OSError:
            pass
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

"""Snapshot workflow integration fixtures. All source and network paths are disposable."""

import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
HELPER = ROOT / "scripts/benchmark-snapshot.py"
TRANSPORT = ROOT / "scripts/benchmark-snapshot-ssh.sh"
SHA = "a" * 40
TABLES = (
    "benchmark_runs", "benchmark_metrics", "comparison_runs", "comparison_metrics",
    "ci_benchmark_runs", "ci_benchmark_metrics",
)
PRIVATE = "VISITOR-FIXTURE-PRIVATE"
FIXTURE_LAUNCH = """
from pathlib import Path
import sys
namespace = {"__name__": "disposable_snapshot"}
exec(compile(sys.stdin.buffer.read(), "reviewed_snapshot", "exec"), namespace)
sys.exit(namespace["main"](sys.argv[1:], database=Path.home().parent / "deployment/vlist.io/data/benchmarks.db"))
"""



class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.home = root / "account"
        self.home.mkdir()
        self.database = root / "deployment/vlist.io/data/benchmarks.db"
        self.database.parent.mkdir(parents=True)
        self.backups = self.home / ".vlist-benchmark-backups"
        self.writer = sqlite3.connect(self.database)
        self.addCleanup(self.writer.close)
        self.writer.execute("PRAGMA journal_mode=WAL")
        self.writer.execute("PRAGMA wal_autocheckpoint=0")
        for table in TABLES:
            self.writer.execute(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, payload, other)")
            self.writer.execute(f"INSERT INTO {table} VALUES (1, ?, ?)", (PRIVATE, b"\x00\xff"))
        self.writer.commit()

    def helper(self, phase, sha=SHA):
        return subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-c", FIXTURE_LAUNCH, phase, sha],
            input=HELPER.read_bytes(), cwd=self.home, capture_output=True, timeout=30,
            env={**os.environ, "HOME": str(self.home)},
        )

    def assert_generic_failure(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(PRIVATE.encode(), result.stdout + result.stderr)
        self.assertEqual(result.stderr, b"")
        self.assertIn(result.stdout, (b"Snapshot rejected.\n", b"Snapshot unavailable.\n",
                                     b"Snapshot comparison failed.\n", b"Snapshot busy.\n",
                                     b"Snapshot protection unavailable.\n"))

    def summary(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stderr, b"")
        self.assertNotIn(PRIVATE.encode(), result.stdout)
        summary = json.loads(result.stdout)
        self.assertEqual(set(summary), set(TABLES))
        for value in summary.values():
            self.assertEqual(set(value), {"count", "max_id", "sha256"})
            self.assertRegex(value["sha256"], "^[0-9a-f]{64}$")
        return summary

    def test_disposable_before_after_keeps_wal_new_rows_and_private_files(self):
        source = [self.database, Path(str(self.database) + "-wal"), Path(str(self.database) + "-shm")]
        before = [(path.stat().st_ino, path.read_bytes()) for path in source]
        summary = self.summary(self.helper("before"))
        self.assertEqual(summary["benchmark_runs"]["max_id"], 1)
        self.assertEqual(before, [(path.stat().st_ino, path.read_bytes()) for path in source])
        self.writer.execute("INSERT INTO benchmark_runs VALUES (2, ?, NULL)", (PRIVATE,))
        self.writer.commit()
        after = self.summary(self.helper("after"))
        self.assertEqual(after["benchmark_runs"]["count"], 2)
        self.assertEqual(after["benchmark_runs"]["max_id"], 2)
        self.assertFalse((self.home / "vlist.io").exists())
        self.assertEqual(list(self.database.parent.parent.iterdir()), [self.database.parent])
        self.assertEqual(self.backups.stat().st_mode & 0o777, 0o700)
        self.assertEqual(sorted(path.name for path in self.backups.iterdir()), ["after", "before"])
        for phase in ("before", "after"):
            directory = self.backups / phase
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
            self.assertEqual(sorted(path.name for path in directory.iterdir()), ["benchmarks.db", "manifest.json"])
            for item in directory.iterdir():
                self.assertEqual(item.stat().st_mode & 0o777, 0o600)
            manifest = json.loads((directory / "manifest.json").read_text())
            self.assertGreaterEqual(manifest["estimated_bytes"], 4096)
            self.assertEqual(manifest["backup_bytes"], (directory / "benchmarks.db").stat().st_size)
            print(f"fixture {phase} estimated_bytes={manifest['estimated_bytes']} "
                  f"backup_bytes={manifest['backup_bytes']} allocated_bytes={manifest['allocated_bytes']}")
        self.assert_generic_failure(self.helper("after"))

    def test_changed_or_deleted_old_rows_fail_and_preserve_before_for_retry(self):
        self.summary(self.helper("before"))
        accepted = (self.backups / "before/manifest.json").read_bytes()
        self.writer.execute("UPDATE benchmark_metrics SET payload='edited' WHERE id=1")
        self.writer.commit()
        self.assert_generic_failure(self.helper("after"))
        self.assertEqual(sorted(path.name for path in self.backups.iterdir()), ["before"])
        self.writer.execute("UPDATE benchmark_metrics SET payload=? WHERE id=1", (PRIVATE,))
        self.writer.execute("DELETE FROM comparison_runs WHERE id=1")
        self.writer.commit()
        self.assert_generic_failure(self.helper("after"))
        self.assertEqual((self.backups / "before/manifest.json").read_bytes(), accepted)
        self.writer.execute("INSERT INTO comparison_runs VALUES (1, ?, ?)", (PRIVATE, b"\x00\xff"))
        self.writer.commit()
        self.summary(self.helper("after"))

    def test_pair_uses_same_workflow_sha_source_and_unexpired_before(self):
        self.assert_generic_failure(self.helper("after"))
        self.summary(self.helper("before"))
        manifest = self.backups / "before/manifest.json"
        accepted = manifest.read_bytes()
        self.assert_generic_failure(self.helper("before"))
        self.assert_generic_failure(self.helper("after", "b" * 40))
        self.assertEqual(manifest.read_bytes(), accepted)
        altered = json.loads(accepted)
        altered["source"][1] += 1
        manifest.write_text(json.dumps(altered))
        self.assert_generic_failure(self.helper("after"))
        altered = json.loads(accepted)
        altered["created_at"] -= 8 * 86400
        manifest.write_text(json.dumps(altered))
        self.assert_generic_failure(self.helper("after"))
        self.assertFalse((self.backups / "after").exists())

    def test_refuses_bad_arguments_root_links_sidecar_links_and_overlap(self):
        for phase, sha in [("deploy", SHA), ("before; false", SHA), ("before", SHA + "\n"), ("before", "../x")]:
            self.assert_generic_failure(self.helper(phase, sha))
        self.assertFalse(self.backups.exists())
        elsewhere = self.home / "elsewhere"
        elsewhere.mkdir()
        self.backups.symlink_to(elsewhere, target_is_directory=True)
        self.assert_generic_failure(self.helper("before"))
        self.assertEqual(list(elsewhere.iterdir()), [])
        self.backups.unlink()
        self.backups.mkdir(mode=0o700)
        lock = os.open(self.backups, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.helper("before").stdout, b"Snapshot busy.\n")
        finally:
            os.close(lock)
        wal = Path(str(self.database) + "-wal")
        real = self.home / "real-wal"
        wal.rename(real)
        try:
            wal.symlink_to(real)
            self.assert_generic_failure(self.helper("before"))
        finally:
            wal.unlink()
            real.rename(wal)
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_missing_sidecar_and_invalid_schema_leave_no_accepted_copy(self):
        shm = Path(str(self.database) + "-shm")
        hidden = self.home / "hidden-shm"
        shm.rename(hidden)
        try:
            self.assert_generic_failure(self.helper("before"))
            self.assertFalse(shm.exists())
        finally:
            hidden.rename(shm)
        self.writer.execute("DROP TABLE ci_benchmark_metrics")
        self.writer.commit()
        self.assert_generic_failure(self.helper("before"))
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_writers_continue_and_report_disposable_latency_and_wal_growth(self):
        # Enough pages to observe concurrent commits across multiple backup steps.
        self.writer.executemany("INSERT INTO benchmark_metrics VALUES (?, ?, NULL)",
            ((i, b"x" * 3500) for i in range(2, 450)))
        self.writer.commit()
        wal = Path(str(self.database) + "-wal")
        initial_bytes = wal.stat().st_size
        stop = threading.Event()
        latencies = []

        def write():
            target = self.backups / ".pending/benchmarks.db"
            while not stop.is_set() and not target.exists():
                stop.wait(0.002)
            with sqlite3.connect(self.database, timeout=1) as writer:
                while not stop.is_set():
                    start = time.monotonic()
                    writer.execute("INSERT INTO ci_benchmark_runs(payload) VALUES ('concurrent')")
                    writer.commit()
                    latencies.append(time.monotonic() - start)
                    stop.wait(0.025 if len(latencies) < 3 else 0.30)

        thread = threading.Thread(target=write)
        thread.start()
        try:
            self.summary(self.helper("before"))
        finally:
            stop.set()
            thread.join()
        self.assertGreaterEqual(len(latencies), 2)
        self.assertLess(max(latencies), 0.25)
        growth = wal.stat().st_size - initial_bytes
        self.assertGreater(growth, 0)
        self.assertLess(growth, 4 * 1024 * 1024)
        print(f"fixture concurrent commits={len(latencies)} max_commit_ms={max(latencies)*1000:.2f} wal_growth_bytes={growth}")

    def test_pressure_and_confinement_are_kernel_enforced_for_a_writable_account(self):
        # Run the same confinement entry point as production, then deliberately
        # attempt forbidden operations from inside the sandbox.
        script = """
import importlib.util, os, pathlib, sqlite3, subprocess, sys
spec = importlib.util.spec_from_file_location('snapshot', sys.argv[1])
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
home, db = map(pathlib.Path, sys.argv[2:])
backup = home / '.vlist-benchmark-backups'
backup.mkdir(mode=0o700)
source, directory, fingerprints = helper.prepare_source(db)
private = os.open(backup, os.O_RDONLY | os.O_DIRECTORY)
assert all(os.access(path, os.W_OK) for path in [db, pathlib.Path(str(db)+'-wal'), pathlib.Path(str(db)+'-shm')])
helper.confine(private, source)
for path in [db, pathlib.Path(str(db)+'-wal'), pathlib.Path(str(db)+'-shm'), home/'outside']:
    for action in [lambda: os.open(path, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o600),
                   lambda: os.chmod(path, 0o600), lambda: os.utime(path, None),
                   lambda: os.unlink(path), lambda: os.rename(path, backup/'imported'),
                   lambda: os.link(path, backup/'linked')]:
        try: action()
        except PermissionError: pass
        except FileNotFoundError:
            assert path == home/'outside'
        else: raise AssertionError('write or metadata operation allowed outside private directory')
try: os.execv('/bin/true', ['/bin/true'])
except PermissionError: pass
else: raise AssertionError('exec allowed')
assert not (home/'outside').exists()
with sqlite3.connect(db.as_uri()+'?mode=ro', uri=True) as source_db:
    assert source_db.execute('SELECT count(*) FROM benchmark_runs').fetchone() == (1,)
(backup/'private-probe').write_text('allowed')
(backup/'private-probe').unlink()
print('kernel-denial and WAL read verified')
"""
        result = subprocess.run([sys.executable, "-B", "-c", script, str(HELPER),
            str(self.home), str(self.database)], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, b"kernel-denial and WAL read verified\n")

        # Force the same permitted production mechanism into a deterministic
        # pressure refusal, without writing a large real benchmark database.
        pressure = """
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('snapshot', sys.argv[1])
h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
h.MAX_WAL_BYTES = 1
sys.exit(h.main(['before', sys.argv[2]], database=pathlib.Path.home().parent/'deployment/vlist.io/data/benchmarks.db'))
"""
        pressured = subprocess.run([sys.executable, "-B", "-c", pressure, str(HELPER), SHA],
            env={**os.environ, "HOME": str(self.home)}, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        self.assert_generic_failure(pressured)
        self.assertEqual(pressured.stdout, b"Snapshot unavailable.\n")
        self.assertFalse((self.backups / "before").exists())

    def test_unavailable_protection_refuses_before_creating_private_root(self):
        guarded = FIXTURE_LAUNCH.replace('sys.exit(namespace["main"]', """
def unavailable():
    raise namespace["ProtectionUnavailable"]()
namespace["linux_protection"] = unavailable
sys.exit(namespace["main"]""")
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-c", guarded, "before", SHA],
            input=HELPER.read_bytes(), cwd=self.home, capture_output=True, timeout=15,
            env={**os.environ, "HOME": str(self.home)},
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"Snapshot protection unavailable.\n")
        self.assertEqual(result.stderr, b"")
        self.assertFalse(self.backups.exists())

    def test_redirected_stdio_cannot_modify_a_writable_existing_file(self):
        other = self.home / "outside"
        other.write_bytes(b"untouched")
        with other.open("ab") as redirected:
            denied = subprocess.run(
                [sys.executable, "-I", "-S", "-B", "-c", FIXTURE_LAUNCH, "before", SHA],
                input=HELPER.read_bytes(), cwd=self.home, stdout=redirected, stderr=subprocess.PIPE,
                env={**os.environ, "HOME": str(self.home)}, timeout=15,
            )
        self.assertNotEqual(denied.returncode, 0)
        self.assertEqual(other.read_bytes(), b"untouched")
        self.assertEqual(denied.stderr, b"")
        self.assertFalse(self.backups.exists())

    def test_can_retry_after_stale_scratch_but_ignores_scratch_links(self):
        self.backups.mkdir(mode=0o700)
        pending = self.backups / ".pending"
        pending.mkdir(mode=0o700)
        outsider = self.home / "not-a-backup"
        outsider.write_bytes(b"untouched")
        (pending / "benchmarks.db").symlink_to(outsider)
        self.assert_generic_failure(self.helper("before"))
        self.assertEqual(outsider.read_bytes(), b"untouched")
        self.assertFalse((self.backups / "before").exists())
        (pending / "benchmarks.db").unlink()
        fd = os.open(pending / "benchmarks.db", os.O_CREAT | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "wb") as file:
            file.write(b"interrupted transaction scratch")
        self.summary(self.helper("before"))
        self.assertEqual(list(path.name for path in self.backups.iterdir()), ["before"])

    def test_ssh_transport_keeps_banners_raw_errors_and_unapproved_fields_private(self):
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        fake = bin_dir / "ssh"
        adapter = """#!/usr/bin/env python3
import json, os, subprocess, sys
from pathlib import Path
from shlex import split
with open(Path.home() / 'called', 'a') as out: out.write('ssh\\n')
command = split(sys.argv[-1])
assert command[:6] == ['exec', 'python3', '-I', '-S', '-B', '-']
assert len(command) == 8 and command[-2] in ('before', 'after')
assert len(command[-1]) == 40
mode = os.environ.get('FAKE_SSH')
if mode == 'fail':
    print('VISITOR-FIXTURE-PRIVATE in ssh stdout')
    print('VISITOR-FIXTURE-PRIVATE in ssh diagnostics', file=sys.stderr)
    sys.exit(12)
if mode == 'malformed':
    print('{"raw":"VISITOR-FIXTURE-PRIVATE"}')
    sys.exit(0)
if mode in ('extra', 'duplicate', 'wrong-type'):
    tables = ('benchmark_runs', 'benchmark_metrics', 'comparison_runs', 'comparison_metrics',
              'ci_benchmark_runs', 'ci_benchmark_metrics')
    summary = {k: {'count': 1, 'max_id': 1, 'sha256': '0' * 64} for k in tables}
    if mode == 'extra':
        summary['benchmark_runs']['raw'] = 'VISITOR-FIXTURE-PRIVATE'
    if mode == 'wrong-type':
        summary['benchmark_runs']['count'] = True
    raw = json.dumps(summary)
    if mode == 'duplicate':
        raw = '{"benchmark_runs":' + json.dumps(summary['benchmark_runs']) + ',' + raw[1:]
    print(raw)
    sys.exit(0)
if mode == 'unavailable':
    print('Snapshot protection unavailable.')
    print('VISITOR-FIXTURE-PRIVATE ignored diagnostic', file=sys.stderr)
    sys.exit(1)
result = subprocess.run([sys.executable, "-I", "-S", "-B", "-c", FIXTURE_PROGRAM, *command[6:]],
    input=sys.stdin.buffer.read(), capture_output=True)
sys.stdout.buffer.write(result.stdout)
sys.stderr.buffer.write(result.stderr)
sys.exit(result.returncode)
"""
        script = adapter.replace("FIXTURE_PROGRAM", repr(FIXTURE_LAUNCH)).encode("utf-8")
        fd = os.open(fake, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o700)
        with os.fdopen(fd, "wb") as file:
            file.write(script)
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        env = {**os.environ, "HOME": str(self.home), "PATH": str(bin_dir) + ":" + os.environ["PATH"],
            "RUNNER_TEMP": str(self.home), "SNAPSHOT_PHASE": "before", "EXPECTED_SHA": head,
            "SNAPSHOT_SHA": head, "SERVER_HOST": "fixture.test", "SERVER_USER": "fixture",
            "SERVER_PORT": "22", "SERVER_SSH_KEY": "fixture-only"}

        def transport(**overrides):
            return subprocess.run(["bash", "scripts/benchmark-snapshot-ssh.sh"], cwd=ROOT,
                env={**env, **overrides}, capture_output=True, timeout=30)

        result = transport(EXPECTED_SHA="0" * 40)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.home / "called").exists())
        for mode in ("fail", "malformed", "extra", "duplicate", "wrong-type"):
            result = transport(FAKE_SSH=mode)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"Snapshot failed.\n")
            self.assertEqual(result.stderr, b"")
        unavailable = transport(FAKE_SSH="unavailable")
        self.assertEqual(unavailable.returncode, 1)
        self.assertEqual(unavailable.stdout, b"Snapshot protection unavailable.\n")
        self.assertEqual(unavailable.stderr, b"")
        result = transport()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, b"Snapshot completed.\n")
        self.assertEqual(result.stderr, b"")
        self.assertNotIn(PRIVATE, result.stdout.decode())
        after = transport(SNAPSHOT_PHASE="after")
        self.assertEqual(after.returncode, 0, after.stderr)
        self.assertEqual(after.stdout, b"Snapshot comparison passed. Historical SHA-256 digests matched through all six saved high-water marks, and row counts did not shrink.\n")
        self.assertEqual(after.stderr, b"")
        self.assertFalse((self.home / "vlist.io").exists())
        self.assertEqual(list(self.home.glob("snapshot-ssh.*")), [])


if __name__ == "__main__":
    unittest.main()

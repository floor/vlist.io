"""Exercise an attempt-bound snapshot pair against disposable WAL files."""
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
TABLES = ("benchmark_runs", "benchmark_metrics", "comparison_runs", "comparison_metrics",
          "ci_benchmark_runs", "ci_benchmark_metrics")
SHA = "a" * 40
ATTEMPT = "12.1"


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "account"
        self.home.mkdir()
        self.db = self.root / "checkout/data/benchmarks.db"
        self.db.parent.mkdir(parents=True)
        self.writer = sqlite3.connect(self.db)
        self.addCleanup(self.writer.close)
        self.writer.execute("PRAGMA journal_mode=WAL")
        for table in TABLES:
            self.writer.execute(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, payload TEXT)")
            self.writer.execute(f"INSERT INTO {table} VALUES (1, 'private-fixture-row')")
        self.writer.commit()
        self.storage = self.home / ".vlist-deploy-snapshots"

    def run_helper(self, phase, attempt=ATTEMPT, sha=SHA, overrides=""):
        launcher = """
from pathlib import Path
import sys
ns = {"__name__": "disposable_snapshot"}
exec(compile(sys.stdin.buffer.read(), "reviewed_snapshot", "exec"), ns)
""" + overrides + """
db = Path.home().parent / "checkout/data/benchmarks.db"
sys.exit(ns["main"](sys.argv[1:], database=db))
"""
        return subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-c", launcher, phase, attempt, sha],
            input=HELPER.read_bytes(), env={**os.environ, "HOME": str(self.home)},
            capture_output=True, timeout=30,
        )

    def checked(self, phase, **kwargs):
        process = self.run_helper(phase, **kwargs)
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
        self.assertEqual(process.stderr, b"")
        self.assertNotIn(b"private-fixture-row", process.stdout)
        self.assertIn(b"SNAPSHOT OK\n", process.stdout)
        return process

    def test_accepted_pair_keeps_manifest_only_even_with_new_wal_rows(self):
        source = [self.db, Path(str(self.db) + "-wal"), Path(str(self.db) + "-shm")]
        old = [(path.stat().st_ino, path.read_bytes()) for path in source]
        self.checked("pre")
        self.assertEqual(old, [(path.stat().st_ino, path.read_bytes()) for path in source])
        self.writer.execute("INSERT INTO benchmark_runs VALUES (2, 'private-fixture-row')")
        self.writer.commit()
        self.checked("post")
        self.assertEqual(len(list(self.storage.rglob("benchmarks.db"))), 2)
        self.checked("accept")
        self.assertEqual(sorted(item.name for item in self.storage.iterdir()), ["last.json"])
        raw = self.storage / "last.json"
        self.assertEqual(raw.stat().st_mode & 0o777, 0o600)
        record = json.loads(raw.read_bytes())
        self.assertEqual(record["before"]["tables"]["benchmark_runs"]["count"], 1)
        self.assertEqual(record["after"]["tables"]["benchmark_runs"]["count"], 2)
        self.assertNotEqual(self.run_helper("post").returncode, 0)
        self.assertNotEqual(self.run_helper("accept").returncode, 0)

    def test_attempt_binding_and_failed_history_leave_before_until_next_pre(self):
        self.checked("pre")
        for stale in (self.run_helper("post", attempt="12.2"), self.run_helper("post", sha="b" * 40)):
            self.assertNotEqual(stale.returncode, 0)
            self.assertIn(b"snapshot_evidence_missing", stale.stdout)
        self.writer.execute("UPDATE ci_benchmark_metrics SET payload='changed' WHERE id=1")
        self.writer.commit()
        changed = self.run_helper("post")
        self.assertIn(b"SNAPSHOT HOLD historical_digest_mismatch", changed.stdout)
        self.assertEqual(len(list(self.storage.rglob("benchmarks.db"))), 1)
        self.checked("pre", attempt="12.2")
        self.checked("post", attempt="12.2")
        self.checked("accept", attempt="12.2")
        self.assertEqual(len(list(self.storage.rglob("benchmarks.db"))), 0)

    def test_warn_before_hard_capacity_hold(self):
        process = self.run_helper("pre", overrides="ns['WARNING_IMAGE_BYTES']=1\nns['MAX_DB_BYTES']=2\n")
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(process.stdout.splitlines(), [
            b"SNAPSHOT WARNING", b"SNAPSHOT HOLD snapshot_capacity_exceeded",
        ])
        self.assertEqual(process.stderr, b"")
        self.assertEqual(len(list(self.storage.rglob("benchmarks.db"))), 0)

    def test_cleanup_refuses_unexpected_links(self):
        self.storage.mkdir(mode=0o700)
        baseline = self.storage / "before"
        baseline.mkdir(mode=0o700)
        target = self.home / "outside"
        target.write_text("untouched")
        (baseline / "benchmarks.db").symlink_to(target)
        denied = self.run_helper("pre")
        self.assertNotEqual(denied.returncode, 0)
        self.assertEqual(target.read_text(), "untouched")
        self.assertTrue((baseline / "benchmarks.db").is_symlink())


    def test_cleanup_refuses_hardlinks_and_unexpected_names_without_removal(self):
        self.checked("pre")
        before = self.storage / "before/benchmarks.db"
        identified = before.stat().st_ino
        alias = self.home / "alias"
        os.link(before, alias)
        denied = self.run_helper("pre", attempt="12.2")
        self.assertIn(b"snapshot_cleanup_failed", denied.stdout)
        self.assertEqual(before.stat().st_ino, identified)
        self.assertEqual(alias.stat().st_ino, identified)
        alias.unlink()

        extra = self.storage / "unrelated"
        extra.write_text("untouched")
        denied = self.run_helper("pre", attempt="12.2")
        self.assertIn(b"snapshot_cleanup_failed", denied.stdout)
        self.assertEqual(before.stat().st_ino, identified)
        self.assertEqual(extra.read_text(), "untouched")

    def test_interrupt_scratch_sidecars_are_removed_before_next_pair(self):
        self.checked("pre")
        stage = self.storage / ".pending"
        stage.mkdir(mode=0o700)
        for name in ("benchmarks.db", "benchmarks.db-wal", "benchmarks.db-shm", "benchmarks.db-journal"):
            fd = os.open(stage / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as output:
                output.write(b"private interrupted scratch")
        self.checked("pre", attempt="12.2")
        self.assertFalse(stage.exists())
        self.assertEqual(list(self.storage.iterdir()), [self.storage / "before"])
        record = json.loads((self.storage / "before/manifest.json").read_bytes())
        self.assertEqual(record["attempt"], "12.2")

    def test_overlapping_snapshot_is_refused_and_missing_protection_does_not_bootstrap(self):
        refused = self.run_helper("pre", overrides="""
def unavailable():
    raise ns["ProtectionUnavailable"]()
ns["linux_protection"] = unavailable
""")
        self.assertEqual(refused.stdout, b"SNAPSHOT HOLD snapshot_confinement_unavailable\n")
        self.assertFalse(self.storage.exists())
        self.storage.mkdir(mode=0o700)
        directory = os.open(self.storage, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.run_helper("pre").stdout, b"SNAPSHOT HOLD snapshot_busy\n")
            self.assertEqual(list(self.storage.iterdir()), [])
        finally:
            os.close(directory)

    def test_live_wal_pressure_refuses_without_publishing_an_image(self):
        held = self.run_helper("pre", overrides="ns['MAX_WAL_BYTES']=1\n")
        self.assertEqual(held.stdout, b"SNAPSHOT HOLD snapshot_pressure_exceeded\n")
        self.assertEqual(list(self.storage.iterdir()), [])

    def test_concurrent_writes_continue_during_paced_backup(self):
        self.writer.executemany("INSERT INTO benchmark_metrics VALUES (?, ?)",
            ((i, b"x" * 3500) for i in range(2, 450)))
        self.writer.commit()
        wal = Path(str(self.db) + "-wal")
        before = wal.stat().st_size
        ready = self.storage / ".pending/benchmarks.db"
        stop = threading.Event()
        latencies = []

        def write():
            while not stop.is_set() and not ready.exists():
                stop.wait(0.002)
            with sqlite3.connect(self.db, timeout=1) as writer:
                while not stop.is_set():
                    start = time.monotonic()
                    writer.execute("INSERT INTO ci_benchmark_runs(payload) VALUES ('concurrent')")
                    writer.commit()
                    latencies.append(time.monotonic() - start)
                    stop.wait(0.025 if len(latencies) < 3 else 0.3)

        thread = threading.Thread(target=write)
        thread.start()
        try:
            self.checked("pre")
        finally:
            stop.set()
            thread.join()
        self.assertGreaterEqual(len(latencies), 2)
        self.assertLess(max(latencies), 0.25)
        growth = wal.stat().st_size - before
        self.assertGreater(growth, 0)
        self.assertLess(growth, 4 * 1024 * 1024)
        print(f"writer fixture commits={len(latencies)} max_commit_ms={max(latencies)*1000:.2f} wal_growth_bytes={growth}")

    def test_kernel_rejects_source_and_outside_writes_and_exec_with_writable_account(self):
        launcher = """
import importlib.util, os, pathlib, sqlite3, sys
spec = importlib.util.spec_from_file_location('snapshot', sys.argv[1])
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
home, db = map(pathlib.Path, sys.argv[2:])
backup = home / '.vlist-deploy-snapshots'
backup.mkdir(mode=0o700)
sources = [db, pathlib.Path(str(db)+'-wal'), pathlib.Path(str(db)+'-shm')]
assert all(os.access(path, os.W_OK) for path in sources)
files, directory, identities = helper.prepare_source(db)
private = os.open(backup, os.O_RDONLY | os.O_DIRECTORY)
helper.confine(private, files)
helper.verify_write_denial(db, directory, identities)
for path in [*sources, home/'outside']:
    for action in [lambda: os.open(path, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o600),
                   lambda: os.chmod(path, 0o600), lambda: os.utime(path, None),
                   lambda: os.unlink(path), lambda: os.rename(path, backup/'imported'),
                   lambda: os.link(path, backup/'linked')]:
        try: action()
        except PermissionError: pass
        except FileNotFoundError: assert path == home/'outside'
        else: raise AssertionError('write or metadata operation allowed outside private directory')
try: os.execv('/bin/true', ['/bin/true'])
except PermissionError: pass
else: raise AssertionError('exec allowed')
assert not (home/'outside').exists()
with sqlite3.connect(helper.uri(db, "ro"), uri=True) as source_db:
    assert source_db.execute('SELECT count(*) FROM benchmark_runs').fetchone() == (1,)
"""
        result = subprocess.run([sys.executable, "-B", "-c", launcher, str(HELPER),
            str(self.home), str(self.db)], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"")

    def test_inherited_writable_output_is_refused(self):
        outside = self.home / "outside"
        outside.write_bytes(b"untouched")
        with outside.open("ab") as output:
            denied = subprocess.run([sys.executable, "-I", "-S", "-B", "-", "pre", ATTEMPT, SHA],
                input=HELPER.read_bytes(), stdout=output, stderr=subprocess.PIPE,
                env={**os.environ, "HOME": str(self.home)}, timeout=15)
        self.assertNotEqual(denied.returncode, 0)
        self.assertEqual(outside.read_bytes(), b"untouched")
        self.assertFalse(self.storage.exists())


if __name__ == "__main__":
    unittest.main()

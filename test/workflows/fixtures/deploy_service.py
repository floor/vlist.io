#!/usr/bin/env python3
"""Local-only substitutes for the host deployment commands with external effects."""

import json
import os
from pathlib import Path
import shutil
import resource
import signal
import subprocess
import sys
import time

root = Path(os.environ["DEPLOY_FIXTURE"])
app = root / "vlist.io"
library = root / "vlist"
name = Path(sys.argv[0]).name
arguments = sys.argv[1:]
cwd = Path.cwd()
git = os.environ["FIXTURE_REAL_GIT"]


def log(message):
    with (root / "events").open("a") as output:
        output.write(message + "\n")


def get(name):
    return json.loads((root / name).read_text())


def put(name, value):
    (root / name).write_text(json.dumps(value))


def flag(name):
    return (root / name).exists()


if name == "git":
    directory = Path(arguments[1]).resolve() if arguments[0] == "-C" else cwd
    command = arguments[2] if arguments[0] == "-C" else arguments[0]
    if cwd == Path(os.environ["FIXTURE_REPO"]):
        assert arguments == ["rev-parse", "--verify", "HEAD"]
        os.execv(git, [git, *arguments])
    if command == "clone":
        assert Path(arguments[-1]) == root / "vlist-io-photos"
        log("photos")
    else:
        assert directory in (app, library)
        if command == "fetch":
            origin = subprocess.check_output([git, "-C", directory, "remote", "get-url", "origin"], text=True)
            assert Path(origin.strip()).parent == root
        os.execv(git, [git, *arguments])
elif name == "bun" and (arguments[0] == "-e" or arguments[0].endswith(".deploy-swap.ts")):
    assert cwd == app
    if arguments[0] != "-e":
        assert Path(arguments[0]) == app / ".deploy-swap.ts"
    real = os.environ["FIXTURE_REAL_BUN"]
    os.execv(real, [real, *arguments])
elif name == "bun" and cwd == library:
    assert arguments in (["install", "--frozen-lockfile"], ["run", "build"])
elif name == "bun":
    assert cwd == app / ".deploy-next"
    if arguments[0] == "install":
        version = json.loads(Path("package.json").read_text())["dependencies"]["vlist"]
        log(f"install:{version}")
        if flag("fail-install"):
            sys.exit(1)
        package = Path("node_modules/vlist")
        (package / "dist").mkdir(parents=True)
        (package / "package.json").write_text(json.dumps({"version": version}))
        metadata = get("versions.json")[version]
        if flag("bad-install-stamp"):
            metadata["commit"] = "0" * 7
        (package / "dist/version.json").write_text(json.dumps(metadata))
    else:
        task = arguments[-1]
        assert task in ("build:examples", "build:bench")
        log(task)
        if task == "build:bench":
            assert Path(os.environ["VLIST_BENCH_ROOT"]) == cwd / "node_modules/vlist"
            if flag("fail-build"):
                sys.exit(1)
        Path("dist").mkdir(exist_ok=True)
        Path("dist/site.txt").write_text(Path("site.txt").read_text())
        (Path("dist") / "benchmarks").mkdir(exist_ok=True)
        (Path("dist") / "benchmarks/script.js").write_text(Path("site.txt").read_text())
elif name == "pm2" and arguments == ["pid", "vlist.io"]:
    print("\n".join(str(pid) for pid in get("workers.json")))
elif name == "ss":
    assert arguments == ["-Hltpn", "sport = :3338"]
    pids = get("workers.json")
    if flag("missing-worker") and get("origin.json")["version"] != "3.8.13":
        pids = pids[:1]
    for pid in pids:
        print(f'LISTEN 0 512 *:3338 *:* users:(("bun",pid={pid},fd=22))')
elif name == "pm2":
    assert arguments in (["reload", "vlist.io", "--update-env"], ["start", "ecosystem.config.cjs"])
    metadata = json.loads((app / "node_modules/vlist/dist/version.json").read_text())
    version = metadata["version"]
    log(f"{arguments[0]}:{version}")
    if version == "3.8.13" and flag("observe-cap"):
        baseline = Path.home() / ".vlist-deploy-snapshots/before/benchmarks.db"
        if baseline.exists():
            log("recovery-before-retained")
    if flag("fail-reload") and version != "3.8.13":
        sys.exit(1)
    put("origin.json", metadata)
    put("workers.json", [pid + 10 for pid in get("workers.json")])
    head = subprocess.check_output([git, "-C", app, "rev-parse", "--short", "HEAD"], text=True).strip()
    put("origin-sha.json", head)
    if flag("interrupt-reload"):
        (root / "interrupt-reload").unlink()
        os.kill(os.getppid(), signal.SIGKILL)
elif name == "curl":
    url = next(argument for argument in arguments if "://" in argument)
    if url.startswith("https://api.github.com/repos/floor/vlist.io/actions/runs/"):
        assert "--max-time" in arguments and "--max-filesize" in arguments and arguments[0] == "-q"
        rest = url.split("/runs/")[1]
        run_id, run_attempt = map(int, rest.split("/attempts/"))
        log("actions:" + rest)
        if not (root / "gh-status.json").exists():
            print("private-fixture API diagnostic", file=sys.stderr)
            sys.exit(1)
        if flag("wrong-attempt-response"):
            run_attempt += 1
        print(json.dumps({"id": run_id, "run_attempt": run_attempt, "status": get("gh-status.json")}))
    elif url == "https://registry.npmjs.org/vlist":
        print(json.dumps({"versions": get("versions.json")}))
    elif url == "http://127.0.0.1:3338/examples/basic/":
        print(f'<script src="/dist/examples/basic/script.js?v=2.3.0-{get("origin-sha.json")}"></script>')
    elif url == "http://127.0.0.1:3338/dist/version.json":
        metadata = get("origin.json")
        pause = root / f"pause-{metadata['version']}"
        if pause.exists():
            (root / "origin-waiting").touch()
            deadline = time.monotonic() + 10
            while pause.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            assert not pause.exists()
        print(json.dumps(metadata))
    elif url == "http://127.0.0.1:3338/dist/benchmarks/script.js":
        sys.stdout.write((app / "dist/benchmarks/script.js").read_text())
    elif url.startswith("https://api.cloudflare.com/client/v4/zones/"):
        if flag("fail-purge"):
            sys.exit(1)
        log("purge")
        put("edge.json", get("origin.json"))
        print('{"success":true}')
    elif url == "https://vlist.io/dist/version.json":
        metadata = get("edge.json")
        if flag("fail-edge") and metadata["version"] != "3.8.13":
            metadata["released"] = False
        print(json.dumps(metadata))
    else:
        raise AssertionError(url)
elif name == "fnm":
    assert arguments == ["env"]
elif name == "sleep":
    pass
elif name == "ssh":
    assert arguments[-1] == "exec bash -s"
    source = sys.stdin.read().replace("/home/floor/vlist.io", str(app))
    source = source.replace("/home/floor/vlist-io-photos", str(root / "vlist-io-photos"))
    source = source.replace("/home/floor/vlist", str(library))
    if flag("no-confinement"):
        source = source.replace('    libc = ctypes.CDLL(None, use_errno=True)',
                                '    raise ProtectionUnavailable()')
    if flag("small-capacity-warning"):
        source = source.replace('WARNING_IMAGE_BYTES = 60 * MIB', 'WARNING_IMAGE_BYTES = 1')
    if flag("small-capacity"):
        source = source.replace('MAX_DB_BYTES = 120 * MIB', 'MAX_DB_BYTES = 2')
        source = source.replace('WARNING_IMAGE_BYTES = 60 * MIB', 'WARNING_IMAGE_BYTES = 1')

    def remote_limits():
        # SSH transports bytes, not the runner's transcript file-size limit.
        hard = resource.getrlimit(resource.RLIMIT_FSIZE)[1]
        resource.setrlimit(resource.RLIMIT_FSIZE, (hard, hard))

    remote = subprocess.run(["bash", "-s"], input=source, text=True, cwd=app, capture_output=True,
                            preexec_fn=remote_limits)
    print("private-fixture banner", file=sys.stderr)
    print("private-fixture transcript")
    if not (flag("drop-activation-marker") and "export DEPLOY_PHASE=activate" in source):
        sys.stdout.write(remote.stdout)
    sys.stderr.write(remote.stderr)
    sys.exit(remote.returncode)
elif name == "rm":
    temporary = os.environ.get("RUNNER_TEMP")
    for arg in arguments:
        if arg.startswith("-"):
            continue
        path = cwd / arg
        assert path.parent.resolve().is_relative_to(app) or (
            temporary and path.parent.parent == Path(temporary) and path.parent.name.startswith("deploy-ssh.")
        )
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
else:
    raise AssertionError((name, arguments))

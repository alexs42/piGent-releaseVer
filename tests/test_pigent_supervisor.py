"""piGent supervisor through the fake launcher: completion, timeout, tree kill, detach, abandonment, resume."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from pigent_helpers import RUNNER, FAKE_PI, TRACE_OK, make_root, node, json_out

pytestmark = pytest.mark.unit


def _env(tmp_path, **extra):
    e = {"PIGENT_LAUNCHER": str(FAKE_PI), "PIGENT_RUNS_DIR": str(tmp_path / "runs"), "FAKE_PI_TRACE": str(TRACE_OK), "FAKE_PI_BEHAVIOR": "replay"}
    e.update(extra)
    return e


def _run_dir(tmp_path, run_id):
    return tmp_path / "runs" / run_id


def _alive(pid):
    """True while the process runs. A killed orphan can stay in the table as a zombie until init collects it."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat.rsplit(")", 1)[1].split()[0] != "Z"


def test_replay_run_completes_with_artifacts(tmp_path):
    root = make_root(tmp_path)
    argv_file = tmp_path / "argv.json"
    r = node([RUNNER, "run", "--mode", "implement", "--cwd", root, "--task", "replay test", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_PI_ARGV_FILE=str(argv_file)), timeout=90)
    assert r.returncode == 0, r.stderr
    d = json_out(r)
    assert d["status"] == "ok" and d["mode"] == "implement" and d["root"] == str(root)
    rd = _run_dir(tmp_path, d["run_id"])
    for f in ("task.md", "contract.md", "meta.json", "trace.jsonl", "stderr.log", "result.json", "report.md", "exit", "heartbeat", "supervisor.log"):
        assert (rd / f).exists(), f
    assert (rd / "exit").read_text().strip() == "ok"
    assert [c["tool"] for c in d["tool_calls"]] == ["bash", "write", "write", "bash"]
    report = (rd / "report.md").read_text()
    assert "status: ok" in report and "## Tool calls (4)" in report
    seen = json.loads(argv_file.read_text())
    assert seen["env"]["PIGENT_MODE"] == "implement" and seen["env"]["PIGENT_ROOT"] == str(root)
    assert seen["cwd"] == str(root)
    assert seen["argv"][-2] == f"@{rd}/task.md"
    assert d["supervisor_pid"] and not _alive(d["supervisor_pid"])
    # the text form ends with the status line
    r2 = node([RUNNER, "result", d["run_id"]], env=_env(tmp_path))
    assert r2.stdout.rstrip().endswith(f"PIGENT_RUN={d['run_id']} STATUS=ok")


def test_timeout_kills_pi_and_its_detached_grandchild(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / "child.pid"
    t0 = time.time()
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "hang", "--timeout", "3", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_PI_BEHAVIOR="hang", FAKE_PI_CHILD_PID_FILE=str(pidfile)), timeout=90)
    d = json_out(r)
    assert d["status"] == "timeout" and "timeout" in d["status_reason"]
    assert time.time() - t0 < 30
    assert d["pi_pid"] and not _alive(d["pi_pid"])
    child = int(pidfile.read_text())
    time.sleep(0.5)
    assert not _alive(child), "the detached sleep spawned by the fake pi survived the kill"
    assert (tmp_path / "runs" / d["run_id"] / "exit").read_text().strip() == "timeout"


def test_timeout_kills_a_grandchild_that_ignores_sigterm(tmp_path):
    root = make_root(tmp_path)
    pidfile = tmp_path / "child.pid"
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "hang", "--timeout", "3", "--wait", "40", "--json"],
             env=_env(tmp_path, FAKE_PI_BEHAVIOR="hang-stubborn", FAKE_PI_CHILD_PID_FILE=str(pidfile)), timeout=90)
    d = json_out(r)
    assert d["status"] == "timeout"
    child = int(pidfile.read_text())
    time.sleep(0.5)
    assert not _alive(child), "a SIGTERM-ignoring grandchild survived; SIGKILL escalation did not reach it"


def test_zero_exit_after_error_trace_is_error(tmp_path):
    root = make_root(tmp_path)
    ev = [json.loads(l) for l in TRACE_OK.read_text().splitlines() if l.strip()]
    last = max(i for i, e in enumerate(ev) if e["type"] == "message_end" and e["message"].get("role") == "assistant")
    ev[last]["message"]["stopReason"] = "aborted"
    bad = tmp_path / "bad.jsonl"
    bad.write_text("\n".join(json.dumps(e) for e in ev) + "\n")
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_PI_TRACE=str(bad)), timeout=90)
    d = json_out(r)
    assert r.returncode == 1 and d["status"] == "error" and d["exit_code"] == 0


def test_truncated_trace_still_finalizes(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_PI_BEHAVIOR="truncated"), timeout=90)
    d = json_out(r)
    assert d["dropped_lines"] == 1 and (tmp_path / "runs" / d["run_id"] / "exit").exists()


def test_missing_launcher_fails_before_starting(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x"], env=_env(tmp_path, PIGENT_LAUNCHER=str(tmp_path / "nope")))
    assert r.returncode == 2 and "launcher not found" in r.stderr
    assert not (tmp_path / "runs").exists()


def test_unexecutable_launcher_is_runner_error(tmp_path):
    root = make_root(tmp_path)
    bad = tmp_path / "not-executable"
    bad.write_text("#!/bin/sh\necho hi\n")
    bad.chmod(0o644)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json"], env=_env(tmp_path, PIGENT_LAUNCHER=str(bad)), timeout=90)
    d = json_out(r)
    assert d["status"] == "runner_error" and "could not start" in d["status_reason"]


def test_detach_then_result_wait(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--detach"], env=_env(tmp_path))
    assert r.returncode == 0 and "STATUS=detached" in r.stdout
    run_id = [l for l in r.stdout.splitlines() if l.startswith("PIGENT_RUN=")][0].split()[0].split("=")[1]
    r2 = node([RUNNER, "result", run_id, "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    d = json_out(r2)
    assert d["status"] == "ok" and d["run_id"] == run_id
    r3 = node([RUNNER, "list", "--json"], env=_env(tmp_path))
    rows = json_out(r3)
    assert rows[0]["id"] == run_id and rows[0]["status"] == "ok"


def test_terminate_marker_stops_the_run(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "investigate", "--cwd", root, "--task", "x", "--timeout", "60", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_PI_BEHAVIOR="terminate"), timeout=90)
    d = json_out(r)
    assert d["status"] == "terminated" and "repeated 5 times" in d["status_reason"]
    assert d["pi_pid"] and not _alive(d["pi_pid"])


def test_abandoned_run_is_finalized_by_result(tmp_path):
    runs = tmp_path / "runs"
    rd = runs / "20260101-000000-abcdef"
    (rd / "session").mkdir(parents=True)
    (rd / "task.md").write_text("x\n")
    (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "env": {}}))
    (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
    r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path))
    d = json_out(r)
    assert d["status"] == "abandoned" and "supervisor" in d["status_reason"]
    assert (rd / "exit").read_text().strip() == "abandoned"


def test_abandoned_run_with_live_pi_is_stopped(tmp_path):
    """A dead supervisor whose pi is still alive: result must stop pi before finalizing."""
    import subprocess
    orphan = subprocess.Popen(["sleep", "300"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        runs = tmp_path / "runs"
        rd = runs / "20260101-000001-abcdef"
        (rd / "session").mkdir(parents=True)
        (rd / "task.md").write_text("x\n")
        (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": 999999, "pi_pid": orphan.pid, "env": {}}))
        (rd / "trace.jsonl").write_text(TRACE_OK.read_text().split("\n")[0] + "\n")
        r = node([RUNNER, "result", rd.name, "--json"], env=_env(tmp_path), timeout=60)
        d = json_out(r)
        assert d["status"] == "abandoned"
        time.sleep(0.5)
        assert orphan.poll() is not None or not _alive(orphan.pid), "the orphaned pi process survived abandonment recovery"
        assert (rd / "finalizing").exists() and (rd / "exit").exists()
    finally:
        try:
            orphan.kill()
        except Exception:
            pass


def test_live_supervisor_with_live_pi_is_not_abandoned(tmp_path):
    """A stale heartbeat alone must not trigger recovery while the supervisor and pi are alive."""
    import subprocess
    sup = subprocess.Popen(["sleep", "60"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    pi = subprocess.Popen(["sleep", "60"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        runs = tmp_path / "runs"
        rd = runs / "20260101-000002-abcdef"
        (rd / "session").mkdir(parents=True)
        (rd / "task.md").write_text("x\n")
        (rd / "meta.json").write_text(json.dumps({"run_id": rd.name, "mode": "read", "root": str(tmp_path), "provider": "local", "model": "m", "launcher": "x", "started": "2026-01-01T00:00:00.000Z", "supervisor_pid": sup.pid, "pi_pid": pi.pid, "env": {}}))
        hb = rd / "heartbeat"
        hb.write_text("")
        os.utime(hb, (0, 0))  # ancient heartbeat
        r = node([RUNNER, "result", rd.name, "--wait", "1", "--json"], env=_env(tmp_path), timeout=60)
        d = json_out(r)
        assert d["status"] == "running", d
        assert not (rd / "exit").exists()
    finally:
        sup.kill(); pi.kill()


def test_detach_json_and_empty_list_json(tmp_path):
    r0 = node([RUNNER, "list", "--json"], env=_env(tmp_path))
    assert json_out(r0) == []
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--detach", "--json"], env=_env(tmp_path))
    d = json_out(r)
    assert d["status"] == "detached" and d["run_id"] and d["fetch"].startswith("node ")
    r2 = node([RUNNER, "result", d["run_id"], "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    assert json_out(r2)["status"] == "ok"


def test_running_report_when_wait_expires(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--timeout", "30", "--wait", "1", "--json"], env=_env(tmp_path, FAKE_PI_BEHAVIOR="hang"), timeout=60)
    d = json_out(r)
    assert d["status"] == "running" and r.returncode == 0
    # clean up: let the supervisor time out on its own (30 s) or fetch later; here just make sure nothing blocks
    r2 = node([RUNNER, "result", d["run_id"], "--wait", "45", "--json"], env=_env(tmp_path), timeout=90)
    assert json_out(r2)["status"] == "timeout"


def test_resume_reuses_session_and_policy(tmp_path):
    root = make_root(tmp_path)
    r = node([RUNNER, "run", "--mode", "implement", "--cwd", root, "--task", "first", "--wait", "40", "--json"], env=_env(tmp_path), timeout=90)
    d = json_out(r)
    sess = tmp_path / "runs" / d["run_id"] / "session" / "2026-01-01T00-00-00-000Z_fake.jsonl"
    sess.write_text("{}\n")
    argv_file = tmp_path / "argv2.json"
    r2 = node([RUNNER, "resume", d["run_id"], "--task", "second", "--wait", "40", "--json"], env=_env(tmp_path, FAKE_PI_ARGV_FILE=str(argv_file)), timeout=90)
    d2 = json_out(r2)
    assert d2["status"] == "ok" and d2["parent"] == d["run_id"] and d2["mode"] == "implement" and d2["root"] == str(root)
    seen = json.loads(argv_file.read_text())
    argv = seen["argv"]
    assert argv[argv.index("--fork") + 1] == str(sess), "resume must fork the parent session, not reopen it"
    assert argv[argv.index("--session-dir") + 1] == str(tmp_path / "runs" / d2["run_id"] / "session"), "the continuation keeps its own session directory"
    assert "--session" not in argv
    assert seen["env"]["PIGENT_MODE"] == "implement" and seen["env"]["PIGENT_ROOT"] == str(root)
    assert "-e" in argv and "--tools" in argv
    # the root is fixed by the parent: a different --cwd is refused
    other = tmp_path / "elsewhere"
    other.mkdir()
    r3 = node([RUNNER, "resume", d["run_id"], "--task", "third", "--cwd", str(other)], env=_env(tmp_path))
    assert r3.returncode == 2 and "keeps the parent run's root" in r3.stderr
    # a run whose session directory is empty (the fake launcher writes none) cannot be resumed
    r4 = node([RUNNER, "resume", d2["run_id"], "--task", "fourth"], env=_env(tmp_path))
    assert r4.returncode == 2 and "no session file" in r4.stderr

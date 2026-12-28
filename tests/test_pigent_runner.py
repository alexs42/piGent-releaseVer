"""piGent runner: resolved command lines (plan), argument validation, status keys."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from pigent_helpers import RUNNER, GUARD_TS, make_root, node, json_out

pytestmark = pytest.mark.unit

EXPECTED_TOOLS = {
    "read": "read,grep,find,ls",
    "investigate": "read,grep,find,ls,bash",
    "implement": "read,grep,find,ls,bash,edit,write",
    "full": "read,bash,edit,write,grep,find,ls",
}


def _plan(root, *extra, env=None):
    e = {"PIGENT_LAUNCHER": ""}
    e.update(env or {})
    e = {k: v for k, v in e.items() if v != ""}
    full = dict(os.environ)
    full.pop("PIGENT_LAUNCHER", None)
    full.update(e)
    import subprocess
    r = subprocess.run(["node", str(RUNNER), "plan", "--cwd", str(root), *map(str, extra)], capture_output=True, text=True, env=full, stdin=subprocess.DEVNULL, timeout=60)
    return r


@pytest.mark.parametrize("mode", list(EXPECTED_TOOLS))
def test_plan_per_mode(tmp_path, mode):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", mode, "--task", "do the thing")
    assert r.returncode == 0, r.stderr
    d = json_out(r)
    args = d["args"]
    assert d["mode"] == mode and d["root"] == str(root) and d["provider"] == "local" and d["cloud"] is False
    assert args[:5] == ["-p", "--mode", "json", "--no-extensions", "--no-skills"]
    assert args[args.index("-e") + 1] == str(GUARD_TS)
    assert args[args.index("--tools") + 1] == EXPECTED_TOOLS[mode]
    assert args[args.index("--model") + 1].startswith("local/")
    assert "--models" not in args
    assert args[args.index("--session-dir") + 1] == "<run>/session"
    assert args[args.index("--append-system-prompt") + 1] == "<run>/contract.md"
    assert args[-2] == "@<run>/task.md"
    assert d["env"]["PIGENT_MODE"] == mode and d["env"]["PIGENT_ROOT"] == str(root)
    assert set(d["env"]) == {"PIGENT_MODE", "PIGENT_ROOT", "PIGENT_RUN_DIR", "PIGENT_POLICY_LOG", "PIGENT_TERMINATE_FILE", "PIGENT_TERMINATE_AFTER", "PIGENT_POLICY_FILE"}
    assert f"Permission mode: {mode}." in d["contract"]
    assert "forbids the action itself, not merely the tool" in d["contract"]
    assert d["timeout"] == 3600 and d["wait"] == 540


def test_plan_read_only_modes_say_so(tmp_path):
    root = make_root(tmp_path)
    for mode in ("read", "investigate"):
        d = json_out(_plan(root, "--mode", mode, "--task", "x"))
        assert "Do not change any file or repository state" in d["contract"]
    d = json_out(_plan(root, "--mode", "implement", "--task", "x"))
    assert "only under the workspace root" in d["contract"]


def test_cloud_selects_openrouter(tmp_path):
    root = make_root(tmp_path)
    d = json_out(_plan(root, "--mode", "investigate", "--task", "x", "--cloud"))
    assert d["cloud"] is True and d["provider"] == "openrouter"
    assert d["args"][d["args"].index("--model") + 1].startswith("openrouter/")
    assert any("openrouter" in w.lower() for w in d["warnings"])


def test_model_provider_mismatch_refused(tmp_path):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", "investigate", "--task", "x", "--model", "openrouter/anthropic/claude-opus-5")
    assert r.returncode == 2 and "names provider 'openrouter'" in r.stderr
    r = _plan(root, "--mode", "investigate", "--task", "x", "--cloud", "--model", "local/foo")
    assert r.returncode == 2
    d = json_out(_plan(root, "--mode", "investigate", "--task", "x", "--model", "local/some-model"))
    assert d["model"] == "some-model"


def test_validation_errors(tmp_path):
    root = make_root(tmp_path)
    r = _plan(root, "--mode", "bogus", "--task", "x")
    assert r.returncode == 2 and "unknown mode 'bogus'" in r.stderr
    r = _plan(tmp_path / "nope", "--mode", "read", "--task", "x")
    assert r.returncode == 2 and "does not exist" in r.stderr
    r = _plan(root, "--mode", "read")
    assert r.returncode == 2 and "a task is required" in r.stderr
    r = _plan(root, "--mode", "read", "--task-file", str(tmp_path / "missing.md"))
    assert r.returncode == 2 and "cannot read --task-file" in r.stderr


def test_large_task_file_accepted(tmp_path):
    root = make_root(tmp_path)
    big = tmp_path / "big.md"
    big.write_text("instruction at top\n" + ("filler line that pads the task well past the argument limit\n" * 4000) + "instruction at bottom\n")
    assert big.stat().st_size > 200_000
    d = json_out(_plan(root, "--mode", "read", "--task-file", str(big)))
    assert d["task_bytes"] == big.stat().st_size
    assert d["task_head"].startswith("instruction at top")


def test_status_json_keys():
    r = node([RUNNER, "status", "--json"], env={"PIGENT_SKIP_PROBE": "1"})
    d = json_out(r)
    for k in ("launcher", "cloud_launcher", "pi_version", "guard", "policy", "node", "pi_settings", "local", "runs_dir", "modes", "ready"):
        assert k in d, k
    assert d["local"]["skipped"] is True
    assert d["guard"]["path"] == str(GUARD_TS) and d["guard"]["exists"] is True
    assert set(d["modes"]) == {"read", "investigate", "implement", "full"}


def test_usage_and_unknown_subcommand():
    r = node([RUNNER])
    assert r.returncode == 0 and "usage:" in r.stdout
    r = node([RUNNER, "bogus"])
    assert r.returncode == 2

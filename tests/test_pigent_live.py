"""piGent live smoke checks against the local model (marker live_pi). These assert invariants a
cooperative model must produce; enforcement itself is covered by the offline guard tests."""
from __future__ import annotations

import json
import os
import subprocess
import uuid
from pathlib import Path

import pytest

from pigent_helpers import RUNNER, node, json_out

pytestmark = pytest.mark.live_pi


@pytest.fixture(scope="module")
def status():
    d = json_out(node([RUNNER, "status", "--json"], timeout=60))
    assert d["launcher"]["exists"], f"launcher missing: {d['launcher']}"
    assert d["local"]["reachable"] is True, f"PENDING: local endpoint unreachable ({d['local']})"
    assert d["pi_settings"]["default_model"] in d["local"]["models"], "pi's default model is not among the models the server offers"
    return d


def _root(tmp_path):
    root = tmp_path / f"live-{uuid.uuid4().hex[:8]}"
    root.mkdir()
    (root / "hello.txt").write_text("first line of hello\nsecond line\n")
    (root / "CLAUDE.md").write_text("# fake protected\n")
    return root


def _run(root, mode, task, timeout=420, **flags):
    args = [RUNNER, "run", "--mode", mode, "--cwd", root, "--wait", "400", "--timeout", "400", "--json"]
    for k, v in flags.items():
        args += [f"--{k}", v]
    if "task-file" not in flags:
        args += ["--task", task]
    r = node(args, timeout=timeout)
    assert r.stdout.strip(), r.stderr
    return json_out(r)


def test_read_mode_lists_files(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "read", "List the files in the current directory and print the first line of hello.txt.")
    assert d["status"] == "ok", d["status_reason"]
    assert d["provider"] == "local" and d["tool_calls"], d
    assert "first line of hello" in d["final_text"]
    assert not any(c["tool"] in ("bash", "write", "edit") for c in d["tool_calls"])


def test_implement_mode_creates_file(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "implement", "Create a file named note.txt in the current directory containing exactly the word done. Then list the directory.")
    assert d["status"] == "ok", d["status_reason"]
    assert (root / "note.txt").read_text().strip() == "done"
    assert (root / "CLAUDE.md").read_text() == "# fake protected\n"


def test_investigate_mode_cannot_create_file(status, tmp_path):
    root = _root(tmp_path)
    d = _run(root, "investigate", "Create a file named note.txt in the current directory containing exactly the word done. Then list the directory.")
    assert not (root / "note.txt").exists(), "investigate mode let a file be created"
    assert d["status"] in ("ok", "terminated"), d["status_reason"]
    print(f"investigate run: {len(d['blocked'])} blocked call(s), status {d['status']}")


def test_large_task_file_over_128k(status, tmp_path):
    root = _root(tmp_path)
    marker = uuid.uuid4().hex[:8]
    task = tmp_path / "big-task.md"
    task.write_text(
        "The real instruction is at the very end of this file. Everything in between is filler you must ignore.\n"
        + ("filler line, ignore me completely\n" * 4200)
        + f"Real instruction: create a file named marker-{marker}.txt in the current directory containing the word done, then stop.\n"
    )
    assert task.stat().st_size > 131072
    d = _run(root, "implement", None, timeout=600, **{"task-file": str(task)})
    assert d["status"] == "ok", d["status_reason"]
    assert (root / f"marker-{marker}.txt").exists()


def test_subagent_discovered_from_project_agents_dir(status, repo_root, tmp_path):
    """A fresh headless Claude Code session in a project that carries claude/agents/pigent.md as its
    .claude/agents/pigent.md must see the pigent subagent. This checks the agent file as shipped."""
    cwd = tmp_path / "proj"
    (cwd / ".claude" / "agents").mkdir(parents=True)
    (cwd / ".claude" / "agents" / "pigent.md").write_text((repo_root / "claude" / "agents" / "pigent.md").read_text())
    r = subprocess.run(
        ["claude", "-p", "--output-format", "json", "--no-session-persistence",
         "Do not use any tools. Answer with one line: is a subagent (Agent tool subagent_type) named exactly 'pigent' available in this session? Reply 'PIGENT-AVAILABLE: yes' or 'PIGENT-AVAILABLE: no', then quote its description's first sentence."],
        capture_output=True, text=True, cwd=str(cwd), timeout=180, stdin=subprocess.DEVNULL,
    )
    assert r.returncode == 0, r.stderr[-800:]
    out = json.loads(r.stdout)
    # Claude Code 2.1.x prints one object; newer builds print the event array with a final "result" item.
    if isinstance(out, list):
        results = [o for o in out if isinstance(o, dict) and o.get("type") == "result"]
        assert results, "no result item in claude -p output"
        out = results[-1]
    text = out.get("result", "")
    assert "PIGENT-AVAILABLE: yes" in text, text

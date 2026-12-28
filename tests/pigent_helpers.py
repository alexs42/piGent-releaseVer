"""Shared helpers for the piGent tests (the repository skill tree by default)."""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

from conftest import RUNTIME_ROOT, LIVE_SKILLS_ROOT, FIXTURES, REPO_ROOT

RUNTIME = Path(os.environ.get("PIGENT_RUNTIME_ROOT", RUNTIME_ROOT))
LIVE_RUNTIME = LIVE_SKILLS_ROOT / "pigent-runtime"
RUNNER = RUNTIME / "scripts" / "pigent.mjs"
POLICY = RUNTIME / "scripts" / "pigent-policy.mjs"
HARNESS = RUNTIME / "scripts" / "pigent-guard-harness.mjs"
GUARD_TS = RUNTIME / "extensions" / "pigent-guard.ts"
FAKE_PI = FIXTURES / "fake-pi.mjs"
TRACE_OK = FIXTURES / "trace-csv-summary.jsonl"


def node(args, env=None, cwd=None, timeout=120, check=False):
    full_env = dict(os.environ)
    if env:
        full_env.update({k: str(v) for k, v in env.items()})
    return subprocess.run(["node", *[str(a) for a in args]], capture_output=True, text=True, env=full_env,
                          cwd=str(cwd) if cwd else None, timeout=timeout, check=check, stdin=subprocess.DEVNULL)


def decide(mode, root, tool, inp):
    r = node([POLICY, "decide", "--mode", mode, "--root", str(root), "--tool", tool, "--input", json.dumps(inp)])
    return json.loads(r.stdout.strip().splitlines()[-1])


def batch(cases, tmp_path):
    f = tmp_path / "cases.jsonl"
    f.write_text("\n".join(json.dumps(c) for c in cases) + "\n")
    r = node([POLICY, "batch", f], check=True)
    return [json.loads(l) for l in r.stdout.splitlines() if l.strip()]


def make_root(base: Path) -> Path:
    root = base / "proot"
    (root / "sub").mkdir(parents=True)
    outside = base / "outside"
    outside.mkdir()
    (root / "hello.txt").write_text("first line of hello\n")
    (root / "CLAUDE.md").write_text("# fake protected\n")
    (root / "escape").symlink_to(outside, target_is_directory=True)
    (root / "dangling").symlink_to(outside / "not-yet-there" / "new.txt")  # dangling: the target does not exist
    (root / "tests" / "fixtures").mkdir(parents=True)
    (root / "tests" / "fixtures" / "auth.json").write_text("{}")
    (root / ".claude").mkdir()
    (root / ".claude" / "auth.json").write_text("{}")
    return root


def windows_temp() -> Path | None:
    """A writable directory on the case-insensitive Windows mount, or None."""
    try:
        r = subprocess.run(["cmd.exe", "/c", "echo %TEMP%"], capture_output=True, text=True, timeout=15)
        w = r.stdout.strip()
        if not w or "%" in w:
            return None
        p = subprocess.run(["wslpath", w], capture_output=True, text=True, timeout=15).stdout.strip()
        return Path(p) if p and Path(p).is_dir() else None
    except Exception:
        return None


def json_out(r):
    return json.loads(r.stdout)

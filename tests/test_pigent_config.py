"""piGent configuration: the policy file, credentials withheld from local runs, the launcher lookup, the default mode."""
from __future__ import annotations

import json
import os
import subprocess

import pytest

from pigent_helpers import FAKE_PI, POLICY, RUNNER, TRACE_OK, make_root

pytestmark = pytest.mark.unit


def _node(args, env, drop=()):
    full = {k: v for k, v in os.environ.items() if k not in drop}
    full.update({k: str(v) for k, v in env.items()})
    return subprocess.run(["node", *map(str, args)], capture_output=True, text=True, env=full, stdin=subprocess.DEVNULL, timeout=60)


def _decide(mode, root, tool, inp, env, drop=()):
    r = _node([POLICY, "decide", "--mode", mode, "--root", root, "--tool", tool, "--input", json.dumps(inp)], env, drop)
    return json.loads(r.stdout.strip().splitlines()[-1])


def test_without_a_policy_file_only_the_built_in_names_are_protected(tmp_path):
    root = make_root(tmp_path)
    env, drop = {"XDG_CONFIG_HOME": tmp_path / "config"}, ("PIGENT_POLICY_FILE",)
    assert _decide("full", root, "write", {"path": "CLAUDE.md"}, env, drop)["category"] == "protected-file"
    assert _decide("full", root, "write", {"path": ".git/config"}, env, drop)["category"] == "protected-dir"
    assert _decide("full", root, "read", {"path": ".env"}, env, drop)["category"] == "secret-read"
    assert _decide("implement", root, "write", {"path": "notes_ACTIVE.md"}, env, drop)["allow"] is True


def test_the_default_location_is_read(tmp_path):
    root = make_root(tmp_path)
    (tmp_path / "config" / "pigent").mkdir(parents=True)
    (tmp_path / "config" / "pigent" / "policy.json").write_text('{"protected_files": ["plan-?.md"]}')
    env, drop = {"XDG_CONFIG_HOME": tmp_path / "config"}, ("PIGENT_POLICY_FILE",)
    assert _decide("implement", root, "write", {"path": "PLAN-7.md"}, env, drop)["category"] == "protected-file"
    assert _decide("implement", root, "write", {"path": "plan-10.md"}, env, drop)["allow"] is True


@pytest.mark.parametrize("text", ["{not json", "[]", '{"protected_file": ["a.md"]}', '{"protected_files": "a.md"}', '{"protected_dirs": ["a/b"]}', None])
def test_a_faulty_policy_file_stops_everything(tmp_path, text):
    """A mistake in the file must not leave anything unprotected without notice: no run starts and no call is allowed."""
    root = make_root(tmp_path)
    f = tmp_path / "policy.json"
    if text is not None:
        f.write_text(text)
    env = {"PIGENT_POLICY_FILE": f}
    for mode, tool, inp in (("read", "read", {"path": "hello.txt"}), ("full", "bash", {"command": "ls"}), ("full", "write", {"path": "x.txt"})):
        d = _decide(mode, root, tool, inp, env)
        assert d["allow"] is False and d["category"] == "bad-policy-file", d
    r = _node([RUNNER, "plan", "--cwd", root, "--task", "x"], env)
    assert r.returncode == 2 and "policy file" in r.stderr
    s = json.loads(_node([RUNNER, "status", "--json"], {**env, "PIGENT_SKIP_PROBE": "1", "PIGENT_LAUNCHER": FAKE_PI}).stdout)
    assert s["ready"] is False and s["policy"]["error"]


def test_a_run_cannot_change_the_policy_of_the_next_one(tmp_path):
    root = make_root(tmp_path)
    f = root / "rules.json"
    f.write_text('{"unreadable_files": ["secret-plan.md"]}')
    (root / "alias.json").symlink_to(f)
    env = {"PIGENT_POLICY_FILE": f}
    for name in ("rules.json", "alias.json"):
        assert _decide("full", root, "write", {"path": name}, env)["category"] == "protected-file"
    assert _decide("implement", root, "bash", {"command": "echo {} > rules.json"}, env)["category"] == "protected-write"
    # what may not be read may not be overwritten either
    assert _decide("full", root, "read", {"path": "secret-plan.md"}, env)["category"] == "secret-read"
    assert _decide("full", root, "write", {"path": "secret-plan.md"}, env)["category"] == "protected-file"


def test_the_contract_names_the_protected_files(tmp_path):
    root = make_root(tmp_path)
    d = json.loads(_node([RUNNER, "plan", "--mode", "implement", "--cwd", root, "--task", "x"], {}).stdout)
    for name in ("CLAUDE.md", "notes_*.md", "confidential.md", "archive/"):
        assert name in d["contract"], name


def test_the_default_mode_is_read_only(tmp_path):
    root = make_root(tmp_path)
    assert json.loads(_node([RUNNER, "plan", "--cwd", root, "--task", "x"], {}).stdout)["mode"] == "investigate"


def _seen_env(tmp_path, *flags, **env):
    """Run through a launcher that records its environment and then behaves like the usual stand-in."""
    root = tmp_path / "work"
    root.mkdir(exist_ok=True)
    seen = tmp_path / "seen.json"
    launcher = tmp_path / "launcher.mjs"
    launcher.write_text(f"#!/usr/bin/env node\nimport fs from 'node:fs';\nif (!process.argv.includes('export')) fs.writeFileSync({json.dumps(str(seen))}, JSON.stringify(process.env));\nawait import({json.dumps(FAKE_PI.as_uri())});\n")
    launcher.chmod(0o755)
    r = _node([RUNNER, "run", "--mode", "read", "--cwd", root, "--task", "x", "--wait", "40", "--json", *flags],
              {"PIGENT_LAUNCHER": launcher, "PIGENT_RUNS_DIR": tmp_path / "runs", "FAKE_PI_TRACE": TRACE_OK, **env})
    assert seen.exists(), r.stdout + r.stderr
    return json.loads(seen.read_text())


KEYS = {"OPENROUTER_API_KEY": "k1", "AWS_SECRET_ACCESS_KEY": "k2", "GITHUB_TOKEN": "k3", "LOCAL_API_KEY": "k4", "HARMLESS_SETTING": "v", "KEYBOARD": "us"}


def test_credentials_are_withheld_from_a_local_run(tmp_path):
    seen = _seen_env(tmp_path, **KEYS, PIGENT_KEEP_ENV="LOCAL_API_KEY, OTHER")
    assert not {"OPENROUTER_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"} & set(seen)
    assert seen["LOCAL_API_KEY"] == "k4" and seen["HARMLESS_SETTING"] == "v" and seen["KEYBOARD"] == "us"
    assert seen["PIGENT_MODE"] == "read"


def test_the_agent_starts_in_the_workspace_root(tmp_path):
    """An agent may trust PWD above its real working directory, so an inherited PWD must not reach it."""
    assert _seen_env(tmp_path, PWD="/somewhere/else")["PWD"] == str(tmp_path / "work")


def test_a_cloud_run_keeps_its_credentials(tmp_path):
    assert _seen_env(tmp_path, "--cloud", **KEYS)["OPENROUTER_API_KEY"] == "k1"


def test_the_launcher_is_found_on_path(tmp_path):
    root = make_root(tmp_path)
    home, bindir = tmp_path / "home", tmp_path / "bin"
    (home / ".local" / "bin").mkdir(parents=True)
    bindir.mkdir()
    def tool(path):
        path.write_text("#!/bin/sh\n")
        path.chmod(0o755)
        return str(path)
    env = {"HOME": home, "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}"}
    def launcher(*flags):
        r = _node([RUNNER, "plan", "--cwd", root, "--task", "x", *flags], env, ("PIGENT_LAUNCHER",))
        return json.loads(r.stdout)["launcher"]
    on_path = tool(bindir / "pi")
    assert launcher() == on_path and launcher("--cloud") == on_path
    own, cloud = tool(home / ".local" / "bin" / "pi"), tool(home / ".local" / "bin" / "pi-cloud")
    assert launcher() == own and launcher("--cloud") == cloud


def test_status_for_a_cloud_only_setup(tmp_path):
    """Someone without a local model must not be told that the installation is not ready."""
    home = tmp_path / "home"
    (home / ".config").mkdir(parents=True)
    env = {"HOME": home, "XDG_CONFIG_HOME": home / ".config", "PIGENT_LAUNCHER": FAKE_PI, "PIGENT_CLOUD_PROVIDER": "vendor", "PIGENT_CLOUD_MODEL": "model-x"}
    drop = ("PI_CODING_AGENT_DIR", "OGENTCO_OPENCODE_CONFIG_DIR")
    assert json.loads(_node([RUNNER, "status", "--json"], env, drop).stdout)["ready"] is False
    d = json.loads(_node([RUNNER, "status", "--cloud", "--json"], env, drop).stdout)
    assert d["ready"] is True and d["cloud"] == {"provider": "vendor", "model": "model-x"}
    assert "vendor/model-x" in _node([RUNNER, "status", "--cloud"], env, drop).stdout

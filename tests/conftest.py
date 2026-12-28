"""Shared paths and fixtures for the piGent test suite.

Unit tests exercise the repository's own skill tree (skill/pigent-runtime). Sync tests compare
it with the installed copy under ~/.claude/skills. Live tests need a working pi launcher and the
local model endpoint. Env overrides: LIVE_SKILLS_ROOT (default ~/.claude/skills).
"""
from __future__ import annotations

import json

import os
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_ROOT = REPO_ROOT / "skill" / "pigent-runtime"
LIVE_SKILLS_ROOT = Path(os.environ.get("LIVE_SKILLS_ROOT", Path.home() / ".claude" / "skills"))
FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.fixture(scope="session")
def repo_root() -> Path:
    return REPO_ROOT


@pytest.fixture(scope="session")
def live_skills_root() -> Path:
    return LIVE_SKILLS_ROOT



# Every test runs with the same policy file, so the names it adds are known (see fixtures/policy.json).
os.environ["PIGENT_POLICY_FILE"] = str(FIXTURES / "policy.json")


@pytest.fixture(autouse=True)
def _private_pi_config(request, monkeypatch, tmp_path_factory):
    """Unit tests use a pi configuration of their own, never the machine's; live tests use the real one."""
    if request.node.get_closest_marker("unit") is None:
        return
    d = tmp_path_factory.mktemp("pi-agent")
    (d / "settings.json").write_text(json.dumps({"defaultProvider": "local", "defaultModel": "test-model"}))
    (d / "models.json").write_text(json.dumps({"providers": {"local": {"baseUrl": "http://127.0.0.1:9/v1", "models": [{"id": "test-model"}]}}}))
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(d))

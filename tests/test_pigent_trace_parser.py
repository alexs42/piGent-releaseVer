"""piGent trace parser: a recorded run and synthetic failure traces."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from pigent_helpers import RUNNER, TRACE_OK, node, json_out

pytestmark = pytest.mark.unit


def _parse(trace_file, *extra):
    return json_out(node([RUNNER, "parse", trace_file, *extra], check=True))


def _events():
    return [json.loads(l) for l in TRACE_OK.read_text().splitlines() if l.strip()]


def _write(tmp_path, events, name="t.jsonl"):
    f = tmp_path / name
    f.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    return f


def test_recorded_run_parses_as_ok():
    d = _parse(TRACE_OK, "--expect-provider", "local")
    assert d["status"] == "ok" and d["status_reason"] == ""
    assert d["turns"] == 4
    assert [c["tool"] for c in d["tool_calls"]] == ["bash", "write", "write", "bash"]
    assert all(c["is_error"] is False and c["blocked"] is False for c in d["tool_calls"])
    assert d["tool_counts"] == {"bash": 2, "write": 2}
    assert d["usage"] == {"input": 10804, "output": 1865, "reasoning": 227, "total": 12669}
    assert d["model"] == "example-org/example-model" and d["provider"] == "local"
    assert d["final_text"].startswith("The script runs correctly")
    assert d["stop_reason"] == "stop" and d["incomplete_tool_calls"] == 0 and d["dropped_lines"] == 0
    assert d["tool_calls"][1]["gist"].endswith("csv-summary.js")


def test_provider_mismatch_is_runner_error():
    d = _parse(TRACE_OK, "--expect-provider", "openrouter")
    assert d["status"] == "runner_error" and "provider mismatch" in d["status_reason"]


def test_zero_exit_error_trace(tmp_path):
    ev = _events()
    last = max(i for i, e in enumerate(ev) if e["type"] == "message_end" and e["message"].get("role") == "assistant")
    ev[last]["message"]["stopReason"] = "error"
    ev[last]["message"]["errorMessage"] = "upstream 500"
    d = _parse(_write(tmp_path, ev), "--exit-code", "0")
    assert d["status"] == "error" and d["status_reason"] == "upstream 500" and d["exit_code"] == 0


def test_nonzero_exit_with_clean_trace_is_error(tmp_path):
    d = _parse(_write(tmp_path, _events()), "--exit-code", "3")
    assert d["status"] == "error" and "exited with code 3" in d["status_reason"]


def test_unfinished_tool_call(tmp_path):
    ev = _events()
    last_end = max(i for i, e in enumerate(ev) if e["type"] == "tool_execution_end")
    del ev[last_end]
    d = _parse(_write(tmp_path, ev))
    assert d["status"] == "error" and "never finished" in d["status_reason"]
    assert d["incomplete_tool_calls"] == 1
    assert any(c["is_error"] is None for c in d["tool_calls"])


def test_truncated_last_line_is_tolerated(tmp_path):
    text = TRACE_OK.read_text().rstrip("\n")
    lines = text.split("\n")
    lines[-1] = lines[-1][: len(lines[-1]) // 2]
    f = tmp_path / "trunc.jsonl"
    f.write_text("\n".join(lines) + "\n")
    d = _parse(f)
    assert d["dropped_lines"] == 1
    assert d["status"] in ("ok", "error")  # parses; the recorded last line is agent_settled, so still ok
    assert d["turns"] == 4


def test_interleaved_tool_ids_pair_by_id(tmp_path):
    ev = [
        {"type": "session", "version": 3, "id": "s", "timestamp": "t", "cwd": "/x"},
        {"type": "turn_start"},
        {"type": "tool_execution_start", "toolCallId": "A", "toolName": "read", "args": {"path": "a.txt"}},
        {"type": "tool_execution_start", "toolCallId": "B", "toolName": "bash", "args": {"command": "ls"}},
        {"type": "tool_execution_end", "toolCallId": "B", "toolName": "bash", "result": {"content": [{"type": "text", "text": "ok"}]}, "isError": False},
        {"type": "tool_execution_end", "toolCallId": "A", "toolName": "read", "result": {"content": [{"type": "text", "text": "piGent policy: refused"}]}, "isError": True},
        {"type": "message_end", "message": {"role": "assistant", "provider": "local", "model": "m", "stopReason": "stop", "content": [{"type": "text", "text": "done"}], "usage": {"input": 1, "output": 2, "reasoning": 0, "totalTokens": 3}}},
        {"type": "turn_end"},
    ]
    d = _parse(_write(tmp_path, ev), "--expect-provider", "local")
    assert [c["id"] for c in d["tool_calls"]] == ["A", "B"]
    assert d["tool_calls"][0]["is_error"] is True and d["tool_calls"][0]["blocked"] is True
    assert d["tool_calls"][1]["is_error"] is False and d["tool_calls"][1]["blocked"] is False
    assert d["status"] == "ok" and d["usage"]["total"] == 3


def test_no_assistant_message_is_error(tmp_path):
    ev = [{"type": "session", "version": 3, "id": "s", "timestamp": "t", "cwd": "/x"}, {"type": "agent_start"}]
    d = _parse(_write(tmp_path, ev))
    assert d["status"] == "error" and "no assistant message" in d["status_reason"]


def test_interrupted_assistant_message_is_error(tmp_path):
    ev = _events()
    ev.append({"type": "turn_start"})
    ev.append({"type": "message_start", "message": {"role": "assistant", "content": []}})
    d = _parse(_write(tmp_path, ev), "--exit-code", "0")
    assert d["status"] == "error" and "interrupted" in d["status_reason"] and d["interrupted_assistant"] is True


def test_signal_without_hint_is_error(tmp_path):
    d = _parse(_write(tmp_path, _events()), "--signal", "SIGKILL")
    assert d["status"] == "error" and "SIGKILL" in d["status_reason"] and d["signal"] == "SIGKILL"

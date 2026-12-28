"""piGent guard extension: exact tool calls through the real handler, no model."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from pigent_helpers import HARNESS, GUARD_TS, RUNTIME, make_root, node

pytestmark = pytest.mark.unit


def _run(calls, root, tmp_path, mode="investigate", terminate_after=None):
    f = tmp_path / "calls.jsonl"
    f.write_text("\n".join(json.dumps(c) for c in calls) + "\n")
    log = tmp_path / "policy.jsonl"
    term = tmp_path / "terminate"
    args = [HARNESS, "--mode", mode, "--root", root, "--log", log, "--terminate-file", term, "--calls", f]
    if terminate_after:
        args += ["--terminate-after", terminate_after]
    r = node(args, check=True)
    out = [json.loads(l) for l in r.stdout.splitlines() if l.strip()]
    logs = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
    return out, logs, term


def test_shim_reexports_the_implementation():
    text = GUARD_TS.read_text()
    assert "pigent-guard-impl.mjs" in text and "export { default }" in text
    assert (RUNTIME / "scripts" / "pigent-guard-impl.mjs").exists()


def test_block_allow_and_log(tmp_path):
    root = make_root(tmp_path)
    out, logs, term = _run([
        {"toolName": "write", "toolCallId": "c1", "input": {"path": "x.txt", "content": "hi"}},
        {"toolName": "read", "toolCallId": "c2", "input": {"path": "hello.txt"}},
        {"toolName": "bash", "toolCallId": "c3", "input": {"command": "ls -la"}},
    ], root, tmp_path)
    assert out[0]["allow"] is False and out[0]["block"] is True and "piGent policy" in out[0]["reason"]
    assert out[0]["terminate"] is False
    assert out[1] == {"allow": True} and out[2] == {"allow": True}
    assert [l["allow"] for l in logs] == [False, True, True]
    assert logs[0]["tool"] == "write" and logs[0]["tool_call_id"] == "c1" and logs[0]["gist"] == "x.txt"
    assert not term.exists()


def test_fifth_identical_refusal_terminates_and_writes_marker(tmp_path):
    root = make_root(tmp_path)
    call = {"toolName": "write", "toolCallId": "c", "input": {"path": "x.txt", "content": "hi"}}
    out, logs, term = _run([call] * 5, root, tmp_path)
    assert [o.get("terminate") for o in out] == [False, False, False, False, True]
    assert "keeps repeating" in out[4]["reason"]
    assert term.exists()
    info = json.loads(term.read_text())
    assert info["tool"] == "write" and info["count"] == 5
    assert logs[4]["repeat"] == 5 and logs[4].get("terminate") is True


def test_mixed_batch_still_writes_marker(tmp_path):
    root = make_root(tmp_path)
    blocked = {"toolName": "write", "toolCallId": "b", "input": {"path": "x.txt", "content": "hi"}}
    allowed = {"toolName": "read", "toolCallId": "a", "input": {"path": "hello.txt"}}
    out, _, term = _run([blocked, allowed, blocked, allowed, blocked], root, tmp_path, terminate_after=3)
    assert out[-1]["terminate"] is True and term.exists()
    assert out[1] == {"allow": True}


def test_different_inputs_count_separately(tmp_path):
    root = make_root(tmp_path)
    calls = [{"toolName": "write", "toolCallId": f"c{i}", "input": {"path": f"x{i}.txt", "content": "hi"}} for i in range(6)]
    out, _, term = _run(calls, root, tmp_path)
    assert all(o.get("terminate") is False for o in out)
    assert not term.exists()


PATCH = """commit 1111111111111111111111111111111111111111
Author: A <a@example.test>

    change two files

diff --git a/.env b/.env
index 1111111..2222222 100644
--- a/.env
+++ b/.env
@@ -1,2 +1,2 @@
 USER=me
-KEY=old-synthetic
+KEY=new-synthetic
diff --git a/hello.txt b/hello.txt
index 3333333..4444444 100644
--- a/hello.txt
+++ b/hello.txt
@@ -1 +1 @@
-first
+second

commit 2222222222222222222222222222222222222222
Author: A <a@example.test>

    add notes

diff --git a/docs/confidential.md b/docs/confidential.md
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/docs/confidential.md
@@ -0,0 +1 @@
+private-synthetic
"""


@pytest.mark.parametrize("mode", ["investigate", "implement", "full"])
def test_git_patches_leave_out_unreadable_files(tmp_path, mode):
    root = make_root(tmp_path)
    graph = "* commit 1\n| diff --git a/.env b/.env\n| @@ -0,0 +1 @@\n| +KEY=graph-synthetic\n| \n* commit 2\n"
    out, _, _ = _run([
        {"toolName": "bash", "toolCallId": "b1", "input": {"command": "git log -p"}, "output": PATCH},
        {"toolName": "bash", "toolCallId": "b2", "input": {"command": "git log -p --graph"}, "output": graph},
        {"toolName": "bash", "toolCallId": "b3", "input": {"command": "ls -la"}, "output": ".env\nhello.txt\n"},
    ], root, tmp_path, mode=mode)
    text = out[0]["output"]
    assert "synthetic" not in text and "+second" in text and "commit 2222222" in text and "were removed" in text
    assert "synthetic" not in out[1]["output"] and "* commit 2" in out[1]["output"]
    assert out[2]["output"] == ".env\nhello.txt\n"


@pytest.mark.parametrize("mode", ["read", "investigate", "implement", "full"])
def test_grep_results_leave_out_unreadable_files(tmp_path, mode):
    root = make_root(tmp_path)
    found = ("hello.txt:1: KEY here, see .env:3: for details\n.env:1: KEY=one-synthetic\n.env-2- NEXT=two-synthetic\n"
             "docs/confidential.md:7: KEY three-synthetic\nhello.txt-2- after")
    out, _, _ = _run([
        {"toolName": "grep", "toolCallId": "g1", "input": {"pattern": "KEY"}, "output": found},
        {"toolName": "grep", "toolCallId": "g2", "input": {"pattern": "KEY", "path": ".claude"}, "output": "auth.json:1: KEY four-synthetic"},
        {"toolName": "grep", "toolCallId": "g3", "input": {"pattern": "KEY"}, "output": "hello.txt:1: KEY"},
    ], root, tmp_path, mode=mode)
    assert "synthetic" not in out[0]["output"] and out[0]["output"].startswith("hello.txt:1: KEY here") and "hello.txt-2- after" in out[0]["output"]
    assert "3 line(s)" in out[0]["output"]
    assert "synthetic" not in out[1]["output"]
    assert out[2]["output"] == "hello.txt:1: KEY"


def test_a_result_that_cannot_be_checked_is_withheld(tmp_path):
    impl = RUNTIME / "scripts" / "pigent-guard-impl.mjs"
    code = (f"const {{ createGuard }} = await import({json.dumps(impl.as_uri())});\n"
            "const part = { type: 'text', get text() { throw new Error('broken'); } };\n"
            f"console.log(JSON.stringify(createGuard({{ PIGENT_ROOT: {json.dumps(str(tmp_path))} }}).onToolResult({{ toolName: 'grep', input: {{}}, content: [part] }})));")
    r = json.loads(node(["--input-type=module", "-e", code], check=True).stdout)
    assert r["isError"] is True and "withheld" in r["content"][0]["text"]

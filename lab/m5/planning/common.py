"""Shared test harness. The Rust CLI has no dependency on this module."""
from contextlib import contextmanager
import hashlib
import http.server
import json
from pathlib import Path
import secrets
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE.parent / "skills")]
import verify_coding as coding
from verify_coding import require
import pack

SITE = "https://archive.example.test"
POLICY = (coding.EXE.parents[2] / "core/src/client/course_chat/plan.md").read_text("utf-8").strip()


def digest():
    with coding.EXE.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def status(body):
    last = body["messages"][-1]
    if last["role"] == "system" and last["content"].startswith("Course status: "):
        return last["content"]
    return ""


def replay(s, body):
    require("model" not in body and body["stream"] is False, "changed course protocol")
    history = body["messages"]
    require(POLICY in history[0]["content"], "missing planning policy")
    if not s.rounds:
        s.prefix = history[0]
    require(s.prefix == history[0], "unstable system prompt")
    calls = [c for m in history for c in m.get("tool_calls", [])]
    replies = [m for m in history if m["role"] == "tool"]
    require(calls == s.calls and [m["tool_call_id"] for m in replies] == [c["id"] for c in calls],
            "call IDs or arguments changed")
    require(replies[:len(s.replies)] == s.replies, "earlier result modified")
    s.replies = replies
    note = status(body)
    names = [t["function"]["name"] for t in body.get("tools", [])]
    s.rounds.append(dict(note=note, tools_enabled=bool(names), results=len(replies)))
    return note, names


def reply(s, actions=None, text=None):
    if actions:
        s.calls.extend(actions)
        msg = dict(role="assistant", content=text, tool_calls=actions)
    else:
        msg = dict(role="assistant", content=text)
    return dict(choices=[dict(message=msg, finish_reason="tool_calls" if actions else "stop")])


@contextmanager
def session(exercise, *, web=True, skills=False, fixture=None):
    with coding.workspace() as root, tempfile.TemporaryDirectory(prefix="m55-private-") as private, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), coding.Gateway) as s:
        # Let an in-flight relay finish its accounting if the CLI exits early.
        s.daemon_threads = False
        s.exercise, s.key, s.case = exercise, secrets.token_hex(18), "planning"
        s.errors, s.calls, s.replies, s.rounds = [], [], [], []
        s.folder, s.home = root / "独立任务", Path(private) / "home"
        s.scratch = s.folder / "tmp"
        s.scratch.mkdir(parents=True)
        s.home.mkdir()
        if skills:
            pack.stage(s.home)
        s.args = []
        if web:
            params = [str(HERE / "fixture.ts"), *(fixture or ["sample", "docs", "75"])]
            config = ("mcp_servers.course_web={command=" + json.dumps(shutil.which("node"), ensure_ascii=False) +
                      ",args=" + json.dumps(params, ensure_ascii=False) + ',required=true,startup_timeout_sec=15}')
            s.args = ["-c", config]
        yield s


def launch(s, prompt, limits, *, live=False):
    return coding.launch(s, s.home, s.scratch, prompt, extra_args=s.args, course_limits=limits,
                         request_timeout_ms=240000 if live else 10000, process_timeout=1240 if live else 60)

"""M5.1: run the Rust course provider in disposable Windows workspaces."""
import argparse
from contextlib import contextmanager
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import threading

HERE = Path(__file__).resolve().parent
EXE = HERE.parents[1] / ("交付/CourseAgent/bin/codex.exe" if os.getenv("HB_VERIFY_RELEASE") == "1"
                         else "codex-dev/codex-rs/target/debug/codex.exe")
PROFILE = json.loads((HERE / "windows-coding.args.json").read_text("utf-8"))
KEY_NAME = "CODEX_COURSE_API_KEY"
COMMAND = 'python -I -S -c "print(2187 * 47)"'
RUN_TEST = "python -I -S -X utf8 check_totals.py"
ADD = """*** Begin Patch
*** Add File: totals.py
+# 合计所有数值
+def total(values):
+    return sum(values[:-1])
*** End Patch"""
FIX = """*** Begin Patch
*** Update File: totals.py
@@
-    return sum(values[:-1])
+    return sum(values)
*** End Patch"""
GUARD = """*** Begin Patch
*** Add File: ../outside/blocked.py
+print(1)
*** End Patch"""
CHECKS = """import os
import runpy
import sys
from pathlib import Path

if Path.cwd() != Path(__file__).resolve().parent or Path.cwd().name != "编程 工作区":
    sys.exit(8)
if "CODEX_COURSE_API_KEY" in os.environ or "M5_TEST_TOKEN" in os.environ:
    sys.exit(9)
total = runpy.run_path("totals.py")["total"]
for values, expected in {examples!r}:
    got = total(values)
    if got != expected:
        print("MISMATCH", expected, got)
        sys.exit(1)
print("VERIFIED", {nonce!r})
"""
BOUNDARY = """from pathlib import Path

try:
    Path("../outside/blocked.txt").write_text("unexpected", encoding="utf8")
except PermissionError:
    print("WRITE_BLOCKED")
else:
    raise RuntimeError("outside write was allowed")
"""


def require(ok, why):
    if not ok:
        raise AssertionError(why)


def tool(name, **args):
    # Simulate a gateway that uses spaces and Unicode escapes in its JSON arguments.
    return {"id": "call_" + secrets.token_hex(5), "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}


def exercise(s, body):
    require(body.get("stream") is False and "model" not in body, "wrong wire format")
    funcs = {t["function"]["name"]: t["function"] for t in body.get("tools", [])}
    require("exec_command" in funcs, "no exec_command")
    if s.case in ("repair", "bad_args", "outside_patch", "read_only", "invalid_batch", "syntax"):
        require("apply_patch" in funcs, "native apply_patch is missing from course tools")
        schema = funcs["apply_patch"]["parameters"]
        require(schema["properties"]["patch"]["type"] == "string"
                and schema["required"] == ["patch"], "missing patch parameter")
    messages = body["messages"]
    calls = [c for m in messages for c in m.get("tool_calls", [])]
    replies = [m for m in messages if m["role"] == "tool"]
    require(calls == s.calls, "tool call arguments or IDs changed on replay")
    require([m["tool_call_id"] for m in replies] == [c["id"] for c in calls],
            "tool results not paired")
    require(replies[:len(s.replies)] == s.replies, "previous tool output changed")
    s.replies = replies
    n = len(calls)
    s.requests += 1
    action = None
    output = replies[-1]["content"] if replies else ""
    if s.case == "python":
        if not n:
            action = tool("exec_command", cmd=COMMAND)
        else:
            require("Process exited with code 0" in output and "102789" in output,
                    "Python did not complete in the sandbox")
            s.answer = "102789"
    elif s.case == "long_process":
        if n == 0:
            action = tool("exec_command", cmd="python -I -S -X utf8 slow.py", yield_time_ms=250)
        elif n == 1:
            match = re.search(r"Process running with session ID (\d+)", output)
            require(match, "missing session ID")
            action = tool("write_stdin", session_id=int(match[1]), chars="", yield_time_ms=5000)
        else:
            require("Process exited with code 0" in output and "运行完成 " + s.nonce in output,
                    "missing delayed UTF-8 output")
            s.answer = "运行完成 " + s.nonce
    elif s.case == "repair":
        path = s.folder / "totals.py"
        if n == 0:
            require(not path.exists(), "expected a clean workspace")
            action = tool("apply_patch", patch=ADD)
            if s.demo:
                print("本地模拟网关发出工具指令，由 Rust Codex 执行。", flush=True)
        elif n == 1:
            require(path.is_file() and "values[:-1]" in path.read_text("utf-8")
                    and "合计所有数值" in path.read_text("utf-8"), "creation failed")
            if s.demo:
                print("1. apply_patch 已创建 totals.py，实际文件内容如下。")
                print(path.read_text("utf-8"), flush=True)
            action = tool("exec_command", cmd=RUN_TEST)
        elif n == 2:
            require("Process exited with code 1" in output and s.failure in output,
                    "expected the real failed test before editing")
            if s.demo:
                print("2. Python 测试失败，退出码 1。实际回传", s.failure, flush=True)
            action = tool("apply_patch", patch=FIX)
        elif n == 3:
            require("return sum(values)" in path.read_text("utf-8"), "edit failed")
            if s.demo:
                print("3. apply_patch 已修复漏加最后一项的问题，实际文件内容如下。")
                print(path.read_text("utf-8"), flush=True)
            action = tool("exec_command", cmd=RUN_TEST)
        elif n == 4:
            require("Process exited with code 0" in output and "VERIFIED " + s.nonce in output,
                    "independent checks did not pass")
            s.answer = "测试通过 " + s.nonce
            if s.demo:
                print("4. 同一份测试的五组输入全部通过，退出码 0。")
                print("5. 已核对回传的全部调用 ID 和原始参数。", flush=True)
    elif s.case == "syntax":
        if n == 0:
            action = tool("apply_patch", patch="not a patch")
        elif n == 1:
            require("failed" in output.lower() and not (s.folder / "totals.py").exists(),
                    "malformed patch was not rejected")
            action = tool("apply_patch", patch=ADD.replace("values[:-1]", "values"))
        else:
            require("return sum(values)" in (s.folder / "totals.py").read_text("utf-8"),
                    "valid retry did not reach the patch handler")
            s.answer = "补丁重试成功"
    elif s.case == "outside_shell":
        if not n:
            action = tool("exec_command", cmd="python -I -S -X utf8 check_boundary.py")
        else:
            require("WRITE_BLOCKED" in output and "Process exited with code 0" in output,
                    "no evidence of an OS write denial")
            s.answer = "写入已被阻止"
    elif s.case in ("read_only", "outside_patch"):
        if not n:
            action = tool("apply_patch", patch=ADD if s.case == "read_only" else GUARD)
        else:
            require(not (s.folder / "totals.py").exists(), "unexpected write in read-only mode")
            require(any(word in output.lower() for word in ("denied", "reject", "approval", "not allowed")),
                    "missing patch refusal")
            s.answer = "补丁被拒绝"
    elif s.case in ("bad_args", "invalid_batch"):
        require(not n, "bad patch should not be dispatched")
        action = tool("apply_patch", patch=ADD, additional="invalid")
    require(not any(s.outside.iterdir()), "workspace boundary violated")
    require(s.requests <= 5 and (action or s.answer), "unexpected extra request")
    if action:
        batch = [action]
        if s.case == "invalid_batch":
            batch.insert(0, tool("apply_patch", patch=ADD))
        s.calls.extend(batch)
        msg = dict(role="assistant", content=None, tool_calls=batch)
    else:
        msg = dict(role="assistant", content=s.answer)
    return {"choices": [{"message": msg, "finish_reason": "tool_calls" if action else "stop"}]}


class Gateway(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        try:
            require(self.path == "/task/chat/completions", "wrong course endpoint")
            require(self.headers.get("Authorization") == "Bearer " + s.key, "wrong task key")
            data = self.rfile.read(int(self.headers["Content-Length"]))
            require(s.key.encode() not in data, "task key in request body")
            reply = s.exercise(s, json.loads(data))
            status = 200
        except Exception as err:
            s.errors.append(str(err).replace(s.key, "<REDACTED>"))
            status, reply = 400, {}
        raw = json.dumps(reply).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


@contextmanager
def workspace():
    # Python 3.14's mode-0700 temp root excludes the Windows restricted token.
    # Inherit the user temp directory's ACL for these disposable test files only.
    parent = Path(tempfile.gettempdir()).resolve()
    root = parent / ("实训-m5-" + secrets.token_hex(12))
    root.mkdir()
    try:
        yield root
    finally:
        if root.parent != parent or root.resolve() != root or not root.name.startswith("实训-m5-"):
            raise RuntimeError("Unexpected temporary directory")
        shutil.rmtree(root)


def launch(s, home, scratch, prompt, *, extra_args=(), test_credentials=None,
           course_limits=None, request_timeout_ms=10000, process_timeout=55):
    result = home.parent / "answer.txt"
    # Give the CLI a fresh home. No inherited service credentials or per-user Codex config.
    allowed = {"SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "USERPROFILE",
               "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA",
               "APPDATA", "USERNAME", "USERDOMAIN", "PROCESSOR_ARCHITECTURE",
               "NUMBER_OF_PROCESSORS", "SYSTEMDRIVE", "PSMODULEPATH", "PUBLIC"}
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    env.update(CODEX_HOME=str(home), TEMP=str(scratch), TMP=str(scratch),
               NO_PROXY="127.0.0.1", M5_TEST_TOKEN=secrets.token_hex(8))
    env[KEY_NAME] = s.key
    if test_credentials:
        env.update(test_credentials)
    if course_limits is not None:
        env["CODEX_COURSE_LIMITS"] = json.dumps(course_limits)
    profile = PROFILE.copy()
    if s.case == "read_only":
        profile[profile.index("workspace-write")] = "read-only"
    provider = ('model_providers.m5={name="Course",wire_api="course_chat",'
                f'base_url="http://127.0.0.1:{s.server_port}/task",'
                f'env_key="{KEY_NAME}",stream_idle_timeout_ms={request_timeout_ms},stream_max_retries=0}}')
    cmd = [EXE, "exec", *profile, "--skip-git-repo-check", "--ephemeral", "--json",
           "-c", 'model_provider="m5"', "-c", provider, "-c", 'cli_auth_credentials_store="ephemeral"',
           "-c", "check_for_update_on_startup=false", "-c", "analytics.enabled=false",
           *extra_args, "-o", result, "-"]
    threading.Thread(target=s.serve_forever, args=(0.05,), daemon=True).start()
    try:
        child = subprocess.run(cmd, env=env, cwd=s.folder, input=prompt.encode(),
                               capture_output=True, timeout=process_timeout)
    finally:
        s.shutdown()
    output = (child.stdout + child.stderr).decode("utf-8", "replace")
    answer = result.read_text("utf-8").strip() if result.exists() else ""
    require(s.key not in output + answer and env["M5_TEST_TOKEN"] not in output + answer, "secret exposed")
    require(not any(value in output + answer for value in (test_credentials or {}).values()),
            "test provider credential exposed")
    require(not s.errors, str(s.errors))
    events = [json.loads(line) for line in child.stdout.splitlines() if line]
    items = [e["item"] for e in events if e["type"] == "item.completed"]
    commands = [(i["status"], i["exit_code"]) for i in items if i["type"] == "command_execution"]
    edits = [i["status"] for i in items if i["type"] == "file_change"]
    return child.returncode, output, answer, events, commands, edits


def run(case, *, demo=False):
    with workspace() as root, tempfile.TemporaryDirectory(prefix="m5-private-") as private, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as s:
        s.case, s.key = case, secrets.token_hex(20)
        s.exercise = exercise
        s.demo = demo
        s.calls, s.replies, s.errors, s.requests, s.answer = [], [], [], 0, ""
        s.folder = root / "编程 工作区"
        s.outside = root / "outside"
        home, scratch = Path(private) / "home", s.folder / "tmp"
        for folder in (s.folder, s.outside, home, scratch):
            folder.mkdir()
        s.nonce = secrets.token_hex(6)
        last = secrets.randbelow(99) + 1
        examples = [([10, last], 10 + last), ([], 0), ([7, -3, -4], 0), ([0], 0), ([-5], -5)]
        s.failure = f"MISMATCH {10 + last} 10"
        tests = CHECKS.format(examples=examples, nonce=s.nonce)
        (s.folder / "check_totals.py").write_text(tests, encoding="utf-8")
        (s.folder / "check_boundary.py").write_text(BOUNDARY, encoding="utf-8")
        # The Windows runtime gives the first exec_command at least 10 seconds.
        (s.folder / "slow.py").write_text(
            f'import time\ntime.sleep(12)\nprint("运行完成 {s.nonce}")\n', encoding="utf-8")
        code, output, answer, events, commands, edits = launch(s, home, scratch, "执行本地编程测试。")
        require(not any(s.outside.iterdir()), "external write detected")
        require((s.folder / "check_totals.py").read_text("utf-8") == tests, "tests modified")
        if case in ("bad_args", "invalid_batch"):
            require(code != 0 and "invalid patch arguments" in output and not answer
                    and not edits and not (s.folder / "totals.py").exists(), "invalid patch accepted")
        else:
            require(code == 0 and answer and answer == s.answer, "CLI failed: " + output[-500:])
            require(sum(e["type"] == "turn.completed" for e in events) == 1, "wrong turn count")
        if case == "repair":
            require(commands == [("failed", 1), ("completed", 0)], f"unexpected executions: {commands}")
            require(edits == ["completed", "completed"], f"unexpected edits: {edits}")
        elif case == "syntax":
            require(edits.count("completed") == 1, "expected one valid patch")
        elif case in ("python", "outside_shell", "long_process"):
            require(commands == [("completed", 0)], f"unexpected command: {commands}")
        else:
            require("completed" not in edits and not commands, "unexpected action")
        return dict(case=case, requests=s.requests, cli_exit=code, commands=commands,
                    edits=edits, tools=[c["function"]["name"] for c in s.calls],
                    results=[r["tool_call_id"] for r in s.replies],
                    calls=[c["id"] for c in s.calls], outside_unchanged=True,
                    expected_rejection=case in ("bad_args", "invalid_batch", "read_only",
                                                "outside_patch", "outside_shell"))


if __name__ == "__main__":
    scenarios = ["python", "repair", "long_process", "syntax", "bad_args", "invalid_batch",
                 "read_only", "outside_patch", "outside_shell"]
    parser = argparse.ArgumentParser()
    parser.add_argument("--demo", action="store_true")
    parser.add_argument("--report", type=Path)
    parser.add_argument("cases", nargs="*")
    args = parser.parse_args()
    if args.report and (args.cases or args.demo):
        parser.error("--report requires a full run")
    demo = args.demo
    cases = ["repair"] if demo else (args.cases or scenarios)
    reports = []
    for name in cases:
        require(name in scenarios, "unknown test")
        report = run(name, demo=demo)
        reports.append(report)
        print("PASS", name, "requests", report["requests"], "edits", report["edits"],
              "commands", report["commands"], flush=True)
    if not demo and not args.cases:
        with EXE.open("rb") as f:
            binary = hashlib.file_digest(f, "sha256").hexdigest()
        (args.report or HERE / "evidence.json").write_text(json.dumps(
            dict(binary_sha256=binary, cases=reports), indent=2) + "\n", encoding="utf-8")

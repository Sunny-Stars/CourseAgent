"""Run the real Rust CLI against a loopback-only course gateway. No real credentials."""
import argparse
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
RS = HERE.parents[1] / "codex-dev" / "codex-rs"
EXE = RS / "target/debug/codex.exe"
PNG = RS / "skills/src/assets/samples/openai-docs/assets/openai.png"
PROMPT = '请读取 "样本"。\n第二行保留链接 https://example.invalid/a?q=2&x=3'
ANSWER = "已收到，测试完成。"
KEY_NAME = "CODEX_COURSE_API_KEY"
KEY = secrets.token_hex(24)
CALLS = [("missing_1", "missing.png"), ("valid_2", "sample.png")]
COMMAND = 'python -I -S -c "print(2187 * 47)"'


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def call(folder, index):
    cid, name = CALLS[index]
    args = json.dumps({"path": str(folder / name)}, ensure_ascii=False)
    return dict(id=cid, type="function", function=dict(name="view_image", arguments=args))


def python_call():
    return dict(id="calc_1", type="function", function=dict(
        name="exec_command", arguments=json.dumps({"cmd": COMMAND})))


def inspect_request(server, data):
    case = server.case
    index = len(server.records)
    check(set(data) == {"stream", "messages", "tools"} and data["stream"] is False, "bad request keys")
    tools = data["tools"]
    names = [t["function"]["name"] for t in tools]
    check({"view_image", "exec_command", "write_stdin"} <= set(names), "missing direct tools")
    check(all(t["type"] == "function" and t["function"]["parameters"]["type"] == "object"
              for t in tools), "bad function schema")
    messages = data["messages"]
    check(messages[0]["role"] == "system" and messages[0]["content"], "missing instructions")
    for i, m in enumerate(messages):
        check("reasoning_content" not in m, "unexpected reasoning replay")
        if m.get("tool_calls"):
            group = m["tool_calls"]
            check(m["role"] == "assistant" and [r.get("tool_call_id")
                  for r in messages[i+1:i+1+len(group)]] == [c["id"] for c in group],
                  "tool results not adjacent to the assistant call")
            if case == "mixed":
                check(m["content"] == "正在检查路径。", "lost assistant text")
    users = [m["content"] for m in messages if m["role"] == "user"]
    parts = [p for c in users for p in (c if isinstance(c, list) else [{"type": "text", "text": c}])]
    check(any(server.prompt in p.get("text", "") for p in parts), "lost prompt")
    calls = [c for m in messages if m["role"] == "assistant" for c in m.get("tool_calls", [])]
    results = [m for m in messages if m["role"] == "tool"]
    ids = [m["tool_call_id"] for m in results]
    images = [base64.b64decode(p["image_url"]["url"].split(",", 1)[1], validate=True)
              for p in parts if p["type"] == "image_url"]
    count = 2 if case == "batch" and index else index
    expected = ([python_call()][:index] if case == "python"
                else [call(server.folder, i) for i in range(count)])
    check(calls == expected, "assistant history mismatch")
    check(ids == [c["id"] for c in calls], "tool result ID mismatch")
    check(all(isinstance(m["content"], str) and m["content"] for m in results), "empty tool output")
    if results and case == "python":
        output = results[0]["content"]
        if "approval request failed" in output:
            server.command_status = "denied"
            server.answer = "命令未获批准，无法验证运行结果。"
        else:
            check(str(2187 * 47) in output, "unverified Python result")
            server.command_status = "completed"
            server.answer = str(2187 * 47)
    elif results:
        check("missing.png" in results[0]["content"] and "unable to locate image" in results[0]["content"],
              "missing file error was not returned")
    if count == 2:
        check("valid_2" in results[1]["content"], "missing image attribution")
    check(images == ([PNG.read_bytes()] if case == "attachment" or count == 2 else []), "image mismatch")
    server.records.append(dict(request=index+1, tools=names, roles=[m["role"] for m in messages],
                               call_ids=[c["id"] for c in calls], result_ids=ids,
                               missing_file_reported=bool(results) and case != "python",
                               image_sizes=list(map(len, images))))
    if server.demo:
        print(f"第 {index + 1} 次请求  POST /course/v1/chat/completions", flush=True)
        if index == 0:
            print("  已核对中文、换行和引号。已声明工具", ", ".join(names), flush=True)
        else:
            print("  工具结果按原 ID 回传", ", ".join(ids), flush=True)
            if images:
                print(f"  图像与样本逐字节一致，共 {len(images[0])} 字节。", flush=True)
            else:
                print("  已核实工具报告 missing.png 不存在。", flush=True)
    calls = []
    if case == "tool_loop" and index < 2:
        calls = [call(server.folder, index)]
    elif case == "mixed" and not index:
        calls = [call(server.folder, 0)]
    elif case == "python" and not index:
        calls = [python_call()]
    elif case == "batch" and not index:
        calls = [call(server.folder, i) for i in range(2)]
    elif case in ("duplicate", "unknown", "bad_args", "no_id", "reused"):
        c = call(server.folder, 0)
        calls = [c]
        if case == "duplicate":
            calls.append(c)
        if case == "unknown":
            c["function"]["name"] = "unregistered_tool"
        if case == "bad_args":
            c["function"]["arguments"] = "{"
        if case == "no_id":
            del c["id"]
    message = dict(role="assistant", content=None if calls else server.answer)
    if calls:
        message["tool_calls"] = calls
    if server.demo:
        if calls:
            print("  模拟网关要求 Codex 执行 view_image", CALLS[index][1], flush=True)
        else:
            print("  模拟网关返回固定答案，结束本轮。", flush=True)
    if case == "mixed" and not index:
        message["content"] = "正在检查路径。"
        message["reasoning_content"] = "test-only-private-marker"
    finish = "tool_calls" if calls else ("length" if case == "truncated" else "stop")
    return dict(id=f"sample-{index}", choices=[] if case == "empty" else
                [dict(index=0, message=message, finish_reason=finish)],
                usage=dict(prompt_tokens=35, completion_tokens=7, total_tokens=42))


def local_tls(folder):
    """One disposable CA and leaf for the fake HTTPS destination, never installed globally."""
    (folder / "test.cnf").write_text("[req]\ndistinguished_name=dn\n[dn]\n", encoding="ascii")

    def openssl(*args):
        subprocess.run(["openssl", *args], cwd=folder, check=True, capture_output=True, timeout=10,
                       env=dict(os.environ, OPENSSL_CONF="test.cnf"))

    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=M4 fixture", "-addext", "basicConstraints=critical,CA:TRUE",
            "-keyout", "ca.key", "-out", "ca.pem")
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=course.invalid",
            "-addext", "subjectAltName=DNS:course.invalid", "-keyout", "leaf.key", "-out", "leaf.csr")
    openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-copy_extensions", "copy", "-days", "1", "-out", "leaf.pem")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(folder / "leaf.pem", folder / "leaf.key")
    return context


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.errors.append("unexpected GET")
        self.send_error(405)

    def do_CONNECT(self):
        # Terminate the test connection here. No forwarding or external sockets.
        self.close_connection = True
        if self.path != "course.invalid:443" or "Authorization" in self.headers:
            self.server.errors.append("unexpected CONNECT to " + self.path.split(":")[0])
            self.send_error(403)
            return
        self.server.tunnels += 1
        self.send_response_only(200)
        self.end_headers()
        try:
            with self.server.tls.wrap_socket(self.connection, server_side=True) as secured:
                Handler(secured, self.client_address, self.server)
        except (ssl.SSLError, ConnectionResetError):
            if self.server.case != "untrusted":
                self.server.errors.append("TLS handshake failed")

    def do_POST(self):
        s = self.server
        try:
            check(self.path == "/course/v1/chat/completions", "unexpected POST route")
            check(self.headers.get("Authorization") == "Bearer " + KEY, "incorrect bearer")
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            check(KEY.encode() not in raw, "credential in body")
            payload = inspect_request(s, json.loads(raw))
            data = json.dumps(payload, ensure_ascii=False).encode()
            status = 200
            if s.case == "unauthorized":
                status, data = 401, KEY.encode()
            if s.case == "redirect":
                status = 307
            if s.case == "malformed":
                data = b"{not_json"
            if s.case == "timeout":
                time.sleep(1.5)
        except Exception as exc:
            s.errors.append(str(exc))
            status, data = 400, b"{}"
        try:
            self.send_response(status)
            if status == 307:
                self.send_header("Location", "/must-not-follow")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


ERRORS = {"unauthorized": "HTTP 401", "redirect": "HTTP 307", "malformed": "malformed completion",
          "empty": "expected one choice", "duplicate": "repeated tool call ID", "unknown": "undeclared tool",
          "bad_args": "JSON object", "no_id": "malformed completion", "reused": "repeated tool call ID",
          "timeout": "request timed out", "truncated": "incomplete", "no_key": KEY_NAME,
          "bad_url": "base_url", "bad_env": KEY_NAME, "untrusted": "connection failed"}


def terminal(server, settings, env):
    """Check a real interactive TUI in a separate Windows pseudoconsole."""
    from winpty import PtyProcess
    server.prompt = "交互输入 M4-ping"
    server.answer = "M4-pong"
    args = [str(EXE), "--no-alt-screen", "--sandbox", "read-only", *settings,
            "-c", 'history.persistence="none"', server.prompt]
    proc = PtyProcess.spawn(args, cwd=str(server.folder), env=dict(env, TERM="xterm-256color"),
                            dimensions=(42, 120))
    chunks = []

    def read():
        try:
            while proc.isalive():
                chunks.append(proc.read(4096))
        except (EOFError, OSError, RuntimeError):
            pass

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        for _ in range(60):
            if server.answer in "".join(chunks) or not proc.isalive():
                break
            time.sleep(0.25)
        screen = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", "".join(chunks))
        check(KEY not in screen, "credential in TUI")
        check(not server.errors, str(server.errors))
        check("M4-ping" in screen and server.answer in screen and len(server.records) == 1,
              "TUI did not complete: " + screen[-480:])
        return dict(case="terminal", rounds=server.records, answer_verified=True,
                    exit_code=None, command_status=None)
    finally:
        proc.close(force=True)
        reader.join(timeout=3)
        time.sleep(2)


def run(case, *, demo=False):
    with tempfile.TemporaryDirectory(prefix="实训-m4-") as tmp, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.case, server.folder = case, Path(tmp)
        server.demo = demo
        server.records, server.errors, server.prompt = [], [], PROMPT
        server.answer, server.command_status = ANSWER, None
        if case == "python":
            server.prompt = "请用 Python 计算 2187 乘以 47。"
        shutil.copyfile(PNG, server.folder / "sample.png")
        result = server.folder / "answer.txt"
        url = f"http://127.0.0.1:{server.server_port}/course/v1/"
        server.tunnels = 0
        if case in ("tls_proxy", "untrusted"):
            url = "https://course.invalid/course/v1/"
            server.tls = local_tls(server.folder)
        if case == "bad_url":
            url += "?unsafe=1"
        timeout = 300 if case == "timeout" else 8000
        var = "DEEPSEEK_API_KEY" if case == "bad_env" else KEY_NAME
        config = ['model_provider="m4"', 'cli_auth_credentials_store="ephemeral"',
                  'analytics.enabled=false', 'check_for_update_on_startup=false',
                  'model_providers.m4={name="Course",wire_api="course_chat",'
                  f'base_url="{url}",env_key="{var}",stream_idle_timeout_ms={timeout},'
                  'request_max_retries=0,stream_max_retries=0}']
        settings = [item for opt in config for item in ("-c", opt)]
        cmd = [EXE, "exec", "--ignore-user-config", "--ignore-rules", "--json", "--ephemeral",
               "--skip-git-repo-check", "--sandbox", "read-only", "-o", result, *settings]
        if case == "attachment":
            cmd.extend(["--image", "sample.png"])
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(
            ("CODEX_", "OPENAI_", "DEEPSEEK_", "TAVILY_", "FIRECRAWL_"))}
        env["CODEX_HOME"] = str(server.folder / "home")
        Path(env["CODEX_HOME"]).mkdir()
        env["NO_PROXY"] = "127.0.0.1,localhost"
        if case in ("tls_proxy", "untrusted"):
            env["HTTPS_PROXY"] = f"http://127.0.0.1:{server.server_port}"
            env.pop("SSL_CERT_FILE", None)
            if case == "tls_proxy":
                env["CODEX_CA_CERTIFICATE"] = str(server.folder / "ca.pem")
        if case != "no_key":
            env[KEY_NAME] = KEY
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        try:
            if case == "terminal":
                return terminal(server, settings, env)
            child = subprocess.run([*cmd, "-"], cwd=tmp, input=server.prompt.encode(),
                                   env=env, capture_output=True, timeout=45)
        finally:
            server.shutdown()
        output = (child.stderr + child.stdout).decode("utf-8", errors="replace")
        answer = result.read_text(encoding="utf-8").strip() if result.exists() else ""
        check(KEY not in output and KEY not in answer, "credential appeared in CLI output")
        check(not server.errors, str(server.errors))
        check(server.tunnels == int(case in ("tls_proxy", "untrusted")), "unexpected proxy use")
        if case in ERRORS:
            check(child.returncode != 0 and not answer and ERRORS[case] in output,
                  f"expected failure {case}: " + output[-1000:])
        else:
            check(child.returncode == 0 and answer == server.answer, "failed exec: " + output[-1400:])
        events = [json.loads(line) for line in child.stdout.splitlines() if line]
        kinds = [e["type"] for e in events]
        check(kinds.count("turn.completed") == int(case not in ERRORS), "wrong number of completed turns")
        expected = {"tool_loop": 3, "batch": 2, "no_key": 0, "bad_env": 0, "bad_url": 0,
                    "reused": 2, "python": 2, "untrusted": 0, "mixed": 2}
        check(len(server.records) == expected.get(case, 1), "unexpected request count")
        tool_events = [e["item"]["tool"] for e in events if e.get("item", {}).get("type") == "tool_call"
                       and e["type"] == "item.completed"]
        if case in ("tool_loop", "batch"):
            check(tool_events == ["view_image", "view_image"], "missing tool events")
        elif case in ("mixed", "reused"):
            check(tool_events == ["view_image"], "expected a single tool invocation")
        else:
            check(not tool_events, "unexpected tool execution")
        if demo:
            print("已核对两次真实的 view_image 完成事件。答案文件内容为", answer, flush=True)
        check("test-only-private-marker" not in output and "test-only-private-marker" not in answer,
              "private response field exposed")
        if case == "python":
            commands = [e["item"] for e in events if e.get("item", {}).get("type") == "command_execution"
                        and e["type"] == "item.completed"]
            check(len(commands) == 1, "missing command execution event")
            status = ("failed", None) if server.command_status == "denied" else ("completed", 0)
            check((commands[0]["status"], commands[0]["exit_code"]) == status, "wrong command status")
        return dict(case=case, exit_code=child.returncode, rounds=server.records, tool_events=tool_events,
                    command_status=server.command_status, expected_error=ERRORS.get(case), tunnels=server.tunnels,
                    answer_verified=answer == server.answer)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true")
    parser.add_argument("--report", type=Path, help="Evidence file for a full run")
    parser.add_argument("cases", nargs="*")
    args = parser.parse_args()
    if args.report and (args.demo or args.cases):
        parser.error("--report requires a full run")
    demo = args.demo
    all_cases = ["text", "attachment", "tool_loop", "batch", "mixed", "python", "tls_proxy",
                 *ERRORS, "terminal"]
    cases = ["tool_loop"] if demo else (args.cases or all_cases)
    reports = []
    for case in cases:
        check(case in all_cases, f"Unknown case: {case}")
        report = run(case, demo=demo)
        print("PASS", case, "requests", len(report["rounds"]), "exit", report["exit_code"],
              report["command_status"] or "", flush=True)
        reports.append(report)
    if not demo and not args.cases:
        # Replay the M3 tests using this same executable. Preserve the original M3 evidence.
        sys.path.insert(0, str(HERE.parent / "m3"))
        import trace_turn
        trace_turn.EXE = EXE
        regressions = []
        for name in ["default", "attachment", "tool_loop", "python", "chat"]:
            report = trace_turn.run(name, extra_config=("features.plugins=false", "features.apps=false"))
            print("PASS M3", name, "exit", report["exit_code"], flush=True)
            regressions.append(dict(case=name, exit_code=report["exit_code"], requests=len(report["rounds"])))
        with EXE.open("rb") as binary:
            binary_hash = hashlib.file_digest(binary, "sha256").hexdigest()
        evidence = dict(binary_sha256=binary_hash, fixture_sha256=hashlib.sha256(PNG.read_bytes()).hexdigest(),
                        cases=reports, responses_regression=regressions)
        (args.report or HERE / "evidence.json").write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")

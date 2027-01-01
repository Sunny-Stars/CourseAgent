"""Offline Windows integration tests for both watchdogs and the final model round."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from build import APP


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(req)
        if self.server.stall:
            self.server.stop.wait(30)
            return
        msg = {"role": "assistant", "content": None}
        if len(self.server.requests) == 1:
            msg["tool_calls"] = [{"id": "local-test", "type": "function", "function": {
                "name": "exec_command", "arguments": json.dumps({"cmd": 'python -I -S -c "print(7+9)"'})}}]
        else:
            msg["content"] = "16"
        data = json.dumps({"choices": [{"message": msg, "finish_reason":
                          "tool_calls" if msg["content"] is None else "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)


def exercise(stall):
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server:
        env = {k: v for k, v in os.environ.items() if not k.upper().endswith(("_PROXY", "_API_KEY"))}
        seconds = 24 if stall else 45
        env.update(TEMP=tmp, TMP=tmp, NO_PROXY="127.0.0.1,localhost", HB_TAVILY_CLI="0",
                   HB_PYPI="0", HB_TASK_TIMEOUT_SECONDS=str(seconds))
        server.requests, server.stall, server.stop = [], stall, threading.Event()
        key, prompt = secrets.token_hex(24), "offline-test-" + secrets.token_hex(12)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        start = time.monotonic()
        try:
            p = subprocess.run([APP/"agent.exe", "--baseurl", f"http://127.0.0.1:{server.server_port}/v1",
                                "--key", key, "prompt", prompt], env=env, cwd=tmp, timeout=seconds,
                               capture_output=True)
        finally:
            server.stop.set()
            server.shutdown()
        elapsed = time.monotonic() - start
        diagnostics = list(Path(tmp).glob("hb-failure-*/diagnostic.json"))
        if stall:
            assert p.returncode == 1 and b"task_timeout" in p.stderr and not p.stdout, p.returncode
            assert len(diagnostics) == 1 and len(server.requests) == 1
            raw = diagnostics[0].read_bytes()
            for value in (key, prompt):
                assert value.encode() not in raw + p.stderr
            diag = json.loads(raw)
            assert diag["phase"] == "gateway" and diag["reason"] == "task_timeout"
            assert diag["work_ms"] == 9000 and 8.9 <= elapsed < seconds - 5
            print("PASS delayed gateway, sanitized diagnostic", diag)
        else:
            assert p.returncode == 0 and not diagnostics, p.returncode
            first, last = server.requests
            assert first["tools"] and "tools" not in last
            assert any(m.get("tool_call_id") == "local-test" and "16" in m["content"]
                       for m in last["messages"])
            assert last["messages"][-1]["role"] == "system"
            assert b'"answer":"16"' in p.stdout
            print("PASS early finish with paired tool result")


if __name__ == "__main__":
    exercise(True)
    exercise(False)

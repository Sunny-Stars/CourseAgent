"""End-to-end offline reproduction of the final2025 cipher-task truncation.

The loopback stub returns:
  1-4  tool calls
  5    tool syntax written in the final answer (tool_markup)
  6-7  finish_reason=length with reasoning tokens only and no visible answer
  8    the final answer 78

The task text matches the cryptanalysis branch that used to skip all
answer-only length retries.  A fixed packaged executable must survive the
two empty length stops and return 78; the old package fails with
invalid_final_answer after request 6.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        s = self.server
        s.requests.append(req)
        n = len(s.requests)
        message = {"role": "assistant", "content": None}
        finish = "stop"
        usage = {"prompt_tokens": 100, "completion_tokens": 30, "total_tokens": 130}
        if n <= 4:
            finish = "tool_calls"
            message["tool_calls"] = [{
                "id": f"r{n}", "type": "function",
                "function": {"name": "exec_command", "arguments": json.dumps({"cmd": f"Write-Output {n}"})},
            }]
        elif n == 5:
            message["content"] = "<tool_call>invalid-action</tool_call>"
        elif n <= 7:
            finish = "length"
            message["content"] = ""
            usage = {"prompt_tokens": 1200, "completion_tokens": 8192, "total_tokens": 9392,
                     "completion_tokens_details": {"reasoning_tokens": 8192}}
        else:
            message["content"] = "78"
        data = json.dumps({"choices": [{"message": message, "finish_reason": finish}],
                           "usage": usage}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run(exe: Path, output: Path | None) -> dict:
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as server:
        server.requests = []
        env = {k: v for k, v in os.environ.items() if not k.upper().endswith(("_PROXY", "_API_KEY"))}
        env.update(TEMP=tmp, TMP=tmp, NO_PROXY="127.0.0.1,localhost", HB_TAVILY_CLI="0", HB_PYPI="0",
                   HB_TASK_TIMEOUT_SECONDS="180")
        env.pop("HB_MODEL_REQUEST_LIMIT", None)
        env.pop("HB_RESEARCH_ROUNDS", None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        start = time.monotonic()
        proc = subprocess.run([
            str(exe), "--baseurl", f"http://127.0.0.1:{server.server_port}/v1",
            "--key", secrets.token_hex(24), "prompt",
            "密文任务：请还原下面给本地程序验证的密文，并把本地命令结果作为最终答案。只输出结果。",
        ], cwd=tmp, env=env, capture_output=True, timeout=185)
        elapsed = round(time.monotonic() - start, 2)
        server.shutdown()
        result = {
            "exe": str(exe), "exit_code": proc.returncode, "requests": len(server.requests),
            "elapsed_seconds": elapsed,
            "stderr_tail": proc.stderr.decode("utf8", "replace")[-700:],
        }
        if proc.returncode == 0:
            match = re.fullmatch(rb"<hb_result>(.*)</hb_result>\r?\n", proc.stdout)
            assert match, proc.stdout[:300]
            data = json.loads(match.group(1))
            rows = [json.loads(line) for line in Path(data["trace"]).read_text("utf8").split("\n") if line.strip()]
            repairs = sum(1 for row in rows if row.get("role") == "context" and row.get("source") == "answer_repair")
            assert data["answer"] == "78" and len(server.requests) == 8 and repairs == 3
            assert server.requests[4].get("tools")
            assert all(not req.get("tools") for req in server.requests[5:])
            result.update(answer=data["answer"], answer_repairs=repairs,
                          diagnostics=[json.loads(x) for x in
                                       re.findall(r'"rejected":("[a-z_]+")', Path(data["trace"]).read_text("utf8"))])
            if output:
                output.write_bytes(Path(data["trace"]).read_bytes())
        else:
            diagnostics = list(Path(tmp).glob("hb-failure-*/diagnostic.json"))
            if diagnostics:
                result["diagnostic"] = json.loads(diagnostics[-1].read_text("utf8"))
        return result


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--json", type=Path)
    opt = parser.parse_args()
    report = run(opt.exe.resolve(), None)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if opt.json:
        opt.json.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", "utf8")
    raise SystemExit(0 if report["exit_code"] == 0 else 1)

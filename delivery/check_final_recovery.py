"""Replay finalization failures offline with the packaged executable and a loopback stub."""
import argparse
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
        if s.mode == "slow":
            time.sleep([8, 5, 4, 3.6, 8, 50.1, 52.9, 3][n-1])
        message = {"role": "assistant", "content": None}
        finish = "stop"
        if n <= 4:
            finish = "tool_calls"
            message["tool_calls"] = [
                {"id": f"r{n}-{i}", "type": "function", "function": {
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": f"Write-Output {3*(n-1)+i}"})}}
                for i in (1, 2, 3)]
        elif n == 5 and s.mode != "clean":
            message["content"] = "<tool_call>invalid-action</tool_call>"
        elif n in (6, 7) or s.mode == "exhausted":
            finish = "length"
            message["content"] = ""
        else:
            message["content"] = "78"
        data = json.dumps({"choices": [{"message": message, "finish_reason": finish}],
                           "usage": {"prompt_tokens": 100, "completion_tokens": 30,
                                     "total_tokens": 130}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run(exe, mode, folder):
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as s:
        s.requests, s.mode = [], mode
        env = {k: v for k, v in os.environ.items() if not k.upper().endswith(("_PROXY", "_API_KEY"))}
        env.update(TEMP=tmp, TMP=tmp, NO_PROXY="127.0.0.1,localhost", HB_TAVILY_CLI="0", HB_PYPI="0",
                   HB_RESEARCH_ROUNDS="4", HB_MODEL_REQUEST_LIMIT="7" if mode=="cap" else "30",
                   HB_TASK_TIMEOUT_SECONDS="180")
        threading.Thread(target=s.serve_forever, daemon=True).start()
        start = time.monotonic()
        p = subprocess.run([exe, "--baseurl", f"http://127.0.0.1:{s.server_port}/v1",
                            "--key", secrets.token_hex(24), "prompt",
                            "Use the local command results. Return only their sum as an integer."],
                           cwd=tmp, env=env, capture_output=True, timeout=182)
        elapsed = round(time.monotonic()-start, 2)
        s.shutdown()
        print(mode, p.returncode, len(s.requests), elapsed, flush=True)
        assert len(s.requests)=={"clean":5,"cap":7}.get(mode,8), p.stderr[-280:]
        for req in s.requests[4:]:
            assert not req.get("tools")
            assert not any(m["role"] in ("assistant","tool") for m in req["messages"])
            assert "invalid-action" not in json.dumps(req)
        if mode in ("cap","exhausted"):
            assert p.returncode and not p.stdout
            diag=json.loads(next(Path(tmp).glob("hb-failure-*/diagnostic.json")).read_bytes())
            assert diag["repair_blocked"]==("request_limit" if mode=="cap" else "already_attempted")
            assert diag["events"][-1]["visible_bytes"]==0
            (folder/(mode+".json")).write_text(json.dumps(diag,indent=2),"utf8")
        else:
            assert p.returncode==0 and elapsed<165, p.stderr[-280:]
            result=json.loads(re.fullmatch(rb"<hb_result>(.*)</hb_result>\r?\n",p.stdout)[1])
            assert result["answer"]=="78"
            raw=Path(result["trace"]).read_bytes()
            rows=[json.loads(line) for line in raw.splitlines()]
            assert sum(r["role"]=="tool" for r in rows)==12
            assert sum(r.get("source")=="answer_repair" for r in rows)==(0 if mode=="clean" else 3)
            assert rows[-1]["role"]=="assistant" and rows[-1]["content"].strip()=="78"
            (folder/(mode+".jsonl")).write_bytes(raw)
        return dict(scenario=mode,seconds=elapsed,requests=len(s.requests),exit_code=p.returncode,
                    expected_block=mode in ("cap","exhausted"),passed=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("exe",type=Path)
    parser.add_argument("--slow",action="store_true")
    args=parser.parse_args()
    folder=Path(__file__).parent/"reports"/"final-recovery"
    folder.mkdir(parents=True,exist_ok=True)
    scenarios=["slow"] if args.slow else ["clean","double-cut","cap","exhausted"]
    results=[run(args.exe.resolve(),mode,folder) for mode in scenarios]
    (folder/("slow.json" if args.slow else "checks.json")).write_text(json.dumps(results,indent=2),"utf8")

"""Offline final-answer regression. Only assistant text is read from optional web traces."""
import argparse
import json
import os
import re
import secrets
import subprocess
import tempfile
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from build import APP, HERE, sha
from trace_report import render


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        s.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        i = len(s.requests)
        msg = {"role": "assistant", "content": None}
        if i == 1:
            msg["tool_calls"] = [{"id": "local-test", "type": "function", "function": {
                "name": "exec_command", "arguments": json.dumps({"cmd": f'python -I -S -c "print({s.nonce})"'})}}]
        elif i == 2 and s.mode == "transient":
            self.send_error(503)
            return
        elif i == 2 + (s.mode == "transient") or s.mode == "repeat":
            if s.mode in ("native","unknown"):
                msg["tool_calls"] = [{"id": "extra", "type": "function", "function": {
                    "name": "unlisted_probe" if s.mode == "unknown" else "exec_command",
                    "arguments": '{"cmd":"echo unexpected"}'}}]
            else:
                msg["content"] = s.text
        else:
            msg["content"] = s.nonce
        data = json.dumps({"choices": [{"message": msg, "finish_reason":
                          "tool_calls" if msg["content"] is None else "stop"}],
                           "usage": {"prompt_tokens": 70, "completion_tokens": 10, "total_tokens": 80}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)


def exercise(label, text, mode="repair", baseline=False):
    with tempfile.TemporaryDirectory(dir=HERE/"reports",prefix="local-check-") as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as s:
        s.requests, s.text, s.mode = [], text, mode
        s.nonce = str(10000000 + secrets.randbelow(90000000))
        prompt = "Return only the number printed by the local command. " + secrets.token_hex(8)
        if mode=="shape": prompt+="\nReturn only the integer."
        env = {k: v for k, v in os.environ.items() if not k.upper().endswith(("_PROXY", "_API_KEY"))}
        env.update(TEMP=tmp, TMP=tmp, NO_PROXY="127.0.0.1,localhost", HB_TAVILY_CLI="0",
                   HB_PYPI="0", HB_TASK_TIMEOUT_SECONDS={"active":"180","transient":"180","unknown":"180","short":"24"}.get(mode,"45"))
        threading.Thread(target=s.serve_forever, daemon=True).start()
        try:
            p = subprocess.run([APP/"agent.exe", "--baseurl", f"http://127.0.0.1:{s.server_port}/v1",
                                "--key", secrets.token_hex(24), "prompt", prompt], env=env, cwd=tmp,
                               timeout=35, capture_output=True)
        finally:
            s.shutdown()
        fix = not baseline and mode not in ("control", "short")
        count = len(s.requests)
        assert count == 2 + fix + (mode == "transient"), (label, count, p.returncode, p.stderr[-200:])
        assert bool(s.requests[1].get("tools")) == (mode in ("active", "transient", "unknown"))
        assert any(m.get("tool_call_id") == "local-test" and s.nonce in m["content"]
                   for m in s.requests[1]["messages"])
        if fix:
            last = s.requests[-1]
            assert not last.get("tools") and all(m["role"] not in ("assistant", "tool") for m in last["messages"])
            wire = json.dumps(last, ensure_ascii=False)
            assert json.dumps(prompt,ensure_ascii=False)[1:-1] in wire and s.nonce in wire and "DSML" not in wire and "print(" not in wire
        if mode in ("repeat", "short"):
            assert p.returncode and not p.stdout and b"invalid_final_answer" in p.stderr, label
            diagnostic, = Path(tmp).glob("hb-failure-*/diagnostic.json")
            diag = json.loads(diagnostic.read_bytes())
            assert diag["answer_repairs"] == int(fix) and diag["paired_tools"] == 1
            assert diag["requests"] == count and diag["responses"] == count
        else:
            match = re.fullmatch(rb"<hb_result>(.*)</hb_result>\r?\n", p.stdout)
            assert p.returncode == 0 and match, (label, p.returncode)
            result = json.loads(match[1])
            assert result["answer"] == (s.nonce if fix else text.strip()), label
            rows = [json.loads(line) for line in Path(result["trace"]).read_text("utf-8").splitlines()]
            assert [r["name"] for r in rows if r["role"] == "tool"] == ["exec_command"]
            assert rows[-1]["role"] == "assistant" and rows[-1]["content"].strip() == result["answer"]
            assert sum(r.get("source") == "answer_repair" for r in rows) == int(fix)
            if fix:
                stats = [json.loads(r["content"]) for r in rows if r.get("source") == "chat/completions"]
                assert len(stats) == 3 and stats[1]["rejected"] and not stats[1]["calls"]
                if mode=="unknown": assert stats[1]["rejected"]=="unknown_tool"
                if mode=="shape":
                    assert stats[1]["rejected"]=="expected_integer"
                    assert any(r.get("source")=="submission_check" for r in rows)
                assert stats[-1]["request"] == count and sum(a["output"] for a in stats) == 30
                assert "DSML" not in json.dumps(rows)
                render(Path(result["trace"]), Path(tmp)/"offline.html")
                assert "回复被拦截" in (Path(tmp)/"offline.html").read_text("utf-8")
        outcome = ("blocked" if mode in ("repeat", "short") else "unchanged" if mode == "control"
                   else "repaired" if fix else "reproduced")
        print(label, outcome, count, flush=True)
        return dict(case=label, outcome=outcome, requests=count)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--traces", type=Path, help="Optional local web replay archive (never bundled)")
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    cases = []
    if args.traces:
        with zipfile.ZipFile(args.traces) as z:
            for i in range(1, 9):
                rows = [json.loads(line) for line in z.read(f"{i:02}/trace.jsonl").splitlines()]
                assert rows[-1]["role"] == "assistant"
                content = rows[-1]["content"]
                assert ("DSML" in content) == (i != 1)
                cases.append(exercise(f"web-{i:02}", content, "control" if i == 1 else "repair", args.baseline))
    if not args.baseline:
        sample = '<｜DSML｜ calls><｜DSML｜ invoke name="fetch_url"></｜DSML｜ invoke></｜DSML｜ calls>'
        cases.append(exercise("shape","the number is 123","shape"))
        cases.append(exercise("double_pipe",sample.replace("｜","｜｜"),"active"))
        for mode in ("repeat", "active", "transient", "native", "short", "unknown"):
            cases.append(exercise(mode, sample, mode))
    report = dict(exe_sha256=sha(APP/"agent.exe"), protocol_sha256=sha(APP/"app/src/protocol.ts"),
                  adapter={p.name:sha(p) for p in (APP/"app/src").glob("*.ts")}, cases=cases)
    path = HERE/"reports"/("answers-before.json" if args.baseline else "answers.json")
    path.write_text(json.dumps(report, indent=2)+"\n", encoding="utf-8")

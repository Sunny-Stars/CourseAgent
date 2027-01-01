"""Reproduce a missing model response with a real CLI and a loopback-only gateway."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import argparse
import json
import os
import re
import secrets
import subprocess
import tempfile
import threading
import time

from build import APP, HERE, sha


def call(i):
    if i == 1:
        name = "exec_command"
        args = {"cmd": 'python -I -S -c "print(17*19)"'}
    else:
        name = "skills_read"
        args = {"package":"research", "resource":["SKILL.md","retrieval.md","crosscheck.md"][i%3]}
    return {"id":f"probe_{i}", "type":"function",
            "function":{"name":name,"arguments":json.dumps(args)}}


class SlowGateway(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        s.history.append(req)
        n = len(s.history)
        long = s.mode=="slow"
        sizes = [1,3,3,3,3] if long else [1]
        if n <= len(sizes):
            if long:
                s.stop.wait([17,17,17,17,28][n-1])
            first = 1 + sum(sizes[:n-1])
            calls = [call(i) for i in range(first,first+sizes[n-1])]
            msg = {"role":"assistant","content":None,"tool_calls":calls}
        elif n == len(sizes)+1 or s.mode=="repeated":
            if long:
                s.stop.wait(100)
                return
            self.send_error(403 if s.mode=="denied" else 503)
            return
        else:
            msg = {"role":"assistant","content":"323"}
        body=json.dumps({"choices":[{"message":msg,"finish_reason":"tool_calls" if "tool_calls" in msg else "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def exercise(mode):
    with tempfile.TemporaryDirectory(dir=HERE/"reports",prefix="local-check-") as tmp, ThreadingHTTPServer(("127.0.0.1",0), SlowGateway) as s:
        s.stop, s.history, s.mode = threading.Event(), [], mode
        key=secrets.token_hex(24)
        prompt="local-synthetic-"+secrets.token_hex(12)
        env={k:v for k,v in os.environ.items() if not k.upper().endswith(("_PROXY","_KEY","_COOKIE_FILE"))}
        env.update(HB_TASK_TIMEOUT_SECONDS="180", HB_TAVILY_CLI="0", HB_PYPI="0",TEMP=tmp,TMP=tmp,
                   NO_PROXY="127.0.0.1,localhost")
        threading.Thread(target=s.serve_forever,daemon=True).start()
        start=time.monotonic()
        try:
            p=subprocess.run([APP/"agent.exe","--baseurl",f"http://127.0.0.1:{s.server_port}/v1",
                              "--key",key,"prompt",prompt],cwd=tmp,env=env,capture_output=True,timeout=180)
        finally:
            s.stop.set()
            s.shutdown()
        elapsed=round(time.monotonic()-start,2)
        assert key.encode() not in p.stderr+p.stdout and prompt.encode() not in p.stderr
        count=13 if mode=="slow" else 1
        requests=len(s.history)
        assert requests=={"slow":7,"transient":3,"denied":2,"repeated":3}[mode],(requests,p.stderr[-240:])
        last=s.history[-1]
        if mode!="denied":
            assert "tools" not in last
            # The lost request and its replacement must include exactly the same real tool results.
            def replies(req):
                return [m for m in req["messages"] if m["role"]=="tool"]
            assert replies(last)==replies(s.history[-2])
            assert [x["tool_call_id"] for x in replies(last)]==[f"probe_{i}" for i in range(1,count+1)]
            assert "323" in replies(last)[0]["content"]
        if mode in ("denied","repeated"):
            assert p.returncode==1 and not p.stdout
            details=json.loads(next(Path(tmp).glob("hb-failure-*/diagnostic.json")).read_bytes())
            assert details["recoveries"]==int(mode=="repeated") and details["paired_tools"]==1
            assert details["phase"]=="gateway"
        else:
            assert p.returncode==0 and elapsed <165, (p.returncode,p.stderr[-240:])
            result=json.loads(re.fullmatch(rb"<hb_result>(.*)</hb_result>\s*",p.stdout)[1])
            assert result["answer"]=="323"
            rows=[json.loads(x) for x in Path(result["trace"]).read_text("utf8").splitlines()]
            recovered=[json.loads(x["content"]) for x in rows if x.get("source")=="gateway_recovery"]
            assert len(recovered)==1 and recovered[0]["paired_tools"]==count
            assert sum(x["role"]=="tool" for x in rows)==count
            if mode=="slow":
                assert "tools" not in s.history[-2] and b"CourseAgent: progress" in p.stderr
                assert recovered[0]["reason"]=="gateway_slow"
        summary=dict(case=mode,requests=requests,paired=count,elapsed_seconds=elapsed,
                     exit_code=p.returncode,heartbeat_lines=p.stderr.count(b"CourseAgent: progress"))
        print("PASS",summary,flush=True)
        return summary


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--full",action="store_true",help="include the approximately 140-second stalled request")
    opt=parser.parse_args()
    cases=[exercise(name) for name in (["slow"] if opt.full else [])+["transient","denied","repeated"]]
    if opt.full:
        (HERE/"reports/slow.json").write_text(json.dumps({
            "exe_sha256":sha(APP/"agent.exe"),"offline":True,"cases":cases},indent=2)+"\n","utf8")

"""Check the blind evaluation driver with a local synthetic gateway and packaged app."""
import json
import os
import secrets
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from build import APP
from web_lab import compare, dump, load, run, sample


class Echo(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_POST(self):
        data=self.rfile.read(int(self.headers["Content-Length"]))
        assert self.path=="/v1/chat/completions"
        assert self.server.key.encode() not in data
        assert self.server.hidden.encode() not in data
        assert self.headers["Authorization"]=="Bearer "+self.server.key
        self.server.seen.append(json.loads(data)["messages"][1]["content"])
        msg={"role":"assistant","content":"observed"}
        body=json.dumps({"choices":[{"message":msg,"finish_reason":"stop"}],
                         "usage":{"prompt_tokens":14,"completion_tokens":2,"total_tokens":16}}).encode()
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def check(root):
    folder=root/"sample"
    src=root/"private.jsonl"
    marker=secrets.token_hex(14)
    dump(src,[{"question":"fresh item "+marker,"answer":"observed"},
              {"question":"unknown "+marker,"answer":"withheld_"+marker}])
    sample(folder,2,12,"all",src)
    questions=load(folder/"questions.jsonl")
    assert all(set(x)=={"id","question"} for x in questions)
    with ThreadingHTTPServer(("127.0.0.1",0),Echo) as s:
        s.seen=[]
        s.key=secrets.token_hex(24)
        s.hidden="withheld_"+marker
        threading.Thread(target=s.serve_forever,daemon=True).start()
        try:
            with patch.dict(os.environ,{"HB_LAB_KEY":s.key,"HB_TAVILY_CLI":"0","HB_PYPI":"0",
                                        "HB_DEEPSEEK_SEARCH_KEY":"","TAVILY_API_KEY":"","FIRECRAWL_API_KEY":"",
                                        "NO_PROXY":"127.0.0.1,localhost"}):
                result=run(folder,root/"attempt.jsonl",f"http://127.0.0.1:{s.server_port}/v1",APP/"agent.exe")[0]
        finally:
            s.shutdown()
        assert len(s.seen)==2
        assert all(x["question"] in str(m) for x,m in zip(questions,s.seen))
        assert result["correct"]==1 and result["tokens"]==32
    keys=load(folder/"answers.jsonl")
    paths=[]
    for name,hits,cost,elapsed in [("slower",2,5,44),("fast",2,5,7),("costly",2,8,1),("miss",1,1,1)]:
        path=root/name
        dump(path,[dict(x,input_tokens=cost,output_tokens=1,elapsed_ms=elapsed) for x in keys[:hits]])
        paths.append(path)
    rows=compare(folder,paths)
    assert [x["run"] for x in rows]==["fast","slower","costly","miss"]
    assert rows[-1]["missing"]==1 and rows[-1]["tokens"] is None
    dump(root/"unknown",keys)
    assert compare(folder,[root/"unknown"])[0]["tokens"] is None
    dump(root/"interrupted.jsonl",[dict(role="context",source="gateway_recovery",content="{}"),
        dict(role="context",source="chat/completions",content=json.dumps({"input":5,"output":3}))])
    dump(root/"recovered",[dict(x,trace="interrupted.jsonl") for x in keys])
    assert compare(folder,[root/"recovered"])[0]["tokens"] is None
    dump(root/"duplicate",keys+keys)
    try:
        compare(folder,[root/"duplicate"])
        raise AssertionError("duplicate accepted")
    except ValueError:
        pass
    print("PASS blind sample, packaged CLI, trace usage, priority, missing usage, incomplete and duplicate runs")


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp))

"""Black-box Windows Runner checks. Only --public uses actual public search and retrieval."""
import argparse
import base64
import concurrent.futures
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import time

from PIL import Image
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "lab/m4"))
from verify import local_tls

CASES = ("plain unicode prompt multiline format python code_repair csv crosscheck file image pdf mixed "
         "skill terminal_isolation blocked cached_stop budget_stop long_output proxy wrong_url "
         "bad_response incomplete duplicate oversized_batch oversized_file unavailable_attachment "
         "progressive continuation slow_shell").split()
NEG = {"wrong_url","bad_response","incomplete","duplicate","oversized_batch","oversized_file","unavailable_attachment"}

def require(cond, why):
    if not cond:
        raise AssertionError(why)

def tool(name, **params):
    return dict(type="function",id="t_"+secrets.token_hex(7),function=dict(name=name,arguments=json.dumps(params)))

def shell(code):
    return tool("exec_command",cmd='python -I -S -X utf8 -c "' + code + '"')

def patch(path, lines):
    return tool("apply_patch",patch="*** Begin Patch\n*** Add File: "+path+"\n"+
                "".join("+"+line+"\n" for line in lines.splitlines())+"*** End Patch")

class Service(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a):
        pass
    def do_CONNECT(self):
        s = self.server
        self.close_connection = True
        if self.path!="course.invalid:443" or self.headers.get("Proxy-Authorization")!=s.proxy_header:
            s.errors.append("unexpected proxy request or missing proxy auth")
            self.send_error(403)
            return
        s.tunnels+=1
        self.send_response(200)
        self.end_headers()
        with s.context.wrap_socket(self.connection,server_side=True) as sock:
            Service(sock,self.client_address,s)

    def do_GET(self):
        s=self.server
        require("Authorization" not in self.headers,"auth forwarded to attachment")
        data=s.files.get(self.path)
        if not data:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        s=self.server
        try:
            require(self.path=="/course/v1/chat/completions" and self.headers.get("Authorization")=="Bearer "+s.key, "protocol")
            raw=self.rfile.read(int(self.headers["Content-Length"]))
            require(s.key.encode() not in raw and s.secret.encode() not in raw and b"environment_context" not in raw, "leak")
            b=json.loads(raw)
            require(b["stream"] is False and "model" not in b, "model format")
            s.requests+=1
            if s.case=="bad_response":
                self.send_error(403,s.key)
                return
            result=respond(s,b)
            self.send_response(200)
        except Exception as exc:
            s.errors.append(str(exc)[:115])
            result={}
            self.send_response(400)
        raw=json.dumps(result,ensure_ascii=False).encode()
        self.send_header("Content-Length",str(len(raw)))
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(raw)

def respond(s,b):
    history=b["messages"]
    if s.case=="incomplete" and s.requests>1:
        require(s.requests==2 and not b.get("tools"),"bounded correction")
        require(s.input in str(history) and "cut off" in history[0]["content"],"missing recovery context")
        return {"choices":[{"message":{"role":"assistant","content":s.answer},"finish_reason":"length"}]}
    require(history[0]["role"]=="system" and "Task workspace:" in history[0]["content"],"workspace")
    if s.requests==1:
        s.prefix=history[0]
        require([t["function"]["name"] for t in b["tools"]][:4] ==
                ["exec_command","write_stdin","apply_patch","view_image"], "generic tools first")
        require(all(x in s.prefix["content"] for x in ("browser-evidence","research","systematic-debugging",
                "tdd","verification-before-completion")), "missing previews")
        require(not any(x in json.dumps(b) for x in ("Inspect a page in stages","Choosing a reading method",
                "Evidence from primary sources","Check competing explanations","call skills_list with")), "eager loading")
    require(s.prefix==history[0],"prefix changed")
    require(s.input in json.dumps(history,ensure_ascii=False).replace("\\n","\n").replace('\\"','"') or
            any(s.input in str(m["content"]) for m in history),"prompt loss")
    calls=[c for m in history for c in m.get("tool_calls",[])]
    results=[m for m in history if m["role"]=="tool"]
    require(calls==s.actions and [r["tool_call_id"] for r in results]==[c["id"] for c in calls],"id or argument drift")
    s.results=results
    tools={t["function"]["name"] for t in b.get("tools",[])}
    case, n=s.case,len(results)
    last=results[-1]["content"] if n else ""
    note=history[-1]["content"] if history[-1]["role"]=="system" else ""
    a=[]
    if case in ("image","pdf","mixed"):
        images=[p for m in history if isinstance(m["content"],list) for p in m["content"] if p["type"]=="image_url"]
        require(len(images)>=1 and base64.b64decode(images[0]["image_url"]["url"].split(",")[1]).startswith(b"\xff\xd8"),"image absent")
    if case in ("python","csv","mixed","crosscheck"):
        if not n:
            if case=="python": a=[shell("print("+str(s.num)+" * 13)")]
            elif case=="crosscheck":
                a=[shell("import csv; r={x['id']:int(x['p']) for x in csv.DictReader(open('attachments/2.csv'))}; print(sum(int(x['q'])*r[x['id']] for x in csv.DictReader(open('attachments/1.csv'))))")]
            else: a=[shell("import csv; print(sum(int(x['q']) for x in csv.DictReader(open('attachments/1.csv'))))")]
        else:
            require("Process exited with code 0" in last and last.strip().endswith(s.answer), "incorrect calculation")
    elif case=="code_repair":
        if not n: a=[patch("example.py","raise SystemExit(7)")]
        elif n==1: a=[tool("exec_command",cmd="python example.py; exit $LASTEXITCODE")]
        elif n==2:
            require("Process exited with code 7" in last and "Tool failure." in note,"missing failure feedback")
            a=[tool("apply_patch",patch="*** Begin Patch\n*** Update File: example.py\n@@\n-raise SystemExit(7)\n+print("+s.answer+")\n*** End Patch")]
        elif n==3: a=[tool("exec_command",cmd="python example.py")]
        else: require("Process exited with code 0" in last and last.strip().endswith(s.answer),"repair failed")
    elif case=="file" and n==0:
        a=[patch("outputs/答复.txt",s.answer)]
    elif case=="oversized_file" and n==0:
        a=[shell("open('outputs/size.txt','w').write('a'*13000000)")]
    elif case=="terminal_isolation":
        if not n:
            require(any("deepseek" in t["function"].get("description","") for t in b["tools"]),"provider selection")
            a=[shell("import os; assert not any(k in os.environ for k in ['HB_WEB_HOST','CODEX_COURSE_API_KEY','DEEPSEEK_API_KEY','HB_DEEPSEEK_SEARCH_KEY','TAVILY_API_KEY','FIRECRAWL_API_KEY','COURSE_WEB_SESSION','HB_COOKIE_FILE']); assert not any('@' in v for k,v in os.environ.items() if 'PROXY' in k); print('CLEAN')")]
        elif n==1:
            require("CLEAN" in last and "Process exited with code 0" in last,"credential isolation")
            a=[tool("fetch_url",url="https://docs.example.org/private",mode="extract")]
        else:
            require("session_origin_private" in last,"site session missing or provider allowed")
    elif case=="skill":
        guides={"tavily-search":"Pinpoint a source","tavily-research":"Compare independent evidence",
                "open-deep-research":"Research brief and evidence synthesis",
                "crawl4ai":"Local HTML conversion","playwright":"Render one page"}
        require(all(k in s.prefix["content"] for k in guides),"missing web guide")
        require(not any(v in s.prefix["content"] for v in guides.values()),"guide loaded eagerly")
        if not n: a=[tool("skills_list")]
        elif n==1:
            require(all(k in last for k in guides),"skill index")
            a=[tool("skills_read",package="research")]
        else:
            require((["Evidence from primary sources"]+list(guides.values()))[n-2] in last,"skill content")
            if n<2+len(guides):a=[tool("skills_read",package=list(guides)[n-2])]
    elif case=="progressive":
        require("Evidence from primary sources" not in json.dumps(b),"unrelated content")
        if not n:
            a=[tool("skills_read",package="browser-evidence")]
        elif n==1:
            require("Inspect a page in stages" in last and "Choosing a reading method" not in last,"guide")
            a=[tool("skills_read",package="browser-evidence",resource="reading.md")]
        else:
            require("Choosing a reading method" in last,"reference")
    elif case=="continuation":
        if n:
            require("Evidence from primary sources" in last,"lost guide")
        if n<13:
            a=[tool("skills_read",package="research")]
    elif case=="slow_shell":
        if not n:
            cmd='python -I -S -c "import time; time.sleep(12); print('+s.answer+')"'
            a=[tool("exec_command",cmd=cmd,yield_time_ms=120000)]
        elif n==1:
            session=re.search(r"Process running with session ID (\d+)",last)
            require(session,"long command did not yield")
            a=[tool("write_stdin",session_id=int(session[1]),chars="",yield_time_ms=120000)]
        else:
            require("Process exited with code 0" in last and last.strip().endswith(s.answer),"poll lost result")
    elif case in ("blocked","cached_stop","budget_stop"):
        if not n or (case=="cached_stop" and n<2) or (case=="budget_stop" and n<5):
            a=[tool("fetch_url",url="http://127.0.0.1/blocked"+(str(n) if case=="budget_stop" else ""))]
        else:
            require("blocked_url" in last,"unexpected page")
            if case!="blocked": require(not tools and "final (" in note,"stop missing")
    elif case=="long_output":
        if not n: a=[shell("print('x'*18000)")]
        else: require(100<len(last)<13000 and ("truncated" in last or "omitted" in last),"large result not bounded")
    elif case=="duplicate": a=[tool("skills_list")]*2
    elif case=="oversized_batch": a=[tool("skills_list") for _ in range(129)]
    elif case=="packages":
        if not n:
            a=[tool("prepare_python_packages",packages=["packaging==25.0"])]
        elif n==1:
            info=json.loads(last.split("Output:\n")[-1])
            require(info.get("ok") and info["source"]=="pypi","wheel provider "+info.get("error",""))
            require("--require-hashes" in info["install"] and "--no-index" in info["install"],"missing package check")
            a=[tool("exec_command",cmd=info["install"],yield_time_ms=12000)]
        elif n==2:
            require("Process exited with code 0" in last,"install")
            a=[tool("exec_command",cmd="python -I -c \"import packaging,sys; from pathlib import Path; assert Path(packaging.__file__).is_relative_to(sys.prefix); print(packaging.__version__)\"")]
        else:
            require("Process exited with code 0" in last and last.strip().endswith("25.0"),"not in isolated venv")
            s.answer="25.0"
    elif case=="public":
        if not n:
            require("web_search" in tools,"Tavily missing")
            a=[tool("web_search",query="IANA example domains reserved site:iana.org",limit=10)]
        elif n==1:
            out=json.loads(last.split("Output:\n")[-1])
            require(out.get("count",0)>0, "empty real search "+out.get("error",""))
            leads=[x for x in out["results"] if x["url"].startswith("https://www.iana.org/")]
            require(leads,"no official link")
            item=next((x for x in leads if "/help/example-domains" in x["url"]),leads[0])
            s.url=item["url"]
            a=[tool("fetch_url",url=item["source"],mode="direct")]
        else:
            out=json.loads(last.split("Output:\n")[-1])
            require(out.get("ok") and "example" in out["text"].lower(),"public read "+out.get("error",""))
            s.answer=out["url"]
            if n==2: a=[tool("fetch_url",url=s.url,mode="extract",find="example")]
            else: require(out["via"]=="tavily","missing extract")
    require(all(c["function"]["name"] in tools for c in a),"unavailable tool")
    s.actions.extend(a)
    msg=dict(role="assistant",content=None if a else s.answer)
    if a: msg["tool_calls"]=a
    return dict(choices=[dict(message=msg,finish_reason="length" if case=="incomplete" else "tool_calls" if a else "stop")])

def verify(child,s):
    require(not s.errors,str(s.errors))
    require(s.key.encode() not in child.stdout+child.stderr and s.secret.encode() not in child.stdout+child.stderr,"leak")
    if s.case in NEG:
        if s.case=="incomplete":
            require(s.requests==2 and b"invalid_final_answer" in child.stderr,"must reject repeated truncation")
        require(child.returncode!=0 and not child.stdout,"expected rejection")
        return {}
    require(child.returncode==0,child.stderr.decode("utf8","replace")[-140:])
    match=re.fullmatch(rb"<hb_result>(.*)</hb_result>\r?\n",child.stdout)
    require(match and child.stdout.count(b"<hb_result>")==1,"invalid stdout")
    data=json.loads(match[1])
    require(set(data)=={"answer","outputs","trace"} and data["answer"]==s.answer,"answer mismatch")
    path=Path(data["trace"])
    require(path.is_absolute() and path.suffix==".jsonl" and path.stat().st_size<=4194304,"trace path")
    text=path.read_text("utf-8")
    require(s.key not in text and s.secret not in text and "data:image" not in text,"trace leak")
    rows=[json.loads(line) for line in text.splitlines()]
    require(len(rows)>2 and rows[-1]["role"]=="assistant","trace format")
    for i,r in enumerate(rows):
        required={"seq","turn","time","role"}
        required |= {"name","arguments","result","end_time"} if r["role"]=="tool" else {"source","content"} if r["role"]=="context" else {"content"}
        require(set(r)==required and r["seq"]==i and r["turn"]==(0 if r["role"]=="system" else 1)
                and type(r["time"])==int and None not in r.values(),"bad trace row")
    require([r["name"] for r in rows if r["role"]=="tool"]==[a["function"]["name"] for a in s.actions],"trace pairing")
    if s.case=="skill":
        from trace_report import render
        render(path,HERE/"reports/web-skills.html")
    if s.case=="progressive":
        # Export only our fixed synthetic guide demo, never a user or benchmark trace.
        from trace_report import render
        render(path,HERE/"reports/progressive.html")
    if s.case=="slow_shell":
        waits=[json.loads(r["content"]) for r in rows if r.get("source")=="terminal_wait"]
        require([x["effective_ms"] for x in waits]==[10000,5000] and all(x["requested_ms"]==120000 for x in waits),
                "terminal wait not recorded")
    require(len(data["outputs"])==int(s.case=="file"),"output count")
    for item in data["outputs"]:
        f=Path(item["path"])
        require(set(item)=={"content","path"} and item["content"] and f.is_absolute() and f.read_text("utf8").strip()==s.answer,"file missing")
    if s.case=="proxy": require(s.tunnels>=1,"missing proxy")
    stats=[json.loads(r["content"]) for r in rows if r.get("source")=="chat/completions"]
    return dict(requests=len(stats),calls=len(s.actions),paired=len(s.results),before=stats[0]["raw_bytes"],
                after=stats[0]["sent_bytes"],trace_bytes=path.stat().st_size,**(dict(url=s.url) if s.case=="public" else {}))

def run(case,*,live_web=False,question=None):
    start=time.monotonic()
    with tempfile.TemporaryDirectory(prefix="验收 空目录-") as tmp,http.server.ThreadingHTTPServer(("127.0.0.1",0),Service) as s:
        base="http://127.0.0.1:"+str(s.server_port)+"/course/v1"
        env={k:v for k,v in os.environ.items() if "PROXY" not in k.upper() and k.upper() not in
             {"DEEPSEEK_API_KEY","TAVILY_API_KEY","FIRECRAWL_API_KEY","NODE_EXTRA_CA_CERTS","SSL_CERT_FILE",
              "HB_COOKIE_FILE","COURSE_WEB_SESSION","HB_TASK_TIMEOUT_SECONDS","HB_DEEPSEEK_SEARCH_KEY"}}
        env.update(HB_TAVILY_CLI="0",NO_PROXY="127.0.0.1,localhost")
        if case=="public" or live_web:
            env["HB_TAVILY_CLI"]="1"
            if os.environ.get("TAVILY_API_KEY"): env["TAVILY_API_KEY"]=os.environ["TAVILY_API_KEY"]
        s.actions,s.results,s.errors,s.files=[],[],[],{}
        s.case,s.tunnels,s.requests=case,0,0
        s.key,s.secret=secrets.token_hex(22),secrets.token_hex(20)
        s.num=secrets.randbelow(400)+100
        s.answer=str(s.num*13 if case=="python" else s.num*5+22 if case=="crosscheck" else s.num+2)
        if case=="format": s.answer='执行结果 <hb_result> "内容" </hb_result>\n第二行'
        s.input={"plain":"求两个数的和","unicode":"测量 🧪 Δ","prompt":'请保留 "引号" 和  空格',"multiline":"第一行\n第二行 & | % ^"}.get(case,"检查合成任务 "+case)
        if question:s.input=question
        prompt=s.input
        if case=="wrong_url":base="http://example.invalid"
        if case=="proxy":
            base="https://course.invalid/course/v1/"
            ca=Path(tmp)/"ca"
            ca.mkdir()
            s.context=local_tls(ca)
            s.proxy_header="Basic "+base64.b64encode(b"test:local-pass").decode()
            url="http://test:local-pass@127.0.0.1:"+str(s.server_port)
            env.update(HTTPS_PROXY=url,HTTP_PROXY=url,SSL_CERT_FILE=str(ca/"ca.pem"))
        if case=="terminal_isolation":
            path=Path(tmp)/"session.json"
            path.write_text(json.dumps({"https://docs.example.org":"training="+s.secret}),encoding="utf8")
            env["HB_COOKIE_FILE"]=str(path)
            env.update(TAVILY_API_KEY=s.secret,FIRECRAWL_API_KEY=s.secret,DEEPSEEK_API_KEY=s.secret,HB_DEEPSEEK_SEARCH_KEY=s.secret,
                       HTTPS_PROXY="http://synthetic:"+s.secret+"@127.0.0.1:1")
        def attach(fname,data,img=False):
            nonlocal prompt
            rel="/files/"+fname+"?signature="+s.secret
            s.files[rel]=data
            prompt+="\n"+("!" if img else "")+"[附件 "+str(len(s.files))+"]("+base.split("/course")[0]+rel+")"
        if case in ("mixed","csv","crosscheck"):
            attach("items.csv",f"id,q\na,{s.num}\nb,2\n".encode())
        if case=="crosscheck":attach("rates.csv",b"id,p\nb,11\na,5\n")
        if case in ("image","pdf","mixed"):
            stream=io.BytesIO()
            Image.new("RGB",(160,110),(15,45,91)).save(stream,"PDF" if case=="pdf" else "PNG")
            attach("page.pdf" if case=="pdf" else "figure.png",stream.getvalue(),case!="pdf")
        if case=="unavailable_attachment":attach("missing.csv",None)
        cwd=Path(tmp)/"空 白"
        cwd.mkdir()
        threading.Thread(target=s.serve_forever,args=(0.05,),daemon=True).start()
        try:
            child=subprocess.run([EXE,"--baseurl",base,"--key",s.key,"prompt",prompt],cwd=cwd,env=env,capture_output=True,timeout=180)
            stats=verify(child,s)
            require(not list(cwd.iterdir()),"launch directory changed")
        finally:s.shutdown()
    return dict(case=case,expected_rejection=case in NEG,elapsed_ms=round((time.monotonic()-start)*1000),**stats)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("cases",nargs="*")
    net=parser.add_mutually_exclusive_group()
    net.add_argument("--public",action="store_true")
    net.add_argument("--packages",action="store_true")
    parser.add_argument("--exe",type=Path,default=ROOT/"交付/CourseAgent/agent.exe")
    parser.add_argument("--jobs",type=int,default=2)
    opt=parser.parse_args()
    EXE=opt.exe.resolve(strict=True)
    names=["public"] if opt.public else ["packages"] if opt.packages else opt.cases or CASES
    if not (opt.public or opt.packages) and any(n not in CASES for n in names): parser.error("unknown offline case")
    with concurrent.futures.ThreadPoolExecutor(max_workers=opt.jobs) as pool:
        results=[]
        for name,future in zip(names,[pool.submit(run,n) for n in names]):
            try:
                result=future.result()
                print("PASS",name,result.get("calls","rejected"),flush=True)
                results.append(result)
            except Exception as exc:print("FAIL",name,str(exc)[:200],flush=True)
    if len(results)!=len(names):sys.exit(1)
    if not opt.cases:
        path=HERE/"reports"/("public.json" if opt.public else "packages.json" if opt.packages else "acceptance.json")
        report=dict(offline_model=True,public_search=opt.public,cases=results,
                    exe_sha256=hashlib.sha256(EXE.read_bytes()).hexdigest())
        path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf8")

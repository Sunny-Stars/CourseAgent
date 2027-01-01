"""Seeded, independent local checks for the packaged agent. No paid or official calls.
The offline responder chooses tools deterministically. Its output is derived from actual
tool results and received images. This is a plumbing test, not a model accuracy score.
"""
import argparse
import base64
import csv
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import random
import re
import secrets
import statistics
import subprocess
import tempfile
import threading
import time
from PIL import Image
from acceptance import Service, require, tool, patch, shell, HERE, ROOT

GROUPS = ("calculation","table_join","chart","document","artifact")

def fixture(group, seed):
    rng=random.Random(seed)
    terms=rng.sample(range(12,980),5)
    files=[]
    if group=="calculation":
        q="把下列各项先平方再加总。仅输出整数。\n"+",".join(map(str,terms))
        expected=str(sum(n**2 for n in terms))
    elif group=="table_join":
        costs=rng.sample(range(3,90),5)
        keys=list("ABCDE")
        lines=[f"{k},{v}" for k,v in zip(keys,costs)]
        rng.shuffle(lines)
        files=[("quantity.csv",("sku,count\n"+"".join(f"{k},{v}\n" for k,v in zip(keys,terms))).encode()),
               ("cost.csv",("sku,price\n"+"\n".join(lines)+"\n").encode())]
        expected=str(sum(v*p for v,p in zip(terms,costs)))
        q="根据 sku 关联附件中的商品数量和单价，计算合计。仅输出整数。"
    elif group in ("chart","document"):
        # Distinct bar heights. The grader uses the original heights, never the compressed image.
        heights=rng.sample(range(1,10),5)
        image=Image.new("RGB",(500,240),"white")
        for i,h in enumerate(heights):
            image.paste((12,59,135),(i*100+18,220-h*21,i*100+82,220))
        content=io.BytesIO()
        image.save(content,"PDF" if group=="document" else "PNG")
        files=[("bars."+("pdf" if group=="document" else "png"),content.getvalue())]
        expected=str(1+heights.index(max(heights)))
        q="从左向右从 1 开始编号。柱状图中最高的是第几根柱子？仅输出序号。"
    else:
        expected=",".join(map(str,sorted(terms)))
        q="按升序排列，用英文逗号连接，写入 sorted.csv 并在回答中只返回同一行。\n"+",".join(map(str,terms))
    return q,files,expected

class Responder(Service):
    def do_POST(self):
        s=self.server
        try:
            require(self.path=="/v1/chat/completions" and self.headers.get("Authorization")=="Bearer "+s.key,"route")
            payload=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            require("model" not in payload and payload["stream"] is False,"wire")
            s.requests+=1
            msgs=payload["messages"]
            parts=[p for m in msgs if m["role"]=="user" for p in (
                m["content"] if isinstance(m["content"],list) else [{"type":"text","text":m["content"]}])]
            prompt="\n".join(p["text"] for p in parts if p["type"]=="text")
            replies=[m for m in msgs if m["role"]=="tool"]
            require([r["tool_call_id"] for r in replies]==s.ids,"tool replay")
            s.paired=len(replies)
            answer=None
            if "柱状图" in prompt:
                image=next(p["image_url"]["url"] for p in parts if p["type"]=="image_url")
                img=Image.open(io.BytesIO(base64.b64decode(image.split(",")[1]))).convert("L")
                heights=[sum(img.getpixel(((2*i+1)*img.width//10,y))<150 for y in range(img.height)) for i in range(5)]
                answer=str(1+heights.index(max(heights)))
            elif not replies:
                if "sku" in prompt:
                    action=shell("import csv; a=list(csv.DictReader(open('attachments/1.csv'))); b=list(csv.DictReader(open('attachments/2.csv'))); print(sum(int(x['count'])*int(y['price']) for x in a for y in b if x['sku']==y['sku']))")
                else:
                    values=list(map(int,re.search(r"\d+(?:,\d+){4}",prompt)[0].split(",")))
                    if "sorted.csv" in prompt:
                        action=shell("a=','.join(map(str,sorted("+repr(values)+"))); open('outputs/sorted.csv','w').write(a); print(a)")
                    else:
                        action=shell("print(sum(x*x for x in "+repr(values)+"))")
            else:
                raw=replies[0]["content"]
                require("Process exited with code 0" in raw,"execution")
                answer=raw.partition("Output:\n")[2].strip()
            msg=dict(role="assistant",content=answer)
            if answer is None:
                msg["tool_calls"]=[action]
                s.ids.append(action["id"])
            data=dict(choices=[dict(message=msg,finish_reason="stop" if answer is not None else "tool_calls")])
            self.send_response(200)
        except Exception as e:
            s.error=type(e).__name__
            self.send_response(400)
            data={}
        out=json.dumps(data).encode()
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(out)))
        self.end_headers()
        self.wfile.write(out)

def trial(exe,group,seed,split):
    q,files,expected=fixture(group,seed)
    start=time.monotonic()
    row=dict(group=group,seed=seed,split=split,passed=False)
    with tempfile.TemporaryDirectory(prefix="本地验收-") as tmp,http.server.ThreadingHTTPServer(("127.0.0.1",0),Responder) as s:
        s.ids,s.files,s.error,s.requests,s.paired=[],{},None,0,0
        s.key=secrets.token_hex(22)
        url=f"http://127.0.0.1:{s.server_port}"
        for i,(name,content) in enumerate(files,1):
            path=f"/{name}?signature="+secrets.token_hex(18)
            s.files[path]=content
            q+="\n"+("!" if name.endswith("png") else "")+f"[附件 {i}]({url+path})"
        env={k:v for k,v in os.environ.items() if "PROXY" not in k.upper() and k.upper() not in (
             "DEEPSEEK_API_KEY","HB_DEEPSEEK_SEARCH_KEY","TAVILY_API_KEY","FIRECRAWL_API_KEY","HB_COOKIE_FILE","COURSE_WEB_SESSION")}
        env.update(HB_TAVILY_CLI="0",HB_PYPI="0")
        threading.Thread(target=s.serve_forever,args=(0.05,),daemon=True).start()
        try:
            proc=subprocess.run([exe,"--baseurl",url+"/v1","--key",s.key,"prompt",q],cwd=tmp,
                                env=env,timeout=100,capture_output=True)
            require(proc.returncode==0 and not s.error,"exit")
            data=json.loads(re.fullmatch(rb"<hb_result>(.+)</hb_result>\s*",proc.stdout)[1])
            trace=Path(data["trace"]).read_text("utf8")
            rows=[json.loads(line) for line in trace.splitlines()]
            calls=[r for r in rows if r["role"]=="tool"]
            stats=[json.loads(r["content"]) for r in rows if r.get("source")=="chat/completions"]
            require(len(s.ids)==s.paired==len(calls) and len(stats)==s.requests and s.key not in trace,"trace")
            require(data["answer"]==expected,"answer")
            require(len(data["outputs"])==int(group=="artifact"),"count")
            if group=="artifact":
                file=Path(data["outputs"][0]["path"])
                require(file.name=="sorted.csv" and file.read_text("utf8").strip()==expected,"artifact")
            row.update(passed=True, requests=s.requests,tools=len(calls),paired=s.paired,
                       before=stats[0]["raw_bytes"],after=stats[0]["sent_bytes"])
        except Exception as e:
            row["error"]=s.error or (str(e) if isinstance(e,AssertionError) else type(e).__name__)
        finally:s.shutdown()
    row["ms"]=round((time.monotonic()-start)*1000)
    return row

if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--exe",type=Path,default=ROOT/"交付/CourseAgent/agent.exe")
    p.add_argument("--seed",type=int,default=20261225)
    opt=p.parse_args()
    exe=opt.exe.resolve(strict=True)
    results=[]
    for i in range(20):
        row=trial(exe,GROUPS[i%5],opt.seed+i,"dev" if i<10 else "holdout")
        print("PASS" if row["passed"] else "FAIL",row["split"],row["group"],row.get("error",""),flush=True)
        results.append(row)
    metrics=dict(passed=sum(r["passed"] for r in results),count=len(results),
                 median_ms=statistics.median(r["ms"] for r in results),
                 tools=sum(r.get("tools",0) for r in results),paired=sum(r.get("paired",0) for r in results))
    (HERE/"reports/bench.json").write_text(json.dumps(dict(mode="offline_scripted_provider",summary=metrics,
         exe_sha256=hashlib.sha256(exe.read_bytes()).hexdigest(),results=results),indent=2)+"\n",encoding="utf8")
    print(metrics)
    if metrics["passed"]!=len(results):sys.exit(1)

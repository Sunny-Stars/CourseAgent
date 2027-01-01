"""Scripted model. Real public internet. Never contact a leaderboard or model service."""
from pathlib import Path
import acceptance as a, json,os,re,zipfile
from trace_report import render
from datetime import datetime
out=a.HERE.parent/"runs"/"web-skills"/datetime.now().strftime("%Y%m%d-%H%M%S")
out.mkdir(parents=True)
print(out,flush=True)
calls=[
 ("skills_read",dict(package="open-deep-research")),
 ("skills_read",dict(package="tavily-search")),
 ("web_search",dict(query="site:iana.org example domains documentation",limit=3)),
 ("skills_read",dict(package="tavily-research")),
 ("skills_read",dict(package="crawl4ai")),
 ("fetch_url",dict(url="https://www.iana.org/help/example-domains",mode="crawl4ai")),
 ("skills_read",dict(package="playwright")),
 ("fetch_url",dict(url="https://www.iana.org/help/example-domains",mode="browser",selector="h1")),
]
import sys
dynamic="--dynamic" in sys.argv
if dynamic:
    calls.append(("fetch_url",dict(url="https://quotes.toscrape.com/js/",mode="browser",selector=".quote .author")))
outcomes=[]
def route(s,b):
    results=[m for m in b["messages"] if m["role"]=="tool"]
    s.results=results
    n=len(results)
    if n:
        page=json.loads(results[-1]["content"].split("Output:\n")[-1])
        name,args=calls[n-1]
        if name=="skills_read":ok="name: "+args["package"] in page.get("contents","")
        elif args.get("selector")==".quote .author":ok=page.get("via")=="browser" and bool(page.get("text","").strip())
        elif name=="web_search":ok=page.get("via")=="tavily" and any("iana.org/" in x["url"] for x in page.get("results",[]))
        else:ok=page.get("via")==args["mode"] and "example domain" in (page.get("text","")+" "+page.get("title","")).lower() and ("example.com" in page.get("text","") if args["mode"]=="crawl4ai" else page.get("text","").strip()==page.get("title"))
        outcomes.append(dict(tool=name,mode=args.get("mode",args.get("package","tavily")),ok=bool(ok),elapsed_ms=page.get("elapsed_ms"),error=page.get("error")))
        print(outcomes[-1],flush=True)
    if n==8:s.title=page.get("text","")[:80]
    s.answer="网页标题为 "+s.title+("。动态页面首位作者为 "+page.get("text","")[:80] if dynamic else "") if n==len(calls) and all(x["ok"] for x in outcomes) else "检查未通过"
    msg=dict(role="assistant",content=s.answer)
    if n<len(calls):
        name,args=calls[n]
        t=a.tool(name,**args)
        s.actions.append(t)
        msg.update(content=None,tool_calls=[t])
    return dict(choices=[dict(message=msg,finish_reason="tool_calls" if n<len(calls) else "stop")])
verify=a.verify
def record(child,s):
    stats=verify(child,s)
    raw=Path(json.loads(child.stdout.decode().strip()[11:-12])["trace"]).read_bytes()
    assert not re.search(rb'tvly-[a-zA-Z0-9_-]{12,}|Bearer [a-zA-Z0-9_-]{10,}|sk-[A-Za-z0-9]{20,}',raw)
    for k in ("HB_WEB_HOST","TAVILY_API_KEY","DEEPSEEK_API_KEY"):
        if os.getenv(k):assert os.environ[k].encode() not in raw
    path=out/"trace.jsonl"
    path.write_bytes(raw)
    render(path,out/"trace.html")
    return stats
a.EXE=a.HERE.parent/'交付/CourseAgent/agent.exe'
a.respond=route
a.verify=record
stats=a.run("plain",live_web=True,question="联网工具验收（脚本网关）。搜索 IANA 的示例域名说明，用正文提取和浏览器分别读取 https://www.iana.org/help/example-domains，返回页面标题。"+("另核对 quotes.toscrape.com/js/ 动态生成的首位作者。" if dynamic else ""))
(out/"results.json").write_text(json.dumps(dict(scripted_model=True,real_web=True,steps=outcomes,stats=stats),ensure_ascii=False,indent=2),"utf8")
with zipfile.ZipFile(out/"trace.zip","w",zipfile.ZIP_DEFLATED) as z:
    for name in ("trace.jsonl","trace.html","results.json"):z.write(out/name,name)
assert len(outcomes)==len(calls) and all(x["ok"] for x in outcomes)


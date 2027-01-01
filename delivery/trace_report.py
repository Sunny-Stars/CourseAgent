"""Validate one course trace and write an offline, escaped HTML replay."""
from html import escape
import json
from pathlib import Path
import sys

def render(source, output):
    if source.stat().st_size>4*1024*1024 or output.suffix.lower()!=".html" or source.resolve()==output.resolve():
        raise ValueError("输入大小或输出文件无效")
    rows=[json.loads(s) for s in source.read_text("utf-8").splitlines()]
    if not rows: raise ValueError("空轨迹")
    events=[]
    ids=[]
    requests=tools=before=after=0
    for i,r in enumerate(rows):
        if r["seq"]!=i or r["turn"] not in (0,1) or not isinstance(r["time"],int):
            raise ValueError(f"第 {i+1} 行编号或时间不合法")
        role=r["role"]
        title={"context":"上下文","system":"系统提示","user":"题目","assistant":"模型回复","tool":"工具执行"}[role]
        text=r.get("content","")
        if role=="context" and r.get("source")=="chat/completions":
            stats=json.loads(text)
            requests+=1
            before+=stats["raw_bytes"]
            after+=stats["sent_bytes"]
            ids.extend(stats["calls"])
            title=f"请求 {requests} · {stats['elapsed_ms']} ms · {stats['sent_bytes']:,} 字节"
            if stats.get("rejected"):
                title+=" · 回复被拦截"
            text=json.dumps(stats,ensure_ascii=False,indent=2)
        if role=="context" and r.get("source")=="tool_selection_retry":
            title="工具请求被拒绝 · 重新选择工具"
            text=json.dumps(json.loads(text),ensure_ascii=False,indent=2)
        if role=="context" and r.get("source")=="answer_repair":
            title="重新请求最终答案 · 工具已关闭"
            text=json.dumps(json.loads(text),ensure_ascii=False,indent=2)
        if role=="context" and r.get("source")=="skill_activation":
            entry=json.loads(text)
            title="按需加载技能 · "+entry["name"]+" · "+entry["reason"]
            text=entry["content"]
        if role=="context" and r.get("source") in ("evidence_state","media_projection"):
            title="证据状态" if r["source"]=="evidence_state" else "附件筛选"
            text=json.dumps(json.loads(text),ensure_ascii=False,indent=2)
        if role=="context" and r.get("source") in ("evidence_recheck","evidence_audit"):
            detail=json.loads(text)
            title="证据复核 · 回到查证" if r["source"]=="evidence_recheck" else "证据复核 · 记录检查结果"
            text=json.dumps(detail,ensure_ascii=False,indent=2)
        if role=="context" and r.get("source")=="evidence_review":
            detail=json.loads(text)
            action={"focus":"本轮优先使用已有资料","compare":"核对相似候选","overlap":"核对重复来源","read":"建议读取原文","verify":"核对证据","evaluate":"继续评估","final":"收尾"}[detail["action"]]
            title=f"证据检查 · {action} · 新链接 {detail['fresh']} · 已读 {detail['pages']} 页"
            text=json.dumps(detail,ensure_ascii=False,indent=2)
        if role=="context" and r.get("source")=="submission_check":
            title="提交前检查 · 工具协议与答案格式"
            text=json.dumps(json.loads(text),ensure_ascii=False,indent=2)
        if role=="assistant" and not text:
            title="模型请求调用工具"
        if role=="tool":
            tools+=1
            if not ids or ids[0][1]!=r["name"] or not isinstance(r["arguments"],dict):
                raise ValueError(f"第 {i+1} 行未找到匹配的工具请求")
            call_id,name=ids.pop(0)
            title=f"{name} · {r['end_time']-r['time']} ms"
            text=json.dumps(dict(id=call_id,arguments=r["arguments"]),ensure_ascii=False,indent=2)+"\n\n"+str(r["result"])
        delta=(r["time"]-rows[0]["time"])/1000
        events.append('<details '+('open' if role=="user" or i==len(rows)-1 else '')+'><summary><span>'+
                      f"{delta:.2f} s</span> "+escape(title)+'</summary><pre>'+escape(text)+'</pre></details>')
    if not requests or ids:raise ValueError("缺少请求或未回传所有工具结果")
    html="""<!doctype html><html lang=zh-CN><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>CourseAgent 轨迹回放</title><style>
body{font:16px/1.65 system-ui,sans-serif;color:#102d3b;background:#f2f5f3;max-width:960px;margin:4em auto;padding:0 1em}
small{letter-spacing:2px;color:#047660}h1{margin:.2em 0}header{padding-bottom:1em}details{margin:.6em 0;border:1px solid #d5e1df;border-radius:10px;background:white}
summary{padding:12px 16px;cursor:pointer;font-weight:600}span{float:right;font-weight:400;color:#47707a;font-variant-numeric:tabular-nums}
pre{border-top:1px solid #e9eeee;padding:16px;white-space:pre-wrap;overflow-wrap:anywhere;margin:0;line-height:1.6}
</style><header><small>COURSEAGENT / LOCAL TRACE</small><h1>单题执行记录</h1>"""
    html+=f"共 {requests} 次模型请求，{tools} 次工具调用。请求体累计由 {before:,} 字节变为 {after:,} 字节。"
    html+="</header>"+"".join(events)+"<p>仅供本地核对。分享前请检查题目和工具内容。正式记录以课程网关为准。</p></html>"
    output.write_text(html,encoding="utf8")
    print(output)

if __name__=="__main__":
    if len(sys.argv) not in (2,3):raise SystemExit("trace_report.py <trace.jsonl> [report.html]")
    src=Path(sys.argv[1]).resolve(strict=True)
    render(src,Path(sys.argv[2]) if len(sys.argv)>2 else src.with_suffix(".html"))

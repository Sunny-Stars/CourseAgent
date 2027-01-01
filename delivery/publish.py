"""Export a source overlay and an offline verification report, never the development workspace."""
from html import escape
import json
import os
import re
import zipfile
from build import ROOT, HERE, OUT, APP, REPO, sha

def report(name):
    return json.loads((HERE/"reports"/(name+".json")).read_text("utf-8"))

def source():
    files=[]
    for name in ["delivery/README.md","delivery/USAGE.md","delivery/package-lock.json","delivery/package.json",
                 "delivery/tsconfig.json","lab/m2/build.cmd","lab/m4/verify.py","lab/m5/windows-coding.args.json",
                 "lab/m5/skills/.gitattributes","lab/m5/skills/skills.lock.json","lab/m5/skills/pack.py"]:
        files.append(ROOT/name)
    files.extend(HERE.glob("*.py"))
    files.extend(HERE/name for name in ("check_web_skills.mjs","test_host.mjs","web-terminal.cmd"))
    files.extend((HERE/"training").glob("*.mjs"))
    files.append(HERE/"training"/"split.json")
    files.extend((HERE/"src").glob("*.rs"))
    files.extend((ROOT/"lab/m5/web/crawl4ai_html2text").glob("*.py"))
    for group in ["delivery/src","delivery/tests","lab/m5/web","lab/m5/runtime"]:
        for pattern in ["*.ts","*.py","package.json","package-lock.json","tsconfig.json","tests/*.ts"]:
            files.extend((ROOT/group).glob(pattern))
    for group in ["catalog","licenses"]:
        files.extend(f for f in (ROOT/"lab/m5/skills"/group).rglob("*") if f.suffix in (".txt",".md"))
    files.append(ROOT/"lab/m5/verify_coding.py")
    files.append(ROOT/"lab/m5/skills/verify_skills.py")
    files.extend((ROOT/"lab/m5/planning").glob("*.py"))
    files.extend((ROOT/"lab/m5/planning").glob("*.ts"))
    files.append(ROOT/"lab/m5/planning/package.json")
    overlay=["config/src/thread_config/remote.rs","core/config.schema.json","core/src/client.rs",
        "core/src/config/mod.rs","core/src/skills.rs","core/src/client/course_chat.rs",
        "core/src/client/course_chat/control.rs","core/src/client/course_chat/plan.md",
        "ext/skills/src/host_service.rs","model-provider-info/src/lib.rs",
        "model-provider-info/src/model_provider_info_tests.rs","model-provider/src/provider.rs",
        "models-manager/src/model_info.rs"]
    entries=[(p,p.relative_to(ROOT).as_posix()) for p in sorted(set(files))]
    entries.extend((REPO/"codex-rs"/rel,"overlay/codex-dev/codex-rs/"+rel) for rel in overlay)
    entries.extend((REPO/n,"licenses/codex-"+n+".txt") for n in ("NOTICE","LICENSE"))
    out=OUT/"CourseAgent-source.zip"
    with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED,compresslevel=6) as z:
        z.writestr("README.md","请先阅读 [开发说明](delivery/README.md)。本包只含改造代码和构建资料，直接使用请解压独立的 Windows 运行包。\n")
        for path,name in entries:
            if not path.resolve().is_relative_to(ROOT) or path.is_symlink():raise ValueError(name)
            z.write(path,name)
        z.writestr("delivery/reports/.gitkeep","")
    with zipfile.ZipFile(out) as z:
        if z.testzip(): raise ValueError("source ZIP")
    return out

def audit():
    exe=sha(APP/"agent.exe")
    records={name:report(name) for name in ["acceptance","bench","public","packages","extracted","slow","answers"]}
    if not all(x["exe_sha256"]==exe for x in records.values()):raise ValueError("outdated tests")
    answers=records["answers"]
    for folder in [HERE/"src", APP/"app/src"]:
        if answers["adapter"]!={p.name:sha(p) for p in folder.glob("*.ts")}:
            raise ValueError("answer checks used a different adapter")
    expected=[("repeat","blocked",3),("active","repaired",3),("transient","repaired",4),("native","repaired",3),("short","blocked",2)]
    actual=[(c["case"],c["outcome"],c["requests"]) for c in answers["cases"]]
    replay=[("web-01","unchanged",2)]+[(f"web-{i:02}","repaired",3) for i in range(2,9)]
    expected.append(("unknown","repaired",3))
    expected.insert(0,("shape","repaired",3))
    expected.insert(1,("double_pipe","repaired",3))
    if actual not in (expected,replay+expected):raise ValueError("answer regression")
    replay_text=("本次离线回放了 8 条网页题的末轮文本。7 条 DSML 调用均被拦截，1 条普通回复正常保留。"
                 if actual==replay+expected else "本次只使用合成的协议样例。")
    package=OUT/"CourseAgent-Windows-x64.zip"
    if sha(package)!=records["extracted"]["zip_sha256"]:raise ValueError("outdated package check")
    cases=records["acceptance"]["cases"]
    if len(cases)!=30 or not all(c.get("paired")==c.get("calls") for c in cases):raise ValueError("acceptance")
    if [(c["case"],c["calls"]) for c in cases[-3:]]!=[("progressive",2),("continuation",13),("slow_shell",2)]:
        raise ValueError("progressive disclosure")
    if not any(c["case"]=="terminal_isolation" and c["calls"]==2 for c in cases):
        raise ValueError("missing session isolation")
    for suite,n in [("web",7),("runtime",7),("skills",12)]:
        result=report(suite+"-regression")
        if len(result["cases"])!=n or result["binary_sha256"]!=sha(APP/"bin/codex.exe"):raise ValueError(suite)
    slow=records["slow"]["cases"]
    if [(row["case"],row["requests"],row["exit_code"]) for row in slow]!=[
            ("slow",7,0),("transient",3,0),("denied",2,1),("repeated",3,1)]:
        raise ValueError("gateway recovery")
    probe=slow[0]
    if probe["paired"]!=13 or probe["elapsed_seconds"]>=165 or not probe["heartbeat_lines"]:
        raise ValueError("slow gateway")
    suites=[("runtime",7),("web",39),("protocol",127)]
    tests=sum(n for _,n in suites)
    registry=APP/"lab/m5/skills/skills.lock.json"
    skills=json.loads(registry.read_text("utf8"))["packages"]
    if sha(registry)!=sha(ROOT/"lab/m5/skills/skills.lock.json"):
        raise ValueError("skill registry mismatch")
    for name,package_info in skills.items():
        for rel,item in package_info["files"].items():
            file=registry.parent/"catalog"/name/rel
            if sha(file)!=item["sha256"] or sha(file)!=sha(ROOT/"lab/m5/skills/catalog"/name/rel):
                raise ValueError("skill mismatch: "+name)
    for suite,n in suites:
        data=(HERE/"reports"/(suite+".log")).read_text("utf-8")
        if not (f"pass {n}" in data and "fail 0" in data):raise ValueError(suite)
    bench=records["bench"]
    if not all(r["passed"] for r in bench["results"]) or len(bench["results"])!=20:raise ValueError("bench")
    public=records["public"]["cases"][0]
    pip=records["packages"]["cases"][0]
    if not all(x["calls"]==x["paired"]==3 for x in [public,pip]):raise ValueError("provider")
    src=source()
    for archive in [package,src]:
        with zipfile.ZipFile(archive) as z:
            prefix="CourseAgent/app/src/" if archive==package else "delivery/src/"
            for filename in answers["adapter"]:
                if z.read(prefix+filename)!=(HERE/"src"/filename).read_bytes():
                    raise ValueError("stale archive adapter "+filename)
            for name in z.namelist():
                if name.lower().endswith((".pdb",".jsonl","probe.json","config.local.json","direct_url.json",".env","session.bin")):
                    raise ValueError(name)
                if name.lower().endswith((".ts",".js",".md",".rs",".cmd",".json",".py",".txt",".html")):
                    data=z.read(name)
                    if any(v and v.encode() in data for v in (os.getenv("DEEPSEEK_API_KEY"),
                            os.getenv("HB_DEEPSEEK_SEARCH_KEY"),os.getenv("TAVILY_API_KEY"),os.getenv("FIRECRAWL_API_KEY"))):
                        raise ValueError("credential in "+name)
    (OUT/"SHA256SUMS").write_text("".join(sha(p)+"  "+p.name+"\n" for p in [package,src]),encoding="ascii")
    labels=["简单问答","Unicode","引号与空格","换行与特殊字符","标记转义","执行 Python","编写并修复代码",
        "读取 CSV","关联两张表","交付文件","图片输入","PDF 预览","图表与 CSV","动态读取技能","凭据隔离",
        "阻止受限地址","重复失败收尾","连续失败收尾","长结果裁剪","认证代理与临时 CA","非法模型地址",
        "网关拒绝请求","模型回复不完整","工具 ID 重复","调用次数超限","产物过大","附件不可用",
        "简介、正文和参考页分层读取","超过旧版 12 轮后正常收尾","长命令分段等待及原会话取回"]
    rows="".join(f"<tr><td>{i+1:02}</td><td>{label}</td><td>{'按预期拒绝' if c['expected_rejection'] else '通过'}</td>"
                 f"<td>{c.get('requests','—')}</td><td>{c.get('calls','—')}</td><td>{c['elapsed_ms']/1000:.2f} s</td></tr>"
                 for i,(label,c) in enumerate(zip(labels,cases)))
    title="CourseAgent · "+OUT.name if OUT.parent==ROOT/"交付" else "CourseAgent · 交付验收"
    summary=bench["summary"]
    shrink=100*(1-public['after']/public['before'])
    html="""<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><title>CourseAgent · 交付验收</title>
<style>
body{background:#f2f5f6;color:#1c3441;font:16px/1.75 system-ui,'Microsoft YaHei';margin:0}
main{max-width:960px;margin:3rem auto;padding:0 1rem}
small{letter-spacing:2px;color:#176958;font-weight:600}h1{font-size:2.25rem;line-height:1.2;margin:12px 0}h2{font-size:1.25rem;margin:0 0 8px}
section,details{border-radius:14px;background:white;border:1px solid #dfebea;margin:14px 0;padding:22px;overflow:auto}
header{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));margin-top:22px}
article{padding:16px;background:#10374a;color:#dcebee;border-radius:12px}strong{font-size:1.8rem;display:block;color:#88f0ce}
summary{cursor:pointer;font-size:1.1rem;font-weight:600}table{border-collapse:collapse;width:100%;font-size:.9rem;white-space:nowrap}
th,td{text-align:left;border-bottom:1px solid #e0eae9;padding:7px 12px}td:nth-child(3){color:#007652}
a{color:#005d79}code{word-break:break-all;color:#2b5266}footer{font-size:.8rem;margin:15px}p{margin:8px 0}
</style><main><small>COURSEAGENT　/　WINDOWS X64　/　证据核验修订版</small>"""
    html+=f"""<h1>{title}</h1>本轮使用本机模拟网关，没有调用付费模型或提交课程榜单。通过流程测试不能证明真实答题准确率提高。
<header><article><strong>30 / 30</strong>程序级场景</article><article><strong>20 / 20</strong>合成题流程</article>
<article><strong>{tests} / {tests}</strong>TypeScript 测试</article><article><strong>26 / 26</strong>历史工具与技能回归</article></header>
<section><h2>证据核验修订</h2>检索可附带缓存原文摘录，保留简单网页表格行列。核验按对象、年份和字段匹配，提示缺少年份、数据口径和作品日期证据。大表最后一轮保留缺失和冲突位置，图片需要外部信息时预留检索机会。结构化序列仅在可无损还原字段值时压缩。离线回归检验程序行为，不能据此推算真实答题准确率。</section>
<section><h2>检索与提交检查</h2>识别带运行时间的检索结果，提示先核对已有证据。未注册工具会被拦截并尝试请求最终答案，短文本输出按题目指定的分隔符整理。另测了未知工具名，不执行该调用。</section>
<section><h2>最终答案保护</h2>{replay_text}
<p>测试运行交付版程序，以随机数作为合成任务的工具结果，在本机模拟网关返回异常文本。补问时保留原题和工具结果，移除调用历史和工具声明。只有模拟网关重新给出的答案进入输出。没有重复执行工具。</p>
<p>另测了工具开启时误发文本、503 恢复后误发文本、收尾时仍发结构化调用、连续两次异常及时间不足。后两种情况按预期中止，标准输出为空。测试检验提交内容，不判断真实题目的答案是否正确。</p></section>
<section><h2>单题 180 秒的慢响应复测</h2>本地模拟网关按顺序完成 5 次模型请求、回传 13 条工具结果，然后故意挂起第 6 次请求。程序保留已有证据，关闭工具，第 7 次请求取得模拟答案，耗时 {probe['elapsed_seconds']:.2f} 秒。期间输出 {probe['heartbeat_lines']} 条进度，未重复执行工具。
<p>HTTP 503 单次故障可恢复，403 不重试，连续 503 在一次恢复后停止。另用 12 秒真实命令验证分段等待。该结果仅验证本地故障处理，不能保证平台持续故障时仍可交卷。</p></section>
<section><h2>网页证据与检索服务</h2>新增可选的 DeepSeek 搜索和提取，搜索副本按题缓存，模型能按来源编号读取指定段落。网页支持提取公开标题、作者、日期和简介，并保留同一表单里的多篇文章。
<p>交付验收使用本机模拟响应。独立的盲测报告记录修订前两版在真实模型上的表现，两组结果分开统计。</p></section>
<section><h2>技能如何按需加载</h2>首轮先提供通用工具和 {len(skills)} 项技能简介。模型可以直接作答，或跳过目录调用，按需读取正文和参考页。
<p><a href="联网技能轨迹.html">查看五项新增技能的离线加载验证</a>。本地模拟网关按顺序请求技能正文，真实做题时模型可自行读取，程序也会依据检索结果按需加载已校验的技能摘录。新加的字段核验技能在检索出现缺口时按需加载。标题和附近词只用来定位段落，不能证明数值。</p><p><a href="技能加载轨迹.html">打开合成任务的分层加载轨迹</a>。本例由测试网关选定浏览器技能。轨迹记录了两次真实技能读取，其他技能的正文未进入模型请求。</p></section>
<section><h2>解压验证</h2>运行包解压后移除了 PATH 中的系统 Python 和 Node 路径，完成沙箱执行、调用回传和轨迹生成。已核对 {records['extracted']['verified_files']:,} 个文件的 SHA-256。</section>
<section><h2>历史联网记录</h2>以下来自此前版本。本轮没有复测在线搜索和浏览器。
<p>此前记录的 Tavily 搜索、按来源编号直读、Tavily 提取共 3 次工具调用，均已配对回传。读取的原文为 <a href="{escape(public['url'])}">IANA 官网</a>。该次历史测试中，网关将首个请求体从 {public['before']:,} 缩至 {public['after']:,} 字节，降低约 {shrink:.1f}%。这仅反映该样例转发前后的字节数。</p>
<p>此前的 PyPI 测试已在单题虚拟环境下载、安装并验证 packaging 25.0。该次验收对 Firecrawl 只进行了模拟响应验证。</p></section>
<section><h2>如何看待这些数字</h2>合成题分为开发组和保留组，各 10 道，涵盖计算、表格关联、图片、PDF 和生成文件。两组共 {summary['paired']} 次工具回传，单题耗时中位数 {summary['median_ms']/1000:.2f} 秒。测试脚本决定工具调用并读取结果，不能据此估计大模型准确率和正式分数。
<p>表格核验区分可对齐的数据、需要回看原文的线索和来源冲突。出现证据缺口时由模型决定是否补查，最后一次请求仍可用于交卷。</p></section>
<details><summary>查看 30 项验收明细</summary><table><tr><th>编号</th><th>项目</th><th>结果</th><th>请求</th><th>工具</th><th>耗时</th></tr>{rows}</table></details>
<section><h2>本机使用</h2>打开 CourseAgent 目录，双击「自检.cmd」。接入 Runner 只需指向该目录的 agent.exe。请保留整个目录。
<p><a href="CourseAgent/README.md">使用说明</a>　<a href="自检轨迹.html">查看离线自检轨迹</a>　<a href="https://bench.ainami.tech:3072/#docs/agent">接入协议</a></p></section>
<footer>运行包 SHA-256　<code>{records['extracted']['zip_sha256']}</code></footer></main></html>"""
    if OUT.name=="候选版-跨期核验":
        html=html.replace("证据核验修订版","跨期核验候选版").replace(
            "<section><h2>证据核验修订</h2>",
            "<section><h2>跨期核验与网页读取</h2>表格按对象和期间区分行，按列核对月份。遇到时间冲突时保留来源编号，提示模型对照活动专页。长网页扩大本地检索范围，回传仍限制长度。<p>验收表采用串行复测结果。并行运行时一次长命令没有在首次轮询时取回，串行复测通过。真实新题正确率仍需另测。</p></section><section><h2>证据核验修订</h2>")
    (OUT/"验收报告.html").write_text(html,encoding="utf8")
    (OUT/"自检轨迹.html").write_bytes((HERE/"reports/selfcheck.html").read_bytes())
    (OUT/"联网技能轨迹.html").write_bytes((HERE/"reports/web-skills.html").read_bytes())
    (OUT/"技能加载轨迹.html").write_bytes((HERE/"reports/progressive.html").read_bytes())
    print("PASS",summary,package.stat().st_size,src.stat().st_size)
if __name__=="__main__":audit()

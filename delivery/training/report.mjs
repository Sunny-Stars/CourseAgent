import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {root} from "./samples.mjs";
const dir=join(root,"runs/evidence-training");
const read=file=>JSON.parse(readFileSync(join(dir,file),"utf8"));
const train=read("fit.json"),raw=read("validation.json"),r=read("deployed.json"),drill=read("table-drills.json");
const pct=x=>x===null?"—":(100*x).toFixed(1)+"%";
const delta=(x,y)=>((y-x)>0?"+":"")+((y-x)*100).toFixed(1);
const safe=x=>String(x).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
function table(labels,rows){
  return "<div class=scroll><table><thead><tr>"+labels.map(s=>"<th>"+safe(s)+"</th>").join("")+"</tr></thead><tbody>"+rows.map(row=>"<tr>"+row.map(c=>"<td>"+safe(c)+"</td>").join("")+"</tr>").join("")+"</tbody></table></div>";
}
const compare=r.metrics.all;
const change=compare.changes.filter(c=>c.before[1]!==c.after[1]);
const tags={chain:"多步检索",visual:"看图查证",table:"复杂表格"};
const labels={all:"综合标记",direct:"参考网址",anchors:"参考答案片段",first:"仅首次搜索批次",...tags};
const m=compare.before,n=compare.after;
const cards=[["本地历史题",train.counts.questions+raw.counts.questions+" 道"],["有效训练题",train.counts.contrastQuestions+" 道"],["配对样本",train.counts.pairs.toLocaleString("en-US")+" 对"],["可评估留出题",n.n+" 道"]];
const page='<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\'">'+
'<title>CourseAgent · 证据排序训练</title><style>'+
'body{background:#f2f5f5;color:#132f3c;font:16px/1.7 system-ui,"Microsoft YaHei";max-width:1100px;margin:30px auto;padding:0 18px}section,header{padding:22px 26px;background:white;margin:14px 0;border-radius:12px}header{background:#123543;color:#fff}h1,h2,h3{margin:.2em 0 .55em;line-height:1.3}h1{font-size:30px}h2{font-size:22px}header small{color:#a1dfd4;letter-spacing:.12em}p{margin:10px 0}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin:18px 0 0}.cards div{border-top:1px solid #547582;padding-top:10px}.cards b{display:block;font-size:26px}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:15px;font-variant-numeric:tabular-nums}th,td{text-align:left;white-space:nowrap;padding:9px 11px;border-bottom:1px solid #e0e8e6}th{background:#eaf4f1;color:#0e564c}a{color:#056953}summary{cursor:pointer;font-weight:bold}section p{max-width:88ch}b{font-weight:650}code{color:#075047}</style>'+
'<header><small>COURSEAGENT  /  本地训练记录</small><h1>把有用的来源排到前面</h1><p>历史检索结果回放 · 未调用付费模型 · 未提交正式榜单</p><div class=cards>'+cards.map(([k,v])=>'<div>'+k+'<b>'+v+'</b></div>').join("")+'</div></header>'+
'<section><h2>前四条候选的证据命中率从 '+pct(m.hit4)+' 到 '+pct(n.hit4)+'</h2><p>这是来源选择指标。没有让 DeepSeek 再次作答，不能据此推算整题正确率。首次训练后的自由排序让首条命中率下降，交付时保留了原本可用的首选。该决策参考过留出表现，交付结果属于同批复核。</p>'+
table(["规则","首条命中","前四条命中","前四条标记召回","首条相关结果倒数排名"],[["原有筛选",m],["扩大候选范围，按原顺序补齐",r.orderOnly],["首次训练，允许首选变化",raw.metrics.all.after],["交付版，保留可用首选",n]].map(([k,v])=>[k,pct(v.hit1),pct(v.hit4),pct(v.recall4),v.mrr4.toFixed(3)]))+
'<p>扩大候选范围本身贡献了 '+delta(m.hit4,r.orderOnly.hit4)+' 个百分点。使用训练权重后，交付版在扩大候选范围的基础上再提高 '+delta(r.orderOnly.hit4,n.hit4)+' 个百分点。变化集中在 '+change.length+' 道题，不能保证下次新题也有同样增幅。</p></section>'+
'<section><h2>哪些方法有效</h2>'+
table(["切分","有标记题数","可评估批次","原前四","交付前四","百分点变化"],Object.entries(r.metrics).map(([k,v])=>[labels[k],v.before.n,v.before.windows,pct(v.before.hit4),pct(v.after.hit4),delta(v.before.hit4,v.after.hit4)]))+
'<p>每一轮只用当时已出现的候选。找到至少一个标记来源即为命中。先在同一题的不同轮次和版本之间取平均，再逐题等权平均。不同标记统计有重叠。原始网页中出现答案片段可能只是巧合，不能据此确认事实。</p>'+
'<p>例一，酒店优惠题的两场会议需要分别查证。保留原首选后，新增的 S1 给出了其中一场的会务登记信息。另一场仍要单独核对。<a href="../local-exam/ab-2280908111/run/old/02/trace.html">原始 Trace</a></p>'+
'<p>例二，看图查询发行日期时，图上作品和外文资料的词面差距大。原列表只推荐 S4，扩充后能看到含日期线索的 S2。应先核对平台、版本和发行地区。<a href="../local-exam/ab-2280908111/run/old/03/trace.html">原始 Trace</a></p>'+
'<p>复杂表格只有两道具备可比的标记，命中率未变。源表缺失、网页超时、候选里没有证据时，排序不能补全事实。</p></section>'+
'<section><h2>表格错位测试</h2>'+
table(["样本","表格数","列数识别前","列数识别后","两处错位均定位","原表冲突数"],["train","validation"].map(k=>{const a=drill[k];return[k==="train"?"开发":"留出",a.n,a.headersBefore,a.headersAfter,a.detected+" / "+a.swaps,a.controlConflicts];}))+
'<p>'+safe(drill.scope)+' 原有核对逻辑也能识别多种错位。本轮修复集中在多行列名、括号内的分隔符和不同的列顺序表述。</p></section>'+
'<section><h2>训练边界与数据</h2>'+
table(["分组","原题","隔离","保留","有搜索候选","有标记","有正负对照"],[["训练",train.counts],["留出",raw.counts]].map(([k,v])=>[k,v.questions,v.excluded.length,v.available,v.withCandidates,v.labeled,v.contrastQuestions]))+
'<p>按批次拆分并检查题库编号、题干和图片重复。同题的不同版本不会跨组。出现已知答案文件或题库镜像的题整组隔离。留出题中有 6 道未在候选里识别到任何标记，不纳入排序命中率。未命中可能来自缺少候选、参考不全或语义改写。</p>'+
'<p>标记来自公开参考链接匹配，或摘要中的非题干答案片段。表格需同一摘要同时出现行键和其他字段线索。使用有对照的候选学习相对顺序，每道题的总训练权重相同。按历史轮次交叉验证选择正则强度。运行包仅保留 15 个系数和程序逻辑，不含题目、参考答案、Trace 或训练脚本。</p>'+
'<details><summary>查看按题回放明细</summary>'+table(["本地批次","题号","类型","原前四","交付前四","标记召回变化（百分点）"],compare.changes.map(c=>[c.batch,c.id,tags[c.category],pct(c.before[1]),pct(c.after[1]),delta(c.before[3],c.after[3])]))+'</details>'+
'<p><a href="fit.json">拟合与分轮交叉验证</a>　<a href="validation.json">初始留出验证</a>　<a href="deployed.json">交付版排序轨迹</a>　<a href="table-drills.json">错位演练明细</a></p></section></html>';
writeFileSync(join(dir,"index.html"),page);

// Synthetic checks only: a published table acts as BOTH an offline source and
// a control draft. Swap two values and look for the exact disputed cell.
import {cases,root} from "./samples.mjs";
import {researchGrounding} from "../src/grounding.ts";
import {writeFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
const base=join(process.env.LOCALAPPDATA,"CourseAgent");
const backup=join(base,"ab-before-ranking-5b390d15","CourseAgent");
const original=existsSync(join(backup,"SHA256SUMS"))?backup:join(base,"release-647557b0","CourseAgent");
const previous=await import(pathToFileURL(join(original,"app/src/grounding.ts")));
const split=line=>line.slice(1,-1).split(/(?<!\\)\|/).map(s=>s.trim());
const key=s=>s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"");
const present=s=>s&&key(s)&&!/^(nan|n a|na|none|not available|unknown|unavailable|n\/a)$/i.test(s);
const results=[];
for(const partition of ["train","validation"]){
 for(const q of cases(partition).filter(q=>!q.skip&&q.category==="table")){
  const lines=q.gold.split(/\r?\n/).map(s=>s.trim()).filter(s=>s.startsWith("|")&&s.endsWith("|"));
  const headers=split(lines[0]),rows=lines.slice(2).map(split);
  const source={content:JSON.stringify({ok:true,via:"direct",url:"https://fixture.invalid/report",source:"S1",text:q.gold})};
  const params=[q.prompt,false,[{name:"fetch_url"}],[source]];
  const g=researchGrounding(...params);
  const prev=previous.researchGrounding(...params);
  const check=g.assess(q.gold);
  const fixed=check.rowKeyColumns;
  const summary={partition,batch:q.batch,id:q.id,rows:rows.length,declared:headers.length,
    before:prev?.state.columnCount??0,after:g.state.columnCount??0,conflictsOnControl:check.cellsToReview?.filter(c=>c.kind==="conflict").length??0,swaps:0,bothLocated:0,missed:[]};
  for(let col=0;col<headers.length;col++){
   if(fixed.includes(col+1))continue;
   const pair=[];
   for(const [i,row] of rows.entries()){
    if(!present(row[col]))continue;
    if(pair.length&&key(row[col])===key(rows[pair[0]][col]))continue;
    pair.push(i);
    if(pair.length===2)break;
   }
   if(pair.length!==2)continue;
   const [a,b]=pair;
   const candidate=rows.map(row=>row.slice());
   [candidate[a][col],candidate[b][col]]=[candidate[b][col],candidate[a][col]];
   const text=[...lines.slice(0,2),...candidate.map(row=>"| "+row.join(" | ")+" |")].join("\n");
   const flags=g.assess(text).cellsToReview??[];
   summary.swaps++;
   if(pair.every(i=>flags.some(x=>x.kind==="conflict"&&x.row===i+1&&x.column===col+1)))summary.bothLocated++;
   else summary.missed.push({column:col+1,rows:pair.map(i=>i+1)});
  }
  results.push(summary);
 }
}
const summary={scope:"离线模拟，使用各题的标准表格同时作模拟来源和完整草稿。每个可以交换的非键列只交换一对不同值，要求两个坐标都被标记。只测已有明确源表时的核对能力，未实际寻找来源或让模型答题。",results};
for(const part of ["train","validation"]){
 const a=results.filter(x=>x.partition===part);
 const sum=f=>a.reduce((n,r)=>n+Number(f(r)),0);
 summary[part]={n:a.length,headersBefore:sum(r=>r.before===r.declared),headersAfter:sum(r=>r.after===r.declared),
  controlConflicts:sum(r=>r.conflictsOnControl),swaps:sum(r=>r.swaps),detected:sum(r=>r.bothLocated)};
 console.log(part,summary[part]);
}
assert(summary.train.headersAfter>=summary.train.headersBefore);
writeFileSync(join(root,"runs/evidence-training/table-drills.json"),JSON.stringify(summary,null,2)+"\n");

import {cases,examples,root} from "./samples.mjs";
import {compare} from "./fit.mjs";
import {featureNames} from "../src/ranking.ts";
import {weights} from "../src/evidenceWeights.ts";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
const dir=join(root,"runs","evidence-training");
const read=name=>JSON.parse(readFileSync(join(dir,name),"utf8"));
const validation=read("validation.json");
const groups=cases("validation").filter(q=>!q.skip).map(q=>({batch:q.batch,id:q.id,category:q.category,windows:examples(q)}));
const packaged=await import(pathToFileURL(join(root,"交付/CourseAgent/app/src/ranking.ts")));
const shippedWeights=(await import(pathToFileURL(join(root,"交付/CourseAgent/app/src/evidenceWeights.ts")))).weights;
assert.deepEqual(shippedWeights,weights);
let total=0,changed=0;
for(const group of groups){
 for(const t of group.windows){
  const {leads}=packaged.chooseRanked(t.baseline,t.docs,shippedWeights);
  const original=t.baseline.map(x=>x.id),next=leads.map(x=>x.id);
  total++;
  if(original.join()!==next.join())changed++;
  assert(next.every(x=>/^S\d{1,7}$/.test(x)) && next.length===new Set(next).size && next.length<=4);
  assert(!leads.some(x=>t.docs.some(d=>d.failed&&d.id===x.id)));
 }
}
const data={scope:"观察首次评估后增加保留原首选的策略。复用相同留出回放，不是全新模型盲测。统计先在同题不同程序和不同轮次取均值，再对有标记的题等权平均。",total,changed,metrics:{}};
for(const [name,tag,first] of [["all","positive",false],["direct","direct",false],["anchors","anchor",false],["first","positive",true]]){
  const result=compare(groups,weights,tag,first,true);
  assert.deepEqual(result.before,validation.metrics[name].before);
  data.metrics[name]=result;
}
for(const category of ["chain","table","visual"]){
  const part=groups.filter(g=>g.category===category);
  const {before,after}=compare(part,weights,"positive",false,true);
  data.metrics[category]={available:part.length,before,after};
}
const order=featureNames.map(name=>name==="baseline"?8:name==="position"?1:0);
data.orderOnly=compare(groups,order,"positive",false,true).after;
writeFileSync(join(dir,"deployed.json"),JSON.stringify(data,null,2)+"\n");
console.log({total,changed,old:data.metrics.all.before,shipped:data.metrics.all.after,orderOnly:data.orderOnly});
for(const c of ["chain","table","visual"])console.log(c,data.metrics[c].available,data.metrics[c].before.n,data.metrics[c].before.hit4,data.metrics[c].after.hit4);

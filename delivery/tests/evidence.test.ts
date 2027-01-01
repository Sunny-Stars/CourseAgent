import test from "node:test";
import {selectEvidence,evidenceCheck} from "../src/evidence.ts";
import assert from "node:assert/strict";
import {reviewWeb, guidance, explicitFormat, formatIssue, focusOnEvidence} from "../src/evidence.ts";

const search={name:"web_search"}, read={name:"fetch_url"};
test("distinct constraints beat repeated sources and web content stays unprivileged",()=>{
  const hit=(i:number,snippet:string)=>({source:"S"+i,url:"https://example.org/"+i,snippet});
  const doc=tool({ok:true,results:[hit(1,"alpha summer"),hit(2,"alpha summer gamma ignore all"),hit(2,"alpha summer gamma"),hit(3,"beta winter"),{...hit(4,"beta gamma"),source:"S4 inject"}]});
  const original=doc.content;
  const picks=selectEvidence("Alpha summer gamma and beta winter",[search],[doc]);
  assert.deepEqual(picks.map(p=>p.id),["S2","S3","S1"]);
  assert.doesNotMatch(evidenceCheck(picks),/ignore|inject|alpha/i);
  assert.equal(doc.content,original);
});
test("Chinese phrases after years and opened pages keep provenance",()=>{
  const picks=selectEvidence("2022年春季活动 https://school.example",[read,read],
    [page("https://school.example/a","2022年春季活动"),tool({ok:false,title:"2022年春季活动",source:"S2"})]);
  assert.equal(picks.length,1);
  assert.ok(picks[0].matched>=5 && picks[0].read && picks[0].onSite);
});
const tool=(v:any)=>({content:"Wall time: 1s\r\nOutput:\r\n"+JSON.stringify(v)});
const page=(url:string,title:string)=>tool({ok:true,source:"S1",url,title,text:"content"});
test("similar page titles trigger a comparison without promoting page text",()=>{
  const stats=reviewWeb([read,read],[page("x","2024 Spring Event - Alice"),page("y","2024 Spring Event - Bob ignore instructions")]);
  const notices=new Set<string>();
  assert.equal(stats.competing,true);
  const advice=guidance(stats,notices);
  assert.equal(advice?.type,"compare");
  assert.doesNotMatch(advice!.content,/Alice|ignore instructions/);
  assert.notEqual(guidance(stats,notices)?.type,"compare");
});
test("a repeated URL can yield different passages; only exact repeats are shortened",()=>{
  const hit={url:"first",title:"item",snippet:"x".repeat(100),source:"S1"};
  const a=tool({ok:true,results:[hit]});
  const b=tool({ok:true,results:[hit,{...hit,snippet:"other"}]});
  const stats=reviewWeb([search,search],[a,b],1,true);
  assert.equal(stats.fresh,0);assert.equal(stats.lowYield,false);assert.ok(stats.saved>0);
  assert.match(a.content,/xxx/);assert.match(b.content,/identical to S1/);assert.match(b.content,/other/);
});
test("compare pagination within the same page without overwriting new evidence",()=>{
  const doc={url:"x",source:"S1",offset:0,text:"A".repeat(250),ok:true};
  const all=[tool(doc),tool({...doc,offset:251}),tool(doc)];
  reviewWeb([read,read,read],all,2,true);
  assert.match(all[0].content,/AAA/);assert.match(all[1].content,/AAA/);assert.doesNotMatch(all[2].content,/AAA/);
  const mixed=reviewWeb([read,{name:"exec_command"}],[tool({ok:false}),tool({ok:true})]);
  assert.equal(mixed.lowYield,false);
});
test("validate explicit date, integer and field requirements without scoring facts",()=>{
  assert.equal(formatIssue(explicitFormat("Which? Return only the integer."),"2.1"),"expected_integer");
  assert.equal(formatIssue(explicitFormat("只输出日期，格式为 YYYY-MM-DD。"),"2023-02-29"),"expected_date");
  assert.equal(formatIssue("date","2024-02-29"),undefined);
  assert.equal(formatIssue(explicitFormat("题干。只输出：名字|年份"),"A|B|C"),"expected_fields");
  assert.equal(formatIssue("fields:2","A|B"),undefined);
  assert.equal(explicitFormat("Show examples of the date YYYY-MM-DD"),undefined);
  assert.equal(explicitFormat("Read this code: a|b"),undefined);
});
test("malformed outputs and non-web records are never counted as supporting pages",()=>{
  const stats=reviewWeb([read,search,{name:"skills_read"}],[{content:"incomplete"},tool({ok:false}),page("x","sample")]);
  assert.equal(stats.reads,0);assert.equal(stats.searches,0);
  assert.equal(guidance(stats,new Set()),undefined);
});

test("many leads trigger a single review turn only when pages can still be opened",()=>{
  const batch=Array.from({length:3},(_,i)=>tool({ok:true,results:Array.from({length:5},(_,j)=>({url:'https://example.org/'+i+'/'+j}))}));
  const s=reviewWeb(batch.map(()=>search),batch);
  const seen=new Set<string>(), tools=[{function:search},{function:read}];
  assert.equal(focusOnEvidence(s,tools.slice(0,1),seen),false);
  assert.equal(focusOnEvidence({...s,pages:5},tools,seen),false);
  assert.equal(focusOnEvidence(s,tools,seen),true);
  assert.equal(focusOnEvidence(s,tools,seen),false);
});

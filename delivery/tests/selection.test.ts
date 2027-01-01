import test from "node:test";
import assert from "node:assert/strict";
import {reviewWeb,selectEvidence,evidenceCheck} from "../src/evidence.ts";
import {chooseGuide,compactSearch,tableReview,projectFindBatches} from "../src/selection.ts";
const hit=(id:number,title:string)=>({source:"S"+id,title,snippet:"x".repeat(220),url:"https://test.example/"+id});
const result=(...results:ReturnType<typeof hit>[])=>({content:JSON.stringify({ok:true,results})});
const calls=["winter wind","summer rain"].map(query=>({name:"web_search",args:{query}}));
const results=[result(hit(1,"winter wind")),result(hit(2,"summer rain"))];
const state=reviewWeb(calls,results);
const entry={name:"open-deep-research",guide:"Match each claim."};
test("remember two independent search branches",()=>{
 const picks=selectEvidence("winter wind and summer rain",calls,results);
 assert.deepEqual(picks.map(p=>p.branch).sort(),[1,2]);
});
test("skill routed once, explicit reads take precedence",()=>{
 const seen=new Set<string>();
 assert.equal(chooseGuide("",state,calls,[entry],seen,false)?.name,entry.name);
 assert.equal(chooseGuide("",state,calls,[entry],seen,false),undefined);
 assert.equal(chooseGuide("",state,[{name:"skills_read",args:{package:entry.name}}],[entry],new Set(),false),undefined);
});
test("keep important snippets and opened pages intact",()=>{
 const data=[result(...Array.from({length:7},(_,i)=>hit(i,"rain"))),{content:'unchanged'}];
 const lead={id:"S5",newTerms:1,matched:1,read:false,onSite:true};
 assert.ok(compactSearch([{name:"web_search"},{name:"fetch_url"}],data,[lead])>0);
 const hits=JSON.parse(data[0].content).results;
 assert.equal(hits[5].snippet.length,220);
 assert.ok(hits[3].snippet.length<220);
 assert.equal(data[1].content,"unchanged");
});
test("no skill on unrelated simple tasks and no duplicate search guidance during synthesis",()=>{
 assert.equal(chooseGuide("2+2",reviewWeb([],[]),[],[entry],new Set(),false),undefined);
 assert.equal(chooseGuide("",state,calls,[entry],new Set(),true),undefined);
});

test("project only repeated numeric PDF lookups, with recoverable offsets",()=>{
  const prompt="Return a Markdown table with the following columns: Site, Rain.";
  const batch=["Northern Port","West Forest","South Shore","East Wharf"].map(find=>({name:"fetch_url",args:{find}}));
  const input=batch.map(({args:{find}},i)=>({content:"Wall time: 1 seconds\nOutput:\n"+JSON.stringify({
    ok:true,title:"application/pdf",url:"https://source.test/data.pdf",via:"direct",source:"S2",offset:i*4000,
    text:"Units in mm. "+find+" 42,094 13.1 350 $33 42 381.4 ".repeat(104),next_offset:null})}));
  const out=structuredClone(input);
  const packed=projectFindBatches(batch,out,prompt);
  assert.equal(packed.count,3);
  assert(packed.saved>5000);
  assert.deepEqual(input[0],out[0]);
  for(const [i,row] of out.entries()){
    if(!i)continue;
    const a=JSON.parse(input[i].content.split("Output:\n")[1]), b=JSON.parse(row.content.split("Output:\n").at(-1)!);
    assert(a.text.startsWith(b.text) && b.text.includes(batch[i].args.find));
    assert.equal(b.next_offset,b.offset+b.text.length);
  }
  for(const [c,p] of [[batch,"summarise the pages"],[batch.slice(0,2),prompt],[batch.map(()=>batch[0]),prompt]] as const)
    assert.equal(projectFindBatches(c,input,p).saved,0);
  assert.equal(projectFindBatches(batch,input.map(x=>({content:x.content.replace("application/pdf","plain page")})),prompt).saved,0);
});

test("review only clear table structure, ignoring escaped pipes and prose",()=>{
  const prompt="Use one Markdown table with the following columns: Title, Year.";
  const h="| Title | Year |\n| --- | --- |\n";
  assert.equal(tableReview(prompt,h+"| X |")?.issue,"malformed_table");
  assert.equal(tableReview(prompt,h+"| A \\| B | Unknown |")?.issue,undefined);
  assert.equal(tableReview(prompt,"No published items found.")?.issue,undefined);
  assert.equal(tableReview("Explain the syntax of this code",h+"| X |"),undefined);
  assert.equal(tableReview(prompt,"| Title | Year | Extra |\n| --- | --- | --- |\n| A | 2021 | x |")?.issue,"table_columns");
});

test("stored pages are distinguished from snippets and keep their lookup ID",()=>{
  const query="winter wind across the coast";
  const good={...hit(7,"winter wind"),page_available:true};
  const leads=selectEvidence(query,calls.slice(0,1),[result(good)]);
  assert.match(evidenceCheck(leads),/S7 \(cached page\)/);
  assert.doesNotMatch(evidenceCheck(leads),/https:\/\//);
});

test("honor explicit pipe column counts and ordering without treating prose as a spec",()=>{
  const prompt="Use one Markdown table with the columns in this order:\nCity | Census | Change (%)";
  const short="| City | Census |\n| --- | --- |\n| Pine | 103 |";
  assert.equal(tableReview(prompt,short)?.issue,"table_columns");
  const switched="| Census | City | Change (%) |\n| --- | --- | --- |\n| 103 | Pine | 7% |";
  assert.equal(tableReview(prompt,switched)?.issue,"table_order");
  const many="List the options in a Markdown table. Explain city | census | change.";
  assert.equal(tableReview(many,short)?.issue,undefined);
  assert.equal(tableReview("Make one Markdown table. Columns: Location, Values (low, high).",short)?.issue,undefined);
});

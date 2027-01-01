import test from "node:test";
import assert from "node:assert/strict";
import {examples,matcher} from "./samples.mjs";
import {pairs,fit} from "./fit.mjs";
import {chooseRanked} from "../src/ranking.ts";
import {weights} from "../src/evidenceWeights.ts";

const hits=[{title:"Museum East guide",source:"S1",url:"https://east.invalid/visit",snippet:"The east museum visitor guide."},
  {title:"Annual report",source:"S2",url:"https://east.invalid/report",snippet:"Museum East director is Rosa Finch."}];
const search=results=>({name:"web_search",args:{query:"Museum East director"},content:JSON.stringify({ok:true,results})});
const q={prompt:"Who is the Museum East director?",gold:"Rosa Finch",aliases:[],sites:[],category:"chain",runs:[{arm:"single",events:[search(hits),null]}]};
test("substituting a private reference only changes the offline labels",()=>{
  const a=examples(q)[0],b=examples({...q,gold:"different hidden text",sites:["https://east.invalid/visit"]})[0];
  assert.notDeepEqual(a.rows.map(x=>x.positive),b.rows.map(x=>x.positive));
  assert.deepEqual(a.docs,b.docs);
  assert.deepEqual(chooseRanked(a.baseline,a.docs,weights),chooseRanked(b.baseline,b.docs,weights));
});
test("later results cannot alter features or positive labels in the earlier window",()=>{
  const extra={...hits[0],snippet:"Rosa Finch directed the museum"};
  const original=examples(q);
  const later=examples({...q,runs:[{arm:"single",events:[...q.runs[0].events,search([extra]),null]}]});
  assert.equal(later.length,2);
  assert.deepEqual(later[0],original[0]);
  assert.equal(later[1].rows[0].positive,true);
});
test("repetitions within the same task cannot multiply its training weight",()=>{
  const windows=examples(q),x=pairs({windows}),y=pairs({windows:[...windows,...windows]});
  assert.deepEqual(fit([{pairs:x}],.2),fit([{pairs:y}],.2));
  assert.equal(y.length,2);
});
test("table evidence needs a row key and a non-key value in the same fragment",()=>{
  const match=matcher({...q,category:"table",prompt:"Give costs for all locations",gold:"| City | Cost |\n| --- | --- |\n| Bayview | 6800 |",evaluation:{unique_columns:["city"]}});
  assert(!match("",["Bayview","6800 units"]).positive);
  assert(!match("",["Bayview park project"]).positive);
  assert(match("",["Bayview cost 6,800 units"]).positive);
});
test("matching the question itself or a generic yes cannot supply supervision",()=>{
  for(const gold of ["Museum East","yes","No","unknown"]){
    const f=matcher({...q,gold});
    assert.equal(f("",["Museum East yes no unknown"]).positive,false);
  }
});

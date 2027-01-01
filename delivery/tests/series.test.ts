import test from "node:test";
import assert from "node:assert/strict";
import {compactSeries} from "../src/series.ts";

const read={name:"fetch_url"};
const header="Wall time: 0.01 seconds\r\nOutput:\r\n";
const metadata={page:1,pages:1,total:4,per_page:10,sourceid:"dataset A",lastupdated:"2024-11-02"};
const records=[1.25,0,-19.008,Number.MAX_SAFE_INTEGER].map((value,i)=>({
  indicator:{id:"RAIN",value:"Rain  \"daily\"  A"},country:{id:"X",value:"地点"},
  date:"2024-02-"+(29-i),value,unit:i===0?"mm":"cm",version:i<2?"v3":"v2",
  source:"sheet "+i,status:i===2?null:"verified",decimal:3,
}));
const body=JSON.stringify([metadata,records],null,2);
function envelope(text=body,changes:Record<string,unknown>={}) {
  return JSON.stringify({ok:true,url:"https://example.org/observations",source:"S1",offset:0,
    next_offset:null,capped:false,text,links:[],...changes},null,2);
}

test("reconstruct every row and metadata with original ordering, units, precision and provenance",()=>{
  const raw=envelope();
  const results=[{content:raw},{content:header+raw},{content:raw}];
  const calls=[read,read,{name:"web_search"}];
  const {series,saved}=compactSeries(calls,results);
  assert.equal(series,2);
  assert.equal(results[2].content,raw);
  assert.equal(results[1].content,header+results[0].content);
  assert.equal(saved,2*(Buffer.byteLength(raw)-Buffer.byteLength(results[0].content)));
  assert.ok(saved>0);
  const output=JSON.parse(results[0].content);
  assert.equal(results[0].content,envelope(output.text));
  const packed=JSON.parse(output.text);
  assert.deepEqual(packed.metadata,metadata);
  assert.deepEqual(packed.columns,["date","value","unit","version","source","status"]);
  assert.deepEqual(packed.rows.map((row:unknown[])=>({
    ...packed.common,...Object.fromEntries(packed.columns.map((k:string,i:number)=>[k,row[i]])),
  })),records);
  assert.deepEqual(compactSeries(calls,results),{saved:0,series:0});
});

function unchanged(contents:string[]) {
  const results=contents.map(content=>({content}));
  assert.deepEqual(compactSeries(results.map(()=>read),results),{saved:0,series:0});
  assert.deepEqual(results.map(r=>r.content),contents);
}

test("incomplete pages, conflicting metadata, errors and unstructured content stay verbatim",()=>{
  unchanged([
    ...[{ok:false},{offset:1},{next_offset:1200},{capped:true},{truncated:true},{has_more:true},{nextPageToken:"token"}]
      .map(fields=>envelope(body,fields)),
    ...[{page:2},{pages:2},{pages:undefined},{next_page:2},{total:3},{per_page:2},{hasMore:true}]
      .map(fields=>envelope(JSON.stringify([{...metadata,...fields},records]))),
    header+envelope()+"\nImage output for tool call 1",envelope(body.slice(0,-1)),envelope("[]"),
    envelope("Article"),envelope(JSON.stringify(records)),"{",envelope().slice(0,-1),
  ]);
});

test("annual series keep a value per year even if all observations are equal",()=>{
  const sample=records.map((_,i)=>({...records[0],date:String(2010+i)}));
  const result={content:JSON.stringify({ok:true,text:JSON.stringify([metadata,sample])})};
  assert.equal(compactSeries([read],[result]).series,1);
  const packed=JSON.parse(JSON.parse(result.content).text);
  assert.deepEqual(packed.columns,["date","value"]);
  assert.deepEqual(packed.rows,sample.map(r=>[r.date,r.value]));
  assert.equal(packed.common.unit,records[0].unit);
});

test("unsafe or ambiguous JSON and inconsistent series stay verbatim",()=>{
  unchanged([
    ...["null",'"1.25"',"1e400","-0","9007199254740992","9007199254740993",
      "1.25000000000000001",'3, "value": 1.25'].map(v=>envelope(body.replace("1.25",v))),
    envelope().replace('"ok": true','"ok": false,"ok": true'),
    envelope().replace('"offset": 0','"length": 9007199254740993'),
    ...[{indicator:"other"},{country:"Y"},{date:records[1].date},{date:"2024-02-31"},
      {date:"2024"},{date:"not a date"},{unit:undefined},{value:false}]
      .map(fields=>envelope(JSON.stringify([metadata,[{...records[0],...fields},...records.slice(1)]]))),
  ]);
});

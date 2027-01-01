import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, mkdir, readFile, rm, writeFile, link} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {createServer} from "node:http";
import {once} from "node:events";
import {bridge,parse,project,Privacy,Trace,exportResult,limitsFor} from "../src/protocol.ts";
import {Retrieval} from "../../lab/m5/web/retrieval.ts";
import type {Access} from "../../lab/m5/web/net.ts";

test("Runner keeps the path prefix and the single multiline argument",()=>{
  const raw='中文 "title" \nfooter';
  const a=["--baseurl","https://host.invalid/s1/api/","--key","credential","prompt",raw];
  assert.equal(parse(a).endpoint.href,"https://host.invalid/s1/api/chat/completions");
  assert.equal(parse(a).prompt,raw);
  for (const url of ["http://other.invalid","https://user@example.org","https://example.org?key=abc","file:///test"]) {
    assert.throws(()=>parse([a[0],url,...a.slice(2)]));
  }
  assert.throws(()=>parse([...a,"more"]));
});

test("context projection keeps stable instructions, suppresses host details and limits long output",()=>{
  const privacy = new Privacy();
  privacy.add("not-for-provider");
  const body:any={stream:false,messages:[
    {role:"system",content:"private host guidelines\nTask execution policy:\nuse evidence"},
    {role:"user",content:"<environment_context>host path</environment_context>"},
    {role:"user",content:"测试"},
    {role:"tool",tool_call_id:"real_id",content:"START"+("🧪".repeat(15000))+"END not-for-provider"}]};
  const out=project(body,privacy);
  assert.equal(out.messages.length,3);
  const data=JSON.stringify(out);
  assert(!data.includes("host path") && !data.includes("private host") && !data.includes("not-for-provider"));
  const m=out.messages.at(-1);
  assert.equal(m.tool_call_id,"real_id");
  assert(m.content.includes("START") && m.content.includes("END") && m.content.includes("truncated"));
  body.messages.push({role:"system",content:"Course status: final"});
  assert.equal(project(body,privacy).messages[0].content,out.messages[0].content);
});
test("trace omits credentials and inline images",()=>{
  const p=new Privacy(); p.add("trial-private");
  const trace=new Trace(p);
  trace.add("user",{content:"trial-private https://docs.invalid/?signature=aaaaa&key=cc"});
  trace.add("tool",{arguments:{cookie:"secret-value"},result:"data:image/png;base64,abcdefghi="});
  const text=trace.encode();
  assert(!/trial-private|aaaaa|=cc|secret-value|abcdefghi/.test(text));
  assert.equal(JSON.parse(text.split("\n")[1]).seq,1);
});

test("a new staged package is discoverable without a prompt classifier or extra list round",()=>{
  const catalog=[{name:"new-skill",description:"A synthetic capability."}];
  const tools=["skills_read","view_image","fetch_url","apply_patch","exec_command","write_stdin"]
    .map(name=>({type:"function",function:{name}}));
  const system={role:"system",content:"Task execution policy:\ncall skills_list with {}"};
  const run=(content:string)=>project({stream:false,tools,messages:[system,{role:"user",content}]},new Privacy(),catalog);
  const first=run("write code");
  assert.equal(first.messages[0].content,run("new question").messages[0].content);
  assert.match(first.messages[0].content,/new-skill — A synthetic capability/);
  assert.doesNotMatch(first.messages[0].content,/skills_list|SKILL\.md/);
  assert.deepEqual(first.tools.map((t:any)=>t.function.name),
    ["exec_command","write_stdin","apply_patch","view_image","fetch_url","skills_read"]);
  assert.deepEqual(limitsFor(165000,"Check the unit test results."),{requests:30,calls:40,stalls:5});
  assert.equal(limitsFor(165000,"请破解古典密文").requests,20);
  assert.equal(limitsFor(165000,"Recover the secret key from ciphertext.").requests,20);
  assert.equal(limitsFor(165000,"Explain the history of classical ciphers.").requests,30);
  assert.equal(limitsFor(30000).requests,12);
  assert.equal(limitsFor(585000).requests,64);
});

test("long histories retain skill context, the question, all IDs and recent evidence",()=>{
  const rows=Array.from({length:26},(_,i)=>({role:"tool",tool_call_id:String(i),content:"x".repeat(11300)+i}));
  const out=project({stream:false,messages:[
    {role:"system",content:"Task execution policy:"},{role:"user",content:"unfamiliar task"},
    {role:"assistant",tool_calls:[{id:"0",function:{name:"skills_read"}}]},...rows]},new Privacy());
  assert.equal(out.messages[1].content,"unfamiliar task");
  assert.deepEqual(out.messages.slice(3).map((m:any)=>m.tool_call_id),rows.map(x=>x.tool_call_id));
  assert.equal(out.messages[3].content,rows[0].content);
  assert.match(out.messages[4].content,/truncated/);
  assert.equal(out.messages.at(-1).content,rows.at(-1)!.content);
});

test("publishes ordinary files and rejects hard links and credentials",async()=>{
  const root=await mkdtemp(join(tmpdir(),"course-test-"));
  const work=join(root,"work"),out=join(work,"outputs");
  try {
    await mkdir(out,{recursive:true});
    const p=new Privacy(); p.add("private-token");
    const t=new Trace(p); t.add("assistant",{content:"ok"});
    await writeFile(join(root,"secret.txt"),"private-token");
    await link(join(root,"secret.txt"),join(out,"local.txt"));
    const folder=()=>mkdtemp(join(root,"out-"));
    await assert.rejects(exportResult(work,await folder(),"ok",t,p),/unsafe_output/);
    await rm(join(out,"local.txt"));
    await writeFile(join(out,"local.txt"),"private-token");
    await assert.rejects(exportResult(work,await folder(),"ok",t,p),/sensitive_material/);
    await writeFile(join(out,"local.txt"),"校验");
    const result=await exportResult(work,await folder(),"ok",t,p);
    assert.equal(await readFile(result.outputs[0].path,"utf8"),"校验");
  }finally{await rm(root,{recursive:true,force:true});}
});
test("public page exposes a chart link and decodes its preview with the packaged Python",async()=>{
  const net:Access={
    async resolve(url){return {url,address:"192.0.2.4",family:4};},
    async send({url}){
      if (url.pathname === "/figure.gif") return {status:200,headers:{"content-type":"image/gif"},
        bytes:Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==","base64")};
      return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from('<article>Sales<img alt="Chart" src="/figure.gif"></article>')};
    }
  };
  const python = resolve(import.meta.dirname,"../../交付/CourseAgent/python/python.exe");
  const web = new Retrieval({python},net);
  try{
    const doc=await web.open({url:"https://public.example.org/"});
    const links=doc.links as any[];
    assert.equal(links[0].text,"[image] Chart");
    const figure=await web.open({url:links[0].url});
    assert.equal(figure.ok,true);
    assert.match(String(figure.preview),/^\/9j\//);
  }finally{await web.close();}
});

import { attemptWindow, closingWindow, finishIfNeeded, TaskTiming } from "../src/timing.ts";

test("a slow batch preserves a separate answer window and never increases the hard deadline",()=>{
  assert.equal(closingWindow(2000,1000),60000);
  assert.equal(closingWindow(11000,13000),68000);
  assert.equal(closingWindow(100000,100000),82000);
  const req={tools:[1],messages:[]};
  finishIfNeeded(req,69000,68000);
  assert.deepEqual(req.tools,[1]);
  finishIfNeeded(req,65000,68000);
  assert.equal(req.tools,undefined);
  assert.equal(req.messages.length,1);
  assert.equal(attemptWindow(165000,true),42000);
  assert.equal(attemptWindow(38000,true),22800);
  assert.equal(attemptWindow(35999,true),undefined);
  assert.equal(attemptWindow(66000,false),undefined);
  assert.equal(attemptWindow(140000,true,true),78000);
  assert.equal(attemptWindow(66000,true,true),43000);
  assert.equal(attemptWindow(35000,true,true),undefined);
});


test("the 30th request can repair an invalid final response without running more tools",async()=>{
  const timing=new TaskTiming(165000);
  const {requests:max}=limitsFor(timing.workMs);
  const privacy=new Privacy();
  const trace=new Trace(privacy);
  const prompt="Use the output from the local synthetic fixture.";
  const value="fixture result 71082";
  const toolName="exec_command";
  const bodies:any[]=[];
  const upstream=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const n=bodies.length;
    const m={role:"assistant",content:n===max-1?"<tool_call>unexpected</tool_call>":n===max?value:null};
    const next=n<max-1?[{type:"function",id:"call"+n,function:{name:toolName,arguments:'{"cmd":"echo fixture"}'}}]:[];
    const message=next.length?{...m,tool_calls:next}:m;
    res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({
      choices:[{message,finish_reason:next.length?"tool_calls":"stop"}]
    }));
  });
  upstream.listen(0,"127.0.0.1");
  await once(upstream,"listening");
  try{
    const addr=upstream.address();
    assert(addr && typeof addr!=="string");
    const config=parse(["--baseurl","http://127.0.0.1:"+addr.port,"--key","synthetic-key","prompt",prompt]);
    const final=await bridge(config,privacy,trace,timing.signal,async(url,token)=>{
      const messages:any[]=[
        {role:"system",content:"Task execution policy: use observations."},
        {role:"user",content:prompt}
      ];
      for(let n=0;n<max;n++){
        const response=await fetch(url+"/chat/completions",{
          method:"POST",
          headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
          body:JSON.stringify({stream:false,messages,tools:[{type:"function",function:{name:toolName}}]})
        });
        assert.equal(response.status,200);
        const reply=(await response.json()).choices[0].message;
        if(!reply.tool_calls)return reply.content;
        messages.push(reply,{role:"tool",tool_call_id:reply.tool_calls[0].id,content:value});
      }
      throw new Error("no_fixture_answer");
    },timing);
    assert.equal(final,value);
    assert.equal(bodies.length,max);
    assert(bodies[max-3].tools?.length);
    assert.equal(bodies[max-2].tools,undefined);
    assert.match(bodies[max-2].messages.at(-1).content,/one possible repair/);
    assert.equal(bodies[max-1].tools,undefined);
    assert.match(JSON.stringify(bodies[max-1]),/fixture result 71082/);
    assert.doesNotMatch(JSON.stringify(bodies[max-1]),/unexpected|echo fixture/);
    assert.equal(timing.answerRepairs,1);
    assert.equal(timing.paired,max-2);
  }finally{
    timing.close();
    upstream.close();
    upstream.closeAllConnections();
  }
});


test("web result review keeps search available and lets a rejected tool choice recover once", async()=>{
  const prompt="Find the publication year of the synthetic archive report.";
  const value="2008";
  for(const repeat of [false,true]){
    const timing=new TaskTiming(165000);
    const privacy=new Privacy();
    const trace=new Trace(privacy);
    const bodies:any[]=[];
    const names=["web_search","fetch_url"];
    const call=(id:string,name:string,args:object)=>({
      id,type:"function",function:{name,arguments:JSON.stringify(args)}
    });
    const searches=Array.from({length:3},(_,i)=>call("search"+i,"web_search",{query:"archive report "+i}));
    const unknown=call("invalid","invented_lookup",{query:"discarded content"});
    const fetchPage=call("verified-page","fetch_url",{url:"https://archive.example.org/report"});
    const script=[searches,[unknown],repeat?[unknown]:[fetchPage],[]];
    const mock=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];
      for await (const chunk of req)chunks.push(Buffer.from(chunk));
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const calls=script[bodies.length-1];
      const message=calls?.length?{role:"assistant",content:null,tool_calls:calls}:{role:"assistant",content:value};
      res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({
        choices:[{message,finish_reason:calls?.length?"tool_calls":"stop"}]
      }));
    });
    mock.listen(0,"127.0.0.1");
    await once(mock,"listening");
    try{
      const addr=mock.address();
      assert(addr && typeof addr!=="string");
      const config=parse(["--baseurl","http://127.0.0.1:"+addr.port,"--key","synthetic-key","prompt",prompt]);
      const executed:string[]=[];
      const final=await bridge(config,privacy,trace,timing.signal,async(url,token)=>{
        const messages:any[]=[
          {role:"system",content:"Task execution policy: check the report."},
          {role:"user",content:prompt}
        ];
        const tools=names.map(name=>({type:"function",function:{name}}));
        for(let n=0;n<3;n++){
          const response=await fetch(url+"/chat/completions",{
            method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
            body:JSON.stringify({stream:false,messages,tools})
          });
          assert.equal(response.status,200);
          const message=(await response.json()).choices[0].message;
          if(!message.tool_calls)return message.content;
          messages.push(message);
          for(const c of message.tool_calls){
            assert(names.includes(c.function.name));
            executed.push(c.id);
            const result=c.function.name==="web_search"?{
              ok:true,results:Array.from({length:6},(_,j)=>({
                source:c.id+"-"+j,title:"Archive lead "+c.id+" "+j,snippet:"Synthetic archive lead",
                url:"https://archive.example.org/"+c.id+"/"+j
              }))
            }:{ok:true,url:"https://archive.example.org/report",text:"Published in "+value};
            messages.push({role:"tool",tool_call_id:c.id,content:JSON.stringify(result)});
          }
        }
        throw new Error("no_fixture_answer");
      },timing);
      assert.equal(final,value);
      assert.equal(bodies.length,4);
      assert(bodies[1].tools.some((t:any)=>t.function.name==="web_search"));
      assert.match(bodies[1].messages.at(-1).content,/Use the best existing source/);
      assert.deepEqual(bodies[2].tools,bodies[1].tools);
      assert.match(bodies[2].messages.at(-1).content,/rejected and did not run/);
      assert.doesNotMatch(JSON.stringify(bodies[2]),/invented_lookup|discarded content/);
      assert.deepEqual(executed,repeat?["search0","search1","search2"]:["search0","search1","search2","verified-page"]);
      assert.equal(timing.answerRepairs,repeat?1:0);
      const sources=trace.encode().split("\n").filter(Boolean).map(s=>JSON.parse(s).source);
      assert.equal(sources.filter(s=>s==="tool_selection_retry").length,1);
    }finally{
      timing.close();
      mock.close();
      mock.closeAllConnections();
    }
  }
});

test("under context pressure non-web noise is dropped before pages and clipped web results stay parseable",()=>{
  const system={role:"system",content:"Task execution policy:\ncheck"};
  const messages:any[]=[system,{role:"user",content:"Read the table."}];
  function add(name:string,id:string,content:string){
    messages.push({role:"assistant",content:null,tool_calls:[{id,type:"function",function:{name,arguments:"{}"}}]},
      {role:"tool",tool_call_id:id,content});
  }
  function page(n:number){
    add("fetch_url","ref"+n,JSON.stringify({ok:true,source:"S"+n,url:"https://example.org/"+n,
      text:"x".repeat(10800)+"| verified middle |"+"y".repeat(10000)}));
  }
  page(1);
  for(let i=0;i<10;i++)add("exec_command","c"+i,"n".repeat(11900));
  for(let i=2;i<=7;i++)page(i);
  const pages=()=>project({messages,stream:false},new Privacy()).messages.filter((m:any)=>m.tool_call_id?.startsWith("ref")).map((m:any)=>JSON.parse(m.content));
  assert.match(pages()[0].text,/verified middle/);
  for(let i=8;i<=16;i++)page(i);
  const result=pages();
  assert.equal(result[0].source,"S1");
  assert.equal(result[0].context_truncated,true);
  assert.match(result.at(-1).text,/verified middle/);
});

// Offline-only reader. No teacher runs, attachments, live clients, candidate answers or private messages.
import {readFileSync,existsSync} from "node:fs";
import {join,resolve} from "node:path";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {parseWebResult,selectEvidence} from "../src/evidence.ts";
import {collectCandidates} from "../src/ranking.ts";

export const root=resolve(import.meta.dirname,"../..");
const load=p=>JSON.parse(readFileSync(p,"utf8").replace(/^\uFEFF/,""));
const sha=s=>createHash("sha256").update(s).digest("hex");
export const split=load(join(import.meta.dirname,"split.json"));
// A public government dataset can be the primary source. Quarantine benchmark
// collections, answer mirrors, and explicit grading files instead.
const knownArtifact=/huggingface\.co\/(?:api\/.*?\/)?datasets\/|\/(?:benchmarks?|datasets?)\/(?:webwalkerqa|mmsearch|wide(?:search|seek))|\/(?:answer[-_]?keys?|gold|ground[-_]?truth|reference[-_]?answers?)(?:[./_? -]|$)|\/wide(?:search|seek)[-_]|webwalkerqa\/(?:test|train)/i;
function decode(s){try{return decodeURIComponent(s);}catch{return s;}}
function urlKey(s){
  try{
    const url=new URL(s);
    if(!/^https?:$/.test(url.protocol))return "";
    url.searchParams.sort();
    return url.hostname.replace(/^www\./,"")+decode(url.pathname).replace(/\/+$/,"")+url.search;
  }catch{return "";}
}
const norm=s=>s.normalize("NFKC").toLowerCase().replace(/(?<=\d),(?=\d{3}(?:\D|$))/g,"")
  .replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu,"");
const includes=(text,x)=>!!x&&(/\p{Script=Han}/u.test(x)?text.includes(x):(" "+text+" ").includes(" "+x+" "));
function useful(x){
  return !!x && x.length<=90 && !/^(?:the|true|false|yes|no|n a|na|none|null|unknown|available|unspecified|no data|not available|not applicable|unavailable|不详|未知|没有)$/i.test(x) &&
    (/\p{Script=Han}/u.test(x)?x.length>=2:/^\d+$/.test(x)?x.length>=3:x.length>=4);
}

export function matcher(q){
  const allowed=new Set(q.sites.filter(x=>typeof x==="string" && !knownArtifact.test(x) && !/huggingface\.co|github\.com\/.*bench/i.test(x)).map(urlKey).filter(Boolean));
  const prompt=norm(q.prompt);
  const phrases=new Set(), rows=[];
  if(q.category==="table"){
    const lines=q.gold.split(/\r?\n/).map(line=>line.trim()).filter(line=>line.startsWith("|"));
    const cells=s=>s.replace(/^\||\|$/g,"").split(/(?<!\\)\|/).map(norm);
    const names=cells(lines[0]??"").map(x=>x.replaceAll(" ",""));
    const keys=(q.evaluation?.unique_columns??[]).map(x=>names.indexOf(norm(x).replaceAll(" ","")));
    for(const line of lines.slice(2)){
      const row=cells(line);
      if(!keys.length || keys.includes(-1) || row.length!==names.length)continue;
      const identifiers=keys.map(k=>row[k]).filter(useful);
      const values=row.filter((v,i)=>!keys.includes(i)&&useful(v)&&!includes(prompt,v)&&!identifiers.some(k=>includes(k,v)));
      if(identifiers.length===keys.length && values.length)rows.push([identifiers,values]);
    }
  }else{
    for(const gold of [q.gold,...q.aliases]){
      if(typeof gold!=="string")continue;
      for(const phrase of [gold,...gold.split(/(?:[;；|、，]|\s+and\s+|,\s+(?=[^\d])|\s+&\s+)/i)]){
        const x=norm(phrase);
        if(useful(x)&&!includes(prompt,x))phrases.add(x);
      }
    }
  }
  return (url,fragments)=>{
    const direct=allowed.has(urlKey(url));
    const anchor=fragments.some(fragment=>{
      const text=norm(fragment);
      return [...phrases].some(v=>includes(text,v)) ||
        rows.some(([keys,fields])=>keys.every(k=>includes(text,k))&&fields.some(v=>includes(text,v)));
    });
    return {direct,anchor,positive:direct||anchor};
  };
}

function traces(path){
  if(!existsSync(path))return [];
  return readFileSync(path,"utf8").trim().split(/\r?\n/).map(JSON.parse)
   .filter(e=>e.role==="assistant" || (e.role==="tool" && ["web_search","fetch_url"].includes(e.name)))
   .map(e=>e.role==="assistant"?null:{name:e.name,args:e.arguments??{},content:e.result??""});
}
function tainted(trace){
  for(const e of trace){
    if(!e)continue;
    const d=parseWebResult(e.content);
    for(const r of Array.isArray(d?.results)?d.results:[d]){
      if(knownArtifact.test(decode(decode(r?.url??""))+" "+(r?.title??"")))return true;
    }
  }
  return false;
}
export function cases(partition) {
  const data=[];
  for(const batch of split[partition]){
    assert.match(batch,/^(?:ab-\d+|fresh-\d\d|web-round-\d+)$/);
    const dir=join(root,"runs","local-exam",batch);
    const ab=batch.startsWith("ab-"),fresh=batch.startsWith("fresh-");
    const prompts=ab?load(join(dir,"problemset.json")).tasks:load(join(dir,fresh?"input.json":"questions.json"));
    const records=load(join(dir,ab?"grading-key.json":"scores.json"));
    const excluded=new Set(existsSync(join(dir,"integrity.json"))?load(join(dir,"integrity.json")).paired_exclusions:[]);
    if(ab)assert.equal(load(join(dir,"method.json")).live_board,false);
    for(const r of records){
      const id=r.id,task=prompts[id-1];
      const prompt=ab?task.prompt:task;
      const category=ab?task.category:"chain";
      const gold=ab?r.gold:r.reference;
      const source=ab?r.reference_sites??[]:r.source;
      assert(["visual","chain","table"].includes(category)&&typeof prompt==="string"&&typeof gold==="string");
      if(ab)assert.equal(task.source_id,r.source_id);
      const runs=(ab?["old","new"]:["single"]).map(arm=>{
        const loc=join(dir,ab?"run/"+arm:fresh?"run":"",String(id).padStart(2,"0"),"trace.jsonl");
        return {arm,events:traces(loc)};
      });
      const skip=excluded.has(id)||runs.some(t=>tainted(t.events));
      const key=ab?r.source_id:fresh?"WebWalkerQA/"+r.row:batch+"/"+id;
      const question=sha(norm(prompt.split(/\n|只输出|只返回|return only/i)[0]));
      const attachment=task.attachment?sha(readFileSync(join(dir,task.attachment))):"";
      data.push({batch,id,key,question,attachment,prompt,category,gold,aliases:r.aliases??[],evaluation:r.evaluation,
        sites:Array.isArray(source)?source:[source],runs,skip});
    }
  }
  return data;
}

export function examples(q){
  const match=matcher(q),windows=[];
  for(const run of q.runs){
    const calls=[],results=[],snippets=new Map();
    let changed=false,batch=0;
    for(const entry of [...run.events,null]){
      if(entry){
        const {name,args,content}=entry;
        calls.push({name,args});results.push({content});
        const data=parseWebResult(content);
        if(name!=="web_search"||!data?.ok||!Array.isArray(data.results))continue;
        for(const h of data.results){
          if(typeof h?.url!=="string")continue;
          const fragments=snippets.get(h.url)??[];
          fragments.push([h.title,h.snippet,h.passage].filter(s=>typeof s==="string").join(" "));
          snippets.set(h.url,fragments);
        }
        changed=true;
      }else if(changed){
        // Snapshot the prefix available now. Future fetches cannot label or rank an earlier hit.
        changed=false;
        const baseline=selectEvidence(q.prompt,calls,results);
        const docs=collectCandidates(q.prompt,calls,results,baseline);
        if(!docs.length)continue;
        const rows=docs.filter(d=>!d.failed).map(d=>({id:d.id,x:d.x,...match(d.url,snippets.get(d.url)??[])}));
        windows.push({arm:run.arm,batch:++batch,baseline,docs,rows});
      }
    }
  }
  return windows;
}

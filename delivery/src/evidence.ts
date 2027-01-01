// All decisions use the current task's observations. Never put web text in a
// privileged message. Call IDs and original results remain in the raw Trace.
export type Call = {name:string;args?:{query?:string;package?:string;mode?:string;url?:string}};
export type Result = {content:string};

export function parseWebResult(s:string) {
  const raw=s.trim().replace(/^Wall time:[^\n]*\nOutput:[ \t]*\r?\n/,"").split(/\r?\nImage output for tool call /)[0];
  try { return JSON.parse(raw); } catch { return; }
}

function titleKey(value:unknown) {
  if (typeof value!=="string") return "";
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu,"").slice(0,160);
}

function similar(a:string,b:string) {
  if (a===b || Math.min(a.length,b.length)<10) return false;
  let n=0;
  while (n<a.length && a[n]===b[n]) n++;
  return n>=10 && n>=Math.min(a.length,b.length)*.45;
}

export function reviewWeb(calls:Call[], results:Result[], from=0, compact=false) {
  const urls=new Set<string>(), pages=new Set<string>(), titles=new Map<string,string>();
  const hits=new Map<string,string>(), bodies=new Map<string,string>();
  let searches=0, sinceRead=0, reads=0, repeats=0, saved=0;
  let fresh=0, web=0, stalled=0, other=false;
  // Redact only exact duplicate fields in the upstream projection. Different
  // snippets, new fragments and distinct URLs are independent observations.
  for (const [i,c] of calls.entries()) {
    const recent=i>=from;
    if (c.name!=="web_search" && c.name!=="fetch_url") {
      if (recent) other=true;
      continue;
    }
    const r=results[i], data=parseWebResult(r.content);
    if (recent) web++;
    if (!data?.ok) {if (recent && data?.ok===false) stalled++; continue;}
    let changed=false;
    if (c.name==="web_search" && Array.isArray(data.results)) {
      searches++;
      if(data.results.length) sinceRead++;
      let found=0, added=0, novel=false;
      for(const x of data.results) {
        if(typeof x?.url!=="string" || !x.url) continue;
        found++;
        if (!urls.has(x.url)) {urls.add(x.url);added++;}
        const key=JSON.stringify([x.url,x.title,x.snippet,x.passage]);
        const ref=hits.get(key);
        if (!ref) novel=true;
        if (ref && compact && typeof x.snippet==="string" && x.snippet.length>70) {
          x.snippet="[identical to "+ref+"]";changed=true;
        }
        if (!ref && typeof x.source==="string" && /^S\d+$/.test(x.source)) hits.set(key,x.source);
      }
      if(recent) fresh+=added;
      if (found>=2 && !added) repeats++;
      if(recent && !added && !novel) stalled++;
    } else if (c.name==="fetch_url") {
      reads++; sinceRead=0;
      if (typeof data.url!=="string") continue;
      pages.add(data.url);
      const title=titleKey(data.title);
      if(title) titles.set(data.url,title);
      const key=JSON.stringify([data.url,data.offset,data.text]);
      const ref=bodies.get(key);
      if(ref && compact && typeof data.text==="string" && data.text.length>160) {
        data.text="[identical page text to "+ref+" at this offset]"; changed=true;
      }
      if (!ref && typeof data.source==="string" && /^S\d+$/.test(data.source)) bodies.set(key,data.source);
      if (recent && ref) stalled++;
    }
    if (changed) {
      const raw=JSON.stringify(data);
      const delta=Buffer.byteLength(r.content)-Buffer.byteLength(raw);
      if (delta>0) {saved+=delta;r.content=raw;}
    }
  }
  const names=[...titles.values()];
  const competing=names.some((a,i)=>names.slice(i+1).some(b=>similar(a,b)));
  return {searches,reads,sources:urls.size,pages:pages.size,sinceRead,repeats,competing,
    fresh,web,lowYield:!other && web>0 && web===stalled,saved};
}

export type Review = ReturnType<typeof reviewWeb>;

// Rank leads, never answers. Keep snippets in tool messages, including weaker
// and conflicting candidates. Only validated source IDs may enter the hint.
export function terms(s:string) {
  const out=new Set<string>();
  for(const part of s.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)??[]) {
    if(/^\p{Script=Han}/u.test(part)) {
      for(let i=1;i<part.length;i++) out.add(part.slice(i-1,i+1));
    } else if(!/^(the|and|for|who|what|when|which|where|was|are|how|with|from|that|this)$/.test(part)
        && (part.length>=3 || /\d/.test(part))) out.add(part);
  }
  return out;
}

export function selectEvidence(prompt:string,calls:Call[],results:Result[]) {
  const query=terms(prompt.split(/\n(?:Source homepage|资料网站首页)/i)[0].replace(/https?:\/\/\S+/g," ").slice(0,2500));
  const hosts=new Set<string>();
  for(const u of prompt.match(/https?:\/\/[^\s，。]+/g)??[]) {
    try {hosts.add(new URL(u).hostname.replace(/^www\./,""));} catch {}
  }
  // Keep an early source for each distinct line of inquiry. A lexical
  // rerank alone often prefers keyword-rich secondary pages to a primary report.
  const anchors=new Map<string,number>();
  const branches:Set<string>[]=[];
  const docs=new Map<string,{id:string,host:string,read:boolean,stored?:boolean,keys:Set<string>}>();
  function add(x:any,read:boolean) {
    if(typeof x?.source!=="string" || !/^S\d{1,7}$/.test(x.source) || typeof x.url!=="string")return;
    let host;
    try {host=new URL(x.url).hostname.replace(/^www\./,"");} catch {return;}
    const doc=docs.get(x.url)??{id:x.source,host,read:false,stored:false,keys:new Set<string>()};
    if(!read && x.page_available===true)doc.stored=true;
    const body=read?x.text:x.snippet;
    if(read && typeof body==="string" && body.trim()) {doc.read=true;doc.id=x.source;}
    for(const field of [x.title,body,x.passage]) if(typeof field==="string")
      for(const k of terms(field)) if(query.has(k))doc.keys.add(k);
    docs.set(x.url,doc);
  }
  for(const [i,c] of calls.entries()) {
    if(c.name!=="web_search" && c.name!=="fetch_url")continue;
    const d=parseWebResult(results[i].content);
    if(!d?.ok)continue;
    if(c.name==="web_search" && Array.isArray(d.results)) {
      for(const hit of d.results)add(hit,false);
      const branch=terms((c.args?.query??"").replace(/site:\S+/gi,""));
      const overlap=(a:Set<string>,b:Set<string>)=>[...a].filter(k=>b.has(k)).length;
      if(branch.size && overlap(branch,query) && branches.length<3 &&
          !branches.some(b=>overlap(b,branch)>=.65*Math.min(b.size,branch.size))){
        const lead=d.results.slice(0,3).find((x:any)=>{
          const doc=docs.get(x?.url);
          return doc && doc.keys.size>=2 && overlap(doc.keys,branch)>0 && !anchors.has(x.url);
        });
        if(lead){branches.push(branch);anchors.set(lead.url,branches.length);}
      }
    }
    if(c.name==="fetch_url")add(d,true);
  }
  const candidates=[...docs.entries()].map(([url,d])=>({...d,branch:anchors.get(url)})).filter(x=>x.keys.size>=2);
  const freq=new Map<string,number>(), covered=new Set<string>(), seen=new Set<string>();
  for(const d of candidates)for(const k of d.keys)freq.set(k,(freq.get(k)??0)+1);
  const leads:{id:string,matched:number,newTerms:number,read:boolean,onSite:boolean,branch?:number,stored?:boolean}[]=[];
  while(candidates.length && leads.length<4) {
    let best=-1,idx=0;
    for(const [i,d] of candidates.entries()) {
      let score=0;
      for(const k of d.keys)score+=(covered.has(k)?.28:1)*(1+Math.log((docs.size+1)/(1+freq.get(k)!)));
      score*=(hosts.has(d.host)?1.25:1)*(d.read?1.12:d.stored?1.08:1)*(seen.has(d.host)?.85:1);
      if(d.branch)score+=Math.min(10,query.size*.65)/(1+.1*d.branch);
      if(score>best){best=score;idx=i;}
    }
    const [d]=candidates.splice(idx,1);
    const before=covered.size;
    for(const k of d.keys)covered.add(k);
    seen.add(d.host);
    leads.push({id:d.id,matched:d.keys.size,newTerms:covered.size-before,branch:d.branch,read:d.read,onSite:hosts.has(d.host),stored:d.stored});
  }
  return leads;
}

export function evidenceCheck(leads:ReturnType<typeof selectEvidence>,ranked=false) {
  const ids=leads.map(d=>d.id+(d.read?" (opened)":d.stored?" (cached page)":" (snippet)")+(d.branch?" [branch "+d.branch+"]":"")).join(", ");
  return (ids?(ranked?"Optional ranked leads: ":"Possible leads by term coverage only: ")+ids+". ":"")+
    (leads.some(d=>d.stored && !d.read)?"Use fetch_url with the source ID and no mode to read a cached page. Check the date and whether it matches the requested scope. ":"")+
    "For each requested field, check a passage connecting subject, action and date. Keep verified values and target the weakest link. Test the nearest alternative. Ranking is not proof. Verify units, historical names, source type and output order. Never fill a gap with an unsupported name.";
}
// Give evidence review priority once after enough distinct search leads accumulate.
export function focusOnEvidence(s:Review, tools:any[], notices:Set<string>) {
  if (!s.web || notices.has("focus") || s.searches<3 || s.sources<12 ||
    s.sources < 6*(s.pages+1) || !tools.some(t=>t.function.name==="fetch_url") ||
    !tools.some(t=>t.function.name==="web_search")) return false;
  notices.add("focus");
  return true;
}

export function guidance(s:Review, sent:Set<string>) {
  if(!s.web) return;
  const choose=(type:string,content:string)=>{sent.add(type);return {type,content};};
  if(s.competing && !sent.has("compare"))
    return choose("compare","Different pages have similar titles. Check the exact event, date, role and scope against each candidate. Do not use rank or repetition as a tie-breaker. If multiple fit, seek only a distinguishing fact, or note ambiguity when allowed.");
  if ((s.lowYield || s.repeats>0) && s.reads>=1 && !sent.has("overlap"))
    return choose("overlap","Retrieval has repeated sources or failed. Check what the observations already prove. Finish if the requested fields are supported. Otherwise target a specific unresolved constraint, not a rewording of the same query.");
  if(s.sinceRead>=2 && !sent.has("read"))
    return choose("read","Check the strongest returned source ID with fetch_url and find if needed. Stop once the evidence covers the request.");
  if(s.pages>=2 && !sent.has("verify"))
    return choose("verify","Before more retrieval, compare the sources against each requested field and its scope. Check the exact output shape. If supported, answer directly.");
}

export function explicitFormat(prompt:string) {
  // Match only a stand-alone, unambiguous last instruction.
  const tail=prompt.trim().split(/[\n。！？?!]/u).filter(s=>s.trim()).at(-1)?.trim().replace(/\.$/,"") ?? "";
  if (/^(?:(?:请)?(?:只|仅)(?:需)?(?:输出|返回)(?:一个|该)?整数|(?:return|output) only (?:the |an )?integer)$/i.test(tail)) return "integer";
  if (/^(?:只输出日期[，,]\s*格式为\s*|(?:return|output) only (?:the )?date (?:in |as )?)YYYY-MM-DD$/i.test(tail)) return "date";
  const template=tail.match(/^(?:只输出|仅输出|output only|return only)[:：]\s*([\p{L}\p{N}_ -]+(?:\|[\p{L}\p{N}_ -]+)+)$/iu);
  if(template && template[1].split("|").every(v=>v.trim()))return "fields:"+template[1].split("|").length;
  return undefined;
}

export function formatIssue(shape:string|undefined,value:string) {
  const s=value.trim();
  if (shape==="integer" && !/^[+-]?\d+$/.test(s)) return "expected_integer";
  if (shape==="date" && (!/^\d{4}-\d\d-\d\d$/.test(s) || !Number.isFinite(Date.parse(s)) ||
      new Date(s).toISOString().slice(0,10)!==s)) return "expected_date";
  if (shape?.startsWith("fields:") && (s.split("|").length!==Number(shape.slice(7)) ||
    s.split("|").some(t=>!t.trim()) || /[\r\n]/.test(s))) return "expected_fields";
}

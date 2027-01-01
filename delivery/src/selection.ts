import type {Review,selectEvidence} from "./evidence.ts";
export {tableReview} from "./grounding.ts";
type Lead=ReturnType<typeof selectEvidence>[number];
type Call={name:string;args?:{package?:string;mode?:string;query?:unknown;find?:unknown}};
type Entry={name:string;guide?:string};

// No page content, queries, task identifiers or model-generated instructions
// are interpolated into an elevated role. Only use the staged, verified guide.
export function chooseGuide(prompt:string,s:Review,calls:Call[],catalog:readonly Entry[],seen:Set<string>,closing:boolean,needsFields=false) {
  const available=(name:string)=>catalog.find(c=>c.name===name && c.guide &&
    !seen.has("guide:"+name) && !calls.some(t=>t.name==="skills_read" && t.args?.package===name));
  const routes:[string,string][]=[];
  if (!calls.length && /古典密码|密码学史|classical cryptography|history of cryptography/i.test(prompt))
    routes.push(["cipher-history","history"]);
  if (s.web) {
    if(needsFields && !closing)routes.push(["field-verification","missing_fields"]);
    if(closing || s.competing || s.pages>1)routes.push(["tavily-research","verify"]);
    if(!closing){
      if(s.lowYield || s.repeats)routes.push(["browser-evidence","alternate"]);
      if(calls.some(c=>c.args?.mode==="browser"))routes.push(["playwright","rendered"]);
      if(calls.some(c=>c.args?.mode==="crawl4ai"))routes.push(["crawl4ai","structure"]);
      if(s.searches>=2)routes.push(["open-deep-research","decompose"]);
      if(s.searches>s.reads)routes.push(["tavily-search","locate"]);
      routes.push(["research","check"]);
    }
  }
  for(const [name,reason] of routes) {
    const guide=available(name)?.guide;
    if(!guide)continue;
    seen.add("guide:"+name);
    const lines=guide.split(/\r?\n/).filter(l=>l.trim() && !l.startsWith("#"));
    const content=(closing?lines.slice(-2):lines).join(" ").slice(0,680);
    return {name,reason,content};
  }
}

// Keep source IDs, URLs and titles intact. Crop only weaker long snippets in
// large result sets. A later fetch or a different ranking restores full data
// from the original tool history. Never truncate a verified page here.
export function compactSearch(calls:Call[],results:{content:string}[],leads:Lead[]) {
  const keep=new Set(leads.map(l=>l.id));
  if(!keep.size)return 0;
  let saved=0;
  for(const [i,c] of calls.entries()){
    if(c.name!=="web_search")continue;
    const m=results[i];
    let d;
    try {d=JSON.parse(m.content.split(/Output:\s*\r?\n/).at(-1)!);}catch{continue;}
    if(!d?.ok || !Array.isArray(d.results) || d.results.length<5)continue;
    let changed=false;
    for(const [j,x] of d.results.entries()){
      if(j<2 || !x?.source || keep.has(x.source) || typeof x.snippet!=="string")continue;
      const chars=Array.from(x.snippet as string);
      if(chars.length<160)continue;
      x.snippet=chars.slice(0,90).join("")+" […] "+chars.slice(-28).join("");
      changed=true;
    }
    if(changed){
      const raw=JSON.stringify(d),delta=Buffer.byteLength(m.content)-Buffer.byteLength(raw);
      if(delta>0){saved+=delta;m.content=raw;}
    }
  }
  return saved;
}

export function sourceAdvice(s:Review,leads:Lead[]){
  if(!s.web)return "";
  if(s.lowYield || s.repeats || (s.sources>4 && !leads.some(d=>d.onSite)))
    return "If search misses a field, switch from the current site filter to the parent domain, another primary source or a relevant section linked from the homepage. Do not invent paths.";
  if(s.searches>=2 && s.reads===0)
    return "Before another broad search, open the best leads for distinct fields together. Check publisher pages, exact roles and dates. Try a different route if they lack a field.";
  return "";
}

// Project the model's copy only. A long PDF find often includes dozens of
// unrelated records after the desired row. Keep one full window per report.
export function projectFindBatches(calls:readonly Call[],results:{content:string}[],prompt:string){
  let count=0,saved=0;
  if(!/markdown\s*table|表格/i.test(prompt))return {count,saved};
  type Window={i:number;find:string;end:number;doc:Record<string,unknown>&{text:string;offset:number}};
  const groups=new Map<string,Window[]>();
  for(const [i,call] of calls.entries()){
    if(call.name!=="fetch_url" || typeof call.args?.find!=="string")continue;
    const find=call.args.find.trim().toLowerCase();
    if(find.length<3 || find.length>140 || !/\p{L}/u.test(find))continue;
    const content=results[i]?.content;
    if(!content || content.includes("Image output for tool call"))continue;
    let d;
    try{d=JSON.parse(content.split(/Output:[ \t]*\r?\n/).at(-1)!);}catch{continue;}
    if(d?.ok!==true || d.via!=="direct" || d.title!=="application/pdf" ||
       typeof d.url!=="string" || !/^https?:\/\//i.test(d.url) || !/^S\d{1,7}$/.test(d.source) ||
       typeof d.text!=="string" || d.text.length<1800 || /[\n\r|]/.test(d.text) ||
       !Number.isSafeInteger(d.offset) || d.offset<0)continue;
    const lower=d.text.toLowerCase(), at=lower.indexOf(find);
    if(at<0 || at>180 || lower.lastIndexOf(find)!==at ||
       d.text.slice(at,at+find.length).toLowerCase()!==find)continue;
    const tail=d.text.slice(at+find.length,at+find.length+240);
    if((tail.match(/\d+(?:[.,]\d+)*/g)??[]).length<7)continue;
    let end=at+find.length+720;
    while(end<d.text.length && !/\s/u.test(d.text[end]))end++;
    if(d.text.length-end<400)continue;
    const key=JSON.stringify([d.url,d.source,d.via]);
    const windows=groups.get(key)??[];
    windows.push({i,find,end,doc:d});
    groups.set(key,windows);
  }
  for(const batch of groups.values()){
    if(new Set(batch.map(w=>w.find)).size<3)continue;
    for(const {i,doc,end} of batch.slice(1)){
      const view=JSON.stringify({...doc,text:doc.text.slice(0,end),next_offset:doc.offset+end,projected:true});
      const delta=Buffer.byteLength(results[i].content)-Buffer.byteLength(view);
      if(delta>0){results[i].content=view;saved+=delta;count++;}
    }
  }
  return {count,saved};
}

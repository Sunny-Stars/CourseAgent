// Rank public search leads, never generate answers or change tool availability.
// Fitting and answer matching live outside the shipped agent.
import {parseWebResult,selectEvidence,terms,type Call,type Result} from "./evidence.ts";
import {weights} from "./evidenceWeights.ts";

export const featureNames=[
  "site","position","repeated","cached","passage","titleQuestion","bodyQuestion",
  "titleQuery","bodyQuery","pathQuery","numbers","detail","length","rareQuestion","baseline"
] as const;
type Lead=ReturnType<typeof selectEvidence>[number];
type Candidate={id:string;url:string;host:string;x:number[];lead:Lead;failed:boolean};
const overlap=(s:Set<string>,q:Set<string>)=>[...q].reduce((n,k)=>n+Number(s.has(k)),0);
const ratio=(s:Set<string>,q:Set<string>)=>overlap(s,q)/Math.max(1,q.size);
const clean=(s:unknown,n=1200)=>typeof s==="string"?s.slice(0,n):"";
const normHost=(u:URL)=>u.hostname.replace(/^www\./,"");
const idPattern=/^S\d{1,7}$/;
function address(value:unknown) {
  if(typeof value!=="string" || value.length>4096)return;
  try{
    const u=new URL(value);
    if(!["https:","http:"].includes(u.protocol)||u.username||u.password)return;
    u.hash="";
    return u;
  }catch{return;}
}

export function collectCandidates(prompt:string,calls:Call[],results:Result[],baseline=selectEvidence(prompt,calls,results)){
  const domains=new Set<string>();
  for(const value of prompt.slice(0,8000).match(/https?:\/\/[^\s，。]+/g)??[]){
    const u=address(value);
    if(u)domains.add(normHost(u));
  }
  const question=terms(prompt.slice(0,2500).split(/\n(?:Source homepage|资料网站首页|Return only|只输出)/i)[0].replace(/https?:\/\/\S+/g," "));
  const digits=new Set([...question].filter(k=>/\d/.test(k)));
  const docs=new Map<string,Candidate & {tokens:Set<string>;queries:Set<string>}>();
  const byURL=new Map<string,string>(), denied=new Set<string>(), ambiguous=new Set<string>();
  const opened=new Set<string>();
  for(const [i,call] of calls.entries()){
    if(call.name!=="web_search" && call.name!=="fetch_url")continue;
    const data=parseWebResult(results[i]?.content??"");
    if(call.name==="fetch_url"){
      const key=clean(call.args?.url,4096);
      const url=address(key)?.href;
      const id=idPattern.test(key)?key:byURL.get(url??"");
      if(data?.ok && typeof data.text==="string" && data.text.trim()){
        if(id)opened.add(id);
        if(url)opened.add(url);
        const actual=address(data.url);
        if(actual)opened.add(actual.href);
      }else if(["http_404","http_410","blocked_address","blocked_url","access_denied","evaluation_reference"].includes(data?.error)){
        if(id)denied.add(id);
        if(url)denied.add(url);
      }
      continue;
    }
    if(data?.ok!==true || !Array.isArray(data.results))continue;
    const query=clean(call.args?.query,420).toLowerCase().replace(/site:\S+/gi," ").trim();
    const lookup=terms(query);
    for(const [rank,h] of data.results.slice(0,24).entries()){
      const id=h?.source, u=address(h?.url);
      if(!u || typeof id!=="string" || !idPattern.test(id))continue;
      const prev=docs.get(id),host=normHost(u);
      if(prev && prev.url!==u.href){ambiguous.add(id);continue;}
      if(byURL.has(u.href) && byURL.get(u.href)!==id){ambiguous.add(id);continue;}
      byURL.set(u.href,id);
      const pos=baseline.findIndex(x=>x.id===id);
      const onSite=domains.has(host);
      const title=terms(clean(h.title,220)), text=clean(h.snippet)+" "+clean(h.passage,300);
      const body=terms(text), path=terms(u.pathname);
      const cached=h.page_available===true,passage=cached && !!clean(h.passage,300).trim();
      const tokens=prev?.tokens??new Set<string>(),queries=prev?.queries??new Set<string>();
      if(query)queries.add(query);
      for(const token of [...title,...body])if(question.has(token))tokens.add(token);
      const x=[Number(onSite),1/(rank+1),Math.min(1,(queries.size-1)/2),Number(cached),Number(passage),
        ratio(title,question),ratio(body,question),ratio(title,lookup),ratio(body,lookup),ratio(path,lookup),
        ratio(tokens,digits),Math.min(1,(text.match(/\d+(?:\.\d+)?/g)??[]).length/10),
        Math.min(1,text.trim().length/400),0,pos>=0?1/(pos+1):0];
      if(prev)for(let k=0;k<x.length;k++)x[k]=Math.max(x[k],prev.x[k]);
      const lead=pos>=0?{...baseline[pos]}:{id,matched:tokens.size,newTerms:tokens.size,read:false,onSite,stored:cached};
      lead.stored=!!x[3];
      docs.set(id,{id,url:u.href,host,x,tokens,queries,lead,failed:false});
    }
  }
  const freq=new Map<string,number>();
  for(const doc of docs.values())for(const k of doc.tokens)freq.set(k,(freq.get(k)??0)+1);
  const candidates:Candidate[]=[];
  for(const doc of docs.values()){
    const {id,url,x,tokens,lead,host}=doc;
    x[13]=[...tokens].reduce((n,k)=>n+1/Math.sqrt(freq.get(k)!),0)/Math.max(1,question.size);
    lead.read ||= opened.has(id)||opened.has(url);
    const failed=ambiguous.has(id)||(!lead.read&&(denied.has(id)||denied.has(url)));
    candidates.push({id,url,host,x,lead,failed});
  }
  return candidates;
}

export function chooseRanked(baseline:Lead[],docs:Candidate[],coeff:readonly number[],keepFirst=true){
  const original={leads:baseline,baseline,used:false,rejected:0};
  if(coeff.length!==featureNames.length || !coeff.every(Number.isFinite) || !docs.length)return original;
  const rejected=docs.filter(d=>d.failed).length;
  const allowed=baseline.filter(x=>!docs.some(d=>d.id===x.id && d.failed));
  const pool=docs.filter(d=>!d.failed && (d.lead.matched || d.x[7]>0 || d.x[8]>0 || d.lead.onSite))
    .map(d=>({d,score:d.x.reduce((s,v,i)=>s+v*coeff[i],0)})).sort((a,b)=>b.score-a.score);
  if(pool.length<=1 && !rejected)return original;
  // Preserve previously opened leads and independent lines of inquiry.
  // Fill remaining slots in learned order. The complete tool result remains accessible.
  const first=keepFirst?allowed[0]:undefined;
  const chosen=new Set(allowed.filter(x=>x.read||x.branch||x===first).map(x=>x.id));
  for(const {d} of pool)if(chosen.size<4)chosen.add(d.id);
  for(const item of allowed)if(chosen.size<4)chosen.add(item.id);
  const leads:Lead[]=[];
  if(first && chosen.delete(first.id))leads.push(first);
  for(const {d} of pool)if(chosen.delete(d.id))leads.push(d.lead);
  for(const lead of allowed)if(chosen.delete(lead.id))leads.push(lead);
  return {leads,baseline,used:true,rejected};
}

export function rankEvidence(prompt:string,calls:Call[],results:Result[],coeff:readonly number[]=weights,keepFirst=true){
  const baseline=selectEvidence(prompt,calls,results);
  return chooseRanked(baseline,collectCandidates(prompt,calls,results,baseline),coeff,keepFirst);
}

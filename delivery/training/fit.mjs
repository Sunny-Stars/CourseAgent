// No service calls. Fixed-feature, L2-regularized pairwise logistic regression.
import {featureNames,chooseRanked} from "../src/ranking.ts";
const sum=a=>a.reduce((s,x)=>s+x,0);
const avg=a=>a.length?sum(a)/a.length:null;
export const eligible=t=>t.rows.some(d=>d.positive)&&t.rows.some(d=>!d.positive);
export function pairs(group){
  const windows=group.windows.filter(eligible),differences=[];
  for(const t of windows){
    const winners=t.rows.filter(d=>d.positive),others=t.rows.filter(d=>!d.positive);
    const size=winners.length*others.length;
    // A question gets unit mass even if two agents searched repeatedly.
    for(const p of winners)for(const n of others){
      differences.push({x:p.x.map((v,i)=>v-n.x[i]),weight:1/(windows.length*size)});
    }
  }
  return differences;
}
export function fit(groups,l2){
  const examples=groups.filter(g=>g.pairs.length);
  if(!examples.length)throw new Error("Missing labeled search contrasts");
  const w=featureNames.map(()=>0);
  for(let epoch=0;epoch<220;epoch++){
    const delta=w.map(v=>-v*l2);
    for(const g of examples)for(const {x,weight} of g.pairs){
      let s=0;
      for(let j=0;j<w.length;j++)s+=w[j]*x[j];
      const step=weight/(examples.length*(1+Math.exp(s)));
      for(let j=0;j<w.length;j++)delta[j]+=step*x[j];
    }
    for(let j=0;j<w.length;j++)w[j]+=delta[j]*0.7;
  }
  return w.map(v=>Number(v.toFixed(7)));
}
export function measure(groups,coeff,tag="positive",firstOnly=false,keepFirst=false){
  const rows=[],traces=[];
  for(const g of groups){
    const windows=[];
    for(const t of g.windows){
      if(firstOnly&&t.batch!==1)continue;
      const pos=new Set(t.rows.filter(d=>d[tag]).map(d=>d.id));
      if(!pos.size)continue;
      const r=coeff?chooseRanked(t.baseline,t.docs,coeff,keepFirst).leads:t.baseline;
      const ranked=r.slice(0,4).map(d=>d.id);
      const first=ranked.findIndex(id=>pos.has(id));
      windows.push([Number(first===0),Number(first>=0),first<0?0:1/(first+1),ranked.filter(id=>pos.has(id)).length/pos.size]);
      traces.push({batch:g.batch,id:g.id,arm:t.arm,round:t.batch,ranked,marked:[...pos]});
    }
    if(windows.length)rows.push({batch:g.batch,id:g.id,category:g.category,scores:[0,1,2,3].map(i=>avg(windows.map(w=>w[i])))});
  }
  const [hit1,hit4,mrr4,recall4]=[0,1,2,3].map(i=>avg(rows.map(r=>r.scores[i])));
  return {n:rows.length,windows:traces.length,hit1,hit4,mrr4,recall4,rows,traces};
}
export function compare(groups,coeff,tag,firstOnly,keepFirst=false){
  const prior=measure(groups,null,tag,firstOnly);
  const updated=measure(groups,coeff,tag,firstOnly,keepFirst);
  const {traces:base,rows:rb,...before}=prior;
  const {traces:ranked,rows:ra,...after}=updated;
  const changes=rb.map((r,i)=>({...r,before:r.scores,after:ra[i].scores,scores:undefined}));
  return {before,after,changes,trace:base.map((x,i)=>({...x,after:ranked[i].ranked}))};
}

// Leave whole historical rounds out for model selection, without touching
// the three validation rounds. Penalize losses in top-four coverage.
export function calibrate(groups){
  const rounds=[...new Set(groups.filter(g=>g.pairs.length).map(g=>g.batch))];
  const grid=[0.2,0.06,0.02];
  return grid.map(l2=>{
    const folds=rounds.map(batch=>{
      const w=fit(groups.filter(g=>g.batch!==batch),l2);
      const check=groups.filter(g=>g.batch===batch);
      const {before,after}=compare(check,w);
      return {batch,before,after};
    });
    const score=avg(folds.map(({after:s})=>s.mrr4+s.hit4+s.recall4/2));
    return {l2,score,folds};
  }).sort((a,b)=>b.score-a.score);
}

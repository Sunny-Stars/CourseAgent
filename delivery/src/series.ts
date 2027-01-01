type Fields = Record<string, unknown>;

function object(value:unknown): value is Fields {
  return value!==null && typeof value==="object" && !Array.isArray(value);
}

// Compare to the original tokens, ignoring only whitespace outside strings.
// Duplicate keys, rounded decimals, -0 and other changes must fail closed.
function exactJson(raw:string):unknown {
  const value:unknown=JSON.parse(raw);
  const encoded=JSON.stringify(value,(_,v)=>{
    if(typeof v==="number" && Math.abs(v)>Number.MAX_SAFE_INTEGER) throw Error("unsafe number");
    return v;
  });
  const tokens=raw.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g,s=>s[0]==='"'?s:"");
  return encoded===tokens ? value : undefined;
}

function complete(data:Fields) {
  for(const [key,v] of Object.entries(data)) {
    const field=key.replace(/[_-]/g,"").toLowerCase();
    if(field==="offset" && v!==0) return false;
    if(["page","pages","totalpages","currentpage"].includes(field) && v!==1) return false;
    if(/^(?:next|continuation)/.test(field) && v!=null) return false;
    if(["capped","truncated","hasmore","hasnext","hasnextpage","partial"].includes(field) && v!==false) return false;
  }
  return true;
}

function dateKey(value:unknown) {
  if(typeof value!=="string" || !/^\d{4}(?:-\d\d(?:-\d\d)?)?$/.test(value)) return;
  const full=value.length===4 ? value+"-01-01" : value.length===7 ? value+"-01" : value;
  const time=Date.parse(full);
  if(Number.isFinite(time) && new Date(time).toISOString().startsWith(full)) return value;
}

function table(text:string) {
  const data=exactJson(text);
  if(!Array.isArray(data) || data.length!==2) return;
  const [metadata,records]=data;
  if(!object(metadata) || !complete(metadata) || metadata.page!==1 || metadata.pages!==1 ||
     !Array.isArray(records) || records.length<2 || records.length>256 || metadata.total!==records.length ||
     (metadata.per_page!==undefined && !(typeof metadata.per_page==="number" &&
       Number.isSafeInteger(metadata.per_page) && metadata.per_page>=records.length))) return;

  const first=records[0];
  if(!object(first)) return;
  const indicator=object(first.indicator) ? first.indicator.id : first.indicator;
  if(typeof indicator!=="string" || !indicator.trim()) return;
  const keys=Object.keys(first), dates=new Set<string>();
  for(const record of records) {
    if(!object(record) || Object.keys(record).length!==keys.length ||
       !keys.every(k=>Object.hasOwn(record,k)) || typeof record.value!=="number") return;
    const date=dateKey(record.date);
    if(!date || dates.has(date) || date.length!==String(first.date).length) return;
    dates.add(date);
  }

  const columns=["date","value"], constants:string[]=[];
  for(const key of keys) {
    if(key==="date" || key==="value") continue;
    const expected=JSON.stringify(first[key]);
    if(records.every(r=>JSON.stringify(r[key])===expected)) constants.push(key);
    else if(["indicator","country","countryiso3code","region"].includes(key)) return;
    else columns.push(key);
  }
  const common=Object.fromEntries(constants.map(k=>[k,first[k]]));
  const rows=records.map(r=>columns.map(k=>r[k]));
  return JSON.stringify({metadata,common,columns,rows});
}

// Mutate only the projected tool messages, leaving the trace and original
// evidence available to the caller. Savings use the same units as reviewWeb.
export function compactSeries(calls:readonly {name:string}[],results:{content:string}[]):{saved:number,series:number} {
  let saved=0,series=0;
  for(const [i,call] of calls.entries()) {
    const content=results[i]?.content;
    if(call.name!=="fetch_url" || typeof content!=="string" || content.length>256_000) continue;
    try {
      const raw=content.replace(/^Wall time:[^\n]*\nOutput:[ \t]*\r?\n/,"");
      const result=exactJson(raw);
      if(!object(result) || result.ok!==true || !complete(result) || typeof result.text!=="string" ||
         !result.text.trimStart().startsWith("[")) continue;
      const packed=table(result.text);
      if(!packed) continue;
      // Only replace the unique text token, keeping even the envelope's spacing.
      const old=JSON.stringify(result.text), replacement=JSON.stringify(packed);
      const start=raw.indexOf(old);
      if(start<0 || start!==raw.lastIndexOf(old)) continue;
      const delta=Buffer.byteLength(old)-Buffer.byteLength(replacement);
      if(delta<=0) continue;
      const offset=content.length-raw.length+start;
      results[i].content=content.slice(0,offset)+replacement+content.slice(offset+old.length);
      saved+=delta;
      series++;
    } catch {
      // Malformed, unsafe or incomplete tool output stays verbatim.
    }
  }
  return {saved,series};
}

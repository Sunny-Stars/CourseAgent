type Observation = {content:string};
type AppliedTool = {name:string;args?:{find?:string;query?:string;mode?:string;selector?:string;depth?:string}};
type CellFlag={row:number;column:number;kind:"empty"|"conflict"|"no_match"};
type CandidateAudit = {
  gap?:string;
  reason?:string;
  omittedRows?:number;
  rowKeyColumns?:number[];
  omittedRequested?:number;
  indexedRows?:number;
  coverageUnknown?:boolean;
  weakRows?:number;
  weakColumns?:number[];
  duplicateRows?:number;
  emptyCells?:number;
  checkedFields?:number;
  anchoredFields?:number;
  unresolvedByColumn?:{column:number;count:number}[];
  cellsToReview?:CellFlag[];
  missingPeriods?:number;
};

function headingOnly(text:string,title:unknown) {
  if(typeof title!=="string")return false;
  const heading=title.split(/\s+[|–—]\s+/)[0].trim();
  return text.trim()===title.trim() || text.trim()===heading;
}

// Wall-clock matches are leads only. A date, timezone or role can still differ.
function clockValues(text:string){
  const minutes=new Set<number>();
  for(const m of text.matchAll(/(?<!\d)([01]?\d|2[0-3])[:：]([0-5]\d)(?!\d)(?:\s*([ap])\.?m\.?(?![a-z]))?/gi)){
    const hour=Number(m[1]);
    if(m[3] && (hour===0 || hour>12))continue;
    const h=m[3]?hour%12+(m[3].toLowerCase()==="p"?12:0):hour;
    minutes.add(h*60+Number(m[2]));
  }
  return minutes;
}
function readablePages(calls:readonly AppliedTool[], results:readonly Observation[], batchStart:number) {
  const pages=new Map<string,string[]>();
  const clockLeads=new Map<string,string>();
  const titles=new Map<string,string>();
  const passages=new Set<string>();
  const offsets=new Map<string,number>();
  const last=new Map<string,{end:number;index:number}>();
  const ids=new Map<string,string>();
  let large=0,failed=0,thin=0;
  const recovery={notFound:0,blocked:0,unfocusedLarge:0,noMatch:0};
  for (const [i,call] of calls.entries()) {
    if (call.name!=="fetch_url" && call.name!=="web_search") continue;
    const raw=results[i].content.split(/Output:[ \t]*\r?\n/).at(-1)!.split(/\r?\nImage output for tool call /)[0];
    try {
      const result=JSON.parse(raw);
      if(call.name==="web_search"){
        if (result?.ok && ["tavily","deepseek"].includes(result.via) && Array.isArray(result.results))
          for(const hit of result.results) {
            if(typeof hit.source==="string" && /^S\d{1,7}$/.test(hit.source) &&
               typeof hit.url==="string" && /^https?:\/\//i.test(hit.url)){
              const summary=[hit.snippet,hit.passage].filter(t=>typeof t==="string").join(" ").slice(0,2400);
              if(clockValues(summary).size)clockLeads.set(hit.source,summary);
            }
            if(hit?.page_available===true && typeof hit.url==="string" && /^https?:\/\//i.test(hit.url) &&
                /^S\d{1,7}$/.test(hit.source) && typeof hit.passage==="string" && hit.passage.trim() &&
                hit.passage.length<=300 && !headingOnly(hit.passage,hit.title))
              passages.add(hit.passage);
          }
        continue;
      }
      if (!result?.ok) {
        failed++;
        if(result?.error==="response_too_large")large++;
        // Only advise on the most recent batch. Never quote a remote URL,
        // result string, or user-supplied search expression as instructions.
        if(i>=batchStart) {
          const error=result?.error;
          if(error==="http_404" || error==="http_410" || error==="missing_article")recovery.notFound++;
          if(error==="blocked_address" || error==="blocked_url" || error==="access_denied")recovery.blocked++;
          if(error==="no_match")recovery.noMatch++;
          if(error==="response_too_large" && !call.args?.find && !call.args?.selector &&
             ["auto","direct","crawl4ai"].includes(call.args?.mode??"auto"))recovery.unfocusedLarge++;
        }
        continue;
      }
      if (result.via==="metadata" || typeof result.url!=="string") continue;
      const text=typeof result.text==="string"?result.text:"";
      if (!text.trim() || headingOnly(text,result.title) ||
          /please complete the following challenge to confirm|verify you are human to continue|请完成验证后继续/i.test(text.slice(0,400))){
        thin++;
        continue;
      }
      const url=new URL(result.url);
      url.hash="";
      for (const key of url.searchParams.keys())
        if (/^(?:utm_|fbclid|gclid)/i.test(key)) url.searchParams.delete(key);
      url.searchParams.sort();
      const key=url.href.replace(/\/$/,"");
      if (Number.isSafeInteger(result.next_offset) && result.next_offset>0 && result.next_offset<=10000000)
        offsets.set(key,result.next_offset);
      else offsets.delete(key);
      const excerpts=pages.get(key)??[];
      if(typeof result.title==="string" && result.title.trim())titles.set(key,normalized(result.title.slice(0,300)));
      const prev=last.get(key);
      if(/^S\d{1,7}$/.test(result.source))ids.set(key,result.source);
      if(prev && result.offset===prev.end && result.offset>0){
        excerpts[prev.index]+=text;
        prev.end+=text.length;
      }else if(!excerpts.includes(text)){
        last.set(key,{end:(Number.isSafeInteger(result.offset)?result.offset:0)+text.length,index:excerpts.length});
        excerpts.push(text);
      }
      // Additional page hits are separate, noncontiguous evidence. Never
      // append them to the prefix or infer a joined table row across offsets.
      if(/^(?:tavily|deepseek)_snapshot$/.test(result.via) && result.offset===0 &&
          result.next_offset===text.length && Array.isArray(result.matches)){
        let boundary=text.length;
        for(const part of result.matches.slice(0,2)){
          if(!Number.isSafeInteger(part?.offset) || part.offset<boundary || typeof part.text!=="string" ||
            !part.text.trim() || part.text.length>440 || part.offset+part.text.length>120000)continue;
          if(!excerpts.includes(part.text))excerpts.push(part.text);
          boundary=part.offset+part.text.length;
        }
      }
      pages.set(key,excerpts);
    } catch {
      // Failed or unstructured tool output cannot establish a retrieved page.
    }
  }
  return {pages,titles,offsets,large,failed,ids,thin,passages,recovery,clockLeads};
}

function normalized(value:string) {
  return value.normalize("NFKC").toLowerCase().replace(/(\d),(?=\d)/g,"$1")
    .replace(/[^\p{L}\p{N}]+/gu," ").trim();
}
function valueKey(value:string) {
  return normalized(value.normalize("NFKC")
    .replace(/[$¥€£%]/g, mark=>" "+({"$":"moneydollar","¥":"moneyyen","€":"moneyeuro","£":"moneypound","%":"percentmark"}[mark]??"")+" ")
    .replace(/(^|\s)[−-](?=\s*\d)/g,"$1 negativesign ")
    .replace(/(\d)\.(?=\d)/g,"$1 decimalpoint "));
}
function cells(line:string) {
  const text=line.trim();
  return text.startsWith("|") && text.endsWith("|")
    ? text.slice(1,-1).split(/(?<!\\)\|/).map(x=>x.trim()) : undefined;
}

function markdownTables(text:string) {
  const lines=text.slice(0,96_000).split(/\r?\n/);
  const tables:{header:string[]; rows:string[][]}[]=[];
  for(let i=0;i<lines.length-1;i++) {
    const header=cells(lines[i]);
    const separator=cells(lines[i+1]);
    if (!header || header.length<2 || separator?.length!==header.length ||
        !separator.every(s=>/^:?-{3,}:?$/.test(s))) continue;
    const rows:string[][]=[];
    for(i+=2;i<lines.length && rows.length<160;i++) {
      const row=cells(lines[i]);
      if (!row) break;
      rows.push(row);
    }
    tables.push({header:header.map(normalized),rows});
  }
  return tables;
}

// Parse only a clearly delimited schema supplied by the user. Prompt labels
// stay in the user role; advice and telemetry refer to column numbers.
function requestedColumns(prompt:string,allowProseCue=false){
  const text=prompt.slice(0,32000).replace(/[ \t]+/g," ");
  const intro=/(?:\b(?:following )?columns?(?: names?| headers?| headings?)?(?: in the table)?(?: should be| are)?(?: as follows)?(?:,? *\(?(?:in (?:(?:this|the) )?(?:exact )?order|in sequence)\)?)?|(?:列名|表头)(?:依次)?(?:为)?) *[:：] */i.exec(text);
  if(!intro)return [];
  const tail=text.slice(intro.index+intro[0].length);
  const block=tail.trimStart().split(/\r?\n *\r?\n/,1)[0].split(/\r?\n/,21);
  let raw=block[0]?.trim();
  if(!raw)return [];
  // A sentence following a list can inform retrieval, without making that
  // inferred list a mandatory schema. Ignore decimals and parenthesized units.
  let inferred=false;
  let nesting=0;
  for(let i=0;i<Math.min(620,raw.length-1);i++){
    const c=raw[i];
    if(/[（(]/.test(c))nesting++;
    if(/[）)]/.test(c))nesting--;
    if(nesting || !(c==="。" || c==="." && /\s/.test(raw[i+1])))continue;
    if(c==="." && /(?:\b[A-Za-z]\.){2,}$/.test(raw.slice(0,i+1)))continue;
    if(!allowProseCue)return [];
    raw=raw.slice(0,i).trim();
    inferred=true;
    break;
  }
  // Split on line breaks only for a clean list directly under the heading.
  // Prose, malformed groups and instructions cannot create additional fields.
  if(/^\r?\n/.test(tail) && block.length>=2 && block.length<=20){
    const items=block.map(s=>s.trim().replace(/^([-*•]|\d+[.)、])\s+/,""));
    if(items.every(s=>s.length<=100 && !/[|:：;；!?。！？]|\.$|^(?:please|use|give|include|output|return|do not|don't|if|separate)\b|^(?:请|不要|输出|如果)/i.test(s)
      && !/[,，、（）()]/.test(s.replace(/[（(][^（）()]*[）)]/g,"")))){
      const labels=items.map(normalized);
      if(labels.every(Boolean) && new Set(labels).size===labels.length)return labels;
    }
  }
  if(raw.length>620)return [];
  const pipe=raw.includes("|");
  // A unit or a list of variants in parentheses belongs to one column.
  const parts:string[]=[];
  const line=raw.replace(/[.。]$/,"").replace(/^\||\|$/g,"");
  let start=0,depth=0;
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(/[（(]/.test(c))depth++;
    else if(/[）)]/.test(c)){if(--depth<0)return [];}
    else if(!depth && (pipe?c==="|":/[,，、]/.test(c))){
      parts.push(line.slice(start,i));
      start=i+1;
    }else if(!depth && /[;；]/.test(c))return [];
  }
  if(depth || /\.\s+\p{L}/u.test(line.replace(/\b(?:[A-Za-z]\.){2,}/g,"")))return [];
  parts.push(line.slice(start));
  const labels=parts
    .map(s=>normalized(s.trim().replace(/^and\s+/i,"")));
  if(labels.length<(inferred?3:2) || labels.length>20 || new Set(labels).size!==labels.length ||
      !labels.every(s=>s && s.length<=90))return [];
  return labels;
}

function columnSignals(labels:string[], texts:string[]){
  const corpus=texts.map(normalized).join(" ");
  const words=new Set(corpus.split(" "));
  const gaps:number[]=[];
  // A label occurrence can guide retrieval but does not certify a value.
  const terms=labels.map(label=>label.split(" ").filter(k=>k.length>1 && !/^(?:the|and|of|in|for|year|name|total|number|usd|bn|per|as|fy|by|\d+)$/.test(k)));
  labels.forEach((label,i)=>{
    // Do not use a shared stem as proof for every sibling column.
    const keywords=terms[i].filter(k=>!terms.some((other,j)=>j!==i && other.includes(k)));
    const matched=keywords.length?keywords.some(k=>/\p{Script=Han}/u.test(k)?corpus.includes(k):words.has(k)):mentions(corpus,label);
    if(!matched)gaps.push(i+1);
  });
  return {columnCount:labels.length,columnGaps:gaps};
}

function groupedTextKeys(header:string[],rows:string[][],prompt:string){
  if(header.length<3 || rows.length<2 || !header[0])return false;
  const input=normalized(prompt);
  const separate=(mentions(input,"same "+header[0]) || input.includes("同一"+header[0])) &&
    /\b(?:own|separate|individual|different)\s+(?:lines?|rows?)\b|分行|分别列|单独一行/i.test(prompt);
  if(!separate && !/^(?:country|region|territory|category|class|group|market|state|province|district|division|continent|国家|区域|地区|省份|组别|类别)$/i.test(header[0]))return false;
  const complete=rows.filter(r=>r.length===header.length);
  const groupNames=new Set(complete.map(r=>normalized(r[0])));
  const members=complete.map(r=>normalized(r[1]));
  if(groupNames.size===complete.length || !members.every(m=>m && /\p{L}/u.test(m) && !placeholder.test(m)))return false;
  return new Set(members).size>=Math.max(2,Math.ceil(complete.length/2));
}

// Require an actual header and separator. A prose answer explaining the lack
// of records, or code that merely contains a pipe, is not a damaged table.
export function tableReview(prompt:string,candidate:string){
  if(!/(?:\b(?:one|single|a)\s+markdown\s+table\b|(?:一个|一张)\s*(?:markdown\s*)?表格)/i.test(prompt))return;
  const tables=markdownTables(candidate);
  if(tables.length!==1)return;
  const {header,rows}=tables[0];
  const outside=candidate.split(/\r?\n/).some(line=>{
    const s=line.trim();
    return !!s && !/^\x60{3}(?:markdown|md)?$/i.test(s) && !cells(s);
  });
  if(!rows.length || rows.some(r=>r.length!==header.length))
    return {issue:"malformed_table",outside};
  const expected=requestedColumns(prompt);
  if(expected.length && header.length!==expected.length)return {issue:"table_columns",outside};
  if(expected.length && /\b(?:exact order|in (?:this )?order|in sequence)\b|按顺序|按此顺序|依次/i.test(prompt) &&
     expected.every(h=>header.includes(h)) && expected.some((h,i)=>header[i]!==h))
    return {issue:"table_order",outside};
  return {outside};
}

// Preserve only complete Markdown rows from a visible, truncated response.
// No arbitrary prose/JSON or model reasoning is ever concatenated.
export function tablePrefix(prompt:string,text:string) {
  if(text.length>96000 || !text.trimStart().startsWith("|"))return;
  const lines=text.trimStart().split(/\r?\n/);
  lines.pop(); // an unfinished last line is never evidence of a complete row
  if(lines.length<3 || lines.length>162)return;
  const prefix=lines.join("\n");
  const review=tableReview(prompt,prefix);
  if(!review || review.issue || review.outside)return;
  const width=cells(lines[0])?.length;
  if(!width || !cells(lines[1])?.every(c=>/^:?-{3,}:?$/.test(c)))return;
  const rows=lines.slice(2);
  if(rows.some(r=>cells(r)?.length!==width || r.trim()===lines[0].trim() || r.trim()===lines[1].trim()))return;
  return {prefix,anchor:rows.at(-1)!.trim(),width,rows:rows.length};
}

export function resumeTable(prefix:NonNullable<ReturnType<typeof tablePrefix>>,text:string,cut:boolean) {
  const lines=text.trimStart().split(/\r?\n/);
  if(lines.shift()?.trim()!==prefix.anchor)return;
  if(cut)lines.pop();
  else while(lines.length && !lines.at(-1)?.trim())lines.pop();
  const seen=new Set(prefix.prefix.split("\n").map(r=>r.trim()));
  if(!lines.length || lines.length+prefix.rows>160)return;
  for(const line of lines){
    const fields=cells(line);
    if(fields?.length!==prefix.width || fields.every(v=>/^:?-{3,}:?$/.test(v)) || seen.has(line.trim()))return;
    seen.add(line.trim());
  }
  const result=prefix.prefix+"\n"+lines.join("\n");
  if(result.length<=96000)return result+(cut?"\n":"");
}

function numberedRows(prompt:string){
  const items=[...prompt.slice(0,24000).matchAll(/^[ \t]*(\d{1,3})[.)、．][ \t]+([^\r\n]{2,120})$/gm)];
  if(items.length<3 || items.length>80 || !items.every((m,i)=>Number(m[1])===i+1))return [];
  const keys=items.map(m=>normalized(m[2]));
  return keys.every(Boolean) && new Set(keys).size===keys.length ? keys : [];
}

const legalSuffix=/(?:,\s*|\s+)(?:inc\.?|incorporated|ltd\.?|limited|llc|plc|corp\.?|corporation)$/i;
function namedOrganizations(prompt:string){
  if(!/\bmarkdown\s+table\b/i.test(prompt) || !/\bnamely\s*:/i.test(prompt))return [];
  const otherColumns=requestedColumns(prompt).slice(1).filter(c=>!/\b(?:company|organization|organisation|firm|corporate|name)\b/.test(c));
  // A parenthetical qualifier of another named column does not apply to
  // the row label. If its scope is unclear, preserve the model's spelling.
  const scope=prompt.replace(/\(\s*full name\s*\)/gi,(phrase,index)=>{
    const preceding=" "+normalized(prompt.slice(Math.max(0,index-128),index));
    return otherColumns.some(c=>preceding.endsWith(" "+c))?"":phrase;
  });
  if(/\b(?:legal|registered|official|full) (?:company |corporate |organization )?names?\b|legal suffix/i.test(scope))return [];
  const groups=[...prompt.slice(0,24000).matchAll(/\bnamely\s*:\s*([^.\r\n;:|]{3,700})(?=\.|\n|$)/gi)];
  if(groups.length!==1)return [];
  const labels=groups[0][1].split(/,\s*/).map(s=>s.trim().replace(/^and\s+/i,""));
  if(labels.length<3 || labels.length>30 || labels.some(s=>!/^[\p{L}\d][\p{L}\p{M}\d'’&() -]{0,78}$/u.test(s) ||
      legalSuffix.test("x "+s)))return [];
  return new Set(labels.map(normalized)).size===labels.length?labels:[];
}

// Formatting only. A partial/ambiguous match must never silently merge entities.
export function alignTableLabels(prompt:string,answer:string){
  const labels=namedOrganizations(prompt);
  if(!labels.length || answer.length>96000)return answer;
  const review=tableReview(prompt,answer);
  if(!review || review.outside || review.issue)return answer;
  const table=markdownTables(answer)[0];
  if(table.rows.length!==labels.length || !/^(?:company|organization|organisation|firm)(?: name)?$/.test(table.header[0]))return answer;
  const original=new Map(labels.map(k=>[k.toLowerCase(),k]));
  const replacements=new Map<string,string>();
  for(const row of table.rows){
    const key=row[0].replace(legalSuffix,"").toLowerCase();
    const name=original.get(key);
    if(!name)return answer;
    original.delete(key);
    replacements.set(row[0],name);
  }
  let line=0;
  return answer.replace(/^([ \t]*\|[ \t]*)([^|\r\n]+?)([ \t]*\|)/gm,(all,lead,key,end)=>
    ++line>2 && replacements.has(key)?lead+replacements.get(key)+end:all);
}

function datedRole(prompt:string){
  const office=/\b(?:chair(?:person|man|woman)?|president|director|mayor|chief|governor|officeholder|superintendent|secretary|minister|dean|CEO)\b|主席|会长|校长|市长|主任|董事长|负责人|任职/i;
  return /(?:19|20)\d\d/.test(prompt) ? prompt.match(office)?.[0] : undefined;
}
export function roleLookup(prompt:string){
  return datedRole(prompt) ?
    "For dated offices, look for an election, appointment or leadership announcement separately from membership. Search the publisher for the role and organization, including the preceding term. Verify the effective interval; a roster alone does not establish the office." : "";
}

export function briefVisualAnswer(prompt:string){
  if(/^(?:which|what)\s+[^?]+\?\s*$/i.test(prompt.trim()) &&
     !/\b(?:date|time|number|position|rank|year|why|when|and|explain|show|include|details?|describe|source|cite|list|how|format|justify|compare|give|output)\b/i.test(prompt))
    return "For one requested identity or category, give the shortest unambiguous label including any eligibility boundary. Avoid extra background or Markdown. Correct a false premise briefly when necessary.";
  if(/^(?:when|what(?:'s| is)? (?:the )?(?:release|launch|premiere) (?:time|date))\b[^?]+\?\s*$/i.test(prompt.trim()) &&
      /\b(?:release[ds]?|launch(?:ed)?|premiere[ds]?|debut(?:ed)?)\b/i.test(prompt) &&
      !/\b(?:and|explain|format|include|why|cite|where|details|source|how|time zone)\b/i.test(prompt))
    return "Check the exact edition, season or generation shown against a dated source. Do not substitute the first release of the parent series. For a single date give YYYY-MM-DD if established, preserving any requested time.";
  if(/^who (?:is|was)\b[^?]+\?\s*$/i.test(prompt.trim()) && !/\b(?:and|why|explain|include|source|cite)\b/i.test(prompt))
    return "Verify the identifying features first, then the specific relationship to the person asked for. If established, give just that person's name.";
  if(/\b(?:explain|why|justify|evidence|cite|source|reason|details|describe|show|how|list|which|format|output|include|and (?:what|where|when|who))\b|解释|依据|说明|为什么|列出|格式|给出|来源/i.test(prompt))return "";
  if(/^(?:is|are|do|does|did|was|were|has|have|can)\b[^?]+\?\s*$/i.test(prompt.trim()) ||
    /^[^？?]+(?:吗|是否[^？?]+)[？?]\s*$/.test(prompt.trim()))
    return "For a simple yes/no question give just the verdict in the question's language when supported. If uncertain, say what is unresolved.";
  if(/^(?:which|what)\s+(?:number|position|rank)\b[^?]+\?\s*$/i.test(prompt.trim()))
    return "If the evidence establishes a single requested number, answer with the number alone.";
  if(/^(?:when|(?:on )?what date)\b[^?]+\?\s*$/i.test(prompt.trim()))
    return "For a single calendar date, use YYYY-MM-DD if the full date is established and no other format was requested. Do not invent missing parts.";
  return "";
}

function mentions(text:string, value:string) {
  if(!value)return false;
  return /\p{Script=Han}/u.test(value) ? text.includes(value) : (" "+text+" ").includes(" "+value+" ");
}

function nearby(text:string, keys:string[], value:string) {
  if(!keys.every(k=>mentions(text,k)) || !mentions(text,value))return false;
  const anchor=keys.reduce((a,b)=>b.length>a.length?b:a);
  for (let offset=text.indexOf(anchor);offset>=0;offset=text.indexOf(anchor,offset+anchor.length)) {
    const part=text.slice(Math.max(0,offset-180),offset+anchor.length+180);
    if(keys.every(key=>mentions(part,key)) && mentions(part,value))return true;
  }
  return false;
}

const placeholder=/^(?:nan|n a|na|unknown|unavailable|unresolved|not (?:verified|found|confirmed)(?: (?:in|from) (?:the )?(?:available |retrieved |provided )?(?:sources?|evidence))?|not available|not applicable|未查到|未知|未核实|无资料|未公开)$/i;

function yearKey(value:string) {
  const year=value.trim().match(/^(?:fy\s*)?(\d{4})(?:\.0+|年)?$/i);
  return year?.[1];
}
function annualRange(prompt:string){
  if(!/\b(?:annual(?:ly)?|yearly|every year|each year|fiscal years?|per year|year-by-year)\b|逐年|每年|各年/i.test(prompt))return;
  const spans=[...prompt.matchAll(/(?:\bFY)?(\d{4})年?\s*(?:[–—-]|to|through|至|到)\s*(?:FY)?(\d{4})/gi)];
  if(new Set(spans.map(m=>m[1]+"-"+m[2])).size!==1)return;
  const [,start,end]=spans[0];
  if(+end>=+start && +end-+start<160)return Array.from({length:+end-+start+1},(_,i)=>String(+start+i));
}

const calendarMonths="january february march april may june july august september october november december".split(" ");
function monthIndex(name:string,year:string){
  const month=calendarMonths.findIndex(m=>m===name.toLowerCase() || m.slice(0,3)===name.toLowerCase());
  return month===-1?undefined:Number(year)*12+month;
}
function monthRange(prompt:string,labels:string[]){
  if(!labels.some(l=>timeAxis.test(l) && /month|月份/.test(l)))return;
  const spans=[...prompt.matchAll(/\b([a-z]{3,9})\.?\s+(\d{4})\s*(?:to|through|[-–—])\s*([a-z]{3,9})\.?\s+(\d{4})\b/gi)];
  if(spans.length!==1)return;
  const [,a,b,c,d]=spans[0],start=monthIndex(a,b),end=monthIndex(c,d);
  if(start===undefined || end===undefined || end<=start || end-start>59)return;
  return Array.from({length:end-start+1},(_,i)=>start+i);
}
function columnMonth(cell:string,range:number[]){
  const m=cell.replace(/^\*\*(.+)\*\*$/,"$1").trim().match(/^([a-z]{3,9})\.?[\s'’/-]+(\d{2}|\d{4})$/i);
  if(!m)return;
  const y=m[2].length===4?m[2]:range.map(n=>String(Math.floor(n/12))).find(y=>y.endsWith(m[2]));
  return y?monthIndex(m[1],y):undefined;
}
function* monthlyTables(part:string,range:number[]){
  const lines=part.split(/\r?\n/);
  let heading="";
  for(let i=0;i<lines.length;i++){
    const line=lines[i].trim();
    if(!line)continue;
    const header=cells(line)??line.split("\t");
    if(header.length<3 || header.length>160){
      heading=line.match(/^#{1,6}\s+(.{1,180})$/)?.[1]??"";
      continue;
    }
    const months=header.map(c=>columnMonth(c,range));
    const active=months.filter(m=>m!==undefined && range.includes(m));
    if(active.length<2 || new Set(active).size!==active.length){heading="";continue;}
    const body=[];
    for(let j=i+1;j<lines.length && j<=i+260;j++){
      const row=cells(lines[j])??lines[j].split("\t");
      if(row.length===1 && /^\s*\|[^|]+\|\s*$/.test(lines[j]))continue;
      if(row.length!==months.length || row.some(x=>columnMonth(x,range)!==undefined))break;
      if(row.every(s=>/^:?-+:?$/.test(s)))continue;
      body.push(row);
    }
    yield {heading,header,months,body};
    heading="";
  }
}
// Compare each source separately. A table header plus a numeric data cell
// locates a reporting period but doesn't identify the metric, unit or entity.
function monthlyBlocks(prompt:string,labels:string[],pages:Map<string,string[]>,ids:Map<string,string>){
  const range=monthRange(prompt,labels);
  if(!range)return;
  const stamp=(i:number)=>Math.floor(i/12)+"-"+String(1+i%12).padStart(2,"0");
  const blocks=[];
  for(const [url,parts] of pages){
    const source=ids.get(url);
    if(!source)continue;
    const seen=new Set<number>();
    for(const part of parts){
      for(const {months,body} of monthlyTables(part,range)){
        for(const row of body){
          months.forEach((m,j)=>{
            if(m!==undefined && /^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(row[j]))seen.add(m);
          });
        }
      }
    }
    const periods=range.filter(i=>seen.has(i)).map(stamp);
    if(periods.length)blocks.push({source,periods,missing:range.filter(i=>!seen.has(i)).map(stamp)});
  }
  return blocks.length?blocks.slice(0,8):undefined;
}

// Coverage hints only. Count a year when bound to a numeric row, or to
// a year header with an aligned data row. Prose and isolated dates don't count.
function periodSignals(prompt:string,labels:string[],sources:string[]){
  if(!labels.some(s=>/^(?:(?:fiscal|calendar|reporting) )?year$|^fy$|^年份$/.test(s)))return;
  const years=annualRange(prompt);
  if(!years)return;
  const seen=new Set<string>();
  const numeric=(s:string)=>/^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(s);
  for(const source of sources){
    const rows=source.slice(0,96000).split(/\r?\n/).map(s=>cells(s)??s.split(/\t| {2,}|\s*\|\s*/).map(v=>v.trim()));
    for(const [i,row] of rows.entries()){
      const year=row[0]?.replace(/^FY\s*/i,"");
      if(years.includes(year) && row.slice(1).filter(numeric).length>=2)seen.add(year);
      if(row.filter(s=>years.includes(s)).length<2)continue;
      const next=rows[i+1]?.every(s=>/^:?-+:?$/.test(s))?rows[i+2]:rows[i+1];
      if(next?.length===row.length)row.forEach((s,j)=>{if(years.includes(s) && numeric(next[j]))seen.add(s);});
    }
  }
  return {periods:years.length,periodGaps:years.filter(y=>!seen.has(y))};
}

// A reporting period following a subject distinguishes observations for that
// subject. Descriptive dates such as "birth year" are not reporting periods.
const timeAxis=/^(?:(?:(?:fiscal|calendar|reporting|statistical|academic|financial|survey) )?(?:year|quarter|month|week|season|period)|fy|(?:报告|统计|会计)?(?:年|年度|年份|月份|季度|赛季|学年))$/i;

function indexSources(table:{header:string[];rows:string[][]},sources:string[],prompt:string,ids:(string|undefined)[]=[]){
  const axis=/^(?:region|market|country|territory|language|year|event|tournament|edition|version|variant|model(?: code| number)?|product|organization|organisation|institution|地区|市场|国家|年份|赛事|项目|语言|版本|型号|产品|机构)$/i;
  const identifier=table.header.findIndex(name=>/(?:^| )(?:id|identifier|control number|record number|serial number)$|编号$|唯一标识$/.test(name));
  const byPeriod=table.header.length>=3 && !timeAxis.test(table.header[0]) && timeAxis.test(table.header[1]);
  const keyCols=identifier>=0 ? [identifier] : (byPeriod || (axis.test(table.header[0]) && axis.test(table.header[1])) ||
    groupedTextKeys(table.header,table.rows,prompt)) ? [0,1] : [0];
  const indexed=new Map<string,string[][]>();
  const prose:string[]=[];
  const references=new Map<string,Set<string>>();
  let sourceId:string|undefined;
  const yearColumn=table.header.findIndex(h=>/^(?:year|fiscal year|calendar year|年份|年度|财年)$/.test(h));
  const keysOf=(row:string[])=>keyCols.map(i=>(i===yearColumn?yearKey(row[i]??""):undefined) ?? normalized(row[i]??""));
  const keyOf=(row:string[])=>JSON.stringify(keysOf(row));
  const months=byPeriod && table.rows.length && keyCols.length===2 ? monthRange(prompt,table.header):undefined;
  const pivotKeys=new Map<string,string>();
  if(months)for(const row of table.rows){
    const month=columnMonth(row[1]??"",months);
    if(month!==undefined && months.includes(month))pivotKeys.set(JSON.stringify([normalized(row[0]),month]),keyOf(row));
  }
  const field=(name:string)=>normalized(name).replaceAll(" ","");
  const target=table.header.map(field);
  // Only align explicit fields. Keep unrelated records as prose, never infer
  // a whole population from the submitted answer or from the first page.
  function merge(header:string[], rows:string[][]){
    const names=header.map(field);
    const positions=target.map(h=>names.indexOf(h));
    const present=positions.filter(i=>i>=0);
    if(keyCols.some(i=>positions[i]<0) || present.length<=keyCols.length ||
        new Set(present).size!==present.length || present.some(i=>names.lastIndexOf(names[i])!==i))return false;
    for(const values of rows){
      if(values.length!==names.length)continue;
      const row=positions.map(i=>values[i]??"");
      if(keysOf(row).some(k=>!k || placeholder.test(k)))continue;
      const key=keyOf(row);
      const entries=indexed.get(key)??[];
      entries.push(row.map(valueKey));
      indexed.set(key,entries);
      if(sourceId){
        const refs=references.get(key)??new Set<string>();
        refs.add(sourceId);
        references.set(key,refs);
      }
    }
    return true;
  }
  function align(header:string[],rows:string[][]){
    if(merge(header,rows))return true;
    if(yearColumn!==0 || keyCols.length!==1 || header.length<3 || header.length>161 || !rows.length)return false;
    const dates=header.slice(1).map(yearKey);
    if(dates.includes(undefined) || new Set(dates).size!==dates.length ||
      rows.some(row=>row.length!==header.length || !field(row[0])))return false;
    const names=rows.map(row=>row[0]);
    if(new Set(names.map(field)).size!==names.length)return false;
    // Only exact measure names participate. Do not assume aggregate groups,
    // annual vs fiscal periods or units from a similar-looking field.
    return merge([table.header[0],...names],dates.map((y,i)=>[y!,...rows.map(row=>row[i+1])]));
  }
  for(const [idx,source] of sources.entries()) {
    sourceId=ids[idx];
    let aligned=false;
    // A section heading can supply a single metric above a month pivot.
    // Join only submitted entities, never infer the requested population
    // from unrelated rows of a larger source. Require matching units.
    if(months && pivotKeys.size)for(const block of monthlyTables(source,months)){
      if(normalized(block.header[0])!==table.header[0] || !block.heading)continue;
      const metric=(s:string)=>normalized(s).replace(/isation\b/g,"ization");
      const name=metric(block.heading.split(/\s+[-–—]\s+/).at(-1)!);
      const pos=table.header.flatMap((h,i)=>i>1 && metric(h)===name?[i]:[]);
      if(pos.length!==1)continue;
      for(const record of block.body)block.months.forEach((month,j)=>{
        if(month===undefined || !months.includes(month))return;
        const k=pivotKeys.get(JSON.stringify([normalized(record[0]),month]));
        if(!k || !/^[+-]?\d[\d,]*(?:\.\d+)?%?$/.test(record[j]))return;
        const row=table.header.map(()=>"");
        row[pos[0]]=valueKey(record[j]);
        const existing=indexed.get(k)??[];
        existing.push(row);
        indexed.set(k,existing);
      });
    }
    for(const t of markdownTables(source))if(align(t.header,t.rows))aligned=true;
    // A vertically displayed record can be one plain, delimited paragraph.
    // Require explicit labels and the key in that same paragraph. Reject
    // duplicate headings instead of borrowing attributes from the next entry.
    if(/[:：]/.test(source)){
      const paragraphs=source.slice(0,96000).split(/\r?\n[ \t]*\r?\n/);
      for(const paragraph of paragraphs.slice(0,250)){
        const lines=paragraph.trim().split(/\r?\n/);
        if(lines.length<2 || lines.length>80)continue;
        const pairs=lines.map(line=>line.trim().match(/^([^:：|\t]{1,90})[:：][ \t]*(.{1,400})$/));
        if(pairs.some(pair=>!pair))continue;
        const names=pairs.map(pair=>pair![1].trim());
        if(new Set(names.map(field)).size!==names.length)continue;
        if(merge(names,[pairs.map(pair=>pair![2].trim())]))aligned=true;
      }
    }
    if(source.includes("\t")){
      let block:string[][]=[];
      for(const line of [...source.slice(0,96000).split(/\r?\n/),""]){
        if(line.includes("\t"))block.push(line.split("\t").map(s=>s.trim()));
        else{
          if(block.length>=2 && block.length<=201 && block.every(r=>r.length===block[0].length) &&
            align(block[0],block.slice(1)))aligned=true;
          block=[];
        }
      }
    }
    if(/^\s*[\[{]/.test(source))try{
      const data=JSON.parse(source);
      const records=Array.isArray(data)?data:Object.values(data??{}).find(Array.isArray);
      if(Array.isArray(records))for(const item of records.slice(0,200)){
        if(!item || typeof item!=="object" || Array.isArray(item))continue;
        const values=Object.values(item).map(v=>v==null || typeof v==="object"?"":String(v));
        if(merge(Object.keys(item),[values]))aligned=true;
      }
    }catch{/* Truncated JSON can still provide text leads, never a census. */}
    if(!aligned)prose.push(valueKey(source));
  }

  return {indexed,prose,yearColumn,keyCols,keysOf,keyOf,references};
}

// Build the same row/field index during research as at submission. The model
// still decides which records qualify. Only positions and validated source IDs
// are promoted to advisory context; all actual values stay in tool messages.
function matrixCoverage(prompt:string,header:string[],pages:Map<string,string[]>,titles:Map<string,string>,ids:Map<string,string>,requested:string[]){
  if(header.length<2)return;
  const docs=[...pages].flatMap(([url,parts])=>parts.map(text=>({text,id:ids.get(url)})));
  const {indexed,references,keyCols,yearColumn}=indexSources({header,rows:[]},docs.map(t=>t.text),prompt,docs.map(t=>t.id));
  const years=yearColumn===0 && keyCols.length===1?annualRange(prompt):undefined;
  const list=years??(keyCols.length===1 && keyCols[0]===0 && requested.length?requested:undefined);
  const keys=list?list.map(k=>JSON.stringify([k])):[...indexed.keys()].slice(0,160);
  if(!keys.length)return;
  const refs=new Set<string>();
  const missingByColumn=header.map(()=>0);
  let missing=0,supported=0,conflicts=0;
  const unclear:string[]=[],absent:string[]=[];
  const unresolved=new Set<string>();
  for(const [i,key] of keys.entries()){
    const records=indexed.get(key)??[];
    for(const id of references.get(key)??[])refs.add(id);
    for(let col=0;col<header.length;col++){
      if(keyCols.includes(col))continue;
      const values=new Set(records.map(r=>r[col]).filter(x=>x && !placeholder.test(x)));
      const address="R"+(i+1)+"C"+(col+1);
      if(!values.size){unresolved.add(address);missing++;missingByColumn[col]++;if(absent.length<10)absent.push(address);}
      else if(values.size>1){conflicts++;if(unclear.length<8)unclear.push(address);}
      else supported++;
    }
  }
  const expected=supported+missing+conflicts;
  const order=years?"ascending year":list?"input list":"observed source order";
  const gaps=missingByColumn.flatMap((n,i)=>n?["C"+(i+1)+"="+n]:[]);
  const sources=[...refs].slice(0,16);
  // Titles can identify the subject of an excerpt that started mid-sentence.
  // Keep these weak leads separate from evidence matching and from scores.
  const passageLeads:{row:number;column:number;source:string}[]=[];
  if(list && !years && missing){
    // Normalization replaces the punctuation inside acronyms with spaces.
    // Retain the qualifier instead of matching a generic noun on its own.
    const acronyms=(s:string)=>s.replace(/\b[a-z](?: [a-z])+\b/g,m=>m.replaceAll(" ",""));
    const terms=header.map(h=>acronyms(h).split(" ").filter(k=>k.length>1 &&
      !/^(?:the|and|of|in|for|name|per|by|each|million|billion|total|unit|\d+)$/.test(k)));
    for(const [url,parts] of pages){
      const source=ids.get(url);
      if(!source || passageLeads.length>=16)continue;
      for(const part of parts){
        const text=normalized(part);
        const subject=(titles.get(url)??"")+" "+text;
        const rows=list.flatMap((k,i)=>k.length>=3 && mentions(subject,k)?[i+1]:[]);
        if(rows.length!==1)continue;
        const row=rows[0];
        const words=new Set(acronyms(text).split(" "));
        for(let i=1;i<header.length && passageLeads.length<16;i++){
          const column=i+1, keys=terms[i];
          if(!unresolved.has("R"+row+"C"+column) || !keys.length ||
             passageLeads.some(p=>p.row===row && p.column===column && p.source===source))continue;
          const hits=keys.filter(k=>/\p{Script=Han}/u.test(k)?text.includes(k):words.has(k));
          if(hits.length>=Math.min(2,keys.length) && hits.some(k=>!terms.some((t,j)=>j!==i && t.includes(k))))
            passageLeads.push({row,column,source});
        }
      }
    }
  }
  const summary="Read tables ("+order+", data rows 1-based"+(sources.length?", "+sources.join(", "):"")+
      "): "+supported+"/"+expected+" cells have one distinct value. "+
      (unclear.length?"Source disagreements at "+unclear.join(", ")+". Check units and dates. ":"")+
      (absent.length?"Unmatched by column: "+gaps.join(", ")+". Examples: "+absent.join(", ")+". ":"")+
      (passageLeads.length?"Possible passages: "+passageLeads.map(p=>"R"+p.row+"C"+p.column+"@"+p.source).join(", ")+
        ". Check those excerpts first. A topic match does not establish the value, scope or period. ":"")+
      "Only exact headers and keys count here. Check prose and synonyms too. This is not a completeness guarantee.";
  return {supported,expected,missing,conflicts,sources,order,rows:keys.length,
    missingByColumn,missingSample:absent,conflictSample:unclear,passageLeads,advice:summary};
}

function auditTable(candidate:string, sources:string[], exhaustive:boolean,prompt:string):CandidateAudit {
  const table=markdownTables(candidate)[0];
  if (!table?.rows.length)
    return {gap:"missing_table",reason:"The requested table is missing or contains no data rows. Use the requested headers and verify each data row."};
  const {indexed,prose,yearColumn,keyCols,keysOf,keyOf}=indexSources(table,sources,prompt);
  let weakRows=0, duplicateRows=0, emptyCells=0, checkedFields=0, anchoredFields=0;
  const alerts:CellFlag[]=[], unconfirmed:CellFlag[]=[];
  const seen=new Set<string>();
  const weakColumns=new Set<number>();
  const pendingCounts=table.header.map(()=>0);
  for (const [index,row] of table.rows.entries()) {
    const keys=keysOf(row), key=keyOf(row);
    const completeKeys=keys.length===keyCols.length && keys.every(k=>k && !placeholder.test(k));
    if(completeKeys && seen.has(key))duplicateRows++;
    if(completeKeys)seen.add(key);
    const entries=indexed.get(key)??[];
    let weak=!completeKeys || row.length!==table.header.length;
    for(let col=0;col<table.header.length;col++) {
      const cell=row[col]?.trim();
      if(!keyCols.includes(col))checkedFields++;
      if(!cell){
        if(!keyCols.includes(col))pendingCounts[col]++;
        emptyCells++;weakColumns.add(col+1);weak=true;
        alerts.push({row:index+1,column:col+1,kind:"empty"});
        continue;
      }
      if(keyCols.includes(col))continue;
      const value=valueKey(cell);
      const recorded=entries.map(source=>source[col]).filter(Boolean);
      const concrete=new Set(recorded.filter(v=>!placeholder.test(v)));
      const unmatched=!value || placeholder.test(value)
        ? !recorded.length || concrete.size>0
        : concrete.size>0 ? concrete.size!==1 || !concrete.has(value)
        : !prose.some(source=>nearby(source,keys,value));
      if(unmatched){
        if(!value || placeholder.test(value))pendingCounts[col]++;
        weak=true;weakColumns.add(col+1);
        if(concrete.size)alerts.push({row:index+1,column:col+1,kind:"conflict"});
        else unconfirmed.push({row:index+1,column:col+1,kind:"no_match"});
      }else if(completeKeys && concrete.size===1 && concrete.has(value))anchoredFields++;
    }
    if(weak)weakRows++;
  }
  const omittedRows=exhaustive?[...indexed.keys()].filter(key=>!seen.has(key)).length:0;
  const coverageUnknown=exhaustive && !indexed.size;
  const years=new Set(table.rows.map(row=>yearKey(row[yearColumn]??"")));
  const missingPeriods=yearColumn>=0 ? annualRange(prompt)?.filter(y=>!years.has(y)).length ?? 0 : 0;
  const requested=numberedRows(prompt);
  const omittedRequested=Math.max(0,requested.length-table.rows.length);
  const gap=coverageUnknown || omittedRows || weakRows || duplicateRows || emptyCells || missingPeriods || omittedRequested ? "table_coverage" : undefined;
  const columns=[...weakColumns].sort((a,b)=>a-b);
  const unresolvedByColumn=pendingCounts.flatMap((count,i)=>count?[{column:i+1,count}]:[]);
  const unresolved=unresolvedByColumn.length?" "+unresolvedByColumn.map(x=>"C"+x.column+" has "+x.count+" unresolved").join(", ")+
    ". A source covering these columns across rows may resolve more than isolated lookups.":"";
  const fields=columns.length?" Recheck output columns "+columns.join(", ")+".":"";
  // Only a unique explicit source cell is an anchor. Prose co-occurrence
  // helps triage a review, but cannot attest to a particular cell.
  const cellsToReview=[...alerts,...unconfirmed].slice(0,16);
  const focus=cellsToReview.slice(0,8).map(x=>"R"+x.row+"C"+x.column+" ("+x.kind+")");
  return {gap,rowKeyColumns:keyCols.map(i=>i+1),omittedRows,omittedRequested,indexedRows:indexed.size,coverageUnknown,weakRows,weakColumns:columns,duplicateRows,emptyCells,missingPeriods,
    checkedFields,anchoredFields,cellsToReview,unresolvedByColumn,
    reason:gap ? "A coverage check flagged "+omittedRows+" source row keys absent from the answer, "+
      weakRows+" rows with unmatched fields, "+duplicateRows+" duplicate keys and "+emptyCells+" empty cells."+
      fields+unresolved+(focus.length?" Draft data cells to consider (1-based): "+focus.join(", ")+".":"")+
      (omittedRequested?" Check "+omittedRequested+" potentially omitted numbered entries.":"")+
      (missingPeriods?" Missing years within the requested interval: "+missingPeriods+".":"")+
      (coverageUnknown?" No matching source table establishes complete coverage. Check the full scope.":"")+" These flags are review leads. Confirm eligibility and scope before adding or changing a row." : undefined};
}

// Respect record boundaries. Each named value needs its own dated passage;
// a year in another sentence, row or adjacent person's entry is insufficient.
function anchoredField(field:string,sources:string[]) {
  const labelled=field.match(/^(\d{4})年?\s*[:：]\s*(.+)$/u);
  if(!labelled)return sources.some(s=>mentions(valueKey(s),valueKey(field)));
  const [,year,rest]=labelled;
  const names=rest.split(/\s*(?:[,，、]|\band\b)\s*/i).map(normalized).filter(Boolean);
  if(!names.length || names.length>12)return false;
  return names.every(name=>sources.some(source=>source.split(/[\r\n;；。]+|(?<!\b[A-Z])\.\s+/u).some(line=>{
    if(!line.includes(year))return false;
    const body=" "+normalized(line)+" ";
    if(!/\d{4}年?\s*[:：]/u.test(line)) {
      if(/\(\s*\d{4}\s*\)/.test(line))
        return [...line.matchAll(/\(\s*(\d{4})\s*\)/g)].some(m=>
          m[1]===year && (" "+normalized(line.slice(0,m.index))).endsWith(" "+name));
      if(body.includes(" "+name+" "+year+" ") || body.includes(" "+year+" "+name+" "))return true;
    }
    // For an explicitly year-labelled list allow subsequent entries in the
    // same list, but never claim a name with a different attached date.
    const pairs=line.split(/(?=\b\d{4}年?\s*[:：])/u);
    return pairs.some(part=>part.trim().startsWith(year) && /^\s*\d{4}年?\s*[:：]/.test(part) &&
      !/\d{4}/.test(part.trim().slice(4)) && mentions(normalized(part),name));
  })));
}

// A whole page can include multiple rosters. Only treat a name as directly
// listed when it follows a role label on the same line or the next line.
function rosterGaps(prompt:string,answer:string,texts:string[]){
  const names=answer.split(/\s*(?:[,，、;；\n]|\s+(?:and|&)\s+)\s*/i).map(normalized).filter(Boolean);
  if(names.length<2 || names.length>16)return [];
  const roles=prompt.match(/\b(?:among|of|out of) (?:the )?([a-z-]+)\b.{0,240}?\b(?:became|served as|joined|appointed|elected|selected|chosen) (?:(?:as|a|an|the|new) )*([a-z-]+)/i);
  if(!roles || roles[1].length<4 || roles[2].length<4)return names.map((_,i)=>i+1);
  const membership=roles.slice(1,3).map(label=>{
    const role=label.toLowerCase().replace(/s$/,"");
    const entries:string[]=[];
    for(const t of texts){
      const lines=t.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      for(const [i,line] of lines.entries()){
        const [heading,rest]=line.split(/[:：]/,2);
        if(normalized(heading).replace(/s$/,"")!==role)continue;
        const row=rest?.trim() || lines[i+1] || "";
        if(row.length<=300 && !/[:：]/.test(row))entries.push(normalized(row));
      }
    }
    return entries;
  });
  return names.flatMap((name,i)=>membership.every(list=>list.some(row=>mentions(row,name)))?[]:[i+1]);
}

// A date is a retrieval anchor, not proof of attendance. Expose only counts,
// positions and validated source IDs, never page prose, in privileged messages.
const monthNames=["january","february","march","april","may","june","july","august","september","october","november","december"];
const monthWord=monthNames.map(m=>m.slice(0,3)+"(?:"+m.slice(3)+")?").join("|");
const calendar=new RegExp(
  String.raw`(?<!\d)(?:(\d{4})年\s*)?(\d{1,2})月\s*(\d{1,2})[日号]|(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)|\b(?:(${monthWord})\.?\s+(\d{1,2})|(\d{1,2})\s+(${monthWord}))\b(?:,?\s+(\d{4})\b)?`,"gi");
function eventDays(text:string){
  return [...text.matchAll(calendar)].map(m=>{
    const word=(m[7]||m[10])?.toLowerCase();
    const month=word?1+monthNames.findIndex(n=>n.startsWith(word)):Number(m[2]||m[5]);
    return {month,day:Number(m[3]||m[6]||m[8]||m[9]),year:m[1]||m[4]||m[11],start:m.index,end:m.index+m[0].length};
  });
}
function requestedEvent(prompt:string){
  if(!/出席|签约|到场|参会|主持|典礼|颁奖|\b(?:attended|signatories|ceremony|meeting|signed|participants|speakers)\b/i.test(prompt) ||
     !/姓名|人名|哪两位|谁|负责人|\b(?:names?|who|attendees|speakers|signatories)\b/i.test(prompt))return;
  const dates=eventDays(prompt);
  return dates.length===1?dates[0]:undefined;
}
export function eventAdvice(prompt:string){
  return requestedEvent(prompt)?
    "For each person look for the exact event notice and attendee list. Check the original host's report first. Use the date, role and a short distinctive phrase without assuming a name.":"";
}
function compareEventDate(target:NonNullable<ReturnType<typeof requestedEvent>>,d:ReturnType<typeof eventDays>[number]){
  if(target.month!==d.month || target.day!==d.day)return "other";
  if(target.year && !d.year)return "unclear";
  return !target.year || target.year===d.year?"matched":"other";
}
function groupEventSources(target:NonNullable<ReturnType<typeof requestedEvent>>,pages:Map<string,string[]>,ids:Map<string,string>){
  // Retain evidence across reads. An undated heading or a later excerpt
  // alone cannot erase a previous match on that same source.
  const groups={matched:[] as string[],other:[] as string[],unclear:[] as string[]};
  const byId=new Map<string,Set<keyof typeof groups>>();
  for(const [key,parts] of pages){
    const id=ids.get(key);
    if(!id)continue;
    const labels=byId.get(id)??new Set<keyof typeof groups>();
    for(const part of parts)for(const d of eventDays(part))labels.add(compareEventDate(target,d));
    byId.set(id,labels);
  }
  for(const [id,labels] of byId){
    const bucket=labels.has("matched")?"matched":labels.has("other") && !labels.has("unclear")?"other":"unclear";
    groups[bucket].push(id);
  }
  for(const list of Object.values(groups))list.splice(0,Math.max(0,list.length-5));
  return groups;
}
function eventWindows(target:NonNullable<ReturnType<typeof requestedEvent>>,sources:string[]){
  const windows:string[]=[];
  for(const source of sources){
    const dates=eventDays(source);
    for(const [i,d] of dates.entries()){
      if(compareEventDate(target,d)!=="matched")continue;
      const right=Math.min(d.end+450,dates[i+1]?.start??source.length);
      const left=Math.max(d.start-160,dates[i-1]?.end??0);
      // A preceding entry can end immediately before the next date.
      const before=source.slice(left,d.start).split(/[。；;\n]|\.\s+/).at(-1)??"";
      windows.push(valueKey(before+source.slice(d.start,right)));
    }
  }
  return windows;
}

export function researchGrounding(prompt:string, visual:boolean, calls:readonly AppliedTool[], results:readonly Observation[], batchStart=0) {
  if (!calls.some(c=>c.name==="web_search" || c.name==="fetch_url")) return;
  const currentRole=/\b(?:current|incumbent|now serving)\b.{0,32}\b(?:president|director|chair|leader|head|mayor|chief|officeholder|secretary)\b|现任.{0,16}(?:领导|负责人|主席|校长|书记|市长|主任|董事长)/is.test(prompt);
  const sharedAttribution=(/\bfirst\b[\s\S]{0,900}\bsecond\b/i.test(prompt) || /首个|第一[次项]|两次|两份/.test(prompt)) &&
    /\b(?:full name|who was|who is|shared author|same person)\b|(?:同一|共同).{0,10}(?:姓名|作者|负责人)|全名/i.test(prompt);
  const datedOffice=roleLookup(prompt);
  const intersection=/\b(?:who|which [\p{L}-]+) (?:among|of|out of)\b.{1,240}\b(?:also|became|served|appointed|elected|selected|chosen|later|joined)\b|(?:之中|其中|当中).{0,45}(?:哪位|哪些人|谁).{0,40}(?:又|还|也|当选|担任)/iu.test(prompt);
  const event=requestedEvent(prompt);
  const timeQuery=/\b(?:schedule|timings?|what time|start times?|end times?|opening hours|time slots?)\b|时间表|起止时间|时刻|几点|开放时间/i.test(prompt);
  const linked=timeQuery || !!event || intersection || sharedAttribution || currentRole || !!datedOffice ||
    /\bsource homepage\s*:|\b(?:who|which|what|when|where)\b[^?]{3,160}\band\b[^?]{2,120}\?|分别|以及|对应的|所属的/i.test(prompt) ||
    /\b(?:then|whose|follow|affiliation|alumnus|alma mater|his university|her university)\b|查阅.{0,30}(?:履历|资料)|母校|随后|再查|继而|进而|由此/i.test(prompt);
  const matrix=/\bmarkdown\s+table\b|Markdown\s*表格|表格.{0,28}(?:列名|各列|每列)|(?:列名|各列|每列).{0,28}表格/is.test(prompt);
  if (!visual && !linked && !matrix) return;
  const {pages,titles,offsets,large,failed,ids,thin,passages,recovery:recent,clockLeads}=readablePages(calls,results,batchStart);
  const timed=!matrix && timeQuery;
  const observed=timed?clockValues([...pages.values()].flat().join("\n")):new Set<number>();
  const yearHints=prompt.match(/\b(?:19|20)\d\d\b/g)??[];
  const clockIds=timed?[...clockLeads].filter(([,text])=>!yearHints.length || yearHints.some(y=>text.includes(y)))
    .map(([id])=>id).slice(0,8):[];
  const clockAdvice=timed?"Compare the specific event page or dated policy with any overview. Check each requested category separately. Match the year, date, local time and time zone. Distinguish the announcement from its effective time. "+
    (clockIds.length?"Search leads containing a time: "+clockIds.join(", ")+". Inspect the relevant passages before using them. Snippets alone do not establish the time. ":"")+
    (!observed.size?"No clock time in the opened text yet. Do not infer a precise hour from the date.":"If records disagree, prefer the most directly applicable dated source and mention material uncertainty."):"";
  const continuations=offsets.size;
  const state={failed,large,thin,passages:passages.size,continuations,readIds:[...ids.values()].slice(-12),recovery:recent};
  const failedBatch=Object.values(recent).some(Boolean);
  const recovery=[
    thin?"Ignore empty headings and access challenges. A source with no facts is not corroboration.":"",
    passages.size?"A passage is verbatim cached page text. Check its local context; a snippet alone is a lead.":"",
    recent.notFound?recent.notFound+" missing (404/410 or empty article). A failed path is a poor template. Check a real link or a page_available source ID before expanding to other rows.":"",
    recent.blocked?recent.blocked+" reads blocked. Respect access restrictions and look for independent public sources.":"",
    recent.noMatch?recent.noMatch+" no_match. A phrase miss does not rule out the fact. Consider a shorter label, alternative spelling or the section index.":"",
    recent.unfocusedLarge?"For an oversized HTML or text source, fetch_url with find set to a literal field label can read a bounded section. Otherwise look for a smaller published table.":"",
    failedBatch && !pages.size && !passages.size?"No readable evidence yet. An advanced search for missing labels may yield a passage or a cached page. A guessed value in a query is not evidence.":"",
    failed && !pages.size?"No readable page yet. Failed retrieval does not imply that a value is unavailable.":"",
    (matrix || linked) && continuations?"Partial text. Returned next_offset values: "+[...offsets].slice(-4).map(([k,n])=>(ids.get(k)??"source")+"="+n).join(", ")+". If the target passage is missing, use find with a distinctive topic or continue that page. Check the relevant section before inferring its conclusion.":"",
    linked && /\b(?:agreed?|commitments?|conclude[ds]?|recommend(?:ed|ations?)?|proactive steps|adopt(?:ed)?)\b/i.test(prompt)?
      "Locate the passage connecting the exact issue to the decision. Separate an explicit commitment from background risks or plausible suggestions. Retain its named measures.":""
  ].filter(Boolean).join(" ");
  const sources=[...pages.values()].flat();
  const shortEvidence=[...sources,...passages];
  const windows=event && !matrix?eventWindows(event,shortEvidence):undefined;
  const dateSources=event && !matrix && ids.size?groupEventSources(event,pages,ids):undefined;
  const eventHint=windows?[
    dateSources?.matched.length?"Read text mentioning the date: "+dateSources.matched.join(", ")+".":"",
    dateSources?.other.length?"Other dates only: "+dateSources.other.join(", ")+". Check whether these describe a separate event before using their names.":"",
    dateSources?.unclear.length?"Date uncertain in: "+dateSources.unclear.join(", ")+".":"",
    windows.length?"Only count people tied to the same event, date and role. A date on the page alone is insufficient.":"No read passage ties names to the same event date yet. Prefer the original attendee list.",
    calls.filter(c=>c.name==="web_search").length>=2?
      "If a participant is missing, try a different route. Look up who held that exact office at the time, using appointment and succession notices. Omit other attendees and the event title for this lookup. Cross-check the name in the original notice. A later meeting does not establish attendance.":"",
    !windows.length && !calls.some(c=>c.name==="web_search" && c.args?.depth==="advanced")?
      "Basic results have no dated passage. Consider a short advanced search with a distinctive phrase from the notice and the missing role.":""
  ].filter(Boolean).join(" "):"";
  const labels=matrix?requestedColumns(prompt,true):[];
  const signals=labels.length?columnSignals(labels,shortEvidence):undefined;
  const periods=periodSignals(prompt,labels,shortEvidence);
  const periodBlocks=monthlyBlocks(prompt,labels,pages,ids);
  const blockHint=periodBlocks?"Numeric month columns by source: "+periodBlocks.map(b=>b.source+" ("+b.periods.length+" found, "+
    (b.missing.length?"check "+b.missing.slice(0,8).join(", "):"all requested months seen")+")").join("; ")+
    ". These are leads only. Check the section, metric, units and row identity. Use another issue or source for missing months.":"";
  const periodAdvice=periods?"Expected annual rows: "+periods.periods+". "+
    (periods.periodGaps.length?"No parseable numeric row yet for "+periods.periodGaps.slice(0,24).join(", ")+(periods.periodGaps.length>24?" …":"")+". Check the corresponding block. ":"")+
    "This does not verify individual cells. If years are columns, transpose by printed headings, not sequential guesses.":"";
  const pending=signals?.columnGaps??[];
  const fieldAdvice=pending.length?
    "No matching labels in read evidence for columns "+pending.join(", ")+". This is a retrieval cue only. Check synonyms, related fields and units. Prefer a source covering multiple missing values.":"";
  const named=matrix?namedOrganizations(prompt):[];
  const requested=named.length?named.map(normalized):matrix?numberedRows(prompt):[];
  const coverage=matrix?matrixCoverage(prompt,labels,pages,titles,ids,requested):undefined;
  // Query text can show intent, never prove the existence of a fact.
  const intent=(batch:readonly AppliedTool[])=>columnSignals(labels,batch.flatMap(c=>{
    const term=c.name==="web_search"?c.args?.query:c.name==="fetch_url"?c.args?.find:undefined;
    return typeof term==="string"?[term.slice(0,1000)]:[];
  })).columnGaps;
  const unsearched=labels.length?intent(calls):[];
  const recentMiss=labels.length?intent(calls.slice(batchStart)):[];
  const gaps=coverage?.supported || coverage?.conflicts?
    coverage.missingByColumn.flatMap((n,i)=>n?[i+1]:[]):pending;
  const fieldPlan=labels.length?{
    gaps,untargeted:gaps.filter(i=>unsearched.includes(i)),
    latest:labels.flatMap((_,i)=>recentMiss.includes(i+1)?[]:[i+1])
  }:undefined;
  const visible=requested.length?shortEvidence.map(normalized):[];
  const rowGaps=requested.flatMap((k,i)=>visible.some(s=>mentions(s,k))?[]:[i+1]);
  const rowAdvice=requested.length?"Audit "+requested.length+(named.length?" named inputs. ":" numbered inputs. ")+
    (rowGaps.length?"No exact row label in read text for input numbers "+rowGaps.join(", ")+". Check abbreviations and aliases before further searches. ":"")+
    "Keep the input spelling as the row key. A label match alone does not verify all columns.":"";
  const hosts=new Set([...pages.keys()].map(url=>new URL(url).hostname.replace(/^www\./,"")));
  const promptDates=[...new Set((prompt.split(/\n(?:Source homepage|资料网站首页)/i)[0]??"")
    .match(/(?<!\d)(?:1\d{3}|20\d\d|21\d\d)(?!\d)/g)??[])];
  // Diagnostic coverage only. No page text is promoted to a system message.
  const missingDates=linked && !matrix && promptDates.length>=2 && promptDates.length<=8
    ? promptDates.filter(y=>!shortEvidence.some(s=>new RegExp("(?<!\\d)"+y+"(?!\\d)").test(s))) : [];
  const focus=missingDates.length?"No retrieved passage mentions "+missingDates.join(", ")+". Check each missing date separately using an official archive or alternate wording. Do not transfer a claim to another period.":"";
  const workDate=visual && /\b(?:painting|artwork|drawing|photograph|sculpture|illustration)\b|画作|作品|绘画/i.test(prompt) &&
    /\b(?:when|year|date|completed|created)\b|年代|哪年|创作时间|哪一年/i.test(prompt);
  const visualAdvice="Treat the image as a clue. Identify the pictured subject using visible features and a reliable source. "+
    (/\b(?:what|which)\b[^?\n]{0,36}\b(?:model|series|type|name|brand|product|company|category)\b|型号|类别|品牌|名称/i.test(prompt)?
      "Check what the question asks you to name: the base entity, a variant, or a related object. Keep only the requested level of detail. ":"")+
    "If the question asks about a second subject, verify its relationship to the pictured one before answering. "+
    "Test the nearest alternative against the layout, object count and markings. For measurements, distinguish a whole from a part and confirm the exact dimension before doing any conversion."+
    (workDate?" Match the actual work and medium to a catalog record before extracting its creation date. Reject a book cover, stock photo or similar scene with a different composition. Upload and copyright dates are not creation dates.":"");
  const chainAdvice="Check each linked claim separately. Keep the exact entity, relation, date and source passage for each step. "+
    (intersection?"Compare membership under the exact section heading for each requested role. Check dates and distinguish adjacent credits or subgroups. Report only names supported for both roles. ":"")+
    "For responsibility claims check the official role description. An author or interviewee need not own the initiative. For a current officeholder use a current roster or dated appointment. "+
    "Distinguish event dates from publication dates and former roles from current ones. Copy names from each event's own attribution. Never carry a collaborator into another record or expand initials by guessing."+
    (sharedAttribution?" Check the named attribution independently in both original notices.":"");
  const matrixAdvice="Enumerate eligible entities per group. Check exclusions and dates. Keep evidence per field, using cross-row sources or targeted finds. "+
    "Reconcile aliases across sources using the same entity and time. Prefer the requested spelling or a supported full name. Preserve the requested order within each cell. "+
    "Compare series definitions, reporting period and revisions. For derived values retain full precision until the final unit conversion and rounding. Check totals against components. For table-only output use the specified headers, units and null labels without extra commentary. A failed lookup cannot confirm absence. Keep cells atomic and omit internal source IDs unless requested.";
  return {kind:matrix?"matrix":visual?"visual":"chain",pages:pages.size,coverage,fieldPlan,state:{...state,...signals,...periods,periodBlocks,...(windows?{eventWindows:windows.length,dateSources}:{}),missingDates,hosts:hosts.size,...(requested.length?{rowGaps}:{})},
    advice:[clockAdvice,eventHint,recovery,focus,visual?visualAdvice:"",visual?briefVisualAnswer(prompt):"",linked?chainAdvice:"",datedOffice,
      matrix?matrixAdvice:"",rowAdvice,fieldAdvice,blockHint,coverage?.advice,coverage?.supported?undefined:periodAdvice,
      workDate && pages.size>1 && hosts.size===1?"Multiple pages on the same host may reproduce a single caption. Look for independent catalog evidence with a different identifying detail.":""
    ].filter(Boolean).join(" "),
    assess(candidate:string):CandidateAudit {
      if(!matrix && /^(?:unresolved(?:\b|:)|(?:i |we )?(?:cannot|could not|can't|unable to) (?:verify|confirm|identify|determine|establish|find)\b|(?:the )?(?:available )?(?:evidence|sources?) (?:is insufficient|do(?:es)? not (?:identify|confirm|establish))|(?:现有(?:资料|证据)[，,：:]?)?(?:无法|未能)(?:核实|确定|确认|查到))/i.test(candidate.trim()))
        return {gap:"unresolved_claim",reason:datedOffice || "The evidence did not resolve the requested fact. Check a primary record using the missing relation or date."};
      if (!matrix && !pages.size && (!passages.size || visual)) return {gap:"no_readable_page",reason:"No full source page was obtained. Open the most relevant result for the missing facts."};
      const proposed=timed?[...clockValues(candidate)]:[];
      if(proposed.some(t=>!observed.has(t)))return {gap:"time_not_anchored",
        reason:"At least one proposed time is absent from the opened text. Check the original entry and any time-zone conversion."};
      if (matrix) {
        const audit=auditTable(candidate,[...sources,...[...passages].map(s=>s.replace(/\s+/g," "))],/\b(?:all|every|each qualifying|complete list)\b|所有|全部|完整|逐一|comprehensive|without omitting/i.test(prompt),prompt);
        if(!pages.size)return {...audit,coverageUnknown:true,gap:"no_readable_page",
          reason:"Only partial leads are available. Open a relevant original source to check the table. "+(audit.reason??"")};
        if(continuations && !audit.gap && !audit.indexedRows)
          return {...audit,coverageUnknown:true,gap:"partial_source",reason:"The retrieved source is partial. Confirm the requested range and continue the relevant source."};
        return audit;
      }
      if (sharedAttribution && pages.size<2)
        return {gap:"single_attribution_source",reason:"Only one readable source was obtained for a shared attribution across two records."};
      if (linked && currentRole && pages.size<2)
        return {gap:"current_role_unconfirmed",reason:"Only one readable source is available for the linked current-role claims. Verify the officeholder and the requested fact separately."};
      if(missingDates.length && missingDates.some(y=>candidate.includes(y)))
        return {gap:"date_not_anchored",reason:focus};
      const line=candidate.trim().replace(/^["“]([^"”]+)["”]$/,"$1");
      if(intersection && line.length<=500 && /[,，、;；\n]|\s+(?:and|&)\s+/i.test(line)){
        const weakColumns=rosterGaps(prompt,line,sources);
        if(weakColumns.length)return {gap:"role_intersection",weakColumns,reason:"For each candidate verify membership under both requested headings, with the relevant dates. Recheck entries "+weakColumns.join(", ")+". Page-wide name overlap can include adjacent roles. Keep multiple names if each qualifies."};
      }
      const year=line.match(/^\s*(\d{4})[.。]?\s*$/)?.[1];
      if (workDate && year && !sources.some(text=>text.split(/[\n。;；]/).some(segment=>{
        const date=segment.indexOf(year);
        if(date<0)return false;
        return /\b(?:painted|created|completed|executed|dated|date of creation|date of work|year of creation)\b|创作于|创作年代|完成于/i.test(segment.slice(Math.max(0,date-60),date+24));
      })))return {gap:"visual_identity_unverified",reason:"The candidate year lacks a creation-date record for the pictured object. Check a collection entry with matching composition and medium."};
      if(windows && !intersection && line.length<=320 && !line.includes("\n")){
        const names=line.split(/\s*(?:[;；|，、]|,(?!\d))\s*/);
        if(names.length>=2 && names.length<=10 && names.every(n=>/^[\p{L}][\p{L}\p{M}.· '’-]{0,80}$/u.test(n))){
          const weakColumns=names.flatMap((name,i)=>anchoredField(name,windows)?[]:[i+1]);
          if(weakColumns.length)return {gap:"event_fields",weakColumns,
            reason:"No date-local match for participant positions "+weakColumns.join(", ")+". Check the original list for these roles. A later officeholder may differ. This is a clue, not a verdict."};
          return {};
        }
      }
      const fields=line.split(/\s*[;；|]\s*/);
      if(linked && !sharedAttribution && fields.length>1 && fields.length<=12 &&
        fields.every(v=>v.length>0 && v.length<=100 && !v.includes("\n"))){
        const weakColumns=fields.flatMap((v,i)=>anchoredField(v,shortEvidence)?[]:[i+1]);
        if(weakColumns.length)return {gap:"field_not_anchored",weakColumns,
          reason:"Recheck the source passages for answer fields "+weakColumns.join(", ")+". Verify each relation, date, unit and scope independently."};
        return {};
      }
      if (line.length>0 && line.length<=85 && !/[\r\n\`|]/.test(line) && !/^[-*#]/.test(line)) {
        const label=valueKey(line);
        const role=datedRole(prompt);
        if(label && role && /^(?:who\b|哪位)|是谁|由谁/i.test(prompt.trim()) &&
          !shortEvidence.some(source=>source.split(/[。；;\r\n]+|\.\s+/).some(segment=>{
            const normalizedSegment=valueKey(segment);
            return nearby(normalizedSegment,[label],valueKey(role));
          })))return {gap:"role_not_anchored",reason:"No retrieved passage links this person to the requested office. "+datedOffice};
        const matching=label?[...pages.values()].filter(excerpts=>excerpts.some(text=>mentions(valueKey(text),label))).length:0;
        if (label && sharedAttribution && matching===1)
          return {gap:"single_attribution_source",reason:"Only one opened source mentions the proposed name. Verify the attribution in the other record."};
        if (!proposed.length && label && matching===0 && ![...passages].some(p=>mentions(valueKey(p),label)))
          return {gap:"answer_not_anchored",reason:"The short answer could not be matched in a readable source. Verify its spelling, translation or derivation and the exact relationship."};
      }
      return {};
    }
  };
}

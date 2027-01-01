import test from "node:test";
import assert from "node:assert/strict";
import { publicIP, publicURL, type Access } from "../net.ts";
import { SiteSession } from "../session.ts";
import { search } from "../mcp.ts";
import { Retrieval } from "../retrieval.ts";
import { fake, fixture, site } from "./fixtures.ts";
import { randomUUID } from "node:crypto";

test("DeepSeek search separates summaries, cached passages and independent live reads",async()=>{
  const marker=randomUUID(), events:string[]=[];
  const {net}=fixture();
  const access:Access={...net,async send(target,signal,options){
    events.push(target.url.href);
    if (target.url.origin===site) {
      assert.equal(options?.key,undefined);
      return net.send(target,signal,options);
    }
    assert.equal(target.url.origin,"https://api.deepseek.com");
    assert.equal(options?.key,"mock-search");
    assert.equal(options?.cookie,undefined);
    let data;
    if (target.url.pathname==="/v1/tools/search") {
      assert.deepEqual(options?.json,{query:"发布记录",count:4,need_content:true});
      data={results:[
        {title:"发布",snippet:"线索",summary:"摘要",url:site+"/report",content:"原文".repeat(2400)+marker},
        {title:"重复",url:site+"/report#x",content:"wrong"},
        {title:"摘要",url:site+"/stats",summary:"仅供定位",content:""},
        {title:"其他",url:"http://127.0.0.1/",content:"blocked"}]};
    } else {
      assert.equal(target.url.pathname,"/v1/tools/fetch");
      assert.deepEqual(options?.json,{url:site+"/stats"});
      data={title:"详细",content:"公布数据"};
    }
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify(data))};
  }};
  const web=new Retrieval({deepseek:"mock-search",tavily:"unused"},access);
  const query={query:"发布记录",depth:"advanced" as const};
  const r=await web.find(query);
  assert.equal(r.via,"deepseek");
  assert.equal(r.count,2);
  assert.equal((r.results as any[])[0].snippet,"摘要");
  assert.equal((r.results as any[])[0].page_available,true);
  assert.equal((r.results as any[])[1].page_available,undefined);
  assert(!JSON.stringify(r).includes(marker));
  assert.equal((await web.find(query)).cached,true);
  const page=await web.open({url:"S1",find:marker});
  assert.equal(page.via,"deepseek_snapshot");
  assert.equal(page.cached,true);
  assert(String(page.text).includes(marker));
  assert.equal(events.length,1);
  assert.equal((await web.open({url:"S1",mode:"direct"})).title,"原始资料");
  assert.equal((await web.open({url:"S2",mode:"extract"})).text,"公布数据");
  assert.equal(events.length,3);
});

test("a provider balance error never spends credits on another provider",async()=>{
  const {net}=fixture();
  const calls:string[]=[];
  const web=new Retrieval({deepseek:"mock",tavily:"other"},{...net,async send(target){
    calls.push(target.url.hostname);
    return {status:402,headers:{},bytes:Buffer.from("private billing detail")};
  }});
  const result=await web.find({query:"fresh topic"});
  assert.equal(result.error,"provider_balance_insufficient");
  assert(!JSON.stringify(result).includes("private"));
  assert.deepEqual(calls,["api.deepseek.com"]);
});

test("Tavily API raw text can be consulted without sending the question again",async()=>{
  const {net}=fixture();
  let calls=0;
  const web=new Retrieval(fake,{...net,async send(target,signal,options) {
    calls++;
    assert.equal(target.url.href,"https://api.tavily.com/search");
    assert.equal((options?.json as any).include_raw_content,"markdown");
    const results=[{title:"test",url:site+"/entry",content:"snippet",raw_content:"publisher passage"}];
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results}))};
  }});
  const response=await web.find({query:"example",depth:"advanced"});
  assert(!JSON.stringify(response).includes("publisher passage"));
  assert.equal((await web.open({url:"S1"})).text,"publisher passage");
  assert.equal(calls,1);
});

test("advanced search returns up to two distinct relevant excerpts from cached pages only",async()=>{
  const {net}=fixture();
  const query="site:docs.example.test coastal survey 2020";
  const menu="+ Coastal Survey + About + Membership + 2020 + Search + Services";
  const first="The 2020 coastal survey was published by Moss and Silva.";
  const table="| Survey | Year | Coast |\n| --- | --- | --- |\n| Coastal survey | 2020 | West |";
  const results=[
    {url:site+"/menu",content:query,raw_content:menu},
    {url:site+"/lead",content:"2020 coastal survey lead, no page."},
    {url:site+"/one",content:menu,raw_content:"Older results. ".repeat(80)+"\n\n"+menu+"\n"+first},
    {url:site+"/copy",content:menu,raw_content:first},
    {url:site+"/table",content:"Survey index",raw_content:table},
    {url:site+"/more",content:"Other survey",raw_content:"Coastal survey: new records. ".repeat(40)}
  ];
  let calls=0;
  const web=new Retrieval(fake,{...net,async send(){
    calls++;
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results}))};
  }});
  const response=await web.find({query,depth:"advanced",limit:8});
  const selected=(response.results as any[]).filter(hit=>hit.passage);
  assert.deepEqual(selected.map(r=>r.url),[site+"/one",site+"/table"]);
  assert.equal(selected[0].snippet,menu);
  assert(selected[0].passage.includes(first));
  assert(!selected[0].passage.includes("Membership"));
  assert.equal(selected[1].passage,table);
  for(const {source,url,page_available,passage} of selected){
    assert.equal(page_available,true);
    const page=await web.open({url:source});
    assert.equal(page.url,url);
    assert.equal(page.via,"tavily_snapshot");
    assert(passage.length<=300 && String(page.text).includes(passage));
  }
  assert.equal(calls,1);
  const basic=await web.find({query,limit:8});
  assert.equal(basic.count,results.length);
  assert(!(basic.results as any[]).some(hit=>hit.passage));
  assert.equal(calls,2);
});

test("long multilingual snapshot windows are Unicode-safe and fit the web result budget",async()=>{
  const {net}=fixture();
  const raw_content="2021年度统计报告 值"+"🌲".repeat(350);
  const results=Array.from({length:8},(_,i)=>({
    url:site+"/item"+i,content:"目录".repeat(90),raw_content:i+" "+raw_content
  }));
  const web=new Retrieval(fake,{...net,async send(){
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results}))};
  }});
  const response=await web.find({query:"2021 统计报告",depth:"advanced",limit:8});
  assert(Buffer.byteLength(JSON.stringify(response))<7000);
  const selected=(response.results as any[]).filter(hit=>hit.passage);
  assert(selected.length>0 && selected.length<=2);
  for(const {passage} of selected){
    assert(passage.length<=300);
    assert.doesNotMatch(passage,/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    assert.match(passage,/2021年度统计报告/);
  }
});

test("snapshot excerpts exclude blocked, session, challenge and snippet-only material",async()=>{
  const {net}=fixture();
  const session=new SiteSession(JSON.stringify({"https://account.example.test":"id=fixture"}));
  const query="公开年报";
  const results=[site+"/restricted","https://account.example.test/a","http://127.0.0.1/a",site+"/challenge"].map(url=>({
    url, title:url.endsWith("challenge")?"Access denied":"Report",raw_content:query+" private material"
  }));
  const web=new Retrieval({...fake,session},{...net,async send(target,signal,options){
    if(target.url.origin===site)return net.send(target,signal,options);
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results:[...results,
      {url:site+"/copy",content:"公开年报已有摘要",raw_content:"公开年报已有摘要"},
      {url:site+"/zh",content:"目录",raw_content:"本次公开年报详细列出了分区数据以及各项统计口径。"}
    ]}))};
  }});
  assert.equal((await web.open({url:site+"/restricted"})).error,"access_denied");
  const hits=await web.find({query,depth:"advanced",limit:8});
  assert.doesNotMatch(JSON.stringify(hits),/private material|127\.0\.0\.1/);
  assert.deepEqual((hits.results as any[]).filter(r=>r.passage).map(r=>r.url),[site+"/zh"]);
});

test("generic metadata extracts published fields from sparse HTML and ignores unrelated scripts",async()=>{
  const {net}=fixture();
  const title=randomUUID(), author=randomUUID(), description=randomUUID();
  const data={"@graph":[{"@type":"VideoObject",name:title,author:{name:author},uploadDate:"2025-03-11",other:"private"}]};
  const html='<meta property="og:description" content="'+description+'"><script type="application/ld+json">!invalid</script>'+
    '<script type="application/ld+json">'+JSON.stringify(data)+'</script><script>private</script>'+
    '<body><form><input type="hidden" value="private"></form></body>';
  const web=new Retrieval({},{...net,async send(){return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from(html)};}});
  const page=await web.open({url:site,mode:"metadata"});
  assert.equal(page.via,"metadata");
  for (const field of [title,author,description,"2025-03-11"]) assert(String(page.text).includes(field));
  assert(!JSON.stringify(page).includes("private"));
});

test("a publication inside a form with several articles retains the last item",async()=>{
  const {net}=fixture();
  const key=randomUUID();
  const html='<form><article>first</article><article>'+key+'</article><input type="hidden" value="private"></form>';
  const web=new Retrieval({},{...net,async send(){return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from(html)};}});
  const page=await web.open({url:site,find:key});
  assert(page.ok && String(page.text).includes(key) && !String(page.text).includes("private"));
});

function setup() {
  const { net, requests } = fixture();
  return { web: new Retrieval(fake, net), requests };
}

test("canonical public URL and address rules", () => {
  for (const u of ["http://localhost/", "file:///demo", "http://127.1", "https://user:p@example.org/",
    "http://[::ffff:127.0.0.1]/", "http://[::1]/", "http://169.254.169.254", "http://0x7f000001",
    "https://example.org:8443", "https://example.org/?access_token=private", "http://local/"]) {
    assert.throws(() => publicURL(u), /blocked_url/);
  }
  for (const address of ["192.168.2.1", "10.10.1.1", "100.64.0.2", "fe80::1", "::", "2001:db8::1"]) {
    assert.equal(publicIP(address), false);
  }
  assert.equal(publicIP("2606:4700:4700::1111"), true);
  assert.equal(publicURL("/a#b", site).href, site + "/a");
});

test("unconfigured APIs neither execute nor make network requests", async () => {
  const { net, requests } = fixture();
  const web = new Retrieval({}, net);
  assert.equal(web.searchEnabled, false);
  assert.equal(web.firecrawlEnabled, false);
  assert.equal((await web.find({ query: "sample" })).error, "search_unavailable");
  assert.equal((await web.open({ url: site, mode: "firecrawl" })).error, "firecrawl_unavailable");
  assert.deepEqual(requests, []);
});

test("concurrent duplicate queries share one lookup and return distinct safe sources", async () => {
  const { web, requests } = setup();
  const [a, b] = await Promise.all(["public  data", "public data"].map(query => web.find({ query })));
  assert.equal(a.count, 2);
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
  assert.deepEqual(a.results, b.results);
  assert.equal(requests.length, 1);
  assert.ok(!JSON.stringify(a).includes("127.0.0.1"));
});

test("distinct search inputs and explicitly empty results", async () => {
  const { web, requests } = setup();
  assert.equal((await web.find({ query: "empty" })).count, 0);
  await web.find({ query: "empty", depth: "advanced" });
  await web.find({ query: "empty", limit: 3 });
  assert.equal(requests.length, 3);
});

test("failures are bounded, cached and sanitized", async () => {
  const { web, requests } = setup();
  for (const [query, error] of [["quota", "rate_limited"], ["malformed", "bad_provider_response"], ["timeout", "timeout"]]) {
    const a = await web.find({ query });
    assert.equal(a.error, error);
    assert.equal((await web.find({ query })).cached, true);
    assert.doesNotMatch(JSON.stringify(a), /PRIVATE|test-tavily/);
  }
  assert.equal(requests.length, 3);
});

test("direct extraction preserves final URL, title, relative links and source IDs", async () => {
  const { web, requests } = setup();
  const page = await web.open({ url: site + "/start" });
  assert.equal(page.url, site + "/report");
  assert.equal(page.title, "原始资料");
  assert.match(String(page.text), /表格合计 42 条/);
  assert.doesNotMatch(String(page.text), /ignore menu|hidden/);
  assert.deepEqual(page.links, [{ text: "动态统计", url: site + "/stats" }]);
  const reread = await web.open({ url: site + "/report" });
  assert.equal(reread.source, page.source);
  assert.equal(reread.cached, true);
  assert.deepEqual(requests, [site + "/start", site + "/report"]);
});

test("literal lookup jumps to evidence far beyond the first page without new requests", async () => {
  const { web, requests } = setup();
  const url = site + "/appendix";
  const section = await web.open({ url, find: "附表九" });
  assert.ok(Number(section.offset) > 15000);
  assert.match(String(section.text), /附表九 2025 年 63 项/);
  assert.ok(String(section.text).length <= 680);
  assert.equal((await web.open({ url, find: "no-such-term" })).error, "no_match");
  assert.equal((await web.open({ url })).cached, true);
  assert.deepEqual(requests, [url]);
});

test("revalidate redirect hops and bound loops", async () => {
  const { web, requests } = setup();
  for (const [path, error] of [["private", "blocked_url"], ["dns", "blocked_address"], ["loop", "redirect_loop"]]) {
    assert.equal((await web.open({ url: site + "/" + path })).error, error);
  }
  assert.equal(requests.length, 3);
});

test("do not silently switch providers to evade denials or unsupported media", async () => {
  const { web, requests } = setup();
  for (const [path, error] of [["challenge", "access_denied"], ["restricted", "access_denied"], ["pdf", "unsupported_media"]]) {
    assert.equal((await web.open({ url: site + "/" + path })).error, error);
  }
  assert.equal(requests.length, 3);
});

test("UTF-8 bounded pagination reassembles the exact text without refetches", async () => {
  const { web, requests } = setup();
  const url = site + "/long";
  const first = await web.open({ url, offset: 10 });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  let full = "", offset: number | null = 0;
  while (offset !== null) {
    const page = await web.open({ url, offset });
    assert.equal(page.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 7000);
    assert.equal(page.cached, true);
    assert.doesNotMatch(String(page.text), /[\uD800-\uDBFF]$/);
    full += page.text;
    offset = page.next_offset as number | null;
  }
  assert.equal(full, "数据行123🌲".repeat(1800));
  assert.equal(requests.length, 1);
});

test("Firecrawl is explicit and returns evidence with provenance", async () => {
  const { web, requests } = setup();
  const result = await web.open({ url: site + "/report", mode: "firecrawl" });
  assert.equal(result.via, "firecrawl");
  assert.match(String(result.text), /42/);
  assert.deepEqual(requests, ["https://api.firecrawl.dev/v2/scrape"]);
});

test("source and call budgets bound repeated work", async () => {
  const { web, requests } = setup();
  for (let i = 0; i < 12; i++) await web.find({ query: "source" + i });
  assert.equal((await web.find({ query: "overflow" })).error, "retrieval_budget");
  for (let i = 0; i < 23; i++) await web.find({ query: "source1" });
  assert.equal((await web.find({ query: "source1" })).error, "call_budget");
  assert.equal(requests.length, 12);
});

test("runner supports 10 leads, more than 12 distinct lookups and cached source IDs", async () => {
  const {net,requests}=fixture();
  const web=new Retrieval({...fake,calls:40},net);
  for (let i=0;i<15;i++) {
    const query=search.parse({query:"evidence"+i,limit:10,depth:"advanced"});
    assert.equal((await web.find(query)).ok,true);
  }
  assert.equal(requests.length,15);
  assert.equal((await web.open({url:"s1"})).title,"原始资料");
  assert.equal((await web.open({url:"S1",find:"合计"})).cached,true);
  assert.equal((await web.open({url:"S404"})).error,"unknown_source");
  assert.equal(requests.length,17);
});

test("provider extraction reuses full text and literal case-insensitive matches", async () => {
  const {net,requests}=fixture();
  let count=0;
  const web=new Retrieval({extract:async(url)=>{
    count++;
    return {results:[{url,raw_content:"abc ".repeat(1400)+"Price [X]. $25 for 2026"}]};
  }},net);
  const url=site+"/many";
  assert.equal(web.extractEnabled,true);
  assert.equal((await web.open({url,mode:"extract",max_chars:50})).next_offset,50);
  const hit=await web.open({url,mode:"extract",find:"price [x]. $25"});
  assert.equal(hit.cached,true);
  assert.match(String(hit.text),/Price \[X\]/);
  assert.equal((await web.open({url,mode:"extract",find:".*"})).error,"no_match");
  assert.equal(count,1);
  const protectedURL=site+"/restricted";
  assert.equal((await web.open({url:protectedURL})).error,"access_denied");
  assert.equal((await web.open({url:protectedURL,mode:"extract"})).error,"access_denied");
  assert.deepEqual(requests,[protectedURL]);
  assert.equal(count,1);
});

test("API extraction submits only the chosen URL and checks the returned address",async()=>{
  const {net}=fixture();
  const web=new Retrieval(fake,{...net,async send({url},signal,options){
    assert.equal(url.href,"https://api.tavily.com/extract");
    assert.equal(options?.key,fake.tavily);
    assert.equal(options?.cookie,undefined);
    assert.deepEqual(options?.json,{urls:[site+"/one"],timeout:12,format:"markdown"});
    const bytes=Buffer.from(JSON.stringify({results:[{url:"http://127.0.0.1/",raw_content:"invalid"}]}));
    return {status:200,bytes,headers:{}};
  }});
  assert.equal((await web.open({url:site+"/one",mode:"extract"})).error,"blocked_url");
});

test("optional HTTPS cookie stays at its origin and is excluded from providers, redirects and results",async()=>{
  const secret="test-value-only";
  const raw=JSON.stringify({[site]:"sid="+secret+"; pref=zh"});
  const session=new SiteSession(raw);
  for (const bad of ["null","{}","not json",JSON.stringify({"http://example.org":"id=s"}),
    JSON.stringify({"https://127.0.0.1":"id=s"}),JSON.stringify({[site]:"id=x\r\nFoo: z"}),
    JSON.stringify({[site+"/path"]:"id=x"})]) assert.throws(()=>new SiteSession(bad),/invalid_cookie_file/);
  const {net}=fixture();
  const seen:string[]=[];
  const isolated:Access={...net,async send({url},signal,options) {
    const cookie=options?.cookie;
    seen.push(url.href);
    if (url.origin===site) assert.equal(cookie,"sid="+secret+"; pref=zh");
    else assert.equal(cookie,undefined);
    if(url.pathname==="/start")return {status:302,headers:{location:"https://off.example.test/target"},bytes:Buffer.alloc(0)};
    return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from(
      "<main>"+(url.pathname==="/echo"?secret:cookie?"configured":"empty")+"</main>")};
  }};
  const web=new Retrieval({...fake,session},isolated);
  try {
    assert.equal((await web.open({url:site+"/start"})).text,"empty");
    assert.equal((await web.open({url:site+"/direct"})).text,"configured");
    assert.equal((await web.open({url:site+"/browser",selector:"main"})).text,"configured");
    assert.equal((await web.open({url:site+"/echo"})).error,"sensitive_response");
    const before=seen.length;
    for (const mode of ["firecrawl","extract"] as const)
      assert.equal((await web.open({url:site+"/private",mode})).error,"session_origin_private");
    assert.equal(seen.length,before);
    assert.equal((await new Retrieval({},net).open({url:site+"/check"})).text,"empty session");
  } finally { await web.close(); }
});

test("actual headless browser uses checked requests, temporary cookies and a fresh next task", async () => {
  const { web, requests } = setup();
  const next = setup().web;
  try {
    const rendered = await web.open({ url: site + "/stats" });
    assert.equal(rendered.via, "browser");
    assert.equal(rendered.text, "动态统计 42 条");
    assert.doesNotMatch(JSON.stringify(rendered), /fixture_session|local-only/);
    assert.deepEqual(requests, [site + "/stats", site + "/rows"]);
    const p = { url: site + "/check", mode: "browser" as const };
    assert.equal((await web.open(p)).text, "session present");
    assert.equal((await next.open(p)).text, "empty session");
    const selected = await web.open({ url: site + "/stats", mode: "browser", selector: "#rows" });
    assert.equal(selected.text, "动态统计 42 条");
    assert.equal((await web.open({ url: site + "/trap", mode: "browser" })).text, "public");
    assert.ok(requests.every(r => r.startsWith(site) && !r.endsWith("/post")));
  } finally {
    await Promise.all([web.close(), next.close()]);
  }
});

test("rendered table retains row, column and empty-cell boundaries",async()=>{
  const {web}=setup();
  try{
    const result=await web.open({url:site+"/grid",mode:"browser",selector:"main"});
    assert.equal(typeof result.text,"string");
    assert.match(String(result.text),/Port\t2018\t2019\nNorth\t\t14\nEast\t4\t11/);
  }finally{await web.close();}
});

test("a stalled page returns a real timeout even if a transport ignores cancellation",async()=>{
  const {net}=fixture();
  const hung:Access={...net,send:async()=>new Promise(()=>{})};
  const keepAlive=setTimeout(()=>{},4000);
  const web=new Retrieval({toolDeadline:Date.now()+850},hung);
  try{
    const page=await web.open({url:site+"/stall"});
    assert.equal(page.error,"timeout");
    assert.equal((await web.open({url:site+"/stall"})).cached,true);
    assert.equal((await web.open({url:site+"/other"})).error,"tool_deadline");
  }finally{clearTimeout(keepAlive);await web.close();}
});
test("expired budgets skip outbound calls to preserve answer time",async()=>{
  const {net,requests}=fixture();
  const web=new Retrieval({...fake,toolDeadline:Date.now()-1},net);
  assert.equal((await web.find({query:"new evidence"})).error,"tool_deadline");
  assert.equal((await web.open({url:site+"/stats",mode:"browser"})).error,"tool_deadline");
  assert.deepEqual(requests,[]);
});

test("a targeted lookup reads a later section of a large public report without returning the whole file",async()=>{
  const {net}=fixture();
  const bytes=Buffer.from("<html><body><script>secretDraft</script><div hidden>secretDraft</div>"+
    "<p>report paragraph</p>".repeat(95000)+"<p>Registry total 412 units</p></body></html>");
  const web=new Retrieval({},{...net,async send(_t,_s,options){
    if(bytes.length>(options?.maxBytes??2000000))throw new Error("oversize");
    return {status:200,headers:{"content-type":"text/html"},bytes};
  }});
  try{
    const hit=await web.open({url:site,find:"Registry total",mode:"crawl4ai"});
    assert.equal(hit.ok,true);
    assert.match(String(hit.text),/Registry total 412 units/);
    assert(String(hit.text).length<=680);
    assert.equal((await web.open({url:site,find:"secretDraft",mode:"crawl4ai"})).error,"no_match");
  }finally{await web.close();}
});
test("simple public HTML tables preserve fields, rows and ordered headers",async()=>{
  const {net}=fixture();
  const web=new Retrieval({},{...net,async send(){return {status:200,headers:{"content-type":"text/html"},
    bytes:Buffer.from("<table><tr><th>Region</th><th>Units</th></tr><tr><td>East</td><td>52</td></tr></table>")};}});
  try{
    const got=await web.open({url:site,mode:"direct"});
    assert.match(String(got.text),/\| Region \| Units \|\n\| --- \| --- \|\n\| East \| 52 \|/);
  }finally{await web.close();}
});

test("linked table cells keep their text, image labels, caption and checked links",async()=>{
  const {net}=fixture();
  const html='<table><caption>Summer schedule</caption><tr><th>Line</th><th>Stops</th></tr>'+
    '<tr><td><a href="/red"><img src="/badge.png" alt="Red | 2"></a></td><td>27</td></tr>'+
    '<tr><td><a href="/blue">Blue</a></td><td><a href="http://127.0.0.1">14</a></td></tr></table>';
  const web=new Retrieval({},{...net,async send(){return {status:200,headers:{"content-type":"text/html"},
    bytes:Buffer.from(html)};}});
  const page=await web.open({url:site});
  assert.equal(page.text,"Summer schedule\n| Line | Stops |\n| --- | --- |\n| Red \\| 2 | 27 |\n| Blue | 14 |");
  assert.deepEqual(page.links,[
    {text:"[image] Red | 2",url:site+"/badge.png"},
    {text:"Red | 2",url:site+"/red"},
    {text:"Blue",url:site+"/blue"}
  ]);
});

test("empty public conversion uses only the exact published snapshot and honors denials",async()=>{
  const {net}=fixture(), raw="Survey summary.\n\nWest Coast Rain: 48 mm in May. Reported measurements.";
  const urls=["survey","other","refused"].map(p=>site+"/"+p);
  const access:Access={...net,async send(target){
    const isSearch=target.url.hostname==="api.tavily.com";
    return {status:target.url.pathname==="/refused"?403:200,
      headers:{"content-type":isSearch?"application/json":"text/html"},
      bytes:Buffer.from(isSearch?JSON.stringify({results:[urls[0],urls[2]].map(url=>({url,title:"Survey",raw_content:raw,content:"survey"}))}):
        "<html><body><main></main></body></html>")};
  }};
  const web=new Retrieval({...fake,python:process.env.HB_MEDIA_PYTHON??"python"},access);
  try{
    await web.find({query:"Coast survey",depth:"advanced"});
    const fallback=await web.open({url:urls[0],mode:"crawl4ai",find:"Rain"});
    assert.equal(fallback.text,raw);
    assert.equal(fallback.via,"tavily_snapshot");
    assert.equal(fallback.cached,true);
    assert.equal(fallback.fallback_reason,"no_content");
    assert.equal((await web.open({url:urls[0],mode:"crawl4ai",find:"absent"})).error,"no_match");
    assert.equal((await web.open({url:urls[1],mode:"crawl4ai"})).error,"no_content");
    assert.equal((await web.open({url:urls[2],mode:"crawl4ai"})).error,"access_denied");
    assert.equal((await web.open({url:urls[2]})).error,"access_denied");
  }finally{await web.close();}
});

test("a field with its value outranks a repeated heading when the title identifies the subject",async()=>{
  const {net}=fixture();
  const title="Cedar Ridge Observatory";
  const value="| Day | Window |\n| --- | --- |\n| Tuesday | 08:30–16:00 |";
  const results=[{url:site+"/cedar",title,content:"Welcome",raw_content:title+" Information and general directory\n\n"+value},
    {url:site+"/else",title:"Elsewhere",content:"Visitor information",raw_content:value}];
  const web=new Retrieval(fake,{...net,async send(){
    return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results}))};
  }});
  try{
    const hits=(await web.find({query:title+" Tuesday",depth:"advanced"})).results as any[];
    assert.equal(hits[0].passage,value);
    assert.equal(hits[1].passage,undefined);
    assert(String((await web.open({url:hits[0].source})).text).includes(value));
  }finally{await web.close();}
});

test("oversize snapshot reads include literal later matches without breaking pagination",async()=>{
  const {net}=fixture();
  const start="Archive introduction 🚲 ".repeat(425).trimEnd();
  const fact="Coastal terminal opening and membership fee for 2013 was 37 dollars.";
  const text=start+"\n\n"+fact+"\n\n"+"Older text. ".repeat(580);
  const results=[{url:site+"/annual",title:"Archive",content:"Index",raw_content:text}];
  let sent=0;
  const web=new Retrieval(fake,{...net,async send(){
    sent++;return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results}))};
  }});
  try{
    await web.find({query:"coastal terminal membership fee opening 2013",depth:"advanced"});
    const first=await web.open({url:"S1",max_chars:22000});
    const matches=first.matches as {offset:number;text:string}[];
    assert(matches?.length && matches.length<=2);
    assert(matches.some(m=>m.text.includes(fact)));
    assert(Buffer.byteLength(JSON.stringify(first))<6900);
    for(const m of matches){
      assert(m.offset>=Number(first.next_offset));
      assert.equal(m.text,text.slice(m.offset,m.offset+m.text.length));
      assert.doesNotMatch(m.text,/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
    const next=await web.open({url:"S1",offset:Number(first.next_offset),max_chars:25000});
    assert.equal(next.matches,undefined);
    assert(text.startsWith(String(first.text)+next.text));
    const target=await web.open({url:"S1",find:"membership fee",max_chars:8000});
    assert.equal(target.matches,undefined);
    assert(String(target.text).includes(fact));
    assert.equal((await web.open({url:"S1",max_chars:512})).matches,undefined);
    assert.equal(sent,1);
  }finally{await web.close();}
});

test("long cached pages do not attach unrelated, script-like, or navigation-only matches",async()=>{
  const {net}=fixture();
  const raw_content="Page intro. ".repeat(621)+"\n\n[Harvest calendar](https://public.example.test/2025)\n\n"+"Trees. ".repeat(100);
  const web=new Retrieval(fake,{...net,async send(){return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({
    results:[{url:site+"/annual",title:"Archive",content:"Index",raw_content}]}))};}});
  try{
    await web.find({query:"harvest calendar",depth:"advanced"});
    assert.equal((await web.open({url:"S1",max_chars:22000})).matches,undefined);
  }finally{await web.close();}
});

test("evaluation labels are excluded before a search snapshot or a direct/redirect read can reach the model",async()=>{
  const {net}=fixture();
  const urls=[site+"/datasets/task-set/v4/holdout_gold/item432.csv",
    site+"/benchmarks/v2/answer-keys/data.jsonl",site+"/datasets/archive/ground_truth%2Fgroup.json",
    site+"/datasets/market/gold-price-statistics.csv",site+"/public/history/summary"];
  const sent:string[]=[];
  const web=new Retrieval(fake,{...net,async send(target){
    sent.push(target.url.href);
    if(target.url.hostname==="api.tavily.com")
      return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({results:urls.map((url,i)=>({
        url,title:i<3?"evaluation solution":"historical statistics",content:i<3?"INVALID_SAMPLE":"opening data",
        raw_content:i<3?"INVALID_SAMPLE":"public historical statistics"}))}))};
    return {status:302,headers:{location:urls[0]},bytes:Buffer.alloc(0)};
  }});
  try{
    const found=await web.find({query:"historical statistics for 2001",depth:"advanced",limit:8});
    assert.equal(found.count,2);
    assert(!JSON.stringify(found).includes("INVALID_SAMPLE"));
    for(const url of urls.slice(0,3)){
      assert.equal((await web.open({url})).error,"evaluation_reference");
      assert.equal((await web.open({url,mode:"extract"})).error,"evaluation_reference");
    }
    assert.equal((await web.open({url:site+"/redirect",mode:"direct"})).error,"evaluation_reference");
    assert.equal(sent.length,2);
    assert.equal((await web.open({url:urls[3]})).via,"tavily_snapshot");
  }finally{await web.close();}
});

test("direct reads preserve section boundaries between different named rosters",async()=>{
  const {net}=fixture();
  const html="<main><h2>Board</h2><p>Kai Wells</p><h3>Guests</h3><ul><li>Alma Fox</li><li>July Pine</li></ul><h4>Credits</h4>Jon Roy</main>";
  const web=new Retrieval({},{...net,async send(){return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from(html)};}});
  try{
    const doc=await web.open({url:site});
    assert.equal(doc.text,"Board\nKai Wells\nGuests\nAlma Fox\nJuly Pine\nCredits\nJon Roy");
  }finally{await web.close();}
});

test("missing article templates do not count as readable documents",async()=>{
  const {web}=setup();
  const missing=await web.open({url:site+"/empty-post"});
  assert.equal(missing.error,"missing_article");
  assert.equal(missing.ok,false);
  assert.equal((await web.open({url:site+"/article-help"})).ok,true);
});

test("a medium report keeps the searchable tail after a cached first read and preserves page limits",async()=>{
  const {net}=fixture();
  const bytes=Buffer.from("<html><body><script>unpublishedSchedule</script><article><p>"+
    "plain introduction ".repeat(8500)+"</p><p>Orchard count 531 boxes</p><p>"+"tail ".repeat(400)+"</p></article></body></html>");
  let downloads=0;
  const web=new Retrieval({},{...net,async send(){
    downloads++;
    return {status:200,headers:{"content-type":"text/html"},bytes};
  }});
  try{
    const a=await web.open({url:site,mode:"direct",max_chars:4000});
    assert.equal(a.ok,true);
    assert(String(a.text).length<=4000);
    const b=await web.open({url:site,mode:"direct",find:"Orchard count"});
    assert.equal(b.ok,true);
    assert(Number(b.offset)>120000);
    assert.match(String(b.text),/Orchard count 531 boxes/);
    assert(String(b.text).length<=680);
    const c=await web.open({url:site,mode:"direct",offset:Number(b.next_offset)});
    assert.equal(c.ok,true);
    assert.equal(c.offset,b.next_offset);
    assert.equal((await web.open({url:site,mode:"direct",find:"unpublishedSchedule"})).error,"no_match");
    assert.equal(downloads,1);
  }finally{await web.close();}
});

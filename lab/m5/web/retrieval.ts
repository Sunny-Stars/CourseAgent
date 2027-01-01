import { Parser } from "htmlparser2";
import { loadBuffer } from "cheerio";
import { BrowserSession } from "./browser.ts";
import { checkStatus, evaluationArtifact, fail, getPage, internet, publicURL, WebError, type Access } from "./net.ts";
import type { Page, Query, Result, WebTools } from "./mcp.ts";
import { crawlText, decodeMedia, type cliSearch, type cliExtract } from "./providers.ts";
import { SiteSession } from "./session.ts";
import { publishedFields } from "./metadata.ts";

type Credentials = { deepseek?: string; tavily?: string; firecrawl?: string; cli?: typeof cliSearch; python?: string;
  extract?: typeof cliExtract; calls?: number; session?: SiteSession; toolDeadline?: number };
type Link = { text: string; url: string };
type Document = { title: string; text: string; url: string; via: string; links: Link[]; preview?: string; lookup?: string };
type Hit = {source:string; title:string; url:string; snippet:string; page_available?:boolean; passage?:string};
type Entry = { promise: Promise<Document | Result>; uses: number };
const clean = (s: string) => s.replace(/\s+/gu, " ").trim();
const fits = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj)) < 6800;
const readKey = (url: string, page: Page) => JSON.stringify(["read", url, page.mode ?? "auto", page.selector]);
const challenge = (title: string, body: string) =>
  /captcha|verify (?:that )?you are human|access denied|安全验证|人机验证|访问被拒绝/i.test(title + " " + body.slice(0, 120));

function candidate(value: unknown, base?: string) {
  if (typeof value !== "string" || !value) return;
  try { return publicURL(value, base).href; } catch { return; }
}

function text(value: unknown, limit: number) {
  return typeof value === "string" ? clean(value).slice(0, limit) : "";
}

// Preserve row boundaries and paragraphs in the same text used by fetch_url.
function snapshotText(raw:string) {
  return raw.replace(/\r\n?/g,"\n").replace(/[^\S\n]+/gu," ").replace(/ ?\n ?/g,"\n")
    .replace(/\n{3,}/g,"\n\n").trim().slice(0,120001);
}

function keywords(value:string) {
  const words=new Set<string>();
  const separated=value.toLowerCase().replace(/(\p{Script=Han}+)/gu," $1 ");
  for(const word of separated.match(/[\p{L}\p{N}]{2,}/gu)??[]) {
    if(/^\p{Script=Han}/u.test(word)){
      for(let i=1;i<word.length;i++)words.add(word.slice(i-1,i+1));
    }else if(!/^(the|and|for|who|which|what|with|from|of|in|to|on|is|was)$/.test(word))words.add(word);
  }
  return words;
}

// A menu adjacent to a paragraph must not suppress that paragraph or be
// stitched together with it. Preserve each run of table rows verbatim.
function* sections(body:string) {
  let start=0;
  for(const line of body.matchAll(/^.*$/gm)){
    const value=line[0];
    if(value && !/^(?:[-+*]\s*)?\[[^\]]+\]\([^)]*\)$/.test(value) &&
       (value.match(/(?:^|\s)[+*›»]\s/g)??[]).length<3)continue;
    if(line.index>start)yield body.slice(start,line.index);
    start=line.index+value.length+1;
  }
  if(start<body.length)yield body.slice(start);
}

// Rank contiguous windows of actual provider page text, never titles or snippets.
// Keep the result order and source IDs. A search may still return only leads.
function attachPassages(query:string, hits:Hit[], snapshots:Map<string,Document>) {
  const terms=keywords(query.replace(/\bsite:\S+/gi,""));
  if(!terms.size)return;
  const ranked:{hit:Hit; passage:string; score:number}[]=[];
  for(const hit of hits) {
    const page=hit.page_available && snapshots.get(hit.url);
    if(!page)continue;
    let best="", score=0;
    const snippet=clean(hit.snippet).toLowerCase();
    const titleTerms=new Set([...keywords(hit.title)].filter(t=>terms.has(t)));
    for(const block of sections(page.text.slice(0,120000))){
      for(let pos=0;pos<block.length;pos+=220){
        const passage=block.slice(pos,pos+300).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,"").trim();
        if(!passage || snippet.includes(clean(passage).toLowerCase()) || challenge("",passage) ||
           passage.replace(/^#+\s*/,"")===hit.title)continue;
        const visible=passage.replace(/\]\([^\n)]*\)/g,"]");
        if((visible.match(/\]\s*(?:\n|$)/g)??[]).length>=3 || /^\s*\[[^\]]+\]\s*$/.test(visible))continue;
        const words=keywords(visible);
        let matched=0, fields=0;
        for(const word of words)if(terms.has(word)){
          matched++;
          if(!titleTerms.has(word))fields++;
        }
        // A data row need not repeat the subject already named in the title.
        // Use that signal only to rank literal body text, never synthesize a row.
        const structured=titleTerms.size>=2 && fields>0 && visible.split("\n").some(line=>{
          if(!/(?:\|[^|]+\||[:：]\s*\S)/.test(line) || !/\d/.test(line))return false;
          return [...keywords(line)].some(w=>terms.has(w) && !titleTerms.has(w));
        });
        if(!structured && matched<Math.min(terms.size,2))continue;
        const value=(structured?Math.max(matched,titleTerms.size+fields)+.35:matched)+Math.min(words.size,30)/100;
        if(value>score){best=passage;score=value;}
      }
    }
    if(best)ranked.push({hit,passage:best,score});
  }
  const seen=new Set<string>();
  for(const {hit,passage} of ranked.sort((a,b)=>b.score-a.score)){
    const key=clean(passage).toLowerCase();
    if(seen.has(key))continue;
    hit.passage=passage;
    if(!fits(hits)){delete hit.passage;continue;}
    seen.add(key);
    if(seen.size===2)break;
  }
}

// For large HTML use the event parser instead of a multi-million-node DOM.
// Bound both inbound bytes and retained plain text. Never expose script/style data.
const reportLimit=2_000_000;
// A normal download can contain a long report too. Keep the local index
// continuous across the large-file threshold, also on a cached second read.
// Search snapshots and provider responses retain their smaller bounds.
const documentLimit=(via:string)=>via==="large_text" || via==="direct"?reportLimit:120000;
function reportText(bytes:Buffer,signal:AbortSignal){
  let ignored=0,depth=0,body="";
  const parser=new Parser({
    onopentag(name,attrs){
      depth++;
      if(!ignored && (/^(head|script|style|template|svg|noscript|nav|footer)$/.test(name) ||
          Object.hasOwn(attrs,"hidden") || attrs["aria-hidden"]==="true"))ignored=depth;
    },
    onclosetag(name){
      if(ignored===depth)ignored=0;
      if(!ignored && /^(p|br|div|tr|td|th|li|section|h[1-6])$/.test(name))body+=" ";
      depth--;
    },
    ontext(text){if(!ignored)body+=text;}
  });
  const text=bytes.toString("utf8");
  for(let i=0;i<text.length && body.length<=reportLimit;i+=32768){
    signal.throwIfAborted();
    parser.write(text.slice(i,i+32768));
  }
  parser.end();
  return body;
}
// A short HTTP 200 page may be only a navigation template. Match standalone
// status messages, not quoted error text inside documentation.
function missingArticle(body:string) {
  return body.length<=2000 && /(?:^|\s)(?:(?:没有找到|未找到)(?:该|指定的)?文章(?:\s*ID)?|(?:该|此)(?:文章|页面)不存在|(?:article|post) (?:not found|does not exist))[!！.。]?(?=\s|$)/iu.test(body);
}
function prepare(doc: Document, sections=false) {
  // Playwright innerText delimits cells with tabs, including adjacent tabs
  // for empty cells. Whitespace folding would shift values to other years.
  const body = doc.via==="browser" && doc.text.includes("\t") ?
    doc.text.split(/\r?\n/).map(row=>row.split("\t").map(clean).join("\t")).filter(Boolean).join("\n") :
    sections ? doc.text.split(/\r?\n/).map(clean).filter(Boolean).join("\n") :
    doc.text.includes("\n|") ? doc.text.split(/\r?\n/).map(clean).join("\n").trim() : clean(doc.text);
  if (!body) return fail("no_content");
  if (challenge(doc.title, body)) return fail("access_denied");
  if (missingArticle(body)) return fail("missing_article");
  return { ...doc, title: text(doc.title, 180), text: body.slice(0,documentLimit(doc.via)+1) };
}

// A very large first read cannot fit into a single tool response. Keep the
// contiguous prefix for paging. Use the original search terms locally to
// expose up to two separate literal matches beyond the first window.
function laterMatches(body:string,lookup:string){
  const terms=keywords(lookup.replace(/\bsite:\S+/gi,""));
  if(terms.size<2)return [];
  const ranked:{offset:number;text:string;score:number}[]=[];
  for(let start=6400;start<body.length;start+=280){
    let offset=start;
    if(/[\uDC00-\uDFFF]/.test(body[offset]))offset++;
    const text=body.slice(offset,offset+440).replace(/[\uD800-\uDBFF]$/,"");
    const visible=text.replace(/\[[^\]\n]*\]\([^)\n]*\)/g," ").replace(/https?:\/\/\S+/g," ");
    if(challenge("",visible) || visible.trim().length<22)continue;
    const words=keywords(visible);
    const hits=[...words].filter(w=>terms.has(w)).length;
    if(hits<2)continue;
    ranked.push({offset,text,score:hits+(/\d/.test(visible)?.25:0)});
  }
  const selected:{offset:number;text:string}[]=[];
  for(const {offset,text} of ranked.sort((a,b)=>b.score-a.score)){
    if(selected.some(r=>r.text===text || Math.abs(offset-r.offset)<440))continue;
    selected.push({offset,text});
    if(selected.length===2)break;
  }
  return selected.sort((a,b)=>a.offset-b.offset);
}

function excerpt(doc: Document, source: string, { offset = 0, find, max_chars }: Page): Result {
  const { url, via, title, text: body } = doc;
  let limit = Math.min(body.length,documentLimit(via));
  if (/[\uD800-\uDBFF]/.test(body[limit - 1])) limit--;
  if (offset >= limit) return fail("offset_out_of_range");
  if (find) {
    const phrase = clean(find);
    const pattern = new RegExp(phrase.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&"), "giu");
    pattern.lastIndex = offset;
    const match = pattern.exec(body)?.index ?? -1;
    if (match < 0 || match + phrase.length > limit) {
      return { ok: false, error: "no_match", source, url, via, capped: limit < body.length };
    }
    offset = Math.max(offset, match - Math.min(160, Math.floor((max_chars ?? 680) / 4)));
  }
  if (offset > 0 && /[\uDC00-\uDFFF]/.test(body[offset])) offset--;
  const links: Link[] = [];
  if (!offset && !find) {
    for (const link of doc.links) {
      const href = candidate(link.url, url);
      if (!href || !link.text || href === url || links.some(l => l.url === href)) continue;
      if (href.length < 360) links.push({ url: href, text: text(link.text, 72) });
      if (links.length >= 4) break;
    }
  }
  let end = Math.min(limit, offset + Math.min(max_chars ?? (find ? 680 : 2600), 6400));
  const matches=doc.lookup && !offset && !find && (max_chars??0)>6400 && limit>6400
    ? laterMatches(body.slice(0,limit),doc.lookup) : [];
  while(matches.length && Buffer.byteLength(JSON.stringify(matches))>2400)matches.pop();
  const page = () => ({
    ok: true, url, source, title, via, offset, text: body.slice(offset, end),
    next_offset: end < limit ? end : null, capped: limit < body.length, links,
    ...(matches.length?{matches}:{}),
  });
  while (!fits(page()) && links.length) links.pop();
  while (!fits(page()) && end > offset + 1) end -= Math.ceil((end - offset) / 5);
  if (/[\uD800-\uDBFF]/.test(body[end - 1])) end--;
  if (end <= offset || !fits(page())) return fail("response_too_large");
  return doc.preview && !offset ? { ...page(), preview: doc.preview } : page();
}

function errorResult(err: unknown, signal: AbortSignal): Result {
  const why = signal.aborted ? "timeout" : err instanceof WebError ? err.message : "network_failed";
  return { ok: false, error: why };
}

export class Retrieval implements WebTools {
  private readonly net: Access;
  private readonly keys: Credentials;
  private readonly browser = new BrowserSession();
  private readonly memo = new Map<string, Entry>();
  private readonly sources = new Map<string, string>();
  private readonly snapshots = new Map<string, Document>();
  private remaining: number;
  private readonly callLimit: number;
  private readonly session: SiteSession;
  private readonly denied = new Set<string>();
  private calls = 0;
  readonly searchEnabled: boolean;
  readonly searchProvider: string;
  readonly extractEnabled: boolean;
  readonly firecrawlEnabled: boolean;
  readonly crawlEnabled: boolean;

  constructor(keys: Credentials, network: Access = internet) {
    this.net = network;
    this.keys = keys;
    this.session = keys.session ?? new SiteSession();
    if (keys.calls !== undefined && (!Number.isInteger(keys.calls) || keys.calls < 1 || keys.calls > 128))
      fail("invalid_web_budget");
    // A Runner task shares its limit with Codex. Standalone MCP keeps a fallback.
    this.callLimit = keys.calls ?? 36;
    this.remaining = keys.calls ?? 12;
    this.searchProvider = keys.deepseek ? "deepseek" : "tavily";
    this.searchEnabled = !!(keys.deepseek || keys.tavily || keys.cli);
    this.extractEnabled = !!(keys.deepseek || keys.tavily || keys.extract);
    this.firecrawlEnabled = !!keys.firecrawl;
    this.crawlEnabled = !!keys.python;
  }

  private source(url: string) {
    if (!this.sources.has(url)) this.sources.set(url, "S" + (this.sources.size + 1));
    return this.sources.get(url)!;
  }

  // Cache successful reads, concurrent calls and failures for this task only.
  private async acquire(key: string, job: (signal: AbortSignal) => Promise<Result | Document>,
                        page?: Page): Promise<Result> {
    if (++this.calls > this.callLimit) return { ok: false, error: "call_budget" };
    let entry = this.memo.get(key);
    if (!entry) {
      if (this.remaining === 0) return { ok: false, error: "retrieval_budget" };
      const left = this.keys.toolDeadline === undefined ? Infinity : this.keys.toolDeadline - Date.now();
      if (left < 500) return {ok:false,error:"tool_deadline"};
      this.remaining--;
      const timeout = Math.min(left, page && ["auto","direct","metadata"].includes(page.mode ?? "auto") ? 11000 : 14000);
      const signal = AbortSignal.timeout(timeout);
      // Bound the wait even if a browser launch or a library ignores cancellation.
      const expired = new Promise<Result>(resolve => signal.addEventListener("abort",
        () => resolve({ok:false,error:"timeout"}),{once:true}));
      entry = { promise: Promise.race([job(signal).catch(err => errorResult(err, signal)), expired]), uses: 0 };
      this.memo.set(key, entry);
    }
    const cached = entry.uses++ > 0;
    const data = await entry.promise;
    try {
      if ("ok" in data) return { ...data, cached, remaining: this.remaining };
      if (!page) return fail("invalid_result");
      // A redirected document is also valid under its final URL in the same read mode.
      const alias = readKey(data.url, page);
      if (!this.memo.has(alias)) this.memo.set(alias, entry);
      const value = excerpt(data, this.source(data.url), page);
      return { ...value, cached, remaining: this.remaining };
    } catch (err) {
      return { ok: false, error: err instanceof WebError ? err.message : "read_failed", cached };
    }
  }

  private async provider(endpoint: string, key: string, json: object, signal: AbortSignal) {
    const target = await this.net.resolve(new URL(endpoint), signal);
    const r = await this.net.send(target, signal, { json, key, maxBytes: 8_000_000 });
    if (r.status === 402) return fail("provider_balance_insufficient");
    checkStatus(r.status);
    try { return JSON.parse(r.bytes.toString("utf8")); } catch { return fail("bad_provider_response"); }
  }

  async find({ query, limit = 4, depth = "basic" }: Query): Promise<Result> {
    const {tavily:key, deepseek} = this.keys;
    if (!this.searchEnabled) return { ok: false, error: "search_unavailable" };
    query = clean(query);
    return this.acquire(JSON.stringify(["search", query, depth, limit]), async signal => {
      const data = deepseek ? await this.provider("https://api.deepseek.com/v1/tools/search", deepseek, {
        query, count:limit, need_content:true,
      }, signal) : key ? await this.provider("https://api.tavily.com/search", key, {
        query, max_results: limit, search_depth: depth, include_answer: false, include_raw_content: depth === "advanced" ? "markdown" : false,
      }, signal) : await this.keys.cli!({ query, depth, limit }, signal);
      if (!Array.isArray(data?.results)) return fail("bad_provider_response");
      const results: Hit[] = [];
      for (const row of data.results.slice(0, 24)) {
        const url = candidate(row?.url);
        if (!url || results.some(r => r.url === url)) continue;
        const title = text(row.title, 120);
        if(evaluationArtifact(url+" /"+title))continue;
        const summary = deepseek ? (depth === "advanced" ? row.summary || row.snippet : row.snippet || row.summary) : row.content;
        const raw = deepseek ? row.content : row.raw_content;
        const ready = typeof raw === "string" && !!raw.trim() && !this.session.has(new URL(url)) &&
          !this.denied.has(url) && !challenge(title, clean(raw.slice(0, 500))) && !missingArticle(raw);
        const item = { source: this.source(url), title, url,
          snippet: text(summary, limit > 6 ? 180 : depth === "advanced" ? 500 : 320),
          ...(ready ? {page_available:true} : {}) };
        if (!fits([...results, item])) continue;
        results.push(item);
        if (ready && !this.snapshots.has(url)) {
          this.snapshots.set(url,{url,title,text:snapshotText(raw),via:this.searchProvider+"_snapshot",links:[],lookup:query});
        }
        if (results.length >= limit) break;
      }
      if(depth==="advanced")attachPassages(query,results,this.snapshots);
      return { ok: true, via: this.searchProvider, count: results.length, results };
    });
  }

  async open(input: Page): Promise<Result> {
    const { url, selector } = input;
    const mode = input.mode ?? (selector ? "browser" : "auto");
    input = {...input, mode};
    const address = /^S\d+$/i.test(url)
      ? [...this.sources].find(([, id]) => id === url.toUpperCase())?.[0] : url;
    if (!address) return { ok: false, error: "unknown_source" };
    let start: URL;
    try { start = publicURL(address); } catch (err) {
      return {ok:false,error:err instanceof WebError && err.message==="evaluation_reference"?"evaluation_reference":"blocked_url"};
    }
    if (selector && mode !== "browser") return { ok: false, error: "selector_requires_browser" };
    const snapshot = this.snapshots.get(start.href);
    if (mode === "auto" && snapshot && !this.denied.has(start.href) && !this.memo.has(readKey(start.href,input))) {
      if (++this.calls > this.callLimit) return {ok:false,error:"call_budget"};
      try {
        return {...excerpt(snapshot,this.source(start.href),input),cached:true,remaining:this.remaining};
      } catch (e) {
        return {ok:false,error:e instanceof WebError ? e.message : "read_failed",cached:true};
      }
    }
    if (mode === "extract" || mode === "firecrawl") {
      if (this.session.has(start)) return { ok: false, error: "session_origin_private" };
      if (this.denied.has(start.href)) return { ok: false, error: "access_denied" };
    }
    const access = this.session.forPage(this.net, start);
    const result = await this.acquire(readKey(start.href, input), async signal => {
      if (mode === "extract") {
        if (!this.extractEnabled) return fail("extract_unavailable");
        await this.net.resolve(start, signal);
        if (this.keys.deepseek) {
          const doc = await this.provider("https://api.deepseek.com/v1/tools/fetch",this.keys.deepseek,
            {url:start.href},signal);
          if (typeof doc?.content !== "string") return fail("extract_failed");
          return prepare({url:start.href,title:text(doc.title,180),text:doc.content,via:"deepseek",links:[]});
        }
        const response = this.keys.tavily
          ? await this.provider("https://api.tavily.com/extract", this.keys.tavily, {
              urls: [start.href], timeout: 12, format: "markdown",
            }, signal)
          : await this.keys.extract!(start.href, signal);
        const row = response?.results?.[0];
        if (!row || typeof row.raw_content !== "string") return fail("extract_failed");
        const url = publicURL(row.url ?? start.href);
        return prepare({ url: url.href, title: text(row.title, 180), text: row.raw_content, via: "tavily", links: [] });
      }
      if (mode === "firecrawl") {
        const key = this.keys.firecrawl;
        if (!key) return fail("firecrawl_unavailable");
        await this.net.resolve(start, signal);
        const response = await this.provider("https://api.firecrawl.dev/v2/scrape", key, {
          url: start.href, formats: ["markdown"], onlyMainContent: true, timeout: 14000,
        }, signal);
        const data = response?.data;
        if (!response?.success || typeof data?.markdown !== "string") return fail("bad_provider_response");
        const meta = data.metadata ?? {};
        if (meta.statusCode !== undefined) checkStatus(Number(meta.statusCode));
        const finalURL = publicURL(meta.url ?? meta.sourceURL ?? start.href);
        return prepare({ url: finalURL.href, title: text(meta.title, 180),
                         text: data.markdown, via: mode, links: [] });
      }
      if (mode === "browser") return prepare(await this.browser.render(access, start, selector, signal));
      const page = await getPage(access, start, signal, !!input.find && mode!=="metadata");
      const mime = page.headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
      const final = page.url.href;
      if(mode==="crawl4ai" && !["text/html","application/xhtml+xml"].includes(mime)) return fail("unsupported_media");
      if(page.bytes.length>2_000_000){
        if(!input.find || !["text/html","application/xhtml+xml","text/plain","text/csv"].includes(mime))
          return fail("response_too_large");
        const text=mime.includes("html")?reportText(page.bytes,signal):page.bytes.toString("utf8");
        return prepare({url:final,via:"large_text",text,title:"",links:[]});
      }
      if (this.keys.python && (mime === "application/pdf" || /^image\/(png|jpeg|webp|gif)$/.test(mime))) {
        const data = await decodeMedia(this.keys.python, page.bytes, signal);
        return prepare({ url: final, via: "direct", title: mime, links: [],
          text: data.text || "See the attached image preview.", preview: data.images[0]?.jpeg });
      }
      if (["text/plain", "text/markdown", "application/json", "text/csv"].includes(mime)) {
        return prepare({ url: final, via: "direct", text: page.bytes.toString("utf8"), title: "", links: [] });
      }
      if (!["text/html", "application/xhtml+xml"].includes(mime)) return fail("unsupported_media");
      const $ = loadBuffer(page.bytes, { encoding: { defaultEncoding: "utf-8" } });
      const scripts = $("script").length;
      const title = $("title").first().text();
      const metadata = publishedFields($);
      $("script,style,noscript,svg,template,nav,footer,[hidden],[aria-hidden=true]").remove();
      const main = $("main").length ? $("main") : $("article").filter((_, el)=>!$(el).parents("article").length);
      const root = main.length ? main : $("body");
      root.find("p,div,li,br,tr,td,th,section,h1,h2,h3,article").append(" ");
      // Collect references before projecting tables into text. excerpt validates the URLs.
      const pictures = root.find("img[src]").slice(0, 3).toArray().map(img => ({
        text: "[image] " + ($(img).attr("alt") || "figure"), url: $(img).attr("src")!,
      }));
      const links = root.find("a[href]").slice(0, 40).toArray().map(a => ({
        text: $(a).text().trim() || $(a).find("img[alt]").first().attr("alt") || "", url: $(a).attr("href")!,
      }));
      if(mode==="direct" || mode==="auto"){
        root.find("table").each((_,el)=>{
          const t=$(el);
          if(t.find("table,[rowspan],[colspan]").length)return;
          const rows=t.find("tr");
          if(rows.length<2 || rows.length>500 || !rows.first().children("th").length)return;
          t.find("img[alt]").each((_,img)=>{
            $(img).replaceWith($("<span>").text(" "+$(img).attr("alt")+" "));
          });
          const data=rows.toArray().map(row=>$(row).children("th,td").toArray().map(cell=>
            clean($(cell).text()).replaceAll("|","\\|")));
          const width=data[0].length;
          if(width<2 || width>60 || data.some(row=>row.length!==width))return;
          data.splice(1,0,Array(width).fill("---"));
          const caption=clean(t.children("caption").text());
          t.text("\n"+(caption?caption+"\n":"")+data.map(row=>"| "+row.join(" | ")+" |").join("\n")+"\n");
        });
      }
      // Keep role labels separate from adjacent lists. Mark only explicit
      // HTML block boundaries, outside tabular cells and Markdown tables.
      const headings=root.find("h1,h2,h3,h4,h5,h6,dt").filter((_,el)=>!$(el).parents("table").length);
      const sections=(mode==="auto" || mode==="direct") && headings.length>0;
      if(sections){
        headings.before("\n").after("\n");
        root.find("li,br,dd").filter((_,el)=>!$(el).parents("table").length).after("\n");
      }
      const contents=root.toArray().map(el=>$(el).text()).join(" ");
      const body=contents.includes("\n|") || sections ?contents.trim():clean(contents);
      if (challenge(title, body)) return fail("access_denied");
      if (mode === "metadata" || (mode === "auto" && !body && !scripts && metadata))
        return prepare({ url:final,title,text:metadata,via:"metadata",links:[] });
      if (mode === "auto" && scripts && (!body || /^(?:loading|正在加载|please enable javascript)/i.test(body))) {
        // Reuse the checked HTTP response for the browser's initial navigation.
        let seeded = true;
        const net: Access = {
          resolve: (u, s) => access.resolve(u, s),
          send: async (target, s, options) => {
            if (seeded && target.url.href === final) { seeded = false; return page; }
            return access.send(target, s, options);
          },
        };
        return prepare(await this.browser.render(net, page.url, undefined, signal));
      }
      if(mode==="crawl4ai"){
        if(!this.keys.python)return fail("crawl4ai_unavailable");
        const converted=await crawlText(this.keys.python,$.html(root),signal);
        // Only an authorized, successful, same-URL conversion can fall back.
        // Return a document so every caller gets its own find and offset.
        if(!converted.trim() && final===start.href && snapshot && !this.session.has(start) &&
           !this.denied.has(final) && !signal.aborted)return snapshot;
        return prepare({url:final,title,text:converted,via:mode,links:[...pictures,...links]});
      }
      return prepare({ url: final, title, text: body || pictures.map(p => p.text).join(" "),
                       via: "direct", links: [...pictures, ...links] },sections);
    }, input);
    // A subsequent targeted find may read a larger document within a bounded budget.
    if(result.error==="response_too_large" && !input.find)this.memo.delete(readKey(start.href,input));
    if (result.error === "access_denied") this.denied.add(start.href);
    if(mode==="crawl4ai" && typeof result.via==="string" && result.via.endsWith("_snapshot")){
      if(this.denied.has(start.href))return {ok:false,error:"access_denied"};
      return {...result,cached:true,fallback_from:mode,fallback_reason:"no_content"};
    }
    return result;
  }

  async close() { await this.browser.close(); }
}

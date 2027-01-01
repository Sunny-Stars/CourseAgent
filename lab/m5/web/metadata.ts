import type { CheerioAPI } from "cheerio";

// Read public publishing metadata only. Never return arbitrary script or form data.
export function publishedFields($: CheerioAPI) {
  const lines = new Set<string>();
  const add = (name: string, value: unknown) => {
    if (typeof value !== "string" || lines.size >= 28) return;
    const field = value.replace(/\s+/gu," ").trim().slice(0,2000);
    if (field) lines.add(name + " = " + field);
  };
  add("title", $("title").first().text());
  const allowed = /^(?:(?:og:|twitter:)?(?:title|description)|og:site_name|author|article:published_time|datepublished|uploaddate|duration)$/i;
  $("meta[content]").each((_,el) => {
    const tag = $(el);
    const name = tag.attr("property") || tag.attr("name") || tag.attr("itemprop") || "";
    if (allowed.test(name)) add(name,tag.attr("content"));
  });
  let remaining=64;
  function visit(node:unknown,depth=0) {
    if (--remaining<0 || depth>4 || !node || typeof node!=="object") return;
    if (Array.isArray(node)) {
      for (const child of node.slice(0,16)) visit(child,depth+1);
      return;
    }
    const item=node as Record<string,unknown>;
    for (const k of ["name","headline","description","datePublished","uploadDate","duration"]) add(k,item[k]);
    for (const k of ["author","creator","publisher"]) {
      const people=Array.isArray(item[k]) ? item[k] : [item[k]];
      for (const person of people.slice(0,5)) add(k,typeof person==="string" ? person : person?.name);
    }
    for (const k of ["@graph","mainEntity","video"]) if (item[k]) visit(item[k],depth+1);
  }
  $('script[type="application/ld+json"]').slice(0,10).each((_,el)=>{
    const data=$(el).text();
    if (data.length>250000) return;
    try { visit(JSON.parse(data)); } catch { /* optional publisher markup */ }
  });
  return [...lines].join(" | ");
}

import { serve } from "./mcp.ts";
import { Retrieval } from "./retrieval.ts";
import { cliSearch, cliExtract } from "./providers.ts";
import { SiteSession } from "./session.ts";

const cli = process.argv.includes("--cli");
const calls = process.argv.find(a => a.startsWith("--calls="))?.slice(8);
const until = process.argv.find(a => a.startsWith("--until="))?.slice(8);
const host=process.env.HB_WEB_HOST;
delete process.env.HB_WEB_HOST;
// API credentials and private sessions stay on their original local path.
if(host && calls && until && !process.env.COURSE_WEB_SESSION && !process.env.TAVILY_API_KEY &&
    !process.env.HB_DEEPSEEK_SEARCH_KEY && !process.env.FIRECRAWL_API_KEY){
  const {forward}=await import("./host.ts");
  await forward(host,cli,calls,until);
}else{
const session = new SiteSession(process.env.COURSE_WEB_SESSION);
delete process.env.COURSE_WEB_SESSION;
const web = new Retrieval({
  deepseek: process.env.HB_DEEPSEEK_SEARCH_KEY?.trim(),
  tavily: process.env.TAVILY_API_KEY?.trim(),
  firecrawl: process.env.FIRECRAWL_API_KEY?.trim(),
  ...(cli ? {cli: cliSearch, extract: cliExtract} : {}),
  calls: calls ? Number(calls) : undefined,
  toolDeadline: until ? Number(until) : undefined,
  session,
  python: process.env.HB_MEDIA_PYTHON,
});
await serve(web);
}

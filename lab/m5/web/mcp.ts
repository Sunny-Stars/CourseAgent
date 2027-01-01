import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const search = z.strictObject({
  query: z.string().trim().min(1).max(400),
  limit: z.number().int().min(1).max(10).optional(),
  depth: z.enum(["basic", "advanced"]).optional(),
});
export const read = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  mode: z.enum(["auto", "direct", "browser", "metadata", "extract", "firecrawl","crawl4ai"]).optional(),
  max_chars: z.number().int().min(1).max(120000).optional(),
  offset: z.number().int().min(0).max(2000000).optional(),
  find: z.string().trim().min(1).max(100).optional(),
  selector: z.string().trim().min(1).max(160).optional(),
});
export type Query = z.infer<typeof search>;
export type Page = z.infer<typeof read>;
export type Result = Record<string, unknown> & { ok: boolean };
export interface WebTools {
  searchEnabled: boolean;
  searchProvider: string;
  extractEnabled: boolean;
  firecrawlEnabled: boolean;
  crawlEnabled?: boolean;
  find(input: Query): Promise<Result>;
  open(input: Page): Promise<Result>;
  close(): Promise<void>;
}

export async function serve(web: WebTools) {
  const server = new Server({ name: "course-web", version: "1.0.0" }, { capabilities: { tools: {} } });
  const schema = (input: z.ZodType) => {
    const { $schema, ...fields } = z.toJSONSchema(input, { target: "draft-7" });
    return { ...fields, type: "object" as const };
  };
  const modes = read.shape.mode.unwrap().options.filter(m =>
    (m !== "crawl4ai" || web.crawlEnabled) && (m !== "extract" || web.extractEnabled) && (m !== "firecrawl" || web.firecrawlEnabled));
  const reads = read.extend({ mode: z.enum(modes).optional() });
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
  const tools = [
    ...(web.searchEnabled ? [{
      name: "web_search", description: "Search public sources via " + web.searchProvider +
        ". Basic or advanced, 1–10 leads. Read a source ID with fetch_url. page_available indicates a cached page, separate from the snippet.",
      inputSchema: schema(search), annotations,
    }] : []),
    {
      name: "fetch_url", description: "Read a URL or returned source ID. For page_available use the ID without mode to read the cached page. Auto handles JS shells. Browser renders dynamic text with an optional CSS selector. Locate a phrase with find, continue with offset=next_offset." +
        " A page returns at most 6400 characters. Use find for a specific field. Long cached reads may include separate matches with source offsets. Use auto for PDF, not HTML conversion. Metadata reads published titles, descriptions, dates and authors." +
        (web.crawlEnabled ? " crawl4ai converts static HTML tables and articles locally." : "") +
        (web.extractEnabled ? " Extract requests a public page via " + web.searchProvider + "." : "") +
        (web.firecrawlEnabled ? " Firecrawl reads public Markdown." : ""),
      inputSchema: schema(reads), annotations,
    },
  ];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const start = performance.now();
    let result: Result = { ok: false, error: "invalid_arguments" };
    try {
      if (params.name === "web_search" && web.searchEnabled) {
        const input = search.safeParse(params.arguments);
        if (input.success) result = await web.find(input.data);
      } else if (params.name === "fetch_url") {
        const args = {...params.arguments};
        if (typeof args.max_chars === "string" && /^\d{1,6}$/.test(args.max_chars)) args.max_chars = Number(args.max_chars);
        const input = reads.safeParse(args);
        if (input.success) result = await web.open(input.data);
      }
    } catch {
      result = { ok: false, error: "retrieval_failed" };
    }
    const { preview, ...summary } = result;
    const text = JSON.stringify({ ...summary, elapsed_ms: Math.round(performance.now() - start) });
    const images = typeof preview === "string" && result.ok
      ? [{ type: "image" as const, data: preview, mimeType: "image/jpeg" }] : [];
    return { isError: !result.ok, content: [{ type: "text" as const, text }, ...images] };
  });
  process.stdin.once("end", () => void web.close());
  await server.connect(new StdioServerTransport());
}

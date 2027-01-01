// Test-only web responses. No DNS or outside service is used, even for an unknown URL.
import { Retrieval } from "../web/retrieval.ts";
import { serve } from "../web/mcp.ts";
import { fail, type Access } from "../web/net.ts";

const [batch, token, total] = process.argv.slice(2);
const site = "https://archive.example.test";
const page = (text: string, status = 200) => ({
  status, bytes: Buffer.from(text), headers: { "content-type": "text/html; charset=utf-8" },
});
const net: Access = {
  async resolve(url) {
    if (![site, "https://api.tavily.com"].includes(url.origin)) return fail("blocked_address");
    return { url, address: "192.0.2.1", family: 4 };
  },
  async send({ url }, _, options) {
    if (url.origin === "https://api.tavily.com" && options?.json) {
      const { query } = options.json as { query: string };
      return page(JSON.stringify({ results: query === "empty" ? [] : [
        { url: site + "/previous", title: "上批次公示", content: "上一批结算数据，已归档。" },
        { url: site + "/published/" + token, title: batch + " 本批次验收公告", content: "正文列示收货总数、退回数和最终验收数量。" },
      ] }));
    }
    if (url.origin !== site) return page("unknown", 404);
    if (url.pathname === "/denied") return page("access restricted", 403);
    if (url.pathname === "/previous") return page("<main>上批次已归档，验收数 165 。</main>");
    if (url.pathname === "/published/" + token) {
      return page("<main>" + batch + " 收货 " + (Number(total) + 9) + " 件，退回 9 件，最终验收 " +
        total + " 件。</main>");
    }
    return page("unavailable", 404);
  },
};

await serve(new Retrieval({ tavily: "synthetic" }, net));

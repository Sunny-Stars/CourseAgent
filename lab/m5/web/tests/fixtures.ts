// Test transport only. The production entry point cannot choose this transport.
import { strict as assert } from "node:assert";
import { fail, type Access, type Reply } from "../net.ts";

export const site = "https://docs.example.test";
export const fake = { tavily: "test-tavily-only", firecrawl: "test-firecrawl-only" };
function response(text: string, status = 200, headers: Reply["headers"] = {}): Reply {
  return { status, bytes: Buffer.from(text), headers: { "content-type": "text/html; charset=utf-8", ...headers } };
}
const json = (data: unknown) => response(JSON.stringify(data), 200, { "content-type": "application/json" });

export function fixture() {
  const requests: string[] = [];
  const net: Access = {
    async resolve(url) {
      if (url.hostname === "private.example.test") fail("blocked_address");
      return { url, address: "93.184.216.34", family: 4 };
    },
    async send({ url }, signal, options = {}) {
      signal.throwIfAborted();
      requests.push(url.href);
      if (url.hostname === "api.tavily.com") {
        assert.equal(url.pathname, "/search");
        assert.equal(options.key, fake.tavily);
        const payload = options.json as Record<string, unknown>;
        assert.equal(payload.include_answer, false);
        assert.equal(payload.include_raw_content, payload.search_depth === "advanced" ? "markdown" : false);
        if (payload.query === "quota") return response("PRIVATE_ERROR_BODY", 429);
        if (payload.query === "empty") return json({ results: [] });
        if (payload.query === "malformed") return response("<invalid>");
        if (payload.query === "timeout") return fail("timeout");
        return json({ results: [
          { title: "资料目录", url: site + "/start", content: "公开的资料和动态统计表" },
          { title: "重复", url: site + "/start#another" },
          { title: "本地", url: "http://127.0.0.1/" },
          { title: "动态数据", url: site + "/stats", content: "由页面脚本加载的统计表" },
        ] });
      }
      if (url.hostname === "api.firecrawl.dev") {
        assert.equal(options.key, fake.firecrawl);
        assert.equal(url.pathname, "/v2/scrape");
        const payload = options.json as Record<string, unknown>;
        assert.deepEqual(payload.formats, ["markdown"]);
        assert.equal(payload.onlyMainContent, true);
        return json({ success: true, data: {
          markdown: "## 资料\n\n表格合计 42 条。", metadata: {
            title: "原始资料", url: site + "/report", statusCode: 200,
          },
        } });
      }
      assert.equal(options.key, undefined);
      assert.equal(options.json, undefined);
      assert.equal(url.origin, site);
      switch (url.pathname) {
        case "/start": return response("", 302, { location: "/report" });
        case "/empty-post": return response("<title>活动报道</title><p>首页 学院概况 师资队伍 新闻动态</p><p>没有找到文章ID</p><p>首页 学院概况 师资队伍 新闻动态</p>");
        case "/article-help": return response("<title>使用指南</title><article>如何处理“没有找到文章ID”提示？请检查地址栏。</article>");
        case "/loop": return response("", 301, { location: "/loop" });
        case "/private": return response("", 302, { location: "http://127.0.0.1/admin" });
        case "/dns": return response("", 302, { location: "https://private.example.test/" });
        case "/restricted": return response("PRIVATE_ERROR_BODY", 403);
        case "/challenge": return response("<title>Verify you are human</title><script>void 0</script>");
        case "/pdf": return response("PDF", 200, { "content-type": "application/pdf" });
        case "/report":
          return response('<title>原始资料</title><nav>ignore menu</nav><article><h1>原始资料</h1>' +
            '<p>表格合计 42 条。</p><a href="/stats">动态统计</a><script>const extra="hidden";</script></article>');
        case "/long": return response("<article>" + "数据行123🌲".repeat(1800) + "</article>");
        case "/appendix": return response("<article>" + "记录🌲".repeat(4200) + "附表九 2025 年 63 项" + "</article>");
        case "/grid": return response("<main>Station data<table><tr><th>Port</th><th>2018</th><th>2019</th></tr>"+
          "<tr><td>North</td><td></td><td>14</td></tr><tr><td>East</td><td>4</td><td>11</td></tr></table></main>");
        case "/stats":
          return response('<title>动态统计</title><main>Loading</main><script>' +
            'fetch("/rows").then(r=>r.json()).then(r=>document.querySelector("main").innerHTML=' +
            '"<p id=rows>动态统计 "+r.count+" 条</p>");</script>', 200, {
              "set-cookie": ["fixture_session=local-only; Path=/; HttpOnly; Secure; SameSite=Strict"],
            });
        case "/rows": return json({ count: options.cookie?.includes("fixture_session=local-only") ? 42 : 0 });
        case "/check": return response("<main>" + (options.cookie ? "session present" : "empty session") + "</main>");
        case "/trap": return response('<main>public</main><img src="http://127.0.0.1/x">' +
          '<script>fetch("http://127.0.0.1/y").catch(()=>{}); fetch("/post",{method:"POST"}).catch(()=>{})</script>');
        default: return response("missing", 404);
      }
    },
  };
  return { net, requests };
}

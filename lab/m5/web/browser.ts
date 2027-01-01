import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Route } from "playwright-core";
import { checkStatus, fail, publicURL, WebError, type Access } from "./net.ts";

async function launch(): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles];
  const channel = roots.some(root => root && existsSync(join(root, "Microsoft/Edge/Application/msedge.exe")))
    ? "msedge" : "chrome";
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([key, value]) => !!value && /^(systemroot|windir|temp|tmp|path|programfiles(\(x86\))?|localappdata|userprofile)$/i.test(key)
  )) as Record<string, string>;
  return chromium.launch({
    channel, headless: true, chromiumSandbox: true, env, timeout: 8000,
    // Network requests are fulfilled below. Unhandled connections must fail closed.
    proxy: { server: "http://127.0.0.1:1", bypass: "<-loopback>" },
    args: ["--disable-background-networking", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  }).catch(() => fail("browser_unavailable"));
}

export class BrowserSession {
  private browser?: Promise<Browser>;
  private context?: Promise<BrowserContext>;
  private queue = Promise.resolve();

  private start() {
    this.browser ??= launch();
    this.context ??= this.browser.then(async browser => {
      const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      await context.routeWebSocket("**/*", ws => ws.close());
      return context;
    });
    return this.context;
  }

  // Serialize pages that share one ephemeral cookie jar. Never use a personal profile.
  render(net: Access, url: URL, selector: string | undefined, signal: AbortSignal) {
    const run = this.queue.then(() => this.load(net, url, selector, signal));
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  private async load(net: Access, url: URL, selector: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const context = await this.start();
    signal.throwIfAborted();
    // A browser may launch but fail to create a renderer. Release the whole
    // context so queued reads don't remain blocked behind this attempt.
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(5500)]);
    const reset=()=>{void this.close().catch(()=>{});};
    timeout.addEventListener("abort",reset,{once:true});
    const page = await Promise.race([context.newPage(),new Promise<never>((_,reject)=>
      timeout.addEventListener("abort",()=>reject(new WebError("browser_page_timeout")),{once:true})
    )]).catch(err=>fail(timeout.aborted?"browser_page_timeout":"browser_page_failed"))
      .finally(()=>timeout.removeEventListener("abort",reset));
    const stop = () => void page.close().catch(() => {});
    const cancelPopup = (popup: typeof page) => { if (popup !== page) void popup.close().catch(() => {}); };
    context.on("page", cancelPopup);
    signal.addEventListener("abort", stop, { once: true });
    let remaining = 6_000_000, count = 0, mainFailure: unknown;
    const intercept = async (route: Route) => {
      const req = route.request();
      try {
        if (signal.aborted || req.method() !== "GET" || ++count > 36 || remaining <= 0 ||
            !["document", "stylesheet", "script", "xhr", "fetch"].includes(req.resourceType())) {
          return await route.abort();
        }
        const address = publicURL(req.url());
        const target = await net.resolve(address, signal);
        const cookie = address.origin === url.origin ? (await req.allHeaders()).cookie : undefined;
        const res = await net.send(target, signal, { cookie, maxBytes: Math.min(remaining, 2_000_000) });
        remaining -= res.bytes.length;
        if (remaining < 0) return await route.abort();
        const headers: Record<string, string> = {};
        for (const key of ["content-type", "content-security-policy", "access-control-allow-origin", "x-content-type-options"]) {
          const value = res.headers[key];
          if (typeof value === "string") headers[key] = value;
        }
        if (res.headers.location) headers.location = publicURL(res.headers.location, address.href).href;
        if (address.origin === url.origin && res.headers["set-cookie"]?.length) {
          headers["set-cookie"] = res.headers["set-cookie"].join("\n");
        }
        await route.fulfill({ status: res.status, headers, body: res.bytes });
      } catch (err) {
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) mainFailure = err;
        await route.abort().catch(() => {});
      }
    };
    try {
      signal.throwIfAborted();
      await context.route("**/*", intercept);
      const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 10000 });
      if (mainFailure) throw mainFailure;
      if (!response) return fail("browser_navigation_failed");
      checkStatus(response.status());
      if (selector) {
        await page.waitForFunction(sel => !!document.querySelector(sel)?.textContent?.trim(),
          selector, { timeout: 4500 }).catch(() => fail("selector_not_found"));
      } else {
        await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
      }
      const data = await page.evaluate(sel => {
        const root = sel ? document.querySelector(sel) : document.querySelector("main") ??
          (document.querySelectorAll("article").length === 1 ? document.querySelector("article") : document.body);
        return {
          title: document.title.slice(0, 200),
          text: ((root as HTMLElement | null)?.innerText ?? "").slice(0, 120001),
          links: Array.from(root?.querySelectorAll("a[href]") ?? []).slice(0, 40)
            .map(a => ({ text: a.textContent?.trim().slice(0, 100) ?? "", url: (a as HTMLAnchorElement).href })),
        };
      }, selector ?? "");
      return { ...data, url: publicURL(page.url()).href, via: "browser" };
    } catch (err) {
      if (mainFailure instanceof WebError) throw mainFailure;
      if (err instanceof WebError) throw err;
      return fail(signal.aborted ? "timeout" : "browser_navigation_failed");
    } finally {
      signal.removeEventListener("abort", stop);
      context.off("page", cancelPopup);
      await page.close().catch(() => {});
      await context.unroute("**/*", intercept);
    }
  }

  async close() {
    const current=this.browser;
    this.browser=undefined;
    this.context=undefined;
    if (current) await current.then(b => b.close()).catch(() => {});
  }
}

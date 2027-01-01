import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Buffer } from "node:buffer";
import ipaddr from "ipaddr.js";

export class WebError extends Error {}
export function fail(code: string): never { throw new WebError(code); }

export function publicIP(address: string) {
  if (!isIP(address) || address.includes("%")) return false;
  const ip = ipaddr.process(address);
  return ip.range() === "unicast" &&
    (ip.kind() === "ipv4" || ip.match(ipaddr.parse("2000::"), 3));
}

// Distinguish explicit evaluation answer artifacts from ordinary public
// datasets. Check URL components, including escaped redirect paths. Never
// block a provider, a question identifier or a topic by name.
export function evaluationArtifact(location:string){
  let path=location.slice(0,4096);
  for(let i=0;i<2;i++){
    try{path=decodeURIComponent(path);}catch{break;}
  }
  path=path.normalize("NFKC").toLowerCase();
  const collection=/(?:^|[/.?&=_-])(?:datasets?|benchmarks?|evals?|evaluations?|holdout|testsets?)(?:[/.?&=_-]|$)/.test(path);
  const labelled=/(?:^|[/?&=_-])(?:ground[-_ ]?truths?|answer[-_ ]?keys?|reference[-_ ]?answers?|gold[-_ ]?(?:answers?|labels?))(?:[/.?&=_-]|$)/.test(path);
  const goldData=/(?:^|[/?&=_-])gold(?:\/[^?#]{1,300})?\.(?:csv|tsv|jsonl?|parquet|xlsx|txt)(?:[?#&]|$)/.test(path);
  return collection && (labelled || goldData);
}

export function publicURL(value: string, base?: string): URL {
  let u: URL;
  try { u = new URL(value, base); } catch { return fail("invalid_url"); }
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.port ||
      u.href.length > 2048 || /(^|\.)(localhost|internal|local|lan|home|arpa|onion)$/.test(host) ||
      (isIP(host) ? !publicIP(host) : !host.includes(".")) ||
      [...u.searchParams.keys()].some(k => /^(?:.*[_-])?(?:key|token|password|signature|secret|auth|cookie|sig|credential|session|apikey|code_verifier)$/i.test(k))) {
    return fail("blocked_url");
  }
  if(evaluationArtifact(u.href))return fail("evaluation_reference");
  u.hash = "";
  return u;
}

export type Target = { url: URL; address: string; family: number };
export type Reply = { status: number; headers: http.IncomingHttpHeaders; bytes: Buffer };
export type Access = {
  resolve(url: URL, signal: AbortSignal): Promise<Target>;
  send(target: Target, signal: AbortSignal, options?: {
    json?: object; key?: string; cookie?: string; maxBytes?: number;
  }): Promise<Reply>;
};

export async function resolvePublic(url: URL, signal: AbortSignal): Promise<Target> {
  publicURL(url.href);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  signal.throwIfAborted();
  const addresses = await new Promise<Awaited<ReturnType<typeof lookup>>[]>((resolve, reject) => {
    const abort = () => reject(new WebError("timeout"));
    signal.addEventListener("abort", abort, { once: true });
    lookup(host, { all: true, order: "ipv4first" }).then(resolve, () => reject(new WebError("dns_failed")))
      .finally(() => signal.removeEventListener("abort", abort));
  });
  if (!addresses.length || addresses.some(r => !publicIP(r.address))) return fail("blocked_address");
  return { url, ...addresses[0] };
}

// Resolve once per hop. Connect to the checked address with the original Host and TLS name.
export const internet: Access = {
  resolve: resolvePublic,
  async send(target, signal, options = {}) {
    const { url, address, family } = target;
    const body = options.json && Buffer.from(JSON.stringify(options.json));
    const headers: Record<string, string> = {
      "Accept-Encoding": "identity",
      "User-Agent": "CourseResearch/1.0",
      Accept: body ? "application/json" : "*/*",
    };
    if (body) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(body.length);
    }
    if (options.key) headers.Authorization = "Bearer " + options.key;
    if (options.cookie) headers.Cookie = options.cookie;
    const limit = options.maxBytes ?? 2_000_000;
    return new Promise((resolve, reject) => {
      const client = url.protocol === "https:" ? https : http;
      // A Runner-supplied forward proxy resolves destinations itself. Validate
      // every URL and its DNS answers locally too. Pin DNS for direct requests.
      const proxied = !!(process.env.HTTP_PROXY || process.env.HTTPS_PROXY);
      const req = client.request(url, {
        method: body ? "POST" : "GET", headers, signal,
        agent: proxied ? new client.Agent({ proxyEnv: process.env, keepAlive: false }) : false,
        ...(proxied ? {} : { family, lookup: ((_hostname, _options, callback) =>
          callback(null, address, family)) as import("node:net").LookupFunction }),
      }, res => {
        res.on("error", reject);
        const chunks: Buffer[] = [];
        let size = 0;
        const encoding = res.headers["content-encoding"];
        if (encoding && encoding !== "identity") {
          res.destroy(new WebError("unsupported_encoding"));
          return;
        }
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) res.destroy(new WebError("response_too_large"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({
          status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks),
        }));
      });
      req.on("error", reject);
      req.end(body);
    });
  },
};

export function checkStatus(status: number) {
  if (!Number.isInteger(status) || status < 100 || status > 599) fail("invalid_status");
  if (status === 401 || status === 403 || status === 451) fail("access_denied");
  if (status === 429) fail("rate_limited");
  if (status < 200 || status >= 300) fail("http_" + status);
}

export async function getPage(net: Access, start: URL, signal: AbortSignal, targeted=false) {
  let url = start;
  const seen = new Set<string>();
  for (let hop = 0; hop <= 4; hop++) {
    if (seen.has(url.href)) return fail("redirect_loop");
    seen.add(url.href);
    const response = await net.send(await net.resolve(url, signal), signal, targeted ? {maxBytes:8_000_000} : undefined);
    const next = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(response.status) && next) {
      url = publicURL(next, url.href);
      continue;
    }
    checkStatus(response.status);
    return { ...response, url };
  }
  return fail("too_many_redirects");
}

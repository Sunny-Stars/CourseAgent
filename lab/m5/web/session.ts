import { fail, publicURL, type Access } from "./net.ts";

// Optional, task-scoped HTTPS credentials. Never attach them to a provider POST,
// a different origin, or a subresource requested by another site.
export class SiteSession {
  private readonly headers = new Map<string, string>();
  readonly secrets: string[] = [];

  constructor(raw?: string) {
    if (raw === undefined) return;
    try {
      if (Buffer.byteLength(raw) > 12000) throw new Error();
      const input = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).length < 1 || Object.keys(input).length > 16) throw new Error();
      for (const [origin, header] of Object.entries(input)) {
        const url = publicURL(origin);
        if (url.protocol !== "https:" || origin !== url.origin || typeof header !== "string" ||
            header.length > 4096 || !/^[\x20-\x7e]+$/.test(header)) throw new Error();
        const names = new Set<string>();
        for (const pair of header.split(/; */)) {
          const match = /^([a-zA-Z0-9_.~-]+)=([!#$%&'()*+\-./0-9:<=>?@A-Z\[\]^_a-z{|}~]+)$/.exec(pair);
          if (!match || names.has(match[1])) throw new Error();
          names.add(match[1]);
          this.secrets.push(pair);
          if (match[2].length >= 8) this.secrets.push(match[2]);
        }
        this.headers.set(origin, header);
      }
    } catch { fail("invalid_cookie_file"); }
  }

  has(url: URL) { return this.headers.has(url.origin); }

  forPage(net: Access, initial: URL): Access {
    const header = this.headers.get(initial.origin);
    if (!header) return net;
    const configured = new Set(header.split(/; */).map(s => s.split("=")[0]));
    return {
      resolve: (url, signal) => net.resolve(url, signal),
      send: async (target, signal, options) => {
        if (target.url.origin !== initial.origin || options?.json || options?.key)
          return net.send(target, signal, options);
        const extra = (options?.cookie ?? "").split(/; */).filter(s => s && !configured.has(s.split("=")[0]));
        const cookie = [header, ...extra].join("; ");
        const result = await net.send(target, signal, {...options, cookie});
        if (this.secrets.some(value => result.bytes.includes(value) || result.headers.location?.includes(value)))
          return fail("sensitive_response");
        return result;
      },
    };
  }
}

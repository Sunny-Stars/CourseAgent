import { mkdtemp, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fail } from "./net.ts";
import type { Query } from "./mcp.ts";

export const networkEnv = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"];
function environment(network: boolean) {
  const base = ["WINDIR", "SYSTEMROOT", "TEMP", "TMP", "SYSTEMDRIVE", "PATH", "PATHEXT", "LOCALAPPDATA"];
  if (network) base.push(...networkEnv, "APPDATA", "USERPROFILE", "HOME");
  return Object.fromEntries(base.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

// The official CLI retries its config lock longer than our entire web budget.
// Test the same permission once without reading or modifying the login.
let writable:Promise<boolean>|undefined;
async function canLock() {
  try {
    const probe=await mkdtemp(join(homedir(),".tavily",".course-probe-"));
    await rmdir(probe);
    return true;
  } catch(e) { return !["EACCES","EPERM","EROFS"].includes((e as NodeJS.ErrnoException).code??""); }
}

// Let the official CLI handle a login or its limited anonymous mode.
async function invoke(args: string[], signal: AbortSignal) {
  if(!await (writable??=canLock()))return fail("tavily_profile_not_writable");
  const cli = resolve(import.meta.dirname, "../../../node_modules/@tavily/cli/dist/cli.js");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args],
      { signal, windowsHide: true, timeout: 16500, maxBuffer: 8_000_000, env: environment(true) });
    return JSON.parse(stdout);
  } catch { return fail(args[0] === "search" ? "search_unavailable" : "extract_unavailable"); }
}
export function cliSearch({ query, limit = 4, depth = "basic" }: Query, signal: AbortSignal) {
  // CLI 1.0.2 accepts string content modes but its OAuth transport needs a
  // boolean. Do not send the incompatible flag. Explicit extract still works.
  return invoke(["search", "--json", "--max-results", String(limit), "--depth", depth, "--", query], signal);
}
export function cliExtract(url: string, signal: AbortSignal) {
  // The CLI's logged-in transport rejects --timeout even when --help lists it.
  // invoke() bounds both transports using the child process timeout.
  return invoke(["extract", "--json", "--", url], signal);
}

export type Preview = { text: string; pages: number; images: { page: number; jpeg: string }[] };
export function decodeMedia(python: string, bytes: Buffer, signal: AbortSignal): Promise<Preview> {
  return new Promise((resolve, reject) => {
    const child = execFile(python, ["-I", "-B", join(import.meta.dirname, "media.py")],
      { windowsHide: true, env: environment(false), encoding: "utf8", timeout: 10000,
        signal, maxBuffer: 9 * 1024 * 1024, cwd: import.meta.dirname }, (err, out) => {
        try {
          if (err) fail("media_unreadable");
          resolve(JSON.parse(out));
        } catch (cause) { reject(cause); }
      });
    child.stdin!.on("error", () => {}).end(bytes);
  });
}
export function crawlText(python:string, html:string, signal:AbortSignal):Promise<string> {
  return new Promise((resolve,reject)=>{
    const child=execFile(python,["-I","-B",join(import.meta.dirname,"crawl_text.py")],
      {windowsHide:true,env:environment(false),encoding:"utf8",timeout:4000,
       signal,maxBuffer:600000,cwd:import.meta.dirname},(err,out)=>{
        try {
          if(err)fail("crawl4ai_conversion_failed");
          resolve(out);
        } catch(e){reject(e);}
      });
    child.stdin!.on("error",()=>{}).end(html,"utf8");
  });
}

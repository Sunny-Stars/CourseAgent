import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { withCourseTask } from "../../lab/m5/runtime/task.ts";
import { courseWebArgs } from "../../lab/m5/web/launch.ts";
import { SiteSession } from "../../lab/m5/web/session.ts";
import { networkEnv } from "../../lab/m5/web/providers.ts";
import { prepare } from "./attachments.ts";
import { bridge, check, exportResult, limitsFor, parse, Privacy, readBounded, Trace, type SkillPreview } from "./protocol.ts";
import { selfCheck } from "./selfcheck.ts";
import { TaskTiming } from "./timing.ts";

const root = resolve(import.meta.dirname, "../..");
const python = join(root, "python/python.exe");
const bin = join(root, "bin");
const lab = join(root,"lab/m5");
const exe = join(bin, "codex.exe");
const allowed = ["SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "USERPROFILE",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA", "APPDATA", "USERNAME",
  "USERDOMAIN", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "SYSTEMDRIVE", "PSMODULEPATH", "PUBLIC"];
function envFor(names: string[]) {
  return Object.fromEntries(names.filter(k => process.env[k]).map(k => [k, process.env[k]!]));
}
function initializePath() {
  check(existsSync(python) && existsSync(exe), "installation_incomplete");
  process.env.PATH = [bin,dirname(python),process.env.PATH].join(delimiter);
  process.env.HB_MEDIA_PYTHON = python;
  process.env.NODE_USE_ENV_PROXY = "1";
  if (process.env.SSL_CERT_FILE && !process.env.PIP_CERT) process.env.PIP_CERT = process.env.SSL_CERT_FILE;
}

async function execute(args:string[], cwd:string, env:NodeJS.ProcessEnv, prompt:string, signal:AbortSignal) {
  const cli = spawn(exe,args,{cwd,env,signal,windowsHide:true,stdio:["pipe","pipe","pipe"]});
  let finished = false;
  let invalid = false;
  cli.stdout.setEncoding("utf8");
  let rest = "";
  cli.stdout.on("data",(chunk:string) => {
    const rows = (rest + chunk).split("\n");
    rest = rows.pop() || "";
    if (rest.length > 16_000_000) { invalid=true; rest=""; }
    for (const row of rows) {
      if (!row.trim()) continue;
      try {
        const event = JSON.parse(row);
        if (event.type === "turn.completed") finished = true;
        if (event.type === "error" || event.type === "turn.failed") invalid = true;
      } catch { invalid = true; }
    }
  });
  cli.stderr.resume(); // Native diagnostics may include user paths or signed links.
  const status = new Promise<number|null>((resolve,reject)=>{
    cli.once("error", reject);
    cli.once("close",resolve);
  });
  cli.stdin.on("error",()=>{}).end(prompt);
  const code = await status;
  check(code === 0 && finished && !invalid, "codex_failure");
}

async function outputFolder() {
  const make = async (tempRoot:string) => ({tempRoot,folder:await mkdtemp(join(tempRoot,"hb-output-"))});
  try { return await make(await realpath(tmpdir())); }
  catch (error) {
    const local = process.env.LOCALAPPDATA;
    if (!["EPERM","EACCES","ENOENT"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
    // This worker handles one task. Do not change the parent process or OS settings.
    const bases = local && isAbsolute(local) ? [local,dirname(root)] : [dirname(root)];
    for (const base of bases) {
      try {
        const scratch = join(await realpath(base),"CourseAgent-Temp");
        await mkdir(scratch,{recursive:true});
        check(await realpath(scratch)===scratch,"unsafe_temp_root");
        const result = await make(scratch);
        process.env.TEMP = process.env.TMP = scratch;
        return result;
      } catch (e) {
        if (!["EPERM","EACCES","ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      }
    }
    throw new Error("temp_unwritable");
  }
}

async function solve(argv:string[], offline=false) {
  const config = parse(argv);
  const privacy = new Privacy();
  const creds = offline ? {} : envFor(["TAVILY_API_KEY","FIRECRAWL_API_KEY","HB_DEEPSEEK_SEARCH_KEY"]);
  if (creds.HB_DEEPSEEK_SEARCH_KEY?.trim()) delete creds.TAVILY_API_KEY;
  const cookies: Record<string,string> = {};
  if (!offline && process.env.HB_COOKIE_FILE) {
    try {
      const file = process.env.HB_COOKIE_FILE;
      const data = await readFile(file, "utf8");
      const sites = new SiteSession(data);
      privacy.add(file, ...sites.secrets);
      cookies.COURSE_WEB_SESSION = data;
    } catch { throw new Error("invalid_cookie_file"); }
  }
  privacy.add(config.key,process.env.HB_WEB_HOST,...Object.values(creds),process.env.HTTP_PROXY,process.env.HTTPS_PROXY);
  const trace = new Trace(privacy);
  const timing = new TaskTiming();
  const {signal} = timing;
  const profile:string[] = JSON.parse(await readFile(join(lab,"windows-coding.args.json"),"utf8"));
  const cli = !offline && !creds.HB_DEEPSEEK_SEARCH_KEY?.trim() && !creds.TAVILY_API_KEY && process.env.HB_TAVILY_CLI !== "0";
  const packages = !offline && process.env.HB_PYPI !== "0" ? "pypi" : undefined;
  const {tempRoot,folder} = await outputFolder();
  try {
    const toolDeadline = timing.toolDeadline;
    return await withCourseTask({python, packages, toolDeadline}, async task=>{
      const {work, scratch} = task;
      const home = join(dirname(work),"private");
      await mkdir(home);
      const outputFile = join(home,"answer.txt");
      timing.phase = "skills";
      const {stdout} = await promisify(execFile)(python, ["-I","-B",join(lab,"skills/pack.py"),"--home",home,"--index"],
        {cwd:home,env:envFor(allowed),windowsHide:true,signal,timeout:12000});
      const catalog: SkillPreview[] = JSON.parse(stdout);
      timing.phase = "attachments";
      const attachments = await prepare(config.prompt,config.endpoint,privacy,work,python,signal);
      config.prompt = attachments.question;
      const limits = limitsFor(timing.workMs,config.prompt);
      timing.phase = "codex";
      const answer = await bridge(config, privacy, trace, signal, async (url,token)=>{
        const idleMs = Math.max(1000, timing.remainingMs());
        const provider = 'model_providers.course={name="Course",wire_api="course_chat",base_url=' +
          JSON.stringify(url) + ',env_key="CODEX_COURSE_API_KEY",stream_idle_timeout_ms='+idleMs+',stream_max_retries=0}';
        const args = ["exec",...profile,"--skip-git-repo-check","--ignore-rules","--ephemeral","--json",
          "-c",'model_provider="course"',"-c",provider,"-c",'cli_auth_credentials_store="ephemeral"',
          "-c","analytics.enabled=false","-c","check_for_update_on_startup=false",
          ...task.args, ...courseWebArgs({cli, calls:limits.calls, cookies:!!cookies.COURSE_WEB_SESSION,toolDeadline}),
          ...attachments.images.flatMap(img => ["--image",img]),"-o",outputFile,"-"];
        const env = {...envFor([...allowed,...networkEnv,"HB_WEB_HOST","PIP_CERT","HB_MEDIA_PYTHON"]),
          ...creds, ...cookies, CODEX_HOME:home, TEMP:scratch,TMP:scratch, CODEX_COURSE_API_KEY:token,
          CODEX_COURSE_LIMITS:JSON.stringify(limits),
          NO_PROXY:[process.env.NO_PROXY,"localhost","127.0.0.1","::1"].filter(Boolean).join(",")};
        await execute(args,work,env,attachments.full,signal);
        return await readFile(outputFile,"utf8");
      }, timing, catalog, limits);
      timing.phase = "export";
      return await exportResult(work,folder,answer,trace,privacy);
    });
  } catch (err) {
    timing.report();
    if (dirname(folder)===tempRoot && await realpath(folder)===folder)
      await rm(folder,{force:true,recursive:true,maxRetries:3});
    if (signal.aborted) throw new Error("task_timeout");
    throw err;
  } finally { timing.close(); }
}

async function main() {
  const data = await readBounded(process.stdin, 256*1024);
  const args:string[] = [];
  for (let p=0;p<data.length;) {
    const n=data.readUInt32LE(p);
    p+=4;
    check(p+n<=data.length,"argument_length");
    args.push(data.subarray(p,p+n).toString("utf8"));
    p+=n;
  }
  initializePath();
  if (args.length===1 && args[0]==="--check") {
    await selfCheck(args => solve(args,true));
    return;
  }
  const result = await solve(args);
  process.stdout.write("<hb_result>" + JSON.stringify(result).replaceAll("<","\\u003c") + "</hb_result>\n");
}
main().catch(e=>{
  const message = e instanceof Error && /^[a-z0-9_]{2,60}$/.test(e.message) ? e.message : "task_failed";
  process.stderr.write("CourseAgent: "+message+"\n");
  process.exitCode = 1;
});

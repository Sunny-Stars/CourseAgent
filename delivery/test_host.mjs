import {startHost} from "../交付/CourseAgent/lab/m5/web/host.ts";
import {spawn} from "node:child_process";
import {once} from "node:events";
const host=await startHost();
try{
  const env={...process.env,HB_WEB_HOST:host.endpoint};
  for(const k of ["DEEPSEEK_API_KEY","OPENAI_API_KEY","TAVILY_API_KEY","FIRECRAWL_API_KEY","HB_COOKIE_FILE","HB_DEEPSEEK_SEARCH_KEY"])delete env[k];
  const p=spawn("python",["-B","-X","utf8","check_skill_route.py"],{cwd:import.meta.dirname,stdio:"inherit",env});
  const [code]=await once(p,"exit");process.exitCode=code??1;
}finally{host.close();}

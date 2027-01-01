import { fileURLToPath } from "node:url";
import { networkEnv } from "./providers.ts";

// Return argv entries, not shell text. Each task must use a private fresh CODEX_HOME.
export function courseWebArgs(options: { cli?: boolean; calls?: number; cookies?: boolean; toolDeadline?: number } = {}) {
  const entry = fileURLToPath(new URL("./server.ts", import.meta.url));
  const env = ["HB_WEB_HOST", "TAVILY_API_KEY", "FIRECRAWL_API_KEY", "HB_DEEPSEEK_SEARCH_KEY"];
  const args = [entry];
  if (options.cli) args.push("--cli");
  if (options.calls) args.push("--calls=" + options.calls);
  if (options.toolDeadline) args.push("--until=" + options.toolDeadline);
  const config = [
    "command=" + JSON.stringify(process.execPath),
    "args=" + JSON.stringify(args),
    "cwd=" + JSON.stringify(import.meta.dirname),
    "env_vars=" + JSON.stringify([...env, ...networkEnv, "HB_MEDIA_PYTHON"].filter(k => process.env[k]?.trim())
      .concat(options.cookies ? ["COURSE_WEB_SESSION"] : [])),
    'enabled_tools=["web_search","fetch_url"]',
    "required=true", "startup_timeout_sec=15", "tool_timeout_sec=18",
  ];
  return [
    "-c", "mcp_servers.course_web={" + config.join(",") + "}",
    "-c", "shell_environment_policy.exclude=" +
      JSON.stringify([...env, "CODEX_COURSE_API_KEY", "CODEX_COURSE_LIMITS", "HB_MEDIA_PYTHON",
        "HB_COOKIE_FILE", "COURSE_WEB_SESSION", ...networkEnv]),
  ];
}

if (import.meta.main) console.log(JSON.stringify(courseWebArgs()));

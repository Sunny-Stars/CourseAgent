import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

export type PackageSource = "pypi" | { directory: string };
export interface TaskOptions {
  python?: string;
  packages?: PackageSource;
  toolDeadline?: number;
}

// A task is created by the launcher, never under a directory chosen by a model.
export async function withCourseTask<T>(options: TaskOptions, run: (task: {
  work: string; scratch: string; args: string[]; python: string; setupMs: number;
}) => Promise<T>): Promise<T> {
  const start = performance.now();
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "course-task-"));
  try {
    const work = join(root, "workspace");
    const scratch = join(work, "tmp");
    const store = join(root, "wheels");
    await mkdir(work);
    await mkdir(scratch);
    await mkdir(store);
    const { stdout } = await promisify(execFile)(options.python ?? "python",
      ["-I", "-S", "-B", join(import.meta.dirname, "init.py"), work],
      { cwd: import.meta.dirname, timeout: 30000, windowsHide: true, encoding: "utf8" });
    const { base, scripts, version } = JSON.parse(stdout);
    const values: Record<string, string> = {
      PATH: scripts + delimiter + process.env.PATH,
      VIRTUAL_ENV: dirname(scripts), PYTHONNOUSERSITE: "1", PYTHONUTF8: "1",
      PIP_NO_INDEX: "1", PIP_REQUIRE_VIRTUALENV: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1",
      PIP_CONFIG_FILE: process.platform === "win32" ? "nul" : "/dev/null",
      PIP_NO_CACHE_DIR: "1", TEMP: scratch, TMP: scratch,
    };
    const args: string[] = [];
    for (const [name, value] of Object.entries(values)) {
      args.push("-c", "shell_environment_policy.set." + name + "=" + JSON.stringify(value));
    }
    if (options.packages) {
      const source = options.packages === "pypi" ? "pypi" : await realpath(options.packages.directory);
      const params = [join(import.meta.dirname, "server.ts"), base, store, source];
      if (options.toolDeadline) params.push(String(options.toolDeadline));
      const config = [
        "command=" + JSON.stringify(process.execPath),
        "cwd=" + JSON.stringify(import.meta.dirname),
        "args=" + JSON.stringify(params),
        "env_vars=" + JSON.stringify(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE",
          "REQUESTS_CA_BUNDLE", "PIP_CERT"].filter(k => process.env[k])),
        'enabled_tools=["prepare_python_packages"]',
        // The caller opts into this specific download-only tool. Installation and
        // execution remain ordinary sandbox commands with the existing policy.
        'tools={prepare_python_packages={approval_mode="approve"}}',
        "required=true", "startup_timeout_sec=15", "tool_timeout_sec=28",
      ];
      args.push("-c", "mcp_servers.course_runtime={" + config.join(",") + "}");
    }
    return await run({ work, scratch, args, python: version, setupMs: Math.round(performance.now() - start) });
  } finally {
    // Only the exact directory allocated above is disposable. Do not follow a replaced root.
    if (dirname(root) !== parent || !basename(root).startsWith("course-task-") ||
        (await lstat(root)).isSymbolicLink() || await realpath(root) !== root) {
      throw new Error("unexpected task root");
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// JSON handshake for the Python verification harness. Keep the task alive until EOF.
if (import.meta.main) {
  const [mode, path] = process.argv.slice(2);
  let packages: PackageSource | undefined;
  if (mode === "--offline" && path) packages = { directory: resolve(path) };
  else if (mode === "--pypi") packages = "pypi";
  else if (mode) throw new Error("expected --offline <trusted wheel directory> or --pypi");
  await withCourseTask({ packages }, async task => {
    console.log(JSON.stringify(task));
    for await (const _chunk of process.stdin) { /* wait for the parent */ }
  });
}

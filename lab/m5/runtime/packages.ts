import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

// Input is data, never pip arguments, paths, URLs, editable projects or repository refs.
const requirement = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:==[0-9][a-z0-9._+]*)?$/i;
export const requestSchema = z.strictObject({
  packages: z.array(z.string().min(1).max(96).regex(requirement)).min(1).max(8),
});
function normalize(items: string[]) {
  const pins = new Map<string, string>();
  for (const spec of items) {
    const [name, version = ""] = spec.toLowerCase().split("==");
    const key = name.replace(/[-_.]+/g, "-");
    if (pins.has(key) && pins.get(key) !== version) return;
    pins.set(key, version);
  }
  return Array.from(pins, ([name, v]) => v ? name + "==" + v : name).sort();
}

type Wheel = { name: string; version: string; sha256: string; bytes: number };
type Result = { ok: false; error: string } |
  { ok: true; wheels: Wheel[]; install: string; source: "offline" | "pypi" };
type Config = { python: string; store: string; source: string; toolDeadline?: number };

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function downloadEnvironment(tmp: string) {
  const env: NodeJS.ProcessEnv = {
    TMP: tmp, TEMP: tmp, TMPDIR: tmp, HOME: tmp, USERPROFILE: tmp,
    PIP_CONFIG_FILE: process.platform === "win32" ? "nul" : "/dev/null",
  };
  for (const name of ["SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "SYSTEMDRIVE",
                      "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "PIP_CERT"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // The CLI adds loopback exceptions for its private relay. With no explicit
  // proxy, passing just this list suppresses urllib's Windows proxy discovery.
  if (process.platform === "win32" && !env.HTTP_PROXY && !env.HTTPS_PROXY &&
      env.NO_PROXY?.split(",").every(v => ["", "localhost", "127.0.0.1", "::1", "[::1]"].includes(v.trim().toLowerCase()))) {
    delete env.NO_PROXY;
  }
  return env;
}

export class WheelStore {
  private readonly config: Config;
  private readonly cache = new Map<string, Promise<Result>>();
  private attempts = 0;
  constructor(config: Config) { this.config = config; }

  async prepare(raw: unknown) {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, error: "invalid_packages" };
    const specs = normalize(parsed.data.packages);
    if (!specs) return { ok: false, error: "conflicting_versions" };
    const key = specs.join(" ");
    if (++this.attempts > 12) return { ok: false, error: "call_budget" };
    let pending = this.cache.get(key);
    const cached = !!pending;
    if (!pending) {
      if (this.cache.size >= 4) return { ok: false, error: "package_budget" };
      pending = this.download(specs).catch((): Result => ({ ok: false, error: "preparation_failed" }));
      this.cache.set(key, pending);
    }
    return { ...await pending, cached };
  }

  private async download(specs: string[]): Promise<Result> {
    const { python, store, source } = this.config;
    const left = this.config.toolDeadline === undefined ? Infinity : this.config.toolDeadline - Date.now();
    if (left < 1500) return {ok:false,error:"download_timeout"};
    const online = source === "pypi";
    const repository = online ? ["--index-url", "https://pypi.org/simple"] :
      ["--no-index", "--find-links", pathToFileURL(source).href];
    if (basename(store) !== "wheels" || await realpath(store) !== store) {
      return { ok: false, error: "unexpected_store" };
    }
    // Resolve from a host-owned empty directory. Never start Python or run a build
    // from the workspace here. Installation is a separate, sandboxed CLI call.
    const staging = await mkdtemp(join(store, "batch-"));
    const tmp = join(staging, "tmp");
    const dest = join(staging, "download");
    await mkdir(tmp);
    await mkdir(dest);
    let published = false;
    try {
      try {
        await promisify(execFile)(python, [
          "-I", "-B", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-cache-dir",
          "--no-input", "--timeout", "10", "--retries", "1", "download", "--only-binary=:all:",
          "--dest", dest, ...repository, ...specs,
        ], {
          cwd: staging, env: downloadEnvironment(tmp), timeout: Math.min(left,22000), maxBuffer: 256000,
          windowsHide: true, encoding: "utf8",
        });
      } catch (err) {
        const { killed, stderr } = err as { killed?: boolean; stderr?: string };
        if (killed) return { ok: false, error: "download_timeout" };
        if (/timed out|retrying|connection error|could not fetch|proxyerror/i.test(stderr ?? "")) {
          return { ok: false, error: "index_unavailable" };
        }
        if (/no matching distribution|could not find a version/i.test(stderr ?? "")) {
          return { ok: false, error: "no_compatible_wheel" };
        }
        return { ok: false, error: "resolution_failed" };
      }

      const files = (await readdir(dest)).sort();
      if (!files.length || files.length > 24) return { ok: false, error: "wheel_count" };
      const folder = basename(staging);
      const wheels: Wheel[] = [];
      const lines: string[] = [];
      let total = 0;
      for (const file of files) {
        const full = join(dest, file);
        const stat = await lstat(full);
        if (!/^[A-Za-z0-9_][a-zA-Z0-9_.+!-]*\.whl$/.test(file) || !stat.isFile() ||
            stat.isSymbolicLink() || (total += stat.size) > 100 * 1024 * 1024) {
          return { ok: false, error: "invalid_or_oversized_wheel" };
        }
        const [name, version] = file.split("-");
        const sha256 = await digest(full);
        wheels.push({ name, version, sha256, bytes: stat.size });
        lines.push("../wheels/" + folder + "/ready/" + file + " --hash=sha256:" + sha256);
      }
      await writeFile(join(dest, "install.txt"), lines.join("\n") + "\n", { flag: "wx" });
      await rename(dest, join(staging, "ready"));
      published = true;
      // The launcher removes the entire task after the CLI exits, including pip's
      // temporary build directories that Windows restricted tokens cannot remove.
      const install = "python -I -m pip --require-virtualenv --disable-pip-version-check --no-input --no-cache-dir -qq install " +
        "--no-clean --no-index --only-binary=:all: --no-deps --require-hashes -r ../wheels/" + folder + "/ready/install.txt";
      return { ok: true, source: online ? "pypi" : "offline", wheels, install };
    } finally {
      if (dirname(staging) === store && await realpath(staging) === staging) {
        await rm(published ? tmp : staging, { recursive: true, force: true, maxRetries: 2 });
      }
    }
  }
}

"""Assemble the portable x64 package from an explicit source list. No user credentials or profiles."""
from pathlib import Path
import argparse, hashlib, json, os, shutil, subprocess, sys, tempfile, urllib.request, zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = ROOT / "交付"
if os.environ.get("COURSE_CANDIDATE_BUILD") == "1":
    OUT = OUT / "候选版-证据核验"
elif os.environ.get("COURSE_CANDIDATE_BUILD") == "periods":
    OUT = OUT / "候选版-跨期核验"
APP = OUT / "CourseAgent"
CACHE = HERE / ".cache"
REPO = ROOT / "codex-dev"
RELEASE = REPO / "codex-rs/target/release"
PYTHON = "python.3.14.6.nupkg"
PINS = {
    PYTHON: "77271b5958f88608884998c27df6f8dd2fa59faf72614bc1e2ffd1d72a3336c3",
    "pillow-12.3.0-cp314-cp314-win_amd64.whl": "fdafc9cce40277e0f7a0feabce0ee50dd2fa1800f3b38015e51296b5e814048d",
    "pypdfium2-5.15.2-py3-none-win_amd64.whl": "74d1bace34fb01c660d0b64344d5a4b7d276942b7c6623c88ab59ea21c5acfbd",
}

def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def copy(src, dest):
    dest.parent.mkdir(exist_ok=True, parents=True)
    if not dest.is_file() or dest.stat().st_size != src.stat().st_size or sha(src) != sha(dest):
        shutil.copyfile(src, dest)

def command(*args, cwd=HERE):
    subprocess.run(list(map(str,args)), check=True, cwd=cwd)

def dependencies():
    CACHE.mkdir(exist_ok=True)
    nupkg = CACHE / PYTHON
    if not nupkg.exists():
        urllib.request.urlretrieve("https://api.nuget.org/v3-flatcontainer/python/3.14.6/" + PYTHON, nupkg)
    if not all((CACHE / n).is_file() for n in PINS):
        command(sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary=:all:", "--platform",
                "win_amd64", "--python-version", "314", "-d", CACHE, "Pillow==12.3.0", "pypdfium2==5.15.2")
    for name, digest in PINS.items():
        if sha(CACHE / name) != digest:
            raise ValueError("archive hash mismatch: " + name)
    python = APP / "python"
    with zipfile.ZipFile(nupkg) as z:
        for key in z.namelist():
            if not key.startswith("tools/") or key.endswith("/") or key.startswith(("tools/include/","tools/libs/")):
                continue
            dest = python / key[6:]
            if not dest.resolve().is_relative_to(python):
                raise ValueError("invalid archive")
            dest.parent.mkdir(exist_ok=True,parents=True)
            dest.write_bytes(z.read(key))
    command(python/"python.exe", "-I", "-B", "-m", "pip", "install", "--no-compile", "--disable-pip-version-check",
            "--no-deps", "--no-index", "--find-links", CACHE, "--force-reinstall",
            "pillow==12.3.0", "pypdfium2==5.15.2")
    node = Path(shutil.which("node")).resolve()
    copy(node, APP/"bin/node.exe")
    copy(node.parent/"LICENSE", APP/"licenses/node.txt")
    for name in ("package.json","package-lock.json"):
        copy(HERE/name, APP/name)
    command(shutil.which("npm.cmd"), "ci", "--omit=dev","--ignore-scripts","--no-fund","--no-audit","--prefer-offline",cwd=APP)

def trim_build_files():
    # Only generated files from these specific dependencies, never user input.
    for name in ["agent.pdb", "python/Scripts/pypdfium2.exe",
                 "python/Lib/site-packages/pillow-12.3.0.dist-info/direct_url.json",
                 "python/Lib/site-packages/pypdfium2-5.15.2.dist-info/direct_url.json"]:
        target=APP/name
        if target.resolve().is_relative_to(APP) and target.is_file():
            target.unlink()
    for log in (APP/"node_modules").rglob(".turbo/turbo-build.log"):
        if log.resolve().is_relative_to(APP): log.unlink()

def stage():
    for name in ["codex.exe","codex-command-runner.exe","codex-windows-sandbox-service.exe","codex-windows-sandbox-setup.exe"]:
        copy(RELEASE/name, APP/"bin"/name)
    for name in ["LICENSE","NOTICE"]:
        copy(REPO/name, APP/"licenses"/("codex-"+name+".txt"))
    for path in (HERE/"src").glob("*.ts"):
        copy(path,APP/"app/src"/path.name)
    lab = ROOT/"lab/m5"
    for src in [lab/"web/crawl_text.py", *(lab/"web/crawl4ai_html2text").glob("*.py")]:
        copy(src,APP/src.relative_to(ROOT))
    for d, files in {"web": "host.ts server.ts mcp.ts browser.ts retrieval.ts net.ts launch.ts media.py providers.ts session.ts metadata.ts",
                     "runtime": "task.ts init.py server.ts packages.ts",
                     "skills": "pack.py skills.lock.json"}.items():
        for name in files.split():
            copy(lab/d/name, APP/"lab/m5"/d/name)
    for d, suffix in (("catalog","*.md"),("licenses","*.txt")):
        for src in (lab/"skills"/d).rglob(suffix):
            copy(src,APP/src.relative_to(ROOT))
    copy(lab/"windows-coding.args.json", APP/"lab/m5/windows-coding.args.json")
    if (HERE/"USAGE.md").exists():
        copy(HERE/"USAGE.md",APP/"README.md")
    copy(HERE/"web-terminal.cmd",APP/"联网终端.cmd")
    copy(HERE/"trace_report.py",APP/"tools/trace_report.py")
    (APP/"自检.cmd").write_bytes(b'@echo off\r\n"%~dp0agent.exe" --check\r\nif errorlevel 1 (echo Check failed. & pause & exit /b 1)\r\npause\r\n')
    (APP/"REVISION.txt").write_text(subprocess.check_output(
        ["git","-C",REPO,"rev-parse","HEAD"],text=True).strip() + " + course adapter, local changes\n",encoding="ascii")
    rustc=Path.home()/".cargo/bin/rustc.exe"
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        exe=Path(tmp)/"agent.exe"
        command(rustc,"--edition=2024","-C","opt-level=s","-C","debuginfo=0","-C","strip=symbols",
                "-C","link-arg=/DEBUG:NONE",HERE/"src/launcher.rs","-o",exe)
        copy(exe, APP/"agent.exe")
    trim_build_files()

def archive():
    manifest=APP/"SHA256SUMS"
    files=sorted(x for x in APP.rglob("*") if x.is_file() and x!=manifest)
    for path in files:
        rel=path.relative_to(APP)
        if not path.resolve().is_relative_to(APP) or path.is_symlink() or rel.name in {
            ".env","auth.json","session.bin","trace.jsonl","deepseek.json","agent.py"}:
            raise ValueError("unexpected file " + str(rel))
    manifest.write_text("".join(sha(x)+"  "+x.relative_to(APP).as_posix()+"\n" for x in files),encoding="utf-8")
    zipname=OUT/"CourseAgent-Windows-x64.zip"
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        dest=Path(tmp)/zipname.name
        with zipfile.ZipFile(dest,"w",zipfile.ZIP_DEFLATED,compresslevel=5) as z:
            for path in files+[manifest]: z.write(path,path.relative_to(OUT))
        with zipfile.ZipFile(dest) as z:
            if z.testzip(): raise ValueError("bad ZIP")
        dest.replace(zipname)
    (OUT/"SHA256SUMS").write_text(f"{sha(zipname)}  {zipname.name}\n",encoding="ascii")
    print("Archive",zipname,zipname.stat().st_size,sha(zipname))

if __name__=="__main__":
    arg=argparse.ArgumentParser()
    arg.add_argument("action",choices=["deps","stage","zip","all"])
    mode=arg.parse_args().action
    OUT.mkdir(exist_ok=True)
    APP.mkdir(exist_ok=True)
    if APP.resolve()!=APP or OUT.resolve()!=OUT: raise ValueError("unexpected output path")
    if mode in ("deps","all"): dependencies()
    if mode in ("stage","all"): stage()
    if mode in ("zip","all"): archive()

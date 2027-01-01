"""Unpack to a fresh CJK path, check file hashes, then exercise a restricted PATH."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import zipfile
from build import OUT, HERE, sha

def verify():
    archive=OUT/"CourseAgent-Windows-x64.zip"
    if sha(archive)!=(OUT/"SHA256SUMS").read_text("ascii").split()[0]:
        raise ValueError("ZIP digest")
    target=OUT/("临时 解压-"+secrets.token_hex(8))
    target.mkdir()
    try:
        with zipfile.ZipFile(archive) as z:
            names=z.namelist()
            for name in names:
                if not name.startswith("CourseAgent/") or ".." in name or "\\" in name or ":" in name:
                    raise ValueError("unsafe archive path")
            if len(names)!=len(set(x.casefold() for x in names)):raise ValueError("duplicate archive name")
            z.extractall(target)
        app=target/"CourseAgent"
        entries=(app/"SHA256SUMS").read_text("utf8").splitlines()
        if len(names)!=len(entries)+1:raise ValueError("extra files")
        for line in entries:
            digest,relative=line.split("  ",1)
            if sha(app / relative)!=digest:raise ValueError("bad file "+relative)
        env={k:v for k,v in os.environ.items() if k.upper() in ("WINDIR","SYSTEMROOT","COMSPEC","USERPROFILE",
          "PROGRAMFILES","PROGRAMDATA","SYSTEMDRIVE","USERDOMAIN","USERNAME","APPDATA","LOCALAPPDATA",
          "TEMP","TMP","PATHEXT","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE","PUBLIC")}
        sys32=Path(env["SYSTEMROOT"])/"System32"
        env["PATH"]=os.pathsep.join([str(sys32),str(sys32/"WindowsPowerShell/v1.0"),str(sys32/"Wbem"),env["SYSTEMROOT"]])
        blank=target/"空 目录"
        blank.mkdir()
        r=subprocess.run([app/"agent.exe","--check"],cwd=blank,env=env,timeout=75,capture_output=True)
        if r.returncode or list(blank.iterdir()):
            raise ValueError("self-check "+str(r.returncode)+" "+r.stderr.decode("utf8","replace")[:120])
        trace=Path(r.stdout.decode("utf8").splitlines()[-1].split(" ",1)[1].strip())
        if not trace.is_file(): raise ValueError("missing trace")
        cli=[app/"python/python.exe","-I","-B",app/"tools/trace_report.py",trace,HERE/"reports/selfcheck.html"]
        subprocess.run(cli,cwd=blank,env=env,check=True,timeout=10)
        report=dict(zip_sha256=sha(archive),verified_files=len(entries),clean_path=True,
                    trace_viewer=True,bytes=archive.stat().st_size,exe_sha256=sha(app/"agent.exe"))
        print(report)
        (HERE/"reports/extracted.json").write_text(json.dumps(report,indent=2)+"\n",encoding="utf8")
    finally:
        if target.resolve()==target and target.parent==OUT and target.name.startswith("临时 解压-"):
            shutil.rmtree(target)
if __name__=="__main__": verify()

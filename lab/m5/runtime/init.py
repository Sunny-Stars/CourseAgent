"""Run once via the trusted system interpreter, before the workspace receives any task files."""
import ensurepip
import json
from pathlib import Path
import sys
import sysconfig
import venv

work = Path(sys.argv[1]).resolve(strict=True)
root = work / ".venv"
root.mkdir()  # refuse to reuse an existing environment
venv.EnvBuilder(with_pip=False, symlinks=False).create(root)
scripts = root / ("Scripts" if sys.platform == "win32" else "bin")
site = Path(sysconfig.get_path("purelib", "venv", vars={"base": str(root), "platbase": str(root)}))
if not site.resolve().is_relative_to(root) or not site.is_dir():
    raise RuntimeError("unexpected venv site directory")
# Python imports pip from its own bundled wheel only when python -m pip is requested.
# No user site, global site-packages, pip self-update or installation into the base interpreter.
wheel = Path(ensurepip.__file__).parent / "_bundled" / f"pip-{ensurepip.version()}-py3-none-any.whl"
if wheel.is_file():
    (site / "course-pip.pth").write_text(str(wheel.resolve()) + "\n", encoding="utf-8")
else:
    import subprocess
    subprocess.run([scripts / "python", "-I", "-m", "ensurepip"], check=True, stdout=sys.stderr)
print(json.dumps(dict(base=sys.executable, scripts=str(scripts), version=sys.version.split()[0])))

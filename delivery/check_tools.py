"""Run the native MCP and skill suites against the exact packaged Codex."""
import os
import subprocess
import sys

from build import HERE, ROOT


if __name__ == "__main__":
    for suite in ("skills", "web", "runtime"):
        subprocess.run(
            [sys.executable, "-B", "-X", "utf8", ROOT / f"lab/m5/{suite}/verify_{suite}.py",
             "--report", HERE / f"reports/{suite}-regression.json"],
            cwd=ROOT, env={**os.environ, "HB_VERIFY_RELEASE": "1"}, check=True,
        )

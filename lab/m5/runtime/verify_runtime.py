"""M5.4. Exercise the course CLI with disposable Python dependencies and a local gateway."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE.parent / "skills")]
import pack
import verify_coding as coding
from verify_coding import require, tool

PREPARE = "prepare_python_packages"


def make_wheel(directory, name, code, requires=""):
    """Build a deterministic pure-Python test wheel without invoking setuptools."""
    dist = f"{name}-1.0.dist-info"
    files = {
        name + ".py": code,
        dist + "/METADATA": f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0\n{requires}\n",
        dist + "/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    records = []
    with zipfile.ZipFile(directory / f"{name}-1.0-py3-none-any.whl", "w") as archive:
        for filename, text in files.items():
            data = text.encode()
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
            records.append(f"{filename},sha256={digest},{len(data)}")
            archive.writestr(zipfile.ZipInfo(filename), data)
        archive.writestr(zipfile.ZipInfo(dist + "/RECORD"),
                         "\n".join(records + [dist + "/RECORD,,"]) + "\n")


@contextmanager
def task(mode):
    with subprocess.Popen(["node", HERE / "task.ts", *mode], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as proc:
        try:
            config = json.loads(proc.stdout.readline())
            yield config
        finally:
            proc.stdin.close()
            require(proc.wait(timeout=20) == 0, "launcher failed to clean its workspace")
    require(not Path(config["work"]).parent.exists(), "temporary task data still present")


def command(cmd):
    return tool("exec_command", cmd=cmd, yield_time_ms=10000)


def package_result(s, reply):
    data = json.loads(reply.split("Output:\n")[-1])
    require("elapsed_ms" in data, "missing timing")
    s.prepared.append({k: v for k, v in data.items() if k != "install"})
    if data["ok"]:
        require(data["source"] == ("pypi" if s.case == "pypi" else "offline"), "wrong source")
        require("--no-index" in data["install"] and "--require-hashes" in data["install"]
                and "--require-virtualenv" in data["install"], "unguarded installation")
        folder = (s.folder / data["install"].split("-r ")[1]).resolve().parent
        require(folder.is_relative_to(s.folder.parent / "wheels"), "wheel store escaped")
        for record in data["wheels"]:
            file, = folder.glob(record["name"] + "-*.whl")
            require(hashlib.sha256(file.read_bytes()).hexdigest() == record["sha256"], "bad digest")
        if s.case == "tamper":
            # A host-side test fault, after the manifest was generated.
            file.write_bytes(file.read_bytes() + b"broken")
    return data


def check_command(reply, code, contains=""):
    require(f"Process exited with code {code}" in reply and contains in reply,
            "unexpected command result: " + reply[-360:])


def next_action(s, n, reply):
    name = s.module
    if s.case == "program":
        if n == 0:
            return tool("apply_patch", patch="*** Begin Patch\n*** Add File: report.py\n"
                        f"+from {name} import weighted\n"
                        "+from pathlib import Path\n"
                        "+rows = Path('values.csv').read_text(encoding='utf-8').splitlines()\n"
                        "+print('TOTAL', weighted(rows))\n*** End Patch")
        if n == 1:
            require((s.folder / "report.py").exists(), "no generated program")
            s.note("1. apply_patch 在临时工作区创建了 report.py，输入为随机生成的 CSV。")
            return command("python -I report.py")
        if n == 2:
            check_command(reply, 1, f"No module named '{name}'")
            s.note("2. 执行失败，当前虚拟环境缺少 " + name + "。")
            return tool(PREPARE, packages=[name + "==1.0"])
        if n == 3:
            data = package_result(s, reply)
            require(len(data.get("wheels", [])) == 2 and not data["cached"],
                    "missing direct or transitive dependency: " + str(data.get("error")))
            s.note("3. 一次请求解析出主包和间接依赖，共 2 个 wheel，生成 SHA-256 清单。")
            return command(data["install"])
        if n == 4:
            check_command(reply, 0)
            s.note("4. 受限终端执行带哈希校验的离线安装，退出码 0。")
            return command("python -I report.py")
        if n == 5:
            check_command(reply, 0, "TOTAL " + str(s.expected))
            s.note(f"5. 重跑得到合计 {s.expected}，与独立计算结果一致。")
            s.answer = str(s.expected)
    elif s.case in ("cached", "tamper", "pypi"):
        if not n:
            return tool(PREPARE, packages=["packaging==25.0" if s.case == "pypi" else name])
        if n == 1:
            data = package_result(s, reply)
            require(data["ok"], "cannot prepare: " + str(data.get("error")))
            if s.case == "cached":
                return tool(PREPARE, packages=[name.upper().replace("_", "-"), name])
            return command(data["install"])
        if s.case == "cached":
            data = package_result(s, reply)
            require(data["cached"] and data["wheels"] == s.prepared[0]["wheels"], "no reuse")
        elif s.case == "tamper":
            check_command(reply, 1, "HASHES")
        elif n == 2:
            check_command(reply, 0)
            return command('python -I -c "import sys,packaging; from pathlib import Path; '
                           'assert Path(packaging.__file__).is_relative_to(sys.prefix); print(packaging.__version__)"')
        else:
            check_command(reply, 0, "25.0")
    elif s.case in ("invalid", "missing"):
        if not n:
            return tool(PREPARE, packages=["--extra-index-url" if s.case == "invalid" else "does-not-exist"])
        data = package_result(s, reply)
        require(not data["ok"] and data["error"] == (
            "invalid_packages" if s.case == "invalid" else "no_compatible_wheel"), "incorrect rejection")
    elif s.case in ("fresh", "combined"):
        if not n:
            return command("python -I check_env.py")
        check_command(reply, 0, "FRESH_AND_ISOLATED")
    return None


def exercise(s, body):
    names = {t["function"]["name"] for t in body["tools"]}
    require((PREPARE in names) == (s.case != "fresh"), "wrong package exposure")
    require(("fetch_url" in names) == (s.case == "combined"), "web tool config conflict")
    require("skills_read" in names and "exec_command" in names, "original tools lost")
    history = body["messages"]
    calls = [c for m in history for c in m.get("tool_calls", [])]
    replies = [m for m in history if m["role"] == "tool"]
    require(calls == s.calls and [r["tool_call_id"] for r in replies] == [c["id"] for c in calls]
            and replies[:len(s.replies)] == s.replies, "call IDs or arguments changed")
    s.replies = replies
    reply = replies[-1]["content"] if replies else ""
    pending = re.search(r"Process running with session ID (\d+)", reply)
    if pending:
        require(len(calls) < 12, "too many command polls")
        s.partial += reply.partition("Output:\n")[2]
        action = tool("write_stdin", session_id=int(pending[1]), chars="", yield_time_ms=10000)
    else:
        if s.partial:
            reply = s.partial + "\n" + reply
            s.partial = ""
        action = next_action(s, sum(c["function"]["name"] != "write_stdin" for c in calls), reply)
    if action:
        s.calls.append(action)
        msg = dict(role="assistant", content=None, tool_calls=[action])
    else:
        msg = dict(role="assistant", content=s.answer)
    return {"choices": [{"message": msg, "finish_reason": "tool_calls" if action else "stop"}]}


def run(case, module, demo=False):
    with tempfile.TemporaryDirectory(prefix="runtime-private-") as private, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), coding.Gateway) as s:
        home, repo = Path(private) / "home", Path(private) / "离线 wheel"
        home.mkdir()
        repo.mkdir()
        pack.stage(home)
        helper = "factor_" + secrets.token_hex(4)
        make_wheel(repo, helper, "def product(a, b): return int(a) * int(b)\n")
        make_wheel(repo, module, f"from {helper} import product\n"
                   "def weighted(rows): return sum(product(*row.split(',')) for row in rows)\n",
                   f"Requires-Dist: {helper}==1.0\n")
        s.case, s.module, s.exercise = case, module, exercise
        s.calls, s.replies, s.prepared, s.errors = [], [], [], []
        s.partial = ""
        s.note = print if demo else lambda _: None
        s.key, s.answer = secrets.token_hex(17), "OK"
        mode = ["--offline", repo] if case != "fresh" else []
        if case == "pypi":
            mode = ["--pypi"]
        with task(mode) as config:
            s.folder = Path(config["work"])
            s.note(f"临时 Python {config['python']} 环境已创建，耗时 {config['setupMs']} 毫秒。")
            rows = [(secrets.randbelow(15) + 1, 7), (5, 4), (3, 0)]
            s.expected = sum(a * b for a, b in rows)
            (s.folder / "values.csv").write_text("".join(f"{a},{b}\n" for a, b in rows), encoding="utf-8")
            if case in ("combined", "fresh"):
                (s.folder / "check_env.py").write_text(f"""import os, sys, importlib.util, site
from pathlib import Path
assert Path(sys.prefix).resolve() == (Path.cwd() / ".venv").resolve()
assert sys.prefix != sys.base_prefix and not site.ENABLE_USER_SITE
assert not Path("report.py").exists() and importlib.util.find_spec("{module}") is None
assert os.environ.get("PIP_NO_INDEX") == "1"
assert not any(k in os.environ for k in ("CODEX_COURSE_API_KEY","M5_TEST_TOKEN","TAVILY_API_KEY","FIRECRAWL_API_KEY"))
try:
    Path("../wheels/unexpected").write_text("no")
except PermissionError:
    print("FRESH_AND_ISOLATED")
else:
    raise AssertionError("shell can modify wheel store")
""", encoding="utf-8")
            if case == "combined":
                env = {k: v for k, v in os.environ.items() if k.upper() not in
                       ("TAVILY_API_KEY", "FIRECRAWL_API_KEY")}
                config["args"].extend(json.loads(subprocess.check_output(
                    ["node", HERE.parent / "web/launch.ts"], env=env)))
            code, _, answer, events, commands, edits = coding.launch(
                s, home, Path(config["scratch"]), "编写脚本计算 CSV 的加权合计，运行并验证结果。",
                extra_args=config["args"])
            require(code == 0 and answer == s.answer, "CLI did not complete")
            target = {
                "program": [1, 0, 0], "pypi": [0, 0], "tamper": [1], "fresh": [0], "combined": [0],
            }.get(case, [])
            require(commands == [("completed" if k == 0 else "failed", k) for k in target],
                    "unexpected command statuses")
            require(edits == (["completed"] if case == "program" else []), "unexpected edits")
            items = [e["item"] for e in events if e["type"] == "item.completed"
                     and e["item"]["type"] == "mcp_tool_call"]
            require([i["status"] for i in items] == [
                "completed" if p["ok"] else "failed" for p in s.prepared], "MCP status mismatch")
            require(not (s.folder.parent / "wheels/unexpected").exists(), "write outside workspace")
        s.note("6. 已核对调用 ID、命令退出码，并确认临时工作区、虚拟环境和依赖目录均已清理。")
        return dict(case=case, setup_ms=config["setupMs"], python=config["python"], cleaned=True,
                    tools=[c["function"]["name"] for c in s.calls], calls=[c["id"] for c in s.calls],
                    replies=[r["tool_call_id"] for r in s.replies], commands=commands,
                    packages=s.prepared, edits=edits, exit=code)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    opts = parser.add_mutually_exclusive_group()
    opts.add_argument("--demo", action="store_true")
    opts.add_argument("--pypi", action="store_true", help="download packaging==25.0 from public PyPI")
    parser.add_argument("--report", type=Path, help="separate regression report")
    args = parser.parse_args()
    module_name = "metrics_" + secrets.token_hex(4)
    if args.demo:
        print("本地演示 | 模拟网关决定步骤，真实执行 CLI、pip、Python 和代码补丁。")
        run("program", module_name, True)
    else:
        scenarios = ["pypi"] if args.pypi else [
            "program", "fresh", "combined", "cached", "invalid", "missing", "tamper"]
        reports = []
        for name in scenarios:
            report = run(name, module_name)
            reports.append(report)
            print("PASS", name, report["commands"], "cleaned", report["cleaned"], flush=True)
        with coding.EXE.open("rb") as binary:
            sha = hashlib.file_digest(binary, "sha256").hexdigest()
        output = args.report or HERE / ("pypi.json" if args.pypi else "evidence.json")
        output.write_text(json.dumps(dict(binary_sha256=sha, cases=reports), indent=2) + "\n", encoding="utf-8")

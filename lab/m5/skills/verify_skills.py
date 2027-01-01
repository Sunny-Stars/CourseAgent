"""M5.2. Local scripted course gateway, real Codex skills, patches and commands."""
import argparse
import hashlib
import http.server
import json
from pathlib import Path
import secrets
import shutil
import sys
import tempfile

import pack

sys.path.insert(0, str(pack.HERE.parent))
import verify_coding as coding
from verify_coding import require, tool

TDD = "tdd"
DEBUG = "systematic-debugging"
VERIFY = "verification-before-completion"
DENY = {"traversal": "invalid skill arguments", "script": "invalid skill arguments",
        "override": "invalid skill arguments", "install": "undeclared tool",
        "disabled": "undeclared tool"}


def read(package, **kwargs):
    return tool("skills_read", package=package, **kwargs)


def plan(s):
    # The fixture chooses actions. No question matching or skill names in Rust.
    discover = tool("skills_list")
    return {
        "workflow": [discover, read(TDD), read(TDD, resource="tests.md"),
                     tool("exec_command", cmd=coding.RUN_TEST), read(DEBUG),
                     tool("apply_patch", patch=coding.FIX), read(VERIFY),
                     tool("exec_command", cmd=coding.RUN_TEST)],
        "subset": [discover, read(DEBUG), read(TDD)],
        "unused": [],
        "empty": [],
        "new_package": [discover, read(s.generated)],
        "read_only": [read(TDD), tool("apply_patch", patch=coding.FIX)],
        "missing_resource": [read(TDD, resource="missing.md")],
        "traversal": [read(TDD, resource="../systematic-debugging/SKILL.md")],
        "script": [read(DEBUG, resource="find-polluter.sh")],
        "override": [read(DEBUG, authority={"kind": "host"})],
        "install": [tool("skills_install", package="foreign")],
        "disabled": [discover],
    }[s.case]


def note(s, label):
    if s.demo:
        print(f"{len(s.replies)}. {label}", flush=True)


def check_result(s, action, text):
    func = action["function"]
    args = json.loads(func["arguments"])
    name = func["name"]
    if name == "skills_list":
        listing = json.loads(text)
        entries = listing["skills"]
        require(sorted(e["package"] for e in entries) == sorted(s.names)
                and all(e["description"] and e["main_resource"] == "SKILL.md" for e in entries)
                and not listing["next_cursor"], "unexpected skill list")
        note(s, "查询可用技能的说明，目录中有 " + "、".join(e["name"] for e in entries))
    elif name == "skills_read":
        pkg, filename = args["package"], args.get("resource", "SKILL.md")
        if pkg not in s.names:
            require("skill package is not available" in text, "hidden package was accessible")
            return
        if s.case == "missing_resource":
            require("failed to read skill resource" in text, "missing resource unexpectedly read")
            return
        page = json.loads(text)
        expected = (s.home / pack.ROOT / pkg / filename).read_text("utf-8")
        require(set(page) == {"resource", "contents", "next_cursor"}
                and page["resource"] == filename and not page["next_cursor"]
                and page["contents"].replace("\r\n", "\n") == expected, "wrong skill page or local path exposed")
        s.loaded.add((pkg, filename))
        note(s, f"按需读取 {pkg}/{filename}，正文与本地文件一致")
    elif name == "apply_patch":
        source = (s.folder / "totals.py").read_text("utf-8")
        if s.case == "read_only":
            require("values[:-1]" in source, "skill escalated write rights")
        else:
            require("return sum(values)" in source, "repair not applied")
            note(s, "执行 apply_patch，已修复漏加末项的问题")
    elif name == "exec_command":
        if len(s.replies) == 4:
            require("Process exited with code 1" in text and s.failure in text, "failure missing")
            note(s, "Python 测试确实失败，退出码 1，实际回传 " + s.failure)
        else:
            require("Process exited with code 0" in text and "VERIFIED " + s.nonce in text,
                    "successful retest missing")
            note(s, "同一组测试已通过，退出码 0")


def exercise(s, body):
    s.requests += 1
    tools = {f["function"]["name"] for f in body.get("tools", [])}
    expected = {"skills_list", "skills_read"} if s.names else set()
    require(tools == {"exec_command", "write_stdin", "apply_patch", "view_image"} | expected,
            "unexpected tools or skill privileges")
    history = body["messages"]
    calls = [c for m in history for c in m.get("tool_calls", [])]
    replies = [m for m in history if m["role"] == "tool"]
    require(calls == s.steps[:len(calls)] and len(calls) == s.requests - 1
            and [t["tool_call_id"] for t in replies] == [c["id"] for c in calls]
            and replies[:len(s.replies)] == s.replies, "changed arguments, IDs or results")
    s.replies = replies
    raw = json.dumps(body, ensure_ascii=False)
    require("foreign-user" not in raw and "foreign-repo" not in raw and s.poison not in raw,
            "untrusted skill in request")
    if replies:
        check_result(s, calls[-1], replies[-1]["content"])
    for key, marker in s.markers.items():
        if key not in s.loaded:
            require(marker not in raw, f"eagerly loaded {key}")
    if len(calls) < len(s.steps):
        action = s.steps[len(calls)]
        msg = dict(role="assistant", content=None, tool_calls=[action])
        finish = "tool_calls"
    else:
        msg, finish = dict(role="assistant", content=s.answer), "stop"
    return {"choices": [{"message": msg, "finish_reason": finish}]}


def fixture(root, name, text):
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: Inspect the local test fixture for {name}.\n---\n# {text}\n",
        encoding="utf-8")


def run(case, demo=False):
    with coding.workspace() as root, tempfile.TemporaryDirectory(prefix="m52-") as private, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), coding.Gateway) as s:
        s.folder, s.home = root / "编程 工作区", Path(private) / "home"
        scratch = s.folder / "tmp"
        scratch.mkdir(parents=True)
        s.home.mkdir()
        s.case, s.exercise, s.demo = case, exercise, demo
        s.errors, s.replies, s.requests, s.loaded = [], [], 0, set()
        s.key, s.nonce, s.poison = secrets.token_hex(18), secrets.token_hex(7), secrets.token_hex(11)
        s.generated = "local-" + secrets.token_hex(6)
        s.answer = "本地验证完成 " + s.nonce
        selection = {"subset": [DEBUG], "empty": [], "disabled": [], "new_package": []}
        s.names = pack.stage(s.home, selection.get(case))
        if case == "new_package":
            # Test native discovery with a random package the adapter could not know.
            fixture(s.home / pack.ROOT, s.generated, "New local fixture " + s.nonce)
            s.names.append(s.generated)
        fixture(s.home / "skills", "foreign-user", s.poison)
        fixture(s.folder / ".agents/skills", "foreign-repo", s.poison)
        fixture(s.folder / ".agents/skills", TDD, s.poison)
        s.markers = {(file.parent.name, file.name):
                     next(line for line in file.read_text("utf-8").splitlines() if line.startswith("# "))
                     for file in (s.home / pack.ROOT).glob("*/*.md")}
        s.steps = plan(s)
        last = secrets.randbelow(99) + 1
        s.failure = f"MISMATCH {10 + last} 10"
        tests = coding.CHECKS.format(examples=[([10, last], 10 + last), ([], 0), ([7, -3, -4], 0),
                                              ([0], 0), ([-5], -5)], nonce=s.nonce)
        (s.folder / "check_totals.py").write_text(tests, encoding="utf-8")
        (s.folder / "totals.py").write_text("def total(values):\n    return sum(values[:-1])\n",
                                            encoding="utf-8")
        if demo:
            print("本地演示 | 模拟网关决定调用顺序，实训版 Codex 执行技能读取、命令和补丁。")
        code, output, answer, events, commands, edits = coding.launch(
            s, s.home, scratch, "请找出合计函数的问题，修复并运行测试。" if case == "workflow" else "检查当前任务。")
        require((s.folder / "check_totals.py").read_text("utf-8") == tests, "tests modified")
        if case in DENY:
            require(code and DENY[case] in output and not answer and s.requests == 1,
                    "expected request rejection")
        else:
            require(not code and answer == s.answer and s.requests == len(s.steps) + 1
                    and sum(e["type"] == "turn.completed" for e in events) == 1, "CLI did not finish")
        if case == "workflow":
            require(commands == [("failed", 1), ("completed", 0)] and edits == ["completed"],
                    "missing edit or command events")
            if demo:
                print("已核对全部 8 次工具调用的 ID、原始参数和回传顺序。未使用真实模型或提交成绩。")
        elif case == "read_only":
            require(edits == ["failed"] and not commands, "expected a rejected edit")
        else:
            require(not edits and not commands, "unexpected edit or command")
        return dict(case=case, packages=s.names, requests=s.requests, cli_exit=code, commands=commands,
                    edits=edits, expected_rejection=DENY.get(case), loaded=sorted(s.loaded),
                    calls=[dict(id=t["id"], tool=t["function"]["name"]) for t in s.steps],
                    replies=[m["tool_call_id"] for m in s.replies])


def check_pack():
    def reject(fn, reason, error=ValueError):
        try:
            fn()
        except error:
            return
        raise AssertionError(reason)

    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        reject(lambda: pack.stage(base, ["../other"]), "unlisted package accepted")
        require(not (base / pack.ROOT).exists(), "published invalid selection")
        pack.stage(base, [TDD])
        reject(lambda: pack.stage(base), "existing home reused", FileExistsError)
        for name in ("catalog", "licenses"):
            shutil.copytree(pack.HERE / name, base / name)
        lock = base / "skills.lock.json"
        shutil.copyfile(pack.HERE / lock.name, lock)
        pack.collect(base=base)
        path = base / "catalog" / TDD / "SKILL.md"
        path.write_bytes(path.read_bytes() + b"tampered")
        reject(lambda: pack.collect(base=base), "altered file accepted")
        shutil.copyfile(pack.HERE / "catalog" / TDD / "SKILL.md", path)
        data = json.loads(lock.read_text("utf-8"))
        files = data["packages"][TDD]["files"]
        files["../escape.md"] = files["SKILL.md"]
        lock.write_text(json.dumps(data), encoding="utf-8")
        reject(lambda: pack.collect(base=base), "invalid resource accepted")
    return ["unknown_package", "existing_home", "checksum", "manifest_path"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--demo", action="store_true")
    group.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.demo:
        run("workflow", demo=True)
    else:
        checks = check_pack()
        print("PASS pack", *checks)
        reports = []
        for name in ("workflow", "subset", "unused", "empty", "new_package", "read_only",
                     "missing_resource", *DENY):
            report = run(name)
            reports.append(report)
            print("PASS", name, "requests", report["requests"], "exit", report["cli_exit"], flush=True)
        with coding.EXE.open("rb") as binary:
            digest = hashlib.file_digest(binary, "sha256").hexdigest()
        evidence = dict(binary_sha256=digest, pack_checks=checks, cases=reports)
        (args.report or pack.HERE / "evidence.json").write_text(
            json.dumps(evidence, indent=2) + "\n", encoding="utf-8")

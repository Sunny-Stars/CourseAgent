"""Drive the real course CLI with a local gateway. Test providers are offline by default."""
import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE.parent / "skills")]
import pack
import verify_coding as coding
from verify_coding import tool, require

SITE = "https://docs.example.test"
PUBLIC = "https://example.org/"
CREDENTIALS = ["TAVILY_API_KEY", "FIRECRAWL_API_KEY"]


def arguments(use_fixture, keys):
    env = {k: v for k, v in os.environ.items() if k.upper() not in CREDENTIALS}
    env.update(keys)
    raw = subprocess.check_output(["node", HERE / "launch.ts"], env=env, timeout=10)
    require(not any(key.encode() in raw for key in keys.values()), "credential in argv")
    argv = json.loads(raw)
    if use_fixture:
        # Change the executable script in this test only. Keep all production config flags.
        production = json.dumps(str(HERE / "server.ts"), ensure_ascii=False)
        test = json.dumps(str(HERE / "tests/fixture-server.ts"), ensure_ascii=False)
        require(production in argv[1], "unknown MCP launch configuration")
        argv[1] = argv[1].replace(production, test)
    return argv


def actions(case):
    def fetch(path, **kwargs):
        return tool("fetch_url", url=SITE + path, **kwargs)
    return {
        "research": [[tool("skills_read", package="research")],
                     [tool("web_search", query="统计表 公开资料")],
                     [fetch("/start"), fetch("/stats")]],
        "cached": [[fetch("/report")], [fetch("/report#section")]],
        "firecrawl": [[fetch("/report", mode="firecrawl")]],
        "denied": [[fetch("/challenge"), fetch("/private")]],
        "invalid": [[fetch("/report", headers={"X-Invalid": "x"})]],
        "no_keys": [[tool("fetch_url", url="file:///blocked")]],
        "credentials": [[tool("exec_command", cmd=(
            'python -I -S -c "import os; assert not any(k in os.environ for k in '
            "['TAVILY_API_KEY','FIRECRAWL_API_KEY','CODEX_COURSE_API_KEY']); print('ISOLATED')\""
        ))]],
        "public": [[tool("fetch_url", url=PUBLIC)]],
    }[case]


def inspect_reply(s, call, msg):
    kind, raw = call["function"]["name"], msg["content"]
    if kind == "skills_read":
        page = json.loads(raw)
        require("# Evidence from primary sources" in page["contents"]
                and "skill_root" not in page, "research skill was not loaded as requested")
        if s.demo:
            print("1. 读取 research 技能，未加载额外参考文件。")
        return
    if kind == "exec_command":
        require("Process exited with code 0" in raw and "ISOLATED" in raw, "credential isolation failed")
        return
    result = json.loads(raw.split("Output:\n", 1)[-1])
    require(isinstance(result.get("elapsed_ms"), int), "missing elapsed time")
    if s.case == "research":
        if kind == "web_search":
            require(result["count"] == 2 and result["via"] == "tavily", "wrong leads")
            require([r["url"] for r in result["results"]] == [SITE + "/start", SITE + "/stats"],
                    "lost or duplicated sources")
            if s.demo:
                print("2. web_search 返回两个去重后的候选来源。")
        else:
            require(result["ok"] and "42 条" in result["text"], "missing evidence")
            if result["via"] == "direct":
                require(result["url"] == SITE + "/report", "wrong final URL")
            else:
                require(result["via"] == "browser" and result["url"] == SITE + "/stats",
                        "wrong browser evidence")
            if s.demo:
                print(f'   {result["source"]} · {result["via"]} · {result["url"]} · {result["text"]}')
    elif s.case == "cached":
        require(result["ok"] and result["cached"] == bool(s.evidence), "cache not reused")
    elif s.case == "firecrawl":
        require(result["via"] == "firecrawl" and "42 条" in result["text"], "missing extracted text")
    elif s.case == "public":
        require(result["ok"] and "Example Domain" in result["title"] and result["via"] == "direct",
                "public page read failed: " + str(result.get("error")))
    else:
        expected = {"invalid": "invalid_arguments", "no_keys": "blocked_url",
                    "denied": ["access_denied", "blocked_url"][len(s.evidence) % 2]}
        require(not result["ok"] and result["error"] == expected[s.case], "expected failure not reported")
    # Only this public/synthetic fixture is safe to persist verbatim.
    s.evidence.append(dict(call_id=call["id"], tool=kind, result=result))


def exercise(s, body):
    history = body["messages"]
    names = {t["function"]["name"] for t in body["tools"]}
    require("fetch_url" in names and ("web_search" in names) == bool(s.keys),
            "provider availability does not match tool list")
    require(not any(name.startswith("mcp__") for name in names), "unmapped MCP namespace")
    require("skills_read" in names and "skills_list" in names, "skill tools missing")
    raw = json.dumps(body, ensure_ascii=False)
    require(not any(secret in raw for secret in [*s.keys.values(), "fixture_session", "local-only",
                "test-tavily-only", "test-firecrawl-only", "PRIVATE_ERROR_BODY"]), "private value in prompt")
    if not s.round:
        require("# Evidence from primary sources" not in raw, "eagerly loaded research body")
        s.prefix = (history[0], body["tools"])
    require(s.prefix == (history[0], body["tools"]), "unstable instructions or tool catalog")
    require("# Reading a difficult page" not in raw, "unrequested reference loaded")
    calls = [c for m in history for c in m.get("tool_calls", [])]
    replies = [m for m in history if m["role"] == "tool"]
    require(calls == s.calls and [m["tool_call_id"] for m in replies] == [c["id"] for c in calls]
            and replies[:len(s.replies)] == s.replies, "changed calls, order or ID pairing")
    if s.demo and s.round == 3:
        print("3. 同轮发出两次 fetch_url，分别读取静态正文和 JavaScript 页面。")
    for call, msg in list(zip(calls, replies))[len(s.replies):]:
        inspect_reply(s, call, msg)
    s.replies = replies
    if s.round < len(s.plan):
        batch = s.plan[s.round]
        s.calls.extend(batch)
        msg = dict(role="assistant", content=None, tool_calls=batch)
        reason = "tool_calls"
    else:
        if s.case == "research":
            docs = [r["result"] for r in s.evidence if r["tool"] == "fetch_url"]
            require({p["via"] for p in docs} == {"direct", "browser"}, "missing reader")
            s.answer = "合计 42 条。来源为 " + " 和 ".join(p["url"] for p in docs)
        msg = dict(role="assistant", content=s.answer)
        reason = "stop"
    s.round += 1
    return {"choices": [{"message": msg, "finish_reason": reason}]}


def run(case, demo=False):
    with coding.workspace() as root, tempfile.TemporaryDirectory(prefix="m53-") as private, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), coding.Gateway) as s:
        s.folder, home = root / "网页 任务", Path(private) / "home"
        scratch = s.folder / "tmp"
        scratch.mkdir(parents=True)
        home.mkdir()
        pack.stage(home)
        s.case, s.demo, s.exercise = case, demo, exercise
        s.errors, s.key, s.answer = [], secrets.token_hex(16), "测试完成"
        s.calls, s.replies, s.evidence, s.round = [], [], [], 0
        s.plan = actions(case)
        fixture = case not in ("public", "no_keys", "credentials")
        s.keys = {k: secrets.token_hex(24) for k in CREDENTIALS} if fixture or case == "credentials" else {}
        args = arguments(fixture, s.keys)
        if demo:
            print("本地演示 | 模拟模型、搜索 API 和网页响应，真实执行 Codex、MCP 与无头浏览器。")
        code, _, answer, events, commands, edits = coding.launch(
            s, home, scratch, "查阅公开资料和动态统计，核对合计条数，附上来源。",
            extra_args=args, test_credentials=s.keys)
        require(code == 0 and answer == s.answer and len(s.plan) + 1 == s.round, "incomplete CLI turn")
        require(not edits and commands == ([("completed", 0)] if case == "credentials" else []),
                "unexpected shell or edit")
        completed = [e["item"] for e in events if e["type"] == "item.completed"
                     and e["item"]["type"] == "mcp_tool_call"]
        require(len(completed) == len(s.evidence), "lost MCP events")
        # Concurrent completions may arrive in a different order than gateway tool results.
        for event in completed:
            payload = json.loads(event["result"]["content"][0]["text"])
            require(event["server"] == "course_web" and event["status"] == (
                "completed" if payload["ok"] else "failed"), "incorrect MCP status")
            matches = [r for r in s.evidence if r["tool"] == event["tool"] and r["result"] == payload]
            require(len(matches) == 1, "CLI event missing or duplicated in the gateway history")
        if demo:
            print("4. 模拟网关按实际取回的证据返回答案。", answer)
            print("已核对工具参数、原始调用 ID、证据、状态和回传顺序。")
        return dict(case=case, requests=s.round, calls=[call["id"] for call in s.calls],
                    replies=[m["tool_call_id"] for m in s.replies], evidence=s.evidence,
                    prefix_stable=True, exit=code)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--demo", action="store_true")
    options.add_argument("--public", action="store_true", help="one direct public HTTPS read, no provider")
    parser.add_argument("--report", type=Path, help="write results to a separate regression report")
    args = parser.parse_args()
    if args.demo:
        run("research", True)
    else:
        names = ["public"] if args.public else ["research", "cached", "firecrawl", "denied", "invalid",
                                                 "no_keys", "credentials"]
        reports = []
        for name in names:
            reports.append(run(name))
            print("PASS", name, "requests", reports[-1]["requests"], flush=True)
        with coding.EXE.open("rb") as f:
            sha = hashlib.file_digest(f, "sha256").hexdigest()
        log = dict(binary_sha256=sha, simulated_gateway=True, cases=reports)
        destination = args.report or HERE / ("public.json" if args.public else "evidence.json")
        destination.write_text(json.dumps(log, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

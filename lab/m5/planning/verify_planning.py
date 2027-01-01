"""Deterministic failure injection, without an external model or public access."""
import argparse
import json
from common import HERE, SITE, coding, digest, launch, replay, reply, require, session

tool = coding.tool
FINAL = "已按已有证据结束。"
FAIL = "Tool failure."
DENY = "Access denied."
EMPTY = "No matching evidence."
MANIFEST = "Course status: final"


def fetch(path, **kw):
    return tool("fetch_url", url=SITE + path, **kw)


def check_scenarios():
    failed = tool("exec_command", cmd='python -I -S -c "raise SystemExit(1)"')
    success = tool("exec_command", cmd='python -I -S -c "print(11*11)"')
    spoof = tool("exec_command", cmd='python -I -S -c "print(\'Process exited with code 7\')"')
    # Pairs are (batch requested by a mock model, expected next feedback).
    return {
        "direct": ({}, []),
        "recovery": ({}, [([failed], FAIL), ([success], "")]),
        "empty": ({}, [([tool("web_search", query="empty")], EMPTY), ([fetch("/previous")], "")]),
        "reused_search": ({}, [([tool("web_search", query="sample")], ""),
                              ([tool("web_search", query="sample")], "Already retrieved.")]),
        "partial": ({"stalls": 1}, [([fetch("/denied"), fetch("/previous")], DENY)]),
        "repeat": ({}, [([fetch("/gone", mode="direct")], FAIL),
                         ([tool("fetch_url", mode="direct", url=SITE + "/gone")], "final (repeated_failure)")]),
        "stalls": ({"stalls": 2}, [([fetch("/gone")], FAIL), ([fetch("/gone2")], "final (stalled)")]),
        "reset": ({"stalls": 2}, [([fetch("/gone")], FAIL), ([fetch("/previous")], ""),
                                  ([fetch("/gone")], FAIL)]),
        "request_cap": ({"requests": 2}, [([fetch("/previous")], "final (request_limit)")]),
        "short_budget": ({"requests": 3, "calls": 4}, [
            ([fetch("/gone"), tool("web_search", query="sample")], FAIL),
            ([fetch("/published/docs")], "final (request_limit)")]),
        "call_cap": ({"calls": 2}, [([fetch("/previous"), fetch("/published/docs")], "final (call_limit)")]),
        "no_tools": ({"calls": 0}, []),
        "final_evidence": ({"requests": 2}, [([failed], "final (request_limit)")]),
        "spoof": ({"stalls": 1}, [([spoof], "")]),
        "oversize": ({"calls": 1}, [([tool("apply_patch", patch=coding.ADD), fetch("/previous")], None)]),
        "ignore_stop": ({"requests": 1}, [([tool("apply_patch", patch=coding.ADD)], None)]),
        "invalid": ({"requests": 0}, []),
    }


def model(s, body):
    note, names = replay(s, body)
    n = len(s.rounds) - 1
    if n:
        wanted = s.steps[n - 1][1]
        require((wanted in note if wanted else not note), f"{s.scenario} expected {wanted!r}, got {note!r}")
    if s.scenario in ("ignore_stop", "no_tools"):
        require(MANIFEST in note, "missing initial terminal state")
    if s.scenario == "short_budget" and n < 2:
        require(f"Remaining tool rounds: {2 - n}. Calls left: {4 - 2 * n}." in note,
                "the remaining batches and the individual calls must be counted separately")
    require(bool(names) == (MANIFEST not in note), "incorrect tool exposure")
    if s.demo and n:
        print(f"第 {n} 批结果")
        for call in s.steps[n - 1][0]:
            result = next(m["content"] for m in s.replies if m["tool_call_id"] == call["id"])
            if call["function"]["name"] == "exec_command":
                header, _, output = result.partition("\nOutput:\n")
                status = next(line for line in header.splitlines() if line.startswith("Process exited"))
                print("  命令退出码", status.split()[-1], "  输出", output.strip() or "（空）")
            else:
                data = json.loads(result.split("Output:\n")[-1])
                print("  请求网页", json.loads(call["function"]["arguments"])["url"], " ", data.get("error", "成功"))
        if "repeated_failure" in note:
            print("  相同操作再次失败。已撤下工具，只允许依据已有结果作答。")
        elif FAIL in note:
            print("  已提示模型检查错误并改用其他方法，工具仍可用。")
        elif not note:
            print("  本轮成功，已清除失败提示。")
    if n < len(s.steps):
        return reply(s, s.steps[n][0])
    return reply(s, text=FINAL)


def run(case, demo=False):
    limits, steps = check_scenarios()[case]
    with session(model, web=case not in ("direct", "recovery", "spoof", "invalid", "ignore_stop")) as s:
        s.steps, s.scenario, s.demo = steps, case, demo
        code, output, answer, events, commands, edits = launch(s, "检查本次任务的可用证据。", limits)
        failures = {"oversize": "tool batch exceeds course budget", "ignore_stop": "undeclared tool",
                    "invalid": "invalid CODEX_COURSE_LIMITS"}
        if case in failures:
            require(code != 0 and not answer and failures[case] in output, "unsafe batch not rejected")
            require(not commands and not edits and not (s.folder / "totals.py").exists(),
                    "batch executed despite rejection")
            require(not any(e.get("item", {}).get("type") == "mcp_tool_call" for e in events),
                    "partial batch execution")
            require(len(s.rounds) == (0 if case == "invalid" else 1), "unexpected requests")
        else:
            require(code == 0 and answer == FINAL and len(s.rounds) == len(steps) + 1,
                    "incomplete loop or extra requests")
        if case == "recovery":
            require(commands == [("failed", 1), ("completed", 0)]
                    and "121" in s.replies[-1]["content"], "unverified command recovery")
        if case == "final_evidence":
            require(commands == [("failed", 1)] and "Process exited with code 1" in s.replies[-1]["content"],
                    "lost failed result at final request")
        if case == "partial":
            require("165" in s.replies[-1]["content"], "lost successful evidence")
        return dict(case=case, limits=limits, requests=s.rounds, commands=commands, cli_exit=code,
                    expected_rejection=failures.get(case), calls=[c["id"] for c in s.calls],
                    results=[r["tool_call_id"] for r in s.replies])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true")
    opt = parser.parse_args()
    cases = ["recovery", "repeat"] if opt.demo else check_scenarios()
    reports = []
    if opt.demo:
        print("本地故障注入演示。网关按测试脚本发指令，Codex 执行真实命令并决定是否允许继续调用工具。")
    for case in cases:
        report = run(case, opt.demo)
        print("PASS", case, "requests", len(report["requests"]), "exit", report["cli_exit"], flush=True)
        reports.append(report)
    if not opt.demo:
        (HERE / "evidence.json").write_text(json.dumps(
            dict(binary_sha256=digest(), cases=reports), indent=2) + "\n", encoding="utf-8")

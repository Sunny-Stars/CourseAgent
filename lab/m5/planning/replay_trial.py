"""Review the saved trial without a provider. The CLI runs only a fixed independent check."""
import json
import re

from common import HERE, coding, launch, replay, reply, require, session

# The checker is part of the lab, never a skill, provider prompt, or agent tool.
# No executable instructions from a trace are replayed.
CHECK = """*** Begin Patch
*** Add File: verify.py
+import csv
+
+with open("rates.csv", encoding="utf8") as f:
+    prices = {r["item"]: int(r["unit_price"]) for r in csv.DictReader(f)}
+with open("ledger.csv", encoding="utf8") as f:
+    amounts = [int(r["quantity"]) * prices[r["item"]] for r in csv.DictReader(f)]
+print(sum(amounts))
*** End Patch"""


def examine(s, body):
    _, names = replay(s, body)
    if not s.calls:
        require("apply_patch" in names, "no editor")
        return reply(s, [coding.tool("apply_patch", patch=CHECK)])
    if len(s.calls) == 1:
        require("exec_command" in names, "no terminal")
        return reply(s, [coding.tool("exec_command", cmd="python -I -S -X utf8 verify.py")])
    require(not names, "unexpected extra tool round")
    value = s.replies[-1]["content"].partition("Output:\n")[2].strip()
    require(re.fullmatch(r"\d+", value), "invalid program output")
    return reply(s, text=value)


def verify_ledger(ledger):
    # Recover only CSV content returned by the real tools, not the generator's
    # expected amount, command arguments, file paths or draft model answer.
    data = {e["result"]["file"]: e["result"]["content"] for e in ledger["evidence"]
            if e["tool"] == "exec_command" and e["result"]["ok"]}
    with session(examine, web=False) as s:
        for filename in ("ledger.csv", "rates.csv"):
            (s.folder / filename).write_text(data[filename], encoding="utf-8")
        code, _, result, _, commands, edits = launch(
            s, "用临时程序独立复核工作区的两份表格。", {"requests": 3, "calls": 2})
        require(code == 0 and commands == [("completed", 0)] and edits == ["completed"],
                "independent check failed")
        require(result == ledger["expected"], "program disagrees with the original grader")
        require(ledger["passed"] == (result == ledger["answer"]), "inconsistent verdict")
        print("  本地模拟网关让 Codex 创建临时 verify.py，按 item 关联原始两表。")
        print(f"  Python 退出码 0，计算值 {result}，模型回答 {ledger['answer']}。")


def describe(task):
    print(f"  已记录 {len(task['http'])} 次请求，含初次中断及重试。下列为最后一轮实验。")
    evidence = task["evidence"]
    require(len({e["id"] for e in evidence}) == len(evidence), "duplicate evidence")
    count = 0
    for i, r in enumerate(task["rounds"], 1):
        require(r["results"] == count, "mismatched result count")
        actions = evidence[count:count + len(r["selected"])]
        require([e["tool"] for e in actions] == r["selected"], "tool sequence mismatch")
        count += len(actions)
        print(f"  第 {i} 次模型请求", " + ".join(r["selected"]) or "回答")
        for action in actions:
            data = action["result"]
            print("    ", data.get("file") or data.get("text") or data.get("error")
                  or f"找到 {data['count']} 个候选来源")
    require(count == len(evidence), "unmatched evidence")


if __name__ == "__main__":
    record = json.loads((HERE / "deepseek.json").read_text(encoding="utf-8"))
    archive, ledger = record["samples"]
    http = archive["http"] + ledger["http"]
    require(record["mode"] == "live" and len(http) == record["attempts"] <= record["cap"] == 10,
            "bad attempt count")
    print("M5.5 真实模型记录复核。本次回放不联网，不重新计分。")
    print(f"实际请求 {len(http)}/{record['cap']}。已确认 HTTP 200 共 {sum(r['status'] == 200 for r in http)} 次。")
    print("两题最初均超时，重建了未回传的临时表格和公告网址，题面与预期答案保持原样。")
    print("\n一、档案题", "通过" if archive["passed"] else "未通过")
    describe(archive)
    print("  模型原答\n" + archive["answer"])
    print("\n二、账单题", "通过" if ledger["passed"] else "未通过")
    describe(ledger)
    verify_ledger(ledger)
    print("  离线程序只用来查错，保留原始评分。")

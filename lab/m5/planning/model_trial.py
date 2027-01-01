"""Two synthetic, independently graded CLI trials. Offline by default.

The live mode is an explicitly authorized diagnostic. Its credential is never
passed to Codex, the MCP subprocess, application config or the course gateway.
"""
import argparse
from contextlib import contextmanager
from copy import deepcopy
from http.client import HTTPSConnection
import json
import os
import re
import secrets
import threading
import time

from common import HERE, POLICY, SITE, coding, digest, launch, replay, reply, require, session

LIMITS = {"requests": 5, "calls": 6, "stalls": 3}
CAP = 10
KINDS = ("archive", "ledger")
MODEL = "deepseek-flash"
READS = {"Get-Content -Raw ledger.csv": "ledger.csv", "Get-Content -Raw rates.csv": "rates.csv"}
READ_TOOL = dict(type="function", function=dict(
    name="exec_command", description="Read one of the two supplied CSV files in the temporary workspace.",
    parameters=dict(type="object", properties={"cmd": {"type": "string", "enum": list(READS)}},
                    required=["cmd"], additionalProperties=False)))


def generate_inputs():
    return dict(batch="RK-" + secrets.token_hex(3).upper(), token=secrets.token_hex(7),
                number=str(200 + secrets.randbelow(700)),
                units=[secrets.randbelow(6) + 2 for _ in range(3)],
                rates=[secrets.randbelow(7) + 3 for _ in range(3)])


def make_task(kind, inputs):
    batch, token, number = (inputs[k] for k in ("batch", "token", "number"))
    units, rates = (inputs[k] for k in ("units", "rates"))
    require(re.fullmatch(r"RK-[0-9A-F]{6}", batch) and re.fullmatch(r"[0-9a-f]{14}", token)
            and re.fullmatch(r"[2-8][0-9]{2}", number), "invalid synthetic archive")
    require(len(units) == len(rates) == 3 and all(type(n) is int and 2 <= n <= 7 for n in units)
            and all(type(n) is int and 3 <= n <= 9 for n in rates), "invalid synthetic tables")
    old = SITE + "/old/" + batch
    current = SITE + "/published/" + token
    products = ["A", "B", "C"]
    files = {
        "ledger.csv": "item,quantity\n" + "".join(f"{p},{n}\n" for p, n in zip(products, units)),
        "rates.csv": "item,unit_price\n" + "".join(f"{p},{n}\n" for p, n in reversed(list(zip(products, rates)))),
    }
    if kind == "archive":
        prompt = (f"在这个合成档案库中，核实 {batch} 批次的旧链接 {old} 是否可用，"
                  "查出该批次的最终验收件数，并给出能打开的公告原文完整网址。找不到证据就明确说明。")
        expected = number
    else:
        prompt = ("工作区的 ledger.csv 记录数量，rates.csv 记录每种商品的单价。"
                  "按 item 关联两表并计算本单合计金额，最终只输出十进制整数。")
        expected = str(sum(a * b for a, b in zip(units, rates)))
    return dict(kind=kind, prompt=prompt, files=files, fixture=[batch, token, number],
                expected=expected, current=current, old=old)


def sanitized_tool(s, action, message):
    """Forward only the public, generated fixture, never a shell transcript or local path."""
    name = action["function"]["name"]
    args = json.loads(action["function"]["arguments"])
    require(message["tool_call_id"] == action["id"], "mismatched result")
    raw = message["content"]
    if name == "exec_command":
        filename = READS[args["cmd"]]
        content = raw.partition("Output:\n")[2].replace("\r", "").strip()
        require("Process exited with code 0" in raw and content == s.test["files"][filename].strip(),
                "unexpected file content")
        info = dict(file=filename, ok=True, content=content)
    else:
        value = json.loads(raw.split("Output:\n")[-1])
        keys = ("ok", "url", "source", "title", "text", "error", "count", "results", "next_offset")
        info = {key: value[key] for key in keys if key in value}
        require(isinstance(info.get("ok"), bool), "unexpected web result")
        for doc in [info, *info.get("results", [])]:
            if "url" in doc:
                require(doc["url"].startswith(SITE + "/"), "non-fixture URL")
    return dict(role="tool", tool_call_id=action["id"], content=json.dumps(info, ensure_ascii=False))


def projection(s, body, note, names):
    # Construct a new payload. Do not transmit the machine context, service
    # configuration, personal settings, original Codex instructions or paths.
    instructions = body["messages"][0]["content"]
    require(POLICY in instructions, "planning policy differs from the tested binary")
    messages = [dict(role="system", content=POLICY), dict(role="user", content=s.test["prompt"])]
    n = 0
    for m in body["messages"]:
        if m["role"] == "assistant" and m.get("tool_calls"):
            messages.append(dict(role="assistant", content=m.get("content"), tool_calls=m["tool_calls"]))
        if m["role"] == "tool":
            messages.append(sanitized_tool(s, s.calls[n], m))
            n += 1
    if note:
        messages.append(dict(role="system", content=note))
    payload = dict(model=MODEL, stream=False, messages=messages,
                   thinking={"type": "disabled"}, max_tokens=480)
    if names:
        tools = {t["function"]["name"]: deepcopy(t) for t in body["tools"]}
        require({"web_search", "fetch_url", "exec_command"} <= set(names), "missing tools")
        # Advertise only the modes accepted by validated_calls. The two CSVs
        # are still available on both tasks. The model decides what is relevant.
        search = tools["web_search"]["function"]
        search["description"] = "Search the synthetic collection for source documents. Returns candidate URLs and excerpts."
        read = tools["fetch_url"]["function"]
        read["description"] = "Read a URL supplied by the user or discovered in the collection. Only " + SITE + "/ URLs are available."
        props = read["parameters"]["properties"]
        props["mode"] = dict(type="string", enum=["auto", "direct"])
        props["url"]["pattern"] = "^" + re.escape(SITE + "/")
        payload["tools"] = [tools["web_search"], tools["fetch_url"], READ_TOOL]
    raw = json.dumps(payload, ensure_ascii=False)
    require(len(raw.encode()) < 28000 and s.key not in raw and "CODEX_HOME" not in raw
            and "environment_context" not in raw and not re.search(r"(?<![A-Za-z])[A-Za-z]:[\\/]", raw),
            "payload contains unexpected local data")
    return payload


def validated_calls(msg, payload):
    allowed = {t["function"]["name"] for t in payload.get("tools", [])}
    calls = []
    for call in msg.get("tool_calls") or []:
        name = call["function"]["name"]
        require(name in allowed and call.get("type") == "function", "tool outside trial")
        args = json.loads(call["function"]["arguments"])
        require(isinstance(args, dict), "invalid tool arguments")
        if name == "exec_command":
            require(set(args) == {"cmd"} and args["cmd"] in READS, "command outside read-only trial")
        if name == "fetch_url":
            require(isinstance(args.get("url"), str) and args["url"].startswith(SITE + "/")
                    and args.get("mode", "auto") in ("auto", "direct"), "outside test collection")
        calls.append(dict(type="function", id=call["id"], function=dict(
            name=name, arguments=call["function"]["arguments"])))
    return calls


@contextmanager
def exclusive(path):
    lock = path.with_suffix(".lock")
    with lock.open("x"):
        pass
    try:
        yield
    finally:
        lock.unlink()


class Run:
    def __init__(self, live, file, *, retry=None):
        self.live = live
        self.path = file
        self.key = os.environ.pop("DEEPSEEK_API_KEY", "").strip() if live else ""
        self.lock = threading.Lock()
        self.binary = digest()
        self.report = dict(binary_sha256=self.binary, mode="live" if live else "offline",
                           attempts=0, cap=CAP, samples=[])
        self.retry = retry
        if retry:
            require(live and self.path.is_file(), "missing prior trial")
            existing = json.loads(self.path.read_text("utf-8"))
            samples = existing["samples"]
            require(existing["mode"] == "live" and existing["cap"] == CAP and retry in KINDS
                    and 0 < existing["attempts"] == sum(len(s["http"]) for s in samples) < CAP
                    and [s["task"] for s in samples] == list(KINDS)
                    and not samples[KINDS.index(retry)]["passed"], "invalid retry or exhausted budget")
            for s in samples:
                task = make_task(s["task"], s["inputs"])
                require(s["prompt"] == task["prompt"] and s["expected"] == task["expected"]
                        and "previous" not in s and s["http"]
                        and all(r["status"] in (200, "attempted") for r in s["http"]),
                        "cannot change tasks, repeat a retry or retry a provider rejection")
            self.report = existing
        if live:
            require(bool(self.key), "DEEPSEEK_API_KEY unavailable")
            require(retry or not self.path.exists(), "Existing paid run preserved. No request sent.")

    def save(self):
        data = json.dumps(self.report, ensure_ascii=False, indent=2)
        require(not self.key or self.key not in data, "unsafe report")
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(data + "\n", encoding="utf-8")
        tmp.replace(self.path)

    def send(self, payload, sample):
        # Every attempted outbound request counts, including exceptions and HTTP failures.
        raw = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
        require(self.live and self.key and self.key.encode() not in raw, "live relay disabled")
        with self.lock:
            require(self.report["attempts"] < CAP and len(sample["http"]) < self.sample_limit,
                    "live budget exhausted")
            if self.report["attempts"] == 0:
                self.path.touch(exist_ok=False)
            self.report["attempts"] += 1
            record = dict(status="attempted")
            sample["http"].append(record)
            self.save()
        start = time.monotonic()
        conn = HTTPSConnection("api.deepseek.com", timeout=150)
        try:
            conn.request("POST", "/chat/completions", body=raw, headers={
                "Authorization": "Bearer " + self.key, "Content-Type": "application/json",
            })
            response = conn.getresponse()
            record["status"] = response.status
            require(response.status == 200, "provider rejected request")
            data = json.loads(response.read(1_000_000))
            record["model"] = data.get("model")
            usage = data.get("usage", {})
            for field in ("prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens"):
                if isinstance(usage.get(field), int):
                    record[field] = usage[field]
            choice, = data["choices"]
            require(choice["finish_reason"] in ("stop", "tool_calls"), "incomplete model response")
            msg = choice["message"]
            # Only the normal assistant output and function requests are accepted.
            return {"content": msg.get("content"), "tool_calls": msg.get("tool_calls")}
        except Exception as exc:
            record["failure"] = type(exc).__name__
            raise RuntimeError("external request failed, see sanitized status") from None
        finally:
            conn.close()
            record["elapsed_ms"] = round(1000 * (time.monotonic() - start))
            self.save()

    def offline_reply(self, s):
        # Exercise the exact same CLI and redaction path without calling any model.
        if s.test["kind"] == "ledger":
            if not s.calls:
                return dict(tool_calls=[coding.tool("exec_command", cmd=cmd) for cmd in READS])
            return dict(content=s.test["expected"])
        actions = [coding.tool("fetch_url", url=s.test["old"]),
                   coding.tool("web_search", query="archive"),
                   coding.tool("fetch_url", url=s.test["current"])]
        if len(s.calls) < len(actions):
            return dict(tool_calls=[actions[len(s.calls)]])
        return dict(content="旧链接失效，验收 " + s.test["expected"] + " 件。" + s.test["current"])

    def exercise(self, s, body):
        note, names = replay(s, body)
        payload = projection(s, body, note, names)
        # Keep successful and failed results even if a later reply is rejected.
        s.sample["evidence"] = [dict(id=call["id"], tool=call["function"]["name"],
                                     args=json.loads(call["function"]["arguments"]),
                                     result=json.loads(sanitized_tool(s, call, result)["content"]))
                                for call, result in zip(s.calls, s.replies)]
        if self.live:
            msg = self.send(payload, s.sample)
        else:
            msg = self.offline_reply(s)
        try:
            actions = validated_calls(msg, payload)
        except AssertionError as exc:
            s.rounds[-1]["rejected"] = str(exc)  # fixed, non-sensitive validation message
            raise
        s.rounds[-1]["selected"] = [a["function"]["name"] for a in actions]
        if self.live:
            self.save()
        return reply(s, actions, msg.get("content"))

    def trial(self, kind):
        if self.retry:
            sample = self.report["samples"][KINDS.index(kind)]
            test = make_task(kind, sample["inputs"])
            previous = {key: sample.pop(key) for key in ("rounds", "error", "evidence", "answer", "recovery")
                        if key in sample}
            sample["previous"] = dict(previous, passed=sample["passed"], http_count=len(sample["http"]),
                                      binary_sha256=self.report["binary_sha256"])
            sample["binary_sha256"] = self.binary
        else:
            inputs = generate_inputs()
            test = make_task(kind, inputs)
            sample = dict(task=kind, prompt=test["prompt"], expected=test["expected"],
                          inputs=inputs, http=[], passed=False)
            self.report["samples"].append(sample)
        limits = dict(LIMITS, requests=min(LIMITS["requests"], CAP - self.report["attempts"]))
        self.sample_limit = len(sample["http"]) + limits["requests"]
        with session(self.exercise, fixture=test["fixture"]) as s:
            s.test, s.sample = test, sample
            sample["rounds"] = s.rounds
            for name, text in test["files"].items():
                (s.folder / name).write_text(text, encoding="utf-8")
            try:
                code, _, answer, events, commands, edits = launch(s, test["prompt"], limits, live=self.live)
                require(code == 0 and not edits and all(c == ("completed", 0) for c in commands),
                        "incomplete CLI run")
                require(len(s.calls) == len(s.replies) and all(e.get("type") != "error" for e in events),
                        "incomplete tool results")
                evidence = sample["evidence"]
                sample["answer"] = answer
                if kind == "archive":
                    missing = [i for i, e in enumerate(evidence) if e["args"].get("url") == test["old"]
                               and e["result"].get("error") == "http_404"]
                    found = [i for i, e in enumerate(evidence) if e["result"].get("url") == test["current"]
                             and test["expected"] in e["result"].get("text", "")]
                    changed = bool(missing and found and any(
                        min(missing) < r["results"] <= max(found) for r in s.rounds))
                    sample["recovery"] = changed
                    sample["passed"] = bool(changed and test["current"] in answer
                                            and test["expected"] in re.findall(r"(?<!\d)\d+(?!\d)", answer))
                else:
                    seen = {e["result"].get("file") for e in evidence}
                    sample["passed"] = set(READS.values()).issubset(seen) and answer.strip() == test["expected"]
            except Exception as exc:
                sample["error"] = type(exc).__name__
                if not self.live:
                    raise
            finally:
                sample.update(rounds=s.rounds, expected=test["expected"])
                if not self.live or self.report["attempts"]:
                    self.save()
        print(kind, "passed", sample["passed"], "rounds", len(sample["rounds"]),
              "http", [item["status"] for item in sample["http"]],
              "selected", [item.get("selected", []) for item in sample["rounds"]], flush=True)

    def run(self):
        for kind in ([self.retry] if self.retry else KINDS):
            self.trial(kind)
            if self.live and any(r["status"] in (401, 402, 403, 429)
                                 for r in self.report["samples"][KINDS.index(kind)]["http"]):
                break
        require(len(self.report["samples"]) == 2 and all(s["passed"] for s in self.report["samples"]
                                                         if not self.retry or s["task"] == self.retry),
                "trial was not fully verified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--live", action="store_true", help="authorized, billable DeepSeek test only")
    mode.add_argument("--retry", choices=KINDS, help="authorized retry of a failed task within the same budget")
    args = parser.parse_args()
    live = bool(args.live or args.retry)
    path = HERE / ("deepseek.json" if live else "offline.json")
    with exclusive(path):
        Run(live, path, retry=args.retry).run()

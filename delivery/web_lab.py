"""Blind web-question samples and offline exact-match comparisons. No model calls."""
import argparse
import hashlib
import json
import os
import random
import re
import secrets
import subprocess
import tempfile
import time
import unicodedata
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / ".cache/webwalkerqa-main.jsonl"
REV = "c7ab3329a2a4a35ca569fdca369b61a3d1787e5b"
URL = f"https://huggingface.co/datasets/callanwu/WebWalkerQA/resolve/{REV}/data/main-00000-of-00001.jsonl"
SHA = "cbe95d9de714ef52fe4a9ddf160dfab462407cb1ba526f1c31b4305ca32c34cb"


def load(path):
    return [json.loads(line) for line in path.read_text("utf-8-sig").splitlines() if line.strip()]


def dump(path, rows):
    with path.open("x", encoding="utf8") as stream:
        for row in rows:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")


def sample(folder, count, seed, language, source=None):
    if source is None:
        if not DATA.exists():
            with urllib.request.urlopen(URL, timeout=25) as resp:
                raw = resp.read(2_000_000)
            if hashlib.sha256(raw).hexdigest() != SHA:
                raise ValueError("unexpected public dataset")
            DATA.parent.mkdir(exist_ok=True, parents=True)
            DATA.write_bytes(raw)
        if hashlib.sha256(DATA.read_bytes()).hexdigest() != SHA:
            raise ValueError("dataset digest mismatch")
    data = load(source or DATA)
    pool = [x for x in data if language == "all" or x.get("info", {}).get("lang") == language]
    if not 1 <= count <= len(pool):
        raise ValueError("sample size outside available pool")
    picked = random.Random(seed).sample(pool, count)
    if not all(isinstance(x.get(k), str) and x[k].strip() for x in picked for k in ("question","answer")):
        raise ValueError("incomplete record")
    folder.mkdir(parents=True, exist_ok=False)
    ids = [hashlib.sha256(x["question"].encode()).hexdigest()[:20] for x in picked]
    if len(set(ids)) != count:
        raise ValueError("duplicate question")
    for field in ("question","answer"):
        dump(folder / (field+"s.jsonl"), ({"id":i, field:x[field]} for i,x in zip(ids,picked)))
    meta = dict(seed=seed, language=language, total=len(pool), count=count,
                source="local" if source else URL)
    (folder/"sample.json").write_text(json.dumps(meta,indent=2)+"\n","utf8")
    return meta


def index(rows):
    lookup = {row["id"]:row for row in rows}
    if not lookup or len(lookup) != len(rows):
        raise ValueError("empty or duplicate records")
    return lookup


def normalize(s):
    if not isinstance(s,str):
        raise ValueError("expected a text answer")
    return " ".join(unicodedata.normalize("NFC",s).split())


def run(folder, output, endpoint, exe):
    """Explicit opt-in only. The runtime receives one question and no grading data."""
    key=os.getenv("HB_LAB_KEY","")
    if not key or not endpoint:
        raise ValueError("provide HB_LAB_KEY and the course-compatible --baseurl")
    questions=index(load(folder/"questions.jsonl"))
    executable=exe.resolve(strict=True)
    env={k:v for k,v in os.environ.items() if k.upper() not in
         {"HB_LAB_KEY","HB_COOKIE_FILE","COURSE_WEB_SESSION","DEEPSEEK_API_KEY","OPENAI_API_KEY"}}
    with output.open("x",encoding="utf8") as stream:
        for ident,item in questions.items():
            start=time.monotonic()
            row={"id":ident,"answer":""}
            with tempfile.TemporaryDirectory(prefix="web-lab-") as tmp:
                p=subprocess.run([executable,"--baseurl",endpoint,"--key",key,"prompt",item["question"]],
                                 cwd=tmp,env=env,capture_output=True)
                body=re.fullmatch(rb"<hb_result>(.*)</hb_result>\s*",p.stdout,re.S)
                if not p.returncode and body:
                    data=json.loads(body[1])
                    row.update(answer=data["answer"],trace=data["trace"])
                else:
                    row["failed"]=True
            row["elapsed_ms"]=round(1000*(time.monotonic()-start))
            stream.write(json.dumps(row,ensure_ascii=False)+"\n")
            stream.flush()
            if row.get("failed"):
                break
    return compare(folder,[output])


def usage(row, parent):
    values = [row.get("input_tokens"),row.get("output_tokens")]
    if row.get("trace"):
        path = parent / row["trace"]
        if path.stat().st_size > 4*1024*1024:
            raise ValueError("oversized trace")
        trace = load(path)
        # A canceled request may still incur usage invisible to the client.
        if any(x.get("source")=="gateway_recovery" for x in trace):
            return None
        requests = [json.loads(x["content"]) for x in trace
                    if x.get("role")=="context" and x.get("source")=="chat/completions"]
        values = [x.get(k) for x in requests for k in ("input","output")]
    return sum(values) if values and all(type(v) is int and v>=0 for v in values) else None


def compare(folder, files):
    answers = index(load(folder/"answers.jsonl"))
    if set(answers) != set(index(load(folder/"questions.jsonl"))):
        raise ValueError("question and answer IDs differ")
    results = []
    for path in files:
        attempts = index(load(path))
        if attempts.keys()-answers.keys():
            raise ValueError("attempts are from a different sample")
        answered={k:row for k,row in attempts.items() if not row.get("failed") and normalize(row["answer"])}
        hits = sum(normalize(row["answer"]) == normalize(answers[k]["answer"])
                   for k,row in answered.items())
        tokens = [usage(row,path.parent) for row in attempts.values()]
        elapsed = [row.get("elapsed_ms") for row in attempts.values()]
        def total(nums):
            return sum(nums) if len(nums)==len(answers) and all(type(x) is int and x>=0 for x in nums) else None
        results.append(dict(run=path.name,correct=hits,questions=len(answers),missing=len(answers)-len(answered),
                            exact_match=hits/len(answers),tokens=total(tokens),elapsed_ms=total(elapsed)))
    # Missing usage is unknown. Do not break a tie using an incomplete metric.
    ranked=[]
    for hits in sorted({x["correct"] for x in results},reverse=True):
        group=[x for x in results if x["correct"]==hits]
        if all(x["tokens"] is not None for x in group):
            group.sort(key=lambda x:x["tokens"])
            for n in sorted({x["tokens"] for x in group}):
                tied=[x for x in group if x["tokens"]==n]
                if all(x["elapsed_ms"] is not None for x in tied):
                    tied.sort(key=lambda x:x["elapsed_ms"])
                ranked.extend(tied)
        else:
            ranked.extend(group)
    return ranked


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    subs=parser.add_subparsers(dest="action",required=True)
    draw=subs.add_parser("sample")
    draw.add_argument("folder",type=Path)
    draw.add_argument("--size",type=int,default=5)
    draw.add_argument("--seed",type=int,default=secrets.randbits(32))
    draw.add_argument("--language",choices=["zh","en","all"],default="zh")
    draw.add_argument("--source",type=Path)
    live=subs.add_parser("run",help="Calls a configured model gateway and may incur fees")
    live.add_argument("folder",type=Path)
    live.add_argument("output",type=Path)
    live.add_argument("--baseurl",required=True)
    live.add_argument("--exe",type=Path,default=HERE.parent/"交付/CourseAgent/agent.exe")
    rank=subs.add_parser("compare")
    rank.add_argument("folder",type=Path)
    rank.add_argument("attempts",type=Path,nargs="+")
    args=parser.parse_args()
    if args.action=="sample":
        result=sample(args.folder,args.size,args.seed,args.language,args.source)
    elif args.action=="run":
        result=run(args.folder,args.output,args.baseurl,args.exe)
    else:
        result=compare(args.folder,args.attempts)
    print(json.dumps(result,ensure_ascii=False,indent=2))

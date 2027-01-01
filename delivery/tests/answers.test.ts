import test from "node:test";
import assert from "node:assert/strict";
import { answerIssue, answerOnly, plainAnswer, repeatedSources, suggestReading } from "../src/answers.ts";
import { exportResult, Privacy, Trace } from "../src/protocol.ts";
import { tmpdir } from "node:os";

const known = new Set(["exec_command", "web_search"]);
test("protocol envelopes are rejected even if incomplete, escaped or embedded",()=>{
  for (const bad of [
    "<｜DSML｜ calls>\n<｜DSML｜ invoke name=\"x\">", "Answer: x\n<|DSML|calls>",
    "＜｜DS\u200bML｜ invoke name='test'＞", "&lt;tool_call&gt;{}", "<function=web_search>",
    "<|tool_calls_begin|>", "<tool_calls", "<invoke name='test'>",
    "<｜｜DSML｜｜ calls>", "<| |DSML││ invoke name='open'>", "</∣DSML∣∣ parameter>",
    String.raw`\u003ctool_call\u003e`, "text\n</｜DSML｜ calls>"
  ]) assert.equal(answerIssue(bad,known),"tool_markup",bad);
  for (const bad of [null,undefined,{},[]," \n\u200b"]) assert.equal(answerIssue(bad,known),"missing_content");
});

test("only actual JSON call structures match, including fenced and batched calls",()=>{
  for (const bad of [
    {tool_calls:[{id:"abc"}]}, {function_call:{name:"x",arguments:"{}"}},
    {name:"web_search",arguments:{query:"example"}}, [{type:"function",function:{name:"foo",arguments:"{}"}}],
    {type:"tool_use",name:"f",input:{}}, {tool:"exec_command",args:{cmd:"echo test"}}
  ]) {
    const raw=JSON.stringify(bad);
    for (const text of [raw, "```json\n"+raw+"\n```"]) assert.equal(answerIssue(text,known),"tool_json");
  }
});

test("ordinary text, programs, JSON data and references to tool names stay intact",()=>{
  for (const good of ["0", "DSML", "The web_search function uses query.", "print('hello')",
    "def foo(x):\n  return x < 2", "<output>42</output>", "工具调用失败，暂时缺少数据。",
    '{"name":"Jane","arguments":[]}', '{"tool_calls":0}', '[1,2]', '{"answer":42}',
    "```python\nweb_search(query='x')\n```"])
    assert.equal(answerIssue(good,known),undefined,good);
});

test("repair preserves question, images and results but drops action syntax and guides",()=>{
  const input = [{type:"text",text:"What number?"},{type:"image_url",image_url:{url:"data:image/png;base64,AAAA"}}];
  const messages = [{role:"system",content:"old guide"}, {role:"user",content:input},
    {role:"assistant",content:"draft",tool_calls:[
      {id:"a",function:{name:"skills_read",arguments:"private argument"}},
      {id:"b",function:{name:"exec_command",arguments:"private argument"}}]},
    {role:"tool",tool_call_id:"a",content:"unused guide"},
    {role:"tool",tool_call_id:"b",content:"verified value 42"}];
  const req = answerOnly(messages);
  assert.deepEqual(req.messages[1].content,input);
  assert.match(JSON.stringify(req),/verified value 42/);
  assert.doesNotMatch(JSON.stringify(req),/private argument|tool_calls|guide|draft/);
  assert.equal("tools" in req,false);
  assert.equal(messages[2].tool_calls?.length,2);
});

test("result export cannot bypass the check even when the transport is skipped",async()=>{
  const privacy = new Privacy();
  await assert.rejects(exportResult(tmpdir(),tmpdir(),"<｜DSML｜ calls>",new Trace(privacy),privacy),
    /invalid_final_answer/);
});

test("reading suggestion requires useful search hits and respects a previous page read",()=>{
  const q={name:"web_search"}, hit={content:'{"ok":true,"results":[{"source":"S1"}]}'};
  assert.equal(suggestReading([q,q,q],[hit,hit,{content:"truncated"}]),false);
  assert.equal(suggestReading([q,q,q],[hit,hit,hit]),true);
  assert.equal(suggestReading([q,q,{name:"fetch_url"},q],[hit,hit,hit,hit]),false);
});

test("real tool wrappers, failed reads, and new evidence windows",()=>{
  const q={name:"web_search"},page={name:"fetch_url"};
  const hit={content:'Wall time: 1.1 seconds\r\nOutput:\r\n{"ok":true,"results":[{"source":"S1"}]}'};
  assert.equal(suggestReading([q,page,q,q],[hit,{content:'{"ok":false}'},hit,hit]),true);
  assert.equal(suggestReading([q,page,q,q],[hit,hit,hit,hit]),false);
  assert.equal(suggestReading([page,q,q,q],[hit,hit,hit,hit]),true);
  const hits={content:'Wall time: 1 seconds\nOutput:\n{"ok":true,"results":[{"url":"A"},{"url":"B"}]}'};
  assert.equal(repeatedSources([q,page,page,q],[hits,hit,hit,hits]),true);
  assert.equal(repeatedSources([q,page,page,q],[hits,hit,hit,{content:hits.content.replace('"A"','"C"')}]),false);
  assert.equal(repeatedSources([q,page,q],[hits,hit,hits]),false);
});

test("literal short-answer delimiter, with explicit preservation exceptions",()=>{
  assert.equal(plainAnswer("只输出：城市|年份","New York | 1999"),"New York|1999");
  assert.equal(plainAnswer("只输出两所学校，用 | 分隔。","North University | South U."),"North University|South U.");
  assert.equal(plainAnswer("只输出：A | B","A | B"),"A | B");
  assert.equal(plainAnswer("只输出学名","`Genus species`"),"Genus species");
  for (const q of ["解释这个例子","只输出代码","只输出原样文本","Return only Markdown"])
    assert.equal(plainAnswer(q,"`x | y`"),"`x | y`");
  assert.equal(plainAnswer("只输出：X|Y","x | y\na | b"),"x | y\na | b");
});

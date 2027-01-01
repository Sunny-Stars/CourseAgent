import { randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { check, readBounded, MiB } from "./protocol.ts";

// Offline diagnostic only. Never reachable through the six-argument Runner contract.
export async function selfCheck(run:(argv:string[])=>Promise<{answer:string;trace:string}>) {
  const key=randomBytes(24).toString("hex"), n=randomInt(110,880);
  let calls=0;
  const mock=createServer(async (req,res)=>{
    try {
      const payload = JSON.parse((await readBounded(req,MiB)).toString("utf8"));
      check(req.headers.authorization==="Bearer "+key && req.url==="/v1/chat/completions" &&
        payload.stream===false && !("model" in payload), "gateway_contract");
      const out = payload.messages.at(-1);
      const msg:any = {role:"assistant",content:null};
      if (++calls===1) {
        check(payload.tools.some((t:any)=>t.function.name==="exec_command"),"no_terminal");
        msg.tool_calls=[{type:"function", id:"diagnostic", function:{name:"exec_command",
          arguments:JSON.stringify({cmd:'python -I -S -c "print('+n+'*17)"'})}}];
      } else {
        const result=payload.messages.find((m:any)=>m.tool_call_id==="diagnostic");
        check(out && calls===2 && result?.content.includes("Process exited with code 0")
          && result.content.includes(String(n*17)), "terminal_check");
        msg.content=String(n*17);
      }
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({choices:[{message:msg,finish_reason:msg.tool_calls?"tool_calls":"stop"}]}));
    } catch {res.writeHead(400).end();}
  });
  mock.listen(0,"127.0.0.1"); await once(mock,"listening");
  try {
    const address=mock.address();
    check(address && typeof address==="object","loopback");
    const result=await run(["--baseurl","http://127.0.0.1:"+address.port+"/v1","--key",key,"prompt",
      "在临时目录运行 Python，验证乘法。"]);
    const lines=(await readFile(result.trace,"utf8")).trim().split("\n").map(x=>JSON.parse(x));
    check(result.answer===String(n*17) && lines.some(x=>x.role==="tool") && !JSON.stringify(lines).includes(key),
      "check_failed");
    console.log("自检通过。使用本地模拟网关，Codex 已执行 Python 并回传结果。");
    console.log("轨迹",result.trace);
  } finally { mock.close(); mock.closeAllConnections(); }
}

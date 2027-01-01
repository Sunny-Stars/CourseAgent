// Optional user-started localhost transport for the packaged public web MCP.
// One socket = one fresh tool process. Never accept a path, environment or command.
import {createServer,createConnection,type Socket} from "node:net";
import {randomBytes,timingSafeEqual} from "node:crypto";
import {spawn} from "node:child_process";
import {join,resolve} from "node:path";
import {once} from "node:events";
import {networkEnv} from "./providers.ts";

function attach(socket:Socket,key:Buffer){
  socket.on("error",()=>socket.destroy());
  socket.setTimeout(4000,()=>socket.destroy());
  let header=Buffer.alloc(0);
  function handshake(chunk:Buffer){
    header=Buffer.concat([header,chunk]);
    if(header.length>512)return socket.destroy();
    if(!header.includes(10))return;
    socket.off("data",handshake);
    socket.pause();
    const m=/^([a-f0-9]{64}) (0|1) (\d{1,3}) (\d{13})\n$/.exec(header.toString("utf8"));
    if(!m || !timingSafeEqual(key,Buffer.from(m[1],"hex")))return socket.destroy();
    const budget=Number(m[3]),until=Number(m[4]),ms=until-Date.now();
    if(budget<1 || budget>128 || ms<1 || ms>3600000)return socket.destroy();
    socket.setTimeout(0);
    const env:NodeJS.ProcessEnv={};
    for(const k of ["WINDIR","SYSTEMROOT","SYSTEMDRIVE","PATH","PATHEXT","TEMP","TMP","APPDATA","LOCALAPPDATA",
      "USERPROFILE","HOME","PROGRAMFILES","PROGRAMFILES(X86)",...networkEnv]){
      if(process.env[k])env[k]=process.env[k];
    }
    env.NODE_USE_ENV_PROXY="1";
    env.HB_MEDIA_PYTHON=resolve(import.meta.dirname,"../../../python/python.exe");
    const child=spawn(process.execPath,[join(import.meta.dirname,"server.ts"),"--calls="+budget,"--until="+until,
      ...(m[2]==="1"?["--cli"]:[])],{env,cwd:import.meta.dirname,windowsHide:true,stdio:["pipe","pipe","ignore"]});
    child.on("error",()=>socket.destroy());
    child.stdin.on("error",()=>socket.destroy());
    child.once("exit",()=>socket.end());
    const deadline=setTimeout(()=>socket.destroy(),ms+2000);
    socket.once("close",()=>{
      clearTimeout(deadline);
      child.stdin.end();
      setTimeout(()=>{if(child.exitCode===null)child.kill();},2000).unref();
    });
    socket.write("OK\n");
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  }
  socket.on("data",handshake);
}

export async function startHost(){
  const key=randomBytes(32);
  const sockets=new Set<Socket>();
  const server=createServer(s=>{
    if(sockets.size>=16)return s.destroy();
    sockets.add(s);
    s.once("close",()=>sockets.delete(s));
    attach(s,key);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const addr=server.address();
  if(!addr || typeof addr==="string")throw Error("host_start_failed");
  return {endpoint:addr.port+"-"+key.toString("hex"),close(){
    server.close();
    for(const s of sockets)s.destroy();
  }};
}

export async function forward(endpoint:string,cli:boolean,calls:string,until:string){
  const m=/^(\d{1,5})-([a-f0-9]{64})$/.exec(endpoint);
  if(!m)throw Error("invalid_local_host");
  const s=createConnection(Number(m[1]),"127.0.0.1");
  s.on("error",()=>s.destroy());
  s.setTimeout(4000,()=>s.destroy());
  s.once("close",()=>process.exit(0));
  s.write([m[2],Number(cli),calls,until].join(" ")+"\n");
  let ack="";
  function ready(chunk:Buffer){
    ack+=chunk.toString("utf8");
    if(!"OK\n".startsWith(ack))return s.destroy();
    if(ack!=="OK\n")return;
    s.off("data",ready);
    s.setTimeout(0);
    s.pipe(process.stdout);
    process.stdin.pipe(s);
  }
  s.on("data",ready);
}

if(import.meta.main){
  const host=await startHost();
  try{
    const terminal=spawn(join(process.env.SystemRoot!,"System32","cmd.exe"),["/d","/k"],
      {stdio:"inherit",env:{...process.env,HB_WEB_HOST:host.endpoint}});
    console.error("CourseAgent web session ready. Type exit to close.");
    await once(terminal,"exit");
  }finally{host.close();}
}

import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {Retrieval} from "../交付/CourseAgent/lab/m5/web/retrieval.ts";
import {fixture,site,fake} from "../lab/m5/web/tests/fixtures.ts";
const {net}=fixture();
const python=fileURLToPath(new URL("../交付/CourseAgent/python/python.exe",import.meta.url));
const page="<title>Test</title><nav>NOISE</nav><article><table><tr><th>区域</th><th>面积</th></tr><tr><td>北</td><td>20,000</td></tr></table></article>";
const web=new Retrieval({...fake,python},{...net,async send(t,s,o){
  if(t.url.pathname==="/table")return {status:200,headers:{"content-type":"text/html"},bytes:Buffer.from(page)};
  return net.send(t,s,o);
}});
try {
 const doc=await web.open({url:site+"/table",mode:"crawl4ai"});
 console.log(doc);
 assert.ok(doc.ok && doc.text.includes("20,000") && doc.text.includes("区域 | 面积") && !doc.text.includes("NOISE"));
 assert.equal((await web.open({url:site+"/challenge",mode:"crawl4ai"})).error,"access_denied");
 assert.equal((await web.open({url:site+"/private",mode:"crawl4ai"})).ok,false);
 const browser=await web.open({url:site+"/stats",mode:"browser"});
 console.log(browser);
 assert.equal(browser.via,"browser");
 assert.ok(browser.ok && !browser.text.includes("Loading"));
}finally{await web.close()}

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extname } from "node:path/posix";
import { internet, publicURL } from "../../lab/m5/web/net.ts";
import { decodeMedia } from "../../lab/m5/web/providers.ts";
import { MiB, check, readBounded, type Privacy } from "./protocol.ts";

async function getAttachment(url: URL, endpoint: URL, signal: AbortSignal) {
  check(!url.username && !url.password && url.href.length < 8192, "invalid_attachment");
  if (url.origin === endpoint.origin) {
    const r = await fetch(url, {signal, redirect:"error"});
    check(r.status === 200 && r.body, "attachment_http");
    return readBounded(r.body as any, 8 * MiB);
  }
  check(url.protocol === "https:", "attachment_transport");
  // A signed query is for this resource only. Validate the host separately.
  const unsigned = publicURL(url.origin + url.pathname);
  const target = await internet.resolve(unsigned, signal);
  const reply = await internet.send({...target,url},signal,{maxBytes:8*MiB});
  check(reply.status === 200,"attachment_http");
  return reply.bytes;
}

export async function prepare(prompt: string, endpoint: URL, privacy: Privacy, work: string,
                              python: string, deadline: AbortSignal) {
  const items: { url:URL; image:boolean }[] = [];
  const question = prompt.replace(/(!?)\[([^\]\r\n]*)\]\((https?:\/\/[^\s)]+)\)/gu, (match, img, name, raw) => {
    if (!img && !/^附件\s*\d+$/.test(name)) return match;
    check(items.length < 8, "attachment_count");
    const url = new URL(raw);
    privacy.add(raw, ...[...url.searchParams.values()].filter(s=>s.length>=12));
    items.push({url,image:!!img});
    return "[附件 " + items.length + "]";
  });
  const images: string[] = [];
  const descriptions: string[] = [];
  const input = join(work,"attachments");
  await mkdir(input);
  await mkdir(join(work,"outputs"));
  let total = 0, previewBytes = 0;
  for (const [i, item] of items.entries()) {
    const signal = AbortSignal.any([deadline,AbortSignal.timeout(15500)]);
    const bytes = await getAttachment(item.url,endpoint,signal);
    total += bytes.length;
    check(bytes.length && total <= 32 * MiB,"attachments_limit");
    const pdf = bytes.subarray(0,5).toString() === "%PDF-";
    const ext = extname(item.url.pathname).toLowerCase();
    const visual = item.image || [".png",".jpg",".jpeg",".webp",".gif",".bmp"].includes(ext) ||
      bytes.subarray(1,4).toString()==="PNG" || (bytes[0]===255 && bytes[1]===216);
    const name = String(i+1);
    const prefix = "附件 " + name + " — ";
    if (visual || pdf) {
      const doc = await decodeMedia(python,bytes,signal);
      const labels: string[] = [];
      for (const pic of doc.images) {
        const file = name + "-p" + pic.page + ".jpg";
        const data = Buffer.from(pic.jpeg,"base64");
        previewBytes += data.length;
        check(previewBytes <= 13 * MiB,"images_limit");
        await writeFile(join(input,file),data,{flag:"wx"});
        images.push(join(input,file));
        labels.push("attachments/" + file);
      }
      if (pdf) {
        await writeFile(join(input,name+".pdf"),bytes,{flag:"wx"});
        if (doc.text) await writeFile(join(input,name+".txt"),doc.text,{flag:"wx"});
        descriptions.push(prefix+"PDF 共 "+doc.pages+" 页，原件 attachments/"+name+".pdf"+
          (doc.text ? "。可提取文字在 attachments/"+name+".txt，最多 50 页或 120000 字" : "。没有可用文字层")+
          "。图像预览仅含 "+labels.join(", "));
      } else descriptions.push(prefix+labels.join(", "));
    } else {
      const suffix = [".csv",".tsv",".json",".txt",".md",".xml",".xlsx",".docx",".zip"].includes(ext) ? ext : ".bin";
      await writeFile(join(input,name+suffix),bytes,{flag:"wx"});
      descriptions.push(prefix+"attachments/"+name+suffix+" ("+bytes.length+" bytes)");
    }
  }
  const clean = privacy.clean(question);
  const full = clean + (descriptions.length ? "\n\n本题附件已在工作区准备好，按编号对应。\n"+descriptions.join("\n") : "");
  return { question:clean, full, images };
}

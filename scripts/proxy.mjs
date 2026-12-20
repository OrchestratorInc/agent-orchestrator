// Recording proxy: logs every outbound attempt and refuses it. Nothing is forwarded.
import http from "node:http"; import fs from "node:fs";
const log=process.argv[2]; const w=(s)=>fs.appendFileSync(log,`${new Date().toISOString()} ${s}\n`);
const s=http.createServer((q,r)=>{w(`${q.method} ${q.url}`);r.writeHead(403);r.end("blocked");});
s.on("connect",(q,sock)=>{w(`CONNECT ${q.url}`);sock.on("error",()=>{});sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");});
s.listen(Number(process.argv[3]),"127.0.0.1",()=>w("proxy up"));

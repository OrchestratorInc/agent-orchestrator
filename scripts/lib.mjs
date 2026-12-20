import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { createRequire } from "node:module";
const vars=Object.fromEntries(fs.readFileSync(new URL("./vars",import.meta.url),"utf8").trim().split("\n").map(l=>l.split("=")));
export const {R,PORT,CDP}=vars; export const FILE=path.join(R,"state/data/mobile/push-devices.json"); export const API=`http://127.0.0.1:${PORT}/api/v1`;
const require=createRequire(path.join(R,"wt/frontend/package.json"));
export const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
export const tok=(s)=>`ExponentPushToken[${s}]`;
export const bigTok=(n,c="t")=>`ExpoPushToken[${c.repeat(n-"ExpoPushToken[]".length)}]`;
export const seed=(devices,extra={})=>{fs.mkdirSync(path.dirname(FILE),{recursive:true,mode:0o700});fs.writeFileSync(FILE,JSON.stringify({devices,...extra}),{mode:0o600});};
export const disk=()=>{const b=fs.readFileSync(FILE);return {sha:crypto.createHash("sha256").update(b).digest("hex").slice(0,16),mtime:fs.statSync(FILE).mtimeMs,mode:(fs.statSync(FILE).mode&0o777).toString(8),devices:JSON.parse(b).devices,text:b.toString()};};
export async function post(body){const raw=typeof body==="string"?body:JSON.stringify(body);const r=await fetch(`${API}/push/devices`,{method:"POST",headers:{"content-type":"application/json"},body:raw});const j=await r.json().catch(()=>null);return {status:r.status,code:j?.code??j?.error?.code,message:j?.message,json:j};}
export const roster=async()=>(await (await fetch(`${API}/mobile/devices`)).json()).devices;
export async function page(){const {chromium}=require("@playwright/test");const b=await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);for(let i=0;i<60;i++){for(const c of b.contexts())for(const p of c.pages()){if(/^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(p.url())||p.url().startsWith("app://"))return {b,p};}await sleep(500);}throw new Error("no app window: "+b.contexts().flatMap(c=>c.pages().map(p=>p.url())));}
// What the window shows: one entry per roster row, read from the rendered DOM.
export const uiRows=(p)=>p.evaluate(()=>{const b=[...document.querySelectorAll('[role=listitem]')].filter(li=>li.querySelector('button[aria-label^="Remove "],button[aria-label^="Undo removing"]'));return b.map(li=>({name:(li.querySelector('button').getAttribute('aria-label')||'').replace(/^(Remove|Undo removing) /,''),text:li.innerText.replace(/\s+/g,' ').slice(0,90),visible:li.getClientRects().length>0}));});
export async function uiWait(p,fn,ms=9000){const t=Date.now();let r;while(Date.now()-t<ms){r=await uiRows(p);if(fn(r))return r;await sleep(250);}throw Object.assign(new Error("UI did not reach expected state; rows="+JSON.stringify(r.map(x=>x.name.slice(0,30)))),{rows:r});}
const out=[];export function check(layer,name,ok,detail=""){out.push({layer,name,ok,detail});console.log(`${ok?"PASS":"FAIL"} [${layer}] ${name}${detail!==""?" :: "+detail:""}`);}
export function finish(phase){fs.writeFileSync(path.join(R,`result-${phase}.json`),JSON.stringify(out,null,1));const f=out.filter(x=>!x.ok).length;console.log(`== ${phase}: ${out.length-f}/${out.length} passed`);process.exit(f?1:0);}

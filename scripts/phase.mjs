import fs from "node:fs"; import path from "node:path";
import {R,post,roster,disk,page,uiRows,uiWait,check,finish,tok,bigTok,sleep,FILE} from "./lib.mjs";
import {BIG} from "./seed.mjs";
const phase=process.argv[2]; const {b,p}=await page();
const shot=(n)=>p.screenshot({path:path.join(R,"shots",`${phase}-${n}.png`)});
const names=(r)=>r.map(x=>x.name); const row=(d,id)=>d.devices.find(x=>x.installId===id);
const S=path.join(R,"carry.json"); const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// A rejected request must leave status/code right, file bytes+mtime identical and the roster API identical.
async function rejected(label,body,status,code){const a=disk(),ra=await roster();const r=await post(body);const z=disk(),rz=await roster();
 check("live daemon",`reject ${label} -> ${status} ${code}`,r.status===status&&r.code===code,`got ${r.status} ${r.code}`);
 check("disk",`  ${label}: file bytes and mtime unchanged`,a.sha===z.sha&&a.mtime===z.mtime&&eq(ra,rz));return r;}
async function ok(label,body,verify){const r=await post(body);const d=disk();let v=true,det=`${r.status}`;if(verify){[v,det]=verify(d,r);}check("live daemon",label,r.status===200&&v,det);return d;}
try{
if(phase==="p1"){
 let r=await uiWait(p,r=>r.length===5); check("desktop UI","seeded roster shows 5 devices",true,names(r).map(n=>n.slice(0,28)).join(" | ")); await shot("1-seeded");
 let d=disk(); check("disk","legacy row without install ID got a synthesized legacy- ID",d.devices.filter(x=>x.installId?.startsWith("legacy-")&&x.deviceName==="Legacy NoID iPhone").length===1);
 check("disk","old muted/removed keys dropped on migration, mode 0600",!/muted|removed/.test(d.text)&&d.mode==="600",d.mode);
 await ok("new registration accepted",{installId:"syn-iphone",token:tok("iph-1"),platform:"ios",deviceName:"Synthetic iPhone",hostName:"synthetic-host"},d=>[d.devices.length===6,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===6&&names(r).includes("Synthetic iPhone")); check("desktop UI","new device appears without reload",true);
 const created=row(disk(),"syn-iphone").createdAt; await sleep(1100);
 await ok("token refresh replaces token, keeps one row and createdAt",{installId:"syn-iphone",token:tok("iph-2"),platform:"ios",deviceName:"Synthetic iPhone renamed"},d=>{const x=row(d,"syn-iphone");return [d.devices.length===6&&x.token===tok("iph-2")&&x.createdAt===created&&x.lastSeenAt>created&&x.hostName==="synthetic-host"&&!d.text.includes(tok("iph-1")),`rows=${d.devices.length}`];});
 await uiWait(p,r=>r.length===6&&names(r).includes("Synthetic iPhone renamed")&&!names(r).includes("Synthetic iPhone")); check("desktop UI","refreshed device stays one row and shows its new name",true);
 await ok("tokenless announce keeps the working token",{installId:"syn-iphone",platform:"ios",deviceName:"Synthetic iPhone renamed"},d=>[row(d,"syn-iphone").token===tok("iph-2"),""]);
 await ok("old app without install ID refreshes by token, no duplicate",{token:tok("legacy-noid"),platform:"ios",deviceName:"Legacy NoID iPhone"},d=>[d.devices.length===6&&d.devices.filter(x=>x.token===tok("legacy-noid")).length===1,`rows=${d.devices.length}`]);
 const lc=disk().devices.find(x=>x.token===tok("legacy-noid")).createdAt;
 await ok("upgraded app announces real ID first (second row)",{installId:"real-upgraded",platform:"ios",deviceName:"Upgraded iPhone"},d=>[d.devices.length===7,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===7); await shot("2-before-merge");
 await ok("then registers its token: rows merge, pairing date kept",{installId:"real-upgraded",token:tok("legacy-noid"),platform:"ios",deviceName:"Upgraded iPhone"},d=>[d.devices.length===6&&row(d,"real-upgraded").createdAt===lc&&d.devices.filter(x=>x.token===tok("legacy-noid")).length===1,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===6&&names(r).includes("Upgraded iPhone")&&!names(r).includes("Legacy NoID iPhone")); check("desktop UI","merged phone shows once, legacy row gone",true); await shot("3-merged");
 await ok("unchanged oversized legacy row refreshes",BIG,d=>[row(d,"legacy-big").token===BIG.token,"513-byte token kept"]);
 await rejected("changed oversized name",{...BIG,deviceName:"X"+BIG.deviceName.slice(1)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("rotated oversized token",{...BIG,token:bigTok(513,"x")},400,"PUSH_FIELD_TOO_LONG");
 await rejected("merge oversized token into a device that has its own token",{installId:"syn-pixel",token:BIG.token,platform:"android",deviceName:"Synthetic Pixel"},400,"PUSH_FIELD_TOO_LONG");
 await rejected("merge oversized token into an announced, tokenless device",{installId:"syn-ipad",token:BIG.token,platform:"ios",deviceName:"Synthetic iPad (no token)"},400,"PUSH_FIELD_TOO_LONG");
 await ok("oversized legacy row can rotate to a normal token",{...BIG,token:tok("big-rotated")},d=>[row(d,"legacy-big").token===tok("big-rotated")&&row(d,"legacy-big").deviceName===BIG.deviceName,""]);
 const before=await uiWait(p,r=>r.length===6); const id={installId:"syn-pixel"};
 await rejected("malformed token",{...id,token:"garbage"},400,"INVALID_PUSH_TOKEN");
 await rejected("invalid JSON","{nope",400,"INVALID_JSON");
 await rejected("trailing data after JSON",JSON.stringify(id)+"{}",400,"INVALID_JSON");
 await rejected("no identity",{platform:"ios"},400,"MISSING_DEVICE_IDENTITY");
 await rejected("platform 33 bytes",{...id,platform:"q".repeat(33)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("device name 257 bytes",{...id,deviceName:"q".repeat(257)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("device name 129 x 2-byte chars",{...id,deviceName:"é".repeat(129)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("host name 257 bytes",{...id,hostName:"q".repeat(257)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("install ID 257 bytes",{installId:"q".repeat(257)},400,"PUSH_FIELD_TOO_LONG");
 await rejected("token 513 bytes",{...id,token:bigTok(513,"z")},400,"PUSH_FIELD_TOO_LONG");
 const pix={installId:"syn-pixel",token:tok("pixel-1"),platform:"android",deviceName:"Synthetic Pixel"}; const pad=(n)=>{const s=JSON.stringify(pix);return s+" ".repeat(n-s.length);};
 await rejected("body 4097 bytes",pad(4097),413,"PUSH_BODY_TOO_LARGE");
 await sleep(3500); check("desktop UI","roster unchanged after the rejected updates (one full poll later)",eq(await uiRows(p),before));
 await ok("body of exactly 4096 bytes accepted",pad(4096)); await shot("4-after-rejections");
 fs.writeFileSync(S,JSON.stringify({sha:disk().sha,names:names(await uiRows(p)),roster:await roster()}));
}
if(phase==="p2"){
 const c=JSON.parse(fs.readFileSync(S)); const r=await uiWait(p,r=>r.length===c.names.length); check("desktop UI","same devices shown after full app restart",eq(names(r),c.names),`${r.length} rows`); await shot("1-after-restart");
 check("disk","file byte-identical across restart",disk().sha===c.sha);
 const k=(x)=>[...x].sort((a,b)=>a.id.localeCompare(b.id)).map(({live,...o})=>o); check("live daemon","roster API identical across restart",eq(k(await roster()),k(c.roster)));
 await ok("token refresh works after restart",{installId:"syn-iphone",token:tok("iph-3"),platform:"ios",deviceName:"Synthetic iPhone renamed"},d=>[row(d,"syn-iphone").token===tok("iph-3")&&d.devices.length===6,""]);
 // Remove via the real button: Undo first, then let it commit.
 await p.getByRole("button",{name:"Remove Synthetic MacBook"}).click(); await p.getByRole("button",{name:"Undo removing Synthetic MacBook"}).click(); await sleep(2600);
 check("desktop UI","Undo keeps the device",names(await uiRows(p)).includes("Synthetic MacBook")&&!!row(disk(),"syn-mac"));
 await p.getByRole("button",{name:"Remove Synthetic MacBook"}).click(); await shot("2-undo-window"); await uiWait(p,r=>r.length===5&&!names(r).includes("Synthetic MacBook"));
 check("desktop UI","Remove button deletes the device",!row(disk(),"syn-mac"),"row gone from window and file");
}
if(phase==="p3"){
 let r=await uiWait(p,r=>r.length===62); check("desktop UI","62 seeded devices listed",true);
 await ok("63rd device accepted",{installId:"new-63",token:tok("n63"),platform:"ios",deviceName:"Device 63"}); await ok("64th device accepted",{installId:"new-64",platform:"ios",deviceName:"Device 64"},d=>[d.devices.length===64,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===64); check("desktop UI","window shows 64 devices at capacity",true);
 const f=await rejected("65th device",{installId:"new-65",token:tok("n65"),platform:"ios",deviceName:"Device 65"},409,"PUSH_REGISTRY_FULL"); console.log("   message:",f.message);
 await rejected("65th, old app without install ID",{token:tok("n66"),deviceName:"Device 66"},409,"PUSH_REGISTRY_FULL");
 await sleep(3500); r=await uiRows(p); check("desktop UI","rejected 65th device never appears",r.length===64&&!names(r).some(n=>/Device 6[56]/.test(n)));
 await p.getByRole("button",{name:"Remove Device 64"}).scrollIntoViewIfNeeded(); await shot("1-at-capacity");
 await ok("token refresh at capacity",{installId:"cap-00",token:tok("cap-0-new"),platform:"ios",deviceName:"Capacity phone 00"},d=>[d.devices.length===64&&row(d,"cap-00").token===tok("cap-0-new"),""]);
 await ok("re-key by token at capacity",{installId:"cap-01-new",token:tok("cap-1"),platform:"android",deviceName:"Capacity phone 01"},d=>[d.devices.length===64&&!row(d,"cap-01")&&!!row(d,"cap-01-new"),""]);
 await ok("merge at capacity frees a slot",{installId:"new-64",token:tok("n63"),platform:"ios",deviceName:"Device 64"},d=>[d.devices.length===63,`rows=${d.devices.length}`]);
 await ok("freed slot accepts a new device",{installId:"new-65",token:tok("n65"),platform:"ios",deviceName:"Device 65"},d=>[d.devices.length===64,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===64&&names(r).includes("Device 65")&&!names(r).includes("Device 63")); check("desktop UI","window follows merge and new device",true);
 await p.getByRole("button",{name:"Remove Device 65"}).click(); await uiWait(p,r=>r.length===63); await ok("slot freed by the Remove button accepts a device",{installId:"after-remove",platform:"ios",deviceName:"Device after remove"},d=>[d.devices.length===64,`rows=${d.devices.length}`]);
 await uiWait(p,r=>r.length===64&&names(r).includes("Device after remove")); check("desktop UI","replacement device appears at capacity",true);
 fs.writeFileSync(S,JSON.stringify({sha:disk().sha,names:names(await uiRows(p))}));
}
if(phase==="p4"){
 const c=JSON.parse(fs.readFileSync(S)); const r=await uiWait(p,r=>r.length===64); check("desktop UI","full roster of 64 survives app restart",eq(names(r),c.names)); check("disk","file byte-identical across restart",disk().sha===c.sha);
 await rejected("new device still refused after restart",{installId:"new-70",deviceName:"Device 70"},409,"PUSH_REGISTRY_FULL");
}
if(phase==="p5"){
 await uiWait(p,r=>r.length===66); check("desktop UI","existing 66-device file loads in full, nothing evicted",disk().devices.length===66);
 await rejected("new device while over the limit",{installId:"new-80",deviceName:"Device 80"},409,"PUSH_REGISTRY_FULL");
 await ok("refresh works while over the limit",{installId:"cap-10",token:tok("cap-10-new"),platform:"ios",deviceName:"Capacity phone 10"},d=>[d.devices.length===66,""]);
 await ok("oversized legacy row refreshes while over the limit",BIG,d=>[d.devices.length===66,""]);
 await ok("same row refreshed by token only (no install ID)",{token:BIG.token,platform:BIG.platform,deviceName:BIG.deviceName},d=>[d.devices.length===66&&d.devices.filter(x=>x.token===BIG.token).length===1,""]);
 await ok("oversized-token row re-keys to a brand-new install ID",{...BIG,installId:"real-big"},d=>[d.devices.length===66&&row(d,"real-big")?.token===BIG.token&&!d.devices.some(x=>x.installId!=="real-big"&&x.token===BIG.token),`rows=${d.devices.length}`]);
 await shot("1-over-limit");
}
}catch(e){check("driver",`aborted: ${e.message.slice(0,600)}`,false);await shot("error").catch(()=>{});}
finish(phase);

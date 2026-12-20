// @ts-nocheck temporary CI measurement, removed before merge
import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { build } from "vite";

test("@T0 sample visible mascot animation cost", async ({ page }) => {
 test.setTimeout(120000);
 const entry = resolve("mascot-sample-entry.tsx");
 const result = await build({
  configFile:false,
  mode:"production",
  define:{"process.env.NODE_ENV":JSON.stringify("production")},
  plugins:[{ name:"mascot-sample", resolveId(id){if(id===entry)return id}, load(id){
   if(id===entry)return `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {BotMascot} from "./src/renderer/components/bots/BotMascot";
    import {BOT_CHARACTERS} from "./src/renderer/lib/bot-palette";
    const root=createRoot(document.getElementById('root'));
    window.show=(busy)=>root.render(<nav>{BOT_CHARACTERS.map((name,i)=><button key={name}><BotMascot sidebar working={i<busy} color={"blue."+name} size="sm"/>{name}</button>)}</nav>);
   `;
  }}],
  build:{write:false,lib:{entry,name:"MascotSample",formats:["iife"]}},
 });
 const output=Array.isArray(result)?result[0]:result;
 const chunk=output.output.find(item=>item.type==="chunk");
 await page.setContent('<style>body{--account-color-blue:oklch(.65 .15 250)}button{display:flex;align-items:center;gap:8px;width:210px;height:36px}svg{width:20px;height:20px}</style><div id="root"></div>');
 await page.addScriptTag({content:chunk.code});
 const devtools=await page.context().newCDPSession(page);
 await devtools.send("Performance.enable",{timeDomain:"threadTicks"});
 const metrics=async()=>Object.fromEntries((await devtools.send("Performance.getMetrics")).metrics.map(m=>[m.name,m.value]));
 for(const busy of [5,0,1,5,5,1,0,0,5,1]){
  await page.evaluate(n=>(window as unknown as {show:(busy:number)=>void}).show(n),busy);
  await expect(page.locator("nav svg")).toHaveCount(10);
  await page.waitForTimeout(450);
  const before=await metrics();
  const sample=await page.evaluate(async()=>{
   let changes=0;
   const observer=new MutationObserver(()=>changes++);
   observer.observe(document.querySelector("nav") as HTMLElement,{subtree:true,attributes:true,childList:true});
   const start=performance.now();
   await new Promise(resolve=>setTimeout(resolve,4000));
   observer.disconnect();
   return {changes,ms:performance.now()-start};
  });
  const after=await metrics();
  console.log("MASCOT_SAMPLE",JSON.stringify({busy,...sample,taskMs:(after.TaskDuration-before.TaskDuration)*1000,threadMs:(after.ThreadTime-before.ThreadTime)*1000}));
 }
});

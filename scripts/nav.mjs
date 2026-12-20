// Click through to Settings > Mobile the way a user does.
import {page,uiRows,R,sleep} from "./lib.mjs";const {p}=await page();p.setDefaultTimeout(25000);
const vis=async(n,ms=1500)=>p.getByRole("button",{name:n,exact:true}).first().isVisible({timeout:ms}).catch(()=>false);
let stable=0;for(let i=0;i<60&&stable<4;i++){const n=await p.evaluate(()=>document.querySelectorAll("button").length).catch(()=>0);stable=n>3?stable+1:0;await sleep(1000);}
for(let i=0;i<6;i++){if(await vis("Skip setup")){await p.getByRole("button",{name:"Skip setup",exact:true}).click();await sleep(1500);}else break;}
await p.screenshot({path:`${R}/shots/nav-home.png`});
await p.getByRole("button",{name:"Settings",exact:true}).first().click();await sleep(1500);
const m=p.getByText(/^(Mobile|Connect mobile)$/);console.log("mobile entries",await m.count());
await p.screenshot({path:`${R}/shots/nav-settings.png`});
for(const el of (await m.all()).reverse()){if(await el.isVisible()){await el.click().catch(e=>console.log(e.message.slice(0,80)));await sleep(1500);if((await uiRows(p)).length)break;}}
await p.screenshot({path:`${R}/shots/nav-mobile.png`});console.log("url",p.url(),"rows",(await uiRows(p)).map(r=>r.name.slice(0,30)));process.exit(0);

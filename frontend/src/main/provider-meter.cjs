// Fixed provider pages only. No credentials, page HTML or balances are saved by the reader.
const path=require("node:path"),fs=require("node:fs");

const pages={muse:"https://muse.ai/",cursor:"https://cursor.com/dashboard",copilot:"https://github.com/settings/copilot",gemini:"https://aistudio.google.com/rate-limit"};
const edge="C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
function permitted(id,url){
 if(typeof id!=="string"||!Object.hasOwn(pages,id))return "";
 const u=new URL(url),origin=u.origin,p=u.pathname.replace(/\/$/,"");
 if(u.username||u.password||loginURL(u))return "";
 if(id==="cursor"&&origin==="https://grok.com"&&p==="/dashboard")return "grok";
 if(origin!==new URL(pages[id]).origin)return "";
 if(id==="copilot"&&p==="/settings/copilot/features")return id;
 if(id==="muse")return p===""?id:"";
 return p===new URL(pages[id]).pathname?id:"";
}
function parse(id,raw){
 const t=raw.replace(/[\uFFFC\u200B]/g," ").replace(/\s+/g," ").trim();
 const rows=[];
 function pct(label,re){
 const m=[...t.matchAll(re)];
 if(m.length===1&&Number(m[0][1])<=100)rows.push({label,used:Number(m[0][1])});
 }
 if(id==="muse"){
 const power=[...t.matchAll(/\bPower plan Weekly limit resets on ([A-Z][a-z]{2} [0-3]?\d) (\d{1,3})% used \(([\d,]+(?:\.\d+)?[KMB]?) tokens left\)/g)];
 const extra=[...t.matchAll(/\bAdditional tokens Never expires (\d{1,3})% used \(([\d,]+(?:\.\d+)?[KMB]?) tokens left\)/g)];
 if(power.length===1&&extra.length===1&&+power[0][2]<=100&&+extra[0][1]<=100){
 rows.push({label:"Power plan",used:+power[0][2],detail:power[0][3]+" tokens left · Resets "+power[0][1]},
 {label:"Additional tokens",used:+extra[0][1],detail:extra[0][2]+" tokens left · Never expires"});
 }
 }else if(id==="copilot"&&/GitHub Copilot/i.test(t)){
 pct("Inline suggestions",/Inline suggestions\s*(\d{1,3})%\s*used/gi);
 pct("Included credits",/Included credits\s*(\d{1,3})%\s*used/gi);
 }else if(id==="cursor"&&/Included usage/i.test(t)){
 pct("Included usage",/Included usage\s+(\d{1,3})%\s*used/gi);
 }else if(id==="grok"){
 const weekly=[...t.matchAll(/(?:^| )(\d{1,3})% used (Resets [A-Z][a-z]{2} \d{1,2}, \d{4} \(UTC\)) .{0,4}Weekly included usage\b/g)];
 if(weekly.length===1&&+weekly[0][1]<=100)rows.push({label:"Weekly included",used:+weekly[0][1],detail:weekly[0][2]});
 }else if(id==="gemini"){
 if(/peak usage/i.test(t)&&/last 28 days/i.test(t))return {state:"historical"};
 }
 return rows.length && (id!=="copilot"||rows.length===2)?{state:"ok",rows,source:id}:{state:"unavailable"};
}
function loginURL(u){
 const s=u.pathname.toLowerCase();
 return ["accounts.google.com","accountscenter.meta.com","login.microsoftonline.com"].includes(u.hostname)||/(^|\/)(?:login|signin|sign-in|session|sessions|sso|auth|oauth2?|login\.php|authorize|token|refresh_token|signinchooser)(\/|$)/.test(s)||u.searchParams.has("redirect_uri");
}

function transition(id,url){
 const u=new URL(url);
 return id==="cursor"&&u.origin==="https://cursor.com"&&!u.username&&!u.password&&!loginURL(u)&&/^\/api\/dashboard\/[a-z0-9-]+$/i.test(u.pathname)
}
async function read(page,id){
 let login=false, opened=false, previous="";
 const response=await page.goto(pages[id],{waitUntil:"domcontentloaded",timeout:16000});
 if(!response?.ok())return {state:"unavailable"};
 const until=Date.now()+12500;
 while(Date.now()<until){
  await page.waitForTimeout(800);
  const url=page.url(),kind=permitted(id,url);
  if(!kind){
   if(transition(id,url)){previous="";continue}
   if(loginURL(new URL(url)))return {state:"expired"};
   return {state:"unavailable"};
  }
  login=await page.getByRole("button",{name:/^(log in|sign in|continue with google)$/i})
   .or(page.getByRole("link",{name:/^(log in|sign in)$/i})).first().isVisible();
  if(login||await page.locator('input[type=password]:visible').count()){login=true;previous="";continue}
  if(id==="muse"&&!opened){
   const b=page.getByRole("button",{name:"Settings",exact:true});
   if(await b.count()!==1||!await b.isVisible())continue;
   await b.click({timeout:2200});
   if(page.url()!==url) return {state:"unavailable"};
   await page.getByRole("menuitem",{name:/^Settings\b/}).click({timeout:2500});
   opened=true;
  }
  const area=id==="muse"?page.getByRole("dialog"):page.locator(id==="gemini"?"body":"main");
  if(await area.count()!==1||!await area.isVisible()){previous="";continue}
  const t=await area.innerText({timeout:1200});
  if(page.url()!==url||id==="muse"&&!/Settings[\s\S]*Usage/.test(t)){previous="";continue}
  const result=parse(kind,t);
  const key=JSON.stringify(result);
  if(result.state!=="unavailable"&&key===previous)return result;
  previous=key;
 }
 return {state:login?"expired":"unavailable"};
}
function navigationState(session,id,url){
 if(url.startsWith("chrome-error:")||url==="about:blank"||permitted(id,url)||transition(id,url))return;
 if(loginURL(new URL(url)))session.expired=true;
 else session.redirect=true;
}
async function guardedRead(readPage, session) {
 let result;
 try { result=await readPage() } catch { result={state:"unavailable"} }
 return session.expired?{state:"expired"}:session.redirect?{state:"redirect"}:result;
}
async function run(id){
 if(!Object.hasOwn(pages,id))throw Error();
 if(!process.env.LOCALAPPDATA)return {state:"setup"};
 const base=path.join(process.env.LOCALAPPDATA,"AO-Lab");
 const dir=path.join(base,"usage-profiles",id);
 if(!fs.existsSync(path.join(dir,"Default","Preferences")))return {state:"setup"};
 if(fs.realpathSync.native(dir).toLowerCase()!==dir.toLowerCase())throw Error();
 const {chromium}=require(path.join(base,"mcp-tools/browser/node_modules/playwright-core"));
 const launch=()=>chromium.launchPersistentContext(dir,{executablePath:edge,headless:true,chromiumSandbox:true,timeout:8000,
 acceptDownloads:false,serviceWorkers:"block",permissions:[],args:["--disable-notifications","--disable-sync","--disable-extensions","--disable-background-mode","--mute-audio"]});
 const ctx=await launch().catch(async err=>{
 if(!/ProcessSingleton|profile.*(?:in use|lock)/i.test(err.message))throw err;
 await new Promise(r=>setTimeout(r,1200));
 return launch()
 });
 const watchdog=setTimeout(()=>ctx.close().catch(()=>{}),31000);
 try{
 const page=await ctx.newPage();
 ctx.on("page",p=>p.close().catch(()=>{}));
 page.on("dialog",d=>d.dismiss().catch(()=>{}));
 for(const other of ctx.pages())if(other!==page)await other.close();
 // Normal provider requests, no HTTP cache. Also check committed pages since HTTP redirects can bypass routing.
 const session={expired:false,redirect:false};
 page.on("framenavigated",frame=>{
  if(frame===page.mainFrame())navigationState(session,id,frame.url());
 });
 await ctx.route("**/*",route=>{
  const req=route.request();
  if(req.isNavigationRequest()&&req.frame()===page.mainFrame()&&
    (req.method()!=="GET"||(!permitted(id,req.url())&&!transition(id,req.url())))){
    navigationState(session,id,req.url());
    return route.abort();
  }
  return route.continue();
 });

 return await guardedRead(()=>read(page,id),session);
 }finally{clearTimeout(watchdog);await ctx.close()}
}
module.exports={navigationState,guardedRead,parse,permitted,transition,run};
if(require.main===module) void run(process.argv[2]).catch(()=>({state:"unavailable"})).then(v=>process.stdout.write(JSON.stringify(v)));

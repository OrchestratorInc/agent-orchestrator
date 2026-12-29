const pages={muse:"https://dev.meta.ai/usage",copilot:"https://github.com/settings/copilot",cursor:"https://grok.com/dashboard",gemini:"https://aistudio.google.com/rate-limit"};
const host="local.ao.meters";
const state=chrome.storage.session;
let running=false;
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function refresh(force=false){
 if(running)return;
 running=true;
 try {
  for(const [id,url] of Object.entries(pages)){
   if(!force && (await state.get(id))[id]==="paused")continue;
   const tab=await chrome.tabs.create({url,active:false});
   await state.set({[id]:tab.id});
   for(let i=0;i<22;i++){
    await pause(1000);
    if((await state.get(id))[id]!==tab.id)break;
   }
   if((await state.get(id))[id]===tab.id){
    await state.set({[id]:"paused"});
    await chrome.runtime.sendNativeMessage(host,{id,rows:[]}).catch(()=>{});
   }
   const t=await chrome.tabs.get(tab.id).catch(()=>null);
   if(t && !t.active && !t.pinned && !t.audible && !(await state.get("keep"+tab.id))["keep"+tab.id])await chrome.tabs.remove(tab.id).catch(()=>{});
   await state.remove("keep"+tab.id);
  }
 }finally{running=false;}
}
chrome.tabs.onActivated.addListener(async({tabId})=>{
 const values=await state.get(Object.keys(pages));
 if(Object.values(values).includes(tabId))await state.set({["keep"+tabId]:true});
});
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
 if(!sender.tab || sender.frameId!==0 || sender.id!==chrome.runtime.id || !Object.hasOwn(pages,msg.id) || sender.url.split(/[?#]/)[0]!==pages[msg.id])return;
 (async()=>{
    const prev=(await state.get(msg.id))[msg.id];
    if(typeof prev==="number" && prev!==sender.tab.id)return false;
    const ok=await chrome.runtime.sendNativeMessage(host,{id:msg.id,rows:msg.rows});
    if(ok===true)await state.set({[msg.id]:"ok"});
    return ok;
 })().then(reply).catch(()=>reply(false));
 return true;
});
chrome.runtime.onInstalled.addListener(()=>{chrome.alarms.create("refresh",{periodInMinutes:15});refresh()});
chrome.runtime.onStartup.addListener(()=>{chrome.alarms.create("refresh",{periodInMinutes:15});refresh()});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==="refresh")refresh()});
chrome.action.onClicked.addListener(()=>refresh(true));

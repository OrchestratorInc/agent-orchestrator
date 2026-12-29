(() => {
 const id={"dev.meta.ai":"muse","github.com":"copilot","grok.com":"cursor","aistudio.google.com":"gemini"}[location.hostname];
 if(!id)return;
 let tries=0;
 const check=()=>{
   const text=document.body?.innerText||"";
   const rows=parseMeters(id,text);
   if(rows.length>=({muse:2,copilot:2,cursor:1,gemini:3})[id] || ++tries>=15) {
     if(rows.length) chrome.runtime.sendMessage({id,rows}).catch(()=>{});
   } else setTimeout(check,900);
 };
 check();
})();

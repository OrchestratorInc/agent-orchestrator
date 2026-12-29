// Only public meter labels and numbers are returned. Never export page text.
function parseMeters(id, text, now = new Date()) {
 const s = text.replace(/[\uFFFC\u200B]/g," ").replace(/\s+/g," ").trim();
 const rows=[];
 function pct(key, regex) {
   const hit=s.match(regex);
   if (hit && +hit[1]<=100) rows.push({key,used:+hit[1],limit:100});
 }
 if(id==="muse" && /Muse Code .{1,42} subscription/i.test(s)){
   pct("current",/Current usage\s*:?\s*(\d+(?:\.\d+)?)%\s*used/i);
   pct("weekly",/Weekly limit\s*:?\s*(\d+(?:\.\d+)?)%\s*used/i);
   const match=s.match(/Weekly limit.{0,85}?Resets\s+(\d{1,2})\s+([A-Za-z]{3})\w*\s+at\s+(\d{1,2}):(\d{2})\s*([ap]m)/i);
   const week=rows.find(r=>r.key==="weekly");
   if(week && match){
    const [,day,month,h,m,ampm]=match;
    const mo="jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(month.toLowerCase());
    if(mo>=0 && +h<=12 && +h>=1 && +m<60) {
      const d=new Date(now.getFullYear(),mo,+day,+h%12+(/pm/i.test(ampm)?12:0),+m);
      if (d<now) d.setFullYear(d.getFullYear()+1);
      if(d>now && d-now<8*86400000 && d.getDate()===+day) week.reset=d.getTime();
    }
   }
 }else if(id==="copilot" && /GitHub Copilot/i.test(s)){
   pct("inline",/Inline suggestions\s*(\d+(?:\.\d+)?)%\s*used/i);
   pct("credits",/Included credits\s*(\d+(?:\.\d+)?)%\s*used/i);
 }else if(id==="cursor" && /Weekly included usage/i.test(s)){
   pct("cursorWeek",/(\d+(?:\.\d+)?)\s*%\s*used\s*Weekly included usage/i);
 }else if(id==="gemini" && /Peak usage per model compared to its limit over the last 28 days/i.test(s) && /Default Gemini Project/i.test(s)){
   const data=s.match(/Gemini Helium\s+Text-out models\s+([\d.,KM\s/]+)\s+View in charts/i);
   const n=t=>Number(t.replaceAll(",","").replace(/[KM]$/i,""))*(/K$/i.test(t)?1000:/M$/i.test(t)?1e6:1);
   const parts=data && [...data[1].matchAll(/([\d.,]+[KM]?)\s*\/\s*([\d.,]+[KM]?)/gi)];
   if(parts?.length===3) parts.forEach((v,i)=>{if(n(v[2])>0 && n(v[1])>=0) rows.push({key:["rpm","tpm","rpd"][i],used:n(v[1]),limit:n(v[2])})});
 }
 return rows;
}
if(typeof module!=="undefined")module.exports=parseMeters;

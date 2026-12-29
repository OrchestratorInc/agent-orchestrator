const {test}=require("node:test"),assert=require("node:assert/strict");
const {parse,permitted,transition,run}=require("./provider-meter.cjs");
const muse="Power plan Weekly limit resets on Jan 4 13% used (434M tokens left) Additional tokens Never expires 31% used (691M tokens left)";
void test("both Muse buckets and distinct terms",()=>{
 const r=parse("muse",muse);
 assert.deepEqual(r.rows.map(x=>x.used),[13,31]);
 assert.match(r.rows[1].detail,/691M tokens left · Never expires/);
 for(const bad of [muse+muse,"Everyday usage",muse.replace("13%","101%"),muse.split("Additional")[0]])assert.equal(parse("muse",bad).state,"unavailable");
});
void test("Copilot needs both labels",()=>{
 const t="GitHub Copilot Inline suggestions 0% used Included credits 100% used";
 assert.deepEqual(parse("copilot",t).rows.map(x=>x.used),[0,100]);
 assert.equal(parse("copilot",t+t).state,"unavailable");
});
void test("Grok has its own source and reset",()=>{
 const t="Free Upgrade 0% used Resets Jan 4, 2027 (UTC) x Weekly included usage";
 assert.equal(parse("grok",t).source,"grok");
 assert.equal(parse("cursor",t).state,"unavailable");
 assert.equal(parse("grok","0% used weekly").state,"unavailable");
});
void test("peaks never become remaining amounts",()=>assert.deepEqual(parse("gemini","Peak usage last 28 days 1 / 10"),{state:"historical"}));
void test("reject other pages, cross-account redirects and profile paths",async()=>{
 assert.equal(permitted("copilot","https://github.com/settings/copilot/features"),"copilot");
 assert.equal(permitted("cursor","https://grok.com/dashboard"),"grok");
 for(const url of ["https://muse.ai.evil.com/","https://muse.ai/login","https://grok.com/dashboard","https://muse.ai/?redirect_uri=x","http://muse.ai/"])assert.equal(permitted("muse",url),"");
 assert.equal(transition("cursor","https://other.com/api/dashboard/test"),false);
 await assert.rejects(run("../other"));
});
void test("blocked login redirect overrides normal unavailable, otherwise valid and thrown results",async()=>{
 const {guardedRead}=require("./provider-meter.cjs");
 for(const result of [{state:"unavailable"},{state:"ok",rows:[{used:0}]},null]){
 const session={expired:false};
 const r=await guardedRead(async()=>{session.expired=true;if(!result)throw Error();return result},session);
 assert.deepEqual(r,{state:"expired"});
 }
});
void test("committed login and unexpected redirects stop polling even after returning to dashboard",async()=>{
 const {navigationState,guardedRead}=require("./provider-meter.cjs");
 for(const [url,state] of [["https://github.com/login","expired"],["https://invalid.example/challenge","redirect"],["https://github.com/settings/copilot/features","ok"]]){
 const session={};
 const r=await guardedRead(async()=>{navigationState(session,"copilot",url);navigationState(session,"copilot","https://github.com/settings/copilot");return {state:"ok"}},session);
 assert.deepEqual(r,{state});
 }
});
void test("network failure retries, transport errors do not reset prior login or redirect",async()=>{
 const {navigationState,guardedRead}=require("./provider-meter.cjs");
 for(const [session,state] of [[{},"unavailable"],[{expired:true},"expired"],[{redirect:true},"redirect"]]){
 assert.deepEqual(await guardedRead(async()=>{navigationState(session,"muse","chrome-error://chromewebdata/");throw Error()},session),{state});
 }
});

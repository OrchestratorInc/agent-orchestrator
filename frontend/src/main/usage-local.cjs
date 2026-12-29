// Local Windows distribution only. Expose only numeric readings to the main app.
const { ipcMain, app } = require("electron");
const { execFile, spawn } = require("node:child_process");
const path = require("node:path"),
	fs = require("node:fs"),
	os = require("node:os");
const local = process.env.LOCALAPPDATA;
const opts = { cwd: os.homedir(), windowsHide: true, timeout: 18000, maxBuffer: 65536 };
const run = (file, args) =>
	new Promise((resolve, reject) =>
		execFile(file, args, opts, (error, stdout) => {
			if (error) return reject(error);
			try {
				resolve(JSON.parse(stdout));
			} catch {
				reject(new Error("bad response"));
			}
		}),
	);
const amount = (n) => Number.isFinite(n) && n >= 0;
const usd = (label, used, left) => ({ label, used, left, unit: "USD" });
async function router() {
	const a = await run(path.join(process.resourcesPath, "ao-usage.exe"), []);
	const rows = [];
	if (amount(a.total_credits) && amount(a.total_usage))
		rows.push(usd("Shared account", a.total_usage, Math.max(0, a.total_credits - a.total_usage)));
	if (amount(a.limit) && amount(a.limit_remaining) && a.limit_remaining <= a.limit)
		rows.push(usd("Key cap (separate from balance)", a.limit - a.limit_remaining, a.limit_remaining));
	else if (amount(a.usage)) rows.push(usd("Key lifetime", a.usage, null));
	if (!rows.length) throw Error("no readings");
	return rows;
}
async function museCli() {
	const dir = path.join(local, "Programs", "muse");
	const name = fs
		.readdirSync(dir)
		.filter((n) => /^muse-bin-[\d.]+-R[\d.]+\.exe$/i.test(n))
		.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
	if (!name) throw Error("missing CLI");
	const { schemaVersion, allowance, reason } = await run(path.join(dir, name), ["usage", "--json"]);
	if (schemaVersion === 1 && reason === "server_sent_no_usage" && !allowance) return [];
	if (schemaVersion !== 1 || !allowance) throw Error("invalid response");
	const rows = [];
 const now=Date.now();
 if(!amount(allowance.asOfMs)||Math.abs(now-allowance.asOfMs)>120000) throw Error("stale");
 const plan=["Muse Code Everyday Usage","Muse Code Power Usage","Muse Code Heavy Usage"].includes(allowance.tier)? allowance.tier : "Muse Code subscription";
 for(const [w,label,durationMinutes] of [[allowance.window,"Session (5h)",300],[allowance.weekly,"Weekly",10080]]){
  if(!w || !amount(w.usedPercent)||w.usedPercent>100||!amount(w.resetsAtMs)||w.resetsAtMs<=now||w.resetsAtMs>now+durationMinutes*60000+120000)continue;
  rows.push({label,plan,unit:"%",used:w.usedPercent,left:100-w.usedPercent,reset:new Date(w.resetsAtMs).toISOString(),durationMinutes});
 }
 if (!rows.length) throw Error("unknown allowance");
	return rows.slice(0, 8);
}
// CLI fallback only. Muse.ai web balances are displayed separately.
function museBridge() {
	const file = process.env.AO_MUSE_USAGE_FILE || path.join(local, "AO-Lab", "muse-usage.json");
	const data = JSON.parse(fs.readFileSync(file, "utf8"));
	const now = Date.now();
	const at = Date.parse(data.at);
	if (data.id !== "muse" || data.source !== "muse-main" || !Number.isFinite(at) || Math.abs(now - at) > 45 * 60000)
		throw Error("stale bridge");
	const rows = [];
	for (const r of Array.isArray(data.rows) ? data.rows : []) {
		if (!r || typeof r.label !== "string" || r.unit !== "%" || !amount(r.used) || r.used > 100 || !amount(r.left) || r.left > 100)
			continue;
		const row = { label: r.label, plan: typeof r.plan === "string" ? r.plan : "Power plan", unit: "%", used: r.used, left: r.left };
		if (typeof r.reset === "string" && Date.parse(r.reset) > now) row.reset = new Date(r.reset).toISOString();
		if (amount(r.durationMinutes) && r.durationMinutes > 0) row.durationMinutes = r.durationMinutes;
		rows.push(row);
	}
	if (!rows.length) throw Error("no bridge readings");
	return rows.slice(0, 8);
}
async function muse() {
	try {
		const rows = await museCli();
		if (rows.length) return rows;
	} catch {
		/* fall through to the Muse main bridge */
	}
	return museBridge();
}
function iso(s) {
	return typeof s === "string" && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : undefined;
}
function copilot() {
	return new Promise((resolve, reject) => {
		const file = path.join(local, "GitHubCopilotCLI", "copilot.exe");
		const p = spawn(file, ["--headless", "--no-auto-update", "--stdio"], { ...opts, stdio: ["pipe", "pipe", "ignore"] });
		let data = Buffer.alloc(0),
			done = false;
		function finish(rows) {
			if (done) return;
			done = true;
			p.kill();
			if (rows) resolve(rows);
			else reject(Error("quota unavailable"));
		}
		p.on("error", () => finish());
		p.on("close", () => finish());
		p.stdin.on("error", () => finish());
		p.stdout.on("data", (chunk) => {
			data = Buffer.concat([data, chunk]);
			if (data.length > 262144) return finish();
			for (;;) {
				const end = data.indexOf("\r\n\r\n");
				if (end < 0) return;
				const size = Number(
					data
						.subarray(0, end)
						.toString()
						.match(/Content-Length: *(\d+)/i)?.[1],
				);
				if (!size || size > 262144) return finish();
				if (data.length < end + 4 + size) return;
				try {
					const msg = JSON.parse(data.subarray(end + 4, end + 4 + size).toString());
					data = data.subarray(end + 4 + size);
					if (msg.id !== 1) continue;
					if (msg.error || !msg.result?.quotaSnapshots || typeof msg.result.quotaSnapshots !== "object" || Array.isArray(msg.result.quotaSnapshots)) return finish();
					const rows = [];
					for (const [name, q] of Object.entries(msg.result?.quotaSnapshots || {})) {
						if (
							!/^[a-z_]{1,40}$/i.test(name) ||
							!q ||
							q.isUnlimitedEntitlement ||
							!amount(q.usedRequests) ||
							!amount(q.entitlementRequests)
						)
							continue;
						rows.push({
							label: name.replaceAll("_", " "),
							unit: "requests",
							used: q.usedRequests,
							left: Math.max(0, q.entitlementRequests - q.usedRequests),
							reset: iso(q.resetDate),
						});
					}
					return finish(rows.slice(0, 8));
				} catch {
					return finish();
				}
			}
		});
		const s = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "account.getQuota", params: {} });
		p.stdin.write("Content-Length: " + Buffer.byteLength(s) + "\r\n\r\n" + s);
	});
}
async function release() {
	const response = await fetch("https://api.github.com/repos/OrchestratorInc/agent-orchestrator/releases/latest", {
		redirect: "error",
		signal: AbortSignal.timeout(12000),
	});
	if (!response.ok) throw Error("check failed");
	const { tag_name } = await response.json();
	if (!/^v?\d+\.\d+\.\d+$/.test(tag_name)) throw Error("no stable tag");
	return tag_name;
}

function register(name, load) {
 let pending;
	ipcMain.handle("local-usage:" + name, (e) => {
		const frame = e.senderFrame;
		if (!frame || frame !== e.sender.mainFrame || !/^app:\/\/renderer\/(?:index\.html)?(?:[?#]|$)/.test(frame.url))
			throw Error("untrusted page");

		return pending ??= Promise.resolve().then(load)
 .then(rows=>({rows,at:new Date().toISOString()}))
 .catch(()=>({rows:null,at:new Date().toISOString()}))
 .finally(()=>{pending=undefined;});

	});
}
const enabled = app.isPackaged && process.platform === "win32" && !process.env.AO_DATA_DIR;
ipcMain.on("local-usage:available", (e) => { e.returnValue = enabled; });
if (enabled) {
	register("router", router);


	register("muse", muse);
	register("copilot", copilot);
	register("release", release);
}



if(enabled){
 const pages={muse:"https://muse.ai/",cursor:"https://cursor.com/dashboard",copilot:"https://github.com/settings/copilot",gemini:"https://aistudio.google.com/rate-limit"};
 const root=path.join(local,"AO-Lab","usage-profiles");
 const busy=new Map();
 const state=state=>({state});
 function check(e,id){
  const f=e.senderFrame;
  if(!f||f!==e.sender.mainFrame||!/^app:\/\/renderer\/(?:index\.html)?(?:[?#]|$)/.test(f.url)||typeof id!=="string"||!Object.hasOwn(pages,id))throw Error("invalid request");
 }
 ipcMain.handle("local-usage:website",(e,id)=>{
  check(e,id);
  return probe(id);
 });
 function probe(id){
  if(busy.has(id))return busy.get(id);
  if(!fs.existsSync(path.join(root,id,"Default","Preferences")))return state("setup");
  const task=new Promise(resolve=>{
   execFile("C:\\Program Files\\nodejs\\node.exe",[path.join(process.resourcesPath,"provider-meter.cjs"),id],{...opts,timeout:61000,maxBuffer:4096,env:{LOCALAPPDATA:local,APPDATA:process.env.APPDATA,USERPROFILE:os.homedir(),SystemRoot:process.env.SystemRoot,TEMP:os.tmpdir(),TMP:os.tmpdir(),PATH:path.join(process.env.SystemRoot,"System32")}},(error,out)=>{
    try{
     if(error)throw error;
     const data=JSON.parse(out);

     resolve({...data,at:new Date().toISOString()});
    }catch{resolve(state("unavailable"))}
   });
  }).catch(()=>state("unavailable")).finally(()=>busy.delete(id));
  busy.set(id,task);return task;
 }
}

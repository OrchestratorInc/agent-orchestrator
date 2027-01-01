// Looks at the running desktop app (never clicks in it): `desk text | find <css> [text] | eval <js> | health | start | reload | closed`.
// `desk browser text | find | eval` looks at the page in the web browser beside it.
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

const browser = process.argv[2] === "browser";
const CDP = `http://127.0.0.1:${browser ? 9223 : 9222}`, DATA = `${homedir()}/.ao/dev`;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const page = async () => (await (await fetch(`${CDP}/json/list`)).json()).find((t) => t.type === "page" && (browser || /localhost:|127\.0\.0\.1:|index\.html/.test(t.url)));

async function evaluate(code) {
	const target = await page();
	if (!target) throw new Error(browser ? "the browser shows no page" : "the app has no window");
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error("no debugging socket")); });
	// A page that is replaced meanwhile, as in a browser that just starts, never answers.
	const answer = new Promise((ok, no) => { ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) ok(d); }; setTimeout(() => no(new Error("the page did not answer")), 5000); });
	ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true } }));
	const { result, error } = await answer; ws.close();
	if (error) throw new Error(error.message);
	if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "page error");
	return result.result.value;
}
async function health() {
	const run = JSON.parse(readFileSync(`${DATA}/running.json`, "utf8"));
	const get = async (p) => { const r = await fetch(`http://127.0.0.1:${run.port}${p}`); return { status: r.status, body: await r.json().catch(() => null) }; };
	return { run, healthz: await get("/healthz"), readyz: await get("/readyz") };
}
const alive = async () => fetch(`${CDP}/json/version`).then(() => true, () => false);

async function start() {
	const log = openSync("/tmp/app.log", "a");
	const env = existsSync("/tmp/desk.env") ? { ...process.env, ...Object.fromEntries(readFileSync("/tmp/desk.env", "utf8").split("\n").filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) } : process.env;
	// Not through npm or npx: they put node_modules/.bin on the PATH, where the app would find tools it takes for agents.
	// The container has no user namespaces for Chromium's own sandbox.
	spawn("node", ["node_modules/@electron-forge/cli/dist/electron-forge.js", "start", "--", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=9222", `--force-device-scale-factor=${env.AO_DESKTOP_SCALE || 1}`], { cwd: "/src/frontend", env, detached: true, stdio: ["ignore", log, log] }).unref();
	await shown();
}
async function shown() {
	const end = Date.now() + 240_000;
	for (let last; ; await sleep(500)) {
		try { const h = await health(); last = h.readyz.status; if (last === 200 && (await evaluate("return document.querySelector('#root')?.innerText.length ?? 0")) > 20) return; } catch (e) { last = e.message; }
		if (Date.now() > end) throw new Error(`the app did not get ready: ${last}\n${readFileSync("/tmp/app.log", "utf8").slice(-3000)}`);
	}
}
async function waitClosed() {
	for (let i = 0; i < 120; i++) { if (!(await alive())) { let daemon = "gone"; try { await health(); daemon = "still running"; } catch {} return { app: "closed", daemon }; } await sleep(500); }
	throw new Error("the app is still open");
}
const [command, ...args] = process.argv.slice(browser ? 3 : 2);
const commands = {
	text: () => evaluate("return document.body.innerText"),
	eval: () => evaluate(args[0]),
	// Where an element is on the screen, for a real click there.
	find: () => evaluate(`const [css, text] = ${JSON.stringify([args[0], args[1] ?? null])};
		const z = window.outerWidth / window.innerWidth, s = window.devicePixelRatio / z;
		const all = [...document.querySelectorAll(css)].filter((e) => text === null || (e.getAttribute("aria-label") ?? "").trim() === text || (e.innerText ?? "").trim() === text).map((e) => {
			const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y);
			return { x: (window.screenX + x * z) * s, y: (window.screenY + window.outerHeight - window.innerHeight * z + y * z) * s, disabled: !!e.disabled, on: e.getAttribute("aria-checked") === "true", visible: !!r.width && !!top && (e.contains(top) || top.contains(e) && top !== document.body && top !== document.documentElement) };
		});
		return all.find((e) => e.visible) ?? all[0] ?? null`),
	reload: async () => { await evaluate("setTimeout(() => location.reload())"); await sleep(1000); await shown(); },
	health, start, closed: waitClosed,
};
const value = await commands[command]();
if (value !== undefined) console.log(JSON.stringify(value));
process.exit(0);

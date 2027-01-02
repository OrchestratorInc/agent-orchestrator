// Run against a disposable browser profile. This navigates the shared tab.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const base = new URL(process.env.RB_URL || "http://127.0.0.1:8080");
const token = process.env.RB_TOKEN;
assert.ok(token, "Set RB_TOKEN to the test service's token");
const headers = { Authorization: `Bearer ${token}` };
const client = fileURLToPath(new URL("./linux/browser", import.meta.url));
const exec = promisify(execFile);
async function browser(...args) {
	const { stdout } = await exec(process.execPath, [client, ...args], { timeout: 30_000 });
	return stdout.trim();
}

assert.equal((await fetch(new URL("/stats", base))).status, 401);
const viewer = await fetch(new URL("/v/cdp", base), { headers });
assert.equal(viewer.status, 200);
assert.match(await viewer.text(), /\/ws\/cdp/);

const page = '<title>Ready</title><button onclick="document.title=\'Clicked\'">Click me</button>';
await browser("open", "data:text/html," + encodeURIComponent(page));
await browser("click", "button");
assert.equal(await browser("get", "title"), "Clicked");

const stream = new URL("/ws/cdp", base);
stream.protocol = "ws:";
stream.searchParams.set("token", token);
const ws = new WebSocket(stream);
ws.binaryType = "arraybuffer";
try {
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Timed out waiting for a viewer frame")), 15_000);
		ws.addEventListener("close", () => {
			clearTimeout(timer);
			reject(new Error("Viewer closed before delivering a frame"));
		}, { once: true });
		ws.addEventListener("error", () => reject(new Error("Viewer connection failed")), { once: true });
		ws.addEventListener("open", () => {
			ws.send(JSON.stringify({ t: "hello", w: 800, h: 600, dpr: 1, quality: 70, maxInFlight: 1 }));
		});
		ws.addEventListener("message", ({ data }) => {
			if (!(data instanceof ArrayBuffer)) return;
			clearTimeout(timer);
			try {
				const offset = 4 + new DataView(data).getUint32(0);
				const frame = new Uint8Array(data, offset);
				assert.equal(frame[0], 0xff);
				assert.equal(frame[1], 0xd8, "Expected a JPEG frame from Chromium");
				resolve();
			} catch (error) {
				reject(error);
			}
		});
	});
} finally {
	ws.close();
}
console.log("Browser token, agent click, page title and viewer frame passed.");

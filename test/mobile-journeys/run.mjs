import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

const [, , platform, session, output] = process.argv;
const ios = platform === "ios";
const key = process.env.MULATOR_API_KEY;
assert(key && (ios || platform === "android") && /^ses_[\w-]+$/.test(session) && output,
	"Provide a platform, your synthetic session ID and a new output directory");
mkdirSync(output, { mode: 0o700 });

async function tool(name, args, signal = AbortSignal.timeout(50000)) {
	const request_key = randomUUID();
	const body = JSON.stringify({
		jsonrpc: "2.0", id: 1, method: "tools/call",
		params: { name, arguments: { ...args, session_id: session, request_key } },
	});
	for (let attempt = 0; attempt < 3; attempt++) {
		const response = await fetch("https://api.mulator.dev/mcp", {
			method: "POST", redirect: "error", signal, body,
			headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		});
		if (response.status >= 500) continue;
		assert(response.ok, "Mulator HTTP " + response.status);
		const { result } = await response.json();
		const data = result?.structuredContent;
		if (data?.state === "running" && data.request_key === request_key) continue;
		assert(data?.ok && !result.isError, name + " failed " + (data?.error?.code ?? ""));
		return result;
	}
	throw new Error(name + " did not finish");
}

const appId = ios ? "host.exp.Exponent" : "host.exp.exponent";
const act = (...steps) => tool("phone_ui_act", { steps });
const find = (s, re) => s.elements.find(e => re.test(e.label));
const rows = s => s.elements.filter(e => e.kind === "button" && /^W\d{4} /.test(e.label));
const messages = s => s.elements.filter(e => /^C\d{4} /.test(e.label));
const projects = s => find(s, /Atlas P0, orchestrator.*27 workers/i) && find(s, /Beacon P1, orchestrator.*27 workers/i);
const workers = s => rows(s).length >= 3 && !projects(s);
const field = s => s.elements.find(e => e.kind === "textview");
const tab = (s, name) => s.tabs?.find(e => e.label === name)
	?? s.elements.find(e => e.id === "board-tab-" + name.toLowerCase())
	?? s.elements.find(e => e.label === name && e.kind !== "heading");
function tap(e) {
	assert(e, "Expected tap target is missing");
	return "tap @" + e.x + "," + e.y;
}
const draft = "Keep draft 427";

async function until(phase, matches, { capture = true, track } = {}) {
	const deadline = AbortSignal.timeout(15000);
	let previous;
	do {
		const result = await tool("phone_ui_look", { screenshot: capture && previous !== undefined }, deadline);
		const s = result.structuredContent;
		if (capture && s.app?.bundle_id !== appId) throw new Error("Left Expo Go before " + phase);
		const visible = matches(s);
		const frames = visible && track
			? track(s).map(e => [e.label.slice(0, 5), e.frame])
			: [];
		if (visible && ((!capture && !track) || isDeepStrictEqual(previous, frames))) {
			if (capture) {
				const image = result.content.find(c => c.type === "image");
				assert(image, "Missing " + phase + " screenshot");
				writeFileSync(output + "/" + phase + ".jpg", Buffer.from(image.data, "base64"));
			}
			console.log("PASS", phase);
			return s;
		}
		previous = visible ? frames : undefined;
		await delay(200);
	} while (!deadline.aborted);
	throw new Error("Missing " + phase);
}

function center(s, elements) {
	const middle = s.screenshot.height / 2;
	const nearest = elements.sort((a, b) => Math.abs(a.y - middle) - Math.abs(b.y - middle))[0];
	assert(nearest && Math.abs(nearest.y - middle) < middle / 2, "No readable central anchor");
	return nearest;
}

function compare(journey, before, s) {
	const anchor = before.label.slice(0, 5);
	const after = s.elements.find(e => e.kind === before.kind && e.label?.startsWith(anchor + " "));
	const anchorDeltaY = after ? after.frame.y - before.frame.y : null;
	const raw = { anchor, before: before.frame, after: after?.frame ?? null, unit: ios ? "pt" : "dp",
		destinationVisible: true, sameAnchor: Boolean(after), anchorDeltaY };
	console.log(JSON.stringify({ journey, raw }));
	assert(after && Math.abs(anchorDeltaY) <= 2, "Reading position lost for " + anchor);
}

function swipe(s, from, to, seconds) {
	const point = ([x, y]) => "@" + Math.round(x * s.screenshot.width) + "," + Math.round(y * s.screenshot.height);
	return "swipe " + point(from) + " to " + point(to) + " " + seconds;
}

async function back(s) {
	await act(ios ? swipe(s, [0.003, 0.49], [0.9, 0.49], 0.4) : "back");
	if (!ios && s.keyboard) {
		const next = await until("keyboard-hidden", screen => screen.app?.bundle_id === appId
			&& (workers(screen) || (!screen.keyboard && field(screen))), { capture: false });
		if (!workers(next)) await act("back");
	}
	return until("back-to-board", screen => screen.app?.bundle_id === appId && workers(screen), { capture: false, track: rows });
}

const start = await until("synthetic-workers", s => workers(s) && find(s, /^W0000 Fix retry on reconnect/) && find(s, /^W0001 Check the offline cache/), { capture: false });
assert(start.app?.bundle_id === appId, "Use a fresh synthetic install of Expo Go");
const initial = await until("start", workers, { track: rows });
await act(swipe(initial, [0.45, 0.73], [0.45, 0.25], 0.45), swipe(initial, [0.45, 0.74], [0.45, 0.2], 0.15));
let deep = await until("scrolled", s => workers(s) && !find(s, /^W0000 /), { track: rows });
if (ios && !tab(deep, "Projects")) {
	await act(tap(tab(deep, "Workers")));
	deep = await until("expanded-tabs", s => tab(s, "Projects") && workers(s), { track: rows });
}
const worker = center(deep, rows(deep));
const id = worker.label.slice(0, 5);
assert(Number(id.slice(1)) > 8, "Board did not move far enough");
await act(tap(tab(deep, "Projects")));
const cards = await until("projects", s => projects(s) && !rows(s).length);
await act(tap(tab(cards, "Workers")));
const returned = await until("returned", workers, { track: rows });
compare("workers-projects-return", worker, returned);

const owned = s => field(s) && s.elements.some(e => e.label?.startsWith(id)) && !workers(s);
await act(tap(find(returned, new RegExp("^" + id))));
const tail = await until("tail", s => owned(s) && find(s, /^C0599 /), { track: messages });
await act(swipe(tail, [0.48, 0.23], [0.48, 0.74], 0.18), swipe(tail, [0.48, 0.23], [0.48, 0.74], 0.2));
const reading = s => owned(s) && messages(s).length >= 2 && !find(s, /^C0599 /);
const history = await until("reading", reading, { track: messages });
const message = center(history, messages(history));
await act("home");
const home = await until("background", s => s.app?.bundle_id !== appId && !field(s), { capture: false });
if (ios) {
	await act(tap(find(home, /^Expo Go$/)));
} else {
	assert.equal(home.app.bundle_id, "com.android.launcher3");
	assert.deepEqual([history.screenshot.width, history.screenshot.height], [412, 916]);
	await act("tap @324,892");
	await until("recent-apps", s => find(s, /Expo Go/), { capture: false });
	await act("tap @206,450");
}
await until("returned-to-chat", s => s.app?.bundle_id === appId && reading(s), { capture: false });
const resumed = await until("resumed", reading, { track: messages });
compare("chat-background-return", message, resumed);

assert(!field(resumed).value, "Use a fresh synthetic install");
await act(tap(field(resumed)));
await until("composer", s => s.app?.bundle_id === appId && owned(s) && !field(s).value, { capture: false });
await act("type " + draft);
const typed = await until("focused-draft", s => owned(s) && field(s).value === draft);
console.log(JSON.stringify({ journey: "draft-return", raw: { anchor: id, inputFocused: true, draftTextMatches: true } }));
const board = await back(typed);
compare("chat-back", worker, board);
await act(tap(find(board, new RegExp("^" + id))));
const restored = await until("restored", s => owned(s) && field(s).value === draft && find(s, /^C0599 /), { track: messages });
console.log(JSON.stringify({ journey: "draft-return", raw: { anchor: id, destinationVisible: true, draftTextMatches: true } }));
const again = await back(restored);
await act(tap(tab(again, "Workers")));
const top = await until("reselected", s => workers(s) && find(s, /^W0001 /), { track: rows });
await act(tap(find(top, /^W0001 /)));
const failure = await until("offline", s => find(s, /load the conversation/) && find(s, /^Retry$/) && !field(s) && !messages(s).length);
const recovered = await back(failure);
await act(tap(find(recovered, /^W0001 /)));
await until("recovered", s => field(s) && find(s, /^W0001 /) && find(s, /^C0599 /) && !field(s).value && !find(s, /^Retry$/), { track: messages });

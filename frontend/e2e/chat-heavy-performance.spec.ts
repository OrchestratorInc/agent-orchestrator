import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { startFrameRecording, stopFrameRecording } from "./performance/chat-send";
import { heavySessionId, installChatHeavyFixture } from "./performance/chat-heavy";

// AO_PERF_APP=1 AO_PERF_PRODUCTION=1 AO_PERF_BENCH=1 AO_E2E_PORT=5497 \
//   npx playwright test chat-heavy-performance --repeat-each=5 --workers=1
// AO_PERF_CPU sets the CPU throttle (default 4). AO_PERF_REACT=1 counts React commits and
// rendered components; AO_PERF_PROFILE=<dir> writes a CPU profile of the measured window.
const bench = process.env.AO_PERF_BENCH === "1";
const cpu = Number(process.env.AO_PERF_CPU ?? 4);
const countReact = process.env.AO_PERF_REACT === "1";
const now = (page: Page) => page.evaluate(() => performance.now());

type ReactBench = { on: boolean; names: boolean; commits: number; rendered: number; mounted: number; perCommit: number[]; byName: Record<string, number>; byRoot: Record<string, number>; why: string; whyCounts: Record<string, number> };
const reactStart = (page: Page) => page.evaluate(([on, why]) => {
	const b = (window as unknown as { __reactBench: ReactBench }).__reactBench;
	Object.assign(b, { on, names: on, commits: 0, rendered: 0, mounted: 0, perCommit: [], byName: {}, byRoot: {}, why, whyCounts: {} });
}, [countReact, process.env.AO_PERF_WHY ?? ""] as const);
const reactStop = (page: Page) => page.evaluate(() => {
	const b = (window as unknown as { __reactBench: ReactBench }).__reactBench;
	b.on = false;
	const sorted = [...b.perCommit].sort((x, y) => x - y);
	return { commits: b.commits, rendered: b.rendered, mounted: b.mounted,
		medianPerCommit: sorted[Math.floor(sorted.length / 2)] ?? 0, p95PerCommit: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
		top: Object.entries(b.byName).sort((x, y) => y[1] - x[1]).slice(0, Number(new URLSearchParams(location.search).get("top") ?? 40)).map(([name, n]) => `${n} ${name}`),
		roots: Object.entries(b.byRoot).sort((x, y) => y[1] - x[1]).slice(0, 40).map(([name, n]) => `${n} ${name}`),
		why: Object.entries(b.whyCounts).sort((x, y) => y[1] - x[1]).slice(0, 60).map(([name, n]) => `${n} ${name}`),
		dep: (window as unknown as { __depWhy?: Record<string, number> }).__depWhy ?? {} };
});

async function heap(cdp: CDPSession) {
	await cdp.send("HeapProfiler.collectGarbage");
	await cdp.send("HeapProfiler.collectGarbage");
	return (await cdp.send("Runtime.getHeapUsage")).usedSize;
}

let tracedPage: Page | undefined;
async function withProfile<T>(cdp: CDPSession, name: string, run: () => Promise<T>): Promise<T> {
	const dir = process.env.AO_PERF_PROFILE;
	const traceDir = process.env.AO_PERF_TRACE;
	if (traceDir) {
		const browser = tracedPage!.context().browser()!;
		await mkdir(traceDir, { recursive: true });
		await browser.startTracing(tracedPage!, { path: path.join(traceDir, `${name}.json`), categories: (process.env.AO_PERF_TRACE_CATEGORIES ?? "devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing").split(",") });
		const result = await run();
		await browser.stopTracing();
		return result;
	}
	if (!dir) return run();
	await cdp.send("Profiler.enable");
	await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
	await cdp.send("Profiler.start");
	const result = await run();
	const { profile } = await cdp.send("Profiler.stop");
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, `${name}.cpuprofile`), JSON.stringify(profile));
	return result;
}

async function record(testInfo: { repeatEachIndex: number }, workload: string, result: Record<string, unknown>) {
	const entry = { label: process.env.AO_PERF_LABEL ?? "sample", workload, repeat: testInfo.repeatEachIndex, cpu, ...result };
	console.log(JSON.stringify(entry));
	const output = process.env.AO_PERF_DIR;
	if (!output) return;
	await mkdir(output, { recursive: true });
	await writeFile(path.join(output, `${entry.label}-${workload}-${testInfo.repeatEachIndex}.json`), JSON.stringify(entry, null, 2) + "\n");
}

/** Click a sidebar row and wait until the destination transcript has painted `marker`. */
async function openFromSidebar(page: Page, title: string, marker: string) {
	return page.evaluate(async ({ title, marker }) => {
		const button = document.querySelector<HTMLButtonElement>(`button[aria-label="Open ${title}"]`);
		if (!button) throw new Error(`Missing sidebar session ${title}`);
		const started = performance.now();
		button.click();
		await new Promise<void>((resolve, reject) => {
			const poll = () => {
				const logs = [...document.querySelectorAll<HTMLElement>('[role="log"][aria-label="Conversation"]')];
				if (logs.some((log) => log.getClientRects().length > 0 && log.textContent?.includes(marker))) return resolve();
				if (performance.now() - started > 30_000) return reject(new Error(`${title} did not paint; ${logs.length} logs`));
				requestAnimationFrame(poll);
			};
			poll();
		});
		await new Promise<void>((resolve) => requestAnimationFrame(() => {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
			channel.port2.postMessage(0);
		}));
		return performance.now() - started;
	}, { title, marker });
}

async function prepare(page: Page, options: { fillers?: number; turnCount?: number } = {}) {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.emulateMedia({ reducedMotion: "no-preference" });
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const fixture = await installChatHeavyFixture(page, options);
	// Experiment only: rewrite the built stylesheet before the app loads; AO_PERF_CSS_SUB is JSON [[from, to], ...].
	const substitutions = JSON.parse(process.env.AO_PERF_CSS_SUB ?? "[]") as [string, string][];
	if (substitutions.length) await page.route("**/assets/index-*.css", async (route) => {
		const response = await route.fetch();
		let body = await response.text();
		for (const [from, to] of substitutions) {
			if (!body.includes(from)) console.log(`CSS_SUB miss: ${from}`);
			body = body.split(from).join(to);
		}
		await route.fulfill({ response, body });
	});
	const cdp = await page.context().newCDPSession(page);
	tracedPage = page;
	return { fixture, cdp, errors };
}

async function openHeavy(page: Page, marker: string) {
	await page.goto(`/#/projects/fake-proj/sessions/${heavySessionId}`);
	const log = page.getByRole("log", { name: "Conversation" });
	await expect(log).toContainText(marker, { timeout: 30_000 });
	// Past the opening snap and idle preloads.
	await page.waitForTimeout(2_500);
	// Experiment only: drop style rules whose selector matches, to attribute style cost.
	const dropRules = process.env.AO_PERF_DROP_RULES;
	if (dropRules) {
		const dropped = await page.evaluate((pattern) => {
			const re = new RegExp(pattern);
			const selectors: string[] = [];
			const walk = (owner: CSSStyleSheet | CSSGroupingRule) => {
				for (let i = owner.cssRules.length - 1; i >= 0; i -= 1) {
					const rule = owner.cssRules[i]!;
					if (rule instanceof CSSStyleRule && re.test(rule.selectorText)) { selectors.push(rule.selectorText); owner.deleteRule(i); continue; }
					if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk(rule as CSSGroupingRule);
				}
			};
			for (const sheet of Array.from(document.styleSheets)) { try { walk(sheet); } catch { /* cross-origin */ } }
			return selectors;
		}, dropRules);
		console.log(`dropped ${dropped.length} rules`);
		if (process.env.AO_PERF_LIST_RULES === "1") console.log(dropped.join("\n"));
	}
	return log;
}

/** Wheel up until `pages` older pages have been read, as a person scrolling back does. */
async function scrollBack(page: Page, fixture: { reads: string[] }, pages: number) {
	const target = fixture.reads.filter((read) => read.includes("beforeSequence")).length + pages;
	await page.mouse.move(600, 500);
	const deadline = Date.now() + 120_000;
	while (fixture.reads.filter((read) => read.includes("beforeSequence")).length < target && Date.now() < deadline) {
		await page.mouse.wheel(0, -1200);
		await page.waitForTimeout(40);
	}
	await page.waitForTimeout(500);
}

test.describe("heavy chat workloads", () => {
	test.skip(!bench, "Opt-in evidence; no hardware-dependent timing threshold");
	test.beforeEach(() => test.setTimeout(300_000));

	test("open", async ({ page }, testInfo) => {
		const { fixture, cdp, errors } = await prepare(page);
		await page.goto("/#/projects/fake-proj");
		await page.getByRole("button", { name: "Open Heavy chat", exact: true }).waitFor();
		await page.getByRole("button", { name: /^Show \d+ more agents$/ }).click();
		await page.mouse.move(0, 0);
		await page.waitForTimeout(2_500);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
		await startFrameRecording(page);
		const from = await now(page);
		const firstOpenMs = await withProfile(cdp, `open-${testInfo.repeatEachIndex}`, () => openFromSidebar(page, "Heavy chat", fixture.lastReplyMarker));
		const frames = await stopFrameRecording(page, from, await now(page));
		await page.waitForTimeout(1_000);
		const revisit: number[] = [];
		for (let i = 0; i < 4; i += 1) {
			await openFromSidebar(page, "Bench 0", "Complete bench-0 17.");
			await page.waitForTimeout(300);
			revisit.push(await openFromSidebar(page, "Heavy chat", fixture.lastReplyMarker));
			await page.waitForTimeout(300);
		}
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		expect(errors).toEqual([]);
		await record(testInfo, "open", { firstOpenMs, revisitMs: revisit, blockingMs: frames.blockingMs, longFrameMs: frames.longFrameMs, worstGapMs: frames.worstGapMs, topScripts: frames.topScripts });
	});

	test("scrollback", async ({ page }, testInfo) => {
		const { fixture, cdp, errors } = await prepare(page);
		await openHeavy(page, fixture.lastReplyMarker);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
		await startFrameRecording(page);
		await reactStart(page);
		const from = await now(page);
		await withProfile(cdp, `scrollback-${testInfo.repeatEachIndex}`, () => scrollBack(page, fixture, Number(process.env.AO_PERF_PAGES ?? 4)));
		const to = await now(page);
		const react = await reactStop(page);
		const frames = await stopFrameRecording(page, from, to);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		expect(errors).toEqual([]);
		const loaded = await page.evaluate(() => ({ mountedTurns: document.querySelectorAll("[data-chat-scroll-anchor]").length, domNodes: document.getElementsByTagName("*").length }));
		await record(testInfo, "scrollback", { ...frames, ...loaded, react, pagesRead: fixture.reads.filter((read) => read.includes("beforeSequence")).length });
	});

	for (const workload of ["stream", "typing", "tools"] as const) {
		test(workload, async ({ page }, testInfo) => {
			const { fixture, cdp, errors } = await prepare(page);
			const log = await openHeavy(page, fixture.lastReplyMarker);
			const pages = Number(process.env.AO_PERF_LOADED_PAGES ?? 0);
			if (pages > 0) {
				await scrollBack(page, fixture, pages);
				await page.evaluate(() => { const el = document.querySelector<HTMLElement>('[role="log"][aria-label="Conversation"]')!; el.scrollTop = el.scrollHeight; });
				await page.waitForTimeout(1_500);
			}
			const composer = page.getByRole("combobox", { name: "Message the agent" });
			await composer.click();
			const { turnId, n } = await fixture.beginTurn();
			await expect(log).toContainText("Now check the scheduler for the same race");
			await page.waitForTimeout(1_500);
			await page.evaluate(() => {
				const events: { name: string; duration: number; delay: number; processing: number }[] = [];
				(window as unknown as { __keys: typeof events }).__keys = events;
				new PerformanceObserver((list) => {
					for (const entry of list.getEntries() as PerformanceEventTiming[]) {
						if (entry.name === "keydown") events.push({ name: entry.name, duration: entry.duration, delay: entry.processingStart - entry.startTime, processing: entry.processingEnd - entry.processingStart });
					}
				}).observe({ type: "event", durationThreshold: 16, buffered: false } as PerformanceObserverInit);
			});
			const heapBefore = await heap(cdp);
			const nodesBefore = await page.evaluate(() => document.getElementsByTagName("*").length);
			await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
			await cdp.send("Performance.enable");
			const cpuMetrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
			const cpuBefore = await cpuMetrics();
			await startFrameRecording(page);
			await reactStart(page);
			const from = await now(page);
			let keys = 0;
			let streamed: { started: number; finished: number; text: string } | undefined;
			await withProfile(cdp, `${workload}-${testInfo.repeatEachIndex}`, async () => {
				const stream = workload === "tools"
					? fixture.streamTools(turnId, n, { count: Number(process.env.AO_PERF_TOOLS ?? 120) })
					: fixture.streamDeltas(turnId, n, { count: Number(process.env.AO_PERF_DELTAS ?? 600), perSecond: Number(process.env.AO_PERF_RATE ?? 20), size: Number(process.env.AO_PERF_DELTA_CHARS ?? 24) });
				let done = false;
				void stream.then(() => { done = true; });
				if (workload === "typing") {
					const sentence = "the scheduler has the same race when two ticks overlap ";
					while (!done) {
						await page.keyboard.type(sentence[keys % sentence.length]!);
						keys += 1;
						await page.waitForTimeout(90);
					}
				}
				const value = await stream;
				if (value) streamed = value;
			});
			// The drain reveals the tail after the last frame arrives.
			const settleFrom = await now(page);
			// Settled once the transcript text has not grown for 400 ms.
			await page.waitForFunction(() => {
				const w = window as unknown as { __settle?: { length: number; at: number } };
				const length = document.querySelector('[role="log"][aria-label="Conversation"]')?.textContent?.length ?? 0;
				if (w.__settle?.length !== length) { w.__settle = { length, at: performance.now() }; return false; }
				return performance.now() - w.__settle.at >= 400;
			}, undefined, { timeout: 60_000, polling: 50 });
			const to = await now(page);
			const cpuAfter = await cpuMetrics();
			const cpuMs = (name: string) => Math.round(((cpuAfter[name] ?? 0) - (cpuBefore[name] ?? 0)) * 1000);
			const react = await reactStop(page);
			const frames = await stopFrameRecording(page, from, to);
			await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
			const keyEvents = await page.evaluate(() => (window as unknown as { __keys: { duration: number; delay: number; processing: number }[] }).__keys);
			const durations = keyEvents.map((event) => event.duration).sort((a, b) => a - b);
			const heapAfter = await heap(cdp);
			const nodesAfter = await page.evaluate(() => document.getElementsByTagName("*").length);
			expect(errors).toEqual([]);
			await record(testInfo, workload, {
				loadedPages: pages, ...frames, react,
				taskMs: cpuMs("TaskDuration"), scriptMs: cpuMs("ScriptDuration"), styleMs: cpuMs("RecalcStyleDuration"), layoutMs: cpuMs("LayoutDuration"),
				streamMs: streamed ? Math.round(streamed.finished - streamed.started) : undefined,
				settleAfterLastDeltaMs: Math.round(to - settleFrom) - 400,
				keys, slowKeys: durations.length,
				keyP50Ms: durations[Math.floor(durations.length / 2)], keyP95Ms: durations[Math.floor(durations.length * 0.95)], keyMaxMs: durations.at(-1),
				keyDelayMaxMs: Math.round(Math.max(0, ...keyEvents.map((event) => event.delay))),
				heapBeforeMb: +(heapBefore / 1e6).toFixed(1), heapAfterMb: +(heapAfter / 1e6).toFixed(1), heapGrowthMb: +((heapAfter - heapBefore) / 1e6).toFixed(1),
				nodesBefore, nodesAfter,
			});
		});
	}

	// Experiment: which :has() rules make one DOM append in the live reply expensive to restyle.
	test("hasmicro", async ({ page }) => {
		const { fixture } = await prepare(page);
		const log = await openHeavy(page, fixture.lastReplyMarker);
		const { turnId, n } = await fixture.beginTurn();
		await expect(log).toContainText("Now check the scheduler for the same race");
		await fixture.streamDeltas(turnId, n, { count: 60, perSecond: 20, size: 24 });
		await page.waitForTimeout(1_500);
		const result = await page.evaluate(async (quick) => {
			type Slot = { owner: CSSStyleSheet | CSSGroupingRule; text: string; selector: string; rule: CSSRule | null };
			const slots: Slot[] = [];
			const walk = (owner: CSSStyleSheet | CSSGroupingRule) => {
				for (const rule of Array.from(owner.cssRules)) {
					if (rule instanceof CSSStyleRule && rule.selectorText.includes(":has(")) slots.push({ owner, text: rule.cssText, selector: rule.selectorText, rule });
					else if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk(rule as CSSGroupingRule);
				}
			};
			for (const sheet of Array.from(document.styleSheets)) { try { walk(sheet); } catch { /* cross-origin */ } }
			const remove = (slot: Slot) => { if (!slot.rule) return; slot.owner.deleteRule(Array.from(slot.owner.cssRules).indexOf(slot.rule)); slot.rule = null; };
			const restore = (slot: Slot) => { if (slot.rule) return; const i = slot.owner.insertRule(slot.text, slot.owner.cssRules.length); slot.rule = slot.owner.cssRules[i]!; };
			const roots = document.querySelectorAll<HTMLElement>('[role="log"] [data-markdown="root"]');
			const target = roots[roots.length - 1]!.lastElementChild ?? roots[roots.length - 1]!;
			const measure = () => {
				document.body.offsetHeight;
				const started = performance.now();
				for (let i = 0; i < 60; i += 1) {
					const span = document.createElement("span");
					span.textContent = "word ";
					target.appendChild(span);
					document.body.offsetHeight;
				}
				const ms = (performance.now() - started) / 60;
				while (target.lastElementChild?.textContent === "word ") target.lastElementChild.remove();
				return ms;
			};
			measure();
			const all = [measure(), measure(), measure()];
			if (quick) return { rules: slots.length, all, none: [], control: [], afterControl: [], allAgain: [], keepOne: [], dropOne: [] };
			for (const slot of slots) remove(slot);
			const none = [measure(), measure(), measure()];
			const sheet0 = slots[0]!.owner;
			const dummyIndex = sheet0.insertRule(".zzz-unused-bench { color: red }", sheet0.cssRules.length);
			const control = [measure(), measure()];
			sheet0.deleteRule(dummyIndex);
			const afterControl = [measure(), measure()];
			const keepOne: [number, string][] = [];
			for (const slot of slots) { restore(slot); keepOne.push([Math.min(measure(), measure()), slot.selector]); remove(slot); }
			for (const slot of slots) restore(slot);
			const dropOne: [number, string][] = [];
			for (const slot of slots) { remove(slot); dropOne.push([Math.min(measure(), measure()), slot.selector]); restore(slot); }
			const allAgain = [measure(), measure()];
			const sorted = keepOne.sort((a, b) => b[0] - a[0]);
			return { rules: slots.length, all, none, control, afterControl, allAgain, keepOne: [...sorted.slice(0, 6), ...sorted.slice(-30)], dropOne: dropOne.sort((a, b) => a[0] - b[0]).slice(0, 3) };
		}, process.env.AO_PERF_MICRO_QUICK === "1");
		console.log(`rules ${result.rules} all ${result.all.map((v) => v.toFixed(2))} none ${result.none.map((v) => v.toFixed(2))} control ${result.control.map((v) => v.toFixed(2))} afterControl ${result.afterControl.map((v) => v.toFixed(2))} allAgain ${result.allAgain.map((v) => v.toFixed(2))}`);
		for (const [ms, selector] of result.keepOne) console.log(`keep ${ms.toFixed(2)}ms ${selector.slice(0, 230)}`);
		for (const [ms, selector] of result.dropOne) console.log(`drop ${ms.toFixed(2)}ms ${selector.slice(0, 230)}`);
	});

	// Experiment: trace what one append invalidates while only the rules matching AO_PERF_KEEP_RULES remain.
	test("hastrace", async ({ page }) => {
		const { fixture } = await prepare(page);
		const log = await openHeavy(page, fixture.lastReplyMarker);
		const { turnId, n } = await fixture.beginTurn();
		await expect(log).toContainText("Now check the scheduler for the same race");
		await fixture.streamDeltas(turnId, n, { count: 60, perSecond: 20, size: 24 });
		await page.waitForTimeout(1_500);
		const kept = await page.evaluate((keep) => {
			const re = new RegExp(keep);
			const kept: string[] = [];
			const walk = (owner: CSSStyleSheet | CSSGroupingRule) => {
				for (let i = owner.cssRules.length - 1; i >= 0; i -= 1) {
					const rule = owner.cssRules[i]!;
					if (rule instanceof CSSStyleRule && rule.selectorText.includes(":has(")) { if (re.test(rule.selectorText)) kept.push(rule.selectorText); else owner.deleteRule(i); }
					else if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk(rule as CSSGroupingRule);
				}
			};
			for (const sheet of Array.from(document.styleSheets)) { try { walk(sheet); } catch { /* cross-origin */ } }
			document.body.offsetHeight;
			return kept;
		}, process.env.AO_PERF_KEEP_RULES ?? "nothing");
		console.log(`kept ${kept.length}: ${kept.join(" || ").slice(0, 400)}`);
		const browser = page.context().browser()!;
		await mkdir(process.env.AO_PERF_TRACE!, { recursive: true });
		await browser.startTracing(page, { path: path.join(process.env.AO_PERF_TRACE!, "hastrace.json"), categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.invalidationTracking"] });
		const ms = await page.evaluate(() => {
			const roots = document.querySelectorAll<HTMLElement>('[role="log"] [data-markdown="root"]');
			const target = roots[roots.length - 1]!.lastElementChild ?? roots[roots.length - 1]!;
			document.body.offsetHeight;
			const started = performance.now();
			for (let i = 0; i < 20; i += 1) {
				const span = document.createElement("span");
				span.textContent = "word ";
				target.appendChild(span);
				document.body.offsetHeight;
			}
			return (performance.now() - started) / 20;
		});
		await browser.stopTracing();
		console.log(`append ${ms.toFixed(2)}ms`);
	});

	test("sidebar", async ({ page }, testInfo) => {
		const fillers = Number(process.env.AO_PERF_SESSIONS ?? 500);
		const { cdp, errors } = await prepare(page, { fillers });
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
		const navStart = Date.now();
		await page.goto("/#/projects/fake-proj");
		await page.getByRole("button", { name: /^Open Bench \d+$/ }).first().waitFor({ timeout: 120_000 });
		const shellMs = Date.now() - navStart;
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		const more = page.getByRole("button", { name: /^Show \d+ more agents$/ });
		const hadMore = process.env.AO_PERF_EXPAND === "0" ? 0 : await more.count();
		await page.waitForTimeout(2_500);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
		let expandMs: number | undefined;
		if (hadMore) {
			expandMs = await page.evaluate(async () => {
				const button = [...document.querySelectorAll("button")].find((b) => /^Show \d+ more agents$/.test(b.getAttribute("aria-label") ?? ""));
				const started = performance.now();
				button?.click();
				await new Promise<void>((resolve) => requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => resolve(); c.port2.postMessage(0); }));
				return performance.now() - started;
			});
		}
		await page.waitForTimeout(1_000);
		const rows = await page.evaluate(() => ({ rows: document.querySelectorAll('button[aria-label^="Open Bench "]').length, domNodes: document.getElementsByTagName("*").length }));
		const switches: number[] = [];
		const top = await page.evaluate(() => [...document.querySelectorAll('button[aria-label^="Open Bench "]')].slice(0, 3).map((b) => Number(b.getAttribute("aria-label")!.slice(11))));
		await cdp.send("Performance.enable");
		const cpuMetrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
		const cpuBefore = await cpuMetrics();
		await startFrameRecording(page);
		await reactStart(page);
		const from = await now(page);
		await withProfile(cdp, `sidebar-switch-${testInfo.repeatEachIndex}`, async () => {
			for (let i = 0; i < 12; i += 1) {
				const id = top[i % 3]!;
				switches.push(await openFromSidebar(page, `Bench ${id}`, `Complete bench-${id} 17.`));
				await page.waitForTimeout(200);
			}
		});
		const cpuAfter = await cpuMetrics();
		const cpuMs = (name: string) => Math.round(((cpuAfter[name] ?? 0) - (cpuBefore[name] ?? 0)) * 1000);
		const react = await reactStop(page);
		const frames = await stopFrameRecording(page, from, await now(page));
		// One session changing status, as a worker starting or finishing does.
		await reactStart(page);
		const eventMs = await page.evaluate(async (first) => {
			const agent = (window as unknown as { __aoFakeAgent: { setStatus: (id: string, status: string, activity?: string) => void } }).__aoFakeAgent;
			const samples: number[] = [];
			for (let i = 0; i < 10; i += 1) {
				const loafs: number[] = [];
				const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) loafs.push(entry.duration); });
				observer.observe({ type: "long-animation-frame" });
				agent.setStatus(`bench-${first + i}`, i % 2 ? "idle" : "working", i % 2 ? "idle" : "active");
				await new Promise((resolve) => setTimeout(resolve, 900));
				observer.disconnect();
				samples.push(loafs.reduce((sum, d) => sum + d, 0));
			}
			return samples;
		}, fillers - 10);
		const eventReact = await reactStop(page);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		expect(errors).toEqual([]);
		const sorted = [...switches.slice(3)].sort((a, b) => a - b);
		await record(testInfo, "sidebar", { sessions: fillers + 1, shellMs, expandMs, ...rows,
			taskMs: cpuMs("TaskDuration"), scriptMs: cpuMs("ScriptDuration"), styleMs: cpuMs("RecalcStyleDuration"), layoutMs: cpuMs("LayoutDuration"),
			firstOpensMs: switches.slice(0, 3).map(Math.round), revisitMedianMs: Math.round(sorted[Math.floor(sorted.length / 2)]!), revisitMaxMs: Math.round(sorted.at(-1)!),
			switchBlockingMs: frames.blockingMs, switchTopScripts: frames.topScripts, react,
			statusEventLongFrameMs: eventMs.map(Math.round), eventReact });
	});
});

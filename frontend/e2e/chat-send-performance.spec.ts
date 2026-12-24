import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { installChatSendFixture, startFrameRecording, stopFrameRecording, sendSessionId } from "./performance/chat-send";

// AO_PERF_APP=1 AO_PERF_PRODUCTION=1 AO_PERF_BENCH=1 AO_E2E_PORT=5497 \
//   npx playwright test chat-send-performance --repeat-each=5 --workers=1
// AO_PERF_SKIP_BUILD=1 with AO_PERF_BUILD_DIR serves a saved bundle, for alternating A/B runs.
// AO_PERF_PROFILE=<dir> writes a CPU profile of each send; AO_PERF_TRACE=<dir> a timeline trace.
// To find costly CSS: AO_PERF_DROP_RULES=<regex> deletes matching :has() rules, except the
// indices in AO_PERF_KEEP_RANGE ("0-34,36-81"); AO_PERF_ADD_RULES=<css> injects replacements.
test("send in a long chat: the prompt glides up while the reply starts", async ({ page, browser }, testInfo) => {
	test.skip(process.env.AO_PERF_BENCH !== "1", "Opt-in evidence; no hardware-dependent timing threshold");
	test.setTimeout(120_000);
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.emulateMedia({ reducedMotion: "no-preference" });
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const fixture = await installChatSendFixture(page, { turnCount: Number(process.env.AO_PERF_TURNS ?? 40) });
	await page.goto(`/#/projects/fake-proj/sessions/${sendSessionId}`);
	const log = page.getByRole("log", { name: "Conversation" });
	await expect(log).toBeVisible();
	await expect(log).toContainText("unrelated; it fails on main too", { timeout: 20_000 });
	const composer = page.getByRole("combobox", { name: "Message the agent" });
	await composer.click();
	await page.keyboard.insertText("Now check the scheduler for the same race and fix it there too");
	// Past the opening snap and idle preloads, so the send runs as it does mid-session.
	await page.waitForTimeout(2_500);
	// Experiment only: drop :has() rules by selector pattern, keeping an index range in document order.
	const dropRules = process.env.AO_PERF_DROP_RULES;
	if (dropRules) {
		const dropped = await page.evaluate(({ pattern, keepRange }) => {
			const re = new RegExp(pattern);
			const found: { owner: CSSStyleSheet | CSSGroupingRule; rule: CSSStyleRule }[] = [];
			const walk = (list: CSSRuleList, owner: CSSStyleSheet | CSSGroupingRule) => {
				for (const rule of Array.from(list)) {
					if (rule instanceof CSSStyleRule && rule.selectorText.includes(":has(") && re.test(rule.selectorText)) found.push({ owner, rule });
					if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk((rule as CSSGroupingRule).cssRules, rule as CSSGroupingRule);
				}
			};
			for (const sheet of Array.from(document.styleSheets)) { try { walk(sheet.cssRules, sheet); } catch { /* cross-origin */ } }
			const keep = keepRange ? keepRange.split(",").map((part) => part.split("-").map(Number)) : undefined;
			const chosen = found.filter((_, i) => !keep?.some(([a, b]) => i >= a! && i <= (b ?? a)!));
			for (const { owner, rule } of chosen) owner.deleteRule(Array.from(owner.cssRules).indexOf(rule));
			return { total: found.length, selectors: chosen.map(({ rule }) => rule.selectorText) };
		}, { pattern: dropRules, keepRange: process.env.AO_PERF_KEEP_RANGE });
		console.log(`dropped ${dropped.selectors.length}/${dropped.total} ${JSON.stringify(dropped.selectors)}`);
	}
	const addRules = process.env.AO_PERF_ADD_RULES;
	if (addRules) await page.addStyleTag({ content: addRules });
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.AO_PERF_CPU ?? 4) });
	const profileDir = process.env.AO_PERF_PROFILE;
	if (profileDir) {
		await cdp.send("Profiler.enable");
		await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
		await cdp.send("Profiler.start");
	}
	const traceDir = process.env.AO_PERF_TRACE;
	if (traceDir) {
		await mkdir(traceDir, { recursive: true });
		await browser.startTracing(page, { path: path.join(traceDir, `send-${testInfo.repeatEachIndex}.json`), categories: (process.env.AO_PERF_TRACE_CATEGORIES ?? "devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking,blink.user_timing").split(",") });
	}
	await startFrameRecording(page);
	const sentAt = await page.evaluate(() => performance.now());
	await page.keyboard.press("Enter");
	await expect(log).toContainText("Now check the scheduler for the same race");
	// The window runs from Enter, so a slow send's assertion does not lengthen its sample.
	const until = sentAt + Number(process.env.AO_PERF_WINDOW_MS ?? 2_000);
	await page.waitForFunction((deadline) => performance.now() >= deadline, until, { polling: 50 });
	const result = await stopFrameRecording(page, sentAt, until);
	if (profileDir) {
		const { profile } = await cdp.send("Profiler.stop");
		await mkdir(profileDir, { recursive: true });
		await writeFile(path.join(profileDir, `send-${testInfo.repeatEachIndex}.cpuprofile`), JSON.stringify(profile));
	}
	if (traceDir) await browser.stopTracing();
	await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
	fixture.stop();
	expect(errors).toEqual([]);
	const record = { label: process.env.AO_PERF_LABEL ?? "sample", repeat: testInfo.repeatEachIndex, ...result };
	console.log(JSON.stringify(record));
	const output = process.env.AO_PERF_DIR;
	if (output) {
		await mkdir(output, { recursive: true });
		await writeFile(path.join(output, `${record.label}-send-${testInfo.repeatEachIndex}.json`), JSON.stringify(record, null, 2) + "\n");
	}
});

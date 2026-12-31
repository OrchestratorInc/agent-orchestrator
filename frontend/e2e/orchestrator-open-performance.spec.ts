import { expect, test } from "@playwright/test";
import { installOrchestratorOpenFixture, measureOrchestratorOpen, ORCHESTRATORS, orchestratorSessionId, type OpenTrigger } from "./performance/orchestrator-open";

// AO_PERF_APP=1 AO_PERF_PRODUCTION=1 AO_PERF_BENCH=1 AO_E2E_PORT=5498 \
//   npm run test:e2e -- orchestrator-open-performance --repeat-each=5 --workers=1
test("Orchestrator V2: shortcut and sidebar opens", async ({ page, browser }, testInfo) => {
	test.skip(process.env.AO_PERF_BENCH !== "1", "Opt-in evidence; no hardware-dependent timing threshold");
	test.setTimeout(420_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await installOrchestratorOpenFixture(page, {
		conversationMs: Number(process.env.AO_PERF_CONVERSATION_MS ?? 25),
		ensureChatMs: Number(process.env.AO_PERF_ENSURE_MS ?? 30),
	});
	const throttle = Number(process.env.AO_PERF_CPU_THROTTLE ?? 1);
	if (throttle > 1) {
		const cdp = await page.context().newCDPSession(page);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
	}
	const [a, b, c] = ORCHESTRATORS;
	await page.goto(`/#/orchestrators/${a.projectId}`);
	await expect(page.getByRole("log", { name: "Conversation" }).locator("p").first()).toBeVisible({ timeout: 30_000 });
	await page.mouse.move(0, 0);
	await page.waitForTimeout(2500);
	const samples: Array<Record<string, unknown>> = [];
	const run = async (label: string, projectId: string, trigger: OpenTrigger) => {
		const sample = await measureOrchestratorOpen(page, projectId, trigger).catch((error: Error) => ({ failed: error.message.split("\n")[0] }));
		samples.push({ label, projectId, ...sample });
		await page.waitForTimeout(300);
	};
	const replyLandedWhileAway = (projectId: string) => page.evaluate(({ sessionId }) => {
		window.__aoFakeAgent!.emitConversationEvent(sessionId, `conversation-${sessionId}`);
	}, { sessionId: orchestratorSessionId(projectId) });

	await run("cold jump", b.projectId, { kind: "jump", index: 1 });
	await run("cold jump", c.projectId, { kind: "jump", index: 2 });
	for (let round = 0; round < 3; round += 1) {
		await run("warm jump, cycling 3", a.projectId, { kind: "jump", index: 0 });
		await run("warm jump, cycling 3", b.projectId, { kind: "jump", index: 1 });
		await run("warm jump, cycling 3", c.projectId, { kind: "jump", index: 2 });
	}
	for (let round = 0; round < 4; round += 1) {
		await run("warm jump, back and forth", a.projectId, { kind: "jump", index: 0 });
		await run("warm jump, back and forth", c.projectId, { kind: "jump", index: 2 });
	}
	for (let round = 0; round < 3; round += 1) {
		await replyLandedWhileAway(a.projectId);
		await page.waitForTimeout(500);
		await run("warm jump, reply landed earlier", a.projectId, { kind: "jump", index: 0 });
		await replyLandedWhileAway(b.projectId);
		await page.waitForTimeout(500);
		await run("warm jump, reply landed earlier", b.projectId, { kind: "jump", index: 1 });
	}
	for (let round = 0; round < 3; round += 1) {
		await replyLandedWhileAway(a.projectId);
		await run("warm jump, reply arriving", a.projectId, { kind: "jump", index: 0 });
		await replyLandedWhileAway(b.projectId);
		await run("warm jump, reply arriving", b.projectId, { kind: "jump", index: 1 });
	}
	for (let round = 0; round < 3; round += 1) {
		await run("sidebar row", a.projectId, { kind: "row", name: a.name });
		await run("sidebar row", b.projectId, { kind: "row", name: b.name });
	}
	for (let round = 0; round < 3; round += 1) {
		await page.evaluate(() => { location.hash = "#/projects/orch-a/sessions/worker-1"; });
		await page.getByRole("log", { name: "Conversation" }).first().waitFor();
		await page.waitForTimeout(800);
		await run("open-orchestrator from worker", a.projectId, { kind: "open-orchestrator" });
	}
	for (let round = 0; round < 3; round += 1) {
		await page.evaluate((project) => { location.hash = `#/new?project=${project}`; }, b.projectId);
		await page.getByRole("combobox", { name: "Message the agent" }).waitFor();
		await page.waitForTimeout(800);
		await run("open-orchestrator from new session page, project picked", b.projectId, { kind: "open-orchestrator" });
		await page.evaluate(() => { location.hash = "#/new"; });
		await page.getByRole("combobox", { name: "Message the agent" }).waitFor();
		await page.waitForTimeout(800);
		await run("open-orchestrator from new session page, most recent", b.projectId, { kind: "open-orchestrator" });
	}
	expect(errors).toEqual([]);
	await testInfo.attach("orchestrator-open-measurements", { contentType: "application/json",
		body: JSON.stringify({ browser: browser.version(), throttle, samples, errors }, null, 2) });
	console.log(JSON.stringify(samples));
});

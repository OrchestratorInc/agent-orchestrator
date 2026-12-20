import { expect, test, type Page } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

const projectId = "agent-switch-coachmark";
const sessionId = "agent-switch-coachmark-worker";
const shots = process.env.AO_COACHMARK_SHOTS;

async function openChat(page: Page, storage: Record<string, string>) {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.addInitScript((entries) => {
		for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(key, value);
	}, storage);
	await installFakeAgent(page, {
		projectId,
		projectName: projectId,
		workers: [{ id: sessionId, provider: "codex", title: "Switch agents", mode: "chat" }],
	});
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname === "/api/v1/agents/readiness" || pathname === "/api/v1/agents/readiness/ensure") {
			await route.fulfill({ json: { agents: [agentReadiness("codex", "Codex"), agentReadiness("claude-code", "Claude Code")] } });
			return;
		}
		if (pathname === `/api/v1/projects/${projectId}`) {
			await route.fulfill({ json: { status: "ok", project: { id: projectId, agent: "codex", config: { worker: { agent: "codex" } } } } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/conversation`) {
			const at = "2026-12-19T06:00:00Z";
			await route.fulfill({
				json: {
					conversationId: "conversation-agent-switch-coachmark",
					sessionId,
					harness: "codex",
					mode: "chat",
					controller: "ready",
					latestSequence: 2,
					oldestSequence: 1,
					hasMoreBefore: false,
					turns: [{ id: "turn-0", state: "completed", requestedAt: at, startedAt: at, completedAt: at }],
					messages: [
						{ kind: "message", id: "m-0", turnId: "turn-0", sequence: 1, revision: 0, role: "user", origin: "human", text: "Add a retry to the upload client", streaming: false, createdAt: at },
						{ kind: "message", id: "m-1", turnId: "turn-0", sequence: 2, revision: 0, role: "assistant", text: "Done: uploads now retry three times with backoff.", streaming: false, createdAt: at },
					],
					activities: [],
					settings: {},
				},
			});
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/conversation/models`) {
			await route.fulfill({ json: { models: [], selected: {} } });
			return;
		}
		await route.fulfill({ json: { status: "ok" } });
	});
	await page.goto(`/#/projects/${projectId}/sessions/${sessionId}`);
	await expect(page.getByRole("combobox", { name: "Message the agent" })).toBeVisible({ timeout: 15_000 });
}

const coachmark = (page: Page) => page.getByTestId("agent-switch-coachmark");

test("the agent switch coachmark points at the selector after 30 active minutes, once", async ({ page }) => {
	await openChat(page, { "ao.activeTime.v1": String(30 * 60_000) });
	// The coachmark's gates are read on the active-time tick.
	await expect(coachmark(page)).toBeVisible({ timeout: 30_000 });
	await expect(coachmark(page)).toContainText("two clicks");
	if (shots) await page.screenshot({ path: `${shots}/coachmark-shown.png` });

	await coachmark(page).getByRole("button", { name: "Close" }).click();
	await expect(coachmark(page)).toHaveCount(0);
	if (shots) await page.screenshot({ path: `${shots}/coachmark-dismissed.png` });
	expect(await page.evaluate(() => window.localStorage.getItem("ao.agentSwitchCoachmark.v1"))).toBe("dismissed");
});

test("the agent switch coachmark waits for 30 active minutes", async ({ page }) => {
	await openChat(page, { "ao.activeTime.v1": String(29 * 60_000) });
	await page.waitForTimeout(20_000);
	await expect(coachmark(page)).toHaveCount(0);
});

test("Show me ends the tip and plays the demo over the real selector", async ({ page }) => {
	await openChat(page, { "ao.activeTime.v1": String(30 * 60_000) });
	await expect(coachmark(page)).toBeVisible({ timeout: 30_000 });
	if (shots) await page.screenshot({ path: `${shots}/show-me-tip.png` });
	await coachmark(page).getByRole("button", { name: "Show me" }).click();
	await expect(coachmark(page)).toHaveCount(0);
	const demo = page.getByTestId("agent-switch-demo");
	await expect(demo.locator("video")).toBeVisible();
	// Click 1 opens the real selector; click 2 lands on another agent's logo without picking it.
	await expect(page.getByRole("radiogroup", { name: "Agents" })).toBeVisible();
	await page.waitForTimeout(2500);
	if (shots) await page.screenshot({ path: `${shots}/show-me-demo.png` });
	await expect(page.getByRole("radiogroup", { name: "Agents" }).getByRole("radio", { checked: true })).toHaveAccessibleName("Codex");
	await page.keyboard.press("Escape");
	await expect(demo).toHaveCount(0);
	await expect(page.getByRole("menu")).toHaveCount(0);
	expect(await page.evaluate(() => window.localStorage.getItem("ao.agentSwitchCoachmark.v1"))).toBe("dismissed");
});

import { expect, test, type Page, type Route } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

const projectId = "chat-usage-limit-switch";
const sessionId = "chat-usage-limit-switch-worker";
const now = "2026-10-19T12:00:00Z";

interface SwitchRequest {
	targetHarness: string;
	resumeTurnId?: string;
	queueWhenBusy?: boolean;
	message?: { text: string; clientMessageId: string; continuation?: boolean };
}

/**
 * A chat on Codex whose last turn failed on a usage limit, with a message queued behind it.
 * Nothing is running: the failed turn holds the queue. Returns the switch requests sent.
 */
async function installLimitedChat(page: Page, resetsAt?: string) {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await installFakeAgent(page, {
		projectId,
		projectName: projectId,
		workers: [{ id: sessionId, provider: "codex", title: "Usage limit worker", mode: "chat", status: "idle", activity: "idle" }],
	});
	const requests: SwitchRequest[] = [];
	const picks: SwitchRequest[] = [];
	const retries: string[] = [];
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route: Route) => {
		const pathname = new URL(route.request().url()).pathname;
		const method = route.request().method();
		if (pathname === "/api/v1/agents/readiness" || pathname === "/api/v1/agents/readiness/ensure") {
			await route.fulfill({ json: { agents: [agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex")] } });
			return;
		}
		if (pathname === "/api/v1/agents/chat/unavailable") {
			await route.fulfill({ json: { agents: [] } });
			return;
		}
		if (pathname === "/api/v1/agents/chat/permission-modes") {
			const modes = ["default", "accept-edits", "auto", "bypass-permissions"];
			await route.fulfill({ json: { agents: [{ agent: "claude-code", modes }, { agent: "codex", modes }] } });
			return;
		}
		const agentModels = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(pathname);
		if (agentModels) {
			await route.fulfill({ json: { agentId: agentModels[1], allowCustom: true, fetchedAt: now, models: [], selectionMode: "catalog", source: "test", stale: false } });
			return;
		}
		if (pathname === `/api/v1/projects/${projectId}`) {
			await route.fulfill({ json: { status: "ok", project: { id: projectId, agent: "codex", config: { worker: { agent: "codex" } } } } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/conversation` && method === "GET") {
			await route.fulfill({ json: {
				conversationId: "conversation-usage-limit-switch",
				sessionId,
				harness: "codex",
				mode: "chat",
				controller: "ready",
				latestSequence: 3,
				oldestSequence: 1,
				hasMoreBefore: false,
				turns: [
					{
						id: "turn-limited", state: "failed", providerTurnId: "provider-turn-1", hasHumanPrompt: true,
						errorMessage: "You've hit your usage limit. Try again at 6:01 PM.",
						usageLimit: { resetsAt, autoResume: false },
						requestedAt: now, startedAt: now, completedAt: now,
					},
					{ id: "turn-queued", state: "queued", requestedAt: now },
				],
				messages: [
					{
						kind: "message", id: "message-limited", turnId: "turn-limited", sequence: 1, revision: 0, role: "user",
						origin: "human", text: "Merge the open pull requests", streaming: false, createdAt: now,
					},
					{
						kind: "message", id: "message-queued", turnId: "turn-queued", sequence: 3, revision: 0, role: "user",
						origin: "human", text: "Also check the review comments", streaming: false, createdAt: now,
					},
				],
				activities: [],
				settings: {},
			} });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/provider-switch` && method === "POST") {
			const request = route.request().postDataJSON() as SwitchRequest;
			if (request.queueWhenBusy && !request.message) {
				picks.push(request);
				await route.fulfill({ json: { status: "ok", settingsUpdated: true } });
				return;
			}
			requests.push(request);
			await route.fulfill({ status: 409, json: { error: "conflict", code: "PROVIDER_SWITCH_busy", message: "stop here" } });
			return;
		}
		if (/\/conversation\/turns\/[^/]+\/retry$/.test(pathname) && method === "POST") {
			retries.push(pathname);
			await route.fulfill({ status: 409, json: { error: "conflict", code: "CHAT_TURN_RUNNING", message: "stop here" } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/conversation/models`) {
			await route.fulfill({ json: { models: [], selected: {} } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/conversation/skills`) {
			await route.fulfill({ json: { skills: [] } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/workspace/files`) {
			await route.fulfill({ json: { files: [], truncated: false } });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/interface-transition`) {
			await route.fulfill({ json: { supported: true, targetMode: "tui" } });
			return;
		}
		await route.fulfill({ json: { status: "ok" } });
	});
	await page.goto(`/#/projects/${projectId}/sessions/${sessionId}`);
	await expect(page.getByRole("region", { name: "Chat" })).toBeVisible({ timeout: 15_000 });
	return { requests, retries, picks };
}

const picker = (page: Page) => page.getByRole("button", { name: "Agent, model and reasoning effort for the next message" });

/** Saves a capture when AO_E2E_SHOTS names a directory; the PR's before/after come from this. */
async function capture(page: Page, name: string) {
	const dir = process.env.AO_E2E_SHOTS;
	if (!dir) return;
	// Let the menu finish its entrance and the tooltip its delay.
	await page.waitForTimeout(900);
	await page.screenshot({ path: `${dir}/${name}.png` });
}

test("a chat stopped by a usage limit can still pick another agent while a message waits behind it @P0", async ({ page }) => {
	await installLimitedChat(page, new Date(Date.now() + 5 * 60_000).toISOString());
	await expect(page.getByText("Also check the review comments")).toBeVisible();
	await picker(page).click();
	const agents = page.getByRole("radiogroup", { name: "Agents" });
	await expect(agents).toBeVisible();
	// The first row is Claude Code; hovering shows why a row is unavailable, when it is.
	await agents.getByRole("radio").first().hover();
	await capture(page, "picker");
	// With a reason the row's name carries it ("Claude Code · The agent is working. …").
	await expect(agents.getByRole("radio", { name: "Claude Code", exact: true })).toBeVisible();
	await expect(agents.getByRole("radio", { name: /The agent is working/ })).toHaveCount(0);
});

test("Resume goes to the agent picked in the composer, not the one that hit the limit @P0", async ({ page }) => {
	const { requests, retries, picks } = await installLimitedChat(page);
	await picker(page).click();
	await page.getByRole("radiogroup", { name: "Agents" }).getByRole("radio", { name: "Claude Code", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect(picker(page)).toContainText("Claude Code");
	await expect(page.getByRole("menu")).toHaveCount(0);
	await expect.poll(() => picks.map((pick) => pick.targetHarness)).toEqual(["claude-code"]);
	expect(requests).toEqual([]);
	await capture(page, "before-resume");
	await page.getByRole("button", { name: "Resume on Claude Code", exact: true }).click();
	await expect.poll(() => requests.length).toBe(1);
	expect(requests[0]).toMatchObject({
		targetHarness: "claude-code",
		// The failed turn is named, so the daemon hands its request to the new agent.
		resumeTurnId: "turn-limited",
		message: { text: expect.stringContaining("usage limit") },
	});
	// Not a stopped-task continuation: the daemon refuses one for a turn that failed.
	expect(requests[0]!.message?.continuation).toBeUndefined();
	// It did not retry the failed prompt on Codex, which has no quota left.
	expect(retries).toEqual([]);
});

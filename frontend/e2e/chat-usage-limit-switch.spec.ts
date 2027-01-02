import { expect, test, type Page, type Route } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

const projectId = "chat-usage-limit-switch";
const sessionId = "chat-usage-limit-switch-worker";
const model = { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra" };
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
async function installLimitedChat(page: Page, { resetsAt, queued = true, setupAccounts }: {
	resetsAt?: string;
	queued?: boolean;
	setupAccounts?: () => Promise<void>;
} = {}) {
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
				latestSequence: queued ? 3 : 1,
				oldestSequence: 1,
				hasMoreBefore: false,
				turns: [
					{
						id: "turn-limited", state: "failed", providerTurnId: "provider-turn-1", hasHumanPrompt: true,
						errorMessage: "You've hit your usage limit.",
						usageLimit: { resetsAt, autoResume: false },
						requestedAt: now, startedAt: now, completedAt: now,
					},
					...(queued ? [{ id: "turn-queued", state: "queued", requestedAt: now }] : []),
				],
				messages: [
					{
						kind: "message", id: "message-limited", turnId: "turn-limited", sequence: 1, revision: 0, role: "user",
						origin: "human", text: "Merge the open pull requests", streaming: false, createdAt: now,
					},
					...(queued ? [{
						kind: "message", id: "message-queued", turnId: "turn-queued", sequence: 3, revision: 0, role: "user",
						origin: "human", text: "Also check the review comments", streaming: false, createdAt: now,
					}] : []),
				],
				activities: [],
				settings: { model: model.id },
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
			await route.fulfill({ json: { models: [model], selected: { model: model.id } } });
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
	await setupAccounts?.();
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
	await installLimitedChat(page, { resetsAt: new Date(Date.now() + 5 * 60_000).toISOString() });
	await expect(page.getByText("Also check the review comments")).toBeVisible();
	await expect(page.getByTestId("usage-limit-switch-hint")).toBeVisible();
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

test("the Codex account picker unlocks after verifying a completed move at a usage limit @P0", async ({ page }) => {
	const submitted: string[] = [];
	const accept = Promise.withResolvers<void>();
	const verify = Promise.withResolvers<void>();
	const transition = { id: "move", sessionId, sourceAccountId: "work", targetAccountId: "home", sourceMode: "chat", targetMode: "chat", phase: "target_starting", createdAt: now, updatedAt: now };
	let reads = 0;
	let accepted = false;
	const { retries } = await installLimitedChat(page, { queued: false, setupAccounts: async () => {
		await page.route("**/api/v1/agents/accounts?*", (route) => route.fulfill({ json: {
			accounts: ["work", "home", "old"].map((id) => ({ id, provider: "codex", email: `${id}@example.com`, signedIn: id !== "old" })),
		} }));
		await page.route(`**/agents/accounts/sessions/${sessionId}`, async (route) => {
			if (route.request().method() === "PUT") {
				submitted.push(route.request().postDataJSON().accountId);
				await accept.promise;
				accepted = true;
				return route.fulfill({ json: { transition } });
			}
			if (submitted.length) {
				reads++;
				await verify.promise;
			}
			return route.fulfill({ json: { codex: submitted.length ? "home" : "work" } });
		});
		await page.route(`**/sessions/${sessionId}/interface-transition`, (route) =>
			route.fulfill({ json: { supported: true, targetMode: "chat", transition: accepted ? transition : undefined } }));
	} });
	const openAccounts = async (name: string) => {
		await picker(page).click();
		await page.getByRole("menuitem", { name: `Account: ${name}@example.com` }).press("ArrowRight");
	};
	const work = page.getByRole("menuitemradio", { name: /work@example.com/ });
	const home = page.getByRole("menuitemradio", { name: /home@example.com/ });
	const signedOut = page.getByRole("menuitemradio", { name: /old@example.com.*Signed out/ });
	await openAccounts("work");
	await expect(work).toBeFocused();
	await expect(signedOut).toBeDisabled();
	await expect(signedOut.getByText("Signed out")).toBeVisible();
	await capture(page, "accounts");
	await page.keyboard.press("ArrowDown");
	await expect(home).toBeFocused();
	await page.keyboard.press("Enter");
	await expect.poll(() => submitted).toEqual(["home"]);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("status").filter({ hasText: "Switching account" })).toBeVisible();
	await picker(page).click();
	const account = page.getByRole("menuitem", { name: /^Account: / });
	await expect(account).toBeDisabled();
	await expect(account).toHaveAccessibleDescription("Switching account");
	await capture(page, "submitted");
	accept.resolve();
	await expect(page.getByRole("status").filter({ hasText: "Starting the agent" })).toBeVisible();
	await expect(account).toBeDisabled();
	await expect(account).toHaveAttribute("aria-busy", "true");
	await expect(account).toHaveAccessibleName("Account: work@example.com → home@example.com");
	await expect(account).toHaveAccessibleDescription("Starting the agent");
	await expect(account).toHaveText("WOHO");
	await capture(page, "starting");
	await account.click({ force: true });
	await expect(home).toBeHidden();
	await account.press("ArrowRight");
	await expect(home).toBeHidden();
	await page.keyboard.press("Escape");
	transition.phase = "completed";
	await expect.poll(() => reads).toBe(1);
	await openAccounts("home");
	await expect(home).toBeFocused();
	await expect(work).toBeDisabled();
	await expect(page.getByRole("menu").getByText(/Checking your account/)).toBeVisible();
	await expect(work).toHaveAccessibleDescription(/Checking your account/);
	await capture(page, "checking");
	verify.resolve();
	await expect(work).toBeEnabled();
	await expect(account).toBeEnabled();
	await expect(account).not.toHaveAttribute("aria-busy");
	await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
	await expect(page.getByTestId("usage-limit-switch-hint")).toHaveCount(0);
	await page.keyboard.press("ArrowLeft");
	await expect(home).toBeHidden();
	await page.keyboard.press("ArrowRight");
	await expect(work).toBeFocused();
	await expect(home).toBeChecked();
	await expect(signedOut).toBeDisabled();
	await page.keyboard.press("ArrowDown");
	await expect(home).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(page.getByRole("menuitem", { name: "Add account" })).toBeFocused();
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");
	await capture(page, "verified");
	expect(reads).toBe(1);
	expect(submitted).toEqual(["home"]);
	expect(retries).toEqual([]);
});

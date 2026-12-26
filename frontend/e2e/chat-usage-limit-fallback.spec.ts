import { expect, test, type Page, type Route } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

// The usage-limit agent fallback from the user's side: the ordered list in
// Settings, the offer to switch a chat when no list is set, and the warning
// before an account reaches its limit. AO_E2E_SHOTS saves the screens.

const projectId = "chat-usage-limit-fallback";
const sessionId = "chat-usage-limit-fallback-worker";
const now = "2026-10-19T12:00:00Z";

interface SwitchRequest {
	targetHarness: string;
	resumeTurnId?: string;
	message?: { text: string };
}

interface Options {
	/** The chat's last turn was refused for a usage limit. */
	limited: boolean;
	/** The fallback list the daemon reports; the Settings row edits it. */
	fallbacks: string[];
	/** How full the chat's Codex account is, in percent. */
	usedPercent?: number;
}

async function installChat(page: Page, options: Options) {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await installFakeAgent(page, {
		projectId,
		projectName: projectId,
		workers: [{ id: sessionId, provider: "codex", title: "Release checklist", mode: "chat", status: "idle", activity: "idle" }],
	});
	const state = { fallbacks: [...options.fallbacks] };
	const saved: string[][] = [];
	const switches: SwitchRequest[] = [];
	const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
	const settings = () => ({
		defaultSessionMode: "chat", harnessDefaults: {}, chatHarnesses: ["claude-code", "codex", "cursor"],
		client: "", localEnabled: true, cloudEnabled: false, cloudControlPlaneUrl: "", trackerIntakeEnabled: false,
		chatHibernationEnabled: false, versionRefresh: true, computerUse: false, claudeInChrome: "follow",
		commitAttribution: false, skillSharing: false, canvas: false, botsExperience: false, orchestratorMode: "v1",
		sessionRetentionDays: 0, accountHandoff: false, archiveOnMerge: true, limitAgentFallbacks: state.fallbacks,
	});
	const turn = options.limited
		? {
			id: "turn-limited", state: "failed", providerTurnId: "provider-turn-1", hasHumanPrompt: true,
			errorMessage: "You've hit your usage limit. Try again later.",
			usageLimit: { resetsAt, autoResume: false },
			requestedAt: now, startedAt: now, completedAt: now,
		}
		: { id: "turn-done", state: "completed", providerTurnId: "provider-turn-1", hasHumanPrompt: true, requestedAt: now, startedAt: now, completedAt: now };
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route: Route) => {
		const pathname = new URL(route.request().url()).pathname;
		const method = route.request().method();
		if (pathname === "/api/v1/settings" && method === "GET") {
			await route.fulfill({ json: settings() });
			return;
		}
		if (pathname === "/api/v1/settings/limit-agent-fallback" && method === "PATCH") {
			const body = route.request().postDataJSON() as { agents: string[] };
			saved.push(body.agents);
			state.fallbacks = body.agents;
			await route.fulfill({ json: settings() });
			return;
		}
		if (pathname === "/api/v1/agents/readiness" || pathname === "/api/v1/agents/readiness/ensure") {
			await route.fulfill({ json: { agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex"),
				agentReadiness("cursor", "Cursor", { installation: "not_installed" }),
			] } });
			return;
		}
		if (pathname === "/api/v1/agents/accounts") {
			await route.fulfill({ json: { accounts: [{
				id: "acct-codex", provider: "codex", kind: "subscription", default: true, device: false,
				loggedIn: true, signedIn: true, email: "dev@example.com", plan: "plus",
				limits: { fetchedAt: new Date().toISOString(), windows: [
					{ id: "codex:5h", label: "Session (5h)", usedPercent: options.usedPercent ?? 30, resetsAt, durationMinutes: 300 },
				] },
			}] } });
			return;
		}
		if (pathname === `/api/v1/agents/accounts/sessions/${sessionId}`) {
			await route.fulfill({ json: { codex: "acct-codex" } });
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
				conversationId: "conversation-usage-limit-fallback",
				sessionId, harness: "codex", mode: "chat", controller: "ready",
				latestSequence: 2, oldestSequence: 1, hasMoreBefore: false,
				turns: [turn],
				messages: [
					{
						kind: "message", id: "message-request", turnId: turn.id, sequence: 1, revision: 0, role: "user",
						origin: "human", text: "Run the release checklist and open the PR", streaming: false, createdAt: now,
					},
					...(options.limited ? [] : [{
						kind: "message", id: "message-answer", turnId: turn.id, sequence: 2, revision: 0, role: "assistant",
						text: "The checklist passed. I opened the PR.", streaming: false, createdAt: now,
					}]),
				],
				activities: [], settings: {},
			} });
			return;
		}
		if (pathname === `/api/v1/sessions/${sessionId}/provider-switch` && method === "POST") {
			switches.push(route.request().postDataJSON() as SwitchRequest);
			await route.fulfill({ status: 409, json: { error: "conflict", code: "PROVIDER_SWITCH_busy", message: "stop here" } });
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
		// Everything else, such as the Settings page's own reads, comes from the shared fake.
		await route.fallback();
	});
	await page.goto(`/#/projects/${projectId}/sessions/${sessionId}`);
	await expect(page.getByRole("region", { name: "Chat" })).toBeVisible({ timeout: 15_000 });
	return { saved, switches };
}

/** Saves a capture when AO_E2E_SHOTS names a directory. */
async function capture(page: Page, name: string) {
	const dir = process.env.AO_E2E_SHOTS;
	if (!dir) return;
	await page.waitForTimeout(900);
	await page.screenshot({ path: `${dir}/${name}.png` });
}

test("with no fallback agent set, a limited chat offers another agent and resumes there @P0", async ({ page }) => {
	const { switches } = await installChat(page, { limited: true, fallbacks: [] });
	const hint = page.getByTestId("usage-limit-switch-hint");
	await expect(hint).toContainText("No fallback agent is set.");
	// Cursor is not installed here, so only Claude Code is offered.
	await expect(hint.getByRole("button", { name: /^Use / })).toHaveCount(1);
	await capture(page, "1-limited-no-fallback");

	await hint.getByRole("button", { name: "Use Claude Code" }).click();
	const resume = page.getByRole("button", { name: "Resume on Claude Code", exact: true });
	await expect(resume).toBeVisible();
	await capture(page, "2-resume-on-picked-agent");

	await resume.click();
	await expect.poll(() => switches.length).toBe(1);
	expect(switches[0]).toMatchObject({ targetHarness: "claude-code", resumeTurnId: "turn-limited" });
});

test("the card's link opens the ordered fallback list, which saves each change @P0", async ({ page }) => {
	const { saved } = await installChat(page, { limited: true, fallbacks: [] });
	await page.getByRole("button", { name: "Switch automatically next time" }).click();
	const add = page.getByRole("button", { name: "Add agent" });
	await expect(add).toBeVisible();
	await capture(page, "3-settings-empty-list");

	await add.click();
	await page.getByRole("menuitem", { name: "Cursor" }).click();
	await expect.poll(() => saved.at(-1)).toEqual(["cursor"]);
	await expect(add).toContainText("Add another");
	await add.click();
	await page.getByRole("menuitem", { name: "Claude Code" }).click();
	await expect.poll(() => saved.at(-1)).toEqual(["cursor", "claude-code"]);

	const entries = page.getByTestId("limit-agent-fallback-entry");
	await expect(entries).toHaveCount(2);
	await expect(entries.nth(0)).toContainText("1. Cursor");
	await expect(entries.nth(0)).toContainText("Not installed, so it is passed over");
	await capture(page, "4-settings-ordered-list");

	await page.getByRole("button", { name: "Move Claude Code up" }).click();
	await expect.poll(() => saved.at(-1)).toEqual(["claude-code", "cursor"]);
	await expect(entries.nth(0)).toContainText("1. Claude Code");
	await capture(page, "5-settings-reordered");

	await page.getByRole("button", { name: "Remove Cursor" }).click();
	await expect.poll(() => saved.at(-1)).toEqual(["claude-code"]);
	await expect(entries).toHaveCount(1);
});

test("an account near its limit warns before the chat is refused @P0", async ({ page }) => {
	await installChat(page, { limited: false, fallbacks: [], usedPercent: 92 });
	const warning = page.getByTestId("nudge-composer-band");
	await expect(warning).toContainText("Codex has used 92% of its usage limit");
	await expect(warning).toContainText("No fallback agent is set");
	await expect(warning.getByRole("button", { name: "Use Claude Code" })).toBeVisible();
	await capture(page, "6-near-limit-no-fallback");

	await warning.getByRole("button", { name: "Dismiss" }).click();
	await expect(warning).toHaveCount(0);
});

test("with a fallback list, the warning lists the agents AO will try @P0", async ({ page }) => {
	await installChat(page, { limited: false, fallbacks: ["claude-code"], usedPercent: 94 });
	const warning = page.getByTestId("nudge-composer-band");
	await expect(warning).toContainText("Codex has used 94% of its usage limit");
	await expect(warning).toContainText("If it runs out, Orchestrator tries your fallback agents in order: Claude Code.");
	await capture(page, "7-near-limit-with-fallback");
});

test("an account with room shows no warning @P0", async ({ page }) => {
	await installChat(page, { limited: false, fallbacks: [], usedPercent: 40 });
	await expect(page.getByText("The checklist passed. I opened the PR.")).toBeVisible();
	await expect(page.getByTestId("nudge-composer-band")).toHaveCount(0);
});

import { expect, test, type Page } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

// The new chat page hands its brief to the session's chat when the first send
// creates it. The first session ever opened used to draw a blank pane for a
// moment while the session view's lazy chunk resolved, even when preloaded.

const projectId = "handoff";
const at = new Date().toISOString();

async function setup(page: Page, { existingSession = false } = {}) {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await installFakeAgent(page, {
		projectId,
		projectName: projectId,
		workers: existingSession ? [{ id: "handoff-w1", provider: "codex", title: "Hand this over", mode: "chat" }] : [],
	});
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname === "/api/v1/settings") return route.fulfill({ json: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } });
		if (pathname === "/api/v1/agents/chat/permission-modes") {
			return route.fulfill({ json: { agents: [{ agent: "codex", modes: ["default", "accept-edits", "auto", "bypass-permissions"] }] } });
		}
		if (pathname.startsWith("/api/v1/agents/readiness")) return route.fulfill({ json: { agents: [agentReadiness("codex", "Codex")] } });
		if (pathname === `/api/v1/projects/${projectId}`) {
			return route.fulfill({ json: { status: "ok", project: { id: projectId, agent: "codex", config: { worker: { agent: "codex" } } } } });
		}
		if (pathname === "/api/v1/orchestrators/delegate") {
			await page.evaluate(() => (window as unknown as { __aoFakeAgent: { createWorker: (worker: unknown) => void } }).__aoFakeAgent
				.createWorker({ id: "handoff-w1", provider: "codex", title: "Hand this over", mode: "chat" }));
			return route.fulfill({ json: { workerId: "handoff-w1" } });
		}
		if (pathname === "/api/v1/sessions/handoff-w1/conversation") {
			return route.fulfill({ json: {
				conversationId: "c-handoff", sessionId: "handoff-w1", harness: "codex", mode: "chat", controller: "ready",
				latestSequence: 1, oldestSequence: 1, hasMoreBefore: false,
				turns: [{ id: "t1", state: "running", requestedAt: at, startedAt: at }],
				messages: [{ kind: "message", id: "m1", turnId: "t1", sequence: 1, revision: 0, role: "user", origin: "human", text: "Hand this over", streaming: false, createdAt: at }],
				activities: [], settings: {},
			} });
		}
		return route.fulfill({ json: { status: "ok" } });
	});
}

test("renderer: the first send from the new chat page never blanks the composer @T0", async ({ page }) => {
	await setup(page);
	await page.goto(`/#/new?project=${projectId}`);
	const prompt = page.getByRole("combobox", { name: "Message the agent" });
	await expect(prompt).toBeVisible();
	// The page preloads the session view as it opens; give it the moment typing would.
	await page.waitForTimeout(1500);
	// Every frame counts, so a requestAnimationFrame loop watches for a missing composer.
	await page.evaluate(() => {
		const seen = { blank: false };
		(window as unknown as { __handoff: typeof seen }).__handoff = seen;
		const tick = () => {
			if (!document.querySelector('[role="combobox"][aria-label="Message the agent"]')) seen.blank = true;
			requestAnimationFrame(tick);
		};
		tick();
	});
	await prompt.click();
	await page.keyboard.type("Hand this over");
	const delegated = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/v1/orchestrators/delegate" && request.method() === "POST");
	await page.keyboard.press("Enter");
	// Leave an unselected policy to the daemon's project and harness defaults.
	expect((await delegated).postDataJSON()).not.toHaveProperty("approvalMode");
	await expect(page).toHaveURL(/sessions\/handoff-w1/);
	await expect(prompt).toBeVisible();
	await page.waitForTimeout(500);
	expect(await page.evaluate(() => (window as unknown as { __handoff: { blank: boolean } }).__handoff.blank)).toBe(false);
});

// The composer's shortcuts work on the new chat page as on the session's chat.
test("renderer: Cmd/Ctrl+Shift+M opens the model menu on the new chat page and in the chat @T0", async ({ page }) => {
	await setup(page, { existingSession: true });
	for (const where of ["new", "session"] as const) {
		if (where === "new") await page.goto(`/#/new?project=${projectId}`);
		else await page.goto(`/#/projects/${projectId}/sessions/handoff-w1`);
		const prompt = page.getByRole("combobox", { name: "Message the agent" });
		await expect(prompt).toBeVisible();
		await expect(page.locator("[data-shortcut-target='model-picker']")).toBeEnabled();
		// The click's selectionchange reaches the editor as its own task. Lexical
		// focuses its root when it applies that selection, so a shortcut pressed
		// before then has its menu closed under it: wait for it to land first.
		const selectionSettled = page.evaluate(() => new Promise<void>((resolve) => {
			document.addEventListener("selectionchange", () => setTimeout(resolve, 0), { once: true });
			setTimeout(resolve, 1000);
		}));
		await prompt.click();
		await selectionSettled;
		await page.keyboard.press("ControlOrMeta+Shift+KeyM");
		await expect(page.getByRole("menu")).toBeVisible();
		// Closing hands the caret back to the composer.
		await page.keyboard.press("Escape");
		await expect(page.getByRole("menu")).toBeHidden();
		await expect(prompt).toBeFocused();
	}
});

test("renderer: New Chat offers base files without a workspace and keeps the brief on a capacity refusal @T0", async ({ page }) => {
	await setup(page);
	await page.route(`**/api/v1/projects/${projectId}/tasks/prepare`, (route) =>
		route.fulfill({ json: { ok: true, filePaths: ["README.md"] } }));
	await page.route("**/api/v1/orchestrators/delegate", (route) =>
		route.fulfill({ status: 409, json: { error: "conflict", code: "WORKER_LIMIT_REACHED", message: "Local worker limit reached (1)." } }));
	await page.goto(`/#/new?project=${projectId}`);
	const prompt = page.getByRole("combobox", { name: "Message the agent" });
	await prompt.click();
	await page.keyboard.type("Review @README");
	await page.getByRole("option", { name: /README\.md/ }).click();
	await expect(prompt.locator('[data-composer-token="file"]')).toHaveAttribute("data-value", "README.md");
	await page.keyboard.press("Enter");
	await expect(page.getByText("Local worker limit reached (1).")).toBeVisible();
	await expect(prompt).toHaveText("Review README.md");
});

for (const detached of [false, true]) {
	test(`renderer: a ${detached ? "detached" : "foreground"} capacity retry leaves the follow-up unsent in the created chat @T0`, async ({ page }) => {
		await setup(page);
		const endpoint = "**/api/v1/orchestrators/delegate";
		const { promise: gate, resolve: refuse } = Promise.withResolvers<void>();
		await page.route(endpoint, async (route) => {
			await gate;
			await route.fulfill({ status: 409, json: { error: "conflict", code: "WORKER_LIMIT_REACHED", message: "Local worker limit reached (1)." } });
		}, { times: 1 });
		await page.goto(`/#/new?project=${projectId}`);
		const prompt = page.getByRole("combobox", { name: "Message the agent" });
		await prompt.click();
		await page.keyboard.type("Hand this over");
		const first = page.waitForRequest(endpoint);
		await page.keyboard.press("Enter");
		await first;
		await prompt.click();
		await page.keyboard.type("Also add tests");
		await expect(prompt).toHaveText("Also add tests");
		if (detached) {
			await page.keyboard.press("Enter");
			await page.evaluate(async () => {
				const url = "/src/renderer/stores/ui-store.ts";
				const { useUiStore } = await import(url);
				useUiStore.getState().requestNewTask("handoff");
			});
			await expect(page.getByText(/in the background…/)).toBeVisible();
			await expect(prompt).toHaveText("");
		}
		refuse();
		await expect(page.getByText("Local worker limit reached (1).")).toBeVisible();
		if (detached) await page.getByRole("alert").getByRole("button", { name: "Restore message" }).click();
		await expect(prompt).toHaveText("Hand this over");
		if (detached) {
			await page.reload();
			await expect(prompt).toHaveText("Hand this over");
		}
		await prompt.click();
		const retry = page.waitForRequest(endpoint);
		await page.keyboard.press("Enter");
		expect((await retry).postDataJSON().brief).toBe("Hand this over");
		await expect(page).toHaveURL(/sessions\/handoff-w1/);
		await expect(prompt).toHaveText("Also add tests");
		expect(await page.evaluate(async () => {
			const url = "/src/renderer/lib/chat-drafts.ts";
			const { newChatDraftScope, readChatSessionDraft, getChatComposerMutation } = await import(url);
			const scope = newChatDraftScope();
			const { composer } = readChatSessionDraft(scope);
			return {
				text: composer.text,
				delivery: Boolean(composer.delivery),
				pending: getChatComposerMutation(scope).pending,
				followUp: Boolean(composer.newChatFollowUp),
			};
		})).toEqual({ text: "", delivery: false, pending: false, followUp: false });
	});
}

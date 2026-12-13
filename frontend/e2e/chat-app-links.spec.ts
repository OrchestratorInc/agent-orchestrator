import { expect, test, type Page } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

// In-app place links (#9850): a link an agent writes in chat opens that place
// in the app, in place, and a link to something gone says so.

const sessionId = "chat-app-links";
const now = "2026-12-05T12:00:00Z";
const reply = [
	"Turn it on under [Appearance](ao://settings/general#appearance).",
	"Your [old project](ao://projects/gone-project) was removed.",
	"Your [board](ao://projects/fake-proj) and [artifacts](ao://artifacts) are here.",
].join("\n\n");

async function openChat(page: Page) {
	await installFakeAgent(page, { workers: [{ id: sessionId, title: "Links", mode: "chat" }] });
	await page.route(`**/api/v1/sessions/${sessionId}/**`, async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/conversation")) {
			return route.fulfill({
				json: {
					conversationId: "conversation-app-links", sessionId, harness: "codex", mode: "chat", controller: "ready",
					latestSequence: 2, oldestSequence: 1, hasMoreBefore: false,
					turns: [{ id: "turn-1", state: "completed", requestedAt: now, startedAt: now, completedAt: now }],
					messages: [
						{ kind: "message", id: "user-1", turnId: "turn-1", sequence: 1, revision: 0, role: "user", origin: "human", text: "Where is dark mode?", streaming: false, createdAt: now },
						{ kind: "message", id: "agent-1", turnId: "turn-1", sequence: 2, revision: 0, role: "assistant", origin: "agent", text: reply, streaming: false, createdAt: now },
					],
					activities: [],
					settings: {},
				},
			});
		}
		if (path.endsWith("/conversation/models")) return route.fulfill({ json: { models: [], selected: {} } });
		if (path.endsWith("/conversation/skills")) return route.fulfill({ json: { skills: [] } });
		if (path.endsWith("/workspace/files")) return route.fulfill({ json: { files: [], truncated: false } });
		return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } });
	});
	await showChat(page);
}

async function showChat(page: Page) {
	await page.goto(`/#/projects/fake-proj/sessions/${sessionId}`);
	await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 30_000 });
}

test("a chat link opens a Settings section in place and outlines it @T0", async ({ page }) => {
	await openChat(page);
	const before = page.url().split("#")[0];
	await page.getByRole("log", { name: "Conversation" }).getByRole("link", { name: "Appearance" }).click();
	// Settings is a dialog, or a page in the new interface: either way it opens on General.
	await expect(page.getByRole("heading", { name: "Appearance" })).toBeVisible();
	await expect(page.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
	await expect(page.locator("[data-ao-link-highlight]")).toHaveCount(1);
	await expect(page.getByText(/Couldn't find/)).toHaveCount(0);
	await expect(page.locator("[data-ao-link-highlight]")).toHaveCount(0, { timeout: 5_000 });
	// In place: the app never reloaded or left its page.
	expect(page.url().split("#")[0]).toBe(before);
});

test("a chat link to a deleted project lands on Home and says so; project and page links navigate @T0", async ({ page }) => {
	await openChat(page);
	const log = page.getByRole("log", { name: "Conversation" });
	await log.getByRole("link", { name: "old project" }).click();
	await expect(page.getByText(/"gone-project" no longer exists/)).toBeVisible();
	await expect.poll(() => new URL(page.url()).hash).toBe("#/");

	await showChat(page);
	await page.getByRole("log", { name: "Conversation" }).getByRole("link", { name: "board" }).click();
	await expect.poll(() => new URL(page.url()).hash).toBe("#/projects/fake-proj");

	await showChat(page);
	await page.getByRole("log", { name: "Conversation" }).getByRole("link", { name: "artifacts" }).click();
	await expect.poll(() => new URL(page.url()).hash).toBe("#/artifacts");
});

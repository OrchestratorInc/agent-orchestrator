import { expect, test } from "@playwright/test";

// Renderer smoke for the chat-first onboarding (docs/onboarding.md). dev:web
// always has mock projects, so first-run onboarding never opens here; the test
// opens the chat the way landAfterSetup does, through the app's own module
// (Vite serves it, so the import is the instance the app uses), then drives the
// rendered page. The agent path needs a daemon and is covered by IntroChat.test.tsx.

async function openIntroChat(page: import("@playwright/test").Page) {
	await page.goto("/");
	await expect(page.getByText("Jump back right in")).toBeVisible({ timeout: 15_000 });
	await page.evaluate(async ([funnelPath, chatPath]) => {
		const funnel = (await import(/* @vite-ignore */ funnelPath)) as { startFirstTaskFunnel: () => void };
		const chat = (await import(/* @vite-ignore */ chatPath)) as { openIntroChat: () => void };
		funnel.startFirstTaskFunnel();
		chat.openIntroChat();
	}, ["/src/renderer/components/onboarding/FirstTaskFunnel.tsx", "/src/renderer/lib/intro-chat.ts"] as const);
	await expect(page.getByText("Hi. What do you want Orchestrator to help with?")).toBeVisible({ timeout: 15_000 });
}

test("renderer: the onboarding chat is the app's chat box with a question ready to send", async ({ page }) => {
	await openIntroChat(page);
	// The app's own chat box, not a copy of it, prefilled and with no answer chips.
	await expect(page.locator("[data-chat-composer-box]")).toBeVisible();
	await expect(page.locator("[data-chat-composer-box]")).toContainText("How can Orchestrator help me?");
	await expect(page.locator(".welcome-prompt-suggestion")).toHaveCount(0);
	await expect(page.getByRole("button", { name: /skip/i })).toHaveCount(0);
	await page.screenshot({ path: process.env.AO_SMOKE_SHOTS ? `${process.env.AO_SMOKE_SHOTS}/intro-chat-prefilled.png` : undefined });
});

test("renderer: the outlined add-project button opens Add Project", async ({ page }) => {
	await openIntroChat(page);
	await page.evaluate(async (path) => {
		const chat = (await import(/* @vite-ignore */ path)) as { updateIntroChat: (patch: { sessionId: string }) => void };
		chat.updateIntroChat({ sessionId: "onboarding-session" });
	}, "/src/renderer/lib/intro-chat.ts");
	const highlight = (sessionId: string) => page.evaluate((id) => (window as unknown as Record<string, (t: string, n: string, s: string) => string>).__aoAppHighlight("add-project", "Add your first project here", id), sessionId);
	// What `ao app highlight add-project` does through the desktop runtime.
	expect(await highlight("another-session")).toBe("not_visible");
	expect(await highlight("onboarding-session")).toBe("shown");
	await expect(page.locator('[data-ao-highlight="add-project"]')).toBeAttached();
	await page.locator('[data-ao-target="add-project"]:visible').first().click();
	await expect(page.locator('[data-ao-highlight="add-project"]')).toHaveCount(0);
	await expect(page.getByRole("dialog")).toBeVisible();
});

test("renderer: Home resumes onboarding on reload and falls back once in a new window @T0", async ({ page }) => {
	await openIntroChat(page);
	await page.reload();
	await expect(page.getByText("Hi. What do you want Orchestrator to help with?")).toBeVisible({ timeout: 15_000 });
	await expect(page.getByRole("dialog")).toHaveCount(0);
	const nextWindow = await page.context().newPage();
	await nextWindow.goto("/");
	await expect(nextWindow.getByRole("dialog")).toBeVisible({ timeout: 15_000 });
	await expect(nextWindow.getByText("Hi. What do you want Orchestrator to help with?")).toHaveCount(0);
	const laterWindow = await page.context().newPage();
	await laterWindow.goto("/");
	await expect(laterWindow.getByText("Jump back right in")).toBeVisible({ timeout: 15_000 });
	await expect(laterWindow.getByRole("dialog")).toHaveCount(0);
});

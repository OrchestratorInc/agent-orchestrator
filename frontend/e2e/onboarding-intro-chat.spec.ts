import { expect, test } from "@playwright/test";

// Renderer smoke for the chat-first onboarding (docs/onboarding.md). dev:web
// always has mock projects, so first-run onboarding never opens here; the test
// opens the chat the way landAfterSetup does, through the app's own module
// (Vite serves it, so the import is the instance the app uses), then drives the
// rendered page. The agent path needs a daemon and is covered by IntroChat.test.tsx.

async function openIntroChat(page: import("@playwright/test").Page) {
	await page.goto("/");
	await expect(page.getByText("Jump back right in")).toBeVisible();
	await page.evaluate(async ([funnelPath, chatPath]) => {
		const funnel = (await import(/* @vite-ignore */ funnelPath)) as { startFirstTaskFunnel: () => void };
		const chat = (await import(/* @vite-ignore */ chatPath)) as { openIntroChat: () => void };
		funnel.startFirstTaskFunnel();
		chat.openIntroChat();
	}, ["/src/renderer/components/onboarding/FirstTaskFunnel.tsx", "/src/renderer/lib/intro-chat.ts"] as const);
	await expect(page.getByText("Hi. What do you want Orchestrator to help with?")).toBeVisible();
}

test("renderer: the onboarding chat is the app's chat box with a question ready to send", async ({ page }) => {
	await openIntroChat(page);
	// The app's own chat box, not a copy of it, prefilled and with no answer chips.
	await expect(page.locator("[data-chat-composer-box]")).toBeVisible();
	await expect(page.locator("[data-chat-composer-box]")).toContainText("What can Orchestrator do?");
	await expect(page.locator(".welcome-prompt-suggestion")).toHaveCount(0);
	await page.screenshot({ path: process.env.AO_SMOKE_SHOTS ? `${process.env.AO_SMOKE_SHOTS}/intro-chat-prefilled.png` : undefined });
});

test("renderer: the outlined add-project button opens Add Project", async ({ page }) => {
	await openIntroChat(page);
	// What `ao app highlight add-project` does through the desktop runtime.
	await page.evaluate(() => (window as unknown as Record<string, (t: string, n: string, s: string) => string>).__aoAppHighlight("add-project", "Add your first project here", ""));
	await expect(page.locator('[data-ao-highlight="add-project"]')).toBeAttached();
	await page.locator('[data-ao-target="add-project"]:visible').first().click();
	await expect(page.locator('[data-ao-highlight="add-project"]')).toHaveCount(0);
	await expect(page.getByRole("dialog")).toBeVisible();
});

test("renderer: Skip in the onboarding chat lands on Home with Add Project", async ({ page }) => {
	await openIntroChat(page);
	await page.screenshot({ path: process.env.AO_SMOKE_SHOTS ? `${process.env.AO_SMOKE_SHOTS}/intro-chat-opening.png` : undefined });
	await page.getByRole("button", { name: "Skip, set up a project myself" }).click();
	await expect(page.getByText("Hi. What do you want Orchestrator to help with?")).toHaveCount(0);
	await expect(page.getByText("Jump back right in")).toBeVisible();
	await expect(page.getByRole("dialog")).toBeVisible();
	// Screenshots for review only: let the dialog settle first.
	if (process.env.AO_SMOKE_SHOTS) {
		await page.waitForTimeout(600);
		await page.screenshot({ path: `${process.env.AO_SMOKE_SHOTS}/intro-chat-skipped.png` });
	}
});

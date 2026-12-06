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

test("renderer: the onboarding chat answers a tap and points at the add-project button", async ({ page }) => {
	await openIntroChat(page);
	for (const answer of ["Run more than one coding agent at a time", "Check on my agents from my phone", "Spend less time watching agents", "Not sure yet, show me what it does"]) {
		await expect(page.getByRole("button", { name: answer })).toBeVisible();
	}
	await page.getByRole("button", { name: "Spend less time watching agents" }).click();
	await expect(page.getByText(/Agents here keep going without you/)).toBeVisible();
	await expect(page.getByRole("button", { name: "Run more than one coding agent at a time" })).toHaveCount(0);
	// No buttons of its own: it outlines the sidebar's add-project button, with a note.
	await expect(page.getByRole("button", { name: "Open a folder" })).toHaveCount(0);
	await expect(page.locator('[data-ao-highlight="add-project"]')).toContainText("Add your first project here");
	// The app's own chat box, not a copy of it.
	await expect(page.locator("[data-chat-composer-box]")).toBeVisible();
	await page.screenshot({ path: process.env.AO_SMOKE_SHOTS ? `${process.env.AO_SMOKE_SHOTS}/intro-chat-replied.png` : undefined });
});

test("renderer: the outlined add-project button opens Add Project", async ({ page }) => {
	await openIntroChat(page);
	await page.getByRole("button", { name: "Not sure yet, show me what it does" }).click();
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

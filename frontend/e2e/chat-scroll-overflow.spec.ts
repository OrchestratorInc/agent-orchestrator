import { expect, test } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

const sessionId = "chat-scroll";
const now = "2026-08-08T08:00:00Z";

const turns = Array.from({ length: 40 }, (_, index) => ({
	id: `turn-${index}`,
	state: "completed",
	requestedAt: now,
	startedAt: now,
	completedAt: now,
}));

const messages = turns.flatMap((turn, index) => [
	{
		kind: "message",
		id: `user-${index}`,
		turnId: turn.id,
		sequence: index * 2 + 1,
		revision: 0,
		role: "user",
		origin: "human",
		text: `Investigate the chat scroll marker for turn ${index + 1}.`,
		streaming: false,
		createdAt: now,
	},
	{
		kind: "message",
		id: `assistant-${index}`,
		turnId: turn.id,
		sequence: index * 2 + 2,
		revision: 0,
		role: "assistant",
		origin: "provider",
		text: "The conversation needs enough durable history to make its minimap interactive. ".repeat(4),
		streaming: false,
		createdAt: now,
	},
]);

test.beforeEach(async ({ page }) => {
	await installFakeAgent(page, {
		workers: [{ id: sessionId, title: "Debug chat scroll", mode: "chat" }],
	});

	await page.route(`**/api/v1/sessions/${sessionId}/**`, async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/conversation")) {
			await route.fulfill({
				json: {
					conversationId: "conversation-chat-scroll",
					sessionId,
					harness: "codex",
					mode: "chat",
					controller: "ready",
					latestSequence: messages.length,
					oldestSequence: 1,
					hasMoreBefore: false,
					turns,
					messages,
					activities: [],
					settings: {},
				},
			});
			return;
		}
		if (path.endsWith("/conversation/models")) {
			await route.fulfill({ json: { models: [], selected: {} } });
			return;
		}
		if (path.endsWith("/conversation/skills")) {
			await route.fulfill({ json: { skills: [] } });
			return;
		}
		if (path.endsWith("/workspace/files")) {
			await route.fulfill({ json: { files: [], truncated: false } });
			return;
		}
		if (path.endsWith("/interface-transition")) {
			await route.fulfill({ json: { supported: true, targetMode: "tui" } });
			return;
		}
		await route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } });
	});

	await page.goto(`/#/projects/fake-proj/sessions/${sessionId}`);
	await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 15000 });
});

test("chat minimap does not make the session pane scroll horizontally", async ({ page }) => {

	// The inspector is closed by default, so minimap markers are available.

	const marker = page.locator("[data-chat-scroll-marker]").first();
	await expect(marker).toBeVisible();
	await marker.hover();
	const activeMarker = marker.locator(".chat-scroll-marker");
	await expect(activeMarker).toHaveClass(/chat-scroll-marker-active/);
	await expect.poll(() => activeMarker.evaluate((node) => node.getBoundingClientRect().width))
		.toBeGreaterThan(27.5);

	const pane = await page.locator("#terminal > div").evaluate((node) => ({
		overflow: node.scrollWidth - node.clientWidth,
		overflowX: getComputedStyle(node).overflowX,
	}));
	// Keep the assertion red-capable: the marker still crosses the pane edge, but
	// the pane must clip that visual flourish instead of offering a native scrollbar.
	expect(pane.overflow).toBeGreaterThan(0);
	expect(pane.overflowX).toBe("hidden");
});

test("chat minimap stays while the chat has room beside the text, even with the inspector open", async ({ page }) => {
	const minimap = page.getByTestId("chat-conversation-minimap");
	await page.setViewportSize({ width: 1800, height: 900 });
	await page.getByRole("button", { name: "Open inspector panel", exact: true }).last().click();
	await expect(page.getByTestId("panel-inspector")).toHaveAttribute("data-state", "expanded");
	await expect(minimap).toHaveAttribute("aria-hidden", "false");
	await expect(minimap).toHaveCSS("opacity", "1");

	// Too narrow for both: the dashes would sit on the text.
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(minimap).toHaveAttribute("aria-hidden", "true");
	await expect(minimap).toHaveCSS("opacity", "0");

	await page.setViewportSize({ width: 1800, height: 900 });
	await expect(minimap).toHaveAttribute("aria-hidden", "false");
	await expect(minimap).toHaveCSS("opacity", "1");
});

test("chat keeps the latest prompt still while either sidebar animates @P0", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.waitForTimeout(1500);
	for (const name of ["Open inspector panel", "Collapse sidebar", "Expand sidebar", "Close inspector panel"]) {
		const samples = await page.getByRole("button", { name, exact: true }).last().evaluate(async (button) => {
			const log = document.querySelector<HTMLElement>('[role="log"]')!;
			const prompt = [...log.querySelectorAll<HTMLElement>('[data-chat-turn]')].at(-1)!;
			const samples = [[0, log.clientWidth, log.scrollTop, log.scrollHeight, prompt.getBoundingClientRect().top]];
			const start = performance.now();
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			while (performance.now() - start < 1000) {
				await new Promise(requestAnimationFrame);
				await new Promise((resolve) => setTimeout(resolve, 0));
				samples.push([performance.now() - start, log.clientWidth, log.scrollTop, log.scrollHeight, prompt.getBoundingClientRect().top]);
			}
			return samples;
		});
		expect(new Set(samples.map((sample) => sample[1])).size).toBeGreaterThan(1);
		const tops = samples.map((sample) => sample[4]!);
		expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(2);
	}
});

// Scrolled up, the line by the composer is the one being read: a reflow keeps
// the turn at the bottom of the view still by its bottom edge.
test("chat keeps an older turn still while either sidebar animates @P0", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.waitForTimeout(1500);
	await page.getByRole("log").evaluate((log) => { log.scrollTop = log.scrollHeight / 2; });
	await page.waitForTimeout(500);
	for (const name of ["Open inspector panel", "Collapse sidebar", "Expand sidebar", "Close inspector panel"]) {
		const samples = await page.getByRole("button", { name, exact: true }).last().evaluate(async (button) => {
			const log = document.querySelector<HTMLElement>('[role="log"]')!;
			const bottom = log.getBoundingClientRect().bottom;
			// The turn holding the bottom edge, or the one just above it when the edge falls in a gap.
			const turn = [...log.querySelectorAll<HTMLElement>('[data-chat-turn]')].filter((row) => row.getBoundingClientRect().top < bottom).at(-1)!;
			const samples = [[0, log.clientWidth, log.scrollTop, log.scrollHeight, turn.getBoundingClientRect().bottom]];
			const start = performance.now();
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			while (performance.now() - start < 1000) {
				await new Promise(requestAnimationFrame);
				await new Promise((resolve) => setTimeout(resolve, 0));
				samples.push([performance.now() - start, log.clientWidth, log.scrollTop, log.scrollHeight, turn.getBoundingClientRect().bottom]);
			}
			return samples;
		});
		expect(new Set(samples.map((sample) => sample[1])).size).toBeGreaterThan(1);
		const bottoms = samples.map((sample) => sample[4]!);
		expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThan(2);
	}
});

const reviewComments = (number: number, author: string) => [
	`The following 1 unresolved review comment(s) are on PR #${number} as of just now. You should not need to re-fetch this data unless you need additional context.`,
	"",
	`1. src/drain.ts:${number % 90} (@${author}):`,
	"Keep the pick until the next list arrives.",
	"",
	"Address each comment and push fixes.",
	`PR: https://github.com/acme/shop/pull/${number}`,
].join("\n");

// The open queue grows up over the transcript: the running turn stays above it,
// on every frame it opens or folds, and a reader at the end stays at the end.
test("the running turn stays clear of the queue as it opens and folds @P0", async ({ page }) => {
	const running = { id: "turn-running", state: "running", providerTurnId: "provider-running", requestedAt: now, startedAt: now };
	const events = [reviewComments(660, "greptile-apps[bot]"), reviewComments(12685, "coderabbitai[bot]"), reviewComments(660, "alice")];
	const queued = [...events.map((text) => ({ text, origin: "automation" })), ...[1, 2, 3].map((index) => ({ text: `Queued follow-up ${index}`, origin: "human" }))]
		.map(({ text, origin }, index) => ({
			turn: { id: `turn-queued-${index}`, state: "queued", requestedAt: now },
			message: { kind: "message", id: `queued-${index}`, turnId: `turn-queued-${index}`, sequence: messages.length + 3 + index, revision: 0, role: "user", origin, text, streaming: false, createdAt: now },
		}));
	await page.route((url) => url.pathname === `/api/v1/sessions/${sessionId}/conversation`, (route) => route.fulfill({
		json: {
			conversationId: "conversation-chat-scroll",
			sessionId,
			harness: "codex",
			mode: "chat",
			controller: "busy",
			capabilities: ["steer"],
			latestSequence: messages.length + 2 + queued.length,
			oldestSequence: 1,
			hasMoreBefore: false,
			turns: [...turns, running, ...queued.map(({ turn }) => turn)],
			messages: [
				...messages,
				{ kind: "message", id: "user-running", turnId: running.id, sequence: messages.length + 1, revision: 0, role: "user", origin: "human", text: "Work through the review feedback.", streaming: false, createdAt: now },
				{ kind: "message", id: "assistant-running", turnId: running.id, sequence: messages.length + 2, revision: 0, role: "assistant", origin: "provider", text: "Working through each review thread before the queued feedback arrives. ".repeat(12), streaming: false, createdAt: now },
				...queued.map(({ message }) => message),
			],
			activities: [],
			settings: {},
		},
	}));
	await page.reload();
	const dock = page.getByTestId("queued-message-dock");
	// Six wait, more than the open queue shows at once, so it starts folded.
	await expect(dock).toHaveAttribute("data-expanded", "false");
	await expect(dock.getByTestId(/^queued-message-turn-queued-/)).toHaveCount(3);
	await expect(dock.getByTestId(/^queued-relay-turn-queued-/)).toHaveCount(3);
	await expect(page.getByRole("log").getByTestId("pull-request-feedback")).toHaveCount(0);
	await page.waitForTimeout(1500);

	for (const expanded of ["true", "false", "true", "false"]) {
		const samples = await page.getByTestId("queued-message-toggle").evaluate(async (toggle) => {
			const log = document.querySelector<HTMLElement>('[role="log"]')!;
			const queue = document.querySelector<HTMLElement>('[data-testid="queued-message-dock"]')!;
			const sample = () => {
				const turn = [...log.querySelectorAll<HTMLElement>("[data-chat-turn]")].at(-1)!;
				return { clear: queue.getBoundingClientRect().top - turn.getBoundingClientRect().bottom, fromEnd: log.scrollHeight - log.scrollTop - log.clientHeight };
			};
			const samples = [sample()];
			toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			for (let frame = 0; frame < 20; frame++) {
				await new Promise(requestAnimationFrame);
				await new Promise((resolve) => setTimeout(resolve, 0));
				samples.push(sample());
			}
			return samples;
		});
		await expect(dock).toHaveAttribute("data-expanded", expanded);
		for (const { clear, fromEnd } of samples) {
			expect(clear).toBeGreaterThanOrEqual(-0.5);
			expect(fromEnd).toBeLessThanOrEqual(1);
		}
	}
});

import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

const sessionId = "chat-queue-dock-clearance";
const now = "2026-11-30T09:00:00Z";
const finalActivityName = /^List review comments #10\b/;

/** Synthetic work: a running turn with a plan and enough rows to scroll, then the queued messages behind it. */
async function openChat(page: Page, { queued, viewport }: { queued: number; viewport: { width: number; height: number } }) {
	await page.setViewportSize(viewport);
	await installFakeAgent(page, { workers: [{ id: sessionId, title: "Queue clearance", mode: "chat" }] });
	const rows = Array.from({ length: 10 }, (_, index) => ({
		kind: "activity", id: `row-${index}`, turnId: "turn-1", sequence: index + 3, revision: 0,
		activityKind: "mcp_tool", status: index === 9 ? "running" : "completed",
		summary: `Called example-connector/${index === 9 ? "list_review_comments" : "get_pull_request"}`,
		detail: { arguments: { pullNumber: index + 1 }, result: { content: [{ type: "text", text: "Synthetic result" }] } },
		createdAt: now,
	}));
	const plan = {
		kind: "activity", id: "plan-1", turnId: "turn-1", sequence: 2, revision: 0, activityKind: "plan",
		status: "running", summary: "Updated plan", createdAt: now,
		detail: {
			event: "plan",
			steps: Array.from({ length: 12 }, (_, index) => ({
				text: `Synthetic plan step ${index + 1}`, status: index < 9 ? "completed" : index === 9 ? "in_progress" : "pending",
			})),
		},
	};
	const queuedTurns = Array.from({ length: queued }, (_, index) => `queued-${index}`);
	await page.route(`**/api/v1/sessions/${sessionId}/**`, async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/conversation")) {
			await route.fulfill({ json: {
				conversationId: "conversation-queue-dock-clearance", sessionId, harness: "codex", mode: "chat",
				controller: "busy", capabilities: ["steer"], latestSequence: rows.length + queued + 2, oldestSequence: 1,
				hasMoreBefore: false,
				turns: [
					{ id: "turn-1", state: "running", providerTurnId: "provider-1", requestedAt: now, startedAt: now },
					...queuedTurns.map((id) => ({ id, state: "queued", requestedAt: now })),
				],
				messages: [
					{ kind: "message", id: "user-1", turnId: "turn-1", sequence: 1, revision: 0, role: "user", origin: "human", text: "Run the synthetic job.", streaming: false, createdAt: now },
					...queuedTurns.map((id, index) => ({
						kind: "message", id: `message-${id}`, turnId: id, sequence: rows.length + index + 3, revision: 0,
						role: "user", origin: "human", text: `Synthetic queued message ${index + 1}`, streaming: false, createdAt: now,
					})),
				],
				activities: [plan, ...rows],
				settings: {},
			} });
		} else if (path.endsWith("/conversation/models")) {
			await route.fulfill({ json: { models: [], selected: {} } });
		} else if (path.endsWith("/conversation/skills")) {
			await route.fulfill({ json: { skills: [] } });
		} else if (path.endsWith("/workspace/files")) {
			await route.fulfill({ json: { files: [], truncated: false } });
		} else if (path.endsWith("/interface-transition")) {
			await route.fulfill({ json: { supported: true, targetMode: "tui" } });
		} else {
			await route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } });
		}
	});
	await page.goto(`/#/projects/fake-proj/sessions/${sessionId}`);
	await expect(page.getByRole("log", { name: "Conversation" })).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("queued-composer-dock")).toBeVisible();
	await expect(page.getByRole("button", { name: "Collapse plan" })).toHaveAttribute("aria-expanded", "true");
	await setQueue(page, false);
	await page.getByRole("button", { name: "Ran 9 tool calls" }).click();
	await expect(page.getByTestId("chat-timeline").getByRole("button", { name: finalActivityName })).toBeVisible();
}

/** Scrolls the transcript to its very end, the way a reader does with the wheel. */
async function scrollToEnd(page: Page) {
	const log = page.getByRole("log", { name: "Conversation" });
	// Use the gutter so the wheel targets the transcript even when it is over the plan.
	await log.hover({ position: { x: 24, y: 48 } });
	await page.mouse.wheel(0, 4000);
	await expect.poll(() => endGap(log)).toBeLessThanOrEqual(1);
}

/** The last row is fully inside the transcript and nothing, the queue included, paints over it. */
async function expectFinalRowClear(page: Page) {
	const row = page.locator("[data-turn-live-row]", { has: page.getByRole("button", { name: finalActivityName }) });
	const log = page.getByRole("log", { name: "Conversation" });
	const dock = page.getByTestId("queued-composer-dock").locator(".queue-dock");
	const layout = await row.evaluate((node, [logNode, dockNode]) => {
		const rect = node.getBoundingClientRect();
		const dockRect = (dockNode as Element).getBoundingClientRect();
		const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
		return {
			aboveDock: rect.bottom <= dockRect.top + 0.5,
			insideLog: rect.top >= (logNode as Element).getBoundingClientRect().top && rect.bottom <= (logNode as Element).getBoundingClientRect().bottom + 0.5,
			onTop: Boolean(top && (node === top || node.contains(top) || top.contains(node))),
		};
	}, [await log.elementHandle(), await dock.elementHandle()] as const);
	expect(layout).toEqual({ aboveDock: true, insideLog: true, onTop: true });
}

async function setQueue(page: Page, open: boolean) {
	const toggle = page.getByTestId("queued-message-toggle");
	await expect(toggle).toBeVisible();
	if ((await toggle.getAttribute("aria-expanded")) !== String(open)) await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", String(open));
}

/** Where the transcript's last row ends against its own bottom edge, to see it stays put. */
async function endGap(log: Locator) {
	return log.evaluate((node) => Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
}

test("the last row scrolls clear of an expanded queue of two messages @T0", async ({ page }) => {
	await openChat(page, { queued: 2, viewport: { width: 1280, height: 800 } });
	await setQueue(page, true);
	await scrollToEnd(page);
	await expectFinalRowClear(page);
});

test("the last row scrolls clear of a five-row expanded queue in a short window @T0", async ({ page }) => {
	await openChat(page, { queued: 6, viewport: { width: 1100, height: 640 } });
	await setQueue(page, true);
	await scrollToEnd(page);
	await expectFinalRowClear(page);
	// The timeline still has room to read in, not squeezed to a sliver by the queue.
	const log = page.getByRole("log", { name: "Conversation" });
	expect(await log.evaluate((node) => node.clientHeight)).toBeGreaterThan(160);
});

test("folding and unfolding the queue keeps a reader at the end of the transcript @T0", async ({ page }) => {
	await openChat(page, { queued: 3, viewport: { width: 1280, height: 800 } });
	const log = page.getByRole("log", { name: "Conversation" });
	await setQueue(page, true);
	await scrollToEnd(page);
	for (const open of [false, true, false, true]) {
		await setQueue(page, open);
		await expect.poll(() => endGap(log)).toBeLessThanOrEqual(1);
		await expectFinalRowClear(page);
	}
});

test("a reader up in the history is not moved by the queue opening or folding @T0", async ({ page }) => {
	await openChat(page, { queued: 3, viewport: { width: 1280, height: 800 } });
	const log = page.getByRole("log", { name: "Conversation" });
	await setQueue(page, true);
	await log.evaluate((node) => { node.scrollTop = 0; });
	await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBe(0);
	const first = page.getByText("Run the synthetic job.").first();
	const before = await first.evaluate((node) => Math.round(node.getBoundingClientRect().top));
	for (const open of [false, true]) {
		await setQueue(page, open);
		await page.waitForTimeout(150);
		expect(await first.evaluate((node) => Math.round(node.getBoundingClientRect().top))).toBe(before);
		expect(await log.evaluate((node) => node.scrollTop)).toBe(0);
	}
});

test("a reader just above the end stays put when a tall queue folds, until they scroll up @T0", async ({ page }) => {
	await openChat(page, { queued: 6, viewport: { width: 1100, height: 640 } });
	const log = page.getByRole("log", { name: "Conversation" });
	const messages = page.locator('[data-chat-column="messages"]');
	const padding = () => messages.evaluate((node) => Math.round(parseFloat(getComputedStyle(node).paddingBottom)));
	await setQueue(page, true);
	await scrollToEnd(page);
	const openPadding = await padding();
	await log.evaluate((node) => { node.scrollTop -= 80; });
	const before = await log.evaluate((node) => node.scrollTop);
	await setQueue(page, false);
	await page.waitForTimeout(150);
	// The fold frees more end padding than the reader is from the end; their view keeps it.
	expect(await log.evaluate((node) => node.scrollTop)).toBe(before);
	// Scrolling up hands the reserve back, leaving the folded queue's own padding.
	await log.evaluate((node) => { node.scrollTop -= 400; });
	await expect.poll(padding).toBeLessThan(openPadding - 80);
	await scrollToEnd(page);
	await expectFinalRowClear(page);
});

test("a reader held by the reserve stays put when the stack grows again @T0", async ({ page }) => {
	await openChat(page, { queued: 6, viewport: { width: 1100, height: 640 } });
	const log = page.getByRole("log", { name: "Conversation" });
	await setQueue(page, true);
	await scrollToEnd(page);
	await log.evaluate((node) => { node.scrollTop -= 80; });
	await setQueue(page, false);
	await page.waitForTimeout(150);
	// The reader rests at the end of the reserved space, so its measured gap is zero.
	await log.evaluate((node) => { node.scrollTop = node.scrollHeight; });
	const before = await log.evaluate((node) => node.scrollTop);
	// A box joining the stack (a notice) grows it, though less than the reserve.
	await page.locator(".chat-composer-floating-stack").evaluate((stack) => {
		const notice = document.createElement("div");
		notice.style.height = "24px";
		stack.append(notice);
	});
	await page.waitForTimeout(150);
	expect(await log.evaluate((node) => node.scrollTop)).toBe(before);
});

test("a following reader who scrolls up after a fold stops following the end @T0", async ({ page }) => {
	await openChat(page, { queued: 6, viewport: { width: 1100, height: 640 } });
	const log = page.getByRole("log", { name: "Conversation" });
	await setQueue(page, true);
	await scrollToEnd(page);
	// Up and back down to 30px from the end: within the band the transcript follows.
	await log.evaluate((node) => { node.scrollTop -= 200; });
	await page.waitForTimeout(100);
	await log.evaluate((node) => { node.scrollTop = node.scrollHeight - node.clientHeight - 30; });
	await page.waitForTimeout(100);
	await setQueue(page, false);
	await page.waitForTimeout(150);
	// A small scroll up is the reader leaving the end, reserve or not.
	await log.evaluate((node) => { node.scrollTop -= 20; });
	await page.waitForTimeout(150);
	const before = await log.evaluate((node) => node.scrollTop);
	await page.locator('[data-chat-column="messages"]').evaluate((column) => {
		const row = document.createElement("div");
		row.style.height = "200px";
		column.append(row);
	});
	await page.waitForTimeout(300);
	expect(await log.evaluate((node) => node.scrollTop)).toBe(before);
});
